/**
 * One-hop session rotation ("shell swap") for resident superagents (including Alice L0 root and project PMs):
 *
 * 1. Pre-flight validation + local `clientRequestId` durable idempotency check + per-superagent concurrency mutex
 *    (strictly side-effect-free).
 * 2. Extract deterministic handoff snapshot (`1session` + local fallback) and best-effort active 1ACP work summary
 *    with zero extra LLM turns. The old shell stays completely intact and decorated until 1ACP rotation succeeds.
 * 3. Mint a fresh native DSH Session under the target `agentPreset` (and optional DSH `model` for native presets).
 * 4. Bind the new Session and declare its frozen capability stamp (`session_bind` + `session_capability_declare`)
 *    STRICTLY BEFORE calling 1ACP `session_rotate`. On any Step 3 or Step 4 failure, clean up only the orphan new
 *    Session — the old shell was never released and remains fully usable, with roster and forwards untouched.
 * 5. Point of no return once `session_rotate` succeeds (NEVER delete/archive `newSessionId` afterwards):
 *    a. Immediately record durable forwarding `oldSessionId -> newSessionId` and release `oldSessionId` (zero
 *       split-brain window).
 *    b. Immediately commit local roster switch `{ sessionId, agentPreset, sessionHistory }` and persist idempotency.
 *    c. Run best-effort post-commit steps (each individually try/caught and logged on failure without revoking the
 *       claimed new shell): write `<roleDir>/tdai-memory/rotated-from-<safeOldId>.md`, ensure/decorate the new shell
 *       & sync rooms, silently inject handoff context (zero LLM turns), archive `oldSessionId`, and sync `archived`
 *       in `sessionHistory` to the actual archival result.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  checkedAgentPreset, isExternalAcpPreset, RESERVED_SUPERAGENT_PRESETS, sessionIdOfSuperagent,
  sessionWorkingDirectory, superagentActive, superagentResident, superagentSessionCapabilities, UserError,
  type EngineForTeamPanel, type SessionCapabilities, type Superagent, type SuperagentSessionRecord,
} from '../core/index.ts'
import { KV, type SessionForwardRule, type SessionRotationIdempotencyRecord } from '../kv.ts'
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

/** Maximum durable idempotency records retained in `KV.sessions.rotations`. */
const MAX_IDEMPOTENCY_RECORDS = 200

/** In-process per-superagent mutex preventing concurrent duplicate shell minting. */
const activeRotations = new Set<string>()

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
  /** Target DSH/ACP preset (defaults to the superagent's current `agentPreset`, or `dsh-superagent-superagent`). */
  agentPreset?: string
  /** Optional DSH model selection (valid only for native DSH presets; refused for `oneagents-acp-*`). */
  model?: RoleModel
  /** Optional human/operator reason recorded in `sessionHistory`, 1ACP `session_rotate`, and handoff notes. */
  reason?: string
  /** Optional idempotency key enforced locally (`KV.sessions.rotations`) and forwarded to 1ACP `session_rotate`. */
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
  /** Look up a previously completed rotation by explicit `clientRequestId` (defaults to `KV.sessions.rotations`). */
  getIdempotentRotation?(clientRequestId: string): SessionRotationIdempotencyRecord | undefined
  /** Persist a completed rotation keyed by explicit `clientRequestId` (defaults to `KV.sessions.rotations`). */
  recordIdempotentRotation?(clientRequestId: string, record: SessionRotationIdempotencyRecord): void
  /** Extract deterministic memory handoff from `oldSessionId` (wired to `1session` with deterministic fallback). */
  extractHandoff?(sourceSessionId: string): Promise<SessionHandoff>
  /** Best-effort summary of active 1ACP tasks and pending approvals owned by `oldSessionId`. */
  readActiveWorkSummary?(sessionId: string): Promise<string | undefined>
  /** Optional hook overriding `<roleDir>/tdai-memory/rotated-from-<safeOldId>.md` writes. */
  writeRotatedMemory?(roleDir: string, handoff: SessionHandoff, meta: RotationMetadata): string
  /** Optional hook overriding DSH `workspaceRegistry.archiveSession` calls (used for cleanup and archival). */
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

