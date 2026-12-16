/**
 * Phase 2 verification: `ResidentTriggerDispatcher` event normalization (Workbench SSE + Engine domain events),
 * `parent` / `workspace` / `all` scope matching, `(targetSessionId, ruleId, eventKey)` idempotency,
 * `(targetSessionId, ruleId)` cooldown throttling, strictly `'queue'` delivery (never `'steer'`), manual triggers
 * (`POST sessions/:sessionId/trigger`), bounded trigger logs, and SSE stream lifecycle.
 */
import { describe, expect, it, vi } from 'vitest'
import { COMPANION_DEFAULT_TRIGGERS } from '../src/app/companion.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import {
  DEFAULT_TRIGGER_COOLDOWN_MS,
  MAX_TRIGGER_LOGS,
  ResidentTriggerDispatcher,
  normalizeDomainEvent,
  normalizeWorkbenchEvent,
} from '../src/app/resident-triggers.ts'
import { UserError, type DomainEvent, type Superagent, type Ticket } from '../src/core/index.ts'

interface QueuedDelivery {
  sessionId: string
  requestId: string
  text: string
  mode: string
}

function makeHarness(roster: Superagent[], options: {
  tickets?: Map<string, Ticket>
  nowMs?: () => number
  openEventStream?: (params: unknown, opts?: { signal?: AbortSignal }) => Promise<Response>
} = {}) {
  const deliveries: QueuedDelivery[] = []
  const prompt = vi.fn(async (sessionId: string, requestId: string, text: string, mode: 'queue') => {
    deliveries.push({ sessionId, requestId, text, mode })
  })
  const dispatcher = new ResidentTriggerDispatcher({
    superagents: () => roster,
    tickets: options.tickets ? { get: id => options.tickets!.get(id) } : undefined,
    sessions: { prompt },
    rootHome: '/state',
    nowMs: options.nowMs,
    ...options.openEventStream ? { workbench: { openEventStream: options.openEventStream as never } } : {},
  })
  return { dispatcher, deliveries, prompt }
}

