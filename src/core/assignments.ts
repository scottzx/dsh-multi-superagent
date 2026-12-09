/** What the Executor and its workers report about the Assignments that run tickets. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, liveTicket, runningAssignment } from './model.ts'
import type { A2ATicketProposal, Assignment, AssignmentExecutor, DelegationMirror, ExecutionOutcome, PendingProcessRequest,
  ReportState, Ticket } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { automatic, type Tickets } from './tickets.ts'

/** What an Assignment reports: a worker's report, or the Executor's own (`waiting` after an idle turn, `failed` after an error). */
export interface WorkerReport {
  state: ReportState
  summary: string
  /** Open question for a person: a string asks it, `null` clears an open one, and `undefined` keeps the current one. */
  question?: string | null
  /** The person's message whose request raised the question; routes the question to the channel where it was written. */
  askedBy?: string
  /** The person's question this report answers, which the worker thereby takes up; authorizes the main Session to send an answer reply. */
  answers?: string
  /** Optional follow-up ticket proposals returned by a worker under an A2A delegation. */
  proposals?: A2ATicketProposal[]
}
/** Facts an executor may attach when an assignment starts. `executor` is kept once set. */
export interface AssignmentFacts {
  executor?: AssignmentExecutor
  delegation?: DelegationMirror
}
/**
 * Facts an executor reports beside a delegation mirror: a non-L0 `submissionUnknown` flag, the compact Stage 1 outcome,
 * the structured process requests the job raised, and whether answering them dismisses the open question.
 */
export interface DelegationFacts {
  submissionUnknown?: boolean
  /** `null` clears the stored outcome; omitted leaves it untouched. */
  outcome?: ExecutionOutcome | null
  /** `null` or `[]` deletes the stored requests; a non-empty list sets them; omitted preserves them. */
  pendingRequests?: PendingProcessRequest[] | null
  /** Withdraw the open `attention` and return a `waiting` report to `progress`, so the ticket leaves the person stage. */
  clearAttention?: boolean
}
const RECOVERY_NOTE = 'The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.'

