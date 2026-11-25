/** Thin HTTP client for calling dsh-superagent's loopback management API from the MCP bridge. */
import type { Api, ApiResponse } from '../app/api.ts'

/** Structured error raised when a dsh-superagent management API request fails or the service is unreachable. */
export class SuperagentApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'SuperagentApiError'
  }
}

/** Options for constructing `SuperagentApiClient`. */
export interface SuperagentApiClientOptions {
  /** Base URL of the local dsh-superagent web server (default `http://127.0.0.1:3082`). */
  readonly baseUrl?: string
  /** Optional custom fetch implementation for tests. */
  readonly fetchImpl?: typeof fetch
  /** Request timeout in milliseconds (default 15000). */
  readonly timeoutMs?: number
}

/**
 * Loopback HTTP client for `dsh-superagent` management endpoints used by the DreamMate Node MCP bridge.
 * Sends the required `x-orchestrator-request: 1` header and maps network or API errors into actionable messages.
 */
export class SuperagentApiClient {
  readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: SuperagentApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.DSH_SUPERAGENT_URL ?? 'http://127.0.0.1:3082').replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = Math.max(1000, options.timeoutMs ?? 15_000)
  }

  private async request<T>(method: 'GET' | 'POST', path: string, options?: { query?: Record<string, string | number | undefined>; body?: unknown }): Promise<T> {
    const url = new URL(`${this.baseUrl}/orchestrator/api/${path.replace(/^\/+/, '')}`)
    if (options?.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== '') url.searchParams.set(key, String(value))
      }
    }
    const headers: Record<string, string> = { 'x-orchestrator-request': '1' }
    let body: string | undefined
    if (options?.body !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.body)
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response: Response
    try {
      response = await this.fetchImpl(url.toString(), { method, headers, ...body !== undefined ? { body } : {}, signal: controller.signal })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new SuperagentApiError(
        `Cannot reach dsh-superagent at ${this.baseUrl} (${detail}). Verify the service is running with \`scripts/dsh-superagent status\`.`,
      )
    } finally {
      clearTimeout(timer)
    }
    const text = await response.text()
    let parsed: Record<string, unknown> | undefined
    try { parsed = text ? JSON.parse(text) as Record<string, unknown> : undefined } catch { parsed = undefined }
    if (!response.ok) {
      const message = typeof parsed?.error === 'string' ? parsed.error : `HTTP ${response.status} from ${method} ${url.pathname}`
      const code = typeof parsed?.code === 'string' ? parsed.code : undefined
      throw new SuperagentApiError(message, response.status, code)
    }
    if (parsed === undefined) throw new SuperagentApiError(`Invalid JSON response from ${method} ${url.pathname}`, response.status)
    return parsed as T
  }

  state(): Promise<ApiResponse<'GET state'>> {
    return this.request('GET', 'state')
  }

  teams(): Promise<ApiResponse<'GET teams'>> {
    return this.request('GET', 'teams')
  }

  teamDetail(teamId: string): Promise<ApiResponse<'GET teams/:id'>> {
    return this.request('GET', `teams/${encodeURIComponent(teamId)}`)
  }

  teamMessages(teamId: string, query?: { after?: string; limit?: number }): Promise<ApiResponse<'GET teams/:id/messages'>> {
    return this.request('GET', `teams/${encodeURIComponent(teamId)}/messages`, { query })
  }

  directMessages(superagentId: string, query?: { after?: string; limit?: number }): Promise<ApiResponse<'GET superagents/:id/messages'>> {
    return this.request('GET', `superagents/${encodeURIComponent(superagentId)}/messages`, { query })
  }

  notify(body: Api['POST events/notify']['body']): Promise<ApiResponse<'POST events/notify'>> {
    return this.request('POST', 'events/notify', { body })
  }

  sendGroupMessage(teamId: string, body: Api['POST teams/:id/message']['body']): Promise<ApiResponse<'POST teams/:id/message'>> {
    return this.request('POST', `teams/${encodeURIComponent(teamId)}/message`, { body })
  }
}
