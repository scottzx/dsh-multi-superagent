/**
 * Stage 1 Session isolation: the frozen 1ACP coordinator contract, Bob/Alice/PM/non-PM allow-lists and guards, automatic
 * Workbench binding/declaration, the non-PM tool builder, and the late-oneagents-acp refresh seam.
 */
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AcpMcpServer } from '../src/app/acp-mcp.ts'
import { ONEAGENTS_LAYER_A_TOOLS, ONEAGENTS_LAYER_B_TOOLS, PERSON_PRESET, Sessions, superagentToolRefusal,
  type SessionsHost } from '../src/app/sessions.ts'
import { superagentTools, type SuperagentToolsHost } from '../src/app/tools/superagent.ts'
import { tool } from '../src/app/tools/tool.ts'
import { sessionWorkingDirectory, superagentSessionCapabilities, type SessionCapabilities, type Superagent } from '../src/core/index.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

const MEMORY_TOOLS = ['tdai_memory_search', 'tdai_conversation_search']
const LOCAL_TOOLS = ['bash', 'pwsh', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'web_search', 'web_fetch', 'skill',
  'job_output', 'job_list', 'job_kill', 'subagent', 'plugin_manager']
const EXECUTION_TOOLS = LOCAL_TOOLS
const GROUP_TOOLS = ['superagent_team_add_member', 'superagent_team_remove_member', 'superagent_team_spawn_subagent']
const WORKSPACE_READ_TOOLS = ['superagent_workspace_tree', 'superagent_workspace_read']
const ALICE_GROUP_TOOLS = GROUP_TOOLS.filter(name => name !== 'superagent_team_spawn_subagent')
const NON_PM_GROUP_TOOLS: string[] = []
const RETIRED_TOOLS = ['superagent_delegate', 'superagent_ticket_inspect', 'superagent_ticket_approve',
  'superagent_ticket_reopen', 'superagent_ticket_stop_or_escalate', 'superagent_targets', 'superagent_exemplar_capture',
  'superagent_exemplar_recall', 'superagent_companion_note']

const alice: Superagent = { id: 'alice', name: 'Alice', role: 'specialist', createdAt: '' }
const worker = (stateDir: string): Superagent => ({ id: 'worker', name: 'Worker', role: 'specialist', layer: 'specialist', level: 2,
  sessionCapabilities: { pm: false, resident: true, homeCwd: join(stateDir, 'project') }, createdAt: '' })

interface AgentFake { id: string; status: string; ctx: Context; session: { id: string; header: object; snapshotEvents: () => [] } }
const cleanup: string[] = []
afterEach(() => { for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true }) })

