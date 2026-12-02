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
type CreateOptions = { sessionId: string; meta?: Record<string, unknown>; agentOptions?: unknown; setup?: (ctx: Context, agent?: unknown) => Promise<void> }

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
  /** Durable Session logs for identities that exist on disk but are not live (a cold worker). */
  const persisted = new Map<string, { header: Record<string, unknown>; events: FakeEvent[] }>()
  const workingDirectory = workingDirectoryFake()
  const makeAgent = (id: string, meta: Record<string, unknown> = {}, seed: FakeEvent[] = []): FakeAgent => {
    const agentCtx = new Context()
    agentCtx.reflect.provide('tools', { register: () => () => {}, get: () => undefined, restrict: () => () => {}, guard: () => () => {} })
    agentCtx.reflect.provide('skills', { register: () => () => {} })
    agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
    const events: FakeEvent[] = [...seed]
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
      // Delivery lands in an inbox; a real Agent would drain it on its next turn.
      followup: vi.fn((message: unknown) => { (agent.inbox.nextTurn as unknown[]).push(message) }),
      steer: vi.fn((message: unknown) => { (agent.inbox.nextStep as unknown[]).push(message) }),
      inject: vi.fn(), cancel: vi.fn(), whenIdle: async () => {},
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
  const resume = vi.fn(async (options: { resumeSessionId: string; agentOptions?: unknown; setup?: CreateOptions['setup'] }) => {
    const stored = persisted.get(options.resumeSessionId)
    const agent = makeAgent(options.resumeSessionId,
      stored ? { ...stored.header } : { origin: 'subagent', createdAt: 1_700_000_000_000 },
      stored ? stored.events.slice() : [])
    if (options.setup) await options.setup(agent.ctx, agent)
    return { agent }
  })
  // DSH 0.2.2-rc.5 ownership rule: every origin:'subagent' Session is reserved for subagent routing,
  // whether live or cold. Generic sessionController routing returns session/agent-busy for it.
  const subagentBusy = (sessionId: string) => ({ error: { code: 'session/agent-busy',
    message: `session "${sessionId}" is owned by subagent routing`, reason: 'use subagent delivery for this child session' } })
  const controller = {
    create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId?: string }) => { makeAgent(sessionId, { cwd: workspaceId }) }),
    resolveAgent: vi.fn(async (id: string) => {
      const live = agents.get(id)
      if (live) return live.session.header.origin === 'subagent' ? subagentBusy(id) : { agent: live }
      const stored = persisted.get(id)
      if (stored && stored.header.origin === 'subagent') return subagentBusy(id)
      return { error: { code: 'session/not-found', sessionId: id } }
    }),
    rename: vi.fn(async () => ({})),
  }
  const workspaceRegistry = { create: vi.fn(async (cwd: string) => ({ id: `ws-${cwd}`, path: cwd })) }
  const sessionPersistence = {
    flush: vi.fn(async () => {}),
    stat: vi.fn(async (id: string) => persisted.has(id) ? { header: persisted.get(id)!.header } : undefined),
    open: vi.fn(async (id: string) => {
      const events = persisted.get(id)?.events ?? agents.get(id)?.session.events ?? []
      return {
        read: async (offset = 0, length = events.length) => ({ events: events.slice(offset, offset + length) }),
        [Symbol.asyncDispose]: async () => {},
      }
    }),
  }
  const permissionPresets = { set: vi.fn((_session: unknown, _preset: string) => {}) }
  const agentPresets = { resolve: vi.fn(async (id?: string) => ({ id: id ?? 'default' })), mount: vi.fn(async () => {}) }
  const sessionTitle = { rename: vi.fn((_session: FakeSession, title: string) => ({ title, eventSeq: 1 })) }
  const agentDefaultModel = { currentSelection: () => ({ provider: 'default-provider', model: 'default-model' }) }
  const ctx = new Context()
  for (const [name, service] of Object.entries({ agents: { get: (id: string) => agents.get(id) as never, create, resume }, sessionController: controller,
    sessionPersistence, workspaceRegistry, permissionPresets, agentPresets, sessionTitle, agentDefaultModel })) ctx.reflect.provide(name, service)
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
    agentPresets, sessionTitle, makeAgent, ctx, root, work, persisted }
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
    // Parity with sessionController.create: the default provider/model travel as agentOptions.
    expect(h.create.mock.calls[0]![0].agentOptions).toEqual({ provider: 'default-provider', model: 'default-model' })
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
    // DSH 0.2.2-rc.5 reports session/agent-busy for the cold origin:'subagent' worker, so resume must go
    // through ctx.agents.resume (never sessionController); the durable log is what makes it resumable.
    h.persisted.set('worker-t5', { header: { id: 'worker-t5', version: 4, createdAt: 1_700_000_000_000, isSeeded: false,
      origin: 'subagent', parentSession: 'superagent-pm', agentPreset: WORKER_PRESET, cwd: h.work('t5') }, events: [] })
    expect(await h.controller.resolveAgent('worker-t5')).toMatchObject({ error: { code: 'session/agent-busy' } })
    const agent = await h.sessions.ensure('worker-t5', h.work('t5'), 'Draft', 'worker')
    expect(h.resume).toHaveBeenCalledTimes(1)
    expect(h.resume.mock.calls[0]![0]).toMatchObject({ resumeSessionId: 'worker-t5',
      agentOptions: { provider: 'default-provider', model: 'default-model' } })
    expect(h.agentPresets.mount).toHaveBeenCalledTimes(1)
    expect(agent.id).toBe('worker-t5')
    expect(h.create).not.toHaveBeenCalled()
    expect(catalog(parent.session)).toHaveLength(1)
    h.sessions.dispose()
  })

  it('delivers to and dedupes a native worker even though resolveAgent reports session/agent-busy', async () => {
    const h = harness([ticket('t6', { via: 'team', team: 'team-1', task: 'task-1', lead: { source: 'user', id: 'lead' }, delegator: 'pm' })])
    h.makeAgent('superagent-pm')
    await h.sessions.ensure('worker-t6', h.work('t6'), 'Draft', 'worker')
    const worker = h.agents.get('worker-t6')!
    // The ownership rule rejects generic routing for the live worker too — the exact DSH 0.2.2-rc.5 trap.
    expect(await h.controller.resolveAgent('worker-t6')).toMatchObject({ error: { code: 'session/agent-busy' } })
    // prompt must succeed through ctx.agents.get and reach AgentDelivery.send.
    await h.sessions.prompt('worker-t6', 'req-1', 'brief', 'queue')
    expect(worker.followup).toHaveBeenCalledTimes(1)
    expect(String((worker.followup.mock.calls[0]![0] as { id: unknown }).id)).toBe(String(h.sessions.promptedId('req-1')))
    // holds consults the real inbox/delivery instead of short-circuiting on the ownership error.
    expect(await h.sessions.holds('worker-t6', 'req-1')).toBe(true)
    expect(await h.sessions.holds('worker-t6', 'req-2')).toBe(false)
    // A worker with no durable log is simply not held — never an error, never a wake.
    expect(await h.sessions.holds('worker-nonexistent', 'req-1')).toBe(false)
    expect(h.resume).not.toHaveBeenCalled()
    h.sessions.dispose()
  })

  it('cold-resumes a persisted worker for holds, prompt and ensure', async () => {
    const h = harness([ticket('t7', { via: 'team', team: 'team-1', task: 'task-1', lead: { source: 'user', id: 'lead' }, delegator: 'pm' })])
    const parent = h.makeAgent('superagent-pm')
    const first = await h.sessions.ensure('worker-t7', h.work('t7'), 'Draft', 'worker')
    const toDisk = () => {
      h.persisted.set('worker-t7', { header: { ...first.session.header } as Record<string, unknown>,
        events: first.session.snapshotEvents() as unknown as FakeEvent[] })
      h.agents.delete('worker-t7')
    }
    // holds() cold-resumes and answers false (no delivered message yet).
    toDisk()
    expect(await h.sessions.holds('worker-t7', 'req-1')).toBe(false)
    expect(h.resume).toHaveBeenCalledTimes(1)
    // prompt() cold-resumes and delivers to the resumed worker.
    toDisk()
    await h.sessions.prompt('worker-t7', 'req-1', 'brief', 'queue')
    expect(h.resume).toHaveBeenCalledTimes(2)
    const resumed = h.agents.get('worker-t7')!
    expect(resumed.followup).toHaveBeenCalledTimes(1)
    expect(await h.sessions.holds('worker-t7', 'req-1')).toBe(true)
    // ensure() cold-resumes without creating a second Session or replaying the catalog entry.
    toDisk()
    const again = await h.sessions.ensure('worker-t7', h.work('t7'), 'Draft', 'worker')
    expect(again.id).toBe('worker-t7')
    expect(h.resume).toHaveBeenCalledTimes(3)
    expect(h.create).toHaveBeenCalledTimes(1)
    expect(catalog(parent.session)).toHaveLength(1)
    for (const call of h.resume.mock.calls) {
      expect(call[0]).toMatchObject({ agentOptions: { provider: 'default-provider', model: 'default-model' } })
    }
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
