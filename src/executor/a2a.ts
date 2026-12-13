/**
 * The thin external-source Executor: a Feishu or GitHub `Eval` whose mandate basis is not `team` runs as a remote A2A job.
 * It never creates a local worktree. The Engine is the only writer of the Assignment mirror, and that mirror's `status` is
 * only an L0 `ExecutionStatus`.
 *
 * A team delegation does not come through here any more. A resident specialist dispatches and reviews work with 1ACP's own
 * Layer B tools (`task_dispatch`, `task_review`, `approval_list`, …), and the panel reads the resulting tasks, approvals and
 * events straight from the `:36814` Workbench. That is why nothing in this file parses a Stage 1 receipt, a pending process
 * request, or mirrors a person's answer: those are the Workbench's facts, read by `workbench-client.ts`.
 */
import { EXECUTION_STATUSES, GOVERNANCE_PROPOSAL_KINDS, LIFECYCLE_MODES, REVIEW_STATUSES } from '@1agents/dreammate-network'
import type { DelegationMirror, ExecutionStatus, LifecycleMode, ReviewStatus } from '@1agents/dreammate-network'
import { latestAssignment, liveTicket, runningAssignment, waitsForPerson, type Assignment, type SkillPack, type Superagent,
  type Ticket } from '../core/index.ts'
