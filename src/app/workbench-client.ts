/**
 * Direct HTTP client for 1ACP's `:36814` Workbench surface: the tasks, approvals, answer relay, rooms, workspace
 * activity, residency decisions, `session_bind` and the Server-Sent Events streams.
 *
 * dsh-superagent no longer mirrors A2A progress in its own executor: the panel and the group chat read the Workbench
 * directly through `:3082` (see `src/app/http.ts`), which keeps `:3082` usable even when `:36814` is momentarily down and
 * removes the 5-second polling proxy that used to duplicate every fact.
 *
 * Secrets. The Workbench bearer token and the `X-Workbench-Page-Relay` secret are read from the gateway config file
 * (`~/.config/1agents/a2a-gateway.json`, mode `0600`) or from the environment. They are attached to authenticated Workbench
 * reads and to the server-to-server person relays (answers and room posts). The 1ACP SuperAgent token is read from
 * `ONEAGENTS_SUPERAGENT_TOKEN` and is attached only to `session_capability_declare`. None is ever logged or projected into
 * any view or the browser.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { ProcessQuestionItem, ProcessQuestionOption, ProcessRequestKind, SessionCapabilityRoleKind } from '../core/model.ts'

/** The loopback Workbench origin 1ACP serves when nothing configures another one. */
export const WORKBENCH_DEFAULT_URL = 'http://127.0.0.1:36814'
/**
 * How long one Workbench call may take before it is abandoned. A route runs inside a page request, so a gateway that accepts
 * the connection and then never answers must not hold that request (and the panel) open indefinitely. A REST call is only
 * answered once its body has been read, so its ceiling spans the whole exchange, body included. For the event stream it
 * bounds only the opening handshake: once the headers arrive the stream lives as long as its owner.
 */
export const WORKBENCH_CALL_TIMEOUT_MS = 10_000
/** The file 1ACP writes its gateway credentials to; `0600`, so only this account can read it. */
export const WORKBENCH_CONFIG_FILE = join('.config', '1agents', 'a2a-gateway.json')
/** The task filters the Workbench list accepts. */
export const WORKBENCH_TASK_FILTERS = ['all', 'pending', 'working', 'failed'] as const
export type WorkbenchTaskFilter = typeof WORKBENCH_TASK_FILTERS[number]
/** The process-request kinds a person answers. */
export type WorkbenchRequestKind = ProcessRequestKind
/** Every outcome the Workbench answers route accepts, with the protocol's double-l spelling of a cancel. */
export type WorkbenchAnswerOutcome = 'accepted' | 'approved' | 'rejected' | 'abandoned' | 'cancelled'
/** What a caller may send; `canceled` is normalized to `cancelled` before it leaves this client. */
export type WorkbenchAnswerOutcomeInput = WorkbenchAnswerOutcome | 'canceled'

/** One artifact a job reported, either a durable URL or a path inside the worker's workspace. */
export interface WorkbenchArtifactLink {
  path?: string
  url?: string
  label?: string
  kind?: string
}
/** One atomic-task rubric dimension a receipt carries. */
export interface WorkbenchRubricDimension {
  id?: string
  name?: string
  score?: number
  pass?: boolean
  note?: string
}
/** The rubric an atomic task enforces, with its dimensions and threshold. */
export interface WorkbenchRubric {
  enforcement?: string
  threshold?: number
  dimensions?: WorkbenchRubricDimension[]
}
/** One check of an atomic-task receipt. */
export interface WorkbenchAtomicTaskCheck {
  id: string
  ok: boolean
  detail?: string
}
/**
 * The compact Stage 1 receipt a job may report. `schemaVersion` must be exactly `1`: anything else is a vocabulary this
 * deployment cannot trust, so the field is dropped rather than half-read.
 */
export interface WorkbenchAtomicTaskReceipt {
  schemaVersion: 1
  atomicTaskId: string
  ok: boolean
  checks: WorkbenchAtomicTaskCheck[]
  rubric?: WorkbenchRubric
}
/** The gate verdict the Workbench computed for a receipt. */
export interface WorkbenchAtomicTaskGate {
  ok?: boolean
  reason?: string
  passed?: number
  total?: number
}
/** One suggested follow-up task. Surrendered only for a completed execution whose receipt passed. */
export interface WorkbenchSuggestedNextStep {
  taskId: string
  when?: string
  inputsHint?: string[]
}
/** One open process request as the task detail embeds it. */
export interface WorkbenchPendingRequest {
  requestId: string
  sourceJobId?: string
  jobId?: string
  attemptId?: string
  kind: WorkbenchRequestKind
  escalation?: string
  toolTitle?: string
  toolDetail?: string
  question?: string
  questions?: ProcessQuestionItem[]
  options?: ProcessQuestionOption[]
  createdAt?: string
  deadlineAt?: string
  canAnswer?: boolean
}

/** A task as `GET /workbench/tasks` summarizes it. */
export interface WorkbenchTaskSummary {
  jobId: string
  originSessionId?: string
  backendSessionId?: string
  backendTaskId?: string
  targetId?: string
  roleId?: string
  title?: string
  executionStatus?: string
  reviewStatus?: string
  lifecycleMode?: string
  updatedAt?: string
  createdAt?: string
  resultSummary?: string
  atomicTaskId?: string
  atomicTaskOk?: boolean
  pendingProcessRequestCount?: number
  pendingApprovalId?: string
  canAnswer?: boolean
  /** Populated by `:3082` when a failed/blocked task was manually dismissed by the user. */
  dismissed?: boolean
}

/**
 * A task as `GET /workbench/tasks/:jobId` reports it. `suggestedNextSteps` is sanitized by this client: it survives only
 * when the execution is `completed` and its atomic-task receipt passed, so no consumer can offer a step the gate forbade.
 */
export interface WorkbenchTaskDetail extends WorkbenchTaskSummary {
  resultArtifacts?: WorkbenchArtifactLink[]
  artifactLinks?: WorkbenchArtifactLink[]
  validation?: Record<string, unknown>
  atomicTaskReceipt?: WorkbenchAtomicTaskReceipt
  atomicTaskGate?: WorkbenchAtomicTaskGate
  suggestedNextSteps?: WorkbenchSuggestedNextStep[]
  pendingProcessRequest?: WorkbenchPendingRequest
}

/**
 * One open process request as `GET /workbench/approvals` reports it. `toolTitle`/`toolDetail` are what a permission asks
 * about; `title`, `originSessionId` and `planContent` come from the wrapper row and the projected request, so a card can
 * say what the work is and where it came from.
 */
export interface WorkbenchApprovalItem {
  requestId: string
  sourceJobId?: string
  jobId?: string
  attemptId?: string
  kind: WorkbenchRequestKind
  status?: string
  title?: string
  originSessionId?: string
  escalation?: string
  toolTitle?: string
  toolDetail?: string
  question?: string
  questions?: ProcessQuestionItem[]
  options?: ProcessQuestionOption[]
  planContent?: string
  createdAt?: string
  deadlineAt?: string
  canAnswer?: boolean
}

/** One page of tasks. */
export interface WorkbenchTaskPage { tasks: WorkbenchTaskSummary[]; total: number }
/** One page of approvals. */
export interface WorkbenchApprovalPage { items: WorkbenchApprovalItem[]; total: number }

/** A person's answer, as the Workbench answers route accepts it. */
export interface WorkbenchAnswerRequest {
  /** The job that actually raised the request (a child job under a multi-hop delegation). */
  sourceJobId: string
  requestId: string
  outcome: WorkbenchAnswerOutcomeInput
  answers?: Record<string, string>
  note?: string
  expectedAttemptId?: string
  clientRequestId?: string
}
/** The idempotent result of an answer: `already_decided` is a success, not an error. */
export interface WorkbenchAnswerResult { ok: true; requestId: string; alreadyDecided: boolean }

/** What `session_bind` is called with once a resident Session is ready. */
export interface WorkbenchSessionBindRequest { originSessionId: string; host: string; sessionId: string }

/** Read-only binding status returned by the 1ACP `session_binding_get` RPC. */
export interface WorkbenchSessionBindingStatus {
  originSessionId: string
  bound: boolean
  binding?: Record<string, unknown>
  blocked?: boolean
}

/** The PM stamp declared for one Session binding. All three core capability fields are required by 1ACP; the role
 * identity fields are the optional acp-pm/v1 one-time additive backfill. */
export interface WorkbenchSessionCapabilityDeclareRequest {
  originSessionId: string
  host: string
  sessionId: string
  capabilities: { pm: boolean; resident: boolean; homeCwd: string; roleKind?: SessionCapabilityRoleKind; roleId?: string }
}

/** One PM Scope record returned by the private `pm_scope_*` RPCs (1ACP acp-pm/v1). */
export interface WorkbenchPmScopeRecord {
  scopeRoot: string
  parentScopeRoot: string | null
  label: string
  roleId: string | null
  status: 'active' | 'archived'
  linkedChildScopes: string[]
  archiveReason?: string | null
  lastIndexedAt?: string | null
  createdAt?: string
  updatedAt?: string
  archivedAt?: string | null
  depth?: number
  [key: string]: unknown
}
/** `pm_scope_register` parameters — every field except `scopeRoot` is optional. */
export interface WorkbenchPmScopeRegisterRequest {
  scopeRoot: string
  parentScopeRoot?: string
  label?: string
  roleId?: string
  originSessionId?: string
  linkedChildScopes?: string[]
}
/** `pm_scope_update` parameters — nullable fields clear the stored value. */
export interface WorkbenchPmScopeUpdateRequest {
  scopeRoot: string
  parentScopeRoot?: string | null
  label?: string
  roleId?: string | null
  originSessionId?: string
  linkedChildScopes?: string[]
}
/** `pm_scope_archive` parameters. */
export interface WorkbenchPmScopeArchiveRequest { scopeRoot: string; reason?: string; originSessionId?: string }
/** `pm_scope_list` parameters. */
export interface WorkbenchPmScopeListRequest { rootScope?: string; includeArchived?: boolean; originSessionId?: string }

/** Parameters for the 1ACP `session_rotate` RPC that transfers in-flight work from an old shell to a newly bound shell. */
export interface WorkbenchSessionRotateRequest {
  fromOriginSessionId: string
  toOriginSessionId: string
  host: string
  clientRequestId: string
  reason?: string
}

/** Counts and ids of in-flight 1ACP resources migrated during `session_rotate`. */
export interface WorkbenchSessionRotateMigrated {
  jobs?: string[]
  todos?: number
  processRequests?: number
  executionNotices?: number
  remoteNotices?: number
  subscriptions?: number
  reviewerBindings?: number
  cases?: number
  heartbeatMigrated?: boolean
}

/** Structured outcome returned by 1ACP `session_rotate` (aligned with `1acp/docs/design/pm-session-rotation-and-acp-launch-contract.md`). */
export interface WorkbenchSessionRotateResult {
  ok: true
  rotationId?: string
  fromOriginSessionId: string
  toOriginSessionId: string
  host: string
  clientRequestId: string
  rotatedAt?: string
  reason?: string
  idempotent?: boolean
  migrated?: WorkbenchSessionRotateMigrated
  successionDepth?: number
  [key: string]: unknown
}

/** The identity of a Session that belongs to a room. */
export interface RoomMemberRef { sessionId: string; host: string }
/**
 * One gateway room index row, read from the gateway's local `rooms.json` because the Workbench HTTP surface has no
 * room-list route. Membership is the only authorization fact this client trusts; the UI never reads this file itself.
 */
export interface WorkbenchRoomIndexEntry {
  roomId: string
  title?: string
  createdBySessionId?: string
  members: RoomMemberRef[]
}
/** One room member as the gateway reports it. Presence is descriptive only; the gateway does not track it yet. */
export interface RoomMember extends RoomMemberRef {
  joinedAt?: string
  lastPostedAt?: string
  presence?: string
}
/** Who authored a room message. The private RPC always writes `agent`; the page relay always writes `person`. */
export type RoomAuthorKind = 'agent' | 'person'
/** The delivery state of a message's @-mentions. */
export type RoomWakeState = 'none' | 'scheduled' | 'delivered' | 'suppressed'
/** One durable room message. */
export interface RoomMessage {
  seq: number
  messageId: string
  fromSessionId: string
  fromHost: string
  text: string
  mentions: string[]
  createdAt: string
  authorKind: RoomAuthorKind
  wake: RoomWakeState
  recipients?: string[]
  /** Flat one-level topic: omitted messages form their own topic whose id is the message id. */
  topicId?: string
  topicTitle?: string
}
/** The room metadata returned by `room_create`, `room_members`, and the room SSE snapshot. */
export interface RoomView {
  roomId: string
  title?: string
  createdAt?: string
  createdBySessionId?: string
  createdByHost?: string
  clientRequestId?: string
  maxAutoHops?: number
  autoHops?: number
  memberCount?: number
  members: RoomMember[]
}
/** The authenticated Workbench snapshot: room metadata plus the recent message window. */
export interface RoomSnapshot extends RoomView { messages: RoomMessage[] }
/** One page of durable room history. `before` is an exclusive message sequence cursor. */
export interface RoomHistoryPage {
  roomId: string
  messages: RoomMessage[]
  autoHops?: number
  maxAutoHops?: number
}
/** The result of posting as an agent or as a person. A replay keeps the original message identity. */
export interface RoomPostResult extends RoomMessage {
  roomId: string
  recipients?: string[]
  replayed: boolean
}
/** The event names carried by a room's SSE stream. */
export type RoomEventName = 'snapshot' | 'room_members' | 'room_message' | 'room_wake'
  | 'process_request' | 'process_request_resolved' | 'resync_required'
