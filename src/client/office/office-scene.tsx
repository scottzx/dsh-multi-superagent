/** Option B Glass Command Office SVG canvas with 6-role Kitten Crew, Feishu/GitHub signal cabinets, L1 studio pods, Catnip Lounge, and 2x6 Hot-Desk Array. */
import { useMemo, type KeyboardEvent } from 'react'
import { KittenActor, type KittenState } from './office-kittens.tsx'
import {
  computeOfficeLayout,
  type AgentActivityState,
  type OfficeFilter,
  type OfficeModel,
  type OfficeProjectZone,
  type OfficeTempDesk,
  type Point2D,
  type SourceHealthState,
  type TempDeskState,
} from './office-model.ts'

export type OfficeSelection =
  | { kind: 'bob' }
  | { kind: 'alice' }
  | { kind: 'zone'; id: string }
  | { kind: 'desk'; id: string }
  | { kind: 'lounge' }

export interface OfficeSceneLabels {
  canvasAriaLabel: string
  commandDeckTitle: string
  tempPoolTitle: string
  tempPoolStandby: string
  zonesEmpty: string
  sourceFeishuScreen: string
  sourceGithubCabinet: string
  bobBadgeName: string
  aliceBadgeName: string
  loungeTitle: string
  loungeJogging: (count: number) => string
  loungeAllHands: string
  loungeCatTree: string
  bobLabel: string
  aliceLabel: string
  loungeAria: string
  zoneAria: (zone: OfficeProjectZone) => string
  deskAria: (desk: OfficeTempDesk) => string
  overflowMore: (count: number) => string
}

export interface OfficeSceneProps {
  model: OfficeModel
  selection?: OfficeSelection
  onSelect: (next: OfficeSelection) => void
  filter: OfficeFilter
  zoom: number
  reducedMotion: boolean
  labels: OfficeSceneLabels
}

function trimLabel(text: string, max = 15): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function onActivateKey(event: KeyboardEvent<SVGGElement>, action: () => void): void {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    action()
  }
}

function stateAccent(state: AgentActivityState | TempDeskState): string {
  if (state === 'attention') return 'var(--dsh-st-alert, #e11d48)'
  if (state === 'working') return 'var(--dsh-st-work, #2563eb)'
  if (state === 'chat') return 'var(--dsh-st-chat, #6366f1)'
  if (state === 'done') return 'var(--dsh-st-done, #059669)'
  if (state === 'queued') return 'var(--off-warn, #d97706)'
  return 'var(--dsh-slab-stroke, #94a3b8)'
}

function deskKittenState(state: TempDeskState): KittenState {
  if (state === 'attention') return 'attention'
  if (state === 'working') return 'working'
  return 'idle'
}

function sourceLedColor(state: SourceHealthState, okDefault: string): string {
  if (state === 'error') return 'var(--dsh-st-alert, #e11d48)'
  if (state === 'ok') return okDefault
  return 'var(--dsh-st-idle, #64748b)'
}

