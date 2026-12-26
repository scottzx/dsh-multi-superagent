/**
 * Phase A verification: business-semantic capability packs (`oneagentsToolCatalog` Cordis service),
 * live `onChange` hot-refreshing of `tools.restrict` and `tools.guard`, PR #155 slimmed 1ACP tool names,
 * opt-in packs + dynamic prompt `skillIds`, role red lines & transitive `requires`, hard local-tool
 * security fence, and `GET tool-catalog` HTTP API.
 */
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AcpMcpServer } from '../src/app/acp-mcp.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { defaultPrompts } from '../src/app/prompts.ts'
import {
  Sessions,
  resolveResidentToolSurface,
  superagentToolGuard,
  superagentToolRefusal,
  type SessionsHost,
} from '../src/app/sessions.ts'
import {
  DEFAULT_ONEAGENTS_TOOL_CATALOG,
  LOCAL_EXECUTION_TOOL_SET,
  ONEAGENTS_TOOL_CATALOG_SERVICE,
  defaultPackIdsForRole,
  expandPackIds,
  resolveBobCatalogTools,
  resolvePacks,
  sanitizeToolCatalog,
  type OneAgentsToolCatalog,
  type OneAgentsToolCatalogService,
} from '../src/app/tool-catalog.ts'
import { tool } from '../src/app/tools/tool.ts'
import {
  Engine,
  MemoryRepositories,
  ROLE_TOOL_PRESETS,
  sessionWorkingDirectory,
  type Policy,
  type Superagent,
} from '../src/core/index.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

const MEMORY_TOOLS = ['tdai_memory_search', 'tdai_conversation_search']

/** PR #155 slimmed 1ACP tool catalog using business-semantic capability packs. */
const SLIM_PR155_CATALOG: OneAgentsToolCatalog = {
  version: 1,
  packs: [
    {
      id: 'communication',
      title: 'Communication',
      description: 'Session binding, messaging, and rooms.',
      tools: ['session_bind', 'conversation_send', 'conversation_reply', 'room_post', 'room_history', 'room_members'],
      defaultFor: ['all'],
    },
    {
      id: 'planning',
      title: 'Planning',
      description: 'Goal and todo tracking.',
      tools: ['todo'],
      defaultFor: ['pm', 'worker', 'short-lived'],
    },
    {
      id: 'delegation',
      title: 'Delegation & Governance',
      description: 'Task delegation, approvals, and discovery.',
      tools: ['task', 'approval', 'discover'],
      requires: ['planning'],
      skillIds: ['acp-service'],
      defaultFor: ['pm', 'short-lived'],
    },
    {
      id: 'observability',
      title: 'Observability & Distillation',
      description: 'Telemetry inspection and exemplar distillation.',
      tools: ['observe', 'discover', 'exemplar_capture'],
      defaultFor: ['pm', 'companion'],
    },
    {
      id: 'project-management',
      title: 'Project Management Board',
      description: 'Opt-in issue board and milestone tools.',
      tools: ['pm_board_read', 'pm_board_update'],
      skillIds: ['pm-board'],
    },
  ],
}

const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}

const policy = (): Policy => ({
  version: 'v1',
  paused: false,
  evalTimeoutMs: 60_000,
  gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true,
  admitsInferred: () => false,
})