/** One parsed room SSE frame. `eventId` is the SSE id; `data` is the decoded JSON payload. */
export interface RoomEvent {
  eventId: number
  roomId: string
  name: RoomEventName
  data: Record<string, unknown>
}
/** Parameters for the private `room_create` RPC. The creator is added automatically. */
export interface RoomCreateRequest extends RoomMemberRef {
  title?: string
  members?: RoomMemberRef[]
  maxAutoHops?: 6 | 7 | 8
  clientRequestId?: string
}
/** Parameters for the private `room_members` RPC. */
export interface RoomMembersRequest extends RoomMemberRef {
  roomId: string
  action: 'list' | 'add' | 'remove'
  memberSessionId?: string
  memberHost?: string
}
/** Parameters for the private `room_post` RPC. The gateway forces `authorKind: agent`. */
export interface RoomPostRequest extends RoomMemberRef {
  roomId: string
  text: string
  messageId?: string
  /** Continue an existing topic; omitted starts a new topic whose id is the posted message id. */
  topicId?: string
  /** Name a new topic (only meaningful when `topicId` is omitted). */
  topicTitle?: string
}
/** Parameters for the private `room_history` RPC. */
export interface RoomHistoryRequest extends RoomMemberRef {
  roomId: string
  limit?: number
  before?: number
}
/** Body for `POST /workbench/rooms/:roomId/posts`. The gateway forces `authorKind: person`. */
export interface RoomPersonPostRequest extends RoomPostRequest {}
/** Query and reconnect options for a room SSE stream. */
export interface RoomEventStreamRequest {
  roomId: string
  afterEventId?: number
  lastEventId?: string
}

/** How long 1ACP keeps a resident workspace active without a newer dispatch. Matches the gateway default of 30 days. */
export const WORKSPACE_ARCHIVE_AFTER_MS = 30 * 24 * 60 * 60 * 1000
/** The longest `ignore` silence the Workbench accepts. */
export const WORKSPACE_SILENCE_MAX_MS = 366 * 24 * 60 * 60 * 1000
/** The three residency choices a person can record for one workspace decision. */
export const WORKSPACE_DECISION_CHOICES = ['promote', 'stage1-template', 'ignore'] as const
export type WorkspaceDecisionChoice = typeof WORKSPACE_DECISION_CHOICES[number]

/** One workspace `GET /workbench/activity` reports, already canonical on the gateway. */
export interface WorkspaceActivityItem {
  key: string
  deviceId: string
  cwd: string
  lastActivatedAt: string | null
  archived: boolean
}
/** The activity projection for the resident workspaces this plugin asked about. */
export interface WorkspaceActivityView {
  deviceId: string
  archiveAfterMs: number
  items: WorkspaceActivityItem[]
}
/** Who recorded a residency decision. The Workbench only accepts a person, from the page or this relay. */
export interface WorkspaceDecidedBy { kind: 'person'; id: string; via: 'page' | 'relay' }
/** One persistent residency decision. The same choice is idempotent; a different choice is a 409. */
export interface WorkspaceDecision {
  decisionId: string
  deviceId: string
  cwd: string
  key: string
  status: 'pending' | 'decided'
  choice?: WorkspaceDecisionChoice
  silenceUntil?: string
  note?: string
  createdAt: string
  decidedAt?: string
  decidedBy?: WorkspaceDecidedBy
  triggerJobIds: string[]
}
/** `GET /workbench/activity/decisions`. */
export interface WorkspaceDecisionsView { decisions: WorkspaceDecision[] }
/** Body of `POST /workbench/activity/decisions/:id`. `silenceMs` is required for `ignore` and forbidden otherwise. */
export interface WorkspaceDecisionRequest {
  choice: WorkspaceDecisionChoice
  silenceMs?: number
  note?: string
}

/** The gateway answered with an HTTP status, or refused the request. `status` is `0` when it never answered. */
export class WorkbenchHttpError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
    this.name = 'WorkbenchHttpError'
  }
}
/** The Workbench could not be reached at all (connection refused, DNS, timeout). Routes turn this into an empty payload. */
export class WorkbenchUnavailableError extends Error {
  constructor(readonly cause: unknown) {
    super(`The A2A Workbench is unreachable: ${cause instanceof Error ? cause.message : String(cause)}`)
    this.name = 'WorkbenchUnavailableError'
  }
}

/** One call's transport options: the fetch implementation and the signal that aborts it. */
export interface WorkbenchCallOptions { signal?: AbortSignal }

/** Everything the client reads from the environment and the gateway config file. */
export interface WorkbenchClientOptions {
  /** `DSH_A2A_GATEWAY_URL`, else `http://127.0.0.1:36814`. */
  baseUrl?: string
  /** Injected transport, for tests. Defaults to `globalThis.fetch`. */
  fetch?: typeof fetch
  /** `DSH_A2A_GATEWAY_CONFIG_FILE`, else `~/.config/1agents/a2a-gateway.json`. */
  configFile?: string
  /** Gateway state directory, usually read from the config file; only used to locate `rooms.json`. */
  stateDirectory?: string
  /** Direct path to the gateway's `rooms.json`, overriding `stateDirectory` and the environment. */
  roomsFile?: string
  /** Environment overrides, for tests. Defaults to `process.env`. */
  env?: Record<string, string | undefined>
  /** Read the config file at all. Tests that never touch secrets turn this off. */
  readConfig?: boolean
  /** The Workbench bearer token, overriding the environment and the config file. */
  token?: string
  /** The `X-Workbench-Page-Relay` secret, overriding the environment and the config file. */
  pageRelaySecret?: string
  /** The 1ACP SuperAgent token, overriding `ONEAGENTS_SUPERAGENT_TOKEN`. */
  superAgentToken?: string
  /** Per-call ceiling in milliseconds: the whole of a REST exchange (body included), and only the handshake of the stream. */
  timeoutMs?: number
}

interface Credentials { token?: string; pageRelaySecret?: string }
interface WorkbenchConfig extends Credentials { stateDirectory?: string }

/** A trimmed non-empty string, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function pick(row: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const found = text(row?.[key])
    if (found) return found
  }
  return undefined
}
/**
 * Read the gateway config file, best effort: a missing, unreadable or malformed file leaves every field unset and never
 * fails a call. Only a regular file is read, and only strings are accepted. `stateDirectory` is read from the top level
 * (the gateway's own shape) and from `workbench` for deployments that nested all gateway settings.
 */
export function readWorkbenchConfig(file: string): WorkbenchConfig {
  try {
    if (!statSync(file).isFile()) return {}
    const parsed = record(JSON.parse(readFileSync(file, 'utf8')) as unknown)
    const workbench = record(parsed?.workbench)
    return {
      ...text(workbench?.token) ? { token: text(workbench?.token) } : {},
      ...text(workbench?.pageRelaySecret) ? { pageRelaySecret: text(workbench?.pageRelaySecret) } : {},
      ...text(parsed?.stateDirectory) ? { stateDirectory: text(parsed?.stateDirectory) } : {},
      ...text(workbench?.stateDirectory) ? { stateDirectory: text(workbench?.stateDirectory) } : {},
    }
  } catch { return {} }
}
/** The credentials-only projection kept for callers that predate the local room index. */
export function readWorkbenchCredentials(file: string): Credentials {
  const { token, pageRelaySecret } = readWorkbenchConfig(file)
  return { ...token ? { token } : {}, ...pageRelaySecret ? { pageRelaySecret } : {} }
}

const ROOM_INDEX_LIMITS = { rooms: 200, members: 16, roomId: 240, title: 120, sessionId: 400, host: 400 } as const
/** Resolve a configured state directory against the config file, accepting `~/` and ordinary relative paths. */
function resolveStateDirectory(value: string, configFile: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('~/') && homedir()) return join(homedir(), trimmed.slice(2))
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(dirname(configFile), trimmed)
}
/**
 * Strictly bounded parse of `rooms.json` (`{ version: 1, rooms: [...] }`). Anything else is treated as an empty index:
 * a corrupt or hostile local file must never break the panel. Rows with no usable room id are dropped; a member must
 * carry both a string host and a string Session id to count as a local viewer.
 */
export function parseRoomIndex(value: unknown): WorkbenchRoomIndexEntry[] {
  const row = record(value)
  if (!row || row.version !== 1 || !Array.isArray(row.rooms)) return []
  const seenRooms = new Set<string>()
  return row.rooms.slice(0, ROOM_INDEX_LIMITS.rooms).flatMap((item): WorkbenchRoomIndexEntry[] => {
    const room = record(item)
    const rawRoomId = pick(room, 'roomId', 'room_id')
    if (!room || !rawRoomId) return []
    const roomId = clip(rawRoomId, ROOM_INDEX_LIMITS.roomId)
    if (seenRooms.has(roomId)) return []
    seenRooms.add(roomId)
    const title = pick(room, 'title')
    const createdBySessionId = pick(room, 'createdBySessionId', 'created_by_session_id')
    const seenMembers = new Set<string>()
    const members = (Array.isArray(room.members) ? room.members : []).slice(0, ROOM_INDEX_LIMITS.members)
      .flatMap((item): RoomMemberRef[] => {
        const member = record(item)
        const rawSessionId = pick(member, 'sessionId', 'session_id')
        const rawHost = pick(member, 'host')
        if (!member || !rawSessionId || !rawHost) return []
        const sessionId = clip(rawSessionId, ROOM_INDEX_LIMITS.sessionId)
        const host = clip(rawHost, ROOM_INDEX_LIMITS.host)
        const key = `${host}\0${sessionId}`
        if (seenMembers.has(key)) return []
        seenMembers.add(key)
        return [{ sessionId, host }]
      })
    return [{ roomId, ...title ? { title: clip(title, ROOM_INDEX_LIMITS.title) } : {},
      ...createdBySessionId ? { createdBySessionId: clip(createdBySessionId, ROOM_INDEX_LIMITS.sessionId) } : {},
      members }]
  })
}

/** A JSON body, or `{}` for an empty or unreadable one. */
async function jsonBody(response: Response): Promise<unknown> {
  try { return await response.json() as unknown } catch { return {} }
}

/** The error message a refused body names, if any. JSON-RPC puts it under `error.message`. */
function errorOf(body: unknown): string | undefined {
  const row = record(body)
  const nested = record(row?.error)
  return text(row?.error) ?? text(nested?.message) ?? text(row?.message) ?? text(nested?.code)
}
/**
 * Whether `next` only performs the one-time additive `roleKind`/`roleId` backfill of an otherwise identical declaration.
 * The core triple, origin and transport identity must not change; once a role field is set it cannot change or clear.
 */
function capabilityBackfillAllowed(previous: string, next: string): boolean {
  try {
    const left = JSON.parse(previous) as { originSessionId?: unknown; host?: unknown; sessionId?: unknown; capabilities?: Record<string, unknown> }
    const right = JSON.parse(next) as typeof left
    if (left.originSessionId !== right.originSessionId || left.host !== right.host || left.sessionId !== right.sessionId) return false
    const before = left.capabilities, after = right.capabilities
    if (!before || !after) return false
    if (before.pm !== after.pm || before.resident !== after.resident || before.homeCwd !== after.homeCwd) return false
    for (const field of ['roleKind', 'roleId'] as const) {
      if (before[field] !== undefined && before[field] !== after[field]) return false
    }
    return Object.keys(after).every(key => before[key] !== undefined || key === 'roleKind' || key === 'roleId')
  } catch { return false }
}
/** The echo must carry exactly the fields the client sent, field by field, with identical values (no extras, no gaps). */
function sameCapabilityFields(echoed: Record<string, unknown>, sent: Record<string, unknown>): boolean {
  const keys = Object.keys(sent)
  return Object.keys(echoed).length === keys.length && keys.every(key => echoed[key] === sent[key])
}
/** A `pm_scope_*` ScopeRecord, or undefined when any protocol-required field is missing or malformed. */
function pmScopeRecordOf(raw: unknown): WorkbenchPmScopeRecord | undefined {
  const row = record(raw)
  if (!row) return undefined
  const { scopeRoot, parentScopeRoot, label, roleId, status, linkedChildScopes } = row
  if (typeof scopeRoot !== 'string' || !scopeRoot.trim()) return undefined
  if (!(parentScopeRoot === null || (typeof parentScopeRoot === 'string' && parentScopeRoot.trim()))) return undefined
  if (typeof label !== 'string' || !label.trim()) return undefined
  if (!(roleId === null || (typeof roleId === 'string' && roleId.trim()))) return undefined
  if (status !== 'active' && status !== 'archived') return undefined
  if (!Array.isArray(linkedChildScopes)
    || !linkedChildScopes.every(item => typeof item === 'string' && item.trim() !== '')) return undefined
  return row as unknown as WorkbenchPmScopeRecord
}
/** A `pm_scope_list` answer: a bare array or `{ items: [] }`. */
function pmScopeListOf(raw: unknown): WorkbenchPmScopeRecord[] | undefined {
  const list = Array.isArray(raw) ? raw : Array.isArray(record(raw)?.items) ? record(raw)!.items as unknown[] : undefined
  if (!list) return undefined
  const result: WorkbenchPmScopeRecord[] = []
  for (const item of list) {
    const scope = pmScopeRecordOf(item)
    if (!scope) return undefined
    result.push(scope)
  }
  return result
}
/**
 * Whether a body names the idempotent `already_decided` outcome. The live Workbench reports it as a `status`, `code`, or
 * inside an `error`/`message`/`reason` string, on HTTP 200 or 409; all of them mean the request is already settled.
 */
