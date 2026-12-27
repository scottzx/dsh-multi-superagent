/**
 * Phase 2 verification: PM vs specialist tool permission matrix, workspace write-path fence (blocking `..` traversal and
 * symlink escapes), native guard vs `/orchestrator/mcp` parity, live `refreshRestrictionsFor` hot-reloading, native
 * `Sessions.createNative` minting, unified `sessions/:sessionId/resident` flag API, `legacyId` fallback, and enriched
 * `orchestrator_read superagents` output.
 */
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AcpMcpServer } from '../src/app/acp-mcp.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { defaultPrompts } from '../src/app/prompts.ts'
import { readResource, type MainResourceHost } from '../src/app/resources.ts'
import {
  DSH_TIMELINE_HOST_TOOLS,
  ONEAGENTS_LAYER_A_TOOLS,
  ONEAGENTS_LAYER_B_TOOLS,
  PM_RETAINED_HOST_TOOLS,
  READ_FS_TOOLS,
  SHELL_TOOLS,
  Sessions,
  WEB_TOOLS,
  WRITE_FS_TOOLS,
  resolveResidentToolSurface,
  superagentToolGuard,
  superagentToolRefusal,
  type SessionsHost,
} from '../src/app/sessions.ts'
import { tool } from '../src/app/tools/tool.ts'
import {
  Engine,
  MemoryRepositories,
  sessionWorkingDirectory,
  type Policy,
  type SessionCapabilities,
  type Superagent,
} from '../src/core/index.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

const MEMORY_TOOLS = ['tdai_memory_search', 'tdai_conversation_search']
const ALL_LOCAL_TOOLS = [...READ_FS_TOOLS, ...WRITE_FS_TOOLS, ...SHELL_TOOLS, ...WEB_TOOLS]
const ALL_POOL_TOOLS = [
  ...MEMORY_TOOLS,
  ...ONEAGENTS_LAYER_A_TOOLS,
  ...ONEAGENTS_LAYER_B_TOOLS,
  ...ALL_LOCAL_TOOLS,
  'skill',
  'lsp',
  'custom_mcp_tool',
]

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

