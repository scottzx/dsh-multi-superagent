/** Idempotent message delivery to DSH agents across Session restarts. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type ContextFormed, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { TEAM_MENTION_LIMIT, UserError, sessionIdOfSuperagent, superagentActive, type EngineForTeamPanel, type Superagent, type TeamDeliveryMode } from '../core/index.ts'
import type { Sessions } from './sessions.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-superagent': { kind: 'dsh-superagent' } & ContextFormed
  }
}

type Seen = { ids: Set<string>; loaded?: Promise<void> }
/** The id of the message delivered under `requestId`, the same on every retry. */
export const messageId = (requestId: string) => MessageId(`dsh-superagent:${requestId}`)
/** Extracts the idempotency key from current or legacy plugin message sources. */
function deliveryId(message: UserMessage): string | undefined {
  // Persisted sources may predate the current producer-specific source map.
  const source: { kind: string; plugin?: unknown; rpcId?: unknown } = message.source
  if (source.kind === 'dsh-superagent' || (source.kind === 'plugin' && source.plugin === 'dsh-superagent')) return message.id
  // Requests admitted by the former user RPC retain their original attribution.
  if (source.kind === 'user' && 'rpcId' in source && typeof source.rpcId === 'string') return messageId(source.rpcId)
}

/**
 * Delivers messages to DSH agents at most once per request ID across active and restored Sessions.
 * Tracks delivered message IDs from live Session events, persisted history, and pending inboxes so retries from `Sessions` do not duplicate messages,
 * and marks delivered messages with `dsh-superagent`'s own source (`dsh-superagent`) rather than user RPCs so they are never mistaken for messages written by a person.
 */
export class AgentDelivery {
  private readonly seen = new WeakMap<Session, Seen>()
  constructor(private readonly ctx: Context) {
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'user/message') return
      const id = deliveryId(event.data)
      if (id) this.seen.get(session)?.ids.add(id)
    })
  }
  private async history(agent: Agent): Promise<Seen> {
    let seen = this.seen.get(agent.session)
    if (!seen) { seen = { ids: new Set() }; this.seen.set(agent.session, seen) }
    const state = seen
    state.loaded ??= (async () => {
      await this.ctx.sessionPersistence.flush()
      await using handle = await this.ctx.sessionPersistence.open(agent.id, 'read')
      for (let offset = 0; ; ) {
        const { events } = await handle.read(offset, 512)
        if (!events.length) break
        for (const event of events) {
          if (event.type !== 'user/message') continue
          const id = deliveryId(event.data)
          if (id) state.ids.add(id)
        }
        offset += events.length
      }
    })().catch(error => { state.loaded = undefined; throw error })
    await state.loaded
    return state
  }
  async holds(agent: Agent, requestId: string): Promise<boolean> {
    const id = messageId(requestId)
    return (await this.history(agent)).ids.has(id) || [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => deliveryId(message) === id)
  }
  /** Delivers once to the selected inbox, or injects into history without waking the agent, and flushes Session persistence before acknowledging the producer. */
  async send(agent: Agent, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, signal: AbortSignal, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    signal.throwIfAborted()
    const seen = await this.history(agent)
    signal.throwIfAborted()
    if (this.ctx.agents.get(agent.id) !== agent) throw new Error('Delivery target was disposed')
    authorize?.()
    const id = messageId(requestId)
    const pending = [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(message => deliveryId(message) === id)
    if (!seen.ids.has(id) && !pending) {
      const source = typeof mode === 'object' ? { kind: 'dsh-superagent' as const, form: 'notice' as const, summary: mode.inject }
        : { kind: 'dsh-superagent' as const, form: 'relay' as const }
      const message = freezeMessage({ id, role: 'user' as const, content: [{ type: 'text' as const, text }], source })
      if (typeof mode === 'object') { agent.inject(message); seen.ids.add(id) }
      else if (mode === 'steer') agent.steer(message)
      else agent.followup(message)
    }
    accepted?.()
    await this.ctx.sessionPersistence.flush()
  }
}

/** Normalized external event delivery payload shared across HTTP webhooks and MCP/adapter callers. */
export interface TeamDeliveryRequest {
  source: string
  eventId: string
  eventType?: string
  summary: string
  /** Delivery preference: `'auto'` (default: direct chat first, then group, then all-hands), `'direct'`, or `'group'`. */
  mode?: TeamDeliveryMode
  teamId?: string
  at?: readonly string[]
  fallback?: boolean
  taskId?: string
  triggerId?: string
  replyTo?: string
}

/** Result returned by `TeamMessageDelivery.deliver`. */
export interface TeamDeliveryResponse {
  deduped: boolean
  /** `'direct'` when delivered straight to a specialist's native 1:1 DSH Session (`superagent-<id>`); `'group'` when delivered into a Team group. */
  channel: 'direct' | 'group'
  routed: 'direct' | 'fallback'
  /** Target native DSH session id (`superagent-<id>`, or the superagent's own `sessionId`) when `channel === 'direct'`. */
  sessionId?: string
  /** Target Team id when `channel === 'group'`. */
  teamId?: string
  messageId: string
  woke: string[]
}

