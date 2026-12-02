/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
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
import { COACH_TOOL_NAMES, COMPANION_NOTE_TOOL, EXEMPLAR_CAPTURE_TOOL, EXEMPLARS_TOOL, TARGETS_TOOL } from './tools/coach.ts'
import { mandateInstructions, superagentOfSession, ticketOfSession, workerParentSessionId } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { MissingToolRecovery, type RecoveryRole } from './missing-tool-recovery.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, companionSection, type PromptVersion, type Prompts } from './prompts.ts'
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
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session, on `ticket`'s worker Session, or on `superagent`'s specialist Session. */
  tools(agent: Agent, target: { ticket?: Ticket; superagent?: Superagent }): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true }

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router', SUPERAGENT_PRESET = 'dsh-superagent-superagent'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * DSH's parent-owned subagent catalog entry. The v0 continuable payload is read strictly by `dsh-subagent/catalog`:
     * no extra keys, a non-negative integer creation time, and a string label.
     */
    'subagent/catalog': {
      readonly version: 0
      readonly childId: SessionId
      readonly childCreatedAt: number
      readonly mode: 'continuable'
      readonly label: string
    }
  }
}
/** The part of DSH's preset registry used to compose and mount a Session's preset, as `sessionController.create` does. */
interface WorkerPresets {
  resolve(id?: string): Promise<{ id: string }>
  mount(ctx: Context, id: string): Promise<unknown>
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** What the main Session (Bob) is told if anything attempts a local execution tool outside his orchestration/dispatch tools. */
const DISPATCH_ONLY = 'Bob has no execution tools; dispatch work through a ticket or a superagent group instead of running commands or reading files directly.'

/**
 * The two memory search tools inherited from the tdai-memory profile plugin. Memory is written per agent but readable
 * across every specialist's store, so Bob and each specialist may call them with `scope: all`; they are the only
 * inherited tools either role gets.
 */
const MEMORY_TOOLS = ['tdai_memory_search', 'tdai_conversation_search']
const MEMORY_TOOL_SET = new Set<string>(MEMORY_TOOLS)
/**
 * Tools a resident superagent may call: orchestration, group chat, delegation, coach review, the companion note, and the
 * inherited cross-agent memory search. It has no file, shell, or research tools. Those stay on temporary workers.
 */
const SUPERAGENT_TOOLS = ['superagent_team_report', 'superagent_team_message', 'superagent_team_read', 'superagent_delegate',
  'superagent_team_add_member', 'superagent_team_remove_member', 'superagent_team_spawn_subagent', 'superagent_team_propose',
  'superagent_team_dispatch', ...COACH_TOOL_NAMES, COMPANION_NOTE_TOOL, TARGETS_TOOL, EXEMPLAR_CAPTURE_TOOL, EXEMPLARS_TOOL, ...MEMORY_TOOLS]
const SUPERAGENT_TOOL_SET = new Set<string>(SUPERAGENT_TOOLS)
/** Read-only tools for a companion Session. It does not get a shell or file writes. */
const COMPANION_TOOLS = ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'skill']
const COMPANION_TOOL_SET = new Set<string>(COMPANION_TOOLS)
/** Returned by the hard guard. `restrict` hides inherited tools; this still refuses one that a preset registers later. */
const COMPANION_READ_ONLY = 'This companion Session is read-only. It cannot run commands or write files.'
const SUPERAGENT_DISABLED = 'This superagent is disabled; new work waits until it is enabled'
const SUPERAGENT_DELEGATE_ONLY = 'A resident superagent does not run commands, edit files, or research locally. Delegate implementation and research with superagent_delegate to a temporary worker, which keeps this context clean.'

/**
 * Whether `superagentId` still has an open team Ticket it delegated. A `waiting` team task does not clear this:
 * the specialist can still approve that Ticket after its own turn has ended.
 */
export function hasOpenDelegatedTicket(tickets: readonly Ticket[], superagentId: string): boolean {
  return tickets.some(ticket => liveTicket(ticket) && ticket.mandate.basis.via === 'team' && ticket.mandate.basis.delegator === superagentId)
}

/**
 * Why a superagent tool call is refused, or undefined when it may run.
 * Orchestration, delegation, coach, companion-note, and memory search tools need no working task. Coach tools still check
 * ownership themselves. Every other tool, including the shell, file edits, and local research, is refused: a resident
 * superagent delegates that work.
 */
