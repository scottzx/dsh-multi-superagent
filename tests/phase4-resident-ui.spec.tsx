// @vitest-environment jsdom
/**
 * Phase 4 frontend UI tests:
 * - explicit-parent non-flattening in `placeWorkspaceNodes` & `WorkspaceTree`
 * - `workspace-tree` role badge, explicit-parent marker, `parentWarning` badge, and native root sessionId
 * - shared resident form (no slug id, unique PM conflict warning, specialist tool boundary presets, Companion 3-rule preset, parent cycle filter)
 * - ordinary session `PUT sessions/:sessionId/resident` (pure memory inheritance into a clean superagent Session)
 * - resident inspector Status tab (summary, edit modal, manual wake `POST sessions/:sessionId/trigger`, demote `DELETE sessions/:sessionId/resident`, root disabled)
 */
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SuperagentRow } from '../src/app/views/teams.ts'
import { GuideInspector, openWorkspaceSession, superagentOfSession } from '../src/client/index.tsx'
import { openKnownSession } from '../src/navigation.ts'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { eligibleParentOptions, findWorkspacePmConflict, ResidentCreateModal, ResidentEditModal, summarizeToolPolicy } from '../src/client/resident-form.tsx'
import { DEFAULT_ONEAGENTS_TOOL_CATALOG } from '../src/app/tool-catalog.ts'
import { activeTreeNodes, normalizeRoster, placeWorkspaceNodes, workspaceRootNode, type WorkspaceTreeNode } from '../src/client/workspace-model.ts'
import { WorkspaceTree } from '../src/client/workspace-tree.tsx'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

usePanel()
afterEach(() => { vi.unstubAllGlobals() })

const t = translator(zh)

async function renderNode(node: ReactNode, opened: string[] = []) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  await act(async () => {
    root.render(<PanelProvider t={t} openSession={async id => { opened.push(id) }}>{node}</PanelProvider>)
  })
  await settle()
  return { host, dispose: () => { act(() => { root.unmount() }); host.remove() } }
}

describe('workspace-model & workspace-tree explicit hierarchy and warnings', () => {
  it('never flattens explicit-parent nodes in placeWorkspaceNodes while keeping compressed path nodes attached to root', () => {
    const nodes: WorkspaceTreeNode[] = [
      { id: 'session-pm-a', name: 'PM A', cwd: '/srv/a', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'session-root', parentSource: 'path', compressed: false, depth: 1 },
      { id: 'session-explicit-child', name: 'Cross-Dir Dev', cwd: '/srv/other/dev', layer: 'specialist', roleKind: 'developer', level: 1, status: 'active', updatedAt: '', parentId: 'session-pm-a', parentSource: 'explicit', compressed: true, depth: 2 },
      { id: 'session-path-compressed', name: 'Deep Sub', cwd: '/srv/a/x/y', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'session-pm-a', parentSource: 'path', compressed: true, depth: 2 },
    ]
    const placed = placeWorkspaceNodes(nodes)
    expect(placed.map(item => item.node.id)).toEqual(['session-pm-a', 'session-path-compressed'])
    expect(placed[0]!.children.map(child => child.node.id)).toEqual(['session-explicit-child'])
  })

  it('normalizes layer/roleKind/parentSource/parentWarning and recognizes native root sessionId without hardcoding alice', () => {
    const view = normalizeRoster({
      tree: {
        root: { id: 'session-root-001', name: 'Alice Root', cwd: '/state', layer: 'pm', level: 0, status: 'active', parentSource: 'root', isRoot: true, compressed: false, depth: 0, sessionId: 'session-root-001' },
        nodes: [
          { id: 'session-root-001', name: 'Alice Root', cwd: '/state', layer: 'pm', level: 0, status: 'active', parentSource: 'root', isRoot: true, compressed: false, depth: 0, sessionId: 'session-root-001' },
          { id: 'session-spec-1', name: 'Dev Bot', cwd: '/srv/app', layer: 'specialist', roleKind: 'developer', level: 1, status: 'active', parentId: 'session-root-001', parentSource: 'fallback', parentWarning: { code: 'parent-inactive', requestedParentSessionId: 'session-old-pm' }, compressed: false, depth: 1, sessionId: 'session-spec-1' },
        ],
      },
      active: [],
      archived: [{ id: 'session-root-001', name: 'Alice Root', cwd: '/state', level: 0, status: 'archived', isRoot: true }],
    })
    expect(workspaceRootNode(view)?.id).toBe('session-root-001')
    const active = activeTreeNodes(view)
    expect(active).toHaveLength(1)
    expect(active[0]).toMatchObject({
      id: 'session-spec-1',
      layer: 'specialist',
      roleKind: 'developer',
      parentSource: 'fallback',
      parentWarning: { code: 'parent-inactive', requestedParentSessionId: 'session-old-pm' },
    })
  })

  it('renders role badge on specialists, explicit-parent marker, and parentWarning tooltip in WorkspaceTree', async () => {
    const nodes: WorkspaceTreeNode[] = [
      { id: 'session-pm', name: 'Alpha PM', cwd: '/srv/alpha', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'session-root', parentSource: 'path', compressed: false, depth: 1, sessionId: 'session-pm' },
      { id: 'session-comp', name: 'Alpha Companion', cwd: '/srv/alpha', layer: 'specialist', roleKind: 'companion', level: 1, status: 'active', updatedAt: '', parentId: 'session-pm', parentSource: 'explicit', compressed: false, depth: 2, sessionId: 'session-comp' },
      { id: 'session-warn', name: 'Orphan Dev', cwd: '/srv/other', layer: 'specialist', roleKind: 'developer', level: 1, status: 'active', updatedAt: '', parentId: 'session-root', parentSource: 'fallback', parentWarning: { code: 'parent-inactive', requestedParentSessionId: 'session-disabled-pm' }, compressed: false, depth: 1, sessionId: 'session-warn' },
    ]
    const view = await renderNode(
      <WorkspaceTree
        root={{ id: 'session-root', name: 'Alice' }}
        nodes={nodes}
        archived={[]}
        onOpenNode={() => {}}
        onActivate={() => {}}
      />,
    )
    try {
      const pmNode = view.host.querySelector<HTMLElement>('[data-node-id="session-pm"]')!
      const compNode = view.host.querySelector<HTMLElement>('[data-node-id="session-comp"]')!
      const warnNode = view.host.querySelector<HTMLElement>('[data-node-id="session-warn"]')!

      // PM stays clean without specialist role pill; companion & dev show role pills.
      expect(pmNode.querySelector(':scope > .dt-roster-line .dt-ws-role-pill')).toBeNull()
      expect(compNode.querySelector(':scope > .dt-roster-line .dt-ws-role-pill')?.textContent).toBe(zh['residentRoleKind.companion'])
      expect(compNode.getAttribute('data-parent-source')).toBe('explicit')
      expect(compNode.querySelector('.dt-ws-explicit-mark')).not.toBeNull()
      expect(pmNode.contains(compNode)).toBe(true)

      expect(warnNode.getAttribute('data-parent-warning')).toBe('parent-inactive')
      const warnBadge = warnNode.querySelector<HTMLElement>('.dt-ws-warn-badge')!
      expect(warnBadge).not.toBeNull()
      expect(warnBadge.getAttribute('title')).toContain('session-disabled-pm')
      expect(warnNode.querySelector('.dt-ws-role-pill')?.textContent).toBe(zh['residentRoleKind.developer'])
    } finally { view.dispose() }
  })
})

