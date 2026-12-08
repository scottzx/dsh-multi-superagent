// @vitest-environment jsdom
// PR 22 Stage 1 UI: the compact atomic task receipt, artifact links and read-only suggested next steps on a Ticket page,
// and the read-only / atomic task badges in the inspector's task rows, under both dictionaries.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { ConversationRightSidebar, type ConversationSidebarMode, type SidebarTask } from '../src/client/right-sidebar.tsx'
import type { TicketDelegationView } from '../src/app/views/records.ts'
import { usePanel, mount, click, settle, translator } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const cleanups: (() => void)[] = []
afterEach(() => { while (cleanups.length) cleanups.pop()!() })

const receipt = { schemaVersion: 1 as const, atomicTaskId: 'atomic-1', ok: true,
  checks: [{ id: 'tests', ok: true, detail: '219 tests' }, { id: 'lint', ok: false }],
  rubric: { enforcement: 'all', threshold: 0.8, dimensions: [{ id: 'clarity', name: 'Clarity', score: 9, pass: true, note: 'clear' }] } }
const delegation = (over: Partial<TicketDelegationView> = {}): TicketDelegationView => ({
  executor: 'a2a' as const, targetId: 'acp-1', jobId: 'job-1', status: 'completed',
  sandboxMode: 'read-only' as const, atomicTaskId: 'atomic-1', skillPack: ['ts', 'review'],
  atomicTaskReceipt: receipt,
  artifactLinks: [{ label: 'report', url: 'https://example.test/report' }, { path: 'out/local.md' },
    { label: 'evil', url: 'javascript:alert(1)' }],
  suggestedNextSteps: [{ taskId: 'next-1', when: 'after merge', inputsHint: ['diff'] }],
  ...over,
})
function detail(delegationOver: Partial<TicketDelegationView> = {}) {
  server.ticketDetails.t1 = { ...server.ticketDetails.t1!, delegation: delegation(delegationOver) }
  return server.ticketDetails.t1
}
const text = () => document.body.textContent ?? ''
/** The gate `<Tag>` of the receipt section: its tone attribute and exact wording, which a substring check cannot fake. */
const gateTag = () => document.querySelector<HTMLElement>('.dt-atomic-gate .dt-tag')

it('renders the compact receipt, its artifacts and its read-only suggestions, in Chinese', async () => {
  detail()
  await mount(zh)
  await click('修复回归')
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe('修复回归')
  const gate = document.querySelector('.dt-atomic-gate')
  // The PASS tag is asserted by exact text and tone: `zh.atomicGateFail` contains `zh.atomicGatePass`, so a substring check
  // could never fail.
  expect(gateTag()?.dataset.tone).toBe('success')
  expect(gateTag()?.textContent).toBe(zh.atomicGatePass)
  expect(gate?.textContent).toContain('atomic-1')
  expect(gate?.textContent).toContain(zh.atomicChecksSummary.replace('{passed}', '1').replace('{total}', '2'))
  expect(text()).toContain('219 tests')
  expect(text()).toContain('Clarity')
  expect(text()).toContain(zh.atomicRubricEnforcement)
  expect(text()).toContain('0.8')
  // The Stage 1 mandate fields sit in the delegation key-values.
  expect(text()).toContain('read-only')
  expect(text()).toContain(zh.atomicSkillPackLabel)
  expect(text()).toContain('ts, review')
  // An http(s) artifact is a link; a local path is inert text; a javascript: URL never becomes an href.
  expect(document.querySelector<HTMLAnchorElement>('a[href="https://example.test/report"]')).not.toBeNull()
  expect(text()).toContain('out/local.md')
  expect(document.querySelector('a[href^="javascript:"]')).toBeNull()
  expect(text()).toContain('evil')
  // Suggestions, with the read-only hint.
  expect(text()).toContain(zh.atomicSuggestedNextSteps)
  expect(text()).toContain('next-1')
  expect(text()).toContain('after merge')
  expect(text()).toContain('diff')
  expect(text()).toContain(zh.atomicSuggestedHint)
})

it('words the same receipt in English', async () => {
  detail()
  await mount(en)
  await click('修复回归')
  expect(text()).toContain(en.atomicReceiptSection)
  expect(gateTag()?.dataset.tone).toBe('success')
  expect(gateTag()?.textContent).toBe(en.atomicGatePass)
  expect(text()).toContain(en.atomicSuggestedNextSteps)
  expect(text()).toContain(en.atomicSuggestedHint)
  expect(text()).toContain(en.atomicRubricEnforcement)
})

