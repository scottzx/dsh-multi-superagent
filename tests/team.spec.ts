import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine, ALL_HANDS_ID, HUMAN_ID, MemoryRepositories, TEAM_BOT_LIMIT, TEAM_HOP_LIMIT, UserError, inCycle, superagentRoleDirectory,
  type Assessor, type EngineOptions, type Executor, type OutboundMessage, type Policy, type SuperagentRunner, type Team, type TeamTask } from '../src/core/index.ts'
import { SuperagentRunnerImpl, type SuperagentRunnerHost } from '../src/executor/superagent.ts'

const temporaryDirectories: string[] = []
afterEach(() => { for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
const temporaryStateDir = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'team-runner-'))
  temporaryDirectories.push(directory)
  return directory
}

/** A minimal Policy: the team's delegation only reads its version. */
const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

function harness(superagent?: SuperagentRunner) {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const runner = superagent ?? { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor, executor, outbox: {
    send: message => { outbox.push(message) }, status: () => undefined, withdraw: () => {} }, superagent: runner })
  return { repo, engine, executor, runner }
}

function team(id: string, memberIds: string[] = ['lead'], kind: Team['kind'] = 'group'): Team {
  return { id, name: id, kind, memberIds, ...kind === 'group' ? { leadId: memberIds[0] } : {}, createdAt: '2026-09-23T00:00:00.000Z' }
}

