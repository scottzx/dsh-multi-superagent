/** Session tool registration, role-scoped resource reads, and routing/settings tool contracts. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TICKET_STATES } from '../src/app/cards.ts'
import { builtInBase, builtInParts, defaultPrompts } from '../src/app/prompts.ts'
import { readResource } from '../src/app/resources.ts'
import { losslessJson } from '../src/infra/json.ts'
import { UserError } from '../src/core/index.ts'
import { KV } from '../src/kv.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { IM_WORDS, NOTE_WORDS } from '../src/infra/text.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'
import { superagentSessionId } from '../src/executor/superagent.ts'

let h: Host
beforeEach(async () => { h = await startRuntime() })
afterEach(async () => { await h.stop() })
const words = (count: number) => Array.from({ length: count }, () => 'word').join(' ')
const read = (resource: string, page: { offset?: number; limit?: number } = {}) =>
  h.runTool(h.runtime.businessSessionId(), 'orchestrator_read', { resource, ...page })

/**
 * Whether a value survives a JSON round trip without loss, which is what DSH requires of a tool's output: a key that
 * holds `undefined`, a number JSON cannot carry, or a value that is not a plain record breaks it.
 */
function lossless(value: unknown, path = 'value'): string | undefined {
  if (value === null) return undefined
  if (typeof value === 'string' || typeof value === 'boolean') return undefined
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? undefined : `${path} is not a finite number`
  if (typeof value !== 'object') return `${path} is ${typeof value}`
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const problem = lossless(item, `${path}[${index}]`)
      if (problem) return problem
    }
    return undefined
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return `${path} is not a plain record`
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (item === undefined) return `${path}.${key} is undefined`
    const problem = lossless(item, `${path}.${key}`)
    if (problem) return problem
  }
  return undefined
}

it('reads the lists, a ticket, a decision, the settings, the prompts and the models as resources', async () => {
  const { ticket, trigger } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.acceptedTicket(feishu('2', '@bot 再修一个'))
  const tickets = await read('tickets', { limit: 1 })
  expect(tickets).toEqual({ items: [expect.objectContaining({ ticket_id: expect.any(String), state: 'working' })], next_offset: 1 })
  expect(await read('tickets', { offset: 1 })).toMatchObject({ items: [expect.objectContaining({ ticket_id: ticket.id })], next_offset: null })
  const triggers = await read('triggers') as { items: { trigger_id: string }[] }
  expect(triggers.items.map(item => item.trigger_id)).toEqual([expect.any(String), trigger.id])
  expect(await read('threads')).toMatchObject({ items: expect.arrayContaining([expect.objectContaining({ tickets: [ticket.id] })]) })
  const decisions = await read('decisions') as { items: { decision_id: string; read: string }[] }
  const accepted = expect.objectContaining({ kind: 'accept', ticket_id: ticket.id, trigger_ids: [trigger.id], read: expect.stringMatching(/^decision\//) })
  expect(decisions.items).toContainEqual(accepted)
  expect(await read(decisions.items.at(-1)!.read)).toMatchObject({ kind: 'accept', ticket_id: ticket.id, mandate: { strength: 'explicit' } })
  const details = await read(`ticket/${ticket.id}`) as { directory?: string }
  expect(details).toMatchObject({ ticket_id: ticket.id, state: 'working', trigger_id: trigger.id,
    assignments: { items: [expect.objectContaining({ state: 'running' })] }, assignment: `ticket/${ticket.id}/assignment` })
  // The work runs remotely: no local execution directory is recorded for the ticket.
  expect(details.directory).toBeUndefined()
  // The settings name each block's revision and hold the small blocks; a block reads whole by the name a save takes.
  const settings = await read('settings')
  expect(settings).toMatchObject({ eval: { value: { mode: 'auto' } }, policy: { revision: expect.any(Number), allowed: { feishu: 1, github: 1 }, read: 'settings/policy' },
    pause: { value: { paused: false } }, sources: expect.arrayContaining([expect.objectContaining({ id: 'github', read: 'settings/source:github' })]) })
  expect(JSON.stringify(settings)).not.toContain('ou_alice')
  for (const block of ['policy', 'eval', 'executor', 'pause', 'source:github']) {
    const page = await read(`settings/${block}`) as { text: string }
    expect(JSON.parse(page.text)).toEqual({ block, revision: h.runtime.store.blockRevision(block as 'policy'), value: h.runtime.settings.block(block).value })
  }
  expect(JSON.parse((await read('settings/policy') as { text: string }).text).value.sources.feishu.allowed).toEqual([{ id: 'ou_alice', name: 'Alice' }])
  await expect(read('settings/source:retired')).rejects.toThrow('Unknown settings block')
  const skills = { built_in: ['dsh-superagent-feishu', 'dsh-superagent-github'], team: [] }
  expect(await read('prompts')).toMatchObject({ revision: 0, read: 'prompts/0', skills, items: [expect.objectContaining({ revision: 0 })], next_offset: null })
  const models = [{ id: 'm1', name: 'One' }, { id: 'm2', name: 'Two' }]
  h.ctx.reflect.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'p', model: 'm1' }) })
  Object.assign(h.ctx.llm, {
    listProviders: vi.fn(() => [{ id: 'p', name: 'Provider' }]),
    listModels: vi.fn(async (provider: string) => provider === 'p' ? models.map(model => ({ provider, ...model })) : []),
    resolveModelInfo: vi.fn(async (provider: string, model: string) => ({ provider, id: model, name: model })),
  })
  expect(await read('models')).toMatchObject({ default: { provider: 'p', model: 'm1' }, providers: [{ id: 'p', count: 2, read: 'models/p' }], roles: expect.any(Object) })
  expect(await read('models/p', { limit: 1 })).toEqual({ items: [models[0]], next_offset: 1 })
  await expect(read('ticket')).rejects.toThrow('Unknown context resource')
  // A list page holds at most 50 items, the prompt history too.
  const config = h.runtime.prompts.current().config
  for (let revision = 0; revision < 51; revision++) h.runtime.prompts.save({ ...config, scope: `Scope ${revision}.` }, revision, 'panel')
  expect(await read('prompts', { limit: 8000 })).toMatchObject({ items: expect.objectContaining({ length: 50 }), next_offset: 50 })
})

