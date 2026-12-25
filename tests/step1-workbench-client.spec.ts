import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { getEventListeners } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { readWorkbenchCredentials, WorkbenchClient, WorkbenchHttpError, WorkbenchUnavailableError,
  type WorkbenchClientOptions, type WorkbenchSessionCapabilityDeclareRequest } from '../src/app/workbench-client.ts'

type Call = { url: string; init: RequestInit }
type Handler = (req: unknown, res: unknown) => Promise<void>

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
/** An injected transport that records every call and answers it with `reply`. */
function transport(reply: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = []
  const stub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const sent = init ?? {}
    calls.push({ url, init: sent })
    return await reply(url, sent)
  }) as unknown as typeof fetch
  return { stub, calls }
}
const client = (stub: typeof fetch, options: Partial<WorkbenchClientOptions> = {}) => new WorkbenchClient({
  baseUrl: 'http://gw.test:36814', fetch: stub, readConfig: false, env: {}, ...options })
const headersOf = (call: Call): Record<string, string> => (call.init.headers ?? {}) as Record<string, string>
const bodyOf = (call: Call): Record<string, unknown> => JSON.parse(String(call.init.body)) as Record<string, unknown>
const capabilityInput: WorkbenchSessionCapabilityDeclareRequest = {
  originSessionId: 'origin-1', host: '127.0.0.1', sessionId: 'sess-1',
  capabilities: { pm: true, resident: true, homeCwd: '/workspace/project' },
}
const capabilityResult = { originSessionId: capabilityInput.originSessionId, capabilities: capabilityInput.capabilities }
/** The value a call rejected with, so the exact error class and status can be asserted. */
const rejection = (run: Promise<unknown>): Promise<unknown> => run.catch((error: unknown) => error)
/** Fail with `message` when `promise` has not settled within a second, instead of timing out the whole test. */
async function within<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), 1000)
    })])
  } finally { if (timer) clearTimeout(timer) }
}

const temporaryDirectories: string[] = []
afterEach(() => {
  while (temporaryDirectories.length) rmSync(temporaryDirectories.pop()!, { recursive: true, force: true })
})

