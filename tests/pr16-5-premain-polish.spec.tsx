// @vitest-environment jsdom
// PR 16.5 pre-main polish: overflow, guide-chain session takeover, drawer dismissal, contrast, error copy and search ARIA.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { SearchBox } from '../src/client/app.tsx'
import { Modal } from '../src/client/controls.tsx'
import { GuideInspector, INSPECTOR_TAB_ID, registerSessionSidebar, type GuideInspectorProps } from '../src/client/index.tsx'
import { en, zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { GroupChatPage } from '../src/client/group-chat.tsx'
import { isLocalizedRawError, reasonDetail, type T } from '../src/client/text.ts'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { found, server } from './fixtures/panel-server.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
usePanel()
const nativeInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth')
afterEach(() => {
  vi.unstubAllGlobals()
  if (nativeInnerWidth) Object.defineProperty(window, 'innerWidth', nativeInnerWidth)
  else delete (window as { innerWidth?: number }).innerWidth
})

const read = (name: string) => readFileSync(join(process.cwd(), 'src/client', name), 'utf8')
const rule = (source: string, selector: string) => source.split('\n').map(line => line.trim())
  .find(line => line.startsWith(`${selector} {`) || line.startsWith(`${selector}{`)) ?? ''
const lineStarting = (source: string, prefix: string) => source.split('\n').find(line => line.trimStart().startsWith(prefix)) ?? ''
const t = translator(zh) as T

async function render(node: ReactNode) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(<PanelProvider t={translator(zh)}>{node}</PanelProvider>) })
  await settle()
  return { host, dispose: () => { act(() => root.unmount()); host.remove() } }
}

it('keeps the inspector label fixed and the value shrinkable so a 300px sidebar cannot collide', () => {
  const css = read('right-sidebar.css')
  const label = rule(css, '.dt-rsb-meta-label')
  const value = rule(css, '.dt-rsb-meta-value')
  expect(label).toContain('flex: none')
  expect(label).toContain('white-space: nowrap')
  expect(rule(css, '.dt-rsb-meta-item')).toContain('max-width: 100%')
  expect(value).toContain('min-width: 0')
  expect(value).toContain('overflow: hidden')
  expect(value).toContain('text-overflow: ellipsis')
  expect(rule(css, '.dt-rsb-ellipsis')).toBe('')
  const source = read('right-sidebar.tsx')
  expect(source).toContain('<span className="dt-rsb-meta-value" title={task.targetId}>{task.targetId}</span>')
  expect(source).toContain('<span className="dt-rsb-meta-value" title={task.jobId}>{task.jobId}</span>')
})

it('wraps long team-card paths inside the card at both widths', () => {
  const css = read('client.css')
  const row = rule(css, '.dt-lv')
  const value = rule(css, '.dt-lv-value')
  expect(row).toContain('white-space: normal')
  expect(row).not.toContain('white-space: nowrap')
  expect(row).toContain('flex-wrap: wrap')
  expect(row).toContain('align-items: baseline')
  // Flex formatting drops whitespace-only text nodes between label and value; an explicit gap keeps them apart.
  expect(row).toMatch(/gap:\s*[1-9]\d*(px|rem|em)/)
  expect(rule(css, '.dt-lv-label')).toContain('flex: none')
  expect(rule(css, '.dt-lv-label')).toContain('white-space: nowrap')
  expect(value).toContain('min-width: 0')
  expect(value).toContain('flex: 1 1 auto')
  expect(value).toContain('overflow-wrap: anywhere')
  expect(value).toContain('word-break: break-word')
  expect(value).toContain('font-variant-numeric: tabular-nums')
  // The actual directory/repository path is now a .dt-lv-value, not an unshrinkable bare mono span.
  const team = read('team.tsx')
  expect(team).toContain('dt-lv-value dt-mono">{member.directory}')
  expect(team).toContain('dt-lv-value dt-mono">{member.repository}')
})

it('pins the AA-safe light and dark palette, including glossary headers and success dots', () => {
  const css = read('client.css')
  const light = lineStarting(css, 'body:not([data-ds-dark-theme]) {')
  const dark = lineStarting(css, 'body[data-ds-dark-theme] {')
  expect(light).toContain('--dt-success: #15803d')
  expect(lineStarting(css, ':root {')).toContain('--dt-success: #15803d')
  expect(dark).toContain('--dt-ink-muted: #9ca3af')
  expect(dark).toContain('--dt-success: #4ade80')
  expect(rule(css, '.dt-glossary th')).toContain('var(--dt-ink-secondary')
  const roster = read('roster.css')
  expect(roster).toContain('#15803d')
  expect(roster).not.toContain('#1f8a4c')
})

