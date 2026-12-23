/**
 * One-hop session rotation ("shell swap") for resident superagents (including Alice L0 root and project PMs):
 *
 * 1. Validate target superagent, target `agentPreset`, optional `model`, and existing forward rules (side-effect-free).
 * 2. Freeze the old shell (`releaseSession(oldSessionId, { keepInbox: true })`).
 * 3. Extract deterministic handoff snapshot (`1session` + local fallback) and best-effort active 1ACP work summary
 *    with zero extra LLM turns.
 * 4. Mint a fresh native DSH Session under the target `agentPreset` (and optional DSH `model` for native presets).
 * 5. Bind the new Session and declare its frozen capability stamp (`session_bind` + `session_capability_declare`)
 *    STRICTLY BEFORE calling 1ACP `session_rotate` (and before any `injectContext` / `prompt`). On any Step 4/5
 *    failure, immediately release and best-effort archive the orphan new Session without touching the roster.
 * 6. Persist `<roleDir>/tdai-memory/rotated-from-<safeOldId>.md`, append the rotated shift to `sessionHistory`,
 *    update roster `{ sessionId, agentPreset, sessionHistory }`, and ensure/decorate the new Session + sync rooms.
 * 7. Silently inject the handoff + active work summary into the new Session (zero LLM turn).
 * 8. Record durable forwarding `oldSessionId -> newSessionId` and best-effort archive `oldSessionId`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  checkedAgentPreset, isExternalAcpPreset, RESERVED_SUPERAGENT_PRESETS, sessionIdOfSuperagent,
  sessionWorkingDirectory, superagentActive, superagentResident, superagentSessionCapabilities, UserError,
  type EngineForTeamPanel, type SessionCapabilities, type Superagent, type SuperagentSessionRecord,
} from '../core/index.ts'
import { KV, type SessionForwardRule } from '../kv.ts'
import type { RoleModel } from '../policy.ts'
import type { ReleaseSession } from './promote.ts'
import {
  extractSessionHandoff, insideDirectory, safeSessionFileSegment, type SessionHandoff,
} from './session-handoff.ts'
import { SUPERAGENT_PRESET, type EnsureSessionOptions } from './sessions.ts'
import type { Store } from './store.ts'
import {
  WorkbenchHttpError, WorkbenchUnavailableError, type WorkbenchSessionRotateResult,
} from './workbench-client.ts'

/** Reserved internal presets forbidden as a rotation target for business superagents. */
export const FORBIDDEN_ROTATE_PRESETS = RESERVED_SUPERAGENT_PRESETS

/** Structured failure raised by session rotation, preserving HTTP status and optional 1ACP/domain error code. */
export class RotateSessionError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 500 | 501 | 502,
    message: string,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'RotateSessionError'
  }
}

/** Request parameters for rotating a resident superagent onto a fresh Session shell. */
export interface RotateSessionRequest {
  /** Superagent `id`, `legacyId`, or current `sessionId`. */
  superagentId: string
  /** Target DSH/ACP preset (defaults to `dsh-superagent-superagent` when omitted). */
  agentPreset?: string
  /** Optional DSH model selection (valid only for native DSH presets; refused for `oneagents-acp-*`). */
  model?: RoleModel
  /** Optional human/operator reason recorded in `sessionHistory`, 1ACP `session_rotate`, and handoff notes. */
  reason?: string
  /** Optional idempotency key forwarded to 1ACP `session_rotate`. */
  clientRequestId?: string
}

/** Outcome of a completed session rotation. */
export interface RotateSessionResult {
  id: string
  previousSessionId: string
  sessionId: string
  previousAgentPreset?: string
  agentPreset: string
  rotatedAt: string
  archived: boolean
  memoryFilePath: string
  workbenchRotated: boolean
  workbenchResult?: WorkbenchSessionRotateResult
  sessionHistory: SuperagentSessionRecord[]
}

