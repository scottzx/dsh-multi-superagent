/**
 * The A2A cutover, end to end: every new Assignment is pinned to `A2AExecutor`, an external Eval Ticket carries its full
 * Trigger and an inferred Mandate's limits into the remote prompt, a missing target fails closed, and a Ticket executed by
 * the retired local executor still renders read-only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, runningAssignment, type Policy, type Ticket } from '../src/core/index.ts'
import { A2AExecutor, type A2AExecutorHost } from '../src/executor/a2a.ts'
import { mandateInstructions, workerSessionId } from '../src/executor/messages.ts'
import { ticketDetail, ticketList } from '../src/app/views/tickets.ts'
import { ticketSummary } from '../src/app/views/records.ts'
import type { Store } from '../src/app/store.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'

const at = '2026-06-01T00:00:00.000Z'
const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

/**
 * An Engine whose Executor is the real `A2AExecutor` over an in-memory gateway: what `Runtime` wires, without a DSH host.
 * The effect handlers the executor registers are captured so a launch runs when the test says so.
 */
function harness(options: { defaultTargetId?: string; formatInput?: (ticket: Ticket, inputId: string) => Promise<string | undefined> } = {}) {
  const repo = new MemoryRepositories()
  const gateway = fakeGateway()
  const handlers = new Map<string, (payload: { ticketId: string; assignmentId: string }) => Promise<void>>()
  let engine!: Engine
  const host: A2AExecutorHost = {
    get engine() { return engine }, store: { tickets: repo.tickets, afterCommit: action => { action() } },
    effects: { enqueue: vi.fn(), handle: (kind: string, run: never) => { handlers.set(kind, run) } } as unknown as A2AExecutorHost['effects'],
    gateway: gateway.client, paused: () => false, closing: () => false,
    ...options.formatInput ? { formatInput: options.formatInput } : {},
    superagent: id => { const directory = repo.team.superagents.get(id)?.directory; return directory ? { directory } : undefined },
    originSessionId: ticket => ticket.mandate.basis.via === 'team' && ticket.mandate.basis.delegator
      ? `superagent-${ticket.mandate.basis.delegator}` : 'master',
    ...options.defaultTargetId === undefined ? {} : { defaultTargetId: options.defaultTargetId },
  }
  const a2a = new A2AExecutor(host)
  engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor: { request: vi.fn() }, executor: a2a,
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
  /** Run the `a2a-launch` the executor queued for `ticketId`'s latest Assignment. */
  const launch = async (ticketId: string) => {
    const ticket = repo.tickets.get(ticketId)!
    await handlers.get('a2a-launch')!({ ticketId, assignmentId: ticket.assignments.at(-1)!.id })
    return repo.tickets.get(ticketId)!
  }
  return { repo, engine, a2a, gateway, launch }
}

/** A tiny gateway: one job id per submit, snapshots the test reads back as `queued`. */
function fakeGateway() {
  const submits: { targetId: string; input: { prompt: string; cwd?: string; roleId?: string } }[] = []
  const cancels: { originSessionId: string; jobId: string }[] = []
  const continues: { originSessionId: string; jobId: string; input: { prompt: string } }[] = []
  let created = 0
  return {
    submits, cancels, continues,
    client: {
      async execution_submit(request: { targetId: string; input: { prompt: string; cwd?: string; roleId?: string } }) {
        submits.push(request)
        const jobId = `job-${++created}`
        return { jobId, attemptId: `attempt-${created}`, sessionId: `remote-${created}`, submissionUnknown: false, snapshot: { status: 'queued' as const } }
      },
      async execution_continue(request: { originSessionId: string; jobId: string; input: { prompt: string } }) {
        continues.push(request)
        return { jobId: request.jobId, submissionUnknown: false, snapshot: { status: 'queued' as const } }
      },
      async execution_get(request: { jobId: string }) {
        return { jobId: request.jobId, submissionUnknown: false, snapshot: { status: 'queued' as const } }
      },
      async execution_cancel(request: { originSessionId: string; jobId: string }) { cancels.push(request) },
    },
  }
}