/** A Session harness with a real inherited-tool pool and the same plugin tool builder Runtime uses. */
function harness(options: {
  roster?: Superagent[]
  pool?: string[]
  bindSession?: (sessionId: string, capabilities: SessionCapabilities) => Promise<void>
  allowGroupCreation?: boolean
  executorModel?: { provider: string; model: string }
  /** Makes `restrict()` refuse the lists this returns true for, as a registry that names an unknown tool does. */
  restrictRefuses?: (allow: readonly string[]) => boolean
  archivedSessionIds?: string[]
} = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'sessions-allowlist-'))
  cleanup.push(stateDir)
  const roster = options.roster ?? [alice]
  const pool = [...options.pool ?? [...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS, ...EXECUTION_TOOLS]]
  const allows = new Map<string, string[]>()
  const guards = new Map<string, (execution: { name: string; arguments?: unknown }) => string | undefined>()
  const registered = new Map<string, string[]>()
  const restrictionReleases = new Map<string, number>()
  /** How often each Session's mask was applied, so a test can see that a refresh does not repeat itself. */
  const restrictCalls = new Map<string, number>()
  const presets = new Map<string, string>()
  const promptSections = new Map<string, string>()
  const permissionSet = vi.fn()
  const resolveCallConfig = vi.fn(async (value: unknown) => value)
  const agents = new Map<string, AgentFake>()
  const ctx = new Context()
  const workingDirectory = workingDirectoryFake()
  const workspaceCreate = vi.fn(async (cwd: string) => ({ id: cwd }))
  const controller = {
    create: vi.fn(async ({ sessionId, workspaceId, agentPreset }: { sessionId: string; workspaceId: string; agentPreset: string }) => {
      if (agents.has(sessionId)) return
      presets.set(sessionId, agentPreset)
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
          if (unknown.length > 0) throw new Error(`tools.restrict() names unknown tool ${unknown.join(', ')}`)
          if (options.restrictRefuses?.(rule.allow)) throw new Error('tools.restrict() refused this list')
          allows.set(sessionId, rule.allow)
          restrictCalls.set(sessionId, (restrictCalls.get(sessionId) ?? 0) + 1)
          // DSH announces every change of the tool set, so a listener that refreshes an allow-list sees its own write.
          ctx.emit('tools/change')
          return () => { restrictionReleases.set(sessionId, (restrictionReleases.get(sessionId) ?? 0) + 1); ctx.emit('tools/change') }
        },
        guard: (check: (execution: { name: string; arguments?: unknown }) => string | undefined) => { guards.set(sessionId, check); return () => {} },
      })
      agentCtx.reflect.provide('systemPrompt', { section: (section: { name: string }) => {
        promptSections.set(sessionId, section.name)
        return () => {}
      } })
      const session = { id: sessionId, header: {}, snapshotEvents: () => [] as [] }
      const agent = { id: sessionId, status: 'idle', ctx: agentCtx, session }
      bindScopeParent(agent, preset)
      agents.set(sessionId, agent)
    }),
    resolveAgent: vi.fn(async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    rename: vi.fn(async () => {}),
  }
  ctx.reflect.provide('sessionController', controller)
  ctx.reflect.provide('agents', agents)
  const archivedSessionIds = [...options.archivedSessionIds ?? []]
  const unarchiveSession = vi.fn(async (sessionId: string) => {
    const idx = archivedSessionIds.indexOf(sessionId)
    if (idx >= 0) archivedSessionIds.splice(idx, 1)
  })
  ctx.reflect.provide('workspaceRegistry', {
    create: workspaceCreate,
    get archivedSessionIds() { return archivedSessionIds },
    unarchiveSession,
  })
  ctx.reflect.provide('permissionPresets', { set: permissionSet })
  ctx.reflect.provide('llm', { resolveCallConfig })
  const store = {
    tickets: { get: () => undefined, list: () => [] },
    settings: () => ({ eval: { model: null }, executor: { model: options.executorModel ?? null } }),
    team: {
      superagents: { get: (id: string) => roster.find(member => member.id === id), list: () => roster },
      teams: { list: () => [] },
      tasks: { list: () => [] },
    },
    get: () => undefined, set: () => {}, keys: () => [],
  }
  const bindSession = vi.fn(options.bindSession ?? (async () => {}))
  const host = {
    context: ctx,
    workingDirectory,
    stateDir,
    store,
    prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => { throw new Error('unused') },
      compose: () => '', skills: () => [] },
    effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    masterId: 'master', businessSessionId: () => 'superagent-alice', lifetime: new AbortController().signal, closing: () => false,
    bindSession,
    tools: (_agent: unknown, target: { superagent?: Superagent }) => {
      if (!target.superagent) return ['orchestrator_read', 'orchestrator_settings_save', 'orchestrator_prompts_save',
        'organization_promote_workspace', 'organization_refresh_card', 'organization_consolidate', 'lead_team_create'].map(name => tool({ name,
        description: `${name} for Bob`, schema: z.object({}).strict(), execute: async () => ({ ok: true }) }))
      const tools = superagentTools({ engine: {} as unknown as SuperagentToolsHost['engine'],
        rooms: { sync: async team => team, removeMember: async () => { throw new Error('unused') } }, superagent: target.superagent,
        ...options.allowGroupCreation === undefined ? {} : { allowGroupCreation: options.allowGroupCreation } })
      return target.superagent.id === 'alice'
        ? [...tools, tool({ name: 'orchestrator_route', description: 'Alice business routing', schema: z.object({}).strict(), execute: async () => ({ ok: true }) })]
        : tools
    },
  } as unknown as SessionsHost
  /** Registers global tools the way the late 1ACP plugin does, and announces the change the registry emits. */
  const registerGlobal = (...names: string[]) => {
    pool.push(...names)
    ctx.emit('tools/change')
  }
  return { sessions: new Sessions(host), host, ctx, stateDir, roster, pool, allows, guards, registered,
    restrictionReleases, restrictCalls, registerGlobal, bindSession, workspaceCreate, unarchiveSession, archivedSessionIds,
    presets, promptSections, permissionSet, resolveCallConfig }
}

