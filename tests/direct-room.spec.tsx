// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clearDirectModeCache, getDirectMode, setDirectMode } from '../src/client/direct-mode.ts'
import { setDshPrimitivesForTest } from '../src/client/dsh-primitives.tsx'
import { DirectModeToggleAction, installMountedSessionSource, useSidebarRight } from '../src/client/index.tsx'
import { DirectRoomEmbed, DirectTimelineDock, clearDirectRoomCache, measureDirectTimeline, primeDirectRoom } from '../src/client/direct-room.tsx'
import { MessageTurn } from '../src/client/group-chat.tsx'
import { zh } from '../src/client/locales.ts'
import { PanelProvider, publishSharedPanelState } from '../src/client/provider.tsx'
import { Roster } from '../src/client/roster.tsx'
import { clearRoomComposerDrafts } from '../src/client/room-composer.tsx'
import { clearRoomLiveCache } from '../src/client/room-live.ts'
import { clearTopicUnreadCache, getTopicReadWatermark, seedTopicBaselines, TOPIC_UNREAD_STORAGE_KEY } from '../src/client/room-topics.ts'
import { ROOM_UNREAD_STORAGE_KEY, getRoomReadSeq, markRoomRead, resetRoomUnreadMemory } from '../src/client/room-unread.ts'
import { stripTrailingRoomMention } from '../src/client/room-view.ts'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

class StubEventSource {
  addEventListener() {}
  close() {}
}

let cleanup: (() => void) | undefined

function mountNativeSessionScaffold(sessionId: string): {
  content: HTMLElement
  scroll: HTMLElement
  aside: HTMLElement
  composerSeat: HTMLElement
} {
  const root = document.createElement('div')
  const content = document.createElement('div')
  content.setAttribute('data-conversation-content', '')
  content.setAttribute('data-conversation-session', sessionId)
  const scroll = document.createElement('div')
  scroll.setAttribute('data-conversation-scroll', '')
  const views = document.createElement('div')
  const frame = document.createElement('div')
  const aside = document.createElement('div')
  aside.setAttribute('data-chat-aside', '')
  frame.append(aside)
  views.append(frame)
  const composerSeat = document.createElement('div')
  composerSeat.setAttribute('data-composer-seat', '')
  scroll.append(views, composerSeat)
  content.append(scroll)
  root.append(content)
  document.body.append(root)
  return { content, scroll, aside, composerSeat }
}

beforeEach(() => {
  clearDirectRoomCache()
  clearDirectModeCache()
  clearRoomLiveCache()
  clearRoomComposerDrafts()
  clearTopicUnreadCache()
  resetRoomUnreadMemory()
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
        topicId: 'm1',
        roomId: 'room-direct-pm-1acp',
        sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
        text: '已完成 1.1.35 发布验收。',
        createdAt: '2026-12-21T08:02:00Z',
      },
    ],
  }
  vi.stubGlobal('EventSource', StubEventSource)
})

/** Enter the fixture's only topic from the 1:1 lobby (the flat-topic UI replaces the old whole-room transcript). */
async function enterTopic(scaffold: { scroll: HTMLElement }, topicId = 'm1'): Promise<void> {
  const open = scaffold.scroll.querySelector<HTMLButtonElement>(`.dt-dr-topic-card[data-topic-id="${topicId}"] .dt-dr-topic-open`)
  expect(open).not.toBeNull()
  await act(async () => { open!.click() })
  await settle()
}

/** Reload the live room snapshot through the composer's `/refresh` slash command. */
async function refreshRoom(scaffold: { composerSeat: HTMLElement }): Promise<void> {
  const textarea = scaffold.composerSeat.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!
  await type(textarea, '/refresh')
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await settle()
}

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  setDshPrimitivesForTest(undefined)
  publishSharedPanelState(undefined)
})

it('strips trailing auto-injected @mentions without touching inline mentions', () => {
  expect(stripTrailingRoomMention('帮我看下进度 @session-pm-1acp', ['session-pm-1acp'])).toBe('帮我看下进度')
  expect(stripTrailingRoomMention('请和 @alice 对齐 @session-pm-1acp', ['session-pm-1acp'])).toBe('请和 @alice 对齐')
})

it('embeds DirectRoomEmbed inside the native Session scroll container, preserves chat aside, strips trailing @mention, and sends without manual @', async () => {
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  await enterTopic(scaffold)
  expect(scaffold.scroll.getAttribute('data-dt-direct-active')).toBe('true')
  expect(scaffold.scroll.querySelector('[data-chat-aside]')).toBe(scaffold.aside)
  const overlay = scaffold.scroll.querySelector('.dt-dr-overlay')!
  expect(overlay).not.toBeNull()
  const trackEl = overlay.querySelector('.dt-gc-track')!
  expect(trackEl.tagName).toBe('DIV')
  expect(trackEl.getAttribute('role')).toBe('list')
  const trackText = trackEl.textContent ?? ''
  expect(trackText).toContain('帮我看下进度')
  expect(trackText).not.toContain('@session-pm-1acp')
  expect(trackText).toContain('已完成 1.1.35 发布验收。')
  const assistant = [...overlay.querySelectorAll('.dt-gc-turn')].find(turn => turn.textContent?.includes('已完成 1.1.35'))!
  expect(assistant.tagName).toBe('DIV')
  expect(assistant.getAttribute('role')).toBe('listitem')
  expect(assistant.classList.contains('dt-gc-turn-no-avatar')).toBe(true)
  expect(assistant.querySelector('.dt-gc-avatar')).toBeNull()
  expect(assistant.querySelector('.dt-gc-turn-head')).toBeNull()
  expect(assistant.querySelector('.dt-gc-turn-foot')).not.toBeNull()
  const ownTurn = overlay.querySelector('.dt-gc-turn-own')!
  expect(ownTurn.querySelector('.dt-gc-avatar')).toBeNull()
  expect(ownTurn.querySelector('.dt-gc-turn-head')).toBeNull()
  expect(ownTurn.querySelector('.dt-gc-turn-foot')).toBeNull()

  const textarea = scaffold.composerSeat.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!
  await type(textarea, '收到，下一步推进 Stage 1')
  const sendBtn = scaffold.composerSeat.querySelector<HTMLButtonElement>('button.dt-gc-send')!
  await act(async () => { sendBtn.click() })
  await settle()

  const post = server.requests.find(request => request.method === 'POST' && request.path === 'rooms/room-direct-pm-1acp/posts')
  expect(post?.body).toMatchObject({ text: '收到，下一步推进 Stage 1' })

  // SessionPanel aside wrapper must outrank `.dt-dr-overlay` (z-index: 8) and `[data-composer-seat]` (z-index: 9) so clicking 「会话面板」 stays visible.
  const css = readFileSync(join(import.meta.dirname, '..', 'src', 'client', 'group-chat.css'), 'utf8')
  expect(css).toMatch(/\[data-conversation-scroll\]\[data-dt-direct-active='true'\]\s*>\s*:not\(\.dt-dr-overlay\):not\(\[data-composer-seat\]\)\s*>\s*\*[\s\S]*?z-index:\s*10\s*!important/)
})

it('keeps group-chat avatars while direct-room turns and the H5 header share one row', async () => {
  const groupChatStyles = readFileSync(join(process.cwd(), 'src/client/group-chat.css'), 'utf8')
  expect(groupChatStyles).toContain(".dt-dr-overlay[data-direct-room='true'] .dt-gc-turn:not(.dt-gc-turn-own) > .dt-gc-avatar { display: none; }")
  expect(groupChatStyles).toContain('[data-sidebar-drawer] [data-global-panel]:has(.dt-gc-shell)')
  expect(groupChatStyles).toContain('padding-top: 0;')
  expect(groupChatStyles).toContain('padding: 6px 8px 6px 48px;')
  expect(groupChatStyles).toContain('flex-wrap: nowrap;')
  expect(groupChatStyles).not.toContain(".dt-gc-track .dt-gc-avatar { display: none")
  expect(groupChatStyles).toContain("[data-conversation-scroll][data-dt-direct-active='true'] > :not(.dt-dr-overlay):not([data-composer-seat]) > *")
  expect(groupChatStyles).toContain('position: absolute !important;')
  expect(groupChatStyles).not.toContain('div:has(> [data-chat-aside]) {\n  flex: 0 0 0 !important;\n  height: 0 !important;')

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <ul>
        <MessageTurn message={{ id: 'g1', from: 'pm-1acp', fromName: '1ACP PM', text: '群聊仍保留头像', at: '2026-12-21T08:02:00Z', kind: 'discussion' }} members={[]} />
        <MessageTurn message={{ id: 'd1', from: 'pm-1acp', fromName: '1ACP PM', text: '直聊不显示头像', at: '2026-12-21T08:02:00Z', kind: 'discussion' }} members={[]} showAvatar={false} />
      </ul>
    </PanelProvider>)
  })
  const turns = [...host.querySelectorAll('.dt-gc-turn')]
  expect(turns[0]?.querySelector('.dt-gc-avatar')).not.toBeNull()
  expect(turns[0]?.querySelector('.dt-gc-who')?.textContent).toBe('1ACP PM')
  expect(turns[0]?.classList.contains('dt-gc-turn-no-avatar')).toBe(false)
  expect(turns[1]?.querySelector('.dt-gc-avatar')).toBeNull()
  expect(turns[1]?.querySelector('.dt-gc-who')).toBeNull()
  expect(turns[1]?.classList.contains('dt-gc-turn-no-avatar')).toBe(true)
  expect(turns[1]?.textContent).toContain('直聊不显示头像')
})

