/**
 * Thin Coach tools for a specialist: inspect, approve, send back, or stop a team-delegated Ticket,
 * plus a queued note to that specialist's companion. The gateway is a port so tests never dial loopback.
 */
import { GOVERNANCE_PROPOSAL_KINDS, PROCESS_REQUEST_KINDS, type ReviewStatus } from '@1agents/dreammate-network'
import { z } from 'zod'
import { COACH_GATEWAY_METHODS, COACH_GATEWAY_SERVICE_ID, CoachContractError, GatewayContract, extractService, loadGatewayContract, type Manifest, type Service } from './gateway-manifest.ts'
import { latestAssignment, liveTicket, openTeam, outcomeMatchesDelegation, sessionIdOfSuperagent, UserError,
  type DeliveryReview, type DeliveryReviewVerdict, type PendingProcessRequest, type Superagent, type Team, type Ticket,
  type WorkerReport } from '../../core/index.ts'
import { key } from '../../core/ids.ts'
import { parseExecutionOutcomeFromResponse, parsePendingProcessRequests } from '../../executor/a2a.ts'
import type { Tool } from './tool.ts'

/** Local copy of `tool()` so this module does not import `tool.ts`, which would cycle through the executor. */
const tool = <S extends z.ZodType>(definition: Tool<S>): Tool => definition as unknown as Tool

/** The four Coach tools. `superagent_companion_note` is separate: it may be sent with no task. */
export const COACH_TOOL_NAMES = [
  'superagent_ticket_inspect',
  'superagent_ticket_approve',
  'superagent_ticket_reopen',
  'superagent_ticket_stop_or_escalate',
] as const
export const COMPANION_NOTE_TOOL = 'superagent_companion_note'
export const TARGETS_TOOL = 'superagent_targets'
export const EXEMPLAR_CAPTURE_TOOL = 'superagent_exemplar_capture'
export const EXEMPLARS_TOOL = 'superagent_exemplars'

export type ExemplarSourceKind = 'job' | 'dsh_session'

export type ExemplarCaptureSource =
  | { kind: 'job'; jobId: string }
  | { kind: 'dsh_session'; sessionId: string; host?: string; cwd?: string }

export interface ExemplarCaptureRequest {
  originSessionId?: string
  source: ExemplarCaptureSource
  artifactPaths?: string[]
  annotation: {
    whyWorthDistilling: string
    humanRedlines?: string[]
  }
  businessLine?: string
  targetRoleId?: string
  exemplarId?: string
}

export interface ExemplarListRequest {
  businessLine?: string
  targetRoleId?: string
  sourceKind?: ExemplarSourceKind
  limit?: number
}

/** Loopback a2a-gateway. Tests inject a fake port instead of dialing this. */
export const COACH_GATEWAY_ORIGIN = 'http://127.0.0.1:36814'

const DUAL_KEY = new Set<string>(GOVERNANCE_PROPOSAL_KINDS)
const PROCESS_KIND = new Set<string>(PROCESS_REQUEST_KINDS)
/**
 * §5.4 human-only fence: a `question` process request asks a person, so it sits on the same tier as a dual-key governance
 * proposal. A Coach may neither answer it nor accept a Ticket while one is open, and no `approval_id` route may bypass this.
 */
const HUMAN_ONLY_PROCESS_KINDS = new Set<string>(['question'])
/**
 * Statuses that close a proposal. `canceled` is the protocol spelling (one l).
 * `cancelled` is still accepted so an older gateway receipt is not treated as open.
 */
const CLOSED_PROPOSAL = new Set(['resolved', 'rejected', 'accepted', 'canceled', 'cancelled'])

/** Who acted. The live gateway requires this object on review, process answers, and continue. */
export interface CoachActor {
  kind: 'coach'
  agent: string
  sessionId: string
}

/** What the Coach asks the a2a-gateway. The default posts `{ method, params }` to `/invoke`. */
export interface CoachGatewayPort {
  executionGet(jobId: string, originSessionId: string): Promise<unknown>
  approvalsList(jobId: string, originSessionId: string): Promise<unknown>
  /** Real `ticket_get` is keyed by `jobId`. A job with no ticket yet resolves to `null`. */
  ticketGet(jobId: string, originSessionId: string): Promise<unknown>
  processAnswer(input: {
    jobId: string
    approvalId: string
    outcome: 'approved' | 'rejected'
    agent: string
    originSessionId: string
    stopTask?: boolean
    note?: string
    /** Defaults to `coach-answer:${jobId}:${approvalId}:${outcome}` when omitted. */
    clientRequestId?: string
  }): Promise<unknown>
  executionReview(input: {
    jobId: string
    attemptId: string
    resultRevision: string
    resultDigest: string
    reviewStatus: 'accepted' | 'changes_requested'
    originSessionId: string
    decidedBy: CoachActor
    note?: string
  }): Promise<unknown>
  executionContinue(input: {
    jobId: string
    originSessionId: string
    prompt: string
    clientRequestId?: string
    initiatedBy?: CoachActor
  }): Promise<unknown>
  executionCancel(jobId: string, originSessionId: string): Promise<unknown>
  /**
   * The port still says `sessionId` / `deliveryMode` / `originSessionId`.
   * The HTTP client sends the live names: `toSessionId` / `mode` / `fromSessionId`. `mode` is only `queue`.
   */
  sessionMessageSend(input: { sessionId: string; text: string; deliveryMode: 'queue'; summary?: string; correlation?: { ticket_id?: string; job_id?: string }; originSessionId: string }): Promise<unknown>
  /**
   * Bind a standing DSH Session to the gateway. Optional so a test double that never binds does not have to implement it.
   * The HTTP client validates `session_bind` only when the loaded manifest declares it.
   */
  sessionBind?(input: { originSessionId: string; host: string; sessionId: string }): Promise<unknown>
  /** List registered A2A execution targets/templates. Optional so minimal test doubles do not have to implement it. */
  targetList?(): Promise<unknown>
  /** Inspect one A2A execution target/template by id. Optional so minimal test doubles do not have to implement it. */
  targetGet?(targetId: string): Promise<unknown>
  /** Probe one A2A execution target's live health and connection status. Optional so minimal test doubles do not have to implement it. */
  targetProbe?(targetId: string): Promise<unknown>
  /** Freeze a strong prior job or DSH session into a read-only Exemplar. Optional so minimal test doubles do not have to implement it. */
  exemplarCapture?(input: ExemplarCaptureRequest): Promise<unknown>
  /** Inspect one frozen Exemplar by id. Optional so minimal test doubles do not have to implement it. */
  exemplarGet?(exemplarId: string): Promise<unknown>
  /** List frozen Exemplars with optional filters. Optional so minimal test doubles do not have to implement it. */
  exemplarList?(input?: ExemplarListRequest): Promise<unknown>
}

/** Local queue into a DSH Session. `mode` is only `queue` so a note cannot interrupt the specialist. */
export interface CompanionDelivery {
  prompt(sessionId: string, requestId: string, text: string, mode: 'queue'): Promise<void>
}

export interface CoachStore {
  tickets: { get(id: string): Ticket | undefined; list(): Ticket[] }
  team: { teams: { get(id: string): Team | undefined } }
}

export interface CoachEngine {
  report(ticketId: string, report: WorkerReport): Ticket
  stopTicket(ticketId: string, reason?: string): Ticket
  deliveryReview(ticketId: string, review: Omit<DeliveryReview, 'id' | 'at'>): Ticket
}

export interface CoachToolsHost {
  readonly superagent: Superagent
  readonly store: CoachStore
  readonly engine: CoachEngine
  readonly gateway: CoachGatewayPort
  /** Present when the companion Session lives in this DSH. Otherwise the note goes to the gateway, still queued. */
  readonly deliver?: CompanionDelivery
}

/**
 * Keys that mean the JSON body is already a gateway object. A job view's own `result`
 * (revision and digest) must not be treated as an RPC envelope.
 */
const DOMAIN_BODY_KEYS = [
  'jobId', 'job_id', 'executionStatus', 'delegationMirror', 'requests', 'requestId', 'reviewStatus', 'messageId', 'receipt',
  'atomicTaskReceipt', 'suggestedNextSteps', 'artifactLinks',
  'targets', 'target', 'targetId', 'health', 'connectionStatus', 'targetStatus',
  'exemplarId', 'exemplars', 'capturedAt', 'signalArtifactCount',
] as const

