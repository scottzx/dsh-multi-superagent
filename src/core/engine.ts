/** The domain Engine: the single entry point of the core, and the role interfaces its callers receive. */
import { UserError } from './errors.ts'
import { key } from './ids.ts'
import { isoTime, liveTicket } from './model.ts'
import type { A2ADelegationSpec, AssignmentExecutor, ChannelRef, Decision, DelegationMirror, DeliveryReview, ExecutionOutcome, InboxItem, PolicyEffect,
  Superagent, Team, TeamMessage, TeamMessageKind, TeamTask, ThreadRef, Ticket, Trigger } from './model.ts'
import type { Candidate, Repositories } from './ports.ts'
import type { EngineOptions } from './part.ts'
import { Assignments, type AssignmentFacts, type DelegationFacts, type WorkerReport } from './assignments.ts'
import { Evals, type Outcome } from './evals.ts'
import { Intake, type ReceiveResult } from './intake.ts'
import { Replies, type Reply, type ReplyRequest } from './replies.ts'
import { Tickets } from './tickets.ts'
import { Teams, type InboxBatch, type SendOptions, type SubagentSpawnSpec, type SuperagentChange, type TeamEventInput,
  type TeamEventResult } from './team.ts'

export type { EngineOptions } from './part.ts'
export type { AssignmentFacts, DelegationFacts, WorkerReport } from './assignments.ts'
export type { Outcome } from './evals.ts'
export type { ReceiveResult } from './intake.ts'
export type { Reply, ReplyRequest } from './replies.ts'

/**
 * Single transactional entry point for mutating Triggers, Threads, Decisions, Tickets, and Assignments.
 * Coordinates Intake, Evals, Tickets, Assignments, and Replies inside synchronous repository transactions while queuing side
 * effects through ports. Callers receive role-scoped `Pick` interfaces rather than the full engine.
 */
export class Engine {
  private readonly repo: Repositories
  private readonly replies: Replies
  private readonly tickets: Tickets
  private readonly assignments: Assignments
  private readonly evals: Evals
  private readonly intake: Intake
  private readonly teams: Teams
  constructor(private readonly options: EngineOptions) {
    this.repo = options.repo
    this.replies = new Replies(options)
    this.tickets = new Tickets(options, this.replies)
    this.assignments = new Assignments(options, this.tickets, this.replies)
    this.evals = new Evals(options, this.tickets)
    this.intake = new Intake(options, this.tickets)
    this.teams = new Teams(options, this.tickets)
  }

  // Sources

  /**
   * A Source's request to take in a Trigger: store it once, fan it out to the tickets that subscribe to its Threads (to an
   * ended one only a person's message, which resumes it at once unless processing is paused, and to none a person stopped),
   * and queue it for Eval on its primary Thread unless a ticket's worker decides it (see `followupOwners`).
   * Triggers that arrive while an Eval of that Thread runs wait together for the next one.
   */
  receive(trigger: Trigger): ReceiveResult { return this.repo.atomic(() => this.intake.receive(trigger)) }
  /**
   * A Source's request to make an open ticket follow one of its Threads, such as a pull request's, `own` when the ticket
   * opened it: the ticket subscribes to it, and a ready report ends it only once `followsDone` holds (see `Tickets.followsDone`).
   * @throws UserError when the ticket is unknown or has ended.
   */
  bindThread(ticketId: string, thread: ThreadRef, own: boolean): Ticket {
    return this.repo.atomic(() => this.tickets.bind(ticketId, thread, own))
  }
  /**
   * A Source's fact that a Thread closed, such as its pull request's merge, at the time it happened. An open ticket that
   * follows it ends once it is done with the Threads it follows, unless work resumed since the close has not finished, or
   * its worker took up a person's message the ticket decides after its latest report.
   */
  threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void {
    // Normalize source timestamps (such as GitHub whole seconds) to canonical ISO form.
    this.repo.atomic(() => { this.tickets.threadClosed(thread, outcome, isoTime(at)) })
  }

  // The clock

