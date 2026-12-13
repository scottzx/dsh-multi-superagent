/**
 * Cross-cutting runtime behaviour of the A2A-only cutover: intake that overlaps a slow read, the effect queue that holds a
 * launch or a delivery while processing is paused, launches that fail at the gateway, stops that cancel a remote job after
 * their transaction commits, a person's message on a running or an ended Ticket, resume reconciliation, and the message
 * rendering a remote worker reads.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { latestAssignment, waitsForPerson, type Ticket, type Trigger } from '../src/core/index.ts'
import { GatewayHttpError } from '../src/executor/a2a.ts'
import { inputMessage, mandateInstructions, triggerMessage } from '../src/executor/messages.ts'
import { Commands } from '../src/infra/commands.ts'
import { deferred, waitUntil } from './fixtures/async.ts'
import { CHAT, MEMBER, feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
const lark = { users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false }
const linkLookedUp = (messageId: string) =>
  vi.mocked(Commands.prototype.lark).mock.calls.some(([args]) => args.includes('+messages-mget') && args.includes(messageId))

/** A person's message on the Thread of the message `root`, as someone writes after the Ticket was accepted. */
const followUp = (id: string, text: string, root: string) => feishu(id, text, { mentions: [], root_id: root })

/** A Ticket accepted for `trigger`, once the launch its accept queued has run. */
async function opened(trigger: Trigger) {
  h.runtime.receive(trigger)
  await h.runtime.idle()
  const result = await h.route({ kind: 'accept', trigger_id: trigger.id, title: `Fix ${trigger.id}`, worktree_name: 'fix-one', acknowledgement: '收到，修复回归。' })
  const ticketId = (result.ticket as { ticket_id: string }).ticket_id
  await h.runtime.idle()
  return { ticketId, ticket: () => h.runtime.store.tickets.get(ticketId)! }
}

it('evaluates a message that arrives on a thread while an earlier candidate\'s card waits for its link, in the thread\'s next Eval', async () => {
  const gate = deferred()
  // The first candidate's source link lookup is slow; Feishu allows it up to linkTimeoutMs.
  vi.mocked(Commands.prototype.lark).mockImplementation(async args => { if (args.includes('+messages-mget') && args.includes('om_1')) await gate.promise; return lark })
  await h.runtime.settings.pause(true, 'panel')
  const a1 = feishu('1', '@bot 修 A'), b1 = feishu('2', '@bot 修 B'), b2 = feishu('3', '@bot B 还有这个', { root_id: 'om_2' })
  h.runtime.receive(a1); h.runtime.receive(b1)
  await h.runtime.settings.pause(false, 'panel')
  await waitUntil(() => linkLookedUp('om_1'))
  h.runtime.receive(b2)
  gate.resolve(); await h.runtime.idle()
  const threadB = `feishu:${CHAT}:om_2`
  expect(h.runtime.store.threads.get(threadB)).toMatchObject({ evaluating: { triggerIds: [b1.id] }, pending: [b2.id] })
  await h.route({ kind: 'ignore', trigger_id: b1.id, reason: 'duplicate' })
  await h.runtime.idle()
  expect(h.runtime.store.threads.get(threadB)).toMatchObject({ evaluating: { triggerIds: [b2.id] }, pending: [] })
  // A slow link lookup holds only its own candidate's card.
  expect(h.candidates()).toEqual([b1.id, a1.id, b2.id])
})

