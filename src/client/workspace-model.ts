/**
 * Stage 2 workspace roster and decision views.
 *
 * The server agent owns `GET workspace-roster` and `POST workspace-roster/activate`, plus
 * `GET/POST workspace-decisions`. Until those routes are on the shared `Api` map, the panel
 * calls them through the same route caller and normalizes the payload locally.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ResidentRoleKind, SuperagentLayer } from '../core/model.ts'
import type { WorkspaceParentSource, WorkspaceParentWarning, WorkspaceParentWarningCode } from '../core/workspace-tree.ts'
import type { Call } from './api.ts'
import { retainWorkspaceDecisionStream, WORKSPACE_DECISION_EVENT } from './a2a-live.ts'
import { usePanel } from './provider.tsx'

export interface WorkspaceTreeNode {
  id: string
  name: string
  cwd: string
  layer?: SuperagentLayer
  roleKind?: ResidentRoleKind
  level: number
  status: string
  summary?: string
  currentFocus?: string
  updatedAt: string
  parentId?: string | null
  parentSource?: WorkspaceParentSource
  parentWarning?: WorkspaceParentWarning
  compressed: boolean
  depth: number
  isRoot?: boolean
  sessionId?: string
  superagentId?: string
}

export interface WorkspaceTreeView {
  root?: WorkspaceTreeNode
  nodes: WorkspaceTreeNode[]
}

export interface WorkspaceRosterRow {
  id: string
  name: string
  cwd: string
  status: string
  layer?: SuperagentLayer
  roleKind?: ResidentRoleKind
  level?: number
  summary?: string
  currentFocus?: string
  updatedAt?: string
  sessionId?: string
  superagentId?: string
  parentId?: string | null
  parentSource?: WorkspaceParentSource
  parentWarning?: WorkspaceParentWarning
  compressed?: boolean
  depth?: number
  isRoot?: boolean
}

export interface WorkspaceRosterView {
  tree: WorkspaceTreeView
  active: WorkspaceRosterRow[]
  archived: WorkspaceRosterRow[]
  activity?: { at?: string; summary?: string; cwd?: string }
}

export type WorkspaceDecisionChoice = 'promote' | 'stage1-template' | 'ignore'

export interface WorkspaceDecisionView {
  id: string
  cwd: string
  triggerJobIds: string[]
  status?: string
  summary?: string
  note?: string
  createdAt?: string
  updatedAt?: string
}

export interface WorkspaceDecisionListView {
  decisions: WorkspaceDecisionView[]
}

export interface PlacedWorkspaceNode {
  node: WorkspaceTreeNode
  children: PlacedWorkspaceNode[]
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}
function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

const VALID_LAYERS = new Set<SuperagentLayer>(['pm', 'specialist'])
const VALID_ROLE_KINDS = new Set<ResidentRoleKind>(['pm', 'architect', 'product', 'uiux', 'developer', 'deployer', 'tester', 'companion', 'custom'])
const VALID_PARENT_SOURCES = new Set<WorkspaceParentSource>(['root', 'explicit', 'path', 'fallback'])
const VALID_WARNING_CODES = new Set<WorkspaceParentWarningCode>(['parent-missing', 'parent-inactive', 'parent-cycle'])

function parseLayer(value: unknown): SuperagentLayer | undefined {
  return typeof value === 'string' && VALID_LAYERS.has(value as SuperagentLayer) ? value as SuperagentLayer : undefined
}
function parseRoleKind(value: unknown): ResidentRoleKind | undefined {
  return typeof value === 'string' && VALID_ROLE_KINDS.has(value as ResidentRoleKind) ? value as ResidentRoleKind : undefined
}
function parseParentSource(value: unknown): WorkspaceParentSource | undefined {
  return typeof value === 'string' && VALID_PARENT_SOURCES.has(value as WorkspaceParentSource) ? value as WorkspaceParentSource : undefined
}
function parseParentWarning(value: unknown): WorkspaceParentWarning | undefined {
  const row = record(value)
  if (!row || typeof row.code !== 'string' || !VALID_WARNING_CODES.has(row.code as WorkspaceParentWarningCode)) return undefined
  const requested = optionalText(row.requestedParentSessionId)
  return requested ? { code: row.code as WorkspaceParentWarningCode, requestedParentSessionId: requested } : undefined
}

export function workspaceNode(value: unknown): WorkspaceTreeNode | undefined {
  const row = record(value)
  if (!row || typeof row.id !== 'string' || !row.id) return undefined
  const layer = parseLayer(row.layer)
  const roleKind = parseRoleKind(row.roleKind)
  const parentSource = parseParentSource(row.parentSource)
  const parentWarning = parseParentWarning(row.parentWarning)
  return {
    id: row.id,
    name: text(row.name, row.id),
    cwd: text(row.cwd),
    ...layer ? { layer } : {},
    ...roleKind ? { roleKind } : {},
    level: typeof row.level === 'number' ? row.level : 1,
    status: text(row.status, 'active'),
    updatedAt: text(row.updatedAt),
    parentId: typeof row.parentId === 'string' ? row.parentId : null,
    ...parentSource ? { parentSource } : {},
    ...parentWarning ? { parentWarning } : {},
    compressed: row.compressed === true,
    depth: typeof row.depth === 'number' ? row.depth : 1,
    ...row.isRoot === true ? { isRoot: true } : {},
    ...optionalText(row.summary) ? { summary: optionalText(row.summary) } : {},
    ...optionalText(row.currentFocus) ? { currentFocus: optionalText(row.currentFocus) } : {},
    ...optionalText(row.sessionId) ? { sessionId: optionalText(row.sessionId) } : {},
    ...optionalText(row.superagentId) ? { superagentId: optionalText(row.superagentId) } : {},
  }
}

export function workspaceRow(value: unknown): WorkspaceRosterRow | undefined {
  const node = workspaceNode(value)
  if (!node) return undefined
  return {
    id: node.id, name: node.name, cwd: node.cwd, status: node.status, level: node.level,
    ...node.layer ? { layer: node.layer } : {},
    ...node.roleKind ? { roleKind: node.roleKind } : {},
    updatedAt: node.updatedAt, parentId: node.parentId, compressed: node.compressed, depth: node.depth,
    ...node.parentSource ? { parentSource: node.parentSource } : {},
    ...node.parentWarning ? { parentWarning: node.parentWarning } : {},
    ...node.isRoot ? { isRoot: true } : {},
    ...node.summary ? { summary: node.summary } : {},
    ...node.currentFocus ? { currentFocus: node.currentFocus } : {},
    ...node.sessionId ? { sessionId: node.sessionId } : {},
    ...node.superagentId ? { superagentId: node.superagentId } : {},
  }
}

function rowToNode(row: WorkspaceRosterRow): WorkspaceTreeNode {
  return {
    id: row.id, name: row.name, cwd: row.cwd, level: row.level ?? 1, status: row.status,
    ...row.layer ? { layer: row.layer } : {},
    ...row.roleKind ? { roleKind: row.roleKind } : {},
    updatedAt: row.updatedAt ?? '', parentId: row.parentId ?? null, compressed: row.compressed === true,
    ...row.parentSource ? { parentSource: row.parentSource } : {},
    ...row.parentWarning ? { parentWarning: row.parentWarning } : {},
    ...row.isRoot ? { isRoot: true } : {},
    depth: row.depth ?? 1,
    ...row.summary ? { summary: row.summary } : {},
    ...row.currentFocus ? { currentFocus: row.currentFocus } : {},
    ...row.sessionId ? { sessionId: row.sessionId } : {},
    ...row.superagentId ? { superagentId: row.superagentId } : {},
  }
}

export function normalizeRoster(value: unknown): WorkspaceRosterView {
  const row = record(value) ?? {}
  const tree = record(row.tree)
  const root = workspaceNode(tree?.root)
  const nodes = (Array.isArray(tree?.nodes) ? tree.nodes : []).flatMap(item => {
    const node = workspaceNode(item)
    return node ? [node] : []
  })
  const active = (Array.isArray(row.active) ? row.active : []).flatMap(item => {
    const next = workspaceRow(item)
    return next ? [next] : []
  })
  const archived = (Array.isArray(row.archived) ? row.archived : []).flatMap(item => {
    const next = workspaceRow(item)
    return next ? [next] : []
  })
  const activity = record(row.activity)
  return {
    tree: { ...root ? { root } : {}, nodes }, active, archived,
    ...activity ? { activity: {
      ...optionalText(activity.at) ? { at: optionalText(activity.at) } : {},
      ...optionalText(activity.summary) ? { summary: optionalText(activity.summary) } : {},
      ...optionalText(activity.cwd) ? { cwd: optionalText(activity.cwd) } : {},
    } } : {},
  }
}

export function normalizeDecisions(value: unknown): WorkspaceDecisionListView {
  const row = record(value) ?? {}
  const decisions = (Array.isArray(row.decisions) ? row.decisions : []).flatMap(item => {
    const decision = record(item)
    if (!decision) return []
    const id = typeof decision.decisionId === 'string' && decision.decisionId
      ? decision.decisionId
      : typeof decision.id === 'string' ? decision.id : ''
    if (!decision || !id) return []
    const jobs = Array.isArray(decision.triggerJobIds) ? decision.triggerJobIds.flatMap(job => typeof job === 'string' ? [job] : []) : []
    return [{
      id, cwd: text(decision.cwd), triggerJobIds: jobs,
      ...optionalText(decision.status) ? { status: optionalText(decision.status) } : {},
      ...optionalText(decision.summary) ? { summary: optionalText(decision.summary) } : {},
      ...optionalText(decision.note) ? { note: optionalText(decision.note) } : {},
      ...optionalText(decision.createdAt) ? { createdAt: optionalText(decision.createdAt) } : {},
      ...optionalText(decision.updatedAt) ? { updatedAt: optionalText(decision.updatedAt) } : {},
    }]
  })
  return { decisions }
}

/** Legacy fallback root id when the backend does not supply `tree.root.id` or `isRoot`. */
export const WORKSPACE_ROOT_ID = 'alice'

