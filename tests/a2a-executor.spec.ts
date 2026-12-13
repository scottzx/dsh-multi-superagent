import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { EXECUTION_STATUSES, GOVERNANCE_PROPOSAL_KINDS, LIFECYCLE_MODES as PROTOCOL_LIFECYCLE_MODES, PROTOCOL_VERSION, type ActorRef as GovernanceActorRef } from '@1agents/dreammate-network'
import { Engine, MemoryRepositories, type A2ADelegationSpec, type Assignment, type Executor, type GovernanceActorRef as ExportedGovernanceActorRef, type Policy, type Ticket } from '../src/core/index.ts'
import { A2AExecutor, A2A_GATEWAY_URL, GatewayHttpError, GatewayProtocolError, GatewayRejectionError, HIGH_RISK, InvalidGatewayParameters,
  LIFECYCLE_MODES, MissingExecutionTarget,
  continueClientRequestId, createLoopbackGateway, delegationOf, delegationPrompt, gatewayRun, isFixedRoleTarget, isGatewayTargetId,
  isPermanentA2AFailure, jobBoundary, mapExecutionToReport, mirrorFrom, submitClientRequestId, toL0ExecutionStatus,
  type A2AExecutorHost, type A2AGatewayClient, type ExecutionSnapshot, type ExecutionSubmitRequest, type GatewayRun } from '../src/executor/a2a.ts'
import { mandateInstructions } from '../src/executor/messages.ts'

const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })
const at = '2026-01-01T00:00:00.000Z'
const defaultSpec: A2ADelegationSpec = { mode: 'trial', roleId: 'architect', targetId: 'acp-1', checks: ['pnpm test'], outputs: ['out.md'], peerJobId: 'peer-1', caseId: 'case-1' }
function teamMandate(a2a: A2ADelegationSpec = defaultSpec): Ticket['mandate'] {
  return { strength: 'explicit', policyVersion: 'v', actor: { source: 'team', id: 'alice' }, scope: 'Build',
    basis: { via: 'team', team: 'dev', task: 'task-1', lead: { source: 'team', id: 'alice' }, delegator: 'alice', a2a } }
}
function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 't1', title: 'Build', decisionId: '', mandate: teamMandate(), channels: [],
    assignments: [{ id: 'a1', state: 'pending', createdAt: at }],
    inputs: [{ id: 'i1', kind: 'text', text: 'do the work', at }], undelivered: ['i1'],
    createdAt: at, updatedAt: at, origin: { triggerId: '', triggerIds: [] }, ...overrides,
  }
}
function mirror(overrides: Partial<NonNullable<Assignment['delegation']>> = {}): NonNullable<Assignment['delegation']> {
  return { job_id: 'job-old', attempt_id: 'attempt-old', role_id: 'architect', lifecycle_mode: 'trial', status: 'failed', updated_at: at, ...overrides }
}
function run(overrides: Partial<GatewayRun> & { jobId?: string } = {}): GatewayRun {
  return { jobId: 'job-1', attemptId: 'attempt-1', a2aTaskId: 'task-1', sessionId: 'sess-1', submissionUnknown: false, snapshot: { status: 'queued' }, ...overrides }
}

function harness(gateway: A2AGatewayClient, roles: Record<string, string> = {}, defaultTargetId?: string,
  options: { paused?: () => boolean; closing?: () => boolean; directories?: Record<string, string>;
    formatInput?: A2AExecutorHost['formatInput']; defaultDirectory?: string; relay?: A2AExecutorHost['relay']
    workbenchEvents?: NonNullable<A2AExecutorHost['workbenchEvents']>
    activateWorkspace?: A2AExecutorHost['activateWorkspace']; onWorkspaceEvent?: A2AExecutorHost['onWorkspaceEvent']
    warn?: A2AExecutorHost['warn'] } = {}) {
  const repo = new MemoryRepositories()
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor: { request: vi.fn() }, executor,
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
  const handlers = new Map<string, (payload: { ticketId: string; assignmentId: string }) => Promise<void>>()
  const effects = { enqueue: vi.fn(), handle: (kind: string, fn: (payload: { ticketId: string; assignmentId: string }) => Promise<void>) => { handlers.set(kind, fn) } }
  const host: A2AExecutorHost = {
    engine, store: { tickets: repo.tickets, afterCommit: action => { action() } },
    effects: effects as unknown as A2AExecutorHost['effects'], gateway, paused: options.paused ?? (() => false), closing: options.closing ?? (() => false),
    superagent: id => {
      const roleId = roles[id]
      const directory = options.directories?.[id]
      if (!roleId && directory === undefined) return undefined
      return { ...roleId ? { acpRoleId: roleId } : {}, ...directory !== undefined ? { directory } : {} }
    },
    originSessionId: current => current.mandate.basis.via === 'team' && current.mandate.basis.delegator ? `superagent-${current.mandate.basis.delegator}` : 'master',
    ...defaultTargetId ? { defaultTargetId } : {},
    ...options.formatInput ? { formatInput: options.formatInput } : {},
    ...options.defaultDirectory !== undefined ? { defaultDirectory: () => options.defaultDirectory } : {},
    ...options.relay ? { relay: options.relay } : {},
    ...options.workbenchEvents ? { workbenchEvents: options.workbenchEvents } : {},
    ...options.activateWorkspace ? { activateWorkspace: options.activateWorkspace } : {},
    ...options.onWorkspaceEvent ? { onWorkspaceEvent: options.onWorkspaceEvent } : {},
    ...options.warn ? { warn: options.warn } : {},
  }
  const a2a = new A2AExecutor(host)
  return { repo, engine, a2a, handlers, gateway, effects, interrupted: vi.spyOn(engine, 'assignmentInterrupted') }
}
async function launch(box: ReturnType<typeof harness>, value: Ticket = ticket()): Promise<Ticket> {
  box.repo.tickets.save(value)
  await box.handlers.get('a2a-launch')!({ ticketId: value.id, assignmentId: value.assignments.at(-1)!.id })
  return box.repo.tickets.get(value.id)!
}
/** A gateway that accepts every submit as a new queued job and records no snapshot of its own. */
const plainGateway = (): A2AGatewayClient => ({ execution_submit: vi.fn(async () => run()), execution_continue: vi.fn(),
  execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) })
