/**
 * Shared lifecycle primitives for minting, locking, validating, cleaning up, and finalizing resident Session shells
 * across creation (`POST superagents`), promotion (`promoteSuperagent`), and rotation (`rotateSuperagentSession`).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, mkdirSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { checkedAgentPreset, isExternalAcpPreset, type Superagent } from '../core/index.ts'
import type { SessionForwardRule } from '../kv.ts'
import type { RoleModel } from '../policy.ts'
import { SUPERAGENT_PRESET, type EnsureSessionOptions } from './sessions.ts'

/** Input passed to `rotateWorkbenchSession` across promotion and rotation flows. */
export interface RotateWorkbenchInput {
  fromOriginSessionId: string
  toOriginSessionId: string
  clientRequestId: string
  reason?: string
}

/** HTTP status codes produced by shell lifecycle failures. */
export type ShellErrorStatus = 400 | 403 | 404 | 409 | 500 | 501 | 502

/** How a host gives a Session up: cancel its running turn (keeping pending input unless told otherwise), then release it. */
export type ReleaseSession = (sessionId: string, options?: { keepInbox?: boolean }) => void

/** Optional flags controlling whether `bindSession` may skip `session_capability_declare` when no SuperAgent token is configured. */
export interface BindSessionOptions {
  allowMissingToken?: boolean
}

/** Structured failure raised by shared Session shell lifecycle helpers, preserving HTTP status and optional error code. */
export class ShellError extends Error {
  constructor(
    readonly status: ShellErrorStatus,
    message: string,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'ShellError'
  }
}

/** In-process multi-key mutex tracking active promote/rotate/merge shell mutations by sorted lock key. */
const activeShellLocks = new Set<string>()

/** Map any numeric HTTP status from an upstream error onto the bounded `ShellErrorStatus` union. */
export function normalizeShellErrorStatus(status: number): ShellErrorStatus {
  if (status === 400) return 400
  if (status === 403) return 403
  if (status === 404) return 404
  if (status === 409) return 409
  if (status === 500) return 500
  if (status === 501) return 501
  return 502
}

/** Validate and normalize target `agentPreset` (defaulting to `defaultPreset` or `dsh-superagent-superagent`) and optional DSH `model`. */
export function validatePresetAndModel(
  rawPreset: string | undefined,
  rawModel: RoleModel | undefined,
  defaultPreset?: string,
): { targetPreset: string; model?: RoleModel } {
  const effectiveRaw = rawPreset === undefined ? (defaultPreset?.trim() || SUPERAGENT_PRESET) : rawPreset
  let targetPreset: string
  try {
    targetPreset = checkedAgentPreset(effectiveRaw)
  } catch (error) {
    const message = error instanceof Error ? error.message : `Invalid agentPreset "${String(effectiveRaw)}"`
    throw new ShellError(400, message, 'INVALID_AGENT_PRESET')
  }

  if (rawModel === undefined) return { targetPreset }
  if (isExternalAcpPreset(targetPreset)) {
    throw new ShellError(
      400,
      `External ACP preset "${targetPreset}" manages its own model and does not accept DSH model routing`,
      'MODEL_NOT_ALLOWED_FOR_ACP_PRESET',
    )
  }
  const provider = typeof rawModel.provider === 'string' ? rawModel.provider.trim() : ''
  const model = typeof rawModel.model === 'string' ? rawModel.model.trim() : ''
  const reasoningEffort = typeof rawModel.reasoningEffort === 'string' && rawModel.reasoningEffort.trim()
    ? rawModel.reasoningEffort.trim()
    : undefined
  if (!provider || !model) {
    throw new ShellError(400, 'model requires non-empty provider and model strings', 'INVALID_MODEL')
  }
  return {
    targetPreset,
    model: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) },
  }
}

/** Refuse self-forwarding and any cycle that recording `sourceSessionId -> targetSessionId` would introduce in `KV.sessions.forwards`. */
export function assertNoForwardCycle(
  forwards: Record<string, SessionForwardRule> | undefined,
  sourceSessionId: string,
  targetSessionId: string,
  onConflict: (message: string) => Error,
): void {
  if (sourceSessionId === targetSessionId) {
    throw onConflict(`Session ${sourceSessionId} cannot forward to itself`)
  }
  if (!forwards) return
  let cursor: string | undefined = targetSessionId
  const visited = new Set<string>([targetSessionId])
  while (cursor) {
    if (cursor === sourceSessionId) {
      throw onConflict(`Forwarding ${sourceSessionId} to ${targetSessionId} would create a cycle`)
    }
    const next: string | undefined = forwards[cursor]?.targetSessionId?.trim()
    if (!next || visited.has(next)) break
    visited.add(next)
    cursor = next
  }
}

/** Execute `run` while holding a deduplicated, sorted multi-key in-process mutex; fails fast via `onBusy` and always releases in `finally`. */
export async function withShellLock<T>(
  keys: readonly string[],
  run: () => Promise<T>,
  onBusy: (key: string) => Error,
): Promise<T> {
  const ordered = [...new Set(keys.map(key => key.trim()).filter(Boolean))].sort()
  for (const key of ordered) {
    if (activeShellLocks.has(key)) throw onBusy(key)
  }
  for (const key of ordered) activeShellLocks.add(key)
  try {
    return await run()
  } finally {
    for (const key of ordered) activeShellLocks.delete(key)
  }
}

/** Cancel and release a live Session without throwing if it is already absent or shutting down. */
export function safeReleaseSession(
  host: { readonly context?: Context; readonly releaseSession?: ReleaseSession },
  sessionId: string,
  keepInbox: boolean,
): void {
  if (host.releaseSession) {
    try { host.releaseSession(sessionId, { keepInbox }) } catch { /* best-effort release */ }
    return
  }
  try { host.context?.agents?.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox }) } catch { /* ignore */ }
}

