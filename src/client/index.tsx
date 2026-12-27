/** Browser plugin entry point registering the sidebar icon, management panel, dedicated group chat panel, and Plugin Manager config view. */
import { Component, useCallback, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { MainPanelId, PanelInfo } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SidebarPanelIconOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { PluginConfigViewProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { StatusSource } from './roster.tsx'
import type { SuperagentRow } from '../app/views/teams.ts'
import { openKnownSession, SessionNavigationError } from '../navigation.ts'
import { notifyWorkspaceChanged, useA2ALive } from './a2a-live.ts'
import { App } from './app.tsx'
import { Button, Icon } from './controls.tsx'
import { PluginConfig, usePageForm } from './deployment.tsx'
import { DirectRoomEmbed, primeDirectRoom, type DirectRoomSidebarRight } from './direct-room.tsx'
import { prefetchRoomSnapshot } from './room-live.ts'
import { getDirectMode, setDirectMode, subscribeDirectMode, toggleDirectMode, useDirectMode } from './direct-mode.ts'
import { GroupChatPage } from './group-chat.tsx'
import { en, zh } from './locales.ts'
import { MobileCommandBar } from './mobile-bar.tsx'
import { OfficePanelHost } from './office-panel-host.tsx'
import { isDirectRoomPm, Roster } from './roster.tsx'
import { useEnclosingPanel, usePanel, usePanelData, useSharedPanelState, getSharedPanelState, subscribeSharedPanelState, PanelProvider } from './provider.tsx'
import { buildBindResidentBody, createEmptyResidentDraft, findWorkspacePmConflict, ResidentFormFields,
  residentSessionId, type ResidentDraft } from './resident-form.tsx'
import { usePoll, type Call, type StateView } from './api.ts'
import { ConversationRightSidebar, liveSidebarOutcomes, liveSidebarTasks, sidebarStyles } from './right-sidebar.tsx'
import { GROUP_OPEN, currentGroupChat, requestGroupChat, requestRoute, type Route } from './route.ts'
import { usePresence, type Presence } from './presence.ts'
import rosterStyles from './roster.css?raw'
import rosterMotionTokens from './dsh-roster-75-tokens.css?raw'
import { errorText as textOfError, type T } from './text.ts'

type ClientContext = Context & { sessions: ISessions; get?(name: string): unknown }
export type SidebarRightLike = {
  isExpanded?: () => boolean
  toggleExpanded?: () => void
}
type LayoutLike = {
  selectPanel?(id: MainPanelId | null): void
  toggleSidebar?(): void
  openRightbar?(track?: boolean, fullscreen?: boolean): void
  closeRightbar?(): void
  panelInfo?: { getSnapshot?(): PanelInfo; subscribe?(listener: () => void): () => void }
}
type UseSectionScroller = () => { bindScrollerRef?: (el: HTMLElement | null) => void } | null | undefined
type SlotDiagnosticsAccess = {
  onEntryError?: (fn: (key: string, registration: unknown, error: unknown, info?: { abdicated?: boolean }) => void) => () => void
  entriesOfSlot?: (key: string) => readonly { options?: { priority?: number }; registrant?: string; module?: string }[]
  snapshot?: (root?: string) => readonly { type?: string; name?: string; occupants?: readonly { registrant?: string; priority?: number; active?: boolean }[] }[]
}
interface DiagnosticOccupant {
  registrant?: string
  priority?: number
  active?: boolean
}
interface ClientDiagnosticPayload {
  event: string
  slot?: string
  message?: string
  stack?: string
  occupants?: DiagnosticOccupant[]
}
const NS = 'dshSuperagent'
const PANEL_ID = 'dsh-superagent' as MainPanelId
export const GROUP_PANEL_ID = 'dsh-superagent-group' as MainPanelId
export const OFFICE_PANEL_ID = 'dsh-superagent-office' as MainPanelId
const ENTRY = 'dsh-superagent'
const WORKSPACES_SLOT = 'sidebar.workspaces'
const WORKSPACES_PRIORITY = -1_000_000
export const WORKSPACE_VIEW_STORAGE_KEY = 'dsh-superagent.sidebar.workspaces.view'
export const WORKSPACE_VIEW_EVENT = 'dsh-superagent:sidebar-workspaces-view'
const NATIVE_SWITCH_ATTR = 'data-dsh-superagent-native-switch'
const NATIVE_SWITCH_STYLE_ATTR = 'data-dsh-superagent-native-switch-style'

export type SidebarWorkspaceViewMode = 'roster' | 'native'
export type SidebarWorkspaceViewController = {
  getMode(): SidebarWorkspaceViewMode
  setMode(mode: SidebarWorkspaceViewMode): void
  switchToNative(): void
  switchToRoster(): void
  dispose(): void
}

function normalizedWorkspaceViewMode(raw: string | null | undefined): SidebarWorkspaceViewMode {
  return raw === 'native' ? 'native' : 'roster'
}

/** Invalid, absent, or blocked storage always falls back to the Superagent roster. */
export function readWorkspaceViewMode(): SidebarWorkspaceViewMode {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return 'roster'
    return normalizedWorkspaceViewMode(window.localStorage.getItem(WORKSPACE_VIEW_STORAGE_KEY))
  } catch {
    return 'roster'
  }
}

function writeWorkspaceViewMode(mode: SidebarWorkspaceViewMode): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(WORKSPACE_VIEW_STORAGE_KEY, mode)
  } catch {
    // Private mode, quota, or a blocked Storage prototype must never break the switch.
  }
}

function HammerIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M6 3.5h9l3.5 1.75v2.5L15 9.5H6a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1z" /><path d="M10 9.5v10.25a1.75 1.75 0 0 0 3.5 0V9.5" /><path d="M10 15.5h3.5" />
  </svg>
}

function OfficeIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z" /><path d="M12 12l8-4.5" /><path d="M12 12v9" /><path d="M12 12L4 7.5" />
  </svg>
}

const NARROW_VIEWPORT_MAX = 768
const RIGHTBAR_GESTURE_WINDOW_MS = 1500
const RIGHTBAR_GESTURE_EVENTS = ['pointerdown', 'touchstart', 'click', 'keydown'] as const

/**
 * Keeps DSH's session rightbar closed whenever a non-session main panel (such as Superagent or Group Chat) is active,
 * and intercepts narrow/H5 (< 768px) async rightbar auto-restore so a persisted desktop rightbar never covers the screen
 * while still permitting explicit user-initiated toggles on mobile.
 */
export function installRightbarGuard(
  layout: LayoutLike | undefined,
  getSidebarRight?: () => SidebarRightLike | undefined,
): () => void {
  if (!layout || typeof layout.closeRightbar !== 'function') return () => {}
  const originalCloseRightbar = layout.closeRightbar
  let disposed = false
  const close = () => {
    if (disposed) return
    try { originalCloseRightbar.call(layout) } catch {}
  }
  const isNarrow = () => typeof window !== 'undefined' && window.innerWidth < NARROW_VIEWPORT_MAX
  const activePanelId = (): MainPanelId | null => {
    try { return layout.panelInfo?.getSnapshot?.()?.activePanelId ?? null }
    catch { return null }
  }

  let lastGestureAt = 0
  const hasRecentGesture = () => lastGestureAt > 0 && Date.now() - lastGestureAt <= RIGHTBAR_GESTURE_WINDOW_MS
  const onGesture = () => { lastGestureAt = Date.now() }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    for (const eventName of RIGHTBAR_GESTURE_EVENTS) window.addEventListener(eventName, onGesture, true)
  }

  let collapseQueued = false
  let collapsing = false
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const collapseSidebarRight = () => {
    if (disposed || collapsing) return
    if (!isNarrow() || hasRecentGesture()) return
    collapsing = true
    try {
      const sr = getSidebarRight?.()
      if (sr?.isExpanded?.()) sr.toggleExpanded?.()
    } catch {
      // Host controller absent or threw; ignore.
    } finally {
      collapsing = false
    }
  }
  const scheduleCollapseSidebarRight = () => {
    if (disposed || collapseQueued || collapsing) return
    collapseQueued = true
    const run = () => {
      collapseQueued = false
      collapseSidebarRight()
    }
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(run)
    } else {
      const id = setTimeout(() => { timers.delete(id); run() }, 0)
      timers.add(id)
    }
  }

  let ownOpenDescriptor: PropertyDescriptor | undefined
  let wrappedOpenRightbar: ((this: unknown, ...args: [track?: boolean, fullscreen?: boolean]) => void) | undefined
  if (typeof layout.openRightbar === 'function') {
    const originalOpenRightbar = layout.openRightbar
    ownOpenDescriptor = Object.getOwnPropertyDescriptor(layout, 'openRightbar')
    wrappedOpenRightbar = function (this: unknown, ...args: [track?: boolean, fullscreen?: boolean]) {
      // Non-session main panel (Superagent / Group Chat) owns the full center column.
      if (activePanelId() !== null) {
        close()
        return
      }
      // On H5 (< 768px), block async persisted auto-restore unless triggered by a recent user gesture.
      // When allowed by a recent gesture, force fullscreen (`track = false, fullscreen = true`) so manual opens
      // never render half-screen and clipped off the right edge.
      if (isNarrow()) {
        if (!hasRecentGesture()) {
          close()
          scheduleCollapseSidebarRight()
          return
        }
        const forwardArgs: [track?: boolean, fullscreen?: boolean] = args[1] === true ? args : [false, true]
        return originalOpenRightbar.apply(this === undefined ? layout : this, forwardArgs)
      }
      return originalOpenRightbar.apply(this === undefined ? layout : this, args)
    }
    try {
      Object.defineProperty(layout, 'openRightbar', {
        configurable: true,
        enumerable: ownOpenDescriptor?.enumerable ?? false,
        writable: true,
        value: wrappedOpenRightbar,
      })
    } catch {
      wrappedOpenRightbar = undefined
    }
  }

  let previousActive: MainPanelId | null = null
  let pendingDesktopResize = false
  let panelRafId: number | undefined
  let panelToken = 0
  const cancelPanelPending = () => {
    panelToken += 1
    pendingDesktopResize = false
    if (panelRafId !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(panelRafId)
      panelRafId = undefined
    }
  }
  const syncPanel = () => {
    if (disposed) return
    const active = activePanelId()
    const transitionedFromSession = previousActive === null && active !== null
    previousActive = active
    if (active === null) {
      cancelPanelPending()
      return
    }
    if (transitionedFromSession) pendingDesktopResize = true
    close()
    const token = ++panelToken
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(() => {
        if (disposed || token !== panelToken || activePanelId() === null) return
        close()
      })
    }
    if (typeof requestAnimationFrame === 'function') {
      if (panelRafId !== undefined && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(panelRafId)
      panelRafId = requestAnimationFrame(() => {
        panelRafId = undefined
        if (disposed || activePanelId() === null) return
        close()
        if (pendingDesktopResize) {
          pendingDesktopResize = false
          if (!isNarrow() && typeof window !== 'undefined') {
            try { window.dispatchEvent(new Event('resize')) } catch {}
          }
        }
      })
    } else if (pendingDesktopResize) {
      pendingDesktopResize = false
    }
  }
  syncPanel()
  let unsubscribe: (() => void) | undefined
  try {
    if (typeof layout.panelInfo?.subscribe === 'function') {
      const sub = layout.panelInfo.subscribe(syncPanel)
      if (typeof sub === 'function') unsubscribe = sub
    }
  } catch {}

  let mobileRafId: number | undefined
  if (isNarrow() && !hasRecentGesture()) {
    close()
    collapseSidebarRight()
    if (typeof requestAnimationFrame === 'function') {
      mobileRafId = requestAnimationFrame(() => {
        mobileRafId = undefined
        if (disposed || !isNarrow() || hasRecentGesture()) return
        close()
        collapseSidebarRight()
      })
    }
    const mobileTimer = setTimeout(() => {
      timers.delete(mobileTimer)
      if (disposed || !isNarrow() || hasRecentGesture()) return
      close()
      collapseSidebarRight()
    }, 120)
    timers.add(mobileTimer)
  }

  return () => {
    disposed = true
    cancelPanelPending()
    if (mobileRafId !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(mobileRafId)
      mobileRafId = undefined
    }
    for (const id of timers) clearTimeout(id)
    timers.clear()
    if (unsubscribe) { try { unsubscribe() } catch {}; unsubscribe = undefined }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      for (const eventName of RIGHTBAR_GESTURE_EVENTS) window.removeEventListener(eventName, onGesture, true)
    }
    if (wrappedOpenRightbar && layout.openRightbar === wrappedOpenRightbar) {
      if (ownOpenDescriptor) Object.defineProperty(layout, 'openRightbar', ownOpenDescriptor)
      else delete (layout as { openRightbar?: unknown }).openRightbar
    }
  }
}

