/** Loopback-only management HTTP routes with same-origin enforcement for the web panel. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute } from 'node:path'
import { Readable } from 'node:stream'
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib'
import { z } from 'zod'
import { packagePath } from '../infra/paths.ts'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type ModelCatalog, type RoomApi, type RoomUnreadSummaryRow, type RouteParams } from './api.ts'
import { WORKBENCH_TASK_FILTERS, WorkbenchHttpError, WorkbenchUnavailableError, workbenchOrigin, type WorkbenchApprovalItem,
  type WorkbenchClient, type WorkbenchPendingRequest, type WorkbenchRequestKind, type WorkbenchTaskDetail, type WorkbenchTaskFilter,
  type WorkbenchTaskSummary } from './workbench-client.ts'
import { SseParser, frameBelongsTo } from './sse.ts'
import { sourceSkills } from './context.ts'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { ALICE_ID, ALL_HANDS_ID, SUPERAGENT_HOST_PATTERN, UserError, WorkspaceBindingError,
  assertUniqueWorkspacePm, avatarEntryByFilename, checkedCapabilityProjectRoot, checkedParentSessionId,
  checkedSessionCapabilities, checkedSuperagentHost, checkedSuperagentId, checkedSuperagentLevel, checkedWorkspaceId,
  isExternalAcpPreset, isRootSuperagent, isValidAvatarId, isValidAvatarSize, key, newSuperagentId, openTeam,
  sessionIdOfSuperagent, sessionWorkingDirectory, superagentActive, superagentLayerOf, superagentResident,
  superagentSessionCapabilities,
  type EngineForPeople, type EngineForTeamPanel, type SessionCapabilities, type Superagent, type Team, type Ticket } from '../core/index.ts'
import { KV, type RoomTopicMeta } from '../kv.ts'
import { clashesWithCompanion } from './companion.ts'
import type { ResidentTriggerDispatcher } from './resident-triggers.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { A2AExecutor } from '../executor/a2a.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { SUPERAGENT_PRESET, type EnsureSessionOptions, type Sessions } from './sessions.ts'
import { DEFAULT_ONEAGENTS_TOOL_CATALOG, type ToolCatalogSnapshot } from './tool-catalog.ts'
import type { RoomAccess, RoomManager } from './rooms.ts'
import { roomBotSessionIds, roomMessageView, roomSnapshotView, type RoomRosterMember } from './views/rooms.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { overview } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import { reviewList } from './views/reviews.ts'
import { AGENTS_MD_LIMIT } from './profiles.ts'
import type { Profiles } from './profiles.ts'
import { AgentsMdConflict } from './profiles.ts'
import { roomTeamMessages, superagentList, teamDetail, teamList, teamRoomRoster } from './views/teams.ts'
import { TeamMessageDelivery, type TeamDeliveryRequest } from './delivery.ts'
import { BIND_UNSUPPORTED_MESSAGE, PromoteError, checkSourceSession, type PromoteRequest, type PromoteResult, type ReleaseSession } from './promote.ts'
import { ROTATE_HANDOFF_MODES, RotateSessionError, type RotateSessionRequest, type RotateSessionResult } from './session-rotate.ts'
import { ShellError, cleanupOrphanSession, normalizeShellErrorStatus, validatePresetAndModel, type BindSessionOptions } from './session-shell.ts'
import { WorkspaceRosterError, type WorkspaceRosterService } from './workspace-roster.ts'
import { resolveWorkspaceUpdate, type LocalWorkspaceRow, type WorkspaceBinding } from './workspaces.ts'

export interface HttpHost {
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'> & Partial<Pick<Sessions, 'holds' | 'prompt' | 'promptedId' | 'readMessages' | 'refreshRestrictionsFor'>>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels'>
  readonly engine: EngineForPeople & EngineForTeamPanel
  /** A superagent's own files: its directory, its AGENTS.md and the skills it can read. */
  readonly profiles: Profiles
  readonly executor: Pick<A2AExecutor, 'activeCount'>
  readonly health: Record<string, Health>
  /**
   * Direct client for 1ACP's `:36814` Workbench. The `a2a/*` routes read tasks and approvals straight from it and relay a
   * person's answer to it, so `:3082` never mirrors A2A progress in its own store.
   */
  readonly workbench: WorkbenchClient
  /** Durable Workbench rooms backing local team conversations. */
  readonly rooms: RoomManager
  readonly workspaceRoster: WorkspaceRosterService
  /** Stable inert Session identity used for the human seat in every non-observer room. */
  readonly personSeatSessionId: string
  /** Aborted when dsh-superagent stops; the SSE proxy cancels its upstream request with it. */
  readonly lifetime: AbortSignal
  readonly machine: Machine
  /** Bob, the organization-building main Session. */
  readonly masterId: string
  /** Alice's current Session, the level-0 business root. */
  businessSessionId(): string
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  /** Restart so a specialist's new Feishu CLI is resolved. GitHub repositories are read on the next poll and need no restart. */
  restart(): void
  requestPass(): void
  /** Optional Cordis context used when cleaning up orphan Sessions after failed creation. */
  readonly context?: Context
  /** Whether `ONEAGENTS_SUPERAGENT_TOKEN` is configured (fails closed `403` for external ACP presets when explicitly `false`). */
  readonly hasSuperAgentToken?: boolean
  /** Mint a native DSH `session-<uuid>` when creating a new resident superagent. */
  createNativeSession?(cwd: string | undefined, title: string, options?: EnsureSessionOptions): Promise<string | undefined>
  /** Bind a newly minted Session and declare its frozen capability stamp before roster commit. */
  bindSession?(sessionId: string, capabilities: SessionCapabilities, options?: BindSessionOptions): Promise<void>
  /** Optional archive hook used when rolling back a newly minted orphan Session. */
  archiveSession?(sessionId: string): Promise<boolean>
  /** Provision a specialist's workspace brief and DSH Session so it can open and receive messages immediately. */
  ensureSuperagentSession?(superagent: Superagent): Promise<void>
  /** Generic event-driven and manual trigger dispatcher for resident superagents. */
  readonly residentTriggers?: Pick<ResidentTriggerDispatcher, 'triggerManual' | 'recentLogs'>
  /** Unified direct-first team message delivery facade shared across HTTP and MCP callers. */
  readonly delivery?: TeamMessageDelivery
  /** Promote an ordinary Session into a business superagent, forking it or binding it. */
  promote?(request: PromoteRequest): Promise<PromoteResult>
  /** Rotate a resident superagent onto a freshly minted Session with the requested agentPreset. */
  rotateSession?(superagentId: string, request: Omit<RotateSessionRequest, 'superagentId'>): Promise<RotateSessionResult>
  /** Give up a Session this plugin no longer owns: cancel its turn, then release the prompt section, tools and guard. */
  releaseSession?: ReleaseSession
  /**
   * The Streamable HTTP MCP endpoint an external ACP superagent Session calls at `/orchestrator/mcp`. It owns its own
   * authentication, so it is routed before the same-origin management check.
   */
  acpMcp?(req: IncomingMessage, res: ServerResponse): Promise<void>
  toolCatalog?(): ToolCatalogSnapshot
  /** List local DSH project workspaces outside `stateDir`, annotated with resident PM occupancy. */
  listLocalWorkspaces?(): LocalWorkspaceRow[]
  /** Resolve `{ workspaceId, directory }` against local `ctx.workspaceRegistry`. */
  resolveWorkspaceBinding?(input: { workspaceId?: string; directory?: string }): WorkspaceBinding
  models(): Promise<ModelCatalog>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404 | 409 | 410 | 500 | 501 | 502, message: string) { super(message) } }
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
const COMPRESS_THRESHOLD = 1024

function computeEtag(body: Buffer): string {
  return `W/"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`
}
function stripWeak(tag: string): string {
  return tag.startsWith('W/') || tag.startsWith('w/') ? tag.slice(2) : tag
}
function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false
  const raw = Array.isArray(header) ? header.join(',') : header
  const target = stripWeak(etag)
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (token === '*' || stripWeak(token) === target) return true
  }
  return false
}
function pickEncoding(header: string | string[] | undefined): 'br' | 'gzip' | undefined {
  if (!header) return undefined
  const raw = Array.isArray(header) ? header.join(',') : header
  const weights = new Map<string, number>()
  for (const part of raw.split(',')) {
    const [token, ...params] = part.trim().toLowerCase().split(';')
    const name = token?.trim()
    if (!name) continue
    let q = 1
    for (const param of params) {
      const [paramKey, paramValue] = param.trim().split('=')
      if (paramKey?.trim() === 'q' && paramValue !== undefined) {
        const parsed = Number(paramValue.trim())
        if (Number.isFinite(parsed)) q = parsed
      }
    }
    weights.set(name, q)
  }
  const br = weights.get('br')
  if (br !== undefined && br > 0) return 'br'
  const gzip = weights.get('gzip')
  if (gzip !== undefined && gzip > 0) return 'gzip'
  return undefined
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
function jsonGet(req: IncomingMessage, res: ServerResponse, value: unknown): void {
  const raw = Buffer.from(JSON.stringify(value), 'utf8')
  const etag = computeEtag(raw)
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, {
      etag,
      'cache-control': 'no-cache',
      vary: 'accept-encoding',
      'x-content-type-options': 'nosniff',
    })
    res.end()
    return
  }
  const encoding = raw.length >= COMPRESS_THRESHOLD ? pickEncoding(req.headers['accept-encoding']) : undefined
  const body = encoding === 'br'
    ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
    : encoding === 'gzip'
      ? gzipSync(raw, { level: 6 })
      : raw
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-cache',
    etag,
    vary: 'accept-encoding',
    'x-content-type-options': 'nosniff',
    ...encoding ? { 'content-encoding': encoding } : {},
    'content-length': String(body.length),
  })
  res.end(body)
}
const TAILNET_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.ts\.net(?::\d+)?$/i
/**
 * Whether the request came from this loopback or tailnet page at all: the `Host` header must be the loopback address (or a
 * Tailscale hostname carrying its own auth headers), and an `Origin`, when the browser sends one, must match it. This is the
 * fence a browser `EventSource` can satisfy: it is a GET with no custom headers, so it cannot send `x-orchestrator-request`.
 */
export function samePageOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  if (!host) return false
  const origin = req.headers.origin
  if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) {
    return origin === undefined || origin === `http://${host}`
  }
  if (TAILNET_HOST.test(host) && (req.headers['tailscale-user-login'] !== undefined || req.headers['x-forwarded-proto'] === 'https')) {
    return origin === undefined || origin === `https://${host}`
  }
  return false
}
/** A page request from this panel: the same host/origin fence, plus the header only this page's own fetches set. */
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  if (req.headers['x-orchestrator-request'] !== '1') return false
  return samePageOrigin(req, port)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof PromoteError) return [error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) }]
  if (error instanceof ShellError) return [error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) }]
  if (error instanceof RotateSessionError) return [error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof WorkspaceBindingError) return [error.status, { error: error.message }]
  if (error instanceof WorkspaceRosterError) return [error.status, { error: error.message }]
  if (error instanceof WorkbenchHttpError) return [error.status === 404 ? 404 : error.status === 409 ? 409 : error.status === 400 ? 400 : 502, { error: error.message }]
  if (error instanceof WorkbenchUnavailableError) return [502, { error: error.message }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved?.github ? { repository: resolved.repository, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost) {
  const settings = runtime.store.settings()
  const workbench = workbenchOrigin()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, businessSessionId: runtime.businessSessionId(), paused: settings.paused, health: runtime.health, a2aWorkbenchUrl: workbench,
    superagents: superagentList(runtime.store, workbench).superagents }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links(),
  a2aWorkbenchUrl: workbenchOrigin() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

type RouteTable = Api & RoomApi
interface Input<K extends keyof RouteTable> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
}
type Routes = { [K in keyof RouteTable]: (input: Input<K>) => RouteTable[K]['response'] | Promise<RouteTable[K]['response']> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000),
  superagent: z.string().trim().optional().catch(undefined), executor: z.enum(['dsh', 'a2a']).optional().catch(undefined) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const ReviewsQuery = z.object({ verdict: z.enum(['all', 'accepted', 'changes_requested', 'stopped']).catch('all'),
  window: z.literal('24h').optional().catch(undefined), offset, limit: limit(30, 200) })
// Upstream 1ACP `room_history` enforces a hard cap of 100 messages per page (higher values fail with 400 Invalid method parameters).
const RoomHistoryQuery = z.object({ after: z.coerce.number().int().nonnegative().optional(),
  before: z.coerce.number().int().nonnegative().optional(), limit: limit(100, 100) })
const RoomPostBody = z.object({ text: z.string().trim().min(1).max(4000),
  messageId: z.string().trim().min(1).max(240).optional(),
  topicId: z.string().trim().min(1).max(240).optional(),
  topicTitle: z.string().trim().min(1).max(80).optional() })
  .refine(body => !(body.topicId && body.topicTitle),
    { message: 'topicId and topicTitle cannot be sent together', path: ['topicTitle'] })
  .strict()
