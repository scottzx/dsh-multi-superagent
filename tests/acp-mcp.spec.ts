/**
 * PR 21: an external ACP superagent Session (`agy2`, `claude`, `codex`, `grok`) reaches the very same team and coach
 * tools a native Superagent Session has, over a Streamable HTTP MCP endpoint on the DSH Web server. No subprocess is
 * spawned, and the endpoint is fenced by a per-process HMAC token, the loopback interface, and the roster's live state.
 *
 * The host half covers the `oneagentsAcpMcp` provider (who is offered the endpoint and who is not), the request fence
 * (`405`/`403`/`401` and the zero-residue rule when a superagent is disabled or rebound), and the full JSON-RPC loop on a
 * running Runtime — including a real organization mutation that syncs its Workbench room and the retired
 * `superagent_delegate` being refused.
 */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { ACP_MCP_MAX_BODY_BYTES, AcpMcpServer, resolveAcpMcpServer, type AcpMcpHttpServer, type AcpMcpSessionContext } from '../src/app/acp-mcp.ts'
import { superagentToolRefusal } from '../src/app/sessions.ts'
import { tool } from '../src/app/tools/tool.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { fakeRoomWorkbench } from './fixtures/room-workbench.ts'
import type { WorkbenchClient } from '../src/app/workbench-client.ts'

const MCP_PATH = '/orchestrator/mcp'
/** A `session-<uuid>` id, as a promoted ordinary Session has. */
const FORKED = 'session-9f2c1d7a-4b6e-4c1f-9a3d-2e5b8c7d1a4f'

/**
 * Register a fake `oneagentsAcpMcp` on the fixture's context and collect what a plugin registers on it, including the
 * release a `Runtime.stop()` runs.
 */
