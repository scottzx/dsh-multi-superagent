// @vitest-environment jsdom
/**
 * PR 20, the panel half: the right column of an ordinary Session offers to fork it into a business superagent, and a
 * promoted `session-<uuid>` opens the full inspector (tasks, status, memory) instead of the quick-launch panel.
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

describe('the right column of an ordinary Session', () => {
  it('offers a fork into an existing superagent and opens the promoted Session', async () => {
    server.superagents = { superagents: [
      { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
      { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' },
    ] }
    const view = await renderPanel(<GuideInspector t={t} sessionId="session-plain" tabInfo={{ tab: { actions: { openTab: vi.fn() } } }} />)
    try {
      // An ordinary Session keeps the quick-launch panel, and gains the promote offer.
      expect(view.host.querySelector('.dt-rsb-root')).toBeNull()
      expect(view.host.querySelector('.dt-si-promote')).not.toBeNull()
      expect(view.host.textContent).toContain(zh.promoteTitle)
      expect(view.host.textContent).toContain(zh.promoteHint)
      const submit = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.promoteSubmit)!
      await act(async () => { submit.click() })
      await settle()
      expect(server.promoted).toMatchObject([{ sourceSessionId: 'session-plain', mode: 'fork', targetSuperagentId: 'pm' }])
      // The new Session is opened at once, so the person lands in the conversation they just promoted.
      expect(server.opened).toEqual([server.promoted[0]!.sessionId])
      expect(document.body.textContent).toContain(zh.promoteSucceeded.replace('{name}', 'Mina'))
    } finally { view.dispose() }
  })

  it('creates a new superagent for the fork instead', async () => {
    server.superagents = { superagents: [{ id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' }] }
    const view = await renderPanel(<GuideInspector t={t} sessionId="session-plain" />)
    try {
      const create = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.promoteTargetNew)!
      await act(async () => { create.click() })
      const inputs = [...view.host.querySelectorAll<HTMLInputElement>('.dt-si-promote input')]
      expect(inputs).toHaveLength(2)
      const type = async (input: HTMLInputElement, value: string) => {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
      }
      await type(inputs[0]!, 'writer')
      await type(inputs[1]!, 'Writer')
      const submit = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.promoteSubmit)!
      await act(async () => { submit.click() })
      await settle()
      expect(server.promoted).toMatchObject([{ sourceSessionId: 'session-plain', mode: 'fork', id: 'writer', name: 'Writer' }])
      expect(server.opened).toEqual([server.promoted[0]!.sessionId])
    } finally { view.dispose() }
  })

  it('shows a readable failure and opens nothing when the host refuses the fork', async () => {
    server.superagents = { superagents: [{ id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
      { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' }] }
    const view = await renderPanel(<GuideInspector t={t} sessionId="session-plain" />)
    try {
      server.down = true
      const submit = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === zh.promoteSubmit)!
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
