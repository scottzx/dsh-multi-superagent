/** Follow-up routing: human messages on subscribed threads go directly to the ticket worker and notify the main session without starting an Eval. */
import { afterEach, expect, it, vi } from 'vitest'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'
import { repliedTo } from '../src/app/links.ts'
import { inputMessage } from '../src/executor/messages.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
const THREAD = `feishu:${CHAT}:om_1`
const followup = (id: string, text: string, overrides: Record<string, unknown> = {}) => feishu(id, text, { mentions: [], root_id: 'om_1',
  ...overrides })
const notices = (host: Host) => host.relays(host.runtime.businessSessionId()).filter(item => item.kind === 'follow_up')
/**
 * Wait a moment so the follow-up Input is recorded after the Assignment it reaches started. The executor marks exactly the
 * Inputs its launch prompt rendered as delivered, so an Input recorded in the same millisecond is no longer misread as part
 * of that prompt; the wait only keeps the case's sequence of events unambiguous.
 */
const afterAssignmentStart = () => new Promise<void>(resolve => setTimeout(resolve, 5))

it('delivers a follow-up to the remote job and tells the main Session with a card, without an Eval', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.deliveries.mockClear()
  const message = followup('2', '顺便把标题也改了', { parent_id: 'om_1' })
  await afterAssignmentStart()
  h.runtime.receive(message)
  await h.runtime.idle()
  // The executor continues the running job with the message rendered as the remote worker reads it; it submits no new job.
  expect(h.a2a.submits).toHaveLength(1)
  const continued = h.a2a.continues.at(-1)!
  expect(continued).toMatchObject({ jobId: h.a2a.latest().jobId })
  expect(JSON.parse(continued.input.prompt)).toEqual(expect.objectContaining({ trigger_id: message.id, from: 'ou_alice',
    thread: THREAD, text: '顺便把标题也改了' }))
  expect(notices(h)).toEqual([{ kind: 'follow_up', trigger_id: message.id, from: 'ou_alice', thread: THREAD, at: message.at,
    text: '顺便把标题也改了',
    replies_to: { trigger_id: ticket.origin.triggerId, preview: '@bot 修一下回归' },
    delivered_to: [{ ticket_id: ticket.id, title: ticket.title, state: 'working' }],
      note: expect.stringContaining('worker has it and decides') }])
  // No candidate, no Eval, no Decision: nothing waits on the main Session, and the Thread's queue stays free.
  expect(h.candidates()).toEqual([])
  expect(h.runtime.store.threads.get(THREAD)).toMatchObject({ pending: [] })
  expect(h.runtime.store.threads.get(THREAD)).not.toHaveProperty('evaluating')
  expect(h.runtime.store.decisions.byThread(THREAD)).toHaveLength(1)
  expect(h.runtime.store.triggers.disposition(message.id)).toEqual({ fanout: [ticket.id], at: expect.any(String) })
})

it('sends a person\'s message that reaches no ticket, such as only one a person stopped, to Eval as before', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.runtime.engine.stopTicket(ticket.id)
  h.deliveries.mockClear()
  const message = followup('2', '@bot 换个方式修', { mentions: [{ id: 'ou_bot' }] })
  h.runtime.receive(message)
  await h.runtime.idle()
  expect(notices(h)).toEqual([])
  expect(h.candidates()).toEqual([message.id])
})

