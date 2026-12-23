// @vitest-environment jsdom
// Wave 4 (WP-4): H5 (< 768px) shell.bottom 3-entry mobile command bar, compact tabs/settings folding, and Gate 3 P2 polish.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RosterWorkerRow, SuperagentRow } from '../src/app/views/teams.ts'
import type { StateView } from '../src/client/api.ts'
import { App } from '../src/client/app.tsx'
import { GroupChatPage } from '../src/client/group-chat.tsx'
import { GROUP_PANEL_ID } from '../src/client/index.tsx'
import { en, zh } from '../src/client/locales.ts'
import { MobileCommandBar, formatBadgeCount } from '../src/client/mobile-bar.tsx'
import { PanelProvider, mobileTodoBadgeCount, publishSharedPanelState } from '../src/client/provider.tsx'
import { ROUTE_CHANGED, remember, requestRoute } from '../src/client/route.ts'
import { SettingsPage } from '../src/client/settings.tsx'
import { settle, translator, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const PANEL_ID = 'dsh-superagent' as MainPanelId
const cleanups: (() => void)[] = []

function setViewport(width: number): void {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width })
  vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
    matches: query.includes('767.98px') ? width < 768 : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })))
}

function makeWorker(ticketId: string, stage: string, extra: Partial<RosterWorkerRow> = {}): RosterWorkerRow {
  return {
    ticketId,
    title: `Ticket ${ticketId}`,
    summary: `Summary ${ticketId}`,
    stage,
    archived: false,
    updatedAt: '2026-12-15T12:00:00Z',
    ...extra,
  }
}

function makeState(overrides: Partial<StateView> = {}): StateView {
  return {
    setup: {
      machine: { stateDir: '/srv/state', promptMaxChars: 100_000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15_000 },
      problem: null,
      feishuProblem: null,
      accounts: null,
    },
    load: { running: 0, queued: 0, a2aRunning: 0, maxWorkers: 3 },
    masterId: 'master',
    businessSessionId: 'superagent-alice',
    paused: false,
    health: {},
    a2aWorkbenchUrl: undefined,
    superagents: [],
    ...overrides,
  } as StateView
}

const dummyDeploymentForm = {
  read: () => ({}),
  write: async () => {},
  error: undefined,
  loading: false,
  values: {},
  schema: undefined,
  dirty: false,
  saving: false,
  save: async () => {},
  reset: () => {},
  setField: () => {},
} as never

function mountNode(element: React.ReactNode) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  let live = true
  const unmount = () => {
    if (!live) return
    live = false
    act(() => { root.unmount() })
    host.remove()
  }
  cleanups.push(unmount)
  act(() => { root.render(element) })
  return { host, root, unmount }
}

class FakeSource {
  static all: FakeSource[] = []
  closed = false
  onopen?: () => void
  onerror?: () => void
  constructor(readonly url: string) { FakeSource.all.push(this) }
  addEventListener() {}
  close() { this.closed = true }
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  publishSharedPanelState(undefined)
  sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1024 })
})

