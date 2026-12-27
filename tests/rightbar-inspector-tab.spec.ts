import { expect, it, vi } from 'vitest'
import type { T } from '../src/client/text.ts'
import {
  INSPECTOR_TAB_ID, INSPECTOR_TAB_KIND, installInspectorTabPresence, registerSessionSidebar,
} from '../src/client/index.tsx'

const t = ((key: string) => key) as T
type Tab = { id: string; kind: string }
const settle = async (): Promise<void> => { await new Promise(resolve => setTimeout(resolve, 0)) }

/** A tiny stand-in for DSH's SidebarRightController surface used by the presence installer. */
function fakeSidebarRight(initial: Tab[]) {
  const listeners = new Set<() => void>()
  const changed = () => { for (const listener of listeners) listener() }
  const calls: { name: string; args: unknown[] }[] = []
  // Every method reads `this`, like DSH's real SidebarRightController (`this.adopted` etc.).
  // Losing the receiver (const openTab = sb.openTab; openTab(...)) must fail like it does in the host.
  const controller = {
    tabs: initial,
    expanded: true,
    activeId: initial[0]?.id as string | undefined,
    active: vi.fn(function (this: { tabs: Tab[]; activeId?: string }) {
      if (!this) throw new TypeError('active called with an undefined receiver')
      return this.tabs.find(tab => tab.id === this.activeId)
    }),
    openTab: vi.fn(function (this: { tabs: Tab[] }, kind: string, options?: { replaceTab?: string }) {
      if (!this) throw new TypeError("Cannot read properties of undefined (reading 'adopted')")
      calls.push({ name: 'openTab', args: [kind, options] })
      if (options?.replaceTab !== undefined) this.tabs = this.tabs.filter(tab => tab.id !== options.replaceTab)
      this.tabs = [...this.tabs, { id: `t${this.tabs.length + 1}`, kind }]
      changed()
    }),
    focus: vi.fn(function (this: unknown, id: string) {
      if (!this) throw new TypeError('focus called with an undefined receiver')
      calls.push({ name: 'focus', args: [id] })
    }),
    tabsIn: vi.fn(function (this: { tabs: Tab[] }, _sessionId: string) {
      if (!this) throw new TypeError("Cannot read properties of undefined (reading 'adopted')")
      return this.tabs
    }),
    isExpanded: vi.fn(function (this: { expanded: boolean }) {
      if (!this) throw new TypeError('isExpanded called with an undefined receiver')
      return this.expanded
    }),
    mounted: {
      getSnapshot: () => 'session-1',
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    },
    openTabs: {
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    },
  }
  return {
    calls,
    openTab: controller.openTab,
    focus: controller.focus,
    get tabs() { return controller.tabs },
    set tabs(value: Tab[]) { controller.tabs = value; changed() },
    set expanded(value: boolean) { controller.expanded = value },
    setActive(id: string | undefined) { controller.activeId = id },
    hasListener: () => listeners.size > 0,
    controller,
  }
}

it('registers the inspector as its own right-sidebar tab type, never as a guide replacement', () => {
  const registered: unknown[] = []
  const register = vi.fn((definition: unknown) => { registered.push(definition); return () => {} })
  const slots = {
    inject: (_name: string, callback: () => void) => { callback(); return () => {} },
    register: () => () => {},
  }
  const ctx = {
    slots,
    inject: (deps: string[], callback: (child: unknown) => void) => {
      callback({
        sidebarRightTabs: { register },
        sidebarRight: fakeSidebarRight([{ id: 'guide', kind: 'guide' }]).controller,
        effect: (fn: () => unknown) => fn(),
        get: () => undefined,
      })
    },
    get: () => undefined,
  }
  const dispose = registerSessionSidebar(ctx as never, t)
  expect(register).toHaveBeenCalledTimes(1)
  const definition = registered[0] as { id: string; kind: string; priority: string; guide?: unknown; title: () => string }
  expect(definition).toMatchObject({ id: INSPECTOR_TAB_ID, kind: INSPECTOR_TAB_KIND, priority: 'extension' })
  expect(definition.guide).toBeUndefined()
  expect(definition.title()).toBe('sidebarInspectorTab')
  dispose()
})

