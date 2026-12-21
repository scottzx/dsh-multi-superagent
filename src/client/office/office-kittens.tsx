/** Parameterized 6-role 2.5D Kitten Crew SVG actors & focus previews (zero external CDN/runtime, dual-theme CSS variables, 7-layer SPEC DOM). */
import type { CSSProperties } from 'react'
import { NativeStateDot, secondaryRosterLabel, visibleRosterStatus, type ResolvedNativeStatus } from '../session-status-dot.tsx'

export type KittenRole = 'bob' | 'alice' | 'pm' | 'assistant' | 'worker-dsh' | 'worker-a2a'
export type KittenState = 'idle' | 'working' | 'chat' | 'done' | 'attention'

interface RolePalette {
  fur: string
  collar: string
  eyeFill: string
}

const ROLE_PALETTE: Record<KittenRole, RolePalette> = {
  bob: { fur: '#161a24', collar: '#0ea5e9', eyeFill: '#ffffff' },
  alice: { fur: '#191d32', collar: '#ec4899', eyeFill: '#fbcfe8' },
  pm: { fur: '#161a24', collar: '#f59e0b', eyeFill: '#fde047' },
  assistant: { fur: '#161a24', collar: '#38bdf8', eyeFill: '#ffffff' },
  'worker-dsh': { fur: '#161a24', collar: '#38bdf8', eyeFill: '#ffffff' },
  'worker-a2a': { fur: '#1f1633', collar: '#c084fc', eyeFill: '#ffffff' },
}

function RoleHeadAccessories({ role }: { role: KittenRole }) {
  if (role === 'bob') {
    return <>
      <rect x="-5.0" y="-20.6" width="5.6" height="4.0" rx="1.6" fill="none" stroke="#38bdf8" strokeWidth="1.05" />
      <rect x="1.2" y="-20.6" width="5.6" height="4.0" rx="1.6" fill="none" stroke="#38bdf8" strokeWidth="1.05" />
      <line x1="0.6" y1="-18.6" x2="1.2" y2="-18.6" stroke="#38bdf8" strokeWidth="1.0" />
      <g transform="translate(-13.5, -21)">
        <polygon points="0,-3.8 3.8,-1.9 0,0 -3.8,-1.9" fill="#38bdf8" />
        <polygon points="-3.8,-1.9 0,0 0,3.8 -3.8,1.9" fill="#0284c7" />
        <polygon points="3.8,-1.9 0,0 0,3.8 3.8,1.9" fill="#0369a1" />
      </g>
    </>
  }
  if (role === 'alice') {
    return <>
      <circle cx="-5.8" cy="-23.6" r="1.6" fill="#ec4899" />
      <polygon points="-5.8,-23.6 -8.8,-25.4 -8.2,-22.0" fill="#f472b6" />
      <polygon points="-5.8,-23.6 -3.0,-25.2 -3.4,-22.0" fill="#f472b6" />
      <path d="M 7.2 -18.2 Q 9.5 -16.5 6.4 -14.8" fill="none" stroke="#f472b6" strokeWidth="1.2" strokeLinecap="round" />
      <circle cx="6.2" cy="-14.8" r="1.2" fill="#ec4899" />
    </>
  }
  if (role === 'pm') {
    return <>
      <line x1="-1.2" y1="-23.8" x2="-0.8" y2="-21.6" stroke="#f59e0b" strokeWidth="1.15" strokeLinecap="round" />
      <line x1="0.9" y1="-24.1" x2="0.9" y2="-21.5" stroke="#f59e0b" strokeWidth="1.25" strokeLinecap="round" />
      <line x1="3.0" y1="-23.8" x2="2.6" y2="-21.6" stroke="#f59e0b" strokeWidth="1.15" strokeLinecap="round" />
    </>
  }
  if (role === 'assistant') {
    return <circle cx="-7.2" cy="-19.5" r="1.5" fill="#38bdf8" />
  }
  if (role === 'worker-dsh') {
    return <rect x="-5.4" y="-23.8" width="12.2" height="2.6" rx="1.3" fill="#0284c7" stroke="#bae6fd" strokeWidth="0.65" />
  }
  return <circle cx="7.4" cy="-25.6" r="2.1" fill="#a855f7" stroke="#ffffff" strokeWidth="0.7" />
}

