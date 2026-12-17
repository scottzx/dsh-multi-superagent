/**
 * Per-turn anti-polling circuit breaker for resident PM sessions.
 *
 * Resident PMs delegate work asynchronously and are automatically woken in a new turn when delegated runs complete,
 * fail, or request approval. Staying inside a single turn to repeatedly query task status, telemetry, or inbox stalls
 * the PM session and delays completion notifications.
 */

/** Maximum allowed status-polling calls in a single non-dispatch PM turn before further polls are refused. */
export const PM_MAX_POLLS_PER_TURN = 3

/** Legacy single-purpose dispatch/continue tool names kept for backward compatibility alongside slimmed `task`. */
export const PM_DISPATCH_LEGACY_TOOLS = ['task_dispatch', 'task_continue'] as const

/** Legacy and standalone status-polling tool names subject to PM anti-poll protection. */
export const PM_POLL_LEGACY_TOOLS = ['task_get', 'task_list', 'telemetry_read', 'conversation_inbox'] as const

const DISPATCH_LEGACY_SET = new Set<string>(PM_DISPATCH_LEGACY_TOOLS)
const POLL_LEGACY_SET = new Set<string>(PM_POLL_LEGACY_TOOLS)

export type PmToolKind = 'dispatch' | 'poll' | 'other'
export type PmAntiPollReason = 'post-dispatch-poll' | 'duplicate-poll-target' | 'poll-limit-exceeded'

export type PmAntiPollDecision =
  | { readonly blocked: false }
  | {
      readonly blocked: true
      readonly reason: PmAntiPollReason
      readonly message: string
      readonly blockedCount: number
    }

export interface PmAntiPollCheckInput {
  readonly sessionId: string
  readonly tool: string
  readonly args?: unknown
  readonly callId?: string
}

interface PendingToolCall {
  readonly kind: PmToolKind
  readonly targetKey?: string
}

interface PmTurnState {
  active: boolean
  turn?: number
  dispatched: boolean
  pollCount: number
  seenPollTargets: Set<string>
  blockedCount: number
  /** Tool call IDs already adjudicated by `check()` in this turn, preventing double-counting on `tool/result`. */
  guardedCallIds: Set<string>
  /** Tool calls observed via `tool/call` before `check()` or `tool/result`. */
  pendingCalls: Map<string, PendingToolCall>
}

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const ordinal = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function turnOf(data: unknown): number | undefined {
  const turn = asRecord(data)?.turn
  return ordinal(turn) ? turn : undefined
}

function stringField(record: Record<string, unknown> | undefined, ...keys: readonly string[]): string | undefined {
  if (!record) return undefined
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed) return trimmed
    }
  }
  return undefined
}

