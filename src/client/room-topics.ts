/**
 * Pure flat-topic model for durable rooms: topic identity, display titles, grouping, and local unread watermarks.
 *
 * A topic is one level deep: every message without a `topicId` starts its own topic whose id is its `messageId`.
 * There is no legacy archive tier and no upgrade branch — both old and new messages follow the same rule.
 */
import type { RoomMessageView, RoomTopicMeta } from '../app/api.ts'

/** Length cap for a title derived from the first message's first plain-text line. */
export const TOPIC_TITLE_MAX_CHARS = 36
/** Optional name a new topic may carry; mirrors the server-side POST cap. */
export const TOPIC_TITLE_LIMIT = 80

/** The single topic-id rule: an explicit `topicId`, otherwise the message's own id (a one-message 1st floor). */
export function effectiveTopicId(message: Pick<RoomMessageView, 'messageId' | 'topicId'>): string {
  return message.topicId ?? message.messageId
}

/** Convert one markdown line into plain display text: drop code fences, emphasis, links, headings, and quotes. */
export function plainTopicLine(text: string): string {
  return text
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/\s+/g, ' ')
    .trim()
}

/** First non-empty line of the message body, as plain text, capped to `TOPIC_TITLE_MAX_CHARS` (ellipsis included). */
export function firstLineTitle(text: string): string {
  const line = text.split(/\r?\n/).find(candidate => candidate.trim().length > 0) ?? ''
  const plain = plainTopicLine(line)
  if (plain.length <= TOPIC_TITLE_MAX_CHARS) return plain
  return `${plain.slice(0, TOPIC_TITLE_MAX_CHARS - 1).trimEnd()}…`
}

/** A message-shaped value, or a grouped topic carrying its messages (whose first entry is the 1st floor). */
export type TopicTitleInput = Pick<RoomMessageView, 'text' | 'topicTitle'> | { messages?: readonly RoomMessageView[] }

function firstMessageOf(input: TopicTitleInput | undefined): Pick<RoomMessageView, 'text' | 'topicTitle'> | undefined {
  if (!input) return undefined
  const messages = (input as { messages?: readonly RoomMessageView[] }).messages
  if (Array.isArray(messages)) return messages[0]
  return input as Pick<RoomMessageView, 'text' | 'topicTitle'>
}

/**
 * Display title precedence: SQLite manual title → first-floor `topicTitle` → first-floor body's first plain line
 * (at most 36 characters). Returns an empty string when the topic carries no usable text.
 */
export function resolveTopicTitle(
  input: TopicTitleInput | undefined,
  meta?: Pick<RoomTopicMeta, 'title'> | null,
): string {
  const manual = meta?.title?.trim()
  if (manual) return manual
  const first = firstMessageOf(input)
  const declared = first?.topicTitle?.trim()
  if (declared) return declared
  return first ? firstLineTitle(first.text) : ''
}

/** One topic card in the 1:1 lobby: messages flat in floor order, latest reply wins the ordering. */
export interface RoomTopic {
  topicId: string
  title: string
  titleSource: 'manual' | 'auto'
  messages: RoomMessageView[]
  messageCount: number
  latestSeq: number
  latestAt: string
  firstSeq: number
  /** Whether the 1st floor was authored by an agent/PM rather than the person. */
  createdByAgent: boolean
  /** Highest sequence among the topic's non-person messages; 0 when the person opened it alone. */
  latestAgentSeq: number
  firstMessage: RoomMessageView
  latestMessage: RoomMessageView
}

/** Compare room messages by room-local `seq` first, then creation time and id for incomplete records. */
function bySeq(left: RoomMessageView, right: RoomMessageView): number {
  const leftSeq = typeof left.seq === 'number' && Number.isFinite(left.seq) ? left.seq : Number.POSITIVE_INFINITY
  const rightSeq = typeof right.seq === 'number' && Number.isFinite(right.seq) ? right.seq : Number.POSITIVE_INFINITY
  if (leftSeq !== rightSeq) return leftSeq - rightSeq
  return left.createdAt.localeCompare(right.createdAt) || left.messageId.localeCompare(right.messageId)
}

const isAgentMessage = (message: RoomMessageView): boolean => message.sender?.kind !== 'person'

/**
 * Group room messages into flat topics, oldest activity first so the newest topic sits at the bottom.
 * The topic's 1st floor is its lowest sequence and its floors stay ascending;
 * manual naming metadata (keyed by effective topic id) wins over the 1st floor's own `topicTitle`.
 */
