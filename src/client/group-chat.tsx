/** Dedicated full-height Group Chat workspace mirroring DSH's native direct-chat layout, separate from the settings/management panel. */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { MemberStatusRow, SuperagentRow, TeamDetailView, TeamListView } from '../app/views/teams.ts'
import { ALL_HANDS_ID } from '../core/model.ts'
import { SessionNavigationError } from '../navigation.ts'
import { useA2ALive } from './a2a-live.ts'
import { usePoll } from './api.ts'
import { ProfileForm } from './chat.tsx'
import { Button, Dot, Icon, Tag } from './controls.tsx'
import { clearViewing, viewing } from './presence.ts'
import { PendingRequestList } from './pending-request-card.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { ConversationRightSidebar, liveSidebarOutcomes, liveSidebarTasks, sidebarStyles, type SidebarTask } from './right-sidebar.tsx'
import { ChangeOwner, CloseTeam, TASK_MARKS } from './team.tsx'
import { errorText, teamName } from './text.ts'
import { MarkdownLite, When } from './widgets.tsx'
import groupChatStyles from './group-chat.css?raw'

type MessageRow = TeamDetailView['messages'][number]

const AVATAR_COLORS = ['#3b6ea5', '#2f7d6d', '#8a5a2b', '#7a4e8a', '#3f6f4e', '#8a4a4a', '#3e5f8a', '#6e6a32']
const HUMAN = 'me'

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

function Avatar({ id, name, human, className = 'dt-gc-avatar' }: { id: string; name: string; human?: boolean; className?: string }) {
  return <span className={className} style={{ background: human ? '#5a6473' : color(id) }} aria-hidden>{letter(name)}</span>
}

function statusText(t: ReturnType<typeof usePanel>['t'], status?: MemberStatusRow): string {
  const state = status?.state ?? 'idle'
  return state === 'queued' && status?.queued ? t('chatQueued', { count: status.queued }) : t(`chatStatus.${state}`)
}

function MentionChip({ name, onRemove }: { name: string; onRemove?: () => void }) {
  return <span className="dt-gc-at-chip">@{name}
    {onRemove && <button type="button" className="dt-gc-at-x" aria-label={`remove @${name}`} onClick={onRemove}>×</button>}
  </span>
}

function MessageTurn({ message, quoted, members, ownerId, observer, onReply }: {
  message: MessageRow; quoted?: MessageRow; members: SuperagentRow[]; ownerId?: string; observer?: boolean; onReply: (message: MessageRow) => void
}) {
  const { t } = usePanel()
  const own = message.from === HUMAN
  const member = members.find(item => item.id === message.from)
  const nameOf = (id: string) => members.find(item => item.id === id)?.name ?? id

  if (message.kind === 'notice') {
    if (message.from === 'bob') return <li className="dt-gc-notice dt-gc-notice-bob">
      <Tag tone="info">{t('bobHandoffLabel')}</Tag><span>{message.text}</span>
    </li>
    return <li className="dt-gc-notice"><span>{message.text}</span></li>
  }

  if (message.kind === 'task' || message.kind === 'report' || message.kind === 'decision') {
    return <li className={`dt-gc-card dt-gc-card-${message.kind}`}>
      <div className="dt-gc-card-head">
        <Tag tone={message.kind === 'decision' ? 'success' : message.kind === 'task' ? 'info' : 'quiet'}>{t(`teamMsg.${message.kind}`)}</Tag>
        <span className="dt-gc-who">{message.fromName}</span>
        <When at={message.at} />
      </div>
      <div className="dt-gc-card-body"><MarkdownLite text={message.text} /></div>
      {message.mentions?.length ? <div className="dt-gc-mentions">
        {message.mentions.map(id => <MentionChip key={id} name={nameOf(id)} />)}
      </div> : null}
    </li>
  }

  const body = discussionText(message.text, message.mentions, nameOf)
  const quoteExcerpt = quoted ? quoted.text.replace(/\s+/g, ' ').trim() : undefined

  return <li className={`dt-gc-turn${own ? ' dt-gc-turn-own' : ''}`}>
    {!own && <Avatar id={member?.id ?? message.from} name={member?.name ?? message.fromName} human={member?.role === 'human'} />}
    <div className="dt-gc-turn-body">
      <div className="dt-gc-turn-head">
        {!own && <span className="dt-gc-who">{message.fromName}</span>}
        {!own && ownerId === message.from && <span className="dt-gc-owner-pill">{t('rosterOwner')}</span>}
        <When at={message.at} />
        {!observer && <button type="button" className="dt-gc-reply-btn" onClick={() => onReply(message)}>{t('chatReply')}</button>}
      </div>
      <div className={own ? 'dt-gc-bubble-own' : 'dt-gc-prose'}>
        {body ? <MarkdownLite text={body} /> : null}
        {message.replyTo && <div className="dt-gc-quote">
          {quoted
            ? <><span className="dt-gc-quote-who">{quoted.fromName}</span>{quoteExcerpt ? <span className="dt-gc-quote-text">{quoteExcerpt}</span> : null}</>
            : <span className="dt-gc-quote-text">{t('chatReplying')}</span>}
        </div>}
      </div>
    </div>
  </li>
}

