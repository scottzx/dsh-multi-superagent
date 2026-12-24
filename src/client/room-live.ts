/** Live room state: one authoritative snapshot, one SSE stream, and debounced history reads (never polling). */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { RoomMemberView, RoomMessageView, RoomProcessRequestView, RoomSnapshotView, RoomTopicMeta } from '../app/api.ts'
import { notifyRoomActivity } from './room-unread.ts'
import { mergeRoomMessages } from './room-view.ts'

/** A burst of body-less `room_message` events costs one history request. */
export const ROOM_HISTORY_DEBOUNCE_MS = 150

/** Bounded in-memory + sessionStorage SWR snapshot cache so revisiting or reloading a room paints on frame 0. */
const ROOM_CACHE_LIMIT = 32
export const ROOM_STORAGE_PREFIX = 'dsh-superagent.room-cache.v1:'
const ROOM_STORAGE_LIMIT = 16
const ROOM_STORAGE_MAX_MESSAGES = 80
const PREFETCH_COOLDOWN_MS = 2000
const roomSnapshotCache = new Map<string, RoomLiveData>()
const inflightSnapshots = new Map<string, { promise: Promise<RoomLiveData>; startedAt: number }>()
const recentSnapshotFetches = new Map<string, number>()
let storageWriteSeq = 0

interface StoredRoomSnapshot {
  savedAt: number
  seq?: number
  snapshot: RoomLiveData
}

function snapshotKey(roomId: string, includeApprovals: boolean, sessionId?: string): string {
  return `${roomId}|${includeApprovals ? '1' : '0'}|${sessionId ?? ''}`
}

function setMemoryCachedRoom(room: RoomLiveData): void {
  if (!room.roomId) return
  roomSnapshotCache.delete(room.roomId)
  roomSnapshotCache.set(room.roomId, room)
  while (roomSnapshotCache.size > ROOM_CACHE_LIMIT) {
    const oldest = roomSnapshotCache.keys().next().value
    if (oldest === undefined) break
    roomSnapshotCache.delete(oldest)
  }
}

function readStoredRoom(roomId: string): RoomLiveData | undefined {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return undefined
    const raw = window.sessionStorage.getItem(`${ROOM_STORAGE_PREFIX}${roomId}`)
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as Partial<StoredRoomSnapshot> | null
    const snap = parsed && typeof parsed === 'object' ? parsed.snapshot : undefined
    if (!snap || typeof snap !== 'object' || snap.roomId !== roomId
      || !Array.isArray(snap.messages) || !Array.isArray(snap.members)) {
      return undefined
    }
    return normalizeSnapshot(snap)
  } catch {
    return undefined
  }
}

function writeStoredRoom(room: RoomLiveData): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage || !room.roomId) return
    const trimmed: RoomLiveData = room.messages.length > ROOM_STORAGE_MAX_MESSAGES
      ? { ...room, messages: room.messages.slice(-ROOM_STORAGE_MAX_MESSAGES) }
      : room
    const entry: StoredRoomSnapshot = { savedAt: Date.now(), seq: ++storageWriteSeq, snapshot: trimmed }
    window.sessionStorage.setItem(`${ROOM_STORAGE_PREFIX}${room.roomId}`, JSON.stringify(entry))

    const entries: Array<{ key: string; savedAt: number; seq: number }> = []
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i)
      if (!key || !key.startsWith(ROOM_STORAGE_PREFIX)) continue
      let savedAt = 0
      let seq = 0
      try {
        const parsed = JSON.parse(window.sessionStorage.getItem(key) ?? '') as Partial<StoredRoomSnapshot> | null
        if (parsed && typeof parsed === 'object') {
          if (typeof parsed.savedAt === 'number') savedAt = parsed.savedAt
          if (typeof parsed.seq === 'number') seq = parsed.seq
        }
      } catch {
        // Corrupt entry gets evicted first.
      }
      entries.push({ key, savedAt, seq })
    }
    if (entries.length > ROOM_STORAGE_LIMIT) {
      entries.sort((a, b) => a.savedAt - b.savedAt || a.seq - b.seq)
      const excess = entries.length - ROOM_STORAGE_LIMIT
      for (let i = 0; i < excess; i += 1) {
        window.sessionStorage.removeItem(entries[i]!.key)
      }
    }
  } catch {
    // Ignore SSR, private-mode, quota, or serialization errors.
  }
}

