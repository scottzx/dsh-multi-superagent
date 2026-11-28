/**
 * Remote A2A executor. It never creates a local worktree: a delegation is a job on the a2a-gateway, and the Engine
 * remains the only writer of the Assignment mirror.
 */
import { randomUUID } from 'node:crypto'
import type { DelegationMirror, ExecutionStatus, GovernanceProposalKind, LifecycleMode, ReviewStatus } from '@1agents/dreammate-network'
import { latestAssignment, liveTicket, runningAssignment, waitsForPerson, type Assignment, type Superagent, type Ticket } from '../core/index.ts'
import type { EngineForExecutor } from '../core/index.ts'
import { Later, type Effects } from '../app/effects.ts'

/** Loopback a2a-gateway. Callers inject {@link A2AGatewayClient} in tests. */
export const A2A_GATEWAY_URL = 'http://127.0.0.1:36814'
const HIGH_RISK: readonly GovernanceProposalKind[] = ['eval_change', 'permission_escalation', 'promote_formal']

/** What the gateway reports about one job. Unknown status strings stay here so the mapper can take its default branch. */
export interface ExecutionSnapshot {
  status?: string | null
  review_status?: string | null
  result_revision?: string | null
  result_digest?: string | null
  pending_approval_id?: string | null
  pending_proposal_count?: number | null
  proposals?: readonly { kind?: string | null }[] | null
  /** The remote asked a person to take a governance decision, as opposed to an ordinary process wait. */
  escalated?: boolean | null
  escalated_to_human?: boolean | null
  requires_user_action?: string | null
  summary?: string | null
}
/** L1 report implied by an L2 snapshot. `mirrorOnly` updates the mirror and does not speak in the team. */
export interface MappedReport {
  state: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
  /** Set only for `blocked`, which is what enters `Ticket.attention`. Waiting leaves this unset. */
  question?: string
  mirrorOnly: boolean
}
export interface ResolvedDelegation {
  mode: LifecycleMode
  roleId?: string
  targetId?: string
  checks?: string[]
  outputs?: string[]
  peerJobId?: string
  caseId?: string
  replacesJobId?: string
}
/**
 * Whether the next launch continues `previous.job_id` or opens a new job.
 * A sealed accepted/completed job opened again (a small patch after `wake`) carries `replacesJobRef`.
 */
export type JobBoundary =
  | { kind: 'continue'; jobId: string }
  | { kind: 'submit'; replacesJobRef?: { sourceId: string; jobId: string } }
export interface JobBoundaryInput {
  ticketId: string
  /** The ticket has not ended. A launch runs on a live ticket; resume of an ended one is a new job. */
  live: boolean
  next: { mode: LifecycleMode; roleId?: string }
  previous?: DelegationMirror
  replacesJobId?: string
}

/** Normalize an L2 status. Anything outside the L0 enum, except the gateway's `submission_unknown`, is unknown. */
export function normalizeStatus(value: unknown): ExecutionStatus | 'submission_unknown' | undefined {
  switch (value) {
    case 'queued':
    case 'running':
    case 'waiting_for_user':
    case 'completed':
    case 'failed':
    case 'canceled':
    case 'submission_unknown':
      return value
    default:
      return undefined
  }
}
function normalizeReview(value: unknown): ReviewStatus | undefined {
  switch (value) {
    case 'pending':
    case 'accepted':
    case 'changes_requested':
      return value
    default:
      return undefined
  }
}
function highRisk(snapshot: ExecutionSnapshot): boolean {
  return (snapshot.proposals ?? []).some(item => item.kind === 'eval_change' || item.kind === 'permission_escalation' || item.kind === 'promote_formal')
}
/**
 * Map one remote snapshot onto a Ticket report.
 * `queued` / `running` and any unknown status are `progress` and mirror-only. A process wait does not set `question`.
 * A dual-key proposal (`eval_change`, `permission_escalation`, `promote_formal`) or an escalation does, as `blocked`.
 */
