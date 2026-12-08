import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { Service } from '@1agents/dreammate-network'
import type { CoachGatewayPort } from '../src/app/tools/coach.ts'
import { COACH_GATEWAY_ORIGIN, COACH_TOOL_NAMES, COMPANION_NOTE_TOOL, EXEMPLAR_CAPTURE_TOOL, EXEMPLARS_TOOL, TARGETS_TOOL, HttpCoachGateway, coachTools } from '../src/app/tools/coach.ts'
import { CoachContractError } from '../src/app/tools/gateway-manifest.ts'
import { key } from '../src/core/ids.ts'
import { hasOpenDelegatedTicket, superagentToolGuard } from '../src/app/sessions.ts'
import { superagentTools } from '../src/app/tools/superagent.ts'
import { superagentList } from '../src/app/views/teams.ts'
import { Engine, MemoryRepositories, UserError, type Assessor, type Executor, type OutboundMessage, type Policy, type Team, type TeamTask } from '../src/core/index.ts'
import type { Store } from '../src/app/store.ts'

const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

function harness() {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const runner = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn(), wake: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor, executor, outbox: {
    send: message => { outbox.push(message) }, status: () => undefined, withdraw: () => {} },
    superagent: runner })
  return { repo, engine, executor, runner }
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
  assignment.delegation = { job_id: 'job-1', updated_at: ticket.updatedAt, pending_proposal_count: 0, session_id: 'worker-remote',
    attempt_id: 'attempt-1', result_revision: 'rev-stored', result_digest: 'dig-stored' }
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
    expect(gateway.calls[2]!.args).toBe('job-1')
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
    expect(allowed.calls.some(call => call.method === 'a2a_process_answer' && (call.args as { outcome: string; jobId: string; agent: string }).outcome === 'approved'
      && (call.args as { jobId: string }).jobId === 'job-1' && (call.args as { agent: string }).agent === 'pm')).toBe(true)

    const byRequest = delegated()
    const requests = fakeGateway({ approvalsList: async () => ({ requests: [{ requestId: 'prc-1', jobId: 'job-1', attemptId: 'attempt-1', kind: 'question', status: 'pending' }] }) })
    // PR 23 §5.4: a `question` is human-only, so a specialist Coach can neither answer it nor approve it by id.
    await expect(run(toolsOf(byRequest, requests.port), 'superagent_ticket_approve', { ticket_id: byRequest.ticketId, approval_id: 'prc-1' }))
      .rejects.toMatchObject({ code: 'dualKeyBlocked', values: { kind: 'question' } })
    expect(requests.calls.map(call => call.method)).not.toContain('a2a_process_answer')
    const governed = fakeGateway({ approvalsList: async () => ({ requests: [{ requestId: 'prc-gov', kind: 'promote_formal', status: 'pending' }] }) })
    await expect(run(toolsOf(byRequest, governed.port), 'superagent_ticket_approve', { ticket_id: byRequest.ticketId, approval_id: 'prc-gov' })).rejects.toMatchObject({ code: 'dualKeyBlocked', values: { kind: 'promote_formal' } })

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
    let review: unknown
    const gateway = fakeGateway({
      executionReview: async input => { order.push('review'); review = input; return { review_status: input.reviewStatus } },
    })
    const report = world.engine.report.bind(world.engine)
    world.engine.report = (id, body) => { order.push('report'); return report(id, body) }
    const tools = toolsOf(world, gateway.port)
    await expect(run(tools, 'superagent_ticket_approve', { ticket_id: world.ticketId })).rejects.toMatchObject({ code: 'reviewLockRequired' })
    const accepted = await run(tools, 'superagent_ticket_approve', { ticket_id: world.ticketId, result_revision: 'rev-2', result_digest: 'dig-2', note: 'Looks right.' }) as { open: boolean }
    expect(order).toEqual(['review', 'report'])
    expect(accepted.open).toBe(false)
    expect(review).toMatchObject({
      jobId: 'job-1', attemptId: 'attempt-1', resultRevision: 'rev-2', resultDigest: 'dig-2', reviewStatus: 'accepted',
      decidedBy: { kind: 'coach', agent: 'pm', sessionId: 'superagent-pm' },
    })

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

    const camel = delegated()
    const camelGateway = fakeGateway({ executionReview: async () => ({ reviewStatus: 'accepted', resultRevision: 'rev-2', resultDigest: 'dig-2', attemptId: 'attempt-1' }) })
    const camelAccepted = await run(toolsOf(camel, camelGateway.port), 'superagent_ticket_approve', { ticket_id: camel.ticketId, result_revision: 'rev-2', result_digest: 'dig-2' }) as { open: boolean; approved: string }
    expect(camelAccepted).toMatchObject({ approved: 'final', open: false })
    const camelStale = delegated()
    const camelMismatch = fakeGateway({ executionReview: async () => ({ reviewStatus: 'accepted', resultRevision: 'newer', resultDigest: 'dig-2' }) })
    await expect(run(toolsOf(camelStale, camelMismatch.port), 'superagent_ticket_approve', { ticket_id: camelStale.ticketId, result_revision: 'rev-2', result_digest: 'dig-2' })).rejects.toMatchObject({ code: 'reviewConflict' })
    expect(camelStale.repo.tickets.get(camelStale.ticketId)?.assignments.at(-1)?.report?.state).not.toBe('ready')
    const split = delegated()
    const disagreed = fakeGateway({ executionReview: async () => ({ review_status: 'accepted', reviewStatus: 'changes_requested', resultRevision: 'rev-2', resultDigest: 'dig-2' }) })
    await expect(run(toolsOf(split, disagreed.port), 'superagent_ticket_approve', { ticket_id: split.ticketId, result_revision: 'rev-2', result_digest: 'dig-2' })).rejects.toMatchObject({ code: 'reviewConflict' })

    const unlocked = delegated()
    const bareDelegation = unlocked.repo.tickets.get(unlocked.ticketId)!
    bareDelegation.assignments[0]!.delegation = { job_id: 'job-1', updated_at: bareDelegation.updatedAt }
    unlocked.repo.tickets.save(bareDelegation)
    const noAttempt = fakeGateway()
    await expect(run(toolsOf(unlocked, noAttempt.port), 'superagent_ticket_approve', { ticket_id: unlocked.ticketId, result_revision: 'rev-2', result_digest: 'dig-2' })).rejects.toMatchObject({ code: 'reviewLockRequired' })
    expect(noAttempt.calls.map(call => call.method)).not.toContain('execution_review')
    expect(unlocked.repo.tickets.get(unlocked.ticketId)?.assignments.at(-1)?.report?.state).not.toBe('ready')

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
    expect(gateway.calls.map(call => call.method)).toEqual(['execution_get', 'execution_review', 'execution_continue', 'session_message_send'])
    expect(gateway.calls[1]!.args).toMatchObject({
      jobId: 'job-1', attemptId: 'attempt-1', resultRevision: 'rev-stored', resultDigest: 'dig-stored', reviewStatus: 'changes_requested',
      note: 'Cover the rail.\nmissing archive', decidedBy: { kind: 'coach', agent: 'pm', sessionId: 'superagent-pm' },
    })
    expect(gateway.calls[2]!.args).toMatchObject({
      jobId: 'job-1', originSessionId: 'superagent-pm', prompt: 'Cover the rail.\nmissing archive',
      initiatedBy: { kind: 'coach', agent: 'pm', sessionId: 'superagent-pm' },
    })
    expect(world.repo.tickets.get(world.ticketId)?.ended).toBeUndefined()

    const live = delegated()
    const stored = live.repo.tickets.get(live.ticketId)!
    stored.assignments[0]!.delegation = { job_id: 'job-1', updated_at: stored.updatedAt }
    live.repo.tickets.save(stored)
    const viewed = fakeGateway({
      executionGet: async () => ({
        jobId: 'job-1', currentAttemptId: 'att-live', executionStatus: 'completed',
        delegationMirror: { job_id: 'job-1', attempt_id: 'att-mirror', result_revision: 'rev-mirror', result_digest: 'dig-mirror', updated_at: stored.updatedAt },
        result: { attemptId: 'att-live', resultRevision: 'rev-live', resultDigest: 'dig-live', resultSummary: 'done' },
      }),
    })
    await run(toolsOf(live, viewed.port), 'superagent_ticket_reopen', { ticket_id: live.ticketId, feedback: 'Use the live lock.' })
    expect(viewed.calls.find(call => call.method === 'execution_review')!.args).toMatchObject({
      attemptId: 'att-live', resultRevision: 'rev-live', resultDigest: 'dig-live', reviewStatus: 'changes_requested',
    })

    const missing = delegated()
    const cleared = missing.repo.tickets.get(missing.ticketId)!
    cleared.assignments[0]!.delegation = { job_id: 'job-1', updated_at: cleared.updatedAt }
    missing.repo.tickets.save(cleared)
    const blocked = fakeGateway()
    await expect(run(toolsOf(missing, blocked.port), 'superagent_ticket_reopen', { ticket_id: missing.ticketId, feedback: 'Again.' })).rejects.toMatchObject({ code: 'reviewLockRequired' })
    expect(blocked.calls.map(call => call.method)).toEqual(['execution_get'])
    expect(missing.repo.tickets.get(missing.ticketId)?.assignments.at(-1)?.report).toBeUndefined()
    expect(missing.repo.tickets.get(missing.ticketId)?.ended).toBeUndefined()
  })

  it('stops through the engine and the gateway, and escalates a dual-key proposal without approving it', async () => {
    const world = delegated()
    const gateway = fakeGateway()
    const tools = toolsOf(world, gateway.port)
    const stopped = await run(tools, 'superagent_ticket_stop_or_escalate', { ticket_id: world.ticketId, action: 'stop', reason: 'Out of bounds.', approval_id: 'ap-9' }) as { open: boolean }
    expect(stopped.open).toBe(false)
    expect(world.repo.tickets.get(world.ticketId)?.ended?.outcome).toBe('stopped')
    expect(gateway.calls.map(call => call.method)).toEqual(['a2a_process_answer', 'execution_cancel'])
    expect(gateway.calls[0]!.args).toMatchObject({ outcome: 'rejected', stopTask: true, jobId: 'job-1', agent: 'pm' })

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

  it('queues a low-noise companion signal after reopen and final accept', async () => {
    const world = delegated()
    const gateway = fakeGateway()
    const prompt = vi.fn(async (_sessionId: string, _requestId: string, _text: string, mode: 'queue') => { expect(mode).toBe('queue') })
    const tools = toolsOf(world, gateway.port, { prompt })
    await run(tools, 'superagent_ticket_reopen', { ticket_id: world.ticketId, feedback: 'Cover the rail.', issues: ['missing archive'] })
    expect(prompt).toHaveBeenCalledTimes(1)
    const reopened = String(prompt.mock.calls[0]?.[2])
    expect(reopened).toContain('Companion signal: reopen')
    expect(reopened).toContain(`ticket_id: ${world.ticketId}`)
    expect(reopened).toContain('job_id: job-1')
    expect(reopened).toContain('Cover the rail.')
    expect(reopened).toContain('missing archive')
    expect(prompt.mock.calls[0]?.[0]).toBe('superagent-companion-pm')
    expect(prompt.mock.calls[0]?.[3]).toBe('queue')
    expect(gateway.calls.map(call => call.method)).not.toContain('session_message_send')

    prompt.mockClear()
    const accepted = await run(tools, 'superagent_ticket_approve', { ticket_id: world.ticketId, result_revision: 'rev-2', result_digest: 'dig-2', note: 'Looks right.' }) as { approved: string; open: boolean }
    expect(accepted).toMatchObject({ approved: 'final', open: false })
    const acceptedText = String(prompt.mock.calls[0]?.[2])
    expect(acceptedText).toContain('Companion signal: accepted')
    expect(acceptedText).toContain(`ticket_id: ${world.ticketId}`)
    expect(acceptedText).toContain('job_id: job-1')
    expect(acceptedText).toContain('Looks right.')
    expect(prompt.mock.calls[0]?.[3]).toBe('queue')

    const remote = delegated()
    const remoteGate = fakeGateway()
    await run(toolsOf(remote, remoteGate.port), 'superagent_ticket_reopen', { ticket_id: remote.ticketId, feedback: 'Use the gateway queue.' })
    const sent = remoteGate.calls.find(call => call.method === 'session_message_send')
    expect(sent?.args).toMatchObject({ deliveryMode: 'queue', sessionId: 'superagent-companion-pm', originSessionId: 'superagent-pm',
      correlation: { ticket_id: remote.ticketId, job_id: 'job-1' } })
    expect(String((sent?.args as { text: string }).text)).toContain('Companion signal: reopen')
    expect(remoteGate.calls.some(call => call.method === 'session_message_send' && (call.args as { deliveryMode?: string }).deliveryMode !== 'queue')).toBe(false)
    const long = delegated()
    const longGate = fakeGateway()
    const feedback = 'x'.repeat(300)
    await run(toolsOf(long, longGate.port), 'superagent_ticket_reopen', { ticket_id: long.ticketId, feedback })
    const longSent = longGate.calls.find(call => call.method === 'session_message_send')!.args as { summary: string; text: string }
    expect(longSent.summary).toBe(feedback.slice(0, 240))
    expect(longSent.text).toContain(feedback)

    const quiet = delegated()
    quiet.engine.updateSuperagent('pm', { companionRoleId: null })
    const quietGate = fakeGateway()
    const quietPrompt = vi.fn(async () => {})
    await run(toolsOf(quiet, quietGate.port, { prompt: quietPrompt }), 'superagent_ticket_reopen', { ticket_id: quiet.ticketId, feedback: 'No companion.' })
    expect(quietPrompt).not.toHaveBeenCalled()
    expect(quietGate.calls.map(call => call.method)).not.toContain('session_message_send')
    expect(quiet.repo.tickets.get(quiet.ticketId)?.assignments.at(-1)?.report?.state).toBe('progress')

    const broken = delegated()
    const brokenGate = fakeGateway()
    const fail = vi.fn(async () => { throw new Error('queue down') })
    const done = await run(toolsOf(broken, brokenGate.port, { prompt: fail }), 'superagent_ticket_approve', {
      ticket_id: broken.ticketId, result_revision: 'rev-2', result_digest: 'dig-2', note: 'Ship it.' }) as { open: boolean; approved: string }
    expect(done).toMatchObject({ approved: 'final', open: false })
    expect(broken.repo.tickets.get(broken.ticketId)?.ended?.outcome).toBe('completed')
    await Promise.resolve()

    const reopenBroken = delegated()
    const reopenFail = vi.fn(async () => { throw new Error('queue down') })
    const reopenedTicket = await run(toolsOf(reopenBroken, fakeGateway().port, { prompt: reopenFail }), 'superagent_ticket_reopen', {
      ticket_id: reopenBroken.ticketId, feedback: 'Still open.' }) as { open: boolean; state: string }
    expect(reopenedTicket).toMatchObject({ open: true, state: 'progress' })
    expect(reopenBroken.repo.tickets.get(reopenBroken.ticketId)?.ended).toBeUndefined()

    const processWorld = delegated()
    const processPrompt = vi.fn(async () => {})
    const processGate = fakeGateway({ approvalsList: async () => [{ id: 'ap-ok', kind: 'permission' }] })
    const processed = await run(toolsOf(processWorld, processGate.port, { prompt: processPrompt }), 'superagent_ticket_approve', { ticket_id: processWorld.ticketId, approval_id: 'ap-ok' }) as { approved: string }
    expect(processed.approved).toBe('process')
    expect(processPrompt).not.toHaveBeenCalled()
  })

  it('posts coach methods to the loopback gateway invoke entry', async () => {
    const seen: { url: string; body: { method: string; service_id?: string; params: Record<string, unknown> } }[] = []
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> } })
      return new Response(JSON.stringify({ result: { ok: true } }), { status: 200 })
    })
    const gateway = new HttpCoachGateway(COACH_GATEWAY_ORIGIN, fetchImpl as unknown as typeof fetch)
    const decidedBy = { kind: 'coach' as const, agent: 'pm', sessionId: 'superagent-pm' }
    await gateway.executionReview({ originSessionId: 'superagent-pm', jobId: 'job-1', attemptId: 'att-1', reviewStatus: 'accepted', resultRevision: 'r', resultDigest: 'd', decidedBy })
    await gateway.sessionMessageSend({ originSessionId: 'superagent-pm', sessionId: 'superagent-companion-pm', text: 'note', deliveryMode: 'queue' })
    const review = seen[0]!.body
    expect(review.method).toBe('execution_review')
    expect(review.service_id).toBeUndefined()
    expect(review.params).toEqual({ originSessionId: 'superagent-pm', jobId: 'job-1', attemptId: 'att-1', reviewStatus: 'accepted', resultRevision: 'r', resultDigest: 'd', decidedBy })
    expect(seen[0]).toMatchObject({ url: 'http://127.0.0.1:36814/invoke' })
    expect(seen[1]!.body).toMatchObject({ method: 'session_message_send', params: { fromSessionId: 'superagent-pm', toSessionId: 'superagent-companion-pm', text: 'note', mode: 'queue' } })
    expect(seen[1]!.body.params).not.toHaveProperty('originSessionId')
    expect(seen[1]!.body.params).not.toHaveProperty('sessionId')
    expect(seen[1]!.body.params).not.toHaveProperty('deliveryMode')
    expect(seen[1]!.body).not.toHaveProperty('service_id')
  })
})

