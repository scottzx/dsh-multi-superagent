// @vitest-environment jsdom
// Roster/native sidebar switch: real SlotCore shadowing, persistence, same-page and cross-tab sync, and buttons.
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SlotCore as SlotCoreType } from '@deepseek-ai/dsh-client-ui-slots/client'
import { apply, installWorkspaceViewController, WORKSPACE_VIEW_EVENT, WORKSPACE_VIEW_STORAGE_KEY } from '../src/client/index.tsx'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { ROSTER_COLLAPSE_STORAGE_KEY, Roster } from '../src/client/roster.tsx'
import { settle, translator, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const SLOT = 'sidebar.workspaces'
const PRIORITY = -1_000_000
const NATIVE_SWITCH_ATTR = 'data-dsh-superagent-native-switch'
const t = translator(zh)
const cleanups: Array<() => void> = []

let slotCoreCtor: Promise<typeof SlotCoreType> | undefined
async function loadSlotCore(): Promise<SlotCoreType> {
  if (!slotCoreCtor) {
    slotCoreCtor = (async () => {
  let loaded: { SlotCore?: typeof SlotCoreType } | undefined
  const host = window as Window & { __ModuleLoader__?: { load(entry: { factory: (req: (id: string) => unknown) => unknown }): void } }
  const previous = host.__ModuleLoader__
  host.__ModuleLoader__ = { load: entry => { loaded = entry.factory(() => ({})) as { SlotCore?: typeof SlotCoreType } } }
  try {
    await import('@deepseek-ai/dsh-client-ui-slots/client')
  } finally {
    if (previous === undefined) delete host.__ModuleLoader__
    else host.__ModuleLoader__ = previous
  }
      return loaded!.SlotCore!
    })()
  }
  return new (await slotCoreCtor)()
}

function declareSlot(core: SlotCoreType, nativeComponent?: () => ReactNode): void {
  core.register({ name: 'root', children: { [SLOT]: { kind: 'single', scope: 'root' } } } as never, (() => null) as never)
  if (nativeComponent) core.register({ name: SLOT } as never, nativeComponent as never)
}

function wrapSlots(core: SlotCoreType) {
  const inject = (name: string, callback: () => void | (() => void)) => {
    if (name !== SLOT) return () => {}
    let callbackDispose: (() => void) | undefined
    const check = () => {
      if (core.declarationEpoch(name) === 0) {
        callbackDispose?.()
        callbackDispose = undefined
        return
      }
      if (callbackDispose) return
      const result = callback()
      callbackDispose = typeof result === 'function' ? result : undefined
    }
    check()
    const unsubscribe = core.subscribeDeclaration(name, () => {
      if (core.declarationEpoch(name) === 0) {
        callbackDispose?.()
        callbackDispose = undefined
      } else check()
    })
    return () => { unsubscribe(); callbackDispose?.(); callbackDispose = undefined }
  }
  return {
    inject,
    register: (options: Record<string, unknown>, component: (props: never) => ReactNode) =>
      core.register(options as never, component as never),
    entriesOfSlot: (key: string) => core.entriesOfSlot(key),
    onEntryError: (fn: (key: string, registration: unknown, error: unknown, info: unknown) => void) =>
      core.onEntryError(fn as never),
  }
}

function minimalCtx(slots: ReturnType<typeof wrapSlots> | Record<string, unknown>) {
  return { slots, get: () => undefined } as never
}

function mockSlots() {
  let count = 0
  return {
    slots: {
      inject: (_name: string, callback: () => void | (() => void)) => { callback(); return () => {} },
      register: () => { count += 1; return () => { count -= 1 } },
    },
    registrations: () => count,
  }
}

function createApplyCtx(core: SlotCoreType) {
  const effects: Array<{ label?: string; dispose?: () => void }> = []
  const ctx = {
    slots: wrapSlots(core),
    locale: { register: () => () => {}, bind: () => t },
    effect: (fn: () => unknown, label?: string) => {
      const result = fn()
      effects.push({ label, dispose: typeof result === 'function' ? result as () => void : undefined })
      return result
    },
    sessions: { list: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} }, refresh: vi.fn(async () => {}) },
    uiWorkspace: {},
    get: () => undefined,
  }
  cleanups.push(() => { for (const effect of effects) effect.dispose?.() })
  return ctx
}

