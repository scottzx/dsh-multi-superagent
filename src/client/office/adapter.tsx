/**
 * Host adapter contract for the unattended Command Office module.
 *
 * The Office module is self-contained: it renders from `OfficeAdapter` values and never
 * reaches into host globals (PanelProvider, SSE hooks, stores, locale registry). The host
 * builds an adapter and injects it with `OfficeAdapterProvider`; a future standalone plugin
 * only needs to supply a different adapter implementation. This file is type-only with
 * respect to the host — every host import is `import type`, so no host runtime is pulled in.
 */
import { createContext, useContext, type ReactNode } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { TeamSummary } from '../../app/views/teams.ts'
import type { WorkbenchApprovalItem, WorkbenchTaskSummary } from '../../app/workbench-client.ts'
import type { StateView } from '../api.ts'
import type { Route } from '../route.ts'
import type { WorkspaceRosterView } from '../workspace-model.ts'
import type { T } from '../text.ts'

/** Everything the Office view receives from its host. Keep this the single injection seam. */
export interface OfficeAdapter {
  /** Locale + copy helpers. */
  t: T
  errorText: (failure: unknown) => string
  teamName: (t: T, team: { id: string; name: string }) => string
  /** Shell services (drill-down + feedback). */
  navigate: (route: Route, replace?: boolean) => void
  openSession: (sessionId: string) => Promise<void>
  notify: (text: string) => void
  /** Read-only data projections owned by the host; Office never fetches them itself. */
  state: StateView | undefined
  sessions?: Pick<ISessions, 'list'>
  roster: WorkspaceRosterView | undefined
  teams: readonly TeamSummary[]
  a2aTasks: readonly WorkbenchTaskSummary[]
  approvals: readonly WorkbenchApprovalItem[]
  /** Ask the host to refresh every injected data source. */
  reload: () => void
}

const OfficeAdapterContext = createContext<OfficeAdapter | undefined>(undefined)

export function OfficeAdapterProvider({ value, children }: { value: OfficeAdapter; children: ReactNode }) {
  return <OfficeAdapterContext.Provider value={value}>{children}</OfficeAdapterContext.Provider>
}

/** Read the injected host adapter. Throws when the module is mounted without its host. */
export function useOfficeAdapter(): OfficeAdapter {
  const value = useContext(OfficeAdapterContext)
  if (!value) throw new Error('Command Office must be mounted inside OfficeAdapterProvider')
  return value
}
