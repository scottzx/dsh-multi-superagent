/** Team views: the list of team conversations and one team's tasks and messages. */
import { latestAssignment, liveTicket, outcomeMatchesDelegation, sessionIdOfSuperagent, superagentLayerOf, ticketStage,
  type PendingProcessRequest, type SessionCapabilities, type SuperagentLayer, type Team,
  type TeamMessage, type TeamMessageKind, type TeamTask, type TeamTaskState, type Ticket } from '../../core/index.ts'
import { companionSessionId } from '../companion.ts'
import { KV } from '../../kv.ts'
import type { Store } from '../store.ts'
import { a2aWorkbenchLink, latestA2AAssignment, ticketBrief, ticketExecutor, ticketReviewVerdict } from './records.ts'

/** One temporary worker a specialist delegated, as the sidebar tree shows it. */
export interface RosterWorkerRow {
  ticketId: string
  /** The full original title, kept for tooltips and detail. */
  title: string
  /** The scannable one-line brief shown in the sidebar. */
  summary: string
  sessionId?: string
  stage: string
  executor?: 'dsh' | 'a2a'
  /** Remote A2A job id from the delegation mirror, when this worker was delegated remotely. */
  jobId?: string
  /** Remote A2A target id from the delegation mirror, when this worker was delegated remotely. */
  targetId?: string
  /** Workbench link for `jobId`, only when the host configured a base URL. */
  workbenchUrl?: string
  /** A governance approval the remote job is waiting on, from the delegation mirror. */
  pendingApprovalId?: string
  /** Open process requests the remote job reported; a non-zero count raises the `待审批` / `Needs approval` badge. */
  pendingRequestCount?: number
  /** At least one of those requests is a `question`: only a person may answer it, so the badge reads `待回答`. */
  hasPendingQuestion?: boolean
  /** The latest delivery review verdict on the delegated Ticket. */
  reviewVerdict?: 'accepted' | 'changes_requested' | 'stopped'
  /** A2A lineage hints carried by the team mandate, when the specialist delegated them. */
  caseId?: string
  roleId?: string
  cwd?: string
  /** Stage 1 read-only sandbox, when the specialist delegated under one. */
  sandboxMode?: 'read-only'
  /** Stage 1 atomic task template id, when the specialist delegated one. */
  atomicTaskId?: string
  /** The gate verdict of the atomic task receipt the worker reported; absent when it reported none. */
  atomicTaskOk?: boolean
  archived: boolean
  updatedAt: string
}
/** A superagent identity as the panel shows it. */
export interface SuperagentRow { id: string; name: string; role: string;
  /** Explicit capability layer; historical entries read as PMs. */
  layer?: SuperagentLayer
  /** Explicit capability level; historical entries default to level 1. */
  level?: number
  /** Explicit Session capabilities, when the roster entry declared them. */
  sessionCapabilities?: SessionCapabilities
  /** The DSH Session this superagent addresses: its own `sessionId` when one was set, `superagent-<id>` otherwise. */
  sessionId: string
  builtin?: boolean; /** The project path it is responsible for, when one was set. */ directory?: string;
  capabilities?: string[]; persona?: string; skills?: string[]; repository?: string; feishuCli?: string; disabled?: { at: string; by: string };
  /** ACP role bound to this superagent, when one was set. */ acpRoleId?: string; /** Companion role bound to this superagent, when one was set. */ companionRoleId?: string
  /** Standing companion Session, when this specialist has a companion role. */
  companionSessionId?: string
  /** Team Tickets this specialist delegated, including ones the person archived in the sidebar. */
  workers?: RosterWorkerRow[]
}
/** A team's tasks by state, for the list row's counts. */
export interface TeamCounts { proposed: number; waiting: number; working: number; done: number; failed: number }
/** A team as the panel lists it. */
export interface TeamSummary {
  id: string
  name: string
  kind: Team['kind']
  members: SuperagentRow[]
  leadId?: string
  closed?: { at: string; by: string; summary: string }
  counts: TeamCounts
  /** Why the group stopped waking members, when it did. */
  paused?: { at: string; reason: 'hops' | 'manual' }
  /** How many times the bots have mentioned each other since the person last spoke. */
  hops?: number
  /** True when humans are excluded from members and view this specialist group as observers. */
  observerOnly?: true
}
/** A team task as the panel shows it. */
export interface TeamTaskRow {
  id: string
  assigneeId: string
  assigneeName: string
  text: string
  state: TeamTaskState
  /** The member ids this task waits on. */
  after: string[]
  outputs: string[]
  report?: string
  reason?: string
  createdAt: string
  updatedAt?: string
}
/** A team message as the panel shows it. */
export interface TeamMessageRow { id: string; from: string; fromName: string; text: string; at: string; kind: TeamMessageKind; taskId?: string;
  /** The superagents this message woke, which is what makes it different from a line nobody must answer. */
  mentions?: string[]; replyTo?: string }
