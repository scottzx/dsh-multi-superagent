// @vitest-environment jsdom
// Step 1 live A2A surface: the inline answer card, the inspector's live task rows and its lazily read job detail, and the
// group chat's Workbench reads pushed by the SSE proxy instead of an interval poll. Every surface is asserted in both
// dictionaries (zh and en) through the shared translator, so a missing or untranslated string fails here.
import { act, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { SuperagentRow } from '../src/app/views/teams.ts'
import type { WorkbenchApprovalItem, WorkbenchTaskDetail, WorkbenchTaskSummary } from '../src/app/workbench-client.ts'
import { retainWorkspaceDecisionStream, useA2ALive, WORKSPACE_DECISION_EVENT } from '../src/client/a2a-live.ts'
import { GroupChatPage } from '../src/client/group-chat.tsx'
import { en, zh } from '../src/client/locales.ts'
import { PendingRequestCard } from '../src/client/pending-request-card.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import { ConversationRightSidebar, type ConversationSidebarMode } from '../src/client/right-sidebar.tsx'
import { TicketPage } from '../src/client/ticket.tsx'
import { settle, text, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

type Dictionary = Record<string, string>
/** Both dictionaries, so no assertion is only true in one language. */
const DICTIONARIES: readonly (readonly [string, Dictionary])[] = [['zh', zh], ['en', en]]
const WORKBENCH = 'https://gw.example'

/** The text a surface actually shows: `host.textContent` without the stylesheets the components inject. */
function shownText(root: Element): string {
  return [...root.querySelectorAll('style')].reduce((shown, style) => shown.replace(style.textContent ?? '', ''), root.textContent ?? '')
}

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

interface Mounted { host: HTMLElement; unmount: () => void }
/** Render an element under a panel provider and record its unmount, so no test leaks a live stream or host. */
async function render(element: ReactElement, dictionary: Dictionary): Promise<Mounted> {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  let live = true
  const unmount = () => {
    if (!live) return
    live = false
    act(() => { root.unmount() })
    host.remove()
  }
  cleanups.push(unmount)
  await act(async () => { root.render(<PanelProvider t={translator(dictionary)}>{element}</PanelProvider>) })
  await settle()
  return { host, unmount }
}

/** The dictionary's own string, mirroring the translator's fallback so an assertion can never invent copy. */
const copy = (dictionary: Dictionary, key: string): string => dictionary[key] ?? key

/** Click a control inside `scope` without going through the page-wide `find`. */
async function press(button: HTMLElement) {
  await act(async () => { button.click() })
  await settle()
}
/** The button whose visible label is exactly `label`, scoped to one rendered surface. */
function buttonNamed(scope: ParentNode, label: string): HTMLButtonElement {
  const match = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label)
  if (!match) throw new Error(`No button named ${label}`)
  return match
}
/** Click the radio/checkbox label `label` in one card. */
async function choose(label: string, scope: ParentNode = document) {
  const option = [...scope.querySelectorAll<HTMLLabelElement>('.dt-pr-option')].find(item => item.textContent?.includes(label))
  if (!option) throw new Error(`No option ${label}`)
  await press(option.querySelector<HTMLInputElement>('input')!)
}
/** The custom-answer fields of the cards in `scope`, in question order. */
const customFields = (dictionary: Dictionary, scope: ParentNode = document) =>
  [...scope.querySelectorAll<HTMLInputElement>(`input[aria-label="${copy(dictionary, 'pendingRequestCustomAnswer')}"]`)]

/** A single-select question card, the base every answer test starts from. */
const ask = (over: Partial<WorkbenchApprovalItem> = {}): WorkbenchApprovalItem => ({
  requestId: 'prc-1', jobId: 'job-1', attemptId: 'attempt-1', kind: 'question',
  questions: [{ id: 'q1', question: 'Pick a color', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue' }] }],
  ...over,
})

for (const [locale, dictionary] of DICTIONARIES) {
  describe(`PendingRequestCard (${locale})`, () => {
    it('leads a permission with the tool it asks about, its kind, escalation and deadline', async () => {
      const { host } = await render(<PendingRequestCard workbenchBase={WORKBENCH} approval={{
        requestId: 'perm-1', jobId: 'job-7', sourceJobId: 'child-1', attemptId: 'attempt-2', kind: 'permission',
        toolTitle: 'Bash', toolDetail: 'rm -rf /tmp/build', escalation: 'lead', deadlineAt: '2026-12-01T10:00:00Z',
        question: 'Run this command?' }} />, dictionary)
      const card = host.querySelector<HTMLElement>('.dt-pr-card')!
      expect(card.getAttribute('data-kind')).toBe('permission')
      // The actual call, not a summary of it: both the tool name and its input are prominent.
      expect(host.querySelector('.dt-pr-tool-title')?.textContent).toBe('Bash')
      expect(host.querySelector('.dt-pr-tool-detail')?.textContent).toBe('rm -rf /tmp/build')
      expect(shownText(host)).toContain(copy(dictionary, 'a2aToolTitle'))
      expect(shownText(host)).toContain(copy(dictionary, 'a2aToolDetail'))
      expect(shownText(host)).toContain(copy(dictionary, 'pendingRequestKind.permission'))
      expect(shownText(host)).toContain('Run this command?')
      // The escalation names who it went to, and the child job that asked is called out.
      expect(host.querySelector('.dt-tag[title="lead"]')?.textContent).toBe(copy(dictionary, 'pendingRequestEscalated').replace('{to}', 'lead'))
      expect(shownText(host)).toContain(copy(dictionary, 'pendingRequestSourceJob').replace('{job}', 'child-1'))
      // The deadline is the Workbench's own instant, not a re-computed one.
      expect(host.querySelector('.dt-pr-deadline')?.textContent).toContain(copy(dictionary, 'a2aDeadline'))
      expect(host.querySelector('.dt-pr-deadline time')?.getAttribute('datetime')).toBe('2026-12-01T10:00:00Z')
    })

    it('keeps exactly one value on a single-select question, and the typed text wins', async () => {
      const { host } = await render(<PendingRequestCard approval={ask()} />, dictionary)
      expect(host.querySelectorAll('input[type="radio"]')).toHaveLength(2)
      await choose('Red', host)
      expect(host.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.closest('label')?.textContent).toContain('Red')
      // Typing an answer un-picks the option: the visible state and the submitted body cannot disagree.
      await type(customFields(dictionary, host)[0]!, 'Green please')
      expect(host.querySelectorAll('.dt-pr-option input:checked')).toHaveLength(0)
      expect(customFields(dictionary, host)[0]!.value).toBe('Green please')
      await press(buttonNamed(host, copy(dictionary, 'pendingRequestSubmit')))
      expect(server.answers).toHaveLength(1)
      expect(server.answers[0]?.body).toMatchObject({ outcome: 'accepted', answers: { 'Pick a color': 'Green please' } })
    })

    it('joins the picked labels and the custom text of a multi-select question', async () => {
      const { host } = await render(<PendingRequestCard approval={ask({ requestId: 'prc-2',
        questions: [{ id: 'checks', question: 'Which checks?', multiSelect: true,
          options: [{ label: 'Tests' }, { label: 'Lint' }, { label: 'Types' }] }] })} />, dictionary)
      expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(3)
      await choose('Tests', host)
      await choose('Types', host)
      expect(host.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(2)
      await type(customFields(dictionary, host)[0]!, 'ship it')
      // A multi-select keeps its picks while the custom answer is added as one more value.
      expect(host.querySelectorAll('input[type="checkbox"]:checked')).toHaveLength(2)
      await press(buttonNamed(host, copy(dictionary, 'pendingRequestSubmit')))
      expect(server.answers[0]?.body).toMatchObject({ outcome: 'accepted', answers: { 'Which checks?': 'Tests, Types, ship it' } })
    })

    it('renders one input for a free-text question and submits it', async () => {
      const { host } = await render(<PendingRequestCard approval={{
        requestId: 'prc-free', jobId: 'job-4', kind: 'question', question: 'Anything else?' }} />, dictionary)
      expect(host.querySelectorAll('.dt-pr-input')).toHaveLength(1)
      expect(shownText(host)).toContain('Anything else?')
      await type(customFields(dictionary, host)[0]!, 'ship it')
      await press(buttonNamed(host, copy(dictionary, 'pendingRequestSubmit')))
      expect(server.answers[0]?.body).toMatchObject({ outcome: 'accepted', answers: { 'Anything else?': 'ship it' } })
    })

    it('posts to the asking job with the attempt and kind, and never a ticket id', async () => {
      const { host } = await render(<PendingRequestCard approval={ask({ requestId: 'prc-5', jobId: 'job-9',
        sourceJobId: 'child-9', attemptId: 'attempt-9' })} />, dictionary)
      await choose('Red', host)
      await press(buttonNamed(host, copy(dictionary, 'pendingRequestSubmit')))
      expect(server.requests.some(request => request.method === 'POST'
        && request.path === 'a2a/tasks/child-9/requests/prc-5/answer')).toBe(true)
      const sent = server.answers[0]!
      // Exactly the body the route accepts: no `ticketId` and no unasked-for note. The answers are keyed by the question
      // TEXT, which is the only spelling `:36814` validates an accepted question against.
      expect(sent).toEqual({ sourceJobId: 'child-9', requestId: 'prc-5',
        body: { outcome: 'accepted', answers: { 'Pick a color': 'Red' }, expectedAttemptId: 'attempt-9', kind: 'question' } })
      expect(sent.body).not.toHaveProperty('ticketId')
    })

    it('keys every answer by its question text and refuses a partial multi-question map', async () => {
      // `:36814` compares the answer key count with the recorded question count, so one answered question of two is a
      // partial map it refuses with `invalid: Answers must address the recorded questions`. The card must not offer it.
      const { host } = await render(<PendingRequestCard approval={ask({ requestId: 'prc-multi', questions: [
        { id: 'ending_style', question: '结尾风格？', header: '结尾', options: [{ label: '留白' }, { label: '反转' }] },
        { id: 'tone', question: '语气？', options: [{ label: '克制' }, { label: '热烈' }] },
      ] })} />, dictionary)
      const submit = () => buttonNamed(host, copy(dictionary, 'pendingRequestSubmit'))
      expect(submit().disabled).toBe(true)
      await choose('留白', host)
      expect(submit().disabled).toBe(true)
      await choose('克制', host)
      expect(submit().disabled).toBe(false)
      await press(submit())
      const answers = (server.answers[0]?.body as { answers: Record<string, string> }).answers
      // The keys are the question texts verbatim, never the ids the card keeps its own state under.
      expect(answers).toEqual({ '结尾风格？': '留白', '语气？': '克制' })
      expect(answers).not.toHaveProperty('ending_style')
      expect(answers).not.toHaveProperty('tone')
      expect(server.answers[0]?.body).toMatchObject({ outcome: 'accepted', expectedAttemptId: 'attempt-1', kind: 'question' })
    })

    it('shows the already-settled notice and dismisses the card, resolving either way', async () => {
      let resolved = 0
      const first = await render(<PendingRequestCard approval={ask()} onResolved={() => { resolved += 1 }} />, dictionary)
      await choose('Red', first.host)
      await press(buttonNamed(first.host, copy(dictionary, 'pendingRequestSubmit')))
      expect(text()).toContain(copy(dictionary, 'pendingRequestSubmitted'))
      expect(first.host.querySelector('.dt-pr-card')).toBeNull()
      expect(resolved).toBe(1)
      // An idempotent answer is a success: its own notice, the same dismissal, and the same callback.
      server.alreadyDecided = true
      const second = await render(<PendingRequestCard approval={ask({ requestId: 'prc-6' })}
        onResolved={() => { resolved += 1 }} />, dictionary)
      await choose('Red', second.host)
      await press(buttonNamed(second.host, copy(dictionary, 'pendingRequestSubmit')))
      expect(text()).toContain(copy(dictionary, 'pendingRequestAlreadyDecided'))
      expect(second.host.querySelector('.dt-pr-card')).toBeNull()
      expect(resolved).toBe(2)
    })

    it('keeps two cards for the same approval in separate radio groups', async () => {
      // The same request can be on screen twice (the group dock and an inspector detail). One shared `name` would make
      // answering the second card silently clear the first, so each card scopes its radio group per instance.
      const { host } = await render(<>
        <PendingRequestCard approval={ask({ requestId: 'prc-dup' })} />
        <PendingRequestCard approval={ask({ requestId: 'prc-dup' })} />
      </>, dictionary)
      const cards = [...host.querySelectorAll<HTMLElement>('.dt-pr-card')]
      expect(cards).toHaveLength(2)
      const nameOf = (card: HTMLElement) => card.querySelector<HTMLInputElement>('input[type="radio"]')!.name
      expect(nameOf(cards[0]!)).not.toBe(nameOf(cards[1]!))
      // The request id still identifies both cards for anything that needs to name the request.
      expect(cards.map(card => card.getAttribute('data-request-id'))).toEqual(['prc-dup', 'prc-dup'])
      // Picking in one card leaves the other's pick standing.
      await choose('Red', cards[0]!)
      await choose('Blue', cards[1]!)
      expect(cards[0]!.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.closest('label')?.textContent)
        .toContain('Red')
      expect(cards[1]!.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.closest('label')?.textContent)
        .toContain('Blue')
    })

    it('disables every action when the Workbench says a person may not answer', async () => {
      const { host } = await render(<PendingRequestCard approval={{ requestId: 'perm-2', jobId: 'job-2',
        kind: 'permission', canAnswer: false, toolTitle: 'Bash', question: 'Run this command?' }} />, dictionary)
      const actions = [...host.querySelectorAll<HTMLButtonElement>('.dt-pr-actions button')]
      expect(actions).toHaveLength(2)
      expect(actions.every(button => button.disabled)).toBe(true)
      expect(host.querySelector<HTMLInputElement>('.dt-pr-input')!.disabled).toBe(true)
      expect(shownText(host)).toContain(copy(dictionary, 'pendingRequestCannotAnswer'))
      await press(actions[0]!)
      expect(server.answers).toHaveLength(0)
    })

    it('links to the Workbench over http(s) only, in a new tab', async () => {
      const linked = await render(<PendingRequestCard approval={ask()} workbenchBase={WORKBENCH} />, dictionary)
      const link = linked.host.querySelector<HTMLAnchorElement>('a')!
      expect(link.getAttribute('href')).toBe(`${WORKBENCH}/workbench/ui/#acp/tasks/job-1`)
      expect(link.getAttribute('target')).toBe('_blank')
      expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      expect(link.textContent).toBe(copy(dictionary, 'pendingRequestOpenWorkbench'))
      // Any other scheme is refused, so a configured base can never become a script URL.
      const refused = await render(<PendingRequestCard approval={ask()} workbenchBase="javascript:alert(1)" />, dictionary)
      expect(refused.host.querySelector('a')).toBeNull()
    })
  })
}

const bot = (id: string, name: string): SuperagentRow => ({ id, name, role: 'specialist', sessionId: `superagent-${id}` })
const groupMode = (): ConversationSidebarMode => ({ kind: 'group', teamId: 'g1', teamName: 'Copy group',
  members: [bot('lead', 'Lead'), bot('writer', 'Writer')], tasks: [] })
const specialistMode = (): ConversationSidebarMode => ({ kind: 'specialist', member: bot('writer', 'Writer'), tasks: [] })

/** Two live Workbench tasks: one waits on a person's answer, the other on an approval. */
const a2aRows = (): WorkbenchTaskSummary[] => [
  { jobId: 'job-1', title: 'Rewrite the gateway', executionStatus: 'working', atomicTaskId: 'atomic-1',
    atomicTaskOk: true, pendingProcessRequestCount: 2 },
  { jobId: 'job-2', title: 'Ship the docs', executionStatus: 'completed', atomicTaskId: 'atomic-2',
    atomicTaskOk: false, pendingApprovalId: 'approval-9' },
]

/** A completed job with a passed receipt, one failing check, and no suggested next step. */
const gatedDetail = (): WorkbenchTaskDetail => ({ jobId: 'job-1', title: 'Rewrite the gateway', executionStatus: 'completed',
  resultSummary: 'Rewrote the gateway behind one flag',
  artifactLinks: [{ url: 'https://artifacts.example/report.md', label: 'report.md' }],
  atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'atomic-1', ok: true,
    checks: [{ id: 'tests', ok: true }, { id: 'lint', ok: false, detail: '2 warnings' }] },
  atomicTaskGate: { ok: true, reason: 'The receipt passed its gate', passed: 1, total: 2 },
  suggestedNextSteps: [] })

const detailWithSteps = (): WorkbenchTaskDetail => ({ jobId: 'job-2', title: 'Ship the docs', executionStatus: 'completed',
  resultSummary: 'Docs updated for the new flag',
  atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'atomic-2', ok: true, checks: [{ id: 'tests', ok: true }] },
  suggestedNextSteps: [{ taskId: 'follow-up-1', when: 'after merge', inputsHint: ['docs/'] }] })

const panelOf = (host: HTMLElement) => host.querySelector<HTMLElement>('[role="tabpanel"]')!

for (const [locale, dictionary] of DICTIONARIES) {
  describe(`ConversationRightSidebar (${locale})`, () => {
    it('lists each live A2A task with its receipt verdict, its badges and a Workbench link in both modes', async () => {
      for (const mode of [groupMode(), specialistMode()]) {
        const { host } = await render(<ConversationRightSidebar mode={mode} gatewayUrl={WORKBENCH}
          a2aTasks={a2aRows()} />, dictionary)
        const section = host.querySelector<HTMLElement>('.dt-rsb-section.dt-rsb-a2a')!
        expect(section).not.toBeNull()
        expect(section.querySelectorAll('.dt-rsb-a2a-row')).toHaveLength(2)
        const shown = shownText(section)
        expect(shown).toContain(copy(dictionary, 'a2aTasksSection'))
        expect(shown).toContain(copy(dictionary, 'a2aLive'))
        expect(shown).toContain('Rewrite the gateway')
        expect(shown).toContain('atomic-1')
        expect(shown).toContain('atomic-2')
        expect(shown).toContain(copy(dictionary, 'a2aTaskReceiptPass'))
        expect(shown).toContain(copy(dictionary, 'a2aTaskReceiptFail'))
        expect(shown).toContain(copy(dictionary, 'a2aTaskNeedsAnswer'))
        expect(shown).toContain(copy(dictionary, 'a2aTaskPendingApproval'))
        // The open request wins the badge, so the approval task owns the approval one.
        const [answerRow, approvalRow] = [...section.querySelectorAll<HTMLElement>('.dt-rsb-a2a-row')]
        expect(answerRow!.textContent).toContain(copy(dictionary, 'a2aTaskNeedsAnswer'))
        expect(answerRow!.textContent).not.toContain(copy(dictionary, 'a2aTaskPendingApproval'))
        expect(approvalRow!.textContent).toContain(copy(dictionary, 'a2aTaskPendingApproval'))
        expect(host.querySelector(`a[href="${WORKBENCH}/workbench/ui/#acp/tasks/job-1"]`)).not.toBeNull()
        expect(host.querySelector(`a[href="${WORKBENCH}/workbench/ui/#acp/tasks/job-2"]`)).not.toBeNull()
      }
    })

    it('reads a row lazily into the full job detail, including its checks, gate and next steps', async () => {
      server.a2aTaskDetails = { 'job-1': gatedDetail(), 'job-2': detailWithSteps() }
      const { host } = await render(<ConversationRightSidebar mode={specialistMode()} gatewayUrl={WORKBENCH}
        a2aTasks={a2aRows()} />, dictionary)
      const panel = panelOf(host)
      await press(panel.querySelectorAll<HTMLButtonElement>('.dt-rsb-a2a-open')[0]!)
      expect(server.requests.some(request => request.method === 'GET' && request.path === 'a2a/tasks/job-1')).toBe(true)
      const detail = panel.querySelector<HTMLElement>('.dt-rsb-a2a-detail')!
      expect(shownText(detail)).toContain('Rewrote the gateway behind one flag')
      expect(detail.querySelector<HTMLAnchorElement>('a[href="https://artifacts.example/report.md"]')?.textContent).toBe('report.md')
      // Per-check marks, both ways, and the gate verdict with its count.
      expect(detail.querySelector('.dt-rsb-a2a-check[data-ok="true"] .dt-rsb-a2a-mark')?.textContent).toBe('✓')
      expect(detail.querySelector('.dt-rsb-a2a-check[data-ok="false"] .dt-rsb-a2a-mark')?.textContent).toBe('✗')
      expect(detail.querySelector('.dt-rsb-a2a-check[data-ok="false"]')?.textContent).toContain('2 warnings')
      expect(shownText(detail)).toContain(copy(dictionary, 'a2aReceiptChecks'))
      expect(shownText(detail)).toContain(copy(dictionary, 'a2aGateVerdict'))
      expect(shownText(detail)).toContain(copy(dictionary, 'atomicChecksSummary').replace('{passed}', '1').replace('{total}', '2'))
      expect(shownText(detail)).toContain('The receipt passed its gate')
      // An empty step list renders no suggestion section at all.
      expect(shownText(detail)).not.toContain(copy(dictionary, 'a2aSuggestedNextSteps'))
      await press(panel.querySelectorAll<HTMLButtonElement>('.dt-rsb-a2a-open')[1]!)
      const withSteps = panel.querySelector<HTMLElement>('.dt-rsb-a2a-detail')!
      expect(shownText(withSteps)).toContain(copy(dictionary, 'a2aSuggestedNextSteps'))
      expect(shownText(withSteps)).toContain('follow-up-1')
      expect(shownText(withSteps)).toContain('after merge')
      expect(shownText(withSteps)).toContain('docs/')
    })

    it('renders no suggested next steps without both a completed execution and a passing receipt', async () => {
      const steps = [{ taskId: 'follow-up-x', when: 'later' }]
      server.a2aTaskDetails = {
        // Failed work whose receipt passed must not offer a follow-up.
        'job-1': { ...gatedDetail(), executionStatus: 'failed', suggestedNextSteps: steps },
        // A completed run whose receipt failed must not offer one either.
        'job-2': { ...detailWithSteps(), executionStatus: 'completed',
          atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'atomic-2', ok: false, checks: [] }, suggestedNextSteps: steps },
      }
      const { host } = await render(<ConversationRightSidebar mode={specialistMode()} gatewayUrl={WORKBENCH}
        a2aTasks={a2aRows()} />, dictionary)
      const panel = panelOf(host)
      for (const index of [0, 1]) {
        await press(panel.querySelectorAll<HTMLButtonElement>('.dt-rsb-a2a-open')[index]!)
        const shown = shownText(panel.querySelector<HTMLElement>('.dt-rsb-a2a-detail')!)
        expect(shown).not.toContain(copy(dictionary, 'a2aSuggestedNextSteps'))
        expect(shown).not.toContain('follow-up-x')
      }
    })

    it('answers a pending request inline in the job detail and asks the caller to reload', async () => {
      let reloads = 0
      server.a2aTaskDetails = { 'job-1': { ...gatedDetail(), executionStatus: 'blocked',
        pendingProcessRequest: { requestId: 'prc-9', jobId: 'job-1', attemptId: 'attempt-9', kind: 'question',
          questions: [{ id: 'q1', question: 'Pick a color', options: [{ label: 'Red' }, { label: 'Blue' }] }] } } }
      const { host } = await render(<ConversationRightSidebar mode={groupMode()} gatewayUrl={WORKBENCH}
        a2aTasks={a2aRows()} onA2AReload={() => { reloads += 1 }} />, dictionary)
      const panel = panelOf(host)
      await press(panel.querySelectorAll<HTMLButtonElement>('.dt-rsb-a2a-open')[0]!)
      const detail = panel.querySelector<HTMLElement>('.dt-rsb-a2a-detail')!
      const card = detail.querySelector<HTMLElement>('.dt-pr-card')!
      expect(card).not.toBeNull()
      expect(shownText(card)).toContain('Pick a color')
      await choose('Red', card)
      await press(buttonNamed(card, copy(dictionary, 'pendingRequestSubmit')))
      expect(server.answers).toHaveLength(1)
      expect(server.answers[0]).toMatchObject({ sourceJobId: 'job-1', requestId: 'prc-9',
        body: { outcome: 'accepted', answers: { 'Pick a color': 'Red' }, expectedAttemptId: 'attempt-9', kind: 'question' } })
      expect(reloads).toBe(1)
    })
  })
}

for (const [locale, dictionary] of DICTIONARIES) {
  describe(`TicketPage live A2A (${locale})`, () => {
    it('reads the live Workbench task and answers the request it reports', async () => {
      // The Ticket page reads `GET a2a/tasks/:jobId` for a live remote job, so the request a person sees is the one open in
      // the Workbench rather than the one this plugin last mirrored (which may be empty or stale).
      const detail = server.ticketDetails.t1!
      server.ticketDetails.t1 = { ...detail, actions: { ...detail.actions, retry: false, stop: true },
        delegation: { executor: 'a2a', jobId: 'job-live', status: 'waiting_for_user' } }
      server.a2aTaskDetails['job-live'] = { jobId: 'job-live', executionStatus: 'waiting_for_user',
        pendingProcessRequest: { requestId: 'prc-live', jobId: 'job-live', attemptId: 'att-live', kind: 'question',
          questions: [{ id: 'q1', question: 'Pick a color', options: [{ label: 'Red' }, { label: 'Blue' }] }] } }
      const { host } = await render(<TicketPage id="t1" />, dictionary)
      expect(server.requests.some(request => request.method === 'GET' && request.path === 'a2a/tasks/job-live')).toBe(true)
      const card = host.querySelector<HTMLElement>('.dt-pr-card')!
      expect(card).not.toBeNull()
      expect(shownText(card)).toContain('Pick a color')
      await choose('Red', card)
      await press(buttonNamed(card, copy(dictionary, 'pendingRequestSubmit')))
      expect(server.answers[0]).toMatchObject({ sourceJobId: 'job-live', requestId: 'prc-live',
        body: { outcome: 'accepted', answers: { 'Pick a color': 'Red' }, expectedAttemptId: 'att-live', kind: 'question' } })
      // The live task's receipt is what the page shows when the mirror carries none.
      expect(server.requests.some(request => request.path === 'a2a/tasks/job-live')).toBe(true)
    })

    it('refuses a suggested next step on a failed delegation even when its receipt passed', async () => {
      // The Ticket page's own half of the double gate (`AtomicTaskReceiptSection`): it re-checks both halves instead of
      // trusting the route, so a hand-written payload carrying a passing receipt, a non-empty step list and
      // `executionStatus: 'failed'` still renders no suggestion block.
      const steps = [{ taskId: 'follow-up-x', when: 'later' }]
      const detail = server.ticketDetails.t1!
      const delegation = { executor: 'a2a' as const, jobId: 'job-gate', status: 'failed',
        atomicTaskReceipt: { schemaVersion: 1 as const, atomicTaskId: 'atomic-gate', ok: true, checks: [{ id: 'tests', ok: true }] },
        suggestedNextSteps: steps }
      server.ticketDetails.t1 = { ...detail, actions: { ...detail.actions, retry: false, stop: true }, delegation }
      const failed = await render(<TicketPage id="t1" />, dictionary)
      const shown = shownText(failed.host)
      // The receipt itself still renders: only the suggestion block is withheld.
      expect(shown).toContain(copy(dictionary, 'atomicReceiptSection'))
      expect(shown).toContain('atomic-gate')
      expect(shown).toContain(copy(dictionary, 'atomicGatePass'))
      expect(shown).not.toContain(copy(dictionary, 'atomicSuggestedNextSteps'))
      expect(shown).not.toContain('follow-up-x')
      // The positive control: the identical receipt and step list on a completed delegation do render the block, so the
      // assertion above cannot pass merely because this page never shows suggestions at all.
      server.ticketDetails.t1 = { ...detail, actions: { ...detail.actions, retry: false, stop: true },
        delegation: { ...delegation, status: 'completed' } }
      const completed = await render(<TicketPage id="t1" />, dictionary)
      expect(shownText(completed.host)).toContain(copy(dictionary, 'atomicSuggestedNextSteps'))
      expect(shownText(completed.host)).toContain('follow-up-x')
    })
  })
}

const TWO_BOTS: SuperagentRow[] = [bot('lead', 'Lead'), bot('writer', 'Writer')]
/** The group the live reads are scoped to: exactly two bots, so `originSessionIds` must name both and only both. */
function twoBotGroup() {
  const detail = server.teamDetails.team1!
  server.teamDetails.team1 = { ...detail, team: { ...detail.team, members: TWO_BOTS } }
  const room = server.rooms['room-team1']!
  room.members = room.members.filter(member => member.kind === 'person' || member.sessionId === 'superagent-lead'
    || member.sessionId === 'superagent-writer')
  room.memberCount = room.members.length
}

for (const [locale, dictionary] of DICTIONARIES) {
  describe(`GroupChatPage live A2A (${locale})`, () => {
    it('reads tasks and approvals for both bot Sessions and docks an answerable request above the composer', async () => {
      twoBotGroup()
      server.a2aApprovals = [ask({ requestId: 'prc-dock', jobId: 'job-1', sourceJobId: 'child-1' })]
      const { host } = await render(<GroupChatPage teamId="team1" />, dictionary)
      // Both Sessions are named in one query; the hook merges them instead of polling each.
      const reads = (path: string) => server.requests.filter(request => request.path.startsWith(`${path}?`))
        .map(request => request.path)
      expect(reads('a2a/tasks')).toEqual(['a2a/tasks?originSessionIds=superagent-lead,superagent-writer'])
      expect(reads('a2a/approvals')).toEqual(['a2a/approvals?originSessionIds=superagent-lead,superagent-writer'])
      const dock = host.querySelector<HTMLElement>('.dt-gc-requests')!
      expect(dock).not.toBeNull()
      expect(shownText(dock)).toContain('Pick a color')
      // Docked above the composer, not behind a drawer: the card is earlier in the same conversation column.
      const composer = host.querySelector<HTMLElement>('.dt-gc-composer')!
      expect(composer).not.toBeNull()
      expect(dock.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      await choose('Red', dock)
      await press(buttonNamed(dock, copy(dictionary, 'pendingRequestSubmit')))
      expect(server.answers[0]).toMatchObject({ sourceJobId: 'child-1', requestId: 'prc-dock',
        body: { outcome: 'accepted', answers: { 'Pick a color': 'Red' }, expectedAttemptId: 'attempt-1', kind: 'question' } })
      expect(server.requests.some(request => request.method === 'POST'
        && request.path === 'a2a/tasks/child-1/requests/prc-dock/answer')).toBe(true)
    })

    it('opens the SSE stream once, refreshes once per burst of events, and never polls', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true })
      onTestFinished(() => { vi.useRealTimers() })
      vi.stubGlobal('EventSource', FakeSource)
      FakeSource.all = []
      twoBotGroup()
      const { host, unmount } = await render(<GroupChatPage teamId="team1" />, dictionary)
      // One A2A stream covers the bot Sessions; the authoritative conversation has its own single room stream.
      expect(FakeSource.all).toHaveLength(2)
      const source = FakeSource.all.find(item => item.url.includes('/a2a/events'))!
      const room = FakeSource.all.find(item => item.url.includes('/rooms/'))!
      expect(source.url).toBe('/orchestrator/api/a2a/events?originSessionIds=superagent-lead,superagent-writer&includeSnapshot=1')
      expect(room.url).toBe('/orchestrator/api/rooms/room-team1/events?afterEventId=0')
      expect(server.requests.filter(request => request.path === 'rooms/room-team1?includeApprovals=0')).toHaveLength(1)
      const reads = (path: string) => server.requests.filter(request => request.path.startsWith(`${path}?`)).length
      expect([reads('a2a/tasks'), reads('a2a/approvals')]).toEqual([1, 1])
      // A burst of four events collapses into exactly one refresh pair.
      for (const name of ['task_updated', 'process_request', 'process_request_resolved', 'resync_required']) {
        await act(async () => { source.emit(name) })
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      await settle()
      expect([reads('a2a/tasks'), reads('a2a/approvals')]).toEqual([2, 2])
      // An event for the *second* member refreshes the group as well: the one filtered stream covers every member.
      server.a2aTasks = [{ jobId: 'job-w', originSessionId: 'superagent-writer', title: 'Writer task',
        executionStatus: 'working' }]
      await act(async () => { source.emit('task_updated') })
      await act(async () => { await vi.advanceTimersByTimeAsync(250) })
      await settle()
      expect([reads('a2a/tasks'), reads('a2a/approvals')]).toEqual([3, 3])
      // Several seconds of a live stream with no change cost nothing: neither the room nor A2A hook polls.
      const stablePaths = ['rooms/room-team1?includeApprovals=0', 'teams', 'teams/team1', 'superagents']
      const stableCounts = stablePaths.map(path => server.requests.filter(request => request.path === path).length)
      await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
      await settle()
      expect([reads('a2a/tasks'), reads('a2a/approvals')]).toEqual([3, 3])
      expect(stablePaths.map(path => server.requests.filter(request => request.path === path).length)).toEqual(stableCounts)
      expect(host.querySelector('.dt-gc-composer')).not.toBeNull()
      unmount()
      expect(source.closed).toBe(true)
      expect(room.closed).toBe(true)
    })

    it('says the Workbench is unavailable instead of failing when its routes refuse', async () => {
      twoBotGroup()
      const delegate = globalThis.fetch
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
        const path = new URL(String(url), 'http://127.0.0.1:3082').pathname
        // The Workbench alone is down: every other route still answers, so the group chat must stay usable.
        if (path.startsWith('/orchestrator/api/a2a/')) return new Response(JSON.stringify({
          error: 'The A2A Workbench is unreachable: connect ECONNREFUSED 127.0.0.1:36814' }),
        { status: 502, headers: { 'content-type': 'application/json' } })
        return delegate(url, init)
      }))
      const { host } = await render(<GroupChatPage teamId="team1" />, dictionary)
      const note = host.querySelector<HTMLElement>('.dt-gc-requests-note')!
      expect(note).not.toBeNull()
      expect(note.getAttribute('role')).toBe('status')
      expect(note.textContent).toContain(copy(dictionary, 'a2aUnavailable').replace('{reason}', ''))
      expect(note.textContent).toContain('unreachable')
      expect(host.querySelector('.dt-pr-card')).toBeNull()
      // No crash: the conversation itself still renders and can still be written to.
      expect(host.querySelector('.dt-gc-composer')).not.toBeNull()
    })
  })
}