  /**
   * Requeues overdue Evals up to `REQUEUES` times before recording `unavailable` (undelivered Evals never expire), starts the
   * Evals of Threads whose queued Triggers wait, and resumes ended tickets a person's message reached while processing was
   * paused. While processing is paused, nothing expires: each Eval in progress notes when the pause began, and its deadline
   * moves forward by the pause's length once processing resumes. Each Eval and each ticket update takes one transaction.
   */
  evaluateDue(): void {
    const policy = this.options.policy()
    for (const thread of this.repo.threads.active()) if (thread.evaluating) this.repo.atomic(() => { this.evals.due(thread, policy) })
    if (policy.paused) return
    for (const ticket of this.repo.tickets.active()) {
      if (!liveTicket(ticket) && ticket.undelivered.length) this.repo.atomic(() => { this.tickets.wake(ticket.id) })
    }
    for (const thread of this.repo.threads.active()) {
      if (thread.pending.length && !thread.evaluating) this.repo.atomic(() => { this.evals.start(thread.key, policy) })
    }
  }

  // The main Session

  /** The candidate of the Eval that holds a Trigger, as its assessor sees it; undefined while no Eval holds it. */
  candidate(triggerId: string): Candidate | undefined { return this.evals.candidate(triggerId) }
  /**
   * Decide a Trigger: the Eval that holds it, or a direct Eval of it alone when none does, such as a person's explicit
   * request the main Session routes. A proactive candidate is accepted only in `auto` mode with enabled rules its assessment
   * matched, and a Trigger that already started a ticket returns that ticket's Decision. An invalid stop is recorded as
   * `ignore`; one judged under an older Policy as `unavailable`.
   * @throws UserError when the Trigger is unknown or not admissible, `outcome.evalId` names an Eval that has finished, a
   * ticket's worker still decides the Trigger and the outcome is not a stop, or an inferred candidate is accepted outside `auto`
   * mode or without enabled matching rules.
   */
  decide(triggerId: string, outcome: Outcome): Decision { return this.repo.atomic(() => this.evals.decide(triggerId, outcome)) }
  /**
   * Attach a Trigger to a ticket that the message points at: the ticket follows the Trigger's Threads and receives it as an
   * Input with the routing note, and the Eval that holds the Trigger ends, since the ticket has it now; the other Triggers of
   * its batch wait for a fresh Eval. A note for an Input the worker already received goes out as a new Input, and so does a
   * message the ticket let go, read for context only, or had before it ended. An ended ticket resumes under its Mandate, at
   * once unless processing is paused.
   * @throws UserError for a ticket a person stopped, which withdrew its Mandate, or one whose Mandate the Policy no longer holds.
   */
  attach(ticketId: string, triggerId: string, note?: string): Ticket {
    return this.repo.atomic(() => {
      // A message this ticket's worker handed back is not its work: attached here, no worker would decide it, and it could not be handed back again.
      const handedBack = this.repo.triggers.disposition(triggerId)?.handbacks?.some(item => item.ticketId === ticketId)
      if (handedBack) throw new UserError('handedBackHere')
      const trigger = this.tickets.attachable(ticketId, triggerId)
      this.evals.withdraw(trigger)
      this.tickets.attach(ticketId, trigger, note)
      this.evals.routed(triggerId, ticketId)
      this.tickets.wake(ticketId)
      return this.repo.tickets.get(ticketId)!
    })
  }
  /**
   * Ask a running worker that waits in `waiting` state for its status; any other worker is left alone.
   * @returns whether the worker was asked.
   * @throws UserError when the ticket is unknown.
   */
  requestStatus(ticketId: string): boolean { return this.repo.atomic(() => this.tickets.requestStatus(ticketId)) }
  /**
   * Queue a message for the Channel its purpose names: an acknowledgement or an answer goes where the person's message was
   * written, attention where the message that raised the question was, else, like a result, to the conversation the ticket
   * started in. A message queued before is not queued again (see `Replies.reply`).
   * @throws UserError when the ticket or trigger is unknown or the purpose's rule refuses it, such as a result of a ticket that
   * is not ready, completed, merged, or dropped.
   */
  reply(request: ReplyRequest): Reply { return this.repo.atomic(() => this.replies.reply(request)) }

