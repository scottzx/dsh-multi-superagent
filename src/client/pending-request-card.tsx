/**
 * Inline answer card for an open A2A process request: a structured `question`, a `permission`, or a `plan`.
 *
 * The card is the `:3082` half of the dual-entry UX: a person answers here, and the trusted same-origin relay posts the
 * answer to the Workbench answers route as `decidedBy: { kind: 'person' }`. It never calls an agent RPC, and an
 * `already_decided` answer is treated as an idempotent success and dismissed at once.
 */
import { useState } from 'react'
import type { PendingProcessRequest, ProcessQuestionItem, ProcessRequestKind } from '../core/model.ts'
import { Button, Tag, type TagTone } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'
import { ExternalLink } from './widgets.tsx'

/** Tone of each kind's tag: a question is a person's warning, a permission the riskiest, a plan informational. */
const KIND_TONE: Record<ProcessRequestKind, TagTone> = { question: 'warning', permission: 'danger', plan: 'info' }

/** One request to render, with the Ticket and job facts a cross-Ticket list (the group chat) needs. */
export interface PendingRequestEntry {
  ticketId: string
  request: PendingProcessRequest
  /** The Ticket's delegation job, used for the Workbench link when the request names no `sourceJobId`. */
  jobId?: string
  /** The Workbench link the server already projected for the job that asked; preferred over a locally built one. */
  workbenchUrl?: string
  /** Shown above the request in a cross-Ticket list. */
  title?: string
  delegatorName?: string
}

export interface PendingRequestCardProps extends PendingRequestEntry {
  /** Gateway base for the dual-entry Workbench link. Only an `http(s)` value produces a link. */
  workbenchBase?: string
  /** Reload the surrounding view and dismiss the card once the answer was accepted or already decided. */
  onResolved?: () => void
}

export interface PendingRequestListProps {
  entries: readonly PendingRequestEntry[]
  workbenchBase?: string
  onResolved?: () => void
  className?: string
}

/** A link the page may render: an `http(s)` URL and nothing else, whatever the caller supplied. */
function httpLink(href: string | undefined): string | undefined {
  if (!href?.trim()) return undefined
  try {
    const url = new URL(href)
    return url.protocol === 'http:' || url.protocol === 'https:' ? href : undefined
  } catch { return undefined }
}

/**
 * `<gateway>/workbench?job=<encoded job>` for the job that asked, or nothing. Only `http(s)` escapes the page: the same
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

/** The questions to render: the gateway's structured list, or one free-text question derived from the prompt. */
function questionsOf(request: PendingProcessRequest, fallback: string): ProcessQuestionItem[] {
  if (request.questions?.length) return request.questions
  if (request.kind !== 'question') return []
  return [{ id: 'answer', question: request.prompt ?? request.summary ?? fallback }]
}

/**
 * The answer map a question submission sends: a multi-select joins its labels with any custom text, while a single-select
 * sends exactly one of the two — the card clears the picked option as soon as custom text is typed (and the text as soon as
 * an option is picked), so the visible state and the submitted answer can never say different things.
 */
function answersOf(questions: readonly ProcessQuestionItem[], picks: Record<string, string[]>,
  customs: Record<string, string>): Record<string, string> {
  const answers: Record<string, string> = {}
  for (const question of questions) {
    const selected = picks[question.id] ?? []
    const custom = (customs[question.id] ?? '').trim()
    const values = question.multiSelect ? [...selected, ...(custom ? [custom] : [])] : custom ? [custom] : selected
    if (values.length) answers[question.id] = values.join(', ')
  }
  return answers
}

/**
 * One pending request. Submitting an answer calls the `:3082` relay, shows a bilingual confirmation (an `already_decided`
 * result gets its own "already settled in the Workbench" notice), and hides the card immediately while the view reloads.
 */
