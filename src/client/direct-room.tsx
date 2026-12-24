/** Native-Session-embedded 1:1 Direct Room for resident PM conversations backed by a durable 1ACP room. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
import { buildRoomTopics, effectiveTopicId, isTopicUnread, markTopicRead, type RoomTopic } from './room-topics.ts'
import { markRoomRead } from './room-unread.ts'
import { mergeRoomMessages, roomMembersToRoster, roomMessageToRow } from './room-view.ts'
import { runningSubagentCountFor, type SessionCatalogLike, type SessionStatusEntry } from './session-status-dot.tsx'
import groupChatStyles from './group-chat.css?raw'

type StatusSourceLike = {
  getSnapshot?: () => ReadonlyMap<string, SessionStatusEntry> | undefined
  subscribe(listener: () => void): () => void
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
export function DirectRoomEmbed({ superagentId, sessionId, sessions, status }: {
  superagentId: string
  sessionId: string
  sessions?: Pick<ISessions, 'list'>
  status?: StatusSourceLike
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
  const [renamingTopicId, setRenamingTopicId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const skipRenameCommit = useRef(false)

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

  useEffect(() => {
    if (roomId && portalTarget && maxSeq > 0) {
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
    if (activeTopicId && !activeTopic && topics.length > 0) setActiveTopicId(null)
  }, [activeTopicId, activeTopic, topics.length])

  // Switching floors starts at the latest message of the newly opened topic; the lobby always reads from its top.
  useEffect(() => {
    if (activeTopicId === null) {
      stick.current = false
      setScrolledUp(false)
      if (scrollRef.current) scrollRef.current.scrollTop = 0
      return
    }
    stick.current = true
    setScrolledUp(false)
  }, [activeTopicId])

  const onPosted = useCallback((message: RoomMessageView) => {
    setPostedMessages(previous => mergeRoomMessages(previous, [message]))
    postedReplyBaseline.current = assistantMessageCount
    sawRunningWhileAwaiting.current = false
    setAwaitingReply(true)
    stick.current = true
    setScrolledUp(false)
    // A lobby post opens its new topic immediately; a reply inside a topic keeps that topic open.
    if (activeTopicId === null) setActiveTopicId(effectiveTopicId(message))
  }, [assistantMessageCount, activeTopicId])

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
    if (activeTopicId !== null && stick.current && typeof bottom.current?.scrollIntoView === 'function') {
      bottom.current.scrollIntoView({ block: 'end' })
    }
  }, [messageCount, activeTopicId, roomId, portalTarget, isRunning])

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
      setActiveTopicId(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeTopicId, renamingTopicId])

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
              onClick={() => setActiveTopicId(null)}>{t('topicBackAll')}</button>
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
                  onClick={() => { void room.loadOlder() }}>{t('topicLoadOlder')}</button>}
                {topicMessages.map((message, index) => <div className="dt-dr-floor" key={message.id}>
                  <span className="dt-dr-floor-no" aria-hidden="true">{index + 1}</span>
                  <MessageTurn message={message} members={members} workingMemberIds={pulse.workingMemberIds}
                    showAvatar={false} direct turnRef={registerTurnEl(message.id)} />
                </div>)}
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
                  <h2 className="dt-dr-lobby-title">{t('topicLobbyTitle')}</h2>
                  <span className="dt-dr-lobby-count">{t('topicCount', { count: topics.length })}</span>
                </div>
                <div role="list" className="dt-dr-topic-list">
                  {topics.map(topic => {
                    const unread = isTopicUnread(roomId, topic.topicId, topic.latestAgentSeq)
                    return <div role="listitem" key={topic.topicId} className="dt-dr-topic-card" data-topic-id={topic.topicId}>
                      {renamingTopicId === topic.topicId ? <div className="dt-dr-topic-rename">{renameField(topic.topicId)}</div> : <>
                        <button type="button" className="dt-dr-topic-open" onClick={() => setActiveTopicId(topic.topicId)}>
                          <span className="dt-dr-topic-head">
                            {unread && <span className="dt-dr-topic-unread" data-testid="dt-topic-unread" role="img" aria-label={t('topicUnread')} />}
                            <span className="dt-dr-topic-name" data-testid="dt-topic-name">{topicTitleOf(topic)}</span>
                            {topic.createdByAgent && <span className="dt-dr-topic-pm" data-testid="dt-topic-pm">{t('topicStartedByPm')}</span>}
                          </span>
                          <span className="dt-dr-topic-latest">{rowById.get(topic.latestMessage.messageId)?.text ?? topic.latestMessage.text}</span>
                          <span className="dt-dr-topic-meta">
                            <span>{t('topicFloorCount', { count: topic.messageCount })}</span>
                            <span>#{topic.latestSeq}</span>
                          </span>
                        </button>
                        <button type="button" className="dt-dr-topic-edit" data-testid="dt-topic-rename" aria-label={t('topicRename')}
                          title={t('topicRename')} onClick={() => startRename(topic)}><Icon name="edit" size={14} /></button>
                      </>}
                    </div>
                  })}
                </div>
                {room.hasMoreOlder && <button type="button" className="dt-dr-load-older" data-testid="dt-topic-load-older"
                  onClick={() => { void room.loadOlder() }}>{t('topicLoadOlder')}</button>}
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

          {scrolledUp && activeTopicId && <DshScrollToBottomButton onClick={jumpToBottom} label={t('groupScrollBottom')} />}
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
        <RoomComposer mode="direct" targetName={pmName} roomId={roomId} disabled={!!pmMember.disabled}
          onOpenNative={switchToNative} onRefresh={room.reload} onPosted={onPosted}
          topicId={activeTopicId ?? undefined} allowTopicTitle={activeTopicId === null}
          topicTitleLabel={activeTopicId ? topicTitleOf(activeTopic) : undefined} />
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
