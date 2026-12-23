// @vitest-environment jsdom
// The Group Chat workspace reads room snapshots/SSE, never polls, and posts durable room messages directly.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import type { WorkbenchApprovalItem } from '../src/app/workbench-client.ts'
import { setDshPrimitivesForTest } from '../src/client/dsh-primitives.tsx'
import { GroupChatPage, primeGroupTeam } from '../src/client/group-chat.tsx'
import { clearRoomLiveMemoryCache } from '../src/client/room-live.ts'
import { installMountedSessionSource, useMountedSessionId } from '../src/client/index.tsx'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  setDshPrimitivesForTest(undefined)
  vi.useRealTimers()
})

async function render(teamId = 'team1', sessionId?: string) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  let live = true
  const unmount = () => {
    if (!live) return
    live = false
    act(() => { root.unmount() })
    host.remove()
  }
  cleanups.push(unmount)
  await act(async () => { root.render(<PanelProvider t={translator(zh)}><GroupChatPage teamId={teamId} sessionId={sessionId} /></PanelProvider>) })
  await settle()
  return { host, unmount }
}

/** The smallest EventSource used by both the room and A2A hooks, including replay watermarks. */
class FakeSource {
  static all: FakeSource[] = []
  closed = false
  onopen?: () => void
  onerror?: () => void
  private readonly handlers = new Map<string, Set<EventListener>>()
  constructor(readonly url: string) { FakeSource.all.push(this) }
  addEventListener(name: string, handler: EventListener) {
    const listeners = this.handlers.get(name) ?? new Set<EventListener>()
    listeners.add(handler)
    this.handlers.set(name, listeners)
  }
  close() { this.closed = true }
  emit(name: string, data: unknown = {}, lastEventId: number | string = '') {
    const event = new MessageEvent(name, { data: JSON.stringify(data), lastEventId: String(lastEventId) })
    for (const handler of [...(this.handlers.get(name) ?? [])]) handler(event)
  }
}

function stubSources() {
  vi.stubGlobal('EventSource', FakeSource)
  FakeSource.all = []
  return () => FakeSource.all.find(source => source.url.includes('/rooms/'))!
}
const sourceFor = (roomId: string) => FakeSource.all.find(source => source.url.includes(`/rooms/${roomId}/events`))

const roomApproval = (overrides: Partial<WorkbenchApprovalItem> = {}): WorkbenchApprovalItem => ({
  requestId: 'room-request', jobId: 'job-room', attemptId: 'attempt-room', kind: 'permission',
  toolTitle: 'Bash', toolDetail: 'pnpm test', question: 'Run the checks?', ...overrides,
})

it('loads metadata once, shows no invented presence, and sends through rooms/posts with immediate upsert', async () => {
  const source = stubSources()
  const interval = vi.spyOn(globalThis, 'setInterval')
  const { host } = await render()
  expect(host.querySelector('.dt-gc-track')).not.toBeNull()
  expect(host.querySelector('.dt-gc-card')).toBeNull()
  expect(host.querySelector('.dt-gc-reply-btn')).toBeNull()
  expect([...host.querySelectorAll('button')].some(button => [zh.chatPause, zh.chatResume, zh.teamChangeOwner, zh.teamClose]
    .includes(button.textContent?.trim() ?? ''))).toBe(false)
  expect(host.querySelector('.dt-gc-busy-pill')).toBeNull()
  expect(host.querySelector('.dt-gc-composer-hint')?.textContent).toBe(zh.groupComposerHint)
  expect(interval).not.toHaveBeenCalled()
  expect(server.requests.filter(request => request.path === 'teams')).toHaveLength(1)
  // Superagent directory is reused from GET state instead of firing a redundant GET superagents.
  expect(server.requests.filter(request => request.path === 'superagents')).toHaveLength(0)
  expect(server.requests.filter(request => request.path === 'teams/team1')).toHaveLength(1)
  expect(server.requests.filter(request => request.path === 'rooms/room-team1?includeApprovals=0')).toHaveLength(1)
  expect(source().url).toBe('/orchestrator/api/rooms/room-team1/events?afterEventId=0')

  const send = host.querySelector<HTMLButtonElement>('.dt-gc-send')!
  expect(send.disabled).toBe(true)
  await type(host.querySelector<HTMLTextAreaElement>('.dt-gc-textarea')!, '请看一下')
  expect(send.disabled).toBe(false)
  await act(async () => { send.click() })
  await settle()
  const post = server.requests.find(request => request.method === 'POST' && request.path === 'rooms/room-team1/posts')
  expect(post?.body).toMatchObject({ text: '请看一下' })
  expect(post?.body).not.toHaveProperty('reply_to')
  expect(typeof (post?.body as { messageId?: unknown }).messageId).toBe('string')
  expect((post?.body as { messageId: string }).messageId.length).toBeGreaterThan(0)
  expect(host.querySelector('.dt-gc-turn-own')?.textContent).toContain('请看一下')
  expect(server.requests.some(request => request.path === 'teams/team1/message')).toBe(false)
  expect(server.requests.filter(request => request.path === 'teams/team1')).toHaveLength(1)
})

