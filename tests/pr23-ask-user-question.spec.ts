/**
 * PR 23 P0.5 §5.4: `ask_user_question` first-class escalation, the Coach human-only fence, and the `:3082` trusted
 * dual-entry answer relay. Covers the sanitizer, the `Ticket.attention` blind-spot fix, bidirectional dismissal, the
 * Coach fence, the HTTP route's validation and anti-spoofing, the exact Workbench contract, and the PR 22 `attempt_id`
 * residual.
 */
import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, key, outcomeMatchesDelegation, ticketStage, type Assessor, type Executor, type PendingProcessRequest,
  type Policy, type Ticket } from '../src/core/index.ts'
import type { Store } from '../src/app/store.ts'
import { coachTools, type CoachGatewayPort } from '../src/app/tools/coach.ts'
import { A2AExecutor, createLoopbackGateway, gatewayRun, mapExecutionToReport, mirrorFrom, parsePendingProcessRequests,
  type A2AExecutorHost, type A2AGatewayClient, type GatewayRun, type WorkbenchAnswerRequest } from '../src/executor/a2a.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { ticketDelegation } from '../src/app/views/records.ts'
import { superagentList, teamDetail } from '../src/app/views/teams.ts'

const at = '2026-01-01T00:00:00.000Z'
const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

function world() {
  const repo = new MemoryRepositories()
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const outbox = { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor, executor, outbox })
  engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
  engine.addTeam({ id: 'g', name: 'g', kind: 'group', memberIds: ['lead', 'pm'], leadId: 'lead', createdAt: '' })
  return { repo, engine, outbox }
}
const signal = () => new AbortController().signal