it('hides the embedded direct room overlay when a non-chat conversation tab is selected', async () => {
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const tabList = document.createElement('div')
  tabList.setAttribute('data-conversation-tabs', '')
  const chatTab = document.createElement('button')
  chatTab.setAttribute('role', 'tab')
  chatTab.setAttribute('aria-selected', 'false')
  const statsTab = document.createElement('button')
  statsTab.setAttribute('role', 'tab')
  statsTab.setAttribute('aria-selected', 'true')
  tabList.append(chatTab, statsTab)
  scaffold.content.parentElement!.prepend(tabList)
  // On non-chat tabs, DSH unmounts ChatView so `[data-chat-aside]` is absent.
  scaffold.aside.remove()

  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  expect(scaffold.scroll.hasAttribute('data-dt-direct-active')).toBe(false)
  expect(scaffold.scroll.querySelector('.dt-dr-overlay')).toBeNull()
})

it('uses one header toggle button to switch a resident PM between direct room and native session', async () => {
  publishSharedPanelState({ superagents: server.superagents.superagents } as never)
  setDirectMode('session-pm-1acp', 'direct')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  await act(async () => {
    root.render(<DirectModeToggleAction t={translator(zh)} sessionId="session-pm-1acp" />)
  })
  await settle()

  const toggleBtn = host.querySelector<HTMLButtonElement>('[data-testid="dt-native-direct-toggle"]')!
  expect(toggleBtn).not.toBeNull()
  expect(toggleBtn.textContent).toContain(zh.directOpenNativeSession)
  expect(toggleBtn.getAttribute('aria-pressed')).toBe('true')

  await act(async () => { toggleBtn.click() })
  expect(getDirectMode('session-pm-1acp')).toBe('native')
  expect(toggleBtn.textContent).toContain(zh.directBackToDirect)
  expect(toggleBtn.getAttribute('aria-pressed')).toBe('false')

  await act(async () => { toggleBtn.click() })
  expect(getDirectMode('session-pm-1acp')).toBe('direct')
  expect(toggleBtn.textContent).toContain(zh.directOpenNativeSession)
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
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  expect(server.requests.some(request => request.method === 'POST' && request.path.includes('direct-room'))).toBe(false)
  expect(scaffold.scroll.querySelector('[data-testid="dt-direct-lobby"]')?.textContent).toContain('已完成 1.1.35 发布验收。')

  // Unmount and remount: SWR cache must render the cached messages immediately without waiting for network.
  act(() => { root.unmount() })
  const root2 = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root2.unmount() }); scaffold.content.parentElement?.remove() }
  act(() => {
    root2.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  expect(scaffold.scroll.querySelector('[data-testid="dt-direct-lobby"]')?.textContent).toContain('已完成 1.1.35 发布验收。')
  expect(scaffold.scroll.textContent).not.toContain(zh.loading)
  await settle()
})

it('shows a live running loading indicator in DirectRoomEmbed when sessionStatus updates and a waiting cue after send', async () => {
  const listeners = new Set<() => void>()
  let running = false
  const status = {
    getSnapshot: () => new Map([['session-pm-1acp', { running }]]),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const emit = (next: boolean) => {
    running = next
    for (const listener of listeners) listener()
  }

  publishSharedPanelState({ superagents: server.superagents.superagents } as never)
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" status={status} />
    </PanelProvider>)
  })
  await settle()

  expect(scaffold.scroll.querySelector('[data-testid="dt-direct-running"]')).toBeNull()

  // Live sessionStatus flips to running -> loading indicator appears immediately without polling.
  await act(async () => { emit(true) })
  expect(scaffold.scroll.querySelector('[data-testid="dt-direct-running"]')?.textContent).toContain(zh.directRunning)

  // Live sessionStatus flips back to idle -> indicator disappears.
  await act(async () => { emit(false) })
  expect(scaffold.scroll.querySelector('[data-testid="dt-direct-running"]')).toBeNull()

  // Sending a message immediately displays the waiting indicator until a reply arrives or PM finishes a run.
  const textarea = scaffold.composerSeat.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!
  await type(textarea, '查一下构建状态')
  const sendBtn = scaffold.composerSeat.querySelector<HTMLButtonElement>('button.dt-gc-send')!
  await act(async () => { sendBtn.click() })
  await settle()
  expect(scaffold.scroll.querySelector('[data-testid="dt-direct-running"]')?.textContent).toContain(zh.directWaitingReply)
})

it('shows a pulsing running dot on DirectModeToggleAction while the PM session is running', async () => {
  const listeners = new Set<() => void>()
  let running = true
  const status = {
    getSnapshot: () => new Map([['session-pm-1acp', { running }]]),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const mockCtx = {
    get: (name: string) => name === 'uiSession.sessionStatus' ? status : undefined,
  }
  publishSharedPanelState({ superagents: server.superagents.superagents } as never)
  setDirectMode('session-pm-1acp', 'native')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  await act(async () => {
    root.render(<DirectModeToggleAction t={translator(zh)} sessionId="session-pm-1acp" ctx={mockCtx as never} />)
  })
  await settle()
  expect(host.querySelector('[data-testid="dt-native-direct-running-dot"]')).not.toBeNull()

  await act(async () => {
    running = false
    for (const listener of listeners) listener()
  })
  expect(host.querySelector('[data-testid="dt-native-direct-running-dot"]')).toBeNull()
})

it('opens slash menu on /, filters and inserts templates, guards IME, and runs /native, /refresh, and /clear actions', async () => {
  setDirectMode('session-pm-1acp', 'direct')
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const textarea = scaffold.composerSeat.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!

  // Typing `/` opens the slash menu listbox with all commands.
  await type(textarea, '/')
  const menu = scaffold.composerSeat.querySelector<HTMLElement>('.dt-slash-menu[role="listbox"]')
  expect(menu).not.toBeNull()
  expect(menu!.querySelectorAll('[role="option"]').length).toBe(8)

  // ArrowDown / ArrowUp cycle selection with wrap-around.
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
  })
  const wrappedOptions = [...menu!.querySelectorAll('[role="option"]')]
  expect(wrappedOptions.at(-1)?.getAttribute('aria-selected')).toBe('true')
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
  })
  expect(menu!.querySelectorAll('[role="option"]')[0]?.getAttribute('aria-selected')).toBe('true')

  // Escape closes menu without clearing text.
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  expect(scaffold.composerSeat.querySelector('.dt-slash-menu')).toBeNull()
  expect(textarea.value).toBe('/')

  // Typing `/st` filters to `/status`; IME composing Enter must be ignored.
  await type(textarea, '/st')
  const filtered = scaffold.composerSeat.querySelectorAll('[role="option"]')
  expect(filtered).toHaveLength(1)
  expect(filtered[0]?.textContent).toContain('/status')

  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229, bubbles: true, cancelable: true }))
  })
  expect(textarea.value).toBe('/st')
  expect(scaffold.composerSeat.querySelector('.dt-slash-menu')).not.toBeNull()

  // Real Enter inserts the `/status` template text and closes menu.
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  expect(textarea.value).toBe(zh.slashCmdStatusTemplate)
  expect(scaffold.composerSeat.querySelector('.dt-slash-menu')).toBeNull()

  // `/clear` clears the composer draft.
  await type(textarea, '/clear')
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  expect(textarea.value).toBe('')
  expect(scaffold.composerSeat.querySelector('.dt-slash-menu')).toBeNull()

  // `/refresh` reloads the direct room and clears `/refresh`.
  const isRoomSnapshotGet = (req: { method: string; path: string }) =>
    req.method === 'GET' && req.path.split('?')[0] === 'rooms/room-direct-pm-1acp'
  const beforeReloads = server.requests.filter(isRoomSnapshotGet).length
  await type(textarea, '/refresh')
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await settle()
  const afterReloads = server.requests.filter(isRoomSnapshotGet).length
  expect(afterReloads).toBeGreaterThan(beforeReloads)
  expect(textarea.value).toBe('')

  // `/native` switches the PM to native mode and clears `/native`.
  await type(textarea, '/native')
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  expect(getDirectMode('session-pm-1acp')).toBe('native')
  expect(textarea.value).toBe('')
})

