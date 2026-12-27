/**
 * Workspace roster: 1ACP activity, 30-day archive, wake, and the three-way residency decision.
 *
 * Activity state lives in the workspace KV and is projected onto residents before `buildWorkspaceTree`. The tree does not
 * read the KV, and a directory 1ACP reports that no superagent already owns is not hired here. `promote` is the only
 * choice that creates a resident PM.
 */
import { createHash } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'
import { ALICE_ID, HUMAN_ID, canonicalWorkspacePath, clashesWithCompanion, isExternalAcpPreset, isRootSuperagent, newSuperagentId,
  sessionIdOfSuperagent, superagentActive, superagentLayerOf, superagentResident, type ResidentRoleKind, type ResidentStatus,
  type SessionCapabilities, type Superagent, type SuperagentLayer, type WorkspaceParentSource, type WorkspaceParentWarning,
  type WorkspaceResident, type WorkspaceTree, type WorkspaceTreeNode } from '../core/index.ts'
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from 'node:fs'
import { birthCard, durableFacts, genesisFiles, parentOf, sanitizeBirthJobs, stageSignalKind, type LivingCard } from './memory-consolidation.ts'
import { KV, type Key } from '../kv.ts'
import type { RoleModel } from '../policy.ts'
import { ShellError, cleanupOrphanSession, normalizeShellErrorStatus, validatePresetAndModel, withShellLock,
  type BindSessionOptions, type ReleaseSession } from './session-shell.ts'
import { SUPERAGENT_PRESET, type EnsureSessionOptions } from './sessions.ts'
import { WORKSPACE_ARCHIVE_AFTER_MS, WorkbenchHttpError, WorkbenchUnavailableError, type WorkspaceActivityView,
  type WorkspaceDecision, type WorkspaceDecisionChoice, type WorkbenchClient } from './workbench-client.ts'
import type { PmScopeSync } from './pm-scope-sync.ts'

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
  layer?: SuperagentLayer
  roleKind?: ResidentRoleKind
  parentId?: string
  parentSource?: WorkspaceParentSource
  parentWarning?: WorkspaceParentWarning
  updatedAt?: string
  summary?: string
  currentFocus?: string
  sessionId?: string
  superagentId?: string
}
/** Tree plus the active and archived rows and the last activity projection. */
export interface WorkspaceRosterView {
  tree: WorkspaceTree
  active: WorkspaceRosterRow[]
  archived: WorkspaceRosterRow[]
  activity: WorkspaceActivityView | null
}
/** Optional preset/model overrides applied when promoting a workspace into a brand-new resident PM. */
export interface WorkspacePromoteOptions {
  agentPreset?: string
  model?: RoleModel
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
  /** Alice's home. The tree hangs every unmatched active resident from it. */
  rootHome: string
  buildTree(residents: readonly WorkspaceResident[], rootHome: string, rootName?: string, rootId?: string): WorkspaceTree
  /** Clock for `updatedAt` and template marks. Defaults to the wall clock. */
  now?: () => string
  /** Staleness window sent as `archiveAfterMs`. Defaults to 30 days. */
  archiveAfterMs?: number
  /** Whether `ONEAGENTS_SUPERAGENT_TOKEN` is configured (fails closed `403` for external ACP presets when `false`). */
  readonly hasSuperAgentToken?: boolean
  /** Mint a native DSH `session-<uuid>` when promoting a workspace into a new resident PM. */
  createNativeSession?: (cwd: string, title: string, options?: EnsureSessionOptions) => Promise<string | undefined>
  /** Bind a newly minted Session and declare its frozen capability stamp before roster commit. */
  bindSession?: (sessionId: string, capabilities: SessionCapabilities, options?: BindSessionOptions) => Promise<void>
  /** Release a newly minted orphan Session if roster registration fails. */
  releaseSession?: ReleaseSession
  /** Archive a newly minted orphan Session if roster registration fails. */
  archiveSession?: (sessionId: string) => Promise<boolean>
  /** Open the resident's Session after a promote. A failure is warned and does not undo the role. */
  ensureSuperagentSession?: (superagent: Superagent) => Promise<void>
  /** Read-only birth view. Absent until 1acp PR-3a is wired; promote still succeeds. */
  birth?: (cwd: string) => Promise<unknown>
  /** Role directory for genesis files. Existing README.md and AGENTS.md are never overwritten. */
  roleDirectory?: (superagent: Superagent) => string
  /** PM Scope lifecycle bridge (acp-pm/v1): promoted/woken PM registers its scope; a 30-day archive archives it. */
  pmScopeSync?: Pick<PmScopeSync, 'onWorkspacePromoted' | 'onWorkspaceArchived'>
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
  const reserved = (id: string) => taken.has(id) || id === ALICE_ID || id === HUMAN_ID || clashesWithCompanion(id)
  let id = reserved(stem) ? `${stem}-${digest}` : stem
  let n = 2
  while (reserved(id)) id = `${stem}-${digest}-${n++}`
  return id
}

