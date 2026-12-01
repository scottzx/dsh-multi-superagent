/** Unit + HTTP-integration coverage for the delivery/Coach review projection (`GET reviews`). */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Engine, type Assessor, type Executor, type OutboundMessage, type Policy } from '../src/core/index.ts'
import { coachTools, type CoachGatewayPort } from '../src/app/tools/coach.ts'
import { gatewayRun, mirrorFrom } from '../src/executor/a2a.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { feishuLink } from '../src/sources/feishu-channel.ts'
import { githubLink } from '../src/sources/github-channel.ts'
import { reviewList, type ReviewRow } from '../src/app/views/reviews.ts'
import { a2aWorkbenchLink, ticketBrief, type ViewHost } from '../src/app/views/records.ts'
import type { ChannelRef, DelegationMirror, Mandate, Ticket } from '../src/core/index.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-dual-eval-reviews-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
  store.saveSettings(SettingsSchema.parse({}))
  // A team delegation owned by a registered superagent, so every ticket can supply superagentId/superagentName.
  store.team.superagents.save({ id: 'owner-1', name: 'Owner One', role: 'specialist', createdAt: '' })
  store.team.teams.save({ id: 'dev', name: 'Dev', kind: 'group', memberIds: ['owner-1', 'lead'], leadId: 'lead', createdAt: '' })
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const links = (channel: ChannelRef) => (channel.source === 'feishu' ? feishuLink : githubLink)(channel.address, {})
function host(a2aWorkbenchUrl?: string): ViewHost {
  const sources = new SourceRegistry(() => store.settings())
  sources.register(feishuKind); sources.register(githubKind)
  return { store, sources, links, ...a2aWorkbenchUrl ? { a2aWorkbenchUrl } : {} }
}

const at = '2026-09-23T00:00:00.000Z'
const mandate: Mandate = { strength: 'explicit', policyVersion: 'v',
  basis: { via: 'team', team: 'dev', task: 'task-1', lead: { source: 'team', id: 'lead' }, delegator: 'owner-1' },
  actor: { source: 'team', id: 'owner-1' }, scope: '' }
/** Saves a ticket with team-mandate defaults, exactly as `store.tickets.save` is called in wave2-views.spec.ts. */
function saveTicket(ticket: Partial<Ticket> & Pick<Ticket, 'id'>): Ticket {
  const full: Ticket = { title: ticket.id, decisionId: '', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate, origin: { triggerId: '', triggerIds: [] }, assignments: [], inputs: [], ...ticket }
  store.tickets.save(full)
  return full
}
/** Older gateways wrote extra review fields onto the mirror; the projection reads them at runtime. */
const delegation = (value: Record<string, unknown>) => value as unknown as DelegationMirror

it('projects both nested delegation.review and flat mirror review fields into every ReviewRow field', () => {
  const nestedAt = '2026-11-20T10:00:00.000Z'
  const flatAt = '2026-11-20T09:00:00.000Z'
  saveTicket({ id: 't-nested', title: '## Task: Fix the login page crash', updatedAt: nestedAt,
    assignments: [{ id: 'a-nested', state: 'ended' as const, createdAt: at, executor: 'a2a' as const,
      delegation: delegation({ job_id: 'job/42', target_id: 'legacy:dsh', status: 'completed',
        review: { status: 'changes_requested', note: 'Add a regression test', reviewer: 'Coach Bot', at: nestedAt },
        updated_at: '2026-11-20T08:00:00.000Z' }) }] })
  saveTicket({ id: 't-flat', title: 'Ship the CRM module', updatedAt: flatAt,
    assignments: [{ id: 'a-flat', state: 'ended' as const, createdAt: at, executor: 'a2a' as const,
      delegation: delegation({ job_id: 'job-7', target_id: 'legacy:dsh', review_status: 'accepted',
        review_note: 'Looks good', reviewer: 'Human Reviewer', reviewed_at: flatAt,
        updated_at: '2026-11-20T08:30:00.000Z' }) }] })

  expect(reviewList(host('https://workbench.example/')).items).toEqual([
    { id: `review:t-nested:a-nested:changes_requested:${nestedAt}`,
      ticketId: 't-nested', ticketSummary: 'Fix the login page crash', ticketTitle: '## Task: Fix the login page crash',
      superagentId: 'owner-1', superagentName: 'Owner One', executor: 'a2a', targetId: 'legacy:dsh', jobId: 'job/42',
      verdict: 'changes_requested', note: 'Add a regression test', reviewer: 'Coach Bot', at: nestedAt,
      workbenchUrl: 'https://workbench.example/workbench?job=job%2F42' },
    { id: `review:t-flat:a-flat:accepted:${flatAt}`,
      ticketId: 't-flat', ticketSummary: 'Ship the CRM module', ticketTitle: 'Ship the CRM module',
      superagentId: 'owner-1', superagentName: 'Owner One', executor: 'a2a', targetId: 'legacy:dsh', jobId: 'job-7',
      verdict: 'accepted', note: 'Looks good', reviewer: 'Human Reviewer', at: flatAt,
      workbenchUrl: 'https://workbench.example/workbench?job=job-7' },
  ])
})

