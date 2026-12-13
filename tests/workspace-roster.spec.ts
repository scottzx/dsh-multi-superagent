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
    chiefHome: '/state', buildTree: buildWorkspaceTree, now: () => '2026-12-12T00:00:00.000Z',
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
})
