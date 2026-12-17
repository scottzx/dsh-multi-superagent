// @vitest-environment jsdom
/**
 * PR 20, the panel half: the right column of an ordinary Session offers to fork it into a business superagent, and a
 * promoted `session-<uuid>` opens the full inspector (tasks, status, memory) instead of the quick-launch panel. The offer
 * waits for the roster, so a Session that is already a superagent's never flashes a fork entry it could be mis-clicked on.
 *
 * The host half — the `sessionId` domain rules, the promote route, and the delivery, runner, origin and roster lookups
 * that follow it — lives in `tests/promote-superagent.spec.ts`, which needs the node environment for SQLite.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GuideInspector } from '../src/client/index.tsx'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { settle, translator, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => { vi.unstubAllGlobals() })

const t = translator(zh)

/** Render a panel subtree against the fake management server, recording the Sessions it opened. */
async function renderPanel(node: ReactNode) {
  server.opened = []
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const openSession = async (id: string) => { server.opened.push(id) }
  await act(async () => { root.render(<PanelProvider t={t} openSession={openSession}>{node}</PanelProvider>) })
  await settle()
  return { host, dispose: () => { act(() => { root.unmount() }); host.remove() } }
}

usePanel()

const typeInput = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('the right column of an ordinary Session', () => {
  it('promotes an ordinary Session into a new clean resident Session via PUT sessions/:sessionId/resident with memory inheritance and opens it', async () => {
    server.superagents = { superagents: [
      { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
      { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' },
    ] }
    const view = await renderPanel(<GuideInspector t={t} sessionId="session-plain" tabInfo={{ tab: { actions: { openTab: vi.fn() } } }} />)
    try {
      expect(view.host.querySelector('.dt-rsb-root')).toBeNull()
      expect(view.host.querySelector('.dt-si-promote')).not.toBeNull()
      // Legacy bind/fork mode toggle is removed.
      expect(view.host.querySelector('[data-bind-mode]')).toBeNull()
      expect(view.host.textContent).toContain(zh.residentBindTitle)
      expect(view.host.textContent).toContain(zh.residentBindHint)
      expect(view.host.textContent).not.toContain(zh.promoteNewId)
      const nameInput = view.host.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentName}"]`)!
      await typeInput(nameInput, 'Writer')
      const submit = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.residentBindSubmit)!
      await act(async () => { submit.click() })
      await settle()
      const putReq = server.requests.find(request => request.method === 'PUT' && request.path === 'sessions/session-plain/resident')
      expect(putReq?.body).toMatchObject({ mode: 'inherit', name: 'Writer', layer: 'pm', roleKind: 'pm' })
      expect(document.body.textContent).toContain(zh.residentBindSucceeded.replace('{name}', 'Writer'))
      // Because the backend creates a clean new superagent Session and archives the source, the panel always opens the new Session.
      expect(server.opened).toHaveLength(1)
      expect(server.opened[0]).toMatch(/^session-promoted-/)
      expect(server.opened[0]).not.toBe('session-plain')
    } finally { view.dispose() }
  })

  it('merges an ordinary Session into an existing resident superagent via POST superagents/promote and opens its preserved Session', async () => {
    server.superagents = { superagents: [
      { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
      { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' },
    ] }
    const view = await renderPanel(<GuideInspector t={t} sessionId="session-plain" />)
    try {
      await act(async () => { view.host.querySelector<HTMLButtonElement>('[data-bind-target="existing"]')!.click() })
      expect(view.host.querySelector('[data-bind-mode]')).toBeNull()
      expect(view.host.textContent).toContain(zh.residentBindHintExisting)
      const submit = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.residentBindSubmit)!
      await act(async () => { submit.click() })
      await settle()
      expect(server.promoted).toMatchObject([{ sourceSessionId: 'session-plain', mode: 'inherit', targetSuperagentId: 'pm', sessionId: 'superagent-pm' }])
      // Existing superagent's Session is preserved and opened.
      expect(server.opened).toEqual(['superagent-pm'])
      expect(document.body.textContent).toContain(zh.promoteSucceeded.replace('{name}', 'Mina'))
    } finally { view.dispose() }
  })

  it('keeps the success when the promoted target Session cannot be opened, with a gentle note instead of a red error', async () => {
    server.superagents = { superagents: [{ id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' }] }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    // Promotion succeeds, but opening the target Session fails.
    const openSession = async () => { throw new Error('session-not-listed') }
    await act(async () => { root.render(<PanelProvider t={t} openSession={openSession}>
      <GuideInspector t={t} sessionId="session-plain" />
    </PanelProvider>) })
    await settle()
    try {
      await act(async () => { host.querySelector<HTMLButtonElement>('[data-bind-target="existing"]')!.click() })
      const submit = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.residentBindSubmit)!
      await act(async () => { submit.click() })
      await settle()
      expect(server.promoted).toHaveLength(1)
      expect(host.querySelector('.dt-si-promote-error')).toBeNull()
      const note = zh.promoteOpenFailed.replace('{name}', 'Mina')
      expect(document.body.textContent).toContain(note)
      expect(note).toContain('Mina')
    } finally { act(() => { root.unmount() }); host.remove() }
  })

  it('keeps the success with a gentle note when creating a new resident succeeds but opening the new Session fails', async () => {
    server.superagents = { superagents: [{ id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' }] }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const openSession = async () => { throw new Error('session-not-listed') }
    await act(async () => { root.render(<PanelProvider t={t} openSession={openSession}>
      <GuideInspector t={t} sessionId="session-plain" />
    </PanelProvider>) })
    await settle()
    try {
      const nameInput = host.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentName}"]`)!
      await typeInput(nameInput, 'Writer')
      const submit = [...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.residentBindSubmit)!
      await act(async () => { submit.click() })
      await settle()
      expect(host.querySelector('.dt-si-promote-error')).toBeNull()
      const note = zh.promoteOpenFailed.replace('{name}', 'Writer')
      expect(document.body.textContent).toContain(note)
    } finally { act(() => { root.unmount() }); host.remove() }
  })

  it('shows a readable failure and opens nothing when the host refuses the bind', async () => {
    server.superagents = { superagents: [{ id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
      { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' }] }
    const view = await renderPanel(<GuideInspector t={t} sessionId="session-plain" />)
    try {
      const nameInput = view.host.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentName}"]`)!
      await typeInput(nameInput, 'Writer')
      server.down = true
      const submit = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.residentBindSubmit)!
      await act(async () => { submit.click() })
      await settle()
      expect(server.opened).toEqual([])
      expect(view.host.querySelector('.dt-si-promote-error')?.textContent).toBeTruthy()
    } finally { server.down = false; view.dispose() }
  })

  it('offers nothing for the orchestrator\'s, a companion\'s, a worker\'s or an existing superagent\'s Session', async () => {
    server.superagents = { superagents: [{ id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'session-promoted' }] }
    for (const sessionId of ['orchestrator-master', 'superagent-companion-pm', 'worker-t1']) {
      const view = await renderPanel(<GuideInspector t={t} sessionId={sessionId} />)
      expect(view.host.querySelector('.dt-si-promote'), sessionId).toBeNull()
      view.dispose()
    }
    // A Session that is already a superagent's gets the full inspector instead.
    const promoted = await renderPanel(<GuideInspector t={t} sessionId="session-promoted" />)
    try {
      expect(promoted.host.querySelector('.dt-rsb-root')).not.toBeNull()
      expect(promoted.host.querySelector('.dt-si-promote')).toBeNull()
    } finally { promoted.dispose() }
  })
})

describe('the roster arriving after the first frame', () => {
  it('never offers a fork before the superagent list has settled', async () => {
    // A promoted superagent addresses a plain `session-<uuid>`, which no prefix reveals: only the roster does. Until that list
    // arrives, every Session would look like nobody's, so the offer must wait rather than flash a wrong entry.
    server.superagents = { superagents: [{ id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'session-promoted' }] }
    const held: (() => void)[] = []
    let holds = 2
    const fetcher = globalThis.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      // Hold the first reads open, as a slow host does, so the body renders its true first frame; later polls answer at once.
      if (holds-- > 0) await new Promise<void>(resolve => { held.push(resolve) })
      return fetcher(url, init)
    }))
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => { root.render(<PanelProvider t={t} openSession={async () => {}}>
      <GuideInspector t={t} sessionId="session-promoted" />
    </PanelProvider>) })
    try {
      // First frame: no roster yet, so neither the inspector nor the fork offer is shown.
      expect(host.querySelector('.dt-si-promote')).toBeNull()
      expect(host.querySelector('.dt-rsb-root')).toBeNull()
      // Once the roster arrives, the Session is known to be a superagent's and gets the inspector instead of the offer.
      await act(async () => { for (const release of held.splice(0)) release() })
      await settle()
      expect(host.querySelector('.dt-rsb-root')).not.toBeNull()
      expect(host.querySelector('.dt-si-promote')).toBeNull()
    } finally { act(() => { root.unmount() }); host.remove() }
  })

  it('reuses the panel it is rendered in, instead of polling the host a second time', async () => {
    server.superagents = { superagents: [{ id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'session-promoted' }] }
    const view = await renderPanel(<GuideInspector t={t} sessionId="session-plain" />)
    try {
      expect(view.host.querySelector('.dt-si-promote')).not.toBeNull()
      // One `GET state` from the panel around it: a nested provider would add a second one every interval, for a column that
      // only needs the roster.
      expect(server.requests.filter(request => request.path === 'state' && request.method === 'GET')).toHaveLength(1)
    } finally { view.dispose() }
  })

  it('offers the resident bind panel for an ordinary Session once the roster has settled', async () => {
    server.superagents = { superagents: [{ id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'session-promoted' }] }
    const view = await renderPanel(<GuideInspector t={t} sessionId="session-plain" />)
    try {
      expect(view.host.querySelector('.dt-si-promote')).not.toBeNull()
      // The parent picker lists auto + the same settled roster; switching to existing lists the resident target.
      expect([...view.host.querySelectorAll<HTMLOptionElement>(`.dt-si-promote select[aria-label="${zh.residentParentLabel}"] option`)]
        .map(option => option.value)).toEqual(['', 'session-promoted'])
      await act(async () => { view.host.querySelector<HTMLButtonElement>('[data-bind-target="existing"]')!.click() })
      expect([...view.host.querySelectorAll<HTMLOptionElement>('.dt-si-promote option')].map(option => option.value)).toEqual(['pm'])
    } finally { view.dispose() }
  })
})

describe('a promoted Session opens the full inspector', () => {
  it('renders the tasks, status and memory tabs for a custom session-<uuid>', async () => {
    server.superagents = { superagents: [{ id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'session-267d01f9',
      directory: '/srv/1acp', workers: [{ ticketId: 't1', title: 'Draft', summary: 'Draft', stage: 'working', executor: 'dsh',
        archived: false, updatedAt: '2026-12-01T00:00:00Z' }] }] }
    const view = await renderPanel(<GuideInspector t={t} sessionId="session-267d01f9" tabInfo={{ tab: { actions: { openTab: vi.fn() } } }} />)
    try {
      const sidebar = view.host.querySelector<HTMLElement>('.dt-rsb-root')!
      expect(sidebar).not.toBeNull()
      expect([...sidebar.querySelectorAll('[role="tab"]')].map(tab => tab.textContent)).toEqual([
        zh['sidebarTab.tasks'], zh['sidebarTab.status'], zh['sidebarTab.memory'],
      ])
      // The status tab describes the specialist the roster row names, including its promoted project directory.
      const tabs = [...sidebar.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      await act(async () => { tabs[1]!.click() })
      await settle()
      expect(view.host.textContent).toContain('/srv/1acp')
      expect(view.host.querySelector('.dt-si-promote')).toBeNull()
    } finally { view.dispose() }
  })

  it('keeps the default superagent-<id> Session working exactly as before', async () => {
    server.superagents = { superagents: [{ id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice' }] }
    const view = await renderPanel(<GuideInspector t={t} sessionId="superagent-alice" />)
    try {
      expect(view.host.querySelector('.dt-rsb-root')).not.toBeNull()
    } finally { view.dispose() }
  })
})

it('keeps the promote panel\'s copy in both languages and its own stylesheet rules', () => {
  for (const key of ['promoteTitle', 'promoteHint', 'promoteTargetExisting', 'promoteTargetNew', 'promoteSubmit', 'promoteSubmitting',
    'promoteSucceeded', 'promoteNeedTarget'] as const) {
    expect(zh[key], key).toBeTruthy()
  }
  expect(zh.promoteTitle).toContain('业务主理')
  const css = readFileSync(join(process.cwd(), 'src/client/right-sidebar.css'), 'utf8')
  expect(css).toContain('.dt-si-promote {')
  expect(css).toContain('.dt-si-promote-error')
})
