/** Root panel shell: header with global search and glossary, top-level navigation tabs, and active route view. */
import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { SearchView } from './api.ts'
import { Button, Dot, Icon, Input, Modal, SegmentedTabs } from './controls.tsx'
import type { DeploymentForm } from './deployment.tsx'
import { EvalStatus } from './eval.tsx'
import { ExecutionStatus } from './execution.tsx'
import { ticketMark } from './marks.ts'
import { GLOSSARY, GLOSSARY_VALUES, en, zh, type DshSuperagentKey } from './locales.ts'
import { useNarrowViewport } from './mobile-bar.tsx'
import { OverviewPage } from './overview.tsx'
import { PanelProvider, usePanel, usePanelData } from './provider.tsx'
import { clearViewing, viewing } from './presence.ts'
import { HOME, ROUTE_OPEN, TABS, TEAM_OPEN, initialLocation, lastSettingsGroup, parseRoute, remember, routeLabel, settingsRoute,
  type Location, type Route, type Tab } from './route.ts'
import { SettingsPage } from './settings.tsx'
import { SourceStatus } from './source.tsx'
import { TeamPage } from './team.tsx'
import { actorName, errorText, reasonLabel, valueLabel, type T, readableMarkers } from './text.ts'
import { ThreadPage } from './thread.tsx'
import { TicketPage } from './ticket.tsx'
import { TriggerStatus } from './trigger.tsx'
import { When } from './widgets.tsx'

const LISTBOX_ID = 'dt-search-listbox'
const searchOptionId = (index: number) => `dt-search-option-${index}`
/** Tickets, Threads and unfiltered Triggers all have an open action, so those are the arrow-key targets. */
function navigableResults(result: SearchView | undefined): number {
  return result ? result.tickets.length + result.threads.length + result.items.filter(item => item.filtered === undefined).length : 0
}

export interface AppProps {
  t: T; openSession: (sessionId: string) => Promise<void>
  openGroupChat?: (teamId: string) => void
  openOffice?: () => void
  deploymentForm: DeploymentForm
}

