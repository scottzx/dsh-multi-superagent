// @vitest-environment jsdom
// The compact conversation inspector: three tab panels, both conversation modes, read-only memory, and the collapsed rail.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, expect, it, vi } from 'vitest'
import type { RosterWorkerRow, SuperagentRow } from '../src/app/views/teams.ts'
import { notifyA2ALiveChanged, useA2ALive } from '../src/client/a2a-live.ts'
import { GroupChatPage } from '../src/client/group-chat.tsx'
import { SuperagentSessionInspector } from '../src/client/index.tsx'
import { zh } from '../src/client/locales.ts'
import type { Presence } from '../src/client/presence.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { a2aWorkbenchUrl, ConversationRightSidebar, partitionA2ATasks, partitionSidebarTasks, ticketWorkbenchUrl,
  type ConversationRightSidebarProps, type ConversationSidebarMode, type SidebarTask } from '../src/client/right-sidebar.tsx'
import { settle, translator, usePanel } from './fixtures/panel.tsx'

usePanel()

interface ProfileStub {
  id: string
  name: string
  directory: string
  agentsMd: { path: string; content: string; mtime: number } | null
  skills: unknown[]
}
const handbook = { path: 'AGENTS.md', content: '# Handbook\nAlways summarize', mtime: 1 }
let profiles: Record<string, ProfileStub> = {}

