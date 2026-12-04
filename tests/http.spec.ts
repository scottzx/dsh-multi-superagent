import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { Engine, ALL_HANDS_ID, MemoryRepositories, type Policy, type Superagent } from '../src/core/index.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Tailscale Serve HTTPS proxy requests to the loopback host are allowed when same-origin.
  expect(await post({ host: 'box.tail1234.ts.net:3082', origin: 'https://box.tail1234.ts.net:3082', 'x-forwarded-proto': 'https' })).toMatchObject({ status: 200 })
  expect(await post({ host: 'box.tail1234.ts.net:3082', origin: 'https://evil.example', 'x-forwarded-proto': 'https' })).toMatchObject({ status: 403 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

/** A team of one lead, one specialist and the person, with one message already said. */
function chatRuntime() {
  const messages = [{ id: 'm1', teamId: 't1', from: 'me', text: 'hello', at: '2026-09-23T00:01:00Z', kind: 'discussion' }]
  const said: unknown[] = []
  const paused: unknown[] = []
  const owners: unknown[] = []
  const runtime = {
    store: { team: {
      teams: { get: (id: string) => id === 't1' ? { id: 't1', name: 'T1', kind: 'group', memberIds: ['me', 'lead', 'a'], leadId: 'lead', createdAt: '' } : undefined },
      superagents: { get: (id: string) => ({ me: { id: 'me', name: 'You', role: 'human' }, lead: { id: 'lead', name: 'Lead', role: 'specialist' },
        a: { id: 'a', name: 'A', role: 'specialist' } })[id] },
      messages: { list: () => messages },
      tasks: { list: () => [] },
      inbox: { list: (botId: string) => botId === 'a' ? [{ botId: 'a', messageId: 'm1', teamId: 't1', at: '', state: 'pending' }] : [] },
    } },
    engine: {
      team: (id: string) => id === 't1' ? { id: 't1', kind: 'group', paused: paused.length ? { at: '', reason: 'manual' } : undefined } : undefined,
      sendTeamMessage: (teamId: string, from: string, text: string, kind: string, options: { mentions?: string[] }) => {
        said.push({ teamId, from, text, kind, options })
        const message = { id: 'm2', teamId, from, text, at: '2026-09-23T00:02:00Z', kind, mentions: options.mentions }
        messages.push(message as never)
        return message
      },
      pauseTeam: (id: string) => paused.push(id),
      resumeTeam: (id: string) => paused.pop(),
      addTeam: (team: { name: string }) => ({ id: `team-${team.name}` }),
      setTeamOwner: (id: string, ownerId: string) => { owners.push({ id, ownerId }); return { leadId: ownerId } },
    },
  }
  return { call: serve(runtime as never), said, paused, owners }
}

it('lets the person speak in a group and wakes only the superagents it names', async () => {
  const { call, said } = chatRuntime()
  const answer = await call('POST', 'teams/t1/message', { text: 'what do you think', at: ['a'] })
  expect(answer.status).toBe(200)
  expect(answer.body.woke).toEqual(['a'])
  expect(said[0]).toMatchObject({ from: 'me', text: 'what do you think', options: { mentions: ['a'] } })
  // Naming nobody wakes nobody: the line is recorded and starts no turn.
  const quiet = await call('POST', 'teams/t1/message', { text: 'just noting this' })
  expect(quiet.body.woke).toEqual([])
  expect(await call('POST', 'teams/t1/message', { text: 'hi', at: ['a', 'b', 'c', 'd', 'e', 'f'] })).toMatchObject({ status: 400 })
})

it('pulls only the messages after a point, so a chat asks for what it lacks', async () => {
  const { call } = chatRuntime()
  const all = await call('GET', 'teams/t1/messages')
  expect((all.body.messages as unknown[]).length).toBe(1)
  const after = await call('GET', 'teams/t1/messages?after=2026-09-23T00:01:30Z')
  expect(after.body.messages).toEqual([])
  expect(await call('GET', 'teams/nope/messages')).toMatchObject({ status: 404 })
})

it('pauses and resumes a group from the panel', async () => {
  const { call, paused } = chatRuntime()
  expect(await call('POST', 'teams/t1/pause', { paused: true })).toMatchObject({ status: 200, body: { paused: true } })
  expect(paused).toEqual(['t1'])
  expect(await call('POST', 'teams/t1/pause', { paused: false })).toMatchObject({ status: 200, body: { paused: false } })
})

it('changes a group owner through POST teams/:id/owner', async () => {
  const { call, owners } = chatRuntime()
  expect(await call('POST', 'teams/t1/owner', { owner_id: 'a' })).toMatchObject({ status: 200, body: { owner_id: 'a' } })
  expect(owners).toEqual([{ id: 't1', ownerId: 'a' }])
  expect(await call('POST', 'teams/t1/owner', { owner_id: '' })).toMatchObject({ status: 400 })
})

it('delivers Channel 2 webhooks direct-session-first at POST events/notify and supports specialist-only observer groups', async () => {
  const repo = new MemoryRepositories()
  const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
    revalidate: () => true, admitsInferred: () => false })
  const woke: string[] = []
  const ensured: string[] = []
  const sessionPrompts: Array<{ sessionId: string; requestId: string; text: string; mode: unknown }> = []
  const deliveredKeys = new Set<string>()
  const engine = new Engine({
    repo,
    scope: { scope: () => ({ listened: true, observed: false }) },
    policy,
    assessor: { request: () => {}, release: () => {} },
    executor: { start: () => {}, deliver: () => {}, stop: () => {} },
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    superagent: { start: () => {}, deliver: () => {}, stop: () => {}, wake: id => { woke.push(id) } },
  })
  engine.ensureHuman()
  engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  engine.addSuperagent({ id: 'notes', name: 'Notes', role: 'specialist', createdAt: '' })
  engine.addTeam({ id: 'audio-room', name: 'Audio', kind: 'group', memberIds: ['lead', 'notes'], leadId: 'lead', createdAt: '' })

  const call = serve({
    store: { team: repo.team } as never,
    engine: engine as never,
    sessions: {
      delivery: async () => 'injected',
      holds: async (sessionId: string, requestId: string) => deliveredKeys.has(`${sessionId}:${requestId}`),
      prompt: async (sessionId: string, requestId: string, text: string, mode: unknown) => {
        deliveredKeys.add(`${sessionId}:${requestId}`)
        sessionPrompts.push({ sessionId, requestId, text, mode })
      },
      promptedId: (requestId: string) => `dsh-superagent:${requestId}`,
    } as never,
    ensureSuperagentSession: async (superagent: { id: string }) => { ensured.push(superagent.id) },
  })

  // Validation error on empty fields or >5 mentions.
  expect(await call('POST', 'events/notify', { source: '', event_id: 'e1', summary: 'x' })).toMatchObject({ status: 400 })
  expect(await call('POST', 'events/notify', { source: 'rec', event_id: 'e1', summary: 'x', at: ['a', 'b', 'c', 'd', 'e', 'f'] }))
    .toMatchObject({ status: 400 })

  // Strict unknown team with fallback=false returns 404.
  expect(await call('POST', 'events/notify', { source: 'rec', event_id: 'e-miss', team_id: 'nope', summary: 'x', fallback: false }))
    .toMatchObject({ status: 404, body: { code: 'unknownTeam' } })

  // Priority 1: single target defaults to native 1:1 DSH Session (`superagent-notes`), never creating a 2-person team.
  const teamCountBefore = engine.openTeams().length
  const first = await call('POST', 'events/notify', {
    source: 'recording',
    event_id: 'rec-http-1',
    event_type: 'recording.completed',
    summary: 'Audio file transcribed.',
    at: ['notes'],
  })
  expect(first).toMatchObject({
    status: 200,
    body: { deduped: false, channel: 'direct', routed: 'direct', session_id: 'superagent-notes', woke: ['notes'] },
  })
  expect(first.body.team_id).toBeUndefined()
  expect(engine.openTeams()).toHaveLength(teamCountBefore)
  expect(ensured).toEqual(['notes'])
  expect(sessionPrompts).toHaveLength(1)
  expect(sessionPrompts[0]!.sessionId).toBe('superagent-notes')
  expect(JSON.parse(sessionPrompts[0]!.text)).toMatchObject({ kind: 'direct_event', source: 'recording', event_id: 'rec-http-1' })

  // Idempotent replay on native session delivery via sessions.holds.
  const second = await call('POST', 'events/notify', {
    source: 'recording',
    event_id: 'rec-http-1',
    event_type: 'recording.completed',
    summary: 'Audio file transcribed.',
    at: ['notes'],
  })
  expect(second).toMatchObject({
    status: 200,
    body: { deduped: true, channel: 'direct', routed: 'direct', session_id: 'superagent-notes', woke: [] },
  })
  expect(sessionPrompts).toHaveLength(1)

  // Priority 2: explicit group mode or multi-target routes to the matching project group.
  const groupHit = await call('POST', 'events/notify', {
    source: 'recording',
    event_id: 'rec-http-group',
    mode: 'group',
    summary: 'Post summary into audio-room.',
    at: ['notes'],
  })
  expect(groupHit).toMatchObject({ status: 200, body: { deduped: false, channel: 'group', routed: 'direct', team_id: 'audio-room', woke: ['notes'] } })
  expect(woke).toEqual(['notes'])

  // Priority 3: missing explicit team with default fallback routes to all-hands.
  const fb = await call('POST', 'events/notify', {
    source: 'recording',
    event_id: 'rec-http-fb',
    team_id: 'deleted-team',
    summary: 'Route to all-hands',
    at: ['lead'],
  })
  expect(fb).toMatchObject({ status: 200, body: { deduped: false, channel: 'group', routed: 'fallback', team_id: ALL_HANDS_ID, woke: ['lead'] } })

  // Specialist-only observer group via POST teams with include_humans=false.
  const obs = await call('POST', 'teams', {
    name: 'Specialist Sync',
    kind: 'group',
    member_ids: ['lead', 'notes'],
    lead_id: 'lead',
    include_humans: false,
  })
  expect(obs.status).toBe(200)
  const obsId = obs.body.team_id as string
  expect(engine.team(obsId)?.memberIds).toEqual(['lead', 'notes'])
  expect(engine.team(obsId)?.observerOnly).toBe(true)
  expect(await call('POST', `teams/${obsId}/message`, { text: 'observer message' }))
    .toMatchObject({ status: 400, body: { code: 'notAMember' } })
})

