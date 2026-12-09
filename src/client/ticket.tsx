/** Ticket detail page: stage and actions, Mandate details, undelivered/delivered Inputs, subscribed Threads, and Assignments. */
import { useEffect, useState, type ReactNode } from 'react'
import type { WorkbenchApprovalItem, WorkbenchTaskDetail } from '../app/workbench-client.ts'
import type { PendingProcessRequest } from '../core/model.ts'
import { ApiError, usePoll, type TicketPageView } from './api.ts'
import { DisclosureRow, Dot, Icon, Tag, type IconName } from './controls.tsx'
import { decisionMark, reportDot, ticketMark } from './marks.ts'
import { PendingRequestList } from './pending-request-card.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { ticketWorkbenchUrl } from './right-sidebar.tsx'
import { settingsRoute } from './route.ts'
import { Earlier, ThreadLine, automatedRuns } from './rows.tsx'
import { actorName, localized, readableMarkers, reasonLabel, valueLabel, when } from './text.ts'
import { ActionLink, ConfirmButton, ExternalLink, Hint, KeyValues, LabelValue, LoadState, MarkdownLite, PageHead, Section, SessionButton,
  StageMark, When } from './widgets.tsx'

type Input = TicketPageView['inputs'][number]
function InputLine({ input, earlier = [] }: { input: Input; earlier?: { id: string; at: string; preview: string }[] }) {
  const { t, navigate } = usePanel()
  const trigger = input.kind === 'trigger' ? input.trigger : undefined
  return <li className="dt-row">
    <Dot state={input.delivered ? 'idle' : 'warning'} label={input.delivered ? t('inputDelivered') : t('inputUndelivered')} />
    <div className="dt-row-main">
      {trigger ? <div className="dt-row-title"><button type="button" className="dt-open" onClick={() => navigate({ page: 'trigger',
        id: trigger.thread, query: { trigger: trigger.id } })}>
        {actorName(t, trigger.actor)}{t('labelSeparator')}{readableMarkers(t, trigger.preview) || t('empty')}
      </button></div> : <div className="dt-row-title">{valueLabel(t, 'input', input.kind)}</div>}
      <div className="dt-row-meta">{input.kind === 'trigger' && <span>{valueLabel(t, 'input', input.kind)}</span>}<When
        at={input.at} /></div>
      {(input.kind === 'text' || input.kind === 'note') && input.text && <div className="dt-row-quote"><MarkdownLite text={input.text} /></div>}
      {trigger?.handback && <Hint>{t('inputHandedBack', { reason: trigger.handback.reason })}</Hint>}
      <Earlier items={earlier} />
    </div>
  </li>
}
function InputList({ inputs }: { inputs: Input[] }) {
  const sender = (input: Input) => input.kind === 'trigger' && input.trigger && !input.trigger.human
    ? `${input.trigger.actor.source}:${input.trigger.actor.id}` : undefined
  const shown = (input: Input) => ({ id: input.id, at: input.at, preview: input.kind === 'trigger' ? input.trigger?.preview ?? '' : '' })
  return <ul className="dt-list">{automatedRuns(inputs, sender).map(run => <InputLine key={run.item.id} input={run.item}
    earlier={run.earlier.map(shown)} />)}</ul>
}

