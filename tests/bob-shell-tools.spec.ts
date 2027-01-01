/**
 * Tests for Bob's shell-lifecycle tools (`lead_team_create_superagent` preset/model & pre-bind checks,
 * `lead_team_promote_session`, `lead_team_rotate_session`, `organization_promote_workspace` optional preset/model)
 * and `orchestrator_read` (`presets`, `sessions`, and `superagents.agentPreset`).
 */
import { existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Engine, MemoryRepositories, buildWorkspaceTree, type Assessor, type Executor, type Policy, type Superagent,
} from '../src/core/index.ts'
import { listPromotableSessions, listSelectablePresets, readResource, type MainResourceHost } from '../src/app/resources.ts'
import { sessionWorkingDirectory } from '../src/core/index.ts'
import { SUPERAGENT_PRESET } from '../src/app/sessions.ts'
import { leadTeamTools } from '../src/app/tools/superagent.ts'
import { WorkspaceRosterService } from '../src/app/workspace-roster.ts'
import type { WorkbenchClient, WorkspaceDecision } from '../src/app/workbench-client.ts'
import { resolveLocalWorkspaceBinding, type LocalWorkspaceEntry } from '../src/app/workspaces.ts'
import { KV } from '../src/kv.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { fakeWorkbench } from './fixtures/workbench.ts'

const policy = (): Policy => ({
  version: 'v1', paused: false, evalTimeoutMs: 60_000,
  gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false,
})

function engineHarness() {
  const repo = new MemoryRepositories()
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({
    repo,
    scope: { scope: () => ({ listened: true, observed: false }) },
    policy,
    assessor,
    executor,
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
  })
  return { repo, engine }
}

describe('lead_team_create_superagent preset, model, pre-flight, and pre-bind parity', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('validates preset/model, token fail-closed, and domain invariants BEFORE minting, and binds before commit with orphan cleanup', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'bob-create-unit-'))
    const projectDir = join(stateDir, 'proj-a')
    mkdirSync(projectDir, { recursive: true })
    dirs.push(stateDir)

    const { repo, engine } = engineHarness()
    const order: string[] = []
    const createNativeSession = vi.fn(async (_cwd: string | undefined, _title: string, _opts?: unknown) => {
      order.push('createNativeSession')
      return `session-minted-${createNativeSession.mock.calls.length}`
    })
    const bindSession = vi.fn(async () => { order.push('bindSession') })
    const releaseSession = vi.fn()
    const archiveSession = vi.fn(async () => true)
    const addSpy = vi.spyOn(engine, 'addSuperagent').mockImplementation(item => {
      order.push('addSuperagent')
      return Engine.prototype.addSuperagent.call(engine, item)
    })

    const makeCreate = (hasSuperAgentToken: boolean) => leadTeamTools({
      engine,
      store: { team: repo.team },
      rooms: { ensure: async team => team, postPerson: async () => { throw new Error('unused') } },
      leadId: 'bob',
      stateDir,
      hasSuperAgentToken,
      createNativeSession,
      bindSession,
      releaseSession,
      archiveSession,
    }).find(item => item.name === 'lead_team_create_superagent')!

    const createNoToken = makeCreate(false)
    // Reserved internal preset rejected before minting.
    await expect(createNoToken.execute(createNoToken.schema.parse({
      name: 'Bad Preset',
      agent_preset: 'dsh-superagent-router',
    }), new AbortController().signal)).rejects.toThrow(/Invalid|reserved|preset/i)
    // External ACP preset with model rejected before minting.
    await expect(createNoToken.execute(createNoToken.schema.parse({
      name: 'ACP With Model',
      agent_preset: 'oneagents-acp-agy2-pm',
      model: { provider: 'openai', model: 'gpt-5' },
    }), new AbortController().signal)).rejects.toThrow(/does not accept DSH model routing/)
    // External ACP preset without ONEAGENTS_SUPERAGENT_TOKEN fails closed 403 before minting.
    await expect(createNoToken.execute(createNoToken.schema.parse({
      name: 'ACP No Token',
      agent_preset: 'oneagents-acp-agy2-pm',
    }), new AbortController().signal)).rejects.toMatchObject({ status: 403, code: 'superagent_capability_auth_required' })
    // Invalid session_capabilities / mismatched layer rejected before minting.
    await expect(createNoToken.execute(createNoToken.schema.parse({
      name: 'Bad Caps',
      layer: 'specialist',
      session_capabilities: { pm: true, resident: true, homeCwd: projectDir },
    }), new AbortController().signal)).rejects.toThrow()
    expect(createNativeSession).not.toHaveBeenCalled()

    // Happy path with external ACP preset + token: mint -> bindSession -> addSuperagent.
    const createWithToken = makeCreate(true)
    const created = await createWithToken.execute(createWithToken.schema.parse({
      name: 'Alpha ACP PM',
      directory: projectDir,
      agent_preset: 'oneagents-acp-agy2-pm',
    }), new AbortController().signal) as { superagent: Superagent }
    expect(created.superagent).toMatchObject({
      name: 'Alpha ACP PM',
      sessionId: 'session-minted-1',
      agentPreset: 'oneagents-acp-agy2-pm',
      directory: projectDir,
    })
    expect(createNativeSession).toHaveBeenCalledWith(expect.any(String), 'Alpha ACP PM', { agentPreset: 'oneagents-acp-agy2-pm' })
    expect(order).toEqual(['createNativeSession', 'bindSession', 'addSuperagent'])

    // Duplicate workspace PM rejected in pre-flight BEFORE minting a second session!
    const callsBeforeDup = createNativeSession.mock.calls.length
    await expect(createWithToken.execute(createWithToken.schema.parse({
      name: 'Duplicate Alpha PM',
      directory: projectDir,
    }), new AbortController().signal)).rejects.toThrow()
    expect(createNativeSession).toHaveBeenCalledTimes(callsBeforeDup)

    // Pre-bind failure triggers orphan release + archive and does not persist roster row.
    bindSession.mockRejectedValueOnce(new Error('workbench bind failed'))
    const countBefore = repo.team.superagents.list().length
    await expect(createWithToken.execute(createWithToken.schema.parse({
      name: 'Bind Fail PM',
    }), new AbortController().signal)).rejects.toThrow('workbench bind failed')
    expect(releaseSession).toHaveBeenCalledWith('session-minted-2', { keepInbox: false })
    expect(archiveSession).toHaveBeenCalledWith('session-minted-2')
    expect(repo.team.superagents.list()).toHaveLength(countBefore)

    // Explicit session_capabilities without roleKind/roleId declares AND persists unified roleKind & roleId immediately.
    bindSession.mockClear()
    const specialistDir = join(stateDir, 'proj-spec')
    mkdirSync(specialistDir, { recursive: true })
    const specCreated = await createWithToken.execute(createWithToken.schema.parse({
      name: 'Explicit Cap Specialist',
      layer: 'specialist',
      directory: specialistDir,
      session_capabilities: { pm: false, resident: true, homeCwd: specialistDir },
    }), new AbortController().signal) as { superagent: Superagent }
    const expectedSpecCaps = {
      pm: false, resident: true, homeCwd: specialistDir, roleKind: 'specialist' as const, roleId: specCreated.superagent.id,
    }
    expect(bindSession).toHaveBeenCalledWith(specCreated.superagent.sessionId, expectedSpecCaps)
    expect(specCreated.superagent.sessionCapabilities).toEqual(expectedSpecCaps)
    expect(repo.team.superagents.get(specCreated.superagent.id)?.sessionCapabilities).toEqual(expectedSpecCaps)
    // Because roleKind/roleId are already frozen locally, trying to overwrite roleId via update fails immediately.
    const updateTool = leadTeamTools({
      engine,
      store: { team: repo.team },
      rooms: { ensure: async team => team, postPerson: async () => { throw new Error('unused') } },
      leadId: 'bob',
    }).find(item => item.name === 'lead_team_update_superagent')!
    await expect(updateTool.execute(updateTool.schema.parse({
      id: specCreated.superagent.id,
      session_capabilities: { pm: false, resident: true, homeCwd: specialistDir, roleKind: 'specialist', roleId: 'other-id' },
    }), new AbortController().signal)).rejects.toMatchObject({ code: 'sessionCapabilitiesFrozen' })

    // Even without host.stateDir, explicit session_capabilities declares AND persists unified roleKind & roleId.
    const bindWithoutState = vi.fn(async () => {})
    const createNoStateDir = leadTeamTools({
      engine,
      store: { team: repo.team },
      rooms: { ensure: async team => team, postPerson: async () => { throw new Error('unused') } },
      leadId: 'bob',
      hasSuperAgentToken: true,
      createNativeSession: vi.fn(async () => 'session-no-statedir-1'),
      bindSession: bindWithoutState,
    }).find(item => item.name === 'lead_team_create_superagent')!
    const customDir = join(stateDir, 'proj-nostate')
    mkdirSync(customDir, { recursive: true })
    const noStateCreated = await createNoStateDir.execute(createNoStateDir.schema.parse({
      name: 'No StateDir Specialist',
      layer: 'specialist',
      directory: customDir,
      session_capabilities: { pm: false, resident: true, homeCwd: customDir },
    }), new AbortController().signal) as { superagent: Superagent }
    const expectedNoStateCaps = {
      pm: false, resident: true, homeCwd: customDir, roleKind: 'specialist' as const, roleId: noStateCreated.superagent.id,
    }
    expect(bindWithoutState).toHaveBeenCalledWith('session-no-statedir-1', expectedNoStateCaps)
    expect(noStateCreated.superagent.sessionCapabilities).toEqual(expectedNoStateCaps)

    // NIT-4: lead_team_promote_session merge conflict rejects with 400 PROMOTE_MERGE_FIELD_CONFLICT before calling host.promote.
    const promoteSpy = vi.fn()
    const promoteTool = leadTeamTools({
      engine,
      store: { team: repo.team },
      rooms: { ensure: async team => team, postPerson: async () => { throw new Error('unused') } },
      leadId: 'bob',
      promote: promoteSpy,
    }).find(item => item.name === 'lead_team_promote_session')!
    await expect(promoteTool.execute(promoteTool.schema.parse({
      source_session_id: 'session-ordinary-1',
      target_superagent_id: specCreated.superagent.id,
      name: 'Conflicting Name',
      agent_preset: SUPERAGENT_PRESET,
    }), new AbortController().signal)).rejects.toMatchObject({
      status: 400,
      code: 'PROMOTE_MERGE_FIELD_CONFLICT',
    })
    expect(promoteSpy).not.toHaveBeenCalled()
    addSpy.mockRestore()
  })
})

