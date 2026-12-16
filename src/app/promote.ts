/**
 * Promoting an ordinary DSH Session into a business superagent: either forking it (a new Session that keeps the conversation
 * it was cut from) or binding the superagent to that very Session, then decorating it as a standard superagent.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { checkedSessionId, isRootSuperagent, sessionIdOfSuperagent, superagentActive, superagentResident,
  superagentSessionCapabilities, UserError, type EngineForTeamPanel, type ResidentRoleKind, type ResidentToolPolicy,
  type ResidentTriggerRule, type SessionCapabilities, type Superagent, type SuperagentLayer } from '../core/index.ts'
import type { Store } from './store.ts'

/** How a promoted Session becomes the superagent's: a new fork of it, or the Session itself. */
export type PromoteMode = 'fork' | 'bind'
/** A failure the promote route answers with its own status and a readable message. */
export class PromoteError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 500 | 501, message: string) { super(message) }
}
/** The new-superagent fields a promotion may carry. When `id` is omitted, the bound or forked native `sessionId` becomes the id. */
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
/** What a promotion request asks for, already parsed: a mode, a source Session, and one of the two targets. */
export interface PromoteRequest {
  sourceSessionId: string
  mode?: PromoteMode
  /** Bind the promoted Session to this existing superagent. */
  targetSuperagentId?: string
  /** Or register a new superagent for it. */
  newSuperagent?: PromoteNewSuperagent
  /** Inclusive source event seq to cut the fork at; omitted takes the latest completed turn. */
  atSeq?: number
  /** The project directory to record, ahead of the superagent's own and of the inherited one. */
  directory?: string
}
/** The response the route returns: which superagent now owns which Session, and how. */
export interface PromoteResult {
  id: string
  sessionId: string
  sourceSessionId: string
  mode: PromoteMode
  directory?: string
}
/** How a host gives a Session up: cancel its running turn (keeping pending input unless told otherwise), then release it. */
export type ReleaseSession = (sessionId: string, options?: { keepInbox?: boolean }) => void
/** Host dependencies of a promotion. */
export interface PromoteHost {
  readonly context: Context
  readonly store: Pick<Store, 'team'>
  readonly engine: Pick<EngineForTeamPanel, 'addSuperagent' | 'updateSuperagent'>
  readonly machine: { readonly stateDir: string }
  /** The main Session: it cannot itself be promoted, since Bob is not a business superagent. */
  readonly masterId: string
  ensureSuperagentSession(superagent: Superagent): Promise<void>
  /** Bind a resident Session in 1ACP's Workbench and declare its frozen Session capabilities. */
  bindSession?(sessionId: string, capabilities: SessionCapabilities): Promise<void>
  /**
   * Cancels a turn still running in a Session this plugin no longer owns, then releases whatever it registered there: the
   * prompt section, the tools and the `superagentOnly` guard. Called when a promotion moves a superagent to a different
   * Session, so the old one stops acting as that superagent.
   */
  releaseSession?: ReleaseSession
}

/** The Session namespaces a source Session may not come from: a companion's, and a historical worker's. */
const UNPROMOTABLE = ['superagent-companion-', 'worker-'] as const

/**
 * Proves a source Session may be promoted: it is named, it is not the main Session, and it is not a companion's or a
 * historical worker's. Whether it is already another superagent's Session is the target's own check.
 * @throws PromoteError when the id is blank; `UserError` `sourceSessionNotPromotable` for a reserved namespace, so the panel
 * words the refusal in its own language.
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
  // `''` is the state directory itself; a `..` prefix is outside it. A child literally named `..foo` stays inside, and the
  // separator is read from the platform so Windows paths are judged the same way.
  const outside = inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)
  if (inside === '' || !outside) return undefined
  return target
}
/** The directory a promoted superagent records: the explicit one, then the one it already had, then the Session's own. */
export function effectiveDirectory(directory: string | undefined, existing: Superagent | undefined,
  inherited: string | undefined): string | undefined {
  return directory?.trim() || existing?.directory?.trim() || inherited
}
/** The project directory a live Session inherited from the Session it was cut from, when this deployment does not own it. */
export function liveDirectory(host: PromoteHost, sessionId: string): string | undefined {
  const agent = host.context.agents.get(sessionId as SessionId)
  if (!agent) return undefined
  try { return inheritedProjectDirectory(host.context.workingDirectory.get(agent.session), host.machine.stateDir) }
  catch { return undefined }
}