type WorkspacesLike = {
  list?: { getSnapshot?: () => { archivedSessionIds?: readonly string[] } | undefined }
}
type UiWorkspaceLike = {
  openSession(sessionId: SessionId): void
  unarchiveSession?: (sessionId: SessionId) => Promise<void> | void
}

/**
 * Open `target` in DSH's workspace, unarchiving it first if DSH currently lists it in `archivedSessionIds`
 * (for example when another port sharing `workspace.json` archived the session).
 */
export async function openWorkspaceSession(
  ctx: Pick<ClientContext, 'uiWorkspace' | 'get'> & { workspaces?: WorkspacesLike },
  target: SessionId,
  signal?: AbortSignal,
): Promise<void> {
  let workspaces: WorkspacesLike | undefined
  try {
    workspaces = (typeof ctx.get === 'function' ? ctx.get('workspaces') : ctx.workspaces) as WorkspacesLike | undefined
  } catch {
    workspaces = undefined
  }
  let archived: readonly string[] | undefined
  try {
    archived = workspaces?.list?.getSnapshot?.()?.archivedSessionIds
  } catch {
    archived = undefined
  }
  const uiWorkspace = ctx.uiWorkspace as UiWorkspaceLike | undefined
  if (Array.isArray(archived) && archived.includes(target) && typeof uiWorkspace?.unarchiveSession === 'function') {
    await Promise.resolve().then(() => uiWorkspace.unarchiveSession!(target)).catch(() => {})
    if (signal?.aborted) return
  }
  uiWorkspace?.openSession(target)
}

function useOpenSession(ctx: ClientContext, t: T) {
  const pending = useRef<AbortController>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])
  return useCallback(async (id: string) => {
    pending.current?.abort()
    const request = new AbortController(); pending.current = request
    try {
      await openKnownSession(
        ctx.sessions,
        id as SessionId,
        target => openWorkspaceSession(ctx, target, request.signal),
        request.signal,
      )
    } catch (error) {
      if (error instanceof SessionNavigationError) throw new Error(t(error.code === 'not-ready' ? 'sessionListNotReady' : 'sessionNotListed'))
      throw error
    }
  }, [ctx, t])
}

/** Navigate the management panel from another slot: remember the route and make sure the panel is shown. */
function usePanelNavigate(ctx: ClientContext) {
  return useCallback((route: Route) => { requestRoute(route); selectPanel(ctx, PANEL_ID) }, [ctx])
}

const REQUESTS = new Set(['approval', 'plan-review', 'question'])
/** Re-render when a host store changes, which is what keeps a presence lamp live without polling. */
function useTick(source: { subscribe(listener: () => void): () => void } | undefined): void {
  const [, bump] = useState(0)
  useEffect(() => typeof source?.subscribe === 'function' ? source.subscribe(() => bump(value => value + 1)) : undefined, [source])
}
function sessionRowOf(sessions: Pick<ISessions, 'list'> | undefined, id: string) {
  return sessions?.list?.getSnapshot?.()?.byId?.[id as SessionId] as { running?: boolean; retainedBy?: { mainView?: number } } | undefined
}
function sessionRequested(status: StatusSource | undefined, id: string): boolean {
  const kind = status?.getSnapshot?.()?.get?.(id)?.pendingInteraction?.kind
  return kind !== undefined && REQUESTS.has(kind)
}
/** Real-time presence of one superagent Session, degrading to `idle` when the host gives no Session source. */
function useSessionPresence(sessions: Pick<ISessions, 'list'> | undefined, status: StatusSource | undefined,
  sessionId: string | undefined): Presence {
  useTick(sessions?.list)
  useTick(status)
  const id = sessionId ?? ''
  const row = id ? sessionRowOf(sessions, id) : undefined
  const entries = id ? [{ id, request: sessionRequested(status, id), running: row?.running === true,
    open: (row?.retainedBy?.mainView ?? 0) > 0 }] : []
  const presence = usePresence(entries)
  return id ? presence[id] ?? 'idle' : 'idle'
}

function useSelectedGroup(): string | undefined {
  const [groupId, setGroupId] = useState<string | undefined>(() => currentGroupChat())
  useEffect(() => {
    const onOpen = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      if (typeof id === 'string' && id) setGroupId(id)
    }
    window.addEventListener(GROUP_OPEN, onOpen)
    return () => window.removeEventListener(GROUP_OPEN, onOpen)
  }, [])
  return groupId
}

type MountedSessionSource = { getSnapshot?: () => string | undefined; subscribe?: (listener: () => void) => () => void }
type ScopedSidebarRight = DirectRoomSidebarRight & { mounted?: MountedSessionSource }
const lastMountedSessions = new WeakMap<object, string>()
let injectedMountedSession: MountedSessionSource | undefined
let injectedSidebarRight: DirectRoomSidebarRight | undefined
const mountedSessionListeners = new Set<() => void>()
function notifyMountedSession(): void {
  for (const listener of [...mountedSessionListeners]) listener()
}
function readMountedSessionFrom(source: MountedSessionSource | undefined): string | undefined {
  let current: string | undefined
  try { current = source?.getSnapshot?.() } catch { current = undefined }
  if (current) {
    if (source && typeof source === 'object') lastMountedSessions.set(source, current)
    return current
  }
  return source && typeof source === 'object' ? lastMountedSessions.get(source) : undefined
}
function mountedSessionSource(ctx: ClientContext): MountedSessionSource | undefined {
  try { return injectedMountedSession ?? (ctx.get?.('sidebarRight') as { mounted?: MountedSessionSource } | undefined)?.mounted }
  catch { return injectedMountedSession }
}
/** The sidebar-right service DSH provides on a scoped fiber (with the root context as a test/local fallback). */
function currentSidebarRight(ctx: ClientContext): DirectRoomSidebarRight | undefined {
  try { return injectedSidebarRight ?? (ctx.get?.('sidebarRight') as DirectRoomSidebarRight | undefined) }
  catch { return injectedSidebarRight }
}
/** Read the sidebar-right service reactively: a scoped service may arrive after the direct view mounted. */
export function useSidebarRight(ctx: ClientContext): DirectRoomSidebarRight | undefined {
  const [sidebarRight, setSidebarRight] = useState(() => currentSidebarRight(ctx))
  useEffect(() => {
    const sync = () => setSidebarRight(currentSidebarRight(ctx))
    mountedSessionListeners.add(sync)
    sync()
    return () => { mountedSessionListeners.delete(sync) }
  }, [ctx])
  return sidebarRight
}
function readMountedSession(ctx: ClientContext): string | undefined {
  return readMountedSessionFrom(mountedSessionSource(ctx))
}
/** The Session on screen, retained while a global panel replaces the conversation so room gating stays bound to it. */
export function useMountedSessionId(ctx: ClientContext): string | undefined {
  const source = mountedSessionSource(ctx)
  const [sessionId, setSessionId] = useState(() => readMountedSession(ctx))
  useEffect(() => {
    const sync = () => setSessionId(readMountedSession(ctx))
    mountedSessionListeners.add(sync)
    sync()
    const current = mountedSessionSource(ctx)
    const unsubscribe = typeof current?.subscribe === 'function' ? current.subscribe(sync) : undefined
    return () => { mountedSessionListeners.delete(sync); unsubscribe?.() }
  }, [ctx, source])
  return sessionId
}
/** DSH provides `sidebarRight` on a scoped fiber, not the root plugin context (`ctx.get`). Track it from activation. */
export function installMountedSessionSource(ctx: ClientContext): () => void {
  if (typeof ctx.inject !== 'function') return () => {}
  let unsubscribe: (() => void) | undefined
  let disposed = false
  try {
    const fiber = ctx.inject(['sidebarRight'], (child: unknown) => {
      const scoped = child as { sidebarRight?: ScopedSidebarRight; get?: (name: string) => unknown }
      const service = scoped.sidebarRight ?? (scoped.get?.('sidebarRight') as ScopedSidebarRight | undefined)
      const source = service?.mounted
      if (disposed) return
      injectedMountedSession = source
      injectedSidebarRight = service
      unsubscribe?.()
      unsubscribe = undefined
      const sync = () => { readMountedSessionFrom(source); notifyMountedSession() }
      sync()
      if (typeof source?.subscribe === 'function') unsubscribe = source.subscribe(sync)
    }) as unknown as { dispose?: () => unknown } | undefined
    return () => {
      disposed = true
      unsubscribe?.()
      fiber?.dispose?.()
      injectedMountedSession = undefined
      injectedSidebarRight = undefined
    }
  } catch {
    return () => {}
  }
}

