/** Read-only projection of delivery and Coach review outcomes on Tickets, for the Eval panel's delivery track. */
import { reasonText, type Ticket } from '../../core/index.ts'
import { a2aWorkbenchLink, latestA2AAssignment, page, ticketBrief, type ViewHost } from './records.ts'

export type ReviewVerdict = 'accepted' | 'changes_requested' | 'stopped'
export const REVIEW_VERDICTS: readonly ReviewVerdict[] = ['accepted', 'changes_requested', 'stopped']

/** One review event, projected from a Ticket's delegation mirror, from Coach review records, or from its outcome. */
export interface ReviewRow {
  id: string
  ticketId: string
  ticketSummary: string
  ticketTitle: string
  superagentId?: string
  superagentName?: string
  executor?: string
  targetId?: string
  jobId?: string
  verdict: ReviewVerdict
  note?: string
  reviewer?: string
  at: string
  workbenchUrl?: string
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined
const verdictOf = (value: unknown): ReviewVerdict | undefined => REVIEW_VERDICTS.find(verdict => verdict === value)
/** Parse any timestamp form, including non-`Z` offsets, once; unknown times sort last and fall outside a time window. */
const timeOf = (value: string | undefined): number => {
  const time = Date.parse(value ?? '')
  return Number.isFinite(time) ? time : -Infinity
}

/** The superagent answerable for a team-delegated Ticket: its delegator, its team's owner, or the group's current owner. */
function ownerOf(view: ViewHost, ticket: Ticket): { id?: string; name?: string } {
  const basis = ticket.mandate.basis.via === 'team' ? ticket.mandate.basis : undefined
  if (!basis) return {}
  const team = view.store.team.teams.get(basis.team)
  const id = basis.delegator ?? basis.lead.id ?? team?.leadId
  if (!id) return {}
  return { id, name: view.store.team.superagents.get(id)?.name }
}

/**
 * Projects every review the Store still holds, newest first. An explicit Coach review record wins over the matching
 * delegation mirror or Ticket outcome: the gateway may report only a verdict with a different timestamp. A delegation
 * mirror's `review` object is preferred over the flat fields older gateways wrote, and an accepted, stopped or reopened
 * Ticket supplies the older Ticket-level outcomes. Every event is deduplicated by its own key, and only the host's URL
 * base is read to build a Workbench link: no network call is made.
 */
export function reviewList(view: ViewHost, verdict: 'all' | ReviewVerdict = 'all', window: '24h' | undefined = undefined,
  offset = 0, limit = 30) {
  const since = window ? Date.now() - 86_400_000 : undefined
  const rows: ReviewRow[] = []
  const seen = new Set<string>()
  const explicit = new Set<string>()
  const add = (row: ReviewRow, source: 'coach' | 'mirror' | 'ticket' = 'ticket'): boolean => {
    if (since !== undefined && timeOf(row.at) < since) return false
    if (source !== 'coach' && explicit.has(`${row.ticketId}|${row.verdict}|${row.jobId ?? ''}`)) return false
    const key = `${row.ticketId}|${row.verdict}|${row.at}|${row.note ?? ''}|${row.jobId ?? ''}`
    if (seen.has(key)) return false
    seen.add(key)
    rows.push(row)
    return true
  }
  for (const ticket of view.store.tickets.list()) {
    const owner = ownerOf(view, ticket)
    const assignment = latestA2AAssignment(ticket)
    const delegation = record(assignment?.delegation)
    const delegationJobId = text(delegation?.job_id)
    const delegationTargetId = text(delegation?.target_id)
    const commonFor = (jobId: string | undefined, targetId: string | undefined) => {
      const workbenchUrl = a2aWorkbenchLink(view.a2aWorkbenchUrl, jobId)
      return { ticketId: ticket.id, ticketSummary: ticketBrief(ticket.title), ticketTitle: ticket.title,
        ...owner.id ? { superagentId: owner.id } : {}, ...owner.name ? { superagentName: owner.name } : {},
        executor: assignment?.executor ?? (delegation ? 'a2a' : 'dsh'), ...targetId ? { targetId } : {},
        ...jobId ? { jobId } : {}, ...workbenchUrl ? { workbenchUrl } : {} }
    }
    const common = commonFor(delegationJobId, delegationTargetId)

    for (const review of ticket.reviews ?? []) {
      const jobId = text(review.jobId) ?? delegationJobId
      const targetId = text(review.targetId) ?? delegationTargetId
      const note = text(review.note)
      const reviewer = text(review.reviewer)
      const added = add({ ...commonFor(jobId, targetId), id: `coach:${ticket.id}:${review.id}`, verdict: review.verdict, at: review.at,
        ...note ? { note } : {}, ...reviewer ? { reviewer } : {} }, 'coach')
      if (added) explicit.add(`${ticket.id}|${review.verdict}|${jobId ?? ''}`)
    }
    if (assignment && delegation) {
      const review = record(delegation.review)
      const status = verdictOf(review?.status ?? review?.review_status ?? delegation.review_status)
      if (status) {
        const note = text(review?.note ?? review?.review_note ?? delegation.review_note)
        const reviewer = text(review?.reviewer ?? delegation.reviewer)
        const at = text(review?.at ?? review?.reviewed_at ?? delegation.reviewed_at) ?? text(delegation.updated_at) ?? ticket.updatedAt
        add({ ...common, id: `review:${ticket.id}:${assignment.id}:${status}:${at}`, verdict: status, at,
          ...note ? { note } : {}, ...reviewer ? { reviewer } : {} }, 'mirror')
      }
    }
    if (owner.id && ticket.ended) {
      const note = ticket.ended.reason ?? assignment?.report?.summary
      const at = ticket.ended.at
      if (ticket.ended.outcome === 'stopped') {
        add({ ...common, id: `ticket:${ticket.id}:stopped:${at}`, verdict: 'stopped', at, ...note ? { note } : {} })
      } else if (ticket.ended.by === 'human') {
        add({ ...common, id: `ticket:${ticket.id}:accepted:${at}`, verdict: 'accepted', at, ...note ? { note } : {} })
      }
    }
    for (const input of ticket.inputs) {
      if (input.kind !== 'reopen') continue
      const decided = view.store.decisions.get(input.decisionId)
      const note = decided ? reasonText(decided.reason) : undefined
      add({ ...common, id: `ticket:${ticket.id}:reopen:${input.decisionId}:${input.at}`, verdict: 'changes_requested',
        at: input.at, ...note ? { note } : {} })
    }
  }
  const shown = verdict === 'all' ? rows : rows.filter(row => row.verdict === verdict)
  shown.sort((a, b) => {
    const left = timeOf(a.at), right = timeOf(b.at)
    return left === right ? a.id.localeCompare(b.id) : right - left
  })
  return { ...page(shown, offset, limit), total: shown.length }
}
export type ReviewListView = ReturnType<typeof reviewList>
