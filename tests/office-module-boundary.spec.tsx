// @vitest-environment jsdom
/**
 * Boundary regression tests for the self-contained Command Office module.
 *
 * These lock in the contract the module refactor established:
 *   1. The module directory never imports a host *service* (panel provider, SSE, stores, locale registry).
 *   2. Host types may cross the boundary only as `import type` (no runtime coupling).
 *   3. The pure view renders from an injected adapter alone, with no PanelProvider in the tree.
 *   4. The pure projection stays free of React and of host runtime modules.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import {
  OfficeAdapterProvider,
  OfficePage,
  buildOfficeModel,
  officeText,
  type OfficeAdapter,
} from '../src/client/office/index.ts'
import type { StateView } from '../src/client/api.ts'
import { translator } from './fixtures/panel.tsx'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []

function mountNode(element: React.ReactNode) {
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
  act(() => { root.render(element) })
  return { host, root, unmount }
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.restoreAllMocks()
})

const MODULE_DIR = join(process.cwd(), 'src/client/office')
const MODULE_FILES = readdirSync(MODULE_DIR).filter(name => /\.(ts|tsx)$/.test(name))

/** Host modules the Office module must never import at runtime: they carry host services or state. */
const FORBIDDEN_HOST_RUNTIME_MODULES = [
  'provider.tsx',      // PanelProvider / PanelContext / usePanel / usePanelData
  'a2a-live.ts',       // SSE stream + workbench polling
  'workspace-model.ts',// workspace store + roster query hook
  'locales.ts',        // host locale registry / dictionary
  'index.tsx',         // the host client entry (panel registration)
  'roster.tsx',        // sibling host view
  'app.tsx',           // host main panel
  'office-panel-host.tsx', // the host connector that injects the adapter
]

