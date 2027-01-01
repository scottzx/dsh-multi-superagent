/**
 * Session Promotion via deterministic memory inheritance (`1session` + fallback), pure `dsh-superagent-superagent`
 * Session creation (or merge preserving existing superagent Session), durable always-on conversation forwarding,
 * and auto-archiving of promoted source Sessions.
 */
import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import {
  ALL_HANDS_ID, MemoryRepositories, UserError, sessionIdOfSuperagent, sessionWorkingDirectory,
  type Policy, type SessionCapabilities, type Superagent,
} from '../src/core/index.ts'
import { Engine } from '../src/core/engine.ts'
import { KV, type SessionForwardRule } from '../src/kv.ts'
import {
  findSuperagentBySession, resolveSuperagentSessionId, superagentOfSession, superagentSessionId,
} from '../src/executor/superagent.ts'
import { workerParentSessionId } from '../src/executor/messages.ts'
import {
  BIND_UNSUPPORTED_MESSAGE, PromoteError, effectiveDirectory, inheritedProjectDirectory, promoteSuperagent,
} from '../src/app/promote.ts'
import { SUPERAGENT_PRESET } from '../src/app/sessions.ts'
import type { SessionHandoff } from '../src/app/session-handoff.ts'
import { WorkbenchClient, WorkbenchHttpError } from '../src/app/workbench-client.ts'
import { leadTeamTools, superagentTools } from '../src/app/tools/superagent.ts'
import { TeamMessageDelivery } from '../src/app/delivery.ts'
import { superagentList, teamList } from '../src/app/views/teams.ts'
import { startRuntime } from './fixtures/host.ts'

/** A minimal Policy: the team's delegation only reads its version. */
const policy = (): Policy => ({
  version: 'v1', paused: false, evalTimeoutMs: 60_000,
  gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false,
})

/** An Engine over in-memory repositories, which is where the `sessionId` rules live. */
function engineHarness() {
  const repo = new MemoryRepositories()
  const engine = new Engine({
    repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
    assessor: { request: vi.fn(), release: vi.fn() },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
  })
  return { repo, engine }
}

