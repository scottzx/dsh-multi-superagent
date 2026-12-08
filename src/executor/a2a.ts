/**
 * The only Executor: every Ticket runs as a remote A2A job. It never creates a local worktree. The Engine is the only writer
 * of the Assignment mirror, and that mirror's `status` is only an L0 `ExecutionStatus`.
 */
import { randomUUID } from 'node:crypto'
import { EXECUTION_STATUSES, GOVERNANCE_PROPOSAL_KINDS, LIFECYCLE_MODES, PROCESS_REQUEST_KINDS, REVIEW_STATUSES } from '@1agents/dreammate-network'
import type { DelegationMirror, ExecutionStatus, LifecycleMode, ReviewStatus } from '@1agents/dreammate-network'
import { latestAssignment, liveTicket, outcomeMatchesDelegation, runningAssignment, waitsForPerson, type Assignment, type AtomicTaskCheck,
  type AtomicTaskReceipt, type AtomicTaskRubric, type AtomicTaskRubricDimension, type ExecutionArtifactLink, type ExecutionOutcome,
  type PendingProcessRequest, type ProcessQuestionItem, type ProcessQuestionOption, type ProcessRequestKind, type SkillPack,
  type SuggestedNextStep, type Superagent, type Ticket } from '../core/index.ts'
import type { EngineForExecutor, WorkerReport } from '../core/index.ts'
import { Later, type Effects } from '../app/effects.ts'
import { reportRelay } from '../app/notices.ts'
import { mandateInstructions } from './messages.ts'

/** Loopback a2a-gateway. Tests inject {@link A2AGatewayClient}. */
export const A2A_GATEWAY_URL = 'http://127.0.0.1:36814'
/** L0 governance kinds, the same tuple the protocol package exports. */
export const HIGH_RISK = GOVERNANCE_PROPOSAL_KINDS
/** L0 lifecycle modes. An explicit internal mode stays on this list; the delegate tool does not ask for one. */
export { LIFECYCLE_MODES }

/** What the gateway reports about one job, after field names have been read off the real response. */
export interface ExecutionSnapshot {
  status?: ExecutionStatus | null
  review_status?: ReviewStatus | null
  /** Optional review metadata a gateway sends beside the verdict; older gateways send none. */
  review_note?: string | null
  reviewed_at?: string | null
  reviewer?: string | null
  result_revision?: string | null
  result_digest?: string | null
  pending_approval_id?: string | null
  pending_proposal_count?: number | null
  proposals?: readonly { kind?: string | null }[] | null
  escalated?: boolean | null
  escalated_to_human?: boolean | null
  requires_user_action?: string | null
  summary?: string | null
  /**
   * The compact Stage 1 outcome the gateway reported beside the snapshot, sanitized by {@link parseExecutionOutcome}.
   * It never feeds `status`: it is a receipt, not a second status vocabulary.
   */
  outcome?: ExecutionOutcome
  /**
   * Open process requests, sanitized by {@link parsePendingProcessRequests}. `[]` is the gateway's confirmation that none is
   * pending (so a stored list is cleared); an absent field is a quiet poll that leaves the stored list untouched.
   */
  pending_requests?: PendingProcessRequest[]
}
/** L1 report implied by an L2 snapshot. `mirrorOnly` updates the mirror and does not speak in the team. */
export interface MappedReport {
  state: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
  /**
   * Set for `blocked`, and for `waiting` when `waiting_for_user` carries a user action or pending proposals.
   * That question is what enters `Ticket.attention`. A coach-only wait leaves it unset.
   */
  question?: string
  mirrorOnly: boolean
}
export interface ResolvedDelegation {
  mode?: LifecycleMode
  roleId?: string
  targetId?: string
  checks?: string[]
  outputs?: string[]
  peerJobId?: string
  caseId?: string
  replacesJobId?: string
  /** Absolute directory from the delegation spec. Submit still falls back to the ticket and the delegator. */
  cwd?: string
  /** Stage 1 read-only sandbox, forwarded as `execution_submit.input.sandboxMode`. */
  sandboxMode?: 'read-only'
  /** Stage 1 atomic task template id, forwarded as `execution_submit.input.atomicTaskId`. */
  atomicTaskId?: string
  /** Stage 1 skill pack(s), forwarded as `execution_submit.input.skillPack`. */
  skillPack?: SkillPack
}
/**
 * Whether the next launch continues `previous.job_id` or opens a new job.
 * A completed, canceled, or submission-unknown job is never continued; the new job names the one it replaces.
 */
export type JobBoundary =
  | { kind: 'continue'; jobId: string }
  | { kind: 'submit'; replacesJobRef?: { sourceId: string; jobId: string } }
export interface JobBoundaryInput {
  ticketId: string
  /** The ticket has not ended. */
  live: boolean
  next: { mode?: LifecycleMode; roleId?: string }
  previous?: DelegationMirror
  replacesJobId?: string
  /** From `Assignment.a2aSubmissionUnknown`, never from `delegation.status`. */
  submissionUnknown?: boolean
}

/**
 * Map a gateway `executionStatus` (1acp's wider vocabulary, plus a few aliases) onto an L0 status.
 * Anything unrecognized stays unknown so the caller can take the safe default. `submission_unknown` is not a status.
 */
export function toL0ExecutionStatus(value: unknown): ExecutionStatus | undefined {
  switch (value) {
    case 'submitted':
    case 'queued':
    case 'not_started':
      return 'queued'
    case 'working':
    case 'running':
    case 'self_checking':
    case 'reviewing':
    case 'reopened':
      return 'running'
    case 'input_required':
    case 'auth_required':
    case 'waiting_for_user':
      return 'waiting_for_user'
    case 'completed':
    case 'accepted':
      return 'completed'
    case 'failed':
    case 'rejected':
      return 'failed'
    case 'canceled':
    case 'cancelled':
      return 'canceled'
    default:
      return undefined
  }
}
function normalizeReview(value: unknown): ReviewStatus | undefined {
  switch (value) {
    default:
      return typeof value === 'string' && (REVIEW_STATUSES as readonly string[]).includes(value) ? value as ReviewStatus : undefined
  }
}
function isL0Status(value: unknown): value is ExecutionStatus {
  return typeof value === 'string' && (EXECUTION_STATUSES as readonly string[]).includes(value)
}
function submissionUnknown(value: unknown): boolean {
  return value === 'unknown' || value === 'submission_unknown'
}
/**
 * Map one remote snapshot onto a Ticket report.
 * `queued` / `running` and any unknown status are `progress` and mirror-only.
 * A structured pending request asks a person on any live status. So does `waiting_for_user` when it carries a user
 * action, pending proposals, or a `pending_approval_id`: that last one is a governance approval a person must decide, so
 * it raises `Ticket.attention` rather than staying a quiet coach wait (see `asksPerson` below). A `waiting_for_user` with
 * none of those signals still maps to `waiting` without a question — the job is busy, nothing is owed to a person — and a
 * cleared request is `progress`.
 * A dual-key proposal or an escalation is `blocked`.
 * `completed` with a frozen result (`result_revision` and `result_digest`) that is not yet `accepted` is `waiting`
 * without a question: the remote job is done and the delegating PM must take it to Coach. `completed` without both
 * frozen fields stays `progress` and mirror-only, because the result is not frozen yet.
 * `input_required`, `auth_required` and `rejected` are mapped before this function, so they cannot sit in `progress`.
 */
export function mapExecutionToReport(snapshot: ExecutionSnapshot): MappedReport {
  const status = snapshot.status ?? undefined
  const review = snapshot.review_status ?? undefined
  const escalated = snapshot.escalated === true || snapshot.escalated_to_human === true
  const risky = (snapshot.proposals ?? []).some(item => !!item.kind && (HIGH_RISK as readonly string[]).includes(item.kind))
  switch (status) {
    case 'failed':
      return { state: 'failed', mirrorOnly: false }
    case 'canceled':
      return { state: 'dropped', mirrorOnly: false }
    case 'queued':
    case 'running':
    case 'waiting_for_user':
    case 'completed':
      break
    default:
      break
  }
  if (review === 'accepted' && snapshot.result_revision && snapshot.result_digest) return { state: 'ready', mirrorOnly: false }
  if (risky || escalated) {
    const kinds = (snapshot.proposals ?? []).map(item => item.kind).filter((kind): kind is string => !!kind && (HIGH_RISK as readonly string[]).includes(kind))
    const question = snapshot.requires_user_action?.trim()
      || (kinds.length ? `Governance approval required: ${kinds.join(', ')}` : 'A person must decide before this delegation can continue.')
    return { state: 'blocked', question, mirrorOnly: false }
  }
  const pendingRequests = snapshot.pending_requests ?? []
  // `pending_requests` asks a person even when the status is not `waiting_for_user` and no count is carried: missing that
  // combination was the blind spot that left `Ticket.attention` empty while a job waited for an answer. A mirror-only
  // `pending_approval_id` on a `waiting_for_user` is a decision a person owes too, so it raises `attention` as well.
  const asksPerson = pendingRequests.length > 0
    || (status === 'waiting_for_user' && (!!snapshot.requires_user_action?.trim() || (snapshot.pending_proposal_count ?? 0) > 0
      || !!snapshot.pending_approval_id))
  if (asksPerson) {
    const question = pendingRequestQuestion(pendingRequests) ?? snapshot.requires_user_action?.trim()
      ?? ((snapshot.pending_proposal_count ?? 0) > 0
        ? `${snapshot.pending_proposal_count} proposal${snapshot.pending_proposal_count === 1 ? '' : 's'} need a decision before this delegation can continue.`
        : snapshot.pending_approval_id
          ? `Process request ${snapshot.pending_approval_id} needs a decision before this delegation can continue.`
          : 'A person must decide before this delegation can continue.')
    return { state: 'waiting', question, mirrorOnly: false }
  }
  const frozen = !!snapshot.result_revision && !!snapshot.result_digest
  const pending = status === 'waiting_for_user' || review === 'pending' || !!snapshot.pending_approval_id || (snapshot.pending_proposal_count ?? 0) > 0
    || (status === 'completed' && frozen)
  if (pending) return { state: 'waiting', mirrorOnly: false }
  return { state: 'progress', mirrorOnly: true }
}
function sameRole(previous: DelegationMirror, next: { roleId?: string }): boolean {
  return (previous.role_id ?? undefined) === next.roleId
}
/**
 * Continue only while the previous job is still open: not completed (unless review asked for changes), not canceled,
 * and not `a2aSubmissionUnknown`. A sealed job opens a new id and names the job it replaces.
 */
export function jobBoundary(input: JobBoundaryInput): JobBoundary {
  const previous = input.previous
  const explicit = input.replacesJobId ? { sourceId: input.ticketId, jobId: input.replacesJobId } : undefined
  if (!previous?.job_id) return explicit ? { kind: 'submit', replacesJobRef: explicit } : { kind: 'submit' }
  const status = isL0Status(previous.status) ? previous.status : undefined
  const review = previous.review_status ?? undefined
  const modeSwitched = !!input.next.mode && !!previous.lifecycle_mode && previous.lifecycle_mode !== input.next.mode
  const roleSwitched = !sameRole(previous, input.next)
  const rework = review === 'changes_requested'
  const sealed = input.submissionUnknown === true || status === 'canceled' || review === 'accepted' || (status === 'completed' && !rework)
  const continuable = input.live && !modeSwitched && !roleSwitched && !sealed
  if (continuable) return { kind: 'continue', jobId: previous.job_id }
  const replaces = sealed || explicit ? explicit ?? { sourceId: input.ticketId, jobId: previous.job_id } : undefined
  return replaces ? { kind: 'submit', replacesJobRef: replaces } : { kind: 'submit' }
}