export function Glossary({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = usePanel()
  const chinese = t('tab.overview') === zh['tab.overview']
  const [own, other] = chinese ? [zh, en] : [en, zh]
  const heading = (group: keyof typeof GLOSSARY) => t(group === 'roles' ? 'glossaryGroup.roles' : `tab.${group}`)
  const groups = Object.entries(GLOSSARY)
  const middle = Math.ceil(groups.length / 2)
  const columns = [groups.slice(0, middle), groups.slice(middle)]
  const table = (entries: typeof groups, head: boolean) => <table className="dt-glossary">
    {head && <thead><tr>
      <th>{t(chinese ? 'glossaryChinese' : 'glossaryEnglish')}</th><th>{t(chinese ? 'glossaryEnglish' : 'glossaryChinese')}</th>
      <th>{t('glossaryMeaning')}</th>
    </tr></thead>}
    {entries.map(([group, keys]) => <tbody key={group}>
      <tr><th colSpan={3} scope="rowgroup" className="dt-glossary-group">{heading(group as keyof typeof GLOSSARY)}</th></tr>
      {keys.map(key => <tr key={key}><td>{own[`term.${key}`]}</td><td>{other[`term.${key}`]}</td><td>{own[`meaning.${key}`]}</td></tr>)}
    </tbody>)}
  </table>
  return <Modal className="dt-glossary-modal" open={open} onClose={onClose} title={t('glossary')} closeLabel={t('close')}
    description={t('glossaryIntro')} footer={<Button variant="primary" onClick={onClose}>{t('close')}</Button>}>
    <div className="dt-glossary-body">
      <p className="dt-legend-title">{t('legendTitle')}</p>
      <ul className="dt-legend dt-legend-bar">{(['done', 'ongoing', 'warning', 'error', 'idle'] as const).map(state => <li key={state}>
        <Dot state={state} label={t(`legend.${state}`)} decorative /><span>{t(`legend.${state}`)}</span>
      </li>)}</ul>
      <div className="dt-glossary-grid">{columns.map((entries, index) => <Fragment key={index}>{table(entries, true)}</Fragment>)}</div>
      <dl className="dt-values">{Object.entries(GLOSSARY_VALUES).map(([group, values]) => <div key={group} style={{ display: 'contents' }}>
        <dt>{own[`term.${group}` as DshSuperagentKey]}</dt>
        <dd>{values.map(key => `${own[key]} ${other[key]}`).join(' · ')}</dd>
      </div>)}</dl>
    </div>
  </Modal>
}

function Highlight({ text, query }: { text: string; query: string }) {
  const index = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1
  if (index < 0) return <>{text}</>
  return <>{text.slice(0, index)}<mark className="dt-mark">{text.slice(index, index + query.length)}</mark>{text.slice(index + query.length)}</>
}
function Result({ id, name, open, selected, children }: {
  id: string | undefined; name: ReactNode; open: (() => void) | undefined; selected: boolean; children: ReactNode
}) {
  return <li className="dt-row dt-link" role="option" id={id} aria-selected={selected}>
    <div className="dt-row-main">
      <div className="dt-row-title">{open ? <button type="button" className="dt-open" onClick={open}>{name}</button> : name}</div>
      <div className="dt-row-meta">{children}</div>
    </div>
  </li>
}
/** A listbox mounts for every non-empty result, including results with only non-navigable filtered triggers. */
const searchIsEmpty = (value: SearchView) => !value.items.length && !value.threads.length && !value.tickets.length
/** Result list only renders options. The search input keeps focus and owns the combobox ARIA contract and keyboard handling. */
export function SearchResults({ result, query, onClose, active, listboxId, optionId, targets }: {
  result: SearchView; query: string; onClose: () => void; active: number; listboxId: string
  optionId: (index: number) => string; targets: { current: (() => void)[] }
}) {
  const { t, navigate } = usePanel()
  const { setup } = usePanelData()
  const empty = searchIsEmpty(result)
  const counts = { tickets: result.tickets.length, threads: result.threads.length, items: result.items.length }
  const go = (route: Route) => () => { onClose(); navigate(route) }
  type Option = { key: string; name: ReactNode; meta: ReactNode; open?: () => void; navIndex?: number }
  const options: Option[] = []
  for (const ticket of result.tickets) options.push({ key: `ticket:${ticket.id}`,
    name: <Highlight text={ticket.title} query={query} />,
    open: go({ page: 'execution', id: ticket.id }),
    meta: <><span>{t('term.ticket')}</span><span>{ticket.stage === 'ended' ? t('ticket.ended') : ticketMark(t, ticket).label}</span></> })
  for (const thread of result.threads) options.push({ key: `thread:${thread.key}`,
    name: readableMarkers(t, thread.title), open: go({ page: 'trigger', id: thread.key }),
    meta: <span>{t('term.thread')}</span> })
  // Filtered triggers have no Thread and display their filter reason instead of a link.
  for (const item of result.items) options.push({ key: `item:${item.id}`,
    name: <Highlight text={readableMarkers(t, item.preview) || t('empty')} query={query} />,
    open: item.filtered === undefined ? go({ page: 'trigger', id: item.threads[0]!, query: { trigger: item.id } }) : undefined,
    meta: <><span>{valueLabel(t, 'source', item.source)}</span><span>{actorName(t, item.actor)}</span><When at={item.at} />
      {item.threadTitle && <span className="dt-ellipsis">{t('inThread', { thread: readableMarkers(t, item.threadTitle) })}</span>}
      {item.filtered !== undefined && <span>{t('searchFiltered', { reason: reasonLabel(t, item.filtered) })}</span>}</> })
  let nav = -1
  for (const option of options) if (option.open) option.navIndex = ++nav
  targets.current = options.filter(option => option.open).map(option => option.open!)
  return <div className="dt-search-results">
    <div className="dt-search-head">
      <span className="dt-hint">{empty ? t(setup?.accounts?.feishu ? 'searchNone' : 'searchNoneGithub')
        : t(result.items.length >= 20 ? 'searchFoundCapped' : 'searchFound', counts)}</span>
      <Button variant="ghost" size="sm" icon={<Icon name="close" size={14} />} aria-label={t('close')} onClick={onClose} />
    </div>
    {!empty && <ul className="dt-list" id={listboxId} role="listbox" aria-label={t('searchLabel')}>
      {options.map(option => <Result key={option.key} name={option.name} open={option.open}
        selected={option.navIndex === active} id={option.open ? optionId(option.navIndex!) : undefined}>{option.meta}</Result>)}
    </ul>}
  </div>
}

const SEARCH_DEBOUNCE_MS = 250

/** Search form: focus stays on the input, so it owns the combobox contract and the single keyboard handler. */
export function SearchBox() {
  const { t, call, notify } = usePanel()
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<{ query: string; value: SearchView }>()
  const [active, setActive] = useState(-1)
  // Ignore responses from superseded or cleared search requests.
  const latest = useRef(0)
  const debounce = useRef<ReturnType<typeof setTimeout>>()
  const form = useRef<HTMLFormElement>(null)
  const targets = useRef<(() => void)[]>([])
  const count = navigableResults(result?.value)
  // Clamp while rendering: a shrinking result set can never leave aria-activedescendant naming a removed option.
  const safeActive = count > 0 ? Math.min(active, count - 1) : -1
  const cancelDebounce = () => {
    if (debounce.current !== undefined) {
      clearTimeout(debounce.current)
      debounce.current = undefined
    }
  }
  const show = (value?: { query: string; value: SearchView }) => {
    cancelDebounce()
    latest.current++
    setActive(-1)
    setResult(value)
  }
  const runSearch = (raw: string) => {
    cancelDebounce()
    const text = raw.trim()
    if (!text) { show(); return }
    const request = ++latest.current
    call('GET search', { query: { q: text } }).then(value => { if (request === latest.current) setResult({ query: text, value }) },
      failure => { if (request === latest.current) notify(errorText(failure)) })
  }
  useEffect(() => () => { cancelDebounce() }, [])
  useEffect(() => {
    if (!result) return
    const close = (event: PointerEvent) => { if (!form.current?.contains(event.target as Node)) show() }
    document.addEventListener('pointerdown', close)
    return () => { document.removeEventListener('pointerdown', close) }
  }, [result])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    runSearch(query)
  }
  const onChange = (next: string) => {
    setQuery(next)
    const trimmed = next.trim()
    if (!trimmed) { show(); return }
    cancelDebounce()
    debounce.current = setTimeout(() => {
      debounce.current = undefined
      runSearch(trimmed)
    }, SEARCH_DEBOUNCE_MS)
  }
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') { event.preventDefault(); show(); return }
    if (!count) return
    const index = Math.min(active, count - 1)
    if (event.key === 'ArrowDown') { event.preventDefault(); setActive((index + 1) % count) }
    else if (event.key === 'ArrowUp') { event.preventDefault(); setActive(index <= 0 ? count - 1 : index - 1) }
    else if (event.key === 'Enter' && index >= 0) { event.preventDefault(); targets.current[index]?.() }
  }
  return <form ref={form} className={result ? 'dt-search dt-search-open' : 'dt-search'} role="search" onSubmit={submit}>
    <Input type="search" icon={<Icon name="search" />} value={query} placeholder={t('searchPlaceholder')} aria-label={t('searchLabel')}
      role="combobox" aria-autocomplete="list" aria-expanded={result !== undefined}
      aria-controls={result && !searchIsEmpty(result.value) ? LISTBOX_ID : undefined} aria-activedescendant={safeActive >= 0 ? searchOptionId(safeActive) : undefined}
      onChange={event => onChange(event.target.value)} onKeyDown={onKeyDown} />
    {result && <SearchResults result={result.value} query={result.query} onClose={show} active={safeActive}
      listboxId={LISTBOX_ID} optionId={searchOptionId} targets={targets} />}
  </form>
}

