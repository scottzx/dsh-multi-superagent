import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { COMPANION_DEFAULT_TRIGGERS, clashesWithCompanion, companionPrompt, isLegacyCompanionSession } from '../src/app/companion.ts'
import { ONEAGENTS_LAYER_A_TOOLS, ONEAGENTS_LAYER_B_TOOLS, Sessions, type SessionsHost } from '../src/app/sessions.ts'
import { builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { superagentList } from '../src/app/views/teams.ts'
import { ALL_HANDS_ID, Engine, MemoryRepositories, UserError, type Assessor, type Executor, type OutboundMessage, type Policy, type Superagent, type Ticket } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })
const temporaryDirectories: string[] = []
afterEach(() => { for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

it('recognizes legacy superagent-companion-* logs and rejects companion-* roster ids', () => {
  expect(isLegacyCompanionSession('superagent-companion-pm')).toBe(true)
  expect(isLegacyCompanionSession('superagent-pm')).toBe(false)
  expect(isLegacyCompanionSession('superagent-companion-')).toBe(false)
  expect(isLegacyCompanionSession('session-1234')).toBe(false)
  expect(isLegacyCompanionSession('worker-ticket')).toBe(false)
  expect(clashesWithCompanion('companion-pm')).toBe(true)
  expect(clashesWithCompanion('pm')).toBe(false)
})

it('provides three toggleable default trigger presets for companion residents and keeps companions out of all-hands by default', () => {
  expect(COMPANION_DEFAULT_TRIGGERS.map(rule => [rule.action, rule.event, rule.scope, rule.enabled])).toEqual([
    ['assist_dispatch', 'task.dispatch_requested', 'parent', true],
    ['distill_skill', 'task.completed', 'parent', true],
    ['distill_rule', 'task.failed', 'parent', true],
  ])
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor, executor,
    outbox: { send: message => { outbox.push(message) }, status: () => undefined, withdraw: () => {} } })
  engine.ensureHuman()
  const pm = engine.addSuperagent({ id: 'session-pm-1', sessionId: 'session-pm-1', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '' })
  const companion = engine.addSuperagent({
    id: 'session-comp-1', sessionId: 'session-comp-1', name: 'PM Companion', role: 'specialist',
    layer: 'specialist', roleKind: 'companion', parentSessionId: pm.id, triggers: [...COMPANION_DEFAULT_TRIGGERS], createdAt: '',
  })
  expect(companion.joinAllHands).toBe(false)
  expect(engine.team(ALL_HANDS_ID)?.memberIds).toContain(pm.id)
  expect(engine.team(ALL_HANDS_ID)?.memberIds).not.toContain(companion.id)
  expect(() => engine.addSuperagent({ id: 'companion-other', name: 'Other', role: 'specialist', createdAt: '' })).toThrow(UserError)
  expect(engine.superagents().map(item => item.id)).not.toContain('companion-other')
})