/** Collapse CR/LF/NUL characters so single-line YAML frontmatter scalars cannot break out of the header block. */
function sanitizeFrontmatterScalar(value: string): string {
  return value.replace(/[\r\n\u0000]+/g, ' ').trim()
}

/** Format durable markdown written to `<roleDir>/tdai-memory/rotated-from-<safeOldId>.md`. */
export function formatRotatedMemoryMarkdown(handoff: SessionHandoff, meta: RotationMetadata): string {
  const safeReason = meta.reason ? sanitizeFrontmatterScalar(meta.reason) : ''
  const safeFromPreset = meta.fromAgentPreset ? sanitizeFrontmatterScalar(meta.fromAgentPreset) : ''
  const safeCwd = handoff.cwd ? sanitizeFrontmatterScalar(handoff.cwd) : ''
  const lines = [
    '---',
    `superagent_id: ${sanitizeFrontmatterScalar(meta.superagentId)}`,
    `from_session_id: ${sanitizeFrontmatterScalar(meta.fromSessionId)}`,
    `to_session_id: ${sanitizeFrontmatterScalar(meta.toSessionId)}`,
    `rotated_at: ${sanitizeFrontmatterScalar(meta.rotatedAt)}`,
    ...safeFromPreset ? [`from_agent_preset: ${safeFromPreset}`] : [],
    `to_agent_preset: ${sanitizeFrontmatterScalar(meta.toAgentPreset)}`,
    ...safeReason ? [`reason: ${safeReason}`] : [],
    `extractor: ${sanitizeFrontmatterScalar(handoff.extractor)}`,
    ...safeCwd ? [`workspace: ${safeCwd}`] : [],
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

/** Compute the canonical SHA-256 request digest used for local `clientRequestId` idempotency checks. */
function computeRequestDigest(input: {
  superagentId: string
  targetPreset: string
  model?: RoleModel
  reason?: string
}): string {
  const canonical = JSON.stringify({
    superagentId: input.superagentId,
    targetPreset: input.targetPreset,
    model: input.model
      ? {
          provider: input.model.provider,
          model: input.model.model,
          reasoningEffort: input.model.reasoningEffort ?? null,
        }
      : null,
    reason: input.reason ?? null,
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/** Read a durable idempotency record for `clientRequestId` from host hook or `KV.sessions.rotations`. */
function readIdempotentRotation(
  host: Pick<RotateSessionHost, 'store' | 'getIdempotentRotation'>,
  clientRequestId: string,
): SessionRotationIdempotencyRecord | undefined {
  if (host.getIdempotentRotation) return host.getIdempotentRotation(clientRequestId)
  return host.store.get?.(KV.sessions.rotations)?.[clientRequestId]
}

/** Persist a durable idempotency record for `clientRequestId`, keeping at most `MAX_IDEMPOTENCY_RECORDS` newest rows. */
function saveIdempotentRotation(
  host: Pick<RotateSessionHost, 'store' | 'recordIdempotentRotation'>,
  clientRequestId: string,
  entry: SessionRotationIdempotencyRecord,
): void {
  if (host.recordIdempotentRotation) {
    host.recordIdempotentRotation(clientRequestId, entry)
    return
  }
  if (!host.store.set) return
  const current = host.store.get?.(KV.sessions.rotations) ?? {}
  const next: Record<string, SessionRotationIdempotencyRecord> = { ...current, [clientRequestId]: entry }
  const entries = Object.entries(next)
  if (entries.length > MAX_IDEMPOTENCY_RECORDS) {
    entries.sort((a, b) => a[1].recordedAt.localeCompare(b[1].recordedAt))
    host.store.set(KV.sessions.rotations, Object.fromEntries(entries.slice(-MAX_IDEMPOTENCY_RECORDS)))
  } else {
    host.store.set(KV.sessions.rotations, next)
  }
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

/** Validate and normalize the target `agentPreset` (defaulting to `currentPreset` when omitted) and optional `model`. */
function validatePresetAndModel(
  rawPreset: string | undefined,
  rawModel: RoleModel | undefined,
  currentPreset?: string,
): { targetPreset: string; model?: RoleModel } {
  const effectiveRaw = rawPreset === undefined ? (currentPreset?.trim() || SUPERAGENT_PRESET) : rawPreset
  const targetPreset = (() => {
    try {
      return checkedAgentPreset(effectiveRaw)
    } catch (error) {
      const msg = error instanceof Error ? error.message : `Invalid agentPreset "${String(effectiveRaw)}"`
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
  // Step 1: Pre-flight validation + local `clientRequestId` idempotency check (strictly side-effect-free).
  const explicitClientRequestId = request.clientRequestId?.trim() || undefined
  const storedIdempotent = explicitClientRequestId ? readIdempotentRotation(host, explicitClientRequestId) : undefined

  let superagent = findRotationTarget(host.store, request.superagentId)
  if (!superagent && storedIdempotent && storedIdempotent.result.previousSessionId === request.superagentId.trim()) {
    superagent = host.store.team.superagents.get(storedIdempotent.result.id)
  }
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

  const { targetPreset, model } = validatePresetAndModel(request.agentPreset, request.model, superagent.agentPreset)
  const reason = request.reason?.trim() || undefined
  const requestDigest = computeRequestDigest({
    superagentId: superagent.id,
    targetPreset,
    ...(model ? { model } : {}),
    ...(reason ? { reason } : {}),
  })

  if (storedIdempotent) {
    if (storedIdempotent.requestDigest === requestDigest) {
      return storedIdempotent.result
    }
    throw new RotateSessionError(
      409,
      `clientRequestId "${explicitClientRequestId}" was already used for a different session rotation request`,
      'IDEMPOTENCY_CONFLICT',
    )
  }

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

  if (activeRotations.has(superagent.id)) {
    throw new RotateSessionError(
      409,
      'Rotation already in progress for this superagent',
      'ROTATION_IN_PROGRESS',
    )
  }
  activeRotations.add(superagent.id)

  try {
    const clientRequestId = explicitClientRequestId || `rotate:${superagent.id}:${oldSessionId}:${randomUUID()}`
    const roleDir = sessionWorkingDirectory(superagent, host.machine.stateDir, existsSync)
    const capabilities = superagentSessionCapabilities(superagent, host.machine.stateDir)

    // Step 2: Extract deterministic handoff snapshot (0 extra LLM turns) + best-effort active 1ACP work summary.
    // Do NOT release `oldSessionId` here so the old shell remains intact if Step 3 or Step 4 fails.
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

    // Cleanup helper used ONLY before 1ACP `session_rotate` succeeds (never touches `oldSessionId`).
    const cleanupOrphan = async (sessionId: string | undefined): Promise<void> => {
      if (!sessionId || sessionId === oldSessionId) return
      safeReleaseSession(host, sessionId, false)
      await safeArchiveSession(host, sessionId, 'orphan rotated')
    }

    // Step 3: Mint the new shell under the target agentPreset (and optional model for native presets).
    let newSessionId: string | undefined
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

    // Step 4: Bind + declare frozen capability stamp STRICTLY BEFORE calling 1ACP `session_rotate`.
    // On any failure here, clean up only the orphan new shell; the old shell stays completely intact.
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

    // Step 5 (POINT OF NO RETURN — 1ACP `session_rotate` has succeeded! NEVER call `cleanupOrphan(newSessionId)` below):
    const rotatedAt = (host.now ?? (() => new Date().toISOString()))()

    // 5.1 Immediately record durable forwarding `old -> new` and release the old shell (zero split-brain window).
    host.recordForward(oldSessionId, newSessionId, superagent.id, rotatedAt)
    safeReleaseSession(host, oldSessionId, true)

    // 5.2 Immediately commit local roster switch `{ sessionId, agentPreset, sessionHistory }`.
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
        clientRequestId,
        archived: false,
      },
    ]

    let updated: Superagent
    try {
      updated = host.engine.updateSuperagent(superagent.id, {
        sessionId: newSessionId,
        agentPreset: targetPreset,
        sessionHistory: nextHistory,
      })
    } catch (error) {
      host.context.logger?.warn?.(
        'dsh-superagent failed to commit roster update after 1ACP session_rotate (%s -> %s); keeping new shell %s intact: %s',
        oldSessionId, newSessionId, newSessionId, String(error),
      )
      throw toRotateError(error, 'Failed to commit rotated Session to roster')
    }

    let finalHistory = updated.sessionHistory ?? nextHistory
    const buildResult = (memoryFilePath: string, archived: boolean, history: SuperagentSessionRecord[]): RotateSessionResult => ({
      id: updated.id,
      previousSessionId: oldSessionId,
      sessionId: newSessionId!,
      ...(previousPreset ? { previousAgentPreset: previousPreset } : {}),
      agentPreset: targetPreset,
      rotatedAt,
      archived,
      memoryFilePath,
      workbenchRotated: workbenchResult !== undefined,
      ...(workbenchResult ? { workbenchResult } : {}),
      sessionHistory: history,
    })

    // 5.3 Persist idempotency record immediately after commit so any retry sees the completed switch.
    if (explicitClientRequestId) {
      saveIdempotentRotation(host, explicitClientRequestId, {
        requestDigest,
        result: buildResult('', false, finalHistory),
        recordedAt: rotatedAt,
      })
    }

    // 5.4 Best-effort post-commit finalization (each guarded independently; failures warn without revoking `newSessionId`).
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

    let memoryFilePath = ''
    try {
      const writeMemory = host.writeRotatedMemory ?? writeRotatedMemoryFile
      memoryFilePath = writeMemory(roleDir, handoff, meta)
    } catch (error) {
      host.context.logger?.warn?.(
        'dsh-superagent could not write rotated memory file for %s (%s -> %s): %s',
        superagent.id, oldSessionId, newSessionId, String(error),
      )
    }

    try {
      await host.ensureSuperagentSession(updated)
    } catch (error) {
      host.context.logger?.warn?.(
        'dsh-superagent could not decorate rotated session %s for %s: %s',
        newSessionId, superagent.id, String(error),
      )
    }

    try {
      const injection = formatRotationInjection(handoff, {
        ...meta,
        ...(memoryFilePath ? { memoryFilePath } : {}),
      })
      await host.injectContext(
        newSessionId,
        `rotate-handoff:${oldSessionId}:${newSessionId}`,
        injection.text,
        injection.summary,
      )
    } catch (error) {
      host.context.logger?.warn?.(
        'dsh-superagent could not inject rotation handoff into %s: %s',
        newSessionId, String(error),
      )
    }

    const archived = await safeArchiveSession(host, oldSessionId, 'rotated previous')
    if (archived) {
      const historyWithArchive = finalHistory.map((item, idx) =>
        idx === finalHistory.length - 1 && item.sessionId === oldSessionId
          ? { ...item, archived: true }
          : item,
      )
      try {
        const synced = host.engine.updateSuperagent(superagent.id, { sessionHistory: historyWithArchive })
        finalHistory = synced.sessionHistory ?? historyWithArchive
      } catch (error) {
        host.context.logger?.warn?.(
          'dsh-superagent could not update archived status in sessionHistory for %s: %s',
          superagent.id, String(error),
        )
        finalHistory = historyWithArchive
      }
    }

    const result = buildResult(memoryFilePath, archived, finalHistory)
    if (explicitClientRequestId) {
      saveIdempotentRotation(host, explicitClientRequestId, {
        requestDigest,
        result,
        recordedAt: rotatedAt,
      })
    }
    return result
  } finally {
    activeRotations.delete(superagent.id)
  }
}