it('renders markdown hr dividers in Direct Room, includes typography/slash CSS rules, and marks room read on mount', async () => {
  server.rooms['room-direct-pm-1acp']!.messages.push({
    messageId: 'm3',
    seq: 5,
    topicId: 'm1',
    roomId: 'room-direct-pm-1acp',
    sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
    text: '第一段总结\n\n---\n\n第二段计划',
    createdAt: '2026-12-21T08:03:00Z',
  })

  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  await enterTopic(scaffold)
  const overlay = scaffold.scroll.querySelector('.dt-dr-overlay')!
  const hr = overlay.querySelector('hr.dt-md-hr')
  expect(hr).not.toBeNull()
  expect(overlay.textContent).not.toContain('---')

  // Direct Room mounting with messages advances the stored read watermark to max seq (5).
  const savedRead = JSON.parse(localStorage.getItem(ROOM_UNREAD_STORAGE_KEY) ?? '{}') as Record<string, number>
  expect(savedRead['room-direct-pm-1acp']).toBe(5)

  const css = readFileSync(join(import.meta.dirname, '..', 'src', 'client', 'group-chat.css'), 'utf8')
  expect(css).toContain('.dt-md-hr')
  expect(css).toContain('.dt-dr-overlay .dt-gc-prose')
  expect(css).not.toContain('.dt-dr-overlay .dt-gc-turn-own:not(:first-child)')
  expect(css).toContain('.dt-gc-prose ul { list-style-type: disc; }')
  expect(css).toContain('.dt-gc-prose ul ul { list-style-type: circle; }')
  expect(css).toContain('.dt-gc-turn-foot')
  expect(css).toContain('.dt-slash-menu')
  expect(css).toContain('body[data-ds-dark-theme] .dt-slash-menu')
})

it('renders DshStateDot + DshTextShimmer when running and hides redundant per-turn assistant name in 1:1 Direct Room', async () => {
  setDshPrimitivesForTest({
    StateDot: ({ state, size }) => <span data-testid="native-state-dot" data-state={state} data-size={String(size)} />,
    TextShimmer: ({ children, active }) => <span data-testid="native-text-shimmer" data-active={String(active)}>{children}</span>,
    MarkdownDelegateProvider: ({ children }) => <div data-testid="native-md-delegate">{children}</div>,
    MarkdownText: ({ text }) => <div data-testid="native-md-text">{text}</div>,
    UserMessageBubble: ({ children, className }) => <div data-testid="native-user-bubble" className={className}>{children}</div>,
    UserTextRun: ({ text }) => <span data-testid="native-user-text">{text}</span>,
  })
  const status = {
    getSnapshot: () => new Map([['session-pm-1acp', { running: true }]]),
    subscribe: () => () => {},
  }
  publishSharedPanelState({ superagents: server.superagents.superagents } as never)
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" status={status} />
    </PanelProvider>)
  })
  await settle()

  await enterTopic(scaffold)
  const overlay = scaffold.scroll.querySelector('.dt-dr-overlay')!
  const runningEl = overlay.querySelector('[data-testid="dt-direct-running"]')!
  expect(runningEl.tagName).toBe('DIV')
  expect(runningEl.getAttribute('role')).toBe('listitem')
  expect(runningEl.querySelector('[data-testid="native-state-dot"]')?.getAttribute('data-state')).toBe('ongoing')
  expect(runningEl.querySelector('[data-testid="native-state-dot"]')?.getAttribute('data-size')).toBe('14')
  expect(runningEl.querySelector('[data-testid="native-text-shimmer"]')?.getAttribute('data-active')).toBe('true')
  expect(runningEl.querySelector('[data-testid="native-text-shimmer"]')?.textContent).toBe(zh.directRunning)

  // 1:1 assistant turns omit redundant per-turn speaker name while using native MarkdownText and UserMessageBubble+UserTextRun.
  expect(overlay.querySelector('.dt-gc-who')).toBeNull()
  expect(overlay.querySelector('[data-testid="native-md-text"]')?.textContent).toContain('已完成 1.1.35 发布验收。')
  expect(overlay.querySelector('[data-testid="native-user-bubble"] [data-testid="native-user-text"]')?.textContent).toContain('帮我看下进度')
})

it('renders Direct Room Turn Navigator when >= 2 messages exist, previews on hover/focus, and scrolls to clicked turn', async () => {
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  await enterTopic(scaffold)
  const overlay = scaffold.scroll.querySelector('.dt-dr-overlay')!
  const nav = overlay.querySelector<HTMLElement>('[data-testid="dt-direct-turn-nav"]')!
  expect(nav).not.toBeNull()
  const marksContainer = nav.querySelector<HTMLElement>('.dt-dr-nav-marks')!
  expect(marksContainer.style.height).toBe('20px')

  const ticks = [...nav.querySelectorAll<HTMLButtonElement>('.dt-dr-nav-mark')]
  expect(ticks).toHaveLength(2)
  expect(ticks[0]!.style.top).toBe('0px')
  expect(ticks[1]!.style.top).toBe('10px')
  // Default active tick is the latest message when stuck to bottom.
  expect(ticks[1]!.getAttribute('aria-current')).toBe('true')
  expect(ticks[1]!.classList.contains('dt-dr-nav-mark-active')).toBe(true)
  expect(ticks[0]!.getAttribute('aria-current')).toBeNull()

  // Focusing the first tick reveals a plain-text floating preview card.
  await act(async () => { ticks[0]!.focus() })
  const preview = nav.querySelector<HTMLElement>('[data-testid="dt-direct-turn-preview"]')
  expect(preview).not.toBeNull()
  expect(preview!.textContent).toContain('帮我看下进度')
  expect(ticks[0]!.classList.contains('dt-dr-nav-mark-preview')).toBe(true)

  // Blurring hides the preview card.
  await act(async () => { ticks[0]!.blur() })
  expect(nav.querySelector('[data-testid="dt-direct-turn-preview"]')).toBeNull()

  // Hovering the second tick reveals its preview card.
  await act(async () => {
    ticks[1]!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
  })
  expect(nav.querySelector('[data-testid="dt-direct-turn-preview"]')?.textContent).toContain('已完成 1.1.35 发布验收。')

  // Clicking the first tick scrolls the first turn element into view and moves aria-current to tick 0.
  const firstTurn = overlay.querySelector<HTMLElement>('[data-direct-turn-id="m1"]')!
  expect(firstTurn).not.toBeNull()
  const scrollIntoView = vi.fn()
  firstTurn.scrollIntoView = scrollIntoView
  await act(async () => { ticks[0]!.click() })
  expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })
  expect(ticks[0]!.getAttribute('aria-current')).toBe('true')
  expect(ticks[1]!.getAttribute('aria-current')).toBeNull()
})

