/** Left sidebar: HR-orchestrator (Bob), business specialists, and group chats, each with a presence dot and avatar. */
import { useEffect, useState } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SuperagentRow, TeamListView, TeamSummary } from '../app/views/teams.ts'
import { ALL_HANDS_ID, type ResidentRoleKind } from '../core/model.ts'
import { SessionNavigationError } from '../navigation.ts'
import { usePoll } from './api.ts'
import { ProfileForm } from './chat.tsx'
import { Icon, Input } from './controls.tsx'
import { KittenSquareAvatar, type KittenAvatarRole, type KittenFolderState } from './office/index.ts'
import { isViewing, presenceShape, usePresence, type Presence } from './presence.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { isRootRow, ResidentCreateModal, residentSessionId } from './resident-form.tsx'
import { primeDirectRoom } from './direct-room.tsx'
import { requestDirectChat, requestGroupChat, requestTeam } from './route.ts'
import {
  composeRosterLamp, NativeStatusSlot, nativeStateToAvatarPresence, resolveA2ASubtaskStatus, resolveNativeSessionStatus, runningSubagentCountFor,
  type ResolvedNativeStatus, type SessionCatalogLike, type SessionListRowLike, type SessionStatusEntry,
} from './session-status-dot.tsx'
import { errorText, teamName } from './text.ts'
import type { T } from './text.ts'
import { WorkspaceTree } from './workspace-tree.tsx'
import { activateWorkspace, activeTreeNodes, fetchWorkspaceRoster, useWorkspaceQuery, WORKSPACE_ROOT_ID, workspaceRootNode, type WorkspaceTreeNode } from './workspace-model.ts'
import { notifyWorkspaceChanged, useA2ALive } from './a2a-live.ts'

const REQUESTS = new Set(['approval', 'plan-review', 'question'])
const ROLE_KIND_ACCENT: Partial<Record<ResidentRoleKind, string>> = {
  companion: '#38bdf8',
  developer: '#6366f1',
  architect: '#8b5cf6',
  product: '#14b8a6',
  uiux: '#ec4899',
  deployer: '#f97316',
  tester: '#10b981',
}
export const ROSTER_COLLAPSE_STORAGE_KEY = 'dsh-superagent.roster.collapse.v1'

interface RosterCollapseState {
  aliceOpen: boolean
  groupsOpen: boolean
  nodes: Record<string, boolean>
}

const DEFAULT_COLLAPSE: RosterCollapseState = { aliceOpen: true, groupsOpen: true, nodes: {} }

function readCollapseState(): RosterCollapseState {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_COLLAPSE
    const raw = window.localStorage.getItem(ROSTER_COLLAPSE_STORAGE_KEY)
    if (!raw) return DEFAULT_COLLAPSE
    const parsed = JSON.parse(raw) as Partial<RosterCollapseState> | null
    if (!parsed || typeof parsed !== 'object') return DEFAULT_COLLAPSE
    const toBoolRecord = (value: unknown): Record<string, boolean> => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
      const out: Record<string, boolean> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v === 'boolean') out[k] = v
      }
      return out
    }
    return {
      aliceOpen: typeof parsed.aliceOpen === 'boolean' ? parsed.aliceOpen : true,
      groupsOpen: typeof parsed.groupsOpen === 'boolean' ? parsed.groupsOpen : true,
      nodes: toBoolRecord(parsed.nodes),
    }
  } catch {
    return DEFAULT_COLLAPSE
  }
}

function writeCollapseState(next: RosterCollapseState): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(ROSTER_COLLAPSE_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Ignore private-mode, quota, or jsdom storage errors.
  }
}

export interface StatusSource {
  getSnapshot(): ReadonlyMap<string, SessionStatusEntry>
  subscribe(listener: () => void): () => void
}

const TEST_GROUP_RE = /^(?:e2e|mcp)(?:[\s\-_:：]|$)/i

/** Closed groups and `E2E-*` / `MCP-*` test groups fold out of the primary roster list; All-hands stays pinned active. */
export function isFoldedGroup(team: Pick<TeamSummary, 'id' | 'closed'>, name: string): boolean {
  if (team.id === ALL_HANDS_ID) return false
  if (team.closed) return true
  return TEST_GROUP_RE.test(name.trim())
}

