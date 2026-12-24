import { Context } from '@deepseek-ai/cordis'
import { Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { KV } from '../src/kv.ts'
import { startRuntime } from './fixtures/host.ts'
import type { RoomMembersRequest } from '../src/app/workbench-client.ts'
import { roomMessageView, roomSnapshotView } from '../src/app/views/rooms.ts'
import { roomTeamMessages } from '../src/app/views/teams.ts'
import type { RoomMessage, RoomSnapshot } from '../src/app/workbench-client.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>

/** Mount the real routes over a small in-memory team/room host. */
function serve(runtime: Record<string, unknown>) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082,
    register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers })
      .filter(([, value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data?: string) => { text = data ?? '' } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  return { call, handler }
}

/** A writable response that keeps an SSE connection open until the test destroys it. */
function streamResponse() {
  const chunks: Buffer[] = []
  let status = 0
  const headers: Record<string, string> = {}
  const firstWrite = Promise.withResolvers<void>()
  const response = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) { chunks.push(Buffer.from(chunk)); firstWrite.resolve(); done() },
  })
  response.on('finish', () => firstWrite.resolve())
  response.on('close', () => firstWrite.resolve())
  return Object.assign(response, {
    writeHead(code: number, values: Record<string, string> = {}) { status = code; Object.assign(headers, values) },
    flushHeaders() {},
    status: () => status,
    headers,
    firstWrite: firstWrite.promise,
    text: () => Buffer.concat(chunks).toString('utf8'),
  })
}

