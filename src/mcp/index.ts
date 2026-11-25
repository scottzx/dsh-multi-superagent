#!/usr/bin/env node
/** Stdio MCP entrypoint for registering dsh-superagent communication capabilities in DreamMate Node. */
import { SuperagentApiClient } from './client.ts'
import { SuperagentCommsMcp } from './server.ts'

export { SuperagentApiClient, SuperagentApiError } from './client.ts'
export { SuperagentCommsMcp } from './server.ts'

function parseBaseUrl(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--url' && argv[i + 1]) return argv[i + 1]
    if (arg?.startsWith('--url=')) return arg.slice('--url='.length)
  }
  return undefined
}

const isMain = process.argv[1] && (process.argv[1].endsWith('/mcp.js') || process.argv[1].endsWith('/src/mcp/index.ts'))
if (isMain) {
  const baseUrl = parseBaseUrl(process.argv.slice(2))
  const client = new SuperagentApiClient({ ...baseUrl ? { baseUrl } : {} })
  const server = new SuperagentCommsMcp(client)
  await server.runStdio(process.stdin, process.stdout)
}
