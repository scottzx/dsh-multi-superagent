/**
 * Model surface contract tests: verify registered tools, system prompts, and session inputs for the
 * orchestrator and superagent roles, and the launch prompt a ticket runs remotely, against tool schemas, environment
 * variables, glossary rules (`docs/001`), and size budgets.
 */
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { promptParts } from '../src/app/prompts.ts'
import { RESOURCES } from '../src/app/resources.ts'
import { TICKET_STATES } from '../src/app/cards.ts'
import { Runtime } from '../src/app/runtime.ts'
import { superagentSessionId } from '../src/executor/superagent.ts'
import { Store } from '../src/app/store.ts'
import { Commands } from '../src/infra/commands.ts'
import { inputMessage, mandateInstructions } from '../src/executor/messages.ts'
import { credentialHelper, workerGitConfig } from '../src/infra/environment.ts'
import { IM_WORDS, NOTE_WORDS, checkedImText } from '../src/infra/text.ts'
import { SettingsSchema } from '../src/policy.ts'
import { feishuKind, feishuTrigger } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { testMachine } from './fixtures/deployment.ts'
import { fakeA2AGateway, type FakeA2AJob } from './fixtures/host.ts'
import { fakeWorkbench } from './fixtures/workbench.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

type Role = 'orchestrator' | 'alice' | 'superagent'
/** `worker` is the remote agent a ticket runs on: no Session here, only the prompt the executor sends it. */
type SurfaceRole = Role | 'both' | 'worker'
interface Surface { where: string; owner: string; role: SurfaceRole; text: string }
interface Tool {
  name: string; description: string; parameters: unknown
  execute: (args: unknown, execution: { signal: AbortSignal }) => Promise<unknown>
}
type Section = (context: { signal?: AbortSignal }) => string
interface Skill { name: string; description: string; content: string }

/**
 * Maximum combined character count of system prompt and tool definitions per role (~5% above baseline).
 * Lower this limit when shrinking model-facing text; raise it only intentionally and explain why in the commit message.
 * The orchestrator budget rose for the team of superagents: its lead tools (create, propose, dispatch, close, message, read)
 * add about 1.9k characters of tool schema to the main Session's surface.
 * It rose again for the all-hands group: one line in the lead's prompt names the group the lead dispatches in, and two tool
 * descriptions name it too. The surface was already about 80 characters over the old limit before that change.
 * Stage 1 role fields add about 728 characters of create/update/spawn schema; the measured orchestrator surface is 63,928,
 * so 64,500 keeps the same roughly 1% headroom instead of hiding the intentional increase.
 * Bob's three organization file tools (`lead_file_tree`, `lead_file_mkdir`, `lead_file_move`) add about 2.2k characters
 * of tool schema and 82 characters of prompt; the measured orchestrator surface is 37,939 (20,213 + 17,726), so 38,250
 * keeps the same roughly 1% headroom instead of hiding the intentional increase.
 * Read-only workspace orientation tools (`superagent_workspace_tree`, `superagent_workspace_read`) and the updated
 * `prompts/superagent.md` guidance raise Alice's measured surface to 65,341 (49,855 prompt + 15,486 tools); 66,000 keeps
 * roughly 1% headroom instead of hiding the intentional increase.
 * Merging acp-pm/v1 `issue`/`pr` capability tools and the restored native `timeline_*` PM-visible tools plus the M5
 * authoritative-ledger guidance raises Alice's measured surface to 66,880 (50,982 prompt + 15,898 tools); 67,500 keeps
 * the same roughly 1% headroom instead of hiding the intentional increase.
 * Bob's shell lifecycle tools (`lead_team_promote_session`, `lead_team_rotate_session`), `agent_preset`/`model` options
 * on `lead_team_create_superagent` and `organization_promote_workspace`, and `orchestrator_read` `presets`/`sessions`
 * resources add about 4.9k characters of tool schema; the measured orchestrator surface is ~42,900, so 43,500 keeps
 * ~1.4% headroom.
 * Adding `handoff_mode` to `lead_team_rotate_session` and documenting it in `prompts/orchestrator.md` raises the
 * measured orchestrator surface to 43,536 (20,198 prompt + 23,338 tools); 44,100 keeps ~1.3% headroom.
 * The worker budget became the resident specialist's when the local executor was deleted: a specialist kept the orchestration,
 * delegation and coach tools that the lead and its temporary workers used to split, and has no execution tools of its own.
 * Its prompt and tool schema measure 37,151 characters (24,443 + 12,708), so 39,000 leaves the same ~5% headroom.
 */
