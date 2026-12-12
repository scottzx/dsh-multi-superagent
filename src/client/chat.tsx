/** A superagent's profile editor, shared by the roster and room member views. */
import { useState } from 'react'
import type { SuperagentRow } from '../app/views/teams.ts'
import { usePoll } from './api.ts'
import { Button, Modal, Tag } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'

/**
 * A superagent's profile: the brief it works under and the skills it can read. The brief is the `AGENTS.md` of its own role
 * directory, which DSH injects into every request, so a change here reaches the next turn rather than the next deploy.
 */
function ProfileForm({ member, onClose }: { member: SuperagentRow; onClose: () => void }) {
  const { t, call, notify } = usePanel()
  const profile = usePoll(() => call('GET superagents/:id/profile', { id: member.id }), [member.id])
  const [draft, setDraft] = useState<string | undefined>(undefined)
  const [skill, setSkill] = useState<{ name: string; content: string } | undefined>(undefined)
  const save = useAction(async () => {
    const view = profile.data
    if (!view) return
    await call('PUT superagents/:id/agents-md', { id: member.id, body: { content: draft ?? '', baseMtime: view.agentsMd?.mtime ?? 0 } })
  }, { reload: async () => { profile.reload() } })
  const view = profile.data
  if (profile.error) return <Modal open onClose={onClose} title={member.name} closeLabel={t('close')}>
    <p className="dt-error" role="alert">{profile.error.message}</p>
  </Modal>
  if (!view) return <Modal open onClose={onClose} title={member.name} closeLabel={t('close')}><p className="dt-hint">{t('loading')}</p></Modal>
  const text = draft ?? view.agentsMd?.content ?? ''
  const dirty = draft !== undefined && draft !== (view.agentsMd?.content ?? '')
  const openSkill = (name: string) => { void call('GET superagents/:id/skills/:name', { id: member.id, name }).then(row => setSkill(row)).catch(() => {}) }
  return <Modal open onClose={onClose} title={member.name} closeLabel={t('close')} description={view.directory}
    footer={<><Button variant="ghost" onClick={onClose}>{t('close')}</Button>
      <Button variant="primary" disabled={save.busy || !dirty} onClick={() => {
        void save.run().then(done => { if (done) { notify(t('profileSaved')); setDraft(undefined) } })
      }}>{t('profileSave')}</Button></>}>
    <div className="dt-profile">
      <label className="dt-field">{t('profileAgentsMd')}
        <textarea className="dt-textarea dt-profile-text" rows={12} value={text} spellCheck={false}
          aria-label={t('profileAgentsMd')} placeholder={t('profileAgentsMdEmpty')}
          onChange={event => setDraft(event.target.value)} /></label>
      <p className="dt-hint">{t('profileAgentsMdHint')}</p>
      <div className="dt-profile-skills">
        <div className="dt-subhead">{t('profileSkills')}</div>
        {view.skills.length ? <ul className="dt-list">{view.skills.map(row => <li key={row.name} className="dt-row">
          <button type="button" className="dt-open" onClick={() => openSkill(row.name)}>{row.name}</button>
          <span className="dt-row-meta dt-line"><span>{row.description}</span><Tag tone="quiet">{t(`profileSkillSource.${row.source}`)}</Tag></span>
        </li>)}</ul> : <p className="dt-hint">{t('profileSkillsNone')}</p>}
        {skill && <div className="dt-profile-skill"><div className="dt-subhead">{skill.name}</div>
          <pre className="dt-profile-pre">{skill.content}</pre></div>}
      </div>
    </div>
  </Modal>
}

export { ProfileForm }
