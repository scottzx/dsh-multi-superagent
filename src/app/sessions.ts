/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for the orchestrator, superagent, and companion DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, superagentActive, type Superagent, type Ticket } from '../core/index.ts'
import { pmOfCompanionSession } from './companion.ts'
import { findSuperagentBySession } from '../executor/superagent.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import { MissingToolRecovery, type RecoveryRole } from './missing-tool-recovery.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { companionSection, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import type { DirectMessageRow } from './views/teams.ts'

/**
 * The part of DSH's working-directory service this plugin uses: the directory a Session runs in, and a durable change of it.
 */
export interface WorkingDirectory {
  /** The Session's effective directory, read without filesystem I/O. */
  get(session: Session): string
  /** Change the Session's directory and commit it to its log. The directory must exist. */
  set(agent: Agent, path: string, signal?: AbortSignal): Promise<string>
}

/** Whether two paths name the same directory, even when one of them reaches the other through a symbolic link. */
const sameDirectory = (left: string, right: string): boolean => {
  if (left === right) return true
  try { return realpathSync(left) === realpathSync(right) } catch { return false }
}

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  /** DSH's working-directory service, which owns the directory each Session runs in. */
  readonly workingDirectory: WorkingDirectory
  readonly store: Pick<Store, 'tickets' | 'settings' | 'team' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Bind a resident Session in 1ACP's Workbench `session_bindings` table so `:36814` can route to it. */
  bindSession?(sessionId: string): Promise<void>
  /** Tools to register on the main Session or on `superagent`'s specialist Session. */
  tools(agent: Agent, target: { superagent?: Superagent }): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section and tools.
 */
interface SessionBinding { disposers: (() => void)[] }

/**
 * The agent presets the main Session and the specialist Sessions are created with, which the bundle's patch defines.
 * `WORKER_PRESET` is kept only because `cordis.patch.yml` still declares it for historical Sessions.
 */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router', SUPERAGENT_PRESET = 'dsh-superagent-superagent'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/** What the main Session (Bob) is told if anything attempts a local execution tool outside his orchestration/dispatch tools. */
const DISPATCH_ONLY = 'Bob has no execution tools; dispatch work through a ticket or a superagent group instead of running commands or reading files directly.'

/**
 * The two memory search tools inherited from the tdai-memory profile plugin. Memory is written per agent but readable
 * across every specialist's store, so Bob and each specialist may call them with `scope: all`; they are the only inherited
 * tools Bob gets, while a specialist also inherits 1ACP's coordinator tools below.
 */
const MEMORY_TOOLS = ['tdai_memory_search', 'tdai_conversation_search']
const MEMORY_TOOL_SET = new Set<string>(MEMORY_TOOLS)
/**
 * The frozen 1ACP Step 1 Layer A coordinator tools: who this Session is, binding it in the Workbench, talking across
 * Sessions, and the role rules it runs under. `oneagents-acp` registers them on DSH `ctx.tools` (and on `/1agents-acp/mcp`),
 * so a resident specialist calls them directly instead of going through proxy glue that this plugin used to own.
 */
export const ONEAGENTS_LAYER_A_TOOLS = ['session_identity', 'session_bind', 'conversation_send', 'conversation_reply',
  'conversation_inbox', 'role_rules_get'] as const
/**
 * The frozen 1ACP Step 1 Layer B coordinator tools: dispatch and task traffic, approvals, execution templates, exemplars, and
 * telemetry. `oneagents-acp` registers them on DSH `ctx.tools` (and on `/1agents-acp/mcp`) as well, so a resident specialist
 * dispatches, reviews and approves through them instead of a proxy tool of this plugin.
 */
export const ONEAGENTS_LAYER_B_TOOLS = ['task_dispatch', 'task_get', 'task_list', 'task_continue', 'task_cancel', 'task_review',
  'approval_list', 'approval_answer', 'target_list', 'exemplar_capture', 'telemetry_read'] as const
/**
 * Tools a resident superagent may call: its org and group tools, the inherited cross-agent memory search, and 1ACP's Layer A
 * and Layer B coordinator tools. It has no file, shell, or research tools. Those stay on temporary workers.
 */
const SUPERAGENT_TOOLS = ['superagent_team_report', 'superagent_team_message', 'superagent_team_read', 'superagent_team_add_member',
  'superagent_team_remove_member', 'superagent_team_spawn_subagent', 'superagent_team_propose', 'superagent_team_dispatch',
  ...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS]
const SUPERAGENT_TOOL_SET = new Set<string>(SUPERAGENT_TOOLS)
/** Read-only tools for a companion Session. It does not get a shell or file writes. */
const COMPANION_TOOLS = ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'skill']
const COMPANION_TOOL_SET = new Set<string>(COMPANION_TOOLS)
/** Returned by the hard guard. `restrict` hides inherited tools; this still refuses one that a preset registers later. */
const COMPANION_READ_ONLY = 'This companion Session is read-only. It cannot run commands or write files.'
const SUPERAGENT_DISABLED = 'This superagent is disabled; new work waits until it is enabled'
const SUPERAGENT_DELEGATE_ONLY = 'A resident superagent does not run commands, edit files, or research locally. Dispatch implementation and research with task_dispatch to a temporary worker, review its report with task_review, and answer approvals with approval_list or approval_answer; that keeps this context clean.'

