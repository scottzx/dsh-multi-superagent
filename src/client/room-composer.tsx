/**
 * Unified Room composer shared by 1:1 Direct Room and Group Chat.
 *
 * Mirrors DSH's native `InputBar` visual tokens and integrates DSH primitives (`ReferenceChip`, `observeComposition`)
 * while staying bound to `POST /rooms/:roomId/posts` instead of native `sessions.prompt`.
 *
 * Features:
 * - Per-room draft persistence (switching PMs or groups never loses an unsent draft).
 * - DSH `observeComposition` IME guard (no accidental submit while confirming CJK IME input).
 * - Idempotent `messageId` preserved across failed send retries.
 * - Up-arrow recall of the last sent message when the input is empty.
 * - `mode="group"`: `@` mention picker button, inline `@query` autocomplete, removable mention chips.
 * - `mode="direct"`: clean mention-free composer (backend appends `@<pmSessionId>` automatically).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type { RoomMessageView } from '../app/api.ts'
import type { SuperagentRow, TeamSummary } from '../app/views/teams.ts'
import { DIRECT_SLASH_COMMANDS, filterSlashCommands, inlineSlashAt, type DirectSlashCommand } from './direct-commands.ts'
import { DshIcon, DshMentionChip, DshMenuSurface, DshTag, useDshCompositionGuard } from './dsh-primitives.tsx'
import { useAction, usePanel } from './provider.tsx'

type RoomPost = (route: 'POST rooms/:roomId/posts', request: { roomId: string; query?: { sessionId?: string };
  body: { text: string; messageId: string; topicId?: string; topicTitle?: string } }) => Promise<RoomMessageView>

const DRAFT_STORAGE_PREFIX = 'dsh-superagent.room-draft.v1:'
const memoryDrafts = new Map<string, string>()
const lastSentByRoom = new Map<string, string>()

function readDraft(roomId: string): string {
  if (!roomId) return ''
  const mem = memoryDrafts.get(roomId)
  if (mem !== undefined) return mem
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const stored = window.sessionStorage.getItem(DRAFT_STORAGE_PREFIX + roomId)
      if (typeof stored === 'string') {
        memoryDrafts.set(roomId, stored)
        return stored
      }
    }
  } catch {
    // Ignore storage errors (private mode / quota).
  }
  return ''
}

function writeDraft(roomId: string, text: string): void {
  if (!roomId) return
  if (text) memoryDrafts.set(roomId, text)
  else memoryDrafts.delete(roomId)
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      if (text) window.sessionStorage.setItem(DRAFT_STORAGE_PREFIX + roomId, text)
      else window.sessionStorage.removeItem(DRAFT_STORAGE_PREFIX + roomId)
    }
  } catch {
    // Ignore storage errors.
  }
}

/** Clear cached per-room drafts and recall history (used by tests to isolate runs). */
export function clearRoomComposerDrafts(): void {
  memoryDrafts.clear()
  lastSentByRoom.clear()
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const keys: string[] = []
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const key = window.sessionStorage.key(i)
        if (key?.startsWith(DRAFT_STORAGE_PREFIX)) keys.push(key)
      }
      for (const key of keys) window.sessionStorage.removeItem(key)
    }
  } catch {
    // Ignore storage errors.
  }
}

const HUMAN = 'me'
const isBotMember = (member: SuperagentRow): boolean =>
  member.role !== 'human' && member.id !== HUMAN && !member.id.startsWith('person-') && !member.sessionId?.startsWith('person-')

/** Detect an inline `@query` trigger at the cursor position (at start or after whitespace). */
function inlineMentionAt(text: string, caret: number): { start: number; query: string } | undefined {
  const before = text.slice(0, caret)
  const match = /(?:^|\s)@([^\s@]{0,40})$/.exec(before)
  if (!match) return undefined
  const atIndex = before.lastIndexOf('@')
  return atIndex >= 0 ? { start: atIndex, query: match[1] ?? '' } : undefined
}

const mentionToken = (sessionId: string): string => `@${sessionId}`

