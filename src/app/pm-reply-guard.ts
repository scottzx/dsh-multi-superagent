/**
 * Single-shot reply-omission guard for resident PM sessions woken by a room message (including 1:1 direct rooms).
 *
 * Room participants only see messages posted via `room_post`; text printed only in a PM's native DSH Session is invisible
 * in the room. When a PM is woken for a room and completes its turn normally without a successful `room_post` to that
 * room, this guard queues exactly one idempotent follow-up reminder. It never loops and never fires on non-room turns,
 * aborted/error turns, or turns already being corrected by missing-tool recovery.
 */

export interface KnownRoomRef {
  readonly roomId: string
  readonly kind: 'group' | 'direct'
}

export type PmReplyGuardEffect = {
  readonly kind: 'prompt'
  readonly roomId: string
  /** Topic the missed wake belonged to; the reminder must reply into it with this `topicId`. */
  readonly topicId?: string
  readonly requestId: string
  readonly text: string
}

/** Idempotent request id for one missed room reply reminder. */
export const pmReplyGuardRequestId = (sessionId: string, roomId: string, seq: number): string =>
  `pm-reply-guard:${sessionId}:${roomId}:${seq}`

/** A room wake names the topic it arrived in as `` `topic:<id>` ``; a message with no marker starts its own topic. */
export const WAKE_TOPIC_RE = /`topic:([^`\s]+)`/

/** Extract the wake's topic id when it names exactly one; a merged multi-topic wake stays ambiguous. */
export function wakeTopicId(text: string): string | undefined {
  const ids = new Set<string>()
  for (const match of text.matchAll(/`topic:([^`\s]+)`/g)) {
    const topicId = match[1]?.trim()
    if (topicId) ids.add(topicId)
  }
  return ids.size === 1 ? [...ids][0] : undefined
}

/** Concise one-time follow-up text instructing the PM to post its reply into the waiting room topic. */
export function pmReplyGuardText(roomId: string, roomKind?: 'group' | 'direct', topicId?: string): string {
  const label = roomKind === 'direct' ? `1:1 direct room "${roomId}"` : `room "${roomId}"`
  const target = topicId ? `roomId "${roomId}" and topicId "${topicId}"` : `roomId "${roomId}"`
  return `Reminder (one-time): your previous turn ended without posting a reply in ${label} via room_post. Text written only in your native session is not visible in the room. Call room_post with ${target} now to send a concise reply (or, if you dispatched asynchronous work, confirm the dispatched jobId(s) and next step), then end the turn. Do not re-run completed work or poll status.`
}

const SYNTHETIC_SKIP_KINDS = new Set([
  'time-context',
  'agent-instructions',
  'working-directory',
  'runtime-context',
  'skill-catalog',
  'tdai-memory',
  'compaction',
])

const ROOM_SOURCE_KINDS = new Set([
  'room',
  'room-wake',
  'room_wake',
  'room_message',
  'room-message',
  'a2a-room',
  '1agents-room',
])