/** Input passed to `RotateSessionHost.rotateWorkbenchSession`. */
export interface RotateWorkbenchInput {
  fromOriginSessionId: string
  toOriginSessionId: string
  clientRequestId: string
  reason?: string
}

/** Metadata embedded in the durable rotation memory file and silent context injection. */
export interface RotationMetadata {
  rotatedAt: string
  superagentId: string
  superagentName: string
  fromSessionId: string
  toSessionId: string
  fromAgentPreset?: string
  toAgentPreset: string
  reason?: string
  memoryFilePath?: string
  activeWorkSummary?: string
}

/** Host dependencies required by `rotateSuperagentSession`. */
export interface RotateSessionHost {
  readonly context: Context
  readonly store: Pick<Store, 'team'> & Partial<Pick<Store, 'get' | 'set'>>
  readonly engine: Pick<EngineForTeamPanel, 'updateSuperagent'>
  readonly machine: { readonly stateDir: string }
  /** Mint a brand-new native DSH Session (`session-<uuid>`) under the target `agentPreset` and optional `model`. */
  createNativeSession(cwd: string, title: string, options?: EnsureSessionOptions): Promise<string | undefined>
  /** Bind the new Session in 1ACP Workbench and declare its frozen capability stamp (strictly before `session_rotate`). */
  bindSession?(sessionId: string, capabilities: SessionCapabilities): Promise<void>
  /** Transfer in-flight 1ACP jobs, todos, approvals, notices, and subscriptions from the old Session to the new Session. */
  rotateWorkbenchSession?(input: RotateWorkbenchInput): Promise<WorkbenchSessionRotateResult>
  /** Decorate the rotated superagent's new Session and sync all rooms it belongs to. */
  ensureSuperagentSession(superagent: Superagent): Promise<void>
  /** Silently inject handoff context into the new Session via `agent.inject` (zero LLM turn). */
  injectContext(sessionId: string, requestId: string, text: string, summary: string): Promise<void>
  /** Look up an existing durable forward rule for `sourceSessionId`. */
  forwardRule?(sourceSessionId: string): SessionForwardRule | undefined
  /** Durably record `sourceSessionId -> targetSessionId` forwarding (refusing self-forwarding and cycles). */
  recordForward(sourceSessionId: string, targetSessionId: string, targetSuperagentId: string, rotatedAt?: string): SessionForwardRule
  /** Extract deterministic memory handoff from `oldSessionId` (wired to `1session` with deterministic fallback). */
  extractHandoff?(sourceSessionId: string): Promise<SessionHandoff>
  /** Best-effort summary of active 1ACP tasks and pending approvals owned by `oldSessionId`. */
  readActiveWorkSummary?(sessionId: string): Promise<string | undefined>
  /** Optional hook overriding `<roleDir>/tdai-memory/rotated-from-<safeOldId>.md` writes. */
  writeRotatedMemory?(roleDir: string, handoff: SessionHandoff, meta: RotationMetadata): string
  /** Optional hook overriding DSH `workspaceRegistry.archiveSession` calls (used for cleanup and Step 8). */
  archiveSession?(sessionId: string): Promise<boolean>
  /** Cancel any active turn and release decoration on a Session this plugin is giving up. */
  releaseSession?: ReleaseSession
  /** Optional clock override for deterministic timestamps. */
  now?: () => string
}

/** Build a sanitized filename `rotated-from-<safeOldId>.md` that cannot escape its parent directory. */
export function safeRotatedFilename(oldSessionId: string): string {
  return `rotated-from-${safeSessionFileSegment(oldSessionId)}.md`
}