const RoomTopicBody = z.object({ title: z.string().trim().max(80).nullable() }).strict()
const count = z.coerce.number().int().nonnegative()
const SuperagentLayerSchema = z.enum(['pm', 'specialist'])
const SuperagentLevelSchema = z.number().int().positive()
const ResidentRoleKindSchema = z.enum(['pm', 'architect', 'product', 'uiux', 'developer', 'deployer', 'tester', 'companion', 'custom'])
const ResidentToolPolicySchema = z.object({
  filesystem: z.enum(['none', 'read', 'read-write']),
  shell: z.boolean(),
  web: z.boolean(),
  dispatch: z.boolean(),
  packs: z.array(z.string().trim().min(1).max(120)).max(32).optional(),
  specificTools: z.array(z.string().trim().min(1).max(120)).max(32).optional(),
  deniedTools: z.array(z.string().trim().min(1).max(120)).max(32).optional(),
  writeFenceToWorkspace: z.boolean().optional(),
}).strict()
const ResidentTriggerRuleSchema = z.object({
  id: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
  event: z.enum(['task.dispatch_requested', 'task.completed', 'task.failed', 'approval.decided', 'review.completed', 'schedule.cron', 'manual']),
  action: z.enum(['assist_dispatch', 'distill_skill', 'distill_rule', 'custom']),
  scope: z.enum(['parent', 'workspace', 'all']).optional(),
  cooldownMs: z.number().int().nonnegative().max(86_400_000).optional(),
  cron: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(2000).optional(),
}).strict()
const SessionCapabilitiesSchema = z.object({
  pm: z.boolean(),
  resident: z.boolean(),
  homeCwd: z.string().trim().min(1).max(4096).refine(isAbsolute, 'homeCwd must be an absolute path'),
  roleKind: z.enum(['alice', 'bob', 'pm', 'specialist']).optional(),
  roleId: z.string().trim().min(1).max(128).optional(),
}).strict()
const HTTP_PROMOTE_CREATE_ONLY_FIELDS = [
  'id', 'name', 'layer', 'level', 'roleKind', 'toolPolicy', 'parentSessionId', 'triggers', 'joinAllHands',
  'skills', 'sessionCapabilities', 'capabilities', 'persona', 'repository', 'feishuCli', 'acpRoleId',
  'companionRoleId', 'agentPreset', 'model',
] as const
const WorkspaceIdSchema = z.string().trim().min(1).max(200)
const SuperagentHostSchema = z.string().trim().regex(SUPERAGENT_HOST_PATTERN, 'host must match host:<remote> (e.g. host:macbook)')
const AvatarIdSchema = z.string().trim().refine(isValidAvatarId, 'avatarId must be one of 01..20')
const RoleModelSchema = z.object({
  provider: z.string().trim().min(1).max(200),
  model: z.string().trim().min(1).max(200),
  reasoningEffort: z.string().trim().min(1).max(80).optional(),
}).strict()

/** Look up a superagent by primary `id` first, falling back to `legacyId` for migrated bookmark/prompt compatibility. */
function resolveSuperagent(store: Pick<Store, 'team'>, ref: string): Superagent | undefined {
  return store.team.superagents.get(ref)
    ?? (typeof store.team.superagents.list === 'function'
      ? store.team.superagents.list().find(member => member.legacyId === ref)
      : undefined)
}
/** Look up a non-human superagent by `sessionId`, primary `id`, or `legacyId`. */
function resolveSuperagentBySession(store: Pick<Store, 'team'>, ref: string): Superagent | undefined {
  const list = typeof store.team.superagents.list === 'function' ? store.team.superagents.list() : []
  return list.find(member => member.role !== 'human' && sessionIdOfSuperagent(member) === ref)
    ?? store.team.superagents.get(ref)
    ?? list.find(member => member.legacyId === ref)
}
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative() })
/**
 * The outcome a person picked. Both spellings are accepted on the way in and `canceled` is normalized to `cancelled`: the
 * 1ACP process-request outcome wire spells the cancel outcome with two l's (`cancelled`, alongside `approved`, `rejected`,
 * `accepted` and `abandoned`), which is a different vocabulary from the L0 `ExecutionStatus` `canceled`. Normalizing here
 * is what keeps a liberal receipt from a page from reaching the Workbench as a value it does not know.
 */
const AnswerOutcome = z.enum(['accepted', 'canceled', 'cancelled', 'approved', 'rejected', 'abandoned'])
  .transform(value => (value === 'canceled' ? 'cancelled' as const : value))
/**
 * The trusted `:3082` answer body for a live A2A request. Every string is bounded, and the outcome is narrowed to the
 * request's kind below. `kind` is optional: a caller that names none is held to the safest outcomes only.
 */
const A2AAnswerRequest = z.object({
  outcome: AnswerOutcome,
  answers: z.record(z.string().min(1).max(200), z.string().trim().min(1).max(4000)).optional(),
  note: z.string().trim().min(1).max(4000).optional(),
  expectedAttemptId: z.string().trim().min(1).max(200).optional(),
  clientRequestId: z.string().trim().min(1).max(200).optional(),
  kind: z.enum(['question', 'permission', 'plan']).optional(),
}).strict()
/**
 * The outcomes each process-request kind accepts. A request whose kind the page did not name gets nothing but a cancel:
 * every other outcome means something for a specific kind, and guessing is worse than refusing.
 */
const ANSWER_OUTCOMES: Readonly<Record<'question' | 'permission' | 'plan', readonly string[]>> = {
  question: ['accepted', 'cancelled'],
  permission: ['approved', 'rejected', 'cancelled'],
  // A plan that is dropped is abandoned, never cancelled: `:36814` settles a plan with `approved | rejected | abandoned`
  // and knows no `cancelled` outcome for it (`process-request.js`).
  plan: ['approved', 'rejected', 'abandoned'],
}
/** Process-request kinds whose `cancelled` outcome is accepted even when the page named the kind loosely. */
const CANCEL_ONLY: readonly string[] = ['cancelled']
/** The origin Sessions an `a2a/*` query names: one `originSessionId`, a comma-separated `originSessionIds`, or both. */
function originSessionIds(query: Record<string, string>): string[] {
  const single = query.originSessionId?.trim()
  const many = (query.originSessionIds ?? '').split(',').map(item => item.trim()).filter(Boolean)
  return [...new Set([...single ? [single] : [], ...many])].slice(0, 32)
}
/** The task filter an `a2a/tasks` query names, defaulting to `all` for anything unrecognized. */
function taskFilter(value: string | undefined): WorkbenchTaskFilter {
  return (WORKBENCH_TASK_FILTERS as readonly string[]).includes(value ?? '') ? value as WorkbenchTaskFilter : 'all'
}
/** The message an unreachable or refusing Workbench leaves for the panel: the view stays usable and says why it is empty. */
function workbenchProblem(error: unknown): string | undefined {
  if (error instanceof WorkbenchUnavailableError) return error.message
  if (error instanceof WorkbenchHttpError) return error.message
  return undefined
}
/** The parsed, bounded body of an answer; the type the zod schema narrows it to. */
type A2AAnswerBody = z.infer<typeof A2AAnswerRequest>
/**
 * Refuse an outcome the request's kind cannot take. `kind` is the authoritative one when the Workbench named it; a request
 * whose kind is unknown may only be cancelled, because every other outcome means something for a specific kind.
 */
function checkOutcome(kind: WorkbenchRequestKind | undefined, request: A2AAnswerBody): void {
  const allowed = kind ? ANSWER_OUTCOMES[kind] : CANCEL_ONLY
  if (!allowed.includes(request.outcome)) {
    throw new RouteError(400, kind
      ? `A ${kind} request does not accept the outcome '${request.outcome}'`
      : `A request of unknown kind may only be cancelled, not '${request.outcome}'`)
  }
  if (kind === 'question' && request.outcome === 'accepted' && !Object.keys(request.answers ?? {}).length) {
    throw new RouteError(400, 'An accepted question needs at least one answer')
  }
}
/**
 * The open request the Workbench itself reports for `requestId`, or `undefined` when it cannot say: an unreachable
 * Workbench, a job it does not know, or a task that no longer carries this request (already answered, so the relay may
 * proceed). Its `kind` is the authority on what outcome is legal, and its `questions` are the authority on what keys an
 * accepted question's answers must carry.
 */
async function livePendingRequest(runtime: HttpHost, sourceJobId: string, requestId: string): Promise<WorkbenchPendingRequest | undefined> {
  let task: WorkbenchTaskDetail
  try { task = await runtime.workbench.getTask(sourceJobId, { signal: runtime.lifetime }) }
  catch (error) {
    if (error instanceof WorkbenchHttpError || error instanceof WorkbenchUnavailableError) return undefined
    throw error
  }
  const pending = task.pendingProcessRequest
  return pending?.requestId === requestId ? pending : undefined
}
/**
 * The answers keyed the way `:36814` matches an `accepted` question: by the question TEXT, never by its id. The Workbench
 * compares `request.questions.map(question => question.question)` with the answer keys and refuses anything else with
 * `invalid: Answers must address the recorded questions` (`process-request.js`). A browser card already sends the text; an
 * API caller that sends the id is normalized here, so both spellings reach the Workbench as the one it validates. A key
 * that already names a question text is kept verbatim, and anything the live task does not name is relayed untouched so
 * the Workbench reports its own refusal.
 */
function textKeyedAnswers(live: WorkbenchPendingRequest | undefined, request: A2AAnswerBody): Record<string, string> | undefined {
  const answers = request.answers
  if (!answers || request.outcome !== 'accepted' || live?.kind !== 'question' || !live.questions?.length) return answers
  const texts = new Set(live.questions.map(question => question.question))
  const byId = new Map(live.questions.map(question => [question.id, question.question]))
  return Object.fromEntries(Object.entries(answers)
    .map(([key, value]) => [texts.has(key) ? key : byId.get(key) ?? key, value]))
}
const ACTIVE_TASK_STATUSES = new Set([
  'working', 'running', 'in_progress', 'queued', 'pending', 'submitted', 'starting', 'retrying', 'dispatching',
  'waiting_for_user', 'input_required', 'input-required', 'awaiting_options', 'awaiting_approval', 'pending_approval', 'blocked',
  'answer', 'review', 'escalated', 'needs_approval', 'needs_input', 'auth_required', 'self_checking', 'reviewing', 'reopened',
])
const TERMINAL_TASK_STATUSES = new Set([
  'completed', 'ended', 'done', 'merged', 'closed', 'dropped', 'canceled', 'cancelled', 'succeeded', 'archived', 'accepted',
])
function taskSelectionTier(task: WorkbenchTaskSummary): 0 | 1 | 2 {
  if (task.dismissed) return 2
  const status = (task.executionStatus ?? '').toLowerCase()
  if ((task.pendingProcessRequestCount ?? 0) > 0 || Boolean(task.pendingApprovalId) || ACTIVE_TASK_STATUSES.has(status)) return 0
  if (status && !TERMINAL_TASK_STATUSES.has(status)) return 1
  return 2
}
/**
 * Cap a merged task page to `max` without letting newer completed or locally dismissed tasks crowd out active or waiting work.
 * Relative newest-first order is preserved inside each tier, and the selected slice is re-sorted newest-first.
 */
function selectTasksForLimit(tasks: readonly WorkbenchTaskSummary[], max: number): WorkbenchTaskSummary[] {
  const limit = Math.max(0, max)
  if (tasks.length <= limit) return [...tasks]
  const tier0: WorkbenchTaskSummary[] = []
  const tier1: WorkbenchTaskSummary[] = []
  const tier2: WorkbenchTaskSummary[] = []
  for (const task of tasks) {
    const tier = taskSelectionTier(task)
    if (tier === 0) tier0.push(task)
    else if (tier === 1) tier1.push(task)
    else tier2.push(task)
  }
  return [...tier0, ...tier1, ...tier2]
    .slice(0, limit)
    .sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '') || left.jobId.localeCompare(right.jobId))
}
/** Merge per-Session task pages into one list, newest first, without duplicate jobs. */
function mergeTasks(pages: { tasks: WorkbenchTaskSummary[]; total: number }[]): { tasks: WorkbenchTaskSummary[]; total: number } {
  const seen = new Map<string, WorkbenchTaskSummary>()
  for (const page of pages) for (const task of page.tasks) if (!seen.has(task.jobId)) seen.set(task.jobId, task)
  const tasks = [...seen.values()].sort((left, right) =>
    (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '') || left.jobId.localeCompare(right.jobId))
  return { tasks, total: tasks.length }
}
const TASK_LIST_SUMMARY_MAX = 240
/** Keep task list rows compact for fast polling/ETags; full resultSummary stays on `GET a2a/tasks/:jobId`. */
function compactTaskSummary(task: WorkbenchTaskSummary): WorkbenchTaskSummary {
  if (!task.resultSummary || task.resultSummary.length <= TASK_LIST_SUMMARY_MAX) return task
  const chars = Array.from(task.resultSummary)
  if (chars.length <= TASK_LIST_SUMMARY_MAX) return task
  return { ...task, resultSummary: `${chars.slice(0, TASK_LIST_SUMMARY_MAX - 1).join('')}…` }
}
/** Project a locally canceled/dismissed A2A task as `canceled` and clear pending attention markers until retried or updated upstream. */
function annotateDismissed<T extends WorkbenchTaskSummary>(task: T, dismissedMap: Readonly<Record<string, string>>): T {
  const status = (task.executionStatus ?? '').toLowerCase()
  if (status === 'completed' || status === 'canceled' || status === 'cancelled') return task
  const stamped = dismissedMap[task.jobId]
  if (stamped === undefined) return task
  if (task.updatedAt && stamped !== task.updatedAt && stamped !== '*') return task
  const next = { ...task, executionStatus: 'canceled', dismissed: true, pendingProcessRequestCount: 0 }
  delete next.pendingApprovalId
  return next
}
/**
 * Merge approval pages into one list, newest first, without duplicate request ids. Each page already holds only the
 * process requests a person can answer (the client drops governance proposals), so `total` is the number of cards the
 * merged list will actually render, never the wire count of unrelated rows.
 */
