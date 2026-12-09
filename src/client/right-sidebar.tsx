/** Compact Muse-inspired conversation inspector: delegated tasks, live status, and read-only memory. */
import { useEffect, useId, useMemo, useState } from 'react'
import type { MemberStatusRow, RosterWorkerRow, SuperagentRow } from '../app/views/teams.ts'
import type { WorkbenchTaskDetail, WorkbenchTaskSummary } from '../app/workbench-client.ts'
import { usePoll } from './api.ts'
import { Dot, Icon, Tag } from './controls.tsx'
import { PendingRequestCard } from './pending-request-card.tsx'
import type { Presence } from './presence.ts'
import { usePanel } from './provider.tsx'
import sidebarCss from './right-sidebar.css?raw'

/** One delegated ticket summarized for either conversation surface. */
export interface SidebarTask {
  id: string
  summary: string
  title?: string
  stage: string
  /** `ticket` (default) opens a Ticket detail; `team_task` is a team chore with no Ticket behind it. */
  kind?: 'ticket' | 'team_task'
  executor?: 'dsh' | 'a2a'
  targetId?: string
  jobId?: string
  status?: string
  workbenchUrl?: string
  /** A governance approval the remote job waits on. */
  pendingApprovalId?: string
  /** Open process requests the remote job reported. */
  pendingRequestCount?: number
  /** At least one open request is a `question`, which only a person may answer. */
  hasPendingQuestion?: boolean
  /** The latest delivery review verdict on the delegated Ticket. */
  reviewVerdict?: 'accepted' | 'changes_requested' | 'stopped'
  /** A2A lineage hints carried by the team mandate. */
  caseId?: string
  roleId?: string
  cwd?: string
  /** Stage 1 read-only sandbox, when the delegation ran under one. */
  sandboxMode?: 'read-only'
  /** Stage 1 atomic task template id, when the delegation named one. */
  atomicTaskId?: string
  /** The gate verdict of the atomic task receipt the worker reported; absent when it reported none. */
  atomicTaskOk?: boolean
  /** Local ticket detail link, when the caller has one. */
  href?: string
  updatedAt?: string
}

/** What the inspector knows about the conversation it sits beside. */
export type ConversationSidebarMode =
  | { kind: 'group'; teamId: string; teamName: string; ownerId?: string; ownerName?: string;
      members: SuperagentRow[]; statuses: MemberStatusRow[]; tasks?: SidebarTask[];
      outcomes?: SidebarTask[]; closed?: boolean; paused?: boolean }
  | { kind: 'specialist'; member: SuperagentRow; presence?: Presence; tasks?: SidebarTask[]; outcomes?: SidebarTask[] }

export interface ConversationRightSidebarProps {
  mode: ConversationSidebarMode
  /** Defaults to true. When provided the caller can also drive the rail from outside. */
  open?: boolean
  onToggle?: (open: boolean) => void
  onClose?: () => void
  onOpenManage?: () => void
  onOpenTicket?: (id: string) => void
  onOpenDirect?: (member: SuperagentRow) => void
  onOpenGroupChat?: (teamId: string) => void
  /** A2A gateway base from the host's real state view, preferred over legacy window globals for Workbench links. */
  gatewayUrl?: string
  /** Live A2A tasks read straight from the Workbench, rendered above the delegated ticket rows. */
  a2aTasks?: WorkbenchTaskSummary[]
  /** Refresh the live A2A rows after an approval was answered from the inline job detail. */
  onA2AReload?: () => void
  className?: string
}

/** Map live delegation rows from `GET superagents` into the inspector's task and outcome rows. */
function workerSidebarTasks(workers: readonly RosterWorkerRow[] | undefined, outcomes: boolean): SidebarTask[] {
  return (workers ?? []).filter(worker => !worker.archived && (outcomes
    ? ['ended', 'done', 'merged', 'closed', 'dropped', 'failed'].includes(worker.stage)
    : !['ended', 'done', 'merged', 'closed', 'dropped', 'failed'].includes(worker.stage)))
    .map(worker => ({ id: worker.ticketId, summary: worker.summary, title: worker.title, stage: worker.stage,
      executor: worker.executor, ...worker.targetId ? { targetId: worker.targetId } : {},
      ...worker.jobId ? { jobId: worker.jobId } : {}, ...worker.workbenchUrl ? { workbenchUrl: worker.workbenchUrl } : {},
      ...worker.pendingApprovalId ? { pendingApprovalId: worker.pendingApprovalId } : {},
      ...worker.pendingRequestCount ? { pendingRequestCount: worker.pendingRequestCount } : {},
      ...worker.hasPendingQuestion ? { hasPendingQuestion: true } : {},
      ...worker.reviewVerdict ? { reviewVerdict: worker.reviewVerdict } : {},
      ...worker.caseId ? { caseId: worker.caseId } : {}, ...worker.roleId ? { roleId: worker.roleId } : {},
      ...worker.cwd ? { cwd: worker.cwd } : {}, ...worker.sandboxMode ? { sandboxMode: worker.sandboxMode } : {},
      ...worker.atomicTaskId ? { atomicTaskId: worker.atomicTaskId } : {},
      ...typeof worker.atomicTaskOk === 'boolean' ? { atomicTaskOk: worker.atomicTaskOk } : {},
      updatedAt: worker.updatedAt }))
}
/** Active delegated tickets for a specialist or group, straight from the host's roster view. */
export const liveSidebarTasks = (workers: readonly RosterWorkerRow[] | undefined): SidebarTask[] => workerSidebarTasks(workers, false)
/** Recently finished delegated tickets, for the memory tab's outcome digest. */
export const liveSidebarOutcomes = (workers: readonly RosterWorkerRow[] | undefined): SidebarTask[] => workerSidebarTasks(workers, true)