/** A persisted team-mandate Ticket, as an older deployment or 1ACP-owned task handoff may supply. */
function delegatedTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 't-team', title: 'Add the filter', decisionId: '', channels: [],
    mandate: { strength: 'explicit', policyVersion: 'v', actor: { source: 'team', id: 'lead' }, scope: 'Add the filter',
      basis: { via: 'team', team: 'g', task: 'direct:pm', lead: { source: 'team', id: 'lead' }, delegator: 'pm', direct: true } },
    assignments: [{ id: 'a1', state: 'pending', executor: 'a2a', createdAt: at }],
    inputs: [{ id: 'i1', kind: 'text', text: 'Add the filter', at }], undelivered: ['i1'],
    createdAt: at, updatedAt: at, origin: { triggerId: '', triggerIds: [] }, ...overrides,
  }
}

describe('the A2A-only execution layer', () => {
  it('runs a plain team delegation on the A2A executor and freezes executor "a2a" on the Assignment', async () => {
    const h = harness({ defaultTargetId: 'test:a2a-target' })
    h.engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    // The delegator configures no ACP role and the delegation names no `a2a` spec: it is still A2A work.
    h.engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', directory: '/srv/pm', createdAt: '' })
    h.engine.addTeam({ id: 'g', name: 'Group', kind: 'group', memberIds: ['lead', 'pm'], leadId: 'lead', createdAt: '' })
    const value = delegatedTicket({ title: 'Add the roster filter', inputs: [{ id: 'i1', kind: 'text', text: 'Add the roster filter\nOutputs: src/client/roster.tsx', at }] })
    h.repo.tickets.save(value)
    const ticketId = value.id
    const pending = h.repo.tickets.get(ticketId)!
    // Pinned at start, before any gateway call: the Assignment can never move to another executor.
    expect(pending.assignments[0]).toMatchObject({ state: 'pending', executor: 'a2a' })
    expect(pending.mandate.basis.via === 'team' && pending.mandate.basis.a2a).toBeUndefined()
    const running = await h.launch(ticketId)
    expect(running.assignments[0]).toMatchObject({ state: 'running', executor: 'a2a', delegation: { job_id: 'job-1' } })
    const submitted = h.gateway.submits.at(-1)!
    expect(submitted.targetId).toBe('test:a2a-target')
    expect(submitted.input.prompt).toContain('Add the roster filter')
    expect(submitted.input.prompt).toContain('src/client/roster.tsx')
    // The delegator's own project directory travels as cwd; it is absolute, and never a repository slug.
    expect(submitted.input.cwd).toBe('/srv/pm')
    expect(submitted.input.roleId).toBeUndefined()
  })

  it('keeps the accepted request in the prompt when another Input waits for the launch', async () => {
    const h = harness({ defaultTargetId: 'test:a2a-target',
      // The host renders a Trigger as its own text, as `Runtime.formatInput` does.
      formatInput: async (_ticket, inputId) => inputId === 'origin' ? 'please fix the subtitle' : inputId === 'i-late' ? 'also the title' : undefined })
    h.repo.tickets.save({
      id: 't-late', title: 'Fix the copy', decisionId: '', channels: [],
      mandate: { strength: 'explicit', policyVersion: 'v', actor: { source: 'feishu', id: 'ou_alice' }, scope: 'Fix the copy', basis: { via: 'listed' } },
      assignments: [{ id: 'a1', state: 'pending', createdAt: at }],
      inputs: [{ id: 'i-late', kind: 'text', text: 'also the title', at }], undelivered: ['i-late'],
      createdAt: at, updatedAt: at, origin: { triggerId: 'origin', triggerIds: ['origin'] },
    } as Ticket)
    await h.launch('t-late')
    const prompt = h.gateway.submits.at(-1)!.input.prompt
    // A follow-up that arrives while the launch is queued joins the request; it does not replace it.
    expect(prompt).toContain('please fix the subtitle')
    expect(prompt).toContain('also the title')
  })

  it('continues the failed job it retries, and does not cancel the work the retry asks for', async () => {
    const h = harness({ defaultTargetId: 'test:a2a-target' })
    h.engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    h.engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
    h.engine.addTeam({ id: 'g', name: 'Group', kind: 'group', memberIds: ['lead', 'pm'], leadId: 'lead', createdAt: '' })
    const value = delegatedTicket()
    h.repo.tickets.save(value)
    const ticketId = value.id
    await h.launch(ticketId)
    // The remote job fails; a person retries the Ticket.
    h.engine.report(ticketId, { state: 'failed', summary: 'remote failed' })
    h.engine.retryTicket(ticketId)
    const retried = h.repo.tickets.get(ticketId)!
    expect(retried.assignments.at(-1)).toMatchObject({ state: 'pending', executor: 'a2a' })
    await h.launch(ticketId)
    // The retried Assignment continues the same job, so `stop(..., 'retried')` must not cancel it.
    expect(h.gateway.cancels).toEqual([])
    expect(h.gateway.continues.at(-1)).toMatchObject({ jobId: 'job-1' })
  })

  it('fails closed when neither the delegation nor the host names an A2A target', async () => {
    const h = harness()
    h.engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    h.engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
    h.engine.addTeam({ id: 'g', name: 'Group', kind: 'group', memberIds: ['lead', 'pm'], leadId: 'lead', createdAt: '' })
    const value = delegatedTicket()
    h.repo.tickets.save(value)
    const ticketId = value.id
    const failed = await h.launch(ticketId)
    expect(h.gateway.submits).toEqual([])
    expect(failed.assignments[0]!.report).toMatchObject({ state: 'failed' })
    expect(failed.assignments[0]!.report!.summary).toContain('target_id')
    expect(failed.assignments[0]!.report!.summary).toContain('DSH_A2A_TARGET_ID')
  })
})

