// @vitest-environment jsdom
// Wave 2 integration guards: dual-channel session routing, roster filter/markers, breadcrumb, inspector mounts, and IA upgrades.
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { Roster } from '../src/client/roster.tsx'
import { GroupChatPage } from '../src/client/group-chat.tsx'
import { SuperagentSessionInspector, isSuperagentSessionId, registerSessionSidebar } from '../src/client/index.tsx'
import { at, remount, settle, tab, click, type, field, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
usePanel()
afterEach(() => { vi.unstubAllGlobals() })

async function render(node: ReactNode, more: { openSession?: (id: string) => Promise<void>; navigate?: (route: unknown) => void } = {}) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(<PanelProvider t={translator(zh)} openSession={more.openSession ?? (async () => {})}
    navigate={more.navigate as never}>{node}</PanelProvider>) })
  await settle()
  return { host, dispose: () => { act(() => { root.unmount() }); host.remove() } }
}
const translator = (dictionary: Record<string, string>) => ((key: string, params?: Record<string, unknown>) => {
  const template = dictionary[key] ?? key
  return params ? template.replace(/\{(\w+)\}/g, (_match, name: string) => name in params ? String(params[name]) : _match) : template
}) as never

it('opens an A2A worker ticket through the detail route and Workbench, never the local Session catalog', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human' },
    { id: 'pm', name: 'Mina', role: 'specialist', workers: [{ ticketId: 't-a2a', title: 'Please rewrite the whole remote pipeline',
      summary: 'Remote brief', sessionId: 'session-remote-uuid', stage: 'working', executor: 'a2a', jobId: 'job-1',
      workbenchUrl: 'http://gw.local/workbench?job=job-1', archived: false, updatedAt: '2026-12-01T00:00:00Z' }] },
  ] }
  const opened: string[] = []
  const routes: unknown[] = []
  const view = await render(<Roster wide sessions={{ list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } as never} />,
    { openSession: async id => { opened.push(id) }, navigate: route => routes.push(route) })
  const button = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.includes('Remote brief'))!
  await act(async () => { button.click() })
  expect(opened).toEqual([])
  expect(routes).toMatchObject([{ page: 'execution', id: 't-a2a' }])
  expect(view.host.querySelector<HTMLAnchorElement>('a.dt-roster-workbench')?.href).toBe('http://gw.local/workbench?job=job-1')
  const title = view.host.querySelector<HTMLElement>('.dt-roster-worker .dt-roster-name')?.getAttribute('title')
  expect(title).toBe('Please rewrite the whole remote pipeline')
  expect(view.host.querySelector('.dt-roster-lamp')?.getAttribute('data-shape')).toBe('ring')
  view.dispose()
})

it('does not call openSession for a released local specialist Session', async () => {
  server.superagents = { superagents: [{ id: 'me', name: 'You', role: 'human' }, { id: 'pm', name: 'Mina', role: 'specialist' }] }
  const sessions = { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} } }
  const opened: string[] = []
  const view = await render(<Roster wide sessions={sessions as never} />, { openSession: async id => { opened.push(id) } })
  const button = [...view.host.querySelectorAll<HTMLButtonElement>('.dt-roster-row')].find(item => item.textContent?.includes('Mina'))!
  await act(async () => { button.click() })
  expect(opened).toEqual([])
  expect(document.body.textContent).toContain(zh.rosterOpenFailed)
  view.dispose()
})

it('filters the roster by ticket title and encodes a failed state with a cross', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human' },
    { id: 'pm', name: 'Mina', role: 'specialist', workers: [
      { ticketId: 't1', title: 'Alpha task', summary: 'Alpha task', stage: 'working', executor: 'dsh', archived: false, updatedAt: '2026-12-01T00:00:00Z' },
      { ticketId: 't2', title: 'Beta task', summary: 'Beta task', stage: 'failed', executor: 'dsh', archived: false, updatedAt: '2026-12-01T00:00:00Z' },
    ] },
  ] }
  const view = await render(<Roster wide />)
  const input = view.host.querySelector<HTMLInputElement>(`input[aria-label="${zh.rosterFilterLabel}"]`)!
  await type(input, 'Beta')
  expect(view.host.textContent).toContain('Beta task')
  expect(view.host.textContent).not.toContain('Alpha task')
  expect(view.host.querySelector('.dt-roster-lamp')?.getAttribute('data-shape')).toBe('cross')
  view.dispose()
})

const TEAM = { id: 'g1', name: 'Copy group', kind: 'group' as const, leadId: 'alice',
  members: [{ id: 'me', name: 'You', role: 'human' as const }, { id: 'alice', name: 'Alice', role: 'specialist' as const, directory: '/srv/alice' }],
  counts: { proposed: 0, waiting: 0, working: 1, done: 1, failed: 0 } }
