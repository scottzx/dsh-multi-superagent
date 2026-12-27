/** Local DSH workspace listing and binding resolution against `ctx.workspaceRegistry`. */
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import {
  WorkspaceBindingError, canonicalWorkspacePath, isRootSuperagent, superagentActive, superagentLayerOf,
  superagentResident, type Superagent,
} from '../core/index.ts'

/** One local DSH project workspace row exposed to the panel (`GET workspaces`) and Bob (`orchestrator_read workspaces`). */
export interface LocalWorkspaceRow {
  id: string
  title: string
  path: string
  residentPmId?: string
  residentPmName?: string
}

/** Resolved local DSH workspace binding (`workspaceId` and canonical `directory`). */
export interface WorkspaceBinding {
  workspaceId?: string
  directory?: string
}

/** Structural subset of DSH `ctx.workspaceRegistry` read by local workspace discovery and binding. */
export interface LocalWorkspaceEntry {
  readonly id: string
  readonly path: string
  readonly title?: string
}

/** Structural subset of DSH `ctx.workspaceRegistry`, safe with partial unit-test mocks that only provide `create()`. */
export interface WorkspaceRegistryLike {
  list?(): readonly LocalWorkspaceEntry[]
  get?(id: WorkspaceId): LocalWorkspaceEntry | undefined
}

/** Whether `path` lies inside an internal superagent role directory (`/.1agents/roles/<id>` or `/.agents/role/<id>`). */
export function isInternalRoleWorkspace(path: string): boolean {
  const segments = path.split(/[/\\]+/).filter(Boolean)
  for (let index = 0; index < segments.length - 1; index++) {
    if (segments[index] === '.1agents' && segments[index + 1] === 'roles' && index + 2 < segments.length) return true
    if (segments[index] === '.agents' && segments[index + 1] === 'role' && index + 2 < segments.length) return true
  }
  return false
}

/** Whether `targetPath` is a real project directory outside the deployment's own `stateDir` and internal role dirs. */
export function isLocalProjectWorkspacePath(targetPath: string | undefined, stateDir: string): boolean {
  const raw = targetPath?.trim()
  if (!raw || !isAbsolute(raw)) return false
  const canonicalTarget = canonicalWorkspacePath(raw)
  if (!isAbsolute(canonicalTarget) || isInternalRoleWorkspace(canonicalTarget)) return false
  const canonicalState = isAbsolute(stateDir) ? canonicalWorkspacePath(stateDir) : resolve(stateDir)
  const diff = relative(canonicalState, canonicalTarget)
  return diff === '..' || diff.startsWith(`..${sep}`) || isAbsolute(diff)
}

/** Whether a roster entry is an active, non-archived, non-root resident PM occupying a workspace. */
function isOccupyingResidentPm(member: Superagent): boolean {
  return member.role !== 'human'
    && superagentResident(member)
    && superagentActive(member)
    && member.status !== 'archived'
    && superagentLayerOf(member) === 'pm'
    && !isRootSuperagent(member)
}

/** Safely read all entries from `ctx.workspaceRegistry.list()`, returning an empty list on partial mocks. */
function readRegistryWorkspaces(registry: WorkspaceRegistryLike | undefined): readonly LocalWorkspaceEntry[] {
  if (typeof registry?.list !== 'function') return []
  try {
    return registry.list() ?? []
  } catch {
    return []
  }
}

/**
 * List local DSH project workspaces in DSH registry order, excluding the deployment's own `stateDir` and internal
 * role directories, annotated with any active resident PM already occupying each workspace.
 */
export function listLocalWorkspaces(
  registry: WorkspaceRegistryLike | undefined,
  stateDir: string,
  superagents: readonly Superagent[],
): LocalWorkspaceRow[] {
  const entries = readRegistryWorkspaces(registry)
  if (!entries.length) return []
  const pms = superagents.filter(isOccupyingResidentPm)
  const pmByWorkspaceId = new Map<string, Superagent>()
  const pmByCanonicalPath = new Map<string, Superagent>()
  for (const pm of pms) {
    const wsId = pm.workspaceId?.trim()
    if (wsId && !pmByWorkspaceId.has(wsId)) pmByWorkspaceId.set(wsId, pm)
    const dir = pm.directory?.trim()
    if (dir && isAbsolute(dir)) {
      const canonical = canonicalWorkspacePath(dir)
      if (!pmByCanonicalPath.has(canonical)) pmByCanonicalPath.set(canonical, pm)
    }
  }
  const seenIds = new Set<string>()
  const rows: LocalWorkspaceRow[] = []
  for (const entry of entries) {
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const path = typeof entry.path === 'string' ? entry.path.trim() : ''
    if (!id || !path || seenIds.has(id)) continue
    if (!isLocalProjectWorkspacePath(path, stateDir)) continue
    seenIds.add(id)
    const canonical = canonicalWorkspacePath(path)
    const pm = pmByWorkspaceId.get(id) ?? pmByCanonicalPath.get(canonical)
    const title = typeof entry.title === 'string' && entry.title.trim()
      ? entry.title.trim()
      : (basename(path) || path)
    rows.push({
      id,
      title,
      path,
      ...pm ? { residentPmId: pm.id, residentPmName: pm.name } : {},
    })
  }
  return rows
}

