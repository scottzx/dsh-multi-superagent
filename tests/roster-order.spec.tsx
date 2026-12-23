// @vitest-environment jsdom
// Manual drag-and-drop ordering for Resident PMs and Group Chats, plus unified sidebar view-switch buttons.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { installWorkspaceViewController, WORKSPACE_VIEW_STORAGE_KEY } from '../src/client/index.tsx'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import {
  applyCustomOrder, clearRosterOrder, mergeSiblingOrder, readRosterOrder, reorderIds,
  ROSTER_ORDER_STORAGE_KEY,
} from '../src/client/roster-order.ts'
import { ROSTER_COLLAPSE_STORAGE_KEY, Roster } from '../src/client/roster.tsx'
import { settle, translator, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const t = translator(zh)

beforeEach(() => {
  clearRosterOrder()
  window.localStorage.removeItem(ROSTER_COLLAPSE_STORAGE_KEY)
  window.localStorage.removeItem(WORKSPACE_VIEW_STORAGE_KEY)
  document.body.replaceChildren()
  document.head.querySelectorAll('[data-dsh-superagent-native-switch-style]').forEach(node => node.remove())
})

afterEach(() => {
  clearRosterOrder()
  window.localStorage.removeItem(ROSTER_COLLAPSE_STORAGE_KEY)
  window.localStorage.removeItem(WORKSPACE_VIEW_STORAGE_KEY)
  vi.restoreAllMocks()
  document.body.replaceChildren()
  document.head.querySelectorAll('[data-dsh-superagent-native-switch-style]').forEach(node => node.remove())
})

function mockDataTransfer(): DataTransfer {
  const store = new Map<string, string>()
  return {
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    setData: (type: string, value: string) => { store.set(type, value) },
    getData: (type: string) => store.get(type) ?? '',
  } as unknown as DataTransfer
}

function fireDragEvent(target: Element, type: 'dragstart' | 'dragover' | 'drop' | 'dragend' | 'dragleave', opts: {
  clientY?: number
  dataTransfer?: DataTransfer
} = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true }) as DragEvent
  Object.defineProperty(event, 'clientY', { value: opts.clientY ?? 0 })
  Object.defineProperty(event, 'dataTransfer', { value: opts.dataTransfer ?? mockDataTransfer() })
  target.dispatchEvent(event)
  return event
}

function stubRect(el: Element, top: number, height: number) {
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
    top,
    bottom: top + height,
    left: 0,
    right: 200,
    width: 200,
    height,
    x: 0,
    y: top,
    toJSON: () => ({}),
  })
}

async function renderRoster(wide: boolean, onSwitchToNative?: () => void) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(<PanelProvider t={t}>
      <Roster wide={wide} onSwitchToNative={onSwitchToNative}
        sessions={{ list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }} />
    </PanelProvider>)
  })
  await settle()
  return { host, dispose: () => { act(() => root.unmount()); host.remove() } }
}

it('applyCustomOrder and reorderIds handle edge cases purely', () => {
  const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]
  expect(applyCustomOrder(items, x => x.id, []).map(x => x.id)).toEqual(['a', 'b', 'c', 'd'])
  expect(applyCustomOrder(items, x => x.id, ['c', 'a', 'missing', 'c']).map(x => x.id)).toEqual(['c', 'a', 'b', 'd'])
  expect(applyCustomOrder(items, x => x.id, ['unknown']).map(x => x.id)).toEqual(['a', 'b', 'c', 'd'])

  expect(reorderIds(['a', 'b', 'c'], 'c', 'a', 'before')).toEqual(['c', 'a', 'b'])
  expect(reorderIds(['a', 'b', 'c'], 'a', 'b', 'after')).toEqual(['b', 'a', 'c'])
  expect(reorderIds(['a', 'b', 'c'], 'a', 'c', 'after')).toEqual(['b', 'c', 'a'])
  expect(reorderIds(['a', 'b', 'c'], 'a', 'a', 'before')).toEqual(['a', 'b', 'c'])
  expect(reorderIds(['a', 'b', 'c'], 'missing', 'a', 'before')).toEqual(['a', 'b', 'c'])
  expect(reorderIds(['a', 'b', 'c'], 'a', 'missing', 'after')).toEqual(['a', 'b', 'c'])

  expect(mergeSiblingOrder(['x1', 'x2', 'a', 'b'], ['a', 'b', 'c'], 'c', 'a', 'before'))
    .toEqual(['x1', 'x2', 'c', 'a', 'b'])
})

