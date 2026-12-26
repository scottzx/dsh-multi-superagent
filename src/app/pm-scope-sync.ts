/**
 * 1ACP `acp-pm/v1` PM Scope synchronization: an independent path normalizer and the lifecycle bridge that mirrors
 * `dsh-superagent` project PM identities into 1ACP's private `pm_scope_*` RPCs.
 *
 * This module deliberately never uses `canonicalWorkspacePath`: that helper folds a live git worktree (`.git` file or
 * `commondir`) back to its main workspace, which would collapse a monorepo sub-PM scope root into its parent. PM scope
 * roots use their own `realpath` based normalization instead, and a temporary isolation worktree is refused outright.
 */
import { lstatSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import { isRootSuperagent, sessionIdOfSuperagent, superagentActive, superagentLayerOf, superagentResident,
  type Superagent } from '../core/index.ts'
import type { WorkbenchClient, WorkbenchPmScopeRegisterRequest } from './workbench-client.ts'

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
 * family, or a Git linked worktree whose `.git` is a file). Such a directory must never become a PM scope root.
 */
export function isTemporaryIsolationWorktree(path: string): boolean {
  if (typeof path !== 'string' || !path) return false
  const normalized = path.replaceAll('\\', '/')
  if (TEMPORARY_WORKTREE_SUFFIXES.some(suffix => normalized.includes(suffix.replaceAll('\\', '/')))) return true
  let cursor = normalized
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const info = lstatSync(`${cursor}${cursor.endsWith('/') ? '' : '/'}.git`)
      if (info.isFile()) return true
    } catch { /* keep walking up */ }
    const parent = cursor.includes('/') ? cursor.slice(0, cursor.lastIndexOf('/')) || '/' : cursor
    if (parent === cursor) break
    cursor = parent
  }
  return false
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
  let normalized: string
  try { normalized = stripTrailingSeparators(realpathSync(resolved)) } catch { normalized = stripTrailingSeparators(resolved) }
  if (!normalized || normalized === sep) return undefined
  if (isTemporaryIsolationWorktree(normalized)) return undefined
  const stateDir = options.stateDir?.trim()
  if (stateDir) {
    const normalizedStateDir = stripTrailingSeparators((() => {
      try { return realpathSync(resolve(stateDir)) } catch { return resolve(stateDir) }
    })())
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

/** One desired logical parent relationship between two project PM scopes. */
interface PmScopeRelation {
  child: Superagent
  childScope: string
  parent: Superagent
  parentScope: string
  /** A parent whose directory path is not a strict ancestor: a dashed/symlink edge through linkedChildScopes. */
  linked: boolean
}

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
  private eligibleScopes(): Array<{ superagent: Superagent; scopeRoot: string }> {
    const byRoot = new Map<string, { superagent: Superagent; scopeRoot: string }>()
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
  private resolveParent(superagent: Superagent, entries: readonly { superagent: Superagent; scopeRoot: string }[]):
    { superagent: Superagent; scopeRoot: string } | undefined {
    const ref = superagent.parentSessionId?.trim()
    if (!ref) return undefined
    return entries.find(entry => entry.superagent.id === ref || sessionIdOfSuperagent(entry.superagent) === ref)
  }
  /** Desired parent relationships: a `parentSessionId` naming another eligible PM; non-physical edges become dashed. */
  private relations(entries: readonly { superagent: Superagent; scopeRoot: string }[]): PmScopeRelation[] {
    const result: PmScopeRelation[] = []
    for (const entry of entries) {
      const parent = this.resolveParent(entry.superagent, entries)
      if (!parent || parent.superagent.id === entry.superagent.id) continue
      const linked = !isWithinOrEqual(entry.scopeRoot, parent.scopeRoot) || entry.scopeRoot === parent.scopeRoot
      result.push({ child: entry.superagent, childScope: entry.scopeRoot, parent: parent.superagent,
        parentScope: parent.scopeRoot, linked })
    }
    return result
  }
  /**
   * Phase 2 of the replay: apply non-physical parentScopeRoot and linkedChildScopes edges. Existing linked children
   * reported by `pm_scope_list` are kept so a replay never drops another integration's dashed edge.
   */
  private async applyRelations(entries: readonly { superagent: Superagent; scopeRoot: string }[]): Promise<void> {
    const relations = this.relations(entries)
    if (!relations.length) return
    let existingLinked = new Map<string, string[]>()
    try {
      const listed = await this.host.workbench.pmScopeList({ includeArchived: true })
      existingLinked = new Map(listed.map(scope => [scope.scopeRoot, scope.linkedChildScopes ?? []]))
    } catch (error) {
      this.warn(`dsh-superagent could not list PM scopes before applying relations: ${messageOf(error)}`)
    }
    const linkedByParent = new Map<string, Set<string>>()
    for (const relation of relations) {
      try {
        await this.host.workbench.pmScopeUpdate({
          scopeRoot: relation.childScope, parentScopeRoot: relation.parentScope,
          originSessionId: sessionIdOfSuperagent(relation.child),
        })
      } catch (error) {
        this.warn(`dsh-superagent could not update the parent PM scope of ${relation.child.id}: ${messageOf(error)}`)
      }
      if (relation.linked) {
        const set = linkedByParent.get(relation.parentScope) ?? new Set(existingLinked.get(relation.parentScope) ?? [])
        set.add(relation.childScope)
        linkedByParent.set(relation.parentScope, set)
      }
    }
    for (const [parentScope, children] of linkedByParent) {
      try {
        await this.host.workbench.pmScopeUpdate({ scopeRoot: parentScope, linkedChildScopes: [...children] })
      } catch (error) {
        this.warn(`dsh-superagent could not update linkedChildScopes for ${parentScope}: ${messageOf(error)}`)
      }
    }
  }
  /**
   * Startup two-phase idempotent replay: register every eligible project PM in shallow-to-deep path order (so the
   * gateway's `resolvePmScopeRoot(path.dirname(...))` inference finds a registered parent first), then update the
   * non-physical parentScopeRoot and linkedChildScopes edges. No token or an unreachable gateway only warns.
   */
  async replayOnStartup(): Promise<void> {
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
  }
  /** Alias for the startup replay name used by the runtime. */
  replay(): Promise<void> { return this.replayOnStartup() }

  /**
   * Reconcile one current resident after a superagent add/update/promotion: an eligible project PM is registered
   * (idempotent) with its name/label and then its parent relations updated; an archived one is archived.
   */
  async syncSuperagent(superagent: Superagent): Promise<void> {
    if (this.archived(superagent) && superagentLayerOf(superagent) === 'pm' && !isRootSuperagent(superagent)) {
      await this.archive(superagent)
      return
    }
    if (!this.eligible(superagent)) return
    const scopeRoot = this.scopeRootOf(superagent)!
    try {
      await this.host.workbench.pmScopeRegister(this.registerParams(superagent, scopeRoot))
    } catch (error) {
      this.warn(`dsh-superagent could not register PM scope ${scopeRoot}: ${messageOf(error)}`)
      return
    }
    try {
      // A rename (`name` change) also lands here; pm_scope_update carries the fresh label and roleId.
      await this.host.workbench.pmScopeUpdate({
        scopeRoot,
        label: this.labelOf(superagent, scopeRoot),
        roleId: this.roleIdOf(superagent),
        originSessionId: sessionIdOfSuperagent(superagent),
      })
    } catch (error) {
      this.warn(`dsh-superagent could not update PM scope ${scopeRoot}: ${messageOf(error)}`)
    }
    await this.applyRelations(this.eligibleScopes())
  }
  /** Look up the superagent by id (or accept the object) and reconcile it. Best effort only. */
  async syncSuperagentById(superagentId: string): Promise<void> {
    const superagent = this.host.superagents().find(member => member.id === superagentId)
    if (superagent) await this.syncSuperagent(superagent)
  }
  /** Hook for a newly added superagent. */
  async onSuperagentAdded(superagent: Superagent | string): Promise<void> {
    await (typeof superagent === 'string' ? this.syncSuperagentById(superagent) : this.syncSuperagent(superagent))
  }
  /** Hook for an updated superagent (rename, parent, promotion and archive state all reconcile). */
  async onSuperagentUpdated(superagent: Superagent | string): Promise<void> {
    await (typeof superagent === 'string' ? this.syncSuperagentById(superagent) : this.syncSuperagent(superagent))
  }
  /** Hook for workspace-roster `promote(rawCwd)`: wake/register a project PM scope (idempotent re-activation). */
  async onWorkspacePromoted(superagent: Superagent): Promise<void> { await this.syncSuperagent(superagent) }
  /** Archive one PM scope (only the 30-day / explicit archive path calls this; never `disabled` or rotation). */
  async archive(superagent: Superagent, reason?: string): Promise<void> {
    const scopeRoot = this.scopeRootOf(superagent)
    if (!scopeRoot) return
    try {
      await this.host.workbench.pmScopeArchive({ scopeRoot, ...(reason ? { reason } : {}),
        originSessionId: sessionIdOfSuperagent(superagent) })
    } catch (error) {
      this.warn(`dsh-superagent could not archive PM scope ${scopeRoot}: ${messageOf(error)}`)
    }
  }
  /** Hook for a 30-day workspace archive. */
  async onWorkspaceArchived(superagent: Superagent, reason?: string): Promise<void> { await this.archive(superagent, reason) }
}

function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error) }
