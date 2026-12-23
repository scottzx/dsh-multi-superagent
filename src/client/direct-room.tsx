/** Native-Session-embedded 1:1 Direct Room for resident PM conversations backed by a durable 1ACP room. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ApiResponse, RoomMessageView } from '../app/api.ts'
import type { SuperagentRow } from '../app/views/teams.ts'
import type { WorkbenchApprovalItem } from '../app/workbench-client.ts'
import { Icon } from './controls.tsx'
import { SuperagentAvatar } from './avatar-picker.tsx'
import { setDirectMode } from './direct-mode.ts'
import { DshButton, DshScrollToBottomButton, DshStateDot, DshTextShimmer } from './dsh-primitives.tsx'
import { MessageTurn, approvalKey, deriveGroupPulse, roomApprovals, useOnce, useTick } from './group-chat.tsx'
import { PendingRequestList } from './pending-request-card.tsx'
import { clearViewing, usePresence, viewing } from './presence.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { isRootRow } from './resident-form.tsx'
import { RoomComposer } from './room-composer.tsx'
import { useRoomLive } from './room-live.ts'
import { RoomTurnNavigator, useTurnNavigation } from './room-turn-nav.tsx'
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

type MessageRow = { id: string; from: string; fromName: string; text: string; at: string; kind: 'discussion'; mentions?: string[] }
type DirectRoomInfo = ApiResponse<'POST superagents/:id/direct-room'>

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
  const { t, call } = usePanel()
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
  const stick = useRef(true)
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null)
  const [headerAvatarTarget, setHeaderAvatarTarget] = useState<HTMLElement | null>(null)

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

  const messages = useMemo<MessageRow[]>(
    () => mergeRoomMessages(room.messages, postedMessages.filter(message => message.roomId === roomId))
      .map(message => ({ ...roomMessageToRow(message, members, { direct: true, directAliases }), kind: 'discussion' })),
    [room.messages, postedMessages, roomId, members, directAliases],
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

  const onPosted = useCallback((message: RoomMessageView) => {
    setPostedMessages(previous => mergeRoomMessages(previous, [message]))
    postedReplyBaseline.current = assistantMessageCount
    sawRunningWhileAwaiting.current = false
    setAwaitingReply(true)
    stick.current = true
    setScrolledUp(false)
  }, [assistantMessageCount])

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
    if (stick.current && typeof bottom.current?.scrollIntoView === 'function') bottom.current.scrollIntoView({ block: 'end' })
  }, [messageCount, roomId, portalTarget, isRunning])

  const { activeIndex, setActiveIndex, registerTurnEl, updateActiveTurnFromScroll, jumpToTurn } = useTurnNavigation(
    messages,
    roomId,
    stick,
    setScrolledUp,
  )

  const jumpToBottom = () => {
    stick.current = true
    setScrolledUp(false)
    if (messages.length > 0) setActiveIndex(messages.length - 1)
    if (typeof bottom.current?.scrollIntoView === 'function') bottom.current.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }

  const switchToNative = useCallback(() => setDirectMode(pmSessionId, 'native'), [pmSessionId])

  const overlay = portalTarget ? createPortal(
    <div className="dt-dr-overlay" data-direct-room="true" data-direct-superagent={pmMember.id}>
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
          <div className="dt-gc-scroll" onScroll={event => {
            const el = event.currentTarget
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60
            stick.current = nearBottom
            setScrolledUp(!nearBottom)
            updateActiveTurnFromScroll(el, nearBottom)
          }}>
            {messages.length ? <div role="list" className="dt-gc-track">
              {messages.map(message => <MessageTurn key={message.id} message={message} members={members}
                workingMemberIds={pulse.workingMemberIds} showAvatar={false} direct turnRef={registerTurnEl(message.id)} />)}
              {isRunning && <div role="listitem" className="dt-dr-running" aria-live="polite" data-testid="dt-direct-running">
                <DshStateDot state="ongoing" size={14} />
                <DshTextShimmer active>{runningLabel}</DshTextShimmer>
              </div>}
              <div ref={bottom} />
            </div> : <div className="dt-gc-empty-wrap">
              <SuperagentAvatar avatarId={pmMember.avatarId} name={pmName} defaultRole={kittenRole} size={48} presence={kittenPresence} showCornerDot={false} />
              <h2 className="dt-gc-empty-title">{pmName}</h2>
              <p className="dt-gc-empty-hint">{pmMember.disabled ? t('directDisabledNotice') : t('directEmptyHint')}</p>
              {isRunning && <div className="dt-dr-running dt-dr-empty-running" role="status" aria-live="polite" data-testid="dt-direct-running">
                <DshStateDot state="ongoing" size={14} />
                <DshTextShimmer active>{runningLabel}</DshTextShimmer>
              </div>}
              <div ref={bottom} />
            </div>}
          </div>

          <RoomTurnNavigator
            messages={messages}
            activeIndex={activeIndex}
            onJump={jumpToTurn}
            ariaLabel={t('directTurnNav')}
            navTestId="dt-direct-turn-nav"
            previewTestId="dt-direct-turn-preview"
            resetKey={roomId}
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
        <RoomComposer mode="direct" targetName={pmName} roomId={roomId} disabled={!!pmMember.disabled}
          onOpenNative={switchToNative} onRefresh={room.reload} onPosted={onPosted} />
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
