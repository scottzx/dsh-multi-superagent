// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DirectRoomPage, clearDirectRoomCache, primeDirectRoom } from '../src/client/direct-room.tsx'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { Roster } from '../src/client/roster.tsx'
import { clearRoomLiveCache } from '../src/client/room-live.ts'
import { stripTrailingRoomMention } from '../src/client/room-view.ts'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

class StubEventSource {
  addEventListener() {}
  close() {}
}

let cleanup: (() => void) | undefined

beforeEach(() => {
  clearDirectRoomCache()
  clearRoomLiveCache()
  server.superagents = {
    superagents: [
      { id: 'me', name: 'You', role: 'human', sessionId: 'person-seat' },
      { id: 'alice', name: 'Alice', role: 'specialist', layer: 'pm', resident: true, builtin: true, sessionId: 'superagent-alice' },
      { id: 'pm-1acp', name: '1ACP PM', role: 'specialist', layer: 'pm', resident: true, sessionId: 'session-pm-1acp' },
      { id: 'dev-1', name: 'Dev', role: 'specialist', layer: 'specialist', roleKind: 'developer', resident: true, sessionId: 'superagent-dev-1' },
      { id: 'comp-1', name: 'Companion', role: 'specialist', layer: 'specialist', roleKind: 'companion', resident: true, sessionId: 'superagent-comp-1' },
    ],
  }
  server.rooms['room-direct-pm-1acp'] = {
    roomId: 'room-direct-pm-1acp',
    title: '1ACP PM',
    kind: 'direct',
    directSuperagentId: 'pm-1acp',
    directSessionId: 'session-pm-1acp',
    createdAt: '2026-12-21T08:00:00Z',
    createdBySessionId: 'session-pm-1acp',
    maxAutoHops: 8,
    autoHops: 0,
    viewer: { kind: 'person', name: 'You' },
    members: [
      { kind: 'person', name: 'You' },
      { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
    ],
    memberCount: 2,
    messages: [
      {
        messageId: 'm1',
        seq: 1,
        roomId: 'room-direct-pm-1acp',
        sender: { kind: 'person', name: 'You' },
        text: '帮我看下进度 @session-pm-1acp',
        createdAt: '2026-12-21T08:01:00Z',
      },
      {
        messageId: 'm2',
        seq: 2,
        roomId: 'room-direct-pm-1acp',
        sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
        text: '已完成 1.1.35 发布验收。',
        createdAt: '2026-12-21T08:02:00Z',
      },
    ],
  }
  vi.stubGlobal('EventSource', StubEventSource)
})

afterEach(() => {
  cleanup?.()
  cleanup = undefined
})

it('strips trailing auto-injected @mentions without touching inline mentions', () => {
  expect(stripTrailingRoomMention('帮我看下进度 @session-pm-1acp', ['session-pm-1acp'])).toBe('帮我看下进度')
  expect(stripTrailingRoomMention('请和 @alice 对齐 @session-pm-1acp', ['session-pm-1acp'])).toBe('请和 @alice 对齐')
})

it('renders DirectRoomPage cleanly, strips trailing @mention, sends without manual @, and opens native session', async () => {
  const opened: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)} openSession={async id => { opened.push(id) }}>
      <DirectRoomPage superagentId="pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const trackText = host.querySelector('.dt-gc-track')?.textContent ?? ''
  expect(trackText).toContain('帮我看下进度')
  expect(trackText).not.toContain('@session-pm-1acp')
  expect(trackText).toContain('已完成 1.1.35 发布验收。')

  const textarea = host.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!
  await type(textarea, '收到，下一步推进 Stage 1')
  const sendBtn = host.querySelector<HTMLButtonElement>('button.dt-gc-send')!
  await act(async () => { sendBtn.click() })
  await settle()

  const post = server.requests.find(request => request.method === 'POST' && request.path === 'rooms/room-direct-pm-1acp/posts')
  expect(post?.body).toMatchObject({ text: '收到，下一步推进 Stage 1' })

  const nativeBtn = host.querySelector<HTMLButtonElement>('[data-testid="dt-direct-open-native"]')!
  await act(async () => { nativeBtn.click() })
  expect(opened).toEqual(['session-pm-1acp'])
})