const BUDGET: Record<Role, number> = { orchestrator: 44_100, alice: 67_500, superagent: 39_000 }
const PROMPTS = 'prompts/, skills/', TOOLS = 'src/app/tools/', SESSIONS = 'src/app/sessions.ts'
const NOTICES = 'src/app/notices.ts', LINKS = 'src/app/links.ts'
const EXECUTOR = 'src/executor/a2a.ts', ERRORS = 'src/core/errors.ts'
/** Regex patterns compiled from `orchestrator_read` resource templates (`<…>` matches one path segment; `…` matches the rest). */
const RESOURCE_NAMES = RESOURCES.map(({ name }) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/<[^>]+>/g, '[^/\\s]+').replace('…', '.+')}$`))
/** Report and assignment states, which text names as such; a ticket or a worker is in one of the card states (TICKET_STATES). */
const REPORT_WORDS = /^(ready|waiting|blocked|failed|progress|running|queued)$/
/**
 * Retired terminology superseded by `docs/001`. A group's participants stay `members` in the domain (`Team.memberIds`), which is
 * why that word is not listed here: the retired concept is a Principal/Membership entity, not the group role.
 */
const LEGACY: [word: string, pattern: RegExp][] = [['reopen', /reopen/i], ['event/', /(?<![\w-])event\//], ['task/', /(?<![\w-])task\//],
  ['topic', /\btopics?\b/i], ['admission_', /\badmission_/], ['guide/', /\bguide\//]]
/** Disallowed phrases in generated or static model-facing text. */
const BANNED: [rule: string, where: RegExp, phrase: RegExp][] = [
  ['An out-of-scope proactive ticket ends as dropped', /^worker input a2a launch \(inferred\)$/, /report blocked/i],
  ['A question goes back where the person who raised it wrote', /./, /always returns to the original|ask(?: promptly)? in the original ticket conversation/i],
  ['The main Session has no tool that messages a worker', /./, /request the answer through the worker/i],
  ['A stop goes through orchestrator_route, not through an assessment', /^assessment instructions$/, /decision=stop/i],
]
/**
 * Known failures tolerated for now, by the file that owns the text. It is empty: the A2A cutover is complete, so no
 * prompt may name a tool no Session has. Keep it empty and fix the text instead of adding an entry.
 */
const KNOWN_FAILURES: [owner: string, failure: string][] = []

const MEMBER = 'ou_alice', CHAT = 'oc_team'
const feishu = (id: string, text: string, overrides: Record<string, unknown> = {}) => feishuTrigger({ message_id: `om_${id}`, chat_id: CHAT,
  chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: text, mentions: [{ id: 'ou_bot' }],
  create_time: String(Date.parse('2026-09-09T00:00:00Z') + Number(id) * 1000), ...overrides }, 'ou_bot', 'cli_bot')!
const sentences = (text: string) => text.split(/(?<=[.!?])\s+|\n+/)
const words = (count: number) => Array.from({ length: count }, () => 'word').join(' ')

/**
 * Start a configured Runtime on a fake DSH host (as in tests/runtime.spec.ts) that records registered tools, prompts,
 * skills, and delivered messages per session, with an in-memory a2a-gateway as the only executor.
 */
async function start() {
  const directory = mkdtempSync(join(tmpdir(), 'model-surface-'))
  const AGENT = join(directory, 'agent-gh'), BOT = join(directory, 'lark-bot')
  for (const cli of [AGENT, BOT]) writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 })
  const repository = { default_branch: 'master', permissions: { push: true } }
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : repository)
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
  vi.spyOn(Commands.prototype, 'git').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('{"ok":true,"data":{}}')
  const answers: Record<string, string> = {
    [`git -C ${directory} rev-parse --show-toplevel`]: `${directory}\n`,
    [`git -C ${directory} remote get-url --push origin`]: 'https://github.com/acme/widgets.git\n',
    [`${AGENT} api user`]: '{"login":"agent-bot","id":7}',
    [`${AGENT} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`]: '{"name":"acme/widgets","push":true}\n',
    [`${BOT} auth status`]: JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } }),
    [`${BOT} config strict-mode`]: 'strict-mode: bot (source: profile)',
    [`${BOT} api GET /open-apis/bot/v3/info --as bot --format ndjson`]: '{"bot":{"open_id":"ou_bot"},"code":0,"msg":"ok"}',
    ['git config -z --show-origin --get-all credential.https://github.com.helper']: `file:${workerGitConfig(directory)}\0${credentialHelper(AGENT)}\0`,
    ['git config -z --show-scope --get-regexp ^(credential\\..*|http\\..*extraheader)$']:
      `global\0credential.helper\n\0global\0credential.https://github.com.helper\n${credentialHelper(AGENT)}\0`,
  }
  const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
  const subprocess = { spawn: (spec: { argv: readonly string[] }) => {
    const argv = [...spec.argv]
    while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
    const collected = { stdout: reader(answers[argv.join(' ')] ?? ''), stderr: reader('') }
    return { done: Promise.resolve({ exitCode: 0, signal: null }), collected }
  } }
  const agents = new Map<string, { status: string }>()
  const tools = new Map<string, Map<string, Tool>>()
  const sections = new Map<string, Section>()
  const skills = new Map<string, Skill[]>()
  const inputs: { sessionId: string; text: string }[] = []
  const create = async ({ sessionId }: { sessionId: string }) => {
    if (agents.has(sessionId)) return
    const agentCtx = new Context()
    const own = new Map<string, Tool>(), registered: Skill[] = []
    tools.set(sessionId, own); skills.set(sessionId, registered)
    const register = (tool: Tool) => { own.set(tool.name, tool); return () => own.delete(tool.name) }
    agentCtx.reflect.provide('tools', { register, get: () => undefined, restrict: () => () => {}, guard: () => () => {} })
    agentCtx.reflect.provide('skills', { register: (skill: Skill) => { registered.push(skill); return () => {} } })
    const section = (spec: { text: Section }) => { sections.set(sessionId, spec.text); return () => {} }
    agentCtx.reflect.provide('systemPrompt', { section })
    const inbox = { nextTurn: [] as UserMessage[], nextStep: [] as UserMessage[],
      // A pending message taken out, as DSH's inbox does by its id.
      remove: (id: string) => [inbox.nextTurn, inbox.nextStep].some(list => {
        const at = list.findIndex(message => message.id === id)
        if (at >= 0) list.splice(at, 1)
        return at >= 0
      }) }
    const record = (message: UserMessage) => {
      inputs.push({ sessionId, text: message.content.map(block => block.type === 'text' ? block.text : '').join('') })
    }
    const deliver = (queue: UserMessage[]) => (message: UserMessage) => {
      queue.push(message); record(message); agents.get(sessionId)!.status = 'running'
    }
    const session = { id: sessionId, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} }
    agents.set(sessionId, { id: sessionId, ctx: agentCtx, inbox, followup: deliver(inbox.nextTurn), steer: deliver(inbox.nextStep),
      inject: record, status: 'idle', cancel: () => {}, whenIdle: async () => {}, session } as never)
  }
  const resolveAgent = async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }
  const ctx = new Context()
  const history = { read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} }
  const services = { agents, llm: { resolveCallConfig: async (value: unknown) => value },
    workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }) },
    sessionController: { create, resolveAgent, selectModel: async () => {}, rename: async () => {}, inspect: async () => ({ events: [] }) },
    sessionPersistence: { flush: async () => {}, open: async () => history }, workingDirectory: workingDirectoryFake(),
    permissionPresets: { set: () => {} }, subprocess,
    webServer: { host: '127.0.0.1', port: 3082, register: () => () => {} } }
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  const seed = new Store(join(directory, 'orchestrator.sqlite'))
  const github = { enabled: true, config: { repository: 'acme/widgets', cli: AGENT } }
  seed.saveSettings(SettingsSchema.parse({ ...seed.settings(), sources: { github, feishu: { enabled: true, config: { cli: BOT } } } }))
  seed.close()
  // The only executor a ticket can run on: an in-memory gateway whose polling timer is off, so nothing leaks.
  const gateway = fakeA2AGateway()
  const runtime = new Runtime(ctx, testMachine({ stateDir: directory }), () => {},
    { a2aGateway: gateway.client, defaultA2ATargetId: 'test:a2a-target', workbench: fakeWorkbench() })
  await runtime.ready
  runtime.sources.register(feishuKind); runtime.sources.register(githubKind)
  const settings = runtime.store.settings()
  const allowed = { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }], syncChat: CHAT }, github: { allowed: [{ id: 'alice' }] } }
  const feishuSource = { enabled: true, config: { cli: BOT, chats: [{ chatId: CHAT, listen: 'all' }], directMessages: true } }
  runtime.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: allowed }, eval: { ...settings.eval, mode: 'auto' },
    sources: { ...settings.sources, feishu: feishuSource } })
  // Alice (the level-0 business root) and an ordinary business PM: both carry superagent prompts; Alice also carries
  // the business routing/assessment/reply surface while Bob (`masterId`) carries organization building only.
  const specialist = runtime.engine.superagent('alice')!
  expect(specialist.role).toBe('specialist')
  const pm = runtime.engine.addSuperagent({ id: 'pm', name: 'PM', role: 'specialist', createdAt: '' })
  await runtime.ensureSuperagentSession(pm)
  await runtime.sessions.ensure(superagentSessionId('alice'), join(directory, 'specialists', 'alice'), 'Alice', 'superagent')
  const run = async (sessionId: string, name: string, args: unknown) =>
    await tools.get(sessionId)!.get(name)!.execute(args, { signal: new AbortController().signal }) as Record<string, unknown>
  /** Complete `jobId` with a frozen result, accepted by review unless `accepted` is false, and read it back. */
  const complete = async (jobId: string, accepted = true) => {
    gateway.finish(jobId, accepted)
    await runtime.executor.pollOnce()
    await runtime.idle()
  }
  /** The job that runs `ticketId`: its submit names the ticket in the client request id. */
  const jobOf = (ticketId: string): FakeA2AJob => {
    const at = gateway.submits.findIndex(submit => submit.clientRequestId.includes(`:${ticketId}:`))
    if (at < 0) throw new Error(`No A2A job for ticket ${ticketId}`)
    return [...gateway.jobs.values()][at]!
  }
  /** Every prompt the ticket was sent: its launch, then each Input delivered as a continue. */
  const promptsOf = (ticketId: string): string[] => [jobOf(ticketId).prompts[0]!,
    ...gateway.continues.filter(cont => cont.clientRequestId.includes(`:${ticketId}:`)).map(cont => cont.input.prompt)]
  const stop = async () => { await runtime.stop(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) }
  return { ctx, runtime, agents, tools, sections, skills, inputs, gateway, run, complete, jobOf, promptsOf, stop }
}
type Host = Awaited<ReturnType<typeof start>>

