// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import type { RoomMemberView, RoomMessageView, RoomTopicMeta } from '../src/app/api.ts'
import {
  buildRoomTopics,
  clearTopicUnreadCache,
  effectiveTopicId,
  isTopicUnread,
  markTopicRead,
  resolveTopicTitle,
  TOPIC_UNREAD_STORAGE_KEY,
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
  it('groups by effective topic id, orders floors ascending, and sorts topics by latest reply first', () => {
    const topics = buildRoomTopics([
      message(1, { text: '第一帖' }),
      message(2, { text: '回复一帖', topicId: 'm1' }),
      message(3, { text: '第二帖', sender: pm }),
      message(4, { text: '回复二帖', topicId: 'm3' }),
    ])
    expect(topics.map(topic => topic.topicId)).toEqual(['m3', 'm1'])
    expect(topics.map(topic => topic.latestSeq)).toEqual([4, 2])
    expect(topics.map(topic => topic.messageCount)).toEqual([2, 2])
    expect(topics.map(topic => topic.createdByAgent)).toEqual([true, false])
    expect(topics.map(topic => topic.latestAgentSeq)).toEqual([4, 2])
    expect(topics[0]!.messages.map(m => m.seq)).toEqual([3, 4])
    expect(topics[1]!.messages.map(m => m.seq)).toEqual([1, 2])
    expect(topics[1]!.firstMessage.seq).toBe(1)
    expect(topics[1]!.latestMessage.seq).toBe(2)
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
  it('advances monotonically and reports unread only past the stored watermark', () => {
    expect(isTopicUnread('r1', 'm1', 5)).toBe(true)
    markTopicRead('r1', 'm1', 3)
    expect(isTopicUnread('r1', 'm1', 5)).toBe(true)
    markTopicRead('r1', 'm1', 5)
    expect(isTopicUnread('r1', 'm1', 5)).toBe(false)
    markTopicRead('r1', 'm1', 4)
    expect(isTopicUnread('r1', 'm1', 5)).toBe(false)
    expect(isTopicUnread('r1', 'm2', 5)).toBe(true)
    expect(isTopicUnread('r2', 'm1', 5)).toBe(true)
    expect(JSON.parse(sessionStorage.getItem(TOPIC_UNREAD_STORAGE_KEY) ?? '{}')).toEqual({ r1: { m1: 5 } })
  })

  it('ignores non-positive sequences and is cleared by clearTopicUnreadCache', () => {
    markTopicRead('r1', 'm1', 0)
    markTopicRead('r1', 'm1', Number.NaN)
    expect(sessionStorage.getItem(TOPIC_UNREAD_STORAGE_KEY)).toBeNull()
    markTopicRead('r1', 'm1', 2)
    clearTopicUnreadCache()
    expect(sessionStorage.getItem(TOPIC_UNREAD_STORAGE_KEY)).toBeNull()
    expect(isTopicUnread('r1', 'm1', 2)).toBe(true)
  })
})