/** The messages of one team after a point, for the chat's incremental pull. */
export interface TeamMessagesView { messages: TeamMessageRow[] }
/** One message from a specialist's native 1:1 DSH Session (`superagent-<id>`). */
export interface DirectMessageRow {
  seq: number
  id: string
  role: 'user' | 'assistant'
  text: string
  at: string
  source?: string
}
/** Recent messages and live status of a specialist's native 1:1 DSH Session. */
export interface DirectMessagesView {
  superagentId: string
  sessionId: string
  status: 'idle' | 'working' | 'offline'
  messages: DirectMessageRow[]
}
/** What a member is doing, as the chat shows it beside its name. */
export interface MemberStatusRow { id: string; state: 'idle' | 'queued' | 'working'; /** The mentions waiting for it, which is what `queued` counts. */ queued: number }
/**
 * One open process request raised by a job a team delegated. It is the group chat's inline answer card: `jobId` is the
 * Ticket's delegation, while `request.sourceJobId` may name a child job that actually asked under a multi-hop delegation.
 * `workbenchUrl` therefore opens the job that asked, which is the one whose Workbench task carries the request.
 */
export interface TeamPendingRequestRow {
  ticketId: string
  ticketTitle: string
  delegatorId?: string
  delegatorName?: string
  jobId: string
  workbenchUrl?: string
  request: PendingProcessRequest
}
/** The list of a deployment's team conversations. */
export interface TeamListView { teams: TeamSummary[] }
/** One team's state: its summary, its tasks, its messages, and what each of its superagents is doing. */
export interface TeamDetailView { team: TeamSummary; tasks: TeamTaskRow[]; messages: TeamMessageRow[]; statuses: MemberStatusRow[];
  /** Open process requests of live Tickets belonging to this team, oldest Ticket first. */
  pendingRequests: TeamPendingRequestRow[] }

/** The superagent identity's display name, recognizing Bob (the HR orchestrator outside groups) and falling back to its id. */
const name = (store: Store, id: string): string => store.team.superagents.get(id)?.name ?? (id === 'bob' ? 'Bob' : id)
/**
 * Session id the sidebar can open. A `session://<node>/<runtime>/<sessionId>` mirror keeps only the last segment,
 * which is the DSH session id. A raw URI is not opened: the host would report it missing.
 */
