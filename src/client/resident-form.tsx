/** Compact shared form & modals for creating, editing, and binding resident superagents. */
import { useEffect, useState } from 'react'
import type { CapabilityPack, CapabilityPackRole, LocalWorkspaceRow, OneAgentsToolCatalog, ToolCatalogSnapshot } from '../app/api.ts'
import type { SuperagentRow } from '../app/views/teams.ts'
import { ROLE_TOOL_PRESETS, type ResidentRoleKind, type ResidentToolPolicy, type ResidentTriggerAction,
  type ResidentTriggerEvent, type ResidentTriggerRule, type SuperagentLayer, type ToolAccessMode } from '../core/model.ts'
import { notifyWorkspaceChanged } from './a2a-live.ts'
import { Button, Input, Modal } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { Field } from './settings-kit.tsx'
import type { T } from './text.ts'
import { isAbsoluteWorkspacePath, WORKSPACE_ROOT_ID } from './workspace-model.ts'

export const SPECIALIST_ROLE_KINDS: readonly ResidentRoleKind[] = [
  'architect', 'product', 'uiux', 'developer', 'deployer', 'tester', 'companion', 'custom',
]
export const TRIGGER_EVENTS: readonly ResidentTriggerEvent[] = [
  'task.dispatch_requested', 'task.completed', 'task.failed',
  'approval.decided', 'review.completed', 'schedule.cron', 'manual',
]
export const TRIGGER_ACTIONS: readonly ResidentTriggerAction[] = [
  'assist_dispatch', 'distill_skill', 'distill_rule', 'custom',
]

export const COMPANION_TRIGGER_PRESETS: readonly ResidentTriggerRule[] = [
  {
    id: 'companion-assist-dispatch',
    enabled: true,
    event: 'task.dispatch_requested',
    action: 'assist_dispatch',
    scope: 'parent',
    cooldownMs: 60_000,
    prompt: 'Review the incoming task dispatch context for your parent PM and prepare concise decomposition, template, or risk notes.',
  },
  {
    id: 'companion-distill-skill',
    enabled: true,
    event: 'task.completed',
    action: 'distill_skill',
    scope: 'parent',
    cooldownMs: 60_000,
    prompt: 'Inspect the completed task outcome and capture reusable workflows, exemplars, or skill improvements without interrupting the PM.',
  },
  {
    id: 'companion-distill-rule',
    enabled: true,
    event: 'task.failed',
    action: 'distill_rule',
    scope: 'parent',
    cooldownMs: 60_000,
    prompt: 'Analyze the task failure root cause and draft candidate norm or guardrail refinements for human review.',
  },
]

export interface ResidentDraft {
  name: string
  layer: SuperagentLayer
  roleKind: ResidentRoleKind
  directory: string
  workspaceId: string
  parentSessionId: string
  toolPolicy: ResidentToolPolicy
  packs: string[]
  specificToolsText: string
  deniedToolsText: string
  joinAllHands: boolean
  triggers: ResidentTriggerRule[]
  capabilities: string
  repository: string
  feishuCli: string
  acpRoleId: string
  persona: string
}

/** Whether a SuperagentRow represents the L0 business root (Alice). */
export function isRootRow(member: Pick<SuperagentRow, 'id' | 'role' | 'isRoot' | 'builtin' | 'level' | 'legacyId'>): boolean {
  return member.role !== 'human'
    && (member.isRoot === true || member.builtin === true || member.level === 0
      || member.id === WORKSPACE_ROOT_ID || member.legacyId === WORKSPACE_ROOT_ID)
}

/** Canonical session identifier for a superagent row without guessing legacy prefixes. */
export function residentSessionId(member: Pick<SuperagentRow, 'id' | 'sessionId'>): string {
  return member.sessionId || member.id
}

/** Compact display of a native session id for dropdowns and metadata labels. */
export function shortSessionId(id: string): string {
  return id.length > 20 ? `${id.slice(0, 16)}…` : id
}

/** Localized badge text for a resident's role kind / capability layer. */
export function roleKindLabel(t: T, roleKind?: ResidentRoleKind, layer?: SuperagentLayer): string {
  const effective: ResidentRoleKind = roleKind ?? (layer === 'specialist' ? 'custom' : 'pm')
  return t(`residentRoleKind.${effective}`)
}

function normalizeComparePath(raw: string): string {
  const trimmed = raw.trim()
  if (!isAbsoluteWorkspacePath(trimmed)) return ''
  return trimmed.replace(/[\\/]+$/, '') || '/'
}

/** Detect an active PM already bound to the same workspace directory so the form warns before submit. */
export function findWorkspacePmConflict(
  directory: string,
  layer: SuperagentLayer,
  members: readonly SuperagentRow[],
  selfId?: string,
): SuperagentRow | undefined {
  if (layer !== 'pm') return undefined
  const target = normalizeComparePath(directory)
  if (!target) return undefined
  return members.find(member => {
    if (member.role === 'human' || member.resident === false || member.disabled || isRootRow(member)) return false
    if ((member.layer ?? 'pm') !== 'pm') return false
    if (selfId && (member.id === selfId || member.sessionId === selfId)) return false
    const dir = member.directory ? normalizeComparePath(member.directory) : ''
    return dir !== '' && dir === target
  })
}

/**
 * Active resident superagents selectable as an explicit parent.
 * Automatically filters out `self` and every current descendant of `self` to prevent hierarchy cycles.
 */