describe('parsePendingProcessRequests', () => {
  const question = { id: 'q1', question: 'Pick a color', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue', description: 'cool' }] }

  it('reads the singular pendingProcessRequest 1acp emits, in both spellings', () => {
    const camel = parsePendingProcessRequests({ pendingProcessRequest: { requestId: 'prc-1', kind: 'question', prompt: 'Pick',
      questions: [question] } })
    expect(camel).toEqual([{ requestId: 'prc-1', kind: 'question', prompt: 'Pick',
      questions: [{ id: 'q1', question: 'Pick a color', header: 'Color', options: [{ label: 'Red' }, { label: 'Blue', description: 'cool' }] }] }])
    expect(parsePendingProcessRequests({ pending_process_request: { id: 'prc-2', kind: 'permission', summary: 'Run it' } }))
      .toEqual([{ requestId: 'prc-2', kind: 'permission', summary: 'Run it' }])
  })

  it('reads every array field, deduplicates by request id, and filters closed statuses', () => {
    const rows = parsePendingProcessRequests({ pending_requests: [
      { requestId: 'prc-1', kind: 'question', prompt: 'first' },
      { id: 'prc-1', kind: 'question', prompt: 'duplicate' },
      { requestId: 'prc-2', kind: 'permission', status: 'resolved' },
      { requestId: 'prc-3', kind: 'permission', status: 'rejected' },
      { requestId: 'prc-4', kind: 'plan', status: 'accepted' },
      { requestId: 'prc-5', kind: 'plan', status: 'canceled' },
      { requestId: 'prc-6', kind: 'plan', status: 'cancelled' },
      { requestId: 'prc-7', kind: 'plan', status: 'abandoned' },
      { requestId: 'prc-8', kind: 'question', status: 'already_decided' },
      { requestId: 'prc-9', kind: 'permission', status: 'pending' },
    ] })
    expect(rows?.map(row => row.requestId)).toEqual(['prc-1', 'prc-9'])
    expect(rows?.[0]?.prompt).toBe('first')
    for (const field of ['pendingRequests', 'pendingProcessRequests', 'requests', 'approvals', 'pending_approvals']) {
      expect(parsePendingProcessRequests({ [field]: [{ requestId: 'x', kind: 'question' }] })?.map(row => row.requestId), field).toEqual(['x'])
    }
  })

  it('preserves a child job and attempt, falling back to the caller only when the row omits them', () => {
    const multiHop = parsePendingProcessRequests({ pendingRequests: [
      { requestId: 'child', kind: 'question', source_job_id: 'child-job', attempt_id: 'attempt-2' },
      { requestId: 'parent', kind: 'permission' },
    ] }, 'parent-job', 'attempt-1')
    expect(multiHop?.[0]).toMatchObject({ requestId: 'child', sourceJobId: 'child-job', attemptId: 'attempt-2' })
    expect(multiHop?.[1]).toMatchObject({ requestId: 'parent', sourceJobId: 'parent-job', attemptId: 'attempt-1' })
  })

  it('distinguishes an explicit empty answer from a quiet poll', () => {
    // An array yielding no open item is an explicit "nothing pending".
    expect(parsePendingProcessRequests({ jobId: 'j', executionStatus: 'working', pendingRequests: [] })).toEqual([])
    expect(parsePendingProcessRequests({ jobId: 'j', executionStatus: 'working', pendingRequests: [{ requestId: 'x', kind: 'plan', status: 'resolved' }] }))
      .toEqual([])
    // A governance proposal is not a process request: the explicit list still confirms none is pending.
    expect(parsePendingProcessRequests({ jobId: 'j', executionStatus: 'working', approvals: [{ kind: 'eval_change', status: 'pending' }] }))
      .toEqual([])
    expect(parsePendingProcessRequests({ jobId: 'j', executionStatus: 'working', pendingProcessRequest: null })).toEqual([])
    expect(parsePendingProcessRequests({ jobId: 'j', executionStatus: 'working', pendingProcessRequestCount: 0 })).toEqual([])
    for (const status of ['completed', 'failed', 'canceled']) {
      expect(parsePendingProcessRequests({ jobId: 'j', executionStatus: status }), status).toEqual([])
    }
    // No signal at all on a live status is a quiet poll: keep what is stored.
    expect(parsePendingProcessRequests({ jobId: 'j', executionStatus: 'working' })).toBeUndefined()
    expect(parsePendingProcessRequests(null)).toBeUndefined()
    expect(parsePendingProcessRequests('nope')).toBeUndefined()
    // A positive count without details cannot clear, nor can it fabricate a request.
    expect(parsePendingProcessRequests({ jobId: 'j', executionStatus: 'working', pending_request_count: 2 })).toBeUndefined()
  })

  it('unwraps the result/data envelope, and reads through gatewayRun', () => {
    const nested = parsePendingProcessRequests({ result: { pendingProcessRequest: { requestId: 'r', kind: 'question' } } })
    expect(nested?.map(row => row.requestId)).toEqual(['r'])
    const envelope = parsePendingProcessRequests({ data: { pending_requests: [{ requestId: 'r2', kind: 'permission' }] } })
    expect(envelope?.map(row => row.requestId)).toEqual(['r2'])
    // `execution_process_requests` may answer with the rows themselves; an empty answer is explicit too.
    expect(parsePendingProcessRequests([{ requestId: 'r3', kind: 'question' }])?.map(row => row.requestId)).toEqual(['r3'])
    expect(parsePendingProcessRequests([])).toEqual([])
    const run = gatewayRun({ jobId: 'job-1', executionStatus: 'waiting_for_user',
      pendingProcessRequest: { requestId: 'prc-1', kind: 'question', source_job_id: 'child-1' } })
    expect(run.snapshot.pending_requests?.[0]).toMatchObject({ requestId: 'prc-1', kind: 'question', sourceJobId: 'child-1' })
  })

  it('lets a concrete request list win over an explicit zero count in the same payload', () => {
    // The list is the more specific signal: a stale `0` beside a real row must not throw the row away.
    expect(parsePendingProcessRequests({ pendingRequests: [{ requestId: 'prc-1', kind: 'question' }],
      pendingProcessRequestCount: 0 })).toMatchObject([{ requestId: 'prc-1', kind: 'question' }])
    expect(parsePendingProcessRequests({ jobId: 'j', executionStatus: 'working',
      pending_requests: [{ requestId: 'prc-2', kind: 'permission', prompt: 'Allow push?' }], pending_request_count: 0 }))
      .toMatchObject([{ requestId: 'prc-2', kind: 'permission' }])
    // A zero count with no row to read is still an explicit "nothing pending".
    expect(parsePendingProcessRequests({ pendingRequests: [], pendingProcessRequestCount: 0 })).toEqual([])
  })

  it('defaults a kind-less request that carries human-facing text to the human-only question', () => {
    expect(parsePendingProcessRequests({ pendingRequests: [{ requestId: 'prc-1', prompt: 'Which color?' }] })?.[0]?.kind)
      .toBe('question')
    expect(parsePendingProcessRequests({ pendingRequests: [{ requestId: 'prc-2', summary: 'Approve the plan' }] })?.[0]?.kind)
      .toBe('question')
    expect(parsePendingProcessRequests({ pendingRequests: [{ requestId: 'prc-3',
      questions: [{ id: 'q', question: 'Pick' }] }] })?.[0]?.kind).toBe('question')
    // Only a row that says nothing at all stays a permission, which a Coach may decide.
    expect(parsePendingProcessRequests({ pendingRequests: [{ requestId: 'prc-4' }] })?.[0]?.kind).toBe('permission')
  })

  it('caps requests, questions and options, and clips long strings', () => {
    const requests = Array.from({ length: 20 }, (_, index) => ({ requestId: `r${index}`, kind: 'permission' }))
    expect(parsePendingProcessRequests({ pendingRequests: requests })).toHaveLength(16)
    const many = parsePendingProcessRequests({ pendingRequests: [{ requestId: 'r', kind: 'question',
      questions: Array.from({ length: 20 }, (_, index) => ({ id: `q${index}`, question: 'Q',
        options: Array.from({ length: 20 }, (_, option) => ({ label: `o${option}` })) })) }] })
    expect(many?.[0]?.questions).toHaveLength(16)
    expect(many?.[0]?.questions?.[0]?.options).toHaveLength(16)
    const long = parsePendingProcessRequests({ pendingRequests: [{ requestId: 'r'.repeat(400), kind: 'question',
      prompt: 'p'.repeat(5000), questions: [{ id: 'q', question: 'q'.repeat(5000), header: 'h'.repeat(500),
        options: [{ label: 'l'.repeat(1000), description: 'd'.repeat(2000) }] }] }] })
    const row = long![0]!
    expect(Array.from(row.requestId)).toHaveLength(200)
    expect(Array.from(row.prompt!)).toHaveLength(2000)
    expect(Array.from(row.questions![0]!.question)).toHaveLength(1000)
    expect(Array.from(row.questions![0]!.header!)).toHaveLength(300)
    expect(Array.from(row.questions![0]!.options![0]!.label)).toHaveLength(300)
    expect(Array.from(row.questions![0]!.options![0]!.description!)).toHaveLength(500)
    expect(row.prompt!.endsWith('…')).toBe(true)
  })
})

describe('Ticket.attention blind-spot fix', () => {
  const question = { requestId: 'prc-1', kind: 'question' as const, prompt: 'Which color?',
    questions: [{ id: 'q1', question: 'Pick a color' }, { id: 'q2', question: 'Anything else?' }] }

  it('asks a person for a structured request on any status, with a crisp question', () => {
    expect(mapExecutionToReport({ status: 'waiting_for_user', pending_requests: [question] }))
      .toMatchObject({ state: 'waiting', question: 'Pick a color (+1 more)', mirrorOnly: false })
    expect(mapExecutionToReport({ status: 'running', pending_requests: [{ requestId: 'r', kind: 'permission', prompt: 'Allow push?' }] }))
      .toMatchObject({ state: 'waiting', question: 'Allow push?' })
    expect(mapExecutionToReport({ status: 'waiting_for_user', pending_requests: [{ requestId: 'r', kind: 'plan', summary: 'Approve plan' }] }))
      .toMatchObject({ state: 'waiting', question: 'Approve plan' })
  })

  it('asks a person for waiting_for_user with only a pending approval id', () => {
    const mapped = mapExecutionToReport({ status: 'waiting_for_user', pending_approval_id: 'prc-9' })
    expect(mapped.state).toBe('waiting')
    expect(mapped.question).toContain('prc-9')
    expect(mapped.mirrorOnly).toBe(false)
  })

  it('keeps a coach-only wait quiet and a cleared request as progress', () => {
    expect(mapExecutionToReport({ status: 'waiting_for_user', pending_requests: [] }))
      .toMatchObject({ state: 'waiting', mirrorOnly: false })
    // A `waiting_for_user` with no user action stays a coach wait: it asks no question but is not progress.
    expect(mapExecutionToReport({ status: 'waiting_for_user', pending_requests: [], pending_approval_id: null }))
      .toMatchObject({ state: 'waiting', mirrorOnly: false })
    expect(mapExecutionToReport({ status: 'running', pending_requests: [] }))
      .toMatchObject({ state: 'progress', mirrorOnly: true })
  })
})

function harness(gateway: A2AGatewayClient, outbox = { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }) {
  const repo = new MemoryRepositories()
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, outbox })
  const host: A2AExecutorHost = {
    engine, store: { tickets: repo.tickets, afterCommit: action => { action() } },
    effects: { enqueue: vi.fn(), handle: vi.fn() } as unknown as A2AExecutorHost['effects'], gateway,
    paused: () => false, closing: () => false, superagent: () => undefined, originSessionId: () => 'superagent-pm',
  }
  return { repo, engine, a2a: new A2AExecutor(host), outbox }
}
function runningTicket(over: Partial<Ticket> = {}): Ticket {
  return { id: 't1', title: 'Build', decisionId: '', channels: [],
    mandate: { strength: 'explicit', policyVersion: 'v', actor: { source: 'team', id: 'pm' }, scope: 'Build',
      basis: { via: 'team', team: 'g', task: 'direct:pm', lead: { source: 'team', id: 'lead' }, delegator: 'pm',
        a2a: { targetId: 'acp-1' } } },
    assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a',
      delegation: { job_id: 'job-1', attempt_id: 'attempt-1', lifecycle_mode: 'trial', status: 'running', updated_at: at } }],
    inputs: [], undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId: '', triggerIds: [] }, ...over }
}
const reconcile = (a2a: A2AExecutor, ticket: Ticket) =>
  (a2a as unknown as { reconcile: (ticket: Ticket, assignment: Ticket['assignments'][number]) => Promise<void> })
    .reconcile(ticket, ticket.assignments.at(-1)!)