function mergeApprovals(pages: { items: WorkbenchApprovalItem[]; total: number }[]): { items: WorkbenchApprovalItem[]; total: number } {
  const seen = new Map<string, WorkbenchApprovalItem>()
  for (const page of pages) for (const item of page.items) if (!seen.has(item.requestId)) seen.set(item.requestId, item)
  const items = [...seen.values()].sort((left, right) =>
    (right.createdAt ?? '').localeCompare(left.createdAt ?? '') || left.requestId.localeCompare(right.requestId))
  return { items, total: items.length }
}

/** Reconcile every durable room that already includes this superagent. Teams without a room are skipped. */
async function syncMemberRooms(runtime: HttpHost, superagentId: string): Promise<void> {
  const teams = runtime.store.team.teams.list().filter(team => team.roomId && team.memberIds.includes(superagentId))
  for (const team of teams) await runtime.rooms.sync(team)
}

/**
 * The local identities whose room membership may unlock a gateway-only room. Order is also viewer preference.
 * When a page names its mounted Session, membership is checked only for that Session so another local superagent's
 * room cannot leak into a non-member's switcher or detail view.
 */
function viewerSessionIds(runtime: HttpHost, viewerSessionId?: string): string[] {
  if (viewerSessionId) return [viewerSessionId]
  const superagents = typeof runtime.store.team.superagents.list === 'function'
    ? runtime.store.team.superagents.list() : []
  const ids = [
    runtime.personSeatSessionId,
    typeof runtime.businessSessionId === 'function' ? runtime.businessSessionId() : undefined,
    runtime.masterId,
    ...superagents.map(sessionIdOfSuperagent),
  ]
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))]
}

/** Every local Team already backed by a room, used both as a fallback and to label local rooms in the index. */
function fallbackTeams(runtime: HttpHost): Team[] {
  return runtime.store.team.teams.list().filter(team => !!team.roomId)
}

/** The shared 404 gate: a room is served only when at least one local viewer is a member. */
function requireRoom(runtime: HttpHost, roomId: string, viewerSessionId?: string): RoomAccess {
  const access = runtime.rooms.requireVisible(roomId, viewerSessionIds(runtime, viewerSessionId), fallbackTeams(runtime))
  if (!access) throw new RouteError(404, 'Room not found')
  return access
}

/** A local Team for a room, when one exists; gateway-only rooms keep their own identity. */
function localTeamForRoom(runtime: HttpHost, roomId: string): Team | undefined {
  return runtime.store.team.teams.list().find(item => item.roomId === roomId)
}

/** Name gateway room seats from the local superagents; local Team rooms keep their exact roster behavior. */
function roomRoster(runtime: HttpHost, roomId: string): RoomRosterMember[] {
  const team = localTeamForRoom(runtime, roomId)
  return team ? teamRoomRoster(runtime.store, team) : superagentList(runtime.store, workbenchOrigin()).superagents
}

/** Mirror Channel 2's group routing without writing a local team message or inbox row. */
function eventRoomTeam(runtime: HttpHost, input: TeamDeliveryRequest): { team: Team; routed: 'direct' | 'fallback' } {
  const allowFallback = input.fallback !== false
  const allHands = (): { team: Team; routed: 'fallback' } => {
    const team = runtime.store.team.teams.get(ALL_HANDS_ID) ?? runtime.engine.ensureAllHands()
    if (!team) throw new UserError('unknownTeam')
    return { team, routed: 'fallback' }
  }
  if (input.teamId !== undefined) {
    const found = runtime.engine.team(input.teamId)
    if (found && openTeam(found)) return { team: found, routed: 'direct' }
    if (!allowFallback) throw found ? new UserError('teamClosed') : new UserError('unknownTeam')
    return allHands()
  }
  const requested = [...new Set(input.at ?? [])]
  if (requested.length) {
    const groups = runtime.engine.openTeams().filter(team => team.kind === 'group' && team.id !== ALL_HANDS_ID
      && requested.every(id => team.memberIds.includes(id)))
    if (groups.length === 1) return { team: groups[0]!, routed: 'direct' }
  }
  if (!allowFallback) throw new UserError('unknownTeam')
  return allHands()
}

/** A stable, human-readable room line for an external event; its idempotency key stays in `messageId`. */
function roomEventText(input: TeamDeliveryRequest): string {
  const details = [
    ...input.eventType ? [`type=${input.eventType}`] : [],
    ...input.taskId ? [`task=${input.taskId}`] : [],
    ...input.triggerId ? [`trigger=${input.triggerId}`] : [],
  ]
  return `[${input.source}:${input.eventId}] ${input.summary}${details.length ? ` (${details.join(', ')})` : ''}`
}

/**
 * Map group-event `at` roster ids to room Session mentions. Only an active bot who is actually in the team is valid:
 * unknown ids, humans and disabled members are dropped from both the text and `woke`.
 */
function addressedSessions(runtime: HttpHost, team: Team, at: readonly string[] | undefined): { mentions: string[]; woke: string[] } {
  const mentions: string[] = []
  const woke: string[] = []
  for (const id of [...new Set(at ?? [])]) {
    const member = runtime.store.team.superagents.get(id)
    if (!member || member.role === 'human' || !superagentActive(member) || !team.memberIds.includes(id)) continue
    mentions.push(sessionIdOfSuperagent(member))
    woke.push(id)
  }
  return { mentions, woke }
}

/**
 * Who posts a group event. A normal team uses the person seat. An observer-only team has no person member, so the first
 * active bot posts instead and the line is marked as an external event. That must not throw merely because the person
 * seat is absent.
 */
function eventSender(runtime: HttpHost, team: Team): { sessionId: string; external: boolean } {
  if (!team.observerOnly) return { sessionId: runtime.personSeatSessionId, external: false }
  for (const id of team.memberIds) {
    const member = runtime.store.team.superagents.get(id)
    if (!member || member.role === 'human' || !superagentActive(member)) continue
    return { sessionId: sessionIdOfSuperagent(member), external: true }
  }
  throw new RouteError(502, `Team ${team.id} has no bot that can post an external event`)
}

/** Append legacy `at` roster ids as room Session mentions without duplicating a token already in the prose. */
function roomPostText(text: string, mentions: readonly string[]): string {
  const missing = [...new Set(mentions)].filter(mention => {
    const escaped = mention.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return !new RegExp(`@${escaped}(?![A-Za-z0-9_-])`).test(text)
  })
  return missing.length ? `${text} ${missing.map(mention => `@${mention}`).join(' ')}` : text
}

/** Whether the existing direct-session-first delivery path can handle this request without falling back locally. */
function directEventTarget(runtime: HttpHost, input: TeamDeliveryRequest): boolean {
  if (input.mode === 'group' || input.teamId !== undefined || input.at?.length !== 1) return false
  const target = runtime.engine.superagents().find(member => member.id === input.at![0])
  return !!target && target.role !== 'human' && superagentActive(target)
    && !!runtime.sessions?.holds && !!runtime.sessions.prompt && !!runtime.sessions.promptedId
}

/** Whether a room message explicitly mentions any user identity token (person seat, `me`, or human superagent). */
function roomMessageMentionsUser(message: { text?: string; mentions?: readonly string[] }, userTokens: ReadonlySet<string>): boolean {
  if (!userTokens.size) return false
  for (const mention of message.mentions ?? []) {
    const normalized = mention.trim().replace(/^@+/, '').toLowerCase()
    if (normalized && userTokens.has(normalized)) return true
  }
  const text = message.text ?? ''
  if (!text.includes('@')) return false
  for (const token of userTokens) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`(?<![A-Za-z0-9._%+-])@${escaped}(?![A-Za-z0-9_-])`, 'i').test(text)) return true
  }
  return false
}

const ROOM_UNREAD_CACHE_MS = 2000