export function mapExecutionToReport(snapshot: ExecutionSnapshot): MappedReport {
  const status = normalizeStatus(snapshot.status)
  const review = normalizeReview(snapshot.review_status)
  const escalated = snapshot.escalated === true || snapshot.escalated_to_human === true
  switch (status) {
    case 'failed':
      return { state: 'failed', mirrorOnly: false }
    case 'canceled':
      return { state: 'dropped', mirrorOnly: false }
    case 'queued':
    case 'running':
    case 'waiting_for_user':
    case 'completed':
    case 'submission_unknown':
      break
    default:
      // Protocol consumers must not assume a future status is terminal.
      break
  }
  if (review === 'accepted' && snapshot.result_revision && snapshot.result_digest) return { state: 'ready', mirrorOnly: false }
  if (highRisk(snapshot) || escalated) {
    const kinds = (snapshot.proposals ?? []).map(item => item.kind).filter((kind): kind is string => !!kind && HIGH_RISK.includes(kind as GovernanceProposalKind))
    const question = snapshot.requires_user_action?.trim()
      || (kinds.length ? `Governance approval required: ${kinds.join(', ')}` : 'A person must decide before this delegation can continue.')
    return { state: 'blocked', question, mirrorOnly: false }
  }
  const pending = status === 'waiting_for_user' || review === 'pending' || !!snapshot.pending_approval_id || (snapshot.pending_proposal_count ?? 0) > 0
  if (pending) return { state: 'waiting', mirrorOnly: false }
  return { state: 'progress', mirrorOnly: true }
}
function sameRole(previous: DelegationMirror, next: { roleId?: string }): boolean {
  const before = previous.role_id ?? undefined
  return before === next.roleId
}
/**
 * Continue the same `job_id` for rework, a failed retry and an extra input, while the mode and role still match and the
 * job was not canceled or left `submission_unknown`. An accepted or completed job, a mode or role change, or a wake
 * after that, opens a new job. The accepted/completed case names the job it replaces.
 */
export function jobBoundary(input: JobBoundaryInput): JobBoundary {
  const previous = input.previous
  const explicit = input.replacesJobId ? { sourceId: input.ticketId, jobId: input.replacesJobId } : undefined
  if (!previous?.job_id) return explicit ? { kind: 'submit', replacesJobRef: explicit } : { kind: 'submit' }
  const status = previous.status as string | null | undefined
  const review = previous.review_status
  const modeSwitched = !!previous.lifecycle_mode && previous.lifecycle_mode !== input.next.mode
  const roleSwitched = !sameRole(previous, input.next)
  const rework = review === 'changes_requested'
  const sealed = review === 'accepted' || (status === 'completed' && !rework && review !== 'pending')
  const continuable = input.live && !modeSwitched && !roleSwitched && status !== 'canceled' && status !== 'submission_unknown' && !sealed
  if (continuable) return { kind: 'continue', jobId: previous.job_id }
  const replaces = sealed || explicit ? explicit ?? { sourceId: input.ticketId, jobId: previous.job_id } : undefined
  return replaces ? { kind: 'submit', replacesJobRef: replaces } : { kind: 'submit' }
}

