/**
 * The Streamable HTTP MCP surface an external ACP superagent Session uses, and the `oneagentsAcpMcp` provider that
 * advertises it in the ACP handshake.
 *
 * The plugin never spawns a subprocess: the DSH Web server already listens on loopback, so an external agent such as
 * `agy2`, `claude`, `codex` or `grok` reaches the very same tools a native Superagent Session has over
 * `/orchestrator/mcp`. Access is fenced three ways: the request must be a loopback `POST` without an `Origin` header,
 * it must carry an HMAC bearer token derived from the Session id, and the Session must still resolve to an active
 * superagent in the roster at the moment of the request, so a disabled or rebound superagent loses access at once.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { superagentActive, superagentResident, type Superagent } from '../core/index.ts'
import { findSuperagentBySession } from '../executor/superagent.ts'
import type { Tool } from './tools/tool.ts'

/** The most a request body may be; a larger one is refused with `413` instead of buffered. */
export const ACP_MCP_MAX_BODY_BYTES = 1024 * 1024
/** Protocol versions this server negotiates, newest first; the first is what a request naming none gets. */
export const ACP_MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const
/** The protocol version an `initialize` that names none, or an unsupported one, is answered with. */
export const ACP_MCP_DEFAULT_PROTOCOL_VERSION = '2025-03-26'
/** The MCP server name an ACP agent sees, and the provider id in the registry. */
export const ACP_MCP_SERVER_NAME = 'dsh-superagent'
const SERVER_INFO = { name: ACP_MCP_SERVER_NAME, version: '1.0.0' } as const
/** ACP registry/profile ids that support Streamable HTTP MCP without advertising it in `initialize`. */
const HTTP_AGENTS: ReadonlySet<string> = new Set(['agy', 'agy1', 'agy2', 'antigravity', 'claude', 'claude-code', 'codex', 'grok'])
/** Addresses a request may come from: the loopback interface only, in each form Node reports it. */
const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/**
 * One ACP v1 `McpServerHttp` entry, the exact wire shape an agent receives in its session handshake. It is defined here
 * rather than imported so the plugin keeps no runtime dependency on `@1agents/acp-service` or the ACP SDK.
 */
export interface AcpMcpHttpServer {
  type: 'http'
  name: string
  url: string
  headers: { name: string; value: string }[]
}

/** The per-session facts `oneagents-acp` passes a provider when it builds a session handshake. */
export interface AcpMcpSessionContext {
  /** The DSH Session the ACP agent runs, which is how the owning superagent is found. */
  readonly sessionId: string
  /** The ACP registry or profile id, such as `agy2`, `codex`, `claude` or `grok`. */
  readonly agent: string
  /** The Session workspace directory. */
  readonly cwd?: string
  /** Whether the Session is being created or restored. */
  readonly lifecycle?: 'new' | 'restore'
  /** Transports the agent advertised in `initialize`; `undefined` means it advertised none. */
  readonly mcpCapabilities?: { readonly http?: boolean; readonly sse?: boolean }
}

/** A provider registered on `oneagentsAcpMcp`, in the shape that service accepts. */
export interface AcpMcpProvider {
  readonly id: string
  readonly order?: number
  resolve(context: AcpMcpSessionContext): AcpMcpHttpServer | readonly AcpMcpHttpServer[] | null | undefined
}

/** The `oneagentsAcpMcp` service facade this plugin depends on, structurally. */
export interface AcpMcpRegistry {
  register(provider: AcpMcpProvider): () => void
}

/** What the ACP handshake provider reads from the Runtime. */
export interface AcpMcpProviderHost {
  /** Every superagent the deployment knows, read fresh so a disabled or rebound one is seen at once. */
  superagents(): readonly Superagent[]
  /** The loopback port of the DSH Web server that serves `/orchestrator/mcp`. */
  port(): number
}

/** What the MCP server itself needs: the roster, the shared tool builder, and the loopback port. */
export interface AcpMcpHost extends AcpMcpProviderHost {
  /** The tools the DSH Session of `superagent` registers, built by the same builders as the native Session. */
  toolsFor(superagent: Superagent): Tool[]
  /**
   * Why `tool` is refused for `superagent`, or undefined when it may run: the very `superagentToolGuard` its native
   * Session has, so this endpoint cannot become a bypass around that fence.
   */
  refusal?(superagent: Superagent, tool: string, args?: unknown): string | undefined
  /**
   * Aborted when the plugin stops. A tool call in flight is cancelled with it, so a shutdown does not wait out an
   * external agent's long-running call.
   */
  readonly lifetime?: AbortSignal
}