export function buildRoomTopics(
  messages: readonly RoomMessageView[],
  topics: Record<string, RoomTopicMeta> = {},
): RoomTopic[] {
  const grouped = new Map<string, RoomMessageView[]>()
  for (const message of [...messages].sort(bySeq)) {
    const topicId = effectiveTopicId(message)
    const bucket = grouped.get(topicId)
    if (bucket) bucket.push(message)
    else grouped.set(topicId, [message])
  }
  const result: RoomTopic[] = []
  for (const [topicId, list] of grouped) {
    const firstMessage = list[0]!
    const latestMessage = list[list.length - 1]!
    const meta = topics[topicId]
    const manual = !!meta?.title?.trim()
    result.push({
      topicId,
      title: resolveTopicTitle(firstMessage, meta),
      titleSource: manual ? 'manual' : 'auto',
      messages: list,
      messageCount: list.length,
      latestSeq: latestMessage.seq,
      latestAt: latestMessage.createdAt,
      firstSeq: firstMessage.seq,
      createdByAgent: isAgentMessage(firstMessage),
      latestAgentSeq: list.reduce((highest, message) => isAgentMessage(message) ? Math.max(highest, message.seq) : highest, 0),
      firstMessage,
      latestMessage,
    })
  }
  return result.sort((left, right) => left.latestSeq - right.latestSeq || left.topicId.localeCompare(right.topicId))
}

/* ----------------------------------------------------------------------------------------------------------------
 * Local topic unread watermarks. Stored per browser in localStorage as roomId -> { baseline, topics }.
 * `baseline` applies to topics without an explicit entry; `topics` stores explicit per-topic watermarks.
 * Legacy flat roomId -> topicId -> seq records are read with baseline 0.
 * -------------------------------------------------------------------------------------------------------------- */

export const TOPIC_UNREAD_STORAGE_KEY = 'dsh-superagent.topic-read-seq.v1'

interface TopicUnreadRoom {
  baseline: number
  topics: Record<string, number>
}

type TopicWatermarks = Record<string, TopicUnreadRoom>

let cache: TopicWatermarks | undefined

function emptyRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

function storage(): {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
} | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isWatermark(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function cloneTopics(topics: Record<string, number>): Record<string, number> {
  const next = emptyRecord<number>()
  for (const [topicId, seq] of Object.entries(topics)) next[topicId] = seq
  return next
}

function withRoom(watermarks: TopicWatermarks, roomId: string, room: TopicUnreadRoom): TopicWatermarks {
  const next = emptyRecord<TopicUnreadRoom>()
  for (const [key, value] of Object.entries(watermarks)) next[key] = value
  next[roomId] = room
  return next
}

function ownSeq(topics: Record<string, number>, topicId: string): number | undefined {
  return Object.prototype.hasOwnProperty.call(topics, topicId) ? topics[topicId] : undefined
}

function emitTopicUnread(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(TOPIC_UNREAD_EVENT))
  }
}

/** Notify topic-lobby listeners that local read/unread state changed. */
export const TOPIC_UNREAD_EVENT = 'dsh-superagent:topic-unread'

/** Subscribe to local topic read/unread watermark changes. */
export function subscribeTopicUnread(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key !== TOPIC_UNREAD_STORAGE_KEY && event.key !== null) return
    cache = undefined
    listener()
  }
  window.addEventListener(TOPIC_UNREAD_EVENT, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(TOPIC_UNREAD_EVENT, listener)
    window.removeEventListener('storage', onStorage)
  }
}

function loadWatermarks(fresh = false): TopicWatermarks {
  if (cache && !fresh) return cache
  const next = emptyRecord<TopicUnreadRoom>()
  try {
    const raw = storage()?.getItem(TOPIC_UNREAD_STORAGE_KEY)
    if (!raw) return (cache = next)
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed)) return (cache = next)
    for (const [roomId, value] of Object.entries(parsed)) {
      if (!isRecord(value)) continue
      const topics = emptyRecord<number>()
      const storedTopics = Object.prototype.hasOwnProperty.call(value, 'topics') ? value.topics : undefined
      if (isRecord(storedTopics)) {
        for (const [topicId, seq] of Object.entries(storedTopics)) {
          if (isWatermark(seq)) topics[topicId] = seq
        }
        next[roomId] = {
          baseline: isWatermark(value.baseline) ? value.baseline : 0,
          topics,
        }
        continue
      }
      // Legacy flat table: topicId -> seq with no room baseline.
      for (const [topicId, seq] of Object.entries(value)) {
        if (isWatermark(seq)) topics[topicId] = seq
      }
      next[roomId] = { baseline: 0, topics }
    }
  } catch {
    // Ignore malformed storage.
  }
  return (cache = next)
}

function saveWatermarks(watermarks: TopicWatermarks): void {
  cache = watermarks
  try {
    storage()?.setItem(TOPIC_UNREAD_STORAGE_KEY, JSON.stringify(watermarks))
  } catch {
    // A local read watermark is a UI convenience; a full or private storage cache must not break the room.
  }
  emitTopicUnread()
}

/** The effective local read watermark for one topic: explicit `topics[id]`, else the room baseline, else 0. */
export function getTopicReadWatermark(roomId: string, topicId: string): number {
  if (!roomId || !topicId) return 0
  const room = loadWatermarks()[roomId]
  if (!room) return 0
  const explicit = ownSeq(room.topics, topicId)
  return explicit !== undefined ? explicit : room.baseline
}