function isDomainBody(body: Record<string, unknown>): boolean {
  return DOMAIN_BODY_KEYS.some(name => body[name] !== undefined)
}
function invalidMethodParameters(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('Invalid method parameters')
}
/** A job that has not opened a ticket yet. Only an HTTP 400 with one of these phrases is absence, not failure. */
function ticketAbsent(text: string): boolean {
  const lower = text.toLowerCase()
  return text.includes('没有任务单') || lower.includes('no ticket') || lower.includes('not found')
}
function errorText(error: unknown): string {
  if (typeof error === 'string') return error
  const message = record(error)?.message
  return typeof message === 'string' ? message : ''
}

/** Where to read the L0 manifest, and whether a missing manifest must fail closed. */
export interface HttpCoachGatewayOptions {
  /** Preloaded node manifest or a single service. Used as-is; nothing is fetched. */
  manifest?: Manifest | Service
  /** Manifest URLs in priority order, for example `[`${origin}/manifest`, DEFAULT_NODE_MANIFEST_URL]`. */
  manifestUrls?: readonly string[]
  /**
   * When a manifest cannot be loaded, fail closed instead of calling `/invoke`.
   * Defaults to true when `manifest` or `manifestUrls` is set and this is not explicitly false.
   */
  requireManifest?: boolean
  /** Service id inside the manifest. Defaults to `a2a-gateway`. */
  serviceId?: string
}

/**
 * HTTP client for the a2a-gateway `/invoke` entry. The body is only `{ method, params }` — no `service_id`.
 * Method names and parameter keys match the deployed gateway's `.strict()` schemas.
 * With a manifest, params are checked before `fetch` and a typed `returns` schema is checked after a success.
 */
export class HttpCoachGateway implements CoachGatewayPort {
  private readonly origin?: string
  private readonly fetchImpl: typeof fetch
  private readonly options: HttpCoachGatewayOptions
  private contract?: GatewayContract
  private loading?: Promise<GatewayContract>
  constructor(origin?: string, fetchImpl: typeof fetch = fetch, options: HttpCoachGatewayOptions = {}) {
    this.origin = origin
    this.fetchImpl = fetchImpl
    this.options = options
  }
  /**
   * Resolve and cache the gateway contract. A failed load is not cached, so a later call can recover.
   * An injected `manifest` is parsed without a network call. Otherwise `manifestUrls` are tried in order.
   */
  async loadContract(): Promise<GatewayContract> {
    if (this.contract) return this.contract
    if (!this.loading) {
      this.loading = this.readContract().then(contract => {
        this.contract = contract
        return contract
      }).finally(() => { this.loading = undefined })
    }
    return this.loading
  }
  async executionGet(jobId: string, originSessionId: string): Promise<unknown> {
    const contract = await this.contractForSend()
    if (contract) {
      const params = contract.supportsParam('execution_get', 'includeDelegationMirror')
        ? { originSessionId, jobId, includeDelegationMirror: true }
        : { originSessionId, jobId }
      return this.invoke('execution_get', params)
    }
    try { return await this.invoke('execution_get', { originSessionId, jobId, includeDelegationMirror: true }) }
    catch (error) {
      if (!invalidMethodParameters(error)) throw error
      return this.invoke('execution_get', { originSessionId, jobId })
    }
  }
  approvalsList(jobId: string, originSessionId: string): Promise<unknown> {
    return this.invoke('execution_process_requests', { originSessionId, jobId })
  }
  ticketGet(jobId: string, originSessionId: string): Promise<unknown> {
    return this.invoke('ticket_get', { originSessionId, jobId }, { missingTicket: true })
  }
  processAnswer(input: { jobId: string; approvalId: string; outcome: 'approved' | 'rejected'; agent: string; originSessionId: string; stopTask?: boolean; note?: string; clientRequestId?: string }): Promise<unknown> {
    return this.invoke('execution_process_answer', {
      originSessionId: input.originSessionId, jobId: input.jobId, requestId: input.approvalId,
      clientRequestId: input.clientRequestId ?? `coach-answer:${input.jobId}:${input.approvalId}:${input.outcome}`,
      outcome: input.outcome,
      ...input.stopTask ? { stopTask: true } : {},
      ...input.note ? { note: input.note } : {},
      decidedBy: { kind: 'coach', agent: input.agent, sessionId: input.originSessionId },
    })
  }
  executionReview(input: { jobId: string; attemptId: string; resultRevision: string; resultDigest: string; reviewStatus: ReviewStatus; originSessionId: string; decidedBy: CoachActor; note?: string }): Promise<unknown> {
    return this.invoke('execution_review', {
      originSessionId: input.originSessionId, jobId: input.jobId, attemptId: input.attemptId,
      resultRevision: input.resultRevision, resultDigest: input.resultDigest, reviewStatus: input.reviewStatus,
      ...input.note ? { note: input.note } : {},
      decidedBy: input.decidedBy,
    })
  }
  executionContinue(input: { jobId: string; originSessionId: string; prompt: string; clientRequestId?: string; initiatedBy?: CoachActor }): Promise<unknown> {
    return this.invoke('execution_continue', {
      originSessionId: input.originSessionId, jobId: input.jobId, input: { prompt: input.prompt },
      clientRequestId: input.clientRequestId ?? `coach-continue:${input.jobId}:${key(input.prompt)}`,
      ...input.initiatedBy ? { initiatedBy: input.initiatedBy } : {},
    })
  }
  executionCancel(jobId: string, originSessionId: string): Promise<unknown> { return this.invoke('execution_cancel', { originSessionId, jobId }) }
  sessionMessageSend(input: { sessionId: string; text: string; deliveryMode: 'queue'; summary?: string; correlation?: { ticket_id?: string; job_id?: string }; originSessionId: string }): Promise<unknown> {
    return this.invoke('session_message_send', {
      fromSessionId: input.originSessionId, toSessionId: input.sessionId, text: input.text, mode: input.deliveryMode,
      ...input.summary ? { summary: input.summary } : {},
      ...input.correlation ? { correlation: input.correlation } : {},
    })
  }
  /** `session_bind` is checked against the manifest only when that manifest declares the method. */
  sessionBind(input: { originSessionId: string; host: string; sessionId: string }): Promise<unknown> {
    return this.invoke('session_bind', { originSessionId: input.originSessionId, host: input.host, sessionId: input.sessionId }, { ifDeclared: true })
  }
  /** Optional target discovery RPCs: not required to load older manifests, but fail closed if absent from a loaded manifest when called. */
  targetList(): Promise<unknown> {
    return this.invoke('execution_target_list', {})
  }
  targetGet(targetId: string): Promise<unknown> {
    return this.invoke('execution_target_get', { targetId })
  }
  targetProbe(targetId: string): Promise<unknown> {
    return this.invoke('execution_target_probe', { targetId })
  }
  /** Optional exemplar RPCs: not required to load older manifests, but fail closed if absent from a loaded manifest when called. */
  exemplarCapture(input: ExemplarCaptureRequest): Promise<unknown> {
    const source = input.source.kind === 'job'
      ? { kind: 'job' as const, jobId: input.source.jobId }
      : {
          kind: 'dsh_session' as const,
          sessionId: input.source.sessionId,
          ...input.source.host !== undefined ? { host: input.source.host } : {},
          ...input.source.cwd !== undefined ? { cwd: input.source.cwd } : {},
        }
    return this.invoke('exemplar_capture', {
      ...input.originSessionId !== undefined ? { originSessionId: input.originSessionId } : {},
      source,
      ...input.artifactPaths !== undefined ? { artifactPaths: input.artifactPaths } : {},
      annotation: {
        whyWorthDistilling: input.annotation.whyWorthDistilling,
        ...input.annotation.humanRedlines !== undefined ? { humanRedlines: input.annotation.humanRedlines } : {},
      },
      ...input.businessLine !== undefined ? { businessLine: input.businessLine } : {},
      ...input.targetRoleId !== undefined ? { targetRoleId: input.targetRoleId } : {},
      ...input.exemplarId !== undefined ? { exemplarId: input.exemplarId } : {},
    })
  }
  exemplarGet(exemplarId: string): Promise<unknown> {
    return this.invoke('exemplar_get', { exemplarId })
  }
  exemplarList(input: ExemplarListRequest = {}): Promise<unknown> {
    return this.invoke('exemplar_list', {
      ...input.businessLine !== undefined ? { businessLine: input.businessLine } : {},
      ...input.targetRoleId !== undefined ? { targetRoleId: input.targetRoleId } : {},
      ...input.sourceKind !== undefined ? { sourceKind: input.sourceKind } : {},
      ...input.limit !== undefined ? { limit: input.limit } : {},
    })
  }
  /** A manifest was supplied, or the caller asked to require one. Without either, the legacy client is unchanged. */
  private wantsContract(): boolean {
    return this.options.manifest !== undefined || this.options.manifestUrls !== undefined || this.options.requireManifest === true
  }
  /** Fail closed unless the caller explicitly opted out. Supplying a manifest or URL list defaults this to true. */
  private mustHaveContract(): boolean {
    if (this.options.requireManifest === false) return false
    if (this.options.requireManifest === true) return true
    return this.options.manifest !== undefined || this.options.manifestUrls !== undefined
  }
  private async contractForSend(): Promise<GatewayContract | undefined> {
    if (!this.wantsContract()) return undefined
    try { return await this.loadContract() }
    catch (error) {
      if (this.mustHaveContract()) throw error
      return undefined
    }
  }
  private async readContract(): Promise<GatewayContract> {
    const serviceId = this.options.serviceId?.trim() || COACH_GATEWAY_SERVICE_ID
    if (this.options.manifest !== undefined) {
      const service = extractService(this.options.manifest, serviceId)
      const contract = new GatewayContract(service)
      contract.assertRequiredMethods(COACH_GATEWAY_METHODS)
      return contract
    }
    if (this.options.manifestUrls !== undefined) {
      return loadGatewayContract({ manifestUrls: this.options.manifestUrls, serviceId, fetchImpl: this.fetchImpl, requiredMethods: COACH_GATEWAY_METHODS })
    }
    throw new CoachContractError('MANIFEST_UNAVAILABLE', 'no coach gateway manifest was provided')
  }
  /** Use an explicit origin. Otherwise prefer the manifest's HTTP `base_url`, then the loopback default. */
  private endpoint(): string {
    const base = (this.origin ?? this.contract?.baseUrl ?? COACH_GATEWAY_ORIGIN).replace(/\/+$/, '')
    return `${base}/invoke`
  }
  private async invoke(method: string, params: Record<string, unknown>, options?: { missingTicket?: boolean; ifDeclared?: boolean }): Promise<unknown> {
    const contract = await this.contractForSend()
    if (contract && (!options?.ifDeclared || contract.declares(method))) contract.validateParams(method, params)
    const response = await this.fetchImpl(this.endpoint(), { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, params }) })
    const text = await response.text()
    if (options?.missingTicket && response.status === 400 && ticketAbsent(text)) return null
    let parsed: unknown
    try { parsed = text ? JSON.parse(text) as unknown : {} }
    catch (error) {
      if (!response.ok) throw new Error(`a2a-gateway ${method} failed (${response.status})${text ? `: ${text}` : ''}`)
      throw error
    }
    if (!response.ok) throw new Error(`a2a-gateway ${method} failed (${response.status})${text ? `: ${text}` : ''}`)
    const body = record(parsed)
    if (body?.error) {
      const message = errorText(body.error)
      throw new Error(message || `a2a-gateway ${method} failed`)
    }
    const result = !body ? parsed : !isDomainBody(body) && 'result' in body ? body.result : body
    contract?.validateReturns(method, result)
    return result
  }
}

