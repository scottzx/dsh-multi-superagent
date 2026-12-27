import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
/** Domain model of a proactive agent: the concepts and their invariants, independent of any source, policy, or executor. */
import type { ActorRef as GovernanceActorRef, DelegationMirror, LifecycleMode } from '@1agents/dreammate-network'
import { UserError } from './errors.ts'
/**
 * L0 actor (`kind` / `id` / `agent` / `session_id`). Not the Source-domain {@link ActorRef} below.
 * Import it under this alias so the two never share a name.
 */
export type { DelegationMirror, GovernanceActorRef, LifecycleMode }
import type { Reason } from './reasons.ts'

/** Actor identity in the source's own vocabulary; Policy decides which actors may originate work on that Source. */
export interface ActorRef { source: string; id: string }
/** Thread identity; the rule that derives `id` from a native event belongs to the source. */
export interface ThreadRef { source: string; id: string }
/** Write-only address on a thread; the address format belongs to the source. */
export interface ChannelRef { source: string; thread: string; address: Record<string, string> }

/** Stable key of a thread across the whole domain. */
export const threadKey = (ref: ThreadRef): string => `${ref.source}:${ref.id}`
/**
 * Normalizes valid timestamps to `Date#toISOString` form so stored timestamps compare lexicographically in memory and SQL;
 * values that do not parse as a timestamp are returned unchanged.
 */
export function isoTime(value: string): string {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : value
}

/** One immutable event produced by a source. `text` and `meta` are untrusted external data. */
export interface Trigger {
  id: string
  source: string
  /** Every thread the trigger belongs to; the first (`threads[0]`) is the primary thread that hosts its evaluation. */
  threads: ThreadRef[]
  actor: ActorRef
  /** Source-declared: the event was written by a person rather than a bot, CI, or this agent. */
  human: boolean
  /** Source-declared: the sender addressed the agent, by mentioning it or in a direct message to it. */
  addressed?: 'mention' | 'direct'
  at: string
  text: string
  channel?: ChannelRef
  url?: string
  /** Source-native details for adapters; the core never interprets them. */
  meta: Record<string, unknown>
}

/** Where a trigger went after intake; it grants nothing, but decides who decides a person's follow-up (see `followupOwners`). */
export interface TriggerDisposition {
  /** Rejected by the source scope filter before entering the domain, for the Source's reason. */
  filtered?: Reason
  evalId?: string
  decisionId?: string
  /**
   * The tickets it reached, by subscription fan-out or attached by the main Session; a ticket that ended or could not resume
   * without its worker taking it up no longer counts.
   */
  fanout: string[]
  /** The tickets of `fanout` it reached only on a Thread their Executor follows for context, which makes it none of theirs. */
  context?: string[]
  /** A person, or the main Session for a message no ticket decides, sent it to Eval again; a hand-back does not set it. */
  requeued?: true
  /** The tickets whose Executor handed it back as beyond the ticket, each once, with why; it goes to Eval once none decides it. */
  handbacks?: { ticketId: string; reason: string; at: string }[]
  /** The tickets whose Executor acknowledged it or answered it, taking it up as within the ticket. */
  acked?: string[]
  at: string
}
/** What deciding a follow-up's owners reads: the stored tickets, Threads and dispositions, as the Store and the core keep them. */
export interface FollowupRecords {
  tickets: { get(id: string): Ticket | undefined }
  threads: { get(key: string): Thread | undefined }
  triggers: { disposition(id: string): TriggerDisposition | undefined }
}
/**
 * The tickets whose worker decides a person's follow-up: those it reached on their own Threads that can still decide it
 * and did not hand it back. A ticket can while it is live, also once a person dropped its Subscription to the Thread, and
 * while it is ended, not by a person, with the Trigger waiting to resume it. None once a person sent it to Eval, or while
 * an Eval holds it, which an earlier version may have queued. While a ticket owns it, the message goes to no Eval, and the
 * main Session may only stop the work on it.
 */
export function followupOwners(trigger: Pick<Trigger, 'id' | 'human' | 'threads'>, records: FollowupRecords): string[] {
  if (!trigger.human) return []
  const disposition = records.triggers.disposition(trigger.id)
  if (!disposition || disposition.requeued) return []
  // The disposition alone rules most messages out, so a Thread or a ticket is read only for one that may have an owner.
  const returned = new Set(disposition.handbacks?.map(item => item.ticketId))
  const reached = disposition.fanout.filter(id => !returned.has(id) && !disposition.context?.includes(id))
  if (!reached.length || records.threads.get(threadKey(trigger.threads[0]!))?.evaluating?.triggerIds.includes(trigger.id)) return []
  return reached.filter(id => {
    const ticket = records.tickets.get(id)
    return !!ticket && (liveTicket(ticket) || (ticket.ended?.by !== 'human'
      && ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === trigger.id && ticket.undelivered.includes(input.id))))
  })
}
/**
 * Whether a Decision settled what a person's message asks for: a stop on it, taken or refused, decides only that ticket's
 * work, routing it to a ticket leaves it to that ticket's worker, and an unavailable one decided nothing.
 */
export const settled = (decision: Pick<Decision, 'kind' | 'reason'>): boolean => !['stop', 'unavailable'].includes(decision.kind)
  && !decision.reason.some(reason => ['stopNotExplicit', 'stopUnknown', 'routed'].includes(reason.code))

export type Strength = 'explicit' | 'inferred'
/** The cells of a receiving scope's row in the admission table, by whether the sender is listed and addresses the agent. */
export type AdmissionCell = 'listedUnaddressed' | 'unlistedAddressed' | 'unlistedUnaddressed'
/**
 * Whether proactive candidates are assessed and accepted (`auto`), still assessed so Decisions record what they would accept
 * (`would_accept`) without accepting (`observe`), or not admitted (`off`).
 */
