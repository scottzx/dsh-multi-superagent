/** Left sidebar: HR-orchestrator (Bob), business specialists, and group chats, each with a presence dot and avatar. */
import { useEffect, useState } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RosterWorkerRow, SuperagentRow, TeamListView, TeamSummary } from '../app/views/teams.ts'
import { ALL_HANDS_ID } from '../core/model.ts'
import { SessionNavigationError } from '../navigation.ts'
import { usePoll } from './api.ts'
import { ProfileForm } from './chat.tsx'
import { Button, Icon, Input, Modal } from './controls.tsx'
import { isViewing, presenceShape, usePresence, type Presence } from './presence.ts'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { requestGroupChat, requestTeam } from './route.ts'
import { Field } from './settings-kit.tsx'
import { errorText, teamName } from './text.ts'
import { WorkspaceTree } from './workspace-tree.tsx'
import { activateWorkspace, activeTreeNodes, fetchWorkspaceRoster, useWorkspaceQuery, WORKSPACE_ROOT_ID, workspaceRootNode, type WorkspaceTreeNode } from './workspace-model.ts'
import { notifyWorkspaceChanged } from './a2a-live.ts'

const REQUESTS = new Set(['approval', 'plan-review', 'question'])
const AVATAR_COLORS = ['#3b6ea5', '#2f7d6d', '#8a5a2b', '#7a4e8a', '#3f6f4e', '#8a4a4a', '#3e5f8a', '#6e6a32']
const BOB_COLOR = '#1f3a5f'
export const ROSTER_COLLAPSE_STORAGE_KEY = 'dsh-superagent.roster.collapse.v1'

interface RosterCollapseState {
  aliceOpen: boolean
  groupsOpen: boolean
  nodes: Record<string, boolean>
  leaves: Record<string, boolean>
}

const DEFAULT_COLLAPSE: RosterCollapseState = { aliceOpen: true, groupsOpen: true, nodes: {}, leaves: {} }

function readCollapseState(): RosterCollapseState {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_COLLAPSE
    const raw = window.localStorage.getItem(ROSTER_COLLAPSE_STORAGE_KEY)
    if (!raw) return DEFAULT_COLLAPSE
    const parsed = JSON.parse(raw) as Partial<RosterCollapseState> | null
    if (!parsed || typeof parsed !== 'object') return DEFAULT_COLLAPSE
    const toBoolRecord = (value: unknown): Record<string, boolean> => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
      const out: Record<string, boolean> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (typeof v === 'boolean') out[k] = v
      }
      return out
    }
    return {
      aliceOpen: typeof parsed.aliceOpen === 'boolean' ? parsed.aliceOpen : true,
      groupsOpen: typeof parsed.groupsOpen === 'boolean' ? parsed.groupsOpen : true,
      nodes: toBoolRecord(parsed.nodes),
      leaves: toBoolRecord(parsed.leaves),
    }
  } catch {
    return DEFAULT_COLLAPSE
  }
}

function writeCollapseState(next: RosterCollapseState): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(ROSTER_COLLAPSE_STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Ignore private-mode, quota, or jsdom storage errors.
  }
}

export interface StatusSource {
  getSnapshot(): ReadonlyMap<string, { pendingInteraction?: { kind: string } }>
  subscribe(listener: () => void): () => void
}

const TEST_GROUP_RE = /^(?:e2e|mcp)(?:[\s\-_:：]|$)/i

/** Closed groups and `E2E-*` / `MCP-*` test groups fold out of the primary roster list; All-hands stays pinned active. */
export function isFoldedGroup(team: Pick<TeamSummary, 'id' | 'closed'>, name: string): boolean {
  if (team.id === ALL_HANDS_ID) return false
  if (team.closed) return true
  return TEST_GROUP_RE.test(name.trim())
}

