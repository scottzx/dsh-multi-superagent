/** Ticket list, ticket detail, mandate basis formatting, and executor load views. */
import { latestAssignment, liveTicket, reasonText, threadKey, ticketStage, type AcceptMode, type AdmissionCell, type MandateBasis, type Ticket,
  type TicketStage } from '../../core/index.ts'
import { workerSessionId } from '../../executor/dsh.ts'
import type { Store } from '../store.ts'
import { channelLink, decisionView, latestA2AAssignment, newestFirst, page, snapshot, threadSummary, ticketExecutor, ticketLine, type Snapshot,
  type ViewHost } from './records.ts'
import { REVIEW_VERDICTS, type ReviewVerdict } from './reviews.ts'
import { markdown, preview } from './text.ts'

export type BasisFact =
  | { name: 'addressed'; value: 'mention' | 'direct' } | { name: 'followup' } | { name: 'admission'; value: AdmissionCell } | { name: 'observation' }
  | { name: 'mode'; value: AcceptMode } | { name: 'rules'; value: { id: string; name: string }[] } | { name: 'sender'; value: string }
  | { name: 'legacyAuthority'; value: string } | { name: 'bot' }
/**
 * Extracts displayable mandate admission facts in reading order (omitting the receiving scope, which is stored
 * only for re-validation), marking pre-scope records that only have `authority` as `legacy`.
 */
export function basisFacts(basis: MandateBasis, rule: Snapshot['rule']): { facts: BasisFact[]; legacy: boolean } {
  const facts: BasisFact[] = []
  if (basis.sender) facts.push({ name: 'sender', value: basis.sender })
  if (basis.via === 'bot') facts.push({ name: 'bot' })
  if (basis.via !== 'followup' && 'addressed' in basis && basis.addressed) facts.push({ name: 'addressed', value: basis.addressed })
  // Imported bases already record their follow-up in `authority`.
  if (basis.via === 'followup' && !basis.authority) facts.push({ name: 'followup' })
  if (basis.via === 'admission') facts.push({ name: 'admission', value: basis.cell })
  const observation = basis.via === 'admission' || basis.via === 'listed' || basis.via === 'bot' ? basis.observation : undefined
  // Listed bot messages are inferred candidates regardless of where received, so only the accept mode is shown from `observation`.
  if (observation && basis.via !== 'bot') facts.push({ name: 'observation' })
  if (observation?.mode) facts.push({ name: 'mode', value: observation.mode })
  if (basis.rules?.length) facts.push({ name: 'rules', value: basis.rules.map(rule) })
  const authority = basis.via === 'followup' || basis.via === 'listed' ? basis.authority : undefined
  if (authority) facts.push({ name: 'legacyAuthority', value: authority })
  return { facts, legacy: authority !== undefined }
}
/**
 * The executor of a Ticket's latest Assignment, from the shared `ticketExecutor` rule, defaults to the local DSH executor.
 * Shared with the roster rows and the delegation projection so the filter and the A2A badge agree.
 */
export { ticketExecutor }
export function ticketList(host: ViewHost, stage: 'open' | TicketStage['stage'], offset: number, limit: number,
  filter: { superagent?: string; executor?: 'dsh' | 'a2a' } = {}) {
  const view = snapshot(host)
  const { store } = view
  const shown = (ticket: Ticket) => stage === 'open' ? liveTicket(ticket) : ticketStage(ticket).stage === stage
  const matches = (ticket: Ticket) => (!filter.superagent || (ticket.mandate.basis.via === 'team'
      && ticket.mandate.basis.delegator === filter.superagent))
    && (!filter.executor || ticketExecutor(ticket) === filter.executor)
  const tickets = (stage === 'ended' ? store.tickets.list() : store.tickets.open())
    .filter(ticket => shown(ticket) && matches(ticket)).sort(newestFirst)
  const result = page(tickets, offset, limit)
  return { ...result, items: result.items.map(ticket => ticketRow(view, ticket)) }
}
export type TicketListView = ReturnType<typeof ticketList>
export function ticketRow(view: Snapshot, ticket: Ticket) {
  const line = ticketLine(view, ticket)
  const channel = ticket.channels[0]
  const reply = line.stage === 'person' && channel ? channelLink(view, channel) : undefined
  return { ...line, ...reply ? { reply } : {} }
}
/**
 * Executor slot utilization: `running` worker Sessions in an active turn (which occupy slots and are interrupted by a restart),
 * tickets `queued` for a slot, and `a2aRunning` tickets whose latest assignment is an unfinished remote A2A delegation.
 * The last one is optional in the type so older callers that only pass local load keep compiling; `executorLoad` always sets it.
 */