export type AcceptMode = 'off' | 'observe' | 'auto'
/** Where a Mandate's Trigger was received: its Source, its receiving scope as the Source recorded it, and its admission row. */
interface Received { source?: string; scope?: Record<string, unknown>; row?: string }
/**
 * How the gate admitted the Trigger a Mandate came from, which `revalidate` re-checks (see `docs/002`):
 * - `addressed`: a sender on the Source's list addressed the agent;
 * - `followup`: a message on a Thread that has tickets;
 * - `admission`: the cell of the receiving scope's admission row; `observation` when it made an inferred candidate under
 *   an accept mode;
 * - `listed`: accepted before Mandates recorded their basis, from a sender who must still be on the list; `authority` is
 *   what an earlier version recorded instead.
 * `sender` names the allowed sender at acceptance time, and `rules` the rules an assessment matched.
 */
export type MandateBasis = Received & { sender?: string; rules?: string[] } & (
  | { via: 'addressed'; addressed: 'mention' | 'direct' }
  | { via: 'followup'; authority?: string }
  | { via: 'admission'; cell: AdmissionCell; addressed?: 'mention' | 'direct'; observation?: { mode: AcceptMode } }
  | { via: 'listed'; addressed?: 'mention' | 'direct'; observation?: { mode?: AcceptMode }; authority?: string }
  /** A message of a bot on its Source's bot list: an inferred candidate at most, never an explicit request or a stop. */
  | { via: 'bot'; addressed?: 'mention' | 'direct'; observation: { mode: AcceptMode } }
  /**
   * A mandate a team's lead grants to a specialist's delegation for a Ticket the specialist creates. Revalidated by
   * whether the team is open and the task belongs to it; it does not depend on the admission table, because the lead,
   * not a Source sender, granted it.
   */
  | TeamMandateBasis
)
/** A follow-up ticket proposal returned by a worker alongside an A2A report. */
export interface A2ATicketProposal {
  title: string
  summary?: string
  description?: string
  targetId?: string
  roleId?: string
  checks?: string[]
  outputs?: string[]
}

/**
 * A2A delegation parameters attached to a team mandate and its first Ticket Input.
 * `mode` is an implicit L0 {@link LifecycleMode}. Omit it so the gateway inherits the target or role's published
 * channel (an online formal target stays formal; a trial-channel target stays trial). A first ad-hoc dispatch
 * defaults to trial and must not hard-code formal. `peerJobId`, `replacesJobId` and `caseId` are optional caller
 * hints the A2A executor forwards when it opens a job; they are not a second status vocabulary.
 */
export interface A2ADelegationSpec {
  /** Implicit lifecycle tier. Omit it to inherit the target's published channel; a first ad-hoc dispatch defaults to trial. */
  mode?: LifecycleMode
  targetId?: string
  roleId?: string
  checks?: string[]
  /** Deliverable paths forwarded to `execution_submit`. */
  outputs?: string[]
  peerJobId?: string
  replacesJobId?: string
  caseId?: string
  /** Absolute working directory forwarded as `execution_submit.input.cwd`. A relative path is skipped. */
  cwd?: string
  /**
   * Stage 1 sandbox contract. Only `read-only` is accepted, and it travels as `execution_submit.input.sandboxMode`;
   * a worker that receives it may inspect and report, but not write.
   */
  sandboxMode?: 'read-only'
  /**
   * Stage 1 atomic task template id, forwarded as `execution_submit.input.atomicTaskId`. It names
   * `.1agents/tasks/<atomicTaskId>/task.json`, the compact task contract the worker reports against. It is never the
   * team's internal `task_id`, which attaches a Ticket to a team task.
   */
  atomicTaskId?: string
  /** Stage 1 skill pack(s) the worker should register for this delegation, as `execution_submit.input.skillPack`. */
  skillPack?: SkillPack
}

/** One skill pack name, or a bounded list of them. */
export type SkillPack = string | string[]

/** One compact check of an atomic task receipt: an id, whether it passed, and an optional short detail. */
export interface AtomicTaskCheck { id: string; ok: boolean; detail?: string }
/** One rubric dimension of an atomic task receipt. Every field is optional, so an unknown shape sanitizes to nothing. */
export interface AtomicTaskRubricDimension { id?: string; name?: string; score?: number; pass?: boolean; note?: string }
/** The rubric an atomic task is graded against: its enforcement, its threshold, and its dimensions. */
export interface AtomicTaskRubric { enforcement?: string; threshold?: number; dimensions?: AtomicTaskRubricDimension[] }
/**
 * The compact Stage 1 receipt a worker reports for one atomic task: its schema version (always `1`), the atomic task id,
 * the gate verdict, its checks, and its optional rubric. It is deliberately small: it never carries raw logs.
 */
export interface AtomicTaskReceipt {
  schemaVersion: 1
  atomicTaskId: string
  ok: boolean
  checks: AtomicTaskCheck[]
  rubric?: AtomicTaskRubric
}
/** One suggested follow-up atomic task, as a read-only suggestion a person or a lead may start. It is never auto-triggered. */
export interface SuggestedNextStep { taskId: string; when?: string; inputsHint?: string[] }
/** One link to a deliverable a worker produced: a local path, or an `http(s)` URL with an optional label and kind. */
export interface ExecutionArtifactLink { label?: string; path?: string; url?: string; kind?: string }
/** The three kinds of process request a remote A2A job may raise. `question` addresses a person and is human-only. */
export type ProcessRequestKind = 'permission' | 'question' | 'plan'
/** One option a process question offers. `description` is advisory text, never a second label. */
export interface ProcessQuestionOption { label: string; description?: string }
/** One structured question of a `question` process request, with its optional bounded option list. */
export interface ProcessQuestionItem {
  id: string
  question: string
  header?: string
  options?: ProcessQuestionOption[]
  multiSelect?: boolean
}
/**
 * A process request a remote job reported and no person has answered yet. It is stored beside the delegation mirror,
 * never inside it, so `assignment.delegation` stays a pure `snake_case` L0 projection. `sourceJobId` names the job that
 * actually asked (a child job under a multi-hop delegation), and `attemptId` binds the request to the attempt that raised it.
 */
