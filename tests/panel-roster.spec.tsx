// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { ROSTER_COLLAPSE_STORAGE_KEY, Roster } from '../src/client/roster.tsx'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
afterEach(() => { window.localStorage.removeItem(ROSTER_COLLAPSE_STORAGE_KEY) })

function pm() {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm',
      workers: [
        { ticketId: 't-live', title: 'Fix the sidebar', summary: 'Fix the sidebar', sessionId: 'worker-t-live', stage: 'working', executor: 'dsh', archived: false, updatedAt: '2026-09-23T00:00:00.000Z' },
        { ticketId: 't-old', title: 'Old draft', summary: 'Old draft', sessionId: 'worker-t-old', stage: 'ended', executor: 'a2a', archived: true, updatedAt: '2026-09-22T00:00:00.000Z' },
      ] },
  ] }
}

async function render(wide: boolean, opened: string[]) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)} openSession={async id => { opened.push(id) }}>
      <Roster wide={wide} sessions={{ list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }} />
    </PanelProvider>)
  })
  await settle()
  return { host, dispose: () => { act(() => { root.unmount() }); host.remove() } }
}

it('hides temporary DSH workers and A2A subtasks from the left sidebar while expanding/collapsing resident child nodes', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'pm', name: 'Mina', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'superagent-pm',
      workers: [
        { ticketId: 't-live', title: 'Fix the sidebar', summary: 'Fix the sidebar', sessionId: 'worker-t-live', stage: 'working', executor: 'dsh', archived: false, updatedAt: '2026-09-23T00:00:00.000Z' },
        { ticketId: 't-a2a', title: 'Remote A2A job', summary: 'Remote A2A job', sessionId: 'session-remote', stage: 'working', executor: 'a2a', jobId: 'job-1', archived: false, updatedAt: '2026-09-23T00:00:00.000Z' },
        { ticketId: 't-old', title: 'Old draft', summary: 'Old draft', sessionId: 'worker-t-old', stage: 'ended', executor: 'a2a', archived: true, updatedAt: '2026-09-22T00:00:00.000Z' },
      ] },
    { id: 'sub-dev', name: 'Dev Sub', role: 'specialist', layer: 'specialist', roleKind: 'developer', parentSessionId: 'superagent-pm', sessionId: 'session-sub-dev' },
    { id: 'solo', name: 'Solo PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'superagent-solo',
      workers: [
        { ticketId: 't-solo', title: 'Solo temp task', summary: 'Solo temp task', sessionId: 'worker-t-solo', stage: 'working', executor: 'dsh', archived: false, updatedAt: '2026-09-23T00:00:00.000Z' },
      ] },
  ] }
  server.workspaceRoster = {
    tree: {
      nodes: [
        { id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, sessionId: 'superagent-alice' },
        { id: 'pm', name: 'Mina', cwd: '/srv/app', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'alice', parentSource: 'path', compressed: false, depth: 1, superagentId: 'pm', sessionId: 'superagent-pm' },
        { id: 'sub-dev', name: 'Dev Sub', cwd: '/srv/app', layer: 'specialist', roleKind: 'developer', level: 1, status: 'active', updatedAt: '', parentId: 'pm', parentSource: 'explicit', compressed: false, depth: 2, superagentId: 'sub-dev', sessionId: 'session-sub-dev' },
        { id: 'solo', name: 'Solo PM', cwd: '/srv/solo', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'alice', parentSource: 'path', compressed: false, depth: 1, superagentId: 'solo', sessionId: 'superagent-solo' },
      ],
    },
    active: [],
    archived: [],
  }
  const opened: string[] = []
  const view = await render(true, opened)
  // Temporary DSH workers & A2A subtasks are never rendered in the left sidebar.
  expect(view.host.querySelector('.dt-roster-worker')).toBeNull()
  expect(view.host.querySelector('.dt-ws-leaf-count')).toBeNull()
  expect(view.host.textContent).not.toContain('Fix the sidebar')
  expect(view.host.textContent).not.toContain('Remote A2A job')
  expect(view.host.textContent).not.toContain('Old draft')
  expect(view.host.textContent).not.toContain('Solo temp task')
  // Leaf resident node with only workers has no expand twistie and renders a single pure-kitten icon without folderState.
  expect(view.host.querySelector('[data-node-id="solo"] .dt-roster-twist')).toBeNull()
  const soloIcons = view.host.querySelectorAll<HTMLElement>('[data-node-id="solo"] > .dt-roster-line [data-kitten-avatar]')
  expect(soloIcons).toHaveLength(1)
  expect(soloIcons[0]!.dataset.folderState).toBeUndefined()
  expect(soloIcons[0]!.querySelector('[data-kitten-head="true"]')).not.toBeNull()
  // Resident parent -> resident child hierarchy merges folder + kitten into 1 single icon (no dual logos).
  const pmLine = view.host.querySelector<HTMLElement>('[data-node-id="pm"] > .dt-roster-line')!
  expect(pmLine.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
  const pmTwist = pmLine.querySelector<HTMLButtonElement>('.dt-roster-twist')!
  expect(pmTwist.getAttribute('aria-expanded')).toBe('true')
  expect(pmTwist.getAttribute('data-folder-state')).toBe('open')
  expect(pmTwist.querySelector('[data-kitten-avatar="pm"]')?.getAttribute('data-folder-state')).toBe('open')
  expect(pmTwist.querySelector('[data-kitten-head="true"]')).not.toBeNull()
  expect(pmLine.querySelector('.dt-ws-node-row [data-kitten-avatar]')).toBeNull()
  expect(view.host.querySelector('[data-node-id="pm"] [data-node-id="sub-dev"]')).not.toBeNull()
  await act(async () => { view.host.querySelector<HTMLButtonElement>('[data-node-id="sub-dev"] .dt-ws-node-row')!.click() })
  expect(opened).toEqual(['session-sub-dev'])
  await act(async () => { pmTwist.click() })
  expect(pmTwist.getAttribute('aria-expanded')).toBe('false')
  expect(pmTwist.getAttribute('data-folder-state')).toBe('closed')
  expect(pmTwist.querySelector('[data-kitten-avatar="pm"]')?.getAttribute('data-folder-state')).toBe('closed')
  expect(pmTwist.querySelector('[data-kitten-head="true"]')).toBeNull()
  expect(view.host.querySelector('[data-node-id="sub-dev"]')).toBeNull()
  // Alice root and Groups header both render a single unified folder+kitten icon.
  const aliceLine = view.host.querySelector<HTMLElement>('.dt-ws-root > .dt-roster-line')!
  expect(aliceLine.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
  const aliceTwist = aliceLine.querySelector<HTMLButtonElement>('.dt-ws-root-twist')!
  expect(aliceTwist.getAttribute('data-folder-state')).toBe('open')
  expect(aliceTwist.querySelector('[data-kitten-head="true"]')).not.toBeNull()
  await act(async () => { aliceTwist.click() })
  expect(aliceTwist.getAttribute('data-folder-state')).toBe('closed')
  expect(aliceTwist.querySelector('[data-kitten-head="true"]')).toBeNull()
  await act(async () => { aliceTwist.click() })
  expect(aliceTwist.getAttribute('data-folder-state')).toBe('open')
  const groupsToggle = view.host.querySelector<HTMLButtonElement>('.dt-roster-section-toggle')!
  expect(groupsToggle.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
  expect(groupsToggle.getAttribute('data-folder-state')).toBe('open')
  expect(groupsToggle.querySelector('[data-kitten-avatar="group"]')?.getAttribute('data-folder-state')).toBe('open')
  expect(groupsToggle.querySelector('[data-kitten-head="true"]')).not.toBeNull()
  await act(async () => { groupsToggle.click() })
  expect(groupsToggle.getAttribute('data-folder-state')).toBe('closed')
  expect(groupsToggle.querySelector('[data-kitten-head="true"]')).toBeNull()
  await act(async () => { groupsToggle.click() })
  expect(groupsToggle.getAttribute('data-folder-state')).toBe('open')
  // Standing group chats remain visible.
  expect(view.host.textContent).toContain('文案团队')
  view.dispose()
})

it('renders unified folder+kitten icons for expandable rows and pure square kittens for leaves in wide and rail modes', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
    { id: 'pm', name: 'Mina', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'superagent-pm' },
    { id: 'dev', name: 'Dev Cat', role: 'specialist', layer: 'specialist', roleKind: 'developer', parentSessionId: 'superagent-pm', sessionId: 'session-dev' },
  ] }
  server.workspaceRoster = {
    tree: {
      nodes: [
        { id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, sessionId: 'superagent-alice' },
        { id: 'pm', name: 'Mina', cwd: '/srv/app', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'alice', parentSource: 'path', compressed: false, depth: 1, superagentId: 'pm', sessionId: 'superagent-pm' },
        { id: 'dev', name: 'Dev Cat', cwd: '/srv/app', layer: 'specialist', roleKind: 'developer', level: 1, status: 'active', updatedAt: '', parentId: 'pm', parentSource: 'explicit', compressed: false, depth: 2, superagentId: 'dev', sessionId: 'session-dev' },
      ],
    },
    active: [],
    archived: [],
  }
  const sessions = {
    list: {
      getSnapshot: () => ({
        byId: {
          master: { running: false, retainedBy: { mainView: 1 } },
          'superagent-alice': { running: true },
          'superagent-pm': { running: false },
          'session-dev': { running: false },
        },
      }),
      subscribe: () => () => {},
    },
  }
  const status = {
    getSnapshot: () => new Map([['session-dev', { pendingInteraction: { kind: 'approval' } }]]),
    subscribe: () => () => {},
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide sessions={sessions} status={status} />
      </PanelProvider>)
    })
    await settle()
    const bobAvatar = host.querySelector<HTMLElement>('.dt-roster-bob [data-kitten-avatar]')!
    expect(bobAvatar.dataset.kittenAvatar).toBe('bob')
    expect(bobAvatar.dataset.folderState).toBeUndefined()
    expect(bobAvatar.dataset.state).toBe('open')
    expect(bobAvatar.querySelector('svg.dt-kitten-sq-svg')).not.toBeNull()

    const aliceLine = host.querySelector<HTMLElement>('.dt-ws-root > .dt-roster-line')!
    expect(aliceLine.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
    const aliceAvatar = aliceLine.querySelector<HTMLElement>('[data-kitten-avatar]')!
    expect(aliceAvatar.dataset.kittenAvatar).toBe('alice')
    expect(aliceAvatar.dataset.folderState).toBe('open')
    expect(aliceAvatar.dataset.state).toBe('working')

    const pmLine = host.querySelector<HTMLElement>('[data-node-id="pm"] > .dt-roster-line')!
    expect(pmLine.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
    const pmAvatar = pmLine.querySelector<HTMLElement>('[data-kitten-avatar]')!
    expect(pmAvatar.dataset.kittenAvatar).toBe('pm')
    expect(pmAvatar.dataset.folderState).toBe('open')
    expect(pmAvatar.dataset.state).toBe('idle')

    const devLine = host.querySelector<HTMLElement>('[data-node-id="dev"] > .dt-roster-line')!
    expect(devLine.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
    const devAvatar = devLine.querySelector<HTMLElement>('[data-kitten-avatar]')!
    expect(devAvatar.dataset.kittenAvatar).toBe('assistant')
    expect(devAvatar.dataset.folderState).toBeUndefined()
    expect(devAvatar.dataset.state).toBe('request')
    expect(devAvatar.querySelector('.dt-roster-corner-dot, .dt-roster-dual-lamps')).toBeNull()
    expect(devLine.querySelectorAll('.dt-statedot, .dt-statedot-spinner')).toHaveLength(1)
    expect(devLine.querySelector('.dt-roster-state [data-native-state]')?.getAttribute('data-native-state')).toBe('warning')
    expect(devLine.querySelector('.dt-roster-state-text')?.textContent).toBe(zh['nativeStatus.compactApproval'])

    const groupRowAvatar = host.querySelector<HTMLElement>('.dt-roster-list [data-kitten-avatar="group"]')!
    expect(groupRowAvatar).not.toBeNull()
    expect(groupRowAvatar.dataset.folderState).toBeUndefined()
    expect(groupRowAvatar.querySelector('svg.dt-kitten-sq-svg')).not.toBeNull()

    // Narrow rail also renders 26px rounded-square kitten badges without folders.
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide={false} sessions={sessions} status={status} />
      </PanelProvider>)
    })
    await settle()
    const railBob = host.querySelector<HTMLElement>('.dt-roster-mark-bob [data-kitten-avatar="bob"] .dt-kitten-sq')!
    expect(railBob.style.width).toBe('26px')
    expect(host.querySelector('.dt-roster-mark-alice [data-kitten-avatar="alice"]')).not.toBeNull()
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('creates a resident without slug id, sends ACP role when provided, and omits it when blank', async () => {
  pm()
  const view = await render(true, [])
  const openCreate = () => [...view.host.querySelectorAll('button')].find(button => button.textContent === zh.superagentCreate)!
  await act(async () => { openCreate().click() })
  const dialog = () => document.querySelector('[role="dialog"]')!
  expect(dialog().textContent).toContain(zh.superagentAcpRole)
  expect(dialog().textContent).not.toContain(zh.superagentCompanionRole)
  expect(dialog().textContent).not.toContain(zh.superagentId)
  const field = (label: string) => {
    const labelled = [...dialog().querySelectorAll('label')].find(item => item.textContent === label)
    const input = labelled?.querySelector('input')
    if (!input) throw new Error(`No input ${label}`)
    return input
  }
  await type(field(zh.superagentName), 'Nova')
  await type(field(zh.superagentAcpRole), '  builder  ')
  const save = [...dialog().querySelectorAll('button')].find(button => button.textContent === zh.superagentSave)!
  await act(async () => { save.click() })
  await settle()
  const posted = server.requests.filter(request => request.method === 'POST' && request.path === 'superagents')
  expect(posted.at(-1)?.body).toMatchObject({ name: 'Nova', layer: 'pm', roleKind: 'pm', acpRoleId: 'builder' })
  expect(posted.at(-1)?.body).not.toHaveProperty('id')
  expect(posted.at(-1)?.body).not.toHaveProperty('companionRoleId')
  await act(async () => { openCreate().click() })
  await type(field(zh.superagentName), 'Plain')
  await type(field(zh.superagentAcpRole), '   ')
  const saveBlank = [...dialog().querySelectorAll('button')].find(button => button.textContent === zh.superagentSave)!
  await act(async () => { saveBlank.click() })
  await settle()
  const blank = server.requests.filter(request => request.method === 'POST' && request.path === 'superagents').at(-1)
  expect(blank?.body).toMatchObject({ name: 'Plain', layer: 'pm', roleKind: 'pm' })
  expect(blank?.body).not.toHaveProperty('id')
  expect(blank?.body).not.toHaveProperty('acpRoleId')
  expect(blank?.body).not.toHaveProperty('companionRoleId')
  view.dispose()
})