beforeEach(() => {
  profiles = {}
  // Minimal read-only profile stub; all other panel routes return an empty body.
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/orchestrator/api/state')) {
      return new Response(JSON.stringify({ load: { running: 0, queued: 0, maxWorkers: 2 } }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    // The live A2A routes are read by the group chat and the inspector: answer them with an empty page, never `{}`.
    if (/\/orchestrator\/api\/a2a\/tasks$/.test(url.pathname)) {
      return new Response(JSON.stringify({ tasks: [], total: 0 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (/\/orchestrator\/api\/a2a\/approvals$/.test(url.pathname)) {
      return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const match = /\/orchestrator\/api\/superagents\/([^/]+)\/profile$/.exec(url.pathname)
    if (!match) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    const id = decodeURIComponent(match[1]!)
    const value = profiles[id] ?? { id, name: id, directory: '/srv/agent', agentsMd: handbook, skills: [] }
    return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
})

const member = (id: string, name: string, extra: Partial<SuperagentRow> = {}): SuperagentRow =>
  ({ id, name, role: 'specialist', sessionId: `superagent-${id}`, ...extra })
const task = (id: string, summary: string, stage: string, extra: Partial<SidebarTask> = {}): SidebarTask =>
  ({ id, summary, stage, ...extra })

async function render(mode: ConversationSidebarMode, overrides: Partial<ConversationRightSidebarProps> = {}) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <ConversationRightSidebar mode={mode} {...overrides} />
    </PanelProvider>)
  })
  await settle()
  return {
    host,
    panel: () => host.querySelector<HTMLElement>('[role="tabpanel"]')!,
    tabs: () => [...host.querySelectorAll<HTMLElement>('[role="tab"]')],
    dispose: () => { act(() => root.unmount()); host.remove() },
  }
}

async function switchTab(host: HTMLElement, label: string) {
  const target = [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(item => item.textContent?.trim() === label)
  if (!target) throw new Error(`No tab named ${label}`)
  await act(async () => { target.click() })
  await settle()
}

const groupMode = (): ConversationSidebarMode => ({
  kind: 'group', teamId: 'team1', teamName: '文案团队', ownerId: 'lead', ownerName: 'Lead', paused: true,
  members: [member('lead', 'Lead'), member('writer', 'Writer')],
  tasks: [task('t1', '修复回归登录', 'working', { executor: 'a2a', targetId: 'agent-b', jobId: 'job 42', status: '执行中',
    workbenchUrl: 'https://gw.example/workbench?job=job%2042' })],
  outcomes: [task('t0', '旧工单已完成', 'ended')],
})

it('shows exactly three accessible tabs and switches every group panel', async () => {
  const view = await render(groupMode())
  try {
    expect(view.tabs().map(item => item.textContent?.trim())).toEqual([
      zh['sidebarTab.tasks'], zh['sidebarTab.status'], zh['sidebarTab.memory'],
    ])
    expect(view.tabs().every(item => item.getAttribute('aria-selected') !== null)).toBe(true)
    expect(view.panel().textContent).toContain('修复回归登录')
    expect(view.panel().textContent).toContain(zh.a2aDelegationLabel)
    expect(view.panel().textContent).toContain('agent-b')
    expect(view.panel().textContent).toContain('job 42')
    expect(view.panel().querySelector<HTMLAnchorElement>('a[href="https://gw.example/workbench?job=job%2042"]')).not.toBeNull()

    await switchTab(view.host, zh['sidebarTab.status'])
    const statusText = view.panel().textContent ?? ''
    expect(statusText).toContain(zh.sidebarGroupOwner)
    expect(statusText).toContain('Lead')
    expect(statusText).toContain('Writer')
    expect(statusText).not.toContain(zh['chatStatus.working'])
    expect(statusText).not.toContain(zh.chatQueued.replace('{count}', '2'))
    expect(statusText).toContain(zh.sidebarGroupControls)
    expect(statusText).toContain(zh.sidebarOpenManage)
    expect(statusText).toContain(zh.groupOpenChat)
    expect(statusText).toContain(zh.chatPaused)

    await switchTab(view.host, zh['sidebarTab.memory'])
    expect(view.panel().textContent).toContain(handbook.content)
    expect(view.panel().textContent).toContain('旧工单已完成')
    expect(view.panel().textContent).toContain(zh.sidebarMemoryDigest)
  } finally { view.dispose() }
})

it('shows the specialist profile and read-only handbook in the other conversation surface', async () => {
  const specialist = member('writer', 'Writer', { directory: '/srv/agent', capabilities: ['写作', '审阅'], acpRoleId: 'term' })
  profiles.writer = { id: 'writer', name: 'Writer', directory: '/srv/agent', agentsMd: handbook, skills: [] }
  const opened: string[] = []
  const view = await render({ kind: 'specialist', member: specialist, presence: 'working' as Presence,
    outcomes: [task('t0', '已完成的结果', 'ended')] }, { onOpenTicket: id => opened.push(id) })
  try {
    expect(view.tabs()).toHaveLength(3)
    await switchTab(view.host, zh['sidebarTab.status'])
    const statusText = view.panel().textContent ?? ''
    expect(statusText).toContain('/srv/agent')
    expect(statusText).toContain(zh.sidebarDirectory)
    expect(statusText).toContain('写作')
    expect(statusText).toContain('审阅')
    expect(statusText).toContain('term')
    expect(statusText).toContain(zh.sidebarAcpRole)
    expect(statusText).toContain(zh.sidebarActive)
    expect(statusText).toContain(zh['rosterStatus.working'])
    // The active/disabled row uses the status label (`状态`), never duplicating `启用中 启用中`.
    const kvRows = [...view.panel().querySelectorAll('.dt-rsb-kv')].map(row => [
      row.querySelector('.dt-rsb-kv-label')?.textContent?.trim(),
      row.querySelector('.dt-rsb-kv-value')?.textContent?.trim(),
    ])
    expect(kvRows).toContainEqual([zh.statusTitle, zh.sidebarActive])
    expect(kvRows).not.toContainEqual([zh.sidebarActive, zh.sidebarActive])

    await switchTab(view.host, zh['sidebarTab.memory'])
    expect(view.panel().textContent).toContain(handbook.content)
    expect(view.panel().textContent).toContain('已完成的结果')
    const openTicket = [...view.panel().querySelectorAll('button')].find(item => item.textContent?.trim() === zh.sidebarOpenTicket)!
    await act(async () => { openTicket.click() })
    expect(opened).toEqual(['t0'])
  } finally { view.dispose() }
})

it('renders clean empty states for no tasks, no handbook and no outcomes', async () => {
  profiles.empty = { id: 'empty', name: 'Empty', directory: '/srv/agent', agentsMd: null, skills: [] }
  const view = await render({ kind: 'specialist', member: member('empty', 'Empty'), tasks: [], outcomes: [] })
  try {
    expect(view.panel().textContent).toContain(zh.sidebarTasksEmpty)
    expect(view.panel().textContent).toContain(zh.sidebarTasksHint)
    await switchTab(view.host, zh['sidebarTab.memory'])
    const memoryText = view.panel().textContent ?? ''
    expect(memoryText).toContain(zh.sidebarHandbookEmpty)
    expect(memoryText).toContain(zh.sidebarMemoryEmpty)
    expect(memoryText).not.toContain(handbook.content)
    expect(memoryText).not.toContain(zh.loading)
  } finally { view.dispose() }
})

it('collapses to a rail that still exposes the sidebar toggle', async () => {
  const onToggle = vi.fn(), onClose = vi.fn(), onToggleGroup = vi.fn()
  const view = await render(groupMode(), { onToggle, onClose, onOpenGroupChat: onToggleGroup })
  try {
    const collapse = view.host.querySelector<HTMLButtonElement>(`[aria-label="${zh.sidebarHide}"]`)!
    await act(async () => { collapse.click() })
    expect(onToggle).toHaveBeenCalledWith(false)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(view.host.querySelector('.dt-rsb-rail')).not.toBeNull()
    expect(view.host.querySelector('[role="tablist"]')).toBeNull()
    expect(view.host.textContent).toContain(zh.sidebarToggle)
    const rail = view.host.querySelector<HTMLButtonElement>('.dt-rsb-rail-toggle')!
    await act(async () => { rail.click() })
    expect(onToggle).toHaveBeenLastCalledWith(true)
    expect(view.tabs()).toHaveLength(3)
    await switchTab(view.host, zh['sidebarTab.status'])
    const groupChat = [...view.panel().querySelectorAll('button')].find(item => item.textContent?.trim() === zh.groupOpenChat)!
    await act(async () => { groupChat.click() })
    expect(onToggleGroup).toHaveBeenCalledWith('team1')
  } finally { view.dispose() }
})

it('builds A2A workbench links only from a gateway and a job id', () => {
  expect(a2aWorkbenchUrl(undefined, 'job-1')).toBeUndefined()
  expect(a2aWorkbenchUrl('', 'job-1')).toBeUndefined()
  expect(a2aWorkbenchUrl('   ', 'job-1')).toBeUndefined()
  expect(a2aWorkbenchUrl('https://gw.example', undefined)).toBeUndefined()
  expect(a2aWorkbenchUrl('https://gw.example', '  ')).toBeUndefined()
  expect(a2aWorkbenchUrl('https://gw.example///', 'job 1')).toBe('https://gw.example/workbench/ui/#acp/tasks/job%201')
  expect(a2aWorkbenchUrl('http://127.0.0.1:36814/?token=1#old', 'a/b')).toBe('http://127.0.0.1:36814/workbench/ui/#acp/tasks/a%2Fb')
  expect(a2aWorkbenchUrl('https://gw.example///', 'job 1')).not.toContain('/workbench?job=')
})

it('accepts only an http(s) gateway and never invents a loopback gateway', () => {
  // Protocol whitelist, mirroring the server's a2aWorkbenchLink.
  expect(a2aWorkbenchUrl('ftp://gw.example', 'job-1')).toBeUndefined()
  expect(a2aWorkbenchUrl('javascript:alert(1)', 'job-1')).toBeUndefined()
  expect(a2aWorkbenchUrl('file:///tmp/gw', 'job-1')).toBeUndefined()
  expect(a2aWorkbenchUrl('http://gw.example', 'job-1')).toBe('http://gw.example/workbench/ui/#acp/tasks/job-1')
  // A delegation with no own URL and no configured gateway has no link (no hardcoded 127.0.0.1:36814 fallback).
  expect(ticketWorkbenchUrl({ jobId: 'job-1' })).toBeUndefined()
  expect(ticketWorkbenchUrl({ jobId: 'job-1', workbenchUrl: 'https://gw.example/workbench?job=job-1' }))
    .toBe('https://gw.example/workbench?job=job-1')
  expect(ticketWorkbenchUrl({ jobId: 'job-1' }, 'https://gw.example')).toBe('https://gw.example/workbench/ui/#acp/tasks/job-1')
})

it('shows the A2A link-unavailable hint without a gateway and a deep link with one', async () => {
  const remote = task('t1', '远程修复', 'working', { executor: 'a2a', jobId: 'job-9' })
  const unavailable = await render({ kind: 'specialist', member: member('writer', 'Writer'), tasks: [remote] })
  try {
    expect(unavailable.panel().textContent).toContain(zh.a2aTaskLinkUnavailable)
    expect(unavailable.host.querySelector('a[href*="36814"]')).toBeNull()
    expect(unavailable.host.querySelector('a[href*="#acp/tasks/job-9"]')).toBeNull()
  } finally { unavailable.dispose() }
  const linked = await render({ kind: 'specialist', member: member('writer', 'Writer'), tasks: [remote] },
    { gatewayUrl: 'https://gw.example/' })
  try {
    expect(linked.host.querySelector<HTMLAnchorElement>('a[href="https://gw.example/workbench/ui/#acp/tasks/job-9"]')).not.toBeNull()
    expect(linked.panel().textContent).not.toContain(zh.a2aTaskLinkUnavailable)
  } finally { linked.dispose() }
})

it('keeps a "view all tickets" action in the specialist empty state', async () => {
  const navigate = vi.fn()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)} navigate={navigate}>
        <ConversationRightSidebar mode={{ kind: 'specialist', member: member('writer', 'Writer'), tasks: [] }} />
      </PanelProvider>)
    })
    await settle()
    expect(host.textContent).toContain(zh.sidebarTasksEmpty)
    const all = [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === zh.sidebarOpenAllTickets)!
    expect(all).toBeTruthy()
    await act(async () => { all.click() })
    expect(navigate).toHaveBeenCalledWith({ page: 'execution', query: { superagent: 'writer' } })
  } finally { act(() => root.unmount()); host.remove() }
})