describe('WorkbenchClient transport', () => {
  it('lists tasks with the Workbench query and normalizes both page shapes', async () => {
    const signal = new AbortController()
    const { stub, calls } = transport(() => json(200, { tasks: [
      { jobId: 'j1', executionStatus: 'working', updatedAt: '2026-09-01T00:00:00Z' },
      { jobId: 'j2', title: 'Two' },
      { title: 'no id at all' },
    ], total: 7 }))
    const page = await client(stub, { token: 'read-token' }).listTasks({ originSessionId: 's1', filter: 'pending', limit: 50, offset: 0 },
      { signal: signal.signal })
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/tasks?originSessionId=s1&filter=pending&limit=50&offset=0')
    expect(headersOf(calls[0]!)).toMatchObject({ accept: 'application/json', authorization: 'Bearer read-token' })
    // The caller's signal is combined with this client's per-call timeout, so either one cancels the call.
    const sent = calls[0]!.init.signal as AbortSignal
    expect(sent).toBeInstanceOf(AbortSignal)
    expect(sent.aborted).toBe(false)
    signal.abort()
    expect(sent.aborted).toBe(true)
    expect(page.total).toBe(7)
    expect(page.tasks.map(task => task.jobId)).toEqual(['j1', 'j2'])
    // A bare array is a page too, and its row count is its total.
    const bare = transport(() => json(200, [{ job_id: 'j3', execution_status: 'failed' }]))
    expect(await client(bare.stub).listTasks()).toEqual({ tasks: [{ jobId: 'j3', executionStatus: 'failed' }], total: 1 })
    expect(bare.calls[0]!.url).toBe('http://gw.test:36814/workbench/tasks')
  })

  it('shows a job\'s deliverables from resultArtifacts and only lets http(s) artifact URLs out', async () => {
    const onlyResult = transport(() => json(200, { jobId: 'job-1', resultArtifacts: [
      { path: 'artifacts/report.md', label: 'Report' },
      { url: 'https://files.test/report.pdf', kind: 'file' },
      { url: 'ftp://files.test/dump.zip', path: 'artifacts/dump.zip' },
      { url: 'javascript:alert(1)' },
      'notes/summary.txt',
      'ftp://files.test/raw.bin',
    ] }))
    const expected = [
      { label: 'Report', path: 'artifacts/report.md' },
      { url: 'https://files.test/report.pdf', kind: 'file' },
      { path: 'artifacts/dump.zip' },
      { path: 'notes/summary.txt' },
    ]
    const detail = await client(onlyResult.stub).getTask('job-1')
    expect(detail.artifactLinks).toEqual(expected)
    expect(detail.resultArtifacts).toEqual(expected)
    // When both lists exist the Workbench's own artifactLinks wins.
    const both = transport(() => json(200, { jobId: 'job-1', artifactLinks: [{ path: 'kept.md' }],
      resultArtifacts: [{ path: 'ignored.md' }] }))
    expect((await client(both.stub).getTask('job-1')).artifactLinks).toEqual([{ path: 'kept.md' }])
  })

  it('falls back to resultArtifacts when artifactLinks is empty, and drops a path that carries a scheme', async () => {
    // An empty primary list is not an answer: a job that reported only `resultArtifacts` still has deliverables.
    const emptyPrimary = transport(() => json(200, { jobId: 'job-2', artifactLinks: [], resultArtifacts: [{ path: 'fallback.md' }] }))
    expect((await client(emptyPrimary.stub).getTask('job-2')).artifactLinks).toEqual([{ path: 'fallback.md' }])
    // A `path` is a workspace-relative file, never a URL: a scheme in it is a payload, so the entry is dropped whole.
    const unsafePath = transport(() => json(200, { jobId: 'job-3', artifactLinks: [
      { path: 'javascript:alert(1)', name: 'xss' },
      { path: 'data:text/html,<script>alert(1)</script>', label: 'data' },
      { path: 'artifacts/ok.md', label: 'ok' },
    ] }))
    expect((await client(unsafePath.stub).getTask('job-3')).artifactLinks).toEqual([{ label: 'ok', path: 'artifacts/ok.md' }])
  })

  it('parses the atomic-task receipt, its gate and the validation block', async () => {
    const { stub } = transport(() => json(200, { jobId: 'job-1', executionStatus: 'completed',
      atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'at-1', ok: true,
        checks: [{ id: 'c1', ok: true, detail: 'tests pass' }, { id: 'c2' }] },
      atomicTaskGate: { ok: true, reason: 'all checks passed', passed: 2, total: 2 },
      validation: { verdict: 'pass', score: 0.9 } }))
    const detail = await client(stub).getTask('job-1')
    expect(detail.atomicTaskReceipt).toEqual({ schemaVersion: 1, atomicTaskId: 'at-1', ok: true,
      checks: [{ id: 'c1', ok: true, detail: 'tests pass' }] })
    expect(detail).toMatchObject({ atomicTaskOk: true, atomicTaskId: 'at-1' })
    expect(detail.atomicTaskGate).toEqual({ ok: true, reason: 'all checks passed', passed: 2, total: 2 })
    expect(detail.validation).toEqual({ verdict: 'pass', score: 0.9 })
    // A receipt from an unknown schema version is dropped whole, never half-read.
    const foreign = transport(() => json(200, { jobId: 'job-2', executionStatus: 'completed',
      atomicTaskReceipt: { schemaVersion: 2, atomicTaskId: 'at-2', ok: true, checks: [] } }))
    expect((await client(foreign.stub).getTask('job-2')).atomicTaskReceipt).toBeUndefined()
  })

  it('surrenders suggested next steps only for a completed execution with a passing receipt', async () => {
    const steps = [{ taskId: 't1' }, { taskId: 't2' }, { taskId: 't3' }, { taskId: 't4' }, { taskId: 't5' }]
    const passed = { schemaVersion: 1, atomicTaskId: 'at-1', ok: true, checks: [] }
    const bodies = [
      { jobId: 'running', executionStatus: 'running', atomicTaskReceipt: passed, suggestedNextSteps: steps },
      { jobId: 'failed', executionStatus: 'completed', atomicTaskReceipt: { ...passed, ok: false }, suggestedNextSteps: steps },
      { jobId: 'no-receipt', executionStatus: 'completed', suggestedNextSteps: steps },
      { jobId: 'completed', executionStatus: 'completed', atomicTaskReceipt: passed, suggestedNextSteps: steps },
    ]
    let index = 0
    const { stub } = transport(() => json(200, bodies[index++]!))
    const workbench = client(stub)
    expect((await workbench.getTask('running')).suggestedNextSteps).toEqual([])
    expect((await workbench.getTask('failed')).suggestedNextSteps).toEqual([])
    expect((await workbench.getTask('no-receipt')).suggestedNextSteps).toEqual([])
    // Completed with a passing receipt: at most three steps are surrendered.
    expect((await workbench.getTask('completed')).suggestedNextSteps?.map(step => step.taskId)).toEqual(['t1', 't2', 't3'])
  })

  it('keeps the pending process request a person must answer and reports an unknown task as 404', async () => {
    const { stub } = transport(url => url.endsWith('/workbench/tasks/job-1')
      ? json(200, { jobId: 'job-1', executionStatus: 'working', pendingProcessRequest: {
        requestId: 'req-1', sourceJobId: 'job-1', attemptId: 'att-1', kind: 'permission', toolTitle: 'Bash',
        toolDetail: 'git push origin main', question: 'Run it?',
        questions: [{ id: 'q1', question: 'Allow?', options: [{ label: 'Yes' }] }], canAnswer: true } })
      : json(404, { error: 'not found' }))
    const workbench = client(stub)
    const detail = await workbench.getTask('job-1')
    expect(detail.pendingProcessRequest).toMatchObject({ requestId: 'req-1', kind: 'permission', attemptId: 'att-1',
      toolTitle: 'Bash', toolDetail: 'git push origin main', question: 'Run it?', canAnswer: true })
    expect(detail.pendingProcessRequest?.questions).toEqual([{ id: 'q1', question: 'Allow?', options: [{ label: 'Yes' }] }])
    expect(detail.pendingProcessRequestCount).toBe(1)
    const missing = await rejection(workbench.getTask('missing'))
    expect(missing).toBeInstanceOf(WorkbenchHttpError)
    expect((missing as WorkbenchHttpError).status).toBe(404)
  })

  it('parses the live task detail: progressSummary, revision buckets and a projected processRequests list', async () => {
    // The exact `GET /workbench/tasks/:jobId` shape `:36814` answers: no top-level `resultSummary`, artifacts as revision
    // buckets, and the open request projected in a list rather than a singular `pendingProcessRequest`.
    const live = transport(() => json(200, {
      jobId: 'parent-1', currentAttemptId: 'att-2', executionStatus: 'working',
      progressSummary: '正在处理第二步。',
      attempts: [
        { attemptId: 'att-1', result: { resultSummary: 'first attempt',
          atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'at-1', ok: false, checks: [] } } },
        { attemptId: 'att-2', result: { resultSummary: 'second attempt', artifactLinks: [], resultArtifacts: [] } },
      ],
      artifacts: [
        { revision: 'result-1', digest: 'a'.repeat(64), artifacts: [
          { path: 'artifacts/old.md', mediaType: 'text/markdown', size: 10, sha256: 'b'.repeat(64) },
        ] },
        { revision: 'result-2', digest: 'c'.repeat(64), artifacts: [
          { path: 'artifacts/latest.md', mediaType: 'text/markdown', size: 20, sha256: 'd'.repeat(64) },
          { url: 'javascript:alert(1)', mediaType: 'text/html' },
          { path: 'javascript:alert(2)', mediaType: 'text/plain' },
        ] },
      ],
      processRequests: [
        { requestId: 'req-old', jobId: 'child-1', status: 'answered', kind: 'question' },
        { requestId: 'req-1', jobId: 'child-1', attemptId: 'att-2', kind: 'question', status: 'pending',
          questions: [{ id: 'q1', question: 'Continue?' }], canAnswer: true, deadlineAt: '2026-12-09T10:30:00.000Z' },
        { requestId: 'req-2', jobId: 'child-1', status: 'answered', kind: 'question' },
      ],
    }))
    const detail = await client(live.stub).getTask('parent-1')
    // `progressSummary` stands in for the missing `resultSummary`, ahead of the current attempt's own summary.
    expect(detail.resultSummary).toBe('正在处理第二步。')
    // The newest revision bucket is flattened, and an unsafe scheme on `.url`/`.path` is stripped like anywhere else.
    expect(detail.artifactLinks).toEqual([{ path: 'artifacts/latest.md' }])
    expect(detail.resultArtifacts).toEqual([{ path: 'artifacts/latest.md' }])
    // The answered entries are skipped: only the still-open request is offered, under the child job that raised it.
    expect(detail.pendingProcessRequest).toMatchObject({ requestId: 'req-1', sourceJobId: 'child-1', jobId: 'child-1',
      attemptId: 'att-2', kind: 'question', canAnswer: true, deadlineAt: '2026-12-09T10:30:00.000Z' })
    expect(detail.pendingProcessRequest?.questions).toEqual([{ id: 'q1', question: 'Continue?' }])
    expect(detail.pendingProcessRequestCount).toBe(1)
    // A task with no open request reports none, even though its history is projected.
    const settled = transport(() => json(200, { jobId: 'parent-2', processRequests: [
      { requestId: 'req-9', jobId: 'parent-2', status: 'answered', kind: 'question' }] }))
    expect((await client(settled.stub).getTask('parent-2')).pendingProcessRequest).toBeUndefined()
  })

  it('falls back to the current attempt result for the summary, artifacts, receipt and suggested steps', async () => {
    const body = {
      jobId: 'job-att', currentAttemptId: 'att-2', executionStatus: 'completed',
      attempts: [
        { attemptId: 'att-1', result: { resultSummary: 'stale', resultArtifacts: [{ path: 'stale.md' }] } },
        { attemptId: 'att-2', result: { resultSummary: 'the current result',
          resultArtifacts: [{ path: 'artifacts/current.md' }],
          atomicTaskReceipt: { schemaVersion: 1, atomicTaskId: 'at-2', ok: true, checks: [] },
          suggestedNextSteps: [{ taskId: 't1' }, { taskId: 't2' }] } },
      ],
    }
    const { stub } = transport(() => json(200, body))
    const detail = await client(stub).getTask('job-att')
    expect(detail.resultSummary).toBe('the current result')
    expect(detail.artifactLinks).toEqual([{ path: 'artifacts/current.md' }])
    expect(detail.atomicTaskReceipt).toMatchObject({ atomicTaskId: 'at-2', ok: true })
    expect(detail.atomicTaskOk).toBe(true)
    // The completion gate still holds when the receipt came from the attempt rather than the top level.
    expect(detail.suggestedNextSteps?.map(step => step.taskId)).toEqual(['t1', 't2'])
    const unfinished = transport(() => json(200, { ...body, executionStatus: 'failed' }))
    expect((await client(unfinished.stub).getTask('job-att')).suggestedNextSteps).toEqual([])
    const noReceipt = transport(() => json(200, { ...body, attempts: [{ attemptId: 'att-2', result: {
      resultSummary: 'the current result', suggestedNextSteps: [{ taskId: 't1' }] } }] }))
    expect((await client(noReceipt.stub).getTask('job-att')).suggestedNextSteps).toEqual([])
  })

  it('lists approvals with every answer field and never asks for the summary-only view by default', async () => {
    const { stub, calls } = transport(() => json(200, { items: [{ requestId: 'req-1', sourceJobId: 'job-1',
      jobId: 'job-1', attemptId: 'att-1', kind: 'permission', status: 'pending', escalation: 'person',
      toolTitle: 'Bash', toolDetail: 'rm -rf build', question: 'Run it?',
      questions: [{ id: 'q1', question: 'Allow?' }], options: [{ label: 'Allow' }, { label: 'Deny', description: 'Stop' }],
      deadlineAt: '2026-09-01T00:00:00Z', canAnswer: true }] }))
    const workbench = client(stub)
    const page = await workbench.listApprovals({ originSessionId: 's1' })
    // `?summary=1` answers counts without any `items`, and `?summary=0` is refused: a list call sends neither.
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/approvals?originSessionId=s1')
    expect(page.items[0]).toMatchObject({ requestId: 'req-1', sourceJobId: 'job-1', jobId: 'job-1', attemptId: 'att-1',
      kind: 'permission', status: 'pending', escalation: 'person', toolTitle: 'Bash', toolDetail: 'rm -rf build',
      question: 'Run it?', deadlineAt: '2026-09-01T00:00:00Z', canAnswer: true })
    expect(page.items[0]?.options).toEqual([{ label: 'Allow' }, { label: 'Deny', description: 'Stop' }])
    expect(page.items[0]?.questions).toEqual([{ id: 'q1', question: 'Allow?' }])
    // An explicit `summary: false` stays a full list, not a `summary=0` the Workbench would refuse.
    await workbench.listApprovals({ originSessionId: 's1', summary: false })
    expect(calls[1]!.url).toBe('http://gw.test:36814/workbench/approvals?originSessionId=s1')
    // Only a caller that asks for the counts gets `summary=1`.
    await workbench.listApprovals({ originSessionId: 's1', summary: true })
    expect(calls[2]!.url).toBe('http://gw.test:36814/workbench/approvals?originSessionId=s1&summary=1')
    expect(calls.map(call => new URL(call.url).searchParams.get('summary'))).toEqual([null, null, '1'])
  })

  it('unwraps the live process_request rows and drops governance proposals', async () => {
    const { stub } = transport(() => json(200, {
      totalPending: 4,
      counts: { process_request: 2, step_gate: 0, review: 0, handoff: 0, proposal: 2 },
      latestCreatedAt: '2026-12-09T09:00:00.000Z',
      items: [
        {
          kind: 'process_request', id: 'req-1', jobId: 'job-1', originSessionId: 's1', title: '工具「Bash」待批准',
          summary: '需要批准才能运行 Bash', createdAt: '2026-12-09T09:00:00.000Z', updatedAt: '2026-12-09T09:00:00.000Z',
          canDecide: true, deadlineAt: '2026-12-09T09:30:00.000Z',
          processRequest: {
            requestId: 'req-1', jobId: 'job-1', attemptId: 'att-1', kind: 'permission', status: 'pending',
            toolTitle: 'Bash', toolDetail: 'git push origin main',
            questions: [{ id: 'q1', question: 'Run it?', options: [{ label: 'Allow' }] }],
            deadlineAt: '2026-12-09T09:30:00.000Z', canAnswer: true,
          },
        },
        {
          kind: 'process_request', id: 'req-2', jobId: 'job-2', originSessionId: 's1', title: '问题待回答',
          summary: '请选择要继续的方案',
          processRequest: {
            requestId: 'req-2', jobId: 'job-2', attemptId: 'att-2', kind: 'question', status: 'pending',
            prompt: 'Pick a colour', canAnswer: true,
          },
        },
        { kind: 'process_request', id: 'req-settled', jobId: 'job-1',
          processRequest: { requestId: 'req-settled', jobId: 'job-1', kind: 'question', status: 'answered' } },
        { kind: 'proposal', id: 'job-2:R1-1', jobId: 'job-2', title: '检查项提议', summary: '新增两条确定性检查',
          canDecide: true, proposalId: 'R1-1', proposalKind: 'check' },
        { kind: 'review', id: 'job-3:CR-1', jobId: 'job-3', title: '审查请求', summary: '请复核' },
      ],
    }))
    const page = await client(stub).listApprovals({ originSessionId: 's1' })
    // Only the two open process requests survive: the settled one is history, and a governance row is not a card here.
    expect(page.items.map(item => item.requestId)).toEqual(['req-1', 'req-2'])
    expect(page.items[0]).toMatchObject({ requestId: 'req-1', sourceJobId: 'job-1', jobId: 'job-1', attemptId: 'att-1',
      kind: 'permission', status: 'pending', title: '工具「Bash」待批准', originSessionId: 's1', toolTitle: 'Bash',
      toolDetail: 'git push origin main', canAnswer: true, deadlineAt: '2026-12-09T09:30:00.000Z' })
    expect(page.items[0]?.questions).toEqual([{ id: 'q1', question: 'Run it?', options: [{ label: 'Allow' }] }])
    // A prompt becomes the free-text question; the wrapper's summary is only the fallback.
    expect(page.items[1]).toMatchObject({ requestId: 'req-2', sourceJobId: 'job-2', kind: 'question',
      title: '问题待回答', question: 'Pick a colour', canAnswer: true })
    // `total` counts the cards this list renders, never the wire's unrelated rows.
    expect(page.total).toBe(2)
    // A summary-only answer carries no rows at all: `totalPending` is the only count it reports.
    const summaryOnly = transport(() => json(200, { totalPending: 4,
      counts: { process_request: 2, step_gate: 0, review: 0, handoff: 0, proposal: 2 } }))
    expect(await client(summaryOnly.stub).listApprovals({ summary: true })).toEqual({ items: [], total: 4 })
    expect(new URL(summaryOnly.calls[0]!.url).searchParams.get('summary')).toBe('1')
  })

  it('relays an answer with the configured secrets and normalizes the cancel spelling', async () => {
    const { stub, calls } = transport(() => json(200, {}))
    const workbench = client(stub, { token: 'tok-1', pageRelaySecret: 'relay-1' })
    const result = await workbench.answerProcessRequest({ sourceJobId: 'job/1', requestId: 'req/9',
      outcome: 'canceled', answers: { q1: 'yes' } })
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/tasks/job%2F1/process-requests/req%2F9/answers')
    expect(calls[0]!.init.method).toBe('POST')
    expect(headersOf(calls[0]!)).toMatchObject({ 'content-type': 'application/json',
      authorization: 'Bearer tok-1', 'x-workbench-page-relay': 'relay-1' })
    const sent = bodyOf(calls[0]!)
    expect(sent).toMatchObject({ outcome: 'cancelled', answers: { q1: 'yes' }, decidedBy: { kind: 'person' } })
    expect(String(sent.clientRequestId)).toMatch(/^sa-answer-/)
    expect(result).toEqual({ ok: true, requestId: 'req/9', alreadyDecided: false })
    // With no token and no relay secret configured, neither header is sent.
    await client(stub).answerProcessRequest({ sourceJobId: 'job-1', requestId: 'req-1', outcome: 'approved' })
    expect(headersOf(calls[1]!)).toEqual({ 'content-type': 'application/json' })
  })

  it('treats already_decided as success on 200 and 409 but keeps other conflicts an error', async () => {
    const replies = [
      () => json(200, { status: 'already_decided' }),
      () => json(409, { code: 'already_decided' }),
      () => json(409, { error: 'attempt_mismatch', code: 'attempt_mismatch' }),
      () => json(403, { error: 'forbidden' }),
    ]
    let index = 0
    const { stub } = transport(() => replies[index++]!())
    const workbench = client(stub)
    expect(await workbench.answerProcessRequest({ sourceJobId: 'job-1', requestId: 'r1', outcome: 'rejected' }))
      .toEqual({ ok: true, requestId: 'r1', alreadyDecided: true })
    expect(await workbench.answerProcessRequest({ sourceJobId: 'job-1', requestId: 'r2', outcome: 'rejected' }))
      .toEqual({ ok: true, requestId: 'r2', alreadyDecided: true })
    // A stale attempt is not an idempotent success: it must not look settled.
    const mismatch = await rejection(workbench.answerProcessRequest({ sourceJobId: 'job-1', requestId: 'r3', outcome: 'rejected' }))
    expect(mismatch).toBeInstanceOf(WorkbenchHttpError)
    expect(mismatch).toMatchObject({ status: 409, code: 'attempt_mismatch' })
    expect(await rejection(workbench.answerProcessRequest({ sourceJobId: 'job-1', requestId: 'r4', outcome: 'rejected' })))
      .toMatchObject({ status: 403 })
  })

  it('binds a session once, retries a failed bind and reports what it bound', async () => {
    let attempt = 0
    const { stub, calls } = transport(() => (attempt++ === 0 ? json(500, { error: 'gateway restarting' }) : json(200, {})))
    const workbench = client(stub)
    const bind = () => workbench.sessionBind({ originSessionId: 's1', host: '127.0.0.1', sessionId: 'sess-1' })
    expect(await rejection(bind())).toBeInstanceOf(WorkbenchHttpError)
    expect(workbench.bound('sess-1')).toBe(false)
    expect(calls[0]!.url).toBe('http://gw.test:36814/invoke')
    expect(bodyOf(calls[0]!)).toEqual({ method: 'session_bind',
      params: { originSessionId: 's1', host: '127.0.0.1', sessionId: 'sess-1' } })
    // A failed bind is not remembered, so the next call retries it and succeeds.
    await bind()
    expect(calls).toHaveLength(2)
    expect(workbench.bound('sess-1')).toBe(true)
    await bind()
    expect(calls).toHaveLength(2)
    expect(workbench.bound('another-session')).toBe(false)
  })

  it('reads the SuperAgent token from the environment or options and sends the exact declaration', async () => {
    const fromEnv = transport(() => json(200, { jsonrpc: '2.0', id: 1, result: capabilityResult }))
    const envClient = client(fromEnv.stub, { env: { ONEAGENTS_SUPERAGENT_TOKEN: ' env-token ' } })
    expect(envClient.hasSuperAgentToken).toBe(true)
    expect(await envClient.sessionCapabilityDeclare(capabilityInput)).toBeUndefined()
    expect(fromEnv.calls[0]!.url).toBe('http://gw.test:36814/invoke')
    expect(fromEnv.calls[0]!.init.method).toBe('POST')
    expect(fromEnv.calls[0]!.init.redirect).toBe('error')
    expect(headersOf(fromEnv.calls[0]!)).toEqual({ 'content-type': 'application/json',
      'x-1agents-superagent-token': 'env-token' })
    expect(bodyOf(fromEnv.calls[0]!)).toEqual({ method: 'session_capability_declare', params: capabilityInput })
    // The token is never an enumerable client property, so serializing the client cannot disclose it.
    expect(JSON.stringify(envClient)).not.toContain('env-token')

    const fromOptions = transport(() => json(200, { result: capabilityResult }))
    const optionClient = client(fromOptions.stub, { superAgentToken: ' option-token ',
      env: { ONEAGENTS_SUPERAGENT_TOKEN: 'env-token' } })
    expect(optionClient.hasSuperAgentToken).toBe(true)
    await optionClient.sessionCapabilityDeclare(capabilityInput)
    expect(headersOf(fromOptions.calls[0]!)['x-1agents-superagent-token']).toBe('option-token')
    expect(JSON.stringify(optionClient)).not.toContain('option-token')
  })

  it('fails closed without a SuperAgent token and does not send a request', async () => {
    const { stub, calls } = transport(() => json(200, { result: { ok: true } }))
    const workbench = client(stub)
    expect(workbench.hasSuperAgentToken).toBe(false)
    const failure = await rejection(workbench.sessionCapabilityDeclare(capabilityInput))
    expect(failure).toBeInstanceOf(WorkbenchHttpError)
    expect(failure).toMatchObject({ status: 0, code: 'missing_super_agent_token' })
    expect(calls).toHaveLength(0)
  })

  it('does not follow a redirect while carrying the SuperAgent token', async () => {
    const { stub, calls } = transport(() => json(302, { error: 'redirect refused' }))
    const workbench = client(stub, { superAgentToken: 'stamp-token' })
    const failure = await rejection(workbench.sessionCapabilityDeclare(capabilityInput))
    expect(failure).toBeInstanceOf(WorkbenchHttpError)
    expect(failure).toMatchObject({ status: 302 })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.init.redirect).toBe('error')
  })

  it('caches a successful declaration per Session and freezes different values locally', async () => {
    const { stub, calls } = transport(() => json(200, { result: capabilityResult }))
    const workbench = client(stub, { superAgentToken: 'stamp-token' })
    await workbench.sessionCapabilityDeclare(capabilityInput)
    await workbench.sessionCapabilityDeclare(structuredClone(capabilityInput))
    expect(calls).toHaveLength(1)

    const frozen = await rejection(workbench.sessionCapabilityDeclare({ ...capabilityInput,
      capabilities: { ...capabilityInput.capabilities, pm: false } }))
    expect(frozen).toBeInstanceOf(WorkbenchHttpError)
    expect(frozen).toMatchObject({ status: 409, code: 'session_capabilities_frozen',
      message: 'Session capabilities are frozen; a different declaration requires a new session binding' })
    expect(calls).toHaveLength(1)

    // The cache is per Session, and a fresh client declares again so the gateway can accept the replay idempotently.
    await workbench.sessionCapabilityDeclare({ ...capabilityInput, sessionId: 'sess-2' })
    expect(calls).toHaveLength(2)
    await client(stub, { superAgentToken: 'stamp-token' }).sessionCapabilityDeclare(capabilityInput)
    expect(calls).toHaveLength(3)
  })

  it('surfaces HTTP and JSON-RPC errors and retries every failed declaration', async () => {
    const replies = [
      () => json(503, { error: 'gateway restarting' }),
      () => json(200, { jsonrpc: '2.0', id: 2, error: { code: -32600, message: 'invalid declaration' } }),
      () => json(200, { jsonrpc: '2.0', id: 3, result: capabilityResult }),
    ]
    let index = 0
    const { stub, calls } = transport(() => replies[index++]!())
    const workbench = client(stub, { superAgentToken: 'stamp-token' })
    const httpFailure = await rejection(workbench.sessionCapabilityDeclare(capabilityInput))
    expect(httpFailure).toBeInstanceOf(WorkbenchHttpError)
    expect(httpFailure).toMatchObject({ status: 503, message: 'gateway restarting' })
    const rpcFailure = await rejection(workbench.sessionCapabilityDeclare(capabilityInput))
    expect(rpcFailure).toBeInstanceOf(WorkbenchHttpError)
    expect(rpcFailure).toMatchObject({ status: 200, message: 'invalid declaration' })
    await workbench.sessionCapabilityDeclare(capabilityInput)
    await workbench.sessionCapabilityDeclare(capabilityInput)
    expect(calls).toHaveLength(3)
  })

  it('rejects a success response that does not echo the exact declaration and retries it', async () => {
    const invalid = [
      { result: { capabilities: capabilityInput.capabilities } },
      { result: { originSessionId: 'another-origin', capabilities: capabilityInput.capabilities } },
      { result: { originSessionId: capabilityInput.originSessionId } },
      { result: { originSessionId: capabilityInput.originSessionId,
        capabilities: { ...capabilityInput.capabilities, pm: false } } },
      { result: { originSessionId: capabilityInput.originSessionId,
        capabilities: { ...capabilityInput.capabilities, extra: true } } },
    ]
    const replies = [...invalid, { result: capabilityResult }]
    let index = 0
    const { stub, calls } = transport(() => json(200, replies[index++]!))
    const workbench = client(stub, { superAgentToken: 'stamp-token' })
    for (const _body of invalid) {
      const failure = await rejection(workbench.sessionCapabilityDeclare(capabilityInput))
      expect(failure).toBeInstanceOf(WorkbenchHttpError)
      expect(failure).toMatchObject({ status: 200, code: 'invalid_session_capability_declaration_response' })
    }
    // Invalid echoes are never cached, so the next call retries and only the valid response is remembered.
    await workbench.sessionCapabilityDeclare(capabilityInput)
    await workbench.sessionCapabilityDeclare(capabilityInput)
    expect(calls).toHaveLength(invalid.length + 1)
  })

  it('surfaces a transport failure as WorkbenchUnavailableError so a route can degrade', async () => {
    const { stub } = transport(() => { throw new TypeError('fetch failed') })
    const workbench = client(stub, { superAgentToken: 'stamp-token' })
    for (const run of [
      () => workbench.listTasks({ originSessionId: 's1' }),
      () => workbench.listApprovals({ originSessionId: 's1' }),
      () => workbench.answerProcessRequest({ sourceJobId: 'job-1', requestId: 'req-1', outcome: 'cancelled' }),
      () => workbench.sessionCapabilityDeclare(capabilityInput),
    ]) {
      const failure = await rejection(run())
      expect(failure).toBeInstanceOf(WorkbenchUnavailableError)
      expect((failure as Error).message).toBe('The A2A Workbench is unreachable: fetch failed')
    }
  })

  it('abandons a call the Workbench never answers, reporting it as unreachable', async () => {
    // A gateway that accepts the connection and never replies must not hold a page request open forever.
    const hanging = (async (_input: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })) as unknown as typeof fetch
    const workbench = client(hanging, { timeoutMs: 25, superAgentToken: 'stamp-token' })
    const failure = await rejection(workbench.listTasks({ originSessionId: 's1' }))
    expect(failure).toBeInstanceOf(WorkbenchUnavailableError)
    expect((failure as WorkbenchUnavailableError).cause).toBeInstanceOf(Error)
    const declarationTimeout = await rejection(workbench.sessionCapabilityDeclare(capabilityInput))
    expect(declarationTimeout).toBeInstanceOf(WorkbenchUnavailableError)
    // A caller's own abort stays an abort: it is not the Workbench being unreachable.
    const controller = new AbortController()
    const caller = rejection(workbench.listTasks({}, { signal: controller.signal }))
    controller.abort()
    expect(await caller).not.toBeInstanceOf(WorkbenchUnavailableError)
    const declarationAbort = new AbortController()
    const callerDeclaration = rejection(workbench.sessionCapabilityDeclare(capabilityInput,
      { signal: declarationAbort.signal }))
    declarationAbort.abort()
    expect(await callerDeclaration).not.toBeInstanceOf(WorkbenchUnavailableError)
  })

  it('keeps the per-call timeout armed while a REST body is still reading', async () => {
    // The regression this pins: the timer used to be cleared as soon as `fetch` resolved headers, which left
    // `jsonBody(response)` unbounded. A Workbench that answers `200` and then stalls mid-body would hold the page request
    // (and so the panel) open forever. The ceiling now spans the body of a REST exchange.
    const headersThenStall = (async (_input: string | URL | Request, init?: RequestInit) => new Response(new ReadableStream({
      // Headers arrive immediately; not one body byte ever does. A real `fetch` fails the body read when its signal aborts,
      // so the fake errors the stream the same way.
      start(controller) {
        init?.signal?.addEventListener('abort', () => controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    const workbench = client(headersThenStall, { timeoutMs: 25, superAgentToken: 'stamp-token' })
    for (const run of [
      () => workbench.listTasks({ originSessionId: 's1' }),
      () => workbench.getTask('job-1'),
      () => workbench.listApprovals({ originSessionId: 's1' }),
      () => workbench.answerProcessRequest({ sourceJobId: 'job-1', requestId: 'req-1', outcome: 'cancelled' }),
      () => workbench.sessionBind({ originSessionId: 's1', host: '127.0.0.1', sessionId: 'sess-stall' }),
      () => workbench.sessionCapabilityDeclare({ ...capabilityInput, sessionId: 'sess-stall' }),
    ]) {
      const failure = await rejection(run())
      expect(failure).toBeInstanceOf(WorkbenchUnavailableError)
    }
  })

  it('clears the handshake timeout once an event stream answers, so a long-lived stream is never cut off', async () => {
    // The one exception, and it must stay one: the stream outlives `timeoutMs` by design, so only its handshake is on a clock.
    let aborted = false
    const stream = (async (_input: string | URL | Request, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => { aborted = true })
      return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(': ping\n\n')) } }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as unknown as typeof fetch
    const response = await client(stream, { timeoutMs: 20 }).openEventStream({ originSessionId: 's1' })
    expect(response.status).toBe(200)
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(aborted).toBe(false)
    expect(response.body).not.toBeNull()
  })

  it('reads credentials from the gateway file and lets the environment override them', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-workbench-credentials-'))
    temporaryDirectories.push(directory)
    const file = join(directory, 'a2a-gateway.json')
    writeFileSync(file, JSON.stringify({ workbench: { token: 'file-token', pageRelaySecret: 'file-relay' } }))
    expect(readWorkbenchCredentials(file)).toEqual({ token: 'file-token', pageRelaySecret: 'file-relay' })
    expect(readWorkbenchCredentials(join(directory, 'missing.json'))).toEqual({})
    const malformed = join(directory, 'broken.json')
    writeFileSync(malformed, '{ "workbench": ')
    expect(readWorkbenchCredentials(malformed)).toEqual({})
    // The environment overrides the file, and the transport carries the secret without ever logging it.
    const { stub, calls } = transport(() => json(200, {}))
    const workbench = new WorkbenchClient({ baseUrl: 'http://gw.test:36814', fetch: stub, configFile: file,
      env: { A2A_WORKBENCH_TOKEN: 'env-token', A2A_WORKBENCH_PAGE_RELAY_SECRET: 'env-relay' } })
    expect([workbench.hasToken, workbench.hasPageRelaySecret]).toEqual([true, true])
    const logged: unknown[] = []
    const spies = (['log', 'info', 'warn', 'error'] as const)
      .map(level => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args) }))
    await workbench.answerProcessRequest({ sourceJobId: 'job-1', requestId: 'req-1', outcome: 'cancelled' })
    spies.forEach(spy => spy.mockRestore())
    expect(headersOf(calls[0]!)).toMatchObject({ authorization: 'Bearer env-token', 'x-workbench-page-relay': 'env-relay' })
    expect(JSON.stringify(logged)).not.toMatch(/env-token|env-relay|file-token|file-relay/)
    const fromFile = transport(() => json(200, {}))
    await new WorkbenchClient({ baseUrl: 'http://gw.test:36814', fetch: fromFile.stub, configFile: file, env: {} })
      .answerProcessRequest({ sourceJobId: 'job-1', requestId: 'req-1', outcome: 'cancelled' })
    expect(headersOf(fromFile.calls[0]!)).toMatchObject({ authorization: 'Bearer file-token',
      'x-workbench-page-relay': 'file-relay' })
  })
})