/**
 * Exercise the orchestrator and the remote work a ticket runs on so all runtime-generated prompt sections, cards,
 * notices, errors, and launch prompts are emitted.
 */
async function drive(host: Host) {
  const { runtime, run } = host
  const alice = runtime.businessSessionId()
  // Candidates wait, which Alice decides in one call: a request she accepts, thanks she ignores, and plain chat in the
  // channel, a proactive candidate whose card shows it touches no rule, which she ignores from its card.
  const request = feishu('1', '@bot 修一下回归'), thanks = feishu('3', '@bot 谢谢'), chat = feishu('4', '中午吃什么', { mentions: [] })
  await runtime.receive(request); await runtime.receive(thanks); await runtime.receive(chat)
  const routed = await run(alice, 'orchestrator_route', { decisions: [
    { kind: 'accept', trigger_id: request.id, title: '修复回归', worktree_name: 'fix-regression', acknowledgement: '收到，修复回归。' },
    { kind: 'ignore', trigger_id: thanks.id, reason: 'Thanks only.' }, { kind: 'ignore', trigger_id: chat.id, reason: 'Lunch chat.' }] }) as
    { results: { decision?: string; reason?: string; ticket?: { ticket_id: string } }[] }
  expect(routed.results.map(result => result.decision)).toEqual(['accept', 'ignore', 'ignore'])
  expect(routed.results[2]!.reason).toMatch(/^Ignored from its card/)
  const a = routed.results[0]!.ticket!.ticket_id
  const answer = { trigger_id: request.id, purpose: 'answer', text: '是配置。' }
  const refusal = await run(alice, 'orchestrator_reply', answer).then(() => '', (error: Error) => error.message)
  const proposal = feishu('5', '把副标题改成“浏览网页”', { mentions: [] })
  await runtime.receive(proposal)
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ items: [{ message_id: 'om_5', chat_id: CHAT }] })
  await run(alice, 'orchestrator_eval', { trigger_id: proposal.id })
  const proactive = (await run(alice, 'orchestrator_eval_decide', { trigger_id: proposal.id, decision: 'accept', title: '文案修订', worktree_name: 'copy-fix',
    scope: '改副标题', reason: 'explicit copy change', intent_evidence: 'quoted', acknowledgement: '收到，把副标题改成“浏览网页”。',
    rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'copy change' }, { rule_id: 'visual', matched: false, reason: 'not visual' }],
    direction: { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'it names the text' } })).ticket as { ticket_id: string }
  const b = proactive.ticket_id
  // Both tickets are delegated: the executor submits each to the gateway with the prompt its remote worker reads.
  await runtime.idle()
  expect(host.gateway.submits).toHaveLength(2)
  const launchA = host.promptsOf(a)[0]!, launchB = host.promptsOf(b)[0]!
  expect(JSON.parse(launchA)).toMatchObject({ trigger_id: request.id, from: MEMBER, thread: `feishu:${CHAT}:om_1`, text: request.text })
  // An explicit request carries no rule scope; a ticket accepted under a rule carries what it may do.
  expect(launchA).not.toContain(mandateInstructions({ strength: 'inferred' }))
  expect(launchB).toContain(mandateInstructions({ strength: 'inferred' }))
  // A second thread is attached to the first ticket, whose worker keeps running, then found unrelated.
  const other = feishu('9', '@bot 顺便看看这个')
  await runtime.receive(other)
  await run(alice, 'orchestrator_route', { decisions: [{ kind: 'attach', ticket_id: a, trigger_id: other.id }] })
  await runtime.idle()
  // The attached message reached the running remote worker as the same text `inputMessage` renders for that Input.
  const attached = runtime.store.tickets.get(a)!.inputs.find(input => input.kind === 'trigger' && input.triggerId === other.id)!
  const continued = host.promptsOf(a).at(-1)!
  expect(JSON.parse(continued)).toMatchObject({ trigger_id: other.id, text: other.text })
  expect(inputMessage(attached, JSON.parse(continued))).toBe(continued)
  await runtime.engine.markUnrelated(a, `feishu:${CHAT}:om_9`, 'It asks for something else.')
  // A person's message on the ticket's own thread is the ticket's: its worker reads it and Alice hears of it.
  const beyond = feishu('8', '另外把导出也做了', { mentions: [], root_id: 'om_1' })
  await runtime.receive(beyond)
  await runtime.idle()
  // The Input reached the remote worker as the same text `inputMessage` renders for the ticket's own inputs.
  const follow = runtime.store.tickets.get(a)!.inputs.find(input => input.kind === 'trigger' && input.triggerId === beyond.id)!
  const delivered = host.promptsOf(a).at(-1)!
  expect(JSON.parse(delivered)).toMatchObject({ trigger_id: beyond.id, text: beyond.text })
  expect(inputMessage(follow, JSON.parse(delivered))).toBe(delivered)
  await run(alice, 'orchestrator_ticket_note', { ticket_id: a, text: 'Ticket B changes the same settings page.' })
  await runtime.pump()
  await runtime.idle()
  // A remote job that waits for a person: Alice can ask it for a status report, which reaches it as an Input.
  host.gateway.update(host.jobOf(b).jobId, { status: 'waiting_for_user', question: 'Copy or visual?' })
  await runtime.executor.pollOnce()
  await runtime.idle()
  expect(await run(alice, 'orchestrator_ticket_request_status', { ticket_id: b })).toMatchObject({ reason: expect.stringContaining('status report') })
  await runtime.idle()
  const policy = runtime.store.settings().policy
  // The rule ticket b was accepted under changes, so its remote worker is told how; the one it was not is disabled, which tells no one.
  const rules = policy.rules.map(rule => rule.id === 'visual' ? { ...rule, enabled: false }
    : rule.id === 'copy' ? { ...rule, instruction: `${rule.instruction} Keep the wording short.` } : rule)
  await runtime.settings.save('policy', { ...policy, rules }, runtime.store.blockRevision('policy'), 'panel')
  await runtime.idle()
  // The accepted remote result ends the first ticket, which the main Session hears of.
  await host.complete(host.jobOf(a).jobId)
  expect(runtime.store.tickets.get(a)!.ended).toMatchObject({ outcome: 'completed' })
  return { a, b, refusal }
}

