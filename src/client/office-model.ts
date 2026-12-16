/** Pure data projection and 2:1 isometric geometry helpers for the Wave 5 Unattended Command Office. Zero React dependency. */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RosterWorkerRow, SuperagentRow, TeamSummary } from '../app/views/teams.ts'
import type { WorkbenchApprovalItem, WorkbenchTaskSummary } from '../app/workbench-client.ts'
import type { StateView } from './api.ts'
import type { WorkspaceRosterView, WorkspaceTreeNode } from './workspace-model.ts'

export type AgentActivityState = 'working' | 'attention' | 'idle'
export type ZonePmState = 'working' | 'attention' | 'done' | 'idle'
export type TempDeskState = 'working' | 'attention' | 'queued'
export type OfficeFilter = 'all' | 'busy' | 'attention'
export type SourceHealthState = 'ok' | 'error' | 'off'

export interface OfficeSourceNode {
  id: 'feishu' | 'github'
  state: SourceHealthState
  summary?: string
}

export interface OfficeCommandMember {
  id: 'bob' | 'alice'
  name: string
  sessionId?: string
  state: AgentActivityState
  activeCount: number
  attentionCount: number
}

export interface OfficeCommandLink {
  id: string
  from: 'bob' | 'alice'
  to: string
  kind: 'collab' | 'dispatch'
  active: boolean
  attention: boolean
}

export interface OfficeCommandDeck {
  bob: OfficeCommandMember
  alice: OfficeCommandMember
  sources: OfficeSourceNode[]
  links: OfficeCommandLink[]
  paused: boolean
}

export interface OfficeAssistant {
  id: string
  name: string
  kind: 'companion' | 'child'
  sessionId?: string
  state: AgentActivityState
  summary?: string
}

export interface OfficeProjectZone {
  id: string
  name: string
  cwd?: string
  cwdBasename: string
  sessionId?: string
  superagentId?: string
  pmState: ZonePmState
  assistants: OfficeAssistant[]
  teamId?: string
  teamName?: string
  activeCount: number
  attentionCount: number
  completedCount: number
  heat: 0 | 1 | 2 | 3
  latestSummary?: string
}

export interface OfficeTempDesk {
  id: string
  title: string
  executor: 'dsh' | 'a2a'
  stage: string
  state: TempDeskState
  ownerZoneId?: string
  ownerName?: string
  ticketId?: string
  jobId?: string
  sessionId?: string
  workbenchUrl?: string
  hasPendingQuestion?: boolean
  pendingCount?: number
  updatedAt?: string
}

export interface OfficeAttentionItem {
  id: string
  title: string
  kind: 'question' | 'approval' | 'failed' | 'blocked' | 'system'
  severity: 'danger' | 'warning'
  sourceLabel?: string
  ticketId?: string
  jobId?: string
  sessionId?: string
  zoneId?: string
  teamId?: string
  workbenchUrl?: string
}

export interface OfficeMetrics {
  activeDesks: number
  projectCount: number
  attentionCount: number
  completedCount: number
  attentionItems: OfficeAttentionItem[]
}

export interface OfficeModel {
  commandDeck: OfficeCommandDeck
  projectZones: OfficeProjectZone[]
  tempPool: OfficeTempDesk[]
  overflowCount: number
  metrics: OfficeMetrics
}

export interface OfficeModelInput {
  state?: StateView
  rosterView?: WorkspaceRosterView
  teams?: readonly TeamSummary[]
  a2aTasks?: readonly WorkbenchTaskSummary[]
  approvals?: readonly WorkbenchApprovalItem[]
  sessions?: Pick<ISessions, 'list'>
}

export interface Point2D {
  x: number
  y: number
}

export interface PlacedAnchor {
  id: string
  cx: number
  cy: number
}

export interface OfficeLayout {
  width: number
  height: number
  deck: { cx: number; cy: number; w: number; d: number; h: number }
  bob: Point2D
  alice: Point2D
  sources: Record<'feishu' | 'github', Point2D>
  zoneSize: { w: number; d: number; h: number }
  zones: PlacedAnchor[]
  zoneMap: Record<string, Point2D>
  poolFrame: { x: number; y: number; width: number; height: number }
  deskSize: { w: number; d: number; h: number }
  desks: PlacedAnchor[]
}

export const MAX_TEMP_DESKS = 12
const MAX_ATTENTION_ITEMS = 8
const ALICE_ROOT_ID = 'alice'
const ALL_HANDS_ID = 'all-hands'

const ATTENTION_WORKER_STAGES = new Set(['delivery', 'answer', 'review', 'blocked', 'failed'])
const COMPLETED_WORKER_STAGES = new Set(['ended', 'completed', 'done', 'merged', 'closed', 'dropped', 'cancelled', 'canceled'])
const QUEUED_WORKER_STAGES = new Set(['queued', 'pending'])

const ATTENTION_A2A_STATUSES = new Set(['failed', 'blocked', 'waiting_for_user', 'escalated', 'needs_approval', 'needs_input'])
const COMPLETED_A2A_STATUSES = new Set(['completed', 'done', 'ended', 'merged', 'closed', 'dropped', 'cancelled', 'canceled'])
const QUEUED_A2A_STATUSES = new Set(['queued', 'pending', 'submitted'])

const round1 = (value: number): number => Math.round(value * 10) / 10

