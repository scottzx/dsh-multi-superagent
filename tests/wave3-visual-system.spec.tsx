// @vitest-environment jsdom
// Wave 3 static and component guards: token layer, accent discipline, dual-encoded states, glossary, search, and anti-jitter.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { Glossary, SearchBox } from '../src/client/app.tsx'
import { DOT_SHAPES, Dot, type DotState } from '../src/client/controls.tsx'
import { en, zh } from '../src/client/locales.ts'
import { PRESENCE_SHAPES, presenceShape } from '../src/client/presence.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { Roster } from '../src/client/roster.tsx'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { found, server } from './fixtures/panel-server.ts'

usePanel()
afterEach(() => { vi.unstubAllGlobals() })

const read = (name: string) => readFileSync(join(process.cwd(), 'src/client', name), 'utf8')
const rule = (source: string, selector: string) => source.split('\n').map(line => line.trim())
  .find(line => line.startsWith(`${selector} {`) || line.startsWith(`${selector}{`))
const lineStarting = (source: string, prefix: string) => source.split('\n').find(line => line.trimStart().startsWith(prefix)) ?? ''
const key = (target: HTMLElement, name: string) => act(async () => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
})

it('defines one --dt-* token layer for light and dark, with fallbacks in standalone component CSS', () => {
  const client = read('client.css')
  const root = lineStarting(client, ':root {')
  const light = lineStarting(client, 'body:not([data-ds-dark-theme]) {')
  const dark = lineStarting(client, 'body[data-ds-dark-theme] {')
  const palette = ['--dt-accent', '--dt-danger', '--dt-success', '--dt-ink-primary', '--dt-ink-secondary', '--dt-ink-muted',
    '--dt-surface-subtle', '--dt-surface-band', '--dt-hairline', '--dt-shadow-card', '--dt-radius-card']
  expect(palette.every(token => root.includes(`${token}:`))).toBe(true)
  expect(palette.every(token => light.includes(`${token}:`) || token === '--dt-radius-card')).toBe(true)
  expect(palette.every(token => dark.includes(`${token}:`) || token === '--dt-radius-card')).toBe(true)
  // Light text is pinned to the AA values; dark mode never inherits #5F6368 or #6B7075.
  expect(light).toContain('--dt-ink-secondary: #5F6368')
  expect(light).toContain('--dt-ink-muted: #6B7075')
  expect(dark).toContain('--dt-ink-secondary:')
  expect(dark).toContain('--dt-surface-band:')
  expect(dark).not.toContain('#5F6368')
  expect(dark).not.toContain('#6B7075')
  // Wave 1's scoped guard is untouched: exactly one light override line, and never inside a dark selector.
  expect(rule(client, 'body:not([data-ds-dark-theme]) .dt-page, body:not([data-ds-dark-theme]) .dt-embedded, body:not([data-ds-dark-theme]) .dt-roster, body:not([data-ds-dark-theme]) .dt-gc-shell'))
    .toContain('--dsw-alias-label-secondary: #5F6368')
  expect(client.split('\n').filter(text => text.includes('--dsw-alias-label-secondary: #5F6368'))).toHaveLength(1)
  // --dt-accent-soft resolves its var() at the declaring element, so both body scopes must declare it explicitly.
  expect(light).toContain('--dt-accent-soft:')
  expect(dark).toContain('--dt-accent-soft:')
  expect(dark).toMatch(/--dt-accent-soft: color-mix\(in srgb, var\(--dt-accent\) 1[4-8]%/)
  // Unused tokens are gone.
  expect(root).not.toContain('--dt-warning')
  expect(root).not.toContain('--dt-content-max')
  for (const name of ['roster.css', 'group-chat.css', 'right-sidebar.css', 'chat.css']) {
    const css = read(name)
    expect(css).toContain('var(--dt-')
    // Every standalone var(--dt-*) call carries an explicit literal fallback.
    expect([...css.matchAll(/var\(--dt-[a-zA-Z0-9-]+\)/g)].map(match => match[0])).toEqual([])
  }
  expect(read('roster.css')).toContain('var(--dt-accent, var(--dsw-alias-brand-primary')
  expect(read('group-chat.css')).toContain('var(--dt-shadow-card')
})

it('reserves the brand accent for primary CTAs, focus rings and selected controls, with semantic red/green only for real states', () => {
  const client = read('client.css')
  expect(rule(client, '.dt-btn-primary')).toContain('background: var(--dt-accent')
  expect(rule(client, '.dt-btn:focus-visible')).toContain('outline: 2px solid var(--dt-accent')
  expect(rule(client, ".dt-tab[aria-selected='true']")).toContain('var(--dt-accent')
  expect(rule(client, ".dt-tag[data-tone='info']")).not.toContain('state-business-primary')
  expect(rule(client, ".dt-tag[data-tone='warning']")).not.toContain('state-warn-primary')
  expect(rule(client, ".dt-tag[data-tone='success']")).toContain('var(--dt-success')
  expect(rule(client, ".dt-tag[data-tone='danger']")).toContain('var(--dt-danger')
  expect(read('rows.tsx')).toContain("tone = review.verdict === 'accepted' ? 'success' : review.verdict === 'stopped' ? 'danger' : 'warning'")
})

it('double-encodes every Dot state with a distinct shape class and data-shape attribute', async () => {
  const states: DotState[] = ['done', 'ongoing', 'error', 'warning', 'idle']
  const expectedClass: Record<DotState, string> = { done: 'dt-dot-solid', ongoing: 'dt-dot-ring', error: 'dt-dot-cross',
    warning: 'dt-dot-square', idle: 'dt-state-dot' }
  expect(DOT_SHAPES).toEqual({ ongoing: 'ring', done: 'solid', error: 'cross', warning: 'square', idle: 'dot' })
  expect(PRESENCE_SHAPES).toEqual({ request: 'square', working: 'ring', done: 'solid', idle: 'dot' })
  expect(presenceShape('request')).toBe('square')
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(<>{states.map(state => <Dot key={state} state={state} label={state} />)}</>) })
  const dots = [...host.querySelectorAll<HTMLElement>('[data-state]')]
  expect(dots).toHaveLength(states.length)
  for (const [index, state] of states.entries()) {
    expect(dots[index]!.getAttribute('data-shape')).toBe(DOT_SHAPES[state])
    expect(dots[index]!.classList.contains(expectedClass[state])).toBe(true)
  }
  expect(host.querySelectorAll('[role="img"][aria-label]')).toHaveLength(states.length)
  // A decorative dot (Glossary legend) leaves the label to its adjacent span.
  await act(async () => { root.render(<Dot state="done" label="Decorative" decorative />) })
  expect(host.querySelector('[role="img"]')).toBeNull()
  expect(host.querySelector('[data-shape="solid"]')?.getAttribute('aria-hidden')).toBe('true')
  await act(async () => { root.unmount() })
  host.remove()
})

