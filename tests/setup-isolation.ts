/**
 * Vitest setup guard preventing unit tests from contacting the live loopback `:36814` A2A gateway.
 * Wraps the baseline `globalThis.fetch` directly (not via `vi.stubGlobal`) so `vi.unstubAllGlobals()` and
 * `vi.restoreAllMocks()` always restore back to this guard.
 */
const LIVE_GATEWAY_PORT = '36814'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const GUARD_FLAG = Symbol.for('dsh-superagent.liveGatewayFetchGuard')

function toUrlString(input: RequestInfo | URL): string {
  if (input instanceof URL) return input.href
  return typeof input === 'string' ? input : input.url
}

/** Return true when `input` targets the live loopback `:36814` A2A gateway. */
export function isLiveGatewayUrl(input: RequestInfo | URL): boolean {
  let url: URL
  try {
    url = input instanceof URL ? input : new URL(toUrlString(input))
  } catch {
    return false
  }
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) && url.port === LIVE_GATEWAY_PORT
}

function installLiveGatewayGuard(): void {
  const current = globalThis.fetch as (typeof fetch & { [GUARD_FLAG]?: true }) | undefined
  if (typeof current !== 'function' || current[GUARD_FLAG]) return
  const baseFetch = current.bind(globalThis)
  const guardedFetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (process.env.DSH_ALLOW_LIVE_GATEWAY_TESTS !== '1' && isLiveGatewayUrl(input)) {
      throw new Error(
        `Blocked unit test fetch to live A2A gateway (${toUrlString(input)}). `
        + 'Inject options.workbench (e.g. fakeWorkbench()) or stub fetch, '
        + 'or set DSH_ALLOW_LIVE_GATEWAY_TESTS=1 for an explicit live test.',
      )
    }
    return baseFetch(input, init)
  }) as typeof fetch & { [GUARD_FLAG]?: true }
  guardedFetch[GUARD_FLAG] = true
  globalThis.fetch = guardedFetch
}

installLiveGatewayGuard()
