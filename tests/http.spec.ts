import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { Engine, ALL_HANDS_ID, MemoryRepositories, UserError, type Policy, type Superagent } from '../src/core/index.ts'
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

/** A team of one lead, one specialist and the person, with one room message already said. */
function chatRuntime() {
  const team = { id: 't1', name: 'T1', kind: 'group', memberIds: ['me', 'lead', 'a'], leadId: 'lead', createdAt: '', roomId: 'r1' }
  const roomMessages = [{ seq: 1, messageId: 'm1', fromSessionId: 'person-seat', fromHost: 'dsh-superagent', text: 'hello',
    mentions: [], createdAt: '2026-09-23T00:01:00Z', authorKind: 'person', wake: 'delivered' }]
  const said: unknown[] = []
  const owners: unknown[] = []
  const runtime = {
    personSeatSessionId: 'person-seat',
    store: { team: {
      teams: { get: (id: string) => id === 't1' ? team : undefined, list: () => [team] },
      superagents: { get: (id: string) => ({ me: { id: 'me', name: 'You', role: 'human' }, lead: { id: 'lead', name: 'Lead', role: 'specialist' },
        a: { id: 'a', name: 'A', role: 'specialist' } })[id] },
      tasks: { list: () => [] },
    }, tickets: { list: () => [] }, get: () => undefined },
    engine: {
      team: (id: string) => id === 't1' ? team : undefined,
      addTeam: (value: { name: string }) => ({ id: `team-${value.name}`, roomId: 'r1' }),
      setTeamOwner: (id: string, ownerId: string) => { owners.push({ id, ownerId }); return { leadId: ownerId } },
    },
    rooms: {
      ensure: async (value: typeof team) => value,
      postPerson: async (teamId: string, text: string, messageId?: string) => {
        said.push({ teamId, text, messageId })
        return { ...roomMessages[0]!, seq: 2, messageId: messageId ?? 'm2', text }
      },
      historyForViewer: async () => ({ roomId: 'r1', messages: roomMessages }),
    },
  }
  return { call: serve(runtime as never), said, owners }
}

it('lets the person speak through the room and keeps the legacy response envelope', async () => {
  const { call, said } = chatRuntime()
  const answer = await call('POST', 'teams/t1/message', { text: 'what do you think', at: ['a'] })
  expect(answer.status).toBe(200)
  expect(answer.body).toEqual({ message_id: (said[0] as { messageId: string }).messageId, woke: ['a'] })
  expect(said[0]).toEqual({ teamId: 't1', text: 'what do you think @superagent-a', messageId: expect.any(String) })
  // Naming nobody still records a discussion line; room wake delivery is owned by Workbench SSE.
  const quiet = await call('POST', 'teams/t1/message', { text: 'just noting this' })
  expect(quiet.body.woke).toEqual([])
  await call('POST', 'teams/t1/message', { text: '@superagent-a already named', at: ['a', 'a'] })
  expect(said[2]).toEqual({ teamId: 't1', text: '@superagent-a already named', messageId: expect.any(String) })
  expect((said[0] as { messageId: string }).messageId).toMatch(/^[0-9a-f-]{36}$/)
  const tracked = await call('POST', 'teams/t1/message', { text: 'tracked', messageId: 'client-msg-1' })
  expect(tracked).toMatchObject({ status: 200, body: { message_id: 'client-msg-1', woke: [] } })
  expect(said[3]).toEqual({ teamId: 't1', text: 'tracked', messageId: 'client-msg-1' })
  expect(await call('POST', 'teams/t1/message', { text: 'hi', messageId: ' ' })).toMatchObject({ status: 400 })
  expect(await call('POST', 'teams/t1/message', { text: 'hi', at: ['a', 'b', 'c', 'd', 'e', 'f'] })).toMatchObject({ status: 400 })
})

it('pulls only the room messages after a point, mapped to the legacy team transcript', async () => {
  const { call } = chatRuntime()
  const all = await call('GET', 'teams/t1/messages')
  expect(all.body.messages).toEqual([{ id: 'm1', from: 'me', fromName: 'You', text: 'hello',
    at: '2026-09-23T00:01:00Z', kind: 'discussion' }])
  const after = await call('GET', 'teams/t1/messages?after=2026-09-23T00:01:30Z')
  expect(after.body.messages).toEqual([])
  expect(await call('GET', 'teams/nope/messages')).toMatchObject({ status: 404 })
})