function walk(node: unknown, visit: (node: Record<string, unknown>, property?: string) => void, property?: string): void {
  if (Array.isArray(node)) { for (const item of node) walk(item, visit, property); return }
  if (!node || typeof node !== 'object') return
  const record = node as Record<string, unknown>
  visit(record, property)
  for (const [name, value] of Object.entries(record)) {
    const properties = name === 'properties' && value && typeof value === 'object' ? Object.entries(value) : undefined
    if (properties) for (const [child, schema] of properties) walk(schema, visit, child)
    else walk(value, visit, ['anyOf', 'oneOf', 'allOf', 'items'].includes(name) ? property : undefined)
  }
}

/**
 * Collect all model-visible text surfaces (prompt sections, tool schemas, errors, session inputs, and the prompts a ticket
 * runs remotely) with their owning module.
 */
function collect(host: Host, { a, b, refusal }: Awaited<ReturnType<typeof drive>>): Surface[] {
  const { runtime } = host
  const surfaces: Surface[] = []
  const config = runtime.prompts.current().config
  // The sections every role reads from the same text: the shared part and the team's own sections.
  const shared = new Set(['runtime/shared', 'communication', 'scope', 'delivery'])
  const roles = [['orchestrator', runtime.masterId], ['alice', runtime.businessSessionId()], ['superagent', superagentSessionId('pm')]] as const
  for (const [role, sessionId] of roles) {
    const parts = promptParts(config, role)
    for (const { name, text } of parts) {
      surfaces.push({ where: `${role} prompt ${name}`, owner: PROMPTS, role: shared.has(name) ? 'both' : role, text })
    }
    // The revision line, the execution environment, the Policy section and a specialist's persona come from the runtime.
    const generated = parts.reduce((text, part) => text.replace(part.text, ''), host.sections.get(sessionId)!({}))
    surfaces.push({ where: `${role} prompt from the runtime`, owner: SESSIONS, role, text: generated })
  }
  for (const [role, sessionId] of roles) {
    for (const tool of host.tools.get(sessionId)!.values()) {
      const descriptions = [tool.description]
      walk(tool.parameters, node => { if (typeof node.description === 'string') descriptions.push(node.description) })
      surfaces.push({ where: `${role} tool ${tool.name}`, owner: TOOLS, role, text: descriptions.join('\n') })
    }
  }
  // No Session carries a skill scope any more: the A2A cutover leaves Bob, Alice and PMs without workers' skills.
  for (const [, sessionId] of roles) expect(host.skills.get(sessionId)).toEqual([])
  surfaces.push({ where: 'alice tool orchestrator_reply error', owner: ERRORS, role: 'alice', text: refusal })
  for (const { text } of host.inputs.filter(input => input.sessionId === runtime.businessSessionId())) {
    const value = JSON.parse(text) as Record<string, unknown>
    const kind = String(value.kind ?? Object.keys(value)[0])
    const owner = kind === 'candidate' ? LINKS : NOTICES
    surfaces.push({ where: `alice input ${kind}`, owner, role: 'alice', text })
  }
  // The worker runs remotely: what its model reads is the prompt the executor submitted, and each prompt that continues it.
  for (const [id, strength] of [[a, 'explicit'], [b, 'inferred']] as const) {
    expect(runtime.store.tickets.get(id)!.mandate.strength).toBe(strength)
    const prompts = host.promptsOf(id)
    surfaces.push({ where: `worker input a2a launch (${strength})`, owner: EXECUTOR, role: 'worker', text: prompts[0]! })
    for (const text of prompts.slice(1)) {
      // A rendered Trigger, an orchestrator note, or a policy change: the three kinds of Input a running ticket receives.
      const trigger = (() => { try { return JSON.parse(text) as { trigger_id?: string } } catch { return undefined } })()
      const kind = trigger?.trigger_id ? 'trigger' : /^Note from the orchestrator/.test(text) ? 'note'
        : /^Policy change/.test(text) ? 'policy-changed' : /^Report the current ticket status/.test(text) ? 'status' : 'text'
      surfaces.push({ where: `worker input a2a continue (${kind})`, owner: EXECUTOR, role: 'worker', text })
    }
  }
  return surfaces
}

