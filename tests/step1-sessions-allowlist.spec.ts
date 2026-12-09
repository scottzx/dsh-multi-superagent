/**
 * 1ACP Step 1 consolidation: the frozen coordinator-tool contract between this plugin and `oneagents-acp`.
 *
 * A resident superagent Session owns no execution tool. What it may call is its org/group tools, the inherited
 * cross-store memory search, and 1ACP's own Layer A and Layer B coordinator tools — which `oneagents-acp` registers on
 * the very same `ctx.tools`, so this plugin must not register a proxy of them. These tests pin the two frozen name
 * arrays, the allow-list and guard a specialist Session gets, the automatic `session_bind` on provisioning, and the
 * tool surface the ACP MCP endpoint lists (the same builder the native Session registers).
 */
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AcpMcpServer } from '../src/app/acp-mcp.ts'
import { ONEAGENTS_LAYER_A_TOOLS, ONEAGENTS_LAYER_B_TOOLS, Sessions, superagentToolRefusal,
  type SessionsHost } from '../src/app/sessions.ts'
import { superagentTools, type SuperagentToolsHost } from '../src/app/tools/superagent.ts'
import { tool } from '../src/app/tools/tool.ts'
import type { Superagent } from '../src/core/index.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

/** The two tdai-memory search tools, the only inherited tools a specialist also keeps. */
const MEMORY_TOOLS = ['tdai_memory_search', 'tdai_conversation_search']
/** Local execution: a resident specialist dispatches this work instead of doing it. */
const EXECUTION_TOOLS = ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch', 'skill']
/** The org/group tools the plugin itself builds for a specialist (`src/app/tools/superagent.ts`). */
const GROUP_TOOLS = ['superagent_team_report', 'superagent_team_message', 'superagent_team_read', 'superagent_team_add_member',
  'superagent_team_remove_member', 'superagent_team_spawn_subagent', 'superagent_team_propose', 'superagent_team_dispatch']
/** Proxy tools Step 1 retired: 1ACP's Layer A/B tools replaced them, so a surface that still lists one is stale. */
const RETIRED_TOOLS = ['superagent_delegate', 'superagent_ticket_inspect', 'superagent_ticket_approve',
  'superagent_ticket_reopen', 'superagent_ticket_stop_or_escalate', 'superagent_targets', 'superagent_exemplar_capture',
  'superagent_exemplar_recall', 'superagent_companion_note']

const alice: Superagent = { id: 'alice', name: 'Alice', role: 'specialist', createdAt: '' }

interface AgentFake { id: string; status: string; ctx: Context; session: { id: string; header: object; snapshotEvents: () => [] } }

/**
 * A Session harness that records each Session's `restrict` allow-list, its guard, and the tools registered on it, as
 * DSH would apply them. The inherited surface is a real pool: `tools.get` answers only for a name it holds.
 */
function harness(options: { bindSession?: (sessionId: string) => Promise<void> } = {}) {
  const allows = new Map<string, string[]>()
  const guards = new Map<string, (execution: { name: string }) => string | undefined>()
  const registered = new Map<string, string[]>()
  const agents = new Map<string, AgentFake>()
  // Everything 1ACP and the profile expose to a Session: the coordinator tools, memory, and the execution tools the
  // allow-list has to hide.
  const pool = [...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS, ...EXECUTION_TOOLS]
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
        get: (name: string, scope?: object) => (scope === preset || scope === undefined) && pool.includes(name) ? { name } : undefined,
        register: (definition: { name: string }) => {
          registered.set(sessionId, [...registered.get(sessionId) ?? [], definition.name])
          return () => {}
        },
        restrict: (rule: { allow: string[] }) => {
          const unknown = rule.allow.filter(name => !pool.includes(name))
          // DSH's real restrict() refuses an unknown global tool name; fail the same way here.
          if (unknown.length > 0) throw new Error(`tools.restrict() names unknown tool ${unknown.join(', ')}`)
          allows.set(sessionId, rule.allow)
          return () => {}
        },
        guard: (check: (execution: { name: string }) => string | undefined) => { guards.set(sessionId, check); return () => {} },
      })
      agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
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
  const bindSession = vi.fn(options.bindSession ?? (async () => {}))
  const host = {
    context: ctx,
    workingDirectory,
    store: {
      tickets: { get: () => undefined, list: () => [] },
      settings: () => ({ eval: { model: null }, executor: { model: null } }),
      team: {
        superagents: { get: (id: string) => id === alice.id ? alice : undefined, list: () => [alice] },
        teams: { list: () => [] },
        tasks: { list: () => [] },
      },
      get: () => undefined, set: () => {}, keys: () => [],
    },
    prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => { throw new Error('unused') },
      compose: () => '', skills: () => [] },
    effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    masterId: 'master', lifetime: new AbortController().signal, closing: () => false,
    bindSession,
    // A specialist registers its org/group tools exactly as `Runtime.specialistTools` hands them over.
    tools: (_agent: unknown, target: { superagent?: Superagent }) => target.superagent
      ? GROUP_TOOLS.slice(0, 2).map(name => tool({ name, description: `${name} for the group`, schema: z.object({}).strict(),
        execute: async () => ({ ok: true }) }))
      : [],
  } as unknown as SessionsHost
  return { sessions: new Sessions(host), host, ctx, allows, guards, registered, bindSession }
}