it('omits Turn Navigator when fewer than 2 messages exist and preserves chat-aside inset CSS rules', async () => {
  server.rooms['room-direct-pm-1acp']!.messages = [server.rooms['room-direct-pm-1acp']!.messages[0]!]
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const overlay = scaffold.scroll.querySelector('.dt-dr-overlay')!
  expect(overlay.querySelector('[data-testid="dt-direct-turn-nav"]')).toBeNull()

  const css = readFileSync(join(import.meta.dirname, '..', 'src', 'client', 'group-chat.css'), 'utf8')
  expect(css).toMatch(/\[data-conversation-scroll\]\[data-dt-direct-active='true'\]\s+\[data-chat-aside\]\s*\{[\s\S]*?margin-inline-end:\s*0\s*!important;[\s\S]*?right:\s*0\s*!important;[\s\S]*?left:\s*0\s*!important;/)
  expect(css).toContain('.dt-dr-overlay .dt-gc-scroll { scrollbar-gutter: auto; }')
  expect(css).toMatch(/\[data-conversation-scroll\]\[data-dt-direct-active='true'\]:has\(\[data-chat-aside\] \[data-session-panel\]\) \.dt-dr-overlay\s*\{[\s\S]*?--dt-dr-scroll-inset:/)
  expect(css).toMatch(/\[data-conversation-scroll\]\[data-dt-direct-active='true'\]:has\(\[data-chat-aside\] \[data-session-panel\]\) \.dt-dr-overlay \.dt-gc-scroll\s*\{[\s\S]*?margin-inline-end:\s*var\(--dt-dr-scroll-inset, 0px\);/)
  expect(css).toMatch(/\.dt-dr-overlay \.dt-gc-track\s*\{[^}]*padding-bottom:\s*14px;/)
  expect(css).toMatch(/\[data-conversation-scroll\]\[data-dt-direct-active='true'\]\s*>\s*\[data-composer-seat\]\s*\{[\s\S]*?overflow:\s*visible\s*!important;/)
  expect(css).toContain('.dt-dr-composer-host .dt-gc-composer-wrap { padding: 4px var(--dsh-composer-side-clearance, clamp(16px, 3vw, 28px)) 16px; }')
  expect(css).toContain('@container (max-width: 73px)')
  expect(css).toContain('.dt-dr-nav-slot')
})

it('renders native DshScrollToBottomButton when scrolled up in Direct Room and hides it on click', async () => {
  setDshPrimitivesForTest({
    IconChevronDownOutlineRegular: ({ size }) => <span data-testid="native-to-bottom-icon" data-size={String(size)} />,
  })
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  // Scrolling up in the lobby also reveals the native button.
  const lobbyOverlay = scaffold.scroll.querySelector('.dt-dr-overlay')!
  const lobbyScrollEl = lobbyOverlay.querySelector<HTMLDivElement>('.dt-gc-scroll')!
  Object.defineProperty(lobbyScrollEl, 'scrollHeight', { value: 1200, configurable: true })
  Object.defineProperty(lobbyScrollEl, 'clientHeight', { value: 400, configurable: true })
  Object.defineProperty(lobbyScrollEl, 'scrollTop', { value: 100, writable: true, configurable: true })
  await act(async () => {
    lobbyScrollEl.dispatchEvent(new Event('scroll'))
  })
  const lobbyButton = lobbyOverlay.querySelector<HTMLButtonElement>('.dt-gc-to-bottom-slot > button.dt-gc-to-bottom')
  expect(lobbyButton).not.toBeNull()
  await act(async () => { lobbyButton!.click() })
  expect(lobbyOverlay.querySelector('.dt-gc-to-bottom')).toBeNull()

  await enterTopic(scaffold)
  const overlay = scaffold.scroll.querySelector('.dt-dr-overlay')!
  expect(overlay.querySelector('.dt-gc-to-bottom')).toBeNull()
  expect(overlay.querySelector('.dt-gc-jump')).toBeNull()

  const scrollEl = overlay.querySelector<HTMLDivElement>('.dt-gc-scroll')!
  Object.defineProperty(scrollEl, 'scrollHeight', { value: 1200, configurable: true })
  Object.defineProperty(scrollEl, 'clientHeight', { value: 400, configurable: true })
  Object.defineProperty(scrollEl, 'scrollTop', { value: 100, writable: true, configurable: true })

  await act(async () => {
    scrollEl.dispatchEvent(new Event('scroll'))
  })

  expect(overlay.querySelector('.dt-gc-jump')).toBeNull()
  const btn = overlay.querySelector<HTMLButtonElement>('.dt-gc-to-bottom-slot > button.dt-gc-to-bottom')!
  expect(btn).not.toBeNull()
  expect(btn.getAttribute('aria-label')).toBe(zh.groupScrollBottom)
  expect(btn.getAttribute('title')).toBe(zh.groupScrollBottom)
  expect(btn.querySelector('[data-testid="native-to-bottom-icon"]')?.getAttribute('data-size')).toBe('16')

  await act(async () => { btn.click() })
  expect(overlay.querySelector('.dt-gc-to-bottom')).toBeNull()

  const css = readFileSync(join(import.meta.dirname, '..', 'src', 'client', 'group-chat.css'), 'utf8')
  expect(css).toContain('.dt-gc-to-bottom-slot')
  expect(css).toContain('.dt-gc-to-bottom')
  expect(css).not.toContain('.dt-gc-jump')
  expect(css).toMatch(/\[data-conversation-scroll\]\[data-dt-direct-active='true'\]:has\(\[data-chat-aside\] \[data-session-panel\]\) \.dt-dr-overlay \.dt-gc-to-bottom-slot/)
})

it('portals the kitten thumbnail icon into the native conversation header titleCluster and removes it on non-chat tabs or unmount', async () => {
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const header = document.createElement('header')
  header.setAttribute('data-window-drag', '')
  const leading = document.createElement('div')
  leading.setAttribute('data-conversation-header-leading', '')
  const mainRow = document.createElement('div')
  const titleCluster = document.createElement('div')
  const titleText = document.createElement('span')
  titleText.textContent = '1ACP PM'
  titleCluster.append(titleText)
  mainRow.append(titleCluster)
  header.append(leading, mainRow)

  const tabs = document.createElement('div')
  tabs.setAttribute('data-conversation-tabs', '')
  const chatTab = document.createElement('button')
  chatTab.setAttribute('role', 'tab')
  chatTab.setAttribute('aria-selected', 'true')
  const filesTab = document.createElement('button')
  filesTab.setAttribute('role', 'tab')
  filesTab.setAttribute('aria-selected', 'false')
  tabs.append(chatTab, filesTab)

  const container = scaffold.content.parentElement!
  container.prepend(header, tabs)

  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); container.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const avatar = titleCluster.querySelector<HTMLElement>('[data-testid="dt-direct-header-avatar"]')
  expect(avatar).not.toBeNull()
  expect(avatar?.classList.contains('dt-dr-header-avatar')).toBe(true)
  expect(avatar?.querySelector('.dt-kitten-sq')).not.toBeNull()
  expect(avatar?.querySelector('.dt-kitten-sq-svg')).not.toBeNull()

  // Switching away from the chat tab (removing chat-aside + selecting tab index > 0) removes the header avatar portal.
  await act(async () => {
    scaffold.aside.remove()
    chatTab.setAttribute('aria-selected', 'false')
    filesTab.setAttribute('aria-selected', 'true')
  })
  await settle()
  expect(titleCluster.querySelector('[data-testid="dt-direct-header-avatar"]')).toBeNull()

  // Switching back to the chat tab restores the header avatar portal.
  await act(async () => {
    chatTab.setAttribute('aria-selected', 'true')
    filesTab.setAttribute('aria-selected', 'false')
  })
  await settle()
  expect(titleCluster.querySelector('[data-testid="dt-direct-header-avatar"]')).not.toBeNull()

  // Unmounting removes the header avatar portal cleanly.
  await act(async () => { root.unmount() })
  expect(titleCluster.querySelector('[data-testid="dt-direct-header-avatar"]')).toBeNull()

  const css = readFileSync(join(import.meta.dirname, '..', 'src', 'client', 'group-chat.css'), 'utf8')
  expect(css).toContain('.dt-dr-header-avatar { order: -1; flex: none; display: inline-flex; align-items: center; justify-content: center; -webkit-app-region: no-drag; }')
  expect(css).toContain('.dt-dr-header-avatar .dt-kitten-sq { box-sizing: border-box; flex: none; display: inline-flex; align-items: center; justify-content: center; border: 0; background: transparent; box-shadow: none; }')
  expect(css).toContain('.dt-dr-header-avatar .dt-kitten-sq-svg { display: block; width: 100%; height: 100%; }')
})

it('shows the topic lobby oldest-first with PM tags, local unread dots, inline rename, and Esc back from a floor', async () => {
  const room = server.rooms['room-direct-pm-1acp']!
  room.messages = [
    { messageId: 'm1', seq: 1, roomId: room.roomId, sender: { kind: 'person', name: 'You' },
      text: '帮我查看发布', createdAt: '2026-12-21T08:01:00Z' },
    { messageId: 'm2', seq: 2, topicId: 'm1', roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '好的，已开始。', createdAt: '2026-12-21T08:02:00Z' },
    { messageId: 'm3', seq: 3, roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: 'PM 新话题：下一步计划', createdAt: '2026-12-21T08:03:00Z' },
    { messageId: 'm4', seq: 4, topicId: 'm3', roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '补充细节', createdAt: '2026-12-21T08:04:00Z' },
  ]
  // Explicit empty-room baseline: agent floors stay unread instead of being seeded away on mount.
  seedTopicBaselines(room.roomId, 0)
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const cards = [...scaffold.scroll.querySelectorAll<HTMLElement>('.dt-dr-topic-card')]
  expect(cards.map(card => card.dataset.topicId)).toEqual(['m1', 'm3'])
  expect(cards[0]!.querySelector('[data-testid="dt-topic-pm"]')).toBeNull()
  expect(cards[1]!.querySelector('[data-testid="dt-topic-pm"]')?.textContent).toBe(zh.topicStartedByPm)
  expect(cards[0]!.querySelector('[data-testid="dt-topic-unread"]')).not.toBeNull()
  expect(cards[1]!.querySelector('[data-testid="dt-topic-unread"]')).not.toBeNull()
  expect(cards[0]!.querySelector('.dt-dr-topic-unread-badge')?.textContent).toBe('1')
  expect(cards[1]!.querySelector('.dt-dr-topic-unread-badge')?.textContent).toBe('2')
  expect(cards[0]!.textContent).toContain('好的，已开始。')
  expect(scaffold.composerSeat.querySelector('.dt-gc-topic-title')).not.toBeNull()

  // Opening the newest (bottom) topic enters the focused floor view.
  await act(async () => { cards[1]!.querySelector<HTMLButtonElement>('.dt-dr-topic-open')!.click() })
  await settle()
  const overlay = scaffold.scroll.querySelector('.dt-dr-overlay')!
  expect(overlay.getAttribute('data-active-topic')).toBe('m3')
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-focus"]')).not.toBeNull()
  expect([...scaffold.scroll.querySelectorAll('.dt-gc-turn')].map(el => el.textContent?.trim())).toEqual([
    expect.stringContaining('PM 新话题：下一步计划'), expect.stringContaining('补充细节'),
  ])
  expect([...scaffold.scroll.querySelectorAll('.dt-dr-floor-no')].map(el => el.textContent)).toEqual(['1', '2'])
  expect(scaffold.composerSeat.querySelector('.dt-gc-reply-topic')?.textContent).toContain('PM 新话题：下一步计划')
  expect(scaffold.composerSeat.querySelector('.dt-gc-topic-title')).toBeNull()

  // Clicking the title starts an inline rename; Enter saves through PUT topics.
  await act(async () => { scaffold.scroll.querySelector<HTMLButtonElement>('[data-testid="dt-topic-title"]')!.click() })
  const renameInput = scaffold.scroll.querySelector<HTMLInputElement>('[data-testid="dt-topic-rename-input"]')!
  await type(renameInput, '发布复盘')
  await act(async () => {
    renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })
  await settle()
  const put = server.requests.find(request => request.method === 'PUT'
    && request.path === 'rooms/room-direct-pm-1acp/topics/m3')
  expect(put?.body).toEqual({ title: '发布复盘' })
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-title"]')?.textContent).toBe('发布复盘')

  // Esc leaves the floor; the viewed topic's local unread dot is gone while the unopened one remains.
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
  await settle()
  expect(scaffold.scroll.querySelector('[data-testid="dt-direct-lobby"]')).not.toBeNull()
  expect(scaffold.scroll.querySelector('.dt-dr-topic-card[data-topic-id="m3"] [data-testid="dt-topic-unread"]')).toBeNull()
  expect(scaffold.scroll.querySelector('.dt-dr-topic-card[data-topic-id="m1"] [data-testid="dt-topic-unread"]')).not.toBeNull()
  expect(scaffold.scroll.querySelector('.dt-dr-topic-card[data-topic-id="m3"] [data-testid="dt-topic-name"]')?.textContent).toBe('发布复盘')
})

it('starts a new topic with an optional title, enters its floor, and binds the next reply with topicId', async () => {
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const titleInput = scaffold.composerSeat.querySelector<HTMLInputElement>('.dt-gc-topic-title')!
  expect(titleInput.getAttribute('maxlength')).toBe('80')
  await type(titleInput, '下一步计划')
  await type(scaffold.composerSeat.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!, '请开始规划')
  await act(async () => { scaffold.composerSeat.querySelector<HTMLButtonElement>('button.dt-gc-send')!.click() })
  await settle()

  const first = server.requests.find(request => request.method === 'POST'
    && request.path === 'rooms/room-direct-pm-1acp/posts')
  expect(first?.body).toMatchObject({ text: '请开始规划', topicTitle: '下一步计划' })
  expect(first?.body).not.toHaveProperty('topicId')

  // The new floor is open, titled from the first message's topicTitle, and the next send binds its topicId.
  const focus = scaffold.scroll.querySelector<HTMLElement>('[data-testid="dt-topic-focus"]')!
  expect(focus).not.toBeNull()
  const topicId = focus.getAttribute('data-topic-id')!
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-title"]')?.textContent).toBe('下一步计划')
  await type(scaffold.composerSeat.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!, '继续推进')
  await act(async () => { scaffold.composerSeat.querySelector<HTMLButtonElement>('button.dt-gc-send')!.click() })
  await settle()
  const posts = server.requests.filter(request => request.method === 'POST'
    && request.path === 'rooms/room-direct-pm-1acp/posts')
  expect(posts.at(-1)?.body).toMatchObject({ text: '继续推进', topicId })
  expect(posts.at(-1)?.body).not.toHaveProperty('topicTitle')
})

it('replies inside an existing topic with its topicId and never a topicTitle', async () => {
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()
  await enterTopic(scaffold)
  await type(scaffold.composerSeat.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!, '收到')
  await act(async () => { scaffold.composerSeat.querySelector<HTMLButtonElement>('button.dt-gc-send')!.click() })
  await settle()
  const post = server.requests.find(request => request.method === 'POST'
    && request.path === 'rooms/room-direct-pm-1acp/posts')
  expect(post?.body).toMatchObject({ text: '收到', topicId: 'm1' })
  expect(post?.body).not.toHaveProperty('topicTitle')
})

it('sticks both the lobby and the focused floor view to their bottom sentinel', async () => {
  const scrollIntoView = vi.fn()
  const original = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = scrollIntoView
  try {
    const scaffold = mountNativeSessionScaffold('session-pm-1acp')
    const root = createRoot(scaffold.composerSeat)
    cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
      </PanelProvider>)
    })
    await settle()

    expect(scaffold.scroll.querySelector('[data-testid="dt-direct-lobby"]')).not.toBeNull()
    expect(scaffold.scroll.querySelector('.dt-gc-track')).toBeNull()
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'end' })

    scrollIntoView.mockClear()
    await enterTopic(scaffold)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'end' })
  } finally {
    HTMLElement.prototype.scrollIntoView = original
  }
})

