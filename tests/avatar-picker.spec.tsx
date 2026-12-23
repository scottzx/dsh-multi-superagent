// @vitest-environment jsdom
// Avatar catalog, static PNG HTTP route, avatar persistence API, and the 20-avatar picker UI in SpecialistStatus.
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerHttp, type HttpHost } from '../src/app/http.ts'
import type { SuperagentRow } from '../src/app/views/teams.ts'
import {
  AVATAR_PACK_ITEMS,
  AVATAR_SIZES,
  Engine,
  MemoryRepositories,
  avatarEntry,
  avatarEntryByFilename,
  avatarImageUrl,
  isValidAvatarId,
  isValidAvatarSize,
  type Superagent,
} from '../src/core/index.ts'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { ConversationRightSidebar, type ConversationSidebarMode } from '../src/client/right-sidebar.tsx'
import { RosterKittenAvatar, composeRosterKittenLayers } from '../src/client/roster-kitten.tsx'
import { settle, translator, usePanel } from './fixtures/panel.tsx'

usePanel()

const ASSETS_DIR = resolve(process.cwd(), 'assets', 'roster-avatars-20')

type Handler = (req: unknown, res: unknown) => Promise<void>

function createAvatarHttpHarness() {
  const repo = new MemoryRepositories()
  const engine = new Engine({
    repo,
    policy: () => ({ version: '1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'none' }), revalidate: () => true, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: () => {}, release: () => {} },
    executor: { start: () => {}, deliver: () => {}, stop: () => {} },
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} },
    now: () => '2026-12-23T12:00:00.000Z',
  })
  engine.addSuperagent({ id: 'pm-1', sessionId: 'session-pm-1', name: 'PM One', role: 'specialist', layer: 'pm', createdAt: '' })
  engine.addSuperagent({ id: 'me', name: 'You', role: 'human', createdAt: '' })

  let handler: Handler = async () => {}
  const ctx = {
    webServer: {
      host: '127.0.0.1',
      port: 3082,
      register: (route: { handler: Handler }) => { handler = route.handler; return () => {} },
    },
  }
  const store = {
    team: repo.team,
    tickets: repo.tickets,
    get: () => undefined,
  }
  registerHttp(ctx as never, {
    ready: Promise.resolve(),
    store,
    engine,
    businessSessionId: () => 'session-alice',
    masterId: 'orchestrator-master',
  } as unknown as HttpHost)

  const request = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string | undefined> = {},
  ) => {
    let status = 0
    let resHeaders: Record<string, string> = {}
    let payload: Buffer = Buffer.alloc(0)
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const sent = Object.fromEntries(
      Object.entries({ host: '127.0.0.1:3082', ...headers }).filter(([, value]) => value !== undefined),
    )
    const req = {
      method,
      url: `/orchestrator/api/${path}`,
      headers: sent,
      async *[Symbol.asyncIterator]() { yield* chunks },
    }
    await handler(req, {
      writeHead: (code: number, h: Record<string, string> = {}) => { status = code; resHeaders = h },
      end: (data?: string | Buffer) => {
        if (Buffer.isBuffer(data)) payload = data
        else if (typeof data === 'string') payload = Buffer.from(data, 'utf8')
      },
    })
    return {
      status,
      headers: resHeaders,
      buffer: payload,
      json: () => (payload.length ? JSON.parse(payload.toString('utf8')) as Record<string, unknown> : undefined),
    }
  }
  return { request, repo }
}

describe('avatar catalog and packaged assets', () => {
  it('matches assets/roster-avatars-20/manifest.json and ships all 20 PNGs across all 3 sizes', () => {
    const manifest = JSON.parse(readFileSync(resolve(ASSETS_DIR, 'manifest.json'), 'utf8')) as {
      total: number
      avatars: Array<{ id: string; name: string; filename: string; recommended_role: string }>
    }
    expect(manifest.total).toBe(20)
    expect(AVATAR_PACK_ITEMS).toHaveLength(20)
    for (let i = 0; i < manifest.avatars.length; i++) {
      const m = manifest.avatars[i]!
      const item = AVATAR_PACK_ITEMS[i]!
      expect(item.id).toBe(m.id)
      expect(item.name).toBe(m.name)
      expect(item.filename).toBe(m.filename)
      expect(item.recommendedRole).toBe(m.recommended_role)
      for (const size of AVATAR_SIZES) {
        expect(existsSync(resolve(ASSETS_DIR, size, item.filename))).toBe(true)
      }
    }
    expect(isValidAvatarId('01')).toBe(true)
    expect(isValidAvatarId('20')).toBe(true)
    expect(isValidAvatarId('21')).toBe(false)
    expect(isValidAvatarId(null)).toBe(false)
    expect(isValidAvatarSize('64px')).toBe(true)
    expect(isValidAvatarSize('512px')).toBe(false)
    expect(avatarEntry('01')?.filename).toBe('01_black_cat_glasses.png')
    expect(avatarEntryByFilename('01_black_cat_glasses.png')?.id).toBe('01')
    expect(avatarImageUrl('01', '64px')).toBe('/orchestrator/api/avatars/64px/01_black_cat_glasses.png')
    expect(avatarImageUrl('99', '64px')).toBeUndefined()
  })
})