it('keeps the companion prompt quiet, read-only, and off the working session', () => {
  const text = companionPrompt({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
  expect(text).toContain('PM (pm)')
  expect(text).toContain('not in all-hands')
  expect(text).toContain('Do not steer')
  expect(text).toContain('queued')
  expect(text).toContain('Do not run commands or edit the project')
})

describe('companion resident guard and legacy log isolation', () => {
  it('decorates a native roleKind:companion resident with read-only preset, refuses writes/shell/dispatch, and leaves legacy superagent-companion-* logs undecorated', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'companion-guard-'))
    temporaryDirectories.push(stateDir)
    const presets: { id: string; preset: string }[] = []
    const guards = new Map<string, (execution: { name: string; arguments?: unknown }) => string | undefined>()
    const allows = new Map<string, string[]>()
    const agents = new Map<string, { id: string; status: string; ctx: Context; session: { id: string; snapshotEvents: () => [] } }>()
    const known = ['tdai_memory_search', 'tdai_conversation_search', ...ONEAGENTS_LAYER_A_TOOLS,
      'read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'skill', 'telemetry_read',
      'task_get', 'task_list', 'exemplar_capture', 'bash', 'write', 'edit', 'pwsh', 'task_dispatch']
    const sections = new Map<string, (context: object) => string>()
    const ctx = new Context()
    const workingDirectory = workingDirectoryFake()
    const controller = {
      create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) => {
        if (agents.has(sessionId)) return
        workingDirectory.current.set(sessionId, workspaceId)
        const preset = {}
        const agentCtx = new Context()
        agentCtx.reflect.provide('tools', {
          get: (name: string, scope?: object) => scope === preset && known.includes(name) ? { name } : undefined,
          restrict: (rule: { allow: string[] }) => { allows.set(sessionId, rule.allow); return () => {} },
          guard: (check: (execution: { name: string; arguments?: unknown }) => string | undefined) => { guards.set(sessionId, check); return () => {} },
          register: () => () => {},
        })
        agentCtx.reflect.provide('systemPrompt', { section: (spec: { name: string; text: (context: object) => string }) => {
          sections.set(`${sessionId}:${spec.name}`, spec.text)
          return () => {}
        } })
        const session = { id: sessionId, snapshotEvents: () => [] as [] }
        const agent = { id: sessionId, status: 'idle', ctx: agentCtx, session }
        bindScopeParent(agent, preset)
        agents.set(sessionId, agent)
      }),
      resolveAgent: vi.fn(async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
      rename: vi.fn(async () => {}),
    }
    ctx.reflect.provide('sessionController', controller)
    ctx.reflect.provide('workspaceRegistry', { create: async (cwd: string) => ({ id: cwd }) })
    ctx.reflect.provide('permissionPresets', { set: (session: { id: string }, preset: string) => { presets.push({ id: session.id, preset }) } })
    const pm: Superagent = { id: 'session-pm', sessionId: 'session-pm', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '' }
    const comp: Superagent = {
      id: 'session-comp', sessionId: 'session-comp', name: 'PM Companion', role: 'specialist',
      layer: 'specialist', roleKind: 'companion', parentSessionId: 'session-pm', createdAt: '',
    }
    const roster = [pm, comp]
    let config = defaultPrompts()
    const host = {
      context: ctx,
      workingDirectory,
      stateDir,
      store: { tickets: { get: () => undefined, list: () => [] }, settings: () => ({ eval: { model: null }, executor: { model: null } }),
        team: { superagents: { get: (id: string) => roster.find(item => item.id === id), list: () => roster },
          teams: { list: () => [] }, tasks: { list: () => [] } },
        get: () => undefined, set: () => {}, keys: () => [] },
      prompts: { current: () => ({ revision: 1, config }), version: () => { throw new Error('unused') }, compose: () => '', skills: () => [] },
      effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      masterId: 'master', businessSessionId: () => 'session-pm', lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: () => [],
    } as unknown as SessionsHost
    const sessions = new Sessions(host)
    // A native companion specialist is decorated as a normal resident with the companion preset + norms prompt.
    await sessions.ensure('session-comp', join(stateDir, '.1agents', 'roles', 'session-comp'), 'PM Companion', 'superagent')
    const section = sections.get('session-comp:dsh-superagent-policy')!
    expect(section({})).toContain(companionPrompt(pm))
    config = { ...defaultPrompts(), overrides: { 'runtime/companion': { text: '{who} advises without editing.' } } }
    expect(section({})).toContain('PM (session-pm) advises without editing.')
    expect(presets).toEqual([])
    expect(new Set(allows.get('session-comp'))).toEqual(new Set([
      'tdai_memory_search', 'tdai_conversation_search', ...ONEAGENTS_LAYER_A_TOOLS,
      'read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch',
      'skill', 'telemetry_read', 'task_get', 'task_list', 'exemplar_capture',
    ]))
    const guard = guards.get('session-comp')!
    for (const name of ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'skill', 'telemetry_read', 'task_get', 'task_list', 'exemplar_capture']) {
      expect(guard({ name }), name).toBeUndefined()
    }
    for (const name of ['bash', 'pwsh', 'write', 'edit', 'task_dispatch']) {
      expect(guard({ name }), name).toMatch(/toolPolicy/)
    }
    // Opening a retired legacy `superagent-companion-*` log must never trigger resident decoration.
    await sessions.ensure('superagent-companion-pm', join(stateDir, '.1agents', 'roles', 'pm'), 'Legacy', 'superagent')
    expect(guards.has('superagent-companion-pm')).toBe(false)
    expect(allows.has('superagent-companion-pm')).toBe(false)

    await sessions.ensure(host.masterId, stateDir, 'Bob', 'orchestrator')
    expect(presets).toEqual([{ id: host.masterId, preset: 'danger-full-access' }])
    sessions.dispose()
  })

  it('keeps a resident superagent on orchestration tools and off danger-full-access', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'companion-pm-'))
    temporaryDirectories.push(stateDir)
    const presets: { id: string; preset: string }[] = []
    const guards = new Map<string, (execution: { name: string }) => string | undefined>()
    const allows = new Map<string, string[]>()
    const agents = new Map<string, { id: string; status: string; ctx: Context; session: { id: string; snapshotEvents: () => [] } }>()
    const orchestration = ['superagent_team_add_member', 'superagent_team_remove_member', 'superagent_team_spawn_subagent',
      'superagent_team_create_group', ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]
    const known = [...orchestration, 'read', 'grep', 'glob', 'bash', 'write', 'edit', 'web_search', 'web_fetch']
    let registrations = 0
    const ctx = new Context()
    const workingDirectory = workingDirectoryFake()
    const controller = {
      create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) => {
        if (agents.has(sessionId)) return
        workingDirectory.current.set(sessionId, workspaceId)
        const preset = {}
        const agentCtx = new Context()
        agentCtx.reflect.provide('tools', {
          get: (name: string, scope?: object) => scope === preset && known.includes(name) ? { name } : undefined,
          restrict: (rule: { allow: string[] }) => { allows.set(sessionId, rule.allow); return () => {} },
          guard: (check: (execution: { name: string }) => string | undefined) => { guards.set(sessionId, check); return () => {} },
          register: () => () => {},
        })
        agentCtx.reflect.provide('systemPrompt', { section: (spec: { text: (context: object) => string }) => { identity = spec.text({}); return () => {} } })
        agentCtx.reflect.provide('skills', { register: () => { registrations++; return () => {} } })
        const session = { id: sessionId, header: {}, snapshotEvents: () => [] as [] }
        const agent = { id: sessionId, status: 'idle', ctx: agentCtx, session }
        bindScopeParent(agent, preset)
        agents.set(sessionId, agent)
      }),
      resolveAgent: vi.fn(async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
      rename: vi.fn(async () => {}),
    }
    ctx.reflect.provide('sessionController', controller)
    ctx.reflect.provide('workspaceRegistry', { create: async (cwd: string) => ({ id: cwd }) })
    ctx.reflect.provide('permissionPresets', { set: (session: { id: string }, preset: string) => { presets.push({ id: session.id, preset }) } })
    let identity = ''
    const pm = { id: 'pm', name: 'PM', role: 'specialist' as const, skills: ['review'], repository: 'acme/widgets',
      feishuCli: 'lark-cli --bot', directory: '/srv/pm-project', acpRoleId: 'builder', createdAt: '' }
    const host = {
      context: ctx,
      workingDirectory,
      stateDir,
      store: { tickets: { get: (id: string) => id === 't1' ? { id, title: 'Build', mandate: { strength: 'explicit' } } : undefined, list: () => [] },
        settings: () => ({ eval: { model: null }, executor: { model: null } }),
        team: { superagents: { get: (id: string) => id === 'pm' ? pm : undefined, list: () => [pm] },
          teams: { list: () => [] }, tasks: { list: () => [] } },
        get: () => undefined, set: () => {}, keys: () => [] },
      prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => { throw new Error('unused') },
        compose: (_config: unknown, role: string) => role === 'superagent' ? builtInParts()['runtime/superagent'].text : '', skills: () => [['github', 'Skill body']] },
      effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      masterId: 'master', businessSessionId: () => 'superagent-pm', lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: () => [],
    } as unknown as SessionsHost
    const sessions = new Sessions(host)
    await sessions.ensure('superagent-pm', join(stateDir, '.1agents', 'roles', 'pm'), 'PM', 'superagent')
    expect(presets).toEqual([])
    expect(new Set(allows.get('superagent-pm'))).toEqual(new Set([...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS, 'web_fetch']))
    const guard = guards.get('superagent-pm')!
    for (const name of ['read', 'grep', 'glob', 'bash', 'write', 'edit', 'web_search']) expect(guard({ name }), name).toMatch(/capability-pack/)
    expect(guard({ name: 'web_fetch' }), 'web_fetch').toBeUndefined()
    for (const name of orchestration) expect(guard({ name }), name).toBeUndefined()
    expect(identity).toContain('Skills in your scope (assign to delegated workers as needed): review')
    expect(identity).toContain('GitHub repository you watch: acme/widgets')
    expect(identity).toContain('Your Feishu bot CLI: lark-cli --bot')
    expect(identity).toContain('Project directory you are responsible for: /srv/pm-project')
    expect(identity).toContain('Default ACP execution target/role: builder')
    const warning = 'calling any removed host tool aborts the turn.'
    expect(identity.split(warning)).toHaveLength(2)
    expect(identity).not.toContain('You are a pure-orchestration project manager. You have no local file, shell, or research tools.')
    expect(identity).not.toContain('read with the skill tool')
    expect(registrations).toBe(0)
    expect(presets).toEqual([])
    sessions.dispose()
  })
})