function useActivePanelId(ctx: ClientContext): MainPanelId | null {
  const read = useCallback((): MainPanelId | null => {
    try {
      return (ctx.get?.('layout') as LayoutLike | undefined)?.panelInfo?.getSnapshot?.()?.activePanelId ?? null
    } catch {
      return null
    }
  }, [ctx])
  const [active, setActive] = useState<MainPanelId | null>(read)
  useEffect(() => {
    setActive(read())
    try {
      const info = (ctx.get?.('layout') as LayoutLike | undefined)?.panelInfo
      if (typeof info?.subscribe !== 'function') return undefined
      const unsubscribe = info.subscribe(() => setActive(read()))
      return typeof unsubscribe === 'function' ? () => { try { unsubscribe() } catch {} } : undefined
    } catch {
      return undefined
    }
  }, [ctx, read])
  return active
}

/**
 * The active resident superagent a Session id belongs to, using the roster (`resident !== false`) as the sole source of
 * truth (matching `sessionId`, `id`, or migrated `legacyId` without guessing from session-id prefixes).
 */
export function superagentOfSession(sessionId: string | undefined, superagents: readonly SuperagentRow[]): SuperagentRow | undefined {
  if (!sessionId) return undefined
  const residents = superagents.filter(member => member.role !== 'human' && member.resident !== false)
  return residents.find(member => residentSessionId(member) === sessionId)
    ?? residents.find(member => member.id === sessionId)
    ?? residents.find(member => !!member.legacyId && member.legacyId === sessionId)
}
/**
 * Every superagent the panel knows about, and whether that list has arrived: `state.superagents` first, falling back to
 * `GET superagents` only when `state` did not carry them.
 *
 * `settled` is what a caller must wait for before deciding a Session belongs to nobody: an empty list on the first frame means
 * "not read yet", not "no superagents", and a `session-<uuid>` that is already a resident's would otherwise look bindable.
 */
function useSuperagents(call: Call, state: StateView | undefined, enabled: boolean): {
  members: SuperagentRow[]; settled: boolean; reload: () => Promise<void>
} {
  const hasStateMembers = state?.superagents !== undefined && state.superagents.length > 0
  const pollEnabled = enabled && !hasStateMembers && state !== undefined
  const roster = usePoll(() => call('GET superagents'), [call, pollEnabled], pollEnabled ? 5000 : 0)
  if (hasStateMembers) return { members: state!.superagents, settled: true, reload: async () => {} }
  return { members: roster.data?.superagents ?? state?.superagents ?? [], settled: pollEnabled && roster.settled, reload: roster.reload }
}
function SessionInspectorBody({ sessionId, sessions, status, docked = true, prefetchedMembers, onReloadMembers }: {
  sessionId?: string
  sessions?: Pick<ISessions, 'list'>
  status?: StatusSource
  docked?: boolean
  prefetchedMembers?: readonly SuperagentRow[]
  onReloadMembers?: () => Promise<void>
}) {
  const { call, navigate } = usePanel()
  const { state, reload: reloadState } = usePanelData()
  const polled = useSuperagents(call, state, !!sessionId && prefetchedMembers === undefined)
  const members = prefetchedMembers ?? polled.members
  const member = superagentOfSession(sessionId, members)
  const memberSession = member ? residentSessionId(member) : undefined
  const presence = useSessionPresence(sessions, status, memberSession)
  // Live A2A facts for this specialist, read straight from the Workbench. The hook stays unconditional; it reads nothing
  // until the Session resolves to a superagent.
  const live = useA2ALive({ originSessionIds: memberSession ? [memberSession] : [] })
  const reloadMembers = useCallback(async () => {
    if (onReloadMembers) { await onReloadMembers(); return }
    await reloadState()
    await polled.reload()
  }, [onReloadMembers, reloadState, polled])
  if (!member) return null
  return <div className="dt-session-inspector">
    <style>{sidebarStyles}</style>
    <ConversationRightSidebar docked={docked} mode={{ kind: 'specialist', member, presence,
      tasks: liveSidebarTasks(member.workers), outcomes: liveSidebarOutcomes(member.workers) }}
      members={members} onReloadMembers={reloadMembers}
      gatewayUrl={state?.a2aWorkbenchUrl} a2aTasks={live.tasks} onA2AReload={live.reload}
      onOpenTicket={ticketId => navigate({ page: 'execution', id: ticketId })} />
  </div>
}
/** The inspector bound to the live host: real panel navigation, Session opening and presence for a mounted session. */
function BoundSessionInspector({ t, sessionId, ctx }: { t: T; sessionId?: string; ctx: ClientContext }) {
  const navigate = usePanelNavigate(ctx)
  const openSession = useOpenSession(ctx, t)
  return <PanelProvider t={t} navigate={navigate} openSession={openSession}>
    <SessionInspectorBody sessionId={sessionId} sessions={ctx.sessions} status={sessionStatus(ctx)} docked />
  </PanelProvider>
}
/** Optional right-column body for a superagent Session, used when DSH leaves `rightbar.session` unowned. */
export function SuperagentSessionInspector({ t, sessionId, ctx }: { t: T; sessionId?: string; ctx?: ClientContext }) {
  return ctx ? <BoundSessionInspector t={t} sessionId={sessionId} ctx={ctx} />
    : <PanelProvider t={t}><SessionInspectorBody sessionId={sessionId} docked /></PanelProvider>
}
/** Tab actions DSH's right sidebar gives every guide body; guarded so a host without them degrades cleanly. */
type GuideTabActions = {
  openTab?: (kind: string, options?: { replaceTab?: boolean; params?: unknown }) => void
  close?: () => void
}
interface GuideTabInfo { tab?: { actions?: GuideTabActions } }
type UseGuideTabInfo = () => GuideTabInfo
/** One guide card from DSH's `sidebarRightTabs.guide()`; `kind` is the tab to open and `title()` its native label. */
type NativeGuideEntry = { kind: string; id?: string; title?: () => string }
/** DSH's `sidebarRightTabs` service face; `guide()` lists every guide card shipped by registered tab types. */
type GuideTabs = { guide?: () => readonly NativeGuideEntry[] | undefined }
/** Lazy access: the registry can be provided after this plugin's `apply`, so read it at render time. */
type GetGuideEntries = () => readonly NativeGuideEntry[] | undefined
export interface GuideInspectorProps {
  t?: T
  sessionId?: string
  ctx?: ClientContext
  useTabInfo?: UseGuideTabInfo
  tabInfo?: GuideTabInfo
  getGuideEntries?: GetGuideEntries
}
const fallbackT = ((key: keyof typeof zh) => zh[key]) as T
const FALLBACK_GUIDE_KINDS = [['files', 'sidebarQuickFiles'], ['terminal', 'sidebarQuickTerminal']] as const
/** Registered guide cards first; fall back to files/terminal when the service is absent in tests or minimal hosts. */
function guideQuickEntries(t: T, getGuideEntries?: GetGuideEntries): readonly (readonly [string, string])[] {
  const registered = (getGuideEntries?.() ?? []).flatMap(entry => {
    if (!entry || typeof entry.kind !== 'string') return []
    const label = typeof entry.title === 'function' ? entry.title() : ''
    return typeof label === 'string' && label ? [[entry.kind, label] as const] : []
  })
  return registered.length ? registered : FALLBACK_GUIDE_KINDS.map(([kind, key]) => [kind, t(key)] as const)
}
/** One-click bridges to every native guide card currently registered (Workspace Files, New Terminal, Browser, ...). */
function GuideQuickButtons({ openTab, t, compact, getGuideEntries }: {
  openTab?: GuideTabActions['openTab']
  t: T
  compact?: boolean
  getGuideEntries?: GetGuideEntries
}) {
  return <>
    {guideQuickEntries(t, getGuideEntries).map(([kind, label], index) =>
      <button key={`${kind}:${index}`} type="button" className={compact ? 'dt-rsb-action' : 'dt-si-launch-action'} disabled={!openTab}
        onClick={() => { openTab?.(kind) }}>{label}</button>)}
  </>
}
/**
 * Right-column promotion panel for an ordinary native DSH Session: create a clean `dsh-superagent` Session that
 * inherits context and memory from this conversation (`PUT sessions/:sessionId/resident`), or merge inherited memory
 * into an existing resident superagent's Session (`POST superagents/promote`). In both flows the source Session is
 * archived and future messages are forwarded automatically.
 */