  // People, through the panel or the main Session

  /** The assessor delivered an Eval's candidate to its Session: the Eval's deadline counts from now. */
  candidateDelivered(evalId: string): void { this.repo.atomic(() => { this.evals.delivered(evalId, this.options.policy()) }) }
  /**
   * Queue a stored Trigger for a fresh Eval, such as a person's replay; returns false while an Eval holds it.
   * @throws UserError when the trigger is unknown.
   */
  reevaluate(triggerId: string): boolean { return this.repo.atomic(() => this.evals.reevaluate(triggerId)) }
  /**
   * A person dismisses the problem an unavailable Decision shows: the overview lists it no more.
   * @throws UserError for a Decision that is unknown or not unavailable.
   */
  dismiss(decisionId: string): Decision { return this.repo.atomic(() => this.evals.dismiss(decisionId)) }
  /**
   * Drop every ticket's Subscription to a Thread, until a new Decision subscribes one again.
   * @returns whether a Subscription was dropped.
   */
  unsubscribe(thread: string): boolean { return this.repo.atomic(() => this.tickets.dropSubscriptions(thread, 'person')) }
  /**
   * A person stops a ticket, which withdraws its Mandate: it ends and receives nothing more.
   * @throws UserError when the ticket is unknown.
   */
  stopTicket(ticketId: string, reason?: string): Ticket { return this.repo.atomic(() => this.tickets.stop(ticketId, reason)) }
  /**
   * Append a Coach's delivery review to a Ticket without changing its state or report. The review keeps its verdict,
   * author, note and job when the gateway mirror later reports only a status, so the Eval panel can show what was decided.
   * @throws UserError when the ticket is unknown.
   */
  deliveryReview(ticketId: string, review: Omit<DeliveryReview, 'id' | 'at'>): Ticket {
    return this.repo.atomic(() => {
      const ticket = this.repo.tickets.get(ticketId)
      if (!ticket) throw new UserError('unknownTicket')
      const at = this.options.now?.() ?? new Date().toISOString()
      const entry: DeliveryReview = { ...review, id: key('delivery-review', ticketId, review.verdict, at, String(ticket.reviews?.length ?? 0)), at }
      const updated = { ...ticket, reviews: [...ticket.reviews ?? [], entry], updatedAt: at }
      this.repo.tickets.save(updated)
      return updated
    })
  }
  /**
   * A person retries a ticket whose worker reported failed or blocked (or whose input delivery failed): the stalled
   * Assignment ends and a new one starts under the same Mandate.
   * @throws UserError when the ticket is unknown, has ended, or is not retryable.
   */
  retryTicket(ticketId: string): Ticket { return this.repo.atomic(() => this.tickets.retry(ticketId)) }

  // The Executor

