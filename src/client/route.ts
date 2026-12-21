/** Typed panel routes, route parser, and sessionStorage location history. */
import { THREAD_FILTERS, TICKET_FILTERS, type ThreadFilter, type TicketFilter } from '../app/api.ts'
import type { SetupPlace } from '../setup.ts'
import { DECISION_FILTERS, EVAL_TRACKS, REVIEW_FILTERS, type DecisionFilter, type EvalTrack, type ReviewFilter } from './api.ts'
import type { T } from './text.ts'

export const TABS = ['overview', 'source', 'trigger', 'eval', 'execution', 'team', 'settings'] as const
export type Tab = typeof TABS[number]
export const SETTINGS_GROUPS = ['source', 'eval', 'execution', 'prompts', 'deployment'] as const
export type SettingsGroup = typeof SETTINGS_GROUPS[number]
export type Route = { page: 'overview' | 'source'; id?: undefined; query?: undefined }
  | { page: 'trigger'; id?: undefined; query?: { filter?: ThreadFilter } }
  | { page: 'trigger'; id: string; query?: { trigger?: string } }
  | { page: 'eval'; id?: undefined; query?: { filter?: DecisionFilter; window?: '24h'; track?: EvalTrack; verdict?: ReviewFilter } }
  | { page: 'execution'; id?: undefined; query?: { filter?: TicketFilter; superagent?: string; executor?: 'dsh' | 'a2a' } }
  | { page: 'execution'; id: string; query?: undefined }
  | { page: 'team'; id?: undefined; query?: undefined }
  | { page: 'team'; id: string; query?: undefined }
  | { page: 'settings'; id?: undefined; query: { group: SettingsGroup; source?: string; version?: string } }
export const HOME: Route = { page: 'overview' }
export const settingsRoute = (group: SettingsGroup, query: { source?: string; version?: string } = {}): Route =>
  ({ page: 'settings', query: { group, ...query } })
export const setupPage = (place: SetupPlace): Route =>
  place === 'deployment' ? settingsRoute('deployment') : settingsRoute('source', { source: place })
export const routeLabel = (t: T, route: Route): string =>
  route.id ? t(route.page === 'trigger' ? 'term.thread' : route.page === 'team' ? 'tab.team' : 'term.ticket') : t(`tab.${route.page}`)

const pick = <V extends string>(values: readonly V[], value: unknown): V | undefined => values.find(item => item === value)
function compact<Q extends object>(query: Q): Q | undefined {
  const set = Object.entries(query).filter(([, value]) => value !== undefined)
  return set.length ? Object.fromEntries(set) as Q : undefined
}
/** Validate and normalize a stored route, dropping unrecognized query filters or removed tabs (such as the legacy `policy` tab). */
export function parseRoute(value: unknown): Route | undefined {
  const { page, id, query } = (value ?? {}) as { page?: unknown; id?: unknown; query?: Record<string, unknown> }
  const text = (name: string) => typeof query?.[name] === 'string' ? query[name] as string : undefined
  const record = typeof id === 'string' && id ? id : undefined
  switch (page) {
    case 'overview': case 'source': return { page }
    case 'trigger': return record ? { page, id: record, query: compact({ trigger: text('trigger') }) }
      : { page, query: compact({ filter: pick(THREAD_FILTERS, query?.filter) }) }
    case 'eval': return { page, query: compact({ filter: pick(DECISION_FILTERS, query?.filter),
      window: query?.window === '24h' ? '24h' as const : undefined, track: pick(EVAL_TRACKS, query?.track),
      verdict: pick(REVIEW_FILTERS, query?.verdict) }) }
    case 'execution': return record ? { page, id: record } : { page, query: compact({ filter: pick(TICKET_FILTERS, query?.filter),
      superagent: text('superagent'), executor: pick(['dsh', 'a2a'] as const, query?.executor) }) }
    case 'team': return record ? { page, id: record } : { page }
    case 'settings': return { page, query: { group: pick(SETTINGS_GROUPS, query?.group) ?? 'source',
      ...compact({ source: text('source'), version: text('version') }) } }
    default: return undefined
  }
}

