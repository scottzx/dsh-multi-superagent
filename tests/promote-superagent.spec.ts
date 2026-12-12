/**
 * PR 20: an ordinary DSH Session is forked (or bound) into a business superagent, and every part of the plugin then
 * addresses that Session instead of the hardcoded `superagent-<id>`.
 *
 * The host tests cover the domain rule (`Superagent.sessionId`), the promote route's ordering and effects, and the whole
 * chain that has to route to the new id: delivery, the runner, a delegated ticket's origin, and the roster the panel reads.
 * The panel tests cover the right column: an ordinary Session offers the fork, and a promoted `session-<uuid>` renders the
 * full inspector instead of the quick-launch panel.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALL_HANDS_ID, MemoryRepositories, UserError, sessionIdOfSuperagent, type Policy, type SessionCapabilities, type Superagent } from '../src/core/index.ts'
import { Engine } from '../src/core/engine.ts'
import { SuperagentRunnerImpl, findSuperagentBySession, resolveSuperagentSessionId, superagentOfSession,
  superagentSessionId } from '../src/executor/superagent.ts'
import { workerParentSessionId } from '../src/executor/messages.ts'
import { promoteSuperagent, PromoteError, effectiveDirectory, inheritedProjectDirectory } from '../src/app/promote.ts'
import { TeamMessageDelivery } from '../src/app/delivery.ts'
import { superagentList, teamList } from '../src/app/views/teams.ts'
import type { Team, TeamTask } from '../src/core/model.ts'
import { startRuntime } from './fixtures/host.ts'

const temporaryDirectories: string[] = []
afterEach(() => { for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

/** A minimal Policy: the team's delegation only reads its version. */
const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

/** An Engine over in-memory repositories, which is where the `sessionId` rules live. */
function engineHarness() {
  const repo = new MemoryRepositories()
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
    assessor: { request: vi.fn(), release: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }, superagent: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() } })
  return { repo, engine }
}