const TicketId = z.string().trim().min(1).max(200)
const Note = z.string().trim().min(1).max(4000).optional()

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
interface ProposalScan { proposals: { kind: string; status?: string; id?: string }[]; unrecognized: boolean }
/** A proposal the gateway did not shape as a known kind is not skipped: the caller must fail closed. */
const PROPOSAL_LISTS = ['proposals', 'pending_proposals', 'approvals', 'pending_approvals', 'requests'] as const
/** An approvals payload may be the array itself or `{ approvals | proposals: [...] }`. Both are scanned. */
function proposalItems(value: unknown): { items: unknown[]; unrecognized: boolean } | undefined {
  if (Array.isArray(value)) return { items: value, unrecognized: false }
  const row = record(value)
  if (!row) return undefined
  const items: unknown[] = []
  let present = false
  let unrecognized = false
  for (const key of PROPOSAL_LISTS) {
    if (row[key] === undefined) continue
    present = true
    if (!Array.isArray(row[key])) unrecognized = true
    else items.push(...row[key])
  }
  return present ? { items, unrecognized } : undefined
}
function proposalsOf(value: unknown): ProposalScan {
  const found = proposalItems(value)
  if (!found) return { proposals: [], unrecognized: false }
  if (found.unrecognized) return { proposals: [], unrecognized: true }
  const list = found.items
  const proposals: ProposalScan['proposals'] = []
  let unrecognized = false
  for (const item of list) {
    if (typeof item === 'string') {
      if (DUAL_KEY.has(item) || PROCESS_KIND.has(item)) proposals.push({ kind: item })
      else unrecognized = true
      continue
    }
    const proposal = record(item)
    const kind = typeof proposal?.kind === 'string' ? proposal.kind : typeof proposal?.proposal_kind === 'string' ? proposal.proposal_kind : undefined
    if (!proposal || !kind || (!DUAL_KEY.has(kind) && !PROCESS_KIND.has(kind))) { unrecognized = true; continue }
    const status = typeof proposal.status === 'string' ? proposal.status : undefined
    const id = proposalId(proposal)
    proposals.push({ kind, ...status ? { status } : {}, ...id ? { id } : {} })
  }
  return { proposals, unrecognized }
}
function countOf(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((max, item) => Math.max(max, countOf(item)), 0)
  const count = record(value)?.pending_proposal_count ?? record(value)?.pendingProposalCount
  return typeof count === 'number' && Number.isFinite(count) ? count : 0
}
/**
 * Open dual-key proposals, open human-only process requests (`question`), a positive pending count, or a proposal shape we
 * cannot name, block every accept. A question belongs here because only a person may answer it (§5.4).
 *
 * `stored` is the Assignment's own `pendingRequests`. The gateway is allowed to answer a poll with no request signal at all
 * (a quiet poll), and on such a poll the stored list is the only proof that a person is owed an answer, so the fence reads
 * it beside the gateway payloads instead of trusting that one of them repeats the request.
 */
function dualKey(sources: unknown[], stored: readonly PendingProcessRequest[] = []): { blocked: boolean; kind: string } {
  const scans = sources.map(proposalsOf)
  if (scans.some(scan => scan.unrecognized)) return { blocked: true, kind: 'unrecognized' }
  const open = scans.flatMap(scan => scan.proposals)
    .filter(item => (DUAL_KEY.has(item.kind) || HUMAN_ONLY_PROCESS_KINDS.has(item.kind)) && !CLOSED_PROPOSAL.has(item.status ?? ''))
  // A `question` may arrive as the gateway's singular `pendingProcessRequest`, inside an approvals list, or only on the
  // Assignment; the shared sanitizer reads every live shape and the stored list is added verbatim.
  const humanOnlyRequest = [...stored, ...sources.flatMap(source => parsePendingProcessRequests(source) ?? [])]
    .find(request => HUMAN_ONLY_PROCESS_KINDS.has(request.kind))
  let count = 0
  for (const source of sources) count = Math.max(count, countOf(source))
  // Name the human-only kind first: it is the reason a Coach cannot take this Ticket any further.
  const humanOnly = open.find(item => HUMAN_ONLY_PROCESS_KINDS.has(item.kind)) ?? humanOnlyRequest
  const kind = humanOnly?.kind ?? open[0]?.kind ?? (count > 0 ? 'pending' : '')
  return { blocked: open.length > 0 || !!humanOnlyRequest || count > 0, kind }
}
/**
 * The scalar `pending_approval_id` a delegation mirror can carry with no structured request row: an id-named approval whose
 * kind nobody stated. The gateway payload is read first (its top level, then its own mirror) and the Assignment's stored
 * mirror is the fallback, because a quiet poll is allowed to repeat nothing.
 *
 * It counts as resolved once `execution` explicitly answers that nothing is pending and carries no id of its own (the
 * stored id is stale then), or once a structured source already names the id: that row's kind is the more specific
 * evidence, so {@link dualKey} and {@link approvalOf} decide it instead of this fallback.
 */
