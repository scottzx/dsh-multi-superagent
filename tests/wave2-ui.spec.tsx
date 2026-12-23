// @vitest-environment jsdom
// Wave 2 integration guards: dual-channel session routing, roster filter/markers, breadcrumb, inspector mounts, and IA upgrades.
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { SlotCore as SlotCoreType } from '@deepseek-ai/dsh-client-ui-slots/client'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { ROSTER_COLLAPSE_STORAGE_KEY, Roster } from '../src/client/roster.tsx'
import { GroupChatPage } from '../src/client/group-chat.tsx'
import { INSPECTOR_TAB_ID, SuperagentSessionInspector, superagentOfSession, registerSessionSidebar } from '../src/client/index.tsx'
import { at, remount, settle, tab, click, type, field, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
usePanel()
afterEach(() => {
  vi.unstubAllGlobals()
  window.localStorage.removeItem(ROSTER_COLLAPSE_STORAGE_KEY)
})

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

it('omits A2A subtasks and local worker rows from the left sidebar so only resident chats and groups appear', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm', workers: [
      { ticketId: 't-a2a', title: 'Please rewrite the whole remote pipeline',
        summary: 'Remote brief', sessionId: 'session-remote-uuid', stage: 'working', executor: 'a2a', jobId: 'job-1',
        workbenchUrl: 'http://gw.local/workbench?job=job-1', archived: false, updatedAt: '2026-12-01T00:00:00Z' },
      { ticketId: 't-dsh', title: 'Local temp fix', summary: 'Local temp fix', sessionId: 'worker-t-dsh',
        stage: 'working', executor: 'dsh', archived: false, updatedAt: '2026-12-01T00:00:00Z' },
    ] },
  ] }
  const opened: string[] = []
  const view = await render(<Roster wide sessions={{ list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } } as never} />,
    { openSession: async id => { opened.push(id) } })
  expect(view.host.textContent).toContain('Mina')
  expect(view.host.querySelector('[data-node-id="pm"] .dt-roster-twist')).toBeNull()
  expect(view.host.querySelector('.dt-roster-worker')).toBeNull()
  expect(view.host.querySelector('.dt-ws-leaf-count')).toBeNull()
  expect(view.host.textContent).not.toContain('Remote brief')
  expect(view.host.textContent).not.toContain('Local temp fix')
  await act(async () => { view.host.querySelector<HTMLButtonElement>('[data-node-id="pm"] .dt-ws-node-row')!.click() })
  expect(opened).toEqual(['superagent-pm'])
  view.dispose()
})

it('does not call openSession for a released local specialist Session', async () => {
  server.superagents = { superagents: [{ id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' }, { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' }] }
  const sessions = { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} } }
  const opened: string[] = []
  const view = await render(<Roster wide sessions={sessions as never} />, { openSession: async id => { opened.push(id) } })
  const button = [...view.host.querySelectorAll<HTMLButtonElement>('.dt-roster-row')].find(item => item.textContent?.includes('Mina'))!
  await act(async () => { button.click() })
  expect(opened).toEqual([])
  expect(document.body.textContent).toContain(zh.rosterOpenFailed)
  view.dispose()
})

it('filters the roster by resident name and group name without matching hidden worker tickets', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm', workers: [
      { ticketId: 't1', title: 'Alpha task', summary: 'Alpha task', stage: 'working', executor: 'dsh', archived: false, updatedAt: '2026-12-01T00:00:00Z' },
      { ticketId: 't2', title: 'Beta task', summary: 'Beta task', stage: 'failed', executor: 'dsh', archived: false, updatedAt: '2026-12-01T00:00:00Z' },
    ] },
    { id: 'nova', name: 'Nova', role: 'specialist', sessionId: 'superagent-nova' },
  ] }
  const view = await render(<Roster wide />)
  const input = view.host.querySelector<HTMLInputElement>(`input[aria-label="${zh.rosterFilterLabel}"]`)!
  await type(input, 'Mina')
  expect(view.host.textContent).toContain('Mina')
  expect(view.host.textContent).not.toContain('Nova')
  await type(input, '文案团队')
  expect(view.host.textContent).toContain('文案团队')
  expect(view.host.textContent).not.toContain('Mina')
  await type(input, 'Beta task')
  expect(view.host.textContent).not.toContain('Mina')
  expect(view.host.textContent).not.toContain('Beta task')
  view.dispose()
})

const TEAM = { id: 'g1', name: 'Copy group', kind: 'group' as const, leadId: 'alice', roomId: 'room-wave2',
  members: [{ id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' as const }, { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice' as const, directory: '/srv/alice' }],
  counts: { proposed: 0, waiting: 0, working: 1, done: 1, failed: 0 } }