export interface PendingProcessRequest {
  requestId: string
  kind: ProcessRequestKind
  sourceJobId?: string
  attemptId?: string
  prompt?: string
  summary?: string
  createdAt?: string
  questions?: ProcessQuestionItem[]
  options?: ProcessQuestionOption[]
}
/**
 * The compact Stage 1 outcome of one delegated execution, sanitized on the consumer side before it is stored or shown.
 * `suggestedNextSteps` is only ever non-empty when the execution completed and its atomic task receipt passed.
 *
 * An Assignment carries several attempts (a sealed job is continued under a new one), so an outcome is bound to the job and
 * attempt that reported it. A bound outcome is only ever projected while the delegation still names that job and attempt.
 */
export interface ExecutionOutcome {
  atomicTaskReceipt?: AtomicTaskReceipt
  suggestedNextSteps?: SuggestedNextStep[]
  artifactLinks?: ExecutionArtifactLink[]
  /** The `delegation.job_id` this outcome was reported for. Absent on a record stored before outcomes were bound. */
  jobId?: string
  /** The `delegation.attempt_id` this outcome was reported for, when the gateway named one. */
  attemptId?: string
}

/**
 * A mandate granted by a team's lead to a specialist's delegation, naming the team, its task and the lead.
 * A direct delegation (`direct: true`, with `task` of `direct:<delegator>`) has no team task. Revalidation holds while
 * the group is open, the delegator is still in it, and that superagent is not disabled. A task delegation holds while
 * the group is open and `task` still belongs to that group.
 */
export type TeamMandateBasis = Received & {
  via: 'team'
  team: string
  task: string
  lead: ActorRef
  /** Set when the specialist delegated with no team task. `task` is then `direct:<delegator>`. */
  direct?: true
  /** The team member who initiated the delegation, if different from or more specific than `lead`. */
  delegator?: string
  /** Optional implicit lifecycle tier, target/role hints, and acceptance checks for this delegation. */
  a2a?: A2ADelegationSpec
}

/** Immutable authorization produced by an accept decision; execution is bounded by it and it never changes. */
export interface Mandate {
  strength: Strength
  policyVersion: string
  /** How the gate admitted it, for re-validation and audit. */
  basis: MandateBasis
  actor: ActorRef
  scope: string
}

/** Active trigger evaluation on a thread; at most one exists per thread. */
export interface Evaluation {
  id: string
  threadKey: string
  triggerIds: string[]
  /** The admissible Trigger that gave the batch its strength, which a ticket the Eval starts takes as its origin. */
  primary?: string
  strength: Strength
  /** Actor and gate basis of the strongest admissible trigger; they seed the mandate on accept. */
  actor: ActorRef
  basis: MandateBasis
  policyVersion: string
  startedAt: string
  /** Timestamp when the candidate reached the assessor's Session; it cannot expire before, and its deadline counts from then. */
  delivered?: string
  /** Expiration timestamp, counted from delivery (or from start until delivered); a processing pause shifts it forward by the pause duration. */
  deadline: string
  /** Timestamp when processing pause began; resuming shifts `deadline` forward by the pause duration; cleared on resume. */
  pausedAt?: string
}

/** Thread aggregate: consistency boundary of eval, holder of subscriptions and decision history. */
export interface Thread {
  key: string
  ref: ThreadRef
  createdAt: string
  /** Time of the newest trigger on the thread. */
  lastAt?: string
  /** Tickets subscribed to this thread; live ones receive every trigger as context through fan-out. */
  subscriptions: string[]
  /**
   * The subscribed tickets whose Executor follows the thread for read-only context, such as an Issue or another pull request
   * it found: its messages reach them, but grant nothing, and a person's message there resumes none of them that ended.
   */
  context?: string[]
  /** Keys of threads that shared a trigger with this one; context only. */
  correlated: string[]
  /** Triggers waiting for the next eval (debounce buffer). */
  pending: string[]
  evaluating?: Evaluation
  /** How many Evals of its queued Triggers expired in a row, each of which queued them again; a Decision clears it. */
  expired?: number
  /**
   * Source-native attributes needed by channels or readers (for example a Feishu thread id). Its Source may also describe
   * the thread for people: `label`, a display name, and `facts`, a {@link ThreadFacts} map.
   */
  meta: Record<string, unknown>
}
/** Text in both interface languages, or the same text in both. */
export type Text = string | { zh: string; en: string }
/** One fact a Source states about its thread, such as an issue number or a CI result; `problem` marks one that needs a person. */
export interface ThreadFact { label?: Text; value: Text; problem?: true }
/** A thread's facts by id, ordered for display; each writer owns its fact ids. */
export type ThreadFacts = Record<string, ThreadFact>

export type DecisionKind = 'ignore' | 'accept' | 'reopen' | 'stop' | 'unavailable'
/** Outcome of one eval, recorded on the thread. */
export interface Decision {
  id: string
  evalId: string
  threadKey: string
  triggerIds: string[]
  policyVersion: string
  at: string
  kind: DecisionKind
  /** Why, by code: one reason, or one for each Trigger of the batch it concerns. */
  reason: Reason[]
  strength: Strength
  ticketId?: string
  mandate?: Mandate
  /** Assessor-supplied audit data (rule assessments, direction, evidence). */
  audit?: Record<string, unknown>
  /** A person dismissed the problem an unavailable Decision shows. */
  dismissed?: true
}

