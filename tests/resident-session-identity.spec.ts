import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ALL_HANDS_ID,
  Engine,
  HUMAN_ID,
  MemoryRepositories,
  ROLE_TOOL_PRESETS,
  UserError,
  assertUniqueWorkspacePm,
  checkedParentSessionId,
  isRootSuperagent,
  sessionIdOfSuperagent,
  sessionWorkingDirectory,
  superagentResident,
  type Policy,
  type Superagent,
} from '../src/core/index.ts'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import { migrateTo15 } from '../src/app/migration.ts'
import { resolveSuperagentMemoryNamespace } from '../src/app/runtime.ts'
import { Sessions, specialistBoundarySummary } from '../src/app/sessions.ts'
import { defaultPrompts } from '../src/app/prompts.ts'
import { startRuntime } from './fixtures/host.ts'
import { KV } from '../src/kv.ts'

const policy = (): Policy => ({
  version: 'v1',
  paused: false,
  evalTimeoutMs: 60_000,
  gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true,
  admitsInferred: () => false,
})

function harness() {
  const repo = new MemoryRepositories()
  const engine = new Engine({
    repo,
    stateDir: '/state',
    scope: { scope: () => ({ listened: true, observed: false }) },
    policy,
    assessor: { request: vi.fn(), release: vi.fn() },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
  })
  return { repo, engine }
}

function errorCode(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(UserError)
    return (error as UserError).code
  }
  throw new Error('expected UserError')
}

let tempDir = ''
beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'resident-id-')) })
afterEach(() => { rmSync(tempDir, { recursive: true, force: true }) })

function seedSchema14(
  path: string,
  data: {
    superagents?: Array<Record<string, unknown>>
    teams?: Array<Record<string, unknown>>
    tasks?: Array<Record<string, unknown>>
    tickets?: Array<Record<string, unknown>>
    kv?: Record<string, unknown>
  },
): void {
  new Store(path).close()
  const db = new DatabaseSync(path)
  db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('schema', '14')
  for (const row of data.superagents ?? []) {
    db.prepare('INSERT INTO superagent VALUES (?,?)').run(String(row.id), JSON.stringify(row))
  }
  for (const row of data.teams ?? []) {
    db.prepare('INSERT INTO team VALUES (?,?)').run(String(row.id), JSON.stringify(row))
  }
  for (const row of data.tasks ?? []) {
    db.prepare('INSERT INTO team_task VALUES (?,?)').run(String(row.id), JSON.stringify(row))
  }
  for (const row of data.tickets ?? []) {
    db.prepare('INSERT INTO ticket VALUES (?,?)').run(String(row.id), JSON.stringify(row))
  }
  for (const [k, v] of Object.entries(data.kv ?? {})) {
    db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, JSON.stringify(v))
  }
  db.close()
}