/**
 * Whether `superagentId` still has an open team Ticket it delegated. A `waiting` team task does not clear this:
 * the specialist can still approve that Ticket after its own turn has ended.
 */
export function hasOpenDelegatedTicket(tickets: readonly Ticket[], superagentId: string): boolean {
  return tickets.some(ticket => liveTicket(ticket) && ticket.mandate.basis.via === 'team' && ticket.mandate.basis.delegator === superagentId)
}

/**
 * Why a superagent tool call is refused, or undefined when it may run.
 * Its org and group tools, the inherited memory search, and 1ACP's Layer A and Layer B coordinator tools need no working task.
 * Every other tool, including the shell, file edits, and local research, is refused: a resident superagent dispatches that
 * work with `task_dispatch`.
 */
export function superagentToolGuard(input: { member: Pick<Superagent, 'disabled'> | undefined; tool: string; working: boolean; openDelegated: boolean }): string | undefined {
  if (!input.member || !superagentActive(input.member)) return SUPERAGENT_DISABLED
  if (SUPERAGENT_TOOL_SET.has(input.tool)) return undefined
  return SUPERAGENT_DELEGATE_ONLY
}
/**
 * The guard call one superagent's tool makes, with the facts it reads fresh from the store: whether a team task of this
 * superagent is working, and whether it still has an open Ticket it delegated. The native Session's `tools.guard` and the
 * ACP MCP endpoint both go through this, so the two surfaces cannot refuse different calls.
 */