function Header({ masterId, openOffice }: { masterId: string | undefined; openOffice?: () => void }) {
  const { t, openSession, notify } = usePanel()
  const [glossary, setGlossary] = useState(false)
  return <header className="dt-head">
    <div className="dt-head-title"><h1 className="dt-title">{t('title')}</h1></div>
    <div className="dt-toolbar">
      <SearchBox />
      <Button variant="ghost" size="sm" icon={<Icon name="question" />} aria-label={t('glossary')} title={t('glossary')} aria-haspopup="dialog"
        onClick={() => setGlossary(true)} />
      {openOffice && <Button variant="outline" size="sm" icon={<Icon name="office" size={14} />} data-open-office="true"
        onClick={openOffice}>{t('officeSwitchToUnattended')}</Button>}
      <Button variant="outline" size="sm" icon={<Icon name="session" size={14} />} disabled={!masterId} title={t('bobSessionHint')}
        onClick={() => { if (masterId) openSession(masterId).catch(failure => notify(errorText(failure))) }}>{t('openMaster')}</Button>
    </div>
    <Glossary open={glossary} onClose={() => setGlossary(false)} />
  </header>
}

const MOBILE_PRIMARY_TABS: readonly Tab[] = ['overview', 'execution', 'team']
const MOBILE_MORE_PAGES = new Set<Tab>(['source', 'trigger', 'eval', 'settings'])

