// @vitest-environment jsdom
// The compact conversation inspector: three tab panels, both conversation modes, read-only memory, and the collapsed rail.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { beforeEach, expect, it, vi } from 'vitest'
import type { MemberStatusRow, SuperagentRow } from '../src/app/views/teams.ts'
import { zh } from '../src/client/locales.ts'
import type { Presence } from '../src/client/presence.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { a2aWorkbenchUrl, ConversationRightSidebar, type ConversationRightSidebarProps,
  type ConversationSidebarMode, type SidebarTask } from '../src/client/right-sidebar.tsx'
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
    const match = /\/orchestrator\/api\/superagents\/([^/]+)\/profile$/.exec(url.pathname)
    if (!match) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    const id = decodeURIComponent(match[1]!)
    const value = profiles[id] ?? { id, name: id, directory: '/srv/agent', agentsMd: handbook, skills: [] }
    return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
  }))
})

const member = (id: string, name: string, extra: Partial<SuperagentRow> = {}): SuperagentRow => ({ id, name, role: 'specialist', ...extra })
const status = (id: string, state: MemberStatusRow['state'], queued = 0): MemberStatusRow => ({ id, state, queued })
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
  statuses: [status('lead', 'idle'), status('writer', 'working', 2)],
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
    expect(statusText).toContain(zh['chatStatus.working'])
    expect(statusText).toContain(zh.chatQueued.replace('{count}', '2'))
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
  expect(a2aWorkbenchUrl('https://gw.example///', 'job 1')).toBe('https://gw.example/workbench?job=job%201')
})