export type AssignmentState = 'pending' | 'running' | 'ended'
/** Which executor owns an Assignment. Once set, it stays: later routing does not follow configuration drift. */
export type AssignmentExecutor = 'dsh' | 'a2a'
/**
 * What an Assignment reports: work is in progress (`progress`), its worker waits for a Trigger (`waiting`), a result is
 * ready (`ready`), a person must act to unblock or recover it (`blocked` or `failed`), or nothing is left to do (`dropped`).
 */
export type ReportState = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
/** Binding between a ticket and one executor instance. */
export interface Assignment {
  id: string
  state: AssignmentState
  createdAt: string
  startedAt?: string
  endedAt?: string
  endedReason?: string
  /**
   * The executor that launched this Assignment. Absent on Assignments started before executors were named: those are the
   * historical local `dsh` Assignments, whose executor has since been retired (`views/records.ts` `ticketExecutor` reads the
   * absence the same way). Once set, deliver, stop and resume follow it.
   */
  executor?: AssignmentExecutor
  /**
   * Read-only L0 mirror of a remote A2A job. The Engine is the only writer; the executor reports facts into it.
   * Field names stay `snake_case`, as in `@1agents/dreammate-network`.
   */
  delegation?: DelegationMirror
  /**
   * The gateway reported `submissionStatus` of `unknown` or `submission_unknown`. This is not an L0 status: it stays off
   * `delegation.status` and only stops a later `execution_continue` from reusing the job.
   */
  a2aSubmissionUnknown?: true
  /**
   * The compact Stage 1 outcome its worker reported, sanitized before it reaches here. It stays off `delegation`, so the
   * read-only L0 mirror remains pure `snake_case` L0 fields.
   */
  outcome?: ExecutionOutcome
  /**
   * Process requests the remote job reported and no person has answered yet. It stays off `delegation` for the same reason
   * as `outcome`: the mirror is a pure L0 projection, and a request is a structured ask, not an L0 status.
   */
  pendingRequests?: PendingProcessRequest[]
  report?: { state: ReportState; summary: string; at: string; proposals?: A2ATicketProposal[] }
  /** When Inputs last reached the worker; one at or after `report.at` means the worker has been busy with Inputs since that report. */
  deliveredAt?: string
  /**
   * When a turn of its worker last ended with nothing left to run for it and nothing waiting for it: what its Session took
   * into a step before, the worker read.
   */
  idleAt?: string
}

export type TicketInput =
  /** A Trigger on one of its Threads, or attached to it; `human` when a person wrote it. */
  | { id: string; kind: 'trigger'; triggerId: string; at: string; note?: string; human?: true
    /** It reached the ticket only on a Thread its Executor follows for context. */
    context?: true
    /**
     * When the worker's Session took the message that carried it into a step, from which its model reads it; `null` while
     * it waits in the Session. One delivered before reads were recorded has none, and counts as read from `deliveredAt`.
     */
    readAt?: string | null
    /** The Assignment it was last delivered to. */
    deliveredTo?: string
    /** When an earlier version handed it to the worker. */
    deliveredAt?: string }
  /** The Policy changed in a way that bears on the ticket, as `effect` says; Inputs written before effects have none. */
  | { id: string; kind: 'policy-changed'; from: string; to: string; at: string; effect?: PolicyEffect }
  /** A Decision reopened the ticket; written before ended tickets resumed on their own. */
  | { id: string; kind: 'reopen'; decisionId: string; at: string }
  /** A human's message on one of its Threads resumed the ended ticket under its unchanged Mandate. */
  | { id: string; kind: 'resumed'; triggerId: string; at: string }
  | { id: string; kind: 'text'; text: string; at: string }
  /** A fact the main Session gave the ticket from other work: context, which asks for nothing and grants nothing. */
  | { id: string; kind: 'note'; text: string; at: string }

/**
 * How a Policy change bears on a ticket: the rules it was accepted under that changed, with their instruction now, or no
 * longer apply; `proactive: false` once inferred work is no longer accepted, as when the accept mode leaves `auto`; and
 * `requesterAllowed: false` once the sender it is for, `requester`, a person or a bot, may no longer start work there.
 */
export interface PolicyEffect {
  rules?: { id: string; name: string; change: 'changed' | 'disabled'; instruction?: string }[]
  proactive?: false
  requesterAllowed?: false
  requester?: ActorRef
}

export type TicketEndBy = 'executor' | 'human'
/** How a ticket ended: with its result, with its pull request merged or closed unmerged, with nothing to do, or stopped by a person. */
export type TicketOutcome = 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'
/** The verdict a Coach or gateway reviewer records on a delegated result. */
export type DeliveryReviewVerdict = 'accepted' | 'changes_requested' | 'stopped'
/**
 * One deliberate delivery review, written by the Coach when it approves, sends back or stops a delegated result.
 * Stored on its Ticket as an append-only record, so the review survives a ticket's end and a gateway mirror that
 * reports only the verdict. Tickets saved before reviews existed have none.
 */
