/** Client-side explicit unread tracking for durable direct and group rooms. */
import type { RoomUnreadSummaryRow } from '../app/api.ts'

export const ROOM_UNREAD_STORAGE_KEY = 'dsh-superagent.room-read-seq.v1'
export const ROOM_UNREAD_EVENT = 'dsh-superagent:room-unread'
export const ROOM_ACTIVITY_EVENT = 'dsh-superagent:room-activity'

export interface RoomUnreadStore {
  get(key: string): string | null
  set(key: string, value: string): void
}

const browserStore: RoomUnreadStore = {
  get: key => {
    try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(key) }
    catch { return null }
  },
  set: (key, value) => {
    try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, value) }
    catch { /* Unread watermarks are a local UI convenience. */ }
  },
}

let store: RoomUnreadStore = browserStore

function emitUnread(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(ROOM_UNREAD_EVENT))
  }
}

function emptyUnreadMap(): Record<string, number> {
  return Object.create(null) as Record<string, number>
}

function readMap(): Record<string, number> {
  try {
    const raw = store.get(ROOM_UNREAD_STORAGE_KEY)
    if (!raw) return emptyUnreadMap()
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyUnreadMap()
    const out = emptyUnreadMap()
    for (const [roomId, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        out[roomId] = value
      }
    }
    return out
  } catch {
    return emptyUnreadMap()
  }
}

function writeMap(next: Record<string, number>): void {
  store.set(ROOM_UNREAD_STORAGE_KEY, JSON.stringify(next))
  emitUnread()
}

/** The stored room-level read watermark, or `undefined` when this room has no saved baseline yet. */
export function getRoomReadSeq(roomId: string): number | undefined {
  if (!roomId) return undefined
  const map = readMap()
  return Object.prototype.hasOwnProperty.call(map, roomId) ? map[roomId] : undefined
}

/** Replace the persistence store. Tests use an in-memory store; `localStorage` is the default. */
export function roomUnreadStore(next?: RoomUnreadStore): void {
  store = next ?? browserStore
}

/** Clear all stored read watermarks and notify subscribers. */
export function resetRoomUnreadMemory(): void {
  writeMap({})
}

/** Advance a room's stored read watermark monotonically. Ignores non-positive or non-finite sequences. */
export function markRoomRead(roomId: string, seq: number): void {
  if (!roomId || !Number.isFinite(seq) || seq <= 0) return
  const map = readMap()
  const hasPrev = Object.prototype.hasOwnProperty.call(map, roomId)
  const prev = hasPrev ? map[roomId] : undefined
  if (hasPrev && prev !== undefined && seq <= prev) return
  map[roomId] = hasPrev && prev !== undefined ? Math.max(prev, seq) : seq
  writeMap(map)
}

/**
 * Seed initial baselines for rooms that do not yet have a saved watermark so upgrading or first load
 * never falsely marks historical messages as unread.
 */
export function seedRoomBaselines(rows: readonly RoomUnreadSummaryRow[]): void {
  if (!rows.length) return
  const map = readMap()
  let changed = false
  for (const row of rows) {
    if (!row.roomId || Object.prototype.hasOwnProperty.call(map, row.roomId)) continue
    const baseline = Number.isFinite(row.latestAgentSeq) && row.latestAgentSeq > 0 ? row.latestAgentSeq : 0
    map[row.roomId] = baseline
    changed = true
  }
  if (changed) writeMap(map)
}

/**
 * Whether a room has an explicit unread message addressed to the user.
 * Fails safe (`false`) when missing data, currently viewed, unaddressed, or before baseline seeding.
 */
export function isRoomExplicitUnread(
  roomId: string | undefined,
  row: RoomUnreadSummaryRow | undefined,
  isCurrentlyViewing: boolean,
): boolean {
  if (!roomId || !row || isCurrentlyViewing || !row.addressedToUser) return false
  if (!Number.isFinite(row.latestAgentSeq) || row.latestAgentSeq <= 0) return false
  const map = readMap()
  if (!Object.prototype.hasOwnProperty.call(map, roomId)) return false
  return row.latestAgentSeq > map[roomId]!
}

/** Notify roster listeners that room message activity occurred so unread summaries revalidate promptly. */
export function notifyRoomActivity(roomId?: string): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  const event = typeof CustomEvent === 'function'
    ? new CustomEvent(ROOM_ACTIVITY_EVENT, { detail: { roomId } })
    : new Event(ROOM_ACTIVITY_EVENT)
  window.dispatchEvent(event)
}

/** Subscribe to local read-watermark or baseline changes. */
export function subscribeRoomUnread(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  window.addEventListener(ROOM_UNREAD_EVENT, listener)
  return () => window.removeEventListener(ROOM_UNREAD_EVENT, listener)
}

/** Subscribe to room message activity notifications emitted by live room streams. */
export function subscribeRoomActivity(listener: (roomId?: string) => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {}
  const handler = (event: Event) => {
    const detail = (event as CustomEvent<{ roomId?: string } | undefined>).detail
    listener(detail?.roomId)
  }
  window.addEventListener(ROOM_ACTIVITY_EVENT, handler)
  return () => window.removeEventListener(ROOM_ACTIVITY_EVENT, handler)
}