describe('resident-form: PM conflict, specialist tool presets, Companion triggers, and cycle-safe parent picker', () => {
  const members: SuperagentRow[] = [
    { id: 'session-root', name: 'Alice', role: 'specialist', isRoot: true, level: 0, layer: 'pm', roleKind: 'pm', sessionId: 'session-root' },
    { id: 'session-pm-a', name: 'Alpha PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'session-pm-a', directory: '/srv/alpha' },
    { id: 'session-dev-a', name: 'Alpha Dev', role: 'specialist', layer: 'specialist', roleKind: 'developer', parentSessionId: 'session-pm-a', sessionId: 'session-dev-a', directory: '/srv/alpha' },
    { id: 'session-qa-a', name: 'Alpha QA', role: 'specialist', layer: 'specialist', roleKind: 'tester', parentSessionId: 'session-dev-a', sessionId: 'session-qa-a', directory: '/srv/alpha' },
    { id: 'session-demoted', name: 'Former', role: 'specialist', resident: false, layer: 'pm', sessionId: 'session-demoted', directory: '/srv/alpha' },
  ]

  it('detects workspace PM conflict only against active resident PMs and filters self + descendants from parent options', () => {
    expect(findWorkspacePmConflict('/srv/alpha/', 'pm', members)?.id).toBe('session-pm-a')
    expect(findWorkspacePmConflict('/srv/alpha', 'specialist', members)).toBeUndefined()
    expect(findWorkspacePmConflict('/srv/alpha', 'pm', members, 'session-pm-a')).toBeUndefined()
    expect(findWorkspacePmConflict('/srv/beta', 'pm', members)).toBeUndefined()

    // Editing session-pm-a must exclude itself, its child session-dev-a, its grandchild session-qa-a, and demoted residents.
    const parentIds = eligibleParentOptions(members, members[1]).map(m => m.id)
    expect(parentIds).toEqual(['session-root'])
    // Editing session-dev-a excludes itself and session-qa-a, keeps Alice and Alpha PM.
    expect(eligibleParentOptions(members, members[2]).map(m => m.id)).toEqual(['session-root', 'session-pm-a'])
  })

  it('shows instant PM conflict warning & disables save, and lets specialists configure tool presets and Companion 3-rule triggers', async () => {
    const view = await renderNode(
      <ResidentCreateModal open onClose={() => {}} members={members} onCreated={() => {}} />,
    )
    try {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      expect(dialog.textContent).not.toContain(zh.superagentId)
      expect(dialog.querySelector('[data-pm-tools-locked="true"]')).not.toBeNull()

      const nameInput = dialog.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentName}"]`)!
      const dirInput = dialog.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentProject}"]`)!
      await type(nameInput, 'Second PM')
      await type(dirInput, '/srv/alpha')

      // Conflict alert appears and Save button is disabled.
      expect(dialog.querySelector('.dt-rf-conflict')?.textContent).toContain('Alpha PM')
      const saveBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === zh.superagentSave)!
      expect(saveBtn.disabled).toBe(true)

      // Switch to specialist -> conflict clears, tool controls unlock, preset fills on roleKind switch.
      await act(async () => { dialog.querySelector<HTMLButtonElement>('[data-resident-layer="specialist"]')!.click() })
      expect(dialog.querySelector('.dt-rf-conflict')).toBeNull()
      expect(saveBtn.disabled).toBe(false)

      const roleSelect = dialog.querySelector<HTMLSelectElement>(`select[aria-label="${zh.residentRoleKindLabel}"]`)!
      await type(roleSelect, 'companion')
      const fsSelect = dialog.querySelector<HTMLSelectElement>(`select[aria-label="${zh.residentFsLabel}"]`)!
      expect(fsSelect.value).toBe('read')
      const specificInput = dialog.querySelector<HTMLInputElement>(`input[aria-label="${zh.residentSpecificTools}"]`)!
      expect(specificInput.value).toContain('skill')

      // Fill 3 Companion trigger presets and select explicit parent.
      await act(async () => { dialog.querySelector<HTMLButtonElement>('[data-fill-companion-triggers="true"]')!.click() })
      expect(dialog.querySelectorAll('[data-trigger-index]')).toHaveLength(3)

      const parentSelect = dialog.querySelector<HTMLSelectElement>(`select[aria-label="${zh.residentParentLabel}"]`)!
      await type(parentSelect, 'session-pm-a')

      await act(async () => { saveBtn.click() })
      await settle()

      const req = server.requests.find(r => r.method === 'POST' && r.path === 'superagents')
      expect(req?.body).toMatchObject({
        name: 'Second PM',
        layer: 'specialist',
        roleKind: 'companion',
        directory: '/srv/alpha',
        parentSessionId: 'session-pm-a',
        joinAllHands: false,
        toolPolicy: { filesystem: 'read', shell: false, web: true, dispatch: false, writeFenceToWorkspace: true },
      })
      expect((req?.body as { triggers?: unknown[] }).triggers).toHaveLength(3)
    } finally { view.dispose() }
  })
})

