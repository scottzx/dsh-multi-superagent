import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, buildWorkspaceTree, canonicalWorkspacePath, type Policy } from '../src/core/index.ts'
import { KV, type Key } from '../src/kv.ts'
import { birthCard, genesisFiles, sanitizeBirthJobs, stageSignalKind } from '../src/app/memory-consolidation.ts'
import { WorkspaceRosterService, type WorkspaceRosterHost } from '../src/app/workspace-roster.ts'

const roots: string[] = []
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }) })

describe('birth memory and stage signals', () => {
  it('keeps only compact birth jobs and does not overwrite an existing brief', () => {
    const jobs = sanitizeBirthJobs([
      { title: 'Ship the tree', traceId: 'trace-1', resultDigest: 'a'.repeat(64), artifacts: [{ name: 'notes.md', sha256: 'a'.repeat(64) }] },
      { title: 'secret', token: 'nope', traceId: 'trace-2', resultDigest: 'b'.repeat(64) },
      { title: 'x'.repeat(2000), traceId: 'trace-3', resultDigest: 'c'.repeat(64) },
    ])
    expect(jobs.map(job => job.traceId)).toEqual(['trace-1', 'trace-3'])
    expect(birthCard(jobs, '2026-12-13T00:00:00.000Z').summary.startsWith('Ship the tree')).toBe(true)
    const role = mkdtempSync(join(tmpdir(), 'genesis-'))
    roots.push(role)
    writeFileSync(join(role, 'AGENTS.md'), 'keep me\n')
    const planned = genesisFiles(role, jobs, existsSync)
    expect(planned.map(file => file.path.endsWith('AGENTS.md'))).not.toContain(true)
    expect(planned.some(file => file.path.endsWith('tdai-memory/genesis.md'))).toBe(true)
  })

  it('initializes missing genesis files on promote and applies stage signals without changing a template', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stage3-'))
    roots.push(root)
    const project = join(root, 'project')
    const role = join(root, 'role')
    mkdirSync(project)
    writeFileSync(join(project, 'README.md'), 'project readme\n')
    const repo = new MemoryRepositories()
    const box = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) },
      policy: (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }), revalidate: () => true, admitsInferred: () => false }),
      assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
      outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
    const saved = new Map<string, unknown>()
    const host: WorkspaceRosterHost = {
      engine: box, chiefHome: root, buildTree: buildWorkspaceTree, now: () => '2026-12-13T00:00:00.000Z',
      kv: { get: <V>(key: Key<V>) => saved.get(key) as V | undefined, set: <V>(key: Key<V>, value: V) => { saved.set(key, value) } },
      workbench: { activity: vi.fn(), decisions: vi.fn(), decideWorkspace: vi.fn(async () => ({ decisionId: 'wsd-1', deviceId: 'local', cwd: project, key: 'k', status: 'decided' as const, choice: 'promote' as const, createdAt: '2026-12-13T00:00:00.000Z', triggerJobIds: ['j1'] })) },
      birth: async () => [{ title: 'First job', traceId: 't1', resultDigest: 'd'.repeat(64), artifacts: [] }],
      roleDirectory: () => role,
    }
    const roster = new WorkspaceRosterService(host)
    const promoted = await roster.decide('wsd-1', 'promote')
    expect(promoted.superagent?.directory).toBe(canonicalWorkspacePath(project))
    expect(readFileSync(join(project, 'README.md'), 'utf8')).toBe('project readme\n')
    expect(existsSync(join(role, 'AGENTS.md'))).toBe(true)
    expect(roster.list().active[0]?.summary).toBe('First job')
    roster.noteWorkspaceEvent('task_health', JSON.stringify({ suggestion: 'revert-to-stage0', cwd: project, atomicTaskId: 'task-1', consecutiveFailures: 2, firstPass: 0 }))
    roster.noteWorkspaceEvent('task_health', JSON.stringify({ suggestion: 'downgrade-candidate', cwd: project, atomicTaskId: 'task-1', consecutiveFailures: 0, firstPass: 5 }))
    expect(roster.signals().map(signal => signal.kind).sort()).toEqual(['downgrade-candidate', 'revert-to-stage0'])
    roster.resolveSignal(roster.signals().find(signal => signal.kind === 'downgrade-candidate')!.id, 'confirm')
    expect(roster.signals().find(signal => signal.kind === 'downgrade-candidate')?.status).toBe('confirmed')
    const consolidated = roster.consolidate({ superagentId: promoted.superagent!.id, facts: ['Keep the gate', 'x'.repeat(400)], templateProposal: 'Script the stable step' })
    expect(consolidated.facts).toEqual(['Keep the gate'])
    expect(saved.get(KV.workspace.proposals)).toMatchObject([{ text: 'Script the stable step' }])
    expect(stageSignalKind('task_updated', { consecutiveFailures: 1 })).toBeUndefined()
  })
})