it('registers the session fallback plus the inspector tab body/title, direct-mode header toggle, and composer chain slot, never the guide chain, and disposes them together', () => {
  const disposers = { rightbar: vi.fn(), body: vi.fn(), title: vi.fn(), headerToggle: vi.fn(), composer: vi.fn() }
  const inject = vi.fn((name: string, callback: () => void) => {
    callback()
    return name === 'rightbar.session' ? disposers.rightbar
      : name === 'sidebar.right.pane.tab' ? disposers.body
      : name === 'sidebar.right.pane.tab.title' ? disposers.title
      : name === 'conversation.composer' ? disposers.composer
      : disposers.headerToggle
  })
  const registered: { options: Record<string, unknown>; component: (props: Record<string, unknown>) => ReactNode }[] = []
  const register = vi.fn((options: Record<string, unknown>, component: (props: Record<string, unknown>) => ReactNode) => {
    registered.push({ options, component })
    return () => {}
  })
  const dispose = registerSessionSidebar({ slots: { inject, register } } as never, t)
  expect(inject.mock.calls.map(call => call[0])).toEqual(['rightbar.session', 'sidebar.right.pane.tab', 'sidebar.right.pane.tab.title', 'conversation.session.header.actions', 'conversation.composer'])
  expect(inject.mock.calls.some(call => call[0] === 'sidebar.right.tab.guide')).toBe(false)
  const fallback = registered.find(entry => entry.options.name === 'rightbar.session')!
  expect(fallback.options).toMatchObject({ name: 'rightbar.session', priority: 1_000_000, locale: 'dshSuperagent' })
  const body = registered.find(entry => entry.options.name === 'sidebar.right.pane.tab')!
  expect(body.options).toMatchObject({ name: 'sidebar.right.pane.tab', key: INSPECTOR_TAB_ID, locale: 'dshSuperagent' })
  expect(body.options.select).toBeUndefined()
  const title = registered.find(entry => entry.options.name === 'sidebar.right.pane.tab.title')!
  expect(title.options).toMatchObject({ name: 'sidebar.right.pane.tab.title', key: INSPECTOR_TAB_ID, locale: 'dshSuperagent' })
  const headerToggle = registered.find(entry => entry.options.name === 'conversation.session.header.actions')!
  expect(headerToggle.options).toMatchObject({ name: 'conversation.session.header.actions', id: 'dsh-superagent-direct-toggle', locale: 'dshSuperagent' })
  const composer = registered.find(entry => entry.options.name === 'conversation.composer')!
  expect(composer.options).toMatchObject({ name: 'conversation.composer', id: 'dsh-superagent-direct-composer', priority: 10, locale: 'dshSuperagent' })
  dispose()
  expect(disposers.rightbar).toHaveBeenCalledTimes(1)
  expect(disposers.body).toHaveBeenCalledTimes(1)
  expect(disposers.title).toHaveBeenCalledTimes(1)
  expect(disposers.headerToggle).toHaveBeenCalledTimes(1)
  expect(disposers.composer).toHaveBeenCalledTimes(1)
  expect(() => registerSessionSidebar({ slots: {} } as never, t)).not.toThrow()
})

it('guides superagent sessions into the three-tab inspector with native quick actions in the footer', async () => {
  server.superagents = { superagents: [{ id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', directory: '/srv/alice',
    workers: [{ ticketId: 't1', title: 'Draft', summary: 'Draft', stage: 'working', executor: 'dsh', archived: false,
      updatedAt: '2026-12-01T00:00:00Z' }] }] }
  const openTab = vi.fn()
  const view = await render(<GuideInspector t={t} sessionId="superagent-alice"
    tabInfo={{ tab: { actions: { openTab } } }} />)
  try {
    const sidebar = view.host.querySelector<HTMLElement>('.dt-rsb-root')!
    expect(sidebar).not.toBeNull()
    expect([...sidebar.querySelectorAll('[role="tab"]')].map(tab => tab.textContent)).toEqual([
      zh['sidebarTab.tasks'], zh['sidebarTab.status'], zh['sidebarTab.memory'],
    ])
    const quick = [...view.host.querySelectorAll<HTMLButtonElement>('.dt-si-quickbar .dt-rsb-action')]
    expect(quick.map(button => button.textContent)).toEqual([zh.sidebarQuickFiles, zh.sidebarQuickTerminal])
    await act(async () => { quick[0]!.click() })
    await act(async () => { quick[1]!.click() })
    expect(openTab).toHaveBeenNthCalledWith(1, 'files')
    expect(openTab).toHaveBeenNthCalledWith(2, 'terminal')
  } finally { view.dispose() }
})