export interface ExecutionSubmitRequest {
  ticketId: string
  assignmentId: string
  text: string
  mode: LifecycleMode
  roleId?: string
  targetId?: string
  checks?: string[]
  outputs?: string[]
  peerJobId?: string
  caseId?: string
  replacesJobRef?: { sourceId: string; jobId: string }
}
export interface ExecutionContinueRequest {
  ticketId: string
  assignmentId: string
  jobId: string
  attemptId: string
  text?: string
  mode: LifecycleMode
  roleId?: string
  targetId?: string
  checks?: string[]
  outputs?: string[]
}
/** Identifiers and snapshot returned by the gateway. `sessionId` is `backendRunRef.sessionId` on the wire. */
export interface GatewayRun {
  jobId: string
  attemptId?: string
  a2aTaskId?: string
  sessionId?: string
  snapshot: ExecutionSnapshot
}
/** The four a2a-gateway methods this executor calls. Tests pass a fake. */
export interface A2AGatewayClient {
  execution_submit(request: ExecutionSubmitRequest): Promise<GatewayRun>
  execution_continue(request: ExecutionContinueRequest): Promise<GatewayRun>
  execution_get(request: { jobId: string }): Promise<GatewayRun>
  execution_cancel(request: { jobId: string; reason?: string }): Promise<void>
}
export interface A2AExecutorHost {
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'assignmentDelegation' | 'report' | 'inputsDelivered'>
  readonly store: {
    tickets: { get(id: string): Ticket | undefined; open(): Ticket[] }
    afterCommit(action: () => void): void
  }
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  readonly gateway: A2AGatewayClient
  paused(): boolean
  closing(): boolean
  superagent(id: string): Pick<Superagent, 'acpRoleId'> | undefined
  now?: () => string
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
  const nested = isRecord(record.result) ? record.result : isRecord(record.data) ? record.data : record
  return nested
}
/** Read a gateway JSON body, including `backendRunRef.sessionId` (and the snake_case form). */
export function gatewayRun(body: unknown, fallbackJobId?: string): GatewayRun {
  const record = unwrap(body)
  const ref = isRecord(record.backendRunRef) ? record.backendRunRef : isRecord(record.backend_run_ref) ? record.backend_run_ref : undefined
  const snapshotRecord = isRecord(record.snapshot) ? record.snapshot : record
  const proposals = Array.isArray(snapshotRecord.proposals) ? snapshotRecord.proposals.flatMap(item => isRecord(item) ? [{ kind: pickString(item, 'kind') ?? null }] : []) : undefined
  const count = snapshotRecord.pending_proposal_count ?? snapshotRecord.pendingProposalCount
  const jobId = pickString(record, 'jobId', 'job_id') ?? fallbackJobId
  if (!jobId) throw new Error('a2a-gateway returned no job id')
  return {
    jobId,
    ...pickString(record, 'attemptId', 'attempt_id') ? { attemptId: pickString(record, 'attemptId', 'attempt_id') } : {},
    ...pickString(record, 'a2aTaskId', 'a2a_task_id') ? { a2aTaskId: pickString(record, 'a2aTaskId', 'a2a_task_id') } : {},
    ...pickString(ref, 'sessionId', 'session_id') ?? pickString(record, 'sessionId', 'session_id')
      ? { sessionId: pickString(ref, 'sessionId', 'session_id') ?? pickString(record, 'sessionId', 'session_id') } : {},
    snapshot: {
      ...pickString(snapshotRecord, 'status') ? { status: pickString(snapshotRecord, 'status') } : {},
      ...pickString(snapshotRecord, 'review_status', 'reviewStatus') ? { review_status: pickString(snapshotRecord, 'review_status', 'reviewStatus') } : {},
      ...pickString(snapshotRecord, 'result_revision', 'resultRevision') ? { result_revision: pickString(snapshotRecord, 'result_revision', 'resultRevision') } : {},
      ...pickString(snapshotRecord, 'result_digest', 'resultDigest') ? { result_digest: pickString(snapshotRecord, 'result_digest', 'resultDigest') } : {},
      ...pickString(snapshotRecord, 'pending_approval_id', 'pendingApprovalId') ? { pending_approval_id: pickString(snapshotRecord, 'pending_approval_id', 'pendingApprovalId') } : {},
      ...typeof count === 'number' ? { pending_proposal_count: count } : {},
      ...proposals ? { proposals } : {},
      ...snapshotRecord.escalated === true ? { escalated: true } : {},
      ...snapshotRecord.escalated_to_human === true || snapshotRecord.escalatedToHuman === true ? { escalated_to_human: true } : {},
      ...pickString(snapshotRecord, 'requires_user_action', 'requiresUserAction') ? { requires_user_action: pickString(snapshotRecord, 'requires_user_action', 'requiresUserAction') } : {},
      ...pickString(snapshotRecord, 'summary') ? { summary: pickString(snapshotRecord, 'summary') } : {},
    },
  }
}
/**
 * POST `{baseUrl}/invoke` with `service_id: a2a-gateway` and one of `execution_submit`, `execution_continue`,
 * `execution_get`, `execution_cancel`. Defaults to `http://127.0.0.1:36814`.
 */