describe('HttpCoachGateway wire format', () => {
  const actor = { kind: 'coach' as const, agent: 'pm', sessionId: 'superagent-pm' }
  function scripted(handler: (method: string, params: Record<string, unknown>, call: number) => { status?: number; body?: unknown; text?: string }) {
    const seen: { url: string; method: string; params: Record<string, unknown>; service_id?: string }[] = []
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown>; service_id?: string }
      seen.push({ url: String(url), method: sent.method, params: sent.params, ...sent.service_id ? { service_id: sent.service_id } : {} })
      const result = handler(sent.method, sent.params, seen.length)
      const text = result.text ?? JSON.stringify(result.body ?? {})
      return new Response(text, { status: result.status ?? 200, headers: { 'content-type': 'application/json' } })
    })
    return { seen, gateway: new HttpCoachGateway(COACH_GATEWAY_ORIGIN, fetchImpl as unknown as typeof fetch) }
  }
  const jobView = {
    jobId: 'job-1', currentAttemptId: 'att-1', executionStatus: 'completed', businessAcceptance: { reviewStatus: 'pending' },
    delegationMirror: { job_id: 'job-1', attempt_id: 'att-1', result_revision: 'rev-1', result_digest: 'dig-1', updated_at: 't' },
    result: { attemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'dig-1', resultSummary: 'done' },
  }

  it('keeps a job view intact and unwraps only a result envelope', async () => {
    const gateway = scripted((method) => {
      if (method === 'execution_get') return { body: jobView }
      if (method === 'execution_cancel') return { body: { result: { ok: true } } }
      return { body: { result: { jobId: 'job-1', title: 'ticket' } } }
    })
    await expect(gateway.gateway.executionGet('job-1', 'superagent-pm')).resolves.toEqual(jobView)
    expect(gateway.seen[0]).toMatchObject({ url: COACH_GATEWAY_ORIGIN + '/invoke', method: 'execution_get',
      params: { originSessionId: 'superagent-pm', jobId: 'job-1', includeDelegationMirror: true } })
    expect(gateway.seen[0]).not.toHaveProperty('service_id')
    await expect(gateway.gateway.executionCancel('job-1', 'superagent-pm')).resolves.toEqual({ ok: true })
    await expect(gateway.gateway.ticketGet('job-1', 'superagent-pm')).resolves.toEqual({ jobId: 'job-1', title: 'ticket' })
    const protectedKeys = scripted(() => ({ body: { messageId: 'm-1', receipt: { id: 'r-1' }, result: { swallowed: true } } }))
    await expect(protectedKeys.gateway.sessionMessageSend({ originSessionId: 'superagent-pm', sessionId: 'superagent-companion-pm', text: 'note', deliveryMode: 'queue' })).resolves.toEqual({ messageId: 'm-1', receipt: { id: 'r-1' }, result: { swallowed: true } })
  })

  it('retries execution_get once when a strict gateway rejects includeDelegationMirror', async () => {
    const strict = scripted((method, params) => {
      if (method === 'execution_get' && params.includeDelegationMirror === true) return { status: 400, body: { error: 'Invalid method parameters' } }
      return { body: jobView }
    })
    await expect(strict.gateway.executionGet('job-1', 'superagent-pm')).resolves.toEqual(jobView)
    expect(strict.seen.map(call => call.params)).toEqual([
      { originSessionId: 'superagent-pm', jobId: 'job-1', includeDelegationMirror: true },
      { originSessionId: 'superagent-pm', jobId: 'job-1' },
    ])
    const plain = scripted(() => ({ status: 400, text: 'Invalid method parameters' }))
    await expect(plain.gateway.executionGet('job-1', 'superagent-pm')).rejects.toThrow(/Invalid method parameters/)
    expect(plain.seen).toHaveLength(2)
    const other = scripted(() => ({ status: 400, body: { error: 'boom' } }))
    await expect(other.gateway.executionGet('job-1', 'superagent-pm')).rejects.toThrow(/boom/)
    expect(other.seen).toHaveLength(1)
  })

  it('lists process requests and reads requestId without dropping the requests array', async () => {
    const requests = { requests: [{ requestId: 'prc-1', jobId: 'job-1', attemptId: 'att-1', kind: 'permission', status: 'pending' }], result: { swallowed: true } }
    const gateway = scripted(() => ({ body: requests }))
    await expect(gateway.gateway.approvalsList('job-1', 'superagent-pm')).resolves.toEqual(requests)
    expect(gateway.seen[0]).toMatchObject({ method: 'execution_process_requests', params: { originSessionId: 'superagent-pm', jobId: 'job-1' } })
  })

  it('gets a ticket by jobId and treats a missing ticket as null', async () => {
    const found = scripted(() => ({ body: { jobId: 'job-1', ticketId: 't-1' } }))
    await expect(found.gateway.ticketGet('job-1', 'superagent-pm')).resolves.toEqual({ jobId: 'job-1', ticketId: 't-1' })
    expect(found.seen[0]).toMatchObject({ method: 'ticket_get', params: { originSessionId: 'superagent-pm', jobId: 'job-1' } })
    for (const text of ['没有任务单', 'No ticket for this job', 'Ticket not found']) {
      const missing = scripted(() => ({ status: 400, body: { error: text } }))
      await expect(missing.gateway.ticketGet('job-1', 'superagent-pm')).resolves.toBeNull()
    }
    const plain = scripted(() => ({ status: 400, text: '这个 job 没有任务单' }))
    await expect(plain.gateway.ticketGet('job-1', 'superagent-pm')).resolves.toBeNull()
    const denied = scripted(() => ({ status: 400, body: { error: 'Invalid method parameters' } }))
    await expect(denied.gateway.ticketGet('job-1', 'superagent-pm')).rejects.toThrow(/Invalid method parameters/)
    const down = scripted(() => ({ status: 500, body: { error: '没有任务单' } }))
    await expect(down.gateway.ticketGet('job-1', 'superagent-pm')).rejects.toThrow(/没有任务单/)
  })

  it('answers a process request with the live execution_process_answer keys', async () => {
    const gateway = scripted(() => ({ body: { requestId: 'prc-1', outcome: 'approved' } }))
    await gateway.gateway.processAnswer({ jobId: 'job-1', approvalId: 'prc-1', outcome: 'approved', agent: 'pm', originSessionId: 'superagent-pm', note: 'ok' })
    expect(gateway.seen[0]).toMatchObject({ method: 'execution_process_answer', params: {
      originSessionId: 'superagent-pm', jobId: 'job-1', requestId: 'prc-1', clientRequestId: 'coach-answer:job-1:prc-1:approved',
      outcome: 'approved', note: 'ok', decidedBy: actor,
    } })
    expect(gateway.seen[0]!.params).not.toHaveProperty('stopTask')
    expect(gateway.seen[0]!.params).not.toHaveProperty('approvalId')
    await gateway.gateway.processAnswer({ jobId: 'job-1', approvalId: 'prc-9', outcome: 'rejected', agent: 'pm', originSessionId: 'superagent-pm', stopTask: true, note: 'stop', clientRequestId: 'custom-answer' })
    expect(gateway.seen[1]!.params).toMatchObject({ requestId: 'prc-9', clientRequestId: 'custom-answer', outcome: 'rejected', stopTask: true, decidedBy: actor })
    await expect(gateway.gateway.approvalsList('job-1', 'superagent-pm')).resolves.toEqual({ requestId: 'prc-1', outcome: 'approved' })
  })

  it('reviews with the strict lock and returns the camelCase receipt unchanged', async () => {
    const receipt = { attemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'dig-1', reviewStatus: 'changes_requested', note: 'again', decidedBy: actor, recordedAt: 't' }
    const gateway = scripted(() => ({ body: receipt }))
    await expect(gateway.gateway.executionReview({
      originSessionId: 'superagent-pm', jobId: 'job-1', attemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'dig-1',
      reviewStatus: 'changes_requested', note: 'again', decidedBy: actor,
    })).resolves.toEqual(receipt)
    expect(gateway.seen[0]).toMatchObject({ method: 'execution_review', params: {
      originSessionId: 'superagent-pm', jobId: 'job-1', attemptId: 'att-1', resultRevision: 'rev-1', resultDigest: 'dig-1',
      reviewStatus: 'changes_requested', note: 'again', decidedBy: actor,
    } })
  })

  it('continues with input.prompt, a stable clientRequestId, and initiatedBy', async () => {
    const gateway = scripted(() => ({ body: jobView }))
    await gateway.gateway.executionContinue({ jobId: 'job-1', originSessionId: 'superagent-pm', prompt: 'Cover the rail.', initiatedBy: actor })
    await gateway.gateway.executionContinue({ jobId: 'job-1', originSessionId: 'superagent-pm', prompt: 'Cover the rail.', initiatedBy: actor })
    await gateway.gateway.executionContinue({ jobId: 'job-1', originSessionId: 'superagent-pm', prompt: 'Different.', initiatedBy: actor, clientRequestId: 'custom-continue' })
    const expected = `coach-continue:job-1:${key('Cover the rail.')}`
    expect(gateway.seen[0]).toMatchObject({ method: 'execution_continue', params: {
      originSessionId: 'superagent-pm', jobId: 'job-1', input: { prompt: 'Cover the rail.' }, clientRequestId: expected, initiatedBy: actor,
    } })
    expect(gateway.seen[1]!.params.clientRequestId).toBe(expected)
    expect(gateway.seen[2]!.params).toMatchObject({ input: { prompt: 'Different.' }, clientRequestId: 'custom-continue' })
    expect(gateway.seen[0]!.params.clientRequestId).not.toBe(gateway.seen[2]!.params.clientRequestId)
  })

  it('binds a session, and checks session_bind only when the manifest declares it', async () => {
    const seen: { method: string; params: Record<string, unknown> }[] = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push(JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    const plain = new HttpCoachGateway(COACH_GATEWAY_ORIGIN, fetchImpl as unknown as typeof fetch)
    await expect(plain.sessionBind({ originSessionId: 'superagent-pm', host: 'dsh-host', sessionId: 'superagent-pm' })).resolves.toEqual({ ok: true })
    expect(seen).toEqual([{ method: 'session_bind', params: { originSessionId: 'superagent-pm', host: 'dsh-host', sessionId: 'superagent-pm' } }])

    const service = structuredClone(JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures/a2a-gateway-coach-methods.json'), 'utf8')) as Service)
    const missingFetch = vi.fn(async () => new Response(JSON.stringify({ bound: true }), { status: 200 }))
    const missing = new HttpCoachGateway(COACH_GATEWAY_ORIGIN, missingFetch as unknown as typeof fetch, { manifest: service })
    await expect(missing.sessionBind({ originSessionId: 'superagent-pm', host: 'dsh-host', sessionId: 'superagent-pm' })).resolves.toEqual({ bound: true })
    expect(missingFetch).toHaveBeenCalledTimes(1)

    const strict = structuredClone(service)
    strict.methods!.session_bind = { description: 'bind', parameters: { type: 'object', additionalProperties: false, required: ['originSessionId'],
      properties: { originSessionId: { type: 'string' } } } } as NonNullable<Service['methods']>[string]
    const strictFetch = vi.fn(async () => new Response(JSON.stringify({ bound: true }), { status: 200 }))
    const checked = new HttpCoachGateway(COACH_GATEWAY_ORIGIN, strictFetch as unknown as typeof fetch, { manifest: strict })
    await expect(checked.sessionBind({ originSessionId: 'superagent-pm', host: 'dsh-host', sessionId: 'superagent-pm' })).rejects.toBeInstanceOf(CoachContractError)
    expect(strictFetch).not.toHaveBeenCalled()

    const allowed = structuredClone(service)
    allowed.methods!.session_bind = { description: 'bind', parameters: { type: 'object', additionalProperties: false,
      required: ['originSessionId', 'host', 'sessionId'],
      properties: { originSessionId: { type: 'string' }, host: { type: 'string' }, sessionId: { type: 'string' } } } } as NonNullable<Service['methods']>[string]
    const allowedSeen: { params: Record<string, unknown> }[] = []
    const allowedFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { params: Record<string, unknown> }
      allowedSeen.push(sent)
      return new Response(JSON.stringify({ bound: true }), { status: 200 })
    })
    const passing = new HttpCoachGateway(COACH_GATEWAY_ORIGIN, allowedFetch as unknown as typeof fetch, { manifest: allowed })
    await expect(passing.sessionBind({ originSessionId: 'superagent-pm', host: 'dsh-host', sessionId: 'superagent-pm' })).resolves.toEqual({ bound: true })
    expect(allowedSeen[0]?.params).toEqual({ originSessionId: 'superagent-pm', host: 'dsh-host', sessionId: 'superagent-pm' })
  })

  it('sends a companion note with fromSessionId, toSessionId, and mode queue', async () => {
    const gateway = scripted(() => ({ body: { messageId: 'm-1', receipt: { queued: true } } }))
    await expect(gateway.gateway.sessionMessageSend({
      originSessionId: 'superagent-pm', sessionId: 'superagent-companion-pm', text: 'note', deliveryMode: 'queue', summary: 'note',
      correlation: { ticket_id: 't1', job_id: 'job-1' },
    })).resolves.toEqual({ messageId: 'm-1', receipt: { queued: true } })
    expect(gateway.seen[0]).toMatchObject({ method: 'session_message_send', params: {
      fromSessionId: 'superagent-pm', toSessionId: 'superagent-companion-pm', text: 'note', mode: 'queue', summary: 'note',
      correlation: { ticket_id: 't1', job_id: 'job-1' },
    } })
    expect(gateway.seen[0]!.params).not.toHaveProperty('originSessionId')
    expect(gateway.seen[0]!.params).not.toHaveProperty('deliveryMode')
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
    for (const name of ['read', 'grep', 'glob', 'bash', 'write', 'edit', 'web_search', 'web_fetch']) {
      expect(superagentToolGuard({ member, tool: name, working, openDelegated: true }), name).toMatch(/superagent_delegate/)
    }
    expect(superagentToolGuard({ member, tool: 'bash', working: true, openDelegated: true })).toMatch(/superagent_delegate/)
    for (const name of ['superagent_delegate', 'superagent_team_message', 'superagent_team_report', 'superagent_team_propose', 'superagent_team_dispatch', ...COACH_TOOL_NAMES, COMPANION_NOTE_TOOL, TARGETS_TOOL, EXEMPLAR_CAPTURE_TOOL, EXEMPLARS_TOOL]) {
      expect(superagentToolGuard({ member, tool: name, working: false, openDelegated: false }), name).toBeUndefined()
    }
    expect(superagentToolGuard({ member: { disabled: { at: '', by: 'panel' } }, tool: 'superagent_ticket_inspect', working: false, openDelegated: true })).toMatch(/disabled/)
    expect(superagentToolGuard({ member: { disabled: { at: '', by: 'panel' } }, tool: TARGETS_TOOL, working: false, openDelegated: false })).toMatch(/disabled/)
    expect(superagentToolGuard({ member: { disabled: { at: '', by: 'panel' } }, tool: EXEMPLAR_CAPTURE_TOOL, working: false, openDelegated: false })).toMatch(/disabled/)
    expect(superagentToolGuard({ member: { disabled: { at: '', by: 'panel' } }, tool: EXEMPLARS_TOOL, working: false, openDelegated: false })).toMatch(/disabled/)
  })
})

