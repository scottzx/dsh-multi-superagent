/**
 * Tests for Phase 1 PM 1-hop session rotation ("shell swap"):
 * - Configurable `agentPreset` & chronological `sessionHistory` domain model (including Alice L0 root and human hygiene)
 * - `Sessions.ensure` / `Sessions.createNative` preset routing, external ACP model-init skip, and `agent-preset/selected` anti-tug-of-war
 * - `WorkbenchClient.sessionRotate` contract (token fail-closed, headers, RPC body, error codes, binding retention)
 * - `rotateSuperagentSession` 2-hop rotation, Alice L0 rotation, strict call ordering, compensation rollback, active-work summary
 * - Forwarding split-brain prevention (`agent/inbox/inserted` + `agent/pre-step` + chained forwards)
 * - HTTP `POST superagents/:id/rotate-session`, `PATCH`/`POST superagents/:id` (`agentPreset`), and `SuperagentRow` projection
 */
import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import {
  ALICE_ID, MemoryRepositories, RESERVED_SUPERAGENT_PRESETS, UserError, checkedAgentPreset, isExternalAcpPreset,
  isRootSuperagent, normalizeSessionHistory, sessionIdOfSuperagent, sessionWorkingDirectory,
  type Policy, type SessionCapabilities, type Superagent,
} from '../src/core/index.ts'
import { Engine } from '../src/core/engine.ts'
import { KV, type SessionForwardRule } from '../src/kv.ts'
import { resolveSuperagentMemoryNamespace } from '../src/app/runtime.ts'
import { SUPERAGENT_PRESET, type EnsureSessionOptions } from '../src/app/sessions.ts'
import type { SessionHandoff } from '../src/app/session-handoff.ts'
import {
  RotateSessionError, formatRotatedMemoryMarkdown, rotateSuperagentSession, safeRotatedFilename,
  writeRotatedMemoryFile, type RotateSessionHost, type RotateSessionResult, type RotateWorkbenchInput,
} from '../src/app/session-rotate.ts'
import { finalizeShellPostCommit } from '../src/app/session-shell.ts'
import { superagentList, teamList, teamRoomRoster } from '../src/app/views/teams.ts'
import {
  WorkbenchClient, WorkbenchHttpError, type WorkbenchClientOptions, type WorkbenchSessionRotateResult,
} from '../src/app/workbench-client.ts'
import { startRuntime } from './fixtures/host.ts'
import { fakeWorkbench } from './fixtures/workbench.ts'

type TransportCall = { url: string; init: RequestInit }

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function makeTransport(reply: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: TransportCall[] = []
  const stub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const sent = init ?? {}
    calls.push({ url, init: sent })
    return await reply(url, sent)
  }) as unknown as typeof fetch
  return { stub, calls }
}

const makeWorkbench = (stub: typeof fetch, options: Partial<WorkbenchClientOptions> = {}) => new WorkbenchClient({
  baseUrl: 'http://gw.test:36814', fetch: stub, readConfig: false, env: {}, ...options,
})

const policy = (): Policy => ({
  version: 'v1', paused: false, evalTimeoutMs: 60_000,
  gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false,
})

function engineHarness(stateDir = '/tmp/dsh-rotate-state') {
  const repo = new MemoryRepositories()
  const engine = new Engine({
    repo, stateDir, scope: { scope: () => ({ listened: true, observed: false }) }, policy,
    assessor: { request: vi.fn(), release: vi.fn() },
    executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
  })
  return { repo, engine }
}