export const submitClientRequestId = (ticketId: string, assignmentId: string): string => `a2a-submit:${ticketId}:${assignmentId}`
export const continueClientRequestId = (ticketId: string, assignmentId: string, inputId: string): string =>
  `a2a-continue:${ticketId}:${assignmentId}:${inputId}`

/** Prompt plus the L1 mode, checks and outputs. The gateway's submit schema has no top-level field for those. */
export function delegationPrompt(text: string, spec: Pick<ResolvedDelegation, 'mode' | 'roleId' | 'checks' | 'outputs'>): string {
  const lines = [text.trim() || 'Continue the delegated work.']
  if (spec.mode) lines.push(`A2A mode: ${spec.mode}`)
  if (spec.roleId) lines.push(`A2A role: ${spec.roleId}`)
  if (spec.checks?.length) lines.push(`Checks:\n${spec.checks.join('\n')}`)
  if (spec.outputs?.length) lines.push(`Outputs:\n${spec.outputs.join('\n')}`)
  return lines.join('\n\n')
}

export interface ExecutionSubmitRequest {
  originSessionId: string
  targetId: string
  clientRequestId: string
  title?: string
  input: { prompt: string; roleId?: string; cwd?: string; peerJobId?: string; lifecycleMode?: LifecycleMode
    /** Stage 1 sandbox, only ever `read-only`. */
    sandboxMode?: 'read-only'
    /** Stage 1 atomic task template id; `.1agents/tasks/<atomicTaskId>/task.json` describes it. */
    atomicTaskId?: string
    /** Stage 1 skill pack name, or a cloned list of them. */
    skillPack?: SkillPack }
  replacesJobRef?: { sourceId: string; jobId: string }
  caseId?: string
}
export interface ExecutionContinueRequest {
  originSessionId: string
  jobId: string
  clientRequestId: string
  input: { prompt: string }
}
export interface ExecutionGetRequest { originSessionId: string; jobId: string }
export interface ExecutionCancelRequest { originSessionId: string; jobId: string }
export interface ExecutionTargetGetRequest { targetId: string }
/** Identifiers and snapshot returned by the gateway. `sessionId` is `backendRunRef.sessionId`. */
export interface GatewayRun {
  jobId: string
  attemptId?: string
  a2aTaskId?: string
  sessionId?: string
  submissionUnknown: boolean
  /** Present when the gateway returned an L0 `delegationMirror`. Sanitized before use. */
  delegationMirror?: DelegationMirror
  snapshot: ExecutionSnapshot
}
/**
 * A person's answer to a process request, relayed to the A2A Workbench. `decidedBy` is fixed to `{ kind: 'person' }` by
 * the gateway client: a human verdict must never travel as an agent or coach decision.
 */
export interface WorkbenchAnswerRequest {
  /** The job that actually raised the request (a child job under a multi-hop delegation). */
  sourceJobId: string
  requestId: string
  outcome: 'accepted' | 'approved' | 'rejected' | 'abandoned' | 'cancelled'
  answers?: Record<string, string>
  note?: string
  expectedAttemptId?: string
  clientRequestId?: string
}
/** The answer's idempotent result: an already-decided request is a success, not an error. */
export interface WorkbenchAnswerResult { ok: true; alreadyDecided: boolean; requestId: string }
/** The a2a-gateway methods. `execution_get` asks for `delegationMirror` and retries without it on a strict gateway. */
export interface A2AGatewayClient {
  execution_submit(request: ExecutionSubmitRequest): Promise<GatewayRun>
  execution_continue(request: ExecutionContinueRequest): Promise<GatewayRun>
  execution_get(request: ExecutionGetRequest): Promise<GatewayRun>
  execution_cancel(request: ExecutionCancelRequest): Promise<void>
  /** Optional target metadata lookup used to detect fixed-role targets before `execution_submit`. */
  execution_target_get?(request: ExecutionTargetGetRequest): Promise<unknown>
  /**
   * Optional trusted page relay to the A2A Workbench. Only a same-origin `:3082` route may call it; it posts a person's
   * answer as `decidedBy: { kind: 'person' }` and treats `already_decided` as an idempotent success.
   */
  answerProcessRequest?(request: WorkbenchAnswerRequest): Promise<WorkbenchAnswerResult>
  /** Alias of {@link A2AGatewayClient.answerProcessRequest}, named for the trusted Workbench route it posts to. */
  workbenchAnswerProcessRequest?(request: WorkbenchAnswerRequest): Promise<WorkbenchAnswerResult>
}
export interface A2AExecutorHost {
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'assignmentExecutor' | 'assignmentDelegation' | 'reportDetailed'
    | 'inputsDelivered' | 'deliveryFailed' | 'assignmentInterrupted'>
  readonly store: {
    tickets: { get(id: string): Ticket | undefined; open(): Ticket[] }
    afterCommit(action: () => void): void
  }
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  readonly gateway: A2AGatewayClient
  paused(): boolean
  closing(): boolean
  superagent(id: string): Pick<Superagent, 'acpRoleId' | 'directory'> | undefined
  /** The delegator's Session id (its own `sessionId`, or `superagent-<id>`), or the main Session's when it has no delegator. */
  originSessionId(ticket: Ticket): string
  /**
   * Steers a Report to the main Session, which is what a person talks to. A team Ticket reports inside its team instead, so
   * this executor relays only the Tickets that are not team delegations.
   */
  relay?(ticketId: string, text: string): void
  /**
   * Renders a ticket Input for a remote prompt: its full trigger text, source link, routing note and the message it replies to.
   * `inputId` may also be the ticket's origin `triggerId`, which is not an Input but is the request an accepted ticket was made for.
   * Omitted by hosts that have no Trigger store; the executor then falls back to the short input text.
   */
  formatInput?: (ticket: Ticket, inputId: string) => Promise<string | undefined>
  /**
   * Absolute fallback directory when neither the delegation, the ticket, nor the delegating specialist names one.
   * Omitted by the Runtime: without an explicit project directory an external Ticket sends no `cwd`, so the target uses its
   * own workspace rather than the orchestrator's state directory, which holds its database, locks and agent configuration.
   */
  defaultDirectory?: () => string | undefined
  /** Registered gateway target used when the mandate does not name `targetId`. From `DSH_A2A_TARGET_ID` at runtime. */
  defaultTargetId?: string
  /**
   * How often to re-read running A2A jobs. A timer starts only when this is greater than zero, so tests that omit it
   * do not leak an interval.
   */
  pollIntervalMs?: number
  now?: () => string
}
/** Thrown when a `.strict()` gateway rejects `includeDelegationMirror`. */
export class InvalidGatewayParameters extends Error {
  constructor() { super('Invalid method parameters') }
}
/** The gateway answered with an HTTP status. Kept apart from a transport failure so a launch can tell them apart. */
export class GatewayHttpError extends Error {
  readonly status: number
  constructor(status: number, message?: string) {
    super(message || `a2a-gateway answered HTTP ${status}`)
    this.name = 'GatewayHttpError'
    this.status = status
  }
}
/**
 * The gateway answered `2xx` with an `error` in the body: it received the request and refused this one, so the body is the
 * answer, not a transport hiccup. Kept apart from {@link GatewayHttpError}, whose status alone cannot say that.
 */
export class GatewayRejectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GatewayRejectionError'
  }
}
/** A gateway body this client cannot read as a run: it breaks the protocol, so no retry of the same request can fix it. */
export class GatewayProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GatewayProtocolError'
  }
}
/** No gateway target is configured. Retrying cannot help: a person has to name one. */
export class MissingExecutionTarget extends Error {
  constructor() { super('No A2A execution target. Set target_id on the delegation or DSH_A2A_TARGET_ID.') }
}
/** HTTP statuses a retry may succeed after: a timeout, throttling, or a server that is briefly down. */
const RETRIABLE_HTTP = new Set([408, 429])
/**
 * Whether a gateway failure is a definite rejection, after which retrying the same request cannot succeed:
 * a missing target, parameters the gateway does not accept, a `2xx` whose body names an `error`, a body this client cannot
 * read as a run, or a `4xx` answer other than `408` and `429`. Everything else (a network or fetch error, a timeout, `408`,
 * `429`, `5xx`) may pass, so the launch and delivery effects retry it with their backoff.
 */
export function isPermanentA2AFailure(error: unknown): boolean {
  if (error instanceof InvalidGatewayParameters || error instanceof MissingExecutionTarget) return true
  if (error instanceof GatewayRejectionError || error instanceof GatewayProtocolError) return true
  if (error instanceof GatewayHttpError) return error.status >= 400 && error.status < 500 && !RETRIABLE_HTTP.has(error.status)
  return false
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function pickString(record: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value) return value
  }
  return undefined
}
function unwrap(body: unknown): Record<string, unknown> {
  const record = isRecord(body) ? body : {}
  // A job view has its own `result` (revision and digest). That is not an RPC envelope.
  const job = record.jobId !== undefined || record.job_id !== undefined || record.executionStatus !== undefined || record.delegationMirror !== undefined
  if (!job && isRecord(record.result)) return record.result
  if (!job && isRecord(record.data)) return record.data
  return record
}
/** Copy an L0 mirror. A non-L0 `status`, including `submission_unknown`, is dropped. */
export function sanitizeDelegationMirror(raw: Record<string, unknown>, now: string, fallbackJobId?: string): DelegationMirror | undefined {
  const jobId = pickString(raw, 'job_id') ?? fallbackJobId
  if (!jobId) return undefined
  const status = toL0ExecutionStatus(raw.status)
  const review = normalizeReview(raw.review_status)
  const mode = raw.lifecycle_mode === 'trial' || raw.lifecycle_mode === 'formal' ? raw.lifecycle_mode : undefined
  const count = raw.pending_proposal_count
  return {
    job_id: jobId,
    updated_at: pickString(raw, 'updated_at') ?? now,
    ...pickString(raw, 'attempt_id') ? { attempt_id: pickString(raw, 'attempt_id') } : {},
    ...pickString(raw, 'a2a_task_id') ? { a2a_task_id: pickString(raw, 'a2a_task_id') } : {},
    ...pickString(raw, 'session_id') ? { session_id: pickString(raw, 'session_id') } : {},
    ...pickString(raw, 'target_id') ? { target_id: pickString(raw, 'target_id') } : {},
    ...pickString(raw, 'role_id') ? { role_id: pickString(raw, 'role_id') } : {},
    ...mode ? { lifecycle_mode: mode } : {},
    ...status ? { status } : {},
    ...pickString(raw, 'result_revision') ? { result_revision: pickString(raw, 'result_revision') } : {},
    ...pickString(raw, 'result_digest') ? { result_digest: pickString(raw, 'result_digest') } : {},
    ...review ? { review_status: review } : {},
    ...pickString(raw, 'pending_approval_id') ? { pending_approval_id: pickString(raw, 'pending_approval_id') } : {},
    ...typeof count === 'number' ? { pending_proposal_count: count } : {},
  }
}
/** The most a compact Stage 1 receipt may carry, so a verbose worker cannot bloat an Assignment or a prompt. */
const OUTCOME_LIMIT = { id: 200, text: 400, path: 1000, label: 200, hint: 200, checks: 50, dimensions: 20, artifacts: 20, hints: 8, steps: 3 } as const
/** The top-level keys a Stage 1 outcome is read from. */
const OUTCOME_KEYS = ['atomicTaskReceipt', 'suggestedNextSteps', 'artifactLinks'] as const
/** Cut a string at `max` code points, marking the cut, so no field of a receipt can grow unbounded. */
function clip(value: string, max: number): string {
  const chars = Array.from(value)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : value
}
/** A value only when it is a usable `http(s)` URL, which is the only scheme a receipt may carry as a link. */
function httpUrl(value: string): string | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? value : undefined
  } catch { return undefined }
}
/** The record that carries the Stage 1 keys: the body itself, or the `result` / `data` envelope a gateway wraps it in. */
function outcomeRecord(record: Record<string, unknown>): Record<string, unknown> {
  if (OUTCOME_KEYS.some(key => record[key] !== undefined)) return record
  for (const nested of [record.result, record.data]) {
    if (isRecord(nested) && OUTCOME_KEYS.some(key => nested[key] !== undefined)) return nested
  }
  return record
}
/** One rubric dimension, or nothing when it names no id, name, score, pass or note. */
function parseRubricDimension(value: unknown): AtomicTaskRubricDimension | undefined {
  if (!isRecord(value)) return undefined
  const id = pickString(value, 'id'), name = pickString(value, 'name'), note = pickString(value, 'note')
  const dimension: AtomicTaskRubricDimension = {
    ...id ? { id: clip(id, OUTCOME_LIMIT.id) } : {},
    ...name ? { name: clip(name, OUTCOME_LIMIT.label) } : {},
    ...typeof value.score === 'number' && Number.isFinite(value.score) ? { score: value.score } : {},
    ...typeof value.pass === 'boolean' ? { pass: value.pass } : {},
    ...note ? { note: clip(note, OUTCOME_LIMIT.text) } : {},
  }
  return Object.keys(dimension).length ? dimension : undefined
}
/** The rubric of a receipt: its enforcement, a finite threshold, and its bounded dimensions. */
function parseRubric(value: unknown): AtomicTaskRubric | undefined {
  if (!isRecord(value)) return undefined
  const enforcement = pickString(value, 'enforcement')
  const dimensions = (Array.isArray(value.dimensions) ? value.dimensions : [])
    .flatMap(item => parseRubricDimension(item) ?? []).slice(0, OUTCOME_LIMIT.dimensions)
  const rubric: AtomicTaskRubric = {
    ...enforcement ? { enforcement: clip(enforcement, OUTCOME_LIMIT.label) } : {},
    ...typeof value.threshold === 'number' && Number.isFinite(value.threshold) ? { threshold: value.threshold } : {},
    ...dimensions.length ? { dimensions } : {},
  }
  return Object.keys(rubric).length ? rubric : undefined
}
/**
 * A compact atomic task receipt, or nothing when it is not one this deployment can trust: `schemaVersion` must be exactly
 * `1`, `ok` must be a boolean, and the id must be non-empty (the receipt's own `atomicTaskId`, else its `taskId`).
 */