describe('event normalization', () => {
  it('normalizes Workbench SSE task_updated, approval_*, workspace_decision, and review_completed events', () => {
    expect(normalizeWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-1', originSessionId: 'session-pm-a', executionStatus: 'submitted', cwd: '/srv/alpha', title: 'Build API',
    }))).toEqual([
      expect.objectContaining({
        event: 'task.dispatch_requested',
        jobId: 'job-1',
        originSessionId: 'session-pm-a',
        cwd: '/srv/alpha',
      }),
    ])

    expect(normalizeWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-2', originSessionId: 'session-pm-a', executionStatus: 'completed', reviewStatus: 'accepted', resultRevision: 'r1',
    }))).toEqual([
      expect.objectContaining({ event: 'review.completed', verdict: 'accepted', jobId: 'job-2' }),
      expect.objectContaining({ event: 'task.completed', status: 'completed', jobId: 'job-2' }),
    ])

    expect(normalizeWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-3', originSessionId: 'session-pm-a', executionStatus: 'failed',
    }))).toEqual([
      expect.objectContaining({ event: 'task.failed', jobId: 'job-3' }),
    ])

    expect(normalizeWorkbenchEvent('approval_decided', JSON.stringify({
      requestId: 'req-1', sourceJobId: 'job-4', originSessionId: 'session-pm-a', outcome: 'approved',
    }))).toEqual([
      expect.objectContaining({ event: 'approval.decided', requestId: 'req-1', outcome: 'approved' }),
    ])

    expect(normalizeWorkbenchEvent('process_request_resolved', JSON.stringify({
      requestId: 'req-2', sourceJobId: 'job-4', originSessionId: 'session-pm-a', outcome: 'rejected',
    }))).toEqual([
      expect.objectContaining({ event: 'approval.decided', requestId: 'req-2', outcome: 'rejected' }),
    ])

    expect(normalizeWorkbenchEvent('workspace_decision', JSON.stringify({
      decisionId: 'wsd-1', cwd: '/srv/alpha', status: 'decided', choice: 'promote',
    }))).toEqual([
      expect.objectContaining({ event: 'approval.decided', cwd: '/srv/alpha', outcome: 'promote' }),
    ])

    expect(normalizeWorkbenchEvent('review_completed', JSON.stringify({
      jobId: 'job-5', originSessionId: 'session-pm-a', verdict: 'changes_requested',
    }))).toEqual([
      expect.objectContaining({ event: 'review.completed', jobId: 'job-5', verdict: 'changes_requested' }),
    ])
  })

  it('normalizes Engine domain events (ticket.created, ticket.ended, assignment.ended)', () => {
    const pm: Superagent = { id: 'session-pm-a', sessionId: 'session-pm-a', name: 'PM A', role: 'specialist', layer: 'pm', createdAt: '' }
    const ticket: Ticket = {
      id: 't-1', title: 'Fix login', decisionId: 'd-1', channels: [], undelivered: [],
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      mandate: {
        strength: 'explicit', policyVersion: 'v1', actor: { source: 'team', id: 'pm' }, scope: 'Fix login',
        basis: { via: 'team', team: 'g1', task: 'direct:session-pm-a', lead: { source: 'team', id: 'pm' }, delegator: 'session-pm-a', a2a: { cwd: '/srv/alpha' } },
      },
      origin: { triggerId: 'tr-1', triggerIds: ['tr-1'] },
      inputs: [],
      assignments: [{ id: 'a-1', state: 'ended', createdAt: '', report: { state: 'failed', summary: 'tests broke', at: '' } }],
    }
    const ctx = { tickets: { get: (id: string) => id === 't-1' ? ticket : undefined }, superagents: () => [pm] }

    const created: DomainEvent = { type: 'ticket.created', at: '', data: { ticketId: 't-1', decisionId: 'd-1', strength: 'explicit' } }
    expect(normalizeDomainEvent(created, ctx)).toEqual([
      expect.objectContaining({ event: 'task.dispatch_requested', ticketId: 't-1', originSessionId: 'session-pm-a', cwd: '/srv/alpha' }),
    ])

    const ended: DomainEvent = { type: 'ticket.ended', at: '', data: { ticketId: 't-1', by: 'executor', outcome: 'completed' } }
    expect(normalizeDomainEvent(ended, ctx)).toEqual([
      expect.objectContaining({ event: 'task.completed', ticketId: 't-1', originSessionId: 'session-pm-a' }),
    ])

    const failedAssignment: DomainEvent = { type: 'assignment.ended', at: '', data: { ticketId: 't-1', assignmentId: 'a-1', reason: 'failed' } }
    expect(normalizeDomainEvent(failedAssignment, ctx)).toEqual([
      expect.objectContaining({ event: 'task.failed', ticketId: 't-1', originSessionId: 'session-pm-a', summary: 'tests broke' }),
    ])
  })
})

