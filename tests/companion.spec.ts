import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { clashesWithCompanion, companionPrompt, companionSessionId, ensureCompanionSession, pmOfCompanionSession } from '../src/app/companion.ts'
import { ONEAGENTS_LAYER_A_TOOLS, ONEAGENTS_LAYER_B_TOOLS } from '../src/app/sessions.ts'
import { Sessions, type SessionsHost } from '../src/app/sessions.ts'
import { builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { Store } from '../src/app/store.ts'
import { superagentList } from '../src/app/views/teams.ts'
import { ALL_HANDS_ID, Engine, MemoryRepositories, UserError, chiefSessionCapabilities, type Assessor, type Executor, type OutboundMessage, type Policy, type Ticket } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })
const temporaryDirectories: string[] = []
afterEach(() => { for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

it('names a companion session from its specialist and does not treat a specialist session as one', () => {
  expect(companionSessionId('pm')).toBe('superagent-companion-pm')
  expect(pmOfCompanionSession('superagent-companion-pm')).toBe('pm')
  expect(pmOfCompanionSession('superagent-pm')).toBeUndefined()
  expect(pmOfCompanionSession('superagent-companion-')).toBeUndefined()
  expect(pmOfCompanionSession('worker-ticket')).toBeUndefined()
  expect(clashesWithCompanion('companion-pm')).toBe(true)
  expect(clashesWithCompanion('pm')).toBe(false)
})

it('opens the companion session without adding it to the superagent table or all-hands', async () => {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor, executor,
    outbox: { send: message => { outbox.push(message) }, status: () => undefined, withdraw: () => {} },
    superagent: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() } })
  engine.ensureHuman()
  const pm = engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', companionRoleId: 'norms', createdAt: '' })
  const opened: unknown[][] = []
  const id = await ensureCompanionSession(pm, { ensure: async (...args) => { opened.push(args); return {} } }, '/state')
  expect(id).toBe('superagent-companion-pm')
  expect(opened).toEqual([['superagent-companion-pm', join('/state', '.1agents', 'roles', 'pm'), 'PM companion', 'companion']])
  expect(engine.superagents().map(superagent => superagent.id)).not.toContain('superagent-companion-pm')
  expect(engine.team(ALL_HANDS_ID)?.memberIds).toContain('pm')
  expect(engine.team(ALL_HANDS_ID)?.memberIds).not.toContain('superagent-companion-pm')
  expect(() => engine.addSuperagent({ id: 'companion-other', name: 'Other', role: 'specialist', createdAt: '' })).toThrow(UserError)
  expect(engine.superagents().map(item => item.id)).not.toContain('companion-other')
  expect(await ensureCompanionSession({ ...pm, companionRoleId: undefined }, { ensure: async () => { throw new Error('no session') } }, '/state')).toBeUndefined()
})

