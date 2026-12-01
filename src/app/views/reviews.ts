/** Read-only projection of delivery and Coach review outcomes on Tickets, for the Eval panel's delivery track. */
import { reasonText, type Ticket } from '../../core/index.ts'
import { a2aWorkbenchLink, latestA2AAssignment, page, ticketBrief, type ViewHost } from './records.ts'

export type ReviewVerdict = 'accepted' | 'changes_requested' | 'stopped'
export const REVIEW_VERDICTS: readonly ReviewVerdict[] = ['accepted', 'changes_requested', 'stopped']

/** One review event, projected from a Ticket's delegation mirror or from the outcome of a team-delegated Ticket. */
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
 * Projects every review the Store still holds, newest first. A delegation mirror's `review` object is preferred over the
 * flat `review_status`/`review_note`/`reviewed_at`/`reviewer` fields older gateways wrote; an accepted or stopped
 * team-delegated Ticket and a reopen input supply the Ticket-level outcomes. Every event is deduplicated by its own key,
 * and only the host's URL base is read to build a Workbench link: no network call is made.
 */
export function reviewList(view: ViewHost, verdict: 'all' | ReviewVerdict = 'all', window: '24h' | undefined = undefined,
  offset = 0, limit = 30) {
  const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
  const rows: ReviewRow[] = []
  const seen = new Set<string>()
  const add = (row: ReviewRow) => {
    if (since && row.at < since) return
    const key = `${row.ticketId}|${row.verdict}|${row.at}|${row.note ?? ''}|${row.jobId ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    rows.push(row)
  }
  for (const ticket of view.store.tickets.list()) {
    const owner = ownerOf(view, ticket)
    const assignment = latestA2AAssignment(ticket)
    const delegation = record(assignment?.delegation)
    const jobId = text(delegation?.job_id)
    const targetId = text(delegation?.target_id)
    const workbenchUrl = a2aWorkbenchLink(view.a2aWorkbenchUrl, jobId)
    const common = { ticketId: ticket.id, ticketSummary: ticketBrief(ticket.title), ticketTitle: ticket.title,
      ...owner.id ? { superagentId: owner.id } : {}, ...owner.name ? { superagentName: owner.name } : {},
      executor: assignment?.executor ?? (delegation ? 'a2a' : 'dsh'), ...targetId ? { targetId } : {},
      ...jobId ? { jobId } : {}, ...workbenchUrl ? { workbenchUrl } : {} }

    if (assignment && delegation) {
      const review = record(delegation.review)
      const status = verdictOf(review?.status ?? review?.review_status ?? delegation.review_status)
      if (status) {
        const note = text(review?.note ?? review?.review_note ?? delegation.review_note)
        const reviewer = text(review?.reviewer ?? delegation.reviewer)
        const at = text(review?.at ?? review?.reviewed_at ?? delegation.reviewed_at) ?? text(delegation.updated_at) ?? ticket.updatedAt
        add({ ...common, id: `review:${ticket.id}:${assignment.id}:${status}:${at}`, verdict: status, at,
          ...note ? { note } : {}, ...reviewer ? { reviewer } : {} })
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
  shown.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id))
  return { ...page(shown, offset, limit), total: shown.length }
}
export type ReviewListView = ReturnType<typeof reviewList>
