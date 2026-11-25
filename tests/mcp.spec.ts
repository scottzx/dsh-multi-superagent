import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { SuperagentApiClient } from '../src/mcp/client.ts'
import { SuperagentCommsMcp } from '../src/mcp/server.ts'

interface RecordedFetch {
  method: string
  url: string
  headers: Record<string, string>
  body?: unknown
}

function fakeServer(responder: (req: RecordedFetch) => { status?: number; body: unknown }) {
  const requests: RecordedFetch[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const req: RecordedFetch = {
      method: init?.method ?? 'GET',
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...init?.body ? { body: JSON.parse(String(init.body)) } : {},
    }
    requests.push(req)
    const reply = responder(req)
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const client = new SuperagentApiClient({ baseUrl: 'http://127.0.0.1:3082', fetchImpl })
  return { mcp: new SuperagentCommsMcp(client), requests }
}

describe('SuperagentCommsMcp', () => {
  it('completes MCP handshake, ping, notifications, and lists all 6 communication tools', async () => {
    const { mcp } = fakeServer(() => ({ body: {} }))

    const init = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },
    })
    expect(init).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-superagent-comms', version: '0.1.0' },
      },
    })

    expect(await mcp.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull()
    expect(await mcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 2, result: {} })

    const listed = await mcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
    const tools = (listed?.result as { tools: { name: string; inputSchema: Record<string, unknown> }[] }).tools
    expect(tools.map(tool => tool.name)).toEqual([
      'superagent_list_agents',
      'superagent_list_groups',
      'superagent_notify',
      'superagent_send_group_message',
      'superagent_read_group',
      'superagent_read_direct',
    ])
    for (const tool of tools) {
      expect(tool.inputSchema.type).toBe('object')
      expect(tool.inputSchema.additionalProperties).toBe(false)
    }
  })

  it('invokes all 6 tools against loopback management API with x-orchestrator-request header', async () => {
    const { mcp, requests } = fakeServer(req => {
      if (req.url.endsWith('/orchestrator/api/state')) {
        return {
          body: {
            masterId: 'orchestrator-1',
            paused: false,
            health: { runtime: { state: 'ready', detail: 'ok' } },
            superagents: [
              { id: 'me', name: 'You', role: 'human' },
              { id: 'alice', name: 'Alice', role: 'specialist' },
              { id: 'retired', name: 'Retired', role: 'specialist', disabled: { at: '2026-11-24T00:00:00Z', by: 'panel' } },
            ],
          },
        }
      }
      if (req.url.endsWith('/orchestrator/api/teams')) {
        return {
          body: {
            teams: [
              { id: 'all-hands', name: 'All-hands', kind: 'group', members: [], counts: { proposed: 0, waiting: 0, working: 0, done: 0, failed: 0 } },
              { id: 'old', name: 'Old', kind: 'group', members: [], closed: { at: '2026-11-23T00:00:00Z', by: 'bob', summary: 'done' }, counts: { proposed: 0, waiting: 0, working: 0, done: 0, failed: 0 } },
            ],
          },
        }
      }
      if (req.url.endsWith('/orchestrator/api/events/notify')) {
        return {
          body: {
            deduped: false,
            channel: 'direct',
            routed: 'direct',
            session_id: 'superagent-alice',
            message_id: 'dsh-superagent:m1',
            woke: ['alice'],
          },
        }
      }
      if (req.url.endsWith('/orchestrator/api/teams/all-hands/message')) {
        return { body: { message_id: 'gm-1', woke: ['alice'] } }
      }
      if (req.url.includes('/orchestrator/api/teams/all-hands/messages')) {
        return { body: { messages: [{ id: 'gm-1', from: 'me', fromName: 'You', text: 'hi', at: '2026-11-24T04:01:00Z', kind: 'discussion' }] } }
      }
      if (req.url.endsWith('/orchestrator/api/teams/all-hands')) {
        return {
          body: {
            team: { id: 'all-hands', name: 'All-hands', kind: 'group', members: [], counts: { proposed: 0, waiting: 0, working: 0, done: 0, failed: 0 } },
            tasks: [],
            statuses: [{ id: 'alice', state: 'idle', queued: 0 }],
            messages: [
              { id: 'm1', from: 'me', fromName: 'You', text: 'first', at: '2026-11-24T04:00:00Z', kind: 'discussion' },
              { id: 'm2', from: 'alice', fromName: 'Alice', text: 'second', at: '2026-11-24T04:00:10Z', kind: 'discussion' },
            ],
          },
        }
      }
      if (req.url.includes('/orchestrator/api/superagents/alice/messages')) {
        return {
          body: {
            superagentId: 'alice',
            sessionId: 'superagent-alice',
            status: 'idle',
            messages: [{ seq: 3, id: 'a1', role: 'assistant', text: '收到', at: '2026-11-24T04:02:00Z' }],
          },
        }
      }
      return { status: 404, body: { error: `Unexpected ${req.url}` } }
    })

    const agents = await mcp.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'superagent_list_agents', arguments: {} } })
    expect((agents?.result as { structuredContent: { superagents: { id: string }[] } }).structuredContent.superagents.map(a => a.id))
      .toEqual(['me', 'alice'])

    const allAgents = await mcp.handleMessage({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'superagent_list_agents', arguments: { include_disabled: true } } })
    expect((allAgents?.result as { structuredContent: { superagents: { id: string }[] } }).structuredContent.superagents.map(a => a.id))
      .toEqual(['me', 'alice', 'retired'])

    const groups = await mcp.handleMessage({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'superagent_list_groups', arguments: {} } })
    expect((groups?.result as { structuredContent: { teams: { id: string }[] } }).structuredContent.teams.map(t => t.id))
      .toEqual(['all-hands'])

    const notified = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'superagent_notify', arguments: { source: 'dreammate', event_id: 'ev-1', summary: 'ping alice', at: ['alice'] } },
    })
    expect((notified?.result as { structuredContent: Record<string, unknown> }).structuredContent).toMatchObject({
      channel: 'direct',
      session_id: 'superagent-alice',
      woke: ['alice'],
    })

    const sent = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'superagent_send_group_message', arguments: { team_id: 'all-hands', text: 'hello', at: ['alice'] } },
    })
    expect((sent?.result as { structuredContent: Record<string, unknown> }).structuredContent).toEqual({
      team_id: 'all-hands',
      message_id: 'gm-1',
      woke: ['alice'],
    })

    const groupDetail = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'superagent_read_group', arguments: { team_id: 'all-hands', limit: 1 } },
    })
    expect((groupDetail?.result as { structuredContent: { messages: { id: string }[] } }).structuredContent.messages.map(m => m.id))
      .toEqual(['m2'])

    const groupDelta = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'superagent_read_group', arguments: { team_id: 'all-hands', after: '2026-11-24T04:00:00Z', limit: 10 } },
    })
    expect((groupDelta?.result as { structuredContent: { messages: { id: string }[] } }).structuredContent.messages.map(m => m.id))
      .toEqual(['gm-1'])

    const direct = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: { name: 'superagent_read_direct', arguments: { superagent_id: 'alice', limit: 5 } },
    })
    expect((direct?.result as { structuredContent: Record<string, unknown> }).structuredContent).toEqual({
      superagent_id: 'alice',
      session_id: 'superagent-alice',
      status: 'idle',
      messages: [{ seq: 3, id: 'a1', role: 'assistant', text: '收到', at: '2026-11-24T04:02:00Z' }],
    })

    expect(requests.every(req => req.headers['x-orchestrator-request'] === '1')).toBe(true)
  })

  it('returns MCP isError results for validation errors, API errors, and unreachable service', async () => {
    const { mcp } = fakeServer(() => ({ status: 400, body: { error: 'Not a member', code: 'notAMember' } }))
    const invalid = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'superagent_notify', arguments: { source: 'x' } },
    })
    expect(invalid?.result).toMatchObject({ isError: true })
    expect((invalid?.result as { content: { text: string }[] }).content[0]!.text).toContain('Invalid parameters')

    const refused = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'superagent_send_group_message', arguments: { team_id: 'obs-1', text: 'hi' } },
    })
    expect(refused?.result).toMatchObject({ isError: true })
    expect((refused?.result as { content: { text: string }[] }).content[0]!.text).toContain('notAMember')

    const offlineClient = new SuperagentApiClient({
      baseUrl: 'http://127.0.0.1:3082',
      fetchImpl: async () => { throw new Error('ECONNREFUSED') },
    })
    const offlineMcp = new SuperagentCommsMcp(offlineClient)
    const offline = await offlineMcp.handleMessage({
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: 'superagent_list_agents', arguments: {} },
    })
    expect(offline?.result).toMatchObject({ isError: true })
    expect((offline?.result as { content: { text: string }[] }).content[0]!.text).toContain('ECONNREFUSED')
  })

  it('round-trips newline-delimited JSON-RPC over stdio streams', async () => {
    const { mcp } = fakeServer(() => ({ body: { teams: [] } }))
    const input = new PassThrough()
    const output = new PassThrough()
    const chunks: string[] = []
    output.on('data', chunk => chunks.push(String(chunk)))

    const done = mcp.runStdio(input, output)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'list', method: 'tools/list' })}\n`)
    input.end()
    await done

    const lines = chunks.join('').trim().split('\n').map(line => JSON.parse(line) as { id: string; result?: Record<string, unknown> })
    expect(lines.map(item => item.id)).toEqual(['init', 'list'])
    expect((lines[1]!.result?.tools as unknown[]).length).toBe(6)
  })
})