describe('superagent_targets tool', () => {
  const sampleTargets = [
    {
      targetId: 'resident:ppt-maker',
      kind: 'resident_agent',
      name: 'PPT Maker',
      description: 'Builds slide decks',
      enabled: true,
      lifecycle: 'formal',
      domain: 'presentation',
      tags: ['ppt', 'slides'],
      binding: { roleId: 'ppt-author', agentFile: '/agents/ppt.md' },
      targetStatus: 'ready',
      connectionStatus: 'connected',
      hugeRawPayload: 'x'.repeat(10_000),
    },
    {
      targetId: 'host:dev-box',
      kind: 'host',
      name: 'Dev Box',
      description: 'General coding host',
      enabled: true,
      development: { channel: 'trial' },
      domain: 'engineering',
      tags: ['code', 'ts'],
      roleId: 'coder',
      status: { targetStatus: 'online', connectionStatus: 'healthy' },
    },
    {
      targetId: 'legacy:old-worker',
      kind: 'legacy',
      name: 'Old Worker',
      enabled: false,
    },
  ]

  it('lists targets with client-side filters, matches development.channel for lifecycle, and returns compact summaries', async () => {
    const world = delegated()
    const gateway = fakeGateway({
      targetList: async () => ({ targets: sampleTargets }),
    })
    const tools = toolsOf(world, gateway.port)

    const all = await run(tools, TARGETS_TOOL, {}) as { total: number; count: number; targets: Record<string, unknown>[] }
    expect(all.total).toBe(3)
    expect(all.count).toBe(3)
    expect(all.targets[0]).toEqual({
      targetId: 'resident:ppt-maker',
      kind: 'resident_agent',
      name: 'PPT Maker',
      description: 'Builds slide decks',
      enabled: true,
      lifecycle: 'formal',
      domain: 'presentation',
      tags: ['ppt', 'slides'],
      roleId: 'ppt-author',
      targetStatus: 'ready',
      connectionStatus: 'connected',
    })
    expect(all.targets[0]).not.toHaveProperty('hugeRawPayload')
    expect(all.targets[1]).toMatchObject({ targetId: 'host:dev-box', lifecycle: 'trial', targetStatus: 'online', connectionStatus: 'healthy' })
    expect(all.targets[2]).toEqual({ targetId: 'legacy:old-worker', kind: 'legacy', name: 'Old Worker', enabled: false })

    const byDomain = await run(tools, TARGETS_TOOL, { domain: 'PRESENTATION' }) as { count: number; targets: { targetId: string }[] }
    expect(byDomain.targets.map(t => t.targetId)).toEqual(['resident:ppt-maker'])

    const byTag = await run(tools, TARGETS_TOOL, { tag: 'TS' }) as { targets: { targetId: string }[] }
    expect(byTag.targets.map(t => t.targetId)).toEqual(['host:dev-box'])

    const byTrial = await run(tools, TARGETS_TOOL, { lifecycle: 'trial' }) as { targets: { targetId: string }[] }
    expect(byTrial.targets.map(t => t.targetId)).toEqual(['host:dev-box'])

    const byFormal = await run(tools, TARGETS_TOOL, { lifecycle: 'formal' }) as { targets: { targetId: string }[] }
    expect(byFormal.targets.map(t => t.targetId)).toEqual(['resident:ppt-maker'])

    const byKind = await run(tools, TARGETS_TOOL, { kind: 'legacy' }) as { targets: { targetId: string }[] }
    expect(byKind.targets.map(t => t.targetId)).toEqual(['legacy:old-worker'])

    const enabledOnly = await run(tools, TARGETS_TOOL, { enabled_only: true }) as { targets: { targetId: string }[] }
    expect(enabledOnly.targets.map(t => t.targetId)).toEqual(['resident:ppt-maker', 'host:dev-box'])
  })

  it('inspects one target by target_id, optionally probes live health, and rejects probe without target_id', async () => {
    const world = delegated()
    const targetGet = vi.fn(async (targetId: string) => ({ target: sampleTargets.find(t => t.targetId === targetId) }))
    const targetProbe = vi.fn(async (targetId: string) => ({
      targetId,
      ok: true,
      reachable: true,
      health: 'healthy',
      targetStatus: 'ready',
      connectionStatus: 'connected',
      latencyMs: 18,
      checkedAt: '2026-11-30T00:00:00Z',
      rawStdout: 'y'.repeat(10_000),
    }))
    const gateway = fakeGateway({ targetGet, targetProbe })
    const tools = toolsOf(world, gateway.port)
    const targetsTool = tools.find(tool => tool.name === TARGETS_TOOL)!

    const inspected = await run(tools, TARGETS_TOOL, { target_id: 'resident:ppt-maker' }) as { target: Record<string, unknown>; probe?: unknown }
    expect(targetGet).toHaveBeenCalledWith('resident:ppt-maker')
    expect(targetProbe).not.toHaveBeenCalled()
    expect(inspected.target).toMatchObject({ targetId: 'resident:ppt-maker', kind: 'resident_agent', roleId: 'ppt-author' })
    expect(inspected.probe).toBeUndefined()

    const probed = await run(tools, TARGETS_TOOL, { target_id: 'resident:ppt-maker', probe: true }) as { target: Record<string, unknown>; probe: Record<string, unknown> }
    expect(targetProbe).toHaveBeenCalledWith('resident:ppt-maker')
    expect(probed.probe).toEqual({
      ok: true,
      reachable: true,
      health: 'healthy',
      targetStatus: 'ready',
      connectionStatus: 'connected',
      latencyMs: 18,
      checkedAt: '2026-11-30T00:00:00Z',
    })
    expect(probed.probe).not.toHaveProperty('rawStdout')

    expect(targetsTool.schema.safeParse({ probe: true }).success).toBe(false)
    await expect(run(tools, TARGETS_TOOL, { probe: true })).rejects.toThrow(/probe requires target_id/)
  })

  it('keeps target domain bodies intact without unwrapping result fields on HttpCoachGateway', async () => {
    const responses: Record<string, unknown> = {
      execution_target_list: { targets: [{ targetId: 't1' }], result: { shouldNotUnwrap: true } },
      execution_target_get: { targetId: 't1', targetStatus: 'ready', connectionStatus: 'connected', result: { shouldNotUnwrap: true } },
      execution_target_probe: { targetId: 't1', health: 'ok', connectionStatus: 'connected', result: { shouldNotUnwrap: true } },
    }
    const seen: { method: string; params: Record<string, unknown> }[] = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> }
      seen.push(sent)
      return new Response(JSON.stringify(responses[sent.method]), { status: 200 })
    })
    const client = new HttpCoachGateway(COACH_GATEWAY_ORIGIN, fetchImpl as unknown as typeof fetch)
    await expect(client.targetList()).resolves.toEqual(responses.execution_target_list)
    await expect(client.targetGet('t1')).resolves.toEqual(responses.execution_target_get)
    await expect(client.targetProbe('t1')).resolves.toEqual(responses.execution_target_probe)
    expect(seen).toEqual([
      { method: 'execution_target_list', params: {} },
      { method: 'execution_target_get', params: { targetId: 't1' } },
      { method: 'execution_target_probe', params: { targetId: 't1' } },
    ])
  })
})