export function createLoopbackGateway(options: { baseUrl?: string; fetch?: typeof fetch; serviceId?: string; signal?: () => AbortSignal | undefined } = {}): A2AGatewayClient {
  const baseUrl = (options.baseUrl ?? A2A_GATEWAY_URL).replace(/\/$/, '')
  const fetchImpl = options.fetch ?? globalThis.fetch
  const serviceId = options.serviceId ?? 'a2a-gateway'
  const invoke = async (method: string, params: unknown, fallbackJobId?: string): Promise<GatewayRun> => {
    const response = await fetchImpl(`${baseUrl}/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ service_id: serviceId, method, params }),
      ...options.signal?.() ? { signal: options.signal() } : {},
    })
    if (!response.ok) throw new Error(`a2a-gateway ${method} failed: ${response.status}`)
    return gatewayRun(await response.json() as unknown, fallbackJobId)
  }
  return {
    execution_submit: request => invoke('execution_submit', request),
    execution_continue: request => invoke('execution_continue', request, request.jobId),
    execution_get: request => invoke('execution_get', request, request.jobId),
    async execution_cancel(request) {
      const response = await fetchImpl(`${baseUrl}/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ service_id: serviceId, method: 'execution_cancel', params: request }),
        ...options.signal?.() ? { signal: options.signal() } : {},
      })
      if (!response.ok) throw new Error(`a2a-gateway execution_cancel failed: ${response.status}`)
    },
  }
}

function workText(ticket: Ticket): string {
  const input = [...ticket.inputs].reverse().find(item => item.kind === 'text' || item.kind === 'note')
  if (input && (input.kind === 'text' || input.kind === 'note')) return input.text
  return ticket.execution?.assignment || ticket.title
}
/** Text of every input still waiting. Launch sends this once; delivery does not send it again. */
function pendingText(ticket: Ticket): string {
  const parts = ticket.undelivered.flatMap(id => {
    const text = inputText(ticket, id)
    return text ? [text] : []
  })
  return parts.length ? parts.join('\n\n') : workText(ticket)
}
function inputText(ticket: Ticket, inputId: string): string | undefined {
  const input = ticket.inputs.find(item => item.id === inputId)
  if (!input) return undefined
  if (input.kind === 'text' || input.kind === 'note') return input.text
  if (input.kind === 'trigger') return input.note
  return input.kind
}
/** The delegation spec stored on a team mandate, with the delegator's ACP role when the spec names none. */
export function delegationOf(ticket: Ticket, superagent: (id: string) => Pick<Superagent, 'acpRoleId'> | undefined): ResolvedDelegation {
  const basis = ticket.mandate.basis
  const spec = basis.via === 'team' ? basis.a2a : undefined
  const delegator = basis.via === 'team' ? basis.delegator : undefined
  const roleId = spec?.roleId ?? (delegator ? superagent(delegator)?.acpRoleId : undefined)
  return {
    mode: spec?.mode ?? 'formal',
    ...roleId ? { roleId } : {},
    ...spec?.targetId ? { targetId: spec.targetId } : {},
    ...spec?.checks?.length ? { checks: [...spec.checks] } : {},
    ...spec?.outputs?.length ? { outputs: [...spec.outputs] } : {},
    ...spec?.peerJobId ? { peerJobId: spec.peerJobId } : {},
    ...spec?.caseId ? { caseId: spec.caseId } : {},
    ...spec?.replacesJobId ? { replacesJobId: spec.replacesJobId } : {},
  }
}
function previousMirror(ticket: Ticket, assignmentId: string): DelegationMirror | undefined {
  return [...ticket.assignments].reverse().find(item => item.id !== assignmentId && item.delegation?.job_id)?.delegation
}
/** Build the snake_case mirror, keeping a session id the gateway already returned. */
export function mirrorFrom(jobId: string, attemptId: string | undefined, run: GatewayRun, spec: ResolvedDelegation, now: string, previous?: DelegationMirror): DelegationMirror {
  const status = normalizeStatus(run.snapshot.status ?? previous?.status)
  const review = normalizeReview(run.snapshot.review_status ?? previous?.review_status)
  const session = run.sessionId ?? (typeof previous?.session_id === 'string' ? previous.session_id : undefined)
  const stored: ExecutionStatus | undefined = status && status !== 'submission_unknown' ? status : undefined
  return {
    job_id: jobId,
    ...attemptId ? { attempt_id: attemptId } : {},
    ...run.a2aTaskId ? { a2a_task_id: run.a2aTaskId } : previous?.a2a_task_id ? { a2a_task_id: previous.a2a_task_id } : {},
    ...session ? { session_id: session } : {},
    ...spec.targetId ? { target_id: spec.targetId } : previous?.target_id ? { target_id: previous.target_id } : {},
    ...spec.roleId ? { role_id: spec.roleId } : previous?.role_id ? { role_id: previous.role_id } : {},
    lifecycle_mode: spec.mode,
    ...status === 'submission_unknown' ? { status: 'submission_unknown' as ExecutionStatus } : stored ? { status: stored } : {},
    ...run.snapshot.result_revision ? { result_revision: run.snapshot.result_revision } : previous?.result_revision ? { result_revision: previous.result_revision } : {},
    ...run.snapshot.result_digest ? { result_digest: run.snapshot.result_digest } : previous?.result_digest ? { result_digest: previous.result_digest } : {},
    ...review ? { review_status: review } : {},
    ...run.snapshot.pending_approval_id ? { pending_approval_id: run.snapshot.pending_approval_id } : {},
    ...typeof run.snapshot.pending_proposal_count === 'number' ? { pending_proposal_count: run.snapshot.pending_proposal_count } : {},
    updated_at: now,
  }
}