it('lists membership-scoped rooms and switches live state and posting to a gateway-only room', async () => {
  stubSources()
  const { host } = await render()
  const select = host.querySelector<HTMLSelectElement>('[data-testid="dt-gc-room-switch"]')!
  expect([...select.options].map(option => option.textContent)).toEqual(['文案团队', 'Gateway 群'])
  expect(select.value).toBe('room-team1')

  await type(select, 'room-gw')
  await settle()
  expect(select.value).toBe('room-gw')
  expect(host.querySelector('.dt-gc-title')?.textContent).toBe('Gateway 群')
  expect(server.requests.filter(request => request.path === 'rooms/room-gw?includeApprovals=0')).toHaveLength(1)
  expect(server.requests.some(request => request.path === 'teams/room-gw')).toBe(false)
  expect(sourceFor('room-gw')?.url).toBe('/orchestrator/api/rooms/room-gw/events?afterEventId=0')

  await type(host.querySelector<HTMLTextAreaElement>('.dt-gc-textarea')!, 'gateway hello')
  await act(async () => { host.querySelector<HTMLButtonElement>('.dt-gc-send')!.click() })
  await settle()
  const post = server.requests.find(request => request.method === 'POST' && request.path === 'rooms/room-gw/posts')
  expect(post?.body).toMatchObject({ text: 'gateway hello' })
  expect(host.querySelector('.dt-gc-turn-own')?.textContent).toContain('gateway hello')
})

it('scopes the room index, live stream, and posts to the mounted Session', async () => {
  stubSources()
  const { host } = await render('team1', 'session-member')
  expect(server.requests.filter(request => request.path === 'rooms?sessionId=session-member')).toHaveLength(1)
  expect(server.requests.filter(request => request.path.startsWith('rooms/room-team1'))).toHaveLength(1)
  expect(sourceFor('room-team1')?.url).toBe('/orchestrator/api/rooms/room-team1/events?afterEventId=0&sessionId=session-member')
  await type(host.querySelector<HTMLTextAreaElement>('.dt-gc-textarea')!, 'scoped hello')
  await act(async () => { host.querySelector<HTMLButtonElement>('.dt-gc-send')!.click() })
  await settle()
  expect(server.requests.some(request => request.method === 'POST' && request.path === 'rooms/room-team1/posts?sessionId=session-member'))
    .toBe(true)
})