function readCachedRoom(roomId: string): RoomLiveData | undefined {
  const hit = roomSnapshotCache.get(roomId)
  if (hit) {
    roomSnapshotCache.delete(roomId)
    roomSnapshotCache.set(roomId, hit)
    return hit
  }
  const stored = readStoredRoom(roomId)
  if (!stored) return undefined
  setMemoryCachedRoom(stored)
  return stored
}

function writeCachedRoom(room: RoomLiveData): void {
  if (!room.roomId) return
  setMemoryCachedRoom(room)
  writeStoredRoom(room)
}

/** Clear only in-memory caches (simulates a page reload while keeping sessionStorage intact). */
export function clearRoomLiveMemoryCache(): void {
  roomSnapshotCache.clear()
  inflightSnapshots.clear()
  recentSnapshotFetches.clear()
}

/** Clear the in-memory and sessionStorage room snapshot caches (used by tests to isolate runs). */
export function clearRoomLiveCache(): void {
  clearRoomLiveMemoryCache()
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return
    const keys: string[] = []
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const key = window.sessionStorage.key(i)
      if (key && key.startsWith(ROOM_STORAGE_PREFIX)) keys.push(key)
    }
    for (const key of keys) window.sessionStorage.removeItem(key)
  } catch {
    // Ignore storage errors.
  }
}

/** Warm the room snapshot cache ahead of navigation, deduplicating in-flight and very recent requests. */
export function prefetchRoomSnapshot(roomId: string, options?: { includeApprovals?: boolean; sessionId?: string }): void {
  const id = roomId.trim()
  if (!id || typeof fetch !== 'function') return
  const includeApprovals = options?.includeApprovals !== false
  const sessionId = options?.sessionId?.trim() || undefined
  const key = snapshotKey(id, includeApprovals, sessionId)
  if (inflightSnapshots.has(key)) return
  const now = Date.now()
  const recent = recentSnapshotFetches.get(key)
  if (recent !== undefined && now - recent < PREFETCH_COOLDOWN_MS) return
  const suffix = includeApprovals ? '' : '?includeApprovals=0'
  const promise = roomRequest<RoomSnapshotView>(id, withSession(suffix, sessionId), { method: 'GET' })
    .then(snapshot => {
      const normalized = normalizeSnapshot(snapshot)
      writeCachedRoom(normalized)
      recentSnapshotFetches.set(key, Date.now())
      return normalized
    })
  inflightSnapshots.set(key, { promise, startedAt: now })
  void promise.catch(() => {}).finally(() => {
    if (inflightSnapshots.get(key)?.promise === promise) inflightSnapshots.delete(key)
  })
}

export interface RoomLiveData extends RoomSnapshotView {
  messages: RoomMessageView[]
  members: RoomMemberView[]
  processRequests: RoomProcessRequestView[]
}

export interface RoomLiveState {
  data?: RoomLiveData
  room?: RoomLiveData
  snapshot?: RoomLiveData
  messages: RoomMessageView[]
  members: RoomMemberView[]
  processRequests: RoomProcessRequestView[]
  /** Manual topic naming metadata keyed by effective topic id. */
  topics: Record<string, RoomTopicMeta>
  /** Whether an older history page may exist before the loaded sequence window. */
  hasMoreOlder: boolean
  /** Read the next older history page (`before=<oldest seq>`) and merge it ahead of the loaded window. */
  loadOlder: () => Promise<void>
  /** Apply a topic naming result (or a deletion with `null`) without re-reading the snapshot. */
  setTopicMeta: (topicId: string, meta: RoomTopicMeta | null) => void
  loading: boolean
  /** True while a snapshot request is in flight, including background SWR revalidation. */
  refreshing: boolean
  error?: Error
  connected: boolean
  reload: () => void
}