describe('A2AExecutor pending requests', () => {
  const mirror = (status: string) => ({ job_id: 'job-1', attempt_id: 'attempt-1', status, lifecycle_mode: 'trial', updated_at: at })
  const asked = { jobId: 'job-1', attemptId: 'attempt-1', executionStatus: 'waiting_for_user',
    pendingProcessRequest: { requestId: 'prc-1', kind: 'question', source_job_id: 'child-1',
      questions: [{ id: 'q1', question: 'Pick a color', options: [{ label: 'Red' }, { label: 'Blue' }] }] },
    delegationMirror: mirror('waiting_for_user') }
  const answered = { jobId: 'job-1', attemptId: 'attempt-1', executionStatus: 'working', pendingRequests: [],
    delegationMirror: mirror('running') }

  it('stores the structured request beside a 100% pure L0 mirror and sets Ticket.attention', async () => {
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun(asked)) }
    const box = harness(gateway)
    const ticket = runningTicket()
    box.repo.tickets.save(ticket)
    await reconcile(box.a2a, ticket)
    const stored = box.repo.tickets.get('t1')!
    const assignment = stored.assignments[0]!
    expect(assignment.pendingRequests?.[0]).toMatchObject({ requestId: 'prc-1', kind: 'question', sourceJobId: 'child-1',
      attemptId: 'attempt-1' })
    expect(assignment.report?.state).toBe('waiting')
    expect(stored.attention?.question).toBe('Pick a color')
    expect(ticketStage(stored)).toEqual({ stage: 'person', action: 'answer' })
    const keys = Object.keys(assignment.delegation!)
    expect(keys.every(key => /^[a-z][a-z0-9_]*$/.test(key))).toBe(true)
    expect(keys).not.toContain('pendingRequests')
    expect(keys).not.toContain('pending_requests')
  })

  it('sets Ticket.attention for a waiting_for_user that carries only a pending approval id', async () => {
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun({ jobId: 'job-1', attemptId: 'attempt-1', executionStatus: 'waiting_for_user',
        pending_approval_id: 'prc-9', delegationMirror: { ...mirror('waiting_for_user'), pending_approval_id: 'prc-9' } })) }
    const box = harness(gateway)
    const ticket = runningTicket()
    box.repo.tickets.save(ticket)
    await reconcile(box.a2a, ticket)
    const stored = box.repo.tickets.get('t1')!
    expect(stored.assignments[0]!.report?.state).toBe('waiting')
    expect(stored.attention?.question).toContain('prc-9')
    expect(ticketStage(stored)).toEqual({ stage: 'person', action: 'answer' })
  })

  it('dismisses the card and attention when the Workbench answered first, returning the stage to working', async () => {
    let body: Record<string, unknown> = asked
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun(body)) }
    const box = harness(gateway)
    const ticket = runningTicket()
    box.repo.tickets.save(ticket)
    await reconcile(box.a2a, ticket)
    const attentionId = box.repo.tickets.get('t1')!.attention!.id
    const reports = vi.spyOn(box.engine, 'reportDetailed')
    body = answered
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    const stored = box.repo.tickets.get('t1')!
    expect(stored.assignments[0]!.pendingRequests).toBeUndefined()
    expect(stored.attention).toBeUndefined()
    expect(stored.assignments[0]!.report?.state).toBe('progress')
    expect(ticketStage(stored)).toEqual({ stage: 'working' })
    // The quiet reset does not emit a Report or spam the team chat, and the unsent attention reply is withdrawn.
    expect(reports).not.toHaveBeenCalled()
    expect(box.outbox.withdraw).toHaveBeenCalledWith(key('attention-reply', attentionId))
  })

  it('clears a previous attempt’s request when the job or attempt moves', async () => {
    let body: Record<string, unknown> = asked
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun(body)) }
    const box = harness(gateway)
    const ticket = runningTicket()
    box.repo.tickets.save(ticket)
    await reconcile(box.a2a, ticket)
    body = { jobId: 'job-1', attemptId: 'attempt-2', executionStatus: 'working',
      delegationMirror: { job_id: 'job-1', attempt_id: 'attempt-2', status: 'running', lifecycle_mode: 'trial', updated_at: at } }
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    const stored = box.repo.tickets.get('t1')!
    expect(stored.assignments[0]!.pendingRequests).toBeUndefined()
    expect(stored.attention).toBeUndefined()
    expect(stored.assignments[0]!.delegation).toMatchObject({ job_id: 'job-1', attempt_id: 'attempt-2' })
  })

  it('keeps the stored request through a quiet poll', async () => {
    let body: Record<string, unknown> = asked
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun(body)) }
    const box = harness(gateway)
    const ticket = runningTicket()
    box.repo.tickets.save(ticket)
    await reconcile(box.a2a, ticket)
    const writes = vi.spyOn(box.engine, 'assignmentDelegation')
    body = { jobId: 'job-1', attemptId: 'attempt-1', executionStatus: 'waiting_for_user',
      delegationMirror: mirror('waiting_for_user') }
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    expect(writes).not.toHaveBeenCalled()
    expect(box.repo.tickets.get('t1')!.assignments[0]!.pendingRequests?.[0]?.requestId).toBe('prc-1')
  })

  it('does not re-raise waiting over a local dismissal, so the next poll keeps the ticket working', async () => {
    let body: Record<string, unknown> = asked
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun(body)) }
    const box = harness(gateway)
    box.repo.tickets.save(runningTicket())
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    expect(ticketStage(box.repo.tickets.get('t1')!)).toEqual({ stage: 'person', action: 'answer' })
    // The person answers on this page: the request is gone, the report is progress and the stage is working.
    const answeredLocally = box.engine.resolveProcessRequest('t1', 'prc-1')
    expect(answeredLocally.assignments[0]!.report?.state).toBe('progress')
    expect(ticketStage(answeredLocally)).toEqual({ stage: 'working' })
    const reports = vi.spyOn(box.engine, 'reportDetailed')
    // The gateway has not resumed the job yet: still `waiting_for_user`, with an explicitly empty singular request.
    body = { jobId: 'job-1', attemptId: 'attempt-1', executionStatus: 'waiting_for_user', pendingProcessRequest: null,
      delegationMirror: mirror('waiting_for_user') }
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    const stored = box.repo.tickets.get('t1')!
    expect(stored.assignments[0]!.report?.state).toBe('progress')
    expect(stored.attention).toBeUndefined()
    expect(ticketStage(stored)).toEqual({ stage: 'working' })
    // The leftover `waiting` mapping is not re-reported: the dismissal stands and nothing is said twice.
    expect(reports).not.toHaveBeenCalled()
  })

  it('dismisses the card when the Workbench answered while the job is still waiting_for_user', async () => {
    let body: Record<string, unknown> = asked
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun(body)) }
    const box = harness(gateway)
    box.repo.tickets.save(runningTicket())
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    const attentionId = box.repo.tickets.get('t1')!.attention!.id
    const reports = vi.spyOn(box.engine, 'reportDetailed')
    // A person answered in the Workbench. The normal window before the gateway resumes the job still reports
    // `waiting_for_user`, which must not keep the stale banner up.
    body = { jobId: 'job-1', attemptId: 'attempt-1', executionStatus: 'waiting_for_user', pendingRequests: [],
      delegationMirror: mirror('waiting_for_user') }
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    const stored = box.repo.tickets.get('t1')!
    expect(stored.assignments[0]!.pendingRequests).toBeUndefined()
    expect(stored.attention).toBeUndefined()
    expect(stored.assignments[0]!.report?.state).toBe('progress')
    expect(ticketStage(stored)).toEqual({ stage: 'working' })
    expect(reports).not.toHaveBeenCalled()
    expect(box.outbox.withdraw).toHaveBeenCalledWith(key('attention-reply', attentionId))
  })
})

