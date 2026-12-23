/** Compact Muse-inspired conversation inspector: delegated tasks, live status, and read-only memory. */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { RosterWorkerRow, SuperagentRow } from '../app/views/teams.ts'
import type { WorkbenchTaskDetail, WorkbenchTaskSummary } from '../app/workbench-client.ts'
import { workbenchTaskHref } from '../core/workbench-link.ts'
import { usePoll } from './api.ts'
import { notifyA2ALiveChanged, notifyWorkspaceChanged } from './a2a-live.ts'
import { AvatarPickerModal, SuperagentAvatar } from './avatar-picker.tsx'
import { Button, Dot, Icon, Modal, Tag } from './controls.tsx'
import { PendingRequestCard } from './pending-request-card.tsx'
import type { Presence } from './presence.ts'
import { useAction, usePanel } from './provider.tsx'
import { isRootRow, ResidentEditModal, residentSessionId, roleKindLabel, shortSessionId, summarizeToolPolicy } from './resident-form.tsx'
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
      members: SuperagentRow[]; tasks?: SidebarTask[];
      outcomes?: SidebarTask[]; closed?: boolean; paused?: boolean }
  | { kind: 'specialist'; member: SuperagentRow; presence?: Presence; tasks?: SidebarTask[]; outcomes?: SidebarTask[] }

export type SidebarBucketKey = 'attention' | 'active' | 'completed'

export interface SidebarFocusBucket {
  bucket: SidebarBucketKey
  nonce: number
}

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
  /** When updated by the caller, switches to the tasks tab, expands `completed` if targeted, and scrolls that bucket into view. */
  focusBucket?: SidebarFocusBucket
  /** Mounted inside DSH DockKit's resizable right panel, which owns collapse and width. */
  docked?: boolean
  /** Full superagent roster for explicit parent pickers and PM conflict checks in the resident edit modal. */
  members?: readonly SuperagentRow[]
  /** Callback invoked after editing or demoting a resident from the Status tab. */
  onReloadMembers?: () => Promise<void> | void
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
  return workbenchTaskHref(gatewayUrl, jobId)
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
const TERMINAL_TASK_STAGES = new Set(['ended', 'completed', 'done', 'merged', 'closed', 'dropped', 'cancelled', 'canceled'])

/** Three priority buckets for the conversation sidebar task list: attention first, then active, then collapsible completed. */
export interface SidebarTaskBuckets<Item = SidebarTask> {
  attention: Item[]
  active: Item[]
  completed: Item[]
}

/** Attention accent tone for a delegated task: soft danger for failures/blocks, soft warning for pending human action. */
function sidebarAttentionTone(task: SidebarTask): 'danger' | 'warning' | undefined {
  if (task.stage === 'failed' || task.stage === 'blocked') return 'danger'
  if (task.hasPendingQuestion || task.pendingApprovalId || (task.pendingRequestCount ?? 0) > 0
    || task.stage === 'answer' || task.stage === 'review') return 'warning'
  return undefined
}

/** Partition delegated tasks into 3 priority buckets while preserving relative order inside each bucket. */
export function partitionSidebarTasks(tasks: readonly SidebarTask[]): SidebarTaskBuckets<SidebarTask> {
  const attention: SidebarTask[] = []
  const active: SidebarTask[] = []
  const completed: SidebarTask[] = []
  for (const task of tasks) {
    if (sidebarAttentionTone(task)) attention.push(task)
    else if (TERMINAL_TASK_STAGES.has(task.stage)) completed.push(task)
    else active.push(task)
  }
  return { attention, active, completed }
}

/** Attention accent tone for a live Workbench A2A task. */
function a2aAttentionTone(task: WorkbenchTaskSummary): 'danger' | 'warning' | undefined {
  const status = (task.executionStatus ?? '').toLowerCase()
  if (task.dismissed === true && (status === 'failed' || status === 'blocked')) return undefined
  if (status === 'failed' || status === 'blocked') return 'danger'
  if ((task.pendingProcessRequestCount ?? 0) > 0 || task.pendingApprovalId
    || status === 'answer' || status === 'review' || status === 'waiting_for_user') return 'warning'
  return undefined
}