it('counts a failed task as a pending item in the filter', async () => {
  const view = await render({ kind: 'specialist', member: member('writer', 'Writer'),
    tasks: [task('t1', '失败的工单', 'failed'), task('t2', '正在执行的事项', 'working')] })
  try {
    const pending = [...view.host.querySelectorAll('button')].find(item => item.textContent?.trim() === zh['sidebarFilter.pending'])!
    await act(async () => { pending.click() })
    await settle()
    expect(view.panel().textContent).toContain('失败的工单')
    expect(view.panel().textContent).not.toContain('正在执行的事项')
  } finally { view.dispose() }
})

const liveWorker: RosterWorkerRow = { ticketId: 't-live', title: 'Rewrite the gateway', summary: 'Gateway rewrite',
  stage: 'working', executor: 'a2a', targetId: 'legacy:dsh', jobId: 'job-9', archived: false,
  updatedAt: '2026-12-01T00:00:00Z' }
const liveMember = member('writer', 'Writer', { directory: '/srv/writer', workers: [liveWorker] })
const liveTeam = { id: 'g1', name: 'Copy group', kind: 'group' as const, leadId: 'writer', roomId: 'room-g1',
  members: [member('me', 'You', { role: 'human' }), liveMember],
  counts: { proposed: 0, waiting: 0, working: 0, done: 0, failed: 0 } }

