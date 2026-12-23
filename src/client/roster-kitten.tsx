import { useEffect, useState } from 'react'
import { avatarImageUrl } from '../core/avatars.ts'
import type { KittenAvatarRole } from './office/index.ts'
import spriteSvg from './kittens/r4/dsh-roster-75-sprite.svg?raw'
import type {
  RosterKittenMainState,
  RosterKittenShell,
  RosterKittenSubState,
} from './roster-kitten-state.ts'

interface ParsedSprite {
  defs: string
  symbols: Readonly<Record<string, string>>
}

function parseSprite(source: string): ParsedSprite {
  const defsMatch = source.match(/<defs>([\s\S]*?)<\/defs>/)
  const defs = defsMatch?.[1] ?? ''
  const symbols: Record<string, string> = {}
  const symbolRe = /<symbol\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/symbol>/g
  let match: RegExpExecArray | null
  while ((match = symbolRe.exec(source)) !== null) {
    const id = match[1]
    const body = match[2]
    if (id !== undefined && body !== undefined) symbols[id] = body
  }
  return { defs, symbols }
}

const SPRITE = parseSprite(spriteSvg)

export const ROSTER_SPRITE_SYMBOL_IDS: readonly string[] = Object.keys(SPRITE.symbols)

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function composeRosterKittenLayers(
  shell: RosterKittenShell,
  main: RosterKittenMainState,
  sub: RosterKittenSubState,
  hasUnread: boolean,
  avatarId?: string,
): string {
  const back = SPRITE.symbols[`r4-shell-${shell}-back`] ?? ''
  const customUrl = avatarImageUrl(avatarId, '64px')
  const head = customUrl
    ? (shell === 'plain'
      ? `<image href="${escapeXmlAttr(customUrl)}" x="2" y="2" width="28" height="28" preserveAspectRatio="xMidYMid meet" class="rk-custom-avatar-img" />`
      : `<image href="${escapeXmlAttr(customUrl)}" x="5" y="3" width="22" height="22" preserveAspectRatio="xMidYMid meet" class="rk-custom-avatar-img" />`)
    : (SPRITE.symbols[`r4-head-${main}`] ?? '')
  const front = SPRITE.symbols[`r4-shell-${shell}-front`] ?? ''
  const bar = SPRITE.symbols[`r4-bar-${sub}`] ?? ''
  const unread = hasUnread ? (SPRITE.symbols['r4-indicator-unread'] ?? '') : ''
  return (
    `<g class="rk-layer-shell-back">${back}</g>`
    + `<g class="rk-layer-head">${head}</g>`
    + `<g class="rk-layer-shell-front">${front}</g>`
    + `<g class="rk-layer-bar">${bar}</g>`
    + (hasUnread ? `<g class="rk-layer-unread">${unread}</g>` : '')
  )
}

/** Shared `<defs>` gradients for all v4 `rk75` icons. Uses zero-size absolute positioning (not `display:none`) so `url(#r4-...)` renders reliably across Safari/WebKit/Chromium. */
export function RosterKittenSprite() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="0"
      height="0"
      style={{ position: 'absolute', width: 0, height: 0, overflow: 'hidden', pointerEvents: 'none' }}
      aria-hidden="true"
      data-rk75-sprite="true"
      dangerouslySetInnerHTML={{ __html: `<defs>${SPRITE.defs}</defs>` }}
    />
  )
}

export interface RosterChrome {
  theme: 'light' | 'dark'
  motionReduced: boolean
}

function readRosterChrome(): RosterChrome {
  const body = typeof document !== 'undefined' ? document.body : undefined
  const root = typeof document !== 'undefined' ? document.documentElement : undefined
  const dark = body?.hasAttribute('data-ds-dark-theme')
    || body?.getAttribute('data-theme') === 'dark'
    || root?.getAttribute('data-theme') === 'dark'
  const media = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
  const motionReduced = media
    || !!body?.classList.contains('motion-reduced')
    || !!root?.classList.contains('motion-reduced')
  return { theme: dark ? 'dark' : 'light', motionReduced }
}

/** Follow the host theme and both reduced-motion channels (OS media query and `.motion-reduced`). */
export function useRosterChrome(): RosterChrome {
  const [chrome, setChrome] = useState(readRosterChrome)
  useEffect(() => {
    const update = () => setChrome(readRosterChrome())
    update()
    const media = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : undefined
    media?.addEventListener?.('change', update)
    const observer = typeof MutationObserver === 'function' ? new MutationObserver(update) : undefined
    if (observer && document.documentElement) {
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] })
    }
    if (observer && document.body) {
      observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-ds-dark-theme'] })
    }
    return () => {
      media?.removeEventListener?.('change', update)
      observer?.disconnect()
    }
  }, [])
  return chrome
}

/** v4 75-state orthogonal icon kit (3 shells × 5 main states × 5 subtask bars + decoupled `hasUnread`). Motion and theme come from `dsh-roster-75-tokens.css`. */
export function RosterKittenAvatar({
  role,
  avatarId,
  shell,
  main,
  sub,
  hasUnread = false,
  size = 24,
  label,
  active,
}: {
  role: KittenAvatarRole
  avatarId?: string
  shell: RosterKittenShell
  main: RosterKittenMainState
  sub: RosterKittenSubState
  hasUnread?: boolean
  size?: number
  label?: string
  active?: boolean
}) {
  const unreadAttr = hasUnread ? 'true' : 'false'
  const validAvatarId = avatarImageUrl(avatarId, '64px') ? avatarId : undefined
  const svgClass = `rk75 rk-roster-svg is-folder-${shell} is-main-${main} is-sub-${sub}${hasUnread ? ' has-unread' : ''}`
  return (
    <span
      className="dt-roster-avatar-wrap dt-roster-avatar rk-roster-kitten"
      data-kitten-avatar={role}
      data-avatar-id={validAvatarId}
      data-shell={shell}
      data-main={main}
      data-sub={sub}
      data-has-unread={unreadAttr}
      data-active={active ? 'true' : undefined}
      style={{ width: size, height: size }}
    >
      <svg
        viewBox="0 0 32 32"
        width={size}
        height={size}
        className={svgClass}
        data-shell={shell}
        data-main={main}
        data-sub={sub}
        data-has-unread={unreadAttr}
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: composeRosterKittenLayers(shell, main, sub, hasUnread, validAvatarId) }}
      />
      {label ? <span className="dt-roster-sr">{label}</span> : null}
    </span>
  )
}