describe('mobileTodoBadgeCount & formatBadgeCount', () => {
  it('aggregates human-attention workers, pending approvals, failed/blocked tasks, and system problems without double-counting', () => {
    expect(mobileTodoBadgeCount(undefined)).toBe(0)
    expect(mobileTodoBadgeCount(makeState())).toBe(0)

    const alice: SuperagentRow = {
      id: 'alice',
      name: 'Alice',
      role: 'specialist',
      sessionId: 'superagent-alice',
      workers: [
        makeWorker('t-answer', 'answer'),
        makeWorker('t-failed', 'failed'),
        makeWorker('t-blocked', 'blocked'),
        makeWorker('t-approval', 'working', { pendingApprovalId: 'apr-1' }),
        makeWorker('t-question', 'working', { hasPendingQuestion: true }),
        makeWorker('t-req', 'working', { pendingRequestCount: 2 }),
        makeWorker('t-running', 'working'),
        makeWorker('t-archived', 'failed', { archived: true }),
      ],
    }
    const pm: SuperagentRow = {
      id: 'pm',
      name: 'PM',
      role: 'specialist',
      sessionId: 'superagent-pm',
      workers: [
        // Duplicate ticketId across two rows must only count once.
        makeWorker('t-failed', 'failed'),
        makeWorker('t-review', 'review'),
      ],
    }
    const state = makeState({
      paused: true,
      setup: {
        machine: { stateDir: '/srv/state', promptMaxChars: 100_000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15_000 },
        problem: { code: 'repositoryUnset', place: 'github', values: {} } as never,
        feishuProblem: null,
        accounts: null,
      },
      health: {
        runtime: { state: 'error', detail: 'boom' },
        github: { state: 'ready', detail: 'ok' },
        'sync:gh': { state: 'error', detail: 'ignored sync error' },
      },
      superagents: [alice, pm],
    })
    // Workers: t-answer, t-failed, t-blocked, t-approval, t-question, t-req, t-review = 7
    // System: paused (1) + setup.problem (1) + health.runtime error (1) = 3 -> Total = 10
    expect(mobileTodoBadgeCount(state)).toBe(10)
  })

  it('caps badge display at 99+ when count exceeds 99', () => {
    expect(formatBadgeCount(0)).toBe('0')
    expect(formatBadgeCount(7)).toBe('7')
    expect(formatBadgeCount(99)).toBe('99')
    expect(formatBadgeCount(100)).toBe('99+')
    expect(formatBadgeCount(240)).toBe('99+')
  })
})

