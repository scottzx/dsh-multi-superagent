/** Alice-rooted workspace tree: active nodes, compressed `-1` links, and an archived fold. */
import { useState, type ReactNode } from 'react'
import { Button, Input } from './controls.tsx'
import type { Presence } from './presence.ts'
import { usePanel } from './provider.tsx'
import { isAbsoluteWorkspacePath, placeWorkspaceNodes, WORKSPACE_ROOT_ID, type PlacedWorkspaceNode, type WorkspaceRosterRow, type WorkspaceTreeNode } from './workspace-model.ts'

export function WorkspaceTree({ root, rootActive, rootPresence, rootPresenceLabel, rootAvatar, nodes, archived, onOpenNode, onOpenRoot, onActivate, renderLeaves }: {
  root?: Pick<WorkspaceTreeNode, 'name'>
  rootActive?: boolean
  rootPresence?: Presence
  rootPresenceLabel?: string
  rootAvatar?: ReactNode
  nodes: readonly WorkspaceTreeNode[]
  archived: readonly WorkspaceRosterRow[]
  onOpenNode: (node: WorkspaceTreeNode) => void
  onOpenRoot?: () => void
  onActivate: (path: string) => Promise<void> | void
  renderLeaves?: (node: WorkspaceTreeNode) => ReactNode
}) {
  const { t } = usePanel()
  const [showArchived, setShowArchived] = useState(false)
  const [path, setPath] = useState('')
  const [pathError, setPathError] = useState(false)
  const [busy, setBusy] = useState(false)
  const placed = placeWorkspaceNodes(nodes)
  // Defense-in-depth: Alice is the permanent L0 root and must never appear in archived workspaces.
  const archivedRows = archived.filter(row => row.id !== WORKSPACE_ROOT_ID)
  const rootName = root?.name?.trim() || t('workspaceAlice')
  const rootRole = rootPresence && rootPresence !== 'idle' && rootPresenceLabel
    ? `${t('workspaceAliceRole')} · ${rootPresenceLabel}`
    : t('workspaceAliceRole')
  const submit = async (value: string) => {
    const next = value.trim()
    if (!isAbsoluteWorkspacePath(next)) { setPathError(true); return }
    setPathError(false)
    setBusy(true)
    try { await onActivate(next); setPath('') }
    finally { setBusy(false) }
  }
  return <div className="dt-ws">
    <ul className="dt-ws-active dt-roster-list">
      <li className="dt-ws-root">
        <button type="button" className="dt-roster-row dt-ws-root-row"
          data-active={rootActive ? 'true' : undefined}
          data-presence={rootPresence}
          onClick={onOpenRoot}>
          {rootAvatar}
          <span className="dt-roster-copy">
            <span className="dt-roster-name"><span title={rootName}>{rootName}</span></span>
            <span className="dt-roster-role dt-roster-status" title={rootRole}>{rootRole}</span>
          </span>
        </button>
        {placed.length > 0 && <ul className="dt-ws-children">
          {placed.map(item => <TreeNode key={item.node.id} item={item} onOpenNode={onOpenNode} renderLeaves={renderLeaves} />)}
        </ul>}
      </li>
    </ul>
    {archivedRows.length > 0 && <div className="dt-ws-archived-wrap">
      <button type="button" className="dt-roster-archived dt-ws-archived-toggle" aria-expanded={showArchived}
        onClick={() => setShowArchived(value => !value)}>
        {t('workspaceArchived', { count: archivedRows.length })}
      </button>
      {showArchived && <ul className="dt-ws-archived dt-roster-list">
        {archivedRows.map(row => <li key={row.id} className="dt-ws-archived-row" data-workspace-id={row.id}>
          <span className="dt-roster-copy">
            <span className="dt-roster-name"><span title={row.name}>{row.name}</span></span>
            <span className="dt-roster-role dt-mono" title={row.cwd}>{row.cwd}</span>
          </span>
          <button type="button" className="dt-roster-archive dt-ws-revive" aria-label={t('workspaceRevive')}
            onClick={() => { void submit(row.cwd) }}>{t('workspaceRevive')}</button>
        </li>)}
      </ul>}
    </div>}
    <form className="dt-ws-activate" onSubmit={event => { event.preventDefault(); void submit(path) }}>
      <Input value={path} spellCheck={false} aria-label={t('workspaceActivateLabel')} placeholder={t('workspaceActivatePlaceholder')}
        onChange={event => { setPath(event.target.value); setPathError(false) }} />
      <Button variant="outline" size="sm" disabled={busy} type="submit">{t('workspaceActivate')}</Button>
      {pathError && <p className="dt-roster-empty" role="alert">{t('workspaceActivateNeedAbsolute')}</p>}
    </form>
  </div>
}

function TreeNode({ item, onOpenNode, renderLeaves }: {
  item: PlacedWorkspaceNode
  onOpenNode: (node: WorkspaceTreeNode) => void
  renderLeaves?: (node: WorkspaceTreeNode) => ReactNode
}) {
  const { t } = usePanel()
  const { node } = item
  const leaves = renderLeaves?.(node)
  const nested = item.children.length > 0 || !!leaves
  const [open, setOpen] = useState(true)
  return <li className={node.compressed ? 'dt-ws-node dt-ws-direct' : 'dt-ws-node'} data-node-id={node.id}
    data-compressed={node.compressed ? 'true' : 'false'} data-depth={node.depth}>
    <div className="dt-roster-line">
      {nested ? <button type="button" className="dt-roster-twist" aria-expanded={open}
        aria-label={open ? t('rosterCollapse') : t('rosterExpand')} onClick={() => setOpen(value => !value)}>{open ? '▾' : '▸'}</button>
        : <span className="dt-ws-twist-gap" aria-hidden />}
      <button type="button" className="dt-roster-row dt-ws-node-row" onClick={() => onOpenNode(node)}>
        {node.compressed && <span className="dt-ws-compress" aria-label={t('workspaceCompressed')}>{t('workspaceCompressed')}</span>}
        <span className="dt-roster-copy">
          <span className="dt-roster-name"><span title={node.name}>{node.name}</span></span>
          {node.summary && <span className="dt-roster-role dt-ws-summary" title={node.summary}>{node.summary}</span>}
          {node.currentFocus && <span className="dt-roster-role dt-ws-focus" title={node.currentFocus}>{node.currentFocus}</span>}
          {node.status && <span className="dt-roster-role dt-roster-status dt-ws-status" title={node.status}>{node.status}</span>}
          {node.cwd && <span className="dt-roster-role dt-mono dt-ws-cwd" title={node.cwd}>{node.cwd}</span>}
        </span>
      </button>
    </div>
    {nested && open && <ul className="dt-ws-children dt-roster-children">
      {item.children.map(child => <TreeNode key={child.node.id} item={child} onOpenNode={onOpenNode} renderLeaves={renderLeaves} />)}
      {leaves}
    </ul>}
  </li>
}
