import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { feishuLink } from '../src/sources/feishu-channel.ts'
import { githubLink } from '../src/sources/github-channel.ts'
import { snapshot, ticketBrief, ticketLine, ticketSummary, type ViewHost } from '../src/app/views/records.ts'
import { executorLoad, ticketDetail, ticketList, ticketRow } from '../src/app/views/tickets.ts'
import { superagentList } from '../src/app/views/teams.ts'
import type { ChannelRef, Ticket } from '../src/core/index.ts'

let directory: string
let store: Store
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-wave2-views-'))
  store = new Store(join(directory, 'orchestrator.sqlite'))
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const links = (channel: ChannelRef) => (channel.source === 'feishu' ? feishuLink : githubLink)(channel.address, {})
function host(): ViewHost {
  store.saveSettings(SettingsSchema.parse({ policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }] } } } }))
  const sources = new SourceRegistry(() => store.settings())
  sources.register(feishuKind); sources.register(githubKind)
  return { store, sources, links }
}
const at = '2026-09-23T00:00:00.000Z'
const mandate = { strength: 'explicit' as const, policyVersion: 'v', basis: { via: 'listed' as const },
  actor: { source: 'feishu', id: 'ou_alice' }, scope: '' }
function saveTicket(id: string, title: string, assignments: Ticket['assignments'] = []): Ticket {
  store.tickets.save({ id, title, decisionId: '', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate, origin: { triggerId: '', triggerIds: [] }, assignments, inputs: [] })
  return store.tickets.get(id)!
}

it('ticketBrief strips markdown and boilerplate, prefers a heading, and cuts CJK/English prompts near 100 chars', () => {
  expect(ticketBrief('')).toBe('')
  expect(ticketBrief('  \n\t ')).toBe('')
  // Heading, quote, list, checkbox and code-fence decoration all give way to the first meaningful line.
  expect(ticketBrief('## Task: Fix the login page crash on Safari')).toBe('Fix the login page crash on Safari')
  expect(ticketBrief('> Request: please refactor the billing worker')).toBe('refactor the billing worker')
  expect(ticketBrief('- [ ] 请修复登录页\n  - 另一项')).toBe('修复登录页')
  expect(ticketBrief('```js\nconst x = 1\n```\nHello from the body')).toBe('Hello from the body')
  expect(ticketBrief('Body line that is long.\n### 任务: 修复回归')).toBe('修复回归')

  // CJK: cut at the full-width full stop at 91 code points, then mark the truncation.
  const cjk = `${'修复登录模块'.repeat(15)}。${'后续还有很多内容'.repeat(2)}`
  expect(ticketBrief(cjk)).toBe(`${'修复登录模块'.repeat(15)}。…`)
  // English: cut at the last ASCII sentence boundary inside the 80–119 window, then mark the truncation.
  const english = 'Fix the login crash. '.repeat(10)
  expect(ticketBrief(english)).toBe(`${english.slice(0, 104)}…`)
  // No boundary in the 80–120 window: a hard cut at 99 plus the ellipsis stays within the target.
  expect(ticketBrief('a'.repeat(150))).toBe(`${'a'.repeat(99)}…`)
})

it('ticketSummary and ticketRow expose a concise summary, the full title, and the report summary', () => {
  const title = '## 任务: 修复登录页在 Safari 上的崩溃'
  saveTicket('t1', title, [{ id: 'a1', state: 'ended' as const, createdAt: at,
    report: { state: 'ready' as const, summary: '已修复并验证', at } }])
  const summary = ticketSummary(store.tickets.get('t1')!)
  expect(summary).toMatchObject({ title, summary: '修复登录页在 Safari 上的崩溃', reportSummary: '已修复并验证' })
  const row = ticketRow(snapshot(host()), store.tickets.get('t1')!)
  expect(row).toMatchObject({ title, summary: '修复登录页在 Safari 上的崩溃', reportSummary: '已修复并验证' })
  expect(summary).not.toHaveProperty('delegation')
})