function Details({ icon, title, open = false, children }: { icon: IconName; title: ReactNode; open?: boolean; children: ReactNode }) {
  const [shown, setShown] = useState(open)
  return <DisclosureRow icon={<Icon name={icon} />} title={title} open={shown} onToggle={() => setShown(!shown)}>
    <div className="dt-disclosure-body">{children}</div>
  </DisclosureRow>
}
function Assignments({ ticket }: { ticket: TicketPageView }) {
  const { t } = usePanel()
  const report = (state: string) => t('assignmentReportShort', { state: valueLabel(t, 'report', state) })
  return <ul className="dt-list">{ticket.assignments.slice().reverse().map((item, index) => <li key={item.id} className="dt-row">
    <Dot state={item.state === 'running' ? reportDot(item.report?.state) : 'idle'} label={valueLabel(t, 'assignment', item.state)} />
    <div className="dt-row-main">
      <div className="dt-row-title">{t('assignmentNumber', { number: ticket.assignments.length - index })}</div>
      <div className="dt-row-meta">
        {/* A running Assignment whose worker reported a non-progress state has ended its turn; show that report as its tag and end its span there. */}
        {item.turnEndedAt && item.report ? <Tag tone="neutral">{report(item.report.state)}</Tag> : <Tag tone={item.state === 'running'
          ? 'info'
          : 'neutral'}>{valueLabel(t, 'assignment', item.state)}</Tag>}
        {item.state !== 'running' && item.report && <span>{report(item.report.state)}</span>}
        <span>{t('assignmentSpan', { from: when(item.startedAt ?? item.createdAt, t('lang')), to: when(item.endedAt ?? item.turnEndedAt,
          t('lang')) || t('now') })}</span>
        {item.endedReason && <span>{reasonLabel(t, item.endedReason)}</span>}
      </div>
    </div>
    {item.ref && item.ref !== ticket.sessionId && <div className="dt-row-actions"><SessionButton variant="outline"
      sessionId={item.ref} /></div>}
  </li>)}</ul>
}
/** Only an `http(s)` URL is ever rendered as a link; anything else in a receipt stays inert text. */
const safeHttpUrl = (value: string | undefined): string | undefined => value && /^https?:\/\//i.test(value) ? value : undefined
type Delegation = NonNullable<TicketPageView['delegation']>
/**
 * The compact Stage 1 receipt, read-only: the gate verdict, the atomic task id, its checks and rubric, the artifact links,
 * and, only when the gate passed, the suggested next tasks. It never renders raw logs and never triggers anything.
 */