describe('a paused host', () => {
  it('pins a new Assignment to the a2a executor, keeps its launch queued, and submits once processing resumes', async () => {
    await h.runtime.settings.pause(true, 'panel')
    const trigger = feishu('1', '@bot 修一')
    h.runtime.receive(trigger); await h.runtime.idle()
    const result = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: 'fix-one', acknowledgement: '收到。' })
    const ticketId = (result.ticket as { ticket_id: string }).ticket_id
    const ticket = () => h.runtime.store.tickets.get(ticketId)!
    // The executor owns the Assignment as soon as it starts it, before any gateway call.
    expect(ticket().assignments).toEqual([expect.objectContaining({ state: 'pending', executor: 'a2a' })])
    expect(h.runtime.effects.pending('a2a-launch')).toBe(true)
    expect(h.a2a.submits).toEqual([])
    await h.runtime.settings.pause(false, 'panel'); await h.runtime.idle()
    expect(h.runtime.effects.pending('a2a-launch')).toBe(false)
    expect(h.a2a.submits).toHaveLength(1)
    expect(h.a2a.submits[0]).toMatchObject({ originSessionId: h.runtime.businessSessionId(), targetId: 'test:a2a-target', title: 'fix',
      clientRequestId: `a2a-submit:${ticketId}:${ticket().assignments[0]!.id}` })
    expect(ticket().assignments[0]).toMatchObject({ state: 'running', executor: 'a2a', delegation: { job_id: 'job-1', status: 'queued' } })
  })

  it('keeps a person\'s message queued for the running job, and continues that job once processing resumes', async () => {
    const { ticketId, ticket } = await opened(feishu('1', '@bot 修一'))
    await h.runtime.settings.pause(true, 'panel')
    h.runtime.receive(followUp('2', '按钮再大一点', 'om_1')); await h.runtime.idle()
    expect(h.runtime.effects.pending('a2a-delivery')).toBe(true)
    expect(h.a2a.continues).toEqual([])
    expect(ticket().undelivered).toHaveLength(1)
    await h.runtime.settings.pause(false, 'panel'); await h.runtime.idle()
    expect(h.runtime.effects.pending('a2a-delivery')).toBe(false)
    expect(h.a2a.continues).toHaveLength(1)
    expect(h.a2a.continues[0]).toMatchObject({ jobId: 'job-1', originSessionId: h.runtime.businessSessionId() })
    expect(h.a2a.continues[0]!.input.prompt).toContain('按钮再大一点')
    expect(h.runtime.store.tickets.get(ticketId)!.undelivered).toEqual([])
  })

  it('submits nothing for a ticket a person stopped while its launch was still queued', async () => {
    await h.runtime.settings.pause(true, 'panel')
    const trigger = feishu('1', '@bot 修一')
    h.runtime.receive(trigger); await h.runtime.idle()
    const result = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: 'fix-one', acknowledgement: '收到。' })
    const ticketId = (result.ticket as { ticket_id: string }).ticket_id
    expect(h.runtime.effects.pending('a2a-launch')).toBe(true)
    h.runtime.engine.stopTicket(ticketId)
    await h.runtime.settings.pause(false, 'panel'); await h.runtime.idle()
    expect(h.a2a.submits).toEqual([])
    expect(h.a2a.cancels).toEqual([])
    expect(h.runtime.effects.pending('a2a-launch')).toBe(false)
    expect(h.runtime.store.tickets.get(ticketId)).toMatchObject({ ended: { by: 'human' }, assignments: [{ state: 'ended' }] })
  })
})

it('leaves a launch the gateway could not answer for the effect to retry, without failing the Ticket', async () => {
  const submit = vi.spyOn(h.a2a.client, 'execution_submit').mockRejectedValueOnce(new GatewayHttpError(503, 'a2a-gateway execution_submit failed: 503'))
  const { ticket } = await opened(feishu('1', '@bot 修一'))
  expect(submit).toHaveBeenCalledOnce()
  expect(h.a2a.submits).toEqual([])
  // A 5xx is uncertainty, not a refusal: the Assignment stays pending with no failed Report, and the launch row waits to
  // retry, so a gateway that recovers needs no person.
  expect(ticket().assignments[0]).toMatchObject({ state: 'pending' })
  expect(ticket().assignments[0]!.report).toBeUndefined()
  expect(waitsForPerson(ticket())).toBe(false)
  expect(h.runtime.effects.pending('a2a-launch')).toBe(true)
  // Once the 5 s backoff passes, the same launch runs again and its idempotent `clientRequestId` submits the job.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6000 })
  try { await h.runtime.pump(); await h.runtime.idle() } finally { vi.useRealTimers() }
  expect(h.a2a.submits).toHaveLength(1)
  expect(ticket().assignments[0]).toMatchObject({ state: 'running', executor: 'a2a', delegation: { job_id: 'job-1' } })
})