/** True when the body already contains this Session mention as its own token, not a longer id. */
function hasMentionToken(text: string, sessionId: string): boolean {
  const token = mentionToken(sessionId)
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

function removeMentionToken(text: string, sessionId: string): string {
  const token = mentionToken(sessionId)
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

function isCoarsePointer(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(pointer: coarse)').matches
}

export interface RoomComposerProps {
  mode: 'direct' | 'group'
  roomId: string
  /** Display name of the PM in direct mode. */
  targetName?: string
  /** Team metadata (used in group mode for closed/observer bars and owner badges). */
  team?: TeamSummary
  /** Group roster members (used in group mode for `@` mentions). */
  members?: SuperagentRow[]
  /** Disables composing in direct mode (e.g. disabled PM). */
  disabled?: boolean
  /** Optional action to switch to the PM's native DSH session (enables `/native` in direct mode). */
  onOpenNative?: () => void
  /** Optional action to reload the current room (enables `/refresh` in direct mode). */
  onRefresh?: () => void
  /** Optional quick-mention injection from empty-state chips in group mode. */
  pendingMention?: { sessionId: string; nonce: number }
  /** Mounted Session whose membership gates room routes. */
  sessionId?: string
  /** Reply into this existing topic (1:1 direct mode only). Omitted means the post starts a new topic. */
  topicId?: string
  /** Display name of the topic being replied to, for the reply-state hint. */
  topicTitleLabel?: string
  /** Allow an optional ≤80-character title row above a new-topic message (1:1 direct mode only). */
  allowTopicTitle?: boolean
  onConsumeMention?: () => void
  onPosted: (message: RoomMessageView) => void
  /** Avatar renderer passed by group-chat so this module avoids a circular import. */
  renderAvatar?: (member: SuperagentRow) => JSX.Element
}

export function RoomComposer({
  mode,
  roomId,
  targetName,
  team,
  members = [],
  disabled,
  onOpenNative,
  onRefresh,
  pendingMention,
  sessionId,
  topicId,
  topicTitleLabel,
  allowTopicTitle,
  onConsumeMention,
  onPosted,
  renderAvatar,
}: RoomComposerProps) {
  const { t, call, notify } = usePanel()
  const isComposing = useDshCompositionGuard()
  const isGroup = mode === 'group'

  const [text, setText] = useState(() => readDraft(roomId))
  const [topicTitle, setTopicTitle] = useState('')
  const [at, setAt] = useState<string[]>([])
  const [pickerMode, setPickerMode] = useState<'closed' | 'button' | 'inline'>('closed')
  const [filter, setFilter] = useState('')
  const [inlineRange, setInlineRange] = useState<{ start: number; end: number }>()
  const [activeIndex, setActiveIndex] = useState(0)
  const [slashOpen, setSlashOpen] = useState(false)
  const [slashQuery, setSlashQuery] = useState('')
  const [slashRange, setSlashRange] = useState<{ start: number; end: number }>()
  const [slashActiveIndex, setSlashActiveIndex] = useState(0)
  const messageId = useRef<string>()
  const field = useRef<HTMLTextAreaElement>(null)
  const prevRoomId = useRef(roomId)

  const closeSlash = useCallback(() => {
    setSlashOpen(false)
    setSlashQuery('')
    setSlashRange(undefined)
    setSlashActiveIndex(0)
  }, [])

  // Restore draft when switching rooms; keep unsent text across PM/group switches.
  useEffect(() => {
    if (prevRoomId.current === roomId) return
    prevRoomId.current = roomId
    messageId.current = undefined
    setText(readDraft(roomId))
    setAt([])
    setPickerMode('closed')
    setFilter('')
    setInlineRange(undefined)
    closeSlash()
    setTopicTitle('')
    if (!isCoarsePointer()) field.current?.focus()
  }, [roomId, closeSlash])

  // Entering or leaving a topic always starts from a clean optional-title row.
  useEffect(() => { setTopicTitle('') }, [topicId])

  const updateText = useCallback((next: string) => {
    setText(next)
    writeDraft(roomId, next)
  }, [roomId])

  const nameOf = (sessionId: string) => members.find(member => member.sessionId === sessionId)?.name ?? sessionId

  const run = useAction(async () => {
    const trimmed = text.trim()
    // Keep the message id across failed attempts so a retry is idempotent upstream.
    messageId.current ??= globalThis.crypto?.randomUUID?.() ?? `room-message-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const posted = await (call as unknown as RoomPost)('POST rooms/:roomId/posts', {
      roomId,
      ...sessionId ? { query: { sessionId } } : {},
      body: { text: trimmed, messageId: messageId.current,
        ...!isGroup && topicId ? { topicId } : {},
        ...!isGroup && !topicId && allowTopicTitle && topicTitle.trim()
          ? { topicTitle: topicTitle.trim().slice(0, 80) } : {} },
    })
    lastSentByRoom.set(roomId, trimmed)
    onPosted(posted)
    messageId.current = undefined
  })

  // Quick-mention chips insert the room identity token into the body.
  useEffect(() => {
    if (!isGroup || !pendingMention) return
    const sessionId = pendingMention.sessionId
    setAt(previous => previous.includes(sessionId) ? previous : [...previous, sessionId])
    setText(previous => {
      const next = hasMentionToken(previous, sessionId)
        ? previous
        : `${previous}${previous && !/\s$/.test(previous) ? ' ' : ''}${mentionToken(sessionId)} `
      writeDraft(roomId, next)
      return next
    })
    onConsumeMention?.()
    field.current?.focus()
  }, [isGroup, pendingMention, onConsumeMention, roomId])

  useEffect(() => {
    const el = field.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 40), 180)}px`
  }, [text])

  const candidates = useMemo(() => {
    if (!isGroup) return []
    const needle = filter.toLowerCase()
    return members.filter(member =>
      isBotMember(member)
      && !!member.sessionId
      && !at.includes(member.sessionId)
      && !member.disabled
      && (!needle || member.name.toLowerCase().includes(needle) || member.sessionId.toLowerCase().includes(needle)),
    )
  }, [isGroup, members, at, filter])

  useEffect(() => { setActiveIndex(0) }, [filter, pickerMode, candidates.length])

  const availableSlashCommands = useMemo(() => {
    if (isGroup || disabled) return []
    return DIRECT_SLASH_COMMANDS.filter(cmd => {
      if (cmd.id === 'native' && !onOpenNative) return false
      if (cmd.id === 'refresh' && !onRefresh) return false
      return true
    })
  }, [isGroup, disabled, onOpenNative, onRefresh])

  const filteredSlashCommands = useMemo(
    () => slashOpen ? filterSlashCommands(availableSlashCommands, slashQuery, t) : [],
    [slashOpen, availableSlashCommands, slashQuery, t],
  )

  useEffect(() => { setSlashActiveIndex(0) }, [slashOpen, slashQuery, filteredSlashCommands.length])

  const executeSlashCommand = useCallback((cmd: DirectSlashCommand) => {
    const range = slashRange ?? { start: 0, end: text.length }
    if (cmd.kind === 'template' && cmd.templateKey) {
      const inserted = t(cmd.templateKey)
      const after = text.slice(range.end)
      const next = `${text.slice(0, range.start)}${inserted}${after}`
      updateText(next)
      closeSlash()
      const nextCaret = range.start + inserted.length
      requestAnimationFrame(() => {
        field.current?.focus()
        field.current?.setSelectionRange(nextCaret, nextCaret)
      })
      return
    }
    if (cmd.id === 'clear') {
      updateText('')
      closeSlash()
      requestAnimationFrame(() => { field.current?.focus() })
      return
    }
    const after = text.slice(range.end).replace(/^\s+/, '')
    updateText(`${text.slice(0, range.start)}${after}`)
    closeSlash()
    if (cmd.id === 'native') onOpenNative?.()
    else if (cmd.id === 'refresh') onRefresh?.()
  }, [slashRange, text, t, updateText, closeSlash, onOpenNative, onRefresh])

  const pickMember = useCallback((member: SuperagentRow) => {
    const sessionId = member.sessionId
    if (!sessionId) return
    const start = pickerMode === 'inline' && inlineRange ? inlineRange.start : field.current?.selectionStart ?? text.length
    const end = pickerMode === 'inline' && inlineRange ? inlineRange.end : field.current?.selectionEnd ?? start
    const before = text.slice(0, start)
    const after = text.slice(end)
    const token = mentionToken(sessionId)
    const next = `${before}${before && !/\s$/.test(before) ? ' ' : ''}${token}${after ? (after.startsWith(' ') ? '' : ' ') : ' '}${after}`
    updateText(next)
    setAt(previous => previous.includes(sessionId) ? previous : [...previous, sessionId])
    setFilter('')
    setInlineRange(undefined)
    setPickerMode('closed')
    requestAnimationFrame(() => {
      field.current?.focus()
      field.current?.setSelectionRange(before.length + token.length + 1, before.length + token.length + 1)
    })
  }, [pickerMode, inlineRange, text, updateText])

  const submit = () => {
    if (!text.trim()) { notify(t('chatMessageRequired')); return }
    void run.run().then(done => {
      if (!done) return
      updateText('')
      setTopicTitle('')
      setAt([])
      setFilter('')
      setInlineRange(undefined)
      setPickerMode('closed')
    })
  }

  const onTextChange = (value: string, caret: number) => {
    updateText(value)
    if (!isGroup) {
      if (disabled) {
        closeSlash()
        return
      }
      const slash = inlineSlashAt(value, caret)
      if (slash) {
        setSlashOpen(true)
        setSlashQuery(slash.query)
        setSlashRange({ start: slash.start, end: slash.end })
      } else if (slashOpen) {
        closeSlash()
      }
      return
    }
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
    if (isComposing(event)) return
    if (!isGroup && slashOpen) {
      if (filteredSlashCommands.length > 0) {
        if (event.key === 'ArrowDown') { event.preventDefault(); setSlashActiveIndex(index => (index + 1) % filteredSlashCommands.length); return }
        if (event.key === 'ArrowUp') { event.preventDefault(); setSlashActiveIndex(index => (index - 1 + filteredSlashCommands.length) % filteredSlashCommands.length); return }
        if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); executeSlashCommand(filteredSlashCommands[slashActiveIndex]!); return }
      }
      if (event.key === 'Escape') { event.preventDefault(); closeSlash(); return }
    }
    if (isGroup && pickerMode !== 'closed' && candidates.length > 0) {
      if (event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex(index => (index + 1) % candidates.length); return }
      if (event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex(index => (index - 1 + candidates.length) % candidates.length); return }
      if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); pickMember(candidates[activeIndex]!); return }
      if (event.key === 'Escape') { event.preventDefault(); setPickerMode('closed'); setFilter(''); return }
    } else if (isGroup && pickerMode !== 'closed' && event.key === 'Escape') {
      event.preventDefault(); setPickerMode('closed'); setFilter(''); return
    }
    if (event.key === 'ArrowUp' && !text && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
      const last = lastSentByRoom.get(roomId)
      if (last) {
        event.preventDefault()
        updateText(last)
        return
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      submit()
    }
  }

  if (isGroup && team?.closed) {
    return <div className="dt-gc-composer-wrap"><div className="dt-gc-closed-bar">{t('groupClosedNotice')}</div></div>
  }
  if (isGroup && team?.observerOnly) {
    return <div className="dt-gc-composer-wrap"><div className="dt-gc-closed-bar">{t('groupObserverNotice')}</div></div>
  }
  if (!isGroup && disabled) {
    return <div className="dt-gc-composer-wrap"><div className="dt-gc-closed-bar">{t('directDisabledNotice')}</div></div>
  }

  const canSend = !run.busy && !!text.trim()
  const placeholder = isGroup ? t('chatPlaceholder') : t('directPlaceholder', { name: targetName ?? '' })
  const hint = isGroup ? t('groupComposerHint') : t('directComposerHint')

  return <div className="dt-gc-composer-wrap">
    <div className="dt-gc-composer" data-room-composer={mode} data-direct-composer={!isGroup ? 'true' : undefined}>
      {!isGroup && slashOpen && <DshMenuSurface compact className="dt-gc-picker dt-slash-menu" role="listbox" aria-label={t('slashMenuLabel')}>
        {filteredSlashCommands.length ? filteredSlashCommands.map((cmd, index) => <button key={cmd.id} type="button" role="option"
          aria-selected={index === slashActiveIndex} className="dt-gc-picker-row dt-slash-row"
          onMouseEnter={() => setSlashActiveIndex(index)}
          onMouseDown={event => event.preventDefault()}
          onClick={() => executeSlashCommand(cmd)}>
          <span className="dt-slash-cmd">{cmd.command}</span>
          <span className="dt-slash-copy">
            <span className="dt-slash-label">{t(cmd.labelKey)}</span>
            <span className="dt-slash-desc">{t(cmd.descKey)}</span>
          </span>
          <span className="dt-slash-badge" data-kind={cmd.kind}>
            {cmd.kind === 'action' ? t('slashKindAction') : t('slashKindTemplate')}
          </span>
        </button>) : <p className="dt-slash-empty">{t('slashNoMatch')}</p>}
      </DshMenuSurface>}
      {isGroup && pickerMode !== 'closed' && <DshMenuSurface compact className="dt-gc-picker" role="listbox" aria-label={t('chatMention')}>
        {pickerMode === 'button' && <input className="dt-gc-picker-filter" autoFocus value={filter} placeholder={t('chatMentionFilter')}
          aria-label={t('chatMentionFilter')} onChange={event => setFilter(event.target.value)}
          onKeyDown={event => {
            if (isComposing(event)) return
            if (event.key === 'Escape') { event.preventDefault(); setPickerMode('closed'); field.current?.focus() }
            else if (event.key === 'Enter' && candidates[activeIndex]) { event.preventDefault(); pickMember(candidates[activeIndex]!) }
          }} />}
        {candidates.length ? candidates.map((member, index) => <button key={member.id} type="button" role="option"
          aria-selected={index === activeIndex} className="dt-gc-picker-row"
          onMouseEnter={() => setActiveIndex(index)} onClick={() => pickMember(member)}>
          {renderAvatar?.(member)}
          <span>{member.name}</span>
          {team?.leadId === member.id && <DshTag tone="quiet">{t('rosterOwner')}</DshTag>}
        </button>) : <p className="dt-hint" style={{ padding: '4px 8px' }}>{t('chatNoCandidates')}</p>}
      </DshMenuSurface>}
      {isGroup && at.length > 0 && <div className="dt-gc-compose-top">
        {at.map(sessionId => <DshMentionChip key={sessionId} label={nameOf(sessionId)} title={sessionId} onRemove={() => {
          setAt(previous => previous.filter(item => item !== sessionId))
          updateText(removeMentionToken(text, sessionId))
        }} />)}
      </div>}
      {!isGroup && allowTopicTitle && !topicId && <div className="dt-gc-topic-title-row">
        <input className="dt-gc-topic-title" value={topicTitle} maxLength={80}
          aria-label={t('topicTitleLabel')} placeholder={t('topicTitlePlaceholder')}
          spellCheck={false} onChange={event => setTopicTitle(event.target.value)} />
        <span className="dt-gc-topic-title-count" aria-hidden="true">{topicTitle.length}/80</span>
      </div>}
      {!isGroup && topicId && <div className="dt-gc-reply-topic" data-reply-topic={topicId}>
        {t('topicReplyHint', { title: topicTitleLabel || t('topicUntitled') })}
      </div>}
      <textarea ref={field} className="dt-gc-textarea" rows={1} maxLength={4000} value={text} spellCheck={false}
        aria-label={t('chatMessage')} placeholder={placeholder}
        onChange={event => onTextChange(event.target.value, event.target.selectionStart ?? event.target.value.length)}
        onKeyDown={onKeyDown} />
      <div className="dt-gc-composer-bar">
        <div className="dt-gc-composer-tools">
          {isGroup && <button type="button" className="dt-gc-tool-btn" aria-expanded={pickerMode !== 'closed'}
            onClick={() => { setPickerMode(current => current === 'button' ? 'closed' : 'button'); setFilter(''); setInlineRange(undefined) }}>
            <span>@</span><span>{t('groupMentionAction')}</span>
          </button>}
          <span className="dt-gc-composer-hint">{hint}</span>
        </div>
        <button type="button" className="dt-gc-send" data-active={canSend ? 'true' : undefined}
          aria-label={t('chatSend')} title={t('chatSend')} disabled={!canSend} onClick={submit}>
          <DshIcon name="send" size={16} />
        </button>
      </div>
    </div>
  </div>
}
