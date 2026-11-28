import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assignRoleIds, clashesWithCompanion, companionPrompt, companionSessionId, ensureCompanionSession, pmOfCompanionSession } from '../src/app/companion.ts'
import { Store } from '../src/app/store.ts'
import { superagentList } from '../src/app/views/teams.ts'
import { ALL_HANDS_ID, Engine, MemoryRepositories, UserError, type Assessor, type Executor, type OutboundMessage, type Policy, type Ticket } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'

const policy = (): Policy => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'n/a' }),
  revalidate: () => true, admitsInferred: () => false })

it('names a companion session from its specialist and does not treat a specialist session as one', () => {
  expect(companionSessionId('pm')).toBe('superagent-companion-pm')
  expect(pmOfCompanionSession('superagent-companion-pm')).toBe('pm')
  expect(pmOfCompanionSession('superagent-pm')).toBeUndefined()
  expect(pmOfCompanionSession('superagent-companion-')).toBeUndefined()
  expect(pmOfCompanionSession('worker-ticket')).toBeUndefined()
  expect(clashesWithCompanion('companion-pm')).toBe(true)
  expect(clashesWithCompanion('pm')).toBe(false)
})

it('opens the companion session without adding it to the superagent table or all-hands', async () => {
  const repo = new MemoryRepositories()
  const outbox: OutboundMessage[] = []
  const assessor: Assessor = { request: vi.fn(), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy, assessor, executor,
    outbox: { send: message => { outbox.push(message) }, status: () => undefined, withdraw: () => {} },
    superagent: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() } })
  engine.ensureHuman()
  const pm = engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', companionRoleId: 'norms', createdAt: '' })
  const opened: unknown[][] = []
  const id = await ensureCompanionSession(pm, { ensure: async (...args) => { opened.push(args); return {} } }, '/state')
  expect(id).toBe('superagent-companion-pm')
  expect(opened).toEqual([['superagent-companion-pm', join('/state', 'superagents', 'pm'), 'PM companion', 'companion']])
  expect(engine.superagents().map(superagent => superagent.id)).not.toContain('superagent-companion-pm')
  expect(engine.team(ALL_HANDS_ID)?.memberIds).toContain('pm')
  expect(engine.team(ALL_HANDS_ID)?.memberIds).not.toContain('superagent-companion-pm')
  expect(() => engine.addSuperagent({ id: 'companion-other', name: 'Other', role: 'specialist', createdAt: '' })).toThrow(UserError)
  expect(engine.superagents().map(item => item.id)).not.toContain('companion-other')
  expect(await ensureCompanionSession({ ...pm, companionRoleId: undefined }, { ensure: async () => { throw new Error('no session') } }, '/state')).toBeUndefined()
})

it('keeps the companion prompt quiet, read-only, and off the working session', () => {
  const text = companionPrompt({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
  expect(text).toContain('PM (pm)')
  expect(text).toContain('not in all-hands')
  expect(text).toContain('Do not steer')
  expect(text).toContain('queued')
  expect(text).toContain('Do not run commands or edit the project')
})

it('clears a role id with null and keeps one that was left out', () => {
  const pm = { id: 'pm', name: 'PM', role: 'specialist' as const, createdAt: '', acpRoleId: 'builder', companionRoleId: 'norms' }
  expect(assignRoleIds(pm, { companionRoleId: null }).companionRoleId).toBeUndefined()
  expect(assignRoleIds(pm, { companionRoleId: null }).acpRoleId).toBe('builder')
  expect(assignRoleIds(pm, { acpRoleId: 'reviewer' }).companionRoleId).toBe('norms')
})

describe('sidebar projection', () => {
  let directory: string
  let store: Store
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-companion-'))
    store = new Store(join(directory, 'orchestrator.sqlite'))
  })
  afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

  it('projects companion sessions and delegated workers, preferring the delegation session id', () => {
    const at = '2026-09-23T00:00:00.000Z'
    store.team.superagents.save({ id: 'pm', name: 'PM', role: 'specialist', companionRoleId: 'norms', acpRoleId: 'builder', createdAt: at })
    store.team.superagents.save({ id: 'other', name: 'Other', role: 'specialist', createdAt: at })
    const local = ticket('local', 'pm', at, {})
    const remote = ticket('remote', 'pm', '2026-09-23T01:00:00.000Z', { executor: 'a2a', delegation: { job_id: 'job-9', session_id: 'session://node/dsh/abc', updated_at: at } })
    const foreign = ticket('foreign', 'other', at, {})
    for (const item of [local, remote, foreign]) store.tickets.save(item)
    store.set(KV.ui.archivedWorkers, ['local'])
    const row = superagentList(store).superagents.find(item => item.id === 'pm')!
    expect(row.companionSessionId).toBe('superagent-companion-pm')
    expect(row.acpRoleId).toBe('builder')
    expect(row.workers?.map(worker => [worker.ticketId, worker.sessionId, worker.archived, worker.executor])).toEqual([
      ['remote', 'abc', false, 'a2a'],
      ['local', 'worker-local', true, 'dsh'],
    ])
    expect(superagentList(store).superagents.find(item => item.id === 'other')?.workers?.map(worker => worker.ticketId)).toEqual(['foreign'])
    expect(superagentList(store).superagents.find(item => item.id === 'other')?.companionSessionId).toBeUndefined()
  })
})

function ticket(id: string, delegator: string, at: string, assignment: Partial<Ticket['assignments'][number]>): Ticket {
  return { id, title: id, decisionId: '', channels: [], undelivered: [], createdAt: at, updatedAt: at,
    mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'team', team: 'g', task: 'task', lead: { source: 'team', id: 'lead' }, delegator },
      actor: { source: 'team', id: 'lead' }, scope: id },
    origin: { triggerId: '', triggerIds: [] }, inputs: [],
    assignments: [{ id: `${id}-a`, state: 'running', createdAt: at, ...assignment }] }
}