it('reads the superagent roster and the teams, so a reader knows the Session and the room to address', async () => {
  const pm = h.runtime.engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
  // A PM promoted from an ordinary Session keeps that Session's id; the roster names the address it answers on.
  h.runtime.store.team.superagents.save({ ...pm, sessionId: 'session-9f1c' })
  // A person is a routing identity, not a Session: it has no address to write to.
  h.runtime.store.team.superagents.save({ id: 'person', name: 'Person', role: 'human', createdAt: '' })
  const allHands = h.runtime.store.team.teams.get('all-hands')!
  h.runtime.store.team.teams.save({ ...allHands, roomId: 'room-all-hands' })
  h.runtime.store.team.teams.save({ id: 'group-1', name: 'Business', kind: 'group', leadId: 'pm',
    memberIds: ['alice', 'pm'], roomId: 'room-group-1', createdAt: '' })
  const roster = await read('superagents') as { items: Record<string, unknown>[] }
  expect(roster.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'alice', name: 'Alice', role: 'specialist', layer: 'pm', level: 0, sessionId: 'superagent-alice' }),
    expect.objectContaining({ id: 'pm', name: 'PM', sessionId: 'session-9f1c' }),
  ]))
  const person = roster.items.find(item => item.id === 'person')
  expect(person).toMatchObject({ id: 'person', name: 'Person', role: 'human' })
  expect(person).not.toHaveProperty('sessionId')
  expect(person).not.toHaveProperty('layer')
  const teams = await read('teams') as { items: Record<string, unknown>[] }
  expect(teams.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'all-hands', kind: 'group', roomId: 'room-all-hands' }),
    expect.objectContaining({ id: 'group-1', name: 'Business', kind: 'group', leadId: 'pm', memberIds: ['alice', 'pm'], roomId: 'room-group-1' }),
  ]))
})

it('refuses a worker the roster and the teams, which belong to the main Session', async () => {
  const host = { ...h.runtime.resources, sessions: h.runtime.sessions, settings: h.runtime.settings }
  await expect(readResource(host, 'superagents', 0, undefined, 'ticket-1')).rejects.toThrow(/main Session/)
  await expect(readResource(host, 'teams', 0, undefined, 'ticket-1')).rejects.toThrow(/main Session/)
})

it('answers a ticket and a paginated list with lossless JSON, so DSH accepts the value the tool returns', async () => {
  const { ticket, trigger } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const details = await read(`ticket/${ticket.id}`) as Record<string, unknown>
  // A ticket without a local execution has no directory: the key is gone, not present with an undefined value.
  expect(details).not.toHaveProperty('directory')
  for (const page of [details, await read('tickets'), await read('triggers'), await read(`trigger/${trigger.id}`), await read('teams')]) {
    expect(lossless(page), JSON.stringify(page).slice(0, 200)).toBeUndefined()
  }
})

it('cleans a value into lossless JSON, dropping what JSON cannot carry', () => {
  expect(losslessJson({ a: 1, b: undefined, c: { d: undefined, e: 'x' }, f: [1, undefined], g: Number.NaN, h: new Date('2026-01-01T00:00:00Z') }))
    .toEqual({ a: 1, c: { e: 'x' }, f: [1, null], g: null, h: '2026-01-01T00:00:00.000Z' })
})

it('cuts a cycle, an invalid Date, a sparse array and a prototype key out of a value', () => {
  const cycle: Record<string, unknown> = { name: 'root' }
  cycle.self = cycle
  const sparse = [1, , 3]
  const proto = JSON.parse('{"__proto__": {"polluted": true}, "keep": 1}') as Record<string, unknown>
  const clean = losslessJson({ cycle, sparse, proto, invalid: new Date(Number.NaN), negativeZero: -0,
    infinite: Number.POSITIVE_INFINITY, big: 10n }) as Record<string, unknown>
  expect(clean.cycle).toEqual({ name: 'root', self: null })
  expect(clean.sparse).toEqual([1, null, 3])
  expect(Object.getPrototypeOf(clean.proto)).toBe(Object.prototype)
  expect(Object.getOwnPropertyDescriptor(clean.proto, '__proto__')?.value).toEqual({ polluted: true })
  expect((clean.proto as Record<string, unknown>).polluted).toBeUndefined()
  expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  expect(clean.invalid).toBeNull()
  expect(clean.negativeZero).toBe(0)
  expect(clean.infinite).toBeNull()
  expect(clean.big).toBe('10')
})

it('lists in prompts the built-in parts whose text changed since the team overrode them, and the built-in parts in prompts/defaults', async () => {
  const read = (resource: string, offset = 0) => h.runTool(h.runtime.businessSessionId(), 'orchestrator_read', { resource, offset, limit: 8000 })
  expect(await read('prompts')).not.toHaveProperty('default_changed')
  // An override edited from the built-in text of an earlier version.
  h.runtime.prompts.save({ ...defaultPrompts(), overrides: { 'runtime/dispatch': { text: '## dispatch\nOurs.', base: 'earlier' } } }, 0, 'panel')
  expect(await read('prompts')).toMatchObject({ default_changed: ['runtime/dispatch'] })
  // A text page at a time, which the whole text joins.
  let text = '', offset: number | null = 0
  while (offset !== null) {
    const page = await read('prompts/defaults', offset) as { text: string; next_offset: number | null }
    text += page.text; offset = page.next_offset
  }
  const defaults = JSON.parse(text) as { parts: Record<string, string> }
  expect(defaults.parts).toEqual(Object.fromEntries(Object.entries(builtInParts()).map(([key, part]) => [key, part.text])))
})