describe('the team of superagents', () => {
  it('registers superagents and teams, and refuses duplicates and unknown members', () => {
    const { engine } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    expect(engine.superagent('a')?.name).toBe('A')
    expect(engine.addTeam(team('t1', ['lead', 'a'])).id).toBe('t1')
    expect(() => engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })).toThrow(UserError)
    expect(() => engine.addTeam(team('t1', ['lead', 'a']))).toThrow(UserError)
    expect(() => engine.addTeam(team('t2', ['lead', 'ghost']))).toThrow(UserError)
    // A group needs a lead who is a member.
    expect(() => engine.addTeam({ id: 't4', name: 't4', kind: 'group', memberIds: ['a'], createdAt: '' })).toThrow(UserError)
    // A direct conversation needs no lead.
    expect(engine.addTeam({ id: 'd', name: 'd', kind: 'direct', memberIds: ['a', 'lead'], createdAt: '' }).kind).toBe('direct')
  })

  it('keeps a superagent\'s own directory apart from the project it is responsible for', () => {
    const { engine } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', directory: '/srv/copy', createdAt: '' })
    engine.addSuperagent({ id: 'b', name: 'B', role: 'specialist', createdAt: '' })
    expect(engine.superagent('a')?.directory).toBe('/srv/copy')
    // The bound project is not the working directory: every specialist works in its own role directory, so it never reads the
    // project's AGENTS.md.
    expect(superagentRoleDirectory(engine.superagent('a'), '/state')).toBe('/state/.agents/role/a')
    expect(superagentRoleDirectory(engine.superagent('b'), '/state')).toBe('/state/.agents/role/b')
    expect(superagentRoleDirectory({ id: 'x', name: 'X', role: 'specialist', directory: '   ', createdAt: '' }, '/state')).toBe('/state/.agents/role/x')
    // Bob's main Session has no role directory of its own; it works in the state directory.
    expect(superagentRoleDirectory(undefined, '/state')).toBe('/state')
  })

  it('dispatches a division, starts ready tasks, and marks the rest waiting', () => {
    const { engine, runner } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'b', name: 'B', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a', 'b']))
    const tasks = engine.proposeTeam('t1', [
      { assigneeId: 'a', text: 'do A' },
      { assigneeId: 'b', text: 'do B', after: ['a'] },
    ])
    expect(tasks.map(task => task.state)).toEqual(['proposed', 'proposed'])
    const dispatched = engine.dispatchTeam('t1')
    expect(dispatched.find(task => task.assigneeId === 'a')?.state).toBe('working')
    expect(dispatched.find(task => task.assigneeId === 'b')?.state).toBe('waiting')
    // The runner was asked to start A's turn, and not B's.
    expect((runner.start as ReturnType<typeof vi.fn>).mock.calls.map(call => call[1].assigneeId)).toEqual(['a'])
  })

  it('advances a waiting task once its dependency reports done', () => {
    const { engine, runner } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'b', name: 'B', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a', 'b']))
    engine.proposeTeam('t1', [{ assigneeId: 'a', text: 'do A' }, { assigneeId: 'b', text: 'do B', after: ['a'] }])
    const [a, b] = engine.dispatchTeam('t1') as [TeamTask, TeamTask]
    engine.reportTeamTask(a.id, { state: 'done', summary: 'A done' })
    expect(engine.tasks('t1').find(task => task.id === b.id)!.state).toBe('working')
    expect((runner.start as ReturnType<typeof vi.fn>).mock.calls.map(call => call[1].assigneeId)).toEqual(['a', 'b'])
    // A report without the declared outputs is refused; with them it ends done.
    engine.proposeTeam('t1', [{ assigneeId: 'a', text: 'again', outputs: ['out.txt'] }])
    const a2 = engine.dispatchTeam('t1').find(task => task.text === 'again')!
    expect(() => engine.reportTeamTask(a2.id, { state: 'done', summary: 'no outputs' })).toThrow(UserError)
    expect(engine.reportTeamTask(a2.id, { state: 'done', summary: 'ok', outputs: ['out.txt'] }).state).toBe('done')
  })

  it('fails a waiting task whose dependency failed', () => {
    const { engine } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'b', name: 'B', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a', 'b']))
    const [a, b] = engine.proposeTeam('t1', [{ assigneeId: 'a', text: 'do A' }, { assigneeId: 'b', text: 'do B', after: ['a'] }]) as [TeamTask, TeamTask]
    engine.dispatchTeam('t1')
    engine.reportTeamTask(a.id, { state: 'failed', summary: 'A broke' })
    expect(engine.tasks('t1').find(task => task.id === b.id)!.state).toBe('failed')
  })

  it('fails a dependency cycle at dispatch rather than waiting forever', () => {
    const { engine } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'b', name: 'B', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a', 'b']))
    const [a, b] = engine.proposeTeam('t1', [{ assigneeId: 'a', text: 'x', after: ['b'] }, { assigneeId: 'b', text: 'y', after: ['a'] }]) as [TeamTask, TeamTask]
    const dispatched = engine.dispatchTeam('t1')
    expect(dispatched.find(task => task.id === a.id)!.state).toBe('failed')
    expect(dispatched.find(task => task.id === b.id)!.state).toBe('failed')
    // The pure helper agrees: the two tasks wait on each other's members.
    const tasks: TeamTask[] = [
      { id: 'x', teamId: 't1', assigneeId: 'a', text: 'x', state: 'proposed', after: ['b'], outputs: [], createdAt: '' },
      { id: 'y', teamId: 't1', assigneeId: 'b', text: 'y', state: 'proposed', after: ['a'], outputs: [], createdAt: '' },
    ]
    expect([...inCycle(tasks)].sort()).toEqual(['x', 'y'])
  })

  it('records team messages, and mentions reach a running turn while unmentioned talk does not', () => {
    const { engine, runner } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'b', name: 'B', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a', 'b']))
    engine.proposeTeam('t1', [{ assigneeId: 'a', text: 'do A' }, { assigneeId: 'b', text: 'do B', after: ['a'] }])
    engine.dispatchTeam('t1')
    engine.sendTeamMessage('t1', 'lead', 'a heads up', 'discussion')
    // Nothing was mentioned, so the line is recorded but reaches no turn: a running turn is not steered either.
    expect((runner.deliver as ReturnType<typeof vi.fn>).mock.calls).toEqual([])
    engine.sendTeamMessage('t1', 'lead', 'a heads up', 'discussion', { mentions: ['a'] })
    // A was mentioned, so its running turn reads it; the batch is what a turn that is idle would be woken with.
    expect((runner.deliver as ReturnType<typeof vi.fn>).mock.calls.map(call => call[1].assigneeId)).toEqual(['a'])
    expect(engine.messages('t1').at(-1)?.text).toBe('a heads up')
    // A non-member cannot write to the team.
    expect(() => engine.sendTeamMessage('t1', 'ghost', 'nope', 'discussion')).toThrow(UserError)
  })

  it('lets any active group member speak, keeps member management owner-only, and hands a request to the owner without joining', () => {
    const { engine } = harness()
    engine.addSuperagent({ id: 'chief', name: 'Chief', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'b', name: 'B', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['chief', 'a']))
    // Any active member may speak in a regular group or in all-hands; non-members still cannot.
    engine.sendTeamMessage('t1', 'a', 'hi from member', 'discussion')
    expect(engine.messages('t1').at(-1)).toMatchObject({ from: 'a', text: 'hi from member' })
    engine.sendTeamMessage(ALL_HANDS_ID, 'a', 'hello all-hands', 'discussion')
    expect(engine.messages(ALL_HANDS_ID).at(-1)).toMatchObject({ from: 'a', text: 'hello all-hands' })
    expect(() => engine.sendTeamMessage('t1', 'bob', 'hi', 'discussion')).toThrow(UserError)
    engine.sendTeamMessage('t1', 'chief', 'hi', 'discussion')
    expect(engine.messages('t1').at(-1)).toMatchObject({ from: 'chief', text: 'hi' })
    expect(() => engine.addTeamMember('t1', 'a', 'b')).toThrow(UserError)
    expect(engine.addTeamMember('t1', 'chief', 'b').memberIds).toContain('b')
    expect(() => engine.removeTeamMember('t1', 'chief', 'chief')).toThrow(UserError)
    expect(engine.removeTeamMember('t1', 'chief', 'a').memberIds).not.toContain('a')
    expect(() => engine.sendTeamMessage('t1', 'a', 'removed', 'discussion')).toThrow(UserError)
    expect(() => engine.addTeamMember(ALL_HANDS_ID, 'chief', 'b')).toThrow(UserError)
    engine.setTeamOwner('t1', 'b')
    // Previous owner remains a member so it can still speak, but can no longer manage members.
    engine.sendTeamMessage('t1', 'chief', 'still a member', 'discussion')
    expect(engine.messages('t1').at(-1)).toMatchObject({ from: 'chief', text: 'still a member' })
    expect(() => engine.addTeamMember('t1', 'chief', 'a')).toThrow(UserError)
    const handed = engine.handOffTeam('t1', 'please revise the resume')
    expect(handed.mentions).toEqual(['b'])
    expect(engine.inbox('b', 'pending').map(item => item.messageId)).toEqual([handed.id])
    expect(engine.team('t1')?.memberIds).not.toContain('bob')
  })

  it('routes a direct conversation only to the members it mentions', () => {
    const { engine, runner } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'b', name: 'B', role: 'specialist', createdAt: '' })
    engine.addTeam({ id: 'direct', name: 'private', kind: 'direct', memberIds: ['a', 'b'], createdAt: '' })
    engine.proposeTeam('direct', [{ assigneeId: 'a', text: 'do A' }])
    engine.dispatchTeam('direct')
    engine.sendTeamMessage('direct', 'b', 'just between us', 'discussion', { mentions: ['a'] })
    // A was mentioned, so its running turn reads it; the sender (B) has no running turn, so only A was delivered.
    expect((runner.deliver as ReturnType<typeof vi.fn>).mock.calls.map(call => call[1].assigneeId)).toEqual(['a'])
    expect(engine.messages('direct').at(-1)?.from).toBe('b')
  })

  it('closes a round with the lead decision and refuses further work', () => {
    const { engine } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a']))
    engine.proposeTeam('t1', [{ assigneeId: 'a', text: 'do A' }])
    engine.dispatchTeam('t1')
    const decision = engine.closeTeam('t1', 'lead', '定：A 已完成')
    expect(engine.team('t1')?.closed?.by).toBe('lead')
    expect(engine.messages('t1').at(-1)?.kind).toBe('decision')
    expect(decision.text).toBe('定：A 已完成')
    expect(() => engine.proposeTeam('t1', [{ assigneeId: 'a', text: 'more' }])).toThrow(UserError)
    expect(() => engine.closeTeam('t1', 'lead', 'again')).toThrow(UserError)
  })

  it('wakes only the members a message mentions, and never searches the text', () => {
    const wake = vi.fn()
    const { engine } = harness({ start: vi.fn(), deliver: vi.fn(), stop: vi.fn(), wake })
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', persona: 'You write the copy.', capabilities: ['copy'], createdAt: '' })
    engine.addSuperagent({ id: 'b', name: 'B', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a', 'b']))
    // Naming someone in the text wakes nobody: only a mention does, and it is a structured field.
    engine.sendTeamMessage('t1', 'lead', '@a what do you think', 'discussion')
    expect(wake).not.toHaveBeenCalled()
    expect(engine.inbox('a')).toEqual([])
    engine.sendTeamMessage('t1', 'lead', 'what do you think', 'discussion', { mentions: ['a'] })
    expect(wake).toHaveBeenCalledOnce()
    expect(wake).toHaveBeenCalledWith('a')
    expect(engine.tasks('t1')).toEqual([])
    expect(engine.inbox('a').map(item => item.botId)).toEqual(['a'])
    // Any active group member may reply and wake the members it mentions.
    engine.sendTeamMessage('t1', 'a', 'back', 'discussion', { mentions: ['lead'] })
    expect(wake).toHaveBeenCalledTimes(2)
    expect(wake).toHaveBeenLastCalledWith('lead')
    engine.updateSuperagent('b', { disabled: { at: '2026-09-23T00:00:00.000Z', by: 'lead' } })
    expect(() => engine.sendTeamMessage('t1', 'lead', 'still there', 'discussion', { mentions: ['b'] })).toThrow(UserError)
    expect(() => engine.sendTeamMessage('t1', 'b', 'from disabled', 'discussion')).toThrow(UserError)
    expect(wake).toHaveBeenCalledTimes(2)
  })
  it('rejects a mention of a non-member, of the sender, or of more than five members', () => {
    const { engine } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a']))
    expect(() => engine.sendTeamMessage('t1', 'lead', 'hi', 'discussion', { mentions: ['zed'] })).toThrow(UserError)
    expect(() => engine.sendTeamMessage('t1', 'lead', 'hi', 'discussion', { mentions: ['lead'] })).toThrow(UserError)
    expect(() => engine.sendTeamMessage('t1', 'lead', 'hi', 'discussion', { mentions: ['a', 'a', 'a', 'a', 'a', 'a'] })).not.toThrow()
    expect(() => engine.sendTeamMessage('t1', 'lead', 'hi', 'discussion', { mentions: ['a', 'lead'] })).toThrow(UserError)
  })
  it('gathers mentions from several groups into one batch, with each group\'s context', () => {
    const { engine } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a']))
    engine.addTeam({ ...team('t2', ['lead', 'a']), name: 'Second' })
    engine.sendTeamMessage('t1', 'lead', 'first', 'discussion', { mentions: ['a'] })
    engine.sendTeamMessage('t2', 'lead', 'second', 'discussion', { mentions: ['a'] })
    const batch = engine.takeBatch('a')!
    expect(batch.teams.map(group => group.teamId)).toEqual(['t1', 't2'])
    expect(batch.teams.map(group => group.mentions.map(message => message.text))).toEqual([['first'], ['second']])
    expect(engine.inbox('a', 'pending')).toHaveLength(2)
    engine.deliverBatch('a', batch)
    expect(engine.inbox('a', 'pending')).toEqual([])
    expect(engine.inbox('a', 'delivered')).toHaveLength(2)
    expect(engine.takeBatch('a')).toBeUndefined()
  })
  it('pauses a group whose bots mention each other too often, and resumes when the person speaks', () => {
    const wake = vi.fn()
    const { engine } = harness({ start: vi.fn(), deliver: vi.fn(), stop: vi.fn(), wake })
    engine.ensureHuman()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'b', name: 'B', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a', 'b']))
    for (let index = 0; index < TEAM_HOP_LIMIT; index += 1) engine.sendTeamMessage('t1', 'lead', `line ${index}`, 'discussion', { mentions: ['a'] })
    expect(engine.team('t1')?.paused?.reason).toBe('hops')
    expect(engine.messages('t1').at(-1)?.kind).toBe('notice')
    const before = wake.mock.calls.length
    engine.sendTeamMessage('t1', 'lead', 'still talking', 'discussion', { mentions: ['a'] })
    expect(wake.mock.calls.length).toBe(before)
    engine.sendTeamMessage('t1', HUMAN_ID, 'carry on', 'discussion', { mentions: ['a'] })
    expect(engine.team('t1')?.paused).toBeUndefined()
    expect(engine.team('t1')?.hops).toBe(0)
    expect(wake).toHaveBeenLastCalledWith('a')
  })
  it('needs a lead in a group and at most six bots, and adds the person to every team', () => {
    const { engine } = harness()
    engine.ensureHuman()
    // A group of the person alone has no lead in it, so it is refused for that rather than for a missing member.
    expect(() => engine.addTeam(team('t1', [HUMAN_ID]))).toThrow(UserError)
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) engine.addSuperagent({ id, name: id, role: 'specialist', createdAt: '' })
    expect(() => engine.addTeam(team('big', ['lead', 'a', 'b', 'c', 'd', 'e', 'f']))).toThrow(UserError)
    const created = engine.addTeam(team('t1', ['lead', 'a']))
    expect(created.memberIds).toContain(HUMAN_ID)
    expect(engine.isHuman(HUMAN_ID)).toBe(true)
  })

  it('holds every bot in the standing all-hands group, so the lead dispatches to any of them', () => {
    const { engine, runner } = harness()
    engine.ensureHuman()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    // The group appeared with the first bot, and holds it and the person.
    expect(engine.team(ALL_HANDS_ID)).toMatchObject({ kind: 'group', leadId: 'lead' })
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toEqual(['lead', HUMAN_ID])
    // A specialist registered later joins it, so the lead needs no group-building step to reach it.
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toEqual(['lead', HUMAN_ID, 'a'])
    engine.proposeTeam(ALL_HANDS_ID, [{ assigneeId: 'a', text: 'do A' }])
    engine.dispatchTeam(ALL_HANDS_ID)
    expect((runner.start as ReturnType<typeof vi.fn>).mock.calls.map(call => call[1].assigneeId)).toEqual(['a'])
  })

  it('starts with Alice as the all-hands owner and keeps Bob out of the group', () => {
    const { engine } = harness()
    engine.ensureHuman()
    // Alice carries no directory: a directory names the project she is responsible for, and she has none.
    expect(engine.ensureAlice()).toMatchObject({ id: 'alice', name: 'Alice', builtin: true })
    expect(engine.superagent('alice')?.directory).toBeUndefined()
    expect(engine.team(ALL_HANDS_ID)?.leadId).toBe('alice')
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toEqual(['alice', HUMAN_ID])
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toEqual(['alice', HUMAN_ID, 'a'])
    expect(engine.team(ALL_HANDS_ID)?.leadId).toBe('alice')
    expect(engine.updateSuperagent('alice', { name: 'Alicia' }).name).toBe('Alicia')
    expect(() => engine.updateSuperagent('alice', { disabled: { at: '2026-09-23T00:00:00.000Z', by: 'bob' } })).toThrow(UserError)
    expect(() => engine.dissolveTeam(ALL_HANDS_ID, 'no')).toThrow(UserError)
  })

  it('keeps a closed all-hands group closed, and holds more bots than a group people build', () => {
    const { engine } = harness()
    engine.ensureHuman()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) engine.addSuperagent({ id, name: id, role: 'specialist', createdAt: '' })
    // The standing group holds every bot, past the limit a group people build has.
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toHaveLength(8)
    expect(() => engine.dissolveTeam(ALL_HANDS_ID, 'no')).toThrow(UserError)
    // A closed group is not reopened by a bot: only the person reopens it, by speaking in it.
    engine.closeTeam(ALL_HANDS_ID, 'lead', 'round done')
    engine.addSuperagent({ id: 'g', name: 'G', role: 'specialist', createdAt: '' })
    expect(engine.team(ALL_HANDS_ID)?.closed).toBeDefined()
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toContain('g')
  })

  it('delegates concrete work to a worker under a team mandate', () => {    const { repo, engine, executor } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a']))
    const [a] = engine.proposeTeam('t1', [{ assigneeId: 'a', text: 'do A' }]) as [TeamTask]
    engine.dispatchTeam('t1')
    const { ticketId } = engine.delegateTeamWork('t1', a.id, 'build the parser', 'build-parser', ['parser.ts'])
    const ticket = repo.tickets.get(ticketId)!
    expect(ticket.mandate.basis).toMatchObject({ via: 'team', team: 't1', task: a.id })
    expect(ticket.execution).toBeUndefined() // No prepareDelegated hook in this harness.
    expect(ticket.inputs[0]).toMatchObject({ kind: 'text' })
    // The executor was asked to start the delegated ticket.
    expect((executor.start as ReturnType<typeof vi.fn>).mock.calls.some(call => call[0].id === ticketId)).toBe(true)
    // Once the task ends, it can no longer delegate.
    engine.reportTeamTask(a.id, { state: 'done', summary: 'A done' })
    expect(() => engine.delegateTeamWork('t1', a.id, 'again', 'again')).toThrow(UserError)
  })

  it('refuses to file a working task under a caller who is not its assignee', () => {
    const { repo, engine } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
    engine.addTeam(team('t1', ['lead', 'a']))
    const [task] = engine.proposeTeam('t1', [{ assigneeId: 'a', text: 'do A' }]) as [TeamTask]
    engine.dispatchTeam('t1')
    expect(() => engine.delegateTeamWork('t1', task.id, 'build', 'build', undefined, undefined, 'lead')).toThrow(UserError)
    try {
      engine.delegateTeamWork('t1', task.id, 'build', 'build', undefined, undefined, 'lead')
    } catch (error) {
      expect((error as UserError).code).toBe('notTaskAssignee')
    }
    const filed = engine.delegateTeamWork('t1', task.id, 'build', 'build', undefined, undefined, 'a')
    expect(repo.tickets.get(filed.ticketId)!.mandate.basis).toMatchObject({ delegator: 'a', task: task.id })
  })
})