/** A backend that advertises the A2A gateway in `state`, with no Workbench URL on the worker row itself. */
function stubLiveBackend() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/orchestrator/api/', '')
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200,
      headers: { 'content-type': 'application/json' } })
    if (path === 'state') return json({ load: { running: 0, queued: 0, maxWorkers: 2 },
      a2aWorkbenchUrl: 'https://state-gw.example', superagents: [liveMember] })
    if (path === 'superagents') return json({ superagents: [liveMember] })
    if (path === 'teams') return json({ teams: [liveTeam] })
    if (path === 'teams/g1') return json({ team: liveTeam, tasks: [{ id: 'local-only', assigneeId: 'writer',
      assigneeName: 'Writer', text: 'Local team task must not enter the room sidebar', state: 'working', after: [], outputs: [],
      createdAt: '2026-12-01T00:00:00Z' }], messages: [], statuses: [] })
    if (path === 'rooms') return json({ rooms: [
      { roomId: 'room-g1', title: 'Copy group', teamId: 'g1', teamName: 'Copy group', source: 'local' },
    ] })
    if (path === 'rooms/room-g1') return json({ roomId: 'room-g1', title: 'Copy group', createdAt: '', createdBySessionId: 'superagent-writer',
      maxAutoHops: 3, autoHops: 0, memberCount: 2, viewer: { kind: 'person', name: 'You' },
      members: [{ kind: 'person', name: 'You' }, { kind: 'session', sessionId: 'superagent-writer', superagentId: 'writer', name: 'Writer' }],
      messages: [], processRequests: [] })
    if (path === 'a2a/tasks') return json({ tasks: [], total: 0 })
    if (path === 'a2a/approvals') return json({ items: [], total: 0 })
    if (path === 'superagents/writer/profile') return json({ id: 'writer', name: 'Writer', directory: '/srv/writer',
      agentsMd: handbook, skills: [] })
    return json({})
  }))
}

it('wires the specialist inspector to live workers and the state-supplied A2A gateway', async () => {
  stubLiveBackend()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => { root.render(<SuperagentSessionInspector t={translator(zh)} sessionId="superagent-writer" />) })
    await settle()
    const panel = () => host.querySelector<HTMLElement>('[role="tabpanel"]')!
    expect(host.querySelector('.dt-rsb-root')).not.toBeNull()
    expect(panel().textContent).toContain('Gateway rewrite')
    expect(panel().textContent).toContain('legacy:dsh')
    expect(panel().textContent).toContain('job-9')
    expect(host.querySelector<HTMLAnchorElement>('a[href="https://state-gw.example/workbench/ui/#acp/tasks/job-9"]')).not.toBeNull()
  } finally { act(() => root.unmount()); host.remove() }
})

it('wires group member workers and the state-supplied A2A gateway into group chat', async () => {
  stubLiveBackend()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => { root.render(<PanelProvider t={translator(zh)}><GroupChatPage teamId="g1" /></PanelProvider>) })
    await settle()
    const sidebar = host.querySelector<HTMLElement>('.dt-rsb-root')
    expect(sidebar).not.toBeNull()
    const panel = sidebar!.querySelector<HTMLElement>('[role="tabpanel"]')!
    expect(panel.textContent).toContain('Gateway rewrite')
    expect(panel.textContent).toContain('legacy:dsh')
    expect(panel.textContent).toContain('job-9')
    expect(panel.textContent).not.toContain('Local team task must not enter the room sidebar')
    expect(sidebar!.querySelector<HTMLAnchorElement>('a[href="https://state-gw.example/workbench/ui/#acp/tasks/job-9"]')).not.toBeNull()
    await switchTab(host, zh['sidebarTab.status'])
    const statusPanel = host.querySelector<HTMLElement>('[role="tabpanel"]')!
    expect(statusPanel.textContent).toContain('Writer')
    expect(statusPanel.textContent).not.toContain(zh['chatStatus.working'])
  } finally { act(() => root.unmount()); host.remove() }
})

