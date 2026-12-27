/**
 * Typed fake management API server for panel tests. Implements every route in `src/app/api.ts` and records any
 * undeclared query parameter or body mismatch in `server.misuse`, which `usePanelServer` asserts is empty after each test.
 */
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { z } from 'zod'
import type { ConfigForm, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { Api, ApiResponse, LocalWorkspaceRow, RoomMessageView, RoomSnapshotView, RoomTopicMeta, RouteParams, ToolCatalogSnapshot } from '../../src/app/api.ts'
import { DEFAULT_ONEAGENTS_TOOL_CATALOG } from '../../src/app/tool-catalog.ts'
import type { WorkbenchApprovalItem, WorkbenchTaskDetail, WorkbenchTaskSummary } from '../../src/app/workbench-client.ts'
import { SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInPart, builtInParts, composePrompt, composeSkill, defaultPrompts,
  environmentSection, policySection, promptParts } from '../../src/app/prompts.ts'
import type { DroppedReply, HistoryView, Problem, PromptsView, ReviewRow, SetupView, SourceStatusRow, SourceView, StateView, ThreadPageView,
  ThreadRow, TicketPageView,
  TicketRow, TicketStage,
  TriggerRow } from '../../src/client/api.ts'
import { SETUP_FIELDS } from '../../src/deployment.ts'
import { EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema } from '../../src/policy.ts'
import { SetupError, type SetupCode } from '../../src/setup.ts'
import { feishuChannel } from '../../src/sources/feishu-trigger.ts'
import { githubChannel } from '../../src/sources/github-trigger.ts'
import { feishuKind } from '../../src/sources/feishu.ts'
import { githubKind } from '../../src/sources/github.ts'
import type { Health } from '../../src/sources/host.ts'
import type { SourceKind } from '../../src/sources/kind.ts'
import { testDeployment } from './deployment.ts'

export const MEMBER = 'ou_alice'
const ALLOWED: Record<string, { id: string; name?: string }[]> = { feishu: [{ id: MEMBER, name: 'Alice' }], github: [{ id: 'alice' }] }
type Actor = TriggerRow['actor']
/** Resolve an actor display label using the fixture policy's allowed list or the source kind's unnamed fallback. */
export function actor(source: string, id: string, human = true): Actor {
  if (!id) return { source, id }
  const entry = ALLOWED[source]?.find(item => item.id.toLowerCase() === id.toLowerCase())
  const unnamed = source === 'feishu' ? feishuKind.policy?.unnamed : undefined
  const name = entry ? entry.name || entry.id : unnamed ? undefined : id
  return { source, id, name: name ? { zh: name, en: name } : human ? unnamed!.person : unnamed!.bot }
}
type TicketFields = Omit<TicketRow, 'stage' | 'action'>
const TICKET = {
  id: 't1', title: '修复回归', state: 'open', actions: { retry: false, stop: true }, strength: 'explicit', ended: undefined,
  attention: undefined, assignments: 1, inputs: 2, undelivered: 0, deliveryError: undefined, sessionId: 'worker-t1', directory: '/w/t1',
  reportSummary: 'working on it', summary: '修复回归', delegation: undefined, createdAt: '2026-09-22T00:00:00Z', updatedAt: '2026-09-23T00:00:00Z',
  threads: [{ key: 'github:42', source: 'github', title: '#42 Fix login', url: 'https://github.com/acme/widgets/pull/42',
    facts: { number: { value: '#42' }, ci: { label: { zh: 'CI 失败', en: 'CI failed' }, value: '1', problem: true } } }],
} satisfies TicketFields
export const ticketSummary = (fields: Partial<TicketFields> = {}, stage: TicketStage = { stage: 'working' }): TicketRow =>
  ({ ...TICKET, summary: fields.title ?? TICKET.summary, ...fields, ...stage }) as TicketRow
export const threadSummary = (fields: Partial<ThreadRow> = {}): ThreadRow => ({
  key: 'feishu:oc_1:om_root', source: 'feishu', title: '这个文案好奇怪', stage: 'subscribed', latest: undefined, lastAt: '2026-09-23T00:00:00Z',
  createdAt: '2026-09-22T00:00:00Z', subscriptions: 1, tickets: [{ id: 't1', title: '修复回归', state: 'open' }], evaluating: undefined,
  pending: 0, pollError: undefined, url: undefined, facts: { chat: { value: '团队群' } }, ...fields,
})
/** A team summary for the panel's team tab. */
export const TEAM_SUMMARY = { id: 'team1', name: '文案团队', kind: 'group' as const, leadId: 'lead',
  members: [{ id: 'lead', name: 'Lead', role: 'specialist', sessionId: 'superagent-lead' },
    { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer', directory: '/Users/scott/projects/copy' },
    { id: 'a', name: 'Researcher', role: 'specialist', sessionId: 'superagent-a' }],
  roomId: 'room-team1' }
/** The team list the panel's team tab reads. */
export const teamListView = (): ApiResponse<'GET teams'> => ({ teams: [TEAM_SUMMARY] })
/** One team's organization detail; room history is served by the room routes. */
export const teamDetailView = (id = 'team1'): ApiResponse<'GET teams/:id'> => ({ team: { ...TEAM_SUMMARY, id } })
/** The durable room behind the default group, with discussion-only messages and Session-based membership. */
export const roomSnapshotView = (roomId = 'room-team1'): RoomSnapshotView => ({
  roomId, title: '文案团队', createdAt: '2026-09-23T00:00:00Z', createdBySessionId: 'superagent-lead',
  maxAutoHops: 3, autoHops: 0, memberCount: 4,
  members: [{ kind: 'person', name: 'You' },
    { kind: 'session', sessionId: 'superagent-lead', superagentId: 'lead', name: 'Lead', role: 'specialist' },
    { kind: 'session', sessionId: 'superagent-writer', superagentId: 'writer', name: 'Writer', role: 'specialist' },
    { kind: 'session', sessionId: 'superagent-a', superagentId: 'a', name: 'Researcher', role: 'specialist' }],
  messages: [
    { messageId: 'm1', seq: 1, roomId, sender: { kind: 'session', sessionId: 'superagent-lead', superagentId: 'lead', name: 'Lead' },
      text: '分一下工', createdAt: '2026-09-23T00:00:00Z' },
    { messageId: 'm2', seq: 2, roomId, sender: { kind: 'session', sessionId: 'superagent-writer', superagentId: 'writer', name: 'Writer' },
      text: '已开工', createdAt: '2026-09-23T00:01:00Z' },
  ],
  viewer: { kind: 'person', name: 'You' }, processRequests: [],
  topics: {},
})
/** A gateway-only room with no local Team: the panel shells it from `GET rooms` and reads its live state from room routes. */
export const gatewayRoomSnapshotView = (roomId = 'room-gw', title = 'Gateway 群'): RoomSnapshotView => ({
  ...roomSnapshotView(roomId), title, createdBySessionId: 'superagent-lead',
})
type TriggerFields = Partial<Omit<TriggerRow, 'disposition' | 'actions'>> & { disposition?: Partial<TriggerRow['disposition']> }
/** Build a trigger row on the default thread and compute `actions.requeue` using the host's eligibility rules. */
export function trigger(id: string, at: string, { disposition, ...fields }: TriggerFields = {}): TriggerRow {
  const row = { id, source: 'feishu', actor: actor('feishu', MEMBER), human: true, at, text: `message ${id}`, preview: `message ${id}`,
    url: undefined, threads: ['feishu:oc_1:om_root'], ...fields,
    disposition: { queued: false, evaluating: false, delivered: false, filtered: undefined, fanout: [], handbacks: [], decision: undefined,
      ...disposition } }
  return { ...row, actions: { requeue: requeueable(row) } }
}
const requeueable = ({ human, disposition: d }: Pick<TriggerRow, 'human' | 'disposition'>) => human && !d.queued && !d.evaluating
  && (!!d.filtered || d.decision?.outcome === 'unavailable' || d.delivered || (d.fanout.length > 0 && !d.decision))
type SearchItem = ApiResponse<'GET search'>['items'][number]
export function found(id: string, at: string, { threadTitle, filtered,
  ...fields }: TriggerFields & { threadTitle?: string; filtered?: string } = {}): SearchItem {
  const { text: _text, ...result } = trigger(id, at, fields)
  return filtered === undefined ? { ...result, threadTitle } : { ...result, threadTitle: undefined, filtered }
}
export const promptVersion = (revision: number, config: PromptsView['current']['config']): PromptsView['current'] =>
  ({ revision, previousRevision: revision ? revision - 1 : null, savedAt: '', source: 'panel', config })
/** Build a dropped outbound reply fixture (`feishu` replies to `oc_1`/`om_root`; `github` comments on PR #42). */
export const droppedReply = (id: string, hoursAgo: number, source: 'feishu' | 'github', reason: DroppedReply['dropped']['reason'],
  { ticket, thread }: { ticket?: DroppedReply['ticket']; thread?: false } = {}): DroppedReply => ({
  id, preview: `Reply ${id}`, kind: 'reply',
  channel: source === 'feishu' ? feishuChannel('oc_1', 'om_root') : githubChannel(42),
  dropped: { at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(), reason }, ...ticket ? { ticket } : {},
  ...thread === false ? {} : { thread: source === 'feishu' ? 'feishu:oc_1:om_root' : 'github:42' },
})
const dayAgo = () => new Date(Date.now() - 86_400_000).toISOString()
export const problemOf = (code: SetupCode, values: Record<string, string> = {}) => new SetupError(code, values).problem
// The kinds' configurations differ, and the fake reads them only as the records the views carry.
const KINDS = [feishuKind, githubKind] as unknown as SourceKind[]
export const MACHINE = { stateDir: '/srv/dsh-superagent', promptMaxChars: 100000, admissionContextMaxPages: 10,
  admissionContextTimeoutMs: 15000 }

type Settings = ReturnType<typeof SettingsSchema.parse>
export interface PanelServer {
  joined?: Record<string, string>; joining?: Record<string, string>
  joinError?: string
  settings: Settings; revisions: Record<string, number>
  prompts: PromptsView
  tickets: { open: TicketRow[]; ended: TicketRow[] }; ticketDetails: Record<string, TicketPageView>
  threads: ThreadRow[]
  teams: ApiResponse<'GET teams'>; teamDetails: Record<string, ApiResponse<'GET teams/:id'>>
  /** Membership-scoped room index served by `GET rooms`, including gateway-only rooms. */
  roomList: ApiResponse<'GET rooms'>
  /** Optional unread summary override served by `GET rooms/unread`. */
  roomUnread?: ApiResponse<'GET rooms/unread'>
  /** Durable room snapshots and history read by the room-live hook and POST route. */
  rooms: Record<string, RoomSnapshotView>
  superagents: ApiResponse<'GET superagents'>
  /** A superagent's own files, keyed by its id, so a profile read and its save see the same one. */
  profiles: Record<string, ApiResponse<'GET superagents/:id/profile'>>
  threadPages: (key: string, query: { before?: string; around?: string }) => ThreadPageView | undefined
  person: TicketRow[]; search: Pick<ApiResponse<'GET search'>, 'items' | 'threads'>; history: HistoryView
  reviews: ReviewRow[]
  requests: { path: string; method: string; body?: unknown }[]
  /** Requests with undeclared query params or invalid body presence; asserted empty after each test. */
  misuse: string[]
  queued: Set<string>
  searching?: (query: string) => Promise<void>
  setup: SetupView
  health: Record<string, Health>
  /** When true, all API requests return an empty 404 to simulate the host plugin being stopped. */
  down: boolean
  /** Count of responses not yet consumed by the client. */
  pending: number
  /** Every `POST superagents/promote` body the panel sent, with the Session the fake host minted for it. */
  promoted: (Record<string, unknown> & { id: string; sessionId: string })[]
  form?: ConfigForm<Record<string, unknown>> | undefined
  opened: string[]
  /** Gateway base the state view advertises, used for Workbench links. */
  a2aWorkbenchUrl?: string
  /** Every answer the panel relayed to `POST a2a/tasks/:sourceJobId/requests/:requestId/answer`. */
  answers: { sourceJobId: string; requestId: string; body: Record<string, unknown> }[]
  /** The live A2A tasks and approvals the Workbench routes project. */
  a2aTasks: WorkbenchTaskSummary[]
  a2aApprovals: WorkbenchApprovalItem[]
  /** Full task views by job id, for the inline A2A job detail. */
  a2aTaskDetails: Record<string, WorkbenchTaskDetail>
  /** When true, the next answer reports the request as already decided in the Workbench. */
  alreadyDecided: boolean
  /** Stage 2 workspace roster. Absent means the route is not mounted yet (the panel falls back). */
  workspaceRoster?: { tree: { nodes: Record<string, unknown>[] }; active: Record<string, unknown>[]; archived: Record<string, unknown>[]; activity?: Record<string, unknown> }
  /** Stage 2 pending workspace decisions. Absent means the route is not mounted yet. */
  workspaceDecisions?: { decisions: (Record<string, unknown> & { id: string })[] }
  /** Optional capability-pack tool catalog override for `GET tool-catalog`. */
  toolCatalog?: ToolCatalogSnapshot
  /** Optional local DSH workspaces override for `GET workspaces`. */
  workspaces?: LocalWorkspaceRow[]
  dropped: DroppedReply[]
  failing: Extract<Problem, { kind: 'outgoing' }>['outgoing'][]
}
export let server: PanelServer

function resolved() {
  const accounts = server.setup.accounts
  return accounts ? testDeployment({ repository: accounts.repository, github: { cli: '/bin/false', login: accounts.agent, noreply: '' },
    ...accounts.feishu ? { feishu: { cli: '/bin/false', ...accounts.feishu } } : { feishu: undefined } }) : undefined
}
/** Default source health: paused during setup; Feishu defaults to `socket closed` unless overridden or paused by setup. */
function healthOf(name: string): Health {
  if (server.setup.problem) return { state: 'paused', detail: 'Waiting for setup', code: 'setupPending' }
  if (server.health[name]) return server.health[name]
  if (name !== 'feishu') return { state: 'ready', detail: '' }
  return server.setup.feishuProblem ? { state: 'paused', detail: server.setup.feishuProblem.detail } : { state: 'error',
    detail: 'socket closed' }
}
const problemOf_ = (id: string) => [server.setup.problem, server.setup.feishuProblem].find(item => item?.place === id) ?? undefined
function sourceSettings(): SourceView[] {
  return KINDS.map(kind => {
    const config = kind.schema.parse(server.settings.sources[kind.kind]?.config ?? {})
    const problem = problemOf_(kind.kind)
    const { admission: _admission, ...part } = server.settings.policy.sources[kind.kind] ?? { allowed: [], admission: {} }
    const sync = kind.policy?.sync && { label: kind.policy.sync.label, ready: kind.policy.sync.ready(kind.policy.schema.parse(part)),
      health: server.health[`sync:${kind.kind}`] }
    const policy = kind.policy && { fields: kind.policy.fields, explicit: kind.policy.explicit, ...kind.policy.rows
      ? { rows: kind.policy.rows(config) } : {}, ...sync ? { sync } : {} }
    return { id: kind.kind, kind: kind.kind, title: kind.title, description: kind.description, installed: true,
      value: { enabled: server.settings.sources[kind.kind]?.enabled ?? true, config },
        revision: server.revisions[`source:${kind.kind}`] ?? 0,
      restarts: SETUP_FIELDS[kind.kind] ?? [], fields: kind.fields, facts: kind.facts?.(resolved()) ?? {},
      labels: kind.kind === 'feishu' ? { oc_team: '团队群', oc_other: '另一个群', ...server.joined } : {}, ...problem ? { problem } : {},
      ...policy ? { policy } : {} }
  })
}
function sourceStatuses(): SourceStatusRow[] {
  return KINDS.map(kind => {
    const enabled = server.settings.sources[kind.kind]?.enabled ?? true
    const health = kind.health.map(name => ({ name, ...healthOf(name) }))
    const problem = problemOf_(kind.kind)
    const state = !enabled ? 'off' : problem || health.some(item => item.state === 'error') ? 'error' : server.setup.problem ? 'setup'
      : health.some(item => item.state === 'starting') ? 'starting' : health.some(item => item.state === 'paused') ? 'paused' : 'ready'
    const feishu = kind.kind === 'feishu'
    return { id: kind.kind, title: kind.title, installed: true, enabled, state, health, ...problem ? { problem } : {},
      stats: { received: feishu ? 12 : 0, filtered: feishu ? 2 : 0, lastAt: '2026-09-23T00:00:00Z' },
      filtered: feishu ? [] : [{ id: 'e9', at: '2026-09-23T00:02:00Z', actor: actor('github', 'someone'), preview: 'looks wrong',
        reason: { code: 'source_disabled' } }],
      dropped: server.dropped.filter(item => item.channel.source === kind.kind && item.dropped.at >= dayAgo()) }
  })
}
const stateView = (): StateView => ({
  setup: server.setup, load: { running: server.setup.problem ? 0 : 2, queued: 0, a2aRunning: 0, maxWorkers: server.settings.executor.maxWorkers },
  masterId: 'master', businessSessionId: 'superagent-alice',
  paused: server.settings.paused, superagents: server.superagents.superagents, a2aWorkbenchUrl: server.a2aWorkbenchUrl,
  // The panel does not read health; the service script does.
  health: {},
})
const settingsView = (): ApiResponse<'GET settings'> => ({
  policyVersion: 'abcdef1234567890',
  blocks: { policy: { value: server.settings.policy, revision: server.revisions.policy ?? 0 },
    eval: { value: server.settings.eval, revision: server.revisions.eval ?? 0 },
    executor: { value: server.settings.executor, revision: server.revisions.executor ?? 0 } },
  sources: sourceSettings(),
  environment: { root: '/srv/dsh-superagent/work', variables: [
    { owner: 'executor', enabled: true, variables: [{ key: 'DSH_SUPERAGENT_DIR', description: { zh: '工单的执行目录',
      en: 'The ticket directory' } },
      { key: 'DSH_SUPERAGENT_NAME', description: { zh: '工单短名', en: 'Short name' } }] },
    { owner: 'github', enabled: false, variables: [{ key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '仓库',
      en: 'Repository' } }] }] },
})
const overviewView = (): ApiResponse<'GET overview'> => {
  const { problem, feishuProblem } = server.setup
  const setup = problem ?? feishuProblem
  return {
    problems: [...setup ? [{ kind: 'setup' as const, ...setup }] : [],
      ...KINDS.some(kind => server.settings.sources[kind.kind]?.enabled !== false) ? [] : [{ kind: 'no-source' as const }],
      ...feishuProblem || server.settings.sources.feishu?.enabled === false ? [] : [{ kind: 'source-error' as const, source: { id: 'feishu',
        title: { zh: '飞书', en: 'Feishu' },
        health: { name: 'feishu', state: 'error' as const, detail: 'socket closed' } } }],
      ...server.threads.filter(thread => thread.evaluating && thread.evaluating.deadline < new Date().toISOString())
        .map(thread => ({ kind: 'eval-overdue' as const, thread })),
      { kind: 'eval-unavailable' as const, decisionId: 'u1', thread: threadSummary(), reason: [{ code: 'timeout' }], triggerId: 'e3' },
      ...server.settings.paused ? [{ kind: 'executor-paused' as const }] : [],
      // As on the host, every entry in error that is not a Source's own, a Policy sync, or the individually listed unavailable Evals is a runtime-error.
      ...Object.entries(server.health).filter(([name, item]) => item.state === 'error' && !KINDS.some(kind => kind.health.includes(name))
        && !name.startsWith('sync:') && name !== 'evals')
        .map(([name, item]) => ({ kind: 'runtime-error' as const, name, detail: item.detail })),
      ...Object.values(server.settings.policy.sources).some(part => part.allowed.length) ? [] : [{ kind: 'no-allowed' as const }],
      ...server.failing.map(outgoing => ({ kind: 'outgoing' as const, outgoing }))],
    person: server.person, executor: { running: 2, queued: 0, a2aRunning: 0, maxWorkers: server.settings.executor.maxWorkers, idle: 1 },
    flow: { received: 12, filtered: 2, triggers: 10, judged: 5, accepted: 1, evaluating: 0,
      dropped: server.dropped.filter(item => item.dropped.at >= dayAgo()).length },
    policyVersion: 'abcdef1234567890',
  }
}
export const acceptDecision = (): NonNullable<TicketPageView['decision']> => ({ id: 'd1', kind: 'accept', outcome: 'accept',
  reason: [{ code: 'explicitRouted' }], at: '2026-09-22T00:00:00Z', strength: 'explicit', ticketId: undefined,
  triggerIds: ['e1'], thread: 'feishu:oc_1:om_root', rules: [], preview: '@bot 修一下', ticketTitle: undefined })
const ticketDetail = (): TicketPageView => ({
  ...ticketSummary(), paused: false, decision: acceptDecision(), threads: [threadSummary()],
  mandate: { strength: 'explicit', policyVersion: 'abcdef1234567890', basis: { via: 'addressed', sender: 'Alice', addressed: 'mention' },
    actor: actor('feishu', MEMBER), scope: '修复登录页回归' },
  basis: { facts: [{ name: 'sender', value: 'Alice' }, { name: 'addressed', value: 'mention' }], legacy: false },
  environment: [{ key: 'DSH_SUPERAGENT_DIR', value: '/w/t1', description: { zh: '执行目录', en: 'Directory' }, owner: 'executor' },
    { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', value: '', description: { zh: '编号', en: 'Number' }, owner: 'github' }],
  channels: [{ source: 'feishu', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', label: { zh: '飞书消息',
    en: 'Feishu message' } },
    { source: 'github', url: 'https://github.com/acme/widgets/issues/42', label: { zh: 'GitHub #42', en: 'GitHub #42' } }],
  assignments: [{ id: 'a1', state: 'running', createdAt: '2026-09-22T00:00:00Z',
    startedAt: '2026-09-22T00:01:00Z',
    report: { state: 'progress', summary: 'working', at: '2026-09-22T00:02:00Z' } }],
  inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'e2', at: '2026-09-22T00:03:00Z', delivered: false,
    trigger: { id: 'e2', actor: actor('feishu', MEMBER), human: true, preview: '顺便改标题', thread: 'feishu:oc_1:om_root' } },
  { id: 'i2', kind: 'policy-changed', at: '2026-09-22T00:04:00Z', delivered: true, from: 'aaaaaaaaaaaaaaaa', to: 'bbbbbbbbbbbbbbbb' }],
  reviews: [],
})
function threadPage(key: string, { before, around }: { before?: string; around?: string }): ThreadPageView | undefined {
  if (key !== threadSummary().key) return undefined
  const base = { ...threadSummary(), tickets: [ticketSummary()], correlated: [{ key: 'github:42', title: 'PR 42' }], decisions: [],
    url: 'https://example.test/thread', context: [] }
  const decision = { id: 'd1', outcome: 'accept' as const, reason: [{ code: 'said', values: { text: 'x' } }], ticketId: 't1' }
  if (before === 'cursor-1' || around === 'e1') return { ...base, timeline: [trigger('e1', '2026-09-20T00:00:00Z',
    { disposition: { decision } })], earlier: null }
  return { ...base, earlier: 'cursor-1', timeline: [trigger('e3', '2026-09-23T00:00:00Z', { disposition: { fanout: ['t1'] } }),
    trigger('e4', '2026-09-23T00:01:00Z', { disposition: { filtered: { code: 'not_a_member' } } })] }
}
function initial(): PanelServer {
  const settings = SettingsSchema.parse({
    policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }], syncChat: 'oc_team' },
      github: { allowed: [{ id: 'alice' }] } },
      rules: [{ id: 'copy', name: '文案修改', enabled: true, instruction: '修正明确的文案错误' }] },
    sources: { feishu: { enabled: true, config: { cli: 'lark-bot', chats: [{ chatId: 'oc_team', listen: 'mentions' }],
      directMessages: true } },
      github: { enabled: true, config: { repository: 'acme/widgets', cli: 'gh-agent' } } },
    executor: { blockedCommands: ['gh-personal'] },
  })
  const ended = ticketSummary({ id: 't0', title: '旧工单', state: 'ended', actions: { retry: false, stop: false },
    ended: { at: '2026-09-21T00:00:00Z', by: 'human', reason: 'Human asked to stop', outcome: 'stopped' } }, { stage: 'ended' })
  const reply = { source: 'feishu', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', label: { zh: '飞书消息',
    en: 'Feishu message' } }
  const defaults = { revision: 0, previousRevision: null, savedAt: '', source: 'defaults' }
  return {
    health: {}, down: false, pending: 0, promoted: [], opened: [], answers: [], a2aTasks: [], a2aApprovals: [], a2aTaskDetails: {},
    alreadyDecided: false, requests: [], misuse: [],
    queued: new Set(), dropped: [], failing: [], profiles: {},
    setup: { machine: MACHINE, problem: null, feishuProblem: null,
      accounts: { repository: 'acme/widgets', agent: 'agent-bot', feishu: { appId: 'cli_bot', brand: 'feishu', botId: 'ou_bot',
        name: 'Widgets Bot' } } },
    settings, revisions: { policy: 3, eval: 1, executor: 0 },
    prompts: { masterId: 'master', sections: TEAM_SECTIONS, skillName: SKILL_NAME.source, builtin: ['feishu', 'github'],
      skillPrefix: SKILL_PREFIX, revision: 0, current: { ...defaults, config: defaultPrompts() },
      defaults: defaultPrompts(), parts: Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) })),
      defaultChanged: [], revisions: [{ ...defaults, changed: [] }], sessions: [], notificationPending: false, next_offset: null },
    tickets: { open: [ticketSummary()], ended: [ended] }, ticketDetails: { t1: ticketDetail() },
    threads: [threadSummary()], threadPages: threadPage,
    teams: teamListView(), teamDetails: { team1: teamDetailView() },
    roomList: { rooms: [
      { roomId: 'room-team1', title: TEAM_SUMMARY.name, teamId: TEAM_SUMMARY.id, teamName: TEAM_SUMMARY.name, source: 'local' },
      { roomId: 'room-gw', title: 'Gateway 群', createdBySessionId: 'superagent-lead', source: 'gateway' },
    ] },
    rooms: { 'room-team1': roomSnapshotView(), 'room-gw': gatewayRoomSnapshotView() },
    superagents: { superagents: TEAM_SUMMARY.members },
    person: [ticketSummary({ attention: { id: 'q1', question: '需要确认按钮颜色' }, note: { text: '需要确认按钮颜色', error: false }, reply },
      { stage: 'person', action: 'answer' }),
      ticketSummary({ id: 't4', title: '截图工具', actions: { retry: true, stop: true }, sessionId: 'worker-t4',
        summary: 'LlmError: no adapter registered for provider "provider-a"',
        note: { text: 'LlmError: no adapter registered for provider "provider-a"', error: true } }, { stage: 'person', action: 'failed' })],
    search: { items: [], threads: [] }, reviews: [],
    history: { current: 3, policyVersion: 'abcdef1234567890', items: [
      { revision: 4, savedAt: '2026-09-23T00:00:00Z', source: 'panel', policyVersion: '9876543210fedcba', policyChanged: true, notified: [],
        block: 'source:feishu',
        changes: [{ code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_team'] }] },
      { revision: 3, savedAt: '2026-09-22T00:00:00Z', source: 'panel', policyVersion: 'abcdef1234567890', policyChanged: true,
        notified: [{ id: 't1', title: '修复回归' }], block: 'policy',
        changes: [{ code: 'mode', from: 'off', to: 'observe' }, { code: 'sourceField', source: 'feishu', field: 'directMessages',
          from: true, to: false },
          { code: 'sourceRowsAdded', source: 'feishu', field: 'chats', items: ['oc_other', 'oc_new'] }] }] },
  }
}

/** A refusal response carrying the host's HTTP status code and JSON error body. Returned by route handlers when a request is rejected. */
class Refusal { constructor(readonly status: 400 | 404 | 409 | 500, readonly body: Record<string, unknown>) {} }
const refuse = (status: Refusal['status'], error: string, more: Record<string, unknown> = {}) => new Refusal(status, { error, ...more })
type Query<K extends keyof Api> = Api[K] extends { query?: infer Q } ? keyof NonNullable<Q> & string : never
type Body<K extends keyof Api> = Api[K] extends { body: infer B } ? B : undefined
interface Request<K extends keyof Api> { params: RouteParams<K>; query: Partial<Record<Query<K>, string>>; body: Body<K> }
type Answer<K extends keyof Api> = ApiResponse<K> | Refusal
type Route<K extends keyof Api> = { query?: readonly Query<K>[]; answer: (request: Request<K>) => Answer<K> | Promise<Answer<K>> }
  & (Api[K] extends { body: unknown } ? { body: true } : { body?: never })
const page = <T>(items: T[]) => ({ items, total: items.length, next_offset: null })
const ticketOf = (id: string) =>
  [...server.tickets.open, ...server.person, ...server.tickets.ended].find(ticket => ticket.id === id) ?? server.ticketDetails[id]
const SourceSave = z.object({ enabled: z.boolean(), config: z.unknown() })

const ROUTES: { [K in keyof Api]: Route<K> } = {
  'GET state': { answer: stateView },
  'GET overview': { answer: overviewView },
  'GET search': { query: ['q'], answer: async ({ query }) => {
    const q = query.q ?? ''
    await server.searching?.(q)
    return { tickets: [], threads: server.search.threads, items: server.search.items.filter(item => item.preview.includes(q)) }
  } },
  'GET sources': { answer: sourceStatuses },
  'GET settings': { answer: settingsView },
  'POST sources/:id/labels': { answer: () => {
    // Label refresh failures come from the bot CLI and are returned verbatim.
    if (server.joinError) return refuse(500, server.joinError)
    const added = Object.values(server.joining ?? {}); server.joined = { ...server.joined, ...server.joining }; server.joining = undefined
    return { added }
  } },
  'GET threads': { query: ['filter', 'offset', 'limit'], answer: () => page(server.threads) },
  'GET threads/:key': { query: ['limit', 'before', 'around'], answer: ({ params, query }) => {
    const found = server.threadPages(params.key, query)
    if (!found) return refuse(404, 'Thread not found')
    // A Trigger sent to Eval again is queued and cannot be requeued.
    const queued = (item: TriggerRow) => ({ ...item, disposition: { ...item.disposition, queued: true }, actions: { requeue: false } })
    return { ...found, timeline: found.timeline.map(item => server.queued.has(item.id) ? queued(item) : item) }
  } },
  'POST threads/:key/unsubscribe': { answer: ({ params }) => {
    const removed = server.threads.length > 0
    server.threads = []
    return { removed, thread: params.key, context_delivery: 'injected' }
  } },
  'POST triggers/:id/requeue': { answer: ({ params }) => { server.queued.add(params.id); return { queued: true } } },
  'GET decisions': { query: ['kind', 'window', 'offset', 'limit'], answer: ({ query }) =>
    ({ items: query.kind === 'ignore' ? [] : [acceptDecision()], next_offset: null }) },
  'POST decisions/:id/dismiss': { answer: ({ params }) => params.id === 'u1' ? { dismissed: true } : refuse(404,
    'Unavailable Eval not found') },
  'GET reviews': { query: ['verdict', 'window', 'offset', 'limit'], answer: ({ query }) => {
    const since = query.window === '24h' ? dayAgo() : ''
    const rows = server.reviews.filter(row => !query.verdict || query.verdict === 'all' || row.verdict === query.verdict)
      .filter(row => !since || row.at >= since)
    return page(rows)
  } },
  'GET tickets': { query: ['state', 'offset', 'limit', 'superagent', 'executor'], answer: ({ query }) => {
    let rows = server.tickets[query.state === 'ended' ? 'ended' : 'open']
    if (query.superagent) rows = rows.filter(row => row.delegator?.id === query.superagent)
    if (query.executor) rows = rows.filter(row => (row.delegation?.executor ?? 'dsh') === query.executor)
    return page(rows)
  } },
  'GET tickets/:id': { answer: ({ params }) => server.ticketDetails[params.id] ?? refuse(404, 'Ticket not found') },
  'POST tickets/:id/retry': { answer: ({ params }) => {
    const ticket = ticketOf(params.id)
    if (!ticket) return refuse(404, 'Ticket not found')
    return ticket.actions.retry ? { retried: true } : refuse(400, 'Only an open ticket can be retried, and only when its worker last reported failed or blocked and no person has sent a message since, or when delivering an Input to its worker failed',
      { code: 'notRetryable', values: {} })
  } },
  'POST tickets/:id/archive': { body: true, answer: ({ params, body }) => {
    const known = server.superagents.superagents.some(row => row.workers?.some(worker => worker.ticketId === params.id))
    if (!known) return refuse(404, 'Ticket not found')
    server.superagents = { superagents: server.superagents.superagents.map(row => ({ ...row,
      ...row.workers ? { workers: row.workers.map(worker => worker.ticketId === params.id ? { ...worker, archived: body.archived } : worker) } : {} })) }
    return { ticketId: params.id, archived: body.archived }
  } },
  'POST tickets/:id/stop': { answer: ({ params }) => {
    if (!ticketOf(params.id)) return refuse(404, 'Ticket not found')
    server.tickets.open = []; server.person = server.person.filter(ticket => ticket.id !== params.id)
    return { stopped: true }
  } },
  'GET a2a/tasks': { query: ['originSessionId', 'originSessionIds', 'filter', 'limit', 'offset'], answer: ({ query }) => {
    const ids = (query.originSessionIds ?? query.originSessionId ?? '').split(',').map(item => item.trim()).filter(Boolean)
    const tasks = ids.length ? server.a2aTasks.filter(task => !task.originSessionId || ids.includes(task.originSessionId)) : server.a2aTasks
    return { tasks, total: tasks.length }
  } },
  'GET a2a/tasks/:jobId': { answer: ({ params }) => server.a2aTaskDetails[params.jobId] ?? refuse(404, 'A2A task not found') },
  'POST a2a/tasks/:jobId/continue': { body: true, answer: ({ params, body }) => {
    const existing = server.a2aTaskDetails[params.jobId]
      ?? server.a2aTasks.find(task => task.jobId === params.jobId)
    if (!existing) return refuse(404, 'A2A task not found')
    const updated: WorkbenchTaskDetail = {
      ...existing,
      executionStatus: 'working',
      dismissed: undefined,
      resultSummary: body.prompt,
    }
    server.a2aTaskDetails[params.jobId] = updated
    server.a2aTasks = server.a2aTasks.map(task => task.jobId === params.jobId
      ? { ...task, executionStatus: 'working', dismissed: undefined }
      : task)
    return updated
  } },
  'POST a2a/tasks/:jobId/cancel': { body: true, answer: ({ params }) => {
    server.a2aTasks = server.a2aTasks.map(task => task.jobId === params.jobId ? { ...task, dismissed: true } : task)
    if (server.a2aTaskDetails[params.jobId]) {
      server.a2aTaskDetails[params.jobId] = { ...server.a2aTaskDetails[params.jobId]!, dismissed: true }
    }
    return { ok: true as const, jobId: params.jobId, dismissed: true as const }
  } },
  'GET a2a/approvals': { query: ['originSessionId', 'originSessionIds', 'summary'], answer: () => ({
    items: server.a2aApprovals, total: server.a2aApprovals.length }) },
  'POST a2a/tasks/:sourceJobId/requests/:requestId/answer': { body: true, answer: ({ params, body }) => {
    server.answers.push({ sourceJobId: params.sourceJobId, requestId: params.requestId, body })
    return { ok: true as const, requestId: params.requestId, alreadyDecided: server.alreadyDecided }
  } },
  'GET teams': { answer: () => server.teams },
  'GET rooms': { query: ['sessionId'], answer: () => server.roomList },
  'GET rooms/unread': { query: ['sessionId'], answer: () => server.roomUnread ?? { rooms: [] } },
  'GET teams/:id': { answer: ({ params }) => server.teamDetails[params.id] ?? refuse(404, 'Team not found') },
  'POST teams/:id/close': { body: true, answer: ({ params, body }) => {
    const detail = server.teamDetails[params.id]
    if (!detail) return refuse(404, 'Team not found')
    server.teamDetails[params.id] = { ...detail, team: { ...detail.team,
      closed: { at: '2026-09-23T00:02:00Z', by: detail.team.leadId ?? '', summary: body.summary } } }
    server.teams = { teams: server.teams.teams.map(team => team.id === params.id ? { ...team,
      closed: { at: '2026-09-23T00:02:00Z', by: detail.team.leadId ?? '', summary: body.summary } } : team) }
    return { closed: true }
  } },
  'POST teams/:id/owner': { body: true, answer: ({ params, body }) => {
    const detail = server.teamDetails[params.id]
    if (!detail) return refuse(404, 'Team not found')
    server.teamDetails[params.id] = { ...detail, team: { ...detail.team, leadId: body.owner_id } }
    server.teams = { teams: server.teams.teams.map(team => team.id === params.id ? { ...team, leadId: body.owner_id } : team) }
    return { owner_id: body.owner_id }
  } },
  'POST teams/:id/message': { body: true, answer: ({ params, body }) => server.teamDetails[params.id]
    ? { message_id: `m-${params.id}`, woke: body.at ?? [] } : refuse(404, 'Team not found') },
  'GET teams/:id/messages': { answer: ({ params }) => {
    const detail = server.teamDetails[params.id]
    if (!detail) return refuse(404, 'Team not found')
    const room = detail.team.roomId ? server.rooms[detail.team.roomId] : undefined
    return { messages: (room?.messages ?? []).map(message => ({ id: message.messageId,
      from: message.sender.superagentId ?? (message.sender.kind === 'person' ? 'me' : message.sender.sessionId ?? 'unknown'),
      fromName: message.sender.name ?? 'You', text: message.text, at: message.createdAt, kind: 'discussion' as const,
      ...message.mentions?.length ? { mentions: message.mentions } : {} })) }
  } },
  'POST teams/:id/pause': { body: true, answer: ({ params, body }) => server.teamDetails[params.id]
    ? { paused: body.paused } : refuse(404, 'Team not found') },
  'POST teams': { body: true, answer: ({ body }) => {
    const id = `team-${server.teams.teams.length + 1}`
    const members = body.member_ids.map(memberId => server.superagents.superagents.find(row => row.id === memberId)
      ?? { id: memberId, name: memberId, role: 'specialist', sessionId: `superagent-${memberId}` })
    const summary = { id, name: body.name, kind: body.kind ?? 'group', members, ...body.lead_id ? { leadId: body.lead_id } : {},
      roomId: `room-${id}` }
    server.teams = { teams: [...server.teams.teams, summary] }
    server.teamDetails[id] = { team: summary }
    return { team_id: id }
  } },
  'POST events/notify': { body: true, answer: ({ body }) => ({
    deduped: false,
    channel: body.mode === 'group' || body.team_id ? 'group' : 'direct',
    routed: body.team_id || body.at?.length === 1 ? 'direct' : 'fallback',
    ...body.mode !== 'group' && !body.team_id && body.at?.length === 1
      ? { session_id: `superagent-${body.at[0]}` }
      : { team_id: body.team_id ?? 'all-hands' },
    message_id: `m-${body.event_id}`,
    woke: body.at ?? [],
  }) },
  'GET workspaces': { answer: () => ({ workspaces: server.workspaces ?? [] }) },
  'GET superagents': { answer: () => server.superagents },
  'GET superagents/:id/messages': { query: ['after', 'limit'], answer: ({ params }) => {
    const member = server.superagents.superagents.find(row => row.id === params.id)
    if (!member) return refuse(404, 'Superagent not found')
    if (member.role === 'human') return refuse(400, 'Human has no direct agent session')
    return { superagentId: params.id, sessionId: `superagent-${params.id}`, status: 'idle', messages: [] }
  } },
  'POST superagents/:id/direct-room': { answer: ({ params }) => {
    const member = server.superagents.superagents.find(row => row.id === params.id || row.sessionId === params.id)
    if (!member) return refuse(404, 'Superagent not found')
    if (member.role === 'human') return refuse(400, 'Human has no direct room')
    if (member.resident === false || (member.layer ?? 'pm') !== 'pm' || member.roleKind === 'companion') {
      return refuse(400, 'Direct room is only available for resident PMs')
    }
    const roomId = `room-direct-${member.id}`
    const sessionId = member.sessionId || `superagent-${member.id}`
    return { teamId: `direct-${member.id}`, roomId, superagentId: member.id, sessionId, name: member.name }
  } },
  'GET superagents/:id/profile': { answer: ({ params }) => {
    const member = server.superagents.superagents.find(row => row.id === params.id)
    if (!member) return refuse(404, 'Superagent not found')
    return server.profiles[params.id] ?? { id: params.id, name: member.name, directory: `/state/superagents/${params.id}`,
      agentsMd: { path: `/state/superagents/${params.id}/AGENTS.md`, content: `# ${member.name}`, mtime: 1 }, skills: [] }
  } },
  'PUT superagents/:id/agents-md': { body: true, answer: ({ params, body }) => {
    const current = server.profiles[params.id] ?? { id: params.id, name: params.id, directory: `/state/superagents/${params.id}`,
      agentsMd: { path: `/state/superagents/${params.id}/AGENTS.md`, content: '', mtime: 1 }, skills: [] }
    if (body.baseMtime !== (current.agentsMd?.mtime ?? 0)) return refuse(409, 'AGENTS.md changed since it was read')
    server.profiles[params.id] = { ...current, agentsMd: { path: current.agentsMd?.path ?? '', content: body.content, mtime: (current.agentsMd?.mtime ?? 0) + 1 } }
    return server.profiles[params.id]!
  } },
  'PUT superagents/:id/avatar': { body: true, answer: ({ params, body }) => {
    const member = server.superagents.superagents.find(row => row.id === params.id || row.sessionId === params.id)
    if (!member) return refuse(404, 'Superagent not found')
    const nextAvatar = body.avatarId ?? undefined
    server.superagents = { superagents: server.superagents.superagents.map(row => row.id === member.id
      ? { ...row, ...nextAvatar ? { avatarId: nextAvatar } : { avatarId: undefined } }
      : row) }
    return { id: member.id, sessionId: member.sessionId, avatarId: body.avatarId }
  } },
  'GET superagents/:id/skills/:name': { answer: ({ params }) => ({ name: params.name, content: `# ${params.name}` }) },
  'POST superagents': { body: true, answer: ({ body }) => {
    const id = body.id ?? `session-new-${server.superagents.superagents.length + 1}`
    const sessionId = id.startsWith('session-') ? id : `superagent-${id}`
    server.superagents = { superagents: [...server.superagents.superagents, { id, name: body.name, role: 'specialist',
      resident: true,
      sessionId,
      ...body.layer ? { layer: body.layer } : {},
      ...body.roleKind ? { roleKind: body.roleKind } : {},
      ...body.parentSessionId ? { parentSessionId: body.parentSessionId } : {},
      ...body.toolPolicy ? { toolPolicy: body.toolPolicy } : {},
      ...body.triggers ? { triggers: body.triggers } : {},
      ...body.joinAllHands !== undefined ? { joinAllHands: body.joinAllHands } : {},
      ...body.capabilities ? { capabilities: body.capabilities } : {}, ...body.persona ? { persona: body.persona } : {},
      ...body.directory ? { directory: body.directory } : {},
      ...body.workspaceId ? { workspaceId: body.workspaceId } : {},
      ...body.host ? { host: body.host } : {},
      ...body.repository ? { repository: body.repository } : {},
      ...body.feishuCli ? { feishuCli: body.feishuCli } : {},
      ...body.acpRoleId ? { acpRoleId: body.acpRoleId } : {},
      ...body.companionRoleId ? { companionRoleId: body.companionRoleId } : {} }] }
    return { id, sessionId }
  } },
  'POST superagents/promote': { body: true, answer: ({ body }) => {
    if ((body.mode as string | undefined) === 'bind') {
      return refuse(400, 'In-place bind is no longer supported; promotion creates or merges into a superagent Session with memory inheritance.')
    }
    const target = body.targetSuperagentId
      ? server.superagents.superagents.find(row => row.id === body.targetSuperagentId)
      : undefined
    if (body.targetSuperagentId && !target) return refuse(404, `Unknown superagent ${body.targetSuperagentId}`)
    if (!target && !body.id) return refuse(400, 'A promotion needs targetSuperagentId, or id and name for a new superagent')
    const id = target?.id ?? body.id!
    // Existing target preserves its own Session and merges inherited memory; new target mints a clean native Session.
    const sessionId = target
      ? (target.sessionId || `superagent-${target.id}`)
      : `session-promoted-${server.superagents.superagents.length + 1}`
    server.promoted.push({ ...body, id, sessionId })
    server.superagents = { superagents: target
      ? server.superagents.superagents.map(row => row.id === id ? { ...row, resident: true } : row)
      : [...server.superagents.superagents, { id, name: body.name ?? id, role: 'specialist', resident: true, sessionId }] }
    return {
      id,
      sessionId,
      sourceSessionId: body.sourceSessionId,
      mode: 'inherit' as const,
      ...(target ? { merged: true } : {}),
      archived: true,
    }
  } },
  'POST superagents/:id': { body: true, answer: ({ params, body }) => {
    server.superagents = { superagents: server.superagents.superagents.map(member => {
      if (member.id !== params.id) return member
      const next = { ...member, ...body.name !== undefined ? { name: body.name } : {},
        ...body.resident !== undefined ? { resident: body.resident } : {},
        ...body.layer !== undefined ? { layer: body.layer } : {},
        ...body.roleKind !== undefined ? { roleKind: body.roleKind ?? undefined } : {},
        ...body.parentSessionId !== undefined ? { parentSessionId: body.parentSessionId ?? undefined } : {},
        ...body.toolPolicy !== undefined ? { toolPolicy: body.toolPolicy ?? undefined } : {},
        ...body.triggers !== undefined ? { triggers: body.triggers ?? undefined } : {},
        ...body.joinAllHands !== undefined ? { joinAllHands: body.joinAllHands } : {},
        ...body.capabilities !== undefined ? { capabilities: body.capabilities ?? undefined } : {},
        ...body.persona !== undefined ? { persona: body.persona ?? undefined } : {},
        ...body.directory !== undefined ? { directory: body.directory ?? undefined } : {},
        ...body.workspaceId !== undefined ? { workspaceId: body.workspaceId ?? undefined } : {},
        ...body.host !== undefined ? { host: body.host ?? undefined } : {},
        ...body.repository !== undefined ? { repository: body.repository ?? undefined } : {},
        ...body.feishuCli !== undefined ? { feishuCli: body.feishuCli ?? undefined } : {},
        ...body.acpRoleId !== undefined ? { acpRoleId: body.acpRoleId ?? undefined } : {},
        ...body.companionRoleId !== undefined ? { companionRoleId: body.companionRoleId ?? undefined } : {},
        ...body.agentPreset !== undefined ? { agentPreset: body.agentPreset ?? undefined } : {},
        ...body.disabled === undefined ? {} : { disabled: body.disabled ? { at: '2026-09-23T00:00:00Z', by: 'panel' } : undefined } }
      return next
    }) }
    return { id: params.id }
  } },
  'PATCH superagents/:id': { body: true, answer: ({ params, body }) => {
    server.superagents = { superagents: server.superagents.superagents.map(member => {
      if (member.id !== params.id) return member
      return { ...member, ...body.name !== undefined ? { name: body.name } : {},
        ...body.agentPreset !== undefined ? { agentPreset: body.agentPreset ?? undefined } : {} }
    }) }
    return { id: params.id }
  } },
  'POST superagents/:id/rotate-session': { body: true, answer: ({ params, body }) => {
    const member = server.superagents.superagents.find(row => row.id === params.id || row.sessionId === params.id)
    if (!member) return refuse(404, `Unknown superagent ${params.id}`)
    const previousSessionId = member.sessionId || `superagent-${member.id}`
    const nextSessionId = `session-rotated-${server.superagents.superagents.length + 1}`
    const nextPreset = body.agentPreset ?? 'dsh-superagent-superagent'
    const rotatedAt = '2026-12-23T00:00:00.000Z'
    const nextHistory = [
      ...(member.sessionHistory ?? []),
      {
        sessionId: previousSessionId,
        ...(member.agentPreset ? { agentPreset: member.agentPreset } : {}),
        startedAt: rotatedAt,
        rotatedAt,
        ...(body.reason ? { reason: body.reason } : {}),
        archived: true,
      },
    ]
    server.superagents = { superagents: server.superagents.superagents.map(row => row.id === member.id
      ? { ...row, sessionId: nextSessionId, agentPreset: nextPreset, sessionHistory: nextHistory }
      : row) }
    const handoffMode = body.handoffMode ?? 'summary'
    return {
      id: member.id,
      previousSessionId,
      sessionId: nextSessionId,
      ...(member.agentPreset ? { previousAgentPreset: member.agentPreset } : {}),
      agentPreset: nextPreset,
      rotatedAt,
      archived: true,
      memoryFilePath: handoffMode === 'summary' ? `/tmp/tdai-memory/rotated-from-${previousSessionId}.md` : '',
      handoffMode,
      workbenchRotated: true,
      sessionHistory: nextHistory,
    }
  } },
  'PUT sessions/:sessionId/resident': { body: true, answer: ({ params, body }) => {
    if ((body.mode as string | undefined) === 'bind') {
      return refuse(400, 'In-place bind is no longer supported; promotion creates or merges into a superagent Session with memory inheritance.')
    }
    const existing = server.superagents.superagents.find(row => row.id === params.sessionId || row.sessionId === params.sessionId)
    if (existing) {
      const sid = existing.sessionId || existing.id
      server.superagents = { superagents: server.superagents.superagents.map(row => row.id === existing.id
        ? { ...row, resident: true, ...body.name ? { name: body.name } : {}, ...body.layer ? { layer: body.layer } : {},
          ...body.roleKind ? { roleKind: body.roleKind } : {} } : row) }
      return { id: existing.id, sessionId: sid, sourceSessionId: params.sessionId, mode: 'inherit' as const, resident: true as const }
    }
    // Ordinary session: mints a clean native superagent Session (distinct from sourceSessionId), inherits memory, and archives source.
    const sessionId = `session-promoted-${server.superagents.superagents.length + 1}`
    server.superagents = { superagents: [...server.superagents.superagents, {
      id: sessionId, name: body.name ?? sessionId, role: 'specialist', resident: true, sessionId,
      ...body.layer ? { layer: body.layer } : {}, ...body.roleKind ? { roleKind: body.roleKind } : {},
      ...typeof body.directory === 'string' ? { directory: body.directory } : {},
      ...typeof body.workspaceId === 'string' ? { workspaceId: body.workspaceId } : {},
      ...typeof body.host === 'string' ? { host: body.host } : {},
    }] }
    return { id: sessionId, sessionId, sourceSessionId: params.sessionId, mode: 'inherit' as const, resident: true as const, archived: true,
      ...typeof body.directory === 'string' ? { directory: body.directory } : {},
      ...typeof body.workspaceId === 'string' ? { workspaceId: body.workspaceId } : {},
      ...typeof body.host === 'string' ? { host: body.host } : {} }
  } },
  'DELETE sessions/:sessionId/resident': { answer: ({ params }) => {
    const target = server.superagents.superagents.find(row => row.id === params.sessionId || row.sessionId === params.sessionId)
    if (!target) return refuse(404, 'Superagent not found')
    server.superagents = { superagents: server.superagents.superagents.map(row => row.id === target.id ? { ...row, resident: false } : row) }
    return { id: target.id, sessionId: target.sessionId, resident: false as const }
  } },
  'POST sessions/:sessionId/trigger': { body: true, answer: ({ params, body }) => ({
    ok: true as const,
    triggerId: `trig-fake-${params.sessionId}`,
    targetSuperagentId: params.sessionId,
    targetSessionId: params.sessionId,
    action: body.action ?? 'custom',
    mode: 'queue' as const,
    at: '2026-09-23T00:00:00Z',
  }) },
  'POST executor/pause': { body: true, answer: ({ body }) => {
    server.settings = { ...server.settings, paused: body.paused }
    server.revisions.pause = (server.revisions.pause ?? 0) + 1
    return { paused: body.paused }
  } },
  'PUT settings/:block': { body: true, answer: ({ params: { block }, body }) => {
    const source = block.startsWith('source:') ? KINDS.find(kind => `source:${kind.kind}` === block) : undefined
    if (!['policy', 'eval', 'executor'].includes(block) && !source) return block.startsWith('source:') ? refuse(404, 'Source not found')
      : refuse(400, 'Invalid settings: block')
    if (body.revision !== (server.revisions[block] ?? 0)) return refuse(409, 'Settings changed. Reload before saving.')
    let restarting = false
    if (block === 'policy') server.settings = { ...server.settings, policy: PolicyConfigSchema.parse(body.value) }
    else if (block === 'executor') server.settings = { ...server.settings, executor: ExecutorConfigSchema.parse(body.value) }
    else if (block === 'eval') server.settings = { ...server.settings, eval: EvalConfigSchema.parse(body.value) }
    else if (source) {
      const { enabled, config: value } = SourceSave.parse(body.value)
      const config = source.schema.parse(value)
      // As on the server, a changed CLI that fails its check refuses the save with the setup problem.
      if (config.cli === 'lark-broken') {
        const refused = new SetupError('feishuCliFailed', { output: 'lark-cli: app secret missing' })
        return refuse(400, refused.message, { setup: refused.problem })
      }
      restarting = (config.cli ?? '') !== (server.settings.sources[source.kind]?.config.cli ?? '')
      server.settings = { ...server.settings, sources: { ...server.settings.sources, [source.kind]: { enabled, config } } }
    }
    server.revisions[block] = (server.revisions[block] ?? 0) + 1
    return { restarting, revision: server.revisions[block] }
  } },
  'GET policy/history': { answer: () => server.history },
  'POST policy-sync/:id': { answer: ({ params }) => ({ policy: server.settings.policy.sources[params.id] }) },
  'POST setup/check': { answer: () => ({ restarting: true }) },
  'GET models': { answer: () => ({ default: { provider: 'host', model: 'default' }, routableProviders: [], failures: [],
    groups: [{ id: 'worker-provider', name: 'Worker provider', models: [{ id: 'worker-model', name: 'Worker model',
      reasoning: { efforts: [{ id: 'high', name: 'High' }] } }] }] }) },
  'GET tool-catalog': { answer: () => server.toolCatalog ?? { source: 'fallback', catalog: DEFAULT_ONEAGENTS_TOOL_CATALOG } },
  'GET prompts': { query: ['revision', 'offset'], answer: () => server.prompts },
  'PUT prompts': { body: true, answer: ({ body }) => {
    const { revision } = server.prompts
    if (body.baseRevision !== revision) return refuse(409,
      `Prompt version changed to ${revision}; compare the latest version before saving`)
    // As the host does: a template keeps its placeholders, and no overrides are stored as none.
    const { overrides = {}, ...config } = body.config as PromptsView['current']['config']
    for (const [part, override] of Object.entries(overrides)) {
      if (!builtInPart(part)) return refuse(400, 'refused', { code: 'unknownPromptPart', values: { part } })
      const missing = (builtInPart(part)?.placeholders ?? []).filter(placeholder => !override.text.includes(placeholder))
      if (missing.length) return refuse(400, 'refused', { code: 'promptPlaceholders', values: { part, placeholders: missing.join(', ') } })
    }
    server.prompts.revision++
    server.prompts.current = promptVersion(server.prompts.revision, Object.keys(overrides).length ? { ...config, overrides } : config)
    return { revision: server.prompts.revision, context_delivery: 'injected' }
  } },
  'GET workspace-roster': { answer: () => {
    const stored = server.workspaceRoster as ApiResponse<'GET workspace-roster'> | undefined
    if (stored) return stored
    const root = { id: 'alice', name: 'Alice', cwd: '/state', layer: 'pm' as const, level: 0, status: 'active' as const, parentSource: 'root' as const, compressed: false, depth: 0, children: [] } as ApiResponse<'GET workspace-roster'>['tree']['root']
    return { tree: { root, nodes: [root], archived: [] }, active: [], archived: [], activity: null }
  } },
  'POST workspace-roster/activate': { body: true, answer: ({ body }) => ({ id: 'workspace', name: body.path, status: 'active' as const, cwd: body.path }) },
  'GET workspace-decisions': { answer: () => (server.workspaceDecisions as ApiResponse<'GET workspace-decisions'> | undefined) ?? { decisions: [] } },
  'GET workspace-signals': { answer: () => ({ signals: [] }) },
  'POST workspace-signals/:id': { body: true, answer: ({ params, body }) => ({ id: params.id, action: body.action }) },
  'POST workspace-cards/:id': { body: true, answer: ({ body }) => ({ ...body, updatedAt: '2026-12-13T00:00:00.000Z' }) },
  'POST workspace-consolidation': { body: true, answer: () => ({ facts: [] }) },
  'POST workspace-decisions/:id': { body: true, answer: ({ params, body }) => ({
    decision: { decisionId: params.id, deviceId: 'local', cwd: '/workspace', key: params.id, status: 'decided' as const,
      choice: body.choice, createdAt: '2026-09-23T00:00:00.000Z', triggerJobIds: [] as string[] },
  }) },
  'POST prompts/preview': { body: true, answer: ({ body }) => {
    const skills = [...server.setup.accounts?.feishu ? ['feishu'] : [], 'github', ...Object.keys(body.skills)].map(name => [name,
      composeSkill(body, name)])
    // The generated parts from their templates, without variables or rules.
    const environment = environmentSection(body, []), policy = policySection(SettingsSchema.parse({ policy: { rules: [] } }), body)
    return { orchestrator: composePrompt(body, 'orchestrator', environment, policy), worker: composePrompt(body, 'worker', environment),
      superagent: composePrompt(body, 'superagent', environment), alice: composePrompt(body, 'alice', environment, policy),
      parts: { orchestrator: promptParts(body, 'orchestrator', environment, policy), worker: promptParts(body, 'worker', environment),
        superagent: promptParts(body, 'superagent', environment), alice: promptParts(body, 'alice', environment, policy) },
      skills: Object.fromEntries(skills),
      scope: '' }
  } },
}

function match(method: string, segments: string[]) {
  for (const key of Object.keys(ROUTES) as (keyof Api)[]) {
    const [verb, path] = key.split(' ') as [string, string]
    const pattern = path.split('/')
    if (verb !== method || pattern.length !== segments.length || !pattern.every((part, index) => part.startsWith(':')
      || part === segments[index])) continue
    return { key, params: Object.fromEntries(pattern.flatMap((part, index) => part.startsWith(':') ? [[part.slice(1),
      decodeURIComponent(segments[index]!)]] : [])) }
  }
  return undefined
}
async function run<K extends keyof Api>(key: K, params: Record<string, string>, query: URLSearchParams, body: unknown): Promise<Answer<K>> {
  const route: Route<K> = ROUTES[key]
  const read: readonly string[] = route.query ?? []
  for (const name of query.keys()) if (!read.includes(name)) server.misuse.push(`${key} with the query parameter ${name}`)
  if ((body !== undefined) !== !!route.body) server.misuse.push(`${key} ${body === undefined ? 'without' : 'with'} a body`)
  const values: Partial<Record<Query<K>, string>> = {}
  for (const name of route.query ?? []) { const value = query.get(name); if (value !== null) values[name] = value }
  return route.answer({ params: params as RouteParams<K>, query: values, body: body as Body<K> })
}
/**
 * Response wrapper that increments `server.pending` when constructed and decrements it when `.text()` is consumed.
 * Requests held back by `server.searching` are not constructed until `searching` resolves, so they do not count as pending early.
 */
class Reply extends Response {
  constructor(value: unknown, status: number) { super(JSON.stringify(value), { status,
    headers: { 'content-type': 'application/json' } }); server.pending++ }
  override async text() { server.pending--; return super.text() }
}

export function usePanelServer(cleanup: () => void) {
  beforeEach(() => {
    sessionStorage.clear()
    server = initial()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      if (server.down) return new Response(null, { status: 404 })
      const address = new URL(url, 'http://127.0.0.1:3082')
      const path = address.pathname.replace('/orchestrator/api/', '')
      const method = init?.method ?? 'GET'
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
      server.requests.push({ path: decodeURIComponent(`${path}${address.search}`), method, ...body === undefined ? {} : { body } })
      if (path === 'client-diagnostics' && method === 'POST') return new Response(null, { status: 204 })
      if (path.startsWith('rooms/') && path !== 'rooms/unread') {
        const [, encodedRoomId, operation, encodedTopicId] = path.split('/')
        const roomId = decodeURIComponent(encodedRoomId ?? '')
        const snapshot = server.rooms[roomId]
        if (!snapshot) return new Reply({ error: 'Room not found' }, 404)
        if (method === 'GET' && !operation) return new Reply(snapshot, 200)
        if (method === 'GET' && operation === 'messages') {
          const after = Number(address.searchParams.get('after') ?? 0)
          const beforeParam = address.searchParams.get('before')
          const before = beforeParam === null ? undefined : Number(beforeParam)
          const limitParam = address.searchParams.get('limit')
          const limit = limitParam === null ? undefined : Number(limitParam)
          const messages = snapshot.messages
            .filter(message => message.seq > after && (before === undefined || message.seq < before))
            .slice(0, limit ?? undefined)
          return new Reply({ messages }, 200)
        }
        if (method === 'PUT' && operation === 'topics' && encodedTopicId !== undefined) {
          const topicId = decodeURIComponent(encodedTopicId)
          const input = body as { title?: unknown } | undefined
          if (input?.title !== null && typeof input?.title !== 'string') {
            return new Reply({ error: 'Topic title must be a string or null' }, 400)
          }
          const title = typeof input.title === 'string' ? input.title.trim() : ''
          if (title.length > 80) return new Reply({ error: 'Topic title is too long' }, 400)
          const topics = { ...(snapshot.topics ?? {}) }
          let meta: RoomTopicMeta | null = null
          if (title) {
            meta = { ...topics[topicId], title, titleSource: 'manual', updatedAt: '2026-12-24T00:00:00Z' }
            topics[topicId] = meta
          } else {
            delete topics[topicId]
          }
          snapshot.topics = topics
          return new Reply({ roomId, topicId, meta }, 200)
        }
        if (method === 'POST' && operation === 'posts') {
          const input = body as { text?: unknown; messageId?: unknown; topicId?: unknown; topicTitle?: unknown } | undefined
          if (typeof input?.text !== 'string') return new Reply({ error: 'Room post text is required' }, 400)
          if (typeof input.topicId === 'string' && input.topicId && typeof input.topicTitle === 'string' && input.topicTitle) {
            return new Reply({ error: 'topicId and topicTitle are mutually exclusive' }, 400)
          }
          const seq = snapshot.messages.reduce((highest, message) => Math.max(highest, message.seq), 0) + 1
          const mentions = [...new Set([...input.text.matchAll(/@([A-Za-z0-9._%+-]+)/g)].map(match => match[1]!))]
            .filter(sessionId => snapshot.members.some(member => member.sessionId === sessionId))
          const message: RoomMessageView = { messageId: typeof input.messageId === 'string' && input.messageId ? input.messageId : `room-${seq}`,
            seq, roomId, sender: { kind: 'person', name: 'You' }, text: input.text,
            ...mentions.length ? { mentions } : {}, createdAt: '2026-09-23T00:02:00Z',
            ...typeof input.topicId === 'string' && input.topicId ? { topicId: input.topicId } : {},
            ...typeof input.topicTitle === 'string' && input.topicTitle ? { topicTitle: input.topicTitle } : {} }
          snapshot.messages = [...snapshot.messages, message]
          snapshot.memberCount = snapshot.members.length
          return new Reply(message, 200)
        }
        return new Reply({ error: 'Unknown room operation' }, 404)
      }
      if (path === 'workspace-roster' && method === 'GET' && server.workspaceRoster) {
        return new Reply(server.workspaceRoster, 200)
      }
      if (path === 'workspace-roster/activate' && method === 'POST') {
        const input = (body ?? {}) as { path?: unknown }
        const cwd = typeof input.path === 'string' ? input.path : ''
        if (server.workspaceRoster && cwd) {
          const found = server.workspaceRoster.archived.find(row => row.cwd === cwd)
          if (found) {
            server.workspaceRoster = {
              ...server.workspaceRoster,
              archived: server.workspaceRoster.archived.filter(row => row !== found),
              active: [...server.workspaceRoster.active, { ...found, status: 'active' }],
              tree: { nodes: [...server.workspaceRoster.tree.nodes, { ...found, status: 'active', compressed: false, depth: 1, parentId: null }] },
            }
          }
        }
        return new Reply({ id: typeof (body as { id?: unknown } | undefined)?.id === 'string' ? (body as { id: string }).id : `ws-${cwd}`, status: 'active' }, 200)
      }
      if (path === 'workspace-decisions' && method === 'GET' && server.workspaceDecisions) {
        return new Reply(server.workspaceDecisions, 200)
      }
      const decisionPost = method === 'POST' ? /^workspace-decisions\/([^/]+)$/.exec(path) : undefined
      if (decisionPost) {
        const id = decodeURIComponent(decisionPost[1] ?? '')
        if (server.workspaceDecisions) {
          server.workspaceDecisions = { decisions: server.workspaceDecisions.decisions.filter(row => row.id !== id) }
        }
        return new Reply({ id, status: 'resolved' }, 200)
      }
      const route = match(method, path.split('/'))
      if (!route) return new Reply({ error: 'Unknown operation' }, 404)
      const answer = await run(route.key, route.params, address.searchParams, body)
      return answer instanceof Refusal ? new Reply(answer.body, answer.status) : new Reply(answer, 200)
    }))
  })
  afterEach(() => {
    try { expect(server.misuse).toEqual([]) }
    finally { cleanup(); vi.unstubAllGlobals() }
  })
}

