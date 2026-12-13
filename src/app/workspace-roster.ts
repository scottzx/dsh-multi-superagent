/**
 * Workspace roster: 1ACP activity, 30-day archive, wake, and the three-way residency decision.
 *
 * Activity state lives in the workspace KV and is projected onto residents before `buildWorkspaceTree`. The tree does not
 * read the KV, and a directory 1ACP reports that no superagent already owns is not hired here. `promote` is the only
 * choice that creates a resident PM.
 */
import { createHash } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'
import { ALICE_ID, CHIEF_WORKSPACE_ID, HUMAN_ID, canonicalWorkspacePath, clashesWithCompanion,
  type ResidentStatus, type Superagent, type WorkspaceResident, type WorkspaceTree } from '../core/index.ts'
import { KV, type Key } from '../kv.ts'
import { WORKSPACE_ARCHIVE_AFTER_MS, type WorkspaceActivityView, type WorkspaceDecision, type WorkspaceDecisionChoice,
  type WorkbenchClient } from './workbench-client.ts'

/** One superagent's workspace residency, keyed by its id. */
export interface WorkspacePresence { status: ResidentStatus; updatedAt: string }
/** A person's `stage1-template` mark. It records the choice and does not hire anyone. */
export interface Stage1TemplateMark { decisionId: string; cwd: string; recordedAt: string; note?: string }
/** A roster row the management API returns beside the tree. */
export interface WorkspaceRosterRow {
  id: string
  name: string
  cwd: string
  status: ResidentStatus
  level: number
  updatedAt?: string
  summary?: string
  currentFocus?: string
}
/** Tree plus the active and archived rows and the last activity projection. */
export interface WorkspaceRosterView {
  tree: WorkspaceTree
  active: WorkspaceRosterRow[]
  archived: WorkspaceRosterRow[]
  activity: WorkspaceActivityView | null
}
/** What `decide` did after the gateway accepted the choice. */
export interface WorkspaceDecisionResult {
  decision: WorkspaceDecision
  superagent?: Superagent
  recorded?: true
}

/** The roster refused a path or a decision body before it changed anyone. */
export class WorkspaceRosterError extends Error {
  constructor(readonly status: 400 | 404, message: string) {
    super(message)
    this.name = 'WorkspaceRosterError'
  }
}

/** What the roster reads and writes. The tree builder and the canonical path are the core's. */
export interface WorkspaceRosterHost {
  engine: {
    superagents(): Superagent[]
    addSuperagent(superagent: Superagent): Superagent
  }
  kv: {
    get<V>(key: Key<V>): V | undefined
    set<V>(key: Key<V>, value: V): void
  }
  workbench: Pick<WorkbenchClient, 'activity' | 'decisions' | 'decideWorkspace'>
  /** Chief's home. The tree hangs every unmatched active resident from it. */
  chiefHome: string
  buildTree(residents: readonly WorkspaceResident[], chiefHome: string): WorkspaceTree
  /** Clock for `updatedAt` and template marks. Defaults to the wall clock. */
  now?: () => string
  /** Staleness window sent as `archiveAfterMs`. Defaults to 30 days. */
  archiveAfterMs?: number
  /** Open the resident's Session after a promote. A failure is warned and does not undo the role. */
  ensureSuperagentSession?: (superagent: Superagent) => Promise<void>
  warn?: (message: string) => void
}

/**
 * Stable id for a workspace PM: the canonical basename, slugified, with a short hash suffix only when that id is already
 * someone else's. The same canonical directory always reuses the superagent already bound to it, so a later promote wakes
 * that role instead of minting a second id.
 */
export function stableWorkspaceRoleId(cwd: string, taken: ReadonlySet<string>): string {
  const base = basename(cwd)
  const stem = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'workspace'
  const digest = createHash('sha256').update(cwd).digest('hex').slice(0, 4)
  const reserved = (id: string) => taken.has(id) || id === CHIEF_WORKSPACE_ID || id === ALICE_ID || id === HUMAN_ID
    || clashesWithCompanion(id)
  let id = reserved(stem) ? `${stem}-${digest}` : stem
  let n = 2
  while (reserved(id)) id = `${stem}-${digest}-${n++}`
  return id
}

