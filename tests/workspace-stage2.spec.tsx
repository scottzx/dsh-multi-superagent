// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { workspaceBasename, WorkspaceDecisions } from '../src/client/workspace-decisions.tsx'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { ROSTER_COLLAPSE_STORAGE_KEY, Roster } from '../src/client/roster.tsx'
import { useA2ALive } from '../src/client/a2a-live.ts'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
afterEach(() => { window.localStorage.removeItem(ROSTER_COLLAPSE_STORAGE_KEY) })

const sessions = { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }

function node(fields: Record<string, unknown>) {
  return { level: 1, status: 'active', summary: '', currentFocus: '', updatedAt: '2026-09-23T00:00:00.000Z', parentId: null,
    compressed: false, depth: 1, ...fields }
}

async function renderRoster(opened: string[]) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)} openSession={async id => { opened.push(id) }}>
      <Roster wide sessions={sessions} />
    </PanelProvider>)
  })
  await settle()
  return { host, dispose: () => { act(() => { root.unmount() }); host.remove() } }
}

it('renders Alice plus active nodes, and pulls a compressed node up on a -1 line', async () => {
  server.workspaceRoster = {
    tree: { nodes: [
      node({ id: 'alice', name: 'Alice', level: 0, depth: 0 }),
      node({ id: 'app', name: 'App', cwd: '/work/app', summary: 'App summary', currentFocus: 'ship app', sessionId: 'session-app', superagentId: 'pm' }),
      node({ id: 'web', name: 'Web', cwd: '/work/app/web', level: 2, status: 'focused', summary: 'Web summary', currentFocus: 'fix tree',
        parentId: 'app', compressed: true, sessionId: 'session-web' }),
      node({ id: 'detail', name: 'Detail', cwd: '/work/app/web/detail', level: 3, parentId: 'web', depth: 2, summary: 'nested', currentFocus: 'leaf' }),
    ] },
    active: [node({ id: 'app', name: 'App', cwd: '/work/app' }), node({ id: 'web', name: 'Web', cwd: '/work/app/web', status: 'focused' })],
    archived: [node({ id: 'old', name: 'Old workspace', cwd: '/work/old', status: 'archived', summary: 'asleep' })],
  }
  server.superagents = { superagents: [
    { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'session-app',
      workers: [{ ticketId: 't-live', title: 'Fix the sidebar', summary: 'Fix the sidebar', sessionId: 'worker-t-live', stage: 'working', executor: 'dsh', archived: false, updatedAt: '2026-09-23T00:00:00.000Z' }] },
  ] }
  const opened: string[] = []
  const view = await renderRoster(opened)
  try {
    const direct = [...view.host.querySelectorAll<HTMLElement>('.dt-ws-root > ul > li')].map(item => item.dataset.nodeId)
    expect(direct).toContain('app')
    expect(direct).toContain('web')
    expect(direct).not.toContain('detail')
    expect(direct).not.toContain('old')
    const web = view.host.querySelector<HTMLElement>('[data-node-id="web"]')!
    const webButton = [...web.querySelectorAll('button')].find(button => button.classList.contains('dt-ws-node-row'))!
    expect(web.dataset.compressed).toBe('true')
    expect(web.classList.contains('dt-ws-direct')).toBe(true)
    expect(web.textContent).toContain('-1')
    expect(webButton.title).toContain('Web summary')
    expect(webButton.title).toContain('fix tree')
    expect(webButton.title).toContain('focused')
    expect(view.host.querySelector('[data-node-id="app"] [data-node-id="web"]')).toBeNull()
    expect(view.host.querySelector('[data-node-id="web"] [data-node-id="detail"]')).not.toBeNull()
    // Expandable `web` keeps one status kitten on the row; the twist carries the folder state.
    expect(view.host.querySelectorAll('[data-node-id="web"] > .dt-roster-line [data-kitten-avatar]')).toHaveLength(1)
    expect(view.host.querySelector('[data-node-id="web"] > .dt-roster-line .dt-roster-twist')?.getAttribute('data-folder-state')).toBe('open')
    expect(view.host.querySelector('[data-node-id="web"] > .dt-roster-line [data-kitten-avatar]')?.getAttribute('data-folder-state')).toBeNull()
    expect(view.host.querySelectorAll('[data-node-id="app"] > .dt-roster-line [data-kitten-avatar]')).toHaveLength(1)
    expect(view.host.querySelector('[data-node-id="app"] > .dt-roster-line [data-kitten-avatar]')?.getAttribute('data-folder-state')).toBeNull()
    expect(view.host.querySelector('.dt-ws-active')?.textContent).not.toContain('/work/old')
    const rootBtn = view.host.querySelector<HTMLButtonElement>('.dt-ws-root-row')!
    expect(rootBtn.textContent).toContain(zh.workspaceAlice)
    expect(rootBtn.title).toContain(zh.workspaceAliceRole)
    expect(view.host.querySelector('[data-node-id="alice"]')).toBeNull()
    // Temporary worker leaves stay out of the left sidebar; only resident nodes appear in the tree.
    expect(view.host.querySelector('[data-node-id="app"] .dt-ws-leaf-count')).toBeNull()
    expect(view.host.querySelector('.dt-roster-worker')).toBeNull()
    expect(view.host.textContent).not.toContain('Fix the sidebar')
    await act(async () => { rootBtn.click() })
    expect(opened).toEqual(['superagent-alice'])
    await act(async () => { view.host.querySelector<HTMLButtonElement>('.dt-roster-bob')!.click() })
    expect(opened).toEqual(['superagent-alice', 'master'])
    await act(async () => { webButton.click() })
    expect(opened).toContain('session-web')
  } finally {
    view.dispose()
  }
})

