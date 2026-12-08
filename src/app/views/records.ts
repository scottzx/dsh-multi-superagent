/** Shared view projections for triggers, tickets, threads, decisions, and channel links. */
import { z } from 'zod'
import { canRetry, followupOwners, latestAssignment, latestReport, liveTicket, outcomeMatchesDelegation, settled, threadKey, ticketStage,
  type ActorRef, type Assignment, type AtomicTaskReceipt, type ChannelRef, type Decision, type DecisionKind, type ExecutionArtifactLink,
  type PendingProcessRequest, type SuggestedNextStep, type Thread, type ThreadFacts, type Ticket, type TicketStage, type Trigger } from '../../core/index.ts'
import { allowedSender, listedBot } from '../../policy.ts'
import type { ChannelLink, Localized } from '../../sources/kind.ts'
import type { SourceRegistry } from '../../sources/registry.ts'
import { workerSessionId } from '../../executor/messages.ts'
import type { Store } from '../store.ts'
import { attribute, markdown, plain, preview, readable } from './text.ts'

export type LinkTarget = (channel: ChannelRef) => ChannelLink
/**
 * Optional host setting for A2A rows. When present, ticket views render a Workbench link from a delegated job id.
 * No network call is made here; this is a pure URL string projection.
 */
export interface ViewHost { store: Store; sources: SourceRegistry; links: LinkTarget; a2aWorkbenchUrl?: string }
export const page = <T>(items: T[], offset: number, limit: number) => ({ items: items.slice(offset, offset + limit), total: items.length, next_offset: offset + limit < items.length ? offset + limit : null })
const DAY = 86_400_000
export const dayAgo = () => new Date(Date.now() - DAY).toISOString()
export const newestFirst = (a: Ticket, b: Ticket) => b.updatedAt.localeCompare(a.updatedAt)

/** Sender projection for the UI; automated notices have an empty `id` and no `name`. */
export interface ActorView { source: string; id: string; name?: Localized }
/** The tickets whose worker decides a person's follow-up (see `followupOwners`). */
export type Owners = (trigger: Trigger) => string[]
/**
 * The owners of follow-ups as one request reads them: the rows of a page share their tickets and Threads, so each is read
 * once however many rows it decides.
 */
export function ownersOf(store: Pick<Store, 'tickets' | 'threads' | 'triggers'>): Owners {
  const once = <T>(read: (id: string) => T) => {
    const seen = new Map<string, T>()
    return (id: string) => { if (!seen.has(id)) seen.set(id, read(id)); return seen.get(id) as T }
  }
  const records = { tickets: { get: once(id => store.tickets.get(id)) }, threads: { get: once(key => store.threads.get(key)) },
    triggers: store.triggers }
  return trigger => followupOwners(trigger, records)
}
/** One request's reads, each read once: the Threads each Ticket subscribes to, the rules by id, and the senders' names. */
export interface Snapshot extends ViewHost {
  threadsOf(ticketId: string): Thread[]
  /** Current rule name, falling back to `id` once a rule has been removed. */
  rule(id: string): { id: string; name: string }
  /** Resolves sender display name from policy allowlists/bot lists, falling back to the Source kind's unnamed label or raw id. */
  actor(actor: ActorRef, human?: boolean): ActorView
  /** The owners of follow-ups (see `ownersOf`). */
  owners: Owners
}
export function snapshot(host: ViewHost): Snapshot {
  const { store, sources } = host
  let subscribed: Map<string, Thread[]> | undefined
  const threadsOf = (ticketId: string) => {
    if (!subscribed) {
      subscribed = new Map()
      for (const thread of store.read.subscribedThreads()) for (const id of thread.subscriptions) subscribed.set(id,
        [...subscribed.get(id) ?? [], thread])
    }
    return subscribed.get(ticketId) ?? []
  }
  const settings = store.settings()
  const rules = new Map(settings.policy.rules.map(rule => [rule.id, rule.name]))
  const named = (name: string) => ({ zh: name, en: name })
  const actor = ({ source, id }: ActorRef, human?: boolean): ActorView => {
    if (!id) return { source, id }
    const entry = allowedSender(settings, { source, id }) ?? listedBot(settings, { source, id })
    if (entry) return { source, id, name: named(entry.name || entry.id) }
    const unnamed = sources.kind(source)?.policy?.unnamed
    return { source, id, name: unnamed ? human === false ? unnamed.bot : unnamed.person : named(id) }
  }
  return { ...host, threadsOf, rule: id => ({ id, name: rules.get(id) ?? id }), actor, owners: ownersOf(store) }
}

