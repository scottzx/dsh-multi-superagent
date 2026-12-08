/**
 * PR 22 Stage 1 dual-track contract: the outbound `execution_submit.input.sandboxMode` / `atomicTaskId` / `skillPack`,
 * and the compact receipt (`atomicTaskReceipt`, `artifactLinks`, `suggestedNextSteps`) with its consumer-side hard
 * invariant. Naming stays disambiguated: `atomicTaskId` is never the internal team `task_id`.
 */
import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, type A2ADelegationSpec, type Assessor, type Executor, type Policy, type Ticket } from '../src/core/index.ts'
import type { Store } from '../src/app/store.ts'
import { superagentTools } from '../src/app/tools/superagent.ts'
import { coachTools, type CoachGatewayPort } from '../src/app/tools/coach.ts'
import { A2AExecutor, delegationOf, gatewayRun, parseExecutionOutcome, type A2AExecutorHost, type A2AGatewayClient,
  type ExecutionSubmitRequest, type GatewayRun } from '../src/executor/a2a.ts'
import { ticketDelegation } from '../src/app/views/records.ts'
import { superagentList } from '../src/app/views/teams.ts'

const at = '2026-01-01T00:00:00.000Z'
const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

function world() {
  const repo = new MemoryRepositories()
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor, executor,
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
  engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
  engine.addTeam({ id: 'g', name: 'g', kind: 'group', memberIds: ['lead', 'pm'], leadId: 'lead', createdAt: '' })
  return { repo, engine }
}
function delegateTool(engine: Engine, repo: MemoryRepositories) {
  return superagentTools({ engine, store: repo as unknown as Store, superagent: engine.superagent('pm')! })
    .find(tool => tool.name === 'superagent_delegate')!
}
const signal = () => new AbortController().signal
const basisOf = (repo: MemoryRepositories, ticketId: string): Extract<Ticket['mandate']['basis'], { via: 'team' }> => {
  const basis = repo.tickets.get(ticketId)!.mandate.basis
  if (basis.via !== 'team') throw new Error('not a team delegation')
  return basis
}

describe('superagent_delegate Stage 1 schema', () => {
  it('accepts only read-only, and accepts an atomic task id and one skill pack or a bounded list', () => {
    const { engine, repo } = world()
    const tool = delegateTool(engine, repo)
    const parse = (extra: Record<string, unknown>) => tool.schema.safeParse({ team_id: 'g', text: 'Do it', name: 'do-it', ...extra })
    expect(parse({ sandbox_mode: 'read-only' }).success).toBe(true)
    expect(parse({ sandbox_mode: 'read-write' }).success).toBe(false)
    expect(parse({ sandbox_mode: 'readonly' }).success).toBe(false)
    expect(parse({ sandbox_mode: 'READ-ONLY' }).success).toBe(false)
    expect(parse({ atomic_task_id: 'atomic-1' }).success).toBe(true)
    expect(parse({ atomic_task_id: '' }).success).toBe(false)
    expect(parse({ skill_pack: 'ts' }).success).toBe(true)
    expect(parse({ skill_pack: ['ts', 'review'] }).success).toBe(true)
    expect(parse({ skill_pack: [] }).success).toBe(false)
    expect(parse({ skill_pack: Array.from({ length: 17 }, (_, index) => `s${index}`) }).success).toBe(false)
    expect(parse({ unknown_field: 1 }).success).toBe(false)
  })

  it('saves the three fields on the mandate and keeps the atomic task id apart from the team task id', async () => {
    const { engine, repo } = world()
    const tool = delegateTool(engine, repo)
    const packs = ['ts', 'review']
    const result = await tool.execute({ team_id: 'g', text: 'Do it', name: 'do-it', sandbox_mode: 'read-only',
      atomic_task_id: 'atomic-1', skill_pack: packs }, signal()) as { ticket_id: string; a2a: Record<string, unknown> }
    expect(result.a2a).toEqual({ sandboxMode: 'read-only', atomicTaskId: 'atomic-1', skillPack: ['ts', 'review'] })
    const basis = basisOf(repo, result.ticket_id)
    expect(basis.a2a).toEqual({ sandboxMode: 'read-only', atomicTaskId: 'atomic-1', skillPack: ['ts', 'review'] })
    // A direct delegation has no team task; the atomic task id never becomes one.
    expect(basis.task).toBe('direct:pm')
    // The saved mandate owns its own list: a later mutation of the tool arguments cannot reach it.
    packs.push('mutated')
    expect(basisOf(repo, result.ticket_id).a2a?.skillPack).toEqual(['ts', 'review'])
  })

  it('attaches a real team task by task_id while the atomic task id stays a separate Stage 1 field', async () => {
    const { engine, repo } = world()
    const [task] = engine.proposeTeam('g', [{ assigneeId: 'pm', text: 'do it' }])
    engine.dispatchTeam('g')
    const result = await delegateTool(engine, repo).execute({ team_id: 'g', task_id: task!.id, text: 'Do it', name: 'do-it',
      atomic_task_id: 'atomic-1', sandbox_mode: 'read-only' }, signal()) as { ticket_id: string }
    const basis = basisOf(repo, result.ticket_id)
    expect(basis.task).toBe(task!.id)
    expect(basis.a2a).toMatchObject({ atomicTaskId: 'atomic-1', sandboxMode: 'read-only' })
  })
})

