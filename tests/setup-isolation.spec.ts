import { describe, expect, it, vi } from 'vitest'
import { isLiveGatewayUrl } from './setup-isolation.ts'
import { fakeWorkbench } from './fixtures/workbench.ts'

describe('live gateway fetch isolation guard', () => {
  it('identifies only loopback :36814 URLs as live gateway targets', () => {
    expect(isLiveGatewayUrl('http://127.0.0.1:36814/invoke')).toBe(true)
    expect(isLiveGatewayUrl('http://localhost:36814/workbench/tasks')).toBe(true)
    expect(isLiveGatewayUrl('http://[::1]:36814/workbench/approvals')).toBe(true)
    expect(isLiveGatewayUrl(new URL('http://127.0.0.1:36814/workbench/events'))).toBe(true)
    expect(isLiveGatewayUrl(new Request('http://localhost:36814/invoke', { method: 'POST' }))).toBe(true)

    expect(isLiveGatewayUrl('http://gw.test:36814/invoke')).toBe(false)
    expect(isLiveGatewayUrl('http://127.0.0.1:3082/health')).toBe(false)
    expect(isLiveGatewayUrl('http://workbench.invalid/invoke')).toBe(false)
    expect(isLiveGatewayUrl('/relative/path')).toBe(false)
  })

  it('rejects fetch calls to loopback :36814 across string, URL, and Request inputs', () => {
    const blocked: (string | URL | Request)[] = [
      'http://127.0.0.1:36814/invoke',
      'http://localhost:36814/workbench/tasks',
      'http://[::1]:36814/workbench/approvals',
      new URL('http://127.0.0.1:36814/workbench/events'),
      new Request('http://127.0.0.1:36814/invoke', { method: 'POST' }),
    ]
    for (const target of blocked) {
      expect(() => globalThis.fetch(target)).toThrow(/live A2A gateway/)
    }
  })

  it('remains active after vi.unstubAllGlobals() and vi.restoreAllMocks()', () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    expect(() => globalThis.fetch('http://127.0.0.1:36814/invoke')).toThrow(/live A2A gateway/)
  })
})

describe('fakeWorkbench', () => {
  it('handles sessionBind, sessionCapabilityDeclare, listApprovals, listTasks, activity, and decisions in memory', async () => {
    const workbench = fakeWorkbench()
    await expect(workbench.sessionBind({
      originSessionId: 'sess-1',
      host: 'dsh-superagent',
      sessionId: 'sess-1',
    })).resolves.toBeUndefined()
    expect(workbench.bound('sess-1')).toBe(true)

    await expect(workbench.sessionCapabilityDeclare({
      originSessionId: 'sess-1',
      host: 'dsh-superagent',
      sessionId: 'sess-1',
      capabilities: { pm: true, resident: true, homeCwd: '/tmp/home' },
    })).resolves.toBeUndefined()

    await expect(workbench.listApprovals()).resolves.toEqual({ items: [], total: 0 })
    await expect(workbench.listTasks()).resolves.toEqual({ tasks: [], total: 0 })
    await expect(workbench.activity()).resolves.toMatchObject({ items: [] })
    await expect(workbench.decisions()).resolves.toEqual({ decisions: [] })
  })
})