/** Format durable markdown written to `<roleDir>/tdai-memory/rotated-from-<safeOldId>.md`. */
export function formatRotatedMemoryMarkdown(handoff: SessionHandoff, meta: RotationMetadata): string {
  const lines = [
    '---',
    `superagent_id: ${meta.superagentId}`,
    `from_session_id: ${meta.fromSessionId}`,
    `to_session_id: ${meta.toSessionId}`,
    `rotated_at: ${meta.rotatedAt}`,
    ...meta.fromAgentPreset ? [`from_agent_preset: ${meta.fromAgentPreset}`] : [],
    `to_agent_preset: ${meta.toAgentPreset}`,
    ...meta.reason ? [`reason: ${meta.reason}`] : [],
    `extractor: ${handoff.extractor}`,
    ...handoff.cwd ? [`workspace: ${handoff.cwd}`] : [],
    `turns_included: ${handoff.includedTurns}`,
    `turns_total: ${handoff.totalTurns}`,
    '---',
    '',
    handoff.markdown.trim(),
    ...(meta.activeWorkSummary?.trim() ? ['', '## Active 1ACP Work Snapshot', '', meta.activeWorkSummary.trim()] : []),
    '',
  ]
  return lines.join('\n')
}

/**
 * Persist rotated shift handoff memory to `<roleDir>/tdai-memory/rotated-from-<safeOldId>.md`.
 * Strictly path-fences the destination inside `<roleDir>/tdai-memory`.
 */
export function writeRotatedMemoryFile(roleDir: string, handoff: SessionHandoff, meta: RotationMetadata): string {
  const resolvedRole = resolve(roleDir)
  const memoryDir = resolve(resolvedRole, 'tdai-memory')
  if (!insideDirectory(memoryDir, resolvedRole)) {
    throw new Error(`Invalid role directory for rotated memory: ${roleDir}`)
  }
  const filename = safeRotatedFilename(meta.fromSessionId)
  const filePath = resolve(memoryDir, filename)
  if (!insideDirectory(filePath, memoryDir)) {
    throw new Error(`Rotated memory filename escaped tdai-memory directory: ${filename}`)
  }
  mkdirSync(memoryDir, { recursive: true })
  writeFileSync(filePath, formatRotatedMemoryMarkdown(handoff, meta), 'utf8')
  return filePath
}

/** Build the concise silent `agent.inject` payload (zero LLM turn) for a rotated superagent Session. */
export function formatRotationInjection(handoff: SessionHandoff, meta: RotationMetadata): { summary: string; text: string } {
  const summary = `Session rotated from ${meta.fromSessionId} (${meta.toAgentPreset})`
  const headerLines = [
    `[Session Rotated — Inherited Shift from ${meta.fromSessionId}]`,
    `Superagent: ${meta.superagentName} (${meta.superagentId})`,
    `Rotated at: ${meta.rotatedAt}`,
    `Previous Session: ${meta.fromSessionId}${meta.fromAgentPreset ? ` (preset: ${meta.fromAgentPreset})` : ''}`,
    `Current Session: ${meta.toSessionId} (preset: ${meta.toAgentPreset})`,
    ...meta.reason ? [`Reason: ${meta.reason}`] : [],
    `Extractor: ${handoff.extractor} (${handoff.includedTurns}/${handoff.totalTurns} turns)`,
    ...meta.memoryFilePath ? [`Durable Memory File: ${meta.memoryFilePath}`] : [],
    'Note: Your previous Session shift has been archived and any future messages addressed to it will be automatically forwarded here. You have taken over this role\'s long-term memory (AGENTS.md and tdai-memory) as well as all in-flight 1ACP tasks, approvals, todos, and room memberships.',
  ]
  const sections = [headerLines.join('\n')]
  if (meta.activeWorkSummary?.trim()) {
    sections.push(`## In-Flight 1ACP Work\n\n${meta.activeWorkSummary.trim()}`)
  }
  sections.push(handoff.markdown.trim())
  return { summary, text: sections.join('\n\n') }
}

/** Resolve a superagent by `id`, `legacyId`, or current `sessionId`. */
function findRotationTarget(store: Pick<Store, 'team'>, ref: string): Superagent | undefined {
  const key = ref.trim()
  if (!key) return undefined
  const direct = store.team.superagents.get(key)
  if (direct) return direct
  const list = store.team.superagents.list()
  return list.find(member => member.legacyId === key)
    ?? list.find(member => member.role !== 'human' && sessionIdOfSuperagent(member) === key)
}