function ResidentBindPanel({ sessionId, members, onDone }: {
  sessionId: string
  members: readonly SuperagentRow[]
  onDone: () => Promise<void>
}) {
  const { t, call, openSession, notify } = usePanel()
  const [target, setTarget] = useState<'new' | 'existing'>('new')
  const [existingId, setExistingId] = useState('')
  const [draft, setDraft] = useState<ResidentDraft>(() => createEmptyResidentDraft())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const choices = members.filter(member => member.role !== 'human' && member.resident !== false)
  const chosen = existingId || choices[0]?.id || ''
  const pmConflict = target === 'new' ? findWorkspacePmConflict(draft.directory, draft.layer, members) : undefined

  const submit = async () => {
    if (busy || pmConflict) return
    setError(undefined)
    if (target === 'existing') {
      if (!chosen) { setError(t('promoteNeedTarget')); return }
      setBusy(true)
      let result: { id: string; sessionId: string }
      try {
        result = await call('POST superagents/promote', {
          body: { sourceSessionId: sessionId, mode: 'inherit', targetSuperagentId: chosen },
        })
      } catch (failure) {
        setError(textOfError(failure))
        setBusy(false)
        return
      }
      const promoted = choices.find(member => member.id === result.id)
      const label = promoted?.name ?? result.id
      notify(t('promoteSucceeded', { name: label }))
      notifyWorkspaceChanged()
      await onDone()
      if (result.sessionId && result.sessionId !== sessionId) {
        try { await openSession(result.sessionId) } catch { notify(t('promoteOpenFailed', { name: label })) }
      }
      setBusy(false)
      return
    }

    if (!draft.name.trim()) { setError(t('residentNameRequired')); return }
    setBusy(true)
    let result: { id: string; sessionId: string }
    try {
      result = await call('PUT sessions/:sessionId/resident', {
        sessionId,
        body: buildBindResidentBody(draft),
      })
    } catch (failure) {
      setError(textOfError(failure))
      setBusy(false)
      return
    }
    const label = draft.name.trim() || result.id
    notify(t('residentBindSucceeded', { name: label }))
    notifyWorkspaceChanged()
    await onDone()
    if (result.sessionId && result.sessionId !== sessionId) {
      try { await openSession(result.sessionId) } catch { notify(t('promoteOpenFailed', { name: label })) }
    }
    setBusy(false)
  }

  return <section className="dt-si-promote" aria-label={t('residentBindTitle')}>
    <h2 className="dt-si-promote-title">{t('residentBindTitle')}</h2>
    <p className="dt-si-promote-hint">{target === 'existing' ? t('residentBindHintExisting') : t('residentBindHint')}</p>
    <div className="dt-si-promote-modes" role="radiogroup" aria-label={t('residentBindTitle')}>
      {(['new', 'existing'] as const).map(mode => <button key={mode} type="button" role="radio" aria-checked={target === mode}
        className="dt-si-promote-mode" data-active={target === mode ? 'true' : undefined} data-bind-target={mode}
        onClick={() => setTarget(mode)}>{mode === 'new' ? t('residentBindTargetNew') : t('residentBindTargetExisting')}</button>)}
    </div>
    {target === 'existing' ? (choices.length
      ? <label className="dt-si-promote-field">{t('promoteSelectSuperagent')}
        <select className="dt-input" aria-label={t('promoteSelectSuperagent')} value={chosen}
          onChange={event => setExistingId(event.target.value)}>
          {choices.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
        </select></label>
      : <p className="dt-si-promote-empty">{t('promoteNoTargets')}</p>)
      : <div className="dt-si-promote-fields">
        <ResidentFormFields draft={draft} onChange={setDraft} members={members} compact />
      </div>}
    {error && <p className="dt-si-promote-error" role="alert">{error}</p>}
    <Button variant="primary" disabled={busy || Boolean(pmConflict)} onClick={() => { void submit() }}>
      {busy ? t('residentBindSubmitting') : t('residentBindSubmit')}</Button>
  </section>
}
/** Whether a Session is one this plugin must not offer to promote: its own, a retired companion's, or a historical worker's. */
export function isPromotableSession(sessionId: string | undefined, members: readonly SuperagentRow[]): boolean {
  if (!sessionId || sessionId.startsWith('orchestrator-') || sessionId.startsWith('superagent-companion-') || sessionId.startsWith('worker-')) return false
  return !superagentOfSession(sessionId, members)
}
/** Guide body without a hook: called with either the slot-injected `tabInfo` or the framework-bound hook's result. */
function GuideInspectorBody({ t, sessionId, ctx, tabInfo, getGuideEntries }: Omit<GuideInspectorProps, 'useTabInfo'> & { tabInfo?: GuideTabInfo }) {
  const text = t ?? fallbackT
  const openTab = tabInfo?.tab?.actions?.openTab
  return <BoundGuideInspector t={text} sessionId={sessionId} ctx={ctx} openTab={openTab} getGuideEntries={getGuideEntries} />
}
function BoundGuideProvider({ t: text, ctx, children }: { t: T; ctx: ClientContext; children: ReactNode }) {
  const navigate = usePanelNavigate(ctx)
  const openSession = useOpenSession(ctx, text)
  return <PanelProvider t={text} navigate={navigate} openSession={openSession}>{children}</PanelProvider>
}
/** The guide body proper, which needs the panel: the roster that decides whether a Session is already a superagent's. */
function BoundGuideInspector({ t: text, sessionId, ctx, openTab, getGuideEntries }: { t: T; sessionId?: string
  ctx?: ClientContext; openTab?: GuideTabActions['openTab']; getGuideEntries?: GetGuideEntries }) {
  // Reuse the panel already around this body when there is one: a nested provider would poll `GET state` a second time, every
  // interval, for a column that only needs the roster this body reads.
  const enclosing = useEnclosingPanel()
  const panels = <GuideInspectorPanels t={text} sessionId={sessionId} ctx={ctx} openTab={openTab} getGuideEntries={getGuideEntries} />
  if (enclosing) return panels
  return ctx ? <BoundGuideProvider t={text} ctx={ctx}>{panels}</BoundGuideProvider> : <PanelProvider t={text}>{panels}</PanelProvider>
}
/** The panel-aware body: resident Sessions get the full inspector, ordinary ones the quick launches and resident-bind panel. */
function GuideInspectorPanels({ t: text, sessionId, ctx, openTab, getGuideEntries }: { t: T; sessionId?: string
  ctx?: ClientContext; openTab?: GuideTabActions['openTab']; getGuideEntries?: GetGuideEntries }) {
  const { call } = usePanel()
  const { state, reload: reloadState } = usePanelData()
  const { members, settled, reload: reloadRoster } = useSuperagents(call, state, !!sessionId)
  const reloadMembers = useCallback(async () => {
    await reloadState()
    await reloadRoster()
  }, [reloadState, reloadRoster])
  const resident = superagentOfSession(sessionId, members)
  if (resident) return <>
    <style>{sidebarStyles}</style>
    <div className="dt-si-root">
      <div className="dt-si-body">
        <SessionInspectorBody sessionId={sessionId} sessions={ctx?.sessions} status={ctx ? sessionStatus(ctx) : undefined}
          docked prefetchedMembers={members} onReloadMembers={reloadMembers} />
      </div>
      {openTab ? <div className="dt-si-quickbar">
        <span className="dt-si-quickbar-label">{text('sidebarQuickTitle')}</span>
        <GuideQuickButtons openTab={openTab} t={text} compact getGuideEntries={getGuideEntries} />
      </div> : null}
    </div>
  </>
  return <>
    <style>{sidebarStyles}</style>
    <div className="dt-si-launch">
      <h2 className="dt-si-launch-title">{text('sidebarQuickTitle')}</h2>
      <p className="dt-si-launch-hint">{openTab ? text('sidebarQuickHint') : text('sidebarQuickUnavailable')}</p>
      <div className="dt-si-launch-actions"><GuideQuickButtons openTab={openTab} t={text} getGuideEntries={getGuideEntries} /></div>
      {/* Never offer the bind panel before the roster has arrived: on the first frame every Session looks like nobody's. */}
      {sessionId && settled && isPromotableSession(sessionId, members) && (
        <ResidentBindPanel sessionId={sessionId} members={members} onDone={reloadMembers} />
      )}
    </div>
  </>
}
/** Split out so the injected hook is called unconditionally in exactly one component (React Rules of Hooks). */
function GuideInspectorWithTab({ useTabInfo, ...rest }: GuideInspectorProps & { useTabInfo: UseGuideTabInfo }) {
  const info = useTabInfo()
  return <GuideInspectorBody {...rest} tabInfo={rest.tabInfo ?? info} />
}
/** The right-sidebar tab body: full inspector for our Sessions, native quick launches for all others. */
export function GuideInspector(props: GuideInspectorProps): ReactNode {
  return typeof props.useTabInfo === 'function'
    ? <GuideInspectorWithTab {...props} useTabInfo={props.useTabInfo} />
    : <GuideInspectorBody t={props.t} sessionId={props.sessionId} ctx={props.ctx} tabInfo={props.tabInfo} getGuideEntries={props.getGuideEntries} />
}
type GuideComponentProps = GuideInspectorProps & { [key: string]: unknown }
type SlotAccess = {
  inject?: (name: string, register: () => void) => () => void
  register?: (options: Record<string, unknown>, component: (props: GuideComponentProps) => ReactNode) => () => void
}
/** Right-sidebar tab kind of our inspector; it is deliberately not DSH's built-in `guide` kind. */
export const INSPECTOR_TAB_KIND = 'dsh-superagent-inspector'
/** Implementation identity of the inspector type; also the key of its body/title slots. */
export const INSPECTOR_TAB_ID = 'dsh-superagent-inspector'
/** Rendered by our title slot so client CSS can hide the native close control for this tab. */
export const INSPECTOR_TAB_TITLE_ATTR = 'data-dsh-superagent-tab-title'
type InspectorTabDefinition = { id: string; kind: string; priority: 'extension'; title: () => string }
type InspectorTabRegistry = { register?: (definition: InspectorTabDefinition) => () => void }
type InspectorTabRecord = { id: string; kind: string }
type InspectorSidebarRight = {
  openTab?: (kind: string, options?: { replaceTab?: string }) => void
  focus?: (tabId: string) => void
  active?: () => InspectorTabRecord | undefined
  tabsIn?: (sessionId: string) => readonly InspectorTabRecord[]
  isExpanded?: () => boolean
  mounted?: { getSnapshot?: () => string | undefined; subscribe?: (listener: () => void) => () => void }
  openTabs?: { subscribe?: (listener: () => void) => () => void }
}

function InspectorTabTitle({ label }: { label: string }) {
  return <>
    <style>{`[data-dockkit-tab]:has([${INSPECTOR_TAB_TITLE_ATTR}]) [data-dockkit-tab-close] { display: none !important; }`}</style>
    <span {...{ [INSPECTOR_TAB_TITLE_ATTR]: '' }}>{label}</span>
  </>
}

/**
 * Keep the inspector as the first right-sidebar tab next to DSH's native tabs.
 *
 * DSH 0.3 has no generic "pinned" tab flag: the only tab that cannot be closed is the native `guide` tab.
 * So on the first expansion (where DSH seeds the guide at index 0) we open our page in the guide's slot
 * (`replaceTab`, so it takes tab 0 and is focused), then reopen the guide as the peer tab. If our tab is
 * later closed through a route the hidden close button does not cover (menu or shortcut), the same pass
 * restores it. Nothing here touches the guide's contents: the native guide page renders itself.
 */
export function installInspectorTabPresence(sb: InspectorSidebarRight | undefined): () => void {
  if (!sb || typeof sb.openTab !== 'function' || typeof sb.tabsIn !== 'function') return () => {}
  // Bind the receiver: these methods read `this.adopted` on the real controller.
  const openTab = sb.openTab.bind(sb)
  const tabsIn = sb.tabsIn.bind(sb)
  const active = typeof sb.active === 'function' ? sb.active.bind(sb) : undefined
  let applying = false
  let disposed = false
  const reported = new Set<string>()
  const report = (stage: string, error: unknown): void => {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    const key = `${stage}:${detail}`
    if (reported.has(key)) return
    reported.add(key)
    console.error(`[dsh-superagent] inspector tab ${stage} failed:`, error)
  }
  let scheduled = false
  // Never mutate the layout inside a sidebar store notification: SidebarRightController's adopt sync
  // notifies `openTabs` before it reconciles `tabDomain.sync(layout)`, so a synchronous openTab here is
  // overwritten by the outer stale sync and leaves the new tab without a committed occurrence.
  const schedule = (): void => {
    if (disposed || scheduled) return
    scheduled = true
    const run = (): void => { scheduled = false; if (!disposed) ensure() }
    if (typeof queueMicrotask === 'function') queueMicrotask(run)
    else setTimeout(run, 0)
  }
  const ensure = (): void => {
    if (disposed || applying) return
    let sessionId: string | undefined
    try { sessionId = sb.mounted?.getSnapshot?.() } catch (error) { report('mounted snapshot', error); return }
    if (!sessionId) return
    try { if (typeof sb.isExpanded === 'function' && !sb.isExpanded()) return } catch (error) { report('isExpanded', error); return }
    let tabs: readonly InspectorTabRecord[]
    // Call through `sb` (or bind): SidebarRightController's methods read `this.adopted`.
    try { tabs = tabsIn(sessionId) } catch (error) { report('tabsIn', error); return }
    if (!tabs || tabs.length === 0) return
    if (tabs.some(tab => tab.kind === INSPECTOR_TAB_KIND)) return
    applying = true
    try {
      // Capture what was active before placement: reopening the guide or focusing our own tab must not steal
      // the user's focus from an unrelated tab (timeline, files, terminal, ...).
      let prevActive: InspectorTabRecord | undefined
      try { prevActive = active?.() } catch (error) { report('active', error) }
      const guide = tabs.find(tab => tab.kind === 'guide')
      openTab(INSPECTOR_TAB_KIND, guide ? { replaceTab: guide.id } : undefined)
      if (guide) openTab('guide')
      const mine = tabsIn(sessionId).find(tab => tab.kind === INSPECTOR_TAB_KIND)
      const keepPriorFocus = prevActive !== undefined && prevActive.kind !== 'guide' && prevActive.kind !== INSPECTOR_TAB_KIND
      if (keepPriorFocus) sb.focus?.(prevActive!.id)
      else if (mine) sb.focus?.(mine.id)
    } catch (error) {
      report('placement', error)
    } finally { applying = false }
  }
  const unsubscribes: (() => void)[] = []
  try { const off = sb.mounted?.subscribe?.(schedule); if (typeof off === 'function') unsubscribes.push(off) }
  catch (error) { report('mounted subscribe', error) }
  try { const off = sb.openTabs?.subscribe?.(schedule); if (typeof off === 'function') unsubscribes.push(off) }
  catch (error) { report('openTabs subscribe', error) }
  const timer = typeof setInterval === 'function' ? setInterval(schedule, 1000) : undefined
  schedule()
  return () => {
    disposed = true
    if (timer !== undefined) clearInterval(timer)
    for (const off of unsubscribes) { try { off() } catch (error) { report('unsubscribe', error) } }
  }
}

/** Register the inspector's tab type with DSH's official registry and keep it present; services may arrive later. */
function registerInspectorTabType(ctx: ClientContext, t: T): () => void {
  const disposers: (() => void)[] = []
  const keep = (value: unknown): void => { if (typeof value === 'function') disposers.push(value as () => void) }
  const register = (registry: unknown): (() => void) => {
    const typed = registry as InspectorTabRegistry | undefined
    if (typeof typed?.register !== 'function') return () => {}
    try {
      const dispose = typed.register({
        id: INSPECTOR_TAB_ID, kind: INSPECTOR_TAB_KIND, priority: 'extension',
        title: () => t('sidebarInspectorTab'),
      })
      return typeof dispose === 'function' ? dispose : () => {}
    } catch (error) {
      console.error('[dsh-superagent] inspector tab type registration failed:', error)
      return () => {}
    }
  }
  const bind = (scoped: unknown, registerType: () => () => void): void => {
    const child = scoped as { effect?: (fn: () => () => void, label?: string) => (() => void) | void }
    if (typeof child.effect === 'function') keep(child.effect(registerType, 'dsh-superagent: inspector rightbar tab'))
    else registerType()
  }
  try {
    if (typeof ctx.inject === 'function') {
      const spawn = (deps: string[], callback: (child: unknown) => void): void => {
        const fiber = ctx.inject!(deps, callback as never) as unknown as { dispose?: () => unknown }
        if (fiber && typeof fiber.dispose === 'function') keep(() => { void fiber.dispose!() })
      }
      spawn(['sidebarRightTabs'], (child) => {
        const scoped = child as { sidebarRightTabs?: unknown; get?: (name: string) => unknown }
        bind(child, () => register(scoped.sidebarRightTabs ?? scoped.get?.('sidebarRightTabs')))
      })
      spawn(['sidebarRight'], (child) => {
        const scoped = child as { sidebarRight?: unknown; get?: (name: string) => unknown }
        bind(child, () => installInspectorTabPresence(
          (scoped.sidebarRight ?? scoped.get?.('sidebarRight')) as InspectorSidebarRight | undefined))
      })
    } else {
      // Minimal hosts and unit tests can pass an already-provided service without a Cordis injector.
      keep(register(ctx.get?.('sidebarRightTabs')))
      keep(installInspectorTabPresence(ctx.get?.('sidebarRight') as InspectorSidebarRight | undefined))
    }
  } catch (error) {
    console.error('[dsh-superagent] inspector rightbar tab setup failed:', error)
  }
  return () => { for (const dispose of disposers) { try { dispose() } catch {} } }
}

/**
 * Add a 1:1 inspector to DSH's native session rightbar as a real right-sidebar tab.
 *
 * `rightbar.session` stays a high-priority fallback: DSH's shipped sidebar owns that seat at priority 0
 * and wins. The inspector itself is a peer of the native guide/files/terminal/browser tab types,
 * registered through DSH's two-stage tab contract (type definition + keyed body/title slots) with its
 * own id and kind. We no longer register or select `sidebar.right.tab.guide`, so the native guide page
 * renders its own Files/Terminal/Browser cards again. Quick-launch buttons open sibling tabs and never
 * replace or close the inspector.
 */
const BACK_TO_DIRECT_CSS = `
.dt-native-back-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  height: 28px; padding: 0 10px; border: 0; border-radius: 14px;
  background: transparent; color: var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary));
  font: inherit; font-size: 12px; line-height: 18px; white-space: nowrap; cursor: pointer;
}
.dt-native-back-btn:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.05)); color: var(--dsw-alias-label-primary); }
.dt-native-back-btn:active { background: var(--dsw-alias-interactive-bg-active, rgba(0, 0, 0, 0.08)); }
.dt-native-back-btn:focus-visible { outline: 2px solid var(--dt-accent, var(--dsw-alias-brand-primary, #2f6feb)); outline-offset: 2px; }
@media (max-width: 767px) {
  .dt-native-back-btn { flex: none; max-width: 7.5em; padding: 0 8px; min-width: 0; }
  .dt-native-back-btn span { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
}
.dt-native-btn-dot {
  width: 6px; height: 6px; border-radius: 50%; flex: none;
  background: var(--dt-accent, var(--dsw-alias-brand-primary, #2f6feb));
  animation: dt-native-btn-pulse 1.4s ease-in-out infinite;
}
@keyframes dt-native-btn-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
@media (prefers-reduced-motion: reduce) { .dt-native-btn-dot { animation: none; } }
`

function findDirectPmBySession(sessionId: string | undefined): SuperagentRow | undefined {
  if (!sessionId) return undefined
  const member = getSharedPanelState()?.superagents?.find(
    (row: SuperagentRow) => residentSessionId(row) === sessionId || row.id === sessionId,
  )
  return member && isDirectRoomPm(member) ? member : undefined
}

function residentPmSignature(): string {
  const rows = getSharedPanelState()?.superagents ?? []
  return rows.filter(row => isDirectRoomPm(row)).map(row => `${row.id}:${residentSessionId(row)}`).sort().join('|')
}

/** Single toggle button injected into a resident PM's native Session header to switch between 1:1 Direct Room and native session. */
export function DirectModeToggleAction({ t, sessionId, ctx }: { t: T; sessionId?: string; ctx?: ClientContext }): ReactNode {
  const state = useSharedPanelState()
  const sessions = ctx?.sessions
  const status = ctx ? sessionStatus(ctx) : undefined
  useTick(sessions?.list)
  useTick(status)
  const member = sessionId
    ? state?.superagents?.find((row: SuperagentRow) => residentSessionId(row) === sessionId || row.id === sessionId)
    : undefined
  const resolvedSessionId = member ? (residentSessionId(member) || sessionId) : sessionId
  const mode = useDirectMode(resolvedSessionId)
  if (!member || !isDirectRoomPm(member) || !resolvedSessionId) return null
  const row = sessionRowOf(sessions, resolvedSessionId)
  const statusEntry = status?.getSnapshot?.()?.get?.(resolvedSessionId)
  const running = (statusEntry?.running ?? row?.running) === true
  const inDirect = mode === 'direct'
  const onToggle = () => {
    primeDirectRoom(member, member.id)
    toggleDirectMode(resolvedSessionId)
  }
  return <>
    <style>{BACK_TO_DIRECT_CSS}</style>
    <button type="button" className="dt-native-back-btn" data-testid="dt-native-direct-toggle"
      aria-pressed={inDirect}
      title={inDirect ? t('directOpenNativeSessionTitle') : t('directBackToDirectTitle')}
      aria-label={inDirect ? t('directOpenNativeSession') : t('directBackToDirect')}
      onClick={onToggle}>
      <Icon name={inDirect ? 'session' : 'chevron-left'} size={14} />
      <span>{inDirect ? t('directOpenNativeSession') : t('directBackToDirect')}</span>
      {running && <span className="dt-native-btn-dot" data-testid="dt-native-direct-running-dot" aria-hidden="true" />}
    </button>
  </>
}

/** Mounted 1:1 Direct Room embedded inside DSH's native Session `conversation.composer` chain slot. */
function MountedDirectEmbed({ ctx, t, superagentId, sessionId }: {
  ctx: ClientContext; t: T; superagentId: string; sessionId: string
}) {
  const openSession = useOpenSession(ctx, t)
  const navigate = usePanelNavigate(ctx)
  const sidebarRight = useSidebarRight(ctx)
  return <PanelProvider t={t} openSession={openSession} navigate={navigate}>
    <DirectRoomEmbed superagentId={superagentId} sessionId={sessionId} sessions={ctx.sessions}
      status={sessionStatus(ctx)} sidebarRight={sidebarRight} />
  </PanelProvider>
}

export function registerSessionSidebar(ctx: ClientContext, t: T): () => void {
  const slots = ctx.slots as unknown as SlotAccess | undefined
  if (!slots?.inject || !slots.register) return () => {}
  const getGuideEntries: GetGuideEntries = () => (ctx.get?.('sidebarRightTabs') as GuideTabs | undefined)?.guide?.()
  const disposeRightbar = slots.inject('rightbar.session', () => slots.register!({ name: 'rightbar.session', priority: 1_000_000, locale: NS },
    (props: GuideComponentProps) => <SuperagentSessionInspector t={t} sessionId={props.sessionId} ctx={ctx} />))
  const disposeBody = slots.inject('sidebar.right.pane.tab', () => slots.register!({
    name: 'sidebar.right.pane.tab', key: INSPECTOR_TAB_ID, locale: NS,
  }, (props: GuideComponentProps) => <GuideInspector t={t} sessionId={props.sessionId} ctx={ctx}
    useTabInfo={props.useTabInfo} tabInfo={props.tabInfo} getGuideEntries={getGuideEntries} />))
  const disposeTitle = slots.inject('sidebar.right.pane.tab.title', () => slots.register!({
    name: 'sidebar.right.pane.tab.title', key: INSPECTOR_TAB_ID, locale: NS,
  }, () => <InspectorTabTitle label={t('sidebarInspectorTab')} />))
  let disposeHeaderToggle: () => void = () => {}
  try {
    disposeHeaderToggle = slots.inject('conversation.session.header.actions', () => slots.register!({
      name: 'conversation.session.header.actions', id: 'dsh-superagent-direct-toggle', order: 100, locale: NS,
      inject: (sessionId?: string) => ({ sessionId }),
    }, (props: GuideComponentProps) => <DirectModeToggleAction t={t} sessionId={props.sessionId} ctx={ctx} />))
  } catch {
    // Optional slot: hosts without `conversation.session.header.actions` keep the sidebar/inspector entry points.
  }
  let disposeComposer: () => void = () => {}
  let disposed = false
  const mountComposer = () => {
    disposeComposer()
    disposeComposer = () => {}
    if (disposed) return
    try {
      disposeComposer = slots.inject!('conversation.composer', () => slots.register!({
        name: 'conversation.composer',
        id: 'dsh-superagent-direct-composer',
        priority: 10,
        locale: NS,
        select: (owner: { sessionId?: string }) => {
          const sid = owner?.sessionId
          const member = findDirectPmBySession(sid)
          if (!member || !sid) return null
          const resolvedSessionId = residentSessionId(member) || sid
          if (getDirectMode(resolvedSessionId) !== 'direct') return null
          return { superagentId: member.id, sessionId: resolvedSessionId }
        },
      }, (props: GuideComponentProps & { matched?: { superagentId: string; sessionId: string } }) =>
        props.matched ? <MountedDirectEmbed ctx={ctx} t={t} superagentId={props.matched.superagentId} sessionId={props.matched.sessionId} /> : null))
    } catch {
      // Optional slot: hosts without `conversation.composer` still run the native session view.
    }
  }
  mountComposer()
  let lastPmSig = residentPmSignature()
  const unsubscribeMode = subscribeDirectMode(mountComposer)
  const unsubscribeState = subscribeSharedPanelState(() => {
    const nextSig = residentPmSignature()
    if (nextSig === lastPmSig) return
    lastPmSig = nextSig
    mountComposer()
  })
  const disposeType = registerInspectorTabType(ctx, t)
  return () => {
    disposed = true
    unsubscribeState()
    unsubscribeMode()
    disposeType()
    disposeComposer()
    disposeHeaderToggle()
    disposeTitle()
    disposeBody()
    disposeRightbar()
  }
}

/** Mounted management/settings panel wrapper. */
function Mounted({ ctx, t }: { ctx: ClientContext; t: T }) {
  const openSession = useOpenSession(ctx, t)
  const openGroupChat = useCallback((teamId: string) => {
    requestGroupChat(teamId)
    selectPanel(ctx, GROUP_PANEL_ID)
  }, [ctx])
  const openOffice = useCallback(() => { selectPanel(ctx, OFFICE_PANEL_ID) }, [ctx])
  const form = usePageForm(ctx.get?.('configForms')?.get<Record<string, unknown>>(ENTRY))
  return <App t={t} openSession={openSession} openGroupChat={openGroupChat} openOffice={openOffice} deploymentForm={form} />
}

/** Mounted 2.5D Unattended Command Office panel; mounts only when the user selects OFFICE_PANEL_ID. */
function MountedOffice({ ctx, t }: { ctx: ClientContext; t: T }) {
  const openSession = useOpenSession(ctx, t)
  const navigate = usePanelNavigate(ctx)
  const openGroupChat = useCallback((teamId: string) => {
    requestGroupChat(teamId)
    selectPanel(ctx, GROUP_PANEL_ID)
  }, [ctx])
  return <PanelProvider t={t} openSession={openSession} navigate={navigate}>
    <OfficePanelHost sessions={ctx.sessions} onSwitchAttended={() => selectPanel(ctx, PANEL_ID)} openGroupChat={openGroupChat} />
  </PanelProvider>
}

/** Mounted dedicated Group Chat panel, completely separate from the settings/management tabs. */
function MountedGroupChat({ ctx, t }: { ctx: ClientContext; t: T }) {
  const openSession = useOpenSession(ctx, t)
  const navigate = usePanelNavigate(ctx)
  const groupId = useSelectedGroup()
  const sessionId = useMountedSessionId(ctx)
  return <PanelProvider t={t} openSession={openSession} navigate={navigate}>
    <GroupChatPage teamId={groupId} sessionId={sessionId} sessions={ctx.sessions} onOpenManage={() => selectPanel(ctx, PANEL_ID)} />
  </PanelProvider>
}

function MountedRoster({ ctx, t, wide, bindScrollerRef, onSwitchToNative }: {
  ctx: ClientContext; t: T; wide: boolean; bindScrollerRef?: (el: HTMLElement | null) => void
  onSwitchToNative?: () => void
}) {
  const openSession = useOpenSession(ctx, t)
  const navigate = usePanelNavigate(ctx)
  const activePanel = useActivePanelId(ctx)
  const groupId = useSelectedGroup()
  return <PanelProvider t={t} openSession={openSession} navigate={navigate}>
    <style>{`${rosterStyles}\n${rosterMotionTokens}`}</style>
    <Roster wide={wide} sessions={ctx.sessions} status={sessionStatus(ctx)}
      bindScrollerRef={bindScrollerRef}
      activeGroupId={activePanel === GROUP_PANEL_ID ? groupId : undefined}
      inConversation={activePanel === null}
      openGroup={id => { requestGroupChat(id); selectPanel(ctx, GROUP_PANEL_ID) }}
      openDirect={id => {
        const member = getSharedPanelState()?.superagents?.find((row: SuperagentRow) => row.id === id || residentSessionId(row) === id)
        const sid = member ? (residentSessionId(member) || id) : id
        if (member) {
          primeDirectRoom(member, id)
          if (member.directRoomId) prefetchRoomSnapshot(member.directRoomId, { includeApprovals: false })
        }
        setDirectMode(sid, 'direct')
        void openSession(sid)
      }}
      openTeam={() => selectPanel(ctx, PANEL_ID)}
      onSwitchToNative={onSwitchToNative} />
  </PanelProvider>
}

function MountedRosterWithScroller({ ctx, t, wide, useSectionScroller, onSwitchToNative }: {
  ctx: ClientContext; t: T; wide: boolean; useSectionScroller: UseSectionScroller
  onSwitchToNative?: () => void
}) {
  const scroller = useSectionScroller()
  const bindScrollerRef = scroller && typeof scroller.bindScrollerRef === 'function' ? scroller.bindScrollerRef : undefined
  return <MountedRoster ctx={ctx} t={t} wide={wide} bindScrollerRef={bindScrollerRef} onSwitchToNative={onSwitchToNative} />
}

function SidebarWorkspaces({ ctx, t, wide, useSectionScroller, onSwitchToNative }: {
  ctx: ClientContext; t: T; wide: boolean; useSectionScroller?: UseSectionScroller
  onSwitchToNative?: () => void
}) {
  return typeof useSectionScroller === 'function'
    ? <MountedRosterWithScroller ctx={ctx} t={t} wide={wide} useSectionScroller={useSectionScroller} onSwitchToNative={onSwitchToNative} />
    : <MountedRoster ctx={ctx} t={t} wide={wide} onSwitchToNative={onSwitchToNative} />
}

/**
 * Owns the single `sidebar.workspaces` seat without permanently shadowing DSH's native session browser.
 *
 * `slots.inject` remains the declaration wait: while the slot exists we register the Roster at the
 * deliberately lower priority in roster mode; switching to native disposes only our entry, so DSH's
 * shipped priority-0 occupant becomes the winner again. The native header has no public slot, so its
 * return button is a small DOM contribution observed on the stable `data-sidebar-workspace-header`.
 */
export function installWorkspaceViewController(ctx: ClientContext, t: T): SidebarWorkspaceViewController {
  const slots = ctx.slots as unknown as SlotAccess | undefined
  let mode = readWorkspaceViewMode()
  let slotAvailable = false
  let rosterDispose: (() => void) | undefined
  let observer: MutationObserver | undefined
  let nativeButton: HTMLButtonElement | undefined
  let nativeStyle: HTMLStyleElement | undefined
  let disposed = false

  function reportRegistrationError(error: unknown): void {
    reportClientDiagnostic(ctx, {
      event: 'workspace-view-registration-error',
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    })
    console.error('[dsh-superagent] sidebar.workspaces roster registration failed:', error)
  }

  function registerRoster(): (() => void) | undefined {
    if (!slots?.register) return undefined
    const component = (props: { wide?: boolean; useSectionScroller?: UseSectionScroller }) =>
        <RosterBoundary t={t} onError={(error, info) => reportClientDiagnostic(ctx, {
          event: 'roster-boundary-error',
          slot: WORKSPACES_SLOT,
          message: error instanceof Error ? error.message : String(error),
          stack: [error instanceof Error ? error.stack : undefined, info.componentStack].filter(Boolean).join('\n'),
        })}>
          <SidebarWorkspaces ctx={ctx} t={t} wide={props?.wide !== false}
            useSectionScroller={props?.useSectionScroller} onSwitchToNative={() => setMode('native')} />
        </RosterBoundary>
    return slots.register({ name: WORKSPACES_SLOT, priority: WORKSPACES_PRIORITY },
      component as unknown as (props: GuideComponentProps) => ReactNode)
  }

  function removeNativeButton(): void {
    observer?.disconnect()
    observer = undefined
    if (nativeButton?.isConnected) nativeButton.remove()
    nativeButton = undefined
    if (nativeStyle?.isConnected) nativeStyle.remove()
    nativeStyle = undefined
  }

  function ensureNativeStyle(): void {
    if (typeof document === 'undefined' || !document.head) return
    if (document.head.querySelector(`style[${NATIVE_SWITCH_STYLE_ATTR}]`)) return
    const style = document.createElement('style')
    style.setAttribute(NATIVE_SWITCH_STYLE_ATTR, '')
    style.textContent = rosterStyles
    document.head.append(style)
    nativeStyle = style
  }

  function syncNativeButton(): void {
    if (disposed || mode !== 'native' || !slotAvailable || typeof document === 'undefined') {
      removeNativeButton()
      return
    }
    if (nativeButton && (!nativeButton.isConnected || !nativeButton.closest('[data-sidebar-workspace-header]'))) {
      nativeButton = undefined
    }
    if (!nativeButton) {
      // Another controller in this page may already own the marker; reuse it instead of adding a twin.
      nativeButton = document.querySelector<HTMLButtonElement>(`button[${NATIVE_SWITCH_ATTR}]`) ?? undefined
    }
    const header = nativeButton?.closest<HTMLElement>('[data-sidebar-workspace-header]')
      ?? document.querySelector<HTMLElement>('[data-sidebar-workspace-header]')
    if (!observer && typeof MutationObserver === 'function' && document.body) {
      observer = new MutationObserver(() => syncNativeButton())
      observer.observe(document.body, { childList: true, subtree: true })
    }
    if (!header) return
    ensureNativeStyle()
    if (!nativeButton) {
      const button = document.createElement('button')
      button.type = 'button'
      button.setAttribute(NATIVE_SWITCH_ATTR, '')
      button.addEventListener('click', () => setMode('roster'))
      nativeButton = button
    }
    // headerActions is a 60px overflow-hidden cluster that already holds view options and add-workspace.
    // A full-width switch inside it clips those controls, so the return control stays a 28px sibling.
    const actions = header.querySelector(':scope > div:last-of-type')
    nativeButton.className = 'dt-roster-native-return'
    nativeButton.title = t('sidebarSwitchToRoster')
    nativeButton.setAttribute('aria-label', t('sidebarSwitchToRoster'))
    if (!nativeButton.querySelector('svg')) {
      const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      icon.setAttribute('width', '16')
      icon.setAttribute('height', '16')
      icon.setAttribute('viewBox', '0 0 16 16')
      icon.setAttribute('fill', 'none')
      icon.setAttribute('stroke', 'currentColor')
      icon.setAttribute('stroke-width', '1.5')
      icon.setAttribute('stroke-linecap', 'round')
      icon.setAttribute('stroke-linejoin', 'round')
      icon.setAttribute('aria-hidden', 'true')
      icon.innerHTML = '<circle cx="6" cy="5.25" r="2.25"/><path d="M2.25 13c.45-2.1 1.9-3.25 3.75-3.25S9.3 10.9 9.75 13"/><circle cx="11.25" cy="6" r="1.75"/><path d="M10.75 10.1c1.35.25 2.4 1.15 2.75 2.9"/>'
      const caption = document.createElement('span')
      caption.className = 'dt-roster-sr'
      caption.textContent = t('sidebarSwitchToRosterShort')
      nativeButton.replaceChildren(icon, caption)
    }
    if (actions?.contains(nativeButton) || nativeButton.parentElement !== header) {
      header.insertBefore(nativeButton, header.firstChild)
    }
  }

  function sync(): void {
    if (disposed) return
    const shouldRenderRoster = mode === 'roster' && slotAvailable
    if (shouldRenderRoster && !rosterDispose) {
      try { rosterDispose = registerRoster() }
      catch (error) { reportRegistrationError(error) }
    } else if (!shouldRenderRoster && rosterDispose) {
      const dispose = rosterDispose
      rosterDispose = undefined
      try { dispose() }
      catch (error) { reportRegistrationError(error) }
    }
    syncNativeButton()
  }

  function setMode(next: SidebarWorkspaceViewMode, options: { persist?: boolean; broadcast?: boolean } = {}): void {
    if (disposed || mode === next) return
    mode = next
    if (options.persist !== false) writeWorkspaceViewMode(next)
    if (options.broadcast !== false && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      try { window.dispatchEvent(new CustomEvent(WORKSPACE_VIEW_EVENT, { detail: next })) }
      catch { /* A restricted host must still apply the local switch. */ }
    }
    sync()
  }

  function setSlotAvailable(value: boolean): void {
    if (disposed || slotAvailable === value) return
    slotAvailable = value
    sync()
  }

  const onViewChange = (event: Event): void => {
    const detail = (event as CustomEvent<unknown>).detail
    const next = typeof detail === 'string' ? detail
      : detail && typeof detail === 'object' && 'mode' in detail ? (detail as { mode?: unknown }).mode : undefined
    if (next === 'roster' || next === 'native') setMode(next, { persist: false, broadcast: false })
  }
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== WORKSPACE_VIEW_STORAGE_KEY && event.key !== null) return
    setMode(normalizedWorkspaceViewMode(event.newValue), { persist: false, broadcast: false })
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener(WORKSPACE_VIEW_EVENT, onViewChange)
    window.addEventListener('storage', onStorage)
  }

  let disposeSlotWatch: () => void
  if (typeof slots?.inject === 'function') {
    const dispose = slots.inject(WORKSPACES_SLOT, () => {
      setSlotAvailable(true)
      return () => setSlotAvailable(false)
    })
    disposeSlotWatch = typeof dispose === 'function' ? dispose : () => {}
  } else {
    setSlotAvailable(true)
    disposeSlotWatch = () => {}
  }

  return {
    getMode: () => mode,
    setMode: next => setMode(next),
    switchToNative: () => setMode('native'),
    switchToRoster: () => setMode('roster'),
    dispose: () => {
      if (disposed) return
      disposed = true
      try { disposeSlotWatch() } catch (error) { reportRegistrationError(error) }
      removeNativeButton()
      if (rosterDispose) {
        const dispose = rosterDispose
        rosterDispose = undefined
        try { dispose() } catch (error) { reportRegistrationError(error) }
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(WORKSPACE_VIEW_EVENT, onViewChange)
        window.removeEventListener('storage', onStorage)
      }
    },
  }
}

