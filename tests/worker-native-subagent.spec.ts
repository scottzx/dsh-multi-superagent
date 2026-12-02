import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultPrompts } from '../src/app/prompts.ts'
import { ROUTER_PRESET, Sessions, SUPERAGENT_PRESET, WORKER_PRESET, type SessionsHost } from '../src/app/sessions.ts'
import type { Ticket } from '../src/core/index.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

type FakeEvent = { type: string; seq: number; time: number; data: Record<string, unknown> }
type FakeSession = {
  id: string
  header: Record<string, unknown> & { createdAt: number }
  events: FakeEvent[]
  snapshotEvents: () => FakeEvent[]
  append: (type: string, data: Record<string, unknown>) => FakeEvent
  requestHeader: () => undefined
}
type FakeAgent = {
  id: string
  status: string
  ctx: Context
  session: FakeSession
  inbox: { nextTurn: unknown[]; nextStep: unknown[]; remove: (id: string) => boolean }
  followup: ReturnType<typeof vi.fn>
  steer: ReturnType<typeof vi.fn>
  inject: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  whenIdle: () => Promise<void>
}
type CreateOptions = { sessionId: string; meta?: Record<string, unknown>; setup?: (ctx: Context, agent?: unknown) => Promise<void> }

const ticket = (id: string, basis: Ticket['mandate']['basis']): Ticket => ({
  id, title: `Ticket ${id}`, mandate: { strength: 'explicit', basis, actor: { source: 'user', id: 'u' }, scope: 's', policyVersion: 'v1' },
} as unknown as Ticket)

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/** A Sessions host whose ctx.agents.create really exists, so the native path is exercised rather than mocked away. */
function harness(tickets: Ticket[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'worker-native-subagent-'))
  roots.push(root)
  const work = (name: string) => join(root, name)
  const agents = new Map<string, FakeAgent>()
  const workingDirectory = workingDirectoryFake()
  const makeAgent = (id: string, meta: Record<string, unknown> = {}): FakeAgent => {
    const agentCtx = new Context()
    agentCtx.reflect.provide('tools', { register: () => () => {}, get: () => undefined, restrict: () => () => {}, guard: () => () => {} })
    agentCtx.reflect.provide('skills', { register: () => () => {} })
    agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
    const events: FakeEvent[] = []
    const session: FakeSession = {
      id,
      header: { id, version: 4, createdAt: 1_700_000_000_123.9, isSeeded: false, ...meta },
      events,
      snapshotEvents: () => events.slice(),
      append: (type, data) => { const event = { type, seq: events.length, time: Date.now(), data }; events.push(event); return event },
      requestHeader: () => undefined,
    }
    const agent: FakeAgent = {
      id, status: 'idle', ctx: agentCtx, session,
      inbox: { nextTurn: [], nextStep: [], remove: () => false },
      followup: vi.fn(), steer: vi.fn(), inject: vi.fn(), cancel: vi.fn(), whenIdle: async () => {},
    }
    bindScopeParent(agent as never, {} as never)
    agents.set(id, agent)
    return agent
  }
  const create = vi.fn(async (options: CreateOptions) => {
    const agent = makeAgent(options.sessionId, options.meta)
    if (options.setup) await options.setup(agent.ctx, agent)
    return { agent }
  })
  const resume = vi.fn(async (options: { resumeSessionId: string; setup?: CreateOptions['setup'] }) => {
    const agent = makeAgent(options.resumeSessionId, { origin: 'subagent', createdAt: 1_700_000_000_000 })
    if (options.setup) await options.setup(agent.ctx, agent)
    return { agent }
  })
  const controller = {
    create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId?: string }) => { makeAgent(sessionId, { cwd: workspaceId }) }),
    resolveAgent: vi.fn(async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    rename: vi.fn(async () => ({})),
  }
  const workspaceRegistry = { create: vi.fn(async (cwd: string) => ({ id: `ws-${cwd}`, path: cwd })) }
  const sessionPersistence = { flush: vi.fn(async () => {}) }
  const permissionPresets = { set: vi.fn((_session: unknown, _preset: string) => {}) }
  const agentPresets = { resolve: vi.fn(async (id?: string) => ({ id: id ?? 'default' })), mount: vi.fn(async () => {}) }
  const sessionTitle = { rename: vi.fn((_session: FakeSession, title: string) => ({ title, eventSeq: 1 })) }
  const ctx = new Context()
  for (const [name, service] of Object.entries({ agents: { get: (id: string) => agents.get(id) as never, create, resume }, sessionController: controller,
    sessionPersistence, workspaceRegistry, permissionPresets, agentPresets, sessionTitle })) ctx.reflect.provide(name, service)
  vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  const host = {
    context: ctx, workingDirectory,
    store: { tickets: { get: (id: string) => tickets.find(item => item.id === id), list: () => tickets },
      settings: () => ({ eval: { model: null }, executor: { model: null } }),
      team: { superagents: { get: () => undefined }, teams: { list: () => [] }, tasks: { list: () => [] } },
      get: () => undefined, set: () => {}, keys: () => [] },
    prompts: { current: () => ({ revision: 1, config: defaultPrompts() }), version: () => { throw new Error('unused') },
      compose: () => '', skills: () => [] },
    effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    masterId: 'master', lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: () => [],
  } as unknown as SessionsHost
  return { sessions: new Sessions(host), agents, create, resume, controller, workspaceRegistry, sessionPersistence, permissionPresets,
    agentPresets, sessionTitle, makeAgent, ctx, root, work }
}