function openMirrorApproval(execution: unknown, delegation: { pending_approval_id?: string | null } | undefined,
  sources: readonly unknown[], stored: readonly PendingProcessRequest[]): string | undefined {
  const reported = field(execution, 'pendingApprovalId', 'pending_approval_id')
    ?? field(record(execution)?.delegationMirror, 'pending_approval_id', 'pendingApprovalId')
  const answered = parsePendingProcessRequests(execution)
  const cleared = Array.isArray(answered) && answered.length === 0
  const open = reported ?? (cleared ? undefined : presentString(delegation?.pending_approval_id))
  if (!open) return undefined
  if (stored.some(request => request.requestId === open)) return undefined
  if (sources.some(source => (parsePendingProcessRequests(source) ?? []).some(request => request.requestId === open))) return undefined
  return approvalOf([...sources], open) ? undefined : open
}
/**
 * Surface the id-named mirror approval the gateway never shaped as a request row, so the Coach never reads `[]` while the
 * executor is asking a person on `pending_approval_id`. Its kind is unknown, so it stays the human-only `question` and the
 * fence treats it exactly like an unanswered question.
 */
function withMirrorApproval(requests: readonly PendingProcessRequest[], approvalId: string | undefined,
  jobId: string | undefined, attemptId: string | undefined): PendingProcessRequest[] {
  if (!approvalId || requests.some(request => request.requestId === approvalId)) return [...requests]
  return [...requests, { requestId: approvalId, kind: 'question',
    ...jobId ? { sourceJobId: jobId } : {}, ...attemptId ? { attemptId } : {} }]
}
/** The process request `approvalId` names, from an approvals list or a ticket payload. Missing or shapeless is not a pass. */
function approvalOf(sources: unknown[], approvalId: string): { kind: string } | undefined {
  const items: unknown[] = []
  for (const source of sources) {
    if (Array.isArray(source)) items.push(...source)
    const row = record(source)
    for (const key of ['approvals', 'requests', 'pending_approvals'] as const) {
      const list = row?.[key]
      if (Array.isArray(list)) items.push(...list)
    }
  }
  for (const item of items) {
    const row = record(item)
    if (!row) continue
    const id = proposalId(row)
    if (id !== approvalId) continue
    const kind = typeof row.kind === 'string' ? row.kind : typeof row.proposal_kind === 'string' ? row.proposal_kind : ''
    return { kind }
  }
  return undefined
}
/** `id`, the live `requestId` (`prc-...`), or the older `approval_id`. */
function proposalId(row: Record<string, unknown>): string | undefined {
  return presentString(row.id) ?? presentString(row.requestId) ?? presentString(row.approval_id)
}
function presentString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
function field(value: unknown, ...keys: string[]): string | undefined {
  const row = record(value)
  if (!row) return undefined
  for (const name of keys) {
    const found = presentString(row[name])
    if (found) return found
  }
  return undefined
}
function jobIdOf(ticket: Ticket): string | undefined {
  return presentString(latestAssignment(ticket)?.delegation?.job_id)
}
/** `execution.currentAttemptId`, then `attemptId`, then the mirror, then the stored delegation. */
function attemptIdOf(execution: unknown, delegation: { attempt_id?: string | null } | undefined): string | undefined {
  return field(execution, 'currentAttemptId', 'attemptId') ?? field(record(execution)?.delegationMirror, 'attempt_id') ?? presentString(delegation?.attempt_id)
}
function revisionOf(execution: unknown, delegation: { result_revision?: string | null } | undefined): string | undefined {
  return field(record(execution)?.result, 'resultRevision') ?? field(record(execution)?.delegationMirror, 'result_revision') ?? presentString(delegation?.result_revision)
}
function digestOf(execution: unknown, delegation: { result_digest?: string | null } | undefined): string | undefined {
  return field(record(execution)?.result, 'resultDigest') ?? field(record(execution)?.delegationMirror, 'result_digest') ?? presentString(delegation?.result_digest)
}
function coachActor(host: CoachToolsHost, originSessionId: string): CoachActor {
  return { kind: 'coach', agent: host.superagent.id, sessionId: originSessionId }
}
function owns(host: CoachToolsHost, ticket: Ticket): boolean {
  const basis = ticket.mandate.basis
  if (basis.via !== 'team') return false
  if (basis.delegator === host.superagent.id) return true
  const team = host.store.team.teams.get(basis.team)
  return !!team && openTeam(team) && team.memberIds.includes(host.superagent.id)
}
function requireOwned(host: CoachToolsHost, ticketId: string): Ticket {
  const ticket = host.store.tickets.get(ticketId)
  if (!ticket) throw new UserError('unknownTicket')
  if (!owns(host, ticket)) throw new UserError('ticketNotYours')
  return ticket
}
/** One echoed field. CamelCase and snake_case may both be present; if they disagree the review did not land. */
function echoed(row: Record<string, unknown>, snake: string, camel: string): { value?: string; conflict: boolean } {
  const left = row[snake]
  const right = row[camel]
  const snakeValue = typeof left === 'string' ? left : undefined
  const camelValue = typeof right === 'string' ? right : undefined
  if (snakeValue !== undefined && camelValue !== undefined && snakeValue !== camelValue) return { conflict: true }
  return { value: snakeValue ?? camelValue, conflict: false }
}
/**
 * Fail closed. `null`, `{}`, an error, and a body without a review status are not a successful review.
 * CamelCase (`reviewStatus`, `resultRevision`, `resultDigest`) and snake_case are both accepted.
 * A returned revision or digest must match the one we sent.
 */
function reviewOk(result: unknown, expected: 'accepted' | 'changes_requested', lock?: { revision?: string; digest?: string }): boolean {
  const row = record(result)
  if (!row) return false
  if (row.conflict === true || row.ok === false || row.error) return false
  const status = echoed(row, 'review_status', 'reviewStatus')
  if (status.conflict || status.value !== expected) return false
  const revision = echoed(row, 'result_revision', 'resultRevision')
  const digest = echoed(row, 'result_digest', 'resultDigest')
  if (revision.conflict || digest.conflict) return false
  if (lock?.revision && revision.value !== undefined && revision.value !== lock.revision) return false
  if (lock?.digest && digest.value !== undefined && digest.value !== lock.digest) return false
  return true
}
/**
 * Queue a low-noise note to the specialist's companion. A missing role sends nothing.
 * Delivery is not awaited: a failure must not undo the review that already landed.
 */
function signalCompanion(host: CoachToolsHost, event: 'reopen' | 'accepted', ticketId: string, jobId: string, summary: string): void {
  if (!host.superagent.companionRoleId?.trim()) return
  const sessionId = `superagent-companion-${host.superagent.id}`
  const text = [`Companion signal: ${event}`, `ticket_id: ${ticketId}`, `job_id: ${jobId}`, summary].join('\n')
  const origin = sessionIdOfSuperagent(host.superagent)
  try {
    const pending = host.deliver
      ? host.deliver.prompt(sessionId, `companion-signal:${event}:${ticketId}:${key(summary)}`, text, 'queue')
      : host.gateway.sessionMessageSend({ sessionId, text, deliveryMode: 'queue', summary: summary.slice(0, 240), originSessionId: origin,
        correlation: { ticket_id: ticketId, job_id: jobId } })
    void Promise.resolve(pending).catch(() => { /* The review is already recorded. */ })
  } catch { /* A synchronous delivery failure is the same: the review stays. */ }
}
async function reviewed(run: Promise<unknown>, expected: 'accepted' | 'changes_requested', lock?: { revision?: string; digest?: string }): Promise<unknown> {
  let result: unknown
  try { result = await run } catch (error) {
    throw new UserError('reviewConflict', { error: error instanceof Error ? error.message : String(error) })
  }
  if (!reviewOk(result, expected, lock)) throw new UserError('reviewConflict', { error: 'gateway review was not accepted' })
  return result
}