it('routes resident PM clicks in Roster to openDirect while keeping Bob, specialists, and companions on openSession', async () => {
  server.workspaceRoster = {
    tree: {
      root: { id: 'alice', name: 'Alice', cwd: '/state', level: 0, layer: 'pm', status: 'active', compressed: false, depth: 0, sessionId: 'superagent-alice', superagentId: 'alice' },
      nodes: [
        { id: 'pm-1acp', name: '1ACP PM', cwd: '/proj/1acp', level: 1, layer: 'pm', status: 'active', compressed: false, depth: 1, sessionId: 'session-pm-1acp', superagentId: 'pm-1acp' },
        { id: 'dev-1', name: 'Dev', cwd: '/proj/1acp', level: 1, layer: 'specialist', roleKind: 'developer', status: 'active', compressed: false, depth: 1, sessionId: 'superagent-dev-1', superagentId: 'dev-1' },
        { id: 'comp-1', name: 'Companion', cwd: '/proj/1acp', level: 1, layer: 'specialist', roleKind: 'companion', status: 'active', compressed: false, depth: 1, sessionId: 'superagent-comp-1', superagentId: 'comp-1' },
      ],
    } as NonNullable<typeof server.workspaceRoster>['tree'],
    active: [],
    archived: [],
  }
  const openedSessions: string[] = []
  const openedDirects: string[] = []
  const sessions = {
    list: {
      getSnapshot: () => ({
        phase: 'ready',
        byId: {
          master: {},
          'superagent-alice': {},
          'session-pm-1acp': {},
          'superagent-dev-1': {},
          'superagent-comp-1': {},
        },
      }),
      subscribe: () => () => {},
    },
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)} openSession={async id => { openedSessions.push(id) }}>
      <Roster wide sessions={sessions} openDirect={id => { openedDirects.push(id) }} />
    </PanelProvider>)
  })
  await settle()

  await act(async () => { host.querySelector<HTMLButtonElement>('.dt-ws-root-row')!.click() })
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-node-id="pm-1acp"] button')!.click() })
  await act(async () => { host.querySelector<HTMLButtonElement>('.dt-roster-bob')!.click() })
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-node-id="dev-1"] button')!.click() })
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-node-id="comp-1"] button')!.click() })

  expect(openedDirects).toEqual(['alice', 'pm-1acp'])
  expect(openedSessions).toEqual(['master', 'superagent-dev-1', 'superagent-comp-1'])
})

it('skips POST direct-room when directRoomId is preloaded and paints cached messages immediately on revisit', async () => {
  const pmWithDirect = { ...server.superagents.superagents.find(row => row.id === 'pm-1acp')!, directRoomId: 'room-direct-pm-1acp' }
  server.superagents.superagents = server.superagents.superagents.map(row =>
    row.id === 'pm-1acp' ? pmWithDirect : row,
  )
  primeDirectRoom(pmWithDirect)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomPage superagentId="pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  expect(server.requests.some(request => request.method === 'POST' && request.path.includes('direct-room'))).toBe(false)
  expect(host.querySelector('.dt-gc-track')?.textContent).toContain('已完成 1.1.35 发布验收。')

  // Unmount and remount: SWR cache must render the cached messages immediately without waiting for network.
  act(() => { root.unmount() })
  const root2 = createRoot(host)
  cleanup = () => { act(() => { root2.unmount() }); host.remove() }
  act(() => {
    root2.render(<PanelProvider t={translator(zh)}>
      <DirectRoomPage superagentId="pm-1acp" />
    </PanelProvider>)
  })
  expect(host.querySelector('.dt-gc-track')?.textContent).toContain('已完成 1.1.35 发布验收。')
  expect(host.textContent).not.toContain(zh.loading)
  await settle()
})