/** Mounted H5 shell.bottom command bar reusing shared panel state without starting a second poll. */
function MountedMobileBar({ ctx, t }: { ctx: ClientContext; t: T }) {
  const activePanel = useActivePanelId(ctx)
  const select = useCallback((id: MainPanelId | null) => {
    try {
      const layout = ctx.get?.('layout') as LayoutLike | undefined
      layout?.selectPanel?.(id)
      if (id === PANEL_ID || id === GROUP_PANEL_ID || id === OFFICE_PANEL_ID) layout?.closeRightbar?.()
    } catch {}
  }, [ctx])
  const toggleSidebar = useCallback(() => {
    try { (ctx.get?.('layout') as LayoutLike | undefined)?.toggleSidebar?.() } catch {}
  }, [ctx])
  const closeRightbar = useCallback(() => {
    try { (ctx.get?.('layout') as LayoutLike | undefined)?.closeRightbar?.() } catch {}
  }, [ctx])
  return <MobileCommandBar t={t} activePanelId={activePanel} panelId={PANEL_ID} groupPanelId={GROUP_PANEL_ID}
    selectPanel={select} toggleSidebar={toggleSidebar} closeRightbar={closeRightbar} />
}

function readWorkspaceOccupants(slots: SlotDiagnosticsAccess | undefined): {
  canInspect: boolean
  active: boolean
  occupants: DiagnosticOccupant[]
} {
  if (!slots) return { canInspect: false, active: true, occupants: [] }
  const snapshotFn = typeof slots.snapshot === 'function' ? slots.snapshot.bind(slots) : undefined
  const entriesOfSlotFn = typeof slots.entriesOfSlot === 'function' ? slots.entriesOfSlot.bind(slots) : undefined
  if (!snapshotFn && !entriesOfSlotFn) return { canInspect: false, active: true, occupants: [] }
  let occupants: DiagnosticOccupant[] = []
  let active = false
  try {
    if (snapshotFn) {
      const nodes = snapshotFn(WORKSPACES_SLOT)
      const node = Array.isArray(nodes) ? nodes.find(item => item?.type === 'slot' && item?.name === WORKSPACES_SLOT) ?? nodes[0] : undefined
      if (Array.isArray(node?.occupants)) {
        occupants = (node.occupants as readonly DiagnosticOccupant[]).map(item => ({
          ...item.registrant !== undefined ? { registrant: item.registrant } : {},
          ...item.priority !== undefined ? { priority: item.priority } : {},
          ...item.active !== undefined ? { active: item.active } : {},
        }))
        active = occupants.some(item => item.priority === WORKSPACES_PRIORITY && item.active === true)
      }
    }
    if (!active && entriesOfSlotFn) {
      const winners = entriesOfSlotFn(WORKSPACES_SLOT)
      if (Array.isArray(winners)) {
        active = winners.some(entry => entry?.options?.priority === WORKSPACES_PRIORITY)
        if (!occupants.length) {
          occupants = winners.map(entry => ({
            ...entry.registrant !== undefined ? { registrant: entry.registrant } : entry.module !== undefined ? { registrant: entry.module } : {},
            priority: entry.options?.priority ?? 0,
            active: true,
          }))
        }
      }
    }
  } catch {
    return { canInspect: false, active: true, occupants: [] }
  }
  return { canInspect: true, active, occupants }
}

