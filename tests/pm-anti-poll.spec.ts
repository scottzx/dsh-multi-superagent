import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { superagentPrompt } from '../src/app/context.ts'
import {
  PM_MAX_POLLS_PER_TURN,
  PmAntiPollGuard,
  classifyPmTool,
  pollTargetKey,
} from '../src/app/pm-anti-poll.ts'
import {
  DSH_TIMELINE_HOST_TOOLS,
  ONEAGENTS_LAYER_A_TOOLS,
  ONEAGENTS_LAYER_B_TOOLS,
  PM_RETAINED_HOST_TOOLS,
  PM_STRIPPED_PROMPT_SECTIONS,
  PM_STRIPPED_PROMPT_SECTION_PREFIXES,
  Sessions,
  filterPmPromptPresentation,
  isPmStrippedPromptSection,
  resolveResidentToolSurface,
  type SessionsHost,
} from '../src/app/sessions.ts'
import { ONEAGENTS_TOOL_CATALOG_SERVICE, type OneAgentsToolCatalog } from '../src/app/tool-catalog.ts'
import type { Superagent } from '../src/core/index.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

const SLIM_CATALOG: OneAgentsToolCatalog = {
  version: 1,
  packs: [
    {
      id: 'communication',
      title: 'Communication',
      description: 'Room and conversation tools',
      tools: ['session_identity', 'session_bind', 'conversation_send', 'conversation_reply', 'conversation_inbox',
        'role_rules_get', 'room_create', 'room_members', 'room_post', 'room_history'],
      defaultFor: ['pm', 'org-builder', 'specialist', 'companion'],
    },
    {
      id: 'planning',
      title: 'Planning',
      description: 'Planning tools',
      tools: ['todo'],
      defaultFor: ['pm'],
    },
    {
      id: 'delegation',
      title: 'Delegation',
      description: 'Delegation tools',
      tools: ['task', 'approval', 'discover'],
      requires: ['planning'],
      defaultFor: ['pm'],
    },
    {
      id: 'observability',
      title: 'Observability',
      description: 'Observability tools',
      tools: ['observe', 'discover', 'exemplar_capture'],
      defaultFor: ['pm', 'companion'],
    },
  ],
}

const ALL_POOL_TOOLS = [
  'tdai_memory_search',
  'tdai_conversation_search',
  ...ONEAGENTS_LAYER_A_TOOLS,
  ...ONEAGENTS_LAYER_B_TOOLS,
  'todo',
  'task',
  'approval',
  'discover',
  'observe',
  'read',
  'glob',
  'grep',
  'web_search',
  'web_fetch',
  'skill',
  'bash',
  'write',
  'edit',
]

function samplePresentation(): PromptPresentation {
  return {
    sections: [
      { name: 'harness:identity', order: -1000, text: 'Harness identity' },
      { name: 'deployment:persona-prefix', order: 0, text: 'Leaked persona prefix' },
      { name: 'timeline:planning', order: 500, text: 'Leaked timeline planning' },
      ...PM_STRIPPED_PROMPT_SECTIONS
        .filter(name => name !== 'deployment:persona-prefix')
        .map((name, idx) => ({ name, order: 1000 + idx, text: `Guidance for ${name}` })),
      { name: 'computer-use:dsh-cua', order: 3000, text: 'Leaked CUA guidance' },
      { name: 'computer-use:desktop', order: 3001, text: 'Leaked desktop CUA guidance' },
      { name: 'agent-instructions', order: 5000, text: 'Role AGENTS.md instructions' },
      { name: 'time-context', order: 5100, text: 'Current time context' },
      { name: 'dsh-superagent-policy', order: 9999, text: 'PM policy text' },
    ],
    contexts: [
      { name: 'working-directory', text: '/srv/pm' },
    ],
    variables: { cwd: '/srv/pm' },
  }
}

interface TestAgent {
  id: string
  status: string
  ctx: Context
  session: { id: string; header: object; snapshotEvents: () => [] }
  cancel: ReturnType<typeof vi.fn>
}