it('rejects pause as unsupported for room conversations', async () => {
  const { call } = chatRuntime()
  expect(await call('POST', 'teams/t1/pause', { paused: true })).toMatchObject({ status: 410 })
  expect(await call('POST', 'teams/t1/pause', { paused: false })).toMatchObject({ status: 410 })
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
  const ensured: string[] = []
  const sessionPrompts: Array<{ sessionId: string; requestId: string; text: string; mode: unknown }> = []
  const deliveredKeys = new Set<string>()
  const roomPosts: Array<{ teamId: string; sessionId: string; text: string; messageId?: string }> = []
  const roomEnsured: string[] = []
  const engine = new Engine({
    repo,
    scope: { scope: () => ({ listened: true, observed: false }) },
    policy,
    assessor: { request: () => {}, release: () => {} },
    executor: { start: () => {}, deliver: () => {}, stop: () => {} },
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
  })
  engine.ensureHuman()
  engine.addSuperagent({ id: 'lead', name: 'Lead', role: 'specialist', createdAt: '' })
  engine.addSuperagent({ id: 'notes', name: 'Notes', role: 'specialist', createdAt: '' })
  engine.addTeam({ id: 'audio-room', name: 'Audio', kind: 'group', memberIds: ['lead', 'notes'], leadId: 'lead', createdAt: '' })

  const call = serve({
    store: { team: repo.team } as never,
    engine: engine as never,
    personSeatSessionId: 'person-seat',
    rooms: {
      ensure: async (team: { id: string }) => { roomEnsured.push(team.id); return team },
      postMember: async (teamId: string, sessionId: string, text: string, messageId?: string) => {
        roomPosts.push({ teamId, sessionId, text, messageId })
        return { seq: 1, messageId: messageId ?? `room-${teamId}`, roomId: `room-${teamId}`, fromSessionId: sessionId,
          fromHost: 'dsh-superagent', text, mentions: [], createdAt: '2026-09-23T00:00:00Z', authorKind: 'agent',
          wake: 'none', replayed: false }
      },
      postPerson: async (teamId: string, text: string) => {
        if (engine.team(teamId)?.observerOnly) throw new UserError('notAMember', { member: 'me' })
        return { seq: 1, messageId: `room-${teamId}`, roomId: `room-${teamId}`, fromSessionId: 'person-seat',
          fromHost: 'dsh-superagent', text, mentions: [], createdAt: '2026-09-23T00:00:00Z', authorKind: 'person',
          wake: 'none', replayed: false }
      },
    } as never,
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
  expect(roomPosts).toHaveLength(1)
  expect(roomPosts[0]).toMatchObject({ teamId: 'audio-room', sessionId: 'person-seat',
    text: '[recording:rec-http-group] Post summary into audio-room. @superagent-notes', messageId: expect.any(String) })
  expect(repo.team).not.toHaveProperty('messages')
  expect(repo.team).not.toHaveProperty('inbox')

  // Priority 3: missing explicit team with default fallback routes to all-hands, again only in its room.
  const fb = await call('POST', 'events/notify', {
    source: 'recording',
    event_id: 'rec-http-fb',
    team_id: 'deleted-team',
    summary: 'Route to all-hands',
    at: ['lead'],
  })
  expect(fb).toMatchObject({ status: 200, body: { deduped: false, channel: 'group', routed: 'fallback', team_id: ALL_HANDS_ID, woke: ['lead'] } })
  expect(roomPosts[1]).toMatchObject({ teamId: ALL_HANDS_ID, sessionId: 'person-seat',
    text: '[recording:rec-http-fb] Route to all-hands @superagent-lead' })
  expect(repo.team).not.toHaveProperty('messages')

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
  expect(roomEnsured).toContain(obsId)
  expect(await call('POST', `teams/${obsId}/message`, { text: 'observer message' }))
    .toMatchObject({ status: 400, body: { code: 'notAMember' } })
  // Observer-only rooms have no person seat. The first bot posts, valid ats become @sessionId, and unknown ats are dropped.
  const obsEvent = await call('POST', 'events/notify', {
    source: 'recording', event_id: 'rec-http-obs', team_id: obsId, summary: 'Specialist only', at: ['notes', 'me', 'ghost'],
  })
  expect(obsEvent).toMatchObject({ status: 200, body: { deduped: false, channel: 'group', routed: 'direct', team_id: obsId, woke: ['notes'] } })
  expect(roomPosts.at(-1)).toMatchObject({ teamId: obsId, sessionId: 'superagent-lead',
    text: '[external event] [recording:rec-http-obs] Specialist only @superagent-notes' })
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
  expect(companions).toEqual([])
  expect(await call('POST', 'superagents/pm', { companionRoleId: null })).toMatchObject({ status: 200 })
  expect(store.team.superagents.get('pm')?.companionRoleId).toBeUndefined()
  expect(store.team.superagents.get('pm')?.acpRoleId).toBe('builder')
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

it('registers /orchestrator with anonymous webServer auth and fails closed when port is unbound', async () => {
  let registered: { kind: string; path: string; auth?: unknown; handler: Handler } | undefined
  const ctx = {
    webServer: {
      host: '127.0.0.1',
      port: undefined as number | undefined,
      register: (route: { kind: string; path: string; auth?: unknown; handler: Handler }) => { registered = route; return () => {} },
    },
  }
  registerHttp(ctx as never, { ready: Promise.resolve() } as unknown as HttpHost)
  expect(registered).toMatchObject({ kind: 'prefix', path: '/orchestrator', auth: 'anonymous' })
  let status = 0, body = ''
  await registered!.handler(
    { method: 'GET', url: '/orchestrator/api/state', headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' } },
    { writeHead: (code: number) => { status = code }, end: (data?: string) => { body = data ?? '' } },
  )
  expect(status).toBe(503)
  expect(JSON.parse(body)).toMatchObject({ error: expect.stringMatching(/port/i) })
})

it('serves GET JSON with ETag/304 conditional revalidation and br/gzip compression above threshold', async () => {
  let payload: Record<string, unknown> = { ok: true, count: 1 }
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, {
    ready: Promise.resolve(),
    workspaceRoster: { list: () => payload },
    sessions: { delivery: async () => 'injected' },
    engine: { unsubscribe: () => true },
  } as unknown as HttpHost)
  const rawCall = async (method: string, path: string, headers: Headers = {}) => {
    let status = 0
    let resHeaders: Record<string, string> = {}
    let data: Buffer | string | undefined
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers })
      .filter(([, value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() {} }
    await handler(req, {
      writeHead: (code: number, h: Record<string, string> = {}) => { status = code; resHeaders = h },
      end: (chunk?: Buffer | string) => { data = chunk },
    })
    return { status, headers: resHeaders, data }
  }

  // Small GET (< 1024 B): emits ETag, cache-control: no-cache, vary: accept-encoding, and stays uncompressed.
  const first = await rawCall('GET', 'workspace-roster', { 'accept-encoding': 'gzip, deflate, br' })
  expect(first.status).toBe(200)
  expect(first.headers['cache-control']).toBe('no-cache')
  expect(first.headers.vary).toBe('accept-encoding')
  expect(first.headers['content-encoding']).toBeUndefined()
  expect(first.headers.etag).toMatch(/^W\/"[0-9a-f]{16}"$/)
  expect(JSON.parse(String(first.data))).toEqual({ ok: true, count: 1 })

  // Matching If-None-Match (exact, strong-equivalent, and comma-separated list) returns 304 with empty body.
  const etag = first.headers.etag!
  for (const inm of [etag, etag.slice(2), `W/"0000000000000000", ${etag}`]) {
    const notModified = await rawCall('GET', 'workspace-roster', { 'if-none-match': inm, 'accept-encoding': 'gzip, br' })
    expect(notModified.status).toBe(304)
    expect(notModified.headers.etag).toBe(etag)
    expect(notModified.headers['cache-control']).toBe('no-cache')
    expect(notModified.headers.vary).toBe('accept-encoding')
    expect(notModified.data).toBeUndefined()
  }

  // Changed payload invalidates ETag and returns 200 with a new ETag.
  payload = { ok: true, count: 2, notes: 'x'.repeat(2048) }
  const updated = await rawCall('GET', 'workspace-roster', { 'if-none-match': etag })
  expect(updated.status).toBe(200)
  expect(updated.headers.etag).not.toBe(etag)
  expect(updated.headers['content-encoding']).toBeUndefined()
  expect(JSON.parse(String(updated.data))).toEqual(payload)

  // Large payload (>= 1024 B) compresses with br when br is accepted, and gzip when only gzip is accepted (or br;q=0).
  const brRes = await rawCall('GET', 'workspace-roster', { 'accept-encoding': 'gzip, br' })
  expect(brRes.status).toBe(200)
  expect(brRes.headers['content-encoding']).toBe('br')
  expect(Buffer.isBuffer(brRes.data)).toBe(true)
  expect((brRes.data as Buffer).length).toBeLessThan(200)
  expect(JSON.parse(brotliDecompressSync(brRes.data as Buffer).toString('utf8'))).toEqual(payload)

  const gzRes = await rawCall('GET', 'workspace-roster', { 'accept-encoding': 'gzip' })
  expect(gzRes.status).toBe(200)
  expect(gzRes.headers['content-encoding']).toBe('gzip')
  expect(JSON.parse(gunzipSync(gzRes.data as Buffer).toString('utf8'))).toEqual(payload)

  const gzFallback = await rawCall('GET', 'workspace-roster', { 'accept-encoding': 'br;q=0, gzip;q=0.8' })
  expect(gzFallback.status).toBe(200)
  expect(gzFallback.headers['content-encoding']).toBe('gzip')

  const rejectedEnc = await rawCall('GET', 'workspace-roster', { 'accept-encoding': 'br;q=0, gzip;q=0' })
  expect(rejectedEnc.status).toBe(200)
  expect(rejectedEnc.headers['content-encoding']).toBeUndefined()

  // Non-GET and error responses stay uncached (`no-store`) and without ETag.
  const postRes = await rawCall('POST', 'threads/github%3A1/unsubscribe', { 'accept-encoding': 'gzip, br' })
  expect(postRes.status).toBe(200)
  expect(postRes.headers['cache-control']).toBe('no-store')
  expect(postRes.headers.etag).toBeUndefined()

  const missRes = await rawCall('GET', 'unknown/route', { 'accept-encoding': 'gzip, br' })
  expect(missRes.status).toBe(404)
  expect(missRes.headers['cache-control']).toBe('no-store')
  expect(missRes.headers.etag).toBeUndefined()
})

it('serves GET a2a/tasks with ETag/304 conditional revalidation, deterministic order, and compact list summaries', async () => {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  const longSummary = 'S'.repeat(500)
  let taskVersion = 1
  registerHttp(ctx as never, {
    ready: Promise.resolve(),
    lifetime: new AbortController().signal,
    workbench: {
      listTasks: async ({ originSessionId }: { originSessionId?: string }) => ({
        tasks: originSessionId === 's1'
          ? [{ jobId: 'job-b', originSessionId: 's1', updatedAt: '2026-12-15T10:00:00Z', resultSummary: longSummary }]
          : [{ jobId: 'job-a', originSessionId: 's2', updatedAt: '2026-12-15T10:00:00Z', resultSummary: `v${taskVersion}` }],
        total: 1,
      }),
    },
  } as unknown as HttpHost)
  const rawCall = async (path: string, headers: Headers = {}) => {
    let status = 0
    let resHeaders: Record<string, string> = {}
    let data: Buffer | string | undefined
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers })
      .filter(([, value]) => value !== undefined))
    const req = { method: 'GET', url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() {} }
    await handler(req, {
      writeHead: (code: number, h: Record<string, string> = {}) => { status = code; resHeaders = h },
      end: (chunk?: Buffer | string) => { data = chunk },
    })
    return { status, headers: resHeaders, data }
  }

  const first = await rawCall('a2a/tasks?originSessionIds=s1,s2', { 'accept-encoding': 'gzip, br' })
  expect(first.status).toBe(200)
  expect(first.headers.etag).toMatch(/^W\/"[0-9a-f]{16}"$/)
  expect(first.headers['cache-control']).toBe('no-cache')
  const body = JSON.parse(String(first.data)) as { tasks: { jobId: string; resultSummary?: string }[]; total: number }
  expect(body.total).toBe(2)
  // Equal updatedAt timestamps sort deterministically by jobId, and oversized list summaries are clipped to 240 chars.
  expect(body.tasks.map(t => t.jobId)).toEqual(['job-a', 'job-b'])
  expect(body.tasks[1]!.resultSummary!.length).toBe(240)
  expect(body.tasks[1]!.resultSummary!.endsWith('…')).toBe(true)

  // Matching If-None-Match returns 304 Not Modified with empty body.
  const cached = await rawCall('a2a/tasks?originSessionIds=s1,s2', { 'if-none-match': first.headers.etag! })
  expect(cached.status).toBe(304)
  expect(cached.headers.etag).toBe(first.headers.etag)
  expect(cached.data).toBeUndefined()

  // Changing a task invalidates the ETag and returns 200 with a fresh ETag.
  taskVersion = 2
  const refreshed = await rawCall('a2a/tasks?originSessionIds=s1,s2', { 'if-none-match': first.headers.etag! })
  expect(refreshed.status).toBe(200)
  expect(refreshed.headers.etag).not.toBe(first.headers.etag)
})

it('accepts same-origin POST /orchestrator/api/client-diagnostics with 204 and rejects invalid or oversized payloads', async () => {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve() } as unknown as HttpHost)
  const rawPost = async (body: unknown, headers: Headers = {}, method = 'POST') => {
    let status = 0
    let data: string | undefined
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers })
      .filter(([, value]) => value !== undefined))
    const req = { method, url: '/orchestrator/api/client-diagnostics', headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (chunk?: string) => { data = chunk } })
    return { status, body: data ? JSON.parse(data) as Record<string, unknown> : undefined }
  }

  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const ok = await rawPost({
      event: 'roster-boundary-error',
      slot: 'sidebar.workspaces',
      message: 'boom',
      stack: 'Error: boom\n  at Roster',
      occupants: [{ registrant: 'ui-workspace', priority: 0, active: true }],
      userAgent: 'Mozilla/5.0 iPhone',
    })
    expect(ok).toEqual({ status: 204, body: undefined })
    expect(warnSpy).toHaveBeenCalledTimes(1)
    expect(warnSpy.mock.calls[0]?.[0]).toBe('[dsh-superagent:client-diag]')
    expect(JSON.parse(String(warnSpy.mock.calls[0]?.[1]))).toMatchObject({
      event: 'roster-boundary-error',
      slot: 'sidebar.workspaces',
      message: 'boom',
    })

    // Rejects cross-origin / missing custom header with 403.
    expect(await rawPost({ event: 'x' }, { 'x-orchestrator-request': undefined })).toMatchObject({ status: 403 })
    expect(await rawPost({ event: 'x' }, { origin: 'http://evil.example' })).toMatchObject({ status: 403 })

    // Rejects non-POST with 405.
    expect(await rawPost(undefined, {}, 'GET')).toMatchObject({ status: 405 })

    // Rejects invalid JSON and invalid schema payloads with 400.
    expect(await rawPost('not-json')).toMatchObject({ status: 400 })
    expect(await rawPost({})).toMatchObject({ status: 400 })
    expect(await rawPost({ event: '' })).toMatchObject({ status: 400 })
    expect(await rawPost({ event: 123 })).toMatchObject({ status: 400 })

    // Rejects oversized payloads (> 4096 bytes) with 400.
    expect(await rawPost({ event: 'oversized', stack: 'x'.repeat(5000) })).toEqual({
      status: 400,
      body: { error: 'Request exceeds 4096 bytes' },
    })
  } finally {
    warnSpy.mockRestore()
  }
})