describe('native session resident flag lifecycle: inherit / wake / demote / root protection', () => {
  it('promotes an ordinary session via PUT sessions/:sessionId/resident with memory inheritance and opens the new session', async () => {
    server.superagents = { superagents: [
      { id: 'session-root', name: 'Alice', role: 'specialist', isRoot: true, level: 0, layer: 'pm', sessionId: 'session-root' },
    ] }
    const opened: string[] = []
    const view = await renderNode(<GuideInspector t={t} sessionId="session-native-1" />, opened)
    try {
      expect(view.host.querySelector('[data-bind-mode]')).toBeNull()
      const nameInput = view.host.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentName}"]`)!
      await type(nameInput, 'Inherited Dev')
      await act(async () => { view.host.querySelector<HTMLButtonElement>('[data-resident-layer="specialist"]')!.click() })
      const submit = [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === zh.residentBindSubmit)!
      await act(async () => { submit.click() })
      await settle()
      const putReq = server.requests.find(r => r.method === 'PUT' && r.path === 'sessions/session-native-1/resident')
      expect(putReq?.body).toMatchObject({ mode: 'inherit', name: 'Inherited Dev', layer: 'specialist', roleKind: 'developer' })
      expect(opened).toHaveLength(1)
      expect(opened[0]).toMatch(/^session-promoted-/)
      expect(opened[0]).not.toBe('session-native-1')
    } finally { view.dispose() }
  })

  it('exposes status summary, edit modal, manual wake, and demote (disabled for root) on resident Status tab', async () => {
    server.superagents = { superagents: [
      { id: 'session-root', name: 'Alice', role: 'specialist', isRoot: true, level: 0, layer: 'pm', roleKind: 'pm', sessionId: 'session-root' },
      {
        id: 'session-comp-1', name: 'Coach Bot', role: 'specialist', layer: 'specialist', roleKind: 'companion',
        parentSessionId: 'session-root', sessionId: 'session-comp-1', directory: '/srv/app',
        toolPolicy: { filesystem: 'read', shell: false, web: true, dispatch: false, writeFenceToWorkspace: true },
        triggers: [{ id: 't1', enabled: true, event: 'task.completed', action: 'distill_skill', scope: 'parent', cooldownMs: 60_000 }],
      },
    ] }
    expect(superagentOfSession('session-comp-1', server.superagents.superagents)?.id).toBe('session-comp-1')

    // 1) Root session: demote button is disabled.
    const rootView = await renderNode(<GuideInspector t={t} sessionId="session-root" />)
    try {
      const tabs = [...rootView.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      await act(async () => { tabs[1]!.click() })
      const demoteBtn = rootView.host.querySelector<HTMLButtonElement>('[data-resident-action="demote"]')!
      expect(demoteBtn.disabled).toBe(true)
      expect(demoteBtn.getAttribute('title')).toBe(zh.residentRootProtected)
    } finally { rootView.dispose() }

    // 2) Specialist companion session: shows summary, wake triggers POST .../trigger, demote calls DELETE .../resident.
    const compView = await renderNode(<GuideInspector t={t} sessionId="session-comp-1" />)
    try {
      const tabs = [...compView.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      await act(async () => { tabs[1]!.click() })
      expect(compView.host.textContent).toContain(zh['residentRoleKind.companion'])
      expect(compView.host.textContent).toContain('Alice')
      expect(compView.host.textContent).toContain('1/1')

      // Manual wake
      const wakeBtn = compView.host.querySelector<HTMLButtonElement>('[data-resident-action="trigger"]')!
      await act(async () => { wakeBtn.click() })
      await settle()
      expect(server.requests.find(r => r.method === 'POST' && r.path === 'sessions/session-comp-1/trigger')?.body)
        .toEqual({ action: 'distill_skill' })

      // Demote with confirmation
      const demoteBtn = compView.host.querySelector<HTMLButtonElement>('[data-resident-action="demote"]')!
      expect(demoteBtn.disabled).toBe(false)
      await act(async () => { demoteBtn.click() })
      const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.textContent === zh.confirm)!
      await act(async () => { confirmBtn.click() })
      await settle()
      expect(server.requests.some(r => r.method === 'DELETE' && r.path === 'sessions/session-comp-1/resident')).toBe(true)
      // Once demoted, superagentOfSession no longer treats it as a resident, so the panel transitions back to ResidentBindPanel.
      expect(compView.host.querySelector('.dt-si-promote')).not.toBeNull()
    } finally { compView.dispose() }
  })

  it('unarchives an archived DSH session before calling uiWorkspace.openSession and skips unarchive for unarchived sessions', async () => {
    const archivedId = 'session-93c2c05b-acd8-4a18-bf53-bff94be41c1a' as never
    const activeId = 'session-active-pm' as never
    const calls: string[] = []
    const archivedSessionIds = [archivedId as string]
    const workspaces = { list: { getSnapshot: () => ({ archivedSessionIds }) } }
    const uiWorkspace = {
      unarchiveSession: vi.fn(async (id: string) => {
        calls.push(`unarchive:${id}`)
        const idx = archivedSessionIds.indexOf(id)
        if (idx >= 0) archivedSessionIds.splice(idx, 1)
      }),
      openSession: vi.fn((id: string) => { calls.push(`open:${id}`) }),
    }
    const sessions = {
      list: { getSnapshot: () => ({ phase: 'ready' as const, byId: { [archivedId]: {}, [activeId]: {} } }) },
      refresh: vi.fn(async () => {}),
    }
    const ctx = {
      uiWorkspace,
      get: (name: string) => name === 'workspaces' ? workspaces : undefined,
    }
    const controller = new AbortController()

    await openKnownSession(sessions as never, archivedId, target => openWorkspaceSession(ctx as never, target, controller.signal), controller.signal)
    expect(calls).toEqual([`unarchive:${archivedId}`, `open:${archivedId}`])

    calls.length = 0
    await openKnownSession(sessions as never, activeId, target => openWorkspaceSession(ctx as never, target, controller.signal), controller.signal)
    expect(calls).toEqual([`open:${activeId}`])
  })

  it('never touches uninjected ctx.workspaces on a Cordis proxy and still opens sessions cleanly via ctx.get', async () => {
    const targetId = 'session-93c2c05b-acd8-4a18-bf53-bff94be41c1a' as never
    const calls: string[] = []
    const uiWorkspace = {
      unarchiveSession: vi.fn(async (id: string) => { calls.push(`unarchive:${id}`) }),
      openSession: vi.fn((id: string) => { calls.push(`open:${id}`) }),
    }
    const makeCordisProxy = (workspacesService: unknown) => new Proxy({
      uiWorkspace,
      get: (name: string) => name === 'workspaces' ? workspacesService : undefined,
    }, {
      get(target, prop, receiver) {
        if (prop === 'workspaces') throw new Error('cannot get property "workspaces" without inject')
        return Reflect.get(target, prop, receiver)
      },
    })

    // Case 1: ctx.get('workspaces') returns archived list -> unarchives then opens without touching ctx.workspaces.
    const ctxWithWorkspaces = makeCordisProxy({ list: { getSnapshot: () => ({ archivedSessionIds: [targetId] }) } })
    await expect(openWorkspaceSession(ctxWithWorkspaces as never, targetId)).resolves.toBeUndefined()
    expect(calls).toEqual([`unarchive:${targetId}`, `open:${targetId}`])

    // Case 2: ctx.get('workspaces') returns undefined -> opens cleanly without throwing.
    calls.length = 0
    const ctxWithoutWorkspaces = makeCordisProxy(undefined)
    await expect(openWorkspaceSession(ctxWithoutWorkspaces as never, targetId)).resolves.toBeUndefined()
    expect(calls).toEqual([`open:${targetId}`])
  })
})