describe('SQLite schema v15 migration (migrateTo15)', () => {
  it('rewrites all 9 legacy roles including alice and pm-1acp, rewrites all foreign keys, and is strictly idempotent', () => {
    const dbPath = join(tempDir, 'orchestrator.sqlite')
    const pm1acpSession = 'session-93c2c05b-acd8-4a18-bf53-bff94be41c1a'
    seedSchema14(dbPath, {
      superagents: [
        { id: 'me', name: 'You', role: 'human', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'alice', name: 'Alice', role: 'specialist', layer: 'pm', level: 0, builtin: true, createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'pm-dsh-superagent', name: 'PM Superagent', role: 'specialist', layer: 'pm', level: 1, directory: '/ws/dsh-superagent', createdAt: '2026-01-02T00:00:00.000Z' },
        { id: 'pm-1acp', name: 'PM 1ACP', role: 'specialist', layer: 'pm', level: 1, directory: '/ws/1acp', sessionId: pm1acpSession, createdAt: '2026-01-03T00:00:00.000Z' },
        { id: 'pm-web', name: 'PM Web', role: 'specialist', layer: 'pm', level: 1, directory: '/ws/web', createdAt: '2026-01-04T00:00:00.000Z' },
        { id: 'pm-mobile', name: 'PM Mobile', role: 'specialist', layer: 'pm', level: 1, directory: '/ws/mobile', createdAt: '2026-01-05T00:00:00.000Z' },
        { id: 'pm-ops', name: 'PM Ops', role: 'specialist', layer: 'pm', level: 1, directory: '/ws/ops', createdAt: '2026-01-06T00:00:00.000Z' },
        { id: 'pm-qa', name: 'PM QA', role: 'specialist', layer: 'specialist', level: 2, directory: '/ws/1acp', parentSessionId: 'pm-1acp', createdAt: '2026-01-07T00:00:00.000Z' },
        {
          id: 'sub-worker',
          name: 'Sub Worker',
          role: 'specialist',
          layer: 'specialist',
          level: 2,
          directory: '/ws/dsh-superagent',
          spawnedBy: { superagentId: 'pm-dsh-superagent', teamId: 'team-1' },
          createdAt: '2026-01-08T00:00:00.000Z',
        },
      ],
      teams: [
        {
          id: ALL_HANDS_ID,
          name: 'All-hands',
          kind: 'group',
          memberIds: ['alice', 'pm-dsh-superagent', 'pm-1acp', 'me'],
          leadId: 'alice',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'team-1',
          name: 'Core Team',
          kind: 'group',
          memberIds: ['pm-1acp', pm1acpSession, 'pm-dsh-superagent', 'sub-worker', 'me'],
          leadId: 'pm-1acp',
          createdAt: '2026-01-09T00:00:00.000Z',
        },
      ],
      tasks: [
        {
          id: 'task-1',
          teamId: 'team-1',
          assigneeId: 'pm-1acp',
          text: 'Ship v15',
          state: 'working',
          after: ['pm-dsh-superagent', 'alice'],
          outputs: [],
          createdAt: '2026-01-09T00:00:00.000Z',
        },
      ],
      tickets: [
        {
          id: 'ticket-1',
          title: 'Direct delegation',
          decisionId: 'd1',
          channels: [],
          assignments: [],
          inputs: [],
          undelivered: [],
          createdAt: '2026-01-09T00:00:00.000Z',
          updatedAt: '2026-01-09T00:00:00.000Z',
          origin: { triggerId: 'tr1', triggerIds: ['tr1'] },
          mandate: {
            strength: 'explicit',
            policyVersion: 'v1',
            actor: { source: 'team', id: 'alice' },
            scope: 'team',
            basis: {
              via: 'team',
              team: 'team-1',
              task: 'direct:pm-1acp',
              direct: true,
              delegator: 'pm-1acp',
              lead: { source: 'team', id: 'alice' },
            },
          },
          reviews: [{ id: 'rev-1', verdict: 'accepted', at: '2026-01-09T01:00:00.000Z', reviewer: 'pm-dsh-superagent' }],
        },
      ],
      kv: {
        [KV.workspace.residency]: {
          'pm-dsh-superagent': { status: 'active', updatedAt: '2026-01-10T00:00:00.000Z' },
          'pm-1acp': { status: 'archived', updatedAt: '2026-01-09T00:00:00.000Z' },
        },
        [KV.workspace.cards]: {
          'pm-1acp': { summary: '1ACP PM', currentFocus: 'migration', updatedAt: '2026-01-10T00:00:00.000Z' },
        },
        [KV.workspace.proposals]: [
          { id: 'prop-1', superagentId: 'pm-dsh-superagent', text: 'Template A', at: '2026-01-10T00:00:00.000Z' },
          { id: 'prop-2', superagentId: 'pm-1acp', text: 'Template B', at: '2026-01-10T00:00:00.000Z' },
        ],
      },
    })

    const store = new Store(dbPath)
    expect(SCHEMA_VERSION).toBe(15)
    expect(store.get(KV.store.schema)).toBe(15)

    // 1. superagent table
    const all = store.team.superagents.list()
    expect(all).toHaveLength(9)
    expect(store.team.superagents.get('me')).toMatchObject({ id: 'me', role: 'human' })
    expect(store.team.superagents.get('me')).not.toHaveProperty('resident')
    expect(store.team.superagents.get('me')).not.toHaveProperty('sessionId')

    expect(store.team.superagents.get('alice')).toBeUndefined()
    expect(store.team.superagents.get('superagent-alice')).toMatchObject({
      id: 'superagent-alice',
      sessionId: 'superagent-alice',
      legacyId: 'alice',
      isRoot: true,
      level: 0,
      resident: true,
    })

    expect(store.team.superagents.get('pm-dsh-superagent')).toBeUndefined()
    expect(store.team.superagents.get('superagent-pm-dsh-superagent')).toMatchObject({
      id: 'superagent-pm-dsh-superagent',
      sessionId: 'superagent-pm-dsh-superagent',
      legacyId: 'pm-dsh-superagent',
      resident: true,
    })

    expect(store.team.superagents.get('pm-1acp')).toBeUndefined()
    expect(store.team.superagents.get(pm1acpSession)).toMatchObject({
      id: pm1acpSession,
      sessionId: pm1acpSession,
      legacyId: 'pm-1acp',
      resident: true,
    })

    expect(store.team.superagents.get('superagent-pm-qa')).toMatchObject({
      legacyId: 'pm-qa',
      parentSessionId: pm1acpSession,
    })
    expect(store.team.superagents.get('superagent-sub-worker')).toMatchObject({
      legacyId: 'sub-worker',
      spawnedBy: { superagentId: 'superagent-pm-dsh-superagent', teamId: 'team-1' },
    })

    // 2. team table (deduplicated)
    expect(store.team.teams.get(ALL_HANDS_ID)).toMatchObject({
      leadId: 'superagent-alice',
      memberIds: ['superagent-alice', 'superagent-pm-dsh-superagent', pm1acpSession, 'me'],
    })
    expect(store.team.teams.get('team-1')).toMatchObject({
      leadId: pm1acpSession,
      memberIds: [pm1acpSession, 'superagent-pm-dsh-superagent', 'superagent-sub-worker', 'me'],
    })

    // 3. team_task table
    expect(store.team.tasks.get('task-1')).toMatchObject({
      assigneeId: pm1acpSession,
      after: ['superagent-pm-dsh-superagent', 'superagent-alice'],
    })

    // 4. ticket table
    expect(store.tickets.get('ticket-1')?.mandate.basis).toMatchObject({
      delegator: pm1acpSession,
      lead: { source: 'team', id: 'superagent-alice' },
      task: `direct:${pm1acpSession}`,
    })
    expect(store.tickets.get('ticket-1')?.reviews?.[0]?.reviewer).toBe('superagent-pm-dsh-superagent')

    // 5. KV workspace records
    expect(store.get(KV.workspace.residency)).toEqual({
      'superagent-pm-dsh-superagent': { status: 'active', updatedAt: '2026-01-10T00:00:00.000Z' },
      [pm1acpSession]: { status: 'archived', updatedAt: '2026-01-09T00:00:00.000Z' },
    })
    expect(store.get(KV.workspace.cards)).toEqual({
      [pm1acpSession]: { summary: '1ACP PM', currentFocus: 'migration', updatedAt: '2026-01-10T00:00:00.000Z' },
    })
    expect(store.get(KV.workspace.proposals)).toEqual([
      { id: 'prop-1', superagentId: 'superagent-pm-dsh-superagent', text: 'Template A', at: '2026-01-10T00:00:00.000Z' },
      { id: 'prop-2', superagentId: pm1acpSession, text: 'Template B', at: '2026-01-10T00:00:00.000Z' },
    ])

    // Strict idempotency: running migrateTo15 repeatedly produces identical state, and preserves resident: false.
    const snapshotBefore = {
      superagents: store.team.superagents.list(),
      teams: store.team.teams.list(),
      tasks: store.team.tasks.list('team-1'),
      tickets: store.tickets.list(),
      residency: store.get(KV.workspace.residency),
      cards: store.get(KV.workspace.cards),
      proposals: store.get(KV.workspace.proposals),
    }
    migrateTo15(store)
    migrateTo15(store)
    expect({
      superagents: store.team.superagents.list(),
      teams: store.team.teams.list(),
      tasks: store.team.tasks.list('team-1'),
      tickets: store.tickets.list(),
      residency: store.get(KV.workspace.residency),
      cards: store.get(KV.workspace.cards),
      proposals: store.get(KV.workspace.proposals),
    }).toEqual(snapshotBefore)

    // Preserves resident: false when already migrated
    const web = store.team.superagents.get('superagent-pm-web')!
    store.team.superagents.save({ ...web, resident: false })
    migrateTo15(store)
    expect(store.team.superagents.get('superagent-pm-web')?.resident).toBe(false)
    store.close()
  })

  it('handles chained primary-key renames without UNIQUE constraint collisions', () => {
    const dbPath = join(tempDir, 'chained.sqlite')
    seedSchema14(dbPath, {
      superagents: [
        { id: 'session-a', name: 'A', role: 'specialist', sessionId: 'session-b', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'session-b', name: 'B', role: 'specialist', sessionId: 'session-c', createdAt: '2026-01-02T00:00:00.000Z' },
      ],
    })
    const store = new Store(dbPath)
    expect(store.team.superagents.list().map(item => [item.id, item.legacyId])).toEqual([
      ['session-b', 'session-a'],
      ['session-c', 'session-b'],
    ])
    store.close()
  })
})

