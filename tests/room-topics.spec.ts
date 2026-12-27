// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoomMemberView, RoomMessageView, RoomTopicMeta } from '../src/app/api.ts'
import {
  buildRoomTopics,
  clearTopicUnreadCache,
  effectiveTopicId,
  getTopicReadWatermark,
  isTopicUnread,
  markAllTopicsRead,
  markTopicRead,
  markTopicUnread,
  resolveTopicTitle,
  seedTopicBaselines,
  subscribeTopicUnread,
  TOPIC_UNREAD_EVENT,
  TOPIC_UNREAD_STORAGE_KEY,
  topicUnreadCount,
  type RoomTopic,
} from '../src/client/room-topics.ts'

const person: RoomMemberView = { kind: 'person', name: 'You' }
const pm: RoomMemberView = { kind: 'session', sessionId: 'session-pm', superagentId: 'pm', name: 'PM' }

function message(seq: number, overrides: Partial<RoomMessageView> = {}): RoomMessageView {
  return {
    messageId: `m${seq}`, seq, roomId: 'r1', sender: seq === 1 ? person : pm, text: `floor ${seq}`,
    createdAt: `2026-12-12T10:00:0${seq}.000Z`, ...overrides,
  }
}

beforeEach(() => { clearTopicUnreadCache() })

it('keeps the topic unread watermark key as a stable literal with no placeholder', () => {
  expect(TOPIC_UNREAD_STORAGE_KEY).toBe('dsh-superagent.topic-read-seq.v1')
})

describe('effectiveTopicId', () => {
  it('uses topicId when present and the message id otherwise, with no legacy tier', () => {
    expect(effectiveTopicId({ messageId: 'm1' })).toBe('m1')
    expect(effectiveTopicId({ messageId: 'm2', topicId: 'm1' })).toBe('m1')
  })
})

describe('resolveTopicTitle', () => {
  it('prefers the saved manual title over every other source', () => {
    const meta: RoomTopicMeta = { title: '手动命名', titleSource: 'manual', updatedAt: '2026-12-12T00:00:00Z' }
    expect(resolveTopicTitle(message(1, { text: '正文标题', topicTitle: '一楼标题' }), meta)).toBe('手动命名')
  })
  it('falls back to the first-floor topicTitle and then to the first plain-text line', () => {
    expect(resolveTopicTitle(message(1, { text: '正文标题', topicTitle: '一楼标题' }))).toBe('一楼标题')
    expect(resolveTopicTitle(message(1, { text: '## 第一行 **标题**\n第二行' }))).toBe('第一行 标题')
  })
  it('caps the derived line at 36 characters and leaves shorter titles untouched', () => {
    expect(resolveTopicTitle(message(1, { text: '短标题' }))).toBe('短标题')
    const long = resolveTopicTitle(message(1, { text: '一二三四五六七八九十'.repeat(5) }))
    expect(long).toHaveLength(36)
    expect(long.endsWith('…')).toBe(true)
  })
  it('reads the first message of a grouped topic too', () => {
    const topic = buildRoomTopics([
      message(1, { text: '一楼正文' }),
      message(2, { text: '二楼正文', topicId: 'm1' }),
    ])[0]!
    expect(resolveTopicTitle(topic)).toBe('一楼正文')
  })
})

describe('buildRoomTopics', () => {
  it('groups by effective topic id, keeps floors ascending, and sorts topics oldest activity first', () => {
    const topics = buildRoomTopics([
      message(1, { text: '第一帖' }),
      message(2, { text: '回复一帖', topicId: 'm1' }),
      message(3, { text: '第二帖', sender: pm }),
      message(4, { text: '回复二帖', topicId: 'm3' }),
    ])
    expect(topics.map(topic => topic.topicId)).toEqual(['m1', 'm3'])
    expect(topics.map(topic => topic.latestSeq)).toEqual([2, 4])
    expect(topics.map(topic => topic.messageCount)).toEqual([2, 2])
    expect(topics.map(topic => topic.createdByAgent)).toEqual([false, true])
    expect(topics.map(topic => topic.latestAgentSeq)).toEqual([2, 4])
    expect(topics[0]!.messages.map(m => m.seq)).toEqual([1, 2])
    expect(topics[1]!.messages.map(m => m.seq)).toEqual([3, 4])
    expect(topics[0]!.firstMessage.seq).toBe(1)
    expect(topics[0]!.latestMessage.seq).toBe(2)
  })

  it('breaks equal latest sequences by topic id so the order stays deterministic', () => {
    const topics = buildRoomTopics([
      message(1, { messageId: 'b1', topicId: 'b' }),
      message(1, { messageId: 'a1', topicId: 'a' }),
    ])
    expect(topics.map(topic => topic.topicId)).toEqual(['a', 'b'])
  })

  it('uses the SQLite manual title with titleSource manual, otherwise derives from the first floor', () => {
    const metas: Record<string, RoomTopicMeta> = {
      m1: { title: '手动标题', titleSource: 'manual', updatedAt: '2026-12-12T01:00:00Z' },
    }
    const topics = buildRoomTopics([message(1, { topicTitle: '一楼标题' }), message(2, { text: '另一帖' })], metas)
    const named = topics.find(topic => topic.topicId === 'm1') as RoomTopic
    const other = topics.find(topic => topic.topicId === 'm2') as RoomTopic
    expect(named.title).toBe('手动标题')
    expect(named.titleSource).toBe('manual')
    expect(other.title).toBe('另一帖')
    expect(other.titleSource).toBe('auto')
  })

  it('keeps a person-only topic at latestAgentSeq 0 so it never shows an unread dot', () => {
    const topics = buildRoomTopics([message(1, { sender: person })])
    expect(topics[0]!.createdByAgent).toBe(false)
    expect(topics[0]!.latestAgentSeq).toBe(0)
    expect(isTopicUnread('r1', topics[0]!.topicId, topics[0]!.latestAgentSeq)).toBe(false)
  })
})