/** One JSON-RPC 2.0 request or notification, as the Streamable HTTP transport carries it. */
interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

/** One JSON-RPC 2.0 response. */
interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string }
}

/** The result of reading a request body: a decoded value, invalid JSON, or a body over the limit. */
type BodyRead = { kind: 'value'; value: unknown } | { kind: 'invalid' } | { kind: 'too-large' }

/**
 * Serves the superagent tools of one Session over Streamable HTTP JSON-RPC 2.0, authenticated by a process-memory HMAC
 * token and by the roster's current state on every request.
 */
export class AcpMcpServer {
  /** A secret generated once per process and never persisted, so a restart invalidates every token. */
  private readonly secret = randomBytes(32)
  constructor(private readonly host: AcpMcpHost) {}
  /** The bearer token of one Session: `HMAC-SHA256(secret, sessionId)` in hex, the only form this server accepts. */
  token(sessionId: string): string { return createHmac('sha256', this.secret).update(sessionId).digest('hex') }
  /** The loopback URL an ACP agent dials; the Web server route is fixed, only the port varies. */
  url(): string { return `http://127.0.0.1:${this.host.port()}/orchestrator/mcp` }
  /**
   * Serve one HTTP request: the security fence first, then one JSON-RPC message. A notification is answered `202` with no
   * body; every other message gets one JSON response. Tool failures become MCP `isError` results, never a `500`.
   */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.serve(req, res)
    } catch (error) {
      // A defect anywhere below is still a JSON-RPC answer: an agent must never receive a bare dropped connection, an
      // empty 200, or the server's own HTML error page in place of the protocol's own error object.
      if (res.headersSent) { res.end(); return }
      json(res, 200, failure(null, -32603, `Internal error: ${messageOf(error)}`))
    }
  }
  /** The fence and the one JSON-RPC message it guards; every failure it raises becomes `handle`'s `-32603`. */
  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') { refuse(res, 405, 'The MCP endpoint accepts POST only'); return }
    if (!LOOPBACK_ADDRESSES.has(req.socket?.remoteAddress ?? '')) { refuse(res, 403, 'The MCP endpoint accepts loopback connections only'); return }
    if (req.headers.origin !== undefined) { refuse(res, 403, 'The MCP endpoint refuses a browser Origin'); return }
    const sessionId = header(req, 'x-superagent-session')
    const bearer = bearerToken(req)
    if (!sessionId || !bearer || !this.authentic(sessionId, bearer)) { refuse(res, 401, 'A valid session token is required'); return }
    // The roster is read per request: a superagent that was removed, disabled, demoted or moved loses access now.
    const superagent = findSuperagentBySession(sessionId, this.host.superagents())
    if (!superagent || !superagentActive(superagent) || !superagentResident(superagent)) { refuse(res, 403, 'No active superagent owns this Session'); return }
    const body = await readBody(req)
    if (body.kind === 'too-large') { refuse(res, 413, `The request exceeds ${ACP_MCP_MAX_BODY_BYTES} bytes`); return }
    if (body.kind === 'invalid') { json(res, 200, failure(null, -32700, 'Parse error')); return }
    const payload = body.value
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { json(res, 200, failure(null, -32600, 'Invalid Request')); return }
    const request = payload as JsonRpcRequest
    // `jsonrpc` is the version marker every JSON-RPC 2.0 message must carry. A message naming another version is not a
    // notification either, so it is answered with `-32600` and the id it did send, or a null one.
    if (request.jsonrpc !== '2.0') {
      json(res, 200, failure(request.id ?? null, -32600, 'Invalid Request: jsonrpc must be "2.0"'))
      return
    }
    await this.answer(req, res, request, superagent)
  }
  /**
   * Answer one decoded message. This stage knows the request id, so an unexpected failure is reported against it rather
   * than as an anonymous `-32603`; a notification still gets no body, since JSON-RPC forbids answering one at all.
   */
  private async answer(req: IncomingMessage, res: ServerResponse, request: JsonRpcRequest, superagent: Superagent): Promise<void> {
    try {
      if (typeof request.method !== 'string') {
        // A notification is never answered, even a malformed one; a request is told what was wrong.
        if (!Object.hasOwn(request, 'id')) { accepted(res); return }
        json(res, 200, failure(request.id ?? null, -32600, 'Invalid Request'))
        return
      }
      if (!Object.hasOwn(request, 'id') || request.method.startsWith('notifications/')) { accepted(res); return }
      json(res, 200, await this.respond(request, superagent, abortOnClose(res)))
    } catch (error) {
      if (res.headersSent) { res.end(); return }
      if (!Object.hasOwn(request, 'id') || request.method?.startsWith('notifications/')) { accepted(res); return }
      json(res, 200, failure(request.id ?? null, -32603, `Internal error: ${messageOf(error)}`))
    }
  }
  /** Answer one JSON-RPC request for `superagent`; `-32601` when the method is unknown. */
  private async respond(request: JsonRpcRequest, superagent: Superagent, signal: AbortSignal): Promise<JsonRpcResponse> {
    const id = request.id ?? null
    if (request.method === 'initialize') {
      const requested = request.params?.protocolVersion
      const protocolVersion = typeof requested === 'string' && (ACP_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested : ACP_MCP_DEFAULT_PROTOCOL_VERSION
      return { jsonrpc: '2.0', id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: SERVER_INFO } }
    }
    if (request.method === 'ping') return { jsonrpc: '2.0', id, result: {} }
    if (request.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: this.definitions(superagent) } }
    if (request.method === 'tools/call') return await this.call(request, superagent, signal)
    return failure(id, -32601, `Method not found: ${request.method}`)
  }
  /** Map the superagent's tools to MCP definitions, with the same Zod schema each tool validates its arguments with. */
  private definitions(superagent: Superagent) {
    return this.host.toolsFor(superagent).map(tool => {
      let schema: Record<string, unknown> = { type: 'object' }
      try {
        // Drop `$schema`: MCP clients treat `inputSchema` as a plain JSON Schema document.
        const { $schema: _version, ...rest } = z.toJSONSchema(tool.schema) as Record<string, unknown>
        schema = rest
      } catch { /* A schema that cannot be represented still lists the tool with an open object schema. */ }
      return { name: tool.name, description: tool.description, inputSchema: schema }
    })
  }
  /**
   * Run one tool: unknown names are `-32602`, and a validation or execution failure is an MCP error result so the server
   * and the agent's turn both stay alive.
   */
  private async call(request: JsonRpcRequest, superagent: Superagent, signal: AbortSignal): Promise<JsonRpcResponse> {
    const id = request.id ?? null
    const params = request.params
    if (params !== undefined && (typeof params !== 'object' || params === null || Array.isArray(params))) {
      return failure(id, -32602, 'params must be an object')
    }
    const name = typeof params?.name === 'string' ? params.name : ''
    const args = params?.arguments
    const tool = this.host.toolsFor(superagent).find(item => item.name === name)
    if (!tool) return failure(id, -32602, `Unknown tool: ${name}`)
    // The same guard the native Session runs, checked before anything executes: a disabled superagent, or a tool its
    // Session would refuse (including write-fence arguments), is refused here too, so this endpoint is never a wider door.
    const refusal = this.host.refusal?.(superagent, tool.name, args)
    if (refusal) return toolFailure(id, refusal)
    if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
      return toolFailure(id, 'Tool arguments must be a JSON object')
    }
    try {
      const parsed = tool.schema.parse(args ?? {})
      // The call ends when either the client goes away or the plugin stops, so `Runtime.shutdown()` cancels work in flight.
      const result = await tool.execute(parsed, this.signal(signal))
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] } }
    } catch (error) {
      return toolFailure(id, messageOf(error))
    }
  }
  /** Constant-time comparison of a presented token with the one this process derives for `sessionId`. */
  private authentic(sessionId: string, token: string): boolean {
    const expected = Buffer.from(this.token(sessionId), 'utf8')
    const given = Buffer.from(token, 'utf8')
    return expected.length === given.length && timingSafeEqual(expected, given)
  }
  /** The signal one tool call runs under: the client's connection closing, or the plugin stopping, whichever comes first. */
  private signal(client: AbortSignal): AbortSignal {
    const lifetime = this.host.lifetime
    return lifetime ? AbortSignal.any([lifetime, client]) : client
  }
}