export interface DeliveryReview {
  id: string
  verdict: DeliveryReviewVerdict
  at: string
  /** The superagent who decided, when a Coach wrote it. */
  reviewer?: string
  note?: string
  jobId?: string
  targetId?: string
}
/** A question for a person; `triggerId` is the human message that raised it, whose conversation it goes back to. */
export interface Attention { id: string; question: string; triggerId?: string }
/** Ticket aggregate: an authorized work item with its assignments, channels, thread bindings, and inputs. */
export interface Ticket {
  id: string
  title: string
  decisionId: string
  mandate: Mandate
  /** The Channels of the messages it was accepted from, which its replies go to. */
  channels: ChannelRef[]
  /** When, by whom, and how the ticket ended, with a person's or the host's reason beyond the outcome; an open ticket has none. */
  ended?: { at: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string }
  /** Open question for a person; cleared by the executor or when the ticket ends. */
  attention?: Attention
  assignments: Assignment[]
  inputs: TicketInput[]
  /** Inputs not yet handed to a running assignment. */
  undelivered: string[]
  /**
   * Threads a Source made the ticket follow, such as its pull requests': a `ready` report ends the ticket only once
   * `followsDone` holds; the close that makes it hold ends the ticket with that outcome unless its work has not finished (see
   * `Tickets.unfinished`), and then its next `ready` or `dropped` report ends it.
   */
  follows?: Follow[]
  /** People's questions the worker answered, whose answers the main Session may send. */
  answers?: string[]
  /** Coach delivery reviews on this Ticket, oldest first. Absent on Tickets saved before they were recorded. */
  reviews?: DeliveryReview[]
  createdAt: string
  updatedAt: string
  /** The Triggers it was accepted from: the one that started it, and the batch its Eval held. */
  origin: { triggerId: string; triggerIds: string[] }
  /** What its Executor chose: its short name, directory and assignment text. */
  execution?: Execution
  /** The latest failed delivery of an Input to its worker, until a delivery succeeds. */
  delivery?: { error: string; at: string }
}
/**
 * A Thread a ticket follows, by its key: `own` when the ticket opened it, such as its own pull request, and when and how it
 * closed. `followsDone` holds once no Thread of its own is open, or, when the ticket has no `own` Thread, once every followed
 * Thread closed; the ticket then ends unless its work has not finished (see `Tickets.unfinished`).
 */
export interface Follow { thread: string; own: boolean; closed?: { at: string; outcome: 'merged' | 'closed' } }
export interface Execution { name: string; directory: string; assignment: string }

/**
 * A superagent is a business member or the person in the team chat. Bob, the orchestrator, is not one of these: he hires
 * members and creates groups, and he is not a member of any group. A `human` member runs no Session: it is one fixed
 * person (`me`), represented by Runtime's inert person seat in durable rooms.
 */
export type SuperagentRole = 'specialist' | 'human'
/** The explicit capability layer of a business superagent. Historical entries default to `pm`. */
export type SuperagentLayer = 'pm' | 'specialist'
/** Access mode for local filesystem tools on a resident specialist. */
export type ToolAccessMode = 'none' | 'read' | 'read-write'
/** Role archetype of a resident superagent, used to seed default tool policies and UI badges. */
export type ResidentRoleKind =
  | 'pm'
  | 'architect'
  | 'product'
  | 'uiux'
  | 'developer'
  | 'deployer'
  | 'tester'
  | 'companion'
  | 'custom'
/** Structured capability boundary for a resident. PMs ignore local execution permissions and honor `packs` / `deniedTools`. */
export interface ResidentToolPolicy {
  filesystem: ToolAccessMode
  shell: boolean
  web: boolean
  dispatch: boolean
  /** Business capability pack IDs opted into by this resident (e.g. `['observability']`, `['project-management']`). */
  packs?: string[]
  specificTools?: string[]
  deniedTools?: string[]
  writeFenceToWorkspace?: boolean
}
/** Domain or runtime event kind that can wake a resident via a declarative trigger rule. */
export type ResidentTriggerEvent =
  | 'task.dispatch_requested'
  | 'task.completed'
  | 'task.failed'
  | 'approval.decided'
  | 'review.completed'
  | 'schedule.cron'
  | 'manual'
/** Action intent delivered when a resident trigger fires. */
export type ResidentTriggerAction = 'assist_dispatch' | 'distill_skill' | 'distill_rule' | 'custom'
/** Declarative trigger rule configured on a resident (typically a companion or governance specialist). */
export interface ResidentTriggerRule {
  id: string
  enabled: boolean
  event: ResidentTriggerEvent
  action: ResidentTriggerAction
  scope?: 'parent' | 'workspace' | 'all'
  cooldownMs?: number
  cron?: string
  prompt?: string
}
/** Default tool policy preset per resident role kind. */
export const ROLE_TOOL_PRESETS: Readonly<Record<ResidentRoleKind, ResidentToolPolicy>> = {
  pm: { filesystem: 'none', shell: false, web: false, dispatch: true, writeFenceToWorkspace: true },
  architect: { filesystem: 'read', shell: false, web: true, dispatch: false, writeFenceToWorkspace: true },
  product: { filesystem: 'read', shell: false, web: true, dispatch: false, writeFenceToWorkspace: true },
  uiux: { filesystem: 'read-write', shell: false, web: true, dispatch: false, writeFenceToWorkspace: true },
  developer: { filesystem: 'read-write', shell: true, web: true, dispatch: false, writeFenceToWorkspace: true },
  deployer: { filesystem: 'read', shell: true, web: true, dispatch: false, writeFenceToWorkspace: true },
  tester: { filesystem: 'read-write', shell: true, web: false, dispatch: false, writeFenceToWorkspace: true },
  companion: {
    filesystem: 'read',
    shell: false,
    web: true,
    dispatch: false,
    packs: ['observability'],
    specificTools: ['skill'],
    writeFenceToWorkspace: true,
  },
  custom: { filesystem: 'none', shell: false, web: false, dispatch: false, writeFenceToWorkspace: true },
}
/** The explicit role classification stamped on a Session capabilities declaration (`session_capability_declare`). */
export type SessionCapabilityRoleKind = 'alice' | 'bob' | 'pm' | 'specialist'
/**
 * The Session capabilities declared by a superagent; once stored, this value is frozen. `roleKind`/`roleId` are an
 * optional one-time additive backfill: a legacy declaration without them may be completed once, then frozen too.
 */