it('derives unnamed topic titles from cleaned direct text without the raw trailing session mention', async () => {
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const cardName = scaffold.scroll.querySelector('[data-testid="dt-topic-name"]')?.textContent ?? ''
  expect(cardName).toBe('帮我看下进度')
  expect(cardName).not.toContain('@session-pm-1acp')
  await enterTopic(scaffold)
  const title = scaffold.scroll.querySelector('[data-testid="dt-topic-title"]')?.textContent ?? ''
  expect(title).toBe('帮我看下进度')
  expect(title).not.toContain('@session-pm-1acp')
})

it('skips an unchanged rename without PUT, ignores IME composition, and still clears a manual name', async () => {
  server.rooms['room-direct-pm-1acp']!.topics = {
    m1: { title: '旧名', titleSource: 'manual', updatedAt: '2026-12-21T08:00:00Z' },
  }
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-name"]')?.textContent).toBe('旧名')
  await enterTopic(scaffold)

  await act(async () => { scaffold.scroll.querySelector<HTMLButtonElement>('[data-testid="dt-topic-title"]')!.click() })
  const input = scaffold.scroll.querySelector<HTMLInputElement>('[data-testid="dt-topic-rename-input"]')!
  expect(input.value).toBe('旧名')

  // An Enter that belongs to a Chinese IME composition must not submit the rename.
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
  })
  expect(scaffold.scroll.contains(input)).toBe(true)

  // Blur without editing the manual name sends no PUT at all.
  await act(async () => { input.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
  await settle()
  expect(server.requests.some(request => request.method === 'PUT')).toBe(false)

  // Clearing the existing manual name still sends title: null and falls back to the derived first-floor title.
  await act(async () => { scaffold.scroll.querySelector<HTMLButtonElement>('[data-testid="dt-topic-title"]')!.click() })
  const cleared = scaffold.scroll.querySelector<HTMLInputElement>('[data-testid="dt-topic-rename-input"]')!
  await type(cleared, '')
  await act(async () => { cleared.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })
  await settle()
  const put = server.requests.find(request => request.method === 'PUT')
  expect(put?.body).toEqual({ title: null })
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-title"]')?.textContent).toBe('帮我看下进度')
})

it('offers the older-history button in the lobby when the loaded window starts after sequence 1', async () => {
  const room = server.rooms['room-direct-pm-1acp']!
  room.messages = [
    { messageId: 'm5', seq: 5, roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '新话题', createdAt: '2026-12-21T08:05:00Z' },
    { messageId: 'm6', seq: 6, topicId: 'm5', roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '补充', createdAt: '2026-12-21T08:06:00Z' },
  ]
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const button = scaffold.scroll.querySelector<HTMLButtonElement>(
    '[data-testid="dt-direct-lobby"] [data-testid="dt-topic-load-older"]')
  expect(button).not.toBeNull()
  expect(button?.textContent).toBe(zh.topicLobbyLoadOlder)
  expect(button?.previousElementSibling?.classList.contains('dt-dr-lobby-head')).toBe(true)
  expect(button?.nextElementSibling?.classList.contains('dt-dr-topic-list')).toBe(true)
  await act(async () => { button!.click() })
  await settle()
  expect(server.requests.some(request => request.method === 'GET'
    && request.path.startsWith('rooms/room-direct-pm-1acp/messages?before=5'))).toBe(true)
})

function directTimelineView(tasks: unknown[], title = '发布计划'): unknown {
  return { activeTreeId: 'tree-1', trees: [{ id: 'tree-1', title, tasks }] }
}

