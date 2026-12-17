/**
 * Promoting an ordinary DSH Session into a business superagent via deterministic memory inheritance:
 *
 * - **New superagent**: extracts a deterministic memory handoff (`1session trajectory --view handoff`, with deterministic
 *   fallback), mints a brand-new native DSH Session under `dsh-superagent-superagent`, registers the superagent, writes
 *   `<roleDir>/tdai-memory/inherited-<safeSourceId>.md`, silently injects the handoff via `agent.inject` (zero LLM turn),
 *   records a durable always-on forwarding rule `sourceSessionId -> newSessionId`, and auto-archives `sourceSessionId`.
 * - **Merge into existing superagent**: preserves the existing superagent's current `sessionId` untouched, writes the
 *   inherited memory file and injects the handoff into the existing Session, records `sourceSessionId -> existingSessionId`,
 *   and auto-archives `sourceSessionId`.
 *
 * In-place `bind` and DSH `sessionController.fork` are no longer used for promotion.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import {
  checkedSessionId, checkedSuperagentHost, isRootSuperagent, sessionIdOfSuperagent, sessionWorkingDirectory,
  superagentActive, superagentResident, superagentSessionCapabilities, UserError, WorkspaceBindingError,
  type EngineForTeamPanel, type ResidentRoleKind, type ResidentToolPolicy, type ResidentTriggerRule,
  type SessionCapabilities, type Superagent, type SuperagentLayer,
} from '../core/index.ts'
import { KV, type SessionForwardRule } from '../kv.ts'
import {
  extractSessionHandoff, formatHandoffInjection, writeInheritedMemoryFile,
  type HandoffMetadata, type SessionHandoff,
} from './session-handoff.ts'
import type { Store } from './store.ts'
import { resolveLocalWorkspaceBinding, type WorkspaceBinding, type WorkspaceRegistryLike } from './workspaces.ts'

/** Canonical promotion mode: deterministic memory inheritance into a superagent Session. */
export type PromoteMode = 'inherit'
/** Accepted request mode values (`'bind'` is explicitly rejected with HTTP 400). */
export type PromoteRequestMode = 'inherit' | 'fork' | 'bind'

/** Explicit error message returned whenever a caller attempts legacy in-place `bind`. */
export const BIND_UNSUPPORTED_MESSAGE =
  'In-place bind is no longer supported; promotion creates or merges into a superagent Session with memory inheritance.'

/** A failure the promote route answers with its own status and a readable message. */
export class PromoteError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 500 | 501, message: string) { super(message) }
}

/** The new-superagent fields a promotion may carry. When `id` is omitted, the minted native `sessionId` becomes the id. */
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
}

/** What a promotion request asks for, already parsed: a source Session, optional mode, and one of the two targets. */
export interface PromoteRequest {
  sourceSessionId: string
  mode?: PromoteRequestMode
  /** Merge memory from `sourceSessionId` into this existing superagent (preserving its current Session). */
  targetSuperagentId?: string
  /** Or create a new superagent with a freshly minted native `dsh-superagent-superagent` Session. */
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
  directory?: string
  workspaceId?: string
  host?: string
}

/** How a host gives a Session up: cancel its running turn (keeping pending input unless told otherwise), then release it. */
export type ReleaseSession = (sessionId: string, options?: { keepInbox?: boolean }) => void

