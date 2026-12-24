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
 * Group room messages into flat topics, newest reply first. The topic's 1st floor is its lowest sequence;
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
  return result.sort((left, right) => right.latestSeq - left.latestSeq || left.topicId.localeCompare(right.topicId))
}

/* ----------------------------------------------------------------------------------------------------------------
 * Local topic unread watermarks. Stored per browser tab in sessionStorage: roomId -> topicId -> last read seq.
 * -------------------------------------------------------------------------------------------------------------- */

export const TOPIC_UNREAD_STORAGE_KEY = 'dsh-superagent.topic-read-seq.v1'

type TopicWatermarks = Record<string, Record<string, number>>

let cache: TopicWatermarks | undefined

function storage(): {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
} | undefined {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage
  } catch {
    return undefined
  }
}

function loadWatermarks(): TopicWatermarks {
  if (cache) return cache
  try {
    const raw = storage()?.getItem(TOPIC_UNREAD_STORAGE_KEY)
    if (!raw) return (cache = {})
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return (cache = {})
    const next: TopicWatermarks = {}
    for (const [roomId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const room: Record<string, number> = {}
      for (const [topicId, seq] of Object.entries(value as Record<string, unknown>)) {
        if (typeof seq === 'number' && Number.isFinite(seq) && seq >= 0) room[topicId] = seq
      }
      next[roomId] = room
    }
    return (cache = next)
  } catch {
    return (cache = {})
  }
}

function saveWatermarks(watermarks: TopicWatermarks): void {
  cache = watermarks
  try {
    storage()?.setItem(TOPIC_UNREAD_STORAGE_KEY, JSON.stringify(watermarks))
  } catch {
    // A local read watermark is a UI convenience; a full or private storage cache must not break the room.
  }
}

/** Advance a topic's local read watermark monotonically. Non-positive or non-finite sequences are ignored. */
export function markTopicRead(roomId: string, topicId: string, seq: number): void {
  if (!roomId || !topicId || !Number.isFinite(seq) || seq <= 0) return
  const watermarks = loadWatermarks()
  const room = { ...(watermarks[roomId] ?? {}) }
  if (room[topicId] !== undefined && seq <= room[topicId]!) return
  room[topicId] = seq
  saveWatermarks({ ...watermarks, [roomId]: room })
}

/** Whether the topic's latest agent floor has moved past this browser tab's local read watermark. */
export function isTopicUnread(roomId: string, topicId: string, latestAgentSeq: number): boolean {
  if (!roomId || !topicId || !Number.isFinite(latestAgentSeq) || latestAgentSeq <= 0) return false
  return latestAgentSeq > (loadWatermarks()[roomId]?.[topicId] ?? 0)
}

/** Drop the in-memory watermark cache and this tab's stored topic watermarks (used by tests and room resets). */
export function clearTopicUnreadCache(): void {
  cache = undefined
  try {
    storage()?.removeItem(TOPIC_UNREAD_STORAGE_KEY)
  } catch {
    // Ignore storage errors.
  }
}
