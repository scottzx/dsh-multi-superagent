/**
 * Host adapter for the unattended Command Office module.
 *
 * This is the ONLY place where the Office module touches DSH host services: the panel
 * provider, the shared SSE hooks, the workspace store, and the host caller. Everything is
 * gathered here and injected into the pure module through `OfficeAdapterProvider`. A future
 * standalone Office plugin can replace this one file with a different host implementation
 * without touching anything under `src/client/office/`.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { TeamSummary } from '../app/views/teams.ts'
import { useA2ALive } from './a2a-live.ts'
import { OfficeAdapterProvider, OfficePage, type OfficeAdapter } from './office/index.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { errorText, teamName } from './text.ts'
import { fetchWorkspaceRoster, useWorkspaceQuery } from './workspace-model.ts'

export interface OfficePanelProps {
  sessions?: Pick<ISessions, 'list'>
  onSwitchAttended?: () => void
  openGroupChat?: (teamId: string) => void
}

export function OfficePanelHost({ sessions, onSwitchAttended, openGroupChat }: OfficePanelProps) {
  const { t, call, navigate, openSession, notify } = usePanel()
  const { state, reload: reloadState, restarts } = usePanelData()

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

  const reload = useCallback(() => {
    void reloadState()
    rosterQuery.reload()
    live.reload()
    loadTeams()
  }, [reloadState, rosterQuery, live, loadTeams])

  const adapter = useMemo<OfficeAdapter>(() => ({
    t,
    errorText,
    teamName,
    navigate,
    openSession,
    notify,
    state,
    sessions,
    roster: rosterQuery.data,
    teams,
    a2aTasks: live.tasks,
    approvals: live.approvals,
    reload,
  }), [t, navigate, openSession, notify, state, sessions, rosterQuery.data, teams, live.tasks, live.approvals, reload])

  return <OfficeAdapterProvider value={adapter}>
    <OfficePage onSwitchAttended={onSwitchAttended} openGroupChat={openGroupChat} />
  </OfficeAdapterProvider>
}
