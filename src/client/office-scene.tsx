/** Lightweight 2.5D isometric SVG canvas rendering the three-tier Unattended Command Office (L0 Deck, L1 Project Zones, Temp Pool). */
import { useMemo, type KeyboardEvent } from 'react'
import {
  computeOfficeLayout,
  isoBoxLeft,
  isoBoxRight,
  isoBoxTop,
  type AgentActivityState,
  type OfficeFilter,
  type OfficeModel,
  type OfficeProjectZone,
  type OfficeTempDesk,
  type Point2D,
} from './office-model.ts'

export type OfficeSelection =
  | { kind: 'bob' }
  | { kind: 'alice' }
  | { kind: 'zone'; id: string }
  | { kind: 'desk'; id: string }

export interface OfficeSceneLabels {
  canvasAriaLabel: string
  commandDeckTitle: string
  tempPoolTitle: string
  tempPoolStandby: string
  zonesEmpty: string
  sourceFeishu: string
  sourceGithub: string
  bobLabel: string
  aliceLabel: string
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

function slabOrigin(cx: number, cy: number, w: number, d: number): { ox: number; oy: number } {
  return {
    ox: Math.round((cx - (w - d) / 2) * 10) / 10,
    oy: Math.round((cy - (w + d) / 4) * 10) / 10,
  }
}

function trimLabel(text: string, max = 14): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function onActivateKey(event: KeyboardEvent<SVGGElement>, action: () => void): void {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    action()
  }
}

function stateColor(state: AgentActivityState | 'done' | 'queued'): string {
  if (state === 'attention') return 'var(--off-danger)'
  if (state === 'working') return 'var(--off-active)'
  if (state === 'done') return 'var(--off-ok)'
  if (state === 'queued') return 'var(--off-warn)'
  return 'var(--off-idle)'
}

function IsoSlab({
  cx, cy, w, d, h, topFill, leftFill, rightFill, rimStroke, rimWidth = 1,
}: {
  cx: number; cy: number; w: number; d: number; h: number
  topFill: string; leftFill: string; rightFill: string; rimStroke: string; rimWidth?: number
}) {
  const { ox, oy } = slabOrigin(cx, cy, w, d)
  return <>
    <polygon points={isoBoxTop(0, 0, -h - 3, w, d, ox, oy)} fill="var(--off-shadow)" opacity={0.55} />
    <polygon points={isoBoxLeft(0, 0, 0, w, d, h, ox, oy)} fill={leftFill} stroke="var(--off-slab-stroke)" strokeWidth={0.75} />
    <polygon points={isoBoxRight(0, 0, 0, w, d, h, ox, oy)} fill={rightFill} stroke="var(--off-slab-stroke)" strokeWidth={0.75} />
    <polygon points={isoBoxTop(0, 0, 0, w, d, ox, oy)} fill={topFill} stroke={rimStroke} strokeWidth={rimWidth} />
    <polygon className="dt-off-focus-ring" points={isoBoxTop(-2, -2, 1, w + 4, d + 4, ox, oy)}
      fill="none" stroke="var(--off-active)" strokeWidth={2.2} strokeOpacity={0} />
  </>
}

/** Compact isometric desk + monitor + stylized figure sitting at `(x, y)`. */
function IsoAgentStation({
  x, y, accent, state, label, scale = 1,
}: {
  x: number; y: number; accent: string; state: AgentActivityState | 'done' | 'queued'; label?: string; scale?: number
}) {
  const screenColor = stateColor(state)
  const active = state === 'working' || state === 'attention'
  const deskW = 24 * scale
  const deskD = 15 * scale
  const deskH = 7 * scale
  const { ox, oy } = slabOrigin(x, y + 6 * scale, deskW, deskD)
  return <g>
    {/* Isometric desk */}
    <polygon points={isoBoxLeft(0, 0, 0, deskW, deskD, deskH, ox, oy)} fill="var(--off-desk-left)" stroke="var(--off-slab-stroke)" strokeWidth={0.6} />
    <polygon points={isoBoxRight(0, 0, 0, deskW, deskD, deskH, ox, oy)} fill="var(--off-desk-right)" stroke="var(--off-slab-stroke)" strokeWidth={0.6} />
    <polygon points={isoBoxTop(0, 0, 0, deskW, deskD, ox, oy)} fill="var(--off-desk-top)" stroke="var(--off-slab-stroke)" strokeWidth={0.7} />
    {/* Monitor stand + glowing screen */}
    <rect x={x - 7 * scale} y={y - 6 * scale} width={14 * scale} height={9 * scale} rx={2 * scale}
      fill={active ? screenColor : 'var(--off-desk-right)'} stroke="var(--off-slab-stroke)" strokeWidth={0.7}
      className={active ? 'dt-off-screen-glow' : undefined} />
    <rect x={x - 5 * scale} y={y - 4 * scale} width={10 * scale} height={2 * scale} rx={1}
      fill="#ffffff" opacity={active ? 0.8 : 0.35} />
    {/* Stylized isometric figure */}
    <ellipse cx={x} cy={y - 12 * scale} rx={6.5 * scale} ry={4.2 * scale} fill={accent} opacity={0.94} />
    <circle cx={x} cy={y - 19 * scale} r={4.5 * scale} fill={accent} stroke="#ffffff" strokeWidth={1.1} />
    {/* Status halo dot */}
    <circle cx={x + 6 * scale} cy={y - 22 * scale} r={2.8 * scale} fill={screenColor} stroke="var(--off-slab-top)" strokeWidth={1} />
    {label && <text x={x} y={y + 23 * scale} textAnchor="middle" fontSize={10 * scale} fontWeight={600} fill="var(--off-ink)">{label}</text>}
  </g>
}