function parseAtomicTaskReceipt(value: unknown): AtomicTaskReceipt | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.ok !== 'boolean') return undefined
  const atomicTaskId = pickString(value, 'atomicTaskId') ?? pickString(value, 'taskId')
  if (!atomicTaskId) return undefined
  const checks = (Array.isArray(value.checks) ? value.checks : []).flatMap((item): AtomicTaskCheck[] => {
    if (!isRecord(item)) return []
    const id = pickString(item, 'id'), detail = pickString(item, 'detail')
    if (!id || typeof item.ok !== 'boolean') return []
    return [{ id: clip(id, OUTCOME_LIMIT.id), ok: item.ok, ...detail ? { detail: clip(detail, OUTCOME_LIMIT.text) } : {} }]
  }).slice(0, OUTCOME_LIMIT.checks)
  const rubric = parseRubric(value.rubric)
  return { schemaVersion: 1, atomicTaskId: clip(atomicTaskId, OUTCOME_LIMIT.id), ok: value.ok, checks, ...rubric ? { rubric } : {} }
}
/** A string that names a URI scheme, such as `javascript:` or `data:`. Such a string is a link, never a local path. */
const URI_SCHEME = /^[a-z][a-z0-9+.-]+:/i
/**
 * A bounded list of artifact links: a bare string becomes a path or an `http(s)` URL, an object keeps its known fields.
 * A bare string that carries any other scheme (`javascript:`, `data:`, `vbscript:`, …) is dropped whole: an inert field
 * named `path` must never hold something that looks like a link.
 */
function parseArtifactLinks(value: unknown): ExecutionArtifactLink[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): ExecutionArtifactLink[] => {
    if (typeof item === 'string') {
      const text = item.trim()
      if (!text) return []
      const url = httpUrl(text)
      if (url) return [{ url: clip(url, OUTCOME_LIMIT.path) }]
      return URI_SCHEME.test(text) ? [] : [{ path: clip(text, OUTCOME_LIMIT.path) }]
    }
    if (!isRecord(item)) return []
    const rawUrl = pickString(item, 'url'), rawPath = pickString(item, 'path')
    const url = rawUrl ? httpUrl(rawUrl) : undefined
    if (!url && !rawPath) return []
    const label = pickString(item, 'label'), kind = pickString(item, 'kind')
    return [{
      ...label ? { label: clip(label, OUTCOME_LIMIT.label) } : {},
      ...rawPath ? { path: clip(rawPath, OUTCOME_LIMIT.path) } : {},
      ...url ? { url: clip(url, OUTCOME_LIMIT.path) } : {},
      ...kind ? { kind: clip(kind, OUTCOME_LIMIT.label) } : {},
    }]
  }).slice(0, OUTCOME_LIMIT.artifacts)
}
/** Suggested next steps, bounded to three, each with its task id, optional timing and input hints. */
function parseSuggestedNextSteps(value: unknown): SuggestedNextStep[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): SuggestedNextStep[] => {
    if (!isRecord(item)) return []
    const taskId = pickString(item, 'taskId'), when = pickString(item, 'when')
    if (!taskId) return []
    const hints = (Array.isArray(item.inputsHint) ? item.inputsHint : []).flatMap((hint): string[] => {
      const text = typeof hint === 'string' ? hint.trim() : ''
      return text ? [clip(text, OUTCOME_LIMIT.hint)] : []
    }).slice(0, OUTCOME_LIMIT.hints)
    return [{ taskId: clip(taskId, OUTCOME_LIMIT.id), ...when ? { when: clip(when, OUTCOME_LIMIT.label) } : {}, ...hints.length ? { inputsHint: hints } : {} }]
  }).slice(0, OUTCOME_LIMIT.steps)
}
/**
 * Sanitize the compact Stage 1 outcome a gateway reported. Pure: it reads a record and returns only what it can trust,
 * never throwing and never mutating its input.
 *
 * The consumer-side hard invariant: a suggested next step is surfaced only for `status === 'completed'` with
 * `atomicTaskReceipt.ok === true`. When a receipt or suggested steps were present but that invariant does not hold, the
 * outcome carries `suggestedNextSteps: []`, so no consumer can ever offer a step from a failed or unfinished execution.
 */
export function parseExecutionOutcome(record: Record<string, unknown>, status: ExecutionStatus | undefined): ExecutionOutcome | undefined {
  const source = outcomeRecord(record)
  const hasReceipt = source.atomicTaskReceipt !== undefined
  const hasSteps = source.suggestedNextSteps !== undefined
  const receipt = parseAtomicTaskReceipt(source.atomicTaskReceipt)
  const artifactLinks = parseArtifactLinks(source.artifactLinks)
  const allowed = status === 'completed' && receipt?.ok === true
  const suggestedNextSteps = allowed ? parseSuggestedNextSteps(source.suggestedNextSteps) : []
  const outcome: ExecutionOutcome = {
    ...receipt ? { atomicTaskReceipt: receipt } : {},
    ...(allowed ? suggestedNextSteps.length > 0 : hasReceipt || hasSteps) ? { suggestedNextSteps } : {},
    ...artifactLinks.length ? { artifactLinks } : {},
  }
  return Object.keys(outcome).length ? outcome : undefined
}

/** The record a gateway execution answer carries, and the Stage 1 outcome read from it. */
export interface ExecutionOutcomeResponse {
  /** The record both the status and the outcome were read from. */
  record?: Record<string, unknown>
  /** The L0 status of that record, or the caller's fallback when it names none. */
  status?: ExecutionStatus
  outcome?: ExecutionOutcome
}
/**
 * Read one gateway execution answer as a status and a compact Stage 1 outcome, from the same record.
 *
 * The record is the body itself, or the `result` / `data` envelope the gateway nests the job in. The status is the job
 * view's when the body carries one, else the status of the very record the receipt came from. A caller therefore cannot read
 * the receipt out of a nested envelope while reading the status off an outer object that has none, which would fall back to a
 * stale `completed` and open the gate for a job that is live, or failed. `fallbackStatus` is what the caller already knows,
 * such as the stored mirror's L0 status; it is only used once the record names no status at all.
 */
export function parseExecutionOutcomeFromResponse(raw: unknown, fallbackStatus?: ExecutionStatus): ExecutionOutcomeResponse {
  if (!isRecord(raw)) return { ...fallbackStatus ? { status: fallbackStatus } : {} }
  const outer = unwrap(raw)
  const source = outcomeRecord(outer)
  const status = toL0ExecutionStatus(outer.executionStatus ?? outer.status)
    ?? toL0ExecutionStatus(source.executionStatus ?? source.status) ?? fallbackStatus
  const outcome = parseExecutionOutcome(source, status)
  return { record: source, ...status ? { status } : {}, ...outcome ? { outcome } : {} }
}

/** Bounds for one pending process request, so a chatty gateway cannot bloat an Assignment or the panel. */
const PENDING_LIMIT = { requests: 16, questions: 16, options: 16, id: 200, text: 1000, prompt: 2000, label: 300, description: 500,
  time: 100 } as const
/** Array fields a gateway may carry open process requests in. */
const PROCESS_REQUEST_LISTS = ['pendingRequests', 'pending_requests', 'pendingProcessRequests', 'requests', 'approvals', 'pending_approvals'] as const
/** Singular fields `1acp@1.1.29` emits at the top level of `execution_get`; `null` is an explicit "none pending". */
const PROCESS_REQUEST_SINGULAR = ['pendingProcessRequest', 'pending_process_request'] as const
/** Count fields a gateway may use to confirm there is nothing pending. */
const PROCESS_REQUEST_COUNTS = ['pendingProcessRequestCount', 'pending_process_request_count', 'pending_request_count'] as const
/**
 * Statuses that close a process request. `canceled` is the protocol spelling (one l); `cancelled` is accepted so an older
 * receipt is not read as open. `abandoned` and `already_decided` are terminal outcomes too.
 */