/** One same-origin room request. The header is accepted by the orchestrator routes but is not needed by SSE. */
async function roomRequest<T>(roomId: string, suffix: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/orchestrator/api/rooms/${encodeURIComponent(roomId)}${suffix}`, {
      ...init,
      ...(signal ? { signal } : {}),
      headers: { 'x-orchestrator-request': '1', ...init.headers },
    })
  } catch (failure) {
    if (signal?.aborted) throw failure
    throw new Error('Room request failed', { cause: failure })
  }
  const text = await response.text()
  let value: unknown
  try { value = text ? JSON.parse(text) : undefined } catch { value = undefined }
  if (!response.ok) {
    const message = value && typeof value === 'object' && 'error' in value && typeof value.error === 'string'
      ? value.error : `Room request failed (${response.status})`
    throw new Error(message)
  }
  return value as T
}

type JsonObject = Record<string, unknown>
const object = (value: unknown): JsonObject | undefined => value && typeof value === 'object' && !Array.isArray(value)
  ? value as JsonObject : undefined
const numeric = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return undefined
}
/** Event ids are numeric in the current protocol; an opaque id is still safe to send as `afterEventId`. */
const cursorOf = (value: unknown): number | string | undefined => {
  const number = numeric(value)
  return number ?? (typeof value === 'string' && value ? value : undefined)
}
const comparableCursor = (value: number | string | undefined): number | undefined => numeric(value)

function eventPayload(event: Event): unknown {
  const message = event as MessageEvent<unknown>
  if (message.data === undefined) return {}
  if (typeof message.data !== 'string') return message.data
  try { return JSON.parse(message.data) } catch { return {} }
}

/** Accept both a direct value and the common `{ data: ... }` / named wrapper used by SSE producers. */
function unwrap(value: unknown, ...keys: string[]): unknown {
  const direct = object(value)
  if (!direct) return value
  for (const key of keys) if (direct[key] !== undefined) return direct[key]
  if (direct.data !== undefined) return unwrap(direct.data, ...keys)
  return value
}

function eventCursor(payload: unknown, event: Event): number | string | undefined {
  const value = object(payload)
  // Room message `seq` is a different ordering domain from the stream's global event id. Only the stream cursor
  // fields are comparable here; using a message sequence would skip valid membership/request events.
  const explicit = value?.eventId ?? value?.event_id ?? value?.cursor ?? value?.lastEventId ?? value?.last_event_id
  const lastEventId = (event as MessageEvent<unknown>).lastEventId
  return cursorOf(explicit ?? lastEventId)
}

function requestsOf(value: unknown): RoomProcessRequestView[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    const request = object(unwrap(item, 'request', 'processRequest'))
    return request && typeof request.requestId === 'string' ? [request as RoomProcessRequestView] : []
  })
}

function requestOf(value: unknown): RoomProcessRequestView | undefined {
  const request = object(unwrap(value, 'request', 'processRequest'))
  return request && typeof request.requestId === 'string' ? request as RoomProcessRequestView : undefined
}

function resolvedId(value: unknown): string | undefined {
  const resolved = object(unwrap(value, 'request', 'processRequest'))
  const id = resolved?.requestId ?? resolved?.request_id
  return typeof id === 'string' ? id : undefined
}

/**
 * Business identity for a body-less `room_message`. History rows still merge by messageId and seq; this key only
 * collapses a second announcement that arrived without an event id.
 */
function messageBusinessKey(value: unknown): string | undefined {
  const payload = object(value)
  const message = object(unwrap(value, 'message'))
  const messageId = typeof message?.messageId === 'string' && message.messageId ? message.messageId
    : typeof payload?.messageId === 'string' && payload.messageId ? payload.messageId : undefined
  const seq = numeric(message?.seq ?? payload?.seq)
  if (!messageId && seq === undefined) return undefined
  return `message:${messageId ?? ''}#${seq ?? ''}`
}

function membersOf(value: unknown): RoomMemberView[] | undefined {
  const members = unwrap(value, 'members')
  return Array.isArray(members) ? members as RoomMemberView[] : undefined
}

function streamSnapshotOf(value: unknown): JsonObject | undefined {
  return object(unwrap(value, 'snapshot'))
}

function snapshotCursor(snapshot: RoomSnapshotView): number | string | undefined {
  return snapshot.lastEventId
}

function normalizeSnapshot(snapshot: RoomSnapshotView): RoomLiveData {
  return {
    ...snapshot,
    messages: mergeRoomMessages(snapshot.messages),
    members: snapshot.members,
    processRequests: requestsOf(snapshot.processRequests),
    topics: snapshot.topics ?? {},
  }
}