it('hides the suggestions when the atomic task failed, and shows the FAIL gate', async () => {
  detail({ atomicTaskReceipt: { ...receipt, ok: false } })
  await mount(zh)
  await click('修复回归')
  expect(gateTag()?.dataset.tone).toBe('danger')
  expect(gateTag()?.textContent).toBe(zh.atomicGateFail)
  expect(text()).not.toContain(zh.atomicSuggestedNextSteps)
  expect(text()).not.toContain(zh.atomicSuggestedHint)
  expect(text()).not.toContain('next-1')
})

it('shows the FAIL gate in English too, told apart from PASS by tone and wording', async () => {
  detail({ atomicTaskReceipt: { ...receipt, ok: false } })
  await mount(en)
  await click('修复回归')
  expect(gateTag()?.dataset.tone).toBe('danger')
  expect(gateTag()?.textContent).toBe(en.atomicGateFail)
  expect(gateTag()?.textContent).not.toBe(en.atomicGatePass)
  expect(text()).not.toContain(en.atomicSuggestedNextSteps)
  expect(text()).not.toContain('next-1')
})

it('never renders suggestions for a delegation that has not completed, even with a passing receipt', async () => {
  // SHOULD-1: the consumer-side invariant has two halves, and the client checks both. Nothing leaks today because the server
  // projection already requires `completed`, but a stale passing receipt must not be enough on its own.
  detail({ status: 'running' })
  await mount(zh)
  await click('修复回归')
  // The receipt itself still renders; only the suggestions are withheld.
  expect(gateTag()?.dataset.tone).toBe('success')
  expect(text()).toContain(zh.atomicReceiptSection)
  expect(text()).not.toContain(zh.atomicSuggestedNextSteps)
  expect(text()).not.toContain(zh.atomicSuggestedHint)
  expect(text()).not.toContain('next-1')
})

it('shows artifacts without a receipt, and nothing at all without either', async () => {
  detail({ atomicTaskReceipt: undefined, suggestedNextSteps: undefined, artifactLinks: [{ path: 'out/only.md' }] })
  await mount(zh)
  await click('修复回归')
  expect(text()).toContain(zh.atomicReceiptSection)
  expect(text()).toContain('out/only.md')
  expect(document.querySelector('.dt-atomic-gate')).toBeNull()
})

/** A specialist inspector with one delegated task carrying the Stage 1 badges. */
function inspectorTask(over: Partial<SidebarTask> = {}): ConversationSidebarMode {
  return { kind: 'specialist', member: { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer' },
    tasks: [{ id: 't1', summary: '修复回归登录', stage: 'working', executor: 'a2a', jobId: 'job-1',
      sandboxMode: 'read-only', atomicTaskId: 'atomic-1', atomicTaskOk: true, ...over }] }
}
async function renderSidebar(mode: ConversationSidebarMode, dictionary: Record<string, string>) {
  const host = document.createElement('div'); document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => root.unmount()); host.remove() })
  await act(async () => {
    root.render(<PanelProvider t={translator(dictionary)}><ConversationRightSidebar mode={mode} /></PanelProvider>)
  })
  await settle()
  return host
}

it('renders the read-only tag, the atomic task id and the PASS gate in the inspector row, in both languages', async () => {
  const tags = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('.dt-tag')]
  const zhHost = await renderSidebar(inspectorTask(), zh)
  const zhText = zhHost.textContent ?? ''
  expect(zhText).toContain(zh.atomicSandboxBadge)
  expect(zhText).toContain(zh.atomicTaskLabel)
  expect(zhText).toContain('atomic-1')
  // The gate tag is matched by exact wording and tone: `zh.atomicGateFail` contains `zh.atomicGatePass`.
  const zhPass = tags(zhHost).find(tag => tag.textContent === zh.atomicGatePass)!
  expect(zhPass.dataset.tone).toBe('success')
  expect(tags(zhHost).some(tag => tag.textContent === zh.atomicGateFail)).toBe(false)
  const enHost = await renderSidebar(inspectorTask({ atomicTaskOk: false }), en)
  const enText = enHost.textContent ?? ''
  expect(enText).toContain(en.atomicSandboxBadge)
  expect(enText).toContain('atomic-1')
  const enFail = tags(enHost).find(tag => tag.textContent === en.atomicGateFail)!
  expect(enFail.dataset.tone).toBe('danger')
  expect(tags(enHost).some(tag => tag.textContent === en.atomicGatePass)).toBe(false)
})