describe('workspace unique PM invariant & specialist coexistence', () => {
  it('allows at most one active non-archived non-root PM per canonical workspace and allows unlimited specialists', () => {
    const { engine } = harness()
    const repo = join(tempDir, 'project')
    const link = join(tempDir, 'project-link')
    mkdirSync(repo, { recursive: true })
    symlinkSync(repo, link)

    const pm1 = engine.addSuperagent({
      id: 'session-pm-1',
      sessionId: 'session-pm-1',
      name: 'PM 1',
      role: 'specialist',
      layer: 'pm',
      directory: repo,
      createdAt: '',
    })

    // Second active PM in the same canonical workspace (via symlink) is refused.
    expect(errorCode(() => engine.addSuperagent({
      id: 'session-pm-2',
      sessionId: 'session-pm-2',
      name: 'PM 2',
      role: 'specialist',
      layer: 'pm',
      directory: link,
      createdAt: '',
    }))).toBe('workspacePmExists')

    // Updating another PM's directory into the occupied workspace is refused.
    const pmOther = engine.addSuperagent({
      id: 'session-pm-other',
      sessionId: 'session-pm-other',
      name: 'Other PM',
      role: 'specialist',
      layer: 'pm',
      directory: join(tempDir, 'other'),
      createdAt: '',
    })
    expect(errorCode(() => engine.updateSuperagent(pmOther.id, { directory: `${repo}/` }))).toBe('workspacePmExists')

    // Updating the same PM itself succeeds.
    expect(engine.updateSuperagent(pm1.id, { name: 'PM 1 Renamed' }).name).toBe('PM 1 Renamed')

    // Multiple specialists in the exact same directory coexist freely.
    const dev = engine.addSuperagent({
      id: 'session-dev-1',
      sessionId: 'session-dev-1',
      name: 'Dev',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'developer',
      directory: repo,
      createdAt: '',
    })
    const arch = engine.addSuperagent({
      id: 'session-arch-1',
      sessionId: 'session-arch-1',
      name: 'Architect',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'architect',
      directory: link,
      createdAt: '',
    })
    const comp = engine.addSuperagent({
      id: 'session-comp-1',
      sessionId: 'session-comp-1',
      name: 'Companion',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'companion',
      directory: repo,
      createdAt: '',
    })
    expect([dev.layer, arch.layer, comp.layer]).toEqual(['specialist', 'specialist', 'specialist'])

    // Disabling or demoting the existing PM frees the workspace slot for a new PM.
    engine.updateSuperagent(pm1.id, { disabled: { at: '2026-02-01T00:00:00.000Z', by: 'me' } })
    const replacement = engine.addSuperagent({
      id: 'session-pm-new',
      sessionId: 'session-pm-new',
      name: 'Replacement PM',
      role: 'specialist',
      layer: 'pm',
      directory: repo,
      createdAt: '',
    })
    expect(replacement.id).toBe('session-pm-new')

    // Pure helper rejects conflict when active, ignores archived candidate.
    expect(() => assertUniqueWorkspacePm(
      { id: 'session-pm-3', name: 'PM 3', role: 'specialist', layer: 'pm', directory: repo, createdAt: '' },
      engine.superagents(),
    )).toThrow(UserError)
    expect(() => assertUniqueWorkspacePm(
      { id: 'session-pm-3', name: 'PM 3', role: 'specialist', layer: 'pm', status: 'archived', directory: repo, createdAt: '' },
      engine.superagents(),
    )).not.toThrow()
  })

  it('auto-syncs sessionCapabilities when demoting one of two legacy same-workspace PMs to specialist and blocks re-promotion', () => {
    const { repo, engine } = harness()
    const repoDir = join(tempDir, 'video-prod')
    mkdirSync(repoDir, { recursive: true })
    const caps = { pm: true, resident: true, homeCwd: repoDir }
    // Simulate two legacy PM rows pre-existing in the same workspace before unique-PM enforcement.
    repo.team.superagents.save({
      id: 'superagent-koubo-pm',
      sessionId: 'superagent-koubo-pm',
      name: 'Koubo PM',
      role: 'specialist',
      layer: 'pm',
      level: 1,
      directory: repoDir,
      sessionCapabilities: { ...caps },
      createdAt: '2026-01-01T00:00:00.000Z',
    })
    repo.team.superagents.save({
      id: 'superagent-koubo-video-prod',
      sessionId: 'superagent-koubo-video-prod',
      name: 'Koubo Video Prod',
      role: 'specialist',
      layer: 'pm',
      level: 1,
      directory: repoDir,
      sessionCapabilities: { ...caps },
      createdAt: '2026-01-02T00:00:00.000Z',
    })

    // Demoting one PM to specialist succeeds and syncs sessionCapabilities.pm to false.
    const demoted = engine.updateSuperagent('superagent-koubo-video-prod', {
      layer: 'specialist',
      roleKind: 'custom',
    })
    expect(demoted).toMatchObject({
      layer: 'specialist',
      roleKind: 'custom',
      sessionCapabilities: { pm: false, resident: true, homeCwd: repoDir },
    })

    // The remaining PM stays unique in the workspace; promoting the specialist back to PM is rejected with workspacePmExists.
    expect(engine.superagent('superagent-koubo-pm')?.layer).toBe('pm')
    expect(errorCode(() => engine.updateSuperagent('superagent-koubo-video-prod', { layer: 'pm' })))
      .toBe('workspacePmExists')
  })
})