/** The prompt of the last `execution_submit`. */
const lastSubmitPrompt = (gateway: A2AGatewayClient) =>
  ((gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as ExecutionSubmitRequest).input.prompt

describe('L2 to L1 status mapping', () => {
  const mapped = (snapshot: ExecutionSnapshot) => mapExecutionToReport(snapshot)
  it('keeps queued and running quiet, and treats an unknown status the same way', () => {
    expect(mapped({ status: 'queued' })).toEqual({ state: 'progress', mirrorOnly: true })
    expect(mapped({ status: 'running' })).toEqual({ state: 'progress', mirrorOnly: true })
    expect(mapped({ status: 'completed' })).toEqual({ state: 'progress', mirrorOnly: true })
    expect(mapped({})).toEqual({ state: 'progress', mirrorOnly: true })
    expect(toL0ExecutionStatus('submitted')).toBe('queued')
    expect(toL0ExecutionStatus('working')).toBe('running')
    expect(toL0ExecutionStatus('self_checking')).toBe('running')
    expect(toL0ExecutionStatus('reviewing')).toBe('running')
    expect(toL0ExecutionStatus('reopened')).toBe('running')
    expect(toL0ExecutionStatus('input_required')).toBe('waiting_for_user')
    expect(toL0ExecutionStatus('auth_required')).toBe('waiting_for_user')
    expect(toL0ExecutionStatus('accepted')).toBe('completed')
    expect(toL0ExecutionStatus('rejected')).toBe('failed')
    expect(toL0ExecutionStatus('cancelled')).toBe('canceled')
    expect(toL0ExecutionStatus('submission_unknown')).toBeUndefined()
    expect(toL0ExecutionStatus('not-a-real-status')).toBeUndefined()
    expect(mapExecutionToReport({ status: toL0ExecutionStatus('input_required') }).state).toBe('waiting')
    expect(mapExecutionToReport({ status: toL0ExecutionStatus('auth_required') }).state).toBe('waiting')
    expect(mapExecutionToReport({ status: toL0ExecutionStatus('rejected') }).state).toBe('failed')
  })
  it('waits without a question, and blocks only for a dual-key proposal or an escalation', () => {
    expect(mapped({ status: 'waiting_for_user', requires_user_action: 'Pick a contact' })).toEqual({ state: 'waiting', question: 'Pick a contact', mirrorOnly: false })
    expect(mapped({ status: 'waiting_for_user', pending_proposal_count: 2 }).question).toContain('2 proposals')
    expect(mapped({ status: 'waiting_for_user' })).toEqual({ state: 'waiting', mirrorOnly: false })
    expect(mapped({ status: 'running', review_status: 'pending' })).toEqual({ state: 'waiting', mirrorOnly: false })
    expect(mapped({ status: 'running', pending_approval_id: 'apr-coach' })).toEqual({ state: 'waiting', mirrorOnly: false })
    expect(mapped({ status: 'running', pending_approval_id: 'apr-1' })).toEqual({ state: 'waiting', mirrorOnly: false })
    expect(mapped({ status: 'running', pending_proposal_count: 1, proposals: [{ kind: 'question' }] })).toEqual({ state: 'waiting', mirrorOnly: false })
    expect(mapped({ status: 'running', proposals: [{ kind: 'permission_escalation' }] })).toMatchObject({ state: 'blocked', mirrorOnly: false })
    expect(mapped({ proposals: [{ kind: 'eval_change' }, { kind: 'promote_formal' }] }).question).toContain('eval_change')
    expect(mapped({ status: 'running', escalated: true, requires_user_action: 'Approve the role' })).toEqual({ state: 'blocked', question: 'Approve the role', mirrorOnly: false })
    expect(mapped({ escalated_to_human: true }).question).toBe('A person must decide before this delegation can continue.')
  })
  it('maps an accepted frozen result to ready, and terminal failures to failed or dropped', () => {
    expect(mapped({ status: 'running', review_status: 'accepted', result_revision: 'rev-1', result_digest: 'dig-1' })).toEqual({ state: 'ready', mirrorOnly: false })
    expect(mapped({ status: 'completed', review_status: 'accepted', result_revision: 'result-1', result_digest: 'dig-1' })).toEqual({ state: 'ready', mirrorOnly: false })
    expect(mapped({ review_status: 'accepted' })).toEqual({ state: 'progress', mirrorOnly: true })
    expect(mapped({ status: 'failed', summary: 'boom' })).toEqual({ state: 'failed', mirrorOnly: false })
    expect(mapped({ status: 'canceled' })).toEqual({ state: 'dropped', mirrorOnly: false })
    expect(mapped({ status: 'failed', review_status: 'accepted', result_revision: 'rev-1', result_digest: 'dig-1' }).state).toBe('failed')
  })
  it('wakes Coach acceptance when a completed job has a frozen result and review is not accepted', () => {
    const waiting = { state: 'waiting', mirrorOnly: false }
    expect(mapped({ status: 'completed', result_revision: 'result-1', result_digest: 'dig-1' })).toEqual(waiting)
    expect(mapped({ status: 'completed', result_revision: 'result-1', result_digest: 'dig-1', review_status: null })).toEqual(waiting)
    expect(mapped({ status: 'completed', result_revision: 'result-1', result_digest: 'dig-1', review_status: null })).not.toHaveProperty('question')
    expect(mapped({ status: 'completed', result_revision: 'result-1' })).toEqual({ state: 'progress', mirrorOnly: true })
    expect(mapped({ status: 'completed', result_digest: 'dig-1' })).toEqual({ state: 'progress', mirrorOnly: true })
    expect(mapped({ status: 'completed', result_revision: 'result-1', result_digest: 'dig-1', escalated: true }).state).toBe('blocked')
  })
})

describe('job id boundary', () => {
  const next = { mode: 'trial' as const, roleId: 'architect' }
  const boundary = (previous?: Assignment['delegation'], extra: Partial<Parameters<typeof jobBoundary>[0]> = {}) =>
    jobBoundary({ ticketId: 't1', live: true, next, previous, ...extra })
  it('continues a failed or rework job and opens a new one when the previous job cannot continue', () => {
    expect(boundary()).toEqual({ kind: 'submit' })
    expect(boundary(mirror())).toEqual({ kind: 'continue', jobId: 'job-old' })
    expect(boundary(mirror({ status: 'running', review_status: 'changes_requested' }))).toEqual({ kind: 'continue', jobId: 'job-old' })
    expect(boundary(mirror({ status: 'completed', review_status: 'changes_requested' }))).toEqual({ kind: 'continue', jobId: 'job-old' })
    expect(boundary(mirror({ status: 'canceled' }))).toEqual({ kind: 'submit', replacesJobRef: { sourceId: 't1', jobId: 'job-old' } })
    expect(boundary(mirror({ status: 'running' }), { submissionUnknown: true })).toEqual({ kind: 'submit', replacesJobRef: { sourceId: 't1', jobId: 'job-old' } })
    expect(boundary(mirror({ status: 'completed', review_status: 'pending' }))).toEqual({ kind: 'submit', replacesJobRef: { sourceId: 't1', jobId: 'job-old' } })
    expect(boundary(mirror({ lifecycle_mode: 'formal' }))).toEqual({ kind: 'submit' })
    expect(boundary(mirror({ role_id: 'reviewer' }))).toEqual({ kind: 'submit' })
  })
  it('does not treat an omitted next.mode as a switch off an existing trial or formal job', () => {
    const next = { roleId: 'architect' }
    const continued = (lifecycle_mode: 'trial' | 'formal') =>
      jobBoundary({ ticketId: 't1', live: true, next, previous: mirror({ lifecycle_mode }) })
    expect(continued('trial')).toEqual({ kind: 'continue', jobId: 'job-old' })
    expect(continued('formal')).toEqual({ kind: 'continue', jobId: 'job-old' })
    expect(jobBoundary({ ticketId: 't1', live: true, next: { mode: 'formal', roleId: 'architect' }, previous: mirror({ lifecycle_mode: 'trial' }) }))
      .toEqual({ kind: 'submit' })
  })
  it('opens a replacement job after an accepted or completed result', () => {
    expect(boundary(mirror({ status: 'completed', review_status: 'accepted', result_revision: 'rev-1', result_digest: 'dig-1' }))).toEqual({
      kind: 'submit', replacesJobRef: { sourceId: 't1', jobId: 'job-old' } })
    expect(boundary(mirror({ status: 'completed' }))).toEqual({ kind: 'submit', replacesJobRef: { sourceId: 't1', jobId: 'job-old' } })
    expect(boundary(undefined, { replacesJobId: 'job-explicit' })).toEqual({ kind: 'submit', replacesJobRef: { sourceId: 't1', jobId: 'job-explicit' } })
    expect(boundary(mirror(), { live: false })).toEqual({ kind: 'submit' })
  })
})

describe('loopback gateway', () => {
  it('posts execution_submit to the loopback invoke route and reads backendRunRef.sessionId', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { method: string; params: { includeDelegationMirror?: boolean } }
      if (sent.method === 'execution_get' && sent.params.includeDelegationMirror) {
        return new Response(JSON.stringify({ error: 'Invalid method parameters' }), { status: 400 })
      }
      if (sent.method === 'execution_get') {
        return new Response(JSON.stringify({
          jobId: 'job-9', executionStatus: 'input_required', submissionStatus: 'submission_unknown',
          businessAcceptance: { reviewStatus: 'pending' }, result: { resultRevision: 'rev-9', resultDigest: 'dig-9' },
          backendRunRef: { sessionId: 'sess-9', taskId: 'task-9' },
          delegationMirror: { job_id: 'job-9', updated_at: at, status: 'queued', session_id: 'sess-mirror', a2a_task_id: 'task-mirror' },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        jobId: 'job-9', attemptId: 'attempt-9', executionStatus: 'queued', backendRunRef: { sessionId: 'sess-9', taskId: 'task-9' },
      }), { status: 200 })
    })
    const client = createLoopbackGateway({ fetch: fetch as typeof globalThis.fetch })
    const submitted = await client.execution_submit({
      originSessionId: 'superagent-alice', targetId: 'acp-1', clientRequestId: 'a2a-submit:t1:a1', title: 'Build', caseId: 'case-9',
      input: { prompt: 'build', roleId: 'architect', peerJobId: 'peer-9' },
    })
    expect(submitted).toMatchObject({ jobId: 'job-9', attemptId: 'attempt-9', sessionId: 'sess-9', a2aTaskId: 'task-9', snapshot: { status: 'queued' } })
    const body = JSON.parse(String((fetch.mock.calls[0] as unknown as [string, { body: string }])[1].body)) as { method: string; service_id?: string; params: Record<string, unknown> }
    expect(body.method).toBe('execution_submit')
    expect(body.service_id).toBeUndefined()
    expect(body.params).toMatchObject({ originSessionId: 'superagent-alice', clientRequestId: 'a2a-submit:t1:a1', targetId: 'acp-1', caseId: 'case-9' })
    expect(fetch).toHaveBeenCalledWith(`${A2A_GATEWAY_URL}/invoke`, expect.objectContaining({ method: 'POST' }))
    const read = await client.execution_get({ originSessionId: 'superagent-alice', jobId: 'job-9' })
    expect(read.delegationMirror).toMatchObject({ job_id: 'job-9', status: 'queued', session_id: 'sess-mirror', a2a_task_id: 'task-mirror' })
    expect(read.delegationMirror).not.toHaveProperty('task_id')
    expect(read.submissionUnknown).toBe(true)
    expect(read.snapshot).toMatchObject({ status: 'waiting_for_user', review_status: 'pending', result_revision: 'rev-9', result_digest: 'dig-9' })
    expect(gatewayRun({ executionStatus: 'rejected', businessAcceptance: { reviewStatus: 'accepted' }, result: { resultRevision: 'r', resultDigest: 'd' } }, 'job-2').snapshot)
      .toMatchObject({ status: 'failed', review_status: 'accepted', result_revision: 'r', result_digest: 'd' })
  })
  it('reads an accepted review from delegationMirror when the body omits it', () => {
    const parsed = gatewayRun({
      jobId: 'job-mirror', executionStatus: 'completed', resultSummary: 'built',
      delegationMirror: {
        job_id: 'job-mirror', updated_at: at, status: 'completed', review_status: 'accepted',
        result_revision: 'result-1', result_digest: 'dig-1', pending_approval_id: null, pending_proposal_count: 0,
      },
    })
    expect(parsed.snapshot.review_status).toBe('accepted')
    expect(parsed.snapshot).toMatchObject({ status: 'completed', summary: 'built' })
    expect(parsed.delegationMirror?.review_status).toBe('accepted')
    const pendingWins = gatewayRun({
      jobId: 'job-top', businessAcceptance: { reviewStatus: 'pending' },
      delegationMirror: { job_id: 'job-top', updated_at: at, review_status: 'accepted' },
    })
    expect(pendingWins.snapshot.review_status).toBe('pending')
  })
  it('accepts a frozen result carried only by delegationMirror, and ignores a stale accepted review', () => {
    const onlyMirror = gatewayRun({
      jobId: 'job-1', executionStatus: 'completed',
      delegationMirror: {
        job_id: 'job-1', updated_at: at, status: 'completed', review_status: 'accepted',
        result_revision: 'result-1', result_digest: 'dig-1',
      },
    })
    expect(onlyMirror.snapshot).toMatchObject({
      status: 'completed', result_revision: 'result-1', result_digest: 'dig-1', review_status: 'accepted',
    })
    expect(mapExecutionToReport(onlyMirror.snapshot)).toEqual({ state: 'ready', mirrorOnly: false })
    const stale = gatewayRun({
      jobId: 'job-2', executionStatus: 'completed',
      result: { resultRevision: 'result-2', resultDigest: 'dig-2' },
      delegationMirror: {
        job_id: 'job-2', updated_at: at, status: 'completed', review_status: 'accepted',
        result_revision: 'result-1', result_digest: 'dig-1',
      },
    })
    expect(stale.snapshot).toMatchObject({ status: 'completed', result_revision: 'result-2', result_digest: 'dig-2' })
    expect(stale.snapshot.review_status).toBeUndefined()
    expect(mapExecutionToReport(stale.snapshot)).toEqual({ state: 'waiting', mirrorOnly: false })
    const kept = mirrorFrom('job-1', 'attempt-1', run({
      delegationMirror: { job_id: 'job-1', updated_at: at, status: 'completed', review_status: 'accepted', result_revision: 'result-1', result_digest: 'dig-1' },
      snapshot: { status: 'completed', result_revision: 'result-1', result_digest: 'dig-1' },
    }), { mode: 'trial' }, at)
    expect(kept).toMatchObject({ result_revision: 'result-1', result_digest: 'dig-1', review_status: 'accepted' })
    const moved = mirrorFrom('job-2', 'attempt-2', run({
      delegationMirror: { job_id: 'job-2', updated_at: at, status: 'completed', review_status: 'accepted', result_revision: 'result-1', result_digest: 'dig-1' },
      snapshot: { status: 'completed', result_revision: 'result-2', result_digest: 'dig-2' },
    }), { mode: 'trial' }, at)
    expect(moved.result_revision).toBe('result-2')
    expect(moved.result_digest).toBe('dig-2')
    expect(moved.review_status).toBeUndefined()
  })
  it('treats a 2xx whose body names an error as the gateway\'s refusal, and fails the launch instead of retrying', async () => {
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const { method } = JSON.parse(String(init?.body)) as { method: string }
      // The gateway took the HTTP call and refused the request itself: only the submit is answered that way.
      return method === 'execution_submit'
        ? new Response(JSON.stringify({ error: 'target disabled' }), { status: 200 })
        : new Response(JSON.stringify({ targetId: 'acp-1', kind: 'host' }), { status: 200 })
    })
    const gateway = createLoopbackGateway({ fetch: fetch as typeof globalThis.fetch })
    const refusal = await gateway.execution_submit({ originSessionId: 'superagent-alice', targetId: 'acp-1',
      clientRequestId: 'a2a-submit:t1:a1', input: { prompt: 'build' } }).then(() => undefined, (error: unknown) => error)
    expect(refusal).toBeInstanceOf(GatewayRejectionError)
    expect(isPermanentA2AFailure(refusal)).toBe(true)
    // A definite rejection fails the Ticket at once; the launch effect does not rethrow, so nothing retries it.
    const submits = () => fetch.mock.calls.filter(([, init]) => (JSON.parse(String(init?.body)) as { method: string }).method === 'execution_submit')
    const before = submits().length
    const box = harness(gateway)
    box.repo.tickets.save(ticket({ id: 't-refused-body' }))
    await box.handlers.get('a2a-launch')!({ ticketId: 't-refused-body', assignmentId: 'a1' })
    expect(box.repo.tickets.get('t-refused-body')!.assignments[0]!.report).toMatchObject({ state: 'failed',
      summary: expect.stringContaining('target disabled') })
    // The launch submitted once and was refused: no retry followed.
    expect(submits()).toHaveLength(before + 1)
  })
})

