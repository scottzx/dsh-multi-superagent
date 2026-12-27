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
import { existsSync, mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { ALICE_ID, Engine, buildWorkspaceTree, isRootSuperagent, key, legacySuperagentDirectories, reasonText,
  sessionCapabilityRoleKindOf, sessionIdOfSuperagent, sessionWorkingDirectory, superagentActive, superagentLayerOf,
  superagentResident, superagentSessionCapabilities, type EngineForSettings, type ReceiveResult, type SessionCapabilities,
  type Superagent, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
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
import { readModelCatalog } from './role-models.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions, superagentToolRefusal, type EnsureSessionOptions } from './sessions.ts'
import type { ToolCatalogSnapshot } from './tool-catalog.ts'
import { TeamMessageDelivery } from './delivery.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { aliceBusinessTools, bobOrganizationTools, type MainToolsHost } from './tools/main.ts'
import { Profiles } from './profiles.ts'
import { superagentTools } from './tools/superagent.ts'
import { ResidentTriggerDispatcher } from './resident-triggers.ts'
import { WorkbenchClient, WorkbenchHttpError } from './workbench-client.ts'
import { WorkspaceRosterService } from './workspace-roster.ts'
import { PmScopeSync } from './pm-scope-sync.ts'
import { RoomManager } from './rooms.ts'
import { promoteSuperagent, type PromoteRequest, type PromoteResult } from './promote.ts'
import { RotateSessionError, rotateSuperagentSession, type RotateSessionRequest, type RotateSessionResult } from './session-rotate.ts'
import { extractSessionHandoff, type SessionHandoff } from './session-handoff.ts'
import { safeArchiveSession, type BindSessionOptions } from './session-shell.ts'
import { AcpMcpServer, registerAcpMcpProvider } from './acp-mcp.ts'
import { listLocalWorkspaces, resolveLocalWorkspaceBinding, type LocalWorkspaceRow, type WorkspaceBinding,
  type WorkspaceRegistryLike } from './workspaces.ts'
import type { Tool } from './tools/tool.ts'

/**
 * Read-only Cordis service exposed to sibling plugins (such as `dsh-tdai-memory`) so per-agent memory isolation follows
 * live resident roster state rather than guessing identity from `superagent-` session-id prefixes.
 */
export interface SuperagentMemoryService {
  resolveMemoryNamespace(sessionId: string, options?: { dataDir?: string }): string | undefined
}

/**
 * Pure namespace resolver backing the `superagentMemory` Cordis service:
 * 1. Match an active resident superagent by `sessionIdOfSuperagent(m) === sessionId` and `superagentResident(m)`
 *    (including degraded `roleKind: 'companion'` specialists):
 *    - If `m.legacyId` is set, `dataDir` is provided, and `<dataDir>/agents/<slug(legacyId)>/vectors.db` already exists,
 *      return `agent:${m.legacyId}` so migrated roles seamlessly retain existing memories and `persona.md`.
 *    - Otherwise return `agent:${m.id}` (e.g. `agent:session-<uuid>` or `agent:superagent-...`), giving native UUID
 *      residents such as `pm-1acp` their own isolated memory store.
 * 2. Return `undefined` for non-resident sessions (ordinary sessions, workers, Bob, `human`, or `resident: false`),
 *    signaling `tdai-memory` to fall back to `_shared`.
 */
export function resolveSuperagentMemoryNamespace(
  store: Pick<Store, 'team'>,
  sessionId: string,
  dataDir?: string,
  existsFn: (path: string) => boolean = existsSync,
): string | undefined {
  if (typeof sessionId !== 'string') return undefined
  const normalized = sessionId.trim()
  if (!normalized) return undefined
  const member = store.team.superagents.list().find(
    m => superagentResident(m) && sessionIdOfSuperagent(m) === normalized,
  )
  if (!member) return undefined
  const legacyId = member.legacyId?.trim()
  const dir = dataDir?.trim()
  if (legacyId && dir) {
    const rawSlug = encodeURIComponent(legacyId)
    const legacySlug = rawSlug === '.' || rawSlug === '..' ? rawSlug.replace(/\./g, '%2E') : rawSlug
    if (legacySlug && existsFn(join(dir, 'agents', legacySlug, 'vectors.db'))) {
      return `agent:${legacyId}`
    }
  }
  const targetId = member.id.trim()
  return targetId ? `agent:${targetId}` : undefined
}

// Source plugins interact with dsh-superagent exclusively through `SourceHost`; memory plugins query `superagentMemory`.
declare module '@deepseek-ai/cordis' {
  interface Context {
    orchestrator: SourceHost
    superagentMemory: SuperagentMemoryService
  }
}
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
  /** The `:36814` Workbench client the `a2a/*` routes use. A fixture injects one instead of calling a real gateway. */
  workbench?: WorkbenchClient
  /** Host name `session_bind` records in the Workbench. Defaults to `DSH_A2A_SESSION_HOST`, then `dsh-superagent`. */
  workbenchSessionHost?: string
  /** Optional deterministic handoff extractor override for tests (defaults to `1session` with fallback). */
  extractHandoff?: (sourceSessionId: string) => Promise<SessionHandoff>
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `A2AExecutor`, and `MasterAssessor`.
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
  /** Each superagent's own files: its directory, its AGENTS.md, and the skills it can read. */
  readonly profiles: Profiles
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly delivery: TeamMessageDelivery
  readonly engine: Engine
  /** The resources `orchestrator_read` serves, so a caller may read one without a Session of its own. */
  readonly resources: ResourceHost
  /** Durable Workbench rooms backing local teams. */
  readonly rooms: RoomManager
  /** Stable, inert DSH Session identity used for the human member in every non-observer room. */
  readonly personSeatSessionId: string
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
  /** Direct `:36814` Workbench client: the `a2a/*` routes and the automatic `session_bind` both use it. */
  readonly workbench: WorkbenchClient
  /** Resident workspaces projected from 1ACP activity, including archive and wake. */
  readonly workspaceRoster: WorkspaceRosterService
  /** 1ACP acp-pm/v1 PM Scope sync: private pm_scope_* lifecycle hooks and the startup two-phase replay. */
  readonly pmScopeSync: PmScopeSync
  /** Event-driven and manual trigger dispatcher for resident superagents (companions & specialists). */
  readonly residentTriggers: ResidentTriggerDispatcher
  /** The host name every automatic `session_bind` records. */
  private readonly workbenchSessionHost: string
  /** Optional handoff extractor override supplied by test fixtures. */
  private readonly customExtractHandoff?: (sourceSessionId: string) => Promise<SessionHandoff>
  /** The A2A client the executor launches, reads and cancels jobs with. */
  readonly a2aGateway: A2AGatewayClient
  /**
   * The Streamable HTTP MCP endpoint an external ACP superagent Session uses. It serves the very same tools the native
   * superagent Session registers, without spawning a subprocess.
   */
  readonly acpMcp: AcpMcpServer
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  /** Superagent events may reach PmScopeSync only once the synchronous startup steps are done and replay is about to start. */
  private pmScopeEventsArmed = false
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
    let disposeMemoryService: (() => void) | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      // Expose read-only memory namespace resolution on Cordis so `tdai-memory` can dynamically resolve resident
      // namespaces in any plugin load order and release cleanly when this plugin stops or restarts.
      const memoryService: SuperagentMemoryService = {
        resolveMemoryNamespace: (sessionId, opts) => resolveSuperagentMemoryNamespace(store, sessionId, opts?.dataDir),
      }
      disposeMemoryService = ctx.provide('superagentMemory', memoryService)
      this.disposers.push(disposeMemoryService)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const personSeatSessionId = this.personSeatSessionId = `person-${key(machine.stateDir)}`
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
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId,
        personSeatSessionId, context: ctx,
        get hasSuperAgentToken() { return runtime.workbench.hasSuperAgentToken },
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link,
        listLocalWorkspaces: () => this.listLocalWorkspaces() }
      this.resources = resources
      // A2A execution and the Workbench read the same origin: `DSH_A2A_GATEWAY_URL`, else the loopback gateway. The Workbench
      // client reads its bearer token and page-relay secret from the gateway config file, best effort, and never exposes one.
      const configuredGateway = process.env.DSH_A2A_GATEWAY_URL?.trim().replace(/\/+$/, '') || undefined
      const workbench = this.workbench = options.workbench
        ?? new WorkbenchClient({ ...configuredGateway ? { baseUrl: configuredGateway } : {} })
      const sessionHost = this.workbenchSessionHost = options.workbenchSessionHost?.trim()
        || process.env.DSH_A2A_SESSION_HOST?.trim() || 'dsh-superagent'
      this.customExtractHandoff = options.extractHandoff
      const sessions = this.sessions = new Sessions({ context: ctx, workingDirectory: ctx.workingDirectory, stateDir: machine.stateDir,
        store, prompts, effects, health: board.claim('models'), masterId,
        businessSessionId: () => this.businessSessionId(),
        lifetime: this.lifetime,
        closing: () => this.closing(),
        bindSession: (sessionId, capabilities) => this.bindSession(sessionId, capabilities),
        tools: (agent, target) => target.superagent
          ? [...this.specialistTools(target.superagent), ...(isRootSuperagent(target.superagent) ? aliceBusinessTools(this.toolHost, agent) : [])]
          : bobOrganizationTools(this.toolHost, agent) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      // The gateway target is a configured one first, then the environment; a delegation may still name its own.
      const defaultTargetId = options.defaultA2ATargetId?.trim() || process.env.DSH_A2A_TARGET_ID?.trim() || undefined
      const a2aGateway = this.a2aGateway = options.a2aGateway ?? createLoopbackGateway({
        ...configuredGateway ? { baseUrl: configuredGateway } : {}, signal: () => runtime.lifetime })
      // A2A execution reads a job when something asks it to (a launch, a delivery, or startup reconciliation); no timer polls it.
      this.executor = new A2AExecutor({ get engine() { return runtime.engine }, store, effects,
        gateway: a2aGateway,
        // The same `:36814` client the panel reads through: an external job is reconciled when this stream says it moved.
        workbenchEvents: workbench,
        paused: () => runtime.paused(), closing: () => runtime.closing(), superagent: id => runtime.engine.superagent(id),
        originSessionId: ticket => workerParentSessionId(ticket, this.businessSessionId(), id => this.store.team.superagents.get(id)),
        relay: (ticketId, text) => sessions.relay(ticketId, text),
        formatInput: (ticket, inputId) => runtime.formatInput(ticket, inputId),
        activateWorkspace: cwd => { runtime.activateWorkspace(cwd) },
        onWorkspaceEvent: (name, data) => {
          runtime.workspaceRoster.noteWorkspaceEvent(name, data)
          void runtime.residentTriggers.handleWorkbenchEvent(name, data)
        },
        warn: message => { runtime.ctx.logger.warn('%s', message) },
        ...defaultTargetId ? { defaultTargetId } : {} })
      // A superagent's own files live in the directory its Session runs in, which is where DSH reads AGENTS.md from.
      this.profiles = new Profiles(machine.stateDir)
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(this.businessSessionId(), id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources, {
        team: id => store.team.teams.get(id),
        task: id => store.team.tasks.get(id),
        superagent: id => store.team.superagents.get(id),
      })
      const engine = this.engine = new Engine({ repo: store, stateDir: machine.stateDir, scope: sources, policy, assessor, executor,
        outbox, leadId: masterId, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome),
        emit: event => {
          // Notify Alice, the business root, only about domain events she did not initiate herself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
          if (event.type === 'superagent.updated') {
            const updated = store.team.superagents.get(event.data.superagentId)
            if (updated && superagentResident(updated)) {
              sessions.refreshRestrictionsFor(sessionIdOfSuperagent(updated))
            }
            this.residentTriggers.syncWatch()
            if (this.pmScopeEventsArmed) {
              void this.pmScopeSync.onSuperagentUpdated(event.data.superagentId).catch(error => {
                this.ctx.logger.warn('dsh-superagent PM scope sync failed after superagent update: %s', String(error))
              })
            }
          } else if (event.type === 'superagent.added') {
            this.residentTriggers.syncWatch()
            if (this.pmScopeEventsArmed) {
              void this.pmScopeSync.onSuperagentAdded(event.data.superagentId).catch(error => {
                this.ctx.logger.warn('dsh-superagent PM scope sync failed after superagent add: %s', String(error))
              })
            }
          }
          void this.residentTriggers.handleDomainEvent(event)
        } })
      this.rooms = new RoomManager({ workbench, engine, sessionHost, personSeatSessionId })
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
      // One builder for a specialist's tools, shared by its native DSH Session and the ACP MCP endpoint, so both surfaces
      // always offer exactly the same org and group tools.
      this.residentTriggers = new ResidentTriggerDispatcher({
        superagents: () => this.store.team.superagents.list(),
        tickets: this.store.tickets,
        sessions: {
          prompt: (sessionId, requestId, text, mode) => this.sessions.prompt(sessionId, requestId, text, mode),
        },
        workbench,
        rootHome: machine.stateDir,
        paused: () => this.paused(),
        closing: () => this.closing(),
        warn: message => { this.ctx.logger.warn('%s', message) },
      })
      this.pmScopeSync = new PmScopeSync({
        stateDir: machine.stateDir,
        workbench,
        superagents: () => this.store.team.superagents.list(),
        isArchived: superagent => superagent.status === 'archived'
          || this.store.get(KV.workspace.residency)?.[superagent.id]?.status === 'archived',
        warn: message => { this.ctx.logger.warn('%s', message) },
      })
      this.workspaceRoster = new WorkspaceRosterService({
        engine, kv: store, workbench, rootHome: machine.stateDir,
        buildTree: buildWorkspaceTree, now,
        get hasSuperAgentToken() { return workbench.hasSuperAgentToken },
        createNativeSession: (cwd, title, options) => this.createNativeResidentSession(cwd, title, options),
        bindSession: (sessionId, capabilities, options) => this.bindSession(sessionId, capabilities, options),
        releaseSession: (sessionId, options) => this.releaseSession(sessionId, options),
        archiveSession: sessionId => safeArchiveSession({ context: this.ctx }, sessionId, 'orphan workspace PM'),
        ensureSuperagentSession: superagent => this.ensureSuperagentSession(superagent),
        birth: cwd => workbench.workspaceBirth(cwd),
        roleDirectory: superagent => sessionWorkingDirectory(superagent, this.machine.stateDir, existsSync),
        warn: message => { this.ctx.logger.warn('dsh-superagent: %s', message) },
        pmScopeSync: this.pmScopeSync,
      })
      this.toolHost = { context: ctx, engine, store, rooms: this.rooms, prompts, sessions, settings: this.settings, assessor, resources,
        leadId: masterId, workspaceRoster: this.workspaceRoster,
        stateDir: machine.stateDir, baseCwd: () => runtime.masterCwd(),
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        get hasSuperAgentToken() { return workbench.hasSuperAgentToken },
        createNativeSession: (cwd, title, options) => this.createNativeResidentSession(cwd, title, options),
        bindSession: (sessionId, capabilities, options) => this.bindSession(sessionId, capabilities, options),
        ensureSuperagentSession: superagent => this.ensureSuperagentSession(superagent),
        promote: request => this.promote(request),
        rotateSession: (superagentId, request) => this.rotateSession(superagentId, request),
        releaseSession: (sessionId, options) => this.releaseSession(sessionId, options),
        archiveSession: sessionId => safeArchiveSession({ context: this.ctx }, sessionId, 'orphan created'),
        resolveWorkspaceBinding: input => this.resolveWorkspaceBinding(input),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.acpMcp = new AcpMcpServer({
        superagents: () => this.store.team.superagents.list(),
        port: () => this.webServerPort(),
        toolsFor: superagent => this.specialistTools(superagent),
        // The same guard call the native Session's `tools.guard` runs, including write-fence arguments and live catalog.
        refusal: (superagent, name, args) => superagentToolRefusal(this.store, superagent.id, name, {
          args,
          baseCwd: superagent.directory?.trim() || sessionWorkingDirectory(superagent, this.machine.stateDir, existsSync),
          stateDir: this.machine.stateDir,
          catalog: () => this.sessions.toolCatalog().catalog,
        }),
        lifetime: this.lifetime,
      })
      this.ready = this.initialize()
    } catch (error) {
      // Release the Cordis service, database, and state lock if initialization fails so an in-process restart can reacquire them.
      try { disposeMemoryService?.() } catch { /* ignore */ }
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Current live capability-pack tool catalog snapshot (`service` vs `fallback`). */
  toolCatalog(): ToolCatalogSnapshot { return this.sessions.toolCatalog() }
  /** List local DSH project workspaces outside `stateDir`, annotated with resident PM occupancy. */
  listLocalWorkspaces(): LocalWorkspaceRow[] {
    return listLocalWorkspaces(
      this.ctx.workspaceRegistry as WorkspaceRegistryLike | undefined,
      this.machine.stateDir,
      this.store.team.superagents.list(),
    )
  }
  /** Resolve `{ workspaceId, directory }` against local `ctx.workspaceRegistry`. */
  resolveWorkspaceBinding(input: { workspaceId?: string; directory?: string }): WorkspaceBinding {
    return resolveLocalWorkspaceBinding(
      this.ctx.workspaceRegistry as WorkspaceRegistryLike | undefined,
      this.machine.stateDir,
      input,
    )
  }
  /** Alice's live Session id. Business relays and origin fallback follow a native, migrated, or promoted Alice. */
  businessSessionId(): string {
    const alice = this.store.team.superagents.list().find(member => isRootSuperagent(member))
    return alice ? sessionIdOfSuperagent(alice) : `superagent-${ALICE_ID}`
  }
  /**
   * The directory Bob's main Session works in; his file tools resolve relative paths from it. It is the deployment
   * state directory until the Session says otherwise, which is where his organization files live.
   */
  private masterCwd(): string {
    const agent = this.ctx.agents.get(this.masterId as SessionId)
    return agent ? this.ctx.workingDirectory.get(agent.session) || this.machine.stateDir : this.machine.stateDir
  }
  /** Mint a native DSH `session-<uuid>` for a newly created resident superagent, or undefined on hosts without native minting. */
  private async createNativeResidentSession(
    cwd: string | undefined,
    title: string,
    options?: EnsureSessionOptions,
  ): Promise<string | undefined> {
    const initialCwd = cwd?.trim() && isAbsolute(cwd.trim()) ? cwd.trim() : this.machine.stateDir
    if (isAbsolute(initialCwd) && !existsSync(initialCwd)) mkdirSync(initialCwd, { recursive: true })
    try {
      const { sessionId } = await this.sessions.createNative(initialCwd, title, 'superagent', undefined, options)
      return sessionId
    } catch (error) {
      if (error instanceof Error && error.message === 'sessionController.create did not return a native sessionId') {
        return undefined
      }
      throw error
    }
  }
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
    if (superagent.role === 'human' || !superagentResident(superagent) || !superagentActive(superagent)) return
    // New API/tool-created roles do not pass through startup migration. Freeze their derived declaration before the first
    // Session bind, and keep an already explicit stamp untouched.
    if (superagent.sessionCapabilities === undefined) {
      const directory = superagent.directory?.trim()
      const clearRelativeDirectory = directory !== undefined && (!directory || !isAbsolute(directory))
      const capabilities = superagentSessionCapabilities({ ...superagent, directory: clearRelativeDirectory ? undefined : directory }, this.machine.stateDir)
      superagent = this.engine.updateSuperagent(superagent.id, { sessionCapabilities: capabilities,
        ...clearRelativeDirectory ? { directory: null } : {} })
    }
    this.profiles.read(superagent)
    if (!this.configured() || this.closing()) return
    const workspace = sessionWorkingDirectory(superagent, this.machine.stateDir, existsSync)
    const sid = sessionIdOfSuperagent(superagent)
    // `Sessions.ensure` binds the Session in the Workbench `session_bindings` table as part of provisioning it, so every
    // resident Session on `:3082` is discoverable from `:36814` without waiting for a manual `session_bind`.
    await this.sessions.ensure(
      sid,
      workspace,
      superagent.name,
      'superagent',
      superagent.agentPreset ? { agentPreset: superagent.agentPreset } : undefined,
    )
    // The Session now exists, so every room that already backs a team containing this superagent can name it. Hiring,
    // promotion, spawn, a sessionId change and startup all pass through here. A room that does not exist yet is left
    // alone: creating it is a separate ensure. One room failing is logged and does not undo the Session.
    await this.syncSuperagentRooms(superagent)
  }
  /** Reconcile durable rooms for teams that already have one and include this superagent. At least all-hands, when it does. */
  private async syncSuperagentRooms(superagent: Superagent): Promise<void> {
    const teams = this.store.team.teams.list().filter(team => team.roomId && team.memberIds.includes(superagent.id))
    for (const listed of teams) {
      const team = this.engine.team(listed.id) ?? listed
      if (!team.roomId || !team.memberIds.includes(superagent.id)) continue
      try {
        await this.rooms.sync(team)
      } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not sync room for superagent %s in team %s: %s', superagent.id, team.id, String(error))
      }
    }
  }
  /** Bind first, then declare the frozen capability stamp; a non-PM explicitly declares `pm: false`. */
  private async bindSession(sessionId: string, capabilities: SessionCapabilities, options?: BindSessionOptions): Promise<void> {
    await this.workbench.sessionBind({ originSessionId: sessionId, host: this.workbenchSessionHost, sessionId })
    if (!this.workbench.hasSuperAgentToken && options?.allowMissingToken) {
      this.ctx.logger.warn(
        'dsh-superagent skipped session_capability_declare for %s because ONEAGENTS_SUPERAGENT_TOKEN is not configured',
        sessionId,
      )
      return
    }
    await this.workbench.sessionCapabilityDeclare({ originSessionId: sessionId,
      host: this.workbenchSessionHost, sessionId, capabilities })
  }
  /** Read-only probe reporting whether `sessionId` owns any 1ACP binding, working/pending task, or open approval. */
  private async hasWorkbenchSourceState(sessionId: string): Promise<boolean> {
    if (!this.workbench.hasSuperAgentToken) return false
    const [bindingRes, workingRes, pendingRes, approvalsRes] = await Promise.allSettled([
      this.workbench.sessionBindingGet(sessionId, { signal: this.lifetime }),
      this.workbench.listTasks({ originSessionId: sessionId, filter: 'working', limit: 1 }, { signal: this.lifetime }),
      this.workbench.listTasks({ originSessionId: sessionId, filter: 'pending', limit: 1 }, { signal: this.lifetime }),
      this.workbench.listApprovals({ originSessionId: sessionId }, { signal: this.lifetime }),
    ])
    const labels = ['session_binding_get', 'listTasks(working)', 'listTasks(pending)', 'listApprovals'] as const
    const settled = [bindingRes, workingRes, pendingRes, approvalsRes] as const
    for (let i = 0; i < settled.length; i++) {
      const entry = settled[i]!
      if (entry.status !== 'rejected') continue
      if (entry.reason instanceof WorkbenchHttpError && entry.reason.status === 404) continue
      this.ctx.logger.warn('dsh-superagent 1ACP probe %s failed for %s: %s', labels[i], sessionId, String(entry.reason))
    }
    if (bindingRes.status === 'fulfilled' && bindingRes.value.bound) return true
    if (workingRes.status === 'fulfilled' && workingRes.value.tasks.length > 0) return true
    if (pendingRes.status === 'fulfilled' && pendingRes.value.tasks.length > 0) return true
    if (approvalsRes.status === 'fulfilled' && approvalsRes.value.items.length > 0) return true
    return false
  }
  /**
   * Promote an ordinary Session into a business superagent via deterministic memory inheritance: extracts a handoff
   * (`1session` with fallback), probes 1ACP state (Option A), mints a new native shell inside its role directory (or merges
   * into an existing superagent's Session), binds before optional `session_rotate`, persists inherited memory and silently
   * injects it, records always-on forwarding, and archives the source Session.
   */
  promote(request: PromoteRequest): Promise<PromoteResult> {
    return promoteSuperagent({
      context: this.ctx,
      store: this.store,
      engine: this.engine,
      machine: this.machine,
      masterId: this.masterId,
      personSeatSessionId: this.personSeatSessionId,
      hasSuperAgentToken: this.workbench.hasSuperAgentToken,
      createNativeSession: (cwd, title, options) => this.createNativeResidentSession(cwd, title, options),
      ensureSuperagentSession: superagent => this.ensureSuperagentSession(superagent),
      injectContext: (sessionId, requestId, text, summary) =>
        this.sessions.prompt(sessionId, requestId, text, { inject: summary }),
      forwardRule: sourceSessionId => this.sessions.forwardRule(sourceSessionId),
      recordForward: (sourceSessionId, targetSessionId, targetSuperagentId, promotedAt) =>
        this.sessions.recordForward(sourceSessionId, targetSessionId, targetSuperagentId, promotedAt),
      extractHandoff: this.customExtractHandoff
        ?? (sourceSessionId => extractSessionHandoff(this.ctx, sourceSessionId, { signal: this.lifetime })),
      hasWorkbenchSourceState: sessionId => this.hasWorkbenchSourceState(sessionId),
      rotateWorkbenchSession: input => this.workbench.sessionRotate({
        fromOriginSessionId: input.fromOriginSessionId,
        toOriginSessionId: input.toOriginSessionId,
        host: this.workbenchSessionHost,
        clientRequestId: input.clientRequestId,
        ...(input.reason ? { reason: input.reason } : {}),
      }, { signal: this.lifetime }),
      readActiveWorkSummary: sessionId => this.readActiveWorkSummary(sessionId),
      // A promoted Session is bound in the Workbench strictly before rotation/commit, so `:36814` can route to it.
      bindSession: (sessionId, capabilities, options) => this.bindSession(sessionId, capabilities, options),
      releaseSession: (sessionId, options) => this.releaseSession(sessionId, options),
      resolveWorkspaceBinding: input => this.resolveWorkspaceBinding(input),
    }, request)
  }
  /** Best-effort compact snapshot of active 1ACP tasks (`working`/`pending`) and open approvals for a Session being rotated. */
  private async readActiveWorkSummary(sessionId: string): Promise<string | undefined> {
    const [workingRes, pendingRes, approvalsRes] = await Promise.allSettled([
      this.workbench.listTasks({ originSessionId: sessionId, filter: 'working', limit: 20 }, { signal: this.lifetime }),
      this.workbench.listTasks({ originSessionId: sessionId, filter: 'pending', limit: 20 }, { signal: this.lifetime }),
      this.workbench.listApprovals({ originSessionId: sessionId }, { signal: this.lifetime }),
    ])
    const taskMap = new Map<string, { jobId: string; title?: string; status?: string; roleId?: string; targetId?: string }>()
    for (const settled of [workingRes, pendingRes]) {
      if (settled.status !== 'fulfilled') continue
      for (const task of settled.value.tasks) {
        if (!taskMap.has(task.jobId)) {
          taskMap.set(task.jobId, {
            jobId: task.jobId,
            ...(task.title ? { title: task.title } : {}),
            ...(task.executionStatus ? { status: task.executionStatus } : {}),
            ...(task.roleId ? { roleId: task.roleId } : {}),
            ...(task.targetId ? { targetId: task.targetId } : {}),
          })
        }
      }
    }
    const approvals = approvalsRes.status === 'fulfilled' ? approvalsRes.value.items : []
    if (!taskMap.size && !approvals.length) return undefined
    const lines: string[] = []
    if (taskMap.size) {
      lines.push('### Active Tasks')
      for (const task of taskMap.values()) {
        const meta = [task.status, task.roleId ?? task.targetId].filter(Boolean).join(', ')
        lines.push(`- \`${task.jobId}\`${task.title ? ` ${task.title}` : ''}${meta ? ` (${meta})` : ''}`)
      }
    }
    if (approvals.length) {
      if (lines.length) lines.push('')
      lines.push('### Pending Approvals')
      for (const item of approvals) {
        const label = item.title || item.toolTitle || item.question || item.kind
        const jobSuffix = item.sourceJobId || item.jobId ? ` [job=${item.sourceJobId ?? item.jobId}]` : ''
        lines.push(`- \`${item.requestId}\` (${item.kind}): ${label}${jobSuffix}`)
      }
    }
    return lines.join('\n')
  }
  /**
   * Rotate a resident superagent onto a freshly minted Session with the requested `agentPreset` (and optional `model`),
   * strictly enforcing `ONEAGENTS_SUPERAGENT_TOKEN` fail-closed auth, `sessionBind` + `sessionCapabilityDeclare` before
   * 1ACP `session_rotate`, and orphan cleanup on pre-rotate failure.
   */
  async rotateSession(superagentId: string, request: Omit<RotateSessionRequest, 'superagentId'> = {}): Promise<RotateSessionResult> {
    if (!this.workbench.hasSuperAgentToken) {
      throw new RotateSessionError(
        403,
        'Session rotation requires ONEAGENTS_SUPERAGENT_TOKEN to declare capabilities and rotate 1ACP Workbench state',
        'superagent_capability_auth_required',
      )
    }
    return await rotateSuperagentSession({
      context: this.ctx,
      store: this.store,
      engine: this.engine,
      machine: this.machine,
      createNativeSession: (cwd, title, options) => this.createNativeResidentSession(cwd, title, options),
      bindSession: async (sessionId, capabilities) => {
        await this.bindSession(sessionId, capabilities)
      },
      rotateWorkbenchSession: input => this.workbench.sessionRotate({
        fromOriginSessionId: input.fromOriginSessionId,
        toOriginSessionId: input.toOriginSessionId,
        host: this.workbenchSessionHost,
        clientRequestId: input.clientRequestId,
        ...(input.reason ? { reason: input.reason } : {}),
      }, { signal: this.lifetime }),
      readActiveWorkSummary: sessionId => this.readActiveWorkSummary(sessionId),
      extractHandoff: this.customExtractHandoff
        ?? (sourceSessionId => extractSessionHandoff(this.ctx, sourceSessionId, { signal: this.lifetime })),
      ensureSuperagentSession: superagent => this.ensureSuperagentSession(superagent),
      injectContext: (sessionId, requestId, text, summary) =>
        this.sessions.prompt(sessionId, requestId, text, { inject: summary }),
      forwardRule: sourceSessionId => this.sessions.forwardRule(sourceSessionId),
      recordForward: (sourceSessionId, targetSessionId, targetSuperagentId, rotatedAt) =>
        this.sessions.recordForward(sourceSessionId, targetSessionId, targetSuperagentId, rotatedAt),
      releaseSession: (sessionId, options) => this.releaseSession(sessionId, options),
    }, { ...request, superagentId })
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
  /**
   * Clear a directory that names one of the specialist's own old Session directories rather than a project it owns. A
   * directory names the project a specialist is responsible for, so a leftover own-directory would be read as a project.
   */
  private clearLegacyDirectory(superagent: Superagent): void {
    if (superagent.role === 'human') return
    const directory = superagent.directory?.trim()
    if (!directory) return
    const ids = [superagent.id, ...(superagent.legacyId?.trim() && superagent.legacyId.trim() !== superagent.id ? [superagent.legacyId.trim()] : [])]
    const isOwnLegacy = ids.some(id =>
      legacySuperagentDirectories(id, this.machine.stateDir).includes(directory)
      || directory === join(this.machine.stateDir, '.agents', 'role', id))
    if (!isOwnLegacy) return
    this.engine.updateSuperagent(superagent.id, { directory: null })
  }
  private closing(): boolean { return this.closingFlag }
  /** Wake a resident before an external submit uses its workspace. A roster failure must not block the job. */
  private activateWorkspace(cwd: string): void {
    try { this.workspaceRoster.activateByAbsolutePath(cwd) }
    catch (error) {
      this.ctx.logger.warn('dsh-superagent could not activate workspace %s: %s', cwd, String(error))
    }
  }
  /** Backfill only missing Stage 1 role fields on historical roster entries; complete rows emit nothing. */
  private backfillRosterCapabilities(): void {
    for (const superagent of this.store.team.superagents.list()) {
      if (superagent.role === 'human' || isRootSuperagent(superagent)) continue
      const layer = superagent.layer === undefined ? superagentLayerOf(superagent) : undefined
      const level = superagent.level === undefined ? 1 : undefined
      const directory = superagent.directory?.trim()
      const clearRelativeDirectory = superagent.sessionCapabilities === undefined
        && directory !== undefined && (!directory || !isAbsolute(directory))
      const currentCapabilities = superagent.sessionCapabilities
      const sessionCapabilities = currentCapabilities === undefined
        ? superagentSessionCapabilities({ ...superagent, directory: clearRelativeDirectory ? undefined : directory }, this.machine.stateDir)
        : currentCapabilities.roleKind === undefined || currentCapabilities.roleId === undefined
          ? { ...currentCapabilities,
            ...currentCapabilities.roleKind === undefined ? { roleKind: sessionCapabilityRoleKindOf(superagent) } : {},
            ...currentCapabilities.roleId === undefined ? { roleId: superagent.id } : {} }
          : undefined
      if (layer === undefined && level === undefined && sessionCapabilities === undefined) continue
      this.engine.updateSuperagent(superagent.id, { ...layer !== undefined ? { layer } : {},
        ...level !== undefined ? { level } : {}, ...sessionCapabilities !== undefined ? { sessionCapabilities } : {},
        ...clearRelativeDirectory ? { directory: null } : {} })
    }
  }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    // `oneagents-acp` may load before or after this plugin: the injection waits for the service and releases on unload.
    this.disposers.push(registerAcpMcpProvider(this.ctx, this.acpMcp, {
      superagents: () => this.store.team.superagents.list(),
      port: () => this.webServerPort(),
    }))
    const feishuClis = this.store.team.superagents.list().flatMap(superagent => superagent.feishuCli?.trim() ? [superagent.feishuCli.trim()] : [])
    if (!await this.setup.run(this.store.settings(), feishuClis)) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    // The person is a member of every team it joins, so it must exist before a team is created or a message is sent.
    this.engine.ensureHuman()
    // Alice is the level-0 business root. Fresh deployments prefer a DSH-minted native `session-<uuid>`; migrated
    // deployments keep their existing root row (`superagent-alice`, etc.).
    const existingRoot = this.store.team.superagents.list().find(member => isRootSuperagent(member))
    let defaultRootSessionId: string | undefined
    if (!existingRoot) {
      try {
        defaultRootSessionId = await this.createNativeResidentSession(this.machine.stateDir, 'Alice')
      } catch {
        // Fallback for hosts whose sessionController.create requires an explicit sessionId.
      }
    }
    this.engine.ensureAlice(this.machine.stateDir, defaultRootSessionId)
    // A directory that names one of a specialist's own old Session directories is not a project it owns.
    for (const superagent of this.store.team.superagents.list()) this.clearLegacyDirectory(superagent)
    // Derive stamps only after legacy own-directory values were cleared, so they can never become a frozen project root.
    this.backfillRosterCapabilities()
    // A persona registered before AGENTS.md existed is that superagent's brief. Seed it once, so dropping it from the prompt
    // does not leave an existing superagent without the identity it was given.
    for (const superagent of this.store.team.superagents.list()) if (superagent.role !== 'human') this.profiles.read(superagent)
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'Bob', 'orchestrator')
    await this.sessions.ensurePersonSeat(this.personSeatSessionId, this.machine.stateDir)
    for (const superagent of this.store.team.superagents.list()) {
      if (superagent.role === 'human' || !superagentResident(superagent) || !superagentActive(superagent)) continue
      try { await this.ensureSuperagentSession(superagent) } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not initialize superagent %s session: %s', superagent.id, String(error))
      }
    }
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // Roster and Sessions exist, so a stale resident can be archived and a recently used one woken. A dark gateway only warns.
    if (!this.closing()) {
      try { await this.workspaceRoster.refreshActivity() }
      catch (error) {
        this.ctx.logger.warn('dsh-superagent could not refresh workspace activity: %s', String(error))
      }
    }
    // 1ACP acp-pm/v1 PM Scope startup replay, mounted after ensureSuperagentSession and the activity refresh. It is
    // idempotent and warn-only: a missing SuperAgent token or an unreachable gateway never blocks startup.
    if (!this.closing()) {
      // Arm event forwarding right before the queue-based replay: an update arriving during its awaits queues behind
      // replayOnStartup() (same PmScopeSync serial chain) instead of being dropped, then still sees a stale snapshot.
      this.pmScopeEventsArmed = true
      try { await this.pmScopeSync.replayOnStartup() }
      catch (error) {
        this.ctx.logger.warn('dsh-superagent could not replay PM scopes at startup: %s', String(error))
      }
    }
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.residentTriggers.start()
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  /**
   * The one builder of a specialist's tool surface: its org and group tools, exactly as its native DSH Session registers
   * them. Dispatch, review and approval are 1ACP's own Layer B tools (`task_dispatch`, `task_review`, `approval_list`, …), so
   * no per-specialist proxy glue is built here. The ACP MCP endpoint calls this too, so an external agent and a native
   * Session never diverge.
   */
  private specialistTools(superagent: Superagent): Tool[] {
    return superagentTools({
      engine: this.toolHost.engine as unknown as Parameters<typeof superagentTools>[0]['engine'],
      rooms: this.rooms,
      superagent,
      stateDir: this.machine.stateDir,
      createNativeSession: (cwd, title) => this.createNativeResidentSession(cwd, title),
      ensureSuperagentSession: target => this.ensureSuperagentSession(target),
      releaseSession: (sessionId, options) => this.releaseSession(sessionId, options),
      archiveSession: sessionId => safeArchiveSession({ context: this.ctx }, sessionId, 'orphan spawned'),
    })
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId,
      businessSessionId: () => this.businessSessionId(), sourceLinks,
      // Read fresh, never captured: `httpHost()` runs from inside `initialize()`, before `this.ready` has been assigned,
      // so a snapshot taken here would be `undefined` and `await runtime.ready` would never wait for startup.
      get ready() { return runtime.ready },
      profiles: runtime.profiles,
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, restart: () => { setup.restart() }, requestPass: () => { passes.request() },
      createNativeSession: (cwd, title, options) => runtime.createNativeResidentSession(cwd, title, options),
      bindSession: (sessionId, capabilities, options) => runtime.bindSession(sessionId, capabilities, options),
      get hasSuperAgentToken() { return runtime.workbench.hasSuperAgentToken },
      context: runtime.ctx,
      ensureSuperagentSession: superagent => runtime.ensureSuperagentSession(superagent),
      residentTriggers: runtime.residentTriggers,
      releaseSession: (sessionId, options) => runtime.releaseSession(sessionId, options),
      promote: request => runtime.promote(request),
      rotateSession: (superagentId, request) => runtime.rotateSession(superagentId, request),
      delivery: runtime.delivery,
      workbench: runtime.workbench,
      workspaceRoster: runtime.workspaceRoster,
      rooms: runtime.rooms,
      personSeatSessionId: runtime.personSeatSessionId,
      get lifetime() { return runtime.lifetime },
      acpMcp: (req, res) => runtime.acpMcp.handle(req, res),
      toolCatalog: () => runtime.toolCatalog(),
      listLocalWorkspaces: () => runtime.listLocalWorkspaces(),
      resolveWorkspaceBinding: input => runtime.resolveWorkspaceBinding(input),
      models: () => readModelCatalog(this.ctx) }
  }
  private webServerPort(): number {
    const port = this.ctx.webServer.port
    if (port === undefined) throw new Error('Web server port is not bound yet')
    return port
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.residentTriggers.dispose()
      this.assessor.stop()
      const superagentIds = this.store.team.superagents.list().filter(superagent => superagent.role !== 'human')
        .map(superagent => sessionIdOfSuperagent(superagent))
      const ids = [this.masterId, this.personSeatSessionId, ...superagentIds]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      await this.executor.shutdown()
      this.executor.dispose()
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