describe('resolved delegation and submit body', () => {
  const spec: A2ADelegationSpec = { mode: 'trial', targetId: 'acp-1', roleId: 'architect', cwd: '/srv/pm',
    sandboxMode: 'read-only', atomicTaskId: 'atomic-1', skillPack: ['ts', 'review'] }
  function mandateMap(a2a?: A2ADelegationSpec): Ticket['mandate'] {
    return { strength: 'explicit', policyVersion: 'v', actor: { source: 'team', id: 'pm' }, scope: 'Build',
      basis: { via: 'team', team: 'g', task: 'direct:pm', lead: { source: 'team', id: 'lead' }, delegator: 'pm', ...a2a ? { a2a } : {} } }
  }
  function ticket(a2a?: A2ADelegationSpec, overrides: Partial<Ticket> = {}): Ticket {
    return { id: 't1', title: 'Build', decisionId: '', mandate: mandateMap(a2a), channels: [],
      assignments: [{ id: 'a1', state: 'pending', createdAt: at }], inputs: [{ id: 'i1', kind: 'text', text: 'do it', at }],
      undelivered: ['i1'], createdAt: at, updatedAt: at, origin: { triggerId: '', triggerIds: [] }, ...overrides }
  }
  function executor(gateway: A2AGatewayClient) {
    const repo = new MemoryRepositories()
    const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
      assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
      outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
    const handlers = new Map<string, (payload: { ticketId: string; assignmentId: string }) => Promise<void>>()
    const effects = { enqueue: vi.fn(), handle: (kind: string, fn: (payload: { ticketId: string; assignmentId: string }) => Promise<void>) => {
      handlers.set(kind, fn)
    } }
    const host: A2AExecutorHost = {
      engine, store: { tickets: repo.tickets, afterCommit: action => { action() } },
      effects: effects as unknown as A2AExecutorHost['effects'], gateway, paused: () => false, closing: () => false,
      superagent: () => undefined, originSessionId: () => 'superagent-pm', defaultTargetId: 'default:target',
    }
    const a2a = new A2AExecutor(host)
    const launch = async (value: Ticket) => {
      repo.tickets.save(value)
      await handlers.get('a2a-launch')!({ ticketId: value.id, assignmentId: value.assignments.at(-1)!.id })
      return repo.tickets.get(value.id)!
    }
    return { repo, a2a, launch }
  }
  const queued = (): A2AGatewayClient => ({ execution_submit: vi.fn(async (): Promise<GatewayRun> => ({ jobId: 'job-1', submissionUnknown: false,
    snapshot: { status: 'queued' } })), execution_continue: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) })
  const lastInput = (gateway: A2AGatewayClient): ExecutionSubmitRequest['input'] =>
    (gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].input as ExecutionSubmitRequest['input']

  it('resolves the Stage 1 fields from the mandate and clones a skill pack list', () => {
    const resolved = delegationOf(ticket(spec), () => undefined)
    expect(resolved).toMatchObject({ sandboxMode: 'read-only', atomicTaskId: 'atomic-1', skillPack: ['ts', 'review'] })
    expect(resolved.skillPack).not.toBe(spec.skillPack)
    expect(delegationOf(ticket(), () => undefined)).not.toHaveProperty('sandboxMode')
  })

  it('forwards them only inside input, and only when set', async () => {
    const gateway = queued()
    const box = executor(gateway)
    await box.launch(ticket(spec))
    const body = (gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as ExecutionSubmitRequest
    expect(body.input).toMatchObject({ sandboxMode: 'read-only', atomicTaskId: 'atomic-1', skillPack: ['ts', 'review'] })
    expect(body).not.toHaveProperty('sandboxMode')
    expect(body).not.toHaveProperty('atomicTaskId')
    expect(body).not.toHaveProperty('skillPack')
    const clean = queued()
    await executor(clean).launch(ticket())
    expect(lastInput(clean)).not.toHaveProperty('sandboxMode')
    expect(lastInput(clean)).not.toHaveProperty('atomicTaskId')
    expect(lastInput(clean)).not.toHaveProperty('skillPack')
  })

  it('keeps stripping only cwd and roleId on a fixed-role target', async () => {
    const gateway: A2AGatewayClient = { ...queued(), execution_target_get: vi.fn(async () => ({ kind: 'resident_agent' })) }
    await executor(gateway).launch(ticket({ ...spec, targetId: 'resident:writer' }))
    const input = lastInput(gateway)
    expect(input).not.toHaveProperty('cwd')
    expect(input).not.toHaveProperty('roleId')
    expect(input).toMatchObject({ sandboxMode: 'read-only', atomicTaskId: 'atomic-1', skillPack: ['ts', 'review'] })
  })
})