function createSessionsHarness(options: {
  roster: Superagent[]
  catalog?: OneAgentsToolCatalog
  beforeDecorate?: (sessionId: string, agentCtx: Context) => void
}) {
  const roster = [...options.roster]
  const agents = new Map<string, TestAgent>()
  const guards = new Map<string, (execution: { name: string; arguments?: unknown; callId?: string }) => string | undefined>()
  const allows = new Map<string, string[]>()
  const sectionSpecs = new Map<string, { name: string; complete?: boolean }>()
  const ctx = new Context()
  const workingDirectory = workingDirectoryFake()
  let seq = 0

  if (options.catalog) {
    const catalog = options.catalog
    ctx.reflect.provide(ONEAGENTS_TOOL_CATALOG_SERVICE, {
      get: () => catalog,
      onChange: () => () => {},
    })
  }

  const controller = {
    create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) => {
      if (agents.has(sessionId)) return
      workingDirectory.current.set(sessionId, workspaceId)
      const preset = {}
      const agentCtx = new Context()
      options.beforeDecorate?.(sessionId, agentCtx)
      agentCtx.reflect.provide('tools', {
        get: (name: string, scope?: object) => (scope === preset || scope === undefined) && ALL_POOL_TOOLS.includes(name) ? { name } : undefined,
        restrict: (rule: { allow: string[] }) => {
          allows.set(sessionId, rule.allow)
          return () => {}
        },
        guard: (check: (execution: { name: string; arguments?: unknown; callId?: string }) => string | undefined) => {
          guards.set(sessionId, check)
          return () => { guards.delete(sessionId) }
        },
        register: () => () => {},
      })
      agentCtx.reflect.provide('systemPrompt', {
        section: (spec: { name: string; complete?: boolean }) => {
          sectionSpecs.set(sessionId, { name: spec.name, complete: spec.complete })
          return () => { sectionSpecs.delete(sessionId) }
        },
      })
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      const session = { id: sessionId, header: {}, snapshotEvents: () => [] as [] }
      const agent: TestAgent = { id: sessionId, status: 'idle', ctx: agentCtx, session, cancel: vi.fn() }
      bindScopeParent(agent, preset)
      agents.set(sessionId, agent)
    }),
    resolveAgent: vi.fn(async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    rename: vi.fn(async () => {}),
  }

  ctx.reflect.provide('sessionController', controller)
  ctx.reflect.provide('workspaceRegistry', { create: async (cwd: string) => ({ id: cwd }) })
  ctx.reflect.provide('permissionPresets', { set: () => {} })
  ctx.reflect.provide('agents', agents)
  ctx.reflect.provide('agentPresets', { select: async () => '' })

  const host = {
    context: ctx,
    workingDirectory,
    stateDir: '/state',
    store: {
      settings: () => ({ eval: { model: null }, executor: { model: null } }),
      team: {
        superagents: {
          get: (id: string) => roster.find(item => item.id === id),
          list: () => roster,
        },
      },
      get: () => undefined,
      set: () => {},
      keys: () => [],
    },
    prompts: {
      current: () => ({ revision: 1, config: { skills: {} } }),
      version: () => ({ revision: 1, config: { skills: {} } }),
      compose: () => superagentPrompt,
      skills: () => [],
    },
    effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    masterId: 'master',
    businessSessionId: () => 'superagent-pm',
    lifetime: new AbortController().signal,
    closing: () => false,
    tools: () => [],
  } as unknown as SessionsHost

  const sessions = new Sessions(host)
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  sessions.install()

  const emit = (sessionId: string, type: string, data: unknown) => {
    const agent = agents.get(sessionId)
    if (!agent) throw new Error(`missing agent ${sessionId}`)
    ctx.emit('session/event', agent.session as never, {
      type,
      seq: ++seq,
      time: 1_700_000_000_000 + seq,
      surfaceOp: 'append',
      data,
    } as never)
  }

  /** Simulate real DSH tool invocation order: `tool/call` event -> `tools.guard` -> `tool/result` event. */
  const invokeTool = (
    sessionId: string,
    call: { name: string; arguments?: unknown; callId?: string; turn?: number; step?: number },
  ): string | undefined => {
    const callId = call.callId ?? `call-${++seq}`
    const turn = call.turn ?? 1
    const step = call.step ?? 1
    emit(sessionId, 'tool/call', {
      turn,
      step,
      callId,
      name: call.name,
      arguments: call.arguments ?? {},
    })
    const guard = guards.get(sessionId)
    if (!guard) throw new Error(`missing guard for ${sessionId}`)
    const refusal = guard({ name: call.name, arguments: call.arguments ?? {}, callId })
    emit(sessionId, 'tool/result', {
      turn,
      step,
      message: {
        role: 'tool',
        callId,
        content: [{ type: 'text', text: refusal ?? 'ok' }],
        isError: refusal !== undefined,
      },
    })
    return refusal
  }

  const assemblePrompt = async (sessionId: string, initial: PromptPresentation = samplePresentation()) => {
    const agent = agents.get(sessionId)
    if (!agent) throw new Error(`missing agent ${sessionId}`)
    return await agent.ctx.waterfall(
      'system-prompt/assemble',
      initial,
      { session: agent.session as never, scope: agent as never },
      () => Promise.resolve(initial),
    )
  }

  return { ctx, sessions, agents, guards, allows, sectionSpecs, warn, emit, invokeTool, assemblePrompt, roster }
}