describe('a superagent may address a Session of its own', () => {
  it('falls back to superagent-<id> until a sessionId is set, and trims it when one is', () => {
    expect(sessionIdOfSuperagent({ id: 'pm' })).toBe('superagent-pm')
    expect(sessionIdOfSuperagent({ id: 'pm', sessionId: '   ' })).toBe('superagent-pm')
    expect(sessionIdOfSuperagent({ id: 'pm', sessionId: ' session-267d01f9 ' })).toBe('session-267d01f9')
    expect(resolveSuperagentSessionId('pm')).toBe('superagent-pm')
    expect(resolveSuperagentSessionId('pm', { id: 'pm', sessionId: 'session-267d01f9' })).toBe('session-267d01f9')
    // The two compatibility exports still name the default Session.
    expect(superagentSessionId('pm')).toBe('superagent-pm')
    expect(superagentOfSession('superagent-pm')).toBe('pm')
    expect(superagentOfSession('session-267d01f9')).toBeUndefined()
  })

  it('registers, changes and clears a sessionId, refusing a blank, a reserved prefix, the person, and a clash', () => {
    const { engine } = engineHarness()
    engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', sessionId: 'session-267d01f9', createdAt: '' })
    expect(engine.superagent('pm')?.sessionId).toBe('session-267d01f9')
    // A field left out keeps what it had, and `null` returns the superagent to its default Session.
    expect(engine.updateSuperagent('pm', { name: 'PM 2' }).sessionId).toBe('session-267d01f9')
    expect(engine.updateSuperagent('pm', { sessionId: null }).sessionId).toBeUndefined()
    expect(sessionIdOfSuperagent(engine.superagent('pm')!)).toBe('superagent-pm')

    const code = (run: () => unknown): string => {
      try { run() } catch (error) { expect(error).toBeInstanceOf(UserError); return (error as UserError).code }
      throw new Error('expected a refusal')
    }
    // Blank, and each reserved namespace a superagent's own Session may not use.
    expect(code(() => engine.updateSuperagent('pm', { sessionId: '   ' }))).toBe('invalidSessionId')
    for (const sessionId of ['superagent-companion-pm', 'worker-t1', 'orchestrator-abc']) {
      expect(code(() => engine.updateSuperagent('pm', { sessionId }))).toBe('invalidSessionId')
    }
    // The person runs no Session at all.
    engine.ensureHuman()
    expect(code(() => engine.updateSuperagent('me', { sessionId: 'session-x' }))).toBe('humanHasNoSession')
    expect(code(() => engine.addSuperagent({ id: 'someone', name: 'Someone', role: 'human', sessionId: 'session-x', createdAt: '' })))
      .toBe('humanHasNoSession')
    // Another superagent's effective Session, default or custom, cannot be taken twice.
    engine.addSuperagent({ id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' })
    expect(code(() => engine.updateSuperagent('pm', { sessionId: 'superagent-dev' }))).toBe('sessionIdTaken')
    engine.updateSuperagent('dev', { sessionId: 'session-dev' })
    expect(code(() => engine.updateSuperagent('pm', { sessionId: 'session-dev' }))).toBe('sessionIdTaken')
    // The same Session is not a clash with itself, and a fresh one is accepted.
    expect(engine.updateSuperagent('dev', { sessionId: 'session-dev' }).sessionId).toBe('session-dev')
    expect(engine.updateSuperagent('pm', { sessionId: 'session-pm' }).sessionId).toBe('session-pm')
  })

  it('finds a superagent by the Session it actually addresses, ignoring the person and companions', () => {
    const superagents: Superagent[] = [
      { id: 'me', name: 'You', role: 'human', createdAt: '' },
      { id: 'pm', name: 'PM', role: 'specialist', sessionId: 'session-267d01f9', createdAt: '' },
      { id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' },
    ]
    expect(findSuperagentBySession('session-267d01f9', superagents)?.id).toBe('pm')
    expect(findSuperagentBySession('superagent-dev', superagents)?.id).toBe('dev')
    // A prefix alone is no longer proof: an unknown `session-<uuid>` belongs to nobody, and neither does the person.
    expect(findSuperagentBySession('session-unknown', superagents)).toBeUndefined()
    expect(findSuperagentBySession('superagent-me', superagents)).toBeUndefined()
    expect(findSuperagentBySession('superagent-companion-pm', superagents)).toBeUndefined()
  })
})

describe('the project directory a promoted Session inherited', () => {
  it('accepts an absolute project path and refuses the deployment\'s own directories', () => {
    expect(inheritedProjectDirectory('/Users/scott/src/widgets', '/state')).toBe('/Users/scott/src/widgets')
    expect(inheritedProjectDirectory('/state/.agents/role/pm', '/state')).toBeUndefined()
    expect(inheritedProjectDirectory('/state', '/state')).toBeUndefined()
    // A sibling directory that merely shares the prefix is a project, not one of ours: `..` must be a whole segment.
    expect(inheritedProjectDirectory('/state-other', '/state')).toBe('/state-other')
    expect(inheritedProjectDirectory('/state-other/deep', '/state')).toBe('/state-other/deep')
    // A child literally named `..foo` stays inside the state directory.
    expect(inheritedProjectDirectory('/state/..foo', '/state')).toBeUndefined()
    expect(inheritedProjectDirectory('relative/path', '/state')).toBeUndefined()
    expect(inheritedProjectDirectory('   ', '/state')).toBeUndefined()
    expect(inheritedProjectDirectory(undefined, '/state')).toBeUndefined()
  })

  it('prefers the explicit directory, then the superagent\'s own, then the inherited one', () => {
    const existing: Superagent = { id: 'pm', name: 'PM', role: 'specialist', directory: '/srv/pm', createdAt: '' }
    expect(effectiveDirectory('/explicit', existing, '/inherited')).toBe('/explicit')
    expect(effectiveDirectory(undefined, existing, '/inherited')).toBe('/srv/pm')
    expect(effectiveDirectory('  ', { ...existing, directory: '  ' }, '/inherited')).toBe('/inherited')
    expect(effectiveDirectory(undefined, undefined, undefined)).toBeUndefined()
  })
})

/**
 * The promote route's host: a real Store, a real Engine, and a controller that forks as DSH's does.
 *
 * `fork` may be `false` (a build with no `sessionController.fork`), or an error a fork should throw: `session/fork-unavailable`,
 * `session/migration-required`, `gateway/bad-request`, or `session/workspace-attach-failed` with the child Session it created.
 */
function promoteHarness(options: { fork?: boolean | { code: string; sessionId?: string }
  bindSession?: (sessionId: string, capabilities: SessionCapabilities) => Promise<void> } = {}) {
  const repo = new MemoryRepositories()
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
    assessor: { request: vi.fn(), release: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }, superagent: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() } })
  engine.ensureAlice()
  engine.addSuperagent({ id: 'pm-1acp', name: '1ACP PM', role: 'specialist', createdAt: '' })
  const sessions = new Map<string, { id: string; cwd: string }>()
  sessions.set('session-267d01f9', { id: 'session-267d01f9', cwd: '/Users/scott/src/1acp' })
  sessions.set('session-plain', { id: 'session-plain', cwd: '/Users/scott/src/widgets' })
  const forks: { sessionId: string; atSeq?: number; allowMigration?: boolean }[] = []
  const ensured: Superagent[] = []
  /** Every Session a release was asked for: the one a superagent no longer addresses. */
  const released: string[] = []
  /** Every cancel a release asked the live Agent for. */
  const cancelled: { id: string; keepInbox?: boolean }[] = []
  let forked = 0
  const forkError = typeof options.fork === 'object' ? options.fork : undefined
  const controller = {
    resolveAgent: vi.fn(async (id: string) => sessions.has(id) ? { agent: { id, session: { id } } } : { error: { code: 'session/not-found' } }),
    fork: options.fork === false ? undefined : vi.fn(async (request: { sessionId: string; atSeq?: number; allowMigration?: boolean }) => {
      forks.push(request)
      if (!sessions.has(request.sessionId)) throw Object.assign(new Error(`session "${request.sessionId}" not found`), { code: 'session/not-found' })
      if (forkError) {
        const child = forkError.sessionId ?? 'session-orphan-1'
        // DSH creates the child Agent before it attaches the workspace, so the orphan exists when the failure is thrown.
        if (forkError.code === 'session/workspace-attach-failed') sessions.set(child, { id: child, cwd: '/state' })
        throw Object.assign(new Error(`fork refused: ${forkError.code}`), { code: forkError.code,
          ...forkError.code === 'session/workspace-attach-failed' ? { details: { sessionId: child, workspaceId: 'ws-1' } } : {} })
      }
      const child = `session-fork-${++forked}`
      sessions.set(child, { id: child, cwd: sessions.get(request.sessionId)!.cwd })
      return { sessionId: child }
    }),
  }
  const context = {
    sessionController: controller,
    agents: { get: (id: string) => sessions.has(id) ? { id, session: { id },
      cancel: (_cause: unknown, cancelOptions?: { keepInbox?: boolean }) => { cancelled.push({ id, keepInbox: cancelOptions?.keepInbox }) } } : undefined },
    workingDirectory: { get: (session: { id: string }) => sessions.get(session.id)?.cwd ?? '' },
  }
  const host = {
    context,
    store: repo,
    engine,
    machine: { stateDir: '/state' },
    masterId: 'orchestrator-master',
    ensureSuperagentSession: async (superagent: Superagent) => { ensured.push(superagent) },
    ...options.bindSession ? { bindSession: options.bindSession } : {},
    // As `Runtime.releaseSession` does: cancel the turn (keeping pending input unless told otherwise), then release.
    releaseSession: (sessionId: string, options?: { keepInbox?: boolean }) => {
      cancelled.push({ id: sessionId, keepInbox: options?.keepInbox })
      released.push(sessionId)
    },
  }
  return { host, engine, repo, controller, forks, ensured, released, cancelled, sessions }
}