/** Read-only subset of `ProfileView` used by the memory tab. */
interface ProfileBrief {
  id: string
  name: string
  directory: string
  agentsMd: { path: string; content: string; mtime: number } | null
  skills: readonly unknown[]
}

type T = ReturnType<typeof usePanel>['t']
type Lamp = 'idle' | 'done' | 'warning' | 'error' | 'ongoing'
type TabKey = 'tasks' | 'status' | 'memory'

/** Build the gateway workbench link for a remote job. Only an http(s) gateway base makes a usable link. */
export function a2aWorkbenchUrl(gatewayUrl: string | undefined, jobId: string | undefined): string | undefined {
  if (!gatewayUrl?.trim() || !jobId?.trim()) return undefined
  let url: URL
  try { url = new URL(gatewayUrl) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  return `${gatewayUrl.replace(/\/+$/, '')}/workbench?job=${encodeURIComponent(jobId)}`
}
/**
 * A ticket row's Workbench link: the delegation's own URL first, then the host's configured gateway. A row without a job
 * id or a configured gateway has no usable link, matching the server's `a2aWorkbenchUrl` (never a hardcoded loopback).
 */
export function ticketWorkbenchUrl(delegation: { workbenchUrl?: string; jobId?: string } | undefined,
  gatewayUrl?: string): string | undefined {
  if (!delegation) return undefined
  return delegation.workbenchUrl ?? a2aWorkbenchUrl(gatewayUrl ?? configuredGateway(), delegation.jobId)
}

/** Gateway base advertised by the host deployment, when one was configured. */
function configuredGateway(): string | undefined {
  const scope = globalThis as typeof globalThis & { DSH_A2A_GATEWAY_URL?: string; __DSH_A2A_GATEWAY_URL__?: string }
  return scope.DSH_A2A_GATEWAY_URL || scope.__DSH_A2A_GATEWAY_URL__ || undefined
}

function stageLabel(t: T, stage: string): string {
  switch (stage) {
    case 'answer': return t('stage.answer')
    case 'review': return t('stage.review')
    case 'blocked': return t('stage.blocked')
    case 'failed': return t('stage.failed')
    case 'delivery': return t('stage.delivery')
    case 'queued': return t('stage.queued')
    case 'working': return t('stage.working')
    case 'idle': return t('stage.idle')
    case 'ended': case 'done': case 'merged': case 'closed': case 'dropped': return t('ticket.ended')
    default: return stage || t('none')
  }
}

function stageLamp(stage: string): Lamp {
  if (stage === 'ended' || stage === 'done' || stage === 'merged' || stage === 'closed' || stage === 'dropped') return 'done'
  if (stage === 'failed' || stage === 'blocked') return 'error'
  if (stage === 'working') return 'ongoing'
  if (stage === 'queued' || stage === 'review' || stage === 'answer' || stage === 'delivery') return 'warning'
  return 'idle'
}

function memberStatus(t: T, row: MemberStatusRow | undefined): { lamp: Lamp; text: string } {
  const state = row?.state ?? 'idle'
  const stateText = state === 'working' ? t('chatStatus.working') : state === 'queued' ? t('chatStatus.queued') : t('chatStatus.idle')
  const text = row?.queued ? `${stateText} · ${t('chatQueued', { count: row.queued })}` : stateText
  return { lamp: state === 'working' ? 'ongoing' : state === 'queued' ? 'warning' : 'idle', text }
}

function presenceStatus(t: T, presence: Presence | undefined): { lamp: Lamp; text: string } {
  switch (presence) {
    case 'request': return { lamp: 'warning', text: t('rosterStatus.request') }
    case 'working': return { lamp: 'ongoing', text: t('rosterStatus.working') }
    case 'done': return { lamp: 'done', text: t('rosterStatus.done') }
    default: return { lamp: 'idle', text: t('rosterStatus.idle') }
  }
}

/** The final path segment, so a long working directory never overflows the 320px rail. */
function lastSegment(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.split('/').pop() || trimmed
}
/** Compact ticket rows with signal badges, a detail action, and, for remote work, a workbench link. */
function TaskRows({ tasks, onOpenTicket, compact, gatewayUrl }: { tasks: readonly SidebarTask[]; onOpenTicket?: (id: string) => void;
  compact?: boolean; gatewayUrl?: string }) {
  const { t } = usePanel()
  return <ul className={compact ? 'dt-rsb-tasks dt-rsb-tasks-compact' : 'dt-rsb-tasks'}>
    {tasks.map(task => {
      const label = stageLabel(t, task.stage)
      const workbench = ticketWorkbenchUrl(task, gatewayUrl)
      const verdictTone = task.reviewVerdict === 'accepted' ? 'success' : task.reviewVerdict === 'stopped' ? 'danger' : 'warning'
      return <li key={task.id} className="dt-rsb-task" data-stage={task.stage}>
        <div className="dt-rsb-task-top">
          <Dot state={stageLamp(task.stage)} label={label} />
          <span className="dt-rsb-task-summary" title={task.title ?? task.summary}>{task.summary}</span>
        </div>
        <div className="dt-rsb-task-meta">
          <span className="dt-rsb-stage">{label}</span>
          {task.status ? <span className="dt-rsb-meta-item">{task.status}</span> : null}
          {task.executor === 'a2a' ? <span className="dt-rsb-meta-item">{t('a2aDelegationLabel')}</span> : null}
          {task.hasPendingQuestion ? <span className="dt-rsb-meta-item">
            <Tag tone="warning">{t('sidebarPendingQuestion')}</Tag>
          </span> : task.pendingApprovalId || (task.pendingRequestCount ?? 0) > 0 ? <span className="dt-rsb-meta-item">
            <Tag tone="warning" title={task.pendingApprovalId}>{t('sidebarPendingApproval')}</Tag>
          </span> : null}
          {task.reviewVerdict ? <span className="dt-rsb-meta-item">
            <Tag tone={verdictTone}>{t(`reviewVerdict.${task.reviewVerdict}`)}</Tag>
          </span> : null}
          {task.targetId ? <span className="dt-rsb-meta-item">
            <span className="dt-rsb-meta-label">{t('sidebarTarget')}</span><span className="dt-rsb-meta-value" title={task.targetId}>{task.targetId}</span>
          </span> : null}
          {task.jobId ? <span className="dt-rsb-meta-item">
            <span className="dt-rsb-meta-label">{t('sidebarJob')}</span><span className="dt-rsb-meta-value" title={task.jobId}>{task.jobId}</span>
          </span> : null}
          {task.roleId ? <span className="dt-rsb-meta-item">
            <span className="dt-rsb-meta-label">{t('sidebarRole')}</span><span className="dt-rsb-meta-value" title={task.roleId}>{task.roleId}</span>
          </span> : null}
          {task.caseId ? <span className="dt-rsb-meta-item">
            <span className="dt-rsb-meta-label">{t('sidebarCase')}</span><span className="dt-rsb-meta-value" title={task.caseId}>{task.caseId}</span>
          </span> : null}
          {task.cwd ? <span className="dt-rsb-meta-item">
            <span className="dt-rsb-meta-label">{t('sidebarCwd')}</span><span className="dt-rsb-meta-value" title={task.cwd}>{lastSegment(task.cwd)}</span>
          </span> : null}
          {task.sandboxMode ? <span className="dt-rsb-meta-item">
            <Tag tone="neutral" title={t('atomicSandboxReadOnly')}>{t('atomicSandboxBadge')}</Tag>
          </span> : null}
          {task.atomicTaskId ? <span className="dt-rsb-meta-item">
            <span className="dt-rsb-meta-label">{t('atomicTaskLabel')}</span><span className="dt-rsb-meta-value" title={task.atomicTaskId}>{task.atomicTaskId}</span>
          </span> : null}
          {typeof task.atomicTaskOk === 'boolean' ? <span className="dt-rsb-meta-item">
            <Tag tone={task.atomicTaskOk ? 'success' : 'danger'}>{task.atomicTaskOk ? t('atomicGatePass') : t('atomicGateFail')}</Tag>
          </span> : null}
        </div>
        <div className="dt-rsb-task-actions">
          {workbench ? <a className="dt-rsb-action" href={workbench} target="_blank" rel="noopener noreferrer"
            title={t('a2aOpenWorkbench')}>{t('a2aOpenWorkbench')}</a>
            : task.executor === 'a2a' ? <span className="dt-rsb-unavailable">{t('a2aTaskLinkUnavailable')}</span> : null}
          {task.kind !== 'team_task' && (onOpenTicket ? <button type="button" className="dt-rsb-action" onClick={() => onOpenTicket(task.id)}>
            {t('sidebarOpenTicket')}
          </button> : task.href ? <a className="dt-rsb-action" href={task.href}>{t('sidebarOpenTicket')}</a> : null)}
        </div>
      </li>
    })}
  </ul>
}

/** Whether the Workbench reported this task as read-only. Only facts it actually sent are read; no field is invented. */
function readOnlyTask(task: WorkbenchTaskSummary): boolean {
  return [task.lifecycleMode, task.roleId, task.targetId]
    .some(value => typeof value === 'string' && /read[-_ ]?only/i.test(value))
}

/**
 * One job in full, read lazily from `GET a2a/tasks/:jobId` when its row is opened: the execution status, the result and its
 * deliverables, the atomic-task receipt with its per-check marks, the gate verdict, and — only when the server already
 * gated it behind a completed, passing execution — the suggested next steps. An open request is answerable right here.
 */
function A2AJobDetail({ jobId, gatewayUrl, onClose, onReload }: { jobId: string; gatewayUrl?: string
  onClose: () => void; onReload?: () => void }) {
  const { t, call } = usePanel()
  const [detail, setDetail] = useState<WorkbenchTaskDetail>()
  const [error, setError] = useState<Error>()
  const [loading, setLoading] = useState(true)
  // Re-reads the task after its pending request was answered, so the card disappears with the server's own verdict.
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let active = true
    setLoading(true)
    setError(undefined)
    setDetail(undefined)
    void call('GET a2a/tasks/:jobId', { jobId }).then(value => {
      if (!active) return
      setDetail(value)
      setLoading(false)
    }).catch((failure: unknown) => {
      if (!active) return
      setError(failure instanceof Error ? failure : new Error(String(failure)))
      setLoading(false)
    })
    return () => { active = false }
  }, [call, jobId, attempt])
  const receipt = detail?.atomicTaskReceipt
  const gate = detail?.atomicTaskGate
  const artifacts = detail?.artifactLinks ?? detail?.resultArtifacts ?? []
  // The whole gate, both halves: the server already keeps the list empty for anything but a completed, passing execution,
  // and this re-checks the execution status and the receipt beside it so a hand-written payload cannot offer a step either.
  const steps = detail?.executionStatus === 'completed' && receipt?.ok === true ? (detail.suggestedNextSteps ?? []) : []
  const workbench = a2aWorkbenchUrl(gatewayUrl ?? configuredGateway(), jobId)
  return <section className="dt-rsb-a2a-detail" aria-label={t('a2aJobDetail')}>
    <header className="dt-rsb-a2a-detail-head">
      <strong className="dt-rsb-a2a-detail-title">{t('a2aJobDetail')}</strong>
      <span className="dt-rsb-mono" title={jobId}>{jobId}</span>
      <span className="dt-rsb-a2a-detail-actions">
        {workbench ? <a className="dt-rsb-action" href={workbench} target="_blank" rel="noopener noreferrer">{t('a2aOpenWorkbench')}</a> : null}
        <button type="button" className="dt-rsb-action" onClick={onClose}>{t('a2aCloseJobDetail')}</button>
      </span>
    </header>
    {loading ? <p className="dt-rsb-hint">{t('a2aJobDetailLoading')}</p> : null}
    {error ? <p className="dt-rsb-error dt-error" role="alert">{t('a2aJobDetailError')} {error.message}</p> : null}
    {detail ? <div className="dt-rsb-a2a-detail-body">
      <div className="dt-rsb-kv">
        <span className="dt-rsb-kv-label">{t('a2aStatusLabel')}</span>
        <span className="dt-rsb-kv-value">{detail.executionStatus ?? t('none')}</span>
      </div>
      {detail.resultSummary ? <p className="dt-rsb-a2a-summary">{detail.resultSummary}</p> : null}
      {artifacts.length ? <section className="dt-rsb-section">
        <h4 className="dt-rsb-section-title">{t('a2aResultArtifacts')}</h4>
        <ul className="dt-rsb-a2a-list">
          {artifacts.map((artifact, index) => <li key={artifact.url ?? artifact.path ?? index} className="dt-rsb-a2a-line">
            {artifact.url
              ? <a className="dt-rsb-action" href={artifact.url} target="_blank" rel="noopener noreferrer">{artifact.label ?? artifact.url}</a>
              : <span className="dt-rsb-mono" title={artifact.path}>{artifact.path ?? artifact.label}</span>}
          </li>)}
        </ul>
      </section> : null}
      {receipt ? <section className="dt-rsb-section">
        <h4 className="dt-rsb-section-title">{t('a2aReceiptChecks')}</h4>
        <div className="dt-rsb-task-meta">
          <span className="dt-rsb-meta-item"><span className="dt-rsb-meta-label">{t('atomicTaskLabel')}</span>
            <span className="dt-rsb-mono" title={receipt.atomicTaskId}>{receipt.atomicTaskId}</span></span>
          <Tag tone={receipt.ok ? 'success' : 'danger'}>{t(receipt.ok ? 'a2aTaskReceiptPass' : 'a2aTaskReceiptFail')}</Tag>
        </div>
        <ul className="dt-rsb-a2a-checks">
          {receipt.checks.map(check => <li key={check.id} className="dt-rsb-a2a-check" data-ok={check.ok ? 'true' : 'false'}>
            <span className="dt-rsb-a2a-mark" title={t(check.ok ? 'atomicCheckOk' : 'atomicCheckFail')}
              aria-label={t(check.ok ? 'atomicCheckOk' : 'atomicCheckFail')}>{check.ok ? '✓' : '✗'}</span>
            <span className="dt-rsb-mono">{check.id}</span>
            {check.detail ? <span className="dt-rsb-hint">{check.detail}</span> : null}
          </li>)}
        </ul>
      </section> : null}
      {gate ? <section className="dt-rsb-section">
        <h4 className="dt-rsb-section-title">{t('a2aGateVerdict')}</h4>
        <div className="dt-rsb-task-meta">
          {typeof gate.ok === 'boolean'
            ? <Tag tone={gate.ok ? 'success' : 'danger'}>{t(gate.ok ? 'atomicGatePass' : 'atomicGateFail')}</Tag> : null}
          {typeof gate.passed === 'number' && typeof gate.total === 'number'
            ? <span className="dt-rsb-meta-item">{t('atomicChecksSummary', { passed: String(gate.passed), total: String(gate.total) })}</span>
            : null}
        </div>
        {gate.reason ? <p className="dt-rsb-hint">{gate.reason}</p> : null}
      </section> : null}
      {/* The server already keeps this empty unless the execution completed and its receipt passed; an empty list renders nothing. */}
      {steps.length ? <section className="dt-rsb-section">
        <h4 className="dt-rsb-section-title">{t('a2aSuggestedNextSteps')}</h4>
        <ul className="dt-rsb-a2a-list">
          {steps.map(step => <li key={step.taskId} className="dt-rsb-a2a-line">
            <span className="dt-rsb-mono" title={step.taskId}>{step.taskId}</span>
            {step.when ? <span className="dt-rsb-hint">{step.when}</span> : null}
            {step.inputsHint?.length ? <span className="dt-rsb-hint">{step.inputsHint.join(', ')}</span> : null}
          </li>)}
        </ul>
      </section> : null}
      {detail.pendingProcessRequest ? <PendingRequestCard approval={detail.pendingProcessRequest} workbenchBase={gatewayUrl}
        title={detail.title} onResolved={() => { onReload?.(); setAttempt(value => value + 1) }} /> : null}
    </div> : null}
  </section>
}