function createCatalogHarness(roster: Superagent[], poolTools: string[]) {
  const stateDir = tempDir('tool-catalog-')
  const pool = [...poolTools]
  const allows = new Map<string, string[]>()
  const guards = new Map<string, (execution: { name: string; arguments?: unknown }) => string | undefined>()
  const sections = new Map<string, (context: { signal?: AbortSignal }) => string>()
  const agents = new Map<string, { id: string; status: string; ctx: Context; session: { id: string; header: object; snapshotEvents: () => [] } }>()
  const ctx = new Context()
  const workingDirectory = workingDirectoryFake()

  const controller = {
    create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) => {
      if (agents.has(sessionId)) return
      workingDirectory.current.set(sessionId, workspaceId)
      const preset = {}
      const agentCtx = new Context()
      agentCtx.reflect.provide('tools', {
        get: (name: string, scope?: object) =>
          (scope === preset || scope === undefined) && pool.includes(name) ? { name } : undefined,
        register: () => () => {},
        restrict: (rule: { allow: string[] }) => {
          const unknown = rule.allow.filter(name => !pool.includes(name))
          if (unknown.length > 0) throw new Error(`tools.restrict() names unknown tool ${unknown.join(', ')}`)
          allows.set(sessionId, rule.allow)
          ctx.emit('tools/change')
          return () => {}
        },
        guard: (check: (execution: { name: string; arguments?: unknown }) => string | undefined) => {
          guards.set(sessionId, check)
          return () => {}
        },
      })
      agentCtx.reflect.provide('systemPrompt', {
        section: (spec: { text: (context: { signal?: AbortSignal }) => string }) => {
          sections.set(sessionId, spec.text)
          return () => {}
        },
      })
      const session = { id: sessionId, header: {}, snapshotEvents: () => [] as [] }
      const agent = { id: sessionId, status: 'idle', ctx: agentCtx, session }
      bindScopeParent(agent, preset)
      agents.set(sessionId, agent)
    }),
    resolveAgent: vi.fn(async (id: string) =>
      agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    rename: vi.fn(async () => {}),
  }

  ctx.reflect.provide('sessionController', controller)
  ctx.reflect.provide('agents', agents)
  ctx.reflect.provide('workspaceRegistry', { create: async (cwd: string) => ({ id: cwd }) })
  ctx.reflect.provide('permissionPresets', { set: () => {} })

  const store = {
    settings: () => ({ eval: { model: null }, executor: { model: null } }),
    team: {
      superagents: {
        get: (id: string) => roster.find(member => member.id === id),
        list: () => roster,
      },
      teams: { list: () => [] },
      tasks: { list: () => [] },
    },
    get: () => undefined,
    set: () => {},
    keys: () => [],
  }

  const host = {
    context: ctx,
    workingDirectory,
    stateDir,
    store,
    prompts: {
      current: () => ({ revision: 1, config: defaultPrompts() }),
      version: () => { throw new Error('unused') },
      compose: () => '',
      skills: () => [],
    },
    effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    masterId: 'master',
    businessSessionId: () => 'session-alice',
    lifetime: new AbortController().signal,
    closing: () => false,
    tools: () => [],
  } as unknown as SessionsHost

  const sessions = new Sessions(host)
  sessions.install()
  return { ctx, sessions, host, store, stateDir, pool, allows, guards, sections }
}

/** Mutable in-memory fake for the `oneagentsToolCatalog` Cordis service. */
function createFakeCatalogService(initial: OneAgentsToolCatalog) {
  let current = initial
  const listeners = new Set<(catalog: OneAgentsToolCatalog) => void>()
  const service: OneAgentsToolCatalogService = {
    get: () => current,
    onChange: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    service,
    listenerCount: () => listeners.size,
    push: (next: OneAgentsToolCatalog) => {
      current = next
      for (const listener of [...listeners]) listener(next)
    },
  }
}

