/** Dedicated full-height Group Chat workspace backed by one room snapshot and its SSE stream. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ApiResponse, RoomMessageView, RoomProcessRequestView, RoomSummaryView } from '../app/api.ts'
import type { RosterWorkerRow, SuperagentRow, TeamDetailView, TeamListView, TeamSummary } from '../app/views/teams.ts'
import type { WorkbenchApprovalItem, WorkbenchTaskSummary } from '../app/workbench-client.ts'
import { ALL_HANDS_ID } from '../core/model.ts'
import { SessionNavigationError } from '../navigation.ts'
import { useA2ALive } from './a2a-live.ts'
import { ProfileForm } from './chat.tsx'
import { Icon } from './controls.tsx'
import { DshButton, DshDisclosureRow, DshIcon, DshMarkdown, DshScrollToBottomButton, DshStateDot, DshTag, DshTextShimmer, DshUserBubble, DshUserText } from './dsh-primitives.tsx'
import { KittenSquareAvatar } from './office/index.ts'
import { clearViewing, viewing } from './presence.ts'
import { requestGroupChat } from './route.ts'
import { PendingRequestList } from './pending-request-card.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { RoomComposer } from './room-composer.tsx'
import { useRoomLive } from './room-live.ts'
import { RoomTurnNavigator, useTurnNavigation } from './room-turn-nav.tsx'
import { markRoomRead } from './room-unread.ts'
import { mergeRoomMessages, roomMembersToRoster, roomMessageToRow } from './room-view.ts'
import { ConversationRightSidebar, liveSidebarOutcomes, liveSidebarTasks, partitionA2ATasks, partitionSidebarTasks,
  sidebarStyles, type SidebarBucketKey, type SidebarFocusBucket, type SidebarTask } from './right-sidebar.tsx'
import { errorText, teamName } from './text.ts'
import { When } from './widgets.tsx'
import groupChatStyles from './group-chat.css?raw'

type MessageRow = { id: string; from: string; fromName: string; text: string; at: string; kind: 'discussion'; mentions?: string[] }

const AVATAR_COLORS = ['#3b6ea5', '#2f7d6d', '#8a5a2b', '#7a4e8a', '#3f6f4e', '#8a4a4a', '#3e5f8a', '#6e6a32']
const HUMAN = 'me'
const GROUP_TEAM_STORAGE_KEY = 'dsh-superagent.group-teams.v1'
const groupTeamCache = new Map<string, TeamSummary>()

function readStoredGroupTeams(): TeamSummary[] {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return []
    const raw = window.sessionStorage.getItem(GROUP_TEAM_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((item): item is TeamSummary =>
        !!item && typeof item === 'object' && typeof (item as TeamSummary).id === 'string')
      : []
  } catch {
    return []
  }
}

function persistGroupTeams(): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return
    window.sessionStorage.setItem(GROUP_TEAM_STORAGE_KEY, JSON.stringify([...groupTeamCache.values()]))
  } catch {
    // Ignore storage errors.
  }
}

/** Synchronously seed the group team cache so opening a group chat knows its `roomId` on frame 0. */
export function primeGroupTeam(team: TeamSummary | undefined): void {
  if (!team?.id) return
  groupTeamCache.set(team.id, team)
  persistGroupTeams()
}

/** Seed multiple group team summaries at once. */
export function primeGroupTeams(teams: readonly TeamSummary[]): void {
  let changed = false
  for (const team of teams) {
    if (!team?.id) continue
    groupTeamCache.set(team.id, team)
    changed = true
  }
  if (changed) persistGroupTeams()
}

/** Clear cached group team summaries (used by tests to isolate runs). */
export function clearGroupTeamCache(): void {
  groupTeamCache.clear()
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      window.sessionStorage.removeItem(GROUP_TEAM_STORAGE_KEY)
    }
  } catch {
    // Ignore storage errors.
  }
}

function cachedGroupTeams(): TeamSummary[] {
  if (groupTeamCache.size === 0) {
    for (const team of readStoredGroupTeams()) groupTeamCache.set(team.id, team)
  }
  return [...groupTeamCache.values()]
}

const isBotMember = (member: SuperagentRow): boolean =>
  member.role !== 'human' && member.id !== HUMAN && !member.id.startsWith('person-') && !member.sessionId?.startsWith('person-')

/** Resolve a prop id that may be a local Team id or a gateway room id against the membership-scoped room list. */
function roomForId(rooms: readonly RoomSummaryView[], teams: readonly TeamSummary[], id: string | undefined): RoomSummaryView | undefined {
  if (!id) return undefined
  const team = teams.find(item => item.id === id || item.roomId === id)
  if (team) return rooms.find(room => room.roomId === team.roomId || room.teamId === team.id)
  return rooms.find(room => room.roomId === id || room.teamId === id)
}

/** The standing all-hands group is preferred when nothing else was requested; otherwise the first visible group room wins. */
function fallbackRoom(rooms: readonly RoomSummaryView[], teams: readonly TeamSummary[]): RoomSummaryView | undefined {
  const groupRooms = rooms.filter(room => room.kind !== 'direct')
  const allHands = teams.find(team => team.id === ALL_HANDS_ID)
  return roomForId(groupRooms, teams, allHands?.roomId ?? allHands?.id)
    ?? groupRooms.find(room => room.teamId === ALL_HANDS_ID)
    ?? groupRooms[0]
    ?? rooms[0]
}

/** Re-render when a host Session store emits a change, without introducing any polling interval. */
export function useTick(source: { subscribe(listener: () => void): () => void } | undefined): void {
  const [, bump] = useState(0)
  useEffect(() => typeof source?.subscribe === 'function' ? source.subscribe(() => bump(value => value + 1)) : undefined, [source])
}