it('calls the injected tab hook unconditionally and gives ordinary sessions a quick-launch panel', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  const openTab = vi.fn()
  const info = { tab: { actions: { openTab } } }
  const view = await render(<GuideInspector t={t} sessionId="ordinary-session" useTabInfo={() => info} />)
  try {
    expect(view.host.querySelector('.dt-rsb-root')).toBeNull()
    expect(view.host.querySelector('.dt-si-launch')).not.toBeNull()
    expect(view.host.textContent).toContain(zh.sidebarQuickHint)
    const buttons = [...view.host.querySelectorAll<HTMLButtonElement>('.dt-si-launch-action')]
    expect(buttons.map(button => button.textContent)).toEqual([zh.sidebarQuickFiles, zh.sidebarQuickTerminal])
    await act(async () => { buttons[0]!.click() })
    await act(async () => { buttons[1]!.click() })
    expect(openTab).toHaveBeenNthCalledWith(1, 'files')
    expect(openTab).toHaveBeenNthCalledWith(2, 'terminal')
    expect(errors.mock.calls.some(call => String(call[0]).includes('Rendered more hooks'))).toBe(false)
  } finally { view.dispose(); errors.mockRestore() }
})

it('renders a harmless, non-blank fallback when no tab info is injected', async () => {
  const view = await render(<GuideInspector t={t} sessionId="ordinary-session" />)
  try {
    expect(view.host.textContent).toContain(zh.sidebarQuickUnavailable)
    expect([...view.host.querySelectorAll<HTMLButtonElement>('.dt-si-launch-action')].every(button => button.disabled)).toBe(true)
  } finally { view.dispose() }
})

it('lists every registered native guide card, including browser, and falls back to files/terminal', async () => {
  const openTab = vi.fn()
  const registered = [
    { kind: 'files', id: 'workspace', title: () => 'Workspace Files' },
    { kind: 'terminal', id: 'new', title: () => 'New Terminal' },
    { kind: 'browser', id: 'new', title: () => 'Browser' },
  ]
  const view = await render(<GuideInspector t={t} sessionId="ordinary-session"
    tabInfo={{ tab: { actions: { openTab } } }} getGuideEntries={() => registered} />)
  try {
    const buttons = [...view.host.querySelectorAll<HTMLButtonElement>('.dt-si-launch-action')]
    expect(buttons.map(button => button.textContent)).toEqual(['Workspace Files', 'New Terminal', 'Browser'])
    for (const [index, kind] of ['files', 'terminal', 'browser'].entries()) {
      await act(async () => { buttons[index]!.click() })
      expect(openTab).toHaveBeenNthCalledWith(index + 1, kind)
    }
  } finally { view.dispose() }
  for (const absent of [() => undefined, () => []]) {
    const fallback = await render(<GuideInspector t={t} sessionId="ordinary-session"
      tabInfo={{ tab: { actions: { openTab } } }} getGuideEntries={absent} />)
    try {
      expect([...fallback.host.querySelectorAll<HTMLButtonElement>('.dt-si-launch-action')].map(button => button.textContent))
        .toEqual([zh.sidebarQuickFiles, zh.sidebarQuickTerminal])
    } finally { fallback.dispose() }
  }
})

