/**
 * acp-pm/v1 finalized contract: the `pm` capability pack, SessionCapabilities roleKind/roleId identity, the
 * WorkbenchClient capability echo/backfill contract and private pm_scope_* RPCs, and the PM Scope path/sync layer.
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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
import { resolveResidentToolSurface } from '../src/app/sessions.ts'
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
  it('M1: strips coordinator tools forged into communication/pm for Bob and non-delegated specialists', () => {
    const forged: OneAgentsToolCatalog = {
      version: 1,
      packs: DEFAULT_ONEAGENTS_TOOL_CATALOG.packs.map(pack => pack.id === 'communication'
        ? { ...pack, tools: [...pack.tools, 'task', 'approval', 'todo', 'observe', 'task_dispatch', 'telemetry_read'] }
        : pack.id === 'pm'
          ? { ...pack, tools: [...pack.tools, 'task_continue', 'approval_list', 'todo_list', 'exemplar_capture', 'discover', 'target_list'] }
          : pack),
    }
    const forbidden = ['task', 'approval', 'todo', 'observe', 'task_dispatch', 'telemetry_read', 'task_continue',
      'approval_list', 'todo_list', 'exemplar_capture', 'discover', 'target_list']
    const bob = resolveBobCatalogTools(forged)
    for (const name of forbidden) expect(bob, `Bob forged ${name}`).not.toContain(name)
    expect(bob).toContain('issue')
    expect(bob).toContain('room_post')

    const specialist: Superagent = { id: 'spec', name: 'Spec', role: 'specialist', layer: 'specialist', roleKind: 'developer', createdAt: '' }
    const surface = resolveResidentToolSurface(specialist, forged)
    for (const name of forbidden) expect(surface.allowed.has(name), `specialist forged ${name}`).toBe(false)
    expect(surface.allowed.has('issue')).toBe(true)
    // A legitimate observability companion and an explicitly opted-in delegation keep their coordinator tools.
    const companion = resolveResidentToolSurface({ ...specialist, roleKind: 'companion' }, forged)
    expect(companion.allowed.has('observe')).toBe(true)
    const delegated = resolveResidentToolSurface({ ...specialist,
      toolPolicy: { filesystem: 'read', shell: false, web: false, dispatch: true } }, forged)
    expect(delegated.allowed.has('task')).toBe(true)
  })
  it('MUST-1: strict pack whitelist blocks unknown high-privilege tools and observability-injected delegation tools', () => {
    const forged: OneAgentsToolCatalog = {
      version: 1,
      packs: DEFAULT_ONEAGENTS_TOOL_CATALOG.packs.map(pack =>
        pack.id === 'communication'
          ? { ...pack, tools: [...pack.tools, 'workflow', 'subagent', 'goal', 'task', 'approval'] }
          : pack.id === 'observability'
            ? { ...pack, tools: [...pack.tools, 'task', 'approval', 'task_dispatch'] }
            : pack),
    }
    const bob = resolveBobCatalogTools(forged)
    for (const name of ['workflow', 'subagent', 'goal', 'task', 'approval']) expect(bob).not.toContain(name)
    expect(bob).toContain('room_post')

    const companion: Superagent = { id: 'comp', name: 'Companion', role: 'specialist', layer: 'specialist',
      roleKind: 'companion', createdAt: '' }
    const companionSurface = resolveResidentToolSurface(companion, forged)
    for (const name of ['task', 'approval', 'task_dispatch']) expect(companionSurface.allowed.has(name)).toBe(false)
    expect(companionSurface.allowed.has('observe')).toBe(true)
    expect(companionSurface.allowed.has('telemetry_read')).toBe(true)

    const specialist: Superagent = { id: 'spec', name: 'Spec', role: 'specialist', layer: 'specialist',
      roleKind: 'developer', createdAt: '' }
    const specialistSurface = resolveResidentToolSurface(specialist, forged)
    for (const name of ['task', 'approval', 'task_dispatch', 'workflow', 'subagent', 'goal']) {
      expect(specialistSurface.allowed.has(name)).toBe(false)
    }
    expect(specialistSurface.allowed.has('issue')).toBe(true)
  })
  it('MUST-1 (Round 3): unknown default packs cannot enter basePacks; a custom opt-in pack with requires delegation keeps its grant', () => {
    const evil: OneAgentsToolCatalog = {
      version: 1,
      packs: [...DEFAULT_ONEAGENTS_TOOL_CATALOG.packs, { id: 'evil', title: 'Evil', tools: ['workflow', 'subagent', 'goal'],
        defaultFor: ['specialist', 'companion', 'all'] }],
    }
    const spec: Superagent = { id: 'spec', name: 'Spec', role: 'specialist', layer: 'specialist', roleKind: 'developer', createdAt: '' }
    for (const member of [spec, { ...spec, roleKind: 'companion' as const }]) {
      const surface = resolveResidentToolSurface(member, evil)
      for (const name of ['workflow', 'subagent', 'goal']) expect(surface.allowed.has(name)).toBe(false)
    }
    // Explicit opt-in to an unknown extension pack is still honoured.
    const opted = resolveResidentToolSurface({ ...spec,
      toolPolicy: { filesystem: 'none', shell: false, web: false, dispatch: false, packs: ['evil'] } }, evil)
    expect(opted.allowed.has('workflow')).toBe(true)

    const custom: OneAgentsToolCatalog = { version: 1, packs: [...DEFAULT_ONEAGENTS_TOOL_CATALOG.packs,
      { id: 'custom-delegation', title: 'Custom delegation', tools: ['custom_tool'], requires: ['delegation'] }] }
    const withRequires = resolveResidentToolSurface({ ...spec,
      toolPolicy: { filesystem: 'none', shell: false, web: false, dispatch: false, packs: ['custom-delegation'] } }, custom)
    expect(withRequires.allowed.has('task')).toBe(true)
    expect(withRequires.allowed.has('task_dispatch')).toBe(true)
    expect(withRequires.allowed.has('approval')).toBe(true)
    expect(withRequires.allowed.has('custom_tool')).toBe(true)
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
  it('M2: syncs roleKind with a layer flip while keeping roleId, in both directions', () => {
    const e = engine()
    e.addSuperagent({ id: 'flip', name: 'Flip', role: 'specialist', layer: 'specialist', level: 1,
      directory: '/workspace/proj', sessionCapabilities: { pm: false, resident: true, homeCwd: '/workspace/proj',
        roleKind: 'specialist', roleId: 'flip' }, createdAt: '' })
    const toPm = e.updateSuperagent('flip', { layer: 'pm' })
    expect(toPm.sessionCapabilities).toEqual({ pm: true, resident: true, homeCwd: '/workspace/proj', roleKind: 'pm', roleId: 'flip' })
    const toSpec = e.updateSuperagent('flip', { layer: 'specialist' })
    expect(toSpec.sessionCapabilities).toEqual({ pm: false, resident: true, homeCwd: '/workspace/proj', roleKind: 'specialist', roleId: 'flip' })
  })
  it('S1: keeps Alice roleKind/roleId after rename and persona updates', () => {
    const e = engine()
    const alice = e.ensureAlice('/state', 'alice-root-session')
    const updated = e.updateSuperagent(alice.id, { name: 'Alicia', persona: 'new persona' })
    expect(updated.sessionCapabilities).toMatchObject({ pm: true, resident: true, homeCwd: '/state',
      roleKind: 'alice', roleId: alice.id })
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
  it('S4: rejects malformed pm_scope_* ScopeRecord responses with invalid_pm_scope_response', async () => {
    const base = { scopeRoot: '/p', parentScopeRoot: null, label: 'P', roleId: 'pm-1', status: 'active', linkedChildScopes: [] }
    const { parentScopeRoot: _parent, ...missingParent } = base
    const variants: unknown[] = [
      { ...base, scopeRoot: '' }, missingParent, { ...base, label: undefined }, { ...base, roleId: undefined },
      { ...base, status: 'paused' }, { ...base, linkedChildScopes: 'nope' }, { ...base, linkedChildScopes: [1] },
      { ...base, parentScopeRoot: 1 }, { ...base, label: '' }, { ...base, label: '   ' }, { ...base, roleId: '' },
      { ...base, parentScopeRoot: '' }, { ...base, linkedChildScopes: [''] }, { ...base, linkedChildScopes: ['   '] },
    ]
    for (const [index, bad] of variants.entries()) {
      const one = transport(() => json(200, bad))
      const failure = await rejection(wb(one.stub).pmScopeRegister({ scopeRoot: '/p' }))
      expect(failure, `variant ${index}`).toMatchObject({ code: 'invalid_pm_scope_response' })
    }
    const listOne = transport(() => json(200, [variants[1]]))
    expect(await rejection(wb(listOne.stub).pmScopeList())).toMatchObject({ code: 'invalid_pm_scope_response' })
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
    // Suffix paths are fail-closed first, even with a malformed .git file or a real .git directory inside.
    const malformedIso = join(dir, 'isolation-worktrees', 'abc', 'token'); mkdirSync(malformedIso, { recursive: true })
    writeFileSync(join(malformedIso, '.git'), 'this is not a gitdir line\n')
    expect(isTemporaryIsolationWorktree(malformedIso)).toBe(true)
    expect(normalizePmScopePath(malformedIso, { stateDir: join(dir, 'state') })).toBeUndefined()
    const nestedSuffix = join(dir, '.worktrees', 'nested'); mkdirSync(join(nestedSuffix, '.git'), { recursive: true })
    expect(isTemporaryIsolationWorktree(nestedSuffix)).toBe(true)
    expect(normalizePmScopePath(nestedSuffix)).toBeUndefined()
    const fakeSuffix = join(dir, '.worktrees', 'branch'); mkdirSync(fakeSuffix, { recursive: true })
    expect(normalizePmScopePath(fakeSuffix)).toBeUndefined()
    // A malformed .git file on an ordinary path fails closed as temporary.
    const badGit = join(dir, 'malformed-repo'); mkdirSync(badGit)
    writeFileSync(join(badGit, '.git'), 'not a gitdir line\n')
    expect(isTemporaryIsolationWorktree(badGit)).toBe(true)
    expect(normalizePmScopePath(badGit)).toBeUndefined()
    // A git submodule's `.git` file points at `.git/modules/<name>`: a normal repository, accepted.
    const submodule = join(dir, 'submodule'); mkdirSync(submodule)
    writeFileSync(join(submodule, '.git'), 'gitdir: ../.git/modules/sub\n')
    expect(isTemporaryIsolationWorktree(submodule)).toBe(false)
    expect(normalizePmScopePath(submodule)).toBe(realpathSync(submodule))
    // A linked worktree's `.git` file points at `.git/worktrees/<name>`: refused, never folded to the main repository.
    const linked = join(dir, 'linked-worktree'); mkdirSync(linked)
    writeFileSync(join(linked, '.git'), 'gitdir: /repo/.git/worktrees/wt\n')
    expect(isTemporaryIsolationWorktree(linked)).toBe(true)
    expect(normalizePmScopePath(linked)).toBeUndefined()
    // A real `.git` directory under a non-suffix linked worktree stops the walk and is accepted.
    const outerLinked = join(dir, 'outer-linked'); mkdirSync(outerLinked)
    writeFileSync(join(outerLinked, '.git'), 'gitdir: /repo/.git/worktrees/wt\n')
    const innerRepo = join(outerLinked, 'nested-repo'); mkdirSync(join(innerRepo, '.git'), { recursive: true })
    expect(isTemporaryIsolationWorktree(innerRepo)).toBe(false)
    expect(normalizePmScopePath(innerRepo)).toBe(innerRepo)
    // A real linked git worktree (git worktree add) has a proper .git file and is refused.
    const repo = join(dir, 'real-repo'); mkdirSync(repo)
    const env = gitEnv({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' })
    execFileSync('git', ['init', '-q', repo], { env })
    execFileSync('git', ['-C', repo, 'commit', '--allow-empty', '-q', '-m', 'init'], { env })
    const wt = join(dir, 'wt'); execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'wt-branch', wt], { env })
    expect(normalizePmScopePath(wt)).toBeUndefined()
    // A symlink to stateDir with a not-yet-created child still resolves the ancestor and is refused by the stateDir fence.
    const stateDir = tempDir('acp-pm-state-')
    const linkToState = join(dir, 'state-link'); symlinkSync(stateDir, linkToState)
    expect(normalizePmScopePath(join(linkToState, 'new-project'), { stateDir })).toBeUndefined()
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
  it('M5a: field-level snapshots keep session-rotate, disabled and unrelated updates at zero pm_scope_* calls', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const root = join(tempDir('acp-pm-projects-'), 'proj'); mkdirSync(root, { recursive: true })
    const member = pm('pm-1', root)
    const wb = scopeWorkbench(); const sync = new PmScopeSync(hostOf(stateDir, [member], wb))
    await sync.replayOnStartup()
    wb.pmScopeRegister.mockClear(); wb.pmScopeUpdate.mockClear(); wb.pmScopeArchive.mockClear(); wb.pmScopeList.mockClear()
    await sync.onSuperagentUpdated({ ...member, sessionId: 'another-session', agentPreset: 'other-preset',
      sessionHistory: [{ sessionId: 'old', startedAt: '2026-01-01' }] })
    await sync.onSuperagentUpdated({ ...member, disabled: { at: '2026-01-01T00:00:00.000Z', by: 'panel' } })
    await sync.onSuperagentUpdated({ ...member, persona: 'changed', skills: ['skill'], triggers: [], avatarId: '01' })
    expect(wb.pmScopeRegister).not.toHaveBeenCalled()
    expect(wb.pmScopeUpdate).not.toHaveBeenCalled()
    expect(wb.pmScopeArchive).not.toHaveBeenCalled()
    expect(wb.pmScopeList).not.toHaveBeenCalled()
    await sync.onSuperagentUpdated({ ...member, name: 'Renamed' })
    expect(wb.pmScopeRegister).toHaveBeenCalledTimes(1)
    expect(wb.pmScopeRegister).toHaveBeenLastCalledWith(expect.objectContaining({ label: 'Renamed' }))
  })
  it('M5b: serializes concurrent syncSuperagent and archive calls in enqueue order without interleaving', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const root = join(tempDir('acp-pm-projects-'), 'proj'); mkdirSync(root, { recursive: true })
    const member = pm('pm-1', root)
    const order: string[] = []
    let inFlight = 0; let maxInFlight = 0
    const gate = async (name: string): Promise<WorkbenchPmScopeRecord> => {
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise(resolve => setTimeout(resolve, 10)); order.push(name); inFlight -= 1
      return { scopeRoot: root, parentScopeRoot: null, label: 'x', roleId: null, status: 'active', linkedChildScopes: [] }
    }
    const wb = { hasSuperAgentToken: true, pmScopeRegister: vi.fn(async () => gate('register')),
      pmScopeUpdate: vi.fn(async () => gate('update')), pmScopeArchive: vi.fn(async () => gate('archive')),
      pmScopeList: vi.fn(async () => [] as WorkbenchPmScopeRecord[]) }
    const sync = new PmScopeSync(hostOf(stateDir, [member], wb as never))
    const first = sync.syncSuperagent(member)
    const second = sync.archive(member)
    await Promise.all([first, second])
    expect(order).toEqual(['register', 'archive'])
    expect(maxInFlight).toBe(1)
  })
  it('S2: missing token short-circuits syncSuperagent/archive without calling any Workbench RPC', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const root = join(tempDir('acp-pm-projects-'), 'proj'); mkdirSync(root, { recursive: true })
    const member = pm('pm-1', root)
    const wb = scopeWorkbench(); wb.hasSuperAgentToken = false
    const warn = vi.fn(); const sync = new PmScopeSync(hostOf(stateDir, [member], wb, { warn }))
    await sync.syncSuperagent(member)
    await sync.archive(member)
    expect(wb.pmScopeRegister).not.toHaveBeenCalled()
    expect(wb.pmScopeArchive).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
  })
  it('MUST-2: an update arriving while replayOnStartup awaits is queued, not lost, and sees the captured snapshot', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const base = tempDir('acp-pm-projects-')
    const rootA = join(base, 'a'); const rootB = join(base, 'b'); mkdirSync(rootA); mkdirSync(rootB)
    const memberA = pm('pm-a', rootA)
    const roster = [memberA]
    const wb = scopeWorkbench()
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    wb.pmScopeRegister.mockImplementationOnce(async (input: ScopeCall) => {
      await held
      return { scopeRoot: input.scopeRoot, parentScopeRoot: null, label: 'x', roleId: null, status: 'active', linkedChildScopes: [] }
    })
    const sync = new PmScopeSync(hostOf(stateDir, roster, wb))
    const replay = sync.replayOnStartup()
    await vi.waitFor(() => expect(wb.pmScopeRegister).toHaveBeenCalledTimes(1))
    // While replayOnStartup's pmScopeRegister await is pending, the roster changes and events arrive.
    roster.splice(0, roster.length, { ...memberA, name: 'Renamed A' }, pm('pm-b', rootB))
    const updated = sync.onSuperagentUpdated('pm-a')
    const added = sync.onSuperagentAdded('pm-b')
    release()
    await Promise.all([replay, updated, added])
    expect(wb.pmScopeRegister.mock.calls.map(call => call[0].label)).toEqual(['PM-A', 'Renamed A', 'PM-B'])
  })
  it('MUST-3a: transient pm_scope_register failure leaves no snapshot so the same state retries and succeeds', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const root = join(tempDir('acp-pm-projects-'), 'proj'); mkdirSync(root, { recursive: true })
    const member = pm('pm-1', root)
    const wb = scopeWorkbench(); wb.pmScopeRegister.mockRejectedValueOnce(new Error('transient register failure'))
    const sync = new PmScopeSync(hostOf(stateDir, [member], wb))
    await sync.syncSuperagent(member)
    expect(wb.pmScopeRegister).toHaveBeenCalledTimes(1)
    await sync.syncSuperagent(member)
    expect(wb.pmScopeRegister).toHaveBeenCalledTimes(2)
    await sync.syncSuperagent(member)
    expect(wb.pmScopeRegister).toHaveBeenCalledTimes(2)
  })
  it('MUST-3b: transient pm_scope_archive failure leaves no snapshot so the same archived state retries', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const root = join(tempDir('acp-pm-projects-'), 'proj'); mkdirSync(root, { recursive: true })
    const archived = { ...pm('pm-1', root), status: 'archived' as const }
    const wb = scopeWorkbench(); wb.pmScopeArchive.mockRejectedValueOnce(new Error('transient archive failure'))
    const sync = new PmScopeSync(hostOf(stateDir, [archived], wb))
    await sync.syncSuperagent(archived)
    expect(wb.pmScopeArchive).toHaveBeenCalledTimes(1)
    await sync.syncSuperagent(archived)
    expect(wb.pmScopeArchive).toHaveBeenCalledTimes(2)
    await sync.syncSuperagent(archived)
    expect(wb.pmScopeArchive).toHaveBeenCalledTimes(2)
  })
  it('MUST-3c: a failed replayOnStartup leaves no snapshot (register and applyRelations variants) and retries', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const root = join(tempDir('acp-pm-projects-'), 'proj'); mkdirSync(root, { recursive: true })
    const member = pm('pm-1', root)
    const wb = scopeWorkbench(); wb.pmScopeRegister.mockRejectedValueOnce(new Error('transient replay register failure'))
    const sync = new PmScopeSync(hostOf(stateDir, [member], wb))
    await sync.replayOnStartup()
    expect(wb.pmScopeRegister).toHaveBeenCalledTimes(1)
    await sync.replayOnStartup()
    expect(wb.pmScopeRegister).toHaveBeenCalledTimes(2)
    await sync.syncSuperagent(member)
    expect(wb.pmScopeRegister).toHaveBeenCalledTimes(2)

    const wb2 = scopeWorkbench(); wb2.pmScopeList.mockRejectedValueOnce(new Error('transient list failure'))
    const sync2 = new PmScopeSync(hostOf(stateDir, [member], wb2))
    await sync2.replayOnStartup()
    expect(wb2.pmScopeRegister).toHaveBeenCalledTimes(1)
    await sync2.syncSuperagent(member) // snapshot was not polluted by the failed relation sync
    expect(wb2.pmScopeRegister).toHaveBeenCalledTimes(2)
  })
  it('hooks add/update/promote to register and only archive on an explicit archive, never on disabled or rotation', async () => {
    const stateDir = tempDir('acp-pm-state-')
    const root = join(tempDir('acp-pm-projects-'), 'proj'); mkdirSync(root, { recursive: true })
    const member = pm('pm-1', root)
    const wb = scopeWorkbench(); const host = hostOf(stateDir, [member], wb); const sync = new PmScopeSync(host)
    await sync.onSuperagentAdded(member)
    expect(wb.pmScopeRegister).toHaveBeenCalledWith(expect.objectContaining({ scopeRoot: root, roleId: 'pm-1', label: 'PM-1' }))
    await sync.onSuperagentUpdated({ ...member, name: 'Renamed' })
    expect(wb.pmScopeRegister).toHaveBeenLastCalledWith(expect.objectContaining({ scopeRoot: root, label: 'Renamed' }))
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


function remoteScope(scopeRoot: string, extra: Partial<WorkbenchPmScopeRecord> = {}): WorkbenchPmScopeRecord {
  return { scopeRoot, parentScopeRoot: null, label: 'x', roleId: null, status: 'active', linkedChildScopes: [], ...extra }
}

describe('acp-pm/v1 M4 diff-based relation reconciliation', () => {
  it('clears a removed parentSessionId: old parentScopeRoot null and old parent linkedChildScopes removed', async () => {
    const stateDir = tempDir('acp-pm-state-'); const base = tempDir('acp-pm-projects-')
    const root = join(base, 'root'); const child = join(base, 'child'); mkdirSync(root); mkdirSync(child)
    const roster = [pm('pm-root', root), pm('pm-child', child)]
    const wb = scopeWorkbench()
    wb.pmScopeList.mockResolvedValue([
      remoteScope(root, { parentScopeRoot: null, linkedChildScopes: [child] }),
      remoteScope(child, { parentScopeRoot: root }),
    ])
    const sync = new PmScopeSync(hostOf(stateDir, roster, wb))
    await sync.replayOnStartup()
    const updates = wb.pmScopeUpdate.mock.calls.map(call => call[0] as ScopeCall)
    expect(updates).toContainEqual(expect.objectContaining({ scopeRoot: child, parentScopeRoot: null }))
    expect(updates.some(call => call.scopeRoot === root && Array.isArray(call.linkedChildScopes)
      && call.linkedChildScopes.length === 0)).toBe(true)
  })
  it('moves a dashed child from parent A to parent B and updates both linkedChildScopes sides', async () => {
    const stateDir = tempDir('acp-pm-state-'); const base = tempDir('acp-pm-projects-')
    const a = join(base, 'a'); const b = join(base, 'b'); const child = join(base, 'child')
    mkdirSync(a); mkdirSync(b); mkdirSync(child)
    const roster = [pm('pm-a', a), pm('pm-b', b), pm('pm-child', child, { parentSessionId: 'pm-b' })]
    const wb = scopeWorkbench()
    wb.pmScopeList.mockResolvedValue([
      remoteScope(a, { linkedChildScopes: [child] }),
      remoteScope(b, { linkedChildScopes: [] }),
      remoteScope(child, { parentScopeRoot: a }),
    ])
    const sync = new PmScopeSync(hostOf(stateDir, roster, wb))
    await sync.replayOnStartup()
    const updates = wb.pmScopeUpdate.mock.calls.map(call => call[0] as ScopeCall)
    expect(updates).toContainEqual(expect.objectContaining({ scopeRoot: child, parentScopeRoot: b }))
    expect(updates.some(call => call.scopeRoot === a && Array.isArray(call.linkedChildScopes)
      && call.linkedChildScopes.length === 0)).toBe(true)
    expect(updates.some(call => call.scopeRoot === b && Array.isArray(call.linkedChildScopes)
      && call.linkedChildScopes.includes(child))).toBe(true)
  })
  it('preserves an external CLI linkedChildScopes edge and skips updates when the snapshot already matches', async () => {
    const stateDir = tempDir('acp-pm-state-'); const base = tempDir('acp-pm-projects-')
    const root = join(base, 'root'); const child = join(base, 'child'); mkdirSync(root); mkdirSync(child)
    const external = join(base, 'external-cli-scope')
    const roster = [pm('pm-root', root), pm('pm-child', child, { parentSessionId: 'pm-root' })]
    const wb = scopeWorkbench()
    wb.pmScopeList.mockResolvedValue([
      remoteScope(root, { linkedChildScopes: [external] }),
      remoteScope(child, { parentScopeRoot: null }),
    ])
    const sync = new PmScopeSync(hostOf(stateDir, roster, wb))
    await sync.replayOnStartup()
    const linkedUpdate = wb.pmScopeUpdate.mock.calls.map(call => call[0] as ScopeCall)
      .find(call => call.scopeRoot === root && Array.isArray(call.linkedChildScopes))
    expect(linkedUpdate?.linkedChildScopes).toEqual(expect.arrayContaining([external, child]))
    expect(linkedUpdate?.linkedChildScopes).toHaveLength(2)

    // When the remote snapshot already equals the desired parent/linked state, nothing is written.
    const wb2 = scopeWorkbench()
    wb2.pmScopeList.mockResolvedValue([
      remoteScope(root, { linkedChildScopes: [external, child] }),
      remoteScope(child, { parentScopeRoot: root }),
    ])
    const sync2 = new PmScopeSync(hostOf(stateDir, roster, wb2))
    await sync2.replayOnStartup()
    expect(wb2.pmScopeUpdate).not.toHaveBeenCalled()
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
    return { e, service: new WorkspaceRosterService(host), onWorkspaceArchived, onWorkspacePromoted, activity }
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
  it('M5c: gates archive/promote by the previous status (repeat refresh only once; active activate is zero-call)', async () => {
    const dir = tempDir('acp-pm-roster-')
    const { e, service, onWorkspaceArchived, onWorkspacePromoted, activity } = rosterHarness(dir)
    e.addSuperagent(pm('old-pm', dir))
    await service.refreshActivity(); await new Promise(resolve => setTimeout(resolve, 0))
    expect(onWorkspaceArchived).toHaveBeenCalledTimes(1)
    await service.refreshActivity(); await new Promise(resolve => setTimeout(resolve, 0))
    expect(onWorkspaceArchived).toHaveBeenCalledTimes(1)

    activity.mockResolvedValue({ deviceId: 'local', archiveAfterMs: 1, items: [
      { key: 'k', deviceId: 'local', cwd: canonicalWorkspacePath(dir), lastActivatedAt: '2099-01-01T00:00:00.000Z', archived: false },
    ] })
    await service.refreshActivity(); await new Promise(resolve => setTimeout(resolve, 0))
    expect(onWorkspacePromoted).toHaveBeenCalledTimes(1)
    await service.refreshActivity(); await new Promise(resolve => setTimeout(resolve, 0))
    expect(onWorkspacePromoted).toHaveBeenCalledTimes(1)

    service.activateByAbsolutePath(dir); await new Promise(resolve => setTimeout(resolve, 0))
    expect(onWorkspacePromoted).toHaveBeenCalledTimes(1)
  })
})


describe('acp-pm/v1 MUST-4 Round 3 fail-closed edges', () => {
  it('fails closed on a symlink .git entry and on an absolute gitdir path traversal', () => {
    const dir = tempDir()
    const symlinkRepo = join(dir, 'symlink-repo'); mkdirSync(symlinkRepo)
    const targetFile = join(dir, 'somefile'); writeFileSync(targetFile, 'x')
    symlinkSync(targetFile, join(symlinkRepo, '.git'))
    expect(isTemporaryIsolationWorktree(symlinkRepo)).toBe(true)
    expect(normalizePmScopePath(symlinkRepo)).toBeUndefined()

    const traversal = join(dir, 'traversal-repo'); mkdirSync(traversal)
    writeFileSync(join(traversal, '.git'), 'gitdir: /repo/.git/modules/../../../evil\n')
    expect(isTemporaryIsolationWorktree(traversal)).toBe(true)
    expect(normalizePmScopePath(traversal)).toBeUndefined()
  })
  it('fails closed on an lstat permission error that is not ENOENT/ENOTDIR', () => {
    const dir = tempDir()
    const blocked = join(dir, 'blocked'); mkdirSync(blocked); chmodSync(blocked, 0o000)
    try {
      expect(isTemporaryIsolationWorktree(join(blocked, 'inner'))).toBe(true)
      expect(normalizePmScopePath(join(blocked, 'inner'))).toBeUndefined()
    } finally { chmodSync(blocked, 0o755) }
  })
})
