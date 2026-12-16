/**
 * Generic event-driven trigger dispatcher for resident superagents (typically `roleKind: 'companion'` or governance
 * specialists). Normalizes 1ACP Workbench SSE events and Engine domain events into declarative `ResidentTriggerEvent`s,
 * matches scope (`parent` / `workspace` / `all`), applies `(targetSessionId, ruleId, eventKey)` idempotency and
 * per-rule cooldown throttling, and delivers structured prompts asynchronously via `'queue'` mode only (never `'steer'`).
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, sep } from 'node:path'
import {
  ALICE_ID,
  UserError,
  buildWorkspaceTree,
  isRootSuperagent,
  key,
  sessionIdOfSuperagent,
  superagentActive,
  superagentLayerOf,
  superagentResident,
  type DomainEvent,
  type ResidentTriggerAction,
  type ResidentTriggerEvent,
  type ResidentTriggerRule,
  type Superagent,
  type Ticket,
} from '../core/index.ts'
import { canonicalWorkspacePath } from '../infra/workspace-path.ts'
import { SseParser } from './sse.ts'
import type { WorkbenchClient } from './workbench-client.ts'

/** Default per-(targetSessionId, ruleId) cooldown in milliseconds when a rule does not specify one. */
export const DEFAULT_TRIGGER_COOLDOWN_MS = 60_000
/** Maximum number of recent trigger log entries retained in memory. */
export const MAX_TRIGGER_LOGS = 200
/** Maximum number of `(targetSessionId, ruleId, eventKey)` deduplication keys retained in memory. */
const MAX_DEDUP_KEYS = 2000
const WATCH_BACKOFF_MIN_MS = 2_000
const WATCH_BACKOFF_MAX_MS = 30_000

const SSE_BACKED_EVENTS = new Set<ResidentTriggerEvent>([
  'task.dispatch_requested',
  'task.completed',
  'task.failed',
  'approval.decided',
  'review.completed',
])

/** Normalized event fed into `ResidentTriggerDispatcher` from Workbench SSE, Engine domain events, cron, or manual triggers. */
export interface NormalizedResidentEvent {
  readonly event: ResidentTriggerEvent
  /** Stable deduplication key scoped per `(targetSessionId, ruleId, eventKey)`. */
  readonly eventKey: string
  /** Session that originated or owns the event (e.g. a PM's `originSessionId`). */
  readonly originSessionId?: string
  /** Ancestor origin sessions for multi-hop delegated jobs. */
  readonly ancestorOriginSessionIds?: readonly string[]
  /** Workspace path associated with the event, when known. */
  readonly cwd?: string
  readonly taskId?: string
  readonly jobId?: string
  readonly traceId?: string
  readonly requestId?: string
  readonly ticketId?: string
  readonly summary?: string
  readonly status?: string
  readonly verdict?: string
  readonly outcome?: string
  readonly context?: Record<string, unknown>
}

/** Input for an explicit operator/PM manual wakeup (`POST sessions/:sessionId/trigger`). */
export interface ManualTriggerInput {
  action: ResidentTriggerAction
  context?: Record<string, unknown>
  prompt?: string
}

/** Receipt returned by `triggerManual`. */
export interface ManualTriggerResult {
  ok: true
  triggerId: string
  targetSuperagentId: string
  targetSessionId: string
  action: ResidentTriggerAction
  mode: 'queue'
  at: string
}

/** Bounded audit entry recorded for every matched or manually invoked trigger attempt. */
export interface TriggerLogEntry {
  readonly id: string
  readonly at: string
  readonly targetSuperagentId: string
  readonly targetSessionId: string
  readonly ruleId: string
  readonly event: ResidentTriggerEvent
  readonly action: ResidentTriggerAction
  readonly eventKey: string
  readonly status: 'delivered' | 'deduped' | 'throttled' | 'error'
  readonly error?: string
}