it('renders Alice as the single workspace root and keeps Bob as a separate Session entry', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
    { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' },
  ] }
  // An empty mounted roster exercises the flat fallback: Alice must not be repeated as a child.
  server.workspaceRoster = { tree: { nodes: [] }, active: [], archived: [] }
  const opened: string[] = []
  const wide = await render(true, opened)
  const root = wide.host.querySelector<HTMLButtonElement>('.dt-ws-root-row')!
  expect(root.textContent).toContain(zh.workspaceAlice)
  expect(root.title).toContain(zh.workspaceAliceRole)
  expect(wide.host.querySelector('[data-node-id="alice"]')).toBeNull()
  expect(wide.host.querySelector('.dt-roster-bob')?.textContent).toContain(zh.bobName)
  await act(async () => { root.click() })
  await act(async () => { wide.host.querySelector<HTMLButtonElement>('.dt-roster-bob')!.click() })
  expect(opened).toEqual(['superagent-alice', 'master'])
  wide.dispose()

  const rail = await render(false, opened)
  const bob = rail.host.querySelector<HTMLButtonElement>('.dt-roster-mark-bob')!
  const alice = rail.host.querySelector<HTMLButtonElement>('.dt-roster-mark-alice')!
  expect(bob.title).toContain(zh.bobName)
  expect(alice.title).toContain(zh.workspaceAlice)
  await act(async () => { bob.click() })
  await act(async () => { alice.click() })
  expect(opened).toEqual(['superagent-alice', 'master', 'master', 'superagent-alice'])
  rail.dispose()
})

