/**
 * Promoting an ordinary DSH Session into a business superagent via deterministic memory inheritance:
 *
 * - **New superagent**: validates preset/model and auth in pre-flight, extracts a deterministic memory handoff (`1session
 *   trajectory --view handoff`, with deterministic fallback), probes 1ACP state (Option A), mints a brand-new native DSH
 *   Session inside `<project-root>/.1agents/roles/<id>` with the requested `agentPreset` (and optional DSH `model`),
 *   strictly binds & declares frozen capabilities BEFORE optional 1ACP `session_rotate` takeover, commits `sa-<uuid>`
 *   (when `id` is omitted) and durable always-on forwarding `sourceSessionId -> newSessionId`, then runs fault-tolerant
 *   post-commit finalization (durable memory file, decorate/room sync, silent zero-LLM `agent.inject`, and auto-archiving
 *   `sourceSessionId`).
 * - **Merge into existing superagent**: preserves the existing superagent's current `sessionId` untouched, binds before
 *   optional best-effort 1ACP `session_rotate` (tolerating `404` and `409 TARGET_NOT_EMPTY`), writes inherited memory and
 *   injects the handoff into the existing Session, records `sourceSessionId -> existingSessionId`, and auto-archives
 *   `sourceSessionId`.
 *
 * In-place `bind` and DSH `sessionController.fork` are no longer used for promotion.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import {
  ALICE_ID, assertUniqueWorkspacePm, checkedCapabilityProjectRoot, checkedParentSessionId,
  checkedSessionCapabilities, checkedSessionId, checkedSuperagentHost, checkedSuperagentId,
  checkedSuperagentLevel, checkedWorkspaceId, isExternalAcpPreset, isRootSuperagent, newSuperagentId,
  sessionIdOfSuperagent, sessionWorkingDirectory, superagentActive, superagentResident, superagentSessionCapabilities,
  UserError, WorkspaceBindingError,
  type EngineForTeamPanel, type ResidentRoleKind, type ResidentToolPolicy, type ResidentTriggerRule,
  type SessionCapabilities, type Superagent, type SuperagentLayer,
} from '../core/index.ts'
import { KV, type SessionForwardRule } from '../kv.ts'
import type { RoleModel } from '../policy.ts'
import {
  extractSessionHandoff, formatHandoffInjection, writeInheritedMemoryFile,
  type HandoffMetadata, type SessionHandoff,
} from './session-handoff.ts'
import {
  assertNoForwardCycle, cleanupOrphanSession, finalizeShellPostCommit, mintRoleShellSession,
  normalizeShellErrorStatus, safeReleaseSession, ShellError, validatePresetAndModel, withShellLock,
  type BindSessionOptions, type ReleaseSession, type RotateWorkbenchInput, type ShellErrorStatus,
} from './session-shell.ts'
import type { EnsureSessionOptions } from './sessions.ts'
import type { Store } from './store.ts'
import {
  WorkbenchHttpError, WorkbenchUnavailableError, type WorkbenchSessionRotateResult,
} from './workbench-client.ts'
import { resolveLocalWorkspaceBinding, type WorkspaceBinding, type WorkspaceRegistryLike } from './workspaces.ts'

export type { ReleaseSession }

/** Canonical promotion mode: deterministic memory inheritance into a superagent Session. */
export type PromoteMode = 'inherit'
/** Accepted request mode values (`'bind'` is explicitly rejected with HTTP 400). */
export type PromoteRequestMode = 'inherit' | 'fork' | 'bind'

/** Explicit error message returned whenever a caller attempts legacy in-place `bind`. */
export const BIND_UNSUPPORTED_MESSAGE =
  'In-place bind is no longer supported; promotion creates or merges into a superagent Session with memory inheritance.'

/** A failure the promote route answers with its own status, readable message, and optional error code. */
export class PromoteError extends Error {
  constructor(
    readonly status: ShellErrorStatus,
    message: string,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'PromoteError'
  }
}

/** The new-superagent fields a promotion may carry. When `id` is omitted, a new `sa-<uuid>` logical id is generated. */
export interface PromoteNewSuperagent {
  id?: string
  name: string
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
  repository?: string
  feishuCli?: string
  acpRoleId?: string
  companionRoleId?: string
  /** Optional target DSH/ACP agent preset minted in one step on promotion. */
  agentPreset?: string
  /** Optional DSH model selection (valid only for native DSH presets; refused on `oneagents-acp-*`). */
  model?: RoleModel
}

/** What a promotion request asks for, already parsed: a source Session, optional mode, and one of the two targets. */
export interface PromoteRequest {
  sourceSessionId: string
  mode?: PromoteRequestMode
  /** Merge memory from `sourceSessionId` into this existing superagent (preserving its current Session). */
  targetSuperagentId?: string
  /** Or create a new superagent with a freshly minted native Session shell inside its role directory. */
  newSuperagent?: PromoteNewSuperagent
  /** Deprecated fork cut point (retained only for schema compatibility; ignored under memory inheritance). */
  atSeq?: number
  /** The project directory to record, ahead of the superagent's own and of the inherited one. */
  directory?: string
  /** Local DSH workspace id to bind, resolving `directory` from `ctx.workspaceRegistry`. */
  workspaceId?: string
  /** Reserved extension slot for 1ACP `host:<remote>` target (omitted defaults to local). */
  host?: string
}