it('adds the person to a team created before it existed, so an older group can still be spoken to', () => {
  const { engine } = harness()
  engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
  // A team from a build before the person was a member.
  engine.addTeam({ id: 'old', name: 'Old', kind: 'group', memberIds: ['lead', 'a'], leadId: 'lead', createdAt: '' })
  expect(engine.team('old')?.memberIds).not.toContain(HUMAN_ID)
  engine.ensureHuman()
  expect(engine.team('old')?.memberIds).toContain(HUMAN_ID)
  expect(() => engine.sendTeamMessage('old', HUMAN_ID, 'still here?', 'discussion')).not.toThrow()
})

it('treats a close as the end of a round: the person speaking again starts the next one', () => {
  const { engine } = harness()
  engine.ensureHuman()
  engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  engine.addSuperagent({ id: 'a', name: 'A', role: 'specialist', createdAt: '' })
  engine.addTeam(team('t1', ['lead', 'a']))
  engine.closeTeam('t1', 'lead', '定：这一轮结束')
  expect(engine.team('t1')?.closed).toBeDefined()
  // A bot cannot reopen it: a close still stops the members from starting work.
  expect(() => engine.sendTeamMessage('t1', 'a', 'one more thing', 'discussion')).toThrow(UserError)
  // The person can: the same group goes on, with its history.
  const before = engine.messages('t1').length
  engine.sendTeamMessage('t1', HUMAN_ID, '还有一件事', 'discussion', { mentions: ['a'] })
  expect(engine.team('t1')?.closed).toBeUndefined()
  expect(engine.messages('t1').length).toBeGreaterThan(before)
  expect(engine.messages('t1').at(-1)?.text).toBe('还有一件事')
  expect(engine.inbox('a', 'pending')).toHaveLength(1)
})

