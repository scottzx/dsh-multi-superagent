import { describe, expect, it } from 'vitest'
import { PmReplyGuard, pmReplyGuardRequestId } from '../src/app/pm-reply-guard.ts'

describe('PmReplyGuard', () => {
  const knownRooms = [
    { roomId: 'room-direct-pm', kind: 'direct' as const },
    { roomId: 'room-all-hands', kind: 'group' as const },
  ]

  it('queues exactly one reminder when a real 1ACP room-wake turn ends without room_post and never loops', () => {
    const guard = new PmReplyGuard(requestId => `msg:${requestId}`)
    const sessionId = 'session-pm-1'

    expect(guard.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: 1, data: {} } })).toBeUndefined()
    expect(guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 2,
        data: {
          id: 'wake-1',
          source: {
            kind: '1agents-acp',
            form: 'notice',
            fromSessionId: 'room:room-direct-pm',
            summary: '群聊 1ACP PM room-direct-pm：1 条 @ 你',
          },
          content: [{ type: 'text', text: '[群聊 room-direct-pm · 1ACP PM · 合并 1 条]\n@session-pm-1 帮我看下状态' }],
        },
      },
    })).toBeUndefined()

    const effect = guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
    })
    expect(effect).toBeDefined()
    expect(effect?.roomId).toBe('room-direct-pm')
    expect(effect?.requestId).toBe(pmReplyGuardRequestId(sessionId, 'room-direct-pm', 3))
    expect(effect?.text).toContain('1:1 direct room "room-direct-pm"')

    // The reminder turn itself must never re-arm the guard even if the model omits room_post again.
    guard.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: 4, data: {} } })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 5,
        data: { id: `msg:${effect!.requestId}`, source: { kind: 'user' }, content: [{ type: 'text', text: effect!.text }] },
      },
    })
    expect(guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } },
    })).toBeUndefined()
  })

  it('does not fire when room_post succeeded to the woken room', () => {
    const guard = new PmReplyGuard(requestId => `msg:${requestId}`)
    const sessionId = 'session-pm-1'

    guard.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: 1, data: {} } })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 2,
        data: {
          id: 'wake-2',
          source: { kind: '1agents-acp', form: 'notice', fromSessionId: 'room:room-direct-pm' },
          content: [{ type: 'text', text: '[群聊 room-direct-pm · 1ACP PM · 合并 1 条]\n你好' }],
        },
      },
    })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'tool/call', seq: 3, data: { name: 'room_post', callId: 'c1', arguments: { roomId: 'room-direct-pm', text: '收到' } } },
    })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'tool/result', seq: 4, data: { message: { callId: 'c1', isError: false } } },
    })
    expect(guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'turn/end', seq: 5, data: { reason: { kind: 'completed' } } },
    })).toBeUndefined()
  })

  it('recognizes real DSH v4 stringified tool/call arguments and message.toolCallId / message.source.callId', () => {
    const guard = new PmReplyGuard(requestId => `msg:${requestId}`)
    const sessionId = 'session-3275f5b8-0329-4998-b60d-7a617c1455f8'

    guard.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: 1, data: { turn: 1 } } })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 2,
        data: {
          id: 'wake-v4',
          source: { kind: '1agents-acp', form: 'notice', fromSessionId: 'room:room-direct-pm' },
          content: [{ type: 'text', text: '[群聊 room-direct-pm · H5 PM · 合并 1 条]\n你好' }],
        },
      },
    })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'tool/call',
        seq: 29,
        data: {
          turn: 1,
          step: 2,
          callId: 'call_00_nvGlT5YPUa50TAgXrYBO5880',
          name: 'room_post',
          arguments: JSON.stringify({ roomId: 'room-direct-pm', text: '方案对比已回复' }),
        },
      },
    })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'tool/result',
        seq: 30,
        data: {
          turn: 1,
          step: 2,
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: 'call_00_nvGlT5YPUa50TAgXrYBO5880' },
            toolCallId: 'call_00_nvGlT5YPUa50TAgXrYBO5880',
            content: [{ type: 'text', text: '{"seq":2}' }],
          },
        },
      },
    })
    expect(guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'turn/end', seq: 36, data: { turn: 1, reason: { kind: 'completed' } } },
    })).toBeUndefined()
  })

  it('ignores non-room A2A notices, cross-session messages, aborted turns, and suppressed turns', () => {
    const guard = new PmReplyGuard(requestId => `msg:${requestId}`)
    const sessionId = 'session-pm-1'

    // A2A task notice & cross-session notice must NOT trigger the guard.
    for (const [idx, text] of [
      '[A2A任务通知] 任务已完成 job-123',
      '[跨会话留言]\nmsg_id: session-msg:1\n---\nPR #172 CR 完成',
    ].entries()) {
      guard.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: idx * 10 + 1, data: {} } })
      guard.observe({
        sessionId,
        closing: false,
        knownRooms,
        event: {
          type: 'user/message',
          seq: idx * 10 + 2,
          data: {
            id: `non-room-${idx}`,
            source: { kind: '1agents-acp', form: 'notice', fromSessionId: 'session-other-pm' },
            content: [{ type: 'text', text }],
          },
        },
      })
      expect(guard.observe({
        sessionId,
        closing: false,
        knownRooms,
        event: { type: 'turn/end', seq: idx * 10 + 3, data: { reason: { kind: 'completed' } } },
      })).toBeUndefined()
    }

    // Suppressed or non-completed turn end must NOT trigger.
    guard.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: 31, data: {} } })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 32,
        data: { id: 'wake-3', source: { kind: '1agents-acp', form: 'notice', fromSessionId: 'room:room-direct-pm' }, content: [{ type: 'text', text: '[群聊 room-direct-pm · PM · 合并 1 条]\nhello' }] },
      },
    })
    expect(guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      suppressSend: true,
      event: { type: 'turn/end', seq: 33, data: { reason: { kind: 'completed' } } },
    })).toBeUndefined()
  })

  it('carries the wake topic marker into the missed-reply reminder so the PM replies in that topic', () => {
    const guard = new PmReplyGuard(requestId => `msg:${requestId}`)
    const sessionId = 'session-pm-1'
    guard.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: 1, data: {} } })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 2,
        data: {
          id: 'wake-topic',
          source: { kind: '1agents-acp', form: 'notice', fromSessionId: 'room:room-direct-pm' },
          content: [{ type: 'text', text: '[群聊 room-direct-pm · PM · 合并 1 条] `topic:m1`\nhello' }],
        },
      },
    })
    const effect = guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
    })
    expect(effect?.topicId).toBe('m1')
    expect(effect?.text).toContain('topicId "m1"')

    // No marker -> no topicId in the reminder: a new conversation still gets the room-only reminder.
    guard.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: 4, data: {} } })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 5,
        data: {
          id: 'wake-no-topic',
          source: { kind: '1agents-acp', form: 'notice', fromSessionId: 'room:room-direct-pm' },
          content: [{ type: 'text', text: '[群聊 room-direct-pm · PM · 合并 1 条]\nhello again' }],
        },
      },
    })
    const plain = guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'turn/end', seq: 6, data: { reason: { kind: 'completed' } } },
    })
    expect(plain?.topicId).toBeUndefined()
    expect(plain?.text).not.toContain('topicId')
  })

  it('leaves a merged multi-topic wake ambiguous instead of guessing one topic', () => {
    const guard = new PmReplyGuard(requestId => `msg:${requestId}`)
    const sessionId = 'session-pm-1'
    guard.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: 1, data: {} } })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 2,
        data: {
          id: 'wake-merged',
          source: { kind: '1agents-acp', form: 'notice', fromSessionId: 'room:room-direct-pm' },
          content: [{ type: 'text', text: '[群聊 room-direct-pm · PM · 合并 2 条] `topic:m1` \n`topic:m2`\nhello' }],
        },
      },
    })
    const effect = guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
    })
    expect(effect).toBeDefined()
    expect(effect?.topicId).toBeUndefined()
    expect(effect?.text).not.toContain('topicId')

    // The same id repeated across a merged wake is still one unambiguous topic.
    const same = new PmReplyGuard(requestId => `msg:${requestId}`)
    same.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: 10, data: {} } })
    same.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 11,
        data: {
          id: 'wake-same',
          source: { kind: '1agents-acp', form: 'notice', fromSessionId: 'room:room-direct-pm' },
          content: [{ type: 'text', text: '[群聊 room-direct-pm · PM · 合并 2 条] `topic:m1` \n`topic:m1`\nhello' }],
        },
      },
    })
    const sameEffect = same.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'turn/end', seq: 12, data: { reason: { kind: 'completed' } } },
    })
    expect(sameEffect?.topicId).toBe('m1')
  })

  it('clears the previous wake topicId when a later wake in the same turn has no topic marker', () => {
    const guard = new PmReplyGuard(requestId => `msg:${requestId}`)
    const sessionId = 'session-pm-1'
    guard.observe({ sessionId, closing: false, knownRooms, event: { type: 'turn/start', seq: 1, data: {} } })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 2,
        data: {
          id: 'wake-first',
          source: { kind: '1agents-acp', form: 'notice', fromSessionId: 'room:room-direct-pm' },
          content: [{ type: 'text', text: '[群聊 room-direct-pm · PM · 合并 1 条] `topic:m1`\nhello' }],
        },
      },
    })
    guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: {
        type: 'user/message',
        seq: 3,
        data: {
          id: 'wake-second',
          source: { kind: '1agents-acp', form: 'notice', fromSessionId: 'room:room-direct-pm' },
          content: [{ type: 'text', text: '[群聊 room-direct-pm · PM · 合并 1 条]\nnew conversation' }],
        },
      },
    })
    const effect = guard.observe({
      sessionId,
      closing: false,
      knownRooms,
      event: { type: 'turn/end', seq: 4, data: { reason: { kind: 'completed' } } },
    })
    expect(effect).toBeDefined()
    expect(effect?.topicId).toBeUndefined()
    expect(effect?.text).not.toContain('topicId')
  })
})