it('renders the Glossary legend before a two-column term grid with headers on both tables', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(<PanelProvider t={translator(zh)}><Glossary open onClose={() => {}} /></PanelProvider>) })
  await settle()
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  const body = dialog.querySelector<HTMLElement>('.dt-glossary-body')!
  const sections = [...body.children]
  expect(sections[0]!.classList.contains('dt-legend-title')).toBe(true)
  expect(sections[1]!.classList.contains('dt-legend-bar')).toBe(true)
  expect(sections[2]!.classList.contains('dt-glossary-grid')).toBe(true)
  const legend = sections[1] as HTMLElement
  expect(legend.tagName).toBe('UL')
  expect(legend.querySelectorAll('li')).toHaveLength(5)
  expect([...legend.querySelectorAll('[data-shape]')].map(item => item.getAttribute('data-shape')))
    .toEqual(['solid', 'ring', 'square', 'cross', 'dot'])
  expect(legend.textContent).toContain('实心圆')
  expect(legend.textContent).toContain('空心环')
  expect(legend.textContent).toContain('方形')
  expect(legend.textContent).toContain('叉号')
  // Legend dots are decorative: the adjacent span is the only accessible name, not a second role=img duplicate.
  expect(legend.querySelectorAll('[role="img"]')).toHaveLength(0)
  expect([...legend.querySelectorAll('[data-shape]')].every(dot => dot.getAttribute('aria-hidden') === 'true')).toBe(true)
  expect(dialog.querySelectorAll('table.dt-glossary')).toHaveLength(2)
  expect(dialog.querySelectorAll('table.dt-glossary thead')).toHaveLength(2)
  expect([...dialog.querySelectorAll('th.dt-glossary-group')].map(cell => cell.textContent))
    .toEqual(['角色', '团队', '来源', '触发', '评估', '执行'])
  const header = dialog.querySelector<HTMLElement>('.dt-modal-header')!
  expect(header.children[0]!.tagName).toBe('H2')
  expect(header.children[1]!.classList.contains('dt-modal-close')).toBe(true)
  expect(header.children[1]!.getAttribute('aria-label')).toBe(zh.close)
  expect(rule(read('client.css'), '.dt-modal-header')).toContain('justify-content: space-between')
  expect(rule(read('client.css'), '.dt-glossary-grid')).toContain('grid-template-columns: repeat(2')
  expect(read('client.css')).toContain('.dt-glossary-grid { grid-template-columns: 1fr; }')
  await act(async () => { root.unmount() })
  host.remove()
})