function MobileTabs({ route, openTab }: { route: Route; openTab: (tab: Tab) => void }) {
  const { t, navigate } = usePanel()
  const [moreOpen, setMoreOpen] = useState(false)
  useEffect(() => { setMoreOpen(false) }, [route])
  const inMore = MOBILE_MORE_PAGES.has(route.page)
  const activeMoreLabel = route.page === 'settings'
    ? (route.query.group === 'prompts' ? t('settingsGroup.prompts')
      : route.query.group === 'deployment' ? t('settingsGroup.deployment') : t('tab.settings'))
    : inMore ? t(`tab.${route.page}`) : ''
  const chooseTab = (tab: Tab) => { setMoreOpen(false); openTab(tab) }
  const chooseRoute = (next: Route) => { setMoreOpen(false); navigate(next) }
  return <div className="dt-tabs-mobile-wrap">
    <div role="tablist" aria-label={t('pagesLabel')} className="dt-tabs dt-tabs-mobile">
      {MOBILE_PRIMARY_TABS.map(value => <button key={value} type="button" role="tab" id={`dt-tab-${value}`} aria-controls="dt-page"
        aria-selected={route.page === value} tabIndex={route.page === value ? 0 : -1} className="dt-tab"
        onClick={() => chooseTab(value)}>{t(`tab.${value}`)}</button>)}
      <button type="button" id={inMore ? `dt-tab-${route.page}` : 'dt-tab-more'} className="dt-tab dt-tab-more"
        aria-expanded={moreOpen} aria-controls="dt-more-menu" data-active={inMore ? 'true' : undefined}
        onClick={() => setMoreOpen(open => !open)}>
        <span className="dt-tab-more-text">
          {inMore ? t('mobileMoreSettingsCurrent', { current: activeMoreLabel }) : t('mobileMoreSettings')}
        </span>
        <Icon name={moreOpen ? 'chevron-up' : 'chevron-down'} size={13} />
      </button>
    </div>
    {moreOpen && <div id="dt-more-menu" className="dt-more-menu" role="region" aria-label={t('mobileMoreSettings')}>
      <button type="button" className="dt-more-item" data-more-item="source"
        aria-current={route.page === 'source' ? 'page' : undefined} onClick={() => chooseTab('source')}>{t('tab.source')}</button>
      <button type="button" className="dt-more-item" data-more-item="trigger"
        aria-current={route.page === 'trigger' ? 'page' : undefined} onClick={() => chooseTab('trigger')}>{t('tab.trigger')}</button>
      <button type="button" className="dt-more-item" data-more-item="eval"
        aria-current={route.page === 'eval' ? 'page' : undefined} onClick={() => chooseTab('eval')}>{t('tab.eval')}</button>
      <button type="button" className="dt-more-item" data-more-item="prompts"
        aria-current={route.page === 'settings' && route.query.group === 'prompts' ? 'page' : undefined}
        onClick={() => chooseRoute(settingsRoute('prompts'))}>{t('settingsGroup.prompts')}</button>
      <button type="button" className="dt-more-item" data-more-item="deployment"
        aria-current={route.page === 'settings' && route.query.group === 'deployment' ? 'page' : undefined}
        onClick={() => chooseRoute(settingsRoute('deployment'))}>{t('settingsGroup.deployment')}</button>
      <button type="button" className="dt-more-item" data-more-item="settings"
        aria-current={route.page === 'settings' && route.query.group !== 'prompts' && route.query.group !== 'deployment' ? 'page' : undefined}
        onClick={() => chooseTab('settings')}>{t('mobileAllSettings')}</button>
    </div>}
  </div>
}

