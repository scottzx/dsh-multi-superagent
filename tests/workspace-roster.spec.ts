import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildWorkspaceTree, type Superagent } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { WorkspaceRosterService } from '../src/app/workspace-roster.ts'
import type { WorkspaceActivityView, WorkspaceDecision, WorkbenchClient } from '../src/app/workbench-client.ts'

function harness(workbench: Partial<Pick<WorkbenchClient, 'activity' | 'decisions' | 'decideWorkspace'>>) {
  const values = new Map<string, unknown>()
  const residents = new Map<string, Superagent>()
  const mobile: Superagent = { id: 'mobile', name: 'Mobile', role: 'specialist', layer: 'specialist', level: 2,
    directory: '/workspace/packages/apps/mobile', status: 'active', createdAt: '2026-01-01T00:00:00.000Z' }
  residents.set(mobile.id, mobile)
  const roster = new WorkspaceRosterService({
    engine: { superagents: () => [...residents.values()], addSuperagent: superagent => { residents.set(superagent.id, superagent); return superagent } },
    kv: { get: key => values.get(key) as never, set: (key, value) => { values.set(key, value) } },
    workbench: workbench as Pick<WorkbenchClient, 'activity' | 'decisions' | 'decideWorkspace'>,
    rootHome: '/alice', buildTree: buildWorkspaceTree, now: () => '2026-12-12T00:00:00.000Z',
  })
  return { residents, values, roster }
}

