/** Path-compressed workspace tree. Alice is the only root; empty directories are not nodes. */
import { dirname, isAbsolute, sep } from 'node:path'
import { canonicalWorkspacePath } from '../infra/workspace-path.ts'
import { ALICE_ID, type ResidentStatus } from './model.ts'

/** Id of the level-0 Alice node. A resident cannot occupy it twice. */
export const WORKSPACE_ROOT_ID = ALICE_ID

/**
 * One workspace resident supplied to the tree. A Superagent satisfies this: its project `directory` is the workspace
 * when `cwd` is absent. Activity state is whatever the caller passes; this module does not store it.
 */
export interface WorkspaceResident {
  id: string
  name: string
  /** Workspace path. Wins over `directory` when both are set. */
  cwd?: string
  /** Roster project directory, used when `cwd` is absent. */
  directory?: string
  /** Capability level. Absent means 1. This is not the tree depth. */
  level?: number
  /** Absent means active. */
  status?: ResidentStatus
  summary?: string
  currentFocus?: string
  updatedAt?: string
  sessionId?: string
  superagentId?: string
}

/** One node of the logical tree, or one detached archived resident. */
export interface WorkspaceTreeNode {
  id: string
  name: string
  cwd: string
  /** Capability level. Alice is 0. */
  level: number
  status: ResidentStatus
  summary?: string
  currentFocus?: string
  updatedAt?: string
  sessionId?: string
  superagentId?: string
  /** Logical parent. Absent on Alice and on archived residents. */
  parentId?: string
  /** True when the physical parent directory is not the logical parent's workspace. */
  compressed: boolean
  /** Depth in the logical tree. Alice is 0. Archived residents are 0 because they are not in the tree. */
  depth: number
  children: WorkspaceTreeNode[]
}

/** Alice at the root, every active resident reachable from it, and archived residents kept beside the tree. */
export interface WorkspaceTree {
  root: WorkspaceTreeNode
  /** Preorder, Alice first. The same objects as `root` and `children`. */
  nodes: WorkspaceTreeNode[]
  /** Archived residents. They are not parents and not reachable from `root`. */
  archived: WorkspaceTreeNode[]
}

interface Placed { id: string; name: string; cwd: string; level: number; status: ResidentStatus; summary?: string; currentFocus?: string; updatedAt?: string; sessionId?: string; superagentId?: string }

