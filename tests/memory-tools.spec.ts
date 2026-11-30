/**
 * Cross-store memory search on Bob and on a resident specialist.
 *
 * Memory is written per agent but readable across every specialist store, so the two tdai-memory search tools are the
 * only inherited tools Bob and a specialist keep. These tests pin that allow-list and the guards around it: Bob and a
 * specialist may search memory, while Bob and the specialist still refuse local execution and a worker keeps neither
 * memory tool.
 */
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { describe, expect, it, vi } from 'vitest'
import { Sessions, type SessionsHost } from '../src/app/sessions.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

const MEMORY_TOOLS = ['tdai_memory_search', 'tdai_conversation_search']

/** A Session harness that records each Session's `restrict` allow-list and its guard, as DSH would apply them. */
function harness() {
  const allows = new Map<string, string[]>()
  const guards = new Map<string, (execution: { name: string }) => string | undefined>()
  const agents = new Map<string, { id: string; status: string; ctx: Context; session: { id: string; header: object; snapshotEvents: () => [] } }>()
  // The inherited surface: the profile's preset tools plus the two memory tools.
  const inherited = ['read', 'read_image', 'glob', 'grep', 'bash', 'write', 'edit', 'web_search', 'web_fetch',
    ...MEMORY_TOOLS]
  const ctx = new Context()
  const workingDirectory = workingDirectoryFake()
  const controller = {
    create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) => {
      if (agents.has(sessionId)) return
      workingDirectory.current.set(sessionId, workspaceId)
      const preset = {}
      const agentCtx = new Context()
      agentCtx.reflect.provide('tools', {
        // A global tool is visible from the Session and from its preset scope.
        get: (name: string, scope?: object) => scope === preset || scope === undefined ? (inherited.includes(name) ? { name } : undefined) : undefined,
        register: () => () => {},
        restrict: (rule: { allow: string[] }) => {
          const unknown = rule.allow.filter(name => !inherited.includes(name))
          // DSH's real restrict() refuses an unknown global tool name; fail the same way here.
          if (unknown.length > 0) throw new Error(`tools.restrict() names unknown tool ${unknown.join(', ')}`)
          allows.set(sessionId, rule.allow)
          return () => {}
        },
        guard: (check: (execution: { name: string }) => string | undefined) => { guards.set(sessionId, check); return () => {} },
      })
      agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
      agentCtx.reflect.provide('skills', { register: () => () => {} })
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
  ctx.reflect.provide('permissionPresets', { set: () => {} })
  const pm = { id: 'pm', name: 'PM', role: 'specialist' as const, createdAt: '' }
  const ticket = { id: 't1', ended: undefined }
  const host = {
    context: ctx,
    workingDirectory,
    store: {
      tickets: { get: (id: string) => id === ticket.id ? ticket : undefined, list: () => [] },
      settings: () => ({ eval: { model: null }, executor: { model: null } }),
      team: {
        superagents: { get: (id: string) => id === pm.id ? pm : undefined },
        teams: { list: () => [] },
        tasks: { list: () => [] },
      },
      get: () => undefined, set: () => {}, keys: () => [],
    },
    prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => { throw new Error('unused') },
      compose: () => '', skills: () => [] },
    effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    masterId: 'master', lifetime: new AbortController().signal, closing: () => false, environment: () => [], tools: () => [],
  } as unknown as SessionsHost
  return { sessions: new Sessions(host), host, allows, guards }
}

describe('cross-store memory search tools', () => {
  it('lets a specialist search memory, including across stores, and still delegates local work', async () => {
    const { sessions, allows, guards } = harness()
    await sessions.ensure('superagent-pm', '/srv/pm', 'PM', 'superagent')

    // Scoped orchestration tools stay visible; the only inherited tools a specialist may call are the memory searches.
    expect(allows.get('superagent-pm')).toEqual(MEMORY_TOOLS)
    const guard = guards.get('superagent-pm')!
    for (const name of MEMORY_TOOLS) expect(guard({ name }), name).toBeUndefined()
    for (const name of ['bash', 'read', 'write', 'edit', 'web_search', 'web_fetch']) expect(guard({ name }), name).toMatch(/superagent_delegate/)
    sessions.dispose()
  })

  it('lets Bob search memory and still refuses every execution tool', async () => {
    const { sessions, host, allows, guards } = harness()
    await sessions.ensure(host.masterId, '/state', 'Bob', 'orchestrator')

    // Bob masks every inherited/preset execution tool; the two memory searches are the exception.
    expect(allows.get(host.masterId)).toEqual(MEMORY_TOOLS)
    const guard = guards.get(host.masterId)!
    for (const name of MEMORY_TOOLS) expect(guard({ name }), name).toBeUndefined()
    for (const name of ['bash', 'pwsh', 'read', 'write', 'edit', 'web_search', 'skill']) expect(guard({ name }), name).toMatch(/^Bob has no execution tools/)
    sessions.dispose()
  })

  it('keeps both memory tools away from a worker', async () => {
    const { sessions, allows, guards } = harness()
    await sessions.ensure('worker-t1', '/srv/work', 'Worker', 'worker')

    const allow = allows.get('worker-t1')!
    for (const name of MEMORY_TOOLS) expect(allow, name).not.toContain(name)
    // The worker keeps its real work tools.
    expect(allow).toEqual(expect.arrayContaining(['bash', 'read', 'write', 'edit', 'web_search']))
    // Its guard is about the ticket, not the tool: a live ticket leaves `bash` runnable.
    expect(guards.get('worker-t1')!({ name: 'bash' })).toBeUndefined()
    sessions.dispose()
  })
})
