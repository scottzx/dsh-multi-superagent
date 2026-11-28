import { describe, expect, it, vi } from 'vitest'
import type { CoachGatewayPort } from '../src/app/tools/coach.ts'
import { COACH_GATEWAY_ORIGIN, COACH_TOOL_NAMES, COMPANION_NOTE_TOOL, HttpCoachGateway, coachTools } from '../src/app/tools/coach.ts'
import { hasOpenDelegatedTicket, superagentToolGuard } from '../src/app/sessions.ts'
import { Engine, MemoryRepositories, UserError, type Assessor, type Executor, type OutboundMessage, type Policy, type Team, type TeamTask } from '../src/core/index.ts'

const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

function harness() {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor, executor, outbox: {
    send: message => { outbox.push(message) }, status: () => undefined, withdraw: () => {} },
    superagent: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() } })
  return { repo, engine }
}

function fakeGateway(over: Partial<CoachGatewayPort> = {}) {
  const calls: { method: string; args: unknown }[] = []
  const note = (method: string, value: unknown = {}) => async (args: unknown) => { calls.push({ method, args }); return value }
  const port: CoachGatewayPort = {
    executionGet: note('execution_get'),
    approvalsList: note('approvals_list', []),
    ticketGet: note('ticket_get'),
    processAnswer: note('a2a_process_answer'),
    executionReview: async input => { calls.push({ method: 'execution_review', args: input }); return { review_status: input.reviewStatus } },
    executionContinue: note('execution_continue'),
    executionCancel: note('execution_cancel'),
    sessionMessageSend: note('session_message_send'),
    ...over,
  }
  return { calls, port }
}

function delegated() {
  const { repo, engine } = harness()
  engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', companionRoleId: 'norms', createdAt: '' })
  engine.addSuperagent({ id: 'outsider', name: 'Out', role: 'specialist', createdAt: '' })
  const team: Team = { id: 'g', name: 'g', kind: 'group', memberIds: ['lead', 'pm'], leadId: 'lead', createdAt: '' }
  engine.addTeam(team)
  const [task] = engine.proposeTeam('g', [{ assigneeId: 'pm', text: 'do it' }]) as [TeamTask]
  engine.dispatchTeam('g')
  const { ticketId } = engine.delegateTeamWork('g', task.id, 'build the sidebar', 'sidebar', ['src/client/roster.tsx'])
  const ticket = repo.tickets.get(ticketId)!
  const assignment = ticket.assignments[0]!
  assignment.executor = 'a2a'
  assignment.delegation = { job_id: 'job-1', updated_at: ticket.updatedAt, pending_proposal_count: 0, session_id: 'worker-remote' }
  repo.tickets.save(ticket)
  return { repo, engine, ticketId, task }
}

function toolsOf(world: ReturnType<typeof delegated>, gateway: CoachGatewayPort, deliver?: { prompt: (sessionId: string, requestId: string, text: string, mode: 'queue') => Promise<void> }, who = 'pm') {
  return coachTools({ superagent: world.engine.superagent(who)!, store: world.repo, engine: world.engine, gateway,
    ...deliver ? { deliver } : {} })
}
const run = (tools: ReturnType<typeof coachTools>, name: string, args: unknown) => tools.find(tool => tool.name === name)!.execute(args, new AbortController().signal)

