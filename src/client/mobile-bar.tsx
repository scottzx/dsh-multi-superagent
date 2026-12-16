/** H5 (< 768px) shell.bottom 3-entry mobile command bar and shared narrow-viewport media hook. */
import { useEffect, useState } from 'react'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import { Icon } from './controls.tsx'
import { mobileTodoBadgeCount, useSharedPanelState } from './provider.tsx'
import { ROUTE_CHANGED, currentRoute, parseRoute, requestRoute, type Route } from './route.ts'
import type { T } from './text.ts'
import mobileBarStyles from './mobile-bar.css?raw'

const NARROW_QUERY = '(max-width: 767.98px)'
const NARROW_MAX_WIDTH = 768
const DEFAULT_PANEL_ID = 'dsh-superagent' as MainPanelId
const DEFAULT_GROUP_PANEL_ID = 'dsh-superagent-group' as MainPanelId

function readNarrowViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    const result = window.matchMedia(NARROW_QUERY)
    if (result && typeof result.matches === 'boolean') return result.matches
  }
  return window.innerWidth < NARROW_MAX_WIDTH
}

/** Reactive H5 (< 768px) viewport hook driven by matchMedia + resize events with zero polling. */
export function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState<boolean>(readNarrowViewport)
  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const update = () => setNarrow(readNarrowViewport())
    update()
    const mql = typeof window.matchMedia === 'function' ? window.matchMedia(NARROW_QUERY) : undefined
    if (mql) {
      if (typeof mql.addEventListener === 'function') mql.addEventListener('change', update)
      else if (typeof mql.addListener === 'function') mql.addListener(update)
    }
    window.addEventListener('resize', update)
    return () => {
      window.removeEventListener('resize', update)
      if (mql) {
        if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', update)
        else if (typeof mql.removeListener === 'function') mql.removeListener(update)
      }
    }
  }, [])
  return narrow
}

/** Caps mobile badge counts at `99+` so narrow 3-column nav items never overflow. */
export function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(Math.max(0, Math.floor(count)))
}

export interface MobileCommandBarProps {
  t: T
  activePanelId: MainPanelId | null
  panelId?: MainPanelId
  groupPanelId?: MainPanelId
  selectPanel?: (id: MainPanelId | null) => void
  toggleSidebar?: () => void
  closeRightbar?: () => void
}

/** Fixed 3-entry mobile command bar rendered in DSH's `shell.bottom` slot only on narrow (< 768px) viewports. */
export function MobileCommandBar({
  t,
  activePanelId,
  panelId = DEFAULT_PANEL_ID,
  groupPanelId = DEFAULT_GROUP_PANEL_ID,
  selectPanel,
  toggleSidebar,
  closeRightbar,
}: MobileCommandBarProps) {
  const narrow = useNarrowViewport()
  const state = useSharedPanelState()
  const [route, setRoute] = useState<Route>(currentRoute)

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onRouteChanged = (event: Event) => {
      const parsed = parseRoute((event as CustomEvent<unknown>).detail)
      setRoute(parsed ?? currentRoute())
    }
    window.addEventListener(ROUTE_CHANGED, onRouteChanged)
    return () => window.removeEventListener(ROUTE_CHANGED, onRouteChanged)
  }, [])

  if (!narrow) return null

  const badgeCount = mobileTodoBadgeCount(state)
  const badgeText = formatBadgeCount(badgeCount)
  const messagesActive = activePanelId === null || activePanelId === groupPanelId
  const todoActive = activePanelId === panelId && route.page !== 'team'
  const teamActive = activePanelId === panelId && route.page === 'team'

  const openMessages = () => {
    if (activePanelId === panelId) {
      selectPanel?.(null)
      closeRightbar?.()
    } else {
      toggleSidebar?.()
    }
  }
  const openTodo = () => {
    requestRoute({ page: 'overview' })
    selectPanel?.(panelId)
    closeRightbar?.()
  }
  const openTeam = () => {
    requestRoute({ page: 'team' })
    selectPanel?.(panelId)
    closeRightbar?.()
  }

  return <>
    <style>{mobileBarStyles}</style>
    <nav className="dt-mnav" aria-label={t('mobileNavLabel')}>
      <button type="button" className="dt-mnav-item" data-mnav="messages" data-active={messagesActive ? 'true' : undefined}
        aria-current={messagesActive ? 'page' : undefined} onClick={openMessages}>
        <span className="dt-mnav-icon"><Icon name="message" size={18} /></span>
        <span className="dt-mnav-label">{t('mobileNavMessages')}</span>
      </button>
      <button type="button" className="dt-mnav-item" data-mnav="todo" data-active={todoActive ? 'true' : undefined}
        aria-current={todoActive ? 'page' : undefined} onClick={openTodo}>
        <span className="dt-mnav-icon">
          <Icon name="decision" size={18} />
          {badgeCount > 0 && <span className="dt-mnav-badge" aria-label={t('mobileNavTodoBadge', { count: badgeText })}>{badgeText}</span>}
        </span>
        <span className="dt-mnav-label">{t('mobileNavTodo')}</span>
      </button>
      <button type="button" className="dt-mnav-item" data-mnav="team" data-active={teamActive ? 'true' : undefined}
        aria-current={teamActive ? 'page' : undefined} onClick={openTeam}>
        <span className="dt-mnav-icon"><Icon name="users" size={18} /></span>
        <span className="dt-mnav-label">{t('mobileNavTeam')}</span>
      </button>
    </nav>
  </>
}
