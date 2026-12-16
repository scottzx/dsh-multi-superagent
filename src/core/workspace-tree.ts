/** Logical workspace tree: explicit parent > path-compressed workspace hierarchy > L0 business root (Alice). */
import { dirname, isAbsolute, sep } from 'node:path'
import { canonicalWorkspacePath } from '../infra/workspace-path.ts'
import { ALICE_ID, type ResidentRoleKind, type ResidentStatus, type Superagent, type SuperagentLayer } from './model.ts'

/** Default id of the level-0 Alice node when no native root session id is provided. */
export const WORKSPACE_ROOT_ID = ALICE_ID

/** How a node's logical parent in the workspace tree was determined. */
export type WorkspaceParentSource = 'root' | 'explicit' | 'path' | 'fallback'
/** Why an explicit `parentSessionId` could not be honored and fell back to path derivation or root. */
export type WorkspaceParentWarningCode = 'parent-missing' | 'parent-inactive' | 'parent-cycle'
/** Diagnostic warning recorded when a resident's explicit `parentSessionId` could not be applied. */
export interface WorkspaceParentWarning {
  code: WorkspaceParentWarningCode
  requestedParentSessionId: string
}

/**
 * One workspace resident supplied to the tree. A Superagent satisfies this: its project `directory` is the workspace
 * when `cwd` is absent. Residents without a bound `cwd` are still preserved in the tree.
 */
export interface WorkspaceResident {
  id: string
  name: string
  /** Workspace path. Wins over `directory` when both are set. */
  cwd?: string
  /** Roster project directory, used when `cwd` is absent. */
  directory?: string
  /** Explicit capability layer. Absent defaults to `pm`. */
  layer?: SuperagentLayer
  /** Optional resident role archetype. */
  roleKind?: ResidentRoleKind
  /** Explicit parent resident session id. Takes precedence over workspace path derivation. */
  parentSessionId?: string
  /** Marks the L0 root entry so it is never duplicated as a child of root. */
  isRoot?: boolean
  /** Disabled residents are treated as inactive for parent resolution and excluded from the active tree. */
  disabled?: Superagent['disabled']
  /** Explicit `false` marks a demoted non-resident session, treated as inactive. */
  resident?: boolean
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
  /** Canonical workspace path, or empty string when unbound. */
  cwd: string
  /** Capability layer. Root is `pm`. */
  layer: SuperagentLayer
  roleKind?: ResidentRoleKind
  /** Capability level. Root is 0. */
  level: number
  status: ResidentStatus
  summary?: string
  currentFocus?: string
  updatedAt?: string
  sessionId?: string
  superagentId?: string
  /** Logical parent. Absent on root and on archived residents. */
  parentId?: string
  /** How the logical parent was determined. */
  parentSource: WorkspaceParentSource
  /** Present when an explicit `parentSessionId` failed validation and fell back to path derivation or root. */
  parentWarning?: WorkspaceParentWarning
  /** True when the physical parent directory is not the logical parent's workspace. */
  compressed: boolean
  /** Depth in the logical tree. Root is 0. Archived residents are 0 because they are not in the tree. */
  depth: number
  children: WorkspaceTreeNode[]
}

/** Root node, every active resident reachable from it, and archived residents kept beside the tree. */
export interface WorkspaceTree {
  root: WorkspaceTreeNode
  /** Preorder, root first. The same objects as `root` and `children`. */
  nodes: WorkspaceTreeNode[]
  /** Archived residents. They are not parents and not reachable from `root`. */
  archived: WorkspaceTreeNode[]
}

interface Placed {
  id: string
  name: string
  cwd: string
  layer: SuperagentLayer
  roleKind?: ResidentRoleKind
  parentSessionId?: string
  level: number
  status: ResidentStatus
  summary?: string
  currentFocus?: string
  updatedAt?: string
  sessionId?: string
  superagentId?: string
}

