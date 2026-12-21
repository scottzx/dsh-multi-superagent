/** DSH 0.3 native SessionStatusDots & StateDot state machine and pixel-faithful breathing dual-arc spinner. */
import type { T } from './text.ts'
import type { Presence } from './presence.ts'

export type NativeDotState = 'warning' | 'ongoing' | 'error' | 'done' | 'idle'

export interface SessionStatusEntry {
  running?: boolean
  pendingInteraction?: { kind: string }
  completionUnread?: boolean
  completionFailed?: boolean
}

export interface SessionListRowLike {
  running?: boolean
  retainedBy?: { mainView?: number }
  parentSession?: string
  origin?: string
}

export interface SessionCatalogLike {
  phase?: string
  byId?: Readonly<Record<string, SessionListRowLike | undefined>>
  projectionsBySession?: Readonly<Record<string, { values?: { subagentCatalog?: readonly { id: string }[] } } | undefined>>
}

export interface ResolvedNativeStatus {
  state: NativeDotState
  label: string
  trailingLabel?: string
}

/** Count currently running child subagents for a session, matching DSH 0.3 `ui-workspace` `runningChildCount`. */
export function runningSubagentCountFor(
  catalog: SessionCatalogLike | undefined,
  parentId: string | undefined,
  statuses?: ReadonlyMap<string, SessionStatusEntry>,
): number {
  if (!catalog || !parentId) return 0
  const seen = new Set<string>()
  const isRunning = (id: string, row?: SessionListRowLike) =>
    (statuses?.get(id)?.running ?? row?.running ?? catalog.byId?.[id]?.running) === true
  const projected = catalog.projectionsBySession?.[parentId]?.values?.subagentCatalog
  if (Array.isArray(projected)) {
    for (const child of projected) {
      if (child?.id && child.id !== parentId && isRunning(child.id)) seen.add(child.id)
    }
  }
  const byId = catalog.byId
  if (byId) {
    for (const [id, row] of Object.entries(byId)) {
      if (!row || id === parentId || seen.has(id)) continue
      if (row.parentSession === parentId && (row.origin === undefined || row.origin === 'subagent')) {
        if (isRunning(id, row)) seen.add(id)
      }
    }
  }
  return seen.size
}

/**
 * Resolve a session's native DSH 0.3 status in exact priority order (`Rows.tsx:304-358`):
 * 1. `warning` (approval / plan-review / question)
 * 2. `ongoing` (running or running subagents)
 * 3. `error` (completionUnread && completionFailed)
 * 4. `done` (completionUnread && !completionFailed, or fallbackPresence === 'done' when completionUnread is omitted)
 * 5. `idle`
 */
export function resolveNativeSessionStatus(options: {
  entry?: SessionStatusEntry
  row?: SessionListRowLike
  runningSubagentCount?: number
  fallbackPresence?: Presence
  t: T
}): ResolvedNativeStatus {
  const { entry, row, runningSubagentCount = 0, fallbackPresence, t } = options
  const kind = entry?.pendingInteraction?.kind
  if (kind === 'approval') {
    return { state: 'warning', label: t('nativeStatus.waitingApproval'), trailingLabel: t('nativeStatus.compactApproval') }
  }
  if (kind === 'plan-review') {
    return { state: 'warning', label: t('nativeStatus.planReview'), trailingLabel: t('nativeStatus.compactPlanReview') }
  }
  if (kind === 'question') {
    return { state: 'warning', label: t('nativeStatus.waitingAnswer'), trailingLabel: t('nativeStatus.compactAnswer') }
  }
  const running = (entry?.running ?? row?.running) === true
  if (running) {
    return { state: 'ongoing', label: t('nativeStatus.running') }
  }
  if (runningSubagentCount > 0) {
    return { state: 'ongoing', label: t('nativeStatus.subagentsRunning', { n: runningSubagentCount }) }
  }
  if (entry?.completionUnread === true) {
    if (entry.completionFailed === true) {
      return { state: 'error', label: t('nativeStatus.failed') }
    }
    return { state: 'done', label: t('nativeStatus.unread') }
  }
  // Fallback when an older host or unit test omits `completionUnread` and relies on `usePresence` finished memory.
  if (entry?.completionUnread === undefined && fallbackPresence === 'done') {
    return { state: 'done', label: t('nativeStatus.unread') }
  }
  return { state: 'idle', label: t('nativeStatus.idle') }
}