function stubConversationApi() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = new URL(url, 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
    if (path === 'state') return Response.json({ superagents: [], settings: {}, load: { running: 0, queued: 0 } })
    if (path === 'teams') return Response.json({ teams: [TEAM] })
    if (path === 'teams/g1') return Response.json({ team: TEAM })
    if (path === 'rooms') return Response.json({ rooms: [
      { roomId: 'room-wave2', title: 'Copy group', teamId: 'g1', teamName: 'Copy group', source: 'local' },
    ] })
    if (path === 'rooms/room-wave2') return Response.json({ roomId: 'room-wave2', title: 'Copy group', createdAt: '',
      createdBySessionId: 'superagent-alice', maxAutoHops: 3, autoHops: 0, memberCount: 2,
      viewer: { kind: 'person', name: 'You' }, members: [{ kind: 'person', name: 'You' },
        { kind: 'session', sessionId: 'superagent-alice', superagentId: 'alice', name: 'Alice' }],
      messages: [], processRequests: [] })
    if (path === 'a2a/tasks') return Response.json({ tasks: [{ jobId: 'job-wave2', title: 'Draft the copy', executionStatus: 'working' }], total: 1 })
    if (path === 'a2a/approvals') return Response.json({ items: [], total: 0 })
    if (path === 'superagents') return Response.json({ superagents: TEAM.members })
    if (path === 'superagents/alice/profile') return Response.json({ id: 'alice', name: 'Alice', directory: '/srv/alice',
      agentsMd: { path: 'AGENTS.md', content: '# Handbook\nAlways summarize', mtime: 1 }, skills: [] })
    return Response.json({ error: 'unavailable' }, { status: 503 })
  }))
}

it('mounts the three-tab inspector in group chat with settings returning to management and no header back button', async () => {
  stubConversationApi()
  const manage = vi.fn()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  const view = await render(<GroupChatPage teamId="g1" onOpenManage={manage} />)
  expect(view.host.querySelector('[data-testid="dt-gc-back"]')).toBeNull()
  const settingsBtn = view.host.querySelector<HTMLButtonElement>(`[aria-label="${zh.groupOpenSettings}"]`)!
  expect(settingsBtn).not.toBeNull()
  await act(async () => { settingsBtn.click() })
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
  expect(superagentOfSession('superagent-alice', TEAM.members)?.id).toBe('alice')
  expect(superagentOfSession('superagent-unknown', TEAM.members)).toBeUndefined()
  expect(superagentOfSession('some-other-session', TEAM.members)).toBeUndefined()
  expect(superagentOfSession('superagent-alice', [{ ...TEAM.members[1]!, resident: false }])).toBeUndefined()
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

  const inject = vi.fn((_name: string, register: () => void) => { register(); return () => {} })
  const register = vi.fn((_options: Record<string, unknown>, _component: never) => () => {})
  registerSessionSidebar({ slots: { inject, register } } as never, translator(zh))
  expect(inject).toHaveBeenCalledWith('rightbar.session', expect.any(Function))
  expect(register).toHaveBeenCalledWith(expect.objectContaining({ name: 'rightbar.session', priority: 1_000_000 }),
    expect.any(Function))
  // Unavailable injection is a no-op, not a crash.
  expect(() => registerSessionSidebar({ slots: {} } as never, translator(zh))).not.toThrow()
})

it('lets the shipped priority-0 rightbar owner win without throwing', async () => {
  // Real SlotCore from DSH's browser module bundle: ascending priority, lowest live entry wins, duplicate priority throws.
  let loaded: { SlotCore?: typeof SlotCoreType } | undefined
  const host = window as Window & { __ModuleLoader__?: { load(entry: { factory: (req: (id: string) => unknown) => unknown }): void } }
  const previous = host.__ModuleLoader__
  host.__ModuleLoader__ = { load: entry => { loaded = entry.factory(() => ({})) as { SlotCore?: typeof SlotCoreType } } }
  try {
    await import('@deepseek-ai/dsh-client-ui-slots/client')
  } finally {
    if (previous === undefined) delete host.__ModuleLoader__
    else host.__ModuleLoader__ = previous
  }
  const core = new loaded!.SlotCore!()
  core.register({ name: 'root', children: {
    'rightbar.session': { kind: 'single', scope: 'session' },
    'sidebar.right.pane.tab': { kind: 'keyed', scope: 'session' },
    'sidebar.right.pane.tab.title': { kind: 'keyed', scope: 'session' },
  } } as never, (() => null) as never)
  const shipped = () => null
  core.register({ name: 'rightbar.session' } as never, shipped as never)
  const slots = {
    inject: (_name: string, callback: () => void) => { callback(); return () => {} },
    register: (options: Record<string, unknown>, component: never) => core.register(options as never, component),
  }
  expect(() => registerSessionSidebar({ slots } as never, translator(zh))).not.toThrow()
  const entries = core.entries('rightbar.session')
  expect(entries).toHaveLength(2)
  expect(entries.map(entry => entry.options.priority ?? 0)).toEqual([0, 1_000_000])
  expect(core.entriesOfSlot('rightbar.session')[0]!.component).toBe(shipped)
  // The guide chain is no longer registered or selected: the shipped guide page is left alone.
  expect(core.entries('sidebar.right.tab.guide')).toHaveLength(0)
  expect(core.entries('sidebar.right.pane.tab').some(entry => entry.options.key === INSPECTOR_TAB_ID)).toBe(true)
  expect(core.entries('sidebar.right.pane.tab.title').some(entry => entry.options.key === INSPECTOR_TAB_ID)).toBe(true)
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
