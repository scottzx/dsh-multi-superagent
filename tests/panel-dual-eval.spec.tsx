// @vitest-environment jsdom
// The dual-track Eval panel: intake Decisions, delivery Reviews, routing badges and the rule routing dropdown.
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { en, zh } from '../src/client/locales.ts'
import type { Route } from '../src/client/route.ts'
import { all, at, click, field, find, mount, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

// React reports invalid HTML nesting through console.error; keep the suite honest about it.
const nestingWarnings: string[] = []
const realError = console.error
beforeAll(() => {
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    const line = args.map(value => String(value)).join(' ')
    if (line.includes('validateDOMNesting')) nestingWarnings.push(line)
    realError(...(args as Parameters<typeof console.error>))
  })
})
afterAll(() => vi.restoreAllMocks())

const storedRoute = () => JSON.parse(sessionStorage.getItem('dsh-superagent/route') ?? '{}') as { route?: Route }
const evalQuery = () => {
  const route = storedRoute().route
  return route?.page === 'eval' ? route.query ?? {} : {}
}
const trackTabs = () => [...document.querySelectorAll<HTMLElement>('[role="tablist"] [role="tab"]')]
  .filter(element => element.closest('[aria-label]')?.getAttribute('aria-label') === zh.evalTrackLabel
    || element.closest('[aria-label]')?.getAttribute('aria-label') === en.evalTrackLabel)
const filterPills = () => all('.dt-filters .dt-pill')
const pill = (label: string) => {
  const match = filterPills().find(element => element.textContent?.trim() === label)
  if (!match) throw new Error(`No filter pill named ${label}`)
  return match
}
const reviewSummaries = () => all('.dt-list .dt-ticket .dt-open').map(button => button.textContent?.trim())
const requestsTo = (path: string) => server.requests.filter(request => request.path === path)

const recent = () => new Date(Date.now() - 60_000).toISOString()
const review = (id: string, ticketId: string, summary: string, verdict: 'accepted' | 'changes_requested' | 'stopped') => ({
  id, ticketId, ticketSummary: summary, ticketTitle: `${summary} 的完整标题`, verdict, at: recent(),
  superagentId: 'writer', superagentName: 'Writer', executor: 'a2a', targetId: `target-${id}`, jobId: `job-${id}`,
  note: `评审意见 ${id}`, reviewer: 'Lead', workbenchUrl: `https://workbench.example/jobs/${id}`,
})

it('keeps the intake track as the default: the 24h Decisions request, decision rows and the two-track control', async () => {
  at({ page: 'eval', query: { window: '24h' } })
  await mount()
  expect(requestsTo('decisions?limit=30&kind=accept,reopen&window=24h').length).toBeGreaterThan(0)
  expect(tab(zh['tab.eval']).getAttribute('aria-selected')).toBe('true')
  // DecisionLine renders the accepted decision's preview as both its title and its quote.
  expect(all('.dt-list .dt-ticket').length).toBeGreaterThan(0)
  expect(text()).toContain('@bot 修一下')
  const control = document.querySelector(`[role="tablist"][aria-label="${zh.evalTrackLabel}"]`)
  expect(control).not.toBeNull()
  expect(trackTabs().map(element => element.textContent)).toEqual([zh['evalTrack.intake'], zh['evalTrack.delivery']])
  expect(trackTabs().map(element => element.getAttribute('aria-selected'))).toEqual(['true', 'false'])
  // Intake keeps its own filters and last-day pill; review filters are not shown on this track.
  expect(filterPills().map(element => element.textContent)).toEqual([
    zh['decisionFilter.work'], zh['decisionFilter.stop'], zh['decisionFilter.ignore'],
    zh['decisionFilter.unavailable'], zh['decisionFilter.all'], zh.lastDayOnly,
  ])
})

