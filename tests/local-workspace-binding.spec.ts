/**
 * Local DSH workspace binding (`workspaceId` -> `ctx.workspaceRegistry`), reserved `host:<remote>` slot validation,
 * auto-generated IDs on `lead_team_create_superagent`, local workspace discovery (`GET workspaces` &
 * `orchestrator_read workspaces`), and Bob's capability-pack prompt contract.
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Engine, MemoryRepositories, WorkspaceBindingError,
  type Assessor, type Executor, type Policy, type Superagent,
} from '../src/core/index.ts'
import { masterPrompt } from '../src/app/context.ts'
import { leadTeamTools } from '../src/app/tools/superagent.ts'
import {
  listLocalWorkspaces, resolveLocalWorkspaceBinding, resolveWorkspaceUpdate,
  type LocalWorkspaceEntry, type WorkspaceRegistryLike,
} from '../src/app/workspaces.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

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

function fakeRegistry(entries: LocalWorkspaceEntry[]): WorkspaceRegistryLike {
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  return {
    list: () => entries,
    get: id => byId.get(String(id)),
  }
}

describe('Superagent model & Teams persistence for workspaceId and reserved host', () => {
  it('validates, persists, updates, and clears workspaceId and host:<remote>', () => {
    const { engine } = engineHarness()
    const created = engine.addSuperagent({
      id: 'pm-1',
      name: 'PM One',
      role: 'specialist',
      directory: '/repos/alpha',
      workspaceId: ' ws-alpha ',
      host: ' host:macbook-pro.1 ',
      createdAt: '',
    })
    expect(created.workspaceId).toBe('ws-alpha')
    expect(created.host).toBe('host:macbook-pro.1')

    const updated = engine.updateSuperagent('pm-1', { workspaceId: 'ws-beta', host: 'host:linux_box' })
    expect(updated.workspaceId).toBe('ws-beta')
    expect(updated.host).toBe('host:linux_box')

    const clearedHost = engine.updateSuperagent('pm-1', { host: null })
    expect(clearedHost.host).toBeUndefined()
    expect(clearedHost.workspaceId).toBe('ws-beta')

    const clearedWs = engine.updateSuperagent('pm-1', { workspaceId: null })
    expect(clearedWs.workspaceId).toBeUndefined()
    expect(clearedWs.directory).toBe('/repos/alpha')

    // Clearing directory without workspaceId also drops any bound workspaceId.
    engine.updateSuperagent('pm-1', { workspaceId: 'ws-gamma' })
    const clearedDir = engine.updateSuperagent('pm-1', { directory: null })
    expect(clearedDir.directory).toBeUndefined()
    expect(clearedDir.workspaceId).toBeUndefined()
  })

  it('rejects malformed host targets and blank workspaceId in Teams', () => {
    const { engine } = engineHarness()
    for (const [index, badHost] of ['', '   ', 'local', 'macbook', 'host:', 'host:bad host', 'host:a/b', 'remote:box'].entries()) {
      expect(() => engine.addSuperagent({
        id: `bad-${index}`,
        name: 'Bad Host',
        role: 'specialist',
        host: badHost,
        createdAt: '',
      }), `host=${JSON.stringify(badHost)}`).toThrow(WorkspaceBindingError)
    }
    expect(() => engine.addSuperagent({
      id: 'blank-ws',
      name: 'Blank WS',
      role: 'specialist',
      workspaceId: '   ',
      createdAt: '',
    })).toThrow(WorkspaceBindingError)

    engine.addSuperagent({ id: 'pm-ok', name: 'PM OK', role: 'specialist', createdAt: '' })
    expect(() => engine.updateSuperagent('pm-ok', { host: 'not-a-host' })).toThrow(WorkspaceBindingError)
  })
})

describe('Pure local workspace listing & resolution helpers', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('lists local project workspaces excluding stateDir and role dirs, annotated with resident PM occupancy', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-helper-'))
    dirs.push(root)
    const stateDir = join(root, 'state')
    const alpha = join(root, 'alpha')
    const beta = join(root, 'beta')
    const alphaRole = join(alpha, '.1agents', 'roles', 'session-pm-alpha')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(alphaRole, { recursive: true })
    mkdirSync(beta, { recursive: true })

    const registry = fakeRegistry([
      { id: 'ws-state', title: 'state', path: stateDir },
      { id: 'ws-state-child', title: 'alice-role', path: join(stateDir, '.1agents', 'roles', 'alice') },
      { id: 'ws-alpha', title: 'Alpha Project', path: alpha },
      { id: 'ws-alpha-role', title: 'role-dir', path: alphaRole },
      { id: 'ws-beta', title: '', path: beta },
    ])
    const superagents: Superagent[] = [
      { id: 'alice', name: 'Alice', role: 'specialist', isRoot: true, level: 0, layer: 'pm', createdAt: '' },
      { id: 'pm-alpha', name: 'Alpha PM', role: 'specialist', layer: 'pm', resident: true, directory: alpha, workspaceId: 'ws-alpha', createdAt: '' },
      { id: 'dev-beta', name: 'Beta Dev', role: 'specialist', layer: 'specialist', resident: true, directory: beta, createdAt: '' },
    ]
    expect(listLocalWorkspaces(registry, stateDir, superagents)).toEqual([
      { id: 'ws-alpha', title: 'Alpha Project', path: alpha, residentPmId: 'pm-alpha', residentPmName: 'Alpha PM' },
      { id: 'ws-beta', title: 'beta', path: beta },
    ])
    // Partial mock without list() fails open to empty list.
    expect(listLocalWorkspaces({}, stateDir, superagents)).toEqual([])
  })

  it('resolves workspaceId, rejects unknown or mismatched workspaceId/directory, and auto-links matching directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'ws-resolve-'))
    dirs.push(root)
    const stateDir = join(root, 'state')
    const alpha = join(root, 'alpha')
    const other = join(root, 'other')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(alpha, { recursive: true })
    mkdirSync(other, { recursive: true })

    const registry = fakeRegistry([{ id: 'ws-alpha', title: 'Alpha', path: alpha }])
    expect(resolveLocalWorkspaceBinding(registry, stateDir, { workspaceId: 'ws-alpha' }))
      .toEqual({ workspaceId: 'ws-alpha', directory: alpha })
    expect(resolveLocalWorkspaceBinding(registry, stateDir, { workspaceId: 'ws-alpha', directory: alpha }))
      .toEqual({ workspaceId: 'ws-alpha', directory: alpha })
    expect(() => resolveLocalWorkspaceBinding(registry, stateDir, { workspaceId: 'ws-missing' }))
      .toThrow(/Unknown local DSH workspace: ws-missing/)
    expect(() => resolveLocalWorkspaceBinding(registry, stateDir, { workspaceId: 'ws-alpha', directory: other }))
      .toThrow(/does not match directory/)

    // Directory-only auto-associates matching local workspace, and passes through unmatched directories cleanly.
    expect(resolveLocalWorkspaceBinding(registry, stateDir, { directory: alpha }))
      .toEqual({ workspaceId: 'ws-alpha', directory: alpha })
    expect(resolveLocalWorkspaceBinding(registry, stateDir, { directory: other }))
      .toEqual({ directory: other })

    // Update helper clears stale workspaceId when moving to an unbound directory and refuses conflicting workspaceId + directory:null.
    const resolve = (input: { workspaceId?: string; directory?: string }) =>
      resolveLocalWorkspaceBinding(registry, stateDir, input)
    expect(resolveWorkspaceUpdate(resolve, { directory: other }, { workspaceId: 'ws-alpha', directory: alpha }))
      .toEqual({ directory: other, workspaceId: null })
    expect(() => resolveWorkspaceUpdate(resolve, { workspaceId: 'ws-alpha', directory: null }))
      .toThrow(WorkspaceBindingError)
  })
})

describe('Bob lead_team_create_superagent schema & prompt contract', () => {
  it('rejects manual id input (strict schema) and auto-generates id cleanly', async () => {
    const { repo, engine } = engineHarness()
    const tools = leadTeamTools({
      engine,
      store: { team: repo.team },
      leadId: 'bob',
      rooms: { ensure: async team => team, postPerson: async () => { throw new Error('unused') } },
    })
    const createTool = tools.find(item => item.name === 'lead_team_create_superagent')!
    expect(() => createTool.schema.parse({ id: 'manual-slug', name: 'Alpha PM' })).toThrow()
    expect(() => createTool.schema.parse({ name: 'Bad Host PM', host: 'invalid-host' })).toThrow()

    const parsed = createTool.schema.parse({ name: 'Alpha PM', host: 'host:studio-1' })
    const result = await createTool.execute(parsed, new AbortController().signal) as { superagent: Superagent }
    expect(result.superagent.id).toMatch(/^sa-[0-9a-f-]{36}$/i)
    expect(result.superagent.name).toBe('Alpha PM')
    expect(result.superagent.host).toBe('host:studio-1')
  })

  it('aligns prompts/orchestrator.md to capability packs and concise PM hiring guidance', () => {
    expect(masterPrompt).not.toMatch(/Layer A|Layer B|task_\*/)
    expect(masterPrompt).toContain('`communication` pack only')
    expect(masterPrompt).toContain('`delegation`')
    expect(masterPrompt).toContain('`planning`')
    expect(masterPrompt).toContain('`observability`')
    expect(masterPrompt).toContain('`cua_run_code`')
    expect(masterPrompt).toContain('orchestrator_read workspaces')
    expect(masterPrompt).toContain('Never ask for a slug/id')
    expect(masterPrompt).toContain('edit code')
    expect(masterPrompt.length).toBeLessThan(1600)
  })
})