describe('checkedParentSessionId & hierarchy write guards', () => {
  it('enforces root, self, active-resident target, and cycle checks across add and update', () => {
    const { engine } = harness()
    engine.ensureHuman()
    const alice = engine.ensureAlice('/state', 'session-root-alice')
    const pmA = engine.addSuperagent({
      id: 'session-a',
      sessionId: 'session-a',
      name: 'A',
      role: 'specialist',
      layer: 'pm',
      parentSessionId: alice.id,
      createdAt: '',
    })
    const specB = engine.addSuperagent({
      id: 'session-b',
      sessionId: 'session-b',
      name: 'B',
      role: 'specialist',
      layer: 'specialist',
      parentSessionId: pmA.id,
      createdAt: '',
    })
    const specC = engine.addSuperagent({
      id: 'session-c',
      sessionId: 'session-c',
      name: 'C',
      role: 'specialist',
      layer: 'specialist',
      parentSessionId: specB.id,
      createdAt: '',
    })
    const disabled = engine.addSuperagent({
      id: 'session-disabled',
      sessionId: 'session-disabled',
      name: 'Disabled',
      role: 'specialist',
      layer: 'specialist',
      disabled: { at: '2026-01-01T00:00:00.000Z', by: 'me' },
      createdAt: '',
    })
    const archived = engine.addSuperagent({
      id: 'session-archived',
      sessionId: 'session-archived',
      name: 'Archived',
      role: 'specialist',
      layer: 'specialist',
      status: 'archived',
      createdAt: '',
    })
    const demoted = engine.addSuperagent({
      id: 'session-demoted',
      sessionId: 'session-demoted',
      name: 'Demoted',
      role: 'specialist',
      layer: 'specialist',
      resident: false,
      createdAt: '',
    })

    // 1. Root cannot have a parent.
    expect(errorCode(() => engine.updateSuperagent(alice.id, { parentSessionId: pmA.id }))).toBe('rootCannotHaveParent')
    expect(errorCode(() => checkedParentSessionId(pmA.id, alice.id, engine.superagents()))).toBe('rootCannotHaveParent')

    // 2. Self-reference is refused.
    expect(errorCode(() => engine.updateSuperagent(pmA.id, { parentSessionId: pmA.id }))).toBe('invalidParentSelf')

    // 3. Missing, human, disabled, archived, or non-resident targets are refused.
    for (const invalidTarget of ['session-ghost', HUMAN_ID, disabled.id, archived.id, demoted.id, '   ']) {
      expect(errorCode(() => engine.updateSuperagent(specC.id, { parentSessionId: invalidTarget }))).toBe('invalidParentNotResident')
    }

    // 4. Direct and multi-hop cycles are refused.
    expect(errorCode(() => engine.updateSuperagent(specB.id, { parentSessionId: specC.id }))).toBe('parentCycleDetected')
    expect(errorCode(() => engine.updateSuperagent(pmA.id, { parentSessionId: specC.id }))).toBe('parentCycleDetected')

    // 5. Clearing parentSessionId with null succeeds and restores auto derivation.
    expect(engine.updateSuperagent(specC.id, { parentSessionId: null }).parentSessionId).toBeUndefined()
  })
})