export function PendingRequestCard({ ticketId, request, jobId, workbenchUrl, title, delegatorName, workbenchBase, onResolved }: PendingRequestCardProps) {
  const { t, call, notify } = usePanel()
  const [busy, setBusy] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const [picks, setPicks] = useState<Record<string, string[]>>({})
  const [customs, setCustoms] = useState<Record<string, string>>({})
  const [note, setNote] = useState('')
  if (dismissed) return null

  const questions = questionsOf(request, t('pendingRequestQuestionFallback'))
  const answers = answersOf(questions, picks, customs)
  // The server's link already names the job that asked; the local one is only the fallback when it projected none.
  const workbench = httpLink(workbenchUrl) ?? workbenchLink(workbenchBase, request.sourceJobId ?? jobId)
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
    if (busy) return
    const answered = request.kind === 'question' && outcome === 'accepted'
    // An accepted question always carries at least one answer; the route refuses one that does not.
    if (answered && !Object.keys(answers).length) return
    setBusy(true)
    try {
      const result = await call('POST tickets/:id/requests/:requestId/answer', {
        id: ticketId, requestId: request.requestId,
        body: {
          outcome,
          ...answered ? { answers } : {},
          ...note.trim() ? { note: note.trim() } : {},
          // The child job that actually asked, so the relay posts to its Workbench task rather than the parent's.
          ...request.sourceJobId ? { sourceJobId: request.sourceJobId } : {},
        },
      })
      notify(result.alreadyDecided ? t('pendingRequestAlreadyDecided') : t('pendingRequestSubmitted'))
      setDismissed(true)
      onResolved?.()
    } catch (error) { notify(errorText(error)) }
    finally { setBusy(false) }
  }

  return <article className="dt-pr-card" data-kind={request.kind} role="group" aria-label={t(`pendingRequestKind.${request.kind}`)}>
    <header className="dt-pr-head">
      <Tag tone={KIND_TONE[request.kind]}>{t(`pendingRequestKind.${request.kind}`)}</Tag>
      {request.sourceJobId && request.sourceJobId !== jobId
        ? <Tag tone="outline" title={request.sourceJobId}>{t('pendingRequestSourceJob', { job: request.sourceJobId })}</Tag>
        : null}
      {title ? <span className="dt-pr-ticket" title={title}>{t('pendingRequestForTicket', { title })}</span> : null}
      {delegatorName ? <span className="dt-pr-by">{t('pendingRequestBy', { name: delegatorName })}</span> : null}
      {workbench ? <ExternalLink href={workbench}>{t('pendingRequestOpenWorkbench')}</ExternalLink> : null}
    </header>
    {request.kind !== 'question' && (request.prompt ?? request.summary)
      ? <p className="dt-pr-prompt">{request.prompt ?? request.summary}</p>
      : null}
    {questions.map(question => <fieldset key={question.id} className="dt-pr-question">
      <legend>{question.header ?? question.question}</legend>
      {question.header ? <p className="dt-pr-question-text">{question.question}</p> : null}
      {question.options?.length ? <div className="dt-pr-options">
        {question.options.map(option => {
          const checked = (picks[question.id] ?? []).includes(option.label)
          return <label key={option.label} className="dt-pr-option">
            {/* Scoped by Ticket as well as request: two Tickets may carry the same request id, and both cards share one page. */}
            <input type={question.multiSelect ? 'checkbox' : 'radio'} name={`${ticketId}:${request.requestId}:${question.id}`}
              checked={checked} onChange={() => toggle(question, option.label)} />
            <span>{option.label}</span>
            {option.description ? <span className="dt-hint">{option.description}</span> : null}
          </label>
        })}
      </div> : null}
      <input className="dt-pr-input" aria-label={t('pendingRequestCustomAnswer')}
        placeholder={t('pendingRequestCustomPlaceholder')} maxLength={4000} value={customs[question.id] ?? ''}
        onChange={event => typeCustom(question, event.target.value)} />
    </fieldset>)}
    {request.kind !== 'question' ? <input className="dt-pr-input" aria-label={t('pendingRequestNote')}
      placeholder={t('pendingRequestNote')} maxLength={4000} value={note}
      onChange={event => setNote(event.target.value)} /> : null}
    <footer className="dt-pr-actions">
      {request.kind === 'question' ? <>
        <Button variant="primary" size="sm" disabled={busy || !Object.keys(answers).length}
          onClick={() => { void submit('accepted') }}>{t('pendingRequestSubmit')}</Button>
        <Button variant="outline" size="sm" disabled={busy}
          onClick={() => { void submit('cancelled') }}>{t('pendingRequestCancel')}</Button>
      </> : <>
        <Button variant="primary" size="sm" disabled={busy}
          onClick={() => { void submit('approved') }}>{t('pendingRequestApprove')}</Button>
        <Button variant="outline" size="sm" disabled={busy}
          onClick={() => { void submit('rejected') }}>{t('pendingRequestReject')}</Button>
      </>}
    </footer>
  </article>
}

/** Every open request of one Ticket, or of a whole group chat, docked inline above its composer. */
export function PendingRequestList({ entries, workbenchBase, onResolved, className }: PendingRequestListProps) {
  const { t } = usePanel()
  if (!entries.length) return null
  return <div className={className ? `dt-pr-list ${className}` : 'dt-pr-list'} role="region" aria-label={t('pendingRequestRegion')}>
    {entries.map(entry => <PendingRequestCard key={`${entry.ticketId}:${entry.request.requestId}`} {...entry}
      workbenchBase={workbenchBase} onResolved={onResolved} />)}
  </div>
}