export function alreadyDecided(status: number, body: unknown): boolean {
  if (status !== 200 && status !== 409) return false
  const row = record(body)
  if (!row) return false
  return [row.status, row.code, row.error, row.message, row.reason]
    .some(value => typeof value === 'string' && value.includes('already_decided'))
}

const QUESTION_LIMIT = { questions: 16, options: 16, text: 2000, label: 300, id: 200 } as const
function clip(value: string, max: number): string {
  const chars = Array.from(value)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : value
}
function options(value: unknown): ProcessQuestionOption[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): ProcessQuestionOption[] => {
    const row = record(item)
    const label = pick(row, 'label', 'text', 'title', 'value')
    if (!label) return []
    const description = pick(row, 'description', 'detail', 'hint')
    return [{ label: clip(label, QUESTION_LIMIT.label), ...description ? { description: clip(description, QUESTION_LIMIT.text) } : {} }]
  }).slice(0, QUESTION_LIMIT.options)
}
/** The structured questions of a request, each guaranteed an id and question text. */
export function parseQuestions(value: unknown): ProcessQuestionItem[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item, index): ProcessQuestionItem[] => {
    const row = record(item)
    const question = pick(row, 'question', 'text', 'prompt', 'title')
    if (!row || !question) return []
    const id = pick(row, 'id', 'questionId', 'question_id') ?? `q${index + 1}`
    const header = pick(row, 'header', 'label')
    const parsed = options(row.options)
    const multiSelect = row.multiSelect === true || row.multi_select === true || row.multiple === true || row.allowMultiple === true
    return [{ id: clip(id, QUESTION_LIMIT.id), question: clip(question, QUESTION_LIMIT.text),
      ...header ? { header: clip(header, QUESTION_LIMIT.label) } : {},
      ...parsed.length ? { options: parsed } : {}, ...multiSelect ? { multiSelect: true } : {} }]
  }).slice(0, QUESTION_LIMIT.questions)
}
/** A named kind, or `question` when a row carries human-facing text and no kind at all. */
function kindOf(row: Record<string, unknown>, fallbackText: string | undefined, fallbackQuestions: ProcessQuestionItem[]): WorkbenchRequestKind {
  const named = pick(row, 'kind', 'request_kind', 'requestKind', 'type')
  if (named === 'question' || named === 'permission' || named === 'plan') return named
  return fallbackQuestions.length || fallbackText ? 'question' : 'permission'
}

const ARTIFACT_LIMIT = 20
const STEPS_LIMIT = 3
const URI_SCHEME = /^[a-z][a-z0-9+.-]+:/i
/** An `http(s)` URL, the only scheme an artifact link may carry out of the Workbench. */
function httpUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? value : undefined
  } catch { return undefined }
}
/** A bounded artifact link list: a bare string is a path or an `http(s)` URL, and any other scheme is dropped whole. */
export function parseArtifacts(value: unknown): WorkbenchArtifactLink[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): WorkbenchArtifactLink[] => {
    if (typeof item === 'string') {
      const bare = item.trim()
      if (!bare) return []
      const url = httpUrl(bare)
      if (url) return [{ url }]
      return URI_SCHEME.test(bare) ? [] : [{ path: bare }]
    }
    const row = record(item)
    if (!row) return []
    const rawUrl = pick(row, 'url')
    const url = rawUrl ? httpUrl(rawUrl) : undefined
    const rawPath = pick(row, 'path', 'file')
    // A `path` is a workspace-relative file, never a URL: a scheme in it is a payload, so the entry is dropped whole.
    const path = rawPath && !URI_SCHEME.test(rawPath) ? rawPath : undefined
    if (!url && !path) return []
    const label = pick(row, 'label', 'title'), kind = pick(row, 'kind')
    return [{ ...label ? { label } : {}, ...path ? { path } : {}, ...url ? { url } : {}, ...kind ? { kind } : {} }]
  }).slice(0, ARTIFACT_LIMIT)
}
/**
 * The deliverables of the newest revision bucket of a task's `artifacts` (`[{ revision, digest, artifacts: [...] }]`). The
 * Workbench appends one bucket per result revision, so the last one is the newest. Every entry still goes through
 * `parseArtifacts`, so an unsafe URI scheme on `.url`/`.path` is stripped here exactly as everywhere else.
 */
function artifactBuckets(value: unknown): WorkbenchArtifactLink[] {
  if (!Array.isArray(value)) return []
  const latest = record(value.flatMap(item => record(item) ?? []).at(-1))
  return parseArtifacts(Array.isArray(latest?.artifacts) ? latest.artifacts : [])
}
/** The receipt of a task, or nothing when it is not one this deployment can trust (`schemaVersion` exactly `1`). */
export function parseReceipt(value: unknown): WorkbenchAtomicTaskReceipt | undefined {
  const row = record(value)
  if (!row || row.schemaVersion !== 1 || typeof row.ok !== 'boolean') return undefined
  const atomicTaskId = pick(row, 'atomicTaskId', 'taskId')
  if (!atomicTaskId) return undefined
  const checks = (Array.isArray(row.checks) ? row.checks : []).flatMap((item): WorkbenchAtomicTaskCheck[] => {
    const check = record(item)
    const id = pick(check, 'id')
    if (!check || !id || typeof check.ok !== 'boolean') return []
    const detail = pick(check, 'detail')
    return [{ id, ok: check.ok, ...detail ? { detail } : {} }]
  })
  const rubric = record(row.rubric)
  const dimensions = (Array.isArray(rubric?.dimensions) ? rubric!.dimensions : []).flatMap((item): WorkbenchRubricDimension[] => {
    const dimension = record(item)
    if (!dimension) return []
    const id = pick(dimension, 'id'), name = pick(dimension, 'name'), note = pick(dimension, 'note')
    const score = dimension.score
    const pass = dimension.pass
    return [{
      ...id ? { id } : {}, ...name ? { name } : {},
      ...typeof score === 'number' && Number.isFinite(score) ? { score } : {},
      ...typeof pass === 'boolean' ? { pass } : {}, ...note ? { note } : {},
    }]
  })
  return { schemaVersion: 1, atomicTaskId, ok: row.ok, checks,
    ...rubric ? { ...pick(rubric, 'enforcement') ? { enforcement: pick(rubric, 'enforcement') } : {},
      ...typeof rubric.threshold === 'number' ? { threshold: rubric.threshold } : {},
      ...dimensions.length ? { dimensions } : {} } : {} }
}
/** Bounded suggested next steps, each with a task id. */
export function parseSuggestedNextSteps(value: unknown): WorkbenchSuggestedNextStep[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): WorkbenchSuggestedNextStep[] => {
    const row = record(item)
    const taskId = pick(row, 'taskId', 'task_id')
    if (!row || !taskId) return []
    const when = pick(row, 'when')
    const hints = (Array.isArray(row.inputsHint) ? row.inputsHint : []).flatMap((hint): string[] => text(hint) ? [text(hint)!] : [])
    return [{ taskId, ...when ? { when } : {}, ...hints.length ? { inputsHint: hints } : {} }]
  }).slice(0, STEPS_LIMIT)
}
/**
 * The consumer-side hard invariant: a suggested next step is surfaced only for a `completed` execution whose atomic-task
 * receipt passed. A run that is unfinished, failed, or gated keeps `suggestedNextSteps: []`, so no view can offer one.
 */
export function gateSuggestedNextSteps(steps: WorkbenchSuggestedNextStep[],
  executionStatus: string | undefined, receipt: WorkbenchAtomicTaskReceipt | undefined): WorkbenchSuggestedNextStep[] {
  return executionStatus === 'completed' && receipt?.ok === true ? steps.slice(0, STEPS_LIMIT) : []
}

/** One task summary, normalized: a missing `jobId` means the row cannot be shown at all. */
function taskSummary(raw: unknown): WorkbenchTaskSummary | undefined {
  const row = record(raw)
  const jobId = pick(row, 'jobId', 'job_id', 'id')
  if (!row || !jobId) return undefined
  const count = row.pendingProcessRequestCount ?? row.pending_process_request_count
  const current = currentAttemptOf(row)
  const backendRunRef = record(row.backendRunRef ?? row.backend_run_ref)
    ?? record(current.attempt?.backendRunRef ?? current.attempt?.backend_run_ref)
  const backendSessionId = pick(row, 'backendSessionId', 'backend_session_id', 'sessionId', 'session_id')
    ?? pick(backendRunRef, 'sessionId', 'session_id')
    ?? pick(current.attempt, 'backendSessionId', 'backend_session_id', 'sessionId', 'session_id')
    ?? pick(current.result, 'backendSessionId', 'backend_session_id', 'sessionId', 'session_id')
  const backendTaskId = pick(row, 'backendTaskId', 'backend_task_id')
    ?? pick(backendRunRef, 'taskId', 'task_id')
    ?? pick(current.attempt, 'backendTaskId', 'backend_task_id')
  return {
    jobId,
    ...pick(row, 'originSessionId', 'origin_session_id') ? { originSessionId: pick(row, 'originSessionId', 'origin_session_id') } : {},
    ...backendSessionId ? { backendSessionId } : {},
    ...backendTaskId ? { backendTaskId } : {},
    ...pick(row, 'targetId', 'target_id') ? { targetId: pick(row, 'targetId', 'target_id') } : {},
    ...pick(row, 'roleId', 'role_id') ? { roleId: pick(row, 'roleId', 'role_id') } : {},
    ...pick(row, 'title') ? { title: pick(row, 'title') } : {},
    ...pick(row, 'executionStatus', 'execution_status', 'status') ? { executionStatus: pick(row, 'executionStatus', 'execution_status', 'status') } : {},
    ...pick(row, 'reviewStatus', 'review_status') ? { reviewStatus: pick(row, 'reviewStatus', 'review_status') } : {},
    ...pick(row, 'lifecycleMode', 'lifecycle_mode') ? { lifecycleMode: pick(row, 'lifecycleMode', 'lifecycle_mode') } : {},
    ...pick(row, 'updatedAt', 'updated_at') ? { updatedAt: pick(row, 'updatedAt', 'updated_at') } : {},
    ...pick(row, 'createdAt', 'created_at') ? { createdAt: pick(row, 'createdAt', 'created_at') } : {},
    // The list projection has no `resultSummary` of its own: `progressSummary` is the summary it reports instead.
    ...pick(row, 'resultSummary', 'result_summary', 'summary', 'progressSummary', 'progress_summary')
      ? { resultSummary: pick(row, 'resultSummary', 'result_summary', 'summary', 'progressSummary', 'progress_summary') } : {},
    ...pick(row, 'atomicTaskId', 'atomic_task_id') ? { atomicTaskId: pick(row, 'atomicTaskId', 'atomic_task_id') } : {},
    ...typeof (row.atomicTaskOk ?? row.atomic_task_ok) === 'boolean' ? { atomicTaskOk: (row.atomicTaskOk ?? row.atomic_task_ok) as boolean } : {},
    ...typeof count === 'number' ? { pendingProcessRequestCount: count } : {},
    ...pick(row, 'pendingApprovalId', 'pending_approval_id') ? { pendingApprovalId: pick(row, 'pendingApprovalId', 'pending_approval_id') } : {},
    ...typeof row.canAnswer === 'boolean' ? { canAnswer: row.canAnswer } : {},
  }
}
/** One open process request, normalized, or nothing when it names no request id. */
function pendingRequest(raw: unknown): WorkbenchPendingRequest | undefined {
  const row = record(raw)
  const requestId = pick(row, 'requestId', 'request_id', 'id')
  if (!row || !requestId) return undefined
  const questions = parseQuestions(row.questions)
  const question = pick(row, 'question')
  const parsed = options(row.options)
  return {
    requestId,
    ...pick(row, 'sourceJobId', 'source_job_id') ? { sourceJobId: pick(row, 'sourceJobId', 'source_job_id') } : {},
    ...pick(row, 'jobId', 'job_id') ? { jobId: pick(row, 'jobId', 'job_id') } : {},
    ...pick(row, 'attemptId', 'attempt_id') ? { attemptId: pick(row, 'attemptId', 'attempt_id') } : {},
    kind: kindOf(row, question, questions),
    ...pick(row, 'escalation', 'escalated_to') ? { escalation: pick(row, 'escalation', 'escalated_to') } : {},
    ...pick(row, 'toolTitle', 'tool_title', 'toolName', 'tool_name') ? { toolTitle: pick(row, 'toolTitle', 'tool_title', 'toolName', 'tool_name') } : {},
    ...pick(row, 'toolDetail', 'tool_detail', 'toolInput', 'tool_input') ? { toolDetail: pick(row, 'toolDetail', 'tool_detail', 'toolInput', 'tool_input') } : {},
    ...question ? { question } : {},
    ...questions.length ? { questions } : {},
    ...parsed.length ? { options: parsed } : {},
    ...pick(row, 'createdAt', 'created_at') ? { createdAt: pick(row, 'createdAt', 'created_at') } : {},
    ...pick(row, 'deadlineAt', 'deadline_at') ? { deadlineAt: pick(row, 'deadlineAt', 'deadline_at') } : {},
    ...typeof row.canAnswer === 'boolean' ? { canAnswer: row.canAnswer } : {},
  }
}
/**
 * The attempt a task detail calls current (`currentAttemptId`), else its last reported attempt, and that attempt's
 * `result`. The live Workbench keeps a `resultSummary`, `artifactLinks` and sometimes a receipt on the attempt result, so
 * the detail reads them from here when it has no top-level equivalent.
 */