/** The smallest `EventSource` the hook uses: it records its URL, keeps its listeners, and reports `close`. */
class FakeSource {
  static all: FakeSource[] = []
  closed = false
  onopen?: () => void
  onerror?: () => void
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
  /** Dispatch one named SSE event exactly as the room or Workbench proxy would. */
  emit(name: string, data: unknown = {}, lastEventId: number | string = '') {
    const event = new MessageEvent(name, { data: JSON.stringify(data), lastEventId: String(lastEventId) })
    for (const handler of [...(this.handlers.get(name) ?? [])]) handler(event)
  }
}

describe('useA2ALive degraded fallback and reconnect', () => {
  it('closes a failed EventSource, polls only while degraded, reconnects with backoff, and stops polling on onopen', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    onTestFinished(() => { vi.useRealTimers() })
    vi.stubGlobal('EventSource', FakeSource)
    FakeSource.all = []

    function Probe() {
      const live = useA2ALive({ originSessionIds: ['superagent-lead'] })
      return <div data-connected={String(live.connected)}>{live.tasks.length}</div>
    }

    const { host, unmount } = await render(<Probe />, zh)
    const reads = (path: string) => server.requests.filter(request => request.path.startsWith(`${path}?`)).length
    expect(FakeSource.all).toHaveLength(1)
    const first = FakeSource.all[0]!
    expect([reads('a2a/tasks'), reads('a2a/approvals')]).toEqual([1, 1])

    // While neither onopen nor onerror has fired, advancing past the degraded poll interval triggers zero extra reads.
    await act(async () => { await vi.advanceTimersByTimeAsync(5100) })
    await settle()
    expect([reads('a2a/tasks'), reads('a2a/approvals')]).toEqual([1, 1])

    // Fail the initial stream: it must close immediately, mark disconnected, poll on the degraded interval, and reconnect at 2s.
    await act(async () => { first.onerror?.() })
    expect(first.closed).toBe(true)
    expect(host.querySelector('[data-connected]')?.getAttribute('data-connected')).toBe('false')

    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    await settle()
    expect(FakeSource.all).toHaveLength(2)
    const second = FakeSource.all[1]!
    // Reconnect before 5s has not triggered a degraded poll yet.
    expect([reads('a2a/tasks'), reads('a2a/approvals')]).toEqual([1, 1])

    // Keep second disconnected past 5s so degraded polling fires, then fail it to confirm backoff extends to 4s.
    await act(async () => { await vi.advanceTimersByTimeAsync(3100) })
    await settle()
    expect([reads('a2a/tasks'), reads('a2a/approvals')]).toEqual([2, 2])
    await act(async () => { second.onerror?.() })
    expect(second.closed).toBe(true)

    await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
    await settle()
    expect(FakeSource.all).toHaveLength(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1600) })
    await settle()
    expect(FakeSource.all).toHaveLength(3)
    const third = FakeSource.all[2]!

    // Recovering via onopen stops degraded polling, marks connected, and schedules one catch-up refresh.
    const beforeOpen = [reads('a2a/tasks'), reads('a2a/approvals')]
    await act(async () => { third.onopen?.() })
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    await settle()
    expect(host.querySelector('[data-connected]')?.getAttribute('data-connected')).toBe('true')
    const afterCatchUp = [reads('a2a/tasks'), reads('a2a/approvals')]
    expect(afterCatchUp[0]!).toBe(beforeOpen[0]! + 1)
    expect(afterCatchUp[1]!).toBe(beforeOpen[1]! + 1)

    // No further polling occurs once healthy.
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000) })
    await settle()
    expect([reads('a2a/tasks'), reads('a2a/approvals')]).toEqual(afterCatchUp)

    unmount()
    expect(third.closed).toBe(true)
  })

  it('reconnects retainWorkspaceDecisionStream with backoff after onerror and notifies on recovery', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    vi.stubGlobal('EventSource', FakeSource)
    FakeSource.all = []
    let changes = 0
    const onChange = () => { changes += 1 }
    window.addEventListener(WORKSPACE_DECISION_EVENT, onChange)
    onTestFinished(() => { window.removeEventListener(WORKSPACE_DECISION_EVENT, onChange) })

    const release = retainWorkspaceDecisionStream()
    try {
      expect(FakeSource.all).toHaveLength(1)
      const first = FakeSource.all[0]!
      first.onerror?.()
      expect(first.closed).toBe(true)
      vi.advanceTimersByTime(1900)
      expect(FakeSource.all).toHaveLength(1)
      vi.advanceTimersByTime(200)
      expect(FakeSource.all).toHaveLength(2)
      const second = FakeSource.all[1]!
      second.onopen?.()
      expect(changes).toBe(1)
    } finally {
      release()
    }
    expect(FakeSource.all[1]!.closed).toBe(true)
  })
})