it('switches to delivery: requests reviews, records track=delivery in the route, and renders full ReviewLine rows', async () => {
  const longNote = `${'很长的评审意见 '.repeat(20)}结尾`
  server.reviews = [{ ...review('r1', 't1', '交付摘要', 'accepted'), note: longNote }]
  at({ page: 'eval', query: { window: '24h' } })
  await mount()
  await click(find(zh['evalTrack.delivery'], '[role="tab"]'))
  expect(requestsTo('reviews?verdict=all&window=24h&limit=30').length).toBeGreaterThan(0)
  expect(storedRoute().route).toEqual({ page: 'eval', query: { track: 'delivery', window: '24h' } })
  expect(filterPills().slice(0, 4).map(element => element.textContent)).toEqual([
    zh['reviewFilter.all'], zh['reviewFilter.accepted'], zh['reviewFilter.changes_requested'], zh['reviewFilter.stopped'],
  ])
  const rows = all('.dt-list .dt-ticket')
  expect(rows).toHaveLength(1)
  const row = rows[0]!
  // Verdict tag, ticket summary, Business Lead badge, A2A ids, clipped note, timestamp and Workbench link.
  expect(row.querySelector('.dt-ticket-stage .dt-tag')?.textContent).toBe(zh['reviewVerdict.accepted'])
  expect(row.querySelector('.dt-open')?.textContent).toBe('交付摘要')
  expect(row.querySelector('.dt-open')?.getAttribute('title')).toBe('交付摘要 的完整标题')
  expect(text()).toContain(zh.reviewOwner.replace('{name}', 'Writer'))
  const values = [...row.querySelectorAll('.dt-lv')].map(item => item.textContent)
  expect(values.some(value => value?.includes(zh['term.executor']) && value?.includes('a2a'))).toBe(true)
  expect(values.some(value => value?.includes('target-r1'))).toBe(true)
  expect(values.some(value => value?.includes('job-r1'))).toBe(true)
  const quote = row.querySelector<HTMLElement>('.dt-row-quote')!
  const fullNote = `Lead: ${longNote}`
  expect(quote.textContent).toBe(`${fullNote.slice(0, 159)}…`)
  expect(quote.getAttribute('title')).toBe(longNote)
  const when = row.querySelector('time')
  expect(when?.getAttribute('datetime')).toBe(server.reviews[0]!.at)
  const workbench = row.querySelector<HTMLAnchorElement>('a.dt-action-link')
  expect(workbench?.getAttribute('href')).toBe('https://workbench.example/jobs/r1')
  expect(workbench?.getAttribute('title')).toBe(zh.a2aOpenWorkbench)
  expect(workbench?.textContent).toContain(zh.a2aOpenWorkbench)
})

it('filters delivery reviews by verdict and clears the 24h window from its toggle', async () => {
  server.reviews = [
    review('r1', 't1', '已验收交付', 'accepted'),
    review('r2', 't2', '被打回交付', 'changes_requested'),
    review('r3', 't3', '已终止交付', 'stopped'),
  ]
  at({ page: 'eval', query: { track: 'delivery', window: '24h' } })
  await mount()
  expect(requestsTo('reviews?verdict=all&window=24h&limit=30').length).toBeGreaterThan(0)
  expect(reviewSummaries()).toEqual(['已验收交付', '被打回交付', '已终止交付'])

  await click(pill(zh['reviewFilter.accepted']))
  expect(requestsTo('reviews?verdict=accepted&window=24h&limit=30').length).toBeGreaterThan(0)
  expect(reviewSummaries()).toEqual(['已验收交付'])

  await click(pill(zh['reviewFilter.changes_requested']))
  expect(requestsTo('reviews?verdict=changes_requested&window=24h&limit=30').length).toBeGreaterThan(0)
  expect(reviewSummaries()).toEqual(['被打回交付'])

  await click(pill(zh['reviewFilter.stopped']))
  expect(requestsTo('reviews?verdict=stopped&window=24h&limit=30').length).toBeGreaterThan(0)
  expect(reviewSummaries()).toEqual(['已终止交付'])

  await click(find(zh.reviewLastDayOnly))
  expect(requestsTo('reviews?verdict=stopped&limit=30').length).toBeGreaterThan(0)
  expect(storedRoute().route).toEqual({ page: 'eval', query: { track: 'delivery', verdict: 'stopped' } })
  expect(filterPills().some(element => element.textContent === zh.reviewLastDayOnly)).toBe(false)
})