export interface SessionCapabilities {
  pm: boolean
  resident: boolean
  homeCwd: string
  /** Optional role identity: alice/pm imply `pm: true`; bob/specialist imply `pm: false`. */
  roleKind?: SessionCapabilityRoleKind
  /** Optional stable role id (`superagent.id`, or Bob's `masterId`), 1..128 trimmed characters. */
  roleId?: string
}
/** The id of Alice, the business superagent every deployment starts with. Her name can change; she cannot be removed. */
export const ALICE_ID = 'alice'
/**
 * Validate the roster id before it is used in a Session name or filesystem path. IDs are one path segment: trimming is
 * normalization, while dot segments, either separator and NUL are refused so no role can escape its role directory.
 */
export const checkedSuperagentId = (value: string): string => {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!id || id === '.' || id === '..' || id.includes('/') || id.includes('\\') || id.includes('\0')) {
    throw new UserError('invalidSuperagentId')
  }
  return id
}
/** Pattern for the reserved 1ACP cross-device host target (`host:<remote>`). */
export const SUPERAGENT_HOST_PATTERN = /^host:[A-Za-z0-9_.-]+$/
/** Reserved internal presets that a business superagent may never select as its `agentPreset`. */
export const RESERVED_SUPERAGENT_PRESETS = [
  'dsh-superagent-router',
  'dsh-superagent-person',
  'dsh-superagent-worker',
] as const
/** Whether `preset` names an external 1ACP agent preset (which manages its own model routing outside DSH). */
export const isExternalAcpPreset = (preset: string | undefined): boolean =>
  typeof preset === 'string' && preset.trim().startsWith('oneagents-acp-')
/** One historical Session shift previously occupied by a superagent before rotation. */
export interface SuperagentSessionRecord {
  sessionId: string
  agentPreset?: string
  startedAt: string
  rotatedAt?: string
  reason?: string
  clientRequestId?: string
  archived?: boolean
}
/**
 * Whether a workspace resident is in the live tree or kept only as history. Absent on a roster entry means active, so
 * residents stored before this field existed stay in the tree.
 */
export type ResidentStatus = 'active' | 'archived'
export interface Superagent {
  id: string
  name: string
  role: SuperagentRole
  /** Explicit capability layer. Absent on historical entries, which are PMs. */
  layer?: SuperagentLayer
  /** Explicit capability level. Absent on historical entries defaults to 1; Alice is the level-0 business root. */
  level?: number
  /** Whether this roster entry is an active resident superagent. Absent defaults to `true`; `false` means demoted. */
  resident?: boolean
  /** Marks the L0 business root (Alice), replacing hardcoded `id === ALICE_ID` checks after native sessionId migration. */
  isRoot?: boolean
  /** Historical slug id carried over by schema v15 migration for role-directory, memory, and bookmark compatibility. */
  legacyId?: string
  /** Optional resident role archetype (`pm`, `developer`, `companion`, etc.). */
  roleKind?: ResidentRoleKind
  /** Structured tool and capability-pack boundary for this resident (PMs ignore local fs/shell/web permissions). */
  toolPolicy?: ResidentToolPolicy
  /** Explicit parent resident session id in the organization tree. */
  parentSessionId?: string
  /** Whether this business member automatically joins the standing all-hands group (`companion` defaults to `false`). */
  joinAllHands?: boolean
  /** Declarative event trigger rules that wake this resident asynchronously via queue delivery. */
  triggers?: ResidentTriggerRule[]
  /** Explicit Session capabilities. Absent means the compatibility defaults in `superagentSessionCapabilities`. */
  sessionCapabilities?: SessionCapabilities
  /**
   * The level-0 business root. Her name can change. She cannot be disabled or removed, has no project binding, and keeps
   * `layer: 'pm'` so she can dispatch business through Layer B.
   */
  builtin?: boolean
  /** Capabilities are prompt text an owner uses to divide work; the core does not interpret them. */
  capabilities?: string[]
  /**
   * Who this superagent is, in its own words: role, method and what it delivers. Injected into its Session's system
   * prompt; the core does not interpret it. Absent means the shared superagent prompt is all it has.
   */
  persona?: string
  /** Skill names bound to this superagent, registered on its Session in addition to the deployment's skills. */
  skills?: string[]
  /** A person paused this superagent: it keeps its identity, but starts no turn and receives no message. Alice cannot be paused. */
  disabled?: { at: string; by: string }
  /**
   * The project root this superagent is responsible for, when the lead bound one. It is not itself the Session's working
   * directory: `sessionWorkingDirectory` derives `<project-root>/.1agents/roles/<id>` so DSH does not inject the project's
   * top-level `AGENTS.md` into every request. The bound root is also used as the working directory of a remote worker this
   * superagent delegates to. Historical relative values are not treated as project roots by the pure helpers.
   */
  directory?: string
  /** Local DSH `WorkspaceRegistry` workspace id bound to this superagent, when resolved locally. */
  workspaceId?: string
  /**
   * Reserved extension slot for 1ACP `host:<remote>` cross-device targeting. Absent means local host;
   * cross-device workspace binding is not yet enabled (tracked in `docs/open-issues/cross-device-workspace-host.md`).
   */
  host?: string
  /**
   * The GitHub repository this superagent watches, `owner/name`. Optional: a specialist with none is not part of GitHub
   * monitoring. The deployment's own repository, when set, is watched as well.
   */
  repository?: string
  /** This superagent's own Feishu bot CLI. Optional: a specialist without one uses the deployment bot, if there is one. */
  feishuCli?: string
  /** Present when this superagent was dynamically spawned by a group owner, preventing nested spawning. */
  spawnedBy?: { superagentId: string; teamId: string }
  /**
   * ACP role bound to this superagent. A team delegation with no explicit A2A spec still runs remotely when the
   * delegator has one. The core stores it and does not interpret the role.
   */
  acpRoleId?: string
  /** Companion role bound to this superagent, stored for the panel and later routing. The core does not interpret it. */
  companionRoleId?: string
  /**
   * The DSH Session this superagent addresses, when it is not the default one. A superagent promoted from an ordinary
   * Session keeps that Session's id, so its whole history, tasks and Outcomes stay in the conversation it opens. Absent
   * means `superagent-<id>`, which is what every superagent registered before this field existed uses.
   */
  sessionId?: string
  /** Preferred DSH/ACP agent preset for this resident's current Session; absent falls back to `dsh-superagent-superagent`. */
  agentPreset?: string
  /** Chronological history of previous Session shifts rotated out of this superagent. */
  sessionHistory?: SuperagentSessionRecord[]
  /** Source ordinary Session id this superagent was promoted from via deterministic memory inheritance. */
  promotedFromSessionId?: string
  /** Short roster summary. The workspace tree copies it and does not interpret it. */
  summary?: string
  /** What this resident is doing now. The workspace tree copies it and does not interpret it. */
  currentFocus?: string
  /** When this resident's workspace state last changed, as supplied by the caller. */
  updatedAt?: string
  /** Workspace residency. Absent means active. Archived residents are not logical parents. */
  status?: ResidentStatus
  /** Optional static avatar id (`'01'`..`'20'`) from the built-in 20-avatar pack. */
  avatarId?: string
  createdAt: string
}
/** Whether this roster entry is the L0 business root (Alice). */
export const isRootSuperagent = (
  member: Pick<Superagent, 'id' | 'role' | 'isRoot' | 'level' | 'legacyId'>,
): boolean => member.role !== 'human'
  && (member.isRoot === true || member.level === 0 || member.id === ALICE_ID || member.legacyId === ALICE_ID)