it('leaves a delivered follow-up to its ticket\'s remote job: the main Session may stop the ticket on it, and route it only once a person sends it to Eval',
  async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const other = await h.acceptedTicket(feishu('3', '@bot 另一件事'))
  const settle = async (id: string, text: string, sender?: string) => {
    const message = followup(id, text, sender ? { sender_id: sender } : {})
    await afterAssignmentStart()
    h!.runtime.receive(message); await h!.runtime.idle()
    return message.id
  }
  const alice = (name: string, args: Record<string, unknown>) => h!.runTool(h!.runtime.businessSessionId(), name, args)
  const decides = /its worker decides whether it belongs there/
  /** The remote job an open ticket runs now. */
  const jobOf = (ticketId: string) => h!.runtime.store.tickets.get(ticketId)!.assignments.at(-1)!.delegation!.job_id
  /** The prompt the ticket's job last received. */
  const lastPrompt = (ticketId: string) => h!.a2a.job(jobOf(ticketId)).prompts.at(-1)!
  /** A person sends the trigger to Eval from the panel, which takes it away from the tickets that decided it. */
  const requeue = async (id: string) => {
    expect(await h!.api('POST', `triggers/${encodeURIComponent(id)}/requeue`)).toMatchObject({ status: 200, body: { queued: true } })
    await h!.runtime.pump(); await h!.runtime.idle()
  }
  // A guest's follow-up reaches the remote job but stays inferred, so its stop does not stop the work; the main Session
  // cannot route or requeue it while the ticket decides it.
  const guest = await settle('4', '别做了', 'ou_guest')
  expect(lastPrompt(ticket.id)).toContain('别做了')
  expect(await h!.route({ kind: 'stop', ticket_id: ticket.id, trigger_id: guest })).toMatchObject({ decision: 'ignore' })
  await expect(h!.route({ kind: 'accept', trigger_id: guest, title: 'More', worktree_name: 'more', acknowledgement: 'ok' }))
    .rejects.toThrow(decides)
  await expect(alice('orchestrator_trigger_requeue', { trigger_id: guest })).rejects.toThrow(decides)
  // A person may still send it to Eval from the panel.
  await requeue(guest)
  expect(h.candidates()).toContain(guest)
  // Alice's follow-ups carry her authority once a person sends them to Eval: one goes to the other ticket, one becomes new work.
  const attach = await settle('5', '这个其实是另一件事的')
  expect(lastPrompt(ticket.id)).toContain('这个其实是另一件事的')
  await expect(h!.route({ kind: 'attach', ticket_id: other.ticket.id, trigger_id: attach })).rejects.toThrow(decides)
  await requeue(attach)
  expect(await h!.route({ kind: 'attach', ticket_id: other.ticket.id, trigger_id: attach }))
    .toMatchObject({ ticket: expect.objectContaining({ ticket_id: other.ticket.id }) })
  // The attach subscribed the other ticket to this thread, so its job receives the next message too; it is new work once a
  // person sends it to Eval.
  const work = await settle('6', '另外把导出按钮也加上')
  expect([lastPrompt(ticket.id), lastPrompt(other.ticket.id)]).toEqual([expect.stringContaining('另外把导出按钮也加上'),
    expect.stringContaining('另外把导出按钮也加上')])
  const request = { trigger_id: work, title: '导出按钮', worktree_name: 'export', acknowledgement: '收到，加导出按钮。' }
  await expect(h!.route({ kind: 'accept', ...request })).rejects.toThrow(decides)
  await requeue(work)
  const accepted = await h!.route({ kind: 'accept', ...request })
  expect(h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!.mandate).toMatchObject({ strength: 'explicit' })
  // A stop on a person's request needs no hand-back: it ends the ticket and cancels its remote job.
  const stop = await settle('7', '先停一下')
  expect(await h!.route({ kind: 'stop', ticket_id: ticket.id, trigger_id: stop })).toMatchObject({ decision: 'stop' })
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
  expect(h.a2a.cancels.at(-1)).toMatchObject({ jobId: jobOf(ticket.id) })
  // A stopped ticket takes no new work: a later message on the thread reaches only the tickets still open there.
  const oneJob = h.a2a.job(jobOf(ticket.id))
  const prompts = oneJob.prompts.length
  const resumes = h.a2a.continues.length
  const workTicket = (accepted.ticket as { ticket_id: string }).ticket_id
  await settle('8', '再补一句')
  expect(oneJob.prompts).toHaveLength(prompts)
  expect(h.a2a.continues.slice(resumes).map(item => item.jobId)).toHaveLength(2)
  expect(h.a2a.continues.slice(resumes).map(item => item.jobId))
    .toEqual(expect.arrayContaining([jobOf(other.ticket.id), jobOf(workTicket)]))
})

/**
 * Count main-session model turns triggered by steers: each steer while idle starts a new turn,
 * whereas all steers arriving while running batch into the next step.
 */
function modelCalls(host: Host) {
  const alice = host.agents.get(host.runtime.businessSessionId())!
  const seen: string[] = []
  const steer = alice.steer.getMockImplementation() as (message: unknown) => void
  alice.steer.mockImplementation((message: unknown) => { seen.push(alice.status); steer(message) })
  return () => seen.filter(status => status === 'idle').length + (seen.includes('running') ? 1 : 0)
}

it('costs the main Session one model call for a burst of follow-ups while it works, and two while it idles', async () => {
  for (const busy of [true, false]) {
    h = await startRuntime()
    await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
    const alice = h.agents.get(h.runtime.businessSessionId())!
    alice.status = busy ? 'running' : 'idle'
    h.deliveries.mockClear()
    const calls = modelCalls(h)
    for (const id of ['2', '3', '4', '5', '6']) h.runtime.receive(followup(id, `第 ${id} 条补充`, { sender_id: 'ou_guest' }))
    await h.runtime.idle()
    expect([notices(h).length, h.candidates().length, calls()]).toEqual([5, 0, busy ? 1 : 2])
    await h.stop(); h = undefined
  }
})