const CLOSED_PROCESS_STATUS = new Set(['resolved', 'rejected', 'accepted', 'canceled', 'cancelled', 'abandoned', 'already_decided'])
/** Timestamps that make a request closed even when it names no status. */
const CLOSED_PROCESS_FIELDS = ['answeredAt', 'answered_at', 'decidedAt', 'decided_at', 'resolvedAt', 'resolved_at'] as const
/** The record that carries process-request signals: the body itself, or the `result` / `data` envelope a gateway wraps it in. */
function processRecord(record: Record<string, unknown>): Record<string, unknown> {
  const carries = (row: Record<string, unknown>) => [...PROCESS_REQUEST_LISTS, ...PROCESS_REQUEST_SINGULAR, ...PROCESS_REQUEST_COUNTS]
    .some(key => row[key] !== undefined)
  if (carries(record)) return record
  for (const nested of [record.result, record.data]) if (isRecord(nested) && carries(nested)) return nested
  return record
}
/** One question option, or nothing when it names no label. */
function parseQuestionOption(value: unknown): ProcessQuestionOption | undefined {
  if (!isRecord(value)) return undefined
  const label = pickString(value, 'label', 'text', 'title', 'value')
  if (!label?.trim()) return undefined
  const description = pickString(value, 'description', 'detail', 'hint')
  return { label: clip(label.trim(), PENDING_LIMIT.label), ...description ? { description: clip(description.trim(), PENDING_LIMIT.description) } : {} }
}
function parseQuestionOptions(value: unknown): ProcessQuestionOption[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => parseQuestionOption(item) ?? []).slice(0, PENDING_LIMIT.options)
}
/** One structured question, or nothing when it names no id or no question text. */
function parseProcessQuestion(value: unknown): ProcessQuestionItem | undefined {
  if (!isRecord(value)) return undefined
  const id = pickString(value, 'id', 'questionId', 'question_id')
  const question = pickString(value, 'question', 'text', 'prompt', 'title')
  if (!id?.trim() || !question?.trim()) return undefined
  const header = pickString(value, 'header', 'label')
  const options = parseQuestionOptions(value.options)
  const multiSelect = value.multiSelect === true || value.multi_select === true || value.multiple === true || value.allowMultiple === true
  return { id: clip(id.trim(), PENDING_LIMIT.id), question: clip(question.trim(), PENDING_LIMIT.text),
    ...header ? { header: clip(header.trim(), PENDING_LIMIT.label) } : {},
    ...options.length ? { options } : {}, ...multiSelect ? { multiSelect: true } : {} }
}
/**
 * Read the open process requests a gateway reported. Pure: it reads a record (or a bare array of rows), never throws and
 * never mutates its input.
 *
 * The three-valued result is deliberate:
 * - a non-empty list means those requests are pending, deduplicated by request id and bounded; a concrete row is the more
 *   specific signal, so it wins over an explicit zero count in the same payload;
 * - `[]` means the gateway confirmed there is nothing pending (an array field is present but yields no open item, a singular
 *   field is `null`, a count is `0`, or the L0 status is terminal), so a stored list must be cleared;
 * - `undefined` means a quiet poll that omitted every signal on a non-terminal status, so the stored list must be kept.
 *
 * `sourceJobId` and `attemptId` are preserved from the row first and the caller's fallbacks second: that is how a child
 * job's question survives the multi-hop bubble-up and stays bound to the attempt that asked it.
 */
export function parsePendingProcessRequests(raw: unknown, fallbackJobId?: string, fallbackAttemptId?: string): PendingProcessRequest[] | undefined {
  // `execution_process_requests` may answer with the rows themselves; an empty list is still an explicit "none pending".
  if (Array.isArray(raw)) return pendingRequestsFrom(raw, fallbackJobId, fallbackAttemptId)
  if (!isRecord(raw)) return undefined
  const outer = unwrap(raw)
  const record = processRecord(outer)
  const status = toL0ExecutionStatus(outer.executionStatus ?? outer.status)
    ?? toL0ExecutionStatus(record.executionStatus ?? record.status)
  // A terminal job has nothing left to ask, whatever an older payload still carries.
  if (status === 'completed' || status === 'failed' || status === 'canceled') return []
  const rows: Record<string, unknown>[] = []
  let sawList = false
  for (const key of PROCESS_REQUEST_LISTS) {
    const list = record[key]
    if (list === undefined) continue
    sawList = true
    if (Array.isArray(list)) for (const item of list) if (isRecord(item)) rows.push(item)
  }
  let sawSingular = false
  for (const key of PROCESS_REQUEST_SINGULAR) {
    const value = record[key]
    if (value === undefined) continue
    sawSingular = true
    if (isRecord(value)) rows.push(value)
  }
  const counts = PROCESS_REQUEST_COUNTS.map(key => record[key]).filter((value): value is number => typeof value === 'number')
  const hasSignal = sawList || sawSingular || counts.length > 0
  if (!hasSignal) return undefined
  // The concrete list is the more specific signal, so it is read first: a payload carrying both a request row and a stale
  // zero count still asks the person, instead of throwing the only evidence away.
  const requests = pendingRequestsFrom(rows, fallbackJobId, fallbackAttemptId)
  if (requests.length) return requests
  // No rows to read and a zero count is the gateway saying nothing waits, even when it sent no list.
  if (counts.some(value => value === 0)) return []
  // A list or singular field that yields no open request is an explicit "none pending"; a positive count without details
  // is not enough to clear what is stored, so it stays a quiet poll.
  if (sawList || sawSingular) return []
  return undefined
}
/** Sanitize, deduplicate and bound the request rows of one payload, preserving their order. */
function pendingRequestsFrom(rows: readonly unknown[], fallbackJobId?: string, fallbackAttemptId?: string): PendingProcessRequest[] {
  const requests: PendingProcessRequest[] = []
  const seen = new Set<string>()
  for (const item of rows) {
    if (!isRecord(item)) continue
    const request = parsePendingRequest(item, fallbackJobId, fallbackAttemptId)
    if (!request || seen.has(request.requestId)) continue
    seen.add(request.requestId)
    requests.push(request)
    if (requests.length >= PENDING_LIMIT.requests) break
  }
  return requests
}
/** One row as a pending request, or nothing when it is closed, names no id, or is not a process request at all. */
function parsePendingRequest(row: Record<string, unknown>, fallbackJobId?: string, fallbackAttemptId?: string): PendingProcessRequest | undefined {
  const requestId = pickString(row, 'requestId', 'request_id', 'id', 'approvalId', 'approval_id')
  if (!requestId?.trim()) return undefined
  const status = pickString(row, 'status', 'state')
  if (status && CLOSED_PROCESS_STATUS.has(status)) return undefined
  if (row.open === false || CLOSED_PROCESS_FIELDS.some(key => row[key] !== undefined)) return undefined
  const questions = (Array.isArray(row.questions) ? row.questions : []).flatMap(item => parseProcessQuestion(item) ?? [])
    .slice(0, PENDING_LIMIT.questions)
  const rawKind = pickString(row, 'kind', 'proposal_kind', 'request_kind', 'type')
  // A named but unknown kind is a governance proposal or another domain's record, never a process request.
  if (rawKind && !(PROCESS_REQUEST_KINDS as readonly string[]).includes(rawKind)) return undefined
  const prompt = pickString(row, 'prompt', 'message', 'text')
  const summary = pickString(row, 'summary', 'description', 'body')
  // A row that names no kind but carries human-facing text is a question in every realistic shape, so it defaults to the
  // human-only `question` and is never handed to a Coach; only a bare row with nothing to read stays a `permission`.
  const kind = (rawKind as ProcessRequestKind | undefined)
    ?? (questions.length || prompt || summary ? 'question' : 'permission')
  const sourceJobId = pickString(row, 'sourceJobId', 'source_job_id', 'jobId', 'job_id') ?? fallbackJobId
  const attemptId = pickString(row, 'attemptId', 'attempt_id') ?? fallbackAttemptId
  const createdAt = pickString(row, 'createdAt', 'created_at', 'requestedAt', 'requested_at')
  const options = parseQuestionOptions(row.options)
  return { requestId: clip(requestId.trim(), PENDING_LIMIT.id), kind,
    ...sourceJobId ? { sourceJobId: clip(sourceJobId, PENDING_LIMIT.id) } : {},
    ...attemptId ? { attemptId: clip(attemptId, PENDING_LIMIT.id) } : {},
    ...prompt ? { prompt: clip(prompt.trim(), PENDING_LIMIT.prompt) } : {},
    ...summary ? { summary: clip(summary.trim(), PENDING_LIMIT.prompt) } : {},
    ...createdAt ? { createdAt: clip(createdAt, PENDING_LIMIT.time) } : {},
    ...questions.length ? { questions } : {},
    ...options.length ? { options } : {} }
}
/** The question a person reads for the pending requests: a `question` kind first, then its prompt or summary, plus a count. */
function pendingRequestQuestion(requests: readonly PendingProcessRequest[]): string | undefined {
  if (!requests.length) return undefined
  const first = [...requests].sort((left, right) => (left.kind === 'question' ? 0 : 1) - (right.kind === 'question' ? 0 : 1))[0]!
  const text = (first.questions?.[0]?.question ?? first.prompt ?? first.summary)?.trim()
  if (!text) return undefined
  const total = requests.reduce((sum, request) => sum + (request.questions?.length || 1), 0)
  return total > 1 ? `${text} (+${total - 1} more)` : text
}
/** Whether two pending-request lists say the same thing, so a quiet poll never writes the Assignment again for nothing. */
export function samePendingRequests(left: readonly PendingProcessRequest[] | undefined, right: readonly PendingProcessRequest[] | undefined): boolean {
  return sameValue(left ?? [], right ?? [])
}

/**
 * Read a gateway JSON body. Real fields win: `executionStatus`, `businessAcceptance`, `result`, then `delegationMirror`.
 * A mirror review is used only when it names the same frozen revision and digest as the body, so a stale `accepted`
 * cannot mark a newer result ready.
 */
export function gatewayRun(body: unknown, fallbackJobId?: string, now = new Date().toISOString()): GatewayRun {
  const record = unwrap(body)
  const ref = isRecord(record.backendRunRef) ? record.backendRunRef : isRecord(record.backend_run_ref) ? record.backend_run_ref : undefined
  const acceptance = isRecord(record.businessAcceptance) ? record.businessAcceptance : undefined
  const result = isRecord(record.result) ? record.result : undefined
  const proposals = Array.isArray(record.proposals) ? record.proposals.flatMap(item => isRecord(item) ? [{ kind: pickString(item, 'kind') ?? null }] : []) : undefined
  const count = record.pendingProposalCount ?? record.pending_proposal_count
  const rawStatus = record.executionStatus ?? record.status
  const status = toL0ExecutionStatus(rawStatus)
  const outcome = parseExecutionOutcome(record, status)
  const jobId = pickString(record, 'jobId', 'job_id') ?? fallbackJobId
  if (!jobId) throw new GatewayProtocolError('a2a-gateway returned no job id')
  const rawMirror = isRecord(record.delegationMirror) ? record.delegationMirror : undefined
  const mirror = isRecord(rawMirror) ? sanitizeDelegationMirror(rawMirror, now, jobId) : undefined
  const reviewNote = pickString(acceptance, 'reviewNote', 'review_note') ?? pickString(record, 'review_note', 'reviewNote') ?? (rawMirror ? pickString(rawMirror, 'review_note') : undefined)
  const reviewedAt = pickString(acceptance, 'reviewedAt', 'reviewed_at') ?? pickString(record, 'reviewed_at', 'reviewedAt') ?? (rawMirror ? pickString(rawMirror, 'reviewed_at') : undefined)
  const reviewer = pickString(acceptance, 'reviewer') ?? pickString(record, 'reviewer') ?? (rawMirror ? pickString(rawMirror, 'reviewer') : undefined)
  const revision = pickString(result, 'resultRevision') ?? pickString(record, 'resultRevision', 'result_revision') ?? mirror?.result_revision
  const digest = pickString(result, 'resultDigest') ?? pickString(record, 'resultDigest', 'result_digest') ?? mirror?.result_digest
  const mirrorMatches = !!mirror?.review_status && (!revision || mirror.result_revision === revision) && (!digest || mirror.result_digest === digest)
  const review = normalizeReview(acceptance?.reviewStatus ?? record.review_status ?? record.reviewStatus ?? (mirrorMatches ? mirror?.review_status : undefined))
  const attemptId = pickString(record, 'attemptId', 'attempt_id') ?? mirror?.attempt_id ?? undefined
  const pendingRequests = parsePendingProcessRequests(record, jobId, attemptId)
  return {
    jobId,
    ...attemptId ? { attemptId } : {},
    ...pickString(ref, 'taskId') ?? pickString(record, 'a2aTaskId', 'a2a_task_id')
      ? { a2aTaskId: pickString(ref, 'taskId') ?? pickString(record, 'a2aTaskId', 'a2a_task_id') } : {},
    ...pickString(ref, 'sessionId', 'session_id') ?? pickString(record, 'sessionId', 'session_id')
      ? { sessionId: pickString(ref, 'sessionId', 'session_id') ?? pickString(record, 'sessionId', 'session_id') } : {},
    submissionUnknown: submissionUnknown(record.submissionStatus),
    ...mirror ? { delegationMirror: mirror } : {},
    snapshot: {
      ...status ? { status } : {},
      ...review ? { review_status: review } : {},
      ...reviewNote ? { review_note: reviewNote } : {},
      ...reviewedAt ? { reviewed_at: reviewedAt } : {},
      ...reviewer ? { reviewer } : {},
      ...revision ? { result_revision: revision } : {},
      ...digest ? { result_digest: digest } : {},
      ...pickString(record, 'pendingApprovalId', 'pending_approval_id') ? { pending_approval_id: pickString(record, 'pendingApprovalId', 'pending_approval_id') } : {},
      ...typeof count === 'number' ? { pending_proposal_count: count } : {},
      ...proposals ? { proposals } : {},
      ...record.escalated === true ? { escalated: true } : {},
      ...record.escalated_to_human === true || record.escalatedToHuman === true ? { escalated_to_human: true } : {},
      ...pickString(record, 'requires_user_action', 'requiresUserAction') ? { requires_user_action: pickString(record, 'requires_user_action', 'requiresUserAction') } : {},
      ...pickString(record, 'summary') ?? pickString(record, 'resultSummary') ? { summary: pickString(record, 'summary') ?? pickString(record, 'resultSummary') } : {},
      ...outcome ? { outcome } : {},
      ...pendingRequests !== undefined ? { pending_requests: pendingRequests } : {},
    },
  }
}
/**
 * The error a gateway answer stands for, or `undefined` when it is a usable answer: parameters this client's caller cannot
 * send to a `.strict()` gateway, a refused request (an `error` body on any status, including `2xx`), or a non-`2xx` status.
 * A `2xx` whose body names an `error` is a rejection, not something a retry may clear.
 */