it('shows the handbook load error in the memory tab instead of the empty state', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://localhost')
    if (url.pathname.endsWith('/orchestrator/api/state')) return new Response(JSON.stringify({ load: {} }),
      { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response(JSON.stringify({ error: 'host unreachable' }), { status: 503,
      headers: { 'content-type': 'application/json' } })
  }))
  const view = await render({ kind: 'specialist', member: member('writer', 'Writer'), tasks: [], outcomes: [] })
  try {
    await switchTab(view.host, zh['sidebarTab.memory'])
    const panel = view.panel()
    expect(panel.querySelector('[role="alert"]')?.textContent).toContain(zh.sidebarHandbookError)
    expect(panel.textContent).not.toContain(zh.sidebarHandbookEmpty)
  } finally { view.dispose() }
})

it('never offers a Ticket detail for a team chore, but still offers it for a delegated Ticket', async () => {
  const view = await render({ kind: 'specialist', member: member('writer', 'Writer'),
    tasks: [task('task1', '改文案', 'working', { kind: 'team_task' })] }, { onOpenTicket: () => {} })
  try {
    expect(view.panel().textContent).toContain('改文案')
    expect([...view.panel().querySelectorAll('button')].some(item => item.textContent?.trim() === zh.sidebarOpenTicket)).toBe(false)
  } finally { view.dispose() }
  const other = await render({ kind: 'specialist', member: member('writer', 'Writer'),
    tasks: [task('t1', '修复回归', 'working')] }, { onOpenTicket: () => {} })
  try {
    expect([...other.panel().querySelectorAll('button')].some(item => item.textContent?.trim() === zh.sidebarOpenTicket)).toBe(true)
  } finally { other.dispose() }
})

it('shows a pending-approval badge, a review verdict and a compact working directory', async () => {
  const view = await render({ kind: 'specialist', member: member('writer', 'Writer'),
    tasks: [task('t1', '远程修复', 'working', { pendingApprovalId: 'appr-7', reviewVerdict: 'changes_requested',
      cwd: '/srv/projects/copy' })] })
  try {
    const content = view.panel().textContent ?? ''
    expect(content).toContain(zh.sidebarPendingApproval)
    expect(content).toContain(zh['reviewVerdict.changes_requested'])
    expect(content).toContain('copy')
    expect(content).not.toContain('/srv/projects/copy')
  } finally { view.dispose() }
})

it('filters tasks by status and jumps to the filtered Execution page for a specialist', async () => {
  const navigate = vi.fn()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)} navigate={navigate}>
        <ConversationRightSidebar mode={{ kind: 'specialist', member: member('writer', 'Writer'),
          tasks: [task('t1', '等待处理的事项', 'answer'), task('t2', '正在执行的事项', 'working')] }} />
      </PanelProvider>)
    })
    await settle()
    const panel = () => host.querySelector<HTMLElement>('[role="tabpanel"]')!
    expect(panel().textContent).toContain('等待处理的事项')
    const pending = [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === zh['sidebarFilter.pending'])!
    await act(async () => { pending.click() })
    await settle()
    expect(panel().textContent).toContain('等待处理的事项')
    expect(panel().textContent).not.toContain('正在执行的事项')
    const all = [...host.querySelectorAll('button')].find(item => item.textContent?.trim() === zh.sidebarOpenAllTickets)!
    await act(async () => { all.click() })
    expect(navigate).toHaveBeenCalledWith({ page: 'execution', query: { superagent: 'writer' } })
  } finally { act(() => root.unmount()); host.remove() }
})

it('computes the specialist Session presence from the live host instead of a hardcoded idle', async () => {
  stubLiveBackend()
  const status = { getSnapshot: () => new Map([['superagent-writer', { pendingInteraction: { kind: 'approval' } }]]),
    subscribe: () => () => {} }
  const sessions = { list: { getSnapshot: () => ({ phase: 'ready', byId: { 'superagent-writer': { running: true } } }),
    subscribe: () => () => {} } }
  const ctx = { sessions, uiWorkspace: { openSession: vi.fn() },
    get: (name: string) => name === 'uiSession' ? { sessionStatus: status } : undefined }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => { root.render(<SuperagentSessionInspector t={translator(zh)} sessionId="superagent-writer" ctx={ctx as never} />) })
    await settle()
    await switchTab(host, zh['sidebarTab.status'])
    expect(host.querySelector<HTMLElement>('[role="tabpanel"]')?.textContent).toContain(zh['rosterStatus.request'])
  } finally { act(() => root.unmount()); host.remove() }
})