export interface KittenActorProps {
  role: KittenRole
  state: KittenState
  x?: number
  y?: number
  scale?: number
  facingLeft?: boolean
  showDesk?: boolean
  alertCount?: number
  phaseDelaySec?: number
  opacity?: number
}

/**
 * Inline SVG 2.5D Kitten Crew actor (never uses `<use>` so `.is-*` CSS state animations work across all browsers).
 * Preserves all 7 SPEC layers: shadow, desk-group, torso, head, arms, screen-group, beacon-group.
 */
export function KittenActor({
  role,
  state,
  x = 0,
  y = 0,
  scale = 1,
  facingLeft = false,
  showDesk = true,
  alertCount = 0,
  phaseDelaySec,
  opacity,
}: KittenActorProps) {
  const { fur, collar, eyeFill } = ROLE_PALETTE[role]
  const transform = x !== 0 || y !== 0 || scale !== 1
    ? `translate(${x}, ${y}) scale(${scale})`
    : undefined
  const bodyTransform = facingLeft ? 'scale(-1, 1)' : undefined
  const animStyle: CSSProperties | undefined = phaseDelaySec
    ? { animationDelay: `${phaseDelaySec}s` }
    : undefined
  const alertText = alertCount > 1 ? `!${alertCount}` : '!'
  const alertPillW = alertCount > 9 ? 24 : alertCount > 1 ? 20 : 16
  const screenStroke = state === 'working'
    ? 'var(--dsh-st-work, #2563eb)'
    : state === 'attention'
      ? 'var(--dsh-st-alert, #e11d48)'
      : 'var(--dsh-desk-leg, #94a3b8)'

  return (
    <g
      className={`char-actor dsh-role-${role} is-${state}`}
      data-kitten-role={role}
      data-kitten-state={state}
      transform={transform}
      opacity={opacity}
    >
      {/* 01: Floor Shadow & Status Halos */}
      <g className="layer-shadow">
        <ellipse cx="0" cy="6" rx="14.5" ry="7" fill="var(--dsh-slab-shadow, rgba(15, 23, 42, 0.10))" />
        <ellipse className="fx-alert alert-halo" cx="0" cy="4.5" rx="17" ry="9" fill="none"
          stroke="var(--dsh-st-alert, #e11d48)" strokeWidth="2.2" />
        <ellipse className="fx-done done-ring" cx="0" cy="4.5" rx="16.5" ry="8.5" fill="none"
          stroke="var(--dsh-st-done, #059669)" strokeWidth="2.0" />
      </g>

      <g transform={bodyTransform}>
        {/* 02: Ergonomic Swivel Chair & 2.5D Modern Desk */}
        <g className="layer-desk-group">
          {showDesk && <>
            <g transform="translate(-5, 2)">
              <line x1="0" y1="3" x2="-6" y2="6.5" stroke="var(--dsh-desk-leg, #94a3b8)" strokeWidth="1.2" strokeLinecap="round" />
              <line x1="0" y1="3" x2="5" y2="6.5" stroke="var(--dsh-desk-leg, #94a3b8)" strokeWidth="1.2" strokeLinecap="round" />
              <line x1="0" y1="-2" x2="0" y2="6.8" stroke="var(--dsh-desk-leg, #94a3b8)" strokeWidth="1.6" />
              <ellipse cx="0" cy="-1.5" rx="7.5" ry="3.8" fill="var(--dsh-chair-fill, #334155)" />
              <path d="M -6.8 -3 C -8.2 -10, -5.5 -14.5, -1 -14.5 C 2 -14.5, 3.2 -11, 2.2 -3 Z"
                fill="var(--dsh-chair-fill, #334155)" />
            </g>
            <g transform="translate(5.5, 2)">
              <polygon points="2,-3.2 17.5,4.2 7,9.6 -8.5,2.2"
                fill="var(--dsh-desk-top, #ffffff)" stroke="var(--dsh-desk-leg, #94a3b8)" strokeWidth="1" strokeLinejoin="round" />
              <polygon points="-8.5,2.2 7,9.6 7,12.2 -8.5,4.8" fill="var(--dsh-desk-side, #dbe3ef)" />
              <polygon points="7,9.6 17.5,4.2 17.5,6.8 7,12.2" fill="var(--dsh-slab-right, #cbd5e1)" />
            </g>
          </>}
        </g>

        {/* 03: Kitten Tail, Plump Torso, Tuxedo Tuft & Smart Collar */}
        <g className="layer-torso" style={animStyle}>
          <g className="cat-tail" style={animStyle}>
            <path d="M -5.8 -3.0 C -12.6 -3.8, -14.2 -11.2, -10.2 -15.0 C -8.8 -16.2, -7.2 -14.8, -8.4 -13.0 C -10.4 -10.2, -9.2 -5.8, -5.2 -4.8 Z"
              fill={fur} stroke="#475569" strokeWidth="0.75" />
            <circle cx="-9.3" cy="-14.3" r="1.65" fill="#f8fafc" />
          </g>
          <path d="M -7.4 -1.8 C -7.8 -8.0, -5.0 -12.5, 0 -12.5 C 5.0 -12.5, 7.6 -8.0, 7.2 -1.8 C 6.8 0.4, 3.8 1.0, 0 1.0 C -3.8 1.0, -7.0 0.4, -7.4 -1.8 Z"
            fill={fur} stroke="#475569" strokeWidth="0.85" />
          <path d="M -3.2 -11.2 L 3.6 -11.2 L 2.2 -4.8 Q 0.2 -3.2 -1.8 -4.8 Z" fill="#f8fafc" />
          <path d="M -6.2 -12.2 Q 0.4 -10.2 6.6 -12.2" fill="none" stroke={collar} strokeWidth="2.2" strokeLinecap="round" />
          <circle cx="0.8" cy="-10.4" r="2.0" fill={collar} stroke="#ffffff" strokeWidth="0.7" />
        </g>

        {/* 04: Kitten Ears, Baozi Cheeks, Whiskers, Blinking Eyes & Role Accessories */}
        <g className="layer-head" style={animStyle}>
          <polygon points="-7.6,-20.8 -9.2,-29.2 -1.8,-24.2" fill={fur} stroke="#475569" strokeWidth="0.8" strokeLinejoin="round" />
          <polygon points="-6.8,-21.8 -8.0,-27.3 -3.0,-23.8" fill="#fda4af" />
          <polygon points="7.8,-20.8 9.6,-29.2 2.2,-24.2" fill={fur} stroke="#475569" strokeWidth="0.8" strokeLinejoin="round" />
          <polygon points="7.0,-21.8 8.3,-27.3 3.3,-23.8" fill="#fda4af" />
          <ellipse cx="0.6" cy="-18.4" rx="8.4" ry="6.5" fill={fur} stroke="#475569" strokeWidth="0.85" />
          <polygon points="0.0,-16.6 1.8,-16.6 0.9,-15.5" fill="#fda4af" />
          <line x1="-6.8" y1="-17.6" x2="-10.8" y2="-18.3" stroke="#cbd5e1" strokeWidth="0.85" strokeLinecap="round" />
          <line x1="-6.8" y1="-16.1" x2="-10.6" y2="-15.5" stroke="#cbd5e1" strokeWidth="0.85" strokeLinecap="round" />
          <line x1="8.0" y1="-17.6" x2="12.0" y2="-18.3" stroke="#cbd5e1" strokeWidth="0.85" strokeLinecap="round" />
          <line x1="8.0" y1="-16.1" x2="11.8" y2="-15.5" stroke="#cbd5e1" strokeWidth="0.85" strokeLinecap="round" />
          <g className="bot-eyes-default bot-eyes-blink" style={animStyle}>
            <ellipse cx="-2.0" cy="-18.5" rx="2.4" ry="2.25" fill={eyeFill} />
            <ellipse cx="-1.5" cy="-18.5" rx="0.85" ry="1.65" fill="#0f172a" />
            <circle cx="-2.4" cy="-19.2" r="0.6" fill="#ffffff" />
            <ellipse cx="3.8" cy="-18.5" rx="2.4" ry="2.25" fill={eyeFill} />
            <ellipse cx="4.3" cy="-18.5" rx="0.85" ry="1.65" fill="#0f172a" />
            <circle cx="3.4" cy="-19.2" r="0.6" fill="#ffffff" />
          </g>
          <RoleHeadAccessories role={role} />
        </g>

        {/* 05: Snow-White Bongo Cat Mitten Paws */}
        <g className="layer-arms">
          <g className="arm-l" style={animStyle}>
            <ellipse cx="-4.2" cy="-5.5" rx="2.6" ry="2.1" fill="#f8fafc" stroke="var(--dsh-desk-leg, #94a3b8)" strokeWidth="0.7" />
            <circle cx="-4.2" cy="-5.2" r="0.75" fill="#fda4af" />
          </g>
          <g className="arm-r" style={animStyle}>
            <ellipse cx="6.2" cy="-5.8" rx="2.6" ry="2.1" fill="#f8fafc" stroke="var(--dsh-desk-leg, #94a3b8)" strokeWidth="0.7" />
            <circle cx="6.2" cy="-5.5" r="0.75" fill="#fda4af" />
          </g>
        </g>

        {/* 06: Isometric Widescreen Monitor & Code Stream */}
        <g className="layer-screen-group" transform="translate(3, 1)">
          {showDesk && <>
            <line x1="13" y1="-1" x2="13" y2="3.2" stroke="var(--dsh-desk-leg, #94a3b8)" strokeWidth="1.5" />
            <polygon points="8.2,-10.5 18.2,-5.5 18.2,2.2 8.2,-2.8"
              fill="var(--dsh-screen-back, #0f172a)" stroke={screenStroke} strokeWidth="1.1" strokeLinejoin="round" />
            <g className="fx-work">
              <line className="code-line-1" x1="10" y1="-7.2" x2="16.2" y2="-4.1" stroke="#60a5fa" strokeWidth="1.25" strokeLinecap="round" />
              <line className="code-line-2" x1="10" y1="-4.6" x2="14.6" y2="-2.3" stroke="#34d399" strokeWidth="1.25" strokeLinecap="round" />
            </g>
          </>}
        </g>
      </g>

      {/* 07: Status Beacons (Idle Zzz / Chat Bubble / Done Check / Alert Pill) — always upright & above ears */}
      <g className="layer-beacon-group">
        <g className="fx-idle" transform="translate(8, -29)">
          <text className="zzz-1" x="0" y="0" fill="var(--dsh-st-idle, #64748b)" fontSize="8.5" fontWeight="800" fontFamily="Inter, monospace">Z</text>
          <text className="zzz-2" x="5.5" y="-4.5" fill="var(--dsh-st-idle, #64748b)" fontSize="7" fontWeight="800" fontFamily="Inter, monospace">z</text>
        </g>
        <g className="fx-chat chat-bubble" transform="translate(0, -36)">
          <rect x="-11.5" y="-7.5" width="23" height="12.5" rx="6.2" fill="var(--dsh-st-chat, #6366f1)" stroke="#ffffff" strokeWidth="1.15" />
          <polygon points="-2.2,5 2.2,5 0,8.5" fill="var(--dsh-st-chat, #6366f1)" />
          <circle cx="-4.6" cy="-1.2" r="1.4" fill="#ffffff" />
          <circle cx="0" cy="-1.2" r="1.4" fill="#ffffff" />
          <circle cx="4.6" cy="-1.2" r="1.4" fill="#ffffff" />
        </g>
        <g className="fx-done done-badge" transform="translate(0, -36)">
          <rect x="-9.5" y="-7.5" width="19" height="13.5" rx="6.7" fill="var(--dsh-st-done, #059669)" stroke="#ffffff" strokeWidth="1.15" />
          <path d="M -3.6 -0.6 L -1 2.1 L 4.2 -3.1" fill="none" stroke="#ffffff" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </g>
        <g className="fx-alert alert-beacon" transform="translate(0, -37)">
          <rect x={-alertPillW / 2} y="-7.5" width={alertPillW} height="14" rx="7"
            fill="var(--dsh-st-alert, #e11d48)" stroke="#ffffff" strokeWidth="1.2" />
          <text x="0" y="2.6" textAnchor="middle" fill="#ffffff" fontSize="8.8" fontWeight="800" fontFamily="Inter, sans-serif">
            {alertText}
          </text>
        </g>
      </g>
    </g>
  )
}