/** Normalize an upstream Workbench/host error into a `RotateSessionError` preserving HTTP status and code. */
function toRotateError(error: unknown, fallbackMessage: string): RotateSessionError {
  if (error instanceof RotateSessionError) return error
  if (error instanceof WorkbenchHttpError) {
    const status: RotateSessionError['status'] =
      error.status === 400 ? 400
        : error.status === 403 ? 403
          : error.status === 404 ? 404
            : error.status === 409 ? 409
              : error.status === 500 ? 500
                : error.status === 501 ? 501
                  : 502
    return new RotateSessionError(status, error.message, error.code)
  }
  if (error instanceof WorkbenchUnavailableError) {
    return new RotateSessionError(502, error.message, 'WORKBENCH_UNAVAILABLE')
  }
  if (error instanceof UserError) {
    return new RotateSessionError(error.missing ? 404 : 400, error.message, error.code)
  }
  return new RotateSessionError(500, error instanceof Error ? error.message : fallbackMessage)
}

/** Release a live Session without throwing if it is already absent. */
function safeReleaseSession(host: Pick<RotateSessionHost, 'context' | 'releaseSession'>, sessionId: string, keepInbox: boolean): void {
  if (host.releaseSession) {
    try { host.releaseSession(sessionId, { keepInbox }) } catch { /* best-effort release */ }
    return
  }
  try { host.context.agents?.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox }) } catch { /* ignore */ }
}

/** Archive a Session via host override or DSH `workspaceRegistry.archiveSession`, returning true on success. */
async function safeArchiveSession(host: RotateSessionHost, sessionId: string, label: string): Promise<boolean> {
  if (host.archiveSession) {
    try { return await host.archiveSession(sessionId) }
    catch (error) {
      host.context.logger?.warn?.('dsh-superagent could not archive %s session %s: %s', label, sessionId, String(error))
      return false
    }
  }
  const registry = host.context.workspaceRegistry as {
    archiveSession?: (sessionId: SessionId, options?: { stopActivity?: boolean }) => Promise<void>
  } | undefined
  if (typeof registry?.archiveSession !== 'function') return false
  try {
    await registry.archiveSession(sessionId as SessionId, { stopActivity: true })
    return true
  } catch (error) {
    host.context.logger?.warn?.('dsh-superagent could not archive %s session %s: %s', label, sessionId, String(error))
    return false
  }
}

/** Validate and normalize the target `agentPreset` and optional `model` without any side effects. */
function validatePresetAndModel(
  rawPreset: string | undefined,
  rawModel: RoleModel | undefined,
): { targetPreset: string; model?: RoleModel } {
  const targetPreset = rawPreset === undefined ? SUPERAGENT_PRESET : (() => {
    try {
      return checkedAgentPreset(rawPreset)
    } catch (error) {
      const msg = error instanceof Error ? error.message : `Invalid agentPreset "${String(rawPreset)}"`
      throw new RotateSessionError(400, msg, 'INVALID_AGENT_PRESET')
    }
  })()

  if (rawModel === undefined) return { targetPreset }
  if (isExternalAcpPreset(targetPreset)) {
    throw new RotateSessionError(
      400,
      `External ACP preset "${targetPreset}" manages its own model and does not accept DSH model routing`,
      'MODEL_NOT_ALLOWED_FOR_ACP_PRESET',
    )
  }
  const provider = typeof rawModel.provider === 'string' ? rawModel.provider.trim() : ''
  const model = typeof rawModel.model === 'string' ? rawModel.model.trim() : ''
  const reasoningEffort = typeof rawModel.reasoningEffort === 'string' && rawModel.reasoningEffort.trim()
    ? rawModel.reasoningEffort.trim() : undefined
  if (!provider || !model) {
    throw new RotateSessionError(400, 'model requires non-empty provider and model strings', 'INVALID_MODEL')
  }
  return {
    targetPreset,
    model: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) },
  }
}

