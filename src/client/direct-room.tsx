/** Dedicated full-height 1:1 Direct Room workspace for person <-> PM conversations backed by a durable 1ACP room. */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ApiResponse, RoomMessageView } from '../app/api.ts'
import type { SuperagentRow } from '../app/views/teams.ts'
import type { WorkbenchApprovalItem } from '../app/workbench-client.ts'
import { SessionNavigationError } from '../navigation.ts'
import { useA2ALive } from './a2a-live.ts'
import { ProfileForm } from './chat.tsx'
import { Button, Icon } from './controls.tsx'
import { Avatar, MessageTurn, approvalKey, deriveGroupPulse, roomApprovals, useOnce, useTick } from './group-chat.tsx'
import { PendingRequestList } from './pending-request-card.tsx'
import { clearViewing, usePresence, viewing } from './presence.ts'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { ConversationRightSidebar, liveSidebarOutcomes, liveSidebarTasks, sidebarStyles } from './right-sidebar.tsx'
import { useRoomLive } from './room-live.ts'
import { mergeRoomMessages, roomMembersToRoster, roomMessageToRow } from './room-view.ts'
import { errorText } from './text.ts'
import groupChatStyles from './group-chat.css?raw'

type MessageRow = { id: string; from: string; fromName: string; text: string; at: string; kind: 'discussion'; mentions?: string[] }
type RoomPost = (route: 'POST rooms/:roomId/posts', request: { roomId: string; body: { text: string; messageId: string } }) => Promise<RoomMessageView>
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

/** Synchronously seed the 1:1 direct-room cache from a roster row so opening the panel skips `POST direct-room` on frame 0. */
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

/** Mention-free 1:1 composer. The backend automatically appends `@<pmSessionId>` so every post wakes the PM. */
function DirectComposer({ targetName, roomId, disabled, onPosted }: {
  targetName: string
  roomId: string
  disabled?: boolean
  onPosted: (message: RoomMessageView) => void
}) {
  const { t, call, notify } = usePanel()
  const [text, setText] = useState('')
  const messageId = useRef<string>()
  const field = useRef<HTMLTextAreaElement>(null)
  const run = useAction(async () => {
    // Keep the message id across failures so a retry is idempotent upstream.
    messageId.current ??= globalThis.crypto?.randomUUID?.() ?? `direct-message-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const posted = await (call as unknown as RoomPost)('POST rooms/:roomId/posts', {
      roomId,
      body: { text: text.trim(), messageId: messageId.current },
    })
    onPosted(posted)
    messageId.current = undefined
  })

  useEffect(() => {
    const el = field.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 40), 180)}px`
  }, [text])

  const submit = () => {
    if (!text.trim()) { notify(t('chatMessageRequired')); return }
    void run.run().then(done => {
      if (done) setText('')
    })
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submit()
    }
  }

  if (disabled) {
    return <div className="dt-gc-composer-wrap"><div className="dt-gc-closed-bar">{t('directDisabledNotice')}</div></div>
  }

  const canSend = !run.busy && !!text.trim()
  return <div className="dt-gc-composer-wrap">
    <div className="dt-gc-composer" data-direct-composer="true">
      <textarea ref={field} className="dt-gc-textarea" rows={1} maxLength={4000} value={text} spellCheck={false}
        aria-label={t('chatMessage')} placeholder={t('directPlaceholder', { name: targetName })}
        onChange={event => setText(event.target.value)}
        onKeyDown={onKeyDown} />
      <div className="dt-gc-composer-bar">
        <div className="dt-gc-composer-tools">
          <span className="dt-gc-composer-hint">{t('directComposerHint')}</span>
        </div>
        <button type="button" className="dt-gc-send" data-active={canSend ? 'true' : undefined}
          aria-label={t('chatSend')} title={t('chatSend')} disabled={!canSend} onClick={submit}>
          <Icon name="arrow-up" size={16} />
        </button>
      </div>
    </div>
  </div>
}

/**
 * Dedicated 1:1 Direct Room page for one resident PM.
 * Ensures the durable `direct` room once, connects over SSE (zero polling), strips auto-injected `@<pmSessionId>` tokens
 * from the person's own bubbles, and provides a one-click escape hatch to the underlying native DSH Session.
 */