/**
 * The superagent a promotion targets, without writing anything: the existing one it names, or a new identity whose id is
 * free. Every check that can fail without side effects runs here, before any Session is forked, so a refused request never
 * leaves an orphan fork behind. `sessionId` is the Session the target would address when it is already known (a `bind`);
 * a `fork` names a Session DSH has not minted yet, and a fresh id cannot collide.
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
    // A disabled superagent runs no Session at all, so a fork into it would never be decorated: refuse before anything is
    // created, rather than leaving an orphan fork behind.
    if (!superagentActive(existing)) {
      throw new PromoteError(409, `Superagent ${targetId} is disabled; enable it before promoting a Session into it`)
    }
    // Prove the Session name is legal for this superagent, ignoring its own current one, before anything is created.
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
    // `addSuperagent` refuses a companion-reserved id; refuse it here so the refusal happens before the fork.
    if (id.startsWith('companion-')) throw new PromoteError(400, `A superagent id cannot start with companion-: ${id}`)
  }
  if (sessionId) checkedSessionId(sessionId, { role: 'specialist', superagents })
  return { ...created, ...id ? { id } : {}, name }
}

/** Records the promotion in the roster: the existing superagent takes the Session, or the new one is registered with it. */
export function commitPromotion(host: Pick<PromoteHost, 'engine'>, _request: PromoteRequest,
  target: Superagent | PromoteNewSuperagent, sessionId: string, directory: string | undefined): Superagent {
  if ('createdAt' in target) {
    return host.engine.updateSuperagent(target.id, { sessionId, resident: true, ...(directory ? { directory } : {}) })
  }
  const created = target as PromoteNewSuperagent
  const resolvedId = created.id?.trim() || sessionId
  return host.engine.addSuperagent({ id: resolvedId, name: created.name, role: 'specialist', resident: true, createdAt: '', sessionId,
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
    ...created.capabilities?.length ? { capabilities: created.capabilities } : {},
    ...created.persona ? { persona: created.persona } : {},
    ...created.repository ? { repository: created.repository } : {},
    ...created.feishuCli ? { feishuCli: created.feishuCli } : {},
    ...created.acpRoleId ? { acpRoleId: created.acpRoleId } : {},
    ...created.companionRoleId ? { companionRoleId: created.companionRoleId } : {} })
}

/** The `session/…` code a DSH Remote failure carries, read structurally so a bundled copy of the class still matches. */
function remoteCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}
/** The `details` a DSH Remote failure carries, read the same way; `session/workspace-attach-failed` names its child there. */
function remoteDetails(error: unknown): { sessionId?: string } | undefined {
  if (!error || typeof error !== 'object') return undefined
  const details = (error as { details?: unknown }).details
  return details && typeof details === 'object' ? details as { sessionId?: string } : undefined
}
/**
 * Stops a live Session from acting as the superagent that no longer addresses it: cancel a turn still running there, and
 * release the prompt section, tools and guard this plugin registered on it. A Session that is not live has nothing to release.
 * @param keepInbox - whether pending input survives the cancel. A Session a superagent merely moved off keeps its work; a fork
 * that could not join its workspace is abandoned, so nothing should wait in it.
 */