describe('Engine.resolveProcessRequest', () => {
  function askedWorld() {
    const outbox = { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }
    const box = harness({ execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun({ jobId: 'job-1', attemptId: 'attempt-1', executionStatus: 'waiting_for_user',
        pendingProcessRequest: { requestId: 'prc-1', kind: 'question', prompt: 'Which color?' },
        pending_approval_id: 'prc-1',
        delegationMirror: { job_id: 'job-1', attempt_id: 'attempt-1', status: 'waiting_for_user', pending_approval_id: 'prc-1',
          lifecycle_mode: 'trial', updated_at: at } })) }, outbox)
    const ticket = runningTicket()
    box.repo.tickets.save(ticket)
    return { box, ticket, outbox }
  }

  it('removes the request, dismisses a matching approval id, and returns the stage to working', async () => {
    const { box, ticket, outbox } = askedWorld()
    await reconcile(box.a2a, ticket)
    const before = box.repo.tickets.get('t1')!
    expect(before.attention?.question).toBe('Which color?')
    expect(before.assignments[0]!.delegation?.pending_approval_id).toBe('prc-1')
    const updated = box.engine.resolveProcessRequest('t1', 'prc-1')
    expect(updated.assignments[0]!.pendingRequests).toBeUndefined()
    expect(updated.assignments[0]!.delegation?.pending_approval_id).toBeUndefined()
    expect(updated.attention).toBeUndefined()
    expect(updated.assignments[0]!.report?.state).toBe('progress')
    expect(ticketStage(updated)).toEqual({ stage: 'working' })
    expect(outbox.withdraw).toHaveBeenCalledTimes(1)
  })

  it('preserves a request when another one is still pending', async () => {
    const { box, ticket } = askedWorld()
    await reconcile(box.a2a, ticket)
    const stored = box.repo.tickets.get('t1')!
    stored.assignments[0]!.pendingRequests = [
      { requestId: 'prc-1', kind: 'question', prompt: 'one' },
      { requestId: 'prc-2', kind: 'permission', prompt: 'two' },
    ]
    box.repo.tickets.save(stored)
    const updated = box.engine.resolveProcessRequest('t1', 'prc-1')
    expect(updated.assignments[0]!.pendingRequests?.map(row => row.requestId)).toEqual(['prc-2'])
    expect(updated.attention?.question).toBe('Which color?')
  })

  it('is a no-op on an ended Ticket, leaving attention, report and delegation intact', async () => {
    const { box } = askedWorld()
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    const stored = box.repo.tickets.get('t1')!
    expect(stored.attention?.question).toBe('Which color?')
    box.repo.tickets.save({ ...stored, ended: { at, by: 'human', outcome: 'stopped' } })
    const updated = box.engine.resolveProcessRequest('t1', 'prc-1')
    expect(updated.ended).toMatchObject({ outcome: 'stopped' })
    expect(updated.attention?.question).toBe('Which color?')
    expect(updated.assignments[0]!.report?.state).toBe('waiting')
    expect(updated.assignments[0]!.pendingRequests?.map(row => row.requestId)).toEqual(['prc-1'])
    expect(updated.assignments[0]!.delegation?.pending_approval_id).toBe('prc-1')
  })

  it('is a no-op on an ended Assignment', async () => {
    const { box } = askedWorld()
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    const stored = box.repo.tickets.get('t1')!
    stored.assignments[0]!.state = 'ended'
    box.repo.tickets.save(stored)
    const updated = box.engine.resolveProcessRequest('t1', 'prc-1')
    expect(updated.assignments[0]!.report?.state).toBe('waiting')
    expect(updated.attention?.question).toBe('Which color?')
    expect(updated.assignments[0]!.pendingRequests?.map(row => row.requestId)).toEqual(['prc-1'])
  })

  it('resolves against the A2A assignment by default and the named one when given, never a different one', async () => {
    const { box } = askedWorld()
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    const stored = box.repo.tickets.get('t1')!
    // A local assignment after the A2A one must not become the target of the dismissal.
    stored.assignments.push({ id: 'a2', state: 'running', createdAt: at, startedAt: at, executor: 'dsh' })
    box.repo.tickets.save(stored)
    // Naming an assignment that does not carry the request resolves nothing at all.
    for (const id of ['a2', 'nope']) {
      const other = box.engine.resolveProcessRequest('t1', 'prc-1', id)
      expect(other.assignments.find(item => item.id === 'a1')!.pendingRequests?.map(row => row.requestId), id).toEqual(['prc-1'])
      expect(other.attention?.question, id).toBe('Which color?')
    }
    // A named A2A assignment is the one the `:3082` route authorized, so the same one is dismissed.
    const updated = box.engine.resolveProcessRequest('t1', 'prc-1', 'a1')
    expect(updated.assignments.find(item => item.id === 'a1')!.pendingRequests).toBeUndefined()
    expect(updated.assignments.find(item => item.id === 'a1')!.report?.state).toBe('progress')
    expect(updated.attention).toBeUndefined()
    // The default selector picks that same A2A assignment even when a later local one exists.
    const fresh = askedWorld()
    await reconcile(fresh.box.a2a, fresh.box.repo.tickets.get('t1')!)
    const withLocal = fresh.box.repo.tickets.get('t1')!
    withLocal.assignments.push({ id: 'a2', state: 'running', createdAt: at, startedAt: at, executor: 'dsh' })
    fresh.box.repo.tickets.save(withLocal)
    const picked = fresh.box.engine.resolveProcessRequest('t1', 'prc-1')
    expect(picked.assignments.find(item => item.id === 'a1')!.pendingRequests).toBeUndefined()
    expect(picked.assignments[0]!.report?.state).toBe('progress')
  })

  it('keeps a Coach-escalated blocked attention and report when a process request resolves', async () => {
    const { box, outbox } = askedWorld()
    await reconcile(box.a2a, box.repo.tickets.get('t1')!)
    // A Coach escalation writes a `blocked` report with its own question on top of the open request.
    box.engine.report('t1', { state: 'blocked', summary: 'Blocked', question: 'Escalated: pick a lane' })
    const before = box.repo.tickets.get('t1')!
    expect(before.assignments[0]!.report?.state).toBe('blocked')
    vi.mocked(outbox.withdraw).mockClear()
    const updated = box.engine.resolveProcessRequest('t1', 'prc-1')
    // The request is dismissed, but the blocker's own escalation stays the reason the Ticket is stuck.
    expect(updated.assignments[0]!.pendingRequests).toBeUndefined()
    expect(updated.assignments[0]!.delegation?.pending_approval_id).toBeUndefined()
    expect(updated.attention?.question).toBe('Escalated: pick a lane')
    expect(updated.assignments[0]!.report?.state).toBe('blocked')
    expect(outbox.withdraw).not.toHaveBeenCalled()
  })

  it('validates pendingRequests facts: null or [] deletes, a list sets, omission preserves', () => {
    const { box } = askedWorld()
    const mirror = { job_id: 'job-1', attempt_id: 'attempt-1', lifecycle_mode: 'trial', status: 'running', updated_at: at } as const
    box.engine.assignmentDelegation('t1', 'a1', mirror, { pendingRequests: [{ requestId: 'a', kind: 'plan' }] })
    expect(box.repo.tickets.get('t1')!.assignments[0]!.pendingRequests?.map(row => row.requestId)).toEqual(['a'])
    box.engine.assignmentDelegation('t1', 'a1', mirror)
    expect(box.repo.tickets.get('t1')!.assignments[0]!.pendingRequests?.map(row => row.requestId)).toEqual(['a'])
    box.engine.assignmentDelegation('t1', 'a1', mirror, { pendingRequests: [] })
    expect(box.repo.tickets.get('t1')!.assignments[0]!.pendingRequests).toBeUndefined()
    box.engine.assignmentDelegation('t1', 'a1', mirror, { pendingRequests: [{ requestId: 'b', kind: 'question' }] })
    box.engine.assignmentDelegation('t1', 'a1', mirror, { pendingRequests: null })
    expect(box.repo.tickets.get('t1')!.assignments[0]!.pendingRequests).toBeUndefined()
  })
})

