/** Native-Session-embedded 1:1 Direct Room for resident PM conversations backed by a durable 1ACP room. */
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ApiResponse, RoomMessageView, RoomTopicMeta } from '../app/api.ts'
import type { SuperagentRow } from '../app/views/teams.ts'
import type { WorkbenchApprovalItem } from '../app/workbench-client.ts'
import { Icon } from './controls.tsx'
import { SuperagentAvatar } from './avatar-picker.tsx'
import { setDirectMode } from './direct-mode.ts'
import { DshButton, DshScrollToBottomButton, DshStateDot, DshTextShimmer, useDshCompositionGuard } from './dsh-primitives.tsx'
import { MessageTurn, approvalKey, deriveGroupPulse, roomApprovals, useOnce, useTick } from './group-chat.tsx'
import { PendingRequestList } from './pending-request-card.tsx'
import { clearViewing, usePresence, viewing } from './presence.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { isRootRow } from './resident-form.tsx'
import { RoomComposer } from './room-composer.tsx'
import { useRoomLive } from './room-live.ts'
import { RoomTurnNavigator, useTurnNavigation } from './room-turn-nav.tsx'
import {
  buildRoomTopics,
  effectiveTopicId,
  getTopicReadWatermark,
  isTopicUnread,
  markAllTopicsRead,
  markTopicRead,
  markTopicUnread,
  seedTopicBaselines,
  subscribeTopicUnread,
  topicUnreadCount,
  type RoomTopic,
} from './room-topics.ts'
import { getRoomReadSeq, markRoomRead } from './room-unread.ts'
import { mergeRoomMessages, roomMembersToRoster, roomMessageToRow } from './room-view.ts'
import { runningSubagentCountFor, type SessionCatalogLike, type SessionStatusEntry } from './session-status-dot.tsx'
import groupChatStyles from './group-chat.css?raw'

type StatusSourceLike = {
  getSnapshot?: () => ReadonlyMap<string, SessionStatusEntry> | undefined
  subscribe(listener: () => void): () => void
}

/** The optional sidebar-right face the direct view's Timeline dock uses to open the native Timeline tab. */
export type DirectRoomSidebarRight = {
  openTabIn?: (sessionId: string, kind: string) => void
  openTab?: (kind: string) => void
}
/** Sessions face used by the direct view: the live list plus the optional retained-binding reader. */
export type DirectRoomSessions = Pick<ISessions, 'list'> & { binding?: ISessions['binding'] }

type DirectTimelineTask = {
  id?: string
  parent?: string | null
  title?: string
  status?: string
  done?: readonly number[] | null
  timeShare?: number
}
type DirectTimelineTree = { id?: string; title?: string; tasks?: readonly DirectTimelineTask[] }
type DirectTimelineView = { activeTreeId?: string | null; trees?: readonly DirectTimelineTree[] }
type DirectTimelineFace = { getSnapshot?: () => unknown; subscribe?: (listener: () => void) => (() => void) | void }
type DirectTimelineStatus = 'blocked' | 'active' | 'done' | 'pending'
type DirectTimelineMeasure = { progress: number; status: DirectTimelineStatus; counts: Record<DirectTimelineStatus, number> }

function directTimelineFace(pmSessionId: string, sessions: DirectRoomSessions | undefined): DirectTimelineFace | undefined {
  if (!pmSessionId) return undefined
  try {
    const face = sessions?.binding?.(pmSessionId as never)?.session?.projections?.faceOf?.('timeline')
    return face == null ? undefined : face as unknown as DirectTimelineFace
  } catch {
    return undefined
  }
}

/** Defensively read the active PM session's native Timeline projection and follow its updates. */
function useDirectTimelineView(pmSessionId: string, sessions: DirectRoomSessions | undefined): DirectTimelineView | undefined {
  useTick(sessions?.list)
  const [, setVersion] = useState(0)
  const face = directTimelineFace(pmSessionId, sessions)
  useEffect(() => {
    if (typeof face?.subscribe !== 'function') return undefined
    let unsubscribe: (() => void) | void
    try { unsubscribe = face.subscribe(() => setVersion(value => value + 1)) } catch { return undefined }
    return () => { try { if (typeof unsubscribe === 'function') unsubscribe() } catch {} }
  }, [face, pmSessionId, sessions?.list])
  try {
    const snapshot = face?.getSnapshot?.()
    return snapshot !== null && typeof snapshot === 'object' ? snapshot as DirectTimelineView : undefined
  } catch {
    return undefined
  }
}

function emptyDirectTimelineCounts(): Record<DirectTimelineStatus, number> {
  return { blocked: 0, active: 0, done: 0, pending: 0 }
}

function directTimelineStatusOf(value: unknown): DirectTimelineStatus {
  return value === 'blocked' || value === 'active' || value === 'done' ? value : 'pending'
}

function directTimelineWeight(task: DirectTimelineTask): number {
  const share = task.timeShare
  if (typeof share !== 'number' || !Number.isFinite(share)) return 1
  return share > 0 ? share : 0
}

function directTimelineLeaf(task: DirectTimelineTask): DirectTimelineMeasure {
  const status = directTimelineStatusOf(task.status)
  let progress = 0
  if (status === 'done') progress = 1
  else if (Array.isArray(task.done) && task.done.length >= 2) {
    const count = Number(task.done[0])
    const total = Number(task.done[1])
    if (Number.isFinite(total) && total > 0) progress = Math.min(1, Math.max(0, (Number.isFinite(count) ? count : 0) / total))
  }
  const counts = emptyDirectTimelineCounts()
  counts[status] = 1
  return { progress, status, counts }
}