import type { EngineForExecutor, WorkerReport } from '../core/index.ts'
import { Later, type Effects } from '../app/effects.ts'
import { reportRelay } from '../app/notices.ts'
import { SseParser } from '../app/sse.ts'
import type { WorkbenchClient } from '../app/workbench-client.ts'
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
 * A `waiting_for_user` that carries a user action, pending proposals, or a `pending_approval_id` asks a person: that last
 * one is a governance approval a person must decide, so it raises `Ticket.attention` rather than staying a quiet wait. A
 * `waiting_for_user` with none of those signals still maps to `waiting` without a question — the job is busy, nothing is
 * owed to a person.
 * A dual-key proposal or an escalation is `blocked`.
 * `completed` with a frozen result (`result_revision` and `result_digest`) that is not yet `accepted` is `waiting`
 * without a question: the remote job is done and its result waits for review. `completed` without both frozen fields stays
 * `progress` and mirror-only, because the result is not frozen yet.
 * `input_required`, `auth_required` and `rejected` are mapped before this function, so they cannot sit in `progress`.
 * Structured process requests are no longer read here: the panel and the group chat read them from the `:36814` Workbench
 * (see `workbench-client.ts`), which is what makes an answer immediate instead of polled.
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
  // A mirror-only `pending_approval_id` on a `waiting_for_user` is a decision a person owes, so it raises `attention` too.
  const asksPerson = status === 'waiting_for_user' && (!!snapshot.requires_user_action?.trim()
    || (snapshot.pending_proposal_count ?? 0) > 0 || !!snapshot.pending_approval_id)
  if (asksPerson) {
    const question = snapshot.requires_user_action?.trim()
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
 * The a2a-gateway execution methods this plugin still calls. `execution_get` asks for `delegationMirror` and retries without
 * it on a strict gateway. A person's answers do not travel through here: they are posted to the Workbench answers route by
 * `workbench-client.ts`, whose contract forbids `execution_process_answer`.
 */
export interface A2AGatewayClient {
  execution_submit(request: ExecutionSubmitRequest): Promise<GatewayRun>
  execution_continue(request: ExecutionContinueRequest): Promise<GatewayRun>
  execution_get(request: ExecutionGetRequest): Promise<GatewayRun>
  execution_cancel(request: ExecutionCancelRequest): Promise<void>
  /** Optional target metadata lookup used to detect fixed-role targets before `execution_submit`. */
  execution_target_get?(request: ExecutionTargetGetRequest): Promise<unknown>
}
export interface A2AExecutorHost {
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'assignmentExecutor' | 'assignmentDelegation' | 'report'
    | 'inputsDelivered' | 'deliveryFailed' | 'assignmentInterrupted'>
  readonly store: {
    tickets: { get(id: string): Ticket | undefined; open(): Ticket[] }
    afterCommit(action: () => void): void
  }
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  readonly gateway: A2AGatewayClient
  /**
   * The `:36814` Workbench event stream, when the host has one. An external Ticket's job is advanced on demand: the executor
   * keeps one lightweight stream open while an A2A Assignment runs and reads the job back when the Workbench says it moved,
   * so nothing arms a timer.
   */
  workbenchEvents?: Pick<WorkbenchClient, 'openEventStream'>
  paused(): boolean
  closing(): boolean
  superagent(id: string): Pick<Superagent, 'acpRoleId' | 'directory'> | undefined
  /** Wake an archived resident before a dispatch names its absolute project path. */
  activateWorkspace?(cwd: string): void
  /** Observe a Workbench event that can change workspace activity or a residency decision. */
  onWorkspaceEvent?(name: string, data: string): void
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
  /**
   * Wake the resident bound to an absolute workspace before a submit uses it as `cwd`. A throw is reported and does not
   * stop the submit: execution must not wait on the roster.
   */
  activateWorkspace?(cwd: string): void
  /**
   * `task_updated` and `workspace_decision` from the Workbench stream. The host refreshes activity; this executor does
   * not await it.
   */
  onWorkspaceEvent?(name: string, data: string): void
  /** Where a workspace wake or event refresh reports a failure without failing the job. */
  warn?(message: string): void
  /** Registered gateway target used when the mandate does not name `targetId`. From `DSH_A2A_TARGET_ID` at runtime. */
  defaultTargetId?: string
  /** A clock seam. Defaults to the wall clock. */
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
 * POST `{baseUrl}/invoke` with `{ method, params }` and no `service_id`. Defaults to `http://127.0.0.1:36814`.
 * `execution_get` sends `includeDelegationMirror: true` first and, if that gateway is still `.strict()` on the 1.1.4
 * shape, retries once without it.
 *
 * This client does not answer process requests: that is a person's action, relayed to the Workbench answers route by
 * `workbench-client.ts` with the `decidedBy: { kind: 'person' }` contract and the page-relay secret. Keeping the two apart is
 * what stops an agent's verdict from travelling as a human one.
 */
export function createLoopbackGateway(options: { baseUrl?: string; fetch?: typeof fetch
  signal?: () => AbortSignal | undefined } = {}): A2AGatewayClient {
  const baseUrl = (options.baseUrl ?? A2A_GATEWAY_URL).replace(/\/$/, '')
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
/** Same mirror aside from `updated_at`, which a refresh touches on every read. */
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
const TARGET_CACHE_TTL_MS = 60_000
/** First delay before re-opening a dropped Workbench event stream, and the ceiling the doubling stops at. */
const WATCH_BACKOFF_MIN_MS = 2_000
const WATCH_BACKOFF_MAX_MS = 30_000
/** The Workbench events that mean "one of your jobs moved, read it again". Everything else is ignored. */
const WATCH_EVENTS: ReadonlySet<string> = new Set(['task_updated', 'process_request', 'process_request_resolved', 'resync_required'])
/** The job one event payload names, at its top level or under its `task` / `request` payload, or undefined. */
export function eventJobId(data: string): string | undefined {
  if (!data.trim()) return undefined
  let payload: unknown
  try { payload = JSON.parse(data) as unknown } catch { return undefined }
  const row = isRecord(payload) ? payload : undefined
  for (const candidate of [row, isRecord(row?.task) ? row.task : undefined, isRecord(row?.request) ? row.request : undefined]) {
    const jobId = pickString(candidate, 'jobId', 'job_id')
    if (jobId) return jobId
  }
  return undefined
}

/**
 * Runs every Ticket's Assignment on the a2a-gateway. Launch and delivery are effects; `stop` cancels after commit, except
 * for work its Ticket already accepted. `resume` reads each running A2A job with `execution_get` and never interrupts one;
 * the only Assignment it interrupts is a historical `dsh` one, which this executor never ran and which would otherwise stay
 * `working` forever.
 *
 * Step 1 removed the five-second polling loop that used to mirror remote progress into this plugin's store: a person's tasks,
 * approvals and events now come straight from the `:36814` Workbench (`workbench-client.ts`). What remains here is the thin
 * external-source path — a Feishu or GitHub `Eval` whose mandate basis is not `team` — which launches a job, delivers inputs
 * and reads a job back when startup reconciles it. An external job still has to advance after it was launched, so while one
 * runs this executor watches the Workbench event stream and reconciles on demand (`ensureWatching`); no timer is involved.
 */
export class A2AExecutor {
  private tail: Promise<void> = Promise.resolve()
  /** A reconcile pass still reading the gateway. A second call waits instead of overlapping it. */
  private passInFlight = false
  /**
   * A call asked for a pass while one was still reading. The question a pass answers is "read the world again", so a
   * trigger that arrives mid-pass is not redundant: it may describe state the running pass had already read past, and
   * dropping it would leave the Ticket stale until some unrelated event arrived. One follow-up pass covers any number of
   * such triggers, which is why a flag is enough.
   */
  private passAgain = false
  /** Per-targetId cache of fixed-role status with a short TTL. Errors are never cached; cleared on `dispose()`. */
  private readonly targetRoleCache = new Map<string, { fixedRole: boolean; expiresAt: number }>()
  /** The one Workbench event stream watched while an external A2A Assignment runs, and how to stop it. */
  private watchController?: AbortController
  /** The pending reconnect delay, cleared the moment watching stops so no timer outlives it. */
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private reconnectWake?: () => void
  /** Set by `dispose()`, so a watcher that was stopping cannot re-arm itself. */
  private disposed = false
  constructor(private readonly host: A2AExecutorHost) {
    host.effects.handle('a2a-launch', payload => this.launch(payload), { limit: () => host.paused() ? 0 : 4, retry: [5000, 300_000] })
    host.effects.handle('a2a-delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }
  /** A remote delegation has no local directory. */
  prepare(ticket: Ticket, _outcome?: unknown): Ticket { return ticket }
  /**
   * Freeze a new Assignment onto the A2A executor and queue its launch. A pinned executor is never moved again, so a
   * reconciliation after a restart and every view agree on who runs the Assignment.
   */
  start(ticket: Ticket, assignment: Assignment): void {
    if (!assignment.executor) this.host.engine.assignmentExecutor(ticket.id, assignment.id, 'a2a')
    this.host.effects.enqueue('a2a-launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
    this.ensureWatching()
  }
  deliver(ticket: Ticket, _assignment?: Assignment): void {
    this.host.effects.enqueue('a2a-delivery', ticket.id, { ticketId: ticket.id })
    this.ensureWatching()
  }
  /**
   * After the ending transaction commits, cancel the remote job. A rolled-back end does not cancel it.
   * A retry is the exception: the Assignment that replaces the stalled one continues the same job, so canceling it here would
   * kill the work the retry asks for. A completed Ticket is the other: its remote job delivered the accepted result, and a
   * gateway that accepts and finishes at different moments must not have that result cancelled under it.
   *
   * The same commit closes the event stream when this was the last external Ticket: the stream exists only while an external
   * Assignment runs, so waiting for one more Workbench event to notice that would leave a connection open for nothing.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    const jobId = assignment.delegation?.job_id
    const cancel = !!jobId && reason !== 'retried' && reason !== 'completed' && assignment.report?.state !== 'ready'
    this.host.store.afterCommit(() => {
      if (cancel) {
        const originSessionId = this.host.originSessionId(ticket)
        void this.host.gateway.execution_cancel({ originSessionId, jobId }).catch(() => { /* The next resume observes a job that is still there. */ })
      }
      if (!this.shouldWatch()) this.stopWatching()
    })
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
    this.ensureWatching()
  }
  /**
   * Read every running A2A assignment once, on demand: startup reconciliation, a launch, an operator's refresh and — the
   * reason an external Ticket never stalls — a Workbench Server-Sent Event all call this.
   * Nothing arms a timer, so `:3082` never holds a five-second poll open against the gateway. A pass skips itself when the
   * host is paused or closing. A call that arrives while a pass is still reading is not dropped: it sets {@link passAgain},
   * and one more pass runs as soon as the reading one settles, so an event that arrived mid-pass is still honored.
   */
  pollOnce(): Promise<void> {
    if (this.host.paused() || this.host.closing()) {
      // A paused or closing host reads nothing, so nothing is left to watch either — and nothing is owed a later pass.
      this.passAgain = false
      this.stopWatching()
      return Promise.resolve()
    }
    if (this.passInFlight) {
      this.passAgain = true
      return Promise.resolve()
    }
    this.passInFlight = true
    const work = this.pollRunning().then(() => {}, () => {}).finally(() => {
      this.passInFlight = false
      if (this.passAgain && !this.host.paused() && !this.host.closing() && !this.disposed) {
        // A trigger arrived while this pass was reading, so it runs again instead of being dropped.
        this.passAgain = false
        void this.pollOnce()
      } else if (this.shouldWatch()) this.ensureWatching()
      // Nothing is running any more: the stream has nothing left to watch, so it is closed rather than left open.
      else this.stopWatching()
    })
    this.track(work)
    return work
  }
  async shutdown(): Promise<void> {
    this.stopWatching()
    await this.settled()
  }
  dispose(): void {
    this.disposed = true
    this.stopWatching()
    this.targetRoleCache.clear()
  }
  activeCount(): number {
    return this.host.store.tickets.open().filter(ticket => runningAssignment(ticket)?.executor === 'a2a').length
  }
  /** Resolves when resume reconciliations started so far have finished. */
  settled(): Promise<void> { return this.tail }
  /** Whether a stream is worth watching right now: there is a running external job, and nothing is stopping us. */
  private shouldWatch(): boolean {
    return !!this.host.workbenchEvents && !this.disposed && !this.host.paused() && !this.host.closing() && this.activeCount() > 0
  }
  /** The job id of each running external A2A Assignment, which is what a Workbench event is matched against. */
  private runningJobIds(): Set<string> {
    const found = new Set<string>()
    for (const ticket of this.host.store.tickets.open()) {
      const running = runningAssignment(ticket)
      const jobId = running?.executor === 'a2a' ? running.delegation?.job_id : undefined
      if (jobId) found.add(jobId)
    }
    return found
  }
  /**
   * Make sure exactly one Workbench event stream is watched while an external A2A Assignment runs.
   *
   * This replaces the five-second polling loop Step 1 deleted. The stream is the trigger, not the source of truth: an event
   * only means "read your jobs again" through `pollOnce`, which is the same pass a launch and a startup run.
   */
  private ensureWatching(): void {
    if (this.watchController || !this.shouldWatch()) return
    const controller = new AbortController()
    this.watchController = controller
    void this.watch(controller).catch(() => { /* a dropped stream is expected; the loop reconnects or stops */ })
      .finally(() => { if (this.watchController === controller) this.watchController = undefined })
  }
  /** Stop watching and drop any pending reconnect delay, so no timer outlives the watcher that armed it. */
  private stopWatching(): void {
    const controller = this.watchController
    this.watchController = undefined
    const wake = this.reconnectWake
    this.reconnectWake = undefined
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
    wake?.()
    controller?.abort()
  }
  /** Keep one stream open while work runs, re-opening it with bounded backoff when the Workbench drops it. */
  private async watch(controller: AbortController): Promise<void> {
    let delay = WATCH_BACKOFF_MIN_MS
    while (!controller.signal.aborted && this.shouldWatch()) {
      try {
        const upstream = await this.host.workbenchEvents!.openEventStream({ includeSnapshot: false }, { signal: controller.signal })
        if (!upstream.ok || !upstream.body) throw new Error(`The A2A Workbench event stream failed (${upstream.status})`)
        if (await this.readStream(upstream.body, controller.signal)) delay = WATCH_BACKOFF_MIN_MS
      } catch { /* a stream that ended or failed is re-opened below, unless the watcher was stopped */ }
      if (controller.signal.aborted || !this.shouldWatch()) return
      await this.sleep(delay)
      delay = Math.min(delay * 2, WATCH_BACKOFF_MAX_MS)
    }
  }
  /** Read one stream to its end, reconciling on every event that names a job this executor runs. */
  private async readStream(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<boolean> {
    const parser = new SseParser()
    const reader = body.getReader()
    let sawFrame = false
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        for (const frame of parser.push(value)) { sawFrame = true; this.onEvent(frame.event, frame.data) }
        if (signal.aborted) break
      }
      if (!signal.aborted) for (const frame of parser.flush()) { sawFrame = true; this.onEvent(frame.event, frame.data) }
      return sawFrame
    } finally { reader.releaseLock() }
  }
  /**
   * Act on one Workbench event. `resync_required`, and an event that names no job, mean the stream lost its place and the
   * whole set of running jobs is read again; an event that names a job only triggers a pass when this executor runs it.
   */
  private onEvent(name: string | undefined, data: string): void {
    if (name === 'task_updated' || name === 'workspace_decision' || name === 'revert-to-stage0' || name === 'downgrade-candidate') this.forwardWorkspaceEvent(name, data)
    if (!name || !WATCH_EVENTS.has(name)) return
    if (name === 'resync_required') { void this.pollOnce(); return }
    const jobId = eventJobId(data)
    if (!jobId || this.runningJobIds().has(jobId)) void this.pollOnce()
  }
  /** Hand one workspace event to the roster. A throw is warned and does not stop the stream or the job read. */
  private forwardWorkspaceEvent(name: string, data: string): void {
    try { this.host.onWorkspaceEvent?.(name, data) }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.host.warn?.(`dsh-superagent could not handle workspace event ${name}: ${detail}`)
    }
  }
  /** A reconnect delay whose timer is `unref`'d, so a pending retry never keeps the process alive by itself. */
  private sleep(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      if (this.watchController?.signal.aborted) { resolve(); return }
      this.reconnectWake = () => { resolve() }
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined
        this.reconnectWake = undefined
        resolve()
      }, ms)
      ;(this.reconnectTimer as unknown as { unref?: () => void }).unref?.()
    })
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
   * Write the mirror before any later await, so `session_id` is durable as soon as the gateway returns it. A compact Stage 1
   * outcome and the open process requests are not written here any more: they are read live from the `:36814` Workbench.
   */
  private writeMirror(ticketId: string, assignmentId: string, mirror: DelegationMirror, submissionUnknownFlag: boolean): void {
    this.host.engine.assignmentDelegation(ticketId, assignmentId, mirror, { submissionUnknown: submissionUnknownFlag })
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
    const directory = candidates.find((value): value is string => typeof value === 'string' && value.startsWith('/'))
    if (directory) this.activateWorkspace(directory)
    return directory
  }
  /** Wake the workspace this submit is about to use. Failure is logged and the cwd is still submitted. */
  private activateWorkspace(cwd: string): void {
    try { this.host.activateWorkspace?.(cwd) }
    catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.host.warn?.(`dsh-superagent could not activate workspace ${cwd}: ${detail}`)
    }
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
    const mirror = mirrorFrom(continuedJobId ?? run.jobId, run.attemptId, run, spec, this.now(), previous)
    this.writeMirror(ticket.id, assignment.id, mirror, run.submissionUnknown)
    const current = this.host.store.tickets.get(ticket.id)
    const fresh = current?.assignments.find(item => item.id === assignment.id)
    if (current && fresh && fresh.state !== 'running' && fresh.state !== 'ended') {
      this.host.engine.assignmentStarted(ticket.id, assignment.id, { executor: 'a2a', delegation: mirror })
    }
    // A launch that produced a running external job is exactly what the Workbench stream is there to watch.
    this.ensureWatching()
    this.apply(ticket.id, assignment.id, run.snapshot, previous)
  }
  /** Record a Report and relay it to the main Session; room conversation remains 1ACP's responsibility. */
  private report(ticketId: string, report: WorkerReport): void {
    const updated = this.host.engine.report(ticketId, report)
    if (!this.host.relay) return
    const relay = reportRelay(updated, report)
    if (relay) this.host.relay(relay.id, relay.text)
  }
  /**
   * Turn a snapshot into a team report. `previous` is the delegation from before `writeMirror`: that write has already
   * copied this snapshot onto `assignment.delegation`, so reading the stored mirror would compare the result with itself.
   */
  private apply(ticketId: string, assignmentId: string, snapshot: ExecutionSnapshot, previous?: DelegationMirror): void {
    const mapped = mapExecutionToReport(snapshot)
    if (mapped.mirrorOnly) return
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket?.assignments.find(item => item.id === assignmentId)
    if (!ticket || !liveTicket(ticket) || !assignment || assignment.state === 'ended') return
    const summary = (fallback: string) => snapshot.summary?.trim() || fallback
    if (mapped.state === 'ready') {
      const same = assignment.report?.state === 'ready' && previous?.result_revision === snapshot.result_revision
        && previous?.result_digest === snapshot.result_digest
      if (same) return
      this.report(ticketId, { state: 'ready', summary: summary('The remote result was accepted.') })
      return
    }
    if (mapped.state === 'blocked') {
      if (assignment.report?.state === 'blocked' && ticket.attention?.question === mapped.question) return
      this.report(ticketId, { state: 'blocked', summary: summary(mapped.question || 'A person must decide.'), question: mapped.question })
      return
    }
    if (mapped.state === 'waiting') {
      const newResult = !!snapshot.result_revision && !!snapshot.result_digest
        && (previous?.result_revision !== snapshot.result_revision || previous?.result_digest !== snapshot.result_digest)
      // A `waiting` mapping that asks nothing means "the remote job is still busy, nobody is owed an answer". When the
      // Assignment already reports `progress`, that mapping is the leftover of a question a person just dismissed in the
      // Workbench: re-raising it would carry no question, leave `ticket.attention` empty and knock `ticketStage` from
      // `working` back to `idle`, so the person would be asked the same question again.
      const asksNothing = !mapped.question && !ticket.attention
      if (asksNothing && assignment.report?.state === 'progress' && !newResult) return
      if (assignment.report?.state === 'waiting' && (!mapped.question || ticket.attention?.question === mapped.question) && !newResult) return
      this.report(ticketId, { state: 'waiting', summary: summary(mapped.question || 'The remote execution is waiting.'),
        ...(mapped.question ? { question: mapped.question } : {}) })
      return
    }
    if (assignment.report?.state === mapped.state) return
    if (mapped.state === 'failed') {
      this.report(ticketId, { state: 'failed', summary: summary('The remote execution failed.') })
      return
    }
    if (mapped.state === 'dropped') this.report(ticketId, { state: 'dropped', summary: summary('The remote execution was canceled.') })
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
        this.writeMirror(ticketId, assignment.id, next, run.submissionUnknown)
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
        this.apply(ticketId, assignment.id, run.snapshot, mirror)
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
      if (!mirrorUnchanged(previous, mirror) || unknown !== run.submissionUnknown) {
        this.writeMirror(ticket.id, assignment.id, mirror, run.submissionUnknown)
      }
      this.apply(ticket.id, assignment.id, run.snapshot, previous)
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