it('projects canceled failed and input_required A2A tasks as canceled and clears dismissal on continue or newer updatedAt', async () => {
  const kv = new Map<string, unknown>()
  const store = {
    get: (key: string) => kv.get(key),
    set: (key: string, value: unknown) => { kv.set(key, value) },
  }
  let upstreamTasks: Record<string, Record<string, unknown>> = {
    'job-fail': {
      jobId: 'job-fail',
      originSessionId: 's1',
      executionStatus: 'failed',
      updatedAt: '2026-12-23T10:00:00Z',
    },
    'job-input': {
      jobId: 'job-input',
      originSessionId: 's1',
      executionStatus: 'input_required',
      pendingProcessRequestCount: 2,
      pendingApprovalId: 'appr-1',
      updatedAt: '2026-12-23T10:01:00Z',
    },
    'job-done': {
      jobId: 'job-done',
      originSessionId: 's1',
      executionStatus: 'completed',
      updatedAt: '2026-12-23T10:02:00Z',
    },
  }
  const call = serve({
    store,
    lifetime: new AbortController().signal,
    workbench: {
      listTasks: async () => ({ tasks: Object.values(upstreamTasks), total: Object.keys(upstreamTasks).length }),
      getTask: async (jobId: string) => upstreamTasks[jobId],
      continueTask: async (jobId: string) => {
        upstreamTasks[jobId] = { ...upstreamTasks[jobId], executionStatus: 'working' }
        return upstreamTasks[jobId]
      },
    },
  })

  // Cancel failed, input_required, and completed tasks.
  expect(await call('POST', 'a2a/tasks/job-fail/cancel', { updatedAt: '2026-12-23T10:00:00Z' }))
    .toEqual({ status: 200, body: { ok: true, jobId: 'job-fail', dismissed: true } })
  expect(await call('POST', 'a2a/tasks/job-input/cancel', { updatedAt: '2026-12-23T10:01:00Z' }))
    .toEqual({ status: 200, body: { ok: true, jobId: 'job-input', dismissed: true } })
  expect(await call('POST', 'a2a/tasks/job-done/cancel', { updatedAt: '2026-12-23T10:02:00Z' }))
    .toEqual({ status: 200, body: { ok: true, jobId: 'job-done', dismissed: true } })

  // GET a2a/tasks projects failed and input_required as canceled with cleared pending markers, while completed stays completed.
  const listRes = await call('GET', 'a2a/tasks?originSessionId=s1')
  expect(listRes.status).toBe(200)
  const byId = Object.fromEntries((listRes.body.tasks as Record<string, unknown>[]).map(item => [item.jobId, item]))
  expect(byId['job-fail']).toMatchObject({ executionStatus: 'canceled', dismissed: true, pendingProcessRequestCount: 0 })
  expect(byId['job-fail']).not.toHaveProperty('pendingApprovalId')
  expect(byId['job-input']).toMatchObject({ executionStatus: 'canceled', dismissed: true, pendingProcessRequestCount: 0 })
  expect(byId['job-input']).not.toHaveProperty('pendingApprovalId')
  expect(byId['job-done']).toMatchObject({ executionStatus: 'completed' })
  expect(byId['job-done']).not.toHaveProperty('dismissed')

  // GET a2a/tasks/:jobId applies the same projection.
  const detailRes = await call('GET', 'a2a/tasks/job-input')
  expect(detailRes.status).toBe(200)
  expect(detailRes.body).toMatchObject({ executionStatus: 'canceled', dismissed: true, pendingProcessRequestCount: 0 })
  expect(detailRes.body).not.toHaveProperty('pendingApprovalId')

  // A newer upstream updatedAt stops overriding the status.
  upstreamTasks['job-input'] = {
    ...upstreamTasks['job-input'],
    executionStatus: 'working',
    updatedAt: '2026-12-23T10:05:00Z',
  }
  const updatedDetail = await call('GET', 'a2a/tasks/job-input')
  expect(updatedDetail.body).toMatchObject({ executionStatus: 'working', pendingProcessRequestCount: 2, pendingApprovalId: 'appr-1' })
  expect(updatedDetail.body).not.toHaveProperty('dismissed')

  // Continuing a canceled task deletes its dismissal stamp and restores live status.
  const continueRes = await call('POST', 'a2a/tasks/job-fail/continue', { prompt: 'retry it' })
  expect(continueRes.status).toBe(200)
  expect(kv.get(KV.a2a.dismissedJobs)).not.toHaveProperty('job-fail')
  const afterContinue = await call('GET', 'a2a/tasks/job-fail')
  expect(afterContinue.body).toMatchObject({ executionStatus: 'working' })
  expect(afterContinue.body).not.toHaveProperty('dismissed')
})
