/** Serves paginated context resources to orchestrator_read so large bodies stay out of model prompts until requested. */
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { isAbsolute } from 'node:path'
import { ALICE_ID, RESERVED_SUPERAGENT_PRESETS, UserError, buildWorkspaceTree, canonicalWorkspacePath,
  isExternalAcpPreset, isRootSuperagent, key, latestAssignment, latestReport, reached, runningAssignment,
  sessionIdOfSuperagent, superagentLayerOf, superagentResident, threadKey, type Ticket,
  type Trigger } from '../core/index.ts'
import { batchOf, inputMessage, triggerMessage, workerSessionId } from '../executor/messages.ts'
import { readGithub } from '../sources/github-read.ts'
import { feishuReferences, feishuRead } from '../sources/feishu-read.ts'
import { feishuRef } from '../sources/feishu.ts'
import { feishuTriggerId } from '../sources/feishu-trigger.ts'
import { losslessJson } from '../infra/json.ts'
import { ASSIGNMENTS, INPUTS, assignmentLine, decisionCard, decisionDetails, inputLine, newestPage, preview, textPage, threadCard, ticketCard,
  ticketDetails, triggerCard, type TicketThread } from './cards.ts'
import { threadTitle } from './views/records.ts'
import { transcriptEntry } from './context.ts'
import { builtInParts, defaultPrompts } from './prompts.ts'
import { readModelCatalog } from './role-models.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Commands } from '../infra/commands.ts'
import type { PromptVersion, Prompts } from './prompts.ts'
import { SUPERAGENT_PRESET, type Sessions } from './sessions.ts'
import type { Settings } from './settings.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'
import type { TextCache } from './cache.ts'
import { isInternalRoleWorkspace, type LocalWorkspaceRow } from './workspaces.ts'

/** Resource descriptors exposed via orchestrator_read, marking which resources worker sessions may also read for their own ticket. */
export const RESOURCES: readonly { name: string; holds: string; executor?: true }[] = [
  { name: 'tickets', holds: 'ticket cards, newest first; a card\'s state is person/review after a ready report, person/blocked or person/failed after those reports, person/answer with a question, person/delivery when an input could not reach the worker, working or working/queued while it works, idle once the worker ended its turn without a report, else how the ticket ended' },
  { name: 'triggers', holds: 'trigger cards with where each went, newest first' },
  { name: 'threads', holds: 'subscribed threads, newest activity first, with their labels, tickets, current assessment and polling errors' },
  { name: 'thread/<key>', holds: 'one thread: its label and link, its tickets and latest decisions, and its triggers, newest first', executor: true },
  { name: 'decisions', holds: 'decisions, newest first' },
  { name: 'decision/<id>', holds: 'one decision with its audit' },
  { name: 'superagents', holds: 'every superagent: id, name, role, resident, isRoot, layer, roleKind, level, hierarchy, toolPolicy, triggers, directory, workspaceId, host, agentPreset and Session' },
  { name: 'workspaces', holds: 'local DSH project workspaces (id, title, path, resident_pm_id, resident_pm_name)' },
  { name: 'presets', holds: 'selectable DSH/ACP agent presets (id, name, description, kind, allows_model, available, requires_superagent_token, default)' },
  { name: 'sessions', holds: 'promotable ordinary DSH sessions (session_id, title, cwd, workspace_id, agent_preset, running, updated_at)' },
  { name: 'teams', holds: 'every team: its id, name, kind, the room it talks in, its owner and its members' },
  { name: 'ticket/<id>', holds: 'a ticket\'s card, the trigger, decision and threads it is tied to, its latest assignments with the start of each '
    + 'report, and its inputs, newest first', executor: true },
  { name: 'ticket/<id>/assignment', holds: 'its assignment text', executor: true },
  { name: 'ticket/<id>/assignments', holds: 'its assignments, newest first, with the start of each report', executor: true },
  { name: 'ticket/<id>/inputs', holds: 'its inputs, newest first', executor: true },
  { name: 'ticket/<id>/result', holds: 'its latest report', executor: true },
  { name: 'ticket/<id>/report/<id>', holds: 'the report of one of its assignments', executor: true },
  { name: 'ticket/<id>/input/<id>', holds: 'one input it was delivered', executor: true },
  { name: 'trigger/<id>', holds: 'a trigger\'s text, where it went, the message it replies to and the messages around it on its thread',
    executor: true },
  { name: 'settings', holds: 'settings by block, each with the revision a save names: the small blocks whole, the Policy and the Source '
    + 'instances summarized' },
  { name: 'settings/<block>', holds: 'one settings block whole, as Bob\'s orchestrator_settings_save takes it: policy, eval, executor, pause or '
    + 'source:<id>' },
  { name: 'prompts', holds: 'the prompt revision each Session reads, the skills, and the saved versions' },
  { name: 'prompts/<revision>', holds: 'one prompt version by number, or current, the one the Session works under', executor: true },
  { name: 'prompts/defaults', holds: 'the built-in prompt configuration, and the built-in parts by the key an override names' },
  { name: 'prompt-preview/<id>', holds: 'a composed prompt that Bob\'s orchestrator_prompts_save previewed' },
  { name: 'models', holds: 'model providers, the DSH default and each role\'s model' },
  { name: 'models/<provider>', holds: 'one provider\'s models' },
  { name: 'feishu/<trigger-id>/…', holds: 'a Feishu original, as the dsh-superagent-feishu skill describes', executor: true },
  { name: 'github/…', holds: 'a GitHub original, as the dsh-superagent-github skill describes', executor: true },
]
export const resourceGrammar = (executor: boolean): string => RESOURCES.filter(resource => !executor || resource.executor)
  .map(resource => `${resource.name}: ${resource.holds}`).join('; ')

/** One selectable agent preset surfaced by `orchestrator_read presets` (excluding reserved internal and broken presets). */
export interface SelectablePresetRow {
  id: string
  name?: string
  description?: string
  kind: 'dsh' | 'acp'
  allows_model: boolean
  available: boolean
  requires_superagent_token?: true
  default?: true
}
/** One promotable ordinary DSH session surfaced by `orchestrator_read sessions`. */
export interface PromotableSessionRow {
  session_id: string
  title?: string
  cwd?: string
  workspace_id?: string
  agent_preset?: string
  running: boolean
  updated_at?: string
}