describe('PM prompt de-pollution (system-prompt/assemble)', () => {
  const cleanups: (() => void)[] = []
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn()
    vi.restoreAllMocks()
  })

  it('identifies and strips all disallowed host sections while preserving valid PM and tdai sections', () => {
    for (const name of PM_STRIPPED_PROMPT_SECTIONS) {
      expect(isPmStrippedPromptSection(name), name).toBe(true)
    }
    for (const prefix of PM_STRIPPED_PROMPT_SECTION_PREFIXES) {
      expect(isPmStrippedPromptSection(`${prefix}dsh-cua`), prefix).toBe(true)
    }
    for (const kept of ['dsh-superagent-policy', 'tdai:profile', 'agent-instructions', 'time-context', 'harness:identity']) {
      expect(isPmStrippedPromptSection(kept), kept).toBe(false)
    }

    const input = samplePresentation()
    input.sections.push({ name: 'tdai:profile', order: 10300, text: 'Persistent PM memory profile' })
    const filtered = filterPmPromptPresentation(input)
    const names = filtered.sections.map(section => section.name)

    expect(names).toEqual([
      'harness:identity',
      'timeline:planning',
      'agent-instructions',
      'time-context',
      'dsh-superagent-policy',
      'tdai:profile',
    ])
    expect(filtered.contexts).toEqual(input.contexts)
    expect(filtered.variables).toEqual(input.variables)
  })

  it('filters resident PM assemblies without complete:true, keeps tdai:profile even when tdai-memory ignores next(), and leaves specialist/companion/Bob untouched', async () => {
    const pm: Superagent = { id: 'pm', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '' }
    const dev: Superagent = {
      id: 'dev', sessionId: 'session-dev', name: 'Dev', role: 'specialist',
      layer: 'specialist', roleKind: 'developer', createdAt: '',
    }
    const comp: Superagent = {
      id: 'comp', sessionId: 'session-comp', name: 'Companion', role: 'specialist',
      layer: 'specialist', roleKind: 'companion', parentSessionId: 'pm', createdAt: '',
    }
    const h = createSessionsHarness({
      roster: [pm, dev, comp],
      catalog: SLIM_CATALOG,
      // Simulate tdai-memory registering BEFORE decorate on `superagent-pm` without calling `next()`.
      beforeDecorate: (sessionId, agentCtx) => {
        if (sessionId !== 'superagent-pm') return
        agentCtx.on('system-prompt/assemble', async (assembly) => ({
          ...assembly,
          sections: [
            ...assembly.sections,
            { name: 'tdai:profile', order: 10300, text: 'TDAI persona profile (registered before decorate)' },
          ],
          contexts: [
            ...assembly.contexts,
            { name: 'tdai:recall', text: '<relevant-memories>- [fact] pm recall</relevant-memories>' },
          ],
        }))
      },
    })
    cleanups.push(() => h.sessions.dispose())

    await h.sessions.ensure('master', '/state', 'Bob', 'orchestrator')
    await h.sessions.ensure('superagent-pm', '/srv/pm', 'PM', 'superagent')
    await h.sessions.ensure('session-dev', '/srv/dev', 'Dev', 'superagent')
    await h.sessions.ensure('session-comp', '/srv/pm', 'Companion', 'superagent')

    // Bob keeps `complete: true`, PM does NOT.
    expect(h.sectionSpecs.get('master')?.complete).toBe(true)
    expect(h.sectionSpecs.get('superagent-pm')?.complete).toBeUndefined()

    // PM: stripped sections are gone, valid sections + tdai:profile + tdai:recall are preserved.
    const pmAssembled = await h.assemblePrompt('superagent-pm')
    const pmNames = pmAssembled.sections.map(s => s.name)
    expect(pmNames).toEqual([
      'harness:identity',
      'timeline:planning',
      'agent-instructions',
      'time-context',
      'dsh-superagent-policy',
      'tdai:profile',
    ])
    expect(pmAssembled.contexts.map(c => c.name)).toContain('tdai:recall')
    expect(pmNames).not.toContain('tool:jobs')
    expect(pmNames).not.toContain('computer-use:dsh-cua')
    expect(pmNames).not.toContain('deployment:persona-prefix')
    expect(pmNames).toContain('timeline:planning')

    // Also verify tdai-memory registering AFTER decorate (as in real setTimeout(0)) works identically.
    const pm2: Superagent = { id: 'pm2', name: 'PM2', role: 'specialist', layer: 'pm', createdAt: '' }
    h.roster.push(pm2)
    await h.sessions.ensure('superagent-pm2', '/srv/pm2', 'PM2', 'superagent')
    h.agents.get('superagent-pm2')!.ctx.on('system-prompt/assemble', async (assembly) => ({
      ...assembly,
      sections: [...assembly.sections, { name: 'tdai:profile', order: 10300, text: 'TDAI profile after decorate' }],
    }))
    const pm2Assembled = await h.assemblePrompt('superagent-pm2')
    expect(pm2Assembled.sections.map(s => s.name)).toEqual([
      'harness:identity',
      'timeline:planning',
      'agent-instructions',
      'time-context',
      'dsh-superagent-policy',
      'tdai:profile',
    ])

    // Specialist, companion, and Bob are NOT filtered.
    for (const id of ['session-dev', 'session-comp', 'master']) {
      const assembled = await h.assemblePrompt(id)
      const names = assembled.sections.map(s => s.name)
      expect(names, id).toContain('tool:jobs')
      expect(names, id).toContain('computer-use:dsh-cua')
      expect(names, id).toContain('deployment:persona-prefix')
      expect(names, id).toContain('timeline:planning')
    }

    // Dynamic roster check: demoting PM -> specialist stops filtering; promoting dev -> pm activates it.
    pm.layer = 'specialist'
    const demoted = await h.assemblePrompt('superagent-pm')
    expect(demoted.sections.map(s => s.name)).toContain('tool:jobs')
    expect(demoted.sections.map(s => s.name)).toContain('tdai:profile')

    dev.layer = 'pm'
    const promoted = await h.assemblePrompt('session-dev')
    expect(promoted.sections.map(s => s.name)).not.toContain('tool:jobs')
    expect(promoted.sections.map(s => s.name)).not.toContain('computer-use:dsh-cua')
    expect(promoted.sections.map(s => s.name)).toContain('dsh-superagent-policy')

    // Disposing releases the listener on agent.ctx.
    h.sessions.releaseById('session-dev')
    const afterRelease = await h.assemblePrompt('session-dev')
    expect(afterRelease.sections.map(s => s.name)).toContain('tool:jobs')
  })
})