describe('implicit lifecycle mode', () => {
  it('omits input.lifecycleMode when the spec names none and falls back to trial without a gateway mirror', async () => {
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(async () => run()), execution_continue: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) }
    const box = harness(gateway)
    const stored = await launch(box, ticket({ mandate: teamMandate({ targetId: 'legacy:scott-mac-dsh', roleId: 'architect' }) }))
    const submitted = (gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { input: { lifecycleMode?: string; prompt: string } }
    expect(submitted.input).not.toHaveProperty('lifecycleMode')
    expect(submitted.input.prompt).not.toContain('A2A mode')
    expect(submitted.input.prompt).toContain('A2A role: architect')
    expect(stored.assignments[0]!.delegation).toMatchObject({ lifecycle_mode: 'trial', role_id: 'architect', target_id: 'legacy:scott-mac-dsh' })
    expect(delegationOf(stored, () => undefined).mode).toBeUndefined()
    expect(delegationPrompt('do the work', {})).not.toContain('A2A mode')
    expect(delegationPrompt('do the work', { mode: 'trial' })).toContain('A2A mode: trial')
    expect(delegationPrompt('do the work', { mode: 'formal' })).toContain('A2A mode: formal')
    expect(mirrorFrom('job-1', 'attempt-1', run(), { targetId: 'legacy:scott-mac-dsh' }, at).lifecycle_mode).toBe('trial')
    expect(mirrorFrom('job-1', 'attempt-1', run(), { targetId: 'legacy:scott-mac-dsh' }, at, mirror({ lifecycle_mode: 'formal' })).lifecycle_mode).toBe('formal')
    expect(mirrorFrom('job-1', 'attempt-1', run(), { mode: 'formal' }, at, mirror({ lifecycle_mode: 'trial' })).lifecycle_mode).toBe('formal')
    expect(mirrorFrom('job-1', 'attempt-1', run({ delegationMirror: { job_id: 'job-1', updated_at: at, lifecycle_mode: 'formal' } }), {}, at).lifecycle_mode).toBe('formal')
  })
  it('still forwards an explicit trial or formal lifecycleMode', async () => {
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(async () => run()), execution_continue: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) }
    const box = harness(gateway)
    const sent = () => (gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as { input: { lifecycleMode?: string; prompt: string } }
    await launch(box, ticket({ id: 't-trial', mandate: teamMandate({ mode: 'trial', targetId: 'legacy:scott-mac-dsh' }) }))
    expect(sent().input.lifecycleMode).toBe('trial')
    expect(sent().input.prompt).toContain('A2A mode: trial')
    expect(box.repo.tickets.get('t-trial')!.assignments[0]!.delegation?.lifecycle_mode).toBe('trial')
    await launch(box, ticket({ id: 't-formal', mandate: teamMandate({ mode: 'formal', targetId: 'legacy:scott-mac-dsh' }) }))
    expect(sent().input.lifecycleMode).toBe('formal')
    expect(sent().input.prompt).toContain('A2A mode: formal')
    expect(box.repo.tickets.get('t-formal')!.assignments[0]!.delegation?.lifecycle_mode).toBe('formal')
  })
})