/** Hovering alert beacon rendered above an attention zone or temp worker desk. */
function AlertBeacon({ x, y, count }: { x: number; y: number; count?: number }) {
  const text = count && count > 1 ? `! ${count}` : '!'
  const pillW = count && count > 1 ? 30 : 20
  return <g className="dt-off-beacon" aria-hidden="true">
    <line x1={x} y1={y + 8} x2={x} y2={y + 22} stroke="var(--off-danger)" strokeWidth={1.4} strokeDasharray="2 2" />
    <rect x={x - pillW / 2} y={y - 10} width={pillW} height={18} rx={9} fill="var(--off-danger)" stroke="#ffffff" strokeWidth={1.3} />
    <text x={x} y={y + 3} textAnchor="middle" fontSize={10} fontWeight={700} fill="#ffffff">{text}</text>
  </g>
}

/** Curved cubic path between two canvas points. */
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
  const { commandDeck, projectZones, tempPool, overflowCount } = model

  const isSelected = (kind: OfficeSelection['kind'], id?: string): boolean => {
    if (!selection || selection.kind !== kind) return false
    if (kind === 'bob' || kind === 'alice') return true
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

  const bobDeckPos = layout.bob
  const aliceDeckPos = layout.alice
  const aliceOrigin: Point2D = { x: aliceDeckPos.x, y: layout.deck.cy + 46 }
  const deckTitleY = layout.deck.cy - 76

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

      {/* Subtle architectural isometric drafting floor */}
      <rect x={0} y={0} width={layout.width} height={layout.height} fill="url(#dt-off-iso-grid)" />

      {/* Layer 1 (under platforms): L0->L1 dispatch beams & L1->temp-pool tethers so lines never slice across project slabs */}
      <g className="dt-off-links-layer" aria-hidden="true">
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
            return <path key={link.id} className={cls} data-highlighted={highlighted ? 'true' : undefined}
              d={curvePath(aliceOrigin, toPoint, 38)} />
          })}
        </g>

        <g className="dt-off-tether-layer">
          {tempPool.map((desk, index) => {
            const anchor = layout.desks[index]
            if (!anchor) return null
            const target = desk.ownerZoneId && layout.zoneMap[desk.ownerZoneId]
              ? { x: layout.zoneMap[desk.ownerZoneId]!.x, y: layout.zoneMap[desk.ownerZoneId]!.y + 44 }
              : aliceOrigin
            const from = { x: anchor.cx, y: anchor.cy - 18 }
            const highlighted = isSelected('desk', desk.id)
              || (desk.ownerZoneId ? isSelected('zone', desk.ownerZoneId) : isSelected('alice'))
            return <path
              key={`tether:${desk.id}`}
              className="dt-off-tether"
              data-active={desk.state === 'working' ? 'true' : undefined}
              data-alert={desk.state === 'attention' ? 'true' : undefined}
              data-highlighted={highlighted ? 'true' : undefined}
              d={`M ${from.x} ${from.y} C ${from.x} ${from.y - 34}, ${target.x} ${target.y + 34}, ${target.x} ${target.y}`}
            />
          })}
        </g>
      </g>

      {/* Layer 2: L0 Command Deck (Bob + Alice + Feishu/GitHub ingress) */}
      <g className="dt-off-deck-layer">
        {/* Source ingress towers (Feishu & GitHub) */}
        {commandDeck.sources.map(source => {
          const pos = layout.sources[source.id]
          const color = source.state === 'ok' ? 'var(--off-ok)' : source.state === 'error' ? 'var(--off-danger)' : 'var(--off-idle)'
          const label = source.id === 'feishu' ? labels.sourceFeishu : labels.sourceGithub
          const target = source.id === 'feishu' ? { x: layout.deck.cx - 72, y: layout.deck.cy - 18 } : { x: layout.deck.cx + 72, y: layout.deck.cy - 18 }
          return <g key={source.id} data-source-id={source.id} data-source-state={source.state}>
            <path
              className={source.state === 'error' ? 'dt-off-flow-alert' : source.state === 'ok' ? 'dt-off-flow-active' : 'dt-off-flow-idle'}
              data-highlighted={isSelected('alice') || isSelected('bob') ? 'true' : undefined}
              d={`M ${pos.x} ${pos.y} Q ${(pos.x + target.x) / 2} ${pos.y - 14} ${target.x} ${target.y}`}
            />
            <IsoSlab cx={pos.x} cy={pos.y} w={30} d={22} h={10}
              topFill="var(--off-slab-top)" leftFill="var(--off-slab-left)" rightFill="var(--off-slab-right)"
              rimStroke={color} rimWidth={1.3} />
            <circle cx={pos.x} cy={pos.y - 2} r={4} fill={color} />
            <text x={pos.x} y={pos.y + 24} textAnchor="middle" fontSize={10} fontWeight={600} fill="var(--off-ink-muted)">{label}</text>
          </g>
        })}

        {/* L0 architectural main platform */}
        <IsoSlab
          cx={layout.deck.cx} cy={layout.deck.cy}
          w={layout.deck.w} d={layout.deck.d} h={layout.deck.h}
          topFill="var(--off-deck-top)" leftFill="var(--off-deck-left)" rightFill="var(--off-deck-right)"
          rimStroke="var(--off-deck-rim)" rimWidth={1.7}
        />
        {/* L0 title pill placed clearly above the isometric deck top vertex */}
        <g className="dt-off-deck-title-pill">
          <rect x={layout.deck.cx - 64} y={deckTitleY - 12} width={128} height={20} rx={10}
            fill="var(--off-slab-top)" stroke="var(--off-deck-rim)" strokeWidth={1.1} />
          <text x={layout.deck.cx} y={deckTitleY + 1.5} textAnchor="middle" fontSize={10} fontWeight={700}
            letterSpacing="0.05em" fill="var(--off-deck-rim)">{labels.commandDeckTitle}</text>
        </g>

        {/* Bob <-> Alice collaboration bridge */}
        {(() => {
          const collab = commandDeck.links.find(l => l.kind === 'collab')
          const cls = collab?.attention ? 'dt-off-flow-alert' : collab?.active ? 'dt-off-flow-active' : 'dt-off-flow-idle'
          return <path className={cls}
            data-highlighted={isSelected('bob') || isSelected('alice') ? 'true' : undefined}
            d={`M ${bobDeckPos.x + 14} ${bobDeckPos.y - 10} Q ${layout.deck.cx} ${bobDeckPos.y - 28} ${aliceDeckPos.x - 14} ${aliceDeckPos.y - 10}`} />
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
          <circle className="dt-off-focus-ring" cx={bobDeckPos.x} cy={bobDeckPos.y - 4} r={24} fill="transparent" stroke="var(--off-active)" strokeOpacity={0} />
          <IsoAgentStation x={bobDeckPos.x} y={bobDeckPos.y} accent="#1e3a5f" state={commandDeck.bob.state} label={commandDeck.bob.name} />
          {commandDeck.bob.state === 'attention' && <AlertBeacon x={bobDeckPos.x} y={bobDeckPos.y - 40} />}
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
          <circle className="dt-off-focus-ring" cx={aliceDeckPos.x} cy={aliceDeckPos.y - 4} r={24} fill="transparent" stroke="var(--off-active)" strokeOpacity={0} />
          <IsoAgentStation x={aliceDeckPos.x} y={aliceDeckPos.y} accent="#2563eb" state={commandDeck.alice.state} label={commandDeck.alice.name} />
          {commandDeck.alice.state === 'attention' && <AlertBeacon x={aliceDeckPos.x} y={aliceDeckPos.y - 40} count={commandDeck.alice.attentionCount} />}
        </g>
      </g>

      {/* Layer 3: L1 Project Zones */}
      <g className="dt-off-zones-layer">
        {projectZones.length === 0 && (
          <g>
            <IsoSlab cx={layout.deck.cx} cy={layout.deck.cy + 154} w={132} d={72} h={10}
              topFill="var(--off-slab-top)" leftFill="var(--off-slab-left)" rightFill="var(--off-slab-right)"
              rimStroke="var(--off-slab-stroke)" rimWidth={1} />
            <text x={layout.deck.cx} y={layout.deck.cy + 158} textAnchor="middle" fontSize={11} fill="var(--off-ink-muted)">{labels.zonesEmpty}</text>
          </g>
        )}

        {projectZones.map((zone, index) => {
          const anchor = layout.zones[index]!
          const selected = isSelected('zone', zone.id)
          const dimmed = isZoneDimmed(zone)
          const rim = zone.pmState === 'attention'
            ? 'var(--off-danger)'
            : zone.pmState === 'working'
              ? 'var(--off-active)'
              : zone.pmState === 'done'
                ? 'var(--off-ok)'
                : 'var(--off-slab-stroke)'
          const visibleAssistants = zone.assistants.slice(0, 3)
          const extraAssistants = Math.max(0, zone.assistants.length - visibleAssistants.length)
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
              <IsoSlab
                cx={anchor.cx} cy={anchor.cy}
                w={layout.zoneSize.w} d={layout.zoneSize.d} h={layout.zoneSize.h}
                topFill="var(--off-slab-top)" leftFill="var(--off-slab-left)" rightFill="var(--off-slab-right)"
                rimStroke={rim} rimWidth={zone.heat > 0 || selected ? 1.8 : 1}
              />

              {/* PM primary station on the left wing of the island */}
              <IsoAgentStation
                x={anchor.cx - 24}
                y={anchor.cy - 2}
                accent="#2f7d6d"
                state={zone.pmState}
                scale={0.88}
              />

              {/* Assistant stations on the right wing */}
              {visibleAssistants.map((assistant, aIdx) => {
                const ax = anchor.cx + 22 + (aIdx % 2) * 18
                const ay = anchor.cy - 10 + aIdx * 11
                return <g key={assistant.id}>
                  <circle cx={ax} cy={ay} r={5.5} fill={assistant.kind === 'companion' ? '#7a4e8a' : '#3b6ea5'} stroke="#ffffff" strokeWidth={1} />
                  <circle cx={ax + 5} cy={ay - 4} r={2.3} fill={stateColor(assistant.state)} />
                </g>
              })}
              {extraAssistants > 0 && (
                <text x={anchor.cx + 42} y={anchor.cy + 14} fontSize={9} fontWeight={600} fill="var(--off-ink-muted)">+{extraAssistants}</text>
              )}

              {/* PM <-> Assistant live message bubble pulse while working */}
              {zone.pmState === 'working' && zone.assistants.length > 0 && (
                <g className="dt-off-chat-pulse" aria-hidden="true">
                  <rect x={anchor.cx - 6} y={anchor.cy - 26} width={18} height={11} rx={5} fill="var(--off-active)" />
                  <circle cx={anchor.cx - 1} cy={anchor.cy - 20.5} r={1.3} fill="#ffffff" />
                  <circle cx={anchor.cx + 3} cy={anchor.cy - 20.5} r={1.3} fill="#ffffff" />
                  <circle cx={anchor.cx + 7} cy={anchor.cy - 20.5} r={1.3} fill="#ffffff" />
                </g>
              )}

              {/* Top-right heat & active badge */}
              <g aria-hidden="true">
                <rect x={anchor.cx + 32} y={anchor.cy - 40} width={34} height={16} rx={8}
                  fill="var(--off-slab-top)" stroke={rim} strokeWidth={1} />
                {[0, 1, 2].map(bar => (
                  <rect key={bar} x={anchor.cx + 38 + bar * 4} y={anchor.cy - 30 - bar * 2}
                    width={2.5} height={4 + bar * 2} rx={1}
                    fill={zone.heat > bar ? rim : 'var(--off-slab-right)'} />
                ))}
                <text x={anchor.cx + 58} y={anchor.cy - 29} textAnchor="middle" fontSize={9.5} fontWeight={700} fill="var(--off-ink)">
                  {zone.activeCount}
                </text>
              </g>

              {/* Project nameplate */}
              <g>
                <rect x={anchor.cx - 56} y={anchor.cy + 34} width={112} height={20} rx={10}
                  fill="var(--off-slab-top)" stroke="var(--off-slab-stroke)" strokeWidth={0.9} />
                <text x={anchor.cx} y={anchor.cy + 47} textAnchor="middle" fontSize={10.5} fontWeight={600} fill="var(--off-ink)">
                  {trimLabel(zone.name, 14)}
                </text>
              </g>

              {/* Hovering alert beacon */}
              {zone.attentionCount > 0 && (
                <AlertBeacon x={anchor.cx} y={anchor.cy - 52} count={zone.attentionCount} />
              )}
            </g>
          )
        })}
      </g>

      {/* Layer 5: Elastic Temp Worker Pool */}
      <g className="dt-off-pool-layer">
        <rect
          x={layout.poolFrame.x}
          y={layout.poolFrame.y}
          width={layout.poolFrame.width}
          height={layout.poolFrame.height}
          rx={18}
          fill="var(--off-pool-bg)"
          stroke="var(--off-pool-stroke)"
          strokeWidth={1.3}
          strokeDasharray="6 4"
        />
        <text x={layout.poolFrame.x + 16} y={layout.poolFrame.y + 22} fontSize={10.5} fontWeight={700}
          letterSpacing="0.05em" fill="var(--off-ink-muted)">
          {labels.tempPoolTitle}
        </text>
        {overflowCount > 0 && (
          <g data-office-overflow={overflowCount}>
            <rect x={layout.poolFrame.x + layout.poolFrame.width - 74} y={layout.poolFrame.y + 8} width={62} height={20} rx={10}
              fill="var(--off-active-soft)" stroke="var(--off-active)" strokeWidth={0.9} />
            <text x={layout.poolFrame.x + layout.poolFrame.width - 43} y={layout.poolFrame.y + 21} textAnchor="middle"
              fontSize={10} fontWeight={700} fill="var(--off-active)">{labels.overflowMore(overflowCount)}</text>
          </g>
        )}

        {tempPool.length === 0 ? (
          <g className="dt-off-pool-standby">
            {[-90, 0, 90].map(dx => (
              <g key={dx} opacity={0.45}>
                <IsoSlab cx={layout.deck.cx + dx} cy={layout.poolFrame.y + 66} w={36} d={26} h={6}
                  topFill="var(--off-desk-top)" leftFill="var(--off-desk-left)" rightFill="var(--off-desk-right)"
                  rimStroke="var(--off-slab-stroke)" rimWidth={0.8} />
              </g>
            ))}
            <text x={layout.deck.cx} y={layout.poolFrame.y + 114} textAnchor="middle" fontSize={11} fill="var(--off-ink-muted)">
              {labels.tempPoolStandby}
            </text>
          </g>
        ) : (
          tempPool.map((desk, index) => {
            const anchor = layout.desks[index]!
            const selected = isSelected('desk', desk.id)
            const dimmed = isDeskDimmed(desk)
            const color = stateColor(desk.state)
            const execTag = desk.executor === 'a2a' ? 'A2A' : 'DSH'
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
                <IsoSlab
                  cx={anchor.cx} cy={anchor.cy}
                  w={layout.deskSize.w} d={layout.deskSize.d} h={layout.deskSize.h}
                  topFill="var(--off-desk-top)" leftFill="var(--off-desk-left)" rightFill="var(--off-desk-right)"
                  rimStroke={color} rimWidth={selected || desk.state === 'attention' ? 1.8 : 1.1}
                />
                {/* Screen progress bar & tiny worker head */}
                <rect x={anchor.cx - 10} y={anchor.cy - 10} width={20} height={5} rx={2}
                  fill={color} className={desk.state === 'working' ? 'dt-off-screen-glow' : undefined} />
                <circle cx={anchor.cx} cy={anchor.cy - 17} r={4.2} fill={desk.executor === 'a2a' ? '#2563eb' : '#0f766e'} stroke="#ffffff" strokeWidth={1} />
                {/* Executor pill */}
                <rect x={anchor.cx - 16} y={anchor.cy + 14} width={32} height={14} rx={7}
                  fill="var(--off-slab-top)" stroke={color} strokeWidth={0.9} />
                <text x={anchor.cx} y={anchor.cy + 24} textAnchor="middle" fontSize={8.5} fontWeight={700} fill={color}>{execTag}</text>
                {/* Desk short title */}
                <text x={anchor.cx} y={anchor.cy + 37} textAnchor="middle" fontSize={9.5} fill="var(--off-ink-muted)">
                  {trimLabel(desk.title, 11)}
                </text>
                {desk.state === 'attention' && <AlertBeacon x={anchor.cx} y={anchor.cy - 30} count={desk.pendingCount} />}
              </g>
            )
          })
        )}
      </g>
    </svg>
  )
}