describe('avatar HTTP routes and persistence', () => {
  it('serves static PNG assets with immutable cache headers and blocks traversal or unknown files', async () => {
    const { request } = createAvatarHttpHarness()
    // Browser <img> requests do not send x-orchestrator-request.
    const ok = await request('GET', 'avatars/64px/01_black_cat_glasses.png')
    expect(ok.status).toBe(200)
    expect(ok.headers['content-type']).toBe('image/png')
    expect(ok.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    // PNG magic header: 89 50 4E 47
    expect(ok.buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true)

    expect((await request('GET', 'avatars/64px/99_unknown.png')).status).toBe(404)
    expect((await request('GET', 'avatars/512px/01_black_cat_glasses.png')).status).toBe(404)
    expect((await request('GET', 'avatars/64px/..%2F..%2Fpackage.json')).status).toBe(404)
    expect((await request('GET', 'avatars/64px/nested/01_black_cat_glasses.png')).status).toBe(404)
    expect((await request('POST', 'avatars/64px/01_black_cat_glasses.png')).status).toBe(405)
    expect((await request('GET', 'avatars/64px/01_black_cat_glasses.png', undefined, { host: 'evil.example:3082' })).status).toBe(403)
  })

  it('persists, lists, validates, and clears avatarId via PUT superagents/:id/avatar', async () => {
    const { request, repo } = createAvatarHttpHarness()
    const apiHeaders = { 'x-orchestrator-request': '1' }

    // Set by superagent id
    const setRes = await request('PUT', 'superagents/pm-1/avatar', { avatarId: '05' }, apiHeaders)
    expect(setRes.status).toBe(200)
    expect(setRes.json()).toEqual({ id: 'pm-1', sessionId: 'session-pm-1', avatarId: '05' })
    expect((repo.team.superagents.get('pm-1') as Superagent).avatarId).toBe('05')

    // Reflected in GET superagents
    const listRes = await request('GET', 'superagents', undefined, apiHeaders)
    expect(listRes.status).toBe(200)
    const rows = listRes.json()!.superagents as SuperagentRow[]
    expect(rows.find(r => r.id === 'pm-1')?.avatarId).toBe('05')

    // Update by sessionId
    const bySession = await request('PUT', 'superagents/session-pm-1/avatar', { avatarId: '14' }, apiHeaders)
    expect(bySession.status).toBe(200)
    expect(bySession.json()).toEqual({ id: 'pm-1', sessionId: 'session-pm-1', avatarId: '14' })

    // Invalid avatarId rejected with 400
    const bad = await request('PUT', 'superagents/pm-1/avatar', { avatarId: '99' }, apiHeaders)
    expect(bad.status).toBe(400)

    // Unknown superagent returns 404
    const missing = await request('PUT', 'superagents/does-not-exist/avatar', { avatarId: '01' }, apiHeaders)
    expect(missing.status).toBe(404)

    // Human seat rejected with 400
    const human = await request('PUT', 'superagents/me/avatar', { avatarId: '01' }, apiHeaders)
    expect(human.status).toBe(400)

    // Clear with null
    const cleared = await request('PUT', 'superagents/pm-1/avatar', { avatarId: null }, apiHeaders)
    expect(cleared.status).toBe(200)
    expect(cleared.json()).toEqual({ id: 'pm-1', sessionId: 'session-pm-1', avatarId: null })
    expect((repo.team.superagents.get('pm-1') as Superagent).avatarId).toBeUndefined()
  })
})

describe('SpecialistStatus avatar display and 20-avatar picker UI', () => {
  let putCalls: Array<{ path: string; body: unknown }> = []
  let failNextPut = false

  beforeEach(() => {
    putCalls = []
    failNextPut = false
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost')
      if (url.pathname.endsWith('/orchestrator/api/state')) {
        return new Response(JSON.stringify({ load: { running: 0, queued: 0, maxWorkers: 2 } }),
          { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (/\/orchestrator\/api\/superagents\/([^/]+)\/avatar$/.test(url.pathname) && init?.method === 'PUT') {
        const body = init.body ? JSON.parse(String(init.body)) as { avatarId: string | null } : { avatarId: null }
        putCalls.push({ path: url.pathname, body })
        if (failNextPut) {
          return new Response(JSON.stringify({ error: 'Disk full' }), { status: 500, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ id: 'pm-1', sessionId: 'session-pm-1', avatarId: body.avatarId }),
          { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function renderSpecialistStatus(memberOverrides: Partial<SuperagentRow> = {}, onReloadMembers = vi.fn()) {
    const member: SuperagentRow = {
      id: 'pm-1',
      name: '架构师喵',
      role: 'specialist',
      layer: 'pm',
      sessionId: 'session-pm-1',
      ...memberOverrides,
    }
    const mode: ConversationSidebarMode = { kind: 'specialist', member, presence: 'idle', tasks: [], outcomes: [] }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(
        <PanelProvider t={translator(zh)}>
          <ConversationRightSidebar mode={mode} members={[member]} onReloadMembers={onReloadMembers} />
        </PanelProvider>,
      )
    })
    await settle()
    // Switch to Status tab
    const statusTab = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
      .find(tab => tab.textContent?.trim() === zh['sidebarTab.status'])!
    await act(async () => { statusTab.click() })
    await settle()
    return {
      host,
      onReloadMembers,
      dispose: () => { act(() => root.unmount()); host.remove() },
    }
  }

  it('opens the 20-avatar picker on avatar click, persists selection, updates UI, and resets to default', async () => {
    const view = await renderSpecialistStatus()
    try {
      const trigger = view.host.querySelector<HTMLButtonElement>('[data-testid="dt-rsb-avatar-trigger"]')
      expect(trigger).not.toBeNull()
      // Default fallback renders KittenSquareAvatar (no <img> yet)
      expect(trigger!.querySelector('img')).toBeNull()
      expect(trigger!.querySelector('[data-kitten-avatar]')).not.toBeNull()

      // Click avatar to open picker modal
      await act(async () => { trigger!.click() })
      await settle()
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')
      expect(dialog).not.toBeNull()
      const options = [...dialog!.querySelectorAll<HTMLButtonElement>('[data-testid="dt-avatar-grid"] [role="option"]')]
      expect(options).toHaveLength(20)

      // Pick avatar 05
      const option05 = options.find(opt => opt.dataset.avatarId === '05')!
      await act(async () => { option05.click() })
      await settle()

      expect(putCalls).toHaveLength(1)
      expect(putCalls[0]).toEqual({ path: '/orchestrator/api/superagents/pm-1/avatar', body: { avatarId: '05' } })
      expect(view.onReloadMembers).toHaveBeenCalledTimes(1)
      // Modal closed after save
      expect(document.body.querySelector('[role="dialog"]')).toBeNull()
      // Avatar immediately shows static PNG
      const img = view.host.querySelector<HTMLImageElement>('[data-testid="dt-rsb-avatar-trigger"] img')
      expect(img).not.toBeNull()
      expect(img!.getAttribute('src')).toBe('/orchestrator/api/avatars/64px/05_siamese_headphones.png')

      // Re-open picker: 05 is highlighted, reset to default clears it
      await act(async () => { view.host.querySelector<HTMLButtonElement>('[data-testid="dt-rsb-avatar-trigger"]')!.click() })
      await settle()
      const reopened = document.body.querySelector<HTMLElement>('[role="dialog"]')!
      expect(reopened.querySelector('[data-avatar-id="05"]')?.getAttribute('aria-selected')).toBe('true')
      const resetBtn = reopened.querySelector<HTMLButtonElement>('[data-testid="dt-avatar-reset"]')!
      expect(resetBtn.disabled).toBe(false)

      await act(async () => { resetBtn.click() })
      await settle()
      expect(putCalls).toHaveLength(2)
      expect(putCalls[1]).toEqual({ path: '/orchestrator/api/superagents/pm-1/avatar', body: { avatarId: null } })
      expect(document.body.querySelector('[role="dialog"]')).toBeNull()
      expect(view.host.querySelector('[data-testid="dt-rsb-avatar-trigger"] img')).toBeNull()
      expect(view.host.querySelector('[data-testid="dt-rsb-avatar-trigger"] [data-kitten-avatar]')).not.toBeNull()
    } finally {
      view.dispose()
    }
  })

  it('shows an error alert and keeps the picker open when saving fails', async () => {
    failNextPut = true
    const view = await renderSpecialistStatus({ avatarId: '01' })
    try {
      const trigger = view.host.querySelector<HTMLButtonElement>('[data-testid="dt-rsb-avatar-trigger"]')!
      expect(trigger.querySelector('img')?.getAttribute('src')).toBe('/orchestrator/api/avatars/64px/01_black_cat_glasses.png')

      await act(async () => { trigger.click() })
      await settle()
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!
      const option02 = dialog.querySelector<HTMLButtonElement>('[data-avatar-id="02"]')!
      await act(async () => { option02.click() })
      await settle()

      expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
      const alert = document.body.querySelector<HTMLElement>('[role="dialog"] [role="alert"]')
      expect(alert?.textContent).toContain('Disk full')
    } finally {
      view.dispose()
    }
  })
})

describe('RosterKittenAvatar custom avatarId layer composition', () => {
  it('renders custom 64px PNG image inside .rk-layer-head while preserving shells, bars, and unread indicators', () => {
    const plainHtml = composeRosterKittenLayers('plain', 'idle', 'running', true, '02')
    expect(plainHtml).toContain('<g class="rk-layer-shell-back">')
    expect(plainHtml).toContain('<g class="rk-layer-head"><image href="/orchestrator/api/avatars/64px/02_ginger_cat_smile.png" x="2" y="2" width="28" height="28" preserveAspectRatio="xMidYMid meet" class="rk-custom-avatar-img" /></g>')
    expect(plainHtml).toContain('<g class="rk-layer-shell-front">')
    expect(plainHtml).toContain('<g class="rk-layer-bar">')
    expect(plainHtml).toContain('<g class="rk-layer-unread">')

    const openHtml = composeRosterKittenLayers('open', 'warning', 'error', true, '02')
    expect(openHtml).toContain('<g class="rk-layer-head"><image href="/orchestrator/api/avatars/64px/02_ginger_cat_smile.png" x="5" y="3" width="22" height="22" preserveAspectRatio="xMidYMid meet" class="rk-custom-avatar-img" /></g>')
    expect(openHtml).toContain('r4-emerald-back')
    expect(openHtml).toContain('r4-porcelain-open')
    expect(openHtml).toContain('<g class="rk-layer-bar">')
    expect(openHtml).toContain('<g class="rk-layer-unread">')

    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    try {
      act(() => {
        root.render(<>
          <RosterKittenAvatar role="pm" avatarId="02" shell="plain" main="idle" sub="running" hasUnread />
          <RosterKittenAvatar role="pm" avatarId="02" shell="open" main="warning" sub="error" hasUnread />
          <RosterKittenAvatar role="pm" avatarId="99" shell="plain" main="idle" sub="idle" />
        </>)
      })
      const spans = [...host.querySelectorAll<HTMLElement>('[data-kitten-avatar="pm"]')]
      expect(spans).toHaveLength(3)

      // Plain shell with valid avatarId="02"
      expect(spans[0]!.dataset.avatarId).toBe('02')
      const plainImg = spans[0]!.querySelector<SVGImageElement>('.rk-layer-head image.rk-custom-avatar-img')
      expect(plainImg).not.toBeNull()
      expect(plainImg!.getAttribute('href')).toBe('/orchestrator/api/avatars/64px/02_ginger_cat_smile.png')
      expect(plainImg!.getAttribute('x')).toBe('2')
      expect(plainImg!.getAttribute('y')).toBe('2')
      expect(plainImg!.getAttribute('width')).toBe('28')
      expect(plainImg!.getAttribute('height')).toBe('28')
      expect(spans[0]!.querySelector('.rk-layer-shell-back')).not.toBeNull()
      expect(spans[0]!.querySelector('.rk-layer-shell-front')).not.toBeNull()
      expect(spans[0]!.querySelector('.rk-layer-bar')).not.toBeNull()
      expect(spans[0]!.querySelector('.rk-layer-unread')).not.toBeNull()

      // Open folder shell with valid avatarId="02"
      expect(spans[1]!.dataset.avatarId).toBe('02')
      const openImg = spans[1]!.querySelector<SVGImageElement>('.rk-layer-head image.rk-custom-avatar-img')
      expect(openImg).not.toBeNull()
      expect(openImg!.getAttribute('href')).toBe('/orchestrator/api/avatars/64px/02_ginger_cat_smile.png')
      expect(openImg!.getAttribute('x')).toBe('5')
      expect(openImg!.getAttribute('y')).toBe('3')
      expect(openImg!.getAttribute('width')).toBe('22')
      expect(openImg!.getAttribute('height')).toBe('22')
      expect(spans[1]!.querySelector('.rk-layer-shell-back')).not.toBeNull()
      expect(spans[1]!.querySelector('.rk-layer-shell-front')).not.toBeNull()
      expect(spans[1]!.querySelector('.rk-layer-bar')).not.toBeNull()
      expect(spans[1]!.querySelector('.rk-layer-unread')).not.toBeNull()

      // Invalid avatarId falls back to default SVG head without data-avatar-id
      expect(spans[2]!.dataset.avatarId).toBeUndefined()
      expect(spans[2]!.querySelector('.rk-layer-head image')).toBeNull()
    } finally {
      act(() => { root.unmount() })
      host.remove()
    }
  })
})