it('shows Alice presence and active state in both wide tree root and narrow rail, and prefers backend root.name', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
  ] }
  server.workspaceRoster = {
    tree: {
      root: { id: 'alice', name: '总助理阿丽丝', cwd: '/state', level: 0, status: 'active', compressed: false, depth: 0 },
      nodes: [{ id: 'alice', name: '总助理阿丽丝', cwd: '/state', level: 0, status: 'active', compressed: false, depth: 0 }],
    } as typeof server.workspaceRoster extends infer T ? T extends { tree: infer U } ? U : never : never,
    active: [],
    archived: [],
  }
  const sessions = {
    list: {
      getSnapshot: () => ({ byId: { 'superagent-alice': { running: true, retainedBy: { mainView: 1 } } } }),
      subscribe: () => () => {},
    },
  }
  const opened: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)} openSession={async id => { opened.push(id) }}>
        <Roster wide sessions={sessions} />
      </PanelProvider>)
    })
    await settle()
    const rootBtn = host.querySelector<HTMLButtonElement>('.dt-ws-root-row')!
    expect(rootBtn.textContent).toContain('总助理阿丽丝')
    expect(rootBtn.dataset.active).toBe('true')
    expect(rootBtn.dataset.presence).toBe('working')
    expect(rootBtn.querySelector('.dt-roster-state .dt-statedot-spinner[data-native-state="ongoing"]')).not.toBeNull()

    await act(async () => {
      root.render(<PanelProvider t={translator(zh)} openSession={async id => { opened.push(id) }}>
        <Roster wide={false} sessions={sessions} />
      </PanelProvider>)
    })
    await settle()
    const railAlice = host.querySelector<HTMLButtonElement>('.dt-roster-mark-alice')!
    expect(railAlice.title).toContain('总助理阿丽丝')
    expect(railAlice.getAttribute('aria-label')).toContain(zh['nativeStatus.running'])
    expect(railAlice.dataset.active).toBe('true')
    expect(railAlice.querySelector('.dt-roster-corner-dot .dt-statedot-spinner[data-native-state="ongoing"]')).not.toBeNull()
    await act(async () => { railAlice.click() })
    expect(opened).toEqual(['superagent-alice'])
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('renders DSH 0.3 native SessionStatusDots across all states, priorities, subagent counts, idle quietness, and rail mode', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
    { id: 'n-approval', name: 'Approval PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-approval' },
    { id: 'n-plan', name: 'Plan PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-plan' },
    { id: 'n-question', name: 'Question PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-question' },
    { id: 'n-running', name: 'Running PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-running' },
    { id: 'n-subagent', name: 'Subagent PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-subagent' },
    { id: 'n-error', name: 'Error PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-error' },
    { id: 'n-done', name: 'Done PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-done' },
    { id: 'n-idle', name: 'Idle PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-idle' },
  ] }
  server.workspaceRoster = {
    tree: {
      nodes: [
        { id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, sessionId: 'superagent-alice' },
        { id: 'n-approval', name: 'Approval PM', cwd: '/w/1', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-approval', sessionId: 's-approval' },
        { id: 'n-plan', name: 'Plan PM', cwd: '/w/2', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-plan', sessionId: 's-plan' },
        { id: 'n-question', name: 'Question PM', cwd: '/w/3', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-question', sessionId: 's-question' },
        { id: 'n-running', name: 'Running PM', cwd: '/w/4', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-running', sessionId: 's-running' },
        { id: 'n-subagent', name: 'Subagent PM', cwd: '/w/5', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-subagent', sessionId: 's-subagent' },
        { id: 'n-error', name: 'Error PM', cwd: '/w/6', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-error', sessionId: 's-error' },
        { id: 'n-done', name: 'Done PM', cwd: '/w/7', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-done', sessionId: 's-done' },
        { id: 'n-idle', name: 'Idle PM', cwd: '/w/8', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-idle', sessionId: 's-idle' },
      ],
    },
    active: [],
    archived: [],
  }
  const sessions = {
    list: {
      getSnapshot: () => ({
        byId: {
          's-approval': { running: true },
          's-running': { running: true },
          's-subagent': { running: false },
          's-subagent-child': { running: true, parentSession: 's-subagent', origin: 'subagent' },
        },
      }),
      subscribe: () => () => {},
    },
  }
  const status = {
    getSnapshot: () => new Map([
      // Priority check: approval beats running + completionUnread + completionFailed.
      ['s-approval', { running: true, pendingInteraction: { kind: 'approval' }, completionUnread: true, completionFailed: true }],
      ['s-plan', { pendingInteraction: { kind: 'plan-review' } }],
      ['s-question', { pendingInteraction: { kind: 'question' } }],
      ['s-running', { running: true, completionUnread: true }],
      ['s-error', { completionUnread: true, completionFailed: true }],
      ['s-done', { completionUnread: true, completionFailed: false }],
      ['s-idle', { running: false, completionUnread: false }],
    ]),
    subscribe: () => () => {},
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide sessions={sessions} status={status} />
      </PanelProvider>)
    })
    await settle()

    // 1. approval (highest priority over running & unread)
    const approvalRow = host.querySelector<HTMLElement>('[data-node-id="n-approval"] .dt-ws-node-row')!
    expect(approvalRow.querySelector('.dt-roster-state .dt-statedot[data-native-state="warning"]')?.getAttribute('aria-label')).toBe(zh['nativeStatus.waitingApproval'])
    expect(approvalRow.querySelector('.dt-roster-state-text')?.textContent).toBe(zh['nativeStatus.compactApproval'])
    expect(approvalRow.querySelectorAll('.dt-statedot, .dt-statedot-spinner')).toHaveLength(1)
    expect(approvalRow.querySelector('.dt-roster-corner-dot, [data-lamp]')).toBeNull()

    // 2. plan-review
    const planRow = host.querySelector<HTMLElement>('[data-node-id="n-plan"] .dt-ws-node-row')!
    expect(planRow.querySelector('.dt-roster-state .dt-statedot[data-native-state="warning"]')?.getAttribute('aria-label')).toBe(zh['nativeStatus.planReview'])
    expect(planRow.querySelector('.dt-roster-state-text')?.textContent).toBe(zh['nativeStatus.compactPlanReview'])

    // 3. question
    const questionRow = host.querySelector<HTMLElement>('[data-node-id="n-question"] .dt-ws-node-row')!
    expect(questionRow.querySelector('.dt-roster-state .dt-statedot[data-native-state="warning"]')?.getAttribute('aria-label')).toBe(zh['nativeStatus.waitingAnswer'])
    expect(questionRow.querySelector('.dt-roster-state-text')?.textContent).toBe(zh['nativeStatus.compactAnswer'])

    // 4a. running -> breathing dual-arc spinner DOM
    const runningRow = host.querySelector<HTMLElement>('[data-node-id="n-running"] .dt-ws-node-row')!
    const spinner = runningRow.querySelector('.dt-roster-state .dt-statedot-spinner[data-native-state="ongoing"]')!
    expect(spinner).not.toBeNull()
    expect(spinner.getAttribute('aria-label')).toBe(zh['nativeStatus.running'])
    expect(spinner.querySelector('.dt-statedot-track')).not.toBeNull()
    expect(spinner.querySelector('.dt-statedot-rotor')).not.toBeNull()
    expect(spinner.querySelectorAll('.dt-statedot-clip .dt-statedot-arc')).toHaveLength(2)

    // 4b. running subagent -> ongoing spinner with subagent count label
    const subagentRow = host.querySelector<HTMLElement>('[data-node-id="n-subagent"] .dt-ws-node-row')!
    const subSpinner = subagentRow.querySelector('.dt-roster-state .dt-statedot-spinner[data-native-state="ongoing"]')!
    expect(subSpinner).not.toBeNull()
    expect(subSpinner.getAttribute('aria-label')).toBe('1 个子智能体运行中')

    // 5. error (unread + failed)
    const errorRow = host.querySelector<HTMLElement>('[data-node-id="n-error"] .dt-ws-node-row')!
    expect(errorRow.querySelector('.dt-roster-state .dt-statedot[data-native-state="error"]')?.getAttribute('aria-label')).toBe(zh['nativeStatus.failed'])
    expect(errorRow.title).toContain(zh['nativeStatus.failed'])

    // 6. done (unread + succeeded)
    const doneRow = host.querySelector<HTMLElement>('[data-node-id="n-done"] .dt-ws-node-row')!
    expect(doneRow.querySelector('.dt-roster-state .dt-statedot[data-native-state="done"]')?.getAttribute('aria-label')).toBe(zh['nativeStatus.unread'])

    // 7. idle -> quiet in wide mode (no trailing dot), semantics retained in title / aria-label
    const idleRow = host.querySelector<HTMLElement>('[data-node-id="n-idle"] .dt-ws-node-row')!
    expect(idleRow.querySelector('.dt-roster-state')).toBeNull()
    expect(idleRow.title).toContain(zh['nativeStatus.idle'])
    expect(idleRow.getAttribute('aria-label')).toContain(zh['nativeStatus.idle'])

    // 8. Rail mode shows NativeStateDot in the corner for non-idle states and stays quiet on idle.
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide={false} sessions={sessions} status={status} />
      </PanelProvider>)
    })
    await settle()
    const railMarks = [...host.querySelectorAll<HTMLButtonElement>('.dt-roster-mark')]
    const markByTitle = (title: string) => railMarks.find(item => item.title === title || item.title?.startsWith(`${title} ·`))!
    expect(markByTitle('Approval PM').querySelector('.dt-roster-corner-dot .dt-statedot[data-native-state="warning"]')).not.toBeNull()
    expect(markByTitle('Running PM').querySelector('.dt-roster-corner-dot .dt-statedot-spinner[data-native-state="ongoing"]')).not.toBeNull()
    expect(markByTitle('Error PM').querySelector('.dt-roster-corner-dot .dt-statedot[data-native-state="error"]')).not.toBeNull()
    expect(markByTitle('Done PM').querySelector('.dt-roster-corner-dot .dt-statedot[data-native-state="done"]')).not.toBeNull()
    expect(markByTitle('Idle PM').querySelector('.dt-roster-corner-dot')).toBeNull()
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('reflects the parent session and the A2A subtask on one lamp', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
    { id: 'n-running', name: 'Running PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-running',
      workers: [{ ticketId: 't-a2a', title: 'Remote', summary: 'Remote', stage: 'working', executor: 'a2a', jobId: 'job-local', archived: false, updatedAt: '2026-09-23T00:00:00.000Z' }] },
    { id: 'n-idle', name: 'Idle PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-idle' },
    { id: 'n-child', name: 'Child PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-child' },
    { id: 'n-attention', name: 'Attention PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-attention' },
  ] }
  server.workspaceRoster = {
    tree: { nodes: [
      { id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, sessionId: 'superagent-alice' },
      { id: 'n-running', name: 'Running PM', cwd: '/w', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-running', sessionId: 's-running' },
      { id: 'n-idle', name: 'Idle PM', cwd: '/w2', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-idle', sessionId: 's-idle' },
      { id: 'n-child', name: 'Child PM', cwd: '/w4', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-child', sessionId: 's-child' },
      { id: 'n-attention', name: 'Attention PM', cwd: '/w3', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-attention', sessionId: 's-attention' },
    ] },
    active: [],
    archived: [],
  }
  server.a2aTasks = [
    { jobId: 'job-live', originSessionId: 's-idle', title: 'Broken child', executionStatus: 'failed' },
    { jobId: 'job-run', originSessionId: 's-child', title: 'Still going', executionStatus: 'running' },
    { jobId: 'job-ask', originSessionId: 's-attention', title: 'Needs a person', executionStatus: 'waiting_for_user' },
  ]
  const sessions = { list: { getSnapshot: () => ({ byId: { 's-running': { running: true }, 's-idle': { running: false }, 's-child': { running: false }, 's-attention': { running: true } } }), subscribe: () => () => {} } }
  const status = {
    getSnapshot: () => new Map<string, { running?: boolean; completionUnread?: boolean }>([
      ['s-running', { running: true }],
      ['s-idle', { running: false, completionUnread: false }],
      ['s-child', { running: false, completionUnread: false }],
      ['s-attention', { running: true }],
    ]),
    subscribe: () => () => {},
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide sessions={sessions} status={status} />
      </PanelProvider>)
    })
    await settle()
    const running = host.querySelector<HTMLElement>('[data-node-id="n-running"]')!
    const runningRow = running.querySelector<HTMLElement>('.dt-ws-node-row')!
    const a2aRunning = zh['nativeStatus.a2aRunning'].replace('{n}', '1')
    expect(running.querySelector('.dt-roster-corner-dot, .dt-roster-dual-lamps, [data-lamp]')).toBeNull()
    expect(running.querySelectorAll('.dt-statedot, .dt-statedot-spinner')).toHaveLength(1)
    expect(runningRow.querySelector('.dt-roster-state .dt-statedot-spinner')?.getAttribute('aria-label')).toBe(zh['nativeStatus.running'])
    expect(runningRow.querySelector('.dt-roster-state .dt-statedot-spinner')?.getAttribute('data-rest')).toBeNull()
    expect(runningRow.querySelector('.dt-roster-sr')?.textContent).toBe(a2aRunning)
    expect(runningRow.getAttribute('aria-label')).toContain(a2aRunning)
    const idle = host.querySelector<HTMLElement>('[data-node-id="n-idle"]')!
    const idleRow = idle.querySelector<HTMLElement>('.dt-ws-node-row')!
    const a2aFailed = zh['nativeStatus.a2aFailed'].replace('{n}', '1')
    expect(idle.querySelector('.dt-roster-corner-dot, [data-lamp]')).toBeNull()
    expect(idle.querySelectorAll('.dt-statedot, .dt-statedot-spinner')).toHaveLength(1)
    expect(idleRow.querySelector('.dt-roster-state .dt-statedot')?.getAttribute('aria-label')).toBe(a2aFailed)
    expect(idleRow.getAttribute('aria-label')).toContain(zh['nativeStatus.idle'])
    const child = host.querySelector<HTMLElement>('[data-node-id="n-child"]')!
    const childRow = child.querySelector<HTMLElement>('.dt-ws-node-row')!
    const idleAndRunning = `${zh['nativeStatus.idle']} · ${a2aRunning}`
    expect(child.querySelector('.dt-roster-corner-dot, .dt-roster-dual-lamps, [data-lamp]')).toBeNull()
    expect(child.querySelectorAll('.dt-statedot, .dt-statedot-spinner')).toHaveLength(1)
    const childLamp = childRow.querySelector('.dt-roster-state .dt-statedot-spinner')!
    expect(childLamp.getAttribute('data-native-state')).toBe('ongoing')
    expect(childLamp.getAttribute('data-rest')).toBe('idle')
    expect(childLamp.getAttribute('aria-label')).toBe(idleAndRunning)
    expect(childLamp.querySelector('.dt-statedot-track')).not.toBeNull()
    expect(childLamp.querySelectorAll('.dt-statedot-arc')).toHaveLength(2)
    expect(child.querySelector('[data-kitten-avatar]')?.getAttribute('data-state')).toBe('idle')
    expect(childRow.getAttribute('aria-label')).toContain(idleAndRunning)
    const attention = host.querySelector<HTMLElement>('[data-node-id="n-attention"]')!
    const attentionRow = attention.querySelector<HTMLElement>('.dt-ws-node-row')!
    const a2aAttention = zh['nativeStatus.a2aAttention'].replace('{n}', '1')
    expect(attention.querySelector('.dt-roster-corner-dot, [data-lamp]')).toBeNull()
    expect(attention.querySelectorAll('.dt-statedot, .dt-statedot-spinner')).toHaveLength(1)
    expect(attentionRow.querySelector('.dt-roster-state .dt-statedot')?.getAttribute('data-native-state')).toBe('warning')
    expect(attentionRow.querySelector('.dt-roster-state .dt-statedot')?.getAttribute('aria-label')).toBe(a2aAttention)
    expect(attentionRow.querySelector('.dt-roster-sr')?.textContent).toBe(zh['nativeStatus.running'])
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide={false} sessions={sessions} status={status} />
      </PanelProvider>)
    })
    await settle()
    const railMarks = [...host.querySelectorAll<HTMLButtonElement>('.dt-roster-mark')]
    const markByTitle = (title: string) => railMarks.find(item => item.title === title || item.title?.startsWith(`${title} ·`))!
    for (const title of ['Running PM', 'Idle PM', 'Child PM', 'Attention PM']) {
      const mark = markByTitle(title)
      expect(mark.querySelectorAll('.dt-statedot, .dt-statedot-spinner')).toHaveLength(1)
      expect(mark.querySelector('.dt-roster-state, .dt-roster-dual-lamps, [data-lamp]')).toBeNull()
    }
    expect(markByTitle('Running PM').querySelector('.dt-roster-corner-dot .dt-statedot-spinner')?.getAttribute('aria-label')).toBe(zh['nativeStatus.running'])
    expect(markByTitle('Idle PM').querySelector('.dt-roster-corner-dot .dt-statedot')?.getAttribute('aria-label')).toBe(a2aFailed)
    const childMark = markByTitle('Child PM')
    const childCorner = childMark.querySelector('.dt-roster-corner-dot .dt-statedot-spinner')!
    expect(childCorner.getAttribute('data-rest')).toBe('idle')
    expect(childCorner.getAttribute('aria-label')).toBe(idleAndRunning)
    expect(childCorner.querySelector('.dt-statedot-track')).not.toBeNull()
    expect(childCorner.querySelectorAll('.dt-statedot-arc')).toHaveLength(2)
    expect(childMark.querySelector('[data-kitten-avatar]')?.getAttribute('data-state')).toBe('idle')
    expect(childMark.querySelectorAll('.dt-statedot, .dt-statedot-spinner')).toHaveLength(1)
    expect(markByTitle('Attention PM').querySelector('.dt-roster-corner-dot .dt-statedot')?.getAttribute('aria-label')).toBe(a2aAttention)
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('keeps the narrow rail to marks and does not show the worker tree', async () => {
  pm()
  const view = await render(false, [])
  expect(view.host.querySelector('.dt-roster-rail')).not.toBeNull()
  expect(view.host.textContent ?? '').not.toContain(zh.rosterCompanion)
  expect(view.host.querySelector('.dt-roster-archive')).toBeNull()
  expect(view.host.querySelector('.dt-roster-mark')).not.toBeNull()
  view.dispose()
})

it('shows every specialist in the narrow rail even when a stale wide-mode filter is set', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'pm', name: 'Mina', role: 'specialist', sessionId: 'superagent-pm' },
    { id: 'nova', name: 'Nova', role: 'specialist', sessionId: 'superagent-nova' },
  ] }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const panel = (wide: boolean) => <PanelProvider t={translator(zh)} openSession={async () => {}}>
    <Roster wide={wide} sessions={{ list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }} />
  </PanelProvider>
  try {
    await act(async () => { root.render(panel(true)) })
    await settle()
    const input = host.querySelector<HTMLInputElement>('.dt-roster-filter input')!
    await type(input, 'Mina')
    expect(host.textContent).toContain('Mina')
    expect(host.textContent).not.toContain('Nova')
    // Collapse the same mounted Roster: filter state survives, but the rail must not inherit it.
    await act(async () => { root.render(panel(false)) })
    await settle()
    expect(host.querySelector('.dt-roster-rail')).not.toBeNull()
    const marks = [...host.querySelectorAll('.dt-roster-mark')]
    expect(marks.some(mark => mark.getAttribute('title')?.startsWith('Mina'))).toBe(true)
    expect(marks.some(mark => mark.getAttribute('title')?.startsWith('Nova'))).toBe(true)
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('keeps full resident and group names on hover tooltips and never renders worker rows', async () => {
  pm()
  const view = await render(true, [])
  expect(view.host.querySelector('.dt-roster-worker')).toBeNull()
  const member = [...view.host.querySelectorAll('.dt-roster-name')].find(item => item.textContent?.includes('Mina'))!
  expect(member.querySelector('span')?.getAttribute('title')).toBe('Mina')
  const group = [...view.host.querySelectorAll('.dt-roster-name')].find(item => item.textContent === '文案团队')!
  expect(group.getAttribute('title')).toBe('文案团队')
  view.dispose()
})

it('shows a loading skeleton until the roster reads settle, instead of zero counts and empty copy', async () => {
  pm()
  const original = globalThis.fetch.bind(globalThis)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    await gate
    return original(input, init)
  }))
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => { root.render(<PanelProvider t={translator(zh)} openSession={async () => {}}>
      <Roster wide sessions={{ list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }} />
    </PanelProvider>) })
    expect(host.querySelector('.dt-roster-skeleton')).not.toBeNull()
    expect(host.textContent).toContain(zh.rosterLoading)
    expect(host.textContent).not.toContain(`业务主理0`)
    expect(host.textContent).not.toContain(zh.rosterEmpty)
    release()
    await settle()
    expect(host.querySelector('.dt-roster-skeleton')).toBeNull()
    expect(host.textContent).toContain('Mina')
    expect(host.querySelector('.dt-roster-worker')).toBeNull()
    expect(host.textContent).not.toContain('Fix the sidebar')
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('reuses state.superagents without polling GET superagents, and falls back when state omits superagents', async () => {
  pm()
  const view = await render(true, [])
  try {
    expect(view.host.textContent).toContain('Mina')
    expect(server.requests.filter(request => request.method === 'GET' && request.path === 'state').length).toBeGreaterThanOrEqual(1)
    expect(server.requests.filter(request => request.method === 'GET' && request.path === 'superagents')).toHaveLength(0)
  } finally {
    view.dispose()
  }

  // Fallback: when a minimal backend omits `superagents` from `GET state`, Roster fetches `GET superagents`.
  const original = globalThis.fetch.bind(globalThis)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await original(input, init)
    if (String(input).endsWith('/orchestrator/api/state')) {
      const data = JSON.parse(await res.text()) as Record<string, unknown>
      delete data.superagents
      return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return res
  }))
  server.requests.length = 0
  const fallback = await render(true, [])
  try {
    expect(fallback.host.textContent).toContain('Mina')
    expect(server.requests.filter(request => request.method === 'GET' && request.path === 'superagents').length).toBeGreaterThanOrEqual(1)
  } finally {
    fallback.dispose()
  }
})