describe('Office module boundary: the module directory is self-contained', () => {
  it('ships the expected module files behind a single public entry', () => {
    expect(MODULE_FILES.sort()).toEqual([
      'adapter.tsx',
      'index.ts',
      'office-kittens.tsx',
      'office-locales.ts',
      'office-model.ts',
      'office-page.tsx',
      'office-scene.tsx',
    ])
    // The public entry is the only module file that re-exports the feature surface.
    const entry = readFileSync(join(MODULE_DIR, 'index.ts'), 'utf8')
    expect(entry).toContain("export { OfficePage } from './office-page.tsx'")
    expect(entry).toContain("export { OfficeAdapterProvider, useOfficeAdapter, type OfficeAdapter } from './adapter.tsx'")
  })

  it('never imports a host service module at runtime', () => {
    const violations: string[] = []
    for (const file of MODULE_FILES) {
      const source = readFileSync(join(MODULE_DIR, file), 'utf8')
      for (const line of source.split('\n')) {
        const match = /^\s*import\s+(?!type\s)(.*?)\s+from\s+['"]([^'"]+)['"]/.exec(line)
        if (!match) continue
        const specifier = match[2]!
        for (const forbidden of FORBIDDEN_HOST_RUNTIME_MODULES) {
          // `import type` lines are erased at compile time and are checked separately.
          if (specifier.endsWith(forbidden)) violations.push(`${file}: ${line.trim()}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('crosses the host boundary only through type-only imports', () => {
    // Whitelist criterion: pure leaf helper with no host service/state or React dependency
    // (plus shared UI leaf primitives / CSS). Every other host runtime import remains forbidden.
    const allowedRuntime = ['controls.tsx', 'session-status-dot.tsx', 'workspace-root.ts', 'workbench-link.ts']
    const violations: string[] = []
    for (const file of MODULE_FILES) {
      const source = readFileSync(join(MODULE_DIR, file), 'utf8')
      for (const line of source.split('\n')) {
        const match = /^\s*import\s+(?!type\s)(.*?)\s+from\s+['"](\.\.\/[^'"]+)['"]/.exec(line)
        if (!match) continue
        const specifier = match[2]!
        const leaf = specifier.split('/').pop()!
        if (!allowedRuntime.includes(leaf)) violations.push(`${file}: ${line.trim()}`)
      }
    }
    expect(violations).toEqual([])
  })

  it('keeps the pure projection free of React and of host runtime modules', () => {
    const model = readFileSync(join(MODULE_DIR, 'office-model.ts'), 'utf8')
    expect(model).not.toMatch(/from 'react'/)
    expect(model).not.toMatch(/\buse(State|Effect|Memo|Ref|Callback)\b/)
    // Host contracts may only cross as erased types; value imports are limited to a pure leaf helper
    // with no host service/state or React dependency (`workspace-root.ts`, `core/workbench-link.ts`).
    for (const line of model.split('\n')) {
      if (!/^\s*import\s/.test(line)) continue
      if (line.includes('import type')) continue
      expect(line).toMatch(/from '(?:\.\.\/workspace-root\.ts|\.\.\/\.\.\/core\/workbench-link\.ts)'/)
    }
  })
})

describe('Office adapter layer: the host injects locale, data and shell services', () => {
  function makeAdapter(overrides: Partial<OfficeAdapter> = {}): OfficeAdapter {
    const state = {
      setup: {
        machine: { stateDir: '/srv/state', promptMaxChars: 100_000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15_000 },
        problem: null,
        feishuProblem: null,
        accounts: { repository: 'acme/dsh-superagent', agent: 'bot', feishu: { appId: 'cli_1', brand: 'feishu', botId: 'ou_bot', name: 'OfficeBot' } },
      },
      load: { running: 0, queued: 0, a2aRunning: 0, maxWorkers: 4 },
      masterId: 'master-bob',
      businessSessionId: 'superagent-alice',
      paused: false,
      health: {},
      superagents: [{ id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true }],
    } as unknown as StateView
    return {
      t: translator(zh),
      errorText: failure => failure instanceof Error ? failure.message : String(failure),
      teamName: (_t, team) => team.name,
      navigate: vi.fn(),
      openSession: vi.fn(async () => {}),
      notify: vi.fn(),
      state,
      sessions: undefined,
      roster: undefined,
      teams: [],
      a2aTasks: [],
      approvals: [],
      reload: vi.fn(),
      ...overrides,
    }
  }

  it('renders the scene from an injected adapter alone, with no PanelProvider mounted', () => {
    const adapter = makeAdapter()
    const view = mountNode(
      <OfficeAdapterProvider value={adapter}>
        <OfficePage onSwitchAttended={() => {}} />
      </OfficeAdapterProvider>,
    )

    // The office rendered from injected data only: Bob, Alice and the lounge are present.
    expect(view.host.querySelector('[data-office-node="bob"]')).not.toBeNull()
    expect(view.host.querySelector('[data-office-node="alice"]')).not.toBeNull()
    expect(view.host.querySelector('[data-office-node="lounge"]')).not.toBeNull()
    // Copy came from the injected translator.
    expect(view.host.textContent).toContain(zh.officeTitle)
    // The attention queue rendered its empty state from injected data (no host fetch happened).
    expect(view.host.querySelector('section[aria-label] .dt-off-empty')).not.toBeNull()
  })

  it('routes drill-down through the injected shell services only', () => {
    const navigate = vi.fn()
    const openSession = vi.fn(async () => {})
    const adapter = makeAdapter({ navigate, openSession })
    const view = mountNode(
      <OfficeAdapterProvider value={adapter}>
        <OfficePage />
      </OfficeAdapterProvider>,
    )

    // Clicking Alice focuses her card; the "open 1:1 chat" action calls the injected opener.
    const aliceNode = view.host.querySelector<SVGGElement>('[data-office-node="alice"]')!
    act(() => { aliceNode.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    const directBtn = view.host.querySelector<HTMLButtonElement>('.dt-off-focus .dt-off-link-btn')!
    act(() => { directBtn.click() })
    expect(openSession).toHaveBeenCalledWith('superagent-alice')

    // The completed KPI navigates through the injected navigator.
    const completedKpi = view.host.querySelector<HTMLButtonElement>('[data-kpi="completed"]')!
    act(() => { completedKpi.click() })
    expect(navigate).toHaveBeenCalledWith({ page: 'execution', query: { filter: 'ended' } })
  })

  it('refreshes every data source through the injected reload hook', () => {
    const reload = vi.fn()
    const adapter = makeAdapter({ reload })
    const view = mountNode(
      <OfficeAdapterProvider value={adapter}>
        <OfficePage />
      </OfficeAdapterProvider>,
    )
    const refreshBtn = view.host.querySelector<HTMLButtonElement>(`button[aria-label="${zh.officeRefresh}"]`)!
    expect(refreshBtn).not.toBeNull()
    act(() => { refreshBtn.click() })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('fails loudly when the module is mounted without a host adapter', () => {
    // An error boundary captures the failure so React does not report it as uncaught.
    class Boundary extends React.Component<{ children: React.ReactNode }, { error?: string }> {
      state: { error?: string } = {}
      static getDerivedStateFromError(error: unknown) { return { error: error instanceof Error ? error.message : String(error) } }
      render() { return this.state.error ? <span data-error={this.state.error} /> : this.props.children }
    }
    const view = mountNode(
      <Boundary>
        <OfficePage />
      </Boundary>,
    )
    expect(view.host.querySelector('[data-error]')?.getAttribute('data-error')).toMatch(/OfficeAdapterProvider/)
  })
})

describe('Office copy slice: the module owns its bilingual entries', () => {
  it('exposes every office key bilingually and keeps the host dictionary identical', () => {
    const keys = Object.keys(officeText)
    expect(keys.length).toBe(67)
    for (const key of keys) {
      const pair = (officeText as Record<string, readonly [string, string]>)[key]!
      expect(pair[0]!.length).toBeGreaterThan(0)
      expect(pair[1]!.length).toBeGreaterThan(0)
      // The host dictionary still resolves the same strings under the same keys.
      expect((zh as Record<string, string>)[key]).toBe(pair[0])
      expect((en as Record<string, string>)[key]).toBe(pair[1])
    }
  })

  it('builds the same projection from an adapter-shaped input as from raw host data', () => {
    const state = {
      businessSessionId: 'superagent-alice',
      superagents: [{ id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true }],
    } as unknown as StateView
    const model = buildOfficeModel({ state })
    expect(model.commandDeck.alice.name).toBe('Alice')
    expect(model.commandDeck.alice.sessionId).toBe('superagent-alice')
  })
})