/** Partition live Workbench A2A tasks into the same 3 priority buckets so completed cards never bury failures or live work. */
export function partitionA2ATasks(tasks: readonly WorkbenchTaskSummary[]): SidebarTaskBuckets<WorkbenchTaskSummary> {
  const attention: WorkbenchTaskSummary[] = []
  const active: WorkbenchTaskSummary[] = []
  const completed: WorkbenchTaskSummary[] = []
  for (const task of tasks) {
    const status = (task.executionStatus ?? '').toLowerCase()
    if (task.dismissed === true && (status === 'failed' || status === 'blocked')) completed.push(task)
    else if (a2aAttentionTone(task)) attention.push(task)
    else if (TERMINAL_TASK_STAGES.has(status)) completed.push(task)
    else active.push(task)
  }
  return { attention, active, completed }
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
      const attention = sidebarAttentionTone(task)
      return <li key={task.id} className="dt-rsb-task" data-stage={task.stage} data-attention={attention}>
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
  const { t, call, openSession } = usePanel()
  const [detail, setDetail] = useState<WorkbenchTaskDetail>()
  const [error, setError] = useState<Error>()
  const [loading, setLoading] = useState(true)
  // Re-reads the task after its pending request was answered or retried, so the card stays in sync with the server.
  const [attempt, setAttempt] = useState(0)
  const [retrying, setRetrying] = useState(false)
  const [retryPrompt, setRetryPrompt] = useState('')
  const [retryBusy, setRetryBusy] = useState(false)
  const [retryError, setRetryError] = useState<string>()
  const [cancelBusy, setCancelBusy] = useState(false)
  const [cancelError, setCancelError] = useState<string>()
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
  const status = (detail?.executionStatus ?? '').toLowerCase()
  const isFailedOrBlocked = status === 'failed' || status === 'blocked'
  const isTerminal = TERMINAL_TASK_STAGES.has(status)
  const canCancel = Boolean(detail) && detail?.dismissed !== true && !isTerminal

  const handleRetrySubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const trimmed = retryPrompt.trim()
    if (!trimmed || retryBusy) return
    setRetryBusy(true)
    setRetryError(undefined)
    try {
      const updated = await call('POST a2a/tasks/:jobId/continue', { jobId, body: { prompt: trimmed } })
      setDetail(updated)
      setRetryPrompt('')
      setRetrying(false)
      onReload?.()
      notifyA2ALiveChanged()
      notifyWorkspaceChanged()
      setAttempt(value => value + 1)
    } catch (failure) {
      setRetryError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setRetryBusy(false)
    }
  }

  const handleCancel = async () => {
    if (cancelBusy) return
    setCancelBusy(true)
    setCancelError(undefined)
    try {
      await call('POST a2a/tasks/:jobId/cancel', {
        jobId,
        body: detail?.updatedAt ? { updatedAt: detail.updatedAt } : {},
      })
      onReload?.()
      notifyA2ALiveChanged()
      notifyWorkspaceChanged()
      onClose()
    } catch (failure) {
      setCancelError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setCancelBusy(false)
    }
  }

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
      <div className="dt-rsb-a2a-manual-actions">
        {detail.backendSessionId ? <button type="button" className="dt-rsb-action" data-a2a-action="open-session"
          onClick={() => { void openSession(detail.backendSessionId!) }}>{t('a2aOpenSubtaskSession')}</button> : null}
        <button type="button" className="dt-rsb-action" data-a2a-action="retry" aria-expanded={retrying}
          onClick={() => { setRetrying(value => !value); setRetryError(undefined) }}>{t('a2aRetryTask')}</button>
        {canCancel ? <button type="button" className="dt-rsb-action dt-rsb-action-danger" data-a2a-action="cancel"
          disabled={cancelBusy} onClick={() => { void handleCancel() }}>
          {cancelBusy ? t('a2aCancelling') : isFailedOrBlocked ? t('a2aDismissFailure') : t('a2aCancelTask')}
        </button> : null}
      </div>
      {cancelError ? <p className="dt-rsb-error dt-error" role="alert">{cancelError}</p> : null}
      {retrying ? <form className="dt-rsb-a2a-retry-form" onSubmit={event => { void handleRetrySubmit(event) }}>
        <textarea className="dt-rsb-a2a-retry-input" rows={3} value={retryPrompt}
          onChange={event => setRetryPrompt(event.target.value)}
          placeholder={t('a2aRetryPlaceholder')} disabled={retryBusy} />
        <div className="dt-rsb-a2a-retry-actions">
          <button type="submit" className="dt-rsb-action dt-rsb-action-primary" data-a2a-action="retry-submit"
            disabled={retryBusy || !retryPrompt.trim()}>{retryBusy ? t('a2aRetrying') : t('a2aRetrySend')}</button>
          <button type="button" className="dt-rsb-action" data-a2a-action="retry-cancel" disabled={retryBusy}
            onClick={() => { setRetrying(false); setRetryError(undefined) }}>{t('cancel')}</button>
        </div>
        {retryError ? <p className="dt-rsb-error dt-error" role="alert">{retryError}</p> : null}
      </form> : null}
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
        title={detail.title} onResolved={() => { onReload?.(); notifyA2ALiveChanged(); notifyWorkspaceChanged(); setAttempt(value => value + 1) }} /> : null}
    </div> : null}
  </section>
}