describe('Coach tools', () => {
  it('names the four coach tools and keeps the companion note beside them', () => {
    expect(COACH_TOOL_NAMES).toEqual(['superagent_ticket_inspect', 'superagent_ticket_approve', 'superagent_ticket_reopen', 'superagent_ticket_stop_or_escalate'])
    expect(COACH_TOOL_NAMES).not.toContain(COMPANION_NOTE_TOOL)
  })

  it('inspects a delegated ticket and refuses one the specialist does not own', async () => {
    const world = delegated()
    const gateway = fakeGateway()
    const tools = toolsOf(world, gateway.port)
    const view = await run(tools, 'superagent_ticket_inspect', { ticket_id: world.ticketId }) as { mandate: { basis: { delegator?: string } }; delegation: { job_id: string }; gateway: { execution: unknown } }
    expect(view.mandate.basis.delegator).toBe('pm')
    expect(view.delegation.job_id).toBe('job-1')
    expect(gateway.calls.map(call => call.method)).toEqual(['execution_get', 'approvals_list', 'ticket_get'])
    await expect(run(toolsOf(world, gateway.port, undefined, 'outsider'), 'superagent_ticket_inspect', { ticket_id: world.ticketId })).rejects.toMatchObject({ code: 'ticketNotYours' })
    const lead = await run(toolsOf(world, gateway.port, undefined, 'lead'), 'superagent_ticket_inspect', { ticket_id: world.ticketId }) as { ticket_id: string }
    expect(lead.ticket_id).toBe(world.ticketId)
  })

  it('refuses a final accept while a dual-key proposal is open, and does not let approval_id bypass it', async () => {
    const world = delegated()
    const gateway = fakeGateway({
      ticketGet: async () => ({ proposals: [{ kind: 'permission_escalation', status: 'pending' }], pending_proposal_count: 1 }),
      approvalsList: async () => [{ id: 'ap-1', kind: 'permission' }],
      executionReview: async () => { throw new Error('review should not run') },
      processAnswer: async () => { throw new Error('process approval should not run') },
    })
    const tools = toolsOf(world, gateway.port)
    await expect(run(tools, 'superagent_ticket_approve', { ticket_id: world.ticketId, result_revision: 'r1', result_digest: 'd1' })).rejects.toMatchObject({ code: 'dualKeyBlocked' })
    await expect(run(tools, 'superagent_ticket_approve', { ticket_id: world.ticketId, approval_id: 'ap-1' })).rejects.toMatchObject({ code: 'dualKeyBlocked' })
    expect(gateway.calls.map(call => call.method)).not.toContain('execution_review')
    expect(gateway.calls.map(call => call.method)).not.toContain('a2a_process_answer')
    expect(world.repo.tickets.get(world.ticketId)?.assignments.at(-1)?.report).toBeUndefined()

    const clean = delegated()
    const allowed = fakeGateway({ approvalsList: async () => [{ id: 'ap-ok', kind: 'permission' }] })
    const process = await run(toolsOf(clean, allowed.port), 'superagent_ticket_approve', { ticket_id: clean.ticketId, approval_id: 'ap-ok' }) as { approved: string }
    expect(process.approved).toBe('process')
    expect(allowed.calls.some(call => call.method === 'a2a_process_answer' && (call.args as { outcome: string }).outcome === 'approved')).toBe(true)

    const named = delegated()
    const governance = fakeGateway({ approvalsList: async () => [{ id: 'ap-gov', kind: 'eval_change' }] })
    await expect(run(toolsOf(named, governance.port), 'superagent_ticket_approve', { ticket_id: named.ticketId, approval_id: 'ap-gov' })).rejects.toMatchObject({ code: 'dualKeyBlocked' })
    expect(governance.calls.map(call => call.method)).not.toContain('a2a_process_answer')

    const shapeless = delegated()
    const unknown = fakeGateway({ ticketGet: async () => ({ proposals: [{ title: 'not a kind' }] }) })
    await expect(run(toolsOf(shapeless, unknown.port), 'superagent_ticket_approve', { ticket_id: shapeless.ticketId, approval_id: 'ap-x' })).rejects.toMatchObject({ code: 'dualKeyBlocked', values: { kind: 'unrecognized' } })
  })

  it('reviews the gateway before reporting the ticket ready, and stops when the optimistic lock fails', async () => {
    const world = delegated()
    const order: string[] = []
    const gateway = fakeGateway({
      executionReview: async input => { order.push('review'); return { review_status: input.reviewStatus } },
    })
    const report = world.engine.report.bind(world.engine)
    world.engine.report = (id, body) => { order.push('report'); return report(id, body) }
    const tools = toolsOf(world, gateway.port)
    await expect(run(tools, 'superagent_ticket_approve', { ticket_id: world.ticketId })).rejects.toMatchObject({ code: 'reviewLockRequired' })
    const accepted = await run(tools, 'superagent_ticket_approve', { ticket_id: world.ticketId, result_revision: 'rev-2', result_digest: 'dig-2', note: 'Looks right.' }) as { open: boolean }
    expect(order).toEqual(['review', 'report'])
    expect(accepted.open).toBe(false)

    const again = delegated()
    const blocked = fakeGateway({ executionReview: async () => ({ conflict: true, review_status: 'accepted' }) })
    await expect(run(toolsOf(again, blocked.port), 'superagent_ticket_approve', { ticket_id: again.ticketId, result_revision: 'old', result_digest: 'old' })).rejects.toBeInstanceOf(UserError)
    expect(again.repo.tickets.get(again.ticketId)?.assignments.at(-1)?.report?.state).not.toBe('ready')

    for (const empty of [null, {}] as const) {
      const quiet = delegated()
      const gateway = fakeGateway({ executionReview: async () => empty })
      await expect(run(toolsOf(quiet, gateway.port), 'superagent_ticket_approve', { ticket_id: quiet.ticketId, result_revision: 'rev-2', result_digest: 'dig-2' })).rejects.toMatchObject({ code: 'reviewConflict' })
      expect(quiet.repo.tickets.get(quiet.ticketId)?.assignments.at(-1)?.report?.state).not.toBe('ready')
    }
    const stale = delegated()
    const mismatch = fakeGateway({ executionReview: async () => ({ review_status: 'accepted', result_revision: 'newer', result_digest: 'dig-2' }) })
    await expect(run(toolsOf(stale, mismatch.port), 'superagent_ticket_approve', { ticket_id: stale.ticketId, result_revision: 'rev-2', result_digest: 'dig-2' })).rejects.toMatchObject({ code: 'reviewConflict' })
    expect(stale.repo.tickets.get(stale.ticketId)?.assignments.at(-1)?.report?.state).not.toBe('ready')

    const bare = delegated()
    const stored = bare.repo.tickets.get(bare.ticketId)!
    delete stored.assignments[0]!.delegation
    bare.repo.tickets.save(stored)
    const missing = fakeGateway({ ticketGet: async () => ({ proposals: [{ kind: 'eval_change', status: 'pending' }] }) })
    await expect(run(toolsOf(bare, missing.port), 'superagent_ticket_approve', { ticket_id: bare.ticketId, result_revision: 'r', result_digest: 'd' })).rejects.toMatchObject({ code: 'delegationMissing' })
    expect(missing.calls).toEqual([])

    const wrapped = delegated()
    const listed = fakeGateway({ approvalsList: async () => ({ approvals: [{ id: 'ap-wrap', kind: 'promote_formal', status: 'pending' }] }) })
    await expect(run(toolsOf(wrapped, listed.port), 'superagent_ticket_approve', { ticket_id: wrapped.ticketId, approval_id: 'ap-wrap' })).rejects.toMatchObject({ code: 'dualKeyBlocked', values: { kind: 'promote_formal' } })
  })

  it('asks for changes and continues the same job without ending the ticket', async () => {
    const world = delegated()
    const gateway = fakeGateway()
    const tools = toolsOf(world, gateway.port)
    const result = await run(tools, 'superagent_ticket_reopen', { ticket_id: world.ticketId, feedback: 'Cover the rail.', issues: ['missing archive'] }) as { open: boolean; state: string }
    expect(result).toMatchObject({ open: true, state: 'progress' })
    expect(gateway.calls.map(call => call.method)).toEqual(['execution_review', 'execution_continue'])
    expect(gateway.calls[1]!.args).toBe('job-1')
    expect(world.repo.tickets.get(world.ticketId)?.ended).toBeUndefined()
  })

  it('stops through the engine and the gateway, and escalates a dual-key proposal without approving it', async () => {
    const world = delegated()
    const gateway = fakeGateway()
    const tools = toolsOf(world, gateway.port)
    const stopped = await run(tools, 'superagent_ticket_stop_or_escalate', { ticket_id: world.ticketId, action: 'stop', reason: 'Out of bounds.', approval_id: 'ap-9' }) as { open: boolean }
    expect(stopped.open).toBe(false)
    expect(world.repo.tickets.get(world.ticketId)?.ended?.outcome).toBe('stopped')
    expect(gateway.calls.map(call => call.method)).toEqual(['a2a_process_answer', 'execution_cancel'])
    expect(gateway.calls[0]!.args).toMatchObject({ outcome: 'rejected', stopTask: true })

    const fresh = delegated()
    const gate = fakeGateway()
    const escalated = await run(toolsOf(fresh, gate.port), 'superagent_ticket_stop_or_escalate', { ticket_id: fresh.ticketId, action: 'escalate', reason: 'Needs a person.', proposal_kind: 'promote_formal' }) as { attention: string }
    expect(escalated.attention).toBe('Needs a person.')
    expect(fresh.repo.tickets.get(fresh.ticketId)?.attention?.question).toBe('Needs a person.')
    expect(fresh.repo.tickets.get(fresh.ticketId)?.assignments.at(-1)?.report?.state).toBe('blocked')
    expect(gate.calls.filter(call => call.method === 'a2a_process_answer' || call.method === 'execution_review')).toEqual([])
  })

  it('queues a companion note and never steers', async () => {
    const world = delegated()
    const gateway = fakeGateway()
    const prompt = vi.fn(async (_sessionId: string, _requestId: string, _text: string, _mode: 'queue') => {})
    const tools = toolsOf(world, gateway.port, { prompt })
    const noted = await run(tools, COMPANION_NOTE_TOOL, { summary: 'Prefer the tree collapsed on a phone.', category: 'solution', evidence: { ticket_id: world.ticketId, job_id: 'job-1' } }) as { delivery_mode: string; session_id: string }
    expect(noted).toMatchObject({ queued: true, session_id: 'superagent-companion-pm', delivery_mode: 'queue' })
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(prompt.mock.calls[0]?.[3]).toBe('queue')
    expect(gateway.calls.map(call => call.method)).not.toContain('session_message_send')

    const remote = fakeGateway()
    const queued = await run(toolsOf(world, remote.port), COMPANION_NOTE_TOOL, { summary: 'Check the archive control.', category: 'check' }) as { delivery_mode: string }
    expect(queued.delivery_mode).toBe('queue')
    expect(remote.calls[0]).toMatchObject({ method: 'session_message_send', args: { deliveryMode: 'queue', sessionId: 'superagent-companion-pm' } })
  })

  it('posts coach methods to the loopback gateway invoke entry', async () => {
    const seen: { url: string; body: unknown }[] = []
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) })
      return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 })
    })
    const gateway = new HttpCoachGateway(COACH_GATEWAY_ORIGIN, fetchImpl as unknown as typeof fetch)
    await gateway.executionReview({ originSessionId: 'superagent-pm', jobId: 'job-1', reviewStatus: 'accepted', resultRevision: 'r', resultDigest: 'd' })
    await gateway.sessionMessageSend({ originSessionId: 'superagent-pm', sessionId: 'superagent-companion-pm', text: 'note', deliveryMode: 'queue' })
    const review = seen[0]!.body as { method: string; service_id?: string; params: Record<string, unknown> }
    expect(review.method).toBe('execution_review')
    expect(review.service_id).toBeUndefined()
    expect(review.params).toEqual({ originSessionId: 'superagent-pm', jobId: 'job-1', reviewStatus: 'accepted', resultRevision: 'r', resultDigest: 'd' })
    expect(seen[0]).toMatchObject({ url: 'http://127.0.0.1:36814/invoke' })
    expect(seen[1]!.body).toMatchObject({ method: 'session_message_send', params: { originSessionId: 'superagent-pm', deliveryMode: 'queue', sessionId: 'superagent-companion-pm' } })
    expect(seen[1]!.body).not.toHaveProperty('service_id')
  })
})