/** Archive a Session via host override or DSH `workspaceRegistry.archiveSession`, logging warnings and returning true on success. */
export async function safeArchiveSession(
  host: { readonly context?: Context; readonly archiveSession?: (sessionId: string) => Promise<boolean> },
  sessionId: string,
  label: string,
): Promise<boolean> {
  if (host.archiveSession) {
    try { return await host.archiveSession(sessionId) }
    catch (error) {
      host.context?.logger?.warn?.('dsh-superagent could not archive %s session %s: %s', label, sessionId, String(error))
      return false
    }
  }
  const registry = host.context?.workspaceRegistry as {
    archiveSession?: (sessionId: SessionId, options?: { stopActivity?: boolean }) => Promise<void>
  } | undefined
  if (typeof registry?.archiveSession !== 'function') return false
  try {
    await registry.archiveSession(sessionId as SessionId, { stopActivity: true })
    return true
  } catch (error) {
    host.context?.logger?.warn?.('dsh-superagent could not archive %s session %s: %s', label, sessionId, String(error))
    return false
  }
}

/** Release and archive a newly minted orphan Session, guarding against ever touching `keepSessionId`. */
export async function cleanupOrphanSession(
  host: {
    readonly context?: Context
    readonly releaseSession?: ReleaseSession
    readonly archiveSession?: (sessionId: string) => Promise<boolean>
  },
  orphanSessionId: string | undefined,
  keepSessionId: string | undefined,
  label: string,
): Promise<void> {
  if (!orphanSessionId || (keepSessionId && orphanSessionId === keepSessionId)) return
  safeReleaseSession(host, orphanSessionId, false)
  await safeArchiveSession(host, orphanSessionId, label)
}

/** Parameters for minting a clean native DSH Session shell inside a role directory. */
export interface MintRoleShellParams {
  roleDir: string
  title: string
  targetPreset: string
  model?: RoleModel
  forbiddenSessionId?: string
  unsupportedMessage?: string
  cycleCode?: string
  cycleMessage?: string
}

/** Ensure `roleDir` exists (when absolute), mint a native Session shell with the requested preset/model, and reject empty or self-loop ids. */
export async function mintRoleShellSession(
  host: {
    createNativeSession(cwd: string, title: string, options?: EnsureSessionOptions): Promise<string | undefined>
  },
  params: MintRoleShellParams,
): Promise<string> {
  if (isAbsolute(params.roleDir) && !existsSync(params.roleDir)) {
    mkdirSync(params.roleDir, { recursive: true })
  }
  const minted = await host.createNativeSession(params.roleDir, params.title, {
    agentPreset: params.targetPreset,
    ...(params.model ? { model: params.model } : {}),
  })
  const newSessionId = minted?.trim() || undefined
  if (!newSessionId) {
    throw new ShellError(
      501,
      params.unsupportedMessage ?? 'This deployment cannot mint a native Session',
      'NATIVE_SESSION_UNSUPPORTED',
    )
  }
  if (params.forbiddenSessionId && newSessionId === params.forbiddenSessionId) {
    throw new ShellError(
      409,
      params.cycleMessage ?? `Session creation produced self-loop (${params.forbiddenSessionId})`,
      params.cycleCode ?? 'SESSION_CYCLE',
    )
  }
  return newSessionId
}

/** Host dependencies for fault-tolerant post-commit finalization after a new shell is committed. */
export interface FinalizeShellPostCommitHost {
  readonly context: Context
  ensureSuperagentSession(superagent: Superagent): Promise<void>
  injectContext(sessionId: string, requestId: string, text: string, summary: string): Promise<void>
  archiveSession?(sessionId: string): Promise<boolean>
}

/** Parameters for fault-tolerant post-commit steps (memory write, ensure, zero-LLM inject, source archive). */
export interface FinalizeShellPostCommitParams {
  superagent: Superagent
  targetSessionId: string
  sourceSessionId: string
  injectionRequestId: string
  archiveLabel: string
  logLabel: string
  writeMemory?: () => string
  formatInjection?: (memoryFilePath: string) => { summary: string; text: string } | undefined
}

/**
 * Execute post-commit finalization steps independently with try/catch + warning logs.
 * NEVER revokes, releases, or archives `targetSessionId`.
 */
export async function finalizeShellPostCommit(
  host: FinalizeShellPostCommitHost,
  params: FinalizeShellPostCommitParams,
): Promise<{ memoryFilePath: string; archived: boolean }> {
  let memoryFilePath = ''
  if (params.writeMemory) {
    try {
      memoryFilePath = params.writeMemory()
    } catch (error) {
      host.context.logger?.warn?.(
        'dsh-superagent could not write %s memory file for %s (%s -> %s): %s',
        params.logLabel, params.superagent.id, params.sourceSessionId, params.targetSessionId, String(error),
      )
    }
  }

  try {
    await host.ensureSuperagentSession(params.superagent)
  } catch (error) {
    host.context.logger?.warn?.(
      'dsh-superagent could not decorate %s session %s for %s: %s',
      params.logLabel, params.targetSessionId, params.superagent.id, String(error),
    )
  }

  if (params.formatInjection) {
    try {
      const injection = params.formatInjection(memoryFilePath)
      if (injection) {
        await host.injectContext(params.targetSessionId, params.injectionRequestId, injection.text, injection.summary)
      }
    } catch (error) {
      host.context.logger?.warn?.(
        'dsh-superagent could not inject %s handoff into %s: %s',
        params.logLabel, params.targetSessionId, String(error),
      )
    }
  }

  const archived = await safeArchiveSession(host, params.sourceSessionId, params.archiveLabel)
  return { memoryFilePath, archived }
}