it('saves with the prompt save tool an override without its base, refuses a part no version has, and drops a removed one read back', async () => {
  const save = (overrides: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_prompts_save',
    { config: { ...defaultPrompts(), overrides }, baseRevision: h.runtime.prompts.current().revision })
  await expect(save({ constructor: { text: 'x' } })).rejects.toThrow(new UserError('unknownPromptPart', { part: 'constructor' }))
  await save({ 'runtime/dispatch': { text: '## dispatch\nOurs.' } })
  const dispatch = { text: '## dispatch\nOurs.', base: builtInBase(builtInParts()['runtime/dispatch'].text) }
  expect(h.runtime.prompts.current().config.overrides).toEqual({ 'runtime/dispatch': dispatch })
  // The saved version overrides a part this version no longer has: saving back the configuration as read drops it.
  const { revision } = h.runtime.prompts.current(), read = { ...defaultPrompts(), overrides: { 'runtime/dispatch': dispatch,
    'runtime/retired': { text: 'Old.', base: 'b' } } }
  h.runtime.store.set(KV.prompts.version(revision + 1), { revision: revision + 1, previousRevision: revision, savedAt: '', source: 'panel', config: read })
  h.runtime.store.set(KV.prompts.revision, revision + 1)
  await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config: read, baseRevision: revision + 1 })
  expect(h.runtime.prompts.current().config.overrides).toEqual({ 'runtime/dispatch': dispatch })
  // The tool describes the overrides once, in its schema.
  const tool = h.tools.get(h.runtime.masterId)!.get('orchestrator_prompts_save') as unknown as { description: string }
  expect(tool.description).not.toContain('overrides')
})

it('answers every routing tool in one shape: the decision it recorded, why, and the ticket card', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const card = expect.objectContaining({ ticket_id: ticket.id })
  const run = (name: string, args: unknown) => h.runTool(h.runtime.businessSessionId(), name, args)
  const route = async (item: Record<string, unknown>) => ((await run('orchestrator_route', { decisions: [item] })).results as unknown[])[0]
  const other = feishu('3', '@bot 顺便看看这个')
  h.runtime.receive(other); await h.runtime.idle()
  expect(await route({ kind: 'attach', ticket_id: ticket.id, trigger_id: other.id })).toEqual({ trigger_id: other.id, kind: 'attach',
    reason: expect.any(String), ticket: card })
  const status = await run('orchestrator_ticket_request_status', { ticket_id: ticket.id })
  expect(status).toEqual({ reason: 'The worker is not waiting; nothing was sent', ticket: card })
  const chatter = feishu('4', '@bot 谢谢')
  h.runtime.receive(chatter); await h.runtime.idle()
  expect(await route({ kind: 'ignore', trigger_id: chatter.id, reason: 'thanks' })).toEqual({ trigger_id: chatter.id, kind: 'ignore', decision: 'ignore',
    reason: 'thanks' })
  // A stop needs the person's stop message, which the gate judges; the ticket keeps the reason given.
  await expect(run('orchestrator_route', { decisions: [{ kind: 'stop', ticket_id: ticket.id, reason: 'Not needed after all' }] })).rejects.toThrow()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  const request = feishu('5', '@bot 不用修了')
  h.runtime.receive(request); await h.runtime.idle()
  const stopped = await route({ kind: 'stop', ticket_id: ticket.id, trigger_id: request.id, reason: 'Not needed after all' }) as { ticket: { state: string } }
  const ended = expect.objectContaining({ by: 'human', reason: 'Not needed after all' })
  expect(stopped).toEqual({ trigger_id: request.id, kind: 'stop', decision: 'stop', reason: 'Not needed after all',
    ticket: expect.objectContaining({ ticket_id: ticket.id, state: 'stopped', ended }) })
  expect(TICKET_STATES).toContain(stopped.ticket.state)
  // A failed remote job makes its own ticket retryable; the retry answers with that ticket's card.
  const again = await h.acceptedTicket(feishu('6', '@bot 再修一个'))
  h.a2a.fail(undefined, 'The build broke.')
  await h.runtime.executor.pollOnce(); await h.runtime.idle()
  expect(await run('orchestrator_ticket_retry', { ticket_id: again.ticket.id }))
    .toEqual({ reason: 'Started a new assignment', ticket: expect.objectContaining({ ticket_id: again.ticket.id }) })
})

it('routes several triggers in one call, in order, and answers a refused or failed item without undoing the others', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const thanks = feishu('2', '@bot 谢谢'), request = feishu('3', '@bot 另一个问题'), other = feishu('4', '@bot 顺便看看这个'), more = feishu('6', '@bot 还有这个')
  for (const trigger of [thanks, request, other, more]) h.runtime.receive(trigger)
  await h.runtime.idle()
  // One attach fails unexpectedly, as a busy database would.
  const attach = h.runtime.engine.attach.bind(h.runtime.engine)
  vi.spyOn(h.runtime.engine, 'attach').mockImplementation((ticketId, triggerId, note) => {
    if (triggerId === more.id) throw new Error('database is locked')
    return attach(ticketId, triggerId, note)
  })
  const { results } = await h.runTool(h.runtime.businessSessionId(), 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' },
    // A stop without its ticket is refused, alone.
    { kind: 'stop', trigger_id: request.id },
    { kind: 'accept', trigger_id: request.id, title: 'Other', worktree_name: 'fix-other', acknowledgement: '收到。' },
    { kind: 'attach', trigger_id: other.id, ticket_id: 'no-such-ticket' },
    { kind: 'attach', trigger_id: more.id, ticket_id: ticket.id },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: thanks.id, kind: 'ignore', decision: 'ignore', reason: 'Thanks only.' },
    { trigger_id: request.id, kind: 'stop', refused: 'stop needs ticket_id' },
    expect.objectContaining({ trigger_id: request.id, kind: 'accept', decision: 'accept', ticket: expect.objectContaining({ title: 'Other' }) }),
    { trigger_id: other.id, kind: 'attach', refused: 'Unknown ticket' },
    // An unexpected failure recorded nothing, which the item may be sent again for.
    { trigger_id: more.id, kind: 'attach', refused: 'Not recorded: database is locked; retry this item' },
  ])
  expect(h.runtime.store.tickets.list()).toHaveLength(2)
})