let host: Host
let sessions: Awaited<ReturnType<typeof drive>>
let surfaces: Surface[]
beforeAll(async () => {
  host = await start()
  sessions = await drive(host)
  surfaces = collect(host, sessions)
}, 30_000)
afterAll(async () => { await host?.stop() })
const sessionOf = (role: Role) => role === 'orchestrator' ? host.runtime.masterId
  : role === 'alice' ? host.runtime.businessSessionId() : superagentSessionId('pm')
const toolsOf = (role: Role) => host.tools.get(sessionOf(role))!

/** Check collected surfaces for unregistered tools, invalid enum options, legacy terms, banned phrases, and cross-role tool references. */
function failures(): Map<string, string> {
  const found = new Map<string, string>()
  const options = new Map<string, Set<string>>()
  const schemas = [...toolsOf('orchestrator').values(), ...toolsOf('alice').values(), ...toolsOf('superagent').values()].map(tool => tool.parameters)
  walk(schemas, (node, property) => {
    if (property && Array.isArray(node.enum)) options.set(property, new Set([...options.get(property) ?? [], ...node.enum.map(String)]))
  })
  for (const name of ['decision', 'purpose', 'kind']) expect(options.has(name), `${name} has options`).toBe(true)
  const tools = { orchestrator: new Set(toolsOf('orchestrator').keys()), alice: new Set(toolsOf('alice').keys()), superagent: new Set(toolsOf('superagent').keys()) }
  const registered = (token: string) => tools.orchestrator.has(token) || tools.alice.has(token) || tools.superagent.has(token)
  const variables = new Set(host.runtime.ticketEnvironment(host.runtime.store.tickets.get(sessions.a)!).map(variable => variable.key))
  for (const { where, owner, role, text } of surfaces) {
    const fail = (problem: string) => found.set(`${where}: ${problem}`, owner)
    for (const [token] of text.matchAll(/\borchestrator_[a-z_]+/g)) if (!registered(token)) fail(`${token} is not a tool`)
    // Model-facing text names an option as `name=value`; a colon in prose ("human action: send …") names none.
    for (const [, name, value] of text.matchAll(/\b([a-z_]+)=([a-z][a-z/-]*)/g)) {
      if (options.has(name!) && !options.get(name!)!.has(value!)) fail(`${name}=${value} is not an option`)
    }
    for (const [word, pattern] of LEGACY) if (pattern.test(text)) fail(`legacy word "${word}"`)
    for (const [rule, scope, phrase] of BANNED) if (scope.test(where) && phrase.test(text)) fail(`breaks "${rule}"`)
    for (const [name] of text.matchAll(/\bDSH_SUPERAGENT_[A-Z][A-Z_]*[A-Z]\b/g)) if (!variables.has(name)) fail(`${name} is not a variable`)
    // A ticket's or worker's state is a card state; a report state is named with the word report.
    const states = [...text.matchAll(/\b([a-z]+(?:\/[a-z]+)*) (?:tickets?|workers?)\b/g), ...text.matchAll(/\b(?:tickets?|workers?) (?:is|are)(?: still)? ([a-z]+)\b/g)]
    for (const [phrase, word] of states) {
      if (word!.split('/').some(part => REPORT_WORDS.test(part)) && !(TICKET_STATES as readonly string[]).includes(word!)) fail(`"${phrase}" is not a card state`)
    }
    for (const [phrase] of text.matchAll(/\bwait(?:ing)? for (?:ready|waiting|blocked|failed)\b(?! report)/g)) fail(`"${phrase}" names a report state without report`)
    for (const [found] of text.matchAll(/\b(?:ticket|trigger|decision|prompts|prompt-preview|models|feishu|github)\/[^\s"'`,;)\]]*/g)) {
      const name = found.replace(/[.:]+$/, '')
      if (!RESOURCE_NAMES.some(pattern => pattern.test(name))) fail(`${name} is not a resource orchestrator_read reads`)
    }
    // Text only one role reads names another role's tools only in a sentence that says the other role uses them.
    const checkedRole = role === 'orchestrator' || role === 'alice' || role === 'superagent' ? role : undefined
    const namesOther = checkedRole === 'orchestrator' ? /\b(alice|superagents?|specialists?|teams?)\b/i
      : checkedRole === 'alice' ? /\b(bob|orchestrator|main session)\b/i
        : /\b(alice|bob|orchestrator|main session)\b/i
    for (const sentence of sentences(text)) {
      for (const [, count] of sentence.matchAll(/\b(\d+)[- ]words?\b/g)) {
        const limit = /routing/i.test(sentence) ? NOTE_WORDS : IM_WORDS
        if (Number(count) !== limit) fail(`"${count} words" is not ${limit}`)
      }
      for (const [token] of checkedRole && !namesOther.test(sentence) ? sentence.matchAll(/\borchestrator_[a-z_]+/g) : []) {
        if (!checkedRole || !registered(token) || tools[checkedRole].has(token)) continue
        fail(`tells the ${checkedRole} to use ${token}, which it does not have`)
      }
    }
  }
  return found
}

it('collects Bob, Alice and PM tools, prompts and inputs, and the prompt a ticket runs remotely', () => {
  expect([...toolsOf('alice').keys()]).toEqual(expect.arrayContaining(['orchestrator_route', 'orchestrator_eval_decide', 'orchestrator_reply']))
  expect([...toolsOf('orchestrator').keys()]).toEqual(expect.arrayContaining(['orchestrator_read', 'orchestrator_settings_save',
    'orchestrator_prompts_save', 'lead_team_create_superagent', 'lead_team_promote_session', 'lead_team_rotate_session',
    'organization_promote_workspace']))
  for (const name of ['lead_team_promote_session', 'lead_team_rotate_session']) {
    expect(toolsOf('alice').has(name), name).toBe(false)
    expect(toolsOf('superagent').has(name), name).toBe(false)
  }
  for (const name of ['orchestrator_route', 'orchestrator_eval_decide', 'orchestrator_reply']) {
    expect(toolsOf('orchestrator').has(name), name).toBe(false)
  }
  // The one routing tool takes the place of four.
  for (const name of ['orchestrator_ticket_accept', 'orchestrator_ticket_attach', 'orchestrator_ticket_stop', 'orchestrator_trigger_ignore']) {
    expect(toolsOf('alice').has(name)).toBe(false)
  }
  // A resident specialist orchestrates its group and dispatches with 1ACP's own coordinator tools; it has no execution
  // tools itself and does not route for Alice. The retired proxy tools must not reappear on this surface.
  expect([...toolsOf('superagent').keys()]).toEqual(expect.arrayContaining(['superagent_team_add_member', 'superagent_team_remove_member',
    'superagent_team_spawn_subagent']))
  expect(toolsOf('alice').has('superagent_team_spawn_subagent')).toBe(false)
  for (const name of ['superagent_team_message', 'superagent_team_read', 'superagent_team_report', 'superagent_team_propose',
    'superagent_team_dispatch', 'superagent_delegate', 'superagent_ticket_inspect', 'superagent_ticket_approve', 'superagent_targets',
    'superagent_exemplar_capture', 'superagent_exemplars', 'superagent_companion_note']) {
    expect(toolsOf('superagent').has(name), name).toBe(false)
  }
  for (const name of ['orchestrator_route', 'orchestrator_reply', 'orchestrator_report']) {
    expect(toolsOf('superagent').has(name)).toBe(false)
  }
  const wheres = new Set(surfaces.map(surface => surface.where))
  for (const where of ['orchestrator prompt runtime/orchestrator', 'alice prompt runtime/dispatch', 'alice prompt runtime/admission',
    'alice prompt runtime/handoff', 'superagent prompt runtime/superagent', 'superagent prompt runtime/handoff',
    'alice input candidate', 'alice input thread_unrelated', 'alice input ticket_ended', 'alice input settings_saved', 'alice input follow_up',
    'worker input a2a launch (explicit)', 'worker input a2a launch (inferred)', 'worker input a2a continue (trigger)',
    'worker input a2a continue (note)', 'worker input a2a continue (policy-changed)', 'worker input a2a continue (status)',
    'alice tool orchestrator_reply error']) expect(wheres).toContain(where)
  // Bob never receives business dispatch, admission, or policy sections.
  for (const absent of ['orchestrator prompt runtime/dispatch', 'orchestrator prompt runtime/admission', 'orchestrator prompt runtime/handoff']) {
    expect(wheres).not.toContain(absent)
  }
  expect(sessions.refusal).not.toBe('')
})

/**
 * The retired specialist proxy tools. Step 1 deleted them: a specialist dispatches with 1ACP's `task_dispatch`, reviews with
 * `task_review`, answers approvals with `approval_list` / `approval_answer`, lists targets with `target_list` and captures
 * exemplars with `exemplar_capture`. No prompt, skill, document or source file may name one again, because naming a tool no
 * Session has is exactly the drift that makes a model call it and lose its turn.
 */
const RETIRED_PROXY_TOOLS = ['superagent_delegate', 'superagent_ticket_inspect', 'superagent_ticket_approve', 'superagent_ticket_reopen',
  'superagent_ticket_stop_or_escalate', 'superagent_targets', 'superagent_exemplar_capture', 'superagent_exemplars',
  'superagent_companion_note', 'superagent_team_message', 'superagent_team_read', 'superagent_team_report',
  'superagent_team_propose', 'superagent_team_dispatch', 'lead_team_wait'] as const
/** Every text file under the model-facing and documentation roots, relative to the project root. */
function repositoryText(root: string, directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const path = `${directory}/${entry.name}`
    if (entry.isDirectory()) return repositoryText(root, path)
    return /\.(?:ts|tsx|md|json)$/.test(entry.name) ? [path] : []
  })
}