describe('a superagent may address a Session of its own', () => {
  it('falls back to superagent-<id> until a sessionId is set, and trims it when one is', () => {
    expect(sessionIdOfSuperagent({ id: 'pm' })).toBe('superagent-pm')
    expect(sessionIdOfSuperagent({ id: 'pm', sessionId: '   ' })).toBe('superagent-pm')
    expect(sessionIdOfSuperagent({ id: 'pm', sessionId: ' session-267d01f9 ' })).toBe('session-267d01f9')
    expect(resolveSuperagentSessionId('pm')).toBe('superagent-pm')
    expect(resolveSuperagentSessionId('pm', { id: 'pm', sessionId: 'session-267d01f9' })).toBe('session-267d01f9')
    expect(superagentSessionId('pm')).toBe('superagent-pm')
    expect(superagentOfSession('superagent-pm')).toBe('pm')
    expect(superagentOfSession('session-267d01f9')).toBeUndefined()
  })

  it('registers, changes and clears a sessionId, refusing a blank, a reserved prefix, the person, and a clash', () => {
    const { engine } = engineHarness()
    engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', sessionId: 'session-267d01f9', createdAt: '' })
    expect(engine.superagent('pm')?.sessionId).toBe('session-267d01f9')
    expect(engine.updateSuperagent('pm', { name: 'PM 2' }).sessionId).toBe('session-267d01f9')
    expect(engine.updateSuperagent('pm', { sessionId: null }).sessionId).toBeUndefined()
    expect(sessionIdOfSuperagent(engine.superagent('pm')!)).toBe('superagent-pm')

    const code = (run: () => unknown): string => {
      try { run() } catch (error) { expect(error).toBeInstanceOf(UserError); return (error as UserError).code }
      throw new Error('expected a refusal')
    }
    expect(code(() => engine.updateSuperagent('pm', { sessionId: '   ' }))).toBe('invalidSessionId')
    for (const sessionId of ['superagent-companion-pm', 'worker-t1', 'orchestrator-abc']) {
      expect(code(() => engine.updateSuperagent('pm', { sessionId }))).toBe('invalidSessionId')
    }
    engine.ensureHuman()
    expect(code(() => engine.updateSuperagent('me', { sessionId: 'session-x' }))).toBe('humanHasNoSession')
    expect(code(() => engine.addSuperagent({ id: 'someone', name: 'Someone', role: 'human', sessionId: 'session-x', createdAt: '' })))
      .toBe('humanHasNoSession')
    engine.addSuperagent({ id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' })
    expect(code(() => engine.updateSuperagent('pm', { sessionId: 'superagent-dev' }))).toBe('sessionIdTaken')
    engine.updateSuperagent('dev', { sessionId: 'session-dev' })
    expect(code(() => engine.updateSuperagent('pm', { sessionId: 'session-dev' }))).toBe('sessionIdTaken')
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
    expect(inheritedProjectDirectory('/state-other', '/state')).toBe('/state-other')
    expect(inheritedProjectDirectory('/state-other/deep', '/state')).toBe('/state-other/deep')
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

/** Host harness for `promoteSuperagent` unit tests with real temp directories on disk. */
function promoteHarness(options: {
  mintNative?: boolean
  archiveError?: Error
  hasSuperAgentToken?: boolean
  hasWorkbenchSourceState?: (sessionId: string) => Promise<boolean>
  rotateWorkbenchSession?: (input: { fromOriginSessionId: string; toOriginSessionId: string; clientRequestId: string; reason?: string }) => Promise<Record<string, unknown>>
  readActiveWorkSummary?: (sessionId: string) => Promise<string | undefined>
  writeInheritedMemory?: (roleDir: string, handoff: SessionHandoff, meta: Record<string, unknown>) => string
  bindSession?: (sessionId: string, capabilities: SessionCapabilities) => Promise<void>
  ensureSuperagentSession?: (superagent: Superagent) => Promise<void>
  injectContext?: (sessionId: string, requestId: string, text: string, summary: string) => Promise<void>
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-promote-unit-'))
  const stateDir = join(root, 'state')
  const projectA = join(root, 'proj-1acp')
  const projectB = join(root, 'proj-widgets')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(projectA, { recursive: true })
  mkdirSync(projectB, { recursive: true })

  const repo = new MemoryRepositories()
  const kv = new Map<string, unknown>()
  const store = {
    team: repo.team,
    get: <V,>(k: string) => kv.get(k) as V | undefined,
    set: <V,>(k: string, v: V) => { kv.set(k, v) },
  }
  const engine = new Engine({
    repo, stateDir, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
    assessor: { request: vi.fn(), release: vi.fn() },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
  })
  engine.ensureAlice(stateDir)
  engine.addSuperagent({ id: 'pm-1acp', name: '1ACP PM', role: 'specialist', sessionId: 'session-pm-existing', createdAt: '' })

  const sessions = new Map<string, { id: string; cwd: string }>()
  sessions.set('session-267d01f9', { id: 'session-267d01f9', cwd: projectA })
  sessions.set('session-plain', { id: 'session-plain', cwd: projectB })
  sessions.set('session-pm-existing', { id: 'session-pm-existing', cwd: stateDir })

  const minted: { sessionId: string; cwd: string; title: string; options?: Record<string, unknown> }[] = []
  const ensured: Superagent[] = []
  const injected: { sessionId: string; requestId: string; text: string; summary: string }[] = []
  const archived: { sessionId: string; stopActivity?: boolean }[] = []
  const released: string[] = []
  const cancelled: { id: string; keepInbox?: boolean }[] = []
  const extracted: string[] = []
  const sequence: string[] = []
  let nativeCounter = 0

  const context = {
    agents: {
      get: (id: string) => sessions.has(id)
        ? {
            id,
            session: { id },
            cancel: (_cause: unknown, cancelOptions?: { keepInbox?: boolean }) => {
              cancelled.push({ id, keepInbox: cancelOptions?.keepInbox })
            },
          }
        : undefined,
    },
    workingDirectory: { get: (session: { id: string }) => sessions.get(session.id)?.cwd ?? '' },
    sessionPersistence: {
      flush: vi.fn(async () => {}),
      stat: vi.fn(async (id: string) => (sessions.has(id) ? { id } : undefined)),
    },
    workspaceRegistry: {
      archiveSession: vi.fn(async (sessionId: string, opts?: { stopActivity?: boolean }) => {
        sequence.push(`archiveSession:${sessionId}`)
        if (options.archiveError) throw options.archiveError
        archived.push({ sessionId, ...opts })
      }),
    },
    logger: { warn: vi.fn() },
  }

  const host = {
    context,
    store,
    engine,
    machine: { stateDir },
    masterId: 'orchestrator-master',
    now: () => '2026-12-17T03:00:00.000Z',
    ...options.hasSuperAgentToken !== undefined ? { hasSuperAgentToken: options.hasSuperAgentToken } : {},
    createNativeSession: vi.fn(async (cwd: string, title: string, opts?: Record<string, unknown>) => {
      if (options.mintNative === false) return undefined
      const sessionId = `session-superagent-${++nativeCounter}`
      sequence.push(`createNativeSession:${sessionId}`)
      sessions.set(sessionId, { id: sessionId, cwd })
      minted.push({ sessionId, cwd, title, ...(opts ? { options: opts } : {}) })
      return sessionId
    }),
    ensureSuperagentSession: async (superagent: Superagent) => {
      sequence.push(`ensureSuperagentSession:${sessionIdOfSuperagent(superagent)}`)
      if (options.ensureSuperagentSession) {
        await options.ensureSuperagentSession(superagent)
        return
      }
      ensured.push(superagent)
    },
    injectContext: vi.fn(async (sessionId: string, requestId: string, text: string, summary: string) => {
      sequence.push(`injectContext:${sessionId}`)
      if (options.injectContext) {
        await options.injectContext(sessionId, requestId, text, summary)
        return
      }
      injected.push({ sessionId, requestId, text, summary })
    }),
    forwardRule: (sourceSessionId: string) => (store.get<Record<string, SessionForwardRule>>(KV.sessions.forwards) ?? {})[sourceSessionId],
    recordForward: vi.fn((sourceSessionId: string, targetSessionId: string, targetSuperagentId: string, promotedAt = '2026-12-17T03:00:00.000Z') => {
      sequence.push(`recordForward:${sourceSessionId}->${targetSessionId}`)
      const current = store.get<Record<string, SessionForwardRule>>(KV.sessions.forwards) ?? {}
      const rule: SessionForwardRule = { targetSessionId, targetSuperagentId, promotedAt }
      store.set(KV.sessions.forwards, { ...current, [sourceSessionId]: rule })
      return rule
    }),
    extractHandoff: vi.fn(async (sourceSessionId: string): Promise<SessionHandoff> => {
      sequence.push(`extractHandoff:${sourceSessionId}`)
      extracted.push(sourceSessionId)
      return {
        sourceSessionId,
        extractor: '1session',
        cwd: sessions.get(sourceSessionId)?.cwd,
        totalTurns: 3,
        includedTurns: 3,
        charCount: 38,
        markdown: `# Handoff for ${sourceSessionId}\n\nSummary body.`,
      }
    }),
    ...options.hasWorkbenchSourceState ? { hasWorkbenchSourceState: options.hasWorkbenchSourceState } : {},
    ...options.rotateWorkbenchSession ? {
      rotateWorkbenchSession: vi.fn(async (input: { fromOriginSessionId: string; toOriginSessionId: string; clientRequestId: string; reason?: string }) => {
        sequence.push(`rotateWorkbenchSession:${input.fromOriginSessionId}->${input.toOriginSessionId}`)
        return await options.rotateWorkbenchSession!(input)
      }),
    } : {},
    ...options.readActiveWorkSummary ? { readActiveWorkSummary: options.readActiveWorkSummary } : {},
    ...options.writeInheritedMemory ? { writeInheritedMemory: options.writeInheritedMemory } : {},
    ...options.bindSession ? {
      bindSession: vi.fn(async (sessionId: string, capabilities: SessionCapabilities) => {
        sequence.push(`bindSession:${sessionId}`)
        await options.bindSession!(sessionId, capabilities)
      }),
    } : {},
    releaseSession: (sessionId: string, opts?: { keepInbox?: boolean }) => {
      sequence.push(`releaseSession:${sessionId}`)
      cancelled.push({ id: sessionId, keepInbox: opts?.keepInbox })
      released.push(sessionId)
    },
  }

  return {
    root, stateDir, projectA, projectB,
    host, engine, store, context, sequence,
    minted, ensured, injected, archived, released, cancelled, extracted, sessions,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe('promoteSuperagent (memory inheritance + forwarding + auto-archive)', () => {
  it('promotes to a NEW superagent: mints native session, writes inherited memory, injects context, records forward, archives source', async () => {
    const h = promoteHarness()
    try {
      const result = await promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-plain',
        newSuperagent: { id: 'writer', name: 'Writer', capabilities: ['copy'], persona: 'You write.' },
      })
      const writerRoleDir = join(h.projectB, '.1agents', 'roles', 'writer')
      const expectedMemFile = join(writerRoleDir, 'tdai-memory', 'inherited-session-plain.md')
      expect(result).toEqual({
        id: 'writer',
        sessionId: 'session-superagent-1',
        sourceSessionId: 'session-plain',
        mode: 'inherit',
        archived: true,
        memoryFilePath: expectedMemFile,
        directory: h.projectB,
      })
      expect(h.minted).toEqual([{
        sessionId: 'session-superagent-1',
        cwd: writerRoleDir,
        title: 'Writer',
        options: { agentPreset: SUPERAGENT_PRESET },
      }])
      const writer = h.engine.superagent('writer')!
      expect(writer).toMatchObject({
        name: 'Writer',
        role: 'specialist',
        resident: true,
        sessionId: 'session-superagent-1',
        promotedFromSessionId: 'session-plain',
        directory: h.projectB,
        capabilities: ['copy'],
        persona: 'You write.',
      })
      expect(h.engine.team(ALL_HANDS_ID)?.memberIds).toContain('writer')
      expect(h.ensured.map(s => s.id)).toEqual(['writer'])

      // Durable inherited memory file written under `<roleDir>/tdai-memory/inherited-<safeSourceId>.md`.
      const roleDir = sessionWorkingDirectory(writer, h.stateDir, existsSync)
      const memFile = join(roleDir, 'tdai-memory', 'inherited-session-plain.md')
      expect(existsSync(memFile)).toBe(true)
      const memContent = readFileSync(memFile, 'utf8')
      expect(memContent).toContain('source_session_id: session-plain')
      expect(memContent).toContain('# Handoff for session-plain')

      // Silent `agent.inject` received the handoff block with archival + forwarding note.
      expect(h.injected).toHaveLength(1)
      expect(h.injected[0]).toMatchObject({
        sessionId: 'session-superagent-1',
        requestId: 'promote-handoff:session-plain:session-superagent-1',
      })
      expect(h.injected[0]!.text).toContain('# Handoff for session-plain')
      expect(h.injected[0]!.text).toContain('archived')
      expect(h.injected[0]!.text).toContain('forwarded')

      // Durable forward rule recorded + source archived with `{ stopActivity: true }`.
      expect(h.host.forwardRule('session-plain')).toEqual({
        targetSessionId: 'session-superagent-1',
        targetSuperagentId: 'writer',
        promotedAt: '2026-12-17T03:00:00.000Z',
      })
      expect(h.archived).toEqual([{ sessionId: 'session-plain', stopActivity: true }])
    } finally { h.cleanup() }
  })

  it('mints a logical sa-<uuid> superagent id decoupled from sessionId when id is omitted', async () => {
    const h = promoteHarness()
    try {
      const result = await promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-plain',
        newSuperagent: { name: 'Unnamed Slug PM' },
      })
      expect(result.id).toMatch(/^sa-/)
      expect(result.sessionId).toBe('session-superagent-1')
      expect(h.minted[0]!.cwd).toBe(join(h.projectB, '.1agents', 'roles', result.id))
      expect(h.engine.superagent(result.id)?.promotedFromSessionId).toBe('session-plain')
    } finally { h.cleanup() }
  })

  it('merges into an EXISTING superagent while preserving its current sessionId untouched', async () => {
    const h = promoteHarness()
    try {
      const result = await promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-267d01f9',
        targetSuperagentId: 'pm-1acp',
      })
      const roleDir = sessionWorkingDirectory(h.engine.superagent('pm-1acp')!, h.stateDir, existsSync)
      expect(result).toEqual({
        id: 'pm-1acp',
        sessionId: 'session-pm-existing',
        sourceSessionId: 'session-267d01f9',
        mode: 'inherit',
        merged: true,
        archived: true,
        memoryFilePath: join(roleDir, 'tdai-memory', 'inherited-session-267d01f9.md'),
        directory: h.projectA,
      })
      // Never minted a new session and never released/overwrote the existing superagent's sessionId.
      expect(h.minted).toEqual([])
      expect(h.released).toEqual([])
      expect(h.cancelled).toEqual([])
      expect(h.engine.superagent('pm-1acp')?.sessionId).toBe('session-pm-existing')
      expect(h.ensured.map(s => s.id)).toEqual(['pm-1acp'])

      expect(existsSync(join(roleDir, 'tdai-memory', 'inherited-session-267d01f9.md'))).toBe(true)
      expect(h.injected).toHaveLength(1)
      expect(h.injected[0]!.sessionId).toBe('session-pm-existing')
      expect(h.injected[0]!.summary).toContain('merged')
      expect(h.host.forwardRule('session-267d01f9')).toEqual({
        targetSessionId: 'session-pm-existing',
        targetSuperagentId: 'pm-1acp',
        promotedAt: '2026-12-17T03:00:00.000Z',
      })
      expect(h.archived).toEqual([{ sessionId: 'session-267d01f9', stopActivity: true }])

      // Merging a second ordinary session into the same superagent STILL preserves `session-pm-existing`.
      const second = await promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-plain',
        targetSuperagentId: 'pm-1acp',
      })
      expect(second.sessionId).toBe('session-pm-existing')
      expect(second.merged).toBe(true)
      expect(h.released).toEqual([])
      expect(existsSync(join(roleDir, 'tdai-memory', 'inherited-session-plain.md'))).toBe(true)
      expect(h.host.forwardRule('session-plain')?.targetSessionId).toBe('session-pm-existing')
    } finally { h.cleanup() }
  })

  it('refuses mode: "bind" with HTTP 400 and does not extract or mint anything', async () => {
    const h = promoteHarness()
    try {
      await expect(promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-plain',
        mode: 'bind',
        targetSuperagentId: 'pm-1acp',
      })).rejects.toMatchObject({ status: 400, message: BIND_UNSUPPORTED_MESSAGE })
      expect(h.extracted).toEqual([])
      expect(h.minted).toEqual([])
      expect(h.archived).toEqual([])
    } finally { h.cleanup() }
  })

  it('refuses re-promoting an already-forwarded source Session with HTTP 409 naming the existing target', async () => {
    const h = promoteHarness()
    try {
      await promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-plain',
        targetSuperagentId: 'pm-1acp',
      })
      const failure = await promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-plain',
        newSuperagent: { id: 'writer', name: 'Writer' },
      }).catch((err: unknown) => err)
      expect(failure).toBeInstanceOf(PromoteError)
      expect(failure).toMatchObject({ status: 409 })
      expect((failure as Error).message).toContain('session-pm-existing')
      expect(h.minted).toEqual([])
    } finally { h.cleanup() }
  })

  it('refuses promoting a Session already owned by a resident superagent with HTTP 409', async () => {
    const h = promoteHarness()
    try {
      await expect(promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-pm-existing',
        newSuperagent: { id: 'writer', name: 'Writer' },
      })).rejects.toMatchObject({ status: 409 })
      expect(h.extracted).toEqual([])
      expect(h.minted).toEqual([])
    } finally { h.cleanup() }
  })

  it('refuses illegal targets, missing source, disabled target, and capability mismatches before minting', async () => {
    const h = promoteHarness()
    try {
      const refuse = async (request: Parameters<typeof promoteSuperagent>[1], status?: number) => {
        const failure = await promoteSuperagent(h.host as never, request).catch((error: unknown) => error)
        expect(failure, JSON.stringify(request)).toBeInstanceOf(PromoteError)
        if (status !== undefined) expect(failure).toMatchObject({ status })
      }
      const refuseLocalized = async (request: Parameters<typeof promoteSuperagent>[1], code: string) => {
        const failure = await promoteSuperagent(h.host as never, request).catch((error: unknown) => error)
        expect(failure, JSON.stringify(request)).toBeInstanceOf(UserError)
        expect((failure as UserError).code).toBe(code)
      }
      await refuse({ sourceSessionId: 'session-plain', targetSuperagentId: 'ghost' }, 404)
      h.engine.ensureHuman()
      await refuse({ sourceSessionId: 'session-plain', targetSuperagentId: 'me' }, 400)
      await refuse({ sourceSessionId: 'session-plain', targetSuperagentId: 'pm-1acp', newSuperagent: { id: 'x', name: 'X' } }, 400)
      await refuse({ sourceSessionId: 'session-plain' }, 400)
      await refuse({ sourceSessionId: 'session-plain', newSuperagent: { id: 'pm-1acp', name: 'PM' } }, 409)
      await refuse({ sourceSessionId: 'session-plain', newSuperagent: { id: 'companion-x', name: 'X' } }, 400)
      await refuse({ sourceSessionId: 'session-plain', newSuperagent: { id: '', name: 'X' } }, 400)
      await refuse({ sourceSessionId: 'session-plain', newSuperagent: { id: 'x', name: '' } }, 400)
      await refuse({ sourceSessionId: 'session-missing', targetSuperagentId: 'pm-1acp' }, 404)
      await refuse({ sourceSessionId: '   ', targetSuperagentId: 'pm-1acp' }, 400)
      for (const sessionId of ['orchestrator-master', 'superagent-companion-pm', 'worker-t1']) {
        await refuseLocalized({ sourceSessionId: sessionId, targetSuperagentId: 'pm-1acp' }, 'sourceSessionNotPromotable')
      }
      // Capability mismatch before minting.
      await refuse({
        sourceSessionId: 'session-plain',
        directory: h.projectA,
        newSuperagent: {
          id: 'writer', name: 'Writer', layer: 'specialist', level: 2,
          sessionCapabilities: { pm: false, resident: true, homeCwd: h.projectB },
        },
      }, 400)
      // Disabled target refused with 409.
      h.engine.updateSuperagent('pm-1acp', { disabled: { at: '2026-12-01T00:00:00Z', by: 'panel' } })
      await refuse({ sourceSessionId: 'session-plain', targetSuperagentId: 'pm-1acp' }, 409)

      expect(h.extracted).toEqual([])
      expect(h.minted).toEqual([])
      expect(h.ensured).toEqual([])
      expect(h.archived).toEqual([])
    } finally { h.cleanup() }
  })

  it('merges into Alice without inheriting a project directory, and refuses an explicit directory for Alice', async () => {
    const h = promoteHarness()
    try {
      await expect(promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-plain',
        targetSuperagentId: 'alice',
        directory: h.projectB,
      })).rejects.toMatchObject({ status: 400 })
      expect(h.extracted).toEqual([])

      const merged = await promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-plain',
        targetSuperagentId: 'alice',
      })
      const aliceRoleDir = sessionWorkingDirectory(h.engine.superagent('alice')!, h.stateDir, existsSync)
      expect(merged).toEqual({
        id: 'alice',
        sessionId: 'superagent-alice',
        sourceSessionId: 'session-plain',
        mode: 'inherit',
        merged: true,
        archived: true,
        memoryFilePath: join(aliceRoleDir, 'tdai-memory', 'inherited-session-plain.md'),
      })
      expect(h.engine.superagent('alice')?.directory).toBeUndefined()
      expect(h.engine.superagent('alice')?.sessionId).toBeUndefined()
    } finally { h.cleanup() }
  })

  it('releases a newly minted Session when commit fails, and returns archived: false without rollback if archive fails', async () => {
    const h1 = promoteHarness()
    try {
      vi.spyOn(h1.engine, 'addSuperagent').mockImplementationOnce(() => { throw new Error('commit failed') })
      await expect(promoteSuperagent(h1.host as never, {
        sourceSessionId: 'session-plain',
        newSuperagent: { id: 'writer', name: 'Writer' },
      })).rejects.toThrow('commit failed')
      expect(h1.minted).toHaveLength(1)
      expect(h1.released).toEqual(['session-superagent-1'])
      expect(h1.cancelled).toEqual([{ id: 'session-superagent-1', keepInbox: false }])
    } finally { h1.cleanup() }

    const h2 = promoteHarness({ archiveError: new Error('archive temporarily failed') })
    try {
      const result = await promoteSuperagent(h2.host as never, {
        sourceSessionId: 'session-plain',
        newSuperagent: { id: 'writer', name: 'Writer' },
      })
      expect(result.archived).toBe(false)
      expect(h2.engine.superagent('writer')?.sessionId).toBe('session-superagent-1')
      expect(h2.context.logger.warn).toHaveBeenCalled()
    } finally { h2.cleanup() }

    const h3 = promoteHarness({ mintNative: false })
    try {
      await expect(promoteSuperagent(h3.host as never, {
        sourceSessionId: 'session-plain',
        newSuperagent: { id: 'writer', name: 'Writer' },
      })).rejects.toMatchObject({ status: 501 })
    } finally { h3.cleanup() }
  })

  it('enforces strict Option A ordering: awaits bindSession BEFORE rotateWorkbenchSession, ensureSuperagentSession, and injectContext', async () => {
    const bound: { sessionId: string; capabilities: SessionCapabilities }[] = []
    const h = promoteHarness({
      hasWorkbenchSourceState: async () => true,
      readActiveWorkSummary: async () => '### Active Tasks\n- `job-99` Ship unification (working)',
      bindSession: async (sessionId, capabilities) => {
        await new Promise(resolve => setTimeout(resolve, 10))
        bound.push({ sessionId, capabilities })
      },
      rotateWorkbenchSession: async input => ({
        ok: true,
        fromOriginSessionId: input.fromOriginSessionId,
        toOriginSessionId: input.toOriginSessionId,
        host: 'dsh-superagent',
        clientRequestId: input.clientRequestId,
        migrated: { jobs: ['job-99'] },
      }),
    })
    try {
      const promotion = await promoteSuperagent(h.host as never, {
        sourceSessionId: 'session-plain',
        newSuperagent: { name: 'Ordered PM' },
      })
      expect(promotion.id).toMatch(/^sa-/)
      expect(promotion.sessionId).toBe('session-superagent-1')
      expect(promotion.workbenchRotated).toBe(true)
      expect(promotion.workbenchResult?.migrated?.jobs).toEqual(['job-99'])
      expect(bound).toEqual([{
        sessionId: 'session-superagent-1',
        capabilities: { pm: true, resident: true, homeCwd: h.projectB, roleKind: 'pm', roleId: promotion.id },
      }])
      const idxMint = h.sequence.indexOf('createNativeSession:session-superagent-1')
      const idxBind = h.sequence.indexOf('bindSession:session-superagent-1')
      const idxRotate = h.sequence.indexOf('rotateWorkbenchSession:session-plain->session-superagent-1')
      const idxForward = h.sequence.indexOf('recordForward:session-plain->session-superagent-1')
      const idxEnsure = h.sequence.indexOf('ensureSuperagentSession:session-superagent-1')
      const idxInject = h.sequence.indexOf('injectContext:session-superagent-1')
      const idxArchive = h.sequence.indexOf('archiveSession:session-plain')
      expect(idxMint).toBeGreaterThanOrEqual(0)
      expect(idxBind).toBeGreaterThan(idxMint)
      expect(idxRotate).toBeGreaterThan(idxBind)
      expect(idxForward).toBeGreaterThan(idxRotate)
      expect(idxEnsure).toBeGreaterThan(idxForward)
      expect(idxInject).toBeGreaterThan(idxEnsure)
      expect(idxArchive).toBeGreaterThan(idxInject)
      expect(h.injected[0]!.text).toContain('job-99')
    } finally { h.cleanup() }
  })

  it('cleans up orphan shell (release + archive) on pre-commit bindSession/rotate failure, skips 404, tolerates TARGET_NOT_EMPTY on merge, and never revokes post-rotate', async () => {
    // 1. bindSession failure -> release + archive orphan.
    {
      const h = promoteHarness({
        bindSession: async () => { throw new WorkbenchHttpError('forbidden', 403, 'superagent_capability_auth_required') },
      })
      try {
        await expect(promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: { name: 'Fail Bind' },
        })).rejects.toMatchObject({ status: 403, code: 'superagent_capability_auth_required' })
        expect(h.released).toEqual(['session-superagent-1'])
        expect(h.archived).toEqual([{ sessionId: 'session-superagent-1', stopActivity: true }])
        expect(h.host.forwardRule('session-plain')).toBeUndefined()
      } finally { h.cleanup() }
    }

    // 2. Non-404 session_rotate failure -> release + archive orphan.
    {
      const h = promoteHarness({
        hasWorkbenchSourceState: async () => true,
        rotateWorkbenchSession: async () => { throw new WorkbenchHttpError('cycle', 409, 'ROTATION_CYCLE') },
      })
      try {
        await expect(promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: { name: 'Fail Rotate' },
        })).rejects.toMatchObject({ status: 409, code: 'ROTATION_CYCLE' })
        expect(h.released).toEqual(['session-superagent-1'])
        expect(h.archived).toEqual([{ sessionId: 'session-superagent-1', stopActivity: true }])
      } finally { h.cleanup() }
    }

    // 3. 404 from session_rotate -> silently skipped, promotion succeeds.
    {
      const h = promoteHarness({
        hasWorkbenchSourceState: async () => true,
        rotateWorkbenchSession: async () => { throw new WorkbenchHttpError('not found', 404, 'SOURCE_NOT_BOUND') },
      })
      try {
        const res = await promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: { name: 'Skip 404' },
        })
        expect(res.workbenchRotated).toBeUndefined()
        expect(res.workbenchResult).toBeUndefined()
        expect(h.released).toEqual([])
      } finally { h.cleanup() }
    }

    // 4. Merge tolerates 409 TARGET_NOT_EMPTY without failing or touching existingSessionId.
    {
      const h = promoteHarness({
        hasWorkbenchSourceState: async () => true,
        rotateWorkbenchSession: async () => { throw new WorkbenchHttpError('target busy', 409, 'TARGET_NOT_EMPTY') },
      })
      try {
        const res = await promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          targetSuperagentId: 'pm-1acp',
        })
        expect(res.merged).toBe(true)
        expect(res.sessionId).toBe('session-pm-existing')
        expect(res.workbenchRotated).toBeUndefined()
        expect(h.released).toEqual([])
        expect(h.archived).toEqual([{ sessionId: 'session-plain', stopActivity: true }])
        expect(h.context.logger.warn).toHaveBeenCalled()
      } finally { h.cleanup() }
    }

    // 5. Probe failure warns and treats as false (never blocks promotion).
    {
      const h = promoteHarness({
        hasWorkbenchSourceState: async () => { throw new Error('gateway blip') },
        rotateWorkbenchSession: async () => { throw new Error('should not be called') },
      })
      try {
        const res = await promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: { name: 'Probe Resilient' },
        })
        expect(res.sessionId).toBe('session-superagent-1')
        expect(h.context.logger.warn).toHaveBeenCalled()
      } finally { h.cleanup() }
    }

    // 6. Post-commit fault tolerance: after session_rotate succeeded, write/ensure/inject/addSuperagent failures NEVER revoke newSessionId.
    for (const mode of ['writeMemory', 'ensure', 'inject', 'addSuperagent'] as const) {
      const h = promoteHarness({
        hasWorkbenchSourceState: async () => true,
        rotateWorkbenchSession: async input => ({
          ok: true,
          fromOriginSessionId: input.fromOriginSessionId,
          toOriginSessionId: input.toOriginSessionId,
          host: 'dsh-superagent',
          clientRequestId: input.clientRequestId,
        }),
        ...(mode === 'writeMemory' ? { writeInheritedMemory: () => { throw new Error('disk full') } } : {}),
        ...(mode === 'ensure' ? { ensureSuperagentSession: async () => { throw new Error('room down') } } : {}),
        ...(mode === 'inject' ? { injectContext: async () => { throw new Error('inject fail') } } : {}),
      })
      try {
        if (mode === 'addSuperagent') {
          vi.spyOn(h.engine, 'addSuperagent').mockImplementationOnce(() => { throw new Error('sqlite busy') })
          await expect(promoteSuperagent(h.host as never, {
            sourceSessionId: 'session-plain',
            newSuperagent: { name: 'Post Rotate Commit Fail' },
          })).rejects.toMatchObject({ status: 500 })
        } else {
          const res = await promoteSuperagent(h.host as never, {
            sourceSessionId: 'session-plain',
            newSuperagent: { name: 'Post Rotate Resilient' },
          })
          expect(res.sessionId).toBe('session-superagent-1')
          expect(res.workbenchRotated).toBe(true)
        }
        expect(h.released).not.toContain('session-superagent-1')
        expect(h.archived.map(a => a.sessionId)).not.toContain('session-superagent-1')
        expect(h.host.forwardRule('session-plain')?.targetSessionId).toBe('session-superagent-1')
      } finally { h.cleanup() }
    }
  })

  it('supports one-step agentPreset & native model, rejects ACP+model (400), rejects ACP without token (403), and enforces concurrent promote mutex (409)', async () => {
    // 1. One-step external ACP preset succeeds when token is present.
    {
      const h = promoteHarness({ hasSuperAgentToken: true })
      try {
        const res = await promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: { name: 'ACP PM', agentPreset: 'oneagents-acp-agy2-pm' },
        })
        expect(res.id).toMatch(/^sa-/)
        expect(res.agentPreset).toBe('oneagents-acp-agy2-pm')
        expect(h.minted[0]!.options).toEqual({ agentPreset: 'oneagents-acp-agy2-pm' })
        expect(h.engine.superagent(res.id)?.agentPreset).toBe('oneagents-acp-agy2-pm')
      } finally { h.cleanup() }
    }

    // 2. Native model accepted on native preset, refused on external ACP preset, and external ACP refused without token.
    {
      const h = promoteHarness({ hasSuperAgentToken: false })
      try {
        await expect(promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: { name: 'No Token ACP', agentPreset: 'oneagents-acp-agy2-pm' },
        })).rejects.toMatchObject({ status: 403, code: 'superagent_capability_auth_required' })

        await expect(promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: {
            name: 'ACP With Model',
            agentPreset: 'oneagents-acp-agy2-pm',
            model: { provider: 'openai', model: 'gpt-5' },
          },
        })).rejects.toMatchObject({ status: 400, code: 'MODEL_NOT_ALLOWED_FOR_ACP_PRESET' })

        const res = await promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: {
            name: 'Native With Model',
            model: { provider: 'anthropic', model: 'claude-sonnet-4-5', reasoningEffort: 'high' },
          },
        })
        expect(h.minted[0]!.options).toEqual({
          agentPreset: SUPERAGENT_PRESET,
          model: { provider: 'anthropic', model: 'claude-sonnet-4-5', reasoningEffort: 'high' },
        })
        expect(res.id).toMatch(/^sa-/)
      } finally { h.cleanup() }
    }

    // 3. Concurrent promote mutex returns 409 PROMOTE_IN_PROGRESS.
    {
      const h = promoteHarness()
      let releaseFirst!: () => void
      const gate = new Promise<void>(resolve => { releaseFirst = resolve })
      const baseCreate = h.host.createNativeSession
      let first = true
      h.host.createNativeSession = vi.fn(async (cwd, title, opts) => {
        if (first) {
          first = false
          await gate
        }
        return await baseCreate(cwd, title, opts)
      })
      try {
        const p1 = promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: { name: 'First' },
        })
        await vi.waitFor(() => expect(h.host.createNativeSession).toHaveBeenCalledTimes(1))
        await expect(promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: { name: 'Second' },
        })).rejects.toMatchObject({ status: 409, code: 'PROMOTE_IN_PROGRESS' })
        releaseFirst()
        const r1 = await p1
        expect(r1.sessionId).toBe('session-superagent-1')
      } finally { h.cleanup() }
    }
  })
})