it('refuses alone an item that lacks a field its kind needs or breaks a field\'s limit, naming the field, and ignores unused fields', async () => {
  const triggers = ['2', '3', '4', '5', '6'].map(id => feishu(id, `@bot 请求 ${id}`))
  for (const trigger of triggers) h.runtime.receive(trigger)
  await h.runtime.idle()
  const [a, b, c, d, e] = triggers.map(trigger => trigger.id) as [string, string, string, string, string]
  const accept = { kind: 'accept', title: 'Fix', acknowledgement: '收到。' }
  const { results } = await h.runTool(h.runtime.businessSessionId(), 'orchestrator_route', { decisions: [
    { ...accept, trigger_id: a },
    { ...accept, trigger_id: b, worktree_name: 'one-two-three-four-five' },
    { ...accept, trigger_id: c, worktree_name: 'fix-c', note: words(NOTE_WORDS + 1) },
    { ...accept, trigger_id: d, worktree_name: 'fix-d', title: '' },
    // Fields of another kind, null or not, are left unread.
    { kind: 'ignore', trigger_id: e, reason: 'chat', ticket_id: null, title: null, note: null },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: a, kind: 'accept', refused: 'accept needs worktree_name' },
    { trigger_id: b, kind: 'accept', refused: expect.stringMatching(/^worktree_name: /) },
    { trigger_id: c, kind: 'accept', refused: expect.stringMatching(new RegExp(`^note: .*${NOTE_WORDS} words`)) },
    { trigger_id: d, kind: 'accept', refused: 'accept needs title' },
    { trigger_id: e, kind: 'ignore', decision: 'ignore', reason: 'chat' },
  ])
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('decides a candidate\'s batch with its card\'s trigger: a second accept keeps the first, and no other decision contradicts it', async () => {
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('1', '@bot 首页的标题'), second = feishu('2', '@bot 改成“浏览网页”', { root_id: 'om_1' })
  h.runtime.receive(first); h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const accept = { kind: 'accept', worktree_name: 'retitle', acknowledgement: '收到。' }
  const { results } = await h.runTool(h.runtime.businessSessionId(), 'orchestrator_route', { decisions: [
    { ...accept, trigger_id: first.id, title: 'Retitle' },
    { ...accept, trigger_id: second.id, title: 'Another title' },
    { kind: 'ignore', trigger_id: second.id, reason: 'chat' },
  ] }) as { results: { ticket?: { ticket_id: string } }[] }
  const ticketId = results[0]!.ticket!.ticket_id
  expect(results).toEqual([
    expect.objectContaining({ trigger_id: first.id, decision: 'accept' }),
    expect.objectContaining({ trigger_id: second.id, decision: 'accept', reason: `Already accepted as ${ticketId}; title and acknowledgement unchanged` }),
    { trigger_id: second.id, kind: 'ignore', refused: `Decided in this call with ${first.id}, whose Decision took its batch` },
  ])
  expect(h.runtime.store.tickets.get(ticketId)!.title).toBe('Retitle')
})

it('states each routing field\'s limit in its description, which the schema leaves to the item\'s check', () => {
  type Schema = { parameters: { properties: { decisions: { items: { properties: Record<string, { description?: string }> } } } } }
  const fields = (h.tools.get(h.runtime.businessSessionId())!.get('orchestrator_route') as unknown as Schema).parameters.properties.decisions.items.properties
  const limits: Record<string, string[]> = { title: ['200 characters'], worktree_name: ['kebab-case', '32 characters'],
    acknowledgement: [`${IM_WORDS} words`], note: [`${NOTE_WORDS} words`, 'Never add implementation instructions'], reason: ['500 characters'] }
  for (const [field, phrases] of Object.entries(limits)) for (const phrase of phrases) expect(fields[field]!.description, field).toContain(phrase)
})

it('stops one follow-up for each ticket it reached, in one call', async () => {
  const one = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const two = await h.acceptedTicket(feishu('3', '@bot 另一件事'))
  // The second ticket follows the first's thread too, so a person's stop there reaches both.
  h.runtime.engine.bindThread(two.ticket.id, { source: 'feishu', id: `${CHAT}:om_1` }, false)
  const stop = feishu('7', '都先停一下', { mentions: [], root_id: 'om_1' })
  h.runtime.receive(stop); await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.businessSessionId(), 'orchestrator_route', { decisions: [
    { kind: 'stop', trigger_id: stop.id, ticket_id: one.ticket.id }, { kind: 'stop', trigger_id: stop.id, ticket_id: two.ticket.id }] }) as
    { results: Record<string, unknown>[] }
  expect(results.map(result => result.decision)).toEqual(['stop', 'stop'])
  expect([one, two].map(item => h.runtime.store.tickets.get(item.ticket.id)!.ended?.outcome)).toEqual(['stopped', 'stopped'])
})

it('ignores a proactive candidate from its card beside other decisions, marked so, and leaves accepting one to an assessment', async () => {
  const chat = feishu('2', '中午吃什么', { mentions: [] }), thanks = feishu('3', '@bot 谢谢'), proposal = feishu('4', '把标题改短一点', { mentions: [] })
  for (const trigger of [chat, thanks, proposal]) h.runtime.receive(trigger)
  await h.runtime.pump(); await h.runtime.idle()
  const { results } = await h.runTool(h.runtime.businessSessionId(), 'orchestrator_route', { decisions: [
    { kind: 'ignore', trigger_id: chat.id, reason: 'Lunch chat.' },
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' },
    { kind: 'accept', trigger_id: proposal.id, title: 'Shorter title', worktree_name: 'short-title', acknowledgement: '收到。' },
  ] }) as { results: Record<string, unknown>[] }
  expect(results).toEqual([
    { trigger_id: chat.id, kind: 'ignore', decision: 'ignore', reason: 'Ignored from its card, without a rule assessment; Lunch chat.' },
    { trigger_id: thanks.id, kind: 'ignore', decision: 'ignore', reason: 'Thanks only.' },
    { trigger_id: proposal.id, kind: 'accept', refused: expect.stringContaining('assess proactive candidates with orchestrator_eval') },
  ])
})

it('returns where a reply stands: sent, or dropped when its conversation can no longer receive it', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // The remote job's accepted result is the ready report a result reply answers.
  await h.complete()
  const reply = (text: string) => h.runTool(h.runtime.businessSessionId(), 'orchestrator_reply', { ticket_id: ticket.id, purpose: 'result', text })
  expect(await reply('修好了。')).toEqual({ status: 'sent' })
  vi.mocked(Commands.prototype.lark).mockRejectedValue(new CliError('the message was withdrawn', 230011))
  expect(await reply('修好了，请看 PR。')).toEqual({ status: 'dropped' })
})