const personMessage: RoomMessage = {
  seq: 1, messageId: 'm1', fromSessionId: 'person-seat', fromHost: 'dsh-superagent', text: 'hello',
  mentions: [], createdAt: '2026-12-12T10:00:00.000Z', authorKind: 'person', wake: 'delivered',
}
const botMessage: RoomMessage = {
  seq: 2, messageId: 'm2', fromSessionId: 'lead-session', fromHost: 'dsh-superagent', text: '@writer-session please review',
  mentions: ['writer-session'], createdAt: '2026-12-12T10:01:00.000Z', authorKind: 'agent', wake: 'scheduled',
}
const snapshot: RoomSnapshot = {
  roomId: 'r1', title: 'Review', createdAt: '2026-12-12T09:59:00.000Z', createdBySessionId: 'lead-session',
  maxAutoHops: 8, autoHops: 1, memberCount: 3,
  members: [{ sessionId: 'person-seat', host: 'dsh-superagent' }, { sessionId: 'lead-session', host: 'dsh-superagent' },
    { sessionId: 'writer-session', host: 'dsh-superagent' }],
  messages: [personMessage, botMessage],
}
const roster = [
  { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
  { id: 'lead', name: 'Lead', role: 'pm', sessionId: 'lead-session' },
  { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'writer-session' },
]
const roomAccess = (roomId = 'r1') => ({ roomId, title: 'Review', members: snapshot.members,
  viewer: { sessionId: 'person-seat', host: 'dsh-superagent' }, source: 'local' as const })
/** Minimal RoomManager surface needed by the JSON and SSE room routes. */
const roomManager = (overrides: Record<string, unknown> = {}) => ({
  requireVisible: (roomId: string) => roomId === 'r1' ? roomAccess(roomId) : undefined,
  visibleRooms: () => [roomAccess()],
  historyRoom: vi.fn(async (access: { roomId: string }) => ({ roomId: access.roomId, messages: [personMessage, botMessage] })),
  postRoom: vi.fn(async (access: { roomId: string }, text: string, messageId?: string) =>
    ({ ...personMessage, seq: 3, messageId: messageId ?? 'm3', text, roomId: access.roomId })),
  ...overrides,
})

/** The local team and roster that back room `r1`. */
function teamHost() {
  const team: { id: string; name: string; kind: string; memberIds: string[]; leadId: string; createdAt: string; roomId?: string } = {
    id: 't1', name: 'Review', kind: 'group', memberIds: ['me', 'lead', 'writer'], leadId: 'lead', createdAt: '', roomId: 'r1',
  }
  const superagents: Record<string, unknown> = {
    me: { id: 'me', name: 'You', role: 'human', createdAt: '' },
    lead: { id: 'lead', name: 'Lead', role: 'specialist', sessionId: 'lead-session', createdAt: '' },
    writer: { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'writer-session', createdAt: '' },
  }
  const store = { team: {
    teams: { get: (id: string) => id === team.id ? team : undefined, list: () => [team] },
    superagents: { get: (id: string) => superagents[id], list: () => Object.values(superagents) },
    tasks: { list: () => [] }, messages: { list: () => [] }, inbox: { list: () => [] },
  }, tickets: { list: () => [] }, get: () => undefined }
  const engine = { team: (id: string) => id === team.id ? team : undefined, openTeams: () => [team] }
  return { team, store, engine, businessSessionId: () => 'superagent-alice', masterId: 'orchestrator-master' }
}

describe('normalized room views', () => {
  it('maps the person seat and bot Sessions to roster seats and keeps every message as discussion', () => {
    const view = roomSnapshotView(snapshot, 'person-seat', roster)
    expect(view.viewer).toEqual({ kind: 'person', name: 'You' })
    expect(view.members).toEqual([
      { kind: 'person', name: 'You' },
      { kind: 'session', sessionId: 'lead-session', superagentId: 'lead', name: 'Lead', role: 'pm' },
      { kind: 'session', sessionId: 'writer-session', superagentId: 'writer', name: 'Writer', role: 'specialist' },
    ])
    expect(view.messages.map(message => message.sender)).toEqual([view.viewer, view.members[1]])
    expect(view.messages[1]).not.toHaveProperty('authorKind')
    expect(view.messages[1]).not.toHaveProperty('wake')
    expect(roomTeamMessages(view.messages, roster as never).messages.map(message => message.kind)).toEqual(['discussion', 'discussion'])
    expect(roomMessageView(botMessage, 'r1', 'person-seat', roster)).toMatchObject({ roomId: 'r1', seq: 2,
      sender: { superagentId: 'lead' }, mentions: ['writer-session'] })
  })
})

describe('room JSON routes', () => {
  it('lists only membership-scoped rooms and keeps local team identity on a shared room', async () => {
    const { store, engine, businessSessionId, masterId } = teamHost()
    const visibleRooms = vi.fn(() => [
      { ...roomAccess(), teamId: 't1', teamName: 'Review', source: 'local' as const },
      { roomId: 'r2', title: 'Gateway 群', members: [], viewer: { sessionId: 'lead-session', host: 'dsh-superagent' },
        source: 'gateway' as const },
    ])
    const { call } = serve({ store, engine, businessSessionId, masterId, personSeatSessionId: 'person-seat',
      rooms: roomManager({ visibleRooms }) })
    const answer = await call('GET', 'rooms')
    expect(answer.status).toBe(200)
    expect(answer.body.rooms).toEqual([
      { roomId: 'r1', title: 'Review', source: 'local', teamId: 't1', teamName: 'Review' },
      { roomId: 'r2', title: 'Gateway 群', source: 'gateway' },
    ])
    expect(visibleRooms).toHaveBeenCalledWith(
      ['person-seat', 'superagent-alice', 'orchestrator-master', 'superagent-me', 'lead-session', 'writer-session'],
      [engine.team('t1')],
    )
  })

  it('narrows the room index and room gates to the mounted Session when one is supplied', async () => {
    const { store, engine, businessSessionId, masterId } = teamHost()
    const visibleRooms = vi.fn((sessionIds: readonly string[]) => sessionIds.includes('writer-session')
      ? [{ ...roomAccess(), teamId: 't1', teamName: 'Review', source: 'local' as const }] : [])
    const requireVisible = vi.fn((roomId: string, sessionIds: readonly string[]) =>
      roomId === 'r1' && sessionIds.includes('writer-session') ? roomAccess(roomId) : undefined)
    const { call } = serve({ store, engine, businessSessionId, masterId, personSeatSessionId: 'person-seat',
      rooms: roomManager({ visibleRooms, requireVisible, snapshot: vi.fn(async () => snapshot) }) })
    const member = await call('GET', 'rooms?sessionId=writer-session')
    expect(member.status).toBe(200)
    expect(member.body.rooms).toEqual([{ roomId: 'r1', title: 'Review', source: 'local', teamId: 't1', teamName: 'Review' }])
    expect(visibleRooms).toHaveBeenCalledWith(['writer-session'], [engine.team('t1')])
    const nonMember = await call('GET', 'rooms?sessionId=stranger-session')
    expect(nonMember.status).toBe(200)
    expect(nonMember.body.rooms).toEqual([])
    expect(visibleRooms).toHaveBeenLastCalledWith(['stranger-session'], [engine.team('t1')])
    expect(await call('GET', 'rooms/r1?sessionId=stranger-session')).toMatchObject({ status: 404 })
    expect(await call('GET', 'rooms/r1/messages?sessionId=stranger-session')).toMatchObject({ status: 404 })
    expect(await call('GET', 'rooms/r1?sessionId=writer-session&includeApprovals=0')).toMatchObject({ status: 200 })
    expect(requireVisible).toHaveBeenCalledWith('r1', ['stranger-session'], [engine.team('t1')])
  })

  it('aggregates approvals from only the room bot origin Sessions', async () => {
    const { store, engine, businessSessionId, masterId } = teamHost()
    const listApprovals = vi.fn(async ({ originSessionId }: { originSessionId?: string }) => ({ total: 1,
      items: originSessionId === 'lead-session'
        ? [{ requestId: 'r2', kind: 'permission' as const, createdAt: '2026-12-12T10:02:00.000Z' },
          { requestId: 'r1', kind: 'question' as const, createdAt: '2026-12-12T10:00:00.000Z' }]
        : [{ requestId: 'r2', kind: 'permission' as const, createdAt: '2026-12-12T10:02:00.000Z' },
          { requestId: 'r3', kind: 'question' as const, createdAt: '2026-12-12T10:03:00.000Z' }] }))
    const { call } = serve({ store, engine, businessSessionId, masterId, personSeatSessionId: 'person-seat',
      rooms: roomManager({ snapshot: vi.fn(async () => snapshot) }), workbench: { listApprovals } })
    const answer = await call('GET', 'rooms/r1')
    expect(answer.status).toBe(200)
    expect((answer.body.processRequests as Array<{ requestId: string }>).map(item => item.requestId)).toEqual(['r3', 'r2', 'r1'])
    expect(listApprovals.mock.calls.map(([input]) => input.originSessionId)).toEqual(['lead-session', 'writer-session'])
    expect(answer.body.viewer).toEqual({ kind: 'person', name: 'You' })
    expect(answer.body.approvalsUnavailable).toBeUndefined()
  })

  it('keeps the room snapshot when an approval page fails and merges the pages that succeeded', async () => {
    const { store, engine, businessSessionId, masterId } = teamHost()
    const listApprovals = vi.fn(async ({ originSessionId }: { originSessionId?: string }) => {
      if (originSessionId === 'writer-session') throw new Error('approvals down')
      return { total: 1, items: [{ requestId: 'r1', kind: 'question' as const, createdAt: '2026-12-12T10:00:00.000Z' }] }
    })
    const { call } = serve({ store, engine, businessSessionId, masterId, personSeatSessionId: 'person-seat',
      lifetime: new AbortController().signal,
      rooms: roomManager({ snapshot: vi.fn(async () => snapshot) }), workbench: { listApprovals } })
    const answer = await call('GET', 'rooms/r1')
    expect(answer.status).toBe(200)
    expect(answer.body.roomId).toBe('r1')
    expect(answer.body.approvalsUnavailable).toBe(true)
    expect((answer.body.processRequests as Array<{ requestId: string }>).map(item => item.requestId)).toEqual(['r1'])
    expect(listApprovals).toHaveBeenCalledTimes(2)
    listApprovals.mockRejectedValue(new Error('approvals down'))
    const failed = await call('GET', 'rooms/r1')
    expect(failed.status).toBe(200)
    expect(failed.body.roomId).toBe('r1')
    expect(failed.body.approvalsUnavailable).toBe(true)
    expect(failed.body.processRequests).toBeUndefined()
    expect(failed.body.messages).toHaveLength(2)
  })

  it('reads exclusive-seq history and posts a normalized person message', async () => {
    const { store, engine, team, businessSessionId, masterId } = teamHost()
    const historyForViewer = vi.fn(async () => ({ roomId: 'r1', messages: [personMessage, botMessage] }))
    const postPerson = vi.fn(async (_teamId: string, text: string, options?: string | { messageId?: string }) => {
      const messageId = typeof options === 'string' ? options : options?.messageId
      return { ...personMessage, seq: 3, messageId: messageId ?? 'm3', text }
    })
    const { call } = serve({ store, engine, businessSessionId, masterId, personSeatSessionId: 'person-seat',
      rooms: roomManager({ historyForViewer, postPerson }) })
    const page = await call('GET', 'rooms/r1/messages?after=1&limit=10')
    expect(page.status).toBe(200)
    expect((page.body.messages as Array<{ seq: number }>).map(message => message.seq)).toEqual([2])
    expect(historyForViewer).toHaveBeenCalledWith('t1', 10)
    const posted = await call('POST', 'rooms/r1/posts', { text: 'hello again', messageId: 'm3' })
    expect(posted).toMatchObject({ status: 200, body: { messageId: 'm3', seq: 3, roomId: 'r1',
      sender: { kind: 'person', name: 'You' }, text: 'hello again' } })
    expect(postPerson).toHaveBeenCalledWith(team.id, 'hello again', { messageId: 'm3' })
    expect(await call('GET', 'rooms/r1/messages?after=-1')).toMatchObject({ status: 400 })
    // Default and oversized limits must stay within upstream 1ACP `room_history`'s hard cap of 100.
    expect(await call('GET', 'rooms/r1/messages?after=1')).toMatchObject({ status: 200 })
    expect(historyForViewer).toHaveBeenLastCalledWith('t1', 100)
    expect(await call('GET', 'rooms/r1/messages?after=1&limit=500')).toMatchObject({ status: 200 })
    expect(historyForViewer).toHaveBeenLastCalledWith('t1', 100)
    expect(await call('GET', 'rooms/missing')).toMatchObject({ status: 404 })
  })

  it('persists manual topic names per room and attaches them to the snapshot', async () => {
    const { store, engine, businessSessionId, masterId } = teamHost()
    const kv = new Map<string, unknown>()
    Object.assign(store, {
      get: (key: string) => kv.get(key),
      set: (key: string, value: unknown) => { kv.set(key, value) },
      delete: (key: string) => { kv.delete(key) },
      atomic: (work: () => unknown) => work(),
    })
    const { call } = serve({ store, engine, businessSessionId, masterId, personSeatSessionId: 'person-seat',
      rooms: roomManager({ snapshot: vi.fn(async () => snapshot) }) })

    expect((await call('GET', 'rooms/r1?includeApprovals=0')).body.topics).toEqual({})
    const saved = await call('PUT', 'rooms/r1/topics/m1', { title: ' 发布计划 ' })
    expect(saved.status).toBe(200)
    expect(saved.body).toMatchObject({ roomId: 'r1', topicId: 'm1',
      meta: { title: '发布计划', titleSource: 'manual', updatedAt: expect.any(String) } })
    expect(kv.get(KV.rooms.topics('r1'))).toMatchObject({ m1: { title: '发布计划', titleSource: 'manual' } })
    expect((await call('GET', 'rooms/r1?includeApprovals=0')).body.topics).toEqual({ m1: saved.body.meta })

    // An empty or null title deletes the manual name and the record when that was the only one.
    expect(await call('PUT', 'rooms/r1/topics/m1', { title: null }))
      .toMatchObject({ status: 200, body: { roomId: 'r1', topicId: 'm1', meta: null } })
    expect(kv.has(KV.rooms.topics('r1'))).toBe(false)
    expect(await call('PUT', 'rooms/r1/topics/m1', { title: '   ' })).toMatchObject({ status: 200, body: { meta: null } })

    expect(await call('PUT', 'rooms/r1/topics/m1', { title: 'x'.repeat(81) })).toMatchObject({ status: 400 })
    expect(await call('PUT', 'rooms/r1/topics/m1', { title: 5 })).toMatchObject({ status: 400 })
    expect(await call('PUT', 'rooms/r1/topics/m1', { title: 'ok', extra: true })).toMatchObject({ status: 400 })
    expect(await call('PUT', 'rooms/missing/topics/m1', { title: 'x' })).toMatchObject({ status: 404 })
  })

  it('accepts topicId or topicTitle on person posts, refuses both, and forwards before to history', async () => {
    const { store, engine, businessSessionId, masterId } = teamHost()
    const historyForViewer = vi.fn(async () => ({ roomId: 'r1', messages: [personMessage, botMessage] }))
    const postPerson = vi.fn(async (_teamId: string, text: string, options?: unknown) => {
      const fields = typeof options === 'object' && options !== null ? options as Record<string, string> : {}
      return { ...personMessage, seq: 3, messageId: fields.messageId ?? 'm3', text,
        ...fields.topicId ? { topicId: fields.topicId } : {}, ...fields.topicTitle ? { topicTitle: fields.topicTitle } : {} }
    })
    const { call } = serve({ store, engine, businessSessionId, masterId, personSeatSessionId: 'person-seat',
      rooms: roomManager({ historyForViewer, postPerson }) })

    const older = await call('GET', 'rooms/r1/messages?before=5&limit=10')
    expect(older.status).toBe(200)
    expect(historyForViewer).toHaveBeenLastCalledWith('t1', 10, 5)
    expect((older.body.messages as Array<{ seq: number }>).map(message => message.seq)).toEqual([1, 2])
    expect(await call('GET', 'rooms/r1/messages?before=-1')).toMatchObject({ status: 400 })

    const reply = await call('POST', 'rooms/r1/posts', { text: '回复', topicId: 'm1', messageId: 'm4' })
    expect(reply).toMatchObject({ status: 200, body: { seq: 3, topicId: 'm1' } })
    expect(postPerson).toHaveBeenLastCalledWith('t1', '回复', { messageId: 'm4', topicId: 'm1' })
    const titled = await call('POST', 'rooms/r1/posts', { text: '新帖', topicTitle: '发布计划' })
    expect(titled).toMatchObject({ status: 200, body: { topicTitle: '发布计划' } })
    expect(postPerson).toHaveBeenLastCalledWith('t1', '新帖', { topicTitle: '发布计划' })

    const calls = postPerson.mock.calls.length
    expect(await call('POST', 'rooms/r1/posts', { text: 'both', topicId: 'm1', topicTitle: 'x' }))
      .toMatchObject({ status: 400 })
    expect(await call('POST', 'rooms/r1/posts', { text: 'too long', topicTitle: 'x'.repeat(81) }))
      .toMatchObject({ status: 400 })
    expect(await call('POST', 'rooms/r1/posts', { text: 'too long', topicId: 'x'.repeat(241) }))
      .toMatchObject({ status: 400 })
    expect(postPerson).toHaveBeenCalledTimes(calls)
  })

  it('trims the topic id and stores topic naming under the access room id', async () => {
    const { store, engine, businessSessionId, masterId } = teamHost()
    const kv = new Map<string, unknown>()
    Object.assign(store, {
      get: (key: string) => kv.get(key),
      set: (key: string, value: unknown) => { kv.set(key, value) },
      delete: (key: string) => { kv.delete(key) },
      atomic: (work: () => unknown) => work(),
    })
    const requireVisible = vi.fn(() => roomAccess('r1'))
    const { call } = serve({ store, engine, businessSessionId, masterId, personSeatSessionId: 'person-seat',
      rooms: roomManager({ requireVisible, snapshot: vi.fn(async () => snapshot) }) })

    const answer = await call('PUT', 'rooms/alias-room/topics/%20m1%20?sessionId=writer-session', { title: '对齐标题' })
    expect(answer).toMatchObject({ status: 200, body: { roomId: 'r1', topicId: 'm1', meta: { title: '对齐标题' } } })
    expect(requireVisible).toHaveBeenCalledWith('alias-room', ['writer-session'], [expect.objectContaining({ id: 't1' })])
    expect(kv.get(KV.rooms.topics('r1'))).toMatchObject({ m1: { title: '对齐标题', titleSource: 'manual' } })
    expect(kv.has(KV.rooms.topics('alias-room'))).toBe(false)

    expect(await call('PUT', 'rooms/r1/topics/%20%20', { title: 'x' })).toMatchObject({ status: 400 })
    expect(await call('PUT', 'rooms/r1/topics/' + 'x'.repeat(241), { title: 'x' })).toMatchObject({ status: 400 })
  })

  it('ensures a team room, posts through RoomManager, and rejects pause with 410', async () => {
    const { store, engine, team, businessSessionId, masterId } = teamHost()
    delete team.roomId
    const ensure = vi.fn(async (value: typeof team) => { value.roomId = 'r1'; return value })
    const postPerson = vi.fn(async (_teamId: string, text: string, messageId?: string) =>
      ({ ...personMessage, seq: 3, messageId: messageId ?? 'm3', text }))
    const { call } = serve({ store, engine, businessSessionId, masterId, personSeatSessionId: 'person-seat',
      rooms: roomManager({ ensure, postPerson }) })
    const detail = await call('GET', 'teams/t1')
    expect(detail).toMatchObject({ status: 200, body: { team: { id: 't1', roomId: 'r1' } } })
    expect(ensure).toHaveBeenCalledWith(team)
    const posted = await call('POST', 'teams/t1/message', { text: 'hi' })
    expect(posted).toMatchObject({ status: 200, body: { woke: [] } })
    expect(posted.body.message_id).toEqual(postPerson.mock.calls[0]![2])
    expect(postPerson).toHaveBeenCalledWith('t1', 'hi', expect.any(String))
    expect(await call('POST', 'teams/t1/message', { text: 'tracked', messageId: 'client-1' })).toMatchObject({
      status: 200, body: { message_id: 'client-1', woke: [] } })
    expect(postPerson).toHaveBeenLastCalledWith('t1', 'tracked', 'client-1')
    expect(await call('POST', 'teams/t1/pause', { paused: true })).toMatchObject({ status: 410 })
  })

  it('summarizes explicit user-addressed unread across direct and group rooms and distinguishes agent chatter', async () => {
    const directTeam = { id: 'direct-lead', name: 'Lead', kind: 'direct', memberIds: ['me', 'lead'], createdAt: '', roomId: 'r-direct' }
    const chatterTeam = { id: 't-chatter', name: 'Chatter', kind: 'group', memberIds: ['me', 'lead', 'writer'], leadId: 'lead', createdAt: '', roomId: 'r-chatter' }
    const mentionTeam = { id: 't-mention', name: 'Mention', kind: 'group', memberIds: ['me', 'lead', 'writer'], leadId: 'lead', createdAt: '', roomId: 'r-mention' }
    const teams = [directTeam, chatterTeam, mentionTeam]
    const superagents: Record<string, unknown> = {
      me: { id: 'me', name: 'You', role: 'human', createdAt: '' },
      lead: { id: 'lead', name: 'Lead', role: 'specialist', sessionId: 'lead-session', createdAt: '' },
      writer: { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'writer-session', createdAt: '' },
    }
    const store = { team: {
      teams: { get: (id: string) => teams.find(t => t.id === id), list: () => teams },
      superagents: { get: (id: string) => superagents[id], list: () => Object.values(superagents) },
      tasks: { list: () => [] }, messages: { list: () => [] }, inbox: { list: () => [] },
    }, tickets: { list: () => [] }, get: () => undefined }
    const engine = { team: (id: string) => teams.find(t => t.id === id), openTeams: () => teams }
    const historyForViewer = vi.fn(async (teamId: string) => {
      if (teamId === 'direct-lead') {
        return { roomId: 'r-direct', messages: [
          { ...botMessage, seq: 3, messageId: 'd3', text: 'Done with phase 1', mentions: [], createdAt: '2026-12-12T10:03:00.000Z' },
          { ...personMessage, seq: 4, messageId: 'd4', text: 'Thanks!', createdAt: '2026-12-12T10:04:00.000Z' },
        ] }
      }
      if (teamId === 't-chatter') {
        return { roomId: 'r-chatter', messages: [
          { ...botMessage, seq: 2, messageId: 'c2', text: '@writer-session checking in', mentions: ['writer-session'] },
        ] }
      }
      return { roomId: 'r-mention', messages: [
        { ...botMessage, seq: 5, messageId: 'm5', text: '@writer-session working on it', mentions: ['writer-session'] },
        { ...botMessage, seq: 6, messageId: 'm6', text: '@me please review this PR', mentions: ['me'], createdAt: '2026-12-12T10:06:00.000Z' },
      ] }
    })
    const visibleRooms = vi.fn(() => [
      { ...roomAccess('r-direct'), kind: 'direct' as const, directSuperagentId: 'lead', teamId: 'direct-lead', title: 'Lead' },
      { ...roomAccess('r-chatter'), kind: 'group' as const, teamId: 't-chatter', title: 'Chatter' },
      { ...roomAccess('r-mention'), kind: 'group' as const, teamId: 't-mention', title: 'Mention' },
      { ...roomAccess('r-broken'), kind: 'group' as const, title: 'Broken' },
    ])
    const historyRoom = vi.fn(async () => { throw new Error('gateway down') })
    const { call } = serve({
      store,
      engine,
      businessSessionId: () => 'superagent-alice',
      masterId: 'orchestrator-master',
      personSeatSessionId: 'person-seat',
      rooms: roomManager({ visibleRooms, historyForViewer, historyRoom }),
    })
    const answer = await call('GET', 'rooms/unread')
    expect(answer.status).toBe(200)
    expect(answer.body.rooms).toEqual([
      { roomId: 'r-direct', kind: 'direct', directSuperagentId: 'lead', latestSeq: 4, latestAgentSeq: 3, latestAgentAt: '2026-12-12T10:03:00.000Z', addressedToUser: true },
      { roomId: 'r-chatter', kind: 'group', latestSeq: 2, latestAgentSeq: 0, addressedToUser: false },
      { roomId: 'r-mention', kind: 'group', latestSeq: 6, latestAgentSeq: 6, latestAgentAt: '2026-12-12T10:06:00.000Z', addressedToUser: true },
    ])
    // Short cache serves the second call without hitting history again.
    const cached = await call('GET', 'rooms/unread')
    expect(cached.status).toBe(200)
    expect(historyForViewer).toHaveBeenCalledTimes(3)
    expect(historyForViewer).toHaveBeenCalledWith('direct-lead', 5)
    expect(historyForViewer).toHaveBeenCalledWith('t-chatter', 10)
    expect(historyForViewer).toHaveBeenCalledWith('t-mention', 10)
  })
})

describe('room SSE proxy', () => {
  it('forwards only afterEventId and Last-Event-ID, streams bytes, and aborts with the page', async () => {
    const aborted = Promise.withResolvers<void>()
    const openRoomEventStream = vi.fn(async (_input: unknown, options: { signal: AbortSignal }) => {
      options.signal.addEventListener('abort', () => aborted.resolve())
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: {"roomId":"r1"}\n\n')) },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const { store, businessSessionId, masterId } = teamHost()
    const { handler } = serve({ store, businessSessionId, masterId, rooms: roomManager(),
      workbench: { openRoomEventStream }, lifetime: new AbortController().signal })
    const response = streamResponse()
    await handler({ method: 'GET', url: '/orchestrator/api/rooms/r1/events?afterEventId=7',
      headers: { host: '127.0.0.1:3082', 'last-event-id': '42' } }, response)
    await response.firstWrite
    expect(response.status()).toBe(200)
    expect(response.headers['content-type']).toBe('text/event-stream; charset=utf-8')
    expect(response.text()).toContain('event: snapshot')
    expect(openRoomEventStream).toHaveBeenCalledWith({ roomId: 'r1', afterEventId: 7, lastEventId: '42' },
      { signal: expect.any(AbortSignal) })
    response.destroy()
    await aborted.promise
    expect((openRoomEventStream.mock.calls[0]![1] as { signal: AbortSignal }).signal.aborted).toBe(true)
  })

  it('refuses extra query parameters and cross-origin EventSource requests', async () => {
    const { store, businessSessionId, masterId } = teamHost()
    const openRoomEventStream = vi.fn()
    const { call } = serve({ store, businessSessionId, masterId, rooms: roomManager(),
      workbench: { openRoomEventStream }, lifetime: new AbortController().signal })
    expect(await call('GET', 'rooms/r1/events?originSessionId=lead-session', undefined,
      { 'x-orchestrator-request': undefined })).toMatchObject({ status: 400 })
    expect(await call('GET', 'rooms/r1/events', undefined, { 'x-orchestrator-request': undefined,
      origin: 'http://evil.example' })).toMatchObject({ status: 403 })
    expect(await call('GET', 'rooms/missing/events', undefined, { 'x-orchestrator-request': undefined }))
      .toMatchObject({ status: 404, body: { error: 'Room not found' } })
    expect(openRoomEventStream).not.toHaveBeenCalled()
  })

  it('gates the room event stream by the mounted Session', async () => {
    const { store, businessSessionId, masterId } = teamHost()
    const requireVisible = vi.fn((roomId: string, sessionIds: readonly string[]) =>
      roomId === 'r1' && sessionIds.includes('writer-session') ? roomAccess(roomId) : undefined)
    const openRoomEventStream = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: {"roomId":"r1"}\n\n')) },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const { handler } = serve({ store, businessSessionId, masterId, personSeatSessionId: 'person-seat',
      rooms: roomManager({ requireVisible }), workbench: { openRoomEventStream }, lifetime: new AbortController().signal })
    const denied = streamResponse()
    await handler({ method: 'GET', url: '/orchestrator/api/rooms/r1/events?afterEventId=0&sessionId=stranger-session',
      headers: { host: '127.0.0.1:3082' } }, denied)
    expect(denied.status()).toBe(404)
    expect(requireVisible).toHaveBeenCalledWith('r1', ['stranger-session'], [expect.objectContaining({ id: 't1' })])
    expect(openRoomEventStream).not.toHaveBeenCalled()
    const allowed = streamResponse()
    await handler({ method: 'GET', url: '/orchestrator/api/rooms/r1/events?afterEventId=0&sessionId=writer-session',
      headers: { host: '127.0.0.1:3082' } }, allowed)
    await allowed.firstWrite
    expect(allowed.status()).toBe(200)
    allowed.destroy()
  })
})

describe('sessionId room sync', () => {
  it('syncs rooms that already include the superagent after POST superagents/:id changes sessionId', async () => {
    const teams = [
      { id: 'all-hands', name: 'All', kind: 'group', memberIds: ['qa'], leadId: 'qa', createdAt: '', roomId: 'room-all' },
      { id: 'project', name: 'Project', kind: 'group', memberIds: ['qa', 'lead'], leadId: 'lead', createdAt: '', roomId: 'room-project' },
      { id: 'draft', name: 'Draft', kind: 'group', memberIds: ['qa'], leadId: 'qa', createdAt: '' },
      { id: 'other', name: 'Other', kind: 'group', memberIds: ['lead'], leadId: 'lead', createdAt: '', roomId: 'room-other' },
    ]
    let current: { id: string; name: string; role: string; createdAt: string; sessionId?: string } =
      { id: 'qa', name: 'QA', role: 'specialist', createdAt: '' }
    const sync = vi.fn(async (team: { id: string }) => team)
    const ensureSuperagentSession = vi.fn(async () => {})
    const { call } = serve({
      personSeatSessionId: 'person-seat',
      store: { team: {
        teams: { list: () => teams, get: (id: string) => teams.find(team => team.id === id) },
        superagents: { get: (id: string) => id === 'qa' ? current : id === 'lead'
          ? { id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' } : undefined },
      } },
      engine: {
        updateSuperagent: (_id: string, change: { name?: string; sessionId?: string | null }) => {
          const next = { ...current, ...change.name !== undefined ? { name: change.name } : {} }
          if (change.sessionId === null) delete next.sessionId
          else if (change.sessionId) next.sessionId = change.sessionId
          current = next
          return current
        },
      },
      rooms: { sync },
      ensureSuperagentSession,
    })
    expect(await call('POST', 'superagents/qa', { name: 'Renamed' })).toMatchObject({ status: 200, body: { id: 'qa' } })
    expect(sync).not.toHaveBeenCalled()
    expect(await call('POST', 'superagents/qa', { sessionId: 'session-qa' })).toMatchObject({ status: 200, body: { id: 'qa' } })
    expect(ensureSuperagentSession).toHaveBeenCalled()
    expect(sync.mock.calls.map(([team]) => (team as { id: string }).id)).toEqual(['all-hands', 'project'])
  })
})

describe('ensureSuperagentSession room sync', () => {
  it('syncs existing rooms for the superagent after the Session is ready and continues when one room fails', async () => {
    const calls: RoomMembersRequest[] = []
    const workbench = {
      sessionBind: vi.fn(async () => {}),
      sessionCapabilityDeclare: vi.fn(async () => {}),
      roomMembers: vi.fn(async (input: RoomMembersRequest) => {
        calls.push(input)
        return { roomId: input.roomId, createdAt: '2026-12-12T11:00:00.000Z', createdBySessionId: 'superagent-alice',
          createdByHost: 'dsh-superagent', members: [] }
      }),
    }
    const host = await startRuntime(undefined, { workbench: workbench as never })
    try {
      const { runtime } = host
      runtime.engine.addSuperagent({ id: 'qa', name: 'QA', role: 'specialist', createdAt: '' })
      runtime.engine.addTeam({ id: 'project', name: 'Project', kind: 'group', memberIds: ['alice', 'qa'], leadId: 'alice', createdAt: '' })
      runtime.engine.addTeam({ id: 'other', name: 'Other', kind: 'group', memberIds: ['alice'], leadId: 'alice', createdAt: '' })
      runtime.engine.addTeam({ id: 'draft', name: 'Draft', kind: 'group', memberIds: ['alice', 'qa'], leadId: 'alice', createdAt: '' })
      runtime.engine.setTeamRoom(runtime.engine.team('all-hands')!.id, 'room-all')
      runtime.engine.setTeamRoom('project', 'room-project')
      runtime.engine.setTeamRoom('other', 'room-other')
      await runtime.ensureSuperagentSession(runtime.engine.superagent('qa')!)
      expect(calls.filter(input => input.action === 'add' && input.memberSessionId === 'superagent-qa').map(input => input.roomId).sort())
        .toEqual(['room-all', 'room-project'])
      expect(calls.some(input => input.roomId === 'room-other')).toBe(false)

      const warn = vi.spyOn((runtime as unknown as { ctx: Context }).ctx.logger, 'warn').mockImplementation(() => {})
      workbench.roomMembers.mockImplementationOnce(async () => { throw new Error('workbench down') })
      calls.length = 0
      const updated = runtime.engine.updateSuperagent('qa', { sessionId: 'session-qa' })
      await expect(runtime.ensureSuperagentSession(updated)).resolves.toBeUndefined()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not sync room'), 'qa', 'all-hands', expect.stringContaining('workbench down'))
      expect(calls.filter(input => input.action === 'add' && input.memberSessionId === 'session-qa').map(input => input.roomId))
        .toEqual(['room-project'])
    } finally { await host.stop() }
  })
})