it('keeps an archived workspace out of the active roster and revives it via the manage workspaces modal', async () => {
  server.workspaceRoster = {
    tree: { nodes: [node({ id: 'app', name: 'App', cwd: '/work/app', sessionId: 'session-app' })] },
    active: [node({ id: 'app', name: 'App', cwd: '/work/app' })],
    archived: [node({ id: 'old', name: 'Old workspace', cwd: '/work/old', status: 'archived' })],
  }
  const view = await renderRoster([])
  try {
    expect(view.host.querySelector('.dt-ws-active')?.textContent).not.toContain('/work/old')
    expect(view.host.querySelector('.dt-roster-mark[title="Old workspace"]')).toBeNull()
    // Sidebar main view stays clean: no inline /absolute/path input or archived list.
    expect(view.host.querySelector('.dt-ws-activate')).toBeNull()
    expect(view.host.querySelector('[aria-label="用绝对路径激活工作区"]')).toBeNull()
    expect(view.host.querySelector('.dt-ws-archived')).toBeNull()
    const manage = view.host.querySelector<HTMLButtonElement>('.dt-roster-manage-ws')!
    expect(manage.textContent).toContain('管理工作区 · 1')
    await act(async () => { manage.click() })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.querySelector('.dt-ws-archived')?.textContent).toContain('/work/old')
    const input = dialog.querySelector<HTMLInputElement>('[aria-label="用绝对路径激活工作区"]')!
    await type(input, 'work/old')
    const activate = [...dialog.querySelectorAll('button')].find(button => button.textContent === zh.workspaceActivate)!
    await act(async () => { activate.click() })
    expect(dialog.textContent).toContain(zh.workspaceActivateNeedAbsolute)
    expect(server.requests.some(request => request.path === 'workspace-roster/activate')).toBe(false)
    await type(input, '/work/old')
    await act(async () => { activate.click() })
    await settle()
    expect(server.requests.filter(request => request.method === 'POST' && request.path === 'workspace-roster/activate')
      .map(request => request.body)).toEqual([{ path: '/work/old' }])
    const revived = view.host.querySelector<HTMLElement>('.dt-ws-active [data-node-id="old"]')!
    expect(revived).not.toBeNull()
    expect(revived.textContent).toContain('Old workspace')
    expect(revived.querySelector('.dt-ws-node-row')?.getAttribute('title')).toContain('/work/old')
  } finally {
    view.dispose()
  }
})

it('never renders Alice inside the archived workspace list even when archived payload contains dirty alice data', async () => {
  server.workspaceRoster = {
    tree: { nodes: [node({ id: 'app', name: 'App', cwd: '/work/app', sessionId: 'session-app' })] },
    active: [node({ id: 'app', name: 'App', cwd: '/work/app' })],
    archived: [
      node({ id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'archived' }),
      node({ id: 'old', name: 'Old workspace', cwd: '/work/old', status: 'archived' }),
    ],
  }
  const view = await renderRoster([])
  try {
    const manage = view.host.querySelector<HTMLButtonElement>('.dt-roster-manage-ws')!
    expect(manage.textContent).toContain('管理工作区 · 1')
    await act(async () => { manage.click() })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog.querySelector('.dt-ws-archived [data-workspace-id="alice"]')).toBeNull()
    expect(dialog.querySelector('.dt-ws-archived [data-workspace-id="old"]')).not.toBeNull()
  } finally {
    view.dispose()
  }
})

function decision(id: string, cwd: string, jobs: string[]) {
  return { id, cwd, triggerJobIds: jobs, status: 'pending' }
}

