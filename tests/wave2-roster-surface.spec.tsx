// @vitest-environment jsdom
/**
 * Wave 2 (WP-2A + WP-2B) coverage:
 * 1. `isFoldedGroup` helper & folded closed/E2E/MCP group rendering, search auto-expand, and narrow-rail hiding
 * 2. Unified sidebar `+ 新建业务主理` button + icon, count tooltips, and Manage Workspaces modal open/close
 * 3. Team tab Manage Workspaces entry with zero default `GET workspace-roster` polling (on-demand fetch only on open)
 * 4. Light-mode surface canvas hierarchy (`--dt-surface-canvas: #f7f8fa`) with dark-theme isolation
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it } from 'vitest'
import { ALL_HANDS_ID } from '../src/core/model.ts'
import { en, zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { isFoldedGroup, ROSTER_COLLAPSE_STORAGE_KEY, Roster } from '../src/client/roster.tsx'
import { TeamPage } from '../src/client/team.tsx'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
afterEach(() => { window.localStorage.removeItem(ROSTER_COLLAPSE_STORAGE_KEY) })

const sessions = { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }
const readClient = (name: string) => readFileSync(join(process.cwd(), 'src/client', name), 'utf8')
const lineStarting = (source: string, prefix: string) => source.split('\n').find(line => line.trimStart().startsWith(prefix)) ?? ''

it('classifies closed, E2E-* and MCP-* groups as folded while keeping All-hands and normal business groups active', () => {
  expect(isFoldedGroup({ id: ALL_HANDS_ID }, '全员群')).toBe(false)
  expect(isFoldedGroup({ id: ALL_HANDS_ID, closed: { at: '2026-01-01T00:00:00Z', by: 'me', summary: 'x' } }, 'E2E-all-hands')).toBe(false)
  expect(isFoldedGroup({ id: 'g-biz' }, '产品研发群')).toBe(false)
  expect(isFoldedGroup({ id: 'g-e2e-word' }, 'E2Egroup')).toBe(false)
  expect(isFoldedGroup({ id: 'g-mcp-word' }, 'MCPClient')).toBe(false)
  expect(isFoldedGroup({ id: 'g-closed', closed: { at: '2026-01-01T00:00:00Z', by: 'me', summary: 'done' } }, '旧项目群')).toBe(true)
  expect(isFoldedGroup({ id: 'g-e2e-1' }, 'E2E-smoke')).toBe(true)
  expect(isFoldedGroup({ id: 'g-e2e-2' }, 'e2e 回归')).toBe(true)
  expect(isFoldedGroup({ id: 'g-e2e-3' }, 'E2E：验收')).toBe(true)
  expect(isFoldedGroup({ id: 'g-e2e-4' }, 'E2E')).toBe(true)
  expect(isFoldedGroup({ id: 'g-mcp-1' }, 'MCP-verify')).toBe(true)
  expect(isFoldedGroup({ id: 'g-mcp-2' }, 'mcp_probe')).toBe(true)
  expect(isFoldedGroup({ id: 'g-mcp-3' }, '  MCP: tool test ')).toBe(true)
})

it('folds closed, E2E-* and MCP-* groups by default in Roster, auto-expands on search hit, and hides them in narrow rail', async () => {
  const members = [
    { id: 'lead', name: 'Lead', role: 'specialist', sessionId: 'superagent-lead' },
    { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer' },
  ]
  server.teams = { teams: [
    { id: ALL_HANDS_ID, name: 'All-hands', kind: 'group', members, leadId: 'lead', roomId: 'room-all-hands' },
    { id: 'biz-1', name: '产品核心群', kind: 'group', members, leadId: 'lead', roomId: 'room-biz-1' },
    { id: 'closed-1', name: '历史复盘群', kind: 'group', members, leadId: 'lead', roomId: 'room-closed-1',
      closed: { at: '2026-12-01T00:00:00Z', by: 'me', summary: 'done' } },
    { id: 'e2e-1', name: 'E2E-验收群', kind: 'group', members, leadId: 'lead', roomId: 'room-e2e-1' },
    { id: 'mcp-1', name: 'MCP-工具联调', kind: 'group', members, leadId: 'lead', roomId: 'room-mcp-1' },
  ] }

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}><Roster wide sessions={sessions} /></PanelProvider>)
    })
    await settle()

    // Active groups (All-hands + 产品核心群) show directly; header count is 2 with a descriptive title.
    expect(host.textContent).toContain(zh.teamAllHands)
    expect(host.textContent).toContain('产品核心群')
    expect(host.textContent).not.toContain('历史复盘群')
    expect(host.textContent).not.toContain('E2E-验收群')
    expect(host.textContent).not.toContain('MCP-工具联调')

    const groupToggleHeader = host.querySelector<HTMLButtonElement>('.dt-roster-section-toggle')!
    const groupCount = groupToggleHeader.querySelector<HTMLElement>('.dt-roster-count')!
    expect(groupCount.textContent).toBe('2')
    expect(groupCount.title).toContain('2')
    expect(groupCount.title).toContain('3')

    const foldedToggle = host.querySelector<HTMLButtonElement>('.dt-roster-folded-groups-toggle')!
    expect(foldedToggle.getAttribute('aria-expanded')).toBe('false')
    expect(foldedToggle.textContent).toContain('已归档 / 测试群 (3)')

    // Manual toggle expands and collapses folded groups.
    await act(async () => { foldedToggle.click() })
    expect(foldedToggle.getAttribute('aria-expanded')).toBe('true')
    expect(host.textContent).toContain('历史复盘群')
    expect(host.textContent).toContain('E2E-验收群')
    expect(host.textContent).toContain('MCP-工具联调')
    await act(async () => { foldedToggle.click() })
    expect(foldedToggle.getAttribute('aria-expanded')).toBe('false')
    expect(host.textContent).not.toContain('MCP-工具联调')

    // Searching a folded test group auto-expands the folded section.
    const filterInput = host.querySelector<HTMLInputElement>('.dt-roster-filter input')!
    await type(filterInput, 'MCP')
    expect(host.querySelector<HTMLButtonElement>('.dt-roster-folded-groups-toggle')?.getAttribute('aria-expanded')).toBe('true')
    expect(host.textContent).toContain('MCP-工具联调')
    expect(host.textContent).not.toContain('产品核心群')

    // Narrow rail shows only primaryGroups (hides closed / E2E-* / MCP-*).
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}><Roster wide={false} sessions={sessions} /></PanelProvider>)
    })
    await settle()
    const railTitles = [...host.querySelectorAll<HTMLButtonElement>('.dt-roster-mark')].map(btn => btn.title)
    expect(railTitles).toContain(zh.teamAllHands)
    expect(railTitles).toContain('产品核心群')
    expect(railTitles).not.toContain('历史复盘群')
    expect(railTitles).not.toContain('E2E-验收群')
    expect(railTitles).not.toContain('MCP-工具联调')
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('renders unified Create button with plus icon, specialist count tooltip, and opens/closes Manage Workspaces modal', async () => {
  server.workspaceRoster = {
    tree: { nodes: [{ id: 'app', name: 'App', cwd: '/work/app', level: 1, status: 'active', updatedAt: '2026-12-01T00:00:00Z', parentId: null, compressed: false, depth: 1 }] },
    active: [{ id: 'app', name: 'App', cwd: '/work/app', level: 1, status: 'active' }],
    archived: [],
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}><Roster wide sessions={sessions} /></PanelProvider>)
    })
    await settle()

    const addBtn = host.querySelector<HTMLButtonElement>('.dt-roster-add')!
    expect(addBtn).not.toBeNull()
    expect(addBtn.querySelector('svg')).not.toBeNull()
    expect(addBtn.textContent).toBe(zh.superagentCreate)

    const specialistCount = host.querySelector<HTMLElement>('.dt-roster-head .dt-roster-count')!
    expect(specialistCount.title).toBe(zh.rosterSpecialistsCountTitle)

    // Sidebar does not inline the /absolute/path input.
    expect(host.querySelector('.dt-ws-activate')).toBeNull()

    // Clicking Manage Workspaces opens and closes the modal.
    const manageBtn = host.querySelector<HTMLButtonElement>('.dt-roster-manage-ws')!
    expect(manageBtn.textContent).toContain(zh.workspaceManage)
    await act(async () => { manageBtn.click() })
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.getAttribute('aria-label')).toBe(zh.workspaceManageTitle)
    expect(dialog.querySelector('.dt-ws-activate')).not.toBeNull()
    expect(dialog.textContent).toContain(zh.workspaceArchivedEmpty)

    const closeBtn = dialog.querySelector<HTMLButtonElement>('.dt-modal-close')!
    await act(async () => { closeBtn.click() })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('exposes Manage Workspaces in Team tab with count tooltips and fetches workspace-roster only on demand when opened', async () => {
  server.workspaceRoster = {
    tree: { nodes: [] },
    active: [],
    archived: [
      { id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'archived' },
      { id: 'dormant', name: 'Dormant repo', cwd: '/work/dormant', level: 1, status: 'archived' },
    ],
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}><TeamPage /></PanelProvider>)
    })
    await settle()

    // Zero GET workspace-roster requests before user opens the modal!
    expect(server.requests.filter(r => r.path === 'workspace-roster')).toHaveLength(0)

    // BobCard stats and Section counts carry clarifying tooltips.
    const stats = [...host.querySelectorAll<HTMLElement>('.dt-org-bob .dt-stat')]
    expect(stats[0]?.title).toBe(zh.teamStatSpecialistsTitle)
    expect(stats[1]?.title).toContain('1')
    const sectionCounts = [...host.querySelectorAll<HTMLElement>('.dt-section-title .dt-count')]
    expect(sectionCounts[0]?.title).toContain('Alice')
    expect(sectionCounts[1]?.title).toContain('1')

    // Opening Manage Workspaces triggers exactly one on-demand fetch and filters Alice out.
    const manageBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent?.includes(zh.workspaceManage))!
    expect(manageBtn).not.toBeNull()
    await act(async () => { manageBtn.click() })
    await settle()

    expect(server.requests.filter(r => r.method === 'GET' && r.path === 'workspace-roster')).toHaveLength(1)
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(dialog).not.toBeNull()
    expect(dialog.querySelector('.dt-ws-archived [data-workspace-id="alice"]')).toBeNull()
    expect(dialog.querySelector('.dt-ws-archived [data-workspace-id="dormant"]')).not.toBeNull()

    // Reviving from Team tab modal submits POST workspace-roster/activate.
    const reviveBtn = dialog.querySelector<HTMLButtonElement>('[data-workspace-id="dormant"] .dt-ws-revive')!
    await act(async () => { reviveBtn.click() })
    await settle()
    expect(server.requests.filter(r => r.method === 'POST' && r.path === 'workspace-roster/activate')
      .map(r => r.body)).toEqual([{ path: '/work/dormant' }])
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('defines light-mode --dt-surface-canvas (#f7f8fa) on .dt-page while keeping dark theme tokens isolated', () => {
  const client = readClient('client.css')
  const root = lineStarting(client, ':root {')
  const light = lineStarting(client, 'body:not([data-ds-dark-theme]) {')
  const dark = lineStarting(client, 'body[data-ds-dark-theme] {')
  const page = lineStarting(client, '.dt-page {')

  expect(root).toContain('--dt-surface-canvas: #f7f8fa;')
  expect(light).toContain('--dt-surface-canvas: #f7f8fa;')
  expect(light).toContain('--dt-surface-raised: #ffffff;')
  expect(light).toContain('--dt-shadow-card: 0 0 0 1px rgba(15, 17, 21, 0.06), 0 1px 3px rgba(15, 17, 21, 0.04);')
  expect(dark).toContain('--dt-surface-canvas: var(--dsw-alias-bg-base, #1f2023);')
  expect(dark).not.toContain('#f7f8fa')
  expect(page).toContain('background: var(--dt-surface-canvas, var(--dt-surface-base));')

  // Bilingual copy pairs exist for all new Wave 2 keys.
  for (const key of [
    'workspaceManage', 'workspaceManageCount', 'workspaceManageTitle', 'workspaceManageHint',
    'workspaceArchivedListTitle', 'workspaceArchivedEmpty', 'rosterFoldedGroups',
    'rosterSpecialistsCountTitle', 'rosterGroupsCountTitle', 'rosterGroupsCountFoldedTitle',
    'teamStatSpecialistsTitle', 'teamStatGroupsTitle', 'teamSpecialistsCountTitle', 'teamGroupsCountTitle',
  ] as const) {
    expect(zh[key].length).toBeGreaterThan(0)
    expect(en[key].length).toBeGreaterThan(0)
  }
})