function createSessionHarness(roster: Superagent[], options: {
  bindSession?: (sessionId: string, capabilities: SessionCapabilities) => Promise<void>
} = {}) {
  const stateDir = tempDir('phase2-boundary-')
  const allows = new Map<string, string[]>()
  const guards = new Map<string, (execution: { name: string; arguments?: unknown }) => string | undefined>()
  const agents = new Map<string, { id: string; status: string; ctx: Context; session: { id: string; header: object; snapshotEvents: () => [] } }>()
  const createCalls: { sessionId?: string; workspaceId: string; agentPreset: string }[] = []
  const renames: { sessionId: string; title: string }[] = []
  let mintedSeq = 0
  const ctx = new Context()
  const workingDirectory = workingDirectoryFake()
  const bindSession = vi.fn(options.bindSession ?? (async () => {}))

  const controller = {
    create: vi.fn(async (req: { sessionId?: string; workspaceId: string; agentPreset: string }) => {
      createCalls.push({ ...req })
      const sessionId = req.sessionId ?? `session-native-${++mintedSeq}`
      if (!agents.has(sessionId)) {
        workingDirectory.current.set(sessionId, req.workspaceId)
        const preset = {}
        const agentCtx = new Context()
        agentCtx.reflect.provide('tools', {
          get: (name: string, scope?: object) =>
            (scope === preset || scope === undefined) && ALL_POOL_TOOLS.includes(name) ? { name } : undefined,
          register: () => () => {},
          restrict: (rule: { allow: string[] }) => {
            allows.set(sessionId, rule.allow)
            ctx.emit('tools/change')
            return () => {}
          },
          guard: (check: (execution: { name: string; arguments?: unknown }) => string | undefined) => {
            guards.set(sessionId, check)
            return () => {}
          },
        })
        agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
        const session = { id: sessionId, header: {}, snapshotEvents: () => [] as [] }
        const agent = { id: sessionId, status: 'idle', ctx: agentCtx, session }
        bindScopeParent(agent, preset)
        agents.set(sessionId, agent)
      }
      return { sessionId }
    }),
    resolveAgent: vi.fn(async (id: string) =>
      agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    rename: vi.fn(async (req: { sessionId: string; title: string }) => { renames.push(req) }),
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
    prompts: { current: () => ({ revision: 1, config: defaultPrompts() }), version: () => { throw new Error('unused') }, compose: () => '', skills: () => [] },
    effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    masterId: 'master',
    businessSessionId: () => 'session-alice',
    lifetime: new AbortController().signal,
    closing: () => false,
    bindSession,
    tools: () => [],
  } as unknown as SessionsHost

  return { sessions: new Sessions(host), stateDir, store, allows, guards, agents, createCalls, renames, bindSession }
}

describe('resolveResidentToolSurface & tool permission matrix', () => {
  it('locks PMs (including Alice root) to orchestration tools plus PM_RETAINED_HOST_TOOLS, and refuses all other local FS/shell/web_search tools even if toolPolicy is set', () => {
    const alice: Superagent = {
      id: 'session-alice-root', sessionId: 'session-alice-root', name: 'Alice', role: 'specialist',
      isRoot: true, level: 0, layer: 'pm',
      toolPolicy: { filesystem: 'read-write', shell: true, web: true, dispatch: true, specificTools: ['bash'] },
      createdAt: '',
    }
    const pm: Superagent = {
      id: 'session-pm-1', sessionId: 'session-pm-1', name: 'Project PM', role: 'specialist',
      layer: 'pm',
      toolPolicy: { filesystem: 'read-write', shell: true, web: true, dispatch: true },
      createdAt: '',
    }

    // Explicitly retained host tools (`PM_RETAINED_HOST_TOOLS`) vs strictly forbidden local FS/shell/`web_search`.
    const expectedRetained = ['web_fetch', 'skill', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
      ...DSH_TIMELINE_HOST_TOOLS]
    expect([...PM_RETAINED_HOST_TOOLS]).toEqual(expectedRetained)
    const retainedSet = new Set<string>(PM_RETAINED_HOST_TOOLS)
    const disallowedLocalTools = ALL_LOCAL_TOOLS.filter(name => !retainedSet.has(name))
    expect(disallowedLocalTools).toContain('web_search')

    const aliceSurface = resolveResidentToolSurface(alice)
    expect(aliceSurface.layer).toBe('pm')
    expect(aliceSurface.inherited).toEqual(expect.arrayContaining([
      ...MEMORY_TOOLS, ...PM_RETAINED_HOST_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS,
      'todo', 'task', 'approval', 'discover', 'observe',
    ]))
    expect(aliceSurface.allowed.has('orchestrator_route')).toBe(true)
    expect(aliceSurface.allowed.has('superagent_team_add_member')).toBe(true)
    expect(aliceSurface.allowed.has('superagent_team_spawn_subagent')).toBe(false)
    expect(aliceSurface.allowed.has('superagent_workspace_tree')).toBe(true)
    expect(aliceSurface.allowed.has('superagent_workspace_read')).toBe(true)
    expect(aliceSurface.inherited).not.toContain('superagent_workspace_tree')
    expect(aliceSurface.inherited).not.toContain('superagent_workspace_read')
    for (const retained of PM_RETAINED_HOST_TOOLS) {
      expect(aliceSurface.allowed.has(retained), `alice retained ${retained}`).toBe(true)
      expect(superagentToolGuard({ member: alice, tool: retained }), `alice guard ${retained}`).toBeUndefined()
    }
    for (const local of disallowedLocalTools) {
      expect(aliceSurface.allowed.has(local), `alice disallowed ${local}`).toBe(false)
      expect(superagentToolGuard({ member: alice, tool: local })).toContain('capability-pack')
    }
    expect(aliceSurface.allowed.has('web_search')).toBe(false)
    expect(superagentToolGuard({ member: alice, tool: 'web_search' })).toContain('capability-pack')
    expect(superagentToolGuard({ member: alice, tool: 'superagent_team_spawn_subagent' })).toMatch(/Bob handles hiring/)

    const pmSurface = resolveResidentToolSurface(pm)
    expect(pmSurface.allowed.has('superagent_team_spawn_subagent')).toBe(true)
    expect(pmSurface.allowed.has('superagent_workspace_tree')).toBe(true)
    expect(pmSurface.allowed.has('superagent_workspace_read')).toBe(true)
    expect(pmSurface.inherited).not.toContain('superagent_workspace_tree')
    expect(pmSurface.inherited).not.toContain('superagent_workspace_read')
    expect(pmSurface.allowed.has('orchestrator_route')).toBe(false)
    for (const retained of PM_RETAINED_HOST_TOOLS) {
      expect(pmSurface.allowed.has(retained), `pm retained ${retained}`).toBe(true)
      expect(superagentToolGuard({ member: pm, tool: retained }), `pm guard ${retained}`).toBeUndefined()
    }
    for (const local of disallowedLocalTools) {
      expect(pmSurface.allowed.has(local), `pm disallowed ${local}`).toBe(false)
      expect(superagentToolGuard({ member: pm, tool: local })).toContain('capability-pack')
    }
    expect(pmSurface.allowed.has('web_search')).toBe(false)
    expect(superagentToolGuard({ member: pm, tool: 'web_search' })).toContain('capability-pack')
  })

  it('resolves specialist permissions across none / read / read-write, shell, web, dispatch, specificTools, deniedTools, and companion preset', () => {
    const customNone: Superagent = {
      id: 'session-spec-none', name: 'Custom', role: 'specialist', layer: 'specialist', createdAt: '',
    }
    const customSurface = resolveResidentToolSurface(customNone)
    expect(new Set(customSurface.inherited)).toEqual(new Set([...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, 'issue', 'pr']))
    expect(customSurface.allowed.has('superagent_workspace_tree')).toBe(false)
    expect(customSurface.allowed.has('superagent_workspace_read')).toBe(false)
    expect(superagentToolGuard({ member: customNone, tool: 'read' })).toMatch(/toolPolicy/)
    expect(superagentToolGuard({ member: customNone, tool: 'superagent_workspace_read' })).toMatch(/filesystem read/)
    expect(superagentToolGuard({ member: customNone, tool: 'task_dispatch' })).toMatch(/toolPolicy/)

    const reader: Superagent = {
      id: 'session-arch', name: 'Architect', role: 'specialist', layer: 'specialist', roleKind: 'architect', createdAt: '',
    }
    const readerSurface = resolveResidentToolSurface(reader)
    for (const toolName of [...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...READ_FS_TOOLS, ...WEB_TOOLS]) {
      expect(readerSurface.allowed.has(toolName), `architect ${toolName}`).toBe(true)
    }
    expect(readerSurface.allowed.has('superagent_workspace_tree')).toBe(true)
    expect(readerSurface.allowed.has('superagent_workspace_read')).toBe(true)
    expect(readerSurface.inherited).not.toContain('superagent_workspace_tree')
    expect(readerSurface.inherited).not.toContain('superagent_workspace_read')
    for (const denied of [...WRITE_FS_TOOLS, ...SHELL_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]) {
      expect(readerSurface.allowed.has(denied), `architect denied ${denied}`).toBe(false)
      expect(superagentToolGuard({ member: reader, tool: denied })).toMatch(/toolPolicy/)
    }

    const developer: Superagent = {
      id: 'session-dev', name: 'Developer', role: 'specialist', layer: 'specialist', roleKind: 'developer',
      toolPolicy: {
        filesystem: 'read-write',
        shell: true,
        web: true,
        dispatch: true,
        specificTools: ['lsp', 'custom_mcp_tool'],
        deniedTools: ['pwsh', 'web_fetch'],
      },
      createdAt: '',
    }
    const devSurface = resolveResidentToolSurface(developer)
    for (const allowed of ['read', 'write', 'edit', 'apply_patch', 'bash', 'jobs', 'pty', 'pty_panel', 'web_search', 'task_dispatch', 'lsp', 'custom_mcp_tool']) {
      expect(devSurface.allowed.has(allowed), `dev ${allowed}`).toBe(true)
    }
    expect(devSurface.allowed.has('pwsh')).toBe(false)
    expect(devSurface.allowed.has('web_fetch')).toBe(false)

    const companion: Superagent = {
      id: 'session-comp', name: 'Companion', role: 'specialist', layer: 'specialist', roleKind: 'companion', createdAt: '',
    }
    const compSurface = resolveResidentToolSurface(companion)
    for (const allowed of [...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...READ_FS_TOOLS, ...WEB_TOOLS,
      'skill', 'telemetry_read', 'task_get', 'task_list', 'exemplar_capture']) {
      expect(compSurface.allowed.has(allowed), `companion ${allowed}`).toBe(true)
    }
    for (const denied of [...WRITE_FS_TOOLS, ...SHELL_TOOLS, 'task_dispatch']) {
      expect(compSurface.allowed.has(denied), `companion denied ${denied}`).toBe(false)
    }

    // Companion with explicit toolPolicy override can subtract a preset tool and enable fenced read-write.
    const editableCompanion: Superagent = {
      ...companion,
      toolPolicy: { filesystem: 'read-write', shell: false, web: true, dispatch: false, deniedTools: ['skill'] },
    }
    const editCompSurface = resolveResidentToolSurface(editableCompanion)
    expect(editCompSurface.allowed.has('write')).toBe(true)
    expect(editCompSurface.allowed.has('skill')).toBe(false)
    expect(editCompSurface.allowed.has('exemplar_capture')).toBe(true)

    // deniedTools opts PMs and read-capable specialists out of plugin-owned workspace read tools.
    const deniedPm: Superagent = {
      id: 'session-pm-denied', name: 'Denied PM', role: 'specialist', layer: 'pm',
      toolPolicy: { filesystem: 'none', shell: false, web: false, dispatch: true, deniedTools: ['superagent_workspace_read'] },
      createdAt: '',
    }
    const deniedPmSurface = resolveResidentToolSurface(deniedPm)
    expect(deniedPmSurface.allowed.has('superagent_workspace_tree')).toBe(true)
    expect(deniedPmSurface.allowed.has('superagent_workspace_read')).toBe(false)
    expect(superagentToolGuard({ member: deniedPm, tool: 'superagent_workspace_read' })).toMatch(/toolPolicy\.deniedTools/)

    const deniedDev: Superagent = {
      ...developer,
      toolPolicy: { ...developer.toolPolicy!, deniedTools: ['pwsh', 'web_fetch', 'superagent_workspace_tree'] },
    }
    const deniedDevSurface = resolveResidentToolSurface(deniedDev)
    expect(deniedDevSurface.allowed.has('superagent_workspace_tree')).toBe(false)
    expect(deniedDevSurface.allowed.has('superagent_workspace_read')).toBe(true)
    expect(superagentToolGuard({ member: deniedDev, tool: 'superagent_workspace_tree' })).toMatch(/filesystem read/)
  })
})

describe('specialist workspace write-path fence', () => {
  it('allows writes inside member.directory and blocks missing paths, outside paths, .. traversal, apply_patch escapes, and symlink escapes', () => {
    const root = tempDir('phase2-fence-ws-')
    const outside = tempDir('phase2-fence-out-')
    const stateDir = tempDir('phase2-fence-state-')
    mkdirSync(join(root, 'src'), { recursive: true })
    symlinkSync(outside, join(root, 'escape-link'))

    const dev: Superagent = {
      id: 'session-dev-fence', sessionId: 'session-dev-fence', name: 'Dev', role: 'specialist',
      layer: 'specialist', roleKind: 'developer', directory: root, createdAt: '',
    }

    // Allowed inside workspace (absolute, relative, and apply_patch).
    expect(superagentToolGuard({ member: dev, tool: 'write', args: { file_path: join(root, 'src', 'app.ts') }, baseCwd: root, stateDir })).toBeUndefined()
    expect(superagentToolGuard({ member: dev, tool: 'edit', args: { path: 'src/app.ts' }, baseCwd: root, stateDir })).toBeUndefined()
    expect(superagentToolGuard({
      member: dev, tool: 'apply_patch',
      args: { patch: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch' },
      baseCwd: root, stateDir,
    })).toBeUndefined()

    // Fail-closed: missing path, outside path, `..` traversal, symlink escape, and apply_patch escape.
    expect(superagentToolGuard({ member: dev, tool: 'write', args: {}, baseCwd: root, stateDir })).toMatch(/fenced to this resident's workspace/)
    expect(superagentToolGuard({ member: dev, tool: 'write', args: { file_path: join(outside, 'evil.ts') }, baseCwd: root, stateDir })).toMatch(/fenced/)
    expect(superagentToolGuard({ member: dev, tool: 'edit', args: { path: '../evil.ts' }, baseCwd: root, stateDir })).toMatch(/fenced/)
    expect(superagentToolGuard({ member: dev, tool: 'write', args: { file_path: join(root, 'src', '..', '..', 'outside.ts') }, baseCwd: root, stateDir })).toMatch(/fenced/)
    expect(superagentToolGuard({ member: dev, tool: 'write', args: { file_path: join(root, 'escape-link', 'pwn.ts') }, baseCwd: root, stateDir })).toMatch(/fenced/)
    expect(superagentToolGuard({
      member: dev, tool: 'apply_patch',
      args: { patch: '*** Begin Patch\n*** Update File: src/ok.ts\n*** Add File: ../escape.ts\n*** End Patch' },
      baseCwd: root, stateDir,
    })).toMatch(/fenced/)

    // Unbound specialist falls back to fencing inside its own role directory, never stateDir root.
    const unbound: Superagent = {
      id: 'session-unbound-dev', sessionId: 'session-unbound-dev', name: 'Unbound', role: 'specialist',
      layer: 'specialist', roleKind: 'developer', createdAt: '',
    }
    const roleDir = sessionWorkingDirectory(unbound, stateDir)
    expect(superagentToolGuard({ member: unbound, tool: 'write', args: { file_path: join(roleDir, 'notes.md') }, baseCwd: roleDir, stateDir })).toBeUndefined()
    expect(superagentToolGuard({ member: unbound, tool: 'write', args: { file_path: join(stateDir, 'orchestrator.sqlite') }, baseCwd: roleDir, stateDir })).toMatch(/fenced/)

    // Disabling writeFenceToWorkspace explicitly lifts the workspace boundary check.
    const unfenced: Superagent = {
      ...dev,
      toolPolicy: { filesystem: 'read-write', shell: true, web: false, dispatch: false, writeFenceToWorkspace: false },
    }
    expect(superagentToolGuard({ member: unfenced, tool: 'write', args: { file_path: join(outside, 'allowed.ts') }, baseCwd: root, stateDir })).toBeUndefined()
  })
})

describe('native guard vs /orchestrator/mcp parity, hot refresh, and createNative', () => {
  it('enforces the exact same guard (including write fence and demotion) on native guard and AcpMcpServer', async () => {
    const workspace = tempDir('phase2-mcp-ws-')
    const outside = tempDir('phase2-mcp-out-')
    const dev: Superagent = {
      id: 'session-dev-1', sessionId: 'session-dev-1', name: 'Dev', role: 'specialist',
      layer: 'specialist', roleKind: 'developer', directory: workspace, createdAt: '',
    }
    const roster = [dev]
    const h = createSessionHarness(roster)
    await h.sessions.ensure('session-dev-1', sessionWorkingDirectory(dev, h.stateDir), 'Dev', 'superagent')
    const nativeGuard = h.guards.get('session-dev-1')!

    const writeTool = tool({
      name: 'write',
      description: 'Write file',
      schema: z.object({ file_path: z.string() }),
      execute: async args => ({ written: args.file_path }),
    })
    const server = new AcpMcpServer({
      superagents: () => roster,
      port: () => 3082,
      toolsFor: () => [writeTool],
      refusal: (member, name, args) => superagentToolRefusal(h.store as never, member.id, name, {
        args,
        baseCwd: member.directory ?? h.stateDir,
        stateDir: h.stateDir,
      }),
    })
    const callMcp = async (args: Record<string, unknown>) => {
      let status = 0, body = ''
      const req = {
        method: 'POST', url: '/orchestrator/mcp',
        headers: { authorization: `Bearer ${server.token('session-dev-1')}`, 'x-superagent-session': 'session-dev-1', 'content-type': 'application/json' },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write', arguments: args } }))
        },
      }
      const res = { writeHead: (code: number) => { status = code }, end: (text?: string) => { body = text ?? '' }, on: () => {} }
      await server.handle(req as never, res as never)
      return { status, json: JSON.parse(body) as Record<string, unknown> }
    }

    // Inside workspace: both allow.
    const insidePath = join(workspace, 'ok.ts')
    expect(nativeGuard({ name: 'write', arguments: { file_path: insidePath } })).toBeUndefined()
    const okResp = await callMcp({ file_path: insidePath })
    expect(okResp.status).toBe(200)
    expect((okResp.json.result as { isError?: boolean }).isError).toBeUndefined()

    // Outside workspace: both refuse with the identical fence message.
    const outsidePath = join(outside, 'bad.ts')
    const nativeMsg = nativeGuard({ name: 'write', arguments: { file_path: outsidePath } })
    expect(nativeMsg).toMatch(/fenced/)
    const refusedResp = await callMcp({ file_path: outsidePath })
    expect(refusedResp.status).toBe(200)
    expect((refusedResp.json.result as { isError?: boolean; content: { text: string }[] }).isError).toBe(true)
    expect((refusedResp.json.result as { content: { text: string }[] }).content[0]?.text).toBe(nativeMsg)

    // Demoting (`resident: false`) immediately revokes both native guard and MCP endpoint access.
    dev.resident = false
    expect(nativeGuard({ name: 'write', arguments: { file_path: insidePath } })).toMatch(/disabled/)
    expect((await callMcp({ file_path: insidePath })).status).toBe(403)
    h.sessions.dispose()
  })

  it('hot-reloads tool mask and guard immediately via refreshRestrictionsFor without restarting', async () => {
    const member: Superagent = {
      id: 'session-spec-hot', sessionId: 'session-spec-hot', name: 'Hot Spec', role: 'specialist',
      layer: 'specialist', roleKind: 'architect', createdAt: '',
    }
    const h = createSessionHarness([member])
    await h.sessions.ensure('session-spec-hot', sessionWorkingDirectory(member, h.stateDir), 'Hot Spec', 'superagent')
    expect(h.allows.get('session-spec-hot')).toContain('read')
    expect(h.allows.get('session-spec-hot')).not.toContain('bash')
    expect(h.allows.get('session-spec-hot')).not.toContain('write')
    const guard = h.guards.get('session-spec-hot')!
    expect(guard({ name: 'bash' })).toMatch(/toolPolicy/)

    // Mutate policy to grant shell + read-write and hot-refresh.
    member.toolPolicy = { filesystem: 'read-write', shell: true, web: true, dispatch: false, specificTools: ['lsp'] }
    expect(h.sessions.refreshRestrictionsFor('session-spec-hot')).toBe(true)
    expect(h.allows.get('session-spec-hot')).toContain('bash')
    expect(h.allows.get('session-spec-hot')).toContain('write')
    expect(h.allows.get('session-spec-hot')).toContain('lsp')
    expect(guard({ name: 'bash' })).toBeUndefined()

    // Promote layer to PM -> immediately strips local tools and restores Layer B.
    member.layer = 'pm'
    expect(h.sessions.refreshRestrictionsFor('session-spec-hot')).toBe(true)
    expect(h.allows.get('session-spec-hot')).not.toContain('bash')
    expect(h.allows.get('session-spec-hot')).not.toContain('read')
    expect(h.allows.get('session-spec-hot')).toContain('task_dispatch')
    expect(guard({ name: 'bash' })).toContain('capability-pack')
    h.sessions.dispose()
  })

  it('mints native session-<uuid> via Sessions.createNative omitting sessionId and declares the role identity capabilities', async () => {
    const roster: Superagent[] = []
    const h = createSessionHarness(roster)
    const { sessionId, agent } = await h.sessions.createNative(h.stateDir, 'Native Dev', 'superagent', mintedId => {
      roster.push({
        id: mintedId, sessionId: mintedId, name: 'Native Dev', role: 'specialist',
        resident: true, layer: 'specialist', roleKind: 'developer', directory: h.stateDir, createdAt: '',
      })
    })
    expect(sessionId).toBe('session-native-1')
    expect(agent.id).toBe('session-native-1')
    // Must omit sessionId when calling DSH sessionController.create.
    expect(h.createCalls).toHaveLength(1)
    expect(h.createCalls[0]).not.toHaveProperty('sessionId')
    expect(h.renames).toContainEqual({ sessionId: 'session-native-1', title: 'Native Dev' })
    // Cross-repo 1ACP session_capability_declare contract adds the acp-pm/v1 optional roleKind/roleId identity.
    expect(h.bindSession).toHaveBeenCalledWith('session-native-1',
      { pm: false, resident: true, homeCwd: h.stateDir, roleKind: 'specialist', roleId: 'session-native-1' })
    h.sessions.dispose()
  })
})

describe('unified resident HTTP routes, legacyId fallback, and orchestrator_read superagents', () => {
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

  it('supports PUT/DELETE sessions/:sessionId/resident, POST superagents with native id minting, legacyId fallback, and enriched superagents resource', async () => {
    const stateDir = tempDir('resident-http-state-')
    const alphaDir = tempDir('resident-http-alpha-')
    const repo = new MemoryRepositories()
    const engine = new Engine({
      repo, stateDir, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
      assessor: { request: vi.fn(), release: vi.fn() },
      executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
      outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
    })
    const alice = engine.ensureAlice(stateDir, 'session-root-alice')
    repo.team.superagents.save({
      id: 'superagent-pm-alpha', sessionId: 'superagent-pm-alpha', legacyId: 'pm-alpha',
      name: 'Alpha PM', role: 'specialist', layer: 'pm', level: 1, resident: true,
      directory: alphaDir, createdAt: '2026-01-01T00:00:00Z',
    })
    const released: string[] = []
    const refreshed: string[] = []
    let nativeCount = 0
    const call = mountHttp({
      machine: { stateDir },
      store: { team: repo.team, tickets: repo.tickets, get: () => undefined },
      engine,
      sessions: { status: () => ({}), notify: () => {}, delivery: async () => 'injected', refreshRestrictionsFor: (id: string) => { refreshed.push(id); return true } },
      createNativeSession: async () => `session-minted-${++nativeCount}`,
      ensureSuperagentSession: async () => {},
      releaseSession: (id: string) => { released.push(id) },
      promote: async (req: { sourceSessionId: string; mode?: 'inherit' | 'fork' | 'bind'; directory?: string; newSuperagent?: { name: string; layer?: 'pm' | 'specialist'; roleKind?: string; parentSessionId?: string } }) => {
        const sid = `session-promoted-${++nativeCount}`
        const created = engine.addSuperagent({
          id: sid, sessionId: sid, resident: true, name: req.newSuperagent?.name ?? sid,
          role: 'specialist', layer: req.newSuperagent?.layer ?? 'specialist',
          promotedFromSessionId: req.sourceSessionId,
          ...req.newSuperagent?.roleKind ? { roleKind: req.newSuperagent.roleKind as Superagent['roleKind'] } : {},
          ...req.newSuperagent?.parentSessionId ? { parentSessionId: req.newSuperagent.parentSessionId } : {},
          ...req.directory ? { directory: req.directory } : {},
          createdAt: '',
        })
        return { id: created.id, sessionId: sid, sourceSessionId: req.sourceSessionId, mode: 'inherit' as const, archived: true,
          ...created.directory ? { directory: created.directory } : {} }
      },
    })

    // POST superagents without slug id mints logical sa-<uuid> paired with native session-<uuid>.
    const createdResp = await call('POST', 'superagents', {
      name: 'Alpha Dev', layer: 'specialist', roleKind: 'developer', directory: alphaDir,
      parentSessionId: 'superagent-pm-alpha',
    })
    const createdId = String(createdResp.body.id)
    expect(createdId).toMatch(/^sa-/)
    expect(createdResp).toMatchObject({ status: 200, body: { id: createdId, sessionId: 'session-minted-1' } })

    // legacyId alias fallback works on POST superagents/:id.
    const aliasUpdate = await call('POST', 'superagents/pm-alpha', { name: 'Alpha PM Renamed' })
    expect(aliasUpdate).toEqual({ status: 200, body: { id: 'superagent-pm-alpha' } })
    expect(engine.superagent('superagent-pm-alpha')?.name).toBe('Alpha PM Renamed')
    expect(refreshed).toContain('superagent-pm-alpha')

    // Legacy in-place bind is explicitly refused with HTTP 400.
    const refusedBind = await call('PUT', 'sessions/session-ordinary-1/resident', {
      mode: 'bind', name: 'Alpha Companion', layer: 'specialist', roleKind: 'companion', directory: alphaDir,
    })
    expect(refusedBind).toMatchObject({ status: 400 })
    expect(String(refusedBind.body.error)).toContain('In-place bind is no longer supported')

    // PUT sessions/:sessionId/resident promotes an ordinary session into a new resident session via memory inheritance.
    const promoteResp = await call('PUT', 'sessions/session-ordinary-1/resident', {
      name: 'Alpha Companion', layer: 'specialist', roleKind: 'companion', directory: alphaDir,
    })
    expect(promoteResp).toMatchObject({
      status: 200,
      body: { id: 'session-promoted-2', sessionId: 'session-promoted-2', sourceSessionId: 'session-ordinary-1', mode: 'inherit', resident: true },
    })

    // DELETE sessions/:sessionId/resident demotes while preserving the record and releasing decoration.
    const demoteResp = await call('DELETE', 'sessions/session-promoted-2/resident')
    expect(demoteResp).toEqual({ status: 200, body: { id: 'session-promoted-2', sessionId: 'session-promoted-2', resident: false } })
    expect(engine.superagent('session-promoted-2')?.resident).toBe(false)
    expect(released).toContain('session-promoted-2')

    // Root Alice cannot be demoted.
    expect(await call('DELETE', `sessions/${alice.id}/resident`)).toMatchObject({ status: 400, body: { code: 'builtinProtected' } })

    // PUT sessions/:sessionId/resident re-activates the already-owned demoted record cleanly.
    const reactivateResp = await call('PUT', 'sessions/session-promoted-2/resident', { name: 'Alpha Companion v2' })
    expect(reactivateResp).toMatchObject({ status: 200, body: { id: 'session-promoted-2', sessionId: 'session-promoted-2', mode: 'inherit', resident: true } })
    expect(engine.superagent('session-promoted-2')).toMatchObject({ resident: true, name: 'Alpha Companion v2' })

    // Re-activating with the SAME effective agentPreset is a no-op; changing preset or passing model returns 400 pointing to rotate-session.
    const samePresetResp = await call('PUT', 'sessions/session-promoted-2/resident', { agentPreset: 'dsh-superagent-superagent' })
    expect(samePresetResp.status).toBe(200)
    const changedPresetResp = await call('PUT', 'sessions/session-promoted-2/resident', { agentPreset: 'oneagents-acp-agy2-pm' })
    expect(changedPresetResp.status).toBe(400)
    expect(String(changedPresetResp.body.error)).toContain('rotate-session')
    const modelResp = await call('PUT', 'sessions/session-promoted-2/resident', { model: { provider: 'openai', model: 'gpt-5' } })
    expect(modelResp.status).toBe(400)
    expect(String(modelResp.body.error)).toContain('rotate-session')

    // orchestrator_read superagents exposes resident, isRoot, roleKind, parentSessionId, effectiveParentSessionId, parentSource.
    const resourceHost = {
      store: { team: repo.team },
      masterId: 'master',
      settings: { view: () => ({}), block: () => ({}) },
      sessions: { status: () => ({}), modelRetry: () => ({}) },
    } as unknown as MainResourceHost
    const read = await readResource(resourceHost, 'superagents', 0, 50) as { items: Record<string, unknown>[] }
    expect(read.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: alice.id, resident: true, isRoot: true, parentSource: 'root' }),
      expect.objectContaining({
        id: createdId, sessionId: 'session-minted-1', resident: true, roleKind: 'developer',
        parentSessionId: 'superagent-pm-alpha', effectiveParentSessionId: 'superagent-pm-alpha', parentSource: 'explicit',
      }),
      expect.objectContaining({
        id: 'session-promoted-2', resident: true, roleKind: 'companion',
        effectiveParentSessionId: 'superagent-pm-alpha', parentSource: 'path',
      }),
    ]))
  })
})