function directTimelineCombine(measures: readonly DirectTimelineMeasure[], weights: readonly number[]): DirectTimelineMeasure {
  const counts = emptyDirectTimelineCounts()
  let total = 0
  let weighted = 0
  let equal = 0
  for (let index = 0; index < measures.length; index += 1) {
    const measure = measures[index]!
    const weight = weights[index] ?? 1
    total += weight
    weighted += weight * measure.progress
    equal += measure.progress
    for (const key of ['blocked', 'active', 'done', 'pending'] as const) counts[key] += measure.counts[key]
  }
  const statuses = measures.map(measure => measure.status)
  const status: DirectTimelineStatus = statuses.includes('blocked')
    ? 'blocked'
    : statuses.includes('active')
      ? 'active'
      : statuses.length > 0 && statuses.every(state => state === 'done') ? 'done' : 'pending'
  // A layer whose weights are all zero falls back to equal weights instead of dividing 0 by 0.
  const progress = measures.length === 0 ? 0 : total > 0 ? weighted / total : equal / measures.length
  return { progress: Math.min(1, Math.max(0, progress)), status, counts }
}

/**
 * Weighted total progress of one Timeline tree (retired tasks skipped; missing/non-finite timeShare counts as 1 and
 * explicit non-positive shares as 0). Dangling, retired-parent, and self-parent live tasks are roots; cycles are broken
 * at the first unvisited live task and back edges contribute an empty measure without double-counting a branch.
 */
export function measureDirectTimeline(tasks: readonly DirectTimelineTask[] | undefined): DirectTimelineMeasure {
  const live = (tasks ?? []).filter(task => task.status !== 'retired')
  if (live.length === 0) return { progress: 0, status: 'pending', counts: emptyDirectTimelineCounts() }
  const liveIds = new Set<string>()
  for (const task of live) {
    if (typeof task.id === 'string' && task.id.length > 0) liveIds.add(task.id)
  }
  const children = new Map<string, DirectTimelineTask[]>()
  const roots: DirectTimelineTask[] = []
  for (const task of live) {
    const parentId = typeof task.parent === 'string' && task.parent.length > 0 ? task.parent : null
    const selfId = typeof task.id === 'string' && task.id.length > 0 ? task.id : null
    if (parentId === null || parentId === selfId || !liveIds.has(parentId)) {
      roots.push(task)
      continue
    }
    const bucket = children.get(parentId) ?? []
    bucket.push(task)
    children.set(parentId, bucket)
  }
  const memo = new Map<DirectTimelineTask, DirectTimelineMeasure>()
  const visiting = new Set<DirectTimelineTask>()
  const visit = (task: DirectTimelineTask): DirectTimelineMeasure => {
    const cached = memo.get(task)
    if (cached !== undefined) return cached
    if (visiting.has(task)) return { progress: 0, status: 'pending', counts: emptyDirectTimelineCounts() }
    visiting.add(task)
    const kids = typeof task.id === 'string' ? children.get(task.id) : undefined
    let measure = kids?.length
      ? directTimelineCombine(kids.map(kid => visit(kid)), kids.map(directTimelineWeight))
      : directTimelineLeaf(task)
    // A blocked parent must stay visible even while its children are still pending.
    if (kids?.length && directTimelineStatusOf(task.status) === 'blocked') measure = { ...measure, status: 'blocked' }
    visiting.delete(task)
    memo.set(task, measure)
    return measure
  }
  const measures = roots.map(visit)
  const weights = roots.map(directTimelineWeight)
  for (const task of live) {
    if (memo.has(task)) continue
    measures.push(visit(task))
    weights.push(directTimelineWeight(task))
  }
  return directTimelineCombine(measures, weights)
}

function directTimelinePercent(value: number): string {
  const clamped = Math.min(1, Math.max(0, value))
  const percent = clamped * 100
  return Math.min(percent, clamped < 1 ? 99.99 : 100).toFixed(2)
}

const DIRECT_TIMELINE_STATUS_KEYS = {
  blocked: 'directTimelineDockStatusBlocked',
  active: 'directTimelineDockStatusActive',
  done: 'directTimelineDockStatusDone',
  pending: 'directTimelineDockStatusPending',
} as const

/** A compact DSH-native-styled progress dock for the active Timeline tree, above the direct-room composer. */
export function DirectTimelineDock({ pmSessionId, sessions, sidebarRight }: {
  pmSessionId: string
  sessions?: DirectRoomSessions
  sidebarRight?: DirectRoomSidebarRight
}): ReactNode {
  const { t } = usePanel()
  const view = useDirectTimelineView(pmSessionId, sessions)
  const activeTree = view?.trees?.find(tree => tree.id === view.activeTreeId)
  if (activeTree === undefined) return null
  const tasks = activeTree.tasks ?? []
  if (tasks.length > 0 && tasks.every(task => task.status === 'retired')) return null
  const summary = measureDirectTimeline(tasks)
  const title = activeTree.title?.trim() || t('directTimelineDockUntitled')
  const percent = directTimelinePercent(summary.progress)
  const openTimeline = () => {
    if (!sidebarRight) return
    if (typeof sidebarRight.openTabIn === 'function') sidebarRight.openTabIn(pmSessionId, 'timeline')
    else if (typeof sidebarRight.openTab === 'function') sidebarRight.openTab('timeline')
  }
  return <button type="button" className="dt-dr-timeline-dock" data-testid="dt-direct-timeline-dock"
    data-status={summary.status} data-progress={summary.progress.toFixed(4)}
    aria-label={t('directTimelineDockOpen', { title })} onClick={openTimeline}>
    <span className="dt-dr-timeline-dock-title">{title}</span>
    <span className="dt-dr-timeline-dock-track" role="progressbar" aria-label={t('directTimelineDockProgress')}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Number(percent)}
      aria-valuetext={t('directTimelineDockPercent', { percent })}>
      <span className="dt-dr-timeline-dock-fill" style={{ width: `${percent}%` }} />
    </span>
    <span className="dt-dr-timeline-dock-percent">{t('directTimelineDockPercent', { percent })}</span>
    <span className="dt-dr-timeline-dock-status">{t(DIRECT_TIMELINE_STATUS_KEYS[summary.status])}</span>
  </button>
}