function reportClientDiagnostic(ctx: ClientContext, payload: ClientDiagnosticPayload): void {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return
  try {
    const slots = ctx.slots as unknown as SlotDiagnosticsAccess | undefined
    const occupants = payload.occupants ?? readWorkspaceOccupants(slots).occupants
    const body = {
      event: payload.event,
      slot: payload.slot ?? WORKSPACES_SLOT,
      ...payload.message !== undefined ? { message: payload.message.slice(0, 1000) } : {},
      ...payload.stack !== undefined ? { stack: payload.stack.slice(0, 1800) } : {},
      ...occupants.length ? { occupants: occupants.slice(0, 16) } : {},
      userAgent: typeof navigator !== 'undefined' && typeof navigator.userAgent === 'string'
        ? navigator.userAgent.slice(0, 300)
        : '',
    }
    void fetch('/orchestrator/api/client-diagnostics', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
      body: JSON.stringify(body),
      keepalive: true,
    }).catch(() => {})
  } catch {
    // Failure-only diagnostics must never throw or disturb rendering.
  }
}

function installWorkspaceDiagnostics(ctx: ClientContext, getMode?: () => SidebarWorkspaceViewMode): void {
  try {
    const slots = ctx.slots as unknown as SlotDiagnosticsAccess | undefined
    if (typeof slots?.onEntryError === 'function') {
      ctx.effect(() => slots.onEntryError!((key, _registration, error, info) => {
        if (key !== WORKSPACES_SLOT) return
        reportClientDiagnostic(ctx, {
          event: info?.abdicated ? 'slot-entry-abdicated' : 'slot-entry-error',
          slot: key,
          message: error instanceof Error ? error.message : String(error),
          stack: error instanceof Error ? error.stack : undefined,
        })
      }), 'dsh-superagent: slot error diagnostics')
    }
    if (typeof window !== 'undefined' && typeof fetch === 'function'
      && (typeof slots?.entriesOfSlot === 'function' || typeof slots?.snapshot === 'function')) {
      ctx.effect(() => {
        const timer = window.setTimeout(() => {
          // In native mode the roster entry is intentionally absent; its absence is not a failure.
          if (getMode?.() === 'native') return
          const status = readWorkspaceOccupants(slots)
          if (!status.canInspect || status.active) return
          reportClientDiagnostic(ctx, {
            event: 'slot-not-active',
            slot: WORKSPACES_SLOT,
            message: status.occupants.length
              ? 'dsh-superagent sidebar.workspaces entry is not active'
              : 'sidebar.workspaces has no active occupants',
            occupants: status.occupants,
          })
        }, 2000)
        return () => { window.clearTimeout(timer) }
      }, 'dsh-superagent: workspace slot health check')
    }
  } catch (error) {
    console.error('[dsh-superagent] workspace diagnostics setup failed:', error)
  }
}