async function renderDecisions() {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(<PanelProvider t={translator(zh)}><WorkspaceDecisions /></PanelProvider>) })
  await settle()
  return { host, dispose: () => { act(() => { root.unmount() }); host.remove() } }
}

it('submits promote and stage1-template directly, and refuses ignore without silenceMs', async () => {
  server.workspaceDecisions = { decisions: [
    decision('d-promote', '/srv/promote', ['job-a', 'job-b']),
    decision('d-template', '/srv/template', ['job-c']),
    decision('d-ignore', '/srv/ignore', ['job-d']),
  ] }
  const view = await renderDecisions()
  try {
    const card = (id: string) => view.host.querySelector<HTMLElement>(`[data-decision-id="${id}"]`)!
    expect(card('d-promote').querySelector('.dt-ws-decision-name')?.textContent).toBe('promote')
    expect(card('d-promote').querySelector('.dt-ws-decision-name')?.getAttribute('title')).toBe('/srv/promote')
    expect(card('d-promote').textContent).toContain('/srv/promote')
    expect(card('d-promote').textContent).toContain('job-a, job-b')
    const choice = (id: string, name: string) => card(id).querySelector<HTMLButtonElement>(`[data-choice="${name}"]`)!
    await act(async () => { choice('d-promote', 'promote').click() })
    await settle()
    expect(server.requests.filter(request => request.method === 'POST' && request.path.startsWith('workspace-decisions/'))
      .map(request => [request.path, request.body])).toEqual([['workspace-decisions/d-promote', { choice: 'promote' }]])
    expect(view.host.querySelector('[data-decision-id="d-promote"]')).toBeNull()
    await act(async () => { choice('d-template', 'stage1-template').click() })
    await settle()
    expect(server.requests.filter(request => request.method === 'POST').at(-1)).toMatchObject({
      path: 'workspace-decisions/d-template', body: { choice: 'stage1-template' },
    })
    const before = server.requests.filter(request => request.method === 'POST').length
    await act(async () => { choice('d-ignore', 'ignore').click() })
    await settle()
    expect(server.requests.filter(request => request.method === 'POST')).toHaveLength(before)
    expect(card('d-ignore').querySelector('[role="alert"]')?.textContent).toContain(zh.workspaceSilenceRequired)
    const customBtn = card('d-ignore').querySelector<HTMLButtonElement>('[data-silence-custom="true"]')!
    await act(async () => { customBtn.click() })
    const silence = card('d-ignore').querySelector<HTMLInputElement>('[aria-label="静默毫秒"]')!
    await type(silence, '0')
    await act(async () => { choice('d-ignore', 'ignore').click() })
    await settle()
    expect(server.requests.filter(request => request.method === 'POST')).toHaveLength(before)
    await type(silence, '60000')
    await act(async () => { choice('d-ignore', 'ignore').click() })
    await settle()
    expect(server.requests.filter(request => request.method === 'POST').at(-1)).toMatchObject({
      path: 'workspace-decisions/d-ignore', body: { choice: 'ignore', silenceMs: 60000 },
    })
    expect(view.host.querySelector('[data-decision-id="d-ignore"]')).toBeNull()
  } finally {
    view.dispose()
  }
})