/** Standard 2:1 isometric projection from logical `(x, y, z)` to 2D SVG coordinates. */
export function isoPoint(x: number, y: number, z = 0, originX = 0, originY = 0): Point2D {
  return {
    x: round1(originX + (x - y)),
    y: round1(originY + (x + y) * 0.5 - z),
  }
}

const polygonPoints = (points: readonly Point2D[]): string => points.map(p => `${p.x},${p.y}`).join(' ')

/** Top rhombus face of an isometric box spanning `[x, x+w] x [y, y+d]` at elevation `z`. */
export function isoBoxTop(x: number, y: number, z: number, w: number, d: number, originX = 0, originY = 0): string {
  return polygonPoints([
    isoPoint(x, y, z, originX, originY),
    isoPoint(x + w, y, z, originX, originY),
    isoPoint(x + w, y + d, z, originX, originY),
    isoPoint(x, y + d, z, originX, originY),
  ])
}

/** Left-front vertical face of an isometric box (`y + d` edge, descending `h` units from `z`). */
export function isoBoxLeft(x: number, y: number, z: number, w: number, d: number, h: number, originX = 0, originY = 0): string {
  return polygonPoints([
    isoPoint(x, y + d, z, originX, originY),
    isoPoint(x + w, y + d, z, originX, originY),
    isoPoint(x + w, y + d, z - h, originX, originY),
    isoPoint(x, y + d, z - h, originX, originY),
  ])
}

/** Right-front vertical face of an isometric box (`x + w` edge, descending `h` units from `z`). */
export function isoBoxRight(x: number, y: number, z: number, w: number, d: number, h: number, originX = 0, originY = 0): string {
  return polygonPoints([
    isoPoint(x + w, y, z, originX, originY),
    isoPoint(x + w, y + d, z, originX, originY),
    isoPoint(x + w, y + d, z - h, originX, originY),
    isoPoint(x + w, y, z - h, originX, originY),
  ])
}

function normalizePath(value: string | undefined): string {
  if (!value) return ''
  return value.trim().replace(/[\\/]+$/, '')
}

function basenameOf(path: string | undefined, fallback: string): string {
  const clean = normalizePath(path)
  if (!clean) return fallback
  const parts = clean.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) || fallback
}

