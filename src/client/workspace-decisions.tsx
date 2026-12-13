/** Pending workspace decisions: promote, save as a Stage 1 template, or ignore for a silence window. */
import { useState } from 'react'
import { Button, Input } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText } from './text.ts'
import { notifyWorkspaceChanged } from './a2a-live.ts'
import { fetchWorkspaceDecisions, submitWorkspaceDecision, useWorkspaceQuery, type WorkspaceDecisionChoice, type WorkspaceDecisionView } from './workspace-model.ts'

export function StageSignals() {
  const { t, call, notify } = usePanel()
  const query = useWorkspaceQuery('workspace-signals', async caller => {
    const loose = caller as unknown as (route: string, request?: { id?: string; body?: unknown }) => Promise<{ signals?: Array<{ id: string; kind: string; cwd: string; status: string }> }>
    return loose('GET workspace-signals')
  })
  const signals = query.data?.signals ?? []
  const pending = signals.filter(signal => signal.kind === 'downgrade-candidate' && signal.status === 'pending')
  const reverted = signals.filter(signal => signal.kind === 'revert-to-stage0' && signal.status === 'applied')
  if (query.loading || query.unavailable || (!pending.length && !reverted.length)) return null
  const resolve = async (id: string, action: 'confirm' | 'dismiss') => {
    try {
      await (call as unknown as (route: string, request: { id: string; body: unknown }) => Promise<unknown>)('POST workspace-signals/:id', { id, body: { action } })
      notifyWorkspaceChanged()
    } catch (error) { notify(errorText(error)) }
  }
  return <section className="dt-ws-decisions" aria-label={t('stageSignalsTitle')}>
    {reverted.map(signal => <p key={signal.id}>{t('stageRevertApplied', { cwd: signal.cwd })}</p>)}
    {pending.map(signal => <p key={signal.id}>{t('stageDowngradeCandidate', { cwd: signal.cwd })}
      <Button onClick={() => { void resolve(signal.id, 'confirm') }}>{t('stageDowngradeConfirm')}</Button>
      <Button variant="ghost" onClick={() => { void resolve(signal.id, 'dismiss') }}>{t('stageDowngradeDismiss')}</Button></p>)}
  </section>
}

export function WorkspaceDecisions() {
  const { t } = usePanel()
  const query = useWorkspaceQuery('workspace-decisions', fetchWorkspaceDecisions)
  const pending = (query.data?.decisions ?? []).filter(decision => !decision.status || decision.status === 'pending')
  if (query.loading || query.unavailable || pending.length === 0) return null
  return <section className="dt-ws-decisions" aria-label={t('workspaceDecisionsTitle')}>
    <h2 className="dt-ws-decisions-title">{t('workspaceDecisionsTitle')}<span className="dt-count">{pending.length}</span></h2>
    <ul className="dt-ws-decision-list">
      {pending.map(decision => <DecisionCard key={decision.id} decision={decision} />)}
    </ul>
  </section>
}

function silenceMs(value: string): number | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function DecisionCard({ decision }: { decision: WorkspaceDecisionView }) {
  const { t, call, notify } = usePanel()
  const [silence, setSilence] = useState('')
  const [ignoreError, setIgnoreError] = useState(false)
  const [busy, setBusy] = useState(false)
  const submit = async (choice: WorkspaceDecisionChoice) => {
    const ms = silenceMs(silence)
    if (choice === 'ignore' && ms === undefined) { setIgnoreError(true); return }
    setIgnoreError(false)
    setBusy(true)
    try {
      await submitWorkspaceDecision(call, decision.id, choice === 'ignore' && ms !== undefined ? { choice, silenceMs: ms } : { choice })
      notifyWorkspaceChanged()
    } catch (error) {
      notify(errorText(error))
    } finally { setBusy(false) }
  }
  return <li className="dt-ws-decision" data-decision-id={decision.id}>
    <div className="dt-ws-decision-cwd dt-mono" title={decision.cwd}>{decision.cwd}</div>
    {decision.summary && <p className="dt-ws-decision-summary">{decision.summary}</p>}
    <div className="dt-ws-decision-jobs" title={decision.triggerJobIds.join(', ')}>
      <span className="dt-ws-decision-jobs-label">{t('workspaceDecisionJobs')}</span>
      {decision.triggerJobIds.length ? decision.triggerJobIds.join(', ') : t('empty')}
    </div>
    <div className="dt-ws-decision-choices" role="group" aria-label={t('workspaceDecisionsTitle')}>
      <Button variant="primary" size="sm" data-choice="promote" disabled={busy} onClick={() => { void submit('promote') }}>
        {t('workspaceChoicePromote')}
      </Button>
      <Button variant="outline" size="sm" data-choice="stage1-template" disabled={busy} onClick={() => { void submit('stage1-template') }}>
        {t('workspaceChoiceTemplate')}
      </Button>
      <Button variant="ghost" size="sm" data-choice="ignore" disabled={busy} onClick={() => { void submit('ignore') }}>
        {t('workspaceChoiceIgnore')}
      </Button>
    </div>
    <label className="dt-field dt-ws-silence">{t('workspaceSilenceMs')}
      <Input value={silence} inputMode="numeric" aria-label={t('workspaceSilenceMs')} placeholder={t('workspaceSilencePlaceholder')}
        onChange={event => { setSilence(event.target.value); setIgnoreError(false) }} />
    </label>
    {ignoreError && <p className="dt-error" role="alert">{t('workspaceSilenceRequired')}</p>}
  </li>
}