describe('Coach human-only fence', () => {
  function delegated() {
    const { repo, engine } = world()
    const { ticketId } = engine.delegateTeamWork('g', undefined, 'build', 'build', undefined, { targetId: 'acp-1' }, 'pm')
    const ticket = repo.tickets.get(ticketId)!
    ticket.assignments[0]!.executor = 'a2a'
    ticket.assignments[0]!.delegation = { job_id: 'job-1', attempt_id: 'attempt-1', status: 'running', lifecycle_mode: 'trial', updated_at: at }
    repo.tickets.save(ticket)
    return { repo, engine, ticketId }
  }
  const gateway = (over: Partial<CoachGatewayPort> = {}): CoachGatewayPort => ({
    executionGet: async () => ({ jobId: 'job-1', executionStatus: 'waiting_for_user',
      pendingProcessRequest: { requestId: 'prc-1', kind: 'question', prompt: 'Which color?' } }),
    approvalsList: async () => ({ requests: [{ requestId: 'prc-1', kind: 'question', status: 'pending' }] }),
    ticketGet: async () => null, processAnswer: vi.fn(async () => ({})), executionReview: vi.fn(async () => ({ review_status: 'accepted' })),
    executionContinue: async () => ({}), executionCancel: async () => ({}), sessionMessageSend: async () => ({}), ...over,
  })
  const tools = (w: ReturnType<typeof delegated>, port: CoachGatewayPort) =>
    coachTools({ superagent: w.engine.superagent('pm')!, store: w.repo, engine: w.engine, gateway: port })
  const run = (list: ReturnType<typeof coachTools>, name: string, args: unknown) =>
    list.find(tool => tool.name === name)!.execute(args, signal())

  it('surfaces pending_requests on inspect, from the singular payload or a bare approvals list', async () => {
    const w = delegated()
    const view = await run(tools(w, gateway()), 'superagent_ticket_inspect', { ticket_id: w.ticketId }) as { pending_requests: PendingProcessRequest[] }
    expect(view.pending_requests).toMatchObject([{ requestId: 'prc-1', kind: 'question' }])
    const port = gateway({ executionGet: async () => null, approvalsList: async () => [{ requestId: 'prc-2', kind: 'question' }] })
    const listed = await run(tools(w, port), 'superagent_ticket_inspect', { ticket_id: w.ticketId }) as { pending_requests: PendingProcessRequest[] }
    expect(listed.pending_requests).toMatchObject([{ requestId: 'prc-2', kind: 'question' }])
  })

  it('refuses to self-answer or rubber-stamp a question, and blocks final accept', async () => {
    const w = delegated()
    const port = gateway()
    await expect(run(tools(w, port), 'superagent_ticket_approve', { ticket_id: w.ticketId, approval_id: 'prc-1' }))
      .rejects.toMatchObject({ code: 'dualKeyBlocked', values: { kind: 'question' } })
    expect(port.processAnswer).not.toHaveBeenCalled()
    // The open question also blocks a final accept, even with a revision lock.
    await expect(run(tools(w, port), 'superagent_ticket_approve', { ticket_id: w.ticketId, result_revision: 'rev-1',
      result_digest: 'dig-1' })).rejects.toMatchObject({ code: 'dualKeyBlocked', values: { kind: 'question' } })
    expect(port.executionReview).not.toHaveBeenCalled()
  })

  it('still approves a permission process request, which a Coach may decide', async () => {
    const w = delegated()
    const port = gateway({ approvalsList: async () => ({ requests: [{ requestId: 'perm-1', kind: 'permission', status: 'pending' }] }),
      executionGet: async () => ({ jobId: 'job-1', executionStatus: 'waiting_for_user' }) })
    const answer = await run(tools(w, port), 'superagent_ticket_approve', { ticket_id: w.ticketId, approval_id: 'perm-1' }) as { approved: string }
    expect(answer.approved).toBe('process')
    expect(port.processAnswer).toHaveBeenCalledWith(expect.objectContaining({ approvalId: 'perm-1', outcome: 'approved' }))
  })

  it('fences on the Assignment’s stored question when the gateway repeats nothing', async () => {
    const w = delegated()
    // The request lives only on the Assignment: the gateway is allowed to answer a quiet poll with no request signal at all.
    const stored = w.repo.tickets.get(w.ticketId)!
    stored.assignments[0]!.pendingRequests = [{ requestId: 'prc-9', kind: 'question', prompt: 'Which color?' }]
    w.repo.tickets.save(stored)
    const port = gateway({ executionGet: async () => ({ jobId: 'job-1', executionStatus: 'waiting_for_user' }),
      approvalsList: async () => [] })
    const view = await run(tools(w, port), 'superagent_ticket_inspect', { ticket_id: w.ticketId }) as { pending_requests: PendingProcessRequest[] }
    expect(view.pending_requests).toMatchObject([{ requestId: 'prc-9', kind: 'question' }])
    // The accept path reads the same evidence: an empty approvals list cannot hide the stored question.
    await expect(run(tools(w, port), 'superagent_ticket_approve', { ticket_id: w.ticketId, result_revision: 'rev-1',
      result_digest: 'dig-1' })).rejects.toMatchObject({ code: 'dualKeyBlocked', values: { kind: 'question' } })
    expect(port.executionReview).not.toHaveBeenCalled()
    await expect(run(tools(w, port), 'superagent_ticket_approve', { ticket_id: w.ticketId, approval_id: 'prc-9' }))
      .rejects.toMatchObject({ code: 'dualKeyBlocked', values: { kind: 'question' } })
    expect(port.processAnswer).not.toHaveBeenCalled()
  })

  /** The id-named shape: a mirror `pending_approval_id` with no structured row anywhere. */
  function mirrorOnly(w: ReturnType<typeof delegated>, approvalId: string) {
    const stored = w.repo.tickets.get(w.ticketId)!
    stored.assignments[0]!.delegation = { ...stored.assignments[0]!.delegation!, pending_approval_id: approvalId }
    w.repo.tickets.save(stored)
  }

  it('sees the mirror’s scalar pending_approval_id, and refuses the final accept on it', async () => {
    const w = delegated()
    mirrorOnly(w, 'appr-1')
    // A quiet poll and an empty approvals list repeat nothing: the id on the mirror is the only evidence there is.
    const port = gateway({ executionGet: async () => ({ jobId: 'job-1', executionStatus: 'waiting_for_user' }),
      approvalsList: async () => [] })
    const view = await run(tools(w, port), 'superagent_ticket_inspect', { ticket_id: w.ticketId }) as { pending_requests: PendingProcessRequest[] }
    // The Coach never reads `pending_requests: []` while the executor is asking a person on that id.
    expect(view.pending_requests).toMatchObject([{ requestId: 'appr-1', kind: 'question' }])
    // Unknown kind ⇒ human-only tier ⇒ the final accept fails closed instead of ending the Ticket and its banner.
    await expect(run(tools(w, port), 'superagent_ticket_approve', { ticket_id: w.ticketId, result_revision: 'rev-1',
      result_digest: 'dig-1' })).rejects.toMatchObject({ code: 'dualKeyBlocked', values: { kind: 'question' } })
    expect(port.executionReview).not.toHaveBeenCalled()
  })

  it('still approves a permission named by the mirror’s pending_approval_id', async () => {
    const w = delegated()
    mirrorOnly(w, 'appr-perm')
    // The structured row is the more specific evidence, so the fence reads its kind instead of assuming the worst.
    const port = gateway({ executionGet: async () => ({ jobId: 'job-1', executionStatus: 'waiting_for_user' }),
      approvalsList: async () => [{ requestId: 'appr-perm', kind: 'permission', status: 'pending' }] })
    const answer = await run(tools(w, port), 'superagent_ticket_approve', { ticket_id: w.ticketId, approval_id: 'appr-perm' }) as { approved: string }
    expect(answer.approved).toBe('process')
    expect(port.processAnswer).toHaveBeenCalledWith(expect.objectContaining({ approvalId: 'appr-perm', outcome: 'approved' }))
  })

  it('treats a stale mirror id as resolved once execution answers that nothing is pending', async () => {
    const w = delegated()
    mirrorOnly(w, 'appr-old')
    // `execution_get` explicitly reports no request and carries no id of its own, so the stored id is history.
    const port = gateway({ executionGet: async () => ({ jobId: 'job-1', executionStatus: 'waiting_for_user',
      pendingProcessRequest: null }), approvalsList: async () => [] })
    const view = await run(tools(w, port), 'superagent_ticket_inspect', { ticket_id: w.ticketId }) as { pending_requests: PendingProcessRequest[] }
    expect(view.pending_requests).toEqual([])
    const accepted = await run(tools(w, port), 'superagent_ticket_approve', { ticket_id: w.ticketId, result_revision: 'rev-1',
      result_digest: 'dig-1' }) as { approved: string }
    expect(accepted.approved).toBe('final')
    expect(port.executionReview).toHaveBeenCalled()
  })

  it('merges the gateway’s two request sources, and trusts an explicit empty execution answer', async () => {
    const w = delegated()
    const stored = w.repo.tickets.get(w.ticketId)!
    stored.assignments[0]!.pendingRequests = [{ requestId: 'prc-9', kind: 'question', prompt: 'Which color?' }]
    w.repo.tickets.save(stored)
    // The execution payload and the approvals list are merged and deduplicated by request id, never one shadowing the other.
    const merged = await run(tools(w, gateway({ executionGet: async () => ({ jobId: 'job-1', executionStatus: 'waiting_for_user',
      pendingProcessRequest: { requestId: 'prc-1', kind: 'question', prompt: 'Which color?' } }),
    approvalsList: async () => [{ requestId: 'prc-1', kind: 'question' }, { requestId: 'prc-2', kind: 'permission' }] })),
    'superagent_ticket_inspect', { ticket_id: w.ticketId }) as { pending_requests: PendingProcessRequest[] }
    expect(merged.pending_requests.map(request => request.requestId)).toEqual(['prc-1', 'prc-2'])
    // `execution_get` explicitly answering with an empty list is the gateway clearing it: the stored list is not resurrected.
    const cleared = await run(tools(w, gateway({ executionGet: async () => ({ jobId: 'job-1', executionStatus: 'running',
      pendingRequests: [] }), approvalsList: async () => [] })), 'superagent_ticket_inspect',
    { ticket_id: w.ticketId }) as { pending_requests: PendingProcessRequest[] }
    expect(cleared.pending_requests).toEqual([])
  })
})