describe('capability packs UI: catalog loading, PM/Specialist mounting, and Companion preset', () => {
  const customCatalog = {
    source: 'service' as const,
    catalog: {
      version: 1 as const,
      packs: [
        ...DEFAULT_ONEAGENTS_TOOL_CATALOG.packs,
        {
          id: 'project-management',
          title: 'Project Management',
          description: 'Manage project boards, milestones, and sprint backlogs.',
          tools: ['pm_board', 'pm_milestone'],
          requires: ['planning'],
          skillIds: ['pm-playbook'],
        },
      ],
    },
  }

  it('loads GET tool-catalog, renders default vs opt-in packs with requires/skillIds, and toggles opt-in pack on PM without exposing local execution tools', async () => {
    server.toolCatalog = customCatalog
    const pmMember: SuperagentRow = {
      id: 'session-pm-a',
      name: 'Alpha PM',
      role: 'specialist',
      layer: 'pm',
      roleKind: 'pm',
      sessionId: 'session-pm-a',
      directory: '/srv/alpha',
    }
    server.superagents = { superagents: [pmMember] }

    const view = await renderNode(
      <ResidentEditModal member={pmMember} members={[pmMember]} onClose={() => {}} onSaved={() => {}} />,
    )
    try {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      expect(server.requests.some(r => r.method === 'GET' && r.path === 'tool-catalog')).toBe(true)

      // PM keeps local fs/shell/web tools strictly locked & hidden.
      expect(dialog.querySelector('[data-pm-tools-locked="true"]')).not.toBeNull()
      expect(dialog.querySelector(`select[aria-label="${zh.residentFsLabel}"]`)).toBeNull()

      // Default PM packs are checked & disabled; delegation displays requires + skillIds.
      const commCheckbox = dialog.querySelector<HTMLInputElement>('input[data-pack-id="communication"]')!
      const delegCheckbox = dialog.querySelector<HTMLInputElement>('input[data-pack-id="delegation"]')!
      const delegItem = dialog.querySelector<HTMLElement>('[data-pack-item="delegation"]')!
      expect(commCheckbox.checked).toBe(true)
      expect(commCheckbox.disabled).toBe(true)
      expect(delegCheckbox.checked).toBe(true)
      expect(delegCheckbox.disabled).toBe(true)
      expect(delegItem.getAttribute('data-pack-state')).toBe('default')
      expect(delegItem.querySelector('[data-pack-requires="planning"]')).not.toBeNull()
      expect(delegItem.querySelector('[data-pack-skill="acp-service"]')).not.toBeNull()

      // Custom opt-in pack is interactive and displays its requires + skillIds.
      const pmPackCheckbox = dialog.querySelector<HTMLInputElement>('input[data-pack-id="project-management"]')!
      const pmPackItem = dialog.querySelector<HTMLElement>('[data-pack-item="project-management"]')!
      expect(pmPackCheckbox.checked).toBe(false)
      expect(pmPackCheckbox.disabled).toBe(false)
      expect(pmPackItem.getAttribute('data-pack-state')).toBe('available')
      expect(pmPackItem.querySelector('[data-pack-requires="planning"]')).not.toBeNull()
      expect(pmPackItem.querySelector('[data-pack-skill="pm-playbook"]')).not.toBeNull()

      // Toggle opt-in pack on PM and save -> POST superagents/:id receives PM-safe toolPolicy with packs.
      await act(async () => { pmPackCheckbox.click() })
      expect(pmPackCheckbox.checked).toBe(true)
      expect(pmPackItem.getAttribute('data-pack-state')).toBe('mounted')

      const saveBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === zh.superagentSave)!
      await act(async () => { saveBtn.click() })
      await settle()

      const postReq = server.requests.find(r => r.method === 'POST' && r.path === 'superagents/session-pm-a')
      expect(postReq?.body).toMatchObject({
        layer: 'pm',
        roleKind: 'pm',
        toolPolicy: {
          filesystem: 'none',
          shell: false,
          web: false,
          dispatch: true,
          writeFenceToWorkspace: true,
          packs: ['project-management'],
        },
      })
    } finally { view.dispose() }

    // Unchecking the last mounted opt-in pack on a PM sends packs: [] so the backend clears it immediately.
    const pmWithPack: SuperagentRow = {
      ...pmMember,
      toolPolicy: { filesystem: 'none', shell: false, web: false, dispatch: true, writeFenceToWorkspace: true, packs: ['project-management'] },
    }
    expect(summarizeToolPolicy(t, pmWithPack)).toContain('project-management')
    server.requests.length = 0
    const unmountView = await renderNode(
      <ResidentEditModal member={pmWithPack} members={[pmWithPack]} onClose={() => {}} onSaved={() => {}} />,
    )
    try {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      const pmPackCheckbox = dialog.querySelector<HTMLInputElement>('input[data-pack-id="project-management"]')!
      expect(pmPackCheckbox.checked).toBe(true)
      await act(async () => { pmPackCheckbox.click() })
      expect(pmPackCheckbox.checked).toBe(false)
      const saveBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === zh.superagentSave)!
      await act(async () => { saveBtn.click() })
      await settle()
      const postReq = server.requests.find(r => r.method === 'POST' && r.path === 'superagents/session-pm-a')
      expect(postReq?.body).toMatchObject({
        toolPolicy: {
          filesystem: 'none',
          shell: false,
          web: false,
          dispatch: true,
          writeFenceToWorkspace: true,
          packs: [],
        },
      })
    } finally { unmountView.dispose() }
  })

  it('mounts opt-in packs on a Specialist alongside local tool policy and marks transitive requires as required', async () => {
    server.toolCatalog = customCatalog
    const devMember: SuperagentRow = {
      id: 'session-dev-1',
      name: 'Alpha Dev',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'developer',
      sessionId: 'session-dev-1',
      directory: '/srv/alpha',
      toolPolicy: { filesystem: 'read-write', shell: true, web: true, dispatch: false, writeFenceToWorkspace: true },
    }
    server.superagents = { superagents: [devMember] }

    const view = await renderNode(
      <ResidentEditModal member={devMember} members={[devMember]} onClose={() => {}} onSaved={() => {}} />,
    )
    try {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      // Specialist has local tool controls AND capability packs.
      expect(dialog.querySelector<HTMLSelectElement>(`select[aria-label="${zh.residentFsLabel}"]`)?.value).toBe('read-write')

      // Initially planning is opt-in (unchecked) on a developer specialist.
      const planningCheckbox = dialog.querySelector<HTMLInputElement>('input[data-pack-id="planning"]')!
      const planningItem = dialog.querySelector<HTMLElement>('[data-pack-item="planning"]')!
      expect(planningCheckbox.checked).toBe(false)
      expect(planningCheckbox.disabled).toBe(false)

      // Checking project-management transitively pulls planning in as required.
      const pmPackCheckbox = dialog.querySelector<HTMLInputElement>('input[data-pack-id="project-management"]')!
      await act(async () => { pmPackCheckbox.click() })
      expect(pmPackCheckbox.checked).toBe(true)
      expect(planningCheckbox.checked).toBe(true)
      expect(planningCheckbox.disabled).toBe(true)
      expect(planningItem.getAttribute('data-pack-state')).toBe('required')

      const saveBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === zh.superagentSave)!
      await act(async () => { saveBtn.click() })
      await settle()

      const postReq = server.requests.find(r => r.method === 'POST' && r.path === 'superagents/session-dev-1')
      expect(postReq?.body).toMatchObject({
        layer: 'specialist',
        roleKind: 'developer',
        toolPolicy: {
          filesystem: 'read-write',
          shell: true,
          web: true,
          dispatch: false,
          writeFenceToWorkspace: true,
          packs: ['project-management'],
        },
      })
    } finally { view.dispose() }
  })

  it('selects observability pack by default for Companion preset and displays mounted packs in the right-sidebar Status tab', async () => {
    server.toolCatalog = customCatalog
    const pmMember: SuperagentRow = {
      id: 'session-pm-a',
      name: 'Alpha PM',
      role: 'specialist',
      layer: 'pm',
      roleKind: 'pm',
      sessionId: 'session-pm-a',
      directory: '/srv/alpha',
      toolPolicy: { filesystem: 'none', shell: false, web: false, dispatch: true, writeFenceToWorkspace: true, packs: ['project-management'] },
    }
    server.superagents = { superagents: [pmMember] }

    // 1) Companion preset selects observability by default in ResidentCreateModal.
    const createView = await renderNode(
      <ResidentCreateModal open onClose={() => {}} members={[pmMember]} onCreated={() => {}} />,
    )
    try {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      await type(dialog.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentName}"]`)!, 'Observer Coach')
      await act(async () => { dialog.querySelector<HTMLButtonElement>('[data-resident-layer="specialist"]')!.click() })
      await type(dialog.querySelector<HTMLSelectElement>(`select[aria-label="${zh.residentRoleKindLabel}"]`)!, 'companion')

      const obsCheckbox = dialog.querySelector<HTMLInputElement>('input[data-pack-id="observability"]')!
      expect(obsCheckbox.checked).toBe(true)
      const saveBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === zh.superagentSave)!
      await act(async () => { saveBtn.click() })
      await settle()

      const postReq = server.requests.find(r => r.method === 'POST' && r.path === 'superagents')
      expect(postReq?.body).toMatchObject({
        layer: 'specialist',
        roleKind: 'companion',
        toolPolicy: {
          filesystem: 'read',
          shell: false,
          web: true,
          dispatch: false,
          writeFenceToWorkspace: true,
          packs: ['observability'],
          specificTools: ['skill'],
        },
      })
    } finally { createView.dispose() }

    // 2) Right-sidebar Status tab displays mounted packs in the tool boundary summary.
    const inspectorView = await renderNode(<GuideInspector t={t} sessionId="session-pm-a" />)
    try {
      const tabs = [...inspectorView.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      await act(async () => { tabs[1]!.click() })
      expect(inspectorView.host.textContent).toContain('project-management')
    } finally { inspectorView.dispose() }
  })
})

