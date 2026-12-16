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
import { Button } from './controls.tsx'
import { PluginConfig, usePageForm } from './deployment.tsx'
import { GroupChatPage } from './group-chat.tsx'
import { en, zh } from './locales.ts'
import { MobileCommandBar } from './mobile-bar.tsx'
import { OfficePage } from './office-page.tsx'
import { Roster } from './roster.tsx'
import { useEnclosingPanel, usePanel, usePanelData, PanelProvider } from './provider.tsx'
import { buildBindResidentBody, createEmptyResidentDraft, findWorkspacePmConflict, ResidentFormFields,
  residentSessionId, type ResidentDraft } from './resident-form.tsx'
import { usePoll, type Call, type StateView } from './api.ts'
import { ConversationRightSidebar, liveSidebarOutcomes, liveSidebarTasks, sidebarStyles } from './right-sidebar.tsx'
import { GROUP_OPEN, currentGroupChat, requestGroupChat, requestRoute, type Route } from './route.ts'
import { usePresence, type Presence } from './presence.ts'
import rosterStyles from './roster.css?raw'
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
export const DESKTOP_SWITCHER_ID = 'dsh-desktop-session' as MainPanelId
const ENTRY = 'dsh-superagent'
const WORKSPACES_SLOT = 'sidebar.workspaces'
const WORKSPACES_PRIORITY = -1_000_000

export function desktopSessionUrl(loc: Pick<Location, 'protocol' | 'hostname'> = window.location): string {
  return `${loc.protocol}//${loc.hostname}:3080/`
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

function DesktopSessionIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8" /><path d="M12 17v4" />
  </svg>
}