it('binds the combobox ARIA contract to the focused search input inside the header flow', async () => {
  const client = read('client.css')
  expect(rule(client, '.dt-search-results')).toContain('position: static')
  expect(rule(client, '.dt-search-results')).toContain('max-height:')
  expect(rule(client, '.dt-search-results')).toContain('overflow-y: auto')
  expect(rule(client, '.dt-search-results')).toContain('border: 1px solid var(--dt-hairline, rgba(0, 0, 0, 0.08))')
  expect(rule(client, ".dt-search-results [role='option'][aria-selected='true']")).toContain('var(--dt-accent')
  const app = read('app.tsx')
  expect(app).toContain("className={result ? 'dt-search dt-search-open' : 'dt-search'}")
  // Escape is handled once, on the input; no second form/document listener duplicates it.
  expect(app.match(/key === 'Escape'/g)).toHaveLength(1)
  expect(app).not.toContain("form.addEventListener('keydown'")
  expect(app).not.toContain('role="region" aria-label={t(\'searchLabel\')}')

  const navigate = vi.fn()
  server.search.items = [found('e1', '2026-12-01T00:00:00Z'), found('e2', '2026-12-01T00:00:00Z')]
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(<PanelProvider t={translator(zh)} navigate={navigate}><SearchBox /></PanelProvider>) })
  await settle()
  const input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!
  expect(input.getAttribute('aria-autocomplete')).toBe('list')
  expect(input.getAttribute('aria-expanded')).toBe('false')
  expect(input.getAttribute('aria-controls')).toBeNull()
  expect(input.getAttribute('aria-activedescendant')).toBeNull()

  await type(input, 'e')
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  await settle()
  expect(input.getAttribute('aria-expanded')).toBe('true')
  const listbox = host.querySelector<HTMLElement>('[role="listbox"]')!
  expect(listbox.id).toBe(input.getAttribute('aria-controls'))
  // The overlay no longer duplicates the listbox's accessible name with a role=region.
  expect(host.querySelector('.dt-search-results')?.getAttribute('role')).toBeNull()
  const options = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')]
  expect(options).toHaveLength(2)
  await key(input, 'ArrowDown')
  expect(input.getAttribute('aria-activedescendant')).toBe(options[0]!.id)
  expect(options[0]!.getAttribute('aria-selected')).toBe('true')
  await key(input, 'ArrowDown')
  expect(input.getAttribute('aria-activedescendant')).toBe(options[1]!.id)
  await key(input, 'ArrowUp')
  expect(input.getAttribute('aria-activedescendant')).toBe(options[0]!.id)
  await key(input, 'Enter')
  expect(navigate).toHaveBeenCalledTimes(1)
  expect(input.getAttribute('aria-expanded')).toBe('false')
  await act(async () => { root.unmount() })
  host.remove()
})

it('clamps aria-activedescendant to the current options and closes once on Escape', async () => {
  server.search.items = [found('e1', '2026-12-01T00:00:00Z'), found('e2', '2026-12-01T00:00:00Z')]
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(<PanelProvider t={translator(zh)}><SearchBox /></PanelProvider>) })
  await settle()
  const input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!
  await type(input, 'e')
  await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  await settle()
  await key(input, 'ArrowDown')
  await key(input, 'ArrowDown')
  expect(input.getAttribute('aria-activedescendant')).toBe('dt-search-option-1')

  // A fresh, shorter response must immediately re-point aria-activedescendant at a real option.
  server.search.items = [found('e1', '2026-12-01T00:00:00Z')]
  const form = host.querySelector('form')!
  await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
  await settle()
  expect(host.querySelectorAll('[role="option"]')).toHaveLength(1)
  expect(input.getAttribute('aria-activedescendant')).toBe('dt-search-option-0')
  expect(host.querySelector('#dt-search-option-1')).toBeNull()

  await key(input, 'Escape')
  await settle()
  expect(input.getAttribute('aria-expanded')).toBe('false')
  expect(input.getAttribute('aria-activedescendant')).toBeNull()
  expect(host.querySelector('[role="listbox"]')).toBeNull()
  // A repeated Escape stays closed instead of toggling or double-firing.
  await key(input, 'Escape')
  expect(input.getAttribute('aria-expanded')).toBe('false')
  await act(async () => { root.unmount() })
  host.remove()
})