const A2A_TERMINAL = new Set(['completed', 'ended', 'done', 'merged', 'closed', 'dropped', 'cancelled', 'canceled'])
const A2A_WORKER_WARNING = new Set(['queued', 'review', 'answer', 'delivery'])
const A2A_TASK_WARNING = new Set(['answer', 'review', 'waiting_for_user', 'input_required', 'awaiting_options'])
const STATUS_URGENCY: Record<NativeDotState, number> = { warning: 4, ongoing: 3, error: 2, done: 1, idle: 0 }

/** One delegated worker the roster already knows about. Local DSH workers are not A2A subtasks. */
export interface A2AWorkerSignal {
  archived?: boolean
  stage?: string
  executor?: 'dsh' | 'a2a'
  jobId?: string
  pendingApprovalId?: string
  pendingRequestCount?: number
  hasPendingQuestion?: boolean
}

/** One live Workbench task for the parent session. */
export interface A2ATaskSignal {
  jobId?: string
  executionStatus?: string
  pendingProcessRequestCount?: number
  pendingApprovalId?: string
}

function workerLamp(worker: A2AWorkerSignal): NativeDotState | undefined {
  if (worker.archived) return undefined
  if (worker.executor !== 'a2a' && !worker.jobId) return undefined
  if (worker.hasPendingQuestion || worker.pendingApprovalId || (worker.pendingRequestCount ?? 0) > 0) return 'warning'
  const stage = worker.stage ?? ''
  if (A2A_WORKER_WARNING.has(stage)) return 'warning'
  if (stage === 'failed' || stage === 'blocked') return 'error'
  if (stage === 'working') return 'ongoing'
  return undefined
}

function taskLamp(task: A2ATaskSignal): NativeDotState | undefined {
  const status = (task.executionStatus ?? '').toLowerCase()
  if ((task.pendingProcessRequestCount ?? 0) > 0 || task.pendingApprovalId || A2A_TASK_WARNING.has(status)) return 'warning'
  if (status === 'failed' || status === 'blocked') return 'error'
  if (!status || A2A_TERMINAL.has(status)) return undefined
  return 'ongoing'
}

/**
 * Aggregate live A2A subtasks for one parent into the single roster lamp.
 * Live tasks win over a roster worker with the same job id. Terminal work stays dark,
 * matching the 3080 rule that a finished child does not keep a status light on.
 * Priority matches `sessionStatuses`: warning, then ongoing, then error.
 */
export function resolveA2ASubtaskStatus(options: {
  workers?: readonly A2AWorkerSignal[]
  tasks?: readonly A2ATaskSignal[]
  t: T
}): ResolvedNativeStatus {
  const seen = new Set<string>()
  const counts: Record<'warning' | 'ongoing' | 'error', number> = { warning: 0, ongoing: 0, error: 0 }
  const add = (lamp: NativeDotState | undefined, jobId?: string) => {
    if (jobId) {
      if (seen.has(jobId)) return
      seen.add(jobId)
    }
    if (lamp === 'warning' || lamp === 'ongoing' || lamp === 'error') counts[lamp] += 1
  }
  for (const task of options.tasks ?? []) add(taskLamp(task), task.jobId)
  for (const worker of options.workers ?? []) add(workerLamp(worker), worker.jobId)
  if (counts.warning > 0) return { state: 'warning', label: options.t('nativeStatus.a2aAttention', { n: counts.warning }) }
  if (counts.ongoing > 0) return { state: 'ongoing', label: options.t('nativeStatus.a2aRunning', { n: counts.ongoing }) }
  if (counts.error > 0) return { state: 'error', label: options.t('nativeStatus.a2aFailed', { n: counts.error }) }
  return { state: 'idle', label: options.t('nativeStatus.idle') }
}

/** The lamp the avatar border should follow: pending attention outranks activity, which outranks failure. */
export function preferNativeStatus(primary: ResolvedNativeStatus, secondary: ResolvedNativeStatus): ResolvedNativeStatus {
  return STATUS_URGENCY[primary.state] >= STATUS_URGENCY[secondary.state] ? primary : secondary
}

/**
 * The one visible roster lamp. Same order as DSH 0.3 `SessionStatusDots`
 * (`Rows.tsx` `sessionStatuses`): warning, then ongoing, then error, then done,
 * then idle. Extra statuses stay in the accessible name instead of painting another dot.
 */
export function visibleRosterStatus(parent?: ResolvedNativeStatus, a2a?: ResolvedNativeStatus): ResolvedNativeStatus | undefined {
  const lamps = [parent, a2a].filter((item): item is ResolvedNativeStatus => !!item)
  if (!lamps.length) return undefined
  return lamps.reduce((best, item) => preferNativeStatus(best, item))
}