export interface KittenPreviewProps {
  role: KittenRole
  state: KittenState
  size?: number
  showDesk?: boolean
  alertCount?: number
  className?: string
}

/** Standalone SVG avatar preview for the right-hand Focus Card. */
export function KittenPreview({
  role,
  state,
  size = 54,
  showDesk = true,
  alertCount = 0,
  className,
}: KittenPreviewProps) {
  const height = Math.round((size * 64) / 54)
  return (
    <svg
      className={className ? `dt-off-kitten-preview ${className}` : 'dt-off-kitten-preview'}
      viewBox="-26 -46 54 64"
      width={size}
      height={height}
      aria-hidden="true"
    >
      <KittenActor role={role} state={state} showDesk={showDesk} alertCount={alertCount} />
    </svg>
  )
}

export type KittenAvatarRole = KittenRole | 'group'
export type KittenAvatarPresence = 'idle' | 'working' | 'request' | 'done' | 'error' | 'open'
export type KittenFolderState = 'open' | 'closed'

export interface KittenSquareAvatarProps {
  role: KittenAvatarRole
  presence?: KittenAvatarPresence
  /** Raw presence state passed to `.dt-roster-presence[data-state]` for accessibility & status dots. */
  dotState?: 'idle' | 'working' | 'request' | 'done'
  /** Parent session status. Combined with `a2aStatus` into at most one corner lamp. */
  nativeStatus?: ResolvedNativeStatus
  /** A2A subtask status. Combined with `nativeStatus` into at most one corner lamp. */
  a2aStatus?: ResolvedNativeStatus
  /** Wide rows leave this off: the trailing slot owns the single lamp. Rail rows turn it on. */
  showCornerDot?: boolean
  /** When set, merges the folder toggle and kitten into a single unified icon (`open` peeks kitten out; `closed` hides kitten). */
  folderState?: KittenFolderState
  size?: number
  label?: string
  shape?: string
  accentColor?: string
  active?: boolean
  className?: string
}