/**
 * Register the `dsh-superagent` MCP provider on `oneagentsAcpMcp` whenever that service is available, without a hard
 * dependency on the ACP plugin. The returned disposer releases the provider and unloads the injection, and is idempotent.
 */
export function registerAcpMcpProvider(ctx: Context, server: AcpMcpServer, host: AcpMcpProviderHost): () => void {
  let release: (() => void) | undefined
  const provider: AcpMcpProvider = { id: ACP_MCP_SERVER_NAME, order: 50, resolve: context => resolveAcpMcpServer(context, server, host) }
  // One idempotent release, shared by the injection's own disposer and the one this function returns: `stop()` may run
  // both, and a provider must be released exactly once.
  const unregister = (): void => { const dispose = release; release = undefined; dispose?.() }
  const fiber = ctx.inject(['oneagentsAcpMcp'], child => {
    const registry = child.get('oneagentsAcpMcp') as AcpMcpRegistry | undefined
    if (!registry) return
    release = registry.register(provider)
    return unregister
  })
  return () => { unregister(); void fiber.dispose() }
}

/**
 * Resolve the MCP server one ACP session handshake receives: only an active superagent's own Session is served, and only
 * an agent that supports Streamable HTTP MCP is handed the endpoint.
 */
export function resolveAcpMcpServer(context: AcpMcpSessionContext, server: AcpMcpServer, host: AcpMcpProviderHost):
AcpMcpHttpServer | null {
  const superagent = findSuperagentBySession(context.sessionId, host.superagents())
  if (!superagent || !superagentActive(superagent) || !superagentResident(superagent)) return null
  const capabilities = context.mcpCapabilities
  const agent = context.agent?.trim().toLowerCase() ?? ''
  // An agent that advertised MCP but not HTTP must not be handed an HTTP entry: it would fail the handshake. An agent
  // that advertised nothing at all is served only when it is a known HTTP-capable adapter.
  const supported = capabilities === undefined ? HTTP_AGENTS.has(agent) : capabilities.http === true
  if (!supported) return null
  return {
    type: 'http',
    name: ACP_MCP_SERVER_NAME,
    url: server.url(),
    headers: [
      { name: 'Authorization', value: `Bearer ${server.token(context.sessionId)}` },
      { name: 'X-Superagent-Session', value: context.sessionId },
    ],
  }
}