/** Compact summary of one A2A execution target/template returned by `superagent_targets`. */
export interface TargetSummary {
  targetId?: string
  kind?: string
  name?: string
  description?: string
  enabled?: boolean
  lifecycle?: string
  domain?: string
  tags?: string[]
  roleId?: string
  targetStatus?: string
  connectionStatus?: string
}
function clip(value: string | undefined, max = 500): string | undefined {
  if (!value) return undefined
  return value.length > max ? `${value.slice(0, max - 3)}...` : value
}
function unwrapTarget(raw: unknown): Record<string, unknown> | undefined {
  const row = record(raw)
  if (!row) return undefined
  return record(row.target) ?? row
}
function extractTargetList(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw
  const row = record(raw)
  if (!row) return []
  if (Array.isArray(row.targets)) return row.targets
  if (Array.isArray(row.items)) return row.items
  return []
}
function summarizeTarget(raw: unknown): TargetSummary {
  const row = unwrapTarget(raw)
  if (!row) return {}
  const targetId = presentString(row.targetId) ?? presentString(row.id) ?? presentString(row.target_id)
  const kind = presentString(row.kind)
  const name = presentString(row.name) ?? presentString(row.displayName) ?? presentString(row.label)
  const description = clip(presentString(row.description))
  const enabled = typeof row.enabled === 'boolean' ? row.enabled : undefined
  const lifecycle = presentString(row.lifecycle) ?? presentString(record(row.development)?.channel)
  const domain = presentString(row.domain)
  const tags = Array.isArray(row.tags)
    ? row.tags.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim())
    : undefined
  const roleId = presentString(row.roleId) ?? presentString(record(row.binding)?.roleId) ?? presentString(record(row.defaults)?.roleId)
  const status = record(row.status)
  const health = record(row.health)
  const targetStatus = presentString(row.targetStatus) ?? presentString(status?.targetStatus) ?? presentString(health?.targetStatus)
  const connectionStatus = presentString(row.connectionStatus) ?? presentString(status?.connectionStatus) ?? presentString(health?.connectionStatus)
  return {
    ...targetId ? { targetId } : {},
    ...kind ? { kind } : {},
    ...name ? { name } : {},
    ...description ? { description } : {},
    ...enabled !== undefined ? { enabled } : {},
    ...lifecycle ? { lifecycle } : {},
    ...domain ? { domain } : {},
    ...tags?.length ? { tags } : {},
    ...roleId ? { roleId } : {},
    ...targetStatus ? { targetStatus } : {},
    ...connectionStatus ? { connectionStatus } : {},
  }
}
function summarizeProbe(raw: unknown): Record<string, unknown> {
  const outer = record(raw)
  if (!outer) return {}
  const row = record(outer.probe) ?? outer
  const healthObj = record(row.health)
  const health = presentString(row.health) ?? presentString(healthObj?.status)
  const ok = typeof row.ok === 'boolean' ? row.ok : typeof healthObj?.ok === 'boolean' ? healthObj.ok : undefined
  const reachable = typeof row.reachable === 'boolean' ? row.reachable : typeof healthObj?.reachable === 'boolean' ? healthObj.reachable : undefined
  const healthy = typeof row.healthy === 'boolean' ? row.healthy : typeof healthObj?.healthy === 'boolean' ? healthObj.healthy : undefined
  const targetStatus = presentString(row.targetStatus) ?? presentString(healthObj?.targetStatus)
  const connectionStatus = presentString(row.connectionStatus) ?? presentString(healthObj?.connectionStatus)
  const latencyMs = typeof row.latencyMs === 'number' && Number.isFinite(row.latencyMs) ? row.latencyMs
    : typeof healthObj?.latencyMs === 'number' && Number.isFinite(healthObj.latencyMs) ? healthObj.latencyMs : undefined
  const checkedAt = presentString(row.checkedAt) ?? presentString(healthObj?.checkedAt)
  const error = clip(presentString(row.error) ?? presentString(healthObj?.error))
  const message = clip(presentString(row.message) ?? presentString(healthObj?.message))
  return {
    ...ok !== undefined ? { ok } : {},
    ...reachable !== undefined ? { reachable } : {},
    ...healthy !== undefined ? { healthy } : {},
    ...health ? { health } : {},
    ...targetStatus ? { targetStatus } : {},
    ...connectionStatus ? { connectionStatus } : {},
    ...latencyMs !== undefined ? { latencyMs } : {},
    ...checkedAt ? { checkedAt } : {},
    ...error ? { error } : {},
    ...message ? { message } : {},
  }
}
function matchesTargetFilters(item: TargetSummary, filters: { domain?: string; tag?: string; lifecycle?: 'trial' | 'formal'; kind?: string; enabled_only?: boolean }): boolean {
  if (filters.enabled_only && item.enabled === false) return false
  if (filters.kind && item.kind?.toLowerCase() !== filters.kind.toLowerCase()) return false
  if (filters.lifecycle && item.lifecycle !== filters.lifecycle) return false
  if (filters.domain && item.domain?.toLowerCase() !== filters.domain.toLowerCase()) return false
  if (filters.tag && !item.tags?.some(tag => tag.toLowerCase() === filters.tag!.toLowerCase())) return false
  return true
}