/** Compact 24x24 head portrait cropped from the 6-role Kitten Crew family for sidebar rounded-square badges. */
function KittenHeadGlyph({ role, accentColor }: { role: KittenAvatarRole; accentColor?: string }) {
  if (role === 'group') {
    const tint = accentColor ?? '#38bdf8'
    return (
      <g>
        {/* Back kitten silhouette */}
        <polygon points="10.2,9.2 9.4,4.2 13.8,7.4" fill="#334155" />
        <polygon points="19.8,9.2 20.6,4.2 16.2,7.4" fill="#334155" />
        <ellipse cx="15" cy="11.8" rx="5.2" ry="4.2" fill="#334155" />
        <circle cx="13.5" cy="11.6" r="0.9" fill="#e2e8f0" />
        <circle cx="16.7" cy="11.6" r="0.9" fill="#e2e8f0" />
        {/* Front kitten silhouette */}
        <polygon points="4.4,13.6 3.5,8.0 8.5,11.4" fill="#161a24" stroke="#64748b" strokeWidth="0.6" strokeLinejoin="round" />
        <polygon points="5.1,12.8 4.6,9.5 7.4,11.6" fill="#fda4af" />
        <polygon points="15.0,13.6 15.9,8.0 10.9,11.4" fill="#161a24" stroke="#64748b" strokeWidth="0.6" strokeLinejoin="round" />
        <polygon points="14.3,12.8 14.8,9.5 12.0,11.6" fill="#fda4af" />
        <ellipse cx="9.7" cy="15.6" rx="5.8" ry="4.6" fill="#161a24" stroke="#64748b" strokeWidth="0.65" />
        <circle cx="7.9" cy="15.4" r="1.2" fill="#ffffff" />
        <circle cx="8.1" cy="15.4" r="0.55" fill="#0f172a" />
        <circle cx="11.6" cy="15.4" r="1.2" fill="#ffffff" />
        <circle cx="11.8" cy="15.4" r="0.55" fill="#0f172a" />
        <polygon points="9.1,17.0 10.4,17.0 9.75,17.8" fill="#fda4af" />
        <path d="M 6.0 19.8 Q 9.7 21.1 13.4 19.8" fill="none" stroke={tint} strokeWidth="1.6" strokeLinecap="round" />
      </g>
    )
  }

  const palette = ROLE_PALETTE[role]
  const collar = accentColor ?? palette.collar
  return (
    <g>
      {/* Ears */}
      <polygon points="5.2,11.2 3.8,3.6 10.0,8.2" fill={palette.fur} stroke="#64748b" strokeWidth="0.7" strokeLinejoin="round" />
      <polygon points="5.9,10.2 5.0,5.6 8.8,8.4" fill="#fda4af" />
      <polygon points="18.8,11.2 20.2,3.6 14.0,8.2" fill={palette.fur} stroke="#64748b" strokeWidth="0.7" strokeLinejoin="round" />
      <polygon points="18.1,10.2 19.0,5.6 15.2,8.4" fill="#fda4af" />
      {/* Head */}
      <ellipse cx="12" cy="13.8" rx="7.6" ry="6.0" fill={palette.fur} stroke="#64748b" strokeWidth="0.75" />
      {/* Eyes */}
      <ellipse cx="9.3" cy="13.5" rx="2.0" ry="1.9" fill={palette.eyeFill} />
      <ellipse cx="9.6" cy="13.5" rx="0.75" ry="1.35" fill="#0f172a" />
      <circle cx="8.9" cy="12.9" r="0.5" fill="#ffffff" />
      <ellipse cx="14.7" cy="13.5" rx="2.0" ry="1.9" fill={palette.eyeFill} />
      <ellipse cx="15.0" cy="13.5" rx="0.75" ry="1.35" fill="#0f172a" />
      <circle cx="14.3" cy="12.9" r="0.5" fill="#ffffff" />
      {/* Nose */}
      <polygon points="11.2,15.5 12.8,15.5 12.0,16.5" fill="#fda4af" />
      {/* Collar hint */}
      <path d="M 7.2 19.5 Q 12 21.2 16.8 19.5" fill="none" stroke={collar} strokeWidth="2.0" strokeLinecap="round" />
      {/* Signature role accessories */}
      {role === 'bob' && <>
        <rect x="6.6" y="11.3" width="4.8" height="3.8" rx="1.4" fill="none" stroke="#38bdf8" strokeWidth="1.15" />
        <rect x="12.6" y="11.3" width="4.8" height="3.8" rx="1.4" fill="none" stroke="#38bdf8" strokeWidth="1.15" />
        <line x1="11.4" y1="13.2" x2="12.6" y2="13.2" stroke="#38bdf8" strokeWidth="1.0" />
      </>}
      {role === 'alice' && <>
        <circle cx="6.8" cy="8.2" r="1.4" fill="#ec4899" />
        <polygon points="6.8,8.2 4.2,6.7 4.7,9.6" fill="#f472b6" />
        <polygon points="6.8,8.2 9.4,6.8 9.0,9.6" fill="#f472b6" />
      </>}
      {role === 'pm' && <>
        <line x1="10.2" y1="8.7" x2="10.6" y2="10.7" stroke="#f59e0b" strokeWidth="1.2" strokeLinecap="round" />
        <line x1="12.0" y1="8.4" x2="12.0" y2="10.8" stroke="#f59e0b" strokeWidth="1.3" strokeLinecap="round" />
        <line x1="13.8" y1="8.7" x2="13.4" y2="10.7" stroke="#f59e0b" strokeWidth="1.2" strokeLinecap="round" />
      </>}
      {role === 'assistant' && <>
        <circle cx="5.2" cy="12.2" r="1.5" fill={collar} />
        <path d="M 10.2 17.6 Q 12 18.8 13.8 17.6" fill="none" stroke="#f8fafc" strokeWidth="1.1" strokeLinecap="round" />
      </>}
      {role === 'worker-dsh' && (
        <rect x="6.8" y="8.4" width="10.4" height="2.4" rx="1.2" fill="#0284c7" stroke="#bae6fd" strokeWidth="0.6" />
      )}
      {role === 'worker-a2a' && (
        <circle cx="17.8" cy="6.2" r="1.9" fill="#a855f7" stroke="#ffffff" strokeWidth="0.7" />
      )}
    </g>
  )
}