/**
 * The live A2A tasks above the delegated ticket rows. Each row is one Workbench task: what it is doing, whether it waits on
 * a person, its receipt verdict, and the Workbench link. Opening a row reads that job's detail lazily into the same rail.
 */
function A2ATaskSection({ tasks, gatewayUrl, onReload }: { tasks?: WorkbenchTaskSummary[]; gatewayUrl?: string
  onReload?: () => void }) {
  const { t } = usePanel()
  const [open, setOpen] = useState<string>()
  if (!tasks?.length) return null
  return <section className="dt-rsb-section dt-rsb-a2a">
    <h3 className="dt-rsb-section-title">{t('a2aTasksSection')}<span className="dt-count">{tasks.length}</span>
      <Tag tone="quiet">{t('a2aLive')}</Tag></h3>
    <ul className="dt-rsb-a2a-list">
      {tasks.map(task => {
        const workbench = a2aWorkbenchUrl(gatewayUrl ?? configuredGateway(), task.jobId)
        return <li key={task.jobId} className="dt-rsb-a2a-row">
          <button type="button" className="dt-rsb-a2a-open" aria-expanded={open === task.jobId} title={t('a2aOpenJobDetail')}
            onClick={() => setOpen(current => current === task.jobId ? undefined : task.jobId)}>
            <span className="dt-rsb-a2a-title">{task.title ?? task.resultSummary ?? task.jobId}</span>
          </button>
          <div className="dt-rsb-task-meta">
            {task.executionStatus ? <span className="dt-rsb-stage">{task.executionStatus}</span> : null}
            {(task.pendingProcessRequestCount ?? 0) > 0 ? <Tag tone="warning">{t('a2aTaskNeedsAnswer')}</Tag>
              : task.pendingApprovalId ? <Tag tone="warning" title={task.pendingApprovalId}>{t('a2aTaskPendingApproval')}</Tag> : null}
            {readOnlyTask(task) ? <Tag tone="neutral">{t('a2aTaskReadOnly')}</Tag> : null}
            {task.atomicTaskId ? <span className="dt-rsb-meta-item"><span className="dt-rsb-meta-label">{t('atomicTaskLabel')}</span>
              <span className="dt-rsb-meta-value" title={task.atomicTaskId}>{task.atomicTaskId}</span></span> : null}
            {typeof task.atomicTaskOk === 'boolean' ? <Tag tone={task.atomicTaskOk ? 'success' : 'danger'}>
              {t(task.atomicTaskOk ? 'a2aTaskReceiptPass' : 'a2aTaskReceiptFail')}</Tag> : null}
          </div>
          {workbench ? <div className="dt-rsb-task-actions">
            <a className="dt-rsb-action" href={workbench} target="_blank" rel="noopener noreferrer"
              title={t('a2aOpenWorkbench')}>{t('a2aOpenWorkbench')}</a>
          </div> : null}
          {open === task.jobId ? <A2AJobDetail jobId={task.jobId} gatewayUrl={gatewayUrl} onClose={() => setOpen(undefined)}
            onReload={onReload} /> : null}
        </li>
      })}
    </ul>
  </section>
}

