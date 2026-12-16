// @vitest-environment jsdom
// The Team management tab: room-backed organization metadata, roster, and closing a group.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { Roster } from '../src/client/roster.tsx'
import { all, click, field, mount, settle, tab, text, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

it('lists the team conversations with their kind and members', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  expect(text()).toContain('文案团队')
  expect(text()).toContain('群聊')
  expect(text()).toContain('Lead')
  expect(text()).toContain('Writer')
  expect(all('.dt-row.dt-link').length).toBe(1)
})

it('opens a team\'s organization metadata and closes the group', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  await click('文案团队')
  // The detail shows organization metadata only; conversation belongs to the room view.
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe('文案团队')
  // The team shows each member's project it is responsible for.
  expect(text()).toContain(zh.teamProjects)
  expect(text()).toContain('/Users/scott/projects/copy')
  // Closing records the lead's decision and returns to the list.
  await click(zh.teamClose)
  await type(field<HTMLTextAreaElement>(zh.teamCloseSummary), '定：文案已改完')
  await click(zh.confirm)
  expect(document.querySelector('.dt-page-title h2')).toBeNull()
  expect(text()).toContain('文案团队')
  expect(text()).toContain('已收口')
  const close = server.requests.find(request => request.method === 'POST' && request.path.includes('teams/team1/close'))
  expect(close?.body).toEqual({ summary: '定：文案已改完' })
})

it('refuses to close a team with no summary', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  await click('文案团队')
  await click(zh.teamClose)
  await click(zh.confirm)
  // The modal stays open and the request is not sent.
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  expect(server.requests.some(request => request.method === 'POST')).toBe(false)
})

it('shows Bob as the HR-orchestrator outside groups and opens his Session', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  const bob = document.querySelector('.dt-org-bob')
  expect(bob).not.toBeNull()
  expect(bob?.textContent).toContain(zh.bobName)
  expect(bob?.textContent).toContain(zh.bobRole)
  expect(bob?.textContent).toContain(zh.bobOutsideGroups)
  await click(bob!.querySelector('button') as HTMLElement)
  expect(server.opened).toContain('master')
})

it('creates a specialist resident with roleKind, ACP role, and triggers without slug id, shows wake action, and clears ACP role on edit', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'writer', name: 'Writer', role: 'specialist', layer: 'pm', roleKind: 'pm', sessionId: 'superagent-writer', acpRoleId: 'builder' },
  ] }
  await mount()
  await click(tab(zh['tab.team']))
  const writer = all('.dt-member-card').find(card => card.textContent?.includes('Writer'))!
  expect(writer.textContent).toContain('执行角色 builder')
  await click(zh.superagentCreate)
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).not.toContain(zh.superagentId)
  expect(dialog.textContent).not.toContain(zh.superagentCompanionRole)
  const fieldInput = (label: string) => {
    const labelled = [...dialog.querySelectorAll('label')].find(item => item.textContent === label)
    const input = labelled?.querySelector('input')
    if (!input) throw new Error(`No input ${label}`)
    return input
  }
  await type(fieldInput(zh.superagentName), 'Nova')
  await click(dialog.querySelector<HTMLButtonElement>('[data-resident-layer="specialist"]')!)
  const roleSelect = dialog.querySelector<HTMLSelectElement>(`select[aria-label="${zh.residentRoleKindLabel}"]`)!
  await type(roleSelect, 'companion')
  await click(dialog.querySelector<HTMLButtonElement>('[data-fill-companion-triggers="true"]')!)
  await type(fieldInput(zh.superagentAcpRole), 'reviewer')
  await click(zh.superagentSave)
  const created = server.requests.find(request => request.method === 'POST' && request.path === 'superagents')
  expect(created?.body).toMatchObject({
    name: 'Nova',
    layer: 'specialist',
    roleKind: 'companion',
    joinAllHands: false,
    acpRoleId: 'reviewer',
  })
  expect(created?.body).not.toHaveProperty('id')
  expect((created?.body as { triggers?: unknown[] }).triggers).toHaveLength(3)
  expect(text()).toContain('执行角色 reviewer')
  expect(text()).toContain(zh['residentRoleKind.companion'])
  const nova = all('.dt-member-card').find(card => card.textContent?.includes('Nova'))!
  const wakeBtn = nova.querySelector<HTMLButtonElement>('[data-resident-wake]')!
  expect(wakeBtn).not.toBeNull()
  await click(wakeBtn)
  expect(server.requests.some(request => request.method === 'POST' && request.path.endsWith('/trigger'))).toBe(true)
  const edit = [...nova.querySelectorAll('button')].find(button => button.textContent?.trim() === zh.superagentEdit)!
  await click(edit)
  const editor = document.querySelector('[role="dialog"]')!
  const editField = (label: string) => {
    const labelled = [...editor.querySelectorAll('label')].find(item => item.textContent === label)
    const input = labelled?.querySelector('input')
    if (!input) throw new Error(`No input ${label}`)
    return input
  }
  expect(editField(zh.superagentAcpRole).value).toBe('reviewer')
  await type(editField(zh.superagentAcpRole), '')
  await click(zh.superagentSave)
  const saved = server.requests.find(request => request.method === 'POST' && request.path.startsWith('superagents/session-new-'))
  expect(saved?.body).toMatchObject({ acpRoleId: null })
  expect(all('.dt-member-card').find(card => card.textContent?.includes('Nova'))!.textContent).not.toContain('执行角色 reviewer')
})

