/** Team page: organization builder (Bob), business specialists, and room-backed group organization metadata. */
import { useState } from 'react'
import type { SuperagentRow, TeamDetailView, TeamListView, TeamSummary } from '../app/views/teams.ts'
import { ALL_HANDS_ID } from '../core/model.ts'
import { SessionNavigationError } from '../navigation.ts'
import { usePoll } from './api.ts'
import { ProfileForm } from './chat.tsx'
import { Button, Icon, Input, Modal, Tag } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { isRootRow, ResidentCreateModal, ResidentEditModal, residentSessionId, roleKindLabel, shortSessionId } from './resident-form.tsx'
import { errorText, teamName } from './text.ts'
import { ConfirmButton, PageHead, Section, StageMark, When } from './widgets.tsx'
import { WorkspaceAdminModal } from './workspace-tree.tsx'

const AVATAR_COLORS = ['#3b6ea5', '#2f7d6d', '#8a5a2b', '#7a4e8a', '#3f6f4e', '#8a4a4a', '#3e5f8a', '#6e6a32']
const BOB_COLOR = '#1f3a5f'

function letter(name: string): string {
  return ([...name.trim()][0] ?? '?').toLocaleUpperCase()
}

function color(id: string): string {
  let hash = 0
  for (const char of id) hash = (hash * 33 + char.charCodeAt(0)) >>> 0
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!
}

function BobCard({ specialistCount, activeGroupCount, totalGroupCount }: { specialistCount: number; activeGroupCount: number; totalGroupCount: number }) {
  const { t, openSession, notify } = usePanel()
  const { state } = usePanelData()
  const masterId = state?.masterId
  const openBob = () => {
    if (!masterId) return
    void openSession(masterId).catch((error: unknown) => {
      notify(error instanceof SessionNavigationError ? t('sessionNotListed') : errorText(error))
    })
  }
  return <section className="dt-org-bob" aria-label={t('bobName')}>
    <div className="dt-org-bob-head">
      <span className="dt-org-avatar dt-org-avatar-bob" style={{ background: BOB_COLOR }} aria-hidden>{letter(t('bobName'))}</span>
      <div className="dt-org-bob-id">
        <div className="dt-org-bob-title">
          <h3>{t('bobName')}</h3>
          <Tag tone="info">{t('bobRole')}</Tag>
          <Tag tone="quiet">{t('bobOutsideGroups')}</Tag>
        </div>
        <p className="dt-hint">{t('bobBio')}</p>
      </div>
      <div className="dt-org-bob-cta">
        <Button variant="primary" size="sm" icon={<Icon name="session" size={14} />} disabled={!masterId}
          title={t('bobSessionHint')} onClick={openBob}>{t('openMaster')}</Button>
      </div>
    </div>
    <div className="dt-org-bob-foot">
      <div className="dt-org-caps">
        <Tag tone="neutral">{t('bobCapHire')}</Tag>
        <Tag tone="neutral">{t('bobCapHandoff')}</Tag>
        <Tag tone="neutral">{t('bobCapGroup')}</Tag>
        <Tag tone="neutral">{t('bobCapDissolve')}</Tag>
      </div>
      <div className="dt-stats">
        <span className="dt-stat" title={t('teamStatSpecialistsTitle')}><span className="dt-stat-value">{specialistCount}</span>{t('bobStatSpecialists')}</span>
        <span className="dt-stat" title={t('teamStatGroupsTitle', { active: activeGroupCount, total: totalGroupCount })}><span className="dt-stat-value">{activeGroupCount}</span>{t('bobStatGroups')}</span>
      </div>
    </div>
  </section>
}

function CreateSpecialist({ members, onCreated }: { members: readonly SuperagentRow[]; onCreated: () => Promise<void> | void }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  return <>
    <Button variant="outline" size="sm" icon={<Icon name="plus" size={14} />} onClick={() => setOpen(true)}>{t('superagentCreate')}</Button>
    <ResidentCreateModal open={open} onClose={() => setOpen(false)} members={members} onCreated={onCreated} />
  </>
}

