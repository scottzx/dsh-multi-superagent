/**
 * 1ACP `acp-pm/v1` PM Scope synchronization: an independent path normalizer and the lifecycle bridge that mirrors
 * `dsh-superagent` project PM identities into 1ACP's private `pm_scope_*` RPCs.
 *
 * This module deliberately never uses `canonicalWorkspacePath`: that helper folds a live git worktree (`.git` file or
 * `commondir`) back to its main workspace, which would collapse a monorepo sub-PM scope root into its parent. PM scope
 * roots use their own `realpath` based normalization instead, and a temporary isolation worktree is refused outright.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isRootSuperagent, sessionIdOfSuperagent, superagentActive, superagentLayerOf, superagentResident,
  type Superagent } from '../core/index.ts'
import type { WorkbenchClient, WorkbenchPmScopeRecord, WorkbenchPmScopeRegisterRequest } from './workbench-client.ts'

/** Options for `normalizePmScopePath`. */
export interface NormalizePmScopePathOptions {
  /** The deployment state directory (Alice's home): a scope root there is never a business project. */
  stateDir?: string
}

/** Directory suffixes of a temporary worktree checkout (mirrors the worktree suffix list without importing its fold). */
const TEMPORARY_WORKTREE_SUFFIXES = [
  `${sep}isolation-worktrees${sep}`,
  `${sep}.1agents${sep}worktrees${sep}`,
  `${sep}.1agents${sep}runtime${sep}worktrees${sep}`,
  `${sep}.agents${sep}worktrees${sep}`,
  `${sep}.claude${sep}worktrees${sep}`,
  `${sep}.worktrees${sep}`,
]

/** Strip trailing separators, keeping the filesystem root unchanged. */
function stripTrailingSeparators(value: string): string {
  const root = value === sep || /^[A-Za-z]:[\\/]?$/.test(value) ? value : undefined
  if (root !== undefined) return value
  let out = value
  while (out.length > 1 && (out.endsWith(sep) || (sep === '\\' && out.endsWith('/')))) out = out.slice(0, -1)
  return out
}

/** Whether `candidate` is `root` itself or a descendant of it (strict path-boundary aware). */
function isWithinOrEqual(candidate: string, root: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/**
 * Whether `path` names a temporary worktree checkout (1ACP's `isolation-worktrees` tree, the DSH `.1agents/worktrees`
 * family, or a Git linked worktree whose `.git` file names `/.git/worktrees/`). A real `.git` directory stops the walk
 * and a Git submodule's `.git` file (`.git/modules/`) is accepted. Such a directory must never become a PM scope root.
 */
export function isTemporaryIsolationWorktree(path: string): boolean {
  if (typeof path !== 'string' || !path) return false
  const normalized = path.replaceAll('\\', '/')
  let cursor = normalized
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const info = lstatSync(`${cursor}${cursor.endsWith('/') ? '' : '/'}.git`)
      // A real `.git` directory is an ordinary repository: stop and never fold it into a worktree.
      if (info.isDirectory()) return false
      if (info.isFile()) {
        try {
          const content = readFileSync(`${cursor}${cursor.endsWith('/') ? '' : '/'}.git`, 'utf8')
          const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(content)
          if (!match) return false
          const target = match[1]!.trim()
          const resolved = (isAbsolute(target) ? target : resolve(cursor, target)).replaceAll('\\', '/')
          return /(^|\/)\.git\/worktrees(\/|$)/.test(resolved)
        } catch { return false }
      }
    } catch { /* keep walking up */ }
    const parent = cursor.includes('/') ? cursor.slice(0, cursor.lastIndexOf('/')) || '/' : cursor
    if (parent === cursor) break
    cursor = parent
  }
  // A deleted path-only checkout keeps its worktree suffix even when the `.git` marker is gone.
  return TEMPORARY_WORKTREE_SUFFIXES.some(suffix => normalized.includes(suffix.replaceAll('\\', '/')))
}