describe('compact Stage 1 outcome', () => {
  const receipt = { schemaVersion: 1, atomicTaskId: 'atomic-1', ok: true,
    checks: [{ id: 'tests', ok: true, detail: '219 tests' }, { id: 'lint', ok: false }],
    rubric: { enforcement: 'all', threshold: 0.8, dimensions: [{ id: 'clarity', name: 'Clarity', score: 9, pass: true, note: 'clear' }] } }
  const steps = [{ taskId: 'next-1', when: 'after merge', inputsHint: ['diff'] }, { taskId: 'next-2' }, { taskId: 'next-3' }, { taskId: 'next-4' }]

  it('keeps a completed, passing receipt with its checks, rubric, artifacts and at most three steps', () => {
    const outcome = parseExecutionOutcome({ atomicTaskReceipt: receipt, suggestedNextSteps: steps,
      artifactLinks: ['out/report.md', 'https://example.test/a', { label: 'log', path: '/tmp/log.txt', kind: 'log' },
        { url: 'javascript:alert(1)' }, { label: 'unsafe', url: 'data:text/html,x' }, '', 42] }, 'completed')
    expect(outcome?.atomicTaskReceipt).toEqual(receipt)
    expect(outcome?.suggestedNextSteps?.map(step => step.taskId)).toEqual(['next-1', 'next-2', 'next-3'])
    expect(outcome?.artifactLinks).toEqual([{ path: 'out/report.md' }, { url: 'https://example.test/a' },
      { label: 'log', path: '/tmp/log.txt', kind: 'log' }])
  })

  it('never surfaces a suggested step for a failed gate or an unfinished execution, but says there is none', () => {
    const failed = parseExecutionOutcome({ atomicTaskReceipt: { ...receipt, ok: false }, suggestedNextSteps: steps }, 'completed')
    expect(failed?.atomicTaskReceipt?.ok).toBe(false)
    expect(failed?.suggestedNextSteps).toEqual([])
    const running = parseExecutionOutcome({ atomicTaskReceipt: receipt, suggestedNextSteps: steps }, 'running')
    expect(running?.suggestedNextSteps).toEqual([])
    const noStatus = parseExecutionOutcome({ atomicTaskReceipt: receipt, suggestedNextSteps: steps }, undefined)
    expect(noStatus?.suggestedNextSteps).toEqual([])
    const stepsOnly = parseExecutionOutcome({ suggestedNextSteps: steps }, 'completed')
    expect(stepsOnly).toEqual({ suggestedNextSteps: [] })
  })

  it('rejects a receipt it cannot trust, falling back to a taskId inside it and never throwing', () => {
    // An untrusted receipt is dropped, but its mere presence still withholds suggestions explicitly.
    expect(parseExecutionOutcome({ atomicTaskReceipt: { schemaVersion: 2, atomicTaskId: 'a', ok: true, checks: [] } }, 'completed'))
      .toEqual({ suggestedNextSteps: [] })
    expect(parseExecutionOutcome({ atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'a', ok: 'yes', checks: [] } }, 'completed'))
      .toEqual({ suggestedNextSteps: [] })
    expect(parseExecutionOutcome({ atomicTaskReceipt: { schemaVersion: 1, ok: true, checks: [] } }, 'completed'))
      .toEqual({ suggestedNextSteps: [] })
    const fallback = parseExecutionOutcome({ atomicTaskReceipt: { schemaVersion: 1, taskId: 'a', ok: true, checks: 'nope' } }, 'completed')
    expect(fallback?.atomicTaskReceipt).toEqual({ schemaVersion: 1, atomicTaskId: 'a', ok: true, checks: [] })
  })

  it('caps checks, dimensions and artifact links, drops malformed entries and clips long strings', () => {
    const checks = Array.from({ length: 60 }, (_, index) => ({ id: `c${index}`, ok: index % 2 === 0 }))
      .concat([null, { id: '', ok: true }, { id: 'no-ok' }] as never[])
    const artifacts = Array.from({ length: 30 }, (_, index) => `path/${index}`)
    const outcome = parseExecutionOutcome({ atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'a', ok: true, checks,
      rubric: { enforcement: 'all', dimensions: Array.from({ length: 30 }, (_, index) => ({ id: `d${index}` })) },
      }, artifactLinks: artifacts }, 'completed')
    expect(outcome?.atomicTaskReceipt?.checks).toHaveLength(50)
    expect(outcome?.atomicTaskReceipt?.rubric?.dimensions).toHaveLength(20)
    expect(outcome?.artifactLinks).toHaveLength(20)
    const long = parseExecutionOutcome({ atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'a'.repeat(400), ok: true,
      checks: [{ id: 'c', ok: true, detail: 'd'.repeat(2000) }] } }, 'completed')
    expect(Array.from(long!.atomicTaskReceipt!.atomicTaskId)).toHaveLength(200)
    expect(Array.from(long!.atomicTaskReceipt!.checks[0]!.detail!)).toHaveLength(400)
  })

  it('reads a receipt wrapped in a result envelope, and returns nothing when no key is present', () => {
    expect(parseExecutionOutcome({ result: { atomicTaskReceipt: receipt } }, 'completed')?.atomicTaskReceipt?.atomicTaskId).toBe('atomic-1')
    expect(parseExecutionOutcome({ status: 'running' }, 'running')).toBeUndefined()
  })

  it('is wired into gatewayRun beside the status, never as a status', () => {
    const run = gatewayRun({ jobId: 'job-1', executionStatus: 'completed', atomicTaskReceipt: receipt, suggestedNextSteps: steps,
      artifactLinks: ['out/report.md'] })
    expect(run.snapshot.status).toBe('completed')
    expect(run.snapshot.outcome?.atomicTaskReceipt?.ok).toBe(true)
    expect(run.snapshot.outcome?.suggestedNextSteps?.map(step => step.taskId)).toEqual(['next-1', 'next-2', 'next-3'])
    const running = gatewayRun({ jobId: 'job-2', executionStatus: 'working', atomicTaskReceipt: receipt, suggestedNextSteps: steps })
    expect(running.snapshot.status).toBe('running')
    expect(running.snapshot.outcome?.suggestedNextSteps).toEqual([])
  })
})

