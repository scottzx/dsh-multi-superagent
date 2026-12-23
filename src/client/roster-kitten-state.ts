import type {
  A2ATaskSignal,
  A2AWorkerSignal,
  ResolvedNativeStatus,
  SessionStatusEntry,
} from './session-status-dot.tsx'

/** v4 Layer 1 — Container shell (`plain` = shell-less bare node, `closed` / `open` = emerald + porcelain folder). */
export type RosterKittenShell = 'plain' | 'closed' | 'open'

/** v4 Layer 2 — Main session state (1 sleepy kitten + 4 crisp icons). */
export type RosterKittenMainState = 'idle' | 'running' | 'warning' | 'error' | 'unread'

/** v4 Layer 3 — Subtask aggregate status bar (priority: `error > warning > running > unread > idle`). */
export type RosterKittenSubState = 'idle' | 'running' | 'warning' | 'error' | 'unread'

export const ROSTER_KITTEN_SHELLS: readonly RosterKittenShell[] = ['plain', 'closed', 'open']
export const ROSTER_KITTEN_MAIN_STATES: readonly RosterKittenMainState[] = ['idle', 'running', 'warning', 'error', 'unread']
export const ROSTER_KITTEN_SUB_STATES: readonly RosterKittenSubState[] = ['idle', 'running', 'warning', 'error', 'unread']

export interface RosterKittenVisual {
  shell: RosterKittenShell
  main: RosterKittenMainState
  sub: RosterKittenSubState
  /** Decoupled top-right emerald 4-point star glint for concurrent unread signals. */
  hasUnread: boolean
}

export interface RosterKittenVisualOptions {
  shell?: RosterKittenShell
  /** Resolved native DSH status for the parent session. */
  parent?: ResolvedNativeStatus
  /** True only when this session's own turn is running, not merely its children. */
  parentRunning?: boolean
  /** Raw session status entry (preserves `completionUnread` / `completionFailed` when masked by running children). */
  entry?: SessionStatusEntry
  /** Count of currently running native DSH child subagents for this session. */
  runningSubagentCount?: number
  /** Resolved A2A subtask status fallback when raw `workers` / `tasks` are omitted. */
  a2a?: ResolvedNativeStatus
  /** Raw roster workers for v4 subtask bar aggregation (`error > warning > running > unread > idle`). */
  workers?: readonly A2AWorkerSignal[]
  /** Raw live Workbench tasks for v4 subtask bar aggregation (`error > warning > running > unread > idle`). */
  tasks?: readonly A2ATaskSignal[]
  /** True only when an explicit user-addressed room message is unread for this entry. */
  explicitUnread?: boolean
  /** Optional explicit override for the decoupled concurrent unread micro-indicator. */
  hasUnread?: boolean
}

const A2A_TERMINAL = new Set(['completed', 'ended', 'done', 'merged', 'closed', 'dropped', 'cancelled', 'canceled'])
const A2A_WORKER_WARNING = new Set(['queued', 'review', 'answer', 'delivery'])
const A2A_TASK_WARNING = new Set(['answer', 'review', 'waiting_for_user', 'input_required', 'awaiting_options'])

/** v4 SPEC §1.3 strict priority: error > warning > running > unread > idle. */
const SUB_PRIORITY: Record<RosterKittenSubState, number> = {
  error: 4,
  warning: 3,
  running: 2,
  unread: 1,
  idle: 0,
}

function higherSub(current: RosterKittenSubState, candidate: RosterKittenSubState): RosterKittenSubState {
  return SUB_PRIORITY[candidate] > SUB_PRIORITY[current] ? candidate : current
}

function workerSubState(worker: A2AWorkerSignal): RosterKittenSubState | undefined {
  if (worker.archived) return undefined
  if (worker.executor !== 'a2a' && !worker.jobId) return undefined
  const stage = worker.stage ?? ''
  if (stage === 'failed' || stage === 'blocked') return 'error'
  if (worker.hasPendingQuestion || worker.pendingApprovalId || (worker.pendingRequestCount ?? 0) > 0) return 'warning'
  if (A2A_WORKER_WARNING.has(stage)) return 'warning'
  if (stage === 'working') return 'running'
  return undefined
}