/** Detect an inline `@query` trigger at the cursor position (at start or after whitespace). */
function inlineMentionAt(text: string, caret: number): { start: number; query: string } | undefined {
  const before = text.slice(0, caret)
  const match = /(?:^|\s)@([^\s@]{0,40})$/.exec(before)
  if (!match) return undefined
  const atIndex = before.lastIndexOf('@')
  return atIndex >= 0 ? { start: atIndex, query: match[1] ?? '' } : undefined
}

function mentionToken(name: string): string {
  return `@${name}`
}

/** True when `text` already contains this member's `@名字` as its own token, not a longer name. */
function hasMentionToken(text: string, name: string): boolean {
  const token = mentionToken(name)
  let from = 0
  while (from < text.length) {
    const at = text.indexOf(token, from)
    if (at < 0) return false
    const next = text[at + token.length]
    if (next === undefined || /\s/.test(next)) return true
    from = at + token.length
  }
  return false
}

function removeMentionToken(text: string, name: string): string {
  const token = mentionToken(name)
  let from = 0
  while (from < text.length) {
    const at = text.indexOf(token, from)
    if (at < 0) return text
    const next = text[at + token.length]
    if (next === undefined || /\s/.test(next)) {
      const drop = next !== undefined && /\s/.test(next) ? token.length + 1 : token.length
      return `${text.slice(0, at)}${text.slice(at + drop)}`
    }
    from = at + token.length
  }
  return text
}

/**
 * Discussion body shown inside the bubble. A structured mention whose `@名字` is not already in the text
 * is prefixed, so older messages still show who was addressed. Names already written are not repeated.
 */
function discussionText(text: string, mentions: readonly string[] | undefined, nameOf: (id: string) => string): string {
  const missing = (mentions ?? []).map(nameOf).filter(name => !hasMentionToken(text, name))
  if (!missing.length) return text
  const prefix = missing.map(mentionToken).join(' ')
  return text ? `${prefix} ${text}` : prefix
}