type TaskFilter = 'all' | 'pending' | 'active'
/** Which filter bucket a stage falls into: awaiting a person (a failed Ticket is the most urgent todo), executing, or neither. */
function taskBucket(stage: string): TaskFilter | 'other' {
  if (['answer', 'review', 'blocked', 'failed', 'delivery', 'queued'].includes(stage)) return 'pending'
  if (stage === 'working') return 'active'
  return 'other'
}
function TasksPanel({ tasks, mode, onOpenTicket, gatewayUrl, a2aTasks, onA2AReload }: { tasks?: SidebarTask[]
  mode: ConversationSidebarMode; onOpenTicket?: (id: string) => void; gatewayUrl?: string
  a2aTasks?: WorkbenchTaskSummary[]; onA2AReload?: () => void }) {
  const { t, navigate } = usePanel()
  const [filter, setFilter] = useState<TaskFilter>('all')
  // The live A2A rows sit above the Tickets in both modes, and never replace the panel's own empty states.
  const openAll = mode.kind === 'specialist' && <button type="button" className="dt-rsb-open-all"
    onClick={() => navigate({ page: 'execution', query: { superagent: mode.member.id } })}>{t('sidebarOpenAllTickets')}</button>
  const shown = tasks?.length ? (filter === 'all' ? tasks : tasks.filter(task => taskBucket(task.stage) === filter)) : []
  return <div className="dt-rsb-tasks-wrap">
    <A2ATaskSection tasks={a2aTasks} gatewayUrl={gatewayUrl} onReload={onA2AReload} />
    {!tasks?.length ? <div className="dt-rsb-empty-block">
      <p className="dt-rsb-empty">{t('sidebarTasksEmpty')}</p>
      <p className="dt-rsb-hint">{t('sidebarTasksHint')}</p>
      {openAll}
    </div> : <>
      {tasks.length > 1 && <div className="dt-rsb-filter" role="group" aria-label={t('sidebarFilterLabel')}>
        {(['all', 'pending', 'active'] as const).map(key => <button key={key} type="button" className="dt-rsb-filter-btn"
          aria-pressed={filter === key} data-active={filter === key ? 'true' : undefined}
          onClick={() => setFilter(key)}>{t(`sidebarFilter.${key}`)}</button>)}
      </div>}
      {shown.length ? <TaskRows tasks={shown} onOpenTicket={onOpenTicket} gatewayUrl={gatewayUrl} />
        : <p className="dt-rsb-empty">{t('sidebarFilterEmpty')}</p>}
      {openAll}
    </>}
  </div>
}