it('seeds the inspector in the guide slot (tab 0), restores the guide as a peer, and keeps the inspector present', async () => {
  const state = fakeSidebarRight([{ id: 'guide-1', kind: 'guide' }])
  const dispose = installInspectorTabPresence(state.controller)
  try {
    await settle()
    expect(state.tabs.map(tab => tab.kind)).toEqual([INSPECTOR_TAB_KIND, 'guide'])
    expect(state.openTab.mock.calls[0]).toEqual([INSPECTOR_TAB_KIND, { replaceTab: 'guide-1' }])
    expect(state.focus).toHaveBeenCalledTimes(1)

    // Selecting another tab does not reorder or steal focus: only the initial seed is selected.
    state.focus.mockClear()
    state.openTab.mockClear()
    state.tabs = [...state.tabs]
    await settle()
    expect(state.openTab).not.toHaveBeenCalled()

    // A route that bypasses the hidden close control still cannot lose the inspector tab.
    state.tabs = state.tabs.filter(tab => tab.kind !== INSPECTOR_TAB_KIND)
    await settle()
    expect(state.tabs.map(tab => tab.kind)).toEqual([INSPECTOR_TAB_KIND, 'guide'])
    expect(state.tabs[0]!.kind).toBe(INSPECTOR_TAB_KIND)
  } finally { dispose() }
  expect(state.hasListener()).toBe(false)
})

it('keeps focus on an active timeline tab after seeding the inspector', async () => {
  const state = fakeSidebarRight([{ id: 'tl-1', kind: 'timeline' }])
  state.setActive('tl-1')
  const dispose = installInspectorTabPresence(state.controller)
  try {
    await settle()
    const mine = state.tabs.find(tab => tab.kind === INSPECTOR_TAB_KIND)
    expect(mine).toBeDefined()
    expect(state.focus).toHaveBeenCalledTimes(1)
    expect(state.focus).toHaveBeenCalledWith('tl-1')
    expect(state.focus).not.toHaveBeenCalledWith(mine!.id)
  } finally { dispose() }
})

it('keeps focus on a timeline tab while replacing the guide slot', async () => {
  const state = fakeSidebarRight([{ id: 'guide-1', kind: 'guide' }, { id: 'tl-1', kind: 'timeline' }])
  state.setActive('tl-1')
  const dispose = installInspectorTabPresence(state.controller)
  try {
    await settle()
    expect(state.tabs.some(tab => tab.kind === INSPECTOR_TAB_KIND)).toBe(true)
    expect(state.focus).toHaveBeenCalledTimes(1)
    expect(state.focus).toHaveBeenCalledWith('tl-1')
  } finally { dispose() }
})

it('still seeds the inspector when active() throws', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const state = fakeSidebarRight([{ id: 'guide-1', kind: 'guide' }])
    state.controller.active.mockImplementation(() => { throw new Error('active exploded') })
    const dispose = installInspectorTabPresence(state.controller)
    try {
      await settle()
      expect(state.tabs.map(tab => tab.kind)).toEqual([INSPECTOR_TAB_KIND, 'guide'])
      expect(errors.mock.calls.some(call => String(call[0]).includes('inspector tab active'))).toBe(true)
      expect(state.focus).toHaveBeenCalledTimes(1)
    } finally { dispose() }
  } finally { errors.mockRestore() }
})

it('waits for expansion (never auto-expands a collapsed rightbar) and tolerates an empty surface', async () => {
  const state = fakeSidebarRight([])
  const dispose = installInspectorTabPresence(state.controller)
  try {
    await settle()
    expect(state.openTab).not.toHaveBeenCalled()
    state.tabs = [{ id: 'guide-1', kind: 'guide' }]
    await settle()
    expect(state.tabs[0]!.kind).toBe(INSPECTOR_TAB_KIND)
  } finally { dispose() }

  const collapsed = fakeSidebarRight([{ id: 'guide-1', kind: 'guide' }])
  collapsed.expanded = false
  const stop = installInspectorTabPresence(collapsed.controller)
  try {
    await settle()
    expect(collapsed.openTab).not.toHaveBeenCalled()
    expect(collapsed.tabs.map(tab => tab.kind)).toEqual(['guide'])
  } finally { stop() }
})

it('reports a thrown receiver error instead of swallowing it silently', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const sb = {
      openTab: () => {},
      focus: () => {},
      isExpanded: () => true,
      tabsIn: () => { throw new TypeError("Cannot read properties of undefined (reading 'adopted')") },
      mounted: { getSnapshot: () => 'session-1', subscribe: () => () => {} },
      openTabs: { subscribe: () => () => {} },
    }
    const dispose = installInspectorTabPresence(sb as never)
    await settle()
    expect(errors).toHaveBeenCalled()
    expect(String(errors.mock.calls[0]![0])).toContain('inspector tab tabsIn')
    dispose()
  } finally { errors.mockRestore() }
})