export interface GroupPulseInput {
  bots: readonly SuperagentRow[]
  sessions?: Pick<ISessions, 'list'>
  rosterRows?: readonly SuperagentRow[]
  a2aTasks?: readonly WorkbenchTaskSummary[]
  approvals?: readonly WorkbenchApprovalItem[]
}

export interface GroupPulse {
  workingMemberIds: Set<string>
  workingMembers: SuperagentRow[]
  runningTaskCount: number
  attentionCount: number
  completedCount: number
}

const NON_WORKING_A2A_STATUSES = new Set([
  'completed', 'failed', 'cancelled', 'canceled', 'ended', 'done', 'merged', 'closed', 'dropped', 'blocked', 'waiting_for_user',
])
const COMPLETED_WORKER_STAGES = new Set(['ended', 'completed', 'done', 'merged', 'closed', 'dropped', 'cancelled', 'canceled'])

/** Aggregate live group collaboration signals from sessions, roster workers, A2A tasks and approvals without polling. */
export function deriveGroupPulse({
  bots,
  sessions,
  rosterRows,
  a2aTasks = [],
  approvals = [],
}: GroupPulseInput): GroupPulse {
  const botList = bots.filter(isBotMember)
  const sessionById = sessions?.list?.getSnapshot?.()?.byId as Record<string, { running?: boolean } | undefined> | undefined
  const rosterById = new Map((rosterRows ?? []).map(row => [row.id, row]))

  const workingMemberIds = new Set<string>()
  const seenWorkerIds = new Set<string>()
  const memberWorkers: RosterWorkerRow[] = []

  const activeA2ASessions = new Set<string>()
  for (const task of a2aTasks) {
    if (!task.originSessionId) continue
    if (!NON_WORKING_A2A_STATUSES.has(task.executionStatus ?? '')) activeA2ASessions.add(task.originSessionId)
  }

  for (const bot of botList) {
    const sid = bot.sessionId || bot.id
    const row = rosterById.get(bot.id)
    const workers = (row ? row.workers : bot.workers) ?? []
    let hasWorkingWorker = false
    for (const worker of workers) {
      if (worker.archived) continue
      if (worker.stage === 'working' || worker.stage === 'queued') hasWorkingWorker = true
      if (!seenWorkerIds.has(worker.ticketId)) {
        seenWorkerIds.add(worker.ticketId)
        memberWorkers.push(worker)
      }
    }
    if (sessionById?.[sid]?.running === true || hasWorkingWorker || activeA2ASessions.has(sid)) {
      workingMemberIds.add(bot.id)
    }
  }

  const workingMembers = botList.filter(bot => workingMemberIds.has(bot.id))

  const a2aBuckets = partitionA2ATasks(a2aTasks)
  const sidebarTasks = liveSidebarTasks(memberWorkers)
  const sidebarBuckets = partitionSidebarTasks(sidebarTasks)
  const failedWorkers = memberWorkers.filter(worker => worker.stage === 'failed')
  const completedWorkers = memberWorkers.filter(worker => COMPLETED_WORKER_STAGES.has(worker.stage))

  const a2aActiveJobIds = new Set(a2aBuckets.active.map(task => task.jobId))
  const localActiveCount = sidebarBuckets.active.filter(task => !task.jobId || !a2aActiveJobIds.has(task.jobId)).length
  const runningTaskCount = a2aBuckets.active.length + localActiveCount

  const seenApprovalKeys = new Set<string>()
  const approvalJobIds = new Set<string>()
  const approvalRequestIds = new Set<string>()
  for (const approval of approvals) {
    const key = approvalKey(approval)
    if (seenApprovalKeys.has(key)) continue
    seenApprovalKeys.add(key)
    if (approval.jobId) approvalJobIds.add(approval.jobId)
    if (approval.sourceJobId) approvalJobIds.add(approval.sourceJobId)
    if (approval.requestId) approvalRequestIds.add(approval.requestId)
  }
  const countedAttentionJobIds = new Set<string>(approvalJobIds)
  let a2aAttentionCount = 0
  for (const task of a2aBuckets.attention) {
    const coveredByApproval = approvalJobIds.has(task.jobId)
      || (!!task.pendingApprovalId && approvalRequestIds.has(task.pendingApprovalId))
    if (coveredByApproval) continue
    a2aAttentionCount += 1
    countedAttentionJobIds.add(task.jobId)
  }
  const seenLocalAttentionIds = new Set<string>()
  let localAttentionCount = 0
  for (const task of sidebarBuckets.attention) {
    if (seenLocalAttentionIds.has(task.id)) continue
    seenLocalAttentionIds.add(task.id)
    if (task.jobId && countedAttentionJobIds.has(task.jobId)) continue
    if (task.pendingApprovalId && approvalRequestIds.has(task.pendingApprovalId)) continue
    localAttentionCount += 1
    if (task.jobId) countedAttentionJobIds.add(task.jobId)
  }
  for (const worker of failedWorkers) {
    if (seenLocalAttentionIds.has(worker.ticketId)) continue
    seenLocalAttentionIds.add(worker.ticketId)
    if (worker.jobId && countedAttentionJobIds.has(worker.jobId)) continue
    if (worker.pendingApprovalId && approvalRequestIds.has(worker.pendingApprovalId)) continue
    localAttentionCount += 1
    if (worker.jobId) countedAttentionJobIds.add(worker.jobId)
  }
  const attentionCount = seenApprovalKeys.size + a2aAttentionCount + localAttentionCount

  const a2aCompletedJobIds = new Set(a2aBuckets.completed.map(task => task.jobId))
  const localCompletedCount = completedWorkers.filter(worker => !worker.jobId || !a2aCompletedJobIds.has(worker.jobId)).length
  const completedCount = a2aBuckets.completed.length + localCompletedCount

  return { workingMemberIds, workingMembers, runningTaskCount, attentionCount, completedCount }
}