it('shows directory basename, collapses technical details with copy, supports collapsing section, and submits natural-language silence presets', async () => {
  expect(workspaceBasename('/Users/scott/Documents/07-项目/健康城数字化项目/')).toBe('健康城数字化项目')
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  server.workspaceDecisions = { decisions: [
    { ...decision('d-1m', '/Users/scott/Documents/07-项目/健康城数字化项目', ['uuid-1111', 'uuid-2222']), summary: '连续两次触发' },
    decision('d-10m', '/srv/project-b', ['uuid-3333']),
    decision('d-1h', '/srv/project-c', ['uuid-4444']),
    decision('d-24h', '/srv/project-d', ['uuid-5555']),
  ] }
  const view = await renderDecisions()
  try {
    const first = view.host.querySelector<HTMLElement>('[data-decision-id="d-1m"]')!
    expect(first.querySelector('.dt-ws-decision-name')?.textContent).toBe('健康城数字化项目')
    expect(first.querySelector('.dt-ws-decision-name')?.getAttribute('title')).toBe('/Users/scott/Documents/07-项目/健康城数字化项目')
    expect(first.querySelector('.dt-ws-decision-pill')?.textContent).toContain('2')
    expect(first.querySelector('.dt-ws-decision-summary')?.textContent).toBe('连续两次触发')
    const details = first.querySelector<HTMLDetailsElement>('details.dt-ws-decision-tech')!
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toContain('2')
    const copyBtn = [...details.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes(zh.workspaceCopyPath))!
    await act(async () => { copyBtn.click() })
    expect(writeText).toHaveBeenCalledWith('/Users/scott/Documents/07-项目/健康城数字化项目')

    // Collapsible section header hides and restores the decision list.
    const sectionToggle = view.host.querySelector<HTMLButtonElement>('.dt-ws-decisions-toggle')!
    expect(sectionToggle.getAttribute('aria-expanded')).toBe('true')
    await act(async () => { sectionToggle.click() })
    expect(sectionToggle.getAttribute('aria-expanded')).toBe('false')
    expect(view.host.querySelector('.dt-ws-decision-list')).toBeNull()
    await act(async () => { sectionToggle.click() })
    expect(view.host.querySelector('.dt-ws-decision-list')).not.toBeNull()

    // Each natural-language silence preset submits the exact millisecond value without typing raw numbers.
    const cases: readonly [string, number][] = [
      ['d-1m', 60_000],
      ['d-10m', 600_000],
      ['d-1h', 3_600_000],
      ['d-24h', 86_400_000],
    ]
    for (const [id, ms] of cases) {
      const card = view.host.querySelector<HTMLElement>(`[data-decision-id="${id}"]`)!
      const preset = card.querySelector<HTMLButtonElement>(`[data-silence-ms="${ms}"]`)!
      await act(async () => { preset.click() })
      expect(preset.getAttribute('aria-pressed')).toBe('true')
      await act(async () => { card.querySelector<HTMLButtonElement>('[data-choice="ignore"]')!.click() })
      await settle()
      expect(server.requests.filter(request => request.method === 'POST').at(-1)).toMatchObject({
        path: `workspace-decisions/${id}`, body: { choice: 'ignore', silenceMs: ms },
      })
    }
  } finally {
    view.dispose()
  }
})

/** The smallest EventSource the workspace and A2A hooks use. */
class FakeSource {
  static all: FakeSource[] = []
  closed = false
  readonly url: string
  private readonly handlers = new Map<string, Set<EventListener>>()
  constructor(url: string) {
    this.url = url
    FakeSource.all.push(this)
  }
  addEventListener(name: string, handler: EventListener) {
    const named = this.handlers.get(name) ?? new Set<EventListener>()
    named.add(handler)
    this.handlers.set(name, named)
  }
  close() { this.closed = true }
  emit(name: string) {
    const event = new MessageEvent(name, { data: '{}' })
    for (const handler of [...(this.handlers.get(name) ?? [])]) handler(event)
  }
}

function LiveProbe() {
  useA2ALive({ originSessionIds: ['superagent-lead'] })
  return null
}

it('refreshes workspace views and A2A live state when workspace_decision arrives, without interval polling', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.stubGlobal('EventSource', FakeSource)
  FakeSource.all = []
  server.workspaceRoster = {
    tree: { nodes: [node({ id: 'app', name: 'App', cwd: '/work/app' })] },
    active: [node({ id: 'app', name: 'App', cwd: '/work/app' })],
    archived: [],
  }
  server.workspaceDecisions = { decisions: [decision('d-live', '/srv/live', ['job-live'])] }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide sessions={sessions} />
        <WorkspaceDecisions />
        <LiveProbe />
      </PanelProvider>)
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })
    await settle()
    const reads = (path: string) => server.requests.filter(request => request.path === path || request.path.startsWith(`${path}?`)).length
    expect(reads('workspace-roster')).toBe(1)
    expect(reads('workspace-decisions')).toBe(1)
    expect(reads('a2a/tasks')).toBe(2)
    const shared = FakeSource.all.find(source => source.url.includes('originSessionId=&'))!
    const live = FakeSource.all.find(source => /[?&]originSessionId=superagent-lead(?:&|$)/.test(source.url))!
    await act(async () => { shared.emit('workspace_decision') })
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })
    await settle()
    expect(reads('workspace-roster')).toBe(2)
    expect(reads('workspace-decisions')).toBe(2)
    expect(reads('a2a/tasks')).toBe(2)
    await act(async () => { live.emit('workspace_decision') })
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    await settle()
    expect(reads('a2a/tasks')).toBe(3)
    expect(reads('a2a/approvals')).toBe(3)
    const frozen = [reads('workspace-roster'), reads('workspace-decisions'), reads('a2a/tasks'), reads('a2a/approvals')]
    await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
    await settle()
    expect([reads('workspace-roster'), reads('workspace-decisions'), reads('a2a/tasks'), reads('a2a/approvals')]).toEqual(frozen)
    expect(host.textContent).toContain('/srv/live')
  } finally {
    act(() => { root.unmount() })
    host.remove()
    vi.useRealTimers()
  }
})