function emptyRoom(roomId: string): RoomLiveData {
  return { roomId, title: roomId, createdAt: '', createdBySessionId: '', maxAutoHops: 0, autoHops: 0,
    memberCount: 0, members: [], messages: [], viewer: { kind: 'person' }, processRequests: [], topics: {} }
}

/** Older history exists when the loaded window starts after the room's first sequence. */
function hasOlderMessages(messages: readonly RoomMessageView[]): boolean {
  if (!messages.length) return false
  let oldest = Number.POSITIVE_INFINITY
  for (const message of messages) oldest = Math.min(oldest, numeric(message.seq) ?? Number.POSITIVE_INFINITY)
  return Number.isFinite(oldest) && oldest > 1
}

/** Append the mounted Session identity so room routes enforce the same membership gate as the room index. */
function withSession(suffix: string, sessionId?: string): string {
  return sessionId ? `${suffix}${suffix.includes('?') ? '&' : '?'}sessionId=${encodeURIComponent(sessionId)}` : suffix
}

/**
 * Read one room live. A snapshot is read once per subscription/reload; SSE events mutate that last-good state.
 * Every asynchronous completion is fenced by the effect generation and an AbortController, so changing rooms or
 * unmounting cannot let an old response overwrite the new room.
 */
export function useRoomLive(input: { roomId: string; enabled?: boolean; includeApprovals?: boolean; useCache?: boolean;
  sessionId?: string }): RoomLiveState {
  const roomId = input.roomId.trim()
  const enabled = input.enabled !== false && !!roomId
  const includeApprovals = input.includeApprovals !== false
  const useCache = input.useCache === true
  const sessionId = input.sessionId?.trim() || undefined
  const initialCached = enabled && useCache ? readCachedRoom(roomId) : undefined
  const [data, setData] = useState<RoomLiveData | undefined>(initialCached)
  const [loading, setLoading] = useState(enabled && !initialCached)
  const [refreshing, setRefreshing] = useState(enabled)
  const [error, setError] = useState<Error>()
  const [connected, setConnected] = useState(false)
  const [hasMoreOlder, setHasMoreOlder] = useState(initialCached ? hasOlderMessages(initialCached.messages) : false)
  const lastGood = useRef<RoomLiveData | undefined>(initialCached)
  const generation = useRef(0)
  const olderInFlight = useRef(false)
  const refresh = useRef<() => void>(() => {})
  const reload = useCallback(() => refresh.current(), [])

  useEffect(() => {
    const currentGeneration = ++generation.current
    const controller = new AbortController()
    let active = true
    let stream: EventSource | undefined
    let historyTimer: ReturnType<typeof setTimeout> | undefined
    let snapshotInFlight = false
    let snapshotAgain = false
    let historyInFlight = false
    let historyAgain = false
    let historyAgainAfter: number | undefined
    let revision = 0
    let snapshotReads = 0
    let streamSnapshotSeen = false
    let cursor: number | string = 0
    // Business frames are deduped on their own. The snapshot cursor is not a drop threshold: 1ACP emits
    // snapshot(cursor=C) and then replays room_message / process_request / resolved with eventId<=C.
    const seenEventIds = new Set<string>()
    const seenBusinessKeys = new Set<string>()
    const queuedBusiness: Array<{ event: Event; key: string | undefined; apply: () => void }> = []

    const cached = enabled && useCache ? readCachedRoom(roomId) : undefined
    lastGood.current = cached
    setData(cached)
    setError(undefined)
    setConnected(false)
    setLoading(enabled && !cached)
    setRefreshing(enabled)
    setHasMoreOlder(cached ? hasOlderMessages(cached.messages) : false)

    const current = () => active && generation.current === currentGeneration && !controller.signal.aborted
    const commit = (next: RoomLiveData) => {
      if (!current()) return
      lastGood.current = next
      if (useCache) writeCachedRoom(next)
      setData(next)
    }
    const update = (change: (previous: RoomLiveData) => RoomLiveData) => {
      commit(change(lastGood.current ?? emptyRoom(roomId)))
    }
    const clearHistoryTimer = () => {
      clearTimeout(historyTimer)
      historyTimer = undefined
    }
    const lastSeq = () => lastGood.current?.messages.reduce((highest, message) =>
      Math.max(highest, numeric(message.seq) ?? 0), 0) ?? 0

    const loadHistory = async (afterOverride?: number) => {
      if (!current() || !enabled) return
      if (historyInFlight) { historyAgain = true; historyAgainAfter = afterOverride ?? lastSeq(); return }
      historyInFlight = true
      const after = afterOverride ?? lastSeq()
      try {
        const history = await roomRequest<{ messages?: RoomMessageView[] } | RoomMessageView[]>(roomId,
          withSession(`/messages?after=${encodeURIComponent(String(after))}`, sessionId), { method: 'GET' }, controller.signal)
        if (!current()) return
        const messages = Array.isArray(history) ? history : history.messages
        const previousLastSeq = lastSeq()
        update(previous => ({ ...previous, messages: mergeRoomMessages(previous.messages, messages) }))
        if (Array.isArray(messages) && messages.some(message => (numeric(message.seq) ?? 0) > previousLastSeq)) {
          notifyRoomActivity(roomId)
        }
        setError(undefined)
      } catch (failure) {
        if (!current()) return
        setError(failure instanceof Error ? failure : new Error(String(failure)))
      } finally {
        historyInFlight = false
        if (current() && historyAgain) {
          historyAgain = false
          const after = historyAgainAfter
          historyAgainAfter = undefined
          // A message arrived while the previous read was in flight: run one follow-up read, never overlap requests.
          void loadHistory(after)
        }
      }
    }

    const scheduleHistory = () => {
      if (!current()) return
      clearHistoryTimer()
      historyTimer = setTimeout(() => { historyTimer = undefined; void loadHistory() }, ROOM_HISTORY_DEBOUNCE_MS)
    }

    const loadSnapshot = async () => {
      if (!current() || !enabled) return
      if (snapshotInFlight) { snapshotAgain = true; return }
      snapshotInFlight = true
      setRefreshing(true)
      snapshotReads += 1
      const startedAtRevision = revision
      try {
        const suffix = includeApprovals ? '' : '?includeApprovals=0'
        const cacheKey = snapshotKey(roomId, includeApprovals, sessionId)
        const inflight = snapshotReads === 1 ? inflightSnapshots.get(cacheKey) : undefined
        const normalized = inflight
          ? await inflight.promise
          : normalizeSnapshot(await roomRequest<RoomSnapshotView>(roomId, withSession(suffix, sessionId), { method: 'GET' }, controller.signal))
        if (!inflight) recentSnapshotFetches.set(cacheKey, Date.now())
        if (!current()) return
        // Events accepted during a resync are newer than the snapshot response. Keep them and read once more rather
        // than rolling members/hops/requests back to the older response.
        if (startedAtRevision !== revision) { snapshotAgain = true; return }
        const snapshotWatermark = snapshotCursor(normalized)
        const currentCursor = comparableCursor(cursor)
        const nextCursor = comparableCursor(snapshotWatermark)
        if (currentCursor !== undefined && nextCursor !== undefined && nextCursor < currentCursor) {
          snapshotAgain = true
          return
        }
        // REST snapshots currently have no global cursor. Never invent one from room-local message sequences: the
        // SSE `snapshot` frame supplies the membership watermark, and until then the stream starts at zero.
        // That watermark must not drop replayed business frames; those are deduped separately.
        if (snapshotWatermark !== undefined) cursor = snapshotWatermark
        commit(normalized)
        setHasMoreOlder(hasOlderMessages(normalized.messages))
        setError(undefined)
        // A resync may repair a missed message announcement. Re-read complete history after the authoritative
        // snapshot; ordinary room_message events still use the incremental `after=<lastSeq>` path.
        if (snapshotReads > 1) void loadHistory(0)
      } catch (failure) {
        if (!current()) return
        setError(failure instanceof Error ? failure : new Error(String(failure)))
      } finally {
        snapshotInFlight = false
        if (current()) {
          setLoading(false)
          if (snapshotAgain) {
            snapshotAgain = false
            void loadSnapshot()
          } else {
            setRefreshing(false)
          }
        }
      }
    }

    const openStream = () => {
      if (!current() || stream || typeof EventSource !== 'function') return
      try {
        const source = new EventSource(`/orchestrator/api/rooms/${encodeURIComponent(roomId)}/events${withSession(`?afterEventId=${encodeURIComponent(String(cursor))}`, sessionId)}`)
        stream = source
        const accept = (event: Event, initialSnapshot = false) => {
          if (!current()) return false
          const marker = eventCursor(eventPayload(event), event)
          if (marker !== undefined) {
            const before = comparableCursor(cursor)
            const next = comparableCursor(marker)
            if (!initialSnapshot && before !== undefined && next !== undefined && next <= before) return false
            cursor = marker
          }
          revision += 1
          return true
        }
        // Membership, hops, and resync stay behind the snapshot watermark so an older `room_members` replay cannot
        // undo the snapshot. Business frames do not: after snapshot(cursor=C), eventId<=C is still applied.
        const acceptLive = (event: Event) => streamSnapshotSeen && accept(event)
        /** Dedupe one business frame by event id, or by business key when the frame has no event id. Never by cursor. */
        const takeBusiness = (event: Event, key: string | undefined): boolean => {
          if (!current()) return false
          const marker = eventCursor(eventPayload(event), event)
          if (marker !== undefined) {
            const id = String(marker)
            if (seenEventIds.has(id)) return false
            seenEventIds.add(id)
            const next = comparableCursor(marker)
            const before = comparableCursor(cursor)
            // Advance the membership watermark only forward. A replay at or below the snapshot cursor still applies.
            if (next !== undefined && (before === undefined || next > before)) cursor = marker
          } else if (key && seenBusinessKeys.has(key)) return false
          if (key) seenBusinessKeys.add(key)
          revision += 1
          return true
        }
        const enqueueOrApply = (event: Event, key: string | undefined, apply: () => void) => {
          if (!current()) return
          // Frames that arrive before the first snapshot are held, then applied after members/hops/cursor update.
          // They must not be dropped, and they must not roll the membership watermark backwards.
          if (!streamSnapshotSeen) { queuedBusiness.push({ event, key, apply }); return }
          if (!takeBusiness(event, key)) return
          apply()
        }
        const flushQueuedBusiness = () => {
          const queued = queuedBusiness.splice(0)
          for (const item of queued) {
            if (!takeBusiness(item.event, item.key)) continue
            item.apply()
          }
        }
        const applySnapshot = (event: Event) => {
          if (!accept(event, !streamSnapshotSeen)) return
          streamSnapshotSeen = true
          const snapshot = streamSnapshotOf(eventPayload(event))
          if (snapshot) {
            update(previous => {
              const members = membersOf(snapshot)
              const hops = numeric(snapshot.autoHops ?? snapshot.hops)
              const maxHops = numeric(snapshot.maxAutoHops)
              const memberCount = numeric(snapshot.memberCount) ?? members?.length
              const messages = Array.isArray(snapshot.messages)
                ? mergeRoomMessages(previous.messages, snapshot.messages as RoomMessageView[]) : previous.messages
              const topics = object(snapshot.topics)
              return { ...previous,
                ...members ? { members, ...memberCount !== undefined ? { memberCount } : {} } : {},
                ...hops !== undefined ? { autoHops: hops } : {},
                ...maxHops !== undefined ? { maxAutoHops: maxHops } : {},
                ...snapshot.processRequests !== undefined ? { processRequests: requestsOf(snapshot.processRequests) } : {},
                ...topics ? { topics: topics as Record<string, RoomTopicMeta> } : {},
                messages,
              }
            })
            setError(undefined)
            setLoading(false)
          }
          flushQueuedBusiness()
        }
        const applyMembers = (event: Event) => {
          if (!acceptLive(event)) return
          const members = membersOf(eventPayload(event))
          if (!members) return
          update(previous => ({ ...previous, members, memberCount: members.length }))
        }
        const applyMessage = (event: Event) => {
          const payload = eventPayload(event)
          enqueueOrApply(event, messageBusinessKey(payload), () => {
            notifyRoomActivity(roomId)
            scheduleHistory()
          })
        }
        const applyWake = (event: Event) => {
          if (!acceptLive(event)) return
          const payload = object(eventPayload(event))
          const hops = numeric(payload?.autoHops ?? payload?.hops ?? payload)
          if (hops !== undefined) update(previous => ({ ...previous, autoHops: hops }))
        }
        const applyRequest = (event: Event) => {
          const payload = eventPayload(event)
          const request = requestOf(payload)
          if (!request) return
          enqueueOrApply(event, `request:${request.requestId}`, () => {
            update(previous => ({ ...previous,
              processRequests: [...previous.processRequests.filter(item => item.requestId !== request.requestId), request] }))
          })
        }
        const resolveRequest = (event: Event) => {
          const payload = eventPayload(event)
          const requestId = resolvedId(payload)
          if (!requestId) return
          enqueueOrApply(event, `resolved:${requestId}`, () => {
            update(previous => ({ ...previous,
              processRequests: previous.processRequests.filter(item => item.requestId !== requestId) }))
          })
        }
        source.addEventListener('snapshot', applySnapshot)
        source.addEventListener('room_members', applyMembers)
        source.addEventListener('room_message', applyMessage)
        source.addEventListener('room_wake', applyWake)
        source.addEventListener('process_request', applyRequest)
        source.addEventListener('process_request_resolved', resolveRequest)
        source.addEventListener('resync_required', (event: Event) => { if (acceptLive(event)) void loadSnapshot() })
        source.onopen = () => { if (current()) setConnected(true) }
        source.onerror = () => { if (current()) setConnected(false) }
      } catch {
        if (current()) setConnected(false)
      }
    }

    refresh.current = () => {
      if (!current() || !enabled) return
      clearHistoryTimer()
      void loadSnapshot()
    }

    if (enabled) {
      void loadSnapshot().finally(openStream)
    }

    return () => {
      if (!active) return
      active = false
      generation.current += 1
      controller.abort()
      clearHistoryTimer()
      snapshotInFlight = false
      historyInFlight = false
      snapshotAgain = false
      historyAgain = false
      historyAgainAfter = undefined
      queuedBusiness.length = 0
      refresh.current = () => {}
      stream?.close()
      stream = undefined
      setConnected(false)
    }
  }, [enabled, roomId, includeApprovals, useCache, sessionId])

  const loadOlder = useCallback(async () => {
    if (!enabled || olderInFlight.current) return
    const previous = lastGood.current
    if (!previous || previous.roomId !== roomId) return
    let oldest = Number.POSITIVE_INFINITY
    for (const message of previous.messages) oldest = Math.min(oldest, numeric(message.seq) ?? Number.POSITIVE_INFINITY)
    if (!Number.isFinite(oldest) || oldest <= 1) {
      setHasMoreOlder(false)
      return
    }
    olderInFlight.current = true
    try {
      const page = await roomRequest<{ messages?: RoomMessageView[] } | RoomMessageView[]>(roomId,
        withSession(`/messages?before=${encodeURIComponent(String(oldest))}`, sessionId), { method: 'GET' })
      const messages = Array.isArray(page) ? page : page.messages ?? []
      const latest = lastGood.current
      if (!latest || latest.roomId !== roomId) return
      const merged = mergeRoomMessages(latest.messages, messages)
      const next: RoomLiveData = { ...latest, messages: merged }
      lastGood.current = next
      if (useCache) writeCachedRoom(next)
      setData(next)
      setHasMoreOlder(messages.length > 0 && hasOlderMessages(merged))
      setError(undefined)
    } catch (failure) {
      setError(failure instanceof Error ? failure : new Error(String(failure)))
    } finally {
      olderInFlight.current = false
    }
  }, [enabled, roomId, sessionId, useCache])

  const setTopicMeta = useCallback((topicId: string, meta: RoomTopicMeta | null) => {
    const previous = lastGood.current
    if (!previous || previous.roomId !== roomId) return
    const topics = { ...(previous.topics ?? {}) }
    if (meta) topics[topicId] = meta
    else delete topics[topicId]
    const next: RoomLiveData = { ...previous, topics }
    lastGood.current = next
    if (useCache) writeCachedRoom(next)
    setData(next)
  }, [roomId, useCache])

  // Do not paint the previous room during the render before the new effect has cleared it.
  const visible = enabled && data?.roomId === roomId ? data : undefined
  return { data: visible, room: visible, snapshot: visible, messages: visible?.messages ?? [], members: visible?.members ?? [],
    processRequests: visible?.processRequests ?? [], topics: visible?.topics ?? {}, hasMoreOlder: enabled && hasMoreOlder,
    loadOlder, setTopicMeta, loading: enabled && loading, refreshing: enabled && refreshing, ...error ? { error } : {},
    connected: enabled && connected, reload }
}