/**
 * Seed a room's topic baseline once so first load or an upgrade does not falsely light up historical
 * messages. An empty room id or an existing room record is a no-op.
 */
export function seedTopicBaselines(roomId: string, roomReadSeq?: number): void {
  if (!roomId) return
  const watermarks = loadWatermarks(true)
  if (Object.prototype.hasOwnProperty.call(watermarks, roomId)) return
  const baseline = typeof roomReadSeq === 'number' && Number.isFinite(roomReadSeq) && roomReadSeq > 0 ? roomReadSeq : 0
  saveWatermarks(withRoom(watermarks, roomId, { baseline, topics: emptyRecord<number>() }))
}

/**
 * Count the agent floors past a topic's effective read watermark. A topic whose latest agent floor
 * moved past the watermark always reports at least one unread floor.
 */
export function topicUnreadCount(
  roomId: string,
  topic: Pick<RoomTopic, 'topicId' | 'messages' | 'latestAgentSeq'>,
): number {
  if (!roomId || !topic.topicId || !Number.isFinite(topic.latestAgentSeq)) return 0
  const watermark = getTopicReadWatermark(roomId, topic.topicId)
  if (topic.latestAgentSeq <= watermark) return 0
  let count = 0
  for (const message of topic.messages) {
    if (message.sender?.kind === 'person') continue
    const seq = message.seq
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > watermark) count += 1
  }
  return Math.max(1, count)
}

/** Whether the topic's latest agent floor has moved past its effective local read watermark. */
export function isTopicUnread(roomId: string, topicId: string, latestAgentSeq: number): boolean {
  if (!roomId || !topicId || !Number.isFinite(latestAgentSeq) || latestAgentSeq <= 0) return false
  return latestAgentSeq > getTopicReadWatermark(roomId, topicId)
}

/**
 * Advance a topic's local read watermark monotonically. A positive sequence beyond the effective
 * watermark (or beyond an existing explicit entry) is stored explicitly; other values are ignored.
 */
export function markTopicRead(roomId: string, topicId: string, seq: number): void {
  if (!roomId || !topicId || !Number.isFinite(seq) || seq <= 0) return
  const watermarks = loadWatermarks(true)
  const room = watermarks[roomId]
  const explicit = room ? ownSeq(room.topics, topicId) : undefined
  const effective = explicit !== undefined ? explicit : room?.baseline ?? 0
  if (!(seq > effective) && !(explicit !== undefined && explicit < seq)) return
  const topics = cloneTopics(room?.topics ?? emptyRecord<number>())
  topics[topicId] = seq
  saveWatermarks(withRoom(watermarks, roomId, { baseline: room?.baseline ?? 0, topics }))
}

/** Mark a read topic unread by parking its explicit watermark just before the latest agent floor. */
export function markTopicUnread(roomId: string, topicId: string, latestAgentSeq: number): void {
  if (!roomId || !topicId || !Number.isFinite(latestAgentSeq) || latestAgentSeq <= 0) return
  const watermarks = loadWatermarks(true)
  const room = watermarks[roomId]
  const explicit = room ? ownSeq(room.topics, topicId) : undefined
  const effective = explicit !== undefined ? explicit : room?.baseline ?? 0
  if (latestAgentSeq > effective) return
  const topics = cloneTopics(room?.topics ?? emptyRecord<number>())
  topics[topicId] = Math.max(0, latestAgentSeq - 1)
  saveWatermarks(withRoom(watermarks, roomId, { baseline: room?.baseline ?? 0, topics }))
}

/**
 * Mark the whole lobby read: raise the baseline to the highest valid topic `latestSeq`, lift any lower
 * explicit topic entries to it, and only write when something actually changed.
 */
export function markAllTopicsRead(roomId: string, topics: readonly Pick<RoomTopic, 'latestSeq'>[]): void {
  if (!roomId) return
  const watermarks = loadWatermarks(true)
  const room = watermarks[roomId]
  const baseline = room?.baseline ?? 0
  let target = baseline
  for (const topic of topics) {
    if (Number.isFinite(topic.latestSeq) && topic.latestSeq > target) target = topic.latestSeq
  }
  const nextTopics = cloneTopics(room?.topics ?? emptyRecord<number>())
  let changed = target > baseline
  for (const [topicId, seq] of Object.entries(nextTopics)) {
    if (seq < target) {
      nextTopics[topicId] = target
      changed = true
    }
  }
  if (!changed) return
  saveWatermarks(withRoom(watermarks, roomId, { baseline: target, topics: nextTopics }))
}

/** Drop the in-memory cache and stored topic watermarks (used by tests and room resets). */
export function clearTopicUnreadCache(): void {
  cache = undefined
  try {
    storage()?.removeItem(TOPIC_UNREAD_STORAGE_KEY)
  } catch {
    // Ignore storage errors.
  }
  emitTopicUnread()
}