describe('WorkspaceRosterService optional preset/model support', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('validates preset/model before decideWorkspace, mints and pre-binds with preset, and refuses changing preset on an existing PM', async () => {
    const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'ws-preset-')))
    const repoDir = join(tmpRoot, 'repo-x')
    mkdirSync(repoDir, { recursive: true })
    dirs.push(tmpRoot)

    const values = new Map<string, unknown>()
    const residents = new Map<string, Superagent>()
    const decideWorkspace = vi.fn(async (_id: string, input: { choice: WorkspaceDecision['choice'] }) => ({
      decisionId: 'wsd-x', deviceId: 'local', cwd: repoDir, key: 'k',
      status: 'decided' as const, choice: input.choice, createdAt: '2026-12-26T00:00:00.000Z', triggerJobIds: ['j1'],
    }))
    const createNativeSession = vi.fn(async () => 'session-ws-pm-1')
    const bindSession = vi.fn(async () => {})
    const releaseSession = vi.fn()
    const archiveSession = vi.fn(async () => true)

    const makeRoster = (hasSuperAgentToken: boolean) => new WorkspaceRosterService({
      engine: {
        superagents: () => [...residents.values()],
        addSuperagent: superagent => { residents.set(superagent.id, superagent); return superagent },
      },
      kv: { get: key => values.get(key) as never, set: (key, value) => { values.set(key, value) } },
      workbench: { decideWorkspace } as unknown as Pick<WorkbenchClient, 'activity' | 'decisions' | 'decideWorkspace'>,
      rootHome: '/alice',
      buildTree: buildWorkspaceTree,
      hasSuperAgentToken,
      createNativeSession,
      bindSession,
      releaseSession,
      archiveSession,
      now: () => '2026-12-26T00:00:00.000Z',
    })

    // Pre-flight failures happen BEFORE decideWorkspace is called.
    const noTokenRoster = makeRoster(false)
    await expect(noTokenRoster.decide('wsd-x', 'promote', undefined, undefined, { agentPreset: 'dsh-superagent-worker' }))
      .rejects.toMatchObject({ status: 400, code: 'INVALID_AGENT_PRESET' })
    await expect(noTokenRoster.decide('wsd-x', 'promote', undefined, undefined, {
      agentPreset: 'oneagents-acp-agy2-pm',
      model: { provider: 'openai', model: 'gpt-5' },
    })).rejects.toMatchObject({ status: 400, code: 'MODEL_NOT_ALLOWED_FOR_ACP_PRESET' })
    await expect(noTokenRoster.decide('wsd-x', 'promote', undefined, undefined, { agentPreset: 'oneagents-acp-agy2-pm' }))
      .rejects.toMatchObject({ status: 403, code: 'superagent_capability_auth_required' })
    await expect(noTokenRoster.decide('wsd-x', 'ignore', 60_000, undefined, { agentPreset: SUPERAGENT_PRESET }))
      .rejects.toThrow(/only valid with choice=promote/)
    expect(decideWorkspace).not.toHaveBeenCalled()

    // Bind failure cleans up orphan session.
    const roster = makeRoster(true)
    bindSession.mockRejectedValueOnce(new Error('bind boom'))
    await expect(roster.decide('wsd-x', 'promote', undefined, undefined, { agentPreset: 'oneagents-acp-agy2-pm' }))
      .rejects.toThrow('bind boom')
    expect(releaseSession).toHaveBeenCalledWith('session-ws-pm-1', { keepInbox: false })
    expect(archiveSession).toHaveBeenCalledWith('session-ws-pm-1')
    expect(residents.size).toBe(0)

    // Happy path with external ACP preset.
    const promoted = await roster.decide('wsd-x', 'promote', undefined, undefined, { agentPreset: 'oneagents-acp-agy2-pm' })
    expect(promoted.superagent).toMatchObject({
      sessionId: 'session-ws-pm-1',
      agentPreset: 'oneagents-acp-agy2-pm',
      directory: repoDir,
    })
    expect(createNativeSession).toHaveBeenLastCalledWith(repoDir, 'repo-x', { agentPreset: 'oneagents-acp-agy2-pm' })
    expect(bindSession).toHaveBeenLastCalledWith('session-ws-pm-1', {
      pm: true, resident: true, homeCwd: repoDir, roleKind: 'pm', roleId: promoted.superagent!.id,
    })

    // Re-promoting with same effective preset wakes cleanly; changing preset or passing model fails pointing to rotate.
    const woke = await roster.decide('wsd-x', 'promote', undefined, undefined, { agentPreset: 'oneagents-acp-agy2-pm' })
    expect(woke.superagent?.id).toBe(promoted.superagent?.id)
    await expect(roster.decide('wsd-x', 'promote', undefined, undefined, { agentPreset: SUPERAGENT_PRESET }))
      .rejects.toMatchObject({ status: 400, code: 'PRESET_CHANGE_REQUIRES_ROTATE' })
  })

  it('pre-flights existing PM preset conflicts BEFORE decideWorkspace, ignores disabled PMs, serializes concurrent promotes, and avoids empty sa-<uuid> roleDir on native fallback', async () => {
    const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), 'ws-should1-')))
    const repoConflict = join(tmpRoot, 'repo-conflict')
    const repoDisabled = join(tmpRoot, 'repo-disabled')
    const repoFallback = join(tmpRoot, 'repo-fallback')
    mkdirSync(repoConflict, { recursive: true })
    mkdirSync(repoDisabled, { recursive: true })
    mkdirSync(repoFallback, { recursive: true })
    dirs.push(tmpRoot)

    const values = new Map<string, unknown>()
    const residents = new Map<string, Superagent>([
      ['sa-existing', {
        id: 'sa-existing', sessionId: 'session-existing', name: 'Existing PM', role: 'specialist',
        resident: true, layer: 'pm', level: 1, directory: repoConflict, agentPreset: 'oneagents-acp-agy2-pm',
        createdAt: '2026-12-25T00:00:00.000Z',
      }],
      ['sa-disabled', {
        id: 'sa-disabled', sessionId: 'session-disabled', name: 'Disabled PM', role: 'specialist',
        resident: true, layer: 'pm', level: 1, directory: repoDisabled, agentPreset: 'oneagents-acp-agy2-pm',
        disabled: { at: '2026-12-25T00:00:00.000Z', by: 'bob' },
        createdAt: '2026-12-25T00:00:00.000Z',
      }],
    ])

    const decideWorkspace = vi.fn(async (id: string, input: { choice: WorkspaceDecision['choice'] }) => ({
      decisionId: id, deviceId: 'local',
      cwd: id === 'wsd-conflict' ? repoConflict : id === 'wsd-disabled' ? repoDisabled : repoFallback,
      key: `k-${id}`, status: 'decided' as const, choice: input.choice,
      createdAt: '2026-12-26T00:00:00.000Z', triggerJobIds: ['j1'],
    }))
    const decisions = vi.fn(async () => ({
      decisions: [
        { decisionId: 'wsd-conflict', deviceId: 'local', cwd: repoConflict, key: 'k-conflict', status: 'pending' as const, createdAt: '2026-12-26T00:00:00.000Z', triggerJobIds: ['j1'] },
        { decisionId: 'wsd-disabled', deviceId: 'local', cwd: repoDisabled, key: 'k-disabled', status: 'pending' as const, createdAt: '2026-12-26T00:00:00.000Z', triggerJobIds: ['j2'] },
      ],
    }))

    let releaseMint!: () => void
    const mintGate = new Promise<void>(resolve => { releaseMint = resolve })
    let mintStarted!: () => void
    const mintStartedReady = new Promise<void>(resolve => { mintStarted = resolve })
    const createNativeSession = vi.fn(async (cwd: string) => {
      if (cwd.startsWith(repoFallback)) return undefined
      mintStarted()
      await mintGate
      return 'session-new-disabled-replacement'
    })
    const createdRoleDirs: string[] = []
    const roster = new WorkspaceRosterService({
      engine: {
        superagents: () => [...residents.values()],
        addSuperagent: superagent => { residents.set(superagent.id, superagent); return superagent },
      },
      kv: { get: key => values.get(key) as never, set: (key, value) => { values.set(key, value) } },
      workbench: { decisions, decideWorkspace } as unknown as Pick<WorkbenchClient, 'activity' | 'decisions' | 'decideWorkspace'>,
      rootHome: '/alice',
      buildTree: buildWorkspaceTree,
      hasSuperAgentToken: true,
      createNativeSession,
      roleDirectory: superagent => {
        const dir = join(superagent.directory ?? tmpRoot, '.1agents', 'roles', superagent.id)
        createdRoleDirs.push(dir)
        return dir
      },
      now: () => '2026-12-26T00:00:00.000Z',
    })

    // 1. Conflicting preset on active PM rejects BEFORE workbench.decideWorkspace is called!
    await expect(roster.decide('wsd-conflict', 'promote', undefined, undefined, { agentPreset: SUPERAGENT_PRESET }))
      .rejects.toMatchObject({ status: 400, code: 'PRESET_CHANGE_REQUIRES_ROTATE' })
    expect(decideWorkspace).not.toHaveBeenCalled()

    // 2. Disabled PM at repoDisabled does NOT block promoting a fresh PM, and concurrent promote on same cwd hits lock (409).
    const firstPromote = roster.decide('wsd-disabled', 'promote', undefined, undefined, { agentPreset: SUPERAGENT_PRESET })
    await mintStartedReady
    await expect(roster.decide('wsd-disabled', 'promote', undefined, undefined, { agentPreset: SUPERAGENT_PRESET }))
      .rejects.toMatchObject({ status: 409, code: 'WORKSPACE_PROMOTE_IN_PROGRESS' })
    releaseMint()
    const createdReplacement = await firstPromote
    expect(createdReplacement.superagent?.id).not.toBe('sa-disabled')
    expect(createdReplacement.superagent?.agentPreset).toBe(SUPERAGENT_PRESET)

    // 3. NIT-2: when createNativeSession returns undefined and falls back to stableWorkspaceRoleId, no empty sa-<uuid> roleDir remains.
    createdRoleDirs.length = 0
    const fallbackResult = await roster.decide('wsd-fallback', 'promote')
    expect(fallbackResult.superagent?.id).toBe('repo-fallback')
    const orphanSaDir = createdRoleDirs.find(dir => /\/sa-[0-9a-f-]{36}$/i.test(dir))
    expect(orphanSaDir).toBeDefined()
    expect(existsSync(orphanSaDir!)).toBe(false)
  })
})