describe('PM native Timeline retention', () => {
  it('keeps timeline:planning in the PM prompt and retains all five DSH timeline host tools', () => {
    expect(PM_STRIPPED_PROMPT_SECTIONS).not.toContain('timeline:planning')
    expect(isPmStrippedPromptSection('timeline:planning')).toBe(false)
    expect([...DSH_TIMELINE_HOST_TOOLS]).toEqual(['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply'])
    for (const name of DSH_TIMELINE_HOST_TOOLS) expect(PM_RETAINED_HOST_TOOLS).toContain(name)
  })

  it('resolves all five timeline tools for a PM and still honors deniedTools', () => {
    const pm: Superagent = { id: 'pm', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '' }
    const surface = resolveResidentToolSurface(pm)
    for (const name of DSH_TIMELINE_HOST_TOOLS) {
      expect(surface.inherited, name).toContain(name)
      expect(surface.allowed.has(name), name).toBe(true)
    }
    const denied = resolveResidentToolSurface({
      ...pm,
      toolPolicy: { filesystem: 'none', shell: false, web: false, dispatch: true, deniedTools: ['timeline_tasks'] },
    })
    expect(denied.inherited).not.toContain('timeline_tasks')
    expect(denied.allowed.has('timeline_tasks')).toBe(false)
    for (const name of DSH_TIMELINE_HOST_TOOLS.filter(name => name !== 'timeline_tasks')) {
      expect(denied.allowed.has(name), name).toBe(true)
    }
  })

  it('classifies every timeline_* tool as other, never poll', () => {
    for (const name of DSH_TIMELINE_HOST_TOOLS) expect(classifyPmTool(name, { treeId: 'tree-1' })).toBe('other')
    expect(classifyPmTool('timeline_tasks', { action: 'list' })).toBe('other')
  })

  it('filters all five timeline tools out of the inherited mask when the host has not registered Timeline', async () => {
    const pm: Superagent = { id: 'pm', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '' }
    const h = createSessionsHarness({ roster: [pm], catalog: SLIM_CATALOG })
    try {
      await h.sessions.ensure('superagent-pm', '/srv/pm', 'PM', 'superagent')
      const allowed = h.allows.get('superagent-pm') ?? []
      expect(allowed).toContain('web_fetch')
      for (const name of DSH_TIMELINE_HOST_TOOLS) expect(allowed, name).not.toContain(name)
    } finally {
      h.sessions.dispose()
    }
  })

  it('documents the three-layer division with a Timeline authoritative ledger and its non-Timeline fallback', () => {
    expect(superagentPrompt).toContain('三层分工')
    expect(superagentPrompt).toContain('timeline_*')
    expect(superagentPrompt).toContain('todo')
    expect(superagentPrompt).toContain('task(action="dispatch")')
    expect(superagentPrompt).toContain('authoritative planning ledger (权威规划账本)')
    expect(superagentPrompt).toContain('timeline_tree')
    expect(superagentPrompt).toContain('timeline_tasks')
    expect(superagentPrompt).toContain('task(action="dispatch", todoId="<taskId>")')
    expect(superagentPrompt).toContain('when attaching extension configuration such as `gates` / `acceptance`')
    expect(superagentPrompt).toContain('pass an inline `todo` whose `todoId` is still that node ID')
    expect(superagentPrompt).toContain('1ACP automatically binds the node 1:1')
    expect(superagentPrompt).toContain('writes back `active` / `done` / `blocked` status')
    expect(superagentPrompt).toContain('do not duplicate the plan in `todo(action="update")`')
    expect(superagentPrompt).toContain('When the host does not enable Timeline, fall back to the original 1ACP `todo` + `task` flow')
    expect(superagentPrompt).toContain('prefer inlining the todo in `task(action="dispatch")`')
  })
})