/** Host dependencies of `ResidentTriggerDispatcher`. */
export interface ResidentTriggerHost {
  superagents(): readonly Superagent[]
  tickets?: { get(id: string): Ticket | undefined }
  sessions: {
    prompt(sessionId: string, requestId: string, text: string, mode: 'queue'): Promise<void>
  }
  /** Optional 1ACP Workbench client for watching SSE events when enabled trigger rules exist. */
  workbench?: Pick<WorkbenchClient, 'openEventStream'>
  /** Optional root home directory used when resolving workspace-tree fallback parents. */
  rootHome?: string
  /** Wall-clock milliseconds, injectable for deterministic cooldown tests. */
  nowMs?: () => number
  paused?: () => boolean
  closing?: () => boolean
  warn?: (message: string) => void
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function stringList(value: unknown): string[] {
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  if (!Array.isArray(value)) return []
  return value.flatMap(item => typeof item === 'string' && item.trim() ? [item.trim()] : [])
}

function canonicalAbsolute(cwd: string | undefined): string | undefined {
  const raw = cwd?.trim()
  if (!raw || !isAbsolute(raw)) return undefined
  const canonical = canonicalWorkspacePath(raw)
  return isAbsolute(canonical) ? canonical : undefined
}

function sameOrInsideWorkspace(eventCwd: string, residentCwd: string): boolean {
  if (eventCwd === residentCwd) return true
  if (residentCwd === sep) return eventCwd.startsWith(sep)
  const prefix = residentCwd.endsWith(sep) ? residentCwd : residentCwd + sep
  return eventCwd.startsWith(prefix)
}

/**
 * Normalize one 1ACP Workbench SSE event (`task_updated`, `approval_*`, `process_request_resolved`,
 * `workspace_decision`, `review_completed`) into zero or more `NormalizedResidentEvent`s.
 */
export function normalizeWorkbenchEvent(name: string | undefined, data: string): NormalizedResidentEvent[] {
  if (!name?.trim() || !data.trim()) return []
  let parsed: unknown
  try { parsed = JSON.parse(data) as unknown } catch { return [] }
  const outer = asRecord(parsed)
  if (!outer) return []
  const task = asRecord(outer.task)
  const request = asRecord(outer.request)
  const decision = asRecord(outer.decision)
  const rows = [outer, task, request, decision].filter((item): item is Record<string, unknown> => !!item)
  const pick = (...fields: string[]): string | undefined => {
    for (const row of rows) {
      for (const field of fields) {
        const value = firstString(row[field])
        if (value) return value
      }
    }
    return undefined
  }
  const ancestors = [...new Set(rows.flatMap(row => [
    ...stringList(row.ancestorOriginSessionIds),
    ...stringList(row.ancestor_origin_session_ids),
  ]))]
  const originSessionId = pick('originSessionId', 'origin_session_id')
  const jobId = pick('jobId', 'job_id', 'sourceJobId', 'source_job_id')
  const taskId = pick('taskId', 'task_id', 'atomicTaskId', 'atomic_task_id') ?? jobId
  const traceId = pick('traceId', 'trace_id', 'caseId', 'case_id')
  const requestId = pick('requestId', 'request_id', 'approvalId', 'approval_id')
  const cwd = pick('cwd', 'workspaceCwd', 'workspace_cwd', 'directory')
  const summary = pick('resultSummary', 'result_summary', 'summary', 'title', 'note')
  const base = {
    ...originSessionId ? { originSessionId } : {},
    ...ancestors.length ? { ancestorOriginSessionIds: ancestors } : {},
    ...cwd ? { cwd } : {},
    ...taskId ? { taskId } : {},
    ...jobId ? { jobId } : {},
    ...traceId ? { traceId } : {},
    ...requestId ? { requestId } : {},
    ...summary ? { summary } : {},
  }

  const events: NormalizedResidentEvent[] = []
  if (name === 'task_updated') {
    const status = pick('executionStatus', 'execution_status', 'status')?.toLowerCase()
    const reviewStatus = pick('reviewStatus', 'review_status', 'reviewVerdict', 'review_verdict', 'verdict')?.toLowerCase()
    const rev = pick('resultRevision', 'result_revision', 'attemptId', 'attempt_id', 'updatedAt', 'updated_at') ?? ''
    const idToken = jobId ?? taskId ?? 'unknown'
    if (reviewStatus && ['accepted', 'changes_requested', 'rejected', 'stopped'].includes(reviewStatus)) {
      events.push({
        ...base,
        event: 'review.completed',
        eventKey: `review:${idToken}:${reviewStatus}:${rev}`,
        verdict: reviewStatus,
        ...status ? { status } : {},
      })
    }
    if (status && ['submitted', 'queued', 'not_started', 'dispatch_requested'].includes(status)) {
      events.push({
        ...base,
        event: 'task.dispatch_requested',
        eventKey: `dispatch:${idToken}:${status}`,
        status,
      })
    } else if (status && ['completed', 'accepted'].includes(status)) {
      events.push({
        ...base,
        event: 'task.completed',
        eventKey: `completed:${idToken}:${rev || 'done'}`,
        status,
      })
    } else if (status && ['failed', 'rejected', 'error'].includes(status)) {
      events.push({
        ...base,
        event: 'task.failed',
        eventKey: `failed:${idToken}:${rev || 'fail'}`,
        status,
      })
    }
    return events
  }

  if (name === 'review_completed') {
    const verdict = pick('verdict', 'reviewStatus', 'review_status', 'status') ?? 'completed'
    const idToken = jobId ?? taskId ?? 'unknown'
    events.push({
      ...base,
      event: 'review.completed',
      eventKey: `review:${idToken}:${verdict}:${pick('reviewedAt', 'reviewed_at', 'updatedAt') ?? ''}`,
      verdict,
    })
    return events
  }

  if (name === 'approval_decided' || name === 'approval_resolved' || name === 'process_request_resolved'
    || name.startsWith('approval_')) {
    const outcome = pick('outcome', 'decision', 'verdict', 'status')?.toLowerCase()
    // Ignore open/pending approval creations unless a decision outcome is present.
    if (name.startsWith('approval_') && name !== 'approval_decided' && name !== 'approval_resolved'
      && (!outcome || ['open', 'pending', 'requested'].includes(outcome))) {
      return []
    }
    const idToken = requestId ?? jobId ?? 'unknown'
    events.push({
      ...base,
      event: 'approval.decided',
      eventKey: `approval:${idToken}:${outcome ?? 'decided'}`,
      ...outcome ? { outcome } : {},
    })
    return events
  }

  if (name === 'workspace_decision') {
    const choice = pick('choice', 'decision')
    const status = pick('status')?.toLowerCase()
    if (!choice && status !== 'decided') return []
    const decisionId = pick('decisionId', 'decision_id', 'id') ?? cwd ?? 'unknown'
    events.push({
      ...base,
      event: 'approval.decided',
      eventKey: `workspace-decision:${decisionId}:${choice ?? status ?? 'decided'}`,
      outcome: choice ?? status ?? 'decided',
    })
    return events
  }

  return []
}

/** Normalize an Engine `DomainEvent` into zero or more `NormalizedResidentEvent`s. */
export function normalizeDomainEvent(
  event: DomainEvent,
  context: {
    tickets?: { get(id: string): Ticket | undefined }
    superagents(): readonly Superagent[]
  },
): NormalizedResidentEvent[] {
  const resolveOrigin = (ticket: Ticket | undefined): { originSessionId?: string; cwd?: string } => {
    if (!ticket) return {}
    const list = context.superagents()
    let originSessionId: string | undefined
    const basis = ticket.mandate.basis
    if (basis.via === 'team' && basis.delegator) {
      const delegator = list.find(member => member.id === basis.delegator)
      originSessionId = delegator ? sessionIdOfSuperagent(delegator) : basis.delegator
    } else {
      const root = list.find(member => isRootSuperagent(member))
      originSessionId = root ? sessionIdOfSuperagent(root) : undefined
    }
    const cwd = (basis.via === 'team' ? basis.a2a?.cwd : undefined)
      ?? ticket.execution?.directory
    return { ...originSessionId ? { originSessionId } : {}, ...cwd ? { cwd } : {} }
  }

  if (event.type === 'ticket.created') {
    const ticket = context.tickets?.get(event.data.ticketId)
    const origin = resolveOrigin(ticket)
    return [{
      event: 'task.dispatch_requested',
      eventKey: `ticket-created:${event.data.ticketId}`,
      ticketId: event.data.ticketId,
      taskId: event.data.ticketId,
      ...origin,
      ...ticket?.title ? { summary: ticket.title } : {},
    }]
  }

  if (event.type === 'ticket.ended') {
    const ticket = context.tickets?.get(event.data.ticketId)
    const origin = resolveOrigin(ticket)
    if (event.data.outcome === 'completed' || event.data.outcome === 'merged') {
      return [{
        event: 'task.completed',
        eventKey: `ticket-ended:${event.data.ticketId}:${event.data.outcome}`,
        ticketId: event.data.ticketId,
        taskId: event.data.ticketId,
        status: event.data.outcome,
        ...origin,
        ...ticket?.title ? { summary: ticket.title } : {},
      }]
    }
    return []
  }

  if (event.type === 'assignment.ended') {
    const ticket = context.tickets?.get(event.data.ticketId)
    const assignment = ticket?.assignments.find(item => item.id === event.data.assignmentId)
    const reportState = assignment?.report?.state
    if (reportState !== 'failed' && reportState !== 'ready') return []
    const origin = resolveOrigin(ticket)
    const jobId = assignment?.delegation?.job_id
    return [{
      event: reportState === 'failed' ? 'task.failed' : 'task.completed',
      eventKey: `assignment-${reportState}:${event.data.ticketId}:${event.data.assignmentId}`,
      ticketId: event.data.ticketId,
      taskId: event.data.ticketId,
      ...jobId ? { jobId } : {},
      status: reportState,
      ...origin,
      summary: assignment?.report?.summary ?? ticket?.title,
    }]
  }

  return []
}

function actionGuidance(action: ResidentTriggerAction): string {
  switch (action) {
    case 'assist_dispatch':
      return 'Action goal (assist_dispatch): review task scope, risks, decomposition, and candidate templates to assist your parent PM without interrupting their active turn.'
    case 'distill_skill':
      return 'Action goal (distill_skill): inspect the completed execution and distill reusable workflow steps, exemplars, or skill refinements.'
    case 'distill_rule':
      return 'Action goal (distill_rule): analyze the failure or decision outcome and draft concise norm/guardrail improvements for human review.'
    case 'custom':
      return 'Action goal (custom): handle the structured trigger context asynchronously.'
  }
}

function buildTriggerPrompt(input: {
  ruleId: string
  event: ResidentTriggerEvent
  action: ResidentTriggerAction
  targetSessionId: string
  parentSessionId?: string
  normalized: NormalizedResidentEvent
  rulePrompt?: string
}): string {
  const payload: Record<string, unknown> = {
    event: input.event,
    action: input.action,
    rule_id: input.ruleId,
    event_key: input.normalized.eventKey,
    target_session_id: input.targetSessionId,
    ...input.parentSessionId ? { parent_session_id: input.parentSessionId } : {},
    ...input.normalized.originSessionId ? { origin_session_id: input.normalized.originSessionId } : {},
    ...input.normalized.taskId ? { task_id: input.normalized.taskId } : {},
    ...input.normalized.jobId ? { job_id: input.normalized.jobId } : {},
    ...input.normalized.traceId ? { trace_id: input.normalized.traceId } : {},
    ...input.normalized.ticketId ? { ticket_id: input.normalized.ticketId } : {},
    ...input.normalized.requestId ? { request_id: input.normalized.requestId } : {},
    ...input.normalized.cwd ? { cwd: input.normalized.cwd } : {},
    ...input.normalized.status ? { status: input.normalized.status } : {},
    ...input.normalized.verdict ? { verdict: input.normalized.verdict } : {},
    ...input.normalized.outcome ? { outcome: input.normalized.outcome } : {},
    ...input.normalized.summary ? { summary: input.normalized.summary } : {},
    ...input.normalized.context ? { context: input.normalized.context } : {},
  }
  const lines = [
    `[resident-trigger] event=${input.event} action=${input.action} rule=${input.ruleId}`,
    actionGuidance(input.action),
    ...input.rulePrompt?.trim() ? [`Instruction: ${input.rulePrompt.trim()}`] : [],
    'Context:',
    JSON.stringify(payload, null, 2),
  ]
  return lines.join('\n')
}

/**
 * Dispatches normalized 1ACP Workbench SSE events, Engine domain events, cron ticks, and manual wakeups
 * to resident superagents with declarative `triggers`, enforcing scope matching, idempotency, cooldown
 * throttling, bounded observability logs, and strictly `'queue'` delivery (never `'steer'`).
 */
export class ResidentTriggerDispatcher {
  private readonly seenKeys = new Map<string, number>()
  private readonly lastFired = new Map<string, number>()
  private readonly logs: TriggerLogEntry[] = []
  private watchController?: AbortController
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private reconnectWake?: () => void
  private started = false
  private disposed = false