describe('workspace roster', () => {
  it('archives from activity and wakes from a newer timestamp', async () => {
    const stale: WorkspaceActivityView = { deviceId: 'local', archiveAfterMs: 1000, items: [
      { key: 'k', deviceId: 'local', cwd: '/workspace/packages/apps/mobile', lastActivatedAt: null, archived: true },
    ] }
    const fresh = { ...stale, items: [{ ...stale.items[0]!, archived: false, lastActivatedAt: '2026-12-12T00:00:00.000Z' }] }
    const pending = [stale, fresh]
    const { values, roster } = harness({ activity: async () => pending.shift()! })
    await roster.refreshActivity()
    expect(values.get(KV.workspace.residency)).toMatchObject({ mobile: { status: 'archived' } })
    expect(roster.list().tree.root).toMatchObject({ id: 'alice', name: 'Alice', cwd: '/alice', level: 0 })
    expect(roster.list().tree.nodes.map(node => node.id)).not.toContain('mobile')
    await roster.refreshActivity()
    expect(values.get(KV.workspace.residency)).toMatchObject({ mobile: { status: 'active', updatedAt: '2026-12-12T00:00:00.000Z' } })
    expect(roster.list().active.map(row => row.id)).toContain('mobile')
  })

  it('wakes by absolute path and promotes or records the other choices', async () => {
    const { residents, values, roster } = harness({
      decideWorkspace: async (_id, input) => ({ decisionId: 'wsd-1', deviceId: 'local', cwd: input.choice === 'promote' ? '/workspace/new' : '/workspace/template',
        key: 'k', status: 'decided', choice: input.choice, createdAt: '2026-12-12T00:00:00.000Z', triggerJobIds: ['j1'] } satisfies WorkspaceDecision),
    })
    values.set(KV.workspace.residency, { mobile: { status: 'archived', updatedAt: '2026-01-01T00:00:00.000Z' } })
    expect(roster.activateByAbsolutePath('/workspace/packages/apps/mobile')?.id).toBe('mobile')
    expect(values.get(KV.workspace.residency)).toMatchObject({ mobile: { status: 'active', updatedAt: '2026-12-12T00:00:00.000Z' } })
    const promoted = await roster.decide('wsd-1', 'promote')
    expect(promoted.superagent).toMatchObject({ directory: '/workspace/new', layer: 'pm', sessionCapabilities: { pm: true, resident: true, homeCwd: '/workspace/new' } })
    expect(residents.has(promoted.superagent!.id)).toBe(true)
    const recorded = await roster.decide('wsd-2', 'stage1-template')
    expect(recorded.recorded).toBe(true)
    expect(values.get(KV.workspace.stage1Templates)).toMatchObject({ 'wsd-1': { cwd: '/workspace/template' } })
  })

  it('ignores historical archived residency for Alice and keeps her out of activity scans', async () => {
    const seenCwds: (readonly string[] | undefined)[] = []
    const { residents, values, roster } = harness({
      activity: async input => {
        seenCwds.push(input?.residentCwds)
        return {
          deviceId: 'local', archiveAfterMs: 1000, items: [
            { key: 'k-alice', deviceId: 'local', cwd: '/alice', lastActivatedAt: null, archived: true },
            { key: 'k-mobile', deviceId: 'local', cwd: '/workspace/packages/apps/mobile', lastActivatedAt: null, archived: false },
          ],
        }
      },
    })
    residents.set('alice', {
      id: 'alice', name: 'Alice', role: 'specialist', layer: 'pm', level: 0, builtin: true,
      sessionCapabilities: { pm: true, resident: true, homeCwd: '/alice' }, createdAt: '2026-01-01T00:00:00.000Z',
    })
    values.set(KV.workspace.residency, { alice: { status: 'archived', updatedAt: '2025-01-01T00:00:00.000Z' } })
    await roster.refreshActivity()
    expect(seenCwds).toEqual([['/workspace/packages/apps/mobile']])
    const view = roster.list()
    expect(view.tree.root).toMatchObject({ id: 'alice', name: 'Alice', status: 'active', level: 0 })
    expect(view.archived).toEqual([])
    expect(roster.activateByAbsolutePath('/alice')).toBeUndefined()
  })

  it('includes unbound residents, passes native rootId and hierarchy metadata to buildWorkspaceTree, and promotes a unique PM using createNativeSession even when specialists already occupy that cwd', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'dsh-roster-promote-'))
    const appDir = join(tmpRoot, 'app')
    try {
      const values = new Map<string, unknown>()
      const residents = new Map<string, Superagent>()
      residents.set('session-root-alice', {
        id: 'session-root-alice', sessionId: 'session-root-alice', name: 'Alice Root', role: 'specialist',
        isRoot: true, resident: true, layer: 'pm', level: 0, builtin: true,
        sessionCapabilities: { pm: true, resident: true, homeCwd: '/alice' }, createdAt: '2026-01-01T00:00:00.000Z',
      })
      residents.set('session-dev-1', {
        id: 'session-dev-1', sessionId: 'session-dev-1', name: 'Dev', role: 'specialist',
        resident: true, layer: 'specialist', roleKind: 'developer', level: 1,
        directory: appDir, createdAt: '2026-01-02T00:00:00.000Z',
      })
      residents.set('session-unbound-comp', {
        id: 'session-unbound-comp', sessionId: 'session-unbound-comp', name: 'Global Companion', role: 'specialist',
        resident: true, layer: 'specialist', roleKind: 'companion', level: 1,
        parentSessionId: 'session-missing-parent', createdAt: '2026-01-03T00:00:00.000Z',
      })
      residents.set('session-demoted', {
        id: 'session-demoted', sessionId: 'session-demoted', name: 'Demoted', role: 'specialist',
        resident: false, layer: 'specialist', directory: appDir, createdAt: '2026-01-04T00:00:00.000Z',
      })
      let minted = 0
      const roster = new WorkspaceRosterService({
        engine: {
          superagents: () => [...residents.values()],
          addSuperagent: superagent => { residents.set(superagent.id, superagent); return superagent },
        },
        kv: { get: key => values.get(key) as never, set: (key, value) => { values.set(key, value) } },
        workbench: {
          decideWorkspace: async () => ({
            decisionId: 'wsd-app', deviceId: 'local', cwd: appDir,
            key: 'k', status: 'decided', choice: 'promote', createdAt: '2026-12-12T00:00:00.000Z', triggerJobIds: ['j1'],
          } satisfies WorkspaceDecision),
        } as unknown as Pick<WorkbenchClient, 'activity' | 'decisions' | 'decideWorkspace'>,
        rootHome: '/alice',
        buildTree: buildWorkspaceTree,
        createNativeSession: async () => `session-native-pm-${++minted}`,
        now: () => '2026-12-12T00:00:00.000Z',
      })

      // Promote appDir even though session-dev-1 (specialist) already occupies it -> creates unique PM with logical sa-<uuid> id and native sessionId!
      const promoted = await roster.decide('wsd-app', 'promote')
      const pmId = promoted.superagent!.id
      expect(pmId).toMatch(/^sa-/)
      expect(promoted.superagent).toMatchObject({
        id: pmId,
        sessionId: 'session-native-pm-1',
        resident: true,
        layer: 'pm',
        directory: appDir,
      })

      // Calling promote again for appDir reuses the existing PM instead of minting a second one.
      const second = await roster.decide('wsd-app', 'promote')
      expect(second.superagent?.id).toBe(pmId)
      expect(minted).toBe(1)

      const view = roster.list()
      expect(view.tree.root).toMatchObject({ id: 'session-root-alice', name: 'Alice Root', parentSource: 'root' })
      expect(view.active.map(row => row.id)).not.toContain('session-demoted')
      // Specialist in same cwd attaches to the newly promoted PM.
      expect(view.active.find(row => row.id === 'session-dev-1')).toMatchObject({
        layer: 'specialist', roleKind: 'developer', parentId: pmId, parentSource: 'path',
      })
      // Unbound companion stays in the tree/active list and surfaces parentWarning after fallback to Alice root.
      expect(view.active.find(row => row.id === 'session-unbound-comp')).toMatchObject({
        cwd: '', layer: 'specialist', roleKind: 'companion', parentId: 'session-root-alice', parentSource: 'fallback',
        parentWarning: { code: 'parent-missing', requestedParentSessionId: 'session-missing-parent' },
      })

      // Orphan cleanup: if addSuperagent throws after minting, releaseSession and archiveSession both run.
      const failDir = join(tmpRoot, 'fail-app')
      const released: string[] = []
      const archived: string[] = []
      const failingRoster = new WorkspaceRosterService({
        engine: {
          superagents: () => [...residents.values()],
          addSuperagent: () => { throw new Error('roster write failed') },
        },
        kv: { get: key => values.get(key) as never, set: (key, value) => { values.set(key, value) } },
        workbench: {
          decideWorkspace: async () => ({
            decisionId: 'wsd-fail', deviceId: 'local', cwd: failDir,
            key: 'k-fail', status: 'decided', choice: 'promote', createdAt: '2026-12-12T00:00:00.000Z', triggerJobIds: ['j2'],
          } satisfies WorkspaceDecision),
        } as unknown as Pick<WorkbenchClient, 'activity' | 'decisions' | 'decideWorkspace'>,
        rootHome: '/alice',
        buildTree: buildWorkspaceTree,
        createNativeSession: async () => 'session-orphan-pm-1',
        releaseSession: (sessionId, opts) => { released.push(`${sessionId}:${String(opts?.keepInbox)}`) },
        archiveSession: async sessionId => { archived.push(sessionId); return true },
        now: () => '2026-12-12T00:00:00.000Z',
      })
      await expect(failingRoster.decide('wsd-fail', 'promote')).rejects.toThrow('roster write failed')
      expect(released).toEqual(['session-orphan-pm-1:false'])
      expect(archived).toEqual(['session-orphan-pm-1'])
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('keeps recently created/updated workspaces active when gateway reports lastActivatedAt: null and archived: true', async () => {
    const { residents, values, roster } = harness({
      activity: async () => ({
        deviceId: 'local', archiveAfterMs: 30 * 24 * 60 * 60 * 1000, items: [
          { key: 'k-recent', deviceId: 'local', cwd: '/workspace/recent', lastActivatedAt: null, archived: true },
        ],
      }),
    })
    residents.set('recent', {
      id: 'recent', name: 'Recent PM', role: 'specialist', layer: 'pm', level: 1,
      directory: '/workspace/recent', status: 'active', createdAt: '2026-12-01T00:00:00.000Z',
    })
    await roster.refreshActivity()
    expect(values.get(KV.workspace.residency)).toMatchObject({
      recent: { status: 'active', updatedAt: '2026-12-01T00:00:00.000Z' },
    })
    expect(roster.list().active.map(row => row.id)).toContain('recent')
    expect(roster.list().archived.map(row => row.id)).not.toContain('recent')
  })

  it('keeps a manually activated workspace active across subsequent refreshActivity returning archived: true', async () => {
    const { values, roster } = harness({
      activity: async () => ({
        deviceId: 'local', archiveAfterMs: 30 * 24 * 60 * 60 * 1000, items: [
          { key: 'k-mobile', deviceId: 'local', cwd: '/workspace/packages/apps/mobile', lastActivatedAt: null, archived: true },
        ],
      }),
    })
    values.set(KV.workspace.residency, { mobile: { status: 'archived', updatedAt: '2026-01-01T00:00:00.000Z' } })
    expect(roster.activateByAbsolutePath('/workspace/packages/apps/mobile')?.id).toBe('mobile')
    await roster.refreshActivity()
    expect(values.get(KV.workspace.residency)).toMatchObject({
      mobile: { status: 'active', updatedAt: '2026-12-12T00:00:00.000Z' },
    })
    expect(roster.list().active.map(row => row.id)).toContain('mobile')
    expect(roster.list().archived.map(row => row.id)).not.toContain('mobile')
  })

  it('self-heals a previously archived workspace whose updatedAt/createdAt is within archiveAfterMs', async () => {
    const { residents, values, roster } = harness({
      activity: async () => ({
        deviceId: 'local', archiveAfterMs: 30 * 24 * 60 * 60 * 1000, items: [
          { key: 'k-healed', deviceId: 'local', cwd: '/workspace/fde-pm', lastActivatedAt: null, archived: true },
        ],
      }),
    })
    residents.set('fde-pm', {
      id: 'fde-pm', name: 'FDE PM', role: 'specialist', layer: 'pm', level: 1,
      directory: '/workspace/fde-pm', status: 'archived',
      createdAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z',
    })
    values.set(KV.workspace.residency, { 'fde-pm': { status: 'archived', updatedAt: '2026-12-05T00:00:00.000Z' } })
    await roster.refreshActivity()
    expect(values.get(KV.workspace.residency)).toMatchObject({
      'fde-pm': { status: 'active', updatedAt: '2026-12-10T00:00:00.000Z' },
    })
    expect(roster.list().active.map(row => row.id)).toContain('fde-pm')
    expect(roster.list().archived.map(row => row.id)).not.toContain('fde-pm')
  })

  it('archives a truly stale workspace when all timestamps are older than archiveAfterMs', async () => {
    const { residents, values, roster } = harness({
      activity: async () => ({
        deviceId: 'local', archiveAfterMs: 30 * 24 * 60 * 60 * 1000, items: [
          { key: 'k-stale', deviceId: 'local', cwd: '/workspace/stale-pm', lastActivatedAt: '2026-10-01T00:00:00.000Z', archived: true },
        ],
      }),
    })
    residents.set('stale-pm', {
      id: 'stale-pm', name: 'Stale PM', role: 'specialist', layer: 'pm', level: 1,
      directory: '/workspace/stale-pm', status: 'active',
      createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-10-15T00:00:00.000Z',
    })
    await roster.refreshActivity()
    expect(values.get(KV.workspace.residency)).toMatchObject({
      'stale-pm': { status: 'archived', updatedAt: '2026-10-15T00:00:00.000Z' },
    })
    expect(roster.list().archived.map(row => row.id)).toContain('stale-pm')
    expect(roster.list().active.map(row => row.id)).not.toContain('stale-pm')
  })
})