it('reorders group chats via drag-and-drop and persists to localStorage', async () => {
  server.teams = {
    teams: [
      { id: 'all-hands', name: 'All-hands', kind: 'group', members: [{ id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' }] },
      { id: 'design', name: '设计组', kind: 'group', members: [{ id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' }] },
      { id: 'infra', name: '基建组', kind: 'group', members: [{ id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' }] },
    ],
  }

  const view = await renderRoster(true)
  try {
    const groupIds = () => [...view.host.querySelectorAll<HTMLLIElement>('li[data-draggable-kind="group"]')]
      .map(el => el.dataset.draggableId)
    expect(groupIds()).toEqual(['all-hands', 'design', 'infra'])

    const infraLi = view.host.querySelector<HTMLLIElement>('li[data-draggable-id="infra"]')!
    const allHandsLi = view.host.querySelector<HTMLLIElement>('li[data-draggable-id="all-hands"]')!
    stubRect(allHandsLi, 100, 32)
    const dt = mockDataTransfer()

    await act(async () => { fireDragEvent(infraLi, 'dragstart', { dataTransfer: dt }) })
    expect(infraLi.dataset.dragging).toBe('true')

    await act(async () => { fireDragEvent(allHandsLi, 'dragover', { clientY: 105, dataTransfer: dt }) })
    expect(allHandsLi.dataset.dropPosition).toBe('before')

    await act(async () => { fireDragEvent(allHandsLi, 'drop', { clientY: 105, dataTransfer: dt }) })
    expect(groupIds()).toEqual(['infra', 'all-hands', 'design'])
    expect(allHandsLi.dataset.dropPosition).toBeUndefined()
    expect(infraLi.dataset.dragging).toBeUndefined()

    const saved = readRosterOrder()
    expect(saved.groups).toEqual(['infra', 'all-hands', 'design'])
    expect(JSON.parse(window.localStorage.getItem(ROSTER_ORDER_STORAGE_KEY)!).groups)
      .toEqual(['infra', 'all-hands', 'design'])

    // Drag infra after design
    const infraLi2 = view.host.querySelector<HTMLLIElement>('li[data-draggable-id="infra"]')!
    const designLi = view.host.querySelector<HTMLLIElement>('li[data-draggable-id="design"]')!
    stubRect(designLi, 200, 32)
    await act(async () => { fireDragEvent(infraLi2, 'dragstart', { dataTransfer: dt }) })
    await act(async () => { fireDragEvent(designLi, 'dragover', { clientY: 228, dataTransfer: dt }) })
    expect(designLi.dataset.dropPosition).toBe('after')
    await act(async () => { fireDragEvent(designLi, 'drop', { clientY: 228, dataTransfer: dt }) })
    expect(groupIds()).toEqual(['all-hands', 'design', 'infra'])
  } finally {
    view.dispose()
  }
})

it('reorders sibling PM nodes via drag-and-drop, persists to localStorage, and blocks cross-level drops', async () => {
  server.superagents = {
    superagents: [
      { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
      { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
      { id: 'pm-a', name: 'PM Alpha', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-a' },
      { id: 'pm-b', name: 'PM Beta', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-b' },
      { id: 'pm-c', name: 'PM Gamma', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-c' },
      { id: 'dev-1', name: 'Dev One', role: 'specialist', layer: 'specialist', roleKind: 'developer', parentSessionId: 's-a', sessionId: 's-dev-1' },
    ],
  }
  server.workspaceRoster = {
    tree: {
      nodes: [
        { id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, sessionId: 'superagent-alice' },
        { id: 'pm-a', name: 'PM Alpha', cwd: '/a', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'alice', parentSource: 'path', compressed: false, depth: 1, superagentId: 'pm-a', sessionId: 's-a' },
        { id: 'pm-b', name: 'PM Beta', cwd: '/b', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'alice', parentSource: 'path', compressed: false, depth: 1, superagentId: 'pm-b', sessionId: 's-b' },
        { id: 'pm-c', name: 'PM Gamma', cwd: '/c', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'alice', parentSource: 'path', compressed: false, depth: 1, superagentId: 'pm-c', sessionId: 's-c' },
        { id: 'dev-1', name: 'Dev One', cwd: '/a', layer: 'specialist', roleKind: 'developer', level: 1, status: 'active', updatedAt: '', parentId: 'pm-a', parentSource: 'explicit', compressed: false, depth: 2, superagentId: 'dev-1', sessionId: 's-dev-1' },
      ],
    },
    active: [],
    archived: [],
  }

  const view = await renderRoster(true)
  try {
    const rootChildIds = () => [...view.host.querySelectorAll<HTMLLIElement>('.dt-ws-root > .dt-ws-children > li.dt-ws-node')]
      .map(el => el.dataset.nodeId)
    expect(rootChildIds()).toEqual(['pm-a', 'pm-b', 'pm-c'])

    const pmC = view.host.querySelector<HTMLLIElement>('li[data-node-id="pm-c"]')!
    const pmA = view.host.querySelector<HTMLLIElement>('li[data-node-id="pm-a"]')!
    const pmALine = pmA.querySelector<HTMLElement>(':scope > .dt-roster-line')!
    stubRect(pmALine, 50, 32)
    const dt = mockDataTransfer()

    await act(async () => { fireDragEvent(pmC, 'dragstart', { dataTransfer: dt }) })
    expect(pmC.dataset.dragging).toBe('true')
    await act(async () => { fireDragEvent(pmA, 'dragover', { clientY: 54, dataTransfer: dt }) })
    expect(pmA.dataset.dropPosition).toBe('before')
    await act(async () => { fireDragEvent(pmA, 'drop', { clientY: 54, dataTransfer: dt }) })

    expect(rootChildIds()).toEqual(['pm-c', 'pm-a', 'pm-b'])
    expect(readRosterOrder().pm).toEqual(['pm-c', 'pm-a', 'pm-b'])

    // Cross-level drag (child dev-1 onto root-level sibling pm-b) must NOT activate drop indicator or reorder.
    const dev1 = view.host.querySelector<HTMLLIElement>('li[data-node-id="dev-1"]')!
    const pmB = view.host.querySelector<HTMLLIElement>('li[data-node-id="pm-b"]')!
    stubRect(pmB.querySelector<HTMLElement>(':scope > .dt-roster-line')!, 120, 32)
    await act(async () => { fireDragEvent(dev1, 'dragstart', { dataTransfer: dt }) })
    await act(async () => { fireDragEvent(pmB, 'dragover', { clientY: 124, dataTransfer: dt }) })
    expect(pmB.dataset.dropPosition).toBeUndefined()
    await act(async () => { fireDragEvent(pmB, 'drop', { clientY: 124, dataTransfer: dt }) })
    expect(rootChildIds()).toEqual(['pm-c', 'pm-a', 'pm-b'])
  } finally {
    view.dispose()
  }

  // Remounting picks up persisted order from localStorage.
  const view2 = await renderRoster(true)
  try {
    const rootChildIds = [...view2.host.querySelectorAll<HTMLLIElement>('.dt-ws-root > .dt-ws-children > li.dt-ws-node')]
      .map(el => el.dataset.nodeId)
    expect(rootChildIds).toEqual(['pm-c', 'pm-a', 'pm-b'])
  } finally {
    view2.dispose()
  }
})

it('unifies roster and native view-switch icon buttons and toggles cleanly', async () => {
  const onSwitch = vi.fn()
  const view = await renderRoster(true, onSwitch)
  try {
    const rosterHead = view.host.querySelector<HTMLElement>('.dt-roster-top > .dt-roster-head')!
    const rosterBtn = rosterHead.querySelector<HTMLButtonElement>('button[data-sidebar-view-switch]')!
    expect(rosterBtn).not.toBeNull()
    expect(rosterHead.firstElementChild).toBe(rosterBtn)
    expect(rosterBtn.className).toBe('dt-roster-view-switch')
    expect(rosterBtn.title).toBe(zh.sidebarSwitchToNative)
    expect(rosterBtn.getAttribute('aria-label')).toBe(zh.sidebarSwitchToNative)
    const rosterSvg = rosterBtn.querySelector('svg')!
    expect(rosterSvg).not.toBeNull()
    expect(rosterSvg.getAttribute('width')).toBe('16')
    expect(rosterSvg.getAttribute('height')).toBe('16')
    expect(rosterBtn.querySelector('.dt-roster-sr')?.textContent).toBe(zh.sidebarSwitchToNative)
    await act(async () => { rosterBtn.click() })
    expect(onSwitch).toHaveBeenCalledTimes(1)
  } finally {
    view.dispose()
  }

  // Native return button shares the exact same 16x16 stroke SVG + sr caption + title + aria-label contract.
  const slots = {
    inject: (_name: string, cb: () => void | (() => void)) => { cb(); return () => {} },
    register: () => () => {},
  }
  const controller = installWorkspaceViewController({ slots, get: () => undefined } as never, t)
  try {
    const header = document.createElement('div')
    header.setAttribute('data-sidebar-workspace-header', '')
    document.body.append(header)
    controller.switchToNative()
    const nativeBtn = header.querySelector<HTMLButtonElement>('button[data-dsh-superagent-native-switch]')!
    expect(nativeBtn).not.toBeNull()
    expect(nativeBtn.className).toBe('dt-roster-native-return')
    expect(nativeBtn.title).toBe(zh.sidebarSwitchToRoster)
    expect(nativeBtn.getAttribute('aria-label')).toBe(zh.sidebarSwitchToRoster)
    const nativeSvg = nativeBtn.querySelector('svg')!
    expect(nativeSvg).not.toBeNull()
    expect(nativeSvg.getAttribute('width')).toBe('16')
    expect(nativeSvg.getAttribute('height')).toBe('16')
    expect(nativeSvg.getAttribute('fill')).toBe('none')
    expect(nativeSvg.getAttribute('stroke')).toBe('currentColor')
    expect(nativeBtn.querySelector('.dt-roster-sr')?.textContent).toBe(zh.sidebarSwitchToRosterShort)

    await act(async () => { nativeBtn.click() })
    expect(controller.getMode()).toBe('roster')
  } finally {
    controller.dispose()
  }
})