export const inject = ['slots', 'locale', 'sessions', 'uiWorkspace']
/** Registers the management panel, dedicated group chat panel, sidebar icons, and Plugin Manager config view. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  ctx.effect(() => installMountedSessionSource(ctx), 'dsh-superagent: mounted session source')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <Mounted ctx={ctx} t={props.t} />))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: GROUP_PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <MountedGroupChat ctx={ctx} t={props.t} />))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: OFFICE_PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <OfficeBoundary t={props.t}><MountedOffice ctx={ctx} t={props.t} /></OfficeBoundary>))
  // Roster defaults to the single slot and is disposable; native mode lets DSH's own occupant win.
  const workspaceView = installWorkspaceViewController(ctx, t)
  ctx.effect(() => () => workspaceView.dispose(), 'dsh-superagent: workspace view controller')
  installWorkspaceDiagnostics(ctx, workspaceView.getMode)
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 10, label: () => t('panel'), locale: NS }, HammerIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: OFFICE_PANEL_ID, order: 15, label: () => t('officePanel'), locale: NS }, OfficeIcon))
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['layout'], child => {
        child.effect(() => {
          try { return installRightbarGuard(child.layout, () => ctx.get?.('sidebarRight') as SidebarRightLike | undefined) }
          catch (error) { console.error('[dsh-superagent] installRightbarGuard failed:', error); return () => {} }
        }, 'dsh-superagent: rightbar guard')
      })
    }
  } catch (error) {
    console.error('[dsh-superagent] rightbar guard registration failed:', error)
  }
  try {
    ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: `${ENTRY}#${ENTRY}`, locale: NS },
      (props: PluginConfigViewProps & { t: T }) => <PluginConfig t={props.t} view={props.view} form={props.form} />))
  } catch (error) {
    console.error('[dsh-superagent] plugins.row.config registration failed:', error)
  }
  try {
    ctx.effect(() => {
      try { return registerSessionSidebar(ctx, t) }
      catch (error) { console.error('[dsh-superagent] registerSessionSidebar failed:', error); return () => {} }
    }, 'dsh-superagent: session inspector')
  } catch (error) {
    console.error('[dsh-superagent] registerSessionSidebar registration failed:', error)
  }
  try {
    ctx.slots.inject('shell.bottom', () => ctx.slots.register({ name: 'shell.bottom', locale: NS },
      (props?: { t?: T }) => <MobileBarBoundary><MountedMobileBar ctx={ctx} t={props?.t ?? t} /></MobileBarBoundary>))
  } catch (error) {
    console.error('[dsh-superagent] shell.bottom registration failed:', error)
  }
}

function sessionStatus(ctx: ClientContext): StatusSource | undefined {
  try {
    return (ctx.get?.('uiSession.sessionStatus') as StatusSource | undefined)
      ?? (ctx.get?.('uiSession') as { sessionStatus?: StatusSource } | undefined)?.sessionStatus
  } catch { return undefined }
}
function selectPanel(ctx: ClientContext, id: MainPanelId = PANEL_ID): void {
  try {
    const layout = ctx.get?.('layout') as LayoutLike | undefined
    layout?.selectPanel?.(id)
    if (id === PANEL_ID || id === GROUP_PANEL_ID || id === OFFICE_PANEL_ID) layout?.closeRightbar?.()
  } catch {}
}

/** Isolates rendering failures inside the 2.5D Command Office panel so the host shell stays intact. */
class OfficeBoundary extends Component<{ children: ReactNode; t?: T }, { error?: string }> {
  state: { error?: string } = {}
  static getDerivedStateFromError(error: unknown) { return { error: error instanceof Error ? error.message : String(error) } }
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[dsh-superagent] office panel error:', error, info)
  }
  render() {
    if (!this.state.error) return this.props.children
    let retryText = 'Retry'
    try { retryText = this.props.t?.('retry') || 'Retry' } catch {}
    return <div className="dt-page" role="alert">
      <p className="dt-error">{this.state.error}</p>
      <Button variant="outline" size="sm" onClick={() => this.setState({ error: undefined })}>{retryText}</Button>
    </div>
  }
}

/** Isolates shell.bottom rendering errors so a failure never disrupts the host shell. */
class MobileBarBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[dsh-superagent] shell.bottom error:', error, info)
  }
  render() { return this.state.failed ? null : this.props.children }
}

/** Keeps a roster failure in the sidebar instead of handing the seat back to the session list. */
class RosterBoundary extends Component<
  { children: ReactNode; t?: T; onError?: (error: Error, info: ErrorInfo) => void },
  { error?: string }
> {
  state: { error?: string } = {}
  static getDerivedStateFromError(error: unknown) { return { error: error instanceof Error ? error.message : String(error) } }
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[dsh-superagent] sidebar.workspaces error:', error, info)
    try { this.props.onError?.(error, info) } catch {}
  }
  render() {
    if (!this.state.error) return this.props.children
    let retryText = 'Retry'
    try { retryText = this.props.t?.('retry') || 'Retry' } catch {}
    return <div className="dt-roster" role="alert">
      <style>{`${rosterStyles}\n${rosterMotionTokens}`}</style>
      <p className="dt-roster-empty">{this.state.error}</p>
      <button type="button" className="dt-roster-retry" onClick={() => this.setState({ error: undefined })}>
        {retryText}
      </button>
    </div>
  }
}