describe('local DSH workspace selector in ResidentFormFields', () => {
  const localWorkspaces = [
    { id: 'ws-alpha', title: 'Alpha App', path: '/srv/alpha', residentPmId: 'session-pm-a', residentPmName: 'Alpha PM' },
    { id: 'ws-beta', title: 'Beta Service', path: '/srv/beta' },
  ]
  const baseMembers: SuperagentRow[] = [
    { id: 'session-root', name: 'Alice', role: 'specialist', isRoot: true, level: 0, layer: 'pm', roleKind: 'pm', sessionId: 'session-root' },
    { id: 'session-pm-a', name: 'Alpha PM', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'session-pm-a', directory: '/srv/alpha', workspaceId: 'ws-alpha' },
  ]

  it('loads GET workspaces, binds workspaceId + directory across create, edit, and PUT resident, and hides selector for root', async () => {
    server.workspaces = localWorkspaces
    server.superagents = { superagents: baseMembers }

    // 1) Create modal: shows workspaces with occupied PM hint, triggers PM conflict on occupied workspace, submits workspaceId + directory on free workspace.
    const createView = await renderNode(
      <ResidentCreateModal open onClose={() => {}} members={baseMembers} onCreated={() => {}} />,
    )
    try {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      expect(server.requests.some(r => r.method === 'GET' && r.path === 'workspaces')).toBe(true)
      const wsSelect = dialog.querySelector<HTMLSelectElement>('select[data-workspace-select="true"]')!
      expect(wsSelect).not.toBeNull()
      expect(wsSelect.getAttribute('aria-label')).toBe(zh.residentWorkspaceLabel)
      const options = [...wsSelect.options].map(opt => ({ value: opt.value, text: opt.textContent }))
      expect(options).toEqual([
        { value: '', text: zh.residentWorkspaceUnbound },
        { value: 'ws-alpha', text: `Alpha App — /srv/alpha (${t('residentWorkspaceOccupiedBy', { name: 'Alpha PM' })})` },
        { value: 'ws-beta', text: 'Beta Service — /srv/beta' },
      ])

      const nameInput = dialog.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentName}"]`)!
      const dirInput = dialog.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentProject}"]`)!
      await type(nameInput, 'Beta PM')

      // Selecting occupied workspace sets directory and immediately triggers PM conflict alert.
      await type(wsSelect, 'ws-alpha')
      expect(dirInput.value).toBe('/srv/alpha')
      expect(dialog.querySelector('.dt-rf-conflict')?.textContent).toContain('Alpha PM')

      // Switching to unoccupied workspace clears conflict and sets both workspaceId + directory.
      await type(wsSelect, 'ws-beta')
      expect(dirInput.value).toBe('/srv/beta')
      expect(dialog.querySelector('.dt-rf-conflict')).toBeNull()

      const saveBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === zh.superagentSave)!
      await act(async () => { saveBtn.click() })
      await settle()

      const postReq = server.requests.find(r => r.method === 'POST' && r.path === 'superagents')
      expect(postReq?.body).toMatchObject({
        name: 'Beta PM',
        layer: 'pm',
        directory: '/srv/beta',
        workspaceId: 'ws-beta',
      })
      expect(postReq?.body).not.toHaveProperty('host')
    } finally { createView.dispose() }

    // 2) Edit modal for an existing PM: pre-selects its workspaceId, omits occupied hint for self, and updates to another workspace cleanly.
    server.requests.length = 0
    const editView = await renderNode(
      <ResidentEditModal member={baseMembers[1]!} members={baseMembers} onClose={() => {}} onSaved={() => {}} />,
    )
    try {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      const wsSelect = dialog.querySelector<HTMLSelectElement>('select[data-workspace-select="true"]')!
      expect(wsSelect.value).toBe('ws-alpha')
      // Editing Alpha PM itself should not show the "occupied by Alpha PM" hint on its own workspace.
      const alphaOpt = [...wsSelect.options].find(opt => opt.value === 'ws-alpha')!
      expect(alphaOpt.textContent).toBe('Alpha App — /srv/alpha')

      await type(wsSelect, 'ws-beta')
      const dirInput = dialog.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentProject}"]`)!
      expect(dirInput.value).toBe('/srv/beta')

      const saveBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === zh.superagentSave)!
      await act(async () => { saveBtn.click() })
      await settle()

      const updateReq = server.requests.find(r => r.method === 'POST' && r.path === 'superagents/session-pm-a')
      expect(updateReq?.body).toMatchObject({
        directory: '/srv/beta',
        workspaceId: 'ws-beta',
      })
      expect(updateReq?.body).not.toHaveProperty('host')
    } finally { editView.dispose() }

    // 3) Root (Alice L0) Edit modal never renders the workspace selector.
    server.requests.length = 0
    const rootEditView = await renderNode(
      <ResidentEditModal member={baseMembers[0]!} members={baseMembers} onClose={() => {}} onSaved={() => {}} />,
    )
    try {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      expect(dialog.querySelector('select[data-workspace-select="true"]')).toBeNull()
    } finally { rootEditView.dispose() }

    // 4) Ordinary session bind panel (`PUT sessions/:sessionId/resident`): selecting a workspace sends workspaceId + directory.
    server.requests.length = 0
    server.superagents = { superagents: baseMembers }
    const opened: string[] = []
    const bindView = await renderNode(<GuideInspector t={t} sessionId="session-plain-ws" />, opened)
    try {
      const nameInput = bindView.host.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentName}"]`)!
      const wsSelect = bindView.host.querySelector<HTMLSelectElement>('select[data-workspace-select="true"]')!
      expect(wsSelect).not.toBeNull()
      await type(nameInput, 'Bound Beta PM')
      await type(wsSelect, 'ws-beta')
      const submit = [...bindView.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === zh.residentBindSubmit)!
      await act(async () => { submit.click() })
      await settle()

      const putReq = server.requests.find(r => r.method === 'PUT' && r.path === 'sessions/session-plain-ws/resident')
      expect(putReq?.body).toMatchObject({
        mode: 'inherit',
        name: 'Bound Beta PM',
        directory: '/srv/beta',
        workspaceId: 'ws-beta',
      })
      expect(putReq?.body).not.toHaveProperty('host')
    } finally { bindView.dispose() }
  })

  it('clears stale workspaceId on manual directory edit (sending workspaceId: null on update) and auto-matches known paths', async () => {
    server.workspaces = localWorkspaces
    server.superagents = { superagents: baseMembers }

    const editView = await renderNode(
      <ResidentEditModal member={baseMembers[1]!} members={baseMembers} onClose={() => {}} onSaved={() => {}} />,
    )
    try {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      const wsSelect = dialog.querySelector<HTMLSelectElement>('select[data-workspace-select="true"]')!
      const dirInput = dialog.querySelector<HTMLInputElement>(`input[aria-label="${zh.superagentProject}"]`)!
      expect(wsSelect.value).toBe('ws-alpha')

      // Typing another known workspace's path auto-matches its workspaceId.
      await type(dirInput, '/srv/beta/')
      expect(wsSelect.value).toBe('ws-beta')

      // Typing an unbound custom path clears workspaceId so update sends workspaceId: null cleanly without mismatch.
      await type(dirInput, '/srv/custom-path')
      expect(wsSelect.value).toBe('')

      const saveBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === zh.superagentSave)!
      await act(async () => { saveBtn.click() })
      await settle()

      const updateReq = server.requests.find(r => r.method === 'POST' && r.path === 'superagents/session-pm-a')
      expect(updateReq?.body).toMatchObject({
        directory: '/srv/custom-path',
        workspaceId: null,
      })
    } finally { editView.dispose() }
  })
})
