// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { notifyWorkspaceChanged } from '../src/client/a2a-live.ts'
import { zh } from '../src/client/locales.ts'
import { PanelProvider, usePanelData } from '../src/client/provider.tsx'
import { ROSTER_COLLAPSE_STORAGE_KEY, Roster } from '../src/client/roster.tsx'
import { resetRoomUnreadMemory, roomUnreadStore, seedRoomBaselines } from '../src/client/room-unread.ts'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
afterEach(() => {
  window.localStorage.removeItem(ROSTER_COLLAPSE_STORAGE_KEY)
  resetRoomUnreadMemory()
  roomUnreadStore(undefined)
})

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
  // Leaf resident node with only workers has no expand twistie and renders one shell-less v4 icon.
  expect(view.host.querySelector('[data-node-id="solo"] .dt-roster-twist')).toBeNull()
  const soloIcons = view.host.querySelectorAll<HTMLElement>('[data-node-id="solo"] > .dt-roster-line [data-kitten-avatar]')
  expect(soloIcons).toHaveLength(1)
  expect(soloIcons[0]!.dataset.folderState).toBeUndefined()
  expect(soloIcons[0]!.dataset.shell).toBe('plain')
  expect(soloIcons[0]!.querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-idle')).not.toBeNull()
  // Shared zero-size sprite defs mount once without display:none so url(#r4-...) works across engines.
  const sprite = view.host.querySelector<SVGElement>('[data-rk75-sprite="true"]')!
  expect(sprite).not.toBeNull()
  expect(sprite.style.display).not.toBe('none')
  // Expandable rows unify folder shell + status icon inside the twist button (one icon per row).
  const pmLine = view.host.querySelector<HTMLElement>('[data-node-id="pm"] > .dt-roster-line')!
  expect(pmLine.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
  const pmTwist = pmLine.querySelector<HTMLButtonElement>('.dt-roster-twist')!
  expect(pmTwist.getAttribute('aria-expanded')).toBe('true')
  expect(pmTwist.getAttribute('data-folder-state')).toBe('open')
  const pmIcon = pmTwist.querySelector<HTMLElement>('[data-kitten-avatar="pm"]')!
  expect(pmIcon.dataset.shell).toBe('open')
  expect(pmIcon.dataset.folderState).toBeUndefined()
  expect(pmIcon.querySelector('.rk75.is-folder-open.is-main-idle.is-sub-running')).not.toBeNull()
  expect(view.host.querySelector('[data-node-id="pm"] [data-node-id="sub-dev"]')).not.toBeNull()
  await act(async () => { view.host.querySelector<HTMLButtonElement>('[data-node-id="sub-dev"] .dt-ws-node-row')!.click() })
  expect(opened).toEqual(['session-sub-dev'])
  await act(async () => { pmTwist.click() })
  expect(pmTwist.getAttribute('aria-expanded')).toBe('false')
  expect(pmTwist.getAttribute('data-folder-state')).toBe('closed')
  expect(pmTwist.querySelector('.rk75.is-folder-closed.is-main-idle.is-sub-running')).not.toBeNull()
  expect(view.host.querySelector('[data-node-id="sub-dev"]')).toBeNull()
  // Alice's unified folder-kitten lives inside the root twist when Alice has children.
  const aliceLine = view.host.querySelector<HTMLElement>('.dt-ws-root > .dt-roster-line')!
  expect(aliceLine.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
  const aliceTwist = aliceLine.querySelector<HTMLButtonElement>('.dt-ws-root-twist')!
  expect(aliceTwist.getAttribute('data-folder-state')).toBe('open')
  expect(aliceTwist.querySelector('.rk75.is-folder-open.is-main-idle.is-sub-idle')).not.toBeNull()
  await act(async () => { aliceTwist.click() })
  expect(aliceTwist.getAttribute('data-folder-state')).toBe('closed')
  expect(aliceTwist.querySelector('.rk75.is-folder-closed.is-main-idle.is-sub-idle')).not.toBeNull()
  await act(async () => { aliceTwist.click() })
  expect(aliceTwist.getAttribute('data-folder-state')).toBe('open')
  const groupsToggle = view.host.querySelector<HTMLButtonElement>('.dt-roster-section-toggle')!
  expect(groupsToggle.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
  expect(groupsToggle.getAttribute('data-folder-state')).toBe('open')
  expect(groupsToggle.querySelector('[data-kitten-avatar="group"]')?.getAttribute('data-shell')).toBe('open')
  expect(groupsToggle.querySelector('.rk75.is-folder-open.is-main-idle')).not.toBeNull()
  await act(async () => { groupsToggle.click() })
  expect(groupsToggle.getAttribute('data-folder-state')).toBe('closed')
  expect(groupsToggle.querySelector('[data-kitten-avatar="group"]')?.getAttribute('data-shell')).toBe('closed')
  expect(groupsToggle.querySelector('.rk75.is-folder-closed.is-main-idle')).not.toBeNull()
  await act(async () => { groupsToggle.click() })
  expect(groupsToggle.getAttribute('data-folder-state')).toBe('open')
  // Standing group chats remain visible.
  expect(view.host.textContent).toContain('文案团队')
  view.dispose()
})

it('renders v4 75-state icons on rows and rail marks, and keeps the groups folder toggle', async () => {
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
    expect(bobAvatar.dataset.shell).toBe('plain')
    expect(bobAvatar.dataset.main).toBe('idle')
    expect(bobAvatar.dataset.sub).toBe('idle')
    expect(bobAvatar.querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-idle')).not.toBeNull()
    expect(bobAvatar.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, .dt-statedot')).toBeNull()

    const aliceLine = host.querySelector<HTMLElement>('.dt-ws-root > .dt-roster-line')!
    expect(aliceLine.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
    const aliceAvatar = aliceLine.querySelector<HTMLElement>('.dt-ws-root-twist [data-kitten-avatar]')!
    expect(aliceAvatar.dataset.kittenAvatar).toBe('alice')
    expect(aliceAvatar.dataset.shell).toBe('open')
    expect(aliceAvatar.dataset.main).toBe('running')
    expect(aliceAvatar.querySelector('.rk75.is-folder-open.is-main-running.is-sub-idle')).not.toBeNull()

    const pmLine = host.querySelector<HTMLElement>('[data-node-id="pm"] > .dt-roster-line')!
    expect(pmLine.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
    const pmAvatar = pmLine.querySelector<HTMLElement>('.dt-roster-twist [data-kitten-avatar]')!
    expect(pmAvatar.dataset.kittenAvatar).toBe('pm')
    expect(pmAvatar.dataset.shell).toBe('open')
    expect(pmAvatar.dataset.main).toBe('idle')
    expect(pmLine.querySelector('.dt-roster-twist')?.getAttribute('data-folder-state')).toBe('open')

    const devLine = host.querySelector<HTMLElement>('[data-node-id="dev"] > .dt-roster-line')!
    expect(devLine.querySelectorAll('[data-kitten-avatar]')).toHaveLength(1)
    const devAvatar = devLine.querySelector<HTMLElement>('[data-kitten-avatar]')!
    expect(devAvatar.dataset.kittenAvatar).toBe('assistant')
    expect(devAvatar.dataset.shell).toBe('plain')
    expect(devAvatar.dataset.main).toBe('warning')
    expect(devAvatar.querySelector('.rk75.is-folder-plain.is-main-warning.is-sub-idle')).not.toBeNull()
    expect(devAvatar.querySelector('.dt-roster-corner-dot, .dt-roster-dual-lamps, .dt-roster-lamp')).toBeNull()
    expect(devLine.querySelectorAll('.dt-statedot, .dt-statedot-spinner, .dt-roster-state')).toHaveLength(0)
    expect(devLine.querySelector('.dt-ws-node-row')?.getAttribute('aria-label')).toContain(zh['nativeStatus.waitingApproval'])

    const groupRowAvatar = host.querySelector<HTMLElement>('.dt-roster-list [data-kitten-avatar="group"]')!
    expect(groupRowAvatar).not.toBeNull()
    expect(groupRowAvatar.dataset.shell).toBe('plain')
    expect(groupRowAvatar.dataset.main).toBe('idle')
    expect(groupRowAvatar.querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-idle')).not.toBeNull()

    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide={false} sessions={sessions} status={status} />
      </PanelProvider>)
    })
    await settle()
    const railBob = host.querySelector<HTMLElement>('.dt-roster-mark-bob [data-kitten-avatar="bob"]')!
    expect(railBob.style.width).toBe('24px')
    expect(railBob.querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-idle')).not.toBeNull()
    expect(host.querySelector('.dt-roster-mark-alice [data-kitten-avatar="alice"] .rk75.is-folder-plain.is-main-running.is-sub-idle')).not.toBeNull()
    expect(host.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, .dt-statedot, .dt-statedot-spinner')).toBeNull()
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
    expect(rootBtn.querySelector('.rk75.is-folder-plain.is-main-running.is-sub-idle')).not.toBeNull()
    expect(rootBtn.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, .dt-statedot, .dt-statedot-spinner')).toBeNull()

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
    expect(railAlice.querySelector('.rk75.is-folder-plain.is-main-running.is-sub-idle')).not.toBeNull()
    expect(railAlice.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, .dt-statedot')).toBeNull()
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
    { id: 'n-done', name: 'Done PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-done', directRoomId: 'room-direct-done' },
    { id: 'n-plain', name: 'Plain PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 's-plain' },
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
        { id: 'n-plain', name: 'Plain PM', cwd: '/w/9', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-plain', sessionId: 's-plain' },
        { id: 'n-idle', name: 'Idle PM', cwd: '/w/8', level: 1, status: 'active', updatedAt: '', parentId: 'alice', compressed: false, depth: 1, superagentId: 'n-idle', sessionId: 's-idle' },
      ],
    },
    active: [],
    archived: [],
  }
  seedRoomBaselines([
    { roomId: 'room-direct-done', kind: 'direct', directSuperagentId: 'n-done', latestSeq: 1, latestAgentSeq: 1, addressedToUser: true },
    { roomId: 'room-team1', kind: 'group', latestSeq: 1, latestAgentSeq: 0, addressedToUser: false },
  ])
  server.roomUnread = {
    rooms: [
      { roomId: 'room-direct-done', kind: 'direct', directSuperagentId: 'n-done', latestSeq: 2, latestAgentSeq: 2, addressedToUser: true },
      { roomId: 'room-team1', kind: 'group', latestSeq: 2, latestAgentSeq: 2, addressedToUser: true },
    ],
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
      ['s-done', { completionUnread: false, completionFailed: false }],
      ['s-plain', { completionUnread: true, completionFailed: false }],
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

    const icon = (row: HTMLElement, main: string, sub: string = 'idle', shell: string = 'plain') => {
      const mark = row.querySelector<HTMLElement>(`[data-shell="${shell}"][data-main="${main}"][data-sub="${sub}"]`)
      expect(mark).not.toBeNull()
      expect(mark!.querySelector(`.rk75.is-folder-${shell}.is-main-${main}.is-sub-${sub}`)).not.toBeNull()
      expect(row.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, .dt-statedot, .dt-statedot-spinner, .dt-roster-state')).toBeNull()
      return mark!
    }

    // 1. approval (highest priority over running & plain completionUnread) shows warning icon with NO false unread sparkle.
    const approvalRow = host.querySelector<HTMLElement>('[data-node-id="n-approval"] .dt-ws-node-row')!
    const approvalMark = icon(approvalRow, 'warning')
    expect(approvalMark.getAttribute('data-has-unread')).toBe('false')
    expect(approvalMark.querySelector('.rk-layer-unread .rk-unread-star')).toBeNull()
    expect(approvalRow.getAttribute('aria-label')).toContain(zh['nativeStatus.waitingApproval'])

    // 2. plan-review
    const planRow = host.querySelector<HTMLElement>('[data-node-id="n-plan"] .dt-ws-node-row')!
    icon(planRow, 'warning')
    expect(planRow.getAttribute('aria-label')).toContain(zh['nativeStatus.planReview'])

    // 3. question
    const questionRow = host.querySelector<HTMLElement>('[data-node-id="n-question"] .dt-ws-node-row')!
    icon(questionRow, 'warning')
    expect(questionRow.getAttribute('aria-label')).toContain(zh['nativeStatus.waitingAnswer'])

    // 4a. the parent session itself is running (plain completionUnread does NOT raise hasUnread)
    const runningRow = host.querySelector<HTMLElement>('[data-node-id="n-running"] .dt-ws-node-row')!
    const runningMark = icon(runningRow, 'running')
    expect(runningMark.getAttribute('data-has-unread')).toBe('false')
    expect(runningRow.getAttribute('aria-label')).toContain(zh['nativeStatus.running'])

    // 4b. parent idle + a running child keeps main=idle and lights sub=running
    const subagentRow = host.querySelector<HTMLElement>('[data-node-id="n-subagent"] .dt-ws-node-row')!
    icon(subagentRow, 'idle', 'running')
    expect(subagentRow.getAttribute('aria-label')).toContain('1 个子智能体运行中')

    // 5. error (unread + failed)
    const errorRow = host.querySelector<HTMLElement>('[data-node-id="n-error"] .dt-ws-node-row')!
    icon(errorRow, 'error')
    expect(errorRow.title).toContain(zh['nativeStatus.failed'])

    // 6a. explicit direct room unread message shows unread
    const doneRow = host.querySelector<HTMLElement>('[data-node-id="n-done"] .dt-ws-node-row')!
    icon(doneRow, 'unread')
    expect(doneRow.getAttribute('aria-label')).toContain(zh['nativeStatus.unread'])

    // 6b. native plain-text completionUnread without explicit room message stays idle
    const plainRow = host.querySelector<HTMLElement>('[data-node-id="n-plain"] .dt-ws-node-row')!
    const plainMark = icon(plainRow, 'idle')
    expect(plainMark.getAttribute('data-has-unread')).toBe('false')
    expect(plainRow.getAttribute('aria-label')).toContain(zh['nativeStatus.idle'])

    // 6c. explicit group unread message lights the group row and the groups folder toggle
    const groupRow = [...host.querySelectorAll<HTMLButtonElement>('.dt-roster-list .dt-roster-row')]
      .find(row => row.textContent?.includes('文案团队'))!
    expect(groupRow.getAttribute('aria-label')).toContain(zh['nativeStatus.unread'])
    expect(groupRow.querySelector('.rk75.is-folder-plain.is-main-unread.is-sub-idle')).not.toBeNull()
    expect(host.querySelector('.dt-roster-section-toggle [data-kitten-avatar="group"]')?.getAttribute('data-has-unread')).toBe('true')

    // 7. idle stays the sleepy kitten; the name still says idle
    const idleRow = host.querySelector<HTMLElement>('[data-node-id="n-idle"] .dt-ws-node-row')!
    icon(idleRow, 'idle')
    expect(idleRow.title).toContain(zh['nativeStatus.idle'])
    expect(idleRow.getAttribute('aria-label')).toContain(zh['nativeStatus.idle'])

    // 8. Rail uses the same orthogonal states with plain shell and never a corner lamp.
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide={false} sessions={sessions} status={status} />
      </PanelProvider>)
    })
    await settle()
    const railMarks = [...host.querySelectorAll<HTMLButtonElement>('.dt-roster-mark')]
    const markByTitle = (title: string) => railMarks.find(item => item.title === title || item.title?.startsWith(`${title} ·`))!
    expect(markByTitle('Approval PM').querySelector('.rk75.is-folder-plain.is-main-warning.is-sub-idle')).not.toBeNull()
    expect(markByTitle('Approval PM').querySelector('.has-unread')).toBeNull()
    expect(markByTitle('Running PM').querySelector('.rk75.is-folder-plain.is-main-running.is-sub-idle')).not.toBeNull()
    expect(markByTitle('Running PM').querySelector('.has-unread')).toBeNull()
    expect(markByTitle('Subagent PM').querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-running')).not.toBeNull()
    expect(markByTitle('Error PM').querySelector('.rk75.is-folder-plain.is-main-error.is-sub-idle')).not.toBeNull()
    expect(markByTitle('Done PM').querySelector('.rk75.is-folder-plain.is-main-unread.is-sub-idle')).not.toBeNull()
    expect(markByTitle('Plain PM').querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-idle')).not.toBeNull()
    expect(markByTitle('Idle PM').querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-idle')).not.toBeNull()
    expect(markByTitle('文案团队').querySelector('.rk75.is-folder-plain.is-main-unread.is-sub-idle')).not.toBeNull()
    expect(host.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, .dt-statedot, .dt-statedot-spinner')).toBeNull()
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
    expect(running.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, .dt-statedot, .dt-statedot-spinner')).toBeNull()
    expect(runningRow.querySelector('.rk75.is-folder-plain.is-main-running.is-sub-running')).not.toBeNull()
    expect(runningRow.querySelector('.dt-roster-sr')?.textContent).toContain(a2aRunning)
    expect(runningRow.getAttribute('aria-label')).toContain(zh['nativeStatus.running'])
    expect(runningRow.getAttribute('aria-label')).toContain(a2aRunning)
    const idle = host.querySelector<HTMLElement>('[data-node-id="n-idle"]')!
    const idleRow = idle.querySelector<HTMLElement>('.dt-ws-node-row')!
    const a2aFailed = zh['nativeStatus.a2aFailed'].replace('{n}', '1')
    expect(idle.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, [data-lamp]')).toBeNull()
    expect(idleRow.querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-error')).not.toBeNull()
    expect(idleRow.getAttribute('aria-label')).toContain(zh['nativeStatus.idle'])
    expect(idleRow.getAttribute('aria-label')).toContain(a2aFailed)
    const child = host.querySelector<HTMLElement>('[data-node-id="n-child"]')!
    const childRow = child.querySelector<HTMLElement>('.dt-ws-node-row')!
    const idleAndRunning = `${zh['nativeStatus.idle']} · ${a2aRunning}`
    expect(child.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, .dt-statedot')).toBeNull()
    expect(childRow.querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-running')).not.toBeNull()
    expect(childRow.getAttribute('aria-label')).toContain(idleAndRunning)
    const attention = host.querySelector<HTMLElement>('[data-node-id="n-attention"]')!
    const attentionRow = attention.querySelector<HTMLElement>('.dt-ws-node-row')!
    const a2aAttention = zh['nativeStatus.a2aAttention'].replace('{n}', '1')
    expect(attention.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, .dt-statedot')).toBeNull()
    // Orthogonal v4: running parent keeps main=running while child waiting_for_user drives sub=warning.
    expect(attentionRow.querySelector('.rk75.is-folder-plain.is-main-running.is-sub-warning')).not.toBeNull()
    expect(attentionRow.getAttribute('aria-label')).toContain(a2aAttention)
    expect(attentionRow.getAttribute('aria-label')).toContain(zh['nativeStatus.running'])
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide={false} sessions={sessions} status={status} />
      </PanelProvider>)
    })
    await settle()
    const railMarks = [...host.querySelectorAll<HTMLButtonElement>('.dt-roster-mark')]
    const markByTitle = (title: string) => railMarks.find(item => item.title === title || item.title?.startsWith(`${title} ·`))!
    expect(markByTitle('Running PM').querySelector('.rk75.is-folder-plain.is-main-running.is-sub-running')).not.toBeNull()
    expect(markByTitle('Idle PM').querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-error')).not.toBeNull()
    expect(markByTitle('Child PM').querySelector('.rk75.is-folder-plain.is-main-idle.is-sub-running')).not.toBeNull()
    expect(markByTitle('Attention PM').querySelector('.rk75.is-folder-plain.is-main-running.is-sub-warning')).not.toBeNull()
    expect(host.querySelector('.dt-roster-corner-dot, .dt-roster-lamp, .dt-statedot, .dt-statedot-spinner')).toBeNull()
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

it('renders persisted custom avatarId in wide and narrow Roster and refreshes live on workspace change', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true, avatarId: '11' },
    { id: 'pm', name: 'Mina', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'superagent-pm', avatarId: '02' },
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
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sessions = { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide sessions={sessions} />
      </PanelProvider>)
    })
    await settle()

    // Wide mode: Alice (open folder shell) and Mina (open folder shell) render custom PNGs inside .rk-layer-head.
    const aliceAvatar = host.querySelector<HTMLElement>('.dt-ws-root > .dt-roster-line [data-kitten-avatar="alice"]')!
    expect(aliceAvatar.dataset.avatarId).toBe('11')
    expect(aliceAvatar.querySelector('.rk-layer-head image')?.getAttribute('href'))
      .toBe('/orchestrator/api/avatars/64px/11_orange_crown_cat.png')

    const pmAvatar = host.querySelector<HTMLElement>('[data-node-id="pm"] > .dt-roster-line [data-kitten-avatar="pm"]')!
    expect(pmAvatar.dataset.avatarId).toBe('02')
    expect(pmAvatar.querySelector('.rk-layer-head image')?.getAttribute('href'))
      .toBe('/orchestrator/api/avatars/64px/02_ginger_cat_smile.png')
    expect(pmAvatar.querySelector('.rk-layer-shell-back')).not.toBeNull()
    expect(pmAvatar.querySelector('.rk-layer-shell-front')).not.toBeNull()

    // Specialist without avatarId keeps default SVG head.
    const devAvatar = host.querySelector<HTMLElement>('[data-node-id="dev"] > .dt-roster-line [data-kitten-avatar="assistant"]')!
    expect(devAvatar.dataset.avatarId).toBeUndefined()
    expect(devAvatar.querySelector('.rk-layer-head image')).toBeNull()

    // Simulate AvatarPickerModal saving avatarId="05" for Mina and broadcasting notifyWorkspaceChanged().
    server.superagents = {
      superagents: server.superagents.superagents.map(row => row.id === 'pm' ? { ...row, avatarId: '05' } : row),
    }
    await act(async () => { notifyWorkspaceChanged() })
    await settle()
    const updatedPmAvatar = host.querySelector<HTMLElement>('[data-node-id="pm"] > .dt-roster-line [data-kitten-avatar="pm"]')!
    expect(updatedPmAvatar.dataset.avatarId).toBe('05')
    expect(updatedPmAvatar.querySelector('.rk-layer-head image')?.getAttribute('href'))
      .toBe('/orchestrator/api/avatars/64px/05_siamese_headphones.png')

    // Narrow rail renders the same custom avatars with plain shell.
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide={false} sessions={sessions} />
      </PanelProvider>)
    })
    await settle()
    const railAlice = host.querySelector<HTMLElement>('.dt-roster-mark-alice [data-kitten-avatar="alice"]')!
    expect(railAlice.dataset.avatarId).toBe('11')
    expect(railAlice.querySelector('.rk-layer-head image')?.getAttribute('href'))
      .toBe('/orchestrator/api/avatars/64px/11_orange_crown_cat.png')
    const railMina = [...host.querySelectorAll<HTMLButtonElement>('.dt-roster-mark')]
      .find(btn => btn.title === 'Mina')!
    expect(railMina.querySelector<HTMLElement>('[data-kitten-avatar="pm"]')?.dataset.avatarId).toBe('05')
    expect(railMina.querySelector('.rk-layer-head image')?.getAttribute('href'))
      .toBe('/orchestrator/api/avatars/64px/05_siamese_headphones.png')
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

function StateReloadButton() {
  const { reload } = usePanelData()
  return <button type="button" data-testid="reload-state" onClick={() => { void reload() }}>reload</button>
}

it('prefers live rotated superagent sessionId over stale workspace-roster sessionId for A2A status and navigation', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
    { id: 'pm', name: 'Mina', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'session-new' },
  ] }
  server.workspaceRoster = {
    tree: {
      nodes: [
        { id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, sessionId: 'superagent-alice' },
        { id: 'pm', name: 'Mina', cwd: '/srv/app', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'alice', parentSource: 'path', compressed: false, depth: 1, superagentId: 'pm', sessionId: 'session-old' },
      ],
    },
    active: [],
    archived: [],
  }
  server.a2aTasks = [
    { jobId: 'job-rotated', originSessionId: 'session-new', title: 'Rotated task', executionStatus: 'working', updatedAt: '2026-12-25T10:00:00.000Z' },
  ]
  const opened: string[] = []
  const view = await render(true, opened)
  try {
    const pmAvatar = view.host.querySelector<HTMLElement>('[data-node-id="pm"] > .dt-roster-line [data-kitten-avatar]')!
    expect(pmAvatar.dataset.sub).toBe('running')
    await act(async () => { view.host.querySelector<HTMLButtonElement>('[data-node-id="pm"] .dt-ws-node-row')!.click() })
    expect(opened).toEqual(['session-new'])
  } finally {
    view.dispose()
  }
})

it('reloads workspace-roster when a member sessionId rotates after initial load without reloading spuriously on mount', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
    { id: 'pm', name: 'Mina', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'session-old' },
  ] }
  server.workspaceRoster = {
    tree: {
      nodes: [
        { id: 'alice', name: 'Alice', cwd: '/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, sessionId: 'superagent-alice' },
        { id: 'pm', name: 'Mina', cwd: '/srv/app', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'alice', parentSource: 'path', compressed: false, depth: 1, superagentId: 'pm', sessionId: 'session-old' },
      ],
    },
    active: [],
    archived: [],
  }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const sessions = { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} } }
  const rosterReads = () => server.requests.filter(request => request.method === 'GET' && request.path === 'workspace-roster').length
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <Roster wide sessions={sessions} />
        <StateReloadButton />
      </PanelProvider>)
    })
    await settle()
    expect(rosterReads()).toBe(1)

    // Reloading state with unchanged session mappings does not reload workspace-roster.
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="reload-state"]')!.click() })
    await settle()
    expect(rosterReads()).toBe(1)

    // Rotating a resident member's sessionId triggers exactly one workspace-roster reload.
    server.superagents = { superagents: [
      { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
      { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
      { id: 'pm', name: 'Mina', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'session-new' },
    ] }
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="reload-state"]')!.click() })
    await settle()
    expect(rosterReads()).toBe(2)
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})