describe('Pure orchestrator_read presets & sessions helpers', () => {
  it('filters reserved/broken presets, sorts missing order last (Infinity), exposes available/requires_superagent_token without leaking secret, and falls back when absent', async () => {
    expect(await listSelectablePresets(undefined)).toEqual([{
      id: SUPERAGENT_PRESET,
      name: 'SA · 业务主理',
      kind: 'dsh',
      allows_model: true,
      available: true,
      default: true,
    }])

    const fakeCtx = {
      get: (name: string) => name === 'agentPresets' ? {
        list: async () => [
          { id: 'dsh-superagent-router', name: 'Router', order: 1 },
          { id: 'dsh-superagent-worker', name: 'Worker', order: 2 },
          { id: 'dsh-superagent-person', name: 'Person', order: 3 },
          { id: 'broken-preset', name: 'Broken', order: 4, broken: 'failed to load' },
          { id: 'unordered-dsh', name: 'Unordered DSH' },
          { id: 'oneagents-acp-agy2-pm', name: 'AGY2 PM', description: 'ACP PM shell', order: 20 },
          { id: SUPERAGENT_PRESET, name: 'SA · 业务主理', order: 10 },
          { id: 'standard', name: 'Standard', order: 5 },
        ],
      } : undefined,
    } as never
    expect(await listSelectablePresets(fakeCtx, { hasSuperAgentToken: false })).toEqual([
      { id: 'standard', name: 'Standard', kind: 'dsh', allows_model: true, available: true },
      { id: SUPERAGENT_PRESET, name: 'SA · 业务主理', kind: 'dsh', allows_model: true, available: true, default: true },
      { id: 'oneagents-acp-agy2-pm', name: 'AGY2 PM', description: 'ACP PM shell', kind: 'acp', allows_model: false, available: false, requires_superagent_token: true },
      { id: 'unordered-dsh', name: 'Unordered DSH', kind: 'dsh', allows_model: true, available: true },
    ])
    expect(await listSelectablePresets(fakeCtx, { hasSuperAgentToken: true })).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'oneagents-acp-agy2-pm', available: true, requires_superagent_token: true }),
    ]))
  })

  it('lists promotable sessions while excluding internal, subagent, archived, forwarded, demoted, history, residual role-dir/reserved-preset shells, and never leaks internal workspace_id when localWorkspaces is empty', async () => {
    const { repo, engine } = engineHarness()
    engine.addSuperagent({
      id: 'pm-1', sessionId: 'session-resident-1', name: 'PM One', role: 'specialist', resident: true,
      sessionHistory: [{ sessionId: 'session-history-old', startedAt: '2026-12-20T00:00:00.000Z', rotatedAt: '2026-12-21T00:00:00.000Z' }],
      createdAt: '',
    })
    engine.addSuperagent({ id: 'pm-demoted', sessionId: 'session-demoted-1', name: 'Demoted', role: 'specialist', resident: false, createdAt: '' })
    const forwards = { 'session-forwarded-1': { targetSessionId: 'session-resident-1', targetSuperagentId: 'pm-1', promotedAt: '2026-12-25T00:00:00.000Z' } }

    const fakeCtx = {
      workspaceRegistry: {
        archivedSessionIds: ['session-archived-1'],
        list: () => [
          { id: 'ws-state', path: '/state', sessionIds: ['session-chat-in-state'] },
          { id: 'ws-alpha', path: '/repos/alpha', sessionIds: ['session-chat-1'] },
        ],
      },
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'orchestrator-main', updatedAt: 9000, running: false, cwd: '/state' },
            { sessionId: 'person-seat-1', updatedAt: 8900, running: false, cwd: '/state' },
            { sessionId: 'worker-t1', updatedAt: 8800, running: false, cwd: '/repos/alpha' },
            { sessionId: 'superagent-companion-c1', updatedAt: 8700, running: false, cwd: '/repos/alpha' },
            { sessionId: 'superagent-orphan-legacy', updatedAt: 8650, running: false, cwd: '/repos/alpha' },
            { sessionId: 'session-sub-1', updatedAt: 8600, running: false, origin: 'subagent', cwd: '/repos/alpha' },
            { sessionId: 'session-side-1', updatedAt: 8500, running: false, origin: 'side', cwd: '/repos/alpha' },
            { sessionId: 'session-archived-1', updatedAt: 8400, running: false, cwd: '/repos/alpha' },
            { sessionId: 'session-forwarded-1', updatedAt: 8300, running: false, cwd: '/repos/alpha' },
            { sessionId: 'session-resident-1', updatedAt: 8200, running: true, cwd: '/repos/alpha' },
            { sessionId: 'session-demoted-1', updatedAt: 8150, running: false, cwd: '/repos/beta' },
            { sessionId: 'session-history-old', updatedAt: 8120, running: false, cwd: '/repos/alpha' },
            { sessionId: 'session-role-dir', updatedAt: 8110, running: false, cwd: '/repos/alpha/.1agents/roles/sa-old' },
            { sessionId: 'session-reserved-preset', updatedAt: 8100, running: false, cwd: '/repos/alpha', projections: { values: { agentPreset: 'dsh-superagent-router' } } },
            {
              sessionId: 'session-chat-1', updatedAt: Date.parse('2026-12-26T10:00:00.000Z'), running: false,
              cwd: '/repos/alpha', projections: { values: { title: 'Billing design', agentPreset: 'standard' } },
            },
            {
              sessionId: 'session-chat-in-state', updatedAt: Date.parse('2026-12-26T09:00:00.000Z'), running: false,
              cwd: '/state',
            },
          ],
        }),
      },
    } as never

    const rows = await listPromotableSessions({
      context: fakeCtx,
      store: { team: repo.team, get: (() => forwards) as never },
      masterId: 'orchestrator-main',
      personSeatSessionId: 'person-seat-1',
      localWorkspaces: [{ id: 'ws-alpha', title: 'Alpha', path: '/repos/alpha' }],
    })
    expect(rows).toEqual([
      {
        session_id: 'session-chat-1',
        title: 'Billing design',
        cwd: '/repos/alpha',
        workspace_id: 'ws-alpha',
        agent_preset: 'standard',
        running: false,
        updated_at: '2026-12-26T10:00:00.000Z',
      },
      {
        session_id: 'session-chat-in-state',
        cwd: '/state',
        running: false,
        updated_at: '2026-12-26T09:00:00.000Z',
      },
    ])

    // SHOULD-2: empty localWorkspaces whitelist ([]) still blocks leaking ws-state / ws-alpha!
    const emptyWhitelistRows = await listPromotableSessions({
      context: fakeCtx,
      store: { team: repo.team, get: (() => forwards) as never },
      masterId: 'orchestrator-main',
      personSeatSessionId: 'person-seat-1',
      localWorkspaces: [],
    })
    expect(emptyWhitelistRows.find(row => row.session_id === 'session-chat-in-state')).not.toHaveProperty('workspace_id')
    expect(emptyWhitelistRows.find(row => row.session_id === 'session-chat-1')).not.toHaveProperty('workspace_id')

    // SHOULD-2: resolveLocalWorkspaceBinding rejects internal stateDir and .1agents/roles/* workspaceIds.
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'ws-bind-fence-')))
    const stateDir = join(tmp, 'state')
    const roleDir = join(tmp, 'proj', '.1agents', 'roles', 'sa-1')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(roleDir, { recursive: true })
    try {
      const reg = {
        list: () => [
          { id: 'ws-state', path: stateDir },
          { id: 'ws-role', path: roleDir },
        ],
        get: (id: string) => id === 'ws-state' ? { id: 'ws-state', path: stateDir }
          : id === 'ws-role' ? { id: 'ws-role', path: roleDir } : undefined,
      }
      expect(() => resolveLocalWorkspaceBinding(reg as never, stateDir, { workspaceId: 'ws-state' }))
        .toThrow(/internal directory/i)
      expect(() => resolveLocalWorkspaceBinding(reg as never, stateDir, { workspaceId: 'ws-role' }))
        .toThrow(/internal directory/i)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }

    // NIT-3: fallback path without sessionController.list merges sessionPersistence.list() + ctx.agents.
    const fallbackCtx = {
      sessionPersistence: {
        list: async () => [
          { header: { id: 'session-cold-1', cwd: '/repos/alpha', createdAt: '2026-12-26T08:00:00.000Z', agentPreset: 'standard' } },
          { header: { id: 'session-live-1', cwd: '/repos/alpha', createdAt: '2026-12-26T07:00:00.000Z' } },
          { header: { id: 'session-cold-sub', cwd: '/repos/alpha', origin: 'subagent' } },
        ],
      },
      agents: new Map([
        ['session-live-1', { id: 'session-live-1', status: 'running', session: { id: 'session-live-1', header: { id: 'session-live-1', cwd: '/repos/alpha' } } }],
        ['session-live-only', { id: 'session-live-only', status: 'idle', session: { id: 'session-live-only', header: { id: 'session-live-only', cwd: '/repos/alpha', agentPreset: 'standard' } } }],
      ]),
      workingDirectory: { get: () => '/repos/alpha' },
    } as never
    const fallbackRows = await listPromotableSessions({
      context: fallbackCtx,
      store: { team: repo.team, get: (() => ({})) as never },
      masterId: 'orchestrator-main',
      localWorkspaces: [{ id: 'ws-alpha', title: 'Alpha', path: '/repos/alpha' }],
    })
    expect(fallbackRows).toEqual([
      {
        session_id: 'session-cold-1',
        cwd: '/repos/alpha',
        workspace_id: 'ws-alpha',
        agent_preset: 'standard',
        running: false,
        updated_at: '2026-12-26T08:00:00.000Z',
      },
      {
        session_id: 'session-live-1',
        cwd: '/repos/alpha',
        workspace_id: 'ws-alpha',
        running: true,
        updated_at: '2026-12-26T07:00:00.000Z',
      },
      {
        session_id: 'session-live-only',
        cwd: '/repos/alpha',
        workspace_id: 'ws-alpha',
        agent_preset: 'standard',
        running: false,
      },
    ])

    // NIT-3: worker sessions (with ticketId) are forbidden from reading presets or sessions.
    const resourceHost = {
      store: { team: repo.team },
      masterId: 'orchestrator-main',
      settings: { view: () => ({}), block: () => ({}) },
      sessions: { status: () => ({}), modelRetry: () => ({}) },
    } as unknown as MainResourceHost
    await expect(readResource(resourceHost, 'presets', 0, 20, 'ticket-1')).rejects.toThrow(/main Session/)
    await expect(readResource(resourceHost, 'sessions', 0, 20, 'ticket-1')).rejects.toThrow(/main Session/)

    // Also verifies readResource('superagents') exposes agentPreset when set and omits when unset.
    engine.addSuperagent({ id: 'pm-acp', name: 'ACP PM', role: 'specialist', agentPreset: 'oneagents-acp-agy2-pm', createdAt: '' })
    const superagentsPage = await readResource(resourceHost, 'superagents', 0, 50) as { items: Record<string, unknown>[] }
    expect(superagentsPage.items.find(row => row.id === 'pm-acp')).toMatchObject({ agentPreset: 'oneagents-acp-agy2-pm' })
    expect(superagentsPage.items.find(row => row.id === 'pm-1')).not.toHaveProperty('agentPreset')
  })

  it('prefers cold-safe sessionQuery over sessionController.list, respects latest projection preset/cwd & per-key fault tolerance, and falls back gracefully on exceptions', async () => {
    const { repo } = engineHarness()
    const controllerList = vi.fn(async () => ({
      items: [{ sessionId: 'session-from-controller', cwd: '/repos/alpha', updatedAt: 5000, running: false }],
    }))
    const requestedLiveKeys: string[][] = []
    const getProjections = vi.fn((session: { id: string }, keys: Iterable<string>) => {
      requestedLiveKeys.push([...keys])
      if (session.id === 'session-live-partial-err') {
        return {
          error: new Error('workingDirectory stopped'),
          values: {
            title: 'Partial Healthy Title',
            agentPreset: 'oneagents-acp-agy2-pm',
            workingDirectory: '/should-be-ignored-when-errored',
          },
          meta: {
            title: { error: false },
            agentPreset: { error: false },
            workingDirectory: { error: true },
          },
        }
      }
      if (session.id === 'session-live-switched-reserved') {
        return {
          values: { title: 'Switched To Router', agentPreset: 'dsh-superagent-router' },
          meta: { title: { error: false }, agentPreset: { error: false } },
        }
      }
      return {
        values: { title: 'Live Alpha Title', agentPreset: 'oneagents-acp-agy2-pm', workingDirectory: '/repos/beta' },
        meta: { title: { error: false }, agentPreset: { error: false }, workingDirectory: { error: false } },
      }
    })
    const requestedCacheKeys: string[][] = []
    const getProjectionsFromCache = vi.fn((header: { id: string }, keys: Iterable<string>, opts?: { acceptLowerFormatVersion?: boolean }) => {
      requestedCacheKeys.push([...keys])
      if (header.id === 'session-cold-cached') {
        return {
          values: {
            title: 'Cold Cached Title',
            agentPreset: 'oneagents-acp-agy2-pm',
            workingDirectory: '/repos/beta',
            sessionListMetadata: { blank: false, lastPromptAt: Date.parse('2026-12-26T12:00:00.000Z') },
          },
          meta: {
            title: { error: false },
            agentPreset: { error: false },
            workingDirectory: { error: false },
            sessionListMetadata: { error: false },
          },
        }
      }
      if (header.id === 'session-cold-switched-reserved') {
        return {
          values: { agentPreset: 'dsh-superagent-worker' },
          meta: { agentPreset: { error: false } },
        }
      }
      if (header.id === 'session-cold-legacy' && opts?.acceptLowerFormatVersion && [...keys].includes('title')) {
        return { values: { title: 'Legacy Title' } }
      }
      return undefined
    })
    const getListMetadata = vi.fn((session: { id: string }) =>
      session.id === 'session-live-running'
        ? { blank: false, lastPromptAt: Date.parse('2026-12-26T13:00:00.000Z') }
        : { blank: true, lastPromptAt: null },
    )
    const liveSessionObj = { id: 'session-live-running' }
    const partialErrSessionObj = { id: 'session-live-partial-err' }
    const switchedReservedObj = { id: 'session-live-switched-reserved' }
    const services = new Map<string, unknown>([
      ['sessionQuery', {
        listSessions: vi.fn(async () => [
          // Blank session switched from header 'standard' to external ACP preset & moved cwd to /repos/beta.
          { header: { id: 'session-cold-cached', cwd: '/repos/alpha', createdAt: Date.parse('2026-12-26T09:00:00.000Z'), agentPreset: 'standard' }, live: false },
          // Blank session switched from header 'standard' to reserved worker preset -> MUST be filtered out!
          { header: { id: 'session-cold-switched-reserved', cwd: '/repos/alpha', createdAt: Date.parse('2026-12-26T11:00:00.000Z'), agentPreset: 'standard' }, live: false },
          { header: { id: 'session-cold-legacy', cwd: '/repos/alpha', createdAt: Date.parse('2026-12-26T10:00:00.000Z') }, live: false },
          { header: { id: 'session-cold-sub', cwd: '/repos/alpha', origin: 'subagent', createdAt: 1000 }, live: false },
          { header: { id: 'session-cold-router', cwd: '/repos/alpha', agentPreset: 'dsh-superagent-router', createdAt: 1000 }, live: false },
          // Live blank session switched from header 'standard' to external ACP preset & moved cwd to /repos/beta.
          { header: { id: 'session-live-running', cwd: '/repos/alpha', createdAt: Date.parse('2026-12-26T08:00:00.000Z'), agentPreset: 'standard' }, live: true },
          // Live session switched from header 'standard' to reserved router preset -> MUST be filtered out!
          { header: { id: 'session-live-switched-reserved', cwd: '/repos/alpha', createdAt: Date.parse('2026-12-26T08:30:00.000Z'), agentPreset: 'standard' }, live: true },
          // Live session where one projection errored (workingDirectory) while title & agentPreset remain healthy.
          { header: { id: 'session-live-partial-err', cwd: '/repos/alpha', createdAt: Date.parse('2026-12-26T07:00:00.000Z'), agentPreset: 'standard' }, live: true },
        ]),
        getListMetadata,
      }],
      ['sessions', {
        get: (id: string) => id === 'session-live-running' ? liveSessionObj
          : id === 'session-live-partial-err' ? partialErrSessionObj
            : id === 'session-live-switched-reserved' ? switchedReservedObj : undefined,
      }],
      ['sessionProjections', {
        // Includes an unrelated plugin projection key; listPromotableSessions must NOT request it.
        summaryKeys: () => new Set(['title', 'agentPreset', 'sessionListMetadata', 'workingDirectory', 'unrelatedPlugin']),
        getProjections,
        getProjectionsFromCache,
      }],
      ['agents', new Map([
        ['session-live-running', { id: 'session-live-running', status: 'running', session: liveSessionObj }],
        ['session-live-partial-err', { id: 'session-live-partial-err', status: 'idle', session: partialErrSessionObj }],
        ['session-live-switched-reserved', { id: 'session-live-switched-reserved', status: 'idle', session: switchedReservedObj }],
      ])],
      ['sessionController', { list: controllerList }],
    ])
    const cordisLikeCtx = { get: (name: string) => services.get(name) } as never

    const queryRows = await listPromotableSessions({
      context: cordisLikeCtx,
      store: { team: repo.team, get: (() => ({})) as never },
      masterId: 'orchestrator-main',
      localWorkspaces: [
        { id: 'ws-alpha', title: 'Alpha', path: '/repos/alpha' },
        { id: 'ws-beta', title: 'Beta', path: '/repos/beta' },
      ],
    })
    expect(controllerList).not.toHaveBeenCalled()
    expect(getProjections).toHaveBeenCalledTimes(3)
    expect(getProjectionsFromCache).toHaveBeenCalled()
    // Only the 4 consumed keys are requested; unrelated plugin keys are never folded.
    for (const keys of [...requestedLiveKeys, ...requestedCacheKeys]) {
      expect(keys).not.toContain('unrelatedPlugin')
    }
    expect(queryRows).toEqual([
      {
        session_id: 'session-live-running',
        title: 'Live Alpha Title',
        cwd: '/repos/beta',
        workspace_id: 'ws-beta',
        agent_preset: 'oneagents-acp-agy2-pm',
        running: true,
        updated_at: '2026-12-26T13:00:00.000Z',
      },
      {
        session_id: 'session-cold-cached',
        title: 'Cold Cached Title',
        cwd: '/repos/beta',
        workspace_id: 'ws-beta',
        agent_preset: 'oneagents-acp-agy2-pm',
        running: false,
        updated_at: '2026-12-26T12:00:00.000Z',
      },
      {
        session_id: 'session-cold-legacy',
        title: 'Legacy Title',
        cwd: '/repos/alpha',
        workspace_id: 'ws-alpha',
        running: false,
        updated_at: '2026-12-26T10:00:00.000Z',
      },
      {
        session_id: 'session-live-partial-err',
        title: 'Partial Healthy Title',
        cwd: '/repos/alpha',
        workspace_id: 'ws-alpha',
        agent_preset: 'oneagents-acp-agy2-pm',
        running: false,
        updated_at: '2026-12-26T07:00:00.000Z',
      },
    ])

    // Fallback 1: sessionQuery throws -> warns and falls back to sessionController.list.
    const warn = vi.fn()
    const fallback1Ctx = {
      logger: { warn },
      sessionQuery: { listSessions: vi.fn(async () => { throw new Error('query index offline') }) },
      sessionController: { list: controllerList },
    } as never
    const fb1Rows = await listPromotableSessions({
      context: fallback1Ctx,
      store: { team: repo.team, get: (() => ({})) as never },
      masterId: 'orchestrator-main',
      localWorkspaces: [{ id: 'ws-alpha', title: 'Alpha', path: '/repos/alpha' }],
    })
    expect(controllerList).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('listPromotableSessions failed'), 'sessionQuery.listSessions', expect.stringContaining('query index offline'))
    expect(fb1Rows.map(r => r.session_id)).toEqual(['session-from-controller'])

    // Fallback 2: sessionQuery + sessionController both throw -> falls back to sessionPersistence + ctx.agents.
    const fallback2Ctx = {
      logger: { warn },
      sessionQuery: { listSessions: vi.fn(async () => { throw new Error('query boom') }) },
      sessionController: { list: vi.fn(async () => { throw new Error('remoteAccess denied') }) },
      sessionPersistence: {
        list: vi.fn(async () => [{ header: { id: 'session-persisted-fb', cwd: '/repos/alpha', createdAt: 2000 } }]),
      },
      agents: new Map([
        ['session-live-fb', { id: 'session-live-fb', status: 'running', session: { id: 'session-live-fb', header: { id: 'session-live-fb', cwd: '/repos/alpha' } } }],
      ]),
    } as never
    const fb2Rows = await listPromotableSessions({
      context: fallback2Ctx,
      store: { team: repo.team, get: (() => ({})) as never },
      masterId: 'orchestrator-main',
      localWorkspaces: [{ id: 'ws-alpha', title: 'Alpha', path: '/repos/alpha' }],
    })
    expect(fb2Rows.map(r => r.session_id)).toEqual(['session-persisted-fb', 'session-live-fb'])

    // Fallback 3: even if sessionPersistence.list also throws, live ctx.agents still succeeds without throwing.
    const fallback3Ctx = {
      logger: { warn },
      sessionQuery: { listSessions: vi.fn(async () => { throw new Error('query boom') }) },
      sessionController: { list: vi.fn(async () => { throw new Error('controller boom') }) },
      sessionPersistence: { list: vi.fn(async () => { throw new Error('disk boom') }) },
      agents: new Map([
        ['session-live-only-fb', { id: 'session-live-only-fb', status: 'idle', session: { id: 'session-live-only-fb', header: { id: 'session-live-only-fb', cwd: '/repos/alpha' } } }],
      ]),
    } as never
    const fb3Rows = await listPromotableSessions({
      context: fallback3Ctx,
      store: { team: repo.team, get: (() => ({})) as never },
      masterId: 'orchestrator-main',
      localWorkspaces: [{ id: 'ws-alpha', title: 'Alpha', path: '/repos/alpha' }],
    })
    expect(fb3Rows.map(r => r.session_id)).toEqual(['session-live-only-fb'])

    // Aborted signal rejects immediately (even before querying) and never falls back.
    const ac = new AbortController()
    ac.abort(new Error('aborted'))
    const abortedCtx = {
      sessionQuery: { listSessions: vi.fn(async () => { throw ac.signal.reason }) },
      sessionController: { list: vi.fn(async () => ({ items: [] })) },
    } as never
    await expect(listPromotableSessions({
      context: abortedCtx,
      store: { team: repo.team, get: (() => ({})) as never },
      masterId: 'orchestrator-main',
      signal: ac.signal,
    })).rejects.toThrow('aborted')
    expect((abortedCtx as { sessionQuery: { listSessions: ReturnType<typeof vi.fn> } }).sessionQuery.listSessions).not.toHaveBeenCalled()
    expect((abortedCtx as { sessionController: { list: ReturnType<typeof vi.fn> } }).sessionController.list).not.toHaveBeenCalled()

    // NIT-2: already-aborted signal also rejects on the synchronous live-agents-only path.
    const syncOnlyCtx = {
      agents: new Map([
        ['session-sync-live', { id: 'session-sync-live', status: 'idle', session: { id: 'session-sync-live', header: { id: 'session-sync-live', cwd: '/repos/alpha' } } }],
      ]),
    } as never
    await expect(listPromotableSessions({
      context: syncOnlyCtx,
      store: { team: repo.team, get: (() => ({})) as never },
      masterId: 'orchestrator-main',
      signal: ac.signal,
    })).rejects.toThrow('aborted')
  })
})