function ManageWorkspacesButton({ onChanged }: { onChanged: () => Promise<void> | void }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  return <>
    <Button variant="outline" size="sm" icon={<Icon name="settings" size={14} />} onClick={() => setOpen(true)}>{t('workspaceManage')}</Button>
    <WorkspaceAdminModal open={open} onClose={() => setOpen(false)} onChanged={onChanged} />
  </>
}

function SpecialistsSection({ members, onReload }: { members: SuperagentRow[]; onReload: () => Promise<void> | void }) {
  const { t, call, openSession, notify } = usePanel()
  const [profile, setProfile] = useState<SuperagentRow | undefined>()
  const [editing, setEditing] = useState<SuperagentRow | undefined>()
  const enabledCount = members.filter(member => !member.disabled).length
  const toggle = useAction(async (member: SuperagentRow) => {
    await call('POST superagents/:id', { id: member.id, body: { disabled: !member.disabled } })
  }, { reload: async () => { await onReload() } })
  const wake = useAction(async (member: SuperagentRow) => {
    const action = member.triggers?.find(rule => rule.enabled)?.action
      ?? (member.roleKind === 'companion' ? 'assist_dispatch' : 'custom')
    const res = await call('POST sessions/:sessionId/trigger', {
      sessionId: residentSessionId(member),
      body: { action },
    })
    notify(t('residentWakeSucceeded', { name: member.name, triggerId: res.triggerId }))
  })
  const openMember = (member: SuperagentRow) => {
    void openSession(residentSessionId(member)).catch((error: unknown) => {
      notify(error instanceof SessionNavigationError ? t('rosterOpenFailed') : errorText(error))
    })
  }
  const parentNameOf = (parentSessionId: string): string => {
    const parent = members.find(item => residentSessionId(item) === parentSessionId || item.id === parentSessionId)
    return parent?.name ?? shortSessionId(parentSessionId)
  }
  return <Section title={t('superagentsTitle')} count={members.length}
    countTitle={t('teamSpecialistsCountTitle', { total: members.length, enabled: enabledCount })}
    action={<span className="dt-actions"><ManageWorkspacesButton onChanged={onReload} /><CreateSpecialist members={members} onCreated={onReload} /></span>}>
    {members.length ? <ul className="dt-member-grid">{members.map(member => {
      const root = isRootRow(member)
      const sid = residentSessionId(member)
      const canWake = !member.disabled && ((member.triggers?.length ?? 0) > 0 || member.roleKind === 'companion')
      const badge = roleKindLabel(t, member.roleKind, member.layer)
      return <li key={member.id} className="dt-member-card" data-disabled={member.disabled ? 'true' : undefined}>
        <div className="dt-member-head">
          <span className="dt-org-avatar" style={{ background: color(member.id) }} aria-hidden>{letter(member.name)}</span>
          <div className="dt-member-title">
            <strong>{member.name}</strong>
            <span className="dt-mono dt-member-id" title={sid}>{shortSessionId(sid)}</span>
            {root && <Tag tone="info">{t('rosterBuiltin')}</Tag>}
            {!root && <Tag tone={member.layer === 'specialist' ? 'neutral' : 'info'}>{badge}</Tag>}
            {member.disabled && <Tag tone="quiet">{t('superagentDisabled')}</Tag>}
            {member.parentSessionId && <Tag tone="quiet">{t('superagentParentTag', { name: parentNameOf(member.parentSessionId) })}</Tag>}
            {member.triggers?.length ? <Tag tone="quiet">{t('superagentTriggersTag', { count: member.triggers.length })}</Tag> : null}
            {member.toolPolicy?.packs?.length ? <Tag tone="quiet">{t('superagentPacksTag', { packs: member.toolPolicy.packs.join(', ') })}</Tag> : null}
            {member.feishuCli && <Tag tone="quiet">{t('superagentFeishuTag')}</Tag>}
            {member.acpRoleId && <Tag tone="quiet">{t('superagentAcpTag', { role: member.acpRoleId })}</Tag>}
          </div>
        </div>
        {member.persona && <p className="dt-member-persona" title={member.persona}>{member.persona}</p>}
        {member.capabilities?.length ? <div className="dt-member-tags">
          {member.capabilities.map(cap => <Tag key={cap} tone="neutral">{cap}</Tag>)}
        </div> : null}
        {(member.directory || member.repository) && <div className="dt-member-meta">
          {member.directory && <span className="dt-lv"><span className="dt-lv-label">{t('superagentProject')} </span><span className="dt-lv-value dt-mono">{member.directory}</span></span>}
          {member.repository && <span className="dt-lv"><span className="dt-lv-label">{t('superagentRepo')} </span><span className="dt-lv-value dt-mono">{member.repository}</span></span>}
        </div>}
        <div className="dt-member-actions">
          <Button variant="outline" size="sm" icon={<Icon name="session" size={14} />} disabled={!!member.disabled}
            onClick={() => openMember(member)}>{t('superagentOpenChat')}</Button>
          {canWake && <Button variant="outline" size="sm" data-resident-wake={member.id} disabled={wake.busy}
            onClick={() => { void wake.run(member) }}>{t('residentWakeNow')}</Button>}
          <Button variant="ghost" size="sm" className="dt-member-ghost" onClick={() => setProfile(member)}>{t('superagentProfile')}</Button>
          <Button variant="ghost" size="sm" className="dt-member-ghost" onClick={() => setEditing(member)}>{t('superagentEdit')}</Button>
          {!root && (member.disabled
            ? <Button variant="ghost" size="sm" className="dt-member-ghost" disabled={toggle.busy} onClick={() => { void toggle.run(member) }}>
                {t('superagentEnable')}
              </Button>
            : <span className="dt-member-danger dt-member-ghost"><ConfirmButton variant="outline" disabled={toggle.busy} label={t('superagentDisable')}
                title={t('superagentDisableTitle', { name: member.name })} message={t('superagentDisableConfirm')}
                onConfirm={() => toggle.run(member)} /></span>)}
        </div>
      </li>
    })}</ul> : <p className="dt-hint">{t('superagentsNone')}</p>}
    {profile && <ProfileForm member={profile} onClose={() => setProfile(undefined)} />}
    {editing && <ResidentEditModal member={editing} members={members} onClose={() => setEditing(undefined)} onSaved={onReload} />}
  </Section>
}