const RESERVED_PRESET_SET = new Set<string>(RESERVED_SUPERAGENT_PRESETS)

/** List selectable DSH/ACP agent presets from `ctx.agentPresets`, filtering reserved internal and broken presets. */
export async function listSelectablePresets(
  context: Context | undefined,
  options?: { hasSuperAgentToken?: boolean },
): Promise<SelectablePresetRow[]> {
  const registry = (context as { get?(name: string): unknown } | undefined)?.get?.('agentPresets') as {
    list?: () => Promise<readonly { id?: unknown; name?: unknown; description?: unknown; order?: unknown; broken?: unknown }[]>
  } | undefined
  if (typeof registry?.list !== 'function') {
    return [{
      id: SUPERAGENT_PRESET,
      name: 'SA · 业务主理',
      kind: 'dsh',
      allows_model: true,
      available: true,
      default: true,
    }]
  }
  const raw = await registry.list() ?? []
  const seen = new Set<string>()
  const sortable: { order: number; row: SelectablePresetRow }[] = []
  for (const item of raw) {
    const id = typeof item?.id === 'string' ? item.id.trim() : ''
    if (!id || seen.has(id) || RESERVED_PRESET_SET.has(id) || item?.broken) continue
    seen.add(id)
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined
    const description = typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined
    const order = typeof item.order === 'number' && Number.isFinite(item.order) ? item.order : Number.POSITIVE_INFINITY
    const external = isExternalAcpPreset(id)
    sortable.push({
      order,
      row: {
        id,
        ...name ? { name } : {},
        ...description ? { description } : {},
        kind: external ? 'acp' : 'dsh',
        allows_model: !external,
        available: external ? options?.hasSuperAgentToken !== false : true,
        ...external ? { requires_superagent_token: true as const } : {},
        ...id === SUPERAGENT_PRESET ? { default: true as const } : {},
      },
    })
  }
  sortable.sort((left, right) => {
    if (left.order !== right.order) return left.order - right.order
    return left.row.id.localeCompare(right.row.id)
  })
  return sortable.map(entry => entry.row)
}

interface RawSessionCandidate {
  sessionId: string
  title?: string
  cwd?: string
  agentPreset?: string
  origin?: string
  running: boolean
  updatedAtMs?: number
}

interface LiveAgentLike {
  id?: string
  status?: string
  session?: { id?: string; header?: { id?: string; cwd?: string; origin?: string; createdAt?: unknown; agentPreset?: unknown } }
}

interface SessionQueryLike {
  listSessions?: (signal?: AbortSignal) => Promise<readonly {
    header?: { id?: string; createdAt?: unknown; cwd?: string; origin?: string; agentPreset?: unknown }
    live?: boolean
  }[]>
  getListMetadata?: (session: unknown) => { blank?: boolean; lastPromptAt?: unknown } | undefined
}

interface SessionProjectionsLike {
  summaryKeys?: () => Iterable<string>
  getProjections?: (session: unknown, keys: Iterable<string>) => {
    values?: Record<string, unknown>
    meta?: Record<string, { error?: boolean } | undefined>
    error?: unknown
  } | undefined
  getProjectionsFromCache?: (
    header: unknown,
    keys: Iterable<string>,
    options?: { acceptLowerFormatVersion?: boolean },
  ) => {
    values?: Record<string, unknown>
    meta?: Record<string, { error?: boolean } | undefined>
    error?: unknown
  } | undefined
}

const PROMOTABLE_PROJECTION_KEYS = ['title', 'agentPreset', 'sessionListMetadata', 'workingDirectory'] as const

function healthyProjectionValue(
  snap: { values?: Record<string, unknown>; meta?: Record<string, { error?: boolean } | undefined> } | undefined,
  key: (typeof PROMOTABLE_PROJECTION_KEYS)[number],
): unknown {
  if (!snap?.values || snap.meta?.[key]?.error === true) return undefined
  return snap.values[key]
}