/** `realpathSync` of `input`, or the deepest existing ancestor's realpath with the missing suffix appended. */
function realpathOrNearestAncestor(input: string): string {
  const missing: string[] = []
  let cursor = resolve(input)
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = stripTrailingSeparators(realpathSync(cursor))
      return missing.length ? stripTrailingSeparators(join(real, ...missing)) : real
    } catch { /* parent may exist */ }
    const parent = dirname(cursor)
    if (parent === cursor) break
    missing.unshift(basename(cursor))
    cursor = parent
  }
  return stripTrailingSeparators(resolve(input))
}

/**
 * Normalize a candidate PM scope root: the RFC's independent `realpath` path (symlinks and `..` resolved, trailing
 * slashes removed) with NO git-root or worktree folding. Returns `undefined` for an empty/relative path, a temporary
 * isolation worktree, the deployment `stateDir`, or the filesystem root — callers skip those candidates.
 */
export function normalizePmScopePath(input: string, options: NormalizePmScopePathOptions = {}): string | undefined {
  if (typeof input !== 'string') return undefined
  const trimmed = input.trim()
  if (!trimmed || !isAbsolute(trimmed)) return undefined
  const resolved = resolve(trimmed)
  const normalized = realpathOrNearestAncestor(resolved)
  if (!normalized || normalized === sep) return undefined
  if (isTemporaryIsolationWorktree(normalized)) return undefined
  const stateDir = options.stateDir?.trim()
  if (stateDir) {
    const normalizedStateDir = realpathOrNearestAncestor(resolve(stateDir))
    if (isWithinOrEqual(normalized, normalizedStateDir)) return undefined
  }
  return normalized
}

/** What `PmScopeSync` reads and calls: the roster and the private `pm_scope_*` Workbench RPCs. */
export interface PmScopeSyncHost {
  /** Deployment state directory (Alice's home): excluded from every replay. */
  readonly stateDir: string
  readonly workbench: Pick<WorkbenchClient, 'hasSuperAgentToken' | 'pmScopeRegister' | 'pmScopeUpdate'
    | 'pmScopeArchive' | 'pmScopeList'>
  /** The current superagent roster. */
  superagents(): readonly Superagent[]
  /** Whether the resident is archived by workspace residency; defaults to `superagent.status === 'archived'`. */
  isArchived?(superagent: Superagent): boolean
  /** Warn-only sink for a missing token, an unreachable gateway, or one failed replay step. */
  warn?(message: string): void
}

/** One eligible active project PM Scope entry paired with its normalized scope root. */
type PmScopeEntry = { superagent: Superagent; scopeRoot: string }

/**
 * `PmScopeSync`: bridges superagent lifecycle to 1ACP's private PM Scope registry.
 *
 * It is deliberately best effort: every failure is warned and never blocks a Session, a startup or an HTTP route.
 * Created/promoted PMs register (`pm_scope_register`, idempotent); renames and parent/linked relations update
 * (`pm_scope_update`); only a 30-day or explicit archive calls `pm_scope_archive` — `disabled` and Session rotation
 * never do. Startup replays all eligible project PMs two-phase: shallow-to-deep `register`, then the non-physical
 * parent/linkedChildScopes updates.
 */
export class PmScopeSync {
  constructor(private readonly host: PmScopeSyncHost) {}