  /**
   * The Executor's fact that an Assignment runs; the Inputs that wait for it go out.
   * @throws UserError when the ticket is unknown.
   */
  assignmentStarted(ticketId: string, assignmentId: string, facts?: AssignmentFacts): void {
    this.repo.atomic(() => { this.assignments.started(ticketId, assignmentId, facts) })
  }
  /**
   * The executor's claim on a pending assignment, before launch finishes. Recorded once; a later claim does not move it.
   * @throws UserError when the ticket is unknown.
   */
  assignmentExecutor(ticketId: string, assignmentId: string, executor: AssignmentExecutor): void {
    this.repo.atomic(() => { this.assignments.claim(ticketId, assignmentId, executor) })
  }
  /**
   * The executor's read-only delegation mirror. The first mirror for an assignment also claims the A2A executor.
   * A compact Stage 1 `outcome`, when supplied, is stored beside the mirror; `null` clears the stored one.
   * @throws UserError when the ticket is unknown.
   */
  assignmentDelegation(ticketId: string, assignmentId: string, mirror: DelegationMirror,
    facts?: DelegationFacts): void {
    this.repo.atomic(() => { this.assignments.delegation(ticketId, assignmentId, mirror, facts) })
  }
  /**
   * A person (or the trusted `:3082` relay acting for one) answered a process request: the assignment that carries the
   * delegation drops it, a matching mirror `pending_approval_id` is dismissed, and the last answer withdraws `attention` and
   * returns a `waiting` report to progress, so the Ticket leaves the person stage instead of staying on `answer` or dropping
   * to `idle`. `assignmentId` binds the dismissal to the assignment the answer route authorized, so both act on the same one;
   * an ended Ticket or an ended Assignment is a historical record and is left untouched.
   * @throws UserError when the ticket is unknown.
   */
  resolveProcessRequest(ticketId: string, requestId: string, assignmentId?: string): Ticket {
    return this.repo.atomic(() => this.assignments.resolveProcessRequest(ticketId, requestId, assignmentId))
  }
  /**
   * The Executor's fact that Inputs reached the Assignment that runs the ticket, which clears a failed delivery. A fact about
   * an Assignment that no longer runs is dropped. Its worker reads each once its Session takes it into a step (`inputsRead`).
   */
  inputsDelivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    this.repo.atomic(() => { this.assignments.delivered(ticketId, assignmentId, inputIds) })
  }
  /**
   * The Executor's fact that the worker's Session of an open ticket took the messages that carried Inputs into a step, from
   * which its model reads them: a report or the end of a turn after that counts them as read at the ticket's end.
   * @throws UserError when the ticket is unknown.
   */
  inputsRead(ticketId: string, inputIds: string[]): void {
    this.repo.atomic(() => { this.assignments.read(ticketId, inputIds) })
  }
  /** The Executor's fact that a turn of the worker of the Assignment that runs the ticket ended, after a report too. */
  turnEnded(ticketId: string, assignmentId: string): void {
    this.repo.atomic(() => { this.assignments.turnEnded(ticketId, assignmentId) })
  }
  /** The Executor's fact that delivering Inputs to the Assignment that runs the ticket failed; the ticket shows it until a delivery succeeds. */
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    this.repo.atomic(() => { this.assignments.deliveryFailed(ticketId, assignmentId, error) })
  }
  /**
   * A worker's request, through its Executor, to mark a Thread attached to its ticket unrelated, for `reason`: only that
   * ticket's Subscription drops, until a new Decision subscribes it again.
   * @throws UserError when the ticket is unknown, or for the Thread the ticket started on, one a Source bound it to (such as
   * its pull request's), or one it does not follow.
   */
  markUnrelated(ticketId: string, thread: string, reason: string): void {
    this.repo.atomic(() => { this.tickets.markUnrelated(ticketId, thread, reason) })
  }
  /**
   * An Executor's Subscription to a Thread it found related, for context: see `Tickets.followForContext` and `Thread.context`.
   * @returns false when the ticket already follows the Thread.
   * @throws UserError when the ticket is unknown or has ended.
   */
  followForContext(ticketId: string, thread: ThreadRef): boolean {
    return this.repo.atomic(() => this.tickets.followForContext(ticketId, thread))
  }
  /**
   * A fact the main Session gives an open ticket's Executor: see `Tickets.note`.
   * @throws UserError when the ticket is unknown or has ended.
   */
  note(ticketId: string, text: string): Ticket { return this.repo.atomic(() => this.tickets.note(ticketId, text)) }
  /**
   * An Executor's hand-back of a message that reached its ticket but asks for more than it: see `Evals.handback`.
   * @returns whether it was queued for Eval: false while another ticket still decides it, and for one this ticket did not decide (see `Evals.handback`).
   * @throws UserError when the ticket or trigger is unknown, the trigger did not reach the ticket, or the ticket already handed it back.
   */
  handback(ticketId: string, triggerId: string, reason: string): boolean {
    return this.repo.atomic(() => this.evals.handback(ticketId, triggerId, reason))
  }
  /**
   * Record a report on an open ticket's current Assignment. Its question for a person (`attention`) is asked, kept, or
   * cleared (`null` or a `ready` report), and a replaced attention question whose reply has not been sent yet is withdrawn
   * from the outbox. A `blocked` or `failed` report holds back automated inputs until a human message arrives. A `dropped`
   * report ends the ticket, and a `ready` report ends it: `completed` without followed Threads, else with the `followsDone`
   * outcome once `followsDone` holds.
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question that comes with a ready result or an
   * answer, or a question or answer that names a message that is not a person's or did not reach the ticket.
   */
  report(ticketId: string, report: WorkerReport): Ticket {
    return this.reportDetailed(ticketId, report).ticket
  }
  /**
   * {@link report}, and whether a team delegation actually notified an active member. `onDelegatedTicketReport` says nothing
   * for a closed or paused team, or one whose delegator, assignee and owner are all inactive, and the executor relays the
   * report to the main Session when that happens, so no Report is left without a reader.
   */
  reportDetailed(ticketId: string, report: WorkerReport): { ticket: Ticket; teamNotified: boolean } {
    return this.repo.atomic(() => {
      const updated = this.assignments.report(ticketId, report)
      const event = this.teams.onDelegatedTicketReport(updated, report)
      // A replayed event was noticed before; otherwise the team message must have woken a member, which a paused team does not.
      const teamNotified = !!event && (event.deduped ? (event.message.mentions?.length ?? 0) > 0 : event.woke.length > 0)
      return { ticket: updated, teamNotified }
    })
  }
  /**
   * Handles an assignment that was running when the host stopped: restarts it with a recovery note unless its latest report is
   * `waiting`, `ready`, `blocked`, or `failed` and no Input reached its worker after that report, in which case it keeps its
   * Session and state and gets the Inputs that wait for it.
   */
  assignmentInterrupted(ticketId: string, assignmentId: string): void {
    this.repo.atomic(() => { this.assignments.interrupted(ticketId, assignmentId) })
  }

  // The team of superagents

  /** Register a superagent identity. @throws UserError when the id is taken. */
  addSuperagent(superagent: Superagent): Superagent { return this.repo.atomic(() => this.teams.addSuperagent(superagent)) }
  /** Change a superagent's persona, skills, directory or disabled state. @throws UserError when it is unknown. */
  updateSuperagent(id: string, change: SuperagentChange): Superagent {
    return this.repo.atomic(() => this.teams.updateSuperagent(id, change))
  }
  /** Every superagent identity, oldest first. */
  superagents(): Superagent[] { return this.teams.superagents() }
  /** Create a team conversation. @throws UserError when the id is taken or a member is unknown. */
  addTeam(team: Team): Team { return this.repo.atomic(() => this.teams.addTeam(team)) }
  /** A superagent identity, or undefined when it is unknown. */
  superagent(id: string): Superagent | undefined { return this.teams.superagent(id) }
  /** A team, or undefined when it is unknown. */
  team(id: string): Team | undefined { return this.teams.team(id) }
  /** The open teams, oldest first. */
  openTeams(): Team[] { return this.teams.openTeams() }
  /** The tasks of a team, oldest first. */
  tasks(teamId: string): TeamTask[] { return this.teams.tasks(teamId) }
  /** The messages of a team, oldest first. */
  messages(teamId: string): TeamMessage[] { return this.teams.messages(teamId) }
  /** Record a message on a team and put it in the inbox of every member it mentions, which is what wakes them. */
  sendTeamMessage(teamId: string, from: string, text: string, kind: TeamMessageKind, options?: SendOptions): TeamMessage {
    return this.repo.atomic(() => this.teams.sendMessage(teamId, from, text, kind, options))
  }
  /** Deliver an external Channel 2 event with idempotency and Strategy 3 routing. */
  notifyTeamEvent(input: TeamEventInput): TeamEventResult {
    return this.repo.atomic(() => this.teams.notifyEvent(input))
  }
  /** The person's identity, created once at startup so every group can include it. */
  ensureHuman(): Superagent { return this.repo.atomic(() => this.teams.ensureHuman()) }
  /** Alice, the business superagent a deployment starts with. She joins the all-hands group and owns it until the owner changes. */
  ensureAlice(): Superagent { return this.repo.atomic(() => this.teams.ensureAlice()) }
  /** The standing all-hands group: every business superagent, not Bob. */
  ensureAllHands(): Team | undefined { return this.repo.atomic(() => this.teams.ensureAllHands()) }
  /** Name a group's owner. The new owner is already a member. */
  setTeamOwner(teamId: string, ownerId: string): Team { return this.repo.atomic(() => this.teams.setOwner(teamId, ownerId)) }
  /** The owner adds a business superagent to a group other than all-hands. */
  addTeamMember(teamId: string, by: string, memberId: string): Team { return this.repo.atomic(() => this.teams.addMember(teamId, by, memberId)) }
  /** The group owner spawns a new specialist subagent into the group without allowing nested spawning. */
  spawnTeamSubagent(teamId: string, by: string, spec: SubagentSpawnSpec): { superagent: Superagent; team: Team } {
    return this.repo.atomic(() => this.teams.spawnSubagent(teamId, by, spec))
  }
  /** The owner removes a member other than themselves from a group other than all-hands. */
  removeTeamMember(teamId: string, by: string, memberId: string): Team { return this.repo.atomic(() => this.teams.removeMember(teamId, by, memberId)) }
  /** Dissolve a group. The all-hands group cannot be dissolved. */
  dissolveTeam(teamId: string, summary: string): Team { return this.repo.atomic(() => this.teams.dissolve(teamId, summary)) }
  /** Deliver a request to a group's owner. Bob does not join the group. */
  handOffTeam(teamId: string, text: string): TeamMessage { return this.repo.atomic(() => this.teams.handOff(teamId, text)) }
  /** Whether `id` is the person, who runs no Session. */
  isHuman(id: string): boolean { return this.teams.isHuman(id) }
  /** A bot's mentions waiting for it, oldest first. */
  inbox(botId: string, state: 'pending' | 'delivered' = 'pending'): InboxItem[] { return this.teams.inbox(botId, state) }
  /** Take a bot's waiting mentions as one batch, or undefined when nothing waits. */
  takeBatch(botId: string): InboxBatch | undefined { return this.teams.takeBatch(botId) }
  /** Mark a batch's mentions delivered and advance the bot's read cursors. */
  deliverBatch(botId: string, batch: InboxBatch): void { this.repo.atomic(() => this.teams.deliverBatch(botId, batch)) }
  /** Pause a group by hand; its messages are still recorded, but its mentions wake nobody. */
  pauseTeam(teamId: string): Team { return this.repo.atomic(() => this.teams.pause(teamId)) }
  /** Resume a paused group and clear its mention chain. */
  resumeTeam(teamId: string): Team { return this.repo.atomic(() => this.teams.resume(teamId)) }
  /** Propose a division for a team: one task per member, each with its text, `after` members and declared outputs. */
  proposeTeam(teamId: string, specs: readonly { assigneeId: string; text: string; after?: string[]; outputs?: string[] }[]): TeamTask[] {
    return this.repo.atomic(() => this.teams.propose(teamId, specs))
  }
  /** Dispatch a team's proposed tasks: start those ready and mark the rest waiting. */
  dispatchTeam(teamId: string): TeamTask[] { return this.repo.atomic(() => this.teams.dispatch(teamId)) }
  /** Record a team task's outcome from its assignee. */
  reportTeamTask(taskId: string, report: { state: 'done' | 'failed' | 'waiting'; summary: string; outputs?: string[] }): TeamTask {
    return this.repo.atomic(() => this.teams.report(taskId, report))
  }
  /** Close a team round with the lead's closing decision. */
  closeTeam(teamId: string, by: string, summary: string): TeamMessage { return this.repo.atomic(() => this.teams.close(teamId, by, summary)) }
  /**
   * Delegate concrete implementation to a worker under a team mandate.
   * A non-empty `taskId` must be a working task. An empty `taskId` delegates directly as `delegatorId`.
   */
  delegateTeamWork(teamId: string, taskId: string | undefined, text: string, name: string, outputs?: string[],
    a2a?: A2ADelegationSpec, delegatorId?: string): { ticketId: string; outputs: string[] } {
    return this.repo.atomic(() => this.teams.delegate(teamId, taskId, text, name, outputs, a2a, delegatorId))
  }

  // The SuperagentRunner

  /** The runner's fact that a task's turn runs. */
  superagentStarted(teamId: string, taskId: string): void { this.repo.atomic(() => this.teams.superagentStarted(teamId, taskId)) }
  /** The runner's fact that a team's messages reached a running turn. */
  superagentDelivered(teamId: string, taskId: string): void { this.repo.atomic(() => this.teams.superagentDelivered(teamId, taskId)) }
  /** The runner's fact that a task's turn ended without a report. */
  superagentTurnEnded(teamId: string, taskId: string): void { this.repo.atomic(() => this.teams.superagentTurnEnded(teamId, taskId)) }
  /** The runner's fact that a task's turn failed. */
  superagentFailed(teamId: string, taskId: string, error: string): void { this.repo.atomic(() => this.teams.superagentFailed(teamId, taskId, error)) }

  // Settings

  /**
   * The Policy changed: each open ticket in `effects` is told how the change bears on it, and Evals in progress start again
   * under the new version.
   */
  policyChanged(from: string, to: string, effects: ReadonlyMap<string, PolicyEffect> = new Map()): void {
    this.repo.atomic(() => { this.tickets.policyChanged(from, to, effects); this.evals.policyChanged(from, to) })
  }
}