it('checks an acknowledgement against the IM word limit, not a character count', async () => {
  const trigger = feishu('1', '@bot 修一下回归')
  h.runtime.receive(trigger); await h.runtime.idle()
  const accept = (acknowledgement: string) => h.route({ kind: 'accept', trigger_id: trigger.id, title: 'Fix', worktree_name: 'fix-regression', acknowledgement })
  await expect(accept(words(IM_WORDS + 1))).rejects.toThrow(`at most ${IM_WORDS} words`)
  expect(await accept(words(IM_WORDS))).toMatchObject({ decision: 'accept', ticket: { title: 'Fix' } })
})

it('saves a settings block by name, a Source\'s block with the Source\'s id', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save', args)
  const github = { config: h.runtime.store.settings().sources.github!.config, revision: h.runtime.store.blockRevision('source:github') }
  const off = { enabled: false, config: github.config }
  await expect(save({ block: 'source', value: off, revision: github.revision })).rejects.toThrow('source names the Source')
  await expect(save({ block: 'source:github', value: off, revision: github.revision })).rejects.toThrow()
  expect(await save({ block: 'source', source: 'github', value: off, revision: github.revision })).toMatchObject({ saved: true })
  expect(h.runtime.store.settings().sources.github?.enabled).toBe(false)
  expect(await save({ block: 'pause', value: { paused: true }, revision: 0 })).toEqual({ paused: true })
})

it('previews a prompt configuration without saving it, and saves one only against the revision it edits', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', args)
  const readAsBob = (resource: string, page: { offset?: number; limit?: number } = {}) =>
    h.runTool(h.runtime.masterId, 'orchestrator_read', { resource, ...page })
  const config = { ...h.runtime.prompts.current().config, scope: 'Finish what was asked.' }
  const preview = await save({ config, preview: true }) as { previews: { role: string; read: string }[] }
  expect(preview.previews.map(item => item.role)).toEqual(['orchestrator', 'worker', 'superagent', 'alice'])
  let text = '', offset: number | null = 0
  while (offset !== null) {
    const page = await readAsBob(preview.previews[1]!.read, { offset, limit: 8000 }) as { text: string; next_offset: number | null }
    text += page.text; offset = page.next_offset
  }
  expect(text).toContain('## Ticket scope\nFinish what was asked.')
  // Bob's preview cache is isolated from Alice's Session.
  await expect(read(preview.previews[1]!.read)).rejects.toThrow('Unknown preview for this Session')
  expect(h.runtime.prompts.current().revision).toBe(0)
  await expect(save({ config })).rejects.toThrow('baseRevision')
  expect(await save({ config, baseRevision: 0 })).toMatchObject({ revision: 1 })
})

it('isolates orchestrator_read prompts/current between Alice and Bob', async () => {
  const signal = new AbortController().signal
  // Bind Bob to revision 0 on a model request.
  h.sections.get(h.runtime.masterId)!({ signal })
  // Save revision 1 and bind Alice to revision 1 on a model request.
  const config = { ...h.runtime.prompts.current().config, scope: 'Alice revision 1.' }
  await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config, baseRevision: 0 })
  h.sections.get(h.runtime.businessSessionId())!({ signal })
  // Save revision 2 without binding either Session yet.
  await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config: { ...config, scope: 'Latest revision 2.' }, baseRevision: 1 })
  const readAll = async (sessionId: string, resource: string) => {
    let text = '', offset: number | null = 0, resolvedResource = resource
    while (offset !== null) {
      const page = await h.runTool(sessionId, 'orchestrator_read', { resource, offset, limit: 8000 }) as { resource: string; text: string; next_offset: number | null }
      resolvedResource = page.resource; text += page.text; offset = page.next_offset
    }
    return { resource: resolvedResource, body: JSON.parse(text) as Record<string, unknown> }
  }
  const bobCurrent = await readAll(h.runtime.masterId, 'prompts/current')
  const aliceCurrent = await readAll(h.runtime.businessSessionId(), 'prompts/current')
  expect(bobCurrent.resource).toBe('prompts/0')
  expect(bobCurrent.body).toMatchObject({ revision: 0 })
  expect(aliceCurrent.resource).toBe('prompts/1')
  expect(aliceCurrent.body).toMatchObject({ revision: 1, config: { scope: 'Alice revision 1.' } })
})