function safeWorkbenchUrl(gatewayUrl: string | undefined, jobId: string | undefined): string | undefined {
  if (!gatewayUrl || !jobId) return undefined
  try {
    const parsed = new URL(gatewayUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
    return `${base}/tasks/${encodeURIComponent(jobId)}`
  } catch {
    return undefined
  }
}

function sessionOf(member: SuperagentRow): string {
  return member.sessionId || `superagent-${member.id}`
}

function activeRosterNodes(view: WorkspaceRosterView | undefined): WorkspaceTreeNode[] {
  if (!view) return []
  const archived = new Set((view.archived ?? []).map(row => row.id))
  const keep = (node: { id: string; level?: number; status?: string }) =>
    node.id !== ALICE_ROOT_ID && node.level !== 0 && !archived.has(node.id) && node.status !== 'archived'
  const treeNodes = (view.tree?.nodes ?? []).filter(keep)
  if (treeNodes.length > 0) return treeNodes
  return (view.active ?? []).filter(keep).map(row => ({
    id: row.id,
    name: row.name,
    cwd: row.cwd,
    level: row.level ?? 1,
    status: row.status,
    updatedAt: row.updatedAt ?? '',
    parentId: row.parentId ?? null,
    compressed: row.compressed === true,
    depth: row.depth ?? 1,
    ...row.summary ? { summary: row.summary } : {},
    ...row.currentFocus ? { currentFocus: row.currentFocus } : {},
    ...row.sessionId ? { sessionId: row.sessionId } : {},
    ...row.superagentId ? { superagentId: row.superagentId } : {},
  }))
}

function isAttentionWorker(worker: RosterWorkerRow): boolean {
  return ATTENTION_WORKER_STAGES.has(worker.stage)
    || Boolean(worker.pendingApprovalId)
    || (worker.pendingRequestCount ?? 0) > 0
    || Boolean(worker.hasPendingQuestion)
}

function isCompletedWorker(worker: RosterWorkerRow): boolean {
  return !isAttentionWorker(worker) && COMPLETED_WORKER_STAGES.has(worker.stage)
}

function classifyA2ATask(task: WorkbenchTaskSummary, approvalCount: number): TempDeskState | 'completed' {
  const status = (task.executionStatus ?? '').toLowerCase()
  const needsAttention = ATTENTION_A2A_STATUSES.has(status)
    || Boolean(task.pendingApprovalId)
    || (task.pendingProcessRequestCount ?? 0) > 0
    || approvalCount > 0
  if (needsAttention) return 'attention'
  if (COMPLETED_A2A_STATUSES.has(status)) return 'completed'
  if (QUEUED_A2A_STATUSES.has(status)) return 'queued'
  return 'working'
}

function resolveSources(state: StateView | undefined): OfficeSourceNode[] {
  const health = state?.health ?? {}
  const setup = state?.setup
  const feishuHealth = health.feishu
  const githubHealth = health.github

  const feishuState: SourceHealthState = setup?.feishuProblem || feishuHealth?.state === 'error'
    ? 'error'
    : setup?.accounts?.feishu || feishuHealth?.state === 'ready'
      ? 'ok'
      : 'off'

  const githubState: SourceHealthState = githubHealth?.state === 'error' || setup?.problem
    ? 'error'
    : setup?.accounts?.repository || githubHealth?.state === 'ready'
      ? 'ok'
      : 'off'

  return [
    {
      id: 'feishu',
      state: feishuState,
      ...setup?.accounts?.feishu?.name ? { summary: setup.accounts.feishu.name } : feishuHealth?.detail ? { summary: feishuHealth.detail } : {},
    },
    {
      id: 'github',
      state: githubState,
      ...setup?.accounts?.repository ? { summary: setup.accounts.repository } : githubHealth?.detail ? { summary: githubHealth.detail } : {},
    },
  ]
}

function matchTeamForZone(
  teams: readonly TeamSummary[],
  superagentId: string | undefined,
  sessionId: string | undefined,
): TeamSummary | undefined {
  if (!superagentId && !sessionId) return undefined
  const activeTeams = teams.filter(team => !team.closed && team.id !== ALL_HANDS_ID)
  const leadMatch = superagentId ? activeTeams.find(team => team.leadId === superagentId) : undefined
  if (leadMatch) return leadMatch
  return activeTeams.find(team =>
    team.members.some(member =>
      (superagentId && member.id === superagentId) || (sessionId && sessionOf(member) === sessionId)),
  )
}

/**
 * Pure domain projection mapping real DSH / Superagent / Workspace / A2A state into the 2.5D Command Office scene model.
 */
export function buildOfficeModel(input: OfficeModelInput): OfficeModel {
  const { state, rosterView, teams = [], a2aTasks = [], approvals = [], sessions } = input
  const sessionById = sessions?.list?.getSnapshot?.()?.byId as Record<string, { running?: boolean } | undefined> | undefined
  const isRunning = (sessionId: string | undefined): boolean => Boolean(sessionId && sessionById?.[sessionId]?.running === true)

  const activeSuperagents = (state?.superagents ?? []).filter(member => member.role !== 'human' && !member.disabled)
  const superagentById = new Map(activeSuperagents.map(member => [member.id, member]))
  const superagentBySession = new Map(activeSuperagents.map(member => [sessionOf(member), member]))
  const superagentByDir = new Map<string, SuperagentRow>()
  for (const member of activeSuperagents) {
    const dir = normalizePath(member.directory)
    if (dir && !superagentByDir.has(dir)) superagentByDir.set(dir, member)
  }

  const aliceMember = superagentById.get(ALICE_ROOT_ID)
    ?? (state?.businessSessionId ? superagentBySession.get(state.businessSessionId) : undefined)
    ?? superagentBySession.get('superagent-alice')
  const aliceSessionId = state?.businessSessionId || (aliceMember ? sessionOf(aliceMember) : 'superagent-alice')

  // Index approvals by jobId / sourceJobId and by originSessionId.
  const approvalsByJob = new Map<string, WorkbenchApprovalItem[]>()
  for (const item of approvals) {
    for (const key of [item.sourceJobId, item.jobId]) {
      if (!key) continue
      const list = approvalsByJob.get(key) ?? []
      if (!list.some(existing => existing.requestId === item.requestId)) list.push(item)
      approvalsByJob.set(key, list)
    }
  }

  // Build project zones from active workspace tree nodes + unbound active superagents.
  const treeNodes = activeRosterNodes(rosterView)
  const nodeById = new Map(treeNodes.map(node => [node.id, node]))
  const childrenByRoot = new Map<string, WorkspaceTreeNode[]>()
  const rootNodes: WorkspaceTreeNode[] = []

  const resolveRootId = (node: WorkspaceTreeNode): string | undefined => {
    let cursor: WorkspaceTreeNode | undefined = node
    const seen = new Set<string>([node.id])
    let rootId: string | undefined
    while (cursor && !cursor.compressed && cursor.parentId && nodeById.has(cursor.parentId)) {
      if (seen.has(cursor.parentId)) break
      seen.add(cursor.parentId)
      rootId = cursor.parentId
      cursor = nodeById.get(cursor.parentId)
    }
    return rootId
  }

  for (const node of treeNodes) {
    const rootId = resolveRootId(node)
    if (!rootId) rootNodes.push(node)
    else {
      const list = childrenByRoot.get(rootId) ?? []
      list.push(node)
      childrenByRoot.set(rootId, list)
    }
  }

  const matchedSuperagentIds = new Set<string>()
  if (aliceMember) matchedSuperagentIds.add(aliceMember.id)

  const matchSuperagentForNode = (node: WorkspaceTreeNode): SuperagentRow | undefined => {
    const bySuperagentId = node.superagentId ? superagentById.get(node.superagentId) : undefined
    if (bySuperagentId) return bySuperagentId
    const byId = superagentById.get(node.id)
    if (byId) return byId
    const bySession = node.sessionId ? superagentBySession.get(node.sessionId) : undefined
    if (bySession) return bySession
    const dir = normalizePath(node.cwd)
    return dir ? superagentByDir.get(dir) : undefined
  }

  interface RawZone {
    id: string
    name: string
    cwd?: string
    cwdBasename: string
    sessionId?: string
    superagent?: SuperagentRow
    childNodes: WorkspaceTreeNode[]
    childSuperagents: SuperagentRow[]
    summary?: string
  }

  const rawZones: RawZone[] = []

  for (const node of rootNodes) {
    const member = matchSuperagentForNode(node)
    if (member) matchedSuperagentIds.add(member.id)
    const children = childrenByRoot.get(node.id) ?? []
    const childSuperagents: SuperagentRow[] = []
    for (const child of children) {
      const childMember = matchSuperagentForNode(child)
      if (childMember) {
        matchedSuperagentIds.add(childMember.id)
        childSuperagents.push(childMember)
      }
    }
    const cwd = node.cwd || member?.directory
    rawZones.push({
      id: node.id,
      name: node.name || member?.name || basenameOf(cwd, node.id),
      ...cwd ? { cwd } : {},
      cwdBasename: basenameOf(cwd, node.name || node.id),
      sessionId: node.sessionId || (member ? sessionOf(member) : undefined),
      superagent: member,
      childNodes: children,
      childSuperagents,
      summary: node.currentFocus || node.summary,
    })
  }

  // Append active unbound superagents (excluding Alice) so every active specialist has a zone.
  for (const member of activeSuperagents) {
    if (matchedSuperagentIds.has(member.id) || member.id === ALICE_ROOT_ID) continue
    const cwd = member.directory
    rawZones.push({
      id: member.id,
      name: member.name || member.id,
      ...cwd ? { cwd } : {},
      cwdBasename: basenameOf(cwd, member.name || member.id),
      sessionId: sessionOf(member),
      superagent: member,
      childNodes: [],
      childSuperagents: [],
      summary: member.persona ? member.persona.split('\n')[0]?.slice(0, 72) : undefined,
    })
  }

  // Build reverse lookup maps from sessionId / superagentId / directory -> zoneId.
  const zoneIdBySuperagent = new Map<string, string>()
  const zoneIdBySession = new Map<string, string>()
  const zoneIdByDir = new Map<string, string>()
  const zoneNameById = new Map<string, string>()

  for (const zone of rawZones) {
    zoneNameById.set(zone.id, zone.name)
    if (zone.superagent) {
      zoneIdBySuperagent.set(zone.superagent.id, zone.id)
      zoneIdBySession.set(sessionOf(zone.superagent), zone.id)
      if (zone.superagent.companionSessionId) zoneIdBySession.set(zone.superagent.companionSessionId, zone.id)
    }
    if (zone.sessionId) zoneIdBySession.set(zone.sessionId, zone.id)
    const dir = normalizePath(zone.cwd)
    if (dir && !zoneIdByDir.has(dir)) zoneIdByDir.set(dir, zone.id)
    for (const child of zone.childNodes) {
      if (child.sessionId) zoneIdBySession.set(child.sessionId, zone.id)
      if (child.superagentId) zoneIdBySuperagent.set(child.superagentId, zone.id)
    }
    for (const childMember of zone.childSuperagents) {
      zoneIdBySuperagent.set(childMember.id, zone.id)
      zoneIdBySession.set(sessionOf(childMember), zone.id)
    }
  }

  // Aggregate temporary worker desks from roster workers + live A2A tasks (deduplicated).
  const deskByKey = new Map<string, OfficeTempDesk>()
  const deskByJobId = new Map<string, string>()
  const completedKeys = new Set<string>()

  const zoneActiveMap = new Map<string, number>()
  const zoneAttentionMap = new Map<string, number>()
  const zoneCompletedMap = new Map<string, number>()
  const zoneLatestWorkerSummary = new Map<string, string>()

  const bump = (map: Map<string, number>, key: string | undefined) => {
    if (!key) return
    map.set(key, (map.get(key) ?? 0) + 1)
  }

  let aliceActiveCount = 0
  let aliceAttentionCount = 0

  const resolveOwnerZone = (
    superagentId: string | undefined,
    originSessionId: string | undefined,
    cwd: string | undefined,
  ): string | undefined => {
    if (superagentId && zoneIdBySuperagent.has(superagentId)) return zoneIdBySuperagent.get(superagentId)
    if (originSessionId && zoneIdBySession.has(originSessionId)) return zoneIdBySession.get(originSessionId)
    const cleanDir = normalizePath(cwd)
    if (cleanDir && zoneIdByDir.has(cleanDir)) return zoneIdByDir.get(cleanDir)
    return undefined
  }

  // 1) Process workers from all active superagents (including Alice).
  for (const member of activeSuperagents) {
    const memberSession = sessionOf(member)
    const isAlice = member.id === ALICE_ROOT_ID || memberSession === aliceSessionId
    for (const worker of member.workers ?? []) {
      if (worker.archived) continue
      const ownerZoneId = resolveOwnerZone(member.id, memberSession, worker.cwd)
      const dedupeKey = worker.jobId ? `job:${worker.jobId}` : `ticket:${worker.ticketId}`

      if (isCompletedWorker(worker)) {
        if (!completedKeys.has(dedupeKey)) {
          completedKeys.add(dedupeKey)
          bump(zoneCompletedMap, ownerZoneId)
        }
        continue
      }

      const linkedApprovals = worker.jobId ? approvalsByJob.get(worker.jobId) ?? [] : []
      const attention = isAttentionWorker(worker) || linkedApprovals.length > 0
      const hasQuestion = Boolean(worker.hasPendingQuestion) || linkedApprovals.some(item => item.kind === 'question')
      const pendingCount = Math.max(worker.pendingRequestCount ?? 0, linkedApprovals.length)
      const stateVal: TempDeskState = attention
        ? 'attention'
        : QUEUED_WORKER_STAGES.has(worker.stage)
          ? 'queued'
          : 'working'

      const workbenchUrl = worker.workbenchUrl ?? safeWorkbenchUrl(state?.a2aWorkbenchUrl, worker.jobId)
      const desk: OfficeTempDesk = {
        id: worker.ticketId,
        title: worker.summary || worker.title || worker.ticketId,
        executor: worker.executor ?? (worker.jobId ? 'a2a' : 'dsh'),
        stage: worker.stage,
        state: stateVal,
        ...ownerZoneId ? { ownerZoneId, ownerName: zoneNameById.get(ownerZoneId) } : isAlice ? { ownerName: aliceMember?.name ?? 'Alice' } : {},
        ticketId: worker.ticketId,
        ...worker.jobId ? { jobId: worker.jobId } : {},
        ...worker.sessionId ? { sessionId: worker.sessionId } : {},
        ...workbenchUrl ? { workbenchUrl } : {},
        ...hasQuestion ? { hasPendingQuestion: true } : {},
        ...pendingCount > 0 ? { pendingCount } : {},
        updatedAt: worker.updatedAt,
      }
      if (!deskByKey.has(dedupeKey)) {
        deskByKey.set(dedupeKey, desk)
        if (worker.jobId) deskByJobId.set(worker.jobId, dedupeKey)
        if (ownerZoneId) {
          if (stateVal === 'attention') bump(zoneAttentionMap, ownerZoneId)
          else bump(zoneActiveMap, ownerZoneId)
          if (!zoneLatestWorkerSummary.has(ownerZoneId) && (worker.summary || worker.title)) {
            zoneLatestWorkerSummary.set(ownerZoneId, worker.summary || worker.title)
          }
        } else if (isAlice) {
          if (stateVal === 'attention') aliceAttentionCount += 1
          else aliceActiveCount += 1
        }
      }
    }
  }

  // 2) Merge live Workbench A2A tasks (deduplicating by jobId against worker rows).
  for (const task of a2aTasks) {
    if (!task.jobId) continue
    const linkedApprovals = approvalsByJob.get(task.jobId) ?? []
    const classified = classifyA2ATask(task, linkedApprovals.length)
    const existingKey = deskByJobId.get(task.jobId)
    const ownerZoneId = resolveOwnerZone(undefined, task.originSessionId, undefined)
    const isAlice = task.originSessionId === aliceSessionId

    if (classified === 'completed') {
      if (existingKey) {
        // Live Workbench says completed: retire stale mirror desk.
        const prev = deskByKey.get(existingKey)
        if (prev?.ownerZoneId) {
          if (prev.state === 'attention') zoneAttentionMap.set(prev.ownerZoneId, Math.max(0, (zoneAttentionMap.get(prev.ownerZoneId) ?? 1) - 1))
          else zoneActiveMap.set(prev.ownerZoneId, Math.max(0, (zoneActiveMap.get(prev.ownerZoneId) ?? 1) - 1))
        }
        deskByKey.delete(existingKey)
      }
      const cKey = `job:${task.jobId}`
      if (!completedKeys.has(cKey)) {
        completedKeys.add(cKey)
        bump(zoneCompletedMap, ownerZoneId)
      }
      continue
    }

    const hasQuestion = linkedApprovals.some(item => item.kind === 'question')
    const pendingCount = Math.max(task.pendingProcessRequestCount ?? 0, linkedApprovals.length)
    const workbenchUrl = safeWorkbenchUrl(state?.a2aWorkbenchUrl, task.jobId)

    if (existingKey && deskByKey.has(existingKey)) {
      const prev = deskByKey.get(existingKey)!
      const wasAttention = prev.state === 'attention'
      const nowAttention = classified === 'attention'
      if (prev.ownerZoneId && wasAttention !== nowAttention) {
        if (nowAttention) {
          zoneActiveMap.set(prev.ownerZoneId, Math.max(0, (zoneActiveMap.get(prev.ownerZoneId) ?? 1) - 1))
          bump(zoneAttentionMap, prev.ownerZoneId)
        } else {
          zoneAttentionMap.set(prev.ownerZoneId, Math.max(0, (zoneAttentionMap.get(prev.ownerZoneId) ?? 1) - 1))
          bump(zoneActiveMap, prev.ownerZoneId)
        }
      }
      deskByKey.set(existingKey, {
        ...prev,
        title: task.title || prev.title,
        stage: task.executionStatus || prev.stage,
        state: classified,
        ...workbenchUrl ? { workbenchUrl } : {},
        ...hasQuestion ? { hasPendingQuestion: true } : {},
        ...pendingCount > 0 ? { pendingCount } : {},
        ...task.updatedAt ? { updatedAt: task.updatedAt } : {},
      })
      continue
    }

    const key = `job:${task.jobId}`
    const desk: OfficeTempDesk = {
      id: task.jobId,
      title: task.title || task.roleId || task.jobId,
      executor: 'a2a',
      stage: task.executionStatus || 'running',
      state: classified,
      ...ownerZoneId ? { ownerZoneId, ownerName: zoneNameById.get(ownerZoneId) } : isAlice ? { ownerName: aliceMember?.name ?? 'Alice' } : {},
      jobId: task.jobId,
      ...task.originSessionId ? { sessionId: task.originSessionId } : {},
      ...workbenchUrl ? { workbenchUrl } : {},
      ...hasQuestion ? { hasPendingQuestion: true } : {},
      ...pendingCount > 0 ? { pendingCount } : {},
      ...task.updatedAt ? { updatedAt: task.updatedAt } : {},
    }
    deskByKey.set(key, desk)
    deskByJobId.set(task.jobId, key)
    if (ownerZoneId) {
      if (classified === 'attention') bump(zoneAttentionMap, ownerZoneId)
      else bump(zoneActiveMap, ownerZoneId)
      if (!zoneLatestWorkerSummary.has(ownerZoneId) && task.title) zoneLatestWorkerSummary.set(ownerZoneId, task.title)
    } else if (isAlice) {
      if (classified === 'attention') aliceAttentionCount += 1
      else aliceActiveCount += 1
    }
  }

  // Count orphan approvals (approvals whose job isn't in deskByJobId) toward their owner zone / Alice.
  for (const approval of approvals) {
    const jobKey = approval.sourceJobId || approval.jobId
    if (jobKey && deskByJobId.has(jobKey)) continue
    const ownerZoneId = resolveOwnerZone(undefined, approval.originSessionId, undefined)
    if (ownerZoneId) bump(zoneAttentionMap, ownerZoneId)
    else if (approval.originSessionId === aliceSessionId) aliceAttentionCount += 1
  }

  // Sort temp pool: attention -> working -> queued, then pending questions first, then updatedAt desc, then id asc.
  const STATE_RANK: Record<TempDeskState, number> = { attention: 0, working: 1, queued: 2 }
  const allDesks = [...deskByKey.values()].sort((a, b) => {
    const rankDiff = STATE_RANK[a.state] - STATE_RANK[b.state]
    if (rankDiff !== 0) return rankDiff
    const qDiff = Number(Boolean(b.hasPendingQuestion)) - Number(Boolean(a.hasPendingQuestion))
    if (qDiff !== 0) return qDiff
    const pDiff = (b.pendingCount ?? 0) - (a.pendingCount ?? 0)
    if (pDiff !== 0) return pDiff
    const tDiff = (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
    if (tDiff !== 0) return tDiff
    return a.id.localeCompare(b.id)
  })
  const tempPool = allDesks.slice(0, MAX_TEMP_DESKS)
  const overflowCount = Math.max(0, allDesks.length - MAX_TEMP_DESKS)

  // Assemble finalized L1 project zones.
  const projectZones: OfficeProjectZone[] = rawZones.map(raw => {
    const assistants: OfficeAssistant[] = []
    if (raw.superagent?.companionRoleId || raw.superagent?.companionSessionId) {
      const compSession = raw.superagent.companionSessionId
      assistants.push({
        id: `${raw.id}-companion`,
        name: raw.superagent.companionRoleId || 'Companion',
        kind: 'companion',
        ...compSession ? { sessionId: compSession } : {},
        state: isRunning(compSession) ? 'working' : 'idle',
      })
    }
    for (const child of raw.childNodes) {
      const childMember = matchSuperagentForNode(child)
      const childSession = child.sessionId || (childMember ? sessionOf(childMember) : undefined)
      assistants.push({
        id: child.id,
        name: child.name || childMember?.name || child.id,
        kind: 'child',
        ...childSession ? { sessionId: childSession } : {},
        state: isRunning(childSession) ? 'working' : 'idle',
        ...child.currentFocus || child.summary ? { summary: child.currentFocus || child.summary } : {},
      })
    }

    const activeCount = zoneActiveMap.get(raw.id) ?? 0
    const attentionCount = zoneAttentionMap.get(raw.id) ?? 0
    const completedCount = zoneCompletedMap.get(raw.id) ?? 0
    const pmRunning = isRunning(raw.sessionId)
    const assistantWorking = assistants.some(a => a.state === 'working')

    const pmState: ZonePmState = attentionCount > 0
      ? 'attention'
      : pmRunning || activeCount > 0 || assistantWorking
        ? 'working'
        : completedCount > 0
          ? 'done'
          : 'idle'

    const heatScore = activeCount + attentionCount * 2 + (pmRunning ? 1 : 0) + (assistantWorking ? 1 : 0)
    const heat: 0 | 1 | 2 | 3 = heatScore <= 0 ? 0 : heatScore === 1 ? 1 : heatScore <= 3 ? 2 : 3

    const team = matchTeamForZone(teams, raw.superagent?.id, raw.sessionId)
    const latestSummary = raw.summary || zoneLatestWorkerSummary.get(raw.id)

    return {
      id: raw.id,
      name: raw.name,
      ...raw.cwd ? { cwd: raw.cwd } : {},
      cwdBasename: raw.cwdBasename,
      ...raw.sessionId ? { sessionId: raw.sessionId } : {},
      ...raw.superagent?.id ? { superagentId: raw.superagent.id } : {},
      pmState,
      assistants,
      ...team ? { teamId: team.id, teamName: team.name } : {},
      activeCount,
      attentionCount,
      completedCount,
      heat,
      ...latestSummary ? { latestSummary } : {},
    }
  })

  // L0 command deck (Bob + Alice + Sources + Dispatch Links).
  const hasSystemProblem = Boolean(
    state?.setup?.problem
    || state?.setup?.feishuProblem
    || state?.health?.runtime?.state === 'error',
  )
  const bobState: AgentActivityState = hasSystemProblem
    ? 'attention'
    : isRunning(state?.masterId)
      ? 'working'
      : 'idle'

  const aliceHealthError = state?.health?.assessment?.state === 'error' || state?.health?.relay?.state === 'error'
  const totalZoneActive = projectZones.reduce((sum, z) => sum + z.activeCount, 0)
  const aliceState: AgentActivityState = aliceAttentionCount > 0 || aliceHealthError
    ? 'attention'
    : isRunning(aliceSessionId) || aliceActiveCount > 0
      ? 'working'
      : 'idle'

  const bob: OfficeCommandMember = {
    id: 'bob',
    name: 'Bob',
    ...state?.masterId ? { sessionId: state.masterId } : {},
    state: bobState,
    activeCount: bobState === 'working' ? 1 : 0,
    attentionCount: hasSystemProblem ? 1 : 0,
  }

  const alice: OfficeCommandMember = {
    id: 'alice',
    name: aliceMember?.name || 'Alice',
    sessionId: aliceSessionId,
    state: aliceState,
    activeCount: aliceActiveCount + totalZoneActive,
    attentionCount: aliceAttentionCount,
  }

  const links: OfficeCommandLink[] = [
    {
      id: 'bob-alice',
      from: 'bob',
      to: 'alice',
      kind: 'collab',
      active: bob.state === 'working' || alice.state === 'working',
      attention: bob.state === 'attention' || alice.state === 'attention',
    },
    ...projectZones.map(zone => ({
      id: `alice-${zone.id}`,
      from: 'alice' as const,
      to: zone.id,
      kind: 'dispatch' as const,
      active: zone.pmState === 'working' || zone.activeCount > 0,
      attention: zone.pmState === 'attention' || zone.attentionCount > 0,
    })),
  ]

  const commandDeck: OfficeCommandDeck = {
    bob,
    alice,
    sources: resolveSources(state),
    links,
    paused: Boolean(state?.paused),
  }

  // Attention items queue (sorted by urgency, capped at 8).
  const allAttentionItems: OfficeAttentionItem[] = []
  const seenAttentionJobs = new Set<string>()
  const seenAttentionIds = new Set<string>()

  for (const approval of approvals) {
    const jobId = approval.sourceJobId || approval.jobId
    const id = `approval:${approval.requestId}`
    if (seenAttentionIds.has(id)) continue
    seenAttentionIds.add(id)
    if (jobId) seenAttentionJobs.add(jobId)
    const ownerZoneId = resolveOwnerZone(undefined, approval.originSessionId, undefined)
    const linkedDesk = jobId && deskByJobId.has(jobId) ? deskByKey.get(deskByJobId.get(jobId)!) : undefined
    allAttentionItems.push({
      id,
      title: approval.title || approval.toolTitle || approval.question || approval.requestId,
      kind: approval.kind === 'question' ? 'question' : 'approval',
      severity: 'warning',
      ...ownerZoneId ? { sourceLabel: zoneNameById.get(ownerZoneId), zoneId: ownerZoneId } : {},
      ...linkedDesk?.ticketId ? { ticketId: linkedDesk.ticketId } : {},
      ...jobId ? { jobId } : {},
      ...approval.originSessionId ? { sessionId: approval.originSessionId } : {},
      ...safeWorkbenchUrl(state?.a2aWorkbenchUrl, jobId) ? { workbenchUrl: safeWorkbenchUrl(state?.a2aWorkbenchUrl, jobId) } : {},
    })
  }

  for (const desk of allDesks) {
    if (desk.state !== 'attention') continue
    if (desk.jobId && seenAttentionJobs.has(desk.jobId)) continue
    const id = `desk:${desk.id}`
    if (seenAttentionIds.has(id)) continue
    seenAttentionIds.add(id)
    const stageLower = desk.stage.toLowerCase()
    const kind: OfficeAttentionItem['kind'] = desk.hasPendingQuestion
      ? 'question'
      : (desk.pendingCount ?? 0) > 0 || stageLower === 'answer' || stageLower === 'review' || stageLower === 'waiting_for_user'
        ? 'approval'
        : stageLower === 'failed' || stageLower === 'delivery'
          ? 'failed'
          : 'blocked'
    allAttentionItems.push({
      id,
      title: desk.title,
      kind,
      severity: kind === 'failed' ? 'danger' : 'warning',
      ...desk.ownerName ? { sourceLabel: desk.ownerName } : {},
      ...desk.ownerZoneId ? { zoneId: desk.ownerZoneId } : {},
      ...desk.ticketId ? { ticketId: desk.ticketId } : {},
      ...desk.jobId ? { jobId: desk.jobId } : {},
      ...desk.sessionId ? { sessionId: desk.sessionId } : {},
      ...desk.workbenchUrl ? { workbenchUrl: desk.workbenchUrl } : {},
    })
  }

  if (state?.setup?.problem) {
    allAttentionItems.push({
      id: 'sys:setup',
      title: state.setup.problem.code,
      kind: 'system',
      severity: 'danger',
      sourceLabel: 'Setup',
      ...state.masterId ? { sessionId: state.masterId } : {},
    })
  }
  if (state?.setup?.feishuProblem) {
    allAttentionItems.push({
      id: 'sys:feishu',
      title: state.setup.feishuProblem.code,
      kind: 'system',
      severity: 'danger',
      sourceLabel: 'Feishu',
      ...state.masterId ? { sessionId: state.masterId } : {},
    })
  }
  if (state?.paused) {
    allAttentionItems.push({
      id: 'sys:paused',
      title: 'paused',
      kind: 'system',
      severity: 'warning',
      sourceLabel: 'System',
    })
  }
  for (const [name, entry] of Object.entries(state?.health ?? {})) {
    if (!name.startsWith('sync:') && entry?.state === 'error') {
      allAttentionItems.push({
        id: `sys:health:${name}`,
        title: entry.detail || name,
        kind: 'system',
        severity: 'danger',
        sourceLabel: name,
        ...state?.masterId ? { sessionId: state.masterId } : {},
      })
    }
  }

  const KIND_RANK: Record<OfficeAttentionItem['kind'], number> = {
    question: 0, approval: 1, failed: 2, blocked: 3, system: 4,
  }
  allAttentionItems.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind])

  // Aggregate top-level KPI metrics: activeDesks counts strictly `working` seats (alerts live in attentionCount).
  const busyZoneMembers = projectZones.reduce(
    (sum, zone) => sum + (zone.pmState === 'working' ? 1 : 0) + zone.assistants.filter(a => a.state === 'working').length,
    0,
  )
  const activeTempWorkers = allDesks.filter(desk => desk.state === 'working').length
  const activeDesks = busyZoneMembers + activeTempWorkers

  const metrics: OfficeMetrics = {
    activeDesks,
    projectCount: projectZones.length,
    attentionCount: allAttentionItems.length,
    completedCount: completedKeys.size,
    attentionItems: allAttentionItems.slice(0, MAX_ATTENTION_ITEMS),
  }

  return {
    commandDeck,
    projectZones,
    tempPool,
    overflowCount,
    metrics,
  }
}