it('reports a launch the gateway definitely refused as a failed Report, and a person\'s retry submits the job again', async () => {
  const submit = vi.spyOn(h.a2a.client, 'execution_submit').mockRejectedValueOnce(new GatewayHttpError(400, 'a2a-gateway execution_submit failed: 400'))
  const { ticketId, ticket } = await opened(feishu('1', '@bot 修一'))
  expect(submit).toHaveBeenCalledOnce()
  expect(h.a2a.submits).toEqual([])
  const failed = ticket()
  expect(failed.assignments[0]).toMatchObject({ state: 'pending', report: { state: 'failed', summary: expect.stringContaining('400') } })
  expect(waitsForPerson(failed)).toBe(true)
  // A definite rejection is not retried by the queue: the Ticket itself carries the failure.
  expect(h.runtime.effects.pending('a2a-launch')).toBe(false)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6000 })
  try { await h.runtime.pump(); await h.runtime.idle() } finally { vi.useRealTimers() }
  expect(h.a2a.submits).toEqual([])
  // A person's retry ends the stalled Assignment and starts a new one, whose launch submits the job.
  h.runtime.engine.retryTicket(ticketId); await h.runtime.idle()
  expect(h.a2a.submits).toHaveLength(1)
  expect(ticket().assignments).toHaveLength(2)
  expect(latestAssignment(ticket())).toMatchObject({ state: 'running', executor: 'a2a', delegation: { job_id: 'job-1' } })
  expect(ticket().assignments[0]).toMatchObject({ state: 'ended', report: { state: 'failed' } })
  expect(waitsForPerson(ticket())).toBe(false)
})

describe('a stop', () => {
  it('cancels the remote job only once the transaction that ends the ticket commits', async () => {
    const { ticketId, ticket } = await opened(feishu('1', '@bot 修一'))
    const jobId = h.a2a.latest().jobId
    expect(() => h.runtime.store.atomic(() => { h.runtime.engine.stopTicket(ticketId); throw new Error('rolled back') })).toThrow('rolled back')
    await h.runtime.idle()
    // The rolled-back end cancelled nothing, and left the ticket running.
    expect(h.a2a.cancels).toEqual([])
    expect(ticket().ended).toBeUndefined()
    expect(ticket().assignments[0]!.state).toBe('running')
    h.runtime.engine.stopTicket(ticketId)
    await waitUntil(() => h.a2a.cancels.length === 1)
    expect(h.a2a.cancels[0]).toEqual({ originSessionId: h.runtime.businessSessionId(), jobId })
    expect(h.runtime.store.tickets.get(ticketId)).toMatchObject({ ended: { by: 'human', outcome: 'stopped' }, assignments: [{ state: 'ended' }] })
  })

  it('stops a ticket that waits on a person, cancelling its job once and reading the gateway no more', async () => {
    const { ticketId, ticket } = await opened(feishu('1', '@bot 修一'))
    h.a2a.fail(undefined, 'The remote job failed.')
    await h.runtime.executor.pollOnce(); await h.runtime.idle()
    // A failed remote job leaves the ticket waiting for a person, which is what a stop settles.
    expect(waitsForPerson(ticket())).toBe(true)
    expect(ticket().ended).toBeUndefined()
    h.runtime.engine.stopTicket(ticketId)
    await waitUntil(() => h.a2a.cancels.length === 1)
    expect(h.a2a.cancels[0]).toEqual({ originSessionId: h.runtime.businessSessionId(), jobId: 'job-1' })
    expect(h.runtime.store.tickets.get(ticketId)).toMatchObject({ ended: { by: 'human' }, assignments: [{ state: 'ended' }] })
    // The ended ticket is not read or launched again, and its job is cancelled once.
    const reads = h.a2a.gets.length
    h.runtime.executor.resume(); await h.runtime.executor.settled()
    await h.runtime.executor.pollOnce(); await h.runtime.idle()
    expect(h.a2a.cancels).toHaveLength(1)
    expect(h.a2a.submits).toHaveLength(1)
    expect(h.a2a.gets).toHaveLength(reads)
  })
})