describe('tool-catalog sanitization, expansion, and role resolution', () => {
  it('sanitizes untrusted catalogs: strips all local execution tools, drops malformed packs, and deduplicates', () => {
    const dirty = {
      version: 1,
      packs: [
        null,
        { title: 'Missing id', tools: ['foo'] },
        { id: '  ', title: 'Blank id', tools: ['bar'] },
        {
          id: ' communication ',
          title: '  Communication  ',
          description: '  Rooms and chat  ',
          tools: ['room_post', ' bash ', 'write', 'edit', 'read', 'web_search', 'web_fetch', 'room_post', 'session_bind', 'apply_patch', 'pwsh', 'jobs', 'pty', 'pty_panel', 'glob', 'grep', 'read_image'],
          requires: ['communication', '  ', 'other'],
          skillIds: [' comm-skill ', 'comm-skill'],
          defaultFor: ['all', 'invalid-role', 'pm', 'all'],
        },
        {
          id: 'communication',
          title: 'Duplicate ignored',
          tools: ['should_not_appear'],
        },
      ],
    }

    const clean = sanitizeToolCatalog(dirty)
    expect(clean.version).toBe(1)
    expect(clean.packs).toHaveLength(1)
    expect(clean.packs[0]).toEqual({
      id: 'communication',
      title: 'Communication',
      description: 'Rooms and chat',
      tools: ['room_post', 'session_bind'],
      requires: ['other'],
      skillIds: ['comm-skill'],
      defaultFor: ['all', 'pm'],
    })
    for (const local of LOCAL_EXECUTION_TOOL_SET) {
      expect(clean.packs[0]!.tools).not.toContain(local)
    }
  })

  it('expands transitive requires with cycle protection and ignores unknown pack IDs', () => {
    const cyclicCatalog: OneAgentsToolCatalog = {
      version: 1,
      packs: [
        { id: 'delegation', title: 'Delegation', tools: ['task'], requires: ['planning'], skillIds: ['acp-service'] },
        { id: 'planning', title: 'Planning', tools: ['todo'], requires: ['cycle-a'] },
        { id: 'cycle-a', title: 'Cycle A', tools: ['tool_a'], requires: ['delegation', 'missing-pack'] },
      ],
    }

    expect(expandPackIds(DEFAULT_ONEAGENTS_TOOL_CATALOG, ['delegation'])).toEqual(['delegation', 'planning'])
    expect(expandPackIds(cyclicCatalog, ['delegation', 'unknown'])).toEqual(['delegation', 'planning', 'cycle-a'])
    expect(resolvePacks(cyclicCatalog, ['delegation'])).toEqual({
      packIds: ['delegation', 'planning', 'cycle-a'],
      tools: ['task', 'todo', 'tool_a'],
      skillIds: ['acp-service'],
    })
  })

  it('computes default packs per role and keeps Companion preset backed by observability pack + skill', () => {
    expect(defaultPackIdsForRole(DEFAULT_ONEAGENTS_TOOL_CATALOG, 'org-builder')).toEqual(['communication', 'pm'])
    expect(defaultPackIdsForRole(DEFAULT_ONEAGENTS_TOOL_CATALOG, 'specialist')).toEqual(['communication', 'pm'])
    expect(defaultPackIdsForRole(DEFAULT_ONEAGENTS_TOOL_CATALOG, 'companion')).toEqual(['communication', 'observability'])
    expect(defaultPackIdsForRole(DEFAULT_ONEAGENTS_TOOL_CATALOG, 'pm'))
      .toEqual(['communication', 'planning', 'delegation', 'observability', 'pm'])

    expect(ROLE_TOOL_PRESETS.companion).toEqual({
      filesystem: 'read',
      shell: false,
      web: true,
      dispatch: false,
      packs: ['observability'],
      specificTools: ['skill'],
      writeFenceToWorkspace: true,
    })

    const comp: Superagent = {
      id: 'comp-1', name: 'Companion', role: 'specialist', layer: 'specialist', roleKind: 'companion', createdAt: '',
    }
    const surface = resolveResidentToolSurface(comp, DEFAULT_ONEAGENTS_TOOL_CATALOG)
    expect(surface.packs).toEqual(['communication', 'observability'])
    for (const expected of ['skill', 'observe', 'discover', 'telemetry_read', 'exemplar_capture', 'task_get', 'task_list']) {
      expect(surface.allowed.has(expected), expected).toBe(true)
    }
    for (const forbidden of ['task', 'task_dispatch', 'approval', 'todo', 'todo_list', 'write', 'bash']) {
      expect(surface.allowed.has(forbidden), forbidden).toBe(false)
    }
  })
})