export function openableSessionId(mirrored: string | null | undefined, ticketId: string, executor: 'dsh' | 'a2a'): string | undefined {
  if (typeof mirrored === 'string' && mirrored.length > 0) {
    if (mirrored.startsWith('session://')) {
      const parts = mirrored.slice('session://'.length).split('/').filter(part => part.length > 0)
      return parts.length >= 3 ? parts.at(-1) : undefined
    }
    return mirrored
  }
  return executor === 'a2a' ? undefined : `worker-${ticketId}`
}
function workerStage(ticket: Ticket): string {
  const stage = ticketStage(ticket)
  return stage.stage === 'person' ? stage.action : stage.stage
}
/** Tickets this specialist delegated. `sessionId` prefers the delegation mirror, then the local worker Session. */
function workersOf(store: Store, superagentId: string, a2aWorkbenchUrl?: string): RosterWorkerRow[] {
  const archived = new Set(store.get(KV.ui.archivedWorkers) ?? [])
  return store.tickets.list().flatMap(ticket => {
    if (ticket.mandate.basis.via !== 'team' || ticket.mandate.basis.delegator !== superagentId) return []
    const assignment = latestAssignment(ticket)
    const executor = ticketExecutor(ticket)
    const sessionId = openableSessionId(assignment?.delegation?.session_id, ticket.id, executor)
    const a2aAssignment = latestA2AAssignment(ticket)
    const mirror = a2aAssignment?.delegation
    const jobId = typeof mirror?.job_id === 'string' && mirror.job_id ? mirror.job_id : undefined
    const targetId = typeof mirror?.target_id === 'string' && mirror.target_id ? mirror.target_id : undefined
    const workbenchUrl = a2aWorkbenchLink(a2aWorkbenchUrl, jobId)
    const pendingApprovalId = typeof mirror?.pending_approval_id === 'string' && mirror.pending_approval_id
      ? mirror.pending_approval_id : undefined
    // A row's `待回答` badges are live facts: an ended Ticket keeps its stored request only as history, so neither the count
    // nor the human-only question flag may survive it.
    const pending = liveTicket(ticket) ? a2aAssignment?.pendingRequests ?? [] : []
    const a2a = ticket.mandate.basis.via === 'team' ? ticket.mandate.basis.a2a : undefined
    const reviewVerdict = ticketReviewVerdict(ticket)
    const cwd = a2a?.cwd || ticket.execution?.directory || undefined
    // The gate badge belongs to the attempt that reported it: a previous attempt's PASS never labels running work.
    const receipt = outcomeMatchesDelegation(a2aAssignment?.outcome, mirror) ? a2aAssignment?.outcome?.atomicTaskReceipt : undefined
    return [{ ticketId: ticket.id, title: ticket.title, summary: ticketBrief(ticket.title), ...sessionId ? { sessionId } : {},
      stage: workerStage(ticket), executor, ...jobId ? { jobId } : {}, ...targetId ? { targetId } : {},
      ...workbenchUrl ? { workbenchUrl } : {}, ...pendingApprovalId ? { pendingApprovalId } : {},
      ...pending.length ? { pendingRequestCount: pending.length } : {},
      ...pending.some(request => request.kind === 'question') ? { hasPendingQuestion: true } : {},
      ...reviewVerdict ? { reviewVerdict } : {}, ...a2a?.caseId ? { caseId: a2a.caseId } : {},
      ...a2a?.roleId ? { roleId: a2a.roleId } : {}, ...cwd ? { cwd } : {},
      ...a2a?.sandboxMode ? { sandboxMode: a2a.sandboxMode } : {},
      ...(a2a?.atomicTaskId ?? receipt?.atomicTaskId) ? { atomicTaskId: a2a?.atomicTaskId ?? receipt!.atomicTaskId } : {},
      ...typeof receipt?.ok === 'boolean' ? { atomicTaskOk: receipt.ok } : {},
      archived: archived.has(ticket.id), updatedAt: ticket.updatedAt }]
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}
function superagentRow(store: Store, id: string, a2aWorkbenchUrl?: string): SuperagentRow {
  const superagent = store.team.superagents.get(id)
  const workers = workersOf(store, id, a2aWorkbenchUrl)
  return { id, name: name(store, id), role: superagent?.role ?? 'specialist',
    ...superagent?.role === 'human' ? {} : { layer: superagent ? superagentLayerOf(superagent) : 'pm', level: superagent?.level ?? 1 },
    ...superagent?.sessionCapabilities ? { sessionCapabilities: superagent.sessionCapabilities } : {},
    sessionId: superagent ? sessionIdOfSuperagent(superagent) : `superagent-${id}`, ...superagent?.builtin ? { builtin: true } : {},
    ...superagent?.directory ? { directory: superagent.directory } : {},
    ...superagent?.capabilities?.length ? { capabilities: superagent.capabilities } : {}, ...superagent?.persona ? { persona: superagent.persona } : {},
    ...superagent?.skills?.length ? { skills: superagent.skills } : {}, ...superagent?.repository ? { repository: superagent.repository } : {},
    ...superagent?.feishuCli ? { feishuCli: superagent.feishuCli } : {}, ...superagent?.disabled ? { disabled: superagent.disabled } : {},
    ...superagent?.acpRoleId ? { acpRoleId: superagent.acpRoleId } : {},
    ...superagent?.companionRoleId ? { companionRoleId: superagent.companionRoleId, companionSessionId: companionSessionId(id) } : {},
    ...workers.length ? { workers } : {} }
}
/** Every superagent identity, oldest first. `a2aWorkbenchUrl` is optional so existing callers compile unchanged. */
export function superagentList(store: Store, a2aWorkbenchUrl?: string): { superagents: SuperagentRow[] } {
  return { superagents: store.team.superagents.list().map(superagent => superagentRow(store, superagent.id, a2aWorkbenchUrl)) }
}

function summary(store: Store, team: Team): TeamSummary {
  const counts: TeamCounts = { proposed: 0, waiting: 0, working: 0, done: 0, failed: 0 }
  for (const task of store.team.tasks.list(team.id)) counts[task.state]++
  return { id: team.id, name: team.name, kind: team.kind, members: team.memberIds.map(id => superagentRow(store, id)),
    ...team.leadId ? { leadId: team.leadId } : {}, ...team.closed ? { closed: team.closed } : {}, counts,
    ...team.paused ? { paused: team.paused } : {}, ...team.hops ? { hops: team.hops } : {},
    ...team.observerOnly ? { observerOnly: true as const } : {} }
}

/** Builds the list of a deployment's team conversations, oldest first, with their task counts. */
export function teamList(store: Store): TeamListView {
  return { teams: store.team.teams.list().map(team => summary(store, team)) }
}

/**
 * Open process requests of live Tickets this team owns, with the Ticket, delegator, job and Workbench facts the group chat
 * needs to render an answer card. A request from a child job keeps its own `request.sourceJobId` and its Workbench link
 * opens that job, while `jobId` stays the Ticket's delegation so the card can name the delegation the request belongs to.
 */
function pendingRequestsOf(store: Store, teamId: string, a2aWorkbenchUrl?: string): TeamPendingRequestRow[] {
  return store.tickets.list().flatMap((ticket): TeamPendingRequestRow[] => {
    const basis = ticket.mandate.basis
    if (!liveTicket(ticket) || basis.via !== 'team' || basis.team !== teamId) return []
    const assignment = latestA2AAssignment(ticket)
    const requests = assignment?.pendingRequests ?? []
    const jobId = assignment?.delegation?.job_id
    if (!requests.length || !jobId) return []
    const delegator = basis.delegator
    return requests.map(request => {
      // The link must open the job that asked, which is the child job when a multi-hop delegation raised it; `jobId` stays
      // the Ticket's own delegation so the card can still show which delegation the request belongs to.
      const workbenchUrl = a2aWorkbenchLink(a2aWorkbenchUrl, request.sourceJobId ?? jobId)
      return { ticketId: ticket.id, ticketTitle: ticket.title,
        ...delegator ? { delegatorId: delegator, delegatorName: name(store, delegator) } : {},
        jobId, ...workbenchUrl ? { workbenchUrl } : {}, request }
    })
  })
}
/** Builds one team's detail view: its summary, its tasks oldest first and its messages oldest first. */
export function teamDetail(store: Store, id: string, a2aWorkbenchUrl?: string): TeamDetailView | undefined {
  const team = store.team.teams.get(id)
  if (!team) return undefined
  return { team: summary(store, team),
    tasks: store.team.tasks.list(team.id).map((task: TeamTask): TeamTaskRow => ({ id: task.id, assigneeId: task.assigneeId,
      assigneeName: name(store, task.assigneeId), text: task.text, state: task.state, after: task.after, outputs: task.outputs,
      ...task.report ? { report: task.report } : {}, ...task.reason ? { reason: task.reason } : {}, createdAt: task.createdAt,
      ...task.updatedAt ? { updatedAt: task.updatedAt } : {} })),
    messages: store.team.messages.list(team.id).map(message => messageRow(store, message)),
    statuses: memberStatuses(store, team.id),
    pendingRequests: pendingRequestsOf(store, team.id, a2aWorkbenchUrl) }
}

/** One message as the chat shows it. */
function messageRow(store: Store, message: TeamMessage): TeamMessageRow {
  return { id: message.id, from: message.from, fromName: name(store, message.from), text: message.text, at: message.at, kind: message.kind,
    ...message.taskId ? { taskId: message.taskId } : {}, ...message.mentions?.length ? { mentions: message.mentions } : {},
    ...message.replyTo ? { replyTo: message.replyTo } : {} }
}

/** Builds the messages of one team that came after `after`, oldest first, which is how a chat pulls only what it lacks. */
export function teamMessages(store: Store, id: string, after?: string, limit = 200): TeamMessagesView | undefined {
  if (!store.team.teams.get(id)) return undefined
  const messages = store.team.messages.list(id).filter(message => !after || message.at > after)
  return { messages: messages.slice(-limit).map(message => messageRow(store, message)) }
}

/**
 * What each member of a team is doing: a member with a running task is `working`, one with mentions waiting is `queued` with the
 * number waiting, and the rest are `idle`. The person has no Session, so it is left out.
 */
export function memberStatuses(store: Store, id: string): MemberStatusRow[] {
  const team = store.team.teams.get(id)
  if (!team) return []
  return team.memberIds.map(memberId => {
    const superagent = store.team.superagents.get(memberId)
    if (superagent?.role === 'human') return undefined
    const working = store.team.tasks.list(id).some(task => task.assigneeId === memberId && task.state === 'working'
      && !!task.turn && task.turn.state !== 'ended')
    const queued = store.team.inbox.list(memberId, 'pending').length
    return { id: memberId, state: working ? 'working' as const : queued ? 'queued' as const : 'idle' as const, queued }
  }).filter((row): row is MemberStatusRow => row !== undefined)
}
