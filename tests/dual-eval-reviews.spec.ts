/** Unit + HTTP-integration coverage for the delivery/Coach review projection (`GET reviews`). */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { feishuLink } from '../src/sources/feishu-channel.ts'
import { githubLink } from '../src/sources/github-channel.ts'
import { reviewList, type ReviewRow } from '../src/app/views/reviews.ts'
import type { ViewHost } from '../src/app/views/records.ts'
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