it('keeps the narrow drawer open when Escape dismisses an open modal', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
  const onClose = vi.fn()
  // Modal is a sibling rendered after GroupChatPage: its document handler registers last, so a modal DOM guard is needed too.
  const view = await render(<>
    <GroupChatPage teamId="team1" />
    <Modal open onClose={onClose} title="Profile" closeLabel="Close" />
  </>)
  try {
    const toggle = () => view.host.querySelector<HTMLButtonElement>('.dt-gc-inspector-toggle')!
    await act(async () => { toggle().click() })
    expect(view.host.querySelector('.dt-gc-sidebar-backdrop')).not.toBeNull()
    let event!: KeyboardEvent
    await act(async () => {
      event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      document.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(view.host.querySelector('.dt-gc-sidebar-backdrop')).not.toBeNull()
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
  } finally { view.dispose() }
})

it('adds a click-to-close backdrop and Escape dismissal to the narrow group-chat drawer', async () => {
  const css = read('group-chat.css')
  expect(rule(css, '.dt-gc-sidebar-backdrop')).toContain('display: none')
  expect(css).toMatch(/@media \(max-width: 1200px\)[\s\S]*?\.dt-gc-sidebar-backdrop \{ display: block/)
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
  const view = await render(<GroupChatPage teamId="team1" />)
  try {
    const toggle = () => view.host.querySelector<HTMLButtonElement>('.dt-gc-inspector-toggle')!
    await act(async () => { toggle().click() })
    expect(view.host.querySelector('.dt-gc-sidebar-backdrop')).not.toBeNull()
    await act(async () => { view.host.querySelector<HTMLElement>('.dt-gc-sidebar-backdrop')!.click() })
    expect(view.host.querySelector('.dt-gc-sidebar-backdrop')).toBeNull()
    expect(view.host.querySelector('.dt-rsb-root')).toBeNull()

    await act(async () => { toggle().click() })
    expect(view.host.querySelector('.dt-gc-sidebar-backdrop')).not.toBeNull()
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(view.host.querySelector('.dt-gc-sidebar-backdrop')).toBeNull()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
  } finally { view.dispose() }
})

it('localizes the read-only probe failure distinctly from a general unavailable target', () => {
  const raw = 'Execution target unavailable: read_only_probe_failed'
  const general = 'Execution target unavailable: connection_refused'
  expect(isLocalizedRawError(raw)).toBe(true)
  expect(isLocalizedRawError(general)).toBe(true)
  for (const dict of [zh, en]) {
    const translatorFor = ((key: string) => dict[key as keyof typeof dict] ?? key) as T
    const detail = reasonDetail(translatorFor, raw)
    expect(detail.label).toBe(dict['errorLocal.executionTargetProbeFailed'])
    expect(detail.hint).toBe(dict['errorLocalHint.executionTargetProbeFailed'])
    expect(detail.raw).toBe(raw)
    expect(detail.code).toBe('executionTargetProbeFailed')
    expect(detail.label.length).toBeLessThanOrEqual(60)
    expect(detail.label).not.toContain('read_only_probe_failed')
    expect(dict['errorLocalHint.executionTargetProbeFailed'].length).toBeGreaterThan(10)
    const generalDetail = reasonDetail(translatorFor, general)
    expect(generalDetail.code).toBe('executionTargetUnavailable')
    expect(generalDetail.label).toBe(dict['errorLocal.executionTargetUnavailable'])
    expect(generalDetail.hint).toBe(dict['errorLocalHint.executionTargetUnavailable'])
    expect(generalDetail.label).not.toBe(detail.label)
    expect(generalDetail.hint).not.toBe(detail.hint)
    expect(generalDetail.label).not.toContain('read-only probe')
    expect(generalDetail.label).not.toContain('只读探活')
  }
  expect(zh['errorLocal.executionTargetProbeFailed']).toContain('只读探活失败')
  expect(zh['errorLocal.executionTargetUnavailable']).not.toContain('只读探活失败')
  expect(en['errorLocalHint.executionTargetUnavailable']).toContain('A2A gateway is online')
})

it('does not point aria-controls at an unmounted listbox for a zero-result search', async () => {
  server.search.items = []
  server.search.threads = []
  const view = await render(<SearchBox />)
  try {
    const input = view.host.querySelector<HTMLInputElement>('input[role="combobox"]')!
    await type(input, 'no-such-ticket')
    await act(async () => { view.host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await settle()
    expect(input.getAttribute('aria-expanded')).toBe('true')
    expect(view.host.querySelector('.dt-search-results')).not.toBeNull()
    expect(view.host.querySelector('[role="listbox"]')).toBeNull()
    expect(input.getAttribute('aria-controls')).toBeNull()
    expect(input.getAttribute('aria-activedescendant')).toBeNull()
  } finally { view.dispose() }
})

it('keeps aria-controls on a visible listbox that only has filtered triggers (count === 0)', async () => {
  server.search.items = [found('filtered-only', '2026-12-01T00:00:00Z', { filtered: '' })]
  server.search.threads = []
  const view = await render(<SearchBox />)
  try {
    const input = view.host.querySelector<HTMLInputElement>('input[role="combobox"]')!
    await type(input, 'filtered-only')
    await act(async () => { view.host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    await settle()
    const listbox = view.host.querySelector<HTMLElement>('[role="listbox"]')!
    expect(listbox).not.toBeNull()
    expect(listbox.querySelectorAll('[role="option"]')).toHaveLength(1)
    expect(listbox.querySelector('[role="option"]')!.id).toBe('')
    expect(input.getAttribute('aria-controls')).toBe(listbox.id)
    expect(input.getAttribute('aria-activedescendant')).toBeNull()
  } finally { view.dispose() }
})
