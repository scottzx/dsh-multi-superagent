// @vitest-environment jsdom
/**
 * Focused coverage for the 5 DSH 0.3.0-rc.2 UI/UX fixes and the top-bar `:3080` dual-tab switcher:
 * 1. Left sidebar scroll handoff (`useSectionScroller`), manifest `dsh.client.inject`, and token updates
 * 2. Org tree unbound specialist merge, live presence/active/avatar, clean subtitle, empty twistie fix, and collapse persistence
 * 3. Agent conversation box tokens, macOS leading clearance, card accents, viewport-anchored jump button, and drawer mutual exclusion
 * 4. Right sidebar DockKit adaptation, always-mounted `<style>`, real `ctx` PromotePanel navigation without double polling, and `close()`
 * 5. Top-bar `:3080` switcher zero-flicker interception, dual-tab focus reuse, and full descriptor cleanup
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Component, act, type ComponentType, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { buildWorkspaceTree, type Superagent } from '../src/core/index.ts'
import { WorkspaceRosterService } from '../src/app/workspace-roster.ts'
import { clearSharedEtagCache } from '../src/client/api.ts'
import { SearchBox } from '../src/client/app.tsx'
import { GroupChatPage } from '../src/client/group-chat.tsx'
import { DESKTOP_SWITCHER_ID, GROUP_PANEL_ID, GuideInspector, apply, desktopSessionUrl, installDesktopSwitcher, installRightbarGuard } from '../src/client/index.tsx'
import { en, zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { ROSTER_COLLAPSE_STORAGE_KEY, Roster } from '../src/client/roster.tsx'
import { sidebarStyles } from '../src/client/right-sidebar.tsx'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
usePanel()

const nativeInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
afterEach(() => {
  clearSharedEtagCache()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  try { window.localStorage.removeItem(ROSTER_COLLAPSE_STORAGE_KEY) } catch {}
  if (nativeInnerWidth) Object.defineProperty(window, 'innerWidth', nativeInnerWidth)
  else delete (window as { innerWidth?: number }).innerWidth
})

const readClient = (name: string) => readFileSync(join(process.cwd(), 'src/client', name), 'utf8')
const t = translator(zh)

describe('1. Left sidebar scroll handoff, manifest inject, and tokens', () => {
  it('declares all required DSH 0.3 client packages in dsh.client.inject and updates removed roster tokens', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
      dsh: { client: { inject: string[] } }
    }
    expect(pkg.dsh.client.inject).toEqual(expect.arrayContaining([
      '@deepseek-ai/dsh-api-session-controller',
      '@deepseek-ai/dsh-client-ui-session',
      '@deepseek-ai/dsh-client-ui-session-status',
      '@deepseek-ai/dsh-client-ui-sidebar-right',
    ]))
    const css = readClient('roster.css')
    expect(css).toContain('.dt-roster:not(.dt-roster-rail)')
    expect(css).toContain('max-height: 100cqh')
    expect(css).toContain('.dt-roster-scroll')
    expect(css).toContain('.dt-roster-rail { flex: 1; min-height: 0; overflow-y: auto;')
    expect(css).toContain('--dsw-alias-label-dimmed')
    expect(css).toContain('--dsw-alias-state-error-primary')
    expect(css).not.toContain('--dsw-alias-label-quaternary')
    expect(css).not.toContain('--dsw-alias-state-danger-primary')
  })

  it('binds DSH 0.3 useSectionScroller ref onto .dt-roster-scroll and falls back safely when absent', async () => {
    type SlotEntry = { options: { name: string }; component: ComponentType<Record<string, unknown>> }
    const entries: SlotEntry[] = []
    const ctx = {
      slots: {
        inject: (_name: string, register: () => void) => { register(); return () => {} },
        register: (options: SlotEntry['options'], component: SlotEntry['component']) => { entries.push({ options, component }); return () => {} },
      },
      locale: { register: () => () => {}, bind: () => t },
      effect: (fn: () => unknown) => { fn() },
      sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} }, refresh: vi.fn(async () => {}) },
      uiWorkspace: { openSession: vi.fn() },
      get: () => undefined,
    }
    apply(ctx as never)
    const workspaces = entries.find(entry => entry.options.name === 'sidebar.workspaces')!
    const bound: (HTMLElement | null)[] = []
    const useSectionScroller = () => ({ bindScrollerRef: (el: HTMLElement | null) => { bound.push(el) } })

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => { root.render(<workspaces.component wide useSectionScroller={useSectionScroller} />) })
      await settle()
      const scrollEl = host.querySelector<HTMLElement>('.dt-roster-scroll')
      expect(scrollEl).not.toBeNull()
      expect(bound.filter(Boolean).at(-1)).toBe(scrollEl)

      // Also renders safely without useSectionScroller.
      await act(async () => { root.render(<workspaces.component wide />) })
      await settle()
      expect(host.querySelector('.dt-roster-scroll')).not.toBeNull()
    } finally {
      act(() => { root.unmount() })
      host.remove()
    }
  })
})

describe('2. Org tree unbound specialists, presence/avatar, and collapse UX', () => {
  it('populates sessionId and superagentId on server workspace tree nodes and active rows', () => {
    const residents = new Map<string, Superagent>([
      ['app', { id: 'app', name: 'App PM', role: 'specialist', directory: '/ws/app', sessionId: 'session-custom-app', status: 'active', createdAt: '2026-01-01T00:00:00Z' }],
      ['web', { id: 'web', name: 'Web PM', role: 'specialist', directory: '/ws/web', status: 'active', createdAt: '2026-01-01T00:00:00Z' }],
    ])
    const service = new WorkspaceRosterService({
      engine: { superagents: () => [...residents.values()], addSuperagent: s => s },
      kv: { get: () => undefined, set: () => {} },
      workbench: { activity: vi.fn(), decisions: vi.fn(), decideWorkspace: vi.fn() },
      rootHome: '/alice',
      buildTree: buildWorkspaceTree,
    })
    const view = service.list()
    expect(view.tree.nodes.find(node => node.id === 'app')).toMatchObject({ sessionId: 'session-custom-app', superagentId: 'app' })
    expect(view.tree.nodes.find(node => node.id === 'web')).toMatchObject({ sessionId: 'superagent-web', superagentId: 'web' })
    expect(view.active.find(row => row.id === 'app')).toMatchObject({ sessionId: 'session-custom-app', superagentId: 'app' })
  })

  it('merges unbound specialists into wide and rail views, resolves live presence/active/avatar, and avoids cluttering L1 children', async () => {
    server.workspaceRoster = {
      tree: {
        nodes: [
          { id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'active', compressed: false, depth: 0 },
          // Server node without sessionId/superagentId still resolves via memberOf/fallback and does not show L1 `-1` badge.
          { id: 'repo', name: 'Repo', cwd: '/Users/scott/src/repo', level: 1, status: 'active', parentId: 'alice', compressed: true, depth: 1 },
        ],
      },
      active: [{ id: 'repo', name: 'Repo', cwd: '/Users/scott/src/repo', level: 1, status: 'active' }],
      archived: [{ id: 'sleeping', name: 'Sleeping', cwd: '/Users/scott/src/sleeping', level: 1, status: 'archived' }],
    }
    server.superagents = {
      superagents: [
        { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
        { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
        { id: 'repo', name: 'Repo', role: 'specialist', sessionId: 'superagent-repo', directory: '/Users/scott/src/repo' },
        { id: 'ops-mac-storage', name: 'Ops Storage', role: 'specialist', sessionId: 'superagent-ops-mac-storage' },
        { id: 'sleeping', name: 'Sleeping', role: 'specialist', sessionId: 'superagent-sleeping', directory: '/Users/scott/src/sleeping' },
      ],
    }
    const sessions = {
      list: {
        getSnapshot: () => ({
          phase: 'ready',
          byId: {
            'superagent-repo': { running: true, retainedBy: { mainView: 1 } },
            'superagent-ops-mac-storage': { running: false, retainedBy: { mainView: 0 } },
          },
        }),
        subscribe: () => () => {},
      },
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(<PanelProvider t={t}><Roster wide sessions={sessions as never} /></PanelProvider>)
      })
      await settle()
      // Unbound specialist appears; archived specialist does not.
      expect(host.querySelector('[data-node-id="ops-mac-storage"]')).not.toBeNull()
      expect(host.querySelector('.dt-ws-active [data-node-id="sleeping"]')).toBeNull()
      // Server tree node gets live presence, avatar, active highlight, clean subtitle, and no L1 `-1` badge.
      const repoLi = host.querySelector<HTMLElement>('[data-node-id="repo"]')!
      expect(repoLi.dataset.compressed).toBe('true')
      expect(repoLi.querySelector('.dt-ws-compress')).toBeNull()
      const repoRow = repoLi.querySelector<HTMLButtonElement>('.dt-ws-node-row')!
      expect(repoRow.dataset.active).toBe('true')
      expect(repoRow.dataset.presence).toBe('working')
      expect(repoRow.querySelector('.dt-roster-avatar')).not.toBeNull()
      expect(repoRow.textContent).not.toContain('active')
      expect(repoRow.textContent).not.toContain('/Users/scott/src/repo')
      expect(repoRow.title).toContain('/Users/scott/src/repo')

      // Collapsed rail also contains the unbound specialist.
      await act(async () => {
        root.render(<PanelProvider t={t}><Roster wide={false} sessions={sessions as never} /></PanelProvider>)
      })
      await settle()
      expect(host.querySelector('.dt-roster-mark[title="Ops Storage"]')).not.toBeNull()
      expect(host.querySelector('.dt-roster-mark[title="Repo"]')?.getAttribute('data-active')).toBe('true')
    } finally {
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('defaults worker leaves to collapsed, avoids empty twisties, and persists Alice/Groups/node collapse in localStorage', async () => {
    server.superagents = {
      superagents: [
        { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
        {
          id: 'pm', name: 'Mina', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'superagent-pm',
          workers: [
            { ticketId: 't-1', title: 'Alpha work', summary: 'Alpha work', sessionId: 'worker-t-1', stage: 'working', executor: 'dsh', archived: false, updatedAt: '2026-12-01T00:00:00Z' },
          ],
        },
        {
          id: 'sub-dev', name: 'Dev Sub', role: 'specialist', layer: 'specialist', roleKind: 'developer',
          parentSessionId: 'superagent-pm', sessionId: 'session-sub-dev',
        },
        {
          id: 'solo', name: 'Solo', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'superagent-solo',
          workers: [],
        },
      ],
    }
    server.workspaceRoster = {
      tree: {
        nodes: [
          { id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, sessionId: 'superagent-alice' },
          { id: 'pm', name: 'Mina', cwd: '/srv/app', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'alice', parentSource: 'path', compressed: false, depth: 1, superagentId: 'pm', sessionId: 'superagent-pm' },
          { id: 'sub-dev', name: 'Dev Sub', cwd: '/srv/app', layer: 'specialist', roleKind: 'developer', level: 1, status: 'active', updatedAt: '', parentId: 'pm', parentSource: 'explicit', compressed: false, depth: 2, superagentId: 'sub-dev', sessionId: 'session-sub-dev' },
          { id: 'solo', name: 'Solo', cwd: '/srv/solo', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'alice', parentSource: 'path', compressed: false, depth: 1, superagentId: 'solo', sessionId: 'superagent-solo' },
        ],
      },
      active: [],
      archived: [],
    }
    const sessions = { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }
    const mountRoster = async () => {
      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      await act(async () => { root.render(<PanelProvider t={t}><Roster wide sessions={sessions as never} /></PanelProvider>) })
      await settle()
      return { host, dispose: () => { act(() => { root.unmount() }); host.remove() } }
    }

    const first = await mountRoster()
    try {
      // No worker leaves or leaf-count pills appear in the left sidebar; leaf resident node has no twistie.
      expect(first.host.querySelector('.dt-roster-worker')).toBeNull()
      expect(first.host.querySelector('.dt-ws-leaf-count')).toBeNull()
      expect(first.host.textContent).not.toContain('Alpha work')
      expect(first.host.querySelector('[data-node-id="solo"] .dt-roster-twist')).toBeNull()

      // PM with resident specialist child starts expanded; collapse pm, Alice root, and Groups.
      const pmTwist = first.host.querySelector<HTMLButtonElement>('[data-node-id="pm"] .dt-roster-twist')!
      expect(pmTwist.getAttribute('aria-expanded')).toBe('true')
      expect(first.host.querySelector('[data-node-id="sub-dev"]')).not.toBeNull()
      await act(async () => { pmTwist.click() })
      expect(pmTwist.getAttribute('aria-expanded')).toBe('false')
      expect(first.host.querySelector('[data-node-id="sub-dev"]')).toBeNull()

      const aliceTwist = first.host.querySelector<HTMLButtonElement>('.dt-ws-root-twist')!
      expect(aliceTwist.getAttribute('aria-expanded')).toBe('true')
      await act(async () => { aliceTwist.click() })
      expect(aliceTwist.getAttribute('aria-expanded')).toBe('false')
      expect(first.host.querySelector('[data-node-id="pm"]')).toBeNull()

      const groupToggle = first.host.querySelector<HTMLButtonElement>('.dt-roster-section-toggle')!
      expect(groupToggle.getAttribute('aria-expanded')).toBe('true')
      await act(async () => { groupToggle.click() })
      expect(groupToggle.getAttribute('aria-expanded')).toBe('false')
      expect(first.host.textContent).not.toContain('文案团队')
    } finally {
      first.dispose()
    }

    // Remounting restores persisted Alice / PM / Groups collapse choices from localStorage.
    const second = await mountRoster()
    try {
      expect(second.host.querySelector<HTMLButtonElement>('.dt-ws-root-twist')?.getAttribute('aria-expanded')).toBe('false')
      expect(second.host.querySelector<HTMLButtonElement>('.dt-roster-section-toggle')?.getAttribute('aria-expanded')).toBe('false')
      // Expanding Alice restores pm's persisted collapsed state (sub-dev stays hidden until pm is expanded).
      await act(async () => { second.host.querySelector<HTMLButtonElement>('.dt-ws-root-twist')!.click() })
      expect(second.host.querySelector<HTMLButtonElement>('[data-node-id="pm"] .dt-roster-twist')?.getAttribute('aria-expanded')).toBe('false')
      expect(second.host.querySelector('[data-node-id="sub-dev"]')).toBeNull()

      // Filtering by a resident name shows it cleanly without any empty twistie or worker rows.
      await type(second.host.querySelector<HTMLInputElement>('.dt-roster-filter input')!, 'Solo')
      expect(second.host.querySelector('[data-node-id="solo"] .dt-roster-twist')).toBeNull()
      expect(second.host.querySelector('.dt-roster-worker')).toBeNull()
    } finally {
      second.dispose()
    }

    // Storage throwing errors never crashes Roster.
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    const third = await mountRoster()
    try {
      expect(third.host.querySelector('[data-node-id="pm"]')).not.toBeNull()
      await act(async () => { third.host.querySelector<HTMLButtonElement>('.dt-roster-section-toggle')!.click() })
      expect(third.host.querySelector<HTMLButtonElement>('.dt-roster-section-toggle')?.getAttribute('aria-expanded')).toBe('false')
    } finally {
      third.dispose()
    }
  })
})

describe('3. Agent conversation box tokens, geometry, and mutually exclusive drawers', () => {
  it('replaces removed tokens in chat.css and fixes macOS clearance, card accents, and jump anchoring in group-chat.css', () => {
    const chatCss = readClient('chat.css')
    for (const removed of [
      '--dsw-alias-bg-elevated',
      '--dsw-alias-border-base',
      '--dsw-alias-brand-surface',
      '--dsw-alias-state-info-surface',
      '--dsw-alias-state-warn-surface',
    ]) {
      expect(chatCss).not.toContain(removed)
    }
    expect(chatCss).toContain('--dsw-alias-bg-layer-1')
    expect(chatCss).toContain('--dsw-alias-state-warn-tertiary')

    const gcCss = readClient('group-chat.css')
    expect(gcCss).not.toContain('--dsh-frame-top-clearance')
    expect(gcCss).toContain('padding-inline-start: calc(16px + max(0px, calc(var(--dsh-frame-leading-clearance, 0px) - 20px)))')
    expect(gcCss).toContain('.dt-gc-card-task { box-shadow:')
    expect(gcCss).toContain('inset 3px 0 0')
    expect(gcCss).toContain('.dt-gc-card-decision { box-shadow:')
    expect(gcCss).not.toContain('bottom: 132px')
    expect(gcCss).toContain('.dt-gc-viewport')
  })

  it('keeps InfoDrawer and ConversationRightSidebar mutually exclusive in GroupChatPage', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => { root.render(<PanelProvider t={t}><GroupChatPage teamId="team1" /></PanelProvider>) })
      await settle()
      // Inspector starts open on wide viewport; InfoDrawer is closed.
      expect(host.querySelector('.dt-rsb-root')).not.toBeNull()
      expect(host.querySelector('.dt-gc-drawer')).toBeNull()
      // Jump button viewport container wraps the scroll area.
      expect(host.querySelector('.dt-gc-viewport > .dt-gc-scroll')).not.toBeNull()

      // Opening InfoDrawer closes the inspector.
      await act(async () => { host.querySelector<HTMLButtonElement>('.dt-gc-drawer-toggle')!.click() })
      expect(host.querySelector('.dt-gc-drawer')).not.toBeNull()
      expect(host.querySelector('.dt-rsb-root')).toBeNull()

      // Opening the inspector closes InfoDrawer.
      await act(async () => { host.querySelector<HTMLButtonElement>('.dt-gc-inspector-toggle')!.click() })
      expect(host.querySelector('.dt-rsb-root')).not.toBeNull()
      expect(host.querySelector('.dt-gc-drawer')).toBeNull()
    } finally {
      act(() => { root.unmount() })
      host.remove()
    }
  })
})

describe('4. Right sidebar GuideInspector styles, PromotePanel navigation, close(), and DockKit mode', () => {
  it('injects styles, calls close() on quick actions, wires real ctx openSession for PromotePanel, and avoids double polling', async () => {
    server.superagents = {
      superagents: [
        { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
        { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' },
      ],
    }
    const openSession = vi.fn()
    const selectPanel = vi.fn()
    const openTab = vi.fn()
    const close = vi.fn()
    const sessions = {
      list: {
        getSnapshot: () => ({
          phase: 'ready',
          byId: {
            'superagent-pm': {},
            ...Object.fromEntries(server.promoted.map(item => [item.sessionId, {}])),
          },
        }),
        subscribe: () => () => {},
      },
      refresh: vi.fn(async () => {}),
    }
    const ctx = {
      sessions,
      uiWorkspace: { openSession },
      get: (name: string) => name === 'layout' ? { selectPanel } : undefined,
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      // Ordinary session: mounted directly with ctx (no enclosing PanelProvider).
      await act(async () => {
        root.render(<GuideInspector t={t} sessionId="session-plain" ctx={ctx as never}
          tabInfo={{ tab: { actions: { openTab, close } } }} />)
      })
      await settle()
      // Always renders <style>{sidebarStyles}</style> for ordinary sessions.
      const styleEl = host.querySelector('style')
      expect(styleEl).not.toBeNull()
      expect(styleEl?.textContent).toBe(sidebarStyles)
      expect(readClient('right-sidebar.css')).toContain('.dt-si-promote')
      expect(readClient('right-sidebar.css')).not.toContain('--dsw-alias-label-error')
      expect(readClient('right-sidebar.css')).toContain('.dt-session-inspector .dt-rsb-root, .dt-rsb-docked { flex: 1 1 auto; width: 100%; max-width: none; border-left: 0; }')

      // Quick button invokes BOTH openTab and close().
      const filesBtn = host.querySelector<HTMLButtonElement>('.dt-si-launch-action')!
      await act(async () => { filesBtn.click() })
      expect(openTab).toHaveBeenCalledWith('files', { replaceTab: true })
      expect(close).toHaveBeenCalledTimes(1)

      // ResidentBindPanel merges into the existing superagent and opens its preserved Session through ctx.uiWorkspace.openSession!
      const existingBtn = host.querySelector<HTMLButtonElement>('[data-bind-target="existing"]')!
      await act(async () => { existingBtn.click() })
      expect(host.querySelector('[data-bind-mode]')).toBeNull()
      const submit = [...host.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === zh.residentBindSubmit)!
      await act(async () => { submit.click() })
      await settle()
      expect(server.promoted).toHaveLength(1)
      expect(server.promoted[0]).toMatchObject({ mode: 'inherit', targetSuperagentId: 'pm', sessionId: 'superagent-pm' })
      expect(openSession).toHaveBeenCalledWith(server.promoted[0]!.sessionId)

      // Resident session inside GuideInspector: single GET state (no nested PanelProvider), docked mode hides internal collapse button.
      server.requests.length = 0
      await act(async () => {
        root.render(<GuideInspector t={t} sessionId={server.promoted[0]!.sessionId} ctx={ctx as never}
          tabInfo={{ tab: { actions: { openTab, close } } }} />)
      })
      await settle()
      expect(host.querySelector('.dt-rsb-root.dt-rsb-docked')).not.toBeNull()
      expect(host.querySelector('.dt-rsb-collapse')).toBeNull()
      // No second PanelProvider means at most 1 GET state for the mounted provider.
      expect(server.requests.filter(request => request.path === 'state' && request.method === 'GET').length).toBeLessThanOrEqual(1)
    } finally {
      act(() => { root.unmount() })
      host.remove()
    }
  })
})

describe('5. Top-bar :3080 switcher (zero-flicker, dual-tab reuse, and cleanup)', () => {
  it('formats the desktop URL from location and provides bilingual copy', () => {
    expect(desktopSessionUrl({ protocol: 'http:', hostname: 'localhost' })).toBe('http://localhost:3080/')
    expect(desktopSessionUrl({ protocol: 'https:', hostname: 'mac-mini.local' })).toBe('https://mac-mini.local:3080/')
    expect(zh.openDesktopSession).toBe('会话桌面')
    expect(en.openDesktopSession).toBe('Session Desktop')
  })

  it('intercepts layout.selectPanel via ctx.inject, reuses the open :3080 tab without reload, and restores descriptors on cleanup', () => {
    class FakeLayout {
      selected: (MainPanelId | null)[] = []
      selectPanel(id: MainPanelId | null) {
        this.selected.push(id)
      }
    }
    const layout = new FakeLayout()
    const cleanups: (() => void)[] = []
    const ctx = {
      slots: {
        inject: (_name: string, register: () => void) => { register(); return () => {} },
        register: () => () => {},
      },
      locale: { register: () => () => {}, bind: () => t },
      effect: (fn: () => (() => void) | void) => { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
      inject: (_deps: string[], callback: (child: { layout: FakeLayout; effect: (fn: () => (() => void) | void) => void }) => void) => {
        callback({ layout, effect: fn => { const d = fn(); if (typeof d === 'function') cleanups.push(d) } })
      },
      sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} }, refresh: vi.fn(async () => {}) },
      uiWorkspace: { openSession: vi.fn() },
      get: (name: string) => name === 'layout' ? layout : undefined,
    }

    const firstTab = { closed: false, focus: vi.fn() }
    const secondTab = { closed: false, focus: vi.fn() }
    const openSpy = vi.spyOn(window, 'open')
      .mockReturnValueOnce(firstTab as unknown as Window)
      .mockReturnValueOnce(secondTab as unknown as Window)

    apply(ctx as never)

    // First click opens named tab (no noopener/noreferrer) and focuses it without calling FakeLayout.prototype.selectPanel.
    layout.selectPanel(DESKTOP_SWITCHER_ID)
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(openSpy).toHaveBeenCalledWith(desktopSessionUrl(), DESKTOP_SWITCHER_ID)
    expect(firstTab.focus).toHaveBeenCalledTimes(1)
    expect(layout.selected).toEqual([])

    // Second click while tab is open reuses it via focus() with zero reload (no second window.open).
    layout.selectPanel(DESKTOP_SWITCHER_ID)
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(firstTab.focus).toHaveBeenCalledTimes(2)
    expect(layout.selected).toEqual([])

    // Once user closes the :3080 tab, clicking opens a fresh named tab.
    firstTab.closed = true
    layout.selectPanel(DESKTOP_SWITCHER_ID)
    expect(openSpy).toHaveBeenCalledTimes(2)
    expect(secondTab.focus).toHaveBeenCalledTimes(1)

    // Other panels pass through untouched with intact `this`.
    layout.selectPanel(GROUP_PANEL_ID)
    expect(layout.selected).toEqual([GROUP_PANEL_ID])

    // Cleanup removes the own property shadowing FakeLayout.prototype.selectPanel.
    for (const dispose of cleanups) dispose()
    expect(Object.prototype.hasOwnProperty.call(layout, 'selectPanel')).toBe(false)
    expect(layout.selectPanel).toBe(FakeLayout.prototype.selectPanel)

    // Plain object descriptor cleanup also restores the exact original descriptor.
    const originalFn = vi.fn()
    const plain = { selectPanel: originalFn }
    const restorePlain = installDesktopSwitcher(plain)
    expect(plain.selectPanel).not.toBe(originalFn)
    restorePlain()
    expect(plain.selectPanel).toBe(originalFn)
  })
})

describe('6. sidebar.workspaces takeover hardening & zero-overhead diagnostics', () => {
  class OuterSlotBoundary extends Component<{ children: ReactNode; onCatch: (error: unknown) => void }, { caught: boolean }> {
    state = { caught: false }
    static getDerivedStateFromError() { return { caught: true } }
    override componentDidCatch(error: unknown) { this.props.onCatch(error) }
    render() { return this.state.caught ? <div data-outer-abdicated="true" /> : this.props.children }
  }

  it('catches useSectionScroller throw inside RosterBoundary without bubbling to outer slot boundary, recovers on Retry, and tolerates undefined return', async () => {
    type SlotEntry = { options: { name: string; priority?: number }; component: ComponentType<Record<string, unknown>> }
    const entries: SlotEntry[] = []
    const ctx = {
      slots: {
        inject: (_name: string, register: () => void) => { register(); return () => {} },
        register: (options: SlotEntry['options'], component: SlotEntry['component']) => { entries.push({ options, component }); return () => {} },
      },
      locale: { register: () => () => {}, bind: () => t },
      effect: (fn: () => unknown) => { fn() },
      sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} }, refresh: vi.fn(async () => {}) },
      uiWorkspace: { openSession: vi.fn() },
      get: () => undefined,
    }
    apply(ctx as never)
    const workspaces = entries.find(entry => entry.options.name === 'sidebar.workspaces')!

    const outerCaught = vi.fn()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    let shouldThrow = true
    const useSectionScroller = () => {
      if (shouldThrow) throw new Error('scroller unavailable')
      return undefined
    }

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          <OuterSlotBoundary onCatch={outerCaught}>
            <workspaces.component wide useSectionScroller={useSectionScroller} />
          </OuterSlotBoundary>,
        )
      })
      await settle()
      // Caught inside RosterBoundary: outer slot boundary NEVER fires (no abdication).
      expect(outerCaught).not.toHaveBeenCalled()
      expect(host.querySelector('[data-outer-abdicated]')).toBeNull()
      expect(host.querySelector('.dt-roster')).not.toBeNull()
      expect(host.textContent).toContain('scroller unavailable')
      expect(errorSpy).toHaveBeenCalledWith('[dsh-superagent] sidebar.workspaces error:', expect.any(Error), expect.anything())
      expect(server.requests.some(r => r.path === 'client-diagnostics' && r.method === 'POST')).toBe(true)

      // Clear throw (returns undefined) and click Retry -> recovers cleanly inside .dt-roster without crashing.
      shouldThrow = false
      const retryBtn = host.querySelector<HTMLButtonElement>('.dt-roster-retry')!
      expect(retryBtn).not.toBeNull()
      await act(async () => { retryBtn.click() })
      await settle()
      expect(outerCaught).not.toHaveBeenCalled()
      expect(host.querySelector('.dt-roster-scroll')).not.toBeNull()
      expect(host.querySelector('.dt-roster-retry')).toBeNull()
    } finally {
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('renders MountedRoster without crashing or abdicating when layout.panelInfo.getSnapshot throws', async () => {
    type SlotEntry = { options: { name: string }; component: ComponentType<Record<string, unknown>> }
    const entries: SlotEntry[] = []
    const ctx = {
      slots: {
        inject: (_name: string, register: () => void) => { register(); return () => {} },
        register: (options: SlotEntry['options'], component: SlotEntry['component']) => { entries.push({ options, component }); return () => {} },
      },
      locale: { register: () => () => {}, bind: () => t },
      effect: (fn: () => unknown) => { fn() },
      sessions: { list: { getSnapshot: () => undefined, subscribe: () => () => {} }, refresh: vi.fn(async () => {}) },
      uiWorkspace: { openSession: vi.fn() },
      get: (name: string) => name === 'layout'
        ? { panelInfo: { getSnapshot: () => { throw new Error('panelInfo broken') }, subscribe: () => { throw new Error('subscribe broken') } } }
        : undefined,
    }
    apply(ctx as never)
    const workspaces = entries.find(entry => entry.options.name === 'sidebar.workspaces')!
    const outerCaught = vi.fn()

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          <OuterSlotBoundary onCatch={outerCaught}>
            <workspaces.component wide />
          </OuterSlotBoundary>,
        )
      })
      await settle()
      expect(outerCaught).not.toHaveBeenCalled()
      expect(host.querySelector('.dt-roster-scroll')).not.toBeNull()
      expect(host.querySelector('.dt-roster-retry')).toBeNull()
    } finally {
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('does not crash PanelProvider when GET state returns {} without .load', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const path = new URL(url, 'http://127.0.0.1:3082').pathname
      if (path.endsWith('/state')) return Response.json({})
      return Response.json({})
    })
    vi.stubGlobal('fetch', fetchMock)

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(<PanelProvider t={t} interval={0}><div data-probe="ok">alive</div></PanelProvider>)
      })
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
      expect(host.querySelector('[data-probe="ok"]')?.textContent).toBe('alive')
    } finally {
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('registers sidebar.workspaces even if installDesktopSwitcher or registerSessionSidebar fails, and only sends diagnostics on failure', () => {
    vi.useFakeTimers()
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const entries: { name: string; priority?: number }[] = []
      const cleanups: (() => void)[] = []
      let active = true
      const ctx = {
        slots: {
          inject: (name: string, register: () => void) => {
            if (name === 'rightbar.session' || name === 'plugins.row.config') throw new Error(`${name} boom`)
            register()
            return () => {}
          },
          register: (options: { name: string; priority?: number }) => { entries.push(options); return () => {} },
          snapshot: () => [{
            type: 'slot',
            name: 'sidebar.workspaces',
            occupants: [
              { registrant: 'dsh-superagent', priority: -1_000_000, active },
              { registrant: 'ui-workspace', priority: 0, active: !active },
            ],
          }],
        },
        locale: { register: () => () => {}, bind: () => t },
        effect: (fn: () => (() => void) | void) => { const d = fn(); if (typeof d === 'function') cleanups.push(d) },
        inject: (_deps: string[], callback: (child: { layout: unknown; effect: (fn: () => (() => void) | void) => void }) => void) => {
          const frozenLayout = Object.freeze({ selectPanel: () => {} })
          callback({ layout: frozenLayout, effect: fn => { const d = fn(); if (typeof d === 'function') cleanups.push(d) } })
        },
        sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} }, refresh: vi.fn(async () => {}) },
        uiWorkspace: { openSession: vi.fn() },
        get: () => undefined,
      }

      expect(() => apply(ctx as never)).not.toThrow()
      expect(entries.find(entry => entry.name === 'sidebar.workspaces')).toMatchObject({ priority: -1_000_000 })
      expect(errorSpy).toHaveBeenCalled()

      // Happy path: our -1_000_000 occupant is active -> 2000ms timer sends ZERO requests.
      vi.advanceTimersByTime(2500)
      expect(server.requests.filter(r => r.path === 'client-diagnostics')).toHaveLength(0)

      for (const dispose of cleanups) dispose()
      cleanups.length = 0

      // Unhealthy path: our entry is not active -> 2000ms timer sends ONE diagnostic beacon.
      active = false
      apply(ctx as never)
      vi.advanceTimersByTime(2100)
      const diags = server.requests.filter(r => r.path === 'client-diagnostics')
      expect(diags).toHaveLength(1)
      expect(diags[0]?.body).toMatchObject({ event: 'slot-not-active', slot: 'sidebar.workspaces' })
      for (const dispose of cleanups) dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('7. 2026-12-15 Desktop + H5 QA audit fixes (P1/P2 + ETag sharing)', () => {
  it('installRightbarGuard closes rightbar on non-session main panels and on narrow <768px viewports', () => {
    vi.useFakeTimers()
    try {
      // Desktop viewport (>= 768px): does not close while on a 1:1 session, closes when switching to Superagent or Group Chat.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
      let activePanelId: MainPanelId | null = null
      const listeners = new Set<() => void>()
      const closeRightbar = vi.fn()
      const layout = {
        closeRightbar,
        panelInfo: {
          getSnapshot: () => ({ activePanelId }) as never,
          subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
        },
      }
      const disposeDesktop = installRightbarGuard(layout)
      expect(closeRightbar).not.toHaveBeenCalled()

      activePanelId = 'dsh-superagent' as MainPanelId
      for (const fn of listeners) fn()
      expect(closeRightbar).toHaveBeenCalledTimes(1)

      activePanelId = null
      for (const fn of listeners) fn()
      expect(closeRightbar).toHaveBeenCalledTimes(1)

      activePanelId = GROUP_PANEL_ID
      for (const fn of listeners) fn()
      expect(closeRightbar).toHaveBeenCalledTimes(2)

      disposeDesktop()
      activePanelId = 'dsh-superagent' as MainPanelId
      for (const fn of listeners) fn()
      expect(closeRightbar).toHaveBeenCalledTimes(2)

      // Narrow H5 viewport (< 768px): closes immediately on install and after the delayed tick even on a session.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
      activePanelId = null
      closeRightbar.mockClear()
      const disposeMobile = installRightbarGuard(layout)
      expect(closeRightbar).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(150)
      expect(closeRightbar.mock.calls.length).toBeGreaterThanOrEqual(2)
      disposeMobile()
    } finally {
      vi.useRealTimers()
    }
  })

  it('installRightbarGuard intercepts async H5 openRightbar auto-restore, allows post-gesture opens, blocks non-session opens with reflow, and cleans up descriptors/listeners', async () => {
    vi.useFakeTimers()
    try {
      // 1) H5 (< 768px): async RightbarSeat mount at 500ms without user gesture is blocked and collapses sidebarRight.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
      let activePanelId: MainPanelId | null = null
      const listeners = new Set<() => void>()
      class FakeLayout {
        opened: [boolean | undefined, boolean | undefined][] = []
        closed = 0
        openRightbar(track?: boolean, fullscreen?: boolean) { this.opened.push([track, fullscreen]) }
        closeRightbar() { this.closed += 1 }
        panelInfo = {
          getSnapshot: () => ({ activePanelId }) as never,
          subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
        }
      }
      const layout = new FakeLayout()
      let expanded = true
      const toggleExpanded = vi.fn(() => { expanded = !expanded })
      const sidebarRight = { isExpanded: () => expanded, toggleExpanded }

      const addSpy = vi.spyOn(window, 'addEventListener')
      const removeSpy = vi.spyOn(window, 'removeEventListener')
      const disposeMobile = installRightbarGuard(layout, () => sidebarRight)
      // Startup immediately closes layout and collapses already-expanded sidebarRight.
      expect(layout.closed).toBeGreaterThanOrEqual(1)
      expect(toggleExpanded).toHaveBeenCalledTimes(1)
      expect(expanded).toBe(false)

      // Simulate RightbarSeat mounting asynchronously at 500ms, restoring expanded=true and calling openRightbar(false, true).
      vi.advanceTimersByTime(500)
      const closedBeforeAsync = layout.closed
      expanded = true
      layout.openRightbar(false, true)
      await Promise.resolve()
      expect(layout.opened).toEqual([])
      expect(layout.closed).toBe(closedBeforeAsync + 1)
      expect(toggleExpanded).toHaveBeenCalledTimes(2)
      expect(expanded).toBe(false)

      // 2) After a real pointerdown user gesture on H5, openRightbar(false, true) is allowed through.
      window.dispatchEvent(new Event('pointerdown'))
      expanded = true
      layout.openRightbar(false, true)
      await Promise.resolve()
      expect(layout.opened).toEqual([[false, true]])
      expect(toggleExpanded).toHaveBeenCalledTimes(2)
      expect(expanded).toBe(true)

      // 2b) Manual mobile re-open via `click` or `touchstart` (even ~1300ms later after slide-in animation)
      // is allowed through AND forces fullscreen `(false, true)` when `args[1]` isn't explicitly `true`.
      vi.advanceTimersByTime(2000)
      window.dispatchEvent(new Event('click'))
      vi.advanceTimersByTime(1300)
      layout.openRightbar(true, false)
      await Promise.resolve()
      expect(layout.opened).toEqual([[false, true], [false, true]])
      expect(toggleExpanded).toHaveBeenCalledTimes(2)

      vi.advanceTimersByTime(2000)
      window.dispatchEvent(new Event('touchstart'))
      layout.openRightbar()
      await Promise.resolve()
      expect(layout.opened).toEqual([[false, true], [false, true], [false, true]])
      expect(toggleExpanded).toHaveBeenCalledTimes(2)

      // Once the 1500ms gesture window expires, unprompted auto-restore is blocked again.
      vi.advanceTimersByTime(1600)
      expanded = true
      layout.openRightbar(false, true)
      await Promise.resolve()
      expect(layout.opened).toHaveLength(3)
      expect(toggleExpanded).toHaveBeenCalledTimes(3)
      expect(expanded).toBe(false)

      // Clean disposal restores prototype descriptor and removes all 4 capture-phase window listeners.
      disposeMobile()
      expect(Object.prototype.hasOwnProperty.call(layout, 'openRightbar')).toBe(false)
      expect(layout.openRightbar).toBe(FakeLayout.prototype.openRightbar)
      for (const eventName of ['pointerdown', 'touchstart', 'click', 'keydown']) {
        expect(addSpy).toHaveBeenCalledWith(eventName, expect.any(Function), true)
        expect(removeSpy).toHaveBeenCalledWith(eventName, expect.any(Function), true)
      }

      // 3) Desktop (>= 768px): switching from 1:1 session to Superagent blocks openRightbar, closes rightbar, and fires a single resize reflow.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 })
      const plainOpen = vi.fn()
      const plainClose = vi.fn()
      const plainLayout = {
        openRightbar: plainOpen,
        closeRightbar: plainClose,
        panelInfo: {
          getSnapshot: () => ({ activePanelId }) as never,
          subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
        },
      }
      const desktopExpanded = vi.fn(() => true)
      const desktopToggle = vi.fn()
      const resizeEvents = vi.fn()
      window.addEventListener('resize', resizeEvents)
      try {
        activePanelId = null
        const disposeDesktop = installRightbarGuard(plainLayout, () => ({ isExpanded: desktopExpanded, toggleExpanded: desktopToggle }))
        // On 1:1 desktop session, openRightbar forwards normally.
        plainLayout.openRightbar(true, false)
        expect(plainOpen).toHaveBeenCalledTimes(1)
        expect(plainOpen).toHaveBeenCalledWith(true, false)

        // Transition null -> dsh-superagent closes rightbar synchronously + follow-up + dispatches one resize reflow, without collapsing persisted desktop sidebarRight state.
        activePanelId = 'dsh-superagent' as MainPanelId
        for (const fn of listeners) fn()
        expect(plainClose).toHaveBeenCalledTimes(1)
        // Any attempt to reopen rightbar while on Superagent is suppressed and redirected to closeRightbar.
        plainLayout.openRightbar(true, false)
        expect(plainOpen).toHaveBeenCalledTimes(1)
        expect(plainClose).toHaveBeenCalledTimes(2)
        await Promise.resolve()
        vi.advanceTimersByTime(32)
        expect(plainClose.mock.calls.length).toBeGreaterThanOrEqual(3)
        expect(resizeEvents).toHaveBeenCalledTimes(1)
        expect(desktopToggle).not.toHaveBeenCalled()

        // Plain object disposal restores exact original openRightbar function.
        disposeDesktop()
        expect(plainLayout.openRightbar).toBe(plainOpen)
      } finally {
        window.removeEventListener('resize', resizeEvents)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('opens the SearchBox empty-state dropdown automatically when typing a query with 0 matches', async () => {
    vi.useFakeTimers()
    server.search = { items: [], threads: [] }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => { root.render(<PanelProvider t={t} interval={0}><SearchBox /></PanelProvider>) })
      const input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Alice')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      // Advance past debounce and flush pending promise microtasks.
      await act(async () => { vi.advanceTimersByTime(300) })
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      const dropdown = host.querySelector('.dt-search-results')
      expect(dropdown).not.toBeNull()
      expect(dropdown?.textContent).toContain('没有找到')
    } finally {
      act(() => { root.unmount() })
      host.remove()
      vi.useRealTimers()
    }
  })

  it('keeps GroupChatPage quick mentions free of raw person-* UUIDs', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace('/orchestrator/api/', '')
      const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
      if (path === 'state') return json({ load: { running: 0, queued: 0, maxWorkers: 2 }, superagents: [] })
      if (path === 'superagents') return json({ superagents: [{ id: 'lead', name: 'Lead', role: 'specialist', sessionId: 'superagent-lead' }] })
      if (path === 'teams') return json({ teams: [{ id: 'g1', name: 'All', kind: 'group', leadId: 'lead', roomId: 'r1', members: [], counts: { proposed: 0, waiting: 0, working: 0, done: 0, failed: 0 } }] })
      if (path === 'teams/g1') return json({ team: { id: 'g1', name: 'All', kind: 'group', leadId: 'lead', roomId: 'r1', members: [], counts: { proposed: 0, waiting: 0, working: 0, done: 0, failed: 0 } }, tasks: [], messages: [], statuses: [] })
      if (path === 'rooms/r1') return json({
        roomId: 'r1', title: 'All', createdAt: '', createdBySessionId: 'superagent-lead', maxAutoHops: 3, autoHops: 0, memberCount: 2,
        viewer: { kind: 'person', name: 'You' },
        members: [
          { sessionId: 'person-14cd049b-dead-beef', name: 'person-14cd049b-dead-beef' },
          { kind: 'session', sessionId: 'superagent-lead', superagentId: 'lead', name: 'Lead' },
        ],
        messages: [],
        processRequests: [],
      })
      if (path === 'a2a/tasks') return json({ tasks: [], total: 0 })
      if (path === 'a2a/approvals') return json({ items: [], total: 0 })
      return json({})
    }))
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      await act(async () => { root.render(<PanelProvider t={t} interval={0}><GroupChatPage teamId="g1" /></PanelProvider>) })
      await settle()
      const chips = [...host.querySelectorAll('.dt-gc-quick-chip')].map(el => el.textContent?.trim())
      expect(chips).toEqual(['L@Lead'])
      expect(host.textContent).not.toContain('person-14cd049b')
    } finally {
      act(() => { root.unmount() })
      host.remove()
    }
  })

  it('reuses ETag across PanelProvider remounts so GET a2a/tasks hits 304 Not Modified', async () => {
    const seenIfNoneMatch: (string | undefined)[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      const path = url.pathname.replace('/orchestrator/api/', '')
      const headers = (init?.headers ?? {}) as Record<string, string>
      const json = (value: unknown, extra: Record<string, string> = {}) =>
        new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json', ...extra } })
      if (path === 'a2a/tasks') {
        seenIfNoneMatch.push(headers['if-none-match'])
        if (headers['if-none-match'] === 'W/"tasks-v1"') return new Response(null, { status: 304, headers: { etag: 'W/"tasks-v1"' } })
        return json({ tasks: [{ jobId: 'j1', title: 'Task 1', executionStatus: 'working' }], total: 1 }, { etag: 'W/"tasks-v1"' })
      }
      if (path === 'a2a/approvals') return json({ items: [], total: 0 })
      if (path === 'state') return json({ load: { running: 0, queued: 0, maxWorkers: 2 }, superagents: [{ id: 'lead', name: 'Lead', role: 'specialist', sessionId: 'superagent-lead' }] })
      return json({})
    }))
    const mountOnce = async () => {
      const host = document.createElement('div')
      document.body.append(host)
      const root = createRoot(host)
      await act(async () => { root.render(<GuideInspector t={t} sessionId="superagent-lead" />) })
      await settle()
      act(() => { root.unmount() })
      host.remove()
    }
    await mountOnce()
    await mountOnce()
    expect(seenIfNoneMatch[0]).toBeUndefined()
    expect(seenIfNoneMatch[1]).toBe('W/"tasks-v1"')
  })

  it('contains responsive H5, narrow-rail, double-border, inline-metric, and capability-chip CSS fixes', () => {
    const gcCss = readClient('group-chat.css')
    expect(gcCss).toContain('flex-wrap: wrap; row-gap: 6px; column-gap: 12px;')
    expect(gcCss).toContain('@media (max-width: 640px)')

    const rosterCss = readClient('roster.css')
    expect(rosterCss).toContain('scrollbar-width: none;')
    expect(rosterCss).toContain('.dt-roster-rail::-webkit-scrollbar { display: none; }')
    expect(rosterCss).toContain('.dt-roster-filter .dt-input, .dt-roster-filter .dt-input:focus-within')
    expect(rosterCss).toContain('border: none;')

    const clientCss = readClient('client.css')
    expect(clientCss).toContain('.dt-page { box-sizing: border-box; width: 100%; min-width: 0; flex: 1 1 auto;')
    expect(clientCss).toContain('.dt-ticket-meta { flex-wrap: wrap; min-width: 0; max-width: 100%; }')
    expect(clientCss).toContain('.dt-ticket-note { min-width: 0; max-width: 100%; white-space: normal; overflow-wrap: anywhere; word-break: break-word;')
    expect(clientCss).toContain('.dt-lv-inline { display: inline-flex; flex: none; flex-wrap: nowrap; white-space: nowrap; }')
    expect(clientCss).toContain('.dt-flow { display: inline-flex; align-items: center; gap: 4px; flex-wrap: nowrap;')
    expect(clientCss).toContain('@media (max-width: 640px)')
    expect(clientCss).toContain('.dt-glossary thead { display: none; }')

    const rsbCss = readClient('right-sidebar.css')
    expect(rsbCss).toContain('.dt-rsb-caps { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap;')
    expect(rsbCss).toContain('.dt-rsb-cap { display: inline-flex; align-items: center; width: auto;')

    // Wave 1 WP-1A H5 (< 768px) rightbar manual open fix: scoped strictly under @media (max-width: 767.98px)
    // so desktop (>= 768px) keeps native DSH animations untouched.
    const mobileRightbarBlock = /@media \(max-width: 767\.98px\) \{([\s\S]*?)\n\}/.exec(clientCss)?.[1]
    expect(mobileRightbarBlock).toBeDefined()
    expect(mobileRightbarBlock).toContain('[data-sidebar-right-panel][data-sidebar-right-open] { --dsh-sidebar-right-panel-width: calc(100vw + 1px); width: calc(100vw + 1px); }')
    expect(mobileRightbarBlock).toContain("[data-sidebar-right-panel] [data-dockkit-host='dock']")
    expect(mobileRightbarBlock).toContain('transition: none !important;')
    expect(mobileRightbarBlock).toContain("[data-sidebar-right-panel][data-sidebar-right-open] [data-dockkit-host='dock']")
    expect(mobileRightbarBlock).toContain('transform: none !important; visibility: visible !important;')
    // Verify none of these host-panel overrides leak outside the mobile media query.
    const withoutMobileBlock = clientCss.replace(/@media \(max-width: 767\.98px\) \{[\s\S]*?\n\}/g, '')
    expect(withoutMobileBlock).not.toContain('data-sidebar-right-panel')
    expect(withoutMobileBlock).not.toContain('data-dockkit-host')
  })
})