it('gives narrow-rail icon buttons accessible names containing the member, group and orchestrator names', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' },
  ] }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(<PanelProvider t={translator(zh)}><Roster wide={false} /></PanelProvider>) })
  await settle()
  const marks = [...host.querySelectorAll<HTMLButtonElement>('.dt-roster-mark')]
  const mina = marks.find(mark => mark.title === 'Mina')!
  expect(mina.getAttribute('aria-label')).toContain('Mina')
  expect(mina.getAttribute('aria-label')).not.toBe(zh['rosterStatus.idle'])
  const group = marks.find(mark => mark.title === '文案团队')!
  expect(group.getAttribute('aria-label')).toContain('文案团队')
  expect(group.getAttribute('aria-label')).not.toBe(zh['rosterStatus.idle'])
  const bob = host.querySelector<HTMLButtonElement>('.dt-roster-mark-bob')!
  expect(bob.getAttribute('aria-label')).toContain(zh.bobName)
  expect(bob.title).toContain(zh.bobName)
  await act(async () => { root.unmount() })
  host.remove()
})

it('maps blocked to the waiting square and keeps the failure cross glyph high contrast', () => {
  const roster = read('roster.tsx')
  expect(roster).toContain("if (state === 'failed') return 'cross'")
  expect(roster).toContain("if (state === 'blocked' || state === 'request') return 'square'")
  expect(zh['legend.warning']).toContain('方形')
  expect(zh['legend.warning']).toContain('受阻')
  expect(en['legend.warning']).toContain('Square')
  expect(en['legend.warning']).toContain('blocked')
  expect(zh['legend.error']).toContain('叉号')
  const css = read('roster.css')
  expect(css).not.toContain("[data-state='blocked'][data-shape='cross']")
  const lamp = rule(css, ".dt-roster-lamp[data-shape='cross'], .dt-roster-lamp-cross, .dt-dot-cross.dt-roster-lamp")
  expect(lamp).toContain('color: #fff')
  const glyph = rule(css, ".dt-roster-lamp[data-shape='cross']::after, .dt-roster-lamp-cross::after, .dt-dot-cross.dt-roster-lamp::after")
  expect(glyph).toContain("content: '×'")
  expect(glyph).toContain('color: #fff')
  expect(glyph).not.toContain('var(--dt-ink-muted')
})

it('lets explicit Section bands win over automatic even-row striping', () => {
  const client = read('client.css')
  expect(rule(client, ".dt-section[data-band='auto']:nth-of-type(even)")).toContain('--dt-surface-band')
  expect(rule(client, ".dt-section[data-band='band']")).toContain('--dt-surface-band')
  expect(rule(client, ".dt-section[data-band='subtle']")).toContain('--dt-surface-subtle')
  expect(client).not.toContain('.dt-section:nth-of-type(even)')
  expect(read('widgets.tsx')).toContain("data-band={band ?? 'auto'}")
})

it('reserves width and tabular numerals on live counters and rotating status text', () => {
  const roster = read('roster.css'), client = read('client.css')
  expect(rule(roster, '.dt-roster-count')).toContain('font-variant-numeric: tabular-nums')
  expect(rule(roster, '.dt-roster-count')).toContain('min-width:')
  expect(rule(roster, '.dt-roster-status')).toContain('font-variant-numeric: tabular-nums')
  expect(rule(roster, '.dt-roster-status')).toContain('min-width:')
  expect(read('roster.tsx')).toContain('dt-roster-status')
  for (const selector of ['.dt-count', '.dt-count-badge', '.dt-lv-value', '.dt-status-text']) {
    expect(rule(client, selector)).toContain('font-variant-numeric: tabular-nums')
    expect(rule(client, selector)).toContain('min-width:')
  }
  expect(read('rows.tsx')).toContain('className="dt-count-badge"')
})

it('unifies cards on soft elevation and reveals ghost actions to hover, keyboard and touch', () => {
  const client = read('client.css')
  for (const selector of ['.dt-card', '.dt-org-bob', '.dt-member-card']) {
    expect(rule(client, selector)).toContain('border: 0')
    expect(rule(client, selector)).toContain('var(--dt-radius-')
    expect(rule(client, selector)).toContain('var(--dt-shadow-card')
  }
  expect(rule(client, '.dt-member-ghost')).toContain('opacity: 0')
  expect(client).toContain('.dt-member-card:hover .dt-member-ghost, .dt-member-card:focus-within .dt-member-ghost, .dt-member-ghost:focus-visible')
  expect(client).toContain('.dt-member-ghost { opacity: 1; }')
  expect(read('team.tsx').match(/dt-member-ghost/g)?.length).toBeGreaterThanOrEqual(4)
  // Both interface languages still explain the legend; no deprecated term was introduced.
  for (const copy of [zh, en]) {
    expect(copy.legendTitle.length).toBeGreaterThan(0)
    for (const state of ['done', 'ongoing', 'warning', 'error', 'idle'] as const) {
      expect(copy[`legend.${state}`].length).toBeGreaterThan(0)
    }
  }
})