describe('A2A executor', () => {
  it('writes backendRunRef.sessionId onto the assignment before reporting, and does not prepare a directory', async () => {
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(async () => run()), execution_continue: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) }
    const box = harness(gateway)
    const delegation = vi.spyOn(box.engine, 'assignmentDelegation')
    const started = vi.spyOn(box.engine, 'assignmentStarted')
    const stored = await launch(box)
    expect(box.a2a.prepare(stored).execution).toBeUndefined()
    expect(delegation).toHaveBeenCalledTimes(1)
    expect(started.mock.invocationCallOrder[0]).toBeGreaterThan(delegation.mock.invocationCallOrder[0]!)
    expect(stored.assignments[0]).toMatchObject({ state: 'running', executor: 'a2a', delegation: { job_id: 'job-1', attempt_id: 'attempt-1', a2a_task_id: 'task-1', session_id: 'sess-1', lifecycle_mode: 'trial', role_id: 'architect', status: 'queued' } })
    expect(gateway.execution_submit).toHaveBeenCalledWith(expect.objectContaining({
      originSessionId: 'superagent-alice', targetId: 'acp-1', clientRequestId: submitClientRequestId('t1', 'a1'), caseId: 'case-1',
      input: expect.objectContaining({ roleId: 'architect', peerJobId: 'peer-1', lifecycleMode: 'trial', prompt: expect.stringContaining('A2A mode: trial') }),
    }))
    const submitted = (gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { input: { prompt: string } }
    expect(submitted.input.prompt).toContain('pnpm test')
    expect(submitted.input.prompt).toContain('out.md')
    expect(submitted).not.toHaveProperty('mode')
    expect(submitted).not.toHaveProperty('checks')
    expect(submitted).not.toHaveProperty('service_id')
    expect(gateway.execution_continue).not.toHaveBeenCalled()
    expect(stored.assignments[0]!.report).toBeUndefined()
  })
  it('fills input.cwd from the project the delegator is responsible for when the ticket has none, and lets spec.cwd override it', async () => {
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(async () => run()), execution_continue: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) }
    const box = harness(gateway, {}, 'legacy:scott-mac-dsh', { directories: { alice: '/srv/alice' } })
    const submitted = () => (gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as { input: { cwd?: string } }
    const mandate = (cwd?: string) => teamMandate({ mode: 'formal', targetId: 'legacy:scott-mac-dsh', ...cwd ? { cwd } : {} })
    await launch(box, ticket({ id: 't-inherit', mandate: mandate() }))
    expect(submitted().input.cwd).toBe('/srv/alice')
    await launch(box, ticket({ id: 't-exec', mandate: mandate(), execution: { name: 'local', directory: '/ticket/work', assignment: '' } }))
    expect(submitted().input.cwd).toBe('/ticket/work')
    await launch(box, ticket({ id: 't-spec', mandate: mandate('/override'), execution: { name: 'local', directory: '/ticket/work', assignment: '' } }))
    expect(submitted().input.cwd).toBe('/override')
    await launch(box, ticket({ id: 't-rel', mandate: mandate(), execution: { name: 'local', directory: 'relative/work', assignment: '' } }))
    expect(submitted().input.cwd).toBe('/srv/alice')
    const nowhere = harness(gateway, {}, 'legacy:scott-mac-dsh', { directories: { alice: 'relative/alice' } })
    await launch(nowhere, ticket({ id: 't-none', mandate: mandate() }))
    expect(submitted().input.cwd).toBeUndefined()
  })
  it('continues the same job for a failed retry and opens a replacement after accept', async () => {
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(async () => run({ jobId: 'job-new', sessionId: 'sess-new' })),
      execution_continue: vi.fn(async request => run({ jobId: request.jobId, attemptId: 'attempt-next', sessionId: 'sess-kept' })),
      execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}),
    }
    const box = harness(gateway)
    const failed = ticket({ assignments: [
      { id: 'a0', state: 'ended', createdAt: at, executor: 'a2a', delegation: mirror() },
      { id: 'a1', state: 'pending', createdAt: at },
    ] })
    const continued = await launch(box, failed)
    expect(gateway.execution_continue).toHaveBeenCalledWith(expect.objectContaining({
      originSessionId: 'superagent-alice', jobId: 'job-old', clientRequestId: continueClientRequestId('t1', 'a1', 'launch'),
      input: { prompt: expect.stringContaining('do the work') },
    }))
    expect(continued.assignments[1]!.delegation).toMatchObject({ job_id: 'job-old', attempt_id: 'attempt-next', session_id: 'sess-kept' })
    const accepted = ticket({ id: 't2', assignments: [
      { id: 'b0', state: 'ended', createdAt: at, executor: 'a2a', delegation: mirror({ status: 'completed', review_status: 'accepted', result_revision: 'rev-1', result_digest: 'dig-1' }) },
      { id: 'b1', state: 'pending', createdAt: at },
    ] })
    await launch(box, accepted)
    expect(gateway.execution_submit).toHaveBeenCalledWith(expect.objectContaining({ replacesJobRef: { sourceId: 't2', jobId: 'job-old' } }))
  })
  it('opens a new job when the mode or role changes, and when the previous job was canceled or submission_unknown', async () => {
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(async () => run({ jobId: 'job-next' })),
      execution_continue: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}),
    }
    const box = harness(gateway, { alice: 'from-role' })
    const switched = ticket({ mandate: teamMandate({ mode: 'formal', roleId: 'reviewer', targetId: 'acp-1' }), assignments: [
      { id: 'a0', state: 'ended', createdAt: at, executor: 'a2a', delegation: mirror() },
      { id: 'a1', state: 'pending', createdAt: at },
    ] })
    await launch(box, switched)
    expect(gateway.execution_continue).not.toHaveBeenCalled()
    expect(gateway.execution_submit).toHaveBeenCalledWith(expect.objectContaining({
      originSessionId: 'superagent-alice', clientRequestId: submitClientRequestId('t1', 'a1'),
      input: expect.objectContaining({ roleId: 'reviewer', lifecycleMode: 'formal', prompt: expect.stringContaining('A2A mode: formal') }),
    }))
    expect((gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls[0]![0].replacesJobRef).toBeUndefined()
    const canceled = ticket({ id: 't3', assignments: [
      { id: 'c0', state: 'ended', createdAt: at, executor: 'a2a', delegation: mirror({ status: 'canceled' }) },
      { id: 'c1', state: 'pending', createdAt: at },
    ] })
    await launch(box, canceled)
    const unknown = ticket({ id: 't4', mandate: teamMandate({ mode: 'trial', roleId: 'from-role', targetId: 'acp-1' }), assignments: [
      { id: 'd0', state: 'ended', createdAt: at, executor: 'a2a', a2aSubmissionUnknown: true, delegation: mirror({ status: 'running', role_id: 'from-role' }) },
      { id: 'd1', state: 'pending', createdAt: at },
    ] })
    await launch(box, unknown)
    expect(gateway.execution_continue).not.toHaveBeenCalled()
    expect(gateway.execution_submit).toHaveBeenCalledTimes(3)
  })
  it('reconciles a restart from execution_get and never interrupts a live A2A assignment', async () => {
    const scenarios: { snapshot: ExecutionSnapshot; report?: string; attention?: boolean }[] = [
      { snapshot: { status: 'running' } },
      { snapshot: { status: 'waiting_for_user', requires_user_action: 'Pick one' }, report: 'waiting', attention: true },
      { snapshot: { status: 'running', proposals: [{ kind: 'promote_formal' }], requires_user_action: 'Promote?' }, report: 'blocked', attention: true },
      { snapshot: { status: 'failed', summary: 'remote failed' }, report: 'failed' },
      { snapshot: { status: 'canceled' }, report: 'dropped' },
      { snapshot: { review_status: 'accepted', result_revision: 'rev-9', result_digest: 'dig-9' }, report: 'ready' },
      { snapshot: {} },
    ]
    for (const [index, scenario] of scenarios.entries()) {
      const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_get: vi.fn(async () => run({ snapshot: scenario.snapshot })), execution_cancel: vi.fn(async () => {}) }
      const box = harness(gateway)
      box.repo.tickets.save(ticket({ id: `r${index}`, assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a', delegation: mirror({ job_id: `job-${index}`, status: 'running' }) }] }))
      box.a2a.resume()
      await box.a2a.settled()
      const stored = box.repo.tickets.get(`r${index}`)!
      expect(box.interrupted).not.toHaveBeenCalled()
      expect(gateway.execution_get).toHaveBeenCalledWith({ originSessionId: 'superagent-alice', jobId: `job-${index}` })
      if (!scenario.report) {
        expect(stored.assignments[0]!.state).toBe('running')
        expect(stored.assignments[0]!.report).toBeUndefined()
        expect(stored.attention).toBeUndefined()
      } else if (scenario.report === 'dropped') {
        expect(stored.ended?.outcome).toBe('dropped')
      } else if (scenario.report === 'ready') {
        expect(stored.ended?.outcome).toBe('completed')
        expect(stored.assignments[0]!.delegation).toMatchObject({ result_revision: 'rev-9', result_digest: 'dig-9' })
      } else {
        expect(stored.assignments[0]!.report?.state).toBe(scenario.report)
        expect(!!stored.attention).toBe(!!scenario.attention)
        if (scenario.attention) expect(stored.attention?.question).toBeTruthy()
      }
    }
  })
  it('does not report ready twice for the same frozen result', async () => {
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_get: vi.fn(async () => run({ snapshot: { review_status: 'accepted', result_revision: 'rev-1', result_digest: 'dig-1' } })), execution_cancel: vi.fn(async () => {}) }
    const box = harness(gateway)
    box.repo.tickets.save(ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a', report: { state: 'ready', summary: 'done', at },
      delegation: mirror({ status: 'completed', review_status: 'accepted', result_revision: 'rev-1', result_digest: 'dig-1' }) }] }))
    const report = vi.spyOn(box.engine, 'report')
    box.a2a.resume()
    await box.a2a.settled()
    expect(report).not.toHaveBeenCalled()
    expect(box.repo.tickets.get('t1')!.ended).toBeUndefined()
  })
  it('does not write the delegation mirror again when a later poll is unchanged', async () => {
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => run({ snapshot: { status: 'running' } })) }
    const box = harness(gateway)
    box.repo.tickets.save(ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a', delegation: mirror({ status: 'queued' }) }] }))
    const write = vi.spyOn(box.engine, 'assignmentDelegation')
    await box.a2a.pollOnce()
    expect(write).toHaveBeenCalledTimes(1)
    const updatedAt = box.repo.tickets.get('t1')!.updatedAt
    write.mockClear()
    await box.a2a.pollOnce()
    expect(write).not.toHaveBeenCalled()
    expect(box.repo.tickets.get('t1')!.updatedAt).toBe(updatedAt)
    expect(box.repo.tickets.get('t1')!.assignments[0]!.delegation?.status).toBe('running')
  })
  it('arms no interval at all: a resume reads once and schedules nothing', () => {
    // The five-second poll is gone for good, so the executor must never touch `setInterval` — not on resume, not on dispose.
    const spy = vi.spyOn(globalThis, 'setInterval')
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(), execution_continue: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) }
    const plain = harness(gateway)
    plain.a2a.resume()
    expect(spy).not.toHaveBeenCalled()
    plain.a2a.pollOnce()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
    plain.a2a.dispose()
  })
  it('reads running jobs on demand, and holds no timer at all', async () => {
    // Step 1 removed the five-second poll: a running job is read when startup reconciles it (or when an operator asks), never
    // by an interval. This test pins both halves — the reconcile itself still lands the report, and nothing fires on its own.
    vi.useFakeTimers()
    try {
      let phase: 'quiet' | 'live' = 'quiet'
      const gateway: A2AGatewayClient = {
        execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
        execution_get: vi.fn(async request => run({ jobId: request.jobId, snapshot: phase === 'quiet' ? { status: 'running' }
          : request.jobId === 'job-wait' ? { status: 'waiting_for_user', requires_user_action: 'Pick one' }
            : { status: 'completed', review_status: 'accepted', result_revision: 'rev-9', result_digest: 'dig-9' } })),
      }
      const running = (id: string, jobId: string) => ticket({ id, assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a' as const,
        delegation: mirror({ job_id: jobId, status: 'running' }) }] })
      const box = harness(gateway, {})
      box.repo.tickets.save(running('tw', 'job-wait'))
      box.repo.tickets.save(running('ta', 'job-ok'))
      // A resumed executor reconciles what is already running, and reads every open job once.
      box.a2a.resume()
      await box.a2a.settled()
      expect(box.repo.tickets.get('tw')!.assignments[0]!.report).toBeUndefined()
      expect(gateway.execution_get).toHaveBeenCalledTimes(2)
      // Time passing on its own changes nothing: there is no interval to advance into.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(gateway.execution_get).toHaveBeenCalledTimes(2)
      expect(box.repo.tickets.get('tw')!.assignments[0]!.report).toBeUndefined()
      // An explicit pass — the on-demand read the panel and the startup path use — lands the current state.
      phase = 'live'
      await box.a2a.pollOnce()
      await box.a2a.settled()
      expect(box.repo.tickets.get('tw')!.assignments[0]!.report?.state).toBe('waiting')
      expect(box.repo.tickets.get('tw')!.attention?.question).toBe('Pick one')
      expect(box.repo.tickets.get('ta')!.ended?.outcome).toBe('completed')
      const calls = vi.mocked(gateway.execution_get).mock.calls.length
      await box.a2a.shutdown()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(gateway.execution_get).toHaveBeenCalledTimes(calls)
      const disposed = harness(gateway, {})
      disposed.repo.tickets.save(running('td', 'job-wait'))
      disposed.a2a.resume()
      await disposed.a2a.settled()
      const beforeDispose = vi.mocked(gateway.execution_get).mock.calls.length
      disposed.a2a.dispose()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(gateway.execution_get).toHaveBeenCalledTimes(beforeDispose)
    } finally { vi.useRealTimers() }
  })
  it('advances an external job from the Workbench event stream, and stops watching once nothing runs', async () => {
    // The regression this pins: an external (Feishu/GitHub) Ticket launched through `a2a-launch` used to stay `running`
    // forever, because the only reconcile entry points were startup and an operator's refresh. It is now driven by the
    // Workbench's own Server-Sent Events — no restart, no interval — and the stream is released the moment work is done.
    let status: 'queued' | 'completed' = 'queued'
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(async () => run({ snapshot: { status: 'queued' } })),
      execution_continue: vi.fn(),
      execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async request => run({ jobId: request.jobId, snapshot: status === 'completed'
        ? { status: 'completed', review_status: 'accepted', result_revision: 'rev-1', result_digest: 'dig-1' }
        : { status: 'queued' } })),
    }
    // The Workbench stream: the executor asks for it without a snapshot, and the test drives and observes it.
    const opened: { input: unknown; aborted: boolean }[] = []
    let emit: (frame: string) => void = () => {}
    const workbenchEvents = {
      openEventStream: vi.fn(async (input: unknown, options?: { signal?: AbortSignal }) => {
        const entry = { input, aborted: false }
        opened.push(entry)
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const body = new ReadableStream<Uint8Array>({ start(value) { controller = value } })
        emit = frame => { controller.enqueue(new TextEncoder().encode(frame)) }
        options?.signal?.addEventListener('abort', () => {
          entry.aborted = true
          try { controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })) } catch { /* already closed */ }
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }),
    }
    const box = harness(gateway, {}, undefined, { workbenchEvents })
    const launched = await launch(box)
    expect(launched.assignments.at(-1)!.delegation?.job_id).toBe('job-1')
    expect(launched.ended).toBeUndefined()
    await vi.waitFor(() => { expect(workbenchEvents.openEventStream).toHaveBeenCalledTimes(1) })
    // One unfiltered, snapshot-free stream, opened by the launch itself.
    expect(opened[0]!.input).toEqual({ includeSnapshot: false })
    // Nothing is read on its own: a freshly submitted job was never read back, and no timer fires one.
    expect(gateway.execution_get).not.toHaveBeenCalled()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(gateway.execution_get).not.toHaveBeenCalled()
    // The job finishes remotely, and the Workbench says the task moved.
    status = 'completed'
    emit('event: task_updated\ndata: {"jobId":"job-1"}\n\n')
    await vi.waitFor(() => { expect(box.repo.tickets.get('t1')!.assignments.at(-1)!.report?.state).toBe('ready') })
    const finished = box.repo.tickets.get('t1')!
    expect(finished.assignments.at(-1)!.delegation?.status).toBe('completed')
    // The event is what caused the read, and it read the job the event named.
    expect(gateway.execution_get).toHaveBeenCalledWith({ originSessionId: 'superagent-alice', jobId: 'job-1' })
    // No running A2A Assignment is left, so the stream is aborted instead of being left open against the gateway.
    await vi.waitFor(() => { expect(opened[0]!.aborted).toBe(true) })
    expect(workbenchEvents.openEventStream).toHaveBeenCalledTimes(1)
    box.a2a.dispose()
  })
  it('never overlaps two passes, and turns a call that arrives mid-pass into one follow-up pass', async () => {
    let paused = false
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered = 0
    let concurrent = 0
    let maxConcurrent = 0
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => {
        entered += 1
        concurrent += 1
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        await gate
        concurrent -= 1
        return run({ snapshot: { status: 'running' } })
      }),
    }
    const box = harness(gateway, {}, undefined, { paused: () => paused })
    box.repo.tickets.save(ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a', delegation: mirror({ status: 'running' }) }] }))
    const first = box.a2a.pollOnce()
    // A second call while the first is still reading never starts a second read: it asks for one pass afterwards.
    const second = box.a2a.pollOnce()
    expect([entered, maxConcurrent]).toEqual([1, 1])
    release()
    await first
    await second
    await vi.waitFor(() => { expect(entered).toBe(2) })
    expect(maxConcurrent).toBe(1)
    expect(gateway.execution_get).toHaveBeenCalledTimes(2)
    // A paused host reads nothing, and drops any pass it still owed rather than replaying it on resume.
    paused = true
    await box.a2a.pollOnce()
    expect(entered).toBe(2)
    paused = false
    box.a2a.dispose()
  })
  it('runs one more pass for a Workbench event that arrives while a pass is still reading', async () => {
    // The regression this pins: `pollOnce` used to drop a call made while a pass was in flight. An SSE `task_updated` frame
    // therefore vanished when it landed mid-read, and the Ticket stayed stale until an unrelated event arrived. The trigger is
    // now remembered (`passAgain`) and honored as soon as the reading pass settles.
    let entered = 0
    let open: () => void = () => {}
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(async () => run({ snapshot: { status: 'queued' } })),
      execution_continue: vi.fn(),
      execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async request => {
        entered += 1
        // The first pass is held open, so the event below certainly lands while it is still reading.
        if (entered === 1) await new Promise<void>(resolve => { open = resolve })
        return run({ jobId: request.jobId, snapshot: { status: 'running' } })
      }),
    }
    let stream: (frame: string) => void = () => {}
    const workbenchEvents = {
      openEventStream: vi.fn(async (_input: unknown, options?: { signal?: AbortSignal }) => {
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const body = new ReadableStream<Uint8Array>({ start(value) { controller = value } })
        options?.signal?.addEventListener('abort', () => {
          try { controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })) } catch { /* already closed */ }
        })
        stream = frame => { controller.enqueue(new TextEncoder().encode(frame)) }
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }),
    }
    const box = harness(gateway, {}, undefined, { workbenchEvents })
    const running = ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a',
      delegation: mirror({ job_id: 'job-1', status: 'running' }) }] })
    box.repo.tickets.save(running)
    // Delivery arms the stream, exactly as a launch does when an external Assignment starts running.
    box.a2a.deliver(running)
    await vi.waitFor(() => { expect(workbenchEvents.openEventStream).toHaveBeenCalledTimes(1) })
    const pass = box.a2a.pollOnce()
    await vi.waitFor(() => { expect(entered).toBe(1) })
    // The Workbench says this executor's job moved while that pass is still reading: previously dropped.
    stream('event: task_updated\ndata: {"jobId":"job-1"}\n\n')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(entered).toBe(1)
    open()
    await pass
    // The trigger survived the in-flight pass and was honored with exactly one follow-up read.
    await vi.waitFor(() => { expect(entered).toBe(2) })
    await box.a2a.settled()
    expect(gateway.execution_get).toHaveBeenCalledTimes(2)
    expect(gateway.execution_get).toHaveBeenLastCalledWith({ originSessionId: 'superagent-alice', jobId: 'job-1' })
    box.a2a.dispose()
  })
  it('closes the event stream at once when stop ends the last external Ticket', async () => {
    // The stream is only there while an external Assignment runs. Stopping the last one must close it in the ending
    // transaction's own commit rather than leaving it open until some further Workbench event happens to arrive.
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(), execution_get: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
    }
    const opened: { aborted: boolean }[] = []
    const workbenchEvents = {
      openEventStream: vi.fn(async (_input: unknown, options?: { signal?: AbortSignal }) => {
        const entry = { aborted: false }
        opened.push(entry)
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const body = new ReadableStream<Uint8Array>({ start(value) { controller = value } })
        options?.signal?.addEventListener('abort', () => {
          entry.aborted = true
          try { controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })) } catch { /* already closed */ }
        })
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }),
    }
    const box = harness(gateway, {}, undefined, { workbenchEvents })
    const running = ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a',
      delegation: mirror({ job_id: 'job-1', status: 'running' }) }] })
    box.repo.tickets.save(running)
    box.a2a.deliver(running)
    await vi.waitFor(() => { expect(workbenchEvents.openEventStream).toHaveBeenCalledTimes(1) })
    expect(opened[0]!.aborted).toBe(false)
    // The ending transaction ends the Assignment; `afterCommit` then runs against that committed state, as it does at runtime.
    const ended = ticket({ assignments: [{ id: 'a1', state: 'ended', createdAt: at, startedAt: at, endedAt: at, executor: 'a2a',
      delegation: mirror({ job_id: 'job-1', status: 'canceled' }) }] })
    box.repo.tickets.save(ended)
    box.a2a.stop(ended, ended.assignments[0]!, 'stopped')
    await vi.waitFor(() => { expect(opened[0]!.aborted).toBe(true) })
    expect(gateway.execution_cancel).toHaveBeenCalledWith({ originSessionId: 'superagent-alice', jobId: 'job-1' })
    expect(workbenchEvents.openEventStream).toHaveBeenCalledTimes(1)
    box.a2a.dispose()
  })
  it('continues a running job with an Input no prompt has carried yet, and cancels on stop', async () => {
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_continue: vi.fn(async request => run({ jobId: request.jobId, snapshot: { status: 'running' } })),
    }
    const box = harness(gateway)
    const value = ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a', delegation: mirror({ status: 'running' }) }],
      // `i1` was rendered into the launch prompt and marked delivered then; only `i2` still waits, so only it is continued.
      inputs: [{ id: 'i1', kind: 'text', text: 'do the work', at: '2025-12-31T00:00:00.000Z' },
        { id: 'i2', kind: 'text', text: 'also this', at: '2026-02-01T00:00:00.000Z' }],
      undelivered: ['i2'] })
    box.repo.tickets.save(value)
    await box.handlers.get('a2a-delivery')!({ ticketId: 't1', assignmentId: 'a1' })
    expect(gateway.execution_continue).toHaveBeenCalledTimes(1)
    expect(gateway.execution_continue).toHaveBeenCalledWith(expect.objectContaining({
      originSessionId: 'superagent-alice', jobId: 'job-old', clientRequestId: continueClientRequestId('t1', 'a1', 'i2'),
      input: { prompt: 'also this' },
    }))
    expect(box.repo.tickets.get('t1')!.undelivered).toEqual([])
    // A stop that ends the Ticket cancels the remote job once the ending transaction commits.
    box.a2a.stop(box.repo.tickets.get('t1')!, box.repo.tickets.get('t1')!.assignments[0]!, 'stopped')
    expect(gateway.execution_cancel).toHaveBeenCalledWith({ originSessionId: 'superagent-alice', jobId: 'job-old' })
  })
  it('does not cancel a remote job whose work the ending Ticket already accepted, retried, or reported ready', async () => {
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}), execution_continue: vi.fn(),
    }
    const box = harness(gateway)
    const value = ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a', delegation: mirror({ status: 'running' }) }] })
    box.repo.tickets.save(value)
    const stored = box.repo.tickets.get('t1')!
    // A retry keeps the same job for the Assignment that replaces the stalled one.
    box.a2a.stop(stored, stored.assignments[0]!, 'retried')
    // A completed Ticket means the remote job delivered the accepted result; a gateway that accepts and finishes at
    // different moments must not have that result cancelled under it.
    box.a2a.stop(stored, stored.assignments[0]!, 'completed')
    box.a2a.stop(stored, { ...stored.assignments[0]!, report: { state: 'ready', summary: 'accepted', at } }, 'dropped')
    expect(gateway.execution_cancel).not.toHaveBeenCalled()
    // Any other end, such as a person stopping the work, still cancels it.
    box.a2a.stop(stored, stored.assignments[0]!, 'stopped')
    expect(gateway.execution_cancel).toHaveBeenCalledOnce()
  })
  it('records exactly the Inputs its launch prompt rendered, and continues one that arrived while submitting', async () => {
    const gate = Promise.withResolvers<void>()
    const gateway: A2AGatewayClient = {
      execution_get: vi.fn(), execution_continue: vi.fn(async request => run({ jobId: request.jobId, snapshot: { status: 'running' } })),
      execution_cancel: vi.fn(async () => {}),
      execution_submit: vi.fn(async () => { await gate.promise; return run({ jobId: 'job-1', snapshot: { status: 'running' } }) }),
    }
    const box = harness(gateway)
    const value = ticket({ id: 't-inflight', origin: { triggerId: '', triggerIds: [] }, inputs: [], undelivered: [] })
    box.repo.tickets.save(value)
    // The launch renders its prompt and then waits for the gateway. A person's message arrives inside that window: after the
    // render, before `startedAt` is recorded.
    const launching = box.handlers.get('a2a-launch')!({ ticketId: 't-inflight', assignmentId: 'a1' })
    await vi.waitFor(() => expect(gateway.execution_submit).toHaveBeenCalled())
    const late = { id: 'i-late', kind: 'text' as const, text: 'late but not lost', at: '2026-02-01T00:00:00.000Z' }
    const during = box.repo.tickets.get('t-inflight')!
    box.repo.tickets.save({ ...during, inputs: [...during.inputs, late], undelivered: [...during.undelivered, late.id] })
    gate.resolve()
    await launching
    const launched = box.repo.tickets.get('t-inflight')!
    // The launch prompt did not carry it, so it stays undelivered: it was not marked delivered behind the worker's back.
    expect(lastSubmitPrompt(gateway)).not.toContain('late but not lost')
    expect(launched.assignments[0]).toMatchObject({ state: 'running', startedAt: expect.any(String) })
    expect(launched.undelivered).toEqual(['i-late'])
    // The delivery effect continues the job with it, and only then is it delivered.
    await box.handlers.get('a2a-delivery')!({ ticketId: 't-inflight', assignmentId: 'a1' })
    expect(gateway.execution_continue).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job-1', input: { prompt: 'late but not lost' } }))
    expect(box.repo.tickets.get('t-inflight')!.undelivered).toEqual([])
  })
  it('never continues an Input its launch prompt already rendered, even when both carry the same millisecond', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-03-01T00:00:00.000Z') })
    try {
      const gateway = plainGateway()
      const box = harness(gateway)
      const same = '2026-03-01T00:00:00.000Z'
      await launch(box, ticket({ id: 't-same', inputs: [{ id: 'i-same', kind: 'text', text: 'the same millisecond', at: same }],
        undelivered: ['i-same'] }))
      const stored = box.repo.tickets.get('t-same')!
      // The Assignment started in the same millisecond the Input was recorded, which timestamps cannot tell apart.
      expect(stored.assignments[0]!.startedAt).toBe(same)
      expect(lastSubmitPrompt(gateway)).toContain('the same millisecond')
      expect(stored.undelivered).toEqual([])
      // The launch recorded it as rendered, so delivery has nothing to continue: the message is never said twice.
      await box.handlers.get('a2a-delivery')!({ ticketId: 't-same', assignmentId: stored.assignments[0]!.id })
      expect(gateway.execution_continue).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })
  it('tells a definite rejection apart from a transient failure', () => {
    // A retry cannot succeed: a person has to name a target, a gateway refuses the parameters, or it answers a 4xx.
    expect(isPermanentA2AFailure(new MissingExecutionTarget())).toBe(true)
    expect(isPermanentA2AFailure(new InvalidGatewayParameters())).toBe(true)
    expect(isPermanentA2AFailure(new GatewayHttpError(400, 'bad request'))).toBe(true)
    expect(isPermanentA2AFailure(new GatewayHttpError(404, 'no such job'))).toBe(true)
    // A `2xx` whose body names an `error` is the gateway's own refusal, and a body with no job id breaks the run contract.
    expect(isPermanentA2AFailure(new GatewayRejectionError('a2a-gateway execution_submit was refused: target disabled'))).toBe(true)
    expect(isPermanentA2AFailure(new GatewayProtocolError('a2a-gateway returned no job id'))).toBe(true)
    // These may pass: a network error, a timeout, throttling, or a server that is briefly down.
    expect(isPermanentA2AFailure(new GatewayHttpError(408, 'timeout'))).toBe(false)
    expect(isPermanentA2AFailure(new GatewayHttpError(429, 'slow down'))).toBe(false)
    expect(isPermanentA2AFailure(new GatewayHttpError(502, 'bad gateway'))).toBe(false)
    expect(isPermanentA2AFailure(new GatewayHttpError(503, 'unavailable'))).toBe(false)
    expect(isPermanentA2AFailure(new TypeError('fetch failed'))).toBe(false)
    expect(isPermanentA2AFailure(new Error('No A2A execution target. Set target_id on the delegation or DSH_A2A_TARGET_ID.'))).toBe(false)
  })
  it('leaves a launch for the effect to retry after a transient gateway failure, and fails only a definite rejection', async () => {
    // A 502 says the gateway may recover: the launch is rethrown so `a2a-launch` retries with its backoff, its
    // `clientRequestId` making the retry idempotent.
    const flaky = { ...plainGateway(), execution_submit: vi.fn(async () => { throw new GatewayHttpError(502, 'a2a-gateway execution_submit failed: 502') }) }
    const box = harness(flaky)
    box.repo.tickets.save(ticket())
    await expect(box.handlers.get('a2a-launch')!({ ticketId: 't1', assignmentId: 'a1' })).rejects.toThrow('502')
    const pending = box.repo.tickets.get('t1')!
    expect(pending.assignments[0]).toMatchObject({ state: 'pending' })
    expect(pending.assignments[0]!.report).toBeUndefined()
    expect(pending.ended).toBeUndefined()

    // A fetch error is the same kind of uncertainty.
    const offline = { ...plainGateway(), execution_submit: vi.fn(async () => { throw new TypeError('fetch failed') }) }
    const offlineBox = harness(offline)
    offlineBox.repo.tickets.save(ticket({ id: 't-offline' }))
    await expect(offlineBox.handlers.get('a2a-launch')!({ ticketId: 't-offline', assignmentId: 'a1' })).rejects.toThrow('fetch failed')
    expect(offlineBox.repo.tickets.get('t-offline')!.assignments[0]!.report).toBeUndefined()

    // A 400 is a definite rejection: retrying the same request would fail the same way, so the Ticket fails closed.
    const refused = { ...plainGateway(), execution_submit: vi.fn(async () => { throw new GatewayHttpError(400, 'a2a-gateway execution_submit failed: 400') }) }
    const refusedBox = harness(refused)
    refusedBox.repo.tickets.save(ticket({ id: 't-refused' }))
    await refusedBox.handlers.get('a2a-launch')!({ ticketId: 't-refused', assignmentId: 'a1' })
    expect(refusedBox.repo.tickets.get('t-refused')!.assignments[0]!.report).toMatchObject({ state: 'failed',
      summary: 'a2a-gateway execution_submit failed: 400' })
  })
  it('fails a launch at once when the submit body carries no job id, which no retry could repair', async () => {
    // `gatewayRun` has nothing to track without a job id: that is a broken contract, not a transient failure.
    const broken = (() => { try { return gatewayRun({ executionStatus: 'running' }) } catch (error) { return error } })()
    expect(broken).toBeInstanceOf(GatewayProtocolError)
    expect(isPermanentA2AFailure(broken)).toBe(true)
    const box = harness({ ...plainGateway(), execution_submit: vi.fn(async () => gatewayRun({ executionStatus: 'running' })) })
    box.repo.tickets.save(ticket({ id: 't-no-job' }))
    await box.handlers.get('a2a-launch')!({ ticketId: 't-no-job', assignmentId: 'a1' })
    const stored = box.repo.tickets.get('t-no-job')!
    expect(stored.assignments[0]!.report).toMatchObject({ state: 'failed', summary: 'a2a-gateway returned no job id' })
    expect(stored.assignments[0]!.delegation).toBeUndefined()
  })
  it('records a delivery failure on the Ticket, never a failed report on the running work', async () => {
    const refused = { ...plainGateway(), execution_continue: vi.fn(async () => { throw new GatewayHttpError(400, 'the remote worker rejected the prompt') }) }
    const box = harness(refused)
    const running = (id: string) => ticket({ id, assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a',
      delegation: mirror({ status: 'running' }) }], inputs: [{ id: 'i2', kind: 'text', text: 'also this', at }], undelivered: ['i2'] })
    box.repo.tickets.save(running('t-deliver'))
    await box.handlers.get('a2a-delivery')!({ ticketId: 't-deliver', assignmentId: 'a1' })
    const stored = box.repo.tickets.get('t-deliver')!
    // The Input waits on the Ticket's `delivery`, a person can see it, and the remote work itself stays running.
    expect(stored.delivery).toMatchObject({ error: 'the remote worker rejected the prompt' })
    expect(stored.assignments[0]).toMatchObject({ state: 'running' })
    expect(stored.assignments[0]!.report).toBeUndefined()
    expect(stored.undelivered).toEqual(['i2'])
    expect(stored.ended).toBeUndefined()
    // A transient failure is recorded the same way and rethrown, so `a2a-delivery` retries it with backoff.
    const flaky = { ...plainGateway(), execution_continue: vi.fn(async () => { throw new TypeError('fetch failed') }) }
    const flakyBox = harness(flaky)
    flakyBox.repo.tickets.save(running('t-deliver-retry'))
    await expect(flakyBox.handlers.get('a2a-delivery')!({ ticketId: 't-deliver-retry', assignmentId: 'a1' })).rejects.toThrow('fetch failed')
    const retrying = flakyBox.repo.tickets.get('t-deliver-retry')!
    expect(retrying.delivery).toMatchObject({ error: 'fetch failed' })
    expect(retrying.assignments[0]!.report).toBeUndefined()
    expect(retrying.undelivered).toEqual(['i2'])
  })
  it('reports waiting once when a completed poll freezes a result, and stays quiet on the same result', async () => {
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => run({ snapshot: {
        status: 'completed', result_revision: 'result-1', result_digest: 'dig-1', review_status: null, summary: 'shipped',
      } })),
    }
    const box = harness(gateway)
    box.repo.tickets.save(ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a', delegation: mirror({ status: 'running' }) }] }))
    const report = vi.spyOn(box.engine, 'report')
    box.a2a.resume()
    await box.a2a.settled()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith('t1', { state: 'waiting', summary: 'shipped' })
    expect(box.repo.tickets.get('t1')!.assignments[0]!.report?.state).toBe('waiting')
    expect(box.repo.tickets.get('t1')!.attention).toBeUndefined()
    expect(box.repo.tickets.get('t1')!.ended).toBeUndefined()
    report.mockClear()
    await box.a2a.pollOnce()
    expect(report).not.toHaveBeenCalled()
    expect(box.repo.tickets.get('t1')!.assignments[0]!.delegation).toMatchObject({ status: 'completed', result_revision: 'result-1', result_digest: 'dig-1' })
  })
  it('reports waiting again when a process approval is followed by a new frozen result', async () => {
    let snapshot: ExecutionSnapshot = { status: 'running', pending_approval_id: 'apr-1' }
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => run({ snapshot: { ...snapshot } })),
    }
    const box = harness(gateway)
    box.repo.tickets.save(ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a', delegation: mirror({ status: 'running' }) }] }))
    const report = vi.spyOn(box.engine, 'report')
    await box.a2a.pollOnce()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith('t1', { state: 'waiting', summary: 'The remote execution is waiting.' })
    expect(box.repo.tickets.get('t1')!.assignments[0]!.delegation?.result_revision).toBeUndefined()
    report.mockClear()
    snapshot = { status: 'completed', result_revision: 'result-1', result_digest: 'dig-1', review_status: null, summary: 'round 1' }
    await box.a2a.pollOnce()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith('t1', { state: 'waiting', summary: 'round 1' })
    report.mockClear()
    await box.a2a.pollOnce()
    expect(report).not.toHaveBeenCalled()
    snapshot = { status: 'completed', result_revision: 'result-2', result_digest: 'dig-2', review_status: null, summary: 'round 2' }
    await box.a2a.pollOnce()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith('t1', { state: 'waiting', summary: 'round 2' })
    expect(box.repo.tickets.get('t1')!.attention).toBeUndefined()
  })
  it('stores the snapshot result over a lagging mirror so the next poll does not report again', async () => {
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(), execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async () => run({
        delegationMirror: { job_id: 'job-old', updated_at: at, status: 'completed', review_status: 'accepted', result_revision: 'result-1', result_digest: 'dig-1' },
        snapshot: { status: 'completed', result_revision: 'result-2', result_digest: 'dig-2', summary: 'round 2' },
      })),
    }
    const box = harness(gateway)
    box.repo.tickets.save(ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a', delegation: mirror({ status: 'running' }) }] }))
    const report = vi.spyOn(box.engine, 'report')
    await box.a2a.pollOnce()
    expect(report).toHaveBeenCalledTimes(1)
    expect(report).toHaveBeenCalledWith('t1', { state: 'waiting', summary: 'round 2' })
    expect(box.repo.tickets.get('t1')!.assignments[0]!.delegation).toMatchObject({ result_revision: 'result-2', result_digest: 'dig-2' })
    expect(box.repo.tickets.get('t1')!.assignments[0]!.delegation?.review_status).toBeUndefined()
    report.mockClear()
    await box.a2a.pollOnce()
    expect(report).not.toHaveBeenCalled()
  })
  it('relays a team Ticket Report to the main Session without writing local team conversation state', async () => {
    const failedJob = () => ({ ...plainGateway(), execution_get: vi.fn(async () => run({ snapshot: { status: 'failed', summary: 'the remote job failed' } })) })
    const relay = vi.fn()
    const open = harness(failedJob(), {}, undefined, { relay })
    open.engine.addSuperagent({ id: 'alice', name: 'Alice', role: 'specialist', createdAt: '' })
    open.engine.addTeam({ id: 'dev', name: 'Dev', kind: 'group', memberIds: ['alice'], leadId: 'alice', createdAt: '' })
    open.repo.tickets.save(ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a',
      delegation: mirror({ status: 'running' }) }] }))
    await open.a2a.pollOnce()
    expect(relay).toHaveBeenCalledOnce()
    expect(JSON.parse(relay.mock.calls[0]![1] as string)).toMatchObject({ kind: 'worker_report', state: 'failed',
      ticket: expect.objectContaining({ ticket_id: 't1' }) })
    expect(open.repo.team).not.toHaveProperty('messages')
    expect(open.repo.team).not.toHaveProperty('inbox')
    expect(open.repo.team).not.toHaveProperty('cursors')
  })
})