function text(value: string | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function residentPath(resident: WorkspaceResident): string {
  const raw = text(resident.cwd)?.trim() || text(resident.directory)?.trim() || ''
  if (!raw || !isAbsolute(raw)) return ''
  const canonical = canonicalWorkspacePath(raw)
  return isAbsolute(canonical) ? canonical : ''
}

function placedFrom(resident: WorkspaceResident, cwd: string, status: ResidentStatus): Placed {
  const summary = text(resident.summary)
  const currentFocus = text(resident.currentFocus)
  const updatedAt = text(resident.updatedAt)
  const sessionId = text(resident.sessionId)?.trim() || undefined
  const superagentId = text(resident.superagentId)?.trim() || undefined
  const parentSessionId = text(resident.parentSessionId)?.trim() || undefined
  const level = typeof resident.level === 'number' && Number.isFinite(resident.level) ? resident.level : 1
  const layer: SuperagentLayer = resident.layer ?? 'pm'
  return {
    id: resident.id.trim(),
    name: text(resident.name)?.trim() ? resident.name : resident.id.trim(),
    cwd,
    layer,
    ...resident.roleKind !== undefined ? { roleKind: resident.roleKind } : {},
    ...parentSessionId !== undefined ? { parentSessionId } : {},
    level,
    status,
    ...summary !== undefined ? { summary } : {},
    ...currentFocus !== undefined ? { currentFocus } : {},
    ...updatedAt !== undefined ? { updatedAt } : {},
    ...sessionId !== undefined ? { sessionId } : {},
    ...superagentId !== undefined ? { superagentId } : {},
  }
}

/** Active and archived placements. Blank ids, duplicate ids and root entries are left out; unbound residents stay in. */
function placements(
  residents: readonly WorkspaceResident[],
  rootId: string,
): { active: Placed[]; archived: Placed[]; inactiveRefs: Set<string>; rootRefs: Set<string> } {
  const active: Placed[] = []
  const archived: Placed[] = []
  const inactiveRefs = new Set<string>()
  const rootRefs = new Set<string>([rootId])
  const seen = new Set<string>([rootId])
  const list = Array.isArray(residents) ? residents : []
  for (const resident of list) {
    if (!resident || typeof resident.id !== 'string') continue
    const id = resident.id.trim()
    if (!id) continue
    const sessionId = text(resident.sessionId)?.trim() || undefined
    if (id === rootId || resident.isRoot === true) {
      rootRefs.add(id)
      if (sessionId) rootRefs.add(sessionId)
      continue
    }
    if (seen.has(id)) continue
    seen.add(id)
    const cwd = residentPath(resident)
    const status: ResidentStatus = resident.status === 'archived' ? 'archived' : 'active'
    const inactive = status === 'archived' || Boolean(resident.disabled) || resident.resident === false
    const placed = placedFrom({ ...resident, id }, cwd, status)
    if (inactive) {
      inactiveRefs.add(id)
      if (sessionId) inactiveRefs.add(sessionId)
      if (status === 'archived') archived.push(placed)
    } else {
      active.push(placed)
    }
  }
  return { active, archived, inactiveRefs, rootRefs }
}

/** `ancestor` strictly contains `descendant` as a directory prefix. Equal or empty paths do not. */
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

/** Longest containing cwd, then PM over specialist, then smallest id. */
function nearer(
  candidate: Pick<Placed, 'cwd' | 'layer' | 'id'>,
  best: Pick<Placed, 'cwd' | 'layer' | 'id'> | undefined,
): boolean {
  if (!best) return true
  if (candidate.cwd.length !== best.cwd.length) return candidate.cwd.length > best.cwd.length
  const candidatePm = candidate.layer === 'pm'
  const bestPm = best.layer === 'pm'
  if (candidatePm !== bestPm) return candidatePm
  return candidate.id < best.id
}

function nodeFrom(placed: Placed, status: ResidentStatus): WorkspaceTreeNode {
  return {
    id: placed.id,
    name: placed.name,
    cwd: placed.cwd,
    layer: placed.layer,
    ...placed.roleKind !== undefined ? { roleKind: placed.roleKind } : {},
    level: placed.level,
    status,
    ...placed.summary !== undefined ? { summary: placed.summary } : {},
    ...placed.currentFocus !== undefined ? { currentFocus: placed.currentFocus } : {},
    ...placed.updatedAt !== undefined ? { updatedAt: placed.updatedAt } : {},
    ...placed.sessionId !== undefined ? { sessionId: placed.sessionId } : {},
    ...placed.superagentId !== undefined ? { superagentId: placed.superagentId } : {},
    parentSource: 'path',
    compressed: false,
    depth: 0,
    children: [],
  }
}

function rootNode(rootHome: string, rootName: string, rootId: string): WorkspaceTreeNode {
  const cwd = canonicalWorkspacePath(typeof rootHome === 'string' && rootHome.trim() ? rootHome : '.')
  return {
    id: rootId,
    name: rootName,
    cwd: isAbsolute(cwd) ? cwd : cwd || '.',
    layer: 'pm',
    level: 0,
    status: 'active',
    parentId: undefined,
    parentSource: 'root',
    compressed: false,
    depth: 0,
    children: [],
  }
}

function linkActive(
  active: readonly Placed[],
  inactiveRefs: ReadonlySet<string>,
  rootRefs: ReadonlySet<string>,
  root: WorkspaceTreeNode,
): WorkspaceTreeNode[] {
  const nodes = active.map(placed => nodeFrom(placed, 'active'))
  const byId = new Map(nodes.map(node => [node.id, node]))
  const bySessionId = new Map<string, WorkspaceTreeNode>()
  for (const node of nodes) {
    if (node.sessionId && !bySessionId.has(node.sessionId)) bySessionId.set(node.sessionId, node)
  }
  const placedById = new Map(active.map(placed => [placed.id, placed]))

  const resolveExplicitTarget = (ref: string): WorkspaceTreeNode | undefined => {
    if (rootRefs.has(ref)) return root
    return byId.get(ref) ?? bySessionId.get(ref)
  }

  // Pass 1: evaluate explicit parentSessionId links with cycle/missing/inactive detection.
  const explicitParent = new Map<string, WorkspaceTreeNode>()
  const fellBack = new Set<string>()
  for (const node of nodes) {
    const requested = placedById.get(node.id)?.parentSessionId
    if (!requested) continue
    const target = resolveExplicitTarget(requested)
    if (!target) {
      node.parentWarning = {
        code: inactiveRefs.has(requested) ? 'parent-inactive' : 'parent-missing',
        requestedParentSessionId: requested,
      }
      fellBack.add(node.id)
      continue
    }
    if (target.id === node.id) {
      node.parentWarning = { code: 'parent-cycle', requestedParentSessionId: requested }
      fellBack.add(node.id)
      continue
    }
    // Check whether following explicit links from target cycles back to this node.
    let cycle = false
    const seen = new Set<string>([node.id])
    let cursor: WorkspaceTreeNode | undefined = target
    while (cursor && cursor.id !== root.id) {
      if (seen.has(cursor.id)) {
        if (cursor.id === node.id) cycle = true
        break
      }
      seen.add(cursor.id)
      const nextReq = placedById.get(cursor.id)?.parentSessionId
      if (!nextReq) break
      cursor = resolveExplicitTarget(nextReq)
    }
    if (cycle) {
      node.parentWarning = { code: 'parent-cycle', requestedParentSessionId: requested }
      fellBack.add(node.id)
      continue
    }
    explicitParent.set(node.id, target)
  }

  const isExplicitDescendantOf = (candidateId: string, ancestorId: string): boolean => {
    const seen = new Set<string>()
    let cursor = explicitParent.get(candidateId)
    while (cursor && cursor.id !== root.id) {
      if (cursor.id === ancestorId) return true
      if (seen.has(cursor.id)) return false
      seen.add(cursor.id)
      cursor = explicitParent.get(cursor.id)
    }
    return false
  }

  // Pass 2: assign final parent (1. explicit > 2. same-cwd PM / longest strict prefix > 3. L0 root).
  const parentOf = new Map<string, WorkspaceTreeNode>()
  for (const node of nodes) {
    const placed = placedById.get(node.id)!
    const explicit = explicitParent.get(node.id)
    if (explicit) {
      parentOf.set(node.id, explicit)
      node.parentId = explicit.id
      node.parentSource = 'explicit'
      node.compressed = false
      continue
    }
    let parent: WorkspaceTreeNode | undefined
    let compressed = false
    if (placed.cwd) {
      // 2a. Same-cwd PM priority for specialists without an explicit parent.
      if (placed.layer === 'specialist') {
        let sameCwdPm: Placed | undefined
        for (const candidate of active) {
          if (candidate.id === placed.id || candidate.layer !== 'pm' || candidate.cwd !== placed.cwd) continue
          if (isExplicitDescendantOf(candidate.id, placed.id)) continue
          if (!sameCwdPm || candidate.id < sameCwdPm.id) sameCwdPm = candidate
        }
        if (sameCwdPm) {
          parent = byId.get(sameCwdPm.id)
          compressed = false
        }
      }
      // 2b. Longest strict parent directory prefix (PM preferred on tie, then lexicographical id).
      if (!parent) {
        let best: Placed | undefined
        for (const candidate of active) {
          if (candidate.id === placed.id || !candidate.cwd || !strictPrefix(candidate.cwd, placed.cwd)) continue
          // Root is the global organizational root. A resident whose path contains root's home stays root's child.
          if (strictPrefix(candidate.cwd, root.cwd)) continue
          if (isExplicitDescendantOf(candidate.id, placed.id)) continue
          if (nearer(candidate, best)) best = candidate
        }
        if (best) {
          parent = byId.get(best.id)
          compressed = dirname(placed.cwd) !== best.cwd
        }
      }
    }
    if (parent) {
      parentOf.set(node.id, parent)
      node.parentId = parent.id
      node.parentSource = 'path'
      node.compressed = compressed
    } else {
      parentOf.set(node.id, root)
      node.parentId = root.id
      node.parentSource = fellBack.has(node.id) ? 'fallback' : 'path'
      node.compressed = placed.cwd ? dirname(placed.cwd) !== root.cwd : false
    }
  }

  // Defensive guarantee: break any residual cycle so every active node is reachable from root.
  for (const node of nodes) {
    const seen = new Set<string>([node.id])
    let cursor = parentOf.get(node.id)
    while (cursor && cursor.id !== root.id) {
      if (seen.has(cursor.id)) {
        parentOf.set(node.id, root)
        node.parentId = root.id
        node.parentSource = 'fallback'
        node.compressed = node.cwd ? dirname(node.cwd) !== root.cwd : false
        break
      }
      seen.add(cursor.id)
      cursor = parentOf.get(cursor.id)
    }
  }

  for (const node of nodes) {
    const parent = parentOf.get(node.id) ?? root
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
 * Hierarchy priority for every active resident:
 * 1. Valid, acyclic explicit `parentSessionId` (`parentSource = 'explicit'`, `compressed = false`);
 * 2. Workspace path derivation: same-cwd active PM for specialists (`compressed = false`), then longest strict parent
 *    directory prefix (PM preferred on tie, then smallest id);
 * 3. L0 business root (`parentSource = 'fallback'` when recovered from a broken explicit parent, else `'path'`).
 *
 * Residents without a bound `cwd` remain in the tree (hanging from their explicit parent or root). Archived residents
 * are returned beside the tree so a later rebuild collapses their children upward.
 */
export function buildWorkspaceTree(
  residents: readonly WorkspaceResident[],
  rootHome: string,
  rootName = 'Alice',
  rootId = WORKSPACE_ROOT_ID,
): WorkspaceTree {
  const resolvedRootId = rootId.trim() || WORKSPACE_ROOT_ID
  const root = rootNode(rootHome, rootName, resolvedRootId)
  const { active, archived, inactiveRefs, rootRefs } = placements(residents, resolvedRootId)
  const nodes = linkActive(active, inactiveRefs, rootRefs, root)
  const archivedNodes = archived.sort(byPathThenId).map(placed => nodeFrom(placed, 'archived'))
  return { root, nodes, archived: archivedNodes }
}

function ancestorNode(cwd: string, active: readonly WorkspaceTreeNode[]): WorkspaceTreeNode | undefined {
  const canonical = canonicalWorkspacePath(cwd)
  let best: WorkspaceTreeNode | undefined
  for (const candidate of active) {
    if (!candidate.cwd || !strictPrefix(candidate.cwd, canonical)) continue
    if (nearer(candidate, best)) best = candidate
  }
  return best
}

/**
 * The active resident whose workspace strictly contains `cwd`, preferring the longest path, then PM, then smallest id.
 * Root when no active resident does. A resident does not count as an ancestor of its own workspace.
 */
export function nearestActiveAncestor(
  cwd: string,
  residents: readonly WorkspaceResident[],
  rootHome: string,
  rootId = WORKSPACE_ROOT_ID,
): WorkspaceTreeNode {
  const tree = buildWorkspaceTree(residents, rootHome, 'Alice', rootId)
  const best = ancestorNode(cwd, tree.nodes.filter(node => node.id !== tree.root.id))
  return best ?? tree.root
}

/**
 * The active resident that owns `path`: the longest canonical workspace equal to it or strictly containing it.
 * Root only when no active resident matches. A resident at the same path as root wins over root.
 */
export function workspaceOwnerOf(
  path: string,
  residents: readonly WorkspaceResident[],
  rootHome: string,
  rootId = WORKSPACE_ROOT_ID,
): WorkspaceTreeNode {
  const tree = buildWorkspaceTree(residents, rootHome, 'Alice', rootId)
  const canonical = canonicalWorkspacePath(path)
  let best: WorkspaceTreeNode | undefined
  for (const node of tree.nodes) {
    if (node.id === tree.root.id || !node.cwd) continue
    if (node.cwd !== canonical && !strictPrefix(node.cwd, canonical)) continue
    if (nearer(node, best)) best = node
  }
  return best ?? tree.root
}