function Create({ members, onDone }: { members: readonly SuperagentRow[]; onDone: () => void }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="dt-roster-add" onClick={() => setOpen(true)}>
      <Icon name="plus" size={12} />
      <span>{t('superagentCreate')}</span>
    </button>
    <ResidentCreateModal open={open} onClose={() => setOpen(false)} members={members} onCreated={onDone} />
  </>
}

function ViewSwitchButton({ wide, t, onSwitch }: { wide: boolean; t: T; onSwitch?: () => void }) {
  if (!onSwitch) return null
  return <button type="button" className="dt-roster-view-switch" data-sidebar-view-switch=""
    title={t('sidebarSwitchToNative')} aria-label={t('sidebarSwitchToNative')} onClick={onSwitch}>
    {wide ? t('sidebarSwitchToNative') : t('sidebarSwitchToNativeShort')}
  </button>
}

function kittenRoleForNode(node: WorkspaceTreeNode, member?: SuperagentRow): { role: KittenAvatarRole; accent?: string } {
  const layer = node.layer ?? member?.layer
  const roleKind = node.roleKind ?? member?.roleKind
  if (layer === 'specialist' || (roleKind && roleKind !== 'pm')) {
    return { role: 'assistant', accent: roleKind ? ROLE_KIND_ACCENT[roleKind] : undefined }
  }
  return { role: 'pm' }
}

function Avatar({ role, presence, label, active, size = 22, accent, shape, folderState, nativeStatus, a2aStatus, showCornerDot = false }: {
  role: KittenAvatarRole
  presence: Presence
  label: string
  active?: boolean
  size?: number
  accent?: string
  shape?: string
  folderState?: KittenFolderState
  nativeStatus?: ResolvedNativeStatus
  a2aStatus?: ResolvedNativeStatus
  showCornerDot?: boolean
}) {
  const signaled = composeRosterLamp(nativeStatus, a2aStatus)
  // An idle parent stays idle on the avatar. The single lamp carries the child, so the folder does not turn "working".
  const avatarBasis = nativeStatus?.state === 'idle' ? nativeStatus : (signaled?.status ?? nativeStatus)
  const avatarPresence = avatarBasis ? nativeStateToAvatarPresence(avatarBasis.state) : presence
  return <KittenSquareAvatar role={role} presence={avatarPresence} dotState={presence} nativeStatus={nativeStatus}
    a2aStatus={a2aStatus} showCornerDot={showCornerDot} folderState={folderState} size={size} label={nativeStatus?.label ?? label}
    shape={shape ?? presenceShape(presence)} accentColor={accent} active={active} />
}

function statusPhrase(parent: ResolvedNativeStatus, a2a?: ResolvedNativeStatus): string {
  return a2a && a2a.state !== 'idle' ? `${parent.label} · ${a2a.label}` : parent.label
}

/** One trailing lamp. Idle parent + ongoing work stays on that lamp as quiet ring + breathing arc. */
function rosterSlot(parent: ResolvedNativeStatus, a2a?: ResolvedNativeStatus): { status: ResolvedNativeStatus; detail?: string; rest?: 'idle' } {
  return composeRosterLamp(parent, a2a) ?? { status: parent }
}

function rowOf(catalog: SessionCatalogLike | undefined, id: string | undefined): SessionListRowLike | undefined {
  if (!catalog || !id) return undefined
  return catalog.byId?.[id]
}
function requested(statusMap: ReadonlyMap<string, SessionStatusEntry> | undefined, id: string | undefined): boolean {
  const kind = id ? statusMap?.get?.(id)?.pendingInteraction?.kind : undefined
  return kind !== undefined && REQUESTS.has(kind)
}

function matchesFilter(value: string | undefined, filter: string): boolean {
  return !filter || (value ?? '').toLocaleLowerCase().includes(filter)
}
/** Specialists drawn as a flat Alice tree when the workspace roster route is not available yet. */
function fallbackNodes(members: readonly SuperagentRow[], rootId: string): WorkspaceTreeNode[] {
  return members.filter(member => !isRootRow(member) && member.id !== rootId).map(member => ({
    id: member.id, name: member.name, cwd: member.directory ?? '', level: member.level ?? 1,
    ...member.layer ? { layer: member.layer } : {},
    ...member.roleKind ? { roleKind: member.roleKind } : {},
    status: member.disabled ? 'disabled' : 'active', updatedAt: '',
    parentId: member.parentSessionId ?? null,
    parentSource: member.parentSessionId ? 'explicit' : 'path',
    compressed: false, depth: 1,
    sessionId: residentSessionId(member), superagentId: member.id,
  }))
}