function roleName(cwd: string): string {
  const base = basename(cwd)
  return base && base !== '/' && base !== '.' && base !== '..' ? base : 'workspace'
}
/** Absolute project root a business superagent is bound to, directory first, then its frozen home. Alice (L0 root) is never a workspace resident. */
function boundWorkspace(superagent: Superagent): string | undefined {
  if (superagent.role === 'human' || isRootSuperagent(superagent)) return undefined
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
function newestTimestamp(...stamps: readonly (string | null | undefined)[]): string | undefined {
  let best: string | undefined
  let bestMs = Number.NEGATIVE_INFINITY
  for (const stamp of stamps) {
    if (!stamp) continue
    const ms = Date.parse(stamp)
    if (!Number.isFinite(ms)) continue
    if (ms > bestMs) {
      bestMs = ms
      best = stamp
    }
  }
  return best
}

/** Projects 1acp workspace activity onto the resident roster and records a person's residency choice. */
export class WorkspaceRosterService {
  private activity: WorkspaceActivityView | null = null
  constructor(private readonly host: WorkspaceRosterHost) {}
  private now(): string { return this.host.now?.() ?? new Date().toISOString() }
  private warn(message: string): void { this.host.warn?.(message) }
  /** Fire the optional PM Scope hook; a failure is warned and never fails the roster operation. */
  private notifyPmScope(hook: 'onWorkspacePromoted' | 'onWorkspaceArchived', superagent: Superagent): void {
    const bridge = this.host.pmScopeSync
    if (!bridge) return
    void Promise.resolve().then(() => bridge[hook](superagent)).catch(error => {
      this.warn(`dsh-superagent could not sync the PM scope for ${superagent.id}: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  private rootSuperagent(): Superagent | undefined {
    return this.host.engine.superagents().find(agent => isRootSuperagent(agent))
  }
  private isRootId(id: string): boolean {
    if (id === ALICE_ID) return true
    const root = this.rootSuperagent()
    return !!root && (root.id === id || root.legacyId === id)
  }
  private presence(): Record<string, WorkspacePresence> {
    const stored = { ...(this.host.kv.get(KV.workspace.residency) ?? {}) }
    // Defensive guard: historical KV snapshots must never surface Alice (root) as archived.
    for (const id of Object.keys(stored)) {
      if (stored[id]?.status === 'archived' && this.isRootId(id)) delete stored[id]
    }
    return stored
  }
  private writePresence(id: string, next: WorkspacePresence): void {
    if (next.status === 'archived' && this.isRootId(id)) return
    const current = this.presence()
    const previous = current[id]
    if (previous?.status === next.status && previous.updatedAt === next.updatedAt) return
    current[id] = next
    this.host.kv.set(KV.workspace.residency, current)
  }
  /** All resident superagents except the L0 business root (Alice), including those without a bound `directory`. */
  private residents(): Superagent[] {
    return this.host.engine.superagents().filter(agent => superagentResident(agent) && !isRootSuperagent(agent))
  }
  private canonicalOf(superagent: Superagent): string | undefined {
    const bound = boundWorkspace(superagent)
    return bound ? canonicalAbsolute(bound) : undefined
  }
  /** KV residency wins over a stale model field. Absent means active, which is also the model's default. */
  private project(superagent: Superagent, cwd: string | undefined): WorkspaceResident {
    const stored = this.presence()[superagent.id]
    const status = stored?.status ?? superagent.status ?? 'active'
    const card = this.cards()[superagent.id]
    const updatedAt = card?.updatedAt ?? stored?.updatedAt ?? superagent.updatedAt
    const summary = card?.summary ?? superagent.summary
    const currentFocus = card?.currentFocus ?? superagent.currentFocus
    const sessionId = sessionIdOfSuperagent(superagent)
    const layer = superagentLayerOf(superagent)
    return {
      id: superagent.id, name: superagent.name,
      ...cwd ? { cwd } : {},
      ...superagent.directory ? { directory: superagent.directory } : {},
      layer,
      ...superagent.roleKind !== undefined ? { roleKind: superagent.roleKind } : {},
      ...superagent.parentSessionId ? { parentSessionId: superagent.parentSessionId } : {},
      ...superagent.disabled ? { disabled: superagent.disabled } : {},
      resident: superagentResident(superagent),
      level: superagent.level ?? 1, status,
      sessionId, superagentId: superagent.id,
      ...summary ? { summary } : {},
      ...currentFocus ? { currentFocus } : {},
      ...updatedAt ? { updatedAt } : {},
    }
  }
  private projected(): WorkspaceResident[] {
    return this.residents().map(agent => this.project(agent, this.canonicalOf(agent)))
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
    if (isRootSuperagent(agent)) return
    const stored = this.presence()[agent.id]
    const previousStatus = stored?.status ?? agent.status ?? 'active'
    const updatedAt = stored?.updatedAt ?? agent.updatedAt
    if (archived) {
      const localStamp = newestTimestamp(stored?.updatedAt, agent.updatedAt, agent.createdAt)
      const latestActivity = newestTimestamp(lastActivatedAt, localStamp)
      const archiveAfterMs = this.host.archiveAfterMs ?? WORKSPACE_ARCHIVE_AFTER_MS
      const nowMs = Date.parse(this.now())
      const latestMs = latestActivity ? Date.parse(latestActivity) : Number.NaN
      const isStale = !Number.isFinite(latestMs) || (Number.isFinite(nowMs) && nowMs - latestMs >= archiveAfterMs)
      if (isStale) {
        this.writePresence(agent.id, {
          status: 'archived',
          updatedAt: updatedAt ?? lastActivatedAt ?? agent.createdAt,
        })
        if (previousStatus !== 'archived') this.notifyPmScope('onWorkspaceArchived', agent)
        return
      }
      const nextUpdatedAt = latestActivity ?? this.now()
      const statusChanged = (stored?.status ?? agent.status ?? 'active') !== 'active'
      if (!statusChanged && nextUpdatedAt === updatedAt && stored) return
      this.writePresence(agent.id, { status: 'active', updatedAt: nextUpdatedAt })
      if (previousStatus === 'archived') this.notifyPmScope('onWorkspacePromoted', agent)
      return
    }
    const stamp = newer(lastActivatedAt, updatedAt) ? lastActivatedAt! : updatedAt
    const statusChanged = (stored?.status ?? agent.status ?? 'active') !== 'active'
    if (!statusChanged && stamp === updatedAt && stored) return
    this.writePresence(agent.id, { status: 'active', updatedAt: stamp ?? lastActivatedAt ?? this.now() })
    if (previousStatus === 'archived') this.notifyPmScope('onWorkspacePromoted', agent)
  }
  /**
   * Wake the archived or active resident whose canonical workspace is `path`, preferring the workspace PM when one exists.
   * Returns that role, or undefined when none matches. Does not hire a new one.
   */
  activateByAbsolutePath(path: string): Superagent | undefined {
    const cwd = canonicalAbsolute(path)
    if (!cwd) return undefined
    const matches = this.residents().filter(agent => this.canonicalOf(agent) === cwd)
    const match = matches.find(agent => superagentLayerOf(agent) === 'pm') ?? matches[0]
    if (!match) return undefined
    const previousStatus = this.presence()[match.id]?.status ?? match.status ?? 'active'
    this.writePresence(match.id, { status: 'active', updatedAt: this.now() })
    const woken = this.host.engine.superagents().find(agent => agent.id === match.id) ?? match
    if (previousStatus === 'archived') this.notifyPmScope('onWorkspacePromoted', woken)
    return woken
  }
  /** The tree and the active/archived split, from the residency projection plus the last activity read. */
  list(): WorkspaceRosterView {
    const residents = this.projected()
    const root = this.rootSuperagent()
    const rootName = root?.name ?? 'Alice'
    const rootId = root?.id ?? ALICE_ID
    const tree = this.host.buildTree(residents, this.host.rootHome, rootName, rootId)
    const nodeById = new Map<string, WorkspaceTreeNode>([
      ...tree.nodes.map(node => [node.id, node] as const),
      ...tree.archived.map(node => [node.id, node] as const),
    ])
    const rows = residents.map(resident => rowOf(resident, resident.cwd ?? '', nodeById.get(resident.id)))
    return {
      tree,
      active: rows.filter(row => row.status === 'active'),
      archived: rows.filter(row => row.status === 'archived'),
      activity: this.activity,
    }
  }
  /** Active, non-disabled resident PM occupying canonical `cwd`, matching `isOccupyingWorkspacePm` semantics. */
  private findOccupyingPm(cwd: string): Superagent | undefined {
    return this.residents().find(agent =>
      superagentActive(agent) && superagentLayerOf(agent) === 'pm' && this.canonicalOf(agent) === cwd)
  }
  /** Reject preset/model changes on an already-bound workspace PM in favor of session rotation. */
  private assertNoExistingPmPresetConflict(
    existing: Superagent,
    promoteOptions: WorkspacePromoteOptions,
    targetPreset: string,
  ): void {
    const currentPreset = existing.agentPreset?.trim() || SUPERAGENT_PRESET
    if (promoteOptions.model !== undefined || targetPreset !== currentPreset) {
      throw new ShellError(
        400,
        `Workspace PM ${existing.id} is already bound with preset "${currentPreset}"; use lead_team_rotate_session / POST superagents/${existing.id}/rotate-session to change preset or model.`,
        'PRESET_CHANGE_REQUIRES_ROTATE',
      )
    }
  }
  /**
   * Relay the choice first. `promote` creates or wakes the resident PM at the decision's workspace. `stage1-template`
   * only writes the KV mark. `ignore` leaves the roster as the gateway recorded it.
   */
  async decide(
    id: string,
    choice: WorkspaceDecisionChoice,
    silenceMs?: number,
    note?: string,
    promoteOptions?: WorkspacePromoteOptions,
  ): Promise<WorkspaceDecisionResult> {
    if (choice === 'ignore' && (!Number.isSafeInteger(silenceMs) || silenceMs! <= 0)) {
      throw new WorkspaceRosterError(400, 'ignore requires silenceMs')
    }
    if (choice !== 'promote' && (promoteOptions?.agentPreset !== undefined || promoteOptions?.model !== undefined)) {
      throw new WorkspaceRosterError(400, 'agentPreset and model are only valid with choice=promote')
    }
    if (choice === 'promote' && (promoteOptions?.agentPreset !== undefined || promoteOptions?.model !== undefined)) {
      const validated = validatePresetAndModel(promoteOptions.agentPreset, promoteOptions.model)
      if (isExternalAcpPreset(validated.targetPreset) && this.host.hasSuperAgentToken === false) {
        throw new ShellError(
          403,
          'Promoting a workspace onto an external ACP preset requires ONEAGENTS_SUPERAGENT_TOKEN',
          'superagent_capability_auth_required',
        )
      }
      if (typeof this.host.workbench.decisions === 'function') {
        const pending = await this.host.workbench.decisions()
        const match = pending.decisions.find(item => item.decisionId === id)
        const matchCwd = match?.cwd ? canonicalAbsolute(match.cwd) : undefined
        const occupying = matchCwd ? this.findOccupyingPm(matchCwd) : undefined
        if (occupying) {
          this.assertNoExistingPmPresetConflict(occupying, promoteOptions, validated.targetPreset)
        }
      }
    }
    const decision = await this.host.workbench.decideWorkspace(id, {
      choice,
      ...choice === 'ignore' && silenceMs !== undefined ? { silenceMs } : {},
      ...note?.trim() ? { note: note.trim() } : {},
    })
    if (choice === 'promote') return { decision, superagent: await this.promote(decision.cwd, promoteOptions) }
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
  noteWorkspaceEvent(name: string, data: string): void {
    this.noteStageSignal(name, stageSignalData(data))
    if (name !== 'task_updated' && name !== 'workspace_decision') return
    void this.refreshActivity().catch(error => {
      this.warn(`dsh-superagent could not refresh workspace activity after ${name}: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  private async promote(rawCwd: string, promoteOptions?: WorkspacePromoteOptions): Promise<Superagent> {
    const cwd = canonicalAbsolute(rawCwd)
    if (!cwd) throw new WorkspaceRosterError(400, 'A resident workspace needs an absolute path')
    const hasExplicitShell = promoteOptions?.agentPreset !== undefined || promoteOptions?.model !== undefined
    const validated = hasExplicitShell
      ? validatePresetAndModel(promoteOptions?.agentPreset, promoteOptions?.model)
      : { targetPreset: SUPERAGENT_PRESET, model: undefined }
    if (isExternalAcpPreset(validated.targetPreset) && this.host.hasSuperAgentToken === false) {
      throw new ShellError(
        403,
        'Promoting a workspace onto an external ACP preset requires ONEAGENTS_SUPERAGENT_TOKEN',
        'superagent_capability_auth_required',
      )
    }
    return await withShellLock(
      [`workspace-promote:${cwd}`],
      async () => {
        // Only reuse an existing active workspace PM (`layer === 'pm'` and not disabled).
        const existing = this.findOccupyingPm(cwd)
        if (existing) {
          if (hasExplicitShell && promoteOptions) {
            this.assertNoExistingPmPresetConflict(existing, promoteOptions, validated.targetPreset)
          }
          this.writePresence(existing.id, { status: 'active', updatedAt: this.now() })
          const current = this.host.engine.superagents().find(agent => agent.id === existing.id) ?? existing
          await this.ensure(current)
          await this.rememberBirth(current)
          this.notifyPmScope('onWorkspacePromoted', current)
          return current
        }
        const name = roleName(cwd)
        const taken = new Set(this.host.engine.superagents().map(agent => agent.id))
        let id: string
        let nativeId: string | undefined
        if (this.host.createNativeSession) {
          id = newSuperagentId()
          const draft: Superagent = {
            id, name, role: 'specialist', resident: true, layer: 'pm', level: 1,
            directory: cwd, sessionCapabilities: { pm: true, resident: true, homeCwd: cwd, roleKind: 'pm', roleId: id },
            status: 'active', updatedAt: this.now(), createdAt: this.now(),
          }
          const roleDir = this.host.roleDirectory?.(draft) ?? cwd
          const createdRoleDir = isAbsolute(roleDir) && !existsSync(roleDir)
          if (createdRoleDir) mkdirSync(roleDir, { recursive: true })
          nativeId = await this.host.createNativeSession(roleDir, name, {
            agentPreset: validated.targetPreset,
            ...(validated.model ? { model: validated.model } : {}),
          })
          if (!nativeId) {
            if (createdRoleDir) {
              try { rmdirSync(roleDir) } catch { /* best-effort empty dir cleanup */ }
            }
            id = stableWorkspaceRoleId(cwd, taken)
          }
        } else {
          id = stableWorkspaceRoleId(cwd, taken)
        }
        const capabilities: SessionCapabilities = { pm: true, resident: true, homeCwd: cwd, roleKind: 'pm', roleId: id }
        if (nativeId && this.host.bindSession) {
          const allowMissingToken = !isExternalAcpPreset(validated.targetPreset)
          try {
            if (allowMissingToken && this.host.hasSuperAgentToken === false) {
              await this.host.bindSession(nativeId, capabilities, { allowMissingToken: true })
            } else {
              await this.host.bindSession(nativeId, capabilities)
            }
          } catch (error) {
            await cleanupOrphanSession(
              { releaseSession: this.host.releaseSession, archiveSession: this.host.archiveSession },
              nativeId,
              undefined,
              'orphan workspace PM',
            )
            if (error instanceof ShellError) throw error
            if (error instanceof WorkbenchHttpError) {
              throw new ShellError(normalizeShellErrorStatus(error.status), error.message, error.code)
            }
            if (error instanceof WorkbenchUnavailableError) {
              throw new ShellError(502, error.message, 'WORKBENCH_UNAVAILABLE')
            }
            throw error
          }
        }
        let created: Superagent
        try {
          created = this.host.engine.addSuperagent({
            id,
            ...nativeId ? { sessionId: nativeId } : {},
            ...(promoteOptions?.agentPreset !== undefined ? { agentPreset: validated.targetPreset } : {}),
            resident: true,
            name, role: 'specialist', layer: 'pm', level: 1,
            directory: cwd, sessionCapabilities: capabilities,
            status: 'active', updatedAt: this.now(), createdAt: this.now(),
          })
        } catch (error) {
          await cleanupOrphanSession(
            { releaseSession: this.host.releaseSession, archiveSession: this.host.archiveSession },
            nativeId,
            undefined,
            'orphan workspace PM',
          )
          throw error
        }
        this.writePresence(created.id, { status: 'active', updatedAt: created.updatedAt ?? this.now() })
        await this.ensure(created)
        await this.rememberBirth(created)
        this.notifyPmScope('onWorkspacePromoted', created)
        return created
      },
      () => new ShellError(409, `Workspace promotion already in progress for ${cwd}`, 'WORKSPACE_PROMOTE_IN_PROGRESS'),
    )
  }
  /** Replace the routing card without sending a message to the parent conversation. */
  refreshCard(id: string, card: Pick<LivingCard, 'summary' | 'currentFocus'>): LivingCard {
    const next = { summary: card.summary.trim().slice(0, 240), currentFocus: card.currentFocus.trim().slice(0, 160), updatedAt: this.now() }
    const cards = this.cards()
    cards[id] = next
    this.host.kv.set(KV.workspace.cards, cards)
    return next
  }
  /** Sleep consolidation: silent card drift, short facts, and a recorded template proposal. Nothing is dispatched. */
  consolidate(input: { superagentId: string; cardDrift?: Pick<LivingCard, 'summary' | 'currentFocus'>; facts?: string[]; templateProposal?: string }): { facts: string[]; proposal?: string } {
    if (input.cardDrift?.summary.trim() && input.cardDrift.currentFocus.trim()) this.refreshCard(input.superagentId, input.cardDrift)
    const facts = durableFacts(input.facts)
    const role = this.host.roleDirectory?.(this.host.engine.superagents().find(agent => agent.id === input.superagentId) ?? { id: input.superagentId, name: input.superagentId, role: 'specialist', createdAt: this.now() })
    if (role && facts.length) this.writeNew(joinMemory(role), `# Durable facts\n\n${facts.map(fact => `- ${fact}`).join('\n')}\n`)
    const proposal = input.templateProposal?.trim().slice(0, 240)
    if (proposal) {
      const proposals = [...(this.host.kv.get(KV.workspace.proposals) ?? [])]
      proposals.push({ id: `proposal-${proposals.length + 1}`, superagentId: input.superagentId, text: proposal, at: this.now() })
      this.host.kv.set(KV.workspace.proposals, proposals)
    }
    return { facts, ...proposal ? { proposal } : {} }
  }
  /** Apply an automatic stage-0 stop, or keep a downgrade candidate for a person. No model or template is changed. */
  noteStageSignal(name: string, data: { cwd?: string; atomicTaskId?: string; consecutiveFailures?: number }): void {
    const kind = stageSignalKind(name, data)
    if (!kind) return
    const id = `${kind}:${data.atomicTaskId ?? data.cwd ?? this.now()}`
    const signals = { ...(this.host.kv.get(KV.workspace.signals) ?? {}) }
    signals[id] = { id, kind, cwd: data.cwd ?? '', ...data.atomicTaskId ? { atomicTaskId: data.atomicTaskId } : {},
      status: kind === 'revert-to-stage0' ? 'applied' : 'pending', at: this.now() }
    this.host.kv.set(KV.workspace.signals, signals)
  }
  signals(): Array<{ id: string; kind: string; cwd: string; status: string; atomicTaskId?: string }> {
    return Object.values(this.host.kv.get(KV.workspace.signals) ?? {})
  }
  resolveSignal(id: string, action: 'confirm' | 'dismiss'): void {
    const signals = { ...(this.host.kv.get(KV.workspace.signals) ?? {}) }
    const current = signals[id]
    if (!current || current.kind !== 'downgrade-candidate') return
    current.status = action === 'confirm' ? 'confirmed' : 'dismissed'
    this.host.kv.set(KV.workspace.signals, signals)
  }
  private cards(): Record<string, LivingCard> { return { ...(this.host.kv.get(KV.workspace.cards) ?? {}) } }
  private async rememberBirth(superagent: Superagent): Promise<void> {
    if (!this.host.birth) return
    try {
      const jobs = sanitizeBirthJobs(await this.host.birth(this.canonicalOf(superagent) ?? superagent.directory ?? ''))
      if (!jobs.length) return
      this.refreshCard(superagent.id, birthCard(jobs, this.now()))
      const role = this.host.roleDirectory?.(superagent)
      if (!role) return
      for (const file of genesisFiles(role, jobs, existsSync)) {
        mkdirSync(parentOf(file.path), { recursive: true })
        if (!existsSync(file.path)) writeFileSync(file.path, file.content)
      }
    } catch (error) {
      this.warn(`dsh-superagent could not initialize birth memory for ${superagent.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  private writeNew(path: string, content: string): void {
    if (existsSync(path)) return
    mkdirSync(parentOf(path), { recursive: true })
    writeFileSync(path, content)
  }
  private async ensure(superagent: Superagent): Promise<void> {
    if (!this.host.ensureSuperagentSession) return
    try { await this.host.ensureSuperagentSession(superagent) }
    catch (error) {
      this.warn(`dsh-superagent could not open the resident session for ${superagent.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

function joinMemory(roleDir: string): string { return `${roleDir}/tdai-memory/durable.md` }
function stageSignalData(data: string): { cwd?: string; atomicTaskId?: string; consecutiveFailures?: number; suggestion?: string } {
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>
    return { ...typeof parsed.cwd === 'string' ? { cwd: parsed.cwd } : {},
      ...typeof parsed.atomicTaskId === 'string' ? { atomicTaskId: parsed.atomicTaskId } : {},
      ...typeof parsed.suggestion === 'string' ? { suggestion: parsed.suggestion } : {},
      ...typeof parsed.consecutiveFailures === 'number' ? { consecutiveFailures: parsed.consecutiveFailures } : {} }
  } catch { return {} }
}
function rowOf(resident: WorkspaceResident, cwd: string, node?: WorkspaceTreeNode): WorkspaceRosterRow {
  return {
    id: resident.id, name: resident.name, cwd, status: resident.status ?? 'active', level: resident.level ?? 1,
    layer: node?.layer ?? resident.layer ?? 'pm',
    ...(node?.roleKind ?? resident.roleKind) !== undefined ? { roleKind: node?.roleKind ?? resident.roleKind } : {},
    ...node?.parentId ? { parentId: node.parentId } : {},
    ...node?.parentSource ? { parentSource: node.parentSource } : {},
    ...node?.parentWarning ? { parentWarning: node.parentWarning } : {},
    ...resident.updatedAt ? { updatedAt: resident.updatedAt } : {},
    ...resident.summary ? { summary: resident.summary } : {},
    ...resident.currentFocus ? { currentFocus: resident.currentFocus } : {},
    ...resident.sessionId ? { sessionId: resident.sessionId } : {},
    ...resident.superagentId ? { superagentId: resident.superagentId } : {},
  }
}