describe('an external Eval Ticket on the A2A executor', () => {
  const hosts: Host[] = []
  afterEach(async () => { for (const host of hosts.splice(0)) await host.stop() })

  /** Start the fixture and let an unlisted sender in the listened chat start inferred work under the `copy` rule. */
  async function inferredRuntime() {
    const host = await startRuntime()
    hosts.push(host)
    // Registering a Source kind schedules a Policy sync; let it land before the block above it is written.
    await host.runtime.idle()
    const open = () => {
      const settings = host.runtime.store.settings()
      host.runtime.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: { ...settings.policy.sources,
        feishu: { ...settings.policy.sources.feishu ?? { allowed: [] }, admission: { [CHAT]: { unlistedAddressed: 'inferred' } } } } } })
    }
    open()
    await host.runtime.idle()
    // A sync that started before may still replace the block; the last write wins.
    open()
    expect(host.runtime.store.settings().policy.sources.feishu?.admission?.[CHAT]).toEqual({ unlistedAddressed: 'inferred' })
    return host
  }

  it('submits the full Trigger, its source link and the inferred limits, and never a repository slug as cwd', async () => {
    const h = await inferredRuntime()
    const trigger = feishu('30', '把副标题改成“浏览网页”', { sender_id: 'ou_guest' })
    h.runtime.receive(trigger)
    await h.runtime.idle()
    // The Feishu reader answers the Trigger's own message when the assessment reads it.
    vi.spyOn((await import('../src/infra/commands.ts')).Commands.prototype, 'lark').mockResolvedValue({ items: [{ message_id: 'om_30', chat_id: CHAT }] })
    await h.runTool(h.runtime.businessSessionId(), 'orchestrator_eval', { trigger_id: trigger.id })
    const accepted = await h.runTool(h.runtime.businessSessionId(), 'orchestrator_eval_decide', {
      trigger_id: trigger.id, decision: 'accept', title: '文案修订', worktree_name: 'copy-fix', scope: '改副标题', reason: 'explicit copy change',
      intent_evidence: 'quoted', acknowledgement: '收到，把副标题改成“浏览网页”。',
      rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'copy change' }, { rule_id: 'visual', matched: false, reason: 'not visual' }],
      direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'the message names the replacement' },
    })
    // The launch is an effect of its own; let the queue finish it before reading the Ticket.
    await h.runtime.effects.idle()
    const ticket = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!
    expect(ticket.mandate.strength).toBe('inferred')
    // No local worktree is prepared for a remote job.
    expect(ticket.execution).toBeUndefined()
    expect(runningAssignment(ticket)).toMatchObject({ executor: 'a2a' })
    const submitted = h.a2a.submits.at(-1)!
    // The request itself, not only a short note: full text, the source message, and the link a reader follows.
    expect(submitted.input.prompt).toContain('把副标题改成“浏览网页”')
    expect(submitted.input.prompt).toContain(trigger.id)
    expect(submitted.input.prompt).toContain(`feishu/${trigger.id}/message`)
    // An inferred Mandate carries its limits into the delegation.
    expect(submitted.input.prompt).toContain(mandateInstructions({ strength: 'inferred' }))
    // No project directory is named, so no cwd travels: the target uses its own workspace. Never a repository slug, and
    // never the orchestrator's state directory, which holds its database and locks.
    expect(submitted.input.cwd).toBeUndefined()
    expect(submitted.input.roleId).toBeUndefined()
    // A remote result reaches Alice (the business root), which is what a person talks to.
    await h.complete()
    expect(h.relays(h.runtime.businessSessionId()).some(item => item.kind === 'worker_report' && item.state === 'ready')).toBe(true)
  }, 15_000)
})

