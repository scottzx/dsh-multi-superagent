/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelSelection } from '@deepseek-ai/dsh-api-session-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { ProfileView, AgentsMdWrite } from './profiles.ts'
import type { DirectMessagesView, TeamDetailView, TeamListView } from './views/teams.ts'
import type { TicketListView } from './views/tickets.ts'
import type { ReviewListView, ReviewVerdict } from './views/reviews.ts'
import type { WorkbenchAnswerOutcomeInput, WorkbenchAnswerResult, WorkbenchApprovalItem, WorkbenchSessionRotateResult,
  WorkbenchTaskDetail, WorkbenchTaskFilter, WorkbenchTaskSummary } from './workbench-client.ts'
import type { ResidentRoleKind, ResidentToolPolicy, ResidentTriggerAction, ResidentTriggerRule, SessionCapabilities,
  SuperagentLayer, TeamKind } from '../core/model.ts'
import type { RoleModel } from '../policy.ts'
import type { RotateHandoffMode, RotateSessionResult } from './session-rotate.ts'
import type { WorkspaceDecisionResult, WorkspaceRosterView } from './workspace-roster.ts'
import type { WorkspaceDecisionsView } from './workbench-client.ts'
import type { CapabilityPack, CapabilityPackId, CapabilityPackRole, OneAgentsToolCatalog, ToolCatalogSnapshot } from './tool-catalog.ts'
import type { LocalWorkspaceRow } from './workspaces.ts'
import type { RoomTopicMeta } from '../kv.ts'

export type { CapabilityPack, CapabilityPackId, CapabilityPackRole, LocalWorkspaceRow, OneAgentsToolCatalog, ToolCatalogSnapshot, RoomTopicMeta }

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

/** A person or Session seat in a room. Session seats may also name their roster superagent. */
export interface RoomMemberView {
  kind: 'person' | 'session'
  sessionId?: string
  superagentId?: string
  name?: string
  role?: string
}
/** One durable room message. `seq` is room-local ordering; SSE only announces that history changed. */
export interface RoomMessageView {
  messageId: string
  seq: number
  roomId: string
  sender: RoomMemberView
  text: string
  mentions?: string[]
  createdAt: string
  /** Flat two-level topic: a message without `topicId` is its own topic, keyed by `messageId`. */
  topicId?: string
  topicTitle?: string
}
/** Legacy transcript row projected from a durable room message for older panel clients. */
export interface RoomTranscriptRow {
  id: string
  from: string
  fromName: string
  text: string
  at: string
  kind: 'discussion'
  mentions?: string[]
  replyTo?: string
  /** Room-local ordering and flat topic binding, kept so the direct-room lobby can group rows by topic. */
  seq?: number
  topicId?: string
  topicTitle?: string
}
/** Legacy transcript response envelope; the authoritative history remains the room history route. */
export interface RoomTranscriptView { messages: RoomTranscriptRow[] }
/** One membership-scoped room the panel may show in its switcher. Gateway-only rooms carry no local team identity. */
export interface RoomSummaryView {
  roomId: string
  title: string
  kind?: TeamKind
  directSuperagentId?: string
  teamId?: string
  teamName?: string
  createdBySessionId?: string
  source: 'gateway' | 'local'
}
/** Lightweight unread summary for one room, distinguishing explicit user-addressed messages from agent chatter. */
export interface RoomUnreadSummaryRow {
  roomId: string
  kind?: TeamKind
  directSuperagentId?: string
  latestSeq: number
  latestAgentSeq: number
  latestAgentAt?: string
  addressedToUser: boolean
}
/** A process request shown inline in a room, keyed by the Workbench request id. */
export interface RoomProcessRequestView {
  requestId: string
  [key: string]: unknown
}
/** Authoritative room state returned by the REST snapshot route. SSE `snapshot` frames may be partial updates. */
export interface RoomSnapshotView {
  roomId: string
  title: string
  kind?: TeamKind
  directSuperagentId?: string
  directSessionId?: string
  createdAt: string
  createdBySessionId: string
  maxAutoHops: number
  autoHops: number
  memberCount: number
  members: RoomMemberView[]
  messages: RoomMessageView[]
  viewer: RoomMemberView
  /** Global SSE cursor when supplied by the host; older clients can still replay from zero. */
  lastEventId?: number | string
  /** Open requests are included when the host has them; subsequent changes arrive over SSE. */
  processRequests?: RoomProcessRequestView[]
  /** Set when one or more approval pages failed. Successful pages are still merged; the panel may ignore this flag. */
  approvalsUnavailable?: boolean
  /** Manual naming metadata for topics in this room, keyed by effective topic id. */
  topics?: Record<string, RoomTopicMeta>
}

