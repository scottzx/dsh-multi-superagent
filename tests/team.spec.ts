import { describe, expect, it, vi } from 'vitest'
import { Engine, ALL_HANDS_ID, HUMAN_ID, MemoryRepositories, TEAM_BOT_LIMIT, UserError, superagentRoleDirectory,
  type Assessor, type Executor, type OutboundMessage, type Policy, type Team, type TeamTask } from '../src/core/index.ts'

/** A minimal Policy: team organization commands only read its version. */
const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

function harness() {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor, executor, outbox: {
    send: message => { outbox.push(message) }, status: () => undefined, withdraw: () => {} } })
  return { repo, engine, executor }
}

function team(id: string, memberIds: string[] = ['lead'], kind: Team['kind'] = 'group'): Team {
  return { id, name: id, kind, memberIds, ...kind === 'group' ? { leadId: memberIds[0] } : {}, createdAt: '2026-09-23T00:00:00.000Z' }
}

const member = (id: string, fields: Record<string, unknown> = {}) => ({ id, name: id, role: 'specialist' as const, createdAt: '', ...fields })

describe('room-backed team organization metadata', () => {
  it('registers superagents and teams, and refuses duplicates and unknown members', () => {
    const { engine } = harness()
    engine.addSuperagent(member('lead'))
    engine.addSuperagent(member('a'))
    expect(engine.superagent('a')?.name).toBe('a')
    expect(engine.addTeam(team('t1', ['lead', 'a'])).id).toBe('t1')
    expect(() => engine.addSuperagent(member('a'))).toThrow(UserError)
    expect(() => engine.addTeam(team('t1', ['lead', 'a']))).toThrow(UserError)
    expect(() => engine.addTeam(team('t2', ['lead', 'ghost']))).toThrow(UserError)
    expect(() => engine.addTeam({ id: 't4', name: 't4', kind: 'group', memberIds: ['a'], createdAt: '' })).toThrow(UserError)
    expect(engine.addTeam(team('d', ['a', 'lead'], 'direct')).kind).toBe('direct')
  })

  it('keeps a superagent\'s own directory apart from the project it is responsible for', () => {
    const { engine } = harness()
    engine.addSuperagent(member('lead'))
    engine.addSuperagent(member('a', { directory: '/srv/copy' }))
    engine.addSuperagent(member('b'))
    expect(engine.superagent('a')?.directory).toBe('/srv/copy')
    expect(superagentRoleDirectory(engine.superagent('a'), '/state')).toBe('/state/.agents/role/a')
    expect(superagentRoleDirectory(engine.superagent('b'), '/state')).toBe('/state/.agents/role/b')
    expect(superagentRoleDirectory({ id: 'x', name: 'X', role: 'specialist', directory: '   ', createdAt: '' }, '/state')).toBe('/state/.agents/role/x')
    expect(superagentRoleDirectory(undefined, '/state')).toBe('/state')
  })

  it('keeps all-hands membership in sync with hiring and the person seat identity', () => {
    const { engine } = harness()
    engine.ensureHuman()
    engine.addSuperagent(member('lead'))
    engine.addSuperagent(member('a'))
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toEqual(['lead', HUMAN_ID, 'a'])
    engine.setTeamOwner(ALL_HANDS_ID, 'a')
    engine.addSuperagent(member('b'))
    expect(engine.team(ALL_HANDS_ID)).toMatchObject({ leadId: 'a', memberIds: ['lead', HUMAN_ID, 'a', 'b'] })
    expect(() => engine.addTeamMember(ALL_HANDS_ID, 'a', 'lead')).toThrow(UserError)
    expect(() => engine.dissolveTeam(ALL_HANDS_ID, 'done')).toThrow(UserError)
  })

  it('allows only the owner to manage members and preserves organization metadata on dissolve', () => {
    const { engine, repo } = harness()
    engine.addSuperagent(member('owner'))
    engine.addSuperagent(member('a'))
    engine.addSuperagent(member('b'))
    engine.addTeam(team('t1', ['owner', 'a']))
    engine.setTeamRoom('t1', 'room-t1')
    expect(() => engine.addTeamMember('t1', 'a', 'b')).toThrow(UserError)
    expect(engine.addTeamMember('t1', 'owner', 'b').memberIds).toContain('b')
    expect(() => engine.removeTeamMember('t1', 'owner', 'owner')).toThrow(UserError)
    expect(engine.removeTeamMember('t1', 'owner', 'a').memberIds).not.toContain('a')
    engine.setTeamOwner('t1', 'b')
    expect(() => engine.addTeamMember('t1', 'owner', 'a')).toThrow(UserError)
    expect(engine.dissolveTeam('t1', 'done')).toMatchObject({ roomId: 'room-t1', closed: { by: 'bob', summary: 'done' } })
    expect(() => engine.addTeamMember('t1', 'b', 'a')).toThrow(UserError)
    expect(repo.team).not.toHaveProperty('messages')
    expect(repo.team).not.toHaveProperty('inbox')
    expect(repo.team).not.toHaveProperty('cursors')
  })

  it('spawns a specialist into the group without allowing nested spawning or spawning by Alice', () => {
    const { engine } = harness()
    engine.ensureAlice('/state')
    engine.addTeam(team('t-alice', ['alice']))
    expect(() => engine.spawnTeamSubagent('t-alice', 'alice', { id: 'from-alice', name: 'From Alice' }))
      .toThrow(new UserError('subagentCannotSpawn'))
    expect(engine.superagent('from-alice')).toBeUndefined()
    engine.addSuperagent(member('lead'))
    engine.addTeam(team('t1', ['lead']))
    const first = engine.spawnTeamSubagent('t1', 'lead', { id: 'sub', name: 'Sub' })
    expect(first.team.memberIds).toContain('sub')
    expect(engine.superagent('sub')).toMatchObject({ spawnedBy: { superagentId: 'lead', teamId: 't1' } })
    expect(() => engine.spawnTeamSubagent('t1', 'sub', { id: 'nested', name: 'Nested' })).toThrow(UserError)
    const created: string[] = []
    for (let index = 0; index < TEAM_BOT_LIMIT; index += 1) created.push(`m${index}`)
    for (const id of created) engine.addSuperagent(member(id))
    for (const id of created.slice(0, TEAM_BOT_LIMIT - 2)) engine.addTeamMember('t1', 'lead', id)
    expect(() => engine.spawnTeamSubagent('t1', 'lead', { id: 'overflow', name: 'Overflow' })).toThrow(UserError)
  })

  it('enforces the group bot limit while allowing the standing all-hands group to exceed it', () => {
    const { engine } = harness()
    const ids = Array.from({ length: TEAM_BOT_LIMIT + 1 }, (_, index) => `m${index}`)
    for (const id of ids) engine.addSuperagent(member(id))
    expect(() => engine.addTeam(team('too-large', ids))).toThrow(UserError)
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toEqual(expect.arrayContaining(ids))
  })

  it('validates custom Session ids and keeps the person free of Session and organization fields', () => {
    const { engine } = harness()
    engine.addSuperagent(member('a', { sessionId: 'session-a' }))
    expect(() => engine.addSuperagent(member('b', { sessionId: 'session-a' }))).toThrow(UserError)
    expect(() => engine.addSuperagent(member('c', { sessionId: 'worker-old' }))).toThrow(UserError)
    engine.ensureHuman()
    expect(engine.superagent(HUMAN_ID)).not.toHaveProperty('sessionId')
    expect(engine.superagent(HUMAN_ID)).not.toHaveProperty('layer')
    expect(engine.updateSuperagent('a', { sessionId: null }).sessionId).toBeUndefined()
  })

  it('retains legacy TeamTask rows as read-only queries for old team mandate revalidation', () => {
    const { engine, repo } = harness()
    engine.addSuperagent(member('lead'))
    engine.addSuperagent(member('a'))
    engine.addTeam(team('t1', ['lead', 'a']))
    const legacy: TeamTask = { id: 'old-task', teamId: 't1', assigneeId: 'a', text: 'old work', state: 'working',
      after: [], outputs: ['old.txt'], report: 'old report', createdAt: '2026-09-23T00:00:00.000Z' }
    vi.spyOn(repo.team.tasks, 'list').mockReturnValue([legacy])
    vi.spyOn(repo.team.tasks, 'get').mockImplementation(id => id === legacy.id ? legacy : undefined)
    expect(engine.tasks('t1')).toEqual([legacy])
    expect(repo.team.tasks).not.toHaveProperty('save')
    expect(engine.team('t1')?.roomId).toBeUndefined()
  })

  it('exposes no local conversation, inbox, pause, dispatch, or runner APIs', () => {
    const { engine, repo } = harness()
    for (const name of ['messages', 'sendTeamMessage', 'notifyTeamEvent', 'handOffTeam', 'inbox', 'takeBatch', 'deliverBatch',
      'pauseTeam', 'resumeTeam', 'proposeTeam', 'dispatchTeam', 'reportTeamTask', 'closeTeam', 'delegateTeamWork',
      'superagentStarted', 'superagentDelivered', 'superagentTurnEnded', 'superagentFailed']) {
      expect(engine).not.toHaveProperty(name)
    }
    expect(repo.team).not.toHaveProperty('messages')
    expect(repo.team).not.toHaveProperty('inbox')
    expect(repo.team).not.toHaveProperty('cursors')
  })
})
