import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  WorkbenchClient, WorkbenchHttpError, WorkbenchUnavailableError,
  type RoomEvent, type RoomHistoryPage, type RoomMessage, type RoomPostResult, type RoomSnapshot, type RoomView,
  type WorkbenchClientOptions,
} from '../src/app/workbench-client.ts'

type Call = { url: string; init: RequestInit }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function transport(reply: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = []
  const stub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const sent = init ?? {}
    calls.push({ url, init: sent })
    return await reply(url, sent)
  }) as unknown as typeof fetch
  return { stub, calls }
}

const client = (stub: typeof fetch, options: Partial<WorkbenchClientOptions> = {}) => new WorkbenchClient({
  baseUrl: 'http://gw.test:36814', fetch: stub, readConfig: false, env: {}, ...options,
})
const headersOf = (call: Call): Record<string, string> => (call.init.headers ?? {}) as Record<string, string>
const bodyOf = (call: Call): Record<string, unknown> => JSON.parse(String(call.init.body)) as Record<string, unknown>
const rejection = (run: Promise<unknown>): Promise<unknown> => run.catch((error: unknown) => error)
const rpc = (result: unknown) => json(200, { jsonrpc: '2.0', id: 1, result })

const alice = { sessionId: 'alice', host: 'dsh-local' }
const bob = { sessionId: 'bob', host: 'dsh-local' }
const message: RoomMessage = {
  seq: 7,
  messageId: 'message-7',
  fromSessionId: 'alice',
  fromHost: 'dsh-local',
  text: '@bob please review',
  mentions: ['bob'],
  createdAt: '2026-12-12T11:00:00.000Z',
  authorKind: 'agent',
  wake: 'scheduled',
}
const room: RoomView = {
  roomId: 'room-1',
  title: 'Review room',
  createdAt: '2026-12-12T10:59:00.000Z',
  createdBySessionId: 'alice',
  maxAutoHops: 8,
  autoHops: 0,
  memberCount: 2,
  members: [
    { ...alice, joinedAt: '2026-12-12T10:59:00.000Z', presence: 'not_tracked' },
    { ...bob, joinedAt: '2026-12-12T10:59:00.000Z', presence: 'not_tracked' },
  ],
}
const snapshot: RoomSnapshot = { ...room, messages: [message] }
const posted: RoomPostResult = { ...message, roomId: room.roomId, replayed: false }
const history: RoomHistoryPage = { roomId: room.roomId, messages: [message], autoHops: 0, maxAutoHops: 8 }

/** A fetch that never answers until its signal aborts, like a gateway that accepted TCP and stalled. */
function hanging(): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
  })) as unknown as typeof fetch
}