/**
 * Runs team delegations that belong on the a2a-gateway. Launch and delivery are effects; `stop` cancels after commit.
 * `resume` reads `execution_get` and never calls `assignmentInterrupted`.
 */
export class A2AExecutor {
  private tail: Promise<void> = Promise.resolve()
  constructor(private readonly host: A2AExecutorHost) {
    host.effects.handle('a2a-launch', payload => this.launch(payload), { limit: () => host.paused() ? 0 : 4, retry: [5000, 300_000] })
    host.effects.handle('a2a-delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }
  /** A remote delegation has no local directory. The ticket is returned unchanged so no worktree is prepared. */
  prepare(ticket: Ticket, _outcome?: unknown): Ticket { return ticket }
  /** A remote delegation has no local directory. */
  prepareDelegated(ticket: Ticket, _delegation?: unknown): Ticket { return ticket }
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('a2a-launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  deliver(ticket: Ticket, _assignment?: Assignment): void { this.host.effects.enqueue('a2a-delivery', ticket.id, { ticketId: ticket.id }) }
  /** After the ending transaction commits, cancel the remote job. A rolled-back end does not cancel it. */
  stop(_ticket: Ticket, assignment: Assignment, reason: string): void {
    const jobId = assignment.delegation?.job_id
    if (!jobId) return
    this.host.store.afterCommit(() => { void this.host.gateway.execution_cancel({ jobId, reason }).catch(() => { /* The next resume observes a job that is still there. */ }) })
  }
  install(): void {}
  /**
   * Reconcile open A2A assignments after a restart. A running job is read with `execution_get`; it is not interrupted.
   * A pending job is launched again.
   */
  resume(): void {
    for (const ticket of this.host.store.tickets.open().slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket)
      const latest = latestAssignment(ticket)
      if (running?.executor === 'a2a') this.track(this.reconcile(ticket, running))
      else if (latest?.executor === 'a2a' && latest.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
  }
  async shutdown(): Promise<void> { await this.settled() }
  dispose(): void {}
  activeCount(): number {
    return this.host.store.tickets.open().filter(ticket => runningAssignment(ticket)?.executor === 'a2a').length
  }
  /** Resolves when resume reconciliations started so far have finished. */
  settled(): Promise<void> { return this.tail }
  private now(): string { return this.host.now?.() ?? new Date().toISOString() }
  private track(work: Promise<void>): void {
    this.tail = this.tail.then(() => work, () => work)
  }
  private spec(ticket: Ticket): ResolvedDelegation { return delegationOf(ticket, id => this.host.superagent(id)) }
  /** Write the mirror before any later await, so `session_id` is durable as soon as the gateway returns it. */
  private writeMirror(ticketId: string, assignmentId: string, mirror: DelegationMirror): void {
    this.host.engine.assignmentDelegation(ticketId, assignmentId, mirror)
  }
  private async launch(payload: { ticketId: string; assignmentId: string }): Promise<void> {
    if (this.host.paused()) throw new Later('Processing is paused')
    const ticket = this.host.store.tickets.get(payload.ticketId)
    const assignment = ticket?.assignments.find(item => item.id === payload.assignmentId)
    if (!ticket || !liveTicket(ticket) || !assignment || assignment.state !== 'pending') return
    try {
      if (assignment.delegation?.job_id) {
        const run = await this.host.gateway.execution_get({ jobId: assignment.delegation.job_id })
        this.observe(ticket, assignment, run, assignment.delegation.attempt_id ?? undefined)
        return
      }
      const spec = this.spec(ticket)
      const boundary = jobBoundary({ ticketId: ticket.id, live: true, next: spec, previous: previousMirror(ticket, assignment.id), replacesJobId: spec.replacesJobId })
      const text = pendingText(ticket)
      const run = boundary.kind === 'continue'
        ? await this.continueJob(ticket, assignment, boundary.jobId, spec, text)
        : await this.host.gateway.execution_submit({
          ticketId: ticket.id, assignmentId: assignment.id, text, mode: spec.mode,
          ...spec.roleId ? { roleId: spec.roleId } : {}, ...spec.targetId ? { targetId: spec.targetId } : {},
          ...spec.checks?.length ? { checks: spec.checks } : {}, ...spec.outputs?.length ? { outputs: spec.outputs } : {},
          ...spec.peerJobId ? { peerJobId: spec.peerJobId } : {}, ...spec.caseId ? { caseId: spec.caseId } : {},
          ...boundary.replacesJobRef ? { replacesJobRef: boundary.replacesJobRef } : {},
        })
      const attemptId = boundary.kind === 'continue' ? undefined : run.attemptId
      this.observe(ticket, assignment, run, attemptId, boundary.kind === 'continue' ? boundary.jobId : undefined)
    } catch (error) {
      if (this.host.closing() || error instanceof Later) throw error
      this.fail(payload.ticketId, payload.assignmentId, error)
    }
  }
  private async continueJob(ticket: Ticket, assignment: Assignment, jobId: string, spec: ResolvedDelegation, text: string | undefined): Promise<GatewayRun> {
    const attemptId = `attempt-${randomUUID()}`
    const run = await this.host.gateway.execution_continue({
      ticketId: ticket.id, assignmentId: assignment.id, jobId, attemptId, mode: spec.mode,
      ...text ? { text } : {}, ...spec.roleId ? { roleId: spec.roleId } : {}, ...spec.targetId ? { targetId: spec.targetId } : {},
      ...spec.checks?.length ? { checks: spec.checks } : {}, ...spec.outputs?.length ? { outputs: spec.outputs } : {},
    })
    return { ...run, jobId: run.jobId || jobId, attemptId: run.attemptId ?? attemptId }
  }
  /**
   * Persist the gateway's ids, then mark the assignment running. `sessionId` is written in this turn, before `apply`
   * reports a terminal state.
   */
  private observe(ticket: Ticket, assignment: Assignment, run: GatewayRun, attemptId: string | undefined, continuedJobId?: string): void {
    const spec = this.spec(ticket)
    const previous = this.host.store.tickets.get(ticket.id)?.assignments.find(item => item.id === assignment.id)?.delegation ?? assignment.delegation
    const mirror = mirrorFrom(continuedJobId ?? run.jobId, attemptId ?? run.attemptId, run, spec, this.now(), previous)
    this.writeMirror(ticket.id, assignment.id, mirror)
    const current = this.host.store.tickets.get(ticket.id)
    const stored = current?.assignments.find(item => item.id === assignment.id)
    if (current && stored && stored.state !== 'running' && stored.state !== 'ended') {
      this.host.engine.assignmentStarted(ticket.id, assignment.id, { executor: 'a2a', delegation: mirror })
    }
    this.apply(ticket.id, assignment.id, run.snapshot)
  }
  private apply(ticketId: string, assignmentId: string, snapshot: ExecutionSnapshot): void {
    const mapped = mapExecutionToReport(snapshot)
    if (mapped.mirrorOnly) return
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket?.assignments.find(item => item.id === assignmentId)
    if (!ticket || !liveTicket(ticket) || !assignment || assignment.state === 'ended') return
    if (mapped.state === 'ready') {
      const same = assignment.report?.state === 'ready' && assignment.delegation?.result_revision === snapshot.result_revision
        && assignment.delegation?.result_digest === snapshot.result_digest
      if (same) return
      this.host.engine.report(ticketId, { state: 'ready', summary: snapshot.summary?.trim() || 'The remote result was accepted.' })
      return
    }
    if (mapped.state === 'blocked') {
      if (assignment.report?.state === 'blocked' && ticket.attention?.question === mapped.question) return
      this.host.engine.report(ticketId, { state: 'blocked', summary: snapshot.summary?.trim() || mapped.question || 'A person must decide.', question: mapped.question })
      return
    }
    if (assignment.report?.state === mapped.state) return
    if (mapped.state === 'waiting') {
      this.host.engine.report(ticketId, { state: 'waiting', summary: snapshot.summary?.trim() || 'The remote execution is waiting.' })
      return
    }
    if (mapped.state === 'failed') {
      this.host.engine.report(ticketId, { state: 'failed', summary: snapshot.summary?.trim() || 'The remote execution failed.' })
      return
    }
    if (mapped.state === 'dropped') this.host.engine.report(ticketId, { state: 'dropped', summary: snapshot.summary?.trim() || 'The remote execution was canceled.' })
  }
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
        // Launch already sent every input that was waiting when the assignment started.
        const prior = ticket.undelivered.filter(id => {
          const input = ticket.inputs.find(item => item.id === id)
          return !!input && !!assignment.startedAt && input.at <= assignment.startedAt
        })
        if (prior.length) {
          this.host.engine.inputsDelivered(ticketId, assignment.id, prior)
          continue
        }
        const boundary = jobBoundary({ ticketId, live: true, next: spec, previous: mirror, replacesJobId: spec.replacesJobId })
        const text = inputText(ticket, inputId)
        const run = boundary.kind === 'continue'
          ? await this.continueJob(ticket, assignment, boundary.jobId, spec, text)
          : await this.host.gateway.execution_submit({
            ticketId, assignmentId: assignment.id, text: text || workText(ticket), mode: spec.mode,
            ...spec.roleId ? { roleId: spec.roleId } : {}, ...spec.targetId ? { targetId: spec.targetId } : {},
            ...spec.checks?.length ? { checks: spec.checks } : {}, ...spec.outputs?.length ? { outputs: spec.outputs } : {},
            ...spec.peerJobId ? { peerJobId: spec.peerJobId } : {}, ...spec.caseId ? { caseId: spec.caseId } : {},
            ...boundary.replacesJobRef ? { replacesJobRef: boundary.replacesJobRef } : {},
          })
        const next = mirrorFrom(boundary.kind === 'continue' ? boundary.jobId : run.jobId, boundary.kind === 'continue' ? run.attemptId : run.attemptId, run, spec, this.now(), mirror)
        this.writeMirror(ticketId, assignment.id, next)
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
        this.apply(ticketId, assignment.id, run.snapshot)
      }
    } catch (error) {
      if (this.host.closing() || error instanceof Later) throw error
      const ticket = this.host.store.tickets.get(ticketId)
      const assignment = ticket ? runningAssignment(ticket) : undefined
      if (ticket && assignment && liveTicket(ticket)) this.fail(ticketId, assignment.id, error)
    }
  }
  private async reconcile(ticket: Ticket, assignment: Assignment): Promise<void> {
    const jobId = assignment.delegation?.job_id
    if (!jobId) return
    try {
      if (this.host.closing()) return
      const run = await this.host.gateway.execution_get({ jobId })
      const spec = this.spec(ticket)
      const mirror = mirrorFrom(jobId, run.attemptId ?? assignment.delegation?.attempt_id ?? undefined, run, spec, this.now(), assignment.delegation)
      this.writeMirror(ticket.id, assignment.id, mirror)
      this.apply(ticket.id, assignment.id, run.snapshot)
    } catch {
      // The assignment stays running. Interrupting it would discard a job the gateway may still be executing.
    }
  }
  private fail(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket?.assignments.find(item => item.id === assignmentId)
    if (!ticket || !liveTicket(ticket) || !assignment || assignment.state === 'ended' || assignment.report?.state === 'failed') return
    this.host.engine.report(ticketId, { state: 'failed', summary: error instanceof Error ? error.message : String(error) })
  }
}
