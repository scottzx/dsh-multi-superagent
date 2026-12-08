// @vitest-environment jsdom
// The Team tab: the list of team conversations, one team's tasks and messages, and closing a round.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { Roster } from '../src/client/roster.tsx'
import { all, click, field, mount, settle, tab, text, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

it('lists the team conversations with their kind, members and task counts', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  expect(text()).toContain('文案团队')
  expect(text()).toContain('群聊')
  expect(text()).toContain('Lead')
  expect(text()).toContain('Writer')
  // proposed + waiting + working is the count of work not yet done.
  expect(text()).toContain('任务')
  expect(all('.dt-row.dt-link').length).toBe(1)
})

it('opens a team to its tasks and messages and closes the round', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  await click('文案团队')
  // The detail shows the team, its tasks with their states, and its messages.
  expect(document.querySelector('.dt-page-title h2')?.textContent).toBe('文案团队')
  expect(text()).toContain('改文案')
  expect(text()).toContain('审阅')
  expect(text()).toContain('执行中')
  expect(text()).toContain('等待')
  expect(text()).toContain('分一下工')
  expect(text()).toContain('已开工')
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

it('speaks in the group with a mention picked from the list, and never from the text', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  await click('文案团队')
  // A person's line is a bubble in the chat; the composer is the way in.
  expect(document.querySelector('.dt-chat')).not.toBeNull()
  // Typing @ in the text is not a mention: only the picker adds one.
  await type(field<HTMLTextAreaElement>(zh.chatMessage), '@Writer 请看一下')
  expect(document.querySelectorAll('.dt-chat-at-chip').length).toBe(0)
  await click('@')
  expect(document.querySelector('.dt-chat-picker')).not.toBeNull()
  // The person is never a candidate: it is already in the conversation.
  const picker = [...document.querySelectorAll('.dt-chat-picker-row')].map(row => row.textContent ?? '')
  expect(picker.some(label => label.includes('Writer'))).toBe(true)
  await click(document.querySelectorAll('.dt-chat-picker-row')[0] as HTMLElement)
  expect(document.querySelectorAll('.dt-chat-at-chip').length).toBe(1)
  await click(zh.chatSend)
  const sent = server.requests.find(request => request.method === 'POST' && request.path.includes('teams/team1/message'))
  expect(sent?.body).toMatchObject({ text: '@Writer 请看一下', at: ['lead'] })
})

it('shows what each superagent is doing, including the mentions waiting for it', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  await click('文案团队')
  const statuses = [...document.querySelectorAll('.dt-chat-status')].map(node => node.textContent ?? '')
  expect(statuses).toContain('空闲')
  expect(statuses).toContain('执行中')
  expect(statuses.some(label => label.includes('排队'))).toBe(true)
})

it('opens a superagent\'s profile, shows its AGENTS.md and skills, and saves the brief', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  await click('文案团队')
  // The status strip is the way in: clicking a member opens its profile.
  const member = [...document.querySelectorAll('.dt-chat-status-button')].find(node => node.textContent?.includes('Writer'))
  expect(member).toBeDefined()
  await click(member as HTMLElement)
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
  const box = field<HTMLTextAreaElement>(zh.profileAgentsMd)
  expect(box.value).toContain('Writer')
  await type(box, '# Writer\n\nYou keep the house voice.')
  await click(zh.profileSave)
  const saved = server.requests.find(request => request.method === 'PUT' && request.path.includes('superagents/writer/agents-md'))
  expect(saved?.body).toMatchObject({ content: '# Writer\n\nYou keep the house voice.', baseMtime: 1 })
})

