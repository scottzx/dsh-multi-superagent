import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, type Assessor, type Executor, type OutboundMessage, type Policy } from '../src/core/index.ts'
import { RoomManager, ROOM_MEMBER_CAP } from '../src/app/rooms.ts'
import type { RoomCreateRequest, RoomHistoryPage, RoomHistoryRequest, RoomMember, RoomMemberRef, RoomMembersRequest,
  RoomMessage, RoomPostRequest, RoomPostResult, RoomSnapshot, RoomView, WorkbenchRoomIndexEntry } from '../src/app/workbench-client.ts'

const HOST = 'dsh-superagent'
const PERSON = 'person-seat'
const at = '2026-12-12T11:00:00.000Z'
const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000,
  gate: () => ({ admissible: false, reason: 'n/a' }), revalidate: () => true, admitsInferred: () => false })

function harness() {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor, executor,
    outbox: { send: message => { outbox.push(message) }, status: () => undefined, withdraw: () => {} } })
  engine.ensureHuman()
  engine.ensureAlice('/state')
  const message = (input: RoomPostRequest, authorKind: RoomMessage['authorKind']): RoomPostResult => ({
    seq: 1, messageId: input.messageId ?? 'message-1', fromSessionId: input.sessionId, fromHost: input.host,
    text: input.text, mentions: [], createdAt: at, authorKind, wake: 'none', roomId: input.roomId, replayed: false,
  })
  const workbench = {
    listRooms: vi.fn((): WorkbenchRoomIndexEntry[] => []),
    roomCreate: vi.fn(async (input: RoomCreateRequest): Promise<RoomView> => ({
      roomId: 'room-1', title: input.title, createdAt: at, createdBySessionId: input.sessionId, createdByHost: input.host,
      clientRequestId: input.clientRequestId, memberCount: 1 + (input.members?.length ?? 0),
      members: [input, ...input.members ?? []].map(member => ({ ...member, joinedAt: at })),
    })),
    roomMembers: vi.fn(async (input: RoomMembersRequest): Promise<RoomView> => ({
      roomId: input.roomId, createdAt: at, createdBySessionId: 'superagent-alice', createdByHost: HOST,
      members: [{ sessionId: 'superagent-alice', host: HOST }],
    })),
    roomPost: vi.fn(async (input: RoomPostRequest) => message(input, 'agent')),
    roomHistory: vi.fn(async (input: RoomHistoryRequest): Promise<RoomHistoryPage> => ({ roomId: input.roomId, messages: [] })),
    getRoom: vi.fn(async (roomId: string): Promise<RoomSnapshot> => ({ roomId, members: [], messages: [] })),
    postRoomPerson: vi.fn(async (input: RoomPostRequest) => message(input, 'person')),
  }
  const rooms = new RoomManager({ workbench, engine, sessionHost: HOST, personSeatSessionId: PERSON })
  return { repo, engine, workbench, rooms }
}

const bot = (id: string) => ({ id, name: id, role: 'specialist' as const, createdAt: '' })

