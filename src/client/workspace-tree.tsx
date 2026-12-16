/** Alice-rooted workspace tree: active nodes, compressed `-1` links, collapsible leaves, and a workspace admin modal. */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { notifyWorkspaceChanged } from './a2a-live.ts'
import { Button, Icon, Input, Modal } from './controls.tsx'
import type { Presence } from './presence.ts'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'
import { activateWorkspace, fetchWorkspaceRoster, isAbsoluteWorkspacePath, isWorkspaceRoot, placeWorkspaceNodes,
  WORKSPACE_ROOT_ID, type PlacedWorkspaceNode, type WorkspaceRosterRow, type WorkspaceTreeNode } from './workspace-model.ts'
import { roleKindLabel } from './resident-form.tsx'

/** DSH 0.3 native folder-open / folder-close glyph that swaps to a rotating chevron on hover. */
export function FolderGlyph({ open, active }: { open: boolean; active?: boolean }) {
  return <span className={active ? 'dt-folder-slot dt-folder-active' : 'dt-folder-slot'}
    data-folder-state={open ? 'open' : 'closed'} aria-hidden="true">
    <span className="dt-folder-icon"><Icon name={open ? 'folder-open' : 'folder-close'} size={15} /></span>
    <span className="dt-folder-chevron"><Icon name="chevron-right" size={14} /></span>
  </span>
}

export interface WorkspaceNodeMeta {
  avatar?: ReactNode
  /** Unified folder+avatar icon for nodes with children (replaces dual folder + avatar icons). */
  renderAvatar?: (open: boolean) => ReactNode
  /** Native DSH 0.3 status indicator rendered at the trailing right edge of the row. */
  trailing?: ReactNode
  active?: boolean
  presence?: Presence
  presenceLabel?: string
  disabled?: boolean
  hasLeaves?: boolean
  leafCount?: number
  leafCountTitle?: string
  forceExpandLeaves?: boolean
}

export function WorkspaceAdminBody({ archived, loading = false, rootId, onActivate }: {
  archived: readonly WorkspaceRosterRow[]
  loading?: boolean
  rootId?: string
  onActivate: (path: string) => Promise<void> | void
}) {
  const { t } = usePanel()
  const [path, setPath] = useState('')
  const [pathError, setPathError] = useState(false)
  const [busy, setBusy] = useState(false)
  // Defense-in-depth: Alice is the permanent L0 root and must never appear in archived workspaces.
  const archivedRows = archived.filter(row => !isWorkspaceRoot(row, rootId))
  const submit = async (value: string) => {
    const next = value.trim()
    if (!isAbsoluteWorkspacePath(next)) { setPathError(true); return }
    setPathError(false)
    setBusy(true)
    try { await onActivate(next); setPath('') }
    finally { setBusy(false) }
  }
  return <div className="dt-ws-admin">
    <form className="dt-ws-activate" onSubmit={event => { event.preventDefault(); void submit(path) }}>
      <Input value={path} spellCheck={false} aria-label={t('workspaceActivateLabel')} placeholder={t('workspaceActivatePlaceholder')}
        onChange={event => { setPath(event.target.value); setPathError(false) }} />
      <Button variant="outline" size="sm" disabled={busy} type="submit">{t('workspaceActivate')}</Button>
      {pathError && <p className="dt-error dt-ws-activate-error" role="alert">{t('workspaceActivateNeedAbsolute')}</p>}
    </form>
    <div className="dt-ws-archived-wrap">
      <h3 className="dt-ws-admin-title">{t('workspaceArchivedListTitle', { count: archivedRows.length })}</h3>
      {loading ? <p className="dt-hint">{t('loading')}</p>
        : archivedRows.length > 0 ? <ul className="dt-ws-archived">
          {archivedRows.map(row => <li key={row.id} className="dt-ws-archived-row" data-workspace-id={row.id}>
            <span className="dt-ws-archived-copy">
              <span className="dt-ws-archived-name" title={row.name}>{row.name}</span>
              <span className="dt-ws-archived-cwd dt-mono" title={row.cwd}>{row.cwd}</span>
            </span>
            <Button variant="outline" size="sm" className="dt-ws-revive" disabled={busy} aria-label={t('workspaceRevive')}
              onClick={() => { void submit(row.cwd) }}>{t('workspaceRevive')}</Button>
          </li>)}
        </ul>
        : <p className="dt-hint">{t('workspaceArchivedEmpty')}</p>}
    </div>
  </div>
}