/** One selectable reasoning effort advertised for a catalog model. */
export interface ModelCatalogEffort {
  readonly id: string
  readonly name: string
  readonly description?: string
}
/** One model entry returned by `GET /orchestrator/api/models` and the `models/<provider>` resource. */
export interface ModelCatalogModel {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly reasoning?: {
    readonly efforts: readonly ModelCatalogEffort[]
    readonly defaultEffort?: string
  }
}
/** One registered LLM provider and its advertised models. */
export interface ModelCatalogGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly ModelCatalogModel[]
}
/** Provider-level error recorded while assembling the model catalog without blocking other providers. */
export interface ModelCatalogFailure {
  readonly provider: string
  readonly message: string
}
/** Available providers, models, reasoning efforts, and current host default model for settings pickers and resources. */
export interface ModelCatalog {
  readonly default?: ModelSelection
  readonly routableProviders: readonly string[]
  readonly groups: readonly ModelCatalogGroup[]
  readonly failures: readonly ModelCatalogFailure[]
}

export interface Api {
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'GET reviews': { query?: Paged & { verdict?: 'all' | ReviewVerdict; window?: '24h' }; response: ReviewListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  /**
   * Live A2A tasks, read straight from 1ACP's `:36814` Workbench. `originSessionIds` queries several Sessions (the members of a
   * group chat) in parallel and merges them. When the Workbench is unreachable the list is empty and `unavailable` says so,
   * so the panel and the group chat stay usable instead of failing.
   */
  'GET a2a/tasks': {
    query?: { originSessionId?: string; originSessionIds?: string; filter?: WorkbenchTaskFilter; limit?: number; offset?: number }
    response: { tasks: WorkbenchTaskSummary[]; total: number; unavailable?: string }
  }
  /** One A2A task in full, with its receipt, gate, artifacts and the pending request a person may answer. */
  'GET a2a/tasks/:jobId': { response: WorkbenchTaskDetail }
  /** Continue or retry an A2A task with a new human prompt via the Workbench page relay. */
  'POST a2a/tasks/:jobId/continue': { body: { prompt: string }; response: WorkbenchTaskDetail }
  /** Dismiss a failed/blocked A2A task locally so it leaves the attention bucket and clears error indicators. */
  'POST a2a/tasks/:jobId/cancel': { body: { updatedAt?: string }; response: { ok: true; jobId: string; dismissed: true } }
  /**
   * The open process requests live from the Workbench, merged the same way as `a2a/tasks`. The full list is the default:
   * `?summary=1` asks the Workbench for counts only (no `items`), and `?summary=0` is refused by `:36814`.
   */
  'GET a2a/approvals': {
    query?: { originSessionId?: string; originSessionIds?: string; summary?: number | string }
    response: { items: WorkbenchApprovalItem[]; total: number; unavailable?: string }
  }
  /**
   * Relay a person's answer for one A2A process request straight to the Workbench. The route is same-origin fenced and
   * narrows the outcome to the request's kind; the Workbench relay headers never reach the browser.
   */
  'POST a2a/tasks/:sourceJobId/requests/:requestId/answer': {
    body: {
      outcome: WorkbenchAnswerOutcomeInput
      /** The answers of an accepted `question`, keyed by the question text; an id key is rewritten from the live request. */
      answers?: Record<string, string>
      note?: string
      expectedAttemptId?: string
      clientRequestId?: string
      /** The request's kind, so the route can refuse an outcome that kind does not accept. */
      kind?: 'question' | 'permission' | 'plan'
    }
    response: WorkbenchAnswerResult
  }
  'GET tickets': { query?: Paged & { state?: TicketFilter; superagent?: string; executor?: 'dsh' | 'a2a' }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST tickets/:id/archive': { body: { archived: boolean }; response: { ticketId: string; archived: boolean } }
  /** Every durable room the current Session may see, including gateway-only rooms without a local Team. */
  'GET rooms': { query?: { sessionId?: string }; response: { rooms: RoomSummaryView[] } }
  /** Membership-scoped unread summaries for rooms, used by the roster to show explicit user-addressed unread only. */
  'GET rooms/unread': { query?: { sessionId?: string }; response: { rooms: RoomUnreadSummaryRow[] } }
  'GET teams': { response: TeamListView }
  'GET teams/:id': { response: TeamDetailView }
  'POST teams/:id/close': { body: { summary: string }; response: { closed: boolean } }
  'POST teams/:id/owner': { body: { owner_id: string }; response: { owner_id: string } }
  'POST teams/:id/message': { body: { text: string; at?: string[]; reply_to?: string; messageId?: string }; response: { message_id: string; woke: string[] } }
  'GET teams/:id/messages': { query?: { after?: string; limit?: number }; response: RoomTranscriptView }
  'POST teams/:id/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'POST teams': { body: { name: string; member_ids: string[]; kind?: 'group' | 'direct'; lead_id?: string; include_humans?: boolean }; response: { team_id: string } }
  'POST events/notify': {
    body: {
      source: string
      event_id: string
      event_type?: string
      summary: string
      mode?: 'auto' | 'direct' | 'group'
      team_id?: string
      at?: string[]
      fallback?: boolean
      task_id?: string
      trigger_id?: string
      reply_to?: string
    }
    response: {
      deduped: boolean
      channel: 'direct' | 'group'
      routed: 'direct' | 'fallback'
      session_id?: string
      team_id?: string
      message_id: string
      woke: string[]
    }
  }
  'GET workspaces': { response: { workspaces: LocalWorkspaceRow[] } }
  'GET superagents': { response: { superagents: TeamListView['teams'][number]['members'] } }
  'GET superagents/:id/messages': { query?: { after?: string; limit?: number }; response: DirectMessagesView }
  /** Ensure and return the durable 1:1 direct room between the person seat and a resident PM. */
  'POST superagents/:id/direct-room': {
    response: {
      teamId: string
      roomId: string
      superagentId: string
      sessionId: string
      name: string
    }
  }
  'GET superagents/:id/profile': { response: ProfileView }
  'PUT superagents/:id/agents-md': { body: AgentsMdWrite; response: ProfileView }
  'PUT superagents/:id/avatar': { body: { avatarId: string | null }; response: { id: string; sessionId: string; avatarId: string | null } }
  'GET superagents/:id/skills/:name': { response: { name: string; content: string } }
  'POST superagents': {
    body: { id?: string; name: string; layer?: SuperagentLayer; level?: number; roleKind?: ResidentRoleKind;
      toolPolicy?: ResidentToolPolicy; parentSessionId?: string; triggers?: ResidentTriggerRule[]; joinAllHands?: boolean;
      sessionCapabilities?: SessionCapabilities;
      capabilities?: string[]; persona?: string; skills?: string[]; directory?: string; workspaceId?: string; host?: string;
      repository?: string; feishuCli?: string;
      acpRoleId?: string; companionRoleId?: string; avatarId?: string; agentPreset?: string; model?: RoleModel }
    response: { id: string; sessionId?: string; agentPreset?: string }
  }
  'POST superagents/promote': {
    body: {
      sourceSessionId: string
      /** Promotion mode: deterministic memory inheritance (defaults to `'inherit'`). */
      mode?: 'inherit'
      targetSuperagentId?: string
      id?: string
      name?: string
      layer?: SuperagentLayer
      level?: number
      roleKind?: ResidentRoleKind
      toolPolicy?: ResidentToolPolicy
      parentSessionId?: string
      triggers?: ResidentTriggerRule[]
      joinAllHands?: boolean
      skills?: string[]
      sessionCapabilities?: SessionCapabilities
      capabilities?: string[]
      persona?: string
      directory?: string
      workspaceId?: string
      host?: string
      repository?: string
      feishuCli?: string
      acpRoleId?: string
      companionRoleId?: string
      agentPreset?: string
      model?: RoleModel
      atSeq?: number
    }
    response: {
      id: string
      sessionId: string
      sourceSessionId: string
      mode: 'inherit'
      merged?: boolean
      archived?: boolean
      agentPreset?: string
      memoryFilePath?: string
      workbenchRotated?: boolean
      workbenchResult?: WorkbenchSessionRotateResult
      directory?: string
      workspaceId?: string
      host?: string
    }
  }
  'POST superagents/:id': {
    body: { name?: string; resident?: boolean; layer?: SuperagentLayer; level?: number; roleKind?: ResidentRoleKind | null;
      toolPolicy?: ResidentToolPolicy | null; parentSessionId?: string | null; triggers?: ResidentTriggerRule[] | null;
      joinAllHands?: boolean; sessionCapabilities?: SessionCapabilities | null;
      capabilities?: string[] | null; persona?: string | null; skills?: string[] | null; directory?: string | null;
      workspaceId?: string | null; host?: string | null; repository?: string | null;
      feishuCli?: string | null; acpRoleId?: string | null; companionRoleId?: string | null; sessionId?: string | null;
      agentPreset?: string | null; avatarId?: string | null; disabled?: boolean }
    response: { id: string }
  }
  'PATCH superagents/:id': {
    body: { name?: string; resident?: boolean; layer?: SuperagentLayer; level?: number; roleKind?: ResidentRoleKind | null;
      toolPolicy?: ResidentToolPolicy | null; parentSessionId?: string | null; triggers?: ResidentTriggerRule[] | null;
      joinAllHands?: boolean; sessionCapabilities?: SessionCapabilities | null;
      capabilities?: string[] | null; persona?: string | null; skills?: string[] | null; directory?: string | null;
      workspaceId?: string | null; host?: string | null; repository?: string | null;
      feishuCli?: string | null; acpRoleId?: string | null; companionRoleId?: string | null; sessionId?: string | null;
      agentPreset?: string | null; avatarId?: string | null; disabled?: boolean }
    response: { id: string }
  }
  'POST superagents/:id/rotate-session': {
    body: {
      agentPreset?: string
      model?: RoleModel
      reason?: string
      clientRequestId?: string
      handoffMode?: RotateHandoffMode
    }
    response: RotateSessionResult
  }
  'PUT sessions/:sessionId/resident': {
    body: {
      /** Promotion mode: deterministic memory inheritance (defaults to `'inherit'`). */
      mode?: 'inherit'
      atSeq?: number
      name?: string
      layer?: SuperagentLayer
      level?: number
      roleKind?: ResidentRoleKind
      directory?: string | null
      workspaceId?: string | null
      host?: string | null
      parentSessionId?: string | null
      toolPolicy?: ResidentToolPolicy | null
      triggers?: ResidentTriggerRule[] | null
      joinAllHands?: boolean
      persona?: string | null
      capabilities?: string[] | null
      skills?: string[] | null
      repository?: string | null
      feishuCli?: string | null
      acpRoleId?: string | null
      avatarId?: string | null
      sessionCapabilities?: SessionCapabilities
      agentPreset?: string
      model?: RoleModel
    }
    response: {
      id: string
      sessionId: string
      sourceSessionId: string
      mode: 'inherit'
      resident: true
      merged?: boolean
      archived?: boolean
      agentPreset?: string
      memoryFilePath?: string
      workbenchRotated?: boolean
      workbenchResult?: WorkbenchSessionRotateResult
      directory?: string
      workspaceId?: string
      host?: string
    }
  }
  'DELETE sessions/:sessionId/resident': {
    response: { id: string; sessionId: string; resident: false }
  }
  'POST sessions/:sessionId/trigger': {
    body: {
      action?: ResidentTriggerAction
      context?: Record<string, unknown>
      prompt?: string
    }
    response: { ok: true; triggerId: string; targetSuperagentId: string; targetSessionId: string; action: ResidentTriggerAction; mode: 'queue'; at: string }
  }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET tool-catalog': { response: ToolCatalogSnapshot }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
  /** Tree, active and archived residents, and the last 1ACP activity projection. */
  'GET workspace-roster': { response: WorkspaceRosterView }
  'POST workspace-roster/activate': {
    body: { path: string }
    response: { id: string; name: string; status: 'active'; cwd?: string; updatedAt?: string }
  }
  'GET workspace-decisions': { response: WorkspaceDecisionsView }
  'POST workspace-decisions/:id': {
    body: { choice: 'promote' | 'stage1-template' | 'ignore'; silenceMs?: number; note?: string; agentPreset?: string; model?: RoleModel }
    response: WorkspaceDecisionResult
  }
  'GET workspace-signals': { response: { signals: Array<{ id: string; kind: string; cwd: string; status: string; atomicTaskId?: string }> } }
  'POST workspace-signals/:id': { body: { action: 'confirm' | 'dismiss' }; response: { id: string; action: 'confirm' | 'dismiss' } }
  'POST workspace-cards/:id': { body: { summary: string; currentFocus: string }; response: { summary: string; currentFocus: string; updatedAt: string } }
  'POST workspace-consolidation': { body: { superagentId: string; facts?: string[]; templateProposal?: string }; response: { facts: string[]; proposal?: string } }
}
/**
 * Room routes are implemented by the host alongside `Api`. They stay a separate contract because EventSource streaming is not
 * a JSON `Api` operation, while the panel's typed fake server only needs to implement the JSON management surface.
 */
export interface RoomApi {
  'GET rooms/:roomId': { query?: { sessionId?: string }; response: RoomSnapshotView }
  'GET rooms/:roomId/messages': { query?: { after?: number; before?: number; limit?: number; sessionId?: string }; response: { messages: RoomMessageView[] } }
  'POST rooms/:roomId/posts': { query?: { sessionId?: string }; body: { text: string; messageId?: string; topicId?: string; topicTitle?: string }; response: RoomMessageView }
  'PUT rooms/:roomId/topics/:topicId': { query?: { sessionId?: string }; body: { title: string | null }; response: { roomId: string; topicId: string; meta: RoomTopicMeta | null } }
}

type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api | keyof RoomApi> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
