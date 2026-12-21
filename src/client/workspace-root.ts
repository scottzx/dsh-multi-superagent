/**
 * Pure workspace-root predicates.
 *
 * Deliberately a dependency-free leaf: both the host workspace store (`workspace-model.ts`) and
 * the self-contained Office module (`office/office-model.ts`) need these two helpers. Keeping
 * them here means the Office model does not have to import the host workspace store, which would
 * transitively drag in the panel provider, the global stylesheet and the SSE layer.
 */
import type { WorkspaceParentSource } from '../core/workspace-tree.ts'

/** Legacy fallback root id when the backend does not supply `tree.root.id` or `isRoot`. */
export const WORKSPACE_ROOT_ID = 'alice'

/** The only fields the root predicate reads; both tree nodes and roster rows satisfy it. */
export interface WorkspaceRootLike {
  id: string
  level?: number
  isRoot?: boolean
  parentSource?: WorkspaceParentSource
  sessionId?: string
}

/** Whether a workspace tree node or roster row represents the L0 business root (Alice). */
export function isWorkspaceRoot(node: WorkspaceRootLike, rootId?: string): boolean {
  if (node.isRoot === true || node.level === 0 || node.parentSource === 'root') return true
  if (rootId && (node.id === rootId || node.sessionId === rootId)) return true
  return node.id === WORKSPACE_ROOT_ID
}