/** The response the route returns: which superagent owns which Session, whether it merged, and whether the source was archived. */
export interface PromoteResult {
  id: string
  sessionId: string
  sourceSessionId: string
  mode: PromoteMode
  merged?: boolean
  archived: boolean
  agentPreset?: string
  memoryFilePath?: string
  workbenchRotated?: boolean
  workbenchResult?: WorkbenchSessionRotateResult
  directory?: string
  workspaceId?: string
  host?: string
}

/** Host dependencies of a promotion. */
export interface PromoteHost {
  readonly context: Context
  readonly store: Pick<Store, 'team'> & Partial<Pick<Store, 'get' | 'set'>>
  readonly engine: Pick<EngineForTeamPanel, 'addSuperagent' | 'updateSuperagent'>
  readonly machine: { readonly stateDir: string }
  /** The main Session: it cannot itself be promoted, since Bob is not a business superagent. */
  readonly masterId: string
  /** Optional inert person seat Session: it cannot be promoted or archived. */
  readonly personSeatSessionId?: string
  /** Whether `ONEAGENTS_SUPERAGENT_TOKEN` is configured (fails closed `403` for external ACP presets when explicitly `false`). */
  readonly hasSuperAgentToken?: boolean
  /** Mint a brand-new native DSH Session (`session-<uuid>`) under the target `agentPreset` and optional `model`. */
  createNativeSession(cwd: string, title: string, options?: EnsureSessionOptions): Promise<string | undefined>
  ensureSuperagentSession(superagent: Superagent): Promise<void>
  /** Silently inject handoff context into a superagent Session via `agent.inject` (zero LLM turn). */
  injectContext(sessionId: string, requestId: string, text: string, summary: string): Promise<void>
  /** Look up an existing durable forward rule for `sourceSessionId`. */
  forwardRule?(sourceSessionId: string): SessionForwardRule | undefined
  /** Durably record `sourceSessionId -> targetSessionId` forwarding (refusing self-forwarding and cycles). */
  recordForward(sourceSessionId: string, targetSessionId: string, targetSuperagentId: string, promotedAt?: string): SessionForwardRule
  /** Extract deterministic memory handoff from `sourceSessionId` (wired to `1session` with deterministic fallback). */
  extractHandoff?(sourceSessionId: string): Promise<SessionHandoff>
  /** Read-only probe reporting whether `sourceSessionId` owns any 1ACP binding, working/pending task, or open approval. */
  hasWorkbenchSourceState?(sessionId: string): Promise<boolean>
  /** Atomically transfer in-flight 1ACP work from `sourceSessionId` to the bound target Session (Option A). */
  rotateWorkbenchSession?(input: RotateWorkbenchInput): Promise<WorkbenchSessionRotateResult>
  /** Best-effort summary of active 1ACP tasks and pending approvals owned by `sourceSessionId`. */
  readActiveWorkSummary?(sessionId: string): Promise<string | undefined>
  /** Optional hook overriding `<roleDir>/tdai-memory/inherited-<safeSourceId>.md` writes. */
  writeInheritedMemory?(roleDir: string, handoff: SessionHandoff, meta: HandoffMetadata): string
  /** Bind a resident Session in 1ACP's Workbench and declare its frozen Session capabilities. */
  bindSession?(sessionId: string, capabilities: SessionCapabilities, options?: BindSessionOptions): Promise<void>
  /** Optional hook overriding DSH `workspaceRegistry.archiveSession` calls (used for cleanup and archival). */
  archiveSession?(sessionId: string): Promise<boolean>
  /**
   * Cancels a turn still running in a Session this plugin no longer owns, then releases whatever it registered there.
   * Called to clean up a newly minted native Session when pre-commit binding, rotation, or persistence fails.
   */
  releaseSession?: ReleaseSession
  /** Optional clock override for deterministic timestamps. */
  now?: () => string
  /** Resolve `{ workspaceId, directory }` against local `ctx.workspaceRegistry`. */
  resolveWorkspaceBinding?(input: { workspaceId?: string; directory?: string }): WorkspaceBinding
}

/** The Session namespaces a source Session may not come from: a companion's, a historical worker's, or the person seat. */
const UNPROMOTABLE = ['superagent-companion-', 'worker-', 'person-'] as const

/** Normalize shell, Workbench, or workspace errors into `PromoteError`, preserving HTTP status and optional code. */
function toPromoteError(error: unknown, fallbackMessage: string): PromoteError {
  if (error instanceof PromoteError) return error
  if (error instanceof ShellError) return new PromoteError(error.status, error.message, error.code)
  if (error instanceof WorkbenchHttpError) {
    return new PromoteError(normalizeShellErrorStatus(error.status), error.message, error.code)
  }
  if (error instanceof WorkbenchUnavailableError) {
    return new PromoteError(502, error.message, 'WORKBENCH_UNAVAILABLE')
  }
  if (error instanceof WorkspaceBindingError) {
    return new PromoteError(normalizeShellErrorStatus(error.status), error.message)
  }
  return new PromoteError(500, error instanceof Error ? error.message : fallbackMessage)
}

/**
 * Proves a source Session may be promoted: it is named, it is not the main Session or person seat, and it is not a
 * companion's or a historical worker's.
 * @throws PromoteError when the id is blank; `UserError` `sourceSessionNotPromotable` for a reserved namespace.
 */
export function checkSourceSession(sourceSessionId: string, masterId: string, personSeatSessionId?: string): string {
  const value = sourceSessionId.trim()
  if (!value) throw new PromoteError(400, 'sourceSessionId must not be empty')
  if (value === masterId || value.startsWith('orchestrator-')) throw new UserError('sourceSessionNotPromotable', { sessionId: value })
  if (personSeatSessionId && value === personSeatSessionId) throw new UserError('sourceSessionNotPromotable', { sessionId: value })
  if (UNPROMOTABLE.some(prefix => value.startsWith(prefix))) throw new UserError('sourceSessionNotPromotable', { sessionId: value })
  return value
}