describe('superagent_exemplar_capture and superagent_exemplars tools', () => {
  const sampleRecord = {
    schemaVersion: 1,
    exemplarId: 'ex-1',
    capturedAt: '2026-11-30T10:00:00Z',
    lifecycle: 'frozen_readonly',
    businessLine: 'pm',
    targetRoleId: 'ppt-author',
    source: {
      kind: 'job',
      jobId: 'job-1',
      originSessionId: 'superagent-pm',
      targetId: 'legacy:dsh-host',
      resultRevision: 'rev-1',
      resultDigest: 'dig-1',
    },
    observedCost: {
      turns: 4,
      steps: 12,
      attempts: 1,
      totalTokens: 24_000,
      outputTokens: 3_200,
      durationMs: 42_000,
      bogusField: 'ignored',
    },
    annotation: {
      whyWorthDistilling: 'Clean repeatable slide pipeline with deterministic layout checks.',
      humanRedlines: ['Never edit brand palette tokens', 'Always verify PNG exports'],
    },
    signalArtifactCount: 2,
    discardedNoiseCount: 5,
    signalArtifacts: [
      { name: 'deck.pptx', path: '/exemplars/ex-1/deck.pptx', kind: 'deliverable', bytes: 120_400, sha256: 'abc123', rawBlob: 'z'.repeat(20_000) },
      { name: 'checks.json', path: '/exemplars/ex-1/checks.json', kind: 'report', bytes: 840 },
    ],
    discardedNoise: Array.from({ length: 50 }, (_, index) => ({ path: `/tmp/noise-${index}.log`, content: 'n'.repeat(5_000) })),
    exemplarDir: '/var/1acp/exemplars/ex-1',
    manifestPath: '/var/1acp/exemplars/ex-1/manifest.json',
    digest: 'sha256:deadbeef',
    idempotentReplay: false,
  }

  it('captures via ticket_id (enforcing ownership and job_id), via job_id, and via session_id with compact bounded output', async () => {
    const world = delegated()
    const exemplarCapture = vi.fn(async (input: unknown) => ({
      ...sampleRecord,
      idempotentReplay: (input as { exemplarId?: string }).exemplarId === 'ex-replay',
      source: (input as { source: Record<string, unknown> }).source,
      businessLine: (input as { businessLine?: string }).businessLine,
    }))
    const gateway = fakeGateway({ exemplarCapture })
    const tools = toolsOf(world, gateway.port)
    const captureTool = tools.find(tool => tool.name === EXEMPLAR_CAPTURE_TOOL)!
    expect(z.toJSONSchema(captureTool.schema)).toMatchObject({ type: 'object' })

    const fromTicket = await run(tools, EXEMPLAR_CAPTURE_TOOL, {
      ticket_id: world.ticketId,
      why_worth_distilling: 'Strong end-to-end delivery',
      human_redlines: ['Keep strict types'],
      artifact_paths: ['/srv/out/report.md'],
      target_role_id: 'ppt-author',
    }) as Record<string, unknown>
    expect(exemplarCapture).toHaveBeenLastCalledWith({
      originSessionId: 'superagent-pm',
      source: { kind: 'job', jobId: 'job-1' },
      artifactPaths: ['/srv/out/report.md'],
      annotation: { whyWorthDistilling: 'Strong end-to-end delivery', humanRedlines: ['Keep strict types'] },
      businessLine: 'pm',
      targetRoleId: 'ppt-author',
    })
    expect(fromTicket).toEqual({
      exemplarId: 'ex-1',
      lifecycle: 'frozen_readonly',
      businessLine: 'pm',
      targetRoleId: 'ppt-author',
      sourceKind: 'job',
      sourceId: 'job-1',
      observedCost: { turns: 4, steps: 12, attempts: 1, totalTokens: 24_000, outputTokens: 3_200, durationMs: 42_000 },
      signalArtifactCount: 2,
      discardedNoiseCount: 5,
      exemplarDir: '/var/1acp/exemplars/ex-1',
      manifestPath: '/var/1acp/exemplars/ex-1/manifest.json',
      digest: 'sha256:deadbeef',
      idempotentReplay: false,
    })
    expect(fromTicket).not.toHaveProperty('signalArtifacts')
    expect(fromTicket).not.toHaveProperty('discardedNoise')

    // Open-group lead may also capture a ticket in the group; outsider and unknown ticket are refused.
    await expect(run(toolsOf(world, gateway.port, undefined, 'lead'), EXEMPLAR_CAPTURE_TOOL, {
      ticket_id: world.ticketId,
      why_worth_distilling: 'Lead capture',
    })).resolves.toMatchObject({ exemplarId: 'ex-1', businessLine: 'lead' })
    await expect(run(toolsOf(world, gateway.port, undefined, 'outsider'), EXEMPLAR_CAPTURE_TOOL, {
      ticket_id: world.ticketId,
      why_worth_distilling: 'Nope',
    })).rejects.toMatchObject({ code: 'ticketNotYours' })
    await expect(run(tools, EXEMPLAR_CAPTURE_TOOL, {
      ticket_id: 'nonexistent-ticket',
      why_worth_distilling: 'Nope',
    })).rejects.toMatchObject({ code: 'unknownTicket' })

    // Ticket without A2A delegation job_id fails with delegationMissing.
    const noJob = delegated()
    const rawTicket = noJob.repo.tickets.get(noJob.ticketId)!
    delete rawTicket.assignments[0]!.delegation
    noJob.repo.tickets.save(rawTicket)
    await expect(run(toolsOf(noJob, gateway.port), EXEMPLAR_CAPTURE_TOOL, {
      ticket_id: noJob.ticketId,
      why_worth_distilling: 'Local DSH ticket',
    })).rejects.toMatchObject({ code: 'delegationMissing' })

    // Direct job_id passes originSessionId and preserves explicit business_line & exemplar_id (replay).
    const fromJob = await run(tools, EXEMPLAR_CAPTURE_TOOL, {
      job_id: 'job-direct-9',
      why_worth_distilling: 'Direct job capture',
      business_line: 'growth',
      exemplar_id: 'ex-replay',
    }) as Record<string, unknown>
    expect(exemplarCapture).toHaveBeenLastCalledWith({
      originSessionId: 'superagent-pm',
      source: { kind: 'job', jobId: 'job-direct-9' },
      annotation: { whyWorthDistilling: 'Direct job capture' },
      businessLine: 'growth',
      exemplarId: 'ex-replay',
    })
    expect(fromJob).toMatchObject({ sourceKind: 'job', sourceId: 'job-direct-9', businessLine: 'growth', idempotentReplay: true })

    // Native dsh_session omits originSessionId and forwards host/cwd.
    const fromSession = await run(tools, EXEMPLAR_CAPTURE_TOOL, {
      session_id: 'dsh-sess-7',
      host: 'mac-studio',
      cwd: '/Users/scott/work',
      why_worth_distilling: 'Great interactive exploration',
    }) as Record<string, unknown>
    const lastSessionCall = exemplarCapture.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(lastSessionCall).toEqual({
      source: { kind: 'dsh_session', sessionId: 'dsh-sess-7', host: 'mac-studio', cwd: '/Users/scott/work' },
      annotation: { whyWorthDistilling: 'Great interactive exploration' },
      businessLine: 'pm',
    })
    expect(lastSessionCall).not.toHaveProperty('originSessionId')
    expect(fromSession).toMatchObject({ sourceKind: 'dsh_session', sourceId: 'dsh-sess-7' })
  })

  it('enforces source exclusivity, host/cwd restrictions, absolute paths, and missing gateway support on superagent_exemplar_capture', async () => {
    const world = delegated()
    const tools = toolsOf(world, fakeGateway().port)
    const captureTool = tools.find(tool => tool.name === EXEMPLAR_CAPTURE_TOOL)!

    const invalidCases: [Record<string, unknown>, RegExp][] = [
      [{ why_worth_distilling: 'No source' }, /exactly one source/i],
      [{ ticket_id: world.ticketId, job_id: 'job-1', why_worth_distilling: 'Two sources' }, /exactly one source/i],
      [{ job_id: 'job-1', session_id: 'sess-1', why_worth_distilling: 'Two sources' }, /exactly one source/i],
      [{ ticket_id: world.ticketId, session_id: 'sess-1', why_worth_distilling: 'Two sources' }, /exactly one source/i],
      [{ job_id: 'job-1', host: 'mac', why_worth_distilling: 'Host with job' }, /only valid with session_id/i],
      [{ ticket_id: world.ticketId, cwd: '/srv/app', why_worth_distilling: 'Cwd with ticket' }, /only valid with session_id/i],
      [{ session_id: 'sess-1', cwd: 'relative/path', why_worth_distilling: 'Relative cwd' }, /absolute path/i],
      [{ job_id: 'job-1', artifact_paths: ['relative/file.md'], why_worth_distilling: 'Relative artifact' }, /absolute path/i],
    ]
    for (const [args, pattern] of invalidCases) {
      expect(captureTool.schema.safeParse(args).success, JSON.stringify(args)).toBe(false)
      await expect(run(tools, EXEMPLAR_CAPTURE_TOOL, args), JSON.stringify(args)).rejects.toThrow(pattern)
    }

    // Missing gateway method fails clearly.
    await expect(run(tools, EXEMPLAR_CAPTURE_TOOL, {
      job_id: 'job-1',
      why_worth_distilling: 'No gateway support',
    })).rejects.toThrow(/exemplar_capture/)
  })

  it('lists and inspects exemplars via superagent_exemplars with business_line scoping, filters, bounded artifacts, and guardrails', async () => {
    const world = delegated()
    const manyArtifacts = Array.from({ length: 25 }, (_, i) => ({
      name: `artifact-${i}.txt`,
      path: `/exemplars/ex-1/artifact-${i}.txt`,
      kind: 'file',
      bytes: 100 + i,
      rawContent: 'x'.repeat(10_000),
    }))
    const exemplarList = vi.fn(async () => ({
      exemplars: [{
        exemplarId: 'ex-1',
        capturedAt: '2026-11-30T10:00:00Z',
        lifecycle: 'frozen_readonly',
        businessLine: 'pm',
        targetRoleId: 'ppt-author',
        source: { kind: 'job', jobId: 'job-1' },
        annotation: { whyWorthDistilling: 'Repeatable pipeline' },
        observedCost: { turns: 4, totalTokens: 24_000 },
        signalArtifactCount: 2,
        discardedNoiseCount: 5,
        digest: 'sha256:deadbeef',
        hugeListPayload: 'y'.repeat(10_000),
      }],
      total: 1,
    }))
    const exemplarGet = vi.fn(async () => ({
      ...sampleRecord,
      signalArtifactCount: 25,
      signalArtifacts: manyArtifacts,
    }))
    const gateway = fakeGateway({ exemplarList, exemplarGet })
    const tools = toolsOf(world, gateway.port)
    const listTool = tools.find(tool => tool.name === EXEMPLARS_TOOL)!
    expect(z.toJSONSchema(listTool.schema)).toMatchObject({ type: 'object' })

    // Default scopes to superagent.id and defaults limit to 20.
    const defaultList = await run(tools, EXEMPLARS_TOOL, {}) as { total: number; exemplars: Record<string, unknown>[] }
    expect(exemplarList).toHaveBeenLastCalledWith({ businessLine: 'pm', limit: 20 })
    expect(defaultList.total).toBe(1)
    expect(defaultList.exemplars[0]).toEqual({
      exemplarId: 'ex-1',
      capturedAt: '2026-11-30T10:00:00Z',
      lifecycle: 'frozen_readonly',
      businessLine: 'pm',
      targetRoleId: 'ppt-author',
      sourceKind: 'job',
      sourceId: 'job-1',
      whyWorthDistilling: 'Repeatable pipeline',
      observedCost: { turns: 4, totalTokens: 24_000 },
      signalArtifactCount: 2,
      discardedNoiseCount: 5,
      digest: 'sha256:deadbeef',
    })
    expect(defaultList.exemplars[0]).not.toHaveProperty('hugeListPayload')

    // all_business_lines omits businessLine while still sending default limit 20.
    await run(tools, EXEMPLARS_TOOL, { all_business_lines: true })
    expect(exemplarList).toHaveBeenLastCalledWith({ limit: 20 })

    // Explicit filters forward cleanly.
    await run(tools, EXEMPLARS_TOOL, { business_line: 'growth', target_role_id: 'analyst', source_kind: 'dsh_session', limit: 10 })
    expect(exemplarList).toHaveBeenLastCalledWith({
      businessLine: 'growth',
      targetRoleId: 'analyst',
      sourceKind: 'dsh_session',
      limit: 10,
    })

    // Get by exemplar_id returns compact bounded record without raw content or discardedNoise.
    const detail = await run(tools, EXEMPLARS_TOOL, { exemplar_id: 'ex-1' }) as { exemplar: Record<string, unknown> }
    expect(exemplarGet).toHaveBeenCalledWith('ex-1')
    expect(detail.exemplar).toMatchObject({
      exemplarId: 'ex-1',
      capturedAt: '2026-11-30T10:00:00Z',
      lifecycle: 'frozen_readonly',
      sourceKind: 'job',
      sourceId: 'job-1',
      signalArtifactCount: 25,
      signalArtifactsTruncated: true,
      annotation: {
        whyWorthDistilling: 'Clean repeatable slide pipeline with deterministic layout checks.',
        humanRedlines: ['Never edit brand palette tokens', 'Always verify PNG exports'],
      },
    })
    const artifacts = detail.exemplar.signalArtifacts as Record<string, unknown>[]
    expect(artifacts).toHaveLength(20)
    expect(artifacts[0]).toEqual({ name: 'artifact-0.txt', path: '/exemplars/ex-1/artifact-0.txt', kind: 'file', bytes: 100 })
    expect(artifacts[0]).not.toHaveProperty('rawContent')
    expect(detail.exemplar).not.toHaveProperty('discardedNoise')

    // Reject list filters combined with exemplar_id, and all_business_lines combined with business_line.
    for (const badArgs of [
      { exemplar_id: 'ex-1', business_line: 'pm' },
      { exemplar_id: 'ex-1', all_business_lines: true },
      { exemplar_id: 'ex-1', target_role_id: 'ppt-author' },
      { exemplar_id: 'ex-1', source_kind: 'job' },
      { exemplar_id: 'ex-1', limit: 5 },
      { all_business_lines: true, business_line: 'pm' },
    ]) {
      expect(listTool.schema.safeParse(badArgs).success, JSON.stringify(badArgs)).toBe(false)
      await expect(run(tools, EXEMPLARS_TOOL, badArgs), JSON.stringify(badArgs)).rejects.toThrow()
    }

    // Missing gateway methods fail clearly.
    const bareTools = toolsOf(world, fakeGateway().port)
    await expect(run(bareTools, EXEMPLARS_TOOL, {})).rejects.toThrow(/exemplar_list/)
    await expect(run(bareTools, EXEMPLARS_TOOL, { exemplar_id: 'ex-1' })).rejects.toThrow(/exemplar_get/)
  })

  it('surfaces schemaVersion across capture, list, and get, and defaults list limit to 20 on the wire', async () => {
    const world = delegated()
    const seen: { method: string; params: Record<string, unknown> }[] = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> }
      seen.push(sent)
      if (sent.method === 'exemplar_capture') {
        return new Response(JSON.stringify({
          ...sampleRecord,
          schemaVersion: '1.0.0',
        }), { status: 200 })
      }
      if (sent.method === 'exemplar_list') {
        return new Response(JSON.stringify({
          exemplars: [
            { exemplarId: 'ex-phase0', schemaVersion: '0.1.0-phase0', capturedAt: '2026-11-29T00:00:00Z', lifecycle: 'frozen_readonly' },
            { exemplarId: 'ex-v1', schemaVersion: '1.0.0', capturedAt: '2026-11-30T00:00:00Z', lifecycle: 'frozen_readonly' },
            { exemplarId: 'ex-blank', schemaVersion: '   ', capturedAt: '2026-11-30T01:00:00Z', lifecycle: 'frozen_readonly' },
          ],
          total: 3,
        }), { status: 200 })
      }
      if (sent.method === 'exemplar_get') {
        return new Response(JSON.stringify({
          ...sampleRecord,
          exemplarId: 'ex-phase0',
          schemaVersion: '0.1.0-phase0',
        }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    })
    const client = new HttpCoachGateway(COACH_GATEWAY_ORIGIN, fetchImpl as unknown as typeof fetch)
    const tools = toolsOf(world, client)

    const captured = await run(tools, EXEMPLAR_CAPTURE_TOOL, {
      job_id: 'job-1',
      why_worth_distilling: 'Keep schemaVersion visible',
    }) as Record<string, unknown>
    expect(captured.schemaVersion).toBe('1.0.0')

    const listed = await run(tools, EXEMPLARS_TOOL, {}) as { total: number; exemplars: Record<string, unknown>[] }
    expect(seen.at(-1)).toEqual({ method: 'exemplar_list', params: { businessLine: 'pm', limit: 20 } })
    expect(listed.exemplars.map(item => [item.exemplarId, item.schemaVersion])).toEqual([
      ['ex-phase0', '0.1.0-phase0'],
      ['ex-v1', '1.0.0'],
      ['ex-blank', undefined],
    ])
    expect(listed.exemplars[2]).not.toHaveProperty('schemaVersion')

    await run(tools, EXEMPLARS_TOOL, { limit: 7 })
    expect(seen.at(-1)).toEqual({ method: 'exemplar_list', params: { businessLine: 'pm', limit: 7 } })

    const inspected = await run(tools, EXEMPLARS_TOOL, { exemplar_id: 'ex-phase0' }) as { exemplar: Record<string, unknown> }
    expect(inspected.exemplar.schemaVersion).toBe('0.1.0-phase0')
  })

  it('keeps exemplar domain bodies intact without unwrapping result fields on HttpCoachGateway', async () => {
    const responses: Record<string, unknown> = {
      exemplar_capture: { exemplarId: 'ex-1', capturedAt: 't', signalArtifactCount: 1, result: { shouldNotUnwrap: true } },
      exemplar_get: { exemplarId: 'ex-1', capturedAt: 't', result: { shouldNotUnwrap: true } },
      exemplar_list: { exemplars: [{ exemplarId: 'ex-1' }], total: 1, result: { shouldNotUnwrap: true } },
    }
    const seen: { method: string; params: Record<string, unknown> }[] = []
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> }
      seen.push(sent)
      return new Response(JSON.stringify(responses[sent.method]), { status: 200 })
    })
    const client = new HttpCoachGateway(COACH_GATEWAY_ORIGIN, fetchImpl as unknown as typeof fetch)
    await expect(client.exemplarCapture({
      originSessionId: 'superagent-pm',
      source: { kind: 'job', jobId: 'job-1' },
      annotation: { whyWorthDistilling: 'Good run' },
      businessLine: 'pm',
    })).resolves.toEqual(responses.exemplar_capture)
    await expect(client.exemplarGet('ex-1')).resolves.toEqual(responses.exemplar_get)
    await expect(client.exemplarList({ businessLine: 'pm', sourceKind: 'job', limit: 10 })).resolves.toEqual(responses.exemplar_list)
    expect(seen).toEqual([
      {
        method: 'exemplar_capture',
        params: {
          originSessionId: 'superagent-pm',
          source: { kind: 'job', jobId: 'job-1' },
          annotation: { whyWorthDistilling: 'Good run' },
          businessLine: 'pm',
        },
      },
      { method: 'exemplar_get', params: { exemplarId: 'ex-1' } },
      { method: 'exemplar_list', params: { businessLine: 'pm', sourceKind: 'job', limit: 10 } },
    ])
  })
})