function CreateTeam({ specialists, onCreated }: { specialists: SuperagentRow[]; onCreated: () => void }) {
  const { t, call, notify } = usePanel()
  const active = specialists.filter(member => !member.disabled)
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [ownerId, setOwnerId] = useState('')
  const create = useAction(async () => {
    await call('POST teams', { body: { name: name.trim(), member_ids: selected, kind: 'group', lead_id: ownerId } })
  }, { reload: async () => { onCreated() } })
  const openModal = () => {
    const defaults = active.slice(0, Math.min(2, active.length)).map(member => member.id)
    setName('')
    setSelected(defaults)
    setOwnerId(defaults[0] ?? '')
    setOpen(true)
  }
  const toggleMember = (id: string) => {
    const next = selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id]
    setSelected(next)
    if (!next.includes(ownerId)) setOwnerId(next[0] ?? '')
  }
  const submit = () => {
    if (!name.trim()) { notify(t('teamNameRequired')); return }
    if (!selected.length) { notify(t('teamMembersRequired')); return }
    if (!ownerId || !selected.includes(ownerId)) { notify(t('teamOwnerRequired')); return }
    void create.run().then(done => { if (done) setOpen(false) })
  }
  return <>
    <Button variant="outline" size="sm" icon={<Icon name="plus" size={14} />} disabled={!active.length}
      onClick={openModal}>{t('teamCreate')}</Button>
    <Modal open={open} onClose={() => setOpen(false)} title={t('teamCreateTitle')} description={t('teamCreateHint')} closeLabel={t('close')}
      footer={<><Button variant="ghost" onClick={() => setOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={create.busy} onClick={submit}>{t('confirm')}</Button></>}>
      <div className="dt-modal-form">
        <label className="dt-field">{t('teamName')}
          <Input value={name} placeholder={t('teamNamePlaceholder')} onChange={event => setName(event.target.value)} />
        </label>
        <div className="dt-field">
          <span>{t('teamMembers')}</span>
          <div className="dt-picker-checks">
            {active.map(member => <label key={member.id} className="dt-picker-check">
              <input type="checkbox" checked={selected.includes(member.id)} onChange={() => toggleMember(member.id)} />
              <span>{member.name}</span>
            </label>)}
          </div>
        </div>
        <label className="dt-field">{t('teamLead')}
          <select className="dt-select" value={ownerId} disabled={!selected.length}
            onChange={event => setOwnerId(event.target.value)}>
            {active.filter(member => selected.includes(member.id)).map(member =>
              <option key={member.id} value={member.id}>{member.name}</option>)}
          </select>
        </label>
      </div>
    </Modal>
  </>
}