describe('topic unread watermarks', () => {
  type StoredRoom = { baseline: number; topics: Record<string, number> }
  const stored = (): Record<string, StoredRoom> =>
    JSON.parse(localStorage.getItem(TOPIC_UNREAD_STORAGE_KEY) ?? '{}') as Record<string, StoredRoom>
  const asTopic = (messages: RoomMessageView[], latestAgentSeq: number, topicId = 't1') =>
    ({ topicId, latestAgentSeq, messages }) as Pick<RoomTopic, 'topicId' | 'latestAgentSeq' | 'messages'>

  it('persists the per-room baseline + topics shape in localStorage and advances monotonically', () => {
    expect(isTopicUnread('r1', 'm1', 5)).toBe(true)
    markTopicRead('r1', 'm1', 3)
    expect(isTopicUnread('r1', 'm1', 5)).toBe(true)
    markTopicRead('r1', 'm1', 5)
    expect(isTopicUnread('r1', 'm1', 5)).toBe(false)
    markTopicRead('r1', 'm1', 4)
    expect(isTopicUnread('r1', 'm1', 5)).toBe(false)
    expect(isTopicUnread('r1', 'm2', 5)).toBe(true)
    expect(isTopicUnread('r2', 'm1', 5)).toBe(true)
    expect(stored()).toEqual({ r1: { baseline: 0, topics: { m1: 5 } } })
    expect(sessionStorage.getItem(TOPIC_UNREAD_STORAGE_KEY)).toBeNull()
  })

  it('ignores non-positive sequences and is cleared by clearTopicUnreadCache', () => {
    markTopicRead('r1', 'm1', 0)
    markTopicRead('r1', 'm1', Number.NaN)
    expect(localStorage.getItem(TOPIC_UNREAD_STORAGE_KEY)).toBeNull()
    markTopicRead('r1', 'm1', 2)
    clearTopicUnreadCache()
    expect(localStorage.getItem(TOPIC_UNREAD_STORAGE_KEY)).toBeNull()
    expect(isTopicUnread('r1', 'm1', 2)).toBe(true)
  })

  it('seeds a room baseline once from a valid room read seq and ignores empty or existing rooms', () => {
    seedTopicBaselines('r1', 7)
    expect(getTopicReadWatermark('r1', 'm1')).toBe(7)
    expect(getTopicReadWatermark('r1', 'm2')).toBe(7)
    expect(isTopicUnread('r1', 'm1', 7)).toBe(false)
    expect(isTopicUnread('r1', 'm1', 8)).toBe(true)

    seedTopicBaselines('r1', 99)
    expect(getTopicReadWatermark('r1', 'm1')).toBe(7)
    seedTopicBaselines('r2', -4)
    expect(getTopicReadWatermark('r2', 'm1')).toBe(0)
    seedTopicBaselines('r3')
    expect(getTopicReadWatermark('r3', 'm1')).toBe(0)
    seedTopicBaselines('')
    expect(stored()).toEqual({
      r1: { baseline: 7, topics: {} },
      r2: { baseline: 0, topics: {} },
      r3: { baseline: 0, topics: {} },
    })
  })

  it('reads legacy flat tables with baseline 0 and lets explicit topics override a newer baseline', () => {
    clearTopicUnreadCache()
    localStorage.setItem(TOPIC_UNREAD_STORAGE_KEY, JSON.stringify({ legacy: { m1: 3 } }))
    expect(getTopicReadWatermark('legacy', 'm1')).toBe(3)
    expect(getTopicReadWatermark('legacy', 'm2')).toBe(0)
    expect(isTopicUnread('legacy', 'm2', 4)).toBe(true)
    markTopicRead('legacy', 'm2', 4)
    expect(stored().legacy).toEqual({ baseline: 0, topics: { m1: 3, m2: 4 } })

    clearTopicUnreadCache()
    localStorage.setItem(TOPIC_UNREAD_STORAGE_KEY, JSON.stringify({ room: { baseline: 10, topics: { a: 2 } } }))
    expect(getTopicReadWatermark('room', 'a')).toBe(2)
    expect(getTopicReadWatermark('room', 'b')).toBe(10)
    markTopicRead('room', 'a', 5)
    expect(getTopicReadWatermark('room', 'a')).toBe(5)
    expect(stored().room).toEqual({ baseline: 10, topics: { a: 5 } })
  })

  it('owns prototype-like room and topic ids without reading or writing inherited properties', () => {
    clearTopicUnreadCache()
    localStorage.setItem(TOPIC_UNREAD_STORAGE_KEY,
      '{"__proto__":{"baseline":2,"topics":{"__proto__":4,"constructor":5}},"constructor":{"baseline":1,"topics":{}}}')
    expect(getTopicReadWatermark('__proto__', '__proto__')).toBe(4)
    expect(getTopicReadWatermark('__proto__', 'constructor')).toBe(5)
    expect(getTopicReadWatermark('__proto__', 'missing')).toBe(2)
    expect(getTopicReadWatermark('constructor', 'toString')).toBe(1)
    markTopicRead('__proto__', 'toString', 3)
    expect(getTopicReadWatermark('__proto__', 'toString')).toBe(3)
    expect(getTopicReadWatermark('constructor', 'valueOf')).toBe(1)
    expect(Object.prototype.hasOwnProperty.call(stored(), '__proto__')).toBe(true)
  })

  it('counts agent floors past the watermark, counting non-person finite sequences with a floor of one', () => {
    const topic = asTopic([
      message(1, { sender: person }),
      message(2, { topicId: 't1' }),
      message(3, { topicId: 't1' }),
    ], 4)
    expect(topicUnreadCount('r1', topic)).toBe(2)
    markTopicRead('r1', 't1', 2)
    expect(topicUnreadCount('r1', topic)).toBe(1)
    markTopicRead('r1', 't1', 4)
    expect(topicUnreadCount('r1', topic)).toBe(0)
    expect(topicUnreadCount('r1', asTopic([message(1, { sender: person })], 9, 't2'))).toBe(1)
    expect(topicUnreadCount('r1', asTopic([], 9, 't2'))).toBe(1)
  })

  it('marks a read topic unread with an explicit watermark just before its latest agent floor', () => {
    seedTopicBaselines('r1', 5)
    expect(isTopicUnread('r1', 't1', 5)).toBe(false)
    markTopicUnread('r1', 't1', 5)
    expect(getTopicReadWatermark('r1', 't1')).toBe(4)
    expect(isTopicUnread('r1', 't1', 5)).toBe(true)
    expect(stored().r1?.topics).toEqual({ t1: 4 })
    markTopicUnread('r1', 't1', 5)
    expect(stored().r1?.topics).toEqual({ t1: 4 })
    markTopicRead('r1', 't1', 5)
    expect(getTopicReadWatermark('r1', 't1')).toBe(5)
    expect(isTopicUnread('r1', 't1', 5)).toBe(false)
    markTopicUnread('r1', 't1', 0)
    expect(getTopicReadWatermark('r1', 't1')).toBe(5)
  })

  it('raises the baseline to the highest valid latestSeq and lifts lower explicit topic entries', () => {
    seedTopicBaselines('r1', 2)
    markTopicRead('r1', 'a', 3)
    markTopicRead('r1', 'b', 6)
    markAllTopicsRead('r1', [
      { latestSeq: 4 },
      { latestSeq: 5 },
      { latestSeq: Number.NaN },
      { latestSeq: -1 },
    ])
    expect(stored().r1).toEqual({ baseline: 5, topics: { a: 5, b: 6 } })
    expect(getTopicReadWatermark('r1', 'a')).toBe(5)
    expect(getTopicReadWatermark('r1', 'b')).toBe(6)
    expect(getTopicReadWatermark('r1', 'c')).toBe(5)
  })

  it('can lift explicit entries below an unchanged baseline without advancing the baseline', () => {
    seedTopicBaselines('r1', 5)
    markTopicUnread('r1', 't1', 5)
    expect(getTopicReadWatermark('r1', 't1')).toBe(4)
    markAllTopicsRead('r1', [{ latestSeq: 5 }])
    expect(stored().r1).toEqual({ baseline: 5, topics: { t1: 5 } })
    expect(getTopicReadWatermark('r1', 't1')).toBe(5)
  })

  it('dispatches topic-unread events on real changes only and supports unsubscribe', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeTopicUnread(listener)
    try {
      expect(TOPIC_UNREAD_EVENT).toBe('dsh-superagent:topic-unread')
      seedTopicBaselines('r1', 2)
      expect(listener).toHaveBeenCalledTimes(1)
      seedTopicBaselines('r1', 99)
      expect(listener).toHaveBeenCalledTimes(1)

      markTopicRead('r1', 't1', 1)
      expect(listener).toHaveBeenCalledTimes(1)
      markTopicRead('r1', 't1', 3)
      expect(listener).toHaveBeenCalledTimes(2)
      markTopicRead('r1', 't1', 3)
      expect(listener).toHaveBeenCalledTimes(2)
      markTopicUnread('r1', 't1', 3)
      expect(listener).toHaveBeenCalledTimes(3)
      markTopicUnread('r1', 't1', 3)
      expect(listener).toHaveBeenCalledTimes(3)

      markAllTopicsRead('r1', [{ latestSeq: 2 }])
      expect(listener).toHaveBeenCalledTimes(3)
      markAllTopicsRead('r1', [{ latestSeq: 4 }])
      expect(listener).toHaveBeenCalledTimes(4)
      markAllTopicsRead('r1', [{ latestSeq: 4 }])
      expect(listener).toHaveBeenCalledTimes(4)
      clearTopicUnreadCache()
      expect(listener).toHaveBeenCalledTimes(5)
    } finally {
      unsubscribe()
    }
    clearTopicUnreadCache()
    expect(listener).toHaveBeenCalledTimes(5)
  })

  it('invalidates the cache on matching storage events and merges concurrent tab writes on the next write', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeTopicUnread(listener)
    try {
      seedTopicBaselines('r1', 2)
      markTopicRead('r1', 't1', 5)
      expect(listener).toHaveBeenCalledTimes(2)

      // Unrelated storage keys are ignored and leave the cached view intact.
      localStorage.setItem('unrelated-key', 'x')
      window.dispatchEvent(new StorageEvent('storage', { key: 'unrelated-key', newValue: 'x' }))
      expect(listener).toHaveBeenCalledTimes(2)
      expect(getTopicReadWatermark('r1', 't1')).toBe(5)

      // Another tab replaces the shared entry and the browser notifies this tab.
      const remoteValue = JSON.stringify({
        r1: { baseline: 2, topics: { t1: 5, other: 9 } },
        r2: { baseline: 4, topics: {} },
      })
      localStorage.setItem(TOPIC_UNREAD_STORAGE_KEY, remoteValue)
      window.dispatchEvent(new StorageEvent('storage', { key: TOPIC_UNREAD_STORAGE_KEY, newValue: remoteValue }))
      expect(listener).toHaveBeenCalledTimes(3)
      expect(getTopicReadWatermark('r1', 'other')).toBe(9)
      expect(getTopicReadWatermark('r2', 'any')).toBe(4)

      // The next write reloads from storage so it keeps the other tab's entries.
      markTopicRead('r1', 't2', 7)
      expect(listener).toHaveBeenCalledTimes(4)
      expect(stored()).toEqual({
        r1: { baseline: 2, topics: { t1: 5, other: 9, t2: 7 } },
        r2: { baseline: 4, topics: {} },
      })

      // A stale cache is bypassed by write paths even when no storage event arrived.
      localStorage.setItem(TOPIC_UNREAD_STORAGE_KEY, JSON.stringify({
        r1: { baseline: 2, topics: { t1: 5, other: 9, t2: 7, extra: 11 } },
        r2: { baseline: 4, topics: {} },
      }))
      markAllTopicsRead('r1', [{ latestSeq: 6 }])
      expect(listener).toHaveBeenCalledTimes(5)
      expect(stored().r1).toEqual({ baseline: 6, topics: { t1: 6, other: 9, t2: 7, extra: 11 } })

      // A `key === null` storage clear also invalidates and notifies.
      localStorage.removeItem(TOPIC_UNREAD_STORAGE_KEY)
      window.dispatchEvent(new StorageEvent('storage', { key: null }))
      expect(listener).toHaveBeenCalledTimes(6)
      expect(getTopicReadWatermark('r1', 't1')).toBe(0)
    } finally {
      unsubscribe()
    }
    window.dispatchEvent(new StorageEvent('storage', { key: TOPIC_UNREAD_STORAGE_KEY }))
    expect(listener).toHaveBeenCalledTimes(6)
  })
})