function optionalService<T>(context: Context | undefined, name: string): T | undefined {
  if (!context) return undefined
  const getter = (context as { get?(key: string): unknown }).get
  if (typeof getter === 'function') {
    try {
      const resolved = getter.call(context, name)
      if (resolved !== undefined) return resolved as T
    } catch { /* ignore partial mock */ }
  }
  try {
    return (context as unknown as Record<string, unknown>)[name] as T | undefined
  } catch {
    return undefined
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function warnSessionListFailure(context: Context | undefined, source: string, error: unknown): void {
  try {
    const logger = optionalService<{ warn?: (...args: unknown[]) => void }>(context, 'logger')
    logger?.warn?.('dsh-superagent listPromotableSessions failed via %s; falling back: %s', source, String(error))
  } catch { /* ignore logger failures */ }
}

function collectLiveAgents(context: Context | undefined): {
  list: LiveAgentLike[]
  byId: Map<string, LiveAgentLike>
  getById: (sessionId: string) => LiveAgentLike | undefined
} {
  const byId = new Map<string, LiveAgentLike>()
  const list: LiveAgentLike[] = []
  const agents = optionalService<{ list?: () => readonly unknown[]; get?: (id: string) => unknown } | Map<string, unknown>>(context, 'agents')
  let rawList: readonly unknown[] = []
  try {
    if (typeof (agents as { list?: () => readonly unknown[] } | undefined)?.list === 'function') {
      rawList = (agents as { list: () => readonly unknown[] }).list() ?? []
    } else if (agents instanceof Map) {
      rawList = [...agents.values()]
    }
  } catch { /* ignore partial mock */ }
  for (const raw of rawList) {
    const agent = raw as LiveAgentLike
    const sid = nonEmptyString(agent?.id) ?? nonEmptyString(agent?.session?.id)
    if (!sid) continue
    list.push(agent)
    if (!byId.has(sid)) byId.set(sid, agent)
  }
  const getById = (sessionId: string): LiveAgentLike | undefined => {
    const cached = byId.get(sessionId)
    if (cached) return cached
    if (typeof (agents as { get?: (id: string) => unknown } | undefined)?.get === 'function') {
      try {
        return (agents as { get: (id: string) => unknown }).get(sessionId) as LiveAgentLike | undefined
      } catch { /* ignore */ }
    }
    return undefined
  }
  return { list, byId, getById }
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * List ordinary DSH sessions eligible for `lead_team_promote_session`, excluding internal plugin sessions,
 * subagent/side sessions, archived sessions, forwarded/retired shells, residual role-dir or reserved-preset shells,
 * and sessions owned by any non-human roster entry (active, demoted, or historical `sessionHistory`).
 *
 * Prefers the cold-safe `ctx.sessionQuery.listSessions(signal)` service (reading cached projections without waking
 * cold Sessions or requiring Typert `remoteAccess`), falling back on absence or operational errors to
 * `sessionController.list` and finally `sessionPersistence.list` + live `ctx.agents`.
 */
export async function listPromotableSessions(options: {
  context: Context | undefined
  store: Pick<Store, 'team'> & Partial<Pick<Store, 'get'>>
  masterId: string
  personSeatSessionId?: string
  localWorkspaces?: readonly LocalWorkspaceRow[]
  signal?: AbortSignal
}): Promise<PromotableSessionRow[]> {
  const { context, store, masterId, personSeatSessionId, signal } = options
  signal?.throwIfAborted()
  const hasWorkspaceWhitelist = options.localWorkspaces !== undefined
  const localWorkspaces = options.localWorkspaces ?? []
  const ownedSessionIds = new Set<string>()
  for (const member of store.team.superagents.list()) {
    if (member.role === 'human') continue
    ownedSessionIds.add(sessionIdOfSuperagent(member))
    for (const record of member.sessionHistory ?? []) {
      const histId = typeof record.sessionId === 'string' ? record.sessionId.trim() : ''
      if (histId) ownedSessionIds.add(histId)
    }
  }
  const forwards = store.get?.(KV.sessions.forwards) ?? {}
  const registry = optionalService<{
    archivedSessionIds?: readonly string[]
    list?: () => readonly { id?: string; path?: string; sessionIds?: readonly string[] }[]
  }>(context, 'workspaceRegistry')
  let archivedList: readonly unknown[] = []
  try {
    if (Array.isArray(registry?.archivedSessionIds)) archivedList = registry.archivedSessionIds
  } catch { /* partial mock */ }
  const archivedIds = new Set<string>(archivedList.map(String))

  const localWorkspaceIds = new Set(localWorkspaces.map(item => item.id))
  const workspaceIdByPath = new Map<string, string>()
  for (const workspace of localWorkspaces) {
    if (isAbsolute(workspace.path)) workspaceIdByPath.set(canonicalWorkspacePath(workspace.path), workspace.id)
  }
  const workspaceIdBySession = new Map<string, string>()
  if (typeof registry?.list === 'function') {
    try {
      for (const entry of registry.list() ?? []) {
        const wsId = typeof entry?.id === 'string' ? entry.id.trim() : ''
        if (!wsId) continue
        if (hasWorkspaceWhitelist) {
          if (!localWorkspaceIds.has(wsId)) continue
        } else if (typeof entry.path === 'string' && entry.path.trim() && isInternalRoleWorkspace(entry.path.trim())) {
          continue
        }
        for (const sid of entry.sessionIds ?? []) {
          const normalized = String(sid).trim()
          if (normalized && !workspaceIdBySession.has(normalized)) workspaceIdBySession.set(normalized, wsId)
        }
      }
    } catch { /* partial mock */ }
  }

  const candidates = new Map<string, RawSessionCandidate>()
  const workingDirectory = optionalService<{ get?: (session: unknown) => string | undefined }>(context, 'workingDirectory')
  let populated = false

  // 1. Prefer cold-safe `ctx.sessionQuery.listSessions(signal)` (never activates cold Agents or requires Typert remoteAccess).
  const sessionQuery = optionalService<SessionQueryLike>(context, 'sessionQuery')
  if (typeof sessionQuery?.listSessions === 'function') {
    try {
      const records = await sessionQuery.listSessions(signal)
      signal?.throwIfAborted()
      const sessionsService = optionalService<{ get?: (id: string) => unknown }>(context, 'sessions')
      const projections = optionalService<SessionProjectionsLike>(context, 'sessionProjections')
      const liveAgents = collectLiveAgents(context)
      let projectionKeys: readonly (typeof PROMOTABLE_PROJECTION_KEYS)[number][] = PROMOTABLE_PROJECTION_KEYS
      let canFallbackTitleCache = true
      if (typeof projections?.summaryKeys === 'function') {
        try {
          const registered = new Set(projections.summaryKeys())
          projectionKeys = PROMOTABLE_PROJECTION_KEYS.filter(key => registered.has(key))
          canFallbackTitleCache = registered.has('title')
        } catch { /* ignore */ }
      }
      for (const record of records ?? []) {
        const header = record?.header
        const sessionId = nonEmptyString(header?.id)
        if (!sessionId || candidates.has(sessionId)) continue

        const liveAgent = liveAgents.getById(sessionId)
        let liveSession: unknown
        if (typeof sessionsService?.get === 'function') {
          try { liveSession = sessionsService.get(sessionId) } catch { /* ignore */ }
        }
        if (liveSession === undefined) liveSession = liveAgent?.session

        let title: string | undefined
        let projectedAgentPreset: string | undefined
        let projectedCwd: string | undefined
        let lastPromptAt: number | undefined

        if (liveSession !== undefined) {
          if (typeof sessionQuery.getListMetadata === 'function') {
            try {
              lastPromptAt = parseTimestampMs(sessionQuery.getListMetadata(liveSession)?.lastPromptAt)
            } catch { /* ignore */ }
          }
          if (projectionKeys.length > 0 && typeof projections?.getProjections === 'function') {
            try {
              const snap = projections.getProjections(liveSession, projectionKeys)
              title = nonEmptyString(healthyProjectionValue(snap, 'title'))
              projectedAgentPreset = nonEmptyString(healthyProjectionValue(snap, 'agentPreset'))
              projectedCwd = nonEmptyString(healthyProjectionValue(snap, 'workingDirectory'))
              if (lastPromptAt === undefined) {
                const meta = healthyProjectionValue(snap, 'sessionListMetadata') as { lastPromptAt?: unknown } | undefined
                lastPromptAt = parseTimestampMs(meta?.lastPromptAt)
              }
            } catch { /* ignore */ }
          }
        } else if (typeof projections?.getProjectionsFromCache === 'function') {
          try {
            const cached = (projectionKeys.length > 0
              ? projections.getProjectionsFromCache(header, projectionKeys)
              : undefined)
              ?? (canFallbackTitleCache
                ? projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })
                : undefined)
            title = nonEmptyString(healthyProjectionValue(cached, 'title'))
            projectedAgentPreset = nonEmptyString(healthyProjectionValue(cached, 'agentPreset'))
            projectedCwd = nonEmptyString(healthyProjectionValue(cached, 'workingDirectory'))
            const meta = healthyProjectionValue(cached, 'sessionListMetadata') as { lastPromptAt?: unknown } | undefined
            lastPromptAt = parseTimestampMs(meta?.lastPromptAt)
          } catch { /* ignore */ }
        }

        const agentPreset = projectedAgentPreset ?? nonEmptyString(header?.agentPreset)
        let cwd = projectedCwd ?? nonEmptyString(header?.cwd)
        if (!cwd && liveAgent?.session) {
          try { cwd = nonEmptyString(workingDirectory?.get?.(liveAgent.session)) } catch { /* ignore */ }
        }
        const createdAtMs = parseTimestampMs(header?.createdAt)
        const updatedAtMs = createdAtMs !== undefined && lastPromptAt !== undefined
          ? Math.max(createdAtMs, lastPromptAt)
          : lastPromptAt ?? createdAtMs

        candidates.set(sessionId, {
          sessionId,
          ...title ? { title } : {},
          ...cwd ? { cwd } : {},
          ...agentPreset ? { agentPreset } : {},
          ...typeof header?.origin === 'string' ? { origin: header.origin } : {},
          running: liveAgent?.status === 'running',
          ...updatedAtMs !== undefined ? { updatedAtMs } : {},
        })
      }
      populated = true
    } catch (error) {
      if (signal?.aborted) throw error
      candidates.clear()
      warnSessionListFailure(context, 'sessionQuery.listSessions', error)
    }
  }

  // 2. Fallback to `sessionController.list` when `sessionQuery` is unavailable or threw.
  if (!populated) {
    const controller = optionalService<{
      list?: (request: Record<string, never>, signal: AbortSignal) => Promise<{ items: readonly {
        sessionId: string
        updatedAt?: number
        running?: boolean
        origin?: string
        cwd?: string
        projections?: { values?: Record<string, unknown> }
      }[] }>
    }>(context, 'sessionController')
    if (typeof controller?.list === 'function') {
      try {
        const { items } = await controller.list({}, signal ?? new AbortController().signal)
        signal?.throwIfAborted()
        for (const item of items ?? []) {
          const sessionId = nonEmptyString(item.sessionId)
          if (!sessionId || candidates.has(sessionId)) continue
          const values = item.projections?.values
          const title = nonEmptyString(values?.title)
          const agentPreset = nonEmptyString(values?.agentPreset)
          const cwd = nonEmptyString(values?.workingDirectory) ?? nonEmptyString(item.cwd)
          candidates.set(sessionId, {
            sessionId,
            ...title ? { title } : {},
            ...cwd ? { cwd } : {},
            ...agentPreset ? { agentPreset } : {},
            ...typeof item.origin === 'string' ? { origin: item.origin } : {},
            running: Boolean(item.running),
            updatedAtMs: parseTimestampMs(item.updatedAt),
          })
        }
        populated = true
      } catch (error) {
        if (signal?.aborted) throw error
        candidates.clear()
        warnSessionListFailure(context, 'sessionController.list', error)
      }
    }
  }

  // 3. Final fallback: merge `sessionPersistence.list` (cold) with live `ctx.agents`, tolerating persistence failures.
  if (!populated) {
    const persistence = optionalService<{
      list?: (opts?: { signal?: AbortSignal }) => Promise<readonly {
        header?: { id?: string; cwd?: string; origin?: string; createdAt?: unknown; agentPreset?: unknown }
      }[]>
    }>(context, 'sessionPersistence')
    if (typeof persistence?.list === 'function') {
      try {
        const stored = await persistence.list(signal ? { signal } : undefined)
        signal?.throwIfAborted()
        for (const snap of stored ?? []) {
          const header = snap?.header
          const sessionId = nonEmptyString(header?.id)
          if (!sessionId || candidates.has(sessionId)) continue
          const cwd = nonEmptyString(header?.cwd)
          const agentPreset = nonEmptyString(header?.agentPreset)
          candidates.set(sessionId, {
            sessionId,
            ...cwd ? { cwd } : {},
            ...agentPreset ? { agentPreset } : {},
            ...typeof header?.origin === 'string' ? { origin: header.origin } : {},
            running: false,
            updatedAtMs: parseTimestampMs(header?.createdAt),
          })
        }
      } catch (error) {
        if (signal?.aborted) throw error
        warnSessionListFailure(context, 'sessionPersistence.list', error)
      }
    }
    const liveAgents = collectLiveAgents(context)
    for (const agent of liveAgents.list) {
      const sessionId = nonEmptyString(agent?.id) ?? nonEmptyString(agent?.session?.id)
      if (!sessionId) continue
      const header = agent?.session?.header
      let cwd: string | undefined
      try { cwd = agent?.session ? nonEmptyString(workingDirectory?.get?.(agent.session)) : undefined } catch { /* ignore */ }
      if (!cwd) cwd = nonEmptyString(header?.cwd)
      const agentPreset = nonEmptyString(header?.agentPreset)
      const existing = candidates.get(sessionId)
      candidates.set(sessionId, {
        ...existing,
        sessionId,
        ...cwd ? { cwd } : {},
        ...agentPreset ? { agentPreset } : {},
        ...typeof header?.origin === 'string' ? { origin: header.origin } : {},
        running: agent?.status === 'running',
        updatedAtMs: existing?.updatedAtMs ?? parseTimestampMs(header?.createdAt),
      })
    }
  }

  const rows: { updatedAtMs: number; row: PromotableSessionRow }[] = []
  for (const candidate of candidates.values()) {
    const sid = candidate.sessionId
    if (sid === masterId || sid.startsWith('orchestrator-')) continue
    if ((personSeatSessionId && sid === personSeatSessionId) || sid.startsWith('person-')) continue
    if (sid.startsWith('worker-') || sid.startsWith('superagent-')) continue
    if (candidate.origin === 'subagent' || candidate.origin === 'side') continue
    if (candidate.agentPreset && RESERVED_PRESET_SET.has(candidate.agentPreset)) continue
    if (candidate.cwd && isInternalRoleWorkspace(candidate.cwd)) continue
    if (archivedIds.has(sid) || Boolean(forwards[sid]) || ownedSessionIds.has(sid)) continue
    const workspaceId = workspaceIdBySession.get(sid)
      ?? (candidate.cwd && isAbsolute(candidate.cwd) ? workspaceIdByPath.get(canonicalWorkspacePath(candidate.cwd)) : undefined)
    rows.push({
      updatedAtMs: candidate.updatedAtMs ?? Number.NEGATIVE_INFINITY,
      row: {
        session_id: sid,
        ...candidate.title ? { title: candidate.title } : {},
        ...candidate.cwd ? { cwd: candidate.cwd } : {},
        ...workspaceId ? { workspace_id: workspaceId } : {},
        ...candidate.agentPreset ? { agent_preset: candidate.agentPreset } : {},
        running: candidate.running,
        ...candidate.updatedAtMs !== undefined ? { updated_at: new Date(candidate.updatedAtMs).toISOString() } : {},
      },
    })
  }
  rows.sort((left, right) => right.updatedAtMs - left.updatedAtMs || left.row.session_id.localeCompare(right.row.session_id))
  return rows.map(entry => entry.row)
}

export interface ResourceHost {
  readonly store: Pick<Store, 'get' | 'settings' | 'triggers' | 'tickets' | 'threads' | 'read' | 'decisions' | 'replyStatus' | 'team'>
  readonly pages: TextCache
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'skills' | 'defaultChanged'>
  readonly commands: Commands
  readonly masterId: string
  readonly personSeatSessionId?: string
  /** Whether `ONEAGENTS_SUPERAGENT_TOKEN` is configured (surfaced as boolean readiness on `presets`, never exposing the secret). */
  readonly hasSuperAgentToken?: boolean
  readonly context: Context
  promptVersion(sessionId: string): PromptVersion
  /** Whether a Session may read `revision` (the revision it currently runs under or any revision it ran under previously). */
  mayRead(sessionId: string, revision: number): boolean
  feishuPageSize(): number
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** List local DSH project workspaces outside `stateDir`, annotated with resident PM occupancy. */
  listLocalWorkspaces?(): LocalWorkspaceRow[]
  /** Optional override listing selectable DSH/ACP agent presets for `orchestrator_read presets`. */
  listAgentPresets?(): Promise<SelectablePresetRow[]>
  /** Optional override listing promotable ordinary DSH sessions for `orchestrator_read sessions`. */
  listPromotableSessions?(signal?: AbortSignal): Promise<PromotableSessionRow[]>
}
export interface MainResourceHost extends ResourceHost {
  readonly sessions: Pick<Sessions, 'status' | 'modelRetry'>
  readonly settings: Pick<Settings, 'view' | 'block'>
}
interface Read {
  host: ResourceHost; resource: string; rest: string; offset: number; limit?: number
  sessionId: string; ticketId?: string; signal?: AbortSignal
}
type Route = readonly [name: string, read: (read: Read) => unknown]

/** Enforces that main-Session-only resources cannot be read by worker Sessions. */
const main = ({ host, ticketId }: Read): MainResourceHost => {
  if (ticketId || !('settings' in host)) throw new Error('This resource belongs to the main Session')
  return host as MainResourceHost
}
const text = ({ resource, offset, limit }: Read, body: string) => textPage(resource, body, offset, limit ?? 4000)
function list<T>({ offset, limit }: Read, fetch: (offset: number, count: number) => T[]) {
  const size = Math.min(limit ?? 20, 50)
  const items = fetch(offset, size + 1)
  return { items: items.slice(0, size), next_offset: items.length > size ? offset + size : null }
}
/** Check whether a worker session's ticket is authorized to read a trigger (via delivery, ticket origin, or followed thread). */
const readable = (host: ResourceHost, ticket: Ticket, trigger: Trigger): boolean => reached(ticket, trigger, key => host.store.threads.get(key))
  || ticket.origin.triggerIds.includes(trigger.id) || trigger.threads.some(ref => ticket.follows?.some(follow => follow.thread === threadKey(ref)))
const trigger = (host: ResourceHost, id: string, ticketId?: string): Trigger => {
  const found = host.store.triggers.get(id)
  if (!found) throw new UserError('unknownTrigger')
  const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
  if (ticketId && (!ticket || !readable(host, ticket, found))) throw new UserError('notReached')
  return found
}
/** Fetch and cache a source resource on offset 0, serving subsequent offsets from the session cache. */
async function sourcePage(read: Read, source: string, fetch: () => Promise<unknown>) {
  const { host, resource, offset, sessionId } = read
  const body = offset === 0 ? JSON.stringify(await fetch()) : host.pages.get(`${sessionId}:${resource}`)
  if (body === undefined) throw new Error(`Read this ${source === 'feishu' ? 'Feishu' : 'GitHub'} resource from offset 0 first`)
  if (offset === 0) host.pages.set(`${sessionId}:${resource}`, body)
  return text(read, body)
}
const THREAD_DECISIONS = 5
const triggerLine = (trigger: Trigger) => ({ trigger_id: trigger.id, actor: trigger.actor.id, human: trigger.human, at: trigger.at,
  preview: preview(trigger.text), chars: trigger.text.length, read: `trigger/${trigger.id}` })
/**
 * A Ticket has no local Executor Session any more: every Assignment runs as a remote A2A job, so a historical Session's
 * transcript is not here. `ticket/<id>/transcript` and `ticket/<id>/message/<n>` stay readable for older references and say
 * where the work actually is, naming the delegation ids a reader follows into the 1ACP workbench, instead of throwing.
 */
function remoteTranscriptNote(ticket: Ticket | undefined, ticketId: string): string {
  const mirror = ticket ? latestAssignment(ticket)?.delegation : undefined
  const ids = [mirror?.job_id ? `delegation.job_id ${mirror.job_id}` : '', mirror?.session_id ? `delegation.session_id ${mirror.session_id}` : '']
    .filter(Boolean).join(', ')
  return `This Ticket has no local Executor Session: every Assignment runs as a remote A2A job. `
    + (ids ? `Its \`ticket/${ticketId}\` names ${ids}; open that job in the 1ACP workbench to read the worker's messages.`
      : `Read \`ticket/${ticketId}\` for its delegation and open the job in the 1ACP workbench to read the worker's messages.`)
}
/** The Ticket's local Session events, which the retired local executor left; no note when it has none. */
async function transcript(host: ResourceHost, ticketId: string): Promise<{ events: readonly SessionEvent[]; note?: string }> {
  const id = workerSessionId(ticketId) as SessionId
  try {
    const agent = host.context.agents.get(id)
    if (agent) {
      const events = typeof agent.session.readEvents === 'function' ? await agent.session.readEvents() : agent.session.snapshotEvents()
      if (events.length) return { events }
    } else {
      await host.context.sessionPersistence.flush()
      await using handle = await host.context.sessionPersistence.open(id, 'read')
      const events: SessionEvent[] = []
      for (let offset = 0; ; ) {
        const { events: batch } = await handle.read(offset, 512)
        if (!batch.length) break
        events.push(...batch)
        offset += batch.length
      }
      if (events.length) return { events }
    }
  } catch {
    // No local Session was ever created for this Ticket, which is the normal case since the A2A cutover.
  }
  return { events: [], note: remoteTranscriptNote(host.store.tickets.get(ticketId), ticketId) }
}

const ROUTES: readonly Route[] = [
  ['tickets', read => {
    const host = main(read), tickets = host.store.tickets.list()
    const card = (ticket: Ticket) => ({ ...ticketCard(ticket), ...host.sessions.modelRetry(runningAssignment(ticket) && workerSessionId(ticket.id)) })
    return list(read, (offset, count) => tickets.slice(offset, offset + count).map(card))
  }],
  ['triggers', read => {
    const { store } = main(read)
    return list(read, (offset, count) => store.read.recentTriggers(offset, count).map(item => triggerCard(item, store.triggers.disposition(item.id))))
  }],
  ['threads', read => {
    const { store } = main(read)
    const threads = store.read.subscribedThreads().sort((a, b) => (b.lastAt ?? b.createdAt).localeCompare(a.lastAt ?? a.createdAt))
    return list(read, (offset, count) => threads.slice(offset, offset + count).map(thread => threadCard(thread, threadTitle(store, thread))))
  }],
  ['thread/', read => {
    const { host, rest, ticketId } = read
    const thread = host.store.threads.get(rest)
    const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
    // Worker Sessions may only read threads their own ticket subscribes to or follows.
    if (!thread || (ticketId && !(thread.subscriptions.includes(ticketId) || ticket?.follows?.some(follow => follow.thread === rest)))) {
      throw new Error('Unknown or inaccessible thread')
    }
    const { store } = host
    const { read: _read, tickets: ids, ...card } = threadCard(thread, threadTitle(store, thread))
    const page = list(read, (offset, count) => store.read.threadPage(thread.key, offset, count).map(triggerLine))
    // Worker sessions cannot inspect other tickets or decisions on a shared thread.
    if (ticketId) return { ...card, ...page }
    const tickets = ids.flatMap(id => { const found = store.tickets.get(id); return found ? [ticketCard(found)] : [] })
    const decisions = store.decisions.byThread(thread.key).slice(-THREAD_DECISIONS).reverse().map(decisionCard)
    return { ...card, tickets, decisions, ...page }
  }],
  ['decisions', read => list(read, (offset, count) => main(read).store.read.recentDecisions(offset, count).map(decisionCard))],
  ['decision/', read => {
    const decision = main(read).store.decisions.get(read.rest)
    if (!decision) throw new Error('Unknown decision')
    return decisionDetails(decision)
  }],
  // The roster and the conversations, so a reader can address a resident's real Session, hierarchy, policy, and triggers.
  ['superagents', read => {
    const { store } = main(read)
    const all = store.team.superagents.list()
    const root = all.find(member => isRootSuperagent(member))
    const rootId = root?.id ?? ALICE_ID
    const rootHome = root?.sessionCapabilities?.homeCwd ?? '.'
    const byId = new Map(all.map(member => [member.id, member]))
    const tree = buildWorkspaceTree(
      all.filter(member => superagentResident(member) && !isRootSuperagent(member)).map(member => ({
        id: member.id,
        name: member.name,
        directory: member.directory,
        layer: superagentLayerOf(member),
        roleKind: member.roleKind,
        parentSessionId: member.parentSessionId,
        disabled: member.disabled,
        resident: superagentResident(member),
        level: member.level ?? 1,
        status: member.status,
        sessionId: sessionIdOfSuperagent(member),
      })),
      rootHome,
      root?.name ?? 'Alice',
      rootId,
    )
    const nodeById = new Map(tree.nodes.map(node => [node.id, node]))
    const rows = all.map(member => {
      if (member.role === 'human') {
        return { id: member.id, name: member.name, role: member.role }
      }
      const rootMember = isRootSuperagent(member)
      const node = nodeById.get(member.id)
      const parentMember = node?.parentId ? byId.get(node.parentId) : undefined
      const effectiveParentSessionId = rootMember
        ? undefined
        : parentMember ? sessionIdOfSuperagent(parentMember) : node?.parentId
      const parentSource = rootMember ? 'root' as const : node?.parentSource
      return {
        id: member.id, name: member.name, role: member.role,
        resident: superagentResident(member),
        ...rootMember ? { isRoot: true } : {},
        ...member.legacyId ? { legacyId: member.legacyId } : {},
        layer: superagentLayerOf(member), level: member.level ?? 1, sessionId: sessionIdOfSuperagent(member),
        ...member.agentPreset ? { agentPreset: member.agentPreset } : {},
        ...member.roleKind !== undefined ? { roleKind: member.roleKind } : {},
        ...member.parentSessionId ? { parentSessionId: member.parentSessionId } : {},
        ...effectiveParentSessionId ? { effectiveParentSessionId } : {},
        ...parentSource ? { parentSource } : {},
        ...node?.parentWarning ? { parentWarning: node.parentWarning } : {},
        ...member.toolPolicy ? { toolPolicy: member.toolPolicy } : {},
        ...member.triggers?.length ? { triggers: member.triggers } : {},
        ...member.directory ? { directory: member.directory } : {},
        ...member.workspaceId ? { workspaceId: member.workspaceId } : {},
        ...member.host ? { host: member.host } : {},
        ...member.disabled ? { disabled: member.disabled } : {},
        ...member.capabilities?.length ? { capabilities: member.capabilities } : {},
      }
    })
    return list(read, (offset, count) => rows.slice(offset, offset + count))
  }],
  ['workspaces', read => {
    const host = main(read)
    const rows = (host.listLocalWorkspaces?.() ?? []).map(workspace => ({
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      ...workspace.residentPmId ? { resident_pm_id: workspace.residentPmId } : {},
      ...workspace.residentPmName ? { resident_pm_name: workspace.residentPmName } : {},
    }))
    return list(read, (offset, count) => rows.slice(offset, offset + count))
  }],
  ['presets', async read => {
    const host = main(read)
    const rows = host.listAgentPresets
      ? await host.listAgentPresets()
      : await listSelectablePresets(host.context, {
        ...host.hasSuperAgentToken !== undefined ? { hasSuperAgentToken: host.hasSuperAgentToken } : {},
      })
    return list(read, (offset, count) => rows.slice(offset, offset + count))
  }],
  ['sessions', async read => {
    const host = main(read)
    const rows = host.listPromotableSessions
      ? await host.listPromotableSessions(read.signal)
      : await listPromotableSessions({
        context: host.context,
        store: host.store,
        masterId: host.masterId,
        ...host.personSeatSessionId ? { personSeatSessionId: host.personSeatSessionId } : {},
        localWorkspaces: host.listLocalWorkspaces?.() ?? [],
        ...read.signal ? { signal: read.signal } : {},
      })
    return list(read, (offset, count) => rows.slice(offset, offset + count))
  }],
  ['teams', read => {
    const { store } = main(read)
    const rows = store.team.teams.list().map(team => ({
      id: team.id, name: team.name, kind: team.kind, memberIds: team.memberIds,
      ...team.leadId ? { leadId: team.leadId } : {},
      ...team.roomId ? { roomId: team.roomId } : {},
      ...team.closed ? { closed: team.closed } : {},
    }))
    return list(read, (offset, count) => rows.slice(offset, offset + count))
  }],
  ['settings', read => main(read).settings.view()],
  ['settings/', read => text(read, JSON.stringify(main(read).settings.block(read.rest)))],
  ['prompts', read => {
    const host = main(read), current = host.prompts.current(), status = host.sessions.status()
    const history = host.prompts.history(read.offset, Math.min(read.limit ?? 20, 50)), skills = host.prompts.skills(current.config).map(([name]) => name)
    // The built-in parts whose text changed since the team overrode them, and those this version no longer has, which the
    // panel shows and the next save drops.
    const changes = host.prompts.defaultChanged(current.config)
    const changed = changes.filter(item => !item.removed).map(item => item.part)
    const removed = changes.filter(item => item.removed).map(item => item.part)
    return { revision: status.revision, read: `prompts/${current.revision}`, notification_pending: status.notificationPending,
      ...changed.length ? { default_changed: changed } : {}, ...removed.length ? { removed_parts: removed } : {},
      sessions: status.sessions.map(session => ({ session_id: session.sessionId, revision: session.revision })),
      skills: { built_in: skills.filter(name => !(name in current.config.skills)).map(name => `dsh-superagent-${name}`),
        team: Object.keys(current.config.skills).map(name => `dsh-superagent-${name}`) },
      items: history.revisions.map(({ previousRevision, savedAt, ...version }) =>
        ({ ...version, previous_revision: previousRevision, saved_at: savedAt })),
      next_offset: history.next_offset }
  }],
  // A worker Session may read only its current prompt revision and revisions it previously ran under.
  ['prompts/', read => {
    const { host, resource, rest, sessionId, ticketId } = read
    const prompts = host.prompts
    const bound = host.promptVersion(sessionId)
    const parts = () => Object.fromEntries(Object.entries(builtInParts()).map(([key, part]) => [key, part.text]))
    const version = rest === 'current' ? bound : rest === 'defaults' && !ticketId ? { revision: 0, config: defaultPrompts(), parts: parts() }
      : /^\d+$/.test(rest) ? (Number(rest) === 0 && prompts.current().revision === 0 ? prompts.current() : prompts.version(Number(rest))) : undefined
    if (!version || (ticketId && !host.mayRead(sessionId, version.revision))) throw new Error('Unknown or inaccessible prompt version')
    return text({ ...read, resource: rest === 'current' ? `prompts/${version.revision}` : resource }, JSON.stringify(version))
  }],
  ['prompt-preview/', read => {
    const body = main(read).pages.get(`${read.sessionId}:${read.resource}`)
    if (body === undefined) throw new Error('Unknown preview for this Session')
    return text(read, body)
  }],
  ['models', async read => {
    const host = main(read), catalog = await readModelCatalog(host.context), settings = host.store.settings()
    const roles = { orchestrator: settings.eval.model, worker: settings.executor.model }
    return { default: catalog.default, roles, failures: catalog.failures,
      providers: catalog.groups.map(group => ({ id: group.id, name: group.name, count: group.models.length, read: `models/${group.id}` })) }
  }],
  ['models/', async read => {
    const models = (await readModelCatalog(main(read).context)).groups.find(group => group.id === read.rest)?.models
    if (!models) throw new Error('Unknown model provider')
    return list(read, (offset, count) => models.slice(offset, offset + count))
  }],
  ['feishu/', async read => {
    const source = trigger(read.host, read.rest.split('/')[0]!, read.ticketId)
    const ref = feishuRef(source)
    if (!ref) throw new Error('A Feishu source trigger is required')
    const commands = read.host.commands.withSignal(read.signal)
    return sourcePage(read, 'feishu', () => feishuRead(commands, ref, read.resource, read.host.feishuPageSize()))
  }],
  ['github/', read => sourcePage(read, 'github', () => readGithub(read.host.commands.withSignal(read.signal), read.resource))],
  ['trigger/', async read => {
    const { host, rest, ticketId, offset, signal } = read
    if (!rest || rest.includes('/')) throw new Error('Unknown context resource')
    const found = trigger(host, rest, ticketId)
    const ref = feishuRef(found)
    // Redact decision IDs, other tickets, and unreachable neighbour triggers when a worker session reads a trigger.
    const ticket = ticketId ? host.store.tickets.get(ticketId) : undefined
    const shown = (item: Trigger | undefined) => item && (!ticket || readable(host, ticket, item)) ? item : undefined
    const disposition = host.store.triggers.disposition(found.id)
    const visible = disposition && ticket ? { ...disposition, decisionId: undefined, fanout: disposition.fanout.filter(id => id === ticket.id) }
      : disposition
    // Omit card preview and self-reference because this resource returns the full text.
    const { preview: _preview, chars: _chars, read: _read, ...card } = triggerCard(found, visible)
    const parent = found.source === 'feishu' && typeof found.meta.parentId === 'string' ? found.meta.parentId : undefined
    const repliedTo = shown(parent ? host.store.triggers.get(feishuTriggerId(parent)) : undefined)
    const neighbours = host.store.read.neighbours(threadKey(found.threads[0]!), found.at, found.id)
    const around = { before: shown(neighbours.before), after: shown(neighbours.after) }
    return { ...card, ...await host.sourceLink(found, signal), acknowledgement: host.store.replyStatus(key('ack', found.id)) ?? 'not_requested',
      ...(ref ? { context: feishuReferences(ref) } : {}),
      ...(offset === 0 ? {
        ...repliedTo ? { replied_to: triggerLine(repliedTo) } : {},
        around: { ...around.before ? { before: triggerLine(around.before) } : {}, ...around.after ? { after: triggerLine(around.after) } : {} },
      } : {}),
      ...text(read, found.text) }
  }],
  ['ticket/', async read => {
    const { host, resource, rest, ticketId, signal } = read
    const [id, section, part, ...more] = rest.split('/')
    if (!id || more.length) throw new Error('Unknown context resource')
    if (ticketId && ticketId !== id) throw new Error('Ticket does not belong to this worker')
    const ticket = host.store.tickets.get(id)
    if (!ticket) throw new UserError('unknownTicket')
    if (section === undefined) {
      const running = runningAssignment(ticket) && workerSessionId(ticket.id)
      const retry = 'sessions' in host ? (host as MainResourceHost).sessions.modelRetry(running) : {}
      // Merge subscribed threads (including context-only subscriptions) and source-bound threads without duplicates.
      const bound = new Set((ticket.follows ?? []).map(follow => follow.thread))
      const subscribed = host.store.read.subscribedThreads().filter(thread => thread.subscriptions.includes(id))
      const marked = (key: string, context: boolean): TicketThread =>
        ({ thread: key, ...context ? { context: true } : {}, ...bound.has(key) ? { bound: true } : {} })
      const threads = [...subscribed.map(thread => marked(thread.key, !!thread.context?.includes(id))),
        ...[...bound].filter(key => !subscribed.some(thread => thread.key === key)).map(key => marked(key, false))]
      return { ...ticketDetails(ticket, threads, batchOf(host, ticket), !!ticketId), ...retry }
    }
    if (section === 'assignments' || section === 'inputs') {
      if (part !== undefined) throw new Error('Unknown context resource')
      const size = Math.min(read.limit ?? (section === 'assignments' ? ASSIGNMENTS : INPUTS), 50)
      const { items, next_offset } = section === 'assignments'
        ? newestPage(ticket.assignments, read.offset, size, item => assignmentLine(ticket, item), resource)
        : newestPage(ticket.inputs, read.offset, size, input => inputLine(ticket, input, !!ticketId), resource)
      return { items, next_offset: next_offset ?? null }
    }
    let body: string
    if (section === 'input' && part) {
      // Render the input on demand with its resolved source link, matching either its short key or full input ID.
      const input = ticket.inputs.find(item => key(item.id) === part || item.id === part)
      const trigger = input?.kind === 'trigger' ? host.store.triggers.get(input.triggerId) : undefined
      const card = trigger && input?.kind === 'trigger' ? triggerMessage(trigger, await host.sourceLink(trigger, signal), input.note) : undefined
      const message = input && inputMessage(input, card)
      if (message === undefined) throw new Error('Unknown ticket input')
      body = message
    } else if (section === 'message' && part && /^\d+$/.test(part)) {
      const { events, note } = await transcript(host, id)
      const entry = events[Number(part)] ? transcriptEntry(events[Number(part)]!) : undefined
      if (entry) body = JSON.stringify(entry)
      else if (note) body = note
      else throw new Error('Unknown transcript entry')
    } else if (section === 'report' && part) {
      const report = ticket.assignments.find(item => item.id === part)?.report
      if (!report) throw new Error('Unknown assignment report')
      body = report.summary
    } else if (part !== undefined) throw new Error('Unknown context resource')
    else if (section === 'assignment') body = ticket.execution?.assignment ?? ''
    else if (section === 'result') body = latestReport(ticket)?.summary ?? ''
    else if (section === 'transcript') {
      const { events, note } = await transcript(host, id)
      body = note ?? events.flatMap((event, index) => {
        const entry = transcriptEntry(event)
        const said = entry?.message.content.map(block => block.type === 'text' ? block.text : `[${block.type}]`).join(' ') ?? ''
        return entry ? [{ type: entry.type, preview: preview(said).slice(0, 80), chars: JSON.stringify(entry).length,
          read: `ticket/${id}/message/${index}` }] : []
      }).reverse().map(event => JSON.stringify(event)).join('\n')
    } else throw new Error('Unknown context resource')
    return text(read, body)
  }],
]

/**
 * Read a paginated resource for the main Session or a ticket's worker Session.
 * Legacy prefixes (`event/`, `task/`, `observation/`) remain accepted so references in older Session history stay readable.
 * The value is cleaned on the way out: DSH accepts only lossless JSON, so a key that holds `undefined` would fail its check.
 */
export async function readResource(host: ResourceHost, resource: string, offset: number, limit: number | undefined, ticketId?: string,
  signal?: AbortSignal, callerSessionId?: string) {
  const name = resource.replace(/^event\//, 'trigger/').replace(/^task\//, 'ticket/').replace(/^observation\//, 'decision/')
  const route = ROUTES.find(([route]) => route.endsWith('/') ? name.startsWith(route) : name === route)
  if (!route) throw new Error('Unknown context resource')
  const sessionId = ticketId ? workerSessionId(ticketId) : callerSessionId ?? host.masterId
  const rest = route[0].endsWith('/') ? name.slice(route[0].length) : ''
  return losslessJson(await route[1]({ host, resource: name, rest, offset, sessionId, ...limit ? { limit } : {}, ...ticketId ? { ticketId } : {},
    ...signal ? { signal } : {} }))
}
