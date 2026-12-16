import { describe, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import { WorkbenchHttpError } from '../src/app/workbench-client.ts'
import { WorkspaceRosterError, type WorkspaceRosterView } from '../src/app/workspace-roster.ts'
import { WORKSPACE_ROOT_ID, type WorkspaceTree } from '../src/core/index.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
      async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: text ? JSON.parse(text) as Record<string, unknown> : {} }
  }
}

const tree: WorkspaceTree = {
  root: { id: WORKSPACE_ROOT_ID, name: 'Alice', cwd: '/alice', layer: 'pm', level: 0, status: 'active', parentSource: 'root', compressed: false, depth: 0, children: [] },
  nodes: [{ id: WORKSPACE_ROOT_ID, name: 'Alice', cwd: '/alice', layer: 'pm', level: 0, status: 'active', parentSource: 'root', compressed: false, depth: 0, children: [] }],
  archived: [],
}
const view: WorkspaceRosterView = {
  tree, active: [{ id: 'widgets', name: 'widgets', cwd: '/repo/widgets', status: 'active', level: 1, updatedAt: '2026-12-12T09:00:00.000Z' }],
  archived: [{ id: 'old', name: 'old', cwd: '/repo/old', status: 'archived', level: 1 }],
  activity: { deviceId: 'local', archiveAfterMs: 1, items: [] },
}

describe('workspace roster routes', () => {
  it('returns the tree, active and archived rows, and activity', async () => {
    const call = serve({ workspaceRoster: { list: () => view }, workbench: { decisions: vi.fn() } })
    expect(await call('GET', 'workspace-roster')).toEqual({ status: 200, body: view })
  })

  it('activates a matching path and 404s when none matches', async () => {
    const activateByAbsolutePath = vi.fn((path: string) => path === '/repo/widgets' ? { id: 'widgets', name: 'widgets' } : undefined)
    const call = serve({ workspaceRoster: { list: () => view, activateByAbsolutePath } })
    expect(await call('POST', 'workspace-roster/activate', { path: '/repo/widgets' })).toEqual({ status: 200, body: {
      id: 'widgets', name: 'widgets', status: 'active', cwd: '/repo/widgets', updatedAt: '2026-12-12T09:00:00.000Z',
    } })
    expect(await call('POST', 'workspace-roster/activate', { path: '/missing' })).toMatchObject({ status: 404 })
    expect(await call('POST', 'workspace-roster/activate', { path: 'relative' })).toMatchObject({ status: 400 })
  })

  it('lists decisions and records promote, stage1, and a conflicting ignore', async () => {
    const decisions = [{ decisionId: 'wsd-1', deviceId: 'local', cwd: '/repo', key: 'k', status: 'pending' as const, createdAt: '2026-12-12T00:00:00.000Z', triggerJobIds: ['job-1'] }]
    const decide = vi.fn(async (id: string, choice: string) => {
      if (choice === 'ignore' && id === 'bad') throw new WorkspaceRosterError(400, 'ignore requires silenceMs')
      if (choice === 'promote' && id === 'conflict') throw new WorkbenchHttpError('different choice', 409, 'conflict')
      if (choice === 'stage1-template') return { decision: { ...decisions[0]!, decisionId: id, status: 'decided' as const, choice }, recorded: true as const }
      return { decision: { ...decisions[0]!, decisionId: id, status: 'decided' as const, choice }, superagent: { id: 'widgets' } }
    })
    const call = serve({ workspaceRoster: { decide }, workbench: { decisions: async () => ({ decisions }) } })
    expect(await call('GET', 'workspace-decisions')).toEqual({ status: 200, body: { decisions } })
    expect(await call('POST', 'workspace-decisions/wsd-1', { choice: 'promote' })).toMatchObject({ status: 200, body: { superagent: { id: 'widgets' } } })
    expect(await call('POST', 'workspace-decisions/wsd-2', { choice: 'stage1-template' })).toMatchObject({ status: 200, body: { recorded: true } })
    expect(await call('POST', 'workspace-decisions/bad', { choice: 'ignore' })).toMatchObject({ status: 400, body: { error: 'ignore requires silenceMs' } })
    expect(await call('POST', 'workspace-decisions/conflict', { choice: 'promote' })).toMatchObject({ status: 409 })
  })
})