/**
 * Rotate a resident superagent from its current Session shell onto a brand-new Session shell with the requested
 * `agentPreset` (and optional `model`), preserving role identity, long-term memory, and in-flight 1ACP work.
 */
export async function rotateSuperagentSession(
  host: RotateSessionHost,
  request: RotateSessionRequest,
): Promise<RotateSessionResult> {
  // 1. Pre-flight validation (strictly side-effect-free).
  const superagent = findRotationTarget(host.store, request.superagentId)
  if (!superagent) {
    throw new RotateSessionError(404, `Unknown superagent ${request.superagentId}`, 'UNKNOWN_SUPERAGENT')
  }
  if (superagent.role === 'human') {
    throw new RotateSessionError(400, `The person seat (${superagent.id}) runs no Session and cannot be rotated`, 'HUMAN_HAS_NO_SESSION')
  }
  if (!superagentResident(superagent)) {
    throw new RotateSessionError(409, `Superagent ${superagent.id} is not an active resident and cannot be rotated`, 'SUPERAGENT_NOT_RESIDENT')
  }
  if (!superagentActive(superagent)) {
    throw new RotateSessionError(409, `Superagent ${superagent.id} is disabled; enable it before rotating its Session`, 'SUPERAGENT_DISABLED')
  }

  const { targetPreset, model } = validatePresetAndModel(request.agentPreset, request.model)
  const reason = request.reason?.trim() || undefined
  const oldSessionId = sessionIdOfSuperagent(superagent)
  const existingForward = host.forwardRule
    ? host.forwardRule(oldSessionId)
    : host.store.get?.(KV.sessions.forwards)?.[oldSessionId]
  if (existingForward) {
    throw new RotateSessionError(
      409,
      `Session ${oldSessionId} was already rotated/forwarded to ${existingForward.targetSessionId} (${existingForward.targetSuperagentId})`,
      'ALREADY_ROTATED',
    )
  }

  const clientRequestId = request.clientRequestId?.trim() || `rotate:${superagent.id}:${oldSessionId}:${randomUUID()}`
  const roleDir = sessionWorkingDirectory(superagent, host.machine.stateDir, existsSync)
  const capabilities = superagentSessionCapabilities(superagent, host.machine.stateDir)

  // 2. Freeze the old shell: cancel any in-flight turn while keeping unconsumed inbox messages.
  safeReleaseSession(host, oldSessionId, true)

  // 3. Extract deterministic handoff snapshot (0 extra LLM turns) + best-effort active 1ACP work summary.
  const handoff = host.extractHandoff
    ? await host.extractHandoff(oldSessionId)
    : await extractSessionHandoff(host.context, oldSessionId)
  let activeWorkSummary: string | undefined
  if (host.readActiveWorkSummary) {
    try {
      const summary = await host.readActiveWorkSummary(oldSessionId)
      if (typeof summary === 'string' && summary.trim()) activeWorkSummary = summary.trim()
    } catch (error) {
      host.context.logger?.warn?.('dsh-superagent could not read active 1ACP work summary for %s during rotation: %s',
        oldSessionId, String(error))
    }
  }

  // 4. Mint the new shell under the target agentPreset (and optional model for native presets).
  let newSessionId: string | undefined
  const cleanupOrphan = async (sessionId: string | undefined): Promise<void> => {
    if (!sessionId || sessionId === oldSessionId) return
    safeReleaseSession(host, sessionId, false)
    await safeArchiveSession(host, sessionId, 'orphan rotated')
  }

  try {
    const minted = await host.createNativeSession(roleDir, superagent.name, {
      agentPreset: targetPreset,
      ...(model ? { model } : {}),
    })
    newSessionId = minted?.trim() || undefined
    if (!newSessionId) {
      throw new RotateSessionError(501, 'This deployment cannot mint a native Session for rotation', 'NATIVE_SESSION_UNSUPPORTED')
    }
    if (newSessionId === oldSessionId) {
      throw new RotateSessionError(409, `Session rotation produced self-loop (${oldSessionId})`, 'ROTATION_CYCLE')
    }
  } catch (error) {
    await cleanupOrphan(newSessionId)
    throw toRotateError(error, 'Failed to create replacement Session for rotation')
  }

  // 5. Critical ordering invariant: bind + declare frozen PM stamp STRICTLY BEFORE 1ACP `session_rotate` (and `injectContext`).
  let workbenchResult: WorkbenchSessionRotateResult | undefined
  try {
    if (host.bindSession) {
      await host.bindSession(newSessionId, capabilities)
    }
    if (host.rotateWorkbenchSession) {
      workbenchResult = await host.rotateWorkbenchSession({
        fromOriginSessionId: oldSessionId,
        toOriginSessionId: newSessionId,
        clientRequestId,
        ...(reason ? { reason } : {}),
      })
    }
  } catch (error) {
    await cleanupOrphan(newSessionId)
    throw toRotateError(error, 'Failed to bind or rotate Session in 1ACP Workbench')
  }

  // 6. Persist durable rotated handoff file, append shift history, update roster, decorate new shell & sync rooms.
  const rotatedAt = (host.now ?? (() => new Date().toISOString()))()
  const previousPreset = superagent.agentPreset?.trim() || handoff.agentPreset?.trim() || undefined
  const previousStartedAt = superagent.sessionHistory?.at(-1)?.rotatedAt || superagent.createdAt || rotatedAt
  const nextHistory: SuperagentSessionRecord[] = [
    ...(superagent.sessionHistory ?? []),
    {
      sessionId: oldSessionId,
      ...(previousPreset ? { agentPreset: previousPreset } : {}),
      startedAt: previousStartedAt,
      rotatedAt,
      ...(reason ? { reason } : {}),
      archived: true,
    },
  ]

  const writeMemory = host.writeRotatedMemory ?? writeRotatedMemoryFile
  const meta: RotationMetadata = {
    rotatedAt,
    superagentId: superagent.id,
    superagentName: superagent.name,
    fromSessionId: oldSessionId,
    toSessionId: newSessionId,
    ...(previousPreset ? { fromAgentPreset: previousPreset } : {}),
    toAgentPreset: targetPreset,
    ...(reason ? { reason } : {}),
    ...(activeWorkSummary ? { activeWorkSummary } : {}),
  }
  const memoryFilePath = writeMemory(roleDir, handoff, meta)

  let updated: Superagent
  try {
    updated = host.engine.updateSuperagent(superagent.id, {
      sessionId: newSessionId,
      agentPreset: targetPreset,
      sessionHistory: nextHistory,
    })
  } catch (error) {
    await cleanupOrphan(newSessionId)
    throw toRotateError(error, 'Failed to commit rotated Session to roster')
  }

  await host.ensureSuperagentSession(updated)

  // 7. Silently inject handoff + active work snapshot (0 LLM turns).
  const injection = formatRotationInjection(handoff, { ...meta, memoryFilePath })
  await host.injectContext(
    newSessionId,
    `rotate-handoff:${oldSessionId}:${newSessionId}`,
    injection.text,
    injection.summary,
  )

  // 8. Record durable forwarding rule `old -> new` and best-effort archive old shell (triggers ACP subprocess reclamation).
  host.recordForward(oldSessionId, newSessionId, updated.id, rotatedAt)
  const archived = await safeArchiveSession(host, oldSessionId, 'rotated previous')

  return {
    id: updated.id,
    previousSessionId: oldSessionId,
    sessionId: newSessionId,
    ...(previousPreset ? { previousAgentPreset: previousPreset } : {}),
    agentPreset: targetPreset,
    rotatedAt,
    archived,
    memoryFilePath,
    workbenchRotated: workbenchResult !== undefined,
    ...(workbenchResult ? { workbenchResult } : {}),
    sessionHistory: updated.sessionHistory ?? nextHistory,
  }
}