/** One roster lamp after parent and A2A are folded. `rest` marks the idle layer of that same glyph. */
export interface RosterLamp {
  status: ResolvedNativeStatus
  detail?: string
  /**
   * Parent session is idle while the arc shows live work.
   * DSH 0.3 `StateDot` ongoing is one glyph: a quiet full ring behind a breathing arc
   * (`StateDot.tsx` `OngoingLoader`, `StateDot.module.css`). The ring is the idle layer.
   */
  rest?: 'idle'
}

/**
 * Fold parent and A2A into the single 3080 lamp.
 * Idle parent + ongoing work keeps both meanings on that lamp: the quiet ring is idle,
 * the breathing arc is the live work, and the accessible name says both.
 * Any other pair still paints only the more urgent state.
 */
export function composeRosterLamp(parent?: ResolvedNativeStatus, a2a?: ResolvedNativeStatus): RosterLamp | undefined {
  const status = visibleRosterStatus(parent, a2a)
  if (!status) return undefined
  if (parent?.state === 'idle' && status.state === 'ongoing' && status !== parent) {
    return { status: { ...status, label: `${parent.label} · ${status.label}` }, rest: 'idle' }
  }
  return { status, detail: secondaryRosterLabel(status, parent, a2a) }
}

/** Label of the non-visible status, when it is live and different from the painted lamp. */
export function secondaryRosterLabel(
  visible: ResolvedNativeStatus | undefined,
  parent?: ResolvedNativeStatus,
  a2a?: ResolvedNativeStatus,
): string | undefined {
  if (!visible) return undefined
  const other = [parent, a2a].find(item => item && item !== visible && item.state !== 'idle' && item.label !== visible.label)
  return other?.label
}

/** Map DSH 0.3 native dot state to the avatar border highlight state. */
export function nativeStateToAvatarPresence(state: NativeDotState): 'idle' | 'working' | 'request' | 'done' | 'error' {
  switch (state) {
    case 'warning': return 'request'
    case 'ongoing': return 'working'
    case 'error': return 'error'
    case 'done': return 'done'
    case 'idle': return 'idle'
  }
}

/** Pixel-faithful DSH 0.3 `StateDot`: 14px breathing dual-arc spinner for `ongoing`, 10px semantic dot for other states. */
export function NativeStateDot({
  state,
  label,
  size,
  className,
  rest,
}: {
  state: NativeDotState
  label: string
  size?: number
  className?: string
  /** Idle companion of this same ongoing glyph. Omitted unless the parent session is idle. */
  rest?: 'idle'
}) {
  if (state === 'ongoing') {
    const dim = size ?? 14
    const cls = className ? `dt-statedot-spinner ${className}` : 'dt-statedot-spinner'
    return (
      <span
        className={cls}
        data-native-state="ongoing"
        data-rest={rest}
        role="img"
        aria-label={label}
        title={label}
        style={{
          width: dim,
          height: dim,
          ['--dsh-state-dot-stroke' as string]: `${dim / 12}px`,
          ['--dsh-state-dot-inset' as string]: `${dim / 16}px`,
        }}
      >
        <span className="dt-statedot-track" aria-hidden="true" />
        <span className="dt-statedot-rotor" aria-hidden="true">
          <span className="dt-statedot-clip" data-side="left"><span className="dt-statedot-arc" /></span>
          <span className="dt-statedot-clip" data-side="right"><span className="dt-statedot-arc" /></span>
        </span>
      </span>
    )
  }
  const dim = size ?? 10
  const cls = className ? `dt-statedot ${className}` : 'dt-statedot'
  return (
    <span
      className={cls}
      data-native-state={state}
      role="img"
      aria-label={label}
      title={label}
      style={{ width: dim, height: dim }}
    />
  )
}

/** Wide-mode trailing row status slot: silent on `idle`, one `NativeStateDot` plus compact warning text otherwise. */
export function NativeStatusSlot({ status, detail, rest }: { status: ResolvedNativeStatus; detail?: string; rest?: 'idle' }) {
  if (status.state === 'idle') return null
  return (
    <span className="dt-roster-state" data-native-state={status.state} data-rest={rest}>
      <NativeStateDot state={status.state} label={status.label} rest={rest} />
      {status.trailingLabel && <span className="dt-roster-state-text">{status.trailingLabel}</span>}
      {detail && <span className="dt-roster-sr">{detail}</span>}
    </span>
  )
}