function stubConversationApi() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = new URL(url, 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
    if (path === 'state') return Response.json({ superagents: [], settings: {}, load: { running: 0, queued: 0 } })
    if (path === 'teams') return Response.json({ teams: [TEAM] })
    if (path === 'teams/g1') return Response.json({ team: TEAM,
      tasks: [{ id: 'k1', assigneeId: 'alice', assigneeName: 'Alice', text: 'Draft the copy', state: 'working', after: [], outputs: [], createdAt: '2026-12-01T00:00:00Z' }],
      messages: [], statuses: [{ id: 'alice', state: 'working', queued: 0 }] })
    if (path === 'superagents') return Response.json({ superagents: TEAM.members })
    if (path === 'superagents/alice/profile') return Response.json({ id: 'alice', name: 'Alice', directory: '/srv/alice',
      agentsMd: { path: 'AGENTS.md', content: '# Handbook\nAlways summarize', mtime: 1 }, skills: [] })
    return Response.json({ error: 'unavailable' }, { status: 503 })
  }))
}

it('mounts the three-tab inspector in group chat behind a breadcrumb that returns to management', async () => {
  stubConversationApi()
  const manage = vi.fn()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  const view = await render(<GroupChatPage teamId="g1" onOpenManage={manage} />)
  const breadcrumb = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.includes(zh.groupBreadcrumbBack))!
  expect(breadcrumb).toBeDefined()
  await act(async () => { breadcrumb.click() })
  expect(manage).toHaveBeenCalledTimes(1)
  const sidebar = view.host.querySelector('.dt-rsb-root')
  expect(sidebar).not.toBeNull()
  expect([...sidebar!.querySelectorAll('[role="tab"]')].map(item => item.textContent)).toEqual([zh['sidebarTab.tasks'], zh['sidebarTab.status'], zh['sidebarTab.memory']])
  expect(sidebar!.textContent).toContain('Draft the copy')
  const toggle = view.host.querySelector<HTMLButtonElement>(`button[aria-label="${zh.sidebarToggle}"]`)!
  await act(async () => { toggle.click() })
  expect(view.host.querySelector('.dt-rsb-root')).toBeNull()
  view.dispose()
})

it('mounts the specialist inspector for a superagent Session and guards the optional rightbar registration', async () => {
  stubConversationApi()
  expect(isSuperagentSessionId('superagent-alice')).toBe(true)
  expect(isSuperagentSessionId('orchestrator-alice')).toBe(true)
  expect(isSuperagentSessionId('some-other-session')).toBe(false)
  const view = await render(<SuperagentSessionInspector t={translator(zh)} sessionId="superagent-alice" />)
  const sidebar = view.host.querySelector('.dt-rsb-root')
  expect(sidebar).not.toBeNull()
  expect([...sidebar!.querySelectorAll('[role="tab"]')].map(item => item.textContent)).toEqual([zh['sidebarTab.tasks'], zh['sidebarTab.status'], zh['sidebarTab.memory']])
  const tabsInSidebar = [...sidebar!.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
  await act(async () => { tabsInSidebar[1]!.click() })
  expect(view.host.textContent).toContain('/srv/alice')
  await act(async () => { tabsInSidebar[2]!.click() })
  expect(view.host.textContent).toContain(zh.sidebarHandbook)
  view.dispose()

  const inject = vi.fn(() => () => {})
  const entries = vi.fn(() => [])
  registerSessionSidebar({ slots: { inject, register: () => () => {}, entries } } as never, translator(zh))
  expect(entries).toHaveBeenCalledWith('rightbar.session')
  expect(inject).toHaveBeenCalledTimes(1)
  const occupied = vi.fn(() => () => {})
  registerSessionSidebar({ slots: { inject: occupied, register: () => () => {}, entries: () => [{}] } } as never, translator(zh))
  expect(occupied).not.toHaveBeenCalled()
})

it('groups the Team tab by group chats and the prompt editor into three indented part groups', async () => {
  await remount()
  await click(tab(zh['tab.team']))
  const groupSection = [...document.querySelectorAll<HTMLElement>('.dt-section')].find(section =>
    section.textContent?.startsWith(zh.rosterGroups))!
  expect(groupSection).toBeDefined()
  expect([...groupSection.querySelectorAll('button')].some(button => button.textContent === zh.groupOpenChat)).toBe(true)
  at({ page: 'settings', query: { group: 'prompts' } })
  await remount()
  await settle()
  expect(document.querySelectorAll('.dt-prompt-nav .dt-nav-group[data-group]')).toHaveLength(3)
  expect(document.querySelectorAll('.dt-prompt-nav .dt-nav-leaves')).toHaveLength(3)
  const builtIn = [...document.querySelectorAll<HTMLButtonElement>('.dt-nav-leaves .dt-nav-item')]
    .find(item => item.textContent?.includes(zh['promptPart.runtime/worker']))!
  expect(builtIn).toBeDefined()
  await click(builtIn)
  await type(field<HTMLTextAreaElement>(zh.promptBody), 'Custom worker rule')
  expect(document.querySelector('.dt-overridden-badge')?.textContent).toContain(zh.promptChanged)
})