it('partitions local and A2A tasks into 3 priority buckets while preserving order', () => {
  const local = partitionSidebarTasks([
    task('done-1', 'Done 1', 'ended'),
    task('work-1', 'Working 1', 'working'),
    task('fail-1', 'Failed 1', 'failed'),
    task('q-1', 'Question 1', 'working', { hasPendingQuestion: true }),
    task('appr-1', 'Approval 1', 'queued', { pendingApprovalId: 'appr-1' }),
    task('req-1', 'Request 1', 'working', { pendingRequestCount: 2 }),
    task('rev-1', 'Review 1', 'review'),
    task('ans-1', 'Answer 1', 'answer'),
    task('blk-1', 'Blocked 1', 'blocked'),
    task('done-2', 'Done 2', 'completed'),
    task('queue-1', 'Queued 1', 'queued'),
  ])
  expect(local.attention.map(item => item.id)).toEqual(['fail-1', 'q-1', 'appr-1', 'req-1', 'rev-1', 'ans-1', 'blk-1'])
  expect(local.active.map(item => item.id)).toEqual(['work-1', 'queue-1'])
  expect(local.completed.map(item => item.id)).toEqual(['done-1', 'done-2'])

  const a2a = partitionA2ATasks([
    { jobId: 'j-done-1', title: 'Done A', executionStatus: 'completed' },
    { jobId: 'j-fail', title: 'Failed A', executionStatus: 'failed' },
    { jobId: 'j-work', title: 'Working A', executionStatus: 'working' },
    { jobId: 'j-appr', title: 'Approval A', executionStatus: 'completed', pendingApprovalId: 'a-1' },
    { jobId: 'j-done-2', title: 'Done B', executionStatus: 'ended' },
  ])
  expect(a2a.attention.map(item => item.jobId)).toEqual(['j-fail', 'j-appr'])
  expect(a2a.active.map(item => item.jobId)).toEqual(['j-work'])
  expect(a2a.completed.map(item => item.jobId)).toEqual(['j-done-1', 'j-done-2'])
})

it('renders attention and active buckets expanded and completed bucket collapsed by default for both local and A2A tasks', async () => {
  const view = await render(
    {
      kind: 'specialist',
      member: member('writer', 'Writer'),
      tasks: [
        task('t-done-1', '已完成的本地任务 1', 'ended'),
        task('t-work', '进行中的本地任务', 'working'),
        task('t-fail', '失败的本地任务', 'failed'),
        task('t-ask', '待回答的本地任务', 'answer'),
        task('t-done-2', '已完成的本地任务 2', 'completed'),
      ],
    },
    {
      a2aTasks: [
        { jobId: 'a2a-done-1', title: 'Completed A2A 1', executionStatus: 'completed' },
        { jobId: 'a2a-fail', title: 'Failed A2A', executionStatus: 'failed' },
        { jobId: 'a2a-work', title: 'Running A2A', executionStatus: 'working' },
        { jobId: 'a2a-done-2', title: 'Completed A2A 2', executionStatus: 'completed' },
      ],
    },
  )
  try {
    const panel = view.panel()
    // Attention and active buckets are expanded by default; completed cards are hidden behind collapsed toggles.
    expect(panel.textContent).toContain('失败的本地任务')
    expect(panel.textContent).toContain('待回答的本地任务')
    expect(panel.textContent).toContain('进行中的本地任务')
    expect(panel.textContent).not.toContain('已完成的本地任务 1')
    expect(panel.textContent).not.toContain('已完成的本地任务 2')

    expect(panel.textContent).toContain('Failed A2A')
    expect(panel.textContent).toContain('Running A2A')
    expect(panel.textContent).not.toContain('Completed A2A 1')
    expect(panel.textContent).not.toContain('Completed A2A 2')

    // Subtle attention accents mark danger vs warning cards.
    expect(panel.querySelector('.dt-rsb-task[data-stage="failed"]')?.getAttribute('data-attention')).toBe('danger')
    expect(panel.querySelector('.dt-rsb-task[data-stage="answer"]')?.getAttribute('data-attention')).toBe('warning')
    expect(panel.querySelector('.dt-rsb-a2a-row[data-status="failed"]')?.getAttribute('data-attention')).toBe('danger')

    // Both A2A and local completed toggles start collapsed (`aria-expanded="false"`) and expand on click.
    const toggles = [...panel.querySelectorAll<HTMLButtonElement>('.dt-rsb-bucket-toggle')]
    expect(toggles).toHaveLength(2)
    expect(toggles.every(btn => btn.getAttribute('aria-expanded') === 'false')).toBe(true)
    expect(toggles[0]!.textContent).toContain(zh.sidebarBucketCompleted.replace('{count}', '2'))
    expect(toggles[1]!.textContent).toContain(zh.sidebarBucketCompleted.replace('{count}', '2'))

    await act(async () => { toggles[0]!.click() })
    expect(toggles[0]!.getAttribute('aria-expanded')).toBe('true')
    expect(panel.textContent).toContain('Completed A2A 1')
    expect(panel.textContent).toContain('Completed A2A 2')

    await act(async () => { toggles[1]!.click() })
    expect(toggles[1]!.getAttribute('aria-expanded')).toBe('true')
    expect(panel.textContent).toContain('已完成的本地任务 1')
    expect(panel.textContent).toContain('已完成的本地任务 2')
  } finally { view.dispose() }
})