it('shows a conflict when AGENTS.md changed while it was being edited', async () => {
  await mount()
  await click(tab(zh['tab.team']))
  await click('文案团队')
  const member = [...document.querySelectorAll('.dt-chat-status-button')].find(node => node.textContent?.includes('Writer'))
  await click(member as HTMLElement)
  // Someone else saved first: the version the editor holds is no longer the file on disk.
  const mtime = server.profiles.writer?.agentsMd?.mtime ?? 1
  server.profiles.writer = { id: 'writer', name: 'Writer', directory: '/state/superagents/writer', skills: [],
    agentsMd: { path: '/state/superagents/writer/AGENTS.md', content: '# Writer\n\nChanged elsewhere.', mtime: mtime + 1 } }
  await type(field<HTMLTextAreaElement>(zh.profileAgentsMd), 'mine')
  await click(zh.profileSave)
  await new Promise(resolve => setTimeout(resolve, 0))
  // The save is refused rather than overwriting; the editor keeps the person's text.
  expect(field<HTMLTextAreaElement>(zh.profileAgentsMd).value).toBe('mine')
  expect(document.querySelector('[role="dialog"]')).not.toBeNull()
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

it('creates a specialist with ACP and companion roles, shows them, and clears them on edit', async () => {
  server.superagents = { superagents: [
    { id: 'me', name: 'You', role: 'human', sessionId: 'superagent-me' },
    { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer', acpRoleId: 'builder', companionRoleId: 'norms' },
  ] }
  await mount()
  await click(tab(zh['tab.team']))
  const writer = all('.dt-member-card').find(card => card.textContent?.includes('Writer'))!
  expect(writer.textContent).toContain('执行角色 builder')
  expect(writer.textContent).toContain('只读参谋 norms')
  await click(zh.superagentCreate)
  const dialog = document.querySelector('[role="dialog"]')!
  const field = (label: string) => {
    const labelled = [...dialog.querySelectorAll('label')].find(item => item.textContent === label)
    const input = labelled?.querySelector('input')
    if (!input) throw new Error(`No input ${label}`)
    return input
  }
  await type(field(zh.superagentId), 'nova')
  await type(field(zh.superagentName), 'Nova')
  await type(field(zh.superagentAcpRole), 'reviewer')
  await type(field(zh.superagentCompanionRole), 'coach')
  await click(zh.superagentSave)
  const created = server.requests.find(request => request.method === 'POST' && request.path === 'superagents')
  expect(created?.body).toEqual({ id: 'nova', name: 'Nova', acpRoleId: 'reviewer', companionRoleId: 'coach' })
  expect(text()).toContain('执行角色 reviewer')
  expect(text()).toContain('只读参谋 coach')
  const nova = all('.dt-member-card').find(card => card.textContent?.includes('Nova'))!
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
  expect(editField(zh.superagentCompanionRole).value).toBe('coach')
  await type(editField(zh.superagentAcpRole), '')
  await type(editField(zh.superagentCompanionRole), 'notes')
  await click(zh.superagentSave)
  const saved = server.requests.find(request => request.method === 'POST' && request.path === 'superagents/nova')
  expect(saved?.body).toMatchObject({ acpRoleId: null, companionRoleId: 'notes' })
  expect(text()).toContain('只读参谋 notes')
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

it('changes a group owner from the detail page and renders Bob handoff notices distinctly', async () => {
  server.teamDetails.team1!.messages.push({
    id: 'm3', from: 'bob', fromName: 'Bob', text: 'Bob 转交了新需求：改版首页', at: '2026-09-23T00:05:00Z', kind: 'notice',
  })
  await mount()
  await click(tab(zh['tab.team']))
  await click('文案团队')
  expect(document.querySelector('.dt-chat-notice-bob')?.textContent).toContain(zh.bobHandoffLabel)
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
    leadId: 'alice',
    counts: { proposed: 0, waiting: 0, working: 0, done: 0, failed: 0 },
  }
  server.teams.teams.push(allHands)
  server.teamDetails['all-hands'] = { team: allHands, tasks: [], messages: [], statuses: [], pendingRequests: [] }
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
    leadId: 'lead',
    observerOnly: true as const,
    members: [
      { id: 'lead', name: 'Lead', role: 'specialist', sessionId: 'superagent-lead' },
      { id: 'writer', name: 'Writer', role: 'specialist', sessionId: 'superagent-writer' },
    ],
    counts: { proposed: 0, waiting: 0, working: 0, done: 0, failed: 0 },
  }
  server.teams.teams.push(observerGroup)
  server.teamDetails['obs-sync'] = {
    team: observerGroup,
    tasks: [],
    messages: [{ id: 'm-obs', from: 'lead', fromName: 'Lead', text: '仅智能体内部同步', at: '2026-09-23T00:10:00Z', kind: 'discussion', mentions: ['writer'] }],
    statuses: [{ id: 'lead', state: 'idle', queued: 0 }, { id: 'writer', state: 'idle', queued: 0 }],
    pendingRequests: [],
  }

  // Team detail page renders specialist-only group in read-only observer mode without composer.
  await mount()
  await click(tab(zh['tab.team']))
  const row = all('.dt-row.dt-link').find(node => node.textContent?.includes('内部讨论群'))!
  await click(row.querySelector<HTMLElement>('button.dt-open')!)
  expect(text()).toContain('仅智能体内部同步')
  expect(text()).toContain(zh.groupObserverNotice)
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