function folderAccentColor(role: KittenAvatarRole, accentColor?: string): string {
  if (accentColor) return accentColor
  if (role === 'group') return '#38bdf8'
  return ROLE_PALETTE[role].collar
}

/** Unified folder+kitten SVG glyph: open folder reveals peeking kitten; closed folder hides kitten. */
function FolderKittenGlyph({ role, folderState, accentColor }: {
  role: KittenAvatarRole
  folderState: KittenFolderState
  accentColor?: string
}) {
  const tabColor = folderAccentColor(role, accentColor)
  if (folderState === 'closed') {
    return (
      <g>
        <path
          className="dt-folder-back"
          d="M2.5 6.4 C2.5 5.4 3.3 4.6 4.3 4.6 L8.8 4.6 C9.5 4.6 10.1 4.9 10.5 5.5 L11.7 7.0 L19.7 7.0 C20.7 7.0 21.5 7.8 21.5 8.8 L21.5 18.8 C21.5 19.9 20.6 20.8 19.5 20.8 L4.5 20.8 C3.4 20.8 2.5 19.9 2.5 18.8 Z"
        />
        <path d="M4.3 5.8 L8.9 5.8" stroke={tabColor} strokeWidth="1.6" strokeLinecap="round" />
        <path
          className="dt-folder-front"
          d="M2.5 9.2 C2.5 8.5 3.1 8.0 3.8 8.0 L20.2 8.0 C20.9 8.0 21.5 8.5 21.5 9.2 L21.5 18.8 C21.5 19.9 20.6 20.8 19.5 20.8 L4.5 20.8 C3.4 20.8 2.5 19.9 2.5 18.8 Z"
        />
        <line x1="7.5" y1="14.4" x2="16.5" y2="14.4" stroke={tabColor} strokeWidth="1.4" strokeLinecap="round" opacity="0.6" />
      </g>
    )
  }
  const headTransform = role === 'group' ? 'translate(2.4, -0.6) scale(0.8)' : 'translate(2.64, 0.2) scale(0.78)'
  return (
    <g>
      <path
        className="dt-folder-back"
        d="M2.5 5.6 C2.5 4.6 3.3 3.8 4.3 3.8 L8.5 3.8 C9.2 3.8 9.8 4.1 10.2 4.6 L11.3 6.0 L19.7 6.0 C20.7 6.0 21.5 6.8 21.5 7.8 L21.5 18.8 C21.5 19.9 20.6 20.8 19.5 20.8 L4.5 20.8 C3.4 20.8 2.5 19.9 2.5 18.8 Z"
      />
      <path d="M4.2 4.9 L8.6 4.9" stroke={tabColor} strokeWidth="1.5" strokeLinecap="round" />
      <g data-kitten-head="true" transform={headTransform}>
        <KittenHeadGlyph role={role} accentColor={accentColor} />
      </g>
      <path
        className="dt-folder-front"
        d="M1.5 14.6 C1.4 13.9 2.0 13.4 2.7 13.4 L21.3 13.4 C22.0 13.4 22.6 13.9 22.5 14.6 L21.4 19.8 C21.2 20.6 20.5 21.2 19.6 21.2 L4.4 21.2 C3.5 21.2 2.8 20.6 2.6 19.8 Z"
      />
      <line x1="8.6" y1="17.3" x2="15.4" y2="17.3" stroke={tabColor} strokeWidth="1.5" strokeLinecap="round" opacity="0.85" />
    </g>
  )
}