function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => stableSerialize(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(',')}}`
}

function canonicalArgsWithoutAction(record: Record<string, unknown> | undefined): string {
  if (!record) return '{}'
  const filtered: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === 'action' || value === undefined) continue
    filtered[key] = value
  }
  return stableSerialize(filtered)
}

/** Classify a PM tool invocation into `dispatch`, `poll`, or `other`. */
export function classifyPmTool(name: string, args: unknown): PmToolKind {
  const tool = name.trim()
  if (!tool) return 'other'
  const record = asRecord(args)
  const action = stringField(record, 'action')
  if (tool === 'task') {
    if (action === 'dispatch' || action === 'continue') return 'dispatch'
    if (action === 'query') return 'poll'
    return 'other'
  }
  if (tool === 'observe') {
    return action === 'telemetry' ? 'poll' : 'other'
  }
  if (DISPATCH_LEGACY_SET.has(tool)) return 'dispatch'
  if (POLL_LEGACY_SET.has(tool)) return 'poll'
  return 'other'
}

/** Build a canonical target fingerprint for duplicate status-poll detection within the same turn. */
export function pollTargetKey(name: string, args: unknown): string {
  const tool = name.trim()
  const record = asRecord(args)
  if (tool === 'task' || tool === 'task_get') {
    const jobId = stringField(record, 'jobId', 'job_id', 'id')
    if (jobId) return `task-query:job:${jobId}`
    return `task-list:${canonicalArgsWithoutAction(record)}`
  }
  if (tool === 'task_list') {
    return `task-list:${canonicalArgsWithoutAction(record)}`
  }
  if (tool === 'observe' || tool === 'telemetry_read') {
    const sessionId = stringField(record, 'sessionId', 'session_id') ?? ''
    const view = stringField(record, 'view') ?? ''
    const traceId = stringField(record, 'traceId', 'trace_id') ?? ''
    const jobId = stringField(record, 'jobId', 'job_id') ?? ''
    if (sessionId || view || traceId || jobId) {
      return `telemetry:${sessionId}|${view}|${traceId}|${jobId}`
    }
    return `telemetry:args:${canonicalArgsWithoutAction(record)}`
  }
  if (tool === 'conversation_inbox') {
    return `conversation-inbox:${stableSerialize(record ?? {})}`
  }
  return `${tool}:${stableSerialize(record ?? {})}`
}

/** Refusal text when a PM polls task status, telemetry, or inbox after dispatching work in the same turn. */
export function postDispatchPollRefusal(tool: string): string {
  return `Refused "${tool}": you already dispatched or continued asynchronous work in this turn. Delegated tasks execute asynchronously; polling status or inbox in the same turn stalls this PM session and blocks completion notifications from being delivered. Report the dispatched jobId(s) concisely, stop calling tools now, and end this turn — the runtime will automatically wake a new turn when a task completes, fails, or needs approval.`
}

/** Refusal text when a PM queries the exact same status target more than once in the same turn. */
export function duplicatePollTargetRefusal(tool: string): string {
  return `Refused "${tool}": you already queried this same target in the current turn. Do not repeatedly poll or busy-wait inside one turn — it stalls this PM session and delays incoming asynchronous notifications. Use the status already retrieved, stop calling tools, and end this turn.`
}

/** Refusal text when a PM exceeds the per-turn status-polling call budget in a non-dispatch turn. */
export function pollLimitExceededRefusal(tool: string, limit: number): string {
  return `Refused "${tool}": status-polling calls in this turn reached the limit (${limit}). Do not busy-wait inside one turn — it stalls this PM session and delays asynchronous notifications. Summarize what you already observed, stop calling tools now, and end this turn.`
}

function createTurnState(turn?: number): PmTurnState {
  return {
    active: true,
    ...turn !== undefined ? { turn } : {},
    dispatched: false,
    pollCount: 0,
    seenPollTargets: new Set(),
    blockedCount: 0,
    guardedCallIds: new Set(),
    pendingCalls: new Map(),
  }
}

/**
 * Tracks per-turn dispatch and status-polling state for resident PM sessions and enforces same-turn anti-poll rules:
 * - Rule A: once any dispatch/continue tool runs in a turn, all status-polling tools are refused for the rest of the turn.
 * - Rule B: in a non-dispatch turn, duplicate queries against the same target are refused from the 2nd attempt, and
 *   total status-polling calls are capped at `maxPollsPerTurn` (default 3).
 */
export class PmAntiPollGuard {
  private readonly sessions = new Map<string, PmTurnState>()

  constructor(private readonly maxPollsPerTurn = PM_MAX_POLLS_PER_TURN) {}

  /** Drop one session's turn state (called on `agent/disposed`, release, or demotion). */
  clear(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  /** Drop every tracked session (called on `Sessions.dispose()`). */
  dispose(): void {
    this.sessions.clear()
  }

  /** Whether `sessionId` currently has an active turn tracked from `turn/start`, `tool/call`, or a guarded call. */
  isTurnActive(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.active === true
  }

  /** Feed `session/event` (`turn/start`, `turn/end`, `tool/call`, `tool/result`) to keep turn boundaries synchronized. */
  observe(sessionId: string, event: { readonly type: string; readonly data: unknown }): void {
    if (event.type === 'turn/start') {
      this.sessions.set(sessionId, createTurnState(turnOf(event.data)))
      return
    }
    if (event.type === 'turn/end') {
      this.sessions.delete(sessionId)
      return
    }
    if (event.type === 'tool/call') {
      const data = asRecord(event.data)
      const name = stringField(data, 'name')
      if (!name) return
      const turn = turnOf(data)
      const state = this.ensureActive(sessionId, turn)
      const kind = classifyPmTool(name, data?.arguments)
      if (kind === 'dispatch') state.dispatched = true
      const callId = stringField(data, 'callId')
      if (callId && !state.guardedCallIds.has(callId)) {
        state.pendingCalls.set(callId, {
          kind,
          ...kind === 'poll' ? { targetKey: pollTargetKey(name, data?.arguments) } : {},
        })
      }
      return
    }
    if (event.type === 'tool/result') {
      const state = this.sessions.get(sessionId)
      if (!state) return
      const data = asRecord(event.data)
      const message = asRecord(data?.message)
      const callId = stringField(message, 'callId') ?? stringField(data, 'callId')
      if (!callId) return
      const pending = state.pendingCalls.get(callId)
      state.pendingCalls.delete(callId)
      if (!pending || state.guardedCallIds.has(callId)) return
      if (message?.isError === true) return
      if (pending.kind === 'dispatch') {
        state.dispatched = true
      } else if (pending.kind === 'poll') {
        state.pollCount += 1
        if (pending.targetKey) state.seenPollTargets.add(pending.targetKey)
      }
    }
  }

  /** Evaluate one PM tool call inside `tools.guard` and update per-turn dispatch/poll state. */
  check(input: PmAntiPollCheckInput): PmAntiPollDecision {
    const kind = classifyPmTool(input.tool, input.args)
    const state = this.ensureActive(input.sessionId)
    const callId = typeof input.callId === 'string' && input.callId.trim() ? input.callId.trim() : undefined
    if (callId) {
      state.pendingCalls.delete(callId)
      state.guardedCallIds.add(callId)
    }
    if (kind === 'dispatch') {
      state.dispatched = true
      return { blocked: false }
    }
    if (kind !== 'poll') {
      return { blocked: false }
    }
    if (state.dispatched) {
      state.blockedCount += 1
      return {
        blocked: true,
        reason: 'post-dispatch-poll',
        message: postDispatchPollRefusal(input.tool),
        blockedCount: state.blockedCount,
      }
    }
    const target = pollTargetKey(input.tool, input.args)
    if (state.seenPollTargets.has(target)) {
      state.blockedCount += 1
      return {
        blocked: true,
        reason: 'duplicate-poll-target',
        message: duplicatePollTargetRefusal(input.tool),
        blockedCount: state.blockedCount,
      }
    }
    if (state.pollCount >= this.maxPollsPerTurn) {
      state.blockedCount += 1
      return {
        blocked: true,
        reason: 'poll-limit-exceeded',
        message: pollLimitExceededRefusal(input.tool, this.maxPollsPerTurn),
        blockedCount: state.blockedCount,
      }
    }
    state.pollCount += 1
    state.seenPollTargets.add(target)
    return { blocked: false }
  }

  private ensureActive(sessionId: string, turn?: number): PmTurnState {
    const existing = this.sessions.get(sessionId)
    if (existing) {
      if (turn !== undefined && existing.turn !== undefined && turn !== existing.turn) {
        const fresh = createTurnState(turn)
        this.sessions.set(sessionId, fresh)
        return fresh
      }
      if (turn !== undefined && existing.turn === undefined) existing.turn = turn
      existing.active = true
      return existing
    }
    const created = createTurnState(turn)
    this.sessions.set(sessionId, created)
    return created
  }
}