/** Whether this roster entry is a resident superagent (human seats are never residents; absent `resident` defaults to true). */
export const superagentResident = (member: Pick<Superagent, 'role' | 'resident'>): boolean =>
  member.role !== 'human' && member.resident !== false
/**
 * The Session a superagent addresses: its own `sessionId` when set (newly created and promoted superagents use a logical
 * `sa-<uuid>` id paired with an explicit native `session-<uuid>`); otherwise `id` directly when it is already a legacy
 * `session-…` or `superagent-…` identifier, and `superagent-<id>` as the historical fallback.
 */
export const sessionIdOfSuperagent = (superagent: Pick<Superagent, 'id' | 'sessionId'>): string => {
  const explicit = superagent.sessionId?.trim()
  if (explicit) return explicit
  if (superagent.id.startsWith('session-') || superagent.id.startsWith('superagent-')) return superagent.id
  return `superagent-${superagent.id}`
}
/** Whether a superagent may take a turn or a message: it has not been disabled. */
export const superagentActive = (superagent: Pick<Superagent, 'disabled'>): boolean => !superagent.disabled
/** The explicit capability layer, with historical roster entries read as PMs. */
export const superagentLayerOf = (superagent: Pick<Superagent, 'layer'>): SuperagentLayer => superagent.layer ?? 'pm'
/**
 * The directory a superagent's own Session runs in: `<stateDir>/.agents/role/<id>`, always. It is deliberately not the
 * project directory the superagent is responsible for: DSH injects the `AGENTS.md` of the working directory into every
 * request, so a specialist bound to a checkout would read that checkout's rules instead of its own brief.
 */
export const superagentRoleDirectory = (superagent: Superagent | undefined, stateDir: string): string =>
  superagent === undefined ? stateDir : join(stateDir, '.agents', 'role', checkedSuperagentId(superagent.id))
/**
 * The Session working directory shared by PMs and specialists: a project-bound role keeps its files under the project at
 * `.1agents/roles/<id>`; a role with no project uses the state directory as its default root. When `legacyId` is set and
 * `<project-root>/.1agents/roles/<legacyId>` already exists on disk, that directory is reused so migrated roles keep their
 * `AGENTS.md`, skills and durable memory without moving files.
 */
export const sessionWorkingDirectory = (
  superagent: Superagent,
  stateDir: string,
  existsFn: (path: string) => boolean = existsSync,
): string => {
  const id = checkedSuperagentId(superagent.id)
  const stampedRoot = superagent.sessionCapabilities?.homeCwd
  const projectRoot = stampedRoot && isAbsolute(stampedRoot) ? stampedRoot
    : superagent.directory && isAbsolute(superagent.directory) ? superagent.directory : stateDir
  const legacyId = superagent.legacyId?.trim()
  if (legacyId) {
    const legacyDir = join(projectRoot, '.1agents', 'roles', checkedSuperagentId(legacyId))
    if (existsFn(legacyDir)) return legacyDir
  }
  return join(projectRoot, '.1agents', 'roles', id)
}
/**
 * Explicit Session capabilities, or the compatibility declaration for an entry stored before the fields existed. The
 * state directory is the default project root, so its homeCwd is the root itself rather than a legacy role directory. This
 * helper is pure: it never writes the derived value back to the roster.
 */
export const sessionCapabilityRoleKindOf = (superagent: Pick<Superagent, 'id' | 'role' | 'isRoot' | 'level' | 'legacyId' | 'layer'>): SessionCapabilityRoleKind =>
  isRootSuperagent(superagent) ? 'alice' : superagentLayerOf(superagent) === 'pm' ? 'pm' : 'specialist'