export function releasePromotedSession(host: Pick<PromoteHost, 'context' | 'releaseSession'>, sessionId: string,
  keepInbox = true): void {
  // A Session that is not live has no turn to cancel and no registrations to release.
  if (!host.context.agents.get(sessionId as SessionId)) return
  // The host owns both halves: it knows what was registered on the Session and how to give it up.
  if (host.releaseSession) {
    try { host.releaseSession(sessionId, { keepInbox }) } catch { /* giving up a Session that is already gone is a no-op */ }
    return
  }
  try { host.context.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox }) } catch {
    /* a Session already going away needs no cancel */
  }
}
/**
 * Maps a fork failure onto a status the panel can show, keeping DSH's own wording.
 * A fork whose new Session could not join its workspace is reported as a refusal naming that Session, after it is released:
 * DSH has already created it by then, so it must not become an orphan behind a misleading 500.
 */
function forkFailure(host: Pick<PromoteHost, 'context' | 'releaseSession'>, error: unknown, sourceSessionId: string): never {
  const code = remoteCode(error), message = error instanceof Error ? error.message : String(error)
  if (code === 'session/not-found') throw new PromoteError(404, `Session ${sourceSessionId} was not found: ${message}`)
  if (code === 'session/workspace-attach-failed') {
    const childId = remoteDetails(error)?.sessionId
    // DSH created this child already: give it up entirely, inbox included, so no orphan fork survives the refusal.
    if (childId) releasePromotedSession(host, childId, false)
    throw new PromoteError(409, `The fork created Session ${childId ?? '(unknown)'} but it could not join its workspace; it was released, so try again: ${message}`)
  }
  if (code === 'gateway/bad-request') throw new PromoteError(400, `Session ${sourceSessionId} cannot be forked here: ${message}`)
  if (code === 'session/fork-unavailable' || code === 'session/migration-required') {
    throw new PromoteError(409, `Session ${sourceSessionId} cannot be forked here: ${message}`)
  }
  throw new PromoteError(500, message)
}

/** Prove a promotion's frozen capability stamp agrees with its layer and effective project before a fork is created. */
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

/**
 * Promote `request.sourceSessionId` into a business superagent.
 *
 * `fork` validates the target first, forks the source Session through DSH, reads the project directory the fork inherited,
 * records the new Session on the superagent, and decorates it. `bind` proves the Session exists and is not another
 * superagent's, then does the same with the source Session itself. Both return the superagent, its Session and the mode.
 *
 * A superagent that moves from one Session to another releases the one it no longer addresses, so it stops acting as that
 * superagent there.
 */