function GroupStatus({ mode, onOpenDirect, onOpenManage, onOpenGroupChat }: {
  mode: Extract<ConversationSidebarMode, { kind: 'group' }>; onOpenDirect?: (member: SuperagentRow) => void
  onOpenManage?: () => void; onOpenGroupChat?: (teamId: string) => void
}) {
  const { t } = usePanel()
  const bots = mode.members.filter(member => member.role !== 'human')
  return <div className="dt-rsb-status-block">
    <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('sidebarGroupOwner')}</span>
      <span className="dt-rsb-kv-value">{mode.ownerName ?? mode.ownerId ?? t('none')}</span>
    </div>
    <section className="dt-rsb-section">
      <h3 className="dt-rsb-section-title">{t('teamMembers')}</h3>
      {bots.length ? <ul className="dt-rsb-members">
        {bots.map(member => {
          const status = memberStatus(t, mode.statuses.find(item => item.id === member.id))
          return <li key={member.id} className="dt-rsb-member" data-state={status.lamp}>
            <Dot state={status.lamp} label={status.text} />
            <button type="button" className="dt-rsb-member-name" disabled={!onOpenDirect}
              title={member.name} onClick={() => onOpenDirect?.(member)}>{member.name}</button>
            <span className="dt-rsb-member-status">{status.text}</span>
          </li>
        })}
      </ul> : <p className="dt-rsb-empty">{t('none')}</p>}
    </section>
    <section className="dt-rsb-section">
      <h3 className="dt-rsb-section-title">{t('sidebarGroupControls')}</h3>
      <div className="dt-rsb-actions">
        <button type="button" className="dt-rsb-action" disabled={!onOpenManage} onClick={() => onOpenManage?.()}>
          {t('sidebarOpenManage')}
        </button>
        <button type="button" className="dt-rsb-action" disabled={!onOpenGroupChat}
          onClick={() => onOpenGroupChat?.(mode.teamId)}>{t('groupOpenChat')}</button>
      </div>
      {mode.paused || mode.closed ? <div className="dt-rsb-notes">
        {mode.paused ? <span className="dt-rsb-note">{t('chatPaused')}</span> : null}
        {mode.closed ? <span className="dt-rsb-note">{t('teamClosed')}</span> : null}
      </div> : null}
    </section>
  </div>
}