it('serves specialist 1:1 direct session messages and rejects unknown or human targets', async () => {
  const calls: unknown[] = []
  const call = serve({
    store: {
      team: {
        superagents: {
          get: (id: string) => ({
            me: { id: 'me', name: 'You', role: 'human' },
            alice: { id: 'alice', name: 'Alice', role: 'specialist' },
          })[id],
        },
      },
    },
    sessions: {
      status: () => ({ revision: 1, sessions: [], notificationPending: false }),
      notify: () => {},
      delivery: async () => 'injected',
      readMessages: async (sessionId: string, options?: { after?: string; limit?: number }) => {
        calls.push({ sessionId, options })
        return {
          status: 'idle' as const,
          messages: [
            { seq: 1, id: 'u1', role: 'user' as const, text: 'hello alice', at: '2026-11-24T04:00:00.000Z', source: 'dsh-superagent' },
            { seq: 2, id: 'a1', role: 'assistant' as const, text: 'hi there', at: '2026-11-24T04:00:05.000Z' },
          ],
        }
      },
    },
  })

  expect(await call('GET', 'superagents/missing/messages')).toEqual({ status: 404, body: { error: 'Superagent not found' } })
  expect(await call('GET', 'superagents/me/messages')).toEqual({ status: 400, body: { error: 'Human has no direct agent session' } })

  const ok = await call('GET', 'superagents/alice/messages?after=2026-11-24T03:00:00.000Z&limit=25')
  expect(ok.status).toBe(200)
  expect(ok.body).toEqual({
    superagentId: 'alice',
    sessionId: 'superagent-alice',
    status: 'idle',
    messages: [
      { seq: 1, id: 'u1', role: 'user', text: 'hello alice', at: '2026-11-24T04:00:00.000Z', source: 'dsh-superagent' },
      { seq: 2, id: 'a1', role: 'assistant', text: 'hi there', at: '2026-11-24T04:00:05.000Z' },
    ],
  })
  expect(calls).toEqual([{ sessionId: 'superagent-alice', options: { after: '2026-11-24T03:00:00.000Z', limit: 25 } }])
})