/** Host dependencies of a promotion. */
export interface PromoteHost {
  readonly context: Context
  readonly store: Pick<Store, 'team'> & Partial<Pick<Store, 'get' | 'set'>>
  readonly engine: Pick<EngineForTeamPanel, 'addSuperagent' | 'updateSuperagent'>
  readonly machine: { readonly stateDir: string }
  /** The main Session: it cannot itself be promoted, since Bob is not a business superagent. */
  readonly masterId: string
  /** Mint a brand-new native DSH Session (`session-<uuid>`) under `dsh-superagent-superagent`. */
  createNativeSession(cwd: string, title: string): Promise<string | undefined>
  ensureSuperagentSession(superagent: Superagent): Promise<void>
  /** Silently inject handoff context into a superagent Session via `agent.inject` (zero LLM turn). */
  injectContext(sessionId: string, requestId: string, text: string, summary: string): Promise<void>
  /** Look up an existing durable forward rule for `sourceSessionId`. */
  forwardRule?(sourceSessionId: string): SessionForwardRule | undefined
  /** Durably record `sourceSessionId -> targetSessionId` forwarding (refusing self-forwarding and cycles). */
  recordForward(sourceSessionId: string, targetSessionId: string, targetSuperagentId: string, promotedAt?: string): SessionForwardRule
  /** Extract deterministic memory handoff from `sourceSessionId` (wired to `1session` with deterministic fallback). */
  extractHandoff?(sourceSessionId: string): Promise<SessionHandoff>
  /** Optional hook overriding `<roleDir>/tdai-memory/inherited-<safeSourceId>.md` writes. */
  writeInheritedMemory?(roleDir: string, handoff: SessionHandoff, meta: HandoffMetadata): string
  /** Bind a resident Session in 1ACP's Workbench and declare its frozen Session capabilities. */
  bindSession?(sessionId: string, capabilities: SessionCapabilities): Promise<void>
  /**
   * Cancels a turn still running in a Session this plugin no longer owns, then releases whatever it registered there.
   * Called to clean up a newly minted native Session when committing the promotion fails.
   */
  releaseSession?: ReleaseSession
  /** Optional clock override for deterministic timestamps. */
  now?: () => string
  /** Resolve `{ workspaceId, directory }` against local `ctx.workspaceRegistry`. */
  resolveWorkspaceBinding?(input: { workspaceId?: string; directory?: string }): WorkspaceBinding
}

/** The Session namespaces a source Session may not come from: a companion's, and a historical worker's. */
const UNPROMOTABLE = ['superagent-companion-', 'worker-'] as const

/**
 * Proves a source Session may be promoted: it is named, it is not the main Session, and it is not a companion's or a
 * historical worker's.
 * @throws PromoteError when the id is blank; `UserError` `sourceSessionNotPromotable` for a reserved namespace.
 */