function routes(runtime: HttpHost): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  const roomUnreadCache = new Map<string, { at: number; value: { rooms: RoomUnreadSummaryRow[] } }>()
  const roomUnreadInflight = new Map<string, Promise<{ rooms: RoomUnreadSummaryRow[] }>>()
  const loadRoomUnread = async (viewerIds: string[]): Promise<{ rooms: RoomUnreadSummaryRow[] }> => {
    const superagents = typeof store.team.superagents.list === 'function' ? store.team.superagents.list() : []
    const userTokens = new Set<string>(['me'])
    if (typeof runtime.personSeatSessionId === 'string' && runtime.personSeatSessionId.trim()) {
      userTokens.add(runtime.personSeatSessionId.trim().toLowerCase())
    }
    for (const member of superagents) {
      if (member.role !== 'human') continue
      for (const candidate of [member.id, member.name, member.legacyId, sessionIdOfSuperagent(member)]) {
        const trimmed = typeof candidate === 'string' ? candidate.trim().toLowerCase() : ''
        if (trimmed) userTokens.add(trimmed)
      }
    }
    const visible = runtime.rooms.visibleRooms(viewerIds, fallbackTeams(runtime))
    const settled = await Promise.allSettled(visible.map(async (access): Promise<RoomUnreadSummaryRow> => {
      const team = localTeamForRoom(runtime, access.roomId)
      const kind = access.kind ?? team?.kind
      const isDirect = kind === 'direct' && !team?.observerOnly
      const directSuperagentId = isDirect
        ? access.directSuperagentId ?? team?.memberIds.find(id => store.team.superagents.get(id)?.role !== 'human')
        : undefined
      const fetchLimit = isDirect ? 5 : 10
      const page = team && typeof runtime.rooms.historyForViewer === 'function'
        ? await runtime.rooms.historyForViewer(team.id, fetchLimit)
        : await runtime.rooms.historyRoom(access, fetchLimit)
      let latestSeq = 0
      let latestAgentSeq = 0
      let latestAgentAt: string | undefined
      for (const message of page.messages) {
        if (message.seq > latestSeq) latestSeq = message.seq
        const isPerson = message.authorKind === 'person' || message.fromSessionId === runtime.personSeatSessionId
        if (isPerson) continue
        if (!isDirect && !roomMessageMentionsUser(message, userTokens)) continue
        if (message.seq > latestAgentSeq) {
          latestAgentSeq = message.seq
          latestAgentAt = message.createdAt
        }
      }
      return {
        roomId: access.roomId,
        ...kind ? { kind } : {},
        ...directSuperagentId ? { directSuperagentId } : {},
        latestSeq,
        latestAgentSeq,
        ...latestAgentAt ? { latestAgentAt } : {},
        addressedToUser: latestAgentSeq > 0,
      }
    }))
    const rooms = settled.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
    return { rooms }
  }
    const updateSuperagentHandler = async ({ params, body }: { params: { id: string }; body: (maxBytes?: number) => Promise<unknown> }) => {
      const args = z.object({ name: z.string().trim().min(1).max(160).optional(),
        resident: z.boolean().optional(),
        layer: SuperagentLayerSchema.optional(), level: SuperagentLevelSchema.optional(),
        roleKind: ResidentRoleKindSchema.nullable().optional(),
        toolPolicy: ResidentToolPolicySchema.nullable().optional(),
        parentSessionId: z.string().trim().min(1).max(400).nullable().optional(),
        triggers: z.array(ResidentTriggerRuleSchema).max(32).nullable().optional(),
        joinAllHands: z.boolean().optional(),
        sessionCapabilities: SessionCapabilitiesSchema.nullable().optional(),
        capabilities: z.array(z.string().trim().min(1).max(200)).max(16).nullable().optional(),
        persona: z.string().trim().min(1).max(4000).nullable().optional(),
        skills: z.array(z.string().trim().min(1).max(80)).max(16).nullable().optional(),
        directory: z.string().trim().min(1).max(1000).nullable().optional(),
        workspaceId: WorkspaceIdSchema.nullable().optional(),
        host: SuperagentHostSchema.nullable().optional(),
        repository: z.string().trim().max(200).nullable().optional(), feishuCli: z.string().trim().max(1000).nullable().optional(),
        acpRoleId: z.string().trim().min(1).max(200).nullable().optional(), companionRoleId: z.string().trim().min(1).max(200).nullable().optional(),
        sessionId: z.string().trim().min(1).max(400).nullable().optional(),
        agentPreset: z.string().trim().min(1).max(200).nullable().optional(),
        avatarId: AvatarIdSchema.nullable().optional(), disabled: z.boolean().optional() }).parse(await body())
      const previous = resolveSuperagent(store, params.id)
      const targetId = previous?.id ?? params.id
      const before = previous?.feishuCli
      const resolveBinding = (input: { workspaceId?: string; directory?: string }): WorkspaceBinding => runtime.resolveWorkspaceBinding
        ? runtime.resolveWorkspaceBinding(input)
        : input.workspaceId
          ? (() => { throw new WorkspaceBindingError(`Unknown local DSH workspace: ${input.workspaceId}`, 400) })()
          : { ...input.directory ? { directory: input.directory } : {} }
      const workspaceChange = resolveWorkspaceUpdate(resolveBinding, {
        ...args.workspaceId !== undefined ? { workspaceId: args.workspaceId } : {},
        ...args.directory !== undefined ? { directory: args.directory } : {},
      }, previous)
      // The Session this superagent addressed before the change, when it already had one.
      const previousSessionId = previous && previous.role !== 'human' ? sessionIdOfSuperagent(previous) : undefined
      const superagent = runtime.engine.updateSuperagent(targetId, { ...args.name !== undefined ? { name: args.name } : {},
        ...args.resident !== undefined ? { resident: args.resident } : {},
        ...args.layer !== undefined ? { layer: args.layer } : {}, ...args.level !== undefined ? { level: args.level } : {},
        ...args.roleKind !== undefined ? { roleKind: args.roleKind } : {},
        ...args.toolPolicy !== undefined ? { toolPolicy: args.toolPolicy } : {},
        ...args.parentSessionId !== undefined ? { parentSessionId: args.parentSessionId } : {},
        ...args.triggers !== undefined ? { triggers: args.triggers } : {},
        ...args.joinAllHands !== undefined ? { joinAllHands: args.joinAllHands } : {},
        ...args.sessionCapabilities !== undefined ? { sessionCapabilities: args.sessionCapabilities } : {},
        ...args.capabilities !== undefined ? { capabilities: args.capabilities } : {},
        ...args.persona !== undefined ? { persona: args.persona } : {},
        ...args.skills !== undefined ? { skills: args.skills } : {},
        ...workspaceChange.directory !== undefined ? { directory: workspaceChange.directory } : {},
        ...workspaceChange.workspaceId !== undefined ? { workspaceId: workspaceChange.workspaceId } : {},
        ...args.host !== undefined ? { host: args.host } : {},
        ...args.repository !== undefined ? { repository: args.repository || null } : {},
        ...args.feishuCli !== undefined ? { feishuCli: args.feishuCli || null } : {},
        ...args.acpRoleId !== undefined ? { acpRoleId: args.acpRoleId } : {},
        ...args.companionRoleId !== undefined ? { companionRoleId: args.companionRoleId } : {},
        ...args.sessionId !== undefined ? { sessionId: args.sessionId || null } : {},
        ...args.agentPreset !== undefined ? { agentPreset: args.agentPreset } : {},
        ...args.avatarId !== undefined ? { avatarId: args.avatarId } : {},
        ...args.disabled === undefined ? {} : { disabled: args.disabled ? { at: new Date().toISOString(), by: 'panel' } : null } })
      // A changed (or cleared) Session leaves the old one acting as this superagent: give it up before decorating the new one.
      // Disabling is deliberately not a release: the guard that refuses a disabled superagent's tools must stay in place.
      const nextSessionId = superagent.role === 'human' ? undefined : sessionIdOfSuperagent(superagent)
      if (args.sessionId !== undefined && previousSessionId && previousSessionId !== nextSessionId) {
        runtime.releaseSession?.(previousSessionId)
      }
      if (args.resident === false) {
        if (nextSessionId) runtime.releaseSession?.(nextSessionId)
      } else if (superagentActive(superagent) && superagentResident(superagent)) {
        if (nextSessionId) runtime.sessions?.refreshRestrictionsFor?.(nextSessionId)
        await runtime.ensureSuperagentSession?.(superagent)
      }
      // `ensureSuperagentSession` syncs rooms once the Session is ready. Say so again here when the caller changed
      // `sessionId`, including a retry of the same body, so a stubbed or early ensure cannot leave the rooms behind.
      if (args.sessionId !== undefined && superagent.role !== 'human') await syncMemberRooms(runtime, superagent.id)
      if (args.feishuCli !== undefined && (args.feishuCli || undefined) !== before) runtime.restart()
      return { id: superagent.id }
    }
    return {
    'GET state': () => stateView(runtime),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView(store, runtime.sources, runtime.health, setupState(runtime), runtime.machine.stateDir),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      const removed = runtime.engine.unsubscribe(params.key)
      return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET reviews': ({ query }) => {
      const { verdict, window, offset, limit } = ReviewsQuery.parse(query)
      return reviewList(views(runtime), verdict, window, offset, limit)
    },
    'GET tickets': ({ query }) => {
      const { state, offset, limit, superagent, executor } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit, { ...superagent ? { superagent } : {}, ...executor ? { executor } : {} })
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST tickets/:id/archive': async ({ params, body }) => {
      const id = ticket(params.id)
      const { archived } = z.object({ archived: z.boolean() }).parse(await body())
      const current = store.get(KV.ui.archivedWorkers) ?? []
      const next = archived ? [...new Set([...current, id])] : current.filter(item => item !== id)
      store.set(KV.ui.archivedWorkers, next)
      return { ticketId: id, archived }
    },
    /**
     * Live A2A tasks, read straight from 1ACP's `:36814` Workbench. Several origin Sessions (the members of a group chat) are
     * queried in parallel and merged; a Workbench that is momentarily down leaves an empty list with `unavailable`, so the
     * panel and the group chat keep working instead of showing an error page.
     */
    'GET a2a/tasks': async ({ query }) => {
      const ids = originSessionIds(query)
      const filter = taskFilter(query.filter), max = Math.max(1, Math.min(200, Number(query.limit) || 50)), from = Math.max(0, Number(query.offset) || 0)
      try {
        const pages = await Promise.all((ids.length ? ids : [undefined]).map(originSessionId =>
          runtime.workbench.listTasks({ ...originSessionId ? { originSessionId } : {}, filter, limit: max, offset: from },
            { signal: runtime.lifetime })))
        const merged = mergeTasks(pages)
        const dismissedMap = typeof store?.get === 'function' ? (store.get(KV.a2a.dismissedJobs) ?? {}) : {}
        const annotated = merged.tasks.map(task => annotateDismissed(task, dismissedMap))
        return { tasks: selectTasksForLimit(annotated, max).map(compactTaskSummary), total: merged.total }
      } catch (error) {
        const unavailable = workbenchProblem(error)
        if (unavailable === undefined) throw error
        return { tasks: [], total: 0, unavailable }
      }
    },
    /** One A2A task in full: its receipt, gate, artifacts, suggested steps and any pending request. */
    'GET a2a/tasks/:jobId': async ({ params }) => {
      try {
        const detail = await runtime.workbench.getTask(params.jobId, { signal: runtime.lifetime })
        const dismissedMap = typeof store?.get === 'function' ? (store.get(KV.a2a.dismissedJobs) ?? {}) : {}
        return annotateDismissed(detail, dismissedMap)
      } catch (error) {
        if (error instanceof WorkbenchHttpError && error.status === 404) throw new RouteError(404, 'A2A task not found')
        if (error instanceof WorkbenchHttpError) throw new RouteError(502, error.message)
        if (error instanceof WorkbenchUnavailableError) throw new RouteError(502, error.message)
        throw error
      }
    },
    /** Continue or retry an A2A task with a new human prompt, clearing any prior local dismissal. */
    'POST a2a/tasks/:jobId/continue': async ({ params, body }) => {
      const { prompt } = z.object({ prompt: z.string().trim().min(1).max(20_000) }).parse(await body())
      try {
        const detail = await runtime.workbench.continueTask(params.jobId, prompt, { signal: runtime.lifetime })
        if (typeof store?.get === 'function' && typeof store?.set === 'function') {
          const dismissedMap = { ...(store.get(KV.a2a.dismissedJobs) ?? {}) }
          if (params.jobId in dismissedMap) {
            delete dismissedMap[params.jobId]
            store.set(KV.a2a.dismissedJobs, dismissedMap)
          }
        }
        return detail
      } catch (error) {
        if (error instanceof WorkbenchHttpError) {
          throw new RouteError(error.status === 404 ? 404 : error.status === 409 ? 409 : error.status === 400 ? 400 : 502, error.message)
        }
        if (error instanceof WorkbenchUnavailableError) throw new RouteError(502, error.message)
        throw error
      }
    },
    /** Persist a local dismissal for a failed/blocked A2A task so it clears from attention buckets and error bars. */
    'POST a2a/tasks/:jobId/cancel': async ({ params, body }) => {
      let raw: unknown = {}
      try { raw = await body() } catch (error) {
        if (!(error instanceof RouteError) || error.message !== 'The request body is not JSON') throw error
      }
      const { updatedAt } = z.object({ updatedAt: z.string().trim().max(200).optional() }).parse(raw ?? {})
      if (typeof store?.get === 'function' && typeof store?.set === 'function') {
        const dismissedMap = { ...(store.get(KV.a2a.dismissedJobs) ?? {}) }
        dismissedMap[params.jobId] = updatedAt || '*'
        store.set(KV.a2a.dismissedJobs, dismissedMap)
      }
      return { ok: true as const, jobId: params.jobId, dismissed: true as const }
    },
    /**
     * Live A2A approvals, merged across the origin Sessions named and empty when the Workbench is unreachable.
     *
     * The Workbench's `?summary=1` answers counts only (`{ totalPending, counts, latestCreatedAt }`, no `items`), which is
     * useless to a card list, and `?summary=0` is refused as an invalid parameter. The full list is therefore the default:
     * `summary` is forwarded only when the page explicitly asks for `?summary=1`.
     */
    'GET a2a/approvals': async ({ query }) => {
      const ids = originSessionIds(query)
      const summary = query.summary === '1'
      try {
        const pages = await Promise.all((ids.length ? ids : [undefined]).map(originSessionId =>
          runtime.workbench.listApprovals({ ...originSessionId ? { originSessionId } : {}, ...summary ? { summary: true } : {} },
            { signal: runtime.lifetime })))
        const merged = mergeApprovals(pages)
        return { items: merged.items, total: merged.total }
      } catch (error) {
        const unavailable = workbenchProblem(error)
        if (unavailable === undefined) throw error
        return { items: [], total: 0, unavailable }
      }
    },
    /**
     * The trusted same-origin page relay for one A2A process request. It narrows the outcome to the request's kind and posts
     * the answer to the Workbench answers route as `decidedBy: { kind: 'person' }`. The relay secrets stay on this side: they
     * never reach the browser.
     *
     * The kind the page states is checked against the Workbench's own live task before anything is forwarded: a page that
     * calls a question a permission must not get the Workbench to settle it as one. A live task that no longer carries this
     * request (already answered elsewhere) is not an error — the answer is still relayed so the Workbench can return its
     * canonical `already_decided`. The live task also supplies the question texts, so an accepted answer keyed by
     * `question.id` is rewritten to the text `:36814` validates before it is relayed.
     */
    'POST a2a/tasks/:sourceJobId/requests/:requestId/answer': async ({ params, body }) => {
      const request = A2AAnswerRequest.parse(await body())
      // The page's own claim is validated first, so a malformed request is refused without touching the Workbench.
      if (request.kind) checkOutcome(request.kind, request)
      const live = await livePendingRequest(runtime, params.sourceJobId, params.requestId)
      const liveKind = live?.kind
      if (request.kind && liveKind && liveKind !== request.kind) {
        throw new RouteError(400, `The Workbench reports a ${liveKind} request for ${params.requestId}, not a ${request.kind} one`)
      }
      // A page that named no kind is held to the live one when the Workbench names it, and to a cancel alone when it does not.
      if (!request.kind) checkOutcome(liveKind, request)
      // The Workbench validates a question's answers by the question text, so an id-keyed API call is normalized here.
      const answers = textKeyedAnswers(live, request)
      try {
        return await runtime.workbench.answerProcessRequest({
          sourceJobId: params.sourceJobId,
          requestId: params.requestId,
          outcome: request.outcome,
          ...answers ? { answers } : {},
          ...request.note ? { note: request.note } : {},
          ...request.expectedAttemptId ? { expectedAttemptId: request.expectedAttemptId } : {},
          clientRequestId: request.clientRequestId ?? `sa-answer:${params.sourceJobId}:${params.requestId}:${randomUUID()}`,
        }, { signal: runtime.lifetime })
      } catch (error) {
        if (error instanceof WorkbenchHttpError) throw new RouteError(error.status === 409 ? 409 : 502, error.message)
        if (error instanceof WorkbenchUnavailableError) throw new RouteError(502, error.message)
        throw error
      }
    },
    'GET workspace-roster': async () => runtime.workspaceRoster.list(),
    'POST workspace-roster/activate': async ({ body }) => {
      const { path } = z.object({ path: z.string().trim().min(1).max(4096).refine(isAbsolute, 'path must be an absolute path') }).strict().parse(await body())
      const superagent = runtime.workspaceRoster.activateByAbsolutePath(path)
      if (!superagent) throw new RouteError(404, 'No resident workspace matches that path')
      const row = runtime.workspaceRoster.list().active.find(item => item.id === superagent.id)
      return { id: superagent.id, name: superagent.name, status: 'active' as const, ...row?.cwd ? { cwd: row.cwd } : {},
        ...row?.updatedAt ? { updatedAt: row.updatedAt } : {} }
    },
    'GET workspace-decisions': () => runtime.workbench.decisions(),
    'GET workspace-signals': () => ({ signals: runtime.workspaceRoster.signals() }),
    'POST workspace-signals/:id': async ({ params, body }) => {
      const action = z.object({ action: z.enum(['confirm', 'dismiss']) }).parse(await body()).action
      runtime.workspaceRoster.resolveSignal(params.id, action)
      return { id: params.id, action }
    },
    'POST workspace-cards/:id': async ({ params, body }) => {
      const card = z.object({ summary: z.string().trim().min(1).max(240), currentFocus: z.string().trim().min(1).max(160) }).parse(await body())
      return runtime.workspaceRoster.refreshCard(params.id, card)
    },
    'POST workspace-consolidation': async ({ body }) => {
      const request = z.object({ superagentId: z.string().trim().min(1).max(200),
        cardDrift: z.object({ summary: z.string().trim().min(1).max(240), currentFocus: z.string().trim().min(1).max(160) }).optional(),
        facts: z.array(z.string().trim().min(1).max(240)).max(5).optional(),
        templateProposal: z.string().trim().min(1).max(240).optional() }).parse(await body())
      return runtime.workspaceRoster.consolidate(request)
    },
    'POST workspace-decisions/:id': async ({ params, body }) => {
      const request = z.object({
        choice: z.enum(['promote', 'stage1-template', 'ignore']),
        silenceMs: z.number().int().positive().max(366 * 24 * 60 * 60 * 1000).optional(),
        note: z.string().trim().max(2000).optional(),
        agentPreset: z.string().trim().min(1).max(200).optional(),
        model: RoleModelSchema.optional(),
      }).strict().parse(await body())
      const promoteOptions = request.agentPreset !== undefined || request.model !== undefined
        ? {
            ...request.agentPreset !== undefined ? { agentPreset: request.agentPreset } : {},
            ...request.model !== undefined ? { model: request.model } : {},
          }
        : undefined
      return promoteOptions
        ? runtime.workspaceRoster.decide(params.id, request.choice, request.silenceMs, request.note, promoteOptions)
        : runtime.workspaceRoster.decide(params.id, request.choice, request.silenceMs, request.note)
    },
    'GET rooms': ({ query }) => ({
      rooms: runtime.rooms.visibleRooms(viewerSessionIds(runtime, query.sessionId), fallbackTeams(runtime)).map(access => ({
        roomId: access.roomId,
        title: access.title,
        source: access.source,
        ...access.kind ? { kind: access.kind } : {},
        ...access.directSuperagentId ? { directSuperagentId: access.directSuperagentId } : {},
        ...access.teamId ? { teamId: access.teamId, teamName: access.teamName ?? access.title } : {},
        ...access.createdBySessionId ? { createdBySessionId: access.createdBySessionId } : {},
      })),
    }),
    'GET rooms/unread': async ({ query }) => {
      const viewerIds = viewerSessionIds(runtime, query.sessionId)
      const cacheKey = viewerIds.join('\0')
      const cached = roomUnreadCache.get(cacheKey)
      if (cached && Date.now() - cached.at < ROOM_UNREAD_CACHE_MS) return cached.value
      const existing = roomUnreadInflight.get(cacheKey)
      if (existing) return existing
      const promise = loadRoomUnread(viewerIds).then(value => {
        roomUnreadCache.set(cacheKey, { at: Date.now(), value })
        return value
      }).finally(() => {
        if (roomUnreadInflight.get(cacheKey) === promise) roomUnreadInflight.delete(cacheKey)
      })
      roomUnreadInflight.set(cacheKey, promise)
      return promise
    },
    'GET rooms/:roomId': async ({ params, query }) => {
      const access = requireRoom(runtime, params.roomId, query.sessionId)
      const roster = roomRoster(runtime, access.roomId)
      const team = localTeamForRoom(runtime, access.roomId)
      const topics = runtime.store.get(KV.rooms.topics(access.roomId)) ?? {}
      const includeApprovals = query?.includeApprovals !== '0'
      const directBot = team?.kind === 'direct' && !team.observerOnly
        ? team.memberIds.map(id => runtime.store.team.superagents.get(id))
          .filter((member): member is Superagent => !!member && member.role !== 'human')
        : []
      const directMeta = team?.kind === 'direct' && directBot.length === 1
        ? { kind: 'direct' as const, directSuperagentId: directBot[0]!.id, directSessionId: sessionIdOfSuperagent(directBot[0]!) }
        : team ? { kind: team.kind } : {}
      const localOriginSessionIds = team
        ? [...new Set(team.memberIds.map(id => runtime.store.team.superagents.get(id))
          .filter((member): member is Superagent => !!member && member.role !== 'human')
          .map(sessionIdOfSuperagent))]
        : undefined
      // When local team membership is already known, fetch snapshot and approvals in parallel instead of serially.
      if (!includeApprovals) {
        const snapshot = await runtime.rooms.snapshot(access.roomId)
        return { ...roomSnapshotView(snapshot, runtime.personSeatSessionId, roster, [], topics), ...directMeta }
      }
      if (localOriginSessionIds && localOriginSessionIds.length > 0) {
        const [snapshot, settled] = await Promise.all([
          runtime.rooms.snapshot(access.roomId),
          Promise.allSettled(localOriginSessionIds.map(async originSessionId =>
            runtime.workbench.listApprovals({ originSessionId }, { signal: runtime.lifetime }))),
        ])
        const pages = settled.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
        const approvalsUnavailable = settled.some(result => result.status === 'rejected')
        const processRequests = mergeApprovals(pages).items.map(item => ({ ...item }))
        const view = { ...roomSnapshotView(snapshot, runtime.personSeatSessionId, roster, processRequests, topics), ...directMeta }
        return approvalsUnavailable ? { ...view, approvalsUnavailable: true } : view
      }
      const snapshot = await runtime.rooms.snapshot(access.roomId)
      const originSessionIds = roomBotSessionIds(snapshot, runtime.personSeatSessionId, roster)
      // One Session's approval page failing must not drop the room snapshot. Successful pages are still merged.
      const settled = await Promise.allSettled(originSessionIds.map(async originSessionId =>
        runtime.workbench.listApprovals({ originSessionId }, { signal: runtime.lifetime })))
      const pages = settled.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
      const approvalsUnavailable = settled.some(result => result.status === 'rejected')
      const processRequests = mergeApprovals(pages).items.map(item => ({ ...item }))
      const view = { ...roomSnapshotView(snapshot, runtime.personSeatSessionId, roster, processRequests, topics), ...directMeta }
      return approvalsUnavailable ? { ...view, approvalsUnavailable: true } : view
    },
    'GET rooms/:roomId/messages': async ({ params, query }) => {
      const access = requireRoom(runtime, params.roomId, query.sessionId)
      const { after, before, limit } = RoomHistoryQuery.parse(query)
      const team = localTeamForRoom(runtime, access.roomId)
      const page = team
        ? await (before === undefined
          ? runtime.rooms.historyForViewer(team.id, limit)
          : runtime.rooms.historyForViewer(team.id, limit, before))
        : await (before === undefined
          ? runtime.rooms.historyRoom(access, limit)
          : runtime.rooms.historyRoom(access, limit, before))
      const roster = roomRoster(runtime, access.roomId)
      const messages = page.messages.filter(message =>
        (after === undefined || message.seq > after) && (before === undefined || message.seq < before))
        .map(message => roomMessageView(message, params.roomId, runtime.personSeatSessionId, roster))
      return { messages }
    },
    'POST rooms/:roomId/posts': async ({ params, query, body }) => {
      const access = requireRoom(runtime, params.roomId, query.sessionId)
      const args = RoomPostBody.parse(await body())
      const team = localTeamForRoom(runtime, access.roomId)
      const post = {
        ...args.messageId !== undefined ? { messageId: args.messageId } : {},
        ...args.topicId !== undefined ? { topicId: args.topicId } : {},
        ...args.topicTitle !== undefined ? { topicTitle: args.topicTitle } : {},
      }
      const posted = team
        ? await runtime.rooms.postPerson(team.id, args.text, post)
        : await runtime.rooms.postRoom(access, args.text, post)
      return roomMessageView(posted, params.roomId, runtime.personSeatSessionId, roomRoster(runtime, access.roomId))
    },
    'PUT rooms/:roomId/topics/:topicId': async ({ params, query, body }) => {
      const access = requireRoom(runtime, params.roomId, query.sessionId)
      const args = RoomTopicBody.parse(await body())
      const topicId = params.topicId.trim()
      if (!topicId || topicId.length > 240) throw new RouteError(400, 'Invalid topic id')
      const key = KV.rooms.topics(access.roomId)
      const title = args.title?.trim() ?? ''
      let meta: RoomTopicMeta | null = null
      runtime.store.atomic(() => {
        const current = runtime.store.get(key) ?? {}
        if (title) {
          meta = { ...current[topicId], title, titleSource: 'manual', updatedAt: new Date().toISOString() }
          runtime.store.set(key, { ...current, [topicId]: meta })
        } else {
          const { [topicId]: _removed, ...rest } = current
          if (Object.keys(rest).length) runtime.store.set(key, rest)
          else runtime.store.delete(key)
          meta = null
        }
      })
      return { roomId: access.roomId, topicId, meta }
    },
    'GET teams': () => teamList(store),
    'GET teams/:id': async ({ params }) => {
      const team = runtime.engine.team(params.id)
      if (!team) throw new RouteError(404, 'Team not found')
      await runtime.rooms.ensure(team)
      const detail = teamDetail(store, params.id)
      if (!detail) throw new RouteError(404, 'Team not found')
      return detail
    },
    'POST teams/:id/close': async ({ params, body }) => {
      const summary = z.object({ summary: z.string().trim().min(1).max(4000) }).parse(await body()).summary
      runtime.engine.dissolveTeam(params.id, summary)
      return { closed: true }
    },
    'POST teams/:id/owner': async ({ params, body }) => {
      const ownerId = z.object({ owner_id: z.string().trim().min(1).max(200) }).parse(await body()).owner_id
      const team = runtime.engine.setTeamOwner(params.id, ownerId)
      return { owner_id: team.leadId ?? ownerId }
    },
    'POST teams/:id/message': async ({ params, body }) => {
      const args = z.object({ text: z.string().trim().min(1).max(4000), at: z.array(z.string().trim().min(1).max(200)).max(5).optional(),
        reply_to: z.string().trim().min(1).max(200).optional(),
        messageId: z.string().trim().min(1).max(240).optional() }).parse(await body())
      const team = runtime.engine.team(params.id)
      if (!team) throw new RouteError(404, 'Team not found')
      // Rooms own durable discussion and wake delivery now. Keep the legacy response key, but do not mirror inbox state.
      const mentions = (args.at ?? []).map(id => {
        const member = store.team.superagents.get(id)
        return member && member.role !== 'human' ? sessionIdOfSuperagent(member) : id
      })
      const woke = [...new Set((args.at ?? []).filter(id => {
        const member = store.team.superagents.get(id)
        return member?.role === 'specialist'
      }))]
      const message = await runtime.rooms.postPerson(team.id, roomPostText(args.text, mentions), args.messageId ?? randomUUID())
      return { message_id: message.messageId, woke }
    },
    'POST events/notify': async ({ body }) => {
      const args = z.object({
        source: z.string().trim().min(1).max(160),
        event_id: z.string().trim().min(1).max(240),
        event_type: z.string().trim().min(1).max(160).optional(),
        summary: z.string().trim().min(1).max(4000),
        mode: z.enum(['auto', 'direct', 'group']).optional(),
        team_id: z.string().trim().min(1).max(200).optional(),
        at: z.array(z.string().trim().min(1).max(200)).max(5).optional(),
        fallback: z.boolean().optional(),
        task_id: z.string().trim().min(1).max(200).optional(),
        trigger_id: z.string().trim().min(1).max(200).optional(),
        reply_to: z.string().trim().min(1).max(200).optional(),
      }).parse(await body())
      const directSessions = runtime.sessions?.holds && runtime.sessions?.prompt && runtime.sessions?.promptedId
        ? {
            holds: runtime.sessions.holds.bind(runtime.sessions),
            prompt: runtime.sessions.prompt.bind(runtime.sessions),
            promptedId: runtime.sessions.promptedId.bind(runtime.sessions),
          }
        : undefined
      const delivery = runtime.delivery ?? new TeamMessageDelivery({
        engine: runtime.engine,
        ...directSessions ? { sessions: directSessions } : {},
        ensureSuperagentSession: runtime.ensureSuperagentSession,
      })
      const request: TeamDeliveryRequest = {
        source: args.source,
        eventId: args.event_id,
        ...args.event_type ? { eventType: args.event_type } : {},
        summary: args.summary,
        ...args.mode ? { mode: args.mode } : {},
        ...args.team_id ? { teamId: args.team_id } : {},
        ...args.at ? { at: args.at } : {},
        ...args.fallback !== undefined ? { fallback: args.fallback } : {},
        ...args.task_id ? { taskId: args.task_id } : {},
        ...args.trigger_id ? { triggerId: args.trigger_id } : {},
        ...args.reply_to ? { replyTo: args.reply_to } : {},
      }
      // Strict direct requests keep the old facade's precise validation errors. A viable direct target uses the unchanged
      // native-Session path; every group/fallback path writes only to the durable room.
      if (directEventTarget(runtime, request) || (request.mode === 'direct' && request.teamId === undefined && request.fallback === false)) {
        const result = await delivery.deliver(request)
        return {
          deduped: result.deduped,
          channel: result.channel,
          routed: result.routed,
          ...result.sessionId ? { session_id: result.sessionId } : {},
          message_id: result.messageId,
          woke: result.woke,
        }
      }
      const { team, routed } = eventRoomTeam(runtime, request)
      const { mentions, woke } = addressedSessions(runtime, team, request.at)
      const sender = eventSender(runtime, team)
      const line = roomPostText(roomEventText(request), mentions)
      const posted = await runtime.rooms.postMember(team.id, sender.sessionId,
        sender.external ? `[external event] ${line}` : line, key('team-event', request.source, request.eventId))
      return { deduped: posted.replayed, channel: 'group', routed, team_id: team.id,
        message_id: posted.messageId, woke: posted.replayed ? [] : woke }
    },
    'GET teams/:id/messages': async ({ params, query }) => {
      const team = runtime.engine.team(params.id)
      if (!team) throw new RouteError(404, 'Team not found')
      const after = query.after || undefined
      const rawLimit = query.limit === undefined ? 200 : Number(query.limit)
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 500) : 200
      const page = await runtime.rooms.historyForViewer(team.id, limit)
      const roster = teamRoomRoster(store, team)
      const messages = page.messages.filter(message => !after
        || (/^\d+$/.test(after) ? message.seq > Number(after) : message.createdAt > after))
        .map(message => roomMessageView(message, team.roomId ?? params.id, runtime.personSeatSessionId, roster))
      return roomTeamMessages(messages, roster)
    },
    'POST teams/:id/pause': async () => { throw new RouteError(410, 'Room conversations do not support pause') },
    'POST teams': async ({ body }) => {
      const args = z.object({ name: z.string().trim().min(1).max(160), member_ids: z.array(z.string().trim().min(1).max(200)).min(1).max(16),
        kind: z.enum(['group', 'direct']).optional(), lead_id: z.string().trim().min(1).max(200).optional(),
        include_humans: z.boolean().optional() }).parse(await body())
      const kind = args.kind ?? 'group'
      const team = runtime.engine.addTeam({ id: `team-${Date.now().toString(36)}`, name: args.name, kind, memberIds: args.member_ids,
        ...args.lead_id ? { leadId: args.lead_id } : {},
        ...args.include_humans === false ? { observerOnly: true as const } : {},
        createdAt: '' })
      await runtime.rooms.ensure(team)
      return { team_id: team.id }
    },
    'GET workspaces': () => ({ workspaces: runtime.listLocalWorkspaces?.() ?? [] }),
    'GET superagents': () => superagentList(store, workbenchOrigin()),
    'GET superagents/:id/messages': async ({ params, query }) => {
      const superagent = resolveSuperagent(store, params.id)
      if (!superagent) throw new RouteError(404, 'Superagent not found')
      if (superagent.role === 'human') throw new RouteError(400, 'Human has no direct agent session')
      const after = query?.after || undefined
      const rawLimit = query?.limit === undefined ? 50 : Number(query.limit)
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 50
      const sessionId = sessionIdOfSuperagent(superagent)
      const read = runtime.sessions.readMessages
        ? await runtime.sessions.readMessages(sessionId, { ...after ? { after } : {}, limit })
        : { status: 'offline' as const, messages: [] }
      return { superagentId: superagent.id, sessionId, status: read.status, messages: read.messages }
    },
    'POST superagents/:id/direct-room': async ({ params }) => {
      const superagent = resolveSuperagent(store, params.id)
      if (!superagent) throw new RouteError(404, 'Superagent not found')
      if (superagent.role === 'human') throw new RouteError(400, 'Human has no direct room')
      if (!superagentResident(superagent)) throw new RouteError(400, 'Only resident PMs have a direct room')
      if (superagentLayerOf(superagent) !== 'pm' || superagent.roleKind === 'companion') {
        throw new RouteError(400, 'Direct room is only available for resident PMs')
      }
      const existing = runtime.rooms.directTeamFor(superagent.id)
      if (!existing && !superagentActive(superagent)) {
        throw new UserError('superagentDisabled', { superagent: superagent.id })
      }
      const team = await runtime.rooms.ensureDirect(superagent.id)
      return {
        teamId: team.id,
        roomId: team.roomId!,
        superagentId: superagent.id,
        sessionId: sessionIdOfSuperagent(superagent),
        name: superagent.name,
      }
    },
    'GET superagents/:id/profile': ({ params }) => {
      const superagent = resolveSuperagent(store, params.id)
      if (!superagent) throw new RouteError(404, 'Superagent not found')
      return runtime.profiles.read(superagent)
    },
    'PUT superagents/:id/agents-md': async ({ params, body }) => {
      const superagent = resolveSuperagent(store, params.id)
      if (!superagent) throw new RouteError(404, 'Superagent not found')
      const write = z.object({ content: z.string().max(AGENTS_MD_LIMIT), baseMtime: z.number() }).parse(await body())
      try { return runtime.profiles.writeAgentsMd(superagent, write) }
      catch (error) {
        if (error instanceof AgentsMdConflict) throw new RouteError(409, 'AGENTS.md changed since it was read; reload before saving')
        throw error
      }
    },
    'PUT superagents/:id/avatar': async ({ params, body }) => {
      const args = z.object({ avatarId: AvatarIdSchema.nullable() }).strict().parse(await body())
      const existing = resolveSuperagentBySession(store, params.id)
      if (!existing) throw new RouteError(404, 'Superagent not found')
      if (existing.role === 'human') throw new RouteError(400, 'Human seat has no avatar')
      const updated = runtime.engine.updateSuperagent(existing.id, { avatarId: args.avatarId })
      return { id: updated.id, sessionId: sessionIdOfSuperagent(updated), avatarId: updated.avatarId ?? null }
    },
    'GET superagents/:id/skills/:name': ({ params }) => {
      const superagent = resolveSuperagent(store, params.id)
      if (!superagent) throw new RouteError(404, 'Superagent not found')
      const skill = runtime.profiles.skill(superagent, params.name)
      if (!skill) throw new RouteError(404, 'Skill not found')
      return skill
    },
    'POST superagents': async ({ body }) => {
      const args = z.object({ id: z.string().trim().min(1).max(200).optional(), name: z.string().trim().min(1).max(160),
        layer: SuperagentLayerSchema.optional(), level: SuperagentLevelSchema.optional(),
        roleKind: ResidentRoleKindSchema.optional(), toolPolicy: ResidentToolPolicySchema.optional(),
        parentSessionId: z.string().trim().min(1).max(400).optional(),
        triggers: z.array(ResidentTriggerRuleSchema).max(32).optional(),
        joinAllHands: z.boolean().optional(),
        sessionCapabilities: SessionCapabilitiesSchema.optional(),
        capabilities: z.array(z.string().trim().min(1).max(200)).max(16).optional(), persona: z.string().trim().min(1).max(4000).optional(),
        skills: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
        directory: z.string().trim().min(1).max(1000).optional(),
        workspaceId: WorkspaceIdSchema.optional(),
        host: SuperagentHostSchema.optional(),
        repository: z.string().trim().max(200).optional(),
        feishuCli: z.string().trim().max(1000).optional(),
        acpRoleId: z.string().trim().min(1).max(200).optional(), companionRoleId: z.string().trim().min(1).max(200).optional(),
        avatarId: AvatarIdSchema.optional(),
        agentPreset: z.string().trim().min(1).max(200).optional(),
        model: RoleModelSchema.optional() }).parse(await body())
      if (args.id && clashesWithCompanion(args.id)) throw new UserError('companionIdReserved', { id: args.id })
      const { targetPreset, model } = validatePresetAndModel(args.agentPreset, args.model)
      if (isExternalAcpPreset(targetPreset) && runtime.hasSuperAgentToken === false) {
        throw new ShellError(
          403,
          'Creating a superagent with an external ACP preset requires ONEAGENTS_SUPERAGENT_TOKEN',
          'superagent_capability_auth_required',
        )
      }
      const resolvedWorkspace = runtime.resolveWorkspaceBinding
        ? runtime.resolveWorkspaceBinding({
          ...args.workspaceId ? { workspaceId: args.workspaceId } : {},
          ...args.directory ? { directory: args.directory } : {},
        })
        : args.workspaceId
          ? (() => { throw new WorkspaceBindingError(`Unknown local DSH workspace: ${args.workspaceId}`, 400) })()
          : { ...args.directory ? { directory: args.directory } : {} }
      const resolvedId = checkedSuperagentId(args.id?.trim() || newSuperagentId())
      if (clashesWithCompanion(resolvedId)) throw new UserError('companionIdReserved', { id: resolvedId })
      const superagentsStore = runtime.store?.team?.superagents
      if (typeof superagentsStore?.get === 'function' && superagentsStore.get(resolvedId)) {
        throw new UserError('superagentExists')
      }
      const existingList = typeof superagentsStore?.list === 'function' ? superagentsStore.list() : []
      const root = resolvedId === ALICE_ID
      const layer = root ? 'pm' : (args.layer ?? 'pm')
      const level = checkedSuperagentLevel(args.level ?? (root ? 0 : 1), root)
      const explicitCapabilities = args.sessionCapabilities === undefined
        ? undefined
        : checkedSessionCapabilities(args.sessionCapabilities, layer)
      checkedCapabilityProjectRoot(resolvedWorkspace.directory, explicitCapabilities)
      if (args.parentSessionId !== undefined) {
        checkedParentSessionId(args.parentSessionId, resolvedId, existingList, {
          id: resolvedId, role: 'specialist', ...(root ? { isRoot: true, level: 0 } : {}),
        })
      }
      if (!root && resolvedWorkspace.workspaceId !== undefined) {
        checkedWorkspaceId(resolvedWorkspace.workspaceId)
      }
      if (args.host !== undefined) {
        checkedSuperagentHost(args.host)
      }
      const stateDir = runtime.machine?.stateDir
      const draftSuperagent: Superagent = {
        id: resolvedId,
        name: args.name,
        role: 'specialist',
        resident: true,
        layer,
        level,
        createdAt: '',
        ...resolvedWorkspace.directory ? { directory: resolvedWorkspace.directory } : {},
        ...explicitCapabilities ? { sessionCapabilities: explicitCapabilities } : {},
      }
      assertUniqueWorkspacePm(draftSuperagent, existingList)
      const roleDir = stateDir ? sessionWorkingDirectory(draftSuperagent, stateDir, existsSync) : resolvedWorkspace.directory
      const capabilitiesHomeFallback = stateDir ?? explicitCapabilities?.homeCwd
      const capabilities = capabilitiesHomeFallback
        ? superagentSessionCapabilities(draftSuperagent, capabilitiesHomeFallback)
        : undefined
      if (roleDir && isAbsolute(roleDir) && !existsSync(roleDir)) mkdirSync(roleDir, { recursive: true })
      const nativeSessionId = runtime.createNativeSession
        ? await runtime.createNativeSession(roleDir, args.name, {
            agentPreset: targetPreset,
            ...(model ? { model } : {}),
          })
        : undefined
      const orphanHost = {
        context: runtime.context,
        releaseSession: runtime.releaseSession,
        archiveSession: runtime.archiveSession,
      }
      if (nativeSessionId && runtime.bindSession && capabilities) {
        const allowMissingToken = !isExternalAcpPreset(targetPreset)
        try {
          if (allowMissingToken && runtime.hasSuperAgentToken === false) {
            await runtime.bindSession(nativeSessionId, capabilities, { allowMissingToken: true })
          } else {
            await runtime.bindSession(nativeSessionId, capabilities)
          }
        } catch (error) {
          await cleanupOrphanSession(orphanHost, nativeSessionId, undefined, 'orphan created')
          if (error instanceof ShellError) throw error
          if (error instanceof WorkbenchHttpError) {
            throw new ShellError(normalizeShellErrorStatus(error.status), error.message, error.code)
          }
          if (error instanceof WorkbenchUnavailableError) {
            throw new ShellError(502, error.message, 'WORKBENCH_UNAVAILABLE')
          }
          throw error
        }
      }
      let superagent: Superagent
      try {
        superagent = runtime.engine.addSuperagent({ id: resolvedId,
          ...nativeSessionId ? { sessionId: nativeSessionId } : {},
          ...(args.agentPreset !== undefined ? { agentPreset: targetPreset } : {}),
          resident: true,
          name: args.name, role: 'specialist', createdAt: '',
          ...args.layer !== undefined ? { layer: args.layer } : {}, ...args.level !== undefined ? { level: args.level } : {},
          ...args.roleKind !== undefined ? { roleKind: args.roleKind } : {},
          ...args.toolPolicy !== undefined ? { toolPolicy: args.toolPolicy } : {},
          ...args.parentSessionId !== undefined ? { parentSessionId: args.parentSessionId } : {},
          ...args.triggers !== undefined ? { triggers: args.triggers } : {},
          ...args.joinAllHands !== undefined ? { joinAllHands: args.joinAllHands } : {},
          ...explicitCapabilities && capabilities ? { sessionCapabilities: capabilities } : {},
          ...args.capabilities ? { capabilities: args.capabilities } : {}, ...args.persona ? { persona: args.persona } : {},
          ...args.skills ? { skills: args.skills } : {},
          ...resolvedWorkspace.directory ? { directory: resolvedWorkspace.directory } : {},
          ...resolvedWorkspace.workspaceId ? { workspaceId: resolvedWorkspace.workspaceId } : {},
          ...args.host ? { host: args.host } : {},
          ...args.repository ? { repository: args.repository } : {},
          ...args.feishuCli ? { feishuCli: args.feishuCli } : {},
          ...args.acpRoleId ? { acpRoleId: args.acpRoleId } : {}, ...args.companionRoleId ? { companionRoleId: args.companionRoleId } : {},
          ...args.avatarId ? { avatarId: args.avatarId } : {} })
      } catch (error) {
        await cleanupOrphanSession(orphanHost, nativeSessionId, undefined, 'orphan created')
        throw error
      }
      await runtime.ensureSuperagentSession?.(superagent)
      return {
        id: superagent.id,
        sessionId: sessionIdOfSuperagent(superagent),
        ...(superagent.agentPreset ? { agentPreset: superagent.agentPreset } : {}),
      }
    },
    'POST superagents/promote': async ({ body }) => {
      const args = z.object({
        sourceSessionId: z.string().trim().min(1).max(400),
        mode: z.enum(['inherit', 'fork', 'bind']).optional(),
        targetSuperagentId: z.string().trim().min(1).max(200).optional(),
        id: z.string().trim().min(1).max(200).optional(),
        name: z.string().trim().min(1).max(160).optional(),
        layer: SuperagentLayerSchema.optional(),
        level: SuperagentLevelSchema.optional(),
        roleKind: ResidentRoleKindSchema.optional(),
        toolPolicy: ResidentToolPolicySchema.optional(),
        parentSessionId: z.string().trim().min(1).max(400).optional(),
        triggers: z.array(ResidentTriggerRuleSchema).max(32).optional(),
        joinAllHands: z.boolean().optional(),
        skills: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
        sessionCapabilities: SessionCapabilitiesSchema.optional(),
        capabilities: z.array(z.string().trim().min(1).max(200)).max(16).optional(),
        persona: z.string().trim().min(1).max(4000).optional(),
        directory: z.string().trim().min(1).max(1000).optional(),
        workspaceId: WorkspaceIdSchema.optional(),
        host: SuperagentHostSchema.optional(),
        repository: z.string().trim().max(200).optional(),
        feishuCli: z.string().trim().max(1000).optional(),
        acpRoleId: z.string().trim().min(1).max(200).optional(),
        companionRoleId: z.string().trim().min(1).max(200).optional(),
        agentPreset: z.string().trim().min(1).max(200).optional(),
        model: RoleModelSchema.optional(),
        atSeq: z.number().int().nonnegative().optional(),
      }).strict().parse(await body())
      if (args.mode === 'bind') throw new RouteError(400, BIND_UNSUPPORTED_MESSAGE)
      if (!runtime.promote) throw new RouteError(501, 'This deployment cannot promote a Session')
      // The two target forms are exclusive; refuse any create-only field alongside targetSuperagentId instead of silently dropping it.
      if (args.targetSuperagentId) {
        const conflicting = HTTP_PROMOTE_CREATE_ONLY_FIELDS.filter(field => args[field] !== undefined)
        if (conflicting.length > 0) {
          throw new PromoteError(
            400,
            `Cannot pass create-only field(s) (${conflicting.join(', ')}) with targetSuperagentId; merge accepts only sourceSessionId, targetSuperagentId, workspaceId, directory, and host (plus compatibility fields mode and atSeq). Use PATCH superagents/${args.targetSuperagentId} to update role attributes.`,
            'PROMOTE_MERGE_FIELD_CONFLICT',
          )
        }
      }
      return await runtime.promote({ sourceSessionId: args.sourceSessionId, mode: 'inherit',
        ...args.targetSuperagentId ? { targetSuperagentId: args.targetSuperagentId } : {},
        ...args.targetSuperagentId ? {} : { newSuperagent: { ...args.id ? { id: args.id } : {}, name: args.name ?? '',
          ...args.layer !== undefined ? { layer: args.layer } : {}, ...args.level !== undefined ? { level: args.level } : {},
          ...args.roleKind !== undefined ? { roleKind: args.roleKind } : {},
          ...args.toolPolicy !== undefined ? { toolPolicy: args.toolPolicy } : {},
          ...args.parentSessionId !== undefined ? { parentSessionId: args.parentSessionId } : {},
          ...args.triggers !== undefined ? { triggers: args.triggers } : {},
          ...args.joinAllHands !== undefined ? { joinAllHands: args.joinAllHands } : {},
          ...args.skills ? { skills: args.skills } : {},
          ...args.sessionCapabilities ? { sessionCapabilities: args.sessionCapabilities } : {},
          ...args.capabilities ? { capabilities: args.capabilities } : {}, ...args.persona ? { persona: args.persona } : {},
          ...args.repository ? { repository: args.repository } : {}, ...args.feishuCli ? { feishuCli: args.feishuCli } : {},
          ...args.acpRoleId ? { acpRoleId: args.acpRoleId } : {}, ...args.companionRoleId ? { companionRoleId: args.companionRoleId } : {},
          ...args.agentPreset !== undefined ? { agentPreset: args.agentPreset } : {},
          ...args.model !== undefined ? { model: args.model } : {} } },
        ...args.atSeq !== undefined ? { atSeq: args.atSeq } : {},
        ...args.directory ? { directory: args.directory } : {},
        ...args.workspaceId ? { workspaceId: args.workspaceId } : {},
        ...args.host ? { host: args.host } : {} })
    },
    'POST superagents/:id': updateSuperagentHandler,
    'PATCH superagents/:id': updateSuperagentHandler,
    'POST superagents/:id/rotate-session': async ({ params, body }) => {
      const args = z.object({
        agentPreset: z.string().trim().min(1).max(200).optional(),
        model: RoleModelSchema.optional(),
        reason: z.string().trim().min(1).max(500).optional(),
        clientRequestId: z.string().trim().min(1).max(200).optional(),
        handoffMode: z.enum(ROTATE_HANDOFF_MODES).optional(),
      }).strict().parse(await body())
      if (!runtime.rotateSession) throw new RouteError(501, 'This deployment cannot rotate a superagent Session')
      return await runtime.rotateSession(params.id, args)
    },
    'PUT sessions/:sessionId/resident': async ({ params, body }) => {
      const args = z.object({
        mode: z.enum(['inherit', 'fork', 'bind']).optional(),
        atSeq: z.number().int().nonnegative().optional(),
        name: z.string().trim().min(1).max(160).optional(),
        layer: SuperagentLayerSchema.optional(),
        level: SuperagentLevelSchema.optional(),
        roleKind: ResidentRoleKindSchema.optional(),
        directory: z.string().trim().min(1).max(1000).nullable().optional(),
        workspaceId: WorkspaceIdSchema.nullable().optional(),
        host: SuperagentHostSchema.nullable().optional(),
        parentSessionId: z.string().trim().min(1).max(400).nullable().optional(),
        toolPolicy: ResidentToolPolicySchema.nullable().optional(),
        triggers: z.array(ResidentTriggerRuleSchema).max(32).nullable().optional(),
        joinAllHands: z.boolean().optional(),
        persona: z.string().trim().min(1).max(4000).nullable().optional(),
        capabilities: z.array(z.string().trim().min(1).max(200)).max(16).nullable().optional(),
        skills: z.array(z.string().trim().min(1).max(80)).max(16).nullable().optional(),
        repository: z.string().trim().max(200).nullable().optional(),
        feishuCli: z.string().trim().max(1000).nullable().optional(),
        acpRoleId: z.string().trim().min(1).max(200).nullable().optional(),
        avatarId: AvatarIdSchema.nullable().optional(),
        sessionCapabilities: SessionCapabilitiesSchema.optional(),
        agentPreset: z.string().trim().min(1).max(200).optional(),
        model: RoleModelSchema.optional(),
      }).strict().parse(await body())
      if (args.mode === 'bind') throw new RouteError(400, BIND_UNSUPPORTED_MESSAGE)
      const sourceSessionId = checkSourceSession(params.sessionId, runtime.masterId, runtime.personSeatSessionId)
      // Re-activating or updating a Session that is ALREADY owned by a roster superagent (e.g., after `DELETE` demotion)
      // keeps that superagent's own Session. Ordinary sessions are never bound in-place and always go through promotion.
      const existing = resolveSuperagentBySession(store, sourceSessionId)
      if (existing) {
        if (existing.role === 'human') throw new RouteError(400, 'Human seat cannot be bound as a resident session')
        const resolveBinding = (input: { workspaceId?: string; directory?: string }): WorkspaceBinding => runtime.resolveWorkspaceBinding
          ? runtime.resolveWorkspaceBinding(input)
          : input.workspaceId
            ? (() => { throw new WorkspaceBindingError(`Unknown local DSH workspace: ${input.workspaceId}`, 400) })()
            : { ...input.directory ? { directory: input.directory } : {} }
        const workspaceChange = resolveWorkspaceUpdate(resolveBinding, {
          ...args.workspaceId !== undefined ? { workspaceId: args.workspaceId } : {},
          ...args.directory !== undefined ? { directory: args.directory } : {},
        }, existing)
        if (args.model !== undefined) {
          throw new RouteError(
            400,
            'Cannot change model when re-activating an existing resident Session; use POST superagents/:id/rotate-session instead',
          )
        }
        let updatedPreset: string | undefined
        if (args.agentPreset !== undefined) {
          const currentPreset = existing.agentPreset?.trim() || SUPERAGENT_PRESET
          const requestedPreset = validatePresetAndModel(args.agentPreset, undefined, currentPreset).targetPreset
          if (requestedPreset !== currentPreset) {
            throw new RouteError(
              400,
              `Cannot change agentPreset from "${currentPreset}" to "${requestedPreset}" on an existing resident Session; use POST superagents/:id/rotate-session instead`,
            )
          }
          updatedPreset = requestedPreset
        }
        const updated = runtime.engine.updateSuperagent(existing.id, {
          resident: true,
          ...args.name !== undefined ? { name: args.name } : {},
          ...args.layer !== undefined ? { layer: args.layer } : {},
          ...args.level !== undefined ? { level: args.level } : {},
          ...args.roleKind !== undefined ? { roleKind: args.roleKind } : {},
          ...workspaceChange.directory !== undefined ? { directory: workspaceChange.directory } : {},
          ...workspaceChange.workspaceId !== undefined ? { workspaceId: workspaceChange.workspaceId } : {},
          ...args.host !== undefined ? { host: args.host } : {},
          ...args.parentSessionId !== undefined ? { parentSessionId: args.parentSessionId } : {},
          ...args.toolPolicy !== undefined ? { toolPolicy: args.toolPolicy } : {},
          ...args.triggers !== undefined ? { triggers: args.triggers } : {},
          ...args.joinAllHands !== undefined ? { joinAllHands: args.joinAllHands } : {},
          ...args.persona !== undefined ? { persona: args.persona } : {},
          ...args.capabilities !== undefined ? { capabilities: args.capabilities } : {},
          ...args.skills !== undefined ? { skills: args.skills } : {},
          ...args.repository !== undefined ? { repository: args.repository || null } : {},
          ...args.feishuCli !== undefined ? { feishuCli: args.feishuCli || null } : {},
          ...args.acpRoleId !== undefined ? { acpRoleId: args.acpRoleId } : {},
          ...args.avatarId !== undefined ? { avatarId: args.avatarId } : {},
          ...args.sessionCapabilities !== undefined ? { sessionCapabilities: args.sessionCapabilities } : {},
          ...updatedPreset !== undefined ? { agentPreset: updatedPreset } : {},
        })
        const sid = sessionIdOfSuperagent(updated)
        runtime.sessions?.refreshRestrictionsFor?.(sid)
        if (superagentActive(updated)) await runtime.ensureSuperagentSession?.(updated)
        return { id: updated.id, sessionId: sid, sourceSessionId, mode: 'inherit' as const, resident: true as const,
          ...updated.agentPreset ? { agentPreset: updated.agentPreset } : {},
          ...updated.directory ? { directory: updated.directory } : {},
          ...updated.workspaceId ? { workspaceId: updated.workspaceId } : {},
          ...updated.host ? { host: updated.host } : {} }
      }
      if (!runtime.promote) throw new RouteError(501, 'This deployment cannot designate a Session as resident')
      const result = await runtime.promote({
        sourceSessionId,
        mode: 'inherit',
        ...args.atSeq !== undefined ? { atSeq: args.atSeq } : {},
        ...typeof args.directory === 'string' && args.directory ? { directory: args.directory } : {},
        ...typeof args.workspaceId === 'string' && args.workspaceId ? { workspaceId: args.workspaceId } : {},
        ...typeof args.host === 'string' && args.host ? { host: args.host } : {},
        newSuperagent: {
          name: args.name ?? sourceSessionId,
          ...args.layer !== undefined ? { layer: args.layer } : {},
          ...args.level !== undefined ? { level: args.level } : {},
          ...args.roleKind !== undefined ? { roleKind: args.roleKind } : {},
          ...args.toolPolicy ? { toolPolicy: args.toolPolicy } : {},
          ...typeof args.parentSessionId === 'string' ? { parentSessionId: args.parentSessionId } : {},
          ...args.triggers ? { triggers: args.triggers } : {},
          ...args.joinAllHands !== undefined ? { joinAllHands: args.joinAllHands } : {},
          ...args.skills ? { skills: args.skills } : {},
          ...args.sessionCapabilities ? { sessionCapabilities: args.sessionCapabilities } : {},
          ...args.capabilities ? { capabilities: args.capabilities } : {},
          ...typeof args.persona === 'string' ? { persona: args.persona } : {},
          ...typeof args.repository === 'string' && args.repository ? { repository: args.repository } : {},
          ...typeof args.feishuCli === 'string' && args.feishuCli ? { feishuCli: args.feishuCli } : {},
          ...typeof args.acpRoleId === 'string' && args.acpRoleId ? { acpRoleId: args.acpRoleId } : {},
          ...args.agentPreset !== undefined ? { agentPreset: args.agentPreset } : {},
          ...args.model !== undefined ? { model: args.model } : {},
        },
      })
      return { ...result, resident: true as const }
    },
    'DELETE sessions/:sessionId/resident': ({ params }) => {
      const existing = resolveSuperagentBySession(store, params.sessionId)
      if (!existing) throw new RouteError(404, 'Superagent not found')
      if (existing.role === 'human') throw new RouteError(400, 'Human seat is not a resident session')
      if (isRootSuperagent(existing)) throw new UserError('builtinProtected')
      const updated = runtime.engine.updateSuperagent(existing.id, { resident: false })
      const sid = sessionIdOfSuperagent(updated)
      runtime.releaseSession?.(sid)
      return { id: updated.id, sessionId: sid, resident: false as const }
    },
    'POST sessions/:sessionId/trigger': async ({ params, body }) => {
      const args = z.object({
        action: z.enum(['assist_dispatch', 'distill_skill', 'distill_rule', 'custom']).optional(),
        context: z.record(z.string(), z.unknown()).optional(),
        prompt: z.string().trim().min(1).max(4000).optional(),
      }).strict().parse(await body())
      if (!runtime.residentTriggers) throw new RouteError(501, 'Resident trigger dispatcher is unavailable')
      return await runtime.residentTriggers.triggerManual(params.sessionId, {
        action: args.action ?? 'custom',
        ...args.context ? { context: args.context } : {},
        ...args.prompt ? { prompt: args.prompt } : {},
      })
    },
    'POST executor/pause': async ({ body }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel'),
    'PUT settings/:block': async ({ params, body }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      return runtime.settings.save(block, request.value, request.revision, 'panel')
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params }) => ({ policy: await runtime.settings.sync(params.id) }),
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET tool-catalog': () => runtime.toolCatalog?.() ?? { source: 'fallback' as const, catalog: DEFAULT_ONEAGENTS_TOOL_CATALOG },
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative() }).parse(await promptBody(input))
      return savePrompts(runtime, request.config, request.baseRevision, 'panel')
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { run: run as (input: Input<keyof RouteTable>) => unknown, params }
  }
  return undefined
}
/**
 * The query keys the SSE proxy forwards. Anything else is refused, so the route cannot be used to smuggle a Workbench call
 * this deployment's tokens should not make.
 */