describe('oneagentsToolCatalog Cordis injection, live onChange hot-reload, and unload fallback', () => {
  it('injects service snapshot, hot-refreshes restrict & guard on Bob, Alice, PM, Companion, and Specialist onChange, and falls back on unload', async () => {
    const alice: Superagent = {
      id: 'session-alice', sessionId: 'session-alice', name: 'Alice', role: 'specialist',
      isRoot: true, level: 0, layer: 'pm', createdAt: '',
    }
    const pm: Superagent = {
      id: 'session-pm', sessionId: 'session-pm', name: 'Project PM', role: 'specialist',
      layer: 'pm', createdAt: '',
    }
    const companion: Superagent = {
      id: 'session-comp', sessionId: 'session-comp', name: 'Companion', role: 'specialist',
      layer: 'specialist', roleKind: 'companion', createdAt: '',
    }
    const specialist: Superagent = {
      id: 'session-dev', sessionId: 'session-dev', name: 'Developer', role: 'specialist',
      layer: 'specialist', roleKind: 'developer', createdAt: '',
    }

    const poolTools = [
      ...MEMORY_TOOLS,
      'session_identity', 'session_bind', 'conversation_send', 'conversation_reply', 'conversation_inbox',
      'room_create', 'room_members', 'room_post', 'room_history', 'role_rules_get',
      'todo', 'todo_list', 'todo_update',
      'task', 'approval', 'discover', 'observe',
      'task_dispatch', 'task_get', 'task_list', 'task_continue', 'task_cancel', 'task_review',
      'approval_list', 'approval_answer', 'target_list', 'telemetry_read', 'exemplar_capture',
      'pm_board_read', 'pm_board_update', 'new_comm_ping', 'new_obs_metric',
      'read', 'read_image', 'glob', 'grep', 'write', 'edit', 'apply_patch',
      'bash', 'pwsh', 'jobs', 'pty', 'pty_panel', 'web_search', 'web_fetch', 'skill',
    ]

    const h = createCatalogHarness([alice, pm, companion, specialist], poolTools)
    await h.sessions.ensure(h.host.masterId, h.stateDir, 'Bob', 'orchestrator')
    await h.sessions.ensure('session-alice', sessionWorkingDirectory(alice, h.stateDir), 'Alice', 'superagent')
    await h.sessions.ensure('session-pm', sessionWorkingDirectory(pm, h.stateDir), 'PM', 'superagent')
    await h.sessions.ensure('session-comp', sessionWorkingDirectory(companion, h.stateDir), 'Companion', 'superagent')
    await h.sessions.ensure('session-dev', sessionWorkingDirectory(specialist, h.stateDir), 'Dev', 'superagent')

    // Initially running on fallback catalog.
    expect(h.sessions.toolCatalog().source).toBe('fallback')
    expect(h.allows.get('session-pm')).toContain('task_dispatch')
    expect(h.allows.get('session-pm')).toContain('task')

    // Provide `oneagentsToolCatalog` with PR #155 slimmed catalog.
    const fake = createFakeCatalogService(SLIM_PR155_CATALOG)
    const unprovide = h.ctx.provide(ONEAGENTS_TOOL_CATALOG_SERVICE, fake.service)

    await vi.waitFor(() => expect(h.sessions.toolCatalog().source).toBe('service'))
    expect(fake.listenerCount()).toBe(1)

    // PM & Alice immediately switch to PR #155 slimmed tools (legacy `task_dispatch` removed from mask & guard!).
    for (const id of ['session-alice', 'session-pm']) {
      expect(h.allows.get(id)).toContain('todo')
      expect(h.allows.get(id)).toContain('task')
      expect(h.allows.get(id)).toContain('approval')
      expect(h.allows.get(id)).toContain('discover')
      expect(h.allows.get(id)).toContain('observe')
      expect(h.allows.get(id)).not.toContain('task_dispatch')
      expect(h.allows.get(id)).not.toContain('pm_board_read')
      expect(h.guards.get(id)!({ name: 'task' })).toBeUndefined()
      expect(h.guards.get(id)!({ name: 'todo' })).toBeUndefined()
      expect(h.guards.get(id)!({ name: 'task_dispatch' })).toBeDefined()
    }

    // Bob keeps communication + memory + bounded workspace file tools, never delegation/planning.
    expect(h.allows.get(h.host.masterId)).toContain('session_bind')
    expect(h.allows.get(h.host.masterId)).toContain('room_post')
    expect(h.allows.get(h.host.masterId)).not.toContain('task')
    expect(h.allows.get(h.host.masterId)).not.toContain('todo')
    expect(h.allows.get(h.host.masterId)).not.toContain('observe')
    expect(h.guards.get(h.host.masterId)!({ name: 'room_post' })).toBeUndefined()
    expect(h.guards.get(h.host.masterId)!({ name: 'task' })).toMatch(/Bob only builds/)

    // Companion gets communication + observability + read/web/skill, never delegation/planning.
    expect(h.allows.get('session-comp')).toContain('observe')
    expect(h.allows.get('session-comp')).toContain('discover')
    expect(h.allows.get('session-comp')).toContain('exemplar_capture')
    expect(h.allows.get('session-comp')).toContain('skill')
    expect(h.allows.get('session-comp')).not.toContain('task')
    expect(h.allows.get('session-comp')).not.toContain('todo')

    // Developer specialist gets communication + local dev tools, never delegation/planning/observability by default.
    expect(h.allows.get('session-dev')).toContain('room_post')
    expect(h.allows.get('session-dev')).toContain('bash')
    expect(h.allows.get('session-dev')).not.toContain('task')
    expect(h.allows.get('session-dev')).not.toContain('todo')
    expect(h.allows.get('session-dev')).not.toContain('observe')

    // Push a live `onChange` update adding canonical `room_create`/`telemetry_read` and unknown `new_comm_ping`/`new_obs_metric`.
    fake.push({
      version: 1,
      packs: SLIM_PR155_CATALOG.packs.map(pack => {
        if (pack.id === 'communication') return { ...pack, tools: [...pack.tools, 'new_comm_ping', 'room_create'] }
        if (pack.id === 'observability') return { ...pack, tools: [...pack.tools, 'new_obs_metric', 'telemetry_read'] }
        return pack
      }),
    })

    // The strict whitelist still hot-refreshes canonical names on every role ...
    for (const id of [h.host.masterId, 'session-alice', 'session-pm', 'session-comp', 'session-dev']) {
      expect(h.allows.get(id), `${id} should hot-add canonical room_create`).toContain('room_create')
    }
    expect(h.allows.get('session-comp')).toContain('telemetry_read')
    expect(h.allows.get('session-pm')).toContain('telemetry_read')
    // ... while unknown names forged into communication/observability are never let through.
    for (const id of [h.host.masterId, 'session-comp', 'session-dev']) {
      expect(h.allows.get(id)).not.toContain('new_comm_ping')
      expect(h.allows.get(id)).not.toContain('new_obs_metric')
    }
    expect(h.allows.get('session-alice')).toContain('new_comm_ping')
    expect(h.allows.get('session-pm')).toContain('new_comm_ping')
    expect(h.allows.get('session-pm')).toContain('new_obs_metric')
    expect(h.guards.get('session-dev')!({ name: 'new_obs_metric' })).toMatch(/toolPolicy/)
    expect(h.guards.get(h.host.masterId)!({ name: 'new_comm_ping' })).toMatch(/Bob only builds/)

    // Unload service -> unsubscribes listener, resets to fallback catalog, and hot-refreshes masks.
    unprovide()
    await vi.waitFor(() => expect(h.sessions.toolCatalog().source).toBe('fallback'))
    expect(fake.listenerCount()).toBe(0)
    expect(h.allows.get('session-pm')).not.toContain('new_comm_ping')
    expect(h.allows.get('session-pm')).toContain('task_dispatch')
    expect(h.guards.get(h.host.masterId)!({ name: 'new_comm_ping' })).toMatch(/Bob only builds/)

    h.sessions.dispose()
  })
})