export interface ExecutorLoad { running: number; queued: number; a2aRunning?: number }
export function executorLoad(store: Store, running: number): ExecutorLoad {
  const queued = (ticket: Ticket) => { const stage = ticketStage(ticket); return stage.stage === 'working' && stage.action === 'queued' }
  const a2aRunning = (ticket: Ticket) => {
    const assignment = latestAssignment(ticket)
    return assignment?.executor === 'a2a' && !assignment.endedAt
  }
  return { running, queued: store.tickets.open().filter(queued).length, a2aRunning: store.tickets.open().filter(a2aRunning).length }
}
export type TicketReviewView = { verdict: ReviewVerdict; note?: string; reviewer?: string; at: string
  resultRevision?: string; resultDigest?: string }
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const str = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined
const verdictOf = (value: unknown): ReviewVerdict | undefined => REVIEW_VERDICTS.find(verdict => verdict === value)
const reviewTime = (value: string): number => { const time = Date.parse(value); return Number.isFinite(time) ? time : -Infinity }
/**
 * The Ticket's delivery reviews newest first, from the same sources as the Eval panel's delivery track (`views/reviews.ts`):
 * the Coach-written `ticket.reviews`, a gateway mirror's terminal review when not already recorded, a stopped or a
 * person-accepted end of the Ticket, and a `reopen` input as a change request. Each event is deduplicated so a mirror or
 * Ticket-level outcome never repeats a Coach review.
 */