describe('a person\'s message on a running job', () => {
  it('continues the job with the rendered message rather than submitting another', async () => {
    const { ticketId, ticket } = await opened(feishu('1', '@bot 修一'))
    const message = followUp('2', '按钮再大一点', 'om_1')
    // The launch records exactly the Inputs its prompt rendered, so an Input recorded in the same millisecond is no longer
    // misread; this wait only keeps the follow-up plainly a later event than the launch it continues.
    await new Promise(resolve => setTimeout(resolve, 5))
    h.runtime.receive(message); await h.runtime.idle()
    expect(h.a2a.submits).toHaveLength(1)
    expect(h.a2a.continues).toHaveLength(1)
    expect(h.a2a.continues[0]).toMatchObject({ jobId: 'job-1', originSessionId: h.runtime.businessSessionId(),
      clientRequestId: `a2a-continue:${ticketId}:${ticket().assignments[0]!.id}:${ticket().inputs.find(input => input.kind === 'trigger')!.id}` })
    // The prompt is the Trigger as the host renders it: its author, thread and text, which the job continues with.
    const input = ticket().inputs.find(item => item.kind === 'trigger')!
    const card = JSON.parse(h.a2a.continues[0]!.input.prompt) as Record<string, unknown>
    expect(card).toEqual({ trigger_id: input.kind === 'trigger' ? input.triggerId : '', from: MEMBER, thread: `feishu:${CHAT}:om_1`,
      at: message.at, text: '按钮再大一点', source_url_read: `feishu/${input.kind === 'trigger' ? input.triggerId : ''}/message` })
    expect(h.runtime.store.tickets.get(ticketId)!.undelivered).toEqual([])
    expect(ticket().assignments[0]).toMatchObject({ deliveredAt: expect.any(String) })
  })

  it('counts a message that arrived before the launch as part of the launch prompt, not as a continue', async () => {
    await h.runtime.settings.pause(true, 'panel')
    const trigger = feishu('1', '@bot 修一')
    h.runtime.receive(trigger); await h.runtime.idle()
    const result = await h.route({ kind: 'accept', trigger_id: trigger.id, title: 'fix', worktree_name: 'fix-one', acknowledgement: '收到。' })
    const ticketId = (result.ticket as { ticket_id: string }).ticket_id
    h.runtime.receive(followUp('2', '按钮再大一点', 'om_1')); await h.runtime.idle()
    expect(h.runtime.store.tickets.get(ticketId)!.undelivered).toHaveLength(1)
    await h.runtime.settings.pause(false, 'panel'); await h.runtime.idle()
    expect(h.a2a.submits).toHaveLength(1)
    expect(h.a2a.submits[0]!.input.prompt).toContain('按钮再大一点')
    expect(h.a2a.continues).toEqual([])
    expect(h.runtime.store.tickets.get(ticketId)!.undelivered).toEqual([])
  })
})

describe('a person\'s message on an ended ticket', () => {
  it('resumes an ended ticket on the pass after a pause, launching a new job that replaces the finished one', async () => {
    const { ticketId, ticket } = await opened(feishu('1', '@bot 修一'))
    await h.complete()
    expect(ticket()).toMatchObject({ ended: { by: 'executor', outcome: 'completed' } })
    // An accepted result is not cancelled: the remote job delivered it, so `stop` leaves that job alone.
    await h.runtime.idle()
    expect(h.a2a.cancels).toEqual([])
    await h.runtime.settings.pause(true, 'panel')
    h.runtime.receive(followUp('2', '再改一下', 'om_1')); await h.runtime.idle()
    // While processing is paused the message waits on the ended ticket, which stays ended.
    expect(ticket()).toMatchObject({ ended: expect.anything(), undelivered: [expect.any(String)] })
    await h.runtime.settings.pause(false, 'panel'); await h.runtime.idle()
    const resumed = h.runtime.store.tickets.get(ticketId)!
    expect(resumed.ended).toBeUndefined()
    expect(resumed.assignments).toHaveLength(2)
    expect(resumed.assignments[1]).toMatchObject({ state: 'running', executor: 'a2a', delegation: { job_id: 'job-2' } })
    expect(resumed.undelivered).toEqual([])
    // The new job names the finished one it replaces, and its prompt carries the resumed marker and the person's message.
    expect(h.a2a.submits).toHaveLength(2)
    expect(h.a2a.submits[1]).toMatchObject({ replacesJobRef: { sourceId: ticketId, jobId: 'job-1' }, originSessionId: h.runtime.businessSessionId() })
    expect(h.a2a.submits[1]!.input.prompt).toContain('resumed it under the same mandate')
    expect(h.a2a.submits[1]!.input.prompt).toContain('再改一下')
  })

  it('takes nothing from an ended ticket whose Mandate the current Policy no longer holds', async () => {
    const { ticketId } = await opened(feishu('1', '@bot 修一'))
    await h.complete()
    await h.runtime.idle()
    expect(h.a2a.cancels).toEqual([])
    await h.runtime.settings.pause(true, 'panel')
    h.runtime.receive(followUp('2', '再改一下', 'om_1')); await h.runtime.idle()
    expect(h.runtime.store.tickets.get(ticketId)!.undelivered).toHaveLength(1)
    // The sender leaves the list while the pause holds the message.
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: { ...settings.policy.sources, feishu: { ...settings.policy.sources.feishu!, allowed: [] } } } })
    await h.runtime.settings.pause(false, 'panel'); await h.runtime.idle()
    const stored = h.runtime.store.tickets.get(ticketId)!
    // The ticket stays ended and takes none of the message; no new Assignment runs and no job is submitted.
    expect(stored).toMatchObject({ ended: expect.anything(), undelivered: [] })
    expect(stored.assignments).toHaveLength(1)
    expect(h.a2a.submits).toHaveLength(1)
  })
})

