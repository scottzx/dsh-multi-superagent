/** Browser plugin entry point registering the sidebar icon, management panel, dedicated group chat panel, and Plugin Manager config view. */
import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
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
import { useA2ALive } from './a2a-live.ts'
import { App } from './app.tsx'
import { Button, Input } from './controls.tsx'
import { PluginConfig, usePageForm } from './deployment.tsx'
import { GroupChatPage } from './group-chat.tsx'
import { en, zh } from './locales.ts'
import { Roster } from './roster.tsx'
import { useAction, useEnclosingPanel, usePanel, usePanelData, PanelProvider } from './provider.tsx'
import { usePoll, type Call, type StateView } from './api.ts'
import { ConversationRightSidebar, liveSidebarOutcomes, liveSidebarTasks, sidebarStyles } from './right-sidebar.tsx'
import { GROUP_OPEN, currentGroupChat, requestGroupChat, requestRoute, type Route } from './route.ts'
import { usePresence, type Presence } from './presence.ts'
import rosterStyles from './roster.css?raw'
import { errorText as textOfError, type T } from './text.ts'

type ClientContext = Context & { sessions: ISessions; get?(name: string): unknown }
type LayoutLike = {
  selectPanel?: (id: MainPanelId) => void
  panelInfo?: { getSnapshot?(): PanelInfo; subscribe?(listener: () => void): () => void }
}
const NS = 'dshSuperagent'
const PANEL_ID = 'dsh-superagent' as MainPanelId
export const GROUP_PANEL_ID = 'dsh-superagent-group' as MainPanelId
const ENTRY = 'dsh-superagent'

function HammerIcon({ size }: SidebarPanelIconOwnerProps) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d="M6 3.5h9l3.5 1.75v2.5L15 9.5H6a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1z" /><path d="M10 9.5v10.25a1.75 1.75 0 0 0 3.5 0V9.5" /><path d="M10 15.5h3.5" />
  </svg>
}