/**
 * Models SidebarRightController's adopt() sync ordering: the `openTabs` inventory notification fires
 * BEFORE `tabDomain.sync(layout)`, and reads the layout object captured before notifying. A listener
 * that mutates the layout synchronously therefore leaves the new tab without a committed occurrence
 * once the outer sync resumes (the host render then throws "has no committed occurrence").
 */
function reentrantSidebarRight(initial: Tab[], initiallyExpanded = true) {
  let tabs = initial
  let expanded = initiallyExpanded
  const occurrences = new Set<string>()
  const openTabsListeners = new Set<() => void>()
  const mountedListeners = new Set<() => void>()
  let nextId = 0
  const tabDomainSync = (layoutTabs: readonly Tab[]): void => {
    const present = new Set(layoutTabs.map(tab => tab.id))
    for (const id of [...occurrences]) if (!present.has(id)) occurrences.delete(id)
    for (const id of present) occurrences.add(id)
  }
  const commit = (next: Tab[]): void => {
    tabs = next
    const captured = next
    for (const listener of [...openTabsListeners]) listener()
    tabDomainSync(captured)
  }
  const controller = {
    mounted: {
      getSnapshot: () => 'session-1',
      subscribe: (listener: () => void) => { mountedListeners.add(listener); return () => { mountedListeners.delete(listener) } },
    },
    openTabs: {
      subscribe: (listener: () => void) => { openTabsListeners.add(listener); return () => { openTabsListeners.delete(listener) } },
    },
    tabsIn: () => tabs,
    isExpanded: () => expanded,
    openTab: (kind: string, options?: { replaceTab?: string }) => {
      const base = options?.replaceTab === undefined ? tabs : tabs.filter(tab => tab.id !== options.replaceTab)
      commit([...base, { id: `tab${++nextId}`, kind }])
    },
    focus: () => {},
  }
  return {
    controller,
    tabs: () => tabs,
    occurrenceIds: () => [...occurrences],
    adopt: () => { commit([...tabs]) },
    expandAndSeed: (guideId = 'guide-seed') => { expanded = true; commit([...tabs, { id: guideId, kind: 'guide' }]) },
    close: (id: string) => { commit(tabs.filter(tab => tab.id !== id)) },
    renderFailure: (): string | undefined => {
      for (const tab of tabs) if (!occurrences.has(tab.id)) return `tab "${tab.id}" has no committed occurrence in session "session-1"`
      return undefined
    },
  }
}

it('does not mutate during an adopt notification: the empty first expansion keeps tab 0 and a committed occurrence', async () => {
  const host = reentrantSidebarRight([], false)
  const dispose = installInspectorTabPresence(host.controller)
  try {
    await settle()
    expect(host.tabs()).toEqual([])
    host.expandAndSeed()
    // The listener must not have opened anything synchronously in the notification: the seed is intact.
    expect(host.tabs().map(tab => tab.kind)).toEqual(['guide'])
    expect(host.renderFailure()).toBeUndefined()
    await settle()
    expect(host.tabs().map(tab => tab.kind)).toEqual([INSPECTOR_TAB_KIND, 'guide'])
    expect(host.renderFailure()).toBeUndefined()
    expect(host.occurrenceIds().sort()).toEqual(host.tabs().map(tab => tab.id).sort())
  } finally { dispose() }
})

it('restores the inspector after a right-click close without breaking occurrence reconciliation', async () => {
  const host = reentrantSidebarRight([{ id: 'tab1', kind: 'guide' }], true)
  const dispose = installInspectorTabPresence(host.controller)
  try {
    await settle()
    expect(host.tabs().map(tab => tab.kind)).toEqual([INSPECTOR_TAB_KIND, 'guide'])
    host.close(host.tabs()[0]!.id)
    expect(host.renderFailure()).toBeUndefined()
    await settle()
    expect(host.tabs().map(tab => tab.kind)).toEqual([INSPECTOR_TAB_KIND, 'guide'])
    expect(host.renderFailure()).toBeUndefined()
    expect(host.occurrenceIds().sort()).toEqual(host.tabs().map(tab => tab.id).sort())
  } finally { dispose() }
})

it('leaves a reloaded inspector+guide layout alone while adoption reconciles it', async () => {
  const host = reentrantSidebarRight([
    { id: 'tab11', kind: INSPECTOR_TAB_KIND }, { id: 'tab12', kind: 'guide' },
  ], true)
  const dispose = installInspectorTabPresence(host.controller)
  try {
    host.adopt()
    await settle()
    expect(host.tabs().map(tab => tab.id)).toEqual(['tab11', 'tab12'])
    expect(host.renderFailure()).toBeUndefined()
    expect(host.occurrenceIds().sort()).toEqual(['tab11', 'tab12'])
  } finally { dispose() }
})