describe('a Ticket executed before the A2A cutover', () => {
  const hosts: Host[] = []
  afterEach(async () => { for (const host of hosts.splice(0)) await host.stop() })

  /**
   * A stored Ticket whose one Assignment is one the retired local executor ran: `executor: 'dsh'`, or absent, which is the
   * same historical Assignment.
   */
  const historical = (overrides: Partial<Ticket> = {}): ((store: Store) => void) => (store: Store): void => {
    const mandate: Ticket['mandate'] = { strength: 'explicit', policyVersion: 'v', actor: { source: 'team', id: 'lead' }, scope: 'Old work',
      basis: { via: 'team', team: 'dev', task: 'task-old', lead: { source: 'team', id: 'lead' }, delegator: 'lead' } }
    store.tickets.save({ id: 't-historical', title: 'Old local work', decisionId: '', mandate, channels: [],
      assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'dsh' }],
      inputs: [{ id: 'i1', kind: 'text', text: 'old request', at }], undelivered: [],
      createdAt: at, updatedAt: at, origin: { triggerId: '', triggerIds: [] }, ...overrides } as Ticket)
  }

  it('unlocks a running historical dsh Assignment at startup instead of leaving its Ticket working forever', async () => {
    const h = await startRuntime(historical())
    hosts.push(h)
    // `resume` interrupts the local Assignment, which restarts the Ticket as a new A2A Assignment carrying a recovery note:
    // the Ticket is retryable again, rather than `working` with a job_id no gateway knows.
    await h.runtime.idle()
    const unlocked = h.runtime.store.tickets.get('t-historical')!
    expect(unlocked.assignments[0]).toMatchObject({ id: 'a1', state: 'ended', endedReason: 'hostRestarted', executor: 'dsh' })
    expect(unlocked.assignments).toHaveLength(2)
    expect(unlocked.assignments[1]).toMatchObject({ state: 'running', executor: 'a2a', delegation: { job_id: expect.any(String) } })
    expect(h.a2a.submits).toHaveLength(1)
    expect(h.a2a.submits[0]!.input.prompt).toContain('The host restarted during this ticket')
    // The retired executor's work is never read or cancelled through the gateway: only the new Assignment is launched.
    expect(h.a2a.gets).toEqual([])
    expect(h.a2a.cancels).toEqual([])
  })

  it('does not launch a historical dsh Assignment that is only pending', async () => {
    const h = await startRuntime(historical({ assignments: [{ id: 'a1', state: 'pending', createdAt: at, executor: 'dsh' }] }))
    hosts.push(h)
    // A stale pending Assignment is not thrown onto the only executor at startup, which now runs remote work only.
    expect(h.runtime.store.tickets.get('t-historical')!.assignments[0]).toMatchObject({ state: 'pending', executor: 'dsh' })
    expect(h.a2a.submits).toEqual([])
  })

  it('renders a historical dsh Ticket read-only in the tickets and records views', async () => {
    const h = await startRuntime(historical({ assignments: [{ id: 'a1', state: 'ended', endedReason: 'completed', createdAt: at,
      startedAt: at, endedAt: at, executor: 'dsh' }], ended: { at, by: 'executor', outcome: 'completed' } }))
    hosts.push(h)
    expect(h.a2a.submits).toEqual([])
    const host = { store: h.runtime.store, sources: h.runtime.sources, links: h.runtime.links() }
    const detail = ticketDetail(host, 't-historical')!
    expect(detail.assignments[0]).toMatchObject({ id: 'a1', executor: 'dsh', ref: workerSessionId('t-historical') })
    expect(ticketList(host, 'ended', 0, 10, { executor: 'dsh' }).items.map(item => item.id)).toEqual(['t-historical'])
    expect(ticketList(host, 'ended', 0, 10, { executor: 'a2a' }).items).toEqual([])
    // The records view names the historical worker Session instead of failing on a Session that no longer exists.
    expect(ticketSummary(h.runtime.store.tickets.get('t-historical')!)).toMatchObject({ id: 't-historical', sessionId: workerSessionId('t-historical') })
  })
})