/** What Sources ask and tell the Engine. */
export type EngineForSources = Pick<Engine, 'receive' | 'bindThread' | 'threadClosed'>
/** What the main Session asks of the Engine. */
export type EngineForMainSession = Pick<Engine, 'candidate' | 'candidateDelivered' | 'decide' | 'attach' | 'reply' | 'requestStatus' | 'note'>
/** What people ask of the Engine, through the panel or the main Session. */
export type EngineForPeople = Pick<Engine, 'stopTicket' | 'retryTicket' | 'reevaluate' | 'unsubscribe' | 'dismiss' | 'resolveProcessRequest'>
/** What Settings tells the Engine. */
export type EngineForSettings = Pick<Engine, 'policyChanged'>
/** What the Executor tells the Engine, and what its workers ask of it. */
export type EngineForExecutor = Pick<Engine, 'assignmentStarted' | 'assignmentExecutor' | 'assignmentDelegation' | 'inputsDelivered'
  | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'assignmentInterrupted' | 'report' | 'reportDetailed' | 'markUnrelated' | 'handback'
  | 'followForContext' | 'reply'>
/** What the SuperagentRunner reports back to the Engine about superagent turns. */
export type EngineForSuperagentRunner = Pick<Engine, 'superagentStarted' | 'superagentDelivered' | 'superagentTurnEnded' | 'superagentFailed'
  | 'takeBatch' | 'deliverBatch' | 'inbox'>