it('reads a running job on resume without submitting it again, and keeps its progress internal', async () => {
  const { ticketId, ticket } = await opened(feishu('1', '@bot 修一'))
  h.a2a.update(undefined, { status: 'running' })
  h.runtime.executor.resume()
  await h.runtime.executor.settled()
  expect(h.a2a.gets).toEqual([{ originSessionId: h.runtime.businessSessionId(), jobId: 'job-1' }])
  expect(h.a2a.submits).toHaveLength(1)
  expect(ticket().assignments[0]).toMatchObject({ state: 'running', delegation: { status: 'running' } })
  // Progress is mirror-only: the ticket says nothing new.
  expect(ticket().assignments[0]!.report).toBeUndefined()
  expect(h.runtime.store.tickets.get(ticketId)!.attention).toBeUndefined()
})

describe('resume after a restart', () => {
  const at = '2026-01-01T00:00:00.000Z'
  /** A Ticket an earlier host left open, with one Assignment in the state and on the executor given. */
  function leftOpen(id: string, assignment: { state: 'pending' | 'running'; executor?: 'a2a' | 'dsh' }): Ticket {
    return { id, title: `Left open ${id}`, decisionId: '',
      mandate: { strength: 'explicit', policyVersion: 'v1', scope: '',
        basis: { via: 'addressed', addressed: 'mention', source: 'feishu', scope: { chatId: CHAT, messageId: `om_${id}`, direct: false, mentioned: true }, row: CHAT, sender: 'Alice' },
        actor: { source: 'feishu', id: MEMBER } },
      channels: [], assignments: [{ id: `${id}-a1`, createdAt: at, ...assignment }], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
      origin: { triggerId: `tr-${id}`, triggerIds: [`tr-${id}`] } }
  }
  it('relaunches a pending a2a Assignment and unlocks a historical dsh one at startup', async () => {
    await h.stop()
    h = await startRuntime(store => {
      store.tickets.save(leftOpen('ticket-pending', { state: 'pending', executor: 'a2a' }))
      store.tickets.save(leftOpen('ticket-stale', { state: 'pending' }))
      store.tickets.save(leftOpen('ticket-legacy', { state: 'running', executor: 'dsh' }))
    })
    await waitUntil(() => h.a2a.submits.length === 2)
    await h.runtime.idle()
    const submitted = (title: string) => h.a2a.submits.find(item => item.title === title)!
    // The pending A2A Assignment was submitted on the gateway and marked running.
    expect(submitted('Left open ticket-pending')).toMatchObject({ input: { prompt: 'Left open ticket-pending' } })
    expect(h.runtime.store.tickets.get('ticket-pending')!.assignments[0]).toMatchObject({ state: 'running', executor: 'a2a',
      delegation: { job_id: expect.any(String) } })
    // A pending Assignment with no executor is history: it is not thrown onto the remote executor at startup.
    expect(h.runtime.store.tickets.get('ticket-stale')!.assignments[0]).toMatchObject({ state: 'pending' })
    expect(h.runtime.store.tickets.get('ticket-stale')!.assignments[0]!.executor).toBeUndefined()
    // A running historical local Assignment is interrupted instead of left `working` forever: the Ticket restarts as a new
    // A2A Assignment carrying a recovery note, and becomes retryable and stoppable again.
    const unlocked = h.runtime.store.tickets.get('ticket-legacy')!
    expect(unlocked.assignments[0]).toMatchObject({ state: 'ended', endedReason: 'hostRestarted', executor: 'dsh' })
    expect(unlocked.assignments).toHaveLength(2)
    expect(unlocked.assignments[1]).toMatchObject({ state: 'running', executor: 'a2a' })
    expect(submitted('Left open ticket-legacy').input.prompt).toContain('The host restarted during this ticket')
    // The retired executor's work is never read or cancelled through the gateway.
    expect(h.a2a.gets).toEqual([])
    expect(h.a2a.cancels).toEqual([])
  })
})

