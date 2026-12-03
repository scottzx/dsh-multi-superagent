/**
 * Promoting an ordinary DSH Session into a business superagent: either forking it (a new Session that keeps the conversation
 * it was cut from) or binding the superagent to that very Session, then decorating it as a standard superagent.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { isAbsolute, relative, resolve } from 'node:path'
import { checkedSessionId, sessionIdOfSuperagent, type EngineForTeamPanel, type Superagent } from '../core/index.ts'
import type { Store } from './store.ts'

/** How a promoted Session becomes the superagent's: a new fork of it, or the Session itself. */
export type PromoteMode = 'fork' | 'bind'
/** A failure the promote route answers with its own status and a readable message. */
export class PromoteError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 500 | 501, message: string) { super(message) }
}
/** The new-superagent fields a promotion may carry besides its id and name. */
export interface PromoteNewSuperagent {
  id: string
  name: string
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
/** Host dependencies of a promotion. */
export interface PromoteHost {
  readonly context: Context
  readonly store: Pick<Store, 'team'>
  readonly engine: Pick<EngineForTeamPanel, 'addSuperagent' | 'updateSuperagent'>
  readonly machine: { readonly stateDir: string }
  /** The main Session: it cannot itself be promoted, since Bob is not a business superagent. */
  readonly masterId: string
  ensureSuperagentSession(superagent: Superagent): Promise<void>
}

/** The Session namespaces a source Session may not come from: a companion's, and a historical worker's. */
const UNPROMOTABLE = ['superagent-companion-', 'worker-'] as const

/**
 * Proves a source Session may be promoted: it is named, it is not the main Session, and it is not a companion's or a
 * historical worker's. Whether it is already another superagent's Session is the target's own check.
 */
export function checkSourceSession(sourceSessionId: string, masterId: string): string {
  const value = sourceSessionId.trim()
  if (!value) throw new PromoteError(400, 'sourceSessionId must not be empty')
  if (value === masterId || value.startsWith('orchestrator-')) {
    throw new PromoteError(400, `The orchestrator Session (${value}) cannot be promoted: it is the main Session, not a business superagent`)
  }
  if (UNPROMOTABLE.some(prefix => value.startsWith(prefix))) {
    throw new PromoteError(400, `Session ${value} cannot be promoted: ${value.startsWith('worker-') ? 'worker Sessions are historical' : 'companion Sessions are read-only'}`)
  }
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
  if (inside === '' || (!inside.startsWith('..') && !isAbsolute(inside))) return undefined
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
    if (!existing) throw new PromoteError(404, `Unknown superagent ${targetId}`)
    if (existing.role === 'human') throw new PromoteError(400, `The person in the team chat (${targetId}) runs no Session and cannot be promoted into`)
    // Prove the Session name is legal for this superagent, ignoring its own current one, before anything is created.
    if (sessionId) checkedSessionId(sessionId, { role: existing.role, selfId: existing.id, superagents })
    return existing
  }
  const created = request.newSuperagent!
  const id = created.id.trim(), name = created.name.trim()
  if (!id) throw new PromoteError(400, 'A new superagent needs an id')
  if (!name) throw new PromoteError(400, 'A new superagent needs a name')
  if (host.store.team.superagents.get(id)) throw new PromoteError(409, `A superagent with the id ${id} already exists`)
  // `addSuperagent` refuses a companion-reserved id; refuse it here so the refusal happens before the fork.
  if (id.startsWith('companion-')) throw new PromoteError(400, `A superagent id cannot start with companion-: ${id}`)
  if (sessionId) checkedSessionId(sessionId, { role: 'specialist', superagents })
  return { ...created, id, name }
}

