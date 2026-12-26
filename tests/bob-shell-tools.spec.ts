/**
 * Tests for Bob's shell-lifecycle tools (`lead_team_create_superagent` preset/model & pre-bind checks,
 * `lead_team_promote_session`, `lead_team_rotate_session`, `organization_promote_workspace` optional preset/model)
 * and `orchestrator_read` (`presets`, `sessions`, and `superagents.agentPreset`).
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Engine, MemoryRepositories, buildWorkspaceTree, type Assessor, type Executor, type Policy, type Superagent,
} from '../src/core/index.ts'
import { listPromotableSessions, listSelectablePresets, readResource, type MainResourceHost } from '../src/app/resources.ts'
import { SUPERAGENT_PRESET } from '../src/app/sessions.ts'
import { leadTeamTools } from '../src/app/tools/superagent.ts'
import { WorkspaceRosterService } from '../src/app/workspace-roster.ts'
import type { WorkbenchClient, WorkspaceDecision } from '../src/app/workbench-client.ts'
import type { LocalWorkspaceEntry } from '../src/app/workspaces.ts'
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
    expect(bindSession).toHaveBeenLastCalledWith('session-ws-pm-1', { pm: true, resident: true, homeCwd: repoDir })

    // Re-promoting with same effective preset wakes cleanly; changing preset or passing model fails pointing to rotate.
    const woke = await roster.decide('wsd-x', 'promote', undefined, undefined, { agentPreset: 'oneagents-acp-agy2-pm' })
    expect(woke.superagent?.id).toBe(promoted.superagent?.id)
    await expect(roster.decide('wsd-x', 'promote', undefined, undefined, { agentPreset: SUPERAGENT_PRESET }))
      .rejects.toMatchObject({ status: 400, code: 'PRESET_CHANGE_REQUIRES_ROTATE' })
  })
})

describe('Pure orchestrator_read presets & sessions helpers', () => {
  it('filters reserved/broken presets and falls back to default when agentPresets service is absent', async () => {
    expect(await listSelectablePresets(undefined)).toEqual([{
      id: SUPERAGENT_PRESET,
      name: 'SA · 业务主理',
      kind: 'dsh',
      allows_model: true,
      default: true,
    }])

    const fakeCtx = {
      get: (name: string) => name === 'agentPresets' ? {
        list: async () => [
          { id: 'dsh-superagent-router', name: 'Router', order: 1 },
          { id: 'dsh-superagent-worker', name: 'Worker', order: 2 },
          { id: 'dsh-superagent-person', name: 'Person', order: 3 },
          { id: 'broken-preset', name: 'Broken', order: 4, broken: 'failed to load' },
          { id: 'oneagents-acp-agy2-pm', name: 'AGY2 PM', description: 'ACP PM shell', order: 20 },
          { id: SUPERAGENT_PRESET, name: 'SA · 业务主理', order: 10 },
          { id: 'standard', name: 'Standard', order: 5 },
        ],
      } : undefined,
    } as never
    expect(await listSelectablePresets(fakeCtx)).toEqual([
      { id: 'standard', name: 'Standard', kind: 'dsh', allows_model: true },
      { id: SUPERAGENT_PRESET, name: 'SA · 业务主理', kind: 'dsh', allows_model: true, default: true },
      { id: 'oneagents-acp-agy2-pm', name: 'AGY2 PM', description: 'ACP PM shell', kind: 'acp', allows_model: false },
    ])
  })

  it('lists promotable sessions via sessionController.list while excluding internal, subagent, archived, forwarded, and resident sessions', async () => {
    const { repo, engine } = engineHarness()
    engine.addSuperagent({ id: 'pm-1', sessionId: 'session-resident-1', name: 'PM One', role: 'specialist', resident: true, createdAt: '' })
    engine.addSuperagent({ id: 'pm-demoted', sessionId: 'session-demoted-1', name: 'Demoted', role: 'specialist', resident: false, createdAt: '' })
    const forwards = { 'session-forwarded-1': { targetSessionId: 'session-resident-1', targetSuperagentId: 'pm-1', promotedAt: '2026-12-25T00:00:00.000Z' } }

    const fakeCtx = {
      workspaceRegistry: {
        archivedSessionIds: ['session-archived-1'],
        list: () => [{ id: 'ws-alpha', path: '/repos/alpha', sessionIds: ['session-chat-1'] }],
      },
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: 'orchestrator-main', updatedAt: 9000, running: false, cwd: '/state' },
            { sessionId: 'person-seat-1', updatedAt: 8900, running: false, cwd: '/state' },
            { sessionId: 'worker-t1', updatedAt: 8800, running: false, cwd: '/repos/alpha' },
            { sessionId: 'superagent-companion-c1', updatedAt: 8700, running: false, cwd: '/repos/alpha' },
            { sessionId: 'session-sub-1', updatedAt: 8600, running: false, origin: 'subagent', cwd: '/repos/alpha' },
            { sessionId: 'session-side-1', updatedAt: 8500, running: false, origin: 'side', cwd: '/repos/alpha' },
            { sessionId: 'session-archived-1', updatedAt: 8400, running: false, cwd: '/repos/alpha' },
            { sessionId: 'session-forwarded-1', updatedAt: 8300, running: false, cwd: '/repos/alpha' },
            { sessionId: 'session-resident-1', updatedAt: 8200, running: true, cwd: '/repos/alpha' },
            {
              sessionId: 'session-chat-1', updatedAt: Date.parse('2026-12-26T10:00:00.000Z'), running: false,
              cwd: '/repos/alpha', projections: { values: { title: 'Billing design', agentPreset: 'standard' } },
            },
            {
              sessionId: 'session-demoted-1', updatedAt: Date.parse('2026-12-26T11:00:00.000Z'), running: true,
              cwd: '/repos/beta', projections: { values: { title: 'Demoted chat' } },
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
        session_id: 'session-demoted-1',
        title: 'Demoted chat',
        cwd: '/repos/beta',
        running: true,
        updated_at: '2026-12-26T11:00:00.000Z',
      },
      {
        session_id: 'session-chat-1',
        title: 'Billing design',
        cwd: '/repos/alpha',
        workspace_id: 'ws-alpha',
        agent_preset: 'standard',
        running: false,
        updated_at: '2026-12-26T10:00:00.000Z',
      },
    ])

    // Also verifies readResource('superagents') exposes agentPreset when set and omits when unset.
    engine.addSuperagent({ id: 'pm-acp', name: 'ACP PM', role: 'specialist', agentPreset: 'oneagents-acp-agy2-pm', createdAt: '' })
    const resourceHost = {
      store: { team: repo.team },
      masterId: 'orchestrator-main',
      settings: { view: () => ({}), block: () => ({}) },
      sessions: { status: () => ({}), modelRetry: () => ({}) },
    } as unknown as MainResourceHost
    const superagentsPage = await readResource(resourceHost, 'superagents', 0, 50) as { items: Record<string, unknown>[] }
    expect(superagentsPage.items.find(row => row.id === 'pm-acp')).toMatchObject({ agentPreset: 'oneagents-acp-agy2-pm' })
    expect(superagentsPage.items.find(row => row.id === 'pm-1')).not.toHaveProperty('agentPreset')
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

    // 1. orchestrator_read presets filters out router and exposes kind/allows_model/default.
    const presetsPage = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'presets' }) as {
      items: Record<string, unknown>[]
      next_offset: number | null
    }
    expect(presetsPage).toEqual({
      items: [
        { id: SUPERAGENT_PRESET, name: 'SA · 业务主理', kind: 'dsh', allows_model: true, default: true },
        { id: 'oneagents-acp-agy2-pm', name: 'AGY2 PM', kind: 'acp', allows_model: false },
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
    }) as { sessionId: string }
    expect(replayed.sessionId).toBe(rotated.sessionId)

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
})
