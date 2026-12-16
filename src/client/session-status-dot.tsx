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
}: {
  state: NativeDotState
  label: string
  size?: number
  className?: string
}) {
  if (state === 'ongoing') {
    const dim = size ?? 14
    const cls = className ? `dt-statedot-spinner ${className}` : 'dt-statedot-spinner'
    return (
      <span
        className={cls}
        data-native-state="ongoing"
        role="img"
        aria-label={label}
        title={label}
        style={{ width: dim, height: dim }}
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

/** Wide-mode trailing row status slot: silent on `idle`, shows `NativeStateDot` + compact warning text otherwise. */
export function NativeStatusSlot({ status }: { status: ResolvedNativeStatus }) {
  if (status.state === 'idle') return null
  return (
    <span className="dt-roster-state" data-native-state={status.state}>
      <NativeStateDot state={status.state} label={status.label} />
      {status.trailingLabel && <span className="dt-roster-state-text">{status.trailingLabel}</span>}
    </span>
  )
}