function SpecialistStatus({ mode, onOpenDirect }: {
  mode: Extract<ConversationSidebarMode, { kind: 'specialist' }>; onOpenDirect?: (member: SuperagentRow) => void
}) {
  const { t } = usePanel()
  const { member } = mode
  const presence = presenceStatus(t, mode.presence)
  return <div className="dt-rsb-status-block">
    <div className="dt-rsb-profile-head">
      <strong className="dt-rsb-profile-name" title={member.name}>{member.name}</strong>
      <span className="dt-rsb-profile-state" data-state={presence.lamp}>{presence.text}</span>
    </div>
    <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('sidebarDirectory')}</span>
      <span className="dt-rsb-kv-value dt-rsb-mono">{member.directory ?? t('none')}</span>
    </div>
    {member.acpRoleId ? <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('sidebarAcpRole')}</span>
      <span className="dt-rsb-kv-value dt-rsb-mono">{member.acpRoleId}</span>
    </div> : null}
    <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('sidebarPresence')}</span>
      <span className="dt-rsb-kv-value">{presence.text}</span>
    </div>
    <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('sidebarActive')}</span>
      <span className="dt-rsb-kv-value" data-disabled={member.disabled ? 'true' : undefined}>
        {member.disabled ? t('superagentDisabled') : t('sidebarActive')}
      </span>
    </div>
    <section className="dt-rsb-section">
      <h3 className="dt-rsb-section-title">{t('sidebarCapabilities')}</h3>
      {member.capabilities?.length ? <ul className="dt-rsb-caps">
        {member.capabilities.map(cap => <li key={cap} className="dt-rsb-cap">{cap}</li>)}
      </ul> : <p className="dt-rsb-empty">{t('none')}</p>}
    </section>
    {onOpenDirect ? <div className="dt-rsb-actions">
      <button type="button" className="dt-rsb-action" onClick={() => onOpenDirect(member)}>{t('groupDirectChat')}</button>
    </div> : null}
  </div>
}

