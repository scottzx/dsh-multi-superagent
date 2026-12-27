import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, key, type Policy, type Superagent } from '../src/core/index.ts'
import { RoomManager } from '../src/app/rooms.ts'
import { leadTeamTools, superagentTools } from '../src/app/tools/superagent.ts'
import type { Tool } from '../src/app/tools/tool.ts'
import { fakeRoomWorkbench } from './fixtures/room-workbench.ts'

const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000,
  gate: () => ({ admissible: false, reason: 'n/a' }), revalidate: () => true, admitsInferred: () => false })

function harness() {
  const repo = new MemoryRepositories()
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
    assessor: { request: vi.fn(), release: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
  engine.ensureHuman()
  const roomStore = fakeRoomWorkbench()
  const rooms = new RoomManager({ workbench: roomStore.workbench, engine, sessionHost: 'dsh-superagent',
    personSeatSessionId: 'person-seat' })
  return { repo, engine, roomStore, rooms }
}

const run = async (tools: Tool[], name: string, args: unknown) => {
  const found = tools.find(item => item.name === name)
  if (!found) throw new Error(`Missing tool ${name}`)
  return await found.execute(found.schema.parse(args), new AbortController().signal) as Record<string, unknown>
}

const pm = (id: string, sessionId?: string): Superagent => ({ id, name: id, role: 'specialist', layer: 'pm', level: 1,
  ...sessionId ? { sessionId } : {}, createdAt: '' })

describe('Step2 room-backed organization tools', () => {
  it('removes local conversation and task-execution tools from every own-tool surface', () => {
    const { repo, engine, rooms } = harness()
    engine.addSuperagent(pm('owner'))
    engine.addSuperagent({ id: 'worker', name: 'Worker', role: 'specialist', layer: 'specialist', level: 2, createdAt: '' })
    const lead = leadTeamTools({ engine, store: { team: repo.team }, rooms, leadId: 'bob' }).map(tool => tool.name)
    expect(lead).toEqual(['lead_team_create_superagent', 'lead_team_promote_session', 'lead_team_rotate_session',
      'lead_team_list_superagents', 'lead_team_update_superagent',
      'lead_team_create', 'lead_team_set_owner', 'lead_team_dissolve', 'lead_team_read'])
    expect(superagentTools({ engine, rooms, superagent: engine.superagent('owner')! }).map(tool => tool.name).sort())
      .toEqual(['superagent_team_add_member', 'superagent_team_remove_member', 'superagent_team_spawn_subagent',
        'superagent_workspace_read', 'superagent_workspace_tree'])
    expect(superagentTools({ engine, rooms, superagent: engine.superagent('worker')!, allowGroupCreation: true })).toEqual([])
    expect(superagentTools({ engine, rooms, superagent: engine.superagent('owner')!, allowGroupCreation: true })
      .map(tool => tool.name)).toContain('superagent_team_create_group')
  })

  it('ensures the room before posting a request to the owner by @sessionId with a stable message id', async () => {
    const { repo, engine, roomStore, rooms } = harness()
    engine.addSuperagent(pm('owner', 'session-promoted-owner'))
    const lead = leadTeamTools({ engine, store: { team: repo.team }, rooms, leadId: 'bob' })
    const result = await run(lead, 'lead_team_create', { id: 'project', name: 'Project', kind: 'group',
      member_ids: ['owner'], lead_id: 'owner', request: 'Please investigate the regression.' })
    const team = engine.team('project')!
    expect(team.roomId).toBeDefined()
    expect(result).toMatchObject({ team: { id: 'project', roomId: team.roomId },
      message_id: key('team-request', 'project', 'owner', 'Please investigate the regression.') })
    expect(roomStore.workbench.roomCreate).toHaveBeenCalledTimes(1)
    expect(roomStore.workbench.postRoomPerson).toHaveBeenCalledTimes(1)
    expect(roomStore.workbench.postRoomPerson.mock.calls[0]![0]).toMatchObject({
      roomId: team.roomId, sessionId: 'person-seat', text: '@session-promoted-owner\nPlease investigate the regression.',
      messageId: result.message_id,
    })
    expect(roomStore.workbench.roomCreate.mock.invocationCallOrder[0])
      .toBeLessThan(roomStore.workbench.postRoomPerson.mock.invocationCallOrder[0]!)
    expect(roomStore.history(team.roomId!)).toHaveLength(1)
    expect(roomStore.history(team.roomId!)[0]).toMatchObject({ authorKind: 'person', messageId: result.message_id })
  })

  it('returns only organization metadata from lead_team_read, including roomId', async () => {
    const { repo, engine, rooms } = harness()
    engine.addSuperagent(pm('owner'))
    const team = engine.addTeam({ id: 'project', name: 'Project', kind: 'group', memberIds: ['owner'], leadId: 'owner', createdAt: '' })
    await rooms.ensure(team)
    const tasks = vi.spyOn(repo.team.tasks, 'list')
    const lead = leadTeamTools({ engine, store: { team: repo.team }, rooms, leadId: 'bob' })
    const result = await run(lead, 'lead_team_read', { team_id: 'project' })
    expect(result).toEqual({ team: engine.team('project') })
    expect(result).not.toHaveProperty('tasks')
    expect(result).not.toHaveProperty('messages')
    expect(tasks).not.toHaveBeenCalled()
  })

  it('syncs add, remove, spawn and allowed group creation after local engine updates', async () => {
    const { engine, roomStore, rooms } = harness()
    engine.addSuperagent(pm('owner'))
    engine.addSuperagent(pm('member'))
    engine.addTeam({ id: 'project', name: 'Project', kind: 'group', memberIds: ['owner'], leadId: 'owner', createdAt: '' })
    const ensureSession = vi.fn(async () => {})
    const tools = superagentTools({ engine, rooms, superagent: engine.superagent('owner')!, allowGroupCreation: true,
      ensureSuperagentSession: ensureSession })

    await run(tools, 'superagent_team_add_member', { team_id: 'project', member_id: 'member' })
    await run(tools, 'superagent_team_add_member', { team_id: 'project', member_id: 'member' })
    expect(engine.team('project')!.memberIds.filter(id => id === 'member')).toEqual(['member'])
    expect(roomStore.rooms.get(engine.team('project')!.roomId!)!.members.map(member => member.sessionId)
      .filter(sessionId => sessionId === 'superagent-member')).toEqual(['superagent-member'])
    await run(tools, 'superagent_team_remove_member', { team_id: 'project', member_id: 'member' })
    expect(roomStore.rooms.get(engine.team('project')!.roomId!)!.members.map(member => member.sessionId))
      .not.toContain('superagent-member')

    await run(tools, 'superagent_team_spawn_subagent', { team_id: 'project', id: 'spawned', name: 'Spawned' })
    expect(ensureSession).toHaveBeenCalledTimes(1)
    expect(roomStore.rooms.get(engine.team('project')!.roomId!)!.members.map(member => member.sessionId))
      .toContain('superagent-spawned')
    expect(roomStore.workbench.roomMembers.mock.invocationCallOrder.at(-1)!).toBeGreaterThan(ensureSession.mock.invocationCallOrder[0]!)

    await run(tools, 'superagent_team_create_group', { id: 'bots', name: 'Bots', member_ids: ['member'], include_humans: false })
    const created = engine.team('bots')!
    expect(created.roomId).toBeDefined()
    expect(roomStore.rooms.get(created.roomId!)!.members.map(member => member.sessionId)).toEqual(['superagent-owner', 'superagent-member'])
    expect(engine.team('project')!.roomId).toBeDefined()
  })
})
