import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, UserError, sessionWorkingDirectory, superagentLayerOf, superagentRoleDirectory,
  superagentSessionCapabilities, type Policy, type SessionCapabilities, type Superagent } from '../src/core/index.ts'
import { commitPromotion, type PromoteNewSuperagent, type PromoteRequest } from '../src/app/promote.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { leadTeamTools, superagentTools } from '../src/app/tools/superagent.ts'
import type { Tool } from '../src/app/tools/tool.ts'

const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

function harness() {
  const repo = new MemoryRepositories()
  const engine = new Engine({ repo, stateDir: '/state', scope: { scope: () => ({ listened: true, observed: false }) }, policy,
    assessor: { request: vi.fn(), release: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
  return { repo, engine }
}

const errorCode = (run: () => unknown): string => {
  try { run() } catch (error) {
    expect(error).toBeInstanceOf(UserError)
    return (error as UserError).code
  }
  throw new Error('expected a refusal')
}

describe('stage 1 explicit role model', () => {
  it('models Alice as the builtin level-0 PM business root and repairs historical level-1 rows', () => {
    const { engine, repo } = harness()
    repo.team.superagents.save({ id: 'alice', name: 'Alice', role: 'specialist', layer: 'pm', level: 1,
      directory: '/old/project', sessionCapabilities: { pm: true, resident: true, homeCwd: '/old/project' }, createdAt: '' })
    const alice = engine.ensureAlice('/state')
    expect(alice).toMatchObject({ id: 'alice', layer: 'pm', level: 0, builtin: true,
      sessionCapabilities: { pm: true, resident: true, homeCwd: '/state' } })
    expect(alice.directory).toBeUndefined()
    expect(sessionWorkingDirectory(alice, '/state')).toBe('/state/.1agents/roles/alice')
    const updated = engine.updateSuperagent('alice', { name: 'Alice Root', layer: 'specialist', level: 3,
      directory: '/other', sessionCapabilities: { pm: false, resident: true, homeCwd: '/other' } })
    expect(updated).toMatchObject({ name: 'Alice Root', layer: 'pm', level: 0, builtin: true,
      sessionCapabilities: { pm: true, resident: true, homeCwd: '/state' } })
    expect(updated.directory).toBeUndefined()
    expect(engine.superagents().some(superagent => superagent.id === 'chief')).toBe(false)
  })

  it('refuses path-segment escapes in roster ids and fails closed in role-directory helpers', () => {
    const { engine } = harness()
    for (const id of ['.', '..', '../../outside', 'a/b', 'a\\b', 'bad\0id', '   ']) {
      expect(errorCode(() => engine.addSuperagent({ id, name: 'Escape', role: 'specialist', createdAt: '' })))
        .toBe('invalidSuperagentId')
    }
    expect(engine.superagents()).toEqual([])
    expect(engine.addSuperagent({ id: ' dev ', name: 'Dev', role: 'specialist', createdAt: '' }).id).toBe('dev')
    const escaping: Superagent = { id: '../../outside', name: 'Escape', role: 'specialist', createdAt: '' }
    expect(errorCode(() => sessionWorkingDirectory(escaping, '/state'))).toBe('invalidSuperagentId')
    expect(errorCode(() => superagentRoleDirectory(escaping, '/state'))).toBe('invalidSuperagentId')
  })

  it('reads historical entries as level-1 PMs and derives compatibility capabilities without writing them', () => {
    const legacy: Superagent = { id: 'pm', name: 'PM', role: 'specialist', capabilities: ['plan'], createdAt: '' }
    expect(superagentLayerOf(legacy)).toBe('pm')
    expect(superagentSessionCapabilities(legacy, '/state')).toEqual({ pm: true, resident: true, homeCwd: '/state',
      roleKind: 'pm', roleId: 'pm' })
    expect(legacy.sessionCapabilities).toBeUndefined()
    expect(superagentSessionCapabilities({ ...legacy, directory: '/srv/project' }, '/state')).toEqual({
      pm: true, resident: true, homeCwd: '/srv/project', roleKind: 'pm', roleId: 'pm' })
    expect(superagentSessionCapabilities({ ...legacy, layer: 'specialist' }, '/state')).toEqual({ pm: false, resident: true,
      homeCwd: '/state', roleKind: 'specialist', roleId: 'pm' })
    expect(superagentSessionCapabilities({ ...legacy, directory: 'relative/project' }, '/state')).toEqual({ pm: true, resident: true,
      homeCwd: '/state', roleKind: 'pm', roleId: 'pm' })
  })

  it('uses the shared project role directory for PMs and specialists, with the legacy fallback when unbound', () => {
    const base: Superagent = { id: 'worker', name: 'Worker', role: 'specialist', createdAt: '' }
    expect(sessionWorkingDirectory({ ...base, directory: '/srv/project' }, '/state')).toBe('/srv/project/.1agents/roles/worker')
    expect(sessionWorkingDirectory({ ...base, layer: 'specialist', sessionCapabilities: { pm: false, resident: false,
      homeCwd: '/srv/other' } }, '/state')).toBe('/srv/other/.1agents/roles/worker')
    expect(sessionWorkingDirectory({ ...base, directory: '/srv/project', sessionCapabilities: { pm: true, resident: true,
      homeCwd: '/srv/stamped' } }, '/state')).toBe('/srv/stamped/.1agents/roles/worker')
    expect(sessionWorkingDirectory(base, '/state')).toBe('/state/.1agents/roles/worker')
    expect(sessionWorkingDirectory({ ...base, directory: 'relative/project' }, '/state')).toBe('/state/.1agents/roles/worker')
    expect(superagentRoleDirectory(base, '/state')).toBe('/state/.agents/role/worker')
  })

  it('persists layer/level defaults on add while preserving the free-form capabilities field', () => {
    const { engine } = harness()
    const added = engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', capabilities: ['plan'], createdAt: '' })
    expect(added).toMatchObject({ layer: 'pm', level: 1, capabilities: ['plan'] })
    expect(added.sessionCapabilities).toBeUndefined()
    expect(engine.superagent('pm')).toMatchObject({ layer: 'pm', level: 1, capabilities: ['plan'] })
  })

  it('never adds organization layer fields to the human roster identity', () => {
    const { engine } = harness()
    const human = engine.addSuperagent({ id: 'me', name: 'You', role: 'human', layer: 'pm', level: 9,
      sessionCapabilities: { pm: true, resident: true, homeCwd: '/srv/project' }, createdAt: '' })
    expect(human).not.toHaveProperty('layer')
    expect(human).not.toHaveProperty('level')
    expect(human).not.toHaveProperty('sessionCapabilities')
    const updated = engine.updateSuperagent('me', { name: 'Person', layer: 'specialist', level: 0,
      sessionCapabilities: { pm: false, resident: true, homeCwd: '/srv/project' } })
    expect(updated.name).toBe('Person')
    expect(updated).not.toHaveProperty('layer')
    expect(updated).not.toHaveProperty('level')
    expect(updated).not.toHaveProperty('sessionCapabilities')
  })

  it('cleans organization fields from a legacy human row during ensureHuman', () => {
    const { repo, engine } = harness()
    repo.team.superagents.save({ id: 'me', name: 'You', role: 'human', layer: 'pm', level: 1,
      sessionCapabilities: { pm: true, resident: true, homeCwd: '/state' }, createdAt: '' })
    const human = engine.ensureHuman()
    expect(human).not.toHaveProperty('layer')
    expect(human).not.toHaveProperty('level')
    expect(human).not.toHaveProperty('sessionCapabilities')
    expect(repo.team.superagents.get('me')).not.toHaveProperty('layer')
    expect(repo.team.superagents.get('me')).not.toHaveProperty('level')
    expect(repo.team.superagents.get('me')).not.toHaveProperty('sessionCapabilities')
  })

  it('enforces positive safe-integer levels in core add and update writes', () => {
    const { engine } = harness()
    const invalid = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]
    for (const [index, level] of invalid.entries()) {
      expect(errorCode(() => engine.addSuperagent({ id: `bad-level-${index}`, name: 'Bad', role: 'specialist', level, createdAt: '' })))
        .toBe('invalidSuperagentLevel')
    }
    engine.addSuperagent({ id: 'dev', name: 'Dev', role: 'specialist', level: 1, createdAt: '' })
    for (const level of invalid) {
      expect(errorCode(() => engine.updateSuperagent('dev', { level }))).toBe('invalidSuperagentLevel')
      expect(engine.superagent('dev')?.level).toBe(1)
    }
    expect(engine.updateSuperagent('dev', { level: Number.MAX_SAFE_INTEGER }).level).toBe(Number.MAX_SAFE_INTEGER)
  })

  it('accepts a non-PM declaration and rejects invalid types, relative homes and pm/layer mismatches', () => {
    const { engine } = harness()
    const capabilities: SessionCapabilities = { pm: false, resident: false, homeCwd: '/srv/project' }
    expect(engine.addSuperagent({ id: 'dev', name: 'Dev', role: 'specialist', layer: 'specialist', level: 2,
      sessionCapabilities: capabilities, createdAt: '' })).toMatchObject({ layer: 'specialist', level: 2, sessionCapabilities: capabilities })
    const invalid = [
      { pm: true, resident: true, homeCwd: '/srv/project' },
      { pm: false, resident: true, homeCwd: 'relative/project' },
      { pm: 'false', resident: true, homeCwd: '/srv/project' },
      { pm: false, resident: 1, homeCwd: '/srv/project' },
      { pm: false, resident: true, homeCwd: 42 },
    ]
    for (const [index, value] of invalid.entries()) {
      expect(errorCode(() => engine.addSuperagent({ id: `bad-${index}`, name: 'Bad', role: 'specialist', layer: 'specialist',
        sessionCapabilities: value as unknown as SessionCapabilities, createdAt: '' }))).toBe('invalidSessionCapabilities')
    }
    expect(errorCode(() => engine.addSuperagent({ id: 'drift', name: 'Drift', role: 'specialist', layer: 'specialist',
      directory: '/srv/project', sessionCapabilities: { ...capabilities, homeCwd: '/srv/other' }, createdAt: '' })))
      .toBe('invalidSessionCapabilities')
    expect(engine.addSuperagent({ id: 'same-root', name: 'Same root', role: 'specialist', layer: 'specialist',
      directory: ' /srv/project ', sessionCapabilities: capabilities, createdAt: '' }).sessionCapabilities).toEqual(capabilities)
  })

  it('updates layer/level and freezes explicit capability edits while auto-syncing derived capabilities on layer/directory changes', () => {
    const { engine } = harness()
    engine.addSuperagent({ id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' })
    const capabilities: SessionCapabilities = { pm: false, resident: true, homeCwd: '/srv/project' }
    expect(engine.updateSuperagent('dev', { layer: 'specialist', level: 3, sessionCapabilities: capabilities }))
      .toMatchObject({ layer: 'specialist', level: 3, sessionCapabilities: capabilities })
    expect(engine.updateSuperagent('dev', { sessionCapabilities: { ...capabilities } }).sessionCapabilities).toEqual(capabilities)
    expect(errorCode(() => engine.updateSuperagent('dev', { sessionCapabilities: { ...capabilities, resident: false } })))
      .toBe('sessionCapabilitiesFrozen')
    expect(errorCode(() => engine.updateSuperagent('dev', { sessionCapabilities: null }))).toBe('sessionCapabilitiesFrozen')
    expect(engine.updateSuperagent('dev', { layer: 'pm' })).toMatchObject({
      layer: 'pm',
      sessionCapabilities: { pm: true, resident: true, homeCwd: '/srv/project' },
    })
    expect(engine.updateSuperagent('dev', { directory: '/srv/other' })).toMatchObject({
      directory: '/srv/other',
      sessionCapabilities: { pm: true, resident: true, homeCwd: '/srv/other' },
    })
    expect(errorCode(() => engine.updateSuperagent('dev', { directory: 'relative/other' }))).toBe('invalidSessionCapabilities')
    expect(engine.updateSuperagent('dev', { directory: ' /srv/project ' })).toMatchObject({
      directory: ' /srv/project ',
      sessionCapabilities: { pm: true, resident: true, homeCwd: '/srv/project' },
    })
  })

  it('passes role fields through dynamic spawn specifications', () => {
    const { engine } = harness()
    engine.addSuperagent({ id: 'owner', name: 'Owner', role: 'specialist', createdAt: '' })
    engine.addTeam({ id: 'group', name: 'Group', kind: 'group', memberIds: ['owner'], leadId: 'owner', createdAt: '' })
    const capabilities: SessionCapabilities = { pm: false, resident: true, homeCwd: '/srv/project' }
    const spawned = engine.spawnTeamSubagent('group', 'owner', { id: 'sub', name: 'Sub', layer: 'specialist', level: 2,
      sessionCapabilities: capabilities })
    expect(spawned.superagent).toMatchObject({ layer: 'specialist', level: 2, sessionCapabilities: capabilities })
  })

  it('forwards new-superagent role fields through promotion commit', () => {
    const { engine } = harness()
    const capabilities: SessionCapabilities = { pm: false, resident: false, homeCwd: '/srv/project' }
    const created: PromoteNewSuperagent = { id: 'promoted', name: 'Promoted', layer: 'specialist', level: 4,
      sessionCapabilities: capabilities }
    const request: PromoteRequest = { sourceSessionId: 'session-source', newSuperagent: created }
    const saved = commitPromotion({ engine }, request, created, 'session-target', '/srv/project')
    expect(saved).toMatchObject({ id: 'promoted', layer: 'specialist', level: 4, sessionCapabilities: capabilities,
      sessionId: 'session-target', directory: '/srv/project' })
  })
})

type Handler = (req: unknown, res: unknown) => Promise<void>
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => {
    handler = route.handler
    return () => {}
  } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
      async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

describe('stage 1 role fields at API and tool boundaries', () => {
  it('accepts, validates, persists and lists create/update/promote role fields over HTTP', async () => {
    const { repo, engine } = harness()
    const store = { team: repo.team, tickets: repo.tickets, get: () => undefined }
    const promotions: PromoteRequest[] = []
    const call = serve({ store: store as never, engine: engine as never, ensureSuperagentSession: async () => {},
      promote: async (request: PromoteRequest) => {
        promotions.push(request)
        return { id: request.newSuperagent?.id ?? request.targetSuperagentId ?? '', sessionId: 'session-target',
          sourceSessionId: request.sourceSessionId, mode: 'inherit' as const, archived: true }
      } })
    const capabilities: SessionCapabilities = { pm: false, resident: true, homeCwd: '/srv/project' }
    expect(await call('POST', 'superagents', { id: 'dev', name: 'Dev', layer: 'specialist', level: 2, sessionCapabilities: capabilities }))
      .toMatchObject({ status: 200, body: { id: 'dev' } })
    expect(engine.superagent('dev')).toMatchObject({ layer: 'specialist', level: 2, sessionCapabilities: capabilities })
    expect(await call('POST', 'superagents', { id: 'dev2', name: 'Dev 2' })).toMatchObject({ status: 200 })
    expect(await call('POST', 'superagents/dev2', { layer: 'specialist', level: 2, sessionCapabilities: capabilities }))
      .toMatchObject({ status: 200 })
    expect(engine.superagent('dev2')).toMatchObject({ layer: 'specialist', level: 2, sessionCapabilities: capabilities })
    expect(await call('POST', 'superagents/dev', { level: 3 })).toMatchObject({ status: 200 })
    expect(engine.superagent('dev')?.level).toBe(3)
    expect(await call('POST', 'superagents/dev', { sessionCapabilities: { ...capabilities, homeCwd: '/srv/other' } }))
      .toMatchObject({ status: 400, body: { code: 'sessionCapabilitiesFrozen' } })
    expect(await call('POST', 'superagents', { id: 'bad', name: 'Bad', layer: 'specialist',
      sessionCapabilities: { ...capabilities, homeCwd: 'relative' } })).toMatchObject({ status: 400 })
    expect(await call('POST', 'superagents', { id: 'bad-pm', name: 'Bad PM', sessionCapabilities: { ...capabilities, pm: false } }))
      .toMatchObject({ status: 400, body: { code: 'invalidSessionCapabilities' } })
    const roster = await call('GET', 'superagents')
    expect(roster.body).toMatchObject({ superagents: expect.arrayContaining([
      expect.objectContaining({ id: 'dev', layer: 'specialist', level: 3,
        sessionCapabilities: { ...capabilities, roleKind: 'specialist', roleId: 'dev' } }),
      expect.objectContaining({ id: 'dev2', layer: 'specialist', level: 2, sessionCapabilities: capabilities }),
    ]) })
    expect(await call('POST', 'superagents/promote', { sourceSessionId: 'session-source', id: 'promoted', name: 'Promoted',
      layer: 'specialist', level: 4, sessionCapabilities: capabilities })).toMatchObject({ status: 200 })
    expect(promotions[0]?.newSuperagent).toMatchObject({ layer: 'specialist', level: 4, sessionCapabilities: capabilities })
  })

  it('maps snake_case tool inputs to the same role fields for lead create/update and spawn', async () => {
    const { repo, engine } = harness()
    const lead = leadTeamTools({ engine, store: { team: repo.team }, leadId: 'bob',
      rooms: { ensure: async team => team, postPerson: async () => { throw new Error('unused') } } })
    const run = async (tools: Tool[], name: string, args: unknown): Promise<{ superagent: Superagent }> => {
      const found = tools.find(item => item.name === name)!
      return await found.execute(found.schema.parse(args), new AbortController().signal) as { superagent: Superagent }
    }
    const capabilities: SessionCapabilities = { pm: false, resident: true, homeCwd: '/srv/project' }
    const created = await run(lead, 'lead_team_create_superagent', { name: 'Dev', layer: 'specialist', level: 2,
      session_capabilities: capabilities })
    const devId = created.superagent.id
    expect(devId).toBeTruthy()
    expect(created.superagent).toMatchObject({ layer: 'specialist', level: 2,
      sessionCapabilities: { ...capabilities, roleKind: 'specialist', roleId: devId } })
    const updated = await run(lead, 'lead_team_update_superagent', { id: devId, level: 3,
      session_capabilities: { ...capabilities, roleKind: 'specialist', roleId: devId } })
    expect(updated.superagent.level).toBe(3)
    engine.addSuperagent({ id: 'owner', name: 'Owner', role: 'specialist', createdAt: '' })
    engine.addTeam({ id: 'group', name: 'Group', kind: 'group', memberIds: ['owner'], leadId: 'owner', createdAt: '' })
    const specialist = superagentTools({ engine, rooms: { sync: async team => team, removeMember: async () => { throw new Error('unused') } }, superagent: engine.superagent('owner')! })
    const spawned = await run(specialist, 'superagent_team_spawn_subagent', { team_id: 'group', id: 'sub', name: 'Sub',
      layer: 'specialist', level: 4, session_capabilities: { ...capabilities, resident: false } })
    expect(spawned.superagent).toMatchObject({ layer: 'specialist', level: 4,
      sessionCapabilities: { ...capabilities, resident: false } })
    const nonPm = superagentTools({ engine, rooms: { sync: async team => team, removeMember: async () => { throw new Error('unused') } }, superagent: engine.superagent(devId)! })
    expect(nonPm.map(item => item.name).sort()).toEqual([])
  })
})
