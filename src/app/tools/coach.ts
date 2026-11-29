/**
 * Thin Coach tools for a specialist: inspect, approve, send back, or stop a team-delegated Ticket,
 * plus a queued note to that specialist's companion. The gateway is a port so tests never dial loopback.
 */
import type { GovernanceProposalKind, ProcessRequestKind, ReviewStatus } from '@1agents/dreammate-network'
import { z } from 'zod'
import { latestAssignment, liveTicket, openTeam, UserError, type Superagent, type Team, type Ticket, type WorkerReport } from '../../core/index.ts'
import { key } from '../../core/ids.ts'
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

/** Loopback a2a-gateway. Tests inject a fake port instead of dialing this. */
export const COACH_GATEWAY_ORIGIN = 'http://127.0.0.1:36814'

type AssertSame<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never
const GOVERNANCE_PROPOSAL_KINDS = ['eval_change', 'permission_escalation', 'promote_formal'] as const satisfies readonly GovernanceProposalKind[]
const _governanceKindsExact: AssertSame<(typeof GOVERNANCE_PROPOSAL_KINDS)[number], GovernanceProposalKind> = true
const PROCESS_REQUEST_KINDS = ['permission', 'question', 'plan'] as const satisfies readonly ProcessRequestKind[]
const _processKindsExact: AssertSame<(typeof PROCESS_REQUEST_KINDS)[number], ProcessRequestKind> = true
const DUAL_KEY = new Set<string>(GOVERNANCE_PROPOSAL_KINDS)
const PROCESS_KIND = new Set<string>(PROCESS_REQUEST_KINDS)
/**
 * Statuses that close a proposal. `canceled` is the protocol spelling (one l).
 * `cancelled` is still accepted so an older gateway receipt is not treated as open.
 */
const CLOSED_PROPOSAL = new Set(['resolved', 'rejected', 'accepted', 'canceled', 'cancelled'])