describe('superagent roles', () => {
  it('stores ACP and companion roles and clears them with null', () => {
    const repo = new MemoryRepositories()
    const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor: { request: vi.fn() },
      executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
    engine.addSuperagent({ id: 'qa', name: 'QA', role: 'specialist', acpRoleId: 'architect', companionRoleId: 'coach', createdAt: '' })
    expect(engine.superagent('qa')).toMatchObject({ acpRoleId: 'architect', companionRoleId: 'coach' })
    engine.updateSuperagent('qa', { acpRoleId: null, companionRoleId: null })
    expect(engine.superagent('qa')?.acpRoleId).toBeUndefined()
    expect(engine.superagent('qa')?.companionRoleId).toBeUndefined()
  })
})

describe('prefixed acpRoleId routing', () => {
  it('treats any trimmed colon value as a gateway target, not a plain role', () => {
    expect(isGatewayTargetId(' role:mac-storage-slim ')).toBe(true)
    expect(isGatewayTargetId('legacy:scott-mac-dsh')).toBe(true)
    expect(isGatewayTargetId('builder')).toBe(false)
    expect(isGatewayTargetId(undefined)).toBe(false)
  })

  it('resolves a prefixed acpRoleId to targetId, an explicit target over it, and a plain role to roleId', () => {
    expect(delegationOf(ticket({ mandate: teamMandate({}) }), () => ({ acpRoleId: 'role:mac-storage-slim' })))
      .toEqual({ targetId: 'role:mac-storage-slim' })
    expect(delegationOf(ticket({ mandate: teamMandate({ targetId: 'bound:file' }) }), () => ({ acpRoleId: 'legacy:scott-mac-dsh' })))
      .toEqual({ targetId: 'bound:file' })
    expect(delegationOf(ticket({ mandate: teamMandate({ targetId: 'bound:file', roleId: 'reviewer' }) }),
      () => ({ acpRoleId: 'legacy:scott-mac-dsh' }))).toEqual({ targetId: 'bound:file', roleId: 'reviewer' })
    expect(delegationOf(ticket({ mandate: teamMandate({ cwd: '/srv/pm' }) }), () => ({ acpRoleId: 'builder' })))
      .toEqual({ roleId: 'builder', cwd: '/srv/pm' })
  })

  it('submits the resolved target and role consistently on the A2A path', async () => {
    const gateway: A2AGatewayClient = { execution_submit: vi.fn(async () => run()), execution_continue: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) }
    const sent = () => (gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as ExecutionSubmitRequest
    const prefixed = harness(gateway, { alice: 'legacy:scott-mac-dsh' }, 'default:host')
    await launch(prefixed, ticket({ mandate: teamMandate({}) }))
    expect(sent().targetId).toBe('legacy:scott-mac-dsh')
    expect(sent().input).not.toHaveProperty('roleId')
    expect(sent().input.prompt).not.toContain('A2A role:')
    await launch(prefixed, ticket({ id: 't-explicit', mandate: teamMandate({ targetId: 'bound:file' }) }))
    expect(sent().targetId).toBe('bound:file')
    expect(sent().input).not.toHaveProperty('roleId')
    const plain = harness(gateway, { alice: 'builder' }, 'default:host')
    await launch(plain, ticket({ mandate: teamMandate({}) }))
    expect(sent().targetId).toBe('default:host')
    expect(sent().input.roleId).toBe('builder')
  })
})

