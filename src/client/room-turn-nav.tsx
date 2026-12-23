/** Shared DSH-style Turn Navigator rail and scroll-tracking hook for Direct Room and Group Chat. */
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'

export const TURN_NAV_TICK_HEIGHT = 10
const TURN_PREVIEW_MAX_CHARS = 140

export interface RoomTurnNavItem {
  id: string
  text: string
}

export function formatTurnPreview(text: string): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^-{3,}$/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (plain.length <= TURN_PREVIEW_MAX_CHARS) return plain
  return `${plain.slice(0, TURN_PREVIEW_MAX_CHARS - 1).trimEnd()}…`
}

/** Tracks visible turn elements, active turn index on scroll, and smooth jump-to-turn behavior. */
export function useTurnNavigation(
  messages: readonly RoomTurnNavItem[],
  resetKey: string,
  stickRef: MutableRefObject<boolean>,
  setScrolledUp: (scrolledUp: boolean) => void,
) {
  const [activeIndex, setActiveIndex] = useState(0)
  const turnElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const messageCount = messages.length

  useEffect(() => {
    turnElsRef.current.clear()
  }, [resetKey])

  useEffect(() => {
    if (messageCount === 0) {
      setActiveIndex(0)
      return
    }
    if (stickRef.current) {
      setActiveIndex(messageCount - 1)
    } else {
      setActiveIndex(current => Math.min(current, messageCount - 1))
    }
  }, [messageCount, resetKey, stickRef])

  const registerTurnEl = useCallback((id: string) => (node: HTMLDivElement | null) => {
    if (node) turnElsRef.current.set(id, node)
    else turnElsRef.current.delete(id)
  }, [])

  const updateActiveTurnFromScroll = useCallback((el: HTMLDivElement, nearBottom: boolean) => {
    if (messages.length === 0) return
    if (nearBottom) {
      setActiveIndex(messages.length - 1)
      return
    }
    const containerRect = el.getBoundingClientRect()
    const anchorY = containerRect.top + containerRect.height * 0.35
    let bestIndex = 0
    let bestDistance = Number.POSITIVE_INFINITY
    for (let index = 0; index < messages.length; index += 1) {
      const node = turnElsRef.current.get(messages[index]!.id)
      if (!node) continue
      const distance = Math.abs(node.getBoundingClientRect().top - anchorY)
      if (distance < bestDistance) {
        bestDistance = distance
        bestIndex = index
      }
    }
    setActiveIndex(bestIndex)
  }, [messages])

  const jumpToTurn = useCallback((index: number) => {
    const target = messages[index]
    if (!target) return
    stickRef.current = index === messages.length - 1
    setScrolledUp(index < messages.length - 1)
    setActiveIndex(index)
    const node = turnElsRef.current.get(target.id)
    if (typeof node?.scrollIntoView === 'function') {
      const prefersReducedMotion = typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      node.scrollIntoView({ behavior: prefersReducedMotion ? 'auto' : 'smooth', block: 'start' })
    }
  }, [messages, stickRef, setScrolledUp])

  return {
    activeIndex,
    setActiveIndex,
    registerTurnEl,
    updateActiveTurnFromScroll,
    jumpToTurn,
  }
}

/** DSH-style Turn Navigator tick rail rendered in the left gutter when a room has >= 2 messages. */
export function RoomTurnNavigator({
  messages,
  activeIndex,
  onJump,
  ariaLabel,
  navTestId = 'dt-direct-turn-nav',
  previewTestId = 'dt-direct-turn-preview',
  resetKey,
}: {
  messages: readonly RoomTurnNavItem[]
  activeIndex: number
  onJump: (index: number) => void
  ariaLabel: string
  navTestId?: string
  previewTestId?: string
  resetKey?: string
}) {
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const navScrollerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setPreviewIndex(null)
  }, [resetKey])

  useEffect(() => {
    setPreviewIndex(current => (current !== null && current < messages.length ? current : null))
  }, [messages.length])

  if (messages.length < 2) return null

  const previewText = previewIndex !== null && messages[previewIndex]
    ? formatTurnPreview(messages[previewIndex]!.text) || `#${previewIndex + 1}`
    : ''
  const previewTop = previewIndex !== null
    ? previewIndex * TURN_NAV_TICK_HEIGHT + TURN_NAV_TICK_HEIGHT / 2 - (navScrollerRef.current?.scrollTop ?? 0)
    : 0

  return <nav className="dt-dr-nav-slot" aria-label={ariaLabel} data-testid={navTestId}>
    <div className="dt-dr-nav-frame" onMouseLeave={() => setPreviewIndex(null)}>
      <div ref={navScrollerRef} className="dt-dr-nav-scroller">
        <div className="dt-dr-nav-marks" style={{ height: `${messages.length * TURN_NAV_TICK_HEIGHT}px` }}>
          {messages.map((message, index) => {
            const label = formatTurnPreview(message.text) || `#${index + 1}`
            const isActive = index === activeIndex
            const isPreview = index === previewIndex
            return <button
              key={message.id}
              type="button"
              className={`dt-dr-nav-mark${isActive ? ' dt-dr-nav-mark-active' : ''}${isPreview ? ' dt-dr-nav-mark-preview' : ''}`}
              style={{ top: `${index * TURN_NAV_TICK_HEIGHT}px` }}
              aria-current={isActive ? 'true' : undefined}
              aria-label={label}
              data-turn-index={index}
              onClick={() => onJump(index)}
              onMouseEnter={() => setPreviewIndex(index)}
              onMouseLeave={() => setPreviewIndex(current => current === index ? null : current)}
              onFocus={() => setPreviewIndex(index)}
              onBlur={() => setPreviewIndex(current => current === index ? null : current)}
            />
          })}
        </div>
      </div>
      {previewIndex !== null && previewText && <div className="dt-dr-nav-preview" role="tooltip"
        data-testid={previewTestId} style={{ top: `${previewTop}px` }}>
        <span className="dt-dr-nav-preview-text">{previewText}</span>
      </div>}
    </div>
  </nav>
}