it('keeps mention chips named but inserts session ids into the body and displays names again', async () => {
  stubSources()
  const { host } = await render()
  await act(async () => { host.querySelector<HTMLButtonElement>('.dt-gc-tool-btn')!.click() })
  const writer = [...host.querySelectorAll<HTMLElement>('.dt-gc-picker-row')].find(row => row.textContent?.includes('Writer'))!
  expect(writer).toBeDefined()
  await act(async () => { writer.click() })
  const textarea = host.querySelector<HTMLTextAreaElement>('.dt-gc-textarea')!
  expect(textarea.value).toBe('@superagent-writer ')
  expect(host.querySelector('.dt-gc-at-chip')?.textContent).toContain('@Writer')
  await act(async () => { host.querySelector<HTMLButtonElement>('.dt-gc-send')!.click() })
  await settle()
  const post = server.requests.find(request => request.method === 'POST' && request.path === 'rooms/room-team1/posts')
  expect((post?.body as { text: string }).text).toBe('@superagent-writer')
  expect(host.querySelector('.dt-gc-turn-own')?.textContent).toContain('@Writer')
  expect(host.querySelector('.dt-gc-turn-own')?.textContent).not.toContain('@superagent-writer')
})

it('maps messages and members only from room live state and pulls history after room_message', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  onTestFinished(() => { vi.useRealTimers() })
  const source = stubSources()
  const detail = server.teamDetails.team1!
  server.teamDetails.team1 = { ...detail, team: { ...detail.team,
    members: [...detail.team.members, { id: 'ghost', name: 'Ghost', role: 'specialist', sessionId: 'superagent-ghost' }] } }
  const { host } = await render()
  const room = source()
  await act(async () => { room.emit('snapshot', { eventId: 1, cursor: 1 }, 1) })
  expect(host.querySelector('.dt-gc-subtitle')?.textContent).toContain('3 位成员')
  await act(async () => { host.querySelector<HTMLButtonElement>('.dt-gc-drawer-toggle')!.click() })
  expect(host.querySelector('.dt-gc-member-list')?.textContent).not.toContain('Ghost')

  const snapshot = server.rooms['room-team1']!
  snapshot.messages.push({ messageId: 'm3', seq: 3, roomId: snapshot.roomId,
    sender: { kind: 'session', sessionId: 'superagent-lead', superagentId: 'lead', name: 'Lead' },
    text: '@superagent-writer please review', createdAt: '2026-09-23T00:03:00Z' })
  await act(async () => { room.emit('room_message', { eventId: 2, messageId: 'm3' }, 2) })
  await act(async () => { await vi.advanceTimersByTimeAsync(200) })
  await settle()
  expect(server.requests.some(request => request.path === 'rooms/room-team1/messages?after=2')).toBe(true)
  expect(host.querySelector('.dt-gc-track')?.textContent).toContain('@Writer please review')
  expect(host.querySelector('.dt-gc-track')?.textContent).not.toContain('@superagent-writer')

  await act(async () => { room.emit('room_members', { eventId: 3, members: snapshot.members.slice(0, 2) }, 3) })
  expect(host.querySelector('.dt-gc-subtitle')?.textContent).toContain('1 位成员')
  expect(host.querySelector('.dt-gc-member-list')?.textContent).not.toContain('Writer')
  expect(server.requests.filter(request => request.path === 'teams/team1')).toHaveLength(1)
})

it('upserts SSE process requests, deduplicates A2A approvals, and removes a resolved request', async () => {
  const source = stubSources()
  const approval = roomApproval()
  server.a2aApprovals = [approval]
  const { host } = await render()
  const room = source()
  await act(async () => { room.emit('snapshot', { eventId: 1, cursor: 1 }, 1) })
  // The A2A read and the room request describe the same approval: only one card is rendered.
  await act(async () => { room.emit('process_request', { eventId: 2, request: approval }, 2) })
  expect(host.querySelectorAll('.dt-gc-requests .dt-pr-card')).toHaveLength(1)
  await act(async () => { room.emit('process_request_resolved', { eventId: 3, requestId: approval.requestId }, 3) })
  expect(host.querySelector('.dt-gc-requests .dt-pr-card')).toBeNull()
  expect(server.requests.filter(request => request.path === 'teams/team1')).toHaveLength(1)
})