/**
 * Computes compact, collision-free SVG viewBox dimensions and isometric anchors for any number of project zones and temp desks.
 */
export function computeOfficeLayout(model: OfficeModel): OfficeLayout {
  const zoneCount = model.projectZones.length
  const deskCount = model.tempPool.length
  const cols = zoneCount <= 4 ? Math.max(1, Math.min(2, zoneCount || 2)) : 3
  const zoneRows = Math.max(1, Math.ceil(zoneCount / cols))

  const zoneSize = { w: 112, d: 68, h: 14 }
  const colPitch = 232
  const rowPitch = 148
  const sideMargin = 132

  const gridWidth = cols * colPitch
  const width = Math.max(660, gridWidth + sideMargin * 2 - 40)
  const centerX = round1(width / 2)

  // L0 Command Deck at top center with extra headroom above top vertex for the floating title pill.
  const deck = { cx: centerX, cy: 124, w: 150, d: 78, h: 16 }
  const bob = { x: round1(centerX - 44), y: round1(deck.cy + 8) }
  const alice = { x: round1(centerX + 44), y: round1(deck.cy + 8) }
  const sources: Record<'feishu' | 'github', Point2D> = {
    feishu: { x: round1(centerX - 156), y: round1(deck.cy - 22) },
    github: { x: round1(centerX + 156), y: round1(deck.cy - 22) },
  }

  // L1 Project Zones in balanced centered rows below L0.
  const zoneStartY = 278
  const zones: PlacedAnchor[] = []
  const zoneMap: Record<string, Point2D> = {}

  for (let index = 0; index < zoneCount; index++) {
    const row = Math.floor(index / cols)
    const col = index % cols
    const rowItems = Math.min(cols, zoneCount - row * cols)
    const rowSpan = (rowItems - 1) * colPitch
    const cx = round1(centerX - rowSpan / 2 + col * colPitch)
    const cy = round1(zoneStartY + row * rowPitch)
    const id = model.projectZones[index]!.id
    zones.push({ id, cx, cy })
    zoneMap[id] = { x: cx, y: cy }
  }

  // Tier 3: Elastic Temp Worker Pool below the project zones.
  const poolTopY = zoneCount > 0 ? zoneStartY + (zoneRows - 1) * rowPitch + 106 : zoneStartY + 86
  const deskCols = cols >= 3 ? 6 : 4
  const deskPitchX = cols >= 3 ? 114 : 126
  const deskPitchY = 82
  const deskRows = deskCount > 0 ? Math.ceil(deskCount / deskCols) : 1
  const poolHeight = 56 + deskRows * deskPitchY + 18
  const poolMarginX = 44
  const poolFrame = {
    x: poolMarginX,
    y: poolTopY,
    width: width - poolMarginX * 2,
    height: poolHeight,
  }

  const deskSize = { w: 42, d: 30, h: 8 }
  const desks: PlacedAnchor[] = []
  const deskStartY = poolTopY + 58

  for (let index = 0; index < deskCount; index++) {
    const row = Math.floor(index / deskCols)
    const col = index % deskCols
    const rowItems = Math.min(deskCols, deskCount - row * deskCols)
    const rowSpan = (rowItems - 1) * deskPitchX
    const cx = round1(centerX - rowSpan / 2 + col * deskPitchX)
    const cy = round1(deskStartY + row * deskPitchY)
    desks.push({ id: model.tempPool[index]!.id, cx, cy })
  }

  const height = round1(poolTopY + poolHeight + 28)

  return {
    width,
    height,
    deck,
    bob,
    alice,
    sources,
    zoneSize,
    zones,
    zoneMap,
    poolFrame,
    deskSize,
    desks,
  }
}