it('keeps the companion prompt quiet, read-only, and off the working session', () => {
  const text = companionPrompt({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
  expect(text).toContain('PM (pm)')
  expect(text).toContain('not in all-hands')
  expect(text).toContain('Do not steer')
  expect(text).toContain('queued')
  expect(text).toContain('Do not run commands or edit the project')
})

describe('companion session guard', () => {
  it('refuses writes and a shell, and does not grant danger-full-access', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'companion-guard-'))
    temporaryDirectories.push(stateDir)
    const presets: { id: string; preset: string }[] = []
    const guards = new Map<string, (execution: { name: string }) => string | undefined>()
    const allows = new Map<string, string[]>()
    const agents = new Map<string, { id: string; status: string; ctx: Context; session: { id: string; snapshotEvents: () => [] } }>()
    const known = ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'skill', 'bash', 'write', 'edit', 'pwsh']
    const sections = new Map<string, (context: object) => string>()
    const ctx = new Context()
    const workingDirectory = workingDirectoryFake()
    const controller = {
      create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) => {
        if (agents.has(sessionId)) return
        // A Session starts in the workspace it was created for, as DSH does.
        workingDirectory.current.set(sessionId, workspaceId)
        const preset = {}
        const agentCtx = new Context()
        agentCtx.reflect.provide('tools', {
          get: (name: string, scope?: object) => scope === preset && known.includes(name) ? { name } : undefined,
          restrict: (rule: { allow: string[] }) => { allows.set(sessionId, rule.allow); return () => {} },
          guard: (check: (execution: { name: string }) => string | undefined) => { guards.set(sessionId, check); return () => {} },
          register: () => () => {},
        })
        agentCtx.reflect.provide('systemPrompt', { section: (spec: { name: string; text: (context: object) => string }) => {
          sections.set(spec.name, spec.text)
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
    const pm = { id: 'pm', name: 'PM', role: 'specialist' as const, companionRoleId: 'norms', createdAt: '' }
    let config = defaultPrompts()
    const host = {
      context: ctx,
      workingDirectory,
      stateDir,
      chief: { layer: 'chief', level: 0, sessionCapabilities: chiefSessionCapabilities(stateDir) },
      store: { tickets: { get: () => undefined, list: () => [] }, settings: () => ({ eval: { model: null }, executor: { model: null } }),
        team: { superagents: { get: (id: string) => id === 'pm' ? pm : undefined, list: () => [pm] },
          teams: { list: () => [] }, tasks: { list: () => [] } },
        get: () => undefined, set: () => {}, keys: () => [] },
      prompts: { current: () => ({ revision: 1, config }), version: () => { throw new Error('unused') }, compose: () => '', skills: () => [] },
      effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      masterId: 'master', lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: () => [],
    } as unknown as SessionsHost
    const sessions = new Sessions(host)
    await sessions.ensure('superagent-companion-pm', join(stateDir, '.1agents', 'roles', 'pm'), 'PM companion', 'companion')
    const section = sections.get('dsh-superagent-companion')!
    expect(section({})).toBe(companionPrompt(pm))
    // The section is read at each model request: a saved `runtime/companion` override reaches the next turn.
    config = { ...defaultPrompts(), overrides: { 'runtime/companion': { text: '{who} advises without editing.' } } }
    expect(section({})).toBe('PM (pm) advises without editing.')
    expect(presets).toEqual([])
    expect(allows.get('superagent-companion-pm')).toEqual(['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'skill'])
    const guard = guards.get('superagent-companion-pm')!
    for (const name of ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'skill']) expect(guard({ name }), name).toBeUndefined()
    for (const name of ['bash', 'pwsh', 'write', 'edit', 'task_dispatch', 'exemplar_capture']) expect(guard({ name }), name).toMatch(/read-only/)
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
    // The org/group tools plus 1ACP's frozen Layer A + Layer B coordinator tools, which `oneagents-acp` registers on the
    // very same Session; the retired delegation/coach proxies are gone.
    const orchestration = ['superagent_team_report', 'superagent_team_message', 'superagent_team_read',
      'superagent_team_add_member', 'superagent_team_remove_member', 'superagent_team_spawn_subagent', 'superagent_team_propose',
      'superagent_team_dispatch', ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]
    const known = [...orchestration, 'read', 'grep', 'glob', 'bash', 'write', 'edit', 'web_search', 'web_fetch']
    let registrations = 0
    const ctx = new Context()
    const workingDirectory = workingDirectoryFake()
    const controller = {
      create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) => {
        if (agents.has(sessionId)) return
        // A Session starts in the workspace it was created for, as DSH does.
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
      store: { tickets: { get: (id: string) => id === 't1' ? { id, title: 'Build', mandate: { strength: 'explicit' } } : undefined, list: () => [] },
        settings: () => ({ eval: { model: null }, executor: { model: null } }),
        team: { superagents: { get: (id: string) => id === 'pm' ? pm : undefined, list: () => [pm] },
          teams: { list: () => [] }, tasks: { list: () => [] } },
        get: () => undefined, set: () => {}, keys: () => [] },
      prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => { throw new Error('unused') },
        compose: (_config: unknown, role: string) => role === 'superagent' ? builtInParts()['runtime/superagent'].text : '', skills: () => [['github', 'Skill body']] },
      effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
      health: { get: () => undefined, set: () => {}, release: () => {} },
      masterId: 'master', lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: () => [],
    } as unknown as SessionsHost
    const sessions = new Sessions(host)
    await sessions.ensure('superagent-pm', join(stateDir, '.1agents', 'roles', 'pm'), 'PM', 'superagent')
    expect(presets).toEqual([])
    // Scoped orchestration tools stay visible, and so do the inherited 1ACP Layer A + Layer B coordinator tools, which
    // `oneagents-acp` registers on the same `ctx.tools`; nothing outside that list survives.
    expect(allows.get('superagent-pm')).toEqual([...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS])
    const guard = guards.get('superagent-pm')!
    for (const name of ['read', 'grep', 'glob', 'bash', 'write', 'edit', 'web_search', 'web_fetch']) expect(guard({ name }), name).toMatch(/task_dispatch/)
    for (const name of orchestration) expect(guard({ name }), name).toBeUndefined()
    expect(identity).toContain('Skills in your scope (assign to delegated workers as needed): review')
    expect(identity).toContain('GitHub repository you watch: acme/widgets')
    expect(identity).toContain('Your Feishu bot CLI: lark-cli --bot')
    expect(identity).toContain('Project directory you are responsible for: /srv/pm-project')
    expect(identity).toContain('Default ACP execution target/role: builder')
    const warning = 'calling any local tool aborts the turn.'
    // prompts/superagent.md carries the warning once; personaOf no longer repeats it as a local paragraph.
    expect(identity.split(warning)).toHaveLength(2)
    expect(identity).not.toContain('You are a pure-orchestration project manager. You have no local file, shell, or research tools.')
    expect(identity).not.toContain('read with the skill tool')
    // A pure orchestrator has no skill tool to load skills with, so no skill scope is created or bound for it.
    expect(registrations).toBe(0)
    // Only the orchestrator Session takes the elevated preset; a specialist keeps the preset's own.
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

  it('projects companion sessions and delegated workers, preferring the delegation session id', () => {
    const at = '2026-09-23T00:00:00.000Z'
    store.team.superagents.save({ id: 'pm', name: 'PM', role: 'specialist', companionRoleId: 'norms', acpRoleId: 'builder', createdAt: at })
    store.team.superagents.save({ id: 'other', name: 'Other', role: 'specialist', createdAt: at })
    const local = ticket('local', 'pm', at, {})
    const remote = ticket('remote', 'pm', '2026-09-23T01:00:00.000Z', { executor: 'a2a', delegation: { job_id: 'job-9', session_id: 'session://node/dsh/abc', updated_at: at } })
    const foreign = ticket('foreign', 'other', at, {})
    for (const item of [local, remote, foreign]) store.tickets.save(item)
    store.set(KV.ui.archivedWorkers, ['local'])
    const row = superagentList(store).superagents.find(item => item.id === 'pm')!
    expect(row.companionSessionId).toBe('superagent-companion-pm')
    expect(row.acpRoleId).toBe('builder')
    expect(row.workers?.map(worker => [worker.ticketId, worker.sessionId, worker.archived, worker.executor])).toEqual([
      ['remote', 'abc', false, 'a2a'],
      ['local', 'worker-local', true, 'dsh'],
    ])
    expect(superagentList(store).superagents.find(item => item.id === 'other')?.workers?.map(worker => worker.ticketId)).toEqual(['foreign'])
    expect(superagentList(store).superagents.find(item => item.id === 'other')?.companionSessionId).toBeUndefined()
  })
})

function ticket(id: string, delegator: string, at: string, assignment: Partial<Ticket['assignments'][number]>): Ticket {
  return { id, title: id, decisionId: '', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'team', team: 'g', task: 'task', lead: { source: 'team', id: 'lead' }, delegator },
      actor: { source: 'team', id: 'lead' }, scope: id },
    origin: { triggerId: '', triggerIds: [] }, inputs: [],
    assignments: [{ id: `${id}-a`, state: 'running', createdAt: at, ...assignment }] }
}