/** Minimal sessions face exposing one binding whose timeline projection is a plain observable. */
function directTimelineSessions(initial: unknown, sessionId = 'session-pm-1acp') {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const face = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  const sessions = {
    list: { getSnapshot: () => ({}), subscribe: () => () => {} },
    binding: (id: string) => id === sessionId
      ? { session: { projections: { faceOf: (key: string) => key === 'timeline' ? face : undefined } } }
      : undefined,
  }
  return {
    sessions: sessions as never,
    binding: sessions.binding,
    list: sessions.list,
    set(next: unknown) { snapshot = next; for (const listener of [...listeners]) listener() },
    listenerCount: () => listeners.size,
  }
}

it('DirectTimelineDock renders null without a timeline projection or without an active tree', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}><DirectTimelineDock pmSessionId="session-pm-1acp" /></PanelProvider>)
  })
  await settle()
  expect(host.querySelector('[data-testid="dt-direct-timeline-dock"]')).toBeNull()

  const empty = directTimelineSessions({ activeTreeId: null, trees: [{ id: 'tree-1', title: '发布计划', tasks: [] }] })
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectTimelineDock pmSessionId="session-pm-1acp" sessions={empty.sessions} />
    </PanelProvider>)
  })
  await settle()
  expect(host.querySelector('[data-testid="dt-direct-timeline-dock"]')).toBeNull()

  const allRetired = directTimelineSessions(directTimelineView([
    { id: 'gone', parent: null, title: '已废弃', status: 'retired', done: [1, 1], timeShare: 1 },
  ]))
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectTimelineDock pmSessionId="session-pm-1acp" sessions={allRetired.sessions} />
    </PanelProvider>)
  })
  await settle()
  expect(host.querySelector('[data-testid="dt-direct-timeline-dock"]')).toBeNull()
})

it('DirectTimelineDock renders the active tree title and weighted recursive progress', async () => {
  const tasks = [
    { id: 'g', parent: null, title: '阶段组', status: 'active', done: [0, 1], timeShare: 1 },
    { id: 'a', parent: 'g', title: '实现', status: 'active', done: [1, 2], timeShare: 3 },
    { id: 'b', parent: 'g', title: '验证', status: 'done', done: [0, 1], timeShare: 1 },
    { id: 'c', parent: null, title: '收尾', status: 'pending', done: [0, 1], timeShare: 1 },
    { id: 'r', parent: null, title: '已废弃', status: 'retired', done: [1, 1], timeShare: 100 },
  ]
  const summary = measureDirectTimeline(tasks)
  expect(summary.progress).toBeCloseTo(0.3125)
  expect(summary.status).toBe('active')
  expect(summary.counts).toEqual({ blocked: 0, active: 1, done: 1, pending: 1 })

  const sessions = directTimelineSessions(directTimelineView(tasks))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectTimelineDock pmSessionId="session-pm-1acp" sessions={sessions.sessions} />
    </PanelProvider>)
  })
  await settle()

  const dock = host.querySelector<HTMLElement>('[data-testid="dt-direct-timeline-dock"]')!
  expect(dock).not.toBeNull()
  expect(dock.textContent).toContain('发布计划')
  expect(dock.textContent).toContain('31.25%')
  expect(dock.dataset.status).toBe('active')
  expect(dock.dataset.progress).toBe('0.3125')
  const bar = dock.querySelector('[role="progressbar"]')!
  expect(bar.getAttribute('aria-valuenow')).toBe('31.25')
  expect(bar.getAttribute('aria-valuemin')).toBe('0')
  expect(bar.getAttribute('aria-valuemax')).toBe('100')
})

it('DirectTimelineDock follows projection subscription updates and unsubscribes on unmount', async () => {
  const sessions = directTimelineSessions(directTimelineView([{ id: 'a', parent: null, title: '旧任务', status: 'pending', done: [0, 1], timeShare: 1 }], '旧计划'))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  let unmounted = false
  cleanup = () => { if (!unmounted) act(() => { root.unmount() }); host.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectTimelineDock pmSessionId="session-pm-1acp" sessions={sessions.sessions} />
    </PanelProvider>)
  })
  await settle()
  expect(host.querySelector('[data-testid="dt-direct-timeline-dock"]')?.textContent).toContain('旧计划')
  expect(sessions.listenerCount()).toBe(1)

  await act(async () => {
    sessions.set(directTimelineView([{ id: 'a', parent: null, title: '新任务', status: 'done', done: [1, 1], timeShare: 1 }], '新计划'))
  })
  await settle()
  expect(host.querySelector('[data-testid="dt-direct-timeline-dock"]')?.textContent).toContain('新计划')
  expect(host.querySelector('[data-testid="dt-direct-timeline-dock"]')?.textContent).toContain('100.00%')

  act(() => { root.unmount() })
  unmounted = true
  expect(sessions.listenerCount()).toBe(0)
})

it('DirectTimelineDock calls sidebarRight.openTabIn(pmSessionId, "timeline") with the correct this, and falls back to openTab', async () => {
  const calls: unknown[] = []
  let seenThis: unknown
  const sidebarRight = {
    openTabIn(sessionId: string, kind: string) {
      seenThis = this
      calls.push([sessionId, kind])
    },
    openTab(kind: string) { calls.push(['openTab', kind]) },
  }
  const sessions = directTimelineSessions(directTimelineView([{ id: 'a', parent: null, title: '任务', status: 'active', done: [1, 2], timeShare: 1 }]))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectTimelineDock pmSessionId="session-pm-1acp" sessions={sessions.sessions} sidebarRight={sidebarRight} />
    </PanelProvider>)
  })
  await settle()
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="dt-direct-timeline-dock"]')!.click()
  })
  expect(calls).toEqual([['session-pm-1acp', 'timeline']])
  expect(seenThis).toBe(sidebarRight)

  const fallbackCalls: unknown[] = []
  const fallback = {
    openTab(kind: string) { fallbackCalls.push(kind) },
  }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectTimelineDock pmSessionId="session-pm-1acp" sessions={sessions.sessions} sidebarRight={fallback} />
    </PanelProvider>)
  })
  await settle()
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="dt-direct-timeline-dock"]')!.click()
  })
  expect(fallbackCalls).toEqual(['timeline'])
})

it('treats dangling, retired-parent, and self-parent live tasks as roots', () => {
  const dangling = measureDirectTimeline([
    { id: 'root', parent: null, status: 'done', done: [1, 1], timeShare: 1 },
    { id: 'orphan', parent: 'missing', status: 'active', done: [1, 2], timeShare: 1 },
  ])
  expect(dangling.progress).toBeCloseTo(0.75)
  expect(dangling.status).toBe('active')
  expect(dangling.counts).toEqual({ blocked: 0, active: 1, done: 1, pending: 0 })

  const retiredParent = measureDirectTimeline([
    { id: 'p', parent: null, status: 'retired', done: [0, 1], timeShare: 100 },
    { id: 'child', parent: 'p', status: 'active', done: [1, 4], timeShare: 1 },
  ])
  expect(retiredParent.progress).toBeCloseTo(0.25)
  expect(retiredParent.status).toBe('active')
  expect(retiredParent.counts).toEqual({ blocked: 0, active: 1, done: 0, pending: 0 })

  const self = measureDirectTimeline([{ id: 'self', parent: 'self', status: 'done', done: [0, 1], timeShare: 1 }])
  expect(self.progress).toBe(1)
  expect(self.counts.done).toBe(1)
})

it('breaks an A<->B cycle at one live root, keeps its attached child, and still surfaces a blocked parent', () => {
  const cycle = measureDirectTimeline([
    { id: 'a', parent: 'b', status: 'active', done: [0, 1], timeShare: 1 },
    { id: 'b', parent: 'a', status: 'active', done: [0, 1], timeShare: 1 },
    { id: 'c', parent: 'a', status: 'done', done: [1, 1], timeShare: 1 },
  ])
  expect(cycle.progress).toBeCloseTo(0.5)
  expect(cycle.counts).toEqual({ blocked: 0, active: 0, done: 1, pending: 0 })

  const blocked = measureDirectTimeline([
    { id: 'group', parent: null, status: 'blocked', done: [0, 1], timeShare: 1 },
    { id: 'kid', parent: 'group', status: 'pending', done: [0, 3], timeShare: 1 },
  ])
  expect(blocked.status).toBe('blocked')
  expect(blocked.counts.pending).toBe(1)

  const priority = measureDirectTimeline([
    { id: 'blocked', parent: null, status: 'blocked', done: [0, 1], timeShare: 1 },
    { id: 'active', parent: null, status: 'active', done: [1, 2], timeShare: 1 },
  ])
  expect(priority.status).toBe('blocked')
})