it('never names a retired specialist proxy or local team tool in src, prompts, skills or docs', () => {
  const root = process.cwd()
  const hits = ['src', 'prompts', 'skills', 'docs'].flatMap(directory => repositoryText(root, directory))
    .flatMap(file => {
      const text = readFileSync(join(root, file), 'utf8')
      return RETIRED_PROXY_TOOLS.filter(name => text.includes(name)).map(name => `${file}: ${name}`)
    })
  expect(hits, 'a retired specialist proxy or local team tool is still named; use the inherited room_* and task_* tools instead').toEqual([])
})

it('names only registered tools, schema options, environment variables and glossary words, with the enforced word limits', () => {
  const found = failures(), known = new Map(KNOWN_FAILURES.map(([owner, failure]) => [failure, owner]))
  const drift = [...found].filter(([failure]) => !known.has(failure)).map(([failure, owner]) => `${owner}: ${failure}`)
  const fixed = [...known].filter(([failure]) => !found.has(failure))
    .map(([failure, owner]) => `${owner}: ${failure} (fixed: drop it from KNOWN_FAILURES)`)
  expect([...drift, ...fixed], 'model-facing text differs from KNOWN_FAILURES; each line starts with the owner of the text').toEqual([])
})

it('enforces the word limits the text states', async () => {
  expect(checkedImText(words(IM_WORDS))).toBe(words(IM_WORDS))
  expect(() => checkedImText(words(IM_WORDS + 1))).toThrow(`maximum is ${IM_WORDS}`)
  const attach = (note: string) =>
    host.run(host.runtime.businessSessionId(), 'orchestrator_route', { decisions: [{ kind: 'attach', ticket_id: 'unknown', trigger_id: 'unknown', note }] })
  // A note over the limit refuses its item alone; one at the limit goes on to the Engine, which knows no such ticket.
  expect(await attach(words(NOTE_WORDS + 1))).toEqual({ results: [expect.objectContaining({ refused: expect.stringContaining(`${NOTE_WORDS} words`) })] })
  expect(await attach(words(NOTE_WORDS))).toEqual({ results: [expect.objectContaining({ refused: expect.stringMatching(/Unknown (ticket|trigger)/) })] })
})