describe('L0 consumer obligations', () => {
  it('pins protocol 0.10.0, the published schema, and the ActorRef alias', () => {
    expect(PROTOCOL_VERSION).toBe('0.10.0')
    const require = createRequire(import.meta.url)
    const schema = JSON.parse(readFileSync(require.resolve('@1agents/dreammate-network/schemas/delegation.schema.json'), 'utf8')) as {
      $defs: { delegationSpec: { required?: string[] } }
    }
    expect(schema.$defs.delegationSpec.required ?? []).not.toContain('mode')
    const serviceSchema = JSON.parse(readFileSync(require.resolve('@1agents/dreammate-network/schemas/service.schema.json'), 'utf8')) as {
      properties: { methods: { additionalProperties: { required?: string[]; properties: { parameters: { required?: string[]; properties: { type: { const?: string } } } } } } }
    }
    const methodDescriptor = serviceSchema.properties.methods.additionalProperties
    expect(methodDescriptor.required ?? []).toContain('parameters')
    expect(methodDescriptor.properties.parameters.required ?? []).toContain('type')
    expect(methodDescriptor.properties.parameters.properties.type.const).toBe('object')
    expect(EXECUTION_STATUSES).toEqual(['queued', 'running', 'waiting_for_user', 'completed', 'failed', 'canceled'])
    expect(GOVERNANCE_PROPOSAL_KINDS).toEqual(['eval_change', 'permission_escalation', 'promote_formal'])
    expect(PROTOCOL_LIFECYCLE_MODES).toEqual(['trial', 'formal'])
    expect(HIGH_RISK).toBe(GOVERNANCE_PROPOSAL_KINDS)
    expect(LIFECYCLE_MODES).toBe(PROTOCOL_LIFECYCLE_MODES)
    const loaded = require('@1agents/dreammate-network') as {
      PROTOCOL_VERSION: string
      EXECUTION_STATUSES: readonly string[]
      GOVERNANCE_PROPOSAL_KINDS: readonly string[]
      LIFECYCLE_MODES: readonly string[]
    }
    expect(loaded.PROTOCOL_VERSION).toBe('0.10.0')
    expect([...loaded.EXECUTION_STATUSES]).toEqual([...EXECUTION_STATUSES])
    expect([...loaded.GOVERNANCE_PROPOSAL_KINDS]).toEqual([...GOVERNANCE_PROPOSAL_KINDS])
    expect([...loaded.LIFECYCLE_MODES]).toEqual([...PROTOCOL_LIFECYCLE_MODES])
    const ours = teamMandate().basis
    if (ours.via === 'team') expect(ours.a2a?.mode).toBe('trial')
    const actor: GovernanceActorRef = { kind: 'executor', id: 'alice' }
    const exported: ExportedGovernanceActorRef = actor
    expect(exported).toEqual({ kind: 'executor', id: 'alice' })
    expect(exported).not.toHaveProperty('via')
    const parsed = gatewayRun({
      jobId: 'job-1', executionStatus: 'working', submissionStatus: 'submission_unknown',
      delegationMirror: { job_id: 'job-1', updated_at: at, status: 'submission_unknown', a2a_task_id: 'remote-task', task_id: 'not-this' },
    })
    expect(parsed.delegationMirror?.status).toBeUndefined()
    expect(parsed.delegationMirror).toMatchObject({ a2a_task_id: 'remote-task' })
    expect(parsed.delegationMirror).not.toHaveProperty('task_id')
    expect(parsed.submissionUnknown).toBe(true)
    expect(parsed.snapshot.status).toBe('running')
  })
  it('uses a configured target and refuses a delegation that names none', async () => {
    const missing: A2AGatewayClient = { execution_submit: vi.fn(async () => run()), execution_continue: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) }
    const bare = harness(missing)
    const failed = await launch(bare, ticket({ mandate: teamMandate({ mode: 'formal', roleId: 'architect' }) }))
    // Fail closed: the operator is told how to name a target, and nothing was submitted.
    expect(missing.execution_submit).not.toHaveBeenCalled()
    expect(missing.execution_continue).not.toHaveBeenCalled()
    expect(failed.assignments.at(-1)?.report?.state).toBe('failed')
    expect(failed.assignments.at(-1)?.report?.summary).toMatch(/target_id/)
    expect(failed.assignments.at(-1)?.report?.summary).toMatch(/DSH_A2A_TARGET_ID/)
    const configured: A2AGatewayClient = { execution_submit: vi.fn(async () => run()), execution_continue: vi.fn(), execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) }
    const hosted = harness(configured, {}, 'legacy:dsh-host')
    await launch(hosted, ticket({ id: 't-default', mandate: teamMandate({ mode: 'formal' }) }))
    expect(configured.execution_submit).toHaveBeenCalledWith(expect.objectContaining({ targetId: 'legacy:dsh-host' }))
  })
})