describe('the frozen 1ACP Step 1 coordinator allow-lists', () => {
  it('names Layer A and Layer B exactly, in order, so a rename in either plugin fails here', () => {
    // These two arrays are the contract `oneagents-acp` registers against; nothing here may be renamed silently.
    expect(ONEAGENTS_LAYER_A_TOOLS).toEqual(['session_identity', 'session_bind', 'conversation_send', 'conversation_reply',
      'conversation_inbox', 'role_rules_get'])
    expect(ONEAGENTS_LAYER_B_TOOLS).toEqual(['task_dispatch', 'task_get', 'task_list', 'task_continue', 'task_cancel',
      'task_review', 'approval_list', 'approval_answer', 'target_list', 'exemplar_capture', 'telemetry_read'])
    expect(ONEAGENTS_LAYER_A_TOOLS).toHaveLength(6)
    expect(ONEAGENTS_LAYER_B_TOOLS).toHaveLength(11)
  })
})

describe('the tool allow-list of a resident superagent Session', () => {
  it('keeps the memory search and both coordinator layers, and hides every execution tool', async () => {
    const { sessions, allows } = harness()
    await sessions.ensure('superagent-alice', '/state/superagents/alice', 'Alice', 'superagent')
    // The order is the one `inheritedSuperagentTools` documents: memory, then Layer A, then Layer B.
    expect(allows.get('superagent-alice')).toEqual([...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS])
    // Named one by one as well, so a missing entry is reported with the tool that went missing.
    for (const name of [...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]) {
      expect(allows.get('superagent-alice'), name).toContain(name)
    }
    for (const name of EXECUTION_TOOLS) expect(allows.get('superagent-alice'), name).not.toContain(name)
    sessions.dispose()
  })

  it('refuses every execution tool in the guard, and allows both layers and the group tools', async () => {
    const { sessions, guards, registered } = harness()
    await sessions.ensure('superagent-alice', '/state/superagents/alice', 'Alice', 'superagent')
    const guard = guards.get('superagent-alice')!
    // The refusals: local execution and research go to a dispatched worker.
    for (const name of EXECUTION_TOOLS) {
      const refusal = guard({ name })
      expect(refusal, name).toBeTypeOf('string')
      expect(refusal, name).toContain('task_dispatch')
      expect(refusal, name).toMatch(/dispatch/i)
      expect(refusal, name).toMatch(/delegat|worker/)
    }
    // The allowances: everything the Session has, whether this plugin registered it or 1ACP did.
    for (const name of [...GROUP_TOOLS, ...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]) {
      expect(guard({ name }), name).toBeUndefined()
    }
    // The tools the Session registered for the group are the ones the guard also allows by name.
    expect(registered.get('superagent-alice')).toEqual(GROUP_TOOLS.slice(0, 2))
    for (const name of registered.get('superagent-alice')!) expect(guard({ name }), name).toBeUndefined()
    sessions.dispose()
  })

  it('answers the shared refusal from SUPERAGENT_TOOL_SET, which the ACP endpoint also runs', () => {
    const { host } = harness()
    const store = host.store as unknown as Parameters<typeof superagentToolRefusal>[0]
    // Every Layer A and Layer B name is a coordinator tool: no working task is needed to call one.
    for (const name of [...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]) {
      expect(superagentToolRefusal(store, 'alice', name), name).toBeUndefined()
    }
    // Anything else is refused by name, before it runs, with the dispatch instruction.
    expect(superagentToolRefusal(store, 'alice', 'bash')).toContain('task_dispatch')
    expect(superagentToolRefusal(store, 'alice', 'skill')).toContain('task_dispatch')
  })
})