export function superagentToolRefusal(store: Pick<Store, 'team' | 'tickets'>, superagentId: string, tool: string): string | undefined {
  const working = store.team.teams.list().some(team => store.team.tasks.list(team.id)
    .some(task => task.assigneeId === superagentId && task.state === 'working' && task.turn && task.turn.state !== 'ended'))
  return superagentToolGuard({ member: store.team.superagents.get(superagentId), tool, working,
    openDelegated: hasOpenDelegatedTicket(store.tickets.list(), superagentId) })
}
/**
 * Creates and decorates the orchestrator, specialist, and companion DSH `Agent` sessions with role models, system prompt sections from `Prompts`, and restricted tool sets.
 * `Runtime`, `SuperagentRunnerImpl`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 * When a gateway replaces a missing tool call with its plain-text stop, queues bounded corrections (at most two consecutive) for a master, superagent, or companion Session.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  /** Corrections for gateway stops that never become a tool call, so `tools.guard` cannot answer them. */
  private readonly missingTools = new MissingToolRecovery(requestId => String(this.promptedId(requestId)))
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
      this.missingTools.clear(agent.id)
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
      this.recoverMissingTool(agent.id, event)
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const agent = ctx.agents.get(sessionId as SessionId)
        const companion = pmOfCompanionSession(sessionId)
        // A promoted superagent addresses a `session-<uuid>`, so the roster decides, not the id's prefix.
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET
          : companion ? SUPERAGENT_PRESET
            : findSuperagentBySession(sessionId, this.host.store.team.superagents.list()) ? SUPERAGENT_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /**
   * Resolves or creates session `id`, initializes its role model, decorates it with prompts/skills/tools, sets `danger-full-access`
   * on the orchestrator only, and renames it to `title`. A specialist and a companion own the directory they are given.
   */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'superagent' | 'companion'): Promise<Agent> {
    const ctx = this.ctx
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    const existed = !('error' in result)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'orchestrator' ? ROUTER_PRESET : SUPERAGENT_PRESET })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    const agent = result.agent
    // A specialist and a companion own their directory: a Session that still runs in another one is moved, so its next request
    // reads the brief of its own directory rather than the one it had.
    if (existed && (role === 'superagent' || role === 'companion')) await this.moveTo(agent, cwd)
    const settings = this.host.store.settings()
    const model = role === 'orchestrator' ? settings.eval.model : settings.executor.model
    try {
      await initializeRoleModel(ctx, agent, model)
    } catch (error) {
      // Fall back to DSH's default model rather than leaving a newly created Session half-initialized and undeliverable.
      ctx.logger.warn('dsh-superagent: configured %s model (%s/%s) is unavailable, falling back to DSH default: %s',
        role, model?.provider ?? '', model?.model ?? '', String(error))
    }
    await this.decorate(agent)
    // A companion and a resident superagent stay on the preset's own permission. They never receive `danger-full-access`.
    if (role === 'orchestrator') ctx.permissionPresets.set(agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    // A resident specialist session is bound in the Workbench `session_bindings` table as soon as it exists, so `:36814`
    // can route to it without waiting for a manual `session_bind`. A failed bind never breaks provisioning.
    if (role === 'superagent') {
      void this.host.bindSession?.(id).catch(error => this.ctx.logger.warn(
        'dsh-superagent could not bind superagent session %s: %s', id, String(error)))
    }
    return agent
  }
  /**
   * The Agent of a Session, resolved without waking or creating anything. A Session that has no durable log yields an error
   * result so `holds()` can answer `false`.
   */
  private async resolveSessionAgent(sessionId: string): Promise<{ agent: Agent } | { error: unknown }> {
    return this.ctx.sessionController.resolveAgent(sessionId as SessionId)
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const resolved = await this.resolveSessionAgent(sessionId)
    return !('error' in resolved) && await this.agentDelivery.holds(resolved.agent, key(requestId))
  }
  /**
   * Move a live Session to the directory its role owns, when it still runs in another one. DSH reads `AGENTS.md` from the
   * working directory, so a specialist that stays in its old directory keeps reading the old brief.
   */
  private async moveTo(agent: Agent, cwd: string): Promise<void> {
    if (sameDirectory(this.host.workingDirectory.get(agent.session), cwd)) return
    try {
      // DSH refuses to move a Session to a directory that does not exist.
      if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true })
      await this.host.workingDirectory.set(agent, cwd, this.host.lifetime)
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not move %s to %s: %s', agent.id, cwd, String(error))
    }
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const resolved = await this.resolveSessionAgent(sessionId)
    if ('error' in resolved) throw resolved.error
    await this.agentDelivery.send(resolved.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Reads recent user/assistant text messages and live status from a specialist's native DSH Session without waking it. */
  async readMessages(sessionId: string, options?: { after?: string; limit?: number }): Promise<{ status: 'idle' | 'working' | 'offline'; messages: DirectMessageRow[] }> {
    const id = sessionId as SessionId
    const agent = this.ctx.agents.get(id)
    const status: 'idle' | 'working' | 'offline' = !agent ? 'offline' : agent.status === 'idle' ? 'idle' : 'working'
    let events: readonly SessionEvent[] = []
    if (agent) {
      events = agent.session.snapshotEvents()
    } else {
      await this.ctx.sessionPersistence.flush()
      try {
        await using handle = await this.ctx.sessionPersistence.open(id, 'read')
        const loaded: SessionEvent[] = []
        for (let offset = 0; ; ) {
          const { events: batch } = await handle.read(offset, 512)
          if (!batch.length) break
          loaded.push(...batch)
          offset += batch.length
        }
        events = loaded
      } catch (error) {
        if (error instanceof Error && (error.name === 'SessionPersistenceNotFoundError' || /not found/i.test(error.message))) {
          return { status: 'offline', messages: [] }
        }
        throw error
      }
    }
    const after = options?.after
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)))
    const rows: DirectMessageRow[] = []
    for (const event of events) {
      if (event.type === 'user/message') {
        const text = event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
        if (!text) continue
        const at = new Date(event.time).toISOString()
        if (after && at <= after) continue
        const sourceObj = typeof event.data.source === 'object' && event.data.source ? event.data.source as { kind?: unknown; form?: unknown } : undefined
        const source = sourceObj && 'kind' in sourceObj ? String(sourceObj.kind) : undefined
        if (source === 'time-context' || (source === 'dsh-superagent' && sourceObj?.form === 'notice')) continue
        rows.push({
          seq: Number(event.seq),
          id: String(event.data.id ?? `seq-${event.seq}`),
          role: 'user',
          text,
          at,
          ...source ? { source } : {},
        })
      } else if (event.type === 'assistant/message') {
        const text = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
        if (!text) continue
        const at = new Date(event.time).toISOString()
        if (after && at <= after) continue
        const msgId = 'id' in event.data.message && event.data.message.id ? String(event.data.message.id) : `seq-${event.seq}`
        rows.push({
          seq: Number(event.seq),
          id: msgId,
          role: 'assistant',
          text,
          at,
        })
      }
    }
    return { status, messages: rows.slice(-limit) }
  }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /**
   * Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet.
   * The main Session is always the orchestrator (never an `origin: 'subagent'` worker), so the ordinary
   * `sessionController` route is correct here.
   */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  /**
   * Decorate the Sessions this plugin owns: the main Session, each specialist, and each companion. A Session of the profile
   * that is none of those (a person's own Session, or a subagent of one) is left exactly as it is.
   */
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const companionPm = pmOfCompanionSession(agent.id)
    if (companionPm) { this.decorateCompanion(agent, companionPm); return }
    const host = this.host
    const master = agent.id === host.masterId
    const superagent = master ? undefined : this.superagentOf(agent)
    if (!master && !superagent) return
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    const role = master ? 'orchestrator' as const : 'superagent' as const
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const composed = host.prompts.compose(version.config, role)
      const who = superagent ? this.personaOf(superagent.id) : ''
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}${who}`
    }, ...(master ? { complete: true } : {}) }))
    const ownTools = new Set<string>()
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, { superagent })) {
      ownTools.add(tool.name)
      register(tool.name, tool.description, tool.schema, tool.execute)
    }
    if (master) {
      // Mask every inherited/preset execution tool (shell, files, jobs, skills, web, subagent, ...) even on pre-existing sessions;
      // tools registered directly above on agent.ctx.tools (orchestrator_* and lead_team_*) remain available, and so do the
      // inherited memory search tools. Bob has no local execution tools either way.
      binding.disposers.push(agent.ctx.tools.restrict({ allow: this.inheritedTools(agent, MEMORY_TOOLS) }),
        agent.ctx.tools.guard(execution => ownTools.has(execution.name) || MEMORY_TOOL_SET.has(execution.name) ? undefined : DISPATCH_ONLY))
    } else if (superagent) {
      binding.disposers.push(...this.superagentOnly(agent, superagent.id))
    }
  }
  /**
   * Who this superagent is, appended to the shared prompt: its name, the capabilities the lead registered, and its persona.
   * Read at each model request, so a change applies to the next turn without recreating the Session.
   */
  private personaOf(id: string): string {
    const superagent = this.host.store.team.superagents.get(id)
    if (!superagent) return ''
    const capabilities = superagent.capabilities?.length ? `\nCapabilities: ${superagent.capabilities.join('; ')}` : ''
    // The persona is the seed of AGENTS.md, which DSH injects from the working directory; naming it here too would say it twice.
    const skills = superagent.skills?.length ? `\nSkills in your scope (assign to delegated workers as needed): ${superagent.skills.join(', ')}` : ''
    const repository = superagent.repository ? `\nGitHub repository you watch: ${superagent.repository}` : ''
    const feishu = superagent.feishuCli ? `\nYour Feishu bot CLI: ${superagent.feishuCli}` : ''
    const directory = superagent.directory ? `\nProject directory you are responsible for: ${superagent.directory}` : ''
    // The removed-tool warning is not repeated here: `runtime/superagent` (prompts/superagent.md) states it verbatim.
    const acpRole = superagent.acpRoleId ? `\nDefault ACP execution target/role: ${superagent.acpRoleId}` : ''
    return `\n\nYou are ${superagent.name} (${superagent.role}).${capabilities}${skills}${repository}${feishu}${directory}${acpRole}`
  }
  /**
   * The superagent identity of `agent`'s Session, or undefined when it is not a superagent Session. Looked up by the
   * Session the superagent actually addresses, so one promoted from an ordinary `session-<uuid>` is found too.
   */
  private superagentOf(agent: Agent): Superagent | undefined {
    return findSuperagentBySession(agent.id, this.host.store.team.superagents.list())
  }
  /**
   * The tools among `names` this Session actually inherits, in their given order. `restrict()` refuses an unknown tool name,
   * so a profile without the plugin that registers one keeps an allow-list of only the names that exist.
   */
  private inheritedTools(agent: Agent, names: readonly string[]): string[] {
    const parent = scopeParentOf(agent)
    return names.filter(name => agent.ctx.tools.get(name) !== undefined || agent.ctx.tools.get(name, parent) !== undefined)
  }
  /**
   * The inherited tools a resident superagent keeps visible: the cross-agent memory search, then 1ACP's Layer A coordinator
   * tools (identity, binding, cross-session talk, role rules) and its Layer B tools (dispatch, tasks, approvals, templates,
   * exemplars, telemetry), skipping any name this profile does not register.
   */
  private inheritedSuperagentTools(agent: Agent): string[] {
    return this.inheritedTools(agent, [...MEMORY_TOOLS, ...ONEAGENTS_LAYER_A_TOOLS, ...ONEAGENTS_LAYER_B_TOOLS])
  }
  /**
   * A superagent Session's tools: its org and group tools, the inherited memory search, and 1ACP's Layer A and Layer B
   * coordinator tools. Those are registered on this Session or inherited and stay visible. `restrict` only names inherited
   * tools, so an empty allow list hides every preset and global tool — including one that reuses an orchestration name — the
   * same way Bob's Session does. `bash`, `read`, `write`, `edit`, `glob`, `grep`, `web_search`, `web_fetch` and `skill` stay
   * stripped, and the guard still refuses them, so implementation and research go to a dispatched worker.
   */
  private superagentOnly(agent: Agent, superagentId: string): (() => void)[] {
    const store = this.host.store
    return [agent.ctx.tools.restrict({ allow: this.inheritedSuperagentTools(agent) }), agent.ctx.tools.guard(execution =>
      // The ACP MCP endpoint runs the very same guard, so an external agent is refused exactly what a native Session is.
      superagentToolRefusal(store, superagentId, execution.name))]
  }
  /** A companion Session: a norms prompt, and read-only tools. It is not a superagent and it is not a worker. */
  private decorateCompanion(agent: Agent, pmId: string): void {
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-companion', order: 9999, interpolate: false,
      // Read the saved prompt version at every model request; a `runtime/companion` override applies to the next turn.
      text: () => companionSection(this.host.prompts.current().config, this.host.store.team.superagents.get(pmId)) }))
    const parent = scopeParentOf(agent)
    const allow = COMPANION_TOOLS.filter(name => agent.ctx.tools.get(name) !== undefined || agent.ctx.tools.get(name, parent) !== undefined)
    binding.disposers.push(agent.ctx.tools.restrict({ allow }),
      agent.ctx.tools.guard(execution => COMPANION_TOOL_SET.has(execution.name) ? undefined : COMPANION_READ_ONLY))
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Master, superagent, and companion only. */
  private recoveryRole(sessionId: string): RecoveryRole | undefined {
    if (sessionId === this.host.masterId) return 'master'
    // A companion id also starts with `superagent-`, so it has to win over the superagent prefix.
    if (pmOfCompanionSession(sessionId)) return 'companion'
    if (findSuperagentBySession(sessionId, this.host.store.team.superagents.list())) return 'superagent'
    return undefined
  }
  /**
   * Queue a correction when this turn's assistant text is only the gateway's missing-tool placeholder and the turn
   * completes, or names no reason. Any other end, a closing host, and a third consecutive stop do not send.
   */
  private recoverMissingTool(sessionId: string, event: { type: string; seq: number; data: unknown }): void {
    const effect = this.missingTools.observe({ sessionId, role: this.recoveryRole(sessionId), closing: this.host.closing(), event })
    if (!effect) return
    if (effect.kind === 'give-up') {
      this.ctx.logger.warn('dsh-superagent: missing-tool recovery stopped for %s at seq %s', effect.sessionId, effect.seq)
      return
    }
    try {
      void Promise.resolve(this.prompt(sessionId, effect.requestId, effect.text, 'queue')).catch(error => {
        this.ctx.logger.warn('dsh-superagent: could not send missing-tool recovery to %s: %s', sessionId, String(error))
      })
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent: could not send missing-tool recovery to %s: %s', sessionId, String(error))
    }
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    this.missingTools.clear(agent.id)
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /**
   * Releases the prompt section, tools and guard registered on the live Session `sessionId`, when this plugin decorated it.
   * A superagent that moves to another Session calls this for the one it no longer addresses, so that Session stops acting as
   * it. A Session that is not live, or that this plugin never decorated, needs nothing released.
   */
  releaseById(sessionId: string): void {
    const agent = this.ctx.agents.get(sessionId as SessionId)
    if (agent) this.release(agent)
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void {
    for (const agent of [...this.bindings.keys()]) this.release(agent)
    this.missingTools.dispose()
  }
}