describe('fixed-role authority invariant', () => {
  it('detects resident_agent and binding.agentFile targets across direct and wrapped payloads', () => {
    expect(isFixedRoleTarget({ targetId: 'r1', kind: 'resident_agent' })).toBe(true)
    expect(isFixedRoleTarget({ target: { targetId: 'r1', kind: 'resident_agent' } })).toBe(true)
    expect(isFixedRoleTarget({ result: { target: { targetId: 'r1', kind: 'resident_agent' } } })).toBe(true)
    expect(isFixedRoleTarget({ targetId: 'f1', kind: 'host', binding: { agentFile: '/agents/ppt.md' } })).toBe(true)
    expect(isFixedRoleTarget({ target: { targetId: 'f1', kind: 'custom', binding: { agentFile: 'roles/qa.md' } } })).toBe(true)
    expect(isFixedRoleTarget({ targetId: 'h1', kind: 'host', binding: { agentFile: '' } })).toBe(false)
    expect(isFixedRoleTarget({ targetId: 'h1', kind: 'host' })).toBe(false)
    expect(isFixedRoleTarget({ target: { targetId: 'l1', kind: 'legacy' } })).toBe(false)
    expect(isFixedRoleTarget(null)).toBe(false)
  })

  it('implements execution_target_get on createLoopbackGateway', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { method: string; params: { targetId: string } }
      expect(sent).toEqual({ method: 'execution_target_get', params: { targetId: 'resident:ppt' } })
      return new Response(JSON.stringify({ targetId: 'resident:ppt', kind: 'resident_agent' }), { status: 200 })
    })
    const client = createLoopbackGateway({ fetch: fetchImpl as typeof globalThis.fetch })
    await expect(client.execution_target_get!({ targetId: 'resident:ppt' })).resolves.toEqual({ targetId: 'resident:ppt', kind: 'resident_agent' })
  })

  it('omits both input.cwd and input.roleId for resident_agent and binding.agentFile targets, and preserves them for general hosts', async () => {
    const targets: Record<string, unknown> = {
      'resident:ppt': { targetId: 'resident:ppt', kind: 'resident_agent', binding: { roleId: 'ppt' } },
      'bound:file': { target: { targetId: 'bound:file', kind: 'host', binding: { agentFile: '/agents/writer.md' } } },
      'host:general': { targetId: 'host:general', kind: 'host' },
      'legacy:dsh': { target: { targetId: 'legacy:dsh', kind: 'legacy' } },
    }
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(async () => run()),
      execution_continue: vi.fn(),
      execution_get: vi.fn(),
      execution_cancel: vi.fn(async () => {}),
      execution_target_get: vi.fn(async ({ targetId }) => targets[targetId]),
    }
    const box = harness(gateway, { alice: 'default-role' }, undefined, { directories: { alice: '/srv/alice' } })
    const lastInput = () => (gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].input as Record<string, unknown>

    await launch(box, ticket({
      id: 't-resident',
      mandate: teamMandate({ targetId: 'resident:ppt', roleId: 'architect', cwd: '/override' }),
      execution: { name: 'local', directory: '/ticket/dir', assignment: '' },
    }))
    expect(lastInput()).not.toHaveProperty('cwd')
    expect(lastInput()).not.toHaveProperty('roleId')

    await launch(box, ticket({
      id: 't-agent-file',
      mandate: teamMandate({ targetId: 'bound:file', roleId: 'writer', cwd: '/override' }),
      execution: { name: 'local', directory: '/ticket/dir', assignment: '' },
    }))
    expect(lastInput()).not.toHaveProperty('cwd')
    expect(lastInput()).not.toHaveProperty('roleId')

    await launch(box, ticket({
      id: 't-host',
      mandate: teamMandate({ targetId: 'host:general', roleId: 'architect', cwd: '/override' }),
      execution: { name: 'local', directory: '/ticket/dir', assignment: '' },
    }))
    expect(lastInput()).toMatchObject({ cwd: '/override', roleId: 'architect' })

    await launch(box, ticket({
      id: 't-legacy',
      mandate: teamMandate({ targetId: 'legacy:dsh' }),
    }))
    expect(lastInput()).toMatchObject({ cwd: '/srv/alice', roleId: 'default-role' })
  })

  it('caches target lookups within the 60s TTL, clears cache on dispose, and degrades cleanly without caching errors', async () => {
    vi.useFakeTimers()
    try {
      let failLookup = false
      const targetGet = vi.fn(async ({ targetId }: { targetId: string }) => {
        if (failLookup) throw new Error('gateway blip')
        return { targetId, kind: 'resident_agent' }
      })
      const gateway: A2AGatewayClient = {
        execution_submit: vi.fn(async () => run()),
        execution_continue: vi.fn(),
        execution_get: vi.fn(),
        execution_cancel: vi.fn(async () => {}),
        execution_target_get: targetGet,
      }
      const box = harness(gateway, { alice: 'architect' }, undefined, { directories: { alice: '/srv/alice' } })
      const lastInput = () => (gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0].input as Record<string, unknown>

      // First call fails: degrades to non-fixed-role and does NOT cache the error.
      failLookup = true
      await launch(box, ticket({ id: 't-err', mandate: teamMandate({ targetId: 'resident:cached', roleId: 'architect', cwd: '/srv/work' }) }))
      expect(targetGet).toHaveBeenCalledTimes(1)
      expect(lastInput()).toMatchObject({ cwd: '/srv/work', roleId: 'architect' })

      // Next call succeeds and populates the cache.
      failLookup = false
      await launch(box, ticket({ id: 't-hit-1', mandate: teamMandate({ targetId: 'resident:cached', roleId: 'architect', cwd: '/srv/work' }) }))
      expect(targetGet).toHaveBeenCalledTimes(2)
      expect(lastInput()).not.toHaveProperty('cwd')
      expect(lastInput()).not.toHaveProperty('roleId')

      // Within 60s TTL: uses cache without another execution_target_get call.
      await vi.advanceTimersByTimeAsync(30_000)
      await launch(box, ticket({ id: 't-hit-2', mandate: teamMandate({ targetId: 'resident:cached', roleId: 'architect', cwd: '/srv/work' }) }))
      expect(targetGet).toHaveBeenCalledTimes(2)
      expect(lastInput()).not.toHaveProperty('cwd')
      expect(lastInput()).not.toHaveProperty('roleId')

      // After 60s TTL: re-fetches.
      await vi.advanceTimersByTimeAsync(31_000)
      await launch(box, ticket({ id: 't-expired', mandate: teamMandate({ targetId: 'resident:cached', roleId: 'architect', cwd: '/srv/work' }) }))
      expect(targetGet).toHaveBeenCalledTimes(3)

      // dispose() clears cache immediately.
      box.a2a.dispose()
      await launch(box, ticket({ id: 't-after-dispose', mandate: teamMandate({ targetId: 'resident:cached', roleId: 'architect', cwd: '/srv/work' }) }))
      expect(targetGet).toHaveBeenCalledTimes(4)

      // When execution_target_get is absent on the gateway client, preserves cwd and roleId.
      const minimalGateway: A2AGatewayClient = {
        execution_submit: vi.fn(async () => run()),
        execution_continue: vi.fn(),
        execution_get: vi.fn(),
        execution_cancel: vi.fn(async () => {}),
      }
      const minimalBox = harness(minimalGateway, { alice: 'architect' }, undefined, { directories: { alice: '/srv/alice' } })
      await launch(minimalBox, ticket({ id: 't-minimal', mandate: teamMandate({ targetId: 'resident:any', roleId: 'architect', cwd: '/srv/work' }) }))
      const minimalInput = (minimalGateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls[0]![0].input as Record<string, unknown>
      expect(minimalInput).toMatchObject({ cwd: '/srv/work', roleId: 'architect' })
    } finally { vi.useRealTimers() }
  })
})

/**
 * The guarantees the A2A-only cutover added: `A2AExecutor` is now the one place that freezes an Assignment on an executor,
 * renders the prompt a remote worker reads, and reconciles after a restart.
 */