describe('ensureAllHands, role presets, ensureAlice, and identity helpers', () => {
  it('skips joinAllHands: false members (including default companion) and respects explicit toggles', () => {
    const { engine } = harness()
    engine.ensureHuman()
    const alice = engine.ensureAlice('/state', 'session-root-1')
    const pm = engine.addSuperagent({
      id: 'session-pm-1',
      sessionId: 'session-pm-1',
      name: 'PM',
      role: 'specialist',
      layer: 'pm',
      createdAt: '',
    })
    const companion = engine.addSuperagent({
      id: 'session-comp-1',
      sessionId: 'session-comp-1',
      name: 'Companion',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'companion',
      createdAt: '',
    })
    expect(companion.joinAllHands).toBe(false)
    expect(engine.team(ALL_HANDS_ID)?.leadId).toBe(alice.id)
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toEqual([alice.id, HUMAN_ID, pm.id])

    // Opting companion in adds it to all-hands; opting out removes it.
    engine.updateSuperagent(companion.id, { joinAllHands: true })
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toContain(companion.id)
    engine.updateSuperagent(companion.id, { joinAllHands: false })
    expect(engine.team(ALL_HANDS_ID)?.memberIds).not.toContain(companion.id)

    // Demoting a resident removes it from all-hands; demoting Alice is protected.
    engine.updateSuperagent(pm.id, { resident: false })
    expect(engine.team(ALL_HANDS_ID)?.memberIds).not.toContain(pm.id)
    expect(errorCode(() => engine.updateSuperagent(alice.id, { resident: false }))).toBe('builtinProtected')

    // Companion tool preset matches the Phase 1 specification.
    expect(ROLE_TOOL_PRESETS.companion).toEqual({
      filesystem: 'read',
      shell: false,
      web: true,
      dispatch: false,
      specificTools: ['skill', 'telemetry_read', 'task_get', 'task_list', 'exemplar_capture'],
      writeFenceToWorkspace: true,
    })
  })

  it('finds migrated Alice via isRootSuperagent in ensureAlice and supports defaultRootSessionId on fresh deploy', () => {
    const { engine: fresh } = harness()
    const nativeAlice = fresh.ensureAlice('/state', 'session-fresh-alice')
    expect(nativeAlice).toMatchObject({
      id: 'session-fresh-alice',
      sessionId: 'session-fresh-alice',
      isRoot: true,
      level: 0,
      layer: 'pm',
      resident: true,
    })
    // Subsequent ensureAlice reuses the existing root without creating a duplicate.
    expect(fresh.ensureAlice('/state', 'session-other').id).toBe('session-fresh-alice')
    expect(fresh.superagents()).toHaveLength(1)

    // Migrated superagent-alice is recognized by isRootSuperagent and preserved in place.
    const { engine: migrated, repo } = harness()
    repo.team.superagents.save({
      id: 'superagent-alice',
      sessionId: 'superagent-alice',
      legacyId: 'alice',
      name: 'Alice Custom',
      role: 'specialist',
      layer: 'pm',
      level: 0,
      isRoot: true,
      resident: true,
      createdAt: '',
    })
    const kept = migrated.ensureAlice('/state', 'session-should-not-replace')
    expect(kept.id).toBe('superagent-alice')
    expect(kept.name).toBe('Alice Custom')
    expect(migrated.superagents()).toHaveLength(1)

    // Identity pure helpers
    expect(isRootSuperagent({ id: 'superagent-alice', role: 'specialist', legacyId: 'alice' })).toBe(true)
    expect(isRootSuperagent({ id: 'me', role: 'human', isRoot: true })).toBe(false)
    expect(superagentResident({ role: 'specialist' })).toBe(true)
    expect(superagentResident({ role: 'specialist', resident: false })).toBe(false)
    expect(superagentResident({ role: 'human' })).toBe(false)
    expect(sessionIdOfSuperagent({ id: 'session-123' })).toBe('session-123')
    expect(sessionIdOfSuperagent({ id: 'superagent-pm' })).toBe('superagent-pm')
    expect(sessionIdOfSuperagent({ id: 'pm' })).toBe('superagent-pm')
    expect(sessionIdOfSuperagent({ id: 'pm', sessionId: ' session-custom ' })).toBe('session-custom')
  })

  it('reuses legacyId role directory when present on disk and otherwise uses current sessionId', () => {
    const project = join(tempDir, 'repo')
    const legacyDir = join(project, '.1agents', 'roles', 'pm-dsh-superagent')
    mkdirSync(legacyDir, { recursive: true })

    const migrated: Superagent = {
      id: 'superagent-pm-dsh-superagent',
      sessionId: 'superagent-pm-dsh-superagent',
      legacyId: 'pm-dsh-superagent',
      name: 'PM',
      role: 'specialist',
      directory: project,
      createdAt: '',
    }
    expect(sessionWorkingDirectory(migrated, '/state')).toBe(legacyDir)

    const missingLegacy: Superagent = {
      ...migrated,
      id: 'session-new-uuid',
      sessionId: 'session-new-uuid',
      legacyId: 'nonexistent-slug',
    }
    expect(sessionWorkingDirectory(missingLegacy, '/state')).toBe(join(project, '.1agents', 'roles', 'session-new-uuid'))

    // Custom existsFn hook works without touching the filesystem.
    expect(sessionWorkingDirectory(missingLegacy, '/state', path => path.endsWith('/nonexistent-slug')))
      .toBe(join(project, '.1agents', 'roles', 'nonexistent-slug'))
    expect(errorCode(() => sessionWorkingDirectory({ ...migrated, legacyId: '../escape' }, '/state', () => true)))
      .toBe('invalidSuperagentId')
  })
})