function scenarioHarness(clock?: () => string) {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const runner = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn(), wake: vi.fn() }
  const engine = new Engine({
    repo,
    scope: { scope: () => ({ listened: true, observed: false }) },
    policy,
    assessor,
    executor,
    outbox: { send: message => { outbox.push(message) }, status: () => undefined, withdraw: () => {} },
    superagent: runner,
    ...clock ? { now: clock } : {},
  })
  return { repo, engine, executor, runner }
}

describe('scenario-driven gap discovery', () => {
  it('Scenario 1: Channel 2 group routing matches unique open group, falls back to all-hands, and enforces idempotency & hop/pause guardrails', () => {
    const { engine, runner } = scenarioHarness()
    engine.ensureHuman()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'notes-bot', name: 'NotesBot', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'crm-bot', name: 'CrmBot', role: 'specialist', createdAt: '' })
    engine.addTeam(team('meeting-group', ['lead', 'notes-bot']))

    // Unique open non-all-hands group containing target resolves directly without creating redundant 2-person teams.
    const first = engine.notifyTeamEvent({
      source: 'recording',
      eventId: 'rec-2026-08-property',
      eventType: 'recording.completed',
      summary: 'Property solution meeting recording finished; transcript ready.',
      at: ['notes-bot'],
    })
    expect(first).toMatchObject({ deduped: false, routed: 'direct', teamId: 'meeting-group', woke: ['notes-bot'] })
    expect(first.message).toMatchObject({
      from: 'event:recording',
      kind: 'notice',
      eventId: 'rec-2026-08-property',
      eventType: 'recording.completed',
      mentions: ['notes-bot'],
    })
    expect(runner.wake).toHaveBeenCalledTimes(1)
    expect(runner.wake).toHaveBeenCalledWith('notes-bot')
    expect(engine.inbox('notes-bot', 'pending')).toHaveLength(1)

    // Idempotency: replaying the same (source, eventId) does not duplicate messages or re-wake.
    const replay = engine.notifyTeamEvent({
      source: 'recording',
      eventId: 'rec-2026-08-property',
      eventType: 'recording.completed',
      summary: 'Property solution meeting recording finished; transcript ready.',
      at: ['notes-bot'],
    })
    expect(replay).toMatchObject({ deduped: true, routed: 'direct', teamId: 'meeting-group', woke: [] })
    expect(replay.message.id).toBe(first.message.id)
    expect(runner.wake).toHaveBeenCalledTimes(1)
    expect(engine.messages('meeting-group').filter(m => m.eventId === 'rec-2026-08-property')).toHaveLength(1)

    // Ambiguous target across multiple groups -> fallback to all-hands unless fallback is false.
    engine.addTeam(team('project-alpha', ['lead', 'crm-bot']))
    engine.addTeam(team('project-beta', ['lead', 'crm-bot']))
    const fallbackRes = engine.notifyTeamEvent({
      source: 'crm',
      eventId: 'lead-sync-1',
      summary: 'Ambiguous multi-group event.',
      at: ['lead', 'crm-bot'],
    })
    expect(fallbackRes).toMatchObject({ deduped: false, routed: 'fallback', teamId: ALL_HANDS_ID, woke: ['lead', 'crm-bot'] })
    expect(() => engine.notifyTeamEvent({
      source: 'crm',
      eventId: 'lead-sync-2',
      summary: 'Strict event without unique group',
      at: ['lead', 'crm-bot'],
      fallback: false,
    })).toThrow(UserError)

    // Channel 2 guardrails: never calls heard(), never resets/increments hops, and writes no inbox/wake when paused.
    for (let i = 0; i < TEAM_HOP_LIMIT - 1; i++) {
      engine.sendTeamMessage('meeting-group', i % 2 === 0 ? 'lead' : 'notes-bot', `hop ${i}`, 'discussion',
        { mentions: [i % 2 === 0 ? 'notes-bot' : 'lead'] })
    }
    expect(engine.team('meeting-group')?.hops).toBe(TEAM_HOP_LIMIT - 1)
    engine.notifyTeamEvent({ source: 'recording', eventId: 'rec-2', teamId: 'meeting-group', summary: 'Follow-up event', at: ['lead'] })
    expect(engine.team('meeting-group')?.hops).toBe(TEAM_HOP_LIMIT - 1)

    engine.pauseTeam('meeting-group')
    const wakeBeforePause = runner.wake.mock.calls.length
    const inboxBeforePause = engine.inbox('notes-bot', 'pending').length
    const whilePaused = engine.notifyTeamEvent({
      source: 'recording',
      eventId: 'rec-while-paused',
      teamId: 'meeting-group',
      summary: 'Arrived while paused',
      at: ['notes-bot'],
    })
    expect(whilePaused).toMatchObject({ deduped: false, teamId: 'meeting-group', woke: [] })
    expect(engine.team('meeting-group')?.paused).toBeDefined()
    expect(engine.inbox('notes-bot', 'pending')).toHaveLength(inboxBeforePause)
    expect(runner.wake).toHaveBeenCalledTimes(wakeBeforePause)
    expect(engine.messages('meeting-group').some(m => m.eventId === 'rec-while-paused')).toBe(true)
  })

  it('Scenario 2: owner spawns subagents with auto-join, anti-recursion, and capacity rollback', () => {
    const { engine } = scenarioHarness()
    engine.ensureHuman()
    engine.addSuperagent({ id: 'owner', name: 'Owner', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'alice', name: 'Alice', role: 'specialist', createdAt: '' })
    engine.addTeam(team('proj', ['owner', 'alice']))

    // Non-owner cannot spawn.
    expect(() => engine.spawnTeamSubagent('proj', 'alice', { id: 'sub-bad', name: 'Bad' })).toThrow(UserError)
    try { engine.spawnTeamSubagent('proj', 'alice', { id: 'sub-bad', name: 'Bad' }) } catch (e) {
      expect((e as UserError).code).toBe('notGroupOwner')
    }

    // Owner spawns dynamically and the subagent joins both `proj` and `all-hands`.
    const spawned = engine.spawnTeamSubagent('proj', 'owner', { id: 'sub-gameplay', name: 'Gameplay Subagent', skills: ['godot'] })
    expect(spawned.team.id).toBe('proj')
    expect(spawned.team.memberIds).toContain('sub-gameplay')
    expect(spawned.superagent.spawnedBy).toEqual({ superagentId: 'owner', teamId: 'proj' })
    expect(engine.superagent('sub-gameplay')?.skills).toEqual(['godot'])
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toContain('sub-gameplay')

    // Anti-recursion: even if made a group owner, a spawned subagent cannot spawn another subagent.
    engine.addTeam(team('proj-2', ['sub-gameplay', 'alice']))
    try {
      engine.spawnTeamSubagent('proj-2', 'sub-gameplay', { id: 'sub-grandchild', name: 'Grandchild' })
      expect.unreachable('expected subagentCannotSpawn')
    } catch (e) {
      expect(e).toBeInstanceOf(UserError)
      expect((e as UserError).code).toBe('subagentCannotSpawn')
    }

    // Capacity limit rollback: filling group to TEAM_BOT_LIMIT leaves no orphan superagent on overflow.
    const currentBots = engine.team('proj')!.memberIds.filter(id => engine.superagent(id)?.role === 'specialist').length
    for (let i = currentBots; i < TEAM_BOT_LIMIT; i++) {
      engine.spawnTeamSubagent('proj', 'owner', { id: `sub-fill-${i}`, name: `Fill ${i}` })
    }
    expect(() => engine.spawnTeamSubagent('proj', 'owner', { id: 'sub-overflow', name: 'Overflow' })).toThrow(UserError)
    try {
      engine.spawnTeamSubagent('proj', 'owner', { id: 'sub-overflow', name: 'Overflow' })
    } catch (e) {
      expect((e as UserError).code).toBe('teamTooLarge')
    }
    expect(engine.superagent('sub-overflow')).toBeUndefined()
    expect(engine.team(ALL_HANDS_ID)?.memberIds).not.toContain('sub-overflow')
  })

  it('Scenario 3: A2A trial/formal delegation embeds metadata and wakes delegator on blocked question or ready proposals', () => {
    let tick = 0
    const { repo, engine, runner } = scenarioHarness(() => `2026-09-23T00:00:0${++tick}.000Z`)
    engine.ensureHuman()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'alice', name: 'Alice', role: 'specialist', createdAt: '' })
    engine.addTeam(team('dev', ['lead', 'alice']))
    const [aliceTask] = engine.proposeTeam('dev', [{ assigneeId: 'alice', text: 'Explore and ship CRM module' }]) as [TeamTask]
    engine.dispatchTeam('dev')

    // Delegate trial A2A work with target, role, and acceptance checks.
    const delegated = engine.delegateTeamWork('dev', aliceTask.id, 'Prototype SQLite CRM adapter', 'crm-trial', ['crm.md'],
      { mode: 'trial', targetId: 'acp-crm', roleId: 'architect', checks: ['pnpm typecheck'] })

    const trialTicket = repo.tickets.get(delegated.ticketId)!
    expect(trialTicket.mandate.basis).toMatchObject({
      via: 'team',
      team: 'dev',
      task: aliceTask.id,
      delegator: 'alice',
      a2a: { mode: 'trial', targetId: 'acp-crm', roleId: 'architect', checks: ['pnpm typecheck'] },
    })
    const firstInput = trialTicket.inputs[0]!
    expect(firstInput.kind).toBe('text')
    if (firstInput.kind !== 'text') throw new Error('expected text input')
    expect(firstInput.text).toContain('A2A mode: trial')
    expect(firstInput.text).toContain('A2A target: acp-crm')
    expect(firstInput.text).toContain('Checks:\npnpm typecheck')

    // Non-question progress report does not wake/deliver to delegator or spam the group.
    const msgBefore = engine.messages('dev').length
    engine.report(trialTicket.id, { state: 'progress', summary: 'Reading CRM docs' })
    expect(engine.messages('dev')).toHaveLength(msgBefore)
    expect(runner.deliver).not.toHaveBeenCalled()
    expect(runner.wake).not.toHaveBeenCalled()

    // While delegator's task is running, blocked + question delivers via Channel 2 into her live turn without calling heard().
    engine.report(trialTicket.id, { state: 'blocked', summary: 'Auth mode needed', question: 'Use local SQLite or HTTP token?' })
    expect(runner.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'dev' }),
      expect.objectContaining({ id: aliceTask.id }),
    )
    const qMsg = engine.messages('dev').at(-1)!
    expect(qMsg.from).toBe('event:ticket')
    expect(qMsg.eventType).toBe('ticket.blocked')
    expect(qMsg.text).toContain('Question: Use local SQLite or HTTP token?')
    expect(qMsg.mentions).toEqual(['alice'])
    expect(qMsg.text.startsWith(`[A2A trial ${trialTicket.id}]`)).toBe(true)

    // Formal mode delegation also attaches A2A spec cleanly while the task is still working.
    const formal = engine.delegateTeamWork('dev', aliceTask.id, 'Implement CRM sync', 'crm-formal', ['src/crm.ts'],
      { mode: 'formal', checks: ['pnpm test'] })
    expect(repo.tickets.get(formal.ticketId)!.mandate.basis).toMatchObject({ a2a: { mode: 'formal', checks: ['pnpm test'] } })

    const implicit = engine.delegateTeamWork('dev', aliceTask.id, 'Look up the route', 'route-implicit', undefined,
      { targetId: 'legacy:scott-mac-dsh' })
    const implicitTicket = repo.tickets.get(implicit.ticketId)!
    expect(implicitTicket.mandate.basis.via === 'team' ? implicitTicket.mandate.basis.a2a?.mode : 'missing').toBeUndefined()
    const implicitInput = implicitTicket.inputs[0]
    expect(implicitInput?.kind === 'text' ? implicitInput.text : '').not.toContain('A2A mode')
    engine.assignmentDelegation(implicitTicket.id, implicitTicket.assignments[0]!.id, {
      job_id: 'job-implicit', lifecycle_mode: 'formal', updated_at: '2026-09-23T00:00:09.000Z',
    })
    engine.report(implicitTicket.id, { state: 'waiting', summary: 'Gateway kept formal', question: 'Continue?' })
    expect(engine.messages('dev').at(-1)!.text.startsWith(`[A2A formal ${implicitTicket.id}]`)).toBe(true)

    // Once delegator's task ends (idle), ready + proposals wakes delegator's Session via runner.wake('alice').
    engine.reportTeamTask(aliceTask.id, { state: 'done', summary: 'Trial handed off; awaiting worker result' })
    engine.report(trialTicket.id, {
      state: 'ready',
      summary: 'Trial complete',
      proposals: [{ title: 'Ship formal CRM adapter', description: 'Add sync cron', roleId: 'backend', checks: ['pnpm check'] }],
    })
    const finalTicket = repo.tickets.get(trialTicket.id)!
    expect(finalTicket.assignments[0]!.report?.proposals).toHaveLength(1)
    expect(finalTicket.assignments[0]!.report?.proposals?.[0]!.title).toBe('Ship formal CRM adapter')
    expect(runner.wake).toHaveBeenCalledWith('alice')
    const rMsg = engine.messages('dev').at(-1)!
    expect(rMsg.eventType).toBe('ticket.ready')
    expect(rMsg.text).toContain('Ship formal CRM adapter')
    expect(engine.inbox('alice', 'pending').length).toBeGreaterThanOrEqual(2)
  })

  it('Scenario 4: hot-plugging CRM/tool skills via updateSuperagent requires no code or team restructure', () => {
    const { engine } = scenarioHarness()
    engine.ensureHuman()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    const ops = engine.addSuperagent({ id: 'ops', name: 'Ops', role: 'specialist', skills: ['todo-read'], createdAt: '' })
    expect(ops.skills).toEqual(['todo-read'])
    engine.addTeam(team('crm-ops', ['lead', 'ops']))

    // Hot-plug new CRM skill, capability, and persona.
    const updated = engine.updateSuperagent('ops', {
      skills: ['todo-read', 'crm-sqlite-mcp'],
      capabilities: ['crm-intake', 'meeting-notes'],
      persona: 'Use crm-sqlite-mcp when structured property leads arrive.',
    })
    expect(updated.skills).toEqual(['todo-read', 'crm-sqlite-mcp'])
    expect(updated.capabilities).toEqual(['crm-intake', 'meeting-notes'])
    expect(engine.team('crm-ops')?.memberIds).toContain('ops')

    // Existing group continues routing Channel 2 events cleanly after hot-plug update.
    const groupRes = engine.notifyTeamEvent({
      source: 'crm',
      eventId: 'crm-hotplug-1',
      summary: 'New property customer imported via MCP.',
      at: ['ops'],
    })
    expect(groupRes).toMatchObject({ routed: 'direct', teamId: 'crm-ops', woke: ['ops'] })
  })

  it('Scenario 5: edge cases — disabled/removed delegator fallback, early closed team safety, and same-ms parallel batching', () => {
    // 5a: Delegator disabled or removed -> Channel 2 callback falls back to group owner instead of failing report().
    let ms = 1
    const { repo, engine, runner } = scenarioHarness(() => `2026-09-23T00:01:00.${String(ms++).padStart(3, '0')}Z`)
    engine.ensureHuman()
    engine.addSuperagent({ id: 'owner', name: 'Owner', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'alice', name: 'Alice', role: 'specialist', createdAt: '' })
    engine.addTeam(team('g5a', ['owner', 'alice']))
    const [task5a] = engine.proposeTeam('g5a', [{ assigneeId: 'alice', text: 'Run check' }]) as [TeamTask]
    engine.dispatchTeam('g5a')
    const d1 = engine.delegateTeamWork('g5a', task5a.id, 'Check customer backlog', 'check-backlog')
    engine.updateSuperagent('alice', { disabled: { at: '2026-09-23T00:01:00.500Z', by: 'me' } })
    engine.report(d1.ticketId, { state: 'ready', summary: 'Backlog checked while alice disabled' })
    expect(runner.wake).toHaveBeenLastCalledWith('owner')
    expect(engine.messages('g5a').at(-1)?.mentions).toEqual(['owner'])
    expect(engine.inbox('alice', 'pending')).toHaveLength(0)

    // 5b: Early closed/dissolved team -> worker report() succeeds without throwing teamClosed and leaks nothing to all-hands.
    engine.addTeam(team('g5b', ['owner']))
    const [task5b] = engine.proposeTeam('g5b', [{ assigneeId: 'owner', text: 'Draft proposal' }]) as [TeamTask]
    engine.dispatchTeam('g5b')
    const d2 = engine.delegateTeamWork('g5b', task5b.id, 'Write draft', 'write-draft')
    engine.dissolveTeam('g5b', 'Project cancelled early')
    const allHandsCountBefore = engine.messages(ALL_HANDS_ID).length
    const closedReport = engine.report(d2.ticketId, { state: 'ready', summary: 'Completed after group close' })
    expect(closedReport.ended?.outcome).toBe('completed')
    expect(closedReport.assignments[0]!.report?.state).toBe('ready')
    expect(engine.messages(ALL_HANDS_ID)).toHaveLength(allHandsCountBefore)

    // 5c: Same-millisecond parallel delegated tickets get distinct IDs and batch cleanly into one InboxBatch.
    const sameMs = scenarioHarness(() => '2026-09-23T00:02:00.000Z')
    sameMs.engine.ensureHuman()
    sameMs.engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    sameMs.engine.addSuperagent({ id: 'alice', name: 'Alice', role: 'specialist', createdAt: '' })
    sameMs.engine.addTeam(team('g5c', ['lead', 'alice']))
    const [task5c] = sameMs.engine.proposeTeam('g5c', [{ assigneeId: 'alice', text: 'Parallel dispatch' }]) as [TeamTask]
    sameMs.engine.dispatchTeam('g5c')
    const p1 = sameMs.engine.delegateTeamWork('g5c', task5c.id, 'Build module one', 'mod-1')
    const p2 = sameMs.engine.delegateTeamWork('g5c', task5c.id, 'Build module two', 'mod-2')
    expect(p1.ticketId).not.toBe(p2.ticketId)
    expect(sameMs.repo.tickets.get(p1.ticketId)).toBeDefined()
    expect(sameMs.repo.tickets.get(p2.ticketId)).toBeDefined()

    sameMs.engine.report(p1.ticketId, { state: 'ready', summary: 'Module 1 done' })
    sameMs.engine.report(p2.ticketId, { state: 'ready', summary: 'Module 2 done' })
    const batch = sameMs.engine.takeBatch('alice')
    expect(batch).toBeDefined()
    expect(batch!.teams).toHaveLength(1)
    expect(batch!.teams[0]!.mentions).toHaveLength(2)
  })

  it('Scenario 6: specialist-only observer groups exclude humans, allow multi-human groups, and keep observers read-only', () => {
    const { engine } = scenarioHarness()
    engine.ensureHuman()
    engine.addSuperagent({ id: 'human-2', name: 'Teammate', role: 'human', createdAt: '' })
    engine.addSuperagent({ id: 'alice', name: 'Alice', role: 'specialist', createdAt: '' })
    engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })

    // Specialist-only observer group never adds humans, even after ensureHuman() runs again.
    const internal = engine.addTeam({
      id: 'internal-sync',
      name: 'Internal Sync',
      kind: 'group',
      memberIds: ['alice', 'pm'],
      leadId: 'alice',
      observerOnly: true,
      createdAt: '',
    })
    expect(internal.memberIds).toEqual(['alice', 'pm'])
    expect(internal.observerOnly).toBe(true)
    engine.ensureHuman()
    expect(engine.team('internal-sync')?.memberIds).toEqual(['alice', 'pm'])

    // Bots discuss freely inside the group; human observer can read but cannot post.
    engine.sendTeamMessage('internal-sync', 'alice', 'Sync check', 'discussion', { mentions: ['pm'] })
    expect(engine.messages('internal-sync')).toHaveLength(1)
    try {
      engine.sendTeamMessage('internal-sync', HUMAN_ID, 'observer intruding', 'discussion')
      expect.unreachable('expected notAMember')
    } catch (error) {
      expect(error).toBeInstanceOf(UserError)
      expect((error as UserError).code).toBe('notAMember')
    }

    // Standard multi-human + multi-specialist collaboration group includes multiple humans seamlessly.
    const multiHuman = engine.addTeam({
      id: 'project-multi',
      name: 'Multi-Human Project',
      kind: 'group',
      memberIds: ['alice', 'pm', HUMAN_ID, 'human-2'],
      leadId: 'alice',
      createdAt: '',
    })
    expect(multiHuman.memberIds).toEqual(expect.arrayContaining(['alice', 'pm', HUMAN_ID, 'human-2']))
  })
})