/** A request header as one string, since Node types a repeated header as an array. */
function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : value
}
/** The token of an `Authorization: Bearer <token>` header, or undefined when the header has another form. */
function bearerToken(req: IncomingMessage): string | undefined {
  const value = header(req, 'authorization')?.trim()
  if (!value) return undefined
  const match = /^Bearer\s+(\S+)$/i.exec(value)
  return match?.[1]
}
/**
 * Read a request body without ever buffering more than the limit. An oversized body keeps being drained up to a hard cap
 * so the `413` can still be written on the same connection, which a client that is still uploading would otherwise lose.
 */
async function readBody(req: IncomingMessage): Promise<BodyRead> {
  let size = 0, drained = 0, tooLarge = false
  const chunks: Buffer[] = []
  try {
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk)
      size += bytes.length
      if (size > ACP_MCP_MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        drained += bytes.length
        if (drained > ACP_MCP_MAX_BODY_BYTES * 8) break
        continue
      }
      chunks.push(bytes)
    }
  } catch { return { kind: 'invalid' } }
  if (tooLarge) return { kind: 'too-large' }
  try { return { kind: 'value', value: JSON.parse(Buffer.concat(chunks).toString('utf8')) } }
  catch { return { kind: 'invalid' } }
}
/** An abort signal that fires when the response closes, so a tool stops working for a client that went away. */
function abortOnClose(res: ServerResponse): AbortSignal {
  const controller = new AbortController()
  const stream = res as unknown as { on?: (event: string, listener: () => void) => void }
  stream.on?.('close', () => controller.abort())
  return controller.signal
}
/** A JSON-RPC error response. */
function failure(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } }
}
/** An MCP tool error result: the agent reads the text, and the JSON-RPC call itself succeeded. */
function toolFailure(id: string | number | null, text: string): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } }
}
/** The message of a validation or execution failure, without a stack. */
function messageOf(error: unknown): string {
  if (error instanceof z.ZodError) {
    return `Invalid parameters: ${error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`
  }
  return error instanceof Error ? error.message : String(error)
}
/**
 * Write one JSON response with no caching, which MCP clients and intermediaries both require. The body is serialized
 * first: a value that cannot be turned into JSON must not leave a response whose headers are already committed and whose
 * body never arrives, so the throw reaches `handle`, which answers with `-32603` instead.
 */
function json(res: ServerResponse, status: number, value: unknown): void {
  const payload = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end(payload)
}
/** Refuse a request before it reaches JSON-RPC, with the status the fence chose. */
function refuse(res: ServerResponse, status: number, message: string): void {
  json(res, status, { error: message })
}
/** Accept a notification: `202` and no body. */
function accepted(res: ServerResponse): void {
  res.writeHead(202, { 'cache-control': 'no-store' })
  res.end()
}