function TeamLine({ team, onOpen, onChat }: { team: TeamSummary; onOpen: (id: string) => void; onChat?: (id: string) => void }) {
  const { t } = usePanel()
  const bots = team.members.filter(member => member.role !== 'human')
  const ownerName = team.leadId ? (team.members.find(member => member.id === team.leadId)?.name ?? team.leadId) : undefined
  const standing = team.id === ALL_HANDS_ID
  // The title always opens the Team detail; the explicit action opens the group chat.
  const primary = onOpen
  return <li className="dt-row dt-link dt-ticket" data-state={team.closed ? 'idle' : 'ongoing'}>
    <div className="dt-ticket-stage">
      <StageMark state={team.closed ? 'idle' : 'ongoing'} icon={team.closed ? 'decision' : 'running'}
        label={team.closed ? t('teamClosed') : t('teamOpen')} />
    </div>
    <div className="dt-ticket-body">
      <div className="dt-row-title">
        <button type="button" className="dt-open" onClick={() => primary(team.id)}>{teamName(t, team)}</button>
        {standing && <Tag tone="info">{t('teamStanding')}</Tag>}
      </div>
      <div className="dt-row-meta dt-line">
        <Tag tone="quiet">{t(`teamKind.${team.kind}`)}</Tag>
        {ownerName && <span>{t('teamOwnerLabel', { name: ownerName })}</span>}
        <span>{(bots.length ? bots : team.members).map(member => member.name).join(t('listSeparator'))}</span>
        <When at={team.closed?.at} />
      </div>
      {standing && <p className="dt-hint">{t('teamAllHandsHint')}</p>}
    </div>
    {onChat && <div className="dt-row-actions">
      <Button variant="outline" size="sm" icon={<Icon name="message" size={13} />} onClick={() => onChat(team.id)}>
        {t('groupOpenChat')}
      </Button>
    </div>}
  </li>
}