/** Records the promotion in the roster: the existing superagent takes the Session, or the new one is registered with it. */
export function commitPromotion(host: Pick<PromoteHost, 'engine'>, request: PromoteRequest,
  target: Superagent | PromoteNewSuperagent, sessionId: string, directory: string | undefined): Superagent {
  if ('createdAt' in target) {
    return host.engine.updateSuperagent(target.id, { sessionId, ...(directory ? { directory } : {}) })
  }
  const created = target as PromoteNewSuperagent
  return host.engine.addSuperagent({ id: created.id, name: created.name, role: 'specialist', createdAt: '', sessionId,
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
/** Maps a fork failure onto a status the panel can show, keeping DSH's own wording. */
function forkFailure(error: unknown, sourceSessionId: string): never {
  const code = remoteCode(error), message = error instanceof Error ? error.message : String(error)
  if (code === 'session/not-found') throw new PromoteError(404, `Session ${sourceSessionId} was not found: ${message}`)
  if (code === 'session/fork-unavailable' || code === 'session/migration-required' || code === 'gateway/bad-request') {
    throw new PromoteError(409, `Session ${sourceSessionId} cannot be forked here: ${message}`)
  }
  throw new PromoteError(500, message)
}

/**
 * Promote `request.sourceSessionId` into a business superagent.
 *
 * `fork` validates the target first, forks the source Session through DSH, reads the project directory the fork inherited,
 * records the new Session on the superagent, and decorates it. `bind` proves the Session exists and is not another
 * superagent's, then does the same with the source Session itself. Both return the superagent, its Session and the mode.
 */
export async function promoteSuperagent(host: PromoteHost, request: PromoteRequest): Promise<PromoteResult> {
  const mode: PromoteMode = request.mode ?? 'fork'
  const sourceSessionId = checkSourceSession(request.sourceSessionId, host.masterId)
  const controller = host.context.sessionController
  // A `bind` keeps the Session as it is, so it must exist; a `fork` needs the fork command itself.
  if (mode === 'fork' && typeof (controller as { fork?: unknown }).fork !== 'function') {
    throw new PromoteError(501, 'This DeepSeek Harness build cannot fork a Session (sessionController.fork is missing); bind the superagent to the Session instead')
  }
  // 1. Every check that can fail without side effects, before anything is created.
  if (mode === 'bind') {
    const owner = host.store.team.superagents.list()
      .find(superagent => superagent.role !== 'human' && sessionIdOfSuperagent(superagent) === sourceSessionId)
    if (owner) throw new PromoteError(409, `Session ${sourceSessionId} already belongs to superagent ${owner.id}`)
    const resolved = await controller.resolveAgent(sourceSessionId as SessionId)
    if ('error' in resolved) throw new PromoteError(404, `Session ${sourceSessionId} was not found`)
  }
  const target = resolveTarget(host, request, mode === 'bind' ? sourceSessionId : undefined)
  const existing = 'createdAt' in target ? target : undefined
  const inherited = liveDirectory(host, sourceSessionId)

  // 2. Fork now that the target is known to be legal: a refused target never leaves an orphan Session behind.
  let childId = sourceSessionId
  if (mode === 'fork') {
    let forked: { sessionId: string }
    try {
      forked = await controller.fork({ sessionId: sourceSessionId as SessionId, ...(request.atSeq !== undefined ? { atSeq: request.atSeq } : {}) })
    } catch (error) { forkFailure(error, sourceSessionId) }
    childId = String(forked.sessionId)
  }

  // 3. The project directory the fork inherited from the Session it was cut from, when it is a real project.
  const directory = effectiveDirectory(request.directory, existing, mode === 'fork' ? liveDirectory(host, childId) ?? inherited : inherited)
  // 4. Record the promotion, then 5. decorate the Session as a standard superagent: role directory, tools, guard, rename, bind.
  const updated = commitPromotion(host, request, target, childId, directory)
  await host.ensureSuperagentSession(updated)
  return { id: updated.id, sessionId: childId, sourceSessionId, mode, ...(updated.directory ? { directory: updated.directory } : {}) }
}