function acpRegistry(host: Host) {
  const providers: { id: string; order?: number; resolve: (context: AcpMcpSessionContext) => unknown }[] = []
  const released: string[] = []
  const registry = {
    register(provider: { id: string; order?: number; resolve: (context: AcpMcpSessionContext) => unknown }) {
      providers.push(provider)
      return () => { released.push(provider.id) }
    },
  }
  host.ctx.reflect.provide('oneagentsAcpMcp', registry)
  return {
    providers, released,
    /** The provider `dsh-superagent` registered, once the injection has run. */
    async ours() {
      for (let attempt = 0; attempt < 100 && !providers.some(provider => provider.id === 'dsh-superagent'); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      const provider = providers.find(item => item.id === 'dsh-superagent')
      if (!provider) throw new Error('dsh-superagent registered no ACP MCP provider')
      return provider
    },
  }
}

/** The ACP handshake context of a Session, as `oneagents-acp` builds it. */
const handshake = (sessionId: string, agent = 'agy2', extra: Partial<AcpMcpSessionContext> = {}): AcpMcpSessionContext =>
  ({ sessionId, agent, cwd: '/tmp', lifecycle: 'new', ...extra })

/** The provider's answer for one handshake, narrowed to a single entry. */
const entry = (value: unknown): AcpMcpHttpServer => value as AcpMcpHttpServer

describe('the oneagentsAcpMcp provider', () => {
  it('offers an active superagent its own Session endpoint, default or promoted, and nobody else', async () => {
    const host = await startRuntime()
    try {
      const registry = acpRegistry(host)
      const provider = await registry.ours()
      expect(provider.order).toBe(50)
      // Alice's default Session is served.
      const alice = entry(await provider.resolve(handshake('superagent-alice')))
      expect(alice).toEqual({
        type: 'http',
        name: 'dsh-superagent',
        url: 'http://127.0.0.1:3082/orchestrator/mcp',
        headers: [
          { name: 'Authorization', value: `Bearer ${host.runtime.acpMcp.token('superagent-alice')}` },
          { name: 'X-Superagent-Session', value: 'superagent-alice' },
        ],
      })
      // A promoted superagent addresses its own `session-<uuid>`, which is what the handshake names.
      host.runtime.engine.addSuperagent({ id: 'acp-pm', name: 'ACP PM', role: 'specialist', sessionId: FORKED, createdAt: '' })
      const promoted = entry(await provider.resolve(handshake(FORKED)))
      expect(promoted.url).toBe('http://127.0.0.1:3082/orchestrator/mcp')
      expect(promoted.headers).toEqual([
        { name: 'Authorization', value: `Bearer ${host.runtime.acpMcp.token(FORKED)}` },
        { name: 'X-Superagent-Session', value: FORKED },
      ])
      // An ordinary Session, the person, a companion and an unknown id own no superagent: no endpoint, no cost.
      for (const sessionId of ['session-ordinary', 'superagent-me', 'superagent-companion-acp-pm', 'superagent-nobody']) {
        expect(await provider.resolve(handshake(sessionId)), sessionId).toBeNull()
      }
    } finally { await host.stop() }
  })

  it('withholds the endpoint from a disabled superagent and from an agent without HTTP MCP', async () => {
    const host = await startRuntime()
    try {
      const provider = await acpRegistry(host).ours()
      host.runtime.engine.addSuperagent({ id: 'acp-pm', name: 'ACP PM', role: 'specialist', sessionId: FORKED, createdAt: '' })
      expect(entry(await provider.resolve(handshake(FORKED))).type).toBe('http')
      host.runtime.engine.updateSuperagent('acp-pm', { disabled: { at: '2026-12-01T00:00:00Z', by: 'panel' } })
      expect(await provider.resolve(handshake(FORKED))).toBeNull()
      host.runtime.engine.updateSuperagent('acp-pm', { disabled: null })
      // An adapter that advertised MCP but not HTTP must not receive an HTTP entry: the handshake would break.
      expect(await provider.resolve(handshake(FORKED, 'claude', { mcpCapabilities: { http: false, sse: true } }))).toBeNull()
      // Nor may an adapter that advertised nothing at all, when it is not a known HTTP-capable one.
      expect(await provider.resolve(handshake(FORKED, 'some-other-agent'))).toBeNull()
      // An explicit `http: true` is enough for any adapter.
      expect(entry(await provider.resolve(handshake(FORKED, 'some-other-agent', { mcpCapabilities: { http: true } }))).type).toBe('http')
      // An adapter that advertised nothing, and is known to speak HTTP MCP, is served.
      for (const agent of ['agy', 'agy1', 'agy2', 'antigravity', 'claude', 'claude-code', 'codex', 'grok']) {
        expect(entry(await provider.resolve(handshake(FORKED, agent))).name, agent).toBe('dsh-superagent')
      }
      // Alice's default Session is served the same way.
      expect(entry(await provider.resolve(handshake('superagent-alice', 'codex'))).name).toBe('dsh-superagent')
    } finally { await host.stop() }
  })

  it('releases the provider when the Runtime stops', async () => {
    const host = await startRuntime()
    const registry = acpRegistry(host)
    await registry.ours()
    expect(registry.released).toEqual([])
    await host.runtime.stop()
    expect(registry.released).toEqual(['dsh-superagent'])
    // The fixture's `stop()` would stop an already stopped Runtime, which is idempotent, then clean the directory up.
    await host.stop()
  })

  it('resolves through a plain structural host, without any ACP dependency', () => {
    const server = new AcpMcpServer({ superagents: () => [{ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' }],
      port: () => 4321, toolsFor: () => [] })
    const host = { superagents: () => [{ id: 'pm', name: 'PM', role: 'specialist' as const, createdAt: '' }], port: () => 4321 }
    expect(resolveAcpMcpServer(handshake('superagent-pm', 'codex'), server, host)).toEqual({
      type: 'http', name: 'dsh-superagent', url: 'http://127.0.0.1:4321/orchestrator/mcp',
      headers: [{ name: 'Authorization', value: `Bearer ${server.token('superagent-pm')}` },
        { name: 'X-Superagent-Session', value: 'superagent-pm' }],
    })
    expect(resolveAcpMcpServer(handshake('superagent-ghost', 'codex'), server, host)).toBeNull()
  })
})

describe('the /orchestrator/mcp fence', () => {
  /** A running host with a promoted superagent on its own Session, and the headers its agent sends. */
  async function mcpHost() {
    const host = await startRuntime()
    host.runtime.engine.addSuperagent({ id: 'acp-pm', name: 'ACP PM', role: 'specialist', sessionId: FORKED, createdAt: '' })
    const headers = { authorization: `Bearer ${host.runtime.acpMcp.token(FORKED)}`, 'x-superagent-session': FORKED,
      'content-type': 'application/json' }
    const call = (body: unknown, overrides: Record<string, string | undefined> = {}, method = 'POST', path = MCP_PATH) => {
      const merged = Object.fromEntries(Object.entries({ ...headers, ...overrides }).filter(([, value]) => value !== undefined))
      return host.httpRequest(method, path, { body, headers: merged })
    }
    return { host, headers, call }
  }

  it('accepts only a loopback POST without an Origin and with a matching session token', async () => {
    const { host, call } = await mcpHost()
    try {
      const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }
      // The method, the socket and the Origin are checked before anything is parsed.
      expect(await call(init, {}, 'GET')).toMatchObject({ status: 405 })
      expect(await call(init, {}, 'PUT')).toMatchObject({ status: 405 })
      expect(await host.httpRequest('POST', MCP_PATH, { body: init, headers: { authorization: `Bearer ${host.runtime.acpMcp.token(FORKED)}`,
        'x-superagent-session': FORKED }, remoteAddress: '10.0.0.7' })).toMatchObject({ status: 403 })
      expect(await host.httpRequest('POST', MCP_PATH, { body: init, headers: { authorization: `Bearer ${host.runtime.acpMcp.token(FORKED)}`,
        'x-superagent-session': FORKED }, remoteAddress: '::1' })).toMatchObject({ status: 200 })
      // A browser Origin is refused even from the loopback interface and with a valid token.
      expect(await call(init, { origin: 'http://127.0.0.1:3082' })).toMatchObject({ status: 403 })
      // Missing, malformed and wrong tokens are all 401, and so is a token minted for another Session.
      expect(await call(init, { authorization: undefined })).toMatchObject({ status: 401 })
      expect(await call(init, { authorization: 'Basic abc' })).toMatchObject({ status: 401 })
      expect(await call(init, { authorization: 'Bearer deadbeef' })).toMatchObject({ status: 401 })
      expect(await call(init, { authorization: `Bearer ${host.runtime.acpMcp.token('superagent-alice')}` })).toMatchObject({ status: 401 })
      // A session header that does not match the token is 401, not a hint about which of the two is wrong.
      expect(await call(init, { 'x-superagent-session': 'superagent-alice' })).toMatchObject({ status: 401 })
      expect(await call(init, { 'x-superagent-session': undefined })).toMatchObject({ status: 401 })
      // The happy path still answers a real JSON-RPC result.
      expect(await call(init)).toMatchObject({ status: 200, body: { jsonrpc: '2.0', id: 1,
        result: { protocolVersion: '2025-06-18' } } })
    } finally { await host.stop() }
  })

  it('loses a still-valid token the moment the superagent is disabled or moves to another Session', async () => {
    const { host, call } = await mcpHost()
    try {
      const init = { jsonrpc: '2.0', id: 1, method: 'ping' }
      expect(await call(init)).toMatchObject({ status: 200, body: { result: {} } })
      // Disabling revokes access at once, with the same token and headers.
      host.runtime.engine.updateSuperagent('acp-pm', { disabled: { at: '2026-12-01T00:00:00Z', by: 'panel' } })
      expect(await call(init)).toMatchObject({ status: 403 })
      // Re-enabling restores it; a rebind to another Session does not carry the old Session's authority.
      host.runtime.engine.updateSuperagent('acp-pm', { disabled: null })
      expect(await call(init)).toMatchObject({ status: 200 })
      host.runtime.engine.updateSuperagent('acp-pm', { sessionId: 'session-rebound' })
      expect(await call(init)).toMatchObject({ status: 403 })
      // Moving back to the Session the token was minted for restores access: the fence follows the roster, not a cache.
      host.runtime.engine.updateSuperagent('acp-pm', { sessionId: FORKED })
      expect(await call(init)).toMatchObject({ status: 200 })
      // Removing the superagent is 403 with that same, otherwise still-correct token.
      host.runtime.store.db.prepare('DELETE FROM superagent WHERE id=?').run('acp-pm')
      expect(await call(init)).toMatchObject({ status: 403 })
    } finally { await host.stop() }
  })

  it('answers a body over 1 MiB with 413 and malformed JSON with -32700', async () => {
    const { host, call } = await mcpHost()
    try {
      const oversized = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(ACP_MCP_MAX_BODY_BYTES) } })
      expect(await call(oversized)).toMatchObject({ status: 413 })
      expect(await call('{not json')).toMatchObject({ status: 200, body: { error: { code: -32700 } } })
      expect(await call('[]')).toMatchObject({ status: 200, body: { error: { code: -32600 } } })
      expect(await call({ jsonrpc: '2.0', id: 2 })).toMatchObject({ status: 200, body: { error: { code: -32600 } } })
      // JSON-RPC 1.0 is not a 2.0 notification: it is answered with `-32600` and the id it did carry.
      expect(await call({ jsonrpc: '1.0', id: 7, method: 'ping' })).toMatchObject({ status: 200,
        body: { jsonrpc: '2.0', id: 7, error: { code: -32600 } } })
      expect(await call({ jsonrpc: '1.0', method: 'notifications/initialized' })).toMatchObject({ status: 200,
        body: { error: { code: -32600 } } })
      expect(await call({ id: 8, method: 'ping' })).toMatchObject({ status: 200, body: { id: 8, error: { code: -32600 } } })
      // The protocol is still healthy afterwards.
      expect(await call({ jsonrpc: '2.0', id: 9, method: 'ping' })).toMatchObject({ status: 200, body: { result: {} } })
    } finally { await host.stop() }
  })

  it('routes only the exact MCP path, and leaves the panel routes to the same-origin check', async () => {
    const { host, call } = await mcpHost()
    try {
      const init = { jsonrpc: '2.0', id: 1, method: 'ping' }
      // A sub-path is not the endpoint: it falls through to the prefix route's own 404.
      expect(await call(init, {}, 'POST', '/orchestrator/mcp/extra')).toMatchObject({ status: 404 })
      // A query string does not change which route matches.
      expect(await call(init, {}, 'POST', '/orchestrator/mcp?x=1')).toMatchObject({ status: 200, body: { result: {} } })
      // An API route is still behind the same-origin check, which the MCP headers do not satisfy.
      expect(await host.httpRequest('GET', '/orchestrator/api/state', { headers: { authorization: `Bearer ${host.runtime.acpMcp.token(FORKED)}`,
        'x-superagent-session': FORKED } }))
        .toMatchObject({ status: 403, body: { error: 'Same-origin management request required' } })
    } finally { await host.stop() }
  })
})

