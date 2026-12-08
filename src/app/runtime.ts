/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-working-directory'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Engine, key, legacySuperagentDirectories, reasonText, sessionIdOfSuperagent, superagentActive, superagentRoleDirectory, type EngineForSettings, type ReceiveResult, type Superagent, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { SuperagentRunnerImpl, resolveSuperagentSessionId } from '../executor/superagent.ts'
import { A2AExecutor, createLoopbackGateway, type A2AGatewayClient } from '../executor/a2a.ts'
import { inputMessage, sourceTrigger, triggerMessage, workerParentSessionId } from '../executor/messages.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice, teamReportRelay } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions, superagentToolRefusal } from './sessions.ts'
import { TeamMessageDelivery } from './delivery.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { Profiles } from './profiles.ts'
import { superagentTools } from './tools/superagent.ts'
import { companionSessionId, ensureCompanionSession } from './companion.ts'
import { COACH_GATEWAY_ORIGIN, coachTools, HttpCoachGateway } from './tools/coach.ts'
import { COACH_GATEWAY_SERVICE_ID, DEFAULT_NODE_MANIFEST_URL } from './tools/gateway-manifest.ts'
import { promoteSuperagent, type PromoteRequest, type PromoteResult } from './promote.ts'
import { AcpMcpServer, registerAcpMcpProvider } from './acp-mcp.ts'
import type { Tool } from './tools/tool.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Test seams for the A2A executor. Production reads the loopback gateway and `DSH_A2A_TARGET_ID` from the environment; a
 * fixture can inject an in-memory gateway and switch the polling timer off instead of pretending to be a network peer.
 */
