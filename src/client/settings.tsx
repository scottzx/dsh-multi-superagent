/** Settings tab shell routing between stage settings (Sources, Eval, Execution), Prompts, and Deployment. */
import { useEffect, useState } from 'react'
import type { StateView } from './api.ts'
import { Icon } from './controls.tsx'
import { DeploymentPage, type DeploymentForm } from './deployment.tsx'
import { EvalSettings } from './eval.tsx'
import { ExecutionSettings } from './execution.tsx'
import { useNarrowViewport } from './mobile-bar.tsx'
import { PromptsPage } from './prompts.tsx'
import { usePanel } from './provider.tsx'
import { SETTINGS_GROUPS, settingsRoute, type SettingsGroup } from './route.ts'
import { SettingsProvider } from './settings-kit.tsx'
import { SourceSettings } from './source.tsx'

const STAGE_GROUPS: readonly SettingsGroup[] = ['source', 'eval', 'execution']
const PRIMARY_MOBILE_GROUPS: readonly SettingsGroup[] = ['eval', 'execution']
const FOLDED_MOBILE_GROUPS: readonly SettingsGroup[] = ['source', 'prompts', 'deployment']
export function SettingsPage({ group, query, state, deploymentForm }: {
  group: SettingsGroup; query: { source?: string; version?: string }; state: StateView; deploymentForm: DeploymentForm
}) {
  const { t, navigate } = usePanel()
  const narrow = useNarrowViewport()
  const inFolded = FOLDED_MOBILE_GROUPS.includes(group)
  const [moreOpen, setMoreOpen] = useState(inFolded)
  useEffect(() => { setMoreOpen(inFolded) }, [inFolded])
  const content = (() => {
    switch (group) {
      case 'source': return <SettingsProvider><SourceSettings {...query.source ? { focus: query.source } : {}} /></SettingsProvider>
      case 'eval': return <SettingsProvider><EvalSettings version={query.version} /></SettingsProvider>
      case 'execution': return <SettingsProvider><ExecutionSettings /></SettingsProvider>
      case 'prompts': return <PromptsPage />
      case 'deployment': return <DeploymentPage setup={state.setup} form={deploymentForm} />
    }
  })()
  const groupButton = (value: SettingsGroup) => <button key={value} type="button" className="dt-settings-link"
    data-stage={STAGE_GROUPS.includes(value) || undefined}
    aria-current={value === group ? 'page' : undefined} onClick={() => navigate(settingsRoute(value), true)}>
    {t(`settingsGroup.${value}`)}
  </button>
  return <div className="dt-settings">
    {narrow ? <nav className="dt-settings-nav dt-settings-nav-mobile" aria-label={t('tab.settings')}>
      <div className="dt-settings-primary">{PRIMARY_MOBILE_GROUPS.map(groupButton)}</div>
      <div className="dt-settings-more" data-open={moreOpen ? 'true' : undefined}>
        <button type="button" className="dt-settings-more-toggle" aria-expanded={moreOpen}
          onClick={() => setMoreOpen(open => !open)}>
          <span>{t('settingsMoreGroup')}</span>
          <Icon name={moreOpen ? 'chevron-up' : 'chevron-down'} size={14} />
        </button>
        {moreOpen && <div className="dt-settings-more-list">{FOLDED_MOBILE_GROUPS.map(groupButton)}</div>}
      </div>
    </nav> : <nav className="dt-settings-nav" aria-label={t('tab.settings')}>
      {SETTINGS_GROUPS.map(groupButton)}
    </nav>}
    <div className="dt-settings-body">
      <h2 className="dt-settings-title">{t(`settingsGroup.${group}`)}</h2>
      {content}
    </div>
  </div>
}