export function ChangeOwner({ team, onChanged }: { team: TeamSummary; onChanged: () => void }) {
  const { t, call, notify } = usePanel()
  const candidates = team.members.filter(member => member.role !== 'human' && !member.disabled)
  const [open, setOpen] = useState(false)
  const [ownerId, setOwnerId] = useState(team.leadId ?? candidates[0]?.id ?? '')
  const run = useAction(async () => {
    await call('POST teams/:id/owner', { id: team.id, body: { owner_id: ownerId } })
  }, { reload: async () => { onChanged() } })
  if (candidates.length < 2) return null
  const openModal = () => { setOwnerId(team.leadId ?? candidates[0]?.id ?? ''); setOpen(true) }
  const submit = () => {
    if (!ownerId) return
    void run.run().then(done => { if (done) { setOpen(false); notify(t('teamOwnerChanged')) } })
  }
  return <>
    <Button variant="outline" size="sm" icon={<Icon name="user" size={14} />} onClick={openModal}>{t('teamChangeOwner')}</Button>
    <Modal open={open} onClose={() => setOpen(false)} title={t('teamChangeOwnerTitle')} description={t('teamChangeOwnerHint')}
      closeLabel={t('close')}
      footer={<><Button variant="ghost" onClick={() => setOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={run.busy || !ownerId || ownerId === team.leadId} onClick={submit}>{t('confirm')}</Button></>}>
      <label className="dt-field">{t('teamLead')}
        <select className="dt-select" value={ownerId} onChange={event => setOwnerId(event.target.value)}>
          {candidates.map(member => <option key={member.id} value={member.id}>{member.name}</option>)}
        </select>
      </label>
    </Modal>
  </>
}

export function CloseTeam({ teamId, onClosed }: { teamId: string; onClosed: () => void }) {
  const { t, call, notify } = usePanel()
  const [open, setOpen] = useState(false)
  const [summary, setSummary] = useState('')
  const run = useAction(async () => { await call('POST teams/:id/close', { id: teamId, body: { summary } }) }, { reload: () => Promise.resolve(onClosed()) })
  const submit = () => {
    if (!summary.trim()) { notify(t('teamCloseSummaryRequired')); return }
    void run.run().then(done => { if (done) { setOpen(false); setSummary('') } })
  }
  return <>
    <Button variant="outline" size="sm" icon={<Icon name="decision" size={14} />} onClick={() => setOpen(true)}>{t('teamClose')}</Button>
    <Modal open={open} onClose={() => setOpen(false)} title={t('teamCloseTitle')} closeLabel={t('close')}
      description={t('teamCloseHint')}
      footer={<><Button variant="ghost" onClick={() => setOpen(false)}>{t('cancel')}</Button>
        <Button variant="primary" disabled={run.busy} onClick={submit}>{t('confirm')}</Button></>}>
      <textarea className="dt-textarea" rows={4} maxLength={4000} value={summary} spellCheck={false}
        aria-label={t('teamCloseSummary')} onChange={event => setSummary(event.target.value)} />
    </Modal>
  </>
}

function TeamHome({ openGroup }: { openGroup?: (id: string) => void }) {
  const { t, call, navigate } = usePanel()
  const { state, error: stateError, reload: reloadState } = usePanelData()
  const teams = usePoll(() => call('GET teams'), [])
  const hasStateSuperagents = (state?.superagents?.length ?? 0) > 0
  const needSuperagents = (state !== undefined || stateError !== undefined) && !hasStateSuperagents
  const superagents = usePoll(() => call('GET superagents'), [needSuperagents], needSuperagents ? 5000 : 0)
  if (!teams.data) return <p className="dt-error" role="alert">{teams.error?.message ?? t('loading')}</p>
  const list = (teams.data as TeamListView).teams.slice()
    .sort((a, b) => Number(b.id === ALL_HANDS_ID) - Number(a.id === ALL_HANDS_ID) || Number(!!a.closed) - Number(!!b.closed))
  const specialists = ((hasStateSuperagents ? state!.superagents : (superagents.data as { superagents: SuperagentRow[] } | undefined)?.superagents) ?? [])
    .filter(member => member.role !== 'human' && member.resident !== false)
    .sort((a, b) => Number(isRootRow(b)) - Number(isRootRow(a)) || Number(!!a.disabled) - Number(!!b.disabled))
  const reloadSuperagents = () => (needSuperagents ? Promise.all([reloadState(), superagents.reload()]).then(() => {}) : reloadState())
  const groups = list.filter(team => team.kind === 'group')
  const openGroups = groups.filter(team => !team.closed).length
  const activeGroups = list.filter(team => !team.closed).length
  const directs = list.filter(team => team.kind !== 'group')
  return <>
    <BobCard specialistCount={specialists.filter(member => !member.disabled).length} activeGroupCount={activeGroups} totalGroupCount={groups.length} />
    <SpecialistsSection members={specialists} onReload={reloadSuperagents} />
    <Section title={t('rosterGroups')} count={groups.length}
      countTitle={t('teamGroupsCountTitle', { total: groups.length, open: openGroups })}
      action={<CreateTeam specialists={specialists} onCreated={() => teams.reload()} />}>
      {groups.length ? <ul className="dt-list dt-cards">{groups.map(team => <TeamLine key={team.id} team={team}
        onOpen={teamId => navigate({ page: 'team', id: teamId })} onChat={openGroup} />)}</ul>
        : <p className="dt-hint">{t('rosterGroupsEmpty')}</p>}
    </Section>
    {directs.length > 0 && <Section title={t('teamsTitle')} count={directs.length}>
      <ul className="dt-list dt-cards">{directs.map(team => <TeamLine key={team.id} team={team}
        onOpen={teamId => navigate({ page: 'team', id: teamId })} />)}</ul>
    </Section>}
  </>
}

function TeamDetail({ id }: { id: string }) {
  const { t, call, navigate } = usePanel()
  const detail = usePoll<TeamDetailView>(() => call('GET teams/:id', { id }), [id])
  if (!detail.data) return <p className="dt-error" role="alert">{detail.error?.message ?? t('loading')}</p>
  const data = detail.data
  const standing = id === ALL_HANDS_ID
  const bots = data.team.members.filter(member => member.role !== 'human')
  return <>
    <PageHead title={teamName(t, data.team)}>
      {!data.team.closed && <div className="dt-actions">
        {data.team.kind === 'group' && <ChangeOwner team={data.team} onChanged={() => detail.reload()} />}
        {!standing && <CloseTeam teamId={id} onClosed={() => navigate({ page: 'team' })} />}
      </div>}
    </PageHead>
    <Section title={t('teamInfo')}>
      <div className="dt-kv">
        <div style={{ display: 'contents' }}><dt>{t('teamKind')}</dt><dd className="dt-actions">
          <Tag tone="quiet">{t(`teamKind.${data.team.kind}`)}</Tag>
          {standing && <Tag tone="info">{t('teamStanding')}</Tag>}
        </dd></div>
        <div style={{ display: 'contents' }}><dt>{t('teamMembers')}</dt>
          <dd>{(bots.length ? bots : data.team.members).map(member => member.name).join(t('listSeparator'))}</dd></div>
        <div style={{ display: 'contents' }}><dt>{t('teamProjects')}</dt>
          <dd>{data.team.members.filter(member => member.directory).map(member => `${member.name}：${member.directory}`).join(t('listSeparator')) || t('teamProjectsNone')}</dd></div>
        {data.team.leadId && <div style={{ display: 'contents' }}><dt>{t('teamLead')}</dt>
          <dd>{data.team.members.find(member => member.id === data.team.leadId)?.name ?? data.team.leadId}</dd></div>}
        {data.team.closed && <div style={{ display: 'contents' }}><dt>{t('teamClosedAt')}</dt>
          <dd>{t('teamClosedBy', { by: data.team.closed.by })}</dd></div>}
      </div>
    </Section>
  </>
}

/** The team tab: Bob (organization builder), business specialists, group list, or one group's tasks and chat. */
export function TeamPage({ id, openGroup }: { id?: string; openGroup?: (id: string) => void }) {
  return id === undefined ? <TeamHome openGroup={openGroup} /> : <TeamDetail id={id} />
}