it('dismisses an already-decided answer locally without reloading team detail', async () => {
  const source = stubSources()
  server.alreadyDecided = true
  const { host } = await render()
  const room = source()
  await act(async () => { room.emit('snapshot', { eventId: 1, cursor: 1 }, 1) })
  await act(async () => { room.emit('process_request', { eventId: 2, request: roomApproval() }, 2) })
  const approve = [...host.querySelectorAll<HTMLButtonElement>('.dt-gc-requests button')]
    .find(button => button.textContent?.trim() === zh.pendingRequestApprove)!
  await act(async () => { approve.click() })
  await settle()
  expect(server.answers[0]).toMatchObject({ sourceJobId: 'job-room', requestId: 'room-request',
    body: { outcome: 'approved', expectedAttemptId: 'attempt-room', kind: 'permission' } })
  expect(host.querySelector('.dt-gc-requests .dt-pr-card')).toBeNull()
  expect(server.requests.filter(request => request.path === 'teams/team1')).toHaveLength(1)
})

it('keeps observer-only rooms read-only even though their detail has bot members', async () => {
  stubSources()
  const detail = server.teamDetails.team1!
  server.teamDetails.team1 = { ...detail, team: { ...detail.team, observerOnly: true } }
  server.rooms['room-team1'] = { ...server.rooms['room-team1']!, viewer: { kind: 'person', name: 'You' },
    members: server.rooms['room-team1']!.members.filter(member => member.kind !== 'person'), memberCount: 3 }
  const { host } = await render()
  expect(host.querySelector('.dt-gc-composer')).toBeNull()
  expect(host.querySelector('.dt-gc-closed-bar')?.textContent).toBe(zh.groupObserverNotice)
  expect(server.requests.some(request => request.path === 'rooms/room-team1/posts')).toBe(false)
})