  /** Serial Promise chain: every async write and replay runs in this order, never interleaved (no register/archive race). */
  private queue: Promise<void> = Promise.resolve()
  /** Scope-relevant field snapshot by superagent id; unrelated updates remain zero-call no-ops. */
  private readonly snapshots = new Map<string, string>()
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }
  private scopeSignature(superagent: Superagent): string {
    return JSON.stringify([superagent.name ?? '', superagent.directory ?? '', superagent.sessionCapabilities?.homeCwd ?? '',
      superagentLayerOf(superagent), superagentResident(superagent), superagent.parentSessionId ?? '', this.archived(superagent)])
  }
  private changed(superagent: Superagent): boolean { return this.snapshots.get(superagent.id) !== this.scopeSignature(superagent) }
  private remember(superagent: Superagent): void { this.snapshots.set(superagent.id, this.scopeSignature(superagent)) }
  private rememberAll(): void { for (const superagent of this.host.superagents()) this.remember(superagent) }

  private warn(message: string): void { this.host.warn?.(message) }
  private archived(superagent: Superagent): boolean {
    return this.host.isArchived?.(superagent) ?? superagent.status === 'archived'
  }
  /** The normalized scope root of a project PM candidate, or undefined when it cannot be a scope (Alice/stateDir/...). */
  scopeRootOf(superagent: Superagent): string | undefined {
    if (superagent.role === 'human' || isRootSuperagent(superagent)) return undefined
    if (superagentLayerOf(superagent) !== 'pm') return undefined
    const raw = superagent.directory?.trim() || superagent.sessionCapabilities?.homeCwd?.trim()
    if (!raw) return undefined
    return normalizePmScopePath(raw, { stateDir: this.host.stateDir })
  }
  /** Whether this resident is an eligible project PM scope: resident, active, not archived, not Alice/stateDir. */
  private eligible(superagent: Superagent): boolean {
    return superagent.role !== 'human' && !isRootSuperagent(superagent)
      && superagentLayerOf(superagent) === 'pm' && superagentResident(superagent) && superagentActive(superagent)
      && !this.archived(superagent) && this.scopeRootOf(superagent) !== undefined
  }
  private eligibleScopes(): PmScopeEntry[] {
    const byRoot = new Map<string, PmScopeEntry>()
    for (const superagent of this.host.superagents()) {
      if (!this.eligible(superagent)) continue
      const scopeRoot = this.scopeRootOf(superagent)!
      if (!byRoot.has(scopeRoot)) byRoot.set(scopeRoot, { superagent, scopeRoot })
    }
    return [...byRoot.values()].sort((left, right) => {
      const depth = (value: string): number => value.split(sep).filter(Boolean).length
      return depth(left.scopeRoot) - depth(right.scopeRoot) || left.scopeRoot.localeCompare(right.scopeRoot)
    })
  }
  private labelOf(superagent: Superagent, scopeRoot: string): string {
    const name = superagent.name?.trim()
    return (name ? name : basename(scopeRoot) || scopeRoot).slice(0, 120)
  }
  private roleIdOf(superagent: Superagent): string { return superagent.id.slice(0, 128) }
  private registerParams(superagent: Superagent, scopeRoot: string): WorkbenchPmScopeRegisterRequest {
    return { scopeRoot, label: this.labelOf(superagent, scopeRoot), roleId: this.roleIdOf(superagent),
      originSessionId: sessionIdOfSuperagent(superagent) }
  }
  private resolveParent(superagent: Superagent, entries: readonly PmScopeEntry[]): PmScopeEntry | undefined {
    const ref = superagent.parentSessionId?.trim()
    if (!ref) return undefined
    return entries.find(entry => entry.superagent.id === ref || sessionIdOfSuperagent(entry.superagent) === ref)
  }
  /** The nearest strictly physical active project PM ancestor from `entries`, or undefined. */
  private physicalParent(entry: PmScopeEntry, entries: readonly PmScopeEntry[]): PmScopeEntry | undefined {
    let best: PmScopeEntry | undefined
    for (const candidate of entries) {
      if (candidate.scopeRoot === entry.scopeRoot) continue
      if (!isWithinOrEqual(entry.scopeRoot, candidate.scopeRoot)) continue
      if (!best || candidate.scopeRoot.length > best.scopeRoot.length) best = candidate
    }
    return best
  }
  /**
   * Expected `parentScopeRoot`: the active project PM named by `parentSessionId`, else the nearest strictly physical
   * ancestor among `entries`, else `null`. This also clears a stale parent after `parentSessionId` is removed.
   */
  private expectedParentScopeRoot(entry: PmScopeEntry, entries: readonly PmScopeEntry[]): string | null {
    const declared = this.resolveParent(entry.superagent, entries)
    if (declared && declared.scopeRoot !== entry.scopeRoot) return declared.scopeRoot
    return this.physicalParent(entry, entries)?.scopeRoot ?? null
  }
  /** The local ("managed") dashed children this entry should own, computed from `parentSessionId` + its non-physical edge. */
  private desiredDashedChildren(entry: PmScopeEntry, entries: readonly PmScopeEntry[]): Set<string> {
    const children = new Set<string>()
    for (const child of entries) {
      if (child.scopeRoot === entry.scopeRoot) continue
      const declared = this.resolveParent(child.superagent, entries)
      if (!declared || declared.scopeRoot !== entry.scopeRoot) continue
      if (!isWithinOrEqual(child.scopeRoot, entry.scopeRoot)) children.add(child.scopeRoot)
    }
    return children
  }
  private sameStringSet(left: readonly string[], right: ReadonlySet<string>): boolean {
    return left.length === right.size && left.every(value => right.has(value))
  }
  /**
   * Phase 2: diff-based reconciliation against the live `pm_scope_list({ includeArchived: true })` snapshot.
   * `parentScopeRoot` is corrected (including clearing it or falling back to the nearest physical ancestor), and
   * `linkedChildScopes` drops stale managed dashed edges while preserving external CLI dashed children.
   */
  private async applyRelations(entries: readonly PmScopeEntry[]): Promise<void> {
    if (!entries.length) return
    let listed: readonly WorkbenchPmScopeRecord[]
    try {
      listed = await this.host.workbench.pmScopeList({ includeArchived: true })
    } catch (error) {
      this.warn(`dsh-superagent could not list PM scopes before applying relations: ${messageOf(error)}`)
      return
    }
    const remoteByRoot = new Map(listed.map(scope => [scope.scopeRoot, scope]))
    const managedRoots = new Set(entries.map(entry => entry.scopeRoot))
    for (const entry of entries) {
      const remote = remoteByRoot.get(entry.scopeRoot)
      const expectedParent = this.expectedParentScopeRoot(entry, entries)
      if ((remote?.parentScopeRoot ?? null) !== expectedParent) {
        try {
          await this.host.workbench.pmScopeUpdate({ scopeRoot: entry.scopeRoot, parentScopeRoot: expectedParent })
        } catch (error) {
          this.warn(`dsh-superagent could not update the parent PM scope of ${entry.superagent.id}: ${messageOf(error)}`)
        }
      }
      const expectedLinked = this.desiredDashedChildren(entry, entries)
      for (const child of remote?.linkedChildScopes ?? []) if (!managedRoots.has(child)) expectedLinked.add(child)
      if (!this.sameStringSet(remote?.linkedChildScopes ?? [], expectedLinked)) {
        try {
          await this.host.workbench.pmScopeUpdate({ scopeRoot: entry.scopeRoot, linkedChildScopes: [...expectedLinked] })
        } catch (error) {
          this.warn(`dsh-superagent could not update linkedChildScopes for ${entry.scopeRoot}: ${messageOf(error)}`)
        }
      }
    }
  }
  /**
   * Startup two-phase idempotent replay: register every eligible project PM in shallow-to-deep path order (so the
   * gateway's `resolvePmScopeRoot(path.dirname(...))` inference finds a registered parent first), then update the
   * non-physical parentScopeRoot and linkedChildScopes edges. No token or an unreachable gateway only warns.
   */
  private async replayNow(): Promise<void> {
    if (!this.host.workbench.hasSuperAgentToken) {
      this.warn('dsh-superagent skipped the PM scope startup replay: ONEAGENTS_SUPERAGENT_TOKEN is not configured')
      return
    }
    const entries = this.eligibleScopes()
    for (const entry of entries) {
      try {
        await this.host.workbench.pmScopeRegister(this.registerParams(entry.superagent, entry.scopeRoot))
      } catch (error) {
        this.warn(`dsh-superagent could not register PM scope ${entry.scopeRoot}: ${messageOf(error)}`)
      }
    }
    await this.applyRelations(entries)
    this.rememberAll()
  }
  /** Enqueue the startup replay on the serial chain. */
  replayOnStartup(): Promise<void> { return this.enqueue(() => this.replayNow()) }
  /** Alias for the startup replay name used by the runtime. */
  replay(): Promise<void> { return this.replayOnStartup() }

  /**
   * Reconcile one current resident after a superagent add/update/promotion: only a changed Scope-relevant field
   * snapshot triggers a sync; an eligible project PM registers and its parent relations are reconciled; an archived
   * one is archived. Missing token is warn-only and short-circuited.
   */
  private async syncSuperagentNow(superagent: Superagent): Promise<void> {
    if (!this.host.workbench.hasSuperAgentToken) {
      this.warn('dsh-superagent skipped PM scope sync because ONEAGENTS_SUPERAGENT_TOKEN is not configured')
      return
    }
    if (!this.changed(superagent)) return
    if (this.archived(superagent) && superagentLayerOf(superagent) === 'pm' && !isRootSuperagent(superagent)) {
      await this.archiveNow(superagent)
      this.remember(superagent)
      return
    }
    if (!this.eligible(superagent)) {
      this.remember(superagent)
      return
    }
    const scopeRoot = this.scopeRootOf(superagent)!
    try {
      await this.host.workbench.pmScopeRegister(this.registerParams(superagent, scopeRoot))
    } catch (error) {
      this.warn(`dsh-superagent could not register PM scope ${scopeRoot}: ${messageOf(error)}`)
      this.remember(superagent)
      return
    }
    await this.applyRelations(this.eligibleScopes())
    this.remember(superagent)
  }
  private async syncSuperagentByIdNow(superagentId: string): Promise<void> {
    const superagent = this.host.superagents().find(member => member.id === superagentId)
    if (superagent) await this.syncSuperagentNow(superagent)
  }
  private syncAnyNow(superagent: Superagent | string): Promise<void> {
    return typeof superagent === 'string' ? this.syncSuperagentByIdNow(superagent) : this.syncSuperagentNow(superagent)
  }
  /** Serialized reconciliation for one current resident. */
  syncSuperagent(superagent: Superagent): Promise<void> { return this.enqueue(() => this.syncSuperagentNow(superagent)) }
  /** Look up the superagent by id and reconcile it, serialized. */
  syncSuperagentById(superagentId: string): Promise<void> { return this.enqueue(() => this.syncSuperagentByIdNow(superagentId)) }
  /** Hook for a newly added superagent. */
  onSuperagentAdded(superagent: Superagent | string): Promise<void> { return this.enqueue(() => this.syncAnyNow(superagent)) }
  /** Hook for an updated superagent (field-change snapshot gates every no-op update to zero calls). */
  onSuperagentUpdated(superagent: Superagent | string): Promise<void> { return this.enqueue(() => this.syncAnyNow(superagent)) }
  /** Hook for workspace-roster `promote(rawCwd)`: wake/register a project PM scope (idempotent re-activation). */
  onWorkspacePromoted(superagent: Superagent): Promise<void> { return this.enqueue(() => this.syncSuperagentNow(superagent)) }
  private async archiveNow(superagent: Superagent, reason?: string): Promise<void> {
    if (!this.host.workbench.hasSuperAgentToken) {
      this.warn('dsh-superagent skipped PM scope archive because ONEAGENTS_SUPERAGENT_TOKEN is not configured')
      return
    }
    const scopeRoot = this.scopeRootOf(superagent)
    if (!scopeRoot) return
    try {
      await this.host.workbench.pmScopeArchive({ scopeRoot, ...(reason ? { reason } : {}),
        originSessionId: sessionIdOfSuperagent(superagent) })
    } catch (error) {
      this.warn(`dsh-superagent could not archive PM scope ${scopeRoot}: ${messageOf(error)}`)
    }
  }
  /** Archive one PM scope (only the 30-day / explicit archive path calls this; never `disabled` or rotation). */
  archive(superagent: Superagent, reason?: string): Promise<void> {
    return this.enqueue(async () => { await this.archiveNow(superagent, reason); this.remember(superagent) })
  }
  /** Hook for a 30-day workspace archive. */
  onWorkspaceArchived(superagent: Superagent, reason?: string): Promise<void> {
    return this.enqueue(async () => { await this.archiveNow(superagent, reason); this.remember(superagent) })
  }
}

function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error) }
