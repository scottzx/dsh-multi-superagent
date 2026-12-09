import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { readWorkbenchCredentials, WorkbenchClient, WorkbenchHttpError, WorkbenchUnavailableError,
  type WorkbenchClientOptions } from '../src/app/workbench-client.ts'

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
    const page = await client(stub).listTasks({ originSessionId: 's1', filter: 'pending', limit: 50, offset: 0 },
      { signal: signal.signal })
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/tasks?originSessionId=s1&filter=pending&limit=50&offset=0')
    expect(calls[0]!.init.signal).toBe(signal.signal)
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

  it('lists approvals with every answer field and asks for the summary unless told not to', async () => {
    const { stub, calls } = transport(() => json(200, { items: [{ requestId: 'req-1', sourceJobId: 'job-1',
      jobId: 'job-1', attemptId: 'att-1', kind: 'permission', status: 'pending', escalation: 'person',
      toolTitle: 'Bash', toolDetail: 'rm -rf build', question: 'Run it?',
      questions: [{ id: 'q1', question: 'Allow?' }], options: [{ label: 'Allow' }, { label: 'Deny', description: 'Stop' }],
      deadlineAt: '2026-09-01T00:00:00Z', canAnswer: true }] }))
    const workbench = client(stub)
    const page = await workbench.listApprovals({ originSessionId: 's1' })
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/approvals?originSessionId=s1&summary=1')
    expect(page.items[0]).toMatchObject({ requestId: 'req-1', sourceJobId: 'job-1', jobId: 'job-1', attemptId: 'att-1',
      kind: 'permission', status: 'pending', escalation: 'person', toolTitle: 'Bash', toolDetail: 'rm -rf build',
      question: 'Run it?', deadlineAt: '2026-09-01T00:00:00Z', canAnswer: true })
    expect(page.items[0]?.options).toEqual([{ label: 'Allow' }, { label: 'Deny', description: 'Stop' }])
    expect(page.items[0]?.questions).toEqual([{ id: 'q1', question: 'Allow?' }])
    await workbench.listApprovals({ originSessionId: 's1', summary: false })
    expect(calls[1]!.url).toBe('http://gw.test:36814/workbench/approvals?originSessionId=s1')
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

  it('surfaces a transport failure as WorkbenchUnavailableError so a route can degrade', async () => {
    const { stub } = transport(() => { throw new TypeError('fetch failed') })
    const workbench = client(stub)
    for (const run of [
      () => workbench.listTasks({ originSessionId: 's1' }),
      () => workbench.listApprovals({ originSessionId: 's1' }),
      () => workbench.answerProcessRequest({ sourceJobId: 'job-1', requestId: 'req-1', outcome: 'cancelled' }),
    ]) {
      const failure = await rejection(run())
      expect(failure).toBeInstanceOf(WorkbenchUnavailableError)
      expect((failure as Error).message).toBe('The A2A Workbench is unreachable: fetch failed')
    }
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
  const res = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
      chunks.push(Buffer.from(chunk))
      markWritable()
      done()
    },
  })
  return Object.assign(res, {
    writeHead(code: number, values: Record<string, string> = {}) { status = code; Object.assign(headers, values) },
    flushHeaders() {},
    status: () => status,
    headers,
    firstWrite,
    text: () => Buffer.concat(chunks).toString('utf8'),
  })
}

/** Mount the management routes on a fake loopback Web server, as `tests/http.spec.ts` does. */
function serve(workbench: WorkbenchClient, lifetime = new AbortController()) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082,
    register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { workbench, lifetime: lifetime.signal, ready: Promise.resolve() } as unknown as HttpHost)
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
  return { call, event }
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
    expect(calls.every(entry => new URL(entry.url).searchParams.get('summary') === '1')).toBe(true)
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
    expect(calls).toHaveLength(0)
    expect(await answer({ kind: 'question', outcome: 'canceled' })).toMatchObject({ status: 200,
      body: { ok: true, requestId: 'req-1', alreadyDecided: false } })
    expect(bodyOf(calls[0]!).outcome).toBe('cancelled')
    expect(await answer({ kind: 'question', outcome: 'accepted', answers: { q1: 'yes' } })).toMatchObject({ status: 200 })
    expect(await answer({ outcome: 'cancelled' })).toMatchObject({ status: 200 })
    // The answer relay is a page request: the same-origin header is required.
    expect(await call('POST', 'a2a/tasks/job-1/requests/req-1/answer', { kind: 'question', outcome: 'cancelled' },
      { 'x-orchestrator-request': undefined })).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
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
    const { event } = serve(client(stub))
    const streamed = await event('?originSessionId=s1&afterEventId=7&includeSnapshot=1', { 'last-event-id': '42' })
    await streamed.firstWrite
    expect(streamed.status()).toBe(200)
    expect(streamed.headers['content-type']).toBe('text/event-stream; charset=utf-8')
    expect(streamed.headers['cache-control']).toBe('no-cache, no-transform')
    expect(streamed.headers['x-accel-buffering']).toBe('no')
    expect(streamed.text()).toContain('data: {"ok":true}')
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/events?originSessionId=s1&afterEventId=7&includeSnapshot=1')
    expect(headersOf(calls[0]!)).toMatchObject({ accept: 'text/event-stream', 'last-event-id': '42' })
    // The page goes away: the upstream Workbench request must be cancelled, not left running.
    streamed.destroy()
    await within(aborted.promise, 'the upstream event request was not aborted')
    expect(calls[0]!.init.signal?.aborted).toBe(true)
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
