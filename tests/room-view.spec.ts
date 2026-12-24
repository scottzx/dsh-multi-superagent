import { describe, expect, it } from 'vitest'
import type { RoomMemberView, RoomMessageView } from '../src/app/api.ts'
import type { SuperagentRow } from '../src/app/views/teams.ts'
import { displayRoomMentions, HUMAN_ID, mergeRoomMessages, roomMembersToRoster, roomMessageToRow, sortRoomMessages } from '../src/client/room-view.ts'

const roster: SuperagentRow[] = [
  { id: 'me', name: 'You', role: 'human', sessionId: 'person-session' },
  { id: 'lead', name: 'Lead', role: 'pm', sessionId: 'superagent-lead', layer: 'pm', level: 2 },
  { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer' },
]
const person: RoomMemberView = { kind: 'person', sessionId: 'person-session', name: 'You' }
const lead: RoomMemberView = { kind: 'session', sessionId: 'superagent-lead', superagentId: 'lead', name: 'ignored room name' }
const writer: RoomMemberView = { kind: 'session', sessionId: 'superagent-writer', superagentId: 'writer', name: 'Writer' }

function message(overrides: Partial<RoomMessageView> = {}): RoomMessageView {
  return { messageId: 'm1', seq: 1, roomId: 'r1', sender: lead, text: 'hello', createdAt: '2026-12-12T10:00:00.000Z', ...overrides }
}

describe('room-view mappings', () => {
  it('maps room seats to roster superagent ids and retains known roster metadata', () => {
    const rows = roomMembersToRoster([person, lead, writer], roster)
    expect(rows.map(row => row.id)).toEqual(['me', 'lead', 'writer'])
    expect(rows[0]).toMatchObject({ id: HUMAN_ID, name: 'You', role: 'human', sessionId: 'person-session' })
    expect(rows[1]).toMatchObject({ id: 'lead', name: 'Lead', role: 'pm', sessionId: 'superagent-lead', layer: 'pm', level: 2 })
    expect(rows[2]).toMatchObject({ id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer' })
  })

  it('maps a person sender to me and a session sender to the roster identity', () => {
    expect(roomMessageToRow(message({ sender: person, text: 'hi all' }), roster)).toMatchObject({
      id: 'm1', from: 'me', fromName: 'You', text: 'hi all', at: '2026-12-12T10:00:00.000Z', kind: 'discussion',
    })
    expect(roomMessageToRow(message({ text: '@superagent-writer please look' }), roster)).toMatchObject({
      from: 'lead', fromName: 'Lead', text: '@Writer please look', kind: 'discussion',
    })
  })

  it('keeps room sequence and flat topic fields on the transcript row', () => {
    expect(roomMessageToRow(message({ seq: 7, topicId: 'm1', topicTitle: '发布计划' }), roster)).toMatchObject({
      seq: 7, topicId: 'm1', topicTitle: '发布计划',
    })
    const bare = roomMessageToRow(message({ seq: 8 }), roster) as unknown as Record<string, unknown>
    expect(bare).not.toHaveProperty('topicId')
    expect(bare).not.toHaveProperty('topicTitle')
  })

  it('rewrites session-id mentions to display names and structured mentions to roster ids', () => {
    const row = roomMessageToRow(message({ text: '@superagent-lead and @superagent-writer: please review @superagent-lead',
      mentions: ['superagent-writer', 'superagent-lead'] }), roster)
    expect(row.text).toBe('@Lead and @Writer: please review @Lead')
    expect(row.mentions).toEqual(['writer', 'lead'])
    expect(displayRoomMentions('email a@superagent-lead and @superagent-lead-extra stay', roster))
      .toBe('email a@superagent-lead and @superagent-lead-extra stay')
  })

  it('accepts raw Workbench author fields as well as normalized room seats', () => {
    const raw = { ...message(), sender: undefined, fromSessionId: 'superagent-writer', authorKind: 'session', fromName: 'raw writer' } as unknown as RoomMessageView
    expect(roomMessageToRow(raw, roster)).toMatchObject({ from: 'writer', fromName: 'Writer' })
    const human = { ...message(), sender: undefined, fromSessionId: 'person-session', authorKind: 'person' } as unknown as RoomMessageView
    expect(roomMessageToRow(human, roster)).toMatchObject({ from: 'me', fromName: 'You' })
  })

  it('identifies raw person-* sessionIds as human so quick mentions never expose raw UUIDs', () => {
    const rawPerson = { sessionId: 'person-14cd049b-1234-5678-9abc-def012345678', name: 'person-14cd049b-1234-5678-9abc-def012345678' } as unknown as RoomMemberView
    const rows = roomMembersToRoster([rawPerson, lead, writer], [])
    expect(rows[0]).toMatchObject({ id: HUMAN_ID, name: 'You', role: 'human', sessionId: 'person-14cd049b-1234-5678-9abc-def012345678' })
    expect(rows.filter(row => row.role !== 'human').map(row => row.id)).toEqual(['lead', 'writer'])
    const rawMessage = { ...message(), sender: undefined, fromSessionId: 'person-14cd049b-1234-5678-9abc-def012345678',
      fromName: 'person-14cd049b-1234-5678-9abc-def012345678', text: 'hello' } as unknown as RoomMessageView
    expect(roomMessageToRow(rawMessage, rows)).toMatchObject({ from: HUMAN_ID, fromName: 'You' })
  })

  it('sorts by sequence and merges duplicates by either message id or sequence', () => {
    const first = message({ messageId: 'm1', seq: 1, text: 'old' })
    const second = message({ messageId: 'm2', seq: 2, text: 'two' })
    const third = message({ messageId: 'm3', seq: 3, text: 'three' })
    const replacement = message({ messageId: 'm1', seq: 1, text: 'new' })
    const sameSeqReplacement = message({ messageId: 'other-id', seq: 2, text: 'two corrected' })
    expect(sortRoomMessages([third, first, second]).map(item => item.messageId)).toEqual(['m1', 'm2', 'm3'])
    const merged = mergeRoomMessages([second, first], [third, replacement], [sameSeqReplacement])
    expect(merged.map(item => [item.messageId, item.seq, item.text])).toEqual([
      ['m1', 1, 'new'], ['other-id', 2, 'two corrected'], ['m3', 3, 'three'],
    ])
    // The helper never mutates a snapshot/history array owned by the hook.
    expect([second, first].map(item => item.messageId)).toEqual(['m2', 'm1'])
  })
})