/**
 * Resolve a local DSH workspace binding from `{ workspaceId, directory }`:
 * - When `workspaceId` is given: looks it up in `ctx.workspaceRegistry` (`get` then `list`), throws 400 on unknown id
 *   or canonical mismatch with an explicitly given `directory`, and returns `{ workspaceId, directory: workspace.path }`.
 * - When only `directory` is given: preserves `directory` verbatim and auto-associates `workspaceId` if a local DSH
 *   workspace matches its canonical path (never failing if none exists yet).
 */
export function resolveLocalWorkspaceBinding(
  registry: WorkspaceRegistryLike | undefined,
  stateDir: string,
  input: { workspaceId?: string; directory?: string },
): WorkspaceBinding {
  const workspaceId = input.workspaceId?.trim() || undefined
  const directory = input.directory?.trim() || undefined
  if (workspaceId) {
    const found = (typeof registry?.get === 'function' ? registry.get(workspaceId as WorkspaceId) : undefined)
      ?? readRegistryWorkspaces(registry).find(entry => entry.id === workspaceId)
    const workspacePath = typeof found?.path === 'string' ? found.path.trim() : ''
    if (!found || !workspacePath) {
      throw new WorkspaceBindingError(`Unknown local DSH workspace: ${workspaceId}`, 400)
    }
    if (!isLocalProjectWorkspacePath(workspacePath, stateDir)) {
      throw new WorkspaceBindingError(`Local DSH workspace ${workspaceId} (${workspacePath}) is an internal directory and cannot be bound as a project workspace`, 400)
    }
    if (directory && canonicalWorkspacePath(directory) !== canonicalWorkspacePath(workspacePath)) {
      throw new WorkspaceBindingError(`workspaceId (${workspacePath}) does not match directory (${directory})`, 400)
    }
    return { workspaceId: found.id, directory: workspacePath }
  }
  if (directory) {
    if (isAbsolute(directory)) {
      const targetCanonical = canonicalWorkspacePath(directory)
      const matched = readRegistryWorkspaces(registry).find(entry => {
        const entryPath = typeof entry.path === 'string' ? entry.path.trim() : ''
        return entryPath && isLocalProjectWorkspacePath(entryPath, stateDir)
          && canonicalWorkspacePath(entryPath) === targetCanonical
      })
      if (matched) return { workspaceId: matched.id, directory }
    }
    return { directory }
  }
  return {}
}

/**
 * Resolve partial update inputs (`workspaceId?: string | null`, `directory?: string | null`) into concrete
 * `SuperagentChange` fields while preserving untouched fields and clearing stale `workspaceId` when `directory` moves.
 */
export function resolveWorkspaceUpdate(
  resolveBinding: (input: { workspaceId?: string; directory?: string }) => WorkspaceBinding,
  input: { workspaceId?: string | null; directory?: string | null },
  previous?: Pick<Superagent, 'workspaceId' | 'directory'>,
): { workspaceId?: string | null; directory?: string | null } {
  if (input.workspaceId === undefined && input.directory === undefined) return {}
  if (typeof input.workspaceId === 'string' && input.directory === null) {
    throw new WorkspaceBindingError('Cannot set workspaceId while clearing directory', 400)
  }
  if (typeof input.workspaceId === 'string') {
    const resolved = resolveBinding({
      workspaceId: input.workspaceId,
      ...typeof input.directory === 'string' ? { directory: input.directory } : {},
    })
    return { workspaceId: resolved.workspaceId!, directory: resolved.directory! }
  }
  if (input.workspaceId === null) {
    return {
      workspaceId: null,
      ...input.directory !== undefined ? { directory: input.directory } : {},
    }
  }
  if (input.directory === null) {
    return { directory: null, workspaceId: null }
  }
  const directory = input.directory!
  const resolved = resolveBinding({ directory })
  if (resolved.workspaceId) {
    return { directory: resolved.directory!, workspaceId: resolved.workspaceId }
  }
  if (previous?.workspaceId) {
    const prevDir = previous.directory?.trim()
    const prevCanonical = prevDir && isAbsolute(prevDir) ? canonicalWorkspacePath(prevDir) : prevDir
    const nextCanonical = isAbsolute(directory) ? canonicalWorkspacePath(directory) : directory.trim()
    if (prevCanonical !== nextCanonical) {
      return { directory: resolved.directory!, workspaceId: null }
    }
  }
  return { directory: resolved.directory! }
}
