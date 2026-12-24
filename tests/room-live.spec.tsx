// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RoomMemberView, RoomMessageView, RoomSnapshotView } from '../src/app/api.ts'
import {
  clearRoomLiveCache,
  clearRoomLiveMemoryCache,
  prefetchRoomSnapshot,
  ROOM_HISTORY_DEBOUNCE_MS,
  ROOM_STORAGE_PREFIX,
  useRoomLive,
  type RoomLiveState,
} from '../src/client/room-live.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const person: RoomMemberView = { kind: 'person', name: 'You' }
const lead: RoomMemberView = { kind: 'session', sessionId: 'superagent-lead', superagentId: 'lead', name: 'Lead' }
const writer: RoomMemberView = { kind: 'session', sessionId: 'superagent-writer', superagentId: 'writer', name: 'Writer' }

function message(seq: number, text = `message ${seq}`, overrides: Partial<RoomMessageView> = {}): RoomMessageView {
  return { messageId: `m${seq}`, seq, roomId: 'r1', sender: seq === 1 ? person : lead, text,
    createdAt: `2026-12-12T10:00:0${seq}.000Z`, ...overrides }
}

function snapshot(overrides: Partial<RoomSnapshotView> = {}): RoomSnapshotView {
  return { roomId: 'r1', title: 'Room one', createdAt: '2026-12-12T10:00:00.000Z', createdBySessionId: 'superagent-lead',
    maxAutoHops: 3, autoHops: 0, memberCount: 2, members: [person, lead], messages: [message(1), message(2)],
    viewer: person, processRequests: [], ...overrides }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

class FakeSource {
  static all: FakeSource[] = []
  closed = false
  onopen?: () => void
  onerror?: () => void
  private readonly handlers = new Map<string, Set<EventListener>>()
  constructor(readonly url: string) { FakeSource.all.push(this) }
  addEventListener(name: string, handler: EventListener) {
    const listeners = this.handlers.get(name) ?? new Set<EventListener>()
    listeners.add(handler)
    this.handlers.set(name, listeners)
  }
  close() { this.closed = true }
  open() { this.onopen?.() }
  emit(name: string, data: unknown = {}, lastEventId: number | string = '') {
    const event = new MessageEvent(name, { data: JSON.stringify(data), lastEventId: String(lastEventId) })
    for (const handler of [...(this.handlers.get(name) ?? [])]) handler(event)
  }
}

const roots: Root[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  clearRoomLiveCache()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function mount(initial: { roomId?: string; enabled?: boolean; includeApprovals?: boolean; useCache?: boolean; handshake?: false | { eventId?: number; cursor?: number } } = {}) {
  let props = {
    roomId: initial.roomId ?? 'r1',
    enabled: initial.enabled ?? true,
    includeApprovals: initial.includeApprovals,
    useCache: initial.useCache,
  }
  let shown!: RoomLiveState
  function Harness() { shown = useRoomLive(props); return null }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  const render = async () => { await act(async () => { root.render(<Harness />) }) }
  await render()
  // The real upstream stream opens with a partial snapshot (members/hops/global cursor, no messages), then replays
  // business frames whose ids are <= that cursor. The handshake only sets the membership watermark.
  const source = FakeSource.all.at(-1)
  if (source && !source.closed && initial.handshake !== false) {
    const eventId = initial.handshake?.eventId ?? 2
    const cursor = initial.handshake?.cursor ?? eventId
    await act(async () => { source.emit('snapshot', { eventId, cursor }, eventId) })
  }
  return { get shown() { return shown }, rerender: async (next: Partial<typeof props>) => { props = { ...props, ...next }; await render() },
    unmount: () => { act(() => root.unmount()); container.remove() } }
}

function serve(initial = snapshot(), history: RoomMessageView[] = []) {
  const state = { snapshot: initial, history }
  const requests: { url: string; init?: RequestInit }[] = []
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init })
    const path = new URL(String(url), 'http://127.0.0.1').pathname
    if (path === '/orchestrator/api/rooms/r1') return Response.json(state.snapshot)
    if (path === '/orchestrator/api/rooms/r1/messages') return Response.json({ messages: state.history })
    return Response.json({ error: `Unexpected ${path}` }, { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', FakeSource)
  FakeSource.all = []
  return { state, requests, fetchMock }
}

const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }) })