function taskSubState(task: A2ATaskSignal): RosterKittenSubState | undefined {
  const status = (task.executionStatus ?? '').toLowerCase()
  if (task.dismissed === true && (status === 'failed' || status === 'blocked')) return undefined
  if (status === 'failed' || status === 'blocked') return 'error'
  if ((task.pendingProcessRequestCount ?? 0) > 0 || task.pendingApprovalId || A2A_TASK_WARNING.has(status)) return 'warning'
  if (!status || A2A_TERMINAL.has(status)) return undefined
  return 'running'
}

/**
 * Aggregate child subtasks into the v4 bottom bar using SPEC §1.3 priority:
 * `error > warning > running > unread > idle`.
 *
 * When raw `tasks` / `workers` are supplied, live tasks win over a roster worker
 * sharing the same `jobId` (matching `resolveA2ASubtaskStatus`).
 */
export function resolveRosterSubState(options: {
  workers?: readonly A2AWorkerSignal[]
  tasks?: readonly A2ATaskSignal[]
  a2a?: ResolvedNativeStatus
  nativeChildrenRunning?: boolean
}): RosterKittenSubState {
  let sub: RosterKittenSubState = 'idle'
  if (options.nativeChildrenRunning) {
    sub = higherSub(sub, 'running')
  }
  const hasRaw = options.tasks !== undefined || options.workers !== undefined
  if (hasRaw) {
    const seen = new Set<string>()
    for (const task of options.tasks ?? []) {
      if (task.jobId) {
        if (seen.has(task.jobId)) continue
        seen.add(task.jobId)
      }
      const next = taskSubState(task)
      if (next) sub = higherSub(sub, next)
    }
    for (const worker of options.workers ?? []) {
      if (worker.jobId) {
        if (seen.has(worker.jobId)) continue
        seen.add(worker.jobId)
      }
      const next = workerSubState(worker)
      if (next) sub = higherSub(sub, next)
    }
  } else if (options.a2a) {
    if (options.a2a.state === 'error') sub = higherSub(sub, 'error')
    else if (options.a2a.state === 'warning') sub = higherSub(sub, 'warning')
    else if (options.a2a.state === 'ongoing') sub = higherSub(sub, 'running')
    else if (options.a2a.state === 'done') sub = higherSub(sub, 'unread')
  }
  return sub
}

/**
 * Map shell, parent session state, subtask signals, and unread flag orthogonally
 * onto the v4 3 × 5 × 5 (+ decoupled `hasUnread`) icon kit.
 */
export function rosterKittenVisual(options: RosterKittenVisualOptions): RosterKittenVisual {
  const shell: RosterKittenShell = options.shell ?? 'plain'
  const parent = options.parent
  const entry = options.entry
  const selfRunning = options.parentRunning === true || entry?.running === true

  let main: RosterKittenMainState = 'idle'
  if (parent?.state === 'warning') main = 'warning'
  else if (selfRunning) main = 'running'
  else if (parent?.state === 'error' || (entry?.completionUnread === true && entry?.completionFailed === true)) main = 'error'
  else if (parent?.state === 'done' || options.explicitUnread === true) main = 'unread'

  const nativeChildrenRunning = (options.runningSubagentCount ?? 0) > 0
    || (parent?.state === 'ongoing' && !selfRunning)

  const sub = resolveRosterSubState({
    workers: options.workers,
    tasks: options.tasks,
    a2a: options.a2a,
    nativeChildrenRunning,
  })

  const hasUnread = options.hasUnread !== undefined
    ? options.hasUnread
    : (options.explicitUnread === true && main !== 'unread' && main !== 'error')

  return { shell, main, sub, hasUnread }
}