it('weights missing/non-finite timeShare as 1 and explicit non-positive shares as 0, with an equal-weight fallback', () => {
  const nonFinite = measureDirectTimeline([
    { id: 'missing', parent: null, status: 'pending', done: [1, 2] },
    { id: 'nan', parent: null, status: 'pending', done: [0, 1], timeShare: Number.NaN },
    { id: 'inf', parent: null, status: 'pending', done: [1, 1], timeShare: Number.POSITIVE_INFINITY },
    { id: 'zero', parent: null, status: 'pending', done: [1, 1], timeShare: 0 },
    { id: 'negative', parent: null, status: 'pending', done: [1, 1], timeShare: -2 },
  ])
  expect(nonFinite.progress).toBeCloseTo(0.5)
  expect(nonFinite.counts).toEqual({ blocked: 0, active: 0, done: 0, pending: 5 })

  const allZero = measureDirectTimeline([
    { id: 'a', parent: null, status: 'done', done: [0, 1], timeShare: 0 },
    { id: 'b', parent: null, status: 'pending', done: [0, 1], timeShare: 0 },
  ])
  expect(allZero.progress).toBeCloseTo(0.5)
  expect(allZero.counts).toEqual({ blocked: 0, active: 0, done: 1, pending: 1 })
})

it('unsubscribes the old projection and rebinds when pmSessionId changes', async () => {
  const a = directTimelineSessions(directTimelineView([
    { id: 'a', parent: null, title: '任务', status: 'active', done: [1, 2], timeShare: 1 },
  ], 'A 计划'), 'session-a')
  const b = directTimelineSessions(directTimelineView([
    { id: 'b', parent: null, title: '任务', status: 'done', done: [1, 1], timeShare: 1 },
  ], 'B 计划'), 'session-b')
  const combined = {
    list: a.list,
    binding: (id: string) => id === 'session-a' ? a.binding(id) : b.binding(id),
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectTimelineDock pmSessionId="session-a" sessions={combined as never} />
    </PanelProvider>)
  })
  await settle()
  expect(host.querySelector('[data-testid="dt-direct-timeline-dock"]')?.textContent).toContain('A 计划')
  expect(a.listenerCount()).toBe(1)
  expect(b.listenerCount()).toBe(0)

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectTimelineDock pmSessionId="session-b" sessions={combined as never} />
    </PanelProvider>)
  })
  await settle()
  expect(host.querySelector('[data-testid="dt-direct-timeline-dock"]')?.textContent).toContain('B 计划')
  expect(a.listenerCount()).toBe(0)
  expect(b.listenerCount()).toBe(1)
  await act(async () => {
    b.set(directTimelineView([
      { id: 'b', parent: null, title: '任务', status: 'done', done: [1, 1], timeShare: 1 },
    ], 'B 计划更新'))
  })
  await settle()
  expect(host.querySelector('[data-testid="dt-direct-timeline-dock"]')?.textContent).toContain('B 计划更新')

  act(() => { root.unmount() })
  expect(b.listenerCount()).toBe(0)
})

it('reactively forwards a late scoped sidebarRight injection to the Dock', async () => {
  let injectCallback: ((child: unknown) => void) | undefined
  const calls: unknown[] = []
  const service = {
    openTabIn(sessionId: string, kind: string) { calls.push([sessionId, kind]) },
  }
  const ctx = {
    get: () => undefined,
    inject: (_deps: string[], callback: (child: unknown) => void) => {
      injectCallback = callback
      return { dispose: () => {} }
    },
  }
  const disposeSource = installMountedSessionSource(ctx as never)
  const sessions = directTimelineSessions(directTimelineView([
    { id: 'a', parent: null, title: '任务', status: 'active', done: [1, 2], timeShare: 1 },
  ]))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove(); disposeSource() }
  const Probe = () => {
    const sidebarRight = useSidebarRight(ctx as never)
    return <DirectTimelineDock pmSessionId="session-pm-1acp" sessions={sessions.sessions} sidebarRight={sidebarRight} />
  }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}><Probe /></PanelProvider>)
  })
  await settle()
  const before = host.querySelector<HTMLButtonElement>('[data-testid="dt-direct-timeline-dock"]')!
  await act(async () => { before.click() })
  expect(calls).toEqual([])

  expect(injectCallback).toBeTypeOf('function')
  await act(async () => { injectCallback!({ sidebarRight: service }) })
  await settle()
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="dt-direct-timeline-dock"]')!.click()
  })
  expect(calls).toEqual([['session-pm-1acp', 'timeline']])
})

it('styles unread topic cards, toggles read state without opening, and marks all topics read', async () => {
  const room = server.rooms['room-direct-pm-1acp']!
  room.messages = [
    { messageId: 'm1', seq: 1, roomId: room.roomId, sender: { kind: 'person', name: 'You' },
      text: '帮我查看发布', createdAt: '2026-12-21T08:01:00Z' },
    { messageId: 'm2', seq: 2, topicId: 'm1', roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '好的，已开始。', createdAt: '2026-12-21T08:02:00Z' },
    { messageId: 'm3', seq: 3, roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: 'PM 新话题：下一步计划', createdAt: '2026-12-21T08:03:00Z' },
    { messageId: 'm4', seq: 4, topicId: 'm3', roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '补充细节', createdAt: '2026-12-21T08:04:00Z' },
  ]
  seedTopicBaselines(room.roomId, 0)
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const cards = () => [...scaffold.scroll.querySelectorAll<HTMLElement>('.dt-dr-topic-card')]
  let [older, newer] = cards()
  expect(older!.classList.contains('dt-dr-topic-card-unread')).toBe(true)
  expect(older!.classList.contains('dt-dr-topic-card-read')).toBe(false)
  expect(older!.dataset.unread).toBe('true')
  expect(newer!.classList.contains('dt-dr-topic-card-unread')).toBe(true)
  expect(newer!.querySelector('[data-testid="dt-topic-unread-badge"]')?.textContent).toBe('2')
  expect(scaffold.scroll.querySelector('[data-testid="dt-lobby-unread-count"]')?.textContent)
    .toBe(zh.topicLobbyUnreadCount.replace('{count}', '3'))
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-mark-all-read"]')?.textContent)
    .toBe(zh.topicMarkAllRead)

  // The card toggle flips read state without entering the topic.
  await act(async () => { newer!.querySelector<HTMLButtonElement>('[data-testid="dt-topic-toggle-read"]')!.click() })
  await settle()
  let updated = cards().find(card => card.dataset.topicId === 'm3')!
  expect(updated.classList.contains('dt-dr-topic-card-read')).toBe(true)
  expect(updated.dataset.unread).toBeUndefined()
  expect(updated.querySelector('[data-testid="dt-topic-unread"]')).toBeNull()
  expect(updated.querySelector('[data-testid="dt-topic-unread-badge"]')).toBeNull()
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-focus"]')).toBeNull()

  await act(async () => { updated.querySelector<HTMLButtonElement>('[data-testid="dt-topic-toggle-read"]')!.click() })
  await settle()
  updated = cards().find(card => card.dataset.topicId === 'm3')!
  expect(updated.classList.contains('dt-dr-topic-card-unread')).toBe(true)
  expect(updated.querySelector('[data-testid="dt-topic-unread-badge"]')?.textContent).toBe('1')

  await act(async () => { scaffold.scroll.querySelector<HTMLButtonElement>('[data-testid="dt-topic-mark-all-read"]')!.click() })
  await settle()
  expect(cards().every(card => card.classList.contains('dt-dr-topic-card-read'))).toBe(true)
  expect(cards().every(card => card.dataset.unread === undefined)).toBe(true)
  expect(scaffold.scroll.querySelector('[data-testid="dt-lobby-unread-count"]')).toBeNull()
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-mark-all-read"]')).toBeNull()
  const stored = JSON.parse(localStorage.getItem(TOPIC_UNREAD_STORAGE_KEY) ?? '{}') as
    Record<string, { baseline: number; topics: Record<string, number> }>
  expect(stored['room-direct-pm-1acp']).toEqual({ baseline: 4, topics: { m3: 4 } })
})

it('shows the new-messages divider at the first unread agent floor and hides it after re-entry', async () => {
  const room = server.rooms['room-direct-pm-1acp']!
  seedTopicBaselines(room.roomId, 0)
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  await enterTopic(scaffold, 'm1')
  const divider = scaffold.scroll.querySelector<HTMLElement>('[data-testid="dt-topic-unread-divider"]')!
  expect(divider).not.toBeNull()
  expect(divider.getAttribute('role')).toBe('separator')
  expect(divider.getAttribute('aria-label')).toBe(zh.topicNewMessagesDivider)
  expect(divider.textContent).toContain(zh.topicNewMessagesDivider)
  const floors = [...scaffold.scroll.querySelectorAll<HTMLElement>('.dt-dr-floor')]
  expect(floors).toHaveLength(2)
  expect([...scaffold.scroll.querySelectorAll('.dt-dr-floor-no')].map(el => el.textContent)).toEqual(['1', '2'])
  expect(divider.nextElementSibling).toBe(floors[1])

  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
  await settle()
  await enterTopic(scaffold, 'm1')
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-unread-divider"]')).toBeNull()
})

