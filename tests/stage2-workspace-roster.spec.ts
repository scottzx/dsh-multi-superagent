import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, buildWorkspaceTree, canonicalWorkspacePath, type Policy, type Superagent } from '../src/core/index.ts'
import { KV, type Key } from '../src/kv.ts'
import { WORKSPACE_ARCHIVE_AFTER_MS, type WorkspaceActivityView, type WorkspaceDecision } from '../src/app/workbench-client.ts'
import { WorkspaceRosterService, stableWorkspaceRoleId, type WorkspaceRosterHost } from '../src/app/workspace-roster.ts'

const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

function engine() {
  const repo = new MemoryRepositories()
  return new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor: { request: vi.fn() },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
}

function kv() {
  const saved = new Map<string, unknown>()
  return {
    saved,
    get: <V>(key: Key<V>) => saved.get(key) as V | undefined,
    set: <V>(key: Key<V>, value: V) => { saved.set(key, value) },
  }
}

function resident(id: string, directory: string, at = '2026-01-01T00:00:00.000Z'): Superagent {
  return { id, name: id, role: 'specialist', layer: 'pm', level: 1, directory,
    sessionCapabilities: { pm: true, resident: true, homeCwd: directory }, createdAt: at }
}

const decision = (choice: WorkspaceDecision['choice'], cwd: string): WorkspaceDecision => ({
  decisionId: 'wsd-1', deviceId: 'local', cwd, key: `local\u001f${cwd}`, status: 'decided',
  ...choice ? { choice } : {}, createdAt: '2026-12-12T00:00:00.000Z', triggerJobIds: ['job-1'],
})