function gatewayFailure(response: Response, body: unknown, method: string): Error | undefined {
  const message = isRecord(body) && typeof body.error === 'string' ? body.error : ''
  if (message === 'Invalid method parameters') return new InvalidGatewayParameters()
  if (!response.ok) return new GatewayHttpError(response.status, message || `a2a-gateway ${method} failed: ${response.status}`)
  if (message) return new GatewayRejectionError(`a2a-gateway ${method} was refused: ${message}`)
  return undefined
}
/**
 * Whether a Workbench answer body names an idempotent `already_decided` outcome. The live gateway reports it either as a
 * `status`/`code`, or inside an `error` string, and may use HTTP 200 or 409; all of them mean the request is settled.
 */
function alreadyDecidedAnswer(status: number, body: unknown): boolean {
  if (status !== 200 && status !== 409) return false
  if (!isRecord(body)) return false
  const signals = [body.status, body.code, body.error, body.message, body.reason]
  return signals.some(value => typeof value === 'string' && value.includes('already_decided'))
}
/**
 * POST `{baseUrl}/invoke` with `{ method, params }` and no `service_id`. Defaults to `http://127.0.0.1:36814`.
 * `execution_get` sends `includeDelegationMirror: true` first and, if that gateway is still `.strict()` on the 1.1.4
 * shape, retries once without it.
 *
 * `workbenchToken` (or `A2A_WORKBENCH_TOKEN` in the environment) is the optional Workbench bearer token. It is only attached
 * to {@link A2AGatewayClient.answerProcessRequest}: a human answer is a page relay, never an `execution_process_answer` RPC.
 */
export function createLoopbackGateway(options: { baseUrl?: string; fetch?: typeof fetch; signal?: () => AbortSignal | undefined
  workbenchToken?: string } = {}): A2AGatewayClient {
  const baseUrl = (options.baseUrl ?? A2A_GATEWAY_URL).replace(/\/$/, '')
  const workbenchToken = options.workbenchToken?.trim() || process.env.A2A_WORKBENCH_TOKEN?.trim() || ''
  const fetchImpl = options.fetch ?? globalThis.fetch
  const post = async (method: string, params: unknown, fallbackJobId?: string): Promise<GatewayRun> => {
    const response = await fetchImpl(`${baseUrl}/invoke`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, params }),
      ...options.signal?.() ? { signal: options.signal() } : {},
    })
    const body = await response.json().catch(() => ({})) as unknown
    const failure = gatewayFailure(response, body, method)
    if (failure) throw failure
    return gatewayRun(body, fallbackJobId)
  }
  return {
    execution_submit: request => post('execution_submit', request),
    execution_continue: request => post('execution_continue', request, request.jobId),
    async execution_get(request) {
      try { return await post('execution_get', { ...request, includeDelegationMirror: true }, request.jobId) }
      catch (error) {
        if (!(error instanceof InvalidGatewayParameters)) throw error
        return post('execution_get', request, request.jobId)
      }
    },
    async execution_cancel(request) {
      const method = 'execution_cancel'
      const response = await fetchImpl(`${baseUrl}/invoke`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, params: request }),
        ...options.signal?.() ? { signal: options.signal() } : {},
      })
      const body = await response.json().catch(() => ({})) as unknown
      const failure = gatewayFailure(response, body, method)
      if (failure) throw failure
    },
    async execution_target_get(request) {
      const method = 'execution_target_get'
      const response = await fetchImpl(`${baseUrl}/invoke`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, params: request }),
        ...options.signal?.() ? { signal: options.signal() } : {},
      })
      const body = await response.json().catch(() => ({})) as unknown
      const failure = gatewayFailure(response, body, method)
      if (failure) throw failure
      return body
    },
    /**
     * The trusted same-origin page relay. It posts a person's answer to the Workbench answers route, never to
     * `execution_process_answer` (whose contract forbids a human verdict), and treats `already_decided` as success.
     */
    async answerProcessRequest(request) {
      const url = `${baseUrl}/workbench/tasks/${encodeURIComponent(request.sourceJobId)}`
        + `/process-requests/${encodeURIComponent(request.requestId)}/answers`
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...workbenchToken ? { authorization: `Bearer ${workbenchToken}` } : {} },
        body: JSON.stringify({
          clientRequestId: request.clientRequestId ?? `sa-answer-${randomUUID()}`,
          outcome: request.outcome,
          ...request.answers ? { answers: request.answers } : {},
          ...request.note ? { note: request.note } : {},
          // The exact human-only contract: never `human`, never a coach or agent actor.
          decidedBy: { kind: 'person' },
          ...request.expectedAttemptId ? { expectedAttemptId: request.expectedAttemptId } : {},
        }),
        ...options.signal?.() ? { signal: options.signal() } : {},
      })
      const body = await response.json().catch(() => ({})) as unknown
      if (alreadyDecidedAnswer(response.status, body)) return { ok: true, alreadyDecided: true, requestId: request.requestId }
      if (!response.ok) {
        const message = isRecord(body) && typeof body.error === 'string' ? body.error : ''
        throw new GatewayHttpError(response.status, message || `a2a-gateway workbench answer failed: ${response.status}`)
      }
      return { ok: true, alreadyDecided: false, requestId: request.requestId }
    },
    // The same trusted relay under the name the route contract uses.
    async workbenchAnswerProcessRequest(request) { return this.answerProcessRequest!(request) },
  }
}

/**
 * Whether a gateway target payload describes a fixed-role target (`kind === 'resident_agent'` or a non-empty `binding.agentFile`).
 * Handles direct target objects, `{ target: ... }`, and `{ result | data: ... }` envelopes safely.
 */
export function isFixedRoleTarget(raw: unknown): boolean {
  if (!isRecord(raw)) return false
  const hasTargetKey = raw.targetId !== undefined || raw.kind !== undefined || raw.target !== undefined || raw.binding !== undefined
  const outer = !hasTargetKey && isRecord(raw.result) ? raw.result
    : !hasTargetKey && isRecord(raw.data) ? raw.data
      : raw
  const target = isRecord(outer.target) ? outer.target : outer
  if (target.kind === 'resident_agent') return true
  const binding = isRecord(target.binding) ? target.binding : undefined
  return typeof binding?.agentFile === 'string' && binding.agentFile.trim().length > 0
}

function workText(ticket: Ticket): string {
  const input = [...ticket.inputs].reverse().find(item => item.kind === 'text' || item.kind === 'note')
  if (input && (input.kind === 'text' || input.kind === 'note')) return input.text
  return ticket.execution?.assignment || ticket.title
}
function inputText(ticket: Ticket, inputId: string): string | undefined {
  const input = ticket.inputs.find(item => item.id === inputId)
  if (!input) return undefined
  if (input.kind === 'text' || input.kind === 'note') return input.text
  if (input.kind === 'trigger') return input.note
  return input.kind
}
/** A trimmed `acpRoleId` that names a gateway target instead of a plain ACP role: any value containing `:`. */
export const isGatewayTargetId = (value: string | undefined): boolean => !!value?.trim().includes(':')
/**
 * The delegation spec on a team mandate, with the delegator's ACP role when the spec names none. A prefixed
 * `acpRoleId` names a gateway target: it becomes `targetId` unless a spec target wins, and never leaks into `roleId`.
 */
export function delegationOf(ticket: Ticket, superagent: (id: string) => Pick<Superagent, 'acpRoleId'> | undefined): ResolvedDelegation {
  const basis = ticket.mandate.basis
  const spec = basis.via === 'team' ? basis.a2a : undefined
  const delegator = basis.via === 'team' ? basis.delegator : undefined
  const inherited = delegator ? superagent(delegator)?.acpRoleId : undefined
  const inheritedTarget = inherited && isGatewayTargetId(inherited) ? inherited.trim() : undefined
  const roleId = spec?.roleId ?? (inheritedTarget ? undefined : inherited)
  const targetId = spec?.targetId ?? inheritedTarget
  return {
    ...spec?.mode ? { mode: spec.mode } : {},
    ...roleId ? { roleId } : {},
    ...targetId ? { targetId } : {},
    ...spec?.checks?.length ? { checks: [...spec.checks] } : {},
    ...spec?.outputs?.length ? { outputs: [...spec.outputs] } : {},
    ...spec?.peerJobId ? { peerJobId: spec.peerJobId } : {},
    ...spec?.caseId ? { caseId: spec.caseId } : {},
    ...spec?.replacesJobId ? { replacesJobId: spec.replacesJobId } : {},
    ...spec?.cwd ? { cwd: spec.cwd } : {},
    ...spec?.sandboxMode ? { sandboxMode: spec.sandboxMode } : {},
    ...spec?.atomicTaskId ? { atomicTaskId: spec.atomicTaskId } : {},
    ...spec?.skillPack ? { skillPack: Array.isArray(spec.skillPack) ? [...spec.skillPack] : spec.skillPack } : {},
  }
}
function previousAssignment(ticket: Ticket, assignmentId: string): Assignment | undefined {
  return [...ticket.assignments].reverse().find(item => item.id !== assignmentId && item.delegation?.job_id)
}
/**
 * Build the snake_case mirror. A gateway `delegationMirror` wins; its `status` is still only an L0 value.
 * A snapshot result that the mirror lacks or lags is copied on. A verdict is copied whenever the gateway reports one,
 * even when the frozen result has not moved: a real `accepted` or `changes_requested` must not disappear from the
 * stored mirror. Only a newer result with no verdict clears the older one. Review metadata travels with the verdict.
 */