beforeEach(() => {
  window.localStorage.removeItem(WORKSPACE_VIEW_STORAGE_KEY)
  window.localStorage.removeItem(ROSTER_COLLAPSE_STORAGE_KEY)
  document.body.replaceChildren()
  document.head.querySelectorAll('[data-dsh-superagent-native-switch-style]').forEach(node => node.remove())
})

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.restoreAllMocks()
  document.body.replaceChildren()
  document.head.querySelectorAll('[data-dsh-superagent-native-switch-style]').forEach(node => node.remove())
})

it('registers the roster at priority -1,000,000 by default and wins the real single slot', async () => {
  const core = await loadSlotCore()
  declareSlot(core, () => null)
  const ctx = createApplyCtx(core)
  apply(ctx as never)
  const entries = core.entries(SLOT)
  expect(entries.some(entry => entry.options.priority === PRIORITY)).toBe(true)
  expect(core.entriesOfSlot(SLOT)[0]!.options.priority).toBe(PRIORITY)
  expect(window.localStorage.getItem(WORKSPACE_VIEW_STORAGE_KEY)).toBeNull()
})

it('disposes the roster entry in native mode and re-registers it on switch back', async () => {
  const core = await loadSlotCore()
  const native = () => null
  declareSlot(core, native)
  const controller = installWorkspaceViewController(minimalCtx(wrapSlots(core)), t)
  cleanups.push(() => controller.dispose())

  expect(core.entriesOfSlot(SLOT)[0]!.options.priority).toBe(PRIORITY)
  controller.switchToNative()
  expect(core.entries(SLOT).some(entry => entry.options.priority === PRIORITY)).toBe(false)
  expect(core.entriesOfSlot(SLOT)[0]!.component).toBe(native)
  expect(window.localStorage.getItem(WORKSPACE_VIEW_STORAGE_KEY)).toBe('native')

  controller.switchToRoster()
  expect(core.entries(SLOT).some(entry => entry.options.priority === PRIORITY)).toBe(true)
  expect(core.entriesOfSlot(SLOT)[0]!.options.priority).toBe(PRIORITY)
  expect(window.localStorage.getItem(WORKSPACE_VIEW_STORAGE_KEY)).toBe('roster')
})

it('falls back on invalid storage, syncs same-page controllers, and never rewrites on storage events', () => {
  window.localStorage.setItem(WORKSPACE_VIEW_STORAGE_KEY, 'garbage')
  const first = mockSlots()
  const second = mockSlots()
  const a = installWorkspaceViewController(minimalCtx(first.slots), t)
  const b = installWorkspaceViewController(minimalCtx(second.slots), t)
  cleanups.push(() => { a.dispose(); b.dispose() })
  expect(a.getMode()).toBe('roster')
  expect(first.registrations()).toBe(1)

  a.switchToNative()
  expect(b.getMode()).toBe('native')
  expect(first.registrations()).toBe(0)
  expect(window.localStorage.getItem(WORKSPACE_VIEW_STORAGE_KEY)).toBe('native')

  const setItem = vi.spyOn(Storage.prototype, 'setItem')
  window.localStorage.setItem(WORKSPACE_VIEW_STORAGE_KEY, 'roster')
  const callsBeforeStorageEvent = setItem.mock.calls.length
  window.dispatchEvent(new StorageEvent('storage', { key: WORKSPACE_VIEW_STORAGE_KEY, newValue: 'roster' }))
  expect(a.getMode()).toBe('roster')
  expect(b.getMode()).toBe('roster')
  expect(setItem).toHaveBeenCalledTimes(callsBeforeStorageEvent)
  expect(window.localStorage.getItem(WORKSPACE_VIEW_STORAGE_KEY)).toBe('roster')
})

async function renderRoster(wide: boolean, onSwitchToNative: () => void) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(<PanelProvider t={t}><Roster wide={wide} onSwitchToNative={onSwitchToNative} /></PanelProvider>)
  })
  await settle()
  return { host, dispose: () => { act(() => root.unmount()); host.remove() } }
}