/** Mount the management routes on a fake web server, as `http.spec.ts` does. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>) {
  let handler: (req: unknown, res: unknown) => Promise<void> = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: typeof handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers })
      .filter(([, value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}
function routeWorld(options: { pendingRequests?: PendingProcessRequest[]; delegation?: Record<string, unknown>; attention?: boolean;
  report?: 'waiting' | 'progress' | 'ready'; alreadyDecided?: boolean } = {}) {
  const repo = new MemoryRepositories()
  const outbox = { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, outbox })
  const ticket = runningTicket()
  if (options.pendingRequests) ticket.assignments[0]!.pendingRequests = options.pendingRequests
  if (options.delegation) ticket.assignments[0]!.delegation = options.delegation as unknown as Ticket['assignments'][number]['delegation']
  if (options.attention) ticket.attention = { id: 'attention-1', question: 'Which color?' }
  if (options.report) ticket.assignments[0]!.report = { state: options.report, summary: 'Waiting', at }
  repo.tickets.save(ticket)
  const answers: WorkbenchAnswerRequest[] = []
  const answerProcessRequest = vi.fn(async (request: WorkbenchAnswerRequest & { ticketId: string }) => {
    answers.push(request)
    // The Runtime's contract: relay, then dismiss locally and re-read without blocking.
    engine.resolveProcessRequest(request.ticketId, request.requestId)
    return { ok: true as const, requestId: request.requestId, alreadyDecided: options.alreadyDecided ?? false }
  })
  const call = serve({ store: repo as unknown as HttpHost['store'], engine, answerProcessRequest })
  return { repo, engine, call, answers, engineAnswer: answerProcessRequest, ticketId: ticket.id, outbox }
}
const question: PendingProcessRequest = { requestId: 'prc-1', kind: 'question', sourceJobId: 'child-1', attemptId: 'attempt-1',
  prompt: 'Which color?', questions: [{ id: 'q1', question: 'Pick a color', options: [{ label: 'Red' }] }] }

describe('POST tickets/:id/requests/:requestId/answer', () => {
  it('keeps the same-origin fence and rejects a malformed body', async () => {
    const w = routeWorld({ pendingRequests: [question] })
    expect(await w.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'accepted', answers: { q1: 'Red' } },
      { 'x-orchestrator-request': undefined })).toEqual({ status: 403, body: { error: 'Same-origin management request required' } })
    expect((await w.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'maybe' })).status).toBe(400)
    expect((await w.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'accepted', answers: { q1: 'Red' }, extra: 1 })).status)
      .toBe(400)
    expect((await w.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'accepted', answers: { ['k'.repeat(201)]: 'v' } })).status)
      .toBe(400)
    expect((await w.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'accepted', answers: { q1: 'v'.repeat(4001) } })).status)
      .toBe(400)
    expect(w.engineAnswer).not.toHaveBeenCalled()
  })

  it('404s an unknown ticket and 409s a missing delegation or a request that is not pending', async () => {
    const w = routeWorld({ pendingRequests: [question] })
    expect((await w.call('POST', 'tickets/none/requests/prc-1/answer', { outcome: 'cancelled' })).status).toBe(404)
    expect((await w.call('POST', 'tickets/t1/requests/other/answer', { outcome: 'cancelled' })).status).toBe(409)
    const noDelegation = routeWorld({ delegation: undefined })
    noDelegation.repo.tickets.get('t1')!.assignments[0]!.delegation = undefined
    noDelegation.repo.tickets.save(noDelegation.repo.tickets.get('t1')!)
    expect((await noDelegation.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'cancelled' })).status).toBe(409)
  })

  it('narrows the outcome to the matched kind', async () => {
    const cases = [
      { kind: 'question' as const, outcome: 'approved' },
      { kind: 'question' as const, outcome: 'accepted' }, // no answers
      { kind: 'permission' as const, outcome: 'accepted' },
      { kind: 'plan' as const, outcome: 'cancelled' },
      { kind: 'plan' as const, outcome: 'abandoned' },
    ]
    for (const item of cases) {
      const w = routeWorld({ pendingRequests: [{ requestId: 'prc-1', kind: item.kind, prompt: 'p' }] })
      const response = await w.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: item.outcome })
      const allowed = item.kind === 'question' ? ['accepted', 'cancelled'] : item.kind === 'permission'
        ? ['approved', 'rejected', 'cancelled'] : ['approved', 'rejected', 'abandoned', 'cancelled']
      const expectOk = allowed.includes(item.outcome) && !(item.kind === 'question' && item.outcome === 'accepted')
      expect(response.status, `${item.kind}/${item.outcome}`).toBe(expectOk ? 200 : 400)
    }
  })

  it('rejects a sourceJobId this delegation does not own, and relays to the child job that asked', async () => {
    const spoof = routeWorld({ pendingRequests: [question] })
    expect((await spoof.call('POST', 'tickets/t1/requests/prc-1/answer',
      { outcome: 'accepted', answers: { q1: 'Red' }, sourceJobId: 'other-job' })).status).toBe(400)
    expect(spoof.engineAnswer).not.toHaveBeenCalled()
    // The parent job id is allowed by the contract, but the relay still targets the child that asked.
    const ok = routeWorld({ pendingRequests: [question] })
    const response = await ok.call('POST', 'tickets/t1/requests/prc-1/answer',
      { outcome: 'accepted', answers: { q1: 'Red' }, sourceJobId: 'job-1', note: 'red please' })
    expect(response).toMatchObject({ status: 200, body: { ok: true, requestId: 'prc-1', alreadyDecided: false } })
    expect(ok.answers[0]).toMatchObject({ sourceJobId: 'child-1', requestId: 'prc-1', outcome: 'accepted',
      answers: { q1: 'Red' }, note: 'red please', expectedAttemptId: 'attempt-1' })
    expect(ok.answers[0]!.clientRequestId).toMatch(/^sa-answer:t1:prc-1:/)
  })

  it('treats already_decided as idempotent success and dismisses the local request and attention', async () => {
    const w = routeWorld({ pendingRequests: [question], attention: true, report: 'waiting', alreadyDecided: true })
    const response = await w.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'accepted', answers: { q1: 'Red' } })
    expect(response).toMatchObject({ status: 200, body: { ok: true, requestId: 'prc-1', alreadyDecided: true } })
    const ticket = w.repo.tickets.get('t1')!
    expect(ticket.assignments[0]!.pendingRequests).toBeUndefined()
    expect(ticket.attention).toBeUndefined()
    expect(ticket.assignments[0]!.report?.state).toBe('progress')
    expect(ticketStage(ticket)).toEqual({ stage: 'working' })
  })

  it('409s an answer to an ended Ticket or an ended assignment instead of relaying it', async () => {
    const ended = routeWorld({ pendingRequests: [question], attention: true, report: 'waiting' })
    ended.repo.tickets.save({ ...ended.repo.tickets.get('t1')!, ended: { at, by: 'human', outcome: 'stopped' } })
    expect(await ended.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'accepted', answers: { q1: 'Red' } }))
      .toEqual({ status: 409, body: { error: 'This Ticket has ended' } })
    expect(ended.engineAnswer).not.toHaveBeenCalled()
    // An ended assignment keeps nothing to answer either, even while its Ticket is still open.
    const stale = routeWorld({ pendingRequests: [question], attention: true, report: 'waiting' })
    const ticket = stale.repo.tickets.get('t1')!
    ticket.assignments[0]!.state = 'ended'
    stale.repo.tickets.save(ticket)
    expect(await stale.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'accepted', answers: { q1: 'Red' } }))
      .toEqual({ status: 409, body: { error: 'This Ticket has no live A2A delegation to answer' } })
    expect(stale.engineAnswer).not.toHaveBeenCalled()
  })

  it('binds the dismissal to the assignment the route authorized', async () => {
    const w = routeWorld({ pendingRequests: [question], attention: true, report: 'waiting' })
    await w.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'accepted', answers: { q1: 'Red' } })
    expect(w.answers[0]).toMatchObject({ ticketId: 't1', requestId: 'prc-1', assignmentId: 'a1' })
  })

  it('fails closed on a mirror-only approval id: cancelling is the only outcome it allows', async () => {
    const delegation = { job_id: 'job-1', attempt_id: 'attempt-1', status: 'waiting_for_user', lifecycle_mode: 'trial',
      updated_at: at, pending_approval_id: 'prc-9' }
    for (const outcome of ['accepted', 'approved', 'rejected', 'abandoned']) {
      const w = routeWorld({ delegation })
      expect(await w.call('POST', 'tickets/t1/requests/prc-9/answer', { outcome }), outcome).toEqual({ status: 400,
        body: { error: 'This request has no structured kind; only cancelling is allowed' } })
      expect(w.engineAnswer).not.toHaveBeenCalled()
    }
  })

  it('accepts both cancel spellings on the way in and relays the two-l one the Workbench knows', async () => {
    const delegation = { job_id: 'job-1', attempt_id: 'attempt-1', status: 'waiting_for_user', lifecycle_mode: 'trial',
      updated_at: at, pending_approval_id: 'prc-9' }
    for (const [sent, relayed] of [['cancelled', 'cancelled'], ['canceled', 'cancelled']] as const) {
      const w = routeWorld({ delegation })
      const response = await w.call('POST', 'tickets/t1/requests/prc-9/answer', { outcome: sent })
      expect(response.status, sent).toBe(200)
      expect(w.answers[0]?.outcome, sent).toBe(relayed)
    }
    // A structured kind keeps its own two-l spelling on the wire, whatever the page typed.
    const structured = routeWorld({ pendingRequests: [{ requestId: 'prc-1', kind: 'permission', prompt: 'Run it' }] })
    expect((await structured.call('POST', 'tickets/t1/requests/prc-1/answer', { outcome: 'canceled' })).status).toBe(200)
    expect(structured.answers[0]?.outcome).toBe('cancelled')
  })
})

describe('Workbench relay contract', () => {
  const fakeFetch = () => {
    const calls: { url: string; init: RequestInit }[] = []
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch
    return { calls, fetchImpl }
  }
  const request: WorkbenchAnswerRequest = { sourceJobId: 'child-1', requestId: 'prc-1', outcome: 'accepted',
    answers: { q1: 'Red' }, note: 'note', expectedAttemptId: 'attempt-1', clientRequestId: 'sa-answer-test' }

  it('posts to the exact Workbench answers URL with decidedBy person and an optional bearer token', async () => {
    const { calls, fetchImpl } = fakeFetch()
    const gateway = createLoopbackGateway({ baseUrl: 'http://gw.test/', workbenchToken: 'tok-1', fetch: fetchImpl, signal })
    const result = await gateway.answerProcessRequest!(request)
    expect(result).toEqual({ ok: true, alreadyDecided: false, requestId: 'prc-1' })
    expect(calls[0]!.url).toBe('http://gw.test/workbench/tasks/child-1/process-requests/prc-1/answers')
    expect(new Headers(calls[0]!.init.headers).get('authorization')).toBe('Bearer tok-1')
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      clientRequestId: 'sa-answer-test', outcome: 'accepted', answers: { q1: 'Red' }, note: 'note',
      decidedBy: { kind: 'person' }, expectedAttemptId: 'attempt-1',
    })
    const noToken = fakeFetch()
    const bare = createLoopbackGateway({ baseUrl: 'http://gw.test', fetch: noToken.fetchImpl, signal })
    await bare.answerProcessRequest!({ sourceJobId: 's', requestId: 'r', outcome: 'cancelled' })
    expect(new Headers(noToken.calls[0]!.init.headers).get('authorization')).toBeNull()
    expect(JSON.parse(String(noToken.calls[0]!.init.body))).not.toHaveProperty('answers')
    expect(JSON.parse(String(noToken.calls[0]!.init.body))).toEqual({ clientRequestId: expect.stringMatching(/^sa-answer-/),
      outcome: 'cancelled', decidedBy: { kind: 'person' } })
  })

  it('recognizes already_decided on 200 and 409, and throws on any other non-2xx', async () => {
    for (const [status, body] of [[200, { status: 'already_decided' }], [200, { error: 'request already_decided' }],
      [409, { code: 'already_decided' }]] as const) {
      const gateway = createLoopbackGateway({ baseUrl: 'http://gw.test', signal, fetch: (async () => new Response(JSON.stringify(body),
        { status })) as typeof fetch })
      expect(await gateway.answerProcessRequest!({ sourceJobId: 's', requestId: 'r', outcome: 'approved' }))
        .toEqual({ ok: true, alreadyDecided: true, requestId: 'r' })
    }
    const gateway = createLoopbackGateway({ baseUrl: 'http://gw.test', signal,
      fetch: (async () => new Response(JSON.stringify({ error: 'nope' }), { status: 500 })) as typeof fetch })
    await expect(gateway.answerProcessRequest!({ sourceJobId: 's', requestId: 'r', outcome: 'approved' }))
      .rejects.toThrow('nope')
  })
})

describe('team detail aggregation', () => {
  it('lists open process requests of live team Tickets with their Ticket, delegator and Workbench facts', async () => {
    const { repo, engine } = world()
    const { ticketId } = engine.delegateTeamWork('g', undefined, 'build', 'build', undefined, { targetId: 'acp-1' }, 'pm')
    const ticket = repo.tickets.get(ticketId)!
    ticket.assignments[0]!.executor = 'a2a'
    ticket.assignments[0]!.delegation = { job_id: 'job-1', attempt_id: 'attempt-1', status: 'waiting_for_user',
      lifecycle_mode: 'trial', updated_at: at }
    ticket.assignments[0]!.pendingRequests = [question]
    repo.tickets.save(ticket)
    const store = { get: () => undefined, tickets: repo.tickets, team: repo.team } as unknown as Store
    const detail = teamDetail(store, 'g', 'http://gw.test')!
    expect(detail.pendingRequests).toHaveLength(1)
    expect(detail.pendingRequests[0]).toMatchObject({ ticketId, ticketTitle: 'build', delegatorId: 'pm', delegatorName: 'PM',
      jobId: 'job-1', workbenchUrl: 'http://gw.test/workbench?job=child-1', request: { requestId: 'prc-1', sourceJobId: 'child-1' } })
    // An ended Ticket is no longer waiting, so its request is not listed.
    repo.tickets.save({ ...repo.tickets.get(ticketId)!, ended: { at, by: 'human', outcome: 'stopped' } })
    expect(teamDetail(store, 'g', 'http://gw.test')!.pendingRequests).toEqual([])
  })
})

describe('ended Ticket projections', () => {
  function delegated() {
    const { repo, engine } = world()
    const { ticketId } = engine.delegateTeamWork('g', undefined, 'build', 'build', undefined, { targetId: 'acp-1' }, 'pm')
    const ticket = repo.tickets.get(ticketId)!
    ticket.assignments[0]!.executor = 'a2a'
    ticket.assignments[0]!.delegation = { job_id: 'job-1', attempt_id: 'attempt-1', status: 'waiting_for_user',
      lifecycle_mode: 'trial', updated_at: at }
    ticket.assignments[0]!.pendingRequests = [question]
    repo.tickets.save(ticket)
    const store = { get: () => undefined, tickets: repo.tickets, team: repo.team } as unknown as Store
    return { repo, ticketId, store }
  }
  const roster = (store: Store) => superagentList(store).superagents.flatMap(agent => agent.workers ?? [])

  it('drops the answer card and the roster badge once the Ticket ends', () => {
    const w = delegated()
    const live = w.repo.tickets.get(w.ticketId)!
    expect(ticketDelegation(live)?.pendingRequests).toHaveLength(1)
    expect(roster(w.store).find(row => row.ticketId === w.ticketId)).toMatchObject({ pendingRequestCount: 1,
      hasPendingQuestion: true })
    // An ended Ticket keeps the stored request only as history: no actionable card, no `待回答` badge.
    w.repo.tickets.save({ ...live, ended: { at, by: 'human', outcome: 'stopped' } })
    const ended = w.repo.tickets.get(w.ticketId)!
    expect(ended.assignments[0]!.pendingRequests).toHaveLength(1)
    expect(ticketDelegation(ended)?.pendingRequests).toBeUndefined()
    const row = roster(w.store).find(item => item.ticketId === w.ticketId)!
    expect(row.pendingRequestCount).toBeUndefined()
    expect(row.hasPendingQuestion).toBeUndefined()
  })
})

describe('PR 22 residual: attempt binding on the mirror fallback', () => {
  const previous = { job_id: 'job-1', attempt_id: 'attempt-1', lifecycle_mode: 'trial' as const, updated_at: at }

  it('preserves the attempt of the same job when a response omits attemptId', () => {
    const run: GatewayRun = { jobId: 'job-1', submissionUnknown: false, snapshot: { status: 'running' } }
    const same = mirrorFrom('job-1', undefined, run, {}, at, previous)
    expect(same.attempt_id).toBe('attempt-1')
    // The preserved attempt keeps a still-valid outcome bound to this delegation.
    expect(outcomeMatchesDelegation({ jobId: 'job-1', attemptId: 'attempt-1' }, same)).toBe(true)
    // A new job opens a fresh attempt, and an explicit new attempt wins.
    expect(mirrorFrom('job-2', undefined, { ...run, jobId: 'job-2' }, {}, at, previous).attempt_id).toBeUndefined()
    expect(mirrorFrom('job-1', 'attempt-2', run, {}, at, previous).attempt_id).toBe('attempt-2')
    // The gateway-mirror answer follows the same rule, so a same-job response cannot orphan the bound outcome either.
    const mirrored = mirrorFrom('job-1', undefined, { ...run,
      delegationMirror: { job_id: 'job-1', updated_at: at, status: 'running', lifecycle_mode: 'trial' } }, {}, at, previous)
    expect(mirrored.attempt_id).toBe('attempt-1')
    expect(outcomeMatchesDelegation({ jobId: 'job-1', attemptId: 'attempt-1' }, mirrored)).toBe(true)
  })
})