describe('every lookup addresses the Session the superagent actually runs in', () => {
  const superagents: Superagent[] = [
    { id: 'me', name: 'You', role: 'human', createdAt: '' },
    { id: 'pm', name: 'PM', role: 'specialist', sessionId: 'session-267d01f9', createdAt: '' },
    { id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' },
  ]

  it('delivers a 1:1 event to the promoted Session, not to superagent-<id>', async () => {
    const prompted: { sessionId: string; requestId: string }[] = []
    const delivery = new TeamMessageDelivery({
      engine: { superagents: () => superagents },
      sessions: {
        holds: async () => false,
        promptedId: (requestId: string) => `dsh-superagent:${requestId}` as never,
        prompt: async (sessionId: string, requestId: string) => { prompted.push({ sessionId, requestId }) },
      },
    })
    const result = await delivery.deliver({ source: 'feishu', eventId: 'e1', summary: 'a direct note', at: ['pm'] })
    expect(result).toMatchObject({ channel: 'direct', routed: 'direct', sessionId: 'session-267d01f9', woke: ['pm'] })
    expect(prompted).toEqual([{ sessionId: 'session-267d01f9', requestId: 'team-event:feishu:e1' }])
    await delivery.deliver({ source: 'feishu', eventId: 'e2', summary: 'another note', at: ['dev'] })
    expect(prompted.at(-1)?.sessionId).toBe('superagent-dev')
  })

  it('names the delegator\'s real Session as the origin of a ticket it delegated', () => {
    const ticket = { id: 't1', mandate: { basis: { via: 'team', delegator: 'pm' } } } as never
    expect(workerParentSessionId(ticket, 'master')).toBe('superagent-pm')
    expect(workerParentSessionId(ticket, 'master', id => superagents.find(superagent => superagent.id === id))).toBe('session-267d01f9')
    expect(workerParentSessionId({ id: 't2', mandate: { basis: { via: 'addressed' } } } as never, 'master')).toBe('master')
  })

  it('publishes the real Session in the roster the panel reads', () => {
    const repo = new MemoryRepositories()
    repo.team.superagents.save({ id: 'pm', name: 'PM', role: 'specialist', sessionId: 'session-267d01f9', createdAt: '' })
    repo.team.superagents.save({ id: 'dev', name: 'Dev', role: 'specialist', createdAt: '' })
    const store = { team: repo.team, tickets: repo.tickets, get: () => undefined } as unknown as Parameters<typeof superagentList>[0]
    const rows = superagentList(store).superagents
    expect(rows.map(row => [row.id, row.sessionId])).toEqual([['pm', 'session-267d01f9'], ['dev', 'superagent-dev']])
    repo.team.teams.save({ id: 'g', name: 'g', kind: 'group', memberIds: ['pm', 'dev'], leadId: 'pm', createdAt: '' })
    expect(teamList(store).teams[0]!.members.map(member => member.sessionId)).toEqual(['session-267d01f9', 'superagent-dev'])
  })
})

describe('promotion and always-on conversation forwarding on a running Runtime', () => {
  it('promotes an ordinary Session into a NEW superagent with SUPERAGENT_PRESET, memory inheritance, zero-LLM inject, forwarding, and archive', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'dsh-promote-proj-'))
    const host = await startRuntime(undefined, {
      nativeSessions: true,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId,
        extractor: '1session',
        cwd: projectDir,
        totalTurns: 2,
        includedTurns: 2,
        charCount: 44,
        markdown: '# Inherited Context\n\nWe decided on Option B.',
      }),
    })
    try {
      const { runtime, agents, agentPresets, tools, allows, guards, sections, workingDirectory, renames, deliveries, workspaceRegistry, api } = host
      const source = 'session-ordinary-new'
      await runtime.sessions.ensure(source, projectDir, 'Scratch', 'superagent')
      agents.get(source)!.status = 'idle'
      workingDirectory.current.set(source, projectDir)
      deliveries.mockClear()

      const promoted = await api('POST', 'superagents/promote', {
        sourceSessionId: source,
        id: 'pm-proj',
        name: 'Project PM',
      })
      expect(promoted.status).toBe(200)
      const result = promoted.body as { id: string; sessionId: string; sourceSessionId: string; mode: string; archived: boolean; directory?: string }
      expect(result).toMatchObject({
        id: 'pm-proj',
        sourceSessionId: source,
        mode: 'inherit',
        archived: true,
        directory: projectDir,
      })
      const targetSid = result.sessionId
      expect(targetSid).not.toBe(source)
      expect(agentPresets.get(targetSid)).toBe(SUPERAGENT_PRESET)

      // The new superagent is registered, decorated, renamed, and owns the role directory.
      expect(runtime.engine.superagent('pm-proj')).toMatchObject({
        sessionId: targetSid,
        promotedFromSessionId: source,
        directory: projectDir,
      })
      expect(workingDirectory.current.get(targetSid)).toContain('/.1agents/roles/pm-proj')
      expect([...(tools.get(targetSid)?.keys() ?? [])]).toContain('superagent_team_add_member')
      expect(allows.get(targetSid)).toEqual(expect.arrayContaining(['tdai_memory_search', 'tdai_conversation_search']))
      expect(guards.get(targetSid)!({ name: 'bash' })).toContain('capability-pack')
      expect(sections.get(targetSid)?.({})).toContain('Project PM')
      expect(renames.filter(entry => entry.sessionId === targetSid).map(entry => entry.title)).toContain('Project PM')

      // Inherited memory file written + `agent.inject` called (zero LLM turn: no followup/steer on targetSid!).
      const memPath = join(projectDir, '.1agents', 'roles', 'pm-proj', 'tdai-memory', `inherited-${source}.md`)
      expect(existsSync(memPath)).toBe(true)
      expect(readFileSync(memPath, 'utf8')).toContain('We decided on Option B.')
      expect(agents.get(targetSid)?.inject).toHaveBeenCalledTimes(1)
      expect(deliveries.mock.calls.filter(([d]) => d.sessionId === targetSid)).toEqual([])

      // Source session archived with `{ stopActivity: true }` and durable forward rule persisted.
      expect(workspaceRegistry.archiveSession).toHaveBeenCalledWith(source, { stopActivity: true })
      expect(workspaceRegistry.archivedSessionIds).toContain(source)
      expect(runtime.sessions.forwardRule(source)).toMatchObject({
        targetSessionId: targetSid,
        targetSuperagentId: 'pm-proj',
      })

      // Direct 1:1 notification reaches the newly minted superagent Session.
      const delivered = await api('POST', 'events/notify', { source: 'feishu', event_id: 'e1', summary: 'a note', at: ['pm-proj'] })
      expect(delivered.body).toMatchObject({ channel: 'direct', routed: 'direct', session_id: targetSid })
      expect(host.relays(targetSid).at(-1)).toMatchObject({ kind: 'direct_event', summary: 'a note' })
    } finally {
      await host.stop()
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  it('merges into an EXISTING superagent preserving its sessionId, and never releases it on repeated merges', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'dsh-promote-merge-'))
    const host = await startRuntime(undefined, {
      extractHandoff: async sourceSessionId => ({
        sourceSessionId,
        extractor: 'fallback',
        cwd: projectDir,
        totalTurns: 1,
        includedTurns: 1,
        charCount: 30,
        markdown: `# Fallback ${sourceSessionId}`,
      }),
    })
    try {
      const { runtime, agents, tools, workspaceRegistry, api } = host
      for (const source of ['session-first', 'session-second']) {
        await runtime.sessions.ensure(source, projectDir, 'Scratch', 'superagent')
        agents.get(source)!.status = 'idle'
      }
      const pm = runtime.engine.addSuperagent({ id: 'pm-1acp', name: '1ACP PM', role: 'specialist', createdAt: '' })
      await runtime.ensureSuperagentSession(pm)
      const originalSid = sessionIdOfSuperagent(pm)
      expect(originalSid).toBe('superagent-pm-1acp')

      const first = await api('POST', 'superagents/promote', { sourceSessionId: 'session-first', targetSuperagentId: 'pm-1acp' })
      expect(first.status).toBe(200)
      expect(first.body).toMatchObject({ id: 'pm-1acp', sessionId: originalSid, sourceSessionId: 'session-first', mode: 'inherit', merged: true, archived: true })

      const second = await api('POST', 'superagents/promote', { sourceSessionId: 'session-second', targetSuperagentId: 'pm-1acp' })
      expect(second.status).toBe(200)
      expect(second.body).toMatchObject({ id: 'pm-1acp', sessionId: originalSid, sourceSessionId: 'session-second', mode: 'inherit', merged: true, archived: true })

      // Existing superagent kept its exact Session untouched and was never cancelled or released.
      expect(sessionIdOfSuperagent(runtime.engine.superagent('pm-1acp')!)).toBe(originalSid)
      expect(agents.get(originalSid)?.cancel).not.toHaveBeenCalled()
      expect([...(tools.get(originalSid)?.keys() ?? [])]).toContain('superagent_team_add_member')
      expect(agents.get(originalSid)?.inject).toHaveBeenCalledTimes(2)
      expect(workspaceRegistry.archivedSessionIds).toEqual(expect.arrayContaining(['session-first', 'session-second']))
    } finally {
      await host.stop()
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  it('forwards messages arriving on archived OR manually unarchived source Sessions idempotently, rejects pre-step, and supports chains & cycle refusal', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'dsh-promote-fwd-'))
    const host = await startRuntime(undefined, {
      nativeSessions: true,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId,
        extractor: '1session',
        cwd: projectDir,
        totalTurns: 1,
        includedTurns: 1,
        charCount: 16,
        markdown: `# ${sourceSessionId}`,
      }),
    })
    try {
      const { runtime, ctx, agents, deliveries, workspaceRegistry, proposeStep, api } = host
      const sourceA = 'session-source-a'
      await runtime.sessions.ensure(sourceA, projectDir, 'Old Thread', 'superagent')
      agents.get(sourceA)!.status = 'idle'

      const promoted = await api('POST', 'superagents/promote', { sourceSessionId: sourceA, id: 'pm-a', name: 'PM A' })
      expect(promoted.status).toBe(200)
      const targetB = (promoted.body as { sessionId: string }).sessionId
      agents.get(targetB)!.status = 'idle'
      deliveries.mockClear()

      // 1. Incoming message on archived sourceA via `agent/inbox/inserted` (e.g. 1ACP `conversation_send`) forwards to targetB.
      const incoming: UserMessage = {
        id: 'msg-ext-1' as never,
        role: 'user',
        content: [
          { type: 'text', text: 'Please follow up on PR #42' },
          { type: 'image', attachment: 'img-1' as never },
        ],
        source: { kind: 'acp', sender: 'bob', originSessionId: 'session-remote-9' } as never,
      }
      ctx.emit('agent/inbox/inserted', { agent: agents.get(sourceA)!, message: incoming } as never)
      await vi.waitFor(() => {
        expect(deliveries.mock.calls.some(([d]) => d.sessionId === targetB)).toBe(true)
      })
      const forwardedCalls = deliveries.mock.calls.filter(([d]) => d.sessionId === targetB)
      expect(forwardedCalls).toHaveLength(1)
      expect(forwardedCalls[0]![0].text).toContain(`[Forwarded from archived session ${sourceA}`)
      expect(forwardedCalls[0]![0].text).toContain('sender=bob')
      expect(forwardedCalls[0]![0].text).toContain('Please follow up on PR #42')
      expect(forwardedCalls[0]![0].text).toContain('[image attachment]')

      // 2. Internal notices and DSH synthetic context reminders on sourceA are ignored and NOT forwarded.
      const ignoredMessages: UserMessage[] = [
        {
          id: 'msg-notice-1' as never,
          role: 'user',
          content: [{ type: 'text', text: 'Internal notice' }],
          source: { kind: 'dsh-superagent', form: 'notice', summary: 'internal' } as never,
        },
        {
          id: 'msg-agent-instructions' as never,
          role: 'user',
          content: [{ type: 'text', text: 'Synthetic agent instructions' }],
          source: { kind: 'agent-instructions', form: 'instructions' } as never,
        },
        {
          id: 'msg-working-directory' as never,
          role: 'user',
          content: [{ type: 'text', text: 'Synthetic working directory' }],
          source: { kind: 'working-directory' } as never,
        },
        {
          id: 'msg-runtime-context' as never,
          role: 'user',
          content: [{ type: 'text', text: 'Synthetic runtime context' }],
          source: { kind: 'runtime-context' } as never,
        },
        {
          id: 'msg-skill-catalog' as never,
          role: 'user',
          content: [{ type: 'text', text: 'Synthetic skill catalog' }],
          source: { kind: 'skill-catalog' } as never,
        },
        {
          id: 'msg-generic-context' as never,
          role: 'user',
          content: [{ type: 'text', text: 'Synthetic generic context' }],
          source: { kind: 'custom-reminder', form: 'context' } as never,
        },
      ]
      for (const ignored of ignoredMessages) {
        ctx.emit('agent/inbox/inserted', { agent: agents.get(sourceA)!, message: ignored } as never)
      }
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(deliveries.mock.calls.filter(([d]) => d.sessionId === targetB)).toHaveLength(1)

      // 2b. Real `1agents-acp` cross-session messages (`form: 'notice'`) ARE forwarded and preserve sender identity fields.
      const acpNotice: UserMessage = {
        id: 'msg-1acp-1' as never,
        role: 'user',
        content: [{ type: 'text', text: 'Cross-session ping from 1ACP' }],
        source: {
          kind: '1agents-acp',
          form: 'notice',
          fromSessionId: 'session-sender-42',
          fromHost: 'host-devbox-1',
          logicalMessageId: 'lmsg-abc-123',
          threadId: 'thread-9',
          rpcId: 'rpc-77',
        } as never,
      }
      ctx.emit('agent/inbox/inserted', { agent: agents.get(sourceA)!, message: acpNotice } as never)
      await vi.waitFor(() => {
        expect(deliveries.mock.calls.filter(([d]) => d.sessionId === targetB)).toHaveLength(2)
      })
      const acpForwardedText = deliveries.mock.calls.filter(([d]) => d.sessionId === targetB)[1]![0].text
      expect(acpForwardedText).toContain(`[Forwarded from archived session ${sourceA}`)
      expect(acpForwardedText).toContain('source=1agents-acp')
      expect(acpForwardedText).toContain('fromSessionId=session-sender-42')
      expect(acpForwardedText).toContain('fromHost=host-devbox-1')
      expect(acpForwardedText).toContain('logicalMessageId=lmsg-abc-123')
      expect(acpForwardedText).toContain('rpcId=rpc-77')
      expect(acpForwardedText).toContain('Cross-session ping from 1ACP')

      // 3. Even if a user MANUALLY UNARCHIVES sourceA, `agent/pre-step` STILL rejects running a model step on sourceA,
      //    and deduplicates `incoming` so targetB never receives a duplicate.
      await workspaceRegistry.unarchiveSession(sourceA)
      expect(workspaceRegistry.archivedSessionIds).not.toContain(sourceA)
      const decision = await proposeStep(sourceA, [incoming])
      expect(decision).toEqual({ kind: 'reject' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(deliveries.mock.calls.filter(([d]) => d.sessionId === targetB)).toHaveLength(2)

      // 4. Internal `Sessions.prompt(sourceA, ...)` pre-routes directly to targetB.
      await runtime.sessions.prompt(sourceA, 'direct-internal-1', 'Internal message to old id', 'queue')
      const afterInternal = deliveries.mock.calls.filter(([d]) => d.sessionId === targetB)
      expect(afterInternal).toHaveLength(3)
      expect(afterInternal[2]![0].text).toBe('Internal message to old id')

      // 5. Chain forwarding A -> B -> C and cycle refusal (C -> A rejected with 409, A -> A rejected with 409).
      const targetC = 'session-target-c'
      await runtime.sessions.ensure(targetC, projectDir, 'PM C', 'superagent')
      agents.get(targetC)!.status = 'idle'
      runtime.sessions.recordForward(targetB, targetC, 'pm-c')
      expect(runtime.sessions.resolveForwardTarget(sourceA)).toBe(targetC)
      expect(() => runtime.sessions.recordForward(targetC, sourceA, 'pm-a')).toThrow(PromoteError)
      try {
        runtime.sessions.recordForward(targetC, sourceA, 'pm-a')
      } catch (error) {
        expect(error).toMatchObject({ status: 409 })
      }
      try {
        runtime.sessions.recordForward(targetC, targetC, 'pm-c')
      } catch (error) {
        expect(error).toMatchObject({ status: 409 })
      }

      // A new message on sourceA now forwards straight through the chain A -> B -> C into targetC!
      const chainMsg: UserMessage = {
        id: 'msg-chain-1' as never,
        role: 'user',
        content: [{ type: 'text', text: 'Follow chain to C' }],
        source: { kind: 'user' } as never,
      }
      ctx.emit('agent/inbox/inserted', { agent: agents.get(sourceA)!, message: chainMsg } as never)
      await vi.waitFor(() => {
        expect(deliveries.mock.calls.some(([d]) => d.sessionId === targetC)).toBe(true)
      })
      expect(deliveries.mock.calls.find(([d]) => d.sessionId === targetC)?.[0].text).toContain('Follow chain to C')
    } finally {
      await host.stop()
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  it('refuses mode: "bind" with 400 and already-forwarded sources with 409 over HTTP', async () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'dsh-promote-http-'))
    const host = await startRuntime(undefined, {
      nativeSessions: true,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId, extractor: 'fallback', cwd: projectDir, totalTurns: 0, includedTurns: 0, charCount: 10, markdown: '# Empty',
      }),
    })
    try {
      const { runtime, agents, api } = host
      await runtime.sessions.ensure('session-ordinary', projectDir, 'Scratch', 'superagent')
      const before = agents.size

      const bindPromote = await api('POST', 'superagents/promote', {
        sourceSessionId: 'session-ordinary', mode: 'bind', id: 'writer', name: 'Writer',
      })
      expect(bindPromote.status).toBe(400)
      expect(String(bindPromote.body.error)).toContain('In-place bind is no longer supported')

      const bindResident = await api('PUT', 'sessions/session-ordinary/resident', { mode: 'bind', name: 'Writer' })
      expect(bindResident.status).toBe(400)
      expect(String(bindResident.body.error)).toContain('In-place bind is no longer supported')

      const unknown = await api('POST', 'superagents/promote', { sourceSessionId: 'session-ordinary', targetSuperagentId: 'ghost' })
      expect(unknown.status).toBe(404)
      const orchestrator = await api('POST', 'superagents/promote', { sourceSessionId: runtime.masterId, targetSuperagentId: 'alice' })
      expect(orchestrator.status).toBe(400)
      const both = await api('POST', 'superagents/promote', {
        sourceSessionId: 'session-ordinary', targetSuperagentId: 'alice', id: 'writer', name: 'Writer',
      })
      expect(both).toMatchObject({ status: 400, body: { code: 'PROMOTE_MERGE_FIELD_CONFLICT' } })
      const mergeWithPreset = await api('POST', 'superagents/promote', {
        sourceSessionId: 'session-ordinary', targetSuperagentId: 'alice', agentPreset: 'oneagents-acp-agy2-pm',
      })
      expect(mergeWithPreset).toMatchObject({ status: 400, body: { code: 'PROMOTE_MERGE_FIELD_CONFLICT' } })
      const mergeWithModel = await api('POST', 'superagents/promote', {
        sourceSessionId: 'session-ordinary', targetSuperagentId: 'alice', model: { provider: 'openai', model: 'gpt-5' },
      })
      expect(mergeWithModel).toMatchObject({ status: 400, body: { code: 'PROMOTE_MERGE_FIELD_CONFLICT' } })
      const mergeWithRoleAttrs = await api('POST', 'superagents/promote', {
        sourceSessionId: 'session-ordinary',
        targetSuperagentId: 'alice',
        persona: 'Should not be dropped silently',
        roleKind: 'developer',
        layer: 'specialist',
        skills: ['review'],
      })
      expect(mergeWithRoleAttrs).toMatchObject({
        status: 400,
        body: {
          code: 'PROMOTE_MERGE_FIELD_CONFLICT',
          error: expect.stringMatching(/layer.*roleKind.*skills.*persona.*mode and atSeq.*PATCH superagents\/alice/),
        },
      })
      expect(agents.size).toBe(before)

      // POST superagents supports one-step sa-<uuid> + agentPreset with strict pre-bind ordering and unified roleKind/roleId.
      const order: string[] = []
      const declaredPayloads: unknown[] = []
      const wbBind = vi.spyOn(runtime.workbench, 'sessionBind').mockImplementation(async () => { order.push('sessionBind') })
      const wbDeclare = vi.spyOn(runtime.workbench, 'sessionCapabilityDeclare').mockImplementation(async req => {
        order.push('sessionCapabilityDeclare')
        declaredPayloads.push(req.capabilities)
      })
      const addSpy = vi.spyOn(runtime.engine, 'addSuperagent').mockImplementationOnce(member => {
        order.push('addSuperagent')
        return Object.getPrototypeOf(runtime.engine).addSuperagent.call(runtime.engine, member)
      })
      const created = await api('POST', 'superagents', {
        name: 'OneStep ACP',
        layer: 'specialist',
        directory: projectDir,
        sessionCapabilities: { pm: false, resident: true, homeCwd: projectDir },
        agentPreset: 'oneagents-acp-agy2-pm',
      })
      expect(created.status).toBe(200)
      expect(String(created.body.id)).toMatch(/^sa-/)
      expect(created.body.agentPreset).toBe('oneagents-acp-agy2-pm')
      expect(runtime.engine.superagent(String(created.body.id))?.agentPreset).toBe('oneagents-acp-agy2-pm')
      expect(order.indexOf('sessionBind')).toBeGreaterThanOrEqual(0)
      expect(order.indexOf('sessionCapabilityDeclare')).toBeGreaterThan(order.indexOf('sessionBind'))
      expect(order.indexOf('addSuperagent')).toBeGreaterThan(order.indexOf('sessionCapabilityDeclare'))
      expect(declaredPayloads[0]).toEqual({
        pm: false,
        resident: true,
        homeCwd: projectDir,
        roleKind: 'specialist',
        roleId: String(created.body.id),
      })
      // Local roster immediately persists completed roleKind/roleId so PATCH cannot diverge from 1ACP frozen state.
      expect(runtime.engine.superagent(String(created.body.id))?.sessionCapabilities).toEqual({
        pm: false,
        resident: true,
        homeCwd: projectDir,
        roleKind: 'specialist',
        roleId: String(created.body.id),
      })
      const conflictingPatch = await api('PATCH', `superagents/${String(created.body.id)}`, {
        sessionCapabilities: { pm: false, resident: true, homeCwd: projectDir, roleKind: 'specialist', roleId: 'other-role' },
      })
      expect(conflictingPatch).toMatchObject({ status: 400, body: { code: 'sessionCapabilitiesFrozen' } })
      wbBind.mockRestore()
      wbDeclare.mockRestore()
      addSpy.mockRestore()

      // First promotion with explicit sessionCapabilities omitting roleKind/roleId declares AND persists unified roleKind & roleId.
      const promoteDeclared: unknown[] = []
      const promoteDeclareSpy = vi.spyOn(runtime.workbench, 'sessionCapabilityDeclare').mockImplementation(async req => {
        promoteDeclared.push(req.capabilities)
      })
      const ok = await api('POST', 'superagents/promote', {
        sourceSessionId: 'session-ordinary',
        id: 'writer',
        name: 'Writer',
        layer: 'specialist',
        directory: projectDir,
        sessionCapabilities: { pm: false, resident: true, homeCwd: projectDir },
      })
      expect(ok.status).toBe(200)
      expect(promoteDeclared[0]).toEqual({
        pm: false,
        resident: true,
        homeCwd: projectDir,
        roleKind: 'specialist',
        roleId: 'writer',
      })
      expect(runtime.engine.superagent('writer')?.sessionCapabilities).toEqual({
        pm: false,
        resident: true,
        homeCwd: projectDir,
        roleKind: 'specialist',
        roleId: 'writer',
      })
      promoteDeclareSpy.mockRestore()
      const dup = await api('POST', 'superagents/promote', { sourceSessionId: 'session-ordinary', id: 'writer2', name: 'Writer 2' })
      expect(dup.status).toBe(409)
      expect(String(dup.body.error)).toContain(String(ok.body.sessionId))
    } finally {
      await host.stop()
      rmSync(projectDir, { recursive: true, force: true })
    }
  })

  it('handles CR regression invariants: missing token native create/promote without 502, pre-flight roster validation & 403 code preservation, probe warnings, merge frozen-cap tolerance, post-rotate recordForward failure, and tool orphan archival', async () => {
    // #1: Real WorkbenchClient with superAgentToken: '' (no mock bypassing token check).
    const noTokenCalls: string[] = []
    const noTokenWorkbench = new WorkbenchClient({
      baseUrl: 'http://workbench.invalid',
      readConfig: false,
      env: {},
      superAgentToken: '',
      fetch: (async (_input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) as { method?: string } : {}
        if (body.method) noTokenCalls.push(body.method)
        if (body.method === 'session_bind') {
          return new Response(JSON.stringify({ result: { ok: true } }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ error: 'unexpected' }), { status: 500, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch,
    })
    const projectDir = mkdtempSync(join(tmpdir(), 'dsh-cr-regress-'))
    const hostNoToken = await startRuntime(undefined, {
      nativeSessions: true,
      workbench: noTokenWorkbench,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId, extractor: 'fallback', cwd: projectDir, totalTurns: 0, includedTurns: 0, charCount: 10, markdown: '# Empty',
      }),
    })
    try {
      const warnSpy = vi.spyOn(hostNoToken.ctx.logger, 'warn')
      // (a) Native POST superagents succeeds without 502, calling session_bind and skipping session_capability_declare.
      const nativeCreated = await hostNoToken.api('POST', 'superagents', { name: 'Native No Token' })
      expect(nativeCreated.status).toBe(200)
      expect(String(nativeCreated.body.id)).toMatch(/^sa-/)
      expect(noTokenCalls).toContain('session_bind')
      expect(noTokenCalls).not.toContain('session_capability_declare')
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('skipped session_capability_declare'), expect.any(String))

      // (a) Native promote succeeds without 502.
      await hostNoToken.runtime.sessions.ensure('session-no-token-src', projectDir, 'Old', 'superagent')
      const nativePromoted = await hostNoToken.api('POST', 'superagents/promote', {
        sourceSessionId: 'session-no-token-src',
        name: 'Promoted No Token',
      })
      expect(nativePromoted.status).toBe(200)
      expect(noTokenCalls).not.toContain('session_capability_declare')

      // (b) External ACP preset fails pre-flight with 403 superagent_capability_auth_required before minting.
      const beforeAgents = hostNoToken.agents.size
      const acpCreate = await hostNoToken.api('POST', 'superagents', {
        name: 'ACP Denied',
        agentPreset: 'oneagents-acp-agy2-pm',
      })
      expect(acpCreate).toMatchObject({ status: 403, body: { code: 'superagent_capability_auth_required' } })
      const acpPromote = await hostNoToken.api('POST', 'superagents/promote', {
        sourceSessionId: 'session-no-token-src-2',
        name: 'ACP Promote Denied',
        agentPreset: 'oneagents-acp-agy2-pm',
      })
      expect(acpPromote).toMatchObject({ status: 403, body: { code: 'superagent_capability_auth_required' } })
      expect(hostNoToken.agents.size).toBe(beforeAgents)
    } finally {
      await hostNoToken.stop()
    }

    // #2: POST superagents pre-flight roster validation before minting & bindSession 403 + code preservation.
    const host = await startRuntime(undefined, { nativeSessions: true })
    try {
      const createSpy = vi.spyOn(host.runtime.sessions, 'createNative')
      // Existing PM occupies projectDir -> duplicate PM rejected BEFORE minting.
      const firstPm = await host.api('POST', 'superagents', { id: 'pm-first', name: 'PM First', directory: projectDir })
      expect(firstPm.status).toBe(200)
      createSpy.mockClear()

      const dupId = await host.api('POST', 'superagents', { id: 'pm-first', name: 'Dup ID' })
      expect(dupId.status).toBe(400)
      expect(dupId.body.code).toBe('superagentExists')
      const badCaps = await host.api('POST', 'superagents', {
        name: 'Bad Caps',
        layer: 'specialist',
        sessionCapabilities: { pm: true, resident: true, homeCwd: projectDir },
      })
      expect(badCaps.status).toBe(400)
      const dupPm = await host.api('POST', 'superagents', { name: 'PM Second', layer: 'pm', directory: projectDir })
      expect(dupPm.status).toBe(400)
      expect(dupPm.body.code).toBe('workspacePmExists')
      expect(createSpy).not.toHaveBeenCalled()

      // bindSession 403 + code is preserved (never downgraded to 502).
      const declareSpy = vi.spyOn(host.runtime.workbench, 'sessionCapabilityDeclare')
        .mockRejectedValueOnce(new WorkbenchHttpError('cap auth denied', 403, 'superagent_capability_auth_required'))
      const bind403 = await host.api('POST', 'superagents', { name: 'Bind Denied' })
      expect(bind403).toMatchObject({ status: 403, body: { code: 'superagent_capability_auth_required' } })
      declareSpy.mockRestore()

      // #4: hasWorkbenchSourceState logs warning on non-404 probe rejection and skips expected 404.
      const probeWarn = vi.spyOn(host.ctx.logger, 'warn')
      const bindGetSpy = vi.spyOn(host.runtime.workbench, 'sessionBindingGet')
        .mockRejectedValueOnce(new WorkbenchHttpError('missing', 404, 'not_found'))
      const tasksSpy = vi.spyOn(host.runtime.workbench, 'listTasks')
        .mockRejectedValueOnce(new Error('tasks down'))
        .mockResolvedValueOnce({ tasks: [], total: 0 })
      const approvalsSpy = vi.spyOn(host.runtime.workbench, 'listApprovals')
        .mockResolvedValueOnce({ items: [], total: 0 })
      const hasState = await (host.runtime as unknown as { hasWorkbenchSourceState: (id: string) => Promise<boolean> })
        .hasWorkbenchSourceState('session-probe-check')
      expect(hasState).toBe(false)
      expect(probeWarn.mock.calls.some(args => String(args[0]).includes('1ACP probe') && args[1] === 'listTasks(working)')).toBe(true)
      expect(probeWarn.mock.calls.some(args => String(args[0]).includes('1ACP probe') && args[1] === 'session_binding_get')).toBe(false)
      bindGetSpy.mockRestore()
      tasksSpy.mockRestore()
      approvalsSpy.mockRestore()
    } finally {
      await host.stop()
    }

    // #6: Case 2 merge tolerates 409 session_capabilities_frozen ONLY for legacy unbackfilled rows.
    {
      const h = promoteHarness({
        bindSession: async () => { throw new WorkbenchHttpError('frozen', 409, 'session_capabilities_frozen') },
      })
      try {
        // pm-1acp has sessionCapabilities === undefined -> tolerated with warning.
        const merged = await promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          targetSuperagentId: 'pm-1acp',
        })
        expect(merged.merged).toBe(true)
        expect(h.context.logger.warn).toHaveBeenCalled()

        // Backfilled row with explicit sessionCapabilities -> strictly fails with 409.
        h.engine.updateSuperagent('pm-1acp', {
          directory: h.projectA,
          sessionCapabilities: { pm: true, resident: true, homeCwd: h.projectA },
        })
        await expect(promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-267d01f9',
          targetSuperagentId: 'pm-1acp',
        })).rejects.toMatchObject({ status: 409, code: 'session_capabilities_frozen' })
      } finally { h.cleanup() }
    }

    // #7: Post-rotate recordForward failure warns and returns 500 WITHOUT revoking newSessionId.
    {
      const h = promoteHarness({
        hasWorkbenchSourceState: async () => true,
        rotateWorkbenchSession: async input => ({
          ok: true,
          fromOriginSessionId: input.fromOriginSessionId,
          toOriginSessionId: input.toOriginSessionId,
          host: 'dsh-superagent',
          clientRequestId: input.clientRequestId,
        }),
      })
      try {
        h.host.recordForward = vi.fn(() => { throw new Error('forward kv write failed') })
        await expect(promoteSuperagent(h.host as never, {
          sourceSessionId: 'session-plain',
          newSuperagent: { name: 'Post Rotate Forward Fail' },
        })).rejects.toMatchObject({ status: 500, message: 'forward kv write failed' })
        expect(h.released).not.toContain('session-superagent-1')
        expect(h.archived.map(a => a.sessionId)).not.toContain('session-superagent-1')
        expect(h.context.logger.warn).toHaveBeenCalled()
      } finally { h.cleanup() }
    }

    // #8: lead_team_create_superagent and superagent_team_spawn_subagent call releaseSession + archiveSession on failure.
    {
      const { repo, engine } = engineHarness()
      const pm = engine.addSuperagent({ id: 'sa-owner', sessionId: 'session-owner', name: 'Owner', role: 'specialist', layer: 'pm', createdAt: '' })
      engine.addTeam({ id: 'grp-1', name: 'Group 1', kind: 'group', memberIds: [pm.id], leadId: pm.id, createdAt: '' })
      const released: string[] = []
      const archived: string[] = []
      vi.spyOn(engine, 'addSuperagent').mockImplementation(() => { throw new Error('db fail lead') })
      vi.spyOn(engine, 'spawnTeamSubagent').mockImplementation(() => { throw new Error('db fail spawn') })

      const leadTools = leadTeamTools({
        engine,
        store: { team: repo.team },
        rooms: { ensure: async t => t, postPerson: async () => { throw new Error('unused') } },
        leadId: 'bob',
        createNativeSession: async () => 'session-orphan-lead-1',
        releaseSession: (sid, opts) => { released.push(`${sid}:${String(opts?.keepInbox)}`) },
        archiveSession: async sid => { archived.push(sid); return true },
      })
      const createTool = leadTools.find(item => item.name === 'lead_team_create_superagent')!
      await expect(createTool.execute({ name: 'Doomed' }, new AbortController().signal)).rejects.toThrow('db fail lead')

      const specTools = superagentTools({
        engine,
        rooms: { sync: async t => t, removeMember: async () => { throw new Error('unused') } },
        superagent: pm,
        createNativeSession: async () => 'session-orphan-spawn-1',
        releaseSession: (sid, opts) => { released.push(`${sid}:${String(opts?.keepInbox)}`) },
        archiveSession: async sid => { archived.push(sid); return true },
      })
      const spawnTool = specTools.find(item => item.name === 'superagent_team_spawn_subagent')!
      await expect(spawnTool.execute({ team_id: 'grp-1', name: 'Doomed Child' }, new AbortController().signal)).rejects.toThrow('db fail spawn')

      expect(released).toEqual(['session-orphan-lead-1:false', 'session-orphan-spawn-1:false'])
      expect(archived).toEqual(['session-orphan-lead-1', 'session-orphan-spawn-1'])
    }

    rmSync(projectDir, { recursive: true, force: true })
  })
})