/**
 * The absolute directory a Session runs in, when it is a project rather than one of this deployment's own directories.
 * DSH injects the `AGENTS.md` of the working directory into every request, so a Session under the state directory is the
 * deployment's own workspace and never becomes a superagent's project.
 */
export function inheritedProjectDirectory(cwd: string | undefined, stateDir: string): string | undefined {
  const value = cwd?.trim()
  if (!value || !isAbsolute(value)) return undefined
  const root = resolve(stateDir), target = resolve(value)
  const inside = relative(root, target)
  const outside = inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)
  if (inside === '' || !outside) return undefined
  return target
}

/** The directory a promoted superagent records: the explicit one, then the one it already had, then the Session's own. */
export function effectiveDirectory(directory: string | undefined, existing: Superagent | undefined,
  inherited: string | undefined): string | undefined {
  return directory?.trim() || existing?.directory?.trim() || inherited
}

/** The project directory a live Session runs in, when this deployment does not own it. */
export function liveDirectory(host: PromoteHost, sessionId: string): string | undefined {
  const agent = host.context.agents.get(sessionId as SessionId)
  if (!agent) return undefined
  try { return inheritedProjectDirectory(host.context.workingDirectory.get(agent.session), host.machine.stateDir) }
  catch { return undefined }
}

/**
 * The superagent a promotion targets, without writing anything: the existing one it names, or a new identity whose id is
 * free. Every check that can fail without side effects runs here before any native Session is minted.
 */
export function resolveTarget(host: Pick<PromoteHost, 'store'>, request: PromoteRequest, sessionId?: string):
  Superagent | PromoteNewSuperagent {
  const targetId = request.targetSuperagentId?.trim()
  if (targetId && request.newSuperagent) {
    throw new PromoteError(400, 'Name either targetSuperagentId, or id and name for a new superagent, not both', 'PROMOTE_MERGE_FIELD_CONFLICT')
  }
  if (!targetId && !request.newSuperagent) throw new PromoteError(400, 'A promotion needs targetSuperagentId, or id and name for a new superagent')
  const superagents = host.store.team.superagents.list()
  if (targetId) {
    const existing = host.store.team.superagents.get(targetId)
      ?? superagents.find(member => member.legacyId === targetId)
    if (!existing) throw new PromoteError(404, `Unknown superagent ${targetId}`)
    if (existing.role === 'human') throw new PromoteError(400, `The person in the team chat (${targetId}) runs no Session and cannot be promoted into`)
    if (!superagentActive(existing)) {
      throw new PromoteError(409, `Superagent ${targetId} is disabled; enable it before promoting a Session into it`)
    }
    if (sessionId) checkedSessionId(sessionId, { role: existing.role, selfId: existing.id, superagents })
    return existing
  }
  const created = request.newSuperagent!
  const id = created.id === undefined ? '' : created.id.trim()
  if (created.id !== undefined && !id) throw new PromoteError(400, 'A new superagent needs an id')
  const name = created.name.trim()
  if (!name) throw new PromoteError(400, 'A new superagent needs a name')
  if (id) {
    if (host.store.team.superagents.get(id)) throw new PromoteError(409, `A superagent with the id ${id} already exists`)
    if (id.startsWith('companion-')) throw new PromoteError(400, `A superagent id cannot start with companion-: ${id}`)
  }
  if (sessionId) checkedSessionId(sessionId, { role: 'specialist', superagents })
  return { ...created, ...id ? { id } : {}, name }
}

/**
 * Records the promotion in the roster:
 * - For an existing superagent: preserves its existing `sessionId` untouched, marks `resident: true`, and optionally
 *   records `directory` (never for Alice).
 * - For a new superagent: registers it with the freshly minted `sessionId`, `resident: true`, `promotedFromSessionId`,
 *   and a logical `sa-<uuid>` id when `id` was omitted.
 */