it('keeps a follow-up\'s notice in the effect queue until the main Session takes it, and sends it once', async () => {
  h = await startRuntime()
  await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.deliveries.mockClear()
  h.agents.get(h.runtime.businessSessionId())!.steer.mockImplementationOnce(() => { throw new Error('session gone') })
  const message = followup('2', '补充一点')
  h.runtime.receive(message)
  await h.runtime.idle()
  // The notice is stored with the intake's transaction, keyed by its Trigger, and a duplicate message adds nothing.
  expect(h.runtime.store.db.prepare("SELECT key FROM effect WHERE kind = 'relay'").all()).toEqual([{ key: `followup:${message.id}` }])
  expect(h.runtime.receive(followup('2', '补充一点'))).toBe('duplicate')
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 2000 })
  try { await h.runtime.pump(); await h.runtime.idle() } finally { vi.useRealTimers() }
  expect(notices(h).map(item => item.trigger_id)).toEqual([message.id])
  expect(h.runtime.effects.pending('relay')).toBe(false)
})

it('notes a ticket for its remote job, which the executor continues with the note', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  h.deliveries.mockClear()
  await afterAssignmentStart()
  expect(await h.runTool(h.runtime.businessSessionId(), 'orchestrator_ticket_note', { ticket_id: ticket.id, text: 'Ticket B renamed the setting.' }))
    .toMatchObject({ reason: 'Noted for the worker' })
  await h.runtime.idle()
  // A note is context for the ticket's job alone, so it wakes nobody and steers no notice into Alice's Session.
  expect(h.a2a.continues.at(-1)!.input.prompt).toContain('Note from the orchestrator, for context only: Ticket B renamed the setting.')
  expect(h.relays(h.runtime.businessSessionId())).toEqual([])
})

it('takes the message a follow-up answers from its Source kind, whichever kind it is', async () => {
  h = await startRuntime()
  const parent = feishu('1', 'the earlier message')
  h.runtime.store.triggers.save(parent)
  const reply = { ...feishu('2', 'a reply'), source: 'other' }
  expect(repliedTo({ store: h.runtime.store, sources: { repliesTo: trigger => trigger.id === reply.id ? parent.id : undefined } },
    reply)).toEqual(parent)
  expect(repliedTo({ store: h.runtime.store, sources: { repliesTo: () => undefined } }, reply)).toBeUndefined()
  expect(repliedTo(h.runtime, followup('3', 'yes', { parent_id: 'om_1' }))).toEqual(parent)
})

it('tells the main Session of a follow-up to an ended ticket once the ticket resumes, and not when it cannot', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const job = h.a2a.latest().jobId
  // An accepted result ends the ticket.
  await h.complete()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeDefined()
  // While processing is paused the message waits for the ticket, which has not resumed: the main Session hears nothing yet.
  await h.runtime.settings.pause(true, 'panel')
  h.deliveries.mockClear()
  const message = followup('2', '再改一下标题')
  h.runtime.receive(message); await h.runtime.idle()
  expect(notices(h)).toEqual([])
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeDefined()
  expect(h.a2a.submits).toHaveLength(1)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  // The resumed ticket opens a new job that names the completed one it replaces, with the resumed marker and the message.
  expect(h.a2a.continues).toHaveLength(0)
  const submit = h.a2a.submits.at(-1)!
  expect(submit.replacesJobRef).toEqual({ sourceId: ticket.id, jobId: job })
  expect(submit.input.prompt).toContain('再改一下标题')
  expect(submit.input.prompt).toContain(inputMessage({ id: 'r', kind: 'resumed', triggerId: message.id, at: message.at })!)
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)).toMatchObject({ state: 'running', executor: 'a2a',
    delegation: expect.objectContaining({ job_id: h.a2a.latest().jobId }) })
  expect(notices(h)).toEqual([expect.objectContaining({ trigger_id: message.id, delivered_to: [expect.objectContaining({ ticket_id: ticket.id })] })])
})

it('tells the main Session nothing of a message it attached to an ended ticket, which resumes for it', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const job = h.a2a.latest().jobId
  // A canceled job is a dropped report, which ends the ticket.
  await h.remote(undefined, { status: 'canceled' })
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ outcome: 'dropped' })
  const request = feishu('40', '@bot 上次那个改动还要改一下', { root_id: undefined })
  h.runtime.receive(request); await h.runtime.idle()
  await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: request.id })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  // A canceled job is never continued: the resumed ticket opens a job that names the one it replaces.
  expect(h.a2a.submits.at(-1)!.replacesJobRef).toEqual({ sourceId: ticket.id, jobId: job })
  expect(notices(h)).toEqual([])
})