it('filters the human out of specialist cards and lets you edit a specialist or open its brief', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true, capabilities: ['general'] },
    { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer', capabilities: ['copy'], directory: '/Users/scott/projects/copy' },
  ] }
  await mount()
  await click(tab(zh['tab.team']))
  const cards = all('.dt-member-card')
  expect(cards).toHaveLength(2)
  expect(cards[0]!.textContent).toContain('Alice')
  expect(cards[0]!.textContent).toContain(zh.rosterBuiltin)
  expect(cards.some(card => card.textContent?.includes('You'))).toBe(false)
  // Edit Writer's persona via the card action.
  const writerCard = cards.find(card => card.textContent?.includes('Writer'))!
  const editBtn = [...writerCard.querySelectorAll('button')].find(btn => btn.textContent?.trim() === zh.superagentEdit)!
  await click(editBtn)
  const personaBox = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!
  await type(personaBox, 'Concise editorial voice')
  await click(zh.superagentSave)
  const saved = server.requests.find(request => request.method === 'POST' && request.path.includes('superagents/writer'))
  expect(saved?.body).toMatchObject({ name: 'Writer', persona: 'Concise editorial voice' })
  expect(text()).toContain('Concise editorial voice')
})

it('creates a new group with chosen specialists and owner', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  await click(zh.teamCreate)
  const dialog = document.querySelector('[role="dialog"]')!
  const nameInput = dialog.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!
  await type(nameInput, '前端改版组')
  await click(zh.confirm)
  const created = server.requests.find(request => request.method === 'POST' && request.path === 'teams')
  expect(created?.body).toMatchObject({ name: '前端改版组', kind: 'group', member_ids: ['lead', 'writer'], lead_id: 'lead' })
  expect(text()).toContain('前端改版组')
})

it('changes a group owner from the organization detail page', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  await click('文案团队')
  await click(zh.teamChangeOwner)
  const select = document.querySelector<HTMLSelectElement>('[role="dialog"] select')!
  await type(select, 'writer')
  await click(zh.confirm)
  const req = server.requests.find(request => request.method === 'POST' && request.path.includes('teams/team1/owner'))
  expect(req?.body).toEqual({ owner_id: 'writer' })
  expect(text()).toContain(zh.teamOwnerChanged)
})

it('marks all-hands as standing and hides the close action on its detail page', async () => {
  const allHands = {
    id: 'all-hands', name: 'All-hands', kind: 'group' as const,
    members: [
      { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
      { id: 'alice', name: 'Alice', role: 'specialist', sessionId: 'superagent-alice', builtin: true },
    ],
    leadId: 'alice', roomId: 'room-all-hands',
  }
  server.teams.teams.push(allHands)
  server.teamDetails['all-hands'] = { team: allHands }
  await mount()
  await click(tab(zh['tab.team']))
  expect(text()).toContain(zh.teamStanding)
  await click(zh.teamAllHands)
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe(zh.teamAllHands)
  expect(all('button').some(btn => btn.textContent?.trim() === zh.teamClose)).toBe(false)
})

it('keeps sidebar clean without duplicate direct-team section and renders specialist-only groups in observer mode', async () => {
  const observerGroup = {
    id: 'obs-sync', name: '内部讨论群', kind: 'group' as const,
    leadId: 'lead', roomId: 'room-obs-sync',
    observerOnly: true as const,
    members: [
      { id: 'lead', name: 'Lead', role: 'specialist', sessionId: 'superagent-lead' },
      { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer' },
    ],
  }
  server.teams.teams.push(observerGroup)
  server.teamDetails['obs-sync'] = { team: observerGroup }

  // The organization detail page carries metadata only; conversation lives in the room view.
  await mount()
  await click(tab(zh['tab.team']))
  const row = all('.dt-row.dt-link').find(node => node.textContent?.includes('内部讨论群'))!
  await click(row.querySelector<HTMLElement>('button.dt-open')!)
  expect(text()).toContain('内部讨论群')
  expect(text()).toContain(zh.teamInfo)
  expect(document.querySelector('.dt-chat-compose')).toBeNull()

  // Sidebar Roster lists Specialists + Groups cleanly (no duplicate 2-person direct section).
  const opened: string[] = []
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)} openSession={async () => {}}>
        <Roster wide openGroup={id => { opened.push(id) }} />
      </PanelProvider>)
    })
    await settle()
    const content = host.textContent ?? ''
    expect(content).toContain(zh.rosterGroups)
    expect(content).toContain('内部讨论群')
    const groupBtn = [...host.querySelectorAll('button')].find(btn => btn.textContent?.includes('内部讨论群'))!
    await act(async () => { groupBtn.click() })
    expect(opened).toEqual(['obs-sync'])
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})

it('confirms before disabling a specialist and keeps the danger action visually separate from editing', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer', persona: 'A long persona that needs a tooltip when clamped' },
  ] }
  await mount()
  await click(tab(zh['tab.team']))
  const card = () => all('.dt-member-card').find(item => item.textContent?.includes('Writer'))!
  expect(card().querySelector('.dt-member-persona')?.getAttribute('title'))
    .toBe('A long persona that needs a tooltip when clamped')
  const danger = card().querySelector('.dt-member-danger')!
  expect(danger.textContent?.trim()).toBe(zh.superagentDisable)
  await click(danger.querySelector('button')!)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(zh.superagentDisableConfirm)
  expect(server.requests.some(request => request.path === 'superagents/writer')).toBe(false)
  await click(zh.cancel)
  expect(server.requests.some(request => request.path === 'superagents/writer')).toBe(false)
  await click(card().querySelector('.dt-member-danger button')!)
  await click(zh.confirm)
  expect(server.requests.find(request => request.path === 'superagents/writer' && request.method === 'POST')?.body)
    .toEqual({ disabled: true })
  expect(card().textContent).toContain(zh.superagentEnable)
  expect(card().querySelector('.dt-member-danger')).toBeNull()
})