it('shows the delivery empty state with its explanation when there are no reviews', async () => {
  at({ page: 'eval', query: { track: 'delivery' } })
  await mount()
  expect(requestsTo('reviews?verdict=all&limit=30').length).toBeGreaterThan(0)
  expect(all('.dt-list .dt-ticket')).toHaveLength(0)
  expect(text()).toContain(zh.reviewsNone)
  expect(text()).toContain(zh.reviewsNoneHint)
})

it('returns from delivery to intake with its own filters intact and no delivery track left', async () => {
  at({ page: 'eval', query: { filter: 'stop', window: '24h', track: 'delivery' } })
  await mount()
  await click(find(zh['evalTrack.intake'], '[role="tab"]'))
  expect(storedRoute().route).toEqual({ page: 'eval', query: { filter: 'stop', window: '24h', track: 'intake' } })
  expect(evalQuery().track).not.toBe('delivery')
  expect(evalQuery().filter).toBe('stop')
  expect(evalQuery().window).toBe('24h')
  expect(requestsTo('decisions?limit=30&kind=stop&window=24h').length).toBeGreaterThan(0)
  expect(all('.dt-list .dt-ticket').length).toBeGreaterThan(0)
  expect(filterPills().map(element => element.textContent)).toEqual([
    zh['decisionFilter.work'], zh['decisionFilter.stop'], zh['decisionFilter.ignore'],
    zh['decisionFilter.unavailable'], zh['decisionFilter.all'], zh.lastDayOnly,
  ])
  expect(pill(zh['decisionFilter.stop']).getAttribute('aria-pressed')).toBe('true')
})

it('shows the Business Lead routing badge and the group-jump button on a DecisionLine', async () => {
  const originalFetch = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await originalFetch(input, init)
    if (new URL(String(input), 'http://localhost').pathname.endsWith('/decisions')) {
      // Consume the fixture Reply through its overridden text() so the pending counter stays balanced.
      const body = await response.text()
      const payload = JSON.parse(body) as { items: Record<string, unknown>[]; next_offset: number | null }
      payload.items = [{ ...payload.items[0]!, targetSuperagentName: 'Writer', targetSuperagentId: 'writer',
        routedTeamId: 'team1' }]
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return response
  }))
  at({ page: 'eval', query: { window: '24h' } })
  await mount()
  const row = all('.dt-list .dt-ticket')[0]!
  const badge = [...row.querySelectorAll('.dt-tag')].find(item => item.getAttribute('title') === 'writer')
  expect(badge?.textContent).toBe(zh.decisionRoutedTo.replace('{name}', 'Writer'))
  const jump = find(zh.decisionRoutedTeam)
  expect(jump.tagName).toBe('BUTTON')
  await click(jump)
  expect(storedRoute().route).toEqual({ page: 'team', id: 'team1' })
  expect(tab(zh['tab.team']).getAttribute('aria-selected')).toBe('true')
})