/** Host dependencies required by `TeamMessageDelivery`. */
export interface TeamMessageDeliveryHost {
  readonly engine: Pick<EngineForTeamPanel, 'notifyTeamEvent' | 'superagents'>
  /** DSH session delivery port for direct 1:1 specialist notifications (idempotent via `AgentDelivery`). */
  readonly sessions?: Pick<Sessions, 'holds' | 'prompt' | 'promptedId'>
  ensureSuperagentSession?(superagent: Superagent): Promise<void>
}

/** The Session a 1:1 message goes to: the superagent's own `sessionId` when it has one, `superagent-<id>` otherwise. */
const directSessionId = (superagent: Pick<Superagent, 'id' | 'sessionId'>): string => sessionIdOfSuperagent(superagent)

function directEventMessage(request: TeamDeliveryRequest): string {
  return JSON.stringify({
    kind: 'direct_event',
    source: request.source,
    event_id: request.eventId,
    ...request.eventType ? { event_type: request.eventType } : {},
    summary: request.summary,
    ...request.taskId ? { task_id: request.taskId } : {},
    ...request.triggerId ? { trigger_id: request.triggerId } : {},
    note: 'This notification was delivered directly to your 1:1 private session. Reply here directly to the user; do not post into group chats unless explicitly requested.',
  })
}

/**
 * Unified message delivery facade: prefers direct 1:1 delivery to a specialist's native DSH Session (`superagent-<id>`,
 * or the custom `sessionId` of a superagent promoted from an ordinary Session)
 * via idempotent `AgentDelivery`, and falls back to Team group delivery (`Teams.notifyEvent`) for explicit `teamId`,
 * `mode: 'group'`, multi-recipient coordination, or `all-hands` fallback.
 */
export class TeamMessageDelivery {
  private readonly directDelivered = new Set<string>()
  constructor(private readonly host: TeamMessageDeliveryHost) {}
  /** Deliver an external event with direct-session-first routing (`mode: 'auto'` by default). */
  async deliver(request: TeamDeliveryRequest): Promise<TeamDeliveryResponse> {
    const mode: TeamDeliveryMode = request.mode ?? 'auto'
    const requested = [...new Set(request.at ?? [])]
    if (requested.length > TEAM_MENTION_LIMIT) throw new UserError('tooManyMentions', { limit: String(TEAM_MENTION_LIMIT) })
    const allowFallback = request.fallback !== false

    // Priority 1: Direct delivery into the target specialist's native 1:1 DSH Session (`superagent-<id>`).
    if (request.teamId === undefined && mode !== 'group') {
      if (requested.length === 1) {
        const targetId = requested[0]!
        const target = this.host.engine.superagents().find(item => item.id === targetId)
        if (target && target.role !== 'human' && superagentActive(target) && this.host.sessions) {
          const sessionId = directSessionId(target)
          const requestId = `team-event:${request.source}:${request.eventId}`
          const dedupeKey = `${sessionId}:${requestId}`
          const messageId = String(this.host.sessions.promptedId(requestId))
          if (this.directDelivered.has(dedupeKey) || await this.host.sessions.holds(sessionId, requestId)) {
            this.directDelivered.add(dedupeKey)
            return { deduped: true, channel: 'direct', routed: 'direct', sessionId, messageId, woke: [] }
          }
          this.directDelivered.add(dedupeKey)
          try {
            await this.host.ensureSuperagentSession?.(target)
            await this.host.sessions.prompt(sessionId, requestId, directEventMessage(request), 'queue')
          } catch (error) {
            this.directDelivered.delete(dedupeKey)
            throw error
          }
          return { deduped: false, channel: 'direct', routed: 'direct', sessionId, messageId, woke: [target.id] }
        }
        if (mode === 'direct' && !allowFallback) {
          if (!target || target.role === 'human') throw new UserError('unknownSuperagent', { superagent: targetId })
          if (!superagentActive(target)) throw new UserError('superagentDisabled', { superagent: targetId })
          throw new UserError('unknownTeam')
        }
      } else if (mode === 'direct' && !allowFallback) {
        throw new UserError('unknownTeam')
      }
    }

    // Priority 2 & 3: Explicit group, unique matching project group, or standing `all-hands` fallback.
    const result = this.host.engine.notifyTeamEvent({
      source: request.source,
      eventId: request.eventId,
      ...request.eventType ? { eventType: request.eventType } : {},
      summary: request.summary,
      ...request.teamId ? { teamId: request.teamId } : {},
      ...request.at ? { at: request.at } : {},
      ...request.fallback !== undefined ? { fallback: request.fallback } : {},
      ...request.taskId ? { taskId: request.taskId } : {},
      ...request.triggerId ? { triggerId: request.triggerId } : {},
      ...request.replyTo ? { replyTo: request.replyTo } : {},
    })
    if (!result.deduped && result.woke.length && this.host.ensureSuperagentSession) {
      const byId = new Map(this.host.engine.superagents().map(item => [item.id, item]))
      for (const id of result.woke) {
        const superagent = byId.get(id)
        if (superagent) await this.host.ensureSuperagentSession(superagent)
      }
    }
    return {
      deduped: result.deduped,
      channel: 'group',
      routed: result.routed,
      teamId: result.teamId,
      messageId: result.message.id,
      woke: result.woke,
    }
  }
}
