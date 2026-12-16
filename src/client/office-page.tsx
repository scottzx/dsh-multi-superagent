/** Wave 5 (Option I): Unattended 2.5D Command Office workspace with live operational drill-down and zero extra polling. */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { TeamSummary } from '../app/views/teams.ts'
import { useA2ALive } from './a2a-live.ts'
import { Button, Icon } from './controls.tsx'
import { KittenPreview, type KittenState } from './office-kittens.tsx'
import {
  buildOfficeModel,
  type AgentActivityState,
  type OfficeAttentionItem,
  type OfficeFilter,
  type OfficeProjectZone,
  type OfficeTempDesk,
  type TempDeskState,
} from './office-model.ts'
import { OfficeScene, type OfficeSceneLabels, type OfficeSelection } from './office-scene.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { errorText, teamName, type T } from './text.ts'
import { fetchWorkspaceRoster, useWorkspaceQuery } from './workspace-model.ts'
import officeStyles from './office.css?raw'

export interface OfficePageProps {
  sessions?: Pick<ISessions, 'list'>
  onSwitchAttended?: () => void
  openGroupChat?: (teamId: string) => void
}

const ZOOM_STEPS = [0.75, 1, 1.25, 1.5] as const

/** Subscribe to a DSH host store without introducing any polling timer. */
function useTick(source: { subscribe(listener: () => void): () => void } | undefined): void {
  const [, bump] = useState(0)
  useEffect(() => typeof source?.subscribe === 'function' ? source.subscribe(() => bump(value => value + 1)) : undefined, [source])
}

function stateLabel(t: T, state: AgentActivityState | TempDeskState): string {
  if (state === 'working') return t('officeStateWorking')
  if (state === 'chat') return t('officeStateChat')
  if (state === 'attention') return t('officeStateAttention')
  if (state === 'done') return t('officeStateDone')
  if (state === 'queued') return t('officeStateQueued')
  return t('officeStateIdle')
}

function deskPreviewState(state: TempDeskState): KittenState {
  if (state === 'attention') return 'attention'
  if (state === 'working') return 'working'
  return 'idle'
}

function alertKindLabel(t: T, kind: OfficeAttentionItem['kind']): string {
  if (kind === 'question') return t('officeAlertQuestion')
  if (kind === 'approval') return t('officeAlertApproval')
  if (kind === 'failed') return t('officeAlertFailed')
  if (kind === 'blocked') return t('officeAlertBlocked')
  return t('officeAlertSystem')
}