function Pages({ route, openTab, deploymentForm, openGroupChat, openOffice }: {
  route: Route; openTab: (tab: Tab) => void; deploymentForm: DeploymentForm; openGroupChat?: (teamId: string) => void; openOffice?: () => void
}) {
  const { t } = usePanel()
  const { state, error, reload } = usePanelData()
  const narrow = useNarrowViewport()
  // Keep the active tab scrolled into view on narrow screens when routes change via links.
  useEffect(() => { document.getElementById(`dt-tab-${route.page}`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }) }, [route.page])
  const waiting = error ? <p className="dt-error" role="alert">{error.message}</p> : <p className="dt-hint">{t('loading')}</p>
  const page = (() => {
    switch (route.page) {
      case 'overview': return <OverviewPage />
      case 'source': return <SourceStatus />
      case 'trigger': return route.id !== undefined ? <ThreadPage key={route.id} id={route.id} target={route.query?.trigger} />
        : <TriggerStatus filter={route.query?.filter ?? 'subscribed'} />
      case 'eval': return <EvalStatus filter={route.query?.filter ?? 'work'} window={route.query?.window}
        track={route.query?.track ?? 'intake'} verdict={route.query?.verdict ?? 'all'} paused={!!state?.paused} />
      case 'execution': return route.id !== undefined ? <TicketPage key={route.id} id={route.id} />
        : state ? <ExecutionStatus filter={route.query?.filter ?? 'open'} superagent={route.query?.superagent}
          executor={route.query?.executor} state={state} reload={reload} /> : waiting
      case 'team': return <TeamPage key={route.id ?? 'list'} id={route.id} openGroup={openGroupChat} />
      case 'settings': return state ? <SettingsPage key={state.masterId} group={route.query.group} query={route.query} state={state}
        deploymentForm={deploymentForm} /> : waiting
    }
  })()
  return <div className="dt-page">
    <div className="dt-column">
      <Header masterId={state?.masterId} openOffice={openOffice} />
      {error && state && <p className="dt-error" role="status">{error.message}</p>}
      {narrow ? <MobileTabs route={route} openTab={openTab} />
        : <SegmentedTabs className="dt-tabs" label={t('pagesLabel')} value={route.page} onChange={openTab}
          items={TABS.map(value => ({ value, label: t(`tab.${value}`), id: `dt-tab-${value}`, panelId: 'dt-page' }))} />}
      <main id="dt-page" role="tabpanel" aria-labelledby={`dt-tab-${route.page}`} className="dt-main">{page}</main>
    </div>
  </div>
}

/** Root panel component managing route history and shared panel state. */
export function App({ t, openSession, openGroupChat, openOffice, deploymentForm }: AppProps) {
  const [location, setLocation] = useState(initialLocation)
  useEffect(() => { remember(location) }, [location])
  // Preserve the last opened settings group across navigation so the Settings tab reopens at it.
  const move = useCallback((next: (current: Location) => Pick<Location, 'route' | 'stack'>) =>
    setLocation(current => ({ ...next(current), group: lastSettingsGroup(current) })), [])
  /** Navigates to `route`; `replace` swaps the current entry (filters, paging) instead of pushing a back step. */
  const navigate = useCallback((route: Route, replace = false) => move(current => ({ route,
    stack: replace ? current.stack : [...current.stack, current.route].slice(-20) })), [move])
  const back = useCallback(() => move(current => ({ route: current.stack.at(-1) ?? HOME, stack: current.stack.slice(0, -1) })), [move])
  const openTab = useCallback((tab: Tab) => move(current => ({ stack: [], route: tab === 'settings'
    ? settingsRoute(lastSettingsGroup(current)) : { page: tab, id: undefined } })), [move])
  useEffect(() => {
    const teamId = location.route.page === 'team' ? location.route.id : undefined
    if (!teamId) return undefined
    viewing(`team:${teamId}`)
    return () => clearViewing(`team:${teamId}`)
  }, [location.route])
  useEffect(() => {
    const onOpen = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      if (typeof id === 'string' && id) navigate({ page: 'team', id })
    }
    window.addEventListener(TEAM_OPEN, onOpen)
    return () => window.removeEventListener(TEAM_OPEN, onOpen)
  }, [navigate])
  useEffect(() => {
    const onRoute = (event: Event) => {
      const parsed = parseRoute((event as CustomEvent<unknown>).detail)
      if (parsed) navigate(parsed)
    }
    window.addEventListener(ROUTE_OPEN, onRoute)
    return () => window.removeEventListener(ROUTE_OPEN, onRoute)
  }, [navigate])
  return <PanelProvider t={t} openSession={openSession} navigate={navigate} back={back} backLabel={routeLabel(t, location.stack.at(-1) ?? HOME)}>
    <Pages route={location.route} openTab={openTab} deploymentForm={deploymentForm} openGroupChat={openGroupChat} openOffice={openOffice} />
  </PanelProvider>
}