/** One management read per subscription. Mutations call `reload` explicitly; there is no timer or visibility refresh. */
export function useOnce<T>(load: () => Promise<T>, deps: readonly unknown[]) {
  const loader = useRef(load)
  loader.current = load
  const generation = useRef(0)
  const [state, setState] = useState<{ data?: T; error?: Error; settled?: boolean }>({})
  const reload = useCallback(() => {
    const current = ++generation.current
    setState(previous => ({ ...previous, error: undefined }))
    return loader.current().then(data => {
      if (generation.current === current) setState({ data, settled: true })
    }, failure => {
      if (generation.current === current) setState(previous => ({ ...previous,
        error: failure instanceof Error ? failure : new Error(String(failure)), settled: true }))
    })
  }, [])
  useEffect(() => {
    setState({})
    void reload()
    return () => { generation.current += 1 }
    // The caller supplies the identity whose change starts a new one-shot read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return { ...state, loading: state.settled !== true, reload }
}

function letter(name: string): string {
  return ([...name.trim()][0] ?? '?').toLocaleUpperCase()
}

function color(id: string): string {
  let hash = 0
  for (const char of id) hash = (hash * 33 + char.charCodeAt(0)) >>> 0
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!
}

/** The inspector is an overlay drawer below the same 1200px breakpoint declared in group-chat.css. */
function narrowInspector(): boolean {
  if (typeof window === 'undefined') return false
  const matched = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 1200px)').matches : undefined
  return matched ?? window.innerWidth <= 1200
}

export function Avatar({ id, name, human, working, className = 'dt-gc-avatar' }: {
  id: string; name: string; human?: boolean; working?: boolean; className?: string
}) {
  return <span className={working ? `${className} dt-gc-avatar-working` : className}
    data-working={working ? 'true' : undefined}
    style={{ background: human ? '#5a6473' : color(id) }} aria-hidden>{letter(name)}</span>
}

const LONG_MESSAGE_LINE_THRESHOLD = 35
const LONG_MESSAGE_CHAR_THRESHOLD = 2500
const DISCLOSURE_TITLE_MAX_CHARS = 72

function stripInlineMarkdown(line: string): string {
  return line
    .trim()
    .replace(/^#+\s*/, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^\*\*|\*\*$/g, '')
    .trim()
}

/**
 * Determine whether a message is an ultra-long dump that should collapse into a `DshDisclosureRow` with a clean
 * plain-text first-line preview title, keeping normal PM status updates and reports directly visible.
 */
export function collapsibleMessageMeta(text: string): { title: string } | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const lines = trimmed.split(/\r?\n/)
  const veryLong = lines.length > LONG_MESSAGE_LINE_THRESHOLD || trimmed.length > LONG_MESSAGE_CHAR_THRESHOLD
  if (!veryLong) return undefined
  const firstLine = stripInlineMarkdown(lines.find(line => line.trim().length > 0) ?? trimmed)
  const title = firstLine.length > DISCLOSURE_TITLE_MAX_CHARS
    ? `${firstLine.slice(0, DISCLOSURE_TITLE_MAX_CHARS - 1).trimEnd()}…`
    : firstLine
  return { title }
}

/** Room traffic is discussion only. Reply, task, report and decision cards have no room contract. */
export function MessageTurn({ message, members, ownerId, workingMemberIds, showAvatar = true, direct = false, turnRef }: {
  message: MessageRow; members: SuperagentRow[]; ownerId?: string; workingMemberIds?: ReadonlySet<string>
  /** 1:1 Direct Room hides the assistant avatar so the body can use the full narrow width. Group turns keep it. */
  showAvatar?: boolean
  /** 1:1 Direct Room suppresses the redundant per-message header and places a subtle timestamp below assistant prose. */
  direct?: boolean
  /** Optional ref callback for the turn root element (used by Direct Room's Turn Navigator). */
  turnRef?: (node: HTMLDivElement | null) => void
}) {
  const { t } = usePanel()
  const [expanded, setExpanded] = useState(false)
  const own = message.from === HUMAN
  const member = members.find(item => item.id === message.from)
  const working = !own && (member ? isBotMember(member) && !!workingMemberIds?.has(member.id) : !!workingMemberIds?.has(message.from))
  const hideAssistantHeader = !own && (direct || !showAvatar)
  const avatar = !own && showAvatar && !direct
  const disclosure = useMemo(() => collapsibleMessageMeta(message.text), [message.text])
  const disclosureIcon = disclosure ? <DshIcon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} /> : undefined

  return <div ref={turnRef} role="listitem" data-turn-id={message.id} data-direct-turn-id={direct ? message.id : undefined} className={`dt-gc-turn${own ? ' dt-gc-turn-own' : ''}${!own && !avatar ? ' dt-gc-turn-no-avatar' : ''}`}>
    {avatar && <Avatar id={member?.id ?? message.from} name={member?.name ?? message.fromName} human={member?.role === 'human'} working={working} />}
    <div className="dt-gc-turn-body">
      {!direct && <div className={hideAssistantHeader ? 'dt-gc-turn-head dt-gc-turn-head-subtle' : 'dt-gc-turn-head'}>
        {!own && !hideAssistantHeader && <span className="dt-gc-who">{message.fromName}</span>}
        {!own && !hideAssistantHeader && ownerId === message.from && <span className="dt-gc-owner-pill">{t('rosterOwner')}</span>}
        <When at={message.at} />
      </div>}
      {message.text ? (own
        ? <div className="dt-gc-user-stack">
          <DshUserBubble className="dt-gc-bubble-own">
            {disclosure
              ? <DshDisclosureRow title={disclosure.title} open={expanded} expandable expandOnRowClick previewChevron
                icon={disclosureIcon} onToggle={setExpanded} className="dt-gc-receipt-disclosure">
                <DshUserText text={message.text} />
              </DshDisclosureRow>
              : <DshUserText text={message.text} />}
          </DshUserBubble>
        </div>
        : <div className="dt-gc-prose">
          {disclosure
            ? <DshDisclosureRow title={disclosure.title} open={expanded} expandable expandOnRowClick previewChevron
              icon={disclosureIcon} onToggle={setExpanded} className="dt-gc-receipt-disclosure">
              <DshMarkdown text={message.text} />
            </DshDisclosureRow>
            : <DshMarkdown text={message.text} />}
        </div>) : null}
      {direct && !own && <div className="dt-gc-turn-foot"><When at={message.at} /></div>}
    </div>
  </div>
}