function useOpenSession(ctx: ClientContext, t: T) {
  const pending = useRef<AbortController>(undefined)
  useEffect(() => () => { pending.current?.abort() }, [])
  return useCallback(async (id: string) => {
    pending.current?.abort()
    const request = new AbortController(); pending.current = request
    try {
      await openKnownSession(ctx.sessions, id as SessionId, target => { ctx.uiWorkspace.openSession(target) }, request.signal)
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
  return sessions ? sessions.list.getSnapshot().byId[id as SessionId] as { running?: boolean; retainedBy?: { mainView?: number } } | undefined
    : undefined
}
function sessionRequested(status: StatusSource | undefined, id: string): boolean {
  const kind = status?.getSnapshot().get(id)?.pendingInteraction?.kind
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
  const read = () => (ctx.get?.('layout') as LayoutLike | undefined)?.panelInfo?.getSnapshot?.()?.activePanelId ?? null
  const [active, setActive] = useState<MainPanelId | null>(read)
  useEffect(() => {
    const info = (ctx.get?.('layout') as LayoutLike | undefined)?.panelInfo
    setActive(read())
    return typeof info?.subscribe === 'function' ? info.subscribe(() => setActive(read())) : undefined
  }, [ctx])
  return active
}

/** True only for the plugin's own native 1:1 Sessions; DSH's other Sessions keep their built-in right column. */
export function isSuperagentSessionId(id: string | undefined): boolean {
  return !!id && /^(superagent-|orchestrator-)/.test(id)
}
/** The default Session id a superagent addresses when it was never given one of its own. */
export const defaultSuperagentSessionId = (id: string): string => `superagent-${id}`
/**
 * The superagent a Session id belongs to. A superagent promoted from an ordinary Session addresses that Session, such as
 * `session-<uuid>`, which no prefix reveals: the roster does. The default `superagent-<id>` prefix is still read from the id
 * itself, so a Session whose superagent is not in the fetched list yet still opens its inspector.
 */
export function superagentOfSession(sessionId: string | undefined, superagents: readonly SuperagentRow[]): SuperagentRow | undefined {
  if (!sessionId) return undefined
  const listed = superagents.find(member => (member.sessionId || defaultSuperagentSessionId(member.id)) === sessionId)
  if (listed) return listed
  const fromPrefix = specialistIdFromSession(sessionId)
  return fromPrefix ? superagents.find(member => member.id === fromPrefix) : undefined
}
function specialistIdFromSession(id: string | undefined): string | undefined {
  if (!isSuperagentSessionId(id)) return undefined
  const value = id!.replace(/^superagent-|^orchestrator-/, '')
  return value && !value.startsWith('companion-') ? value : undefined
}
/**
 * Every superagent the panel knows about, and whether that list has arrived: the polled roster, and the state view before that
 * settles. Polled only while a Session is being looked at, so a body with no Session asks the host nothing.
 *
 * `settled` is what a caller must wait for before deciding a Session belongs to nobody: an empty list on the first frame means
 * "not read yet", not "no superagents", and a `session-<uuid>` that is already a superagent's would otherwise look promotable.
 */
function useSuperagents(call: Call, state: StateView | undefined, enabled: boolean): { members: SuperagentRow[]; settled: boolean } {
  const roster = usePoll(() => enabled ? call('GET superagents') : Promise.resolve(undefined), [call, enabled])
  return { members: roster.data?.superagents ?? state?.superagents ?? [], settled: roster.settled || state?.superagents !== undefined }
}
function SessionInspectorBody({ sessionId, sessions, status }: { sessionId?: string
  sessions?: Pick<ISessions, 'list'>; status?: StatusSource }) {
  const { t, call, navigate } = usePanel()
  const { state } = usePanelData()
  const { members } = useSuperagents(call, state, !!sessionId)
  const member = superagentOfSession(sessionId, members)
  const presence = useSessionPresence(sessions, status, member ? member.sessionId || defaultSuperagentSessionId(member.id) : undefined)
  // Live A2A facts for this specialist, read straight from the Workbench. The hook stays unconditional; it reads nothing
  // until the Session resolves to a superagent.
  const live = useA2ALive({ originSessionIds: member ? [member.sessionId || defaultSuperagentSessionId(member.id)] : [] })
  if (!member) return null
  return <div className="dt-session-inspector">
    <style>{sidebarStyles}</style>
    <ConversationRightSidebar mode={{ kind: 'specialist', member, presence,
      tasks: liveSidebarTasks(member.workers), outcomes: liveSidebarOutcomes(member.workers) }}
      gatewayUrl={state?.a2aWorkbenchUrl} a2aTasks={live.tasks} onA2AReload={live.reload}
      onOpenTicket={ticketId => navigate({ page: 'execution', id: ticketId })} />
  </div>
}
/** The inspector bound to the live host: real panel navigation, Session opening and presence for a mounted session. */
function BoundSessionInspector({ t, sessionId, ctx }: { t: T; sessionId?: string; ctx: ClientContext }) {
  const navigate = usePanelNavigate(ctx)
  const openSession = useOpenSession(ctx, t)
  return <PanelProvider t={t} navigate={navigate} openSession={openSession}>
    <SessionInspectorBody sessionId={sessionId} sessions={ctx.sessions} status={sessionStatus(ctx)} />
  </PanelProvider>
}
/** Optional right-column body for a superagent Session, used when DSH leaves `rightbar.session` unowned. */
export function SuperagentSessionInspector({ t, sessionId, ctx }: { t: T; sessionId?: string; ctx?: ClientContext }) {
  return ctx ? <BoundSessionInspector t={t} sessionId={sessionId} ctx={ctx} />
    : <PanelProvider t={t}><SessionInspectorBody sessionId={sessionId} /></PanelProvider>
}
/** Tab actions DSH's right sidebar gives every guide body; guarded so a host without them degrades cleanly. */
type GuideTabActions = { openTab?: (kind: string, options?: { replaceTab?: boolean; params?: unknown }) => void }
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
function GuideQuickButtons({ openTab, t, compact, getGuideEntries }: { openTab?: GuideTabActions['openTab']; t: T; compact?: boolean; getGuideEntries?: GetGuideEntries }) {
  return <>
    {guideQuickEntries(t, getGuideEntries).map(([kind, label], index) =>
      <button key={`${kind}:${index}`} type="button" className={compact ? 'dt-rsb-action' : 'dt-si-launch-action'} disabled={!openTab}
        onClick={() => openTab?.(kind, { replaceTab: true })}>{label}</button>)}
  </>
}
/**
 * The right column's offer to turn an ordinary Session into a business superagent: fork it into a new Session and hand that
 * to an existing superagent or to one created here. The source Session is never modified, and the new one is opened as soon
 * as the host confirms it.
 *
 * `members` is the same roster the caller decided promotability with, so the select never lists a different set than the one
 * that proved this Session has no superagent yet.
 */
function PromotePanel({ sessionId, members }: { sessionId: string; members: readonly SuperagentRow[] }) {
  const { t, call, openSession, notify } = usePanel()
  const [target, setTarget] = useState<'existing' | 'new'>('existing')
  const [existingId, setExistingId] = useState('')
  const [fresh, setFresh] = useState({ id: '', name: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const choices = members.filter(member => member.role !== 'human')
  const chosen = existingId || choices[0]?.id || ''
  const submit = async () => {
    if (busy) return
    setError(undefined)
    const body = target === 'existing'
      ? { sourceSessionId: sessionId, mode: 'fork' as const, targetSuperagentId: chosen }
      : { sourceSessionId: sessionId, mode: 'fork' as const, id: fresh.id.trim(), name: fresh.name.trim() }
    if (target === 'existing' ? !chosen : !body.id || !body.name) { setError(t('promoteNeedTarget')); return }
    setBusy(true)
    let result: { id: string; sessionId: string }
    try {
      result = await call('POST superagents/promote', { body })
    } catch (failure) {
      setError(textOfError(failure))
      setBusy(false)
      return
    }
    // The promotion succeeded; opening the new Session is a separate step, and failing to open it must not read as a failure.
    const promoted = [...choices].find(member => member.id === result.id)
    notify(t('promoteSucceeded', { name: promoted?.name ?? result.id }))
    try {
      await openSession(result.sessionId)
    } catch {
      notify(t('promoteOpenFailed', { name: promoted?.name ?? result.id }))
    } finally { setBusy(false) }
  }
  return <section className="dt-si-promote" aria-label={t('promoteTitle')}>
    <h2 className="dt-si-promote-title">{t('promoteTitle')}</h2>
    <p className="dt-si-promote-hint">{t('promoteHint')}</p>
    <div className="dt-si-promote-modes" role="radiogroup" aria-label={t('promoteTitle')}>
      {(['existing', 'new'] as const).map(mode => <button key={mode} type="button" role="radio" aria-checked={target === mode}
        className="dt-si-promote-mode" data-active={target === mode ? 'true' : undefined}
        onClick={() => setTarget(mode)}>{mode === 'existing' ? t('promoteTargetExisting') : t('promoteTargetNew')}</button>)}
    </div>
    {target === 'existing' ? (choices.length
      ? <label className="dt-si-promote-field">{t('promoteSelectSuperagent')}
        <select className="dt-input" aria-label={t('promoteSelectSuperagent')} value={chosen}
          onChange={event => setExistingId(event.target.value)}>
          {choices.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
        </select></label>
      : <p className="dt-si-promote-empty">{t('promoteNoTargets')}</p>)
      : <div className="dt-si-promote-fields">
        <label className="dt-si-promote-field">{t('promoteNewId')}
          <Input aria-label={t('promoteNewId')} value={fresh.id} onChange={event => setFresh({ ...fresh, id: event.target.value })} />
        </label>
        <label className="dt-si-promote-field">{t('promoteNewName')}
          <Input aria-label={t('promoteNewName')} value={fresh.name} onChange={event => setFresh({ ...fresh, name: event.target.value })} />
        </label>
      </div>}
    {error && <p className="dt-si-promote-error" role="alert">{error}</p>}
    <Button variant="primary" disabled={busy} onClick={() => { void submit() }}>
      {busy ? t('promoteSubmitting') : t('promoteSubmit')}</Button>
  </section>
}
/** Whether a Session is one this plugin must not offer to promote: its own, a companion's, or a historical worker's. */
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
/** The guide body proper, which needs the panel: the roster that decides whether a Session is already a superagent's. */
function BoundGuideInspector({ t: text, sessionId, ctx, openTab, getGuideEntries }: { t: T; sessionId?: string
  ctx?: ClientContext; openTab?: GuideTabActions['openTab']; getGuideEntries?: GetGuideEntries }) {
  // Reuse the panel already around this body when there is one: a nested provider would poll `GET state` a second time, every
  // interval, for a column that only needs the roster this body reads.
  const enclosing = useEnclosingPanel()
  const panels = <GuideInspectorPanels t={text} sessionId={sessionId} ctx={ctx} openTab={openTab} getGuideEntries={getGuideEntries} />
  return enclosing ? panels : <PanelProvider t={text}>{panels}</PanelProvider>
}
/** The panel-aware body: our Sessions get the full inspector, ordinary ones the quick launches and the promote offer. */
function GuideInspectorPanels({ t: text, sessionId, ctx, openTab, getGuideEntries }: { t: T; sessionId?: string
  ctx?: ClientContext; openTab?: GuideTabActions['openTab']; getGuideEntries?: GetGuideEntries }) {
  const { call } = usePanel()
  const { state } = usePanelData()
  const { members, settled } = useSuperagents(call, state, !!sessionId)
  // A superagent promoted from an ordinary Session addresses a `session-<uuid>`, which no prefix reveals: the roster does.
  // The prefix still opens the inspector on its own, so a roster that has not arrived yet cannot take the column away.
  const promoted = superagentOfSession(sessionId, members) !== undefined
  if (promoted || isSuperagentSessionId(sessionId)) return <div className="dt-si-root">
    <div className="dt-si-body"><SuperagentSessionInspector t={text} sessionId={sessionId} ctx={ctx} /></div>
    {openTab ? <div className="dt-si-quickbar">
      <span className="dt-si-quickbar-label">{text('sidebarQuickTitle')}</span>
      <GuideQuickButtons openTab={openTab} t={text} compact getGuideEntries={getGuideEntries} />
    </div> : null}
  </div>
  return <div className="dt-si-launch">
    <h2 className="dt-si-launch-title">{text('sidebarQuickTitle')}</h2>
    <p className="dt-si-launch-hint">{openTab ? text('sidebarQuickHint') : text('sidebarQuickUnavailable')}</p>
    <div className="dt-si-launch-actions"><GuideQuickButtons openTab={openTab} t={text} getGuideEntries={getGuideEntries} /></div>
    {/* Never offer the fork before the roster has arrived: on the first frame every Session looks like nobody's. */}
    {sessionId && settled && isPromotableSession(sessionId, members) && <PromotePanel sessionId={sessionId} members={members} />}
  </div>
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
  const form = usePageForm(ctx.get?.('configForms')?.get<Record<string, unknown>>(ENTRY))
  return <App t={t} openSession={openSession} openGroupChat={openGroupChat} deploymentForm={form} />
}

/** Mounted dedicated Group Chat panel, completely separate from the settings/management tabs. */
function MountedGroupChat({ ctx, t }: { ctx: ClientContext; t: T }) {
  const openSession = useOpenSession(ctx, t)
  const navigate = usePanelNavigate(ctx)
  const groupId = useSelectedGroup()
  return <PanelProvider t={t} openSession={openSession} navigate={navigate}>
    <GroupChatPage teamId={groupId} onOpenManage={() => selectPanel(ctx, PANEL_ID)} />
  </PanelProvider>
}

function MountedRoster({ ctx, t, wide }: { ctx: ClientContext; t: T; wide: boolean }) {
  const openSession = useOpenSession(ctx, t)
  const navigate = usePanelNavigate(ctx)
  const activePanel = useActivePanelId(ctx)
  const groupId = useSelectedGroup()
  return <RosterBoundary>
    <PanelProvider t={t} openSession={openSession} navigate={navigate}>
      <style>{rosterStyles}</style>
      <Roster wide={wide} sessions={ctx.sessions} status={sessionStatus(ctx)}
        activeGroupId={activePanel === GROUP_PANEL_ID ? groupId : undefined}
        inConversation={activePanel === null}
        openGroup={id => { requestGroupChat(id); selectPanel(ctx, GROUP_PANEL_ID) }}
        openTeam={() => selectPanel(ctx, PANEL_ID)} />
    </PanelProvider>
  </RosterBoundary>
}

export const inject = ['slots', 'locale', 'sessions', 'uiWorkspace']
/** Registers the management panel, dedicated group chat panel, sidebar icon, and Plugin Manager config view. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-superagent: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <Mounted ctx={ctx} t={props.t} />))
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: GROUP_PANEL_ID, locale: NS, inject: () => ({}) },
    (props: { t: T }) => <MountedGroupChat ctx={ctx} t={props.t} />))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 10, label: () => t('panel'), locale: NS }, HammerIcon))
  ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: `${ENTRY}#${ENTRY}`, locale: NS },
    (props: PluginConfigViewProps & { t: T }) => <PluginConfig t={props.t} view={props.view} form={props.form} />))
  ctx.effect(() => registerSessionSidebar(ctx, t), 'dsh-superagent: session inspector')
  // The shipped session browser registers first at the default priority and keeps the seat.
  // A lower priority sorts first and replaces it. A throw still falls back to that list.
  ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register({ name: 'sidebar.workspaces', priority: -1_000_000 },
    (props: { wide?: boolean }) => <MountedRoster ctx={ctx} t={t} wide={props.wide !== false} />))
}

function sessionStatus(ctx: ClientContext): StatusSource | undefined {
  return (ctx.get?.('uiSession') as { sessionStatus?: StatusSource } | undefined)?.sessionStatus
}
function selectPanel(ctx: ClientContext, id: MainPanelId = PANEL_ID): void {
  (ctx.get?.('layout') as LayoutLike | undefined)?.selectPanel?.(id)
}

/** Keeps a roster failure in the sidebar instead of handing the seat back to the session list. */
class RosterBoundary extends Component<{ children: ReactNode }, { error?: string }> {
  state: { error?: string } = {}
  static getDerivedStateFromError(error: unknown) { return { error: error instanceof Error ? error.message : String(error) } }
  render() { return this.state.error ? <p className="dt-roster-empty">{this.state.error}</p> : this.props.children }
}
