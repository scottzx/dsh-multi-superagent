// @vitest-environment jsdom
// PR 23 §5.4 inline process-request cards: bilingual question (single/multi select, free text), permission, the
// already-decided dismissal notice, the multi-hop child-job badge, the dual-entry Workbench link, the group-chat dock,
// and the right-sidebar `Needs answer` badge.
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import type { PendingProcessRequest } from '../src/core/model.ts'
import type { TicketDelegationView } from '../src/app/views/records.ts'
import type { TeamDetailView } from '../src/app/views/teams.ts'
import { GroupChatPage } from '../src/client/group-chat.tsx'
import { en, zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { ConversationRightSidebar, type ConversationSidebarMode, type SidebarTask } from '../src/client/right-sidebar.tsx'
import { click, mount, settle, text, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })
const workbench = 'http://127.0.0.1:36814'

const request = (over: Partial<PendingProcessRequest> = {}): PendingProcessRequest => ({
  requestId: 'prc-1', kind: 'question', sourceJobId: 'child-1', attemptId: 'attempt-1',
  questions: [{ id: 'q1', question: 'Pick a color', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue' }] }],
  ...over,
})
function ticketWith(pending?: PendingProcessRequest[], over: Partial<TicketDelegationView> = {}) {
  const delegation: TicketDelegationView = { executor: 'a2a', jobId: 'job-1', status: 'waiting_for_user',
    ...pending?.length ? { pendingRequests: pending } : {}, ...over }
  server.ticketDetails.t1 = { ...server.ticketDetails.t1!, delegation }
  server.a2aWorkbenchUrl = workbench
}
/** Click the radio/checkbox whose label is `label`. */
async function choose(label: string) {
  const option = [...document.querySelectorAll<HTMLLabelElement>('.dt-pr-option')].find(item => item.textContent?.includes(label))
  if (!option) throw new Error(`No option ${label}`)
  const input = option.querySelector<HTMLInputElement>('input')!
  await act(async () => { input.click() })
  await settle()
}
/** The custom-answer inputs, in question order. */
const customs = (dictionary: Record<string, string>) =>
  [...document.querySelectorAll<HTMLInputElement>(`input[aria-label="${dictionary.pendingRequestCustomAnswer}"]`)]

it('renders a single-select question with the child-job badge and the dual-entry link, then answers it in Chinese', async () => {
  ticketWith([request()])
  await mount(zh)
  await click('修复回归')
  expect(text()).toContain(zh['pendingRequestKind.question'])
  expect(text()).toContain('Pick a color')
  expect(text()).toContain('Red')
  // The child job that asked differs from the Ticket's job, so the bubble-up badge shows it.
  expect(text()).toContain(zh.pendingRequestSourceJob.replace('{job}', 'child-1'))
  const link = document.querySelector<HTMLAnchorElement>(`a[href="${workbench}/workbench?job=child-1"]`)
  expect(link?.textContent).toBe(zh.pendingRequestOpenWorkbench)
  // A custom answer field is always offered beside the options.
  expect(customs(zh)).toHaveLength(1)

  await choose('Blue')
  await click(zh.pendingRequestSubmit)
  expect(server.answers).toHaveLength(1)
  expect(server.answers[0]).toMatchObject({ ticketId: 't1', requestId: 'prc-1',
    body: { outcome: 'accepted', answers: { q1: 'Blue' }, sourceJobId: 'child-1' } })
  // The card dismisses immediately; the reloaded Ticket may still show the request until the next poll clears it.
  expect(document.querySelector('.dt-pr-card')).toBeNull()
})

it('renders a multi-select question and a free-text question in English and submits both answers', async () => {
  ticketWith([request({ requestId: 'prc-2',
    questions: [
      { id: 'q1', question: 'Which checks?', multiSelect: true, options: [{ label: 'Tests' }, { label: 'Lint' }, { label: 'Types' }] },
      { id: 'q2', question: 'Anything else?' },
    ] })])
  await mount(en)
  await click('修复回归')
  expect(text()).toContain(en['pendingRequestKind.question'])
  expect(text()).toContain('Which checks?')
  expect(text()).toContain('Anything else?')
  expect(customs(en)).toHaveLength(2)
  await choose('Tests')
  await choose('Types')
  await type(customs(en)[1]!, 'ship it')
  await click(en.pendingRequestSubmit)
  expect(server.answers[0]?.body).toMatchObject({ outcome: 'accepted', answers: { q1: 'Tests, Types', q2: 'ship it' } })
})

it('approves a permission with its optional note in Chinese', async () => {
  ticketWith([request({ requestId: 'perm-1', kind: 'permission', prompt: 'Deploy to production?',
    sourceJobId: undefined, questions: undefined })])
  await mount(zh)
  await click('修复回归')
  expect(text()).toContain(zh['pendingRequestKind.permission'])
  expect(text()).toContain('Deploy to production?')
  const note = document.querySelector<HTMLInputElement>(`input[aria-label="${zh.pendingRequestNote}"]`)!
  await type(note, 'after the freeze')
  await click(zh.pendingRequestApprove)
  expect(server.answers[0]?.body).toMatchObject({ outcome: 'approved', note: 'after the freeze' })
})

it('rejects a permission in English', async () => {
  ticketWith([request({ requestId: 'perm-2', kind: 'permission', prompt: 'Allow network?', sourceJobId: undefined,
    questions: undefined })])
  await mount(en)
  await click('修复回归')
  expect(text()).toContain(en['pendingRequestKind.permission'])
  await click(en.pendingRequestReject)
  expect(server.answers[0]?.body).toMatchObject({ outcome: 'rejected' })
})

it('shows the dedicated already-decided notice and dismisses the card', async () => {
  server.alreadyDecided = true
  ticketWith([request()])
  await mount(zh)
  await click('修复回归')
  await choose('Red')
  await click(zh.pendingRequestSubmit)
  expect(text()).toContain(zh.pendingRequestAlreadyDecided)
  expect(document.querySelector('.dt-pr-card')).toBeNull()
})

it('keeps the bare approval banner only when a mirror id has no structured request', async () => {
  ticketWith([], { pendingApprovalId: 'prc-legacy' })
  await mount(zh)
  await click('修复回归')
  expect(text()).toContain(zh.ticketPendingApprovalPrefix)
  expect(text()).toContain('prc-legacy')
  expect(document.querySelector('.dt-pr-card')).toBeNull()
})

/** Render an arbitrary element under a panel provider. */
async function render(element: ReactElement, dictionary: Record<string, string>) {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  await act(async () => { root.render(<PanelProvider t={translator(dictionary)}>{element}</PanelProvider>) })
  await settle()
  return host
}

it('docks the group-wide pending requests above the group composer', async () => {
  server.a2aWorkbenchUrl = workbench
  const detail = server.teamDetails.team1! as TeamDetailView
  server.teamDetails.team1 = { ...detail, pendingRequests: [{ ticketId: 't1', ticketTitle: '修复回归', delegatorId: 'writer',
    delegatorName: 'Writer', jobId: 'job-1', workbenchUrl: `${workbench}/workbench?job=child-1`, request: request() }] }
  const host = await render(<GroupChatPage teamId="team1" />, zh)
  expect(host.querySelector('.dt-gc-requests')).not.toBeNull()
  expect(host.textContent).toContain('Pick a color')
  expect(host.textContent).toContain(zh.pendingRequestForTicket.replace('{title}', '修复回归'))
  expect(host.textContent).toContain(zh.pendingRequestBy.replace('{name}', 'Writer'))
  expect(host.querySelector<HTMLAnchorElement>(`a[href="${workbench}/workbench?job=child-1"]`)).not.toBeNull()
})

function inspectorTask(over: Partial<SidebarTask> = {}): ConversationSidebarMode {
  return { kind: 'specialist', member: { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer' },
    tasks: [{ id: 't1', summary: '修复回归登录', stage: 'person', executor: 'a2a', jobId: 'job-1', ...over }] }
}

it('shows the dedicated Needs answer badge, and the approval badge otherwise', async () => {
  const both = await render(<ConversationRightSidebar mode={inspectorTask({ hasPendingQuestion: true, pendingRequestCount: 2 })} />, zh)
  expect(both.textContent).toContain(zh.sidebarPendingQuestion)
  expect(both.textContent).not.toContain(zh.sidebarPendingApproval)
  const english = await render(<ConversationRightSidebar mode={inspectorTask({ hasPendingQuestion: true })} />, en)
  expect(english.textContent).toContain(en.sidebarPendingQuestion)
  const approval = await render(<ConversationRightSidebar mode={inspectorTask({ pendingRequestCount: 1 })} />, zh)
  expect(approval.textContent).toContain(zh.sidebarPendingApproval)
  expect(approval.textContent).not.toContain(zh.sidebarPendingQuestion)
})

it('scopes the radio group to the Ticket, the request and the question', async () => {
  ticketWith([request()])
  await mount(zh)
  await click('修复回归')
  expect(document.querySelector('input[type="radio"]')!.getAttribute('name')).toBe('t1:prc-1:q1')
})

it('clears the picked option when custom text is typed, so the card shows what it submits', async () => {
  ticketWith([request()])
  await mount(zh)
  await click('修复回归')
  await choose('Red')
  const field = customs(zh)[0]!.closest('fieldset')!
  expect(field.querySelector<HTMLInputElement>('input[type="radio"]:checked')).not.toBeNull()
  await type(customs(zh)[0]!, 'green')
  expect(field.querySelector<HTMLInputElement>('input[type="radio"]:checked')).toBeNull()
  await click(zh.pendingRequestSubmit)
  expect(server.answers[0]?.body).toMatchObject({ outcome: 'accepted', answers: { q1: 'green' } })
})

it('clears typed custom text when a single-select option is picked', async () => {
  ticketWith([request()])
  await mount(zh)
  await click('修复回归')
  await type(customs(zh)[0]!, 'green')
  await choose('Blue')
  expect(customs(zh)[0]!.value).toBe('')
  await click(zh.pendingRequestSubmit)
  expect(server.answers[0]?.body).toMatchObject({ outcome: 'accepted', answers: { q1: 'Blue' } })
})

it('opens the Workbench link the server projected for the job that asked', async () => {
  ticketWith([request()])
  // A base that would build a different link: the row's own projection names the asking child job, so it wins.
  server.a2aWorkbenchUrl = 'http://other.test'
  const detail = server.teamDetails.team1! as TeamDetailView
  server.teamDetails.team1 = { ...detail, pendingRequests: [{ ticketId: 't1', ticketTitle: '修复回归', delegatorId: 'writer',
    delegatorName: 'Writer', jobId: 'job-1', workbenchUrl: `${workbench}/workbench?job=child-9`, request: request() }] }
  const host = await render(<GroupChatPage teamId="team1" />, zh)
  expect(host.querySelector<HTMLAnchorElement>(`a[href="${workbench}/workbench?job=child-9"]`)).not.toBeNull()
  expect(host.querySelector('a[href^="http://other.test"]')).toBeNull()
})

it('builds the Workbench link from the parsed base, dropping a query and a path slash', async () => {
  ticketWith([request()])
  server.a2aWorkbenchUrl = `${workbench}/prefix/?token=abc`
  await mount(zh)
  await click('修复回归')
  expect(document.querySelector<HTMLAnchorElement>(`a[href="${workbench}/prefix/workbench?job=child-1"]`)).not.toBeNull()
  expect(document.querySelector('a[href*="token=abc"]')).toBeNull()
})
