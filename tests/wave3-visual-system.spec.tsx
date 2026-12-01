// @vitest-environment jsdom
// Wave 3 static and component guards: token layer, accent discipline, dual-encoded states, glossary, search, and anti-jitter.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { Glossary, SearchResults } from '../src/client/app.tsx'
import { DOT_SHAPES, Dot, type DotState } from '../src/client/controls.tsx'
import { en, zh } from '../src/client/locales.ts'
import { PRESENCE_SHAPES, presenceShape } from '../src/client/presence.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { settle, translator, usePanel } from './fixtures/panel.tsx'
import { found } from './fixtures/panel-server.ts'

usePanel()
afterEach(() => { vi.unstubAllGlobals() })

const read = (name: string) => readFileSync(join(process.cwd(), 'src/client', name), 'utf8')
const rule = (source: string, selector: string) => source.split('\n').map(line => line.trim())
  .find(line => line.startsWith(`${selector} {`) || line.startsWith(`${selector}{`))
const lineStarting = (source: string, prefix: string) => source.split('\n').find(line => line.trimStart().startsWith(prefix)) ?? ''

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
  for (const name of ['roster.css', 'group-chat.css', 'right-sidebar.css', 'chat.css']) {
    expect(read(name)).toContain('var(--dt-')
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
  await act(async () => { root.unmount() })
  host.remove()
})

it('renders the Glossary legend before a two-column term grid inside a non-occluding header', async () => {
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

it('keeps search results in the header flow and supports arrow, Enter and Escape navigation', async () => {
  const client = read('client.css')
  expect(rule(client, '.dt-search-results')).toContain('position: static')
  expect(rule(client, '.dt-search-results')).toContain('max-height:')
  expect(rule(client, '.dt-search-results')).toContain('overflow-y: auto')
  expect(rule(client, '.dt-search-results [role=\'option\'][aria-selected=\'true\']')).toContain('var(--dt-accent')
  expect(read('app.tsx')).toContain("className={result ? 'dt-search dt-search-open' : 'dt-search'}")
  const navigate = vi.fn()
  const onClose = vi.fn()
  const result = { tickets: [], threads: [], items: [found('e1', '2026-12-01T00:00:00Z'), found('e2', '2026-12-01T00:00:00Z')] }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => { root.render(<PanelProvider t={translator(zh)} navigate={navigate}>
    <form><SearchResults result={result} query="x" onClose={onClose} /></form>
  </PanelProvider>) })
  await settle()
  const form = host.querySelector('form')!
  const listbox = host.querySelector<HTMLElement>('[role="listbox"]')!
  const options = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')]
  expect(options).toHaveLength(2)
  const key = (name: string) => act(async () => { form.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) })
  await key('ArrowDown')
  expect(listbox.getAttribute('aria-activedescendant')).toBe('dt-search-option-0')
  expect(options[0]!.getAttribute('aria-selected')).toBe('true')
  await key('ArrowDown')
  expect(listbox.getAttribute('aria-activedescendant')).toBe('dt-search-option-1')
  await key('ArrowUp')
  expect(listbox.getAttribute('aria-activedescendant')).toBe('dt-search-option-0')
  await key('Enter')
  expect(navigate).toHaveBeenCalledTimes(1)
  expect(onClose).toHaveBeenCalled()
  await key('Escape')
  expect(listbox.getAttribute('aria-activedescendant')).toBeNull()
  await act(async () => { root.unmount() })
  host.remove()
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