/** The enabled rules' lines of the main Session's Policy section, as the settings hold them now. */
const ruleLines = () => host.runtime.store.settings().policy.rules.filter(rule => rule.enabled).map(rule => `- ${rule.name} (${rule.id}): ${rule.instruction}`)
it.each(['orchestrator', 'alice', 'superagent'] as const)('keeps the %s within its character budget', role => {
  const ids = [sessionOf(role)]
  // Strip machine-dependent variable values (such as directory paths), and the team's rules, before measuring prompt length.
  const builtIn = (text: string) => ruleLines().reduce((rest, line) => rest.replace(line, ''), text).replace(/ = "[^"\n]*"/g, ' = ""')
  const prompt = Math.max(...ids.map(id => builtIn(host.sections.get(id)!({})).length))
  const definitions = [...toolsOf(role).values()].map(({ name, description, parameters }) => ({ name, description, parameters }))
  const tools = JSON.stringify(definitions).length
  expect(prompt + tools, `${prompt} characters of prompt and ${tools} of tools`).toBeLessThanOrEqual(BUDGET[role])
})

it('keeps the routing rules in dispatch, which says Alice may accept the rest of a stop message as new work', () => {
  const route = toolsOf('alice').get('orchestrator_route')!.description
  const dispatch = surfaces.find(surface => surface.where === 'alice prompt runtime/dispatch')!.text
  expect(dispatch).toContain('you may accept the rest of the message as new work')
  expect(dispatch).toContain('decide those whose card already settles them in one orchestrator_route call')
  expect(route).not.toMatch(/needs a new ticket on another explicit instruction/)
})

it('lists in Alice\'s Policy section exactly the enabled rules, as the drive\'s save left them, and omits Policy from Bob', () => {
  const bobText = host.sections.get(host.runtime.masterId)!({})
  expect(bobText).not.toContain('## Policy')
  const text = host.sections.get(host.runtime.businessSessionId())!({}), at = text.indexOf('## Policy'), end = text.indexOf('\n\n', at)
  // The Policy section is the last one: nothing follows it, so it may end the prompt rather than a blank line.
  const listed = text.slice(at, end < 0 ? undefined : end).split('\n').filter(line => line.startsWith('- '))
  expect(listed).toEqual(ruleLines())
  // The drive disabled the visual rule and changed the copy rule's instruction.
  expect(listed).toEqual([expect.stringMatching(/^- .* \(copy\): .*Keep the wording short\.$/)])
})