const ROUTE_KEY = 'dsh-superagent/route'
const GROUP_KEY = 'dsh-superagent/group'
const DIRECT_KEY = 'dsh-superagent/direct'
/** The sidebar asks the panel to open one team conversation in the management panel. */
export const TEAM_OPEN = 'dsh-superagent:open-team'
/** Opens one group conversation in the dedicated Group Chat main panel without disturbing settings/management routes. */
export const GROUP_OPEN = 'dsh-superagent:open-group'
/** Opens one person <-> PM 1:1 direct room in its dedicated main panel. */
export const DIRECT_OPEN = 'dsh-superagent:open-direct'
/** Broadcast whenever the active management panel route is updated so other slots stay in sync without polling. */
export const ROUTE_CHANGED = 'dsh-superagent:route-changed'
function notifyRouteChanged(route: Route): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  window.dispatchEvent(new CustomEvent(ROUTE_CHANGED, { detail: route }))
}
export function requestTeam(id: string): void {
  const route: Route = { page: 'team', id }
  try {
    const stored = JSON.parse(sessionStorage.getItem(ROUTE_KEY) ?? 'null') as { stack?: unknown; group?: unknown } | null
    sessionStorage.setItem(ROUTE_KEY, JSON.stringify({ route,
      stack: Array.isArray(stored?.stack) ? stored.stack : [], ...stored?.group ? { group: stored.group } : {} }))
  } catch { /* Route memory is a convenience. */ }
  window.dispatchEvent(new CustomEvent(TEAM_OPEN, { detail: id }))
  notifyRouteChanged(route)
}
export function currentGroupChat(): string | undefined {
  try { return sessionStorage.getItem(GROUP_KEY) || undefined } catch { return undefined }
}
export function requestGroupChat(id: string): void {
  try { sessionStorage.setItem(GROUP_KEY, id) } catch { /* Group memory is a convenience. */ }
  window.dispatchEvent(new CustomEvent(GROUP_OPEN, { detail: id }))
}
export function currentDirectChat(): string | undefined {
  try { return sessionStorage.getItem(DIRECT_KEY) || undefined } catch { return undefined }
}
export function requestDirectChat(superagentId: string): void {
  try { sessionStorage.setItem(DIRECT_KEY, superagentId) } catch { /* Direct-room memory is a convenience. */ }
  window.dispatchEvent(new CustomEvent(DIRECT_OPEN, { detail: superagentId }))
}
/** Opens any typed route in the management panel from another slot (roster, group chat, session inspector). */
export const ROUTE_OPEN = 'dsh-superagent:open-route'
/** Ask a mounted management panel to navigate to `route`, remembering it for a panel that mounts next. */
export function requestRoute(route: Route): void {
  try {
    const stored = JSON.parse(sessionStorage.getItem(ROUTE_KEY) ?? 'null') as { stack?: unknown; group?: unknown } | null
    sessionStorage.setItem(ROUTE_KEY, JSON.stringify({ route,
      stack: Array.isArray(stored?.stack) ? stored.stack : [], ...stored?.group ? { group: stored.group } : {} }))
  } catch { /* Route memory is a convenience. */ }
  window.dispatchEvent(new CustomEvent(ROUTE_OPEN, { detail: route }))
  notifyRouteChanged(route)
}
/** Reads the currently persisted management route (falling back to `HOME`). */
export function currentRoute(): Route { return initialLocation().route }
export interface Location { route: Route; stack: Route[]; group?: SettingsGroup | undefined }
export const lastSettingsGroup = ({ route, group }: Location): SettingsGroup => route.page === 'settings' ? route.query.group
  : group ?? 'source'
export function initialLocation(): Location {
  try {
    const stored = JSON.parse(sessionStorage.getItem(ROUTE_KEY) ?? 'null') as { route?: unknown; stack?: unknown; group?: unknown } | null
    const route = parseRoute(stored?.route)
    const stack = Array.isArray(stored?.stack) ? stored.stack as unknown[] : []
    if (route) return { route, stack: stack.flatMap(item => parseRoute(item) ?? []), group: pick(SETTINGS_GROUPS, stored?.group) }
  } catch (error) {
    // Route memory is a convenience; an unreadable value falls back to HOME.
    void error
  }
  return { route: HOME, stack: [] }
}
export function remember(location: Location): void {
  try { sessionStorage.setItem(ROUTE_KEY, JSON.stringify(location)) } catch (failure) { void failure /* Route memory is a convenience. */ }
  notifyRouteChanged(location.route)
}