describe('RoomManager', () => {
  it('creates once with an idempotency key, maps the human to the person seat, and persists only after success', async () => {
    const { engine, workbench, rooms } = harness()
    engine.addSuperagent(bot('bob'))
    const team = engine.addTeam({ id: 'project', name: 'Project', kind: 'group', memberIds: ['alice', 'bob'],
      leadId: 'alice', createdAt: '' })
    const ensured = await rooms.ensure(team)
    expect(workbench.roomCreate).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'superagent-alice', host: HOST, title: 'Project',
      members: [{ sessionId: 'superagent-bob', host: HOST }, { sessionId: PERSON, host: HOST }],
      clientRequestId: 'team-room:project',
    })
    expect(ensured.roomId).toBe('room-1')
    expect(engine.team(team.id)?.roomId).toBe('room-1')
    await rooms.ensure(engine.team(team.id)!)
    expect(workbench.roomCreate).toHaveBeenCalledTimes(1)
  })

  it('keeps person out of observer-only rooms and refuses person posts there', async () => {
    const { engine, workbench, rooms } = harness()
    engine.addSuperagent(bot('bob'))
    const team = engine.addTeam({ id: 'bots', name: 'Bots', kind: 'group', memberIds: ['alice', 'bob'],
      leadId: 'alice', observerOnly: true, createdAt: '' })
    await rooms.ensure(team)
    expect(workbench.roomCreate.mock.calls[0]![0].members).toEqual([{ sessionId: 'superagent-bob', host: HOST }])
    await expect(rooms.postPerson(team.id, 'hello')).rejects.toThrow(/observer-only/)
    await rooms.historyForViewer(team.id, 10)
    expect(workbench.roomHistory).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'superagent-alice', host: HOST, roomId: 'room-1', limit: 10,
    })
  })

  it('falls back to the person seat as creator when a direct roster has no bot', async () => {
    const { engine, workbench, rooms } = harness()
    const team = engine.addTeam({ id: 'person-direct', name: 'Person', kind: 'direct', memberIds: ['me'], createdAt: '' })
    await rooms.ensure(team)
    expect(workbench.roomCreate).toHaveBeenCalledExactlyOnceWith({
      sessionId: PERSON, host: HOST, title: 'Person', members: [], clientRequestId: 'team-room:person-direct',
    })
  })

  it('syncs add/remove differences against the local roster', async () => {
    const { engine, workbench, rooms } = harness()
    engine.addSuperagent(bot('bob'))
    engine.addSuperagent(bot('carol'))
    const team = engine.addTeam({ id: 'sync', name: 'Sync', kind: 'group', memberIds: ['alice', 'bob'],
      leadId: 'alice', roomId: 'room-1', createdAt: '' })
    const current: RoomMember[] = [
      { sessionId: 'superagent-alice', host: HOST },
      { sessionId: PERSON, host: HOST },
      { sessionId: 'superagent-carol', host: HOST },
    ]
    workbench.roomMembers.mockImplementation(async (input: RoomMembersRequest) => ({
      roomId: input.roomId, createdAt: at, createdBySessionId: 'superagent-alice', createdByHost: HOST,
      members: input.action === 'list' ? current : current,
    }))
    await rooms.sync(team)
    expect(workbench.roomMembers.mock.calls.map(([input]) => input)).toEqual([
      { sessionId: 'superagent-alice', host: HOST, roomId: 'room-1', action: 'list' },
      { sessionId: 'superagent-alice', host: HOST, roomId: 'room-1', action: 'remove', memberSessionId: 'superagent-carol' },
      { sessionId: 'superagent-alice', host: HOST, roomId: 'room-1', action: 'add',
        memberSessionId: 'superagent-bob', memberHost: HOST },
    ])
  })

  it('passes exact post/history parameters and allows postMember from the person seat as agent-kind', async () => {
    const { engine, workbench, rooms } = harness()
    const team = engine.addTeam({ id: 'posts', name: 'Posts', kind: 'group', memberIds: ['alice'],
      leadId: 'alice', roomId: 'room-1', createdAt: '' })
    await rooms.postPerson(team.id, 'human', 'm-human')
    await rooms.postAgent(team.id, 'superagent-alice', 'bot', 'm-bot')
    await rooms.postMember(team.id, PERSON, 'event', 'm-event')
    await rooms.history(team.id, 'superagent-alice', 25, 42)
    await rooms.snapshot('room-1')
    expect(workbench.postRoomPerson).toHaveBeenCalledExactlyOnceWith({
      sessionId: PERSON, host: HOST, roomId: 'room-1', text: 'human', messageId: 'm-human',
    })
    expect(workbench.roomPost.mock.calls.map(([input]) => input)).toEqual([
      { sessionId: 'superagent-alice', host: HOST, roomId: 'room-1', text: 'bot', messageId: 'm-bot' },
      { sessionId: PERSON, host: HOST, roomId: 'room-1', text: 'event', messageId: 'm-event' },
    ])
    expect(workbench.roomHistory).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'superagent-alice', host: HOST, roomId: 'room-1', limit: 25, before: 42,
    })
    expect(workbench.getRoom).toHaveBeenCalledExactlyOnceWith('room-1')
    await expect(rooms.postAgent(team.id, PERSON, 'not a bot')).rejects.toThrow(/not a bot member/)
  })

  it('does not persist a room id when room creation fails', async () => {
    const { engine, workbench, rooms } = harness()
    const team = engine.addTeam({ id: 'failed', name: 'Failed', kind: 'group', memberIds: ['alice'],
      leadId: 'alice', createdAt: '' })
    workbench.roomCreate.mockRejectedValueOnce(new Error('workbench down'))
    await expect(rooms.ensure(team)).rejects.toThrow('workbench down')
    expect(engine.team(team.id)?.roomId).toBeUndefined()
  })

  it('removes the upstream member before the local roster and keeps the member when that remove fails', async () => {
    const { engine, workbench, rooms } = harness()
    engine.addSuperagent(bot('bob'))
    const team = engine.addTeam({ id: 'drop', name: 'Drop', kind: 'group', memberIds: ['alice', 'bob'],
      leadId: 'alice', roomId: 'room-1', createdAt: '' })
    const members: RoomMember[] = [
      { sessionId: 'superagent-alice', host: HOST },
      { sessionId: 'superagent-bob', host: HOST },
      { sessionId: PERSON, host: HOST },
    ]
    workbench.roomMembers.mockImplementation(async (input: RoomMembersRequest) => {
      if (input.action === 'remove') throw new Error('upstream down')
      return { roomId: input.roomId, createdAt: at, createdBySessionId: 'superagent-alice', createdByHost: HOST, members }
    })
    await expect(rooms.removeMember(team.id, 'alice', 'bob')).rejects.toThrow('upstream down')
    expect(engine.team(team.id)?.memberIds).toContain('bob')
    let stillLocal = false
    workbench.roomMembers.mockImplementation(async (input: RoomMembersRequest) => {
      if (input.action === 'remove') stillLocal = engine.team(team.id)!.memberIds.includes('bob')
      return { roomId: input.roomId, createdAt: at, createdBySessionId: 'superagent-alice', createdByHost: HOST, members }
    })
    const next = await rooms.removeMember(team.id, 'alice', 'bob')
    expect(stillLocal).toBe(true)
    expect(next.memberIds).not.toContain('bob')
    expect(workbench.roomMembers.mock.calls.some(([input]) => input.action === 'remove' && input.memberSessionId === 'superagent-bob')).toBe(true)
  })

  it('removes a member locally when the team has no durable room yet', async () => {
    const { engine, workbench, rooms } = harness()
    engine.addSuperagent(bot('bob'))
    const team = engine.addTeam({ id: 'local', name: 'Local', kind: 'group', memberIds: ['alice', 'bob'],
      leadId: 'alice', createdAt: '' })
    const next = await rooms.removeMember(team.id, 'alice', 'bob')
    expect(next.memberIds).not.toContain('bob')
    expect(workbench.roomMembers).not.toHaveBeenCalled()
  })

  it('fails closed before calling Workbench when the roster exceeds the room member cap', async () => {
    const { engine, workbench, rooms } = harness()
    for (let index = 0; index < ROOM_MEMBER_CAP - 1; index++) engine.addSuperagent(bot(`bot-${index}`))
    const team = engine.ensureAllHands()!
    expect(team.memberIds).toHaveLength(ROOM_MEMBER_CAP + 1)
    await expect(rooms.ensure(team)).rejects.toThrow(new RegExp(`limit is ${ROOM_MEMBER_CAP}`))
    expect(workbench.roomCreate).not.toHaveBeenCalled()
  })

  it('shows only rooms with a local member, prefers the person viewer, and reads/writes gateway rooms as that viewer', async () => {
    const { engine, workbench, rooms } = harness()
    engine.addSuperagent(bot('bob'))
    const local = engine.addTeam({ id: 'local', name: 'Local room', kind: 'group', memberIds: ['alice', 'bob'],
      leadId: 'alice', roomId: 'room-local', createdAt: '' })
    const fallback = engine.addTeam({ id: 'fallback', name: 'Fallback room', kind: 'group', memberIds: ['alice'],
      leadId: 'alice', roomId: 'room-fallback', createdAt: '' })
    workbench.listRooms.mockReturnValue([
      { roomId: 'room-gw', title: 'Gateway 群', createdBySessionId: 'superagent-bob',
        members: [{ sessionId: 'superagent-outsider', host: HOST }, { sessionId: 'superagent-bob', host: HOST }] },
      { roomId: 'room-person', title: 'Person 群',
        members: [{ sessionId: PERSON, host: HOST }, { sessionId: 'superagent-bob', host: HOST }] },
      { roomId: 'room-local', title: 'Gateway local title', members: [{ sessionId: PERSON, host: HOST }] },
      { roomId: 'room-foreign', title: 'Foreign', members: [{ sessionId: 'superagent-bob', host: 'host:other' }] },
    ])
    const viewers = [PERSON, 'superagent-business', 'orchestrator-master', 'superagent-bob']
    const visible = rooms.visibleRooms(viewers, [local, fallback])
    expect(visible.map(room => room.roomId)).toEqual(['room-gw', 'room-person', 'room-local', 'room-fallback'])
    expect(visible.find(room => room.roomId === 'room-gw')?.viewer).toEqual({ sessionId: 'superagent-bob', host: HOST })
    expect(visible.find(room => room.roomId === 'room-person')?.viewer).toEqual({ sessionId: PERSON, host: HOST })
    expect(visible.find(room => room.roomId === 'room-local')).toMatchObject({ teamId: 'local', teamName: 'Local room' })
    expect(rooms.requireVisible('room-foreign', viewers, [local, fallback])).toBeUndefined()

    const gateway = rooms.requireVisible('room-gw', viewers, [local, fallback])!
    const person = rooms.requireVisible('room-person', viewers, [local, fallback])!
    workbench.roomHistory.mockClear()
    await rooms.historyRoom(gateway, 25)
    expect(workbench.roomHistory).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'superagent-bob', host: HOST, roomId: 'room-gw', limit: 25,
    })
    await rooms.postRoom(gateway, 'hello', 'm-1')
    expect(workbench.roomPost).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'superagent-bob', host: HOST, roomId: 'room-gw', text: 'hello', messageId: 'm-1',
    })
    await rooms.postRoom(person, 'hi')
    expect(workbench.postRoomPerson).toHaveBeenCalledExactlyOnceWith({
      sessionId: PERSON, host: HOST, roomId: 'room-person', text: 'hi',
    })
  })

  it('ensures an idempotent 1:1 direct room, auto-appends @sessionId on person posts, and tags visible direct rooms', async () => {
    const { engine, workbench, rooms } = harness()
    engine.addSuperagent(bot('pm-1'))
    engine.addSuperagent({ ...bot('disabled-pm'), disabled: { at, by: 'bob' } })

    const [first, second] = await Promise.all([rooms.ensureDirect('pm-1'), rooms.ensureDirect('pm-1')])
    expect(first.id).toBe('direct-pm-1')
    expect(second.id).toBe('direct-pm-1')
    expect(first.kind).toBe('direct')
    expect(first.roomId).toBe('room-1')
    expect(workbench.roomCreate).toHaveBeenCalledTimes(1)

    await expect(rooms.ensureDirect('me')).rejects.toThrow()
    await expect(rooms.ensureDirect('disabled-pm')).rejects.toThrow()

    await rooms.postPerson(first.id, '帮我看下进度', 'msg-1')
    expect(workbench.postRoomPerson).toHaveBeenLastCalledWith({
      sessionId: PERSON, host: HOST, roomId: 'room-1', text: '帮我看下进度 @superagent-pm-1', messageId: 'msg-1',
    })

    await rooms.postPerson(first.id, '@superagent-pm-1 已经提过了', 'msg-2')
    expect(workbench.postRoomPerson).toHaveBeenLastCalledWith({
      sessionId: PERSON, host: HOST, roomId: 'room-1', text: '@superagent-pm-1 已经提过了', messageId: 'msg-2',
    })

    const visible = rooms.visibleRooms([PERSON, 'superagent-pm-1'], [first])
    expect(visible.find(item => item.roomId === 'room-1')).toMatchObject({
      kind: 'direct',
      directSuperagentId: 'pm-1',
      teamId: 'direct-pm-1',
    })
  })
})