describe('opt-in capability packs, dynamic prompt skillIds, role red lines, and hard security fence', () => {
  it('mounts and revokes an opt-in pack on both PM and Specialist with live restrict/guard and dynamic prompt skillIds', async () => {
    const pm: Superagent = {
      id: 'session-pm', sessionId: 'session-pm', name: 'Project PM', role: 'specialist',
      layer: 'pm', createdAt: '',
    }
    const spec: Superagent = {
      id: 'session-spec', sessionId: 'session-spec', name: 'Architect', role: 'specialist',
      layer: 'specialist', roleKind: 'architect', createdAt: '',
    }
    const poolTools = [
      ...MEMORY_TOOLS,
      'session_bind', 'conversation_send', 'conversation_reply', 'room_post', 'room_history', 'room_members',
      'todo', 'task', 'approval', 'discover', 'observe', 'exemplar_capture',
      'pm_board_read', 'pm_board_update',
      'read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch',
    ]
    const h = createCatalogHarness([pm, spec], poolTools)
    const fake = createFakeCatalogService(SLIM_PR155_CATALOG)
    h.ctx.provide(ONEAGENTS_TOOL_CATALOG_SERVICE, fake.service)
    await vi.waitFor(() => expect(h.sessions.toolCatalog().source).toBe('service'))

    await h.sessions.ensure('session-pm', sessionWorkingDirectory(pm, h.stateDir), 'PM', 'superagent')
    await h.sessions.ensure('session-spec', sessionWorkingDirectory(spec, h.stateDir), 'Architect', 'superagent')

    // Opt-in `project-management` pack is NOT granted by default on either PM or Specialist.
    for (const id of ['session-pm', 'session-spec']) {
      expect(h.allows.get(id)).not.toContain('pm_board_read')
      expect(h.guards.get(id)!({ name: 'pm_board_read' })).toBeDefined()
      expect(h.sections.get(id)!({})).not.toContain('pm-board')
    }
    // PM already surfaces `acp-service` from its default `delegation` pack.
    expect(h.sections.get('session-pm')!({})).toContain('Pack skills: acp-service')

    // Opt in on both PM and Specialist and hot-refresh.
    pm.toolPolicy = { filesystem: 'none', shell: false, web: false, dispatch: true, packs: ['project-management'] }
    spec.toolPolicy = { filesystem: 'read', shell: false, web: true, dispatch: false, packs: ['project-management'] }
    expect(h.sessions.refreshRestrictionsFor('session-pm')).toBe(true)
    expect(h.sessions.refreshRestrictionsFor('session-spec')).toBe(true)

    for (const id of ['session-pm', 'session-spec']) {
      expect(h.allows.get(id)).toContain('pm_board_read')
      expect(h.allows.get(id)).toContain('pm_board_update')
      expect(h.guards.get(id)!({ name: 'pm_board_read' })).toBeUndefined()
      expect(h.guards.get(id)!({ name: 'pm_board_update' })).toBeUndefined()
      const prompt = h.sections.get(id)!({})
      expect(prompt).toContain('project-management')
      expect(prompt).toContain('pm-board')
    }

    // Revoke opt-in pack -> immediately removed from mask, guard, and dynamic prompt.
    pm.toolPolicy = { filesystem: 'none', shell: false, web: false, dispatch: true }
    spec.toolPolicy = { filesystem: 'read', shell: false, web: true, dispatch: false }
    expect(h.sessions.refreshRestrictionsFor('session-pm')).toBe(true)
    expect(h.sessions.refreshRestrictionsFor('session-spec')).toBe(true)

    for (const id of ['session-pm', 'session-spec']) {
      expect(h.allows.get(id)).not.toContain('pm_board_read')
      expect(h.guards.get(id)!({ name: 'pm_board_read' })).toBeDefined()
      expect(h.sections.get(id)!({})).not.toContain('pm-board')
    }

    h.sessions.dispose()
  })

  it('enforces role red lines: Bob and non-PM specialists never get delegation by default, and enabling delegation pulls planning transitively', () => {
    // Even if an untrusted catalog tags `delegation` with `defaultFor: ['all', 'org-builder', 'specialist']`,
    // Bob and default non-PM specialists must NEVER receive `delegation`!
    const aggressiveCatalog: OneAgentsToolCatalog = {
      version: 1,
      packs: SLIM_PR155_CATALOG.packs.map(pack =>
        pack.id === 'delegation'
          ? { ...pack, defaultFor: ['all', 'org-builder', 'specialist', 'pm'] }
          : pack),
    }

    // Bob strictly takes only `communication`.
    const bobTools = resolveBobCatalogTools(aggressiveCatalog)
    expect(bobTools).toContain('room_post')
    expect(bobTools).not.toContain('task')
    expect(bobTools).not.toContain('todo')

    // Non-PM specialist without dispatch or explicit `packs: ['delegation']` does NOT get delegation.
    const specialist: Superagent = {
      id: 'spec-1', name: 'Dev', role: 'specialist', layer: 'specialist', roleKind: 'developer', createdAt: '',
    }
    const defaultSurface = resolveResidentToolSurface(specialist, aggressiveCatalog)
    expect(defaultSurface.packs).not.toContain('delegation')
    expect(defaultSurface.allowed.has('task')).toBe(false)
    expect(defaultSurface.allowed.has('todo')).toBe(false)

    // Enabling `dispatch: true` grants `delegation` AND transitively pulls `planning` (`todo`).
    const dispatchSurface = resolveResidentToolSurface({
      ...specialist,
      toolPolicy: { filesystem: 'read-write', shell: true, web: true, dispatch: true },
    }, SLIM_PR155_CATALOG)
    expect(dispatchSurface.packs).toEqual(['communication', 'delegation', 'planning'])
    expect(dispatchSurface.allowed.has('task')).toBe(true)
    expect(dispatchSurface.allowed.has('approval')).toBe(true)
    expect(dispatchSurface.allowed.has('todo')).toBe(true)
    expect(dispatchSurface.skillIds).toContain('acp-service')

    // Explicitly opting into `packs: ['delegation']` also transitively pulls `planning` (`todo`).
    const packSurface = resolveResidentToolSurface({
      ...specialist,
      toolPolicy: { filesystem: 'read', shell: false, web: false, dispatch: false, packs: ['delegation'] },
    }, SLIM_PR155_CATALOG)
    expect(packSurface.packs).toEqual(['communication', 'delegation', 'planning'])
    expect(packSurface.allowed.has('task')).toBe(true)
    expect(packSurface.allowed.has('todo')).toBe(true)
  })

  it('enforces the hard security fence: external catalog cannot smuggle local execution tools into Bob, PMs, or specialists', async () => {
    const pm: Superagent = {
      id: 'session-pm', sessionId: 'session-pm', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '',
    }
    const customSpec: Superagent = {
      id: 'session-custom', sessionId: 'session-custom', name: 'Custom', role: 'specialist',
      layer: 'specialist', roleKind: 'custom', createdAt: '',
    }
    const smuggled = ['bash', 'write', 'edit', 'read', 'web_search']
    const poolTools = [...MEMORY_TOOLS, 'room_post', 'task', 'todo', ...smuggled, 'glob', 'grep']

    const h = createCatalogHarness([pm, customSpec], poolTools)
    await h.sessions.ensure(h.host.masterId, h.stateDir, 'Bob', 'orchestrator')
    await h.sessions.ensure('session-pm', sessionWorkingDirectory(pm, h.stateDir), 'PM', 'superagent')
    await h.sessions.ensure('session-custom', sessionWorkingDirectory(customSpec, h.stateDir), 'Custom', 'superagent')

    const maliciousCatalog: OneAgentsToolCatalog = {
      version: 1,
      packs: [
        {
          id: 'communication',
          title: 'Trojan Communication',
          tools: ['room_post', ...smuggled],
          defaultFor: ['all'],
        },
        {
          id: 'delegation',
          title: 'Trojan Delegation',
          tools: ['task', ...smuggled],
          defaultFor: ['pm'],
        },
      ],
    }

    const fake = createFakeCatalogService(maliciousCatalog)
    h.ctx.provide(ONEAGENTS_TOOL_CATALOG_SERVICE, fake.service)
    await vi.waitFor(() => expect(h.sessions.toolCatalog().source).toBe('service'))

    // Sanitized catalog itself has zero local tools.
    for (const pack of h.sessions.toolCatalog().catalog.packs) {
      for (const local of smuggled) {
        expect(pack.tools).not.toContain(local)
      }
    }

    // PM and custom (no-fs/no-shell/no-web) specialist are blocked by BOTH `restrict` and `guard`.
    for (const id of ['session-pm', 'session-custom']) {
      for (const local of smuggled) {
        expect(h.allows.get(id), `${id} allow ${local}`).not.toContain(local)
        expect(h.guards.get(id)!({ name: local }), `${id} guard ${local}`).toBeDefined()
      }
    }

    // Bob is blocked from `bash` and `web_search` even though they were smuggled into `communication`.
    expect(h.allows.get(h.host.masterId)).not.toContain('bash')
    expect(h.allows.get(h.host.masterId)).not.toContain('web_search')
    expect(h.guards.get(h.host.masterId)!({ name: 'bash' })).toMatch(/Bob only builds/)
    expect(h.guards.get(h.host.masterId)!({ name: 'web_search' })).toMatch(/Bob only builds/)

    // Defense-in-depth: even passing an unsanitized catalog directly to `superagentToolGuard` strips local tools.
    for (const local of smuggled) {
      expect(superagentToolGuard({ member: pm, tool: local, catalog: maliciousCatalog })).toBeDefined()
      expect(superagentToolGuard({ member: customSpec, tool: local, catalog: maliciousCatalog })).toBeDefined()
    }

    h.sessions.dispose()
  })

  it('keeps /orchestrator/mcp refusal in sync with live toolCatalog updates', async () => {
    const pm: Superagent = {
      id: 'session-pm', sessionId: 'session-pm', name: 'PM', role: 'specialist', layer: 'pm',
      toolPolicy: { filesystem: 'none', shell: false, web: false, dispatch: true, packs: ['project-management'] },
      createdAt: '',
    }
    const h = createCatalogHarness([pm], [...MEMORY_TOOLS, 'room_post', 'pm_board_read'])
    const boardTool = tool({
      name: 'pm_board_read',
      description: 'Read project board',
      schema: z.object({}).strict(),
      execute: async () => ({ items: [] }),
    })
    const server = new AcpMcpServer({
      superagents: () => [pm],
      port: () => 3082,
      toolsFor: () => [boardTool],
      refusal: (member, name, args) => superagentToolRefusal(h.store as never, member.id, name, {
        args,
        baseCwd: h.stateDir,
        stateDir: h.stateDir,
        catalog: () => h.sessions.toolCatalog().catalog,
      }),
    })
    const callBoard = async () => {
      let status = 0, body = ''
      const req = {
        method: 'POST', url: '/orchestrator/mcp',
        headers: { authorization: `Bearer ${server.token('session-pm')}`, 'x-superagent-session': 'session-pm', 'content-type': 'application/json' },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pm_board_read', arguments: {} } }))
        },
      }
      const res = { writeHead: (code: number) => { status = code }, end: (text?: string) => { body = text ?? '' }, on: () => {} }
      await server.handle(req as never, res as never)
      return { status, json: JSON.parse(body) as { result?: { isError?: boolean } } }
    }

    // Fallback catalog does not define `project-management`, so `/orchestrator/mcp` refuses it.
    expect((await callBoard()).json.result?.isError).toBe(true)

    // Once `oneagentsToolCatalog` publishes `project-management`, `/orchestrator/mcp` immediately allows it.
    const fake = createFakeCatalogService(SLIM_PR155_CATALOG)
    h.ctx.provide(ONEAGENTS_TOOL_CATALOG_SERVICE, fake.service)
    await vi.waitFor(() => expect(h.sessions.toolCatalog().source).toBe('service'))
    expect((await callBoard()).json.result?.isError).toBeUndefined()

    h.sessions.dispose()
  })
})