describe('prompts/superagent.md async dispatch discipline', () => {
  it('documents event-driven async turn discipline and forbids same-turn polling without legacy tool names', () => {
    expect(superagentPrompt).toContain('event-driven asynchronous resident session')
    expect(superagentPrompt).toContain('task(action="dispatch"|"continue")')
    expect(superagentPrompt).toContain('jobId')
    expect(superagentPrompt).toContain('task(action="query")')
    expect(superagentPrompt).toContain('observe(action="telemetry")')
    expect(superagentPrompt).toContain('conversation_inbox')
    expect(superagentPrompt).toContain('automatically wakes a new turn')
    expect(superagentPrompt).not.toContain('task_dispatch')
    expect(superagentPrompt).not.toContain('task_continue')
    expect(superagentPrompt).not.toContain('superagent_delegate')
  })

  it('balances continuing healthy related sessions against dispatching fresh ones for unrelated, parallel, or failed sessions', () => {
    expect(superagentPrompt).toContain('context relevance and session health')
    expect(superagentPrompt).toContain('prefer `task(action="continue")`')
    expect(superagentPrompt).toContain('the work is unrelated')
    expect(superagentPrompt).toContain('run in parallel')
    expect(superagentPrompt).toContain('independent read-only review')
    expect(superagentPrompt).toContain('the prior session is unhealthy')
    expect(superagentPrompt).toContain('replacesJobId')
  })
})