const EVENT_QUERY_KEYS = new Set(['originSessionId', 'originSessionIds', 'jobId', 'afterEventId', 'includeSnapshot'])
/**
 * The shutdown aborter every open SSE proxy registers with: one listener per plugin lifetime instead of one per stream.
 *
 * A page legitimately holds several streams open (a tab per group), and Node warns once an emitter carries more than ten
 * listeners, so each stream's abort callback lives in this set and a single listener walks it. Registering returns the
 * function that removes the callback, which the stream calls when it ends on its own.
 */
class LifetimeAborters {
  private readonly active = new Set<() => void>()
  private watched?: AbortSignal
  add(lifetime: AbortSignal, run: () => void): () => void {
    if (lifetime.aborted) { run(); return () => {} }
    if (this.watched !== lifetime) {
      this.watched = lifetime
      lifetime.addEventListener('abort', () => { for (const item of [...this.active]) item() }, { once: true })
    }
    this.active.add(run)
    return () => { this.active.delete(run) }
  }
}
/** Shared SSE proxy lifecycle: page close and plugin shutdown abort the same upstream request exactly once. */
async function proxyEventStream(runtime: HttpHost, req: IncomingMessage, res: ServerResponse, aborters: LifetimeAborters,
  open: (signal: AbortSignal) => Promise<Response>, label: string, filter?: ReadonlySet<string>): Promise<void> {
  const upstreamAbort = new AbortController()
  let finished = false
  let unregister: () => void = () => {}
  const cleanup = () => {
    if (finished) return
    finished = true
    upstreamAbort.abort()
    res.removeListener('close', onClose)
    unregister()
  }
  const onClose = () => { cleanup() }
  unregister = aborters.add(runtime.lifetime, () => {
    upstreamAbort.abort()
    if (!res.destroyed && !res.writableEnded) res.end()
    cleanup()
  })
  if (finished) return
  res.on('close', onClose)
  try {
    const upstream = await open(upstreamAbort.signal)
    if (finished) { await upstream.body?.cancel().catch(() => {}); return }
    if (!upstream.ok || !upstream.body) {
      // The refused body is never read: cancel it so the connection is not left open behind the answer.
      await upstream.body?.cancel().catch(() => {})
      cleanup()
      if (res.destroyed || res.writableEnded) return
      json(res, upstream.status === 404 ? 404 : 502, { error: `The ${label} Workbench event stream failed (${upstream.status})` })
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    })
    if (typeof res.flushHeaders === 'function') res.flushHeaders()
    const body = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0])
    body.on('error', () => { cleanup(); if (!res.destroyed && !res.writableEnded) res.end() })
    res.on('close', () => body.destroy())
    if (!filter) { body.on('end', cleanup); body.pipe(res); return }
    // Several Sessions: relay each frame whose payload names one of them, and every frame that names none at all (a
    // snapshot, a resync, a heartbeat comment), so the page can never be left stale by a filtered control frame.
    const parser = new SseParser()
    const write = (frames: ReturnType<SseParser['push']>) => {
      for (const frame of frames) {
        if (finished || res.destroyed || res.writableEnded || !frameBelongsTo(frame, filter)) continue
        res.write(frame.raw)
      }
    }
    body.on('data', (chunk: Buffer) => { write(parser.push(chunk)) })
    body.on('end', () => { write(parser.flush()); if (!res.destroyed && !res.writableEnded) res.end(); cleanup() })
  } catch (error) {
    cleanup()
    // A page that went away mid-handshake, or an upstream abort this proxy itself caused, is not a failure to report.
    if (res.destroyed || res.writableEnded) return
    if (error instanceof Error && error.name === 'AbortError') return
    if (res.headersSent) { res.end(); return }
    json(res, 502, { error: workbenchProblem(error) ?? (error instanceof Error ? error.message : String(error)) })
  }
}