describe('A2A-only cutover', () => {
  const plain = (): A2AGatewayClient => ({ execution_submit: vi.fn(async () => run()), execution_continue: vi.fn(),
    execution_get: vi.fn(), execution_cancel: vi.fn(async () => {}) })
  /** The request of the last execution_submit. */
  const lastSubmit = (gateway: A2AGatewayClient) =>
    (gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls.at(-1)![0] as ExecutionSubmitRequest
  const lastPrompt = (gateway: A2AGatewayClient) => lastSubmit(gateway).input.prompt

  it('pins the a2a executor on start exactly once and never moves a pinned Assignment', () => {
    const gateway = plain()
    const box = harness(gateway)
    const claim = vi.spyOn(box.engine, 'assignmentExecutor')
    const pending = ticket()
    box.repo.tickets.save(pending)
    box.a2a.start(pending, pending.assignments[0]!)
    expect(claim).toHaveBeenCalledTimes(1)
    expect(claim).toHaveBeenCalledWith('t1', 'a1', 'a2a')
    expect(box.repo.tickets.get('t1')!.assignments[0]!.executor).toBe('a2a')
    // Every start queues the launch, and one that finds the pin already recorded claims nothing again.
    const stored = box.repo.tickets.get('t1')!
    box.a2a.start(stored, stored.assignments[0]!)
    expect(claim).toHaveBeenCalledTimes(1)
    expect(box.effects.enqueue.mock.calls).toEqual([
      ['a2a-launch', 'a1', { ticketId: 't1', assignmentId: 'a1' }],
      ['a2a-launch', 'a1', { ticketId: 't1', assignmentId: 'a1' }],
    ])
    // A historical `dsh` Assignment is not moved onto the only executor: this executor never ran it.
    const historical = ticket({ id: 't-dsh', assignments: [{ id: 'h1', state: 'running', createdAt: at, executor: 'dsh' }] })
    box.repo.tickets.save(historical)
    box.a2a.start(historical, historical.assignments[0]!)
    expect(claim).toHaveBeenCalledTimes(1)
    expect(box.repo.tickets.get('t-dsh')!.assignments[0]!.executor).toBe('dsh')
    // Starting is launch bookkeeping only: nothing is submitted until the launch effect runs.
    expect(gateway.execution_submit).not.toHaveBeenCalled()
  })

  it('resumes a running a2a job, relaunches a pending a2a Assignment, and unlocks a historical dsh one', async () => {
    const gateway = plain()
    gateway.execution_get = vi.fn(async request => run({ jobId: request.jobId, snapshot: { status: 'running' } }))
    const box = harness(gateway)
    box.repo.tickets.save(ticket({ id: 't-run', assignments: [{ id: 'r1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a',
      delegation: mirror({ job_id: 'job-run', status: 'running' }) }] }))
    box.repo.tickets.save(ticket({ id: 't-pending', undelivered: [], assignments: [{ id: 'p1', state: 'pending', createdAt: at, executor: 'a2a' }] }))
    box.repo.tickets.save(ticket({ id: 't-dsh', undelivered: [], assignments: [{ id: 'd1', state: 'running', createdAt: at, startedAt: at,
      executor: 'dsh', delegation: mirror({ job_id: 'job-dsh', status: 'running' }) }] }))
    // No `executor` field is a historical `dsh` Assignment too, the same rule the panel's `ticketExecutor` applies: a stale
    // pending one is not thrown onto the only executor at startup.
    box.repo.tickets.save(ticket({ id: 't-undated', undelivered: [], assignments: [{ id: 'u1', state: 'pending', createdAt: at }] }))
    box.a2a.resume()
    await box.a2a.settled()
    // The running A2A job is read, not interrupted, and stays running while the gateway reports it working.
    expect(gateway.execution_get).toHaveBeenCalledTimes(1)
    expect(gateway.execution_get).toHaveBeenCalledWith({ originSessionId: 'superagent-alice', jobId: 'job-run' })
    expect(box.repo.tickets.get('t-run')!.assignments[0]).toMatchObject({ state: 'running', executor: 'a2a' })
    expect(box.repo.tickets.get('t-run')!.assignments[0]!.report).toBeUndefined()
    // The pending A2A Assignment is launched; the stale one without an executor is left where it was.
    const launch = box.effects.enqueue.mock.calls.filter(([kind]) => kind === 'a2a-launch')
    expect(launch).toEqual([['a2a-launch', 'p1', { ticketId: 't-pending', assignmentId: 'p1' }]])
    expect(box.repo.tickets.get('t-pending')!.assignments[0]!.executor).toBe('a2a')
    await box.handlers.get('a2a-launch')!({ ticketId: 't-pending', assignmentId: 'p1' })
    expect(gateway.execution_submit).toHaveBeenCalledTimes(1)
    expect(box.repo.tickets.get('t-pending')!.assignments[0]).toMatchObject({ state: 'running', executor: 'a2a' })
    const undated = box.repo.tickets.get('t-undated')!
    expect(undated.assignments).toEqual([expect.objectContaining({ id: 'u1', state: 'pending' })])
    expect(undated.assignments[0]!.executor).toBeUndefined()
    // A historical local Assignment is never read or cancelled through the gateway, but a running one is interrupted so the
    // Ticket is restarted as a new A2A Assignment with a recovery note instead of staying `working` forever.
    expect(gateway.execution_get).not.toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job-dsh' }))
    expect(gateway.execution_cancel).not.toHaveBeenCalled()
    expect(box.interrupted).toHaveBeenCalledOnce()
    expect(box.interrupted).toHaveBeenCalledWith('t-dsh', 'd1')
    const unlocked = box.repo.tickets.get('t-dsh')!
    expect(unlocked.assignments[0]).toMatchObject({ state: 'ended', endedReason: 'hostRestarted', executor: 'dsh' })
    // The restarted Ticket queues a new Assignment with a recovery Input; the Runtime's launch effect submits it (this
    // harness has a stand-in executor, so it stays queued here, and the runtime test covers the submission).
    expect(unlocked.assignments).toHaveLength(2)
    expect(unlocked.assignments[1]).toMatchObject({ state: 'pending' })
    expect(unlocked.undelivered).toEqual([expect.any(String)])
  })

  it('renders an undelivered Input, and the origin trigger when none waits, with formatInput', async () => {
    const gateway = plain()
    /** What the host renders: `undefined` for an id it knows nothing of, as a Ticket without an origin Trigger yields. */
    const rendered: string[] = []
    const box = harness(gateway, {}, 'legacy:dsh-host', { formatInput: async (current, inputId) => {
      if (!inputId) return undefined
      rendered.push(`${current.id}:${inputId}`)
      return `Rendered ${inputId} of ${current.id}: full trigger text, its source link, and the message it replies to`
    } })
    // A trigger Input that has not been delivered yet reaches the worker rendered, not as its short note.
    await launch(box, ticket({ id: 't-input', origin: { triggerId: 'tr-origin', triggerIds: ['tr-origin'] },
      inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'tr-1', at, note: 'the short input text' }], undelivered: ['i1'] }))
    expect(rendered).toContain('t-input:i1')
    expect(lastPrompt(gateway)).toContain('Rendered i1 of t-input: full trigger text, its source link, and the message it replies to')
    expect(lastPrompt(gateway)).not.toContain('the short input text')
    // An accepted Ticket's origin Trigger is not one of its Inputs, but it is the request the Ticket was made for.
    await launch(box, ticket({ id: 't-origin', origin: { triggerId: 'tr-origin', triggerIds: ['tr-origin'] }, inputs: [], undelivered: [] }))
    expect(rendered).toContain('t-origin:tr-origin')
    expect(lastPrompt(gateway)).toContain('Rendered tr-origin of t-origin: full trigger text, its source link, and the message it replies to')
    // Without a formatter the executor falls back to the short input text, then to the assignment or the title.
    const bare = harness(plain())
    await launch(bare, ticket({ id: 't-bare', inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'tr-1', at, note: 'the short trigger note' }], undelivered: ['i1'] }))
    expect(lastPrompt(bare.gateway)).toContain('the short trigger note')
    expect(lastPrompt(bare.gateway)).not.toContain('Rendered')
    await launch(bare, ticket({ id: 't-title', title: 'Build the settings page', inputs: [], undelivered: [] }))
    expect(lastPrompt(bare.gateway)).toContain('Build the settings page')
  })

  it('appends the mandate instructions to a submit prompt only for a ticket accepted under a rule', async () => {
    const gateway = plain()
    const box = harness(gateway)
    const inferred = ticket({ id: 't-inferred', mandate: { ...teamMandate(), strength: 'inferred' } })
    await launch(box, inferred)
    expect(lastPrompt(gateway)).toContain('do the work')
    expect(lastPrompt(gateway)).toContain(mandateInstructions(inferred.mandate))
    expect(lastPrompt(gateway)).toContain('report dropped')
    // An explicit request is authorized as written: it carries no rule scope.
    await launch(box, ticket({ id: 't-explicit' }))
    expect(lastPrompt(gateway)).toContain('do the work')
    expect(lastPrompt(gateway)).not.toContain(mandateInstructions({ strength: 'inferred' }))
  })

  it('sends an absolute default directory as cwd, never a relative owner/repo value, and omits cwd and roleId for a fixed-role target', async () => {
    const gateway = plain()
    const lastInput = () => lastSubmit(gateway).input as { cwd?: string; roleId?: string }
    const box = harness(gateway, { alice: 'architect' }, 'host:general', { defaultDirectory: '/srv/default' })
    // Nothing else names a directory: the host's absolute default is the one sent.
    await launch(box, ticket({ id: 't-default', mandate: teamMandate({ targetId: 'host:general' }) }))
    expect(lastInput()).toMatchObject({ cwd: '/srv/default', roleId: 'architect' })
    // A GitHub slug names a repository, not a directory: it is skipped, and the absolute default still wins.
    await launch(box, ticket({ id: 't-slug', mandate: teamMandate({ targetId: 'host:general', cwd: 'acme/widgets' }) }))
    expect(lastInput()).toMatchObject({ cwd: '/srv/default', roleId: 'architect' })
    // A relative default directory is never sent either, so cwd is left off rather than carrying `owner/repo`.
    const slugOnly = harness(plain(), { alice: 'architect' }, 'host:general', { defaultDirectory: 'acme/widgets' })
    await launch(slugOnly, ticket({ id: 't-slug-only', mandate: teamMandate({ targetId: 'host:general' }) }))
    expect((slugOnly.gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls[0]![0].input).not.toHaveProperty('cwd')
    expect((slugOnly.gateway.execution_submit as ReturnType<typeof vi.fn>).mock.calls[0]![0].input).toMatchObject({ roleId: 'architect' })
    // A fixed-role target carries its own role and directory: the submit names neither.
    const fixedGateway: A2AGatewayClient = { ...plain(), execution_target_get: vi.fn(async () => ({ kind: 'resident_agent', targetId: 'resident:writer' })) }
    const fixed = harness(fixedGateway, { alice: 'architect' }, 'resident:writer', { defaultDirectory: '/srv/default' })
    await launch(fixed, ticket({ id: 't-fixed', mandate: teamMandate({ targetId: 'resident:writer', roleId: 'architect', cwd: '/srv/spec' }),
      execution: { name: 'remote', directory: '/ticket/dir', assignment: '' } }))
    expect(lastSubmit(fixedGateway).targetId).toBe('resident:writer')
    expect(lastSubmit(fixedGateway).input).not.toHaveProperty('cwd')
    expect(lastSubmit(fixedGateway).input).not.toHaveProperty('roleId')
  })

  it('activates the absolute workspace before submit, and still submits when the wake throws', async () => {
    const activated: string[] = []
    const warn = vi.fn()
    const gateway = plain()
    const box = harness(gateway, { alice: 'architect' }, 'host:general', {
      activateWorkspace: cwd => { activated.push(cwd) },
    })
    await launch(box, ticket({ id: 't-wake', mandate: teamMandate({ targetId: 'host:general', cwd: '/srv/work' }) }))
    expect(activated).toEqual(['/srv/work'])
    expect(lastSubmit(gateway).input).toMatchObject({ cwd: '/srv/work' })
    const failing = harness(plain(), { alice: 'architect' }, 'host:general', {
      activateWorkspace: () => { throw new Error('roster down') }, warn,
    })
    await launch(failing, ticket({ id: 't-wake-fail', mandate: teamMandate({ targetId: 'host:general', cwd: '/srv/boom' }) }))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not activate workspace /srv/boom'))
    expect(lastSubmit(failing.gateway).input).toMatchObject({ cwd: '/srv/boom' })
  })

  it('refreshes workspace activity on task_updated and workspace_decision without blocking a job read', async () => {
    const gateway: A2AGatewayClient = {
      execution_submit: vi.fn(async () => run({ snapshot: { status: 'queued' } })),
      execution_continue: vi.fn(), execution_cancel: vi.fn(async () => {}),
      execution_get: vi.fn(async request => run({ jobId: request.jobId, snapshot: { status: 'running' } })),
    }
    const events: { name: string; data: string }[] = []
    const warn = vi.fn()
    let stream: (frame: string) => void = () => {}
    const workbenchEvents = {
      openEventStream: vi.fn(async (_input: unknown, options?: { signal?: AbortSignal }) => {
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const body = new ReadableStream<Uint8Array>({ start(value) { controller = value } })
        options?.signal?.addEventListener('abort', () => {
          try { controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })) } catch { /* already closed */ }
        })
        stream = frame => { controller.enqueue(new TextEncoder().encode(frame)) }
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }),
    }
    const box = harness(gateway, {}, undefined, {
      workbenchEvents,
      onWorkspaceEvent: (name, data) => {
        events.push({ name, data })
        if (name === 'workspace_decision') throw new Error('refresh failed')
      },
      warn,
    })
    const running = ticket({ assignments: [{ id: 'a1', state: 'running', createdAt: at, startedAt: at, executor: 'a2a',
      delegation: mirror({ job_id: 'job-1', status: 'running' }) }] })
    box.repo.tickets.save(running)
    box.a2a.deliver(running)
    await vi.waitFor(() => { expect(workbenchEvents.openEventStream).toHaveBeenCalledTimes(1) })
    stream('event: workspace_decision\ndata: {"decisionId":"wsd-1","cwd":"/repo"}\n\n')
    await vi.waitFor(() => { expect(events.map(event => event.name)).toEqual(['workspace_decision']) })
    expect(events[0]!.data).toContain('wsd-1')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('workspace_decision'))
    // A residency event is not a job moving, so it does not read the gateway.
    expect(gateway.execution_get).not.toHaveBeenCalled()
    stream('event: task_updated\ndata: {"jobId":"job-1"}\n\n')
    await vi.waitFor(() => { expect(gateway.execution_get).toHaveBeenCalledWith({ originSessionId: 'superagent-alice', jobId: 'job-1' }) })
    expect(events.map(event => event.name)).toEqual(['workspace_decision', 'task_updated'])
    box.a2a.dispose()
  })
})