describe('PmAntiPollGuard pure unit behavior', () => {
  it('classifies slimmed and legacy dispatch/poll/other tools accurately', () => {
    expect(classifyPmTool('task', { action: 'dispatch' })).toBe('dispatch')
    expect(classifyPmTool('task', { action: 'continue' })).toBe('dispatch')
    expect(classifyPmTool('task_dispatch', {})).toBe('dispatch')
    expect(classifyPmTool('task_continue', {})).toBe('dispatch')

    expect(classifyPmTool('task', { action: 'query', jobId: 'j1' })).toBe('poll')
    expect(classifyPmTool('observe', { action: 'telemetry', sessionId: 's1' })).toBe('poll')
    expect(classifyPmTool('conversation_inbox', {})).toBe('poll')
    expect(classifyPmTool('task_get', { jobId: 'j1' })).toBe('poll')
    expect(classifyPmTool('task_list', {})).toBe('poll')
    expect(classifyPmTool('telemetry_read', { sessionId: 's1' })).toBe('poll')

    expect(classifyPmTool('observe', { action: 'exemplar' })).toBe('other')
    expect(classifyPmTool('task', { action: 'review' })).toBe('other')
    expect(classifyPmTool('task', { action: 'cancel' })).toBe('other')
    expect(classifyPmTool('task', { action: 'ack' })).toBe('other')
    expect(classifyPmTool('todo', { action: 'list' })).toBe('other')
    expect(classifyPmTool('approval', { action: 'answer' })).toBe('other')
    expect(classifyPmTool('discover', {})).toBe('other')
    expect(classifyPmTool('room_post', {})).toBe('other')
    expect(classifyPmTool('conversation_send', {})).toBe('other')
    expect(classifyPmTool('conversation_reply', {})).toBe('other')
    expect(classifyPmTool('tdai_memory_search', { query: 'x' })).toBe('other')
  })

  it('normalizes duplicate poll target keys across slimmed and legacy equivalents', () => {
    expect(pollTargetKey('task', { action: 'query', jobId: 'job-1' }))
      .toBe(pollTargetKey('task_get', { job_id: 'job-1' }))
    expect(pollTargetKey('observe', { action: 'telemetry', sessionId: 's1', view: 'summary', traceId: 't1' }))
      .toBe(pollTargetKey('telemetry_read', { session_id: 's1', view: 'summary', trace_id: 't1' }))
    expect(pollTargetKey('conversation_inbox', { limit: 10, unreadOnly: true }))
      .toBe(pollTargetKey('conversation_inbox', { unreadOnly: true, limit: 10 }))
    expect(pollTargetKey('observe', { action: 'telemetry', sessionId: 's1', view: 'summary' }))
      .not.toBe(pollTargetKey('observe', { action: 'telemetry', sessionId: 's1', view: 'timeline' }))
  })

  it('enforces Rule A (parallel dispatches allowed, all post-dispatch polls blocked, non-poll allowed, reset on turn boundary)', () => {
    const guard = new PmAntiPollGuard()
    const sid = 'superagent-pm'
    guard.observe(sid, { type: 'turn/start', data: { turn: 1 } })

    // Multiple parallel dispatches + room_post all pass.
    expect(guard.check({ sessionId: sid, tool: 'task', args: { action: 'dispatch', title: 'A' }, callId: 'c1' })).toEqual({ blocked: false })
    expect(guard.check({ sessionId: sid, tool: 'task', args: { action: 'dispatch', title: 'B' }, callId: 'c2' })).toEqual({ blocked: false })
    expect(guard.check({ sessionId: sid, tool: 'task', args: { action: 'continue', jobId: 'j0' }, callId: 'c3' })).toEqual({ blocked: false })
    expect(guard.check({ sessionId: sid, tool: 'room_post', args: { roomId: 'r1', text: 'Dispatched' }, callId: 'c4' })).toEqual({ blocked: false })

    // Non-poll tools remain allowed even after dispatch.
    for (const call of [
      { tool: 'observe', args: { action: 'exemplar' } },
      { tool: 'task', args: { action: 'review', jobId: 'j0' } },
      { tool: 'task', args: { action: 'cancel', jobId: 'j0' } },
      { tool: 'task', args: { action: 'ack', jobId: 'j0' } },
      { tool: 'todo', args: { action: 'update' } },
      { tool: 'approval', args: { action: 'list' } },
      { tool: 'discover', args: {} },
      { tool: 'conversation_send', args: {} },
      { tool: 'conversation_reply', args: {} },
      { tool: 'tdai_memory_search', args: { query: 'deploy' } },
    ]) {
      expect(guard.check({ sessionId: sid, ...call }), call.tool).toEqual({ blocked: false })
    }

    // All poll tools are blocked after dispatch in the same turn.
    const pollCalls = [
      { tool: 'task', args: { action: 'query', jobId: 'j1' } },
      { tool: 'observe', args: { action: 'telemetry', sessionId: 's1', view: 'summary' } },
      { tool: 'conversation_inbox', args: {} },
      { tool: 'task_get', args: { jobId: 'j1' } },
      { tool: 'task_list', args: {} },
      { tool: 'telemetry_read', args: { sessionId: 's1' } },
    ]
    pollCalls.forEach((call, index) => {
      const decision = guard.check({ sessionId: sid, ...call })
      expect(decision.blocked, call.tool).toBe(true)
      if (decision.blocked) {
        expect(decision.reason).toBe('post-dispatch-poll')
        expect(decision.blockedCount).toBe(index + 1)
        expect(decision.message).toContain('end this turn')
      }
    })

    // Ending and starting a new turn restores polling cleanly.
    guard.observe(sid, { type: 'turn/end', data: { turn: 1 } })
    expect(guard.isTurnActive(sid)).toBe(false)
    guard.observe(sid, { type: 'turn/start', data: { turn: 2 } })
    expect(guard.check({ sessionId: sid, tool: 'task', args: { action: 'query', jobId: 'j1' } })).toEqual({ blocked: false })
  })

  it('enforces Rule B (<=3 distinct polls allowed, 2nd duplicate target blocked, 4th distinct poll blocked)', () => {
    const guard = new PmAntiPollGuard()
    const sid = 'superagent-pm'
    guard.observe(sid, { type: 'turn/start', data: { turn: 1 } })

    // 1st poll: job-1 -> allowed
    expect(guard.check({ sessionId: sid, tool: 'task', args: { action: 'query', jobId: 'job-1' } })).toEqual({ blocked: false })

    // Duplicate poll on job-1 (including via legacy task_get) -> blocked immediately
    const dup1 = guard.check({ sessionId: sid, tool: 'task', args: { action: 'query', jobId: 'job-1' } })
    expect(dup1).toMatchObject({ blocked: true, reason: 'duplicate-poll-target', blockedCount: 1 })
    const dup2 = guard.check({ sessionId: sid, tool: 'task_get', args: { jobId: 'job-1' } })
    expect(dup2).toMatchObject({ blocked: true, reason: 'duplicate-poll-target', blockedCount: 2 })

    // 2nd distinct poll: telemetry(s1, summary, t1) -> allowed
    expect(guard.check({
      sessionId: sid,
      tool: 'observe',
      args: { action: 'telemetry', sessionId: 's1', view: 'summary', traceId: 't1' },
    })).toEqual({ blocked: false })

    // Duplicate telemetry with same sessionId+view+traceId -> blocked
    expect(guard.check({
      sessionId: sid,
      tool: 'telemetry_read',
      args: { sessionId: 's1', view: 'summary', traceId: 't1' },
    })).toMatchObject({ blocked: true, reason: 'duplicate-poll-target', blockedCount: 3 })

    // 3rd distinct poll: conversation_inbox -> allowed (hits cap of 3)
    expect(PM_MAX_POLLS_PER_TURN).toBe(3)
    expect(guard.check({ sessionId: sid, tool: 'conversation_inbox', args: { limit: 10 } })).toEqual({ blocked: false })

    // 4th distinct poll -> blocked by cap
    const fourth = guard.check({ sessionId: sid, tool: 'task', args: { action: 'query', jobId: 'job-2' } })
    expect(fourth).toMatchObject({ blocked: true, reason: 'poll-limit-exceeded', blockedCount: 4 })
  })
})