describe('Runtime HTTP, orchestrator_read, Bob tools, promote, and persona integration', () => {
  let h: Host | undefined
  const extraDirs: string[] = []
  afterEach(async () => {
    if (h) { await h.stop(); h = undefined }
    for (const dir of extraDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('exposes local DSH workspaces over GET workspaces & orchestrator_read workspaces and binds workspaceId/host across HTTP, Bob tools, promote, and persona', async () => {
    h = await startRuntime(undefined, {
      nativeSessions: true,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId,
        extractor: 'fallback',
        totalTurns: 1,
        includedTurns: 1,
        charCount: 16,
        markdown: '# Handoff summary',
      }),
    })
    const root = mkdtempSync(join(tmpdir(), 'dsh-ws-int-'))
    extraDirs.push(root)
    const projectA = join(root, 'repo-alpha')
    const projectB = join(root, 'repo-beta')
    mkdirSync(projectA, { recursive: true })
    mkdirSync(projectB, { recursive: true })

    const entries: LocalWorkspaceEntry[] = [
      { id: 'ws-state', title: 'state', path: h.directory },
      { id: 'ws-alpha', title: 'Repo Alpha', path: projectA },
      { id: 'ws-beta', title: 'Repo Beta', path: projectB },
    ]
    Object.assign(h.workspaceRegistry, {
      list: () => entries,
      get: (id: string) => entries.find(item => item.id === id),
    })

    // 1. Initially both local project workspaces are visible and unoccupied; stateDir is filtered out.
    const initialHttp = await h.api('GET', 'workspaces')
    expect(initialHttp).toEqual({
      status: 200,
      body: {
        workspaces: [
          { id: 'ws-alpha', title: 'Repo Alpha', path: projectA },
          { id: 'ws-beta', title: 'Repo Beta', path: projectB },
        ],
      },
    })
    const initialRead = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'workspaces' }) as {
      items: Record<string, unknown>[]
      next_offset: number | null
    }
    expect(initialRead).toEqual({
      items: [
        { id: 'ws-alpha', title: 'Repo Alpha', path: projectA },
        { id: 'ws-beta', title: 'Repo Beta', path: projectB },
      ],
      next_offset: null,
    })

    // 2. Bob hires a PM using workspace_id (auto-generated native session id, no manual id allowed) + reserved host.
    await expect(h.runTool(h.runtime.masterId, 'lead_team_create_superagent', {
      id: 'manual-id',
      name: 'Should Fail',
    })).rejects.toThrow()
    const hired = await h.runTool(h.runtime.masterId, 'lead_team_create_superagent', {
      name: 'Alpha PM',
      workspace_id: 'ws-alpha',
      host: 'host:macbook-air',
    }) as { superagent: Superagent }
    expect(hired.superagent.id).toMatch(/^sa-/)
    expect(hired.superagent.sessionId).toMatch(/^session-native-/)
    expect(hired.superagent.workspaceId).toBe('ws-alpha')
    expect(hired.superagent.directory).toBe(projectA)
    expect(hired.superagent.host).toBe('host:macbook-air')

    // 3. Resident persona prompt surfaces workspaceId and host concisely alongside directory.
    const pmSection = h.sections.get(hired.superagent.sessionId!)!({})
    expect(pmSection).toContain(`Project directory you are responsible for: ${projectA}`)
    expect(pmSection).toContain('Bound local DSH workspace ID: ws-alpha')
    expect(pmSection).toContain('Target host: host:macbook-air')

    // 4. Both GET workspaces and orchestrator_read workspaces now report Alpha PM occupancy.
    const occupiedHttp = await h.api('GET', 'workspaces')
    expect(occupiedHttp.body).toEqual({
      workspaces: [
        { id: 'ws-alpha', title: 'Repo Alpha', path: projectA, residentPmId: hired.superagent.id, residentPmName: 'Alpha PM' },
        { id: 'ws-beta', title: 'Repo Beta', path: projectB },
      ],
    })
    const occupiedRead = await h.runTool(h.runtime.masterId, 'orchestrator_read', { resource: 'workspaces' })
    expect(occupiedRead).toEqual({
      items: [
        { id: 'ws-alpha', title: 'Repo Alpha', path: projectA, resident_pm_id: hired.superagent.id, resident_pm_name: 'Alpha PM' },
        { id: 'ws-beta', title: 'Repo Beta', path: projectB },
      ],
      next_offset: null,
    })

    // 5. HTTP POST superagents: rejects unknown workspaceId (400), mismatched workspaceId+directory (400), bad host (400),
    // and auto-links workspaceId when matching directory is passed.
    expect(await h.api('POST', 'superagents', { name: 'Bad WS', workspaceId: 'ws-nope' }))
      .toMatchObject({ status: 400, body: { error: 'Unknown local DSH workspace: ws-nope' } })
    expect(await h.api('POST', 'superagents', { name: 'Mismatch', workspaceId: 'ws-beta', directory: projectA }))
      .toMatchObject({ status: 400, body: { error: expect.stringContaining('does not match directory') } })
    expect(await h.api('POST', 'superagents', { name: 'Bad Host', host: 'not-a-host' }))
      .toMatchObject({ status: 400 })

    const createdViaDir = await h.api('POST', 'superagents', { name: 'Beta PM', directory: projectB, host: 'host:office-mac' })
    expect(createdViaDir.status).toBe(200)
    const betaId = String(createdViaDir.body.id)
    const listed = await h.api('GET', 'superagents')
    const betaRow = (listed.body.superagents as Record<string, unknown>[]).find(row => row.id === betaId)
    expect(betaRow).toMatchObject({ id: betaId, directory: projectB, workspaceId: 'ws-beta', host: 'host:office-mac' })

    // 6. HTTP POST superagents/:id updates and clears workspaceId and host cleanly.
    expect(await h.api('POST', `superagents/${betaId}`, { host: null })).toEqual({ status: 200, body: { id: betaId } })
    expect(h.runtime.store.team.superagents.get(betaId)?.host).toBeUndefined()
    expect(await h.api('POST', `superagents/${betaId}`, { host: 'bad' })).toMatchObject({ status: 400 })
    expect(await h.api('POST', `superagents/${betaId}`, { workspaceId: null })).toEqual({ status: 200, body: { id: betaId } })
    expect(h.runtime.store.team.superagents.get(betaId)?.workspaceId).toBeUndefined()
    expect(await h.api('POST', `superagents/${betaId}`, { workspaceId: 'ws-beta' })).toEqual({ status: 200, body: { id: betaId } })
    expect(h.runtime.store.team.superagents.get(betaId)).toMatchObject({ workspaceId: 'ws-beta', directory: projectB })

    // 7. Promote via PUT sessions/:sessionId/resident binds workspaceId & host and resolves directory.
    await h.controller.create({ sessionId: 'session-ordinary-1', workspaceId: h.directory })
    const promoted = await h.api('PUT', 'sessions/session-ordinary-1/resident', {
      name: 'Beta Specialist',
      layer: 'specialist',
      roleKind: 'developer',
      workspaceId: 'ws-beta',
      host: 'host:dev-box',
    })
    expect(promoted).toMatchObject({
      status: 200,
      body: {
        resident: true,
        directory: projectB,
        workspaceId: 'ws-beta',
        host: 'host:dev-box',
      },
    })
    const promotedId = String(promoted.body.id)
    expect(h.runtime.store.team.superagents.get(promotedId)).toMatchObject({
      directory: projectB,
      workspaceId: 'ws-beta',
      host: 'host:dev-box',
    })

    // 8. Promote via POST superagents/promote also resolves workspaceId and validates/persists host.
    await h.controller.create({ sessionId: 'session-ordinary-2', workspaceId: h.directory })
    const promotedPost = await h.api('POST', 'superagents/promote', {
      sourceSessionId: 'session-ordinary-2',
      name: 'Alpha Specialist',
      layer: 'specialist',
      roleKind: 'tester',
      workspaceId: 'ws-alpha',
      host: 'host:qa-node',
    })
    expect(promotedPost).toMatchObject({
      status: 200,
      body: {
        directory: projectA,
        workspaceId: 'ws-alpha',
        host: 'host:qa-node',
      },
    })
  })
})