function currentAttemptOf(inner: Record<string, unknown>): { attempt?: Record<string, unknown>; result?: Record<string, unknown> } {
  const attempts: Record<string, unknown>[] = (Array.isArray(inner.attempts) ? inner.attempts : [])
    .flatMap((item: unknown): Record<string, unknown>[] => { const row = record(item); return row ? [row] : [] })
  const currentId = pick(inner, 'currentAttemptId', 'current_attempt_id')
  const attempt = (currentId ? attempts.find(item => pick(item, 'attemptId', 'attempt_id') === currentId) : undefined)
    ?? attempts.at(-1)
  if (!attempt) return {}
  const result = record(attempt.result)
  return { attempt, ...result ? { result } : {} }
}
/**
 * The open request a task detail projects as `processRequests` (`[{ requestId, jobId, status, kind, ... }]`): the newest
 * entry that is still `pending`. `sourceJobId` is the job that raised it, falling back to the detail's own job id.
 */
function pendingFromList(value: unknown, jobId: string): WorkbenchPendingRequest | undefined {
  if (!Array.isArray(value)) return undefined
  const open = value.flatMap(entry => {
    const row = record(entry)
    return row && pick(row, 'status', 'state') === 'pending' ? [row] : []
  }).at(-1)
  if (!open) return undefined
  return pendingRequest({ ...open, sourceJobId: pick(open, 'sourceJobId', 'source_job_id') ?? pick(open, 'jobId', 'job_id') ?? jobId })
}
/**
 * The approval kinds that are *not* process requests. `:36814` lists governance decisions (`proposal`, `review`,
 * `handoff`, `step_gate`) beside the requests a person answers, and a row like that has no `requestId` of its own: it is
 * dropped here so it can never render as a broken request card.
 */
const GOVERNANCE_APPROVAL_KINDS: readonly string[] = ['proposal', 'review', 'handoff', 'step_gate']
/**
 * One approval row, or nothing when it is not an open process request a card can answer.
 *
 * The live Workbench wraps a process request (`{ kind: 'process_request', id, jobId, originSessionId, title, summary,
 * canDecide, processRequest: { requestId, jobId, attemptId, kind, status, toolTitle, toolDetail, questions, ... } }`),
 * so the inner projection is what a card renders: the wrapper only contributes its ids, title and origin Session. A flat
 * process-request row (`{ requestId, kind: 'question' | 'permission' | 'plan', ... }`) is still accepted for older answers.
 */
function approvalItem(raw: unknown): WorkbenchApprovalItem | undefined {
  const row = record(raw)
  if (!row) return undefined
  const wrapped = record(row.processRequest) ?? record(row.process_request)
  if (wrapped || row.kind === 'process_request') {
    // A wrapper without its projection names nothing a person could answer.
    if (!wrapped) return undefined
    const status = pick(wrapped, 'status', 'state')
    // A settled (or otherwise not pending) request is history, not an open card.
    if (status !== undefined && status !== 'pending') return undefined
    const requestId = pick(wrapped, 'requestId', 'request_id') ?? pick(row, 'id', 'requestId', 'request_id')
    if (!requestId) return undefined
    const questions = parseQuestions(wrapped.questions)
    const question = pick(wrapped, 'prompt', 'question') ?? pick(row, 'summary')
    const parsed = options(wrapped.options)
    const sourceJobId = pick(wrapped, 'jobId', 'job_id') ?? pick(row, 'jobId', 'job_id')
    const jobId = pick(row, 'jobId', 'job_id') ?? pick(wrapped, 'jobId', 'job_id')
    const attemptId = pick(wrapped, 'attemptId', 'attempt_id')
    const escalation = pick(wrapped, 'escalation', 'escalated_to') ?? pick(row, 'escalation')
    const toolTitle = pick(wrapped, 'toolTitle', 'tool_title', 'toolName', 'tool_name')
    const toolDetail = pick(wrapped, 'toolDetail', 'tool_detail', 'toolInput', 'tool_input')
    const planContent = pick(wrapped, 'planContent', 'plan_content')
    const title = pick(row, 'title')
    const originSessionId = pick(row, 'originSessionId', 'origin_session_id')
    const createdAt = pick(wrapped, 'createdAt', 'created_at') ?? pick(row, 'createdAt', 'created_at')
    const deadlineAt = pick(wrapped, 'deadlineAt', 'deadline_at') ?? pick(row, 'deadlineAt', 'deadline_at')
    const canAnswer = typeof wrapped.canAnswer === 'boolean' ? wrapped.canAnswer
      : typeof row.canDecide === 'boolean' ? row.canDecide : undefined
    return {
      requestId,
      ...sourceJobId ? { sourceJobId } : {},
      ...jobId ? { jobId } : {},
      ...attemptId ? { attemptId } : {},
      kind: kindOf(wrapped, question, questions),
      ...status ? { status } : {},
      ...title ? { title } : {},
      ...originSessionId ? { originSessionId } : {},
      ...escalation ? { escalation } : {},
      ...toolTitle ? { toolTitle } : {},
      ...toolDetail ? { toolDetail } : {},
      ...question ? { question } : {},
      ...questions.length ? { questions } : {},
      ...parsed.length ? { options: parsed } : {},
      ...planContent ? { planContent } : {},
      ...createdAt ? { createdAt } : {},
      ...deadlineAt ? { deadlineAt } : {},
      ...canAnswer !== undefined ? { canAnswer } : {},
    }
  }
  if (GOVERNANCE_APPROVAL_KINDS.includes(pick(row, 'kind') ?? '')) return undefined
  const requestId = pick(row, 'requestId', 'request_id', 'id')
  if (!requestId) return undefined
  const questions = parseQuestions(row.questions)
  const question = pick(row, 'question')
  const parsed = options(row.options)
  return {
    requestId,
    ...pick(row, 'sourceJobId', 'source_job_id') ? { sourceJobId: pick(row, 'sourceJobId', 'source_job_id') } : {},
    ...pick(row, 'jobId', 'job_id') ? { jobId: pick(row, 'jobId', 'job_id') } : {},
    ...pick(row, 'attemptId', 'attempt_id') ? { attemptId: pick(row, 'attemptId', 'attempt_id') } : {},
    kind: kindOf(row, question, questions),
    ...pick(row, 'status', 'state') ? { status: pick(row, 'status', 'state') } : {},
    ...pick(row, 'title') ? { title: pick(row, 'title') } : {},
    ...pick(row, 'originSessionId', 'origin_session_id') ? { originSessionId: pick(row, 'originSessionId', 'origin_session_id') } : {},
    ...pick(row, 'escalation', 'escalated_to') ? { escalation: pick(row, 'escalation', 'escalated_to') } : {},
    ...pick(row, 'toolTitle', 'tool_title', 'toolName', 'tool_name') ? { toolTitle: pick(row, 'toolTitle', 'tool_title', 'toolName', 'tool_name') } : {},
    ...pick(row, 'toolDetail', 'tool_detail', 'toolInput', 'tool_input') ? { toolDetail: pick(row, 'toolDetail', 'tool_detail', 'toolInput', 'tool_input') } : {},
    ...question ? { question } : {},
    ...questions.length ? { questions } : {},
    ...parsed.length ? { options: parsed } : {},
    ...pick(row, 'planContent', 'plan_content') ? { planContent: pick(row, 'planContent', 'plan_content') } : {},
    ...pick(row, 'createdAt', 'created_at') ? { createdAt: pick(row, 'createdAt', 'created_at') } : {},
    ...pick(row, 'deadlineAt', 'deadline_at') ? { deadlineAt: pick(row, 'deadlineAt', 'deadline_at') } : {},
    ...typeof row.canAnswer === 'boolean' ? { canAnswer: row.canAnswer } : {},
  }
}
/** The rows a list response carries: the array itself, or `tasks`/`items`/`approvals` inside a body or its envelope. */
function rowsOf(body: unknown, ...keys: string[]): unknown[] {
  if (Array.isArray(body)) return body
  const row = record(body)
  if (!row) return []
  for (const key of keys) if (Array.isArray(row[key])) return row[key] as unknown[]
  for (const nested of [row.result, row.data]) {
    for (const key of keys) if (record(nested) && Array.isArray((nested as Record<string, unknown>)[key])) {
      return (nested as Record<string, unknown[]>)[key]!
    }
  }
  return []
}
/** The `total` a page reports, or the number of rows it carried. */
function totalOf(body: unknown, rows: readonly unknown[]): number {
  const row = record(body)
  const total = row?.total ?? record(row?.result)?.total ?? record(row?.data)?.total
  return typeof total === 'number' && Number.isFinite(total) ? total : rows.length
}
/** The pending count a summary-only response reports (it carries no rows of its own), on the body or in its envelope. */
function pendingTotal(body: unknown): number | undefined {
  const row = record(body)
  for (const source of [row, record(row?.result), record(row?.data)]) {
    const total = source?.totalPending ?? source?.total_pending
    if (typeof total === 'number' && Number.isFinite(total)) return total
  }
  return undefined
}