describe('resolveSuperagentMemoryNamespace & specialist prompt boundary injection', () => {
  it('isolates native session-<uuid> residents, reuses existing legacyId vectors.db, and returns undefined for non-residents', () => {
    const { repo } = harness()
    const dataDir = join(tempDir, 'tdai-data')
    const pm1acpSession = 'session-93c2c05b-acd8-4a18-bf53-bff94be41c1a'

    // Existing legacy vectors.db only for `alice` (not for `pm-1acp`, per Open Question #2).
    mkdirSync(join(dataDir, 'agents', 'alice'), { recursive: true })
    writeFileSync(join(dataDir, 'agents', 'alice', 'vectors.db'), 'sqlite')

    repo.team.superagents.save({ id: 'me', name: 'You', role: 'human', createdAt: '' })
    repo.team.superagents.save({
      id: 'superagent-alice',
      sessionId: 'superagent-alice',
      legacyId: 'alice',
      name: 'Alice',
      role: 'specialist',
      layer: 'pm',
      isRoot: true,
      resident: true,
      createdAt: '',
    })
    repo.team.superagents.save({
      id: pm1acpSession,
      sessionId: pm1acpSession,
      legacyId: 'pm-1acp',
      name: 'PM 1ACP',
      role: 'specialist',
      layer: 'pm',
      resident: true,
      createdAt: '',
    })
    repo.team.superagents.save({
      id: 'session-comp-uuid',
      sessionId: 'session-comp-uuid',
      name: 'Companion',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'companion',
      resident: true,
      createdAt: '',
    })
    repo.team.superagents.save({
      id: 'superagent-demoted',
      sessionId: 'superagent-demoted',
      legacyId: 'demoted',
      name: 'Demoted',
      role: 'specialist',
      layer: 'specialist',
      resident: false,
      createdAt: '',
    })

    // 1. Migrated resident with existing `<dataDir>/agents/<legacyId>/vectors.db` reuses `agent:<legacyId>`.
    expect(resolveSuperagentMemoryNamespace(repo, 'superagent-alice', dataDir)).toBe('agent:alice')
    // Without dataDir, falls back to current id (`agent:superagent-alice`).
    expect(resolveSuperagentMemoryNamespace(repo, 'superagent-alice')).toBe('agent:superagent-alice')

    // 2. Native UUID resident `pm-1acp` without legacy `agents/pm-1acp/vectors.db` opens fresh `agent:session-93c2c05b-...`.
    expect(resolveSuperagentMemoryNamespace(repo, pm1acpSession, dataDir)).toBe(`agent:${pm1acpSession}`)

    // 3. Degraded `roleKind: 'companion'` resident gets its own isolated namespace.
    expect(resolveSuperagentMemoryNamespace(repo, 'session-comp-uuid', dataDir)).toBe('agent:session-comp-uuid')

    // 4. Demoted (`resident: false`), human, ordinary sessions, workers, Bob, and empty ids return undefined -> `_shared`.
    for (const nonResident of ['superagent-demoted', 'me', 'session-ordinary-uuid', 'worker-ticket-1', 'orchestrator-abc', '', '   ']) {
      expect(resolveSuperagentMemoryNamespace(repo, nonResident, dataDir)).toBeUndefined()
    }
  })

  it('injects dynamic specialist roleKind, directory, and effective tool boundary into dsh-superagent-policy (and omits for PMs)', async () => {
    const { repo } = harness()
    const ctx = new Context()
    const sections = new Map<string, (context: { signal?: AbortSignal }) => string>()
    const agents = new Map<string, unknown>()

    const makeAgent = (id: string, cwd: string) => {
      const agentCtx = new Context()
      agentCtx.reflect.provide('tools', {
        register: () => () => {},
        get: () => undefined,
        restrict: () => () => {},
        guard: () => () => {},
      })
      agentCtx.reflect.provide('systemPrompt', {
        section: (spec: { name: string; text: (context: { signal?: AbortSignal }) => string }) => {
          sections.set(`${id}:${spec.name}`, spec.text)
          return () => sections.delete(`${id}:${spec.name}`)
        },
      })
      const agent = {
        id,
        status: 'idle',
        ctx: agentCtx,
        session: { id, cwd, snapshotEvents: () => [] },
        cancel: () => {},
      }
      agents.set(id, agent)
      return agent
    }

    ctx.reflect.provide('agents', agents)
    ctx.reflect.provide('sessionController', {
      resolveAgent: async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } },
      create: async ({ sessionId }: { sessionId: string }) => { makeAgent(sessionId, tempDir); return { sessionId } },
      rename: async () => {},
    })
    ctx.reflect.provide('workspaceRegistry', { create: async (cwd: string) => ({ id: cwd }) })
    ctx.reflect.provide('permissionPresets', { set: () => {} })

    const project = join(tempDir, 'ws-alpha')
    mkdirSync(project, { recursive: true })
    repo.team.superagents.save({
      id: 'session-spec-arch',
      sessionId: 'session-spec-arch',
      name: 'Alpha Architect',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'architect',
      directory: project,
      toolPolicy: { filesystem: 'read', shell: false, web: true, dispatch: false, specificTools: ['lsp'], writeFenceToWorkspace: true },
      resident: true,
      createdAt: '',
    })
    repo.team.superagents.save({
      id: 'session-pm-alpha',
      sessionId: 'session-pm-alpha',
      name: 'Alpha PM',
      role: 'specialist',
      layer: 'pm',
      directory: project,
      resident: true,
      createdAt: '',
    })

    const sessions = new Sessions({
      context: ctx,
      workingDirectory: { get: () => tempDir, set: async (_a, p) => p },
      stateDir: tempDir,
      businessSessionId: () => 'session-pm-alpha',
      store: {
        settings: () => ({ eval: {}, executor: {} }) as never,
        team: repo.team,
        get: () => undefined,
        set: () => {},
        keys: () => [],
      },
      prompts: {
        current: () => ({ revision: 1, previousRevision: null, savedAt: '', source: 'defaults', config: defaultPrompts() }),
        version: () => ({ revision: 1, previousRevision: null, savedAt: '', source: 'defaults', config: defaultPrompts() }),
        compose: () => 'SHARED PROMPT',
        skills: () => [],
      },
      effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
      health: { set: () => {} } as never,
      masterId: 'orchestrator-test',
      lifetime: new AbortController().signal,
      closing: () => false,
      tools: () => [],
    })

    await sessions.ensure('session-spec-arch', tempDir, 'Alpha Architect', 'superagent')
    await sessions.ensure('session-pm-alpha', tempDir, 'Alpha PM', 'superagent')

    const specPrompt = sections.get('session-spec-arch:dsh-superagent-policy')?.({}) ?? ''
    expect(specPrompt).toContain('## Specialist Role & Tool Boundary')
    expect(specPrompt).toContain('Role kind: architect')
    expect(specPrompt).toContain(`Project workspace: ${project}`)
    expect(specPrompt).toContain('filesystem=read')
    expect(specPrompt).toContain('shell=disabled')
    expect(specPrompt).toContain('web=enabled')
    expect(specPrompt).toContain('Specific tools: lsp')
    expect(specPrompt).toContain('Write fence: enforced')

    // Updating toolPolicy dynamically reflects on the next prompt assembly without recreating the session.
    const existing = repo.team.superagents.get('session-spec-arch')!
    repo.team.superagents.save({
      ...existing,
      toolPolicy: { filesystem: 'read-write', shell: true, web: true, dispatch: false, writeFenceToWorkspace: false },
    })
    const updatedSpecPrompt = sections.get('session-spec-arch:dsh-superagent-policy')?.({}) ?? ''
    expect(updatedSpecPrompt).toContain('filesystem=read-write')
    expect(updatedSpecPrompt).toContain('shell=enabled')
    expect(updatedSpecPrompt).toContain('Write fence: disabled')

    // PM sessions do not get specialist boundary summary.
    const pmPrompt = sections.get('session-pm-alpha:dsh-superagent-policy')?.({}) ?? ''
    expect(pmPrompt).not.toContain('## Specialist Role & Tool Boundary')
    expect(specialistBoundarySummary(repo.team.superagents.get('session-pm-alpha')!)).toBe('')

    sessions.dispose()
  })

  it('registers read-only superagentMemory Cordis service on Runtime and unregisters it cleanly on stop()', async () => {
    const dataDir = join(tempDir, 'tdai-runtime')
    mkdirSync(join(dataDir, 'agents', 'legacy-pm'), { recursive: true })
    writeFileSync(join(dataDir, 'agents', 'legacy-pm', 'vectors.db'), 'sqlite')

    const host = await startRuntime()
    try {
      const service = host.ctx.get('superagentMemory')
      expect(service).toBeDefined()
      expect(typeof service?.resolveMemoryNamespace).toBe('function')

      // Alice (root resident) resolves to her isolated namespace; Bob (masterId) resolves to undefined.
      const alice = host.runtime.store.team.superagents.list().find(m => isRootSuperagent(m))!
      const aliceSession = host.runtime.businessSessionId()
      expect(service?.resolveMemoryNamespace(aliceSession, { dataDir })).toBe(`agent:${alice.id}`)
      expect(service?.resolveMemoryNamespace(host.runtime.masterId, { dataDir })).toBeUndefined()

      // Migrated legacyId with existing vectors.db reuses `agent:<legacyId>`.
      host.runtime.store.team.superagents.save({
        id: 'superagent-legacy-pm',
        sessionId: 'superagent-legacy-pm',
        legacyId: 'legacy-pm',
        name: 'Legacy PM',
        role: 'specialist',
        layer: 'pm',
        resident: true,
        createdAt: '',
      })
      expect(service?.resolveMemoryNamespace('superagent-legacy-pm', { dataDir })).toBe('agent:legacy-pm')

      // Native session-<uuid> resident without legacy vectors.db gets `agent:session-<uuid>`.
      const pm1acp = 'session-93c2c05b-acd8-4a18-bf53-bff94be41c1a'
      host.runtime.store.team.superagents.save({
        id: pm1acp,
        sessionId: pm1acp,
        legacyId: 'pm-1acp',
        name: 'PM 1ACP',
        role: 'specialist',
        layer: 'pm',
        resident: true,
        createdAt: '',
      })
      expect(service?.resolveMemoryNamespace(pm1acp, { dataDir })).toBe(`agent:${pm1acp}`)
    } finally {
      await host.stop()
    }
    expect(host.ctx.get('superagentMemory')).toBeUndefined()
  })
})