export function eligibleParentOptions(
  members: readonly SuperagentRow[],
  self?: Pick<SuperagentRow, 'id' | 'sessionId'>,
): SuperagentRow[] {
  const active = members.filter(member => member.role !== 'human' && member.resident !== false && !member.disabled)
  if (!self) return active.slice().sort((a, b) => Number(isRootRow(b)) - Number(isRootRow(a)) || a.name.localeCompare(b.name))
  const selfRefs = new Set<string>([self.id, ...(self.sessionId ? [self.sessionId] : [])])
  const byRef = new Map<string, SuperagentRow>()
  for (const member of active) {
    byRef.set(member.id, member)
    if (member.sessionId) byRef.set(member.sessionId, member)
  }
  const reachesSelf = (candidate: SuperagentRow): boolean => {
    if (selfRefs.has(candidate.id) || (candidate.sessionId && selfRefs.has(candidate.sessionId))) return true
    const seen = new Set<string>([candidate.id])
    let parentRef = candidate.parentSessionId
    while (parentRef) {
      if (selfRefs.has(parentRef)) return true
      const parent = byRef.get(parentRef)
      if (!parent || seen.has(parent.id)) break
      seen.add(parent.id)
      parentRef = parent.parentSessionId
    }
    return false
  }
  return active
    .filter(member => !reachesSelf(member))
    .sort((a, b) => Number(isRootRow(b)) - Number(isRootRow(a)) || a.name.localeCompare(b.name))
}

function splitCsv(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(Boolean)
}