it('opens subtask session on A2A title click (direct and lazy fallback) and supports retry with prompt and cancel/dismiss', async () => {
  const calls: { url: string; method: string; body?: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url: url.pathname, method, ...body !== undefined ? { body } : {} })
    const json = (value: unknown) => new Response(JSON.stringify(value), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    if (url.pathname.endsWith('/orchestrator/api/state')) {
      return json({ load: { running: 0, queued: 0, maxWorkers: 2 } })
    }
    if (url.pathname.endsWith('/orchestrator/api/a2a/tasks/job-direct')) {
      return json({
        jobId: 'job-direct',
        title: 'Failed A2A task',
        executionStatus: 'failed',
        backendSessionId: 'session-sub-direct',
        updatedAt: '2026-12-23T10:00:00Z',
        resultSummary: 'Command timed out',
      })
    }
    if (url.pathname.endsWith('/orchestrator/api/a2a/tasks/job-lazy')) {
      return json({
        jobId: 'job-lazy',
        title: 'Lazy session A2A task',
        executionStatus: 'working',
        backendSessionId: 'session-sub-lazy',
      })
    }
    if (url.pathname.endsWith('/orchestrator/api/a2a/tasks/job-direct/continue') && method === 'POST') {
      return json({
        jobId: 'job-direct',
        title: 'Failed A2A task',
        executionStatus: 'working',
        backendSessionId: 'session-sub-direct',
        resultSummary: 'Retrying',
      })
    }
    if (url.pathname.endsWith('/orchestrator/api/a2a/tasks/job-direct/cancel') && method === 'POST') {
      return json({ ok: true, jobId: 'job-direct', dismissed: true })
    }
    return json({})
  }))

  const openSession = vi.fn(async () => {})
  const onA2AReload = vi.fn()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)} openSession={openSession}>
        <ConversationRightSidebar
          mode={{ kind: 'specialist', member: member('writer', 'Writer'), tasks: [] }}
          onA2AReload={onA2AReload}
          a2aTasks={[
            { jobId: 'job-direct', title: 'Failed A2A task', executionStatus: 'failed', backendSessionId: 'session-sub-direct', updatedAt: '2026-12-23T10:00:00Z' },
            { jobId: 'job-lazy', title: 'Lazy session A2A task', executionStatus: 'working' },
          ]}
        />
      </PanelProvider>)
    })
    await settle()

    // 1. Clicking title with backendSessionId opens subtask session directly.
    const titleButtons = [...host.querySelectorAll<HTMLButtonElement>('.dt-rsb-a2a-title-btn')]
    expect(titleButtons).toHaveLength(2)
    await act(async () => { titleButtons[0]!.click() })
    await settle()
    expect(openSession).toHaveBeenCalledWith('session-sub-direct')

    // 2. Clicking title without summary backendSessionId lazily fetches detail and opens session.
    await act(async () => { titleButtons[1]!.click() })
    await settle()
    expect(openSession).toHaveBeenCalledWith('session-sub-lazy')

    // 3. Open inline detail via detail toggle, retry with prompt -> POST a2a/tasks/:jobId/continue.
    const detailToggles = [...host.querySelectorAll<HTMLButtonElement>('.dt-rsb-a2a-open')]
    await act(async () => { detailToggles[0]!.click() })
    await settle()
    const detail = host.querySelector<HTMLElement>('.dt-rsb-a2a-detail')!
    expect(detail).not.toBeNull()

    const retryBtn = detail.querySelector<HTMLButtonElement>('[data-a2a-action="retry"]')!
    await act(async () => { retryBtn.click() })
    await settle()

    const textarea = detail.querySelector<HTMLTextAreaElement>('.dt-rsb-a2a-retry-input')!
    expect(textarea).not.toBeNull()
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, 'Please rerun with verbose logs')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await settle()

    const submitBtn = detail.querySelector<HTMLButtonElement>('[data-a2a-action="retry-submit"]')!
    await act(async () => { submitBtn.click() })
    await settle()

    expect(calls).toContainEqual({
      url: '/orchestrator/api/a2a/tasks/job-direct/continue',
      method: 'POST',
      body: { prompt: 'Please rerun with verbose logs' },
    })
    expect(onA2AReload).toHaveBeenCalledTimes(1)

    // 4. Click cancel/dismiss -> POST a2a/tasks/:jobId/cancel, triggers reload, and closes detail card.
    const cancelBtn = host.querySelector<HTMLButtonElement>('[data-a2a-action="cancel"]')!
    expect(cancelBtn).not.toBeNull()
    await act(async () => { cancelBtn.click() })
    await settle()

    expect(calls).toContainEqual({
      url: '/orchestrator/api/a2a/tasks/job-direct/cancel',
      method: 'POST',
      body: { updatedAt: '2026-12-23T10:00:00Z' },
    })
    expect(onA2AReload).toHaveBeenCalledTimes(2)
    expect(host.querySelector('.dt-rsb-a2a-detail')).toBeNull()
  } finally { act(() => root.unmount()); host.remove() }
})