describe('WorkbenchClient room RPCs', () => {
  it('sends the exact private RPC shapes without SuperAgent or Workbench auth headers', async () => {
    const replies = [rpc(room), rpc(room), rpc(room), rpc(room), rpc(posted), rpc(history), rpc(history)]
    let index = 0
    const { stub, calls } = transport(() => replies[index++]!)
    const workbench = client(stub, { token: 'bearer-1', pageRelaySecret: 'relay-1', superAgentToken: 'super-1' })

    expect(await workbench.roomCreate({
      ...alice,
      title: 'Review room',
      members: [bob],
      maxAutoHops: 6,
      clientRequestId: 'create-1',
    })).toEqual(room)
    expect(await workbench.roomMembers({ ...alice, roomId: 'room-1', action: 'list' })).toEqual(room)
    expect(await workbench.roomMembers({ ...alice, roomId: 'room-1', action: 'add',
      memberSessionId: 'bob', memberHost: 'dsh-local' })).toEqual(room)
    expect(await workbench.roomMembers({ ...alice, roomId: 'room-1', action: 'remove',
      memberSessionId: 'bob' })).toEqual(room)
    expect(await workbench.roomPost({ ...alice, roomId: 'room-1', text: message.text,
      messageId: message.messageId })).toEqual(posted)
    expect(await workbench.roomHistory({ ...alice, roomId: 'room-1', limit: 25, before: 42 })).toEqual(history)
    // Optional history bounds stay absent when the caller did not ask for them.
    expect(await workbench.roomHistory({ ...alice, roomId: 'room-1' })).toEqual(history)

    expect(calls.map(call => call.url)).toEqual(Array(7).fill('http://gw.test:36814/invoke'))
    expect(calls.map(call => call.init.method)).toEqual(Array(7).fill('POST'))
    for (const call of calls) expect(headersOf(call)).toEqual({ 'content-type': 'application/json' })
    expect(calls.map(bodyOf)).toEqual([
      { method: 'room_create', params: { sessionId: 'alice', host: 'dsh-local', title: 'Review room',
        members: [{ sessionId: 'bob', host: 'dsh-local' }], maxAutoHops: 6, clientRequestId: 'create-1' } },
      { method: 'room_members', params: { sessionId: 'alice', host: 'dsh-local', roomId: 'room-1', action: 'list' } },
      { method: 'room_members', params: { sessionId: 'alice', host: 'dsh-local', roomId: 'room-1', action: 'add',
        memberSessionId: 'bob', memberHost: 'dsh-local' } },
      { method: 'room_members', params: { sessionId: 'alice', host: 'dsh-local', roomId: 'room-1', action: 'remove',
        memberSessionId: 'bob' } },
      // No authorKind: the gateway forcibly writes agent for this private route.
      { method: 'room_post', params: { sessionId: 'alice', host: 'dsh-local', roomId: 'room-1',
        text: message.text, messageId: message.messageId } },
      { method: 'room_history', params: { sessionId: 'alice', host: 'dsh-local', roomId: 'room-1', limit: 25, before: 42 } },
      { method: 'room_history', params: { sessionId: 'alice', host: 'dsh-local', roomId: 'room-1' } },
    ])
  })

  it('surfaces HTTP and JSON-RPC failures as WorkbenchHttpError and rejects malformed success', async () => {
    const replies = [
      () => json(200, { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid room parameters' } }),
      () => json(409, { error: 'conflict', message: 'clientRequestId was already used for a different room' }),
      () => rpc({ title: 'missing room id' }),
    ]
    let index = 0
    const { stub } = transport(() => replies[index++]!())
    const workbench = client(stub)
    const rpcFailure = await rejection(workbench.roomCreate(alice))
    expect(rpcFailure).toBeInstanceOf(WorkbenchHttpError)
    expect(rpcFailure).toMatchObject({ status: 200, message: 'Invalid room parameters' })
    const conflict = await rejection(workbench.roomCreate({ ...alice, clientRequestId: 'create-1' }))
    expect(conflict).toBeInstanceOf(WorkbenchHttpError)
    expect(conflict).toMatchObject({ status: 409, code: 'conflict',
      message: 'clientRequestId was already used for a different room' })
    const malformed = await rejection(workbench.roomCreate(alice))
    expect(malformed).toBeInstanceOf(WorkbenchHttpError)
    expect(malformed).toMatchObject({ status: 200, code: 'invalid_room_response' })
  })
})

describe('WorkbenchClient room REST surface', () => {
  it('gets an encoded room snapshot with the Workbench bearer token and caller signal', async () => {
    const controller = new AbortController()
    const { stub, calls } = transport(() => json(200, snapshot))
    const result = await client(stub, { token: 'bearer-1' }).getRoom('room/with space', { signal: controller.signal })
    expect(result).toEqual(snapshot)
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/rooms/room%2Fwith%20space')
    expect(calls[0]!.init.method).toBe('GET')
    expect(headersOf(calls[0]!)).toEqual({ accept: 'application/json', authorization: 'Bearer bearer-1' })
    const signal = calls[0]!.init.signal as AbortSignal
    expect(signal).toBeInstanceOf(AbortSignal)
    controller.abort()
    expect(signal.aborted).toBe(true)
  })

  it('posts a person message with bearer and page-relay secrets, exact body, and no Origin', async () => {
    const personMessage: RoomMessage = { ...message, authorKind: 'person', wake: 'delivered', recipients: ['bob'] }
    const personPosted: RoomPostResult = { ...personMessage, roomId: room.roomId, replayed: false }
    const { stub, calls } = transport(() => json(200, personPosted))
    const result = await client(stub, { token: 'bearer-1', pageRelaySecret: 'relay-1' })
      .postRoomPerson({ roomId: 'room/1', ...alice, text: message.text, messageId: message.messageId })
    expect(result).toEqual(personPosted)
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/rooms/room%2F1/posts')
    expect(calls[0]!.init.method).toBe('POST')
    expect(headersOf(calls[0]!)).toEqual({ 'content-type': 'application/json',
      authorization: 'Bearer bearer-1', 'x-workbench-page-relay': 'relay-1' })
    expect(headersOf(calls[0]!).origin).toBeUndefined()
    // The route supplies roomId and forces authorKind person; neither belongs in the JSON body.
    expect(bodyOf(calls[0]!)).toEqual({ sessionId: 'alice', host: 'dsh-local',
      text: message.text, messageId: message.messageId })
  })

  it('omits unconfigured relay auth and optional messageId from a person post', async () => {
    const { stub, calls } = transport(() => json(200, { ...posted, authorKind: 'person' }))
    await client(stub).postRoomPerson({ roomId: 'room-1', ...alice, text: 'hello' })
    expect(headersOf(calls[0]!)).toEqual({ 'content-type': 'application/json' })
    expect(bodyOf(calls[0]!)).toEqual({ sessionId: 'alice', host: 'dsh-local', text: 'hello' })
  })

  it('opens room SSE with afterEventId and Last-Event-ID, and times only the handshake', async () => {
    let aborted = false
    const { stub, calls } = transport((_url, init) => {
      init.signal?.addEventListener('abort', () => { aborted = true })
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: {"roomId":"room-1"}\n\n')) },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const controller = new AbortController()
    const response = await client(stub, { token: 'bearer-1', timeoutMs: 20 })
      .openRoomEventStream({ roomId: 'room/1', afterEventId: 7, lastEventId: ' 42 ' }, { signal: controller.signal })
    expect(response.status).toBe(200)
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/rooms/room%2F1/events?afterEventId=7')
    expect(calls[0]!.init.method).toBe('GET')
    expect(headersOf(calls[0]!)).toEqual({ accept: 'text/event-stream', authorization: 'Bearer bearer-1',
      'last-event-id': '42' })
    expect(headersOf(calls[0]!).origin).toBeUndefined()
    const signal = calls[0]!.init.signal as AbortSignal
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(aborted).toBe(false)
    expect(signal.aborted).toBe(false)
    controller.abort()
    expect(signal.aborted).toBe(true)
    await response.body?.cancel()
  })

  it('supports Last-Event-ID without adding a query and exposes a typed room event shape', async () => {
    const { stub, calls } = transport(() => new Response(null, { status: 200,
      headers: { 'content-type': 'text/event-stream' } }))
    await client(stub).openRoomEventStream({ roomId: 'room-1', lastEventId: '9' })
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/rooms/room-1/events')
    expect(headersOf(calls[0]!)).toEqual({ accept: 'text/event-stream', 'last-event-id': '9' })
    const event: RoomEvent = { eventId: 9, roomId: 'room-1', name: 'snapshot', data: { cursor: 9 } }
    expect(event).toMatchObject({ eventId: 9, roomId: 'room-1', name: 'snapshot' })
  })

  it('turns refused room snapshots, person posts, and SSE handshakes into WorkbenchHttpError', async () => {
    const replies = [
      () => json(404, { error: 'not_found', message: 'Room not found' }),
      () => json(403, { error: 'page_action_required', message: 'A person must use the page relay' }),
      () => json(503, { error: 'too_many_streams', message: 'Too many concurrent room event streams' }),
    ]
    let index = 0
    const { stub } = transport(() => replies[index++]!())
    const workbench = client(stub, { token: 'bearer-1', pageRelaySecret: 'relay-1' })
    const missing = await rejection(workbench.getRoom('room-missing'))
    expect(missing).toBeInstanceOf(WorkbenchHttpError)
    expect(missing).toMatchObject({ status: 404, code: 'not_found', message: 'Room not found' })
    const forbidden = await rejection(workbench.postRoomPerson({ roomId: 'room-1', ...alice, text: 'hello' }))
    expect(forbidden).toBeInstanceOf(WorkbenchHttpError)
    expect(forbidden).toMatchObject({ status: 403, code: 'page_action_required',
      message: 'A person must use the page relay' })
    const stream = await rejection(workbench.openRoomEventStream({ roomId: 'room-1' }))
    expect(stream).toBeInstanceOf(WorkbenchHttpError)
    expect(stream).toMatchObject({ status: 503, code: 'too_many_streams',
      message: 'Too many concurrent room event streams' })
  })

  it('reports every unreachable room transport as WorkbenchUnavailableError', async () => {
    const { stub } = transport(() => { throw new TypeError('fetch failed') })
    const workbench = client(stub)
    for (const run of [
      () => workbench.roomCreate(alice),
      () => workbench.roomMembers({ ...alice, roomId: 'room-1', action: 'list' }),
      () => workbench.roomPost({ ...alice, roomId: 'room-1', text: 'hello' }),
      () => workbench.roomHistory({ ...alice, roomId: 'room-1' }),
      () => workbench.getRoom('room-1'),
      () => workbench.postRoomPerson({ roomId: 'room-1', ...alice, text: 'hello' }),
      () => workbench.openRoomEventStream({ roomId: 'room-1' }),
    ]) {
      const failure = await rejection(run())
      expect(failure).toBeInstanceOf(WorkbenchUnavailableError)
      expect((failure as Error).message).toBe('The A2A Workbench is unreachable: fetch failed')
    }
  })

  it('times out stalled room REST bodies and SSE handshakes, but preserves caller aborts', async () => {
    const timed = client(hanging(), { timeoutMs: 20 })
    for (const run of [
      () => timed.roomCreate(alice),
      () => timed.getRoom('room-1'),
      () => timed.postRoomPerson({ roomId: 'room-1', ...alice, text: 'hello' }),
      () => timed.openRoomEventStream({ roomId: 'room-1' }),
    ]) {
      const failure = await rejection(run())
      expect(failure).toBeInstanceOf(WorkbenchUnavailableError)
    }
    const controller = new AbortController()
    const caller = rejection(timed.getRoom('room-1', { signal: controller.signal }))
    controller.abort()
    expect(await caller).not.toBeInstanceOf(WorkbenchUnavailableError)
  })
})

describe('WorkbenchClient local room index', () => {
  const unusedFetch = (async () => new Response(null, { status: 200 })) as typeof fetch
  const index = { version: 1, rooms: [
    { roomId: 'room-1', title: 'Review', createdBySessionId: 'alice',
      members: [{ sessionId: 'alice', host: 'host:local' }, { sessionId: 'ignored' }] },
    { roomId: 'room-2', title: 'x'.repeat(200), members: [] },
    { roomId: 'room-1', title: 'duplicate', members: [] },
  ] }

  it('reads rooms.json from the config stateDirectory, bounds rows, and accepts env/option overrides', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-room-index-'))
    try {
      const configFile = join(dir, 'gateway.json')
      const roomsFile = join(dir, 'rooms.json')
      writeFileSync(configFile, JSON.stringify({ stateDirectory: dir }))
      writeFileSync(roomsFile, JSON.stringify(index))
      const fromConfig = client(unusedFetch, { configFile, readConfig: true, env: {} })
      expect(fromConfig.listRooms()).toEqual([
        { roomId: 'room-1', title: 'Review', createdBySessionId: 'alice',
          members: [{ sessionId: 'alice', host: 'host:local' }] },
        { roomId: 'room-2', title: `${'x'.repeat(119)}…`, members: [] },
      ])
      const fromEnv = client(unusedFetch, { readConfig: false, env: { DSH_A2A_GATEWAY_STATE_DIR: dir } })
      expect(fromEnv.listRooms().map(room => room.roomId)).toEqual(['room-1', 'room-2'])
      const fromOption = client(unusedFetch, { readConfig: false, env: {}, roomsFile })
      expect(fromOption.listRooms().map(room => room.roomId)).toEqual(['room-1', 'room-2'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('returns no rooms for a missing or corrupt index instead of throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-room-index-'))
    try {
      const roomsFile = join(dir, 'rooms.json')
      const workbench = client(unusedFetch, { readConfig: false, env: {}, roomsFile })
      expect(workbench.listRooms()).toEqual([])
      writeFileSync(roomsFile, '{not json')
      expect(workbench.listRooms()).toEqual([])
      writeFileSync(roomsFile, JSON.stringify({ version: 2, rooms: index.rooms }))
      expect(workbench.listRooms()).toEqual([])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