describe('MobileCommandBar (shell.bottom)', () => {
  it('returns null on desktop (>= 768px) with zero DOM footprint', () => {
    setViewport(1280)
    const { host } = mountNode(<MobileCommandBar t={translator(zh)} activePanelId={null} />)
    expect(host.innerHTML).toBe('')
    expect(host.querySelector('.dt-mnav')).toBeNull()
  })

  it('renders 3 entries on H5 (< 768px), updates live badge without fetch/setInterval, and routes clicks cleanly', async () => {
    setViewport(390)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const intervalSpy = vi.spyOn(globalThis, 'setInterval')
    const selectPanel = vi.fn()
    const toggleSidebar = vi.fn()
    const closeRightbar = vi.fn()

    const workers = Array.from({ length: 105 }, (_, i) => makeWorker(`t-${i}`, 'failed'))
    publishSharedPanelState(makeState({
      superagents: [{ id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', workers }],
    }))

    const { host, root } = mountNode(
      <MobileCommandBar t={translator(zh)} activePanelId={null} selectPanel={selectPanel}
        toggleSidebar={toggleSidebar} closeRightbar={closeRightbar} />,
    )

    const nav = host.querySelector<HTMLElement>('nav.dt-mnav')
    expect(nav).not.toBeNull()
    expect(nav?.getAttribute('aria-label')).toBe(zh.mobileNavLabel)
    const messagesBtn = host.querySelector<HTMLButtonElement>('[data-mnav="messages"]')!
    const todoBtn = host.querySelector<HTMLButtonElement>('[data-mnav="todo"]')!
    const teamBtn = host.querySelector<HTMLButtonElement>('[data-mnav="team"]')!
    expect(messagesBtn.textContent).toContain(zh.mobileNavMessages)
    expect(todoBtn.textContent).toContain(zh.mobileNavTodo)
    expect(teamBtn.textContent).toContain(zh.mobileNavTeam)

    // Badge shows 99+ with accessible aria-label.
    const badge = todoBtn.querySelector<HTMLElement>('.dt-mnav-badge')!
    expect(badge.textContent).toBe('99+')
    expect(badge.getAttribute('aria-label')).toBe('99+ 项待处理')

    // Zero extra network requests or polling intervals!
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(intervalSpy).not.toHaveBeenCalled()

    // In chat view: messages is active; clicking messages opens the sidebar drawer.
    expect(messagesBtn.dataset.active).toBe('true')
    expect(todoBtn.dataset.active).toBeUndefined()
    expect(teamBtn.dataset.active).toBeUndefined()
    await act(async () => { messagesBtn.click() })
    expect(toggleSidebar).toHaveBeenCalledTimes(1)
    expect(selectPanel).not.toHaveBeenCalled()

    // Clicking Todo routes to overview + opens PANEL_ID + closes rightbar.
    const seenRoutes: unknown[] = []
    const onChanged = (event: Event) => seenRoutes.push((event as CustomEvent).detail)
    window.addEventListener(ROUTE_CHANGED, onChanged)
    try {
      await act(async () => { todoBtn.click() })
      expect(seenRoutes.at(-1)).toEqual({ page: 'overview' })
      expect(selectPanel).toHaveBeenLastCalledWith(PANEL_ID)
      expect(closeRightbar).toHaveBeenCalledTimes(1)

      // Rerender with activePanelId === PANEL_ID -> todo is now active.
      await act(async () => {
        root.render(<MobileCommandBar t={translator(zh)} activePanelId={PANEL_ID} selectPanel={selectPanel}
          toggleSidebar={toggleSidebar} closeRightbar={closeRightbar} />)
      })
      expect(host.querySelector<HTMLButtonElement>('[data-mnav="todo"]')?.dataset.active).toBe('true')
      expect(host.querySelector<HTMLButtonElement>('[data-mnav="team"]')?.dataset.active).toBeUndefined()

      // Clicking Team routes to team + opens PANEL_ID; ROUTE_CHANGED switches active highlight to Team.
      await act(async () => { host.querySelector<HTMLButtonElement>('[data-mnav="team"]')!.click() })
      expect(seenRoutes.at(-1)).toEqual({ page: 'team' })
      expect(host.querySelector<HTMLButtonElement>('[data-mnav="team"]')?.dataset.active).toBe('true')
      expect(host.querySelector<HTMLButtonElement>('[data-mnav="todo"]')?.dataset.active).toBeUndefined()

      // Clicking Messages from management panel switches back to session view (null) and closes rightbar.
      await act(async () => { host.querySelector<HTMLButtonElement>('[data-mnav="messages"]')!.click() })
      expect(selectPanel).toHaveBeenLastCalledWith(null)
      expect(closeRightbar).toHaveBeenCalledTimes(3)

      // Active state also recognizes GROUP_PANEL_ID as Messages.
      await act(async () => {
        root.render(<MobileCommandBar t={translator(zh)} activePanelId={GROUP_PANEL_ID} selectPanel={selectPanel}
          toggleSidebar={toggleSidebar} closeRightbar={closeRightbar} />)
      })
      expect(host.querySelector<HTMLButtonElement>('[data-mnav="messages"]')?.dataset.active).toBe('true')

      // Updating shared state to 0 removes the badge reactively without polling.
      await act(async () => { publishSharedPanelState(makeState()) })
      expect(host.querySelector('.dt-mnav-badge')).toBeNull()
    } finally {
      window.removeEventListener(ROUTE_CHANGED, onChanged)
    }
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(intervalSpy).not.toHaveBeenCalled()
  })

  it('syncs ROUTE_CHANGED from remember() and requestRoute()', () => {
    const events: unknown[] = []
    const listener = (event: Event) => events.push((event as CustomEvent).detail)
    window.addEventListener(ROUTE_CHANGED, listener)
    try {
      remember({ route: { page: 'team' }, stack: [] })
      requestRoute({ page: 'overview' })
      expect(events).toEqual([{ page: 'team' }, { page: 'overview' }])
    } finally {
      window.removeEventListener(ROUTE_CHANGED, listener)
    }
  })
})

describe('H5 compact tabs & folded Settings vs desktop preservation', () => {
  it('shows 4 compact tabs + expandable More Settings menu on H5 (< 768px) reaching all routes', async () => {
    setViewport(390)
    const { host } = mountNode(<App t={translator(zh)} openSession={async () => {}} deploymentForm={dummyDeploymentForm} />)
    await settle()

    expect(host.querySelector('.dt-tabs-mobile')).not.toBeNull()
    const primaryTabs = [...host.querySelectorAll<HTMLButtonElement>('.dt-tabs-mobile [role="tab"]')]
    expect(primaryTabs.map(tab => tab.textContent)).toEqual([zh['tab.overview'], zh['tab.execution'], zh['tab.team']])

    const moreBtn = host.querySelector<HTMLButtonElement>('.dt-tab-more')!
    expect(moreBtn.getAttribute('aria-expanded')).toBe('false')
    expect(moreBtn.textContent).toContain(zh.mobileMoreSettings)
    expect(host.querySelector('.dt-more-menu')).toBeNull()

    // Expand More Settings -> all 6 secondary shortcuts are reachable.
    await act(async () => { moreBtn.click() })
    expect(moreBtn.getAttribute('aria-expanded')).toBe('true')
    const menuItems = [...host.querySelectorAll<HTMLButtonElement>('.dt-more-menu .dt-more-item')]
    expect(menuItems.map(item => item.dataset.moreItem)).toEqual(['source', 'trigger', 'eval', 'prompts', 'deployment', 'settings'])

    // Pick Source -> menu auto-closes and More Settings button highlights active sub-item.
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-more-item="source"]')!.click() })
    await settle()
    expect(host.querySelector('.dt-more-menu')).toBeNull()
    const activeMoreBtn = host.querySelector<HTMLButtonElement>('.dt-tab-more')!
    expect(activeMoreBtn.dataset.active).toBe('true')
    expect(activeMoreBtn.textContent).toContain(zh['tab.source'])

    // Open menu again and jump directly to Prompts -> SettingsPage opens on prompts with folded group expanded.
    await act(async () => { activeMoreBtn.click() })
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-more-item="prompts"]')!.click() })
    await settle()
    expect(host.querySelector('.dt-more-menu')).toBeNull()
    expect(host.querySelector('.dt-tab-more')?.textContent).toContain(zh['settingsGroup.prompts'])
    expect(host.querySelector('.dt-settings-title')?.textContent).toBe(zh['settingsGroup.prompts'])
    expect(host.querySelector('.dt-settings-more-toggle')?.getAttribute('aria-expanded')).toBe('true')
  })

  it('folds low-frequency Settings groups on H5 (< 768px) and keeps all 7 tabs & 5 settings groups flat on desktop (>= 768px)', async () => {
    // H5: eval group keeps source/prompts/deployment collapsed by default, expandable on demand.
    setViewport(375)
    const navigated: unknown[] = []
    const h5 = mountNode(
      <PanelProvider t={translator(zh)} navigate={route => navigated.push(route)}>
        <SettingsPage group="eval" query={{}} state={makeState()} deploymentForm={dummyDeploymentForm} />
      </PanelProvider>,
    )
    await settle()
    const primaryLinks = [...h5.host.querySelectorAll<HTMLButtonElement>('.dt-settings-primary .dt-settings-link')]
    expect(primaryLinks.map(btn => btn.textContent)).toEqual([zh['settingsGroup.eval'], zh['settingsGroup.execution']])
    const moreToggle = h5.host.querySelector<HTMLButtonElement>('.dt-settings-more-toggle')!
    expect(moreToggle.textContent).toContain(zh.settingsMoreGroup)
    expect(moreToggle.getAttribute('aria-expanded')).toBe('false')
    expect(h5.host.querySelector('.dt-settings-more-list')).toBeNull()

    await act(async () => { moreToggle.click() })
    const foldedLinks = [...h5.host.querySelectorAll<HTMLButtonElement>('.dt-settings-more-list .dt-settings-link')]
    expect(foldedLinks.map(btn => btn.textContent)).toEqual([
      zh['settingsGroup.source'], zh['settingsGroup.prompts'], zh['settingsGroup.deployment'],
    ])
    await act(async () => { foldedLinks[2]!.click() })
    expect(navigated.at(-1)).toEqual({ page: 'settings', query: { group: 'deployment' } })
    h5.unmount()

    // Desktop (>= 768px): keeps full 7 tabs and 5 flat settings groups.
    setViewport(1280)
    const desktopApp = mountNode(<App t={translator(zh)} openSession={async () => {}} deploymentForm={dummyDeploymentForm} />)
    await settle()
    expect(desktopApp.host.querySelector('.dt-tabs-mobile')).toBeNull()
    expect([...desktopApp.host.querySelectorAll('[role="tab"]')].map(tab => tab.textContent)).toEqual([
      zh['tab.overview'], zh['tab.source'], zh['tab.trigger'], zh['tab.eval'], zh['tab.execution'], zh['tab.team'], zh['tab.settings'],
    ])
    desktopApp.unmount()

    const desktopSettings = mountNode(
      <PanelProvider t={translator(zh)}>
        <SettingsPage group="eval" query={{}} state={makeState()} deploymentForm={dummyDeploymentForm} />
      </PanelProvider>,
    )
    await settle()
    expect(desktopSettings.host.querySelector('.dt-settings-more')).toBeNull()
    expect([...desktopSettings.host.querySelectorAll('.dt-settings-nav .dt-settings-link')].map(btn => btn.textContent)).toEqual([
      zh['settingsGroup.source'], zh['settingsGroup.eval'], zh['settingsGroup.execution'], zh['settingsGroup.prompts'], zh['settingsGroup.deployment'],
    ])
  })
})

