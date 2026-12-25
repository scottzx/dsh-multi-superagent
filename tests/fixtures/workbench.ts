/** In-memory WorkbenchClient fixture so unit tests never contact the live `:36814` A2A gateway. */
import { WORKSPACE_ARCHIVE_AFTER_MS, WorkbenchClient } from '../../src/app/workbench-client.ts'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function requestUrl(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input
  return new URL(typeof input === 'string' ? input : input.url)
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  const raw = init?.method ?? (input instanceof Request ? input.method : 'GET')
  return raw.toUpperCase()
}

async function readJsonBody(input: RequestInfo | URL, init?: RequestInit): Promise<Record<string, unknown>> {
  if (typeof init?.body === 'string') {
    return JSON.parse(init.body) as Record<string, unknown>
  }
  if (init?.body !== undefined) {
    const text = await new Response(init.body).text()
    return JSON.parse(text) as Record<string, unknown>
  }
  if (input instanceof Request) {
    return await input.clone().json() as Record<string, unknown>
  }
  return {}
}

const defaultFetch: typeof fetch = async (input, init) => {
  const url = requestUrl(input)
  const method = requestMethod(input, init)
  const pathname = url.pathname

  if (method === 'POST' && pathname === '/invoke') {
    const payload = await readJsonBody(input, init)
    const rpcMethod = payload.method
    const params = payload.params !== null && typeof payload.params === 'object'
      ? payload.params as Record<string, unknown>
      : {}
    if (rpcMethod === 'session_bind') {
      return jsonResponse({ result: { ok: true } })
    }
    if (rpcMethod === 'session_binding_get') {
      return jsonResponse({
        result: {
          originSessionId: params.originSessionId,
          bound: false,
          blocked: false,
        },
      })
    }
    if (rpcMethod === 'session_capability_declare') {
      return jsonResponse({
        result: {
          originSessionId: params.originSessionId,
          capabilities: params.capabilities,
        },
      })
    }
    if (rpcMethod === 'session_rotate') {
      return jsonResponse({
        result: {
          ok: true,
          fromOriginSessionId: params.fromOriginSessionId,
          toOriginSessionId: params.toOriginSessionId,
          host: params.host,
          clientRequestId: params.clientRequestId,
          movedJobs: 0,
          movedTodos: 0,
          movedApprovals: 0,
          movedNotices: 0,
          movedSubscriptions: 0,
        },
      })
    }
    return jsonResponse({ error: 'fake_workbench_unconfigured' }, 503)
  }

  if (method === 'GET' && pathname === '/workbench/tasks') {
    return jsonResponse({ tasks: [], total: 0 })
  }
  if (method === 'GET' && pathname === '/workbench/approvals') {
    return jsonResponse({ items: [], total: 0 })
  }
  if (method === 'GET' && pathname === '/workbench/activity') {
    return jsonResponse({ deviceId: 'fake-device', archiveAfterMs: WORKSPACE_ARCHIVE_AFTER_MS, items: [] })
  }
  if (method === 'GET' && pathname === '/workbench/activity/decisions') {
    return jsonResponse({ decisions: [] })
  }
  if (method === 'GET' && (pathname === '/workbench/events' || /^\/workbench\/rooms\/[^/]+\/events$/.test(pathname))) {
    return jsonResponse({ error: 'fake_workbench_no_stream' }, 503)
  }

  return jsonResponse({ error: 'fake_workbench_unconfigured' }, 503)
}

/**
 * Create a real {@link WorkbenchClient} backed by an in-memory transport at `http://workbench.invalid`.
 * It never reads `~/.config/1agents/a2a-gateway.json`, never reads `process.env`, and never hits the network.
 */
export function fakeWorkbench(options?: { fetch?: typeof fetch; superAgentToken?: string }): WorkbenchClient {
  return new WorkbenchClient({
    baseUrl: 'http://workbench.invalid',
    readConfig: false,
    env: {},
    superAgentToken: options?.superAgentToken ?? 'fake-superagent-token',
    fetch: options?.fetch ?? defaultFetch,
  })
}