function roleName(cwd: string): string {
  const base = basename(cwd)
  return base && base !== '/' && base !== '.' && base !== '..' ? base : 'workspace'
}
/** Absolute project root a business superagent is bound to, directory first, then its frozen home. */
function boundWorkspace(superagent: Superagent): string | undefined {
  if (superagent.role === 'human') return undefined
  const directory = superagent.directory?.trim()
  if (directory && isAbsolute(directory)) return directory
  const home = superagent.sessionCapabilities?.homeCwd?.trim()
  if (home && isAbsolute(home)) return home
  return undefined
}
function canonicalAbsolute(cwd: string): string | undefined {
  const canonical = canonicalWorkspacePath(cwd)
  return isAbsolute(canonical) ? canonical : undefined
}
function newer(incoming: string | null, current: string | undefined): boolean {
  if (!incoming) return false
  const left = Date.parse(incoming)
  if (!Number.isFinite(left)) return false
  if (!current) return true
  const right = Date.parse(current)
  return !Number.isFinite(right) || left > right
}

/** Projects 1acp workspace activity onto the resident roster and records a person's residency choice. */
export class WorkspaceRosterService {
  private activity: WorkspaceActivityView | null = null
  constructor(private readonly host: WorkspaceRosterHost) {}
  private now(): string { return this.host.now?.() ?? new Date().toISOString() }
  private warn(message: string): void { this.host.warn?.(message) }
  private presence(): Record<string, WorkspacePresence> {
    return { ...(this.host.kv.get(KV.workspace.residency) ?? {}) }
  }
  private writePresence(id: string, next: WorkspacePresence): void {
    const current = this.presence()
    const previous = current[id]
    if (previous?.status === next.status && previous.updatedAt === next.updatedAt) return
    current[id] = next
    this.host.kv.set(KV.workspace.residency, current)
  }
  /** Business superagents bound to an absolute workspace, archived ones included. */
  private residents(): Superagent[] {
    return this.host.engine.superagents().filter(agent => canonicalAbsolute(boundWorkspace(agent) ?? '') !== undefined)
  }
  private canonicalOf(superagent: Superagent): string | undefined {
    const bound = boundWorkspace(superagent)
    return bound ? canonicalAbsolute(bound) : undefined
  }
  /** KV residency wins over a stale model field. Absent means active, which is also the model's default. */
  private project(superagent: Superagent, cwd: string): WorkspaceResident {
    const stored = this.presence()[superagent.id]
    const status = stored?.status ?? superagent.status ?? 'active'
    const updatedAt = stored?.updatedAt ?? superagent.updatedAt
    return {
      id: superagent.id, name: superagent.name, cwd, directory: superagent.directory, level: superagent.level ?? 1, status,
      ...superagent.summary ? { summary: superagent.summary } : {},
      ...superagent.currentFocus ? { currentFocus: superagent.currentFocus } : {},
      ...updatedAt ? { updatedAt } : {},
    }
  }
  private projected(): WorkspaceResident[] {
    return this.residents().flatMap(agent => {
      const cwd = this.canonicalOf(agent)
      return cwd ? [this.project(agent, cwd)] : []
    })
  }
  /**
   * Read activity for every resident workspace and match it by canonical path. `archived` stores that status. A newer
   * `lastActivatedAt`, or a resident the gateway says is not archived, stores `active` and that timestamp. Nothing is
   * created for a path no superagent owns.
   */
  async refreshActivity(): Promise<WorkspaceActivityView> {
    const residentCwds = [...new Set(this.residents().flatMap(agent => {
      const cwd = this.canonicalOf(agent)
      return cwd ? [cwd] : []
    }))].sort()
    const view = await this.host.workbench.activity({
      residentCwds, archiveAfterMs: this.host.archiveAfterMs ?? WORKSPACE_ARCHIVE_AFTER_MS,
    })
    const byCwd = new Map<string, Superagent[]>()
    for (const agent of this.residents()) {
      const cwd = this.canonicalOf(agent)
      if (!cwd) continue
      byCwd.set(cwd, [...byCwd.get(cwd) ?? [], agent])
    }
    for (const item of view.items) {
      const cwd = canonicalAbsolute(item.cwd)
      const matches = cwd ? byCwd.get(cwd) : undefined
      if (!cwd || !matches?.length) continue
      for (const agent of matches) this.applyActivity(agent, item.archived, item.lastActivatedAt)
    }
    this.activity = view
    return view
  }
  private applyActivity(agent: Superagent, archived: boolean, lastActivatedAt: string | null): void {
    const stored = this.presence()[agent.id]
    const updatedAt = stored?.updatedAt ?? agent.updatedAt
    if (archived) {
      this.writePresence(agent.id, {
        status: 'archived',
        updatedAt: updatedAt ?? lastActivatedAt ?? agent.createdAt,
      })
      return
    }
    const stamp = newer(lastActivatedAt, updatedAt) ? lastActivatedAt! : updatedAt
    const statusChanged = (stored?.status ?? agent.status ?? 'active') !== 'active'
    if (!statusChanged && stamp === updatedAt && stored) return
    this.writePresence(agent.id, { status: 'active', updatedAt: stamp ?? lastActivatedAt ?? this.now() })
  }
  /**
   * Wake the archived or active resident whose canonical workspace is `path`. Returns that role, or undefined when none
   * matches. Does not hire a new one.
   */
  activateByAbsolutePath(path: string): Superagent | undefined {
    const cwd = canonicalAbsolute(path)
    if (!cwd) return undefined
    const match = this.residents().find(agent => this.canonicalOf(agent) === cwd)
    if (!match) return undefined
    this.writePresence(match.id, { status: 'active', updatedAt: this.now() })
    return this.host.engine.superagents().find(agent => agent.id === match.id) ?? match
  }
  /** The tree and the active/archived split, from the residency projection plus the last activity read. */
  list(): WorkspaceRosterView {
    const residents = this.projected()
    const rows = residents.flatMap(resident => resident.cwd ? [rowOf(resident, resident.cwd)] : [])
    return {
      tree: this.host.buildTree(residents, this.host.chiefHome),
      active: rows.filter(row => row.status === 'active'),
      archived: rows.filter(row => row.status === 'archived'),
      activity: this.activity,
    }
  }
  /**
   * Relay the choice first. `promote` creates or wakes the resident PM at the decision's workspace. `stage1-template`
   * only writes the KV mark. `ignore` leaves the roster as the gateway recorded it.
   */
  async decide(id: string, choice: WorkspaceDecisionChoice, silenceMs?: number, note?: string): Promise<WorkspaceDecisionResult> {
    if (choice === 'ignore' && (!Number.isSafeInteger(silenceMs) || silenceMs! <= 0)) {
      throw new WorkspaceRosterError(400, 'ignore requires silenceMs')
    }
    const decision = await this.host.workbench.decideWorkspace(id, {
      choice,
      ...choice === 'ignore' && silenceMs !== undefined ? { silenceMs } : {},
      ...note?.trim() ? { note: note.trim() } : {},
    })
    if (choice === 'promote') return { decision, superagent: await this.promote(decision.cwd) }
    if (choice === 'stage1-template') {
      const marks = { ...(this.host.kv.get(KV.workspace.stage1Templates) ?? {}) }
      marks[decision.decisionId] = {
        decisionId: decision.decisionId, cwd: decision.cwd, recordedAt: this.now(),
        ...decision.note ? { note: decision.note } : {},
      }
      this.host.kv.set(KV.workspace.stage1Templates, marks)
      return { decision, recorded: true }
    }
    return { decision }
  }
  /** `task_updated` and `workspace_decision` refresh activity. A failed refresh is a warning, not a failed execution. */
  noteWorkspaceEvent(name: string, _data: string): void {
    if (name !== 'task_updated' && name !== 'workspace_decision') return
    void this.refreshActivity().catch(error => {
      this.warn(`dsh-superagent could not refresh workspace activity after ${name}: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  private async promote(rawCwd: string): Promise<Superagent> {
    const cwd = canonicalAbsolute(rawCwd)
    if (!cwd) throw new WorkspaceRosterError(400, 'A resident workspace needs an absolute path')
    const existing = this.residents().find(agent => this.canonicalOf(agent) === cwd)
    if (existing) {
      this.writePresence(existing.id, { status: 'active', updatedAt: this.now() })
      const current = this.host.engine.superagents().find(agent => agent.id === existing.id) ?? existing
      await this.ensure(current)
      return current
    }
    const taken = new Set(this.host.engine.superagents().map(agent => agent.id))
    const created = this.host.engine.addSuperagent({
      id: stableWorkspaceRoleId(cwd, taken), name: roleName(cwd), role: 'specialist', layer: 'pm', level: 1,
      directory: cwd, sessionCapabilities: { pm: true, resident: true, homeCwd: cwd },
      status: 'active', updatedAt: this.now(), createdAt: this.now(),
    })
    this.writePresence(created.id, { status: 'active', updatedAt: created.updatedAt ?? this.now() })
    await this.ensure(created)
    return created
  }
  private async ensure(superagent: Superagent): Promise<void> {
    if (!this.host.ensureSuperagentSession) return
    try { await this.host.ensureSuperagentSession(superagent) }
    catch (error) {
      this.warn(`dsh-superagent could not open the resident session for ${superagent.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

function rowOf(resident: WorkspaceResident, cwd: string): WorkspaceRosterRow {
  return {
    id: resident.id, name: resident.name, cwd, status: resident.status ?? 'active', level: resident.level ?? 1,
    ...resident.updatedAt ? { updatedAt: resident.updatedAt } : {},
    ...resident.summary ? { summary: resident.summary } : {},
    ...resident.currentFocus ? { currentFocus: resident.currentFocus } : {},
  }
}