const OBSERVED_COST_KEYS = [
  'turns', 'steps', 'attempts', 'totalTokens', 'cacheReadTokens', 'decodeTokens',
  'uncachedInputTokens', 'outputTokens', 'llmMs', 'toolMs', 'durationMs',
] as const
const MAX_SIGNAL_ARTIFACTS = 20

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
function unwrapExemplar(raw: unknown): Record<string, unknown> | undefined {
  const row = record(raw)
  if (!row) return undefined
  return record(row.exemplar) ?? row
}
function summarizeObservedCost(raw: unknown): Record<string, number> | undefined {
  const row = record(raw)
  if (!row) return undefined
  const cost: Record<string, number> = {}
  for (const name of OBSERVED_COST_KEYS) {
    const value = finiteNumber(row[name])
    if (value !== undefined) cost[name] = value
  }
  return Object.keys(cost).length > 0 ? cost : undefined
}
function summarizeAnnotation(raw: unknown): { whyWorthDistilling?: string; humanRedlines?: string[] } | undefined {
  const row = record(raw)
  if (!row) return undefined
  const whyWorthDistilling = clip(presentString(row.whyWorthDistilling), 500)
  const humanRedlines = Array.isArray(row.humanRedlines)
    ? row.humanRedlines
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 20)
        .map(item => clip(item.trim(), 200)!)
    : undefined
  if (!whyWorthDistilling && !humanRedlines?.length) return undefined
  return {
    ...whyWorthDistilling ? { whyWorthDistilling } : {},
    ...humanRedlines?.length ? { humanRedlines } : {},
  }
}
function summarizeSignalArtifact(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw === 'string' && raw.trim()) return { path: clip(raw.trim(), 300) }
  const row = record(raw)
  if (!row) return undefined
  const name = clip(presentString(row.name) ?? presentString(row.relativePath) ?? presentString(row.filename), 200)
  const path = clip(presentString(row.path) ?? presentString(row.copiedPath) ?? presentString(row.sourcePath), 300)
  const kind = presentString(row.kind) ?? presentString(row.category) ?? presentString(row.mimeType)
  const bytes = finiteNumber(row.bytes) ?? finiteNumber(row.size) ?? finiteNumber(row.sizeBytes)
  const sha256 = clip(presentString(row.sha256), 64)
  if (!name && !path && !kind && bytes === undefined && !sha256) return undefined
  return {
    ...name ? { name } : {},
    ...path ? { path } : {},
    ...kind ? { kind } : {},
    ...bytes !== undefined ? { bytes } : {},
    ...sha256 ? { sha256 } : {},
  }
}
function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}
function summarizeExemplarCapture(raw: unknown): Record<string, unknown> {
  const row = unwrapExemplar(raw)
  if (!row) return {}
  const source = record(row.source)
  const exemplarId = presentString(row.exemplarId)
  const schemaVersion = trimmedString(row.schemaVersion)
  const lifecycle = presentString(row.lifecycle)
  const businessLine = presentString(row.businessLine)
  const targetRoleId = presentString(row.targetRoleId)
  const sourceKind = presentString(source?.kind) ?? presentString(row.sourceKind)
  const sourceId = presentString(source?.jobId) ?? presentString(source?.sessionId) ?? presentString(row.sourceId)
  const observedCost = summarizeObservedCost(row.observedCost)
  const signalArtifactCount = finiteNumber(row.signalArtifactCount)
  const discardedNoiseCount = finiteNumber(row.discardedNoiseCount)
  const exemplarDir = clip(presentString(row.exemplarDir), 1000)
  const manifestPath = clip(presentString(row.manifestPath), 1000)
  const digest = presentString(row.digest)
  const idempotentReplay = typeof row.idempotentReplay === 'boolean' ? row.idempotentReplay : undefined
  return {
    ...exemplarId ? { exemplarId } : {},
    ...schemaVersion ? { schemaVersion } : {},
    ...lifecycle ? { lifecycle } : {},
    ...businessLine ? { businessLine } : {},
    ...targetRoleId ? { targetRoleId } : {},
    ...sourceKind ? { sourceKind } : {},
    ...sourceId ? { sourceId } : {},
    ...observedCost ? { observedCost } : {},
    ...signalArtifactCount !== undefined ? { signalArtifactCount } : {},
    ...discardedNoiseCount !== undefined ? { discardedNoiseCount } : {},
    ...exemplarDir ? { exemplarDir } : {},
    ...manifestPath ? { manifestPath } : {},
    ...digest ? { digest } : {},
    ...idempotentReplay !== undefined ? { idempotentReplay } : {},
  }
}
function summarizeExemplarSummary(raw: unknown): Record<string, unknown> {
  const row = unwrapExemplar(raw)
  if (!row) return {}
  const source = record(row.source)
  const exemplarId = presentString(row.exemplarId)
  const schemaVersion = trimmedString(row.schemaVersion)
  const capturedAt = presentString(row.capturedAt)
  const lifecycle = presentString(row.lifecycle)
  const businessLine = presentString(row.businessLine)
  const targetRoleId = presentString(row.targetRoleId)
  const sourceKind = presentString(source?.kind) ?? presentString(row.sourceKind)
  const sourceId = presentString(source?.jobId) ?? presentString(source?.sessionId) ?? presentString(row.sourceId)
  const whyWorthDistilling = clip(presentString(row.whyWorthDistilling) ?? presentString(record(row.annotation)?.whyWorthDistilling), 300)
  const observedCost = summarizeObservedCost(row.observedCost)
  const signalArtifactCount = finiteNumber(row.signalArtifactCount)
  const discardedNoiseCount = finiteNumber(row.discardedNoiseCount)
  const digest = presentString(row.digest)
  return {
    ...exemplarId ? { exemplarId } : {},
    ...schemaVersion ? { schemaVersion } : {},
    ...capturedAt ? { capturedAt } : {},
    ...lifecycle ? { lifecycle } : {},
    ...businessLine ? { businessLine } : {},
    ...targetRoleId ? { targetRoleId } : {},
    ...sourceKind ? { sourceKind } : {},
    ...sourceId ? { sourceId } : {},
    ...whyWorthDistilling ? { whyWorthDistilling } : {},
    ...observedCost ? { observedCost } : {},
    ...signalArtifactCount !== undefined ? { signalArtifactCount } : {},
    ...discardedNoiseCount !== undefined ? { discardedNoiseCount } : {},
    ...digest ? { digest } : {},
  }
}
function summarizeExemplarRecord(raw: unknown): Record<string, unknown> {
  const row = unwrapExemplar(raw)
  if (!row) return {}
  const base = summarizeExemplarCapture(row)
  const capturedAt = presentString(row.capturedAt)
  const annotation = summarizeAnnotation(row.annotation)
  const rawArtifacts = Array.isArray(row.signalArtifacts) ? row.signalArtifacts : undefined
  const signalArtifacts = rawArtifacts
    ? rawArtifacts.slice(0, MAX_SIGNAL_ARTIFACTS).map(summarizeSignalArtifact).filter((item): item is Record<string, unknown> => item !== undefined)
    : undefined
  const truncated = rawArtifacts !== undefined && rawArtifacts.length > MAX_SIGNAL_ARTIFACTS
  return {
    ...base,
    ...capturedAt ? { capturedAt } : {},
    ...annotation ? { annotation } : {},
    ...signalArtifacts ? { signalArtifacts } : {},
    ...truncated ? { signalArtifactsTruncated: true } : {},
  }
}
function extractExemplarList(raw: unknown): { items: unknown[]; total: number } {
  if (Array.isArray(raw)) return { items: raw, total: raw.length }
  const row = record(raw)
  if (!row) return { items: [], total: 0 }
  const items = Array.isArray(row.exemplars) ? row.exemplars : Array.isArray(row.items) ? row.items : []
  const total = finiteNumber(row.total) ?? items.length
  return { items, total }
}