/** What Bob asks of the Engine: hire, create a group, name its owner, hand the request over, and dissolve. He does not speak or dispatch. */
export type EngineForLead = Pick<Engine, 'superagent' | 'superagents' | 'team' | 'openTeams' | 'tasks' | 'messages'
  | 'addSuperagent' | 'updateSuperagent' | 'addTeam' | 'setTeamOwner' | 'dissolveTeam' | 'handOffTeam' | 'ensureAllHands'>
/** What a business superagent asks of the Engine. The group's owner also adds and removes members and proposes its tasks. */
export type EngineForSpecialist = Pick<Engine, 'tasks' | 'messages' | 'sendTeamMessage' | 'reportTeamTask' | 'delegateTeamWork'
  | 'proposeTeam' | 'dispatchTeam' | 'addTeam' | 'addTeamMember' | 'removeTeamMember' | 'spawnTeamSubagent'>
/** What the panel asks of the Engine for the team view: read the teams, speak in one, pause it, set its owner, and dissolve a group. */
export type EngineForTeamPanel = Pick<Engine, 'openTeams' | 'team' | 'tasks' | 'messages' | 'dissolveTeam' | 'superagents'
  | 'addSuperagent' | 'updateSuperagent' | 'sendTeamMessage' | 'addTeam' | 'setTeamOwner' | 'pauseTeam' | 'resumeTeam' | 'inbox'
  | 'ensureAllHands' | 'notifyTeamEvent'>

export type { TeamTask }