const AWAITING_REPLY_TIMEOUT_MS = 20_000
const HUMAN_ID = 'me'

type MessageRow = { id: string; from: string; fromName: string; text: string; at: string; kind: 'discussion'; mentions?: string[]
  seq?: number; topicId?: string; topicTitle?: string }
type DirectRoomInfo = ApiResponse<'POST superagents/:id/direct-room'>
type TopicRenameResponse = { roomId: string; topicId: string; meta: RoomTopicMeta | null }
type RoomTopicPut = (route: 'PUT rooms/:roomId/topics/:topicId',
  request: { roomId: string; topicId: string; body: { title: string | null } }) => Promise<TopicRenameResponse>

/** Bounded module-level cache of resolved 1:1 direct rooms so switching PMs never repeats `POST direct-room`. */
const directRoomCache = new Map<string, DirectRoomInfo>()

/** Clear cached 1:1 direct-room metadata (used by tests to isolate runs). */
export function clearDirectRoomCache(): void {
  directRoomCache.clear()
}

function cacheDirectInfo(targetId: string, info: DirectRoomInfo): void {
  directRoomCache.set(targetId, info)
  directRoomCache.set(info.superagentId, info)
  if (info.sessionId) directRoomCache.set(info.sessionId, info)
}

/** Synchronously seed the 1:1 direct-room cache from a roster row so opening a PM skips `POST direct-room` on frame 0. */
export function primeDirectRoom(member: Pick<SuperagentRow, 'id' | 'name' | 'sessionId' | 'directRoomId'> | undefined, aliasId?: string): void {
  if (!member?.directRoomId) return
  const info: DirectRoomInfo = {
    teamId: `direct-${member.id}`,
    roomId: member.directRoomId,
    superagentId: member.id,
    sessionId: member.sessionId,
    name: member.name,
  }
  cacheDirectInfo(member.id, info)
  if (aliasId) directRoomCache.set(aliasId, info)
}

function isNonChatTabSelected(contentEl: HTMLElement | null): boolean {
  const root = contentEl?.parentElement
  const tabList = root?.querySelector('[data-conversation-tabs]')
  if (!tabList) return false
  const tabs = [...tabList.querySelectorAll('[role="tab"]')]
  const selectedIndex = tabs.findIndex(tab => tab.getAttribute('aria-selected') === 'true')
  return selectedIndex > 0
}