describe('the automatic session_bind of a resident specialist', () => {
  it('binds the Session once when it is provisioned, and never for the orchestrator or a companion', async () => {
    const { sessions, host, bindSession } = harness()
    await sessions.ensure('superagent-alice', '/state/superagents/alice', 'Alice', 'superagent')
    expect(bindSession).toHaveBeenCalledTimes(1)
    expect(bindSession).toHaveBeenCalledWith('superagent-alice')
    // Nothing else binds: the main Session and a companion are not Workbench routing targets.
    await sessions.ensure(host.masterId, '/state', 'Bob', 'orchestrator')
    await sessions.ensure('superagent-companion-alice', '/state/superagents/alice', 'Alice companion', 'companion')
    expect(bindSession).toHaveBeenCalledTimes(1)
    sessions.dispose()
  })

  it('keeps provisioning successful when the bind fails, and warns instead of throwing', async () => {
    const { sessions, ctx, bindSession } = harness({ bindSession: async () => { throw new Error('gateway down') } })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    // A failed bind never breaks provision: the Session is still created, decorated and returned.
    const agent = await sessions.ensure('superagent-alice', '/state/superagents/alice', 'Alice', 'superagent')
    expect(agent.id).toBe('superagent-alice')
    expect(bindSession).toHaveBeenCalledTimes(1)
    // The rejection is logged on a later microtask, never rethrown into provisioning.
    for (let tick = 0; tick < 5; tick++) await Promise.resolve()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]!.join(' ')).toContain('could not bind superagent session')
    expect(warn.mock.calls[0]!.join(' ')).toContain('gateway down')
    warn.mockRestore()
    sessions.dispose()
  })
})

describe('the tool surface of an ACP MCP endpoint', () => {
  /** The builder `Runtime.specialistTools` uses, with no engine: only the definitions are under test here. */
  function surface(allowGroupCreation?: boolean) {
    return superagentTools({ engine: {} as unknown as SuperagentToolsHost['engine'],
      store: { team: {} } as unknown as SuperagentToolsHost['store'], superagent: alice,
      ...allowGroupCreation === undefined ? {} : { allowGroupCreation } })
  }

  it('is exactly the org/group set, with no retired proxy and no Layer A/B duplicate', () => {
    const names = surface().map(item => item.name)
    expect(names.slice().sort()).toEqual(GROUP_TOOLS.slice().sort())
    expect(names).toHaveLength(8)
    // 1ACP registers the Layer A and Layer B tools itself; a duplicate here would collide on `ctx.tools`.
    for (const name of [...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]) expect(names, name).not.toContain(name)
    // The proxies Step 1 retired stay retired.
    for (const name of RETIRED_TOOLS) expect(names, name).not.toContain(name)
    // Group creation stays reserved to the lead unless the host explicitly allows it.
    expect(names, 'superagent_team_create_group').not.toContain('superagent_team_create_group')
    expect(surface(true).map(item => item.name).sort()).toEqual([...GROUP_TOOLS, 'superagent_team_create_group'].sort())
  })

  it('lists that same surface over tools/list, and no retired proxy tool', async () => {
    const roster: Superagent[] = [alice]
    const server = new AcpMcpServer({ superagents: () => roster, port: () => 4321, toolsFor: () => surface() })
    const headers = { authorization: `Bearer ${server.token('superagent-alice')}`, 'x-superagent-session': 'superagent-alice',
      'content-type': 'application/json' }
    let status = 0, text = ''
    const req = { method: 'POST', url: '/orchestrator/mcp', headers, socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) } }
    const res = { writeHead: (code: number) => { status = code }, end: (data?: string) => { text = data ?? '' },
      on: () => {} }
    await server.handle(req as never, res as never)
    expect(status).toBe(200)
    const body = JSON.parse(text) as { result: { tools: { name: string; description: string }[] } }
    const names = body.result.tools.map(item => item.name)
    expect(names.slice().sort()).toEqual(GROUP_TOOLS.slice().sort())
    for (const name of [...RETIRED_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]) {
      expect(names, name).not.toContain(name)
    }
    for (const item of body.result.tools) expect(item.description.length, item.name).toBeGreaterThan(0)
  })
})