function InfoDrawer({ team, members, workingMemberIds, onOpenProfile, onOpenManage }: {
  team: TeamSummary
  members: SuperagentRow[]
  workingMemberIds?: ReadonlySet<string>
  onOpenProfile: (member: SuperagentRow) => void
  onOpenManage?: () => void
}) {
  const { t, openSession, notify } = usePanel()
  const bots = members.filter(isBotMember)
  const openDirect = (member: SuperagentRow) => {
    void openSession(member.sessionId || member.id).catch((error: unknown) => {
      notify(error instanceof SessionNavigationError ? t('rosterOpenFailed') : errorText(error))
    })
  }
  return <aside className="dt-gc-drawer" aria-label={t('groupInfoToggle')}>
    <section className="dt-gc-drawer-sec">
      <div className="dt-gc-drawer-head">
        <span>{t('teamMembers')}</span>
        <span className="dt-count">{bots.length}</span>
      </div>
      <ul className="dt-gc-member-list">
        {bots.map(member => {
          const working = !!workingMemberIds?.has(member.id)
          return <li key={member.id} className="dt-gc-member-item">
            <div className="dt-gc-member-top">
              <Avatar id={member.id} name={member.name} className="dt-gc-avatar-mini" working={working} />
              <span className="dt-gc-member-name">{member.name}</span>
              {team.leadId === member.id && <DshTag tone="quiet">{t('rosterOwner')}</DshTag>}
              {working && <span className="dt-gc-member-status" data-state="working">{t('chatStatus.working')}</span>}
            </div>
            <div className="dt-gc-member-btns">
              <DshButton variant="ghost" size="sm" icon={<Icon name="session" size={13} />} disabled={!!member.disabled}
                onClick={() => openDirect(member)}>{t('groupDirectChat')}</DshButton>
              <DshButton variant="ghost" size="sm" onClick={() => onOpenProfile(member)}>{t('superagentProfile')}</DshButton>
            </div>
          </li>
        })}
      </ul>
    </section>
    {onOpenManage && <section className="dt-gc-drawer-sec">
      <div className="dt-gc-drawer-head"><span>{t('groupActions')}</span></div>
      <div className="dt-gc-drawer-actions">
        <DshButton variant="ghost" size="sm" icon={<Icon name="settings" size={13} />} onClick={onOpenManage}>
          {t('groupOpenSettings')}
        </DshButton>
      </div>
    </section>}
  </aside>
}

/** Room snapshots already carry normalized Workbench approvals; reject malformed rows rather than rendering a broken card. */
export function roomApprovals(requests: readonly RoomProcessRequestView[]): WorkbenchApprovalItem[] {
  return requests.flatMap(request => {
    const approval = request as unknown as WorkbenchApprovalItem
    return typeof approval.requestId === 'string' && ['question', 'permission', 'plan'].includes(String(approval.kind))
      ? [approval] : []
  })
}

export function approvalKey(approval: WorkbenchApprovalItem): string {
  return `${approval.sourceJobId ?? approval.jobId ?? ''}:${approval.requestId}`
}

