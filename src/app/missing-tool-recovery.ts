/**
 * Bounded corrections (at most two consecutive) when a gateway drops an unknown tool call and ends the turn as ordinary text.
 * The runtime never sees a tool call, so `tools.guard` cannot answer; this queues those follow-ups instead.
 */
export const MAX_MISSING_TOOL_RECOVERIES = 2
/** Gateway replacement for a tool call this session cannot run. Matched whole, not as a substring. */
export const MISSING_TOOL_PLACEHOLDER = "(The model asked for a tool this session doesn't have.)"
const PLACEHOLDER_KEY = MISSING_TOOL_PLACEHOLDER.toLowerCase()

export type RecoveryRole = 'master' | 'superagent' | 'companion'
export type MissingToolRecoveryEffect =
  | { readonly kind: 'prompt'; readonly requestId: string; readonly text: string }
  | { readonly kind: 'give-up'; readonly sessionId: string; readonly seq: number }

/** Idempotent id of the correction for one assistant stop. The delivered message id is derived from this. */
export const missingToolRecoveryRequestId = (sessionId: string, seq: number): string => `missing-tool-recovery:${sessionId}:${seq}`

/** What the stopped session is told, by the tools that session is actually allowed to keep. */
export function missingToolRecoveryText(role: RecoveryRole): string {
  if (role === 'superagent') return 'Your previous turn stopped because you attempted to call a local tool (such as bash, grep, read, write, edit, glob, or skill) that this resident PM session does not have. Never call or test local file/shell/research tools. You have ONLY your org and group tools (such as superagent_team_message, superagent_team_read, superagent_team_report, and the owner-only group tools) plus 1ACP\'s coordinator tools: dispatch work with task_dispatch, read tasks with task_get or task_list, continue with task_continue, cancel with task_cancel, review with task_review, handle approvals with approval_list or approval_answer, and speak in a group with superagent_team_message. Continue handling the pending request now: dispatch the research or implementation with task_dispatch, or reply in the group with superagent_team_message.'
  if (role === 'master') return 'Your previous turn stopped because you attempted to call an execution tool that Bob does not have. Never call local file/shell/research tools. Use only your orchestrator_* and lead_team_* tools to route or dispatch work, and continue now.'
  return 'Your previous turn stopped because you attempted to call a tool that this read-only companion session does not have. Continue using only read-only tools or reply directly.'
}

interface RecoveryState {
  streak: number
  hitSeq?: number
  hitTurn?: number
  /** Assistant seqs already corrected or suppressed, so a replay does not send again. */
  done: Set<number>
  /** User-message ids of corrections we queued. Those must not clear the streak. */
  recoveryIds: Set<string>
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const ordinal = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** `stop` is the gateway placeholder alone. `normal` is any other visible text or a tool call. `other` changes nothing. */
function classifyAssistant(data: unknown): 'stop' | 'normal' | 'other' {
  const content = record(record(data)?.message)?.content
  if (!Array.isArray(content)) return 'other'
  let text = ''
  let tool = false
  for (const block of content) {
    const item = record(block)
    if (!item) continue
    if (item.type === 'tool-call' || item.type === 'toolCall') tool = true
    if (item.type === 'text' && typeof item.text === 'string') text += item.text
  }
  if (tool) return 'normal'
  const trimmed = text.trim()
  if (trimmed.toLowerCase() === PLACEHOLDER_KEY) return 'stop'
  return trimmed.length > 0 ? 'normal' : 'other'
}

function turnOf(data: unknown): number | undefined {
  const turn = record(data)?.turn
  return ordinal(turn) ? turn : undefined
}

/**
 * A person's message, or a plugin relay, may break a run of missing-tool stops.
 * Time context, skill bodies, compaction, and background notices are injected on every turn and must not.
 */
function externalUser(data: unknown): boolean {
  const source = record(record(data)?.source)
  if (source === undefined) return true
  if (source.kind === 'user') return true
  return source.kind === 'dsh-superagent' && source.form !== 'notice'
}

/**
 * Decides whether one session event should queue a missing-tool correction.
 * Callers skip workers, subagents, and a closing host's send; this still records a hit while open so the
 * decision stays on the following `turn/end`.
 */
export class MissingToolRecovery {
  private readonly sessions = new Map<string, RecoveryState>()
  constructor(private readonly messageIdFor: (requestId: string) => string) {}