describe('Gate 3 P2 polish in GroupChatPage', () => {
  it('suppresses .dt-gc-pulse-bar when team.closed is true, and sets attention scope title on open groups', async () => {
    vi.stubGlobal('EventSource', FakeSource)
    server.a2aTasks = [
      { jobId: 'job-fail', originSessionId: 'superagent-writer', executionStatus: 'failed', title: 'Failed check' },
    ]

    // Open group: renders pulse bar and attention pill with clear scope title.
    const openView = mountNode(<PanelProvider t={translator(zh)}><GroupChatPage teamId="team1" /></PanelProvider>)
    await settle()
    const attentionBtn = openView.host.querySelector<HTMLButtonElement>('.dt-gc-pulse-attention')
    expect(attentionBtn).not.toBeNull()
    expect(attentionBtn?.getAttribute('title')).toBe(zh.groupPulseAttentionTitle)
    openView.unmount()

    // Closed group: suppresses .dt-gc-pulse-bar completely even with failed tasks.
    const closed = { at: '2026-12-15T12:00:00Z', by: 'alice', summary: 'Done' }
    const originalTeam = server.teams.teams[0]!
    server.teams = {
      teams: [{ ...originalTeam, closed }, ...server.teams.teams.slice(1)],
    }
    server.teamDetails = {
      ...server.teamDetails,
      team1: { team: { ...server.teamDetails.team1!.team, closed } },
    }
    const closedView = mountNode(<PanelProvider t={translator(zh)}><GroupChatPage teamId="team1" /></PanelProvider>)
    await settle()
    expect(closedView.host.querySelector('.dt-gc-pulse-bar')).toBeNull()
    expect(closedView.host.querySelector('.dt-gc-closed-bar')).not.toBeNull()
  })
})