/**
 * The live A2A tasks above the delegated ticket rows. Each row is one Workbench task: what it is doing, whether it waits on
 * a person, its receipt verdict, and the Workbench link. Opening a row reads that job's detail lazily into the same rail.
 */
function A2ATaskSection({ tasks, gatewayUrl, onReload, focusBucket }: { tasks?: WorkbenchTaskSummary[]; gatewayUrl?: string
  onReload?: () => void; focusBucket?: SidebarFocusBucket }) {
  const { t, call, openSession } = usePanel()
  const [open, setOpen] = useState<string>()
  const [openingJobId, setOpeningJobId] = useState<string>()
  const [showCompleted, setShowCompleted] = useState(false)
  useEffect(() => {
    if (focusBucket?.bucket === 'completed') setShowCompleted(true)
  }, [focusBucket?.bucket, focusBucket?.nonce])
  if (!tasks?.length) return null
  const buckets = partitionA2ATasks(tasks)
  const handleTitleClick = async (task: WorkbenchTaskSummary) => {
    if (task.backendSessionId) {
      void openSession(task.backendSessionId)
      return
    }
    if (openingJobId === task.jobId) return
    setOpeningJobId(task.jobId)
    try {
      const detail = await call('GET a2a/tasks/:jobId', { jobId: task.jobId })
      if (detail.backendSessionId) {
        void openSession(detail.backendSessionId)
        return
      }
    } catch {
      // Fall back to toggling the inline detail panel so clicking the title is always responsive.
    } finally {
      setOpeningJobId(current => current === task.jobId ? undefined : current)
    }
    setOpen(current => current === task.jobId ? undefined : task.jobId)
  }
  const renderRows = (items: readonly WorkbenchTaskSummary[]) => <ul className="dt-rsb-a2a-list">
    {items.map(task => {
      const workbench = a2aWorkbenchUrl(gatewayUrl ?? configuredGateway(), task.jobId)
      const attention = a2aAttentionTone(task)
      const isExpanded = open === task.jobId
      return <li key={task.jobId} className="dt-rsb-a2a-row" data-status={task.executionStatus} data-attention={attention}>
        <div className="dt-rsb-a2a-row-head">
          <button type="button" className="dt-rsb-a2a-title-btn"
            title={task.backendSessionId ? t('a2aOpenSubtaskSession') : t('a2aOpenJobDetail')}
            disabled={openingJobId === task.jobId}
            onClick={() => { void handleTitleClick(task) }}>
            <span className="dt-rsb-a2a-title">{task.title ?? task.resultSummary ?? task.jobId}</span>
          </button>
          <button type="button" className="dt-rsb-a2a-open dt-rsb-a2a-detail-toggle" aria-expanded={isExpanded}
            title={t(isExpanded ? 'a2aCloseJobDetail' : 'a2aOpenJobDetail')}
            onClick={() => setOpen(current => current === task.jobId ? undefined : task.jobId)}>
            {isExpanded ? t('a2aCloseJobDetailShort') : t('a2aOpenJobDetailShort')}
          </button>
        </div>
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
  return <section className="dt-rsb-section dt-rsb-a2a">
    <h3 className="dt-rsb-section-title">{t('a2aTasksSection')}<span className="dt-count">{tasks.length}</span>
      <Tag tone="quiet">{t('a2aLive')}</Tag></h3>
    <div className="dt-rsb-buckets">
      {buckets.attention.length > 0 && <div className="dt-rsb-bucket" data-bucket="attention">
        <div className="dt-rsb-bucket-head dt-rsb-bucket-attention">
          <span>{t('sidebarBucketAttention')}</span>
          <span className="dt-rsb-bucket-count">{buckets.attention.length}</span>
        </div>
        {renderRows(buckets.attention)}
      </div>}
      {buckets.active.length > 0 && <div className="dt-rsb-bucket" data-bucket="active">
        <div className="dt-rsb-bucket-head">
          <span>{t('sidebarBucketActive')}</span>
          <span className="dt-rsb-bucket-count">{buckets.active.length}</span>
        </div>
        {renderRows(buckets.active)}
      </div>}
      {buckets.completed.length > 0 && <div className="dt-rsb-bucket" data-bucket="completed">
        <button type="button" className="dt-rsb-bucket-toggle" aria-expanded={showCompleted}
          onClick={() => setShowCompleted(value => !value)}>
          <Icon name={showCompleted ? 'chevron-down' : 'chevron-right'} size={12} />
          <span>{t('sidebarBucketCompleted', { count: String(buckets.completed.length) })}</span>
        </button>
        {showCompleted ? renderRows(buckets.completed) : null}
      </div>}
    </div>
  </section>
}

function TaskBuckets({ tasks, onOpenTicket, gatewayUrl, focusBucket }: { tasks: readonly SidebarTask[]; onOpenTicket?: (id: string) => void
  gatewayUrl?: string; focusBucket?: SidebarFocusBucket }) {
  const { t } = usePanel()
  const [showCompleted, setShowCompleted] = useState(false)
  useEffect(() => {
    if (focusBucket?.bucket === 'completed') setShowCompleted(true)
  }, [focusBucket?.bucket, focusBucket?.nonce])
  const buckets = partitionSidebarTasks(tasks)
  return <div className="dt-rsb-buckets">
    {buckets.attention.length > 0 && <div className="dt-rsb-bucket" data-bucket="attention">
      <div className="dt-rsb-bucket-head dt-rsb-bucket-attention">
        <span>{t('sidebarBucketAttention')}</span>
        <span className="dt-rsb-bucket-count">{buckets.attention.length}</span>
      </div>
      <TaskRows tasks={buckets.attention} onOpenTicket={onOpenTicket} gatewayUrl={gatewayUrl} />
    </div>}
    {buckets.active.length > 0 && <div className="dt-rsb-bucket" data-bucket="active">
      <div className="dt-rsb-bucket-head">
        <span>{t('sidebarBucketActive')}</span>
        <span className="dt-rsb-bucket-count">{buckets.active.length}</span>
      </div>
      <TaskRows tasks={buckets.active} onOpenTicket={onOpenTicket} gatewayUrl={gatewayUrl} />
    </div>}
    {buckets.completed.length > 0 && <div className="dt-rsb-bucket" data-bucket="completed">
      <button type="button" className="dt-rsb-bucket-toggle" aria-expanded={showCompleted}
        onClick={() => setShowCompleted(value => !value)}>
        <Icon name={showCompleted ? 'chevron-down' : 'chevron-right'} size={12} />
        <span>{t('sidebarBucketCompleted', { count: String(buckets.completed.length) })}</span>
      </button>
      {showCompleted ? <TaskRows tasks={buckets.completed} onOpenTicket={onOpenTicket} gatewayUrl={gatewayUrl} /> : null}
    </div>}
  </div>
}

type TaskFilter = 'all' | 'pending' | 'active'
/** Which filter bucket a stage falls into: awaiting a person (a failed Ticket is the most urgent todo), executing, or neither. */
function taskBucket(stage: string): TaskFilter | 'other' {
  if (['answer', 'review', 'blocked', 'failed', 'delivery', 'queued'].includes(stage)) return 'pending'
  if (stage === 'working') return 'active'
  return 'other'
}
function TasksPanel({ tasks, mode, onOpenTicket, gatewayUrl, a2aTasks, onA2AReload, focusBucket }: { tasks?: SidebarTask[]
  mode: ConversationSidebarMode; onOpenTicket?: (id: string) => void; gatewayUrl?: string
  a2aTasks?: WorkbenchTaskSummary[]; onA2AReload?: () => void; focusBucket?: SidebarFocusBucket }) {
  const { t, navigate } = usePanel()
  const [filter, setFilter] = useState<TaskFilter>('all')
  useEffect(() => {
    if (focusBucket) setFilter('all')
  }, [focusBucket?.bucket, focusBucket?.nonce])
  // The live A2A rows sit above the Tickets in both modes, and never replace the panel's own empty states.
  const openAll = mode.kind === 'specialist' && <button type="button" className="dt-rsb-open-all"
    onClick={() => navigate({ page: 'execution', query: { superagent: mode.member.id } })}>{t('sidebarOpenAllTickets')}</button>
  const shown = tasks?.length ? (filter === 'all' ? tasks : tasks.filter(task => taskBucket(task.stage) === filter)) : []
  return <div className="dt-rsb-tasks-wrap">
    <A2ATaskSection tasks={a2aTasks} gatewayUrl={gatewayUrl} onReload={onA2AReload} focusBucket={focusBucket} />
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
      {shown.length ? <TaskBuckets tasks={shown} onOpenTicket={onOpenTicket} gatewayUrl={gatewayUrl} focusBucket={focusBucket} />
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
        {bots.map(member => <li key={member.id} className="dt-rsb-member">
          <button type="button" className="dt-rsb-member-name" disabled={!onOpenDirect}
            title={member.name} onClick={() => onOpenDirect?.(member)}>{member.name}</button>
        </li>)}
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

function SpecialistStatus({ mode, members = [], onOpenDirect, onReloadMembers }: {
  mode: Extract<ConversationSidebarMode, { kind: 'specialist' }>
  members?: readonly SuperagentRow[]
  onOpenDirect?: (member: SuperagentRow) => void
  onReloadMembers?: () => Promise<void> | void
}) {
  const { t, call, notify } = usePanel()
  const { member } = mode
  const [editing, setEditing] = useState(false)
  const [confirmDemote, setConfirmDemote] = useState(false)
  const [pickingAvatar, setPickingAvatar] = useState(false)
  const [activeAvatarId, setActiveAvatarId] = useState<string | undefined>(member.avatarId)
  useEffect(() => { setActiveAvatarId(member.avatarId) }, [member.id, member.avatarId])
  const presence = presenceStatus(t, mode.presence)
  const root = isRootRow(member)
  const defaultAvatarRole = root ? 'alice' : member.layer === 'specialist' ? 'assistant' : 'pm'
  const sid = residentSessionId(member)
  const roleLabel = roleKindLabel(t, member.roleKind, member.layer)
  const parentName = member.parentSessionId
    ? (members.find(item => residentSessionId(item) === member.parentSessionId || item.id === member.parentSessionId)?.name
      ?? shortSessionId(member.parentSessionId))
    : t('residentParentAuto')
  const toolSummary = summarizeToolPolicy(t, member)
  const triggers = member.triggers ?? []
  const enabledTriggers = triggers.filter(rule => rule.enabled).length
  const canWake = !member.disabled && (triggers.length > 0 || member.roleKind === 'companion')

  const wake = useAction(async () => {
    const action = triggers.find(rule => rule.enabled)?.action
      ?? (member.roleKind === 'companion' ? 'assist_dispatch' : 'custom')
    const res = await call('POST sessions/:sessionId/trigger', { sessionId: sid, body: { action } })
    notify(t('residentWakeSucceeded', { name: member.name, triggerId: res.triggerId }))
  })

  const demote = useAction(async () => {
    await call('DELETE sessions/:sessionId/resident', { sessionId: sid })
    notify(t('residentDemoteSucceeded', { name: member.name }))
    notifyWorkspaceChanged()
  }, { reload: async () => { await onReloadMembers?.() } })

  return <div className="dt-rsb-status-block">
    <div className="dt-rsb-profile-head">
      <button
        type="button"
        className="dt-rsb-avatar-trigger"
        data-testid="dt-rsb-avatar-trigger"
        aria-label={t('avatarChange')}
        title={t('avatarChangeHint')}
        onClick={() => setPickingAvatar(true)}
      >
        <SuperagentAvatar
          avatarId={activeAvatarId}
          name={member.name}
          defaultRole={defaultAvatarRole}
          size={44}
          presence={mode.presence}
          showCornerDot={false}
        />
        <span className="dt-rsb-avatar-badge" aria-hidden="true">✎</span>
      </button>
      <div className="dt-rsb-profile-meta">
        <strong className="dt-rsb-profile-name" title={member.name}>{member.name}</strong>
        <span className="dt-rsb-profile-state" data-state={presence.lamp}>{presence.text}</span>
      </div>
    </div>
    <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('residentSidebarLayer')}</span>
      <span className="dt-rsb-kv-value">{root ? `${roleLabel} · ${t('rosterBuiltin')}` : roleLabel}</span>
    </div>
    <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('residentSidebarSession')}</span>
      <span className="dt-rsb-kv-value dt-rsb-mono" title={sid}>{shortSessionId(sid)}</span>
    </div>
    <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('sidebarDirectory')}</span>
      <span className="dt-rsb-kv-value dt-rsb-mono">{member.directory ?? t('none')}</span>
    </div>
    {!root ? <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('residentSidebarParent')}</span>
      <span className="dt-rsb-kv-value" title={member.parentSessionId ?? undefined}>{parentName}</span>
    </div> : null}
    <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('residentSidebarTools')}</span>
      <span className="dt-rsb-kv-value">{toolSummary}</span>
    </div>
    {triggers.length > 0 ? <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('residentSidebarTriggers')}</span>
      <span className="dt-rsb-kv-value">{t('residentSidebarTriggersCount', { enabled: enabledTriggers, total: triggers.length })}</span>
    </div> : null}
    {member.acpRoleId ? <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('sidebarAcpRole')}</span>
      <span className="dt-rsb-kv-value dt-rsb-mono">{member.acpRoleId}</span>
    </div> : null}
    <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('sidebarPresence')}</span>
      <span className="dt-rsb-kv-value">{presence.text}</span>
    </div>
    <div className="dt-rsb-kv">
      <span className="dt-rsb-kv-label">{t('statusTitle')}</span>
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
    <div className="dt-rsb-actions">
      {onOpenDirect ? <button type="button" className="dt-rsb-action" onClick={() => onOpenDirect(member)}>{t('groupDirectChat')}</button> : null}
      <button type="button" className="dt-rsb-action" data-resident-action="edit" onClick={() => setEditing(true)}>
        {t('residentEditConfig')}
      </button>
      {canWake ? <button type="button" className="dt-rsb-action" data-resident-action="trigger" disabled={wake.busy}
        onClick={() => { void wake.run() }}>{t('residentWakeNow')}</button> : null}
      <button type="button" className="dt-rsb-action dt-rsb-action-danger" data-resident-action="demote"
        disabled={root || demote.busy} title={root ? t('residentRootProtected') : undefined}
        onClick={() => setConfirmDemote(true)}>{t('residentDemote')}</button>
    </div>
    {editing && <ResidentEditModal member={member} members={members.length ? members : [member]}
      onClose={() => setEditing(false)} onSaved={async () => { await onReloadMembers?.() }} />}
    <AvatarPickerModal
      open={pickingAvatar}
      superagentId={member.id}
      name={member.name}
      currentAvatarId={activeAvatarId}
      onClose={() => setPickingAvatar(false)}
      onSaved={async nextId => {
        setActiveAvatarId(nextId ?? undefined)
        await onReloadMembers?.()
      }}
    />
    <Modal open={confirmDemote} onClose={() => setConfirmDemote(false)}
      title={t('residentDemoteTitle', { name: member.name })}
      description={t('residentDemoteConfirm')}
      closeLabel={t('close')}
      footer={<>
        <Button variant="ghost" onClick={() => setConfirmDemote(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={demote.busy} onClick={() => {
          void demote.run().then(done => { if (done) setConfirmDemote(false) })
        }}>{t('confirm')}</Button>
      </>}>
      <p className="dt-hint">{t('residentDemoteConfirm')}</p>
    </Modal>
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
  onOpenGroupChat, gatewayUrl, a2aTasks, onA2AReload, focusBucket, docked, members, onReloadMembers, className }: ConversationRightSidebarProps): JSX.Element {
  const { t } = usePanel()
  const [shown, setShown] = useState(open ?? true)
  const [tab, setTab] = useState<TabKey>('tasks')
  const panelRef = useRef<HTMLDivElement>(null)
  const handledFocusNonce = useRef<number | undefined>(undefined)
  const uid = useId()
  useEffect(() => { setShown(open ?? true) }, [open])
  useEffect(() => {
    if (!focusBucket) return
    setTab('tasks')
  }, [focusBucket?.bucket, focusBucket?.nonce])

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
  const expanded = docked ? true : shown
  useEffect(() => {
    if (!focusBucket || !expanded || tab !== 'tasks') return
    if (handledFocusNonce.current === focusBucket.nonce) return
    handledFocusNonce.current = focusBucket.nonce
    const target = panelRef.current?.querySelector<HTMLElement>(`[data-bucket="${focusBucket.bucket}"]`)
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' })
  }, [expanded, tab, focusBucket?.bucket, focusBucket?.nonce])
  const asideClass = [
    'dt-rsb-root',
    expanded ? '' : 'dt-rsb-root-closed',
    docked ? 'dt-rsb-docked' : '',
    className ?? '',
  ].filter(Boolean).join(' ')
  return <>
    <style>{sidebarStyles}</style>
    <aside className={asideClass} aria-label={t('sidebarTitle')}>
      {expanded ? <>
        <header className="dt-rsb-header">
          <h2 className="dt-rsb-title">{t('sidebarTitle')}</h2>
          {!docked && <button type="button" className="dt-rsb-collapse" aria-label={t('sidebarHide')} title={t('sidebarHide')}
            onClick={() => changeOpen(false)}>
            <Icon name="chevron-right" size={14} />
            <span className="dt-rsb-sr">{t('sidebarHide')}</span>
          </button>}
        </header>
        <div role="tablist" aria-label={t('sidebarTitle')} className="dt-rsb-tabs" onKeyDown={onTabKeyDown}>
          {tabs.map(item => <button key={item.key} type="button" role="tab" id={`${uid}-tab-${item.key}`}
            aria-controls={`${uid}-panel-${item.key}`} aria-selected={item.key === tab}
            tabIndex={item.key === tab ? 0 : -1} className="dt-rsb-tab"
            onClick={() => setTab(item.key)}>{item.label}</button>)}
        </div>
        <div ref={panelRef} role="tabpanel" id={`${uid}-panel-${tab}`} aria-labelledby={`${uid}-tab-${tab}`}
          className="dt-rsb-panel" tabIndex={0}>
          {tab === 'tasks' ? <TasksPanel tasks={tasks} mode={mode} onOpenTicket={onOpenTicket} gatewayUrl={gatewayUrl}
            a2aTasks={a2aTasks} onA2AReload={onA2AReload} focusBucket={focusBucket} />
            : tab === 'status' ? mode.kind === 'group'
              ? <GroupStatus mode={mode} onOpenDirect={onOpenDirect} onOpenManage={onOpenManage} onOpenGroupChat={onOpenGroupChat} />
              : <SpecialistStatus mode={mode} members={members} onOpenDirect={onOpenDirect} onReloadMembers={onReloadMembers} />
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