it('retains the last mounted Session while a global panel hides the conversation', async () => {
  const listeners = new Set<() => void>()
  let current: string | undefined = 'session-a'
  const mounted = {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const ctx = { get: (name: string) => name === 'sidebarRight' ? { mounted } : undefined }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const seen: (string | undefined)[] = []
  const emit = () => { for (const listener of [...listeners]) listener() }
  const Probe = () => { seen.push(useMountedSessionId(ctx as never)); return null }
  await act(async () => { root.render(<Probe />) })
  expect(seen.at(-1)).toBe('session-a')
  await act(async () => { current = undefined; emit() })
  expect(seen.at(-1)).toBe('session-a')
  await act(async () => { current = 'session-b'; emit() })
  expect(seen.at(-1)).toBe('session-b')
  await act(async () => { root.unmount() })
  host.remove()
})

it('binds the scoped sidebarRight service at activation and retains the session before the group panel opens', async () => {
  const listeners = new Set<() => void>()
  let current: string | undefined = 'session-scoped'
  const mounted = {
    getSnapshot: () => current,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const ctx = {
    inject: (_deps: string[], callback: (child: unknown) => void) => {
      callback({ sidebarRight: { mounted } })
      return { dispose: () => {} }
    },
    get: () => undefined,
  }
  const dispose = installMountedSessionSource(ctx as never)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const seen: (string | undefined)[] = []
  const Probe = () => { seen.push(useMountedSessionId(ctx as never)); return null }
  current = undefined
  for (const listener of [...listeners]) listener()
  await act(async () => { root.render(<Probe />) })
  expect(seen.at(-1)).toBe('session-scoped')
  await act(async () => { root.unmount() })
  host.remove()
  dispose()
})

it('falls back to unscoped GET rooms when the mounted session is not a member of the clicked group', async () => {
  stubSources()
  const baseFetch = globalThis.fetch
  const scopedEmptyCalls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const url = new URL(raw, 'http://127.0.0.1:3082')
    if (url.pathname === '/orchestrator/api/rooms' && url.searchParams.get('sessionId') === 'non-member') {
      scopedEmptyCalls.push(url.pathname + url.search)
      return new Response(JSON.stringify({ rooms: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.pathname.startsWith('/orchestrator/api/rooms/') && url.searchParams.get('sessionId') === 'non-member') {
      return new Response(JSON.stringify({ error: 'Room not found' }), { status: 404, headers: { 'content-type': 'application/json' } })
    }
    return baseFetch(input, init)
  }))

  const { host } = await render('team1', 'non-member')
  expect(scopedEmptyCalls).toEqual(['/orchestrator/api/rooms?sessionId=non-member'])
  expect(server.requests.filter(request => request.path === 'rooms')).toHaveLength(1)
  expect(server.requests.filter(request => request.path === 'rooms/room-team1?includeApprovals=0')).toHaveLength(1)
  expect(server.requests.some(request => request.path.includes('sessionId=non-member'))).toBe(false)
  expect(sourceFor('room-team1')?.url).toBe('/orchestrator/api/rooms/room-team1/events?afterEventId=0')
  expect(host.textContent).not.toContain(zh.groupSelectHint)
  expect(host.querySelector('.dt-gc-track')?.textContent).toContain('分一下工')
  expect(host.querySelector('.dt-gc-track')?.textContent).toContain('已开工')

  await type(host.querySelector<HTMLTextAreaElement>('.dt-gc-textarea')!, 'fallback post')
  await act(async () => { host.querySelector<HTMLButtonElement>('.dt-gc-send')!.click() })
  await settle()
  expect(server.requests.some(request => request.method === 'POST' && request.path === 'rooms/room-team1/posts')).toBe(true)
  expect(host.querySelector('.dt-gc-turn-own')?.textContent).toContain('fallback post')
})

it('shows the error and a working Retry button when GET rooms fails', async () => {
  stubSources()
  const baseFetch = globalThis.fetch
  let failRooms = true
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const url = new URL(raw, 'http://127.0.0.1:3082')
    if (url.pathname === '/orchestrator/api/rooms' && failRooms) {
      failRooms = false
      return new Response(JSON.stringify({ error: 'Room index temporarily unavailable' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }
    return baseFetch(input, init)
  }))

  const { host } = await render('team1')
  const alert = host.querySelector<HTMLElement>('.dt-error[role="alert"]')
  expect(alert?.textContent).toContain('Room index temporarily unavailable')
  expect(host.textContent).not.toContain(zh.groupSelectHint)

  const retry = [...host.querySelectorAll<HTMLButtonElement>('button')]
    .find(button => button.textContent?.trim() === zh.directRetry)
  expect(retry).toBeDefined()

  await act(async () => { retry!.click() })
  await settle()
  expect(host.querySelector('.dt-error[role="alert"]')).toBeNull()
  expect(host.querySelector('.dt-gc-track')?.textContent).toContain('分一下工')
})

it('renders Turn Navigator when >= 2 messages exist and native running indicator when a member is working', async () => {
  stubSources()
  setDshPrimitivesForTest({
    StateDot: ({ state, size }) => <span data-testid="native-state-dot" data-state={state} data-size={String(size)} />,
    TextShimmer: ({ children, active }) => <span data-testid="native-text-shimmer" data-active={String(active)}>{children}</span>,
  })
  server.a2aTasks = [
    { jobId: 'job-working', originSessionId: 'superagent-writer', executionStatus: 'running', title: 'Draft copy' },
  ]
  const { host } = await render('team1')

  // Turn Navigator renders in .dt-gc-viewport when >= 2 messages exist.
  const nav = host.querySelector<HTMLElement>('.dt-gc-viewport [data-testid="dt-group-turn-nav"]')!
  expect(nav).not.toBeNull()
  const ticks = [...nav.querySelectorAll<HTMLButtonElement>('.dt-dr-nav-mark')]
  expect(ticks).toHaveLength(2)
  expect(ticks[1]!.getAttribute('aria-current')).toBe('true')

  // Focusing the first tick opens the preview tooltip; clicking scrolls the first turn into view.
  await act(async () => { ticks[0]!.focus() })
  const preview = nav.querySelector<HTMLElement>('[data-testid="dt-group-turn-preview"]')
  expect(preview?.textContent).toContain('分一下工')

  const firstTurn = host.querySelector<HTMLElement>('[data-turn-id="m1"]')!
  expect(firstTurn).not.toBeNull()
  const scrollIntoView = vi.fn()
  firstTurn.scrollIntoView = scrollIntoView
  await act(async () => { ticks[0]!.click() })
  expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
  expect(ticks[0]!.getAttribute('aria-current')).toBe('true')

  // Native running indicator renders at the bottom of .dt-gc-track using DshStateDot + DshTextShimmer.
  const runningEl = host.querySelector<HTMLElement>('.dt-gc-track [data-testid="dt-group-running"]')!
  expect(runningEl).not.toBeNull()
  expect(runningEl.getAttribute('role')).toBe('listitem')
  expect(runningEl.querySelector('[data-testid="native-state-dot"]')?.getAttribute('data-state')).toBe('ongoing')
  expect(runningEl.querySelector('[data-testid="native-state-dot"]')?.getAttribute('data-size')).toBe('14')
  expect(runningEl.querySelector('[data-testid="native-text-shimmer"]')?.getAttribute('data-active')).toBe('true')
  expect(runningEl.querySelector('[data-testid="native-text-shimmer"]')?.textContent).toContain('1 位成员执行中')
})

it('paints cached group transcript on frame 0 while rooms, teams, detail, and snapshot requests are still pending', async () => {
  stubSources()
  // Warm both the room snapshot sessionStorage cache and team summary cache via an initial render.
  const first = await render('team1')
  first.unmount()
  clearRoomLiveMemoryCache()
  primeGroupTeam(server.teams.teams[0])

  // Hold all subsequent network reads so we can assert frame-0 SWR paint before any response arrives.
  const baseFetch = globalThis.fetch
  const pendingResolvers: Array<() => void> = []
  vi.stubGlobal('fetch', vi.fn((input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>(resolve => {
      pendingResolvers.push(() => { void Promise.resolve(baseFetch(input, init)).then(resolve) })
    }),
  ))

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}><GroupChatPage teamId="team1" /></PanelProvider>)
  })

  // Frame 0: cached transcript is already rendered while network requests are still pending.
  expect(pendingResolvers.length).toBeGreaterThan(0)
  expect(host.querySelector('.dt-gc-track')?.textContent).toContain('分一下工')
  expect(host.querySelector('.dt-gc-track')?.textContent).toContain('已开工')
  expect(host.querySelector('[data-testid="dt-group-syncing"]')).not.toBeNull()

  // Release pending requests so background revalidation finishes cleanly.
  for (const release of pendingResolvers) release()
  await settle()
  expect(host.querySelector('[data-testid="dt-group-syncing"]')).toBeNull()
})

it('omits the chevron-left back button from Group Chat header while keeping settings wired to onOpenManage', async () => {
  stubSources()
  const onOpenManage = vi.fn()
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanups.push(() => { act(() => { root.unmount() }); host.remove() })

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}><GroupChatPage teamId="team1" onOpenManage={onOpenManage} /></PanelProvider>)
  })
  await settle()

  expect(host.querySelector('[data-testid="dt-gc-back"]')).toBeNull()
  const settingsBtn = host.querySelector<HTMLButtonElement>(`header.dt-gc-header button[aria-label="${zh.groupOpenSettings}"]`)
  expect(settingsBtn).not.toBeNull()
  await act(async () => { settingsBtn!.click() })
  expect(onOpenManage).toHaveBeenCalledTimes(1)
})