function uniqueStrings(values: readonly string[] | undefined): string[] {
  if (!values?.length) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of values) {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function presetPolicyFor(roleKind: ResidentRoleKind): ResidentToolPolicy {
  const preset = ROLE_TOOL_PRESETS[roleKind] ?? ROLE_TOOL_PRESETS.custom
  return {
    filesystem: preset.filesystem,
    shell: preset.shell,
    web: preset.web,
    dispatch: preset.dispatch,
    writeFenceToWorkspace: preset.writeFenceToWorkspace ?? true,
    ...preset.packs?.length ? { packs: [...preset.packs] } : {},
    ...preset.specificTools?.length ? { specificTools: [...preset.specificTools] } : {},
    ...preset.deniedTools?.length ? { deniedTools: [...preset.deniedTools] } : {},
  }
}

export function createEmptyResidentDraft(initial?: Partial<Pick<ResidentDraft, 'name' | 'layer' | 'roleKind' | 'directory' | 'workspaceId'>>): ResidentDraft {
  const layer: SuperagentLayer = initial?.layer ?? 'pm'
  const roleKind: ResidentRoleKind = layer === 'pm' ? 'pm' : (initial?.roleKind && initial.roleKind !== 'pm' ? initial.roleKind : 'developer')
  const policy = presetPolicyFor(roleKind)
  return {
    name: initial?.name ?? '',
    layer,
    roleKind,
    directory: initial?.directory ?? '',
    workspaceId: initial?.workspaceId ?? '',
    parentSessionId: '',
    toolPolicy: policy,
    packs: uniqueStrings(policy.packs),
    specificToolsText: policy.specificTools?.join(', ') ?? '',
    deniedToolsText: policy.deniedTools?.join(', ') ?? '',
    joinAllHands: roleKind !== 'companion',
    triggers: [],
    capabilities: '',
    repository: '',
    feishuCli: '',
    acpRoleId: '',
    persona: '',
  }
}

export function draftFromMember(member: SuperagentRow): ResidentDraft {
  const layer: SuperagentLayer = member.layer ?? 'pm'
  const roleKind: ResidentRoleKind = layer === 'pm' ? 'pm' : (member.roleKind && member.roleKind !== 'pm' ? member.roleKind : 'custom')
  const preset = presetPolicyFor(roleKind)
  const packs = uniqueStrings(member.toolPolicy ? member.toolPolicy.packs : preset.packs)
  const policy: ResidentToolPolicy = member.toolPolicy
    ? {
        filesystem: member.toolPolicy.filesystem,
        shell: member.toolPolicy.shell,
        web: member.toolPolicy.web,
        dispatch: member.toolPolicy.dispatch,
        writeFenceToWorkspace: member.toolPolicy.writeFenceToWorkspace ?? true,
        ...packs.length ? { packs } : {},
        ...member.toolPolicy.specificTools?.length ? { specificTools: [...member.toolPolicy.specificTools] } : {},
        ...member.toolPolicy.deniedTools?.length ? { deniedTools: [...member.toolPolicy.deniedTools] } : {},
      }
    : preset
  return {
    name: member.name,
    layer,
    roleKind,
    directory: member.directory ?? '',
    workspaceId: member.workspaceId ?? '',
    parentSessionId: member.parentSessionId ?? '',
    toolPolicy: policy,
    packs,
    specificToolsText: policy.specificTools?.join(', ') ?? '',
    deniedToolsText: policy.deniedTools?.join(', ') ?? '',
    joinAllHands: member.joinAllHands ?? (roleKind !== 'companion'),
    triggers: (member.triggers ?? []).map(rule => ({ ...rule })),
    capabilities: member.capabilities?.join(', ') ?? '',
    repository: member.repository ?? '',
    feishuCli: member.feishuCli ?? '',
    acpRoleId: member.acpRoleId ?? '',
    persona: member.persona ?? '',
  }
}

function normalizedToolPolicy(draft: ResidentDraft): ResidentToolPolicy {
  const packs = uniqueStrings(draft.packs)
  const specificTools = splitCsv(draft.specificToolsText)
  const deniedTools = splitCsv(draft.deniedToolsText)
  return {
    filesystem: draft.toolPolicy.filesystem,
    shell: draft.toolPolicy.shell,
    web: draft.toolPolicy.web,
    dispatch: draft.toolPolicy.dispatch,
    writeFenceToWorkspace: draft.toolPolicy.writeFenceToWorkspace ?? true,
    ...packs.length ? { packs } : {},
    ...specificTools.length ? { specificTools } : {},
    ...deniedTools.length ? { deniedTools } : {},
  }
}

function pmToolPolicy(packs: string[], deniedTools?: readonly string[]): ResidentToolPolicy {
  const cleanDenied = uniqueStrings(deniedTools)
  return {
    filesystem: 'none',
    shell: false,
    web: false,
    dispatch: true,
    writeFenceToWorkspace: true,
    packs,
    ...cleanDenied.length ? { deniedTools: cleanDenied } : {},
  }
}

function normalizedTriggers(rules: readonly ResidentTriggerRule[]): ResidentTriggerRule[] {
  return rules.map((rule, index) => ({
    id: rule.id.trim() || `rule-${index + 1}`,
    enabled: rule.enabled,
    event: rule.event,
    action: rule.action,
    scope: rule.scope ?? 'parent',
    ...typeof rule.cooldownMs === 'number' && Number.isFinite(rule.cooldownMs) && rule.cooldownMs >= 0
      ? { cooldownMs: Math.trunc(rule.cooldownMs) } : {},
    ...rule.prompt?.trim() ? { prompt: rule.prompt.trim() } : {},
  }))
}

export function buildCreateResidentBody(draft: ResidentDraft) {
  const caps = splitCsv(draft.capabilities)
  const triggers = normalizedTriggers(draft.triggers)
  const isSpecialist = draft.layer === 'specialist'
  const packs = uniqueStrings(draft.packs)
  const toolPolicy = isSpecialist ? normalizedToolPolicy(draft) : (packs.length ? pmToolPolicy(packs) : undefined)
  const workspaceId = draft.workspaceId.trim()
  return {
    name: draft.name.trim(),
    layer: draft.layer,
    roleKind: isSpecialist ? draft.roleKind : ('pm' as const),
    joinAllHands: draft.joinAllHands,
    ...toolPolicy ? { toolPolicy } : {},
    ...draft.directory.trim() ? { directory: draft.directory.trim() } : {},
    ...workspaceId ? { workspaceId } : {},
    ...draft.parentSessionId.trim() ? { parentSessionId: draft.parentSessionId.trim() } : {},
    ...triggers.length ? { triggers } : {},
    ...caps.length ? { capabilities: caps } : {},
    ...draft.repository.trim() ? { repository: draft.repository.trim() } : {},
    ...draft.feishuCli.trim() ? { feishuCli: draft.feishuCli.trim() } : {},
    ...draft.acpRoleId.trim() ? { acpRoleId: draft.acpRoleId.trim() } : {},
    ...draft.persona.trim() ? { persona: draft.persona.trim() } : {},
  }
}

export function buildUpdateResidentBody(draft: ResidentDraft, member: SuperagentRow) {
  const root = isRootRow(member)
  const caps = splitCsv(draft.capabilities)
  const triggers = normalizedTriggers(draft.triggers)
  const isSpecialist = !root && draft.layer === 'specialist'
  const packs = uniqueStrings(draft.packs)
  const pmNeedsPolicy = packs.length > 0 || Boolean(member.toolPolicy?.packs?.length) || Boolean(member.toolPolicy?.deniedTools?.length)
  const pmPolicy = pmNeedsPolicy ? pmToolPolicy(packs, member.toolPolicy?.deniedTools) : null
  const workspaceId = root ? '' : draft.workspaceId.trim()
  const hadWorkspaceId = !root && Boolean(member.workspaceId?.trim())
  const workspaceIdField = workspaceId
    ? { workspaceId }
    : hadWorkspaceId
      ? { workspaceId: null }
      : {}
  return {
    name: draft.name.trim() || member.name,
    ...root ? (pmPolicy ? { toolPolicy: pmPolicy } : {}) : {
      layer: draft.layer,
      roleKind: isSpecialist ? draft.roleKind : ('pm' as const),
      parentSessionId: draft.parentSessionId.trim() || null,
      toolPolicy: isSpecialist ? normalizedToolPolicy(draft) : pmPolicy,
    },
    joinAllHands: draft.joinAllHands,
    triggers: triggers.length ? triggers : null,
    ...(!workspaceId || draft.directory.trim()) ? { directory: draft.directory.trim() || null } : {},
    ...workspaceIdField,
    capabilities: caps.length ? caps : null,
    repository: draft.repository.trim() || null,
    feishuCli: draft.feishuCli.trim() || null,
    acpRoleId: draft.acpRoleId.trim() || null,
    persona: draft.persona.trim() || null,
  }
}

export function buildBindResidentBody(draft: ResidentDraft) {
  const caps = splitCsv(draft.capabilities)
  const triggers = normalizedTriggers(draft.triggers)
  const isSpecialist = draft.layer === 'specialist'
  const packs = uniqueStrings(draft.packs)
  const toolPolicy = isSpecialist ? normalizedToolPolicy(draft) : (packs.length ? pmToolPolicy(packs) : undefined)
  const workspaceId = draft.workspaceId.trim()
  return {
    mode: 'inherit' as const,
    name: draft.name.trim(),
    layer: draft.layer,
    roleKind: isSpecialist ? draft.roleKind : ('pm' as const),
    joinAllHands: draft.joinAllHands,
    ...toolPolicy ? { toolPolicy } : {},
    ...draft.directory.trim() ? { directory: draft.directory.trim() } : {},
    ...workspaceId ? { workspaceId } : {},
    ...draft.parentSessionId.trim() ? { parentSessionId: draft.parentSessionId.trim() } : {},
    ...triggers.length ? { triggers } : {},
    ...caps.length ? { capabilities: caps } : {},
    ...draft.repository.trim() ? { repository: draft.repository.trim() } : {},
    ...draft.feishuCli.trim() ? { feishuCli: draft.feishuCli.trim() } : {},
    ...draft.acpRoleId.trim() ? { acpRoleId: draft.acpRoleId.trim() } : {},
    ...draft.persona.trim() ? { persona: draft.persona.trim() } : {},
  }
}

/** Concise one-line summary of a resident's tool boundary for status sidebars. */
export function summarizeToolPolicy(t: T, member: Pick<SuperagentRow, 'layer' | 'roleKind' | 'toolPolicy'>): string {
  if ((member.layer ?? 'pm') === 'pm') {
    const packs = uniqueStrings(member.toolPolicy?.packs)
    return packs.length
      ? `${t('residentPmToolsSummary')} · ${t('residentPacksSummary', { packs: packs.join(', ') })}`
      : t('residentPmToolsSummary')
  }
  const policy = member.toolPolicy ?? presetPolicyFor(member.roleKind ?? 'custom')
  const packs = uniqueStrings(policy.packs)
  const parts: string[] = [
    `${t('residentFsLabel')}: ${t(`residentFs.${policy.filesystem}`)}`,
    ...policy.shell ? [t('residentToolShell')] : [],
    ...policy.web ? [t('residentToolWeb')] : [],
    ...policy.dispatch ? [t('residentToolDispatch')] : [],
    ...packs.length ? [t('residentPacksSummary', { packs: packs.join(', ') })] : [],
    ...policy.specificTools?.length ? [`+${policy.specificTools.join(',')}`] : [],
    ...policy.deniedTools?.length ? [`-${policy.deniedTools.join(',')}`] : [],
  ]
  return parts.join(' · ')
}

/** Load the live capability-pack catalog from `GET tool-catalog` (or accept a caller-supplied catalog override). */
export function useToolCatalog(override?: OneAgentsToolCatalog): {
  catalog: OneAgentsToolCatalog | undefined
  source: ToolCatalogSnapshot['source'] | undefined
  loading: boolean
} {
  const { call } = usePanel()
  const [snapshot, setSnapshot] = useState<ToolCatalogSnapshot | undefined>(
    override ? { source: 'service', catalog: override } : undefined,
  )
  const [loading, setLoading] = useState(!override)

  useEffect(() => {
    if (override) {
      setSnapshot({ source: 'service', catalog: override })
      setLoading(false)
      return
    }
    let active = true
    setLoading(true)
    void call('GET tool-catalog').then(result => {
      if (!active) return
      setSnapshot(result)
      setLoading(false)
    }).catch(() => {
      if (!active) return
      setLoading(false)
    })
    return () => { active = false }
  }, [call, override])

  return { catalog: override ?? snapshot?.catalog, source: snapshot?.source, loading }
}

/** Load local DSH workspaces from `GET workspaces`, falling back to `[]` if unavailable. */
export function useLocalWorkspaces(enabled = true): {
  workspaces: LocalWorkspaceRow[]
  loading: boolean
} {
  const { call } = usePanel()
  const [workspaces, setWorkspaces] = useState<LocalWorkspaceRow[]>([])
  const [loading, setLoading] = useState(enabled)

  useEffect(() => {
    if (!enabled) {
      setWorkspaces([])
      setLoading(false)
      return
    }
    let active = true
    setLoading(true)
    void call('GET workspaces', {}).then(result => {
      if (!active) return
      setWorkspaces(Array.isArray(result?.workspaces) ? result.workspaces : [])
      setLoading(false)
    }).catch(() => {
      if (!active) return
      setWorkspaces([])
      setLoading(false)
    })
    return () => { active = false }
  }, [call, enabled])

  return { workspaces, loading }
}

function collectRequiredPackIds(
  catalogPacks: readonly CapabilityPack[],
  seeds: readonly string[],
): Set<string> {
  const byId = new Map<string, CapabilityPack>()
  for (const pack of catalogPacks) {
    const id = pack.id.trim()
    if (id && !byId.has(id)) byId.set(id, pack)
  }
  const visited = new Set<string>()
  const required = new Set<string>()
  const visitDeps = (packId: string) => {
    const pack = byId.get(packId)
    if (!pack) return
    for (const rawDep of pack.requires ?? []) {
      const dep = rawDep.trim()
      if (!dep || dep === packId) continue
      required.add(dep)
      if (!visited.has(dep)) {
        visited.add(dep)
        visitDeps(dep)
      }
    }
  }
  for (const seed of seeds) {
    const id = seed.trim()
    if (!id || visited.has(id)) continue
    visited.add(id)
    visitDeps(id)
  }
  return required
}

function CapabilityPacksSection({
  catalog,
  loading,
  draft,
  isRoot,
  compact,
  onTogglePack,
}: {
  catalog?: OneAgentsToolCatalog
  loading: boolean
  draft: ResidentDraft
  isRoot: boolean
  compact: boolean
  onTogglePack: (packId: string, enabled: boolean) => void
}) {
  const { t } = usePanel()
  const effectiveRole: CapabilityPackRole = (isRoot || draft.layer === 'pm')
    ? 'pm'
    : (draft.roleKind === 'companion' ? 'companion' : 'specialist')
  const catalogPacks = catalog?.packs ?? []
  const knownIds = new Set(catalogPacks.map(pack => pack.id))
  const selectedSet = new Set(uniqueStrings(draft.packs))

  // Match backend `resolveResidentToolSurface`: non-PM specialists never inherit `delegation` by default.
  const defaultIncluded = new Set<string>()
  for (const pack of catalogPacks) {
    if (pack.defaultFor?.includes(effectiveRole) || pack.defaultFor?.includes('all')) {
      if (effectiveRole !== 'pm' && pack.id === 'delegation') continue
      defaultIncluded.add(pack.id)
    }
  }

  const implicitDispatchDelegation = effectiveRole !== 'pm' && draft.toolPolicy.dispatch
  const activeSeeds = [
    ...defaultIncluded,
    ...selectedSet,
    ...implicitDispatchDelegation ? ['delegation'] : [],
  ]
  const requiredSet = collectRequiredPackIds(catalogPacks, activeSeeds)
  if (implicitDispatchDelegation) requiredSet.add('delegation')

  const extraUnknownPacks: CapabilityPack[] = [...selectedSet]
    .filter(id => !knownIds.has(id))
    .map(id => ({ id, title: id, description: t('residentPackUnknown'), tools: [] }))
  const displayPacks = [...catalogPacks, ...extraUnknownPacks]

  return <div className="dt-rf-packs" data-capability-packs="true">
    <div className="dt-rf-packs-head">
      <span className="dt-rf-packs-title">{t('residentPacksTitle')}</span>
      {!compact && <span className="dt-rf-packs-hint">{t('residentPacksHint')}</span>}
    </div>
    {loading && displayPacks.length === 0 ? (
      <p className="dt-hint dt-rf-note">{t('loading')}</p>
    ) : displayPacks.length === 0 ? (
      <p className="dt-hint dt-rf-note">{t('residentPacksEmpty')}</p>
    ) : (
      <div className="dt-rf-pack-list">
        {displayPacks.map(pack => {
          const isDefault = defaultIncluded.has(pack.id)
          const isSelected = selectedSet.has(pack.id)
          const isRequired = !isDefault && !isSelected && requiredSet.has(pack.id)
          const locked = isDefault || isRequired
          const checked = isDefault || isRequired || isSelected
          const state = isDefault ? 'default' : isRequired ? 'required' : isSelected ? 'mounted' : 'available'
          const badgeText = isDefault
            ? t('residentPackDefault')
            : isRequired
              ? t('residentPackRequired')
              : isSelected
                ? t('residentPackMounted')
                : t('residentPackOptIn')
          const toolList = pack.tools.length ? pack.tools.join(', ') : ''
          const tooltip = [pack.description, toolList].filter(Boolean).join(' — ') || undefined

          return (
            <label
              key={pack.id}
              className="dt-rf-pack"
              data-pack-item={pack.id}
              data-pack-state={state}
              data-locked={locked ? 'true' : undefined}
              title={tooltip}
            >
              <input
                type="checkbox"
                data-pack-id={pack.id}
                checked={checked}
                disabled={locked}
                onChange={event => onTogglePack(pack.id, event.target.checked)}
              />
              <span className="dt-rf-pack-body">
                <span className="dt-rf-pack-top">
                  <span className="dt-rf-pack-title">{pack.title}</span>
                  <span className="dt-rf-pack-badge" data-tone={state}>{badgeText}</span>
                  {pack.tools.length > 0 && (
                    <span className="dt-rf-pack-meta" title={toolList}>
                      {t('residentPackToolsCount', { count: pack.tools.length })}
                    </span>
                  )}
                </span>
                {!compact && pack.description && (
                  <span className="dt-rf-pack-desc">{pack.description}</span>
                )}
                {(pack.requires?.length || pack.skillIds?.length) ? (
                  <span className="dt-rf-pack-tags">
                    {pack.requires?.map(dep => (
                      <span key={`req:${dep}`} className="dt-rf-pack-tag" data-pack-requires={dep}>
                        {t('residentPackRequires', { pack: dep })}
                      </span>
                    ))}
                    {pack.skillIds?.map(skill => (
                      <span key={`skill:${skill}`} className="dt-rf-pack-tag dt-rf-pack-skill" data-pack-skill={skill}>
                        {t('residentPackSkill', { skill })}
                      </span>
                    ))}
                  </span>
                ) : null}
              </span>
            </label>
          )
        })}
      </div>
    )}
  </div>
}

export function ResidentFormFields({
  draft,
  onChange,
  members,
  self,
  isRoot = false,
  compact = false,
  catalog: catalogOverride,
}: {
  draft: ResidentDraft
  onChange: (next: ResidentDraft) => void
  members: readonly SuperagentRow[]
  self?: Pick<SuperagentRow, 'id' | 'sessionId'>
  isRoot?: boolean
  compact?: boolean
  catalog?: OneAgentsToolCatalog
}) {
  const { t } = usePanel()
  const { catalog, loading: catalogLoading } = useToolCatalog(catalogOverride)
  const { workspaces } = useLocalWorkspaces(!isRoot)
  const pmConflict = findWorkspacePmConflict(draft.directory, draft.layer, members, self?.id)
  const parentOptions = eligibleParentOptions(members, self)
  const selectedWorkspaceId = workspaces.some(ws => ws.id === draft.workspaceId) ? draft.workspaceId : ''

  const handleWorkspaceSelect = (nextWorkspaceId: string) => {
    if (!nextWorkspaceId) {
      onChange({ ...draft, workspaceId: '' })
      return
    }
    const ws = workspaces.find(item => item.id === nextWorkspaceId)
    if (!ws) {
      onChange({ ...draft, workspaceId: '' })
      return
    }
    onChange({ ...draft, workspaceId: ws.id, directory: ws.path })
  }

  const handleDirectoryChange = (nextDirectory: string) => {
    const nextNorm = normalizeComparePath(nextDirectory)
    const matched = nextNorm
      ? workspaces.find(ws => normalizeComparePath(ws.path) === nextNorm)
      : undefined
    onChange({ ...draft, directory: nextDirectory, workspaceId: matched ? matched.id : '' })
  }

  const switchLayer = (nextLayer: SuperagentLayer) => {
    if (nextLayer === draft.layer) return
    if (nextLayer === 'pm') {
      const policy = presetPolicyFor('pm')
      onChange({
        ...draft,
        layer: 'pm',
        roleKind: 'pm',
        toolPolicy: policy,
        packs: uniqueStrings(policy.packs),
        specificToolsText: '',
        deniedToolsText: '',
        joinAllHands: true,
      })
    } else {
      const nextKind: ResidentRoleKind = draft.roleKind === 'pm' ? 'developer' : draft.roleKind
      const policy = presetPolicyFor(nextKind)
      onChange({
        ...draft,
        layer: 'specialist',
        roleKind: nextKind,
        toolPolicy: policy,
        packs: uniqueStrings(policy.packs),
        specificToolsText: policy.specificTools?.join(', ') ?? '',
        deniedToolsText: policy.deniedTools?.join(', ') ?? '',
        joinAllHands: nextKind !== 'companion',
      })
    }
  }

  const switchRoleKind = (nextKind: ResidentRoleKind) => {
    const policy = presetPolicyFor(nextKind)
    onChange({
      ...draft,
      roleKind: nextKind,
      toolPolicy: policy,
      packs: uniqueStrings(policy.packs),
      specificToolsText: policy.specificTools?.join(', ') ?? '',
      deniedToolsText: policy.deniedTools?.join(', ') ?? '',
      joinAllHands: nextKind !== 'companion',
    })
  }

  const applyPreset = () => {
    const policy = presetPolicyFor(draft.roleKind)
    onChange({
      ...draft,
      toolPolicy: policy,
      packs: uniqueStrings(policy.packs),
      specificToolsText: policy.specificTools?.join(', ') ?? '',
      deniedToolsText: policy.deniedTools?.join(', ') ?? '',
    })
  }

  const togglePack = (packId: string, enabled: boolean) => {
    const current = uniqueStrings(draft.packs)
    const next = enabled
      ? uniqueStrings([...current, packId])
      : current.filter(id => id !== packId)
    onChange({ ...draft, packs: next })
  }

  const addTrigger = () => {
    const nextRule: ResidentTriggerRule = {
      id: `rule-${draft.triggers.length + 1}`,
      enabled: true,
      event: 'task.completed',
      action: 'distill_skill',
      scope: 'parent',
      cooldownMs: 60_000,
      prompt: '',
    }
    onChange({ ...draft, triggers: [...draft.triggers, nextRule] })
  }

  const fillCompanionPresets = () => {
    onChange({ ...draft, triggers: COMPANION_TRIGGER_PRESETS.map(rule => ({ ...rule })) })
  }

  const updateTrigger = (index: number, patch: Partial<ResidentTriggerRule>) => {
    const next = draft.triggers.map((rule, idx) => idx === index ? { ...rule, ...patch } : rule)
    onChange({ ...draft, triggers: next })
  }

  const removeTrigger = (index: number) => {
    onChange({ ...draft, triggers: draft.triggers.filter((_, idx) => idx !== index) })
  }

  const profileFields = <>
    <label className="dt-field">{t('superagentCapabilities')}
      <Input value={draft.capabilities} onChange={event => onChange({ ...draft, capabilities: event.target.value })} />
    </label>
    <label className="dt-field">{t('superagentRepository')}
      <Input value={draft.repository} placeholder="owner/name" onChange={event => onChange({ ...draft, repository: event.target.value })} />
    </label>
    <label className="dt-field">{t('superagentFeishu')}
      <Input value={draft.feishuCli} placeholder={t('superagentFeishuHint')} onChange={event => onChange({ ...draft, feishuCli: event.target.value })} />
    </label>
    <label className="dt-field">{t('superagentAcpRole')}
      <Input value={draft.acpRoleId} onChange={event => onChange({ ...draft, acpRoleId: event.target.value })} />
    </label>
    <label className="dt-field">{t('superagentPersona')}
      <textarea className="dt-textarea" rows={compact ? 3 : 4} value={draft.persona}
        onChange={event => onChange({ ...draft, persona: event.target.value })} />
    </label>
  </>

  return <div className={compact ? 'dt-rf dt-rf-compact' : 'dt-rf'}>
    <label className="dt-field">{t('superagentName')}
      <Input aria-label={t('superagentName')} value={draft.name} onChange={event => onChange({ ...draft, name: event.target.value })} />
    </label>

    {!isRoot && <div className="dt-field">
      <span>{t('residentLayerLabel')}</span>
      <div className="dt-rf-seg" role="radiogroup" aria-label={t('residentLayerLabel')}>
        {(['pm', 'specialist'] as const).map(layer => (
          <button key={layer} type="button" role="radio" aria-checked={draft.layer === layer}
            className="dt-rf-seg-btn" data-active={draft.layer === layer ? 'true' : undefined}
            data-resident-layer={layer}
            onClick={() => switchLayer(layer)}>
            {layer === 'pm' ? t('residentLayerPm') : t('residentLayerSpecialist')}
          </button>
        ))}
      </div>
    </div>}

    {!isRoot && draft.layer === 'specialist' && <label className="dt-field">{t('residentRoleKindLabel')}
      <select className="dt-select" aria-label={t('residentRoleKindLabel')} value={draft.roleKind}
        onChange={event => switchRoleKind(event.target.value as ResidentRoleKind)}>
        {SPECIALIST_ROLE_KINDS.map(kind => (
          <option key={kind} value={kind}>{t(`residentRoleKind.${kind}`)}</option>
        ))}
      </select>
    </label>}

    {!isRoot && workspaces.length > 0 && <label className="dt-field">{t('residentWorkspaceLabel')}
      <select
        className="dt-select"
        data-workspace-select="true"
        aria-label={t('residentWorkspaceLabel')}
        value={selectedWorkspaceId}
        onChange={event => handleWorkspaceSelect(event.target.value)}
      >
        <option value="">{t('residentWorkspaceUnbound')}</option>
        {workspaces.map(ws => {
          const occupiedByOtherPm = Boolean(
            ws.residentPmName
            && (!self || (ws.residentPmId !== self.id && ws.residentPmId !== self.sessionId)),
          )
          const label = occupiedByOtherPm
            ? `${ws.title} — ${ws.path} (${t('residentWorkspaceOccupiedBy', { name: ws.residentPmName! })})`
            : `${ws.title} — ${ws.path}`
          return <option key={ws.id} value={ws.id}>{label}</option>
        })}
      </select>
    </label>}

    <Field label={t('superagentProject')} hint={t('superagentProjectHint')}>
      <Input aria-label={t('superagentProject')} value={draft.directory}
        onChange={event => handleDirectoryChange(event.target.value)} />
    </Field>
    {pmConflict && <p className="dt-error dt-rf-conflict" role="alert">
      {t('residentPmConflict', {
        cwd: draft.directory.trim(),
        name: pmConflict.name,
        sessionId: shortSessionId(residentSessionId(pmConflict)),
      })}
    </p>}

    {!isRoot && <label className="dt-field">{t('residentParentLabel')}
      <select className="dt-select" aria-label={t('residentParentLabel')} value={draft.parentSessionId}
        onChange={event => onChange({ ...draft, parentSessionId: event.target.value })}>
        <option value="">{t('residentParentAuto')}</option>
        {parentOptions.map(option => {
          const sid = residentSessionId(option)
          return <option key={option.id} value={sid}>
            {`${option.name} (${shortSessionId(sid)}) · ${roleKindLabel(t, option.roleKind, option.layer)}`}
          </option>
        })}
      </select>
    </label>}

    <div className="dt-rf-box">
      <div className="dt-rf-box-head">
        <span className="dt-rf-box-title">{t('residentToolsTitle')}</span>
        {!isRoot && draft.layer === 'specialist' && (
          <button type="button" className="dt-rf-mini-btn" onClick={applyPreset}>{t('residentToolsApplyPreset')}</button>
        )}
      </div>
      {isRoot || draft.layer === 'pm' ? (
        <p className="dt-hint dt-rf-note" data-pm-tools-locked="true">{t('residentPmToolsNotice')}</p>
      ) : <>
        <label className="dt-field">{t('residentFsLabel')}
          <select className="dt-select" aria-label={t('residentFsLabel')} value={draft.toolPolicy.filesystem}
            onChange={event => onChange({
              ...draft,
              toolPolicy: { ...draft.toolPolicy, filesystem: event.target.value as ToolAccessMode },
            })}>
            <option value="none">{t('residentFs.none')}</option>
            <option value="read">{t('residentFs.read')}</option>
            <option value="read-write">{t('residentFs.read-write')}</option>
          </select>
        </label>
        <div className="dt-rf-checks">
          <label className="dt-rf-check">
            <input type="checkbox" checked={draft.toolPolicy.shell}
              onChange={event => onChange({ ...draft, toolPolicy: { ...draft.toolPolicy, shell: event.target.checked } })} />
            <span>{t('residentToolShell')}</span>
          </label>
          <label className="dt-rf-check">
            <input type="checkbox" checked={draft.toolPolicy.web}
              onChange={event => onChange({ ...draft, toolPolicy: { ...draft.toolPolicy, web: event.target.checked } })} />
            <span>{t('residentToolWeb')}</span>
          </label>
          <label className="dt-rf-check">
            <input type="checkbox" checked={draft.toolPolicy.dispatch}
              onChange={event => onChange({ ...draft, toolPolicy: { ...draft.toolPolicy, dispatch: event.target.checked } })} />
            <span>{t('residentToolDispatch')}</span>
          </label>
          <label className="dt-rf-check">
            <input type="checkbox" checked={draft.toolPolicy.writeFenceToWorkspace !== false}
              onChange={event => onChange({ ...draft, toolPolicy: { ...draft.toolPolicy, writeFenceToWorkspace: event.target.checked } })} />
            <span>{t('residentToolWriteFence')}</span>
          </label>
        </div>
        <label className="dt-field">{t('residentSpecificTools')}
          <Input aria-label={t('residentSpecificTools')} value={draft.specificToolsText}
            placeholder="skill, task_get, task_list"
            onChange={event => onChange({ ...draft, specificToolsText: event.target.value })} />
        </label>
        <label className="dt-field">{t('residentDeniedTools')}
          <Input aria-label={t('residentDeniedTools')} value={draft.deniedToolsText}
            onChange={event => onChange({ ...draft, deniedToolsText: event.target.value })} />
        </label>
      </>}
      <CapabilityPacksSection
        catalog={catalog}
        loading={catalogLoading}
        draft={draft}
        isRoot={isRoot}
        compact={compact}
        onTogglePack={togglePack}
      />
      <label className="dt-rf-check">
        <input type="checkbox" checked={draft.joinAllHands}
          onChange={event => onChange({ ...draft, joinAllHands: event.target.checked })} />
        <span>{t('residentJoinAllHands')}</span>
      </label>
    </div>

    <div className="dt-rf-box">
      <div className="dt-rf-box-head">
        <span className="dt-rf-box-title">{t('residentTriggersTitle')}</span>
        <span className="dt-rf-box-actions">
          {!isRoot && draft.layer === 'specialist' && draft.roleKind === 'companion' && (
            <button type="button" className="dt-rf-mini-btn" data-fill-companion-triggers="true"
              onClick={fillCompanionPresets}>{t('residentTriggersPresetCompanion')}</button>
          )}
          <button type="button" className="dt-rf-mini-btn" data-add-trigger="true" onClick={addTrigger}>{t('residentTriggerAdd')}</button>
        </span>
      </div>
      {draft.triggers.length === 0 ? (
        <p className="dt-hint dt-rf-note">{t('residentTriggersEmpty')}</p>
      ) : <div className="dt-rf-triggers">
        {draft.triggers.map((rule, index) => (
          <div key={`${rule.id}-${index}`} className="dt-rf-trigger" data-trigger-index={index}>
            <div className="dt-rf-trigger-row">
              <label className="dt-rf-check">
                <input type="checkbox" checked={rule.enabled}
                  onChange={event => updateTrigger(index, { enabled: event.target.checked })} />
                <span className="dt-mono">{rule.id}</span>
              </label>
              <button type="button" className="dt-rf-mini-btn" onClick={() => removeTrigger(index)}>
                {t('residentTriggerRemove')}
              </button>
            </div>
            <div className="dt-rf-trigger-grid">
              <label className="dt-field">{t('residentTriggerEvent')}
                <select className="dt-select" value={rule.event}
                  onChange={event => updateTrigger(index, { event: event.target.value as ResidentTriggerEvent })}>
                  {TRIGGER_EVENTS.map(ev => <option key={ev} value={ev}>{t(`residentTriggerEvent.${ev}`)}</option>)}
                </select>
              </label>
              <label className="dt-field">{t('residentTriggerAction')}
                <select className="dt-select" value={rule.action}
                  onChange={event => updateTrigger(index, { action: event.target.value as ResidentTriggerAction })}>
                  {TRIGGER_ACTIONS.map(act => <option key={act} value={act}>{t(`residentTriggerAction.${act}`)}</option>)}
                </select>
              </label>
              <label className="dt-field">{t('residentTriggerScope')}
                <select className="dt-select" value={rule.scope ?? 'parent'}
                  onChange={event => updateTrigger(index, { scope: event.target.value as 'parent' | 'workspace' | 'all' })}>
                  <option value="parent">{t('residentTriggerScope.parent')}</option>
                  <option value="workspace">{t('residentTriggerScope.workspace')}</option>
                  <option value="all">{t('residentTriggerScope.all')}</option>
                </select>
              </label>
              <label className="dt-field">{t('residentTriggerCooldown')}
                <Input type="number" min={0} step={1000} value={String(rule.cooldownMs ?? 60_000)}
                  onChange={event => updateTrigger(index, { cooldownMs: Math.max(0, Number(event.target.value) || 0) })} />
              </label>
            </div>
            <label className="dt-field">{t('residentTriggerPrompt')}
              <Input value={rule.prompt ?? ''} onChange={event => updateTrigger(index, { prompt: event.target.value })} />
            </label>
          </div>
        ))}
      </div>}
    </div>

    {compact ? (
      <details className="dt-rf-details">
        <summary>{t('residentMoreFields')}</summary>
        <div className="dt-rf-more">{profileFields}</div>
      </details>
    ) : profileFields}
  </div>
}

/** Shared Create Resident Modal used by both TeamPage and Roster. */
export function ResidentCreateModal({
  open,
  onClose,
  members,
  onCreated,
}: {
  open: boolean
  onClose: () => void
  members: readonly SuperagentRow[]
  onCreated: () => Promise<void> | void
}) {
  const { t, call, notify } = usePanel()
  const [draft, setDraft] = useState<ResidentDraft>(() => createEmptyResidentDraft())
  const pmConflict = findWorkspacePmConflict(draft.directory, draft.layer, members)
  const create = useAction(async () => {
    await call('POST superagents', { body: buildCreateResidentBody(draft) })
    notifyWorkspaceChanged()
  }, { reload: async () => { await onCreated() } })

  const handleSave = () => {
    if (!draft.name.trim()) { notify(t('residentNameRequired')); return }
    if (pmConflict) return
    void create.run().then(done => {
      if (done) {
        setDraft(createEmptyResidentDraft())
        onClose()
      }
    })
  }

  return <Modal open={open} onClose={onClose} title={t('superagentCreate')} closeLabel={t('close')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={create.busy || Boolean(pmConflict)} onClick={handleSave}>
        {t('superagentSave')}
      </Button>
    </>}>
    <div className="dt-modal-form">
      <ResidentFormFields draft={draft} onChange={setDraft} members={members} />
    </div>
  </Modal>
}

/** Shared Edit Resident Modal used by both TeamPage and ConversationRightSidebar. */
export function ResidentEditModal({
  member,
  members,
  onClose,
  onSaved,
}: {
  member: SuperagentRow
  members: readonly SuperagentRow[]
  onClose: () => void
  onSaved: () => Promise<void> | void
}) {
  const { t, call } = usePanel()
  const root = isRootRow(member)
  const [draft, setDraft] = useState<ResidentDraft>(() => draftFromMember(member))
  const pmConflict = root ? undefined : findWorkspacePmConflict(draft.directory, draft.layer, members, member.id)
  const save = useAction(async () => {
    await call('POST superagents/:id', { id: member.id, body: buildUpdateResidentBody(draft, member) })
    notifyWorkspaceChanged()
  }, { reload: async () => { await onSaved() } })

  return <Modal open onClose={onClose} title={t('superagentEditTitle')}
    description={residentSessionId(member)} closeLabel={t('close')}
    footer={<>
      <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={save.busy || Boolean(pmConflict)} onClick={() => {
        if (pmConflict) return
        void save.run().then(done => { if (done) onClose() })
      }}>{t('superagentSave')}</Button>
    </>}>
    <div className="dt-modal-form">
      <ResidentFormFields draft={draft} onChange={setDraft} members={members} self={member} isRoot={root} />
    </div>
  </Modal>
}