it('releases the tools it registered for a Session once its agent is disposed, and leaves the other Sessions\' tools', async () => {
  // A specialist keeps its own Session with its own tools, as the main Session does; the ticket's worker is remote.
  const member = h.runtime.engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
  await h.runtime.ensureSuperagentSession(member)
  const specialist = superagentSessionId('pm')
  expect(h.tools.get(specialist)!.size).toBeGreaterThan(0)
  h.ctx.emit('agent/disposed', { agent: h.agents.get(specialist) } as never)
  expect([h.tools.get(specialist)!.size, h.tools.get(h.runtime.masterId)!.size > 0]).toEqual([0, true])
  // Releasing again, as at shutdown, finds nothing left of it.
  h.ctx.emit('agent/disposed', { agent: h.agents.get(specialist) } as never)
  expect(h.tools.get(specialist)!.size).toBe(0)
})

it('reads a thread by the key cards show: its label, tickets, latest decisions and triggers, newest first', async () => {
  const { ticket, trigger } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const key = `feishu:${CHAT}:om_1`
  const threads = await read('threads') as { items: { thread: string; label: string; read: string }[] }
  expect(threads.items[0]).toMatchObject({ thread: key, label: '@bot 修一下回归', read: `thread/${key}` })
  const thread = await read(`thread/${key}`)
  expect(thread).toMatchObject({ thread: key, label: '@bot 修一下回归', tickets: [expect.objectContaining({ ticket_id: ticket.id })],
    decisions: [expect.objectContaining({ kind: 'accept', ticket_id: ticket.id })], items: [expect.objectContaining({ trigger_id: trigger.id, read: `trigger/${trigger.id}` })],
    next_offset: null })
})

it('reads a ticket with the ids it is tied to, its reports by assignment, and its assignments and inputs a page at a time, each by the name its line gives or by its id', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const stored = h.runtime.store.tickets.get(ticket.id)!
  const at = (n: number) => `2026-10-05T00:${String(n).padStart(2, '0')}:00.000Z`
  const report = (n: number) => ({ state: 'progress' as const, summary: `Report ${n}: ${'checked the config and the build. '.repeat(46)}`.slice(0, 1500), at: at(n) })
  const assignments = [1, 2, 3, 4, 5, 6, 7].map(n => ({ ...stored.assignments[0]!, id: `a${n}`, state: n < 7 ? 'ended' as const : 'running' as const, report: report(n), createdAt: at(n) }))
  const inputs = Array.from({ length: 24 }, (_, n) => n === 23 ? { id: 'text:long', kind: 'text' as const, text: `Note: ${'check the margin on mobile as well. '.repeat(4)}`, at: at(n) }
    : n % 2 ? { id: `text:${n}`, kind: 'text' as const, text: `Note ${n}: check the margin.`, at: at(n) }
    : { id: `trigger:${n}`, kind: 'trigger' as const, triggerId: `trigger-${n}`, at: at(n) })
  h.runtime.store.tickets.save({ ...stored, assignments, inputs: [...stored.inputs, ...inputs] })
  type Page = { items: { read?: string; report: { read: string } }[]; next_resource?: string; next_offset?: number }
  const details = await read(`ticket/${ticket.id}`) as { inputs: Page; assignments: Page }
  expect(details).toMatchObject({ trigger_id: ticket.origin.triggerId, decision_id: ticket.decisionId, threads: [{ thread: `feishu:${CHAT}:om_1` }],
    inputs: { next_resource: `ticket/${ticket.id}/inputs`, next_offset: 10 }, assignments: { next_resource: `ticket/${ticket.id}/assignments`, next_offset: 3 } })
  expect([details.inputs.items.length, details.assignments.items.length]).toEqual([10, 3])
  // The earlier assignments read on, so a worker reaches every report it continues from.
  const earlier = await read(details.assignments.next_resource!, { offset: details.assignments.next_offset! }) as Page
  expect([earlier.items.map(item => (item as { id?: string }).id), earlier.next_offset]).toEqual([['a4', 'a3', 'a2'], 6])
  expect(await read(details.assignments.next_resource!, { offset: 6 })).toEqual({ next_offset: null,
    items: [expect.objectContaining({ id: 'a1', report: expect.objectContaining({ read: `ticket/${ticket.id}/report/a1` }) })] })
  expect(await read(`ticket/${ticket.id}/report/a1`)).toMatchObject({ text: report(1).summary })
  expect(JSON.stringify(details).length).toBeLessThan(3000)
  const page = await read(details.inputs.items[0]!.read!) as { text: string }
  expect(page.text).toContain('check the margin on mobile as well.')
  // An Input also reads by the id it has on the ticket.
  expect(await read(`ticket/${ticket.id}/input/text:long`)).toMatchObject({ text: page.text })
  expect(await read(`ticket/${ticket.id}/inputs`, { offset: 20 })).toMatchObject({ items: expect.objectContaining({ length: 4 }), next_offset: null })
  expect(await read(details.assignments.items[0]!.report.read)).toMatchObject({ text: report(7).summary.slice(0, 4000) })
  // No local Executor Session exists any more: the transcript routes stay readable for older references and say where the
  // work actually is, naming the delegation ids a reader follows into the 1ACP workbench, instead of throwing.
  const transcript = (await read(`ticket/${ticket.id}/transcript`) as { text: string }).text
  expect(transcript).toContain('no local Executor Session')
  expect(transcript).toContain(`ticket/${ticket.id}`)
  expect(transcript).toContain(h.a2a.latest().jobId)
  expect(await read(`ticket/${ticket.id}/message/0`)).toMatchObject({ text: transcript })
})