it('archives a ticket in the sidebar list without ending it, and stores companion role ids', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-http-'))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  const at = '2026-09-23T00:00:00.000Z'
  store.tickets.save({ id: 't1', title: 't1', decisionId: '', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'listed' }, actor: { source: 'team', id: 'pm' }, scope: '' },
    origin: { triggerId: '', triggerIds: [] }, inputs: [], assignments: [] })
  const companions: string[] = []
  const call = serve({
    store,
    engine: {
      addSuperagent: (value: Superagent) => { const next = { ...value, createdAt: at }; store.team.superagents.save(next); return next },
      updateSuperagent: (id: string, change: { name?: string; acpRoleId?: string | null; companionRoleId?: string | null }) => {
        const current = store.team.superagents.get(id)!
        const next = { ...current }
        if (change.name !== undefined) next.name = change.name
        if (change.acpRoleId === null) delete next.acpRoleId
        else if (change.acpRoleId !== undefined) next.acpRoleId = change.acpRoleId
        if (change.companionRoleId === null) delete next.companionRoleId
        else if (change.companionRoleId !== undefined) next.companionRoleId = change.companionRoleId
        store.team.superagents.save(next)
        return next
      },
    },
    ensureSuperagentSession: async () => {},
    ensureCompanionSession: async (superagent: Superagent) => { companions.push(`${superagent.id}:${superagent.companionRoleId}`) },
  })
  expect(await call('POST', 'tickets/missing/archive', { archived: true })).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('POST', 'tickets/t1/archive', { archived: true })).toEqual({ status: 200, body: { ticketId: 't1', archived: true } })
  expect(store.get(KV.ui.archivedWorkers)).toEqual(['t1'])
  expect(store.tickets.get('t1')?.ended).toBeUndefined()
  expect(await call('POST', 'tickets/t1/archive', { archived: false })).toEqual({ status: 200, body: { ticketId: 't1', archived: false } })
  expect(store.get(KV.ui.archivedWorkers)).toEqual([])
  expect(await call('POST', 'superagents', { id: 'companion-pm', name: 'Nope' })).toMatchObject({ status: 400, body: { code: 'companionIdReserved' } })
  expect(store.team.superagents.get('companion-pm')).toBeUndefined()
  expect(await call('POST', 'superagents', { id: 'pm', name: 'PM', acpRoleId: 'builder', companionRoleId: 'norms' })).toMatchObject({ status: 200, body: { id: 'pm' } })
  expect(store.team.superagents.get('pm')).toMatchObject({ acpRoleId: 'builder', companionRoleId: 'norms' })
  expect(companions).toEqual(['pm:norms'])
  expect(await call('POST', 'superagents/pm', { companionRoleId: null })).toMatchObject({ status: 200 })
  expect(store.team.superagents.get('pm')?.companionRoleId).toBeUndefined()
  expect(store.team.superagents.get('pm')?.acpRoleId).toBe('builder')
  expect(companions).toEqual(['pm:norms'])
  store.close()
  rmSync(directory, { recursive: true, force: true })
})

it('waits for startup before serving /orchestrator/mcp, and never hangs when startup failed', async () => {
  /** Mount the prefix route over a host whose `ready` is read fresh, as the Runtime's is. */
  function mounted(ready: () => Promise<void>) {
    let handler: Handler = async () => {}
    const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
    const served: string[] = []
    registerHttp(ctx as never, { get ready() { return ready() },
      acpMcp: async () => { served.push('mcp') } } as unknown as HttpHost)
    const call = () => handler({ method: 'POST', url: '/orchestrator/mcp', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead: () => {}, end: () => {} })
    return { served, call }
  }
  // A request that arrives mid-startup is held until startup finishes, then reaches the endpoint.
  const startup = Promise.withResolvers<void>()
  const pending = mounted(() => startup.promise)
  const answered = pending.call()
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(pending.served).toEqual([])
  startup.resolve()
  await answered
  expect(pending.served).toEqual(['mcp'])
  // A startup that failed must not leave the endpoint hanging: the endpoint answers on its own fence.
  const failed = mounted(() => Promise.reject(new Error('setup failed')))
  await failed.call()
  expect(failed.served).toEqual(['mcp'])
})