/** What the Coach asks the a2a-gateway. The default posts `{ method, params }` to `/invoke`. */
export interface CoachGatewayPort {
  executionGet(jobId: string, originSessionId: string): Promise<unknown>
  approvalsList(jobId: string, originSessionId: string): Promise<unknown>
  ticketGet(ticketId: string, originSessionId: string): Promise<unknown>
  processAnswer(input: { approvalId: string; outcome: 'approved' | 'rejected'; stopTask?: boolean; note?: string; originSessionId: string }): Promise<unknown>
  executionReview(input: { jobId: string; reviewStatus: 'accepted' | 'changes_requested'; resultRevision?: string; resultDigest?: string; note?: string; originSessionId: string }): Promise<unknown>
  executionContinue(jobId: string, originSessionId: string): Promise<unknown>
  executionCancel(jobId: string, originSessionId: string): Promise<unknown>
  /** `deliveryMode` is only `queue`. A companion note must not steer. */
  sessionMessageSend(input: { sessionId: string; text: string; deliveryMode: 'queue'; summary?: string; correlation?: { ticket_id?: string; job_id?: string }; originSessionId: string }): Promise<unknown>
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
 * HTTP client for the a2a-gateway `/invoke` entry. The body is only `{ method, params }` — no `service_id`.
 * `originSessionId` and `jobId` use the camelCase the live gateway accepts.
 */
export class HttpCoachGateway implements CoachGatewayPort {
  constructor(private readonly origin = COACH_GATEWAY_ORIGIN, private readonly fetchImpl: typeof fetch = fetch) {}
  executionGet(jobId: string, originSessionId: string): Promise<unknown> { return this.invoke('execution_get', { originSessionId, jobId }) }
  approvalsList(jobId: string, originSessionId: string): Promise<unknown> { return this.invoke('approvals_list', { originSessionId, jobId }) }
  ticketGet(ticketId: string, originSessionId: string): Promise<unknown> { return this.invoke('ticket_get', { originSessionId, ticketId }) }
  processAnswer(input: { approvalId: string; outcome: 'approved' | 'rejected'; stopTask?: boolean; note?: string; originSessionId: string }): Promise<unknown> {
    return this.invoke('a2a_process_answer', { originSessionId: input.originSessionId, approvalId: input.approvalId, outcome: input.outcome,
      ...input.stopTask ? { stopTask: true } : {}, ...input.note ? { note: input.note } : {} })
  }
  executionReview(input: { jobId: string; reviewStatus: ReviewStatus; resultRevision?: string; resultDigest?: string; note?: string; originSessionId: string }): Promise<unknown> {
    return this.invoke('execution_review', { originSessionId: input.originSessionId, jobId: input.jobId, reviewStatus: input.reviewStatus,
      ...input.resultRevision ? { resultRevision: input.resultRevision } : {},
      ...input.resultDigest ? { resultDigest: input.resultDigest } : {},
      ...input.note ? { note: input.note } : {} })
  }
  executionContinue(jobId: string, originSessionId: string): Promise<unknown> { return this.invoke('execution_continue', { originSessionId, jobId }) }
  executionCancel(jobId: string, originSessionId: string): Promise<unknown> { return this.invoke('execution_cancel', { originSessionId, jobId }) }
  sessionMessageSend(input: { sessionId: string; text: string; deliveryMode: 'queue'; summary?: string; correlation?: { ticket_id?: string; job_id?: string }; originSessionId: string }): Promise<unknown> {
    return this.invoke('session_message_send', { originSessionId: input.originSessionId, sessionId: input.sessionId, text: input.text, deliveryMode: input.deliveryMode,
      ...input.summary ? { summary: input.summary } : {},
      ...input.correlation ? { correlation: input.correlation } : {} })
  }
  private async invoke(method: string, params: Record<string, unknown>): Promise<unknown> {
    const response = await this.fetchImpl(`${this.origin}/invoke`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, params }) })
    const text = await response.text()
    if (!response.ok) throw new Error(`a2a-gateway ${method} failed (${response.status})${text ? `: ${text}` : ''}`)
    const body = text ? JSON.parse(text) as { result?: unknown; error?: { message?: string } | string } : {}
    if (body && typeof body === 'object' && 'error' in body && body.error) {
      const message = typeof body.error === 'string' ? body.error : body.error.message
      throw new Error(message || `a2a-gateway ${method} failed`)
    }
    return body && typeof body === 'object' && 'result' in body ? body.result : body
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
      if (DUAL_KEY.has(item as GovernanceProposalKind) || PROCESS_KIND.has(item)) proposals.push({ kind: item })
      else unrecognized = true
      continue
    }
    const proposal = record(item)
    const kind = typeof proposal?.kind === 'string' ? proposal.kind : typeof proposal?.proposal_kind === 'string' ? proposal.proposal_kind : undefined
    if (!proposal || !kind || (!DUAL_KEY.has(kind as GovernanceProposalKind) && !PROCESS_KIND.has(kind))) { unrecognized = true; continue }
    const status = typeof proposal.status === 'string' ? proposal.status : undefined
    const id = typeof proposal.id === 'string' ? proposal.id : typeof proposal.approval_id === 'string' ? proposal.approval_id : undefined
    proposals.push({ kind, ...status ? { status } : {}, ...id ? { id } : {} })
  }
  return { proposals, unrecognized }
}
function countOf(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((max, item) => Math.max(max, countOf(item)), 0)
  const count = record(value)?.pending_proposal_count ?? record(value)?.pendingProposalCount
  return typeof count === 'number' && Number.isFinite(count) ? count : 0
}
/** Open dual-key proposals, a positive pending count, or a proposal shape we cannot name, block every accept. */
function dualKey(sources: unknown[]): { blocked: boolean; kind: string } {
  const scans = sources.map(proposalsOf)
  if (scans.some(scan => scan.unrecognized)) return { blocked: true, kind: 'unrecognized' }
  const open = scans.flatMap(scan => scan.proposals).filter(item => DUAL_KEY.has(item.kind as GovernanceProposalKind) && !CLOSED_PROPOSAL.has(item.status ?? ''))
  let count = 0
  for (const source of sources) count = Math.max(count, countOf(source))
  const kind = open[0]?.kind ?? (count > 0 ? 'pending' : '')
  return { blocked: open.length > 0 || count > 0, kind }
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
    const id = typeof row.id === 'string' ? row.id : typeof row.approval_id === 'string' ? row.approval_id : undefined
    if (id !== approvalId) continue
    const kind = typeof row.kind === 'string' ? row.kind : typeof row.proposal_kind === 'string' ? row.proposal_kind : ''
    return { kind }
  }
  return undefined
}
function jobIdOf(ticket: Ticket): string | undefined {
  const job = latestAssignment(ticket)?.delegation?.job_id
  return job && job.length > 0 ? job : undefined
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
/**
 * Fail closed. `null`, `{}`, and a body without `review_status` are not a successful review.
 * A returned revision or digest must match the one we sent.
 */
function reviewOk(result: unknown, expected: 'accepted' | 'changes_requested', lock?: { revision?: string; digest?: string }): boolean {
  const row = record(result)
  if (!row) return false
  if (row.conflict === true || row.ok === false || row.error) return false
  if (row.review_status !== expected) return false
  if (lock?.revision && typeof row.result_revision === 'string' && row.result_revision !== lock.revision) return false
  if (lock?.digest && typeof row.result_digest === 'string' && row.result_digest !== lock.digest) return false
  return true
}
async function reviewed(run: Promise<unknown>, expected: 'accepted' | 'changes_requested', lock?: { revision?: string; digest?: string }): Promise<unknown> {
  let result: unknown
  try { result = await run } catch (error) {
    throw new UserError('reviewConflict', { error: error instanceof Error ? error.message : String(error) })
  }
  if (!reviewOk(result, expected, lock)) throw new UserError('reviewConflict', { error: 'gateway review was not accepted' })
  return result
}

/** The specialist's Coach tools and the queued companion note. */
export function coachTools(host: CoachToolsHost): Tool[] {
  const { engine, gateway } = host
  return [
    tool({
      name: 'superagent_ticket_inspect',
      description: 'Read a team Ticket you delegated, or one in an open group you belong to: its mandate, the delegation mirror, and the gateway execution, approvals, and ticket.',
      schema: z.object({ ticket_id: TicketId }).strict(),
      execute: async args => {
        const ticket = requireOwned(host, args.ticket_id)
        const assignment = latestAssignment(ticket)
        const jobId = jobIdOf(ticket)
        const origin = `superagent-${host.superagent.id}`
        const [execution, approvals, gatewayTicket] = await Promise.all([
          jobId ? gateway.executionGet(jobId, origin) : Promise.resolve(null),
          jobId ? gateway.approvalsList(jobId, origin) : Promise.resolve([]),
          gateway.ticketGet(ticket.id, origin),
        ])
        return { ticket_id: ticket.id, title: ticket.title, open: liveTicket(ticket), mandate: ticket.mandate,
          delegation: assignment?.delegation ?? null, executor: assignment?.executor ?? (assignment?.delegation ? 'a2a' : 'dsh'),
          gateway: { execution, approvals, ticket: gatewayTicket } }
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
        const origin = `superagent-${host.superagent.id}`
        const execution = await gateway.executionGet(jobId, origin)
        const approvals = await gateway.approvalsList(jobId, origin)
        const gatewayTicket = await gateway.ticketGet(ticket.id, origin)
        const pending = dualKey([latestAssignment(ticket)?.delegation, execution, approvals, gatewayTicket])
        if (pending.blocked) throw new UserError('dualKeyBlocked', { kind: pending.kind })
        if (args.approval_id) {
          const approval = approvalOf([approvals, gatewayTicket], args.approval_id)
          const kind = approval?.kind ?? ''
          if (!approval || !PROCESS_KIND.has(kind) || DUAL_KEY.has(kind as GovernanceProposalKind)) throw new UserError('dualKeyBlocked', { kind: kind || 'unrecognized' })
          await gateway.processAnswer({ approvalId: args.approval_id, outcome: 'approved', originSessionId: origin, ...args.note ? { note: args.note } : {} })
          return { ticket_id: ticket.id, approved: 'process' as const, approval_id: args.approval_id }
        }
        if (!args.result_revision || !args.result_digest) throw new UserError('reviewLockRequired')
        await reviewed(gateway.executionReview({ jobId, reviewStatus: 'accepted', resultRevision: args.result_revision,
          resultDigest: args.result_digest, originSessionId: origin, ...args.note ? { note: args.note } : {} }), 'accepted',
          { revision: args.result_revision, digest: args.result_digest })
        const updated = engine.report(ticket.id, { state: 'ready', summary: args.note ?? 'Accepted the worker result.' })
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
        const origin = `superagent-${host.superagent.id}`
        await reviewed(gateway.executionReview({ jobId, reviewStatus: 'changes_requested', note: summary, originSessionId: origin }), 'changes_requested')
        await gateway.executionContinue(jobId, origin)
        const updated = engine.report(ticket.id, { state: 'progress', summary })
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
        const origin = `superagent-${host.superagent.id}`
        if (args.approval_id) await gateway.processAnswer({ approvalId: args.approval_id, outcome: 'rejected', stopTask: true, note: args.reason, originSessionId: origin })
        const jobId = jobIdOf(ticket)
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
          await gateway.sessionMessageSend({ sessionId, text, deliveryMode: 'queue', summary: args.summary, originSessionId: `superagent-${host.superagent.id}`,
            ...evidence?.ticket_id || evidence?.job_id ? { correlation: { ...evidence.ticket_id ? { ticket_id: evidence.ticket_id } : {},
              ...evidence.job_id ? { job_id: evidence.job_id } : {} } } : {} })
        }
        return { queued: true, session_id: sessionId, delivery_mode: 'queue' as const }
      },
    }),
  ]
}