it('ticket list and detail carry compact A2A delegation facts and a workbench link when the host supplies a base', () => {
  const local = host()
  const withHost: ViewHost = { ...local, a2aWorkbenchUrl: 'https://workbench.example/' }
  const delegation = { job_id: 'job-42/alpha', target_id: 'legacy:dsh', status: 'running' as const, pending_approval_id: 'appr-7',
    session_id: 'sess-remote', updated_at: at }
  saveTicket('t-a2a', 'Task: Ship the CRM module', [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at,
    executor: 'a2a' as const, delegation }])
  const row = ticketRow(snapshot(withHost), store.tickets.get('t-a2a')!)
  expect(row.delegation).toEqual({ targetId: 'legacy:dsh', jobId: 'job-42/alpha', status: 'running', pendingApprovalId: 'appr-7',
    sessionId: 'sess-remote', executor: 'a2a', workbenchUrl: 'https://workbench.example/workbench/ui/#acp/tasks/job-42%2Falpha' })
  expect(ticketDetail(withHost, 't-a2a')!.delegation).toEqual(row.delegation)
  expect(ticketRow(snapshot(local), store.tickets.get('t-a2a')!).delegation).not.toHaveProperty('workbenchUrl')
  // A local assignment has no delegation block at all.
  saveTicket('t-dsh', 'Local work', [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at, executor: 'dsh' as const }])
  expect(ticketRow(snapshot(withHost), store.tickets.get('t-dsh')!).delegation).toBeUndefined()
})

it('executorLoad keeps a passed-in local running count separate from unfinished A2A running', () => {
  saveTicket('remote-live', 'Remote live', [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at,
    executor: 'a2a' as const }])
  saveTicket('remote-ended', 'Remote ended', [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at,
    executor: 'a2a' as const, endedAt: at }])
  saveTicket('local', 'Local', [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at, executor: 'dsh' as const }])
  expect(executorLoad(store, 3)).toEqual({ running: 3, queued: 0, a2aRunning: 1 })
})

it('roster worker rows carry a brief summary plus the A2A job id and workbench link', () => {
  store.team.superagents.save({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  const title = '## 任务: 修复登录页在 Safari 上的崩溃'
  store.tickets.save({ id: 'w1', title, decisionId: '', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit' as const, policyVersion: 'v', basis: { via: 'team' as const, team: 'dev', task: 'task-1',
      lead: { source: 'team', id: 'lead' }, delegator: 'lead' }, actor: { source: 'team', id: 'lead' }, scope: '' },
    origin: { triggerId: '', triggerIds: [] },
    assignments: [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at, executor: 'a2a' as const,
      delegation: { job_id: 'job-7', session_id: 'sess-7', target_id: 'legacy:dsh', updated_at: at } }], inputs: [] })
  const worker = superagentList(store, 'https://workbench.example').superagents[0]!.workers![0]!
  expect(worker).toMatchObject({ ticketId: 'w1', title, summary: '修复登录页在 Safari 上的崩溃', jobId: 'job-7',
    sessionId: 'sess-7', executor: 'a2a', workbenchUrl: 'https://workbench.example/workbench/ui/#acp/tasks/job-7' })
  expect(superagentList(store).superagents[0]!.workers![0]!.workbenchUrl).toBeUndefined()
})

/** A team delegation whose mandate carries A2A lineage hints and whose assignment mirrors a job. */
function saveTeamTicket(id: string, title: string, extra: { a2a?: Record<string, unknown>; delegation?: Record<string, unknown>;
  reviews?: Ticket['reviews']; delegator?: string; executor?: 'dsh' | 'a2a' } = {}): Ticket {
  const executor = extra.executor ?? 'a2a'
  store.tickets.save({ id, title, decisionId: '', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit' as const, policyVersion: 'v', basis: { via: 'team' as const, team: 'dev', task: 'task-1',
      lead: { source: 'team', id: 'lead' }, delegator: extra.delegator ?? 'lead', ...extra.a2a ? { a2a: extra.a2a as never } : {} },
      actor: { source: 'team', id: 'lead' }, scope: '' },
    origin: { triggerId: '', triggerIds: [] },
    assignments: [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at, executor,
      ...extra.delegation ? { delegation: extra.delegation as never } : {} }],
    inputs: [], ...extra.reviews ? { reviews: extra.reviews } : {} })
  return store.tickets.get(id)!
}