describe('useRoomLive', () => {
  it('reads one snapshot, opens one SSE stream, stays request-free for six seconds, and closes on unmount', async () => {
    const { requests } = serve()
    const view = await mount()
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe('/orchestrator/api/rooms/r1')
    expect(FakeSource.all).toHaveLength(1)
    expect(FakeSource.all[0]!.url).toBe('/orchestrator/api/rooms/r1/events?afterEventId=0')
    expect(view.shown.data?.title).toBe('Room one')
    await advance(6000)
    expect(requests).toHaveLength(1)
    expect(FakeSource.all).toHaveLength(1)
    view.unmount()
    expect(FakeSource.all[0]!.closed).toBe(true)
  })

  it('debounces a room_message burst into one history read and merges by message id and sequence', async () => {
    const { requests, state } = serve(snapshot(), [message(2, 'updated duplicate'), message(4), message(3)])
    const view = await mount()
    const source = FakeSource.all[0]!
    for (const id of [3, 4, 5]) await act(async () => { source.emit('room_message', { eventId: id, messageId: `m${id}` }, id) })
    expect(requests).toHaveLength(1)
    await advance(200)
    expect(requests).toHaveLength(2)
    expect(requests[1]!.url).toBe('/orchestrator/api/rooms/r1/messages?after=2')
    expect(view.shown.messages.map(item => item.messageId)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(view.shown.messages.find(item => item.messageId === 'm2')?.text).toBe('updated duplicate')
    state.history = []
    await advance(6000)
    expect(requests).toHaveLength(2)
  })

  it('replaces the whole member list and ignores an older replay after the stream snapshot', async () => {
    serve()
    const view = await mount()
    const source = FakeSource.all[0]!
    // A replay at or below the initial snapshot cursor cannot put a different roster in place.
    await act(async () => { source.emit('room_members', { eventId: 1, members: [writer] }, 1) })
    expect(view.shown.members).toEqual([person, lead])
    await act(async () => { source.emit('snapshot', { eventId: 10, cursor: 10, members: [writer], autoHops: 2 }, 10) })
    expect(view.shown.members).toEqual([writer])
    expect(view.shown.data?.memberCount).toBe(1)
    expect(view.shown.messages.map(item => item.messageId)).toEqual(['m1', 'm2'])
    await act(async () => { source.emit('room_members', { eventId: 11, members: [lead] }, 11) })
    expect(view.shown.members).toEqual([lead])
    expect(view.shown.data?.memberCount).toBe(1)
    // A replay older than the stream snapshot's global cursor cannot put removed members back.
    await act(async () => { source.emit('room_members', { eventId: 9, members: [person, lead] }, 9) })
    expect(view.shown.members).toEqual([lead])
  })

  it('upserts process requests and removes exactly the resolved request id', async () => {
    serve(snapshot({ processRequests: [{ requestId: 'r1', kind: 'question' }] }))
    const view = await mount()
    const source = FakeSource.all[0]!
    await act(async () => { source.emit('process_request', { eventId: 3, request: { requestId: 'r2', kind: 'question' } }, 3) })
    expect(view.shown.processRequests.map(item => item.requestId)).toEqual(['r1', 'r2'])
    await act(async () => { source.emit('process_request', { eventId: 4, request: { requestId: 'r2', kind: 'question', question: 'Updated?' } }, 4) })
    expect(view.shown.processRequests).toHaveLength(2)
    expect(view.shown.processRequests.find(item => item.requestId === 'r2')?.question).toBe('Updated?')
    await act(async () => { source.emit('process_request_resolved', { eventId: 5, requestId: 'r1' }, 5) })
    expect(view.shown.processRequests.map(item => item.requestId)).toEqual(['r2'])
    await act(async () => { source.emit('process_request_resolved', { eventId: 6, request: { requestId: 'r2' } }, 6) })
    expect(view.shown.processRequests).toEqual([])
  })

  it('pulls history for room_message replays at or below the snapshot cursor', async () => {
    const { requests } = serve(snapshot(), [message(2, 'from replay'), message(3)])
    const view = await mount()
    const source = FakeSource.all[0]!
    await act(async () => {
      source.emit('room_message', { eventId: 1, messageId: 'm1', seq: 1 }, 1)
      source.emit('room_message', { eventId: 2, messageId: 'm2', seq: 2 }, 2)
    })
    expect(requests).toHaveLength(1)
    await advance(ROOM_HISTORY_DEBOUNCE_MS)
    expect(requests).toHaveLength(2)
    expect(requests[1]!.url).toBe('/orchestrator/api/rooms/r1/messages?after=2')
    expect(view.shown.messages.map(item => item.messageId)).toEqual(['m1', 'm2', 'm3'])
    expect(view.shown.messages.find(item => item.messageId === 'm2')?.text).toBe('from replay')
    await act(async () => { source.emit('room_message', { eventId: 2, messageId: 'm2', seq: 2 }, 2) })
    await advance(ROOM_HISTORY_DEBOUNCE_MS)
    expect(requests).toHaveLength(2)
  })

  it('upserts a process_request replayed with the snapshot event id', async () => {
    serve(snapshot({ processRequests: [] }))
    const view = await mount({ handshake: { eventId: 1, cursor: 1 } })
    const source = FakeSource.all[0]!
    await act(async () => { source.emit('process_request', { eventId: 1, request: { requestId: 'r1', kind: 'question', question: 'Ship it?' } }, 1) })
    expect(view.shown.processRequests).toEqual([{ requestId: 'r1', kind: 'question', question: 'Ship it?' }])
    await act(async () => { source.emit('process_request', { eventId: 1, request: { requestId: 'r1', kind: 'question', question: 'Again?' } }, 1) })
    expect(view.shown.processRequests.find(item => item.requestId === 'r1')?.question).toBe('Ship it?')
  })

  it('applies a replayed request and its resolve when both ids are <= the snapshot cursor', async () => {
    serve()
    const view = await mount()
    const source = FakeSource.all[0]!
    await act(async () => { source.emit('process_request', { eventId: 1, request: { requestId: 'r9', kind: 'permission' } }, 1) })
    expect(view.shown.processRequests.map(item => item.requestId)).toEqual(['r9'])
    await act(async () => { source.emit('process_request_resolved', { eventId: 2, requestId: 'r9' }, 2) })
    expect(view.shown.processRequests).toEqual([])
  })

  it('flushes business frames that arrived before the snapshot without rolling members back', async () => {
    serve()
    const view = await mount({ handshake: false })
    const source = FakeSource.all[0]!
    await act(async () => {
      source.emit('process_request', { eventId: 1, request: { requestId: 'early', kind: 'question' } }, 1)
      source.emit('room_members', { eventId: 1, members: [writer] }, 1)
    })
    expect(view.shown.processRequests).toEqual([])
    expect(view.shown.members).toEqual([person, lead])
    await act(async () => { source.emit('snapshot', { eventId: 1, cursor: 1, members: [lead] }, 1) })
    expect(view.shown.members).toEqual([lead])
    expect(view.shown.processRequests.map(item => item.requestId)).toEqual(['early'])
  })

  it('keeps the resynced roster and still applies an unseen business replay', async () => {
    const { state, requests } = serve()
    const view = await mount()
    state.snapshot = snapshot({ title: 'Resynced', autoHops: 2, members: [writer], memberCount: 1, messages: [message(1)] })
    state.history = [message(1)]
    await act(async () => { FakeSource.all[0]!.emit('resync_required', { eventId: 4 }, 4) })
    expect(view.shown.data?.title).toBe('Resynced')
    expect(view.shown.members).toEqual([writer])
    expect(requests.some(item => item.url === '/orchestrator/api/rooms/r1/messages?after=0')).toBe(true)
    await act(async () => { FakeSource.all[0]!.emit('room_members', { eventId: 1, members: [person, lead] }, 1) })
    expect(view.shown.members).toEqual([writer])
    state.history = [message(4)]
    await act(async () => { FakeSource.all[0]!.emit('room_message', { eventId: 2, messageId: 'm4', seq: 4 }, 2) })
    await advance(ROOM_HISTORY_DEBOUNCE_MS)
    expect(requests.some(item => item.url === '/orchestrator/api/rooms/r1/messages?after=1')).toBe(true)
    expect(view.shown.messages.map(item => item.messageId)).toEqual(['m1', 'm4'])
    expect(FakeSource.all).toHaveLength(1)
  })

  it('updates wake hops without refetching the room', async () => {
    const { requests } = serve()
    const view = await mount()
    await act(async () => { FakeSource.all[0]!.emit('room_wake', { eventId: 3, autoHops: 2 }, 3) })
    expect(view.shown.data?.autoHops).toBe(2)
    expect(requests).toHaveLength(1)
  })

  it('reloads the snapshot on resync_required without opening a second stream', async () => {
    const { state, requests } = serve()
    const view = await mount()
    state.snapshot = snapshot({ title: 'Resynced', autoHops: 2, members: [writer], memberCount: 1 })
    await act(async () => { FakeSource.all[0]!.emit('resync_required', { eventId: 3 }, 3) })
    expect(requests).toHaveLength(3)
    expect(requests[1]!.url).toBe('/orchestrator/api/rooms/r1')
    expect(requests[2]!.url).toBe('/orchestrator/api/rooms/r1/messages?after=0')
    expect(view.shown.data?.title).toBe('Resynced')
    expect(view.shown.data?.autoHops).toBe(2)
    expect(view.shown.members).toEqual([writer])
    expect(FakeSource.all).toHaveLength(1)
  })

  it('discards a late history response from the previous room', async () => {
    const oldHistory = deferred<Response>()
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url), 'http://127.0.0.1').pathname
      requests.push(path)
      if (path === '/orchestrator/api/rooms/r1') return Response.json(snapshot())
      if (path === '/orchestrator/api/rooms/r1/messages') return oldHistory.promise
      if (path === '/orchestrator/api/rooms/r2') return Response.json(snapshot({ roomId: 'r2', title: 'Room two', messages: [] }))
      return Response.json({ error: 'Unexpected' }, { status: 404 })
    }))
    vi.stubGlobal('EventSource', FakeSource)
    FakeSource.all = []
    const view = await mount({ roomId: 'r1' })
    await act(async () => { FakeSource.all[0]!.emit('room_message', { eventId: 3, messageId: 'm3' }, 3) })
    await advance(ROOM_HISTORY_DEBOUNCE_MS)
    expect(requests).toContain('/orchestrator/api/rooms/r1/messages')
    await view.rerender({ roomId: 'r2' })
    expect(view.shown.data?.roomId).toBe('r2')
    expect(FakeSource.all[0]!.closed).toBe(true)
    expect(FakeSource.all[1]!.url).toBe('/orchestrator/api/rooms/r2/events?afterEventId=0')
    await act(async () => { oldHistory.resolve(Response.json({ messages: [message(3, 'stale')] })) })
    expect(view.shown.data?.roomId).toBe('r2')
    expect(view.shown.messages).toEqual([])
  })

  it('serializes history reads and runs one follow-up when a message arrives in flight', async () => {
    const first = deferred<Response>()
    const requests: string[] = []
    let active = 0
    let maxActive = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url), 'http://127.0.0.1').pathname
      requests.push(path)
      if (path === '/orchestrator/api/rooms/r1') return Response.json(snapshot())
      if (path === '/orchestrator/api/rooms/r1/messages') {
        active += 1
        maxActive = Math.max(maxActive, active)
        try {
          if (requests.filter(item => item.endsWith('/messages')).length === 1) return await first.promise
          return Response.json({ messages: [message(3), message(4)] })
        } finally { active -= 1 }
      }
      return Response.json({ error: 'Unexpected' }, { status: 404 })
    }))
    vi.stubGlobal('EventSource', FakeSource)
    FakeSource.all = []
    const view = await mount()
    const source = FakeSource.all[0]!
    await act(async () => { source.emit('room_message', { eventId: 3, messageId: 'm3' }, 3) })
    await advance(ROOM_HISTORY_DEBOUNCE_MS)
    await act(async () => { source.emit('room_message', { eventId: 4, messageId: 'm4' }, 4) })
    await advance(ROOM_HISTORY_DEBOUNCE_MS)
    expect(requests.filter(item => item.endsWith('/messages'))).toHaveLength(1)
    await act(async () => { first.resolve(Response.json({ messages: [message(3)] })) })
    expect(requests.filter(item => item.endsWith('/messages'))).toHaveLength(2)
    expect(maxActive).toBe(1)
    expect(view.shown.messages.map(item => item.messageId)).toEqual(['m1', 'm2', 'm3', 'm4'])
  })

  it('keeps the last good messages when a history read fails', async () => {
    const { fetchMock } = serve()
    const view = await mount()
    fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    await act(async () => { FakeSource.all[0]!.emit('room_message', { eventId: 3, messageId: 'm3' }, 3) })
    await advance(ROOM_HISTORY_DEBOUNCE_MS)
    expect(view.shown.error).toBeInstanceOf(Error)
    expect(view.shown.messages.map(item => item.messageId)).toEqual(['m1', 'm2'])
  })

  it('does not start a request or stream while disabled', async () => {
    const { requests } = serve()
    const view = await mount({ enabled: false })
    await advance(6000)
    expect(requests).toEqual([])
    expect(FakeSource.all).toEqual([])
    expect(view.shown.loading).toBe(false)
    await view.rerender({ enabled: true })
    expect(requests).toHaveLength(1)
    expect(FakeSource.all).toHaveLength(1)
  })

  it('persists cached room snapshots to sessionStorage (capped to 80 messages) and paints immediately after a memory clear', async () => {
    const manyMessages = Array.from({ length: 95 }, (_, index) => message(index + 1, `msg-${index + 1}`))
    serve(snapshot({ title: 'Cached Room', messages: manyMessages }))
    const first = await mount({ useCache: true })
    expect(first.shown.messages).toHaveLength(95)
    first.unmount()

    // Simulate a full page reload: clear in-memory caches while keeping sessionStorage intact.
    clearRoomLiveMemoryCache()
    const rawStored = window.sessionStorage.getItem(`${ROOM_STORAGE_PREFIX}r1`)
    expect(rawStored).not.toBeNull()
    const parsed = JSON.parse(rawStored!) as { snapshot: { messages: RoomMessageView[] } }
    expect(parsed.snapshot.messages).toHaveLength(80)
    expect(parsed.snapshot.messages[0]!.seq).toBe(16)
    expect(parsed.snapshot.messages.at(-1)!.seq).toBe(95)

    // Mount again with a pending network refresh: frame 0 must already have cached data and loading=false.
    const refreshGate = deferred<Response>()
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      requests.push(String(url))
      return refreshGate.promise
    }))
    vi.stubGlobal('EventSource', FakeSource)
    FakeSource.all = []

    const reloaded = await mount({ useCache: true, handshake: false })
    expect(requests).toHaveLength(1)
    expect(reloaded.shown.loading).toBe(false)
    expect(reloaded.shown.refreshing).toBe(true)
    expect(reloaded.shown.data?.title).toBe('Cached Room')
    expect(reloaded.shown.messages).toHaveLength(80)

    await act(async () => {
      refreshGate.resolve(Response.json(snapshot({ title: 'Fresh Room', messages: [message(96, 'latest')] })))
    })
    expect(reloaded.shown.refreshing).toBe(false)
    expect(reloaded.shown.data?.title).toBe('Fresh Room')
    expect(reloaded.shown.messages.map(item => item.messageId)).toEqual(['m96'])
  })

  it('deduplicates an in-flight prefetchRoomSnapshot with useRoomLive into a single network request', async () => {
    const gate = deferred<Response>()
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
      requests.push(String(url))
      return gate.promise
    }))
    vi.stubGlobal('EventSource', FakeSource)
    FakeSource.all = []

    prefetchRoomSnapshot('r1', { includeApprovals: false })
    // Duplicate prefetch while in-flight must be ignored.
    prefetchRoomSnapshot('r1', { includeApprovals: false })
    expect(requests).toEqual(['/orchestrator/api/rooms/r1?includeApprovals=0'])

    const view = await mount({ roomId: 'r1', includeApprovals: false, useCache: true, handshake: false })
    expect(requests).toHaveLength(1)
    expect(view.shown.loading).toBe(true)

    await act(async () => {
      gate.resolve(Response.json(snapshot({ title: 'Prefetched Room' })))
    })
    expect(requests).toHaveLength(1)
    expect(view.shown.loading).toBe(false)
    expect(view.shown.data?.title).toBe('Prefetched Room')

    // A prefetch immediately after completion (< 2000ms) is skipped.
    prefetchRoomSnapshot('r1', { includeApprovals: false })
    expect(requests).toHaveLength(1)
  })

  it('clearRoomLiveCache clears both in-memory and sessionStorage room entries without touching unrelated keys', async () => {
    window.sessionStorage.setItem('unrelated.key', 'keep-me')
    serve(snapshot({ title: 'Temp Room' }))
    const view = await mount({ useCache: true })
    view.unmount()
    expect(window.sessionStorage.getItem(`${ROOM_STORAGE_PREFIX}r1`)).not.toBeNull()

    clearRoomLiveCache()
    expect(window.sessionStorage.getItem(`${ROOM_STORAGE_PREFIX}r1`)).toBeNull()
    expect(window.sessionStorage.getItem('unrelated.key')).toBe('keep-me')

    const pending = deferred<Response>()
    vi.stubGlobal('fetch', vi.fn(() => pending.promise))
    vi.stubGlobal('EventSource', FakeSource)
    FakeSource.all = []
    const fresh = await mount({ useCache: true, handshake: false })
    expect(fresh.shown.data).toBeUndefined()
    expect(fresh.shown.loading).toBe(true)
    window.sessionStorage.removeItem('unrelated.key')
  })

  it('keeps snapshot topic metadata and applies a renaming result locally', async () => {
    serve(snapshot({ topics: { m1: { title: '手动标题', titleSource: 'manual', updatedAt: '2026-12-12T10:00:00.000Z' } } }))
    const view = await mount()
    expect(view.shown.topics.m1?.title).toBe('手动标题')

    await act(async () => { view.shown.setTopicMeta('m1', null) })
    expect(view.shown.topics.m1).toBeUndefined()
    await act(async () => {
      view.shown.setTopicMeta('m2', { title: '新命名', titleSource: 'manual', updatedAt: '2026-12-12T10:01:00.000Z' })
    })
    expect(view.shown.topics.m2?.title).toBe('新命名')
  })

  it('loadOlder reads before the oldest loaded sequence and merges the older page ahead', async () => {
    const { requests } = serve(
      snapshot({ messages: [message(50, 'newer'), message(51, 'newest')] }),
      [message(1, 'oldest'), message(2, 'older')],
    )
    const view = await mount()
    expect(view.shown.hasMoreOlder).toBe(true)

    await act(async () => { await view.shown.loadOlder() })
    expect(requests.some(request => request.url.includes('/rooms/r1/messages?before=50'))).toBe(true)
    expect(view.shown.messages.map(item => item.seq)).toEqual([1, 2, 50, 51])
    expect(view.shown.hasMoreOlder).toBe(false)
  })
})
