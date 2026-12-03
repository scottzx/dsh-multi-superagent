// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { Roster } from '../src/client/roster.tsx'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

function pm() {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm', companionRoleId: 'norms', companionSessionId: 'superagent-companion-pm',
      workers: [
        { ticketId: 't-live', title: 'Fix the sidebar', summary: 'Fix the sidebar', sessionId: 'worker-t-live', stage: 'working', executor: 'dsh', archived: false, updatedAt: '2026-09-23T00:00:00.000Z' },
        { ticketId: 't-old', title: 'Old draft', summary: 'Old draft', sessionId: 'worker-t-old', stage: 'ended', executor: 'a2a', archived: true, updatedAt: '2026-09-22T00:00:00.000Z' },
      ] },
  ] }
}

async function render(wide: boolean, opened: string[]) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)} openSession={async id => { opened.push(id) }}>
      <Roster wide={wide} sessions={{ list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }} />
    </PanelProvider>)
  })
  await settle()
  return { host, dispose: () => { act(() => { root.unmount() }); host.remove() } }
}

it('expands the companion and the live worker, and opens each session', async () => {
  pm()
  const opened: string[] = []
  const view = await render(true, opened)
  expect(view.host.textContent).toContain(zh.rosterCompanion)
  expect(view.host.textContent).toContain('Fix the sidebar')
  expect(view.host.textContent).toContain(zh['stage.working'])
  expect(view.host.textContent).not.toContain('working · dsh')
  expect(view.host.textContent).not.toContain('Old draft')
  expect(view.host.textContent).toContain('已归档 1 条')
  const companion = [...view.host.querySelectorAll('button')].find(button => button.textContent?.includes(zh.rosterCompanion))!
  const worker = [...view.host.querySelectorAll('button')].find(button => button.textContent?.includes('Fix the sidebar'))!
  await act(async () => { companion.click() })
  await act(async () => { worker.click() })
  expect(opened).toEqual(['superagent-companion-pm', 'worker-t-live'])
  const twist = view.host.querySelector<HTMLButtonElement>('.dt-roster-twist')!
  expect(twist.getAttribute('aria-expanded')).toBe('true')
  await act(async () => { twist.click() })
  expect(view.host.textContent).not.toContain(zh.rosterCompanion)
  view.dispose()
})

it('archives a worker and restores it from the archived list', async () => {
  pm()
  const view = await render(true, [])
  const archive = [...view.host.querySelectorAll('button')].find(button => button.textContent === zh.rosterArchive)!
  await act(async () => { archive.click() })
  await settle()
  expect(view.host.textContent).not.toContain('Fix the sidebar')
  expect(view.host.textContent).toContain('已归档 2 条')
  const reveal = [...view.host.querySelectorAll('button')].find(button => button.textContent?.includes('已归档 2 条'))!
  await act(async () => { reveal.click() })
  expect(view.host.textContent).toContain('Fix the sidebar')
  expect(view.host.textContent).toContain('Old draft')
  const restore = [...view.host.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === zh.rosterUnarchive && button.closest('li')?.textContent?.includes('Fix the sidebar'))!
  await act(async () => { restore.click() })
  await settle()
  expect(server.requests.filter(request => request.method === 'POST' && request.path.startsWith('tickets/'))
    .map(request => [request.path, request.body])).toEqual([
    ['tickets/t-live/archive', { archived: true }],
    ['tickets/t-live/archive', { archived: false }],
  ])
  expect(view.host.textContent).toContain('Fix the sidebar')
  view.dispose()
})

it('sends ACP and companion roles when creating a specialist, and omits them when blank', async () => {
  pm()
  const view = await render(true, [])
  const openCreate = () => [...view.host.querySelectorAll('button')].find(button => button.textContent === zh.superagentCreate)!
  await act(async () => { openCreate().click() })
  const dialog = () => document.querySelector('[role="dialog"]')!
  expect(dialog().textContent).toContain(zh.superagentAcpRole)
  expect(dialog().textContent).toContain(zh.superagentCompanionRole)
  const field = (label: string) => {
    const labelled = [...dialog().querySelectorAll('label')].find(item => item.textContent === label)
    const input = labelled?.querySelector('input')
    if (!input) throw new Error(`No input ${label}`)
    return input
  }
  await type(field(zh.superagentId), 'nova')
  await type(field(zh.superagentName), 'Nova')
  await type(field(zh.superagentAcpRole), '  builder  ')
  await type(field(zh.superagentCompanionRole), 'norms')
  const save = [...dialog().querySelectorAll('button')].find(button => button.textContent === zh.superagentSave)!
  await act(async () => { save.click() })
  await settle()
  const posted = server.requests.filter(request => request.method === 'POST' && request.path === 'superagents')
  expect(posted.at(-1)?.body).toEqual({ id: 'nova', name: 'Nova', acpRoleId: 'builder', companionRoleId: 'norms' })
  await act(async () => { openCreate().click() })
  await type(field(zh.superagentId), 'plain')
  await type(field(zh.superagentName), 'Plain')
  await type(field(zh.superagentAcpRole), '   ')
  const saveBlank = [...dialog().querySelectorAll('button')].find(button => button.textContent === zh.superagentSave)!
  await act(async () => { saveBlank.click() })
  await settle()
  const blank = server.requests.filter(request => request.method === 'POST' && request.path === 'superagents').at(-1)
  expect(blank?.body).toEqual({ id: 'plain', name: 'Plain' })
  expect(blank?.body).not.toHaveProperty('acpRoleId')
  expect(blank?.body).not.toHaveProperty('companionRoleId')
  view.dispose()
})