/** Whether a workspace tree node or roster row represents the L0 business root (Alice). */
export function isWorkspaceRoot(
  node: Pick<WorkspaceTreeNode, 'id' | 'level' | 'isRoot' | 'parentSource' | 'sessionId'> | Pick<WorkspaceRosterRow, 'id' | 'level' | 'isRoot' | 'parentSource' | 'sessionId'>,
  rootId?: string,
): boolean {
  if (node.isRoot === true || node.level === 0 || node.parentSource === 'root') return true
  if (rootId && (node.id === rootId || node.sessionId === rootId)) return true
  return node.id === WORKSPACE_ROOT_ID
}

/** Alice's workspace root node from the roster tree or active list, when present. */
export function workspaceRootNode(view: WorkspaceRosterView | undefined): WorkspaceTreeNode | undefined {
  if (!view) return undefined
  const root = view.tree.root ?? view.tree.nodes.find(node => isWorkspaceRoot(node))
  if (root) return root
  const active = view.active.find(row => isWorkspaceRoot(row))
  return active ? rowToNode(active) : undefined
}

/** Active dispatch nodes. Archived rows never stay in the tree, even if the server also listed them there. */
export function activeTreeNodes(view: WorkspaceRosterView): WorkspaceTreeNode[] {
  const rootId = view.tree.root?.id
  const archived = new Set(view.archived.map(row => row.id))
  const active = (node: WorkspaceTreeNode) => !isWorkspaceRoot(node, rootId) && !archived.has(node.id) && node.status !== 'archived'
  const nodes = view.tree.nodes.filter(active)
  if (nodes.length > 0) return nodes
  return view.active.filter(row => !isWorkspaceRoot(row, rootId) && row.status !== 'archived' && !archived.has(row.id)).map(rowToNode)
}