/** Dedicated Group Chat page: team metadata is read once; messages, members and requests come from the room live hook. */
export function GroupChatPage({ teamId, sessionId, sessions, onOpenManage }: {
  teamId?: string
  sessionId?: string
  sessions?: Pick<ISessions, 'list'>
  onOpenManage?: () => void
}) {
  const { t, call, navigate, openSession, notify } = usePanel()
  const { state, error: stateError } = usePanelData()
  useTick(sessions?.list)
  const list = useOnce<TeamListView>(() => call('GET teams'), [])
  const rooms = useOnce<ApiResponse<'GET rooms'>>(() => call('GET rooms', sessionId ? { query: { sessionId } } : undefined), [sessionId])
  const [selectedRoomId, setSelectedRoomId] = useState<string>()
  useEffect(() => setSelectedRoomId(undefined), [teamId])
  const hasStateSuperagents = (state?.superagents?.length ?? 0) > 0
  const needDirectory = (state !== undefined || stateError !== undefined) && !hasStateSuperagents
  const directory = useOnce(
    () => needDirectory ? call('GET superagents') : Promise.resolve(undefined),
    [needDirectory],
  )
  const stateTeams = (state as { teams?: TeamSummary[] } | undefined)?.teams
  useEffect(() => {
    if (list.data?.teams?.length) primeGroupTeams(list.data.teams)
  }, [list.data?.teams])
  const teams = useMemo(
    () => list.data?.teams ?? stateTeams ?? cachedGroupTeams(),
    [list.data?.teams, stateTeams],
  )
  const scopedSummaries = rooms.data?.rooms ?? []
  const needUnscopedFallback = !!sessionId && rooms.settled === true
    && (scopedSummaries.length === 0 || (!!teamId && !roomForId(scopedSummaries, teams, teamId)))
  const fallbackRooms = useOnce<ApiResponse<'GET rooms'> | undefined>(
    () => needUnscopedFallback ? call('GET rooms') : Promise.resolve(undefined),
    [needUnscopedFallback],
  )
  const useUnscoped = needUnscopedFallback && (fallbackRooms.data?.rooms.length ?? 0) > 0
  const effectiveSummaries = useUnscoped ? fallbackRooms.data!.rooms : scopedSummaries
  const effectiveSessionId = useUnscoped ? undefined : sessionId
  const groupSummaries = useMemo(() => effectiveSummaries.filter(room => room.kind !== 'direct'), [effectiveSummaries])
  const requestedRoom = useMemo(() => roomForId(effectiveSummaries, teams, teamId) ?? fallbackRoom(groupSummaries, teams),
    [effectiveSummaries, groupSummaries, teams, teamId])
  const optimisticRoom = useMemo<RoomSummaryView | undefined>(() => {
    // Allow frame-0 SWR cache paint while `GET rooms` is still in flight, without masking a `GET rooms` failure.
    if (rooms.settled || rooms.error) return undefined
    const targetId = selectedRoomId ?? teamId
    if (!targetId) return undefined
    const matchedTeam = teams.find(team => team.id === targetId || team.roomId === targetId)
    if (matchedTeam?.roomId) {
      return {
        roomId: matchedTeam.roomId,
        title: matchedTeam.name,
        kind: matchedTeam.kind,
        teamId: matchedTeam.id,
        teamName: matchedTeam.name,
        ...matchedTeam.leadId ? { createdBySessionId: matchedTeam.leadId } : {},
        source: 'local',
      }
    }
    if (targetId.startsWith('room-')) {
      return { roomId: targetId, title: targetId, kind: 'group', source: 'gateway' }
    }
    return undefined
  }, [rooms.settled, rooms.error, selectedRoomId, teamId, teams])
  const activeRoom = useMemo(() => roomForId(effectiveSummaries, teams, selectedRoomId) ?? requestedRoom ?? optimisticRoom,
    [effectiveSummaries, teams, selectedRoomId, requestedRoom, optimisticRoom])
  const switchableRooms = activeRoom?.kind === 'direct' ? [activeRoom] : groupSummaries
  const localTeamId = activeRoom?.teamId ?? teams.find(team => team.roomId === activeRoom?.roomId)?.id
  const detail = useOnce<TeamDetailView | undefined>(() => localTeamId ? call('GET teams/:id', { id: localTeamId }) : Promise.resolve(undefined),
    [localTeamId])
  const activeDetail = detail.data?.team.id === localTeamId ? detail.data : undefined
  const activeSummary = teams.find(team => team.id === localTeamId)
  const activeId = activeRoom?.roomId ?? localTeamId
  const roomId = activeRoom?.roomId ?? ''
  // Skip slow serial `listApprovals` in the room snapshot; GroupChatPage already loads approvals via `useA2ALive` + SSE.
  const room = useRoomLive({ roomId, enabled: !!roomId, includeApprovals: false, sessionId: effectiveSessionId, useCache: true })
  const metadataRoster = useMemo(
    () => [...(activeDetail?.team.members ?? []), ...(hasStateSuperagents ? state!.superagents : directory.data?.superagents ?? [])],
    [activeDetail, hasStateSuperagents, state, directory.data],
  )
  const members = useMemo(() => roomMembersToRoster(room.members, metadataRoster), [room.members, metadataRoster])
  const liveBots = members.filter(isBotMember)
  const live = useA2ALive({ originSessionIds: liveBots.map(bot => bot.sessionId), enabled: true })

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(() => typeof window === 'undefined' ? false : window.innerWidth >= 1200)
  const [focusBucket, setFocusBucket] = useState<SidebarFocusBucket>()
  const focusNonce = useRef(0)
  const openSidebarBucket = useCallback((bucket: SidebarBucketKey) => {
    setInspectorOpen(true)
    setDrawerOpen(false)
    setFocusBucket({ bucket, nonce: ++focusNonce.current })
  }, [])
  const [profile, setProfile] = useState<SuperagentRow>()
  const [pendingMention, setPendingMention] = useState<{ sessionId: string; nonce: number }>()
  const [postedMessages, setPostedMessages] = useState<RoomMessageView[]>([])
  const [dismissedRequests, setDismissedRequests] = useState<Set<string>>(() => new Set())
  const [scrolledUp, setScrolledUp] = useState(false)
  const bottom = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  useEffect(() => {
    setPostedMessages([])
    setDismissedRequests(new Set())
  }, [roomId])

  useEffect(() => {
    setScrolledUp(false)
    stick.current = true
    if (!activeId) return undefined
    viewing(`team:${activeId}`)
    return () => clearViewing(`team:${activeId}`)
  }, [activeId])

  useEffect(() => {
    if (!inspectorOpen) return undefined
    const onEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !narrowInspector()) return
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return
      setInspectorOpen(false)
    }
    document.addEventListener('keydown', onEscape)
    return () => document.removeEventListener('keydown', onEscape)
  }, [inspectorOpen])

  const messages = useMemo<MessageRow[]>(() => mergeRoomMessages(room.messages, postedMessages.filter(message => message.roomId === roomId))
    .map(message => ({ ...roomMessageToRow(message, members), kind: 'discussion' })), [room.messages, postedMessages, roomId, members])
  const messageCount = messages.length
  const maxSeq = useMemo(() => {
    let max = 0
    for (const msg of room.messages) {
      if (typeof msg.seq === 'number' && msg.seq > max) max = msg.seq
    }
    for (const msg of postedMessages) {
      if (msg.roomId === roomId && typeof msg.seq === 'number' && msg.seq > max) max = msg.seq
    }
    return max
  }, [room.messages, postedMessages, roomId])

  useEffect(() => {
    if (activeRoom?.roomId && maxSeq > 0) {
      markRoomRead(activeRoom.roomId, maxSeq)
    }
  }, [activeRoom?.roomId, maxSeq])

  useEffect(() => {
    if (stick.current && typeof bottom.current?.scrollIntoView === 'function') bottom.current.scrollIntoView({ block: 'end' })
  }, [messageCount, activeId])

  const { activeIndex, setActiveIndex, registerTurnEl, updateActiveTurnFromScroll, jumpToTurn } = useTurnNavigation(
    messages,
    roomId,
    stick,
    setScrolledUp,
  )

  const consumeMention = useCallback(() => setPendingMention(undefined), [])
  const onPosted = useCallback((message: RoomMessageView) => {
    // The POST response is authoritative. Upsert it immediately; the later SSE history read deduplicates by id/sequence.
    setPostedMessages(previous => mergeRoomMessages(previous, [message]))
    stick.current = true
    setScrolledUp(false)
  }, [])
  const approvals = useMemo(() => {
    const merged = new Map<string, WorkbenchApprovalItem>()
    for (const approval of [...live.approvals, ...roomApprovals(room.processRequests)]) merged.set(approvalKey(approval), approval)
    return [...merged.values()].filter(approval => !dismissedRequests.has(approvalKey(approval)))
  }, [room.processRequests, live.approvals, dismissedRequests])
  const roomRequestKeys = useMemo(() => new Set(roomApprovals(room.processRequests).map(approvalKey)), [room.processRequests])
  const previousRoomRequestKeys = useRef<Set<string>>(new Set())
  useEffect(() => { previousRoomRequestKeys.current = new Set() }, [roomId])
  useEffect(() => {
    // A room-resolved request is a tombstone even if the parallel A2A read still has an older copy.
    const removed = [...previousRoomRequestKeys.current].filter(key => !roomRequestKeys.has(key))
    if (removed.length) setDismissedRequests(previous => new Set([...previous, ...removed]))
    previousRoomRequestKeys.current = roomRequestKeys
  }, [roomRequestKeys])

  if (!activeRoom) {
    const roomsError = fallbackRooms.error ?? rooms.error
    return <div className="dt-gc-shell">
      <style>{groupChatStyles}</style>
      <div className="dt-gc-empty-wrap">
        <Icon name="users" size={32} />
        {needUnscopedFallback && fallbackRooms.loading
          ? <p className="dt-gc-empty-hint">{t('loading')}</p>
          : roomsError
            ? <>
              <p className="dt-error" role="alert">{roomsError.message}</p>
              <DshButton variant="outline" size="sm" onClick={() => {
                void rooms.reload()
                if (needUnscopedFallback) void fallbackRooms.reload()
              }}>{t('directRetry')}</DshButton>
            </>
            : <p className="dt-gc-empty-hint">{rooms.data ? t('groupSelectHint') : t('loading')}</p>}
      </div>
    </div>
  }

  if (localTeamId && !activeDetail && !room.data && !activeSummary) {
    return <div className="dt-gc-shell">
      <style>{groupChatStyles}</style>
      <div className="dt-gc-empty-wrap">
        <p className={detail.error ? 'dt-error' : 'dt-gc-empty-hint'} role={detail.error ? 'alert' : undefined}>
          {detail.error?.message ?? t('loading')}
        </p>
      </div>
    </div>
  }

  if (!roomId) {
    return <div className="dt-gc-shell">
      <style>{groupChatStyles}</style>
      <div className="dt-gc-empty-wrap"><p className="dt-error" role="alert">{t('groupRoomUnavailable')}</p></div>
    </div>
  }

  if (!room.data) {
    return <div className="dt-gc-shell">
      <style>{groupChatStyles}</style>
      <div className="dt-gc-empty-wrap">
        <p className={room.error ? 'dt-error' : 'dt-gc-empty-hint'} role={room.error ? 'alert' : undefined}>
          {room.error?.message ?? t('loading')}
        </p>
      </div>
    </div>
  }

  const team: TeamSummary = activeDetail?.team ?? activeSummary ?? {
    id: activeRoom.roomId,
    name: activeRoom.title,
    kind: 'group',
    roomId: activeRoom.roomId,
    members: [],
    ...activeRoom.createdBySessionId ? { leadId: activeRoom.createdBySessionId } : {},
  }
  const bots = members.filter(isBotMember)
  const ownerName = team.leadId ? (members.find(member => member.id === team.leadId)?.name ?? team.leadId) : undefined
  const title = activeRoom.teamId ? teamName(t, team) : activeRoom.title
  const standing = localTeamId === ALL_HANDS_ID
  const observer = !!team.observerOnly
  const rosterRows = directory.data?.superagents ?? state?.superagents ?? []
  const memberWorkers = bots.flatMap(member => rosterRows.find(row => row.id === member.id)?.workers ?? [])
  const sidebarTasks: SidebarTask[] = liveSidebarTasks(memberWorkers)
  const sidebarOutcomes: SidebarTask[] = liveSidebarOutcomes(memberWorkers)
  const pulse = deriveGroupPulse({ bots, sessions, rosterRows, a2aTasks: live.tasks, approvals })
  const showPulseBar = !team.closed && (pulse.workingMembers.length > 0 || pulse.runningTaskCount > 0 || pulse.attentionCount > 0)

  const jumpToBottom = () => {
    stick.current = true
    setScrolledUp(false)
    if (messages.length > 0) setActiveIndex(messages.length - 1)
    if (typeof bottom.current?.scrollIntoView === 'function') bottom.current.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }

  return <div className="dt-gc-shell">
    <style>{groupChatStyles}</style>
    <header className="dt-gc-header">
      <div className="dt-gc-header-left">
        <div className="dt-gc-header-identity">
          <KittenSquareAvatar role="group" size={30} presence={pulse.workingMembers.length > 0 ? 'working' : 'idle'} showCornerDot={false} label={title} />
          <div className="dt-gc-header-copy">
            <div className="dt-gc-title-row">
              <h1 className="dt-gc-title">{title}</h1>
              {standing && <DshTag tone="info">{t('teamStanding')}</DshTag>}
              {team.closed && <DshTag tone="quiet">{t('teamClosed')}</DshTag>}
            </div>
            <span className="dt-gc-subtitle">
              {ownerName ? `${t('teamOwnerLabel', { name: ownerName })} · ` : ''}
              {t('groupMembersCount', { count: bots.length })}
              {pulse.workingMembers.length > 0 && <span className="dt-gc-subtitle-working">
                {' · '}{t('groupWorkingShort', { count: pulse.workingMembers.length })}
              </span>}
            </span>
          </div>
        </div>
        {switchableRooms.length > 1 && <select className="dt-gc-room-switch" data-testid="dt-gc-room-switch"
          aria-label={t('teamName')} value={activeRoom.roomId} onChange={event => {
            const next = event.target.value
            setSelectedRoomId(next)
            requestGroupChat(next)
          }}>
          {switchableRooms.map(room => <option key={room.roomId} value={room.roomId}>
            {room.teamId === ALL_HANDS_ID ? teamName(t, { id: room.teamId, name: room.teamName ?? room.title }) : room.title}
          </option>)}
        </select>}
      </div>
      <div className="dt-gc-header-right">
        {pulse.workingMembers.length > 0 && <button type="button" className="dt-gc-busy-pill"
          onClick={() => openSidebarBucket('active')}>
          <span className="dt-gc-busy-dot" aria-hidden />
          <span>{t('groupWorkingMembers', { count: pulse.workingMembers.length })}</span>
        </button>}
        <button type="button" className="dt-gc-inspector-toggle" aria-label={t('sidebarToggle')} title={inspectorOpen ? t('sidebarHide') : t('sidebarToggle')}
          aria-expanded={inspectorOpen} onClick={() => setInspectorOpen(open => {
            const next = !open
            if (next) setDrawerOpen(false)
            return next
          })}>
          <Icon name="sidebar" size={15} /><span>{t('sidebarToggle')}</span>
        </button>
        <button type="button" className="dt-gc-drawer-toggle" aria-expanded={drawerOpen} title={t('groupInfoToggle')}
          onClick={() => setDrawerOpen(open => {
            const next = !open
            if (next) setInspectorOpen(false)
            return next
          })}>
          <span className="dt-gc-avatar-stack" aria-hidden>
            {bots.slice(0, 3).map(member => <Avatar key={member.id} id={member.id} name={member.name}
              className="dt-gc-avatar-mini" working={pulse.workingMemberIds.has(member.id)} />)}
          </span>
          {pulse.runningTaskCount > 0 && <span className="dt-gc-badge-count">{pulse.runningTaskCount}</span>}
          <Icon name="sidebar" size={15} />
        </button>
        {onOpenManage && <DshButton variant="ghost" size="sm" icon={<Icon name="settings" size={15} />}
          aria-label={t('groupOpenSettings')} title={t('groupOpenSettings')} onClick={onOpenManage} />}
      </div>
    </header>

    <div className="dt-gc-body">
      <div className="dt-gc-main">
        <div className="dt-gc-viewport">
          {room.refreshing && pulse.workingMembers.length === 0 && <div className="dt-dr-syncing-pill" role="status" data-testid="dt-group-syncing">
            <DshStateDot state="ongoing" size={11} />
            <span>{t('directSyncing')}</span>
          </div>}
          <div className="dt-gc-scroll" onScroll={event => {
            const el = event.currentTarget
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60
            stick.current = nearBottom
            setScrolledUp(!nearBottom)
            updateActiveTurnFromScroll(el, nearBottom)
          }}>
            {messages.length ? <div role="list" className="dt-gc-track">
              {messages.map(message => <MessageTurn key={message.id} message={message} members={members}
                ownerId={team.leadId} workingMemberIds={pulse.workingMemberIds} turnRef={registerTurnEl(message.id)} />)}
              {pulse.workingMembers.length > 0 && <div role="listitem" className="dt-dr-running" aria-live="polite" data-testid="dt-group-running">
                <DshStateDot state="ongoing" size={14} />
                <DshTextShimmer active>{t('groupWorkingMembers', { count: pulse.workingMembers.length })}</DshTextShimmer>
              </div>}
              <div ref={bottom} />
            </div> : <div className="dt-gc-empty-wrap">
              <Avatar id={team.id} name={title} className="dt-gc-empty-avatar" />
              <h2 className="dt-gc-empty-title">{title}</h2>
              <p className="dt-gc-empty-hint">{observer ? t('groupObserverNotice') : t('groupQuickMention')}</p>
              {!observer && !team.closed && bots.length > 0 && <div className="dt-gc-quick-list">
                {bots.filter(member => !member.disabled).map(member => <button key={member.id} type="button" className="dt-gc-quick-chip"
                  onClick={() => setPendingMention({ sessionId: member.sessionId, nonce: Date.now() })}>
                  <Avatar id={member.id} name={member.name} className="dt-gc-avatar-mini"
                    working={pulse.workingMemberIds.has(member.id)} />
                  <span>@{member.name}</span>
                </button>)}
              </div>}
              {pulse.workingMembers.length > 0 && <div className="dt-dr-running dt-dr-empty-running" role="status" aria-live="polite" data-testid="dt-group-running">
                <DshStateDot state="ongoing" size={14} />
                <DshTextShimmer active>{t('groupWorkingMembers', { count: pulse.workingMembers.length })}</DshTextShimmer>
              </div>}
              <div ref={bottom} />
            </div>}
          </div>

          <RoomTurnNavigator
            messages={messages}
            activeIndex={activeIndex}
            onJump={jumpToTurn}
            ariaLabel={t('directTurnNav')}
            navTestId="dt-group-turn-nav"
            previewTestId="dt-group-turn-preview"
            resetKey={roomId}
          />

          {scrolledUp && <DshScrollToBottomButton onClick={jumpToBottom} label={t('groupScrollBottom')} />}
        </div>

        <PendingRequestList className="dt-gc-requests" approvals={approvals}
          workbenchBase={state?.a2aWorkbenchUrl}
          onResolved={approval => setDismissedRequests(previous => new Set(previous).add(approvalKey(approval)))} />
        {live.unavailable && !approvals.length ? <p className="dt-gc-requests-note" role="status">
          {t('a2aUnavailable', { reason: live.unavailable })}
        </p> : null}

        {showPulseBar && <div className="dt-gc-pulse-bar" role="region" aria-label={t('groupPulseLabel')}>
          <div className="dt-gc-pulse-pills">
            {pulse.attentionCount > 0 && <button type="button" className="dt-gc-pulse-pill dt-gc-pulse-attention"
              data-pulse-bucket="attention" title={t('groupPulseAttentionTitle')} onClick={() => openSidebarBucket('attention')}>
              <span className="dt-gc-pulse-dot" aria-hidden />
              <span>{t('groupPulseAttention', { count: pulse.attentionCount })}</span>
            </button>}
            {(pulse.workingMembers.length > 0 || pulse.runningTaskCount > 0) && <button type="button"
              className="dt-gc-pulse-pill dt-gc-pulse-active" data-pulse-bucket="active"
              onClick={() => openSidebarBucket('active')}>
              <span className="dt-gc-busy-dot" aria-hidden />
              <span>{pulse.workingMembers.length > 0
                ? t('groupWorkingMembers', { count: pulse.workingMembers.length })
                : t('groupPulseActiveTasks', { count: pulse.runningTaskCount })}</span>
              {pulse.workingMembers.length > 0 && pulse.runningTaskCount > 0 && <span className="dt-gc-pulse-sub">
                {' · '}{t('groupPulseActiveTasks', { count: pulse.runningTaskCount })}
              </span>}
            </button>}
          </div>
          <button type="button" className="dt-gc-pulse-link" onClick={() => setInspectorOpen(open => {
            const next = !open
            if (next) setDrawerOpen(false)
            return next
          })}>{t('groupPulseSidebar')}</button>
        </div>}

        <RoomComposer mode="group" team={team} members={members} roomId={roomId} pendingMention={pendingMention}
          sessionId={effectiveSessionId} onConsumeMention={consumeMention} onPosted={onPosted}
          renderAvatar={member => <Avatar id={member.id} name={member.name} className="dt-gc-avatar-mini" />} />
      </div>

      {inspectorOpen && <button type="button" className="dt-gc-sidebar-backdrop" aria-label={t('sidebarHide')}
        onClick={() => setInspectorOpen(false)} />}

      {drawerOpen && <InfoDrawer team={team} members={members} workingMemberIds={pulse.workingMemberIds}
        onOpenProfile={setProfile} onOpenManage={onOpenManage} />}

      {inspectorOpen && <div className="dt-gc-sidebar-slot">
        <style>{sidebarStyles}</style>
        <ConversationRightSidebar mode={{ kind: 'group', teamId: team.id, teamName: title, ownerId: team.leadId, ownerName,
          members, tasks: sidebarTasks, outcomes: sidebarOutcomes, closed: !!team.closed }}
          gatewayUrl={state?.a2aWorkbenchUrl} a2aTasks={live.tasks} onA2AReload={live.reload} focusBucket={focusBucket}
          open={inspectorOpen} onToggle={next => { setInspectorOpen(next); if (next) setDrawerOpen(false) }} onClose={() => setInspectorOpen(false)} onOpenManage={onOpenManage}
          onOpenTicket={id => navigate({ page: 'execution', id })}
          onOpenDirect={member => { void openSession(member.sessionId || member.id).catch(error => notify(errorText(error))) }} />
      </div>}
    </div>

    {profile && <ProfileForm member={profile} onClose={() => setProfile(undefined)} />}
  </div>
}