describe('delegated-ticket guard', () => {
  it('allows coach tools after a waiting report ends the turn, and still blocks the shell and file writes', () => {
    const world = delegated()
    expect(hasOpenDelegatedTicket(world.repo.tickets.list(), 'pm')).toBe(true)
    world.engine.reportTeamTask(world.task.id, { state: 'waiting', summary: 'Holding for review.' })
    const task = world.engine.tasks('g').find(item => item.id === world.task.id)!
    const working = task.state === 'working' && !!task.turn && task.turn.state !== 'ended'
    expect(working).toBe(false)
    const member = world.engine.superagent('pm')
    expect(superagentToolGuard({ member, tool: 'bash', working, openDelegated: true })).toMatch(/No team task/)
    expect(superagentToolGuard({ member, tool: 'write', working, openDelegated: true })).toMatch(/No team task/)
    expect(superagentToolGuard({ member, tool: 'edit', working, openDelegated: true })).toMatch(/No team task/)
    expect(superagentToolGuard({ member, tool: 'superagent_ticket_approve', working, openDelegated: true })).toBeUndefined()
    expect(superagentToolGuard({ member, tool: 'superagent_ticket_reopen', working, openDelegated: true })).toBeUndefined()
    expect(superagentToolGuard({ member, tool: COMPANION_NOTE_TOOL, working: false, openDelegated: false })).toBeUndefined()
    expect(superagentToolGuard({ member: { disabled: { at: '', by: 'panel' } }, tool: 'superagent_ticket_inspect', working: false, openDelegated: true })).toMatch(/disabled/)
  })
})