export function commitPromotion(host: Pick<PromoteHost, 'engine'>, request: PromoteRequest,
  target: Superagent | PromoteNewSuperagent, sessionId: string, directory: string | undefined,
  workspaceId?: string, hostTarget?: string): Superagent {
  if ('createdAt' in target) {
    const isAlice = isRootSuperagent(target)
    return host.engine.updateSuperagent(target.id, {
      resident: true,
      ...(!isAlice && directory && directory !== target.directory ? { directory } : {}),
      ...(!isAlice && workspaceId && workspaceId !== target.workspaceId ? { workspaceId } : {}),
      ...(hostTarget && hostTarget !== target.host ? { host: hostTarget } : {}),
    })
  }
  const created = target as PromoteNewSuperagent
  const resolvedId = created.id?.trim() || newSuperagentId()
  const sourceSessionId = request.sourceSessionId.trim()
  return host.engine.addSuperagent({
    id: resolvedId,
    name: created.name,
    role: 'specialist',
    resident: true,
    createdAt: '',
    sessionId,
    ...(created.agentPreset !== undefined ? { agentPreset: created.agentPreset.trim() } : {}),
    ...sourceSessionId ? { promotedFromSessionId: sourceSessionId } : {},
    ...(created.layer !== undefined ? { layer: created.layer } : {}),
    ...(created.level !== undefined ? { level: created.level } : {}),
    ...(created.roleKind !== undefined ? { roleKind: created.roleKind } : {}),
    ...(created.toolPolicy !== undefined ? { toolPolicy: created.toolPolicy } : {}),
    ...(created.parentSessionId !== undefined ? { parentSessionId: created.parentSessionId } : {}),
    ...(created.triggers !== undefined ? { triggers: created.triggers } : {}),
    ...(created.joinAllHands !== undefined ? { joinAllHands: created.joinAllHands } : {}),
    ...(created.skills?.length ? { skills: created.skills } : {}),
    ...(created.sessionCapabilities !== undefined ? { sessionCapabilities: created.sessionCapabilities } : {}),
    ...(directory ? { directory } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(hostTarget ? { host: hostTarget } : {}),
    ...created.capabilities?.length ? { capabilities: created.capabilities } : {},
    ...created.persona ? { persona: created.persona } : {},
    ...created.repository ? { repository: created.repository } : {},
    ...created.feishuCli ? { feishuCli: created.feishuCli } : {},
    ...created.acpRoleId ? { acpRoleId: created.acpRoleId } : {},
    ...created.companionRoleId ? { companionRoleId: created.companionRoleId } : {},
  })
}

/** The `session/…` code a DSH Remote failure carries, read structurally so a bundled copy of the class still matches. */
function remoteCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/**
 * Stops a live Session from acting as the superagent that no longer addresses it: cancel a turn still running there, and
 * release the prompt section, tools and guard this plugin registered on it.
 */
export function releasePromotedSession(host: Pick<PromoteHost, 'context' | 'releaseSession'>, sessionId: string,
  keepInbox = true): void {
  safeReleaseSession(host, sessionId, keepInbox)
}

/** Prove a promotion's frozen capability stamp agrees with its layer and effective project before mutating anything. */
function assertPromotionCapabilities(target: Superagent | PromoteNewSuperagent, existing: Superagent | undefined,
  directory: string | undefined): void {
  const layer = target.layer ?? existing?.layer ?? 'pm'
  const capabilities = target.sessionCapabilities ?? existing?.sessionCapabilities
  if (!capabilities) return
  if (typeof capabilities.homeCwd !== 'string' || !isAbsolute(capabilities.homeCwd)
    || capabilities.pm !== (layer === 'pm')
    || (directory !== undefined && directory.trim() !== capabilities.homeCwd.trim())) {
    throw new PromoteError(400, 'Session capabilities must match the role layer and the promoted project directory')
  }
}

/** Refuse subagent and side sessions whenever a source Session's header exposes `origin`. */
function assertPromotableOrigin(sourceSessionId: string, header: unknown): void {
  const origin = header && typeof header === 'object' ? (header as { origin?: unknown }).origin : undefined
  if (origin === 'subagent' || origin === 'side') {
    throw new UserError('sourceSessionNotPromotable', { sessionId: sourceSessionId })
  }
}

/** Verify that `sourceSessionId` exists (live or persisted) and is not a subagent/side Session, without waking a cold Session. */
async function assertSourceSessionExists(host: PromoteHost, sourceSessionId: string): Promise<void> {
  const id = sourceSessionId as SessionId
  const liveAgent = host.context.agents?.get(id)
  if (liveAgent) {
    assertPromotableOrigin(sourceSessionId, (liveAgent.session as { header?: unknown } | undefined)?.header)
    return
  }
  const persistence = host.context.sessionPersistence as unknown as {
    stat?: (sessionId: SessionId) => Promise<{ header?: unknown } | undefined>
    open?: (sessionId: SessionId, mode: 'read') => Promise<{ [Symbol.asyncDispose]?: () => PromiseLike<void>; close?: () => PromiseLike<void> }>
  } | undefined
  if (typeof persistence?.stat === 'function') {
    const info = await persistence.stat(id)
    if (!info) throw new PromoteError(404, `Session ${sourceSessionId} was not found`)
    assertPromotableOrigin(sourceSessionId, info.header)
    return
  }
  if (typeof persistence?.open === 'function') {
    try {
      const handle = await persistence.open(id, 'read')
      const dispose = handle?.[Symbol.asyncDispose]
      if (typeof dispose === 'function') await dispose.call(handle)
      else if (typeof handle?.close === 'function') await handle.close()
      return
    } catch (error) {
      if (error instanceof Error && (error.name === 'SessionPersistenceNotFoundError' || /not found/i.test(error.message))) {
        throw new PromoteError(404, `Session ${sourceSessionId} was not found`)
      }
      throw error
    }
  }
  const controller = host.context.sessionController as {
    resolveAgent?: (sessionId: SessionId) => Promise<{ agent: { session?: { header?: unknown } } } | { error: unknown }>
  } | undefined
  if (typeof controller?.resolveAgent === 'function') {
    const resolved = await controller.resolveAgent(id)
    if ('error' in resolved) {
      const code = remoteCode(resolved.error)
      if (code === 'session/agent-busy' || code === 'session/writer-held') {
        const detail = resolved.error instanceof Error ? resolved.error.message : String(resolved.error)
        throw new PromoteError(409, `Session ${sourceSessionId} cannot be promoted: ${detail}`)
      }
      throw new PromoteError(404, `Session ${sourceSessionId} was not found`)
    }
    assertPromotableOrigin(sourceSessionId, resolved.agent?.session?.header)
  }
}

/**
 * Promote `request.sourceSessionId` into a business superagent via the unified 5-stage shell lifecycle:
 *
 * 1. Pre-flight (zero side effects): refuse `bind`, validate ownership/forwards/target/preset/model/token, lock keys.
 * 2. Read-only extraction: extract deterministic handoff, finalize directory/capabilities, probe 1ACP source state (Option A).
 * 3. Mint clean shell in `<roleDir>` (Case 1 only) and verify no forward cycle.
 * 4. Strictly `await bindSession` BEFORE optional 1ACP `session_rotate` (orphan cleanup on Case 1 pre-commit failure).
 * 5. Commit + fault-tolerant post-commit (NEVER revoke `newSessionId` once `session_rotate` succeeded).
 */
export async function promoteSuperagent(host: PromoteHost, request: PromoteRequest): Promise<PromoteResult> {
  // Stage 1: Pre-flight (zero side effects).
  if (request.mode === 'bind') {
    throw new PromoteError(400, BIND_UNSUPPORTED_MESSAGE)
  }
  const mode: PromoteMode = 'inherit'
  const sourceSessionId = checkSourceSession(request.sourceSessionId, host.masterId, host.personSeatSessionId)

  const allSuperagents = host.store.team.superagents.list()
  const owner = allSuperagents
    .find(superagent => superagent.role !== 'human' && sessionIdOfSuperagent(superagent) === sourceSessionId)
  if (owner) {
    if (!superagentResident(owner)) {
      throw new PromoteError(
        409,
        `Session ${sourceSessionId} belongs to demoted superagent ${owner.id}; reactivate it with lead_team_update_superagent({ id: "${owner.id}", resident: true }) or PUT sessions/${sourceSessionId}/resident instead of promoting it.`,
        'SESSION_OWNED_BY_DEMOTED_SUPERAGENT',
      )
    }
    throw new PromoteError(409, `Session ${sourceSessionId} already belongs to superagent ${owner.id}`, 'SESSION_ALREADY_OWNED')
  }
  const historyOwner = allSuperagents
    .find(superagent => superagent.role !== 'human' && superagent.sessionHistory?.some(record => record.sessionId === sourceSessionId))
  if (historyOwner) {
    throw new PromoteError(
      409,
      `Session ${sourceSessionId} is a retired shift of superagent ${historyOwner.id} and cannot be promoted`,
      'SESSION_ALREADY_ROTATED',
    )
  }
  const existingForward = host.forwardRule
    ? host.forwardRule(sourceSessionId)
    : host.store.get?.(KV.sessions.forwards)?.[sourceSessionId]
  if (existingForward) {
    throw new PromoteError(409,
      `Session ${sourceSessionId} was already promoted and forwards to ${existingForward.targetSessionId} (${existingForward.targetSuperagentId})`)
  }

  const target = resolveTarget(host, request)
  const existing = 'createdAt' in target ? target : undefined
  const isAlice = existing ? isRootSuperagent(existing) : false
  let targetPreset: string | undefined
  let model: RoleModel | undefined
  if (!existing) {
    const created = target as PromoteNewSuperagent
    try {
      const validated = validatePresetAndModel(created.agentPreset, created.model)
      targetPreset = validated.targetPreset
      model = validated.model
    } catch (error) {
      throw toPromoteError(error, 'Invalid agentPreset or model')
    }
    if (isExternalAcpPreset(targetPreset) && host.hasSuperAgentToken === false) {
      throw new PromoteError(
        403,
        'Promoting onto an external ACP preset requires ONEAGENTS_SUPERAGENT_TOKEN',
        'superagent_capability_auth_required',
      )
    }
  }

  const resolveBinding = (input: { workspaceId?: string; directory?: string }): WorkspaceBinding => {
    try {
      return host.resolveWorkspaceBinding
        ? host.resolveWorkspaceBinding(input)
        : resolveLocalWorkspaceBinding(host.context.workspaceRegistry as WorkspaceRegistryLike | undefined, host.machine.stateDir, input)
    } catch (error) {
      if (error instanceof WorkspaceBindingError) throw new PromoteError(error.status, error.message)
      throw error
    }
  }
  const hostTarget = request.host !== undefined ? (() => {
    try { return checkedSuperagentHost(request.host) }
    catch (error) {
      if (error instanceof WorkspaceBindingError) throw new PromoteError(error.status, error.message)
      throw error
    }
  })() : undefined
  if (isAlice && (request.directory?.trim() || request.workspaceId?.trim())) {
    throw new PromoteError(400, 'Alice is the level-0 business root and cannot be bound to a project directory')
  }
  const explicitBinding = !isAlice && (request.workspaceId?.trim() || request.directory?.trim())
    ? resolveBinding({
      ...request.workspaceId?.trim() ? { workspaceId: request.workspaceId } : {},
      ...request.directory?.trim() ? { directory: request.directory } : {},
    })
    : {}

  const lockKeys = existing
    ? [`promote:${sourceSessionId}`, `superagent:${existing.id}`]
    : [`promote:${sourceSessionId}`]

  return await withShellLock(lockKeys, async () => {
    if (existing) {
      assertNoForwardCycle(
        host.store.get?.(KV.sessions.forwards),
        sourceSessionId,
        sessionIdOfSuperagent(existing),
        msg => new PromoteError(409, msg, 'FORWARD_CYCLE'),
      )
    }
    await assertSourceSessionExists(host, sourceSessionId)

    const canInheritDirectory = !isAlice && !existing?.sessionCapabilities
    const inheritedLive = canInheritDirectory ? liveDirectory(host, sourceSessionId) : undefined
    const intendedDirectory = isAlice ? undefined : effectiveDirectory(explicitBinding.directory, existing, inheritedLive)
    assertPromotionCapabilities(target, existing, intendedDirectory)

    // Stage 2: Read-only extraction & Option A 1ACP source-state probe.
    const handoff = host.extractHandoff
      ? await host.extractHandoff(sourceSessionId)
      : await extractSessionHandoff(host.context, sourceSessionId)

    const inheritedFromHandoff = canInheritDirectory ? inheritedProjectDirectory(handoff.cwd, host.machine.stateDir) : undefined
    const directory = isAlice ? undefined : effectiveDirectory(explicitBinding.directory, existing, inheritedLive ?? inheritedFromHandoff)
    assertPromotionCapabilities(target, existing, directory)
    const resolvedWorkspaceId = isAlice
      ? undefined
      : explicitBinding.workspaceId
        ?? (directory ? resolveBinding({ directory }).workspaceId : undefined)
        ?? existing?.workspaceId

    // Pre-Stage 3/4 domain invariant checks (zero side effects): align with `POST /superagents` and
    // `lead_team_create_superagent` so invalid level/parent/workspace/unique-PM cannot fail AFTER `session_rotate`.
    const currentRoster = host.store.team.superagents.list()
    let preflightNewId: string | undefined
    let preflightExplicitCapabilities: SessionCapabilities | undefined
    if (existing) {
      const nextDirectory = !isAlice && directory && directory !== existing.directory ? directory : existing.directory
      const nextWorkspaceId = !isAlice && resolvedWorkspaceId && resolvedWorkspaceId !== existing.workspaceId
        ? resolvedWorkspaceId
        : existing.workspaceId
      if (!isAlice && nextWorkspaceId !== undefined) {
        try { checkedWorkspaceId(nextWorkspaceId) }
        catch (error) { throw toPromoteError(error, 'Invalid workspaceId') }
      }
      if (!isAlice && existing.sessionCapabilities) {
        checkedCapabilityProjectRoot(nextDirectory, existing.sessionCapabilities)
      }
      const draftMerged: Superagent = {
        ...existing,
        resident: true,
        ...(nextDirectory !== undefined ? { directory: nextDirectory } : {}),
        ...(nextWorkspaceId !== undefined ? { workspaceId: nextWorkspaceId } : {}),
      }
      assertUniqueWorkspacePm(draftMerged, currentRoster)
    } else {
      const created = target as PromoteNewSuperagent
      const resolvedId = checkedSuperagentId(created.id?.trim() || newSuperagentId())
      preflightNewId = resolvedId
      const root = resolvedId === ALICE_ID
      const layer = root ? 'pm' : (created.layer ?? 'pm')
      const level = checkedSuperagentLevel(created.level ?? (root ? 0 : 1), root)
      const explicitCapabilities = created.sessionCapabilities === undefined
        ? undefined
        : checkedSessionCapabilities(created.sessionCapabilities, layer)
      preflightExplicitCapabilities = explicitCapabilities
      checkedCapabilityProjectRoot(directory, explicitCapabilities)
      if (created.parentSessionId !== undefined) {
        checkedParentSessionId(created.parentSessionId, resolvedId, currentRoster, {
          id: resolvedId, role: 'specialist', ...(root ? { isRoot: true, level: 0 } : {}),
        })
      }
      if (!root && resolvedWorkspaceId !== undefined) {
        try { checkedWorkspaceId(resolvedWorkspaceId) }
        catch (error) { throw toPromoteError(error, 'Invalid workspaceId') }
      }
      const draftCheck: Superagent = {
        id: resolvedId,
        name: created.name,
        role: 'specialist',
        resident: true,
        layer,
        level,
        createdAt: '',
        ...(directory ? { directory } : {}),
        ...(explicitCapabilities ? { sessionCapabilities: explicitCapabilities } : {}),
      }
      assertUniqueWorkspacePm(draftCheck, currentRoster)
    }

    let shouldRotateWorkbench = false
    if (host.hasWorkbenchSourceState && host.rotateWorkbenchSession) {
      try {
        shouldRotateWorkbench = await host.hasWorkbenchSourceState(sourceSessionId)
      } catch (error) {
        host.context.logger?.warn?.(
          'dsh-superagent could not probe 1ACP state for promoted source session %s: %s',
          sourceSessionId, String(error),
        )
      }
    }
    if (shouldRotateWorkbench && host.hasSuperAgentToken === false) {
      throw new PromoteError(
        403,
        'Promoting a Session with active 1ACP state requires ONEAGENTS_SUPERAGENT_TOKEN',
        'superagent_capability_auth_required',
      )
    }

    let activeWorkSummary: string | undefined
    if (shouldRotateWorkbench && host.readActiveWorkSummary) {
      try {
        const summary = await host.readActiveWorkSummary(sourceSessionId)
        if (typeof summary === 'string' && summary.trim()) activeWorkSummary = summary.trim()
      } catch (error) {
        host.context.logger?.warn?.(
          'dsh-superagent could not read active 1ACP work summary for %s during promotion: %s',
          sourceSessionId, String(error),
        )
      }
    }

    const promotedAt = (host.now ?? (() => new Date().toISOString()))()
    const writeMemory = host.writeInheritedMemory ?? writeInheritedMemoryFile

    // Case 2: Merge into an EXISTING superagent while preserving its current Session untouched.
    if (existing) {
      const existingSessionId = sessionIdOfSuperagent(existing)
      const capabilities = superagentSessionCapabilities({
        ...existing,
        ...(!isAlice && directory ? { directory } : {}),
      }, host.machine.stateDir)

      // Stage 4 (Merge): strictly bind BEFORE optional best-effort `session_rotate` or post-commit steps.
      // Never release or archive `existingSessionId` on any failure here.
      if (host.bindSession) {
        const allowMissingToken = !shouldRotateWorkbench
        try {
          if (allowMissingToken && host.hasSuperAgentToken === false) {
            await host.bindSession(existingSessionId, capabilities, { allowMissingToken: true })
          } else {
            await host.bindSession(existingSessionId, capabilities)
          }
        } catch (error) {
          if (error instanceof WorkbenchHttpError
            && error.status === 409
            && error.code === 'session_capabilities_frozen'
            && existing.sessionCapabilities === undefined) {
            host.context.logger?.warn?.(
              'dsh-superagent skipped re-declaring capabilities for legacy unbackfilled superagent %s (%s) during merge: %s',
              existing.id, existingSessionId, error.message,
            )
          } else {
            throw toPromoteError(error, 'Failed to bind existing superagent Session in 1ACP Workbench')
          }
        }
      }

      let workbenchResult: WorkbenchSessionRotateResult | undefined
      if (shouldRotateWorkbench && host.rotateWorkbenchSession) {
        try {
          workbenchResult = await host.rotateWorkbenchSession({
            fromOriginSessionId: sourceSessionId,
            toOriginSessionId: existingSessionId,
            clientRequestId: `promote:${existing.id}:${sourceSessionId}:${existingSessionId}`,
            reason: `promote:${existing.id}`,
          })
        } catch (error) {
          if (error instanceof WorkbenchHttpError
            && (error.status === 404 || (error.status === 409 && error.code === 'TARGET_NOT_EMPTY'))) {
            host.context.logger?.warn?.(
              'dsh-superagent skipped 1ACP session_rotate during merge (%s -> %s): %s',
              sourceSessionId, existingSessionId, error.message,
            )
            workbenchResult = undefined
          } else {
            throw toPromoteError(error, 'Failed to rotate 1ACP state into existing superagent Session')
          }
        }
      }

      // Stage 5 (Merge): Commit + fault-tolerant post-commit.
      let updated: Superagent
      if (workbenchResult !== undefined) {
        try {
          host.recordForward(sourceSessionId, existingSessionId, existing.id, promotedAt)
          updated = commitPromotion(host, request, existing, existingSessionId, directory, resolvedWorkspaceId, hostTarget)
        } catch (error) {
          host.context.logger?.warn?.(
            'dsh-superagent failed to commit merge update/forward after 1ACP session_rotate (%s -> %s): %s',
            sourceSessionId, existingSessionId, String(error),
          )
          throw toPromoteError(error, 'Failed to commit merged superagent after 1ACP session_rotate')
        }
      } else {
        updated = commitPromotion(host, request, existing, existingSessionId, directory, resolvedWorkspaceId, hostTarget)
        host.recordForward(sourceSessionId, existingSessionId, updated.id, promotedAt)
      }

      const roleDir = sessionWorkingDirectory(updated, host.machine.stateDir, existsSync)
      const metaBase: HandoffMetadata = {
        promotedAt,
        targetSuperagentId: updated.id,
        targetSessionId: existingSessionId,
        merged: true,
        ...(updated.agentPreset ? { targetAgentPreset: updated.agentPreset } : {}),
        ...(activeWorkSummary ? { activeWorkSummary } : {}),
      }
      const { memoryFilePath, archived } = await finalizeShellPostCommit(host, {
        superagent: updated,
        targetSessionId: existingSessionId,
        sourceSessionId,
        injectionRequestId: `promote-handoff:${sourceSessionId}:${existingSessionId}`,
        archiveLabel: 'promoted source',
        logLabel: 'merged',
        writeMemory: () => writeMemory(roleDir, handoff, metaBase),
        formatInjection: path => formatHandoffInjection(handoff, {
          ...metaBase,
          ...(path ? { memoryFilePath: path } : {}),
        }),
      })

      return {
        id: updated.id,
        sessionId: existingSessionId,
        sourceSessionId,
        mode,
        merged: true,
        archived,
        ...(updated.agentPreset ? { agentPreset: updated.agentPreset } : {}),
        ...(memoryFilePath ? { memoryFilePath } : {}),
        ...(workbenchResult !== undefined ? { workbenchRotated: true, workbenchResult } : {}),
        ...(updated.directory ? { directory: updated.directory } : {}),
        ...(updated.workspaceId ? { workspaceId: updated.workspaceId } : {}),
        ...(updated.host ? { host: updated.host } : {}),
      }
    }

    // Case 1: New superagent with logical id (`sa-<uuid>` when omitted) and clean shell minted in `roleDir`.
    const created = target as PromoteNewSuperagent
    const resolvedId = preflightNewId ?? created.id?.trim() ?? newSuperagentId()
    const resolvedCreated: PromoteNewSuperagent = {
      ...created,
      id: resolvedId,
      ...(created.agentPreset !== undefined ? { agentPreset: targetPreset! } : {}),
      ...(preflightExplicitCapabilities !== undefined ? { sessionCapabilities: preflightExplicitCapabilities } : {}),
    }
    const draftSuperagent: Superagent = {
      id: resolvedId,
      name: created.name,
      role: 'specialist',
      resident: true,
      createdAt: '',
      ...(created.layer !== undefined ? { layer: created.layer } : {}),
      ...(directory ? { directory } : {}),
      ...(preflightExplicitCapabilities !== undefined ? { sessionCapabilities: preflightExplicitCapabilities } : {}),
    }
    const roleDir = sessionWorkingDirectory(draftSuperagent, host.machine.stateDir, existsSync)
    const capabilities = superagentSessionCapabilities(draftSuperagent, host.machine.stateDir)

    // Stage 3: Mint clean shell in `roleDir` and verify no forward cycle.
    let newSessionId: string | undefined
    try {
      newSessionId = await mintRoleShellSession(host, {
        roleDir,
        title: created.name,
        targetPreset: targetPreset!,
        ...(model ? { model } : {}),
        forbiddenSessionId: sourceSessionId,
        unsupportedMessage: 'This deployment cannot mint a native superagent Session for promotion',
        cycleCode: 'PROMOTE_CYCLE',
        cycleMessage: `Promotion produced self-loop (${sourceSessionId})`,
      })
      assertNoForwardCycle(
        host.store.get?.(KV.sessions.forwards),
        sourceSessionId,
        newSessionId,
        msg => new PromoteError(409, msg, 'PROMOTE_CYCLE'),
      )
    } catch (error) {
      await cleanupOrphanSession(host, newSessionId, sourceSessionId, 'orphan promoted')
      throw toPromoteError(error, 'Failed to create native Session for promotion')
    }

    // Stage 4: Strictly `await bindSession` BEFORE optional 1ACP `session_rotate` (orphan cleanup on any failure).
    let workbenchResult: WorkbenchSessionRotateResult | undefined
    try {
      if (host.bindSession) {
        const allowMissingToken = !isExternalAcpPreset(targetPreset!) && !shouldRotateWorkbench
        if (allowMissingToken && host.hasSuperAgentToken === false) {
          await host.bindSession(newSessionId, capabilities, { allowMissingToken: true })
        } else {
          await host.bindSession(newSessionId, capabilities)
        }
      }
      if (shouldRotateWorkbench && host.rotateWorkbenchSession) {
        try {
          workbenchResult = await host.rotateWorkbenchSession({
            fromOriginSessionId: sourceSessionId,
            toOriginSessionId: newSessionId,
            clientRequestId: `promote:${resolvedId}:${sourceSessionId}:${newSessionId}`,
            reason: `promote:${resolvedId}`,
          })
        } catch (error) {
          if (error instanceof WorkbenchHttpError && error.status === 404) {
            workbenchResult = undefined
          } else {
            throw error
          }
        }
      }
    } catch (error) {
      await cleanupOrphanSession(host, newSessionId, sourceSessionId, 'orphan promoted')
      throw toPromoteError(error, 'Failed to bind or rotate promoted Session in 1ACP Workbench')
    }

    // Stage 5: Commit + fault-tolerant post-commit.
    // Once `session_rotate` succeeded (workbenchResult !== undefined), NEVER call `cleanupOrphanSession(newSessionId)`!
    let updated: Superagent
    if (workbenchResult !== undefined) {
      try {
        host.recordForward(sourceSessionId, newSessionId, resolvedId, promotedAt)
        updated = commitPromotion(host, request, resolvedCreated, newSessionId, directory, resolvedWorkspaceId, hostTarget)
      } catch (error) {
        host.context.logger?.warn?.(
          'dsh-superagent failed to commit roster entry/forward after 1ACP session_rotate (%s -> %s); keeping new shell %s intact: %s',
          sourceSessionId, newSessionId, newSessionId, String(error),
        )
        throw toPromoteError(error, 'Failed to commit promoted superagent after 1ACP session_rotate')
      }
    } else {
      try {
        updated = commitPromotion(host, request, resolvedCreated, newSessionId, directory, resolvedWorkspaceId, hostTarget)
      } catch (error) {
        await cleanupOrphanSession(host, newSessionId, sourceSessionId, 'orphan promoted')
        throw error
      }
      host.recordForward(sourceSessionId, newSessionId, updated.id, promotedAt)
    }

    const finalRoleDir = sessionWorkingDirectory(updated, host.machine.stateDir, existsSync)
    const metaBase: HandoffMetadata = {
      promotedAt,
      targetSuperagentId: updated.id,
      targetSessionId: newSessionId,
      merged: false,
      ...(updated.agentPreset ? { targetAgentPreset: updated.agentPreset } : {}),
      ...(activeWorkSummary ? { activeWorkSummary } : {}),
    }
    const { memoryFilePath, archived } = await finalizeShellPostCommit(host, {
      superagent: updated,
      targetSessionId: newSessionId,
      sourceSessionId,
      injectionRequestId: `promote-handoff:${sourceSessionId}:${newSessionId}`,
      archiveLabel: 'promoted source',
      logLabel: 'promoted',
      writeMemory: () => writeMemory(finalRoleDir, handoff, metaBase),
      formatInjection: path => formatHandoffInjection(handoff, {
        ...metaBase,
        ...(path ? { memoryFilePath: path } : {}),
      }),
    })

    return {
      id: updated.id,
      sessionId: newSessionId,
      sourceSessionId,
      mode,
      archived,
      ...(updated.agentPreset ? { agentPreset: updated.agentPreset } : {}),
      ...(memoryFilePath ? { memoryFilePath } : {}),
      ...(workbenchResult !== undefined ? { workbenchRotated: true, workbenchResult } : {}),
      ...(updated.directory ? { directory: updated.directory } : {}),
      ...(updated.workspaceId ? { workspaceId: updated.workspaceId } : {}),
      ...(updated.host ? { host: updated.host } : {}),
    }
  }, () => new PromoteError(409, 'Promotion already in progress for this session or target superagent', 'PROMOTE_IN_PROGRESS'))
}