/**
 * The Triggers of a Thread's queue that wait for an Eval: a person's follow-up a ticket still decides, which an older
 * version queued, leaves the queue with the next Eval without one.
 */
export const awaitingEval = ({ store, owners }: { store: Pick<Store, 'triggers'>; owners: Owners }, thread: Thread): string[] =>
  thread.pending.filter(id => {
    const trigger = store.triggers.get(id)
    return !trigger || !owners(trigger).length
  })
/**
 * A trigger with where it went: queued for Eval, the Decision that consumed it, the Tickets it fanned out to, `delivered`
 * when it is a person's follow-up that a ticket's worker decides without an Eval, and the Tickets that handed it back for
 * a new Eval, with why; `requeue` when a person may send it to Eval, which is where no Eval reached a judgement: its Source
 * filtered it, its Eval was unavailable, a ticket's worker still decides it, or it reached a ticket and nothing decided it,
 * such as a message a worker neither acknowledged, answered nor handed back, or one only a stop was decided on.
 */
export function triggerView(view: Snapshot, trigger: Trigger, threadDecisions?: Decision[]) {
  const { store } = view
  const disposition = store.triggers.disposition(trigger.id)
  const home = store.threads.get(threadKey(trigger.threads[0]!))
  const decision = disposition?.decisionId ? store.decisions.get(disposition.decisionId)
    : (threadDecisions ?? (home ? store.decisions.byThread(home.key) : [])).filter(item => item.triggerIds.includes(trigger.id)).at(-1)
  const delivered = view.owners(trigger).length > 0
  const queued = !!home?.pending.includes(trigger.id) && !delivered
  const evaluating = !!home?.evaluating?.triggerIds.includes(trigger.id)
  const decided = !!disposition?.acked?.length || (!!decision && settled(decision))
  const unjudged = !!disposition?.filtered || decision?.kind === 'unavailable' || delivered || (!!disposition?.fanout.length && !decided)
    || (!!decision && !decided)
  const requeue = trigger.human && !queued && !evaluating && unjudged
  return { id: trigger.id, source: trigger.source, actor: view.actor(trigger.actor, trigger.human), human: trigger.human, at: trigger.at,
    text: plain(readable(trigger.text), true),
    preview: preview(trigger.text), url: trigger.url, threads: trigger.threads.map(threadKey), actions: { requeue },
    disposition: { queued, evaluating, delivered, filtered: disposition?.filtered, fanout: disposition?.fanout ?? [],
      handbacks: (disposition?.handbacks ?? []).map(item => ({ ...item,
        title: store.tickets.get(item.ticketId)?.title ?? item.ticketId })),
      decision: decision ? { id: decision.id, outcome: outcomeOf(decision), reason: decision.reason, ticketId: decision.ticketId }
        : undefined } }
}
export type TriggerView = ReturnType<typeof triggerView>
/**
 * A scannable one-line brief of a Ticket's raw title, which is often the person's whole prompt. Markdown decoration
 * (headings, quotes, lists, checkboxes and fenced blocks) and leading request words (任务 / Task / 请 / Help / Request, …)
 * are stripped, and the first meaningful heading or line wins. The brief is cut at a sentence boundary near 100 code
 * points (hard cap 120) and marked with `…` when shorter than the cleaned text. Pure string work: no IO, no locale
 * dependency beyond the ASCII keywords.
 */
