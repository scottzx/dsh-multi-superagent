/** Alice-rooted workspace tree: active nodes, compressed `-1` links, collapsible leaves, and an archived fold. */
import { useState, type ReactNode } from 'react'
import { Button, Input } from './controls.tsx'
import type { Presence } from './presence.ts'
import { usePanel } from './provider.tsx'
import { isAbsoluteWorkspacePath, placeWorkspaceNodes, WORKSPACE_ROOT_ID, type PlacedWorkspaceNode, type WorkspaceRosterRow, type WorkspaceTreeNode } from './workspace-model.ts'

export interface WorkspaceNodeMeta {
  avatar?: ReactNode
  active?: boolean
  presence?: Presence
  presenceLabel?: string
  disabled?: boolean
  hasLeaves?: boolean
  leafCount?: number
  leafCountTitle?: string
  forceExpandLeaves?: boolean
}

export function WorkspaceTree({
  root, rootActive, rootPresence, rootPresenceLabel, rootAvatar,
  rootOpen = true, onToggleRoot,
  nodes, archived, onOpenNode, onOpenRoot, onActivate,
  nodeMeta, renderLeaves,
  isNodeExpanded, onToggleNode,
  isLeavesExpanded, onToggleLeaves,
  forceExpandTree = false,
}: {
  root?: Pick<WorkspaceTreeNode, 'name'>
  rootActive?: boolean
  rootPresence?: Presence
  rootPresenceLabel?: string
  rootAvatar?: ReactNode
  rootOpen?: boolean
  onToggleRoot?: () => void
  nodes: readonly WorkspaceTreeNode[]
  archived: readonly WorkspaceRosterRow[]
  onOpenNode: (node: WorkspaceTreeNode) => void
  onOpenRoot?: () => void
  onActivate: (path: string) => Promise<void> | void
  nodeMeta?: (node: WorkspaceTreeNode) => WorkspaceNodeMeta
  renderLeaves?: (node: WorkspaceTreeNode) => ReactNode
  isNodeExpanded?: (nodeId: string, defaultOpen: boolean) => boolean
  onToggleNode?: (nodeId: string, nextOpen: boolean) => void
  isLeavesExpanded?: (nodeId: string, defaultOpen: boolean) => boolean
  onToggleLeaves?: (nodeId: string, nextOpen: boolean) => void
  forceExpandTree?: boolean
}) {
  const { t } = usePanel()
  const [showArchived, setShowArchived] = useState(false)
  const [localRootOpen, setLocalRootOpen] = useState(rootOpen)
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
  const effectiveRootOpen = forceExpandTree || (onToggleRoot ? rootOpen : localRootOpen)
  const toggleRoot = () => {
    if (onToggleRoot) onToggleRoot()
    else setLocalRootOpen(value => !value)
  }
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
        <div className="dt-roster-line">
          {placed.length > 0
            ? <button type="button" className="dt-roster-twist dt-ws-root-twist" aria-expanded={effectiveRootOpen}
                aria-label={effectiveRootOpen ? t('rosterCollapse') : t('rosterExpand')}
                onClick={toggleRoot}>{effectiveRootOpen ? '▾' : '▸'}</button>
            : <span className="dt-ws-twist-gap" aria-hidden />}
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
        </div>
        {placed.length > 0 && effectiveRootOpen && <ul className="dt-ws-children">
          {placed.map(item => <TreeNode key={item.node.id} item={item} onOpenNode={onOpenNode}
            nodeMeta={nodeMeta} renderLeaves={renderLeaves}
            isNodeExpanded={isNodeExpanded} onToggleNode={onToggleNode}
            isLeavesExpanded={isLeavesExpanded} onToggleLeaves={onToggleLeaves}
            forceExpandTree={forceExpandTree} />)}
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

function cwdBasename(cwd: string): string {
  const trimmed = cwd.replace(/\/+$/, '')
  return trimmed.split('/').pop() || trimmed
}

function TreeNode({
  item, onOpenNode, nodeMeta, renderLeaves,
  isNodeExpanded, onToggleNode, isLeavesExpanded, onToggleLeaves, forceExpandTree,
}: {
  item: PlacedWorkspaceNode
  onOpenNode: (node: WorkspaceTreeNode) => void
  nodeMeta?: (node: WorkspaceTreeNode) => WorkspaceNodeMeta
  renderLeaves?: (node: WorkspaceTreeNode) => ReactNode
  isNodeExpanded?: (nodeId: string, defaultOpen: boolean) => boolean
  onToggleNode?: (nodeId: string, nextOpen: boolean) => void
  isLeavesExpanded?: (nodeId: string, defaultOpen: boolean) => boolean
  onToggleLeaves?: (nodeId: string, nextOpen: boolean) => void
  forceExpandTree?: boolean
}) {
  const { t } = usePanel()
  const { node } = item
  const meta = nodeMeta?.(node)
  const hasChildren = item.children.length > 0
  // Leaf availability is determined up front so an empty SpecialistLeaves never shows a dead twistie.
  const precomputedLeaves = meta?.hasLeaves !== undefined ? undefined : renderLeaves?.(node)
  const hasLeaves = meta?.hasLeaves ?? Boolean(precomputedLeaves)
  const nested = hasChildren || hasLeaves
  // Workspace hierarchy nodes default expanded; leaf-only specialist rows default collapsed.
  const defaultOpen = hasChildren
  const [localOpen, setLocalOpen] = useState(defaultOpen)
  const [localLeavesOpen, setLocalLeavesOpen] = useState(false)
  const storedOpen = isNodeExpanded ? isNodeExpanded(node.id, defaultOpen) : localOpen
  const open = (hasChildren && Boolean(forceExpandTree)) || Boolean(meta?.forceExpandLeaves) || storedOpen
  const storedLeavesOpen = isLeavesExpanded ? isLeavesExpanded(node.id, false) : localLeavesOpen
  const leavesOpen = Boolean(meta?.forceExpandLeaves) || (hasChildren ? storedLeavesOpen : open)
  const toggleNode = () => {
    const next = !open
    if (onToggleNode) onToggleNode(node.id, next)
    else setLocalOpen(next)
  }
  const toggleLeaves = () => {
    const next = !leavesOpen
    if (onToggleLeaves) onToggleLeaves(node.id, next)
    else setLocalLeavesOpen(next)
  }

  // Only show the `-1` compression indicator on genuine multi-level links, not every L1 direct child of Alice.
  const showCompressedBadge = node.compressed && !!node.parentId && node.parentId !== WORKSPACE_ROOT_ID
  const statusLabel = node.status && node.status !== 'active'
    ? (node.status === 'disabled' ? t('superagentDisabled') : node.status)
    : undefined
  const presencePart = meta?.presence && meta.presence !== 'idle' ? meta.presenceLabel : undefined
  const subtitleParts = [node.summary?.trim(), node.currentFocus?.trim(), statusLabel, presencePart].filter(Boolean) as string[]
  const cwdBase = node.cwd ? cwdBasename(node.cwd) : ''
  const subtitle = subtitleParts.length > 0
    ? subtitleParts.join(' · ')
    : (cwdBase && cwdBase.toLocaleLowerCase() !== node.name.trim().toLocaleLowerCase() ? cwdBase : '')
  const rowTitle = [node.name, node.summary?.trim(), node.currentFocus?.trim(), node.cwd].filter(Boolean).join('\n')

  const renderedLeaves = open && hasLeaves && leavesOpen
    ? (precomputedLeaves !== undefined ? precomputedLeaves : renderLeaves?.(node))
    : null

  return <li className={node.compressed ? 'dt-ws-node dt-ws-direct' : 'dt-ws-node'} data-node-id={node.id}
    data-compressed={node.compressed ? 'true' : 'false'}
    data-compressed-badge={showCompressedBadge ? 'true' : undefined}
    data-depth={node.depth}>
    <div className="dt-roster-line">
      {nested ? <button type="button" className="dt-roster-twist" aria-expanded={open}
        aria-label={open ? t('rosterCollapse') : t('rosterExpand')} onClick={toggleNode}>{open ? '▾' : '▸'}</button>
        : <span className="dt-ws-twist-gap" aria-hidden />}
      <button type="button" className="dt-roster-row dt-ws-node-row"
        data-active={meta?.active ? 'true' : undefined}
        data-presence={meta?.presence}
        disabled={meta?.disabled}
        title={rowTitle}
        onClick={() => onOpenNode(node)}>
        {showCompressedBadge && <span className="dt-ws-compress" aria-label={t('workspaceCompressed')}>{t('workspaceCompressed')}</span>}
        {meta?.avatar}
        <span className="dt-roster-copy">
          <span className="dt-roster-name">
            <span title={node.name}>{node.name}</span>
            {hasLeaves && (meta?.leafCount ?? 0) > 0 && (
              <span className="dt-roster-pill dt-ws-leaf-count" title={meta?.leafCountTitle ?? String(meta?.leafCount)}>
                {meta?.leafCount}
              </span>
            )}
          </span>
          {subtitle && <span className="dt-roster-role dt-ws-subtitle" title={node.cwd || subtitle}>{subtitle}</span>}
        </span>
      </button>
    </div>
    {nested && open && <ul className="dt-ws-children dt-roster-children">
      {item.children.map(child => <TreeNode key={child.node.id} item={child} onOpenNode={onOpenNode}
        nodeMeta={nodeMeta} renderLeaves={renderLeaves}
        isNodeExpanded={isNodeExpanded} onToggleNode={onToggleNode}
        isLeavesExpanded={isLeavesExpanded} onToggleLeaves={onToggleLeaves}
        forceExpandTree={forceExpandTree} />)}
      {hasChildren && hasLeaves && <li>
        <button type="button" className="dt-roster-archived dt-ws-leaves-toggle" aria-expanded={leavesOpen}
          onClick={toggleLeaves}>
          {leavesOpen ? `▾ ${t('rosterCollapse')}` : `▸ ${t('rosterExpand')} (${meta?.leafCount ?? 1})`}
        </button>
      </li>}
      {renderedLeaves}
    </ul>}
  </li>
}