export function superagentToolGuard(input: { member: Pick<Superagent, 'disabled'> | undefined; tool: string; working: boolean; openDelegated: boolean }): string | undefined {
  if (!input.member || !superagentActive(input.member)) return SUPERAGENT_DISABLED
  if (SUPERAGENT_TOOL_SET.has(input.tool)) return undefined
  return SUPERAGENT_DELEGATE_ONLY
}
/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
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
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
      this.recoverMissingTool(agent.id, event)
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), superagentId = superagentOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const companion = pmOfCompanionSession(sessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET
          : companion ? SUPERAGENT_PRESET
            : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET
              : superagentId && this.host.store.team.superagents.get(superagentId) ? SUPERAGENT_PRESET : undefined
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
   * on a worker or the orchestrator only, and renames it to `title`.
   * A newly created local worker is a native DSH subagent: `ctx.agents.create` stamps `origin: 'subagent'`, `parentSession`
   * and `delegationDepth: 1` into DSH's SessionHeader, so no orphan Workspace is registered for it. DSH deliberately
   * refuses `sessionController` operations on such Sessions, so the worker is resolved, renamed and catalogued through
   * the underlying agent/title services instead. `parentSessionId` is explicit when the caller knows it (the Executor);
   * otherwise it is derived from the worker Ticket. Other roles keep their exact previous creation path.
   */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker' | 'superagent' | 'companion', parentSessionId?: string): Promise<Agent> {
    const ctx = this.ctx
    const parent = role === 'worker' ? parentSessionId ?? this.parentOfWorker(id) : undefined
    // A minimal unit-test host has no agent factory; it keeps the original sessionController path.
    const native = parent !== undefined && cwd !== '' && typeof (ctx.agents as unknown as { create?: unknown } | undefined)?.create === 'function'
    let agent: Agent
    if (native) {
      const live = ctx.agents.get(id as SessionId)
      agent = live ?? await this.obtainNativeWorker(id, cwd, parent)
    } else {
      let result = await ctx.sessionController.resolveAgent(id as SessionId)
      const existed = !('error' in result)
      if ('error' in result && result.error.code === 'session/not-found') {
        const workspace = await ctx.workspaceRegistry.create(cwd)
        // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
        await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
          agentPreset: role === 'worker' ? WORKER_PRESET : role === 'orchestrator' ? ROUTER_PRESET : SUPERAGENT_PRESET })
        result = await ctx.sessionController.resolveAgent(id as SessionId)
      }
      if ('error' in result) throw result.error
      agent = result.agent
      // A specialist and a companion own their directory: a Session that still runs in another one is moved, so its next request
      // reads the brief of its own directory rather than the one it had.
      if (existed && (role === 'superagent' || role === 'companion')) await this.moveTo(agent, cwd)
    }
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
    // A companion and a resident superagent stay on the preset's own permission. They never receive danger-full-access.
    if (role === 'worker' || role === 'orchestrator') ctx.permissionPresets.set(agent.session, 'danger-full-access')
    if (native) await this.renameNativeWorker(agent, title)
    else await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    if (native) await this.recordSubagentChild(agent, id, title, parent)
    return agent
  }
  /** The native parent of a worker Session: its delegating specialist, or the main Session for every other Ticket. */
  private parentOfWorker(id: string): string {
    const ticketId = ticketOfSession(id)
    const ticket = ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
    return ticket ? workerParentSessionId(ticket, this.host.masterId) : this.host.masterId
  }
  /** Resolve the preset id the way `sessionController` does before composing an Agent creation. */
  private async resolveWorkerPreset(): Promise<string> {
    const presets = this.ctx.get('agentPresets') as WorkerPresets | undefined
    return presets ? (await presets.resolve(WORKER_PRESET)).id : WORKER_PRESET
  }
  /** Mount the worker preset in an Agent's creation scope; the same call `sessionController.composeAgent` makes in its setup. */
  private async mountWorkerPreset(agentCtx: Context, presetId?: string): Promise<void> {
    const presets = this.ctx.get('agentPresets') as WorkerPresets | undefined
    if (!presets) return
    await presets.mount(agentCtx, presetId ?? await this.resolveWorkerPreset())
  }
  /**
   * Return the live worker, resume a persisted one, or create a new native subagent Session. DSH 0.2.2-rc.5
   * reserves every `origin: 'subagent'` identity for subagent routing, so a worker is loaded through `ctx.agents`
   * (never through `sessionController.resolveAgent`, which rejects the worker with `session/agent-busy`).
   */
  private async obtainNativeWorker(id: string, cwd: string, parentSessionId: string): Promise<Agent> {
    const ctx = this.ctx
    const resumed = await this.resumeWorkerAgent(id)
    if (resumed) return resumed
    const presetId = await this.resolveWorkerPreset()
    mkdirSync(cwd, { recursive: true })
    const agentOptions = this.workerAgentOptions()
    const created = await ctx.agents.create({
      sessionId: id as SessionId,
      ...(agentOptions === undefined ? {} : { agentOptions }),
      meta: { cwd, agentPreset: presetId, origin: 'subagent', parentSession: parentSessionId as SessionId, delegationDepth: 1 },
      setup: agentCtx => this.mountWorkerPreset(agentCtx, presetId),
    })
    await ctx.sessionPersistence.flush()
    return created.agent
  }
  /**
   * Cold-resume a persisted worker through DSH's Agent factory, which (unlike `sessionController`) accepts an
   * `origin: 'subagent'` identity. Returns `undefined` when the worker has no durable Session yet — `holds()` then
   * answers `false` and `ensure()` creates it instead of treating absence as an error. `agentOptions` mirrors
   * `sessionController.resumeObserved`, so a resumed worker keeps the default provider/model before
   * `initializeRoleModel` installs its role-specific selection; the worker preset is mounted in setup as
   * `sessionController.composeAgent` does on create.
   */
  private async resumeWorkerAgent(sessionId: string): Promise<Agent | undefined> {
    const ctx = this.ctx
    const resume = (ctx.agents as unknown as {
      resume?: (options: { resumeSessionId: SessionId; agentOptions?: { provider: string; model: string };
        setup?: (agentCtx: Context) => Promise<void> }) => Promise<{ agent: Agent }>
    }).resume
    if (typeof resume !== 'function') return undefined
    // Do not make the factory fail on an identity that has no durable log yet; `ensure` creates it instead.
    if (!(await this.workerSessionExists(sessionId))) return undefined
    const presetId = await this.resolveWorkerPreset()
    const agentOptions = this.workerAgentOptions()
    try {
      return (await resume({
        resumeSessionId: sessionId as SessionId,
        ...(agentOptions === undefined ? {} : { agentOptions }),
        setup: agentCtx => this.mountWorkerPreset(agentCtx, presetId),
      })).agent
    } catch (error) {
      if (this.isWorkerNotFound(error)) return undefined
      throw error
    }
  }
  /** Whether a durable log exists for a worker Session; hosts without `stat` (unit-test doubles) defer to `resume`. */
  private async workerSessionExists(sessionId: string): Promise<boolean> {
    const persistence = this.ctx.sessionPersistence as unknown as { stat?: (id: SessionId) => Promise<unknown> } | undefined
    if (persistence === undefined || typeof persistence.stat !== 'function') return true
    try {
      return (await persistence.stat(sessionId as SessionId)) !== undefined
    } catch {
      return false
    }
  }
  /** Whether a failed load merely means the worker has no durable Session yet. */
  private isWorkerNotFound(error: unknown): boolean {
    if (typeof error !== 'object' || error === null) return false
    if ((error as { name?: unknown }).name === 'SessionPersistenceNotFoundError') return true
    if ((error as { code?: unknown }).code === 'session/not-found') return true
    const message = (error as { message?: unknown }).message
    return typeof message === 'string' && /not found/i.test(message) && /session/i.test(message)
  }
  /**
   * The default provider/model DSH gives a newly created or resumed Agent, mirroring `sessionController.agentOptions()`.
   * Absent on minimal hosts, where the Agent factory's own default applies.
   */
  private workerAgentOptions(): { provider: string; model: string } | undefined {
    const defaults = this.ctx.get('agentDefaultModel') as { currentSelection?: () => { provider: string; model: string } } | undefined
    if (defaults === undefined || typeof defaults.currentSelection !== 'function') return undefined
    const { provider, model } = defaults.currentSelection()
    return provider && model ? { provider, model } : undefined
  }
  /** Rename a native worker through DSH's title service, which `sessionController.rename` itself calls for ordinary Sessions. */
  private async renameNativeWorker(agent: Agent, title: string): Promise<void> {
    const titles = this.ctx.get('sessionTitle') as { rename(session: Session, title: string): unknown } | undefined
    if (!titles) {
      this.ctx.logger.warn('dsh-superagent: no session-title service to rename native worker %s', agent.id)
      return
    }
    titles.rename(agent.session, title)
  }
  /**
   * Publish the worker in its parent's native DSH `subagent/catalog` so the parent's subagent dropdown can discover it.
   * A missing or unresolvable parent is a warning, never a failed worker launch, and a child already catalogued is left alone.
   */
  private async recordSubagentChild(agent: Agent, id: string, title: string, parentSessionId: string): Promise<void> {
    if (agent.session.header.origin !== 'subagent') return
    const ctx = this.ctx
    try {
      const parent = ctx.agents.get(parentSessionId as SessionId) ?? await this.resolveParent(parentSessionId)
      if (!parent) {
        ctx.logger.warn('dsh-superagent: parent %s of worker %s is not available for its subagent catalog', parentSessionId, id)
        return
      }
      const already = parent.session.snapshotEvents().some(event => event.type === 'subagent/catalog' && event.data.childId === id)
      if (already) return
      parent.session.append('subagent/catalog', {
        version: 0,
        childId: id as SessionId,
        childCreatedAt: Math.max(0, Math.trunc(agent.session.header.createdAt)),
        mode: 'continuable',
        label: title,
      })
      await ctx.sessionPersistence.flush()
    } catch (error) {
      ctx.logger.warn('dsh-superagent: could not add worker %s to the subagent catalog of %s: %s', id, parentSessionId, String(error))
    }
  }
  /**
   * Resolve a parent Session that is not loaded yet without failing the worker that was delegated from it.
   * A worker's parent is always an ordinary orchestrator/superagent Session, never an `origin: 'subagent'` child,
   * so `sessionController.resolveAgent` stays safe here even if the parent lineage ever gains another level.
   */
  private async resolveParent(parentSessionId: string): Promise<Agent | undefined> {
    try {
      const result = await this.ctx.sessionController.resolveAgent(parentSessionId as SessionId)
      return 'error' in result ? undefined : result.agent
    } catch {
      return undefined
    }
  }
  /**
   * Resolve the Agent for a delivery target. Native worker Sessions must never go through
   * `sessionController.resolveAgent`, which DSH 0.2.2-rc.5 rejects with `session/agent-busy` for every
   * `origin: 'subagent'` Session — even one that is already live. On a host with the Agent factory, workers
   * resolve through that registry (live first, else cold-resume); a minimal/legacy host without the factory
   * keeps the original `sessionController` route, and every non-worker role keeps its behavior unchanged.
   * A missing worker yields an error result so `holds()` can answer `false` without waking or creating anything.
   */
  private async resolveSessionAgent(sessionId: string): Promise<{ agent: Agent } | { error: unknown }> {
    const ctx = this.ctx
    if (ticketOfSession(sessionId) === undefined) return ctx.sessionController.resolveAgent(sessionId as SessionId)
    // A minimal/legacy host without an Agent factory keeps the original sessionController route.
    if (typeof (ctx.agents as unknown as { create?: unknown }).create !== 'function') {
      return ctx.sessionController.resolveAgent(sessionId as SessionId)
    }
    const live = ctx.agents.get(sessionId as SessionId)
    if (live) return { agent: live }
    const resumed = await this.resumeWorkerAgent(sessionId)
    return resumed ? { agent: resumed }
      : { error: { code: 'session/not-found', message: `worker session "${sessionId}" has no durable log` } }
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
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const companionPm = pmOfCompanionSession(agent.id)
    if (companionPm) { this.decorateCompanion(agent, companionPm); return }
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    const superagent = master || ticket ? undefined : this.superagentOf(agent)
    if (!master && !ticket && !superagent) { this.limitSubagent(agent); return }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    const role = master ? 'orchestrator' : superagent ? 'superagent' : 'worker'
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, role, current ? host.environment(current) : undefined)
      const who = superagent ? this.personaOf(superagent.id) : ''
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}${who}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    if (!master && !superagent) {
      // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
      // Bob (master) has no execution or skill tools, and a resident superagent has `skill` removed by `superagentOnly`:
      // runtime CLI skills are bound only to workers, which are the Sessions that can load them.
      const skillScope = agent.ctx.inject(['skills'], scope => {
        binding.scope = scope
        binding.skills = undefined
        this.bindSkills(binding, host.prompts.current())
      })
      binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
      await skillScope
      // Bail out if the agent was disposed while awaiting the skill scope.
      if (this.bindings.get(agent) !== binding) return
    }
    const ownTools = new Set<string>()
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, { ticket, superagent })) {
      ownTools.add(tool.name)
      register(tool.name, tool.description, tool.schema, tool.execute)
    }
    if (master) {
      // Mask every inherited/preset execution tool (shell, files, jobs, skills, web, subagent, ...) even on pre-existing sessions;
      // tools registered directly above on agent.ctx.tools (orchestrator_* and lead_team_*) remain available, and so do the
      // inherited memory search tools. Bob has no local execution tools either way.
      binding.disposers.push(agent.ctx.tools.restrict({ allow: this.inheritedMemoryTools(agent) }),
        agent.ctx.tools.guard(execution => ownTools.has(execution.name) || MEMORY_TOOL_SET.has(execution.name) ? undefined : DISPATCH_ONLY))
    } else if (superagent) {
      binding.disposers.push(...this.superagentOnly(agent, superagent.id))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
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
  /** The superagent identity of `agent`'s Session, or undefined when it is not a superagent Session. */
  private superagentOf(agent: Agent): Superagent | undefined {
    const id = superagentOfSession(agent.id)
    return id === undefined ? undefined : this.host.store.team.superagents.get(id)
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    const allow = WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent))
    return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(() => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    })]
  }
  /**
   * The memory search tools this Session actually inherits. `restrict()` refuses an unknown tool name, so a profile
   * without the tdai-memory plugin keeps an empty allow-list instead of failing to decorate the Session.
   */
  private inheritedMemoryTools(agent: Agent): string[] {
    const parent = scopeParentOf(agent)
    return MEMORY_TOOLS.filter(name => agent.ctx.tools.get(name) !== undefined || agent.ctx.tools.get(name, parent) !== undefined)
  }
  /**
   * A superagent Session's tools: orchestration, delegation, coach review, the companion note, and the inherited memory
   * search. Those are registered on this Session or inherited and stay visible. `restrict` only names inherited tools, so
   * an empty allow list hides every preset and global tool — including one that reuses an orchestration name — the same
   * way Bob's Session does. The guard still refuses a shell, file, or research call, even while a team task is working,
   * so implementation goes to a worker.
   */
  private superagentOnly(agent: Agent, superagentId: string): (() => void)[] {
    const store = this.host.store
    return [agent.ctx.tools.restrict({ allow: this.inheritedMemoryTools(agent) }), agent.ctx.tools.guard(execution => {
      const working = store.team.teams.list().some(team => store.team.tasks.list(team.id)
        .some(task => task.assigneeId === superagentId && task.state === 'working' && task.turn && task.turn.state !== 'ended'))
      // Orchestration tools do not consult `working`. The facts stay on the call so a later guard can.
      return superagentToolGuard({ member: store.team.superagents.get(superagentId), tool: execution.name, working,
        openDelegated: hasOpenDelegatedTicket(store.tickets.list(), superagentId) })
    })]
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
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private limitSubagent(agent: Agent): void {
    let parent = agent.session.header.parentSession
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent)?.session.header.parentSession
    }
    const ticketId = parent === undefined ? undefined : ticketOfSession(parent)
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) return
    this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId), subagent: true })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Master, superagent, and companion only. A worker is restricted too, but its tools are real and this stop is not its bug. */
  private recoveryRole(sessionId: string): RecoveryRole | undefined {
    if (sessionId === this.host.masterId) return 'master'
    // A companion id also starts with `superagent-`, so it has to win over the superagent prefix.
    if (pmOfCompanionSession(sessionId)) return 'companion'
    if (superagentOfSession(sessionId)) return 'superagent'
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
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void {
    for (const agent of [...this.bindings.keys()]) this.release(agent)
    this.missingTools.dispose()
  }
}