  /** Drop one session's streak and replay set. `agent/disposed` calls this. */
  clear(sessionId: string): void { this.sessions.delete(sessionId) }
  /** Drop every session. `Sessions.dispose` calls this. */
  dispose(): void { this.sessions.clear() }

  observe(input: {
    sessionId: string
    role: RecoveryRole | undefined
    closing: boolean
    event: { readonly type: string; readonly seq: number; readonly data: unknown }
  }): MissingToolRecoveryEffect | undefined {
    if (!input.role || !ordinal(input.event.seq)) return undefined
    const state = this.state(input.sessionId, input.event.type)
    if (!state) return undefined
    const seq = input.event.seq
    if (input.event.type === 'turn/start') {
      const turn = turnOf(input.event.data)
      if (turn !== undefined && state.hitTurn !== undefined && turn !== state.hitTurn) {
        state.hitSeq = undefined
        state.hitTurn = undefined
      }
      return undefined
    }
    if (input.event.type === 'assistant/message') return this.assistant(state, seq, input.event.data)
    if (input.event.type === 'tool/result') { this.reset(state); return undefined }
    if (input.event.type === 'user/message') return this.user(state, input.event.data)
    if (input.event.type !== 'turn/end' || state.hitSeq === undefined) return undefined
    return this.finish(input.sessionId, input.role, input.closing, state, input.event.data)
  }

  private state(sessionId: string, type: string): RecoveryState | undefined {
    const existing = this.sessions.get(sessionId)
    if (existing) return existing
    if (type !== 'assistant/message') return undefined
    const created: RecoveryState = { streak: 0, done: new Set(), recoveryIds: new Set() }
    this.sessions.set(sessionId, created)
    return created
  }

  private assistant(state: RecoveryState, seq: number, data: unknown): undefined {
    const kind = classifyAssistant(data)
    if (kind === 'other') return undefined
    if (kind === 'normal') { this.reset(state); return undefined }
    state.hitSeq = seq
    const turn = turnOf(data)
    if (turn !== undefined) state.hitTurn = turn
    return undefined
  }

  private user(state: RecoveryState, data: unknown): undefined {
    const id = record(data)?.id
    if (typeof id === 'string' && state.recoveryIds.has(id)) return undefined
    if (!externalUser(data)) return undefined
    state.streak = 0
    return undefined
  }

  private finish(sessionId: string, role: RecoveryRole, closing: boolean, state: RecoveryState, data: unknown): MissingToolRecoveryEffect | undefined {
    const turn = turnOf(data)
    if (state.hitTurn !== undefined && turn !== undefined && turn !== state.hitTurn) {
      if (turn > state.hitTurn) this.forgetHit(state)
      return undefined
    }
    const hit = state.hitSeq!
    this.forgetHit(state)
    const kind = record(record(data)?.reason)?.kind
    // Only a normal completion is the gateway's silent stop. error, blocked, max-tokens, interrupted, and forked are not.
    if ((kind !== undefined && kind !== 'completed') || closing || state.done.has(hit)) return undefined
    state.done.add(hit)
    if (state.streak >= MAX_MISSING_TOOL_RECOVERIES) return { kind: 'give-up', sessionId, seq: hit }
    const requestId = missingToolRecoveryRequestId(sessionId, hit)
    state.recoveryIds.add(this.messageIdFor(requestId))
    state.streak += 1
    return { kind: 'prompt', requestId, text: missingToolRecoveryText(role) }
  }

  private reset(state: RecoveryState): void {
    state.streak = 0
    this.forgetHit(state)
  }

  private forgetHit(state: RecoveryState): void {
    state.hitSeq = undefined
    state.hitTurn = undefined
  }
}
