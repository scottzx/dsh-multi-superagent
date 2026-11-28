// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { Roster } from '../src/client/roster.tsx'
import { settle, translator, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

function pm() {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human' },
    { id: 'pm', name: 'Mina', role: 'specialist', companionRoleId: 'norms', companionSessionId: 'superagent-companion-pm',
      workers: [
        { ticketId: 't-live', title: 'Fix the sidebar', sessionId: 'worker-t-live', stage: 'working', executor: 'dsh', archived: false, updatedAt: '2026-09-23T00:00:00.000Z' },
        { ticketId: 't-old', title: 'Old draft', sessionId: 'worker-t-old', stage: 'ended', executor: 'a2a', archived: true, updatedAt: '2026-09-22T00:00:00.000Z' },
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

it('keeps the narrow rail to marks and does not show the worker tree', async () => {
  pm()
  const view = await render(false, [])
  expect(view.host.querySelector('.dt-roster-rail')).not.toBeNull()
  expect(view.host.textContent ?? '').not.toContain(zh.rosterCompanion)
  expect(view.host.querySelector('.dt-roster-archive')).toBeNull()
  expect(view.host.querySelector('.dt-roster-mark')).not.toBeNull()
  view.dispose()
})
