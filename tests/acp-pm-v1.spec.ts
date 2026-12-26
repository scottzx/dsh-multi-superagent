/**
 * acp-pm/v1 finalized contract: the `pm` capability pack, SessionCapabilities roleKind/roleId identity, the
 * WorkbenchClient capability echo/backfill contract and private pm_scope_* RPCs, and the PM Scope path/sync layer.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, checkedSessionCapabilities, superagentSessionCapabilities,
  type Policy, type SessionCapabilities, type Superagent } from '../src/core/index.ts'
import { DEFAULT_ONEAGENTS_TOOL_CATALOG, defaultPackIdsForRole, resolveBobCatalogTools, resolvePacks,
  type OneAgentsToolCatalog } from '../src/app/tool-catalog.ts'
import { WorkbenchClient, WorkbenchHttpError,
  type WorkbenchPmScopeRecord, type WorkbenchSessionCapabilityDeclareRequest, type WorkspaceDecision } from '../src/app/workbench-client.ts'
import { isTemporaryIsolationWorktree, normalizePmScopePath, PmScopeSync, type PmScopeSyncHost }
  from '../src/app/pm-scope-sync.ts'
import { buildWorkspaceTree, canonicalWorkspacePath } from '../src/core/index.ts'
import { WorkspaceRosterService, type WorkspaceRosterHost } from '../src/app/workspace-roster.ts'
import { gitEnv } from './fixtures/git.ts'

const cleanup: string[] = []
afterEach(() => { for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function tempDir(prefix = 'acp-pm-v1-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanup.push(dir)
  return dir
}
const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000,
  gate: () => ({ admissible: false, reason: 'n/a' }), revalidate: () => true, admitsInferred: () => false })
function engine(): Engine {
  const repo = new MemoryRepositories()
  return new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
}
function pm(id: string, directory: string, extra: Partial<Superagent> = {}): Superagent {
  return { id, name: id.toUpperCase(), role: 'specialist', layer: 'pm', level: 1, directory,
    sessionCapabilities: { pm: true, resident: true, homeCwd: directory, roleKind: 'pm', roleId: id },
    createdAt: '2026-01-01T00:00:00.000Z', ...extra }
}

describe('acp-pm/v1 tool catalog', () => {
  it('defines the pm pack with issue/pr and the five default roles', () => {
    const pack = DEFAULT_ONEAGENTS_TOOL_CATALOG.packs.find(item => item.id === 'pm')
    expect(pack).toBeDefined()
    expect(pack!.tools).toEqual(['issue', 'pr'])
    expect(pack!.defaultFor).toEqual(['pm', 'specialist', 'org-builder', 'worker', 'short-lived'])
    expect(defaultPackIdsForRole(DEFAULT_ONEAGENTS_TOOL_CATALOG, 'companion')).toEqual(['communication', 'observability'])
    for (const role of ['pm', 'specialist', 'org-builder', 'worker', 'short-lived'] as const) {
      expect(defaultPackIdsForRole(DEFAULT_ONEAGENTS_TOOL_CATALOG, role)).toContain('pm')
    }
    expect(resolvePacks(DEFAULT_ONEAGENTS_TOOL_CATALOG, ['pm'])).toEqual({ packIds: ['pm'], tools: ['issue', 'pr'], skillIds: [] })
  })
  it('resolveBobCatalogTools allows exactly communication + pm and refuses every other pack and local tool', () => {
    expect(resolveBobCatalogTools(DEFAULT_ONEAGENTS_TOOL_CATALOG)).toEqual(expect.arrayContaining(['issue', 'pr', 'room_post']))
    const aggressive = {
      version: 1 as const,
      packs: [
        ...DEFAULT_ONEAGENTS_TOOL_CATALOG.packs.map(pack => pack.id === 'delegation' || pack.id === 'planning'
          || pack.id === 'observability' ? { ...pack, defaultFor: ['all', 'org-builder'] } : pack),
        { id: 'unknown', title: 'Unknown', tools: ['mystery'], defaultFor: ['all', 'org-builder'] },
        { id: 'pm', title: 'PM', tools: ['issue', 'pr', 'bash', 'read'], defaultFor: ['org-builder'] },
      ],
    } as unknown as OneAgentsToolCatalog
    const bob = resolveBobCatalogTools(aggressive)
    expect(bob).toEqual(expect.arrayContaining(['issue', 'pr', 'room_post']))
    for (const forbidden of ['task', 'todo', 'observe', 'mystery', 'bash', 'read']) expect(bob).not.toContain(forbidden)
  })
})

describe('acp-pm/v1 SessionCapabilities role identity', () => {
  it('validates roleKind/pm consistency and trims roleId 1..128', () => {
    const base: SessionCapabilities = { pm: true, resident: true, homeCwd: '/workspace/proj' }
    expect(checkedSessionCapabilities({ ...base, roleKind: 'alice', roleId: ' alice ' }, 'pm'))
      .toEqual({ ...base, roleKind: 'alice', roleId: 'alice' })
    expect(() => checkedSessionCapabilities({ ...base, roleKind: 'specialist' }, 'pm')).toThrow()
    expect(() => checkedSessionCapabilities({ ...base, roleKind: 'bob' }, 'pm')).toThrow()
    expect(() => checkedSessionCapabilities({ ...base, pm: false, roleKind: 'pm' }, 'specialist')).toThrow()
    expect(() => checkedSessionCapabilities({ ...base, roleKind: 'nobody' }, 'pm')).toThrow()
    expect(() => checkedSessionCapabilities({ ...base, roleId: '   ' }, 'pm')).toThrow()
    expect(() => checkedSessionCapabilities({ ...base, roleId: 'x'.repeat(129) }, 'pm')).toThrow()
  })
  it('allows a one-time roleKind/roleId backfill on an unchanged core triple and then freezes it', () => {
    const e = engine()
    const added = e.addSuperagent({ id: 'dev', name: 'Dev', role: 'specialist', layer: 'pm', level: 1,
      sessionCapabilities: { pm: true, resident: true, homeCwd: '/workspace/proj' }, createdAt: '' })
    expect(added.sessionCapabilities).toEqual({ pm: true, resident: true, homeCwd: '/workspace/proj' })
    const backfilled = e.updateSuperagent('dev', { sessionCapabilities: { pm: true, resident: true, homeCwd: '/workspace/proj',
      roleKind: 'pm', roleId: 'dev' } })
    expect(backfilled.sessionCapabilities).toEqual({ pm: true, resident: true, homeCwd: '/workspace/proj', roleKind: 'pm', roleId: 'dev' })
    expect(() => e.updateSuperagent('dev', { sessionCapabilities: { pm: true, resident: true, homeCwd: '/workspace/proj',
      roleKind: 'alice', roleId: 'dev' } })).toThrow()
    expect(() => e.updateSuperagent('dev', { sessionCapabilities: { pm: true, resident: true, homeCwd: '/workspace/proj' } })).toThrow()
    expect(() => e.updateSuperagent('dev', { sessionCapabilities: { pm: true, resident: true, homeCwd: '/workspace/proj',
      roleKind: 'pm', roleId: 'other' } })).toThrow()
  })
  it('declares alice/PM/specialist identities and Bob is declared with masterId in Sessions', () => {
    const e = engine()
    const alice = e.ensureAlice('/state', 'root-session')
    expect(alice.sessionCapabilities).toMatchObject({ roleKind: 'alice', roleId: alice.id })
    const p = e.addSuperagent({ id: 'p1', name: 'PM', role: 'specialist', layer: 'pm', createdAt: '' })
    expect(superagentSessionCapabilities(p, '/state')).toMatchObject({ roleKind: 'pm', roleId: 'p1' })
    const s = e.addSuperagent({ id: 's1', name: 'Spec', role: 'specialist', layer: 'specialist', createdAt: '' })
    expect(superagentSessionCapabilities(s, '/state')).toMatchObject({ roleKind: 'specialist', roleId: 's1' })
  })
})

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}
function transport(reply: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const stub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push({ url, init: init ?? {} })
    return await reply(url, init ?? {})
  }) as unknown as typeof fetch
  return { stub, calls }
}
const wb = (stub: typeof fetch, token = 'sa-token') => new WorkbenchClient({
  baseUrl: 'http://gw.test:36814', fetch: stub, readConfig: false, env: {}, superAgentToken: token })
const bodyOf = (call: { init: RequestInit }): Record<string, unknown> => JSON.parse(String(call.init.body)) as Record<string, unknown>
const headersOf = (call: { init: RequestInit }): Record<string, string> => (call.init.headers ?? {}) as Record<string, string>
const rejection = (run: Promise<unknown>): Promise<unknown> => run.catch((error: unknown) => error)

describe('acp-pm/v1 WorkbenchClient capability declare + pm_scope_* RPCs', () => {
  it('sends roleKind/roleId when present and strictly echoes only the sent fields', async () => {
    const sent: WorkbenchSessionCapabilityDeclareRequest['capabilities'] = { pm: true, resident: true, homeCwd: '/workspace/proj', roleKind: 'pm', roleId: 'pm-1' }
    const { stub, calls } = transport(() => json(200, { result: { originSessionId: 'o1', capabilities: sent } }))
    const client = wb(stub)
    const input: WorkbenchSessionCapabilityDeclareRequest = { originSessionId: 'o1', host: 'dsh', sessionId: 's1', capabilities: sent }
    await client.sessionCapabilityDeclare(input)
    expect(bodyOf(calls[0]!)).toEqual({ method: 'session_capability_declare', params: input })
    for (const bad of [
      { originSessionId: 'o1', capabilities: { pm: true, resident: true, homeCwd: '/workspace/proj' } },
      { originSessionId: 'o1', capabilities: { ...sent, roleKind: 'alice' } },
      { originSessionId: 'o1', capabilities: { ...sent, extra: true } },
    ]) {
      const one = transport(() => json(200, { result: bad }))
      expect(await rejection(wb(one.stub).sessionCapabilityDeclare(input)))
        .toMatchObject({ code: 'invalid_session_capability_declaration_response' })
    }
  })
  it('allows the client cache one-time roleKind/roleId backfill and keeps later changes frozen', async () => {
    const core = { pm: true, resident: true, homeCwd: '/workspace/proj' }
    const base: WorkbenchSessionCapabilityDeclareRequest = { originSessionId: 'o1', host: 'dsh', sessionId: 's1', capabilities: core }
    const backfilled = { ...base, capabilities: { ...core, roleKind: 'pm' as const, roleId: 'pm-1' } }
    let replyCapabilities: unknown = core
    const reply = transport(() => json(200, { result: { originSessionId: 'o1', capabilities: replyCapabilities } }))
    const client2 = wb(reply.stub)
    await client2.sessionCapabilityDeclare(base)
    replyCapabilities = backfilled.capabilities
    await client2.sessionCapabilityDeclare(backfilled)
    expect(reply.calls).toHaveLength(2)
    await client2.sessionCapabilityDeclare(backfilled)
    expect(reply.calls).toHaveLength(2)
    expect(await rejection(client2.sessionCapabilityDeclare({ ...base, capabilities: { ...backfilled.capabilities, roleKind: 'alice' } })))
      .toMatchObject({ status: 409, code: 'session_capabilities_frozen' })
  })
  it('fails closed without ONEAGENTS_SUPERAGENT_TOKEN for every pm_scope_* RPC', async () => {
    const { stub, calls } = transport(() => json(200, {}))
    const client = wb(stub, '')
    for (const run of [
      () => client.pmScopeRegister({ scopeRoot: '/p' }), () => client.pmScopeUpdate({ scopeRoot: '/p' }),
      () => client.pmScopeArchive({ scopeRoot: '/p' }), () => client.pmScopeList({}),
    ]) expect(await rejection(run())).toMatchObject({ status: 0, code: 'missing_super_agent_token' })
    expect(calls).toHaveLength(0)
  })
  it('sends the x-1agents-superagent-token header and exact pm_scope params, and parses records/lists', async () => {
    const record: WorkbenchPmScopeRecord = { scopeRoot: '/p', parentScopeRoot: null, label: 'P', roleId: 'pm-1',
      status: 'active', linkedChildScopes: [] }
    const { stub, calls } = transport((_url, init) => {
      const b = JSON.parse(String(init.body)).method as string
      if (b === 'pm_scope_list') return json(200, [record])
      return json(200, record)
    })
    const client = wb(stub)
    await client.pmScopeRegister({ scopeRoot: '/p', label: 'P', roleId: 'pm-1', originSessionId: 'o1' })
    await client.pmScopeUpdate({ scopeRoot: '/p', parentScopeRoot: null, linkedChildScopes: ['/p/a'] })
    await client.pmScopeArchive({ scopeRoot: '/p', reason: 'stale' })
    await client.pmScopeList({ rootScope: '/p', includeArchived: true })
    expect(calls.map(call => bodyOf(call).method)).toEqual(['pm_scope_register', 'pm_scope_update', 'pm_scope_archive', 'pm_scope_list'])
    expect(headersOf(calls[0]!)).toMatchObject({ 'x-1agents-superagent-token': 'sa-token' })
    expect(bodyOf(calls[0]!).params).toEqual({ scopeRoot: '/p', label: 'P', roleId: 'pm-1', originSessionId: 'o1' })
    expect(bodyOf(calls[1]!).params).toMatchObject({ parentScopeRoot: null, linkedChildScopes: ['/p/a'] })
    expect(bodyOf(calls[2]!).params).toEqual({ scopeRoot: '/p', reason: 'stale' })
    expect(bodyOf(calls[3]!).params).toEqual({ rootScope: '/p', includeArchived: true })
    expect(await client.pmScopeList()).toEqual([record])
  })
  it('preserves the HTTP status and PM_* error code from the gateway', async () => {
    for (const [status, code] of [[409, 'PM_LINK_CYCLE'], [400, 'PM_SCOPE_UNREGISTERED'], [403, 'PM_ROLE_FORBIDDEN']] as const) {
      const { stub } = transport(() => json(status, { error: code, message: 'refused', retryable: false }))
      const failure = await rejection(wb(stub).pmScopeUpdate({ scopeRoot: '/p', parentScopeRoot: '/q' }))
      expect(failure).toBeInstanceOf(WorkbenchHttpError)
      expect(failure).toMatchObject({ status, code, message: 'refused' })
    }
  })
})

describe('acp-pm/v1 normalizePmScopePath', () => {
  it('realpaths, strips trailing slashes and refuses relative paths', () => {
    const dir = tempDir()
    expect(normalizePmScopePath(dir + '/')).toBe(realpathSync(dir))
    expect(normalizePmScopePath('relative/path')).toBeUndefined()
    const link = join(dir, 'link'); symlinkSync(dir, link)
    expect(normalizePmScopePath(link)).toBe(realpathSync(dir))
    expect(normalizePmScopePath(dir, { stateDir: dir })).toBeUndefined()
  })
  it('never folds a .git/worktree directory and refuses a temporary isolation worktree', () => {
    const dir = tempDir()
    const iso = join(dir, 'isolation-worktrees', 'abc', 'token'); mkdirSync(iso, { recursive: true })
    expect(isTemporaryIsolationWorktree(iso)).toBe(true)
    expect(normalizePmScopePath(iso, { stateDir: join(dir, 'state') })).toBeUndefined()
    const fakeSuffix = join(dir, '.worktrees', 'branch'); mkdirSync(fakeSuffix, { recursive: true })
    expect(normalizePmScopePath(fakeSuffix)).toBeUndefined()
    const gitDir = join(dir, 'repo'); mkdirSync(gitDir); writeFileSync(join(gitDir, '.git'), 'gitdir: /nonexistent\n')
    expect(normalizePmScopePath(gitDir)).toBeUndefined()
    // A real linked git worktree has a .git file: it is refused rather than folded back to the main repository.
    const repo = join(dir, 'real-repo'); mkdirSync(repo)
    const env = gitEnv({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' })
    execFileSync('git', ['init', '-q', repo], { env })
    execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-q', '-m', 'init'], { env })
    const wt = join(dir, 'wt'); execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'wt-branch', wt], { env })
    expect(normalizePmScopePath(wt)).toBeUndefined()
  })
})

interface ScopeCall { scopeRoot: string; originSessionId?: string; label?: string; roleId?: string
  parentScopeRoot?: string | null; linkedChildScopes?: string[]; reason?: string }
function scopeWorkbench() {
  const ok = async (input: ScopeCall) => ({ scopeRoot: input.scopeRoot, parentScopeRoot: null, label: 'x',
    roleId: null, status: 'active', linkedChildScopes: [] })
  return { hasSuperAgentToken: true, pmScopeRegister: vi.fn(ok), pmScopeUpdate: vi.fn(ok), pmScopeArchive: vi.fn(ok),
    pmScopeList: vi.fn(async () => [] as WorkbenchPmScopeRecord[]) }
}
function hostOf(stateDir: string, superagents: Superagent[], workbench = scopeWorkbench(),
  extra: Partial<PmScopeSyncHost> = {}): PmScopeSyncHost & { workbench: ReturnType<typeof scopeWorkbench>; warn: ReturnType<typeof vi.fn> } {
  return { stateDir, workbench: workbench as never, superagents: () => superagents,
    warn: vi.fn(), ...extra } as never
}

describe('acp-pm/v1 PmScopeSync', () => {
  it('replays two phases: shallow-to-deep register then parent/linkedChildScopes updates, excluding Alice/stateDir/specialist/archived', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const bases = tempDir('acp-pm-projects-')
    const root = join(bases, 'proj'); const frontend = join(root, 'frontend'); const elsewhere = join(bases, 'elsewhere')
    mkdirSync(frontend, { recursive: true }); mkdirSync(elsewhere, { recursive: true })
    const alice: Superagent = { id: 'alice', name: 'Alice', role: 'specialist', isRoot: true, level: 0, layer: 'pm',
      directory: stateDir, createdAt: '' }
    const roster: Superagent[] = [
      alice,
      pm('pm-root', root),
      pm('pm-fe', frontend, { parentSessionId: 'pm-root' }),
      pm('pm-link', elsewhere, { parentSessionId: 'pm-root' }),
      pm('pm-state', stateDir),
      { ...pm('specialist-shared', frontend), layer: 'specialist', sessionCapabilities: { pm: false, resident: true,
        homeCwd: frontend } },
      pm('pm-old', join(bases, 'old'), { status: 'archived' }),
    ]
    const wb = scopeWorkbench()
    const host = hostOf(stateDir, roster, wb)
    const sync = new PmScopeSync(host)
    await sync.replayOnStartup()
    const registered = wb.pmScopeRegister.mock.calls.map(call => (call[0] as { scopeRoot: string }).scopeRoot)
    expect(new Set(registered)).toEqual(new Set([root, frontend, elsewhere]))
    expect(registered.indexOf(root)).toBeLessThan(registered.indexOf(frontend))
    expect(registered).not.toContain(stateDir)
    expect(registered).not.toContain(join(bases, 'old'))
    expect(new Set(wb.pmScopeRegister.mock.calls.map(call => call[0].originSessionId)))
      .toEqual(new Set(['superagent-pm-root', 'superagent-pm-fe', 'superagent-pm-link']))
    // Non-physical parent is represented as a linkedChildScopes edge on the parent.
    expect(wb.pmScopeUpdate.mock.calls.some(call => call[0].scopeRoot === root
      && Array.isArray(call[0].linkedChildScopes) && call[0].linkedChildScopes.includes(elsewhere))).toBe(true)
    expect(wb.pmScopeUpdate.mock.calls.some(call => call[0].scopeRoot === frontend
      && (call[0] as { parentScopeRoot?: string }).parentScopeRoot === root)).toBe(true)
    expect(wb.pmScopeArchive).not.toHaveBeenCalled()
    // Idempotent: a second replay repeats the same idempotent calls and does not throw.
    await sync.replayOnStartup()
    expect(wb.pmScopeRegister.mock.calls.length).toBe(registered.length * 2)
  })
  it('is warn-only without a token or an unreachable gateway and never blocks startup', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const root = join(tempDir('acp-pm-projects-'), 'proj'); mkdirSync(root, { recursive: true })
    const roster = [pm('pm-1', root)]
    const noToken = scopeWorkbench(); noToken.hasSuperAgentToken = false
    const warn = vi.fn(); const sync = new PmScopeSync(hostOf(stateDir, roster, noToken, { warn }))
    await expect(sync.replayOnStartup()).resolves.toBeUndefined()
    expect(noToken.pmScopeRegister).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ONEAGENTS_SUPERAGENT_TOKEN'))

    const offline = scopeWorkbench()
    offline.pmScopeRegister.mockRejectedValue(new Error('gateway offline'))
    offline.pmScopeList.mockRejectedValue(new Error('gateway offline'))
    const warn2 = vi.fn(); const sync2 = new PmScopeSync(hostOf(stateDir, roster, offline, { warn: warn2 }))
    await expect(sync2.replayOnStartup()).resolves.toBeUndefined()
    expect(warn2).toHaveBeenCalled()
  })
  it('hooks add/update/promote to register and only archive on an explicit archive, never on disabled or rotation', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const root = join(tempDir('acp-pm-projects-'), 'proj'); mkdirSync(root, { recursive: true })
    const member = pm('pm-1', root)
    const wb = scopeWorkbench(); const host = hostOf(stateDir, [member], wb); const sync = new PmScopeSync(host)
    await sync.onSuperagentAdded(member)
    expect(wb.pmScopeRegister).toHaveBeenCalledWith(expect.objectContaining({ scopeRoot: root, roleId: 'pm-1', label: 'PM-1' }))
    await sync.onSuperagentUpdated({ ...member, name: 'Renamed' })
    expect(wb.pmScopeUpdate.mock.calls.some(call => (call[0] as { label?: string }).label === 'Renamed')).toBe(true)
    await sync.onWorkspacePromoted(member)
    expect(wb.pmScopeArchive).not.toHaveBeenCalled()
    await sync.onWorkspaceArchived(member)
    expect(wb.pmScopeArchive).toHaveBeenCalledWith(expect.objectContaining({ scopeRoot: root }))
    wb.pmScopeArchive.mockClear(); wb.pmScopeRegister.mockClear()
    // Disabled (not archived) never triggers pm_scope_archive; neither does a session rotation update.
    await sync.syncSuperagent({ ...member, disabled: { at: 'x', by: 'y' } })
    await sync.onSuperagentUpdated({ ...member, sessionHistory: [{ sessionId: 'old', startedAt: '2026-01-01' }] })
    expect(wb.pmScopeArchive).not.toHaveBeenCalled()
  })
})


describe('acp-pm/v1 workspace roster PM Scope hooks', () => {
  function rosterHarness(activityCwd: string) {
    const e = engine()
    const saved = new Map<string, unknown>()
    const kv = { get: <V>(key: unknown) => saved.get(key as string) as V | undefined,
      set: <V>(key: unknown, value: V) => { saved.set(key as string, value) } }
    const onWorkspaceArchived = vi.fn(async () => {})
    const onWorkspacePromoted = vi.fn(async () => {})
    const activity = vi.fn(async () => ({ deviceId: 'local', archiveAfterMs: 1, items: [
      { key: 'k', deviceId: 'local', cwd: canonicalWorkspacePath(activityCwd), lastActivatedAt: '2020-01-01T00:00:00.000Z', archived: true },
    ] }))
    const decideWorkspace = vi.fn(async (_id: string, input: { choice: string }) => ({
      decisionId: 'd1', deviceId: 'local', cwd: promoteCwd, key: 'k', status: 'decided', choice: input.choice,
      createdAt: '2026-01-01T00:00:00.000Z', triggerJobIds: [],
    } as unknown as WorkspaceDecision))
    const host: WorkspaceRosterHost = { engine: e, kv: kv as never, rootHome: '/alice', buildTree: buildWorkspaceTree,
      workbench: { activity, decisions: vi.fn(), decideWorkspace } as never, archiveAfterMs: 1,
      pmScopeSync: { onWorkspaceArchived, onWorkspacePromoted } }
    return { e, service: new WorkspaceRosterService(host), onWorkspaceArchived, onWorkspacePromoted }
  }
  const promoteCwd = join(tmpdir(), 'acp-pm-v1-promote-target')
  it('fires onWorkspaceArchived for a stale 30-day archive and onWorkspacePromoted for a workspace promote', async () => {
    const dir = tempDir('acp-pm-roster-')
    const { e, service, onWorkspaceArchived, onWorkspacePromoted } = rosterHarness(dir)
    e.addSuperagent(pm('old-pm', dir))
    await service.refreshActivity()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(onWorkspaceArchived).toHaveBeenCalledWith(expect.objectContaining({ id: 'old-pm' }))

    mkdirSync(promoteCwd, { recursive: true })
    const result = await service.decide('d1', 'promote')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(result.superagent?.layer).toBe('pm')
    expect(onWorkspacePromoted).toHaveBeenCalledWith(expect.objectContaining({ id: result.superagent?.id }))
  })
})
