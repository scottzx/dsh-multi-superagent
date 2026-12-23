// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoomUnreadSummaryRow } from '../src/app/api.ts'
import {
  ROOM_ACTIVITY_EVENT,
  ROOM_UNREAD_EVENT,
  isRoomExplicitUnread,
  markRoomRead,
  notifyRoomActivity,
  resetRoomUnreadMemory,
  roomUnreadStore,
  seedRoomBaselines,
  subscribeRoomActivity,
  subscribeRoomUnread,
} from '../src/client/room-unread.ts'

function memoryStore() {
  const data = new Map<string, string>()
  return {
    get: (key: string) => data.get(key) ?? null,
    set: (key: string, value: string) => { data.set(key, value) },
    raw: data,
  }
}

describe('room-unread store', () => {
  let mem: ReturnType<typeof memoryStore>

  beforeEach(() => {
    mem = memoryStore()
    roomUnreadStore(mem)
    resetRoomUnreadMemory()
  })

  afterEach(() => {
    roomUnreadStore(undefined)
  })

  it('seeds initial baselines so first load never falsely lights up historical messages as unread', () => {
    const directRow: RoomUnreadSummaryRow = {
      roomId: 'room-direct-pm',
      kind: 'direct',
      directSuperagentId: 'pm',
      latestSeq: 5,
      latestAgentSeq: 5,
      latestAgentAt: '2026-12-23T09:00:00.000Z',
      addressedToUser: true,
    }
    const emptyRow: RoomUnreadSummaryRow = {
      roomId: 'room-group-1',
      kind: 'group',
      latestSeq: 2,
      latestAgentSeq: 0,
      addressedToUser: false,
    }

    // Before seeding, fail safe to false.
    expect(isRoomExplicitUnread(directRow.roomId, directRow, false)).toBe(false)

    seedRoomBaselines([directRow, emptyRow])
    expect(isRoomExplicitUnread(directRow.roomId, directRow, false)).toBe(false)
    expect(isRoomExplicitUnread(emptyRow.roomId, emptyRow, false)).toBe(false)

    // Re-seeding does not clobber existing baselines.
    const nextDirect: RoomUnreadSummaryRow = { ...directRow, latestSeq: 6, latestAgentSeq: 6 }
    seedRoomBaselines([nextDirect])
    expect(isRoomExplicitUnread(directRow.roomId, nextDirect, false)).toBe(true)
  })

  it('lights up direct room agent messages after baseline, suppresses while viewing, and clears with markRoomRead', () => {
    const events: string[] = []
    const unsub = subscribeRoomUnread(() => events.push(ROOM_UNREAD_EVENT))
    try {
      const initial: RoomUnreadSummaryRow = {
        roomId: 'room-direct-pm',
        kind: 'direct',
        directSuperagentId: 'pm',
        latestSeq: 3,
        latestAgentSeq: 3,
        addressedToUser: true,
      }
      seedRoomBaselines([initial])
      expect(events).toHaveLength(1)

      const incoming: RoomUnreadSummaryRow = { ...initial, latestSeq: 4, latestAgentSeq: 4 }
      expect(isRoomExplicitUnread(incoming.roomId, incoming, false)).toBe(true)
      expect(isRoomExplicitUnread(incoming.roomId, incoming, true)).toBe(false)

      // Non-positive and non-monotonic marks are ignored.
      markRoomRead(incoming.roomId, 0)
      markRoomRead(incoming.roomId, -1)
      markRoomRead(incoming.roomId, 2)
      expect(events).toHaveLength(1)
      expect(isRoomExplicitUnread(incoming.roomId, incoming, false)).toBe(true)

      markRoomRead(incoming.roomId, 4)
      expect(events).toHaveLength(2)
      expect(isRoomExplicitUnread(incoming.roomId, incoming, false)).toBe(false)

      // Repeating same seq emits nothing.
      markRoomRead(incoming.roomId, 4)
      expect(events).toHaveLength(2)
    } finally {
      unsub()
    }
  })

  it('ignores group agent-to-agent chatter and lights up explicit user mentions', () => {
    const base: RoomUnreadSummaryRow = {
      roomId: 'room-team-1',
      kind: 'group',
      latestSeq: 1,
      latestAgentSeq: 0,
      addressedToUser: false,
    }
    seedRoomBaselines([base])

    const chatter: RoomUnreadSummaryRow = { ...base, latestSeq: 5, latestAgentSeq: 0, addressedToUser: false }
    expect(isRoomExplicitUnread(chatter.roomId, chatter, false)).toBe(false)

    const mentioned: RoomUnreadSummaryRow = { ...base, latestSeq: 6, latestAgentSeq: 6, addressedToUser: true }
    expect(isRoomExplicitUnread(mentioned.roomId, mentioned, false)).toBe(true)
    expect(isRoomExplicitUnread(mentioned.roomId, mentioned, true)).toBe(false)

    markRoomRead(mentioned.roomId, 6)
    expect(isRoomExplicitUnread(mentioned.roomId, mentioned, false)).toBe(false)
  })

  it('dispatches room activity events to subscribers', () => {
    const seen: Array<string | undefined> = []
    const unsub = subscribeRoomActivity(roomId => seen.push(roomId))
    const spy = vi.fn()
    window.addEventListener(ROOM_ACTIVITY_EVENT, spy)
    try {
      notifyRoomActivity('room-abc')
      notifyRoomActivity()
      expect(seen).toEqual(['room-abc', undefined])
      expect(spy).toHaveBeenCalledTimes(2)
    } finally {
      unsub()
      window.removeEventListener(ROOM_ACTIVITY_EVENT, spy)
    }
  })
})