describe('the Streamable HTTP MCP surface', () => {
  /** A host whose `acp-pm` superagent leads a group, so its tools have something real to act on. */
  async function mcpHost() {
    const roomStore = fakeRoomWorkbench()
    const host = await startRuntime(undefined, { workbench: roomStore.workbench as unknown as WorkbenchClient })
    host.runtime.engine.addSuperagent({ id: 'acp-pm', name: 'ACP PM', role: 'specialist', sessionId: FORKED, createdAt: '' })
    host.runtime.engine.addSuperagent({ id: 'acp-extra', name: 'ACP Extra', role: 'specialist', createdAt: '' })
    host.runtime.engine.addTeam({ id: 'acp-group', name: 'ACP Group', kind: 'group', memberIds: ['acp-pm', 'alice'], leadId: 'acp-pm', createdAt: '' })
    const headers = { authorization: `Bearer ${host.runtime.acpMcp.token(FORKED)}`, 'x-superagent-session': FORKED,
      'content-type': 'application/json' }
    let seq = 0
    const rpc = (method: string, params?: Record<string, unknown>) =>
      host.httpRequest('POST', MCP_PATH, { headers, body: { jsonrpc: '2.0', id: ++seq, method, ...params ? { params } : {} } })
    const notify = (method: string, params?: Record<string, unknown>) =>
      host.httpRequest('POST', MCP_PATH, { headers, body: { jsonrpc: '2.0', method, ...params ? { params } : {} } })
    return { host, roomStore, headers, rpc, notify }
  }

  it('negotiates the protocol, accepts notifications with 202, and answers ping', async () => {
    const { host, rpc, notify } = await mcpHost()
    try {
      // A supported version is echoed; an unsupported or missing one falls back to 2025-03-26.
      expect((await rpc('initialize', { protocolVersion: '2025-06-18' })).body).toEqual({ jsonrpc: '2.0', id: expect.any(Number),
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'dsh-superagent', version: '1.0.0' } } })
      expect((await rpc('initialize', { protocolVersion: '2025-03-26' })).body).toMatchObject({ result: { protocolVersion: '2025-03-26' } })
      expect((await rpc('initialize', { protocolVersion: '2024-11-05' })).body).toMatchObject({ result: { protocolVersion: '2024-11-05' } })
      expect((await rpc('initialize', { protocolVersion: '1999-01-01' })).body).toMatchObject({ result: { protocolVersion: '2025-03-26' } })
      expect((await rpc('initialize')).body).toMatchObject({ result: { protocolVersion: '2025-03-26' } })
      // A notification is never answered: 202 and no body.
      expect(await notify('notifications/initialized')).toMatchObject({ status: 202, text: '' })
      expect(await notify('notifications/cancelled', { requestId: 1 })).toMatchObject({ status: 202, text: '' })
      expect(await rpc('ping')).toMatchObject({ status: 200, body: { result: {} } })
      // An unknown method is a JSON-RPC error, not a crash.
      expect((await rpc('resources/list')).body).toMatchObject({ error: { code: -32601 } })
    } finally { await host.stop() }
  })

  it('lists exactly the tools the native Session has, with their real input schemas', async () => {
    const { host, rpc } = await mcpHost()
    try {
      // Provision the native DSH Session so both surfaces exist at once.
      await host.runtime.ensureSuperagentSession(host.runtime.engine.superagent('acp-pm')!)
      const body = (await rpc('tools/list')).body as { result: { tools: { name: string; description: string; inputSchema: Record<string, unknown> }[] } }
      const tools = body.result.tools
      const names = tools.map(tool => tool.name)
      // Only this plugin's organization tools are served here. Room conversation and task execution are inherited from
      // 1ACP Layer A/B and are never duplicated, and the retired delegation/coach proxies must not come back.
      for (const name of ['superagent_team_add_member', 'superagent_team_remove_member', 'superagent_team_spawn_subagent',
        'superagent_workspace_tree', 'superagent_workspace_read']) {
        expect(names, name).toContain(name)
      }
      for (const name of ['superagent_team_message', 'superagent_team_read', 'superagent_team_report', 'superagent_team_propose',
        'superagent_team_dispatch', 'superagent_delegate', 'superagent_ticket_inspect', 'superagent_ticket_approve', 'superagent_ticket_reopen',
        'superagent_ticket_stop_or_escalate', 'superagent_targets', 'superagent_exemplar_capture', 'superagent_exemplars',
        'superagent_companion_note', 'task_dispatch', 'task_review', 'approval_list', 'room_post', 'room_history', 'room_members']) {
        expect(names, name).not.toContain(name)
      }
      // The native Session registers the same builder, so the two surfaces cannot drift.
      const native = [...(host.tools.get(FORKED)?.keys() ?? [])].sort()
      expect(native.length).toBeGreaterThan(0)
      expect(names.slice().sort()).toEqual(native)
      for (const tool of tools) {
        expect(tool.description.length, tool.name).toBeGreaterThan(0)
        expect(tool.inputSchema, tool.name).toMatchObject({ type: 'object' })
        // `$schema` is dropped: MCP clients read `inputSchema` as a plain document.
        expect(tool.inputSchema.$schema, tool.name).toBeUndefined()
        expect(tool.inputSchema.properties, tool.name).toBeTypeOf('object')
      }
      const addMember = tools.find(tool => tool.name === 'superagent_team_add_member')!
      expect(addMember.inputSchema).toMatchObject({ type: 'object', required: expect.arrayContaining(['team_id', 'member_id']) })
      expect(Object.keys(addMember.inputSchema.properties as object)).toEqual(expect.arrayContaining(['team_id', 'member_id']))
    } finally { await host.stop() }
  })

  it('mutates organization metadata and syncs the real Workbench room, without a local conversation proxy', async () => {
    const { host, roomStore, rpc } = await mcpHost()
    try {
      const sent = await rpc('tools/call', { name: 'superagent_team_add_member',
        arguments: { team_id: 'acp-group', member_id: 'acp-extra' } })
      expect(sent.body).toMatchObject({ result: { content: [{ type: 'text' }] } })
      const team = host.runtime.engine.team('acp-group')!
      expect(team.memberIds).toContain('acp-extra')
      expect(team.roomId).toBeDefined()
      expect(roomStore.workbench.roomCreate).toHaveBeenCalledTimes(1)
      expect(roomStore.history(team.roomId!)).toEqual([])

      // Delegation is 1ACP's own `task_dispatch` on the same Session, so this endpoint has no delegation tool at all: calling
      // the retired proxy is an unknown method, and nothing is filed or submitted behind the caller's back.
      const delegated = await rpc('tools/call', { name: 'superagent_delegate',
        arguments: { team_id: 'acp-group', text: 'Add the ACP filter', name: 'acp-filter' } })
      expect(delegated.body).toMatchObject({ error: { code: -32602, message: expect.stringContaining('superagent_delegate') } })
      await host.runtime.effects.idle()
      expect(host.runtime.store.tickets.open()).toHaveLength(0)
      expect(host.a2a.submits).toHaveLength(0)
    } finally { await host.stop() }
  })

  it('refuses an unknown tool with -32602 and reports a bad argument as an MCP error result', async () => {
    const { host, rpc } = await mcpHost()
    try {
      expect((await rpc('tools/call', { name: 'superagent_launch_missiles', arguments: {} })).body)
        .toMatchObject({ error: { code: -32602, message: expect.stringContaining('superagent_launch_missiles') } })
      // A missing required argument is a ZodError: an MCP `isError` result, so the turn and the server both continue.
      const invalid = await rpc('tools/call', { name: 'superagent_team_add_member', arguments: { team_id: 'acp-group' } })
      expect(invalid.status).toBe(200)
      expect(invalid.body).toMatchObject({ result: { isError: true, content: [{ type: 'text', text: expect.stringContaining('Invalid parameters') }] } })
      expect((invalid.body as { error?: unknown }).error).toBeUndefined()
      // A domain refusal (a group the superagent does not own) is also an `isError` result, not a 500.
      const refused = await rpc('tools/call', { name: 'superagent_team_add_member',
        arguments: { team_id: 'no-such-group', member_id: 'acp-extra' } })
      expect(refused).toMatchObject({ status: 200, body: { result: { isError: true } } })
      // A non-object `arguments` is refused without running anything.
      expect((await rpc('tools/call', { name: 'superagent_team_remove_member', arguments: 'nope' })).body)
        .toMatchObject({ result: { isError: true, content: [{ type: 'text', text: expect.stringContaining('JSON object') }] } })
      // The server is still healthy after all of that.
      expect((await rpc('ping')).body).toMatchObject({ result: {} })
    } finally { await host.stop() }
  })
})

