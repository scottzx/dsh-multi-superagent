/**
 * Live A2A state for the `:3082` panel: tasks and approvals read straight from 1ACP's Workbench, refreshed by the
 * Server-Sent Events proxy instead of a polling interval.
 *
 * The Workbench is the only source. This hook never mirrors A2A progress into the panel's own store, and there is no
 * interval polling: the routes are read once on mount, on every manual reload, and whenever the stream says something
 * changed. When the Workbench is unreachable the routes answer with an empty payload plus an `unavailable` reason, so the
 * group chat and the inspector keep rendering and simply say why they are empty.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkbenchApprovalItem, WorkbenchTaskSummary } from '../app/workbench-client.ts'
import { ApiError } from './api.ts'
import { usePanel } from './provider.tsx'

export interface A2ALiveState {
  tasks: WorkbenchTaskSummary[]
  approvals: WorkbenchApprovalItem[]
  /** The Workbench was unreachable; the payload is empty and the panel says why instead of failing. */
  unavailable?: string
  loading: boolean
  error?: Error
  /** Whether an EventSource is currently open. */
  connected: boolean
  reload: () => void
}

/** A burst of Workbench events collapses into one refresh. There is no interval polling anywhere in this hook. */
const REFRESH_DEBOUNCE_MS = 200
/** Every event the Workbench pushes only means "something changed, read it again". */
const LIVE_EVENTS = ['task_updated', 'process_request', 'process_request_resolved', 'resync_required', 'workspace_decision', 'task_health'] as const
/** Workspace tree and decision cards listen for this DOM event; SSE is the only trigger, never an interval. */
export const WORKSPACE_DECISION_EVENT = 'dsh-superagent:workspace-decision'
/** Live A2A hooks listen for this DOM event when a local mutation (cancel/continue/approval) changes task state without an upstream SSE push. */
export const A2A_LIVE_CHANGED_EVENT = 'dsh-superagent:a2a-live-changed'

/** Ask every mounted workspace view to read the roster and the decision list again. */
export function notifyWorkspaceChanged(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(WORKSPACE_DECISION_EVENT))
}

/** Ask every mounted `useA2ALive` hook (e.g. left sidebar roster and right sidebar inspector) to reload immediately. */
export function notifyA2ALiveChanged(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(A2A_LIVE_CHANGED_EVENT))
}

let workspaceStream: EventSource | undefined
let workspaceHolders = 0
/**
 * One shared EventSource for workspace decisions, refcounted by the roster and the decision list.
 * Group chat keeps its own session stream; this does not add an interval poll on either page.
 */
export function retainWorkspaceDecisionStream(): () => void {
  workspaceHolders += 1
  if (!workspaceStream && typeof EventSource === 'function') {
    try {
      const source = new EventSource(eventStreamUrl([], false))
      workspaceStream = source
      for (const name of ['workspace_decision', 'task_health']) source.addEventListener(name, () => notifyWorkspaceChanged())
    } catch { workspaceStream = undefined }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    workspaceHolders = Math.max(0, workspaceHolders - 1)
    if (workspaceHolders === 0 && workspaceStream) {
      workspaceStream.close()
      workspaceStream = undefined
    }
  }
}

/**
 * The same-origin SSE URL for the Workbench streams of a set of origin Sessions.
 *
 * One Session is asked for as `originSessionId`, which the proxy relays upstream untouched. A group chat names every member
 * as `originSessionIds`: the proxy then holds one unfiltered upstream stream and filters its frames, so the browser still
 * opens exactly one connection no matter how many bots are in the group. `includeSnapshot=1` asks the Workbench for the
 * current state as the first event, which is what makes the very first paint authoritative instead of waiting for a change.
 */
export function eventStreamUrl(originSessionIds: readonly string[], includeSnapshot = true): string {
  const ids = originSessionIds.map(id => id.trim()).filter(Boolean)
  // Each id is encoded, the comma between them is not: it is the separator the route parses, and a literal one keeps the
  // stream URL readable in a log or a devtools entry.
  const named = ids.length > 1
    ? `originSessionIds=${ids.map(encodeURIComponent).join(',')}`
    : `originSessionId=${encodeURIComponent(ids[0] ?? '')}`
  return `/orchestrator/api/a2a/events?${named}&includeSnapshot=${includeSnapshot ? '1' : '0'}`
}

/** The reason an unreachable answer names, so the panel can say why its list is empty. */
function unreachableReason(failure: unknown): string | undefined {
  if (!(failure instanceof ApiError)) return undefined
  return failure.details.unreachable || /unreachable/i.test(failure.message) ? failure.message : undefined
}

/**
 * Read the live Workbench tasks and approvals for a set of origin Sessions (the bots of a group chat, or one specialist)
 * and resubscribe them from the SSE proxy.
 *
 * The last good payload is kept while a reload is in flight: a refresh never empties the panel first. A load that fails
 * sets `error` and leaves `loading` false, so a caller may show the failure without an error boundary or a retry loop.
 */