/** Rounded-square Kitten Crew status avatar badge (or unified folder+kitten icon when `folderState` is set). */
export function KittenSquareAvatar({
  role,
  presence = 'idle',
  dotState,
  nativeStatus,
  a2aStatus,
  showCornerDot = true,
  folderState,
  size = 22,
  label,
  shape,
  accentColor,
  active,
  className,
}: KittenSquareAvatarProps) {
  const badgeState: KittenAvatarPresence = presence === 'idle' && active ? 'open' : presence
  const markerState = dotState ?? (presence === 'open' || presence === 'error' ? 'idle' : presence)
  const visibleLamp = visibleRosterStatus(nativeStatus, a2aStatus)
  const lampDetail = secondaryRosterLabel(visibleLamp, nativeStatus, a2aStatus)
  const baseClass = folderState ? 'dt-roster-avatar dt-kitten-folder' : 'dt-roster-avatar dt-kitten-sq'
  const sqClass = className ? `${baseClass} ${className}` : baseClass
  return (
    <span
      className="dt-roster-avatar-wrap"
      data-kitten-avatar={role}
      data-folder-state={folderState}
      data-state={badgeState}
      data-active={active ? 'true' : undefined}
    >
      <span
        className={sqClass}
        data-role={role}
        data-folder-state={folderState}
        data-state={badgeState}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <svg viewBox="0 0 24 24" width={size} height={size} className="dt-kitten-sq-svg" aria-hidden="true">
          {folderState
            ? <FolderKittenGlyph role={role} folderState={folderState} accentColor={accentColor} />
            : <g data-kitten-head="true"><KittenHeadGlyph role={role} accentColor={accentColor} /></g>}
        </svg>
      </span>
      {showCornerDot && visibleLamp && visibleLamp.state !== 'idle' && (
        <span className="dt-roster-corner-dot" data-native-state={visibleLamp.state}>
          <NativeStateDot
            state={visibleLamp.state}
            label={visibleLamp.label}
            size={visibleLamp.state === 'ongoing' ? 12 : 10}
          />
          {lampDetail && <span className="dt-roster-sr">{lampDetail}</span>}
        </span>
      )}
      {showCornerDot && !nativeStatus && !a2aStatus && label !== undefined && (
        <span
          className="dt-roster-presence"
          data-state={markerState}
          data-shape={shape}
          title={label}
          role="img"
          aria-label={label}
        />
      )}
    </span>
  )
}