function findScrollHost(anchor: HTMLElement | null, sessionId: string): { content: HTMLElement | null; scroll: HTMLElement | null } {
  const fromAnchor = anchor?.closest<HTMLElement>('[data-conversation-scroll]') ?? null
  const contentFromAnchor = anchor?.closest<HTMLElement>('[data-conversation-content]') ?? null
  if (fromAnchor) return { content: contentFromAnchor, scroll: fromAnchor }
  const escaped = sessionId.replace(/["\\]/g, '\\$&')
  const content = document.querySelector<HTMLElement>(`[data-conversation-content][data-conversation-session="${escaped}"]`)
  const scroll = content?.querySelector<HTMLElement>('[data-conversation-scroll]') ?? null
  return { content, scroll }
}

/**
 * Embedded 1:1 Direct Room rendered inside a resident PM's native DSH Session.
 *
 * Mounts `RoomComposer` directly in DSH's `conversation.composer` chain slot and portals the transcript overlay into
 * `[data-conversation-scroll]` right above `composerSeat` while the `chat` view is active. DSH's native header
 * (`会话面板`, `更多操作`, `打开侧边栏`), `ChatAside`, and right sidebar stay 100% live and interactive.
 */
export function DirectRoomEmbed({ superagentId, sessionId, sessions, status, sidebarRight }: {
  superagentId: string
  sessionId: string
  sessions?: DirectRoomSessions
  status?: StatusSourceLike
  sidebarRight?: DirectRoomSidebarRight
}) {
  const { t, call, notify } = usePanel()
  const isComposingEvent = useDshCompositionGuard()
  const { state, error: stateError, reload: reloadPanel } = usePanelData()
  useTick(sessions?.list)
  useTick(status)
  // Defer shared panel state refresh so GET /rooms/:roomId gets immediate HTTP/1.1 priority on PM switch.
  useEffect(() => {
    const timer = setTimeout(() => { void reloadPanel() }, 250)
    return () => clearTimeout(timer)
  }, [sessionId, reloadPanel])
  const targetId = superagentId.trim() || sessionId.trim()
  const hasStateSuperagents = (state?.superagents?.length ?? 0) > 0
  const needDirectory = (state !== undefined || stateError !== undefined) && !hasStateSuperagents
  const directory = useOnce(
    () => needDirectory ? call('GET superagents') : Promise.resolve(undefined),
    [needDirectory],
  )
  const rosterRows = hasStateSuperagents ? state!.superagents : directory.data?.superagents ?? []
  const member = useMemo(
    () => rosterRows.find(row => row.id === targetId || row.sessionId === targetId || row.sessionId === sessionId || row.legacyId === targetId),
    [rosterRows, targetId, sessionId],
  )
  const preloadedDirectInfo = useMemo<DirectRoomInfo | undefined>(() => {
    const cached = directRoomCache.get(sessionId)
      ?? directRoomCache.get(targetId)
      ?? (member ? directRoomCache.get(member.id) : undefined)
    if (cached) return cached
    if (member?.directRoomId) {
      const derived: DirectRoomInfo = {
        teamId: `direct-${member.id}`,
        roomId: member.directRoomId,
        superagentId: member.id,
        sessionId: member.sessionId || sessionId,
        name: member.name,
      }
      cacheDirectInfo(sessionId, derived)
      return derived
    }
    return undefined
  }, [sessionId, targetId, member])
  const needEnsure = !!targetId && !preloadedDirectInfo
  const ensured = useOnce<DirectRoomInfo | undefined>(
    async () => {
      if (!needEnsure) return preloadedDirectInfo
      const resolved = await call('POST superagents/:id/direct-room', { id: targetId })
      cacheDirectInfo(targetId, resolved)
      if (sessionId) directRoomCache.set(sessionId, resolved)
      return resolved
    },
    [targetId, sessionId, needEnsure],
  )
  const directInfo = preloadedDirectInfo
    ?? (ensured.data && (ensured.data.superagentId === targetId || ensured.data.sessionId === targetId || ensured.data.sessionId === sessionId)
      ? ensured.data
      : undefined)
  const roomId = directInfo?.roomId ?? ''
  const pmSessionId = directInfo?.sessionId || sessionId || member?.sessionId || ''
  const pmName = directInfo?.name ?? member?.name ?? targetId

  // Skip slow serial `listApprovals` in the room snapshot and use SWR cache so switching PMs paints immediately.
  const room = useRoomLive({ roomId, enabled: !!roomId, includeApprovals: false, useCache: true })
  const members = useMemo(() => roomMembersToRoster(room.members, rosterRows), [room.members, rosterRows])
  const initialApprovals = useOnce(
    () => pmSessionId
      ? call('GET a2a/approvals', { query: { originSessionId: pmSessionId } }).then(res => res.items, () => [] as WorkbenchApprovalItem[])
      : Promise.resolve([] as WorkbenchApprovalItem[]),
    [pmSessionId],
  )

  const [postedMessages, setPostedMessages] = useState<RoomMessageView[]>([])
  const [dismissedRequests, setDismissedRequests] = useState<Set<string>>(() => new Set())
  const [scrolledUp, setScrolledUp] = useState(false)
  const [awaitingReply, setAwaitingReply] = useState(false)
  const sawRunningWhileAwaiting = useRef(false)
  const postedReplyBaseline = useRef(0)
  const anchorRef = useRef<HTMLDivElement>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null)
  const [headerAvatarTarget, setHeaderAvatarTarget] = useState<HTMLElement | null>(null)
  // `null` is the topic lobby; a non-null id opens exactly one flat topic in the focused floor view.
  const [activeTopicId, setActiveTopicId] = useState<string | null>(null)
  const [topicEntryWatermark, setTopicEntryWatermark] = useState<number | null>(null)
  const [, setTopicUnreadRevision] = useState(0)
  const [renamingTopicId, setRenamingTopicId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const skipRenameCommit = useRef(false)

  useEffect(() => subscribeTopicUnread(() => setTopicUnreadRevision(value => value + 1)), [])

  // Keep transcript portal mounted only on the active `chat` view (or blank PM session before tabs exist).
  useLayoutEffect(() => {
    let activeHost: HTMLElement | null = null
    let observedContent: HTMLElement | null = null
    let observedTabList: Element | null = null
    let observedHeader: HTMLElement | null = null

    const clearAttr = () => {
      if (activeHost) {
        activeHost.removeAttribute('data-dt-direct-active')
        activeHost = null
      }
    }

    const sync = () => {
      const { content, scroll } = findScrollHost(anchorRef.current, pmSessionId)
      const header = content?.parentElement?.querySelector<HTMLElement>('header[data-window-drag]') ?? null
      const titleCluster = header?.querySelector<HTMLElement>('[data-conversation-header-leading] + * > :first-child') ?? null
      if (!scroll) {
        clearAttr()
        setPortalTarget(null)
        setHeaderAvatarTarget(null)
        return
      }
      const hasChatAside = !!scroll.querySelector('[data-chat-aside]')
      const showOverlay = hasChatAside || !isNonChatTabSelected(content)
      if (!showOverlay) {
        clearAttr()
        setPortalTarget(null)
        setHeaderAvatarTarget(null)
        return
      }
      if (activeHost !== scroll) {
        clearAttr()
        activeHost = scroll
      }
      scroll.setAttribute('data-dt-direct-active', 'true')
      setPortalTarget(current => current === scroll ? current : scroll)
      setHeaderAvatarTarget(current => current === titleCluster ? current : titleCluster)
    }

    sync()

    const observer = typeof MutationObserver !== 'undefined' ? new MutationObserver(sync) : undefined
    if (observer) {
      const { content } = findScrollHost(anchorRef.current, pmSessionId)
      observedContent = content
      if (observedContent) observer.observe(observedContent, { childList: true, subtree: true })
      observedTabList = observedContent?.parentElement?.querySelector('[data-conversation-tabs]') ?? null
      if (observedTabList) observer.observe(observedTabList, { attributes: true, attributeFilter: ['aria-selected'], subtree: true, childList: true })
      observedHeader = observedContent?.parentElement?.querySelector<HTMLElement>('header[data-window-drag]') ?? null
      if (observedHeader) observer.observe(observedHeader, { childList: true, subtree: true })
    }

    return () => {
      observer?.disconnect()
      clearAttr()
      setHeaderAvatarTarget(null)
    }
  }, [pmSessionId])

  useEffect(() => {
    setPostedMessages([])
    setDismissedRequests(new Set())
    setAwaitingReply(false)
    setActiveTopicId(null)
    setTopicEntryWatermark(null)
    setRenamingTopicId(null)
    setRenameValue('')
    sawRunningWhileAwaiting.current = false
    postedReplyBaseline.current = 0
  }, [roomId])

  useEffect(() => {
    setScrolledUp(false)
    stick.current = true
    if (!roomId) return undefined
    viewing(`direct:${directInfo?.superagentId ?? targetId}`)
    return () => clearViewing(`direct:${directInfo?.superagentId ?? targetId}`)
  }, [roomId, directInfo?.superagentId, targetId])

  const directAliases = useMemo(
    () => [pmSessionId, directInfo?.superagentId, member?.id, member?.legacyId, member?.sessionId, pmName]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0),
    [pmSessionId, directInfo?.superagentId, member?.id, member?.legacyId, member?.sessionId, pmName],
  )

  const allMessages = useMemo(
    () => mergeRoomMessages(room.messages, postedMessages.filter(message => message.roomId === roomId)),
    [room.messages, postedMessages, roomId],
  )
  const messages = useMemo<MessageRow[]>(
    () => allMessages.map(message => ({ ...roomMessageToRow(message, members, { direct: true, directAliases }), kind: 'discussion' })),
    [allMessages, members, directAliases],
  )
  // Topic titles and summaries use the same cleaned text as the transcript rows: direct person messages lose the
  // auto-appended trailing @<pmSessionId>, and known mention tokens render as roster names.
  const displayMessages = useMemo(() => {
    const textById = new Map(messages.map(message => [message.id, message.text]))
    return allMessages.map(message => {
      const text = textById.get(message.messageId)
      return text === undefined || text === message.text ? message : { ...message, text }
    })
  }, [allMessages, messages])
  const topics = useMemo(() => buildRoomTopics(displayMessages, room.topics), [displayMessages, room.topics])
  const activeTopic = useMemo(
    () => activeTopicId ? topics.find(topic => topic.topicId === activeTopicId) : undefined,
    [topics, activeTopicId],
  )
  const topicMessages = useMemo(
    () => activeTopicId ? messages.filter(message => (message.topicId ?? message.id) === activeTopicId) : [],
    [messages, activeTopicId],
  )
  const unreadDividerIndex = useMemo(() => {
    if (!activeTopicId || topicEntryWatermark === null) return -1
    const index = topicMessages.findIndex(message =>
      message.from !== HUMAN_ID && typeof message.seq === 'number' && message.seq > topicEntryWatermark)
    // Only separate earlier read floors from later new ones; a new first floor needs no divider.
    return index > 0 ? index : -1
  }, [activeTopicId, topicMessages, topicEntryWatermark])
  const assistantMessageCount = useMemo(
    () => messages.filter(message => message.from !== HUMAN_ID).length,
    [messages],
  )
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

  useLayoutEffect(() => {
    if (roomId && portalTarget && maxSeq > 0) {
      const roomBaseline = getRoomReadSeq(roomId)
      seedTopicBaselines(roomId, roomBaseline ?? maxSeq)
      markRoomRead(roomId, maxSeq)
    }
  }, [roomId, portalTarget, maxSeq])

  // Opening a topic (or receiving a newer floor while inside it) advances only that topic's local watermark.
  useEffect(() => {
    if (!roomId || !activeTopicId) return
    const topic = topics.find(item => item.topicId === activeTopicId)
    if (topic) markTopicRead(roomId, topic.topicId, topic.latestSeq)
  }, [roomId, activeTopicId, topics])

  useEffect(() => {
    if (activeTopicId && !activeTopic && topics.length > 0) {
      setActiveTopicId(null)
      setTopicEntryWatermark(null)
    }
  }, [activeTopicId, activeTopic, topics.length])

  // Entering a floor or returning to the lobby always anchors at the latest content.
  useEffect(() => {
    stick.current = true
    setScrolledUp(false)
  }, [activeTopicId])

  const openTopic = useCallback((topicId: string) => {
    setTopicEntryWatermark(roomId ? getTopicReadWatermark(roomId, topicId) : null)
    setActiveTopicId(topicId)
  }, [roomId])

  const leaveTopic = useCallback(() => {
    setTopicEntryWatermark(null)
    setActiveTopicId(null)
  }, [])

  const onPosted = useCallback((message: RoomMessageView) => {
    setPostedMessages(previous => mergeRoomMessages(previous, [message]))
    postedReplyBaseline.current = assistantMessageCount
    sawRunningWhileAwaiting.current = false
    setAwaitingReply(true)
    stick.current = true
    setScrolledUp(false)
    // A lobby post opens its new topic immediately; a reply inside a topic keeps that topic open.
    if (activeTopicId === null) {
      const topicId = effectiveTopicId(message)
      setTopicEntryWatermark(roomId ? getTopicReadWatermark(roomId, topicId) : null)
      setActiveTopicId(topicId)
    }
  }, [assistantMessageCount, activeTopicId, roomId])

  const startRename = useCallback((topic: RoomTopic) => {
    skipRenameCommit.current = false
    setRenamingTopicId(topic.topicId)
    setRenameValue(topic.titleSource === 'manual' ? topic.title : '')
  }, [])

  const cancelRename = useCallback(() => {
    skipRenameCommit.current = true
    setRenamingTopicId(null)
  }, [])

  const commitRename = useCallback(async (topicId: string) => {
    if (skipRenameCommit.current) {
      skipRenameCommit.current = false
      setRenamingTopicId(null)
      return
    }
    const title = renameValue.trim()
    setRenamingTopicId(null)
    if (!roomId) return
    // An unchanged manual name (or an auto title left empty) is already the desired state: never send a redundant PUT.
    if (title === (room.topics[topicId]?.title?.trim() ?? '')) return
    try {
      const result = await (call as unknown as RoomTopicPut)('PUT rooms/:roomId/topics/:topicId', {
        roomId, topicId, body: { title: title || null },
      })
      room.setTopicMeta(topicId, result.meta)
    } catch (error) {
      notify(t('topicRenameFailed', { error: error instanceof Error ? error.message : String(error) }))
    }
  }, [renameValue, roomId, call, room, notify, t])

  const approvals = useMemo(() => {
    const merged = new Map<string, WorkbenchApprovalItem>()
    for (const approval of [...(initialApprovals.data ?? []), ...roomApprovals(room.processRequests)]) {
      merged.set(approvalKey(approval), approval)
    }
    return [...merged.values()].filter(approval => !dismissedRequests.has(approvalKey(approval)))
  }, [room.processRequests, initialApprovals.data, dismissedRequests])

  const catalog = sessions?.list?.getSnapshot?.() as SessionCatalogLike | undefined
  const sessionById = catalog?.byId as Record<string, { running?: boolean } | undefined> | undefined
  const pmRow = pmSessionId ? sessionById?.[pmSessionId] : undefined
  const statusMap = status?.getSnapshot?.()
  const pmStatusEntry = pmSessionId ? statusMap?.get(pmSessionId) : undefined
  const sessionRunning = (pmStatusEntry?.running ?? pmRow?.running) === true
  const runningSubagents = runningSubagentCountFor(catalog, pmSessionId, statusMap)
  const presenceMap = usePresence(pmSessionId ? [{ id: pmSessionId, request: approvals.length > 0, running: sessionRunning, open: true }] : [])
  const presence = pmSessionId ? presenceMap[pmSessionId] ?? 'idle' : 'idle'

  const pmMember: SuperagentRow = member ?? {
    id: directInfo?.superagentId ?? targetId,
    name: pmName,
    role: 'specialist',
    layer: 'pm',
    sessionId: pmSessionId,
  }
  const pulse = deriveGroupPulse({ bots: [pmMember], sessions, rosterRows, a2aTasks: [], approvals })
  const working = sessionRunning || runningSubagents > 0 || pulse.workingMemberIds.has(pmMember.id)
  const isRunning = working || awaitingReply
  const kittenRole = isRootRow(pmMember) ? 'alice' : 'pm'
  const kittenPresence = isRunning ? 'working' : presence
  const runningLabel = runningSubagents > 0
    ? t('directSubagentsRunning', { n: runningSubagents })
    : working
      ? t('directRunning')
      : t('directWaitingReply')

  useEffect(() => {
    if (!awaitingReply) return undefined
    if (assistantMessageCount > postedReplyBaseline.current) {
      setAwaitingReply(false)
      sawRunningWhileAwaiting.current = false
      return undefined
    }
    if (working) {
      sawRunningWhileAwaiting.current = true
      return undefined
    }
    if (sawRunningWhileAwaiting.current && !working) {
      setAwaitingReply(false)
      sawRunningWhileAwaiting.current = false
      return undefined
    }
    const timer = setTimeout(() => { setAwaitingReply(false); sawRunningWhileAwaiting.current = false }, AWAITING_REPLY_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [awaitingReply, assistantMessageCount, working])

  useEffect(() => {
    if (stick.current && typeof bottom.current?.scrollIntoView === 'function') {
      bottom.current.scrollIntoView({ block: 'end' })
    }
  }, [messageCount, topics.length, activeTopicId, roomId, portalTarget, isRunning])

  const visibleMessages = activeTopicId ? topicMessages : []
  const { activeIndex, setActiveIndex, registerTurnEl, updateActiveTurnFromScroll, jumpToTurn } = useTurnNavigation(
    visibleMessages,
    `${roomId}:${activeTopicId ?? 'lobby'}`,
    stick,
    setScrolledUp,
  )

  const jumpToBottom = () => {
    stick.current = true
    setScrolledUp(false)
    if (visibleMessages.length > 0) setActiveIndex(visibleMessages.length - 1)
    if (typeof bottom.current?.scrollIntoView === 'function') bottom.current.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }

  // Esc leaves the focused topic for the lobby unless a field owns the key (rename, composer, slash menu).
  useEffect(() => {
    if (!activeTopicId) return undefined
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key !== 'Escape' || event.defaultPrevented || renamingTopicId) return
      leaveTopic()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeTopicId, renamingTopicId, leaveTopic])

  const rowById = useMemo(() => new Map(messages.map(message => [message.id, message])), [messages])
  const topicTitleOf = (topic: RoomTopic | undefined): string => topic?.title || t('topicUntitled')
  const renameField = (topicId: string) => (
    <input className="dt-dr-topic-rename-input" data-testid="dt-topic-rename-input" autoFocus value={renameValue}
      maxLength={80} spellCheck={false} aria-label={t('topicRename')} placeholder={t('topicRenamePlaceholder')}
      onChange={event => setRenameValue(event.target.value)}
      onBlur={() => { void commitRename(topicId) }}
      onKeyDown={event => {
        if (isComposingEvent(event)) return
        if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur() }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelRename() }
      }} />
  )

  const switchToNative = useCallback(() => setDirectMode(pmSessionId, 'native'), [pmSessionId])
  const lobbyUnreadCount = topics.reduce(
    (sum, topic) => isTopicUnread(roomId, topic.topicId, topic.latestAgentSeq)
      ? sum + topicUnreadCount(roomId, topic)
      : sum,
    0,
  )

  const overlay = portalTarget ? createPortal(
    <div className="dt-dr-overlay" data-direct-room="true" data-direct-superagent={pmMember.id}
      data-active-topic={activeTopicId ?? undefined}>
      <div className="dt-dr-viewport">
        {!directInfo ? (
          <div className="dt-gc-empty-wrap">
            {ensured.error ? <>
              <h2 className="dt-gc-empty-title">{t('directUnavailable')}</h2>
              <p className="dt-error" role="alert">{ensured.error.message}</p>
              <p className="dt-gc-empty-hint">{t('directUnavailableHint')}</p>
              <div className="dt-gc-quick-list">
                <DshButton variant="outline" size="sm" onClick={() => { void ensured.reload() }}>{t('directRetry')}</DshButton>
                <DshButton variant="ghost" size="sm" icon={<Icon name="session" size={14} />}
                  onClick={switchToNative}>{t('directOpenNativeSession')}</DshButton>
              </div>
            </> : <p className="dt-gc-empty-hint">{t('loading')}</p>}
          </div>
        ) : !room.data ? (
          <div className="dt-gc-empty-wrap">
            {room.error ? <>
              <p className="dt-error" role="alert">{room.error.message}</p>
              <div className="dt-gc-quick-list">
                <DshButton variant="outline" size="sm" onClick={room.reload}>{t('directRetry')}</DshButton>
                <DshButton variant="ghost" size="sm" icon={<Icon name="session" size={14} />}
                  onClick={switchToNative}>{t('directOpenNativeSession')}</DshButton>
              </div>
            </> : <p className="dt-gc-empty-hint">{t('loading')}</p>}
          </div>
        ) : <>
          {room.refreshing && !isRunning && <div className="dt-dr-syncing-pill" role="status" data-testid="dt-direct-syncing">
            <DshStateDot state="ongoing" size={11} />
            <span>{t('directSyncing')}</span>
          </div>}
          {activeTopicId && <div className="dt-dr-topic-bar" data-testid="dt-topic-focus" data-topic-id={activeTopicId}>
            <button type="button" className="dt-dr-topic-back" data-testid="dt-topic-back"
              onClick={leaveTopic}>{t('topicBackAll')}</button>
            {renamingTopicId === activeTopicId
              ? renameField(activeTopicId)
              : <button type="button" className="dt-dr-topic-title-btn" data-testid="dt-topic-title"
                title={t('topicRename')} onClick={() => { if (activeTopic) startRename(activeTopic) }}>
                {topicTitleOf(activeTopic)}
              </button>}
            <span className="dt-dr-topic-bar-count" data-testid="dt-topic-floor-count">
              {t('topicFloorCount', { count: activeTopic?.messageCount ?? 0 })}
            </span>
          </div>}
          <div ref={scrollRef} className="dt-gc-scroll" onScroll={event => {
            const el = event.currentTarget
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60
            stick.current = nearBottom
            setScrolledUp(!nearBottom)
            updateActiveTurnFromScroll(el, nearBottom)
          }}>
            {activeTopicId ? (
              topicMessages.length ? <div role="list" className="dt-gc-track">
                {room.hasMoreOlder && <button type="button" className="dt-dr-load-older" data-testid="dt-topic-load-older"
                  onClick={() => { stick.current = false; void room.loadOlder() }}>{t('topicLoadOlder')}</button>}
                {topicMessages.map((message, index) => <Fragment key={message.id}>
                  {index === unreadDividerIndex && <div className="dt-dr-unread-divider" data-testid="dt-topic-unread-divider" role="separator" aria-label={t('topicNewMessagesDivider')}>
                    {t('topicNewMessagesDivider')}
                  </div>}
                  <div className="dt-dr-floor">
                    <span className="dt-dr-floor-no" aria-hidden="true">{index + 1}</span>
                    <MessageTurn message={message} members={members} workingMemberIds={pulse.workingMemberIds}
                      showAvatar={false} direct turnRef={registerTurnEl(message.id)} />
                  </div>
                </Fragment>)}
                {isRunning && <div role="listitem" className="dt-dr-running" aria-live="polite" data-testid="dt-direct-running">
                  <DshStateDot state="ongoing" size={14} />
                  <DshTextShimmer active>{runningLabel}</DshTextShimmer>
                </div>}
                <div ref={bottom} />
              </div> : <div className="dt-gc-empty-wrap">
                <p className="dt-gc-empty-hint">{t('loading')}</p>
                <div ref={bottom} />
              </div>
            ) : <div className="dt-dr-lobby" data-testid="dt-direct-lobby">
              {topics.length ? <>
                <div className="dt-dr-lobby-head">
                  <div className="dt-dr-lobby-heading">
                    <h2 className="dt-dr-lobby-title">{t('topicLobbyTitle')}</h2>
                    <span className="dt-dr-lobby-count">{t('topicCount', { count: topics.length })}</span>
                  </div>
                  {lobbyUnreadCount > 0 && <div className="dt-dr-lobby-actions">
                    <span className="dt-dr-lobby-unread-count" data-testid="dt-lobby-unread-count">
                      {t('topicLobbyUnreadCount', { count: lobbyUnreadCount })}
                    </span>
                    <button type="button" className="dt-dr-lobby-mark-all" data-testid="dt-topic-mark-all-read"
                      onClick={() => markAllTopicsRead(roomId, topics)}>{t('topicMarkAllRead')}</button>
                  </div>}
                </div>
                {room.hasMoreOlder && <button type="button" className="dt-dr-load-older" data-testid="dt-topic-load-older"
                  onClick={() => { stick.current = false; void room.loadOlder() }}>{t('topicLobbyLoadOlder')}</button>}
                <div role="list" className="dt-dr-topic-list">
                  {topics.map(topic => {
                    const unread = isTopicUnread(roomId, topic.topicId, topic.latestAgentSeq)
                    const unreadCount = unread ? topicUnreadCount(roomId, topic) : 0
                    return <div role="listitem" key={topic.topicId}
                      className={`dt-dr-topic-card ${unread ? 'dt-dr-topic-card-unread' : 'dt-dr-topic-card-read'}`}
                      data-topic-id={topic.topicId} data-unread={unread ? 'true' : undefined}>
                      {renamingTopicId === topic.topicId ? <div className="dt-dr-topic-rename">{renameField(topic.topicId)}</div> : <>
                        <button type="button" className="dt-dr-topic-open" onClick={() => openTopic(topic.topicId)}>
                          <span className="dt-dr-topic-head">
                            {unread && <span className="dt-dr-topic-unread" data-testid="dt-topic-unread" role="img" aria-label={t('topicUnread')} />}
                            {unread && <span className="dt-dr-topic-unread-badge" data-testid="dt-topic-unread-badge">
                              {t('topicUnreadBadge', { count: unreadCount })}
                            </span>}
                            <span className="dt-dr-topic-name" data-testid="dt-topic-name">{topicTitleOf(topic)}</span>
                            {topic.createdByAgent && <span className="dt-dr-topic-pm" data-testid="dt-topic-pm">{t('topicStartedByPm')}</span>}
                          </span>
                          <span className="dt-dr-topic-latest">{rowById.get(topic.latestMessage.messageId)?.text ?? topic.latestMessage.text}</span>
                          <span className="dt-dr-topic-meta">
                            <span>{t('topicFloorCount', { count: topic.messageCount })}</span>
                            <span>#{topic.latestSeq}</span>
                          </span>
                        </button>
                        <div className="dt-dr-topic-actions">
                          {topic.latestAgentSeq > 0 && <button type="button" className="dt-dr-topic-toggle-read"
                            data-testid="dt-topic-toggle-read"
                            aria-label={unread ? t('topicMarkRead') : t('topicMarkUnread')}
                            title={unread ? t('topicMarkRead') : t('topicMarkUnread')}
                            onClick={() => {
                              if (unread) markTopicRead(roomId, topic.topicId, topic.latestAgentSeq)
                              else markTopicUnread(roomId, topic.topicId, topic.latestAgentSeq)
                            }}>{unread ? t('topicMarkRead') : t('topicMarkUnread')}</button>}
                          <button type="button" className="dt-dr-topic-edit" data-testid="dt-topic-rename" aria-label={t('topicRename')}
                            title={t('topicRename')} onClick={() => startRename(topic)}><Icon name="edit" size={14} /></button>
                        </div>
                      </>}
                    </div>
                  })}
                </div>
                {isRunning && <div role="listitem" className="dt-dr-running dt-dr-lobby-running" aria-live="polite" data-testid="dt-direct-running">
                  <DshStateDot state="ongoing" size={14} />
                  <DshTextShimmer active>{runningLabel}</DshTextShimmer>
                </div>}
              </> : <div className="dt-gc-empty-wrap">
                <SuperagentAvatar avatarId={pmMember.avatarId} name={pmName} defaultRole={kittenRole} size={48} presence={kittenPresence} showCornerDot={false} />
                <h2 className="dt-gc-empty-title">{t('topicEmptyTitle')}</h2>
                <p className="dt-gc-empty-hint">{pmMember.disabled ? t('directDisabledNotice') : t('topicEmptyHint')}</p>
                {isRunning && <div className="dt-dr-running dt-dr-empty-running" role="status" aria-live="polite" data-testid="dt-direct-running">
                  <DshStateDot state="ongoing" size={14} />
                  <DshTextShimmer active>{runningLabel}</DshTextShimmer>
                </div>}
              </div>}
              <div ref={bottom} />
            </div>}
          </div>

          <RoomTurnNavigator
            messages={visibleMessages}
            activeIndex={activeIndex}
            onJump={jumpToTurn}
            ariaLabel={t('directTurnNav')}
            navTestId="dt-direct-turn-nav"
            previewTestId="dt-direct-turn-preview"
            resetKey={`${roomId}:${activeTopicId ?? 'lobby'}`}
          />

          {scrolledUp && <DshScrollToBottomButton onClick={jumpToBottom} label={t('groupScrollBottom')} />}
        </>}
      </div>

      <PendingRequestList className="dt-gc-requests" approvals={approvals}
        workbenchBase={state?.a2aWorkbenchUrl}
        onResolved={approval => setDismissedRequests(previous => new Set(previous).add(approvalKey(approval)))} />
    </div>,
    portalTarget,
  ) : null

  const headerAvatar = headerAvatarTarget ? createPortal(
    <span className="dt-dr-header-avatar" data-testid="dt-direct-header-avatar">
      <SuperagentAvatar avatarId={pmMember.avatarId} name={pmName} defaultRole={kittenRole} size={26} imageSize="64px" presence={kittenPresence} showCornerDot={false} />
    </span>,
    headerAvatarTarget,
  ) : null

  return <>
    <style>{groupChatStyles}</style>
    <div ref={anchorRef} className="dt-dr-composer-host" data-direct-room-composer="true">
      {roomId ? (
        <>
          <DirectTimelineDock pmSessionId={pmSessionId} sessions={sessions} sidebarRight={sidebarRight} />
          <RoomComposer mode="direct" targetName={pmName} roomId={roomId} disabled={!!pmMember.disabled}
            onOpenNative={switchToNative} onRefresh={room.reload} onPosted={onPosted}
            topicId={activeTopicId ?? undefined} allowTopicTitle={activeTopicId === null}
            topicTitleLabel={activeTopicId ? topicTitleOf(activeTopic) : undefined} />
        </>
      ) : (
        <div className="dt-dr-inline-status" role="status">
          <span>{ensured.error ? t('directUnavailable') : t('loading')}</span>
          {ensured.error && <DshButton variant="ghost" size="sm" onClick={() => { void ensured.reload() }}>{t('directRetry')}</DshButton>}
        </div>
      )}
    </div>
    {headerAvatar}
    {overlay}
  </>
}