describe('WorkspaceRosterService', () => {
  const roots: string[] = []
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
  function directory(name: string): string {
    const root = roots[0] ?? mkdtempSync(join(tmpdir(), 'roster-'))
    if (!roots.length) roots.push(root)
    const path = join(root, name)
    mkdirSync(path, { recursive: true })
    return path
  }

  function service(options: { activity?: WorkspaceActivityView; decide?: WorkspaceDecision; now?: () => string } = {}) {
    const box = engine()
    const store = kv()
    let clock = '2026-12-12T08:00:00.000Z'
    const activity = vi.fn(async () => options.activity ?? { deviceId: 'local', archiveAfterMs: WORKSPACE_ARCHIVE_AFTER_MS, items: [] })
    const decideWorkspace = vi.fn(async (_id: string, input: { choice: WorkspaceDecision['choice'] }) => options.decide ?? decision(input.choice, '/missing'))
    const ensure = vi.fn(async () => {})
    const warn = vi.fn()
    const host: WorkspaceRosterHost = {
      engine: box, kv: store, rootHome: '/alice', buildTree: buildWorkspaceTree,
      workbench: { activity, decisions: vi.fn(), decideWorkspace },
      now: options.now ?? (() => clock), ensureSuperagentSession: ensure, warn,
    }
    return { box, store, activity, decideWorkspace, ensure, warn, roster: new WorkspaceRosterService(host), setNow: (value: string) => { clock = value } }
  }

  it('archives a stale resident, wakes on a newer activation, and does not hire an unknown path', async () => {
    const live = directory('live')
    const stale = directory('stale')
    const link = join(live, '..', 'stale-link')
    symlinkSync(stale, link)
    const unknown = directory('unknown')
    const { box, activity, roster } = service({ activity: {
      deviceId: 'local', archiveAfterMs: WORKSPACE_ARCHIVE_AFTER_MS, items: [
        { key: 'k-live', deviceId: 'local', cwd: canonicalWorkspacePath(live), lastActivatedAt: '2026-12-11T00:00:00.000Z', archived: false },
        { key: 'k-stale', deviceId: 'local', cwd: canonicalWorkspacePath(stale), lastActivatedAt: '2026-01-01T00:00:00.000Z', archived: true },
        { key: 'k-unknown', deviceId: 'local', cwd: canonicalWorkspacePath(unknown), lastActivatedAt: '2026-12-11T00:00:00.000Z', archived: false },
      ],
    } })
    box.addSuperagent(resident('live', live))
    box.addSuperagent(resident('stale', link))
    const before = box.superagents().length
    await roster.refreshActivity()
    expect(activity).toHaveBeenCalledWith({
      residentCwds: [canonicalWorkspacePath(live), canonicalWorkspacePath(stale)].sort(),
      archiveAfterMs: WORKSPACE_ARCHIVE_AFTER_MS,
    })
    expect(box.superagents()).toHaveLength(before)
    const view = roster.list()
    expect(view.tree.root).toMatchObject({ id: 'alice', name: 'Alice', cwd: '/alice', level: 0, depth: 0 })
    expect(view.active.map(row => row.id)).toEqual(['live'])
    expect(view.active[0]).toMatchObject({ cwd: canonicalWorkspacePath(live), status: 'active', updatedAt: '2026-12-11T00:00:00.000Z' })
    expect(view.archived.map(row => row.id)).toEqual(['stale'])
    expect(view.archived[0]).toMatchObject({ status: 'archived', cwd: canonicalWorkspacePath(stale) })
    expect(view.tree.archived.map(node => node.id)).toEqual(['stale'])
    expect(view.tree.nodes.map(node => node.id)).not.toContain('stale')
    expect(view.activity?.items).toHaveLength(3)
    // An older activation does not move updatedAt backwards.
    await roster.refreshActivity()
    expect(roster.list().active[0]?.updatedAt).toBe('2026-12-11T00:00:00.000Z')
  })

  it('wakes an archived resident by canonical path and returns undefined when none matches', async () => {
    const stale = directory('old')
    const archived = service({ activity: {
      deviceId: 'local', archiveAfterMs: 1, items: [
        { key: 'k', deviceId: 'local', cwd: canonicalWorkspacePath(stale), lastActivatedAt: '2026-01-01T00:00:00.000Z', archived: true },
      ],
    } })
    archived.box.addSuperagent(resident('old', stale))
    await archived.roster.refreshActivity()
    expect(archived.roster.list().archived.map(row => row.id)).toEqual(['old'])
    expect(archived.roster.activateByAbsolutePath('/no/such')).toBeUndefined()
    archived.setNow('2026-12-12T09:00:00.000Z')
    const woken = archived.roster.activateByAbsolutePath(`${stale}/`)
    expect(woken?.id).toBe('old')
    expect(archived.roster.list().active).toMatchObject([{ id: 'old', status: 'active', updatedAt: '2026-12-12T09:00:00.000Z' }])
    expect(archived.roster.list().archived).toEqual([])
  })

  it('promotes a resident PM once, records a stage1 template, and leaves ignore on the gateway', async () => {
    const cwd = directory('widgets')
    const canonical = canonicalWorkspacePath(cwd)
    const { box, store, decideWorkspace, ensure, roster } = service()
    decideWorkspace.mockImplementation(async (id: string, input: { choice: WorkspaceDecision['choice'] }) => ({
      ...decision(input.choice, canonical), decisionId: id,
    }))
    const created = await roster.decide('wsd-1', 'promote')
    expect(decideWorkspace).toHaveBeenCalledWith('wsd-1', { choice: 'promote' })
    expect(created.superagent).toMatchObject({
      id: stableWorkspaceRoleId(canonical, new Set()), name: 'widgets', role: 'specialist', layer: 'pm', level: 1,
      directory: canonical, status: 'active', sessionCapabilities: { pm: true, resident: true, homeCwd: canonical },
    })
    expect(ensure).toHaveBeenCalledWith(expect.objectContaining({ id: created.superagent!.id }))
    expect(box.superagents().filter(agent => agent.id !== 'me')).toHaveLength(1)
    const again = await roster.decide('wsd-2', 'promote')
    expect(again.superagent?.id).toBe(created.superagent!.id)
    expect(box.superagents().filter(agent => agent.directory === canonical)).toHaveLength(1)
    const recorded = await roster.decide('wsd-3', 'stage1-template')
    expect(recorded).toMatchObject({ recorded: true })
    expect(recorded.superagent).toBeUndefined()
    expect(store.get(KV.workspace.stage1Templates)?.['wsd-3']).toMatchObject({ decisionId: 'wsd-3', cwd: canonical })
    const ignored = await roster.decide('wsd-4', 'ignore', 60_000, 'not now')
    expect(ignored).toEqual({ decision: { ...decision('ignore', canonical), decisionId: 'wsd-4' } })
    expect(decideWorkspace).toHaveBeenLastCalledWith('wsd-4', { choice: 'ignore', silenceMs: 60_000, note: 'not now' })
    expect(store.get(KV.workspace.stage1Templates)?.['wsd-4']).toBeUndefined()
    expect(box.superagents().filter(agent => agent.directory === canonical)).toHaveLength(1)
  })

  it('keeps Alice resident and never archives or matches her during activity scans, wakes, or promotions', async () => {
    const stateDir = directory('state')
    const canonicalState = canonicalWorkspacePath(stateDir)
    const live = directory('live')
    const { box, store, activity, decideWorkspace, roster } = service({ activity: {
      deviceId: 'local', archiveAfterMs: WORKSPACE_ARCHIVE_AFTER_MS, items: [
        { key: 'k-alice', deviceId: 'local', cwd: canonicalState, lastActivatedAt: '2025-01-01T00:00:00.000Z', archived: true },
        { key: 'k-live', deviceId: 'local', cwd: canonicalWorkspacePath(live), lastActivatedAt: '2026-12-11T00:00:00.000Z', archived: false },
      ],
    } })
    box.ensureAlice(stateDir)
    box.updateSuperagent('alice', { name: 'Alice Root' })
    box.addSuperagent(resident('live', live))
    // Seed a historical dirty archived entry for Alice in KV.
    store.set(KV.workspace.residency, { alice: { status: 'archived', updatedAt: '2025-01-01T00:00:00.000Z' } })

    await roster.refreshActivity()
    expect(activity).toHaveBeenCalledWith({
      residentCwds: [canonicalWorkspacePath(live)],
      archiveAfterMs: WORKSPACE_ARCHIVE_AFTER_MS,
    })
    const view = roster.list()
    expect(view.tree.root).toMatchObject({ id: 'alice', name: 'Alice Root', status: 'active', level: 0 })
    expect(view.active.map(row => row.id)).toEqual(['live'])
    expect(view.archived).toEqual([])
    expect(view.tree.archived).toEqual([])
    // `activateByAbsolutePath(stateDir)` and `promote(stateDir)` must never match Alice.
    expect(roster.activateByAbsolutePath(stateDir)).toBeUndefined()
    decideWorkspace.mockResolvedValueOnce(decision('promote', canonicalState))
    const promoted = await roster.decide('wsd-state', 'promote')
    expect(promoted.superagent?.id).not.toBe('alice')
  })

  it('warns when an event refresh fails and does not reject the caller', async () => {
    const { roster, warn, activity } = service()
    activity.mockRejectedValue(new Error('gateway down'))
    roster.noteWorkspaceEvent('workspace_decision', '{}')
    roster.noteWorkspaceEvent('snapshot', '{}')
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledTimes(1) })
    expect(warn.mock.calls[0]![0]).toContain('workspace_decision')
    expect(activity).toHaveBeenCalledTimes(1)
  })
})