const REVIEW_META = ['review_note', 'reviewed_at', 'reviewer'] as const
function carryReviewMeta(mirror: DelegationMirror, snapshot: ExecutionSnapshot): void {
  const extras = mirror as DelegationMirror & Record<string, unknown>
  for (const field of REVIEW_META) {
    const value = snapshot[field]
    if (value) extras[field] = value
  }
}
export function mirrorFrom(jobId: string, attemptId: string | undefined, run: GatewayRun, spec: ResolvedDelegation, now: string, previous?: DelegationMirror): DelegationMirror {
  if (run.delegationMirror) {
    const mirrored = { ...run.delegationMirror }
    if (!mirrored.session_id && run.sessionId) mirrored.session_id = run.sessionId
    // The same attempt-preservation rule applies when the gateway mirror is the answer: a same-job response that omits
    // `attempt_id` must not orphan the outcome bound to the attempt it was reported for.
    const sameJobAttempt = previous?.job_id === jobId ? previous.attempt_id ?? undefined : undefined
    if (!mirrored.attempt_id && (attemptId ?? run.attemptId ?? sameJobAttempt)) {
      mirrored.attempt_id = attemptId ?? run.attemptId ?? sameJobAttempt
    }
    if (!mirrored.a2a_task_id && run.a2aTaskId) mirrored.a2a_task_id = run.a2aTaskId
    const nextRevision = run.snapshot.result_revision || undefined
    const nextDigest = run.snapshot.result_digest || undefined
    const revisionMoved = !!nextRevision && mirrored.result_revision !== nextRevision
    const digestMoved = !!nextDigest && mirrored.result_digest !== nextDigest
    if (revisionMoved) mirrored.result_revision = nextRevision
    if (digestMoved) mirrored.result_digest = nextDigest
    const nextReview = normalizeReview(run.snapshot.review_status)
    const currentReview = normalizeReview(mirrored.review_status)
    // A terminal verdict stays until a new frozen result supersedes it; a pending heartbeat never overwrites it.
    if (nextReview && (nextReview !== 'pending' || !currentReview || currentReview === 'pending')) mirrored.review_status = nextReview
    else if (!nextReview && (revisionMoved || digestMoved)) delete mirrored.review_status
    carryReviewMeta(mirrored, run.snapshot)
    return mirrored
  }
  const session = run.sessionId ?? (typeof previous?.session_id === 'string' ? previous.session_id : undefined)
  const review = run.snapshot.review_status ?? undefined
  // A continue/submit answer that omits `attemptId` must not clear the attempt of the same job: the stored outcome is bound
  // to it, and dropping it here would make a still-valid receipt look like a previous attempt's. (PR 22 CR R2.)
  const attempt = attemptId ?? run.attemptId ?? (previous?.job_id === jobId ? previous.attempt_id ?? undefined : undefined)
  const fallback: DelegationMirror = {
    job_id: jobId,
    ...attempt ? { attempt_id: attempt } : {},
    ...run.a2aTaskId ? { a2a_task_id: run.a2aTaskId } : previous?.a2a_task_id ? { a2a_task_id: previous.a2a_task_id } : {},
    ...session ? { session_id: session } : {},
    ...spec.targetId ? { target_id: spec.targetId } : previous?.target_id ? { target_id: previous.target_id } : {},
    ...spec.roleId ? { role_id: spec.roleId } : previous?.role_id ? { role_id: previous.role_id } : {},
    lifecycle_mode: spec.mode ?? previous?.lifecycle_mode ?? 'trial',
    ...run.snapshot.status ? { status: run.snapshot.status } : {},
    ...run.snapshot.result_revision ? { result_revision: run.snapshot.result_revision } : previous?.result_revision ? { result_revision: previous.result_revision } : {},
    ...run.snapshot.result_digest ? { result_digest: run.snapshot.result_digest } : previous?.result_digest ? { result_digest: previous.result_digest } : {},
    ...review ? { review_status: review } : {},
    ...run.snapshot.pending_approval_id ? { pending_approval_id: run.snapshot.pending_approval_id } : {},
    ...typeof run.snapshot.pending_proposal_count === 'number' ? { pending_proposal_count: run.snapshot.pending_proposal_count } : {},
    updated_at: now,
  }
  carryReviewMeta(fallback, run.snapshot)
  return fallback
}
/**
 * Bind a compact Stage 1 outcome to the job and attempt that reported it, so a later poll can tell whether it still
 * describes the current attempt. The mirror's ids are the authority: an outcome never names its own.
 */
function bindOutcome(outcome: ExecutionOutcome, mirror: DelegationMirror): ExecutionOutcome {
  return { ...outcome, jobId: mirror.job_id, ...mirror.attempt_id ? { attemptId: mirror.attempt_id } : {} }
}
/** Same mirror aside from `updated_at`, which a quiet poll refreshes on every read. */
function mirrorUnchanged(previous: DelegationMirror | undefined, next: DelegationMirror): boolean {
  if (!previous) return false
  const left = { ...previous } as Record<string, unknown>
  const right = { ...next } as Record<string, unknown>
  delete left.updated_at
  delete right.updated_at
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) if (!Object.is(left[key], right[key])) return false
  return true
}
/** Whether two compact Stage 1 outcomes say the same thing, so a quiet poll never writes the mirror again for nothing. */
function sameOutcome(left: ExecutionOutcome | undefined, right: ExecutionOutcome | undefined): boolean {
  return sameValue(left, right)
}
function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((item, index) => sameValue(item, right[index]))
  }
  if (!isRecord(left) || !isRecord(right)) return false
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) if (!sameValue(left[key], right[key])) return false
  return true
}
/**
 * A compact suffix for a Report summary built from the Stage 1 outcome: the gate verdict, the atomic task id and how many
 * checks passed, how many artifacts there are, and up to three suggested task ids, but only for a completed execution
 * whose atomic task passed. It never carries logs, artifact bodies or a suggestion the invariant forbids.
 */
function outcomeSuffix(outcome: ExecutionOutcome | undefined, status: ExecutionStatus | undefined): string {
  if (!outcome) return ''
  const parts: string[] = []
  const receipt = outcome.atomicTaskReceipt
  if (receipt) {
    const passed = receipt.checks.filter(check => check.ok).length
    parts.push(`atomic task ${receipt.ok ? 'PASS' : 'FAIL'} ${receipt.atomicTaskId} (${passed}/${receipt.checks.length} checks)`)
  }
  if (outcome.artifactLinks?.length) {
    parts.push(`${outcome.artifactLinks.length} artifact${outcome.artifactLinks.length === 1 ? '' : 's'}`)
  }
  if (status === 'completed' && receipt?.ok === true) {
    const steps = (outcome.suggestedNextSteps ?? []).slice(0, 3).map(step => step.taskId).filter(Boolean)
    if (steps.length) parts.push(`next: ${steps.join(', ')}`)
  }
  return parts.length ? ` · ${parts.join(' · ')}` : ''
}

const TARGET_CACHE_TTL_MS = 60_000

/**
 * Runs every Ticket's Assignment on the a2a-gateway. Launch and delivery are effects; `stop` cancels after commit, except
 * for work its Ticket already accepted. `resume` reads each running A2A job with `execution_get` and never interrupts one;
 * the only Assignment it interrupts is a historical `dsh` one, which this executor never ran and which would otherwise stay
 * `working` forever.
 */