it('seeds the topic baseline from the room read seq before marking the room read on mount', async () => {
  markRoomRead('room-direct-pm-1acp', 1)
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const stored = JSON.parse(localStorage.getItem(TOPIC_UNREAD_STORAGE_KEY) ?? '{}') as
    Record<string, { baseline: number; topics: Record<string, number> }>
  expect(stored['room-direct-pm-1acp']).toEqual({ baseline: 1, topics: {} })
  const roomRead = JSON.parse(localStorage.getItem(ROOM_UNREAD_STORAGE_KEY) ?? '{}') as Record<string, number>
  expect(roomRead['room-direct-pm-1acp']).toBe(2)
  expect(scaffold.scroll.querySelector<HTMLElement>('.dt-dr-topic-card')?.dataset.unread).toBe('true')
})

it('cold-starts at the loaded max sequence so only later agent floors light up unread', async () => {
  const room = server.rooms['room-direct-pm-1acp']!
  room.messages = [
    { messageId: 'm1', seq: 1, roomId: room.roomId, sender: { kind: 'person', name: 'You' },
      text: '帮我查看发布', createdAt: '2026-12-21T08:01:00Z' },
    { messageId: 'm2', seq: 2, topicId: 'm1', roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '好的，已开始。', createdAt: '2026-12-21T08:02:00Z' },
    { messageId: 'm3', seq: 3, roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: 'PM 新话题：下一步计划', createdAt: '2026-12-21T08:03:00Z' },
    { messageId: 'm4', seq: 4, topicId: 'm3', roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '补充细节', createdAt: '2026-12-21T08:04:00Z' },
  ]
  expect(getRoomReadSeq(room.roomId)).toBeUndefined()
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  const cards = () => [...scaffold.scroll.querySelectorAll<HTMLElement>('.dt-dr-topic-card')]
  expect(cards()).toHaveLength(2)
  expect(cards().every(card => card.classList.contains('dt-dr-topic-card-read'))).toBe(true)
  expect(cards().every(card => card.dataset.unread === undefined)).toBe(true)
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-unread"]')).toBeNull()
  const stored = JSON.parse(localStorage.getItem(TOPIC_UNREAD_STORAGE_KEY) ?? '{}') as
    Record<string, { baseline: number; topics: Record<string, number> }>
  expect(stored['room-direct-pm-1acp']).toEqual({ baseline: 4, topics: {} })
  expect(getRoomReadSeq(room.roomId)).toBe(4)

  room.messages.push({ messageId: 'm5', seq: 5, topicId: 'm1', roomId: room.roomId,
    sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
    text: '新的后续回复', createdAt: '2026-12-21T08:05:00Z' })
  await refreshRoom(scaffold)

  expect(getRoomReadSeq(room.roomId)).toBe(5)
  const target = cards().find(card => card.dataset.topicId === 'm1')!
  expect(target.dataset.unread).toBe('true')
  expect(target.querySelector('[data-testid="dt-topic-unread"]')).not.toBeNull()
  expect(target.querySelector('.dt-dr-topic-unread-badge')?.textContent).toBe('1')
  expect(cards().find(card => card.dataset.topicId === 'm3')!.dataset.unread).toBeUndefined()
})

it('turns off bottom sticking before loading older topics so the prepended page does not scroll', async () => {
  const room = server.rooms['room-direct-pm-1acp']!
  room.messages = [
    { messageId: 'm5', seq: 5, roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '新话题', createdAt: '2026-12-21T08:05:00Z' },
    { messageId: 'm6', seq: 6, topicId: 'm5', roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '补充', createdAt: '2026-12-21T08:06:00Z' },
  ]
  const scrollIntoView = vi.fn()
  const original = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = scrollIntoView
  try {
    const scaffold = mountNativeSessionScaffold('session-pm-1acp')
    const root = createRoot(scaffold.composerSeat)
    cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
      </PanelProvider>)
    })
    await settle()
    expect(scrollIntoView).toHaveBeenCalled()
    scrollIntoView.mockClear()

    // The older page becomes available on the server and `before=5` returns its four floors.
    room.messages = [
      { messageId: 'm1', seq: 1, roomId: room.roomId, sender: { kind: 'person', name: 'You' },
        text: '更早的话题', createdAt: '2026-12-21T08:01:00Z' },
      { messageId: 'm2', seq: 2, topicId: 'm1', roomId: room.roomId,
        sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
        text: '更早的回复', createdAt: '2026-12-21T08:02:00Z' },
      { messageId: 'm3', seq: 3, roomId: room.roomId,
        sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
        text: '另一个更早的话题', createdAt: '2026-12-21T08:03:00Z' },
      { messageId: 'm4', seq: 4, topicId: 'm3', roomId: room.roomId,
        sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
        text: '更早的补充', createdAt: '2026-12-21T08:04:00Z' },
      ...room.messages,
    ]
    const button = scaffold.scroll.querySelector<HTMLButtonElement>(
      '[data-testid="dt-direct-lobby"] [data-testid="dt-topic-load-older"]')!
    await act(async () => { button.click() })
    await settle()

    expect(server.requests.some(request => request.method === 'GET'
      && request.path.startsWith('rooms/room-direct-pm-1acp/messages?before=5'))).toBe(true)
    expect(scaffold.scroll.querySelectorAll('.dt-dr-topic-card')).toHaveLength(3)
    expect(scrollIntoView).not.toHaveBeenCalled()
  } finally {
    HTMLElement.prototype.scrollIntoView = original
  }
})

it('keeps a topic unread when a new agent floor arrives while the lobby is open', async () => {
  const room = server.rooms['room-direct-pm-1acp']!
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()
  expect(scaffold.scroll.querySelector<HTMLElement>('.dt-dr-topic-card')?.dataset.unread).toBeUndefined()

  room.messages.push({ messageId: 'm3', seq: 3, roomId: room.roomId,
    sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
    text: '大厅里的新回复', createdAt: '2026-12-21T08:03:00Z' })
  await refreshRoom(scaffold)

  const card = scaffold.scroll.querySelector<HTMLElement>('.dt-dr-topic-card[data-topic-id="m3"]')!
  expect(card.dataset.unread).toBe('true')
  expect(card.classList.contains('dt-dr-topic-card-unread')).toBe(true)
  expect(card.querySelector('[data-testid="dt-topic-unread"]')).not.toBeNull()
  expect(card.querySelector('.dt-dr-topic-unread-badge')?.textContent).toBe('1')
})

it('advances the focused topic watermark for a new agent floor and shows it read back in the lobby', async () => {
  const room = server.rooms['room-direct-pm-1acp']!
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()
  await enterTopic(scaffold, 'm1')

  room.messages.push({ messageId: 'm3', seq: 3, topicId: 'm1', roomId: room.roomId,
    sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
    text: '专注帖里的新回复', createdAt: '2026-12-21T08:03:00Z' })
  await refreshRoom(scaffold)
  expect(getTopicReadWatermark(room.roomId, 'm1')).toBe(3)
  expect(scaffold.scroll.querySelectorAll('.dt-dr-floor')).toHaveLength(3)

  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
  await settle()
  const card = scaffold.scroll.querySelector<HTMLElement>('.dt-dr-topic-card[data-topic-id="m1"]')!
  expect(card.dataset.unread).toBeUndefined()
  expect(card.classList.contains('dt-dr-topic-card-read')).toBe(true)
  expect(card.querySelector('[data-testid="dt-topic-unread"]')).toBeNull()
  expect(scaffold.scroll.querySelector('[data-testid="dt-lobby-unread-count"]')).toBeNull()
})

it('does not render the new-messages divider when the first floor is already unread', async () => {
  const room = server.rooms['room-direct-pm-1acp']!
  room.messages = [
    { messageId: 'm3', seq: 3, roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: 'PM 发起的话题', createdAt: '2026-12-21T08:03:00Z' },
    { messageId: 'm4', seq: 4, topicId: 'm3', roomId: room.roomId,
      sender: { kind: 'session', sessionId: 'session-pm-1acp', superagentId: 'pm-1acp', name: '1ACP PM' },
      text: '补充', createdAt: '2026-12-21T08:04:00Z' },
  ]
  seedTopicBaselines(room.roomId, 0)
  const scaffold = mountNativeSessionScaffold('session-pm-1acp')
  const root = createRoot(scaffold.composerSeat)
  cleanup = () => { act(() => { root.unmount() }); scaffold.content.parentElement?.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DirectRoomEmbed superagentId="pm-1acp" sessionId="session-pm-1acp" />
    </PanelProvider>)
  })
  await settle()

  await enterTopic(scaffold, 'm3')
  expect(scaffold.scroll.querySelectorAll('.dt-dr-floor')).toHaveLength(2)
  expect(scaffold.scroll.querySelector('[data-testid="dt-topic-unread-divider"]')).toBeNull()
})
