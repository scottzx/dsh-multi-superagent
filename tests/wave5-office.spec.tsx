// @vitest-environment jsdom
// Wave 5 (Option I): Lightweight 2.5D Isometric SVG Unattended Command Office tests.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RosterWorkerRow, SuperagentRow, TeamSummary } from '../src/app/views/teams.ts'
import type { WorkbenchApprovalItem, WorkbenchTaskSummary } from '../src/app/workbench-client.ts'
import { clearSharedEtagCache, type StateView } from '../src/client/api.ts'
import { App } from '../src/client/app.tsx'
import { en, zh } from '../src/client/locales.ts'
import { KittenActor, KittenPreview, type KittenRole, type KittenState } from '../src/client/office/index.ts'
import {
  buildOfficeModel,
  computeOfficeLayout,
  isoBoxLeft,
  isoBoxRight,
  isoBoxTop,
  isoPoint,
  MAX_TEMP_DESKS,
} from '../src/client/office/index.ts'
import { OfficePanelHost } from '../src/client/office-panel-host.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { Route } from '../src/client/route.ts'
import type { WorkspaceRosterView } from '../src/client/workspace-model.ts'
import { SettingsSchema } from '../src/policy.ts'
import { translator } from './fixtures/panel.tsx'

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []

function mountNode(element: React.ReactNode) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  let live = true
  const unmount = () => {
    if (!live) return
    live = false
    act(() => { root.unmount() })
    host.remove()
  }
  cleanups.push(unmount)
  act(() => { root.render(element) })
  return { host, root, unmount }
}

class FakeSource {
  static all: FakeSource[] = []
  closed = false
  onopen?: () => void
  onerror?: () => void
  constructor(readonly url: string) { FakeSource.all.push(this) }
  addEventListener() {}
  close() { this.closed = true }
}

function makeWorker(ticketId: string, stage: string, extra: Partial<RosterWorkerRow> = {}): RosterWorkerRow {
  return {
    ticketId,
    title: `Ticket ${ticketId}`,
    summary: `Summary ${ticketId}`,
    stage,
    archived: false,
    updatedAt: '2026-12-16T00:10:00Z',
    ...extra,
  }
}

function makeState(overrides: Partial<StateView> = {}): StateView {
  return {
    setup: {
      machine: { stateDir: '/srv/state', promptMaxChars: 100_000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15_000 },
      problem: null,
      feishuProblem: null,
      accounts: {
        repository: 'acme/dsh-superagent',
        agent: 'bot',
        feishu: { appId: 'cli_1', brand: 'feishu', botId: 'ou_bot', name: 'OfficeBot' },
      },
    },
    load: { running: 1, queued: 0, a2aRunning: 2, maxWorkers: 4 },
    masterId: 'master-bob',
    businessSessionId: 'superagent-alice',
    paused: false,
    health: {
      feishu: { state: 'ready', detail: 'connected' },
      github: { state: 'ready', detail: 'watching' },
    },
    a2aWorkbenchUrl: 'http://127.0.0.1:36814',
    superagents: [],
    ...overrides,
  } as StateView
}

function makeSessions(runningIds: readonly string[]) {
  const byId = Object.fromEntries(runningIds.map(id => [id, { running: true }]))
  return {
    list: {
      getSnapshot: () => ({ phase: 'ready', byId }),
      subscribe: () => () => {},
    },
  } as never
}

const dummyDeploymentForm = {
  read: () => ({}),
  write: async () => {},
  error: undefined,
  loading: false,
  values: {},
  schema: undefined,
  dirty: false,
  saving: false,
  save: async () => {},
  reset: () => {},
  setField: () => {},
} as never

afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  clearSharedEtagCache()
  FakeSource.all = []
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('office-model: pure domain mapping & 2:1 isometric geometry', () => {
  it('maps L0 Command Deck (Bob, Alice, sources, dispatch links), L1 project zones (PM, Companion, child, group, heat), and metrics', () => {
    const pmAlpha: SuperagentRow = {
      id: 'pm-alpha',
      name: 'Alpha PM',
      role: 'specialist',
      layer: 'pm',
      roleKind: 'pm',
      sessionId: 'superagent-pm-alpha',
      directory: '/Users/scott/src/dsh-superagent',
      workers: [
        makeWorker('t-work-1', 'working', { executor: 'dsh', summary: 'Implement 2.5D scene' }),
        makeWorker('t-done-1', 'ended', { executor: 'dsh', summary: 'Ship Wave 4' }),
      ],
    }
    const alphaCompanion: SuperagentRow = {
      id: 'session-alpha-companion',
      name: 'Alpha Companion',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'companion',
      parentSessionId: 'superagent-pm-alpha',
      sessionId: 'session-alpha-companion',
      directory: '/Users/scott/src/dsh-superagent',
    }
    const pmBeta: SuperagentRow = {
      id: 'pm-beta',
      name: 'Beta PM',
      role: 'specialist',
      sessionId: 'superagent-pm-beta',
      directory: '/Users/scott/src/1acp',
      workers: [
        makeWorker('t-fail-1', 'failed', { executor: 'a2a', jobId: 'job-fail-1', summary: 'Gateway timeout' }),
      ],
    }
    const unboundGamma: SuperagentRow = {
      id: 'pm-gamma',
      name: 'Gamma Unbound',
      role: 'specialist',
      sessionId: 'superagent-pm-gamma',
      directory: '/Users/scott/src/dreammate',
    }
    const disabledMember: SuperagentRow = {
      id: 'old-pm',
      name: 'Disabled PM',
      role: 'specialist',
      sessionId: 'superagent-old-pm',
      disabled: { at: '2026-12-01T00:00:00Z', by: 'bob' },
    }
    const alice: SuperagentRow = {
      id: 'alice',
      name: 'Alice',
      role: 'specialist',
      sessionId: 'superagent-alice',
      builtin: true,
    }

    const rosterView: WorkspaceRosterView = {
      tree: {
        root: { id: 'alice', name: 'Alice', cwd: '/srv/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, sessionId: 'superagent-alice' },
        nodes: [
          {
            id: 'ws-alpha', name: 'dsh-superagent', cwd: '/Users/scott/src/dsh-superagent', level: 1, status: 'active',
            layer: 'pm', roleKind: 'pm',
            updatedAt: '2026-12-16T00:00:00Z', parentId: null, compressed: false, depth: 1,
            superagentId: 'pm-alpha', sessionId: 'superagent-pm-alpha', currentFocus: 'Wave 5 Office',
          },
          {
            id: 'session-alpha-companion', name: 'Alpha Companion', cwd: '/Users/scott/src/dsh-superagent', level: 1, status: 'active',
            layer: 'specialist', roleKind: 'companion', parentSource: 'explicit',
            updatedAt: '2026-12-16T00:00:00Z', parentId: 'ws-alpha', compressed: false, depth: 2,
            superagentId: 'session-alpha-companion', sessionId: 'session-alpha-companion',
          },
          {
            id: 'ws-alpha-sub', name: 'Alpha UI Sub', cwd: '/Users/scott/src/dsh-superagent/ui', level: 2, status: 'active',
            updatedAt: '2026-12-16T00:00:00Z', parentId: 'ws-alpha', compressed: false, depth: 2,
            sessionId: 'session-alpha-sub',
          },
          {
            id: 'ws-beta', name: '1acp', cwd: '/Users/scott/src/1acp', level: 1, status: 'active',
            updatedAt: '2026-12-16T00:00:00Z', parentId: null, compressed: false, depth: 1,
            superagentId: 'pm-beta', sessionId: 'superagent-pm-beta',
          },
          {
            id: 'ws-archived', name: 'OldRepo', cwd: '/Users/scott/src/old', level: 1, status: 'archived',
            updatedAt: '', parentId: null, compressed: false, depth: 1,
          },
        ],
      },
      active: [],
      archived: [{ id: 'ws-archived', name: 'OldRepo', cwd: '/Users/scott/src/old', status: 'archived' }],
    }

    const teams: TeamSummary[] = [
      { id: 'all-hands', name: 'All-hands', kind: 'group', members: [alice, pmAlpha, pmBeta] },
      { id: 'team-alpha', name: 'Alpha Squad', kind: 'group', leadId: 'pm-alpha', members: [pmAlpha] },
      { id: 'team-closed', name: 'Old Beta', kind: 'group', leadId: 'pm-beta', members: [pmBeta], closed: { at: '2026-12-10T00:00:00Z', by: 'alice', summary: 'Done' } },
    ]

    const state = makeState({
      superagents: [alice, pmAlpha, alphaCompanion, pmBeta, unboundGamma, disabledMember],
      health: {
        feishu: { state: 'ready', detail: 'ready' },
        github: { state: 'error', detail: 'rate limit' },
      },
    })

    const model = buildOfficeModel({
      state,
      rosterView,
      teams,
      sessions: makeSessions(['master-bob', 'superagent-alice', 'superagent-pm-alpha', 'session-alpha-companion']),
    })

    // L0 Command Deck
    expect(model.commandDeck.bob).toMatchObject({ id: 'bob', sessionId: 'master-bob', state: 'working' })
    expect(model.commandDeck.alice).toMatchObject({ id: 'alice', sessionId: 'superagent-alice', state: 'working' })
    expect(model.commandDeck.sources).toEqual([
      { id: 'feishu', state: 'ok', summary: 'OfficeBot' },
      { id: 'github', state: 'error', summary: 'acme/dsh-superagent' },
    ])
    expect(model.commandDeck.links.find(link => link.id === 'bob-alice')?.active).toBe(true)
    expect(model.commandDeck.links.find(link => link.id === 'alice-ws-alpha')).toMatchObject({ active: true, attention: false })
    expect(model.commandDeck.links.find(link => link.id === 'alice-ws-beta')).toMatchObject({ attention: true })

    // L1 Project Zones: ws-alpha, ws-beta, and unbound pm-gamma (disabled and archived excluded)
    expect(model.projectZones.map(z => z.id)).toEqual(['ws-alpha', 'ws-beta', 'pm-gamma'])

    const alphaZone = model.projectZones.find(z => z.id === 'ws-alpha')!
    expect(alphaZone).toMatchObject({
      cwdBasename: 'dsh-superagent',
      pmState: 'working',
      teamId: 'team-alpha',
      activeCount: 1,
      attentionCount: 0,
      completedCount: 1,
      latestSummary: 'Wave 5 Office',
    })
    expect(alphaZone.assistants).toHaveLength(2)
    expect(alphaZone.assistants[0]).toMatchObject({ kind: 'companion', roleKind: 'companion', state: 'working', sessionId: 'session-alpha-companion' })
    expect(alphaZone.assistants[1]).toMatchObject({ kind: 'child', id: 'ws-alpha-sub', sessionId: 'session-alpha-sub' })
    expect(alphaZone.heat).toBeGreaterThanOrEqual(2)

    const betaZone = model.projectZones.find(z => z.id === 'ws-beta')!
    expect(betaZone).toMatchObject({ pmState: 'attention', attentionCount: 1 })
    expect(betaZone.teamId).toBeUndefined()
    expect(betaZone.heat).toBeGreaterThanOrEqual(2)

    const gammaZone = model.projectZones.find(z => z.id === 'pm-gamma')!
    expect(gammaZone).toMatchObject({ cwdBasename: 'dreammate', pmState: 'idle', heat: 0 })

    // Metrics: activeDesks counts strictly `working` seats (pm-alpha + alpha-companion + t-work-1 = 3; t-fail-1 is counted in attentionCount only).
    expect(model.metrics.projectCount).toBe(3)
    expect(model.metrics.completedCount).toBe(1)
    expect(model.metrics.activeDesks).toBe(3)
    expect(model.metrics.attentionCount).toBe(2) // t-fail-1 + github health error
    expect(model.lounge.idleCount).toBeGreaterThanOrEqual(1)
    expect(model.lounge.runnerActive).toBe(true)
  })

  it('derives 5-state chat & done modes smoothly without inflating activeDesks', () => {
    const pmChat: SuperagentRow = {
      id: 'pm-chat',
      name: 'Chat PM',
      role: 'specialist',
      layer: 'pm',
      sessionId: 'superagent-pm-chat',
      directory: '/srv/chat-proj',
    }
    const chatCompanion: SuperagentRow = {
      id: 'session-chat-companion',
      name: 'Chat Companion',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'companion',
      parentSessionId: 'superagent-pm-chat',
      sessionId: 'session-chat-companion',
      directory: '/srv/chat-proj',
    }
    const pmDone: SuperagentRow = {
      id: 'pm-done',
      name: 'Done PM',
      role: 'specialist',
      sessionId: 'superagent-pm-done',
      directory: '/srv/done-proj',
      workers: [makeWorker('t-shipped', 'ended', { executor: 'dsh', summary: 'Shipped v1' })],
    }
    const teams: TeamSummary[] = [
      { id: 'team-chat', name: 'Chat Room', kind: 'group', leadId: 'pm-chat', members: [pmChat] },
    ]
    const model = buildOfficeModel({
      state: makeState({ superagents: [pmChat, chatCompanion, pmDone], health: {} }),
      teams,
    })
    expect(model.projectZones.find(z => z.id === 'pm-chat')?.pmState).toBe('chat')
    expect(model.projectZones.find(z => z.id === 'pm-chat')?.assistants).toHaveLength(1)
    expect(model.projectZones.find(z => z.id === 'pm-done')?.pmState).toBe('done')
    expect(model.commandDeck.alice.state).toBe('chat')
    expect(model.metrics.activeDesks).toBe(0)
  })

  it('keeps explicit-parent specialists and same-directory specialists attached to their parent studio zone even when compressed', () => {
    const pmRoot: SuperagentRow = {
      id: 'session-pm-a',
      name: 'Project A PM',
      role: 'specialist',
      layer: 'pm',
      roleKind: 'pm',
      sessionId: 'session-pm-a',
      directory: '/srv/project-a',
    }
    const crossDirExplicit: SuperagentRow = {
      id: 'session-spec-explicit',
      name: 'Cross-dir Dev',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'developer',
      parentSessionId: 'session-pm-a',
      sessionId: 'session-spec-explicit',
      directory: '/other/tools',
    }
    const sameDirCompanion: SuperagentRow = {
      id: 'session-comp-a',
      name: 'Project A Companion',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'companion',
      sessionId: 'session-comp-a',
      directory: '/srv/project-a',
    }
    const rosterView: WorkspaceRosterView = {
      tree: {
        root: { id: 'session-root-alice', name: 'Alice', cwd: '/srv/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, parentSource: 'root', isRoot: true, sessionId: 'session-root-alice' },
        nodes: [
          { id: 'session-pm-a', name: 'Project A PM', cwd: '/srv/project-a', layer: 'pm', roleKind: 'pm', level: 1, status: 'active', updatedAt: '', parentId: 'session-root-alice', parentSource: 'path', compressed: false, depth: 1, sessionId: 'session-pm-a', superagentId: 'session-pm-a' },
          { id: 'session-spec-explicit', name: 'Cross-dir Dev', cwd: '/other/tools', layer: 'specialist', roleKind: 'developer', level: 1, status: 'active', updatedAt: '', parentId: 'session-pm-a', parentSource: 'explicit', compressed: true, depth: 2, sessionId: 'session-spec-explicit', superagentId: 'session-spec-explicit' },
          { id: 'session-comp-a', name: 'Project A Companion', cwd: '/srv/project-a', layer: 'specialist', roleKind: 'companion', level: 1, status: 'active', updatedAt: '', parentId: 'session-pm-a', parentSource: 'path', compressed: false, depth: 2, sessionId: 'session-comp-a', superagentId: 'session-comp-a' },
        ],
      },
      active: [],
      archived: [],
    }
    const model = buildOfficeModel({
      state: makeState({
        businessSessionId: 'session-root-alice',
        superagents: [
          { id: 'session-root-alice', name: 'Alice', role: 'specialist', isRoot: true, level: 0, sessionId: 'session-root-alice' },
          pmRoot,
          crossDirExplicit,
          sameDirCompanion,
        ],
      }),
      rosterView,
    })
    expect(model.commandDeck.alice.sessionId).toBe('session-root-alice')
    expect(model.projectZones).toHaveLength(1)
    expect(model.projectZones[0]!.id).toBe('session-pm-a')
    expect(model.projectZones[0]!.assistants.map(a => ({ id: a.id, kind: a.kind, roleKind: a.roleKind }))).toEqual([
      { id: 'session-spec-explicit', kind: 'child', roleKind: 'developer' },
      { id: 'session-comp-a', kind: 'companion', roleKind: 'companion' },
    ])
  })

  it('reports metrics.activeDesks === 0 and metrics.attentionCount > 0 when only historical attention alerts exist with no working seats', () => {
    const pmAlertOnly: SuperagentRow = {
      id: 'pm-alert',
      name: 'Alert PM',
      role: 'specialist',
      sessionId: 'superagent-pm-alert',
      directory: '/srv/alert-proj',
      workers: [
        makeWorker('t-fail-only', 'failed', { executor: 'a2a', jobId: 'job-fail-only', summary: 'Old failure' }),
        makeWorker('t-blocked-only', 'blocked', { executor: 'dsh', summary: 'Waiting on approval' }),
      ],
    }
    const model = buildOfficeModel({
      state: makeState({ superagents: [pmAlertOnly], health: {} }),
    })
    expect(model.metrics.activeDesks).toBe(0)
    expect(model.metrics.attentionCount).toBe(2)
    expect(model.tempPool.every(desk => desk.state === 'attention')).toBe(true)
  })

  it('deduplicates workers and A2A tasks by jobId, sorts by urgency, caps at 12 desks with overflowCount, and binds ownerZoneId', () => {
    const pm: SuperagentRow = {
      id: 'pm-1',
      name: 'PM One',
      role: 'specialist',
      sessionId: 'superagent-pm-1',
      directory: '/srv/proj1',
      workers: [
        makeWorker('t-dup', 'working', { executor: 'a2a', jobId: 'job-shared', summary: 'Shared job' }),
        ...Array.from({ length: 10 }, (_, idx) =>
          makeWorker(`t-q-${idx}`, 'queued', { executor: 'dsh', summary: `Queued ${idx}`, updatedAt: `2026-12-16T00:0${idx}:00Z` })),
      ],
    }

    const a2aTasks: WorkbenchTaskSummary[] = [
      // Same jobId as t-dup -> deduplicated and upgraded to attention by live status
      { jobId: 'job-shared', originSessionId: 'superagent-pm-1', executionStatus: 'waiting_for_user', title: 'Shared job live', pendingProcessRequestCount: 1 },
      { jobId: 'job-run-1', originSessionId: 'superagent-pm-1', executionStatus: 'running', title: 'Live running job 1' },
      { jobId: 'job-run-2', originSessionId: 'superagent-pm-1', executionStatus: 'running', title: 'Live running job 2' },
      { jobId: 'job-fail-live', originSessionId: 'superagent-pm-1', executionStatus: 'failed', title: 'Live failed job' },
      { jobId: 'job-done-live', originSessionId: 'superagent-pm-1', executionStatus: 'completed', title: 'Live completed job' },
    ]
    const approvals: WorkbenchApprovalItem[] = [
      { requestId: 'req-q', sourceJobId: 'job-shared', originSessionId: 'superagent-pm-1', kind: 'question', question: 'Confirm deploy?' },
    ]

    const model = buildOfficeModel({
      state: makeState({ superagents: [pm] }),
      a2aTasks,
      approvals,
    })

    // Total active/attention desks = 1 (job-shared deduped) + 10 (queued) + 2 (running) + 1 (failed) = 14 -> capped at 12, overflow 2.
    expect(model.tempPool).toHaveLength(MAX_TEMP_DESKS)
    expect(model.overflowCount).toBe(2)
    // Urgency order: attention with pending question first -> other attention -> working -> queued.
    expect(model.tempPool[0]).toMatchObject({
      ticketId: 't-dup',
      jobId: 'job-shared',
      state: 'attention',
      hasPendingQuestion: true,
      ownerZoneId: 'pm-1',
    })
    expect(model.tempPool[1]).toMatchObject({ jobId: 'job-fail-live', state: 'attention', ownerZoneId: 'pm-1' })
    expect(model.tempPool[2]!.state).toBe('working')
    expect(model.tempPool[3]!.state).toBe('working')
    expect(model.tempPool[4]!.state).toBe('queued')
    expect(model.metrics.completedCount).toBe(1)
  })

  it('prefers the live SuperagentRow sessionId over a stale WorkspaceTreeNode sessionId', () => {
    const pm: SuperagentRow = {
      id: 'pm-rot',
      name: 'Rotated PM',
      role: 'specialist',
      layer: 'pm',
      roleKind: 'pm',
      sessionId: 'session-new',
      directory: '/srv/rotated',
    }
    const rosterView: WorkspaceRosterView = {
      tree: {
        root: { id: 'alice', name: 'Alice', cwd: '/srv/state', level: 0, status: 'active', updatedAt: '', compressed: false, depth: 0, sessionId: 'superagent-alice' },
        nodes: [
          {
            id: 'ws-rot', name: 'rotated', cwd: '/srv/rotated', level: 1, status: 'active',
            layer: 'pm', roleKind: 'pm',
            updatedAt: '2026-12-25T00:00:00Z', parentId: null, compressed: false, depth: 1,
            superagentId: 'pm-rot', sessionId: 'session-old',
          },
        ],
      },
      active: [],
      archived: [],
    }
    const model = buildOfficeModel({
      state: makeState({ superagents: [pm] }),
      rosterView,
      a2aTasks: [
        { jobId: 'job-new', originSessionId: 'session-new', executionStatus: 'working', title: 'Active on new session' },
      ],
    })
    const zone = model.projectZones.find(item => item.id === 'ws-rot')!
    expect(zone.sessionId).toBe('session-new')
    expect(zone.activeCount).toBe(1)
  })

  it('projects 2:1 isometric coordinates and computes collision-free layouts for both 2 and 10 project zones', () => {
    expect(isoPoint(10, 4, 2, 100, 50)).toEqual({ x: 106, y: 55 })
    expect(isoBoxTop(0, 0, 0, 20, 10).split(' ')).toHaveLength(4)
    expect(isoBoxLeft(0, 0, 0, 20, 10, 6).split(' ')).toHaveLength(4)
    expect(isoBoxRight(0, 0, 0, 20, 10, 6).split(' ')).toHaveLength(4)

    for (const count of [2, 10]) {
      const superagents: SuperagentRow[] = Array.from({ length: count }, (_, i) => ({
        id: `proj-${i}`,
        name: `Project ${i}`,
        role: 'specialist',
        sessionId: `superagent-proj-${i}`,
        directory: `/srv/proj-${i}`,
      }))
      const model = buildOfficeModel({ state: makeState({ superagents }) })
      const layout = computeOfficeLayout(model)
      expect(layout.zones).toHaveLength(count)
      expect(layout.width).toBeGreaterThanOrEqual(660)
      expect(layout.height).toBeGreaterThan(420)
      // Verify no two project zones overlap (minimum center distance >= 140px).
      for (let i = 0; i < layout.zones.length; i++) {
        for (let j = i + 1; j < layout.zones.length; j++) {
          const dx = layout.zones[i]!.cx - layout.zones[j]!.cx
          const dy = layout.zones[i]!.cy - layout.zones[j]!.cy
          expect(Math.hypot(dx, dy)).toBeGreaterThanOrEqual(140)
        }
      }
    }
  })
})

describe('<OfficePanelHost /> rendering, drill-down, filters, zoom, motion, and bandwidth discipline', () => {
  function setupOfficeFetch(seenPaths: string[]) {
    vi.stubGlobal('EventSource', FakeSource)
    const pmAlpha: SuperagentRow = {
      id: 'pm-alpha',
      name: 'Alpha PM',
      role: 'specialist',
      layer: 'pm',
      roleKind: 'pm',
      sessionId: 'superagent-pm-alpha',
      directory: '/Users/scott/src/dsh-superagent',
      workers: [
        makeWorker('t-ticket-1', 'failed', { executor: 'a2a', jobId: 'job-1', summary: 'Fix gateway retry', workbenchUrl: 'http://127.0.0.1:36814/tasks/job-1' }),
        makeWorker('t-ticket-2', 'working', { executor: 'dsh', summary: 'Build office UI' }),
      ],
    }
    const alphaCompanion: SuperagentRow = {
      id: 'session-alpha-advisor',
      name: 'Alpha Advisor',
      role: 'specialist',
      layer: 'specialist',
      roleKind: 'companion',
      parentSessionId: 'superagent-pm-alpha',
      sessionId: 'session-alpha-advisor',
      directory: '/Users/scott/src/dsh-superagent',
    }
    const pmIdle: SuperagentRow = {
      id: 'pm-idle',
      name: 'Idle PM',
      role: 'specialist',
      sessionId: 'superagent-pm-idle',
      directory: '/Users/scott/src/standby',
    }
    const state = makeState({
      superagents: [
        { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
        pmAlpha,
        alphaCompanion,
        pmIdle,
      ],
    })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
      seenPaths.push(path)
      if (path === 'state') return Response.json(state)
      if (path === 'workspace-roster') {
        return Response.json({
          tree: {
            nodes: [
              { id: 'ws-alpha', name: 'dsh-superagent', cwd: '/Users/scott/src/dsh-superagent', level: 1, status: 'active', updatedAt: '', parentId: null, compressed: false, depth: 1, superagentId: 'pm-alpha', sessionId: 'superagent-pm-alpha' },
              { id: 'session-alpha-advisor', name: 'Alpha Advisor', cwd: '/Users/scott/src/dsh-superagent', layer: 'specialist', roleKind: 'companion', parentSource: 'explicit', level: 1, status: 'active', updatedAt: '', parentId: 'ws-alpha', compressed: false, depth: 2, superagentId: 'session-alpha-advisor', sessionId: 'session-alpha-advisor' },
              { id: 'ws-idle', name: 'standby', cwd: '/Users/scott/src/standby', level: 1, status: 'active', updatedAt: '', parentId: null, compressed: false, depth: 1, superagentId: 'pm-idle', sessionId: 'superagent-pm-idle' },
            ],
          },
          active: [],
          archived: [],
        })
      }
      if (path === 'teams') {
        return Response.json({
          teams: [{ id: 'team-alpha', name: 'Alpha Squad', kind: 'group', leadId: 'pm-alpha', members: [pmAlpha] }],
        })
      }
      if (path === 'a2a/tasks') return Response.json({ tasks: [], total: 0 })
      if (path === 'a2a/approvals') return Response.json({ items: [], total: 0 })
      if (path === 'overview') return Response.json({ problems: [], person: [], executor: { running: 0, queued: 0, maxWorkers: 3, idle: 0 }, flow: { received: 0, filtered: 0, judged: 0, accepted: 0, dropped: 0 }, policyVersion: 'v1' })
      if (path === 'workspace-decisions') return Response.json({ decisions: [] })
      if (path === 'workspace-signals') return Response.json({ signals: [] })
      return Response.json({ error: 'unexpected' }, { status: 500 })
    }))
  }

  it('renders L0/L1/temp pool, drills down on zone/desk clicks, switches to attended mode, and never calls GET superagents', async () => {
    const seenPaths: string[] = []
    setupOfficeFetch(seenPaths)

    const openedSessions: string[] = []
    const openedGroups: string[] = []
    const navigated: Route[] = []
    const switchAttended = vi.fn()

    const view = mountNode(
      <PanelProvider
        t={translator(zh)}
        openSession={async id => { openedSessions.push(id) }}
        navigate={route => navigated.push(route)}
      >
        <OfficePanelHost
          sessions={makeSessions(['superagent-pm-alpha'])}
          onSwitchAttended={switchAttended}
          openGroupChat={teamId => openedGroups.push(teamId)}
        />
      </PanelProvider>,
    )
    await flush()

    // L0, L1, Lounge, Sources, and Temp Pool all rendered with 6-role inline Kitten Crew SVGs (zero <use>).
    expect(view.host.querySelector('[data-office-node="bob"]')).not.toBeNull()
    expect(view.host.querySelector('[data-office-node="alice"]')).not.toBeNull()
    expect(view.host.querySelector('[data-source-id="feishu"]')).not.toBeNull()
    expect(view.host.querySelector('[data-source-id="github"]')).not.toBeNull()
    expect(view.host.querySelector('[data-office-node="lounge"]')).not.toBeNull()
    expect(view.host.querySelectorAll('.dt-off-svg use')).toHaveLength(0)
    for (const role of ['bob', 'alice', 'pm', 'assistant', 'worker-dsh', 'worker-a2a'] as const) {
      expect(view.host.querySelector(`.dt-off-svg .char-actor.dsh-role-${role}`)).not.toBeNull()
    }
    const alphaZoneNode = view.host.querySelector<SVGGElement>('[data-office-node="zone:ws-alpha"]')
    const failDeskNode = view.host.querySelector<SVGGElement>('[data-office-node="desk:t-ticket-1"]')
    const loungeNode = view.host.querySelector<SVGGElement>('[data-office-node="lounge"]')
    expect(alphaZoneNode).not.toBeNull()
    expect(failDeskNode).not.toBeNull()

    // Zero extra GET superagents calls: reuses state.superagents directly!
    expect(seenPaths).not.toContain('superagents')

    // Click Project Zone -> focus card updates with KittenPreview + drill down to 1:1 session & project group chat.
    await act(async () => { alphaZoneNode!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(view.host.querySelector('.dt-off-focus')?.textContent).toContain('dsh-superagent')
    expect(view.host.querySelector('.dt-off-focus .dt-off-kitten-preview .dsh-role-pm')).not.toBeNull()

    const directBtn = view.host.querySelector<HTMLButtonElement>('.dt-off-focus [data-office-action="direct"]')!
    const groupBtn = view.host.querySelector<HTMLButtonElement>('.dt-off-focus [data-office-action="group"]')!
    await act(async () => { directBtn.click() })
    await act(async () => { groupBtn.click() })
    expect(openedSessions).toContain('superagent-pm-alpha')
    expect(openedGroups).toEqual(['team-alpha'])

    // Click Temp Desk -> focus card updates with worker KittenPreview + drill down to ticket detail page.
    await act(async () => { failDeskNode!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(view.host.querySelector('.dt-off-focus')?.textContent).toContain('Fix gateway retry')
    expect(view.host.querySelector('.dt-off-focus .dt-off-kitten-preview .dsh-role-worker-a2a')).not.toBeNull()
    const ticketBtn = view.host.querySelector<HTMLButtonElement>('.dt-off-focus [data-office-action="ticket"]')!
    await act(async () => { ticketBtn.click() })
    expect(navigated).toContainEqual({ page: 'execution', id: 't-ticket-1' })

    // Click Catnip Lounge -> focus card renders standby lounge details & KittenPreview.
    await act(async () => { loungeNode!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(view.host.querySelector('.dt-off-focus')?.textContent).toContain(zh.officeLoungeTitle)
    expect(view.host.querySelector('.dt-off-focus .dt-off-kitten-preview')).not.toBeNull()

    // Click Switch to Attended button.
    const switchBtn = view.host.querySelector<HTMLButtonElement>('[data-office-switch-attended="true"]')!
    await act(async () => { switchBtn.click() })
    expect(switchAttended).toHaveBeenCalledTimes(1)
  })

  it('supports view filters (busy / attention), zoom controls, and manual reduced-motion toggle', async () => {
    const seenPaths: string[] = []
    setupOfficeFetch(seenPaths)

    const view = mountNode(
      <PanelProvider t={translator(zh)}>
        <OfficePanelHost sessions={makeSessions(['superagent-pm-alpha'])} />
      </PanelProvider>,
    )
    await flush()

    const svg = () => view.host.querySelector<SVGSVGElement>('.dt-off-svg')!
    const viewBoxWidth = Number(svg().getAttribute('viewBox')!.split(' ')[2])

    // Default 100% uses responsive fit-to-stage without hardcoded pixel width/minWidth.
    expect(svg().getAttribute('data-fit')).toBe('auto')
    expect(svg().getAttribute('width')).toBeNull()
    expect(svg().style.minWidth).toBe('')

    // Link layer (dispatch + temp tethers) sits strictly before deck & project zones layers so lines never cross over slabs.
    const linksLayer = svg().querySelector('.dt-off-links-layer')!
    const deckLayer = svg().querySelector('.dt-off-deck-layer')!
    const zonesLayer = svg().querySelector('.dt-off-zones-layer')!
    expect(linksLayer.compareDocumentPosition(deckLayer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(linksLayer.compareDocumentPosition(zonesLayer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // L0 title pill sits cleanly above the L0 deck top vertex (deck.cy - 57 = 67).
    const deckTitleRect = svg().querySelector<SVGRectElement>('.dt-off-deck-title-pill rect')!
    expect(Number(deckTitleRect.getAttribute('y')) + Number(deckTitleRect.getAttribute('height'))).toBeLessThanOrEqual(62)

    // Filter: Busy only -> idle zone dimmed, working desk visible.
    const busyFilter = view.host.querySelector<HTMLButtonElement>('[data-office-filter="busy"]')!
    await act(async () => { busyFilter.click() })
    expect(view.host.querySelector('[data-office-node="zone:ws-idle"]')?.getAttribute('data-dimmed')).toBe('true')
    expect(view.host.querySelector('[data-office-node="desk:t-ticket-2"]')?.getAttribute('data-dimmed')).toBeNull()

    // Filter: Attention only -> alpha zone (has failed ticket) stays lit, working-only desk dims.
    const alertFilter = view.host.querySelector<HTMLButtonElement>('[data-office-filter="attention"]')!
    await act(async () => { alertFilter.click() })
    expect(view.host.querySelector('[data-office-node="zone:ws-alpha"]')?.getAttribute('data-dimmed')).toBeNull()
    expect(view.host.querySelector('[data-office-node="desk:t-ticket-1"]')?.getAttribute('data-dimmed')).toBeNull()
    expect(view.host.querySelector('[data-office-node="desk:t-ticket-2"]')?.getAttribute('data-dimmed')).toBe('true')

    // Selecting alpha zone highlights its dispatch beam.
    const alphaZone = view.host.querySelector<SVGGElement>('[data-office-node="zone:ws-alpha"]')!
    await act(async () => { alphaZone.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(svg().querySelector('.dt-off-dispatch-layer path[data-highlighted="true"]')).not.toBeNull()

    // Zoom in -> 125% (zoomed pixel sizing), reset -> 100% (auto fit), zoom out -> 75%.
    const zoomIn = view.host.querySelector<HTMLButtonElement>('[data-office-zoom="in"]')!
    const zoomOut = view.host.querySelector<HTMLButtonElement>('[data-office-zoom="out"]')!
    const zoomVal = view.host.querySelector<HTMLButtonElement>('[data-office-zoom="reset"]')!
    expect(zoomVal.textContent).toBe('100%')
    await act(async () => { zoomIn.click() })
    expect(zoomVal.textContent).toBe('125%')
    expect(svg().getAttribute('data-fit')).toBe('zoomed')
    expect(Number(svg().getAttribute('width'))).toBeGreaterThan(viewBoxWidth)
    await act(async () => { zoomOut.click() })
    expect(zoomVal.textContent).toBe('100%')
    expect(svg().getAttribute('data-fit')).toBe('auto')
    expect(svg().getAttribute('width')).toBeNull()
    await act(async () => { zoomOut.click() })
    expect(zoomVal.textContent).toBe('75%')
    expect(svg().getAttribute('data-fit')).toBe('zoomed')
    expect(Number(svg().getAttribute('width'))).toBeLessThan(viewBoxWidth)

    // Reduced motion toggle sets both .motion-paused and data-reduced-motion="true" on shell and SVG.
    const motionBtn = view.host.querySelector<HTMLButtonElement>('[data-office-motion="toggle"]')!
    expect(motionBtn.getAttribute('aria-pressed')).toBe('false')
    await act(async () => { motionBtn.click() })
    expect(motionBtn.getAttribute('aria-pressed')).toBe('true')
    const shellEl = view.host.querySelector('.dt-off-shell')
    expect(shellEl?.getAttribute('data-reduced-motion')).toBe('true')
    expect(shellEl?.classList.contains('motion-paused')).toBe(true)
    expect(svg().getAttribute('data-reduced-motion')).toBe('true')
  })

  it('exposes the one-click Unattended 2.5D Office toggle in App header when openOffice is provided', async () => {
    const seenPaths: string[] = []
    setupOfficeFetch(seenPaths)
    const openOffice = vi.fn()
    const view = mountNode(
      <App
        t={translator(zh)}
        openSession={async () => {}}
        openOffice={openOffice}
        deploymentForm={dummyDeploymentForm}
      />,
    )
    await flush()
    const btn = view.host.querySelector<HTMLButtonElement>('[data-open-office="true"]')
    expect(btn).not.toBeNull()
    expect(btn?.textContent).toContain(zh.officeSwitchToUnattended)
    await act(async () => { btn!.click() })
    expect(openOffice).toHaveBeenCalledTimes(1)
  })

  it('supports keyboard activation (Enter/Space) on SVG stations and quick-drill from the attention queue', async () => {
    const seenPaths: string[] = []
    setupOfficeFetch(seenPaths)

    const openedSessions: string[] = []
    const navigated: Route[] = []
    const view = mountNode(
      <PanelProvider
        t={translator(zh)}
        openSession={async id => { openedSessions.push(id) }}
        navigate={route => navigated.push(route)}
      >
        <OfficePanelHost sessions={makeSessions(['master-bob', 'superagent-alice'])} />
      </PanelProvider>,
    )
    await flush()

    // Activate Bob via keyboard Enter and open 1:1 session.
    const bobNode = view.host.querySelector<SVGGElement>('[data-office-node="bob"]')!
    await act(async () => { bobNode.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(view.host.querySelector('.dt-off-focus')?.textContent).toContain('Bob')
    const bobDirect = view.host.querySelector<HTMLButtonElement>('.dt-off-focus .dt-off-link-btn')!
    await act(async () => { bobDirect.click() })
    expect(openedSessions).toContain('master-bob')

    // Activate Alice via Space key.
    const aliceNode = view.host.querySelector<SVGGElement>('[data-office-node="alice"]')!
    await act(async () => { aliceNode.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })) })
    expect(view.host.querySelector('.dt-off-focus')?.textContent).toContain('Alice')

    // Click an alert in the Attention Quick Queue to drill directly into the failed ticket.
    const alertBtn = view.host.querySelector<HTMLButtonElement>('[data-office-alert="desk:t-ticket-1"]')!
    expect(alertBtn).not.toBeNull()
    await act(async () => { alertBtn.click() })
    expect(navigated).toContainEqual({ page: 'execution', id: 't-ticket-1' })
  })

  it('renders clean standby temp pool and empty states when no zones or workers are active', async () => {
    vi.stubGlobal('EventSource', FakeSource)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'http://127.0.0.1').pathname.replace('/orchestrator/api/', '')
      if (path === 'state') return Response.json(makeState({ superagents: [], health: {} }))
      if (path === 'workspace-roster') return Response.json({ tree: { nodes: [] }, active: [], archived: [] })
      if (path === 'teams') return Response.json({ teams: [] })
      return Response.json({ tasks: [], items: [], total: 0 })
    }))

    const view = mountNode(
      <PanelProvider t={translator(zh)}>
        <OfficePanelHost />
      </PanelProvider>,
    )
    await flush()

    expect(view.host.querySelector('.dt-off-pool-standby')).not.toBeNull()
    expect(view.host.textContent).toContain(zh.officeTempPoolStandby)
    expect(view.host.textContent).toContain(zh.officeAlertsEmpty)
  })
})

describe('Wave 5 Kitten Crew SVG component, CSS motion tokens & i18n guards', () => {
  it('renders all 6 KittenRole actors & 5 KittenState classes with 7 SPEC layers and zero <use>', () => {
    const roles: KittenRole[] = ['bob', 'alice', 'pm', 'assistant', 'worker-dsh', 'worker-a2a']
    const states: KittenState[] = ['idle', 'working', 'chat', 'done', 'attention']
    const view = mountNode(
      <div>
        <svg viewBox="0 0 200 200">
          {roles.map((role, i) => (
            <KittenActor key={role} role={role} state={states[i % states.length]!} x={i * 30} y={40} />
          ))}
        </svg>
        {states.map(state => (
          <KittenPreview key={state} role="bob" state={state} size={48} />
        ))}
      </div>,
    )
    expect(view.host.querySelectorAll('use')).toHaveLength(0)
    for (const role of roles) {
      const actor = view.host.querySelector(`.char-actor.dsh-role-${role}`)!
      expect(actor).not.toBeNull()
      for (const layer of [
        'layer-shadow', 'layer-desk-group', 'layer-torso', 'layer-head',
        'layer-arms', 'layer-screen-group', 'layer-beacon-group',
      ]) {
        expect(actor.querySelector(`.${layer}`)).not.toBeNull()
      }
      expect(actor.querySelector('.cat-tail')).not.toBeNull()
      expect(actor.querySelector('.bot-eyes-blink')).not.toBeNull()
      expect(actor.querySelector('.arm-l')).not.toBeNull()
      expect(actor.querySelector('.arm-r')).not.toBeNull()
      expect(actor.querySelector('.code-line-1')).not.toBeNull()
      expect(actor.querySelector('.code-line-2')).not.toBeNull()
    }
    for (const state of states) {
      expect(view.host.querySelector(`.dt-off-kitten-preview .char-actor.is-${state}`)).not.toBeNull()
    }
  })

  it('enforces dark theme, 15 motion keyframes, .motion-paused, prefers-reduced-motion, one rule per line, explicit fallbacks on var(--dt-*), zero CDN, and bilingual copy', () => {
    const css = readFileSync(join(process.cwd(), 'src/client/office/office.css'), 'utf8')
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toContain('.motion-paused')
    expect(css).toContain('body[data-ds-dark-theme]')
    expect(css).toContain('--dsh-desk-top: #28354f')
    expect(css).toContain('var(--dt-')
    // All 15 designer Kitten Crew GPU motion keyframes present.
    for (const kf of [
      'catTailWag', 'catTailFast', 'botBlink', 'isoIdleFloat', 'zzzFloat',
      'isoWorkLean', 'isoTypeLeft', 'isoTypeRight', 'isoCodeScroll', 'isoChatBounce',
      'isoBubbleFloat', 'isoDoneHop', 'isoDoneRing', 'isoAlertPulse', 'isoAlertWave',
    ]) {
      expect(css).toContain(`@keyframes ${kf} `)
    }
    // Legend is a static footer bar below the canvas, never position: absolute overlapping bottom desks.
    const legendRule = css.split('\n').find(line => line.trim().startsWith('.dt-off-legend {')) ?? ''
    expect(legendRule).not.toContain('position: absolute')
    // Focus card header wraps gracefully when a long pill (e.g. catnip lounge standby badge) accompanies the title.
    const cardHeadRule = css.split('\n').find(line => line.trim().startsWith('.dt-off-card-head {')) ?? ''
    expect(cardHeadRule).toContain('flex-wrap: wrap')
    // Zero bare var(--dt-*) without explicit literal fallback.
    expect([...css.matchAll(/var\(--dt-[a-zA-Z0-9-]+\)/g)].map(match => match[0])).toEqual([])

    // Verify one rule per line in office.css.
    const lines = css.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map(line => line.trim()).filter(Boolean)
    for (const line of lines) {
      if (line === '}' || /^@(media|container|supports)\b.*\{$/.test(line)) continue
      expect(line).toMatch(/^[^{}]+\{[^{}]*\}$|^@keyframes [\w-]+ \{( [^{}]+ \{[^{}]*\})+ \}$/)
    }

    // Zero external CDN or runtime animation library references across all Wave 5 client modules.
    for (const file of ['office-kittens.tsx', 'office-model.ts', 'office-scene.tsx', 'office-page.tsx', 'office.css']) {
      const src = readFileSync(join(process.cwd(), 'src/client/office', file), 'utf8')
      expect(src).not.toMatch(/cdn\.tailwindcss|lottie-web|https?:\/\/cdn\./i)
    }

    // Bilingual copy non-empty for every Wave 5 key.
    for (const key of [
      'officePanel', 'officeSwitchToUnattended', 'officeSwitchToAttended', 'officeTitle',
      'officeDeckTitle', 'officeTempPoolTitle', 'officeSourceFeishuScreen', 'officeSourceGithubCabinet',
      'officeLoungeTitle', 'officeLoungeJogging', 'officeLoungeAllHands', 'officeLegendChat',
      'officeLegendDone', 'officeLegendVector', 'officeStateChat',
      'officeKpiActive', 'officeKpiProjects', 'officeKpiAttention', 'officeKpiCompleted',
      'officeAlertsTitle', 'officeAlertsEmpty',
    ] as const) {
      expect(zh[key].length).toBeGreaterThan(0)
      expect(en[key].length).toBeGreaterThan(0)
    }
  })
})