it('reads a trigger once with the message it replies to and the messages around it on its thread, without the CI runs', async () => {
  const at = (minute: number) => `2026-10-06T00:0${minute}:00.000Z`
  const message = (id: string, minute: number, overrides: Record<string, unknown> = {}) => ({ ...feishu(id, `message ${id}`, { root_id: 'om_root', ...overrides }), at: at(minute) })
  const ci = (id: string, minute: number) => ({ ...message(id, minute), source: 'github', human: false, text: '{"check":"build"}', meta: { ci: true } })
  const asked = message('asked', 1), replying = message('reply', 3, { parent_id: 'om_asked' })
  for (const item of [message('root', 0, { root_id: undefined }), asked, ci('ci-1', 2), replying, ci('ci-2', 4), message('later', 5)]) h.runtime.store.triggers.save(item)
  const page = await read(`trigger/${replying.id}`)
  expect(page).toMatchObject({ trigger_id: replying.id, replied_to: { trigger_id: asked.id, read: `trigger/${asked.id}` },
    around: { before: { trigger_id: asked.id }, after: { trigger_id: feishu('later', '').id } }, text: 'message reply' })
  // The page holds the text once, and no pointer to itself.
  expect(page).not.toHaveProperty('preview')
  expect(page).not.toHaveProperty('read')
})

const relaysOf = (kind: string) => h.relays(h.runtime.businessSessionId()).filter(item => item.kind === kind)
const notices = () => h.agents.get(h.runtime.businessSessionId())!.inject.mock.calls
  .map(([message]) => JSON.parse(message.content.map(block => block.type === 'text' ? block.text : '').join('')) as Record<string, unknown>)

it('shows a candidate with its thread\'s tickets open first, the tickets it reached, those its text names, and a short next step', async () => {
  const first = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const a = first.ticket
  // Requests on its thread reach its remote job; a person who sends one to Eval from the panel makes it the main Session's to route.
  const requeue = async (id: string) => {
    expect(await h.api('POST', `triggers/${encodeURIComponent(id)}/requeue`)).toMatchObject({ status: 200, body: { queued: true } })
    await h.runtime.pump(); await h.runtime.idle()
  }
  const second = feishu('2', '@bot 另一个问题', { root_id: 'om_1' })
  h.runtime.receive(second); await h.runtime.idle()
  await requeue(second.id)
  const b = (await h.route({ kind: 'accept', trigger_id: second.id, title: 'Other', worktree_name: 'fix-other', acknowledgement: '收到。' })).ticket as
    { ticket_id: string }
  h.runtime.engine.stopTicket(b.ticket_id)
  // A follow-up reaches the live ticket without an Eval; once a person sends it to Eval, its candidate shows where it went.
  const more = feishu('3', '@bot 还有按钮', { root_id: 'om_1' })
  h.runtime.receive(more); await h.runtime.idle()
  await requeue(more.id)
  const followup = relaysOf('candidate').at(-1)!
  expect((followup.related_tickets as { ticket_id: string }[]).map(card => card.ticket_id)).toEqual([a.id, b.ticket_id])
  expect(followup).toMatchObject({ tickets_total: 2, delivered_to: [a.id], thread: `feishu:${CHAT}:om_1` })
  expect(String(followup.next_action).length).toBeLessThanOrEqual(100)
  // A message elsewhere that names a pull request reads the tickets that follow it.
  const thread = { key: 'github:123', ref: { source: 'github', id: '123' }, createdAt: '', subscriptions: [a.id], correlated: [], pending: [], meta: {} }
  h.runtime.store.threads.save(thread)
  h.runtime.receive(feishu('4', '@bot 看看 #123 的进展')); await h.runtime.idle()
  expect(relaysOf('candidate').at(-1)).toMatchObject({ related_tickets: [], tickets_total: 0, referenced_tickets: [{ ticket_id: a.id }] })
})

it('records a remote job\'s question on the ticket and ends it with the ready result\'s card', async () => {
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  // The job waits for a person: its question is the ticket's attention, which its card carries.
  await h.remote(undefined, { status: 'waiting_for_user', summary: 'Needs a decision.', question: 'Desktop too?' })
  expect(await read(`ticket/${ticket.id}`)).toMatchObject({ state: 'person/answer', attention: { question: 'Desktop too?' } })
  expect(await read(`ticket/${ticket.id}/result`)).toMatchObject({ text: 'Needs a decision.' })
  // An accepted, frozen result is a ready report: it ends the ticket, whose card the main Session hears of.
  const summary = 'Done. ' + 'Evidence. '.repeat(100)
  await h.remote(undefined, { status: 'completed', reviewStatus: 'accepted', revision: 'rev-1', digest: 'digest-1', summary })
  expect(await read(`ticket/${ticket.id}`)).toMatchObject({ state: 'completed' })
  // The report keeps the snapshot's summary, trimmed.
  expect(await read(`ticket/${ticket.id}/result`)).toMatchObject({ text: summary.trim() })
  expect(notices().at(-1)).toMatchObject({ ticket_ended: { ticket_id: ticket.id, state: 'completed' } })
})