function AtomicTaskReceiptSection({ delegation, live }: { delegation: Delegation; live?: WorkbenchTaskDetail }) {
  const { t } = usePanel()
  // The mirror is what a Ticket stores; the live `:36814` task is the same fact, read directly. The mirror wins when it has
  // one, and the live task fills in a receipt, artifacts or steps a mirrored outcome never carried.
  const receipt = delegation.atomicTaskReceipt ?? live?.atomicTaskReceipt
  const artifacts = delegation.artifactLinks ?? live?.artifactLinks ?? live?.resultArtifacts ?? []
  const executionStatus = delegation.status ?? live?.executionStatus
  const suggested = delegation.suggestedNextSteps ?? live?.suggestedNextSteps
  if (!receipt && !artifacts.length && !suggested?.length) return null
  const checks = receipt?.checks ?? []
  const passed = checks.filter(check => check.ok).length
  const rubric = receipt?.rubric
  // The consumer-side hard invariant, both halves: a suggestion is only rendered for a completed execution whose atomic task
  // passed. Checking `receipt.ok` alone would render a stale passing receipt beside work that is still running.
  const steps = executionStatus === 'completed' && receipt?.ok === true ? suggested ?? [] : []
  return <Section title={t('atomicReceiptSection')} icon="shield">
    {receipt && <>
      <div className="dt-row-meta dt-atomic-gate">
        <Tag tone={receipt.ok ? 'success' : 'danger'}>{receipt.ok ? t('atomicGatePass') : t('atomicGateFail')}</Tag>
        <span className="dt-mono">{receipt.atomicTaskId}</span>
        <span>{t('atomicChecksSummary', { passed, total: checks.length })}</span>
      </div>
      {checks.length > 0 && <ul className="dt-list dt-atomic-checks">{checks.map((check, index) => <li
        key={`${check.id}:${index}`} className="dt-row dt-atomic-check">
        <Tag tone={check.ok ? 'success' : 'danger'}>{check.ok ? t('atomicCheckOk') : t('atomicCheckFail')}</Tag>
        <div className="dt-row-main">
          <div className="dt-row-title dt-mono">{check.id}</div>
          {check.detail && <div className="dt-row-quote">{check.detail}</div>}
        </div>
      </li>)}</ul>}
      {rubric && (rubric.enforcement || typeof rubric.threshold === 'number' || rubric.dimensions?.length) && <div
        className="dt-atomic-rubric">
        <div className="dt-row-meta">
          {rubric.enforcement && <LabelValue label={t('atomicRubricEnforcement')} value={rubric.enforcement} />}
          {typeof rubric.threshold === 'number' && <LabelValue label={t('atomicRubricThreshold')}
            value={String(rubric.threshold)} />}
        </div>
        {rubric.dimensions?.length ? <ul className="dt-list dt-atomic-dimensions">{rubric.dimensions.map((dimension,
          index) => <li key={`${dimension.id ?? dimension.name ?? ''}:${index}`} className="dt-row dt-atomic-check">
          <Tag tone={dimension.pass === false ? 'danger' : dimension.pass === true ? 'success' : 'neutral'}>
            {dimension.pass === false ? t('atomicCheckFail') : dimension.pass === true ? t('atomicCheckOk') : t('atomicRubricDimension')}
          </Tag>
          <div className="dt-row-main">
            <div className="dt-row-title">{dimension.name ?? dimension.id ?? t('empty')}</div>
            <div className="dt-row-meta">
              {typeof dimension.score === 'number' && <span>{t('atomicRubricScore', { score: dimension.score })}</span>}
            </div>
            {dimension.note && <div className="dt-row-quote">{dimension.note}</div>}
          </div>
        </li>)}</ul> : null}
      </div>}
    </>}
    {artifacts.length > 0 && <div className="dt-atomic-artifacts">
      <div className="dt-row-meta"><span className="dt-atomic-label">{t('atomicArtifacts')}</span></div>
      <ul className="dt-plain-list">{artifacts.map((artifact, index) => {
        const href = safeHttpUrl(artifact.url)
        const label = artifact.label ?? artifact.path ?? href ?? ''
        return <li key={`${href ?? artifact.path ?? ''}:${index}`}>
          {href ? <ExternalLink href={href}>{label || href}</ExternalLink> : <span className="dt-mono">{label}</span>}
          {artifact.kind && <span className="dt-hint"> · {artifact.kind}</span>}
        </li>
      })}</ul>
    </div>}
    {steps.length > 0 && <div className="dt-atomic-next">
      <div className="dt-row-meta"><span className="dt-atomic-label">{t('atomicSuggestedNextSteps')}</span></div>
      <ul className="dt-plain-list">{steps.map((step, index) => <li key={`${step.taskId}:${index}`}>
        <span className="dt-mono">{step.taskId}</span>
        {step.when && <span className="dt-hint"> · {step.when}</span>}
        {step.inputsHint?.length ? <span className="dt-hint"> · {step.inputsHint.join(t('listSeparator'))}</span> : null}
      </li>)}</ul>
      <Hint>{t('atomicSuggestedHint')}</Hint>
    </div>}
  </Section>
}
function MandateDetails({ ticket, actor }: { ticket: TicketPageView; actor: string }) {
  const { t, navigate } = usePanel()
  const { mandate, decision } = ticket
  const fact = (item: TicketPageView['basis']['facts'][number]): string => {
    if (item.name === 'legacyAuthority') return valueLabel(t, 'legacy', item.value)
    if (item.name === 'mode' || item.name === 'addressed') return valueLabel(t, item.name, item.value)
    if (item.name === 'admission') return valueLabel(t, 'admissionCell', item.value)
    if (item.name === 'rules') return item.value.map(rule => rule.name).join(t('listSeparator'))
    return item.name === 'sender' ? item.value : t('yes')
  }
  const { legacy } = ticket.basis
  // Omit `sender` when it matches `actor`, which is already shown on the status line.
  const facts = ticket.basis.facts.filter(item => !(item.name === 'sender' && item.value === actor))
  const direction = decision?.direction
  const rows: [string, ReactNode][] = decision ? [
    [t('term.trigger'), <button type="button" className="dt-trigger-link" onClick={() => navigate({ page: 'trigger', id: decision.thread,
      query: { trigger: decision.triggerIds[0] ?? '' } })}>
      <span className="dt-trigger-text">{readableMarkers(t, decision.preview) || t('empty')}</span>
      <span className="dt-row-meta"><span>{valueLabel(t, 'source', mandate.actor.source)} · {actor}</span><When at={decision.at} /></span>
    </button>],
    [t('term.decision'), <div className="dt-kv-stack">
      <span>{decisionMark(t, decision.outcome).label}</span>
      <Hint>{reasonLabel(t, decision.reason)}</Hint>
      {decision.rules.map(rule => <Hint key={rule.id}>{t(rule.matched ? 'ruleMatched' : 'ruleUnmatched', { rule: rule.name,
        reason: rule.reason })}</Hint>)}
      {direction && <Hint>{t('directionLine', { intent: t(direction.implementation_requested ? 'intentYes' : 'intentNo'),
        basis: valueLabel(t, 'targetBasis', direction.target_basis),
        design: t(direction.requires_design_decision ? 'designNeeded' : 'designNotNeeded') })} {t('directionEvidence',
          { evidence: direction.evidence })}</Hint>}
    </div>],
  ] : []
  const version = <button type="button" className="dt-textlink dt-mono" onClick={() => navigate(settingsRoute('eval',
    { version: mandate.policyVersion }))}>{mandate.policyVersion.slice(0, 8)}</button>
  return <Section title={t('mandateDetails')} icon="shield">
    <KeyValues rows={[...rows, [t('term.scope'), legacy ? t('legacyScopeShort') : mandate.scope || t('empty')],
      ...facts.map((item): [string, string] => [valueLabel(t, 'basis', item.name), fact(item)]),
      ...legacy ? [] : [[t('policyVersion'), version] as [string, ReactNode]]]} />
  </Section>
}