describe('Wave 4 CSS & i18n invariants', () => {
  it('enforces safe-area-inset-bottom, desktop hiding media query, and explicit fallbacks on every var(--dt-*) in mobile-bar.css', () => {
    const css = readFileSync(join(process.cwd(), 'src/client/mobile-bar.css'), 'utf8')
    expect(css).toContain('safe-area-inset-bottom')
    expect(css).toContain('@media (min-width: 768px)')
    expect(css).toContain('.dt-mnav { display: none; }')
    expect(css).toContain('padding: 4px 72px calc(4px + env(safe-area-inset-bottom, 0px)) 6px')
    const roomCss = readFileSync(join(process.cwd(), 'src/client/group-chat.css'), 'utf8')
    expect(roomCss).toContain('.dt-gc-to-bottom-slot')
    expect(roomCss).toContain('.dt-gc-to-bottom')
    expect(roomCss).not.toContain('.dt-gc-jump')
    expect(css).toContain('var(--dt-')
    // No bare var(--dt-*) without an explicit literal fallback.
    expect([...css.matchAll(/var\(--dt-[a-zA-Z0-9-]+\)/g)].map(match => match[0])).toEqual([])
    // Bilingual copy is non-empty for every Wave 4 key.
    for (const key of [
      'mobileNavLabel', 'mobileNavMessages', 'mobileNavTodo', 'mobileNavTodoBadge', 'mobileNavTeam',
      'mobileMoreSettings', 'mobileMoreSettingsCurrent', 'mobileAllSettings', 'settingsMoreGroup',
      'groupPulseAttentionTitle',
    ] as const) {
      expect(zh[key].length).toBeGreaterThan(0)
      expect(en[key].length).toBeGreaterThan(0)
    }
  })
})