function Create({ onDone }: { onDone: () => void }) {
  const { t, call } = usePanel()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState({ id: '', name: '', persona: '', capabilities: '', directory: '', repository: '', feishuCli: '', acpRoleId: '', companionRoleId: '' })
  const create = useAction(async () => {
    await call('POST superagents', { body: { id: draft.id.trim(), name: draft.name.trim(),
      ...draft.persona.trim() ? { persona: draft.persona.trim() } : {},
      ...draft.capabilities.trim() ? { capabilities: draft.capabilities.split(',').map(item => item.trim()).filter(Boolean) } : {},
      ...draft.directory.trim() ? { directory: draft.directory.trim() } : {},
      ...draft.repository.trim() ? { repository: draft.repository.trim() } : {},
      ...draft.feishuCli.trim() ? { feishuCli: draft.feishuCli.trim() } : {},
      ...draft.acpRoleId.trim() ? { acpRoleId: draft.acpRoleId.trim() } : {},
      ...draft.companionRoleId.trim() ? { companionRoleId: draft.companionRoleId.trim() } : {} } })
  })
  return <>
    <button type="button" className="dt-roster-add" onClick={() => setOpen(true)}>
      <Icon name="plus" size={12} />
      <span>{t('superagentCreate')}</span>
    </button>
    <Modal open={open} onClose={() => setOpen(false)} title={t('superagentCreate')} closeLabel={t('close')}
      footer={<><Button variant="ghost" onClick={() => setOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={create.busy} onClick={() => {
          void create.run().then(done => {
            if (done) { setOpen(false); setDraft({ id: '', name: '', persona: '', capabilities: '', directory: '', repository: '', feishuCli: '', acpRoleId: '', companionRoleId: '' }); onDone() }
          })
        }}>{t('superagentSave')}</Button></>}>
      <label className="dt-field">{t('superagentId')}<Input value={draft.id} onChange={event => setDraft({ ...draft, id: event.target.value })} /></label>
      <label className="dt-field">{t('superagentName')}<Input value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label>
      <label className="dt-field">{t('superagentCapabilities')}<Input value={draft.capabilities} onChange={event => setDraft({ ...draft, capabilities: event.target.value })} /></label>
      <Field label={t('superagentProject')} hint={t('superagentProjectHint')}>
        <Input value={draft.directory} onChange={event => setDraft({ ...draft, directory: event.target.value })} />
      </Field>
      <label className="dt-field">{t('superagentRepository')}<Input value={draft.repository} placeholder="owner/name" onChange={event => setDraft({ ...draft, repository: event.target.value })} /></label>
      <label className="dt-field">{t('superagentFeishu')}<Input value={draft.feishuCli} placeholder={t('superagentFeishuHint')} onChange={event => setDraft({ ...draft, feishuCli: event.target.value })} /></label>
      <label className="dt-field">{t('superagentAcpRole')}<Input value={draft.acpRoleId} onChange={event => setDraft({ ...draft, acpRoleId: event.target.value })} /></label>
      <label className="dt-field">{t('superagentCompanionRole')}<Input value={draft.companionRoleId} onChange={event => setDraft({ ...draft, companionRoleId: event.target.value })} /></label>
      <label className="dt-field">{t('superagentPersona')}<textarea className="dt-textarea" rows={4} value={draft.persona} onChange={event => setDraft({ ...draft, persona: event.target.value })} /></label>
    </Modal>
  </>
}

function letter(name: string): string {
  const first = [...name.trim()][0] ?? '?'
  return first.toLocaleUpperCase()
}
function color(id: string): string {
  let hash = 0
  for (const char of id) hash = (hash * 33 + char.charCodeAt(0)) >>> 0
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!
}
function Avatar({ name, id, presence, label, bob, shape }: { name: string; id: string; presence: Presence; label: string; bob?: boolean; shape?: string }) {
  // The letter is decorative, but the presence marker is a real image with a label: keep it outside the aria-hidden span.
  return <span className="dt-roster-avatar-wrap">
    <span className={bob ? 'dt-roster-avatar dt-roster-avatar-bob' : 'dt-roster-avatar'}
      style={{ background: bob ? BOB_COLOR : color(id) }} aria-hidden>{letter(name)}</span>
    <span className="dt-roster-presence" data-state={presence} data-shape={shape ?? presenceShape(presence)} title={label} role="img" aria-label={label} />
  </span>
}

function rowOf(sessions: Pick<ISessions, 'list'> | undefined, id: string | undefined) {
  if (!sessions || !id) return undefined
  return sessions?.list?.getSnapshot?.()?.byId?.[id as SessionId] as { running?: boolean; retainedBy?: { mainView?: number } } | undefined
}
function requested(status: StatusSource | undefined, id: string | undefined): boolean {
  const kind = id ? status?.getSnapshot?.()?.get?.(id)?.pendingInteraction?.kind : undefined
  return kind !== undefined && REQUESTS.has(kind)
}

function lamp(stage: string): 'idle' | 'working' | 'done' | 'blocked' | 'failed' | 'request' {
  if (stage === 'ended') return 'done'
  if (stage === 'idle') return 'idle'
  if (stage === 'working' || stage === 'queued') return 'working'
  if (stage === 'blocked') return 'blocked'
  if (stage === 'failed') return 'failed'
  return 'request'
}
/** Second, non-color encoding of state: ring for working, solid for finished, cross for failure, square for a person or a block. */
function lampShape(state: ReturnType<typeof lamp>): 'ring' | 'solid' | 'cross' | 'square' | 'dot' {
  if (state === 'working') return 'ring'
  if (state === 'failed') return 'cross'
  if (state === 'blocked' || state === 'request') return 'square'
  if (state === 'done') return 'solid'
  return 'dot'
}
/** Shape-to-class map keeps the roster lamps and the Glossary legend on the same dual-encoding vocabulary. */
function lampClass(shape: ReturnType<typeof lampShape>): string {
  return `dt-roster-lamp dt-roster-lamp-${shape}${shape === 'dot' ? '' : ` dt-dot-${shape}`}`
}
function matchesFilter(value: string | undefined, filter: string): boolean {
  return !filter || (value ?? '').toLocaleLowerCase().includes(filter)
}
/** Specialists drawn as a flat Alice tree when the workspace roster route is not available yet. */
function fallbackNodes(members: readonly SuperagentRow[]): WorkspaceTreeNode[] {
  return members.filter(member => member.id !== WORKSPACE_ROOT_ID).map(member => ({
    id: member.id, name: member.name, cwd: member.directory ?? '', level: member.level ?? 1,
    status: member.disabled ? 'disabled' : 'active', updatedAt: '', parentId: null, compressed: false, depth: 1,
    sessionId: member.sessionId || `superagent-${member.id}`, superagentId: member.id,
  }))
}
function workerStatus(t: ReturnType<typeof usePanel>['t'], stage: string, executor?: 'dsh' | 'a2a'): string {
  const key = stage === 'ended' ? 'ticket.ended' as const
    : stage === 'answer' ? 'stage.answer' as const
    : stage === 'review' ? 'stage.review' as const
    : stage === 'blocked' ? 'stage.blocked' as const
    : stage === 'failed' ? 'stage.failed' as const
    : stage === 'delivery' ? 'stage.delivery' as const
    : stage === 'queued' ? 'stage.queued' as const
    : stage === 'working' ? 'stage.working' as const
    : stage === 'idle' ? 'stage.idle' as const
    : undefined
  const label = key ? t(key) : t('rosterStageUnknown')
  const where = executor === 'a2a' ? t('rosterExecutor.a2a') : executor === 'dsh' ? t('rosterExecutor.dsh') : undefined
  return where ? `${label} · ${where}` : label
}

interface SpecialistLeafInfo {
  hasCompanion: boolean
  visible: RosterWorkerRow[]
  archived: RosterWorkerRow[]
  hasLeaves: boolean
  filterMatchesLeaf: boolean
  badgeCount: number
}

function specialistLeafData(
  member: SuperagentRow | undefined,
  label: string,
  filter: string,
  t: ReturnType<typeof usePanel>['t'],
): SpecialistLeafInfo {
  if (!member) return { hasCompanion: false, visible: [], archived: [], hasLeaves: false, filterMatchesLeaf: false, badgeCount: 0 }
  const workers = member.workers ?? []
  const parentMatches = matchesFilter(member.name, filter) || matchesFilter(label, filter)
  const workerMatches = (worker: RosterWorkerRow) => matchesFilter(
    `${worker.title} ${worker.summary ?? ''} ${workerStatus(t, worker.stage, worker.executor)}`, filter)
  const visible = workers.filter(worker => !worker.archived && (parentMatches || workerMatches(worker)))
  const archived = workers.filter(worker => worker.archived && (parentMatches || workerMatches(worker)))
  const companionMatches = !!member.companionSessionId && (!filter || parentMatches || matchesFilter(t('rosterCompanion'), filter))
  const hasLeaves = companionMatches || visible.length > 0 || archived.length > 0
  const filterMatchesLeaf = !!filter && (
    workers.some(worker => workerMatches(worker))
    || (!!member.companionSessionId && matchesFilter(t('rosterCompanion'), filter))
  )
  const badgeCount = visible.length > 0 ? visible.length : (companionMatches ? 1 : archived.length)
  return { hasCompanion: companionMatches, visible, archived, hasLeaves, filterMatchesLeaf, badgeCount }
}

/** Companion and worker rows that hang under a workspace node. Archived tickets stay out of the live list. */
function SpecialistLeaves({ member, leaves, onOpenSession, onOpenA2A, onArchive }: {
  member: SuperagentRow
  leaves: SpecialistLeafInfo
  onOpenSession: (sessionId: string) => void
  onOpenA2A: (worker: RosterWorkerRow) => void
  onArchive: (ticketId: string, archived: boolean) => void
}) {
  const { t } = usePanel()
  const { hasCompanion, visible, archived } = leaves
  const [showArchived, setShowArchived] = useState(false)
  if (!hasCompanion && visible.length === 0 && archived.length === 0) return null
  return <>
    {hasCompanion && member.companionSessionId && <li>
      <button type="button" className="dt-roster-row dt-roster-child" onClick={() => onOpenSession(member.companionSessionId!)}>
        <span className="dt-roster-copy">
          <span className="dt-roster-name" title={t('rosterCompanion')}>{t('rosterCompanion')}</span>
          <span className="dt-roster-role" title={member.name}>{member.name}</span>
        </span>
      </button>
    </li>}
    {visible.map(worker => {
      const state = lamp(worker.stage)
      const status = workerStatus(t, worker.stage, worker.executor)
      const remote = worker.executor === 'a2a'
      const open = () => remote ? onOpenA2A(worker) : worker.sessionId ? onOpenSession(worker.sessionId) : undefined
      return <li key={worker.ticketId} className="dt-roster-worker">
        <button type="button" className="dt-roster-row dt-roster-child" disabled={!remote && !worker.sessionId} onClick={open}>
          <span className={lampClass(lampShape(state))} data-state={state} data-shape={lampShape(state)} title={status} role="img" aria-label={status} />
          <span className="dt-roster-copy">
            <span className="dt-roster-name dt-roster-name-clamp" title={worker.title}>{worker.summary ?? worker.title}</span>
            <span className="dt-roster-role dt-roster-status" title={status}>{status}</span>
          </span>
        </button>
        {remote && worker.workbenchUrl && <a className="dt-roster-workbench" href={worker.workbenchUrl} target="_blank"
          rel="noopener noreferrer" aria-label={t('a2aOpenWorkbench')} title={t('a2aOpenWorkbench')}><Icon name="external" size={11} /></a>}
        <button type="button" className="dt-roster-archive" aria-label={t('rosterArchive')} title={t('rosterArchive')}
          onClick={() => onArchive(worker.ticketId, true)}>{t('rosterArchive')}</button>
      </li>
    })}
    {archived.length > 0 && <li>
      <button type="button" className="dt-roster-archived" aria-expanded={showArchived} onClick={() => setShowArchived(value => !value)}>
        {t('rosterArchived', { count: archived.length })}
      </button>
      {showArchived && <ul className="dt-roster-children">
        {archived.map(worker => {
          const remote = worker.executor === 'a2a'
          const open = () => remote ? onOpenA2A(worker) : worker.sessionId ? onOpenSession(worker.sessionId) : undefined
          return <li key={worker.ticketId} className="dt-roster-worker">
            <button type="button" className="dt-roster-row dt-roster-child" disabled={!remote && !worker.sessionId} onClick={open}>
              <span className="dt-roster-copy"><span className="dt-roster-name dt-roster-name-clamp" title={worker.title}>{worker.summary ?? worker.title}</span></span>
            </button>
            <button type="button" className="dt-roster-archive" aria-label={t('rosterUnarchive')} title={t('rosterUnarchive')}
              onClick={() => onArchive(worker.ticketId, false)}>{t('rosterUnarchive')}</button>
          </li>
        })}
      </ul>}
    </li>}
  </>
}

function useTick(source: { subscribe(listener: () => void): () => void } | undefined): void {
  const [, bump] = useState(0)
  useEffect(() => typeof source?.subscribe === 'function' ? source.subscribe(() => bump(value => value + 1)) : undefined, [source])
}

/** The HR-orchestrator, specialist, and group list that occupies the sidebar's session-browser seat. */
export function Roster({ wide, sessions, status, openTeam, openGroup, activeGroupId, inConversation = true, bindScrollerRef }: {
  wide: boolean; sessions?: Pick<ISessions, 'list'>; status?: StatusSource; openTeam?: () => void
  openGroup?: (id: string) => void; activeGroupId?: string; inConversation?: boolean
  bindScrollerRef?: (el: HTMLElement | null) => void
}) {
  const { t, call, navigate, openSession, notify } = usePanel()
  const [filter, setFilter] = useState('')
  const [profile, setProfile] = useState<SuperagentRow>()
  const [showFoldedGroups, setShowFoldedGroups] = useState(false)
  const [collapse, setCollapse] = useState<RosterCollapseState>(() => readCollapseState())
  const updateCollapse = (updater: (previous: RosterCollapseState) => RosterCollapseState) => {
    setCollapse(previous => {
      const next = updater(previous)
      writeCollapseState(next)
      return next
    })
  }
  const normalized = filter.trim().toLocaleLowerCase()
  // The narrow rail has no filter input: ignore a filter left over from wide mode so marks never hide people or groups.
  const effectiveFilter = wide ? normalized : ''
  useTick(sessions?.list)
  useTick(status)
  const { state, error: stateError, reload: reloadState } = usePanelData()
  const hasStateSuperagents = state?.superagents !== undefined
  const needSuperagents = (state !== undefined || stateError !== undefined) && !hasStateSuperagents
  const list = usePoll(() => call('GET superagents'), [needSuperagents], needSuperagents ? 5000 : 0)
  const teams = usePoll(() => call('GET teams'), [], 15_000)
  const workspace = useWorkspaceQuery('workspace-roster', fetchWorkspaceRoster)
  const masterId = state?.masterId
  const members = state?.superagents ?? list.data?.superagents ?? []
  const membersLoading = !hasStateSuperagents && (!needSuperagents || list.loading)
  const reloadMembers = () => (hasStateSuperagents ? reloadState() : list.reload())
  const groups = ((teams.data as TeamListView | undefined)?.teams ?? [])
    .filter(team => team.kind === 'group')
    .sort((a, b) => Number(b.id === ALL_HANDS_ID) - Number(a.id === ALL_HANDS_ID) || Number(!!a.closed) - Number(!!b.closed))
    .filter(team => !effectiveFilter || matchesFilter(`${team.name} ${teamName(t, team)} ${team.members.map(member => member.name).join(' ')} ${team.closed ? 'closed' : ''}`,
      effectiveFilter))
  const primaryGroups = groups.filter(team => !isFoldedGroup(team, teamName(t, team)))
  const foldedGroups = groups.filter(team => isFoldedGroup(team, teamName(t, team)))
  const ranked = members
    .filter(member => member.role !== 'human')
    .sort((a, b) => Number(!!b.builtin) - Number(!!a.builtin) || Number(!!a.disabled) - Number(!!b.disabled))
  const rosterView = workspace.unavailable ? undefined : workspace.data
  const treeNodes = rosterView ? activeTreeNodes(rosterView) : []
  const archivedRows = rosterView?.archived ?? []
  const archivedIds = new Set(archivedRows.map(row => row.id))
  // Merge any active unbound specialists from `ranked` that are not already represented in `treeNodes`.
  const representedIds = new Set<string>()
  for (const node of treeNodes) {
    representedIds.add(node.id)
    if (node.superagentId) representedIds.add(node.superagentId)
  }
  const unboundMembers = ranked.filter(member =>
    member.id !== WORKSPACE_ROOT_ID
    && (member as SuperagentRow & { status?: string }).status !== 'archived'
    && !archivedIds.has(member.id)
    && !representedIds.has(member.id))
  const sourceNodes = [...treeNodes, ...fallbackNodes(unboundMembers)]
  const memberOf = (node: WorkspaceTreeNode) => ranked.find(member => member.id === (node.superagentId || node.id))
  const visibleNodes = sourceNodes.filter(node => {
    if (!effectiveFilter) return true
    const member = memberOf(node)
    return matchesFilter(`${node.name} ${node.cwd} ${node.summary ?? ''} ${node.currentFocus ?? ''} ${node.status} `
      + `${member?.name ?? ''} ${member?.role ?? ''} ${member?.disabled ? 'disabled' : ''} `
      + (member?.workers ?? []).flatMap(worker => [worker.title, worker.summary ?? '', worker.stage]).join(' '), effectiveFilter)
  })
  // A superagent promoted from an ordinary Session addresses that Session, not `superagent-<id>`.
  const sessionId = (member: SuperagentRow) => member.sessionId || `superagent-${member.id}`
  const nodeSession = (node: WorkspaceTreeNode) => {
    const member = memberOf(node)
    const id = node.superagentId || member?.id || node.id
    return node.sessionId?.trim() || member?.sessionId?.trim() || (id ? `superagent-${id}` : undefined)
  }
  const bobRow = rowOf(sessions, masterId)
  const bobKey = masterId ?? 'bob'
  const aliceMember = ranked.find(member => member.id === WORKSPACE_ROOT_ID)
  const aliceSessionId = state?.businessSessionId
    ?? aliceMember?.sessionId
    ?? `superagent-${WORKSPACE_ROOT_ID}`
  const aliceRoot = workspaceRootNode(rosterView)
  const aliceName = aliceRoot?.name?.trim() || aliceMember?.name?.trim() || t('workspaceAlice')
  const aliceRow = rowOf(sessions, aliceSessionId)
  const entries = [
    { id: bobKey, request: requested(status, masterId), running: bobRow?.running === true, open: (bobRow?.retainedBy?.mainView ?? 0) > 0 },
    { id: aliceSessionId, request: requested(status, aliceSessionId), running: aliceRow?.running === true, open: (aliceRow?.retainedBy?.mainView ?? 0) > 0 },
    ...sourceNodes.flatMap(node => {
      const id = nodeSession(node)
      if (!id) return []
      const row = rowOf(sessions, id)
      return [{ id, request: requested(status, id), running: row?.running === true,
        open: (row?.retainedBy?.mainView ?? 0) > 0 }]
    }),
    ...groups.map(team => ({ id: `team:${team.id}`, request: false,
      running: false,
      open: isViewing(`team:${team.id}`) })),
  ]
  const presence = usePresence(entries)
  const label = (value: Presence) => t(`rosterStatus.${value}`)
  const bobPresence = presence[bobKey] ?? 'idle'
  const alicePresence = presence[aliceSessionId] ?? 'idle'
  const openBob = () => {
    if (!masterId) return
    void openSession(masterId).catch((error: unknown) => {
      notify(error instanceof SessionNavigationError ? t('sessionNotListed') : errorText(error))
    })
  }
  const catalog = sessions?.list?.getSnapshot?.()
  const listed = (id: string) => catalog?.phase !== 'ready' || !!catalog.byId?.[id as SessionId]
  const openMember = (member: SuperagentRow, target = sessionId(member)) => {
    // A released/unloaded specialist Session is not an error to broadcast: say so quietly and never call the host with a dead id.
    if (!listed(target)) { notify(t('rosterOpenFailed')); return }
    void openSession(target).catch((error: unknown) => {
      notify(error instanceof SessionNavigationError ? t('rosterOpenFailed') : error instanceof Error ? error.message : t('rosterOpenFailed'))
    })
  }
  const openAny = (id: string) => openMember({ id, name: id, role: 'specialist', sessionId: id }, id)
  const openRoot = () => openAny(aliceSessionId)
  const openNode = (node: WorkspaceTreeNode) => {
    const member = memberOf(node)
    const session = nodeSession(node)
    if (session) openAny(session)
    else if (member) setProfile(member)
  }
  const activate = async (path: string) => {
    try {
      await activateWorkspace(call, path.trim())
      notifyWorkspaceChanged()
    } catch (error) { notify(errorText(error)) }
  }
  const openA2A = (worker: RosterWorkerRow) => navigate({ page: 'execution', id: worker.ticketId })
  const archive = async (ticketId: string, archived: boolean) => {
    try {
      await call('POST tickets/:id/archive', { id: ticketId, body: { archived } })
      await reloadMembers()
    } catch (error) { notify(errorText(error)) }
  }
  const openGroupChat = (teamId: string) => {
    if (openGroup) { requestGroupChat(teamId); openGroup(teamId) }
    else { requestTeam(teamId); openTeam?.() }
  }
  const bobActive = inConversation && (bobRow?.retainedBy?.mainView ?? 0) > 0
  const aliceActive = inConversation && (aliceRow?.retainedBy?.mainView ?? 0) > 0
  const leavesForNode = (node: WorkspaceTreeNode) => {
    const member = memberOf(node)
    const id = nodeSession(node)
    return { member, leaves: specialistLeafData(member, label(id ? presence[id] ?? 'idle' : 'idle'), normalized, t) }
  }
  const effectiveGroupsOpen = collapse.groupsOpen || (!!effectiveFilter && groups.length > 0)
  const effectiveShowFoldedGroups = showFoldedGroups || (!!effectiveFilter && foldedGroups.length > 0)
  const groupsCountTitle = foldedGroups.length > 0
    ? t('rosterGroupsCountFoldedTitle', { active: primaryGroups.length, folded: foldedGroups.length })
    : t('rosterGroupsCountTitle', { active: primaryGroups.length })
  const renderGroupRow = (team: TeamSummary) => {
    const value = presence[`team:${team.id}`] ?? 'idle'
    const name = teamName(t, team)
    const bots = team.members.filter(member => member.role !== 'human')
    return <li key={team.id}>
      <button type="button" className="dt-roster-row" data-active={activeGroupId === team.id ? 'true' : undefined}
        onClick={() => openGroupChat(team.id)}>
        <Avatar name={name} id={team.id} presence={value} label={label(value)} />
        <span className="dt-roster-copy">
          <span className="dt-roster-name" title={name}>{name}</span>
          <span className="dt-roster-role" title={bots.map(member => member.name).join(t('listSeparator'))}>
            {bots.map(member => member.name).join(t('listSeparator'))}
          </span>
        </span>
      </button>
    </li>
  }
  if (!wide) return <div className="dt-roster dt-roster-rail" aria-label={t('superagentsTitle')}>
    <button type="button" className="dt-roster-mark dt-roster-mark-bob" title={`${t('bobName')} · ${t('bobRole')}`}
      aria-label={`${t('bobName')} · ${label(bobPresence)}`}
      data-active={bobActive ? 'true' : undefined} disabled={!masterId} onClick={openBob}>
      <Avatar name={t('bobName')} id="bob" presence={bobPresence} label={label(bobPresence)} bob />
    </button>
    <span className="dt-roster-rail-sep" aria-hidden />
    <button type="button" className="dt-roster-mark dt-roster-mark-alice" title={`${aliceName} · ${t('workspaceAliceRole')}`}
      aria-label={`${aliceName} · ${label(alicePresence)}`}
      data-active={aliceActive ? 'true' : undefined} onClick={openRoot}>
      <Avatar name={aliceName} id={WORKSPACE_ROOT_ID} presence={alicePresence} label={label(alicePresence)} />
    </button>
    {sourceNodes.map(node => {
      const id = nodeSession(node)
      const member = memberOf(node)
      const nodePresence = id ? presence[id] ?? 'idle' : 'idle'
      const active = !!id && inConversation && (rowOf(sessions, id)?.retainedBy?.mainView ?? 0) > 0
      return <button key={node.id} type="button" className="dt-roster-mark" title={node.name}
        aria-label={`${node.name} · ${label(nodePresence)}`}
        data-active={active ? 'true' : undefined} disabled={!!member?.disabled || node.status === 'archived'} onClick={() => openNode(node)}>
        <Avatar name={node.name} id={node.superagentId || node.id} presence={nodePresence} label={label(nodePresence)} />
      </button>
    })}
    {primaryGroups.length > 0 && <span className="dt-roster-rail-sep" aria-hidden />}
    {primaryGroups.map(team => {
      const name = teamName(t, team)
      const value = presence[`team:${team.id}`] ?? 'idle'
      return <button key={team.id} type="button" className="dt-roster-mark" title={name}
        aria-label={`${name} · ${label(value)}`}
        data-active={activeGroupId === team.id ? 'true' : undefined} onClick={() => openGroupChat(team.id)}>
        <Avatar name={name} id={team.id} presence={value} label={label(value)} />
      </button>
    })}
  </div>
  // Never show counts or empty copy before the first roster read settles; an empty array is a real empty state.
  if (membersLoading || teams.loading || workspace.loading) return <div className="dt-roster" aria-busy="true" aria-label={t('superagentsTitle')}>
    <div className="dt-roster-top">
      <div className="dt-roster-head"><span>{t('rosterOrchestrator')}</span></div>
    </div>
    <div ref={bindScrollerRef} className="dt-roster-scroll">
      <div className="dt-roster-skeleton" aria-hidden><span /><span /><span /></div>
      <p className="dt-roster-loading">{t('rosterLoading')}</p>
    </div>
  </div>
  return <div className="dt-roster">
    <div className="dt-roster-top">
      <div className="dt-roster-head"><span>{t('rosterOrchestrator')}</span></div>
      <div className="dt-roster-filter">
        <Icon name="search" size={12} />
        <Input value={filter} onChange={event => setFilter(event.target.value)} placeholder={t('rosterFilterPlaceholder')}
          aria-label={t('rosterFilterLabel')} spellCheck={false} />
      </div>
    </div>
    <div ref={bindScrollerRef} className="dt-roster-scroll">
      <button type="button" className="dt-roster-row dt-roster-bob" data-active={bobActive ? 'true' : undefined}
        disabled={!masterId} title={t('bobSessionHint')} onClick={openBob}>
        <Avatar name={t('bobName')} id="bob" presence={bobPresence} label={label(bobPresence)} bob />
        <span className="dt-roster-copy">
          <span className="dt-roster-name">
            <span title={t('bobName')}>{t('bobName')}</span>
            <span className="dt-roster-badge" title={t('bobBadge')}>{t('bobBadge')}</span>
          </span>
          <span className="dt-roster-role dt-roster-status" title={bobPresence === 'idle' ? t('bobRole') : `${t('bobRole')} · ${label(bobPresence)}`}>
            {bobPresence === 'idle' ? t('bobRole') : `${t('bobRole')} · ${label(bobPresence)}`}
          </span>
        </span>
      </button>
      <div className="dt-roster-sep" aria-hidden />
      <div className="dt-roster-head">
        <span className="dt-roster-head-title">{t('superagentsTitle')}<span className="dt-roster-count" title={t('rosterSpecialistsCountTitle')}>{visibleNodes.length}</span></span>
        <Create onDone={() => { void reloadMembers() }} />
      </div>
      {visibleNodes.length === 0 && <p className="dt-roster-empty">{normalized ? t('rosterNoMatch') : t('rosterEmpty')}</p>}
      <WorkspaceTree root={{ name: aliceName }} rootActive={aliceActive} rootPresence={alicePresence}
        rootPresenceLabel={label(alicePresence)}
        rootAvatar={<Avatar name={aliceName} id={WORKSPACE_ROOT_ID} presence={alicePresence} label={label(alicePresence)} />}
        rootOpen={collapse.aliceOpen}
        onToggleRoot={() => updateCollapse(prev => ({ ...prev, aliceOpen: !prev.aliceOpen }))}
        forceExpandTree={!!effectiveFilter}
        nodes={visibleNodes} archived={archivedRows} onOpenRoot={openRoot} onOpenNode={openNode} onActivate={activate}
        isNodeExpanded={(nodeId, defaultOpen) => collapse.nodes[nodeId] ?? defaultOpen}
        onToggleNode={(nodeId, nextOpen) => updateCollapse(prev => ({ ...prev, nodes: { ...prev.nodes, [nodeId]: nextOpen } }))}
        isLeavesExpanded={(nodeId, defaultOpen) => collapse.leaves[nodeId] ?? defaultOpen}
        onToggleLeaves={(nodeId, nextOpen) => updateCollapse(prev => ({ ...prev, leaves: { ...prev.leaves, [nodeId]: nextOpen } }))}
        nodeMeta={node => {
          const { member, leaves } = leavesForNode(node)
          const id = nodeSession(node)
          const nodePresence = id ? presence[id] ?? 'idle' : 'idle'
          const active = !!id && inConversation && (rowOf(sessions, id)?.retainedBy?.mainView ?? 0) > 0
          return {
            avatar: <Avatar name={node.name} id={node.superagentId || node.id} presence={nodePresence} label={label(nodePresence)} />,
            active,
            presence: nodePresence,
            presenceLabel: label(nodePresence),
            disabled: !!member?.disabled || node.status === 'archived',
            hasLeaves: leaves.hasLeaves,
            leafCount: leaves.badgeCount,
            forceExpandLeaves: leaves.filterMatchesLeaf,
          }
        }}
        renderLeaves={node => {
          const { member, leaves } = leavesForNode(node)
          if (!member || !leaves.hasLeaves) return null
          return <SpecialistLeaves member={member} leaves={leaves}
            onOpenSession={openAny} onOpenA2A={openA2A} onArchive={(ticketId, archived) => { void archive(ticketId, archived) }} />
        }} />
      {profile && <ProfileForm member={profile} onClose={() => setProfile(undefined)} />}
      <div className="dt-roster-head dt-roster-head-gap">
        <button type="button" className="dt-roster-section-toggle" aria-expanded={effectiveGroupsOpen}
          onClick={() => updateCollapse(prev => ({ ...prev, groupsOpen: !prev.groupsOpen }))}>
          <span className="dt-roster-section-caret" aria-hidden>{effectiveGroupsOpen ? '▾' : '▸'}</span>
          <span className="dt-roster-head-title">{t('rosterGroups')}<span className="dt-roster-count" title={groupsCountTitle}>{primaryGroups.length}</span></span>
        </button>
      </div>
      {effectiveGroupsOpen && (groups.length ? <>
        {primaryGroups.length > 0 && <ul className="dt-roster-list">{primaryGroups.map(renderGroupRow)}</ul>}
        {foldedGroups.length > 0 && <div className="dt-roster-folded-groups">
          <button type="button" className="dt-roster-archived dt-roster-folded-groups-toggle"
            aria-expanded={effectiveShowFoldedGroups}
            onClick={() => setShowFoldedGroups(value => !value)}>
            <span aria-hidden>{effectiveShowFoldedGroups ? '▾' : '▸'}</span>
            <span>{t('rosterFoldedGroups', { count: foldedGroups.length })}</span>
          </button>
          {effectiveShowFoldedGroups && <ul className="dt-roster-list dt-roster-folded-groups-list">{foldedGroups.map(renderGroupRow)}</ul>}
        </div>}
      </> : <p className="dt-roster-empty">{normalized && teams.data ? t('rosterNoMatch') : t('rosterGroupsEmpty')}</p>)}
    </div>
  </div>
}