/** Unit-level harness for `rotateSuperagentSession` recording exact call sequences and supporting rollback injection. */
function rotateHarness(options: {
  mintNative?: boolean
  archiveError?: Error
  bindError?: Error
  rotateError?: Error
  activeWorkSummary?: string | Error
  initialPreset?: string
  seedAlice?: boolean
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-rotate-unit-'))
  const stateDir = join(root, 'state')
  const projectDir = join(root, 'proj-alpha')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })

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
  const alice = engine.ensureAlice(stateDir, options.seedAlice ? 'session-alice-0' : undefined)
  engine.ensureHuman()
  const pm = engine.addSuperagent({
    id: 'pm-alpha',
    name: 'Alpha PM',
    role: 'specialist',
    layer: 'pm',
    resident: true,
    sessionId: 'session-pm-0',
    directory: projectDir,
    sessionCapabilities: { pm: true, resident: true, homeCwd: projectDir },
    ...(options.initialPreset ? { agentPreset: options.initialPreset } : {}),
    createdAt: '2026-12-20T00:00:00.000Z',
  })

  // Seed AGENTS.md in PM's role directory to verify it stays untouched across rotations.
  const pmRoleDir = sessionWorkingDirectory(pm, stateDir, existsSync)
  mkdirSync(pmRoleDir, { recursive: true })
  writeFileSync(join(pmRoleDir, 'AGENTS.md'), '# Alpha PM Persona\n', 'utf8')

  const sequence: string[] = []
  const minted: { sessionId: string; cwd: string; title: string; options?: EnsureSessionOptions }[] = []
  const bound: { sessionId: string; capabilities: SessionCapabilities }[] = []
  const rotatedRpc: RotateWorkbenchInput[] = []
  const ensured: Superagent[] = []
  const injected: { sessionId: string; requestId: string; text: string; summary: string }[] = []
  const released: { sessionId: string; keepInbox?: boolean }[] = []
  const archived: string[] = []
  let counter = 0
  let clockTick = 0

  const context = {
    agents: { get: () => undefined },
    workspaceRegistry: {
      archiveSession: vi.fn(async (sessionId: string) => {
        sequence.push(`archiveSession:${sessionId}`)
        if (options.archiveError) throw options.archiveError
        archived.push(sessionId)
      }),
    },
    logger: { warn: vi.fn() },
  }

  const host: RotateSessionHost = {
    context: context as never,
    store,
    engine,
    machine: { stateDir },
    now: () => `2026-12-23T10:0${++clockTick}:00.000Z`,
    createNativeSession: vi.fn(async (cwd: string, title: string, opts?: EnsureSessionOptions) => {
      if (options.mintNative === false) return undefined
      const sessionId = `session-pm-${++counter}`
      sequence.push(`createNativeSession:${sessionId}`)
      minted.push({ sessionId, cwd, title, options: opts })
      return sessionId
    }),
    bindSession: vi.fn(async (sessionId: string, capabilities: SessionCapabilities) => {
      sequence.push(`bindSession:${sessionId}`)
      if (options.bindError) throw options.bindError
      bound.push({ sessionId, capabilities })
    }),
    rotateWorkbenchSession: vi.fn(async (input: RotateWorkbenchInput): Promise<WorkbenchSessionRotateResult> => {
      sequence.push(`rotateWorkbenchSession:${input.fromOriginSessionId}->${input.toOriginSessionId}`)
      if (options.rotateError) throw options.rotateError
      rotatedRpc.push(input)
      return {
        ok: true,
        rotationId: 'rot-uuid-1',
        fromOriginSessionId: input.fromOriginSessionId,
        toOriginSessionId: input.toOriginSessionId,
        host: 'dsh-superagent',
        clientRequestId: input.clientRequestId,
        rotatedAt: '2026-12-24T01:00:00.000Z',
        migrated: {
          jobs: ['job-1', 'job-2'],
          todos: 1,
          processRequests: 1,
          executionNotices: 0,
          remoteNotices: 0,
          subscriptions: 3,
          reviewerBindings: 0,
          cases: 0,
          heartbeatMigrated: true,
        },
        successionDepth: 1,
      }
    }),
    readActiveWorkSummary: vi.fn(async (sessionId: string) => {
      sequence.push(`readActiveWorkSummary:${sessionId}`)
      if (options.activeWorkSummary instanceof Error) throw options.activeWorkSummary
      return options.activeWorkSummary
    }),
    extractHandoff: vi.fn(async (sourceSessionId: string): Promise<SessionHandoff> => {
      sequence.push(`extractHandoff:${sourceSessionId}`)
      return {
        sourceSessionId,
        extractor: '1session',
        cwd: pmRoleDir,
        ...(options.initialPreset ? { agentPreset: options.initialPreset } : {}),
        totalTurns: 4,
        includedTurns: 4,
        charCount: 42,
        markdown: `# Handoff from ${sourceSessionId}\n\nKeep shipping.`,
      }
    }),
    ensureSuperagentSession: vi.fn(async (superagent: Superagent) => {
      sequence.push(`ensureSuperagentSession:${sessionIdOfSuperagent(superagent)}`)
      ensured.push(superagent)
    }),
    injectContext: vi.fn(async (sessionId: string, requestId: string, text: string, summary: string) => {
      sequence.push(`injectContext:${sessionId}`)
      injected.push({ sessionId, requestId, text, summary })
    }),
    forwardRule: (sourceSessionId: string) => (store.get<Record<string, SessionForwardRule>>(KV.sessions.forwards) ?? {})[sourceSessionId],
    recordForward: vi.fn((sourceSessionId: string, targetSessionId: string, targetSuperagentId: string, rotatedAt = '2026-12-23T10:00:00.000Z') => {
      sequence.push(`recordForward:${sourceSessionId}->${targetSessionId}`)
      const current = store.get<Record<string, SessionForwardRule>>(KV.sessions.forwards) ?? {}
      const rule: SessionForwardRule = { targetSessionId, targetSuperagentId, promotedAt: rotatedAt }
      store.set(KV.sessions.forwards, { ...current, [sourceSessionId]: rule })
      return rule
    }),
    releaseSession: vi.fn((sessionId: string, opts?: { keepInbox?: boolean }) => {
      sequence.push(`releaseSession:${sessionId}:keepInbox=${String(opts?.keepInbox)}`)
      released.push({ sessionId, keepInbox: opts?.keepInbox })
    }),
  }

  return {
    root, stateDir, projectDir, pmRoleDir,
    alice, pm, engine, store, host,
    sequence, minted, bound, rotatedRpc, ensured, injected, released, archived,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

describe('domain model: agentPreset & sessionHistory', () => {
  it('validates agentPreset, rejects reserved internal presets, and keeps human seats clean', () => {
    expect(checkedAgentPreset('  oneagents-acp-agy2-pm  ')).toBe('oneagents-acp-agy2-pm')
    expect(checkedAgentPreset(SUPERAGENT_PRESET)).toBe(SUPERAGENT_PRESET)
    expect(checkedAgentPreset('standard')).toBe('standard')
    expect(isExternalAcpPreset('oneagents-acp-agy2-pm')).toBe(true)
    expect(isExternalAcpPreset(SUPERAGENT_PRESET)).toBe(false)

    for (const bad of ['', '   ', 'has space', 'ctrl\nchar', ...RESERVED_SUPERAGENT_PRESETS]) {
      expect(() => checkedAgentPreset(bad)).toThrow(UserError)
      try { checkedAgentPreset(bad) } catch (err) {
        expect((err as UserError).code).toBe('invalidAgentPreset')
      }
    }

    const { engine } = engineHarness()
    const human = engine.addSuperagent({
      id: 'me', name: 'You', role: 'human',
      agentPreset: 'oneagents-acp-agy2-pm',
      sessionHistory: [{ sessionId: 's1', startedAt: '2026-01-01T00:00:00.000Z' }],
      createdAt: '',
    })
    expect(human.agentPreset).toBeUndefined()
    expect(human.sessionHistory).toBeUndefined()

    const updatedHuman = engine.updateSuperagent('me', {
      name: 'Owner',
      agentPreset: 'oneagents-acp-agy2-pm',
      sessionHistory: [{ sessionId: 's1', startedAt: '2026-01-01T00:00:00.000Z' }],
    })
    expect(updatedHuman.agentPreset).toBeUndefined()
    expect(updatedHuman.sessionHistory).toBeUndefined()
  })

  it('allows Alice (L0 root) to update sessionId, agentPreset, and sessionHistory while preserving root invariants', () => {
    const { engine } = engineHarness('/tmp/dsh-alice-root')
    const alice = engine.ensureAlice('/tmp/dsh-alice-root', 'session-alice-0')
    const updated = engine.updateSuperagent(alice.id, {
      sessionId: 'session-alice-1',
      agentPreset: 'oneagents-acp-agy2-pm',
      sessionHistory: [{
        sessionId: 'session-alice-0',
        agentPreset: SUPERAGENT_PRESET,
        startedAt: '2026-12-20T00:00:00.000Z',
        rotatedAt: '2026-12-23T00:00:00.000Z',
        reason: 'context full',
        archived: true,
      }],
    })
    expect(updated.sessionId).toBe('session-alice-1')
    expect(updated.agentPreset).toBe('oneagents-acp-agy2-pm')
    expect(updated.sessionHistory).toHaveLength(1)
    expect(isRootSuperagent(updated)).toBe(true)
    expect(updated.isRoot).toBe(true)
    expect(updated.level).toBe(0)
    expect(updated.layer).toBe('pm')
    expect(updated.builtin).toBe(true)
    expect(updated.resident).toBe(true)
    expect(updated.sessionCapabilities).toEqual({ pm: true, resident: true, homeCwd: '/tmp/dsh-alice-root',
      roleKind: 'alice', roleId: alice.id })
  })
})

describe('WorkbenchClient.sessionRotate contract', () => {
  it('sends POST /invoke with X-1agents-SuperAgent-Token, session_rotate params, and retains boundSessions', async () => {
    const { stub, calls } = makeTransport(() => jsonResponse(200, {
      result: {
        rotationId: 'rot-uuid-contract',
        fromOriginSessionId: 'session-old',
        toOriginSessionId: 'session-new',
        host: 'dsh-superagent',
        rotatedAt: '2026-12-24T01:00:00.000Z',
        reason: 'upgrade to agy2',
        migrated: {
          jobs: ['job-1', 'job-2', 'job-3'],
          todos: 2,
          processRequests: 1,
          executionNotices: 4,
          remoteNotices: 0,
          subscriptions: 5,
          reviewerBindings: 0,
          cases: 1,
          heartbeatMigrated: true,
        },
        successionDepth: 1,
      },
    }))
    const wb = makeWorkbench(stub, { superAgentToken: 'sa-secret-token' })
    const result = await wb.sessionRotate({
      fromOriginSessionId: 'session-old',
      toOriginSessionId: 'session-new',
      host: 'dsh-superagent',
      clientRequestId: 'req-rot-1',
      reason: 'upgrade to agy2',
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://gw.test:36814/invoke')
    expect(calls[0]!.init.method).toBe('POST')
    expect(calls[0]!.init.redirect).toBe('error')
    expect(calls[0]!.init.headers).toEqual({
      'content-type': 'application/json',
      'X-1agents-SuperAgent-Token': 'sa-secret-token',
    })
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      method: 'session_rotate',
      params: {
        fromOriginSessionId: 'session-old',
        toOriginSessionId: 'session-new',
        host: 'dsh-superagent',
        clientRequestId: 'req-rot-1',
        reason: 'upgrade to agy2',
      },
    })
    expect(result).toMatchObject({
      ok: true,
      rotationId: 'rot-uuid-contract',
      fromOriginSessionId: 'session-old',
      toOriginSessionId: 'session-new',
      host: 'dsh-superagent',
      clientRequestId: 'req-rot-1',
      rotatedAt: '2026-12-24T01:00:00.000Z',
      reason: 'upgrade to agy2',
      migrated: {
        jobs: ['job-1', 'job-2', 'job-3'],
        todos: 2,
        processRequests: 1,
        executionNotices: 4,
        remoteNotices: 0,
        subscriptions: 5,
        reviewerBindings: 0,
        cases: 1,
        heartbeatMigrated: true,
      },
      successionDepth: 1,
    })
    expect(wb.bound('session-new')).toBe(true)
    expect(JSON.stringify(wb)).not.toContain('sa-secret-token')
  })

  it('fails closed without ONEAGENTS_SUPERAGENT_TOKEN and preserves structured gateway error codes', async () => {
    const noTokenTransport = makeTransport(() => jsonResponse(200, { result: { ok: true } }))
    const noTokenClient = makeWorkbench(noTokenTransport.stub)
    await expect(noTokenClient.sessionRotate({
      fromOriginSessionId: 's0', toOriginSessionId: 's1', host: 'dsh-superagent', clientRequestId: 'r0',
    })).rejects.toMatchObject({
      name: 'WorkbenchHttpError',
      status: 0,
      code: 'missing_super_agent_token',
    })
    expect(noTokenTransport.calls).toHaveLength(0)

    const cases: Array<[number, Record<string, unknown>, string]> = [
      [403, { error: { code: 'superagent_capability_auth_required', message: 'Invalid superagent token' } }, 'superagent_capability_auth_required'],
      [400, { code: 'INVALID_PARAMS', message: 'Missing clientRequestId' }, 'INVALID_PARAMS'],
      [409, { error: 'TARGET_NOT_BOUND', message: 'Target session is not bound' }, 'TARGET_NOT_BOUND'],
      [409, { error: { code: 'TARGET_NOT_EMPTY', message: 'Target already has jobs' } }, 'TARGET_NOT_EMPTY'],
      [409, { error: { code: 'ALREADY_ROTATED', message: 'Already rotated' } }, 'ALREADY_ROTATED'],
      [409, { error: { code: 'ROTATION_CYCLE', message: 'Cycle detected' } }, 'ROTATION_CYCLE'],
      [409, { error: { code: -32009, data: { code: 'IDEMPOTENCY_CONFLICT' }, message: 'Request id reused' } }, 'IDEMPOTENCY_CONFLICT'],
      [409, { error: { code: 'SESSION_ROTATED_OUT', message: 'Retired session refused' } }, 'SESSION_ROTATED_OUT'],
    ]
    for (const [status, payload, expectedCode] of cases) {
      const { stub } = makeTransport(() => jsonResponse(status, payload))
      const wb = makeWorkbench(stub, { superAgentToken: 'sa-secret' })
      const err = await wb.sessionRotate({
        fromOriginSessionId: 's0', toOriginSessionId: 's1', host: 'dsh-superagent', clientRequestId: 'r1',
      }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(WorkbenchHttpError)
      expect(err).toMatchObject({ status, code: expectedCode })
      expect(wb.bound('s1')).toBe(false)
    }
  })
})

describe('rotateSuperagentSession core workflow', () => {
  it('executes a 2-hop rotation (oneagents-acp-agy2-pm -> dsh-superagent-superagent -> oneagents-acp-agy2-pm) with stable id, memory namespace, AGENTS.md dir, and strict ordering', async () => {
    const h = rotateHarness({
      initialPreset: 'oneagents-acp-agy2-pm',
      activeWorkSummary: '### Active Tasks\n- `job-42` Build UI (working, worker-ui)',
    })
    try {
      const beforeNamespace = resolveSuperagentMemoryNamespace(h.store as never, 'session-pm-0')
      expect(beforeNamespace).toBe('agent:pm-alpha')

      // Hop 1: oneagents-acp-agy2-pm -> dsh-superagent-superagent (with explicit native model)
      const hop1 = await rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        agentPreset: SUPERAGENT_PRESET,
        model: { provider: 'anthropic', model: 'claude-sonnet-4-5', reasoningEffort: 'high' },
        reason: 'switch to native DSH for deep refactor',
        clientRequestId: 'rot-hop-1',
      })
      expect(hop1.id).toBe('pm-alpha')
      expect(hop1.previousSessionId).toBe('session-pm-0')
      expect(hop1.sessionId).toBe('session-pm-1')
      expect(hop1.previousAgentPreset).toBe('oneagents-acp-agy2-pm')
      expect(hop1.agentPreset).toBe(SUPERAGENT_PRESET)
      expect(hop1.archived).toBe(true)
      expect(hop1.handoffMode).toBe('summary')
      expect(hop1.workbenchRotated).toBe(true)
      expect(hop1.workbenchResult?.migrated?.jobs).toEqual(['job-1', 'job-2'])
      expect(hop1.workbenchResult?.successionDepth).toBe(1)
      expect(hop1.sessionHistory).toEqual([{
        sessionId: 'session-pm-0',
        agentPreset: 'oneagents-acp-agy2-pm',
        startedAt: '2026-12-20T00:00:00.000Z',
        rotatedAt: hop1.rotatedAt,
        reason: 'switch to native DSH for deep refactor',
        clientRequestId: 'rot-hop-1',
        archived: true,
      }])

      // Verify exact bindSession capability stamp `{ pm: true, resident: true, homeCwd }`.
      expect(h.bound).toContainEqual({
        sessionId: 'session-pm-1',
        capabilities: { pm: true, resident: true, homeCwd: h.projectDir, roleKind: 'pm', roleId: 'pm-alpha' },
      })

      // Verify strict ordering invariant (B-1 + M-2):
      // extractHandoff -> createNativeSession -> bindSession -> rotateWorkbenchSession -> recordForward -> releaseSession(old) -> ensureSuperagentSession -> injectContext -> archiveSession(old)
      const idxCreate = h.sequence.indexOf('createNativeSession:session-pm-1')
      const idxBind = h.sequence.indexOf('bindSession:session-pm-1')
      const idxRotate = h.sequence.indexOf('rotateWorkbenchSession:session-pm-0->session-pm-1')
      const idxForward = h.sequence.indexOf('recordForward:session-pm-0->session-pm-1')
      const idxRelease = h.sequence.indexOf('releaseSession:session-pm-0:keepInbox=true')
      const idxEnsure = h.sequence.indexOf('ensureSuperagentSession:session-pm-1')
      const idxInject = h.sequence.indexOf('injectContext:session-pm-1')
      const idxArchive = h.sequence.indexOf('archiveSession:session-pm-0')
      expect(idxCreate).toBeGreaterThanOrEqual(0)
      expect(idxBind).toBeGreaterThan(idxCreate)
      expect(idxRotate).toBeGreaterThan(idxBind)
      // M-2: recordForward runs immediately after rotateWorkbenchSession, strictly before ensureSuperagentSession and injectContext.
      expect(idxForward).toBe(idxRotate + 1)
      expect(idxRelease).toBeGreaterThan(idxForward)
      expect(idxEnsure).toBeGreaterThan(idxRelease)
      expect(idxInject).toBeGreaterThan(idxEnsure)
      expect(idxArchive).toBeGreaterThan(idxInject)

      // Model option passed to native preset creation.
      expect(h.minted[0]!.options).toEqual({
        agentPreset: SUPERAGENT_PRESET,
        model: { provider: 'anthropic', model: 'claude-sonnet-4-5', reasoningEffort: 'high' },
      })

      // Durable rotated handoff file written under `<roleDir>/tdai-memory/rotated-from-<safeOldId>.md`.
      const expectedFile1 = join(h.pmRoleDir, 'tdai-memory', safeRotatedFilename('session-pm-0'))
      expect(hop1.memoryFilePath).toBe(expectedFile1)
      expect(existsSync(expectedFile1)).toBe(true)
      const fileText1 = readFileSync(expectedFile1, 'utf8')
      expect(fileText1).toContain('from_session_id: session-pm-0')
      expect(fileText1).toContain('to_session_id: session-pm-1')
      expect(fileText1).toContain('job-42')

      // Silent injection includes archived note, handoff body, and active 1ACP work summary.
      expect(h.injected[0]!.sessionId).toBe('session-pm-1')
      expect(h.injected[0]!.text).toContain('previous Session shift has been archived')
      expect(h.injected[0]!.text).toContain('job-42')
      expect(h.injected[0]!.text).toContain('Handoff from session-pm-0')

      // Role identity, AGENTS.md directory, and memory namespace remain completely unchanged.
      const afterHop1 = h.engine.superagent('pm-alpha')!
      expect(afterHop1.id).toBe('pm-alpha')
      expect(sessionWorkingDirectory(afterHop1, h.stateDir, existsSync)).toBe(h.pmRoleDir)
      expect(readFileSync(join(h.pmRoleDir, 'AGENTS.md'), 'utf8')).toBe('# Alpha PM Persona\n')
      expect(resolveSuperagentMemoryNamespace(h.store as never, 'session-pm-1')).toBe('agent:pm-alpha')
      expect(resolveSuperagentMemoryNamespace(h.store as never, 'session-pm-0')).toBeUndefined()

      // Hop 2: dsh-superagent-superagent -> oneagents-acp-agy2-pm
      const hop2 = await rotateSuperagentSession(h.host, {
        superagentId: 'session-pm-1', // also resolvable by current sessionId!
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'back to agy2 PM shell',
        clientRequestId: 'rot-hop-2',
      })
      expect(hop2.id).toBe('pm-alpha')
      expect(hop2.previousSessionId).toBe('session-pm-1')
      expect(hop2.sessionId).toBe('session-pm-2')
      expect(hop2.previousAgentPreset).toBe(SUPERAGENT_PRESET)
      expect(hop2.agentPreset).toBe('oneagents-acp-agy2-pm')
      expect(hop2.sessionHistory).toHaveLength(2)
      expect(hop2.sessionHistory[0]!.sessionId).toBe('session-pm-0')
      expect(hop2.sessionHistory[1]).toEqual({
        sessionId: 'session-pm-1',
        agentPreset: SUPERAGENT_PRESET,
        startedAt: hop1.rotatedAt,
        rotatedAt: hop2.rotatedAt,
        reason: 'back to agy2 PM shell',
        clientRequestId: 'rot-hop-2',
        archived: true,
      })

      const afterHop2 = h.engine.superagent('pm-alpha')!
      expect(afterHop2.id).toBe('pm-alpha')
      expect(sessionWorkingDirectory(afterHop2, h.stateDir, existsSync)).toBe(h.pmRoleDir)
      expect(resolveSuperagentMemoryNamespace(h.store as never, 'session-pm-2')).toBe('agent:pm-alpha')
    } finally {
      h.cleanup()
    }
  })

  it('B-1: rolls back only orphan new shell and NEVER releases old shell when bindSession or 1ACP session_rotate fails', async () => {
    // 1. bindSession fails
    {
      const h = rotateHarness({
        initialPreset: SUPERAGENT_PRESET,
        bindError: new WorkbenchHttpError('session_capability_declare failed', 403, 'superagent_capability_auth_required'),
      })
      try {
        const before = structuredClone(h.engine.superagent('pm-alpha')!)
        const err = await rotateSuperagentSession(h.host, {
          superagentId: 'pm-alpha',
          agentPreset: 'oneagents-acp-agy2-pm',
        }).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(RotateSessionError)
        expect(err).toMatchObject({ status: 403, code: 'superagent_capability_auth_required' })

        const orphanId = h.minted[0]!.sessionId
        expect(h.released).toEqual([{ sessionId: orphanId, keepInbox: false }])
        expect(h.released.some(entry => entry.sessionId === 'session-pm-0')).toBe(false)
        expect(h.archived).toEqual([orphanId])
        expect(h.engine.superagent('pm-alpha')).toEqual(before)
        expect(h.host.forwardRule!('session-pm-0')).toBeUndefined()
      } finally {
        h.cleanup()
      }
    }

    // 2. rotateWorkbenchSession fails with 409 codes
    for (const code of ['TARGET_NOT_BOUND', 'ALREADY_ROTATED', 'ROTATION_CYCLE'] as const) {
      const h = rotateHarness({
        initialPreset: SUPERAGENT_PRESET,
        rotateError: new WorkbenchHttpError(`1ACP refused rotation: ${code}`, 409, code),
      })
      try {
        const before = structuredClone(h.engine.superagent('pm-alpha')!)
        const err = await rotateSuperagentSession(h.host, {
          superagentId: 'pm-alpha',
          agentPreset: 'oneagents-acp-agy2-pm',
        }).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(RotateSessionError)
        expect(err).toMatchObject({ status: 409, code })

        // New orphan shell was created, bound, then released (keepInbox: false) and archived on rollback.
        // Old shell was NEVER released!
        expect(h.minted).toHaveLength(1)
        const orphanId = h.minted[0]!.sessionId
        expect(h.released).toEqual([{ sessionId: orphanId, keepInbox: false }])
        expect(h.released.some(entry => entry.sessionId === 'session-pm-0')).toBe(false)
        expect(h.archived).toEqual([orphanId])
        expect(h.injected).toHaveLength(0)

        // Roster and forwards are completely untouched.
        expect(h.engine.superagent('pm-alpha')).toEqual(before)
        expect(h.host.forwardRule!('session-pm-0')).toBeUndefined()
      } finally {
        h.cleanup()
      }
    }
  })

  it('B-2: past point-of-no-return (after session_rotate succeeds), post-commit failures NEVER release or archive newSessionId', async () => {
    for (const failureMode of ['writeMemory', 'ensureSession', 'injectContext'] as const) {
      const h = rotateHarness({ initialPreset: SUPERAGENT_PRESET })
      try {
        if (failureMode === 'writeMemory') {
          h.host.writeRotatedMemory = () => { throw new Error('disk full') }
        } else if (failureMode === 'ensureSession') {
          h.host.ensureSuperagentSession = vi.fn(async () => { throw new Error('room sync unavailable') })
        } else if (failureMode === 'injectContext') {
          h.host.injectContext = vi.fn(async () => { throw new Error('inject timeout') })
        }

        const result = await rotateSuperagentSession(h.host, {
          superagentId: 'pm-alpha',
          agentPreset: 'oneagents-acp-agy2-pm',
          clientRequestId: `b2-${failureMode}`,
        })

        expect(result.sessionId).toBe('session-pm-1')
        expect(result.previousSessionId).toBe('session-pm-0')
        if (failureMode === 'writeMemory') expect(result.memoryFilePath).toBe('')

        // Point of no return: newSessionId is NEVER released or archived!
        expect(h.released.some(r => r.sessionId === 'session-pm-1')).toBe(false)
        expect(h.archived).not.toContain('session-pm-1')

        // Old shell WAS released and forward rule + roster switch ARE committed.
        expect(h.released).toContainEqual({ sessionId: 'session-pm-0', keepInbox: true })
        expect(h.host.forwardRule!('session-pm-0')?.targetSessionId).toBe('session-pm-1')
        expect(h.engine.superagent('pm-alpha')?.sessionId).toBe('session-pm-1')
        expect(h.engine.superagent('pm-alpha')?.agentPreset).toBe('oneagents-acp-agy2-pm')
      } finally {
        h.cleanup()
      }
    }

    // Even if updateSuperagent itself throws after session_rotate succeeds, NEVER cleanupOrphan(newSessionId).
    const h = rotateHarness({ initialPreset: SUPERAGENT_PRESET })
    try {
      const failingHost: RotateSessionHost = {
        ...h.host,
        engine: {
          updateSuperagent: () => { throw new Error('sqlite busy') },
        },
      }
      await expect(rotateSuperagentSession(failingHost, {
        superagentId: 'pm-alpha',
        agentPreset: 'oneagents-acp-agy2-pm',
      })).rejects.toMatchObject({ status: 500 })
      expect(h.released.some(r => r.sessionId === 'session-pm-1')).toBe(false)
      expect(h.archived).not.toContain('session-pm-1')
      expect(h.host.forwardRule!('session-pm-0')?.targetSessionId).toBe('session-pm-1')
    } finally {
      h.cleanup()
    }
  })

  it('M-3: preserves current superagent.agentPreset when agentPreset is omitted, and enforces ACP model rejection', async () => {
    const h = rotateHarness({ initialPreset: 'oneagents-acp-agy2-pm' })
    try {
      // Passing DSH model while omitting agentPreset on an external ACP PM must be rejected with 400.
      await expect(rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        model: { provider: 'openai', model: 'gpt-5' },
      })).rejects.toMatchObject({ status: 400, code: 'MODEL_NOT_ALLOWED_FOR_ACP_PRESET' })
      expect(h.minted).toHaveLength(0)

      // Omitting agentPreset without model rotates onto a fresh shift with the same `oneagents-acp-agy2-pm` preset.
      const res = await rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        reason: 'fresh shift same shell',
      })
      expect(res.previousAgentPreset).toBe('oneagents-acp-agy2-pm')
      expect(res.agentPreset).toBe('oneagents-acp-agy2-pm')
      expect(h.minted[0]!.options).toEqual({ agentPreset: 'oneagents-acp-agy2-pm' })
    } finally {
      h.cleanup()
    }
  })

  it('M-4: enforces durable clientRequestId idempotency (zero-side-effect replay & 409 IDEMPOTENCY_CONFLICT) and per-superagent concurrency mutex', async () => {
    const h = rotateHarness({ initialPreset: SUPERAGENT_PRESET })
    try {
      // 1. Concurrency mutex: second concurrent call for the same superagentId gets 409 ROTATION_IN_PROGRESS.
      let releaseFirstMint!: () => void
      const firstMintGate = new Promise<void>(resolve => { releaseFirstMint = resolve })
      const baseCreate = h.host.createNativeSession
      let firstCall = true
      h.host.createNativeSession = vi.fn(async (cwd, title, opts) => {
        if (firstCall) {
          firstCall = false
          await firstMintGate
        }
        return baseCreate(cwd, title, opts)
      })

      const firstPromise = rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'idem-shift',
        clientRequestId: 'req-idem-1',
      })

      // Wait until first call reaches createNativeSession (lock is held).
      await vi.waitFor(() => {
        expect(h.host.createNativeSession).toHaveBeenCalledTimes(1)
      })

      await expect(rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        agentPreset: 'oneagents-acp-agy2-pm',
        clientRequestId: 'req-concurrent-2',
      })).rejects.toMatchObject({ status: 409, code: 'ROTATION_IN_PROGRESS' })

      releaseFirstMint()
      const firstResult = await firstPromise
      expect(firstResult.sessionId).toBe('session-pm-1')
      expect(h.minted).toHaveLength(1)

      // 2. Same clientRequestId + identical params -> returns exact cached result with ZERO side effects.
      const replay = await rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'idem-shift',
        clientRequestId: 'req-idem-1',
      })
      expect(replay).toEqual(firstResult)
      expect(h.minted).toHaveLength(1)
      expect(h.rotatedRpc).toHaveLength(1)

      // Also works when replaying with the old sessionId reference.
      const replayByOldSid = await rotateSuperagentSession(h.host, {
        superagentId: 'session-pm-0',
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'idem-shift',
        clientRequestId: 'req-idem-1',
      })
      expect(replayByOldSid).toEqual(firstResult)
      expect(h.minted).toHaveLength(1)

      // 3. Same clientRequestId + different params -> 409 IDEMPOTENCY_CONFLICT.
      await expect(rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        agentPreset: SUPERAGENT_PRESET,
        reason: 'idem-shift',
        clientRequestId: 'req-idem-1',
      })).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_CONFLICT' })
      expect(h.minted).toHaveLength(1)
    } finally {
      h.cleanup()
    }
  })

  it('sanitizes rotated memory filenames against traversal/oversized ids, prevents YAML frontmatter injection, and bounds/deduplicates sessionHistory', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-rotate-fence-'))
    try {
      const roleDir = join(root, 'role')
      mkdirSync(roleDir, { recursive: true })
      const handoff: SessionHandoff = {
        sourceSessionId: '../../etc/passwd',
        extractor: 'fallback',
        totalTurns: 1,
        includedTurns: 1,
        charCount: 10,
        markdown: '# Notes',
      }

      for (const maliciousId of ['../../etc/passwd', '..', '../..', 'a'.repeat(500), '///']) {
        const fname = safeRotatedFilename(maliciousId)
        expect(fname).not.toContain('/')
        expect(fname).not.toContain('\\')
        expect(fname).not.toContain('..')
        expect(fname.length).toBeLessThanOrEqual('rotated-from-'.length + 120 + '.md'.length)

        const written = writeRotatedMemoryFile(roleDir, handoff, {
          rotatedAt: '2026-12-23T10:00:00.000Z',
          superagentId: 'pm-alpha',
          superagentName: 'Alpha PM',
          fromSessionId: maliciousId,
          toSessionId: 'session-new-1',
          toAgentPreset: SUPERAGENT_PRESET,
          reason: 'line1\n---\ninjected: true\r\nline2',
        })
        expect(written.startsWith(join(roleDir, 'tdai-memory'))).toBe(true)
        const text = readFileSync(written, 'utf8')
        // Frontmatter remains strictly bounded by exactly one opening and one closing `---` delimiter.
        const delimiters = text.split('\n').filter(line => line === '---')
        expect(delimiters).toHaveLength(2)
        expect(text).toContain('reason: line1 --- injected: true line2')
      }

      const md = formatRotatedMemoryMarkdown(handoff, {
        rotatedAt: '2026-12-23T10:00:00.000Z',
        superagentId: 'pm\nid',
        superagentName: 'Alpha',
        fromSessionId: 'old\rsid',
        toSessionId: 'new\nsid',
        toAgentPreset: SUPERAGENT_PRESET,
        reason: 'multi\nline\rreason',
      })
      expect(md.split('\n').filter(line => line === '---')).toHaveLength(2)
      expect(md).toContain('superagent_id: pm id')
      expect(md).toContain('reason: multi line reason')

      // normalizeSessionHistory deduplicates by sessionId (keeping latest), preserves clientRequestId, and caps at 100 entries.
      const many = Array.from({ length: 120 }, (_, i) => ({
        sessionId: `session-${i}`,
        startedAt: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`,
        clientRequestId: `req-${i}`,
        archived: i % 2 === 0,
      }))
      many.push({
        sessionId: 'session-50',
        startedAt: '2026-02-01T00:00:00.000Z',
        clientRequestId: 'req-50-updated',
        archived: true,
      })
      const normalized = normalizeSessionHistory(many)
      expect(normalized).toHaveLength(100)
      expect(normalized.at(-1)).toEqual({
        sessionId: 'session-50',
        startedAt: '2026-02-01T00:00:00.000Z',
        clientRequestId: 'req-50-updated',
        archived: true,
      })
      expect(normalized.filter(item => item.sessionId === 'session-50')).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rotates both legacy session-* and new sa-<uuid> superagents and refuses forward cycles on rotate', async () => {
    const h = rotateHarness({ initialPreset: SUPERAGENT_PRESET })
    try {
      const legacyDir = join(h.root, 'proj-legacy')
      const saDir = join(h.root, 'proj-sa')
      mkdirSync(legacyDir, { recursive: true })
      mkdirSync(saDir, { recursive: true })

      // Legacy `session-*` id superagent.
      const legacy = h.engine.addSuperagent({
        id: 'session-legacy-pm',
        name: 'Legacy PM',
        role: 'specialist',
        layer: 'pm',
        resident: true,
        directory: legacyDir,
        sessionCapabilities: { pm: true, resident: true, homeCwd: legacyDir },
        createdAt: '2026-12-20T00:00:00.000Z',
      })
      const legacyRes = await rotateSuperagentSession(h.host, {
        superagentId: legacy.id,
        agentPreset: 'oneagents-acp-agy2-pm',
      })
      expect(legacyRes.id).toBe('session-legacy-pm')
      expect(legacyRes.previousSessionId).toBe('session-legacy-pm')
      expect(legacyRes.sessionId).toBe('session-pm-1')

      // New `sa-<uuid>` logical id superagent.
      const sa = h.engine.addSuperagent({
        id: 'sa-11111111-2222-3333-4444-555555555555',
        name: 'SA PM',
        role: 'specialist',
        layer: 'pm',
        resident: true,
        sessionId: 'session-sa-0',
        directory: saDir,
        sessionCapabilities: { pm: true, resident: true, homeCwd: saDir },
        createdAt: '2026-12-20T00:00:00.000Z',
      })
      const saRes = await rotateSuperagentSession(h.host, {
        superagentId: sa.id,
        agentPreset: 'oneagents-acp-agy2-pm',
      })
      expect(saRes.id).toBe('sa-11111111-2222-3333-4444-555555555555')
      expect(saRes.previousSessionId).toBe('session-sa-0')
      expect(saRes.sessionId).toBe('session-pm-2')
      expect(resolveSuperagentMemoryNamespace(h.store as never, 'session-pm-2')).toBe(`agent:${sa.id}`)

      // Forward-cycle refusal: minted shell already forwards back to `oldSessionId`.
      h.store.set(KV.sessions.forwards, {
        ...(h.store.get<Record<string, SessionForwardRule>>(KV.sessions.forwards) ?? {}),
        'session-pm-3': { targetSessionId: 'session-pm-2', targetSuperagentId: sa.id, promotedAt: '2026-12-23T10:00:00.000Z' },
      })
      await expect(rotateSuperagentSession(h.host, {
        superagentId: sa.id,
        agentPreset: SUPERAGENT_PRESET,
      })).rejects.toMatchObject({ status: 409, code: 'ROTATION_CYCLE' })
      expect(h.released).toContainEqual({ sessionId: 'session-pm-3', keepInbox: false })
      expect(h.archived).toContain('session-pm-3')
      expect(h.engine.superagent(sa.id)?.sessionId).toBe('session-pm-2')
    } finally {
      h.cleanup()
    }
  })

  it('validates pre-flight errors without side effects and degrades gracefully when activeWorkSummary or archive fails', async () => {
    const h = rotateHarness({
      activeWorkSummary: new Error('workbench read timeout'),
      archiveError: new Error('archive temporarily failed'),
    })
    try {
      // Unknown -> 404
      await expect(rotateSuperagentSession(h.host, { superagentId: 'ghost' })).rejects.toMatchObject({ status: 404 })
      // Human -> 400
      await expect(rotateSuperagentSession(h.host, { superagentId: 'me' })).rejects.toMatchObject({ status: 400 })
      // Reserved presets -> 400
      for (const preset of RESERVED_SUPERAGENT_PRESETS) {
        await expect(rotateSuperagentSession(h.host, { superagentId: 'pm-alpha', agentPreset: preset }))
          .rejects.toMatchObject({ status: 400, code: 'INVALID_AGENT_PRESET' })
      }
      // External ACP preset with DSH model -> 400
      await expect(rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        agentPreset: 'oneagents-acp-agy2-pm',
        model: { provider: 'openai', model: 'gpt-5' },
      })).rejects.toMatchObject({ status: 400, code: 'MODEL_NOT_ALLOWED_FOR_ACP_PRESET' })

      // Disabled -> 409
      h.engine.updateSuperagent('pm-alpha', { disabled: { at: '2026-12-23T00:00:00.000Z', by: 'panel' } })
      await expect(rotateSuperagentSession(h.host, { superagentId: 'pm-alpha' }))
        .rejects.toMatchObject({ status: 409, code: 'SUPERAGENT_DISABLED' })
      h.engine.updateSuperagent('pm-alpha', { disabled: null })

      // Non-resident -> 409
      h.engine.updateSuperagent('pm-alpha', { resident: false })
      await expect(rotateSuperagentSession(h.host, { superagentId: 'pm-alpha' }))
        .rejects.toMatchObject({ status: 409, code: 'SUPERAGENT_NOT_RESIDENT' })
      h.engine.updateSuperagent('pm-alpha', { resident: true })

      // Zero side effects so far.
      expect(h.minted).toHaveLength(0)

      // Now rotate: readActiveWorkSummary error and archiveSession error both degrade without blocking rotation,
      // and sessionHistory accurately reflects `archived: false`.
      const res = await rotateSuperagentSession(h.host, { superagentId: 'pm-alpha' })
      expect(res.sessionId).toBe('session-pm-1')
      expect(res.agentPreset).toBe(SUPERAGENT_PRESET)
      expect(res.archived).toBe(false)
      expect(res.sessionHistory.at(-1)?.archived).toBe(false)
      expect(h.engine.superagent('pm-alpha')?.sessionHistory?.at(-1)?.archived).toBe(false)
    } finally {
      h.cleanup()
    }
  })
})

describe('Runtime + Sessions + HTTP end-to-end rotation', () => {
  it('rotates Alice (L0 root), updates businessSessionId(), enforces bind->rotate->inject ordering, skips model/selection on external ACP preset, prevents agent-preset/selected tug-of-war, and blocks split-brain forwarding', async () => {
    const rpcEvents: string[] = []
    const customWorkbench = fakeWorkbench({
      superAgentToken: 'live-sa-token',
      fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        if (url.pathname === '/invoke') {
          const payload = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: Record<string, unknown> }
          rpcEvents.push(`${payload.method}:${String(payload.params.sessionId ?? payload.params.toOriginSessionId ?? '')}`)
          if (payload.method === 'session_bind') return jsonResponse(200, { result: { ok: true } })
          if (payload.method === 'session_capability_declare') {
            return jsonResponse(200, {
              result: { originSessionId: payload.params.originSessionId, capabilities: payload.params.capabilities },
            })
          }
          if (payload.method === 'session_rotate') {
            return jsonResponse(200, {
              result: {
                rotationId: 'rot-runtime-1',
                fromOriginSessionId: payload.params.fromOriginSessionId,
                toOriginSessionId: payload.params.toOriginSessionId,
                host: payload.params.host,
                clientRequestId: payload.params.clientRequestId,
                rotatedAt: '2026-12-24T01:00:00.000Z',
                migrated: {
                  jobs: ['job-live-1'],
                  todos: 0,
                  processRequests: 1,
                  executionNotices: 0,
                  remoteNotices: 0,
                  subscriptions: 0,
                  reviewerBindings: 0,
                  cases: 0,
                  heartbeatMigrated: false,
                },
                successionDepth: 1,
              },
            })
          }
        }
        if (url.pathname === '/workbench/tasks') {
          return jsonResponse(200, {
            tasks: [{ jobId: 'job-live-1', title: 'Review PR #99', executionStatus: 'working', roleId: 'reviewer' }],
            total: 1,
          })
        }
        if (url.pathname === '/workbench/approvals') {
          return jsonResponse(200, {
            items: [{ requestId: 'req-live-1', jobId: 'job-live-1', kind: 'permission', toolTitle: 'Bash' }],
            total: 1,
          })
        }
        if (url.pathname === '/workbench/activity') {
          return jsonResponse(200, { deviceId: 'dev-1', archiveAfterMs: 2592000000, items: [] })
        }
        if (url.pathname === '/workbench/activity/decisions') {
          return jsonResponse(200, { decisions: [] })
        }
        return jsonResponse(404, { error: 'not_found' })
      },
    })

    const host = await startRuntime(undefined, {
      nativeSessions: true,
      workbench: customWorkbench,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId, extractor: 'fallback', totalTurns: 2, includedTurns: 2, charCount: 24, markdown: `# Shift ${sourceSessionId}`,
      }),
    })
    try {
      const { runtime, ctx, agents, agentPresets, api, deliveries, workspaceRegistry, proposeStep } = host

      // Provide agentPresets service on ctx so Sessions' `agent-preset/selected` listener attaches.
      const selectPreset = vi.fn(async (_agent: unknown, preset: string) => preset)
      ctx.reflect.provide('agentPresets', { select: selectPreset })

      const aliceBefore = runtime.store.team.superagents.list().find(m => isRootSuperagent(m))!
      const aliceOldSid = sessionIdOfSuperagent(aliceBefore)
      expect(runtime.businessSessionId()).toBe(aliceOldSid)
      rpcEvents.length = 0

      // 1. Rotate Alice via HTTP POST superagents/:id/rotate-session to external ACP preset `oneagents-acp-agy2-pm`.
      const rotated = await api('POST', `superagents/${encodeURIComponent(aliceBefore.id)}/rotate-session`, {
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'move Alice onto agy2 ACP',
        clientRequestId: 'alice-rot-1',
      })
      expect(rotated.status).toBe(200)
      const aliceNewSid = String(rotated.body.sessionId)
      expect(aliceNewSid).not.toBe(aliceOldSid)
      expect(rotated.body.previousSessionId).toBe(aliceOldSid)
      expect(rotated.body.agentPreset).toBe('oneagents-acp-agy2-pm')
      expect(rotated.body.archived).toBe(true)
      expect(rotated.body.workbenchRotated).toBe(true)

      // Alice's L0 root invariants and businessSessionId() follow the new Session!
      const aliceAfter = runtime.store.team.superagents.get(aliceBefore.id)!
      expect(isRootSuperagent(aliceAfter)).toBe(true)
      expect(aliceAfter.isRoot).toBe(true)
      expect(aliceAfter.level).toBe(0)
      expect(aliceAfter.layer).toBe('pm')
      expect(aliceAfter.builtin).toBe(true)
      expect(aliceAfter.resident).toBe(true)
      expect(aliceAfter.sessionCapabilities).toEqual({ pm: true, resident: true, homeCwd: host.directory,
        roleKind: 'alice', roleId: aliceBefore.id })
      expect(runtime.businessSessionId()).toBe(aliceNewSid)
      expect(agentPresets.get(aliceNewSid)).toBe('oneagents-acp-agy2-pm')

      // External ACP preset skipped initializeRoleModel (no `model/selection` appended).
      const newAliceAgent = agents.get(aliceNewSid)!
      const appendMock = (newAliceAgent as unknown as { session: { append: ReturnType<typeof vi.fn> } }).session.append
      expect(appendMock).not.toHaveBeenCalledWith('model/selection', expect.anything())

      // Strict 1ACP RPC sequence: session_bind -> session_capability_declare -> session_rotate.
      const idxBind = rpcEvents.indexOf(`session_bind:${aliceNewSid}`)
      const idxCap = rpcEvents.indexOf(`session_capability_declare:${aliceNewSid}`)
      const idxRot = rpcEvents.indexOf(`session_rotate:${aliceNewSid}`)
      expect(idxBind).toBeGreaterThanOrEqual(0)
      expect(idxCap).toBeGreaterThan(idxBind)
      expect(idxRot).toBeGreaterThan(idxCap)

      // Active 1ACP work summary was silently injected into Alice's new shell.
      expect(newAliceAgent.inject).toHaveBeenCalledTimes(1)
      const injectedMsg = newAliceAgent.inject.mock.calls[0]![0] as UserMessage
      const injectedText = injectedMsg.content.map(b => b.type === 'text' ? b.text : '').join('')
      expect(injectedText).toContain('job-live-1')
      expect(injectedText).toContain('req-live-1')

      // 2. `agent-preset/selected` anti-tug-of-war:
      // Selecting Alice's configured `oneagents-acp-agy2-pm` does NOT fight back to `SUPERAGENT_PRESET`.
      ctx.emit('agent-preset/selected', aliceNewSid, 'oneagents-acp-agy2-pm')
      expect(selectPreset).not.toHaveBeenCalled()
      // Forwarded old shell stays completely silent when receiving `agent-preset/selected`.
      ctx.emit('agent-preset/selected', aliceOldSid, 'standard')
      expect(selectPreset).not.toHaveBeenCalled()
      // Selecting an unexpected preset (`standard`) on the active shell corrects back to `oneagents-acp-agy2-pm` (NOT `SUPERAGENT_PRESET`).
      ctx.emit('agent-preset/selected', aliceNewSid, 'standard')
      expect(selectPreset).toHaveBeenCalledTimes(1)
      expect(selectPreset).toHaveBeenCalledWith(newAliceAgent, 'oneagents-acp-agy2-pm')

      // 3. SuperagentRow AND teamMemberRow projections expose `agentPreset` and `sessionHistory`.
      const list = superagentList(runtime.store)
      const aliceRow = list.superagents.find(row => row.id === aliceBefore.id)!
      expect(aliceRow.sessionId).toBe(aliceNewSid)
      expect(aliceRow.agentPreset).toBe('oneagents-acp-agy2-pm')
      expect(aliceRow.sessionHistory).toHaveLength(1)
      expect(aliceRow.sessionHistory![0]).toMatchObject({
        sessionId: aliceOldSid,
        reason: 'move Alice onto agy2 ACP',
        clientRequestId: 'alice-rot-1',
        archived: true,
      })

      const teamsView = teamList(runtime.store)
      const allHands = teamsView.teams.find(team => team.id === 'all-hands')!
      const teamAliceRow = allHands.members.find(member => member.id === aliceBefore.id)!
      expect(teamAliceRow.sessionHistory).toEqual(aliceRow.sessionHistory)
      const roomRoster = teamRoomRoster(runtime.store, runtime.store.team.teams.get('all-hands')!)
      expect(roomRoster.find(member => member.id === aliceBefore.id)?.sessionHistory).toEqual(aliceRow.sessionHistory)

      // 4. Split-brain forwarding prevention:
      // Message arriving on archived `aliceOldSid` forwards to `aliceNewSid`.
      deliveries.mockClear()
      newAliceAgent.status = 'idle'
      const strayMsg: UserMessage = {
        id: 'msg-stray-1' as never,
        role: 'user',
        content: [{ type: 'text', text: 'Message sent to old Alice session' }],
        source: { kind: 'user' } as never,
      }
      ctx.emit('agent/inbox/inserted', { agent: agents.get(aliceOldSid)!, message: strayMsg } as never)
      await vi.waitFor(() => {
        expect(deliveries.mock.calls.some(([d]) => d.sessionId === aliceNewSid)).toBe(true)
      })
      expect(deliveries.mock.calls.find(([d]) => d.sessionId === aliceNewSid)?.[0].text)
        .toContain('Message sent to old Alice session')

      // Even if manually unarchived, `agent/pre-step` refuses running a model step on `aliceOldSid`.
      await workspaceRegistry.unarchiveSession(aliceOldSid)
      const decision = await proposeStep(aliceOldSid, [strayMsg])
      expect(decision).toEqual({ kind: 'reject' })

      // 5. HTTP PATCH superagents/:id updates and clears `agentPreset` (and rejects reserved preset).
      const patchOk = await api('PATCH', `superagents/${encodeURIComponent(aliceBefore.id)}`, {
        agentPreset: 'standard',
      })
      expect(patchOk.status).toBe(200)
      expect(runtime.store.team.superagents.get(aliceBefore.id)?.agentPreset).toBe('standard')

      const patchBad = await api('PATCH', `superagents/${encodeURIComponent(aliceBefore.id)}`, {
        agentPreset: 'dsh-superagent-router',
      })
      expect(patchBad.status).toBe(400)
      expect(patchBad.body.code).toBe('invalidAgentPreset')

      const patchClear = await api('PATCH', `superagents/${encodeURIComponent(aliceBefore.id)}`, {
        agentPreset: null,
      })
      expect(patchClear.status).toBe(200)
      expect(runtime.store.team.superagents.get(aliceBefore.id)?.agentPreset).toBeUndefined()

      // 6. HTTP POST superagents/:id/rotate-session strict Zod & error status/code mapping.
      const strictReject = await api('POST', `superagents/${encodeURIComponent(aliceBefore.id)}/rotate-session`, {
        unknownField: true,
      })
      expect(strictReject.status).toBe(400)

      const notFound = await api('POST', 'superagents/non-existent/rotate-session', {})
      expect(notFound.status).toBe(404)
      expect(notFound.body.code).toBe('UNKNOWN_SUPERAGENT')

      const badModelForAcp = await api('POST', `superagents/${encodeURIComponent(aliceBefore.id)}/rotate-session`, {
        agentPreset: 'oneagents-acp-agy2-pm',
        model: { provider: 'openai', model: 'gpt-5' },
      })
      expect(badModelForAcp.status).toBe(400)
      expect(badModelForAcp.body.code).toBe('MODEL_NOT_ALLOWED_FOR_ACP_PRESET')
    } finally {
      await host.stop()
    }
  })

  it('writes DSH model/selection when rotating to a native preset with explicit model', async () => {
    const host = await startRuntime(undefined, {
      nativeSessions: true,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId, extractor: 'fallback', totalTurns: 1, includedTurns: 1, charCount: 12, markdown: '# Native',
      }),
    })
    try {
      const { runtime, agents, api } = host
      const alice = runtime.store.team.superagents.list().find(m => isRootSuperagent(m))!
      const res = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        agentPreset: SUPERAGENT_PRESET,
        model: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'medium' },
      })
      expect(res.status).toBe(200)
      const newSid = String(res.body.sessionId)
      const appendMock = (agents.get(newSid) as unknown as { session: { append: ReturnType<typeof vi.fn> } }).session.append
      expect(appendMock).toHaveBeenCalledWith('model/selection', {
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        reasoningEffort: 'medium',
      })
    } finally {
      await host.stop()
    }
  })

  it('supports 2-hop HTTP rotation with chained forwarding S0 -> S1 -> S2, GET superagents projection, and HTTP 409 rollback propagation', async () => {
    let failRotateCode: string | undefined
    const customWorkbench = fakeWorkbench({
      superAgentToken: 'live-sa-token',
      fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        if (url.pathname === '/invoke') {
          const payload = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: Record<string, unknown> }
          if (payload.method === 'session_bind') return jsonResponse(200, { result: { ok: true } })
          if (payload.method === 'session_capability_declare') {
            return jsonResponse(200, {
              result: { originSessionId: payload.params.originSessionId, capabilities: payload.params.capabilities },
            })
          }
          if (payload.method === 'session_rotate') {
            if (failRotateCode) {
              return jsonResponse(409, { error: { code: failRotateCode, message: `Refused: ${failRotateCode}` } })
            }
            return jsonResponse(200, {
              result: {
                ok: true,
                fromOriginSessionId: payload.params.fromOriginSessionId,
                toOriginSessionId: payload.params.toOriginSessionId,
                host: payload.params.host,
                clientRequestId: payload.params.clientRequestId,
              },
            })
          }
        }
        if (url.pathname === '/workbench/tasks') return jsonResponse(200, { tasks: [], total: 0 })
        if (url.pathname === '/workbench/approvals') return jsonResponse(200, { items: [], total: 0 })
        if (url.pathname === '/workbench/activity') return jsonResponse(200, { deviceId: 'dev-1', archiveAfterMs: 2592000000, items: [] })
        if (url.pathname === '/workbench/activity/decisions') return jsonResponse(200, { decisions: [] })
        return jsonResponse(404, { error: 'not_found' })
      },
    })

    const host = await startRuntime(undefined, {
      nativeSessions: true,
      workbench: customWorkbench,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId, extractor: 'fallback', totalTurns: 1, includedTurns: 1, charCount: 16, markdown: `# Shift ${sourceSessionId}`,
      }),
    })
    try {
      const { runtime, ctx, agents, api, deliveries, workspaceRegistry } = host
      const alice = runtime.store.team.superagents.list().find(m => isRootSuperagent(m))!
      const s0 = sessionIdOfSuperagent(alice)

      // Hop 1: S0 -> S1 (oneagents-acp-agy2-pm)
      const hop1 = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'hop-1',
      })
      expect(hop1.status).toBe(200)
      const s1 = String(hop1.body.sessionId)

      // Hop 2: S1 -> S2 (dsh-superagent-superagent)
      const hop2 = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        agentPreset: SUPERAGENT_PRESET,
        reason: 'hop-2',
      })
      expect(hop2.status).toBe(200)
      const s2 = String(hop2.body.sessionId)

      // Chained forwarding S0 -> S1 -> S2 delivers stray S0 message straight to S2.
      deliveries.mockClear()
      agents.get(s2)!.status = 'idle'
      const msgToS0: UserMessage = {
        id: 'msg-s0-chain' as never,
        role: 'user',
        content: [{ type: 'text', text: 'Deliver through 2-hop chain' }],
        source: { kind: 'user' } as never,
      }
      ctx.emit('agent/inbox/inserted', { agent: agents.get(s0)!, message: msgToS0 } as never)
      await vi.waitFor(() => {
        expect(deliveries.mock.calls.some(([d]) => d.sessionId === s2)).toBe(true)
      })
      expect(deliveries.mock.calls.find(([d]) => d.sessionId === s2)?.[0].text).toContain('Deliver through 2-hop chain')

      // GET superagents exposes agentPreset and full 2-entry sessionHistory.
      const listed = await api('GET', 'superagents')
      expect(listed.status).toBe(200)
      const rows = listed.body.superagents as Array<{ id: string; sessionId: string; agentPreset?: string; sessionHistory?: Array<{ sessionId: string }> }>
      const aliceRow = rows.find(r => r.id === alice.id)!
      expect(aliceRow.sessionId).toBe(s2)
      expect(aliceRow.agentPreset).toBe(SUPERAGENT_PRESET)
      expect(aliceRow.sessionHistory?.map(item => item.sessionId)).toEqual([s0, s1])

      // Hop 3 fails in 1ACP with 409 TARGET_NOT_BOUND -> HTTP returns 409 + code, orphan S3 is archived, roster stays on S2!
      failRotateCode = 'TARGET_NOT_BOUND'
      const beforeRollback = structuredClone(runtime.store.team.superagents.get(alice.id)!)
      const failed = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'should-rollback',
      })
      expect(failed.status).toBe(409)
      expect(failed.body.code).toBe('TARGET_NOT_BOUND')
      expect(runtime.store.team.superagents.get(alice.id)).toEqual(beforeRollback)
      expect(workspaceRegistry.archivedSessionIds.length).toBeGreaterThanOrEqual(3) // s0, s1, and orphan s3

      // HTTP-level M-4 idempotency: replay with same clientRequestId returns identical result without minting a new shell;
      // same key with different params returns 409 IDEMPOTENCY_CONFLICT.
      failRotateCode = undefined
      const countBeforeIdem = agents.size
      const idem1 = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'http-idem',
        clientRequestId: 'http-idem-key-1',
      })
      expect(idem1.status).toBe(200)
      expect(agents.size).toBe(countBeforeIdem + 1)

      const idemReplay = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'http-idem',
        clientRequestId: 'http-idem-key-1',
      })
      expect(idemReplay.status).toBe(200)
      expect(idemReplay.body).toEqual(idem1.body)
      expect(agents.size).toBe(countBeforeIdem + 1)

      const idemConflict = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        agentPreset: SUPERAGENT_PRESET,
        reason: 'http-idem',
        clientRequestId: 'http-idem-key-1',
      })
      expect(idemConflict.status).toBe(409)
      expect(idemConflict.body.code).toBe('IDEMPOTENCY_CONFLICT')
      expect(agents.size).toBe(countBeforeIdem + 1)
    } finally {
      await host.stop()
    }
  })

  it('M-1: Runtime.rotateSession fails closed with 403 superagent_capability_auth_required when ONEAGENTS_SUPERAGENT_TOKEN is missing', async () => {
    const { stub, calls } = makeTransport(() => jsonResponse(200, { result: { ok: true } }))
    const noTokenWorkbench = new WorkbenchClient({
      baseUrl: 'http://workbench.invalid',
      readConfig: false,
      env: {},
      fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        if (url.pathname === '/workbench/activity') {
          return jsonResponse(200, { deviceId: 'dev-1', archiveAfterMs: 2592000000, items: [] })
        }
        if (url.pathname === '/workbench/activity/decisions') {
          return jsonResponse(200, { decisions: [] })
        }
        return stub(input, init)
      },
    })
    expect(noTokenWorkbench.hasSuperAgentToken).toBe(false)

    const host = await startRuntime(undefined, {
      nativeSessions: true,
      workbench: noTokenWorkbench,
      extractHandoff: async sourceSessionId => ({
        sourceSessionId, extractor: 'fallback', totalTurns: 1, includedTurns: 1, charCount: 10, markdown: '# Shift',
      }),
    })
    try {
      const { runtime, agents, api } = host
      const alice = runtime.store.team.superagents.list().find(m => isRootSuperagent(m))!
      const before = structuredClone(alice)
      const agentCountBefore = agents.size
      const invokeCallsBefore = calls.length

      // Direct Runtime.rotateSession call must fail closed with 403 superagent_capability_auth_required.
      const err = await runtime.rotateSession(alice.id, { agentPreset: 'oneagents-acp-agy2-pm' }).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(RotateSessionError)
      expect(err).toMatchObject({ status: 403, code: 'superagent_capability_auth_required' })

      // HTTP route propagates 403 + code cleanly.
      const httpRes = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        agentPreset: 'oneagents-acp-agy2-pm',
      })
      expect(httpRes.status).toBe(403)
      expect(httpRes.body.code).toBe('superagent_capability_auth_required')

      // Zero side effects: no new Session minted, no roster mutation, no 1ACP /invoke calls.
      expect(agents.size).toBe(agentCountBefore)
      expect(runtime.store.team.superagents.get(alice.id)).toEqual(before)
      expect(calls.length).toBe(invokeCallsBefore)
    } finally {
      await host.stop()
    }
  })

  it('preserves legacy POST superagents/:id behavior identically alongside PATCH superagents/:id via shared updateSuperagentHandler', async () => {
    const host = await startRuntime(undefined, { nativeSessions: true })
    try {
      const { runtime, api } = host
      const created = runtime.engine.addSuperagent({
        id: 'pm-legacy-post',
        name: 'Legacy PM',
        role: 'specialist',
        layer: 'pm',
        level: 1,
        resident: true,
        createdAt: '',
      })

      // Legacy POST updates existing fields (name, persona, capabilities) + optional agentPreset and returns { id }.
      const postUpdate = await api('POST', `superagents/${encodeURIComponent(created.id)}`, {
        name: 'Legacy PM Renamed',
        persona: 'Updated via legacy POST',
        capabilities: ['planning', 'review'],
        agentPreset: 'oneagents-acp-agy2-pm',
      })
      expect(postUpdate.status).toBe(200)
      expect(postUpdate.body).toEqual({ id: created.id })
      expect(runtime.store.team.superagents.get(created.id)).toMatchObject({
        id: created.id,
        name: 'Legacy PM Renamed',
        persona: 'Updated via legacy POST',
        capabilities: ['planning', 'review'],
        agentPreset: 'oneagents-acp-agy2-pm',
      })

      // Legacy POST clearing optional fields via null and toggling disabled still works identically.
      const postClear = await api('POST', `superagents/${encodeURIComponent(created.id)}`, {
        persona: null,
        agentPreset: null,
        disabled: true,
      })
      expect(postClear.status).toBe(200)
      expect(postClear.body).toEqual({ id: created.id })
      const afterClear = runtime.store.team.superagents.get(created.id)!
      expect(afterClear.persona).toBeUndefined()
      expect(afterClear.agentPreset).toBeUndefined()
      expect(afterClear.disabled?.by).toBe('panel')

      // Re-enabling via PATCH matches POST semantics; invalid reserved preset returns 400 on both verbs.
      const patchReenable = await api('PATCH', `superagents/${encodeURIComponent(created.id)}`, {
        disabled: false,
        name: 'Patched PM',
      })
      expect(patchReenable.status).toBe(200)
      expect(patchReenable.body).toEqual({ id: created.id })
      expect(runtime.store.team.superagents.get(created.id)?.disabled).toBeUndefined()
      expect(runtime.store.team.superagents.get(created.id)?.name).toBe('Patched PM')

      const badPost = await api('POST', `superagents/${encodeURIComponent(created.id)}`, {
        agentPreset: 'dsh-superagent-router',
      })
      const badPatch = await api('PATCH', `superagents/${encodeURIComponent(created.id)}`, {
        agentPreset: 'dsh-superagent-router',
      })
      expect(badPost.status).toBe(400)
      expect(badPost.body.code).toBe('invalidAgentPreset')
      expect(badPatch.status).toBe(400)
      expect(badPatch.body.code).toBe('invalidAgentPreset')

      // Unknown superagent continues to return 404 on legacy POST.
      const missingPost = await api('POST', 'superagents/nonexistent-pm-id', { name: 'Ghost' })
      expect(missingPost.status).toBe(404)
    } finally {
      await host.stop()
    }
  })

  it('supports handoffMode "work-only" (with and without activeWorkSummary) and "none" without transcript leakage or memory writes', async () => {
    // 1. work-only WITH activeWorkSummary
    {
      const h = rotateHarness({
        initialPreset: 'oneagents-acp-agy2-pm',
        activeWorkSummary: '### Active Tasks\n- `job-99` Ship clean shift (working, worker-a)',
      })
      const writeSpy = vi.fn(() => { throw new Error('must not write memory') })
      h.host.writeRotatedMemory = writeSpy
      try {
        const res = await rotateSuperagentSession(h.host, {
          superagentId: 'pm-alpha',
          agentPreset: SUPERAGENT_PRESET,
          reason: 'de-pollute context',
          handoffMode: 'work-only',
          clientRequestId: 'clean-wo-1',
        })
        expect(res.handoffMode).toBe('work-only')
        expect(res.memoryFilePath).toBe('')
        expect(res.workbenchRotated).toBe(true)
        expect(res.archived).toBe(true)
        expect(res.previousAgentPreset).toBe('oneagents-acp-agy2-pm')
        expect(res.agentPreset).toBe(SUPERAGENT_PRESET)

        expect(h.host.extractHandoff).not.toHaveBeenCalled()
        expect(writeSpy).not.toHaveBeenCalled()
        expect(h.host.readActiveWorkSummary).toHaveBeenCalledWith('session-pm-0')
        expect(h.bound).toHaveLength(1)
        expect(h.rotatedRpc).toHaveLength(1)
        expect(h.ensured).toHaveLength(1)
        expect(h.archived).toEqual(['session-pm-0'])
        expect(h.released).toEqual([{ sessionId: 'session-pm-0', keepInbox: true }])
        expect(h.host.forwardRule!('session-pm-0')?.targetSessionId).toBe('session-pm-1')
        expect(h.engine.superagent('pm-alpha')).toMatchObject({
          sessionId: 'session-pm-1',
          agentPreset: SUPERAGENT_PRESET,
        })
        expect(h.engine.superagent('pm-alpha')?.sessionHistory).toEqual([{
          sessionId: 'session-pm-0',
          agentPreset: 'oneagents-acp-agy2-pm',
          startedAt: '2026-12-20T00:00:00.000Z',
          rotatedAt: res.rotatedAt,
          reason: 'de-pollute context',
          clientRequestId: 'clean-wo-1',
          archived: true,
        }])

        expect(h.injected).toHaveLength(1)
        const inj = h.injected[0]!
        expect(inj.sessionId).toBe('session-pm-1')
        expect(inj.summary).toBe(`Session rotated from session-pm-0 (clean shift, work-only, ${SUPERAGENT_PRESET})`)
        expect(inj.text).toContain('[Session Rotated — Clean Shift (work-only) from session-pm-0]')
        expect(inj.text).toContain('Reason: de-pollute context')
        expect(inj.text).toContain('Handoff Mode: work-only (prior conversation transcript intentionally omitted)')
        expect(inj.text).toContain('todo(action="list")')
        expect(inj.text).toContain('## In-Flight 1ACP Work')
        expect(inj.text).toContain('job-99')
        expect(inj.text).not.toContain('Keep shipping.')
        expect(inj.text).not.toContain('Handoff from session-pm-0')
        expect(existsSync(join(h.pmRoleDir, 'tdai-memory', safeRotatedFilename('session-pm-0')))).toBe(false)
      } finally {
        h.cleanup()
      }
    }

    // 2. work-only WITHOUT activeWorkSummary
    {
      const h = rotateHarness({ activeWorkSummary: undefined })
      const writeSpy = vi.fn(() => { throw new Error('must not write memory') })
      h.host.writeRotatedMemory = writeSpy
      try {
        const res = await rotateSuperagentSession(h.host, {
          superagentId: 'pm-alpha',
          handoffMode: 'work-only',
        })
        expect(res.handoffMode).toBe('work-only')
        expect(res.memoryFilePath).toBe('')
        expect(res.workbenchRotated).toBe(true)
        expect(res.previousAgentPreset).toBeUndefined()
        expect(h.host.extractHandoff).not.toHaveBeenCalled()
        expect(writeSpy).not.toHaveBeenCalled()
        expect(h.host.readActiveWorkSummary).toHaveBeenCalledWith('session-pm-0')
        expect(h.injected).toHaveLength(1)
        expect(h.injected[0]!.text).toContain('[Session Rotated — Clean Shift (work-only) from session-pm-0]')
        expect(h.injected[0]!.text).toContain('todo(action="list")')
        expect(h.injected[0]!.text).not.toContain('## In-Flight 1ACP Work')
        expect(h.injected[0]!.text).not.toContain('Keep shipping.')
      } finally {
        h.cleanup()
      }
    }

    // 3. none — zero extract, zero active work read, zero memory write, zero inject
    {
      const h = rotateHarness({
        initialPreset: 'oneagents-acp-agy2-pm',
        activeWorkSummary: '### Active Tasks\n- `job-ignored` Must not be read',
      })
      const writeSpy = vi.fn(() => { throw new Error('must not write memory') })
      h.host.writeRotatedMemory = writeSpy
      try {
        const res = await rotateSuperagentSession(h.host, {
          superagentId: 'pm-alpha',
          agentPreset: SUPERAGENT_PRESET,
          handoffMode: 'none',
        })
        expect(res.handoffMode).toBe('none')
        expect(res.memoryFilePath).toBe('')
        expect(res.workbenchRotated).toBe(true)
        expect(res.archived).toBe(true)
        expect(h.host.extractHandoff).not.toHaveBeenCalled()
        expect(h.host.readActiveWorkSummary).not.toHaveBeenCalled()
        expect(writeSpy).not.toHaveBeenCalled()
        expect(h.injected).toHaveLength(0)

        expect(h.bound).toHaveLength(1)
        expect(h.rotatedRpc).toHaveLength(1)
        expect(h.released).toEqual([{ sessionId: 'session-pm-0', keepInbox: true }])
        expect(h.host.forwardRule!('session-pm-0')?.targetSessionId).toBe('session-pm-1')
        expect(h.ensured).toHaveLength(1)
        expect(h.archived).toEqual(['session-pm-0'])
        expect(h.engine.superagent('pm-alpha')).toMatchObject({
          sessionId: 'session-pm-1',
          agentPreset: SUPERAGENT_PRESET,
        })
        expect(h.engine.superagent('pm-alpha')?.sessionHistory).toHaveLength(1)
        expect(h.engine.superagent('pm-alpha')?.sessionHistory?.[0]).toMatchObject({
          sessionId: 'session-pm-0',
          agentPreset: 'oneagents-acp-agy2-pm',
          rotatedAt: res.rotatedAt,
          archived: true,
        })
        expect(existsSync(join(h.pmRoleDir, 'tdai-memory', safeRotatedFilename('session-pm-0')))).toBe(false)
      } finally {
        h.cleanup()
      }
    }
  })

  it('validates invalid handoffMode and includes handoffMode in idempotency digest', async () => {
    const h = rotateHarness({ initialPreset: SUPERAGENT_PRESET })
    try {
      await expect(rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        handoffMode: 'bogus' as never,
      })).rejects.toMatchObject({
        status: 400,
        code: 'INVALID_HANDOFF_MODE',
      })
      expect(h.minted).toHaveLength(0)

      // Omitting handoffMode hashes identically to handoffMode: 'summary'
      const first = await rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'default-summary',
        clientRequestId: 'mode-idem-1',
      })
      expect(first.handoffMode).toBe('summary')

      const replaySummary = await rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'default-summary',
        handoffMode: 'summary',
        clientRequestId: 'mode-idem-1',
      })
      expect(replaySummary).toEqual(first)
      expect(h.minted).toHaveLength(1)

      // Replaying same clientRequestId with 'work-only' or 'none' fails with 409 IDEMPOTENCY_CONFLICT
      for (const mode of ['work-only', 'none'] as const) {
        await expect(rotateSuperagentSession(h.host, {
          superagentId: 'pm-alpha',
          agentPreset: 'oneagents-acp-agy2-pm',
          reason: 'default-summary',
          handoffMode: mode,
          clientRequestId: 'mode-idem-1',
        })).rejects.toMatchObject({
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
        })
      }
      expect(h.minted).toHaveLength(1)

      // Pre-upgrade KV.sessions.rotations compatibility: digest hashed WITHOUT handoffMode and stored result omits handoffMode
      const legacyDigest = createHash('sha256').update(JSON.stringify({
        superagentId: 'pm-alpha',
        targetPreset: 'oneagents-acp-agy2-pm',
        model: null,
        reason: 'pre-upgrade',
      })).digest('hex')
      const legacyResultWithoutMode = {
        id: 'pm-alpha',
        previousSessionId: 'session-pm-0',
        sessionId: 'session-pm-1',
        previousAgentPreset: SUPERAGENT_PRESET,
        agentPreset: 'oneagents-acp-agy2-pm',
        rotatedAt: '2026-12-22T00:00:00.000Z',
        archived: true,
        memoryFilePath: '/tmp/legacy-rotated.md',
        workbenchRotated: true,
        sessionHistory: [],
      } as unknown as RotateSessionResult
      const existingRotations = h.store.get<Record<string, unknown>>(KV.sessions.rotations) ?? {}
      h.store.set(KV.sessions.rotations, {
        ...existingRotations,
        'legacy-key-1': {
          requestDigest: legacyDigest,
          result: legacyResultWithoutMode,
          recordedAt: '2026-12-22T00:00:00.000Z',
        },
      })

      const legacyReplayOmitted = await rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'pre-upgrade',
        clientRequestId: 'legacy-key-1',
      })
      expect(legacyReplayOmitted).toEqual({ ...legacyResultWithoutMode, handoffMode: 'summary' })

      const legacyReplaySummary = await rotateSuperagentSession(h.host, {
        superagentId: 'pm-alpha',
        agentPreset: 'oneagents-acp-agy2-pm',
        reason: 'pre-upgrade',
        handoffMode: 'summary',
        clientRequestId: 'legacy-key-1',
      })
      expect(legacyReplaySummary).toEqual({ ...legacyResultWithoutMode, handoffMode: 'summary' })

      for (const mode of ['work-only', 'none'] as const) {
        await expect(rotateSuperagentSession(h.host, {
          superagentId: 'pm-alpha',
          agentPreset: 'oneagents-acp-agy2-pm',
          reason: 'pre-upgrade',
          handoffMode: mode,
          clientRequestId: 'legacy-key-1',
        })).rejects.toMatchObject({
          status: 409,
          code: 'IDEMPOTENCY_CONFLICT',
        })
      }
      expect(h.minted).toHaveLength(1)
    } finally {
      h.cleanup()
    }
  })

  it('skips injectContext in finalizeShellPostCommit when formatInjection returns undefined', async () => {
    const ensureSuperagentSession = vi.fn(async () => {})
    const injectContext = vi.fn(async () => {})
    const archiveSession = vi.fn(async () => true)
    const result = await finalizeShellPostCommit(
      {
        context: { logger: { warn: vi.fn() } } as never,
        ensureSuperagentSession,
        injectContext,
        archiveSession,
      },
      {
        superagent: { id: 'pm-alpha', name: 'Alpha PM', role: 'specialist', createdAt: '' },
        targetSessionId: 'session-new',
        sourceSessionId: 'session-old',
        injectionRequestId: 'req-skip-inject',
        archiveLabel: 'old',
        logLabel: 'rotated',
        formatInjection: () => undefined,
      },
    )
    expect(result).toEqual({ memoryFilePath: '', archived: true })
    expect(injectContext).not.toHaveBeenCalled()
    expect(ensureSuperagentSession).toHaveBeenCalledTimes(1)
    expect(archiveSession).toHaveBeenCalledWith('session-old')
  })

  it('routes handoffMode through HTTP POST superagents/:id/rotate-session with strict validation', async () => {
    const extractSpy = vi.fn(async (sourceSessionId: string): Promise<SessionHandoff> => ({
      sourceSessionId,
      extractor: 'fallback',
      totalTurns: 2,
      includedTurns: 2,
      charCount: 30,
      markdown: '# Old chat secret transcript',
    }))
    let taskQueryCount = 0
    const customWorkbench = fakeWorkbench({
      superAgentToken: 'live-sa-token',
      fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        if (url.pathname === '/invoke') {
          const payload = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: Record<string, unknown> }
          if (payload.method === 'session_bind') return jsonResponse(200, { result: { ok: true } })
          if (payload.method === 'session_capability_declare') {
            return jsonResponse(200, {
              result: { originSessionId: payload.params.originSessionId, capabilities: payload.params.capabilities },
            })
          }
          if (payload.method === 'session_rotate') {
            return jsonResponse(200, {
              result: {
                ok: true,
                fromOriginSessionId: payload.params.fromOriginSessionId,
                toOriginSessionId: payload.params.toOriginSessionId,
                host: payload.params.host,
                clientRequestId: payload.params.clientRequestId,
              },
            })
          }
        }
        if (url.pathname === '/workbench/tasks') {
          taskQueryCount += 1
          return jsonResponse(200, {
            tasks: [{ jobId: 'job-http-clean-1', title: 'Clean shift task', executionStatus: 'working', roleId: 'dev' }],
            total: 1,
          })
        }
        if (url.pathname === '/workbench/approvals') return jsonResponse(200, { items: [], total: 0 })
        if (url.pathname === '/workbench/activity') return jsonResponse(200, { deviceId: 'dev-1', archiveAfterMs: 2592000000, items: [] })
        if (url.pathname === '/workbench/activity/decisions') return jsonResponse(200, { decisions: [] })
        return jsonResponse(404, { error: 'not_found' })
      },
    })
    const host = await startRuntime(undefined, {
      nativeSessions: true,
      workbench: customWorkbench,
      extractHandoff: extractSpy,
    })
    try {
      const { runtime, agents, api } = host
      const alice = runtime.store.team.superagents.list().find(m => isRootSuperagent(m))!

      // Invalid handoffMode rejected by strict Zod with HTTP 400
      const invalidRes = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        handoffMode: 'invalid-mode',
      })
      expect(invalidRes.status).toBe(400)
      expect(extractSpy).not.toHaveBeenCalled()

      // work-only via HTTP
      const tasksBeforeWo = taskQueryCount
      const woRes = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        handoffMode: 'work-only',
        reason: 'clean-http-wo',
      })
      expect(woRes.status).toBe(200)
      expect(woRes.body.handoffMode).toBe('work-only')
      expect(woRes.body.memoryFilePath).toBe('')
      expect(woRes.body.workbenchRotated).toBe(true)
      expect(extractSpy).not.toHaveBeenCalled()
      expect(taskQueryCount).toBeGreaterThan(tasksBeforeWo)
      expect(existsSync(join(host.directory, 'tdai-memory', safeRotatedFilename(String(woRes.body.previousSessionId))))).toBe(false)
      const woAgent = agents.get(String(woRes.body.sessionId))!
      expect(woAgent.inject).toHaveBeenCalledTimes(1)
      const woMsg = woAgent.inject.mock.calls[0]![0] as UserMessage
      const woText = woMsg.content.map(b => b.type === 'text' ? b.text : '').join('')
      expect(woText).toContain('job-http-clean-1')
      expect(woText).toContain('todo(action="list")')
      expect(woText).not.toContain('Old chat secret transcript')

      // none via HTTP
      const tasksBeforeNone = taskQueryCount
      const noneRes = await api('POST', `superagents/${encodeURIComponent(alice.id)}/rotate-session`, {
        handoffMode: 'none',
        reason: 'clean-http-none',
      })
      expect(noneRes.status).toBe(200)
      expect(noneRes.body.handoffMode).toBe('none')
      expect(noneRes.body.memoryFilePath).toBe('')
      expect(noneRes.body.workbenchRotated).toBe(true)
      expect(extractSpy).not.toHaveBeenCalled()
      expect(taskQueryCount).toBe(tasksBeforeNone)
      expect(existsSync(join(host.directory, 'tdai-memory', safeRotatedFilename(String(noneRes.body.previousSessionId))))).toBe(false)
      const noneAgent = agents.get(String(noneRes.body.sessionId))!
      expect(noneAgent.inject).not.toHaveBeenCalled()
    } finally {
      await host.stop()
    }
  })
})