it('shows the roster switch button at the top in both widths and calls back on click', async () => {
  const wideSwitch = vi.fn()
  const wide = await renderRoster(true, wideSwitch)
  try {
    const button = wide.host.querySelector<HTMLButtonElement>('.dt-roster-view-switch')!
    expect(button).not.toBeNull()
    expect(button.textContent).toBe(zh.sidebarSwitchToNative)
    expect(button.getAttribute('aria-label')).toBe(zh.sidebarSwitchToNative)
    await act(async () => { button.click() })
    expect(wideSwitch).toHaveBeenCalledTimes(1)
  } finally { wide.dispose() }

  const railSwitch = vi.fn()
  const rail = await renderRoster(false, railSwitch)
  try {
    const button = rail.host.querySelector<HTMLButtonElement>('.dt-roster-view-switch')!
    expect(button.textContent).toBe(zh.sidebarSwitchToNativeShort)
    await act(async () => { button.click() })
    expect(railSwitch).toHaveBeenCalledTimes(1)
  } finally { rail.dispose() }
})

it('injects a native header button that returns to the roster and survives header replacement', async () => {
  const core = await loadSlotCore()
  declareSlot(core, () => null)
  const controller = installWorkspaceViewController(minimalCtx(wrapSlots(core)), t)
  cleanups.push(() => controller.dispose())

  const addHeader = () => {
    const header = document.createElement('div')
    header.setAttribute('data-sidebar-workspace-header', '')
    const search = document.createElement('button')
    search.setAttribute('data-session-search', '')
    search.textContent = 'search'
    const actions = document.createElement('div')
    const view = document.createElement('button')
    view.setAttribute('data-view-options', '')
    view.textContent = 'view'
    const add = document.createElement('button')
    add.setAttribute('data-add-workspace', '')
    add.textContent = 'add'
    actions.append(view, add)
    header.append(search, actions)
    document.body.append(header)
    return { header, actions, search, view, add }
  }
  const first = addHeader()
  controller.switchToNative()
  let button = first.header.querySelector<HTMLButtonElement>(`button[${NATIVE_SWITCH_ATTR}]`)!
  expect(button).not.toBeNull()
  expect(button.parentElement).toBe(first.header)
  expect(first.actions.contains(button)).toBe(false)
  expect(first.actions.childElementCount).toBe(2)
  expect(first.view.isConnected).toBe(true)
  expect(first.add.isConnected).toBe(true)
  expect(first.search.isConnected).toBe(true)
  expect(button.type).toBe('button')
  expect(button.className).toBe('dt-roster-native-return')
  expect(button.title).toBe(zh.sidebarSwitchToRoster)
  expect(button.textContent).toBe(zh.sidebarSwitchToRosterShort)

  first.header.remove()
  const second = addHeader()
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  button = second.header.querySelector<HTMLButtonElement>(`button[${NATIVE_SWITCH_ATTR}]`)!
  expect(button).not.toBeNull()

  await act(async () => { button.click() })
  expect(controller.getMode()).toBe('roster')
  expect(document.querySelector(`[${NATIVE_SWITCH_ATTR}]`)).toBeNull()
  expect(core.entriesOfSlot(SLOT)[0]!.options.priority).toBe(PRIORITY)
})

it('keeps a same-page custom-event listener available for host-side synchronization', () => {
  const first = mockSlots()
  const controller = installWorkspaceViewController(minimalCtx(first.slots), t)
  cleanups.push(() => controller.dispose())
  window.dispatchEvent(new CustomEvent(WORKSPACE_VIEW_EVENT, { detail: 'native' }))
  expect(controller.getMode()).toBe('native')
  expect(first.registrations()).toBe(0)
})

it('does not report a missing roster entry as slot-not-active while native mode is active', async () => {
  const core = await loadSlotCore()
  declareSlot(core, () => null)
  window.localStorage.setItem(WORKSPACE_VIEW_STORAGE_KEY, 'native')
  vi.useFakeTimers()
  try {
    const ctx = createApplyCtx(core)
    apply(ctx as never)
    vi.advanceTimersByTime(2500)
    expect(server.requests.filter(request => request.path === 'client-diagnostics')).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})