/** Read-only handbook and outcome digest; the profile fetch never writes to AGENTS.md. */
function MemoryPanel({ mode, onOpenTicket, gatewayUrl }: { mode: ConversationSidebarMode; onOpenTicket?: (id: string) => void; gatewayUrl?: string }) {
  const { t, call } = usePanel()
  const ids = useMemo(() => mode.kind === 'specialist' ? [mode.member.id]
    : mode.members.filter(member => member.role !== 'human').slice(0, 6).map(member => member.id), [mode])
  const key = ids.join(',')
  const profiles = usePoll<ProfileBrief[]>(async () => key
    ? Promise.all(ids.map(id => call('GET superagents/:id/profile', { id }) as Promise<ProfileBrief>)) : [], [key], 30_000)
  const handbook = (profiles.data ?? []).filter(profile => !!profile.agentsMd?.content?.trim())
  const outcomes = mode.outcomes ?? []
  return <div className="dt-rsb-memory">
    <section className="dt-rsb-section">
      <h3 className="dt-rsb-section-title">{t('sidebarHandbook')}</h3>
      {profiles.error ? <p className="dt-rsb-error dt-error" role="alert"
        title={profiles.error.message}>{t('sidebarHandbookError')} {profiles.error.message}</p> : null}
      {handbook.length ? handbook.map(profile => <article key={profile.id} className="dt-rsb-handbook">
        <div className="dt-rsb-handbook-name" title={profile.name}>{profile.name}</div>
        <pre className="dt-rsb-handbook-text">{profile.agentsMd!.content}</pre>
      </article>) : !profiles.error ? <p className="dt-rsb-empty">{profiles.loading ? t('loading') : t('sidebarHandbookEmpty')}</p> : null}
    </section>
    <section className="dt-rsb-section">
      <h3 className="dt-rsb-section-title">{t('sidebarMemoryDigest')}</h3>
      {outcomes.length ? <TaskRows tasks={outcomes} onOpenTicket={onOpenTicket} compact gatewayUrl={gatewayUrl} />
        : <p className="dt-rsb-empty">{t('sidebarMemoryEmpty')}</p>}
    </section>
  </div>
}