describe('sidebar projection', () => {
  let directory: string
  let store: Store
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-companion-'))
    store = new Store(join(directory, 'orchestrator.sqlite'))
  })
  afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

  it('does not synthesize companionSessionId, exposes new resident fields, and projects delegated workers', () => {
    const at = '2026-09-23T00:00:00.000Z'
    store.team.superagents.save({ id: 'pm', name: 'PM', role: 'specialist', companionRoleId: 'norms', acpRoleId: 'builder', createdAt: at })
    store.team.superagents.save({
      id: 'session-comp', sessionId: 'session-comp', name: 'Companion', role: 'specialist',
      layer: 'specialist', roleKind: 'companion', parentSessionId: 'pm', joinAllHands: false,
      triggers: [...COMPANION_DEFAULT_TRIGGERS], createdAt: at,
    })
    store.team.superagents.save({ id: 'other', name: 'Other', role: 'specialist', createdAt: at })
    const local = ticket('local', 'pm', at, {})
    const remote = ticket('remote', 'pm', '2026-09-23T01:00:00.000Z', { executor: 'a2a', delegation: { job_id: 'job-9', session_id: 'session://node/dsh/abc', updated_at: at } })
    const foreign = ticket('foreign', 'other', at, {})
    for (const item of [local, remote, foreign]) store.tickets.save(item)
    store.set(KV.ui.archivedWorkers, ['local'])
    const rows = superagentList(store).superagents
    const row = rows.find(item => item.id === 'pm')!
    expect(row.companionSessionId).toBeUndefined()
    expect(row.acpRoleId).toBe('builder')
    expect(row.resident).toBe(true)
    expect(row.workers?.map(worker => [worker.ticketId, worker.sessionId, worker.archived, worker.executor])).toEqual([
      ['remote', 'abc', false, 'a2a'],
      ['local', 'worker-local', true, 'dsh'],
    ])
    const compRow = rows.find(item => item.id === 'session-comp')!
    expect(compRow).toMatchObject({
      id: 'session-comp', sessionId: 'session-comp', resident: true, layer: 'specialist',
      roleKind: 'companion', parentSessionId: 'pm', joinAllHands: false,
    })
    expect(compRow.triggers).toHaveLength(3)
    expect(rows.find(item => item.id === 'other')?.workers?.map(worker => worker.ticketId)).toEqual(['foreign'])
    expect(rows.find(item => item.id === 'other')?.companionSessionId).toBeUndefined()
  })
})

function ticket(id: string, delegator: string, at: string, assignment: Partial<Ticket['assignments'][number]>): Ticket {
  return { id, title: id, decisionId: '', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'team', team: 'g', task: 'task', lead: { source: 'team', id: 'lead' }, delegator },
      actor: { source: 'team', id: 'lead' }, scope: id },
    origin: { triggerId: '', triggerIds: [] }, inputs: [],
    assignments: [{ id: `${id}-a`, state: 'running', createdAt: at, ...assignment }] }
}