export function ticketBrief(title: string): string {
  if (typeof title !== 'string') return ''
  const lines = title.replace(/```[\s\S]*?```/g, ' ').split(/\r?\n/).map(line => {
    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line)
    const text = (heading ? heading[1]! : line)
      .replace(/^\s*>\s?/, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/^\s*\[[ xX]\]\s+/, '')
      .replace(/(\*\*|__|`)/g, '')
      .trim()
    return { text, heading: !!heading }
  })
  const meaningful = (line: { text: string }) => !!line.text && !/^[-*_=]{3,}$/.test(line.text)
  const chosen = (lines.find(line => line.heading && meaningful(line)) ?? lines.find(meaningful))?.text
  if (!chosen) return ''
  const brief = chosen.replace(/^(?:(?:任务|请求|求助|请帮我|请)\s*[:：,，、]?\s*|(?:task|help|request|please)\b\s*[:：,，、.\-—]?\s*)+/i, '')
    .replace(/\s+/g, ' ').trim()
  const chars = Array.from(brief), TARGET = 100, CAP = 120
  if (chars.length <= TARGET) return brief
  let boundary = -1
  const from = TARGET - 20, to = Math.min(CAP - 1, chars.length - 1)
  for (let index = to; index >= from; index--) {
    const char = chars[index]!, next = chars[index + 1] ?? ''
    if ('。！？；;'.includes(char) || ('.!?'.includes(char) && (!next || /\s/.test(next)))) { boundary = index + 1; break }
  }
  if (boundary === chars.length) return brief
  return `${chars.slice(0, boundary > 0 ? boundary : TARGET - 1).join('').trimEnd()}…`
}

/** Compact A2A delegation facts on ticket rows; mirror names stay snake_case in storage and map to camelCase here. */
export interface TicketDelegationView {
  targetId?: string
  jobId?: string
  status?: string
  pendingApprovalId?: string
  workbenchUrl?: string
  sessionId?: string
  executor?: 'dsh' | 'a2a'
  caseId?: string
  peerJobId?: string
  replacesJobId?: string
  roleId?: string
  cwd?: string
  /** Stage 1 read-only sandbox from the mandate's A2A spec. */
  sandboxMode?: 'read-only'
  /** Stage 1 atomic task template id from the mandate's A2A spec. */
  atomicTaskId?: string
  /** Stage 1 skill pack(s) from the mandate's A2A spec. */
  skillPack?: string | string[]
  /** The compact atomic task receipt the Assignment stored, when its worker reported one. */
  atomicTaskReceipt?: AtomicTaskReceipt
  /** Read-only suggested follow-ups: only present for a completed execution whose atomic task passed. */
  suggestedNextSteps?: SuggestedNextStep[]
  /** Links to the deliverables the worker reported. */
  artifactLinks?: ExecutionArtifactLink[]
  /** Open process requests the remote job raised and no person has answered yet; only projected while the Ticket is live. */
  pendingRequests?: PendingProcessRequest[]
}
/** The mandate's A2A delegation spec, only for a team delegation; other bases carry none. */
const teamA2A = (ticket: Ticket) =>
  ticket.mandate.basis.via === 'team' ? ticket.mandate.basis.a2a : undefined
/** The latest review verdict, preferring coach-written Ticket reviews over an A2A mirror's review status. */
export function ticketReviewVerdict(ticket: Ticket): 'accepted' | 'changes_requested' | 'stopped' | undefined {
  const latest = ticket.reviews?.at(-1)
  if (latest) return latest.verdict
  // A gateway may report a terminal `stopped` the typed mirror does not model, so read the raw status as unknown.
  const status: unknown = latestA2AAssignment(ticket)?.delegation?.review_status
  return status === 'accepted' || status === 'changes_requested' || status === 'stopped' ? status : undefined
}
/** The ticket's latest A2A assignment: named as such, or carrying a delegation mirror from an older record. */
export const latestA2AAssignment = (ticket: Ticket): Assignment | undefined =>
  ticket.assignments.findLast(item => item.executor === 'a2a' || !!item.delegation)
/**
 * The executor of a Ticket's latest Assignment: A2A when that Assignment named A2A or carries a delegation mirror,
 * otherwise the local DSH executor. One rule for the executor filter, roster rows and the delegation projection, so the
 * `executor=dsh/a2a` filter and a row's A2A badge never disagree.
 */
export function ticketExecutor(ticket: Ticket): 'dsh' | 'a2a' {
  const assignment = latestAssignment(ticket)
  return assignment?.executor === 'a2a' || !!assignment?.delegation ? 'a2a' : 'dsh'
}
/**
 * Workbench URL shape: `<origin><pathname>/workbench?job=<encoded job id>`, with the base's trailing slashes trimmed and its
 * query or fragment dropped. The client rebuilds the same link from `url.origin` + `url.pathname`
 * (`src/client/pending-request-card.tsx`), so a base carrying a query string never yields a malformed server link.
 */
export function a2aWorkbenchLink(base: string | undefined, jobId: string | undefined): string | undefined {
  if (!base || !jobId) return undefined
  let url: URL
  try { url = new URL(base) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}/workbench?job=${encodeURIComponent(jobId)}`
}
/** Display facts of the ticket's latest A2A assignment, if any; never fetches or mutates the mirror. */
export function ticketDelegation(ticket: Ticket, host?: Pick<ViewHost, 'a2aWorkbenchUrl'>): TicketDelegationView | undefined {
  // Only the A2A executor `ticketExecutor` reports owns a delegation mirror; a local ticket has nothing to project,
  // which keeps the executor filter and a row's A2A badge consistent.
  const executor = ticketExecutor(ticket)
  if (executor !== 'a2a') return undefined
  const assignment = latestA2AAssignment(ticket)
  if (!assignment) return undefined
  const { delegation } = assignment
  const jobId = typeof delegation?.job_id === 'string' && delegation.job_id ? delegation.job_id : undefined
  const sessionId = typeof delegation?.session_id === 'string' && delegation.session_id ? delegation.session_id : undefined
  const workbenchUrl = a2aWorkbenchLink(host?.a2aWorkbenchUrl, jobId)
  const a2a = teamA2A(ticket)
  // A stored outcome is bound to the job and attempt that reported it: a previous attempt's receipt, artifact links and
  // suggested next steps are never projected as the current one's.
  const outcome = outcomeMatchesDelegation(assignment.outcome, delegation) ? assignment.outcome : undefined
  // Double gate: a suggested next step only reaches the panel for a completed delegation whose atomic task passed,
  // whatever a stored record may say.
  const suggestedNextSteps = delegation?.status === 'completed' && outcome?.atomicTaskReceipt?.ok === true
    ? outcome.suggestedNextSteps : undefined
  return { ...delegation?.target_id ? { targetId: delegation.target_id } : {},
    ...jobId ? { jobId } : {},
    ...delegation?.status ? { status: delegation.status } : {},
    ...delegation?.pending_approval_id ? { pendingApprovalId: delegation.pending_approval_id } : {},
    ...sessionId ? { sessionId } : {},
    ...workbenchUrl ? { workbenchUrl } : {},
    ...a2a?.caseId ? { caseId: a2a.caseId } : {},
    ...a2a?.peerJobId ? { peerJobId: a2a.peerJobId } : {},
    ...a2a?.replacesJobId ? { replacesJobId: a2a.replacesJobId } : {},
    ...a2a?.roleId ? { roleId: a2a.roleId } : {},
    ...a2a?.cwd ? { cwd: a2a.cwd } : {},
    ...a2a?.sandboxMode ? { sandboxMode: a2a.sandboxMode } : {},
    ...a2a?.atomicTaskId ? { atomicTaskId: a2a.atomicTaskId } : {},
    ...a2a?.skillPack ? { skillPack: Array.isArray(a2a.skillPack) ? [...a2a.skillPack] : a2a.skillPack } : {},
    ...outcome?.atomicTaskReceipt ? { atomicTaskReceipt: outcome.atomicTaskReceipt } : {},
    ...suggestedNextSteps?.length ? { suggestedNextSteps } : {},
    ...outcome?.artifactLinks?.length ? { artifactLinks: outcome.artifactLinks } : {},
    // An ended Ticket keeps its request only as history: the panel must not offer a live answer card for work that is over.
    ...liveTicket(ticket) && assignment.pendingRequests?.length ? { pendingRequests: assignment.pendingRequests } : {},
    executor }
}

/** Single-line summary of why a ticket in the `person` stage is waiting on human action (omitted once answered and back with the Executor). */
function ticketNote(ticket: Ticket, stage: TicketStage): { text: string; error: boolean } | undefined {
  if (stage.stage !== 'person') return undefined
  if (stage.action === 'answer' && ticket.attention) return { text: preview(ticket.attention.question), error: false }
  if (stage.action === 'delivery' && ticket.delivery) return { text: preview(ticket.delivery.error), error: true }
  const summary = latestReport(ticket)?.summary
  if ((stage.action !== 'blocked' && stage.action !== 'failed') || !summary) return undefined
  return { text: preview(summary.split('\n')[0]!), error: stage.action === 'failed' }
}
export function ticketSummary(ticket: Ticket) {
  const stage = ticketStage(ticket)
  const note = ticketNote(ticket, stage)
  const state = liveTicket(ticket) ? 'open' as const : 'ended' as const
  return { id: ticket.id, title: ticket.title, summary: ticketBrief(ticket.title), state, ...stage, ...note ? { note } : {},
    actions: { retry: canRetry(ticket), stop: liveTicket(ticket) }, strength: ticket.mandate.strength, ended: ticket.ended,
    attention: ticket.attention && { ...ticket.attention, question: markdown(ticket.attention.question) },
      assignments: ticket.assignments.length, inputs: ticket.inputs.length, undelivered: ticket.undelivered.length,
    // A Ticket executed before the A2A cutover named one shared worker Session; the id is display-only history now.
    deliveryError: attribute(ticket.delivery?.error), sessionId: ticket.assignments.some(item => item.startedAt)
      ? workerSessionId(ticket.id) : '',
    directory: attribute(ticket.execution?.directory), reportSummary: latestReport(ticket)?.summary ?? '',
    createdAt: ticket.createdAt, updatedAt: ticket.updatedAt }
}
export type TicketSummaryView = ReturnType<typeof ticketSummary>
function threadUrl(store: Store, thread: Thread): string | undefined {
  return attribute(thread.meta.url) ?? store.read.firstTrigger(thread.key)?.url
}
export function threadFacts(store: Store, thread: Thread) {
  const url = threadUrl(store, thread)
  return { key: thread.key, source: thread.ref.source, title: threadTitle(store, thread), ...url ? { url } : {}, facts: (thread.meta.facts ?? {}) as ThreadFacts }
}
export type ThreadFactsView = ReturnType<typeof threadFacts>
export const ticketLine = (view: Snapshot, ticket: Ticket) => {
  const delegation = ticketDelegation(ticket, view)
  const basis = ticket.mandate.basis
  const delegator = basis.via === 'team' && basis.delegator
    ? { id: basis.delegator, name: view.store.team.superagents.get(basis.delegator)?.name ?? basis.delegator } : undefined
  const reviewVerdict = ticketReviewVerdict(ticket)
  return { ...ticketSummary(ticket), ...delegation ? { delegation } : {}, ...delegator ? { delegator } : {},
    ...reviewVerdict ? { reviewVerdict } : {},
    threads: view.threadsOf(ticket.id).map(thread => threadFacts(view.store, thread)) }
}
export function threadTitle(store: Pick<Store, 'read'>, thread: Thread): string {
  const label = attribute(thread.meta.label)
  if (label) return label
  // Prefer the first human trigger over automated triggers when deriving a fallback thread title.
  const first = store.read.firstTrigger(thread.key, true) ?? store.read.firstTrigger(thread.key)
  return first ? preview(first.text, 80) : thread.key
}
function latestOnThread(view: Snapshot, thread: Thread) {
  const trigger = view.store.read.threadTriggers(thread.key, 1)[0]
  if (!trigger) return undefined
  return { actor: view.actor(trigger.actor, trigger.human), human: trigger.human, at: trigger.at, preview: preview(trigger.text, 120) }
}
/** Thread lifecycle stage in priority order: poll error, evaluating, queued, subscribed by open ticket, dormant (ended tickets only), or unsubscribed. */
export type ThreadStage = 'error' | 'evaluating' | 'queued' | 'subscribed' | 'dormant' | 'unsubscribed'
function threadStage(thread: Thread, pending: number, tickets: { state: string }[]): ThreadStage {
  if (attribute(thread.meta.pollError)) return 'error'
  if (thread.evaluating) return 'evaluating'
  if (pending) return 'queued'
  if (tickets.some(ticket => ticket.state === 'open')) return 'subscribed'
  return tickets.length ? 'dormant' : 'unsubscribed'
}
export function threadSummary(view: Snapshot, thread: Thread) {
  const { store } = view
  const tickets = thread.subscriptions.map(id => {
    const ticket = store.tickets.get(id)
    return { id, title: ticket?.title ?? id, state: !ticket ? 'unknown' : liveTicket(ticket) ? 'open' : 'ended' }
  })
  const pending = awaitingEval(view, thread).length
  return { key: thread.key, source: thread.ref.source, title: threadTitle(store, thread), stage: threadStage(thread, pending, tickets),
    latest: latestOnThread(view, thread), lastAt: thread.lastAt ?? thread.createdAt, createdAt: thread.createdAt,
    subscriptions: thread.subscriptions.length, tickets,
    evaluating: thread.evaluating ? { id: thread.evaluating.id, strength: thread.evaluating.strength, triggers: thread.evaluating.triggerIds.length, startedAt: thread.evaluating.startedAt, deadline: thread.evaluating.deadline } : undefined,
    pending, pollError: attribute(thread.meta.pollError), url: threadUrl(store, thread),
    facts: (thread.meta.facts ?? {}) as ThreadFacts }
}
export type ThreadSummaryView = ReturnType<typeof threadSummary>
/** Resolves a channel link, preferring the specific trigger URL when the source link references a trigger. */
export function channelLink({ store, links }: ViewHost, channel: ChannelRef) {
  const { url, label, triggerId } = links(channel)
  return { source: channel.source, url: (triggerId && store.triggers.get(triggerId)?.url) || url, label }
}
/** Parses stored assessment audit metadata, tolerating fields omitted or shaped differently by older versions. */
const AuditSchema = z.object({
  would_accept: z.boolean().optional().catch(undefined),
  rule_assessments: z.array(z.object({ rule_id: z.string(), matched: z.boolean(), reason: z.string() })).optional().catch(undefined),
  matches: z.array(z.object({ rule_id: z.string(), reason: z.string() })).optional().catch(undefined),
  direction: z.object({ implementation_requested: z.boolean(), target_basis: z.string(), requires_design_decision: z.boolean(),
    evidence: z.string() }).optional().catch(undefined),
  /** Optional intake handoff to a Business Lead, in a group the panel can open. */
  targetSuperagentId: z.string().optional().catch(undefined),
  targetSuperagentName: z.string().optional().catch(undefined),
  routedTeamId: z.string().optional().catch(undefined),
}).catch({})
/** Decision kind, or `wouldAccept` for an ignore decision that observe mode would have accepted. */
export type DecisionOutcome = DecisionKind | 'wouldAccept'
const outcomeOf = (decision: Decision): DecisionOutcome =>
  decision.kind === 'ignore' && AuditSchema.parse(decision.audit ?? {}).would_accept ? 'wouldAccept' : decision.kind
export function decisionView(view: Snapshot, decision: Decision) {
  const { store } = view
  const thread = store.threads.get(decision.threadKey)
  const texts = decision.triggerIds.flatMap(id => { const trigger = store.triggers.get(id); return trigger ? [preview(trigger.text)] : [] })
  const audit = AuditSchema.parse(decision.audit ?? {})
  // Fall back to `matches` for assessments recorded by older versions.
  const judged = audit.rule_assessments ?? audit.matches?.map(match => ({ ...match, matched: true })) ?? []
  return { id: decision.id, kind: decision.kind, outcome: outcomeOf(decision), reason: decision.reason, at: decision.at,
    strength: decision.strength, ticketId: decision.ticketId, triggerIds: decision.triggerIds, thread: decision.threadKey,
    rules: judged.map(rule => ({ ...view.rule(rule.rule_id), matched: rule.matched, reason: rule.reason })),
    ...audit.direction ? { direction: audit.direction } : {},
    ...audit.targetSuperagentId ? { targetSuperagentId: audit.targetSuperagentId } : {},
    ...audit.targetSuperagentName ? { targetSuperagentName: audit.targetSuperagentName } : {},
    ...audit.routedTeamId ? { routedTeamId: audit.routedTeamId } : {},
    ...thread ? { threadTitle: threadTitle(store, thread) } : {}, preview: texts.join(' / '),
    ticketTitle: decision.ticketId ? store.tickets.get(decision.ticketId)?.title : undefined }
}
export type DecisionView = ReturnType<typeof decisionView>