  constructor(private readonly host: ResidentTriggerHost) {}

  private nowMs(): number { return this.host.nowMs?.() ?? Date.now() }
  private nowIso(): string { return new Date(this.nowMs()).toISOString() }

  /** Start watching Workbench SSE events whenever any active resident has enabled SSE-backed trigger rules. */
  start(): void {
    if (this.disposed) return
    this.started = true
    this.syncWatch()
  }

  /** Re-evaluate whether the Workbench SSE watcher should be active after roster/trigger changes. */
  syncWatch(): void {
    if (!this.started || this.disposed) return
    if (this.shouldWatch()) this.ensureWatching()
    else this.stopWatching()
  }

  /** Stop watching SSE streams and release timers cleanly during shutdown. */
  dispose(): void {
    this.disposed = true
    this.started = false
    this.stopWatching()
  }

  /** Recent trigger delivery / dedup / throttle log entries, newest first. */
  recentLogs(options?: { sessionId?: string; limit?: number }): TriggerLogEntry[] {
    const limit = Math.max(1, Math.min(MAX_TRIGGER_LOGS, Math.floor(options?.limit ?? 50)))
    const filter = options?.sessionId?.trim()
    const matched = filter
      ? this.logs.filter(entry => entry.targetSessionId === filter || entry.targetSuperagentId === filter)
      : this.logs
    return matched.slice(-limit).reverse()
  }

