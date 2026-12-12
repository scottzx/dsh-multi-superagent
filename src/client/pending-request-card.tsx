/**
 * Inline answer card for a live A2A approval: a structured `question`, a `permission`, or a `plan`, as 1ACP's Workbench
 * reports it.
 *
 * The card is the `:3082` half of the dual-entry UX: a person answers here, and the trusted same-origin route relays the
 * answer to the Workbench answers route as `decidedBy: { kind: 'person' }`. There is no Ticket id anywhere: the approval
 * names the job that asked (and, under a multi-hop delegation, the child job in `sourceJobId`), and an `already_decided`
 * answer is treated as an idempotent success and dismissed at once.
 */
import { useId, useState } from 'react'
import type { WorkbenchApprovalItem } from '../app/workbench-client.ts'
import type { ProcessQuestionItem, ProcessRequestKind } from '../core/model.ts'
import { Button, Tag, type TagTone } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'
import { ExternalLink, When } from './widgets.tsx'

/** Tone of each kind's tag: a question is a person's warning, a permission the riskiest, a plan informational. */
const KIND_TONE: Record<ProcessRequestKind, TagTone> = { question: 'warning', permission: 'danger', plan: 'info' }
/** How much of a tool payload is shown before it is truncated; the rest stays in the Workbench. */
const TOOL_DETAIL_LIMIT = 800

export interface PendingRequestCardProps {
  approval: WorkbenchApprovalItem
  /** Gateway base for the dual-entry Workbench link. Only an http(s) value produces a link. */
  workbenchBase?: string
  /** Shown above the request in a cross-Ticket list (group chat). */
  title?: string
  delegatorName?: string
  onResolved?: (approval: WorkbenchApprovalItem) => void
}

export interface PendingRequestListProps {
  approvals: readonly WorkbenchApprovalItem[]
  workbenchBase?: string
  title?: string
  delegatorName?: string
  onResolved?: (approval: WorkbenchApprovalItem) => void
  className?: string
}

/**
 * `<gateway>/workbench?job=<encoded job>` for the job that asked, or nothing. Only `http(s)` escapes the page, the same
 * rule the server's `a2aWorkbenchLink` applies, so a `javascript:` base can never become an anchor. The URL is rebuilt from
 * the parsed origin and path, never by interpolating the raw `base`, so a quote or a query in the configured base cannot
 * reach the attribute.
 */