/** The delegation mirror's stored request, shaped as the live Workbench approval the answer card now renders. */
function mirrorApproval(request: PendingProcessRequest, jobId: string | undefined): WorkbenchApprovalItem {
  return { requestId: request.requestId, kind: request.kind,
    ...request.sourceJobId ? { sourceJobId: request.sourceJobId } : {}, ...jobId ? { jobId } : {},
    ...request.attemptId ? { attemptId: request.attemptId } : {},
    ...request.prompt ? { question: request.prompt } : {},
    ...request.questions?.length ? { questions: request.questions } : {},
    ...request.options?.length ? { options: request.options } : {},
    ...request.createdAt ? { createdAt: request.createdAt } : {} }
}

export function TicketPage({ id }: { id: string }) {
  const { t, call } = usePanel()
  const { state } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET tickets/:id', { id }), [id])
  const after = async (request: Promise<unknown>) => { await request; await reload() }
  // The live Workbench task behind this Ticket's job, read straight from `:36814`: it is the authority on what is pending
  // and on the receipt of a run, while `data.delegation` is what this plugin last mirrored. Read whenever the Ticket view
  // reloads (including right after an answer), and never for a Ticket that already ended.
  const liveJobId = data?.ended ? undefined : data?.delegation?.jobId
  const [live, setLive] = useState<WorkbenchTaskDetail>()
  const [liveReload, setLiveReload] = useState(0)
  useEffect(() => {
    if (!liveJobId) { setLive(undefined); return }
    let active = true
    void call('GET a2a/tasks/:jobId', { jobId: liveJobId })
      .then(value => { if (active) setLive(value) })
      // An unreachable or unknown Workbench is not an error here: the mirrored facts below still render.
      .catch(() => { if (active) setLive(undefined) })
    return () => { active = false }
  }, [call, liveJobId, liveReload, data?.updatedAt])
  if (!data) return <><PageHead
    title={t('term.ticket')} />{error instanceof ApiError && error.missing ? <Hint>{t('ticketNotFound')}</Hint> : <LoadState
      error={error} loading />}</>
  const status = ticketMark(t, data)
  const actor = actorName(t, data.mandate.actor)
  const { legacy } = data.basis
  const undelivered = data.inputs.filter(input => !input.delivered)
  const failedText = /^(?:\w+Error|Error)\b[:：]/.test(data.reportSummary)
  const failed = data.stage === 'person' && data.action === 'failed'
  const remote = data.delegation?.executor === 'a2a' || !!data.delegation?.jobId
  const cwd = data.delegation?.cwd || data.directory
  const workbench = ticketWorkbenchUrl(data.delegation)
  const opening = data.threads.find(thread => thread.url)
  const ended = data.ended && (() => {
    const outcome = valueLabel(t, 'outcome', data.ended.outcome), reason = reasonLabel(t, data.ended.reason), time = when(data.ended.at,
      t('lang'))
    return reason ? t('endedAt', { time, outcome, reason }) : t('endedAtShort', { time, outcome })
  })()
  const channel = data.channels[0]
  return <>
    <PageHead title={data.title}>
      {opening?.url && <ActionLink href={opening.url}>{t('openThread', { source: valueLabel(t, 'source', opening.source) })}</ActionLink>}
      {data.actions.retry && <ConfirmButton variant="outline" icon="refresh" label={t('retry')} title={t('retryTitle')}
        message={t('retryConfirm', { title: data.title })}
        onConfirm={() => after(call('POST tickets/:id/retry', { id }))} />}
      {data.sessionId && !remote && <SessionButton variant="outline" sessionId={data.sessionId} />}
      {remote && workbench && <ActionLink href={workbench}>{t('a2aOpenWorkbench')}</ActionLink>}
      {remote && !workbench && <span className="dt-hint">{t('a2aTaskLinkUnavailable')}</span>}
    </PageHead>
    {error && <LoadState error={error} loading={false} />}
    <div className="dt-row-meta dt-status-line">
      <StageMark state={status.dot} icon={status.icon} label={status.label} />
      <LabelValue label={t('ticketMandateLabel')} value={valueLabel(t, 'strength', data.mandate.strength)} />
      <LabelValue label={t('ticketActorLabel')} value={`${valueLabel(t, 'source', data.mandate.actor.source)} · ${actor}`} />
      {data.delegator && <LabelValue label={t('ticketDelegatorLabel')} value={data.delegator.name} />}
      {cwd && <LabelValue label={t('ticketWorkdirLabel')} value={<span className="dt-mono">{cwd}</span>} />}
      <LabelValue label={t('ticketUpdatedLabel')} value={when(data.updatedAt, t('lang'))} />
    </div>
    {ended && <Hint>{ended}</Hint>}
    {/* The live Workbench request first: it is the one still open, and answering it reloads both this page and its task. A
        structured mirrored request is the fallback when `:36814` is unreachable; the bare banner survives for a mirror-only id. */}
    {live?.pendingProcessRequest
      ? <PendingRequestList approvals={[live.pendingProcessRequest]} title={data.title} workbenchBase={state?.a2aWorkbenchUrl}
          onResolved={() => { void reload(); setLiveReload(value => value + 1) }} />
      : (data.delegation?.pendingRequests?.length ?? 0) > 0
      ? <PendingRequestList approvals={data.delegation!.pendingRequests!.map(request => mirrorApproval(request, data.delegation?.jobId))}
          title={data.title} workbenchBase={state?.a2aWorkbenchUrl} onResolved={() => { void reload(); setLiveReload(value => value + 1) }} />
      : data.delegation?.pendingApprovalId && <div className="dt-banner dt-approval-banner" role="status">
        <span className="dt-banner-label">{t('ticketPendingApprovalPrefix')}</span>
        <span className="dt-mono">{data.delegation.pendingApprovalId}</span>
        {workbench && <div className="dt-banner-actions"><ActionLink href={workbench} icon="external">{t('a2aOpenWorkbench')}</ActionLink></div>}
      </div>}
    {data.attention && <div className="dt-banner"><span className="dt-banner-label">{t('attentionPrefix')}</span><MarkdownLite
      text={data.attention.question} />
      {channel && <div className="dt-banner-actions">
        <ActionLink href={channel.url} icon="message">{t('answerIn', { source: valueLabel(t, 'source', channel.source) })}</ActionLink>
      </div>}</div>}
    {/* Ordinary progress stays in the Session/Channels; only a report that halted work (blocked/failed) is shown here. */}
    {data.actions.retry && data.reportSummary && <p className={`dt-banner${failed ? ' dt-danger' : ''}${failedText ? ' dt-mono' : ''}`}>
      <span className="dt-banner-label">{t(failed ? 'failedPrefix' : 'blockedPrefix')}</span>{data.reportSummary}
    </p>}
    {data.deliveryError && <p className="dt-banner dt-danger dt-mono">
      <span className="dt-banner-label">{t('deliveryFailedPrefix')}</span>{data.deliveryError}
    </p>}
    <MandateDetails ticket={data} actor={actor} />
    {data.delegation && (() => {
      const d = data.delegation!
      const mono = (value: string) => <span className="dt-mono">{value}</span>
      const rows: [string, ReactNode][] = [
        ...d.targetId ? [[t('sidebarTarget'), mono(d.targetId)] as [string, ReactNode]] : [],
        ...d.jobId ? [[t('sidebarJob'), mono(d.jobId)] as [string, ReactNode]] : [],
        ...d.status ? [[t('a2aStatusLabel'), d.status] as [string, ReactNode]] : [],
        ...d.roleId ? [[t('sidebarRole'), mono(d.roleId)] as [string, ReactNode]] : [],
        ...d.caseId ? [[t('sidebarCase'), mono(d.caseId)] as [string, ReactNode]] : [],
        ...d.peerJobId ? [[t('a2aPeerJobLabel'), mono(d.peerJobId)] as [string, ReactNode]] : [],
        ...d.replacesJobId ? [[t('a2aReplacesJobLabel'), mono(d.replacesJobId)] as [string, ReactNode]] : [],
        ...d.sandboxMode ? [[t('atomicSandboxLabel'), mono(d.sandboxMode)] as [string, ReactNode]] : [],
        ...d.atomicTaskId ? [[t('atomicTaskLabel'), mono(d.atomicTaskId)] as [string, ReactNode]] : [],
        ...d.skillPack && (typeof d.skillPack === 'string' || d.skillPack.length) ? [[t('atomicSkillPackLabel'),
          mono(Array.isArray(d.skillPack) ? d.skillPack.join(', ') : d.skillPack)] as [string, ReactNode]] : [],
        ...cwd ? [[t('ticketWorkdirLabel'), mono(cwd)] as [string, ReactNode]] : [],
        ...workbench ? [[t('a2aWorkbench'), <ExternalLink href={workbench}>{t('a2aOpenWorkbench')}</ExternalLink>] as [string, ReactNode]] : [],
      ]
      return <Section title={t('a2aDelegationSection')} icon="external"><KeyValues rows={rows} /></Section>
    })()}
    {data.delegation && <AtomicTaskReceiptSection delegation={data.delegation} live={live} />}
    {data.reviews.length > 0 && <Section title={t('ticketReviewsSection')} count={data.reviews.length}>
      <ul className="dt-list">{data.reviews.map((review, index) => {
        const tone = review.verdict === 'accepted' ? 'success' : review.verdict === 'stopped' ? 'danger' : 'warning'
        return <li key={`${review.at}:${index}`} className="dt-row">
          <Tag tone={tone}>{t(`reviewVerdict.${review.verdict}`)}</Tag>
          <div className="dt-row-main">
            <div className="dt-row-title">{t('reviewRound', { count: data.reviews.length - index })}</div>
            <div className="dt-row-meta">
              {review.reviewer && <span>{t('reviewBy', { name: review.reviewer })}</span>}
              <When at={review.at} />
              {review.resultRevision && <span className="dt-mono">{t('reviewRevisionLabel')} {review.resultRevision}</span>}
            </div>
            {review.note && <div className="dt-row-quote">{review.note}</div>}
          </div>
        </li>
      })}</ul>
    </Section>}
    {undelivered.length > 0 && <Section title={t('undeliveredInputs')} count={undelivered.length}>
      <Hint>{data.deliveryError ? t('inputRetryHint') : data.paused ? t('inputPausedHint') : t('inputWaitingHint')}</Hint>
      <InputList inputs={undelivered} />
    </Section>}
    {data.threads.length > 0 && <Section title={t('subscribedThreads')} count={data.threads.length}>
      <ul className="dt-list">{data.threads.map(thread => <ThreadLine key={thread.key} thread={thread} ticketId={data.id}
        context={thread.context} />)}</ul>
    </Section>}
    <div className="dt-details">
      {/* A single Assignment adds nothing beyond the status line; list Assignments only once work has been resumed or handed over. */}
      {data.assignments.length > 1 && <Details icon="queue" title={`${t('term.assignment')} · ${data.assignments.length}`} open><Assignments
        ticket={data} /></Details>}
      {data.environment.length > 0 && <Details icon="settings" title={t('term.environment')}>
        <table className="dt-table"><tbody>{data.environment.map(variable => <tr key={variable.key} title={localized(t,
          variable.description)}>
          <td className="dt-mono">{variable.key}</td><td className="dt-mono">{variable.value || <span
            className="dt-hint">{t('empty')}</span>}</td>
        </tr>)}</tbody></table>
      </Details>}
      <Details icon="message" title={t('term.channel')}>
        <ul className="dt-plain-list">{data.channels.map((item, index) => <li key={index}>
          <ExternalLink href={item.url} icon={item.source === 'github' ? 'pull' : 'message'}>{localized(t, item.label)}</ExternalLink>
        </li>)}</ul>
      </Details>
      {data.inputs.length > undelivered.length && <Details icon="inbox" title={t('deliveredInputs',
        { count: data.inputs.length - undelivered.length })}>
        <InputList inputs={data.inputs.filter(input => input.delivered)} />
      </Details>}
      <Details icon="hash" title={t('identifiers')}>
        <KeyValues rows={[[t('ticketId'), <span className="dt-mono">{data.id}</span>], [t('executionDirectory'), <span
          className="dt-mono">{data.directory ?? t('empty')}</span>],
          ...legacy && data.mandate.scope ? [[t('legacyAssignment'), <span
            className="dt-mono dt-clamp">{data.mandate.scope}</span>] as [string, ReactNode]] : []]} />
      </Details>
    </div>
    {data.actions.stop && <div className="dt-danger-zone">
      <span className="dt-hint">{t('stopHint')}</span>
      <ConfirmButton variant="outline" label={t('stop')} title={t('stopConfirmTitle')} message={t('stopConfirm', { title: data.title })}
        onConfirm={() => after(call('POST tickets/:id/stop', { id }))} />
    </div>}
  </>
}