function useTick(source: { subscribe(listener: () => void): () => void } | undefined): void {
  const [, bump] = useState(0)
  useEffect(() => typeof source?.subscribe === 'function' ? source.subscribe(() => bump(value => value + 1)) : undefined, [source])
}

/** Whether a sidebar resident row is a PM eligible for the Stage 1 1:1 Direct Room default entry. */
export function isDirectRoomPm(
  member: Pick<SuperagentRow, 'role' | 'resident' | 'layer' | 'roleKind'> | undefined,
  node?: Pick<WorkspaceTreeNode, 'layer' | 'roleKind' | 'status'>,
): boolean {
  if (node?.status === 'archived') return false
  if (member) {
    if (member.role === 'human' || member.resident === false || member.roleKind === 'companion') return false
    return (member.layer ?? 'pm') === 'pm'
  }
  if (node) {
    if (node.roleKind === 'companion') return false
    return (node.layer ?? 'pm') === 'pm'
  }
  return false
}

/** The HR-orchestrator, specialist, and group list that occupies the sidebar's session-browser seat. */
export function Roster({ wide, sessions, status, openTeam, openGroup, openDirect, activeGroupId, activeDirectId, inConversation = true, bindScrollerRef, onSwitchToNative }: {
  wide: boolean; sessions?: Pick<ISessions, 'list'>; status?: StatusSource; openTeam?: () => void
  openGroup?: (id: string) => void; openDirect?: (superagentId: string) => void
  activeGroupId?: string; activeDirectId?: string; inConversation?: boolean
  bindScrollerRef?: (el: HTMLElement | null) => void; onSwitchToNative?: () => void
}) {
  const { t, call, openSession, notify } = usePanel()
  const [filter, setFilter] = useState('')
  const [profile, setProfile] = useState<SuperagentRow>()
  const [showFoldedGroups, setShowFoldedGroups] = useState(false)
  const [collapse, setCollapse] = useState<RosterCollapseState>(() => readCollapseState())
  const updateCollapse = (updater: (previous: RosterCollapseState) => RosterCollapseState) => {
    setCollapse(previous => {
      const next = updater(previous)
      writeCollapseState(next)
      return next
    })
  }
  const normalized = filter.trim().toLocaleLowerCase()
  // The narrow rail has no filter input: ignore a filter left over from wide mode so marks never hide people or groups.
  const effectiveFilter = wide ? normalized : ''
  useTick(sessions?.list)
  useTick(status)
  const { state, error: stateError, reload: reloadState } = usePanelData()
  const hasStateSuperagents = state?.superagents !== undefined
  const needSuperagents = (state !== undefined || stateError !== undefined) && !hasStateSuperagents
  const list = usePoll(() => call('GET superagents'), [needSuperagents], needSuperagents ? 5000 : 0)
  const teams = usePoll(() => call('GET teams'), [], 15_000)
  const workspace = useWorkspaceQuery('workspace-roster', fetchWorkspaceRoster)
  const masterId = state?.masterId
  const members = state?.superagents ?? list.data?.superagents ?? []
  const membersLoading = !hasStateSuperagents && (!needSuperagents || list.loading)
  const reloadMembers = () => (hasStateSuperagents ? reloadState() : list.reload())
  const groups = ((teams.data as TeamListView | undefined)?.teams ?? [])
    .filter(team => team.kind === 'group')
    .sort((a, b) => Number(b.id === ALL_HANDS_ID) - Number(a.id === ALL_HANDS_ID) || Number(!!a.closed) - Number(!!b.closed))
    .filter(team => !effectiveFilter || matchesFilter(`${team.name} ${teamName(t, team)} ${team.members.map(member => member.name).join(' ')} ${team.closed ? 'closed' : ''}`,
      effectiveFilter))
  const primaryGroups = groups.filter(team => !isFoldedGroup(team, teamName(t, team)))
  const foldedGroups = groups.filter(team => isFoldedGroup(team, teamName(t, team)))
  const ranked = members
    .filter(member => member.role !== 'human' && member.resident !== false)
    .sort((a, b) => Number(isRootRow(b)) - Number(isRootRow(a)) || Number(!!a.disabled) - Number(!!b.disabled))
  const a2aOrigins = [...new Set([masterId, state?.businessSessionId, ...ranked.map(member => residentSessionId(member))]
    .map(id => id?.trim()).filter((id): id is string => !!id))].sort()
  const liveA2A = useA2ALive({ originSessionIds: a2aOrigins, enabled: a2aOrigins.length > 0 })
  const rosterView = workspace.unavailable ? undefined : workspace.data
  const aliceRoot = workspaceRootNode(rosterView)
  const aliceMember = ranked.find(member =>
    isRootRow(member)
    || (!!state?.businessSessionId && (residentSessionId(member) === state.businessSessionId || member.id === state.businessSessionId))
    || (!!aliceRoot?.id && (member.id === aliceRoot.id || residentSessionId(member) === aliceRoot.id)))
  const rootId = aliceRoot?.id || aliceMember?.id || WORKSPACE_ROOT_ID
  const treeNodes = rosterView ? activeTreeNodes(rosterView) : []
  const archivedRows = rosterView?.archived ?? []
  const archivedIds = new Set(archivedRows.map(row => row.id))
  // Merge any active unbound specialists from `ranked` that are not already represented in `treeNodes`.
  const representedIds = new Set<string>()
  for (const node of treeNodes) {
    representedIds.add(node.id)
    if (node.superagentId) representedIds.add(node.superagentId)
    if (node.sessionId) representedIds.add(node.sessionId)
  }
  const unboundMembers = ranked.filter(member =>
    !isRootRow(member)
    && member.id !== rootId
    && (member as SuperagentRow & { status?: string }).status !== 'archived'
    && !archivedIds.has(member.id)
    && !representedIds.has(member.id)
    && !representedIds.has(residentSessionId(member)))
  const sourceNodes = [...treeNodes, ...fallbackNodes(unboundMembers, rootId)]
  const memberOf = (node: WorkspaceTreeNode) => ranked.find(member =>
    member.id === (node.superagentId || node.id)
    || (!!node.sessionId && residentSessionId(member) === node.sessionId))
  const visibleNodes = sourceNodes.filter(node => {
    if (!effectiveFilter) return true
    const member = memberOf(node)
    return matchesFilter(`${node.name} ${node.cwd} ${node.summary ?? ''} ${node.currentFocus ?? ''} ${node.status} ${node.roleKind ?? ''} `
      + `${member?.name ?? ''} ${member?.role ?? ''} ${member?.roleKind ?? ''} ${member?.disabled ? 'disabled' : ''}`, effectiveFilter)
  })
  const sessionId = (member: SuperagentRow) => residentSessionId(member)
  const nodeSession = (node: WorkspaceTreeNode) => {
    const member = memberOf(node)
    return node.sessionId?.trim() || (member ? residentSessionId(member) : undefined) || node.superagentId || node.id
  }
  const catalog = sessions?.list?.getSnapshot?.() as SessionCatalogLike | undefined
  const statusMap = status?.getSnapshot?.()
  const bobRow = rowOf(catalog, masterId)
  const bobKey = masterId ?? 'bob'
  const aliceSessionId = state?.businessSessionId
    || aliceRoot?.sessionId
    || (aliceMember ? residentSessionId(aliceMember) : undefined)
    || rootId
  const aliceName = aliceRoot?.name?.trim() || aliceMember?.name?.trim() || t('workspaceAlice')
  const aliceRow = rowOf(catalog, aliceSessionId)
  const isRunningSession = (id: string | undefined, row: SessionListRowLike | undefined) =>
    (id ? statusMap?.get?.(id)?.running : undefined) === true
    || row?.running === true
    || runningSubagentCountFor(catalog, id, statusMap) > 0
  const entries = [
    { id: bobKey, request: requested(statusMap, masterId), running: isRunningSession(masterId, bobRow), open: (bobRow?.retainedBy?.mainView ?? 0) > 0 },
    { id: aliceSessionId, request: requested(statusMap, aliceSessionId), running: isRunningSession(aliceSessionId, aliceRow), open: (aliceRow?.retainedBy?.mainView ?? 0) > 0 },
    ...sourceNodes.flatMap(node => {
      const id = nodeSession(node)
      if (!id) return []
      const row = rowOf(catalog, id)
      return [{ id, request: requested(statusMap, id), running: isRunningSession(id, row),
        open: (row?.retainedBy?.mainView ?? 0) > 0 }]
    }),
    ...groups.map(team => ({ id: `team:${team.id}`, request: false,
      running: false,
      open: isViewing(`team:${team.id}`) })),
  ]
  const presence = usePresence(entries)
  const nativeOf = (id: string | undefined, fallback: Presence): ResolvedNativeStatus => resolveNativeSessionStatus({
    entry: id ? statusMap?.get?.(id) : undefined,
    row: rowOf(catalog, id),
    runningSubagentCount: runningSubagentCountFor(catalog, id, statusMap),
    fallbackPresence: fallback,
    t,
  })
  const groupNativeOf = (value: Presence): ResolvedNativeStatus => (
    value === 'idle'
      ? { state: 'idle', label: t('nativeStatus.idle') }
      : { state: 'done', label: t('nativeStatus.unread') }
  )
  const memberFor = (id: string | undefined) => id
    ? ranked.find(member => member.id === id || residentSessionId(member) === id)
    : undefined
  const a2aOf = (id: string | undefined, member?: SuperagentRow): ResolvedNativeStatus => resolveA2ASubtaskStatus({
    workers: (member ?? memberFor(id))?.workers,
    tasks: id ? liveA2A.tasks.filter(task => task.originSessionId === id) : [],
    t,
  })
  const bobPresence = presence[bobKey] ?? 'idle'
  const alicePresence = presence[aliceSessionId] ?? 'idle'
  const bobNative = nativeOf(masterId, bobPresence)
  const aliceNative = nativeOf(aliceSessionId, alicePresence)
  const bobA2A = a2aOf(masterId)
  const aliceA2A = a2aOf(aliceSessionId, aliceMember)
  const bobSlot = rosterSlot(bobNative, bobA2A)
  const aliceSlot = rosterSlot(aliceNative, aliceA2A)
  const bobPhrase = statusPhrase(bobNative, bobA2A)
  const alicePhrase = statusPhrase(aliceNative, aliceA2A)
  const openBob = () => {
    if (!masterId) return
    void openSession(masterId).catch((error: unknown) => {
      notify(error instanceof SessionNavigationError ? t('sessionNotListed') : errorText(error))
    })
  }
  const listed = (id: string) => catalog?.phase !== 'ready' || !!catalog.byId?.[id as SessionId]
  const openMember = (member: SuperagentRow, target = sessionId(member)) => {
    // A released/unloaded specialist Session is not an error to broadcast: say so quietly and never call the host with a dead id.
    if (!listed(target)) { notify(t('rosterOpenFailed')); return }
    void openSession(target).catch((error: unknown) => {
      notify(error instanceof SessionNavigationError ? t('rosterOpenFailed') : error instanceof Error ? error.message : t('rosterOpenFailed'))
    })
  }
  const openAny = (id: string) => openMember({ id, name: id, role: 'specialist', sessionId: id }, id)
  const openRoot = () => {
    if (openDirect && isDirectRoomPm(aliceMember, aliceRoot)) {
      const target = aliceMember?.id ?? rootId
      primeDirectRoom(aliceMember, target)
      requestDirectChat(target)
      openDirect(target)
      return
    }
    openAny(aliceSessionId)
  }
  const openNode = (node: WorkspaceTreeNode) => {
    const member = memberOf(node)
    if (openDirect && isDirectRoomPm(member, node)) {
      const target = member?.id ?? node.superagentId ?? node.id
      primeDirectRoom(member, target)
      requestDirectChat(target)
      openDirect(target)
      return
    }
    const session = nodeSession(node)
    if (session) openAny(session)
    else if (member) setProfile(member)
  }
  const activate = async (path: string) => {
    try {
      await activateWorkspace(call, path.trim())
      notifyWorkspaceChanged()
    } catch (error) { notify(errorText(error)) }
  }
  const openGroupChat = (teamId: string) => {
    if (openGroup) { requestGroupChat(teamId); openGroup(teamId) }
    else { requestTeam(teamId); openTeam?.() }
  }
  const isDirectActive = (member?: SuperagentRow, node?: WorkspaceTreeNode, fallbackId?: string, sid?: string) =>
    activeDirectId !== undefined && (
      (member?.id !== undefined && activeDirectId === member.id)
      || (node?.superagentId !== undefined && activeDirectId === node.superagentId)
      || (node?.id !== undefined && activeDirectId === node.id)
      || (fallbackId !== undefined && activeDirectId === fallbackId)
      || (sid !== undefined && activeDirectId === sid)
    )
  const bobActive = inConversation && (bobRow?.retainedBy?.mainView ?? 0) > 0
  const aliceActive = isDirectActive(aliceMember, aliceRoot, rootId, aliceSessionId)
    || (inConversation && (aliceRow?.retainedBy?.mainView ?? 0) > 0)
  const effectiveGroupsOpen = collapse.groupsOpen || (!!effectiveFilter && groups.length > 0)
  const effectiveShowFoldedGroups = showFoldedGroups || (!!effectiveFilter && foldedGroups.length > 0)
  const groupsCountTitle = foldedGroups.length > 0
    ? t('rosterGroupsCountFoldedTitle', { active: primaryGroups.length, folded: foldedGroups.length })
    : t('rosterGroupsCountTitle', { active: primaryGroups.length })
  const renderGroupRow = (team: TeamSummary) => {
    const value = presence[`team:${team.id}`] ?? 'idle'
    const groupNative = groupNativeOf(value)
    const name = teamName(t, team)
    const bots = team.members.filter(member => member.role !== 'human')
    const membersLabel = bots.map(member => member.name).join(t('listSeparator'))
    const rowTitle = [name, groupNative.state !== 'idle' ? groupNative.label : undefined, membersLabel].filter(Boolean).join('\n')
    const active = activeGroupId === team.id
    return <li key={team.id}>
      <button type="button" className="dt-roster-row" data-active={active ? 'true' : undefined}
        aria-label={`${name} · ${groupNative.label}`} title={rowTitle} onClick={() => openGroupChat(team.id)}>
        <Avatar role="group" presence={value} nativeStatus={groupNative} showCornerDot={false} label={groupNative.label} active={active} />
        <span className="dt-roster-name" title={name}>{name}</span>
        <NativeStatusSlot status={groupNative} />
      </button>
    </li>
  }
  if (!wide) return <div className="dt-roster dt-roster-rail" aria-label={t('superagentsTitle')}>
    <ViewSwitchButton wide={false} t={t} onSwitch={onSwitchToNative} />
    <button type="button" className="dt-roster-mark dt-roster-mark-bob" title={`${t('bobName')} · ${t('bobRole')}`}
      aria-label={`${t('bobName')} · ${bobPhrase}`}
      data-active={bobActive ? 'true' : undefined} disabled={!masterId} onClick={openBob}>
      <Avatar role="bob" presence={bobPresence} nativeStatus={bobNative} a2aStatus={bobA2A} showCornerDot label={bobPhrase} active={bobActive} size={26} />
    </button>
    <span className="dt-roster-rail-sep" aria-hidden />
    <button type="button" className="dt-roster-mark dt-roster-mark-alice" title={`${aliceName} · ${t('workspaceAliceRole')}`}
      aria-label={`${aliceName} · ${alicePhrase}`}
      data-active={aliceActive ? 'true' : undefined} onClick={openRoot}>
      <Avatar role="alice" presence={alicePresence} nativeStatus={aliceNative} a2aStatus={aliceA2A} showCornerDot label={alicePhrase} active={aliceActive} size={26} />
    </button>
    {sourceNodes.map(node => {
      const id = nodeSession(node)
      const member = memberOf(node)
      const nodePresence = id ? presence[id] ?? 'idle' : 'idle'
      const nodeNative = nativeOf(id, nodePresence)
      const nodeA2A = a2aOf(id, member)
      const nodePhrase = statusPhrase(nodeNative, nodeA2A)
      const active = isDirectActive(member, node, node.id, id)
        || (!!id && inConversation && (rowOf(catalog, id)?.retainedBy?.mainView ?? 0) > 0)
      const kitten = kittenRoleForNode(node, member)
      return <button key={node.id} type="button" className="dt-roster-mark" title={node.name}
        aria-label={`${node.name} · ${nodePhrase}`}
        data-active={active ? 'true' : undefined} disabled={!!member?.disabled || node.status === 'archived'} onClick={() => openNode(node)}>
        <Avatar role={kitten.role} accent={kitten.accent} presence={nodePresence} nativeStatus={nodeNative} a2aStatus={nodeA2A} showCornerDot label={nodePhrase} active={active} size={26} />
      </button>
    })}
    {primaryGroups.length > 0 && <span className="dt-roster-rail-sep" aria-hidden />}
    {primaryGroups.map(team => {
      const name = teamName(t, team)
      const value = presence[`team:${team.id}`] ?? 'idle'
      const groupNative = groupNativeOf(value)
      const active = activeGroupId === team.id
      return <button key={team.id} type="button" className="dt-roster-mark" title={name}
        aria-label={`${name} · ${groupNative.label}`}
        data-active={active ? 'true' : undefined} onClick={() => openGroupChat(team.id)}>
        <Avatar role="group" presence={value} nativeStatus={groupNative} showCornerDot label={groupNative.label} active={active} size={26} />
      </button>
    })}
  </div>
  // Never show counts or empty copy before the first roster read settles; an empty array is a real empty state.
  if (membersLoading || teams.loading || workspace.loading) return <div className="dt-roster" aria-busy="true" aria-label={t('superagentsTitle')}>
    <div className="dt-roster-top">
      <ViewSwitchButton wide t={t} onSwitch={onSwitchToNative} />
      <div className="dt-roster-head"><span>{t('rosterOrchestrator')}</span></div>
    </div>
    <div ref={bindScrollerRef} className="dt-roster-scroll">
      <div className="dt-roster-skeleton" aria-hidden><span /><span /><span /></div>
      <p className="dt-roster-loading">{t('rosterLoading')}</p>
    </div>
  </div>
  const bobStatusText = [bobNative.state === 'idle' ? t('bobRole') : `${t('bobRole')} · ${bobNative.label}`,
    bobA2A.state === 'idle' ? undefined : bobA2A.label].filter(Boolean).join(' · ')
  return <div className="dt-roster">
    <div className="dt-roster-top">
      <ViewSwitchButton wide t={t} onSwitch={onSwitchToNative} />
      <div className="dt-roster-head"><span>{t('rosterOrchestrator')}</span></div>
      <div className="dt-roster-filter">
        <Icon name="search" size={12} />
        <Input value={filter} onChange={event => setFilter(event.target.value)} placeholder={t('rosterFilterPlaceholder')}
          aria-label={t('rosterFilterLabel')} spellCheck={false} />
      </div>
    </div>
    <div ref={bindScrollerRef} className="dt-roster-scroll">
      <button type="button" className="dt-roster-row dt-roster-bob" data-active={bobActive ? 'true' : undefined}
        aria-label={`${t('bobName')} · ${bobPhrase}`}
        disabled={!masterId} title={`${t('bobName')} · ${bobStatusText}\n${t('bobSessionHint')}`} onClick={openBob}>
        <Avatar role="bob" presence={bobPresence} nativeStatus={bobNative} a2aStatus={bobA2A} showCornerDot={false} label={bobPhrase} active={bobActive} />
        <span className="dt-roster-name">
          <span title={t('bobName')}>{t('bobName')}</span>
          <span className="dt-roster-badge" title={t('bobBadge')}>{t('bobBadge')}</span>
        </span>
        <span className="dt-roster-status dt-roster-sr">{bobStatusText}</span>
        <NativeStatusSlot status={bobSlot.status} detail={bobSlot.detail} rest={bobSlot.rest} />
      </button>
      <div className="dt-roster-sep" aria-hidden />
      <div className="dt-roster-head">
        <span className="dt-roster-head-title">{t('superagentsTitle')}<span className="dt-roster-count" title={t('rosterSpecialistsCountTitle')}>{visibleNodes.length}</span></span>
        <Create members={ranked} onDone={() => { void reloadMembers() }} />
      </div>
      {visibleNodes.length === 0 && <p className="dt-roster-empty">{normalized ? t('rosterNoMatch') : t('rosterEmpty')}</p>}
      <WorkspaceTree root={{ id: rootId, name: aliceName }} rootActive={aliceActive} rootPresence={alicePresence}
        rootPresenceLabel={alicePhrase}
        rootAvatar={<Avatar role="alice" presence={alicePresence} nativeStatus={aliceNative} a2aStatus={aliceA2A} showCornerDot={false} label={alicePhrase} active={aliceActive} />}
        renderRootAvatar={open => <Avatar role="alice" folderState={open ? 'open' : 'closed'} presence={alicePresence} nativeStatus={aliceNative} a2aStatus={aliceA2A} showCornerDot={false} label={alicePhrase} active={aliceActive} />}
        rootTrailing={<NativeStatusSlot status={aliceSlot.status} detail={aliceSlot.detail} rest={aliceSlot.rest} />}
        rootOpen={collapse.aliceOpen}
        onToggleRoot={() => updateCollapse(prev => ({ ...prev, aliceOpen: !prev.aliceOpen }))}
        forceExpandTree={!!effectiveFilter}
        nodes={visibleNodes} archived={archivedRows} onOpenRoot={openRoot} onOpenNode={openNode} onActivate={activate}
        isNodeExpanded={(nodeId, defaultOpen) => collapse.nodes[nodeId] ?? defaultOpen}
        onToggleNode={(nodeId, nextOpen) => updateCollapse(prev => ({ ...prev, nodes: { ...prev.nodes, [nodeId]: nextOpen } }))}
        nodeMeta={node => {
          const member = memberOf(node)
          const id = nodeSession(node)
          const nodePresence = id ? presence[id] ?? 'idle' : 'idle'
          const nodeNative = nativeOf(id, nodePresence)
          const nodeA2A = a2aOf(id, member)
          const nodePhrase = statusPhrase(nodeNative, nodeA2A)
          const nodeSlot = rosterSlot(nodeNative, nodeA2A)
          const active = isDirectActive(member, node, node.id, id)
            || (!!id && inConversation && (rowOf(catalog, id)?.retainedBy?.mainView ?? 0) > 0)
          const kitten = kittenRoleForNode(node, member)
          return {
            avatar: <Avatar role={kitten.role} accent={kitten.accent} presence={nodePresence} nativeStatus={nodeNative} a2aStatus={nodeA2A} showCornerDot={false} label={nodePhrase} active={active} />,
            renderAvatar: open => <Avatar role={kitten.role} accent={kitten.accent} folderState={open ? 'open' : 'closed'} presence={nodePresence} nativeStatus={nodeNative} a2aStatus={nodeA2A} showCornerDot={false} label={nodePhrase} active={active} />,
            trailing: <NativeStatusSlot status={nodeSlot.status} detail={nodeSlot.detail} rest={nodeSlot.rest} />,
            active,
            presence: nodePresence,
            presenceLabel: nodePhrase,
            disabled: !!member?.disabled || node.status === 'archived',
          }
        }} />
      {profile && <ProfileForm member={profile} onClose={() => setProfile(undefined)} />}
      <div className="dt-roster-head dt-roster-head-gap dt-roster-head-groups">
        <button type="button" className="dt-roster-section-toggle" aria-expanded={effectiveGroupsOpen}
          data-folder-state={effectiveGroupsOpen ? 'open' : 'closed'}
          onClick={() => updateCollapse(prev => ({ ...prev, groupsOpen: !prev.groupsOpen }))}>
          <KittenSquareAvatar role="group" folderState={effectiveGroupsOpen ? 'open' : 'closed'} size={22} />
          <span className="dt-roster-head-title">{t('rosterGroups')}<span className="dt-roster-count" title={groupsCountTitle}>{primaryGroups.length}</span></span>
        </button>
      </div>
      {effectiveGroupsOpen && (groups.length ? <>
        {primaryGroups.length > 0 && <ul className="dt-roster-list">{primaryGroups.map(renderGroupRow)}</ul>}
        {foldedGroups.length > 0 && <div className="dt-roster-folded-groups">
          <button type="button" className="dt-roster-archived dt-roster-folded-groups-toggle"
            aria-expanded={effectiveShowFoldedGroups}
            onClick={() => setShowFoldedGroups(value => !value)}>
            <span aria-hidden>{effectiveShowFoldedGroups ? '▾' : '▸'}</span>
            <span>{t('rosterFoldedGroups', { count: foldedGroups.length })}</span>
          </button>
          {effectiveShowFoldedGroups && <ul className="dt-roster-list dt-roster-folded-groups-list">{foldedGroups.map(renderGroupRow)}</ul>}
        </div>}
      </> : <p className="dt-roster-empty">{normalized && teams.data ? t('rosterNoMatch') : t('rosterGroupsEmpty')}</p>)}
    </div>
  </div>
}
