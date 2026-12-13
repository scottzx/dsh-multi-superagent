import { describe, expect, it } from 'vitest'
import { WORKSPACE_ARCHIVE_AFTER_MS, WorkbenchClient, WorkbenchHttpError,
  type WorkbenchClientOptions, type WorkspaceDecision } from '../src/app/workbench-client.ts'

type Call = { url: string; init: RequestInit }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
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
  baseUrl: 'http://gw.test:36814', fetch: stub, readConfig: false, env: {}, ...options,
})
const headersOf = (call: Call): Record<string, string> => (call.init.headers ?? {}) as Record<string, string>
const bodyOf = (call: Call): Record<string, unknown> => JSON.parse(String(call.init.body)) as Record<string, unknown>
const rejection = (run: Promise<unknown>): Promise<unknown> => run.catch((error: unknown) => error)

const activity = {
  deviceId: 'local',
  archiveAfterMs: WORKSPACE_ARCHIVE_AFTER_MS,
  items: [
    { key: 'local\u001f/repo/a', deviceId: 'local', cwd: '/repo/a', lastActivatedAt: '2026-12-01T00:00:00.000Z', archived: false },
    { key: 'local\u001f/repo/b', deviceId: 'local', cwd: '/repo/b', lastActivatedAt: null, archived: true },
  ],
}
const decision: WorkspaceDecision = {
  decisionId: 'wsd/1', deviceId: 'local', cwd: '/repo/a', key: 'local\u001f/repo/a', status: 'decided', choice: 'ignore',
  silenceUntil: '2026-12-13T00:00:00.000Z', note: 'later', createdAt: '2026-12-12T00:00:00.000Z',
  decidedAt: '2026-12-12T01:00:00.000Z', decidedBy: { kind: 'person', id: 'scott', via: 'relay' }, triggerJobIds: ['job-1', 'job-2'],
}

describe('WorkbenchClient workspace activity', () => {
  it('reads activity with repeated residentCwd, archiveAfterMs, and bearer auth only', async () => {
    const { stub, calls } = transport(() => json(200, activity))
    const view = await client(stub, { token: 'bearer-1', pageRelaySecret: 'relay-1' }).activity({
      residentCwds: ['/repo/a', '/repo/b'], archiveAfterMs: WORKSPACE_ARCHIVE_AFTER_MS,
    })
    expect(view).toEqual(activity)
    expect(calls[0]!.url).toBe(
      'http://gw.test:36814/workbench/activity?residentCwd=%2Frepo%2Fa&residentCwd=%2Frepo%2Fb&archiveAfterMs=2592000000')
    expect(calls[0]!.init.method).toBe('GET')
    expect(headersOf(calls[0]!)).toEqual({ accept: 'application/json', authorization: 'Bearer bearer-1' })
    expect(headersOf(calls[0]!).origin).toBeUndefined()
    expect(headersOf(calls[0]!)['x-workbench-page-relay']).toBeUndefined()
  })

  it('lists decisions with bearer auth and no query or relay header', async () => {
    const { stub, calls } = transport(() => json(200, { decisions: [decision] }))
    expect(await client(stub, { token: 'bearer-1', pageRelaySecret: 'relay-1' }).decisions()).toEqual({ decisions: [decision] })
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/activity/decisions')
    expect(calls[0]!.init.method).toBe('GET')
    expect(headersOf(calls[0]!)).toEqual({ accept: 'application/json', authorization: 'Bearer bearer-1' })
    expect(headersOf(calls[0]!).origin).toBeUndefined()
  })

  it('relays a decision with bearer, page relay, exact body, and no Origin', async () => {
    const { stub, calls } = transport(() => json(200, decision))
    const sent = await client(stub, { token: 'bearer-1', pageRelaySecret: 'relay-1' })
      .decideWorkspace('wsd/1', { choice: 'ignore', silenceMs: 60_000, note: ' later ' })
    expect(sent).toEqual(decision)
    expect(calls[0]!.url).toBe('http://gw.test:36814/workbench/activity/decisions/wsd%2F1')
    expect(calls[0]!.init.method).toBe('POST')
    expect(headersOf(calls[0]!)).toEqual({
      'content-type': 'application/json', authorization: 'Bearer bearer-1', 'x-workbench-page-relay': 'relay-1',
    })
    expect(headersOf(calls[0]!).origin).toBeUndefined()
    expect(bodyOf(calls[0]!)).toEqual({ choice: 'ignore', silenceMs: 60_000, note: 'later' })
  })

  it('sends promote without silenceMs, and refuses silence on a non-ignore choice before any fetch', async () => {
    const { stub, calls } = transport(() => json(200, { ...decision, choice: 'promote', silenceUntil: undefined, decidedBy: undefined }))
    await client(stub).decideWorkspace('wsd-2', { choice: 'promote', note: 'hire' })
    expect(bodyOf(calls[0]!)).toEqual({ choice: 'promote', note: 'hire' })
    expect(headersOf(calls[0]!)).toEqual({ 'content-type': 'application/json' })
    const refused = await rejection(client(stub).decideWorkspace('wsd-2', { choice: 'promote', silenceMs: 1000 }))
    expect(refused).toBeInstanceOf(WorkbenchHttpError)
    expect(refused).toMatchObject({ status: 400, code: 'silence_not_allowed' })
    expect(calls).toHaveLength(1)
  })

  it('refuses ignore without a positive silence, and keeps a different choice as 409', async () => {
    const { stub, calls } = transport(() => json(409, { error: 'Workspace decision already has a different choice' }))
    const missing = await rejection(client(stub).decideWorkspace('wsd-3', { choice: 'ignore' }))
    expect(missing).toBeInstanceOf(WorkbenchHttpError)
    expect(missing).toMatchObject({ status: 400, code: 'silence_required' })
    expect(calls).toHaveLength(0)
    const conflict = await rejection(client(stub).decideWorkspace('wsd-3', { choice: 'ignore', silenceMs: 1000 }))
    expect(conflict).toBeInstanceOf(WorkbenchHttpError)
    expect(conflict).toMatchObject({ status: 409, message: 'Workspace decision already has a different choice' })
    expect(calls).toHaveLength(1)
    expect(bodyOf(calls[0]!)).toEqual({ choice: 'ignore', silenceMs: 1000 })
  })
})