describe('superagent turn delivery', () => {
  function runnerFor(world: ReturnType<typeof scenarioHarness>, holds: (sessionId: string, requestId: string) => Promise<boolean> = async () => false) {
    const prompts: { sessionId: string; requestId: string; text: string; mode: string }[] = []
    const handlers = new Map<string, (payload: { teamId: string; taskId: string; botId: string }) => Promise<void>>()
    const sessions = {
      ensure: vi.fn(async () => ({})),
      prompt: vi.fn(async (sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer') => {
        prompts.push({ sessionId, requestId, text, mode })
      }),
      holds: vi.fn(holds),
    }
    const host = {
      context: { agents: { get: () => ({ id: 'present' }) } },
      engine: world.engine,
      store: world.repo,
      effects: { enqueue: vi.fn(), handle: (kind: string, fn: (payload: { teamId: string; taskId: string; botId: string }) => Promise<void>) => { handlers.set(kind, fn) } },
      sessions,
      machine: { stateDir: temporaryStateDir() },
      lifetime: new AbortController().signal,
      closing: () => false,
      paused: () => false,
    }
    new SuperagentRunnerImpl(host as unknown as SuperagentRunnerHost)
    return { prompts, handlers, sessions }
  }
  it('does not steer a superagent its own message, and skips a task that is no longer working', async () => {
    let now = '2026-09-23T00:00:00.000Z'
    const world = scenarioHarness(() => now)
    world.engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', directory: temporaryStateDir(), createdAt: '' })
    world.engine.addSuperagent({ id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' })
    world.engine.addTeam(team('g', ['pm', 'dev']))
    const [task] = world.engine.proposeTeam('g', [{ assigneeId: 'pm', text: 'coordinate' }]) as [TeamTask]
    world.engine.dispatchTeam('g')
    now = '2026-09-23T00:00:01.000Z'
    world.engine.superagentStarted('g', task.id)
    world.engine.superagentDelivered('g', task.id)
    now = '2026-09-23T00:00:02.000Z'
    world.engine.sendTeamMessage('g', 'pm', 'I will delegate', 'discussion')
    now = '2026-09-23T00:00:03.000Z'
    world.engine.sendTeamMessage('g', 'dev', 'please review', 'discussion', { mentions: ['pm'] })
    const box = runnerFor(world)
    await box.handlers.get('superagent-delivery')!({ teamId: 'g', taskId: task.id, botId: 'pm' })
    expect(box.prompts).toEqual([expect.objectContaining({ text: 'dev: please review', mode: 'steer' })])
    expect(box.prompts[0]!.text).not.toContain('I will delegate')
    const stored = world.repo.team.tasks.get(task.id)!
    world.repo.team.tasks.save({ ...stored, state: 'done' })
    await box.handlers.get('superagent-delivery')!({ teamId: 'g', taskId: task.id, botId: 'pm' })
    expect(box.prompts).toHaveLength(1)
  })
  it('skips a launch prompt the session already holds and still marks the turn running', async () => {
    const world = scenarioHarness(() => '2026-09-23T00:00:00.000Z')
    world.engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
    world.engine.addTeam(team('g', ['pm']))
    const [task] = world.engine.proposeTeam('g', [{ assigneeId: 'pm', text: 'coordinate' }]) as [TeamTask]
    world.engine.dispatchTeam('g')
    const box = runnerFor(world, async (_sessionId, requestId) => requestId === `superagent-task:${task.id}`)
    await box.handlers.get('superagent-launch')!({ teamId: 'g', taskId: task.id, botId: 'pm' })
    expect(box.sessions.prompt).not.toHaveBeenCalled()
    expect(world.engine.tasks('g').find(item => item.id === task.id)?.turn).toMatchObject({ state: 'running' })
  })
  it('does not prompt an inbox batch the session already holds', async () => {
    const world = scenarioHarness(() => '2026-09-01T00:00:00.000Z')
    world.engine.ensureHuman()
    world.engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
    world.engine.addSuperagent({ id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' })
    world.engine.addTeam(team('g', ['pm', 'dev']))
    world.engine.sendTeamMessage('g', 'dev', 'pm please look', 'discussion', { mentions: ['pm'] })
    const box = runnerFor(world, async () => true)
    await box.handlers.get('superagent-inbox')!({ teamId: 'g', taskId: '', botId: 'pm' })
    expect(box.sessions.prompt).not.toHaveBeenCalled()
    expect(world.engine.inbox('pm', 'pending')).toEqual([])
  })
  it('leaves an inbox batch pending when a turn starts while the session opens', async () => {
    const world = scenarioHarness(() => '2026-09-01T00:00:00.000Z')
    world.engine.ensureHuman()
    world.engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
    world.engine.addSuperagent({ id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' })
    world.engine.addTeam(team('g', ['pm', 'dev']))
    world.engine.sendTeamMessage('g', 'dev', 'pm please look', 'discussion', { mentions: ['pm'] })
    const handlers = new Map<string, (payload: { teamId: string; taskId: string; botId: string }) => Promise<void>>()
    const prompt = vi.fn(async () => {})
    const host = {
      context: { agents: { get: () => undefined } },
      engine: world.engine,
      store: world.repo,
      effects: { enqueue: vi.fn(), handle: (kind: string, fn: (payload: { teamId: string; taskId: string; botId: string }) => Promise<void>) => { handlers.set(kind, fn) } },
      sessions: {
        ensure: vi.fn(async () => {
          const [task] = world.engine.proposeTeam('g', [{ assigneeId: 'pm', text: 'now working' }]) as [TeamTask]
          world.engine.dispatchTeam('g')
          expect(task.state === 'proposed' || task.state === 'working' || task.state === 'waiting').toBe(true)
        }),
        prompt,
        holds: vi.fn(async () => false),
      },
      machine: { stateDir: temporaryStateDir() },
      lifetime: new AbortController().signal,
      closing: () => false,
      paused: () => false,
    }
    new SuperagentRunnerImpl(host as unknown as SuperagentRunnerHost)
    await expect(handlers.get('superagent-inbox')!({ teamId: 'g', taskId: '', botId: 'pm' })).rejects.toThrow(/busy with a task/)
    expect(prompt).not.toHaveBeenCalled()
    expect(world.engine.inbox('pm', 'pending').length).toBeGreaterThan(0)
  })
})