it('roster worker rows carry A2A lineage, a pending approval and the latest review verdict', () => {
  store.team.superagents.save({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  saveTeamTicket('w1', '远程任务', { a2a: { targetId: 'legacy:dsh', roleId: 'architect', caseId: 'case-9', cwd: '/srv/case' },
    delegation: { job_id: 'job-7', target_id: 'legacy:dsh', pending_approval_id: 'appr-1', review_status: 'changes_requested', updated_at: at },
    reviews: [{ id: 'r1', verdict: 'accepted', at, reviewer: 'lead', note: 'ok' }] })
  const reviewsFirst = superagentList(store).superagents[0]!.workers!.find(item => item.ticketId === 'w1')!
  expect(reviewsFirst).toMatchObject({ ticketId: 'w1', pendingApprovalId: 'appr-1', reviewVerdict: 'accepted',
    caseId: 'case-9', roleId: 'architect', cwd: '/srv/case' })
  // Without a Coach review the mirror's terminal status is used instead, and cwd falls back to the execution directory.
  saveTeamTicket('w2', '落回执行目录', { a2a: { roleId: 'architect' },
    delegation: { job_id: 'job-8', review_status: 'changes_requested', updated_at: at } })
  store.tickets.save({ ...store.tickets.get('w2')!, execution: { name: 'w2', directory: '/srv/exec-dir', assignment: '' } })
  const worker = superagentList(store).superagents[0]!.workers!.find(item => item.ticketId === 'w2')!
  expect(worker).toMatchObject({ reviewVerdict: 'changes_requested', cwd: '/srv/exec-dir' })
})

it('ticket rows and detail carry the delegator, the review verdict and a newest-first review list', () => {
  store.team.superagents.save({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  saveTeamTicket('t-rev', '带审阅的工单', { a2a: { targetId: 'legacy:dsh' },
    delegation: { job_id: 'job-9', review_status: 'accepted', result_revision: 'r2', result_digest: 'd2', updated_at: at },
    reviews: [{ id: 'r1', verdict: 'changes_requested', at: '2026-09-20T00:00:00.000Z', reviewer: 'lead', note: 'again' }] })
  const view = snapshot(host())
  const row = ticketLine(view, store.tickets.get('t-rev')!)
  expect(row.delegator).toEqual({ id: 'lead', name: 'Lead' })
  expect(row.reviewVerdict).toBe('changes_requested')
  const detail = ticketDetail(host(), 't-rev')!
  // The Coach review (Sep 20) plus the mirror's terminal review the Ticket has not recorded (Sep 23 update), newest first.
  expect(detail.reviews.map(review => review.verdict)).toEqual(['accepted', 'changes_requested'])
  expect(detail.reviews[0]).toMatchObject({ verdict: 'accepted', resultRevision: 'r2', resultDigest: 'd2' })
})

it('ticket list filters by delegator and by executor kind', () => {
  store.team.superagents.save({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  saveTeamTicket('w-a2a', '远程', { delegation: { job_id: 'job-1', updated_at: at } })
  saveTeamTicket('w-dsh', '本地', { executor: 'dsh', delegator: 'lead' })
  saveTicket('t-other', '普通工单')
  const view = host()
  expect(ticketList(view, 'open', 0, 10, { superagent: 'lead' }).items.map(item => item.id).sort())
    .toEqual(['w-a2a', 'w-dsh'])
  expect(ticketList(view, 'open', 0, 10, { executor: 'a2a' }).items.map(item => item.id).sort())
    .toEqual(['w-a2a'])
  expect(ticketList(view, 'open', 0, 10, { executor: 'dsh' }).items.map(item => item.id).sort())
    .toEqual(['t-other', 'w-dsh'])
  // Leaving both filters out keeps the old behaviour: every open Ticket.
  expect(ticketList(view, 'open', 0, 10).items.map(item => item.id).sort()).toEqual(['t-other', 'w-a2a', 'w-dsh'])
})

/** A team-delegation ticket with an arbitrary assignment list, for the shared latest-assignment executor rule. */
function saveAssignments(id: string, title: string, assignments: Ticket['assignments'], delegator = 'lead'): Ticket {
  store.tickets.save({ id, title, decisionId: '', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit' as const, policyVersion: 'v', basis: { via: 'team' as const, team: 'dev', task: 'task-1',
      lead: { source: 'team', id: 'lead' }, delegator }, actor: { source: 'team', id: 'lead' }, scope: '' },
    origin: { triggerId: '', triggerIds: [] }, assignments, inputs: [] })
  return store.tickets.get(id)!
}

it('uses one latest-assignment rule for the executor filter, roster rows and the A2A delegation projection', () => {
  store.team.superagents.save({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  // Older records may name `dsh` while carrying a delegation mirror: A2A by the shared rule.
  saveAssignments('mirror-dsh', '旧镜像', [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at,
    executor: 'dsh' as const, delegation: { job_id: 'job-m', updated_at: at } }])
  // Resumed locally after an earlier A2A delegation: DSH now, so the row shows no delegation badge.
  saveAssignments('resumed', '本地重开', [
    { id: 'a1', state: 'ended' as const, createdAt: at, executor: 'a2a' as const,
      delegation: { job_id: 'job-old', updated_at: at } },
    { id: 'a2', state: 'running' as const, createdAt: at, startedAt: at, executor: 'dsh' as const }])
  const view = host()
  expect(ticketList(view, 'open', 0, 10, { executor: 'a2a' }).items.map(item => item.id).sort()).toEqual(['mirror-dsh'])
  expect(ticketList(view, 'open', 0, 10, { executor: 'dsh' }).items.map(item => item.id).sort()).toEqual(['resumed'])
  expect(ticketRow(snapshot(view), store.tickets.get('mirror-dsh')!).delegation).toMatchObject({ executor: 'a2a', jobId: 'job-m' })
  expect(ticketRow(snapshot(view), store.tickets.get('resumed')!).delegation).toBeUndefined()
  const workers = superagentList(store).superagents[0]!.workers!
  expect(workers.map(worker => [worker.ticketId, worker.executor]).sort()).toEqual([['mirror-dsh', 'a2a'], ['resumed', 'dsh']])
})

it('projects stopped, human-accepted and reopen outcomes into a Ticket\'s delivery reviews like the Eval track', () => {
  store.team.superagents.save({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  const stoppedAt = '2026-09-24T08:00:00.000Z', acceptedAt = '2026-09-24T07:00:00.000Z', reopenAt = '2026-09-24T06:00:00.000Z'
  saveAssignments('t-stopped', '停止的工单', [{ id: 'a1', state: 'ended' as const, createdAt: at, executor: 'a2a' as const,
    delegation: { job_id: 'job-stop', updated_at: at } }])
  store.tickets.save({ ...store.tickets.get('t-stopped')!, ended: { at: stoppedAt, by: 'executor', outcome: 'stopped', reason: '人工取消' } })
  saveAssignments('t-accepted', '人工验收', [{ id: 'a1', state: 'ended' as const, createdAt: at, executor: 'dsh' as const }])
  store.tickets.save({ ...store.tickets.get('t-accepted')!, ended: { at: acceptedAt, by: 'human', outcome: 'completed', reason: 'LGTM' } })
  saveAssignments('t-reopen', '被驳回', [{ id: 'a1', state: 'running' as const, createdAt: at, startedAt: at, executor: 'dsh' as const }])
  store.tickets.save({ ...store.tickets.get('t-reopen')!, inputs: [{ id: 'i-reopen', kind: 'reopen', decisionId: 'd-reopen', at: reopenAt }] })
  store.decisions.save({ id: 'd-reopen', evalId: 'e', threadKey: 'team:dev', triggerIds: [], policyVersion: 'v',
    at: reopenAt, kind: 'reopen', reason: [{ code: 'said', values: { text: '请调整文案' } }], strength: 'explicit' })
  expect(ticketDetail(host(), 't-stopped')!.reviews.map(review => [review.verdict, review.note])).toEqual([['stopped', '人工取消']])
  expect(ticketDetail(host(), 't-accepted')!.reviews.map(review => [review.verdict, review.note])).toEqual([['accepted', 'LGTM']])
  expect(ticketDetail(host(), 't-reopen')!.reviews.map(review => [review.verdict, review.note])).toEqual([['changes_requested', '请调整文案']])
  // A gateway mirror's stopped review_status now yields a stopped row verdict (records.ticketReviewVerdict accepts `stopped`).
  saveAssignments('t-mirror-stop', '镜像停止', [{ id: 'a1', state: 'ended' as const, createdAt: at, executor: 'a2a' as const,
    delegation: { job_id: 'job-ms', review_status: 'stopped', reviewed_at: stoppedAt, updated_at: at } as never }])
  const mirrorStopped = ticketLine(snapshot(host()), store.tickets.get('t-mirror-stop')!)
  expect(mirrorStopped.reviewVerdict).toBe('stopped')
})