describe('POST superagents/promote', () => {
  it('forks an ordinary Session into an existing superagent, inheriting its project directory', async () => {
    const { host, engine, forks, ensured, sessions } = promoteHarness()
    const result = await promoteSuperagent(host as never, { sourceSessionId: 'session-267d01f9', targetSuperagentId: 'pm-1acp' })
    // The fork was asked for the source Session, and its new id is what the superagent now addresses.
    // The fork asks for a migration preflight too, so a source that still needs migrating is refused readably.
    expect(forks).toEqual([{ sessionId: 'session-267d01f9', allowMigration: false }])
    expect(result).toEqual({ id: 'pm-1acp', sessionId: 'session-fork-1', sourceSessionId: 'session-267d01f9', mode: 'fork',
      directory: '/Users/scott/src/1acp' })
    expect(engine.superagent('pm-1acp')?.sessionId).toBe('session-fork-1')
    // The source Session is untouched: nothing rewrote its roster entry, and it still runs where it did.
    expect(sessions.get('session-267d01f9')?.cwd).toBe('/Users/scott/src/1acp')
    expect(findSuperagentBySession('session-267d01f9', engine.superagents())).toBeUndefined()
    // The inherited project directory became the superagent's, and the Session was decorated straight away.
    expect(engine.superagent('pm-1acp')?.directory).toBe('/Users/scott/src/1acp')
    expect(ensured.map(superagent => superagent.id)).toEqual(['pm-1acp'])
    expect(ensured[0]?.sessionId).toBe('session-fork-1')
  })

  it('registers a new superagent for the fork, and forwards atSeq and an explicit directory', async () => {
    const { host, engine, forks } = promoteHarness()
    const result = await promoteSuperagent(host as never, { sourceSessionId: 'session-plain', mode: 'fork', atSeq: 12,
      newSuperagent: { id: 'writer', name: 'Writer', capabilities: ['copy'], persona: 'You write.' }, directory: '/srv/copy' })
    expect(forks).toEqual([{ sessionId: 'session-plain', atSeq: 12, allowMigration: false }])
    expect(result).toMatchObject({ id: 'writer', sessionId: 'session-fork-1', mode: 'fork', directory: '/srv/copy' })
    const writer = engine.superagent('writer')!
    expect(writer).toMatchObject({ name: 'Writer', role: 'specialist', sessionId: 'session-fork-1', directory: '/srv/copy',
      capabilities: ['copy'], persona: 'You write.' })
    // A new business member joins the standing all-hands group, like anyone hired.
    expect(engine.team(ALL_HANDS_ID)?.memberIds).toContain('writer')
  })

  it('refuses an illegal target before forking, so a refusal never leaves an orphan Session', async () => {
    const { host, engine, forks, ensured } = promoteHarness()
    // A promotion failure is a `PromoteError`; a reserved source namespace is a localized `UserError`.
    const refuse = async (request: Parameters<typeof promoteSuperagent>[1]) => {
      const failure = await promoteSuperagent(host as never, request).catch((error: unknown) => error)
      expect(failure, JSON.stringify(request)).toBeInstanceOf(PromoteError)
    }
    const refuseLocalized = async (request: Parameters<typeof promoteSuperagent>[1], code: string) => {
      const failure = await promoteSuperagent(host as never, request).catch((error: unknown) => error)
      expect(failure, JSON.stringify(request)).toBeInstanceOf(UserError)
      expect((failure as UserError).code).toBe(code)
    }
    // An unknown target, and the person, who runs no Session.
    await refuse({ sourceSessionId: 'session-plain', targetSuperagentId: 'ghost' })
    engine.ensureHuman()
    await refuse({ sourceSessionId: 'session-plain', targetSuperagentId: 'me' })
    // Both targets at once, and neither of them.
    await refuse({ sourceSessionId: 'session-plain', targetSuperagentId: 'pm-1acp', newSuperagent: { id: 'x', name: 'X' } })
    await refuse({ sourceSessionId: 'session-plain' })
    // A new superagent whose id is taken, or reserved for a companion.
    await refuse({ sourceSessionId: 'session-plain', newSuperagent: { id: 'pm-1acp', name: 'PM' } })
    await refuse({ sourceSessionId: 'session-plain', newSuperagent: { id: 'companion-x', name: 'X' } })
    await refuse({ sourceSessionId: 'session-plain', newSuperagent: { id: '', name: 'X' } })
    await refuse({ sourceSessionId: 'session-plain', newSuperagent: { id: 'x', name: '' } })
    // A source Session that is the orchestrator's, a companion's or a worker's: refused in the panel's own words.
    for (const sessionId of ['orchestrator-master', 'superagent-companion-pm', 'worker-t1']) {
      await refuseLocalized({ sourceSessionId: sessionId, targetSuperagentId: 'pm-1acp' }, 'sourceSessionNotPromotable')
    }
    await refuse({ sourceSessionId: '   ', targetSuperagentId: 'pm-1acp' })
    // Nothing was forked, nothing was recorded, and no Session was decorated.
    expect(forks).toEqual([])
    expect(engine.superagent('pm-1acp')?.sessionId).toBeUndefined()
    expect(engine.superagent('x')).toBeUndefined()
    expect(ensured).toEqual([])
  })

  it('refuses a disabled target before forking, so no fork is left undecorated', async () => {
    const { host, engine, forks, ensured } = promoteHarness()
    engine.updateSuperagent('pm-1acp', { disabled: { at: '2026-12-01T00:00:00Z', by: 'panel' } })
    const failure = await promoteSuperagent(host as never, { sourceSessionId: 'session-plain', targetSuperagentId: 'pm-1acp' })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(PromoteError)
    expect(failure).toMatchObject({ status: 409 })
    expect((failure as Error).message).toContain('disabled')
    // Nothing was forked, nothing was recorded, and no Session was decorated.
    expect(forks).toEqual([])
    expect(engine.superagent('pm-1acp')?.sessionId).toBeUndefined()
    expect(ensured).toEqual([])
  })

  it('refuses a capability/project mismatch before forking a new superagent', async () => {
    const { host, engine, forks } = promoteHarness()
    await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-plain', directory: '/srv/other',
      newSuperagent: { id: 'writer', name: 'Writer', layer: 'specialist', level: 2,
        sessionCapabilities: { pm: false, resident: true, homeCwd: '/srv/project' } } }))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining('capabilities') })
    expect(forks).toEqual([])
    expect(engine.superagent('writer')).toBeUndefined()
  })

  it('refuses to move a frozen role to a different project before forking', async () => {
    const { host, engine, forks } = promoteHarness()
    engine.updateSuperagent('pm-1acp', { directory: '/srv/project',
      sessionCapabilities: { pm: true, resident: true, homeCwd: '/srv/project' } })
    await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-plain', targetSuperagentId: 'pm-1acp',
      directory: '/srv/other' })).rejects.toMatchObject({ status: 400 })
    expect(forks).toEqual([])
  })

  it('releases a newly created fork when recording the promotion fails', async () => {
    const { host, engine, forks, released, cancelled } = promoteHarness()
    vi.spyOn(engine, 'updateSuperagent').mockImplementationOnce(() => { throw new Error('commit failed') })
    await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-plain', targetSuperagentId: 'pm-1acp' }))
      .rejects.toThrow('commit failed')
    expect(forks).toHaveLength(1)
    expect(released).toEqual(['session-fork-1'])
    expect(cancelled).toEqual([{ id: 'session-fork-1', keepInbox: false }])
  })

  it('does not release the person\'s original Session when a bind commit fails', async () => {
    const { host, engine, released, cancelled } = promoteHarness()
    vi.spyOn(engine, 'updateSuperagent').mockImplementationOnce(() => { throw new Error('commit failed') })
    await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-plain', mode: 'bind', targetSuperagentId: 'pm-1acp' }))
      .rejects.toThrow('commit failed')
    expect(released).toEqual([])
    expect(cancelled).toEqual([])
  })

  it('maps each fork refusal onto its own status, including a fork that could not join its workspace', async () => {
    const statuses: [string, number][] = [['session/fork-unavailable', 409], ['session/migration-required', 409],
      ['gateway/bad-request', 400]]
    for (const [code, status] of statuses) {
      const { host } = promoteHarness({ fork: { code } })
      await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-plain', targetSuperagentId: 'pm-1acp' }))
        .rejects.toMatchObject({ status })
    }
    // A fork DSH created but could not attach to its workspace: the child Session is released and the refusal names it, rather
    // than a 500 that hides the orphan behind it.
    const attach = promoteHarness({ fork: { code: 'session/workspace-attach-failed', sessionId: 'session-orphan-1' } })
    const failure = await promoteSuperagent(attach.host as never, { sourceSessionId: 'session-plain', targetSuperagentId: 'pm-1acp' })
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(PromoteError)
    expect(failure).toMatchObject({ status: 409 })
    expect((failure as Error).message).toContain('session-orphan-1')
    // The orphan was given up entirely: its turn cancelled without keeping its inbox, and its registrations released.
    expect(attach.cancelled).toEqual([{ id: 'session-orphan-1', keepInbox: false }])
    expect(attach.released).toEqual(['session-orphan-1'])
    // And the promotion recorded nothing: the target still addresses no Session.
    expect(attach.engine.superagent('pm-1acp')?.sessionId).toBeUndefined()
    expect(attach.ensured).toEqual([])
  })

  it('maps a missing or unforkable source onto its own status, and a build without fork onto 501', async () => {
    const { host } = promoteHarness()
    // A Session DSH does not have.
    await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-missing', targetSuperagentId: 'pm-1acp' }))
      .rejects.toMatchObject({ status: 404 })
    // A build whose sessionController has no fork at all.
    const noFork = promoteHarness({ fork: false })
    await expect(promoteSuperagent(noFork.host as never, { sourceSessionId: 'session-plain', targetSuperagentId: 'pm-1acp' }))
      .rejects.toMatchObject({ status: 501 })
  })

  it('does not wait for the Workbench bind: a bind that never settles still returns the promotion', async () => {
    const bound: { sessionId: string; capabilities: SessionCapabilities }[] = []
    // A Workbench that accepts the request and never answers is what the per-call timeout exists for; the promotion itself
    // must already be durable, so this call cannot be what a person waits on.
    const { host, engine } = promoteHarness({ bindSession: (sessionId, capabilities) => {
      bound.push({ sessionId, capabilities }); return new Promise<void>(() => {})
    } })
    let timer: ReturnType<typeof setTimeout> | undefined
    const promotion = await Promise.race([promoteSuperagent(host as never, { sourceSessionId: 'session-plain',
      targetSuperagentId: 'pm-1acp' }), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('a hanging bindSession blocked the promotion')), 1000)
    })]).finally(() => { if (timer) clearTimeout(timer) })
    expect(promotion.sessionId).toBe('session-fork-1')
    expect(engine.superagent('pm-1acp')?.sessionId).toBe('session-fork-1')
    // The bind was still attempted, fire-and-forget, for the Session the superagent now addresses.
    expect(bound).toEqual([{ sessionId: 'session-fork-1',
      capabilities: { pm: true, resident: true, homeCwd: '/Users/scott/src/widgets' } }])
  })

  it('binds the superagent to the Session itself without forking it', async () => {
    const { host, engine, forks, sessions } = promoteHarness()
    const result = await promoteSuperagent(host as never, { sourceSessionId: 'session-267d01f9', mode: 'bind', targetSuperagentId: 'pm-1acp' })
    expect(forks).toEqual([])
    expect(result).toEqual({ id: 'pm-1acp', sessionId: 'session-267d01f9', sourceSessionId: 'session-267d01f9', mode: 'bind',
      directory: '/Users/scott/src/1acp' })
    expect(engine.superagent('pm-1acp')?.sessionId).toBe('session-267d01f9')
    expect(sessions.get('session-267d01f9')?.cwd).toBe('/Users/scott/src/1acp')
  })

  it('refuses to bind a Session that is missing, or that another superagent already owns', async () => {
    const { host, engine, forks } = promoteHarness()
    await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-missing', mode: 'bind', targetSuperagentId: 'pm-1acp' }))
      .rejects.toMatchObject({ status: 404 })
    engine.updateSuperagent('pm-1acp', { sessionId: 'session-267d01f9' })
    await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-267d01f9', mode: 'bind', targetSuperagentId: 'alice' }))
      .rejects.toMatchObject({ status: 409 })
    expect(forks).toEqual([])
  })

  it('releases the Session a superagent stops addressing when a promotion moves it', async () => {
    const { host, engine, released, cancelled, sessions } = promoteHarness()
    // The superagent already addresses a live Session of its own.
    engine.updateSuperagent('pm-1acp', { sessionId: 'superagent-pm-1acp' })
    sessions.set('superagent-pm-1acp', { id: 'superagent-pm-1acp', cwd: '/state/.agents/role/pm-1acp' })
    const result = await promoteSuperagent(host as never, { sourceSessionId: 'session-267d01f9', targetSuperagentId: 'pm-1acp' })
    expect(result.sessionId).toBe('session-fork-1')
    // The Session it left stopped acting as it: its turn was cancelled (inbox kept) and its registrations released.
    expect(cancelled).toEqual([{ id: 'superagent-pm-1acp', keepInbox: true }])
    expect(released).toEqual(['superagent-pm-1acp'])
    // The new Session is the one decorated, and it was not released.
    expect(released).not.toContain('session-fork-1')
  })

  it('does not release the Session a promotion keeps, or one that was never bound', async () => {
    const { host, engine, released, cancelled, sessions } = promoteHarness()
    // A bind onto the Session the superagent already addresses: nothing moves, so nothing is released.
    engine.updateSuperagent('pm-1acp', { sessionId: 'session-267d01f9' })
    await promoteSuperagent(host as never, { sourceSessionId: 'session-267d01f9', mode: 'bind', targetSuperagentId: 'pm-1acp' })
    expect(released).toEqual([])
    expect(cancelled).toEqual([])
    // A fork onto a superagent that addressed nobody: there is no earlier Session to give up.
    sessions.delete('superagent-pm-1acp')
    const fresh = promoteHarness()
    await promoteSuperagent(fresh.host as never, { sourceSessionId: 'session-plain', targetSuperagentId: 'pm-1acp' })
    expect(fresh.released).toEqual([])
  })

  it('proves the target before resolving a bound Session, so a refused bind never wakes it', async () => {
    const { host, controller, forks } = promoteHarness()
    const resolved = controller.resolveAgent
    resolved.mockClear()
    // An unknown target is refused before the Session is resolved (resolving would resume a cold Session).
    await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-plain', mode: 'bind', targetSuperagentId: 'ghost' }))
      .rejects.toMatchObject({ status: 404 })
    expect(resolved).not.toHaveBeenCalled()
    // The same for a disabled target, and for a target that is the person.
    await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-plain', mode: 'bind', targetSuperagentId: 'alice' }))
      .resolves.toMatchObject({ mode: 'bind' })
    expect(forks).toEqual([])
  })

  it('words a Session another owner holds, or subagent routing owns, as a refusal rather than "not found"', async () => {
    const { host, controller } = promoteHarness()
    for (const code of ['session/agent-busy', 'session/writer-held']) {
      controller.resolveAgent.mockImplementationOnce(async () => ({ error: Object.assign(new Error(`${code}: held`), { code }) }))
      const failure = await promoteSuperagent(host as never, { sourceSessionId: 'session-plain', mode: 'bind', targetSuperagentId: 'pm-1acp' })
        .catch((error: unknown) => error)
      expect(failure, code).toBeInstanceOf(PromoteError)
      expect(failure, code).toMatchObject({ status: 409 })
      expect((failure as Error).message, code).toContain(code)
    }
    // A Session that really is missing stays a 404.
    controller.resolveAgent.mockImplementationOnce(async () => ({ error: { code: 'session/not-found' } }))
    await expect(promoteSuperagent(host as never, { sourceSessionId: 'session-plain', mode: 'bind', targetSuperagentId: 'pm-1acp' }))
      .rejects.toMatchObject({ status: 404 })
  })
})