export function useA2ALive(input: { originSessionIds: readonly string[]; enabled?: boolean }): A2ALiveState {
  const { call } = usePanel()
  const enabled = input.enabled !== false
  // One canonical key drives both the query and the stream, so a render cannot ask about one set of Sessions and listen to
  // another. Repeated ids collapse, and the empty string means "nothing to read" rather than "every Session".
  const key = [...new Set(input.originSessionIds.map(id => id.trim()).filter(Boolean))].join(',')
  const [tasks, setTasks] = useState<WorkbenchTaskSummary[]>([])
  const [approvals, setApprovals] = useState<WorkbenchApprovalItem[]>([])
  const [unavailable, setUnavailable] = useState<string>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error>()
  const [connected, setConnected] = useState(false)
  // A stable `reload` backed by whichever subscription is current, following the same shape as `usePoll`.
  const refresh = useRef<() => void>(() => {})
  const reload = useCallback(() => refresh.current(), [])

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let stream: EventSource | undefined
    // The in-flight marker: a refresh that arrives while one load runs asks for exactly one more, never a second request.
    let inFlight = false
    let again = false

    // A different set of Sessions is a different list: the previous rows must not linger while the new ones load.
    setTasks([])
    setApprovals([])
    setUnavailable(undefined)
    setError(undefined)
    setConnected(false)
    setLoading(enabled && !!key)

    const once = async () => {
      if (!active || !key || !enabled) return
      if (inFlight) { again = true; return }
      inFlight = true
      try {
        const [taskPage, approvalPage] = await Promise.all([
          call('GET a2a/tasks', { query: { originSessionIds: key } }),
          call('GET a2a/approvals', { query: { originSessionIds: key } }),
        ])
        if (!active) return
        // A payload without its list field is treated as empty rather than as `undefined`: a malformed answer must never
        // hand `undefined` to a list component that would then crash the whole conversation.
        setTasks(Array.isArray(taskPage?.tasks) ? taskPage.tasks : [])
        setApprovals(Array.isArray(approvalPage?.items) ? approvalPage.items : [])
        // The Workbench itself reported why it is empty; the panel repeats that reason instead of pretending there is nothing.
        setUnavailable(taskPage.unavailable ?? approvalPage.unavailable)
        setError(undefined)
      } catch (failure) {
        if (!active) return
        // The hook never throws: the last good payload stays on screen and the caller shows the failure it was handed.
        setError(failure instanceof Error ? failure : new Error(String(failure)))
        setUnavailable(unreachableReason(failure))
      } finally {
        inFlight = false
        if (active) setLoading(false)
        if (active && again) { again = false; schedule() }
      }
    }
    /** Debounced refresh: a storm of events (and a resync) still costs exactly one read. */
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(() => { timer = undefined; void once() }, REFRESH_DEBOUNCE_MS)
    }

    if (!enabled || !key) {
      refresh.current = () => {}
      return () => { active = false; clearTimeout(timer); inFlight = false; refresh.current = () => {} }
    }
    // A person-driven reload (after answering, say) is not a storm: it cancels a pending debounce and reads at once.
    const onLocalChange = () => { clearTimeout(timer); timer = undefined; void once() }
    refresh.current = onLocalChange
    if (typeof window !== 'undefined') window.addEventListener(A2A_LIVE_CHANGED_EVENT, onLocalChange)
    void once()
    // One connection covers every Session in `key`: the proxy filters a single upstream stream, so a group of any size
    // still costs one browser connection.
    if (typeof EventSource === 'function') {
      const ids = key.split(',')
      try {
        const source = new EventSource(eventStreamUrl(ids))
        stream = source
        for (const name of LIVE_EVENTS) source.addEventListener(name, schedule)
        // A workspace decision is also a roster/decision refresh, not only another task read.
        for (const name of ['workspace_decision', 'task_health']) source.addEventListener(name, () => notifyWorkspaceChanged())
        source.onopen = () => { if (active) setConnected(true) }
        // A dropped stream reconnects on its own; the panel just stops claiming to be live until it has.
        source.onerror = () => { if (active) setConnected(false) }
      } catch { if (active) setConnected(false) }
    }

    return () => {
      active = false
      // Drop a pending debounce and the in-flight marker: a remounted hook starts from a clean slate, not a queued read.
      clearTimeout(timer)
      timer = undefined
      inFlight = false
      again = false
      refresh.current = () => {}
      if (typeof window !== 'undefined') window.removeEventListener(A2A_LIVE_CHANGED_EVENT, onLocalChange)
      if (stream) { stream.close(); stream = undefined }
      setConnected(false)
    }
  }, [call, enabled, key])

  return {
    tasks, approvals, ...unavailable ? { unavailable } : {}, loading, ...error ? { error } : {}, connected, reload,
  }
}