function DesktopSessionTrailing({ wide }: { wide: boolean }) {
  if (!wide) return null
  return <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden style={{ opacity: 0.6 }}>
    <path d="M14 5h5v5" /><path d="M10 14 19 5" /><path d="M19 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5" />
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

/**
 * Intercepts `layout.selectPanel(DESKTOP_SWITCHER_ID)` synchronously inside the click gesture so switching
 * to `:3080` reuses the named tab without reloading or disturbing the current panel/route on `:3082`.
 */
export function installDesktopSwitcher(layout: LayoutLike | undefined): () => void {
  if (!layout || typeof layout.selectPanel !== 'function') return () => {}
  const ownDescriptor = Object.getOwnPropertyDescriptor(layout, 'selectPanel')
  const original = layout.selectPanel
  let desktopTab: Window | null = null
  const wrapped = function (this: unknown, id: MainPanelId | null) {
    if (id === DESKTOP_SWITCHER_ID) {
      if (desktopTab && !desktopTab.closed) {
        desktopTab.focus()
        return
      }
      desktopTab = window.open(desktopSessionUrl(), DESKTOP_SWITCHER_ID)
      desktopTab?.focus()
      return
    }
    return original.call(this === undefined ? layout : this, id)
  }
  Object.defineProperty(layout, 'selectPanel', {
    configurable: true,
    enumerable: ownDescriptor?.enumerable ?? false,
    writable: true,
    value: wrapped,
  })
  return () => {
    if (layout.selectPanel !== wrapped) return
    if (ownDescriptor) Object.defineProperty(layout, 'selectPanel', ownDescriptor)
    else delete (layout as { selectPanel?: unknown }).selectPanel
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
function GuideQuickButtons({ openTab, closeTab, t, compact, getGuideEntries }: {
  openTab?: GuideTabActions['openTab']
  closeTab?: GuideTabActions['close']
  t: T
  compact?: boolean
  getGuideEntries?: GetGuideEntries
}) {
  return <>
    {guideQuickEntries(t, getGuideEntries).map(([kind, label], index) =>
      <button key={`${kind}:${index}`} type="button" className={compact ? 'dt-rsb-action' : 'dt-si-launch-action'} disabled={!openTab}
        onClick={() => { openTab?.(kind, { replaceTab: true }); closeTab?.() }}>{label}</button>)}
  </>
}
/**
 * Right-column resident flag panel for an ordinary native DSH Session: mark it as a resident superagent via
 * `PUT sessions/:sessionId/resident` (in-place `bind` by default, or `fork` copy), or optionally bind into an existing
 * resident superagent via `POST superagents/promote`.
 */
function ResidentBindPanel({ sessionId, members, onDone }: {
  sessionId: string
  members: readonly SuperagentRow[]
  onDone: () => Promise<void>
}) {
  const { t, call, openSession, notify } = usePanel()
  const [target, setTarget] = useState<'new' | 'existing'>('new')
  const [bindMode, setBindMode] = useState<'bind' | 'fork'>('bind')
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
          body: { sourceSessionId: sessionId, mode: bindMode, targetSuperagentId: chosen },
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
        body: buildBindResidentBody(draft, bindMode),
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
    if (bindMode === 'fork' && result.sessionId && result.sessionId !== sessionId) {
      try { await openSession(result.sessionId) } catch { notify(t('promoteOpenFailed', { name: label })) }
    }
    setBusy(false)
  }

  return <section className="dt-si-promote" aria-label={t('residentBindTitle')}>
    <h2 className="dt-si-promote-title">{t('residentBindTitle')}</h2>
    <p className="dt-si-promote-hint">{t('residentBindHint')}</p>
    <div className="dt-si-promote-modes" role="radiogroup" aria-label={t('residentBindTitle')}>
      {(['new', 'existing'] as const).map(mode => <button key={mode} type="button" role="radio" aria-checked={target === mode}
        className="dt-si-promote-mode" data-active={target === mode ? 'true' : undefined} data-bind-target={mode}
        onClick={() => setTarget(mode)}>{mode === 'new' ? t('residentBindTargetNew') : t('residentBindTargetExisting')}</button>)}
    </div>
    <div className="dt-si-promote-modes" role="radiogroup" aria-label={t('residentBindModeLabel')}>
      {(['bind', 'fork'] as const).map(mode => <button key={mode} type="button" role="radio" aria-checked={bindMode === mode}
        className="dt-si-promote-mode" data-active={bindMode === mode ? 'true' : undefined} data-bind-mode={mode}
        onClick={() => setBindMode(mode)}>{mode === 'bind' ? t('residentBindModeInPlace') : t('residentBindModeFork')}</button>)}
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
  const closeTab = tabInfo?.tab?.actions?.close
  return <BoundGuideInspector t={text} sessionId={sessionId} ctx={ctx} openTab={openTab} closeTab={closeTab} getGuideEntries={getGuideEntries} />
}
function BoundGuideProvider({ t: text, ctx, children }: { t: T; ctx: ClientContext; children: ReactNode }) {
  const navigate = usePanelNavigate(ctx)
  const openSession = useOpenSession(ctx, text)
  return <PanelProvider t={text} navigate={navigate} openSession={openSession}>{children}</PanelProvider>
}
/** The guide body proper, which needs the panel: the roster that decides whether a Session is already a superagent's. */
function BoundGuideInspector({ t: text, sessionId, ctx, openTab, closeTab, getGuideEntries }: { t: T; sessionId?: string
  ctx?: ClientContext; openTab?: GuideTabActions['openTab']; closeTab?: GuideTabActions['close']; getGuideEntries?: GetGuideEntries }) {
  // Reuse the panel already around this body when there is one: a nested provider would poll `GET state` a second time, every
  // interval, for a column that only needs the roster this body reads.
  const enclosing = useEnclosingPanel()
  const panels = <GuideInspectorPanels t={text} sessionId={sessionId} ctx={ctx} openTab={openTab} closeTab={closeTab} getGuideEntries={getGuideEntries} />
  if (enclosing) return panels
  return ctx ? <BoundGuideProvider t={text} ctx={ctx}>{panels}</BoundGuideProvider> : <PanelProvider t={text}>{panels}</PanelProvider>
}
/** The panel-aware body: resident Sessions get the full inspector, ordinary ones the quick launches and resident-bind panel. */
function GuideInspectorPanels({ t: text, sessionId, ctx, openTab, closeTab, getGuideEntries }: { t: T; sessionId?: string
  ctx?: ClientContext; openTab?: GuideTabActions['openTab']; closeTab?: GuideTabActions['close']; getGuideEntries?: GetGuideEntries }) {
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
        <GuideQuickButtons openTab={openTab} closeTab={closeTab} t={text} compact getGuideEntries={getGuideEntries} />
      </div> : null}
    </div>
  </>
  return <>
    <style>{sidebarStyles}</style>
    <div className="dt-si-launch">
      <h2 className="dt-si-launch-title">{text('sidebarQuickTitle')}</h2>
      <p className="dt-si-launch-hint">{openTab ? text('sidebarQuickHint') : text('sidebarQuickUnavailable')}</p>
      <div className="dt-si-launch-actions"><GuideQuickButtons openTab={openTab} closeTab={closeTab} t={text} getGuideEntries={getGuideEntries} /></div>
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
/** DSH's guide-tab chain replacement: full inspector for our Sessions, native quick launches for all others. */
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
/**
 * Add a 1:1 inspector to DSH's native session rightbar. Slot priority is ascending and the lowest live entry wins;
 * a second entry at an occupied cell's exact priority throws (`ui-slots` `SlotCore.register`). DSH's shipped sidebar
 * owns `rightbar.session` at the default priority 0, so this registers as a fallback at a high priority: it never
 * shadows the shipped sidebar, never races it, and still fills the seat when DSH leaves it unowned. When the shipped
 * sidebar is present, its guide tab is a `chain` slot: our selector elects it, so the replacement renders quick-open
 * buttons for every guide card currently registered on `sidebarRightTabs.guide()` (files, terminal, browser, ...),
 * falling back to files/terminal where that service is absent.
 */
export function registerSessionSidebar(ctx: ClientContext, t: T): () => void {
  const slots = ctx.slots as unknown as SlotAccess | undefined
  if (!slots?.inject || !slots.register) return () => {}
  const getGuideEntries: GetGuideEntries = () => (ctx.get?.('sidebarRightTabs') as GuideTabs | undefined)?.guide?.()
  const disposeRightbar = slots.inject('rightbar.session', () => slots.register!({ name: 'rightbar.session', priority: 1_000_000, locale: NS },
    (props: GuideComponentProps) => <SuperagentSessionInspector t={t} sessionId={props.sessionId} ctx={ctx} />))
  const disposeGuide = slots.inject('sidebar.right.tab.guide', () => slots.register!({
    name: 'sidebar.right.tab.guide', locale: NS, select: () => true,
  }, (props: GuideComponentProps) => <GuideInspector t={t} sessionId={props.sessionId} ctx={ctx}
    useTabInfo={props.useTabInfo} tabInfo={props.tabInfo} getGuideEntries={getGuideEntries} />))
  return () => { disposeRightbar(); disposeGuide() }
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
    <OfficePage sessions={ctx.sessions} onSwitchAttended={() => selectPanel(ctx, PANEL_ID)} openGroupChat={openGroupChat} />
  </PanelProvider>
}

/** Mounted dedicated Group Chat panel, completely separate from the settings/management tabs. */
function MountedGroupChat({ ctx, t }: { ctx: ClientContext; t: T }) {
  const openSession = useOpenSession(ctx, t)
  const navigate = usePanelNavigate(ctx)
  const groupId = useSelectedGroup()
  return <PanelProvider t={t} openSession={openSession} navigate={navigate}>
    <GroupChatPage teamId={groupId} sessions={ctx.sessions} onOpenManage={() => selectPanel(ctx, PANEL_ID)} />
  </PanelProvider>
}

function MountedRoster({ ctx, t, wide, bindScrollerRef }: {
  ctx: ClientContext; t: T; wide: boolean; bindScrollerRef?: (el: HTMLElement | null) => void
}) {
  const openSession = useOpenSession(ctx, t)
  const navigate = usePanelNavigate(ctx)
  const activePanel = useActivePanelId(ctx)
  const groupId = useSelectedGroup()
  return <PanelProvider t={t} openSession={openSession} navigate={navigate}>
    <style>{rosterStyles}</style>
    <Roster wide={wide} sessions={ctx.sessions} status={sessionStatus(ctx)}
      bindScrollerRef={bindScrollerRef}
      activeGroupId={activePanel === GROUP_PANEL_ID ? groupId : undefined}
      inConversation={activePanel === null}
      openGroup={id => { requestGroupChat(id); selectPanel(ctx, GROUP_PANEL_ID) }}
      openTeam={() => selectPanel(ctx, PANEL_ID)} />
  </PanelProvider>
}

function MountedRosterWithScroller({ ctx, t, wide, useSectionScroller }: {
  ctx: ClientContext; t: T; wide: boolean; useSectionScroller: UseSectionScroller
}) {
  const scroller = useSectionScroller()
  const bindScrollerRef = scroller && typeof scroller.bindScrollerRef === 'function' ? scroller.bindScrollerRef : undefined
  return <MountedRoster ctx={ctx} t={t} wide={wide} bindScrollerRef={bindScrollerRef} />
}

function SidebarWorkspaces({ ctx, t, wide, useSectionScroller }: {
  ctx: ClientContext; t: T; wide: boolean; useSectionScroller?: UseSectionScroller
}) {
  return typeof useSectionScroller === 'function'
    ? <MountedRosterWithScroller ctx={ctx} t={t} wide={wide} useSectionScroller={useSectionScroller} />
    : <MountedRoster ctx={ctx} t={t} wide={wide} />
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

function installWorkspaceDiagnostics(ctx: ClientContext): void {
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
/** Registers the management panel, dedicated group chat panel, sidebar icon, desktop switcher, and Plugin Manager config view. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <Mounted ctx={ctx} t={props.t} />))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: GROUP_PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <MountedGroupChat ctx={ctx} t={props.t} />))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: OFFICE_PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <OfficeBoundary t={props.t}><MountedOffice ctx={ctx} t={props.t} /></OfficeBoundary>))
  // The shipped session browser registers first at the default priority and keeps the seat.
  // A lower priority sorts first and replaces it. RosterBoundary stays outermost so failures
  // never bubble to DSH's SlotErrorBoundary and abdicate back to WorkspaceBrowser.
  ctx.slots.inject(WORKSPACES_SLOT, () => ctx.slots.register({ name: WORKSPACES_SLOT, priority: WORKSPACES_PRIORITY },
    (props: { wide?: boolean; useSectionScroller?: UseSectionScroller }) =>
      <RosterBoundary t={t} onError={(error, info) => reportClientDiagnostic(ctx, {
        event: 'roster-boundary-error',
        slot: WORKSPACES_SLOT,
        message: error instanceof Error ? error.message : String(error),
        stack: [error instanceof Error ? error.stack : undefined, info.componentStack].filter(Boolean).join('\n'),
      })}>
        <SidebarWorkspaces ctx={ctx} t={t} wide={props?.wide !== false} useSectionScroller={props?.useSectionScroller} />
      </RosterBoundary>))
  installWorkspaceDiagnostics(ctx)
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: DESKTOP_SWITCHER_ID, order: -10, label: () => t('openDesktopSession'), locale: NS }, DesktopSessionIcon))
  ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({ name: 'sidebar.panellist.trailing', id: DESKTOP_SWITCHER_ID, locale: NS }, DesktopSessionTrailing))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 10, label: () => t('panel'), locale: NS }, HammerIcon))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: OFFICE_PANEL_ID, order: 15, label: () => t('officePanel'), locale: NS }, OfficeIcon))
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['layout'], child => {
        child.effect(() => {
          try { return installDesktopSwitcher(child.layout) }
          catch (error) { console.error('[dsh-superagent] installDesktopSwitcher failed:', error); return () => {} }
        }, 'dsh-superagent: desktop switcher')
        child.effect(() => {
          try { return installRightbarGuard(child.layout, () => ctx.get?.('sidebarRight') as SidebarRightLike | undefined) }
          catch (error) { console.error('[dsh-superagent] installRightbarGuard failed:', error); return () => {} }
        }, 'dsh-superagent: rightbar guard')
      })
    }
  } catch (error) {
    console.error('[dsh-superagent] installDesktopSwitcher registration failed:', error)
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
      <style>{rosterStyles}</style>
      <p className="dt-roster-empty">{this.state.error}</p>
      <button type="button" className="dt-roster-retry" onClick={() => this.setState({ error: undefined })}>
        {retryText}
      </button>
    </div>
  }
}