it('tells the main Session of a follow-up an earlier version queued for Eval, when the queue lets it go', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const message = followup('2', '顺便看看日志')
  h.deliveries.mockClear()
  // An earlier version delivered the follow-up to the ticket, queued it for Eval as well, and told the main Session nothing.
  h.runtime.store.atomic(() => {
    h!.runtime.store.triggers.save(message)
    h!.runtime.store.triggers.saveDisposition(message.id, { fanout: [ticket.id], at: message.at })
    h!.runtime.store.threads.save({ ...h!.runtime.store.threads.get(THREAD)!, pending: [message.id] })
  })
  await h.runtime.pump(); await h.runtime.idle()
  expect(h.runtime.store.threads.get(THREAD)).toMatchObject({ pending: [] })
  expect(notices(h)).toEqual([expect.objectContaining({ trigger_id: message.id, delivered_to: [expect.objectContaining({ ticket_id: ticket.id })] })])
})

it('shows a candidate\'s message as its workers would read it, with the message it answers', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const long = `另外，${'导出按钮的文案也需要改。'.repeat(60)}`
  const reply = followup('2', long, { parent_id: 'om_1' })
  h.runtime.receive(reply); await h.runtime.idle()
  // A person sends the delivered follow-up to Eval from the panel, where its candidate carries the message as they wrote it.
  expect(await h.api('POST', `triggers/${encodeURIComponent(reply.id)}/requeue`)).toMatchObject({ status: 200, body: { queued: true } })
  await h.runtime.pump(); await h.runtime.idle()
  const card = h.relays(h.runtime.businessSessionId()).find(item => item.kind === 'candidate' && item.trigger_id === reply.id)!
  expect(card).toMatchObject({ from: 'ou_alice', text: long.slice(0, 600) + '…', chars: long.length, read: `trigger/${reply.id}`,
    replies_to: { trigger_id: ticket.origin.triggerId, preview: '@bot 修一下回归' } })
  expect(card).not.toHaveProperty('triggers')
})

it('keeps a listed member\'s request on a ticket\'s thread to that ticket, so it is not done twice', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下设置页保存按钮的文案'))
  h.deliveries.mockClear()
  // The benchmark's case: an addressed request from a listed member on the ticket's own thread.
  const request = followup('2', '@bot [W1-a] 概览页的保存按钮也按同样方式改一下', { mentions: [{ id: 'ou_bot' }] })
  await afterAssignmentStart()
  h.runtime.receive(request); await h.runtime.idle()
  // The ticket's remote job has it and decides; the main Session hears of it and cannot open a second ticket for it.
  expect(h.a2a.continues.at(-1)!.input.prompt).toContain('概览页的保存按钮也按同样方式改一下')
  expect(notices(h)).toEqual([expect.objectContaining({ trigger_id: request.id,
    note: expect.stringContaining('orchestrator_route kind stop') })])
  await expect(h.route({ kind: 'accept', trigger_id: request.id, title: '概览页按钮',
    worktree_name: 'overview-button', acknowledgement: '收到。' })).rejects.toThrow(/its worker decides whether it belongs there/)
  expect(h.runtime.store.tickets.list().map(item => item.id)).toEqual([ticket.id])
  expect(h.candidates()).toEqual([])
})

it('leaves a follow-up to its ticket\'s worker after the main Session drops the subscriptions of its thread', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const request = followup('2', '@bot 另外把导出按钮也加上', { mentions: [{ id: 'ou_bot' }] })
  h.runtime.receive(request); await h.runtime.idle()
  const alice = (name: string, args: Record<string, unknown>) => h!.runTool(h!.runtime.businessSessionId(), name, args)
  expect(await alice('orchestrator_thread_unsubscribe', { thread: THREAD })).toEqual({ removed: true, thread: THREAD })
  // The worker has the message and still decides it, so the main Session cannot open a second ticket for it.
  await expect(h!.route({ kind: 'accept', trigger_id: request.id, title: '导出按钮', worktree_name: 'export',
    acknowledgement: '收到，加导出按钮。' })).rejects.toThrow(/its worker decides whether it belongs there/)
  expect(h.runtime.store.tickets.list().map(item => item.id)).toEqual([ticket.id])
})

it('tells a resumed ticket\'s input what resuming it means', async () => {
  const resumed = inputMessage({ id: 'r', kind: 'resumed', triggerId: 't', at: '' })!
  expect(resumed).toContain('This ticket ended earlier')
  expect(resumed).toContain('under the same mandate')
  expect(resumed).toContain('hand it back with a one-sentence reason')
})