function ticketReviews(ticket: Ticket, store: Pick<Store, 'decisions'>): TicketReviewView[] {
  const delegation = record(latestA2AAssignment(ticket)?.delegation)
  const mirrorJobId = str(delegation?.job_id)
  const rows: TicketReviewView[] = []
  // Verdict + job id of Coach-written reviews, so a mirror or Ticket-level outcome never repeats one.
  const explicit = new Set<string>()
  // Verdict + time + note of every emitted row, so a Ticket-level outcome never duplicates a mirror row either.
  const seen = new Set<string>()
  const add = (row: TicketReviewView): void => {
    const key = `${row.verdict}|${row.at}|${row.note ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    rows.push(row)
  }
  for (const review of ticket.reviews ?? []) {
    const jobId = str(review.jobId) ?? mirrorJobId
    explicit.add(`${review.verdict}|${jobId ?? ''}`)
    add({ verdict: review.verdict, at: review.at, ...str(review.note) ? { note: str(review.note) } : {},
      ...str(review.reviewer) ? { reviewer: str(review.reviewer) } : {} })
  }
  const mirrorReview = record(delegation?.review)
  const status = verdictOf(mirrorReview?.status ?? mirrorReview?.review_status ?? delegation?.review_status)
  if (status && !explicit.has(`${status}|${mirrorJobId ?? ''}`)) {
    const note = str(mirrorReview?.note ?? mirrorReview?.review_note ?? delegation?.review_note)
    const reviewer = str(mirrorReview?.reviewer ?? delegation?.reviewer)
    const at = str(mirrorReview?.at ?? mirrorReview?.reviewed_at ?? delegation?.reviewed_at) ?? str(delegation?.updated_at)
      ?? ticket.updatedAt
    add({ verdict: status, at, ...note ? { note } : {}, ...reviewer ? { reviewer } : {},
      ...str(delegation?.result_revision) ? { resultRevision: str(delegation?.result_revision) } : {},
      ...str(delegation?.result_digest) ? { resultDigest: str(delegation?.result_digest) } : {} })
  }
  // A stopped Ticket, or one a person accepted, is the same Ticket-level outcome the Eval track projects.
  if (ticket.ended) {
    const note = str(ticket.ended.reason)
    if (ticket.ended.outcome === 'stopped') {
      if (!explicit.has(`stopped|${mirrorJobId ?? ''}`)) add({ verdict: 'stopped', at: ticket.ended.at, ...note ? { note } : {} })
    } else if (ticket.ended.by === 'human') {
      if (!explicit.has(`accepted|${mirrorJobId ?? ''}`)) add({ verdict: 'accepted', at: ticket.ended.at, ...note ? { note } : {} })
    }
  }
  // A reopen input is a change request, exactly as the Eval track reads it.
  for (const input of ticket.inputs) {
    if (input.kind !== 'reopen') continue
    const decided = store.decisions.get(input.decisionId)
    const note = decided ? reasonText(decided.reason) : undefined
    if (!explicit.has(`changes_requested|${mirrorJobId ?? ''}`)) add({ verdict: 'changes_requested', at: input.at, ...note ? { note } : {} })
  }
  return rows.sort((a, b) => reviewTime(b.at) - reviewTime(a.at))
}
export function ticketDetail(host: ViewHost, id: string) {
  const { store } = host
  const ticket = store.tickets.get(id)
  if (!ticket) return undefined
  const view = snapshot(host)
  const { stage } = ticketStage(ticket)
  const decision = store.decisions.get(ticket.decisionId)
  const input = (value: Ticket['inputs'][number]) => {
    const trigger = value.kind === 'trigger' ? store.triggers.get(value.triggerId) : undefined
    const handback = trigger && store.triggers.disposition(trigger.id)?.handbacks?.find(item => item.ticketId === id)
    const shown = trigger && { id: trigger.id, actor: view.actor(trigger.actor, trigger.human), human: trigger.human,
      preview: preview(trigger.text), thread: threadKey(trigger.threads[0]!),
      ...handback ? { handback: { reason: handback.reason, at: handback.at } } : {} }
    const text = (value.kind === 'text' || value.kind === 'note') && value.text ? { text: markdown(value.text) } : {}
    return { ...value, ...text, delivered: !ticket.undelivered.includes(value.id), ...shown ? { trigger: shown } : {} }
  }
  // Pass `human = false` for bot-originated mandates so the Source kind still labels the actor as a bot if removed from the policy list.
  const human = ticket.mandate.basis.via !== 'bot'
  return { ...ticketLine(view, ticket), mandate: { ...ticket.mandate, actor: view.actor(ticket.mandate.actor, human) },
    basis: basisFacts(ticket.mandate.basis, view.rule), paused: store.settings().paused,
    channels: ticket.channels.map(channel => channelLink(view, channel)),
    decision: decision ? decisionView(view, decision) : undefined,
    // Every started Assignment ran in the ticket's one worker Session. A running assignment whose worker reported a non-progress state has finished its turn unless a human response resumed the ticket.
    assignments: ticket.assignments.map(assignment => {
      const ref = assignmentRef(ticket, assignment)
      return { ...assignment, ...ref ? { ref } : {},
        ...assignment.state === 'running' && assignment.report && assignment.report.state !== 'progress' && stage !== 'working'
          ? { turnEndedAt: assignment.report.at } : {} }
    }),
    inputs: ticket.inputs.slice().reverse().map(input),
    reviews: ticketReviews(ticket, store),
    // Threads followed for context only (e.g., related issues) grant no authority and are marked with `context: true`.
    threads: view.threadsOf(id).map(thread => ({ ...threadSummary(view, thread),
      ...thread.context?.includes(id) ? { context: true as const } : {} })) }
}
export type TicketDetailView = NonNullable<ReturnType<typeof ticketDetail>>
/**
 * Session ref of a started assignment. An A2A assignment uses the remote `session_id` from its mirror, never a local
 * `worker-<ticket>` id that was not created. A DSH assignment keeps that local id.
 */
function assignmentRef(ticket: Ticket, assignment: Ticket['assignments'][number]): string | undefined {
  if (!assignment.startedAt) return undefined
  if (assignment.executor === 'a2a') {
    const session = assignment.delegation?.session_id
    return typeof session === 'string' && session ? session : undefined
  }
  return workerSessionId(ticket.id)
}