it('tells Alice of the settings and prompts saved by panel or Bob, never of her own requeues and unsubscriptions', async () => {
  const save = (args: Record<string, unknown>) => h.runTool(h.runtime.masterId, 'orchestrator_settings_save', args)
  const evaluation = h.runtime.store.settings().eval
  await h.runtime.settings.save('eval', { ...evaluation, mode: 'observe' }, h.runtime.store.blockRevision('eval'), 'panel')
  await h.runtime.idle()
  expect(notices().at(-1)).toEqual({ settings_saved: 'eval', changed: ['eval.mode'], read: 'settings/eval' })
  // Bob saves settings and prompts through tools; because Alice is a separate Session, she receives those notices.
  const beforeBob = notices().length
  expect(await save({ block: 'eval', value: { ...evaluation, mode: 'auto', timeoutSeconds: evaluation.timeoutSeconds + 10 }, revision: h.runtime.store.blockRevision('eval') }))
    .toMatchObject({ saved: true, context_delivery: 'injected' })
  const config = { ...h.runtime.prompts.current().config, scope: 'Finish what was asked.' }
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_prompts_save', { config, baseRevision: 0 }))
    .toMatchObject({ revision: 1, context_delivery: 'injected' })
  await h.runtime.idle()
  expect(notices().slice(beforeBob)).toEqual([
    { settings_saved: 'eval', changed: ['eval.mode', 'eval.timeoutSeconds'], read: 'settings/eval' },
    { prompt_config_saved: 1, effect: 'next-request', read: 'prompts/1' },
  ])
  // Alice's own quiet business actions (requeue and unsubscribe) still emit no self-notifications to Alice.
  await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const thanks = feishu('5', '@bot 谢谢')
  h.runtime.receive(thanks); await h.runtime.idle()
  await h.route({ kind: 'ignore', trigger_id: thanks.id, reason: 'thanks' })
  const beforeAlice = notices().length
  expect(await h.runTool(h.runtime.businessSessionId(), 'orchestrator_trigger_requeue', { trigger_id: thanks.id })).toEqual({ queued: true })
  expect(await h.runTool(h.runtime.businessSessionId(), 'orchestrator_thread_unsubscribe', { thread: `feishu:${CHAT}:om_1` })).toEqual({ removed: true, thread: `feishu:${CHAT}:om_1` })
  await h.runtime.idle()
  expect(notices().slice(beforeAlice).filter(notice => !('ticket_ended' in notice))).toEqual([])
})

it('answers a policy sync with the counts and what changed, not the whole list', async () => {
  vi.mocked(Commands.prototype.lark).mockResolvedValue({ users: [{ member_id: 'ou_alice', name: 'Alice' }, { member_id: 'ou_bob', name: 'Bob' }], has_more: false })
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_policy_sync', { source: 'feishu' })).toEqual({ source: 'feishu', allowed: 2, added: ['Bob'], removed: [] })
})

it('keeps Alice business tools separate from Bob organization tools', async () => {
  const alice = h.tools.get(h.runtime.businessSessionId())!
  const bob = h.tools.get(h.runtime.masterId)!
  for (const name of ['orchestrator_route', 'orchestrator_ticket_retry', 'orchestrator_eval', 'orchestrator_reply']) {
    expect(alice.has(name), name).toBe(true)
    expect(bob.has(name), name).toBe(false)
  }
  for (const name of ['orchestrator_settings_save', 'orchestrator_prompts_save', 'lead_team_create_superagent',
    'organization_promote_workspace', 'organization_refresh_card', 'organization_consolidate']) {
    expect(bob.has(name), name).toBe(true)
    expect(alice.has(name), name).toBe(false)
  }
})

it('runs Bob workspace promotion, routing-card refresh and durable consolidation tools', async () => {
  const decide = vi.spyOn(h.runtime.workspaceRoster, 'decide').mockResolvedValue({ decision: { decisionId: 'd1' } } as never)
  expect(await h.runTool(h.runtime.masterId, 'organization_promote_workspace', { decision_id: 'd1' }))
    .toMatchObject({ decision: { decisionId: 'd1' } })
  expect(decide).toHaveBeenCalledWith('d1', 'promote')
  expect(await h.runTool(h.runtime.masterId, 'organization_refresh_card', { superagent_id: 'alice',
    summary: 'Business root', current_focus: 'Routing requests' })).toMatchObject({ summary: 'Business root', currentFocus: 'Routing requests' })
  expect(await h.runTool(h.runtime.masterId, 'organization_consolidate', { superagent_id: 'alice',
    facts: ['Alice is the builtin business root.'], template_proposal: 'Reusable intake triage' })).toMatchObject({
    facts: ['Alice is the builtin business root.'], proposal: 'Reusable intake triage',
  })
  expect(h.runtime.store.get(KV.workspace.proposals)).toEqual([
    expect.objectContaining({ superagentId: 'alice', text: 'Reusable intake triage' }),
  ])
})

it('keeps the other messages of the request its ticket was accepted from on its ticket', async () => {
  // Pause while receiving two messages so they are evaluated as a single batch.
  await h.runtime.settings.pause(true, 'panel')
  const first = feishu('1', '@bot 首页的标题'), second = feishu('2', '@bot 改成“浏览网页”', { root_id: 'om_1' })
  await h.runtime.receive(first); await h.runtime.receive(second)
  await h.runtime.settings.pause(false, 'panel')
  await h.runtime.pump(); await h.runtime.idle()
  const accepted = await h.route({ kind: 'accept', trigger_id: second.id, title: 'Retitle', worktree_name: 'retitle', acknowledgement: '收到。' })
  await h.runtime.idle()
  const ticket = h.runtime.store.tickets.get((accepted.ticket as { ticket_id: string }).ticket_id)!
  const other = ticket.origin.triggerIds.find(id => id !== ticket.origin.triggerId)!
  expect(ticket.origin.triggerIds).toHaveLength(2)
  // The remote job's prompt is the request it was accepted for; the rest of its batch stays on the ticket the main Session reads.
  expect(h.a2a.submits.at(-1)!.input.prompt).toContain('改成“浏览网页”')
  const page = await read(`ticket/${ticket.id}`) as { batch: { trigger_id: string; read: string }[] }
  expect(page.batch).toEqual([expect.objectContaining({ trigger_id: other, preview: expect.any(String), read: `trigger/${other}` })])
  expect(await read(`trigger/${other}`)).toMatchObject({ trigger_id: other })
})