it('keeps the narrow rail to marks and does not show the worker tree', async () => {
  pm()
  const view = await render(false, [])
  expect(view.host.querySelector('.dt-roster-rail')).not.toBeNull()
  expect(view.host.textContent ?? '').not.toContain(zh.rosterCompanion)
  expect(view.host.querySelector('.dt-roster-archive')).toBeNull()
  expect(view.host.querySelector('.dt-roster-mark')).not.toBeNull()
  view.dispose()
})

it('shows every specialist in the narrow rail even when a stale wide-mode filter is set', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' },
    { id: 'nova', name: 'Nova', role: 'specialist', sessionId: 'superagent-nova' },
  ] }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const panel = (wide: boolean) => <PanelProvider t={translator(zh)} openSession={async () => {}}>
    <Roster wide={wide} sessions={{ list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }} />
  </PanelProvider>
  try {
    await act(async () => { root.render(panel(true)) })
    await settle()
    const input = host.querySelector<HTMLInputElement>('.dt-roster-filter input')!
    await type(input, 'Mina')
    expect(host.textContent).toContain('Mina')
    expect(host.textContent).not.toContain('Nova')
    // Collapse the same mounted Roster: filter state survives, but the rail must not inherit it.
    await act(async () => { root.render(panel(false)) })
    await settle()
    expect(host.querySelector('.dt-roster-rail')).not.toBeNull()
    const marks = [...host.querySelectorAll('.dt-roster-mark')]
    expect(marks.some(mark => mark.getAttribute('title') === 'Mina')).toBe(true)
    expect(marks.some(mark => mark.getAttribute('title') === 'Nova')).toBe(true)
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('clamps every worker title to two lines and keeps the full text on hover', async () => {
  pm()
  const view = await render(true, [])
  const worker = [...view.host.querySelectorAll('.dt-roster-worker')].find(item => item.textContent?.includes('Fix the sidebar'))!
  const title = worker.querySelector<HTMLElement>('.dt-roster-name')!
  expect(title.classList.contains('dt-roster-name-clamp')).toBe(true)
  expect(title.getAttribute('title')).toBe('Fix the sidebar')
  expect(worker.querySelector('.dt-roster-role')?.getAttribute('title'))
    .toBe(`${zh['stage.working']} · ${zh['rosterExecutor.dsh']}`)
  const member = [...view.host.querySelectorAll('.dt-roster-name')].find(item => item.textContent?.includes('Mina'))!
  expect(member.querySelector('span')?.getAttribute('title')).toBe('Mina')
  const group = [...view.host.querySelectorAll('.dt-roster-name')].find(item => item.textContent === '文案团队')!
  expect(group.getAttribute('title')).toBe('文案团队')
  view.dispose()
})

it('shows a loading skeleton until the roster reads settle, instead of zero counts and empty copy', async () => {
  pm()
  const original = globalThis.fetch.bind(globalThis)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    await gate
    return original(input, init)
  }))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => { root.render(<PanelProvider t={translator(zh)} openSession={async () => {}}>
      <Roster wide sessions={{ list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }} />
    </PanelProvider>) })
    expect(host.querySelector('.dt-roster-skeleton')).not.toBeNull()
    expect(host.textContent).toContain(zh.rosterLoading)
    expect(host.textContent).not.toContain(`业务主理0`)
    expect(host.textContent).not.toContain(zh.rosterEmpty)
    release()
    await settle()
    expect(host.querySelector('.dt-roster-skeleton')).toBeNull()
    expect(host.textContent).toContain('Fix the sidebar')
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})