/**
 * Proxy `GET /orchestrator/api/a2a/events` to the Workbench event stream.
 *
 * A browser `EventSource` is a GET that cannot set a custom header, so this route is fenced on the loopback/tailnet
 * `Host` and `Origin` alone (`samePageOrigin`) instead of requiring `x-orchestrator-request`. One Session is relayed as
 * `originSessionId`; a group keeps one upstream stream and forwards only frames belonging to its members.
 */
async function a2aEvents(runtime: HttpHost, req: IncomingMessage, res: ServerResponse, url: URL, port: number,
  aborters: LifetimeAborters): Promise<void> {
  if (req.method !== 'GET') { json(res, 405, { error: 'The A2A event stream is a GET' }); return }
  if (!samePageOrigin(req, port)) { json(res, 403, { error: 'Same-origin event request required' }); return }
  for (const key of url.searchParams.keys()) {
    if (!EVENT_QUERY_KEYS.has(key)) { json(res, 400, { error: `Unknown event query parameter: ${key}` }); return }
  }
  const afterEventId = url.searchParams.get('afterEventId')
  const includeSnapshot = url.searchParams.get('includeSnapshot')
  if (afterEventId !== null && !/^\d+$/.test(afterEventId)) { json(res, 400, { error: 'afterEventId must be a non-negative integer' }); return }
  if (includeSnapshot !== null && includeSnapshot !== '0' && includeSnapshot !== '1') {
    json(res, 400, { error: 'includeSnapshot must be 0 or 1' }); return
  }
  const ids = originSessionIds({ originSessionId: url.searchParams.get('originSessionId') ?? '',
    originSessionIds: url.searchParams.get('originSessionIds') ?? '' })
  const filter = ids.length > 1 ? new Set(ids) : undefined
  await proxyEventStream(runtime, req, res, aborters, signal => runtime.workbench.openEventStream({
    ...!filter && ids[0] ? { originSessionId: ids[0] } : {},
    ...url.searchParams.get('jobId') ? { jobId: url.searchParams.get('jobId')! } : {},
    ...afterEventId !== null ? { afterEventId: Number(afterEventId) } : {},
    ...includeSnapshot !== null ? { includeSnapshot: includeSnapshot === '1' } : {},
    ...typeof req.headers['last-event-id'] === 'string' ? { lastEventId: req.headers['last-event-id'] } : {},
  }, { signal }), 'A2A', filter)
}