/**
 * Mounted beside both the group and the specialist conversation. The `open` prop is a hint: local toggles respond immediately
 * and still notify the caller, while a changed prop resynchronizes the rail for callers that own the state.
 */
export function ConversationRightSidebar({ mode, open, onToggle, onClose, onOpenManage, onOpenTicket, onOpenDirect,
  onOpenGroupChat, gatewayUrl, a2aTasks, onA2AReload, className }: ConversationRightSidebarProps): JSX.Element {
  const { t } = usePanel()
  const [shown, setShown] = useState(open ?? true)
  const [tab, setTab] = useState<TabKey>('tasks')
  const uid = useId()
  useEffect(() => { setShown(open ?? true) }, [open])

  const changeOpen = (next: boolean) => {
    setShown(next)
    onToggle?.(next)
    if (!next) onClose?.()
  }

  const tabs: readonly { key: TabKey; label: string }[] = [
    { key: 'tasks', label: t('sidebarTab.tasks') },
    { key: 'status', label: t('sidebarTab.status') },
    { key: 'memory', label: t('sidebarTab.memory') },
  ]
  const onTabKeyDown = (event: { key: string; preventDefault: () => void }) => {
    const index = tabs.findIndex(item => item.key === tab)
    let next = index
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else return
    event.preventDefault()
    const target = tabs[next]!.key
    setTab(target)
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => document.getElementById(`${uid}-tab-${target}`)?.focus())
    }
  }

  const tasks = mode.tasks
  return <>
    <style>{sidebarStyles}</style>
    <aside className={shown ? `dt-rsb-root${className ? ` ${className}` : ''}` : `dt-rsb-root dt-rsb-root-closed${className ? ` ${className}` : ''}`}
      aria-label={t('sidebarTitle')}>
      {shown ? <>
        <header className="dt-rsb-header">
          <h2 className="dt-rsb-title">{t('sidebarTitle')}</h2>
          <button type="button" className="dt-rsb-collapse" aria-label={t('sidebarHide')} title={t('sidebarHide')}
            onClick={() => changeOpen(false)}>
            <Icon name="chevron-right" size={14} />
            <span className="dt-rsb-sr">{t('sidebarHide')}</span>
          </button>
        </header>
        <div role="tablist" aria-label={t('sidebarTitle')} className="dt-rsb-tabs" onKeyDown={onTabKeyDown}>
          {tabs.map(item => <button key={item.key} type="button" role="tab" id={`${uid}-tab-${item.key}`}
            aria-controls={`${uid}-panel-${item.key}`} aria-selected={item.key === tab}
            tabIndex={item.key === tab ? 0 : -1} className="dt-rsb-tab"
            onClick={() => setTab(item.key)}>{item.label}</button>)}
        </div>
        <div role="tabpanel" id={`${uid}-panel-${tab}`} aria-labelledby={`${uid}-tab-${tab}`}
          className="dt-rsb-panel" tabIndex={0}>
          {tab === 'tasks' ? <TasksPanel tasks={tasks} mode={mode} onOpenTicket={onOpenTicket} gatewayUrl={gatewayUrl}
            a2aTasks={a2aTasks} onA2AReload={onA2AReload} />
            : tab === 'status' ? mode.kind === 'group'
              ? <GroupStatus mode={mode} onOpenDirect={onOpenDirect} onOpenManage={onOpenManage} onOpenGroupChat={onOpenGroupChat} />
              : <SpecialistStatus mode={mode} onOpenDirect={onOpenDirect} />
            : <MemoryPanel mode={mode} onOpenTicket={onOpenTicket} gatewayUrl={gatewayUrl} />}
        </div>
      </> : <div className="dt-rsb-rail">
        <button type="button" className="dt-rsb-rail-toggle" aria-label={t('sidebarToggle')} title={t('sidebarHide')}
          aria-expanded={false} onClick={() => changeOpen(true)}>
          <Icon name="sidebar" size={16} />
          <span className="dt-rsb-rail-text">{t('sidebarToggle')}</span>
        </button>
      </div>}
    </aside>
  </>
}

/** The literal CSS text injected by the component, exported for hosts that want to preload it. */
export const sidebarStyles: string = sidebarCss