function workbenchLink(base: string | undefined, jobId: string | undefined): string | undefined {
  if (!base?.trim() || !jobId?.trim()) return undefined
  let url: URL
  try { url = new URL(base) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}/workbench?job=${encodeURIComponent(jobId)}`
}

/** Bounded text: a tool payload is untrusted, and it is rendered as text (never HTML), so it can never reach the DOM. */
function clip(value: string, max = TOOL_DETAIL_LIMIT): string {
  const chars = Array.from(value)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : value
}

/** The questions to render: the Workbench's structured list, or one free-text question derived from the prompt. */
function questionsOf(approval: WorkbenchApprovalItem, fallback: string): ProcessQuestionItem[] {
  if (approval.questions?.length) return approval.questions
  if (approval.kind !== 'question') return []
  return [{ id: 'answer', question: approval.question ?? fallback }]
}

/**
 * The answer map a question submission sends: a multi-select joins its labels with any custom text, while a single-select
 * sends exactly one of the two — the card clears the picked option as soon as custom text is typed (and the text as soon
 * as an option is picked), so the visible state and the submitted answer can never say different things.
 *
 * The keys are the question TEXT, never its id: `:36814` validates an `accepted` answer set against
 * `request.questions.map(question => question.question)` (`process-request.js`) and refuses any other key with
 * `invalid: Answers must address the recorded questions`. `picks` and `customs` stay keyed by `question.id`, because they
 * are this card's own per-item state rather than the wire's answer map.
 */
function answersOf(questions: readonly ProcessQuestionItem[], picks: Record<string, string[]>,
  customs: Record<string, string>): Record<string, string> {
  const answers: Record<string, string> = {}
  for (const question of questions) {
    const selected = picks[question.id] ?? []
    const custom = (customs[question.id] ?? '').trim()
    const values = question.multiSelect ? [...selected, ...(custom ? [custom] : [])] : custom ? [custom] : selected
    if (values.length) answers[question.question] = values.join(', ')
  }
  return answers
}

/**
 * Whether an accepted question carries an answer for every recorded question. `:36814` compares the answer key count with
 * the recorded question count, so a multi-question card must not submit a partial map; the fallback question derived from
 * the prompt is the only one a card can show, and an empty list leaves the old "any answer" rule.
 */
function allAnswered(questions: readonly ProcessQuestionItem[], answers: Record<string, string>): boolean {
  return questions.length
    ? questions.every(question => Boolean(answers[question.question]))
    : Object.keys(answers).length > 0
}

/**
 * One pending request. A permission (or plan) leads with the tool the remote job wants to use, so the person judges the
 * actual call rather than a summary of it. Submitting an answer calls the `:3082` relay, shows a bilingual confirmation
 * (an `already_decided` result gets its own "already settled in the Workbench" notice), and hides the card immediately.
 * The caller dismisses its matching row locally; no conversation reload is required.
 */
export function PendingRequestCard({ approval, workbenchBase, title, delegatorName, onResolved }: PendingRequestCardProps) {
  const { t, call, notify } = usePanel()
  const [busy, setBusy] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [picks, setPicks] = useState<Record<string, string[]>>({})
  const [customs, setCustoms] = useState<Record<string, string>>({})
  const [note, setNote] = useState('')
  // Radios group by `name`, and a page may render the same approval twice (the group dock and an inspector detail). The
  // request id alone would merge those two cards into one group, so one card picking "Red" would silently clear the other.
  // `useId()` is unique per mounted card, which keeps each card's answers its own; `data-request-id` still names the request.
  // It is read with the other hooks, above the early return a dismissed card takes.
  const instanceId = useId()
  if (dismissed) return null

  const questions = questionsOf(approval, t('pendingRequestQuestionFallback'))
  const answers = answersOf(questions, picks, customs)
  // The Workbench stays one click away for the job that actually asked; the answer itself still goes through this card.
  const workbench = workbenchLink(workbenchBase, approval.sourceJobId ?? approval.jobId)
  const blocked = approval.canAnswer === false
  // A permission or plan is about a concrete call: show the tool and its input before the prompt, truncated but legible.
  const tool = approval.kind === 'permission' || approval.kind === 'plan' ? approval : undefined
  const toggle = (question: ProcessQuestionItem, value: string) => {
    // A single-select question sends one value: picking an option drops the typed text so the field shows what is sent.
    if (!question.multiSelect) setCustoms(previous => (previous[question.id] ? { ...previous, [question.id]: '' } : previous))
    setPicks(previous => {
      const current = previous[question.id] ?? []
      if (!question.multiSelect) return { ...previous, [question.id]: [value] }
      return { ...previous, [question.id]: current.includes(value) ? current.filter(item => item !== value) : [...current, value] }
    })
  }
  const typeCustom = (question: ProcessQuestionItem, value: string) => {
    setCustoms(previous => ({ ...previous, [question.id]: value }))
    // Typing non-empty text into a single-select question un-picks its option: the visible radio and the sent answer agree.
    if (!question.multiSelect && value.trim()) setPicks(previous => (previous[question.id]?.length ? { ...previous, [question.id]: [] } : previous))
  }
  const submit = async (outcome: 'accepted' | 'cancelled' | 'approved' | 'rejected') => {
    if (busy || blocked) return
    const answered = approval.kind === 'question' && outcome === 'accepted'
    // An accepted question carries an answer for every recorded question; the route and `:36814` refuse a partial map.
    if (answered && !allAnswered(questions, answers)) return
    setBusy(true)
    try {
      const result = await call('POST a2a/tasks/:sourceJobId/requests/:requestId/answer', {
        sourceJobId: approval.sourceJobId ?? approval.jobId ?? '', requestId: approval.requestId,
        body: {
          outcome,
          ...answered ? { answers } : {},
          ...note.trim() ? { note: note.trim() } : {},
          // The attempt that raised the request: the Workbench refuses a stale page's answer with an `attempt_mismatch`.
          expectedAttemptId: approval.attemptId,
          kind: approval.kind,
        },
      })
      notify(result.alreadyDecided ? t('pendingRequestAlreadyDecided') : t('pendingRequestSubmitted'))
      setDismissed(true)
      onResolved?.(approval)
    } catch (error) { notify(errorText(error)) }
    finally { setBusy(false) }
  }

  return <article className="dt-pr-card" data-kind={approval.kind} data-request-id={approval.requestId} role="group"
    aria-label={t(`pendingRequestKind.${approval.kind}`)}>
    <header className="dt-pr-head">
      <Tag tone={KIND_TONE[approval.kind]}>{t(`pendingRequestKind.${approval.kind}`)}</Tag>
      {approval.escalation
        ? <Tag tone="danger" title={approval.escalation}>{t('pendingRequestEscalated', { to: approval.escalation })}</Tag>
        : null}
      {approval.sourceJobId && approval.sourceJobId !== approval.jobId
        ? <Tag tone="outline" title={approval.sourceJobId}>{t('pendingRequestSourceJob', { job: approval.sourceJobId })}</Tag>
        : null}
      {title ? <span className="dt-pr-ticket" title={title}>{t('pendingRequestForTicket', { title })}</span> : null}
      {delegatorName ? <span className="dt-pr-by">{t('pendingRequestBy', { name: delegatorName })}</span> : null}
      {approval.deadlineAt ? <span className="dt-pr-deadline">{t('a2aDeadline')} <When at={approval.deadlineAt} /></span> : null}
      {workbench ? <ExternalLink href={workbench}>{t('pendingRequestOpenWorkbench')}</ExternalLink> : null}
    </header>
    {tool && (tool.toolTitle || tool.toolDetail) ? <div className="dt-pr-tool" data-kind={tool.kind}>
      {tool.toolTitle ? <>
        <span className="dt-pr-tool-label">{t('a2aToolTitle')}</span>
        <strong className="dt-pr-tool-title" title={tool.toolTitle}>{clip(tool.toolTitle, 200)}</strong>
      </> : null}
      {tool.toolDetail ? <>
        <span className="dt-pr-tool-label">{t('a2aToolDetail')}</span>
        <pre className="dt-pr-tool-detail" title={tool.toolDetail}>{clip(tool.toolDetail)}</pre>
      </> : null}
    </div> : null}
    {approval.kind !== 'question' && approval.question ? <p className="dt-pr-prompt">{approval.question}</p> : null}
    {questions.map(question => <fieldset key={question.id} className="dt-pr-question">
      <legend>{question.header ?? question.question}</legend>
      {question.header ? <p className="dt-pr-question-text">{question.question}</p> : null}
      {question.options?.length ? <div className="dt-pr-options">
        {question.options.map(option => {
          const checked = (picks[question.id] ?? []).includes(option.label)
          return <label key={option.label} className="dt-pr-option">
            <input type={question.multiSelect ? 'checkbox' : 'radio'} name={`${instanceId}:${question.id}`}
              checked={checked} disabled={blocked} onChange={() => toggle(question, option.label)} />
            <span>{option.label}</span>
            {option.description ? <span className="dt-hint">{option.description}</span> : null}
          </label>
        })}
      </div> : null}
      <input className="dt-pr-input" aria-label={t('pendingRequestCustomAnswer')} disabled={blocked}
        placeholder={t('pendingRequestCustomPlaceholder')} maxLength={4000} value={customs[question.id] ?? ''}
        onChange={event => typeCustom(question, event.target.value)} />
    </fieldset>)}
    {approval.kind !== 'question' ? <input className="dt-pr-input" aria-label={t('pendingRequestNote')}
      placeholder={t('pendingRequestNote')} maxLength={4000} value={note} disabled={blocked}
      onChange={event => setNote(event.target.value)} /> : null}
    {blocked ? <p className="dt-hint">{t('pendingRequestCannotAnswer')}</p> : null}
    <footer className="dt-pr-actions">
      {approval.kind === 'question' ? <>
        <Button variant="primary" size="sm" disabled={busy || blocked || !allAnswered(questions, answers)}
          onClick={() => { void submit('accepted') }}>{t('pendingRequestSubmit')}</Button>
        <Button variant="outline" size="sm" disabled={busy || blocked}
          onClick={() => { void submit('cancelled') }}>{t('pendingRequestCancel')}</Button>
      </> : <>
        <Button variant="primary" size="sm" disabled={busy || blocked}
          onClick={() => { void submit('approved') }}>{t('pendingRequestApprove')}</Button>
        <Button variant="outline" size="sm" disabled={busy || blocked}
          onClick={() => { void submit('rejected') }}>{t('pendingRequestReject')}</Button>
      </>}
    </footer>
  </article>
}

/** Every open approval of one group chat (or of one job), docked inline above its composer. */
export function PendingRequestList({ approvals, workbenchBase, title, delegatorName, onResolved, className }: PendingRequestListProps) {
  const { t } = usePanel()
  if (!approvals.length) return null
  return <div className={className ? `dt-pr-list ${className}` : 'dt-pr-list'} role="region" aria-label={t('pendingRequestRegion')}>
    {approvals.map(approval => <PendingRequestCard key={`${approval.sourceJobId ?? approval.jobId ?? ''}:${approval.requestId}`}
      approval={approval} workbenchBase={workbenchBase} title={title} delegatorName={delegatorName} onResolved={onResolved} />)}
  </div>
}