describe('Runtime end-to-end integration for Bob shell tools and orchestrator_read resources', () => {
  let h: Host | undefined
  const extraDirs: string[] = []
  afterEach(async () => {
    if (h) { await h.stop(); h = undefined }
    for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('wires lead_team_create_superagent, lead_team_promote_session, lead_team_rotate_session, organization_promote_workspace, and orchestrator_read presets/sessions/superagents', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bob-shell-int-')))
    const repoAlpha = join(root, 'repo-alpha')
    const repoBeta = join(root, 'repo-beta')
    const repoGamma = join(root, 'repo-gamma')
    mkdirSync(repoAlpha, { recursive: true })
    mkdirSync(repoBeta, { recursive: true })
    mkdirSync(repoGamma, { recursive: true })
    extraDirs.push(root)

    const workbench = fakeWorkbench({ superAgentToken: 'test-superagent-token' })
    const bindSpy = vi.spyOn(workbench, 'sessionBind')
    const capSpy = vi.spyOn(workbench, 'sessionCapabilityDeclare')
    vi.spyOn(workbench, 'decideWorkspace').mockImplementation(async (_id, input): Promise<WorkspaceDecision> => ({
      decisionId: 'wsd-gamma', deviceId: 'local', cwd: repoGamma, key: 'k-gamma',
      status: 'decided', choice: input.choice, createdAt: '2026-12-26T00:00:00.000Z', triggerJobIds: ['j-gamma'],
    }))

    h = await startRuntime(undefined, {
      nativeSessions: true,
      workbench,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId,
        extractor: 'fallback',
        totalTurns: 2,
        includedTurns: 2,
        charCount: 24,
        markdown: '# Deterministic handoff',
      }),
    })

    const entries: LocalWorkspaceEntry[] = [
      { id: 'ws-state', title: 'state', path: h.directory },
      { id: 'ws-alpha', title: 'Repo Alpha', path: repoAlpha },
      { id: 'ws-beta', title: 'Repo Beta', path: repoBeta },
      { id: 'ws-gamma', title: 'Repo Gamma', path: repoGamma },
    ]
    Object.assign(h.workspaceRegistry, {
      list: () => entries,
      get: (id: string) => entries.find(item => item.id === id),
    })
    h.ctx.reflect.provide('agentPresets', {
      select: vi.fn(async (_agent: unknown, preset: string) => preset),
      list: vi.fn(async () => [
        { id: 'dsh-superagent-router', name: 'Router', order: 1 },
        { id: SUPERAGENT_PRESET, name: 'SA · 业务主理', order: 10 },
        { id: 'oneagents-acp-agy2-pm', name: 'AGY2 PM', order: 20 },
      ]),
    })

    // 1. orchestrator_read presets filters out router and exposes kind/allows_model/available/default.
    const presetsPage = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'presets' }) as {
      items: Record<string, unknown>[]
      next_offset: number | null
    }
    expect(presetsPage).toEqual({
      items: [
        { id: SUPERAGENT_PRESET, name: 'SA · 业务主理', kind: 'dsh', allows_model: true, available: true, default: true },
        { id: 'oneagents-acp-agy2-pm', name: 'AGY2 PM', kind: 'acp', allows_model: false, available: true, requires_superagent_token: true },
      ],
      next_offset: null,
    })

    // 2. Bob hires a PM with agent_preset + native model via lead_team_create_superagent, pre-binding before commit.
    const hired = await h.runTool(h.runtime.masterId, 'lead_team_create_superagent', {
      name: 'Alpha PM',
      workspace_id: 'ws-alpha',
      agent_preset: SUPERAGENT_PRESET,
      model: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' },
    }) as { superagent: Superagent }
    expect(hired.superagent.id).toMatch(/^sa-/)
    expect(hired.superagent.agentPreset).toBe(SUPERAGENT_PRESET)
    expect(h.agentPresets.get(hired.superagent.sessionId!)).toBe(SUPERAGENT_PRESET)
    expect(bindSpy).toHaveBeenCalledWith(expect.objectContaining({ sessionId: hired.superagent.sessionId }))
    expect(capSpy).toHaveBeenCalledWith(expect.objectContaining({ sessionId: hired.superagent.sessionId }))

    // 3. orchestrator_read superagents exposes agentPreset.
    const saPage = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'superagents' }) as {
      items: Record<string, unknown>[]
    }
    expect(saPage.items.find(item => item.id === hired.superagent.id)).toMatchObject({
      id: hired.superagent.id,
      agentPreset: SUPERAGENT_PRESET,
      workspaceId: 'ws-alpha',
    })

    // 4. Create an ordinary DSH session, discover it via orchestrator_read sessions, and promote it via lead_team_promote_session.
    await h.controller.create({ sessionId: 'session-ordinary-beta', workspaceId: repoBeta, agentPreset: 'standard' })
    const sessionsBefore = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'sessions' }) as {
      items: Record<string, unknown>[]
    }
    expect(sessionsBefore.items).toEqual([
      expect.objectContaining({
        session_id: 'session-ordinary-beta',
        cwd: repoBeta,
        workspace_id: 'ws-beta',
        agent_preset: 'standard',
        running: false,
      }),
    ])

    const promoted = await h.runTool(h.runtime.masterId, 'lead_team_promote_session', {
      source_session_id: 'session-ordinary-beta',
      name: 'Beta PM',
      workspace_id: 'ws-beta',
      agent_preset: 'oneagents-acp-agy2-pm',
    }) as { id: string; sessionId: string; agentPreset: string; archived: boolean }
    expect(promoted).toMatchObject({
      agentPreset: 'oneagents-acp-agy2-pm',
      archived: true,
    })
    expect(promoted.id).toMatch(/^sa-/)
    expect(h.agentPresets.get(promoted.sessionId)).toBe('oneagents-acp-agy2-pm')

    // Promoted/archived source session no longer appears in orchestrator_read sessions.
    const sessionsAfter = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'sessions' }) as {
      items: Record<string, unknown>[]
    }
    expect(sessionsAfter.items).toEqual([])

    // 5. Rotate Beta PM onto native DSH preset + model via lead_team_rotate_session (with idempotency key).
    const rotated = await h.runTool(h.runtime.masterId, 'lead_team_rotate_session', {
      superagent_id: promoted.id,
      agent_preset: SUPERAGENT_PRESET,
      model: { provider: 'openai', model: 'gpt-5' },
      reason: 'switch_back_to_native',
      client_request_id: 'rot-bob-1',
    }) as { id: string; previousSessionId: string; sessionId: string; agentPreset: string; workbenchRotated: boolean }
    expect(rotated).toMatchObject({
      id: promoted.id,
      previousSessionId: promoted.sessionId,
      agentPreset: SUPERAGENT_PRESET,
      workbenchRotated: true,
    })
    expect(rotated.sessionId).not.toBe(promoted.sessionId)
    expect(h.agentPresets.get(rotated.sessionId)).toBe(SUPERAGENT_PRESET)

    // Replaying same client_request_id returns the exact same result without minting another session.
    const replayed = await h.runTool(h.runtime.masterId, 'lead_team_rotate_session', {
      superagent_id: promoted.id,
      agent_preset: SUPERAGENT_PRESET,
      model: { provider: 'openai', model: 'gpt-5' },
      reason: 'switch_back_to_native',
      client_request_id: 'rot-bob-1',
    }) as { sessionId: string; handoffMode: string }
    expect(replayed.sessionId).toBe(rotated.sessionId)
    expect(replayed.handoffMode).toBe('summary')

    // 5b. lead_team_rotate_session supports handoff_mode ('work-only' & 'none'), validates enum, and includes it in idempotency digest.
    await expect(h.runTool(h.runtime.masterId, 'lead_team_rotate_session', {
      superagent_id: promoted.id,
      handoff_mode: 'invalid-mode',
    })).rejects.toThrow()
    await expect(h.runTool(h.runtime.masterId, 'lead_team_rotate_session', {
      superagent_id: promoted.id,
      agent_preset: SUPERAGENT_PRESET,
      model: { provider: 'openai', model: 'gpt-5' },
      reason: 'switch_back_to_native',
      client_request_id: 'rot-bob-1',
      handoff_mode: 'none',
    })).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' })

    const rotatedWorkOnly = await h.runTool(h.runtime.masterId, 'lead_team_rotate_session', {
      superagent_id: promoted.id,
      handoff_mode: 'work-only',
      reason: 'work_only_shift',
      client_request_id: 'rot-bob-work-only',
    }) as { sessionId: string; handoffMode: string; memoryFilePath: string }
    expect(rotatedWorkOnly).toMatchObject({
      handoffMode: 'work-only',
      memoryFilePath: '',
    })
    const rotatedNone = await h.runTool(h.runtime.masterId, 'lead_team_rotate_session', {
      superagent_id: promoted.id,
      handoff_mode: 'none',
      reason: 'clean_shift',
      client_request_id: 'rot-bob-none',
    }) as { sessionId: string; handoffMode: string; memoryFilePath: string }
    expect(rotatedNone).toMatchObject({
      handoffMode: 'none',
      memoryFilePath: '',
    })
    expect(rotatedNone.sessionId).not.toBe(rotatedWorkOnly.sessionId)

    // 6. Promote a workspace decision with optional agent_preset via organization_promote_workspace.
    const wsPromoted = await h.runTool(h.runtime.masterId, 'organization_promote_workspace', {
      decision_id: 'wsd-gamma',
      agent_preset: 'oneagents-acp-agy2-pm',
    }) as { superagent: Superagent }
    expect(wsPromoted.superagent).toMatchObject({
      directory: repoGamma,
      agentPreset: 'oneagents-acp-agy2-pm',
      layer: 'pm',
    })
    expect(h.agentPresets.get(wsPromoted.superagent.sessionId!)).toBe('oneagents-acp-agy2-pm')

    // 6b. HTTP POST workspace-decisions/:id rejects agentPreset on non-promote choice and wakes existing PM with same preset.
    expect(await h.api('POST', 'workspace-decisions/wsd-gamma', {
      choice: 'ignore',
      silenceMs: 60_000,
      agentPreset: SUPERAGENT_PRESET,
    })).toMatchObject({ status: 400 })
    expect(await h.api('POST', 'workspace-decisions/wsd-gamma', {
      choice: 'promote',
      agentPreset: SUPERAGENT_PRESET,
    })).toMatchObject({ status: 400, body: { code: 'PRESET_CHANGE_REQUIRES_ROTATE' } })
    expect(await h.api('POST', 'workspace-decisions/wsd-gamma', {
      choice: 'promote',
      agentPreset: 'oneagents-acp-agy2-pm',
    })).toMatchObject({ status: 200, body: { superagent: { id: wsPromoted.superagent.id } } })

    // 7. Alice never receives Bob's shell-lifecycle tools.
    const aliceTools = h.tools.get(h.runtime.businessSessionId())!
    expect(aliceTools.has('lead_team_promote_session')).toBe(false)
    expect(aliceTools.has('lead_team_rotate_session')).toBe(false)
  })

  it('enforces Round 1 CR guards end-to-end: MUST-1 pre-stage invariants, MUST-2 demoted ownership, SHOULD-3 person/subagent refusal, SHOULD-4 strict merge exclusivity, merge happy path, and rotate no-token 403', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'bob-cr-guards-')))
    const repoAlpha = join(root, 'repo-alpha')
    const repoOther = join(root, 'repo-other')
    mkdirSync(repoAlpha, { recursive: true })
    mkdirSync(repoOther, { recursive: true })
    extraDirs.push(root)

    const workbench = fakeWorkbench({ superAgentToken: 'test-superagent-token' })
    const bindSpy = vi.spyOn(workbench, 'sessionBind')
    const rotateSpy = vi.spyOn(workbench, 'sessionRotate')
    vi.spyOn(workbench, 'sessionBindingGet').mockResolvedValue({ bound: true, originSessionId: 'session-dup-pm' } as never)

    h = await startRuntime(undefined, {
      nativeSessions: true,
      workbench,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId,
        extractor: 'fallback',
        totalTurns: 1,
        includedTurns: 1,
        charCount: 12,
        markdown: '# CR handoff',
      }),
    })

    const entries: LocalWorkspaceEntry[] = [
      { id: 'ws-alpha', title: 'Repo Alpha', path: repoAlpha },
      { id: 'ws-other', title: 'Repo Other', path: repoOther },
    ]
    Object.assign(h.workspaceRegistry, {
      list: () => entries,
      get: (id: string) => entries.find(item => item.id === id),
    })

    // Seed an active PM on repoAlpha.
    const alphaPm = await h.runTool(h.runtime.masterId, 'lead_team_create_superagent', {
      name: 'Alpha PM',
      workspace_id: 'ws-alpha',
    }) as { superagent: Superagent }

    // MUST-1: promoting a session as a second PM on repoAlpha or with an invalid parent_session_id fails BEFORE mint/bind/rotate/forwards!
    await h.controller.create({ sessionId: 'session-dup-pm', workspaceId: repoAlpha })
    const createCountBefore = h.controller.create.mock.calls.length
    bindSpy.mockClear()
    rotateSpy.mockClear()
    await expect(h.runTool(h.runtime.masterId, 'lead_team_promote_session', {
      source_session_id: 'session-dup-pm',
      name: 'Second Alpha PM',
      workspace_id: 'ws-alpha',
    })).rejects.toMatchObject({ code: 'workspacePmExists' })
    await expect(h.runTool(h.runtime.masterId, 'lead_team_promote_session', {
      source_session_id: 'session-dup-pm',
      name: 'Bad Parent Specialist',
      layer: 'specialist',
      parent_session_id: 'session-missing-parent',
    })).rejects.toMatchObject({ code: 'invalidParentNotResident' })
    expect(h.controller.create).toHaveBeenCalledTimes(createCountBefore)
    expect(bindSpy).not.toHaveBeenCalled()
    expect(rotateSpy).not.toHaveBeenCalled()
    expect(h.runtime.store.get(KV.sessions.forwards)?.['session-dup-pm']).toBeUndefined()

    // MUST-2: demoted superagent session is excluded from orchestrator_read sessions and refused with 409 pointing to reactivation.
    const demoted = await h.runTool(h.runtime.masterId, 'lead_team_create_superagent', {
      name: 'Temp PM',
      workspace_id: 'ws-other',
    }) as { superagent: Superagent }
    await h.runTool(h.runtime.masterId, 'lead_team_update_superagent', { id: demoted.superagent.id, resident: false })
    const sessionsList = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'sessions' }) as {
      items: { session_id: string }[]
    }
    expect(sessionsList.items.map(item => item.session_id)).not.toContain(demoted.superagent.sessionId)
    await expect(h.runTool(h.runtime.masterId, 'lead_team_promote_session', {
      source_session_id: demoted.superagent.sessionId!,
      name: 'Re-promote Demoted',
    })).rejects.toMatchObject({
      status: 409,
      code: 'SESSION_OWNED_BY_DEMOTED_SUPERAGENT',
      message: expect.stringMatching(/lead_team_update_superagent.*PUT sessions\//),
    })

    // SHOULD-3: person seat and subagent/side sessions are rejected by lead_team_promote_session.
    await expect(h.runTool(h.runtime.masterId, 'lead_team_promote_session', {
      source_session_id: h.runtime.personSeatSessionId,
      name: 'Bad Person Promote',
    })).rejects.toMatchObject({ code: 'sourceSessionNotPromotable' })
    await expect(h.runTool(h.runtime.masterId, 'lead_team_promote_session', {
      source_session_id: 'person-custom-seat',
      name: 'Bad Person Prefix',
    })).rejects.toMatchObject({ code: 'sourceSessionNotPromotable' })
    await h.controller.create({ sessionId: 'session-sub-child', workspaceId: repoOther })
    ;(h.agents.get('session-sub-child') as unknown as { session: { header: Record<string, unknown> } }).session.header.origin = 'subagent'
    await expect(h.runTool(h.runtime.masterId, 'lead_team_promote_session', {
      source_session_id: 'session-sub-child',
      name: 'Bad Subagent Promote',
    })).rejects.toMatchObject({ code: 'sourceSessionNotPromotable' })

    // SHOULD-4: merge mode rejects create-only fields (e.g. persona, role_kind) instead of silently dropping them.
    await expect(h.runTool(h.runtime.masterId, 'lead_team_promote_session', {
      source_session_id: 'session-dup-pm',
      target_superagent_id: alphaPm.superagent.id,
      persona: 'Should be rejected',
      role_kind: 'developer',
    })).rejects.toMatchObject({
      status: 400,
      code: 'PROMOTE_MERGE_FIELD_CONFLICT',
      message: expect.stringContaining('lead_team_update_superagent'),
    })

    // NIT-3: merge happy path merges memory into existing superagent, preserves its sessionId, and archives source.
    await h.controller.create({ sessionId: 'session-merge-ok', workspaceId: repoAlpha })
    const merged = await h.runTool(h.runtime.masterId, 'lead_team_promote_session', {
      source_session_id: 'session-merge-ok',
      target_superagent_id: alphaPm.superagent.id,
    }) as { id: string; sessionId: string; merged?: boolean; archived: boolean }
    expect(merged).toMatchObject({
      id: alphaPm.superagent.id,
      sessionId: alphaPm.superagent.sessionId,
      merged: true,
      archived: true,
    })

    // NIT-3: lead_team_rotate_session without ONEAGENTS_SUPERAGENT_TOKEN fails closed 403.
    await h.stop()
    h = await startRuntime(undefined, {
      nativeSessions: true,
      workbench: fakeWorkbench({ superAgentToken: '' }),
    })
    const pmNoToken = await h.runTool(h.runtime.masterId, 'lead_team_create_superagent', {
      name: 'NoToken PM',
    }) as { superagent: Superagent }
    await expect(h.runTool(h.runtime.masterId, 'lead_team_rotate_session', {
      superagent_id: pmNoToken.superagent.id,
      agent_preset: SUPERAGENT_PRESET,
    })).rejects.toMatchObject({ status: 403, code: 'superagent_capability_auth_required' })
  })

  it('forwards handoff_mode (work-only, none), rejects invalid values, and enforces idempotency conflict across modes', async () => {
    const extractHandoff = vi.fn(async (sourceSessionId: string) => ({
      sourceSessionId,
      extractor: 'fallback' as const,
      totalTurns: 1,
      includedTurns: 1,
      charCount: 14,
      markdown: '# Old chat log',
    }))
    h = await startRuntime(undefined, {
      nativeSessions: true,
      workbench: fakeWorkbench({ superAgentToken: 'test-superagent-token' }),
      extractHandoff,
    })

    const pm = await h.runTool(h.runtime.masterId, 'lead_team_create_superagent', {
      name: 'Shift PM',
    }) as { superagent: Superagent }

    // 1. Zod schema rejects an invalid handoff_mode.
    const rotateDef = leadTeamTools({
      engine: h.runtime.engine,
      store: { team: h.runtime.store.team },
      rooms: { ensure: async team => team, postPerson: async () => { throw new Error('unused') } },
      leadId: 'bob',
    }).find(item => item.name === 'lead_team_rotate_session')!
    expect(() => rotateDef.schema.parse({
      superagent_id: pm.superagent.id,
      handoff_mode: 'invalid-mode',
    })).toThrow()

    // 2. work-only: skips extractHandoff, writes no rotated-from-*.md file, injects clean-shift banner.
    const workOnly = await h.runTool(h.runtime.masterId, 'lead_team_rotate_session', {
      superagent_id: pm.superagent.id,
      handoff_mode: 'work-only',
      reason: 'drop_stale_chat',
      client_request_id: 'rot-mode-work-only',
    }) as { id: string; sessionId: string; handoffMode: string; memoryFilePath: string; workbenchRotated: boolean }
    expect(workOnly).toMatchObject({
      id: pm.superagent.id,
      handoffMode: 'work-only',
      memoryFilePath: '',
      workbenchRotated: true,
    })
    expect(extractHandoff).not.toHaveBeenCalled()
    const roleDir = sessionWorkingDirectory(pm.superagent, h.directory, existsSync)
    const memoryDir = join(roleDir, 'tdai-memory')
    const rotatedFiles = existsSync(memoryDir)
      ? readdirSync(memoryDir).filter(name => name.startsWith('rotated-from-'))
      : []
    expect(rotatedFiles).toEqual([])
    const workOnlyInject = h.agents.get(workOnly.sessionId)!.inject as unknown as ReturnType<typeof vi.fn>
    expect(workOnlyInject).toHaveBeenCalledTimes(1)
    const injectedPayload = JSON.stringify(workOnlyInject.mock.calls[0])
    expect(injectedPayload).toContain('[Session Rotated — Clean Shift (work-only)')
    expect(injectedPayload).not.toContain('# Old chat log')

    // 3. Idempotency conflict when replaying the same client_request_id with a different handoff_mode.
    await expect(h.runTool(h.runtime.masterId, 'lead_team_rotate_session', {
      superagent_id: pm.superagent.id,
      handoff_mode: 'none',
      reason: 'drop_stale_chat',
      client_request_id: 'rot-mode-work-only',
    })).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' })

    // 4. none: zero transcript extraction and zero context injection, while still migrating 1ACP state.
    const blank = await h.runTool(h.runtime.masterId, 'lead_team_rotate_session', {
      superagent_id: pm.superagent.id,
      handoff_mode: 'none',
      reason: 'blank_shell',
      client_request_id: 'rot-mode-none',
    }) as { id: string; sessionId: string; handoffMode: string; memoryFilePath: string; workbenchRotated: boolean }
    expect(blank).toMatchObject({
      id: pm.superagent.id,
      handoffMode: 'none',
      memoryFilePath: '',
      workbenchRotated: true,
    })
    expect(blank.sessionId).not.toBe(workOnly.sessionId)
    expect(extractHandoff).not.toHaveBeenCalled()
    const blankInject = h.agents.get(blank.sessionId)!.inject as unknown as ReturnType<typeof vi.fn>
    expect(blankInject).not.toHaveBeenCalled()
    const rotatedFilesAfterNone = existsSync(memoryDir)
      ? readdirSync(memoryDir).filter(name => name.startsWith('rotated-from-'))
      : []
    expect(rotatedFilesAfterNone).toEqual([])
  })
})