describe('the frozen 1ACP Step 1 coordinator allow-lists', () => {
  it('names Layer A and Layer B exactly, in order, so a rename in either plugin fails here', () => {
    expect(ONEAGENTS_LAYER_A_TOOLS).toEqual(['session_identity', 'session_bind', 'conversation_send', 'conversation_reply',
      'conversation_inbox', 'role_rules_get', 'room_create', 'room_members', 'room_post', 'room_history'])
    expect(ONEAGENTS_LAYER_B_TOOLS).toEqual(['task_dispatch', 'task_get', 'task_list', 'task_continue', 'task_cancel',
      'task_review', 'approval_list', 'approval_answer', 'target_list', 'exemplar_capture', 'telemetry_read', 'todo_list', 'todo_update'])
    expect(ONEAGENTS_LAYER_A_TOOLS).toHaveLength(10)
    expect(ONEAGENTS_LAYER_B_TOOLS).toHaveLength(13)
  })
})

describe('Bob, Alice, PM, and non-PM Session surfaces', () => {
  it('gives Bob memory plus Layer A and bounded file tools, never Layer B, while allowing own organization tools', async () => {
    const { sessions, host, stateDir, allows, guards, registered, bindSession } = harness()
    await sessions.ensure(host.masterId, stateDir, 'Bob', 'orchestrator')
    expect(new Set(allows.get(host.masterId))).toEqual(new Set([...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, 'read', 'write', 'edit', 'glob', 'grep']))
    const bobOwn = ['orchestrator_read', 'orchestrator_settings_save', 'orchestrator_prompts_save',
      'organization_promote_workspace', 'organization_refresh_card', 'organization_consolidate', 'lead_team_create']
    expect(registered.get(host.masterId)).toEqual(bobOwn)
    const guard = guards.get(host.masterId)!
    for (const name of [...bobOwn, 'read', 'glob', 'grep', ...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS]) {
      expect(guard({ name }), name).toBeUndefined()
    }
    // Bob's write/edit tools require paths inside stateDir or a `<project>/.1agents/roles/<id>/...` directory.
    expect(guard({ name: 'write', arguments: { file_path: join(stateDir, 'org.md') } })).toBeUndefined()
    expect(guard({ name: 'edit', arguments: { path: join(stateDir, '.1agents', 'roles', 'alice', 'AGENTS.md') } })).toBeUndefined()
    expect(guard({ name: 'write', arguments: { file_path: '/project/.1agents/roles/pm/AGENTS.md' } })).toBeUndefined()
    expect(guard({ name: 'edit', arguments: { path: '/project/.1agents/roles/pm/tdai-memory/durable.md' } })).toBeUndefined()
    // Ordinary project source files, `..` traversal, and missing paths are refused fail-closed.
    expect(guard({ name: 'write' })).toMatch(/organization files/)
    expect(guard({ name: 'write', arguments: { file_path: '/project/src/index.ts' } })).toMatch(/organization files/)
    expect(guard({ name: 'edit', arguments: { path: '/project/src/index.ts' } })).toMatch(/organization files/)
    expect(guard({ name: 'write', arguments: { file_path: '/project/.1agents/roles/pm/../../../src/index.ts' } })).toMatch(/organization files/)
    expect(guard({ name: 'edit', arguments: { file_path: '../outside/index.ts' } })).toMatch(/organization files/)
    // Database files in stateDir root and symlink escapes out of stateDir are also refused.
    for (const dbFile of ['orchestrator.sqlite', 'orchestrator.sqlite-wal', 'orchestrator.sqlite-shm', 'orchestrator.sqlite-journal']) {
      expect(guard({ name: 'write', arguments: { file_path: join(stateDir, dbFile) } }), dbFile).toMatch(/organization files/)
    }
    const outside = mkdtempSync(join(tmpdir(), 'sessions-outside-'))
    cleanup.push(outside)
    symlinkSync(outside, join(stateDir, 'escape-link'))
    expect(guard({ name: 'write', arguments: { file_path: join(stateDir, 'escape-link', 'index.ts') } })).toMatch(/organization files/)
    for (const name of ['orchestrator_route', ...ONEAGENTS_LAYER_B_TOOLS, ...EXECUTION_TOOLS.filter(name => !['read', 'write', 'edit', 'glob', 'grep'].includes(name))]) {
      expect(guard({ name }), name).toMatch(/Bob only builds the organization/)
    }
    expect(bindSession).toHaveBeenCalledWith(host.masterId,
      { pm: false, resident: true, homeCwd: stateDir, roleKind: 'bob', roleId: host.masterId })
    sessions.dispose()
  })

  it('gives Alice PM coordination and business tools, but no spawn/hiring or local execution', async () => {
    const { sessions, stateDir, allows, guards, registered, bindSession } = harness()
    await sessions.ensure('superagent-alice', sessionWorkingDirectory(alice, stateDir), 'Alice', 'superagent')
    expect(new Set(allows.get('superagent-alice'))).toEqual(new Set([...MEMORY_TOOLS, 'web_fetch', 'skill', ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]))
    expect(registered.get('superagent-alice')).toEqual([...ALICE_GROUP_TOOLS, ...WORKSPACE_READ_TOOLS, 'orchestrator_route'])
    const guard = guards.get('superagent-alice')!
    for (const name of [...ALICE_GROUP_TOOLS, ...WORKSPACE_READ_TOOLS, 'orchestrator_route', ...MEMORY_TOOLS, 'web_fetch', 'skill', ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]) {
      expect(guard({ name }), name).toBeUndefined()
    }
    expect(guard({ name: 'superagent_team_spawn_subagent' })).toMatch(/Bob handles hiring/)
    for (const name of LOCAL_TOOLS.filter(tool => tool !== 'web_fetch' && tool !== 'skill')) expect(guard({ name }), name).toContain('capability-pack')
    expect(bindSession).toHaveBeenCalledWith('superagent-alice', superagentSessionCapabilities(alice, stateDir))
    sessions.dispose()
  })

  it('gives an ordinary PM memory plus both coordinator layers and the spawning organization tool, with no local execution', async () => {
    const { sessions, stateDir, allows, guards, registered } = harness({ roster: [{ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' }] })
    await sessions.ensure('superagent-pm', sessionWorkingDirectory({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' }, stateDir), 'PM', 'superagent')
    expect(new Set(allows.get('superagent-pm'))).toEqual(new Set([...MEMORY_TOOLS, 'web_fetch', 'skill', ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]))
    expect(registered.get('superagent-pm')).toEqual(['superagent_team_add_member', 'superagent_team_spawn_subagent', 'superagent_team_remove_member', ...WORKSPACE_READ_TOOLS])
    const guard = guards.get('superagent-pm')!
    for (const name of [...GROUP_TOOLS, ...WORKSPACE_READ_TOOLS, ...MEMORY_TOOLS, 'web_fetch', 'skill', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit', ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]) {
      expect(guard({ name }), name).toBeUndefined()
    }
    sessions.dispose()
  })

  it('gives a default custom specialist memory and Layer A only, no own team tools, and explicit toolPolicy refusals', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sessions-worker-'))
    cleanup.push(root)
    const member = worker(root)
    const { sessions, allows, guards, registered, bindSession } = harness({ roster: [member] })
    await sessions.ensure('superagent-worker', sessionWorkingDirectory(member, root), 'Worker', 'superagent')
    expect(new Set(allows.get('superagent-worker'))).toEqual(new Set([...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS]))
    expect(registered.get('superagent-worker')).toBeUndefined()
    const guard = guards.get('superagent-worker')!
    for (const name of [...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS]) {
      expect(guard({ name }), name).toBeUndefined()
    }
    for (const name of [...LOCAL_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS, ...WORKSPACE_READ_TOOLS]) {
      expect(guard({ name }), name).toMatch(/toolPolicy/)
      expect(allows.get('superagent-worker'), name).not.toContain(name)
    }
    for (const name of GROUP_TOOLS.filter(name => !NON_PM_GROUP_TOOLS.includes(name))) expect(guard({ name }), name).toMatch(/toolPolicy/)
    expect(bindSession).toHaveBeenCalledWith('superagent-worker', superagentSessionCapabilities(member, root))
    sessions.dispose()
  })

  it('gives a filesystem=read specialist the workspace read-only tools alongside inherited host read tools', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sessions-architect-'))
    cleanup.push(root)
    const architect: Superagent = {
      id: 'arch', name: 'Architect', role: 'specialist', layer: 'specialist', roleKind: 'architect', level: 2,
      sessionCapabilities: { pm: false, resident: true, homeCwd: join(root, 'project') }, createdAt: '',
    }
    const { sessions, allows, guards, registered } = harness({ roster: [architect] })
    await sessions.ensure('superagent-arch', sessionWorkingDirectory(architect, root), 'Architect', 'superagent')
    expect(registered.get('superagent-arch')).toEqual(WORKSPACE_READ_TOOLS)
    for (const name of WORKSPACE_READ_TOOLS) {
      expect(allows.get('superagent-arch'), name).not.toContain(name)
      expect(guards.get('superagent-arch')!({ name }), name).toBeUndefined()
    }
    sessions.dispose()
  })

  it('selects the shared guard set by layer and still fails closed for a disabled or missing member', () => {
    const root = mkdtempSync(join(tmpdir(), 'sessions-worker-'))
    cleanup.push(root)
    const { host } = harness({ roster: [alice, worker(root)] })
    const store = host.store as unknown as Parameters<typeof superagentToolRefusal>[0]
    for (const name of [...ALICE_GROUP_TOOLS, ...WORKSPACE_READ_TOOLS, 'orchestrator_route', ...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]) {
      expect(superagentToolRefusal(store, 'alice', name), name).toBeUndefined()
    }
    expect(superagentToolRefusal(store, 'alice', 'superagent_team_spawn_subagent')).toMatch(/Bob handles hiring/)
    expect(superagentToolRefusal(store, 'alice', 'bash')).toContain('capability-pack')
    for (const name of [...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS]) {
      expect(superagentToolRefusal(store, 'worker', name), name).toBeUndefined()
    }
    for (const name of [...LOCAL_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS, ...WORKSPACE_READ_TOOLS]) expect(superagentToolRefusal(store, 'worker', name), name).toMatch(/toolPolicy/)
    expect(superagentToolRefusal(store, 'nobody', 'read')).toMatch(/disabled/)
  })
})

describe('the plugin-owned group tool builder', () => {
  const surface = (superagent: Superagent, allowGroupCreation?: boolean) => superagentTools({
    engine: {} as unknown as SuperagentToolsHost['engine'], rooms: { sync: async team => team, removeMember: async () => { throw new Error('unused') } },
    superagent, ...allowGroupCreation === undefined ? {} : { allowGroupCreation },
  }).map(item => item.name)

  it('keeps Alice\'s PM surface without spawning, while ordinary PMs keep it', () => {
    expect(surface(alice).sort()).toEqual([...ALICE_GROUP_TOOLS, ...WORKSPACE_READ_TOOLS].sort())
    expect(surface(alice, true).sort()).toEqual([...ALICE_GROUP_TOOLS, ...WORKSPACE_READ_TOOLS, 'superagent_team_create_group'].sort())
    expect(surface({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' }).sort()).toEqual([...GROUP_TOOLS, ...WORKSPACE_READ_TOOLS].sort())
    for (const name of [...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS, ...RETIRED_TOOLS]) {
      expect(surface(alice), name).not.toContain(name)
    }
  })

  it('gives a non-PM no plugin-owned team tools, even when group creation is enabled', () => {
    const member = worker('/state')
    expect(surface(member).sort()).toEqual(NON_PM_GROUP_TOOLS.slice().sort())
    expect(surface(member, true).sort()).toEqual(NON_PM_GROUP_TOOLS.slice().sort())
  })

  it('lists the same Alice surface without spawning over ACP MCP tools/list', async () => {
    const server = new AcpMcpServer({ superagents: () => [alice], port: () => 4321, toolsFor: member => superagentTools({
      engine: {} as unknown as SuperagentToolsHost['engine'], rooms: { sync: async team => team, removeMember: async () => { throw new Error('unused') } }, superagent: member }) })
    const headers = { authorization: `Bearer ${server.token('superagent-alice')}`, 'x-superagent-session': 'superagent-alice',
      'content-type': 'application/json' }
    let status = 0, text = ''
    const req = { method: 'POST', url: '/orchestrator/mcp', headers, socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) } }
    const res = { writeHead: (code: number) => { status = code }, end: (data?: string) => { text = data ?? '' }, on: () => {} }
    await server.handle(req as never, res as never)
    expect(status).toBe(200)
    const names = (JSON.parse(text) as { result: { tools: { name: string }[] } }).result.tools.map(item => item.name)
    expect(names.sort()).toEqual([...ALICE_GROUP_TOOLS, ...WORKSPACE_READ_TOOLS].sort())
  })
})

describe('automatic Workbench binding and role directories', () => {
  it('binds Bob as a non-PM and binds PM/non-PM roster roles, never a legacy companion log', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sessions-worker-'))
    cleanup.push(root)
    const member = worker(root)
    const { sessions, host, stateDir, bindSession } = harness({ roster: [alice, member] })
    await sessions.ensure(host.masterId, stateDir, 'Bob', 'orchestrator')
    await sessions.ensure('superagent-alice', sessionWorkingDirectory(alice, stateDir), 'Alice', 'superagent')
    await sessions.ensure('superagent-worker', sessionWorkingDirectory(member, stateDir), 'Worker', 'superagent')
    await sessions.ensure('superagent-companion-alice', sessionWorkingDirectory(alice, stateDir), 'Legacy companion', 'superagent')
    expect(bindSession.mock.calls).toEqual([
      [host.masterId, { pm: false, resident: true, homeCwd: stateDir, roleKind: 'bob', roleId: host.masterId }],
      ['superagent-alice', superagentSessionCapabilities(alice, stateDir)],
      ['superagent-worker', superagentSessionCapabilities(member, stateDir)],
    ])
    sessions.dispose()
  })

  it('awaits the bind/declaration attempt for both PM and non-PM roles', async () => {
    for (const role of ['pm', 'non-pm'] as const) {
      let release!: () => void
      const pending = new Promise<void>(resolve => { release = resolve })
      const root = mkdtempSync(join(tmpdir(), 'sessions-worker-'))
      cleanup.push(root)
      const member = role === 'pm' ? alice : worker(root)
      const fixture = harness({ roster: [member], bindSession: () => pending })
      let done = false
      const ensuring = fixture.sessions.ensure(`superagent-${member.id}`, sessionWorkingDirectory(member, fixture.stateDir), member.name, 'superagent')
        .then(() => { done = true })
      await vi.waitFor(() => expect(fixture.bindSession).toHaveBeenCalledTimes(1))
      expect(done).toBe(false)
      release()
      await ensuring
      fixture.sessions.dispose()
    }
  })

  it('keeps provisioning successful when binding/declaration fails, and warns instead of throwing', async () => {
    const { sessions, ctx, stateDir, bindSession } = harness({ bindSession: async () => { throw new Error('gateway down') } })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const agent = await sessions.ensure('superagent-alice', sessionWorkingDirectory(alice, stateDir), 'Alice', 'superagent')
    expect(agent.id).toBe('superagent-alice')
    expect(bindSession).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]).toContain('superagent')
    expect(warn.mock.calls[0]).toContain('superagent-alice')
    expect(warn.mock.calls[0]!.join(' ')).toContain('gateway down')
    warn.mockRestore()
    sessions.dispose()
  })

  it('passes an already provisioned cwd to DSH when creating the Session', async () => {
    const { sessions, stateDir, workspaceCreate } = harness()
    const cwd = join(stateDir, 'project', '.1agents', 'roles', 'alice')
    // Profiles/Runtime provision role directories before Sessions.ensure; DSH still receives that exact existing cwd.
    mkdirSync(cwd, { recursive: true })
    await sessions.ensure('superagent-alice', cwd, 'Alice', 'superagent')
    expect(existsSync(cwd)).toBe(true)
    expect(workspaceCreate).toHaveBeenCalledWith(cwd)
    sessions.dispose()
  })

  it('releases the old restrict mask when a promoted Session is released', async () => {
    const { sessions, stateDir, restrictionReleases } = harness()
    await sessions.ensure('superagent-alice', sessionWorkingDirectory(alice, stateDir), 'Alice', 'superagent')
    sessions.releaseById('superagent-alice')
    expect(restrictionReleases.get('superagent-alice')).toBe(1)
    sessions.dispose()
    expect(restrictionReleases.get('superagent-alice')).toBe(1)
  })
})

describe('inert person seat', () => {
  it('uses the person preset, skips model/permission/bind/prompt/tools, and refuses model turns', async () => {
    const { sessions, host, stateDir, allows, guards, registered, bindSession, presets, promptSections,
      permissionSet, resolveCallConfig } = harness({ executorModel: { provider: 'test', model: 'model' } })
    const personId = 'person-seat'
    const agent = await sessions.ensurePersonSeat(personId, stateDir)
    expect(agent.id).toBe(personId)
    expect(presets.get(personId)).toBe(PERSON_PRESET)
    expect(resolveCallConfig).not.toHaveBeenCalled()
    expect(permissionSet).not.toHaveBeenCalled()
    expect(bindSession).not.toHaveBeenCalled()
    expect(allows.get(personId)).toEqual([])
    expect(guards.get(personId)!({ name: 'bash' })).toMatch(/person seat is inert/)
    expect(guards.get(personId)!({ name: 'room_post' })).toMatch(/person seat is inert/)
    expect(registered.get(personId)).toBeUndefined()
    expect(promptSections.get(personId)).toBeUndefined()
    expect(host.masterId).not.toBe(personId)
    await expect(sessions.prompt(personId, 'wake', 'hello', 'queue')).rejects.toThrow(/person seat is inert/)
    sessions.dispose()
  })
})

describe('late oneagents-acp registration', () => {
  it('lifts the old mask and refreshes existing Sessions with only the newly known coordinator names', async () => {
    const { sessions, ctx, stateDir, pool, allows, restrictionReleases } = harness({ pool: [...MEMORY_TOOLS] })
    sessions.install()
    await sessions.ensure('superagent-alice', sessionWorkingDirectory(alice, stateDir), 'Alice', 'superagent')
    expect(allows.get('superagent-alice')).toEqual([...MEMORY_TOOLS])
    pool.push(...ONEAGENTS_LAYER_A_TOOLS, 'task_dispatch', 'todo_list')
    ctx.reflect.provide('oneagentsAcpMcp', {})
    await vi.waitFor(() => expect(new Set(allows.get('superagent-alice'))).toEqual(new Set([
      ...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, 'task_dispatch', 'todo_list',
    ])))
    // The old restriction was disposed before tools.get() was called again; unknown Layer B names were not stuffed into it.
    expect(restrictionReleases.get('superagent-alice')).toBe(1)
    expect(allows.get('superagent-alice')).not.toContain('task_review')
    sessions.dispose()
  })
})

describe('the tools/change signal', () => {
  it('admits the coordinator tools that register after the Sessions were decorated, and never refreshes in a loop', async () => {
    const pm: Superagent = { id: 'pm', name: 'PM', role: 'specialist', createdAt: '' }
    const { sessions, ctx, host, stateDir, allows, restrictCalls, registerGlobal } = harness({ roster: [alice, pm], pool: [...MEMORY_TOOLS] })
    sessions.install()
    await sessions.ensure(host.masterId, stateDir, 'Bob', 'orchestrator')
    await sessions.ensure('superagent-alice', sessionWorkingDirectory(alice, stateDir), 'Alice', 'superagent')
    await sessions.ensure('superagent-pm', sessionWorkingDirectory(pm, stateDir), 'PM', 'superagent')
    // The 1ACP plugin provides its service first and registers its tools after several awaits, so the service alone is
    // not the signal that the coordinator tools exist.
    ctx.reflect.provide('oneagentsAcpMcp', {})
    await vi.waitFor(() => expect(allows.get('superagent-alice')).toEqual([...MEMORY_TOOLS]))
    registerGlobal('room_post')
    registerGlobal('conversation_send')
    registerGlobal('task_dispatch')
    // Alice and the PM inherit both coordinator layers; Bob keeps Layer A and never Layer B.
    await vi.waitFor(() => {
      expect(allows.get('superagent-alice')).toEqual([...MEMORY_TOOLS, 'conversation_send', 'room_post', 'task_dispatch'])
      expect(allows.get('superagent-pm')).toEqual([...MEMORY_TOOLS, 'conversation_send', 'room_post', 'task_dispatch'])
      expect(allows.get(host.masterId)).toEqual([...MEMORY_TOOLS, 'conversation_send', 'room_post'])
    })
    // Each mask was applied once per change, and the `tools/change` a change itself emits did not start another refresh.
    const applied = () => [restrictCalls.get('superagent-alice'), restrictCalls.get('superagent-pm'), restrictCalls.get(host.masterId)]
    expect(applied()).toEqual([4, 4, 3])
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(applied()).toEqual([4, 4, 3])
    sessions.dispose()
  })

  it('fails closed with an empty mask when the registry refuses both the new list and the old one', async () => {
    let refuse = false
    const { sessions, ctx, stateDir, pool, allows } = harness({ pool: [...MEMORY_TOOLS],
      restrictRefuses: allow => refuse && allow.length > 0 })
    sessions.install()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    await sessions.ensure('superagent-alice', sessionWorkingDirectory(alice, stateDir), 'Alice', 'superagent')
    expect(allows.get('superagent-alice')).toEqual([...MEMORY_TOOLS])
    // Every non-empty list is refused now: neither the new mask nor the rollback to the old one can be applied.
    refuse = true
    pool.push('room_post')
    ctx.emit('tools/change')
    await vi.waitFor(() => expect(allows.get('superagent-alice')).toEqual([]))
    expect(warn).toHaveBeenCalled()
    // The empty mask is only a fallback: the next change rebuilds the real one once the registry answers again.
    refuse = false
    pool.push('conversation_send')
    ctx.emit('tools/change')
    await vi.waitFor(() => expect(allows.get('superagent-alice')).toEqual([...MEMORY_TOOLS, 'conversation_send', 'room_post']))
    sessions.dispose()
  })

  it('shrinks the allow-list when the registry unregisters a tool', async () => {
    const { sessions, ctx, stateDir, pool, allows } = harness({ pool: [...MEMORY_TOOLS, 'room_post'] })
    sessions.install()
    await sessions.ensure('superagent-alice', sessionWorkingDirectory(alice, stateDir), 'Alice', 'superagent')
    expect(allows.get('superagent-alice')).toEqual([...MEMORY_TOOLS, 'room_post'])
    pool.splice(pool.indexOf('room_post'), 1)
    ctx.emit('tools/change')
    await vi.waitFor(() => expect(allows.get('superagent-alice')).toEqual([...MEMORY_TOOLS]))
    sessions.dispose()
  })

  it('stops answering tools/change once the plugin is disposed', async () => {
    const { sessions, ctx, stateDir, pool, allows, restrictCalls } = harness({ pool: [...MEMORY_TOOLS] })
    sessions.install()
    await sessions.ensure('superagent-alice', sessionWorkingDirectory(alice, stateDir), 'Alice', 'superagent')
    sessions.dispose()
    const applied = restrictCalls.get('superagent-alice')
    pool.push('room_post')
    ctx.emit('tools/change')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(restrictCalls.get('superagent-alice')).toBe(applied)
    expect(allows.get('superagent-alice')).toEqual([...MEMORY_TOOLS])
  })

  it('automatically unarchives archived active resident sessions on ensure and skips unarchived sessions', async () => {
    const archivedId = 'session-93c2c05b-acd8-4a18-bf53-bff94be41c1a'
    const pm1acp: Superagent = {
      id: archivedId,
      sessionId: archivedId,
      name: '1acp PM',
      role: 'specialist',
      layer: 'pm',
      level: 1,
      directory: '/tmp/1acp',
      createdAt: '2026-01-01T00:00:00Z',
    }
    const pmOther: Superagent = {
      id: 'pm',
      name: 'PM',
      role: 'specialist',
      layer: 'pm',
      level: 1,
      directory: '/tmp/other',
      createdAt: '2026-01-01T00:00:00Z',
    }
    const { sessions, stateDir, unarchiveSession } = harness({
      roster: [alice, pmOther, pm1acp],
      archivedSessionIds: [archivedId],
    })
    sessions.install()

    // Archived resident triggers unarchiveSession once.
    await sessions.ensure(archivedId, sessionWorkingDirectory(pm1acp, stateDir), '1acp PM', 'superagent')
    expect(unarchiveSession).toHaveBeenCalledTimes(1)
    expect(unarchiveSession).toHaveBeenCalledWith(archivedId)

    // Unarchived resident does not trigger redundant unarchive writes.
    await sessions.ensure('superagent-pm', sessionWorkingDirectory(pmOther, stateDir), 'PM', 'superagent')
    expect(unarchiveSession).toHaveBeenCalledTimes(1)

    // Person seat never triggers unarchiveSession.
    await sessions.ensurePersonSeat('person-me', stateDir)
    expect(unarchiveSession).toHaveBeenCalledTimes(1)
    sessions.dispose()
  })
})