const AbsolutePath = z.string().trim().min(1).max(1000).regex(/^\//, 'must be an absolute path starting with /')

/** The specialist's Coach tools, the queued companion note, target discovery, and exemplar capture/inspection. */
export function coachTools(host: CoachToolsHost): Tool[] {
  const { engine, gateway } = host
  /** Keep the review beside the Ticket, with its author and job, whatever the gateway mirror later reports. */
  const recordReview = (ticket: Ticket, verdict: DeliveryReviewVerdict, note: string) => {
    const delegation = latestAssignment(ticket)?.delegation
    const jobId = jobIdOf(ticket)
    engine.deliveryReview(ticket.id, { verdict, reviewer: host.superagent.id, note,
      ...jobId ? { jobId } : {}, ...delegation?.target_id ? { targetId: delegation.target_id } : {} })
  }
  return [
    tool({
      name: 'superagent_ticket_inspect',
      description: 'Read a team Ticket you delegated, or one in an open group you belong to: its mandate, the delegation mirror, and the gateway execution, approvals, and ticket.',
      schema: z.object({ ticket_id: TicketId }).strict(),
      execute: async args => {
        const ticket = requireOwned(host, args.ticket_id)
        const assignment = latestAssignment(ticket)
        const jobId = jobIdOf(ticket)
        const origin = sessionIdOfSuperagent(host.superagent)
        const [execution, approvals, gatewayTicket] = await Promise.all([
          jobId ? gateway.executionGet(jobId, origin) : Promise.resolve(null),
          jobId ? gateway.approvalsList(jobId, origin) : Promise.resolve([]),
          jobId ? gateway.ticketGet(jobId, origin) : Promise.resolve(null),
        ])
        // The compact Stage 1 outcome comes from the gateway execution first, then from what the Assignment already stored.
        // Both the status and the receipt are read from the same unwrapped record, so a receipt nested in `result` / `data`
        // is never paired with a status the outer object lacks; the mirror's L0 status is only the last fallback.
        const currentRef = assignment?.delegation
        const view = parseExecutionOutcomeFromResponse(execution, currentRef?.status ?? undefined)
        const status = view.status
        // A stored outcome is bound to the job and attempt that reported it, so another attempt's steps are never offered.
        const outcome = view.outcome
          ?? (outcomeMatchesDelegation(assignment?.outcome, currentRef) ? assignment?.outcome : undefined)
        const receipt = outcome?.atomicTaskReceipt
        const steps = status === 'completed' && receipt?.ok === true ? outcome?.suggestedNextSteps ?? [] : []
        // The open process requests the gateway reports, merged with the ones the Assignment already stored. The Coach must
        // see a human-only `question` here even when it cannot answer it: the accept path is fenced on exactly this evidence.
        // An empty `approvals` list must not hide the stored request on a quiet poll, and only an explicit empty answer on
        // `execution_get` counts as the gateway confirming that nothing is pending any more.
        const attemptId = attemptIdOf(execution, currentRef)
        const fromExecution = parsePendingProcessRequests(execution, jobId ?? undefined, attemptId)
        const fromApprovals = parsePendingProcessRequests(approvals, jobId ?? undefined, attemptId)
        const reported = [...new Map([...fromExecution ?? [], ...fromApprovals ?? []]
          .map(request => [request.requestId, request] as const)).values()]
        const known = reported.length ? reported
          : fromExecution ? fromExecution
            : assignment?.pendingRequests ?? []
        // An id-named approval the mirror carries without a row is still an open request a person owes, so it is shown even
        // when every structured source is empty: `pending_requests: []` would tell the Coach nothing waits.
        const mirrorApproval = openMirrorApproval(execution, currentRef, [execution, approvals, gatewayTicket], assignment?.pendingRequests ?? [])
        const pendingRequests = withMirrorApproval(known, mirrorApproval, jobId, attemptId)
        return { ticket_id: ticket.id, title: ticket.title, open: liveTicket(ticket), mandate: ticket.mandate,
          delegation: assignment?.delegation ?? null, executor: assignment?.executor ?? (assignment?.delegation ? 'a2a' : 'dsh'),
          atomic_task_receipt: receipt ?? null, suggested_next_steps: steps, artifact_links: outcome?.artifactLinks ?? [],
          pending_requests: pendingRequests, gateway: { execution, approvals, ticket: gatewayTicket } }
      },
    }),
    tool({
      name: 'superagent_ticket_approve',
      description: 'Approve a process request (approval_id) or accept a finished result. A final accept reviews the gateway first, with result_revision and result_digest, and only then reports the Ticket ready. A pending dual-key proposal cannot be accepted here; escalate it.',
      schema: z.object({ ticket_id: TicketId, approval_id: z.string().trim().min(1).max(200).optional(),
        result_revision: z.string().trim().min(1).max(200).optional(), result_digest: z.string().trim().min(1).max(200).optional(),
        note: Note }).strict(),
      execute: async args => {
        const ticket = requireOwned(host, args.ticket_id)
        const jobId = jobIdOf(ticket)
        if (!jobId) throw new UserError('delegationMissing')
        const origin = sessionIdOfSuperagent(host.superagent)
        const execution = await gateway.executionGet(jobId, origin)
        const approvals = await gateway.approvalsList(jobId, origin)
        const gatewayTicket = await gateway.ticketGet(jobId, origin)
        const storedPending = latestAssignment(ticket)?.pendingRequests ?? []
        const sources = [latestAssignment(ticket)?.delegation, execution, approvals, gatewayTicket]
        const pending = dualKey(sources, storedPending)
        // The mirror's scalar `pending_approval_id` is an id-named approval of unknown kind, so it is a human-only request
        // like a `question` (the `:3082` route fails such a request closed too). It blocks the final accept, which would end
        // the Ticket and destroy the banner the executor raised. Naming that exact id in `approval_id` is allowed to be
        // decided by its own structured row below, so a Coach can still approve a `permission` or `plan` it may decide.
        const mirrorApproval = openMirrorApproval(execution, latestAssignment(ticket)?.delegation, sources, storedPending)
        if (mirrorApproval && mirrorApproval !== args.approval_id) throw new UserError('dualKeyBlocked', { kind: 'question' })
        if (pending.blocked) throw new UserError('dualKeyBlocked', { kind: pending.kind })
        if (args.approval_id) {
          const approval = approvalOf([approvals, gatewayTicket], args.approval_id)
          const kind = approval?.kind ?? ''
          // A `question` is human-only: a specialist Coach can neither answer it nor rubber-stamp it through `approval_id`.
          if (!approval || !PROCESS_KIND.has(kind) || DUAL_KEY.has(kind) || HUMAN_ONLY_PROCESS_KINDS.has(kind)) {
            throw new UserError('dualKeyBlocked', { kind: kind || 'unrecognized' })
          }
          await gateway.processAnswer({ jobId, approvalId: args.approval_id, outcome: 'approved', agent: host.superagent.id, originSessionId: origin, ...args.note ? { note: args.note } : {} })
          return { ticket_id: ticket.id, approved: 'process' as const, approval_id: args.approval_id }
        }
        if (!args.result_revision || !args.result_digest) throw new UserError('reviewLockRequired')
        const attemptId = attemptIdOf(execution, latestAssignment(ticket)?.delegation)
        if (!attemptId) throw new UserError('reviewLockRequired')
        await reviewed(gateway.executionReview({ jobId, attemptId, reviewStatus: 'accepted', resultRevision: args.result_revision,
          resultDigest: args.result_digest, originSessionId: origin, decidedBy: coachActor(host, origin), ...args.note ? { note: args.note } : {} }), 'accepted',
          { revision: args.result_revision, digest: args.result_digest })
        const summary = args.note ?? 'Accepted the worker result.'
        const updated = engine.report(ticket.id, { state: 'ready', summary })
        recordReview(updated, 'accepted', summary)
        signalCompanion(host, 'accepted', updated.id, jobId, summary)
        return { ticket_id: updated.id, approved: 'final' as const, open: liveTicket(updated) }
      },
    }),
    tool({
      name: 'superagent_ticket_reopen',
      description: 'Send a team Ticket back for another pass. The gateway review is changes_requested, then the same job continues. The Ticket stays open.',
      schema: z.object({ ticket_id: TicketId, feedback: z.string().trim().min(1).max(4000),
        issues: z.array(z.string().trim().min(1).max(500)).max(32).optional() }).strict(),
      execute: async args => {
        const ticket = requireOwned(host, args.ticket_id)
        const jobId = jobIdOf(ticket)
        if (!jobId) throw new UserError('delegationMissing')
        const summary = [args.feedback, ...(args.issues ?? [])].join('\n')
        const origin = sessionIdOfSuperagent(host.superagent)
        const execution = await gateway.executionGet(jobId, origin)
        const delegation = latestAssignment(ticket)?.delegation
        const attemptId = attemptIdOf(execution, delegation)
        const resultRevision = revisionOf(execution, delegation)
        const resultDigest = digestOf(execution, delegation)
        if (!attemptId || !resultRevision || !resultDigest) throw new UserError('reviewLockRequired')
        await reviewed(gateway.executionReview({ jobId, attemptId, resultRevision, resultDigest, reviewStatus: 'changes_requested', note: summary,
          originSessionId: origin, decidedBy: coachActor(host, origin) }), 'changes_requested', { revision: resultRevision, digest: resultDigest })
        await gateway.executionContinue({ jobId, originSessionId: origin, prompt: summary, initiatedBy: coachActor(host, origin) })
        const updated = engine.report(ticket.id, { state: 'progress', summary })
        recordReview(updated, 'changes_requested', summary)
        signalCompanion(host, 'reopen', updated.id, jobId, summary)
        return { ticket_id: updated.id, open: liveTicket(updated), state: latestAssignment(updated)?.report?.state }
      },
    }),
    tool({
      name: 'superagent_ticket_stop_or_escalate',
      description: 'Stop a team Ticket that has gone out of bounds, or escalate a dual-key proposal to a person. Escalate writes the question onto the Ticket. It never approves the proposal.',
      schema: z.object({ ticket_id: TicketId, action: z.enum(['stop', 'escalate']), reason: z.string().trim().min(1).max(4000),
        approval_id: z.string().trim().min(1).max(200).optional(),
        proposal_kind: z.enum(GOVERNANCE_PROPOSAL_KINDS).optional() }).strict(),
      execute: async args => {
        const ticket = requireOwned(host, args.ticket_id)
        if (args.action === 'escalate') {
          const summary = args.proposal_kind ? `${args.proposal_kind}: ${args.reason}` : args.reason
          const updated = engine.report(ticket.id, { state: 'blocked', summary, question: args.reason })
          return { ticket_id: updated.id, action: 'escalate' as const, attention: updated.attention?.question ?? null }
        }
        const updated = engine.stopTicket(ticket.id, args.reason)
        recordReview(ticket, 'stopped', args.reason)
        const origin = sessionIdOfSuperagent(host.superagent)
        const jobId = jobIdOf(ticket)
        if (args.approval_id) {
          if (!jobId) throw new UserError('delegationMissing')
          await gateway.processAnswer({ jobId, approvalId: args.approval_id, outcome: 'rejected', stopTask: true, note: args.reason, agent: host.superagent.id, originSessionId: origin })
        }
        if (jobId) await gateway.executionCancel(jobId, origin)
        return { ticket_id: updated.id, action: 'stop' as const, open: liveTicket(updated) }
      },
    }),
    tool({
      name: COMPANION_NOTE_TOOL,
      description: 'Queue an improvement note to your companion Session. It waits until the companion is free. It does not steer or interrupt your turn.',
      schema: z.object({ summary: z.string().trim().min(1).max(4000),
        evidence: z.object({ ticket_id: TicketId.optional(), job_id: z.string().trim().min(1).max(200).optional(),
          url: z.string().trim().min(1).max(2000).optional() }).strict().optional(),
        category: z.enum(['solution', 'check', 'rubric', 'role']).optional() }).strict(),
      execute: async args => {
        if (!host.superagent.companionRoleId?.trim()) throw new UserError('companionMissing')
        const sessionId = `superagent-companion-${host.superagent.id}`
        const lines = [`Companion note (${args.category ?? 'note'})`, args.summary]
        const evidence = args.evidence
        if (evidence?.ticket_id) lines.push(`ticket: ${evidence.ticket_id}`)
        if (evidence?.job_id) lines.push(`job: ${evidence.job_id}`)
        if (evidence?.url) lines.push(`url: ${evidence.url}`)
        const text = lines.join('\n')
        if (host.deliver) {
          await host.deliver.prompt(sessionId, `companion-note:${host.superagent.id}:${key(text)}`, text, 'queue')
        } else {
          await gateway.sessionMessageSend({ sessionId, text, deliveryMode: 'queue', summary: args.summary, originSessionId: sessionIdOfSuperagent(host.superagent),
            ...evidence?.ticket_id || evidence?.job_id ? { correlation: { ...evidence.ticket_id ? { ticket_id: evidence.ticket_id } : {},
              ...evidence.job_id ? { job_id: evidence.job_id } : {} } } : {} })
        }
        return { queued: true, session_id: sessionId, delivery_mode: 'queue' as const }
      },
    }),
    tool({
      name: TARGETS_TOOL,
      description: 'List or inspect A2A execution targets/templates. Omit target_id to list with optional filters; pass target_id to inspect one (set probe=true to check live health).',
      schema: z.object({
        target_id: z.string().trim().min(1).max(200).optional(),
        probe: z.boolean().optional(),
        domain: z.string().trim().min(1).max(200).optional(),
        tag: z.string().trim().min(1).max(200).optional(),
        lifecycle: z.enum(['trial', 'formal']).optional(),
        kind: z.string().trim().min(1).max(100).optional(),
        enabled_only: z.boolean().optional(),
      }).strict().refine(args => !args.probe || Boolean(args.target_id), 'probe requires target_id'),
      execute: async args => {
        if (args.probe && !args.target_id) throw new Error('probe requires target_id')
        if (args.target_id) {
          if (!gateway.targetGet) throw new Error('Gateway does not support target inspection (execution_target_get)')
          const target = summarizeTarget(await gateway.targetGet(args.target_id))
          if (!args.probe) return { target }
          if (!gateway.targetProbe) throw new Error('Gateway does not support target probing (execution_target_probe)')
          const probe = summarizeProbe(await gateway.targetProbe(args.target_id))
          return { target, probe }
        }
        if (!gateway.targetList) throw new Error('Gateway does not support target discovery (execution_target_list)')
        const all = extractTargetList(await gateway.targetList()).map(summarizeTarget)
        const targets = all.filter(item => matchesTargetFilters(item, args))
        return { total: all.length, count: targets.length, targets }
      },
    }),
    tool({
      name: EXEMPLAR_CAPTURE_TOOL,
      description: 'Freeze a strong prior A2A job (via ticket_id or job_id) or native DSH session (via session_id) into a read-only Exemplar for role distillation.',
      schema: z.object({
        ticket_id: TicketId.optional(),
        job_id: z.string().trim().min(1).max(200).optional(),
        session_id: z.string().trim().min(1).max(200).optional(),
        host: z.string().trim().min(1).max(200).optional(),
        cwd: AbsolutePath.optional(),
        why_worth_distilling: z.string().trim().min(1).max(2000),
        human_redlines: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
        artifact_paths: z.array(AbsolutePath).max(32).optional(),
        business_line: z.string().trim().min(1).max(200).optional(),
        target_role_id: z.string().trim().min(1).max(200).optional(),
        exemplar_id: z.string().trim().min(1).max(200).optional(),
      }).strict().superRefine((args, ctx) => {
        const sources = [args.ticket_id, args.job_id, args.session_id].filter(Boolean).length
        if (sources !== 1) ctx.addIssue({ code: 'custom', message: 'Provide exactly one source: ticket_id, job_id, or session_id' })
        if ((args.host !== undefined || args.cwd !== undefined) && !args.session_id) {
          ctx.addIssue({ code: 'custom', message: 'host and cwd are only valid with session_id' })
        }
      }),
      execute: async args => {
        const sources = [args.ticket_id, args.job_id, args.session_id].filter(Boolean).length
        if (sources !== 1) throw new Error('Provide exactly one source: ticket_id, job_id, or session_id')
        if ((args.host !== undefined || args.cwd !== undefined) && !args.session_id) {
          throw new Error('host and cwd are only valid with session_id')
        }
        if (args.cwd !== undefined && !args.cwd.startsWith('/')) {
          throw new Error('cwd must be an absolute path starting with /')
        }
        if (args.artifact_paths?.some(path => !path.startsWith('/'))) {
          throw new Error('artifact_paths entries must be absolute paths starting with /')
        }
        if (!gateway.exemplarCapture) throw new Error('Gateway does not support exemplar capture (exemplar_capture)')
        const origin = sessionIdOfSuperagent(host.superagent)
        let source: ExemplarCaptureSource
        let originSessionId: string | undefined
        if (args.ticket_id) {
          const ticket = requireOwned(host, args.ticket_id)
          const jobId = jobIdOf(ticket)
          if (!jobId) throw new UserError('delegationMissing')
          source = { kind: 'job', jobId }
          originSessionId = origin
        } else if (args.job_id) {
          source = { kind: 'job', jobId: args.job_id }
          originSessionId = origin
        } else {
          source = {
            kind: 'dsh_session',
            sessionId: args.session_id!,
            ...args.host ? { host: args.host } : {},
            ...args.cwd ? { cwd: args.cwd } : {},
          }
        }
        const request: ExemplarCaptureRequest = {
          ...originSessionId ? { originSessionId } : {},
          source,
          ...args.artifact_paths?.length ? { artifactPaths: args.artifact_paths } : {},
          annotation: {
            whyWorthDistilling: args.why_worth_distilling,
            ...args.human_redlines?.length ? { humanRedlines: args.human_redlines } : {},
          },
          businessLine: args.business_line ?? host.superagent.id,
          ...args.target_role_id ? { targetRoleId: args.target_role_id } : {},
          ...args.exemplar_id ? { exemplarId: args.exemplar_id } : {},
        }
        return summarizeExemplarCapture(await gateway.exemplarCapture(request))
      },
    }),
    tool({
      name: EXEMPLARS_TOOL,
      description: 'List or inspect frozen Exemplars. Omit exemplar_id to list (scoped to your business line by default, or set all_business_lines=true); pass exemplar_id to inspect one.',
      schema: z.object({
        exemplar_id: z.string().trim().min(1).max(200).optional(),
        business_line: z.string().trim().min(1).max(200).optional(),
        all_business_lines: z.boolean().optional(),
        target_role_id: z.string().trim().min(1).max(200).optional(),
        source_kind: z.enum(['job', 'dsh_session']).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }).strict().superRefine((args, ctx) => {
        if (args.exemplar_id && (args.business_line !== undefined || args.all_business_lines !== undefined || args.target_role_id !== undefined || args.source_kind !== undefined || args.limit !== undefined)) {
          ctx.addIssue({ code: 'custom', message: 'list filters cannot be combined with exemplar_id' })
        }
        if (args.all_business_lines && args.business_line !== undefined) {
          ctx.addIssue({ code: 'custom', message: 'all_business_lines cannot be combined with business_line' })
        }
      }),
      execute: async args => {
        if (args.exemplar_id && (args.business_line !== undefined || args.all_business_lines !== undefined || args.target_role_id !== undefined || args.source_kind !== undefined || args.limit !== undefined)) {
          throw new Error('list filters cannot be combined with exemplar_id')
        }
        if (args.all_business_lines && args.business_line !== undefined) {
          throw new Error('all_business_lines cannot be combined with business_line')
        }
        if (args.exemplar_id) {
          if (!gateway.exemplarGet) throw new Error('Gateway does not support exemplar inspection (exemplar_get)')
          const exemplar = summarizeExemplarRecord(await gateway.exemplarGet(args.exemplar_id))
          return { exemplar }
        }
        if (!gateway.exemplarList) throw new Error('Gateway does not support exemplar listing (exemplar_list)')
        const businessLine = args.all_business_lines ? undefined : (args.business_line ?? host.superagent.id)
        const limit = args.limit ?? 20
        const raw = await gateway.exemplarList({
          ...businessLine !== undefined ? { businessLine } : {},
          ...args.target_role_id !== undefined ? { targetRoleId: args.target_role_id } : {},
          ...args.source_kind !== undefined ? { sourceKind: args.source_kind } : {},
          limit,
        })
        const { items, total } = extractExemplarList(raw)
        const exemplars = items.slice(0, limit).map(summarizeExemplarSummary)
        return { total, exemplars }
      },
    }),
  ]
}
