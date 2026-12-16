// @vitest-environment jsdom
// Wave 3 (WP-3): real-time group collaboration pulse, working avatar breathing rings, header indicator, and pulse-bar sidebar jump.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RosterWorkerRow, SuperagentRow } from '../src/app/views/teams.ts'
import type { WorkbenchApprovalItem, WorkbenchTaskSummary } from '../src/app/workbench-client.ts'
import { deriveGroupPulse, GroupChatPage } from '../src/client/group-chat.tsx'
import { en, zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { ConversationRightSidebar, type SidebarFocusBucket } from '../src/client/right-sidebar.tsx'
import { settle, translator, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

class FakeSource {
  static all: FakeSource[] = []
  closed = false
  onopen?: () => void
  onerror?: () => void
  private readonly handlers = new Map<string, Set<EventListener>>()
  constructor(readonly url: string) { FakeSource.all.push(this) }
  addEventListener(name: string, handler: EventListener) {
    const listeners = this.handlers.get(name) ?? new Set<EventListener>()
    listeners.add(handler)
    this.handlers.set(name, listeners)
  }
  close() { this.closed = true }
}

function stubSources() {
  FakeSource.all = []
  vi.stubGlobal('EventSource', FakeSource)
}

function createFakeSessions(initial: Record<string, { running?: boolean }>) {
  let byId = { ...initial }
  const listeners = new Set<() => void>()
  const sessions = {
    list: {
      getSnapshot: () => ({ byId }),
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
  } as unknown as Pick<ISessions, 'list'>
  return {
    sessions,
    set: (next: Record<string, { running?: boolean }>) => {
      byId = { ...next }
      for (const listener of [...listeners]) listener()
    },
  }
}

const bot = (id: string, name: string, extra: Partial<SuperagentRow> = {}): SuperagentRow => ({
  id, name, role: 'specialist', sessionId: `superagent-${id}`, ...extra,
})

const worker = (ticketId: string, stage: string, extra: Partial<RosterWorkerRow> = {}): RosterWorkerRow => ({
  ticketId, title: `Ticket ${ticketId}`, summary: `Summary ${ticketId}`, stage, archived: false,
  updatedAt: '2026-12-15T10:00:00Z', ...extra,
})

async function renderGroup(options: {
  teamId?: string
  sessions?: Pick<ISessions, 'list'>
  narrow?: boolean
} = {}) {
  if (options.narrow !== undefined) {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: options.narrow ? 390 : 1440 })
  }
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
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <GroupChatPage teamId={options.teamId ?? 'team1'} sessions={options.sessions} />
    </PanelProvider>)
  })
  await settle()
  return { host, unmount }
}

describe('deriveGroupPulse', () => {
  it('detects working members across sessions, non-archived workers, and active A2A tasks while deduplicating counts', () => {
    const bots = [bot('lead', 'Lead'), bot('writer', 'Writer'), bot('a', 'Researcher'), bot('idle', 'Idle')]
    const { sessions } = createFakeSessions({ 'superagent-lead': { running: true } })
    const rosterRows: SuperagentRow[] = [
      bot('lead', 'Lead', { workers: [worker('t-archived', 'working', { archived: true }), worker('t-done', 'ended')] }),
      bot('writer', 'Writer', { workers: [worker('t-work', 'queued'), worker('t-fail', 'failed'), worker('t-review', 'review')] }),
      bot('a', 'Researcher', { workers: [worker('t-mirror', 'blocked', { jobId: 'job-blocked' })] }),
      bot('idle', 'Idle', { workers: [worker('t-ended', 'done')] }),
    ]
    const a2aTasks: WorkbenchTaskSummary[] = [
      { jobId: 'job-run', originSessionId: 'superagent-a', executionStatus: 'running', title: 'Run check' },
      { jobId: 'job-fail', originSessionId: 'superagent-idle', executionStatus: 'failed', title: 'Failed check' },
      { jobId: 'job-blocked', originSessionId: 'superagent-a', executionStatus: 'blocked', title: 'Blocked check' },
      { jobId: 'job-wait', originSessionId: 'superagent-idle', executionStatus: 'waiting_for_user', pendingProcessRequestCount: 1 },
      { jobId: 'job-done', originSessionId: 'superagent-lead', executionStatus: 'completed' },
    ]
    const approvals: WorkbenchApprovalItem[] = [
      { requestId: 'req-1', jobId: 'job-wait', sourceJobId: 'job-wait', kind: 'permission', toolTitle: 'Bash' },
    ]

    const pulse = deriveGroupPulse({ bots, sessions, rosterRows, a2aTasks, approvals })
    expect([...pulse.workingMemberIds].sort()).toEqual(['a', 'lead', 'writer'])
    expect(pulse.workingMembers.map(member => member.id)).toEqual(['lead', 'writer', 'a'])
    // Active: job-run (A2A) + t-work (local queued) = 2. Archived t-archived is ignored.
    expect(pulse.runningTaskCount).toBe(2)
    // Attention: req-1 (covers job-wait) + job-fail + job-blocked (covers t-mirror) + t-fail + t-review = 5.
    expect(pulse.attentionCount).toBe(5)
    // Completed: job-done (A2A) + t-done + t-ended = 3.
    expect(pulse.completedCount).toBe(3)
  })

  it('returns all zeros for a quiet group with only terminal tasks', () => {
    const bots = [bot('lead', 'Lead'), bot('writer', 'Writer')]
    const a2aTasks: WorkbenchTaskSummary[] = [
      { jobId: 'j1', originSessionId: 'superagent-lead', executionStatus: 'completed' },
      { jobId: 'j2', originSessionId: 'superagent-writer', executionStatus: 'cancelled' },
    ]
    const pulse = deriveGroupPulse({ bots, a2aTasks, approvals: [] })
    expect(pulse.workingMemberIds.size).toBe(0)
    expect(pulse.workingMembers).toEqual([])
    expect(pulse.runningTaskCount).toBe(0)
    expect(pulse.attentionCount).toBe(0)
    expect(pulse.completedCount).toBe(2)
  })
})