export interface RuntimeOptions {
  /** Gateway client used for A2A execution. Defaults to the loopback gateway at `DSH_A2A_GATEWAY_URL`. */
  a2aGateway?: A2AGatewayClient
  /** Registered gateway target used when a delegation names none. Defaults to `DSH_A2A_TARGET_ID`. */
  defaultA2ATargetId?: string
  /** How often running A2A jobs are re-read; 0 disables the timer. Defaults to 5000. */
  a2aPollIntervalMs?: number
  /** Optional Workbench bearer token for the trusted `:3082` answer relay. Defaults to `A2A_WORKBENCH_TOKEN`. */
  workbenchToken?: string
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `A2AExecutor`, `SuperagentRunnerImpl`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  /** The one executor of every Ticket: A2A execution on the loopback gateway. */
  readonly executor: A2AExecutor
  readonly superagentRunner: SuperagentRunnerImpl
  /** Each superagent's own files: its directory, its AGENTS.md, and the skills it can read. */
  readonly profiles: Profiles
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly delivery: TeamMessageDelivery
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost
  /** Coach and `session_bind` share this client. A2A execution uses the loopback gateway beside it. */
  private readonly coachGateway: HttpCoachGateway
  /** The same A2A client the executor uses, also serving the trusted `:3082` Workbench answer relay. */
  readonly a2aGateway: A2AGatewayClient
  /**
   * The Streamable HTTP MCP endpoint an external ACP superagent Session uses. It serves the very same tools the native
   * superagent Session registers, without spawning a subprocess.
   */
  readonly acpMcp: AcpMcpServer
  /** Specialist sessions already accepted by `session_bind`. A failed bind is left out so the next ensure can retry. */
  private readonly boundSessions = new Set<string>()
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  /** Renders a Trigger with its source link, for an A2A prompt or a candidate card. */
  private readonly linkTrigger: (trigger: Trigger, signal?: AbortSignal) => Promise<{ source_url?: string; source_url_read?: string }>
  constructor(ctx: Context, readonly machine: Machine, restart: () => void, options: RuntimeOptions = {}) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      this.linkTrigger = link
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      // Checked against the L0 manifest on the first Coach call. Construction itself does not dial the network.
      // `DSH_A2A_GATEWAY_URL`, when set, is both the invoke origin and the first manifest URL.
      const configuredGateway = process.env.DSH_A2A_GATEWAY_URL?.trim().replace(/\/+$/, '') || undefined
      const gatewayOrigin = configuredGateway ?? COACH_GATEWAY_ORIGIN
      const nodeManifest = process.env.DSH_NODE_MANIFEST_URL?.trim() || DEFAULT_NODE_MANIFEST_URL
      const gateway = this.coachGateway = new HttpCoachGateway(configuredGateway, undefined, {
        manifestUrls: [`${gatewayOrigin}/manifest`, nodeManifest],
        requireManifest: true,
        serviceId: COACH_GATEWAY_SERVICE_ID,
      })
      const sessions = this.sessions = new Sessions({ context: ctx, workingDirectory: ctx.workingDirectory, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime,
        closing: () => this.closing(),
        tools: (agent, target) => target.superagent ? this.specialistTools(target.superagent) : mainTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      // The gateway target is a configured one first, then the environment; a delegation may still name its own.
      const defaultTargetId = options.defaultA2ATargetId?.trim() || process.env.DSH_A2A_TARGET_ID?.trim() || undefined
      const a2aGateway = this.a2aGateway = options.a2aGateway ?? createLoopbackGateway({
        ...configuredGateway ? { baseUrl: configuredGateway } : {}, signal: () => runtime.lifetime,
        ...options.workbenchToken?.trim() ? { workbenchToken: options.workbenchToken.trim() } : {},
      })
      this.executor = new A2AExecutor({ get engine() { return runtime.engine }, store, effects,
        gateway: a2aGateway,
        pollIntervalMs: options.a2aPollIntervalMs ?? 5000,
        paused: () => runtime.paused(), closing: () => runtime.closing(), superagent: id => runtime.engine.superagent(id),
        originSessionId: ticket => workerParentSessionId(ticket, runtime.masterId, id => runtime.store.team.superagents.get(id)),
        relay: (ticketId, text) => sessions.relay(ticketId, text),
        formatInput: (ticket, inputId) => runtime.formatInput(ticket, inputId),
        ...defaultTargetId ? { defaultTargetId } : {} })
      this.superagentRunner = new SuperagentRunnerImpl({ context: ctx, get engine() { return runtime.engine }, store, effects, sessions,
        machine, masterId, lifetime: this.lifetime, closing: () => this.closing(), paused: () => this.paused() })
      // A superagent's own files live in the directory its Session runs in, which is where DSH reads AGENTS.md from.
      this.profiles = new Profiles(machine.stateDir)
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources, {
        team: id => store.team.teams.get(id),
        task: id => store.team.tasks.get(id),
        superagent: id => store.team.superagents.get(id),
      })
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor, superagent: this.superagentRunner,
        outbox, leadId: masterId, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome),
        prepareDelegated: (ticket, delegation) => executor.prepareDelegated(ticket, delegation), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // A specialist's report wakes the lead, as a worker report does: a notice would only inject and leave the round open.
          const reported = !this.quiet && (event.type === 'team.task.done' || event.type === 'team.task.failed')
            ? store.team.tasks.get(event.data.taskId) : undefined
          const reportedTeam = reported ? store.team.teams.get(reported.teamId) : undefined
          if (reported && reportedTeam && !reported.id.startsWith('team-talk')) {
            const relay = teamReportRelay(reportedTeam, reported, store.team.tasks.list(reported.teamId))
            sessions.relay(relay.id, relay.text)
          }
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      this.delivery = new TeamMessageDelivery({
        engine,
        sessions,
        ensureSuperagentSession: superagent => this.ensureSuperagentSession(superagent),
      })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources, leadId: masterId,
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        ensureSuperagentSession: superagent => this.ensureSuperagentSession(superagent),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      // One builder for a specialist's tools, shared by its native DSH Session and the ACP MCP endpoint, so both surfaces
      // always offer exactly the same team and coach tools.
      this.acpMcp = new AcpMcpServer({
        superagents: () => this.store.team.superagents.list(),
        port: () => ctx.webServer.port,
        toolsFor: superagent => this.specialistTools(superagent),
        // The same guard call the native Session's `tools.guard` runs, so the endpoint cannot become a wider door.
        refusal: (superagent, name) => superagentToolRefusal(this.store, superagent.id, name),
        lifetime: this.lifetime,
      })
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  /**
   * Render a Ticket Input for an A2A prompt: the full trigger text, its source link, the routing note, and the message it
   * replies to when the Ticket has not seen that message. `inputId` may also be the Ticket's origin `triggerId`, which is not
   * an Input but is the request the Ticket was accepted for.
   */
  private async formatInput(ticket: Ticket, inputId: string): Promise<string | undefined> {
    const input = ticket.inputs.find(item => item.id === inputId)
    // An Input that is not a Trigger, or an origin Trigger id, has no Trigger of its own to render.
    const triggerId = input?.kind === 'trigger' ? input.triggerId : input ? undefined : inputId
    if (triggerId === undefined) return input ? inputMessage(input) : undefined
    const trigger = this.store.triggers.get(triggerId)
    if (!trigger) return input ? inputMessage(input) : undefined
    const parent = repliedTo({ store: this.store, sources: this.sources }, trigger)
    const seen = !!parent && (parent.id === ticket.origin.triggerId
      || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    const card = triggerMessage(trigger, await this.linkTrigger(trigger), input?.kind === 'trigger' ? input.note : undefined,
      seen ? undefined : parent)
    return inputMessage(input ?? { id: inputId, kind: 'trigger', triggerId, at: trigger.at }, card)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  /** Provision a specialist's workspace brief and DSH Session so it can open and receive messages immediately. */
  async ensureSuperagentSession(superagent: Superagent): Promise<void> {
    if (superagent.role === 'human' || !superagentActive(superagent)) return
    this.profiles.read(superagent)
    if (!this.configured() || this.closing()) return
    const workspace = superagentRoleDirectory(superagent, this.machine.stateDir)
    const sid = sessionIdOfSuperagent(superagent)
    await this.sessions.ensure(sid, workspace, superagent.name, 'superagent')
    const host = process.env.DSH_A2A_SESSION_HOST?.trim()
    if (!host || !this.coachGateway.sessionBind || this.boundSessions.has(sid)) return
    try {
      await this.coachGateway.sessionBind({ originSessionId: sid, host, sessionId: sid })
      this.boundSessions.add(sid)
    } catch (error) {
      // The Session is already open. A bind failure must not undo it or stop startup.
      this.ctx.logger.warn('dsh-superagent could not bind superagent session %s: %s', sid, String(error))
    }
  }
  /**
   * Promote an ordinary Session into a business superagent: fork it (the default) or bind it, record the Session on the
   * superagent, and decorate it as a standard one. Validation runs before the fork, so a refused request creates nothing, and
   * a superagent that moves off an earlier Session releases it.
   */
  promote(request: PromoteRequest): Promise<PromoteResult> {
    return promoteSuperagent({ context: this.ctx, store: this.store, engine: this.engine, machine: this.machine, masterId: this.masterId,
      ensureSuperagentSession: superagent => this.ensureSuperagentSession(superagent),
      releaseSession: sessionId => this.releaseSession(sessionId) }, request)
  }
  /**
   * Give up a Session this plugin no longer owns: cancel a turn still running there, then release the prompt section, the
   * tools and the guard it registered. Called when a superagent moves to another Session, so the one it left stops acting as
   * that superagent.
   */
  releaseSession(sessionId: string, options: { keepInbox?: boolean } = {}): void {
    const agent = this.ctx.agents.get(sessionId as SessionId)
    try { agent?.cancel({ kind: 'user' }, { keepInbox: options.keepInbox ?? true }) } catch {
      // A Session already going away needs no cancel; releasing what was registered on it is still correct.
    }
    this.sessions.releaseById(sessionId)
  }
  /** Open the specialist's companion Session when one was configured. It is not added to the team. */
  async ensureCompanionSession(superagent: Superagent): Promise<void> {
    if (!this.configured() || this.closing()) return
    await ensureCompanionSession(superagent, this.sessions, this.machine.stateDir)
  }
  /**
   * Clear a directory that names one of the specialist's own old Session directories rather than a project it owns. A
   * directory names the project a specialist is responsible for, so a leftover own-directory would be read as a project.
   */
  private clearLegacyDirectory(superagent: Superagent): void {
    if (superagent.role === 'human') return
    const directory = superagent.directory?.trim()
    if (!directory) return
    if (!legacySuperagentDirectories(superagent.id, this.machine.stateDir).includes(directory)) return
    this.engine.updateSuperagent(superagent.id, { directory: null })
  }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    // `oneagents-acp` may load before or after this plugin: the injection waits for the service and releases on unload.
    this.disposers.push(registerAcpMcpProvider(this.ctx, this.acpMcp, {
      superagents: () => this.store.team.superagents.list(),
      port: () => this.ctx.webServer.port,
    }))
    const feishuClis = this.store.team.superagents.list().flatMap(superagent => superagent.feishuCli?.trim() ? [superagent.feishuCli.trim()] : [])
    if (!await this.setup.run(this.store.settings(), feishuClis)) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    this.superagentRunner.install()
    // The person is a member of every team it joins, so it must exist before a team is created or a message is sent.
    this.engine.ensureHuman()
    // Alice is the default business superagent. Bob, the main Session, is not a member of any group, including all-hands.
    this.engine.ensureAlice()
    // A directory that names one of a specialist's own old Session directories is not a project it owns.
    for (const superagent of this.store.team.superagents.list()) this.clearLegacyDirectory(superagent)
    // A persona registered before AGENTS.md existed is that superagent's brief. Seed it once, so dropping it from the prompt
    // does not leave an existing superagent without the identity it was given.
    for (const superagent of this.store.team.superagents.list()) if (superagent.role !== 'human') this.profiles.read(superagent)
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'Bob', 'orchestrator')
    for (const superagent of this.store.team.superagents.list()) {
      if (superagent.role === 'human' || !superagentActive(superagent)) continue
      try { await this.ensureSuperagentSession(superagent) } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not initialize superagent %s session: %s', superagent.id, String(error))
      }
      if (!superagent.companionRoleId) continue
      try { await this.ensureCompanionSession(superagent) } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not initialize companion of %s: %s', superagent.id, String(error))
      }
    }
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  /**
   * The one builder of a specialist's tool surface: its team tools and its coach tools, exactly as its native DSH Session
   * registers them. The ACP MCP endpoint calls this too, so an external agent and a native Session never diverge.
   */
  private specialistTools(superagent: Superagent): Tool[] {
    return [...superagentTools({
      engine: this.toolHost.engine as unknown as Parameters<typeof superagentTools>[0]['engine'],
      store: this.toolHost.store,
      superagent,
      ensureSuperagentSession: target => this.ensureSuperagentSession(target),
    }), ...coachTools({
      superagent,
      store: this.store,
      engine: this.engine,
      gateway: this.coachGateway,
      deliver: { prompt: (sessionId, requestId, text, mode) => this.sessions.prompt(sessionId, requestId, text, mode) },
    })]
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, sourceLinks,
      // Read fresh, never captured: `httpHost()` runs from inside `initialize()`, before `this.ready` has been assigned,
      // so a snapshot taken here would be `undefined` and `await runtime.ready` would never wait for startup.
      get ready() { return runtime.ready },
      profiles: runtime.profiles,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, restart: () => { setup.restart() }, requestPass: () => { passes.request() },
      ensureSuperagentSession: superagent => runtime.ensureSuperagentSession(superagent),
      ensureCompanionSession: superagent => runtime.ensureCompanionSession(superagent),
      releaseSession: (sessionId, options) => runtime.releaseSession(sessionId, options),
      promote: request => runtime.promote(request),
      delivery: runtime.delivery,
      answerProcessRequest: request => runtime.answerProcessRequest(request),
      acpMcp: (req, res) => runtime.acpMcp.handle(req, res),
      models: () => this.ctx.sessionController.modelCatalog() }
  }
  /**
   * Relay a person's answer to the Workbench answers route, dismiss the local pending request, and re-read the job without
   * blocking the response. The trusted `:3082` route has already authorized it with the same-origin fence and bound it to
   * this Ticket's stored request; this method never calls `execution_process_answer`.
   */
  async answerProcessRequest(request: {
    ticketId: string
    requestId: string
    /** The Assignment the `:3082` route authorized the answer against; the dismissal lands on that same one. */
    assignmentId: string
    sourceJobId: string
    outcome: 'accepted' | 'approved' | 'rejected' | 'abandoned' | 'cancelled'
    answers?: Record<string, string>
    note?: string
    expectedAttemptId?: string
    clientRequestId?: string
  }): Promise<{ ok: true; requestId: string; alreadyDecided: boolean }> {
    const answer = this.a2aGateway.answerProcessRequest ?? this.a2aGateway.workbenchAnswerProcessRequest
    if (!answer) throw new Error('The configured A2A gateway does not support Workbench process answers')
    const result = await answer.call(this.a2aGateway, {
      sourceJobId: request.sourceJobId,
      requestId: request.requestId,
      outcome: request.outcome,
      ...request.answers ? { answers: request.answers } : {},
      ...request.note ? { note: request.note } : {},
      ...request.expectedAttemptId ? { expectedAttemptId: request.expectedAttemptId } : {},
      ...request.clientRequestId ? { clientRequestId: request.clientRequestId } : {},
    })
    this.engine.resolveProcessRequest(request.ticketId, request.requestId, request.assignmentId)
    void this.executor.pollOnce()
    return { ok: true, requestId: request.requestId, alreadyDecided: result.alreadyDecided }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      const superagentIds = this.store.team.teams.list().flatMap(team => this.store.team.tasks.list(team.id)
        .map(task => resolveSuperagentSessionId(task.assigneeId, this.store.team.superagents.get(task.assigneeId))))
      const companionIds = this.store.team.superagents.list().flatMap(superagent => superagent.companionRoleId ? [companionSessionId(superagent.id)] : [])
      const ids = [this.masterId, ...superagentIds, ...companionIds]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      await this.executor.shutdown()
      this.executor.dispose()
      await this.superagentRunner.shutdown()
      this.superagentRunner.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