describe('A2A executor outcome persistence', () => {
  const receipt = { schemaVersion: 1, atomicTaskId: 'atomic-1', ok: true, checks: [{ id: 'tests', ok: true }, { id: 'lint', ok: false }] }
  function harness(gateway: A2AGatewayClient) {
    const repo = new MemoryRepositories()
    const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
      assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
      outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
    const effects = { enqueue: vi.fn(), handle: vi.fn() }
    const host: A2AExecutorHost = {
      engine, store: { tickets: repo.tickets, afterCommit: action => { action() } },
      effects: effects as unknown as A2AExecutorHost['effects'], gateway, paused: () => false, closing: () => false,
      superagent: () => undefined, originSessionId: () => 'superagent-pm',
    }
    return { repo, engine, a2a: new A2AExecutor(host) }
  }
  function runningTicket(): Ticket {
    return { id: 't1', title: 'Build', decisionId: '', channels: [],
      mandate: { strength: 'explicit', policyVersion: 'v', actor: { source: 'team', id: 'pm' }, scope: 'Build',
        basis: { via: 'team', team: 'g', task: 'direct:pm', lead: { source: 'team', id: 'lead' }, delegator: 'pm',
          a2a: { targetId: 'acp-1', atomicTaskId: 'atomic-1' } } },
      assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a',
        delegation: { job_id: 'job-1', attempt_id: 'attempt-1', lifecycle_mode: 'trial', status: 'running', updated_at: at } }],
      inputs: [], undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId: '', triggerIds: [] } }
  }
  const pollBody = (extra: Record<string, unknown> = {}) => ({ jobId: 'job-1', executionStatus: 'working',
    lifecycleMode: 'trial', delegationMirror: { job_id: 'job-1', updated_at: at, status: 'running', lifecycle_mode: 'trial' }, ...extra })
  const source = (body: unknown): A2AGatewayClient => ({ execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
    execution_get: vi.fn(async () => gatewayRun(body)) })

  it('persists the compact outcome beside a mirror that stays 100% pure L0', async () => {
    const box = harness(source(pollBody({ atomicTaskReceipt: receipt, artifactLinks: ['out/report.md'] })))
    const ticket = runningTicket()
    box.repo.tickets.save(ticket)
    const a2a = box.a2a
    await (a2a as unknown as { reconcile: (ticket: Ticket, assignment: Ticket['assignments'][number]) => Promise<void> })
      .reconcile(ticket, ticket.assignments[0]!)
    const stored = box.repo.tickets.get('t1')!.assignments[0]!
    expect(stored.outcome?.atomicTaskReceipt).toMatchObject({ atomicTaskId: 'atomic-1', ok: true })
    expect(stored.outcome?.artifactLinks).toEqual([{ path: 'out/report.md' }])
    const mirrorKeys = Object.keys(stored.delegation!)
    expect(mirrorKeys.every(key => /^[a-z][a-z0-9_]*$/.test(key))).toBe(true)
    expect(mirrorKeys).not.toContain('atomicTaskReceipt')
    expect(mirrorKeys).not.toContain('suggestedNextSteps')
    expect(mirrorKeys).not.toContain('artifactLinks')
    expect(mirrorKeys).not.toContain('outcome')
  })

  it('keeps the previous outcome when a quiet poll omits it', async () => {
    let body: Record<string, unknown> = pollBody({ atomicTaskReceipt: receipt })
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun(body)) }
    const box = harness(gateway)
    const ticket = runningTicket()
    box.repo.tickets.save(ticket)
    const reconcile = (box.a2a as unknown as { reconcile: (ticket: Ticket, assignment: Ticket['assignments'][number]) => Promise<void> }).reconcile.bind(box.a2a)
    await reconcile(ticket, ticket.assignments[0]!)
    expect(box.repo.tickets.get('t1')!.assignments[0]!.outcome?.atomicTaskReceipt?.ok).toBe(true)
    const writes = vi.spyOn(box.engine, 'assignmentDelegation')
    body = pollBody()
    await reconcile(box.repo.tickets.get('t1')!, box.repo.tickets.get('t1')!.assignments[0]!)
    expect(box.repo.tickets.get('t1')!.assignments[0]!.outcome?.atomicTaskReceipt?.ok).toBe(true)
    expect(writes).not.toHaveBeenCalled()
  })

  it('writes a new outcome even when the mirror itself is unchanged', async () => {
    let body: Record<string, unknown> = pollBody()
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun(body)) }
    const box = harness(gateway)
    const ticket = runningTicket()
    box.repo.tickets.save(ticket)
    const reconcile = (box.a2a as unknown as { reconcile: (ticket: Ticket, assignment: Ticket['assignments'][number]) => Promise<void> }).reconcile.bind(box.a2a)
    await reconcile(ticket, ticket.assignments[0]!)
    const writes = vi.spyOn(box.engine, 'assignmentDelegation')
    body = pollBody({ atomicTaskReceipt: receipt })
    await reconcile(box.repo.tickets.get('t1')!, box.repo.tickets.get('t1')!.assignments[0]!)
    expect(writes).toHaveBeenCalledTimes(1)
    expect(box.repo.tickets.get('t1')!.assignments[0]!.outcome?.atomicTaskReceipt?.atomicTaskId).toBe('atomic-1')
  })

  it('appends a compact gate suffix to a waiting report, and no next step when the gate failed', async () => {
    const waiting: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun({ jobId: 'job-1', executionStatus: 'completed', lifecycleMode: 'trial',
        resultRevision: 'rev-1', resultDigest: 'dig-1', atomicTaskReceipt: receipt, suggestedNextSteps: [{ taskId: 'next-1' }],
        artifactLinks: ['out/report.md'] })) }
    const box = harness(waiting)
    const ticket = runningTicket()
    box.repo.tickets.save(ticket)
    await (box.a2a as unknown as { reconcile: (ticket: Ticket, assignment: Ticket['assignments'][number]) => Promise<void> })
      .reconcile(ticket, ticket.assignments[0]!)
    const summary = box.repo.tickets.get('t1')!.assignments[0]!.report!.summary
    expect(summary).toContain('atomic task PASS atomic-1 (1/2 checks)')
    expect(summary).toContain('1 artifact')
    expect(summary).toContain('next: next-1')

    const failed: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => gatewayRun({ jobId: 'job-1', executionStatus: 'failed',
        atomicTaskReceipt: { ...receipt, ok: false }, suggestedNextSteps: [{ taskId: 'next-1' }] })) }
    const failedBox = harness(failed)
    const failedTicket = runningTicket()
    failedBox.repo.tickets.save(failedTicket)
    await (failedBox.a2a as unknown as { reconcile: (ticket: Ticket, assignment: Ticket['assignments'][number]) => Promise<void> })
      .reconcile(failedTicket, failedTicket.assignments[0]!)
    const failedSummary = failedBox.repo.tickets.get('t1')!.assignments[0]!.report!.summary
    expect(failedSummary).toContain('atomic task FAIL atomic-1 (1/2 checks)')
    expect(failedSummary).not.toContain('next:')
  })
})