it('offers only active specialists in the rule routing dropdown and persists the chosen Business Lead', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'lead', name: 'Lead', role: 'specialist', sessionId: 'superagent-lead' },
    { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer' },
    { id: 'retired', name: 'Retired', role: 'specialist', sessionId: 'superagent-retired', disabled: { at: '2026-09-01T00:00:00Z', by: 'panel' } },
  ] }
  await mount()
  await click(tab(zh['tab.settings']))
  await click(find(zh['term.eval'], '.dt-settings-link'))
  await click(all('.dt-rule [data-disclosure-row]')[0]!)
  const select = field<HTMLSelectElement>(zh.ruleTargetSuperagent)
  expect([...select.options].map(option => [option.value, option.textContent])).toEqual([
    ['', zh.ruleTargetSuperagentNone], ['lead', 'Lead'], ['writer', 'Writer'],
  ])
  expect(select.value).toBe('')
  await type(select, 'writer')
  await click(zh.save)
  expect(server.settings.policy.rules[0]?.targetSuperagentId).toBe('writer')
  const saved = server.requests.find(request => request.path === 'settings/policy' && request.method === 'PUT')
  expect((saved?.body as { value: { rules: { targetSuperagentId?: string }[] } } | undefined)?.value.rules[0]?.targetSuperagentId)
    .toBe('writer')
})

it('shows an explicit unavailable option for a rule bound to a stale or disabled Business Lead', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'lead', name: 'Lead', role: 'specialist', sessionId: 'superagent-lead' },
    { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer' },
    { id: 'retired', name: 'Retired', role: 'specialist', sessionId: 'superagent-retired', disabled: { at: '2026-09-01T00:00:00Z', by: 'panel' } },
  ] }
  server.settings.policy.rules[0]!.targetSuperagentId = 'ghost'
  server.settings.policy.rules.push({ id: 'extra', name: 'Extra', enabled: true, instruction: 'Fix the footer.', targetSuperagentId: 'retired' })
  await mount()
  await click(tab(zh['tab.settings']))
  await click(find(zh['term.eval'], '.dt-settings-link'))
  const rows = all('.dt-rule [data-disclosure-row]')
  await click(rows[0]!)
  const stale = field<HTMLSelectElement>(zh.ruleTargetSuperagent)
  expect([...stale.options].map(option => [option.value, option.textContent])).toEqual([
    ['', zh.ruleTargetSuperagentNone], ['lead', 'Lead'], ['writer', 'Writer'],
    ['ghost', zh.ruleTargetSuperagentUnavailable.replace('{id}', 'ghost')],
  ])
  expect(stale.value).toBe('ghost')
  await click(all('.dt-rule [data-disclosure-row]')[1]!)
  const disabled = all('.dt-rule')[1]!.querySelector<HTMLSelectElement>('select.dt-select')!
  expect([...disabled.options].map(option => [option.value, option.textContent])).toEqual([
    ['', zh.ruleTargetSuperagentNone], ['lead', 'Lead'], ['writer', 'Writer'],
    ['retired', zh.ruleTargetSuperagentUnavailable.replace('{id}', 'retired')],
  ])
  expect(disabled.value).toBe('retired')
  await type(disabled, '')
  await click(zh.save)
  expect(server.settings.policy.rules[1]?.targetSuperagentId).toBeUndefined()
})

it('labels both tracks and all review filters in English', async () => {
  at({ page: 'eval', query: { track: 'delivery', window: '24h' } })
  await mount(en)
  const control = document.querySelector(`[role="tablist"][aria-label="${en.evalTrackLabel}"]`)
  expect(control).not.toBeNull()
  expect([...control!.querySelectorAll('[role="tab"]')].map(element => element.textContent))
    .toEqual([en['evalTrack.intake'], en['evalTrack.delivery']])
  expect(en['evalTrack.intake']).toBe('Intake decisions')
  expect(en['evalTrack.delivery']).toBe('Delivery reviews')
  expect(filterPills().slice(0, 4).map(element => element.textContent)).toEqual([
    en['reviewFilter.all'], en['reviewFilter.accepted'], en['reviewFilter.changes_requested'], en['reviewFilter.stopped'],
  ])
  expect(filterPills().slice(0, 4).map(element => element.textContent)).toEqual([
    'All', 'Accepted', 'Changes requested', 'Stopped',
  ])
})

it('renders every dual-track state without any validateDOMNesting warning', () => {
  expect(nestingWarnings).toEqual([])
})