function GroupComposer({ team, statuses, replying, pendingMention, onConsumeMention, onSent, onCancelReply, onResume }: {
  team: TeamDetailView['team']
  statuses: MemberStatusRow[]
  replying?: MessageRow
  pendingMention?: { id: string; nonce: number }
  onConsumeMention: () => void
  onSent: () => void
  onCancelReply: () => void
  onResume: () => void
}) {
  const { t, call, notify } = usePanel()
  const [text, setText] = useState('')
  const [at, setAt] = useState<string[]>([])
  const [pickerMode, setPickerMode] = useState<'closed' | 'button' | 'inline'>('closed')
  const [filter, setFilter] = useState('')
  const [inlineRange, setInlineRange] = useState<{ start: number; end: number } | undefined>()
  const [activeIndex, setActiveIndex] = useState(0)
  const nameOf = (id: string) => team.members.find(member => member.id === id)?.name ?? id
  const field = useRef<HTMLTextAreaElement>(null)
  const run = useAction(async () => {
    await call('POST teams/:id/message', { id: team.id, body: { text: text.trim(),
      ...at.length ? { at } : {}, ...replying ? { reply_to: replying.id } : {} } })
  })

  // Apply quick-mention chip from empty state.
  useEffect(() => {
    if (!pendingMention) return
    setAt(prev => prev.includes(pendingMention.id) ? prev : [...prev, pendingMention.id])
    onConsumeMention()
    field.current?.focus()
  }, [pendingMention, onConsumeMention])

  // Auto-size textarea like native direct chat.
  useEffect(() => {
    const el = field.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 40), 180)}px`
  }, [text])

  const candidates = useMemo(() => team.members.filter(member => member.role !== 'human' && !at.includes(member.id) && !member.disabled
    && (!filter || member.name.toLowerCase().includes(filter.toLowerCase()) || member.id.toLowerCase().includes(filter.toLowerCase()))),
    [team.members, at, filter])

  useEffect(() => { setActiveIndex(0) }, [filter, pickerMode, candidates.length])

  const pickMember = useCallback((member: SuperagentRow) => {
    const already = at.includes(member.id)
    if (!already) {
      // Inline `@query` is a picker trigger, not message text: drop it so the chip is the only visible selection.
      if (pickerMode === 'inline' && inlineRange) {
        setText(`${text.slice(0, inlineRange.start)}${text.slice(inlineRange.end)}`)
      }
      setAt(prev => prev.includes(member.id) ? prev : [...prev, member.id])
    }
    setFilter('')
    setInlineRange(undefined)
    setPickerMode('closed')
    requestAnimationFrame(() => field.current?.focus())
  }, [at, pickerMode, inlineRange, text])

  const submit = () => {
    if (!text.trim() && !at.length) { notify(t('chatMessageRequired')); return }
    void run.run().then(done => {
      if (!done) return
      setText(''); setAt([]); setFilter(''); setInlineRange(undefined); setPickerMode('closed')
      onSent()
    })
  }

  const onTextChange = (value: string, caret: number) => {
    setText(value)
    const trigger = inlineMentionAt(value, caret)
    if (trigger) {
      setPickerMode('inline')
      setFilter(trigger.query)
      setInlineRange({ start: trigger.start, end: caret })
    } else if (pickerMode === 'inline') {
      setPickerMode('closed')
      setFilter('')
      setInlineRange(undefined)
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (pickerMode !== 'closed' && candidates.length > 0) {
      if (event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex(index => (index + 1) % candidates.length); return }
      if (event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex(index => (index - 1 + candidates.length) % candidates.length); return }
      if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); pickMember(candidates[activeIndex]!); return }
      if (event.key === 'Escape') { event.preventDefault(); setPickerMode('closed'); setFilter(''); return }
    } else if (pickerMode !== 'closed' && event.key === 'Escape') {
      event.preventDefault(); setPickerMode('closed'); setFilter(''); return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submit()
    }
  }

  const busyStatus = statuses.find(item => item.state === 'working' || item.state === 'queued')
  const busyName = busyStatus ? nameOf(busyStatus.id) : undefined
  const observer = !!team.observerOnly
  const canSend = !run.busy && (!!text.trim() || at.length > 0)

  if (team.closed) {
    return <div className="dt-gc-composer-wrap"><div className="dt-gc-closed-bar">{t('groupClosedNotice')}</div></div>
  }
  if (observer) {
    return <div className="dt-gc-composer-wrap"><div className="dt-gc-closed-bar">{t('groupObserverNotice')}</div></div>
  }

  return <div className="dt-gc-composer-wrap">
    {team.paused && <div className="dt-gc-paused-bar">
      <span>{team.paused.reason === 'hops' ? t('chatPausedHops') : t('chatPausedManual')}</span>
      <Button variant="outline" size="sm" onClick={onResume}>{t('chatResume')}</Button>
    </div>}
    <div className="dt-gc-composer">
      {pickerMode !== 'closed' && <div className="dt-gc-picker" role="listbox" aria-label={t('chatMention')}>
        {pickerMode === 'button' && <input className="dt-gc-picker-filter" autoFocus value={filter} placeholder={t('chatMentionFilter')}
          aria-label={t('chatMentionFilter')} onChange={event => setFilter(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape') { event.preventDefault(); setPickerMode('closed'); field.current?.focus() }
            else if (event.key === 'Enter' && candidates[activeIndex]) { event.preventDefault(); pickMember(candidates[activeIndex]!) }
          }} />}
        {candidates.length ? candidates.map((member, index) => <button key={member.id} type="button" role="option"
          aria-selected={index === activeIndex} className="dt-gc-picker-row"
          onMouseEnter={() => setActiveIndex(index)} onClick={() => pickMember(member)}>
          <Avatar id={member.id} name={member.name} className="dt-gc-avatar-mini" />
          <span>{member.name}</span>
          {team.leadId === member.id && <Tag tone="quiet">{t('rosterOwner')}</Tag>}
          <span className="dt-gc-picker-meta">{statusText(t, statuses.find(item => item.id === member.id))}</span>
        </button>) : <p className="dt-hint" style={{ padding: '4px 8px' }}>{t('chatNoCandidates')}</p>}
      </div>}
      {(replying || at.length > 0) && <div className="dt-gc-compose-top">
        {replying && <span className="dt-gc-replying">
          <span className="dt-gc-replying-text">{t('chatReplyingTo', { who: replying.fromName })}</span>
          <button type="button" className="dt-gc-at-x" aria-label={t('close')} onClick={onCancelReply}>×</button>
        </span>}
        {at.map(id => <MentionChip key={id} name={nameOf(id)} onRemove={() => {
          setAt(prev => prev.filter(item => item !== id))
          setText(prev => removeMentionToken(prev, nameOf(id)))
        }} />)}
      </div>}
      <textarea ref={field} className="dt-gc-textarea" rows={1} maxLength={4000} value={text} spellCheck={false}
        aria-label={t('chatMessage')} placeholder={t('chatPlaceholder')}
        onChange={event => onTextChange(event.target.value, event.target.selectionStart ?? event.target.value.length)}
        onKeyDown={onKeyDown} />
      <div className="dt-gc-composer-bar">
        <div className="dt-gc-composer-tools">
          <button type="button" className="dt-gc-tool-btn" aria-expanded={pickerMode !== 'closed'}
            onClick={() => { setPickerMode(mode => mode === 'button' ? 'closed' : 'button'); setFilter(''); setInlineRange(undefined) }}>
            <span>@</span><span>{t('groupMentionAction')}</span>
          </button>
          <span className="dt-gc-composer-hint">
            {busyName && busyStatus ? t('groupBusySummary', { name: busyName, state: statusText(t, busyStatus) }) : t('groupComposerHint')}
          </span>
        </div>
        <button type="button" className="dt-gc-send" data-active={canSend ? 'true' : undefined}
          aria-label={t('chatSend')} title={t('chatSend')} disabled={!canSend} onClick={submit}>
          <Icon name="arrow-up" size={16} />
        </button>
      </div>
    </div>
  </div>
}

function InfoDrawer({ detail, statuses, onReload, onOpenProfile, onOpenManage }: {
  detail: TeamDetailView
  statuses: MemberStatusRow[]
  onReload: () => void
  onOpenProfile: (member: SuperagentRow) => void
  onOpenManage?: () => void
}) {
  const { t, call, openSession, notify } = usePanel()
  const { team, tasks } = detail
  const bots = team.members.filter(member => member.role !== 'human')
  const standing = team.id === ALL_HANDS_ID
  const pause = useAction(async () => { await call('POST teams/:id/pause', { id: team.id, body: { paused: !team.paused } }) },
    { reload: async () => { onReload() } })

  const openDirect = (member: SuperagentRow) => {
    void openSession(member.sessionId || `superagent-${member.id}`).catch((error: unknown) => {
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
          const status = statuses.find(item => item.id === member.id)
          const state = status?.state ?? 'idle'
          return <li key={member.id} className="dt-gc-member-item">
            <div className="dt-gc-member-top">
              <Avatar id={member.id} name={member.name} className="dt-gc-avatar-mini" />
              <span className="dt-gc-member-name">{member.name}</span>
              {team.leadId === member.id && <Tag tone="quiet">{t('rosterOwner')}</Tag>}
              <span className="dt-gc-member-status" data-state={state}>{statusText(t, status)}</span>
            </div>
            <div className="dt-gc-member-btns">
              <Button variant="ghost" size="sm" icon={<Icon name="session" size={13} />} disabled={!!member.disabled}
                onClick={() => openDirect(member)}>{t('groupDirectChat')}</Button>
              <Button variant="ghost" size="sm" onClick={() => onOpenProfile(member)}>{t('superagentProfile')}</Button>
            </div>
          </li>
        })}
      </ul>
    </section>

    <section className="dt-gc-drawer-sec">
      <div className="dt-gc-drawer-head">
        <span>{t('teamTasksTitle')}</span>
        <span className="dt-count">{tasks.length}</span>
      </div>
      {tasks.length ? <ul className="dt-gc-task-list">
        {tasks.map(task => {
          const mark = TASK_MARKS[task.state]
          return <li key={task.id} className="dt-gc-task-item">
            <div className="dt-gc-task-top">
              <Dot state={mark.dot} />
              <span>{task.text}</span>
            </div>
            <div className="dt-gc-task-meta">
              <span>{task.assigneeName}</span>
              <span>·</span>
              <span>{t(`teamState.${task.state}`)}</span>
              <When at={task.updatedAt ?? task.createdAt} />
            </div>
            {task.report && <p className="dt-hint" style={{ fontSize: 12 }}>{task.report}</p>}
            {task.reason && <p className="dt-error" style={{ fontSize: 12 }}>{task.reason}</p>}
          </li>
        })}
      </ul> : <p className="dt-hint">{t('groupTasksEmpty')}</p>}
    </section>

    <section className="dt-gc-drawer-sec">
      <div className="dt-gc-drawer-head"><span>{t('groupActions')}</span></div>
      <div className="dt-gc-drawer-actions">
        {!team.closed && <>
          <Button variant="outline" size="sm" icon={<Icon name={team.paused ? 'play' : 'pause'} size={13} />} disabled={pause.busy}
            onClick={() => { void pause.run().then(done => { if (done) notify(t('chatPauseToggled')) }) }}>
            {team.paused ? t('chatResume') : t('chatPause')}
          </Button>
          {team.kind === 'group' && <ChangeOwner team={team} onChanged={onReload} />}
          {!standing && <CloseTeam teamId={team.id} onClosed={onReload} />}
        </>}
        {onOpenManage && <Button variant="ghost" size="sm" icon={<Icon name="settings" size={13} />} onClick={onOpenManage}>
          {t('groupOpenSettings')}
        </Button>}
      </div>
    </section>
  </aside>
}

/** Dedicated Group Chat page: mirrors DSH's direct-chat layout, completely separate from the settings/management tabs. */
export function GroupChatPage({ teamId, onOpenManage }: { teamId?: string; onOpenManage?: () => void }) {
  const { t, call, navigate, openSession, notify } = usePanel()
  const { state } = usePanelData()
  const list = usePoll<TeamListView>(() => call('GET teams'), [])
  const directory = usePoll(() => call('GET superagents'), [])
  const fallbackId = useMemo(() => {
    const groups = (list.data?.teams ?? []).filter(item => item.kind === 'group')
    return groups.find(item => item.id === ALL_HANDS_ID)?.id ?? groups.find(item => !item.closed)?.id ?? groups[0]?.id
  }, [list.data])
  const activeId = teamId ?? fallbackId
  const detail = usePoll<TeamDetailView | undefined>(() => activeId ? call('GET teams/:id', { id: activeId }) : Promise.resolve(undefined),
    [activeId], 2500)
  // Live A2A facts come straight from 1ACP's Workbench for the bots of the open group. The hook stays unconditional so the
  // "no team" and "still loading" returns below never skip a hook; it reads nothing until a team's members are known.
  const liveBots = detail.data?.team.members.filter(member => member.role !== 'human') ?? []
  const live = useA2ALive({ originSessionIds: liveBots.map(bot => bot.sessionId || `superagent-${bot.id}`), enabled: true })

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [inspectorOpen, setInspectorOpen] = useState(() => typeof window === 'undefined' ? false : window.innerWidth >= 1200)
  const [replying, setReplying] = useState<MessageRow | undefined>()
  const [profile, setProfile] = useState<SuperagentRow | undefined>()
  const [pendingMention, setPendingMention] = useState<{ id: string; nonce: number } | undefined>()
  const [scrolledUp, setScrolledUp] = useState(false)
  const bottom = useRef<HTMLDivElement>(null)
  const stick = useRef(true)

  // Reset per-group UI state and mark group as viewed to clear sidebar unread/done dots.
  useEffect(() => {
    setReplying(undefined)
    setScrolledUp(false)
    stick.current = true
    if (!activeId) return undefined
    viewing(`team:${activeId}`)
    return () => clearViewing(`team:${activeId}`)
  }, [activeId])

  // Escape dismisses the narrow overlay drawer. A composer that already handled Escape keeps its own state.
  // An open modal owns Escape too: its document listener may register after this one, so check the DOM as well.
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

  const messageCount = detail.data?.messages.length ?? 0
  useEffect(() => {
    if (stick.current && typeof bottom.current?.scrollIntoView === 'function') bottom.current.scrollIntoView({ block: 'end' })
  }, [messageCount, activeId])

  const consumeMention = useCallback(() => setPendingMention(undefined), [])

  const resume = useAction(async () => {
    if (!activeId) return
    await call('POST teams/:id/pause', { id: activeId, body: { paused: false } })
  }, { reload: async () => { detail.reload() } })

  if (!activeId) {
    return <div className="dt-gc-shell">
      <style>{groupChatStyles}</style>
      <div className="dt-gc-empty-wrap">
        <Icon name="users" size={32} />
        <p className="dt-gc-empty-hint">{list.data ? t('groupSelectHint') : t('loading')}</p>
      </div>
    </div>
  }

  if (!detail.data) {
    return <div className="dt-gc-shell">
      <style>{groupChatStyles}</style>
      <div className="dt-gc-empty-wrap">
        <p className={detail.error ? 'dt-error' : 'dt-gc-empty-hint'} role={detail.error ? 'alert' : undefined}>
          {detail.error?.message ?? t('loading')}
        </p>
      </div>
    </div>
  }

  const data = detail.data
  const { team } = data
  const statuses = data.statuses ?? []
  const bots = team.members.filter(member => member.role !== 'human')
  const ownerName = team.leadId ? (team.members.find(member => member.id === team.leadId)?.name ?? team.leadId) : undefined
  const activeTasks = data.tasks.filter(task => task.state === 'proposed' || task.state === 'waiting' || task.state === 'working').length
  const busy = statuses.find(item => item.state === 'working' || item.state === 'queued')
  const busyName = busy ? (team.members.find(member => member.id === busy.id)?.name ?? busy.id) : undefined
  const byId = new Map(data.messages.map(item => [item.id, item]))
  const title = teamName(t, team)
  const standing = team.id === ALL_HANDS_ID
  const observer = !!team.observerOnly
  const sidebarTasks: SidebarTask[] = data.tasks.map(task => ({ id: task.id, summary: task.text, title: task.text,
    stage: task.state, kind: 'team_task' as const, updatedAt: task.updatedAt ?? task.createdAt }))
  const sidebarOutcomes: SidebarTask[] = data.tasks.filter(task => task.state === 'done' || task.state === 'failed')
    .map(task => ({ id: task.id, summary: task.report || task.reason || task.text, title: task.text,
      stage: task.state, kind: 'team_task' as const, updatedAt: task.updatedAt ?? task.createdAt }))
  // Group tasks come from the team view; member delegations and their A2A target/job/Workbench facts come from the live roster.
  const rosterRows = directory.data?.superagents ?? state?.superagents ?? []
  const memberWorkers = bots.flatMap(member => rosterRows.find(row => row.id === member.id)?.workers ?? [])
  sidebarTasks.push(...liveSidebarTasks(memberWorkers))
  sidebarOutcomes.push(...liveSidebarOutcomes(memberWorkers))

  const jumpToBottom = () => {
    stick.current = true
    setScrolledUp(false)
    if (typeof bottom.current?.scrollIntoView === 'function') bottom.current.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }

  return <div className="dt-gc-shell">
    <style>{groupChatStyles}</style>
    <header className="dt-gc-header">
      <div className="dt-gc-header-left">
        <div className="dt-gc-breadcrumb">
          <button type="button" className="dt-textlink" onClick={onOpenManage}>‹ {t('groupBreadcrumbBack')}</button>
          <span aria-hidden="true">/</span><span className="dt-gc-breadcrumb-current">{title}</span>
        </div>
        <div className="dt-gc-header-identity">
          <Avatar id={team.id} name={title} />
          <div className="dt-gc-header-copy">
          <div className="dt-gc-title-row">
            <h1 className="dt-gc-title">{title}</h1>
            {standing && <Tag tone="info">{t('teamStanding')}</Tag>}
            {team.paused && <Tag tone="warning">{t('chatPaused')}</Tag>}
            {team.closed && <Tag tone="quiet">{t('teamClosed')}</Tag>}
          </div>
          <span className="dt-gc-subtitle">
            {ownerName ? `${t('teamOwnerLabel', { name: ownerName })} · ` : ''}
            {t('groupMembersCount', { count: bots.length })}
          </span>
          </div>
        </div>
      </div>
      <div className="dt-gc-header-right">
        <button type="button" className="dt-gc-inspector-toggle" aria-label={t('sidebarToggle')} title={inspectorOpen ? t('sidebarHide') : t('sidebarToggle')}
          aria-expanded={inspectorOpen} onClick={() => setInspectorOpen(open => !open)}>
          <Icon name="sidebar" size={15} /><span>{t('sidebarToggle')}</span>
        </button>
        {busy && busyName && <button type="button" className="dt-gc-busy-pill" onClick={() => setDrawerOpen(true)}>
          <span className="dt-gc-busy-dot" aria-hidden />
          <span>{t('groupBusySummary', { name: busyName, state: statusText(t, busy) })}</span>
        </button>}
        <button type="button" className="dt-gc-drawer-toggle" aria-expanded={drawerOpen} title={t('groupInfoToggle')}
          onClick={() => setDrawerOpen(open => !open)}>
          <span className="dt-gc-avatar-stack" aria-hidden>
            {bots.slice(0, 3).map(member => <Avatar key={member.id} id={member.id} name={member.name} className="dt-gc-avatar-mini" />)}
          </span>
          {activeTasks > 0 && <span className="dt-gc-badge-count">{activeTasks}</span>}
          <Icon name="sidebar" size={15} />
        </button>
        {onOpenManage && <Button variant="ghost" size="sm" icon={<Icon name="settings" size={15} />}
          aria-label={t('groupOpenSettings')} title={t('groupOpenSettings')} onClick={onOpenManage} />}
      </div>
    </header>

    <div className="dt-gc-body">
      <div className="dt-gc-main">
        <div className="dt-gc-scroll" onScroll={event => {
          const el = event.currentTarget
          const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60
          stick.current = nearBottom
          setScrolledUp(!nearBottom)
        }}>
          {data.messages.length ? <ul className="dt-gc-track">
            {data.messages.map(message => <MessageTurn key={message.id} message={message}
              quoted={message.replyTo ? byId.get(message.replyTo) : undefined}
              members={team.members} ownerId={team.leadId} observer={observer} onReply={setReplying} />)}
            <div ref={bottom} />
          </ul> : <div className="dt-gc-empty-wrap">
            <Avatar id={team.id} name={title} className="dt-gc-empty-avatar" />
            <h2 className="dt-gc-empty-title">{title}</h2>
            <p className="dt-gc-empty-hint">{observer ? t('groupObserverNotice') : t('groupQuickMention')}</p>
            {!observer && !team.closed && bots.length > 0 && <div className="dt-gc-quick-list">
              {bots.filter(member => !member.disabled).map(member => <button key={member.id} type="button" className="dt-gc-quick-chip"
                onClick={() => setPendingMention({ id: member.id, nonce: Date.now() })}>
                <Avatar id={member.id} name={member.name} className="dt-gc-avatar-mini" />
                <span>@{member.name}</span>
              </button>)}
            </div>}
            <div ref={bottom} />
          </div>}
        </div>

        {scrolledUp && <button type="button" className="dt-gc-jump" onClick={jumpToBottom}>
          <Icon name="arrow-down" size={13} /><span>{t('groupScrollBottom')}</span>
        </button>}

        {/* Docked above the composer: the group's live A2A approvals, answerable without leaving the conversation. */}
        <PendingRequestList className="dt-gc-requests" approvals={live.approvals}
          workbenchBase={state?.a2aWorkbenchUrl}
          onResolved={() => { live.reload(); detail.reload(); directory.reload() }} />
        {live.unavailable && !live.approvals.length ? <p className="dt-gc-requests-note" role="status">
          {t('a2aUnavailable', { reason: live.unavailable })}
        </p> : null}

        <GroupComposer team={team} statuses={statuses} replying={replying}
          pendingMention={pendingMention} onConsumeMention={consumeMention}
          onSent={() => { setReplying(undefined); stick.current = true; setScrolledUp(false); detail.reload() }}
          onCancelReply={() => setReplying(undefined)}
          onResume={() => { void resume.run().then(done => { if (done) notify(t('chatPauseToggled')) }) }} />
      </div>

      {inspectorOpen && <button type="button" className="dt-gc-sidebar-backdrop" aria-label={t('sidebarHide')}
        onClick={() => setInspectorOpen(false)} />}

      {drawerOpen && <InfoDrawer detail={data} statuses={statuses} onReload={() => detail.reload()}
        onOpenProfile={setProfile} onOpenManage={onOpenManage} />}

      {inspectorOpen && <div className="dt-gc-sidebar-slot">
        <style>{sidebarStyles}</style>
        <ConversationRightSidebar mode={{ kind: 'group', teamId: team.id, teamName: title, ownerId: team.leadId, ownerName,
          members: team.members, statuses, tasks: sidebarTasks, outcomes: sidebarOutcomes, closed: !!team.closed, paused: !!team.paused }}
          gatewayUrl={state?.a2aWorkbenchUrl} a2aTasks={live.tasks} onA2AReload={live.reload}
          open={inspectorOpen} onToggle={setInspectorOpen} onClose={() => setInspectorOpen(false)} onOpenManage={onOpenManage}
          onOpenTicket={id => navigate({ page: 'execution', id })}
          onOpenDirect={member => { void openSession(member.sessionId || `superagent-${member.id}`).catch(error => notify(errorText(error))) }} />
      </div>}
    </div>

    {profile && <ProfileForm member={profile} onClose={() => setProfile(undefined)} />}
  </div>
}