export class A2AExecutor {
  private tail: Promise<void> = Promise.resolve()
  /** Set only when `pollIntervalMs > 0`. `shutdown` and `dispose` both clear it. */
  private pollTimer?: ReturnType<typeof setInterval>
  /** A poll that is still reading the gateway. The next tick waits instead of overlapping it. */
  private pollInFlight = false
  /** Per-targetId cache of fixed-role status with a short TTL. Errors are never cached; cleared on `dispose()`. */
  private readonly targetRoleCache = new Map<string, { fixedRole: boolean; expiresAt: number }>()
  constructor(private readonly host: A2AExecutorHost) {
    host.effects.handle('a2a-launch', payload => this.launch(payload), { limit: () => host.paused() ? 0 : 4, retry: [5000, 300_000] })
    host.effects.handle('a2a-delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }
  /** A remote delegation has no local directory. */
  prepare(ticket: Ticket, _outcome?: unknown): Ticket { return ticket }
  /** A remote delegation has no local directory. */
  prepareDelegated(ticket: Ticket, _delegation?: unknown): Ticket { return ticket }
  /**
   * Freeze a new Assignment onto the A2A executor and queue its launch. A pinned executor is never moved again, so a
   * reconciliation after a restart and every view agree on who runs the Assignment.
   */
  start(ticket: Ticket, assignment: Assignment): void {
    if (!assignment.executor) this.host.engine.assignmentExecutor(ticket.id, assignment.id, 'a2a')
    this.host.effects.enqueue('a2a-launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  deliver(ticket: Ticket, _assignment?: Assignment): void { this.host.effects.enqueue('a2a-delivery', ticket.id, { ticketId: ticket.id }) }
  /**
   * After the ending transaction commits, cancel the remote job. A rolled-back end does not cancel it.
   * A retry is the exception: the Assignment that replaces the stalled one continues the same job, so canceling it here would
   * kill the work the retry asks for. A completed Ticket is the other: its remote job delivered the accepted result, and a
   * gateway that accepts and finishes at different moments must not have that result cancelled under it.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    if (reason === 'retried' || reason === 'completed' || assignment.report?.state === 'ready') return
    const jobId = assignment.delegation?.job_id
    if (!jobId) return
    const originSessionId = this.host.originSessionId(ticket)
    this.host.store.afterCommit(() => { void this.host.gateway.execution_cancel({ originSessionId, jobId }).catch(() => { /* The next resume observes a job that is still there. */ }) })
  }
  install(): void {}
  /**
   * Reconcile open Assignments after a restart. A running A2A job is read with `execution_get`; it is not interrupted.
   * A pending A2A job is launched again. An Assignment of the retired local executor is never launched or read here:
   * `executor` absent means a historical `dsh` Assignment, the same rule `views/records.ts` `ticketExecutor` applies.
   * A historical `dsh` Assignment still `running` is interrupted instead, which restarts the Ticket as a new A2A
   * Assignment with a recovery note: otherwise it would stay `working` forever and could be neither retried nor stopped.
   */
  resume(): void {
    for (const ticket of this.host.store.tickets.open().slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket)
      const latest = latestAssignment(ticket)
      if (running) {
        if (running.executor === 'a2a') this.track(this.reconcile(ticket, running))
        else this.host.engine.assignmentInterrupted(ticket.id, running.id)
      } else if (latest?.state === 'pending' && latest.executor === 'a2a' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
    this.armPolling()
  }
  /**
   * Read every running A2A assignment once. A tick skips itself when the host is paused or closing, or when the previous
   * poll has not finished. Tests call this directly instead of waiting for the interval.
   */
  pollOnce(): Promise<void> {
    if (this.pollInFlight || this.host.paused() || this.host.closing()) return Promise.resolve()
    this.pollInFlight = true
    const work = this.pollRunning().then(() => {}, () => {}).finally(() => { this.pollInFlight = false })
    this.track(work)
    return work
  }
  async shutdown(): Promise<void> {
    this.stopPolling()
    await this.settled()
  }
  dispose(): void {
    this.stopPolling()
    this.targetRoleCache.clear()
  }
  activeCount(): number {
    return this.host.store.tickets.open().filter(ticket => runningAssignment(ticket)?.executor === 'a2a').length
  }
  /** Resolves when resume reconciliations started so far have finished. */
  settled(): Promise<void> { return this.tail }
  private armPolling(): void {
    const interval = this.host.pollIntervalMs
    if (this.pollTimer !== undefined || interval === undefined || !(interval > 0)) return
    this.pollTimer = setInterval(() => { void this.pollOnce() }, interval)
  }
  private stopPolling(): void {
    if (this.pollTimer === undefined) return
    clearInterval(this.pollTimer)
    this.pollTimer = undefined
  }
  /** Running A2A assignments only. A job that is pending, local, or already ended is left for `resume` and delivery. */
  private async pollRunning(): Promise<void> {
    const tickets = this.host.store.tickets.open().slice().sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    for (const ticket of tickets) {
      if (this.host.paused() || this.host.closing()) return
      const running = runningAssignment(ticket)
      if (running?.executor === 'a2a') await this.reconcile(ticket, running)
    }
  }
  private now(): string { return this.host.now?.() ?? new Date().toISOString() }
  private nowMs(): number {
    if (this.host.now) {
      const parsed = Date.parse(this.host.now())
      if (Number.isFinite(parsed)) return parsed
    }
    return Date.now()
  }
  private async isFixedRole(targetId: string): Promise<boolean> {
    const getter = this.host.gateway.execution_target_get
    if (!getter) return false
    const nowMs = this.nowMs()
    const cached = this.targetRoleCache.get(targetId)
    if (cached && cached.expiresAt > nowMs) return cached.fixedRole
    if (cached) this.targetRoleCache.delete(targetId)
    try {
      const raw = await getter({ targetId })
      const fixedRole = isFixedRoleTarget(raw)
      this.targetRoleCache.set(targetId, { fixedRole, expiresAt: nowMs + TARGET_CACHE_TTL_MS })
      return fixedRole
    } catch {
      return false
    }
  }
  private track(work: Promise<void>): void { this.tail = this.tail.then(() => work, () => work) }
  private spec(ticket: Ticket): ResolvedDelegation { return delegationOf(ticket, id => this.host.superagent(id)) }
  private origin(ticket: Ticket): string { return this.host.originSessionId(ticket) }
  private target(_ticket: Ticket, spec: ResolvedDelegation): string {
    const configured = spec.targetId?.trim() || this.host.defaultTargetId?.trim()
    if (!configured) throw new MissingExecutionTarget()
    return configured
  }
  /**
   * Write the mirror before any later await, so `session_id` is durable as soon as the gateway returns it.
   * `outcome` is the effective compact Stage 1 outcome: `null` clears the stored one, `undefined` leaves it untouched.
   * `pendingRequests` follows the same rule, and `clearAttention` dismisses the question a resolved request raised.
   */
  private writeMirror(ticketId: string, assignmentId: string, mirror: DelegationMirror, submissionUnknownFlag: boolean,
    outcome?: ExecutionOutcome | null, pendingRequests?: PendingProcessRequest[], clearAttention = false): void {
    this.host.engine.assignmentDelegation(ticketId, assignmentId, mirror, {
      submissionUnknown: submissionUnknownFlag,
      ...(outcome !== undefined ? { outcome } : {}),
      ...(pendingRequests !== undefined ? { pendingRequests } : {}),
      ...(clearAttention ? { clearAttention: true } : {}),
    })
  }
  /**
   * The pending requests an Assignment keeps after a snapshot. A snapshot that carries the field wins, including `[]`.
   * A quiet poll keeps the stored list, unless the job or attempt moved, or the L0 status is terminal: nothing a previous
   * attempt asked can still be pending then.
   */
  private pendingRequestsOf(assignment: Assignment | undefined, previous: DelegationMirror | undefined,
    mirror: DelegationMirror, snapshot: ExecutionSnapshot): PendingProcessRequest[] | undefined {
    if (snapshot.pending_requests !== undefined) return snapshot.pending_requests
    const jobMoved = previous?.job_id !== mirror.job_id
    const attemptMoved = previous?.attempt_id !== mirror.attempt_id
    const terminal = mirror.status === 'completed' || mirror.status === 'failed' || mirror.status === 'canceled'
    if (jobMoved || attemptMoved || terminal) return []
    return assignment?.pendingRequests
  }
  /**
   * The compact outcome this Assignment keeps for the attempt the mirror now names, bound to that job and attempt.
   *
   * A snapshot that carries one always wins. Otherwise the outcome already stored is kept, and only while it still describes
   * this job and this attempt: a new job (a sealed attempt replaced through `replacesJobRef`) or a new `attempt_id` opens a
   * fresh attempt, whose stored predecessor must be deleted rather than shown as the current one. `clear` says exactly that:
   * a stored outcome belongs to a previous attempt, so the write deletes it and nothing is projected.
   */
  private outcomeOf(ticket: Ticket, assignment: Assignment, mirror: DelegationMirror, snapshot?: ExecutionSnapshot):
    { outcome?: ExecutionOutcome; clear: boolean } {
    if (snapshot?.outcome) return { outcome: bindOutcome(snapshot.outcome, mirror), clear: false }
    const stored = this.host.store.tickets.get(ticket.id)?.assignments.find(item => item.id === assignment.id)?.outcome
      ?? assignment.outcome
    if (!stored) return { outcome: undefined, clear: false }
    // An unbound outcome (stored before outcomes were bound) is adopted by this attempt; a mismatched one is not kept at all.
    return outcomeMatchesDelegation(stored, mirror)
      ? { outcome: bindOutcome(stored, mirror), clear: false }
      : { outcome: undefined, clear: true }
  }
  private boundaryFor(ticket: Ticket, assignment: Assignment, previous: Assignment | undefined): JobBoundary {
    return jobBoundary({
      ticketId: ticket.id, live: true, next: this.spec(ticket), previous: previous?.delegation ?? assignment.delegation,
      replacesJobId: this.spec(ticket).replacesJobId, submissionUnknown: (previous ?? assignment).a2aSubmissionUnknown === true,
    })
  }
  private async launch(payload: { ticketId: string; assignmentId: string }): Promise<void> {
    if (this.host.paused()) throw new Later('Processing is paused')
    const ticket = this.host.store.tickets.get(payload.ticketId)
    const assignment = ticket?.assignments.find(item => item.id === payload.assignmentId)
    if (!ticket || !liveTicket(ticket) || !assignment || assignment.state !== 'pending') return
    try {
      if (assignment.delegation?.job_id) {
        const run = await this.host.gateway.execution_get({ originSessionId: this.origin(ticket), jobId: assignment.delegation.job_id })
        this.observe(ticket, assignment, run, assignment.delegation.job_id)
        return
      }
      const spec = this.spec(ticket)
      const previous = previousAssignment(ticket, assignment.id)
      const boundary = this.boundaryFor(ticket, assignment, previous)
      const { text, inputIds } = await this.launchText(ticket)
      const run = boundary.kind === 'continue'
        ? await this.continueJob(ticket, assignment, boundary.jobId, text, 'launch')
        : await this.submitJob(ticket, assignment, spec, text, boundary)
      this.observe(ticket, assignment, run, boundary.kind === 'continue' ? boundary.jobId : undefined)
      // Mark exactly the Inputs this launch prompt rendered, now that the Assignment runs. An Input that arrived while the
      // gateway was submitting is not in `inputIds`, so it stays undelivered and the delivery effect continues the job with
      // it; one the prompt carried is not continued a second time.
      if (inputIds.length) this.host.engine.inputsDelivered(ticket.id, assignment.id, inputIds)
    } catch (error) {
      if (this.host.closing() || error instanceof Later) throw error
      // A transient failure (network, timeout, 408/429/5xx) is rethrown so the `a2a-launch` effect retries with backoff,
      // which its `clientRequestId` makes idempotent, instead of failing a Ticket whose gateway may recover.
      if (!isPermanentA2AFailure(error)) throw error
      this.fail(payload.ticketId, payload.assignmentId, error)
    }
  }
  /**
   * Absolute `input.cwd`, or undefined when none of the candidates is absolute.
   * `spec.cwd` wins, then the ticket directory, then the delegating superagent's project directory (the project it is
   * responsible for, never its own Session directory), then the host's default directory.
   * Only an absolute path is accepted, so a GitHub `owner/repo` slug can never travel as `cwd`.
   */
  private directoryOf(ticket: Ticket, spec: ResolvedDelegation): string | undefined {
    const basis = ticket.mandate.basis
    const delegator = basis.via === 'team' ? basis.delegator : undefined
    const inherited = delegator ? this.host.superagent(delegator)?.directory : undefined
    const candidates: (string | undefined)[] = [spec.cwd, ticket.execution?.directory, inherited, this.host.defaultDirectory?.()]
    return candidates.find((value): value is string => typeof value === 'string' && value.startsWith('/'))
  }
  /**
   * The text a launch sends: the request the Ticket was accepted for, then every Input waiting for it. The origin Trigger is
   * not one of the Ticket's Inputs, so it has to be rendered here; otherwise a follow-up that arrives while the launch is
   * queued would replace the original request instead of joining it.
   * The returned `inputIds` are exactly the waiting Inputs that made it into the text, in order, which is what makes
   * "already in the prompt" a recorded fact rather than a guess from timestamps.
   */
  private async launchText(ticket: Ticket): Promise<{ text: string; inputIds: string[] }> {
    const origin = await this.render(ticket, ticket.origin.triggerId)
    // The snapshot is taken before the first await, so an Input that arrives while this prompt is assembled is not counted
    // as rendered.
    const waiting = await this.renderInputs(ticket, [...ticket.undelivered])
    const parts = [...origin ? [origin] : [], ...waiting.texts]
    return { text: parts.length ? parts.join('\n\n') : workText(ticket), inputIds: waiting.ids }
  }
  /** Renders each of `ids` that yields text, in order, and names the ones it rendered. */
  private async renderInputs(ticket: Ticket, ids: readonly string[]): Promise<{ texts: string[]; ids: string[] }> {
    const texts: string[] = [], rendered: string[] = []
    for (const id of ids) {
      const text = await this.render(ticket, id)
      if (text) { texts.push(text); rendered.push(id) }
    }
    return { texts, ids: rendered }
  }
  /** One Input or origin Trigger rendered by the host with its source link and reply context, or its short text without one. */
  private async render(ticket: Ticket, inputId: string): Promise<string | undefined> {
    return this.host.formatInput ? await this.host.formatInput(ticket, inputId) : inputText(ticket, inputId)
  }
  /** The prompt plus the mandate's limits: an inferred Ticket carries its rule scope into the delegation. */
  private withMandate(ticket: Ticket, text: string): string {
    const mandate = mandateInstructions(ticket.mandate)
    return mandate ? `${text}\n\n${mandate}` : text
  }
  private async submitJob(ticket: Ticket, assignment: Assignment, spec: ResolvedDelegation, text: string, boundary: JobBoundary, inputId?: string): Promise<GatewayRun> {
    const targetId = this.target(ticket, spec)
    const fixedRole = await this.isFixedRole(targetId)
    return this.host.gateway.execution_submit(this.submitBody(ticket, assignment, spec, this.withMandate(ticket, text), boundary, inputId, fixedRole))
  }
  private submitBody(ticket: Ticket, assignment: Assignment, spec: ResolvedDelegation, text: string, boundary: JobBoundary, inputId?: string, fixedRole = false): ExecutionSubmitRequest {
    const directory = fixedRole ? undefined : this.directoryOf(ticket, spec)
    const roleId = fixedRole ? undefined : spec.roleId
    return {
      originSessionId: this.origin(ticket),
      targetId: this.target(ticket, spec),
      clientRequestId: inputId ? `a2a-submit:${ticket.id}:${assignment.id}:${inputId}` : submitClientRequestId(ticket.id, assignment.id),
      title: ticket.title,
      input: {
        prompt: delegationPrompt(text, spec),
        ...spec.mode ? { lifecycleMode: spec.mode } : {},
        ...roleId ? { roleId } : {},
        ...directory?.startsWith('/') ? { cwd: directory } : {},
        ...spec.peerJobId ? { peerJobId: spec.peerJobId } : {},
        ...spec.sandboxMode ? { sandboxMode: spec.sandboxMode } : {},
        ...spec.atomicTaskId ? { atomicTaskId: spec.atomicTaskId } : {},
        // Only a list is cloned: the saved mandate, not the caller's array, is what later submits read.
        ...spec.skillPack ? { skillPack: Array.isArray(spec.skillPack) ? [...spec.skillPack] : spec.skillPack } : {},
      },
      ...spec.caseId ? { caseId: spec.caseId } : {},
      ...boundary.kind === 'submit' && boundary.replacesJobRef ? { replacesJobRef: boundary.replacesJobRef } : {},
    }
  }
  private continueJob(ticket: Ticket, assignment: Assignment, jobId: string, text: string | undefined, inputId: string): Promise<GatewayRun> {
    return this.host.gateway.execution_continue({
      originSessionId: this.origin(ticket), jobId,
      clientRequestId: continueClientRequestId(ticket.id, assignment.id, inputId),
      input: { prompt: (text ?? '').trim() || 'Continue the delegated work.' },
    })
  }
  /**
   * Persist the gateway's ids, then mark the assignment running. `sessionId` is written in this turn, before `apply`
   * reports a terminal state.
   */
  private observe(ticket: Ticket, assignment: Assignment, run: GatewayRun, continuedJobId?: string): void {
    const spec = this.spec(ticket)
    const stored = this.host.store.tickets.get(ticket.id)?.assignments.find(item => item.id === assignment.id)
    const previous = stored?.delegation ?? assignment.delegation
    const previousOutcome = stored?.outcome ?? assignment.outcome
    const mirror = mirrorFrom(continuedJobId ?? run.jobId, run.attemptId, run, spec, this.now(), previous)
    const resolved = this.outcomeOf(ticket, assignment, mirror, run.snapshot)
    const pending = this.pendingRequestsOf(stored ?? assignment, previous, mirror, run.snapshot)
    this.writeMirror(ticket.id, assignment.id, mirror, run.submissionUnknown, resolved.clear ? null : resolved.outcome, pending)
    const current = this.host.store.tickets.get(ticket.id)
    const fresh = current?.assignments.find(item => item.id === assignment.id)
    if (current && fresh && fresh.state !== 'running' && fresh.state !== 'ended') {
      this.host.engine.assignmentStarted(ticket.id, assignment.id, { executor: 'a2a', delegation: mirror })
    }
    this.apply(ticket.id, assignment.id, run.snapshot, previous, previousOutcome, resolved.outcome)
  }
  /**
   * Record a Report and steer it to the main Session. A team Ticket reports inside its team, which wakes the delegating
   * specialist, so relaying it too would say it twice; but a closed or paused team, or one with no active member left,
   * notifies nobody, and then the report falls back to the main Session instead of being lost. A Ticket that is not a team
   * delegation always relays, because a person talks to the main Session.
   */
  private report(ticketId: string, report: WorkerReport): void {
    const { ticket: updated, teamNotified } = this.host.engine.reportDetailed(ticketId, report)
    const inTeam = updated.mandate.basis.via === 'team'
    if (!this.host.relay || (inTeam && teamNotified)) return
    const relay = reportRelay(updated, report)
    if (relay) this.host.relay!(relay.id, relay.text)
  }
  /**
   * Turn a snapshot into a team report. `previous` is the delegation from before `writeMirror`: that write has already
   * copied this snapshot onto `assignment.delegation`, so reading the stored mirror would compare the result with itself.
   * `effectiveOutcome` is the same compact outcome {@link outcomeOf} decided to keep, so the change detection, the write gate
   * and the summary suffix can never disagree about what "the outcome" is. Comparing the stored outcome with a raw snapshot
   * that omitted the receipt would read every quiet poll as a change, re-emit the same Report and drop its Stage 1 suffix.
   */
  private apply(ticketId: string, assignmentId: string, snapshot: ExecutionSnapshot, previous?: DelegationMirror,
    previousOutcome?: ExecutionOutcome, effectiveOutcome?: ExecutionOutcome): void {
    const mapped = mapExecutionToReport(snapshot)
    if (mapped.mirrorOnly) return
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket?.assignments.find(item => item.id === assignmentId)
    if (!ticket || !liveTicket(ticket) || !assignment || assignment.state === 'ended') return
    // A newly reported compact outcome updates the Report exactly once, even when the status and frozen result did not move.
    const outcomeChanged = !sameOutcome(previousOutcome, effectiveOutcome)
    // A compact Stage 1 receipt is appended to the summary, never dumped: a gate verdict, the atomic task id, how many
    // checks passed, how many artifacts there are, and the next steps a passed task suggests.
    const suffix = outcomeSuffix(effectiveOutcome, snapshot.status ?? previous?.status ?? undefined)
    const summaryWith = (fallback: string) => `${snapshot.summary?.trim() || fallback}${suffix}`
    if (mapped.state === 'ready') {
      const same = assignment.report?.state === 'ready' && previous?.result_revision === snapshot.result_revision
        && previous?.result_digest === snapshot.result_digest && !outcomeChanged
      if (same) return
      this.report(ticketId, { state: 'ready', summary: summaryWith('The remote result was accepted.') })
      return
    }
    if (mapped.state === 'blocked') {
      if (assignment.report?.state === 'blocked' && ticket.attention?.question === mapped.question && !outcomeChanged) return
      this.report(ticketId, { state: 'blocked', summary: summaryWith(mapped.question || 'A person must decide.'), question: mapped.question })
      return
    }
    if (mapped.state === 'waiting') {
      const newResult = !!snapshot.result_revision && !!snapshot.result_digest
        && (previous?.result_revision !== snapshot.result_revision || previous?.result_digest !== snapshot.result_digest)
      // A `waiting` mapping that asks nothing means "the remote job is still busy, nobody is owed an answer". When the
      // Assignment already reports `progress`, that mapping is the leftover of a question a person just dismissed (here or
      // in the Workbench): re-raising it would carry no question, leave `ticket.attention` empty and knock `ticketStage`
      // from `working` back to `idle`, so the person would be asked the same question again.
      const asksNothing = !mapped.question && !assignment.pendingRequests?.length && !ticket.attention
      if (asksNothing && assignment.report?.state === 'progress' && !newResult && !outcomeChanged) return
      if (assignment.report?.state === 'waiting' && (!mapped.question || ticket.attention?.question === mapped.question) && !newResult
        && !outcomeChanged) return
      this.report(ticketId, { state: 'waiting', summary: summaryWith(mapped.question || 'The remote execution is waiting.'),
        ...(mapped.question ? { question: mapped.question } : {}) })
      return
    }
    if (assignment.report?.state === mapped.state && !outcomeChanged) return
    if (mapped.state === 'failed') {
      this.report(ticketId, { state: 'failed', summary: summaryWith('The remote execution failed.') })
      return
    }
    if (mapped.state === 'dropped') this.report(ticketId, { state: 'dropped', summary: summaryWith('The remote execution was canceled.') })
  }
  /**
   * Continue the running job with each Input that still waits on the Ticket. A launch marks the Inputs its prompt rendered
   * delivered, so whatever remains here was never in a prompt: it is delivered as it is, in order, with no timestamp guess.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    if (this.host.paused()) throw new Later('Processing is paused')
    const first = this.host.store.tickets.get(ticketId)
    const running = first && liveTicket(first) ? runningAssignment(first) : undefined
    if (!first || !running || running.executor !== 'a2a' || !first.undelivered.length) return
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || assignment.executor !== 'a2a' || inputId === undefined) return
        const spec = this.spec(ticket)
        const mirror = assignment.delegation
        if (!mirror?.job_id) return
        const boundary = jobBoundary({ ticketId, live: true, next: spec, previous: mirror, replacesJobId: spec.replacesJobId, submissionUnknown: assignment.a2aSubmissionUnknown === true })
        const text = await this.render(ticket, inputId)
        const run = boundary.kind === 'continue'
          ? await this.continueJob(ticket, assignment, boundary.jobId, text, inputId)
          : await this.submitJob(ticket, assignment, spec, text || workText(ticket), boundary, inputId)
        const next = mirrorFrom(boundary.kind === 'continue' ? boundary.jobId : run.jobId, run.attemptId, run, spec, this.now(), mirror)
        const resolved = this.outcomeOf(ticket, assignment, next, run.snapshot)
        const pending = this.pendingRequestsOf(assignment, mirror, next, run.snapshot)
        this.writeMirror(ticketId, assignment.id, next, run.submissionUnknown, resolved.clear ? null : resolved.outcome, pending)
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
        this.apply(ticketId, assignment.id, run.snapshot, mirror, assignment.outcome, resolved.outcome)
      }
    } catch (error) {
      if (this.host.closing() || error instanceof Later) throw error
      const ticket = this.host.store.tickets.get(ticketId)
      const assignment = ticket ? runningAssignment(ticket) : undefined
      if (!ticket || !assignment || !liveTicket(ticket)) return
      // A delivery that failed is recorded on the Ticket (`ticket.delivery`), never a `failed` report: the work is still
      // running remotely and its Input waits to be delivered. A transient failure is rethrown so `a2a-delivery` retries
      // with backoff; a definite rejection stays recorded for a person to see.
      this.host.engine.deliveryFailed(ticketId, assignment.id, error instanceof Error ? error.message : String(error))
      if (!isPermanentA2AFailure(error)) throw error
    }
  }
  private async reconcile(ticket: Ticket, assignment: Assignment): Promise<void> {
    const jobId = assignment.delegation?.job_id
    if (!jobId) return
    try {
      if (this.host.closing()) return
      const run = await this.host.gateway.execution_get({ originSessionId: this.origin(ticket), jobId })
      const spec = this.spec(ticket)
      const previous = assignment.delegation
      const mirror = mirrorFrom(jobId, run.attemptId ?? (previous?.attempt_id ?? undefined), run, spec, this.now(), previous)
      const unknown = assignment.a2aSubmissionUnknown === true
      const resolved = this.outcomeOf(ticket, assignment, mirror, run.snapshot)
      const previousPending = assignment.pendingRequests
      const pending = this.pendingRequestsOf(assignment, previous, mirror, run.snapshot)
      const nextPending = pending ?? previousPending ?? []
      // A person may have answered in the A2A Workbench: the gateway then reports no pending request while the job is
      // still live. Dismiss the local card and clear `attention` in the same pass, so the two entries cannot disagree.
      // `mirror.status` is not the evidence here: the normal window between "the person answered" and "the gateway resumed
      // the job" is still `waiting_for_user`. "Nothing is pending any more" is the evidence, so every non-terminal status
      // counts; a terminal one already clears the requests through `pendingRequestsOf`.
      const answeredElsewhere = ((previousPending?.length ?? 0) > 0 || (!!ticket.attention && !!previous?.pending_approval_id))
        && nextPending.length === 0 && !mirror.pending_approval_id
        && mirror.status !== 'completed' && mirror.status !== 'failed' && mirror.status !== 'canceled'
      const pendingChanged = !samePendingRequests(previousPending, nextPending)
      // A new or updated compact outcome must be written even when the mirror itself did not move: the receipt lives
      // beside the mirror, not inside it. A prior attempt's outcome is deleted the same way.
      if (!mirrorUnchanged(previous, mirror) || unknown !== run.submissionUnknown || resolved.clear
        || !sameOutcome(assignment.outcome, resolved.outcome) || pendingChanged || answeredElsewhere) {
        this.writeMirror(ticket.id, assignment.id, mirror, run.submissionUnknown, resolved.clear ? null : resolved.outcome,
          pending, answeredElsewhere)
      }
      this.apply(ticket.id, assignment.id, run.snapshot, previous, assignment.outcome, resolved.outcome)
    } catch {
      // The assignment stays running. Interrupting it would discard a job the gateway may still be executing.
    }
  }
  private fail(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket?.assignments.find(item => item.id === assignmentId)
    if (!ticket || !liveTicket(ticket) || !assignment || assignment.state === 'ended' || assignment.report?.state === 'failed') return
    this.report(ticketId, { state: 'failed', summary: error instanceof Error ? error.message : String(error) })
  }
}