export const superagentSessionCapabilities = (superagent: Superagent, stateDir: string): SessionCapabilities => {
  const derived: SessionCapabilities = superagent.sessionCapabilities ?? {
    pm: superagentLayerOf(superagent) === 'pm', resident: true,
    homeCwd: superagent.directory && isAbsolute(superagent.directory) ? superagent.directory : stateDir,
  }
  // A legacy declaration may lack the role identity; supply the canonical one without saving it back (the startup or
  // update boundary performs the one-time explicit backfill).
  return {
    ...derived,
    ...derived.roleKind === undefined ? { roleKind: sessionCapabilityRoleKindOf(superagent) } : {},
    ...derived.roleId === undefined ? { roleId: superagent.id } : {},
  }
}
/**
 * The directories a superagent's own files lived in before the role directory existed, in the order they are tried: the
 * default one under `superagents/`, then the `specialists/` one Alice used. They hold the briefs of older deployments.
 */
export const legacySuperagentDirectories = (id: string, stateDir: string): string[] =>
  [join(stateDir, 'superagents', id), join(stateDir, 'specialists', id)]
/** A team is a conversation between superagents: a group of several, or a direct conversation between two. */
export type TeamKind = 'group' | 'direct'
/** Delivery preference for external Channel 2 events: native direct session first (`auto`), direct session only (`direct`), or group (`group`). */
export type TeamDeliveryMode = 'auto' | 'direct' | 'group'
/** The most bot members a group may have, its owner included; the person is added on top of them. */
export const TEAM_BOT_LIMIT = 6
/**
 * The id of the deployment's standing all-hands group: every business superagent belongs to it, and Bob does not.
 * Its name is the panel's own wording, not this one.
 */
export const ALL_HANDS_ID = 'all-hands'
export interface Team {
  id: string
  name: string
  kind: TeamKind
  memberIds: string[]
  /** The member who owns this group: speaks in it, adds and removes members, and proposes its tasks. A direct team has none. Bob is never it. */
  leadId?: string
  createdAt: string
  closed?: { at: string; by: string; summary: string }
  /** When true, humans are not auto-added as members and view this specialist group in read-only observer mode. */
  observerOnly?: true
  /** Durable 1ACP room backing this conversation. Absent on legacy teams until their room is provisioned. */
  roomId?: string
}
/** The state of a legacy team task retained for read-only historical queries and mandate revalidation. */
export type TeamTaskState = 'proposed' | 'waiting' | 'working' | 'done' | 'failed'
export interface TeamTask {
  id: string
  teamId: string
  assigneeId: string
  text: string
  state: TeamTaskState
  /** The members whose tasks this one waits on; it orders work and never routes. */
  after: string[]
  /** The deliverable paths a task declares, checked before it is treated as done. */
  outputs: string[]
  /** The assignee's report on a done or failed task. */
  report?: string
  reason?: string
  createdAt: string
  updatedAt?: string
}
/** Whether a team is open: it has not been closed. */
export const openTeam = (team: Pick<Team, 'closed'>): boolean => !team.closed

/** Whether a ticket is open: it has not ended. */
export const liveTicket = (ticket: Pick<Ticket, 'ended'>): boolean => !ticket.ended
/** How a ticket ended. */
export const ticketOutcome = (ticket: Pick<Ticket, 'ended'>): TicketOutcome | undefined => ticket.ended?.outcome
export const runningAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.find(assignment => assignment.state === 'running')
/**
 * Whether a Trigger reached a ticket: it started the ticket, came to it as an Input, or is on a Thread the ticket subscribes
 * to; with `context` false, not a Thread the ticket follows only for context, where its worker may read but not write.
 */
export function reached(ticket: Ticket, trigger: Trigger, thread: (key: string) => Thread | undefined, context = true): boolean {
  if (ticket.origin.triggerId === trigger.id) return true
  const input = ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === trigger.id)
  return trigger.threads.some(ref => {
    const current = thread(threadKey(ref))
    return current?.subscriptions.includes(ticket.id) === true && (context || !current.context?.includes(ticket.id))
  }) || (input && (context || !trigger.threads.every(ref => thread(threadKey(ref))?.context?.includes(ticket.id))))
}
export const latestAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.at(-1)
/**
 * Whether a compact Stage 1 outcome belongs to the delegation that would show it. No outcome never matches. Every id the
 * outcome names must equal the delegation's, so a receipt, a gate badge or a suggested next step from a previous attempt can
 * never be presented as the current attempt's. An outcome that names no id was stored before outcomes were bound, and stays
 * projectable.
 */
export function outcomeMatchesDelegation(outcome: ExecutionOutcome | undefined,
  delegation: { job_id?: string | null; attempt_id?: string | null } | undefined): boolean {
  if (!outcome) return false
  if (outcome.jobId !== undefined && delegation?.job_id !== outcome.jobId) return false
  if (outcome.attemptId !== undefined && delegation?.attempt_id !== outcome.attemptId) return false
  return true
}
/** The latest report any of a ticket's Assignments made, which is what the ticket last said. */
export const latestReport = (ticket: Pick<Ticket, 'assignments'>): Assignment['report'] => ticket.assignments.findLast(assignment => assignment.report)?.report
/**
 * Until when a ticket's worker had a turn to read what reached it: its latest report, but a progress report when `progress`
 * is false, or the end of its latest turn, whichever is later.
 */
export function readUntil(ticket: Pick<Ticket, 'assignments'>, progress = true): string {
  const report = ticket.assignments.findLast(assignment => assignment.report && (progress || assignment.report.state !== 'progress'))?.report
  return [report?.at ?? '', ...ticket.assignments.map(assignment => assignment.idleAt ?? '')].reduce((a, b) => a > b ? a : b)
}
/**
 * Whether a ticket waits for a person: its latest Assignment reported blocked or failed, and no person's message reached it
 * since. A later report that is neither, a person's message, or a retry, which starts a new Assignment, lifts it.
 */
export function waitsForPerson(ticket: Ticket): boolean {
  const report = latestAssignment(ticket)?.report
  if (report?.state !== 'blocked' && report?.state !== 'failed') return false
  return !ticket.inputs.some(input => input.kind === 'trigger' && input.human && !input.context && input.at > report.at)
}