function text(value: string | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function residentPath(resident: WorkspaceResident): string | undefined {
  const raw = text(resident.cwd)?.trim() || text(resident.directory)?.trim() || ''
  if (!raw || !isAbsolute(raw)) return undefined
  const canonical = canonicalWorkspacePath(raw)
  return isAbsolute(canonical) ? canonical : undefined
}

function placedFrom(resident: WorkspaceResident, cwd: string, status: ResidentStatus): Placed {
  const summary = text(resident.summary)
  const currentFocus = text(resident.currentFocus)
  const updatedAt = text(resident.updatedAt)
  const sessionId = text(resident.sessionId)?.trim() || undefined
  const superagentId = text(resident.superagentId)?.trim() || undefined
  const level = typeof resident.level === 'number' && Number.isFinite(resident.level) ? resident.level : 1
  return {
    id: resident.id.trim(), name: text(resident.name)?.trim() ? resident.name : resident.id.trim(), cwd, level, status,
    ...summary !== undefined ? { summary } : {},
    ...currentFocus !== undefined ? { currentFocus } : {},
    ...updatedAt !== undefined ? { updatedAt } : {},
    ...sessionId !== undefined ? { sessionId } : {},
    ...superagentId !== undefined ? { superagentId } : {},
  }
}

/** Active and archived placements. Relative paths, blank ids and duplicate ids are left out. Alice's id is reserved. */
function placements(residents: readonly WorkspaceResident[]): { active: Placed[]; archived: Placed[] } {
  const active: Placed[] = []
  const archived: Placed[] = []
  const seen = new Set<string>([WORKSPACE_ROOT_ID])
  const list = Array.isArray(residents) ? residents : []
  for (const resident of list) {
    if (!resident || typeof resident.id !== 'string') continue
    const id = resident.id.trim()
    if (!id || seen.has(id)) continue
    const cwd = residentPath(resident)
    if (!cwd) continue
    seen.add(id)
    const status: ResidentStatus = resident.status === 'archived' ? 'archived' : 'active'
    const placed = placedFrom({ ...resident, id }, cwd, status)
    if (status === 'archived') archived.push(placed)
    else active.push(placed)
  }
  return { active, archived }
}

/** `ancestor` strictly contains `descendant` as a directory prefix. Equal paths do not. */
function strictPrefix(ancestor: string, descendant: string): boolean {
  if (!ancestor || !descendant || ancestor === descendant) return false
  if (ancestor === sep) return descendant.startsWith(sep) && descendant !== sep
  const prefix = ancestor.endsWith(sep) ? ancestor : ancestor + sep
  return descendant.startsWith(prefix)
}

function byPathThenId(a: { cwd: string; id: string }, b: { cwd: string; id: string }): number {
  if (a.cwd < b.cwd) return -1
  if (a.cwd > b.cwd) return 1
  if (a.id < b.id) return -1
  if (a.id > b.id) return 1
  return 0
}

/** Longest containing cwd, then smallest id. */
function nearer(candidate: Placed, best: Placed | undefined): boolean {
  if (!best) return true
  if (candidate.cwd.length !== best.cwd.length) return candidate.cwd.length > best.cwd.length
  return candidate.id < best.id
}

function nodeFrom(placed: Placed, status: ResidentStatus): WorkspaceTreeNode {
  return {
    id: placed.id, name: placed.name, cwd: placed.cwd, level: placed.level, status,
    ...placed.summary !== undefined ? { summary: placed.summary } : {},
    ...placed.currentFocus !== undefined ? { currentFocus: placed.currentFocus } : {},
    ...placed.updatedAt !== undefined ? { updatedAt: placed.updatedAt } : {},
    ...placed.sessionId !== undefined ? { sessionId: placed.sessionId } : {},
    ...placed.superagentId !== undefined ? { superagentId: placed.superagentId } : {},
    compressed: false, depth: 0, children: [],
  }
}

function rootNode(rootHome: string, rootName: string): WorkspaceTreeNode {
  const cwd = canonicalWorkspacePath(typeof rootHome === 'string' && rootHome.trim() ? rootHome : '.')
  return {
    id: WORKSPACE_ROOT_ID, name: rootName, cwd: isAbsolute(cwd) ? cwd : cwd || '.', level: 0, status: 'active',
    parentId: undefined, compressed: false, depth: 0, children: [],
  }
}

function linkActive(active: readonly Placed[], root: WorkspaceTreeNode): WorkspaceTreeNode[] {
  const nodes = active.map(placed => nodeFrom(placed, 'active'))
  const byId = new Map(nodes.map(node => [node.id, node]))
  for (const node of nodes) {
    let parent = root
    let best: Placed | undefined
    for (const candidate of active) {
      if (candidate.id === node.id || !strictPrefix(candidate.cwd, node.cwd)) continue
      // Alice is the global organizational root. A resident whose path contains Alice's home is still Alice's child.
      if (strictPrefix(candidate.cwd, root.cwd)) continue
      if (nearer(candidate, best)) best = candidate
    }
    if (best) parent = byId.get(best.id) ?? root
    node.parentId = parent.id
    node.compressed = dirname(node.cwd) !== parent.cwd
    parent.children.push(node)
  }
  const walk = (node: WorkspaceTreeNode, depth: number): void => {
    node.depth = depth
    node.children.sort(byPathThenId)
    for (const child of node.children) walk(child, depth + 1)
  }
  walk(root, 0)
  const flat: WorkspaceTreeNode[] = []
  const visit = (node: WorkspaceTreeNode): void => {
    flat.push(node)
    for (const child of node.children) visit(child)
  }
  visit(root)
  return flat
}

/**
 * Build the logical workspace tree.
 *
 * Alice is always the level-0 root, even when some resident path contains `rootHome` and even when a resident is not
 * under that home. Only active residents become nodes. Each hangs from the active resident with the longest canonical
 * path that strictly contains it, or from Alice when there is none. Equal paths are siblings; the smallest id wins a
 * tie for descendants. `compressed` is set when that logical parent is not the physical parent directory, which is how
 * an empty intermediate directory disappears instead of becoming a shell node. Archived residents are returned beside
 * the tree so a later rebuild collapses their children upward.
 */
export function buildWorkspaceTree(residents: readonly WorkspaceResident[], rootHome: string, rootName = 'Alice'): WorkspaceTree {
  const root = rootNode(rootHome, rootName)
  const { active, archived } = placements(residents)
  const nodes = linkActive(active, root)
  const archivedNodes = archived.sort(byPathThenId).map(placed => nodeFrom(placed, 'archived'))
  return { root, nodes, archived: archivedNodes }
}

function ancestorPlacement(cwd: string, active: readonly Placed[]): Placed | undefined {
  const canonical = canonicalWorkspacePath(cwd)
  let best: Placed | undefined
  for (const candidate of active) {
    if (!strictPrefix(candidate.cwd, canonical)) continue
    if (nearer(candidate, best)) best = candidate
  }
  return best
}

/**
 * The active resident whose workspace strictly contains `cwd`, preferring the longest path and then the smallest id.
 * Alice when no active resident does. A resident does not count as an ancestor of its own workspace.
 */
export function nearestActiveAncestor(cwd: string, residents: readonly WorkspaceResident[], rootHome: string): WorkspaceTreeNode {
  const tree = buildWorkspaceTree(residents, rootHome)
  const best = ancestorPlacement(cwd, tree.nodes.filter(node => node.id !== WORKSPACE_ROOT_ID))
  return tree.nodes.find(node => node.id === best?.id) ?? tree.root
}

/**
 * The active resident that owns `path`: the longest canonical workspace equal to it or strictly containing it.
 * Alice only when no active resident matches. A resident at the same path as Alice wins over Alice.
 */
export function workspaceOwnerOf(path: string, residents: readonly WorkspaceResident[], rootHome: string): WorkspaceTreeNode {
  const tree = buildWorkspaceTree(residents, rootHome)
  const canonical = canonicalWorkspacePath(path)
  let best: WorkspaceTreeNode | undefined
  for (const node of tree.nodes) {
    if (node.id === WORKSPACE_ROOT_ID) continue
    if (node.cwd !== canonical && !strictPrefix(node.cwd, canonical)) continue
    if (!best || node.cwd.length > best.cwd.length || (node.cwd.length === best.cwd.length && node.id < best.id)) best = node
  }
  return best ?? tree.root
}