describe('Coach inspect returns the compact receipt', () => {
  function delegated() {
    const { repo, engine } = world()
    const { ticketId } = engine.delegateTeamWork('g', undefined, 'build', 'build', undefined,
      { targetId: 'acp-1', atomicTaskId: 'atomic-1' }, 'pm')
    const ticket = repo.tickets.get(ticketId)!
    ticket.assignments[0]!.executor = 'a2a'
    ticket.assignments[0]!.delegation = { job_id: 'job-1', updated_at: at, status: 'completed', lifecycle_mode: 'trial' }
    repo.tickets.save(ticket)
    return { repo, engine, ticketId }
  }
  const gateway = (execution: unknown): CoachGatewayPort => ({
    executionGet: async () => execution, approvalsList: async () => [], ticketGet: async () => null,
    processAnswer: async () => ({}), executionReview: async () => ({}), executionContinue: async () => ({}),
    executionCancel: async () => ({}), sessionMessageSend: async () => ({}),
  })
  const inspect = (world: ReturnType<typeof delegated>, execution: unknown) =>
    coachTools({ superagent: world.engine.superagent('pm')!, store: world.repo, engine: world.engine, gateway: gateway(execution) })
      .find(tool => tool.name === 'superagent_ticket_inspect')!.execute({ ticket_id: world.ticketId }, signal()) as Promise<{
        atomic_task_receipt: unknown; suggested_next_steps: unknown[]; artifact_links: unknown[]; delegation: unknown }>

  it('extracts a completed receipt with its read-only suggestions and artifact links', async () => {
    const world = delegated()
    const view = await inspect(world, { jobId: 'job-1', executionStatus: 'completed',
      atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'atomic-1', ok: true, checks: [{ id: 'tests', ok: true }] },
      suggestedNextSteps: [{ taskId: 'next-1', when: 'now' }], artifactLinks: [{ label: 'report', path: 'out/report.md' }] })
    expect(view.atomic_task_receipt).toMatchObject({ atomicTaskId: 'atomic-1', ok: true })
    expect(view.suggested_next_steps).toEqual([{ taskId: 'next-1', when: 'now' }])
    expect(view.artifact_links).toEqual([{ label: 'report', path: 'out/report.md' }])
    expect(view.delegation).toMatchObject({ job_id: 'job-1' })
  })

  it('withholds suggestions from an unfinished execution, and falls back to the stored outcome', async () => {
    const world = delegated()
    const plain = await inspect(world, { jobId: 'job-1', executionStatus: 'working',
      atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'atomic-1', ok: true, checks: [] },
      suggestedNextSteps: [{ taskId: 'next-1' }] })
    expect(plain.atomic_task_receipt).toMatchObject({ atomicTaskId: 'atomic-1' })
    expect(plain.suggested_next_steps).toEqual([])
    const ticket = world.repo.tickets.get(world.ticketId)!
    ticket.assignments[0]!.outcome = { atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'stored-1', ok: true, checks: [] },
      suggestedNextSteps: [{ taskId: 'stored-next' }] }
    world.repo.tickets.save(ticket)
    const stored = await inspect(world, null)
    expect(stored.atomic_task_receipt).toMatchObject({ atomicTaskId: 'stored-1' })
    // The mirror says completed and the receipt passed, so the stored suggestion is surfaced.
    expect(stored.suggested_next_steps).toEqual([{ taskId: 'stored-next' }])
  })
})