describe('direct delegation without a task', () => {
  function roster(repo: MemoryRepositories) {
    return superagentList({ tickets: repo.tickets, team: repo.team, get: () => undefined } as unknown as Store)
  }
  it('delegates on the DSH and A2A paths as the specialist, and coach tools and the sidebar keep that owner', async () => {
    const { repo, engine, executor, runner } = harness()
    engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', directory: '/srv/lead', createdAt: '' })
    engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', directory: '/srv/pm', acpRoleId: 'builder', createdAt: '' })
    engine.addSuperagent({ id: 'outsider', name: 'Out', role: 'specialist', createdAt: '' })
    engine.addTeam({ id: 'g', name: 'g', kind: 'group', memberIds: ['lead', 'pm'], leadId: 'lead', createdAt: '' })
    const local = engine.delegateTeamWork('g', undefined, 'Research the sidebar', 'sidebar-research', undefined, undefined, 'pm')
    const localTicket = repo.tickets.get(local.ticketId)!
    expect(localTicket.mandate.basis).toMatchObject({ via: 'team', team: 'g', task: 'direct:pm', direct: true, delegator: 'pm', lead: { source: 'team', id: 'lead' } })
    expect(localTicket.mandate.basis.via === 'team' && localTicket.mandate.basis.a2a).toBeUndefined()
    expect(executor.start).toHaveBeenCalled()
    const remote = engine.delegateTeamWork('g', '', 'Build the sidebar', 'sidebar-build', ['src/client/roster.tsx'],
      { mode: 'formal', targetId: 'legacy:scott-mac-dsh', cwd: '/override' }, 'pm')
    const remoteTicket = repo.tickets.get(remote.ticketId)!
    expect(remoteTicket.mandate.basis).toMatchObject({
      via: 'team', team: 'g', task: 'direct:pm', delegator: 'pm',
      a2a: { mode: 'formal', targetId: 'legacy:scott-mac-dsh', cwd: '/override', outputs: ['src/client/roster.tsx'] },
    })
    expect(local.ticketId).not.toBe(remote.ticketId)
    const workers = roster(repo).superagents.find(item => item.id === 'pm')?.workers?.map(worker => worker.ticketId)
    expect(workers).toEqual(expect.arrayContaining([local.ticketId, remote.ticketId]))
    expect(roster(repo).superagents.find(item => item.id === 'lead')?.workers?.map(worker => worker.ticketId) ?? []).not.toEqual(expect.arrayContaining([local.ticketId]))
    const gateway = fakeGateway()
    const tools = coachTools({ superagent: engine.superagent('pm')!, store: repo, engine, gateway: gateway.port })
    const inspected = await run(tools, 'superagent_ticket_inspect', { ticket_id: remote.ticketId }) as { mandate: { basis: { delegator?: string } } }
    expect(inspected.mandate.basis.delegator).toBe('pm')
    await expect(run(coachTools({ superagent: engine.superagent('outsider')!, store: repo, engine, gateway: gateway.port }), 'superagent_ticket_inspect', { ticket_id: remote.ticketId })).rejects.toMatchObject({ code: 'ticketNotYours' })
    engine.report(remote.ticketId, { state: 'ready', summary: 'Sidebar built' })
    expect(runner.wake).toHaveBeenCalledWith('pm')
    const delegate = superagentTools({ engine, store: repo, superagent: engine.superagent('pm')! }).find(tool => tool.name === 'superagent_delegate')!
    expect(delegate.schema.safeParse({ team_id: 'g', text: 'Look up the route', name: 'route-research' }).success).toBe(true)
    expect(delegate.schema.safeParse({ team_id: 'g', text: 'Look up the route', name: 'route-research', cwd: 'relative' }).success).toBe(false)
    expect(delegate.schema.safeParse({ team_id: 'g', text: 'Look up the route', name: 'route-research', cwd: '/srv/pm' }).success).toBe(true)
    const fromTool = await delegate.execute({ team_id: 'g', text: 'Look up the route', name: 'route-research', cwd: '/srv/pm' }, new AbortController().signal) as { ticket_id: string; a2a: { cwd: string; mode?: string } }
    expect(repo.tickets.get(fromTool.ticket_id)!.mandate.basis).toMatchObject({ task: 'direct:pm', delegator: 'pm', a2a: { cwd: '/srv/pm' } })
    expect(fromTool.a2a.cwd).toBe('/srv/pm')
    expect(fromTool.a2a.mode).toBeUndefined()
    const fromBasis = repo.tickets.get(fromTool.ticket_id)!.mandate.basis
    expect(fromBasis.via === 'team' ? fromBasis.a2a?.mode : 'routed').toBeUndefined()
    engine.addSuperagent({ id: 'plain', name: 'Plain', role: 'specialist', createdAt: '' })
    engine.addTeamMember('g', 'lead', 'plain')
    const plain = superagentTools({ engine, store: repo, superagent: engine.superagent('plain')! }).find(tool => tool.name === 'superagent_delegate')!
    const cwdOnly = await plain.execute({ team_id: 'g', text: 'Stay local', name: 'stay-local', cwd: '/srv/plain' }, new AbortController().signal) as { ticket_id: string }
    const cwdBasis = repo.tickets.get(cwdOnly.ticket_id)!.mandate.basis
    expect(cwdBasis.via === 'team' ? cwdBasis.a2a : 'routed').toBeUndefined()
    const routed = await plain.execute({ team_id: 'g', text: 'Try it', name: 'try-it', role_id: 'architect', cwd: '/srv/plain' }, new AbortController().signal) as { ticket_id: string }
    const routedBasis = repo.tickets.get(routed.ticket_id)!.mandate.basis
    expect(routedBasis).toMatchObject({ a2a: { roleId: 'architect', cwd: '/srv/plain' } })
    expect(routedBasis.via === 'team' ? routedBasis.a2a?.mode : 'routed').toBeUndefined()
    expect(plain.schema.safeParse({ team_id: 'g', text: 'Try it', name: 'try-it', mode: 'formal' }).success).toBe(false)
    expect(plain.schema.safeParse({ team_id: 'g', text: 'Try it', name: 'try-it', mode: 'trial' }).success).toBe(false)
    expect(plain.schema.safeParse({ team_id: 'g', text: 'Try it', name: 'try-it', target_id: 'legacy:scott-mac-dsh' }).success).toBe(true)
    const implicit = await plain.execute({ team_id: 'g', text: 'Ship the sidebar lookup', name: 'sidebar-target', target_id: 'legacy:scott-mac-dsh' }, new AbortController().signal) as { ticket_id: string; a2a?: { mode?: string; targetId?: string } }
    const implicitTicket = repo.tickets.get(implicit.ticket_id)!
    const implicitBasis = implicitTicket.mandate.basis
    expect(implicit.a2a).toEqual({ targetId: 'legacy:scott-mac-dsh' })
    expect(implicitBasis.via === 'team' ? implicitBasis.a2a : undefined).toEqual({ targetId: 'legacy:scott-mac-dsh' })
    expect(implicitBasis.via === 'team' ? implicitBasis.a2a?.mode : 'routed').toBeUndefined()
    const implicitInput = implicitTicket.inputs[0]
    expect(implicitInput?.kind === 'text' ? implicitInput.text : '').not.toContain('A2A mode')
    engine.report(implicit.ticket_id, { state: 'blocked', summary: 'Need a store', question: 'Which store?' })
    expect(engine.messages('g').at(-1)!.text.startsWith(`[A2A ${implicit.ticket_id}]`)).toBe(true)
    engine.updateSuperagent('pm', { disabled: { at: '2026-09-23T00:00:00.000Z', by: 'panel' } })
    expect(() => engine.delegateTeamWork('g', undefined, 'again', 'again', undefined, undefined, 'pm')).toThrow(UserError)
    expect(() => engine.delegateTeamWork('g', undefined, 'again', 'again')).toThrow(UserError)
  })
})