export async function promoteSuperagent(host: PromoteHost, request: PromoteRequest): Promise<PromoteResult> {
  const mode: PromoteMode = request.mode ?? 'fork'
  const sourceSessionId = checkSourceSession(request.sourceSessionId, host.masterId)
  const controller = host.context.sessionController
  // A `bind` keeps the Session as it is, so it must exist; a `fork` needs the fork command itself.
  if (mode === 'fork' && typeof (controller as { fork?: unknown }).fork !== 'function') {
    throw new PromoteError(501, 'This DeepSeek Harness build cannot fork a Session (sessionController.fork is missing); bind the superagent to the Session instead')
  }
  // 1. Every check that can fail without side effects, before anything is created or woken.
  // A `bind` addresses the source Session itself, so it must be free and must exist. Ownership is proved first, because it is
  // the refusal a caller can act on; resolving a Session would resume it, which a refused bind must never do.
  if (mode === 'bind') {
    // The target may already address this very Session: that is a no-op rebind, not a conflict with another superagent.
    const targetId = request.targetSuperagentId?.trim()
    const owner = host.store.team.superagents.list()
      .find(superagent => superagentResident(superagent)
        && superagent.id !== targetId && superagent.legacyId !== targetId
        && sessionIdOfSuperagent(superagent) === sourceSessionId)
    if (owner) throw new PromoteError(409, `Session ${sourceSessionId} already belongs to superagent ${owner.id}`)
  }
  const target = resolveTarget(host, request, mode === 'bind' ? sourceSessionId : undefined)
  const existing = 'createdAt' in target ? target : undefined
  const isAlice = existing ? isRootSuperagent(existing) : false
  // Alice is the level-0 business root (homeCwd: stateDir) and is never bound to a project directory.
  if (isAlice && request.directory?.trim()) {
    throw new PromoteError(400, 'Alice is the level-0 business root and cannot be bound to a project directory')
  }
  if (mode === 'bind') {
    const resolved = await controller.resolveAgent(sourceSessionId as SessionId)
    if ('error' in resolved) {
      // DSH words these itself: one Session is owned by subagent routing, another is held by a writer. Neither is "missing".
      const code = remoteCode(resolved.error)
      if (code === 'session/agent-busy' || code === 'session/writer-held') {
        const detail = resolved.error instanceof Error ? resolved.error.message : String(resolved.error)
        throw new PromoteError(409, `Session ${sourceSessionId} cannot be bound to a superagent: ${detail}`)
      }
      throw new PromoteError(404, `Session ${sourceSessionId} was not found`)
    }
  }
  const inherited = isAlice ? undefined : liveDirectory(host, sourceSessionId)
  const intendedDirectory = isAlice ? undefined : effectiveDirectory(request.directory, existing, inherited)
  // Validate frozen capabilities before creating anything. A mismatch would otherwise fail only after the fork exists.
  assertPromotionCapabilities(target, existing, intendedDirectory)

  // 2. Fork now that the target is known to be legal: a refused target never leaves an orphan Session behind.
  let childId = sourceSessionId
  if (mode === 'fork') {
    let forked: { sessionId: string }
    try {
      // `allowMigration: false` asks DSH to preflight a source that still needs migrating, so the refusal is readable
      // (`session/migration-required`) instead of a generic failure from inside the fork.
      forked = await controller.fork({ sessionId: sourceSessionId as SessionId,
        ...(request.atSeq !== undefined ? { atSeq: request.atSeq } : {}), allowMigration: false })
    } catch (error) { forkFailure(host, error, sourceSessionId) }
    childId = String(forked.sessionId)
  }

  // 3. The project directory the fork inherited from the Session it was cut from, when it is a real project.
  let directory = intendedDirectory
  if (mode === 'fork' && !isAlice) {
    directory = effectiveDirectory(request.directory, existing, liveDirectory(host, childId) ?? inherited)
    try { assertPromotionCapabilities(target, existing, directory) } catch (error) {
      // The fork exists now, so a capability mismatch discovered from its actual workspace must not leave it orphaned.
      releasePromotedSession(host, childId, false)
      throw error
    }
  }
  // 4. Record the promotion, then 5. decorate the Session as a standard superagent: role directory, tools, guard, rename, bind.
  // A rebind moves the superagent off the Session it addressed before; that Session stops acting as this superagent.
  const previousSessionId = existing ? sessionIdOfSuperagent(existing) : undefined
  let updated: Superagent
  try { updated = commitPromotion(host, request, target, childId, directory) } catch (error) {
    // Only a fork created a new Session. A failed bind commit must never cancel the person's original Session.
    if (mode === 'fork') releasePromotedSession(host, childId, false)
    throw error
  }
  if (previousSessionId && previousSessionId !== childId) releasePromotedSession(host, previousSessionId)
  await host.ensureSuperagentSession(updated)
  // Bind after the promotion is already durable, and never wait for it: `ensure` above binds the same Session, so this is a
  // belt-and-braces call whose failure (or slow Workbench) must not hold the promotion open. The next `ensure` retries it.
  if (host.bindSession) {
    void host.bindSession(childId, superagentSessionCapabilities(updated, host.machine.stateDir)).catch(() => { /* retried by the next ensure */ })
  }
  return { id: updated.id, sessionId: childId, sourceSessionId, mode, ...(updated.directory ? { directory: updated.directory } : {}) }
}