type Ops = Parameters<ConfigForm<Record<string, unknown>>['mutate']>[0]
/** Fake DSH host configuration form that records mutations and optionally applies them to its snapshot. */
export function fakeForm(writable = true, accept = true) {
  const listeners = new Set<() => void>()
  let snapshot: ConfigFormSnapshot<Record<string, unknown>> = { status: 'ready', value: { ...MACHINE }, base: undefined, user: undefined,
    revision: 1, writable }
  const notify = () => { for (const listener of listeners) listener() }
  const mutations: { ops: Ops; revision: number | undefined }[] = []
  const form: ConfigForm<Record<string, unknown>> = {
    getSnapshot: () => snapshot,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    mutate: async (ops, revision) => {
      mutations.push({ ops, revision })
      if (!accept || revision !== snapshot.revision) return false
      const value = { ...snapshot.value }
      for (const op of ops) { if (op.op === 'set') value[op.path[0]!] = op.value; else delete value[op.path[0]!] }
      snapshot = { ...snapshot, value, revision: snapshot.revision! + 1 }
      notify()
      return true
    },
    set: async () => false, unset: async () => false,
  }
  const publish = (patch: Partial<ConfigFormSnapshot<Record<string, unknown>>>) => { snapshot = { ...snapshot, ...patch }; notify() }
  return { form, mutations, publish }
}