describe('the ACP MCP server as a tool runner', () => {
  /**
   * A server over a fixed roster with one recorded tool, so a test can see exactly what the endpoint passed the tool:
   * which arguments, and which signal.
   */
  function runner(options: { lifetime?: AbortSignal; refusal?: (superagent: { id: string }, tool: string) => string | undefined } = {}) {
    const calls: { args: unknown; signal: AbortSignal }[] = []
    const roster = [{ id: 'pm', name: 'PM', role: 'specialist' as const, sessionId: 'session-pm', createdAt: '' }]
    const server = new AcpMcpServer({
      superagents: () => roster,
      port: () => 4321,
      toolsFor: () => [tool({ name: 'probe', description: 'Record the call.', schema: z.object({ text: z.string() }).strict(),
        execute: async (args, signal) => { calls.push({ args, signal }); return { ok: true } } })],
      ...options.refusal ? { refusal: options.refusal } : {},
      ...options.lifetime ? { lifetime: options.lifetime } : {},
    })
    const headers = { authorization: `Bearer ${server.token('session-pm')}`, 'x-superagent-session': 'session-pm',
      'content-type': 'application/json' }
    const post = async (body: unknown, closed?: AbortController) => {
      let status = 0, text = ''
      const listeners: (() => void)[] = []
      const req = { method: 'POST', url: '/orchestrator/mcp', headers, socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) } }
      const res = { writeHead: (code: number) => { status = code }, end: (data?: string) => { text = data ?? '' },
        on: (event: string, listener: () => void) => { if (event === 'close') listeners.push(listener) } }
      const answered = server.handle(req as never, res as never)
      if (closed) queueMicrotask(() => { closed.abort(); for (const listener of listeners) listener() })
      await answered
      return { status, body: text ? JSON.parse(text) as Record<string, unknown> : undefined }
    }
    return { server, roster, calls, post }
  }

  it('passes a signal that aborts with the plugin lifetime, and one that aborts when the client leaves', async () => {
    const lifetime = new AbortController()
    const { calls, post } = runner({ lifetime: lifetime.signal })
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe', arguments: { text: 'hi' } } }
    expect(await post(call)).toMatchObject({ status: 200, body: { result: { content: [{ type: 'text' }] } } })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.args).toEqual({ text: 'hi' })
    // Neither the connection closing nor an unrelated abort touches a call that already finished.
    expect(calls[0]!.signal.aborted).toBe(false)
    lifetime.abort()
    // The signal a tool received is the composed one: it is aborted by the lifetime, not by a controller of its own.
    expect(calls[0]!.signal.aborted).toBe(true)
    // A client that goes away aborts its own call without needing the lifetime.
    const closed = new AbortController()
    await post(call, closed)
    expect(calls).toHaveLength(2)
    expect(calls[1]!.signal.aborted).toBe(true)
  })

  it('reads the guard facts from the live store, so a disabled superagent is refused there too', async () => {
    const host = await startRuntime()
    try {
      host.runtime.engine.addSuperagent({ id: 'acp-pm', name: 'ACP PM', role: 'specialist', sessionId: FORKED, createdAt: '' })
      // An active superagent may call its orchestration tools and workspace read tools, and is steered to delegate anything else.
      expect(superagentToolRefusal(host.runtime.store, 'acp-pm', 'superagent_team_add_member')).toBeUndefined()
      expect(superagentToolRefusal(host.runtime.store, 'acp-pm', 'superagent_workspace_read')).toBeUndefined()
      expect(superagentToolRefusal(host.runtime.store, 'acp-pm', 'bash')).toMatch(/capability-pack/)
      // Disabling it refuses everything, which is the same answer its native Session's `tools.guard` gives.
      host.runtime.engine.updateSuperagent('acp-pm', { disabled: { at: '2026-12-01T00:00:00Z', by: 'panel' } })
      expect(superagentToolRefusal(host.runtime.store, 'acp-pm', 'superagent_team_add_member')).toMatch(/disabled/)
      // A superagent that no longer exists is refused the same way, never allowed by default.
      expect(superagentToolRefusal(host.runtime.store, 'nobody', 'superagent_team_add_member')).toMatch(/disabled/)
    } finally { await host.stop() }
  })

  it('refuses a tool the shared superagent guard refuses, before anything executes', async () => {
    const { calls, post } = runner({ refusal: (_superagent, name) => name === 'probe' ? 'This superagent is disabled' : undefined })
    const answered = await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'probe', arguments: { text: 'hi' } } })
    expect(answered).toMatchObject({ status: 200,
      body: { result: { isError: true, content: [{ type: 'text', text: 'This superagent is disabled' }] } } })
    expect((answered.body as { error?: unknown }).error).toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  it('answers -32603 rather than escaping when a response cannot be serialized', async () => {
    // `tools/list` builds its definitions from the host: a host that throws is an unexpected defect, not a bad request.
    const server = new AcpMcpServer({ superagents: () => [{ id: 'pm', name: 'PM', role: 'specialist', sessionId: 'session-pm', createdAt: '' }],
      port: () => 4321, toolsFor: () => { throw new Error('registry exploded') } })
    let status = 0, text = ''
    const req = { method: 'POST', url: '/orchestrator/mcp', socket: { remoteAddress: '127.0.0.1' },
      headers: { authorization: `Bearer ${server.token('session-pm')}`, 'x-superagent-session': 'session-pm' },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list' })) } }
    await server.handle(req as never, { writeHead: (code: number) => { status = code }, end: (data?: string) => { text = data ?? '' } } as never)
    expect(status).toBe(200)
    // The defect is reported against the id it carried, so the agent can settle that request instead of timing it out.
    expect(JSON.parse(text)).toMatchObject({ jsonrpc: '2.0', id: 5, error: { code: -32603, message: expect.stringContaining('registry exploded') } })
  })

  it('serves superagent_workspace_tree and superagent_workspace_read over ACP MCP with boundary, sensitive-file, and role-policy enforcement', async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const ws = mkdtempSync(join(tmpdir(), 'acp-mcp-ws-'))
    const outside = mkdtempSync(join(tmpdir(), 'acp-mcp-out-'))
    mkdirSync(join(ws, 'src'), { recursive: true })
    writeFileSync(join(ws, 'src', 'index.ts'), 'export const hello = 1\n', 'utf8')
    writeFileSync(join(ws, '.env'), 'SECRET=nope\n', 'utf8')
    writeFileSync(join(outside, 'secret.txt'), 'outside\n', 'utf8')
    const host = await startRuntime()
    try {
      const pmId = 'acp-ws-pm'
      const pmSid = 'session-acp-ws-pm'
      const specId = 'acp-ws-none'
      const specSid = 'session-acp-ws-none'
      host.runtime.engine.addSuperagent({
        id: pmId, name: 'WS PM', role: 'specialist', layer: 'pm', sessionId: pmSid, directory: ws, createdAt: '',
      })
      host.runtime.engine.addSuperagent({
        id: specId, name: 'NoFS Spec', role: 'specialist', layer: 'specialist', roleKind: 'custom', sessionId: specSid, directory: ws, createdAt: '',
      })
      const callFor = (sid: string, method: string, params?: Record<string, unknown>) =>
        host.httpRequest('POST', MCP_PATH, {
          headers: { authorization: `Bearer ${host.runtime.acpMcp.token(sid)}`, 'x-superagent-session': sid, 'content-type': 'application/json' },
          body: { jsonrpc: '2.0', id: 1, method, ...params ? { params } : {} },
        })

      // PM lists and invokes both workspace tools successfully.
      const pmList = ((await callFor(pmSid, 'tools/list')).body as { result: { tools: { name: string }[] } }).result.tools.map(t => t.name)
      expect(pmList).toEqual(expect.arrayContaining(['superagent_workspace_tree', 'superagent_workspace_read']))

      const treeRes = (await callFor(pmSid, 'tools/call', { name: 'superagent_workspace_tree', arguments: {} })).body as {
        result: { isError?: boolean; content: { text: string }[] }
      }
      expect(treeRes.result.isError).toBeUndefined()
      expect(JSON.parse(treeRes.result.content[0]!.text)).toMatchObject({ relative_path: '.', counts: { directories: 1, files: 2 } })

      const readRes = (await callFor(pmSid, 'tools/call', { name: 'superagent_workspace_read', arguments: { path: 'src/index.ts' } })).body as {
        result: { isError?: boolean; content: { text: string }[] }
      }
      expect(readRes.result.isError).toBeUndefined()
      expect(JSON.parse(readRes.result.content[0]!.text)).toMatchObject({ relative_path: 'src/index.ts', content: 'export const hello = 1' })

      // Outside path and sensitive files are refused as MCP tool errors.
      const outsideRes = (await callFor(pmSid, 'tools/call', { name: 'superagent_workspace_read', arguments: { path: join(outside, 'secret.txt') } })).body as {
        result: { isError?: boolean; content: { text: string }[] }
      }
      expect(outsideRes.result.isError).toBe(true)
      expect(outsideRes.result.content[0]!.text).toMatch(/outside/)

      const envRes = (await callFor(pmSid, 'tools/call', { name: 'superagent_workspace_read', arguments: { path: '.env' } })).body as {
        result: { isError?: boolean; content: { text: string }[] }
      }
      expect(envRes.result.isError).toBe(true)
      expect(envRes.result.content[0]!.text).toMatch(/sensitive/i)

      // A custom specialist with filesystem: 'none' does not see or execute the workspace read tools.
      const specList = ((await callFor(specSid, 'tools/list')).body as { result: { tools: { name: string }[] } }).result.tools.map(t => t.name)
      expect(specList).not.toContain('superagent_workspace_tree')
      expect(specList).not.toContain('superagent_workspace_read')
      const specCall = (await callFor(specSid, 'tools/call', { name: 'superagent_workspace_read', arguments: { path: 'src/index.ts' } })).body as {
        error?: { code: number; message: string }
      }
      expect(specCall.error?.code).toBe(-32602)
      expect(superagentToolRefusal(host.runtime.store, specId, 'superagent_workspace_read')).toMatch(/filesystem read/)
    } finally {
      await host.stop()
      rmSync(ws, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