/** Proxy one room's Workbench SSE stream. Only the room-local event cursor is accepted; relay secrets never reach the page. */
async function roomEvents(runtime: HttpHost, req: IncomingMessage, res: ServerResponse, roomId: string, url: URL, port: number,
  aborters: LifetimeAborters): Promise<void> {
  if (req.method !== 'GET') { json(res, 405, { error: 'The room event stream is a GET' }); return }
  if (!samePageOrigin(req, port)) { json(res, 403, { error: 'Same-origin event request required' }); return }
  for (const key of url.searchParams.keys()) {
    if (key !== 'afterEventId' && key !== 'sessionId') { json(res, 400, { error: `Unknown room event query parameter: ${key}` }); return }
  }
  const afterEventId = url.searchParams.get('afterEventId')
  if (afterEventId !== null && !/^\d+$/.test(afterEventId)) {
    json(res, 400, { error: 'afterEventId must be a non-negative integer' }); return
  }
  // Never proxy a room no local viewer may see. An unknown or non-member id is the same 404 as the JSON room routes.
  try { requireRoom(runtime, roomId, url.searchParams.get('sessionId') ?? undefined) }
  catch (error) { json(res, ...failure(error)); return }
  await proxyEventStream(runtime, req, res, aborters, signal => runtime.workbench.openRoomEventStream({
    roomId,
    ...afterEventId !== null ? { afterEventId: Number(afterEventId) } : {},
    ...typeof req.headers['last-event-id'] === 'string' ? { lastEventId: req.headers['last-event-id'] } : {},
  }, { signal }), 'room')
}
const CLIENT_DIAG_MAX_BYTES = 4096
const ClientDiagnosticOccupant = z.object({
  registrant: z.string().optional(),
  priority: z.number().finite().optional(),
  active: z.boolean().optional(),
})
const ClientDiagnosticBody = z.object({
  event: z.string().trim().min(1),
  slot: z.string().optional(),
  message: z.string().optional(),
  stack: z.string().optional(),
  occupants: z.array(ClientDiagnosticOccupant).max(32).optional(),
  userAgent: z.string().optional(),
})
async function clientDiagnostics(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const parsed = ClientDiagnosticBody.parse(await readBody(req, CLIENT_DIAG_MAX_BYTES))
  const record = {
    event: parsed.event.slice(0, 120),
    ...parsed.slot !== undefined ? { slot: parsed.slot.slice(0, 120) } : {},
    ...parsed.message !== undefined ? { message: parsed.message.slice(0, 1000) } : {},
    ...parsed.stack !== undefined ? { stack: parsed.stack.slice(0, 1800) } : {},
    ...parsed.occupants !== undefined ? {
      occupants: parsed.occupants.slice(0, 16).map(item => ({
        ...item.registrant !== undefined ? { registrant: item.registrant.slice(0, 120) } : {},
        ...item.priority !== undefined ? { priority: item.priority } : {},
        ...item.active !== undefined ? { active: item.active } : {},
      })),
    } : {},
    ...parsed.userAgent !== undefined ? { userAgent: parsed.userAgent.slice(0, 300) } : {},
  }
  console.warn('[dsh-superagent:client-diag]', JSON.stringify(record))
  res.writeHead(204, { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
  res.end()
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const table = routes(runtime)
  const aborters = new LifetimeAborters()
  const disposers = [
    // Loopback-only (checked above): `/orchestrator/mcp` uses its own Bearer token fence, and `/orchestrator/api/*`
    // enforces `sameOrigin` / `pageOrigin` (so local CLI / MCP clients without a DSH browser cookie remain reachable).
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', auth: 'anonymous', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      // An external ACP superagent Session calls its own authenticated MCP endpoint, which is not a panel request: route it
      // before the same-origin check so `x-orchestrator-request` is never required of it. It waits for startup the same way
      // an API route does — a failed startup still serves the endpoint, which then refuses on its own fence.
      if (url.pathname === '/orchestrator/mcp' && runtime.acpMcp) {
        await runtime.ready.catch(() => {})
        await runtime.acpMcp(req, res)
        return
      }
      const port = ctx.webServer.port
      if (port === undefined) { json(res, 503, { error: 'Web server port is not bound yet' }); return }
      // The Server-Sent Events relay is a browser `EventSource` request: fenced on the page origin alone, and streamed
      // before the JSON API handler so it never waits for `readBody`.
      if (url.pathname === '/orchestrator/api/a2a/events') {
        await runtime.ready.catch(() => {})
        await a2aEvents(runtime, req, res, url, port, aborters)
        return
      }
      const roomEvent = /^\/orchestrator\/api\/rooms\/([^/]+)\/events$/.exec(url.pathname)
      if (roomEvent) {
        await runtime.ready.catch(() => {})
        let roomId: string
        try { roomId = decoded(roomEvent[1]!) }
        catch (error) { json(res, ...failure(error)); return }
        await roomEvents(runtime, req, res, roomId, url, port, aborters)
        return
      }
      if (url.pathname.startsWith('/orchestrator/api/avatars/')) {
        if ((req.method ?? 'GET') !== 'GET') { json(res, 405, { error: 'Avatar assets require GET' }); return }
        if (!samePageOrigin(req, port)) { json(res, 403, { error: 'Same-origin request required' }); return }
        const avatarAsset = /^\/orchestrator\/api\/avatars\/([^/]+)\/([^/]+)$/.exec(url.pathname)
        if (!avatarAsset) { res.writeHead(404); res.end(); return }
        let size: string, filename: string
        try { size = decoded(avatarAsset[1]!); filename = decoded(avatarAsset[2]!) }
        catch (error) { json(res, ...failure(error)); return }
        if (!isValidAvatarSize(size)) { res.writeHead(404); res.end(); return }
        const entry = avatarEntryByFilename(filename)
        if (!entry) { res.writeHead(404); res.end(); return }
        const filePath = packagePath('assets', 'roster-avatars-20', size, entry.filename)
        try {
          const data = await readFile(filePath)
          res.writeHead(200, {
            'content-type': 'image/png',
            'cache-control': 'public, max-age=31536000, immutable',
            'content-length': String(data.length),
            'x-content-type-options': 'nosniff',
          })
          res.end(data)
        } catch {
          res.writeHead(404); res.end()
        }
        return
      }
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      if (url.pathname === '/orchestrator/api/client-diagnostics') {
        if ((req.method ?? 'GET') !== 'POST') { json(res, 405, { error: 'Client diagnostics must be a POST' }); return }
        try { await clientDiagnostics(req, res) }
        catch (error) { json(res, ...failure(error)) }
        return
      }
      try {
        await runtime.ready
        const method = req.method ?? 'GET'
        const route = match(table, method, url.pathname.slice('/orchestrator/api/'.length).split('/'))
        if (!route) throw new RouteError(404, 'Unknown operation')
        const query = Object.fromEntries(url.searchParams)
        const result = await route.run({ params: route.params as never, query, body: maxBytes => readBody(req, maxBytes) })
        if (method === 'GET') jsonGet(req, res, result)
        else json(res, 200, result)
      } catch (error) { json(res, ...failure(error)) }
    } })]
  return () => { for (const dispose of disposers) dispose() }
}
