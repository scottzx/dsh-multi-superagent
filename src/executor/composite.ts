/**
 * Routes a ticket to the A2A executor or the local DSH executor. The choice is frozen on the assignment, so a later
 * change of role binding does not move work that has already started.
 */
import type { AssessmentOutcome, Assignment, Executor } from '../core/index.ts'
import type { A2ADelegationSpec, AssignmentExecutor, Superagent, Ticket } from '../core/index.ts'

/** What both executors expose beyond the Engine's `Executor` port. */
export interface ManagedExecutor extends Executor {
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket
  prepareDelegated(ticket: Ticket, delegation: { text: string; name: string; outputs: string[]; a2a?: A2ADelegationSpec }): Ticket
  install(): void
  resume(): void
  shutdown(): Promise<void>
  dispose(): void
  activeCount(): number
}
/**
 * A2A only when the ticket's mandate is a team delegation, the caller asked for A2A or the delegator has an ACP role,
 * and an A2A executor is wired. Every other ticket stays on DSH.
 */
export function selectExecutor(ticket: Ticket, superagent: (id: string) => Pick<Superagent, 'acpRoleId'> | undefined, available: boolean): AssignmentExecutor {
  if (!available) return 'dsh'
  const basis = ticket.mandate.basis
  if (basis.via !== 'team') return 'dsh'
  if (basis.a2a) return 'a2a'
  if (basis.delegator && superagent(basis.delegator)?.acpRoleId) return 'a2a'
  return 'dsh'
}

/**
 * One executor in front of DSH and A2A. `start` freezes the choice. `deliver`, `stop` and `resume` follow that choice
 * and do not read the delegator's role again.
 */
export class CompositeExecutor implements ManagedExecutor {
  constructor(private readonly dsh: ManagedExecutor, private readonly a2a: ManagedExecutor | undefined, private readonly facts: {
    superagent(id: string): Pick<Superagent, 'acpRoleId'> | undefined
    /** Record the executor on a pending assignment, once. */
    pin(ticketId: string, assignmentId: string, executor: AssignmentExecutor): void
  }) {}
  private route(ticket: Ticket): AssignmentExecutor {
    return selectExecutor(ticket, id => this.facts.superagent(id), this.a2a !== undefined)
  }
  /** An assignment that already names its executor never moves. One that does not is local DSH, as before this router. */
  private frozen(assignment: Assignment): AssignmentExecutor {
    return assignment.executor ?? 'dsh'
  }
  private pick(executor: AssignmentExecutor): ManagedExecutor {
    return executor === 'a2a' && this.a2a ? this.a2a : this.dsh
  }
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return this.pick(this.route(ticket)).prepare(ticket, outcome)
  }
  prepareDelegated(ticket: Ticket, delegation: { text: string; name: string; outputs: string[]; a2a?: A2ADelegationSpec }): Ticket {
    return this.pick(this.route(ticket)).prepareDelegated(ticket, delegation)
  }
  start(ticket: Ticket, assignment: Assignment): void {
    const executor = assignment.executor ?? this.route(ticket)
    if (!assignment.executor) this.facts.pin(ticket.id, assignment.id, executor)
    this.pick(executor).start(ticket, assignment)
  }
  deliver(ticket: Ticket, assignment: Assignment): void { this.pick(this.frozen(assignment)).deliver(ticket, assignment) }
  stop(ticket: Ticket, assignment: Assignment, reason: string): void { this.pick(this.frozen(assignment)).stop(ticket, assignment, reason) }
  install(): void { this.dsh.install(); this.a2a?.install() }
  /** A2A reconciles its own running jobs first. DSH skips assignments whose executor is `a2a`. */
  resume(): void { this.a2a?.resume(); this.dsh.resume() }
  async shutdown(): Promise<void> { await this.a2a?.shutdown(); await this.dsh.shutdown() }
  dispose(): void { this.a2a?.dispose(); this.dsh.dispose() }
  activeCount(): number { return this.dsh.activeCount() + (this.a2a?.activeCount() ?? 0) }
}