describe('superagent_delegate ACP target routing', () => {
  function world(acpRoleId?: string) {
    const { repo, engine } = harness()
    engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '', ...acpRoleId ? { acpRoleId } : {} })
    engine.addTeam({ id: 'g', name: 'g', kind: 'group', memberIds: ['pm'], leadId: 'pm', createdAt: '' })
    const tool = superagentTools({ engine, store: repo, superagent: engine.superagent('pm')! })
      .find(item => item.name === 'superagent_delegate')!
    return { repo, tool }
  }
  const delegate = async (tool: ReturnType<typeof world>['tool'], args: Record<string, unknown> = {}) =>
    await tool.execute({ team_id: 'g', text: 'Build it', name: 'build-it', ...args }, new AbortController().signal) as {
      ticket_id: string; a2a: Record<string, unknown>
    }

  it('defaults a prefixed acpRoleId to targetId in the tool output and the saved mandate', async () => {
    const { repo, tool } = world(' role:mac-storage-slim ')
    const result = await delegate(tool)
    expect(result.a2a).toEqual({ targetId: 'role:mac-storage-slim' })
    const basis = repo.tickets.get(result.ticket_id)!.mandate.basis
    expect(basis.via === 'team' ? basis.a2a : undefined).toEqual({ targetId: 'role:mac-storage-slim' })
  })

  it('lets an explicit target or role win without leaking a prefixed acpRoleId into roleId', async () => {
    const { repo, tool } = world('legacy:scott-mac-dsh')
    const explicit = await delegate(tool, { target_id: 'bound:file' })
    expect(explicit.a2a).toEqual({ targetId: 'bound:file' })
    const explicitTicket = repo.tickets.get(explicit.ticket_id)!.mandate.basis
    expect(explicitTicket.via === 'team' ? explicitTicket.a2a : undefined).toEqual({ targetId: 'bound:file' })
    const role = await delegate(tool, { role_id: 'architect' })
    expect(role.a2a).toEqual({ targetId: 'legacy:scott-mac-dsh', roleId: 'architect' })
  })

  it('keeps a plain acpRoleId out of the tool output and in the executor default', async () => {
    const { tool } = world('builder')
    expect((await delegate(tool, { cwd: '/srv/pm' })).a2a).toEqual({ cwd: '/srv/pm' })
  })
})