export function OfficePage({ sessions, onSwitchAttended, openGroupChat }: OfficePageProps) {
  const { t, call, navigate, openSession, notify } = usePanel()
  const { state, reload: reloadState, restarts } = usePanelData()
  useTick(sessions?.list)

  const [filter, setFilter] = useState<OfficeFilter>('all')
  const [zoomIndex, setZoomIndex] = useState(1)
  const [reducedMotion, setReducedMotion] = useState(false)
  const [selection, setSelection] = useState<OfficeSelection>()
  const [teams, setTeams] = useState<TeamSummary[]>([])

  // Read workspace roster once on mount + SSE workspace_decision event (no interval).
  const rosterQuery = useWorkspaceQuery('office-roster', fetchWorkspaceRoster)

  // Read teams once on mount and on restart/manual reload (reuses sharedEtagCache, no interval).
  const loadTeams = useCallback(() => {
    let active = true
    call('GET teams').then(res => {
      if (active && Array.isArray(res?.teams)) setTeams(res.teams)
    }).catch(() => {})
    return () => { active = false }
  }, [call])

  useEffect(() => loadTeams(), [loadTeams, restarts])

  // Subscribe to live A2A tasks & approvals for every active superagent Session via one shared SSE stream.
  const originSessionIds = useMemo(() => {
    const ids = new Set<string>()
    if (state?.businessSessionId) ids.add(state.businessSessionId)
    for (const member of state?.superagents ?? []) {
      if (member.role === 'human' || member.resident === false || member.disabled) continue
      ids.add(member.sessionId || member.id)
    }
    return [...ids]
  }, [state?.businessSessionId, state?.superagents])

  const live = useA2ALive({ originSessionIds, enabled: originSessionIds.length > 0 })

  const model = useMemo(() => buildOfficeModel({
    state,
    rosterView: rosterQuery.data,
    teams,
    a2aTasks: live.tasks,
    approvals: live.approvals,
    sessions,
  }), [state, rosterQuery.data, teams, live.tasks, live.approvals, sessions])

  const zoom = ZOOM_STEPS[zoomIndex] ?? 1

  const openDirect = useCallback((sessionId: string | undefined) => {
    if (!sessionId) return
    openSession(sessionId).catch(failure => notify(errorText(failure)))
  }, [openSession, notify])

  const openTicket = useCallback((ticketId: string) => {
    navigate({ page: 'execution', id: ticketId })
  }, [navigate])

  const refreshAll = useCallback(() => {
    void reloadState()
    rosterQuery.reload()
    live.reload()
    loadTeams()
  }, [reloadState, rosterQuery, live, loadTeams])

  const sceneLabels: OfficeSceneLabels = useMemo(() => ({
    canvasAriaLabel: t('officeCanvasAria'),
    commandDeckTitle: t('officeDeckTitle'),
    tempPoolTitle: t('officeTempPoolTitle'),
    tempPoolStandby: t('officeTempPoolStandby'),
    zonesEmpty: t('officeZonesEmpty'),
    sourceFeishuScreen: t('officeSourceFeishuScreen'),
    sourceGithubCabinet: t('officeSourceGithubCabinet'),
    bobBadgeName: `${model.commandDeck.bob.name} · ${t('officeBobShortRole')}`,
    aliceBadgeName: `${model.commandDeck.alice.name} · ${t('officeAliceShortRole')}`,
    loungeTitle: t('officeLoungeTitle'),
    loungeJogging: (count: number) => t('officeLoungeJogging', { count }),
    loungeAllHands: t('officeLoungeAllHands'),
    loungeCatTree: t('officeLoungeCatTree'),
    bobLabel: `${model.commandDeck.bob.name} · ${stateLabel(t, model.commandDeck.bob.state)}`,
    aliceLabel: `${model.commandDeck.alice.name} · ${stateLabel(t, model.commandDeck.alice.state)}`,
    loungeAria: `${t('officeLoungeTitle')} · ${model.lounge.idleCount}`,
    zoneAria: (zone: OfficeProjectZone) => `${zone.name} · ${stateLabel(t, zone.pmState)}`,
    deskAria: (desk: OfficeTempDesk) => `${desk.title} · ${desk.executor.toUpperCase()} · ${stateLabel(t, desk.state)}`,
    overflowMore: (count: number) => t('officeTempOverflow', { count }),
  }), [t, model.commandDeck.bob.name, model.commandDeck.bob.state, model.commandDeck.alice.name, model.commandDeck.alice.state, model.lounge.idleCount])

  const selectedZone = selection?.kind === 'zone'
    ? model.projectZones.find(zone => zone.id === selection.id)
    : undefined
  const selectedDesk = selection?.kind === 'desk'
    ? model.tempPool.find(desk => desk.id === selection.id)
    : undefined

  const handleAlertClick = (item: OfficeAttentionItem) => {
    if (item.ticketId) { openTicket(item.ticketId); return }
    if (item.sessionId) { openDirect(item.sessionId); return }
    if (item.workbenchUrl) { window.open(item.workbenchUrl, '_blank', 'noopener,noreferrer'); return }
    navigate({ page: 'overview' })
  }

  return (
    <div className={reducedMotion ? 'dt-off-shell motion-paused' : 'dt-off-shell'} data-reduced-motion={reducedMotion ? 'true' : undefined}>
      <style>{officeStyles}</style>

      {/* Top Command Bar */}
      <header className="dt-off-header">
        <div className="dt-off-brand">
          <h1 className="dt-off-title">
            <Icon name="office" size={17} />
            <span>{t('officeTitle')}</span>
          </h1>
          <span className="dt-off-live-pill" data-paused={model.commandDeck.paused ? 'true' : undefined}>
            <span className="dt-off-live-dot" aria-hidden="true" />
            <span>
              {model.commandDeck.paused
                ? t('officeStatusPaused')
                : t('officeStatusLive', { active: model.metrics.activeDesks })}
            </span>
          </span>
        </div>

        <div className="dt-off-controls">
          {/* Filter segmented pills */}
          <div className="dt-off-filters" role="group" aria-label={t('officeFilterLabel')}>
            {(['all', 'busy', 'attention'] as const).map(value => (
              <button
                key={value}
                type="button"
                className="dt-off-filter-btn"
                data-office-filter={value}
                aria-pressed={filter === value}
                onClick={() => setFilter(value)}
              >
                {value === 'all' ? t('officeFilterAll') : value === 'busy' ? t('officeFilterBusy') : t('officeFilterAttention')}
              </button>
            ))}
          </div>

          {/* Zoom controls */}
          <div className="dt-off-zoom" role="group" aria-label={t('officeZoomLabel')}>
            <button
              type="button"
              className="dt-off-zoom-btn"
              data-office-zoom="out"
              aria-label={t('officeZoomOut')}
              disabled={zoomIndex <= 0}
              onClick={() => setZoomIndex(index => Math.max(0, index - 1))}
            >−</button>
            <button
              type="button"
              className="dt-off-zoom-btn dt-off-zoom-val"
              data-office-zoom="reset"
              aria-label={t('officeZoomReset')}
              onClick={() => setZoomIndex(1)}
            >{Math.round(zoom * 100)}%</button>
            <button
              type="button"
              className="dt-off-zoom-btn"
              data-office-zoom="in"
              aria-label={t('officeZoomIn')}
              disabled={zoomIndex >= ZOOM_STEPS.length - 1}
              onClick={() => setZoomIndex(index => Math.min(ZOOM_STEPS.length - 1, index + 1))}
            >+</button>
          </div>

          {/* Reduced motion toggle */}
          <button
            type="button"
            className="dt-off-motion-btn"
            data-office-motion="toggle"
            aria-pressed={reducedMotion}
            onClick={() => setReducedMotion(value => !value)}
          >
            <Icon name={reducedMotion ? 'play' : 'pause'} size={12} />
            <span>{reducedMotion ? t('officeMotionPaused') : t('officeMotionOn')}</span>
          </button>

          <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />}
            aria-label={t('officeRefresh')} title={t('officeRefresh')} onClick={refreshAll} />

          {onSwitchAttended && (
            <Button variant="primary" size="sm" data-office-switch-attended="true" onClick={onSwitchAttended}>
              {t('officeSwitchToAttended')}
            </Button>
          )}
        </div>
      </header>

      {/* Main Split: 2.5D Isometric Stage + Compact Ops Overlay */}
      <div className="dt-off-layout">
        <section className="dt-off-stage" aria-label={t('officeCanvasAria')}>
          <div className="dt-off-canvas-wrap" data-fit={zoom === 1 ? 'auto' : 'zoomed'}>
            <OfficeScene
              model={model}
              selection={selection}
              onSelect={setSelection}
              filter={filter}
              zoom={zoom}
              reducedMotion={reducedMotion}
              labels={sceneLabels}
            />
          </div>

          <div className="dt-off-legend" aria-hidden="true">
            <span className="dt-off-legend-item"><span className="dt-off-swatch" data-kind="working" />{t('officeLegendWorking')}</span>
            <span className="dt-off-legend-item"><span className="dt-off-swatch" data-kind="chat" />{t('officeLegendChat')}</span>
            <span className="dt-off-legend-item"><span className="dt-off-swatch" data-kind="attention" />{t('officeLegendAttention')}</span>
            <span className="dt-off-legend-item"><span className="dt-off-swatch" data-kind="done" />{t('officeLegendDone')}</span>
            <span className="dt-off-legend-item"><span className="dt-off-swatch" data-kind="idle" />{t('officeLegendIdle')}</span>
            <span className="dt-off-legend-tag">{t('officeLegendVector')}</span>
          </div>
        </section>

        <aside className="dt-off-ops" aria-label={t('officeOpsAria')}>
          {/* 1. 4-Card Compact Operational Metrics */}
          <div className="dt-off-kpis">
            <button type="button" className="dt-off-kpi" data-kpi="active"
              data-tone={model.metrics.activeDesks > 0 ? 'active' : undefined}
              onClick={() => setFilter(current => current === 'busy' ? 'all' : 'busy')}>
              <span className="dt-off-kpi-val">{model.metrics.activeDesks}</span>
              <span className="dt-off-kpi-label">{t('officeKpiActive')}</span>
            </button>
            <button type="button" className="dt-off-kpi" data-kpi="projects"
              onClick={() => setFilter('all')}>
              <span className="dt-off-kpi-val">{model.metrics.projectCount}</span>
              <span className="dt-off-kpi-label">{t('officeKpiProjects')}</span>
            </button>
            <button type="button" className="dt-off-kpi" data-kpi="attention"
              data-tone={model.metrics.attentionCount > 0 ? 'alert' : undefined}
              onClick={() => setFilter(current => current === 'attention' ? 'all' : 'attention')}>
              <span className="dt-off-kpi-val">{model.metrics.attentionCount}</span>
              <span className="dt-off-kpi-label">{t('officeKpiAttention')}</span>
            </button>
            <button type="button" className="dt-off-kpi" data-kpi="completed"
              onClick={() => navigate({ page: 'execution', query: { filter: 'ended' } })}>
              <span className="dt-off-kpi-val">{model.metrics.completedCount}</span>
              <span className="dt-off-kpi-label">{t('officeKpiCompleted')}</span>
            </button>
          </div>

          {/* 2. Selected Object Focus Card */}
          <section className="dt-off-card dt-off-focus" aria-label={t('officeFocusTitle')}>
            {selection?.kind === 'bob' && <>
              <div className="dt-off-focus-hero">
                <div className="dt-off-preview-box">
                  <KittenPreview role="bob" state={model.commandDeck.bob.state} size={50} alertCount={model.commandDeck.bob.attentionCount} />
                </div>
                <div className="dt-off-focus-info">
                  <div className="dt-off-card-head">
                    <h2 className="dt-off-card-title">{model.commandDeck.bob.name} · {t('bobBadge')}</h2>
                    <span className="dt-off-pill" data-tone={model.commandDeck.bob.state}>{stateLabel(t, model.commandDeck.bob.state)}</span>
                  </div>
                  <p className="dt-off-card-sub">{t('bobSessionHint')}</p>
                </div>
              </div>
              <div className="dt-off-actions">
                <button type="button" className="dt-off-link-btn" disabled={!model.commandDeck.bob.sessionId}
                  onClick={() => openDirect(model.commandDeck.bob.sessionId)}>
                  <Icon name="session" size={13} />
                  <span>{t('officeOpenDirect')}</span>
                </button>
              </div>
            </>}

            {selection?.kind === 'alice' && <>
              <div className="dt-off-focus-hero">
                <div className="dt-off-preview-box">
                  <KittenPreview role="alice" state={model.commandDeck.alice.state} size={50} alertCount={model.commandDeck.alice.attentionCount} />
                </div>
                <div className="dt-off-focus-info">
                  <div className="dt-off-card-head">
                    <h2 className="dt-off-card-title">{model.commandDeck.alice.name} · {t('officeAliceRole')}</h2>
                    <span className="dt-off-pill" data-tone={model.commandDeck.alice.state}>{stateLabel(t, model.commandDeck.alice.state)}</span>
                  </div>
                  <div className="dt-off-meta-row">
                    {model.commandDeck.sources.map(src => (
                      <span key={src.id} className="dt-off-pill"
                        data-tone={src.state === 'ok' ? 'done' : src.state === 'error' ? 'attention' : undefined}>
                        {src.id === 'feishu' ? t('officeSourceFeishu') : t('officeSourceGithub')} · {src.state.toUpperCase()}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
              <div className="dt-off-actions">
                <button type="button" className="dt-off-link-btn" disabled={!model.commandDeck.alice.sessionId}
                  onClick={() => openDirect(model.commandDeck.alice.sessionId)}>
                  <Icon name="session" size={13} />
                  <span>{t('officeOpenDirect')}</span>
                </button>
              </div>
            </>}

            {selectedZone && <>
              <div className="dt-off-focus-hero">
                <div className="dt-off-preview-box">
                  <KittenPreview role="pm" state={selectedZone.pmState} size={50} alertCount={selectedZone.attentionCount} />
                </div>
                <div className="dt-off-focus-info">
                  <div className="dt-off-card-head">
                    <h2 className="dt-off-card-title">{selectedZone.name}</h2>
                    <span className="dt-off-pill" data-tone={selectedZone.pmState}>{stateLabel(t, selectedZone.pmState)}</span>
                  </div>
                  <div className="dt-off-meta-row">
                    <span>{selectedZone.cwdBasename}</span>
                    <span>·</span>
                    <span>{t('officeZoneCounts', { active: selectedZone.activeCount, attention: selectedZone.attentionCount, done: selectedZone.completedCount })}</span>
                  </div>
                </div>
              </div>
              {selectedZone.latestSummary && <p className="dt-off-card-sub">{selectedZone.latestSummary}</p>}
              {selectedZone.assistants.length > 0 && (
                <ul className="dt-off-assistants">
                  {selectedZone.assistants.map(assistant => (
                    <li key={assistant.id} className="dt-off-assistant-row">
                      <span>{assistant.name}</span>
                      {assistant.sessionId ? (
                        <button type="button" className="dt-off-link-btn" onClick={() => openDirect(assistant.sessionId)}>
                          {t('officeOpenDirect')}
                        </button>
                      ) : <span className="dt-off-pill" data-tone={assistant.state}>{stateLabel(t, assistant.state)}</span>}
                    </li>
                  ))}
                </ul>
              )}
              <div className="dt-off-actions">
                {selectedZone.sessionId && (
                  <button type="button" className="dt-off-link-btn" data-office-action="direct"
                    onClick={() => openDirect(selectedZone.sessionId)}>
                    <Icon name="session" size={13} />
                    <span>{t('officeOpenDirect')}</span>
                  </button>
                )}
                {selectedZone.teamId && openGroupChat && (
                  <button type="button" className="dt-off-link-btn" data-office-action="group"
                    onClick={() => openGroupChat(selectedZone.teamId!)}>
                    <Icon name="users" size={13} />
                    <span>{t('officeOpenGroup', { name: teamName(t, { id: selectedZone.teamId, name: selectedZone.teamName ?? selectedZone.name }) })}</span>
                  </button>
                )}
              </div>
            </>}

            {selectedDesk && <>
              <div className="dt-off-focus-hero">
                <div className="dt-off-preview-box">
                  <KittenPreview
                    role={selectedDesk.executor === 'a2a' ? 'worker-a2a' : 'worker-dsh'}
                    state={deskPreviewState(selectedDesk.state)}
                    size={50}
                    alertCount={selectedDesk.pendingCount}
                  />
                </div>
                <div className="dt-off-focus-info">
                  <div className="dt-off-card-head">
                    <h2 className="dt-off-card-title">{selectedDesk.title}</h2>
                    <span className="dt-off-pill" data-tone={selectedDesk.state}>{stateLabel(t, selectedDesk.state)}</span>
                  </div>
                  <div className="dt-off-meta-row">
                    <span className="dt-off-pill">{selectedDesk.executor.toUpperCase()}</span>
                    {selectedDesk.ownerName && <span>{selectedDesk.ownerName}</span>}
                    <span>· {selectedDesk.stage}</span>
                  </div>
                </div>
              </div>
              <div className="dt-off-actions">
                {selectedDesk.ticketId && (
                  <button type="button" className="dt-off-link-btn" data-office-action="ticket"
                    onClick={() => openTicket(selectedDesk.ticketId!)}>
                    <Icon name="review" size={13} />
                    <span>{t('officeOpenTicket')}</span>
                  </button>
                )}
                {selectedDesk.sessionId && (
                  <button type="button" className="dt-off-link-btn" data-office-action="direct"
                    onClick={() => openDirect(selectedDesk.sessionId)}>
                    <Icon name="session" size={13} />
                    <span>{t('officeOpenDirect')}</span>
                  </button>
                )}
                {selectedDesk.workbenchUrl && (
                  <a className="dt-off-link-btn" data-office-action="workbench" href={selectedDesk.workbenchUrl} target="_blank" rel="noopener noreferrer">
                    <Icon name="external" size={13} />
                    <span>{t('officeOpenWorkbench')}</span>
                  </a>
                )}
              </div>
            </>}

            {selection?.kind === 'lounge' && <>
              <div className="dt-off-focus-hero">
                <div className="dt-off-preview-box">
                  <KittenPreview role="worker-dsh" state={model.lounge.runnerActive ? 'done' : 'idle'} size={50} showDesk={false} />
                </div>
                <div className="dt-off-focus-info">
                  <div className="dt-off-card-head">
                    <h2 className="dt-off-card-title">{t('officeLoungeTitle')}</h2>
                    <span className="dt-off-pill" data-tone={model.lounge.runnerActive ? 'done' : undefined}>
                      {model.lounge.runnerActive ? t('officeLoungeJogging', { count: model.lounge.idleCount }) : t('officeLoungeAllHands')}
                    </span>
                  </div>
                  <p className="dt-off-card-sub">{t('officeLoungeDesc')}</p>
                </div>
              </div>
              {model.lounge.standbyNames.length > 0 && (
                <div className="dt-off-meta-row">
                  {model.lounge.standbyNames.map(name => (
                    <span key={name} className="dt-off-pill">{name}</span>
                  ))}
                </div>
              )}
            </>}

            {!selection || (selection.kind === 'zone' && !selectedZone) || (selection.kind === 'desk' && !selectedDesk) ? (
              <>
                <div className="dt-off-card-head">
                  <h2 className="dt-off-card-title">{t('officeFocusTitle')}</h2>
                </div>
                <p className="dt-off-empty">{t('officeSelectHint')}</p>
              </>
            ) : null}
          </section>

          {/* 3. Attention Quick Queue */}
          <section className="dt-off-card" aria-label={t('officeAlertsTitle')}>
            <div className="dt-off-card-head">
              <h2 className="dt-off-card-title">{t('officeAlertsTitle')}</h2>
              <span className="dt-off-pill" data-tone={model.metrics.attentionCount > 0 ? 'attention' : 'done'}>
                {model.metrics.attentionCount}
              </span>
            </div>
            {model.metrics.attentionItems.length === 0 ? (
              <p className="dt-off-empty">{t('officeAlertsEmpty')}</p>
            ) : (
              <ul className="dt-off-alerts">
                {model.metrics.attentionItems.map(item => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="dt-off-alert-btn"
                      data-severity={item.severity}
                      data-office-alert={item.id}
                      onClick={() => handleAlertClick(item)}
                    >
                      <span className="dt-off-alert-top">
                        <span>{alertKindLabel(t, item.kind)}</span>
                        {item.sourceLabel && <span>{item.sourceLabel}</span>}
                      </span>
                      <span className="dt-off-alert-title">{item.title}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  )
}