export function WorkspaceAdminModal({ open, onClose, archived, rootId, onActivate, onChanged }: {
  open: boolean
  onClose: () => void
  archived?: readonly WorkspaceRosterRow[]
  rootId?: string
  onActivate?: (path: string) => Promise<void> | void
  onChanged?: () => Promise<void> | void
}) {
  const { t, call, notify } = usePanel()
  const managed = archived !== undefined
  const [fetched, setFetched] = useState<readonly WorkspaceRosterRow[]>([])
  const [loading, setLoading] = useState(false)
  const loadOnce = useCallback(async () => {
    setLoading(true)
    try {
      const view = await fetchWorkspaceRoster(call)
      setFetched(view.archived)
    } catch {
      setFetched([])
    } finally {
      setLoading(false)
    }
  }, [call])
  useEffect(() => {
    if (!open || managed) return
    let active = true
    setLoading(true)
    void fetchWorkspaceRoster(call)
      .then(view => { if (active) setFetched(view.archived) })
      .catch(() => { if (active) setFetched([]) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [open, managed, call])
  const handleActivate = async (path: string) => {
    if (onActivate) {
      await onActivate(path)
      await onChanged?.()
      return
    }
    try {
      await activateWorkspace(call, path.trim())
      notifyWorkspaceChanged()
      await loadOnce()
      await onChanged?.()
    } catch (error) {
      notify(errorText(error))
    }
  }
  return <Modal open={open} onClose={onClose} title={t('workspaceManageTitle')} description={t('workspaceManageHint')}
    closeLabel={t('close')} className="dt-ws-admin-modal">
    <WorkspaceAdminBody archived={managed ? archived : fetched} loading={!managed && loading} rootId={rootId} onActivate={handleActivate} />
  </Modal>
}

export function WorkspaceTree({
  root, rootActive, rootPresence, rootPresenceLabel, rootAvatar, renderRootAvatar, rootTrailing,
  rootOpen = true, onToggleRoot,
  nodes, archived, onOpenNode, onOpenRoot, onActivate,
  nodeMeta, renderLeaves,
  isNodeExpanded, onToggleNode,
  isLeavesExpanded, onToggleLeaves,
  forceExpandTree = false,
}: {
  root?: Pick<WorkspaceTreeNode, 'name'> & { id?: string }
  rootActive?: boolean
  rootPresence?: Presence
  rootPresenceLabel?: string
  rootAvatar?: ReactNode
  renderRootAvatar?: (open: boolean) => ReactNode
  rootTrailing?: ReactNode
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
  const [manageOpen, setManageOpen] = useState(false)
  const [localRootOpen, setLocalRootOpen] = useState(rootOpen)
  const placed = placeWorkspaceNodes(nodes)
  const rootId = root?.id
  // Defense-in-depth: Alice is the permanent L0 root and must never appear in archived workspaces.
  const archivedRows = archived.filter(row => !isWorkspaceRoot(row, rootId))
  const rootName = root?.name?.trim() || t('workspaceAlice')
  const rootRole = rootPresenceLabel
    ? `${t('workspaceAliceRole')} · ${rootPresenceLabel}`
    : t('workspaceAliceRole')
  const rootTitle = `${rootName} · ${rootRole}`
  const effectiveRootOpen = forceExpandTree || (onToggleRoot ? rootOpen : localRootOpen)
  const toggleRoot = () => {
    if (onToggleRoot) onToggleRoot()
    else setLocalRootOpen(value => !value)
  }
  const rootUnifiedIcon = placed.length > 0 && Boolean(renderRootAvatar)
  return <div className="dt-ws">
    <ul className="dt-ws-active dt-roster-list">
      <li className="dt-ws-root">
        <div className="dt-roster-line" data-active={rootActive ? 'true' : undefined}>
          {placed.length > 0 && (
            <button type="button" className="dt-roster-twist dt-ws-root-twist" aria-expanded={effectiveRootOpen}
              data-folder-state={effectiveRootOpen ? 'open' : 'closed'}
              aria-label={effectiveRootOpen ? t('rosterCollapse') : t('rosterExpand')}
              onClick={toggleRoot}>
              {renderRootAvatar ? renderRootAvatar(effectiveRootOpen) : <FolderGlyph open={effectiveRootOpen} active={rootActive} />}
            </button>
          )}
          <button type="button" className="dt-roster-row dt-ws-root-row"
            data-active={rootActive ? 'true' : undefined}
            data-presence={rootPresence}
            aria-label={rootTitle}
            title={rootTitle}
            onClick={onOpenRoot}>
            {!rootUnifiedIcon && rootAvatar}
            <span className="dt-roster-name"><span title={rootName}>{rootName}</span></span>
            {rootTrailing}
          </button>
        </div>
        {placed.length > 0 && effectiveRootOpen && <ul className="dt-ws-children">
          {placed.map(item => <TreeNode key={item.node.id} item={item} rootId={rootId} onOpenNode={onOpenNode}
            nodeMeta={nodeMeta} renderLeaves={renderLeaves}
            isNodeExpanded={isNodeExpanded} onToggleNode={onToggleNode}
            isLeavesExpanded={isLeavesExpanded} onToggleLeaves={onToggleLeaves}
            forceExpandTree={forceExpandTree} />)}
        </ul>}
      </li>
    </ul>
    <div className="dt-ws-footer">
      <button type="button" className="dt-roster-manage-ws" onClick={() => setManageOpen(true)}>
        <Icon name="settings" size={12} />
        <span>{archivedRows.length > 0 ? t('workspaceManageCount', { count: archivedRows.length }) : t('workspaceManage')}</span>
      </button>
    </div>
    <WorkspaceAdminModal open={manageOpen} onClose={() => setManageOpen(false)} archived={archivedRows} rootId={rootId} onActivate={onActivate} />
  </div>
}

function TreeNode({
  item, rootId, onOpenNode, nodeMeta, renderLeaves,
  isNodeExpanded, onToggleNode, isLeavesExpanded, onToggleLeaves, forceExpandTree,
}: {
  item: PlacedWorkspaceNode
  rootId?: string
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

  // Only show the `-1` compression indicator on genuine multi-level path links, never on explicit parents or direct L1 children of root.
  const showCompressedBadge = node.compressed && node.parentSource !== 'explicit'
    && !!node.parentId && node.parentId !== WORKSPACE_ROOT_ID && (!rootId || node.parentId !== rootId)
  const showRoleBadge = node.layer === 'specialist' || (Boolean(node.roleKind) && node.roleKind !== 'pm')
  const roleBadge = showRoleBadge ? roleKindLabel(t, node.roleKind, node.layer) : undefined
  const warningText = node.parentWarning
    ? t(`workspaceParentWarning.${node.parentWarning.code}`, { id: node.parentWarning.requestedParentSessionId })
    : undefined
  const statusLabel = node.status && node.status !== 'active'
    ? (node.status === 'disabled' ? t('superagentDisabled') : node.status)
    : undefined
  const presencePart = meta?.presenceLabel
  const rowTitle = [node.name, roleBadge, statusLabel, presencePart, warningText, node.summary?.trim(), node.currentFocus?.trim(), node.cwd]
    .filter(Boolean).join('\n')
  const rowAriaLabel = presencePart ? `${node.name} · ${presencePart}` : node.name

  const renderedLeaves = open && hasLeaves && leavesOpen
    ? (precomputedLeaves !== undefined ? precomputedLeaves : renderLeaves?.(node))
    : null

  const nodeUnifiedIcon = nested && Boolean(meta?.renderAvatar)
  return <li className={node.compressed && node.parentSource !== 'explicit' ? 'dt-ws-node dt-ws-direct' : 'dt-ws-node'} data-node-id={node.id}
    data-compressed={node.compressed ? 'true' : 'false'}
    data-compressed-badge={showCompressedBadge ? 'true' : undefined}
    data-parent-source={node.parentSource}
    data-parent-warning={node.parentWarning?.code}
    data-role-kind={node.roleKind}
    data-depth={node.depth}>
    <div className="dt-roster-line" data-active={meta?.active ? 'true' : undefined}>
      {nested && <button type="button" className="dt-roster-twist" aria-expanded={open}
        data-folder-state={open ? 'open' : 'closed'}
        aria-label={open ? t('rosterCollapse') : t('rosterExpand')} onClick={toggleNode}>
        {meta?.renderAvatar ? meta.renderAvatar(open) : <FolderGlyph open={open} active={meta?.active} />}
      </button>}
      <button type="button" className="dt-roster-row dt-ws-node-row"
        data-active={meta?.active ? 'true' : undefined}
        data-presence={meta?.presence}
        aria-label={rowAriaLabel}
        disabled={meta?.disabled}
        title={rowTitle}
        onClick={() => onOpenNode(node)}>
        {showCompressedBadge && <span className="dt-ws-compress" aria-label={t('workspaceCompressed')}>{t('workspaceCompressed')}</span>}
        {!nodeUnifiedIcon && meta?.avatar}
        <span className="dt-roster-name">
          <span title={node.name}>{node.name}</span>
          {roleBadge && <span className="dt-roster-pill dt-ws-role-pill" title={roleBadge}>{roleBadge}</span>}
          {node.parentSource === 'explicit' && (
            <span className="dt-ws-explicit-mark" title={t('workspaceExplicitParentHint')} aria-label={t('workspaceExplicitParentHint')}>↳</span>
          )}
          {warningText && (
            <span className="dt-ws-warn-badge" role="img" title={warningText} aria-label={warningText}>!</span>
          )}
          {hasLeaves && (meta?.leafCount ?? 0) > 0 && (
            <span className="dt-roster-pill dt-ws-leaf-count" title={meta?.leafCountTitle ?? String(meta?.leafCount)}>
              {meta?.leafCount}
            </span>
          )}
        </span>
        {meta?.trailing}
      </button>
    </div>
    {nested && open && <ul className="dt-ws-children">
      {item.children.map(child => <TreeNode key={child.node.id} item={child} rootId={rootId} onOpenNode={onOpenNode}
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