const ROOM_FROM_PREFIX = 'room:'
/** Real 1ACP room-wake header on the first line: `[群聊 <roomId> · <标题> · 合并 N 条]`. */
const ROOM_CN_HEADER_RE = /^\[群聊\s+([^\s·\]]+)(?:\s|·|\])/
const ROOM_WAKE_HEADER_RE = /^(?:\[[^\]]*\broom[^\]]*\]|【[^】]*房间[^】]*】|room\s+(?:wake|message|mention)\b)/im
const ROOM_ID_FIELD_RE = /(?:^|[\s(\[{,;])room(?:Id|_id)\s*[:=]\s*["']?([A-Za-z0-9._:-]+)["']?/i
const ROOM_PATH_RE = /\/rooms\/([A-Za-z0-9._:-]+)/i

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** DSH v4 session events carry `tool/call.arguments` as a JSON string; accept both string and parsed object forms. */
function parseArgsRecord(value: unknown): Record<string, unknown> | undefined {
  const direct = asRecord(value)
  if (direct) return direct
  if (typeof value !== 'string') return undefined
  try { return asRecord(JSON.parse(value)) } catch { return undefined }
}

const ordinal = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function messageText(data: Record<string, unknown> | undefined): string {
  const content = data?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const item = asRecord(block)
    if (item?.type === 'text' && typeof item.text === 'string') {
      const trimmed = item.text.trim()
      if (trimmed) parts.push(trimmed)
    }
  }
  return parts.join('\n').trim()
}

function roomIdFromWake(
  data: Record<string, unknown> | undefined,
  knownRooms: readonly KnownRoomRef[],
): { roomId: string; kind?: 'group' | 'direct' } | undefined {
  const source = asRecord(data?.source)
  const sourceKind = nonEmptyString(source?.kind)?.toLowerCase()
  if (sourceKind && SYNTHETIC_SKIP_KINDS.has(sourceKind)) return undefined
  if (sourceKind === 'dsh-superagent') return undefined
  if (source?.form === 'instructions' || source?.form === 'context') return undefined

  const knownById = new Map(knownRooms.map(room => [room.roomId, room]))
  const withKind = (roomId: string): { roomId: string; kind?: 'group' | 'direct' } => {
    const known = knownById.get(roomId)
    return known ? { roomId, kind: known.kind } : { roomId }
  }

  // 1. Primary 1ACP room-wake contract: `source.fromSessionId = "room:<roomId>"` (even when `source.form === "notice"`).
  const fromSessionId = nonEmptyString(source?.fromSessionId) ?? nonEmptyString(source?.from_session_id)
  if (fromSessionId?.startsWith(ROOM_FROM_PREFIX)) {
    const roomId = fromSessionId.slice(ROOM_FROM_PREFIX.length).trim()
    if (roomId) return withKind(roomId)
  }

  // 2. Structured room metadata on source.
  const sourceRoomId = nonEmptyString(source?.roomId)
    ?? nonEmptyString(source?.room_id)
    ?? nonEmptyString(asRecord(source?.room)?.roomId)
    ?? nonEmptyString(asRecord(source?.room)?.id)
    ?? (typeof source?.room === 'string' ? nonEmptyString(source.room) : undefined)
  if (sourceRoomId) return withKind(sourceRoomId)

  const text = messageText(data)
  if (!text) return undefined

  // 3. For notices (A2A completion, cross-session message, etc.), accept only the real 1ACP `[群聊 <roomId> ...]` header.
  const cnHeaderRoomId = ROOM_CN_HEADER_RE.exec(text)?.[1]
  if (source?.form === 'notice') {
    return cnHeaderRoomId ? withKind(cnHeaderRoomId) : undefined
  }

  // 4. Explicit room-wake source kind: extract from header, explicit field, path, or known room id inside text.
  if (sourceKind && ROOM_SOURCE_KINDS.has(sourceKind)) {
    const explicit = cnHeaderRoomId ?? ROOM_ID_FIELD_RE.exec(text)?.[1] ?? ROOM_PATH_RE.exec(text)?.[1]
    if (explicit) return withKind(explicit)
    for (const room of knownRooms) {
      if (text.includes(room.roomId)) return { roomId: room.roomId, kind: room.kind }
    }
    return undefined
  }

  // 5. Text-only fallback requires an unambiguous room-wake header or `roomId:`/`room_id:` field so casual chat never triggers.
  if (cnHeaderRoomId) return withKind(cnHeaderRoomId)
  const explicit = ROOM_ID_FIELD_RE.exec(text)?.[1]
  if (explicit && (knownById.has(explicit) || ROOM_WAKE_HEADER_RE.test(text))) {
    return withKind(explicit)
  }
  if (ROOM_WAKE_HEADER_RE.test(text)) {
    const pathId = ROOM_PATH_RE.exec(text)?.[1]
    if (pathId) return withKind(pathId)
    for (const room of knownRooms) {
      if (text.includes(room.roomId)) return { roomId: room.roomId, kind: room.kind }
    }
  }
  return undefined
}

function wakeKeyOf(data: Record<string, unknown> | undefined, roomId: string, seq: number): string {
  const messageId = nonEmptyString(data?.id)
  return messageId ? `${roomId}\0msg:${messageId}` : `${roomId}\0seq:${seq}`
}

interface ReplyTurnState {
  wakeRoomId?: string
  wakeRoomKind?: 'group' | 'direct'
  wakeTopicId?: string
  wakeKey?: string
  wakeSeq?: number
  pendingRoomPosts: Map<string, string>
  postedRooms: Set<string>
}

interface SessionReplyState {
  turn?: ReplyTurnState
  /** Wake keys already reminded once so a second reminder can never fire for the same wake. */
  reminded: Set<string>
  /** Message IDs of our own queued reminders so the reminder turn itself is never treated as a fresh wake. */
  reminderIds: Set<string>
}

function createTurnState(): ReplyTurnState {
  return { pendingRoomPosts: new Map(), postedRooms: new Set() }
}

/**
 * Tracks per-turn room wake context and successful `room_post` deliveries for resident PM sessions.
 * Fires at most one reminder per wake when a turn completes normally without posting to the wake's room.
 */
export class PmReplyGuard {
  private readonly sessions = new Map<string, SessionReplyState>()

  constructor(private readonly messageIdFor: (requestId: string) => string) {}

  clear(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  dispose(): void {
    this.sessions.clear()
  }

  observe(input: {
    sessionId: string
    closing: boolean
    knownRooms?: readonly KnownRoomRef[]
    suppressSend?: boolean
    event: { readonly type: string; readonly seq: number; readonly data: unknown }
  }): PmReplyGuardEffect | undefined {
    const { sessionId, event } = input
    const data = asRecord(event.data)
    if (event.type === 'turn/start') {
      const state = this.ensureSession(sessionId)
      state.turn = createTurnState()
      return undefined
    }
    if (event.type === 'user/message') {
      const state = this.ensureSession(sessionId)
      const id = nonEmptyString(data?.id)
      if (id && state.reminderIds.has(id)) {
        // Ignore our own single-shot reminder so it never re-arms the guard.
        return undefined
      }
      const detected = roomIdFromWake(data, input.knownRooms ?? [])
      if (!detected) return undefined
      const turn = state.turn ?? (state.turn = createTurnState())
      turn.wakeRoomId = detected.roomId
      turn.wakeRoomKind = detected.kind
      // Always overwrite: a later wake in the same turn without a marker must not inherit an earlier topicId.
      turn.wakeTopicId = wakeTopicId(messageText(data))
      turn.wakeSeq = ordinal(event.seq) ? event.seq : 0
      turn.wakeKey = wakeKeyOf(data, detected.roomId, turn.wakeSeq)
      return undefined
    }
    if (event.type === 'tool/call') {
      const state = this.sessions.get(sessionId)
      if (!state?.turn) return undefined
      const name = nonEmptyString(data?.name)
      if (name !== 'room_post') return undefined
      const callId = nonEmptyString(data?.callId) ?? nonEmptyString(data?.toolCallId)
      const args = parseArgsRecord(data?.arguments)
      const targetRoomId = nonEmptyString(args?.roomId) ?? nonEmptyString(args?.room_id)
      if (callId && targetRoomId) state.turn.pendingRoomPosts.set(callId, targetRoomId)
      return undefined
    }
    if (event.type === 'tool/result') {
      const state = this.sessions.get(sessionId)
      if (!state?.turn) return undefined
      const message = asRecord(data?.message)
      const msgSource = asRecord(message?.source)
      const callId = nonEmptyString(message?.toolCallId)
        ?? nonEmptyString(msgSource?.callId)
        ?? nonEmptyString(message?.callId)
        ?? nonEmptyString(data?.callId)
      if (!callId) return undefined
      const targetRoomId = state.turn.pendingRoomPosts.get(callId)
      state.turn.pendingRoomPosts.delete(callId)
      if (!targetRoomId || message?.isError === true) return undefined
      state.turn.postedRooms.add(targetRoomId)
      return undefined
    }
    if (event.type !== 'turn/end') return undefined
    const state = this.sessions.get(sessionId)
    const turn = state?.turn
    if (state) state.turn = undefined
    if (!state || !turn?.wakeRoomId || !turn.wakeKey) return undefined
    if (input.closing || input.suppressSend) return undefined
    const reasonKind = nonEmptyString(asRecord(data?.reason)?.kind)
    // Only a normal turn completion qualifies as a missed reply; error, blocked, interrupted, max-tokens, and forked do not.
    if (reasonKind !== undefined && reasonKind !== 'completed') return undefined
    if (turn.postedRooms.has(turn.wakeRoomId)) return undefined
    if (state.reminded.has(turn.wakeKey)) return undefined
    state.reminded.add(turn.wakeKey)
    const seq = ordinal(event.seq) ? event.seq : (turn.wakeSeq ?? 0)
    const requestId = pmReplyGuardRequestId(sessionId, turn.wakeRoomId, seq)
    state.reminderIds.add(this.messageIdFor(requestId))
    return {
      kind: 'prompt',
      roomId: turn.wakeRoomId,
      ...turn.wakeTopicId ? { topicId: turn.wakeTopicId } : {},
      requestId,
      text: pmReplyGuardText(turn.wakeRoomId, turn.wakeRoomKind, turn.wakeTopicId),
    }
  }

  private ensureSession(sessionId: string): SessionReplyState {
    const existing = this.sessions.get(sessionId)
    if (existing) return existing
    const created: SessionReplyState = { reminded: new Set(), reminderIds: new Set() }
    this.sessions.set(sessionId, created)
    return created
  }
}