describe('messages a remote worker reads', () => {
  const asked = { id: 'tr1', source: 'feishu', threads: [{ source: 'feishu', id: 'oc:om_1' }], actor: { source: 'feishu', id: 'ou_a' }, human: true,
    at: '2026-09-01T00:00:00Z', text: 'Which page?', meta: {} } as Trigger
  it('renders a Trigger with its source link, routing note and the message it replies to, capping long text', () => {
    const reply = { ...asked, id: 'tr2', text: 'The login page. '.repeat(50) }
    const card = triggerMessage(reply, { source_url: 'https://x' }, 'see the log', asked)
    expect(card).toEqual({ trigger_id: 'tr2', from: 'ou_a', thread: 'feishu:oc:om_1', at: '2026-09-01T00:00:00Z', text: expect.stringMatching(/^The login page\./),
      chars: reply.text.length, read: 'trigger/tr2', source_url: 'https://x', routing_note: 'see the log', replies_to: { trigger_id: 'tr1', preview: 'Which page?' } })
    expect(card.text).toHaveLength(601)
    expect(card.text!.endsWith('…')).toBe(true)
    expect(triggerMessage(asked, {})).toEqual({ trigger_id: 'tr1', from: 'ou_a', thread: 'feishu:oc:om_1', at: asked.at, text: 'Which page?' })
  })
  it('renders each kind of Input inline, and no reopen Input', () => {
    const card = triggerMessage(asked, {})
    expect(JSON.parse(inputMessage({ id: 'i1', kind: 'trigger', triggerId: 'tr2', at: '' }, card)!)).toEqual(card)
    expect(JSON.parse(inputMessage({ id: 'i1', kind: 'trigger', triggerId: 'gone', at: '' })!)).toEqual({ trigger_id: 'gone', read: 'trigger/gone' })
    expect(inputMessage({ id: 'i2', kind: 'text', at: '', text: 'Please also update the docs' })).toBe('Please also update the docs')
    expect(inputMessage({ id: 'i3', kind: 'note', at: '', text: 'Ticket B changes the same page.' })).toBe('Note from the orchestrator, for context only: Ticket B changes the same page.')
    expect(inputMessage({ id: 'i5', kind: 'resumed', at: '', triggerId: 'tr2' })).toContain('resumed it under the same mandate')
    expect(inputMessage({ id: 'i5', kind: 'resumed', at: '', triggerId: 'tr2' })).not.toContain('tr2')
    // A Policy change says what it means for the ticket, without version hashes.
    const changed = inputMessage({ id: 'i6', kind: 'policy-changed', at: '', from: 'v1', to: 'v2', effect: { requesterAllowed: false,
      requester: { source: 'github', id: 'ci-bot' },
      rules: [{ id: 'copy', name: 'Copy fixes', change: 'changed', instruction: 'Fix typos only.' }, { id: 'visual', name: 'Visual', change: 'disabled' }] } })!
    expect(changed).toContain('Rule Copy fixes (copy), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: Fix typos only.')
    expect(changed).toContain('Rule Visual (visual), which this ticket was accepted under, no longer applies')
    expect(changed).toContain('The sender this ticket is for, ci-bot on github, may no longer start work here')
    expect(changed).not.toContain('v2')
    const mode = inputMessage({ id: 'i7', kind: 'policy-changed', at: '', from: 'v1', to: 'v2', effect: { proactive: false } })!
    expect(mode).toContain('Work inferred from a rule is no longer accepted, as the accept mode is no longer auto')
    expect(mode).not.toContain('sender')
    // A pending `reopen` Input is history: the schema 11 migration turned it into a text Input.
    expect(inputMessage({ id: 'i4', kind: 'reopen', at: '' } as never)).toBeUndefined()
  })
  it('gives an inferred mandate its limits, and an explicit one none', () => {
    const limits = mandateInstructions({ strength: 'inferred' })
    expect(limits).toContain('This ticket has limited proactive authorization.')
    expect(limits).toContain('small change internal to one module within the accepted rule scope')
    expect(limits).toContain('do not expand scope')
    expect(mandateInstructions({ strength: 'explicit' })).toBe('')
  })
})