export function checkSourceSession(sourceSessionId: string, masterId: string): string {
  const value = sourceSessionId.trim()
  if (!value) throw new PromoteError(400, 'sourceSessionId must not be empty')
  if (value === masterId || value.startsWith('orchestrator-')) throw new UserError('sourceSessionNotPromotable', { sessionId: value })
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
  if (targetId && request.newSuperagent) throw new PromoteError(400, 'Name either targetSuperagentId, or id and name for a new superagent, not both')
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
 * - For a new superagent: registers it with the freshly minted `sessionId`, `resident: true`, and `promotedFromSessionId`.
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
  const resolvedId = created.id?.trim() || sessionId
  const sourceSessionId = request.sourceSessionId.trim()
  return host.engine.addSuperagent({
    id: resolvedId,
    name: created.name,
    role: 'specialist',
    resident: true,
    createdAt: '',
    sessionId,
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
 * release the prompt section, tools and guard this plugin registered on it. A Session that is not live has nothing to release.
 */
export function releasePromotedSession(host: Pick<PromoteHost, 'context' | 'releaseSession'>, sessionId: string,
  keepInbox = true): void {
  if (!host.context.agents.get(sessionId as SessionId)) return
  if (host.releaseSession) {
    try { host.releaseSession(sessionId, { keepInbox }) } catch { /* giving up a Session that is already gone is a no-op */ }
    return
  }
  try { host.context.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox }) } catch {
    /* a Session already going away needs no cancel */
  }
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

/** Verify that `sourceSessionId` exists (live or persisted) without waking a cold Session. */
async function assertSourceSessionExists(host: PromoteHost, sourceSessionId: string): Promise<void> {
  const id = sourceSessionId as SessionId
  if (host.context.agents?.get(id)) return
  const persistence = host.context.sessionPersistence as unknown as {
    stat?: (sessionId: SessionId) => Promise<unknown>
    open?: (sessionId: SessionId, mode: 'read') => Promise<{ [Symbol.asyncDispose]?: () => PromiseLike<void>; close?: () => PromiseLike<void> }>
  } | undefined
  if (typeof persistence?.stat === 'function') {
    const info = await persistence.stat(id)
    if (!info) throw new PromoteError(404, `Session ${sourceSessionId} was not found`)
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
    resolveAgent?: (sessionId: SessionId) => Promise<{ agent: unknown } | { error: unknown }>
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
  }
}

/** Check before mutating that recording `sourceSessionId -> targetSessionId` will not self-forward or cycle. */
function assertNoForwardCycle(host: PromoteHost, sourceSessionId: string, targetSessionId: string): void {
  if (sourceSessionId === targetSessionId) {
    throw new PromoteError(409, `Session ${sourceSessionId} cannot forward to itself`)
  }
  const forwards = host.store.get?.(KV.sessions.forwards)
  if (!forwards) return
  let cursor: string | undefined = targetSessionId
  const visited = new Set<string>([targetSessionId])
  while (cursor) {
    if (cursor === sourceSessionId) {
      throw new PromoteError(409, `Forwarding ${sourceSessionId} to ${targetSessionId} would create a cycle`)
    }
    const next: string | undefined = forwards[cursor]?.targetSessionId?.trim()
    if (!next || visited.has(next)) break
    visited.add(next)
    cursor = next
  }
}

/** Auto-archive the promoted source Session without rolling back the promotion on archive failure. */
async function archiveSourceSession(host: PromoteHost, sourceSessionId: string): Promise<boolean> {
  const registry = host.context.workspaceRegistry as {
    archiveSession?: (sessionId: SessionId, options?: { stopActivity?: boolean }) => Promise<void>
  } | undefined
  if (typeof registry?.archiveSession !== 'function') return false
  try {
    await registry.archiveSession(sourceSessionId as SessionId, { stopActivity: true })
    return true
  } catch (error) {
    host.context.logger?.warn?.('dsh-superagent could not archive promoted source session %s: %s', sourceSessionId, String(error))
    return false
  }
}

/**
 * Promote `request.sourceSessionId` into a business superagent via deterministic memory inheritance:
 *
 * - Case 1 (`newSuperagent`): mints a new native `dsh-superagent-superagent` Session, writes inherited memory, silently
 *   injects handoff via `agent.inject`, records durable forwarding `source -> new`, and archives `source`.
 * - Case 2 (`targetSuperagentId`): preserves the existing superagent's `sessionId`, writes inherited memory, silently
 *   injects handoff via `agent.inject`, records durable forwarding `source -> existing`, and archives `source`.
 */
export async function promoteSuperagent(host: PromoteHost, request: PromoteRequest): Promise<PromoteResult> {
  if (request.mode === 'bind') {
    throw new PromoteError(400, BIND_UNSUPPORTED_MESSAGE)
  }
  const mode: PromoteMode = 'inherit'
  const sourceSessionId = checkSourceSession(request.sourceSessionId, host.masterId)

  // 1. Validate source ownership and prior promotion before touching anything.
  const owner = host.store.team.superagents.list()
    .find(superagent => superagentResident(superagent) && sessionIdOfSuperagent(superagent) === sourceSessionId)
  if (owner) {
    throw new PromoteError(409, `Session ${sourceSessionId} already belongs to superagent ${owner.id}`)
  }
  const existingForward = host.forwardRule
    ? host.forwardRule(sourceSessionId)
    : host.store.get?.(KV.sessions.forwards)?.[sourceSessionId]
  if (existingForward) {
    throw new PromoteError(409,
      `Session ${sourceSessionId} was already promoted and forwards to ${existingForward.targetSessionId} (${existingForward.targetSuperagentId})`)
  }

  // 2. Validate target (new or existing superagent) before checking persistence or minting a Session.
  const target = resolveTarget(host, request)
  const existing = 'createdAt' in target ? target : undefined
  const isAlice = existing ? isRootSuperagent(existing) : false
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
  if (existing) {
    assertNoForwardCycle(host, sourceSessionId, sessionIdOfSuperagent(existing))
  }

  // 3. Verify the source Session exists and validate capabilities before extracting or creating anything.
  await assertSourceSessionExists(host, sourceSessionId)
  // An existing superagent whose `sessionCapabilities` are already frozen keeps its own project binding when merging
  // memory from another Session; only an explicit `request.directory` is validated against the frozen `homeCwd`.
  const canInheritDirectory = !isAlice && !existing?.sessionCapabilities
  const inheritedLive = canInheritDirectory ? liveDirectory(host, sourceSessionId) : undefined
  const intendedDirectory = isAlice ? undefined : effectiveDirectory(explicitBinding.directory, existing, inheritedLive)
  assertPromotionCapabilities(target, existing, intendedDirectory)

  // 4. Extract deterministic memory handoff (`1session trajectory --view handoff`, with deterministic fallback).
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

  const promotedAt = (host.now ?? (() => new Date().toISOString()))()
  const writeMemory = host.writeInheritedMemory ?? writeInheritedMemoryFile

  // Case 2: Merge into an EXISTING superagent while preserving its current Session untouched.
  if (existing) {
    const existingSessionId = sessionIdOfSuperagent(existing)
    const updated = commitPromotion(host, request, existing, existingSessionId, directory, resolvedWorkspaceId, hostTarget)
    await host.ensureSuperagentSession(updated)
    const roleDir = sessionWorkingDirectory(updated, host.machine.stateDir, existsSync)
    const memoryFilePath = writeMemory(roleDir, handoff, {
      promotedAt,
      targetSuperagentId: updated.id,
      targetSessionId: existingSessionId,
      merged: true,
    })
    const injection = formatHandoffInjection(handoff, {
      promotedAt,
      targetSuperagentId: updated.id,
      targetSessionId: existingSessionId,
      memoryFilePath,
      merged: true,
    })
    await host.injectContext(existingSessionId, `promote-handoff:${sourceSessionId}:${existingSessionId}`, injection.text, injection.summary)
    host.recordForward(sourceSessionId, existingSessionId, updated.id, promotedAt)
    const archived = await archiveSourceSession(host, sourceSessionId)
    if (host.bindSession) {
      void host.bindSession(existingSessionId, superagentSessionCapabilities(updated, host.machine.stateDir)).catch(() => {})
    }
    return {
      id: updated.id,
      sessionId: existingSessionId,
      sourceSessionId,
      mode,
      merged: true,
      archived,
      ...(updated.directory ? { directory: updated.directory } : {}),
      ...(updated.workspaceId ? { workspaceId: updated.workspaceId } : {}),
      ...(updated.host ? { host: updated.host } : {}),
    }
  }

  // Case 1: Mint a brand-new native `dsh-superagent-superagent` Session for the NEW superagent.
  const created = target as PromoteNewSuperagent
  const targetCwd = directory ?? host.machine.stateDir
  const newSessionId = await host.createNativeSession(targetCwd, created.name)
  if (!newSessionId) {
    throw new PromoteError(501, 'This deployment cannot mint a native superagent Session for promotion')
  }
  let updated: Superagent
  try {
    updated = commitPromotion(host, request, created, newSessionId, directory, resolvedWorkspaceId, hostTarget)
  } catch (error) {
    releasePromotedSession(host, newSessionId, false)
    throw error
  }
  await host.ensureSuperagentSession(updated)
  const roleDir = sessionWorkingDirectory(updated, host.machine.stateDir, existsSync)
  const memoryFilePath = writeMemory(roleDir, handoff, {
    promotedAt,
    targetSuperagentId: updated.id,
    targetSessionId: newSessionId,
    merged: false,
  })
  const injection = formatHandoffInjection(handoff, {
    promotedAt,
    targetSuperagentId: updated.id,
    targetSessionId: newSessionId,
    memoryFilePath,
    merged: false,
  })
  await host.injectContext(newSessionId, `promote-handoff:${sourceSessionId}:${newSessionId}`, injection.text, injection.summary)
  host.recordForward(sourceSessionId, newSessionId, updated.id, promotedAt)
  const archived = await archiveSourceSession(host, sourceSessionId)
  if (host.bindSession) {
    void host.bindSession(newSessionId, superagentSessionCapabilities(updated, host.machine.stateDir)).catch(() => {})
  }
  return {
    id: updated.id,
    sessionId: newSessionId,
    sourceSessionId,
    mode,
    archived,
    ...(updated.directory ? { directory: updated.directory } : {}),
    ...(updated.workspaceId ? { workspaceId: updated.workspaceId } : {}),
    ...(updated.host ? { host: updated.host } : {}),
  }
}