/** A `ServerResponse` stand-in: JSON answers land in `text()`, an event stream lands in the same chunks. */
function streamResponse() {
  const chunks: Buffer[] = []
  const headers: Record<string, string> = {}
  let status = 0
  let markWritable: () => void = () => {}
  const firstWrite = new Promise<void>(resolve => { markWritable = resolve })
  const ended = Promise.withResolvers<void>()
  const res = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
      chunks.push(Buffer.from(chunk))
      markWritable()
      done()
    },
  })
  res.on('finish', () => ended.resolve())
  res.on('close', () => ended.resolve())
  return Object.assign(res, {
    writeHead(code: number, values: Record<string, string> = {}) { status = code; Object.assign(headers, values) },
    flushHeaders() {},
    status: () => status,
    headers,
    firstWrite,
    ended: ended.promise,
    text: () => Buffer.concat(chunks).toString('utf8'),
  })
}

/** Mount the management routes on a fake loopback Web server, as `tests/http.spec.ts` does. */
function serve(workbench: WorkbenchClient, lifetime = new AbortController(), store?: HttpHost['store']) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082,
    register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { workbench, lifetime: lifetime.signal, ready: Promise.resolve(), ...store ? { store } : {} } as unknown as HttpHost)
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers })
      .filter(([, value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data?: string) => { text = data ?? '' } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
  // A browser EventSource GET: no `x-orchestrator-request`, only the loopback page origin fence.
  const event = async (query: string, headers: Record<string, string> = {}) => {
    const response = streamResponse()
    const req = { method: 'GET', url: `/orchestrator/api/a2a/events${query}`,
      headers: { host: '127.0.0.1:3082', ...headers } }
    await handler(req, response)
    return response
  }
  return { call, event, handler }
}

describe('a2a proxy routes', () => {
  it('merges the tasks of every named Session, newest first, and degrades when the Workbench is down', async () => {
    const pages: Record<string, unknown> = {
      a: { tasks: [{ jobId: 'j1', title: 'One', updatedAt: '2026-09-01T00:00:00Z' },
        { jobId: 'j2', title: 'Two', updatedAt: '2026-09-03T00:00:00Z' }], total: 2 },
      b: { tasks: [{ jobId: 'j2', title: 'Two', updatedAt: '2026-09-02T00:00:00Z' },
        { jobId: 'j3', title: 'Three', updatedAt: '2026-09-04T00:00:00Z' }], total: 2 },
    }
    const { stub, calls } = transport(url =>
      json(200, pages[new URL(url).searchParams.get('originSessionId') ?? ''] ?? { tasks: [], total: 0 }))
    const { call } = serve(client(stub))
    const answer = await call('GET', 'a2a/tasks?originSessionIds=a,b&limit=2')
    expect(answer.status).toBe(200)
    expect((answer.body.tasks as Array<{ jobId: string }>).map(task => task.jobId)).toEqual(['j3', 'j2'])
    expect(answer.body.total).toBe(3)
    expect(calls.map(entry => new URL(entry.url).searchParams.get('originSessionId'))).toEqual(['a', 'b'])
    expect(calls.map(entry => new URL(entry.url).searchParams.get('limit'))).toEqual(['2', '2'])
    // An unreachable Workbench leaves a usable, empty page instead of failing the panel.
    const down = serve(client(transport(() => { throw new TypeError('connect ECONNREFUSED') }).stub))
    const degraded = await down.call('GET', 'a2a/tasks?originSessionId=a')
    expect(degraded).toMatchObject({ status: 200, body: { tasks: [], total: 0 } })
    expect(String(degraded.body.unavailable)).toContain('unreachable')
  })

  it('retains active and waiting tasks over newer completed or dismissed failed tasks when applying limit', async () => {
    const pages: Record<string, unknown> = {
      a: {
        tasks: [
          { jobId: 'j-done-newest', executionStatus: 'completed', updatedAt: '2026-09-10T00:00:00Z' },
          { jobId: 'j-failed-dismissed', executionStatus: 'failed', pendingProcessRequestCount: 1, updatedAt: '2026-09-09T00:00:00Z' },
        ],
        total: 2,
      },
      b: {
        tasks: [
          { jobId: 'j-waiting', executionStatus: 'waiting_for_user', updatedAt: '2026-09-05T00:00:00Z' },
          { jobId: 'j-working', executionStatus: 'working', updatedAt: '2026-09-05T00:00:00Z' },
        ],
        total: 2,
      },
      c: {
        tasks: [
          { jobId: 'j-dismissed-updated', executionStatus: 'failed', updatedAt: '2026-09-08T00:00:00Z' },
          { jobId: 'j-failed-open', executionStatus: 'failed', updatedAt: '2026-09-02T00:00:00Z' },
        ],
        total: 2,
      },
    }
    const store = {
      get: () => ({
        'j-failed-dismissed': '2026-09-09T00:00:00Z',
        // Older dismissal stamp: task was updated upstream since, so it must return to tier 1.
        'j-dismissed-updated': '2026-09-01T00:00:00Z',
      }),
    } as unknown as HttpHost['store']
    const { stub, calls } = transport(url =>
      json(200, pages[new URL(url).searchParams.get('originSessionId') ?? ''] ?? { tasks: [], total: 0 }))
    const { call } = serve(client(stub), new AbortController(), store)

    // Each origin session obeys limit=2, and the merged page (6 tasks > 2) keeps both active/waiting tasks, breaking updatedAt ties by jobId asc.
    const answer = await call('GET', 'a2a/tasks?originSessionIds=a,b,c&limit=2')
    expect(answer.status).toBe(200)
    expect(calls.map(entry => new URL(entry.url).searchParams.get('limit'))).toEqual(['2', '2', '2'])
    expect((answer.body.tasks as Array<{ jobId: string }>).map(task => task.jobId)).toEqual(['j-waiting', 'j-working'])
    expect(answer.body.total).toBe(6)

    // With limit=4, the upstream-updated previously-dismissed task re-enters tier 1 ahead of j-failed-open, j-done-newest, and j-failed-dismissed.
    const answer4 = await call('GET', 'a2a/tasks?originSessionIds=a,b,c&limit=4')
    expect((answer4.body.tasks as Array<{ jobId: string }>).map(task => task.jobId))
      .toEqual(['j-dismissed-updated', 'j-waiting', 'j-working', 'j-failed-open'])
  })

  it('merges approvals across Sessions and degrades the same way', async () => {
    const pages: Record<string, unknown> = {
      a: { items: [{ requestId: 'r1', kind: 'permission', createdAt: '2026-09-01T00:00:00Z' },
        { requestId: 'r2', kind: 'permission', createdAt: '2026-09-03T00:00:00Z' }] },
      b: { items: [{ requestId: 'r2', kind: 'permission', createdAt: '2026-09-02T00:00:00Z' },
        { requestId: 'r3', kind: 'question', question: 'Continue?', createdAt: '2026-09-04T00:00:00Z' }] },
    }
    const { stub, calls } = transport(url =>
      json(200, pages[new URL(url).searchParams.get('originSessionId') ?? ''] ?? { items: [] }))
    const { call } = serve(client(stub))
    const answer = await call('GET', 'a2a/approvals?originSessionIds=a,b')
    expect((answer.body.items as Array<{ requestId: string }>).map(item => item.requestId)).toEqual(['r3', 'r2', 'r1'])
    expect(answer.body.total).toBe(3)
    expect(calls.map(entry => new URL(entry.url).searchParams.get('originSessionId'))).toEqual(['a', 'b'])
    // The full list is the default: a plain read forwards no `summary` at all, never a `summary=0` the Workbench refuses.
    expect(calls.map(entry => new URL(entry.url).searchParams.get('summary'))).toEqual([null, null])
    // Only an explicit `?summary=1` is forwarded, for a caller that wants the counts-only view.
    await call('GET', 'a2a/approvals?originSessionIds=a&summary=1')
    expect(new URL(calls.at(-1)!.url).searchParams.get('summary')).toBe('1')
    const down = serve(client(transport(() => { throw new TypeError('connect ECONNREFUSED') }).stub))
    const degraded = await down.call('GET', 'a2a/approvals?originSessionId=a')
    expect(degraded).toMatchObject({ status: 200, body: { items: [], total: 0 } })
    expect(String(degraded.body.unavailable)).toContain('unreachable')
  })

  it('serves one task and answers 404 when the Workbench has none', async () => {
    const { stub } = transport(url => url.endsWith('/workbench/tasks/job-1')
      ? json(200, { jobId: 'job-1', title: 'One', executionStatus: 'running' })
      : json(404, { error: 'not found' }))
    const { call } = serve(client(stub))
    expect(await call('GET', 'a2a/tasks/job-1')).toMatchObject({ status: 200,
      body: { jobId: 'job-1', title: 'One', executionStatus: 'running' } })
    expect(await call('GET', 'a2a/tasks/gone')).toEqual({ status: 404, body: { error: 'A2A task not found' } })
  })

  it('refuses an outcome the request kind cannot take and normalizes a cancel', async () => {
    const { stub, calls } = transport(() => json(200, {}))
    const { call } = serve(client(stub))
    const answer = (body: unknown) => call('POST', 'a2a/tasks/job-1/requests/req-1/answer', body)
    expect(await answer({ kind: 'question', outcome: 'approved' })).toEqual({ status: 400,
      body: { error: "A question request does not accept the outcome 'approved'" } })
    expect(await answer({ kind: 'question', outcome: 'accepted' })).toEqual({ status: 400,
      body: { error: 'An accepted question needs at least one answer' } })
    // A request whose kind the page did not name may only be cancelled.
    expect(await answer({ outcome: 'approved' })).toEqual({ status: 400,
      body: { error: "A request of unknown kind may only be cancelled, not 'approved'" } })
    // A plan is settled by `approved | rejected | abandoned`: `:36814` knows no `cancelled` outcome for one.
    expect(await answer({ kind: 'plan', outcome: 'cancelled' })).toEqual({ status: 400,
      body: { error: "A plan request does not accept the outcome 'cancelled'" } })
    // The refusals happen before the Workbench is asked anything: not one of them reached it.
    expect(calls.filter(entry => entry.init.method === 'POST')).toHaveLength(0)
    expect(await answer({ kind: 'question', outcome: 'canceled' })).toMatchObject({ status: 200,
      body: { ok: true, requestId: 'req-1', alreadyDecided: false } })
    // Each relay first reads the live task (the authority on the request's kind) and then posts the answer.
    const posts = calls.filter(entry => entry.init.method === 'POST')
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/tasks/job-1')
    expect(bodyOf(posts[0]!).outcome).toBe('cancelled')
    expect(await answer({ kind: 'question', outcome: 'accepted', answers: { q1: 'yes' } })).toMatchObject({ status: 200 })
    expect(await answer({ outcome: 'cancelled' })).toMatchObject({ status: 200 })
    // The answer relay is a page request: the same-origin header is required.
    expect(await call('POST', 'a2a/tasks/job-1/requests/req-1/answer', { kind: 'question', outcome: 'cancelled' },
      { 'x-orchestrator-request': undefined })).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
    // Abandoning a plan is the outcome `:36814` does accept for one.
    expect(await answer({ kind: 'plan', outcome: 'abandoned' })).toMatchObject({ status: 200 })
  })

  it('streams the Workbench events through the proxy and aborts upstream when the page closes', async () => {
    const encoder = new TextEncoder()
    const aborted = Promise.withResolvers<void>()
    const { stub, calls } = transport((_url, init) => {
      init.signal?.addEventListener('abort', () => aborted.resolve())
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(encoder.encode('id: 7\ndata: {"ok":true}\n\n')) },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const { event } = serve(client(stub, { token: 'stream-token' }))
    const streamed = await event('?originSessionId=s1&afterEventId=7&includeSnapshot=1', { 'last-event-id': '42' })
    await streamed.firstWrite
    expect(streamed.status()).toBe(200)
    expect(streamed.headers['content-type']).toBe('text/event-stream; charset=utf-8')
    expect(streamed.headers['cache-control']).toBe('no-cache, no-transform')
    expect(streamed.headers['x-accel-buffering']).toBe('no')
    expect(streamed.text()).toContain('data: {"ok":true}')
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/events?originSessionId=s1&afterEventId=7&includeSnapshot=1')
    expect(headersOf(calls[0]!)).toMatchObject({ accept: 'text/event-stream', 'last-event-id': '42', authorization: 'Bearer stream-token' })
    // The page goes away: the upstream Workbench request must be cancelled, not left running.
    streamed.destroy()
    await within(aborted.promise, 'the upstream event request was not aborted')
    expect(calls[0]!.init.signal?.aborted).toBe(true)
  })

  it('relays one unfiltered upstream stream for a group and forwards only the frames of its members', async () => {
    // A group chat asks for several Sessions; the proxy still holds exactly one upstream connection and filters the frames.
    const encoder = new TextEncoder()
    const frames = [
      'event: snapshot\ndata: {"tasks":[]}\n\n',
      'event: task_updated\ndata: {"jobId":"j-writer","originSessionId":"writer"}\n\n',
      'event: task_updated\ndata: {"jobId":"j-lead","task":{"originSessionId":"lead"}}\n\n',
      'event: task_updated\ndata: {"jobId":"j-ancestor","request":{"ancestorOriginSessionIds":["writer"]}}\n\n',
      'event: task_updated\ndata: {"jobId":"j-other","originSessionId":"other-bot"}\n\n',
      ': ping\n\n',
      'event: resync_required\ndata: {}\n\n',
    ]
    const { stub, calls } = transport(() => new Response(new ReadableStream({
      start(controller) { for (const frame of frames) controller.enqueue(encoder.encode(frame)); controller.close() },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const { event } = serve(client(stub))
    const streamed = await event('?originSessionIds=lead,writer&includeSnapshot=0')
    await within(streamed.ended, 'the filtered relay never finished')
    const relayed = streamed.text()
    // One connection, and it is unfiltered: a group never invites the Workbench to filter for one Session.
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/events?includeSnapshot=0')
    expect(streamed.status()).toBe(200)
    // A task event for either member is forwarded, however the frame names it.
    expect(relayed).toContain('"jobId":"j-writer"')
    expect(relayed).toContain('"jobId":"j-lead"')
    expect(relayed).toContain('"jobId":"j-ancestor"')
    // A frame for a Session nobody asked about is dropped, and the control frames that belong to everybody are kept.
    expect(relayed).not.toContain('"jobId":"j-other"')
    expect(relayed).toContain('event: snapshot')
    expect(relayed).toContain(': ping')
    expect(relayed).toContain('event: resync_required')
    // A single Session is still relayed upstream as before, byte for byte, with no filtering.
    const single = transport(() => new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode('event: task_updated\ndata: {"jobId":"j1"}\n\n')); controller.close() },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const one = serve(client(single.stub))
    const oneStream = await one.event('?originSessionId=lead')
    await within(oneStream.ended, 'the single-Session relay never finished')
    expect(oneStream.text()).toContain('"jobId":"j1"')
    expect(single.calls[0]!.url).toBe('http://gw.test:36814/workbench/events?originSessionId=lead')
  })

  it('opens several event streams without stacking listeners on the plugin lifetime, and closes them all on shutdown', async () => {
    // A page may legitimately hold a stream per tab, and Node warns once an emitter carries more than ten listeners. One
    // shutdown listener serves every open stream, and shutting the plugin down closes all of them (and their upstream
    // requests) rather than leaving a connection behind.
    const encoder = new TextEncoder()
    const upstreams: AbortSignal[] = []
    const { stub } = transport((_url, init) => {
      if (init.signal) upstreams.push(init.signal)
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(encoder.encode(': ping\n\n')) },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
    const lifetime = new AbortController()
    const { event } = serve(client(stub), lifetime)
    const streams = []
    for (let index = 0; index < 4; index += 1) {
      const streamed = await event(`?originSessionId=s${index}`)
      await streamed.firstWrite
      streams.push(streamed)
    }
    expect(upstreams).toHaveLength(4)
    // The bound: one `abort` listener on `runtime.lifetime` no matter how many streams are open.
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(1)
    lifetime.abort()
    await within(Promise.all(streams.map(stream => stream.ended)), 'a proxied event stream survived the plugin shutdown')
    expect(upstreams.every(signal => signal.aborted)).toBe(true)
    // The shutdown listener is registered `once`, so the abort consumed it and the lifetime holds nothing afterwards.
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0)
  })

  it('cancels a refused upstream event body instead of leaving it open behind the 502', async () => {
    // A non-`2xx` answer still carries a body. It is never relayed, so it must be cancelled: otherwise every refused
    // attempt leaks a connection against the Workbench.
    const cancelled = Promise.withResolvers<void>()
    const { stub } = transport(() => new Response(new ReadableStream({
      start() { /* headers are in, the body never arrives */ },
      cancel() { cancelled.resolve() },
    }), { status: 503, headers: { 'content-type': 'text/event-stream' } }))
    const { event } = serve(client(stub))
    const streamed = await event('?originSessionId=s1')
    await within(cancelled.promise, 'the refused upstream body was never cancelled')
    expect(streamed.status()).toBe(502)
    expect(streamed.text()).toContain('The A2A Workbench event stream failed (503)')
  })

  it('answers nothing when the page goes away while the upstream stream is still opening', async () => {
    // The browser closing its EventSource while the Workbench handshake is pending is not an upstream failure: writing a 502
    // to a connection that is gone would be noise (and an unhandled error on a destroyed response).
    const aborted = Promise.withResolvers<void>()
    const { stub, calls } = transport((_url, init) => new Promise<Response>((_resolve, reject) => {
      // A real `fetch` rejects when its signal aborts; the fake does the same so the route sees the cancellation.
      init.signal?.addEventListener('abort', () => {
        aborted.resolve()
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      })
    }))
    const { handler } = serve(client(stub))
    const response = streamResponse()
    const running = handler({ method: 'GET', url: '/orchestrator/api/a2a/events?originSessionId=s1',
      headers: { host: '127.0.0.1:3082' } }, response)
    await vi.waitFor(() => { expect(calls).toHaveLength(1) })
    response.destroy()
    await within(aborted.promise, 'the upstream handshake was not aborted')
    await running
    // Nothing was written: no status, no body.
    expect(response.status()).toBe(0)
    expect(response.text()).toBe('')
  })

  it('checks the live request kind before relaying an answer, and still relays an already-decided one', async () => {
    // The Workbench says the open request is a question; a page that calls it a permission must not get it settled as one.
    const conflicting = transport(url => url.endsWith('/workbench/tasks/job-1')
      ? json(200, { jobId: 'job-1', executionStatus: 'waiting_for_user', pendingProcessRequest: {
        requestId: 'req-1', jobId: 'job-1', kind: 'question', question: 'Pick a color' } })
      : json(200, {}))
    const first = serve(client(conflicting.stub))
    expect(await first.call('POST', 'a2a/tasks/job-1/requests/req-1/answer', { kind: 'permission', outcome: 'approved' }))
      .toEqual({ status: 400, body: { error: 'The Workbench reports a question request for req-1, not a permission one' } })
    // The kind lookup was the only call: no answer ever reached the Workbench answers route.
    expect(conflicting.calls.filter(entry => entry.url.endsWith('/answers'))).toHaveLength(0)
    // Already answered elsewhere: the task no longer carries the request, so the answer is relayed and `:36814` answers
    // `already_decided`, which is an idempotent success rather than a conflict.
    const decided = transport(url => url.endsWith('/workbench/tasks/job-2')
      ? json(200, { jobId: 'job-2', executionStatus: 'working' })
      : json(409, { code: 'already_decided' }))
    const second = serve(client(decided.stub))
    expect(await second.call('POST', 'a2a/tasks/job-2/requests/req-2/answer',
      { kind: 'question', outcome: 'accepted', answers: { q1: 'Red' } }))
      .toMatchObject({ status: 200, body: { ok: true, alreadyDecided: true } })
    expect(decided.calls.filter(entry => entry.url.endsWith('/answers'))).toHaveLength(1)
  })

  it('checks the live request kind from the projected processRequests list', async () => {
    // `:36814` projects open requests as `processRequests: [{ requestId, status, kind }]`, not only as a singular
    // `pendingProcessRequest`; the live-kind check must read that projection the same way.
    const { stub, calls } = transport(url => url.includes('/workbench/tasks/')
      ? json(200, { jobId: 'child-1', executionStatus: 'waiting_for_user', processRequests: [
        { requestId: 'req-1', jobId: 'child-1', attemptId: 'att-1', status: 'pending', kind: 'question',
          questions: [{ id: 'q1', question: 'Continue?' }] },
        { requestId: 'req-0', jobId: 'child-1', status: 'answered', kind: 'permission' },
      ] })
      : json(200, {}))
    const { call } = serve(client(stub))
    // A page that calls the live question a permission is refused before anything is relayed.
    expect(await call('POST', 'a2a/tasks/child-1/requests/req-1/answer', { kind: 'permission', outcome: 'approved' }))
      .toEqual({ status: 400, body: { error: 'The Workbench reports a question request for req-1, not a permission one' } })
    expect(calls.filter(entry => entry.url.endsWith('/answers'))).toHaveLength(0)
    // Answered as what it is, the same request goes through.
    expect(await call('POST', 'a2a/tasks/child-1/requests/req-1/answer',
      { kind: 'question', outcome: 'accepted', answers: { q1: 'Go on' } }))
      .toMatchObject({ status: 200, body: { ok: true, requestId: 'req-1', alreadyDecided: false } })
    expect(calls.filter(entry => entry.url.endsWith('/answers'))).toHaveLength(1)
  })

  it('keys an accepted question\'s answers by the question text before relaying them', async () => {
    // `:36814` validates an accepted answer set as `request.questions.map(question => question.question)` against the
    // answer keys (`process-request.js`), so an answer keyed by `question.id` is refused there with
    // `invalid: Answers must address the recorded questions`. The relay normalizes the id to the live text, which keeps an
    // API caller's id-keyed body working while the browser card already sends the text.
    const { stub, calls } = transport(url => url.includes('/workbench/tasks/')
      ? json(200, { jobId: 'job-1', executionStatus: 'waiting_for_user', pendingProcessRequest: {
        requestId: 'req-1', jobId: 'job-1', kind: 'question', question: '结尾风格？',
        questions: [{ id: 'ending_style', question: '结尾风格？', options: [{ label: '留白' }] }], canAnswer: true } })
      : json(200, {}))
    const { call } = serve(client(stub))
    const relayed = () => bodyOf(calls.filter(entry => entry.url.endsWith('/answers')).at(-1)!).answers
    expect(await call('POST', 'a2a/tasks/job-1/requests/req-1/answer',
      { kind: 'question', outcome: 'accepted', answers: { ending_style: '留白' } })).toMatchObject({ status: 200 })
    expect(relayed()).toEqual({ '结尾风格？': '留白' })
    // A key that already names the question text is kept verbatim, so the browser card's own body is untouched.
    expect(await call('POST', 'a2a/tasks/job-1/requests/req-1/answer',
      { kind: 'question', outcome: 'accepted', answers: { '结尾风格？': '留白' } })).toMatchObject({ status: 200 })
    expect(relayed()).toEqual({ '结尾风格？': '留白' })
    // A key the live task names neither as an id nor as a text is relayed untouched, so `:36814` reports its own refusal.
    expect(await call('POST', 'a2a/tasks/job-1/requests/req-1/answer',
      { kind: 'question', outcome: 'accepted', answers: { unknown_question: '留白' } })).toMatchObject({ status: 200 })
    expect(relayed()).toEqual({ unknown_question: '留白' })
  })

  it('refuses unknown event query keys and foreign page origins before reaching the Workbench', async () => {
    const { stub, calls } = transport(() => json(500, { error: 'the Workbench must not be called' }))
    const { event } = serve(client(stub))
    const unknown = await event('?originSessionId=s1&token=secret')
    expect(unknown.status()).toBe(400)
    expect(unknown.text()).toContain('Unknown event query parameter: token')
    const badAfter = await event('?afterEventId=soon')
    expect(badAfter.status()).toBe(400)
    expect(badAfter.text()).toContain('afterEventId')
    expect((await event('?includeSnapshot=yes')).status()).toBe(400)
    // The browser EventSource cannot set the panel header, so the fence is the page origin alone.
    expect((await event('?originSessionId=s1', { origin: 'http://evil.example' })).status()).toBe(403)
    expect((await event('?originSessionId=s1', { host: 'evil.example:3082' })).status()).toBe(403)
    expect(calls).toHaveLength(0)
  })
})