it('projects stopped, human-accepted and reopen outcomes, and filters by accepted/changes_requested/stopped/all', () => {
  const stoppedAt = '2026-11-21T08:00:00.000Z'
  const acceptedAt = '2026-11-21T07:00:00.000Z'
  const reopenAt = '2026-11-21T06:00:00.000Z'
  saveTicket({ id: 't-stopped', title: 'Stop the rollout', ended: { at: stoppedAt, by: 'executor', outcome: 'stopped',
    reason: 'Human cancelled the release' },
    assignments: [{ id: 'a-stopped', state: 'ended' as const, createdAt: at, executor: 'a2a' as const,
      delegation: delegation({ job_id: 'job-stop', updated_at: at }) }] })
  saveTicket({ id: 't-accepted', title: 'Completed by a person', ended: { at: acceptedAt, by: 'human', outcome: 'completed',
    reason: 'LGTM' } })
  saveTicket({ id: 't-reopen', title: 'Reopen the fix', inputs: [{ id: 'i-reopen', kind: 'reopen', decisionId: 'd-reopen',
    at: reopenAt }] })
  store.decisions.save({ id: 'd-reopen', evalId: 'e', threadKey: 'team:dev', triggerIds: [], policyVersion: 'v',
    at: reopenAt, kind: 'reopen', reason: [{ code: 'said', values: { text: 'Please adjust the copy' } }], strength: 'explicit' })

  const view = host()
  const all = reviewList(view).items
  expect(all.map(row => [row.id, row.ticketId, row.verdict, row.note, row.executor])).toEqual([
    [`ticket:t-stopped:stopped:${stoppedAt}`, 't-stopped', 'stopped', 'Human cancelled the release', 'a2a'],
    [`ticket:t-accepted:accepted:${acceptedAt}`, 't-accepted', 'accepted', 'LGTM', 'dsh'],
    [`ticket:t-reopen:reopen:d-reopen:${reopenAt}`, 't-reopen', 'changes_requested', 'Please adjust the copy', 'dsh'],
  ])
  // Ticket-level rows carry the delegation owner and omit optional facts the ticket never had.
  expect(all[1]).toMatchObject({ superagentId: 'owner-1', superagentName: 'Owner One', ticketSummary: 'Completed by a person' })
  expect(all[1]).not.toHaveProperty('workbenchUrl')
  expect(all[1]).not.toHaveProperty('reviewer')
  expect(reviewList(view, 'accepted')).toEqual({ items: [all[1]!], total: 1, next_offset: null })
  expect(reviewList(view, 'changes_requested')).toEqual({ items: [all[2]!], total: 1, next_offset: null })
  expect(reviewList(view, 'stopped')).toEqual({ items: [all[0]!], total: 1, next_offset: null })
  expect(reviewList(view, 'all')).toEqual({ items: all, total: 3, next_offset: null })
})