/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart
 * interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly replies: Replies) { super(options) }

  /**
   * Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits
   * `assignment.started`. `executor`, once recorded, is not replaced. `delegation` is the mirror the executor just read.
   */
  started(ticketId: string, assignmentId: string, facts?: AssignmentFacts): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended') return
    if (facts?.executor && !assignment.executor) assignment.executor = facts.executor
    if (facts?.delegation) assignment.delegation = facts.delegation
    assignment.state = 'running'; assignment.startedAt ??= this.now()
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    if (liveTicket(ticket) && ticket.undelivered.length) this.options.executor.deliver(ticket, assignment)
    this.emit('assignment.started', { ticketId, assignmentId })
  }
  /**
   * Records which executor owns a non-ended assignment, once. A later call does not move it. Does not mark the
   * assignment running: launch may still be queued.
   */
  claim(ticketId: string, assignmentId: string, executor: AssignmentExecutor): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended' || assignment.executor) return
    assignment.executor = executor
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
  }
  /**
   * Replaces the read-only delegation mirror on a non-ended assignment. The first mirror also claims the A2A executor.
   * `submissionUnknown` is stored beside the mirror, never inside `status`. `outcome`, when the executor supplies one, is
   * the compact Stage 1 outcome: it is stored beside the mirror, a `null` clears the stored one, and an omitted one keeps
   * what is already stored.
   */
  delegation(ticketId: string, assignmentId: string, mirror: DelegationMirror,
    facts?: DelegationFacts): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended') return
    if (!assignment.executor) assignment.executor = 'a2a'
    assignment.delegation = mirror
    if (facts?.outcome === null) delete assignment.outcome
    else if (facts?.outcome) assignment.outcome = facts.outcome
    if (facts?.submissionUnknown) assignment.a2aSubmissionUnknown = true
    else if (facts && facts.submissionUnknown === false) delete assignment.a2aSubmissionUnknown
    // An explicit `null` or an empty list is the gateway's confirmation that nothing is pending: clear the stored ones.
    // Omitting the field is a quiet poll and keeps them.
    if (facts?.pendingRequests === null || (facts?.pendingRequests && facts.pendingRequests.length === 0)) delete assignment.pendingRequests
    else if (facts?.pendingRequests) assignment.pendingRequests = [...facts.pendingRequests]
    const at = this.now()
    if (facts?.clearAttention) this.clearAttention(ticket, at, assignment)
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
  }
  /**
   * A person answered one process request: remove it from the assignment that carries the delegation, dismiss a mirror
   * `pending_approval_id` that names it, and, once nothing is left pending, withdraw the open question and return a
   * `waiting` report to progress. The last step is what keeps `ticketStage` from staying on `answer` or dropping to `idle`
   * after an answer.
   *
   * `assignmentId` is the assignment the caller authorized the answer against, so the route and this dismissal act on the
   * same one; omitted, the latest A2A assignment is used, which is where a delegation mirror lives. An ended Ticket or an
   * ended Assignment is a historical record: its `attention` and its report are facts about what happened, never live
   * state to rewrite, so this is then a no-op that returns the Ticket unchanged.
   */
  resolveProcessRequest(ticketId: string, requestId: string, assignmentId?: string): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return ticket
    const assignment = assignmentId
      ? ticket.assignments.find(item => item.id === assignmentId)
      : ticket.assignments.findLast(item => item.executor === 'a2a' || !!item.delegation) ?? latestAssignment(ticket)
    if (!assignment || assignment.state === 'ended') return ticket
    const stored = assignment.pendingRequests ?? []
    // Nothing on this assignment names the request, so there is nothing to dismiss: clearing `attention` here would drop a
    // question some other request (or a Coach escalation) raised.
    if (!stored.some(item => item.requestId === requestId) && assignment.delegation?.pending_approval_id !== requestId) return ticket
    const remaining = stored.filter(item => item.requestId !== requestId)
    if (remaining.length) assignment.pendingRequests = remaining
    else delete assignment.pendingRequests
    if (assignment.delegation?.pending_approval_id === requestId) {
      const { pending_approval_id: _dismissed, ...mirror } = assignment.delegation
      assignment.delegation = mirror
    }
    const at = this.now()
    if (!assignment.pendingRequests?.length) this.clearAttention(ticket, at, assignment)
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    return this.require(ticketId)
  }
  /**
   * Dismiss the question a process request raised: withdraw any unsent attention reply, delete `ticket.attention`, and turn a
   * `waiting` report back into `progress` without a report event, so the stage returns to `working` quietly.
   *
   * A `blocked` report is left alone: a governance escalation (a dual-key proposal a person decides in the Workbench) or a dual-key block raises
   * it for the blocker, not for the process request being resolved, so its question and its report stay as the reason the
   * Ticket is stuck. Deleting them would leave a blocked stage with nothing to read.
   */
  private clearAttention(ticket: Ticket, at: string, assignment?: Assignment): void {
    if (assignment?.report?.state === 'blocked') return
    if (ticket.attention) {
      this.replies.withdrawAttention(ticket.attention.id)
      delete ticket.attention
    }
    if (assignment?.report?.state === 'waiting') {
      assignment.report = { state: 'progress', summary: 'Resumed after pending request resolved.', at }
    }
  }
  /**
   * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
   * longer running. Its worker reads each once its Session takes it into a step (see `read`).
   */
  delivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id)); ticket.updatedAt = this.now()
    runningAssignment(ticket)!.deliveredAt = ticket.updatedAt
    for (const input of ticket.inputs) {
      if (input.kind === 'trigger' && inputIds.includes(input.id)) { input.readAt ??= null; input.deliveredTo = assignmentId }
    }
    delete ticket.delivery
    this.repo.tickets.save(ticket)
  }
  /** Records when the worker's Session of an open ticket took `inputIds` into a step, from which its model reads them. */
  read(ticketId: string, inputIds: string[]): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    for (const input of ticket.inputs) if (input.kind === 'trigger' && inputIds.includes(input.id)) input.readAt ||= this.now()
    this.repo.tickets.save(ticket)
  }
  turnEnded(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    runningAssignment(ticket)!.idleAt = this.now()
    this.repo.tickets.save(ticket)
  }
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.delivery = { error: error.slice(0, 300), at: this.now() }
    this.repo.tickets.save(ticket)
  }
  /**
   * Handles a running assignment interrupted by a host restart: restarts it with a recovery note unless its latest report is
   * `waiting`, `ready`, `blocked`, or `failed` and no input was delivered after that report, in which case it keeps its
   * session and flushes any waiting undelivered inputs.
   */
  interrupted(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    const running = ticket && runningAssignment(ticket)
    if (!ticket || !running) return
    const report = running.report
    const busy = !!running.deliveredAt && !!report && running.deliveredAt >= report.at
    const settled = !!report && ['waiting', 'ready', 'blocked', 'failed'].includes(report.state) && !busy
    if (!settled) this.tickets.restart(ticket, running, 'hostRestarted', RECOVERY_NOTE)
    else if (ticket.undelivered.length) this.options.executor.deliver(ticket, running)
  }
  /**
   * Records a worker status report on an open ticket's current assignment, updating `attention`, `answers`, held automated
   * inputs, and ending the ticket when `dropped` or when `ready` and not waiting on followed threads (`followsDone`).
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question combined with a ready result or answer,
   * or a question/answer referencing a non-human or unreached trigger.
   */
  report(ticketId: string, report: WorkerReport): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (report.question && (report.state === 'ready' || report.answers)) throw new UserError('questionWithResult')
    if (report.askedBy && !report.question) throw new UserError('askerWithoutQuestion')
    const person = (id: string, channel: boolean) => {
      const trigger = this.repo.triggers.get(id)
      return !!trigger?.human && (!channel || !!trigger.channel) && this.reaches(ticket, trigger, false)
    }
    if (report.askedBy && !person(report.askedBy, true)) throw new UserError('notAsker')
    if (report.answers && !person(report.answers, false)) throw new UserError('notAnswerable')
    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
    if (!assignment) throw new UserError('unknownAssignment')
    if (assignment.state === 'ended') throw new UserError('assignmentEnded')
    const at = this.now()
    const previous = ticket.attention
    const ask = (question: string) => ({ id: key('attention', ticketId, question, at), question, ...(report.askedBy ? { triggerId: report.askedBy } : {}) })
    const asked = report.question && report.question !== previous?.question ? ask(report.question) : previous
    const attention = report.question === null || report.state === 'ready' ? undefined : asked
    if (attention) ticket.attention = attention
    else delete ticket.attention
    // A replaced or cleared attention question withdraws any pending unsent reply for the previous question from the outbox.
    if (previous && previous.id !== attention?.id) this.replies.withdrawAttention(previous.id)
    assignment.report = { state: report.state, summary: report.summary, at,
      ...(report.proposals?.length ? { proposals: report.proposals } : {}) }
    ticket.updatedAt = at
    if (report.answers && !ticket.answers?.includes(report.answers)) ticket.answers = [...ticket.answers ?? [], report.answers]
    if (report.answers) this.takeUp(ticketId, report.answers)
    if (report.state === 'blocked' || report.state === 'failed') ticket.undelivered = ticket.undelivered.filter(id => !automatic(ticket.inputs.find(input => input.id === id)))
    this.repo.tickets.save(ticket)
    // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds, with that outcome.
    const ready = !ticket.follows?.length ? 'completed' : this.tickets.followsDone(ticket)?.outcome
    // A dropped report after a close the ticket deferred ends it as the close did, which its final notice tells.
    const outcome = report.state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : report.state === 'ready' ? ready : undefined
    if (outcome) this.tickets.end(ticketId, 'executor', outcome, at)
    return this.require(ticketId)
  }
  /** The ticket, while it is open and `assignmentId` runs it. */
  private running(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.require(ticketId)
    return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }
}
