/** Team views: room-backed organization metadata and legacy room transcript projection. */
import { HUMAN_ID, isRootSuperagent, latestAssignment, liveTicket, outcomeMatchesDelegation, sessionIdOfSuperagent,
  superagentLayerOf, superagentResident, ticketStage, type ResidentRoleKind, type ResidentToolPolicy,
  type ResidentTriggerRule, type SessionCapabilities, type SuperagentLayer, type SuperagentSessionRecord, type Team,
  type Ticket } from '../../core/index.ts'
import { KV } from '../../kv.ts'
import type { Store } from '../store.ts'
import type { RoomMessageView, RoomTranscriptView } from '../api.ts'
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
  /** Whether this roster entry is an active resident superagent. Absent on human seats. */
  resident?: boolean
  /** Marks the L0 business root (Alice). */
  isRoot?: boolean
  /** Historical slug id preserved after schema v15 migration. */
  legacyId?: string
  /** Explicit capability layer; historical entries read as PMs. */
  layer?: SuperagentLayer
  /** Explicit capability level; historical entries default to level 1. */
  level?: number
  /** Resident role archetype (`pm`, `architect`, `developer`, `companion`, etc.). */
  roleKind?: ResidentRoleKind
  /** Explicit parent resident session id in the organization tree. */
  parentSessionId?: string
  /** Structured local tool boundary for specialist residents. */
  toolPolicy?: ResidentToolPolicy
  /** Declarative event trigger rules configured on this resident. */
  triggers?: ResidentTriggerRule[]
  /** Whether this resident automatically joins the standing all-hands group. */
  joinAllHands?: boolean
  /** Explicit Session capabilities, when the roster entry declared them. */
  sessionCapabilities?: SessionCapabilities
  /** The DSH Session this superagent addresses: its own `sessionId` when one was set, `superagent-<id>` otherwise. */
  sessionId: string
  /** Preferred DSH/ACP agent preset for this resident's current Session, when explicitly configured. */
  agentPreset?: string
  /** Chronological history of previous Session shifts rotated out of this resident. */
  sessionHistory?: SuperagentSessionRecord[]
  builtin?: boolean; /** The project path it is responsible for, when one was set. */ directory?: string;
  /** Bound local DSH `WorkspaceRegistry` workspace id, when resolved locally. */ workspaceId?: string;
  /** Reserved extension slot for 1ACP `host:<remote>` target (omitted defaults to local). */ host?: string;
  capabilities?: string[]; persona?: string; skills?: string[]; repository?: string; feishuCli?: string; disabled?: { at: string; by: string };
  /** ACP role bound to this superagent, when one was set. */ acpRoleId?: string;
  /** @deprecated Legacy optional field retained read-only for historical rows; no longer creates sidecar sessions. */
  companionRoleId?: string
  /** @deprecated Legacy optional field; no longer synthesized by the host (kept optional for Phase 4 client transition). */
  companionSessionId?: string
  /** Durable 1:1 direct room id for this resident PM once ensured, avoiding an extra round-trip on open. */
  directRoomId?: string
  /** Optional static avatar id (`'01'`..`'20'`) from the built-in 20-avatar pack. */
  avatarId?: string
  /** Team Tickets this specialist delegated, including ones the person archived in the sidebar. */
  workers?: RosterWorkerRow[]
}
/** A team as the panel lists it. */
export interface TeamSummary {
  id: string
  name: string
  kind: Team['kind']
  members: SuperagentRow[]
  leadId?: string
  closed?: { at: string; by: string; summary: string }
  /** Durable Workbench room backing this conversation, once it has been ensured. */
  roomId?: string
  /** True when humans are excluded from members and view this specialist group as observers. */
  observerOnly?: true
}
/** The list of a deployment's team conversations. */
export interface TeamListView { teams: TeamSummary[] }
/** One team's organization metadata; conversation, tasks and approvals come from room routes. */
export interface TeamDetailView { team: TeamSummary }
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
function workersOf(store: Store, superagentId: string, a2aWorkbenchUrl?: string,
  tickets: readonly Ticket[] = store.tickets.list(), archived: ReadonlySet<string> = new Set(store.get(KV.ui.archivedWorkers) ?? [])): RosterWorkerRow[] {
  return tickets.flatMap(ticket => {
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
function superagentRow(store: Store, id: string, a2aWorkbenchUrl?: string,
  tickets?: readonly Ticket[], archived?: ReadonlySet<string>, directRooms?: ReadonlyMap<string, string>): SuperagentRow {
  const superagent = store.team.superagents.get(id)
  const workers = workersOf(store, id, a2aWorkbenchUrl, tickets, archived)
  const isHuman = superagent?.role === 'human'
  const directRoomId = !isHuman ? directRooms?.get(id) : undefined
  return { id, name: name(store, id), role: superagent?.role ?? 'specialist',
    ...isHuman ? {} : {
      resident: superagent ? superagentResident(superagent) : true,
      layer: superagent ? superagentLayerOf(superagent) : 'pm',
      level: superagent?.level ?? 1,
    },
    ...superagent && isRootSuperagent(superagent) ? { isRoot: true } : {},
    ...superagent?.legacyId ? { legacyId: superagent.legacyId } : {},
    ...superagent?.roleKind !== undefined ? { roleKind: superagent.roleKind } : {},
    ...superagent?.parentSessionId ? { parentSessionId: superagent.parentSessionId } : {},
    ...superagent?.toolPolicy ? { toolPolicy: superagent.toolPolicy } : {},
    ...superagent?.triggers?.length ? { triggers: superagent.triggers } : {},
    ...superagent?.joinAllHands !== undefined ? { joinAllHands: superagent.joinAllHands } : {},
    ...superagent?.sessionCapabilities ? { sessionCapabilities: superagent.sessionCapabilities } : {},
    sessionId: superagent ? sessionIdOfSuperagent(superagent) : `superagent-${id}`, ...superagent?.builtin ? { builtin: true } : {},
    ...superagent?.agentPreset ? { agentPreset: superagent.agentPreset } : {},
    ...superagent?.sessionHistory?.length ? { sessionHistory: superagent.sessionHistory } : {},
    ...superagent?.directory ? { directory: superagent.directory } : {},
    ...superagent?.workspaceId ? { workspaceId: superagent.workspaceId } : {},
    ...superagent?.host ? { host: superagent.host } : {},
    ...superagent?.capabilities?.length ? { capabilities: superagent.capabilities } : {}, ...superagent?.persona ? { persona: superagent.persona } : {},
    ...superagent?.skills?.length ? { skills: superagent.skills } : {}, ...superagent?.repository ? { repository: superagent.repository } : {},
    ...superagent?.feishuCli ? { feishuCli: superagent.feishuCli } : {}, ...superagent?.disabled ? { disabled: superagent.disabled } : {},
    ...superagent?.acpRoleId ? { acpRoleId: superagent.acpRoleId } : {},
    ...superagent?.companionRoleId ? { companionRoleId: superagent.companionRoleId } : {},
    ...superagent?.avatarId ? { avatarId: superagent.avatarId } : {},
    ...directRoomId ? { directRoomId } : {},
    ...workers.length ? { workers } : {} }
}
/** Slim member identity for team lists and room rosters: omits heavyweight persona prompts, worker lists, and profile metadata. */
function teamMemberRow(store: Store, id: string): SuperagentRow {
  const superagent = store.team.superagents.get(id)
  const isHuman = superagent?.role === 'human'
  return { id, name: name(store, id), role: superagent?.role ?? 'specialist',
    ...isHuman ? {} : {
      resident: superagent ? superagentResident(superagent) : true,
      layer: superagent ? superagentLayerOf(superagent) : 'pm',
      level: superagent?.level ?? 1,
    },
    ...superagent && isRootSuperagent(superagent) ? { isRoot: true } : {},
    ...superagent?.legacyId ? { legacyId: superagent.legacyId } : {},
    ...superagent?.roleKind !== undefined ? { roleKind: superagent.roleKind } : {},
    ...superagent?.parentSessionId ? { parentSessionId: superagent.parentSessionId } : {},
    ...superagent?.joinAllHands !== undefined ? { joinAllHands: superagent.joinAllHands } : {},
    sessionId: superagent ? sessionIdOfSuperagent(superagent) : `superagent-${id}`, ...superagent?.builtin ? { builtin: true } : {},
    ...superagent?.agentPreset ? { agentPreset: superagent.agentPreset } : {},
    ...superagent?.sessionHistory?.length ? { sessionHistory: superagent.sessionHistory } : {},
    ...superagent?.directory ? { directory: superagent.directory } : {},
    ...superagent?.workspaceId ? { workspaceId: superagent.workspaceId } : {},
    ...superagent?.host ? { host: superagent.host } : {},
    ...superagent?.avatarId ? { avatarId: superagent.avatarId } : {},
    ...superagent?.disabled ? { disabled: superagent.disabled } : {} }
}
/** Every superagent identity, oldest first. `a2aWorkbenchUrl` is optional so existing callers compile unchanged. */
export function superagentList(store: Store, a2aWorkbenchUrl?: string): { superagents: SuperagentRow[] } {
  const tickets = store.tickets.list()
  const archived = new Set(store.get(KV.ui.archivedWorkers) ?? [])
  const directRooms = new Map<string, string>()
  for (const team of store.team.teams.list()) {
    if (team.kind !== 'direct' || team.observerOnly || team.closed || !team.roomId) continue
    const botIds = team.memberIds.filter(id => store.team.superagents.get(id)?.role !== 'human')
    if (botIds.length === 1 && !directRooms.has(botIds[0]!)) directRooms.set(botIds[0]!, team.roomId)
  }
  return { superagents: store.team.superagents.list().map(superagent =>
    superagentRow(store, superagent.id, a2aWorkbenchUrl, tickets, archived, directRooms)) }
}

function summary(store: Store, team: Team, detailed = false): TeamSummary {
  const members = detailed
    ? team.memberIds.map(id => superagentRow(store, id))
    : team.memberIds.map(id => teamMemberRow(store, id))
  return { id: team.id, name: team.name, kind: team.kind, members,
    ...team.leadId ? { leadId: team.leadId } : {}, ...team.closed ? { closed: team.closed } : {},
    ...team.roomId ? { roomId: team.roomId } : {},
    ...team.observerOnly ? { observerOnly: true as const } : {} }
}

/** Builds the list of a deployment's team conversations, oldest first. */
export function teamList(store: Store): TeamListView {
  return { teams: store.team.teams.list().map(team => summary(store, team, false)) }
}

/** Builds one team's organization detail. */
export function teamDetail(store: Store, id: string): TeamDetailView | undefined {
  const team = store.team.teams.get(id)
  return team ? { team: summary(store, team, true) } : undefined
}

/** The roster metadata RoomManager and normalized room views use to name Session seats. */
export function teamRoomRoster(store: Store, team: Team): SuperagentRow[] {
  return team.memberIds.map(id => teamMemberRow(store, id))
}

/** Map normalized room history back to the legacy team transcript shape used by older panel clients. */
export function roomTeamMessages(messages: readonly RoomMessageView[], roster: readonly SuperagentRow[]): RoomTranscriptView {
  const bySession = new Map(roster.map(member => [member.sessionId, member]))
  return { messages: messages.map(message => {
    const known = message.sender.sessionId ? bySession.get(message.sender.sessionId) : undefined
    const person = message.sender.kind === 'person'
    const from = person ? HUMAN_ID : known?.id ?? message.sender.superagentId ?? message.sender.sessionId ?? message.sender.name ?? 'unknown'
    const mentions = message.mentions?.map(mention => bySession.get(mention)?.id
      ?? roster.find(member => member.id === mention || member.name === mention)?.id ?? mention)
    return { id: message.messageId, from, fromName: person ? 'You' : known?.name ?? message.sender.name ?? from,
      text: message.text, at: message.createdAt, kind: 'discussion', ...mentions?.length ? { mentions } : {} }
  }) }
}