describe('ResidentTriggerDispatcher routing, scopes, idempotency, cooldown, and queue-only delivery', () => {
  const alice: Superagent = {
    id: 'session-alice', sessionId: 'session-alice', name: 'Alice', role: 'specialist', isRoot: true, level: 0, layer: 'pm', createdAt: '',
  }
  const pmAlpha: Superagent = {
    id: 'session-pm-alpha', sessionId: 'session-pm-alpha', name: 'Alpha PM', role: 'specialist',
    layer: 'pm', directory: '/srv/alpha', createdAt: '',
  }
  const pmBeta: Superagent = {
    id: 'session-pm-beta', sessionId: 'session-pm-beta', name: 'Beta PM', role: 'specialist',
    layer: 'pm', directory: '/srv/beta', createdAt: '',
  }

  it('routes parent-scoped triggers to explicit parentSessionId or same-cwd PM, ignoring other PMs, always via queue', async () => {
    const compExplicit: Superagent = {
      id: 'session-comp-alpha', sessionId: 'session-comp-alpha', name: 'Alpha Companion', role: 'specialist',
      layer: 'specialist', roleKind: 'companion', parentSessionId: 'session-pm-alpha',
      triggers: [...COMPANION_DEFAULT_TRIGGERS], createdAt: '',
    }
    const compSameCwd: Superagent = {
      id: 'session-comp-beta', sessionId: 'session-comp-beta', name: 'Beta Companion', role: 'specialist',
      layer: 'specialist', roleKind: 'companion', directory: '/srv/beta',
      triggers: [...COMPANION_DEFAULT_TRIGGERS], createdAt: '',
    }
    const { dispatcher, deliveries } = makeHarness([alice, pmAlpha, pmBeta, compExplicit, compSameCwd])

    // Event from Alpha PM wakes ONLY Alpha Companion (explicit parent).
    await dispatcher.handleWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-a1', originSessionId: 'session-pm-alpha', executionStatus: 'submitted', traceId: 'trace-a1', cwd: '/srv/alpha',
    }))
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]!.sessionId).toBe('session-comp-alpha')
    expect(deliveries[0]!.mode).toBe('queue')
    expect(deliveries[0]!.text).toContain('event=task.dispatch_requested')
    expect(deliveries[0]!.text).toContain('action=assist_dispatch')
    expect(deliveries[0]!.text).toContain('"job_id": "job-a1"')
    expect(deliveries[0]!.text).toContain('"parent_session_id": "session-pm-alpha"')

    // Event from Beta PM (via ancestorOriginSessionIds) wakes ONLY Beta Companion (same-cwd PM parent).
    await dispatcher.handleWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-b1', ancestorOriginSessionIds: ['session-pm-beta'], executionStatus: 'completed', cwd: '/srv/beta',
    }))
    expect(deliveries).toHaveLength(2)
    expect(deliveries[1]!.sessionId).toBe('session-comp-beta')
    expect(deliveries[1]!.mode).toBe('queue')
    expect(deliveries[1]!.text).toContain('action=distill_skill')
  })

  it('matches workspace and all scopes accurately and never self-triggers', async () => {
    const wsSpec: Superagent = {
      id: 'session-ws-spec', sessionId: 'session-ws-spec', name: 'WS Spec', role: 'specialist',
      layer: 'specialist', directory: '/srv/alpha',
      triggers: [{ id: 'ws-fail', enabled: true, event: 'task.failed', action: 'distill_rule', scope: 'workspace', cooldownMs: 0 }],
      createdAt: '',
    }
    const globalGov: Superagent = {
      id: 'session-global-gov', sessionId: 'session-global-gov', name: 'Global Gov', role: 'specialist',
      layer: 'specialist', roleKind: 'companion',
      triggers: [
        { id: 'all-fail', enabled: true, event: 'task.failed', action: 'distill_rule', scope: 'all', cooldownMs: 0 },
        { id: 'all-disabled', enabled: false, event: 'task.failed', action: 'distill_rule', scope: 'all', cooldownMs: 0 },
      ],
      createdAt: '',
    }
    const { dispatcher, deliveries } = makeHarness([alice, pmAlpha, pmBeta, wsSpec, globalGov])

    // Subdirectory inside /srv/alpha matches both workspace and all.
    await dispatcher.handleWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-sub', originSessionId: 'session-pm-alpha', executionStatus: 'failed', cwd: '/srv/alpha/packages/web',
    }))
    expect(deliveries.map(d => d.sessionId)).toEqual(['session-ws-spec', 'session-global-gov'])

    // Event in /srv/beta matches ONLY globalGov, not wsSpec.
    await dispatcher.handleWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-beta', originSessionId: 'session-pm-beta', executionStatus: 'failed', cwd: '/srv/beta',
    }))
    expect(deliveries.map(d => d.sessionId)).toEqual(['session-ws-spec', 'session-global-gov', 'session-global-gov'])

    // Event originated by globalGov itself must NOT self-trigger.
    await dispatcher.handleWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-self', originSessionId: 'session-global-gov', executionStatus: 'failed', cwd: '/srv/other',
    }))
    expect(deliveries).toHaveLength(3)
  })

  it('enforces (targetSessionId, ruleId, eventKey) idempotency and per-rule cooldownMs throttling', async () => {
    let clock = 1_700_000_000_000
    const comp: Superagent = {
      id: 'session-comp', sessionId: 'session-comp', name: 'Comp', role: 'specialist',
      layer: 'specialist', roleKind: 'companion', parentSessionId: 'session-pm-alpha',
      triggers: [
        { id: 'rule-fail', enabled: true, event: 'task.failed', action: 'distill_rule', scope: 'parent' },
        { id: 'rule-review', enabled: true, event: 'review.completed', action: 'distill_rule', scope: 'parent', cooldownMs: 10_000 },
      ],
      createdAt: '',
    }
    const { dispatcher, deliveries } = makeHarness([alice, pmAlpha, comp], { nowMs: () => clock })

    // First failure delivers.
    const r1 = await dispatcher.handleWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-1', originSessionId: 'session-pm-alpha', executionStatus: 'failed', attemptId: 'att-1',
    }))
    expect(r1[0]?.status).toBe('delivered')
    expect(deliveries).toHaveLength(1)

    // Exact replay of same eventKey is deduped even after cooldown elapses.
    clock += DEFAULT_TRIGGER_COOLDOWN_MS + 5_000
    const rDup = await dispatcher.handleWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-1', originSessionId: 'session-pm-alpha', executionStatus: 'failed', attemptId: 'att-1',
    }))
    expect(rDup[0]?.status).toBe('deduped')
    expect(deliveries).toHaveLength(1)

    // New failure after cooldown delivers.
    const r2 = await dispatcher.handleWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-2', originSessionId: 'session-pm-alpha', executionStatus: 'failed', attemptId: 'att-1',
    }))
    expect(r2[0]?.status).toBe('delivered')
    expect(deliveries).toHaveLength(2)

    // Another new failure within default 60_000ms cooldown is throttled.
    clock += 30_000
    const rThrottled = await dispatcher.handleWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-3', originSessionId: 'session-pm-alpha', executionStatus: 'failed', attemptId: 'att-1',
    }))
    expect(rThrottled[0]?.status).toBe('throttled')
    expect(deliveries).toHaveLength(2)

    // Distinct ruleId on the same resident has its own independent cooldown.
    const rOtherRule = await dispatcher.handleWorkbenchEvent('review_completed', JSON.stringify({
      jobId: 'job-3', originSessionId: 'session-pm-alpha', verdict: 'changes_requested',
    }))
    expect(rOtherRule[0]?.status).toBe('delivered')
    expect(deliveries).toHaveLength(3)

    // Once cooldown expires, next failure delivers again.
    clock += 35_000
    const r3 = await dispatcher.handleWorkbenchEvent('task_updated', JSON.stringify({
      jobId: 'job-4', originSessionId: 'session-pm-alpha', executionStatus: 'failed', attemptId: 'att-1',
    }))
    expect(r3[0]?.status).toBe('delivered')
    expect(deliveries).toHaveLength(4)
  })

  it('supports schedule.cron events, triggerManual (queue-only), bounded logs, and POST sessions/:sessionId/trigger HTTP route', async () => {
    const comp: Superagent = {
      id: 'session-comp', sessionId: 'session-comp', name: 'Comp', role: 'specialist',
      layer: 'specialist', roleKind: 'companion', parentSessionId: 'session-pm-alpha', directory: '/srv/alpha',
      triggers: [{ id: 'nightly-cron', enabled: true, event: 'schedule.cron', action: 'distill_skill', cron: '0 2 * * *', cooldownMs: 0 }],
      createdAt: '',
    }
    const disabled: Superagent = {
      id: 'session-off', sessionId: 'session-off', name: 'Off', role: 'specialist',
      layer: 'specialist', disabled: { at: '2026-01-01T00:00:00Z', by: 'panel' }, createdAt: '',
    }
    const { dispatcher, deliveries } = makeHarness([alice, pmAlpha, comp, disabled])

    // Cron dispatch delivers via queue.
    const cronEntries = await dispatcher.dispatch({ event: 'schedule.cron', eventKey: 'cron:2026-12-16' })
    expect(cronEntries).toHaveLength(1)
    expect(cronEntries[0]?.status).toBe('delivered')
    expect(deliveries[0]?.mode).toBe('queue')

    // Manual trigger delivers via queue with custom prompt and context.
    const manual = await dispatcher.triggerManual('session-comp', {
      action: 'distill_rule',
      context: { jobId: 'job-99', reason: 'repeated lint drift' },
      prompt: 'Draft a concise pre-commit rule.',
    })
    expect(manual).toMatchObject({
      ok: true, targetSuperagentId: 'session-comp', targetSessionId: 'session-comp', action: 'distill_rule', mode: 'queue',
    })
    expect(deliveries[1]?.mode).toBe('queue')
    expect(deliveries[1]?.text).toContain('Draft a concise pre-commit rule.')
    expect(deliveries[1]?.text).toContain('"jobId": "job-99"')

    // Unknown and disabled targets are refused.
    await expect(dispatcher.triggerManual('session-missing', { action: 'custom' })).rejects.toThrow(UserError)
    await expect(dispatcher.triggerManual('session-off', { action: 'custom' })).rejects.toThrow(UserError)

    // HTTP POST sessions/:sessionId/trigger wires directly into triggerManual.
    let handler: (req: unknown, res: unknown) => Promise<void> = async () => {}
    const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: typeof handler }) => { handler = route.handler; return () => {} } } }
    registerHttp(ctx as never, { ready: Promise.resolve(), masterId: 'master', residentTriggers: dispatcher } as unknown as HttpHost)
    let status = 0, bodyText = ''
    await handler(
      {
        method: 'POST', url: '/orchestrator/api/sessions/session-comp/trigger',
        headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ action: 'assist_dispatch', prompt: 'Check risks' })) },
      },
      { writeHead: (code: number) => { status = code }, end: (data: string) => { bodyText = data } },
    )
    expect(status).toBe(200)
    expect(JSON.parse(bodyText)).toMatchObject({ ok: true, targetSessionId: 'session-comp', action: 'assist_dispatch', mode: 'queue' })

    // Bounded recent logs never exceed MAX_TRIGGER_LOGS.
    for (let i = 0; i < MAX_TRIGGER_LOGS + 20; i++) {
      await dispatcher.dispatch({ event: 'schedule.cron', eventKey: `cron-bulk:${i}` })
    }
    expect(dispatcher.recentLogs({ limit: 500 })).toHaveLength(MAX_TRIGGER_LOGS)
    expect(deliveries.every(d => d.mode === 'queue')).toBe(true)
  })

  it('watches Workbench SSE when enabled rules exist and aborts cleanly on dispose()', async () => {
    let capturedSignal: AbortSignal | undefined
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          'event: task_updated\n'
          + `data: ${JSON.stringify({ jobId: 'job-sse-1', originSessionId: 'session-pm-alpha', executionStatus: 'completed' })}\n\n`,
        ))
      },
    })
    const openEventStream = vi.fn(async (_params: unknown, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const comp: Superagent = {
      id: 'session-comp-sse', sessionId: 'session-comp-sse', name: 'Comp SSE', role: 'specialist',
      layer: 'specialist', roleKind: 'companion', parentSessionId: 'session-pm-alpha',
      triggers: [{ id: 'sse-done', enabled: true, event: 'task.completed', action: 'distill_skill', scope: 'parent' }],
      createdAt: '',
    }
    const { dispatcher, deliveries } = makeHarness([alice, pmAlpha, comp], { openEventStream })
    dispatcher.start()
    await vi.waitFor(() => expect(deliveries).toHaveLength(1))
    expect(deliveries[0]).toMatchObject({ sessionId: 'session-comp-sse', mode: 'queue' })
    expect(deliveries[0]!.text).toContain('"job_id": "job-sse-1"')
    dispatcher.dispose()
    expect(capturedSignal?.aborted).toBe(true)
  })
})