describe('view projections', () => {
  function teamTicket(a2a: A2ADelegationSpec, outcome?: Ticket['assignments'][number]['outcome']): Ticket {
    return { id: 't1', title: 'Build', decisionId: '', channels: [],
      mandate: { strength: 'explicit', policyVersion: 'v', actor: { source: 'team', id: 'pm' }, scope: 'Build',
        basis: { via: 'team', team: 'g', task: 'direct:pm', lead: { source: 'team', id: 'lead' }, delegator: 'pm', a2a } },
      assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a',
        delegation: { job_id: 'job-1', updated_at: at, status: 'completed', lifecycle_mode: 'trial' },
        ...outcome ? { outcome } : {} }],
      inputs: [], undelivered: [], createdAt: at, updatedAt: at, origin: { triggerId: '', triggerIds: [] } }
  }
  const outcome = { atomicTaskReceipt: { schemaVersion: 1 as const, atomicTaskId: 'atomic-1', ok: true, checks: [{ id: 'tests', ok: true }] },
    suggestedNextSteps: [{ taskId: 'next-1' }], artifactLinks: [{ path: 'out/report.md' }] }

  it('projects the Stage 1 mandate fields and the compact outcome, double-gating the suggestions', () => {
    const view = ticketDelegation(teamTicket({ targetId: 'acp-1', sandboxMode: 'read-only', atomicTaskId: 'atomic-1',
      skillPack: ['ts', 'review'] }, outcome))!
    expect(view).toMatchObject({ sandboxMode: 'read-only', atomicTaskId: 'atomic-1', skillPack: ['ts', 'review'],
      atomicTaskReceipt: { atomicTaskId: 'atomic-1' }, artifactLinks: [{ path: 'out/report.md' }] })
    expect(view.suggestedNextSteps).toEqual([{ taskId: 'next-1' }])
    // A failed gate hides the suggestions even when a stored record carries them.
    const failed = ticketDelegation(teamTicket({ targetId: 'acp-1' },
      { ...outcome, atomicTaskReceipt: { ...outcome.atomicTaskReceipt, ok: false } }))!
    expect(failed.suggestedNextSteps).toBeUndefined()
    expect(failed.atomicTaskReceipt?.ok).toBe(false)
  })

  it('adds the compact Stage 1 badges to the roster row', () => {
    const { repo, engine } = world()
    const { ticketId } = engine.delegateTeamWork('g', undefined, 'build', 'build', undefined,
      { targetId: 'acp-1', sandboxMode: 'read-only', atomicTaskId: 'atomic-1' }, 'pm')
    const ticket = repo.tickets.get(ticketId)!
    ticket.assignments[0]!.executor = 'a2a'
    ticket.assignments[0]!.delegation = { job_id: 'job-1', updated_at: at, status: 'completed', lifecycle_mode: 'trial' }
    ticket.assignments[0]!.outcome = outcome
    repo.tickets.save(ticket)
    const row = superagentList({ tickets: repo.tickets, team: repo.team, get: () => undefined } as unknown as Store)
      .superagents.find(item => item.id === 'pm')!.workers!.find(worker => worker.ticketId === ticketId)!
    expect(row).toMatchObject({ sandboxMode: 'read-only', atomicTaskId: 'atomic-1', atomicTaskOk: true })
  })
})