it('window=24h keeps reviews from the last day and drops older ones', () => {
  const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const old = new Date(Date.now() - 3 * 86_400_000).toISOString()
  for (const [id, reviewAt] of [['t-recent', recent], ['t-old', old]] as const) {
    saveTicket({ id, title: id, assignments: [{ id: `a-${id}`, state: 'ended' as const, createdAt: at,
      executor: 'a2a' as const, delegation: delegation({ job_id: `job-${id}`, review_status: 'accepted',
        reviewed_at: reviewAt, updated_at: at }) }] })
  }
  const view = host()
  expect(reviewList(view).items.map(row => row.ticketId)).toEqual(['t-recent', 't-old'])
  expect(reviewList(view, 'all', '24h')).toMatchObject({ total: 1,
    items: [{ ticketId: 't-recent', at: recent }] })
  expect(reviewList(view, 'all', '24h').items[0]).not.toHaveProperty('note')
  expect(reviewList(view, 'stopped', '24h')).toEqual({ items: [], total: 0, next_offset: null })
})

it('orders reviews newest-first by at and slices with offset/limit and next_offset/total', () => {
  const base = Date.parse('2026-11-01T00:00:00.000Z')
  for (let index = 0; index < 5; index++) {
    const reviewAt = new Date(base + index * 3_600_000).toISOString()
    saveTicket({ id: `t-${index}`, title: `Ticket ${index}`, assignments: [{ id: `a-${index}`,
      state: 'ended' as const, createdAt: at, executor: 'a2a' as const,
      delegation: delegation({ job_id: `job-${index}`, review_status: 'accepted', reviewed_at: reviewAt, updated_at: at }) }] })
  }
  const view = host()
  const all = reviewList(view)
  expect(all.items.map(row => row.at)).toEqual(Array.from({ length: 5 }, (_, index) =>
    new Date(base + (4 - index) * 3_600_000).toISOString()))
  expect(all).toMatchObject({ total: 5, next_offset: null })

  const middle = reviewList(view, 'all', undefined, 1, 2)
  expect(middle.items).toEqual(all.items.slice(1, 3))
  expect(middle).toMatchObject({ total: 5, next_offset: 3 })
  const last = reviewList(view, 'all', undefined, 4, 2)
  expect(last.items).toEqual([all.items[4]])
  expect(last).toMatchObject({ total: 5, next_offset: null })
  expect(reviewList(view, 'all', undefined, 99, 2)).toEqual({ items: [], total: 5, next_offset: null })
})

it('builds the workbench link from the host base, omits it without a base or job id, and deduplicates repeated events', () => {
  const reviewAt = '2026-11-22T10:00:00.000Z'
  saveTicket({ id: 't-link', title: 'Encoded job', assignments: [{ id: 'a-link', state: 'ended' as const,
    createdAt: at, executor: 'a2a' as const,
    delegation: delegation({ job_id: 'job&space/42', target_id: 'legacy:dsh', review_status: 'accepted',
      reviewer: 'Coach', reviewed_at: reviewAt, updated_at: at }) }] })
  const linked = reviewList(host('https://workbench.example/')).items[0]!
  expect(linked.workbenchUrl).toBe('https://workbench.example/workbench?job=job%26space%2F42')
  expect(reviewList(host()).items[0]).not.toHaveProperty('workbenchUrl')

  saveTicket({ id: 't-nojob', title: 'No job id', assignments: [{ id: 'a-nojob', state: 'ended' as const,
    createdAt: at, executor: 'a2a' as const,
    delegation: delegation({ job_id: '', review_status: 'accepted', reviewed_at: reviewAt, updated_at: at }) }] })
  const noJob = reviewList(host('https://workbench.example')).items.find(row => row.ticketId === 't-nojob')!
  expect(noJob).not.toHaveProperty('jobId')
  expect(noJob).not.toHaveProperty('workbenchUrl')

  // The same acceptance was reported twice (mirror review + ticket outcome): one deduplicated row remains.
  saveTicket({ id: 't-dup', title: 'Reported twice', ended: { at: reviewAt, by: 'human', outcome: 'completed',
    reason: 'Approved' }, assignments: [{ id: 'a-dup', state: 'ended' as const, createdAt: at, executor: 'a2a' as const,
    delegation: delegation({ job_id: 'job-dup', review_status: 'accepted', review_note: 'Approved',
      reviewed_at: reviewAt, updated_at: at }) }] })
  const deduped = reviewList(host('https://workbench.example')).items.filter(row => row.ticketId === 't-dup')
  expect(deduped).toHaveLength(1)
  expect(deduped[0]).toMatchObject({ id: `review:t-dup:a-dup:accepted:${reviewAt}`, verdict: 'accepted',
    note: 'Approved', jobId: 'job-dup', workbenchUrl: 'https://workbench.example/workbench?job=job-dup' })
  expect(reviewList(host('https://workbench.example')).total).toBe(3)
})