const catalog = (session: FakeSession) => session.events.filter(event => event.type === 'subagent/catalog')

describe('native DSH subagent lineage for local workers', () => {
  it('creates a team-delegated worker with DSH subagent header lineage and no orphan workspace', async () => {
    const h = harness([ticket('t1', { via: 'team', team: 'team-1', task: 'task-1', lead: { source: 'user', id: 'lead' }, delegator: 'koubo-video-prod' })])
    const parent = h.makeAgent('superagent-koubo-video-prod')
    const agent = await h.sessions.ensure('worker-t1', h.work('t1'), 'Fix the regression', 'worker')
    expect(agent.session.header).toMatchObject({ origin: 'subagent', parentSession: 'superagent-koubo-video-prod', delegationDepth: 1,
      agentPreset: WORKER_PRESET, cwd: h.work('t1') })
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(h.create.mock.calls[0]![0].meta).toEqual({ cwd: h.work('t1'), agentPreset: WORKER_PRESET, origin: 'subagent',
      parentSession: 'superagent-koubo-video-prod', delegationDepth: 1 })
    expect(h.agentPresets.resolve).toHaveBeenCalledWith(WORKER_PRESET)
    expect(h.agentPresets.mount).toHaveBeenCalledTimes(1)
    expect(h.workspaceRegistry.create).not.toHaveBeenCalled()
    expect(h.controller.create).not.toHaveBeenCalled()
    expect(h.controller.rename).not.toHaveBeenCalled()
    expect(h.sessionTitle.rename).toHaveBeenCalledWith(agent.session, 'Fix the regression')
    expect(h.permissionPresets.set).toHaveBeenCalledWith(agent.session, 'danger-full-access')
    expect(catalog(parent.session)).toEqual([{ type: 'subagent/catalog', seq: 0, time: expect.any(Number),
      data: { version: 0, childId: 'worker-t1', childCreatedAt: 1_700_000_000_123, mode: 'continuable', label: 'Fix the regression' } }])
    expect(h.sessionPersistence.flush).toHaveBeenCalled()
    h.sessions.dispose()
  })

  it('parents a non-team worker on the main Session and never registers its workspace', async () => {
    const h = harness([ticket('t2', { via: 'admission', cell: 'listedUnaddressed' })])
    const parent = h.makeAgent('master')
    await h.sessions.ensure('worker-t2', h.work('t2'), 'Build', 'worker', undefined)
    expect(h.create.mock.calls[0]![0].meta).toMatchObject({ parentSession: 'master', origin: 'subagent' })
    expect(h.workspaceRegistry.create).not.toHaveBeenCalled()
    expect(catalog(parent.session)[0]!.data.childId).toBe('worker-t2')
    h.sessions.dispose()
  })

  it('does not append a second catalog entry when ensure runs again for the same worker', async () => {
    const h = harness([ticket('t3', { via: 'team', team: 'team-1', task: 'task-1', lead: { source: 'user', id: 'lead' }, delegator: 'pm' })])
    const parent = h.makeAgent('superagent-pm')
    await h.sessions.ensure('worker-t3', h.work('t3'), 'Review', 'worker')
    await h.sessions.ensure('worker-t3', h.work('t3'), 'Review', 'worker')
    await h.sessions.ensure('worker-t3', h.work('t3'), 'Review', 'worker')
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(catalog(parent.session)).toHaveLength(1)
    expect(catalog(parent.session)[0]!.data.childId).toBe('worker-t3')
    h.sessions.dispose()
  })

  it('launches the worker even when the parent Session cannot be resolved', async () => {
    const h = harness([ticket('t4', { via: 'team', team: 'team-1', task: 'task-1', lead: { source: 'user', id: 'lead' }, delegator: 'missing' })])
    const agent = await h.sessions.ensure('worker-t4', h.work('t4'), 'Draft', 'worker')
    expect(agent.id).toBe('worker-t4')
    expect(h.ctx.logger.warn).toHaveBeenCalledWith('dsh-superagent: parent %s of worker %s is not available for its subagent catalog',
      'superagent-missing', 'worker-t4')
    expect(h.sessionPersistence.flush).toHaveBeenCalled()
    h.sessions.dispose()
  })

  it('resumes a persisted native worker without replaying its catalog entry', async () => {
    const h = harness([ticket('t5', { via: 'team', team: 'team-1', task: 'task-1', lead: { source: 'user', id: 'lead' }, delegator: 'pm' })])
    const parent = h.makeAgent('superagent-pm')
    parent.session.append('subagent/catalog', { version: 0, childId: 'worker-t5', childCreatedAt: 1, mode: 'continuable', label: 'Draft' })
    h.controller.resolveAgent.mockImplementation(async (id: string) => ({ error: { code: 'session/agent-busy', sessionId: id } }))
    const agent = await h.sessions.ensure('worker-t5', h.work('t5'), 'Draft', 'worker')
    expect(h.resume).toHaveBeenCalledTimes(1)
    expect(agent.id).toBe('worker-t5')
    expect(h.create).not.toHaveBeenCalled()
    expect(catalog(parent.session)).toHaveLength(1)
    h.sessions.dispose()
  })

  it('leaves superagent, orchestrator and companion roles on their original creation path', async () => {
    const h = harness()
    for (const [id, preset, role] of [['master', ROUTER_PRESET, 'orchestrator'], ['superagent-pm', SUPERAGENT_PRESET, 'superagent'],
      ['superagent-companion-pm', SUPERAGENT_PRESET, 'companion']] as const) {
      const agent = await h.sessions.ensure(id, '/srv/role', 'Role', role)
      expect(agent.session.header.origin).toBeUndefined()
      expect(h.workspaceRegistry.create).toHaveBeenCalledWith('/srv/role')
      expect(h.controller.create).toHaveBeenCalledWith({ sessionId: id, workspaceId: `ws-/srv/role`, agentPreset: preset })
      expect(h.controller.rename).toHaveBeenCalledWith({ sessionId: id, title: 'Role' })
    }
    expect(h.create).not.toHaveBeenCalled()
    expect(h.sessionTitle.rename).not.toHaveBeenCalled()
    h.sessions.dispose()
  })
})