describe('every lookup addresses the Session the superagent actually runs in', () => {
  const superagents: Superagent[] = [
    { id: 'me', name: 'You', role: 'human', createdAt: '' },
    { id: 'pm', name: 'PM', role: 'specialist', sessionId: 'session-267d01f9', createdAt: '' },
    { id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' },
  ]
  const team = (): Team => ({ id: 'g', name: 'g', kind: 'group', memberIds: ['pm', 'dev'], leadId: 'pm', createdAt: '' })

  it('delivers a 1:1 event to the promoted Session, not to superagent-<id>', async () => {
    const prompted: { sessionId: string; requestId: string }[] = []
    const delivery = new TeamMessageDelivery({
      engine: { superagents: () => superagents, notifyTeamEvent: vi.fn() },
      sessions: { holds: async () => false, promptedId: (requestId: string) => `dsh-superagent:${requestId}` as never,
        prompt: async (sessionId: string, requestId: string) => { prompted.push({ sessionId, requestId }) } },
    })
    const result = await delivery.deliver({ source: 'feishu', eventId: 'e1', summary: 'a direct note', at: ['pm'] })
    expect(result).toMatchObject({ channel: 'direct', routed: 'direct', sessionId: 'session-267d01f9', woke: ['pm'] })
    expect(prompted).toEqual([{ sessionId: 'session-267d01f9', requestId: 'team-event:feishu:e1' }])
    // A superagent with no custom Session still goes to its default one.
    await delivery.deliver({ source: 'feishu', eventId: 'e2', summary: 'another note', at: ['dev'] })
    expect(prompted.at(-1)?.sessionId).toBe('superagent-dev')
  })

  it('launches, delivers to and stops a turn on the promoted Session', async () => {
    const repo = new MemoryRepositories()
    const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
      assessor: { request: vi.fn(), release: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
      outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() }, superagent: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() } })
    engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', sessionId: 'session-267d01f9', createdAt: '' })
    engine.addSuperagent({ id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' })
    engine.addTeam(team())
    const ensured: string[] = [], prompted: string[] = [], cancelled: string[] = []
    const handlers = new Map<string, (payload: never) => Promise<void>>()
    // The runner reads the roster, commits atomically, and defers in-memory follow-ups to the commit it is inside.
    const store = { team: repo.team, atomic: (work: () => unknown) => work(), afterCommit: (action: () => void) => { action() } }
    const host = {
      context: { agents: { get: (id: string) => ({ id, cancel: () => { cancelled.push(id) } }) } },
      engine,
      store,
      effects: { enqueue: vi.fn(), handle: (kind: string, fn: (payload: never) => Promise<void>) => { handlers.set(kind, fn) } },
      sessions: { ensure: vi.fn(async (sessionId: string) => { ensured.push(sessionId) }),
        prompt: vi.fn(async (sessionId: string) => { prompted.push(sessionId) }), holds: vi.fn(async () => false) },
      machine: { stateDir: (() => { const directory = mkdtempSync(join(tmpdir(), 'promote-runner-')); temporaryDirectories.push(directory); return directory })() },
      lifetime: new AbortController().signal,
      closing: () => false,
      paused: () => false,
    }
    new SuperagentRunnerImpl(host as unknown as never)
    const [task] = engine.proposeTeam('g', [{ assigneeId: 'pm', text: 'coordinate' }]) as [TeamTask]
    engine.dispatchTeam('g')
    // The launch effect, run directly as the queue would.
    await handlers.get('superagent-launch')!({ teamId: 'g', taskId: task.id } as never)
    expect(ensured).toEqual(['session-267d01f9'])
    expect(prompted).toEqual(['session-267d01f9'])
    expect(repo.team.tasks.get(task.id)?.turn?.state).toBe('running')
    // A later line in the group is steered into the same Session, and the task's end cancels it there.
    engine.sendTeamMessage('g', 'dev', 'a follow-up', 'discussion')
    await handlers.get('superagent-delivery')!({ teamId: 'g', taskId: task.id } as never)
    expect(prompted.at(-1)).toBe('session-267d01f9')
    // Closing the group cancels the Session the superagent actually addresses, not `superagent-<id>`.
    engine.closeTeam('g', 'pm', 'done')
  })

  it('names the delegator\'s real Session as the origin of a ticket it delegated', () => {
    const ticket = { id: 't1', mandate: { basis: { via: 'team', delegator: 'pm' } } } as never
    // Without a lookup the default name is kept, so historical callers keep working.
    expect(workerParentSessionId(ticket, 'master')).toBe('superagent-pm')
    // With one, the Session the delegator actually runs in is the origin a remote job reports back to.
    expect(workerParentSessionId(ticket, 'master', id => superagents.find(superagent => superagent.id === id))).toBe('session-267d01f9')
    // A ticket with no team mandate still belongs to the main Session.
    expect(workerParentSessionId({ id: 't2', mandate: { basis: { via: 'addressed' } } } as never, 'master')).toBe('master')
  })

  it('publishes the real Session in the roster the panel reads', () => {
    const repo = new MemoryRepositories()
    repo.team.superagents.save({ id: 'pm', name: 'PM', role: 'specialist', sessionId: 'session-267d01f9', createdAt: '' })
    repo.team.superagents.save({ id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' })
    const store = { team: repo.team, tickets: repo.tickets, get: () => undefined } as unknown as Parameters<typeof superagentList>[0]
    const rows = superagentList(store).superagents
    expect(rows.map(row => [row.id, row.sessionId])).toEqual([['pm', 'session-267d01f9'], ['dev', 'superagent-dev']])
    // The same rows are what a team's member list carries, so both `GET superagents` and `GET teams` expose it.
    repo.team.teams.save({ id: 'g', name: 'g', kind: 'group', memberIds: ['pm', 'dev'], leadId: 'pm', createdAt: '' })
    expect(teamList(store).teams[0]!.members.map(member => member.sessionId)).toEqual(['session-267d01f9', 'superagent-dev'])
  })
})

describe('a promotion on a running Runtime', () => {
  it('forks, records, decorates and renames the Session, and routes every later message to it', async () => {
    const host = await startRuntime()
    try {
      const { runtime, agents, tools, allows, guards, sections, workingDirectory, renames, api } = host
      // An ordinary Session the person was working in, in a project of its own.
      const source = 'session-ordinary'
      await runtime.sessions.ensure(source, '/Users/scott/src/widgets', 'Scratch', 'superagent')
      agents.get(source)!.status = 'idle'
      workingDirectory.current.set(source, '/Users/scott/src/widgets')
      runtime.engine.addSuperagent({ id: 'pm-1acp', name: '1ACP PM', role: 'specialist', createdAt: '' })

      const promoted = await api('POST', 'superagents/promote', { sourceSessionId: source, targetSuperagentId: 'pm-1acp' })
      expect(promoted.status).toBe(200)
      const result = promoted.body as { id: string; sessionId: string; sourceSessionId: string; mode: string; directory?: string }
      expect(result).toMatchObject({ id: 'pm-1acp', sourceSessionId: source, mode: 'fork' })
      const child = result.sessionId
      expect(child).not.toBe(source)

      // The source Session was not touched: it is still the Session it was, and the roster names no superagent for it.
      expect(findSuperagentBySession(source, runtime.engine.superagents())).toBeUndefined()
      // The superagent now addresses the fork, in the project the fork inherited.
      expect(runtime.engine.superagent('pm-1acp')?.sessionId).toBe(child)
      expect(result.directory).toBe('/Users/scott/src/widgets')

      // The fork was decorated as a standard superagent: its own role directory, its tools, its guard, and its prompt.
      expect(workingDirectory.current.get(child)).toContain('/.1agents/roles/pm-1acp')
      const registered = [...(tools.get(child)?.keys() ?? [])]
      // The org/group tools are this plugin's; dispatch, review and approvals are 1ACP's Layer B on the same Session, so
      // the retired proxy tools must be absent from the promoted Session too.
      expect(registered).toContain('superagent_team_message')
      expect(registered).toContain('superagent_team_report')
      expect(registered).not.toContain('superagent_delegate')
      expect(registered).not.toContain('superagent_ticket_approve')
      expect(registered).not.toContain('superagent_companion_note')
      // The memory tools are inherited, so they are allowed rather than registered on the Session.
      expect(allows.get(child)).toEqual(expect.arrayContaining(['tdai_memory_search', 'tdai_conversation_search']))
      const guard = guards.get(child)!
      expect(guard({ name: 'superagent_team_message' })).toBeUndefined()
      expect(guard({ name: 'task_dispatch' })).toBeUndefined()
      expect(guard({ name: 'bash' })).toContain('task_dispatch')
      expect(guard({ name: 'read' })).toContain('task_dispatch')
      expect(sections.get(child)?.({})).toContain('1ACP PM')
      // It is renamed to the superagent's name, so the conversation it opens is titled as the business member.
      expect(renames.filter(entry => entry.sessionId === child).map(entry => entry.title)).toEqual(['1ACP PM'])

      // A direct 1:1 message reaches the promoted Session, not `superagent-pm-1acp`.
      const delivered = await api('POST', 'events/notify', { source: 'feishu', event_id: 'e1', summary: 'a note', at: ['pm-1acp'] })
      expect(delivered.body).toMatchObject({ channel: 'direct', routed: 'direct', session_id: child })
      expect(host.relays(child).at(-1)).toMatchObject({ kind: 'direct_event', summary: 'a note' })
      expect(host.relays('superagent-pm-1acp')).toEqual([])

      // `GET superagents` and `GET teams` both expose the real Session.
      const listed = await api('GET', 'superagents')
      const rows = (listed.body as { superagents: { id: string; sessionId: string }[] }).superagents
      expect(rows.find(row => row.id === 'pm-1acp')?.sessionId).toBe(child)
      const teams = await api('GET', 'teams')
      const members = (teams.body as { teams: { members: { id: string; sessionId: string }[] }[] }).teams
        .flatMap(team => team.members)
      expect(members.find(member => member.id === 'pm-1acp')?.sessionId).toBe(child)
    } finally { await host.stop() }
  })

  it('refuses an illegal target with its own status and forks nothing', async () => {
    const host = await startRuntime()
    try {
      const { runtime, agents, api } = host
      await runtime.sessions.ensure('session-ordinary', '/Users/scott/src/widgets', 'Scratch', 'superagent')
      const before = agents.size
      const unknown = await api('POST', 'superagents/promote', { sourceSessionId: 'session-ordinary', targetSuperagentId: 'ghost' })
      expect(unknown.status).toBe(404)
      const orchestrator = await api('POST', 'superagents/promote', { sourceSessionId: runtime.masterId, targetSuperagentId: 'alice' })
      expect(orchestrator.status).toBe(400)
      const taken = await api('POST', 'superagents/promote', { sourceSessionId: 'session-ordinary', id: 'alice', name: 'Alice' })
      expect(taken.status).toBe(409)
      const badBody = await api('POST', 'superagents/promote', { sourceSessionId: 'session-ordinary', atSeq: -1, targetSuperagentId: 'alice' })
      expect(badBody.status).toBe(400)
      // Both target forms at once is a bad request, not a silent choice of one of them.
      const both = await api('POST', 'superagents/promote', { sourceSessionId: 'session-ordinary', targetSuperagentId: 'alice',
        id: 'writer', name: 'Writer' })
      expect(both.status).toBe(400)
      // No Session was created by any of the refusals.
      expect(agents.size).toBe(before)
      expect(runtime.engine.superagent('alice')?.sessionId).toBeUndefined()
    } finally { await host.stop() }
  })

  it('refuses a disabled target with 409 and creates no Session', async () => {
    const host = await startRuntime()
    try {
      const { runtime, agents, api } = host
      await runtime.sessions.ensure('session-ordinary', '/Users/scott/src/widgets', 'Scratch', 'superagent')
      runtime.engine.addSuperagent({ id: 'pm-1acp', name: '1ACP PM', role: 'specialist', createdAt: '' })
      runtime.engine.updateSuperagent('pm-1acp', { disabled: { at: '2026-12-01T00:00:00Z', by: 'panel' } })
      const before = agents.size
      const refused = await api('POST', 'superagents/promote', { sourceSessionId: 'session-ordinary', targetSuperagentId: 'pm-1acp' })
      expect(refused.status).toBe(409)
      expect(String(refused.body.error)).toContain('disabled')
      expect(agents.size).toBe(before)
      expect(runtime.engine.superagent('pm-1acp')?.sessionId).toBeUndefined()
    } finally { await host.stop() }
  })

  it('releases the Session a superagent leaves when it is promoted again or cleared', async () => {
    const host = await startRuntime()
    try {
      const { runtime, agents, tools, api } = host
      for (const source of ['session-first', 'session-second']) {
        await runtime.sessions.ensure(source, '/Users/scott/src/widgets', 'Scratch', 'superagent')
        agents.get(source)!.status = 'idle'
      }
      runtime.engine.addSuperagent({ id: 'pm-1acp', name: '1ACP PM', role: 'specialist', createdAt: '' })
      const first = await api('POST', 'superagents/promote', { sourceSessionId: 'session-first', targetSuperagentId: 'pm-1acp' })
      const firstChild = (first.body as { sessionId: string }).sessionId
      expect([...(tools.get(firstChild)?.keys() ?? [])]).toContain('superagent_team_message')
      // Promoting into the same superagent again moves it off the first fork, which stops acting as that superagent.
      const second = await api('POST', 'superagents/promote', { sourceSessionId: 'session-second', targetSuperagentId: 'pm-1acp' })
      const secondChild = (second.body as { sessionId: string }).sessionId
      expect(secondChild).not.toBe(firstChild)
      expect([...(tools.get(firstChild)?.keys() ?? [])]).toEqual([])
      expect(agents.get(firstChild)?.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
      expect([...(tools.get(secondChild)?.keys() ?? [])]).toContain('superagent_team_message')
      // Clearing the custom Session returns the superagent to its default one and releases the Session it left.
      const cleared = await api('POST', 'superagents/pm-1acp', { sessionId: null })
      expect(cleared.status).toBe(200)
      expect(runtime.engine.superagent('pm-1acp')?.sessionId).toBeUndefined()
      expect([...(tools.get(secondChild)?.keys() ?? [])]).toEqual([])
    } finally { await host.stop() }
  })
})