it('moves dismissed failed or blocked A2A tasks out of attention into completed', () => {
  const buckets = partitionA2ATasks([
    { jobId: 'j-fail-active', title: 'Active Failure', executionStatus: 'failed' },
    { jobId: 'j-fail-dismissed', title: 'Dismissed Failure', executionStatus: 'failed', dismissed: true },
    { jobId: 'j-block-dismissed', title: 'Dismissed Blocked', executionStatus: 'blocked', dismissed: true },
    { jobId: 'j-canceled', title: 'Canceled Task', executionStatus: 'canceled', dismissed: true, pendingProcessRequestCount: 0 },
  ])
  expect(buckets.attention.map(item => item.jobId)).toEqual(['j-fail-active'])
  expect(buckets.active).toEqual([])
  expect(buckets.completed.map(item => item.jobId)).toEqual(['j-fail-dismissed', 'j-block-dismissed', 'j-canceled'])
})

it('shows cancel button for input_required tasks and reloads sibling useA2ALive hooks via notifyA2ALiveChanged', async () => {
  let taskStatus = 'input_required'
  let listCalls = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost')
    const method = init?.method ?? 'GET'
    const json = (value: unknown) => new Response(JSON.stringify(value), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    if (url.pathname.endsWith('/orchestrator/api/state')) {
      return json({ load: { running: 0, queued: 0, maxWorkers: 2 } })
    }
    if (url.pathname.endsWith('/orchestrator/api/a2a/tasks')) {
      listCalls += 1
      return json({
        tasks: [{
          jobId: 'job-input',
          originSessionId: 'superagent-writer',
          title: 'Needs input task',
          executionStatus: taskStatus,
          ...(taskStatus === 'canceled' ? { dismissed: true, pendingProcessRequestCount: 0 } : { pendingProcessRequestCount: 1 }),
          updatedAt: '2026-12-23T11:00:00Z',
        }],
        total: 1,
      })
    }
    if (url.pathname.endsWith('/orchestrator/api/a2a/approvals')) {
      return json({ items: [], total: 0 })
    }
    if (url.pathname.endsWith('/orchestrator/api/a2a/tasks/job-input')) {
      return json({
        jobId: 'job-input',
        title: 'Needs input task',
        executionStatus: taskStatus,
        updatedAt: '2026-12-23T11:00:00Z',
      })
    }
    if (url.pathname.endsWith('/orchestrator/api/a2a/tasks/job-input/cancel') && method === 'POST') {
      taskStatus = 'canceled'
      return json({ ok: true, jobId: 'job-input', dismissed: true })
    }
    return json({})
  }))

  function SiblingObserver() {
    const live = useA2ALive({ originSessionIds: ['superagent-writer'] })
    return <div data-testid="sibling-status">{live.tasks[0]?.executionStatus ?? 'empty'}</div>
  }

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <SiblingObserver />
        <ConversationRightSidebar
          mode={{ kind: 'specialist', member: member('writer', 'Writer'), tasks: [] }}
          a2aTasks={[{
            jobId: 'job-input',
            title: 'Needs input task',
            executionStatus: 'input_required',
            pendingProcessRequestCount: 1,
            updatedAt: '2026-12-23T11:00:00Z',
          }]}
        />
      </PanelProvider>)
    })
    await settle()

    expect(host.querySelector('[data-testid="sibling-status"]')?.textContent).toBe('input_required')
    const initialCalls = listCalls

    // Open detail for input_required task -> cancel button is available.
    const detailToggle = host.querySelector<HTMLButtonElement>('.dt-rsb-a2a-open')!
    await act(async () => { detailToggle.click() })
    await settle()
    const cancelBtn = host.querySelector<HTMLButtonElement>('[data-a2a-action="cancel"]')!
    expect(cancelBtn).not.toBeNull()

    // Clicking Cancel notifies sibling useA2ALive hooks to reload immediately without SSE.
    await act(async () => { cancelBtn.click() })
    await settle()

    expect(listCalls).toBeGreaterThan(initialCalls)
    expect(host.querySelector('[data-testid="sibling-status"]')?.textContent).toBe('canceled')

    // Direct notifyA2ALiveChanged() also triggers immediate reload.
    const beforeDirect = listCalls
    await act(async () => { notifyA2ALiveChanged() })
    await settle()
    expect(listCalls).toBeGreaterThan(beforeDirect)
  } finally { act(() => root.unmount()); host.remove() }
})