/** Mini architectural potted plant accent flanking the L0 command wall. */
function PottedPlant({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x}, ${y})`} aria-hidden="true">
      <ellipse cx="0" cy="14" rx="11" ry="5" fill="var(--dsh-slab-shadow, rgba(15, 23, 42, 0.09))" />
      <path d="M -8 4 L 8 4 L 6 15 L -6 15 Z" fill="var(--dsh-desk-top, #ffffff)" stroke="var(--dsh-slab-stroke, #94a3b8)" strokeWidth="1" />
      <ellipse cx="-5" cy="-2" rx="6" ry="9" transform="rotate(-25 -5 -2)" fill="#10b981" />
      <ellipse cx="5" cy="-3" rx="6" ry="9" transform="rotate(22 5 -3)" fill="#059669" />
      <ellipse cx="0" cy="-7" rx="5" ry="9" fill="#34d399" />
    </g>
  )
}

/** Left L0 3D Feishu Real-Time Ingress Screen with live health LED and waveform lines. */
function FeishuIngressScreen({ x, y, state, label }: { x: number; y: number; state: SourceHealthState; label: string }) {
  const accent = sourceLedColor(state, '#10b981')
  const active = state === 'ok'
  return (
    <g transform={`translate(${x}, ${y})`} data-source-id="feishu" data-source-state={state}>
      <rect x="-66" y="-25" width="132" height="60" rx="13" fill="var(--dsh-slab-right, #cbd5e1)" opacity="0.7" />
      <rect x="-66" y="-29" width="132" height="59" rx="13" fill="var(--dsh-slab-top, #ffffff)" stroke={accent} strokeWidth="1.35" />
      <rect x="-56" y="-20" width="112" height="29" rx="6" fill="var(--dsh-screen-back, #0f172a)" />
      <circle cx="-45" cy="-10" r="3" fill={accent} className={state !== 'off' ? 'dt-off-led-1' : undefined} />
      <line x1="-36" y1="-10" x2={active ? 20 : -8} y2="-10" stroke={active ? '#34d399' : accent} strokeWidth="2" strokeLinecap="round" />
      <line x1="-36" y1="-2" x2={active ? 38 : 6} y2="-2" stroke={active ? '#60a5fa' : '#475569'} strokeWidth="1.8" strokeLinecap="round" opacity="0.85" />
      <circle cx="-44" cy="21" r="3.2" fill={accent} />
      <text x="4" y="24" textAnchor="middle" fill="var(--dsh-label-text, #0f172a)" fontSize="9.8" fontWeight="700">
        {label}
      </text>
    </g>
  )
}

/** Right L0 3D GitHub Signal Cabinet with twin dark racks and live indicator LEDs. */
function GithubSignalCabinet({ x, y, state, label }: { x: number; y: number; state: SourceHealthState; label: string }) {
  const accent = sourceLedColor(state, '#6366f1')
  const blinking = state !== 'off'
  return (
    <g transform={`translate(${x}, ${y})`} data-source-id="github" data-source-state={state}>
      <rect x="-66" y="-25" width="132" height="60" rx="13" fill="var(--dsh-slab-right, #cbd5e1)" opacity="0.7" />
      <rect x="-66" y="-29" width="132" height="59" rx="13" fill="var(--dsh-slab-top, #ffffff)" stroke={accent} strokeWidth="1.35" />
      <rect x="-50" y="-20" width="44" height="29" rx="4" fill="#1e293b" stroke="#475569" strokeWidth="0.9" />
      <circle cx="-42" cy="-13" r="1.8" fill={accent} className={blinking ? 'dt-off-led-1' : undefined} />
      <circle cx="-35" cy="-13" r="1.8" fill={state === 'error' ? '#fb7185' : '#34d399'} className={blinking ? 'dt-off-led-2' : undefined} />
      <line x1="-27" y1="-13" x2="-13" y2="-13" stroke="#64748b" strokeWidth="1.5" />
      <circle cx="-42" cy="-5" r="1.8" fill={state === 'off' ? '#64748b' : '#38bdf8'} className={blinking ? 'dt-off-led-2' : undefined} />
      <line x1="-27" y1="-5" x2="-13" y2="-5" stroke="#64748b" strokeWidth="1.5" />
      <rect x="6" y="-20" width="44" height="29" rx="4" fill="#1e293b" stroke="#475569" strokeWidth="0.9" />
      <circle cx="14" cy="-13" r="1.8" fill={state === 'error' ? '#fb7185' : '#34d399'} className={blinking ? 'dt-off-led-2' : undefined} />
      <circle cx="21" cy="-13" r="1.8" fill={accent} className={blinking ? 'dt-off-led-1' : undefined} />
      <line x1="29" y1="-13" x2="43" y2="-13" stroke="#64748b" strokeWidth="1.5" />
      <circle cx="14" cy="-5" r="1.8" fill={state === 'off' ? '#64748b' : '#f59e0b'} className={blinking ? 'dt-off-led-1' : undefined} />
      <line x1="29" y1="-5" x2="43" y2="-5" stroke="#64748b" strokeWidth="1.5" />
      <circle cx="-44" cy="21" r="3.2" fill={accent} />
      <text x="4" y="24" textAnchor="middle" fill="var(--dsh-label-text, #0f172a)" fontSize="9.8" fontWeight="700">
        {label}
      </text>
    </g>
  )
}

/** Curved cubic dispatch path between two canvas points. */
function curvePath(from: Point2D, to: Point2D, bend = 34): string {
  const mx = (from.x + to.x) / 2
  const my = (from.y + to.y) / 2
  return `M ${from.x} ${from.y} C ${from.x} ${from.y + bend}, ${mx} ${my - bend * 0.25}, ${to.x} ${to.y}`
}

export function OfficeScene({
  model,
  selection,
  onSelect,
  filter,
  zoom,
  reducedMotion,
  labels,
}: OfficeSceneProps) {
  const layout = useMemo(() => computeOfficeLayout(model), [model])
  const { commandDeck, projectZones, tempPool, overflowCount, lounge } = model

  const isSelected = (kind: OfficeSelection['kind'], id?: string): boolean => {
    if (!selection || selection.kind !== kind) return false
    if (kind === 'bob' || kind === 'alice' || kind === 'lounge') return true
    return 'id' in selection && selection.id === id
  }

  const isZoneDimmed = (zone: OfficeProjectZone): boolean => {
    if (filter === 'busy') return zone.pmState !== 'working' && zone.activeCount === 0
    if (filter === 'attention') return zone.pmState !== 'attention' && zone.attentionCount === 0
    return false
  }

  const isDeskDimmed = (desk: OfficeTempDesk): boolean => {
    if (filter === 'busy') return desk.state !== 'working'
    if (filter === 'attention') return desk.state !== 'attention'
    return false
  }

  const isMemberDimmed = (state: AgentActivityState): boolean => {
    if (filter === 'busy') return state !== 'working'
    if (filter === 'attention') return state !== 'attention'
    return false
  }

  const isAutoFit = zoom === 1
  const scaledWidth = Math.round(layout.width * zoom)
  const scaledHeight = Math.round(layout.height * zoom)

  const bobPos = layout.bob
  const alicePos = layout.alice
  const deckTopY = layout.deck.cy - layout.deck.d / 2
  const deckBottomY = layout.deck.cy + layout.deck.d / 2
  const deckLeftX = layout.deck.cx - layout.deck.w / 2
  const deckRightX = layout.deck.cx + layout.deck.w / 2
  const aliceDispatchOrigin: Point2D = { x: layout.deck.cx, y: deckBottomY + 2 }

  const feishuSource = commandDeck.sources.find(s => s.id === 'feishu') ?? { id: 'feishu' as const, state: 'off' as const }
  const githubSource = commandDeck.sources.find(s => s.id === 'github') ?? { id: 'github' as const, state: 'off' as const }

  const l1ZoneBandY = layout.deck.cy + 80
  const l1ZoneBandH = Math.max(120, layout.poolFrame.y - l1ZoneBandY - 14)

  return (
    <svg
      className="dt-off-svg"
      role="img"
      aria-label={labels.canvasAriaLabel}
      data-fit={isAutoFit ? 'auto' : 'zoomed'}
      data-reduced-motion={reducedMotion ? 'true' : undefined}
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      preserveAspectRatio="xMidYMid meet"
      width={isAutoFit ? undefined : scaledWidth}
      height={isAutoFit ? undefined : scaledHeight}
      style={isAutoFit ? undefined : { width: `${scaledWidth}px`, minWidth: `${scaledWidth}px`, height: `${scaledHeight}px` }}
    >
      <defs>
        <pattern id="dt-off-iso-grid" width="48" height="24" patternUnits="userSpaceOnUse">
          <path d="M 24 0 L 48 12 L 24 24 L 0 12 Z" fill="none" stroke="var(--off-grid)" strokeWidth="0.7" />
        </pattern>
      </defs>

      {/* Layer 0: Subtle architectural grid & Option B rounded glass floor slab */}
      <g className="dt-off-arch-layer" aria-hidden="true">
        <rect x={0} y={0} width={layout.width} height={layout.height} fill="url(#dt-off-iso-grid)" />
        {/* 2.5D bottom slab extrusion */}
        <rect
          x={layout.shellFrame.x}
          y={layout.shellFrame.y + 8}
          width={layout.shellFrame.width}
          height={layout.shellFrame.height}
          rx={24}
          fill="var(--dsh-slab-right, #cbd5e1)"
          opacity={0.75}
        />
        {/* Main architectural glass deck floor */}
        <rect
          x={layout.shellFrame.x}
          y={layout.shellFrame.y}
          width={layout.shellFrame.width}
          height={layout.shellFrame.height}
          rx={24}
          fill="var(--dsh-room-floor, #f8fafd)"
          stroke="var(--dsh-room-rim, #cbd5e1)"
          strokeWidth={1.5}
        />
        {/* Soft upper glass header frieze */}
        <path
          d={`M ${layout.shellFrame.x + 1} ${layout.shellFrame.y + 28} C ${layout.shellFrame.x + 1} ${layout.shellFrame.y + 11}, ${layout.shellFrame.x + 13} ${layout.shellFrame.y + 1}, ${layout.shellFrame.x + 28} ${layout.shellFrame.y + 1} L ${layout.shellFrame.x + layout.shellFrame.width - 28} ${layout.shellFrame.y + 1} C ${layout.shellFrame.x + layout.shellFrame.width - 13} ${layout.shellFrame.y + 1}, ${layout.shellFrame.x + layout.shellFrame.width - 1} ${layout.shellFrame.y + 11}, ${layout.shellFrame.x + layout.shellFrame.width - 1} ${layout.shellFrame.y + 28} L ${layout.shellFrame.x + layout.shellFrame.width - 1} ${layout.shellFrame.y + 52} L ${layout.shellFrame.x + 1} ${layout.shellFrame.y + 52} Z`}
          fill="var(--dsh-room-wall, #e8eef7)"
          opacity={0.65}
        />
        {/* L1 studio gallery subtle recessed floor */}
        <rect
          x={layout.loungeFrame.x}
          y={l1ZoneBandY}
          width={layout.width - layout.loungeFrame.x * 2}
          height={l1ZoneBandH}
          rx={18}
          fill="var(--dsh-room-floor-alt, #f1f5fb)"
          opacity={0.75}
        />
        {/* Subtle corridor guide dashes */}
        <line x1={layout.loungeFrame.x + 28} y1={l1ZoneBandY + 18} x2={layout.width - layout.loungeFrame.x - 28} y2={l1ZoneBandY + 18}
          stroke="var(--dsh-corridor-line, #cbd5e1)" strokeWidth={1.1} strokeDasharray="5 5" opacity={0.55} />
        <line x1={layout.deck.cx - 138} y1={l1ZoneBandY} x2={layout.deck.cx - 138} y2={l1ZoneBandY + l1ZoneBandH}
          stroke="var(--dsh-corridor-line, #cbd5e1)" strokeWidth={1.1} strokeDasharray="5 5" opacity={0.45} />
        <line x1={layout.deck.cx + 138} y1={l1ZoneBandY} x2={layout.deck.cx + 138} y2={l1ZoneBandY + l1ZoneBandH}
          stroke="var(--dsh-corridor-line, #cbd5e1)" strokeWidth={1.1} strokeDasharray="5 5" opacity={0.45} />
        {/* Flanking potted plants */}
        {layout.plants.map((plant, idx) => <PottedPlant key={idx} x={plant.x} y={plant.y} />)}
      </g>

      {/* Layer 1 (strictly under platforms): L0<->Sources, L0->L1 dispatch beams, and L1->Temp-Pool tethers */}
      <g className="dt-off-links-layer" aria-hidden="true">
        {/* Feishu & GitHub ingress beams */}
        <g className="dt-off-source-links">
          <path
            className={feishuSource.state === 'error' ? 'dt-off-flow-alert' : feishuSource.state === 'ok' ? 'dt-off-flow-active' : 'dt-off-flow-idle'}
            data-highlighted={isSelected('alice') || isSelected('bob') ? 'true' : undefined}
            d={`M ${layout.sources.feishu.x + 66} ${layout.sources.feishu.y} C ${layout.sources.feishu.x + 106} ${layout.sources.feishu.y}, ${deckLeftX - 36} ${layout.deck.cy}, ${deckLeftX} ${layout.deck.cy}`}
          />
          <path
            className={githubSource.state === 'error' ? 'dt-off-flow-alert' : githubSource.state === 'ok' ? 'dt-off-flow-active' : 'dt-off-flow-idle'}
            data-highlighted={isSelected('alice') || isSelected('bob') ? 'true' : undefined}
            d={`M ${layout.sources.github.x - 66} ${layout.sources.github.y} C ${layout.sources.github.x - 106} ${layout.sources.github.y}, ${deckRightX + 36} ${layout.deck.cy}, ${deckRightX} ${layout.deck.cy}`}
          />
        </g>

        {/* L0 -> L1 dispatch curves */}
        <g className="dt-off-dispatch-layer">
          {commandDeck.links.filter(link => link.kind === 'dispatch').map(link => {
            const target = layout.zoneMap[link.to]
            if (!target) return null
            const toPoint: Point2D = { x: target.x, y: target.y - 44 }
            const cls = link.attention
              ? 'dt-off-flow-alert'
              : link.active
                ? 'dt-off-flow-active'
                : 'dt-off-flow-idle'
            const highlighted = isSelected('alice') || isSelected('zone', link.to)
            return (
              <path
                key={link.id}
                className={cls}
                data-highlighted={highlighted ? 'true' : undefined}
                d={curvePath(aliceDispatchOrigin, toPoint, 34)}
              />
            )
          })}
        </g>

        {/* L1 / Alice -> Temp Desk tethers */}
        <g className="dt-off-tether-layer">
          {tempPool.map((desk, index) => {
            const anchor = layout.desks[index]
            if (!anchor) return null
            const target = desk.ownerZoneId && layout.zoneMap[desk.ownerZoneId]
              ? { x: layout.zoneMap[desk.ownerZoneId]!.x, y: layout.zoneMap[desk.ownerZoneId]!.y + 42 }
              : aliceDispatchOrigin
            const from = { x: anchor.cx, y: anchor.cy - 22 }
            const highlighted = isSelected('desk', desk.id)
              || (desk.ownerZoneId ? isSelected('zone', desk.ownerZoneId) : isSelected('alice'))
            return (
              <path
                key={`tether:${desk.id}`}
                className="dt-off-tether"
                data-active={desk.state === 'working' ? 'true' : undefined}
                data-alert={desk.state === 'attention' ? 'true' : undefined}
                data-highlighted={highlighted ? 'true' : undefined}
                d={`M ${from.x} ${from.y} C ${from.x} ${from.y - 36}, ${target.x} ${target.y + 36}, ${target.x} ${target.y}`}
              />
            )
          })}
        </g>
      </g>

      {/* Layer 2: L0 Glass Command Cabin + Feishu Ingress Screen + GitHub Signal Cabinet */}
      <g className="dt-off-deck-layer">
        <FeishuIngressScreen
          x={layout.sources.feishu.x}
          y={layout.sources.feishu.y}
          state={feishuSource.state}
          label={labels.sourceFeishuScreen}
        />
        <GithubSignalCabinet
          x={layout.sources.github.x}
          y={layout.sources.github.y}
          state={githubSource.state}
          label={labels.sourceGithubCabinet}
        />

        {/* L0 double-layer glass command cabin */}
        <g aria-hidden="true">
          <rect
            x={deckLeftX}
            y={deckTopY + 5}
            width={layout.deck.w}
            height={layout.deck.d}
            rx={22}
            fill="var(--dsh-slab-right, #cbd5e1)"
            opacity={0.7}
          />
          <rect
            x={deckLeftX}
            y={deckTopY}
            width={layout.deck.w}
            height={layout.deck.d}
            rx={22}
            fill="var(--dsh-rug-l0, #e8f0fe)"
            stroke="var(--dsh-rug-l0-border, #60a5fa)"
            strokeWidth={1.8}
          />
          <rect
            x={deckLeftX + 8}
            y={deckTopY + 7}
            width={layout.deck.w - 16}
            height={layout.deck.d - 14}
            rx={16}
            fill="var(--dsh-slab-top, #ffffff)"
            fillOpacity={0.78}
            stroke="var(--dsh-st-work, #2563eb)"
            strokeOpacity={0.32}
            strokeWidth={1}
          />
          {/* Central holographic briefing table */}
          <ellipse cx={layout.deck.cx} cy={layout.deck.cy + 14} rx={24} ry={10}
            fill="var(--dsh-rug-l0, #eff6ff)" stroke="var(--dsh-rug-l0-border, #60a5fa)" strokeWidth={1.1} />
        </g>

        {/* L0 floating capsule title pill strictly above cabin top border (y=36..56 <= 62) */}
        <g className="dt-off-deck-title-pill">
          <rect
            x={layout.deck.cx - 80}
            y={deckTopY - 24}
            width={160}
            height={20}
            rx={10}
            fill="var(--dsh-label-plate, rgba(255, 255, 255, 0.96))"
            stroke="var(--dsh-rug-l0-border, #3b82f6)"
            strokeWidth={1.25}
          />
          <text
            x={layout.deck.cx}
            y={deckTopY - 10.5}
            textAnchor="middle"
            fontSize={10.5}
            fontWeight={700}
            letterSpacing="0.03em"
            fill="var(--dsh-st-work, #2563eb)"
          >
            {labels.commandDeckTitle}
          </text>
        </g>

        {/* Bob <-> Alice collaboration arc */}
        {(() => {
          const collab = commandDeck.links.find(l => l.kind === 'collab')
          const cls = collab?.attention ? 'dt-off-flow-alert' : collab?.active ? 'dt-off-flow-active' : 'dt-off-flow-idle'
          return (
            <path
              className={cls}
              data-highlighted={isSelected('bob') || isSelected('alice') ? 'true' : undefined}
              d={`M ${bobPos.x + 18} ${bobPos.y - 16} Q ${layout.deck.cx} ${bobPos.y - 36} ${alicePos.x - 18} ${alicePos.y - 16}`}
            />
          )
        })()}

        {/* Bob interactive station */}
        <g
          className="dt-off-node"
          role="button"
          tabIndex={0}
          aria-label={labels.bobLabel}
          aria-pressed={isSelected('bob')}
          data-office-node="bob"
          data-selected={isSelected('bob') ? 'true' : undefined}
          data-dimmed={isMemberDimmed(commandDeck.bob.state) ? 'true' : undefined}
          onClick={() => onSelect({ kind: 'bob' })}
          onKeyDown={event => onActivateKey(event, () => onSelect({ kind: 'bob' }))}
        >
          <ellipse className="dt-off-focus-ring" cx={bobPos.x} cy={bobPos.y + 2} rx={32} ry={18}
            fill="transparent" stroke="var(--dsh-st-work, #2563eb)" strokeDasharray="4 2" strokeOpacity={0} />
          <KittenActor
            role="bob"
            state={commandDeck.bob.state}
            x={bobPos.x}
            y={bobPos.y}
            scale={1.04}
            alertCount={commandDeck.bob.attentionCount}
            phaseDelaySec={-0.3}
          />
          <g transform={`translate(${bobPos.x}, ${bobPos.y + 30})`}>
            <rect x={-36} y={-8.5} width={72} height={16} rx={8}
              fill="var(--dsh-label-plate, rgba(255, 255, 255, 0.95))" stroke="var(--dsh-slab-stroke, #cbd5e1)" strokeWidth={0.9} />
            <text x={0} y={3} textAnchor="middle" fontSize={10} fontWeight={700} fill="var(--dsh-label-text, #0f172a)">
              {labels.bobBadgeName}
            </text>
          </g>
        </g>

        {/* Alice interactive station */}
        <g
          className="dt-off-node"
          role="button"
          tabIndex={0}
          aria-label={labels.aliceLabel}
          aria-pressed={isSelected('alice')}
          data-office-node="alice"
          data-selected={isSelected('alice') ? 'true' : undefined}
          data-dimmed={isMemberDimmed(commandDeck.alice.state) ? 'true' : undefined}
          onClick={() => onSelect({ kind: 'alice' })}
          onKeyDown={event => onActivateKey(event, () => onSelect({ kind: 'alice' }))}
        >
          <ellipse className="dt-off-focus-ring" cx={alicePos.x} cy={alicePos.y + 2} rx={32} ry={18}
            fill="transparent" stroke="var(--dsh-st-work, #2563eb)" strokeDasharray="4 2" strokeOpacity={0} />
          <KittenActor
            role="alice"
            state={commandDeck.alice.state}
            x={alicePos.x}
            y={alicePos.y}
            scale={1.04}
            facingLeft
            alertCount={commandDeck.alice.attentionCount}
            phaseDelaySec={-1.4}
          />
          <g transform={`translate(${alicePos.x}, ${alicePos.y + 30})`}>
            <rect x={-38} y={-8.5} width={76} height={16} rx={8}
              fill="var(--dsh-label-plate, rgba(255, 255, 255, 0.95))" stroke="var(--dsh-slab-stroke, #cbd5e1)" strokeWidth={0.9} />
            <text x={0} y={3} textAnchor="middle" fontSize={10} fontWeight={700} fill="var(--dsh-label-text, #0f172a)">
              {labels.aliceBadgeName}
            </text>
          </g>
        </g>
      </g>

      {/* Layer 3: L1 Glass Rounded Project Studio Islands */}
      <g className="dt-off-zones-layer">
        {projectZones.length === 0 && (
          <g>
            <rect x={layout.deck.cx - 120} y={236} width={240} height={64} rx={16}
              fill="var(--dsh-slab-top, #ffffff)" stroke="var(--dsh-slab-stroke, #cbd5e1)" strokeWidth={1.1} strokeDasharray="5 4" />
            <text x={layout.deck.cx} y={272} textAnchor="middle" fontSize={11} fill="var(--off-ink-muted, #526074)">
              {labels.zonesEmpty}
            </text>
          </g>
        )}

        {projectZones.map((zone, index) => {
          const anchor = layout.zones[index]!
          const selected = isSelected('zone', zone.id)
          const dimmed = isZoneDimmed(zone)
          const accent = stateAccent(zone.pmState)
          const halfW = layout.zoneSize.w / 2
          const halfH = layout.zoneSize.d / 2
          const primaryAssistant = zone.assistants[0]
          const assistantState: KittenState = primaryAssistant
            ? primaryAssistant.state
            : zone.pmState === 'done'
              ? 'done'
              : 'idle'
          const showCollabArc = zone.pmState === 'working' || zone.pmState === 'chat' || assistantState === 'working' || assistantState === 'chat'
          const extraAssistants = Math.max(0, zone.assistants.length - 1)
          const alertText = zone.attentionCount > 1 ? `!${zone.attentionCount}` : '!'
          const alertW = zone.attentionCount > 9 ? 30 : zone.attentionCount > 1 ? 24 : 18

          return (
            <g
              key={zone.id}
              className="dt-off-node"
              role="button"
              tabIndex={0}
              aria-label={labels.zoneAria(zone)}
              aria-pressed={selected}
              data-office-node={`zone:${zone.id}`}
              data-zone-state={zone.pmState}
              data-heat={zone.heat}
              data-selected={selected ? 'true' : undefined}
              data-dimmed={dimmed ? 'true' : undefined}
              onClick={() => onSelect({ kind: 'zone', id: zone.id })}
              onKeyDown={event => onActivateKey(event, () => onSelect({ kind: 'zone', id: zone.id }))}
            >
              <title>{`${zone.name} (${zone.cwdBasename})`}</title>
              {/* Selection halo */}
              <rect
                className="dt-off-focus-ring"
                x={anchor.cx - halfW - 6}
                y={anchor.cy - halfH - 8}
                width={layout.zoneSize.w + 12}
                height={layout.zoneSize.d + 18}
                rx={20}
                fill="none"
                stroke="var(--dsh-st-work, #2563eb)"
                strokeDasharray="6 3"
                strokeOpacity={0}
              />
              {/* 2.5D island bottom extrusion */}
              <rect x={anchor.cx - halfW} y={anchor.cy - halfH + 5} width={layout.zoneSize.w} height={layout.zoneSize.d} rx={16}
                fill="var(--dsh-slab-right, #cbd5e1)" />
              {/* Glass studio island top surface */}
              <rect x={anchor.cx - halfW} y={anchor.cy - halfH} width={layout.zoneSize.w} height={layout.zoneSize.d} rx={16}
                fill="var(--dsh-slab-top, #ffffff)" stroke={accent} strokeWidth={zone.pmState === 'attention' || selected ? 2.0 : 1.35} />
              {/* Translucent glass skylight canopy */}
              <path
                d={`M ${anchor.cx - halfW + 12} ${anchor.cy - halfH + 6} L ${anchor.cx - halfW + 12} ${anchor.cy - halfH - 7} Q ${anchor.cx - halfW + 12} ${anchor.cy - halfH - 11} ${anchor.cx - halfW + 18} ${anchor.cy - halfH - 11} L ${anchor.cx + 50} ${anchor.cy - halfH - 11} Q ${anchor.cx + 56} ${anchor.cy - halfH - 11} ${anchor.cx + 56} ${anchor.cy - halfH - 7} L ${anchor.cx + 56} ${anchor.cy - halfH + 6} Z`}
                fill={accent}
                fillOpacity={0.11}
                stroke={accent}
                strokeOpacity={0.48}
                strokeWidth={1.05}
              />
              {/* Inner floor rug */}
              <rect x={anchor.cx - halfW + 18} y={anchor.cy - 18} width={layout.zoneSize.w - 36} height={42} rx={10}
                fill="var(--dsh-rug-pod, #eef2f8)" opacity={0.86} />
              {/* Tiny succulent center mark */}
              <circle cx={anchor.cx} cy={anchor.cy + 4} r={4.5} fill="#10b981" opacity={0.22} />
              <circle cx={anchor.cx} cy={anchor.cy + 4} r={2.2} fill="#10b981" />

              {/* PM <-> Assistant collaboration micro-arc */}
              {showCollabArc && (
                <g aria-hidden="true">
                  <path
                    d={`M ${anchor.cx - 34} ${anchor.cy - 14} Q ${anchor.cx} ${anchor.cy - 34} ${anchor.cx + 34} ${anchor.cy - 14}`}
                    fill="none"
                    stroke="var(--dsh-st-chat, #6366f1)"
                    strokeWidth={1.5}
                    strokeDasharray="4 4"
                    className="dt-off-collab-arc"
                  />
                  <circle cx={anchor.cx} cy={anchor.cy - 24} r={2.4} fill="var(--dsh-st-chat, #6366f1)" />
                </g>
              )}

              {/* Left seat: PM Tabby Sheriff Cat */}
              <KittenActor
                role="pm"
                state={zone.pmState}
                x={anchor.cx - 44}
                y={anchor.cy + 4}
                scale={0.86}
                phaseDelaySec={-((index * 0.45) % 2.2)}
              />

              {/* Right seat: White-Glove Assistant Cat (full brightness when bound, soft standby companion otherwise) */}
              <KittenActor
                role="assistant"
                state={assistantState}
                x={anchor.cx + 46}
                y={anchor.cy + 4}
                scale={0.80}
                facingLeft
                opacity={primaryAssistant ? 1 : 0.52}
                phaseDelaySec={-((index * 0.45 + 0.8) % 2.2)}
              />
              {extraAssistants > 0 && (
                <g transform={`translate(${anchor.cx + 82}, ${anchor.cy + 16})`} aria-hidden="true">
                  <rect x={-12} y={-7} width={24} height={14} rx={7}
                    fill="var(--dsh-label-plate, rgba(255, 255, 255, 0.94))" stroke="var(--dsh-slab-stroke, #cbd5e1)" strokeWidth={0.85} />
                  <text x={0} y={3} textAnchor="middle" fontSize={8.5} fontWeight={700} fill="var(--off-ink-muted, #526074)">
                    +{extraAssistants}
                  </text>
                </g>
              )}

              {/* Top-left compact alert count badge (strictly outside & clear of kitten face) */}
              {zone.attentionCount > 0 && (
                <g transform={`translate(${anchor.cx - halfW + 22}, ${anchor.cy - halfH - 2})`} aria-hidden="true">
                  <rect x={-alertW / 2} y={-8} width={alertW} height={16} rx={8}
                    fill="var(--dsh-st-alert, #e11d48)" stroke="#ffffff" strokeWidth={1.2} />
                  <text x={0} y={3.1} textAnchor="middle" fontSize={9.2} fontWeight={800} fill="#ffffff">
                    {alertText}
                  </text>
                </g>
              )}

              {/* Top-right heat bar & active worker count */}
              <g transform={`translate(${anchor.cx + halfW - 26}, ${anchor.cy - halfH + 14})`} aria-hidden="true">
                <rect x={-18} y={-7.5} width={36} height={15} rx={7.5}
                  fill="var(--dsh-label-plate, rgba(255, 255, 255, 0.94))" stroke="var(--dsh-slab-stroke, #cbd5e1)" strokeWidth={0.9} />
                {[0, 1, 2].map(bar => (
                  <rect
                    key={bar}
                    x={-11 + bar * 3.8}
                    y={-1 - bar * 2}
                    width={2.3}
                    height={4 + bar * 2}
                    rx={0.8}
                    fill={zone.heat > bar ? accent : 'var(--dsh-slab-right, #cbd5e1)'}
                  />
                ))}
                <text x={7.5} y={3.4} textAnchor="middle" fontSize={9.4} fontWeight={700} fill="var(--dsh-label-text, #0f172a)">
                  {zone.activeCount}
                </text>
              </g>

              {/* Bottom-center rounded project nameplate */}
              <g transform={`translate(${anchor.cx}, ${anchor.cy + halfH})`}>
                <rect x={-68} y={-9.5} width={136} height={19} rx={9.5}
                  fill="var(--dsh-label-plate, rgba(255, 255, 255, 0.95))" stroke="var(--dsh-slab-stroke, #cbd5e1)" strokeWidth={0.95} />
                <text x={0} y={3.4} textAnchor="middle" fontSize={10.2} fontWeight={700} fill="var(--dsh-label-text, #0f172a)">
                  {trimLabel(zone.name, 16)}
                </text>
              </g>
            </g>
          )
        })}
      </g>

      {/* Layer 4A: Bottom-Left Catnip Coffee Bar & Treadmill Corner (~24% width) */}
      <g
        className="dt-off-lounge-layer dt-off-node"
        role="button"
        tabIndex={0}
        aria-label={labels.loungeAria}
        aria-pressed={isSelected('lounge')}
        data-office-node="lounge"
        data-idle-count={lounge.idleCount}
        data-selected={isSelected('lounge') ? 'true' : undefined}
        onClick={() => onSelect({ kind: 'lounge' })}
        onKeyDown={event => onActivateKey(event, () => onSelect({ kind: 'lounge' }))}
      >
        <g transform={`translate(${layout.loungeFrame.x}, ${layout.loungeFrame.y})`}>
          <rect className="dt-off-focus-ring" x={-4} y={-4} width={layout.loungeFrame.width + 8} height={layout.loungeFrame.height + 8} rx={20}
            fill="none" stroke="var(--dsh-st-work, #2563eb)" strokeDasharray="5 3" strokeOpacity={0} />
          <rect x={0} y={0} width={layout.loungeFrame.width} height={layout.loungeFrame.height} rx={16}
            fill="var(--dsh-room-lounge, #f5efe6)" stroke="var(--dsh-slab-stroke, #cbd5e1)" strokeWidth={1.25} />
          <text x={14} y={21} fill="var(--off-ink-muted, #475569)" fontSize={10.2} fontWeight={700}>
            {labels.loungeTitle}
          </text>
          {/* Standby counter pill */}
          <g transform={`translate(${layout.loungeFrame.width - 22}, 17)`}>
            <rect x={-14} y={-8} width={28} height={16} rx={8}
              fill="var(--dsh-label-plate, rgba(255, 255, 255, 0.94))" stroke="var(--dsh-slab-stroke, #cbd5e1)" strokeWidth={0.85} />
            <text x={0} y={3.2} textAnchor="middle" fontSize={9.5} fontWeight={700} fill="var(--dsh-label-text, #0f172a)">
              {lounge.idleCount}
            </text>
          </g>

          {/* Espresso bar counter */}
          <g transform="translate(22, 36)" aria-hidden="true">
            <rect x={0} y={10} width={116} height={22} rx={5} fill="var(--dsh-desk-top, #ffffff)" stroke="var(--dsh-slab-stroke, #94a3b8)" strokeWidth={1} />
            <rect x={0} y={27} width={116} height={6} rx={2} fill="var(--dsh-desk-side, #dbe3ef)" />
            <rect x={10} y={-2} width={22} height={16} rx={3} fill="#334155" stroke="#64748b" strokeWidth={0.9} />
            <circle cx={16} cy={4} r={2} fill="#38bdf8" />
            <circle cx={24} cy={4} r={1.5} fill="#10b981" />
            <line x1={18} y1={-5} x2={18} y2={-12} stroke="#94a3b8" strokeWidth={1.2} strokeLinecap="round" className="dt-off-steam-1" />
            <line x1={23} y1={-4} x2={23} y2={-10} stroke="#94a3b8" strokeWidth={1.2} strokeLinecap="round" className="dt-off-steam-2" />
            <rect x={48} y={4} width={6} height={7} rx={1.5} fill="#f97316" />
            <rect x={58} y={4} width={6} height={7} rx={1.5} fill="#3b82f6" />
            <rect x={68} y={4} width={6} height={7} rx={1.5} fill="#10b981" />
            <ellipse cx={94} cy={9} rx={9} ry={4} fill="#fde68a" stroke="#f59e0b" strokeWidth={0.8} />
          </g>

          {/* Mini treadmill + jogging standby kitten */}
          <g transform="translate(62, 130)">
            <polygon points="-34,8 26,8 34,19 -26,19" fill="var(--dsh-desk-top, #ffffff)" stroke="var(--dsh-slab-stroke, #94a3b8)" strokeWidth={1.1} />
            <polygon points="-25,10 22,10 27,17 -20,17" fill="#1e293b" />
            <line x1={-19} y1={13.5} x2={22} y2={13.5} stroke="#64748b" strokeWidth={1.5} strokeDasharray="4 4"
              className={lounge.runnerActive ? 'dt-off-belt' : undefined} />
            <path d="M 22 10 L 28 -14 L 16 -16" fill="none" stroke="var(--dsh-slab-stroke, #94a3b8)" strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" />
            <rect x={13} y={-20} width={13} height={7} rx={2} fill="#0f172a" stroke="#38bdf8" strokeWidth={0.9} />
            {lounge.runnerActive ? (
              <>
                <g className="dt-off-runner">
                  <KittenActor role="worker-dsh" state="done" x={0} y={6} scale={0.70} showDesk={false} />
                </g>
                <text x={4} y={33} textAnchor="middle" fill="var(--off-ink-muted, #526074)" fontSize={8.8} fontWeight={600}>
                  {labels.loungeJogging(lounge.idleCount)}
                </text>
              </>
            ) : (
              <text x={4} y={33} textAnchor="middle" fill="var(--dsh-st-work, #2563eb)" fontSize={8.8} fontWeight={700}>
                {labels.loungeAllHands}
              </text>
            )}
          </g>

          {/* Cute minimalist cat tree & cozy cat bed */}
          <g transform="translate(166, 128)" aria-hidden="true">
            <ellipse cx={0} cy={12} rx={22} ry={10} fill="#6366f1" opacity={0.18} stroke="#6366f1" strokeWidth={1} />
            <rect x={8} y={-16} width={5} height={24} rx={2} fill="#d97706" opacity={0.85} />
            <ellipse cx={10.5} cy={-17} rx={9} ry={4} fill="var(--dsh-desk-top, #ffffff)" stroke="var(--dsh-slab-stroke, #94a3b8)" strokeWidth={0.9} />
            <circle cx={17} cy={-11} r={2.2} fill="#ec4899" />
            <ellipse cx={-5} cy={9} rx={11} ry={6} fill="#818cf8" opacity={0.38} />
            <text x={0} y={35} textAnchor="middle" fill="var(--off-ink-muted, #64748b)" fontSize={8.6}>
              {labels.loungeCatTree}
            </text>
          </g>
        </g>
      </g>

      {/* Layer 4B: Bottom-Right Elastic Hot-Desk Array (~74% width, 2 x 6 max) */}
      <g className="dt-off-pool-layer">
        <rect
          x={layout.poolFrame.x}
          y={layout.poolFrame.y}
          width={layout.poolFrame.width}
          height={layout.poolFrame.height}
          rx={16}
          fill="var(--off-pool-bg)"
          stroke="var(--off-pool-stroke)"
          strokeWidth={1.25}
        />
        <text
          x={layout.poolFrame.x + 16}
          y={layout.poolFrame.y + 21}
          fontSize={10.5}
          fontWeight={700}
          fill="var(--off-ink-muted)"
        >
          {labels.tempPoolTitle}
        </text>
        {overflowCount > 0 && (
          <g data-office-overflow={overflowCount}>
            <rect
              x={layout.poolFrame.x + layout.poolFrame.width - 76}
              y={layout.poolFrame.y + 8}
              width={64}
              height={19}
              rx={9.5}
              fill="var(--off-active-soft)"
              stroke="var(--off-active)"
              strokeWidth={0.95}
            />
            <text
              x={layout.poolFrame.x + layout.poolFrame.width - 44}
              y={layout.poolFrame.y + 20.5}
              textAnchor="middle"
              fontSize={9.8}
              fontWeight={700}
              fill="var(--off-active)"
            >
              {labels.overflowMore(overflowCount)}
            </text>
          </g>
        )}

        {/* Dual bench tables */}
        <rect x={layout.poolFrame.x + 20} y={layout.poolFrame.y + 52} width={layout.poolFrame.width - 40} height={14} rx={5}
          fill="var(--dsh-rug-pod, #eef2f8)" stroke="var(--dsh-room-rim, #cbd5e1)" strokeWidth={0.9} aria-hidden="true" />
        {tempPool.length > 6 && (
          <rect x={layout.poolFrame.x + 20} y={layout.poolFrame.y + 124} width={layout.poolFrame.width - 40} height={14} rx={5}
            fill="var(--dsh-rug-pod, #eef2f8)" stroke="var(--dsh-room-rim, #cbd5e1)" strokeWidth={0.9} aria-hidden="true" />
        )}

        {tempPool.length === 0 ? (
          <g className="dt-off-pool-standby">
            {[-120, 0, 120].map(dx => {
              const cx = layout.poolFrame.x + layout.poolFrame.width / 2 + dx
              const cy = layout.poolFrame.y + 86
              return (
                <g key={dx} opacity={0.55}>
                  <rect x={cx - 34} y={cy - 14} width={68} height={28} rx={9}
                    fill="var(--dsh-desk-top, #ffffff)" stroke="var(--dsh-slab-stroke, #cbd5e1)" strokeWidth={1} strokeDasharray="4 3" />
                  <circle cx={cx} cy={cy} r={4} fill="var(--dsh-slab-right, #cbd5e1)" />
                </g>
              )
            })}
            <text
              x={layout.poolFrame.x + layout.poolFrame.width / 2}
              y={layout.poolFrame.y + 138}
              textAnchor="middle"
              fontSize={11}
              fill="var(--off-ink-muted)"
            >
              {labels.tempPoolStandby}
            </text>
          </g>
        ) : (
          tempPool.map((desk, index) => {
            const anchor = layout.desks[index]!
            const selected = isSelected('desk', desk.id)
            const dimmed = isDeskDimmed(desk)
            const isA2A = desk.executor === 'a2a'
            const execTag = isA2A ? 'A2A' : 'DSH'
            const badgeStroke = isA2A ? 'var(--dsh-badge-a2a-border, #8b5cf6)' : 'var(--dsh-badge-dsh-border, #3b82f6)'
            const badgeText = isA2A ? 'var(--dsh-badge-a2a, #7c3aed)' : 'var(--dsh-badge-dsh, #2563eb)'
            const role = isA2A ? 'worker-a2a' : 'worker-dsh'
            const kState = deskKittenState(desk.state)

            return (
              <g
                key={desk.id}
                className="dt-off-node"
                role="button"
                tabIndex={0}
                aria-label={labels.deskAria(desk)}
                aria-pressed={selected}
                data-office-node={`desk:${desk.id}`}
                data-desk-state={desk.state}
                data-executor={desk.executor}
                data-selected={selected ? 'true' : undefined}
                data-dimmed={dimmed ? 'true' : undefined}
                onClick={() => onSelect({ kind: 'desk', id: desk.id })}
                onKeyDown={event => onActivateKey(event, () => onSelect({ kind: 'desk', id: desk.id }))}
              >
                <title>{desk.title}</title>
                <rect
                  className="dt-off-focus-ring"
                  x={anchor.cx - 46}
                  y={anchor.cy - 30}
                  width={92}
                  height={62}
                  rx={12}
                  fill="none"
                  stroke="var(--dsh-st-work, #2563eb)"
                  strokeDasharray="4 2"
                  strokeOpacity={0}
                />
                <KittenActor
                  role={role}
                  state={kState}
                  x={anchor.cx}
                  y={anchor.cy - 2}
                  scale={0.68}
                  alertCount={desk.pendingCount}
                  phaseDelaySec={-((index * 0.35) % 2.4)}
                />
                <g transform={`translate(${anchor.cx - 31}, ${anchor.cy + 18})`}>
                  <rect x={-14} y={-6} width={28} height={12} rx={6}
                    fill="var(--dsh-label-plate, rgba(255, 255, 255, 0.94))" stroke={badgeStroke} strokeWidth={0.95} />
                  <text x={0} y={2.8} textAnchor="middle" fontSize={7.8} fontWeight={800} fill={badgeText}>
                    {execTag}
                  </text>
                </g>
                <text x={anchor.cx - 13} y={anchor.cy + 21} textAnchor="start" fontSize={8.2} fill="var(--off-ink-muted)">
                  {trimLabel(desk.title, 8)}
                </text>
              </g>
            )
          })
        )}
      </g>
    </svg>
  )
}