/** A room transport error with the gateway's stable `error` code and human-facing message kept separate. */
function roomHttpError(body: unknown, status: number, fallback: string): WorkbenchHttpError {
  const row = record(body)
  const nested = record(row?.error)
  const code = pick(row, 'error', 'code') ?? pick(nested, 'code')
  const message = pick(row, 'message') ?? pick(nested, 'message') ?? errorOf(body) ?? fallback
  return new WorkbenchHttpError(message, status, code)
}
/** A successful room response whose required identity or rows are missing cannot be consumed safely. */
function invalidRoomResponse(method: string): WorkbenchHttpError {
  return new WorkbenchHttpError(`The A2A Workbench returned an invalid ${method} response`, 200, 'invalid_room_response')
}
/** One normalized room member, or nothing when the row names no Session. */
function roomMember(raw: unknown): RoomMember | undefined {
  const row = record(raw)
  const sessionId = pick(row, 'sessionId', 'session_id')
  const host = pick(row, 'host')
  if (!row || !sessionId || !host) return undefined
  const joinedAt = pick(row, 'joinedAt', 'joined_at')
  const lastPostedAt = pick(row, 'lastPostedAt', 'last_posted_at')
  const presence = pick(row, 'presence')
  return { sessionId, host, ...joinedAt ? { joinedAt } : {}, ...lastPostedAt ? { lastPostedAt } : {},
    ...presence ? { presence } : {} }
}
/** One normalized durable message. Rows without an identity, author, or delivery state are dropped whole. */
function roomMessage(raw: unknown): RoomMessage | undefined {
  const row = record(raw)
  const messageId = pick(row, 'messageId', 'message_id')
  const fromSessionId = pick(row, 'fromSessionId', 'from_session_id')
  const fromHost = pick(row, 'fromHost', 'from_host')
  const createdAt = pick(row, 'createdAt', 'created_at')
  const authorKind = pick(row, 'authorKind', 'author_kind')
  const wake = pick(row, 'wake')
  const seq = row?.seq
  if (!row || !messageId || !fromSessionId || !fromHost || !createdAt || typeof row.text !== 'string'
    || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1
    || (authorKind !== 'agent' && authorKind !== 'person')
    || (wake !== 'none' && wake !== 'scheduled' && wake !== 'delivered' && wake !== 'suppressed')) return undefined
  const mentions = (Array.isArray(row.mentions) ? row.mentions : []).flatMap(value => text(value) ? [text(value)!] : [])
  const recipients = (Array.isArray(row.recipients) ? row.recipients : []).flatMap(value => text(value) ? [text(value)!] : [])
  const topicId = pick(row, 'topicId', 'topic_id')
  const topicTitle = pick(row, 'topicTitle', 'topic_title')
  return { seq, messageId, fromSessionId, fromHost, text: row.text, mentions, createdAt, authorKind, wake,
    ...recipients.length ? { recipients } : {},
    ...topicId ? { topicId } : {}, ...topicTitle ? { topicTitle } : {} }
}
/** Room metadata normalized from a create/member/snapshot response. */
function roomView(raw: unknown): RoomView | undefined {
  const row = record(raw)
  const roomId = pick(row, 'roomId', 'room_id')
  if (!row || !roomId) return undefined
  const members = (Array.isArray(row.members) ? row.members : []).flatMap(item => roomMember(item) ?? [])
  const maxAutoHops = row.maxAutoHops ?? row.max_auto_hops
  const autoHops = row.autoHops ?? row.auto_hops
  const memberCount = row.memberCount ?? row.member_count
  return {
    roomId,
    ...pick(row, 'title') ? { title: pick(row, 'title') } : {},
    ...pick(row, 'createdAt', 'created_at') ? { createdAt: pick(row, 'createdAt', 'created_at') } : {},
    ...pick(row, 'createdBySessionId', 'created_by_session_id') ? { createdBySessionId: pick(row, 'createdBySessionId', 'created_by_session_id') } : {},
    ...pick(row, 'createdByHost', 'created_by_host') ? { createdByHost: pick(row, 'createdByHost', 'created_by_host') } : {},
    ...pick(row, 'clientRequestId', 'client_request_id') ? { clientRequestId: pick(row, 'clientRequestId', 'client_request_id') } : {},
    ...typeof maxAutoHops === 'number' && Number.isFinite(maxAutoHops) ? { maxAutoHops } : {},
    ...typeof autoHops === 'number' && Number.isFinite(autoHops) ? { autoHops } : {},
    ...typeof memberCount === 'number' && Number.isFinite(memberCount) ? { memberCount } : {},
    members,
  }
}
/** A Workbench room snapshot, including its recent message window. */
function roomSnapshot(raw: unknown): RoomSnapshot | undefined {
  const row = record(raw)
  const view = roomView(row)
  if (!view || !row || !Array.isArray(row.messages)) return undefined
  return { ...view, messages: row.messages.flatMap(item => roomMessage(item) ?? []) }
}
/** A history page normalized from the private `room_history` RPC. */
function roomHistoryPage(raw: unknown): RoomHistoryPage | undefined {
  const row = record(raw)
  const roomId = pick(row, 'roomId', 'room_id')
  if (!row || !roomId || !Array.isArray(row.messages)) return undefined
  const maxAutoHops = row.maxAutoHops ?? row.max_auto_hops
  const autoHops = row.autoHops ?? row.auto_hops
  return { roomId, messages: row.messages.flatMap(item => roomMessage(item) ?? []),
    ...typeof maxAutoHops === 'number' && Number.isFinite(maxAutoHops) ? { maxAutoHops } : {},
    ...typeof autoHops === 'number' && Number.isFinite(autoHops) ? { autoHops } : {} }
}
/** A post result normalized from either the private RPC or the person-only Workbench route. */
function roomPostResult(raw: unknown): RoomPostResult | undefined {
  const row = record(raw)
  const message = roomMessage(row)
  const roomId = pick(row, 'roomId', 'room_id')
  if (!message || !roomId) return undefined
  const recipients = (Array.isArray(row?.recipients) ? row!.recipients : []).flatMap(value => text(value) ? [text(value)!] : [])
  return { ...message, roomId, ...recipients.length ? { recipients } : {}, replayed: row?.replayed === true }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
function choiceOf(value: unknown): WorkspaceDecisionChoice | undefined {
  return WORKSPACE_DECISION_CHOICES.find(choice => choice === value)
}
function decidedByOf(value: unknown): WorkspaceDecidedBy | undefined {
  const row = record(value)
  const id = text(row?.id)
  if (!row || row.kind !== 'person' || !id || (row.via !== 'page' && row.via !== 'relay')) return undefined
  return { kind: 'person', id, via: row.via }
}
/** One activity row, or undefined when a required field is missing or the wrong type. */
function activityItem(raw: unknown): WorkspaceActivityItem | undefined {
  const row = record(raw)
  const key = text(row?.key)
  const deviceId = text(row?.deviceId)
  const cwd = text(row?.cwd)
  const last = row?.lastActivatedAt
  if (!row || !key || !deviceId || !cwd || typeof row.archived !== 'boolean') return undefined
  if (last !== null && !text(last)) return undefined
  return { key, deviceId, cwd, lastActivatedAt: last === null ? null : text(last)!, archived: row.archived }
}
function activityViewOf(raw: unknown, status: number): WorkspaceActivityView {
  const row = record(raw)
  const deviceId = text(row?.deviceId)
  const archiveAfterMs = finiteNumber(row?.archiveAfterMs)
  if (!row || !deviceId || archiveAfterMs === undefined || !Array.isArray(row.items)) {
    throw new WorkbenchHttpError('The A2A Workbench returned an invalid workspace activity response', status, 'invalid_workspace_activity')
  }
  return { deviceId, archiveAfterMs, items: row.items.flatMap(item => activityItem(item) ?? []) }
}
/** One residency decision, or undefined when the body is not the contract. */
function decisionOf(raw: unknown): WorkspaceDecision | undefined {
  const row = record(raw)
  const decisionId = text(row?.decisionId)
  const deviceId = text(row?.deviceId)
  const cwd = text(row?.cwd)
  const key = text(row?.key)
  const createdAt = text(row?.createdAt)
  const status = row?.status === 'pending' || row?.status === 'decided' ? row.status : undefined
  if (!row || !decisionId || !deviceId || !cwd || !key || !createdAt || !status || !Array.isArray(row.triggerJobIds)) return undefined
  const triggerJobIds = row.triggerJobIds.flatMap(item => text(item) ?? [])
  if (triggerJobIds.length !== row.triggerJobIds.length) return undefined
  if (row.choice !== undefined && !choiceOf(row.choice)) return undefined
  for (const field of ['silenceUntil', 'note', 'decidedAt'] as const) {
    if (row[field] !== undefined && !text(row[field])) return undefined
  }
  if (row.decidedBy !== undefined && !decidedByOf(row.decidedBy)) return undefined
  const choice = choiceOf(row.choice)
  const silenceUntil = text(row.silenceUntil)
  const note = text(row.note)
  const decidedAt = text(row.decidedAt)
  const decidedBy = row.decidedBy === undefined ? undefined : decidedByOf(row.decidedBy)
  return {
    decisionId, deviceId, cwd, key, status, createdAt, triggerJobIds,
    ...choice ? { choice } : {},
    ...silenceUntil ? { silenceUntil } : {},
    ...note ? { note } : {},
    ...decidedAt ? { decidedAt } : {},
    ...decidedBy ? { decidedBy } : {},
  }
}
function decisionsViewOf(raw: unknown, status: number): WorkspaceDecisionsView {
  const row = record(raw)
  if (!row || !Array.isArray(row.decisions)) {
    throw new WorkbenchHttpError('The A2A Workbench returned an invalid workspace decision list', status, 'invalid_workspace_decisions')
  }
  return { decisions: row.decisions.flatMap(item => decisionOf(item) ?? []) }
}
/**
 * `ignore` must name a positive silence within 366 days, and no other choice may carry one. Checked before the request so
 * a bad body never leaves this process.
 */
function checkedDecision(input: WorkspaceDecisionRequest): { silenceMs?: number; note?: string } {
  if (input.choice === 'ignore') {
    if (!Number.isSafeInteger(input.silenceMs) || input.silenceMs! <= 0 || input.silenceMs! > WORKSPACE_SILENCE_MAX_MS) {
      throw new WorkbenchHttpError('ignore requires silenceMs within 366 days', 400, 'silence_required')
    }
  } else if (input.silenceMs !== undefined) {
    throw new WorkbenchHttpError('silenceMs is only valid for ignore', 400, 'silence_not_allowed')
  }
  const note = input.note?.trim()
  return { ...input.choice === 'ignore' ? { silenceMs: input.silenceMs } : {}, ...note ? { note } : {} }
}

/**
 * The `:36814` Workbench client. Every method takes an optional `signal`, and the transport is injectable, so a route or a
 * test can abort a call and never touches a real gateway.
 */
export class WorkbenchClient {
  /** The Workbench origin, without a trailing slash. */
  readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  /** The ceiling one call may take, before it is abandoned as an unreachable Workbench. */
  private readonly timeoutMs: number
  /**
   * The relay secrets and 1ACP SuperAgent token. True ECMAScript private fields, not TypeScript `private`: `private` is
   * erased at compile time and an own enumerable property would print in clear text through `JSON.stringify` or a console
   * dump.
   */
  readonly #token?: string
  readonly #pageRelaySecret?: string
  readonly #superAgentToken?: string
  /** The gateway's local room index, when its state directory or `rooms.json` is configured. */
  readonly #roomsFile?: string
  /**
   * Sessions already accepted by `session_bind`, so a repeated `ensure` is a no-op. A session is added only after a `2xx`,
   * so a transient failure is retried by the next call instead of being remembered as bound.
   */
  private readonly boundSessions = new Set<string>()
  /** Successful capability declarations, keyed by Session id. The value is the exact frozen declaration. */
  private readonly capabilityDeclarations = new Map<string, string>()
  constructor(options: WorkbenchClientOptions = {}) {
    const env = options.env ?? process.env
    this.baseUrl = (options.baseUrl ?? env.DSH_A2A_GATEWAY_URL?.trim() ?? WORKBENCH_DEFAULT_URL).replace(/\/+$/, '')
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : WORKBENCH_CALL_TIMEOUT_MS
    const home = env.HOME?.trim() || homedir()
    const file = options.configFile ?? (env.DSH_A2A_GATEWAY_CONFIG_FILE?.trim() || (home ? join(home, WORKBENCH_CONFIG_FILE) : ''))
    const fromFile = options.readConfig === false || !file ? {} : readWorkbenchConfig(file)
    const token = options.token?.trim() || env.A2A_WORKBENCH_TOKEN?.trim() || fromFile.token
    const pageRelaySecret = options.pageRelaySecret?.trim() || env.A2A_WORKBENCH_PAGE_RELAY_SECRET?.trim() || fromFile.pageRelaySecret
    const superAgentToken = options.superAgentToken?.trim() || env.ONEAGENTS_SUPERAGENT_TOKEN?.trim()
    this.#token = token || undefined
    this.#pageRelaySecret = pageRelaySecret || undefined
    this.#superAgentToken = superAgentToken || undefined
    const stateDirectory = options.stateDirectory?.trim() || env.DSH_A2A_GATEWAY_STATE_DIR?.trim() || fromFile.stateDirectory
    const roomsFile = options.roomsFile?.trim()
      ? resolve(options.roomsFile.trim())
      : stateDirectory ? join(resolveStateDirectory(stateDirectory, file), 'rooms.json') : undefined
    this.#roomsFile = roomsFile || undefined
  }
  /** Whether a Workbench bearer token is configured. The token itself is never exposed. */
  get hasToken(): boolean { return this.#token !== undefined }
  /** Whether the page-relay secret is configured. The secret itself is never exposed. */
  get hasPageRelaySecret(): boolean { return this.#pageRelaySecret !== undefined }
  /** Whether the 1ACP SuperAgent token is configured. The token itself is never exposed. */
  get hasSuperAgentToken(): boolean { return this.#superAgentToken !== undefined }
  /**
   * Read the gateway's local room index. This is a synchronous best-effort read of a bounded JSON file: a missing,
   * unreadable or malformed file is simply no rooms, so a panel can never be taken down by gateway state on disk.
   * Member filtering is deliberately left to `RoomManager`, which knows the local Session identities.
   */
  listRooms(): WorkbenchRoomIndexEntry[] {
    if (!this.#roomsFile) return []
    try {
      if (!statSync(this.#roomsFile).isFile()) return []
      return parseRoomIndex(JSON.parse(readFileSync(this.#roomsFile, 'utf8')) as unknown)
    } catch { return [] }
  }
  /**
   * One transport call, under the caller's signal and this client's per-call timeout, with `read` resolving the part of the
   * answer the caller actually needs.
   *
   * The timer stays armed until `read` settles, so a REST call is bounded through its body: a gateway that sends `200` and
   * then stalls mid-body is as unusable as one that never answers, and must not pin a page request open. `openEventStream`
   * is the one deliberate exception, and it asks for no body at all (`read` hands the response straight back): its handshake
   * is on the clock, while the long-lived stream that follows is never cut off by `timeoutMs`.
   *
   * A caller's own abort is rethrown as itself; anything else (a connection failure, a stalled body, or this client's own
   * timeout) means the Workbench could not be reached, which routes turn into a usable, empty payload.
   */
  private async send<T>(url: string, init: RequestInit, read: (response: Response) => Promise<T>,
    options: WorkbenchCallOptions = {}): Promise<{ response: Response; body: T }> {
    const deadline = new AbortController()
    const timer = setTimeout(() => { deadline.abort(new Error(`The A2A Workbench did not answer within ${this.timeoutMs}ms`)) },
      this.timeoutMs)
    // Nothing awaits this timer between calls, so it must not keep the process alive on its own.
    ;(timer as unknown as { unref?: () => void }).unref?.()
    try {
      const response = await this.fetchImpl(url, {
        ...init,
        signal: options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal,
      })
      const body = await read(response)
      // `jsonBody` swallows a rejected read (an unreadable or aborted body), so the deadline is what reports a body that
      // never arrived. Without this check a stalled body would look like an empty, successful answer.
      if (deadline.signal.aborted && !options.signal?.aborted) throw new WorkbenchUnavailableError(deadline.signal.reason)
      return { response, body }
    } catch (error) {
      if (options.signal?.aborted) throw error
      throw error instanceof WorkbenchUnavailableError ? error : new WorkbenchUnavailableError(error)
    } finally { clearTimeout(timer) }
  }
  /** One `GET` call, with a transport failure separated from an HTTP one. The body is read under the same deadline. */
  private async get(path: string, options: WorkbenchCallOptions = {}): Promise<{ response: Response; body: unknown }> {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (this.#token) headers.authorization = `Bearer ${this.#token}`
    return this.send(`${this.baseUrl}${path}`, { method: 'GET', headers }, jsonBody, options)
  }
  /** Every task the Workbench lists for an origin Session (or every task when none is named). */
  async listTasks(input: { originSessionId?: string; filter?: WorkbenchTaskFilter; limit?: number; offset?: number } = {},
    options: WorkbenchCallOptions = {}): Promise<WorkbenchTaskPage> {
    const query = new URLSearchParams()
    if (input.originSessionId?.trim()) query.set('originSessionId', input.originSessionId.trim())
    if (input.filter && input.filter !== 'all') query.set('filter', input.filter)
    if (input.limit !== undefined) query.set('limit', String(Math.max(1, Math.min(200, Math.floor(input.limit)))))
    if (input.offset !== undefined) query.set('offset', String(Math.max(0, Math.floor(input.offset))))
    const suffix = query.toString()
    const { response, body } = await this.get(`/workbench/tasks${suffix ? `?${suffix}` : ''}`, options)
    if (response.status === 404) return { tasks: [], total: 0 }
    if (!response.ok) throw new WorkbenchHttpError(errorOf(body) ?? `The A2A Workbench refused the task list (${response.status})`, response.status, errorOf(body))
    const rows = rowsOf(body, 'tasks', 'items')
    return { tasks: rows.flatMap(row => taskSummary(row) ?? []), total: totalOf(body, rows) }
  }
  /** Normalize a Workbench task detail payload from `getTask` or `continueTask`. */
  private parseTaskDetail(body: unknown, jobId: string): WorkbenchTaskDetail {
    const outer = record(body) ?? {}
    const inner = record(outer.task) ?? record(outer.result) ?? record(outer.data) ?? outer
    const base = taskSummary(inner) ?? { jobId }
    const current = currentAttemptOf(inner)
    const attemptResult = current.result
    const attemptBackendRunRef = record(current.attempt?.backendRunRef ?? current.attempt?.backend_run_ref)
    const backendSessionId = pick(inner, 'backendSessionId', 'backend_session_id', 'sessionId', 'session_id')
      ?? pick(attemptBackendRunRef, 'sessionId', 'session_id')
      ?? pick(current.attempt, 'backendSessionId', 'backend_session_id', 'sessionId', 'session_id')
      ?? pick(attemptResult, 'backendSessionId', 'backend_session_id', 'sessionId', 'session_id')
      ?? base.backendSessionId
    const backendTaskId = pick(inner, 'backendTaskId', 'backend_task_id')
      ?? pick(attemptBackendRunRef, 'taskId', 'task_id')
      ?? base.backendTaskId
    // `:36814` keeps the receipt on the current attempt (or its result) until its `projectWorkbenchTask` projection lifts
    // it to the top level, so both places are read and the gate below is applied to whichever receipt answered.
    const receipt = parseReceipt(inner.atomicTaskReceipt ?? inner.atomic_task_receipt
      ?? current.attempt?.atomicTaskReceipt ?? current.attempt?.atomic_task_receipt
      ?? attemptResult?.atomicTaskReceipt ?? attemptResult?.atomic_task_receipt)
    // The Workbench's own `artifactLinks` wins, but an *empty* list is not an answer: a job that reported only
    // `resultArtifacts` still has deliverables to show, so the fallback applies whenever the primary list is empty. The
    // current attempt's result and the newest revision bucket of `artifacts` are the remaining two places it reports them.
    const primary = parseArtifacts(inner.artifactLinks ?? inner.artifact_links)
    const reported = parseArtifacts(inner.resultArtifacts ?? inner.result_artifacts)
    const observed = parseArtifacts(attemptResult?.artifactLinks ?? attemptResult?.resultArtifacts)
    const artifactLinks = primary.length ? primary : reported.length ? reported : observed.length ? observed
      : artifactBuckets(inner.artifacts)
    const gate = record(inner.atomicTaskGate ?? inner.atomic_task_gate)
    // A single pending request wins; a task that only projects its requests as a list is read from the list.
    const request = pendingRequest(inner.pendingProcessRequest ?? inner.pending_process_request)
      ?? pendingFromList(inner.processRequests, base.jobId)
    const validation = record(inner.validation)
    // The live Workbench reports `progressSummary` (and the current attempt's result summary) where the older projection
    // reported `resultSummary`: the panel shows whichever one is there, the result first.
    const resultSummary = pick(inner, 'resultSummary', 'result_summary')
      ?? pick(inner, 'progressSummary', 'progress_summary')
      ?? pick(attemptResult, 'resultSummary', 'result_summary')
    const steps = parseSuggestedNextSteps(inner.suggestedNextSteps ?? inner.suggested_next_steps
      ?? current.attempt?.suggestedNextSteps ?? current.attempt?.suggested_next_steps
      ?? attemptResult?.suggestedNextSteps ?? attemptResult?.suggested_next_steps)
    return {
      ...base,
      ...backendSessionId ? { backendSessionId } : {},
      ...backendTaskId ? { backendTaskId } : {},
      ...resultSummary ? { resultSummary } : {},
      ...artifactLinks.length ? { artifactLinks, resultArtifacts: artifactLinks } : {},
      ...validation ? { validation } : {},
      ...receipt ? { atomicTaskReceipt: receipt, atomicTaskOk: receipt.ok, atomicTaskId: base.atomicTaskId ?? receipt.atomicTaskId } : {},
      ...gate ? { atomicTaskGate: {
        ...typeof gate.ok === 'boolean' ? { ok: gate.ok } : {},
        ...pick(gate, 'reason') ? { reason: pick(gate, 'reason') } : {},
        ...typeof gate.passed === 'number' ? { passed: gate.passed } : {},
        ...typeof gate.total === 'number' ? { total: gate.total } : {},
      } } : {},
      suggestedNextSteps: gateSuggestedNextSteps(steps, base.executionStatus, receipt),
      ...request ? { pendingProcessRequest: request, pendingProcessRequestCount: base.pendingProcessRequestCount ?? 1 } : {},
    }
  }
  /**
   * One task in full. The result is sanitized for the panel: `artifactLinks` falls back to `resultArtifacts` so a job's
   * deliverables always show, `suggestedNextSteps` obeys the completion gate, and the pending process request keeps the
   * `toolTitle`/`toolDetail` a permission asks about.
   */
  async getTask(jobId: string, options: WorkbenchCallOptions = {}): Promise<WorkbenchTaskDetail> {
    const { response, body } = await this.get(`/workbench/tasks/${encodeURIComponent(jobId)}`, options)
    if (response.status === 404) throw new WorkbenchHttpError('The A2A Workbench has no such task', 404, 'not_found')
    if (!response.ok) throw new WorkbenchHttpError(errorOf(body) ?? `The A2A Workbench refused the task (${response.status})`, response.status, errorOf(body))
    return this.parseTaskDetail(body, jobId)
  }
  /**
   * Continue / retry an A2A task with a new human prompt via the authenticated page relay.
   */
  async continueTask(jobId: string, prompt: string, options: WorkbenchCallOptions = {}): Promise<WorkbenchTaskDetail> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.#token) headers.authorization = `Bearer ${this.#token}`
    if (this.#pageRelaySecret) headers['x-workbench-page-relay'] = this.#pageRelaySecret
    const { response, body } = await this.send(
      `${this.baseUrl}/workbench/tasks/${encodeURIComponent(jobId)}/continue`,
      { method: 'POST', headers, body: JSON.stringify({ prompt }) },
      jsonBody,
      options,
    )
    if (!response.ok) {
      throw new WorkbenchHttpError(
        errorOf(body) ?? `The A2A Workbench refused to continue the task (${response.status})`,
        response.status,
        pick(record(body), 'code', 'error', 'status'),
      )
    }
    return this.parseTaskDetail(body, jobId)
  }
  /**
   * The open process requests the Workbench lists for an origin Session.
   *
   * The wire format is asymmetric: `?summary=1` answers counts only (`{ totalPending, counts, latestCreatedAt }`, no
   * `items` at all) and `?summary=0` is refused as an invalid parameter. So `summary=1` is requested only when a caller
   * explicitly asks for it, and a plain list call sends no `summary` parameter at all — never `0`, never a default `1`.
   * Governance rows (`proposal`, `review`, `handoff`, `step_gate`) are filtered out by `approvalItem`, so `total` counts
   * the process requests a person can actually answer.
   */
  async listApprovals(input: { originSessionId?: string; summary?: boolean } = {},
    options: WorkbenchCallOptions = {}): Promise<WorkbenchApprovalPage> {
    const query = new URLSearchParams()
    if (input.originSessionId?.trim()) query.set('originSessionId', input.originSessionId.trim())
    if (input.summary === true) query.set('summary', '1')
    const suffix = query.toString()
    const { response, body } = await this.get(`/workbench/approvals${suffix ? `?${suffix}` : ''}`, options)
    if (response.status === 404) return { items: [], total: 0 }
    if (!response.ok) throw new WorkbenchHttpError(errorOf(body) ?? `The A2A Workbench refused the approvals (${response.status})`, response.status, errorOf(body))
    const rows = rowsOf(body, 'items', 'approvals', 'tasks')
    const items = rows.flatMap(row => approvalItem(row) ?? [])
    // Rows present: the process requests that survived filtering are the answer. A summary-only answer carries no rows at
    // all, so its `totalPending` is the only count it can report.
    const total = rows.length ? items.length : pendingTotal(body) ?? totalOf(body, rows)
    return { items, total }
  }
  /**
   * Relay a person's answer. The page relay is the only writer: it posts to the Workbench answers route with
   * `decidedBy: { kind: 'person' }`, attaches the bearer token and the `X-Workbench-Page-Relay` secret when configured, and
   * treats `already_decided` (HTTP 200 or 409) as an idempotent success. Any other `409` (an `attempt_mismatch`, for
   * instance) stays an error, so a stale page cannot believe it settled someone else's request.
   */
  async answerProcessRequest(input: WorkbenchAnswerRequest, options: WorkbenchCallOptions = {}): Promise<WorkbenchAnswerResult> {
    const url = `${this.baseUrl}/workbench/tasks/${encodeURIComponent(input.sourceJobId)}`
      + `/process-requests/${encodeURIComponent(input.requestId)}/answers`
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.#token) headers.authorization = `Bearer ${this.#token}`
    if (this.#pageRelaySecret) headers['x-workbench-page-relay'] = this.#pageRelaySecret
    const outcome: WorkbenchAnswerOutcome = input.outcome === 'canceled' ? 'cancelled' : input.outcome
    // The relay is a REST call: the answer is only known once its body is read, so the deadline covers both.
    const { response, body } = await this.send(url, {
      method: 'POST', headers,
      body: JSON.stringify({
        clientRequestId: input.clientRequestId ?? `sa-answer-${randomUUID()}`,
        outcome,
        ...input.answers ? { answers: input.answers } : {},
        ...input.note ? { note: input.note } : {},
        // The exact human-only contract: never `human`, never a coach or an agent actor.
        decidedBy: { kind: 'person' },
        ...input.expectedAttemptId ? { expectedAttemptId: input.expectedAttemptId } : {},
      }),
    }, jsonBody, options)
    if (alreadyDecided(response.status, body)) return { ok: true, requestId: input.requestId, alreadyDecided: true }
    if (!response.ok) {
      throw new WorkbenchHttpError(errorOf(body) ?? `The A2A Workbench refused the answer (${response.status})`,
        response.status, pick(record(body), 'code', 'status'))
    }
    return { ok: true, requestId: input.requestId, alreadyDecided: false }
  }
  /**
   * Bind a resident Session in the Workbench `session_bindings` table under `host`. The per-session cache makes a repeated
   * `ensure` free, and a failed bind is not cached, so the next call retries it.
   */
  async sessionBind(input: WorkbenchSessionBindRequest, options: WorkbenchCallOptions = {}): Promise<void> {
    if (this.boundSessions.has(input.sessionId)) return
    const { response, body } = await this.send(`${this.baseUrl}/invoke`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'session_bind', params: {
        originSessionId: input.originSessionId, host: input.host, sessionId: input.sessionId } }),
    }, jsonBody, options)
    if (!response.ok || (record(body) && typeof record(body)!.error === 'string' && record(body)!.error)) {
      throw new WorkbenchHttpError(errorOf(body) ?? `The A2A Workbench refused session_bind (${response.status})`, response.status, errorOf(body))
    }
    this.boundSessions.add(input.sessionId)
  }
  /** Whether `sessionId` was already accepted by `session_bind` and its bind is known to have succeeded. */
  bound(sessionId: string): boolean { return this.boundSessions.has(sessionId) }
  /** Read-only probe returning whether `originSessionId` already has a 1ACP binding record. */
  async sessionBindingGet(originSessionId: string,
    options: WorkbenchCallOptions = {}): Promise<WorkbenchSessionBindingStatus> {
    const normalized = originSessionId.trim()
    const { response, body } = await this.send(`${this.baseUrl}/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'session_binding_get', params: { originSessionId: normalized } }),
    }, jsonBody, options)
    const row = record(body)
    const nestedError = record(row?.error)
    if (!response.ok || Boolean(row?.error)) {
      const code = pick(nestedError, 'code') ?? pick(row, 'code', 'error') ?? errorOf(body)
      const message = pick(nestedError, 'message') ?? pick(row, 'message') ?? errorOf(body)
        ?? `The A2A Workbench refused session_binding_get (${response.status})`
      throw new WorkbenchHttpError(message, response.status, code)
    }
    const payload = record(row?.result) ?? row
    const binding = record(payload?.binding)
    return {
      originSessionId: pick(payload, 'originSessionId', 'origin_session_id') ?? normalized,
      bound: payload?.bound === true,
      ...(binding ? { binding } : {}),
      ...(typeof payload?.blocked === 'boolean' ? { blocked: payload.blocked } : {}),
    }
  }
  /** Forget every bound Session, so the next `ensure` binds again (used when the gateway restarts). */
  resetBindings(): void { this.boundSessions.clear() }
  /**
   * Declare the PM stamp for a Session binding. The SuperAgent token is mandatory and fail-closed; a successful declaration
   * must echo the origin Session and exact capabilities, and is then frozen for the lifetime of this client. Every failed
   * attempt remains retryable.
   */
  async sessionCapabilityDeclare(input: WorkbenchSessionCapabilityDeclareRequest,
    options: WorkbenchCallOptions = {}): Promise<void> {
    if (!this.#superAgentToken) {
      throw new WorkbenchHttpError('Declaring Session capabilities requires ONEAGENTS_SUPERAGENT_TOKEN',
        0, 'missing_super_agent_token')
    }
    const capabilities: Record<string, unknown> = {
      pm: input.capabilities.pm,
      resident: input.capabilities.resident,
      homeCwd: input.capabilities.homeCwd,
      ...input.capabilities.roleKind !== undefined ? { roleKind: input.capabilities.roleKind } : {},
      ...input.capabilities.roleId !== undefined ? { roleId: input.capabilities.roleId } : {},
    }
    const params = {
      originSessionId: input.originSessionId,
      host: input.host,
      sessionId: input.sessionId,
      capabilities,
    }
    const declaration = JSON.stringify(params)
    const previous = this.capabilityDeclarations.get(input.sessionId)
    if (previous !== undefined) {
      if (previous === declaration) return
      // Allow the same one-time additive roleKind/roleId backfill the gateway allows; once set, both are frozen.
      if (!capabilityBackfillAllowed(previous, declaration)) {
        throw new WorkbenchHttpError('Session capabilities are frozen; a different declaration requires a new session binding',
          409, 'session_capabilities_frozen')
      }
    }
    const { response, body } = await this.send(`${this.baseUrl}/invoke`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-1agents-superagent-token': this.#superAgentToken },
      body: JSON.stringify({ method: 'session_capability_declare', params }),
    }, jsonBody, options)
    const error = errorOf(body)
    if (!response.ok || Boolean(record(body)?.error)) {
      throw new WorkbenchHttpError(error ?? `The A2A Workbench refused session_capability_declare (${response.status})`,
        response.status, error)
    }
    const echoed = record(record(body)?.result) ?? record(body)
    const echoedCapabilities = record(echoed?.capabilities)
    if (echoed?.originSessionId !== params.originSessionId || !echoedCapabilities
      || !sameCapabilityFields(echoedCapabilities, params.capabilities)) {
      throw new WorkbenchHttpError('The A2A Workbench returned an invalid session_capability_declare response',
        response.status, 'invalid_session_capability_declaration_response')
    }
    this.capabilityDeclarations.set(input.sessionId, declaration)
  }
  /**
   * Atomically rotate in-flight 1ACP jobs, todos, approvals, notices, and subscriptions from `fromOriginSessionId` to a
   * newly bound `toOriginSessionId`. Requires `ONEAGENTS_SUPERAGENT_TOKEN` (fail-closed) and preserves HTTP status and
   * structured gateway error codes (`TARGET_NOT_BOUND`, `ALREADY_ROTATED`, `ROTATION_CYCLE`, `IDEMPOTENCY_CONFLICT`, etc.).
   */
  async sessionRotate(input: WorkbenchSessionRotateRequest,
    options: WorkbenchCallOptions = {}): Promise<WorkbenchSessionRotateResult> {
    if (!this.#superAgentToken) {
      throw new WorkbenchHttpError('Rotating a Session requires ONEAGENTS_SUPERAGENT_TOKEN',
        0, 'missing_super_agent_token')
    }
    const reason = input.reason?.trim()
    const params = {
      fromOriginSessionId: input.fromOriginSessionId,
      toOriginSessionId: input.toOriginSessionId,
      host: input.host,
      clientRequestId: input.clientRequestId,
      ...(reason ? { reason } : {}),
    }
    const { response, body } = await this.send(`${this.baseUrl}/invoke`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'X-1agents-SuperAgent-Token': this.#superAgentToken,
      },
      body: JSON.stringify({ method: 'session_rotate', params }),
    }, jsonBody, options)
    const row = record(body)
    const nestedError = record(row?.error)
    const nestedData = record(nestedError?.data)
    if (!response.ok || Boolean(row?.error)) {
      const code = pick(nestedError, 'code')
        ?? pick(nestedData, 'code')
        ?? pick(row, 'code', 'error')
        ?? errorOf(body)
      const message = pick(nestedError, 'message')
        ?? pick(row, 'message')
        ?? errorOf(body)
        ?? `The A2A Workbench refused session_rotate (${response.status})`
      throw new WorkbenchHttpError(message, response.status, code)
    }
    const payload = record(row?.result) ?? row
    if (!payload || payload.ok === false) {
      throw new WorkbenchHttpError('The A2A Workbench returned an invalid session_rotate response',
        response.status, 'invalid_session_rotate_response')
    }
    this.boundSessions.add(input.toOriginSessionId)
    const migratedRaw = record(payload.migrated)
    const migrated: WorkbenchSessionRotateMigrated | undefined = migratedRaw
      ? {
        ...(Array.isArray(migratedRaw.jobs) ? { jobs: migratedRaw.jobs.filter((id): id is string => typeof id === 'string') } : {}),
        ...(typeof migratedRaw.todos === 'number' ? { todos: migratedRaw.todos } : {}),
        ...(typeof migratedRaw.processRequests === 'number' ? { processRequests: migratedRaw.processRequests } : {}),
        ...(typeof migratedRaw.executionNotices === 'number' ? { executionNotices: migratedRaw.executionNotices } : {}),
        ...(typeof migratedRaw.remoteNotices === 'number' ? { remoteNotices: migratedRaw.remoteNotices } : {}),
        ...(typeof migratedRaw.subscriptions === 'number' ? { subscriptions: migratedRaw.subscriptions } : {}),
        ...(typeof migratedRaw.reviewerBindings === 'number' ? { reviewerBindings: migratedRaw.reviewerBindings } : {}),
        ...(typeof migratedRaw.cases === 'number' ? { cases: migratedRaw.cases } : {}),
        ...(typeof migratedRaw.heartbeatMigrated === 'boolean' ? { heartbeatMigrated: migratedRaw.heartbeatMigrated } : {}),
      }
      : undefined
    const rotationId = pick(payload, 'rotationId', 'rotation_id')
    const rotatedAt = pick(payload, 'rotatedAt', 'rotated_at')
    const rotatedReason = pick(payload, 'reason')
    return {
      ...payload,
      ok: true,
      ...(rotationId ? { rotationId } : {}),
      fromOriginSessionId: pick(payload, 'fromOriginSessionId', 'from_origin_session_id') ?? input.fromOriginSessionId,
      toOriginSessionId: pick(payload, 'toOriginSessionId', 'to_origin_session_id') ?? input.toOriginSessionId,
      host: pick(payload, 'host') ?? input.host,
      clientRequestId: pick(payload, 'clientRequestId', 'client_request_id') ?? input.clientRequestId,
      ...(rotatedAt ? { rotatedAt } : {}),
      ...(rotatedReason ? { reason: rotatedReason } : {}),
      ...(typeof payload.idempotent === 'boolean' ? { idempotent: payload.idempotent } : {}),
      ...(migrated ? { migrated } : {}),
      ...(typeof payload.successionDepth === 'number' ? { successionDepth: payload.successionDepth } : {}),
    }
  }
  /**
   * One private `pm_scope_*` RPC. The SuperAgent token is mandatory and fail-closed, travels only in
   * `x-1agents-superagent-token`, and the gateway's HTTP status and structured `PM_*` error code are preserved.
   */
  private async pmScopeInvoke(method: string, params: Record<string, unknown>,
    options: WorkbenchCallOptions = {}): Promise<{ result: unknown; status: number }> {
    if (!this.#superAgentToken) {
      throw new WorkbenchHttpError(`Managing PM scopes requires ONEAGENTS_SUPERAGENT_TOKEN`, 0, 'missing_super_agent_token')
    }
    const { response, body } = await this.send(`${this.baseUrl}/invoke`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-1agents-superagent-token': this.#superAgentToken },
      body: JSON.stringify({ method, params }),
    }, jsonBody, options)
    const row = record(body)
    const nested = record(row?.error)
    if (!response.ok || row?.error !== undefined) {
      const code = text(nested?.code) ?? text(row?.code)
        ?? (typeof row?.error === 'string' ? row.error : undefined) ?? errorOf(body)
      const message = text(nested?.message) ?? text(row?.message) ?? errorOf(body)
        ?? `The A2A Workbench refused ${method} (${response.status})`
      throw new WorkbenchHttpError(message, response.status, code)
    }
    return { result: row && 'result' in row ? row.result : body, status: response.status }
  }
  /**
   * Register (or re-activate) one PM Scope through 1ACP's private `pm_scope_register` RPC. Requires
   * ONEAGENTS_SUPERAGENT_TOKEN; the gateway's HTTP status and `PM_*` code are preserved on failure.
   */
  async pmScopeRegister(input: WorkbenchPmScopeRegisterRequest,
    options: WorkbenchCallOptions = {}): Promise<WorkbenchPmScopeRecord> {
    const params: Record<string, unknown> = { scopeRoot: input.scopeRoot }
    for (const field of ['parentScopeRoot', 'label', 'roleId', 'originSessionId', 'linkedChildScopes'] as const) {
      if (input[field] !== undefined) params[field] = input[field]
    }
    const { result, status } = await this.pmScopeInvoke('pm_scope_register', params, options)
    const scope = pmScopeRecordOf(result)
    if (!scope) throw new WorkbenchHttpError('The A2A Workbench returned an invalid pm_scope_register response',
      status, 'invalid_pm_scope_response')
    return scope
  }
  /** Update one PM Scope's label, parent, role or linked child scopes through the private `pm_scope_update` RPC. */
  async pmScopeUpdate(input: WorkbenchPmScopeUpdateRequest,
    options: WorkbenchCallOptions = {}): Promise<WorkbenchPmScopeRecord> {
    const params: Record<string, unknown> = { scopeRoot: input.scopeRoot }
    for (const field of ['parentScopeRoot', 'label', 'roleId', 'originSessionId', 'linkedChildScopes'] as const) {
      if (input[field] !== undefined) params[field] = input[field]
    }
    const { result, status } = await this.pmScopeInvoke('pm_scope_update', params, options)
    const scope = pmScopeRecordOf(result)
    if (!scope) throw new WorkbenchHttpError('The A2A Workbench returned an invalid pm_scope_update response',
      status, 'invalid_pm_scope_response')
    return scope
  }
  /** Archive one PM Scope (30-day or explicit archive only) through the private `pm_scope_archive` RPC. */
  async pmScopeArchive(input: WorkbenchPmScopeArchiveRequest,
    options: WorkbenchCallOptions = {}): Promise<WorkbenchPmScopeRecord> {
    const params: Record<string, unknown> = { scopeRoot: input.scopeRoot }
    if (input.reason !== undefined) params.reason = input.reason
    if (input.originSessionId !== undefined) params.originSessionId = input.originSessionId
    const { result, status } = await this.pmScopeInvoke('pm_scope_archive', params, options)
    const scope = pmScopeRecordOf(result)
    if (!scope) throw new WorkbenchHttpError('The A2A Workbench returned an invalid pm_scope_archive response',
      status, 'invalid_pm_scope_response')
    return scope
  }
  /** List the registered PM Scope forest through the private `pm_scope_list` RPC. */
  async pmScopeList(input: WorkbenchPmScopeListRequest = {},
    options: WorkbenchCallOptions = {}): Promise<WorkbenchPmScopeRecord[]> {
    const params: Record<string, unknown> = {}
    if (input.rootScope !== undefined) params.rootScope = input.rootScope
    if (input.includeArchived !== undefined) params.includeArchived = input.includeArchived
    if (input.originSessionId !== undefined) params.originSessionId = input.originSessionId
    const { result, status } = await this.pmScopeInvoke('pm_scope_list', params, options)
    const scopes = pmScopeListOf(result)
    if (!scopes) throw new WorkbenchHttpError('The A2A Workbench returned an invalid pm_scope_list response',
      status, 'invalid_pm_scope_response')
    return scopes
  }
  /** Invoke one private room RPC. Room methods deliberately carry no SuperAgent capability token. */
  private async roomInvoke(method: 'room_create' | 'room_members' | 'room_post' | 'room_history',
    params: Record<string, unknown>, options: WorkbenchCallOptions): Promise<unknown> {
    const { response, body } = await this.send(`${this.baseUrl}/invoke`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, params }),
    }, jsonBody, options)
    const row = record(body)
    if (!response.ok || row?.error) throw roomHttpError(body, response.status,
      `The A2A Workbench refused ${method} (${response.status})`)
    return row?.result ?? body
  }
  /** Create a room and return its metadata and initial roster. */
  async roomCreate(input: RoomCreateRequest, options: WorkbenchCallOptions = {}): Promise<RoomView> {
    const result = await this.roomInvoke('room_create', {
      sessionId: input.sessionId,
      host: input.host,
      ...input.title !== undefined ? { title: input.title } : {},
      ...input.members !== undefined ? { members: input.members.map(member => ({ sessionId: member.sessionId, host: member.host })) } : {},
      ...input.maxAutoHops !== undefined ? { maxAutoHops: input.maxAutoHops } : {},
      ...input.clientRequestId !== undefined ? { clientRequestId: input.clientRequestId } : {},
    }, options)
    const view = roomView(result)
    if (!view) throw invalidRoomResponse('room_create')
    return view
  }
  /** List, add, or remove room members and return the resulting room metadata. */
  async roomMembers(input: RoomMembersRequest, options: WorkbenchCallOptions = {}): Promise<RoomView> {
    const result = await this.roomInvoke('room_members', {
      sessionId: input.sessionId,
      host: input.host,
      roomId: input.roomId,
      action: input.action,
      ...input.memberSessionId !== undefined ? { memberSessionId: input.memberSessionId } : {},
      ...input.memberHost !== undefined ? { memberHost: input.memberHost } : {},
    }, options)
    const view = roomView(result)
    if (!view) throw invalidRoomResponse('room_members')
    return view
  }
  /** Post as an agent through the private RPC. The gateway, not this client, fixes `authorKind` to `agent`. */
  async roomPost(input: RoomPostRequest, options: WorkbenchCallOptions = {}): Promise<RoomPostResult> {
    const topicId = text(input.topicId), topicTitle = text(input.topicTitle)
    const result = await this.roomInvoke('room_post', {
      sessionId: input.sessionId,
      host: input.host,
      roomId: input.roomId,
      text: input.text,
      ...input.messageId !== undefined ? { messageId: input.messageId } : {},
      ...topicId ? { topicId } : {},
      ...topicTitle ? { topicTitle } : {},
    }, options)
    const posted = roomPostResult(result)
    if (!posted) throw invalidRoomResponse('room_post')
    return posted
  }
  /** Read one durable history page as a room member. */
  async roomHistory(input: RoomHistoryRequest, options: WorkbenchCallOptions = {}): Promise<RoomHistoryPage> {
    const result = await this.roomInvoke('room_history', {
      sessionId: input.sessionId,
      host: input.host,
      roomId: input.roomId,
      ...input.limit !== undefined ? { limit: input.limit } : {},
      ...input.before !== undefined ? { before: input.before } : {},
    }, options)
    const page = roomHistoryPage(result)
    if (!page) throw invalidRoomResponse('room_history')
    return page
  }
  /** Read an authenticated Workbench room snapshot, including its recent messages. */
  async getRoom(roomId: string, options: WorkbenchCallOptions = {}): Promise<RoomSnapshot> {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (this.#token) headers.authorization = `Bearer ${this.#token}`
    const { response, body } = await this.send(`${this.baseUrl}/workbench/rooms/${encodeURIComponent(roomId)}`,
      { method: 'GET', headers }, jsonBody, options)
    if (!response.ok) throw roomHttpError(body, response.status,
      `The A2A Workbench refused the room snapshot (${response.status})`)
    const outer = record(body)
    const snapshot = roomSnapshot(record(outer?.room) ?? record(outer?.result) ?? record(outer?.data) ?? outer)
    if (!snapshot) throw invalidRoomResponse('getRoom')
    return snapshot
  }
  /**
   * Post as a person through the authenticated Workbench relay. This is the only room writer that sends the page-relay
   * secret; like every bearer API call it is server-to-server and therefore never sends an `Origin` header.
   */
  async postRoomPerson(input: RoomPersonPostRequest, options: WorkbenchCallOptions = {}): Promise<RoomPostResult> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.#token) headers.authorization = `Bearer ${this.#token}`
    if (this.#pageRelaySecret) headers['x-workbench-page-relay'] = this.#pageRelaySecret
    const topicId = text(input.topicId), topicTitle = text(input.topicTitle)
    const { response, body } = await this.send(
      `${this.baseUrl}/workbench/rooms/${encodeURIComponent(input.roomId)}/posts`, {
        method: 'POST', headers,
        body: JSON.stringify({
          sessionId: input.sessionId,
          host: input.host,
          text: input.text,
          ...input.messageId !== undefined ? { messageId: input.messageId } : {},
          ...topicId ? { topicId } : {},
          ...topicTitle ? { topicTitle } : {},
        }),
      }, jsonBody, options)
    if (!response.ok) throw roomHttpError(body, response.status,
      `The A2A Workbench refused the person room post (${response.status})`)
    const outer = record(body)
    const posted = roomPostResult(record(outer?.result) ?? outer)
    if (!posted) throw invalidRoomResponse('postRoomPerson')
    return posted
  }
  /**
   * Open a room SSE stream and hand back the streaming `Response`. Only the opening handshake (and an error body, when
   * the handshake is refused) is timed; a successful stream body remains owned by the caller's `AbortSignal`.
   */
  async openRoomEventStream(input: RoomEventStreamRequest, options: WorkbenchCallOptions = {}): Promise<Response> {
    const query = new URLSearchParams()
    if (input.afterEventId !== undefined && Number.isFinite(input.afterEventId)) {
      query.set('afterEventId', String(Math.max(0, Math.floor(input.afterEventId))))
    }
    const suffix = query.toString()
    const headers: Record<string, string> = { accept: 'text/event-stream' }
    if (this.#token) headers.authorization = `Bearer ${this.#token}`
    if (input.lastEventId?.trim()) headers['last-event-id'] = input.lastEventId.trim()
    const { response, body } = await this.send(
      `${this.baseUrl}/workbench/rooms/${encodeURIComponent(input.roomId)}/events${suffix ? `?${suffix}` : ''}`,
      { method: 'GET', headers }, async answer => ({ error: answer.ok ? undefined : await jsonBody(answer) }), options)
    if (!response.ok) throw roomHttpError(body.error, response.status,
      `The A2A Workbench refused the room event stream (${response.status})`)
    return response
  }
  /**
   * Workspace activity for the resident directories this plugin already knows, including ones it has archived. Repeated
   * `residentCwd` query parameters are the whole set; `archiveAfterMs` is the staleness window. Bearer auth matches every
   * other Workbench read. No page-relay header: this route is not a person's act.
   */
  async activity(input: { residentCwds?: readonly string[]; archiveAfterMs?: number; cwd?: string } = {},
    options: WorkbenchCallOptions = {}): Promise<WorkspaceActivityView> {
    const query = new URLSearchParams()
    for (const cwd of input.residentCwds ?? []) {
      const value = cwd.trim()
      if (value) query.append('residentCwd', value)
    }
    if (input.cwd?.trim()) query.set('cwd', input.cwd.trim())
    if (input.archiveAfterMs !== undefined) query.set('archiveAfterMs', String(input.archiveAfterMs))
    const suffix = query.toString()
    const { response, body } = await this.get(`/workbench/activity${suffix ? `?${suffix}` : ''}`, options)
    if (!response.ok) {
      throw new WorkbenchHttpError(errorOf(body) ?? `The A2A Workbench refused workspace activity (${response.status})`,
        response.status, pick(record(body), 'code', 'status'))
    }
    return activityViewOf(body, response.status)
  }
  /** Every persistent residency decision. Same bearer read as {@link activity}, and no query string. */
  async decisions(options: WorkbenchCallOptions = {}): Promise<WorkspaceDecisionsView> {
    const { response, body } = await this.get('/workbench/activity/decisions', options)
    if (!response.ok) {
      throw new WorkbenchHttpError(errorOf(body) ?? `The A2A Workbench refused workspace decisions (${response.status})`,
        response.status, pick(record(body), 'code', 'status'))
    }
    return decisionsViewOf(body, response.status)
  }
  /**
   * Relay a person's residency choice. The bearer token and `X-Workbench-Page-Relay` secret travel together, and no
   * `Origin` is set: this is a server-to-server person relay, the same shape as a room post. The same choice is the
   * decision the gateway already stored; a different choice stays a 409.
   */
  async decideWorkspace(decisionId: string, input: WorkspaceDecisionRequest,
    options: WorkbenchCallOptions = {}): Promise<WorkspaceDecision> {
    const id = decisionId.trim()
    if (!id) throw new WorkbenchHttpError('A workspace decision id is required', 400, 'decision_id_required')
    const extra = checkedDecision(input)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.#token) headers.authorization = `Bearer ${this.#token}`
    if (this.#pageRelaySecret) headers['x-workbench-page-relay'] = this.#pageRelaySecret
    const { response, body } = await this.send(
      `${this.baseUrl}/workbench/activity/decisions/${encodeURIComponent(id)}`, {
        method: 'POST', headers,
        body: JSON.stringify({ choice: input.choice, ...extra }),
      }, jsonBody, options)
    if (!response.ok) {
      throw new WorkbenchHttpError(errorOf(body) ?? `The A2A Workbench refused the workspace decision (${response.status})`,
        response.status, pick(record(body), 'code', 'status'))
    }
    const decision = decisionOf(body)
    if (!decision) {
      throw new WorkbenchHttpError('The A2A Workbench returned an invalid workspace decision', response.status, 'invalid_workspace_decision')
    }
    return decision
  }
  /** Read the compact birth view for one canonical workspace. The path is the PR-3a adapter seam. */
  async workspaceBirth(cwd: string, options: WorkbenchCallOptions = {}): Promise<unknown> {
    const query = new URLSearchParams({ cwd, limit: '4' })
    const { response, body } = await this.get(`/workbench/birth?${query}`, options)
    if (!response.ok) throw new WorkbenchHttpError(errorOf(body) ?? `The A2A Workbench refused the birth view (${response.status})`,
      response.status, errorOf(body))
    return record(body)?.items ?? []
  }
  /**
   * Open the Workbench Server-Sent Events stream and hand back the streaming `Response`. The caller owns the
   * `AbortController`: aborting its signal cancels the upstream request, which is what the `:3082` proxy does when the
   * browser closes the connection. `workspace_decision` is one event on this same stream; it is not a separate socket.
   */
  async openEventStream(input: { originSessionId?: string; jobId?: string; afterEventId?: number; includeSnapshot?: boolean
    lastEventId?: string } = {}, options: WorkbenchCallOptions = {}): Promise<Response> {
    const query = new URLSearchParams()
    if (input.originSessionId?.trim()) query.set('originSessionId', input.originSessionId.trim())
    if (input.jobId?.trim()) query.set('jobId', input.jobId.trim())
    if (input.afterEventId !== undefined && Number.isFinite(input.afterEventId)) query.set('afterEventId', String(Math.max(0, Math.floor(input.afterEventId))))
    if (input.includeSnapshot !== undefined) query.set('includeSnapshot', input.includeSnapshot ? '1' : '0')
    const suffix = query.toString()
    const headers: Record<string, string> = { accept: 'text/event-stream' }
    if (this.#token) headers.authorization = `Bearer ${this.#token}`
    if (input.lastEventId?.trim()) headers['last-event-id'] = input.lastEventId.trim()
    // Only the handshake is on a clock: `send` is asked for no body here, so its timer is cleared the moment the headers
    // are in and the stream that follows outlives it.
    const { response } = await this.send(`${this.baseUrl}/workbench/events${suffix ? `?${suffix}` : ''}`,
      { method: 'GET', headers }, async answer => answer, options)
    return response
  }
}

/**
 * The Workbench origin the panel renders a read-only link against: `DSH_A2A_GATEWAY_URL` when set. Kept for the views that
 * project a Workbench URL, and shared by the client so a link and a call agree on the origin.
 */
export const workbenchOrigin = (): string | undefined => process.env.DSH_A2A_GATEWAY_URL?.trim().replace(/\/+$/, '') || undefined