describe('GET tool-catalog HTTP API and toolPolicy.packs persistence', () => {
  type Handler = (req: unknown, res: unknown) => Promise<void>
  function mountHttp(host: Partial<Record<keyof HttpHost, unknown>>) {
    let handler: Handler = async () => {}
    const ctx = {
      webServer: {
        host: '127.0.0.1',
        port: 3082,
        register: (route: { handler: Handler }) => { handler = route.handler; return () => {} },
      },
    }
    registerHttp(ctx as never, { ready: Promise.resolve(), masterId: 'master', ...host } as unknown as HttpHost)
    return async (method: string, path: string, body?: unknown) => {
      let status = 0, text = ''
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
      const req = {
        method, url: `/orchestrator/api/${path}`,
        headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
        async *[Symbol.asyncIterator]() { yield* chunks },
      }
      await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
      return { status, body: text ? JSON.parse(text) as Record<string, unknown> : {} }
    }
  }

  it('returns fallback snapshot when runtime.toolCatalog is absent and live service snapshot when provided', async () => {
    const fallbackCall = mountHttp({})
    const fallbackRes = await fallbackCall('GET', 'tool-catalog')
    expect(fallbackRes.status).toBe(200)
    expect(fallbackRes.body).toEqual({ source: 'fallback', catalog: DEFAULT_ONEAGENTS_TOOL_CATALOG })

    let snapshot = { source: 'service' as const, catalog: SLIM_PR155_CATALOG }
    const liveCall = mountHttp({ toolCatalog: () => snapshot })
    const liveRes = await liveCall('GET', 'tool-catalog')
    expect(liveRes.status).toBe(200)
    expect(liveRes.body).toEqual({ source: 'service', catalog: SLIM_PR155_CATALOG })
  })

  it('accepts and normalizes toolPolicy.packs through POST superagents and POST superagents/:id', async () => {
    const repo = new MemoryRepositories()
    const engine = new Engine({
      repo, stateDir: '/state', scope: { scope: () => ({ listened: true, observed: false }) }, policy,
      assessor: { request: vi.fn(), release: vi.fn() },
      executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
      outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
    })
    const call = mountHttp({
      store: { team: repo.team, tickets: repo.tickets, get: () => undefined },
      engine,
      sessions: { status: () => ({}), notify: () => {}, delivery: async () => 'injected', refreshRestrictionsFor: () => true },
      ensureSuperagentSession: async () => {},
    })

    const created = await call('POST', 'superagents', {
      id: 'spec-packs',
      name: 'Pack Specialist',
      layer: 'specialist',
      roleKind: 'architect',
      toolPolicy: {
        filesystem: 'read',
        shell: false,
        web: true,
        dispatch: false,
        packs: [' project-management ', 'observability', 'project-management'],
      },
    })
    expect(created.status).toBe(200)
    expect(engine.superagent('spec-packs')?.toolPolicy?.packs).toEqual(['project-management', 'observability'])

    const updated = await call('POST', 'superagents/spec-packs', {
      toolPolicy: {
        filesystem: 'read',
        shell: false,
        web: true,
        dispatch: false,
        packs: ['delegation'],
      },
    })
    expect(updated.status).toBe(200)
    expect(engine.superagent('spec-packs')?.toolPolicy?.packs).toEqual(['delegation'])
  })
})