/**
 * Compressed path-derived nodes attach directly to Alice (the `-1` line). Explicit-parent nodes and
 * uncompressed nodes always nest under `parentId` when that parent is in the active set.
 */
export function placeWorkspaceNodes(nodes: readonly WorkspaceTreeNode[]): PlacedWorkspaceNode[] {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const children = new Map<string, WorkspaceTreeNode[]>()
  const roots: WorkspaceTreeNode[] = []
  for (const node of nodes) {
    const attach = node.parentSource === 'explicit' || !node.compressed
    const parent = attach && typeof node.parentId === 'string' && byId.has(node.parentId) ? node.parentId : undefined
    if (!parent) roots.push(node)
    else {
      const list = children.get(parent) ?? []
      list.push(node)
      children.set(parent, list)
    }
  }
  const build = (node: WorkspaceTreeNode, trail: Set<string>): PlacedWorkspaceNode => {
    if (trail.has(node.id)) return { node, children: [] }
    const next = new Set(trail)
    next.add(node.id)
    return { node, children: (children.get(node.id) ?? []).map(child => build(child, next)) }
  }
  return roots.map(node => build(node, new Set()))
}

/** A workspace path the activate route will accept: POSIX absolute, or a Windows drive path. */
export function isAbsoluteWorkspacePath(path: string): boolean {
  const value = path.trim()
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)
}

export function fetchWorkspaceRoster(call: Call): Promise<WorkspaceRosterView> {
  return call('GET workspace-roster').then(normalizeRoster)
}

export function activateWorkspace(call: Call, path: string): Promise<{ id: string; status: 'active' }> {
  return call('POST workspace-roster/activate', { body: { path } })
}

export function fetchWorkspaceDecisions(call: Call): Promise<WorkspaceDecisionListView> {
  return call('GET workspace-decisions').then(normalizeDecisions)
}

export function submitWorkspaceDecision(call: Call, id: string, body: {
  choice: WorkspaceDecisionChoice
  silenceMs?: number
  note?: string
}): Promise<unknown> {
  return call('POST workspace-decisions/:id', { id, body })
}

/** One read on mount and again when a `workspace_decision` event arrives. There is no interval. */
export function useWorkspaceQuery<T>(key: string, load: (call: Call) => Promise<T>) {
  const { call } = usePanel()
  const [state, setState] = useState<{ data?: T; unavailable: boolean; loading: boolean }>({ unavailable: false, loading: true })
  const loadRef = useRef(load)
  loadRef.current = load
  const refresh = useRef<() => void>(() => {})
  const reload = useCallback(() => { refresh.current() }, [])
  useEffect(() => {
    let active = true
    const once = async () => {
      try {
        const data = await loadRef.current(call)
        if (active) setState({ data, unavailable: false, loading: false })
      } catch {
        if (active) setState(previous => ({ data: previous.data, unavailable: previous.data === undefined, loading: false }))
      }
    }
    refresh.current = () => { void once() }
    void once()
    const onLive = () => { void once() }
    window.addEventListener(WORKSPACE_DECISION_EVENT, onLive)
    const release = retainWorkspaceDecisionStream()
    return () => {
      active = false
      window.removeEventListener(WORKSPACE_DECISION_EVENT, onLive)
      release()
      refresh.current = () => {}
    }
    // `key` separates roster from decisions; `load` is read through a ref so a new closure does not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call, key])
  return { data: state.data, unavailable: state.unavailable, loading: state.loading, reload }
}