describe('GroupChatPage real-time collaboration pulse', () => {
  it('renders working rings on avatars, header busy pill, InfoDrawer working badge, and pulse bar without polling', async () => {
    stubSources()
    const interval = vi.spyOn(globalThis, 'setInterval')
    const fake = createFakeSessions({ 'superagent-lead': { running: true } })
    server.a2aTasks = [
      { jobId: 'job-w1', originSessionId: 'superagent-writer', executionStatus: 'running', title: 'Write summary' },
    ]
    const { host } = await renderGroup({ sessions: fake.sessions, narrow: false })

    // Zero new polling loops.
    expect(interval).not.toHaveBeenCalled()

    // Header shows "2 位成员执行中" pill and compact subtitle suffix for H5.
    const busyPill = host.querySelector<HTMLButtonElement>('.dt-gc-busy-pill')
    expect(busyPill).not.toBeNull()
    expect(busyPill?.textContent).toContain('2 位成员执行中')
    expect(host.querySelector('.dt-gc-subtitle-working')?.textContent).toContain('2 位执行中')

    // Message turns & header avatar stack carry working breathing ring on active members.
    const turnWorking = host.querySelectorAll('.dt-gc-track .dt-gc-avatar-working[data-working="true"]')
    expect(turnWorking).toHaveLength(2)
    const stackWorking = host.querySelectorAll('.dt-gc-avatar-stack .dt-gc-avatar-working[data-working="true"]')
    expect(stackWorking).toHaveLength(2)

    // Pulse bar renders above the composer with active bucket button.
    const pulseBar = host.querySelector('.dt-gc-pulse-bar')
    expect(pulseBar).not.toBeNull()
    const activeBtn = pulseBar?.querySelector<HTMLButtonElement>('[data-pulse-bucket="active"]')
    expect(activeBtn?.textContent).toContain('2 位成员执行中')

    // InfoDrawer shows working ring on member avatar and "执行中" status badge.
    await act(async () => { host.querySelector<HTMLButtonElement>('.dt-gc-drawer-toggle')!.click() })
    expect(host.querySelectorAll('.dt-gc-member-list .dt-gc-avatar-working[data-working="true"]')).toHaveLength(2)
    const workingBadges = [...host.querySelectorAll('.dt-gc-member-status[data-state="working"]')]
    expect(workingBadges).toHaveLength(2)
    expect(workingBadges.every(badge => badge.textContent?.trim() === zh['chatStatus.working'])).toBe(true)

    // Clicking the header busy pill opens the right sidebar and closes InfoDrawer.
    await act(async () => { busyPill!.click() })
    await settle()
    expect(host.querySelector('.dt-gc-drawer')).toBeNull()
    expect(host.querySelector('.dt-gc-sidebar-slot [data-bucket="active"]')).not.toBeNull()

    // Reactive session update clears lead's working ring without polling.
    await act(async () => { fake.set({ 'superagent-lead': { running: false } }) })
    expect(host.querySelector('.dt-gc-busy-pill')?.textContent).toContain('1 位成员执行中')
  })

  it('applies working rings to empty-state quick-mention avatars', async () => {
    stubSources()
    server.rooms['room-team1'] = { ...server.rooms['room-team1']!, messages: [] }
    const fake = createFakeSessions({ 'superagent-writer': { running: true } })
    const { host } = await renderGroup({ sessions: fake.sessions, narrow: false })
    const quickWorking = host.querySelectorAll('.dt-gc-quick-list .dt-gc-avatar-working[data-working="true"]')
    expect(quickWorking).toHaveLength(1)
  })

  it('shows attention pulse pill for 16 failed A2A tasks and jumps straight to the sidebar attention bucket', async () => {
    stubSources()
    server.a2aTasks = Array.from({ length: 16 }, (_, index) => ({
      jobId: `job-fail-${index + 1}`,
      originSessionId: 'superagent-lead',
      executionStatus: 'failed',
      title: `Failed task ${index + 1}`,
    }))
    // Start narrow so the right sidebar starts closed, verifying one-click open + focus.
    const { host } = await renderGroup({ narrow: true })

    expect(host.querySelector('.dt-gc-busy-pill')).toBeNull()
    expect(host.querySelector('.dt-gc-sidebar-slot')).toBeNull()

    const pulseBar = host.querySelector('.dt-gc-pulse-bar')
    expect(pulseBar).not.toBeNull()
    const attentionBtn = pulseBar?.querySelector<HTMLButtonElement>('[data-pulse-bucket="attention"]')
    expect(attentionBtn).not.toBeNull()
    expect(attentionBtn?.textContent).toContain('需要关注 16')
    expect(pulseBar?.querySelector('[data-pulse-bucket="active"]')).toBeNull()

    const scrollSpy = vi.fn()
    Element.prototype.scrollIntoView = scrollSpy

    await act(async () => { attentionBtn!.click() })
    await settle()

    const tasksTab = [...host.querySelectorAll<HTMLElement>('.dt-gc-sidebar-slot [role="tab"]')]
      .find(tab => tab.textContent?.trim() === zh['sidebarTab.tasks'])
    expect(tasksTab?.getAttribute('aria-selected')).toBe('true')
    const attentionBucket = host.querySelector('.dt-gc-sidebar-slot [data-bucket="attention"]')
    expect(attentionBucket).not.toBeNull()
    expect(attentionBucket?.textContent).toContain('16')
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' })
  })

  it('omits the pulse bar completely when the group is quiet', async () => {
    stubSources()
    server.a2aTasks = [{ jobId: 'job-done', originSessionId: 'superagent-lead', executionStatus: 'completed', title: 'Done' }]
    server.a2aApprovals = []
    const { host } = await renderGroup({ narrow: false })
    expect(host.querySelector('.dt-gc-pulse-bar')).toBeNull()
    expect(host.querySelector('.dt-gc-busy-pill')).toBeNull()
    expect(host.querySelector('.dt-gc-avatar-working')).toBeNull()
  })
})