it('returns an empty page when no tickets exist', () => {
  expect(reviewList(host())).toEqual({ items: [], total: 0, next_offset: null })
  expect(reviewList(host(), 'stopped', '24h', 5, 10)).toEqual({ items: [], total: 0, next_offset: null })
})

type Handler = (req: unknown, res: unknown) => Promise<void>
/** Mount the real HTTP routes on a fake loopback web server, as in http.spec.ts. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => {
    handler = route.handler; return () => {}
  } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (path: string) => {
    let status = 0, text = ''
    const req = { method: 'GET', url: `/orchestrator/api/${path}`,
      headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as { items: ReviewRow[]; total: number; next_offset: number | null } }
  }
}

it('GET reviews parses verdict/window/offset/limit through the HTTP host and returns { items, total, next_offset }', async () => {
  const previousBase = process.env.DSH_A2A_GATEWAY_URL
  process.env.DSH_A2A_GATEWAY_URL = 'https://workbench.example/'
  try {
    const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString()
    saveTicket({ id: 't-a', title: 'Accepted review', assignments: [{ id: 'a-a', state: 'ended' as const,
      createdAt: at, executor: 'a2a' as const, delegation: delegation({ job_id: 'job-a', review_status: 'accepted',
        reviewed_at: recent, updated_at: at }) }] })
    saveTicket({ id: 't-s', title: 'Stopped work', ended: { at: recent, by: 'executor', outcome: 'stopped',
      reason: 'Stopped by a person' } })
    saveTicket({ id: 't-r', title: 'Reopened work', inputs: [{ id: 'i-r', kind: 'reopen', decisionId: 'd-r', at: old }] })
    saveTicket({ id: 't-old', title: 'Old review', assignments: [{ id: 'a-old', state: 'ended' as const,
      createdAt: at, executor: 'a2a' as const, delegation: delegation({ job_id: 'job-old', review_status: 'accepted',
        reviewed_at: old, updated_at: at }) }] })
    store.decisions.save({ id: 'd-r', evalId: 'e', threadKey: 'team:dev', triggerIds: [], policyVersion: 'v',
      at: old, kind: 'reopen', reason: [{ code: 'said', values: { text: 'Needs another pass' } }], strength: 'explicit' })

    const call = serve({ store, sources: host().sources,
      links: () => () => ({ url: '', label: { zh: '', en: '' } }) })
    const all = await call('reviews')
    expect(all.status).toBe(200)
    expect(Object.keys(all.body).sort()).toEqual(['items', 'next_offset', 'total'])
    expect(all.body.total).toBe(4)
    expect(all.body.next_offset).toBeNull()
    // The two old rows share a timestamp, so the id tie-break puts the mirror review first.
    expect(all.body.items.map(row => [row.ticketId, row.verdict])).toEqual([
      ['t-a', 'accepted'], ['t-s', 'stopped'], ['t-old', 'accepted'], ['t-r', 'changes_requested'],
    ])
    expect(all.body.items[0]!.workbenchUrl).toBe('https://workbench.example/workbench?job=job-a')

    // The host's ViewsQuery defaults an absent verdict to 'all'; an unknown one falls back to 'all' too.
    expect((await call('reviews?verdict=accepted')).body.items.map(row => row.verdict)).toEqual(['accepted', 'accepted'])
    expect((await call('reviews?verdict=changes_requested')).body.items.map(row => row.ticketId)).toEqual(['t-r'])
    expect((await call('reviews?verdict=stopped')).body.items.map(row => row.ticketId)).toEqual(['t-s'])
    expect((await call('reviews?verdict=bogus')).body).toEqual(all.body)

    const windowed = await call('reviews?window=24h')
    expect(windowed.body.items.map(row => row.ticketId)).toEqual(['t-a', 't-s'])
    expect(windowed.body).toMatchObject({ total: 2, next_offset: null })

    const paged = await call('reviews?offset=1&limit=1')
    expect(paged.body.items).toEqual([all.body.items[1]])
    expect(paged.body).toMatchObject({ total: 4, next_offset: 2 })
    // Invalid offsets default to 0, invalid limits to 30, and limits above 200 are clamped.
    expect((await call('reviews?offset=x&limit=nope')).body).toEqual(all.body)
    expect((await call('reviews?offset=1&limit=500')).body).toMatchObject({ total: 4, next_offset: null })
  } finally {
    if (previousBase === undefined) delete process.env.DSH_A2A_GATEWAY_URL
    else process.env.DSH_A2A_GATEWAY_URL = previousBase
  }
})

/** Real writers: the Coach tools and the A2A executor both go through the Engine before `reviewList` reads the Store. */
describe('real delivery review writers', () => {
  function harness() {
    const policy: Policy = { version: 'v', paused: false, evalTimeoutMs: 60_000,
      gate: () => ({ admissible: false, reason: 'n/a' }), revalidate: () => true, admitsInferred: () => false }
    const engine = new Engine({ repo: store, policy: () => policy,
      scope: { scope: () => ({ listened: true, observed: false }) },
      assessor: { request: () => {}, release: () => {} } as Assessor,
      executor: { start: () => {}, deliver: () => {}, stop: () => {} } as Executor,
      outbox: { send: (_message: OutboundMessage) => {}, status: () => undefined, withdraw: () => {} } })
    store.team.superagents.save({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
    const [task] = engine.proposeTeam('dev', [{ assigneeId: 'owner-1', text: 'do it' }])
    engine.dispatchTeam('dev')
    const { ticketId } = engine.delegateTeamWork('dev', task!.id, 'build the sidebar', 'sidebar', [])
    const ticket = store.tickets.get(ticketId)!
    const assignment = ticket.assignments[0]!
    assignment.executor = 'a2a'
    assignment.delegation = { job_id: 'job-real', attempt_id: 'attempt-1', result_revision: 'rev-1', result_digest: 'dig-1',
      target_id: 'legacy:dsh', updated_at: ticket.updatedAt }
    store.tickets.save(ticket)
    return { engine, ticketId, assignmentId: assignment.id }
  }
  function gateway(): CoachGatewayPort {
    return {
      executionGet: vi.fn(async () => ({})),
      approvalsList: vi.fn(async () => []),
      ticketGet: vi.fn(async () => ({})),
      processAnswer: vi.fn(async () => ({})),
      executionReview: vi.fn(async input => ({ review_status: input.reviewStatus, result_revision: input.resultRevision,
        result_digest: input.resultDigest, attempt_id: input.attemptId })),
      executionContinue: vi.fn(async () => ({})),
      executionCancel: vi.fn(async () => ({})),
      sessionMessageSend: vi.fn(async () => ({})),
    }
  }
  function tools(world: ReturnType<typeof harness>) {
    return coachTools({ superagent: world.engine.superagent('owner-1')!, store, engine: world.engine, gateway: gateway() })
  }
  const call = (all: ReturnType<typeof coachTools>, name: string, args: unknown) =>
    all.find(tool => tool.name === name)!.execute(args, new AbortController().signal)

  it('projects a real Coach final accept as an exact accepted review row', async () => {
    const world = harness()
    const result = await call(tools(world), 'superagent_ticket_approve',
      { ticket_id: world.ticketId, result_revision: 'rev-2', result_digest: 'dig-2', note: 'Looks right.' }) as { approved: string }
    expect(result.approved).toBe('final')
    const stored = store.tickets.get(world.ticketId)!
    const review = stored.reviews![0]!
    expect(review).toMatchObject({ verdict: 'accepted', reviewer: 'owner-1', note: 'Looks right.', jobId: 'job-real', targetId: 'legacy:dsh' })
    expect(reviewList(host('https://workbench.example')).items).toEqual([
      { id: `coach:${world.ticketId}:${review.id}`, ticketId: world.ticketId, ticketSummary: ticketBrief(stored.title),
        ticketTitle: stored.title, superagentId: 'owner-1', superagentName: 'Owner One', executor: 'a2a',
        targetId: 'legacy:dsh', jobId: 'job-real', verdict: 'accepted', note: 'Looks right.', reviewer: 'owner-1', at: review.at,
        workbenchUrl: 'https://workbench.example/workbench?job=job-real' },
    ])
  })

  it('projects a real Coach send-back as an exact changes_requested review row', async () => {
    const world = harness()
    const result = await call(tools(world), 'superagent_ticket_reopen',
      { ticket_id: world.ticketId, feedback: 'Needs another pass.' }) as { state: string }
    expect(result.state).toBe('progress')
    const stored = store.tickets.get(world.ticketId)!
    const review = stored.reviews![0]!
    expect(review).toMatchObject({ verdict: 'changes_requested', reviewer: 'owner-1', note: 'Needs another pass.', jobId: 'job-real' })
    expect(reviewList(host()).items).toEqual([
      { id: `coach:${world.ticketId}:${review.id}`, ticketId: world.ticketId, ticketSummary: ticketBrief(stored.title),
        ticketTitle: stored.title, superagentId: 'owner-1', superagentName: 'Owner One', executor: 'a2a',
        targetId: 'legacy:dsh', jobId: 'job-real', verdict: 'changes_requested', note: 'Needs another pass.',
        reviewer: 'owner-1', at: review.at },
    ])
  })

  it('projects a real Coach stop as an exact stopped review row, once', async () => {
    const world = harness()
    const result = await call(tools(world), 'superagent_ticket_stop_or_escalate',
      { ticket_id: world.ticketId, action: 'stop', reason: 'Out of scope.' }) as { action: string }
    expect(result.action).toBe('stop')
    const stored = store.tickets.get(world.ticketId)!
    const review = stored.reviews![0]!
    expect(review).toMatchObject({ verdict: 'stopped', reviewer: 'owner-1', note: 'Out of scope.', jobId: 'job-real' })
    const rows = reviewList(host()).items
    expect(rows).toHaveLength(1)
    expect(rows).toEqual([
      { id: `coach:${world.ticketId}:${review.id}`, ticketId: world.ticketId, ticketSummary: ticketBrief(stored.title),
        ticketTitle: stored.title, superagentId: 'owner-1', superagentName: 'Owner One', executor: 'a2a',
        targetId: 'legacy:dsh', jobId: 'job-real', verdict: 'stopped', note: 'Out of scope.', reviewer: 'owner-1', at: review.at },
    ])
  })

  it('preserves a gateway verdict through real mirrorFrom and assignmentDelegation when revision and digest do not move', () => {
    const world = harness()
    const previous = store.tickets.get(world.ticketId)!.assignments[0]!.delegation!
    const run = gatewayRun({ jobId: 'job-real', executionStatus: 'completed', reviewStatus: 'accepted',
      reviewNote: 'Gateway accepted', reviewer: 'Gateway Reviewer', reviewedAt: '2026-11-30T02:00:00.000Z',
      delegationMirror: { job_id: 'job-real', attempt_id: 'attempt-1', target_id: 'legacy:dsh',
        result_revision: 'rev-1', result_digest: 'dig-1', review_status: 'pending', updated_at: previous.updated_at } })
    const mirrored = mirrorFrom('job-real', 'attempt-1', run, {}, '2026-11-30T03:00:00.000Z', previous)
    expect(mirrored).toMatchObject({ result_revision: 'rev-1', result_digest: 'dig-1', review_status: 'accepted',
      review_note: 'Gateway accepted', reviewer: 'Gateway Reviewer', reviewed_at: '2026-11-30T02:00:00.000Z' })
    world.engine.assignmentDelegation(world.ticketId, world.assignmentId, mirrored)
    const stored = store.tickets.get(world.ticketId)!
    expect(reviewList(host()).items).toEqual([
      { id: `review:${world.ticketId}:${world.assignmentId}:accepted:2026-11-30T02:00:00.000Z`,
        ticketId: world.ticketId, ticketSummary: ticketBrief(stored.title), ticketTitle: stored.title,
        superagentId: 'owner-1', superagentName: 'Owner One', executor: 'a2a', targetId: 'legacy:dsh', jobId: 'job-real',
        verdict: 'accepted', note: 'Gateway accepted', reviewer: 'Gateway Reviewer', at: '2026-11-30T02:00:00.000Z' },
    ])
  })
})

it('sorts and filters non-Z timezone review timestamps by parsed time, not by their lexical form', () => {
  const older = new Date(Date.now() - 2 * 3_600_000)
  const newer = new Date(Date.now() - 3_600_000)
  // The older +08:00 stamp reads lexically later than the newer Z stamp, though it is an hour earlier in UTC.
  const olderOffset = new Date(older.getTime() + 8 * 3_600_000).toISOString().replace('Z', '+08:00')
  const newerZ = newer.toISOString()
  expect(olderOffset > newerZ).toBe(true)
  for (const [id, reviewAt] of [['t-offset', olderOffset], ['t-z', newerZ]] as const) {
    saveTicket({ id, title: id, assignments: [{ id: `a-${id}`, state: 'ended' as const, createdAt: at,
      executor: 'a2a' as const, delegation: delegation({ job_id: `job-${id}`, review_status: 'accepted', reviewed_at: reviewAt }) }] })
  }
  const view = host()
  expect(reviewList(view).items.map(row => row.ticketId)).toEqual(['t-z', 't-offset'])

  // A stale review with a +14:00 offset looks newer than the 24h cutoff as text but is older as a time.
  const staleOffset = new Date(Date.now() - 86_400_000 - 3_600_000 + 14 * 3_600_000).toISOString().replace('Z', '+14:00')
  expect(staleOffset > new Date(Date.now() - 86_400_000).toISOString()).toBe(true)
  saveTicket({ id: 't-stale-offset', title: 'Stale', assignments: [{ id: 'a-stale', state: 'ended' as const, createdAt: at,
    executor: 'a2a' as const, delegation: delegation({ job_id: 'job-stale', review_status: 'accepted', reviewed_at: staleOffset }) }] })
  expect(reviewList(view).items.map(row => row.ticketId)).toEqual(['t-z', 't-offset', 't-stale-offset'])
  expect(reviewList(view, 'all', '24h').items.map(row => row.ticketId)).toEqual(['t-z', 't-offset'])
})

it('omits the workbench link for a non-HTTP base', () => {
  expect(a2aWorkbenchLink('ftp://workbench.example', 'job-1')).toBeUndefined()
  expect(a2aWorkbenchLink('not a url', 'job-1')).toBeUndefined()
  expect(a2aWorkbenchLink('http://workbench.example', 'job-1')).toBe('http://workbench.example/workbench?job=job-1')
})