describe('Sessions integration: PM anti-poll circuit breaker', () => {
  const cleanups: (() => void)[] = []
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn()
    vi.restoreAllMocks()
  })

  it('enforces Rule A in real DSH event order (tool/call -> tools.guard -> tool/result) and resets on turn/end', async () => {
    const pm: Superagent = { id: 'pm', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '' }
    const h = createSessionsHarness({ roster: [pm], catalog: SLIM_CATALOG })
    cleanups.push(() => h.sessions.dispose())

    await h.sessions.ensure('superagent-pm', '/srv/pm', 'PM', 'superagent')
    h.emit('superagent-pm', 'turn/start', { turn: 1 })

    // Parallel dispatches + room update succeed.
    expect(h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'dispatch', title: 'Job A' }, callId: 'c1', turn: 1 })).toBeUndefined()
    expect(h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'dispatch', title: 'Job B' }, callId: 'c2', turn: 1 })).toBeUndefined()
    expect(h.invokeTool('superagent-pm', { name: 'room_post', arguments: { roomId: 'r1', text: 'Dispatched A & B' }, callId: 'c3', turn: 1 })).toBeUndefined()

    // Non-poll tools like observe(exemplar) and task(review) stay allowed.
    expect(h.invokeTool('superagent-pm', { name: 'observe', arguments: { action: 'exemplar' }, callId: 'c4', turn: 1 })).toBeUndefined()
    expect(h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'review', jobId: 'j0' }, callId: 'c5', turn: 1 })).toBeUndefined()

    // Same-turn status queries are refused.
    const refusal1 = h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'query', jobId: 'job-a' }, callId: 'c6', turn: 1 })
    expect(refusal1).toContain('already dispatched')
    expect(h.warn).not.toHaveBeenCalled()

    // Repeated wall hit logs warn with sessionId, tool, reason, blocked count, and NEVER cancels the turn.
    const refusal2 = h.invokeTool('superagent-pm', { name: 'observe', arguments: { action: 'telemetry', sessionId: 's1' }, callId: 'c7', turn: 1 })
    expect(refusal2).toContain('already dispatched')
    expect(h.warn).toHaveBeenCalledWith(
      'dsh-superagent: PM anti-poll repeated refusal for %s (tool=%s, reason=%s, blocked=%d)',
      'superagent-pm',
      'observe',
      'post-dispatch-poll',
      2,
    )
    expect(h.agents.get('superagent-pm')!.cancel).not.toHaveBeenCalled()

    const refusal3 = h.invokeTool('superagent-pm', { name: 'conversation_inbox', arguments: {}, callId: 'c8', turn: 1 })
    expect(refusal3).toContain('already dispatched')
    expect(h.warn).toHaveBeenCalledWith(
      'dsh-superagent: PM anti-poll repeated refusal for %s (tool=%s, reason=%s, blocked=%d)',
      'superagent-pm',
      'conversation_inbox',
      'post-dispatch-poll',
      3,
    )
    expect(h.agents.get('superagent-pm')!.cancel).not.toHaveBeenCalled()

    // Turn ends and next turn begins -> querying is allowed again.
    h.emit('superagent-pm', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    h.emit('superagent-pm', 'turn/start', { turn: 2 })
    expect(h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'query', jobId: 'job-a' }, callId: 'c9', turn: 2 })).toBeUndefined()

    // Even if a dispatch was only observed through `session/event` (`tool/call`), the next `tools.guard` immediately enforces Rule A.
    h.emit('superagent-pm', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
    h.emit('superagent-pm', 'turn/start', { turn: 3 })
    h.emit('superagent-pm', 'tool/call', {
      turn: 3,
      step: 1,
      callId: 'c10',
      name: 'task',
      arguments: { action: 'dispatch', title: 'Job C' },
    })
    expect(h.guards.get('superagent-pm')!({
      name: 'task',
      arguments: { action: 'query', jobId: 'job-c' },
      callId: 'c11',
    })).toContain('already dispatched')
  })

  it('enforces Rule A for legacy dispatch and poll tool names under fallback catalog', async () => {
    const pm: Superagent = { id: 'pm', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '' }
    const h = createSessionsHarness({ roster: [pm] })
    cleanups.push(() => h.sessions.dispose())

    await h.sessions.ensure('superagent-pm', '/srv/pm', 'PM', 'superagent')
    h.emit('superagent-pm', 'turn/start', { turn: 1 })

    expect(h.invokeTool('superagent-pm', { name: 'task_dispatch', arguments: { prompt: 'do work' }, callId: 'c1', turn: 1 })).toBeUndefined()
    expect(h.invokeTool('superagent-pm', { name: 'task_continue', arguments: { jobId: 'j1' }, callId: 'c2', turn: 1 })).toBeUndefined()
    expect(h.invokeTool('superagent-pm', { name: 'task_get', arguments: { jobId: 'j1' }, callId: 'c3', turn: 1 })).toContain('already dispatched')
    expect(h.invokeTool('superagent-pm', { name: 'task_list', arguments: {}, callId: 'c4', turn: 1 })).toContain('already dispatched')
    expect(h.invokeTool('superagent-pm', { name: 'telemetry_read', arguments: { sessionId: 's1' }, callId: 'c5', turn: 1 })).toContain('already dispatched')
    expect(h.invokeTool('superagent-pm', { name: 'conversation_inbox', arguments: {}, callId: 'c6', turn: 1 })).toContain('already dispatched')
  })

  it('enforces Rule B in a non-dispatch PM turn without double-counting tool/call + guard, warns on wall hits, and never cancels turn', async () => {
    const pm: Superagent = { id: 'pm', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '' }
    const h = createSessionsHarness({ roster: [pm], catalog: SLIM_CATALOG })
    cleanups.push(() => h.sessions.dispose())

    await h.sessions.ensure('superagent-pm', '/srv/pm', 'PM', 'superagent')
    h.emit('superagent-pm', 'turn/start', { turn: 1 })

    // 3 distinct targets pass even though each emits `tool/call` before `tools.guard`.
    expect(h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'query', jobId: 'j1' }, callId: 'q1' })).toBeUndefined()
    expect(h.invokeTool('superagent-pm', {
      name: 'observe',
      arguments: { action: 'telemetry', sessionId: 's1', view: 'summary', traceId: 't1' },
      callId: 'q2',
    })).toBeUndefined()
    expect(h.invokeTool('superagent-pm', { name: 'conversation_inbox', arguments: { unreadOnly: true }, callId: 'q3' })).toBeUndefined()

    // Duplicate of j1 is refused immediately (blockedCount = 1).
    const dup = h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'query', jobId: 'j1' }, callId: 'q4' })
    expect(dup).toContain('already queried this same target')
    expect(h.warn).not.toHaveBeenCalled()

    // 4th distinct target hits cap (blockedCount = 2 -> triggers logger.warn, never cancels turn).
    const overCap = h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'query', jobId: 'j2' }, callId: 'q5' })
    expect(overCap).toContain('reached the limit (3)')
    expect(h.warn).toHaveBeenCalledWith(
      'dsh-superagent: PM anti-poll repeated refusal for %s (tool=%s, reason=%s, blocked=%d)',
      'superagent-pm',
      'task',
      'poll-limit-exceeded',
      2,
    )
    expect(h.agents.get('superagent-pm')!.cancel).not.toHaveBeenCalled()
  })

  it('does not apply PM anti-poll to specialist, companion, or Bob, and clears state on agent/disposed', async () => {
    const pm: Superagent = { id: 'pm', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '' }
    const spec: Superagent = {
      id: 'spec',
      sessionId: 'session-spec',
      name: 'Specialist',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'developer',
      toolPolicy: { filesystem: 'read-write', shell: true, web: false, dispatch: true, packs: ['observability'] },
      createdAt: '',
    }
    const comp: Superagent = {
      id: 'comp',
      sessionId: 'session-comp',
      name: 'Companion',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'companion',
      parentSessionId: 'pm',
      createdAt: '',
    }
    const h = createSessionsHarness({ roster: [pm, spec, comp], catalog: SLIM_CATALOG })
    cleanups.push(() => h.sessions.dispose())

    await h.sessions.ensure('master', '/state', 'Bob', 'orchestrator')
    await h.sessions.ensure('superagent-pm', '/srv/pm', 'PM', 'superagent')
    await h.sessions.ensure('session-spec', '/srv/spec', 'Specialist', 'superagent')
    await h.sessions.ensure('session-comp', '/srv/pm', 'Companion', 'superagent')

    // Specialist with dispatch + observability can dispatch and query repeatedly without PM anti-poll refusal.
    h.emit('session-spec', 'turn/start', { turn: 1 })
    expect(h.invokeTool('session-spec', { name: 'task', arguments: { action: 'dispatch', title: 'sub' }, callId: 's1' })).toBeUndefined()
    expect(h.invokeTool('session-spec', { name: 'task', arguments: { action: 'query', jobId: 'j1' }, callId: 's2' })).toBeUndefined()
    expect(h.invokeTool('session-spec', { name: 'task', arguments: { action: 'query', jobId: 'j1' }, callId: 's3' })).toBeUndefined()

    // Companion can query telemetry and inbox repeatedly without PM anti-poll refusal.
    h.emit('session-comp', 'turn/start', { turn: 1 })
    for (let i = 1; i <= 5; i++) {
      expect(h.invokeTool('session-comp', {
        name: 'observe',
        arguments: { action: 'telemetry', sessionId: 'superagent-pm', view: 'summary' },
        callId: `comp-${i}`,
      })).toBeUndefined()
    }

    // Bob can check conversation_inbox repeatedly without PM anti-poll refusal.
    h.emit('master', 'turn/start', { turn: 1 })
    for (let i = 1; i <= 5; i++) {
      expect(h.invokeTool('master', { name: 'conversation_inbox', arguments: {}, callId: `bob-${i}` })).toBeUndefined()
    }

    // `agent/disposed` clears PM turn state so a recreated agent starts fresh.
    h.emit('superagent-pm', 'turn/start', { turn: 1 })
    expect(h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'dispatch', title: 'X' }, callId: 'p1' })).toBeUndefined()
    expect(h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'query', jobId: 'j1' }, callId: 'p2' })).toContain('already dispatched')

    const pmAgent = h.agents.get('superagent-pm')!
    h.ctx.emit('agent/disposed', { agent: pmAgent as never })
    h.agents.delete('superagent-pm')
    await h.sessions.ensure('superagent-pm', '/srv/pm', 'PM', 'superagent')
    h.emit('superagent-pm', 'turn/start', { turn: 1 })
    expect(h.invokeTool('superagent-pm', { name: 'task', arguments: { action: 'query', jobId: 'j1' }, callId: 'p3' })).toBeUndefined()
  })
})