describe('ConversationRightSidebar focusBucket', () => {
  it('switches back to tasks tab, expands completed bucket when requested, and scrolls bucket into view', async () => {
    const scrollSpy = vi.fn()
    Element.prototype.scrollIntoView = scrollSpy
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    cleanups.push(() => { act(() => root.unmount()); host.remove() })

    const mode = {
      kind: 'group' as const,
      teamId: 'team1',
      teamName: '文案团队',
      members: [bot('lead', 'Lead')],
      tasks: [],
      outcomes: [],
    }
    const a2aTasks: WorkbenchTaskSummary[] = [
      { jobId: 'j-done', executionStatus: 'completed', title: 'Finished work' },
    ]
    const renderSidebar = async (focusBucket?: SidebarFocusBucket) => {
      await act(async () => {
        root.render(<PanelProvider t={translator(zh)}>
          <ConversationRightSidebar mode={mode} a2aTasks={a2aTasks} focusBucket={focusBucket} />
        </PanelProvider>)
      })
      await settle()
    }

    await renderSidebar()
    // Switch away to the Status tab first.
    const statusTab = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
      .find(tab => tab.textContent?.trim() === zh['sidebarTab.status'])!
    await act(async () => { statusTab.click() })
    expect(statusTab.getAttribute('aria-selected')).toBe('true')

    // Triggering focusBucket for `completed` switches back to `tasks`, expands completed, and scrolls.
    await renderSidebar({ bucket: 'completed', nonce: 1 })
    const tasksTab = [...host.querySelectorAll<HTMLElement>('[role="tab"]')]
      .find(tab => tab.textContent?.trim() === zh['sidebarTab.tasks'])!
    expect(tasksTab.getAttribute('aria-selected')).toBe('true')
    const completedBucket = host.querySelector('[data-bucket="completed"]')
    expect(completedBucket).not.toBeNull()
    expect(completedBucket?.textContent).toContain('Finished work')
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' })
  })
})

describe('group-chat.css & locale guards', () => {
  it('defines dt-gc-breathe, honors prefers-reduced-motion, and leaves zero bare var(--dt-*)', () => {
    const css = readFileSync(join(process.cwd(), 'src/client/group-chat.css'), 'utf8')
    expect(css).toContain('@keyframes dt-gc-breathe')
    expect(css).toContain('.dt-gc-avatar-working')
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    const reducedBlock = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
    expect(reducedBlock).toContain('.dt-gc-avatar-working')
    expect(reducedBlock).toContain('.dt-gc-busy-dot')
    expect(reducedBlock).toContain('animation: none')
    // Every standalone var(--dt-*) must carry an explicit literal fallback.
    expect([...css.matchAll(/var\(--dt-[a-zA-Z0-9-]+\)/g)].map(match => match[0])).toEqual([])
    // Bilingual copy is paired cleanly.
    for (const key of ['groupWorkingMembers', 'groupWorkingShort', 'groupPulseLabel', 'groupPulseAttention',
      'groupPulseActiveTasks', 'groupPulseSidebar'] as const) {
      expect(zh[key].length).toBeGreaterThan(0)
      expect(en[key].length).toBeGreaterThan(0)
    }
  })
})