  /** Process one raw Workbench SSE frame (`event` name + `data` JSON string). */
  async handleWorkbenchEvent(name: string | undefined, data: string): Promise<TriggerLogEntry[]> {
    const normalized = normalizeWorkbenchEvent(name, data)
    const results: TriggerLogEntry[] = []
    for (const item of normalized) results.push(...await this.dispatch(item))
    return results
  }

  /** Process one Engine `DomainEvent`. */
  async handleDomainEvent(event: DomainEvent): Promise<TriggerLogEntry[]> {
    const normalized = normalizeDomainEvent(event, {
      tickets: this.host.tickets,
      superagents: () => this.host.superagents(),
    })
    const results: TriggerLogEntry[] = []
    for (const item of normalized) results.push(...await this.dispatch(item))
    return results
  }

  /**
   * Dispatch a normalized event to every active resident with an enabled matching rule.
   * Applies scope matching, `(targetSessionId, ruleId, eventKey)` idempotency, `(targetSessionId, ruleId)`
   * cooldown throttling, and asynchronous `'queue'` delivery.
   */
  async dispatch(event: NormalizedResidentEvent): Promise<TriggerLogEntry[]> {
    if (this.disposed || this.host.closing?.()) return []
    const roster = this.host.superagents()
    const activeResidents = roster.filter(member =>
      superagentResident(member) && superagentActive(member) && member.status !== 'archived')
    const results: TriggerLogEntry[] = []

    for (const member of activeResidents) {
      const rules = member.triggers
      if (!rules?.length) continue
      const targetSessionId = sessionIdOfSuperagent(member)
      const parent = this.effectiveParentOf(member, activeResidents, roster)
      const parentSessionId = parent ? sessionIdOfSuperagent(parent) : undefined

      for (const rule of rules) {
        if (!rule.enabled || rule.event !== event.event) continue
        if (!this.matchesScope(member, rule, event, parent, activeResidents)) continue

        const dedupKey = `${targetSessionId}\0${rule.id}\0${event.eventKey}`
        if (this.seenKeys.has(dedupKey)) {
          results.push(this.recordLog({
            targetSuperagentId: member.id,
            targetSessionId,
            ruleId: rule.id,
            event: event.event,
            action: rule.action,
            eventKey: event.eventKey,
            status: 'deduped',
          }))
          continue
        }

        const cooldownKey = `${targetSessionId}\0${rule.id}`
        const cooldownMs = rule.cooldownMs ?? DEFAULT_TRIGGER_COOLDOWN_MS
        const now = this.nowMs()
        const last = this.lastFired.get(cooldownKey)
        if (cooldownMs > 0 && last !== undefined && now - last < cooldownMs) {
          results.push(this.recordLog({
            targetSuperagentId: member.id,
            targetSessionId,
            ruleId: rule.id,
            event: event.event,
            action: rule.action,
            eventKey: event.eventKey,
            status: 'throttled',
          }))
          continue
        }

        // Reserve dedup and cooldown before awaiting I/O so burst events cannot double-fire.
        this.rememberDedup(dedupKey, now)
        this.lastFired.set(cooldownKey, now)

        const requestId = key('resident-trigger', targetSessionId, rule.id, event.eventKey)
        const promptText = buildTriggerPrompt({
          ruleId: rule.id,
          event: event.event,
          action: rule.action,
          targetSessionId,
          parentSessionId,
          normalized: event,
          rulePrompt: rule.prompt,
        })
        try {
          await this.host.sessions.prompt(targetSessionId, requestId, promptText, 'queue')
          results.push(this.recordLog({
            targetSuperagentId: member.id,
            targetSessionId,
            ruleId: rule.id,
            event: event.event,
            action: rule.action,
            eventKey: event.eventKey,
            status: 'delivered',
          }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.host.warn?.(`dsh-superagent resident trigger delivery failed for ${targetSessionId} (${rule.id}): ${message}`)
          results.push(this.recordLog({
            targetSuperagentId: member.id,
            targetSessionId,
            ruleId: rule.id,
            event: event.event,
            action: rule.action,
            eventKey: event.eventKey,
            status: 'error',
            error: message,
          }))
        }
      }
    }
    return results
  }

  /**
   * Explicitly wake a resident superagent on demand (`POST sessions/:sessionId/trigger`).
   * Always delivers asynchronously via `'queue'` mode so an active turn is never interrupted.
   */
  async triggerManual(sessionIdOrId: string, input: ManualTriggerInput): Promise<ManualTriggerResult> {
    const ref = sessionIdOrId.trim()
    const roster = this.host.superagents()
    const member = roster.find(item =>
      item.role !== 'human' && (item.id === ref || sessionIdOfSuperagent(item) === ref || item.legacyId === ref))
    if (!member) throw new UserError('unknownSuperagent', { superagent: ref })
    if (!superagentResident(member) || !superagentActive(member) || member.status === 'archived') {
      throw new UserError('superagentDisabled', { superagent: member.id })
    }
    const targetSessionId = sessionIdOfSuperagent(member)
    const activeResidents = roster.filter(item =>
      superagentResident(item) && superagentActive(item) && item.status !== 'archived')
    const parent = this.effectiveParentOf(member, activeResidents, roster)
    const triggerId = `manual-${randomUUID()}`
    const normalized: NormalizedResidentEvent = {
      event: 'manual',
      eventKey: triggerId,
      ...member.directory ? { cwd: member.directory } : {},
      ...input.context ? { context: input.context } : {},
    }
    const promptText = buildTriggerPrompt({
      ruleId: 'manual',
      event: 'manual',
      action: input.action,
      targetSessionId,
      parentSessionId: parent ? sessionIdOfSuperagent(parent) : undefined,
      normalized,
      rulePrompt: input.prompt,
    })
    const requestId = key('resident-trigger-manual', targetSessionId, triggerId)
    await this.host.sessions.prompt(targetSessionId, requestId, promptText, 'queue')
    const entry = this.recordLog({
      targetSuperagentId: member.id,
      targetSessionId,
      ruleId: 'manual',
      event: 'manual',
      action: input.action,
      eventKey: triggerId,
      status: 'delivered',
    })
    return {
      ok: true,
      triggerId: entry.id,
      targetSuperagentId: member.id,
      targetSessionId,
      action: input.action,
      mode: 'queue',
      at: entry.at,
    }
  }

  /** Resolve a resident's effective parent: explicit `parentSessionId` first, then same-cwd PM, else workspace tree parent. */
  private effectiveParentOf(
    member: Superagent,
    activeResidents: readonly Superagent[],
    allRoster: readonly Superagent[],
  ): Superagent | undefined {
    const explicit = member.parentSessionId?.trim()
    if (explicit) {
      const target = activeResidents.find(other =>
        other.id !== member.id && (other.id === explicit || sessionIdOfSuperagent(other) === explicit))
      if (target) return target
    }
    const memberCwd = canonicalAbsolute(member.directory)
    if (memberCwd && superagentLayerOf(member) === 'specialist') {
      const sameCwdPm = activeResidents.find(other =>
        other.id !== member.id && superagentLayerOf(other) === 'pm' && canonicalAbsolute(other.directory) === memberCwd)
      if (sameCwdPm) return sameCwdPm
    }
    const root = allRoster.find(other => isRootSuperagent(other))
    const rootId = root?.id ?? ALICE_ID
    const rootHome = this.host.rootHome ?? root?.sessionCapabilities?.homeCwd ?? '.'
    const tree = buildWorkspaceTree(
      activeResidents.filter(other => !isRootSuperagent(other)).map(other => ({
        id: other.id,
        name: other.name,
        directory: other.directory,
        layer: superagentLayerOf(other),
        roleKind: other.roleKind,
        parentSessionId: other.parentSessionId,
        sessionId: sessionIdOfSuperagent(other),
        status: other.status,
      })),
      rootHome,
      root?.name ?? 'Alice',
      rootId,
    )
    const node = tree.nodes.find(item => item.id === member.id)
    if (!node?.parentId) return undefined
    return activeResidents.find(other => other.id === node.parentId) ?? (node.parentId === root?.id ? root : undefined)
  }

  /** Match `scope: 'parent' | 'workspace' | 'all'` (default `'parent'`), never self-triggering on the resident's own events. */
  private matchesScope(
    member: Superagent,
    rule: ResidentTriggerRule,
    event: NormalizedResidentEvent,
    parent: Superagent | undefined,
    activeResidents: readonly Superagent[],
  ): boolean {
    if (event.event === 'manual' || event.event === 'schedule.cron') return true
    const targetSessionId = sessionIdOfSuperagent(member)
    if (event.originSessionId && (event.originSessionId === targetSessionId || event.originSessionId === member.id)) {
      return false
    }
    const scope = rule.scope ?? 'parent'
    if (scope === 'all') return true

    const eventOrigins = new Set<string>([
      ...event.originSessionId ? [event.originSessionId] : [],
      ...(event.ancestorOriginSessionIds ?? []),
    ])
    const eventCwd = canonicalAbsolute(event.cwd)

    if (scope === 'workspace') {
      const memberCwd = canonicalAbsolute(member.directory)
      if (!memberCwd) return false
      if (eventCwd && sameOrInsideWorkspace(eventCwd, memberCwd)) return true
      if (eventOrigins.size > 0) {
        return activeResidents.some(other =>
          (eventOrigins.has(other.id) || eventOrigins.has(sessionIdOfSuperagent(other)))
          && canonicalAbsolute(other.directory) === memberCwd)
      }
      return false
    }

    // Default `scope: 'parent'`: match events originating from or owned by the effective parent.
    if (!parent) return false
    const parentRefs = new Set<string>([parent.id, sessionIdOfSuperagent(parent)])
    for (const origin of eventOrigins) {
      if (parentRefs.has(origin)) return true
    }
    // Events with only a workspace path (e.g. `workspace_decision`) match when they belong to the parent PM's workspace.
    if (eventOrigins.size === 0 && eventCwd) {
      const parentCwd = canonicalAbsolute(parent.directory)
      if (parentCwd && sameOrInsideWorkspace(eventCwd, parentCwd)) return true
    }
    return false
  }

  private rememberDedup(dedupKey: string, atMs: number): void {
    this.seenKeys.set(dedupKey, atMs)
    if (this.seenKeys.size <= MAX_DEDUP_KEYS) return
    const oldest = this.seenKeys.keys().next().value
    if (oldest !== undefined) this.seenKeys.delete(oldest)
  }

  private recordLog(entry: Omit<TriggerLogEntry, 'id' | 'at'>): TriggerLogEntry {
    const full: TriggerLogEntry = { id: `trig-${randomUUID()}`, at: this.nowIso(), ...entry }
    this.logs.push(full)
    if (this.logs.length > MAX_TRIGGER_LOGS) this.logs.splice(0, this.logs.length - MAX_TRIGGER_LOGS)
    return full
  }

  private shouldWatch(): boolean {
    if (!this.host.workbench || this.disposed || this.host.closing?.() || this.host.paused?.()) return false
    return this.host.superagents().some(member =>
      superagentResident(member) && superagentActive(member) && member.status !== 'archived'
      && member.triggers?.some(rule => rule.enabled && SSE_BACKED_EVENTS.has(rule.event)))
  }

  private ensureWatching(): void {
    if (this.watchController || !this.shouldWatch()) return
    const controller = new AbortController()
    this.watchController = controller
    void this.watch(controller).catch(() => {})
      .finally(() => { if (this.watchController === controller) this.watchController = undefined })
  }

  private stopWatching(): void {
    const controller = this.watchController
    this.watchController = undefined
    const wake = this.reconnectWake
    this.reconnectWake = undefined
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined }
    wake?.()
    controller?.abort()
  }

  private async watch(controller: AbortController): Promise<void> {
    let delay = WATCH_BACKOFF_MIN_MS
    while (!controller.signal.aborted && this.shouldWatch()) {
      try {
        const upstream = await this.host.workbench!.openEventStream({ includeSnapshot: false }, { signal: controller.signal })
        if (!upstream.ok || !upstream.body) throw new Error(`Workbench SSE failed (${upstream.status})`)
        if (await this.readStream(upstream.body, controller.signal)) delay = WATCH_BACKOFF_MIN_MS
      } catch {
        // Stream dropped or unreachable; reconnect with bounded backoff while active rules still exist.
      }
      if (controller.signal.aborted || !this.shouldWatch()) return
      await this.sleep(delay)
      delay = Math.min(delay * 2, WATCH_BACKOFF_MAX_MS)
    }
  }

  private async readStream(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<boolean> {
    const parser = new SseParser()
    const reader = body.getReader()
    let sawFrame = false
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        for (const frame of parser.push(value)) {
          sawFrame = true
          await this.handleWorkbenchEvent(frame.event, frame.data)
        }
        if (signal.aborted) break
      }
      if (!signal.aborted) {
        for (const frame of parser.flush()) {
          sawFrame = true
          await this.handleWorkbenchEvent(frame.event, frame.data)
        }
      }
      return sawFrame
    } finally {
      reader.releaseLock()
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      this.reconnectWake = resolve
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined
        this.reconnectWake = undefined
        resolve()
      }, ms)
      this.reconnectTimer.unref?.()
    })
  }
}