export function DirectRoomPage({ superagentId, sessions, onOpenManage }: {
  superagentId?: string
  sessions?: Pick<ISessions, 'list'>
  onOpenManage?: () => void
}) {
  const { t, call, navigate, openSession, notify } = usePanel()
  const { state, error: stateError } = usePanelData()
  useTick(sessions?.list)
  const targetId = superagentId?.trim() ?? ''
  const hasStateSuperagents = (state?.superagents?.length ?? 0) > 0
  const needDirectory = (state !== undefined || stateError !== undefined) && !hasStateSuperagents
  const directory = useOnce(
    () => needDirectory ? call('GET superagents') : Promise.resolve(undefined),
    [needDirectory],
  )
  const rosterRows = hasStateSuperagents ? state!.superagents : directory.data?.superagents ?? []
  const member = useMemo(
    () => rosterRows.find(row => row.id === targetId || row.sessionId === targetId || row.legacyId === targetId),
    [rosterRows, targetId],
  )
  // Fast path: reuse cached room metadata or `member.directRoomId` already preloaded in `GET /state`, skipping `POST direct-room`.
  const preloadedDirectInfo = useMemo<DirectRoomInfo | undefined>(() => {
    if (!targetId) return undefined
    const cached = directRoomCache.get(targetId) ?? (member ? directRoomCache.get(member.id) : undefined)
    if (cached) return cached
    if (member?.directRoomId) {
      const derived: DirectRoomInfo = {
        teamId: `direct-${member.id}`,
        roomId: member.directRoomId,
        superagentId: member.id,
        sessionId: member.sessionId,
        name: member.name,
      }
      cacheDirectInfo(targetId, derived)
      return derived
    }
    return undefined
  }, [targetId, member])
  const needEnsure = !!targetId && !preloadedDirectInfo
  const ensured = useOnce<DirectRoomInfo | undefined>(
    async () => {
      if (!needEnsure) return preloadedDirectInfo
      const resolved = await call('POST superagents/:id/direct-room', { id: targetId })
      cacheDirectInfo(targetId, resolved)
      return resolved
    },
    [targetId, needEnsure],
  )
  const directInfo = preloadedDirectInfo
    ?? (ensured.data && (ensured.data.superagentId === targetId || ensured.data.sessionId === targetId) ? ensured.data : undefined)
  const roomId = directInfo?.roomId ?? ''
  const pmSessionId = directInfo?.sessionId ?? member?.sessionId ?? ''
  const pmName = directInfo?.name ?? member?.name ?? targetId
  const [inspectorOpen, setInspectorOpen] = useState(false)
  // Skip slow serial `listApprovals` in the room snapshot and use SWR cache so switching PMs paints immediately.
  const room = useRoomLive({ roomId, enabled: !!roomId, includeApprovals: false, useCache: true })
  const members = useMemo(() => roomMembersToRoster(room.members, rosterRows), [room.members, rosterRows])
  // Open the secondary `/a2a/events` SSE only when the right inspector is open, avoiding HTTP/1.1 connection exhaustion.
  const live = useA2ALive({ originSessionIds: pmSessionId ? [pmSessionId] : [], enabled: inspectorOpen && !!pmSessionId })
  // While the inspector is closed, load initial pending approvals asynchronously (non-blocking); live updates arrive via room SSE.
  const initialApprovals = useOnce(
    () => !inspectorOpen && pmSessionId
      ? call('GET a2a/approvals', { query: { originSessionId: pmSessionId } }).then(res => res.items, () => [] as WorkbenchApprovalItem[])
      : Promise.resolve([] as WorkbenchApprovalItem[]),
    [inspectorOpen, pmSessionId],
  )
  const [profile, setProfile] = useState<SuperagentRow>()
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
    if (!roomId) return undefined
    viewing(`direct:${targetId}`)
    return () => clearViewing(`direct:${targetId}`)
  }, [roomId, targetId])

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
  const messageCount = messages.length
  useEffect(() => {
    if (stick.current && typeof bottom.current?.scrollIntoView === 'function') bottom.current.scrollIntoView({ block: 'end' })
  }, [messageCount, roomId])

  const onPosted = useCallback((message: RoomMessageView) => {
    setPostedMessages(previous => mergeRoomMessages(previous, [message]))
    stick.current = true
    setScrolledUp(false)
  }, [])

  const approvals = useMemo(() => {
    const merged = new Map<string, WorkbenchApprovalItem>()
    const fetched = inspectorOpen ? live.approvals : (initialApprovals.data ?? [])
    for (const approval of [...fetched, ...roomApprovals(room.processRequests)]) merged.set(approvalKey(approval), approval)
    return [...merged.values()].filter(approval => !dismissedRequests.has(approvalKey(approval)))
  }, [inspectorOpen, room.processRequests, live.approvals, initialApprovals.data, dismissedRequests])

  const sessionById = sessions?.list?.getSnapshot?.()?.byId as Record<string, { running?: boolean } | undefined> | undefined
  const pmRow = pmSessionId ? sessionById?.[pmSessionId] : undefined
  const presenceMap = usePresence(pmSessionId ? [{ id: pmSessionId, request: approvals.length > 0, running: pmRow?.running === true, open: true }] : [])
  const presence = pmSessionId ? presenceMap[pmSessionId] ?? 'idle' : 'idle'

  const openNativeSession = () => {
    if (!pmSessionId) return
    void openSession(pmSessionId).catch((error: unknown) => {
      notify(error instanceof SessionNavigationError ? t('rosterOpenFailed') : errorText(error))
    })
  }

  if (!targetId) {
    return <div className="dt-gc-shell" data-direct-room="true">
      <style>{groupChatStyles}</style>
      <div className="dt-gc-empty-wrap">
        <Icon name="session" size={32} />
        <p className="dt-gc-empty-hint">{t('groupSelectHint')}</p>
      </div>
    </div>
  }

  if (!directInfo) {
    return <div className="dt-gc-shell" data-direct-room="true">
      <style>{groupChatStyles}</style>
      <div className="dt-gc-empty-wrap">
        {ensured.error ? <>
          <h2 className="dt-gc-empty-title">{t('directUnavailable')}</h2>
          <p className="dt-error" role="alert">{ensured.error.message}</p>
          <p className="dt-gc-empty-hint">{t('directUnavailableHint')}</p>
          <div className="dt-gc-quick-list">
            <Button variant="outline" size="sm" onClick={() => { void ensured.reload() }}>{t('directRetry')}</Button>
            {pmSessionId && <Button variant="ghost" size="sm" icon={<Icon name="session" size={14} />}
              onClick={openNativeSession}>{t('directOpenNativeSession')}</Button>}
          </div>
        </> : <p className="dt-gc-empty-hint">{t('loading')}</p>}
      </div>
    </div>
  }

  if (!room.data) {
    return <div className="dt-gc-shell" data-direct-room="true">
      <style>{groupChatStyles}</style>
      <div className="dt-gc-empty-wrap">
        {room.error ? <>
          <p className="dt-error" role="alert">{room.error.message}</p>
          <div className="dt-gc-quick-list">
            <Button variant="outline" size="sm" onClick={room.reload}>{t('directRetry')}</Button>
            {pmSessionId && <Button variant="ghost" size="sm" icon={<Icon name="session" size={14} />}
              onClick={openNativeSession}>{t('directOpenNativeSession')}</Button>}
          </div>
        </> : <p className="dt-gc-empty-hint">{t('loading')}</p>}
      </div>
    </div>
  }

  const pmMember: SuperagentRow = member ?? {
    id: directInfo.superagentId,
    name: pmName,
    role: 'specialist',
    layer: 'pm',
    sessionId: pmSessionId,
  }
  const pulse = deriveGroupPulse({ bots: [pmMember], sessions, rosterRows, a2aTasks: live.tasks, approvals })
  const working = pulse.workingMemberIds.has(pmMember.id)
  const sidebarTasks = liveSidebarTasks(pmMember.workers)
  const sidebarOutcomes = liveSidebarOutcomes(pmMember.workers)

  const jumpToBottom = () => {
    stick.current = true
    setScrolledUp(false)
    if (typeof bottom.current?.scrollIntoView === 'function') bottom.current.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }

  return <div className="dt-gc-shell" data-direct-room="true" data-direct-superagent={directInfo.superagentId}>
    <style>{groupChatStyles}</style>
    <header className="dt-gc-header">
      <div className="dt-gc-header-left">
        {onOpenManage && <div className="dt-gc-breadcrumb">
          <button type="button" className="dt-textlink" onClick={onOpenManage}>‹ {t('directBreadcrumbBack')}</button>
          <span aria-hidden="true">/</span><span className="dt-gc-breadcrumb-current">{pmName}</span>
        </div>}
        <div className="dt-gc-header-identity">
          <Avatar id={pmMember.id} name={pmName} working={working} />
          <div className="dt-gc-header-copy">
            <div className="dt-gc-title-row">
              <h1 className="dt-gc-title">{pmName}</h1>
            </div>
            <span className="dt-gc-subtitle">
              {t('directSubtitle')}
              {working && <span className="dt-gc-subtitle-working">
                {' · '}{t('chatStatus.working')}
              </span>}
            </span>
          </div>
        </div>
      </div>
      <div className="dt-gc-header-right">
        {pmSessionId && <Button variant="ghost" size="sm" icon={<Icon name="session" size={14} />}
          data-testid="dt-direct-open-native" title={t('directOpenNativeSessionTitle')}
          onClick={openNativeSession}>{t('directOpenNativeSession')}</Button>}
        <Button variant="ghost" size="sm" onClick={() => setProfile(pmMember)}>{t('superagentProfile')}</Button>
        <button type="button" className="dt-gc-inspector-toggle" aria-label={t('sidebarToggle')}
          title={inspectorOpen ? t('sidebarHide') : t('sidebarToggle')} aria-expanded={inspectorOpen}
          onClick={() => setInspectorOpen(open => !open)}>
          <Icon name="sidebar" size={15} /><span>{t('sidebarToggle')}</span>
        </button>
      </div>
    </header>

    <div className="dt-gc-body">
      <div className="dt-gc-main">
        <div className="dt-gc-viewport">
          <div className="dt-gc-scroll" onScroll={event => {
            const el = event.currentTarget
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60
            stick.current = nearBottom
            setScrolledUp(!nearBottom)
          }}>
            {messages.length ? <ul className="dt-gc-track">
              {messages.map(message => <MessageTurn key={message.id} message={message} members={members}
                workingMemberIds={pulse.workingMemberIds} />)}
              <div ref={bottom} />
            </ul> : <div className="dt-gc-empty-wrap">
              <Avatar id={pmMember.id} name={pmName} working={working} className="dt-gc-empty-avatar" />
              <h2 className="dt-gc-empty-title">{pmName}</h2>
              <p className="dt-gc-empty-hint">{pmMember.disabled ? t('directDisabledNotice') : t('directEmptyHint')}</p>
              <div ref={bottom} />
            </div>}
          </div>

          {scrolledUp && <button type="button" className="dt-gc-jump" onClick={jumpToBottom}>
            <Icon name="arrow-down" size={13} /><span>{t('groupScrollBottom')}</span>
          </button>}
        </div>

        <PendingRequestList className="dt-gc-requests" approvals={approvals}
          workbenchBase={state?.a2aWorkbenchUrl}
          onResolved={approval => setDismissedRequests(previous => new Set(previous).add(approvalKey(approval)))} />
        {live.unavailable && !approvals.length ? <p className="dt-gc-requests-note" role="status">
          {t('a2aUnavailable', { reason: live.unavailable })}
        </p> : null}

        <DirectComposer targetName={pmName} roomId={roomId} disabled={!!pmMember.disabled} onPosted={onPosted} />
      </div>

      {inspectorOpen && <button type="button" className="dt-gc-sidebar-backdrop" aria-label={t('sidebarHide')}
        onClick={() => setInspectorOpen(false)} />}

      {inspectorOpen && <div className="dt-gc-sidebar-slot">
        <style>{sidebarStyles}</style>
        <ConversationRightSidebar mode={{ kind: 'specialist', member: pmMember, presence,
          tasks: sidebarTasks, outcomes: sidebarOutcomes }}
          members={rosterRows} gatewayUrl={state?.a2aWorkbenchUrl} a2aTasks={live.tasks} onA2AReload={live.reload}
          open={inspectorOpen} onToggle={setInspectorOpen} onClose={() => setInspectorOpen(false)}
          onOpenTicket={id => navigate({ page: 'execution', id })} />
      </div>}
    </div>

    {profile && <ProfileForm member={profile} onClose={() => setProfile(undefined)} />}
  </div>
}
