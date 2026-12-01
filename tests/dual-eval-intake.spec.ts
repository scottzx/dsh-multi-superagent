/** Track 2 intake: policy routing hints, assessment routing audits, and tool-level Business Lead handoffs. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AssessmentSchema, MasterAssessor, type AssessorHost, type IntakeRouting } from '../src/app/assessment.ts'
import { builtInPart, defaultPrompts, policySection } from '../src/app/prompts.ts'
import { decisionView, snapshot } from '../src/app/views/records.ts'
import { composePrompt } from '../src/app/prompts.ts'
import { Engine, MemoryRepositories, UserError, type Decision, type Executor, type Policy, type Trigger } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'
import { RuleSchema, SettingsSchema, assessmentOutcome, policyVersion } from '../src/policy.ts'
import { CHAT, feishu, startRuntime, type Host } from './fixtures/host.ts'
import { testDeployment } from './fixtures/deployment.ts'

const direction = { implementation_requested: true, target_basis: 'specified', requires_design_decision: false, evidence: 'the message names the change' }

describe('Track 2 policy and assessment schemas', () => {
  const rule = { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Fix typos.' }

  it('parses rules without a routing target as before, keeps a valid one, rejects invalid values, and leaves settings/version behavior intact', () => {
    const legacy = RuleSchema.parse(rule)
    expect(legacy).toEqual(rule)
    expect(legacy).not.toHaveProperty('targetSuperagentId')
    const routed = RuleSchema.parse({ ...rule, targetSuperagentId: 'business-lead' })
    expect(routed.targetSuperagentId).toBe('business-lead')
    for (const bad of [42, '', '   ', null]) expect(RuleSchema.safeParse({ ...rule, targetSuperagentId: bad }).success).toBe(false)
    // Save shapes made before the field existed still parse, and a rule saved with it round-trips through SettingsSchema.
    const before = SettingsSchema.parse({ policy: { rules: [rule] } })
    const after = SettingsSchema.parse({ policy: { rules: [routed] } })
    expect(after.policy.rules[0]).toEqual(routed)
    expect(policyVersion(before)).toBeTruthy()
    // Routing is part of what authorizes work: adding or changing it moves the policy version, nothing else does.
    expect(policyVersion(after)).not.toBe(policyVersion(before))
    expect(policyVersion(SettingsSchema.parse({ ...after, paused: true }))).toBe(policyVersion(after))
    expect(policyVersion(SettingsSchema.parse({ ...before, eval: { ...before.eval, timeoutSeconds: 300 } }))).toBe(policyVersion(before))
  })

  it('renders an enabled rule\'s Business Lead in the main Session\'s Policy section, and omits disabled or unrouted rules', () => {
    const settings = SettingsSchema.parse({ policy: { rules: [
      { ...rule, targetSuperagentId: 'business-lead' },
      { id: 'visual', name: 'Visual fixes', enabled: false, instruction: 'Fix colors.', targetSuperagentId: 'retired-lead' },
      { id: 'scope', name: 'Scope fixes', enabled: true, instruction: 'Fix scope.' },
    ] } })
    const config = defaultPrompts()
    const section = policySection(settings, config)
    expect(section.key).toBe('runtime/policy')
    const expected = '- Copy fixes (copy): Fix typos. (route -> business-lead)\n- Scope fixes (scope): Fix scope.'
    const template = builtInPart(section.key)!.text
    expect(template).toContain('{rules}')
    expect(section.text).toBe(template.replace('{version}', policyVersion(settings)).replace('{mode}', settings.eval.mode).replace('{rules}', expected))
    expect(section.text).toContain('(route -> business-lead)')
    expect(section.text).not.toContain('retired-lead')
    expect(section.text).not.toMatch(/- Visual fixes/)
    // The generated section still ends the main Session's prompt, as in prompts.spec.ts.
    expect(composePrompt(config, 'orchestrator', undefined, section).endsWith(section.text)).toBe(true)
  })

  it('accepts a valid target_superagent_id in an assessment and records it in the Decision audit', () => {
    const settings = SettingsSchema.parse({ eval: { mode: 'auto' }, policy: { rules: [rule] } })
    const base = { decision: 'accept' as const, rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'typo' }],
      direction, title: 'Fix copy', worktree_name: 'fix-copy', scope: 'small', reason: 'asked', intent_evidence: 'quote' }
    const parsed = AssessmentSchema.parse({ ...base, target_superagent_id: 'business-lead' })
    expect(parsed.target_superagent_id).toBe('business-lead')
    expect(AssessmentSchema.safeParse({ ...base, target_superagent_id: 17 }).success).toBe(false)
    expect(AssessmentSchema.safeParse({ ...base, target_superagent_id: { id: 'business-lead' } }).success).toBe(false)
    const outcome = assessmentOutcome({ ...base, target_superagent_id: 'business-lead' }, settings, 'inferred')
    expect(outcome).toMatchObject({ kind: 'accept', audit: { targetSuperagentId: 'business-lead' } })
    expect(assessmentOutcome(base, settings, 'inferred').audit).not.toHaveProperty('targetSuperagentId')
    // A non-accept assessment never carries routing audit, even when the model supplied a target.
    const ignored = { ...base, decision: 'ignore' as const, reason: 'not needed' }
    expect(assessmentOutcome({ ...ignored, target_superagent_id: 'business-lead' }, settings, 'inferred').audit)
      .not.toHaveProperty('targetSuperagentId')
  })
})

describe('MasterAssessor routing audit', () => {
  function setup() {
    const settings = SettingsSchema.parse({ eval: { mode: 'auto' },
      policy: { rules: [{ id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Fix typos.' }] } })
    const repo = new MemoryRepositories()
    let engine!: Engine
    const host: AssessorHost = {
      get engine() { return engine },
      commands: {} as Commands, deployment: testDeployment(),
      effects: { enqueue: () => {}, handle: () => {} }, settings: () => settings, paused: () => false,
      threadContext: () => undefined, deliver: async () => {}, candidateCard: async () => ({}),
    }
    const assessor = new MasterAssessor(host)
    const policy: Policy = { version: 'v1', paused: false, evalTimeoutMs: 600_000,
      gate: () => ({ admissible: true, strength: 'inferred', basis: { via: 'followup' } }),
      revalidate: () => true, admitsInferred: rules => rules.length > 0 }
    const executor: Executor = { start: async () => {}, deliver: async () => {}, stop: async () => {} }
    const scope = { scope: () => ({ listened: true as const, observed: true }) }
    const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
    engine = new Engine({ repo, policy: () => policy, scope, assessor, executor, outbox })
    return { engine, assessor, settings, repo }
  }
  const trigger: Trigger = { id: 'candidate-1', source: 'probe', threads: [{ source: 'probe', id: 'x' }],
    actor: { source: 'probe', id: 'alice' }, human: true, at: '2026-09-09T00:00:00.000Z', text: 'Fix the label', meta: {} }
  const result = AssessmentSchema.parse({ decision: 'accept', rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'typo' }],
    direction, title: 'Fix copy', worktree_name: 'fix-copy', scope: 'small', reason: 'asked', intent_evidence: 'quote' })

  it('merges the resolved routing object into the assessment audit that Engine.decide records', async () => {
    const { engine, assessor, repo } = setup()
    engine.receive(trigger); engine.evaluateDue()
    const routing: IntakeRouting = { targetSuperagentId: 'business-lead', targetSuperagentName: 'Business Lead',
      routedTeamId: 'lead-team', handoffId: 'message-1' }
    const decide = vi.spyOn(engine, 'decide')
    const decision = await assessor.decide(trigger.id, result, undefined, routing)
    expect(decision).toMatchObject({ state: 'accept', ticket_id: expect.any(String) })
    expect(decide).toHaveBeenCalledTimes(1)
    expect(decide.mock.calls[0]![1]).toMatchObject({ kind: 'accept', audit: routing })
    const recorded = decide.mock.results[0]!.value as Decision
    expect(recorded.audit).toMatchObject(routing)
    expect(repo.decisions.get(recorded.id)!.audit).toMatchObject(routing)
  })

  it('never attaches routing audit to a non-accept decision, even when routing is supplied', async () => {
    const { engine, assessor, repo } = setup()
    engine.receive(trigger); engine.evaluateDue()
    const routing: IntakeRouting = { targetSuperagentId: 'business-lead', routedTeamId: 'lead-team' }
    const ignore = AssessmentSchema.parse({ ...result, decision: 'ignore', reason: 'not needed',
      rule_assessments: [{ rule_id: 'copy', matched: false, reason: 'no match' }] })
    const decided = await assessor.decide(trigger.id, ignore, undefined, routing)
    expect(decided.state).toBe('ignore')
    const disposition = repo.triggers.disposition(trigger.id)!
    const decision = repo.decisions.get(disposition.decisionId!)!
    expect(decision.kind).toBe('ignore')
    expect(decision.audit).not.toHaveProperty('targetSuperagentId')
    expect(decision.audit).not.toHaveProperty('routedTeamId')
  })
})

describe('Track 2 tool-level intake routing', () => {
  let h: Host
  beforeEach(async () => { h = await startRuntime() })
  afterEach(async () => { await h.stop() })

  const leadId = 'business-lead'
  const registerLead = (disabled = false) => {
    h.runtime.engine.addSuperagent({ id: leadId, name: 'Business Lead', role: 'specialist', createdAt: '',
      ...disabled ? { disabled: { at: new Date().toISOString(), by: 'me' } } : {} })
    // A group this lead owns takes precedence over the standing all-hands group.
    h.runtime.engine.addTeam({ id: 'lead-team', name: 'Lead group', kind: 'group', memberIds: [leadId], leadId, createdAt: '' })
  }
  const view = () => snapshot({ store: h.runtime.store, sources: h.runtime.sources, links: h.runtime.links() })
  const decisionDetails = (ticketId: string) => {
    const ticket = h.runtime.store.tickets.get(ticketId)
    if (!ticket?.decisionId) throw new Error(`No Decision for ticket ${ticketId}`)
    const decision = h.runtime.store.decisions.get(ticket.decisionId)
    if (!decision) throw new Error(`No stored Decision ${ticket.decisionId}`)
    return decisionView(view(), decision)
  }
  const messageCount = () => h.runtime.engine.openTeams().reduce((count, team) => count + h.runtime.engine.messages(team.id).length, 0)
  const explicit = (id: string) => feishu(id, '@bot fix the title', { chat_id: CHAT })
  const proactive = (id: string) => feishu(id, '把标题改短一点', { mentions: [] })
  const addCandidate = async (trigger: Trigger) => { h.runtime.receive(trigger); await h.runtime.idle() }
  const routeAccept = async (triggerId: string, target?: string) => {
    const { results } = await h.runTool(h.runtime.masterId, 'orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: triggerId,
      title: 'Fix title', worktree_name: 'fix-title', acknowledgement: '收到。', ...target ? { target_superagent_id: target } : {} }] }) as
      { results: Record<string, unknown>[] }
    return results[0]!
  }
  const evalAccept = async (triggerId: string, target?: string) => h.runTool(h.runtime.masterId, 'orchestrator_eval_decide', {
    trigger_id: triggerId, decision: 'accept', title: 'Retitle', worktree_name: 'retitle', scope: 'short title',
    reason: 'asked', intent_evidence: 'quoted', acknowledgement: '收到。',
    rule_assessments: [{ rule_id: 'copy', matched: true, reason: 'copy change' }, { rule_id: 'visual', matched: false, reason: 'not visual' }],
    direction, ...target ? { target_superagent_id: target } : {},
  })
  const assertRouted = (result: Record<string, unknown>, handoffId: string) => {
    expect(result).toMatchObject({ target_superagent_id: leadId, routed_team_id: 'lead-team', handoff_id: handoffId })
    const messages = h.runtime.engine.messages('lead-team')
    const handoff = messages.find(message => message.id === handoffId)
    expect(handoff).toMatchObject({ id: handoffId, teamId: 'lead-team', text: expect.stringContaining('Intake handoff:') })
    expect(handoff!.mentions).toEqual([leadId])
    expect(h.runtime.engine.inbox(leadId).some(item => item.messageId === handoffId)).toBe(true)
    const ticketId = (result.ticket as { ticket_id: string }).ticket_id
    expect(h.runtime.store.tickets.get(ticketId)!.title).toBeTruthy()
    expect(handoff!.text).toContain(`ticket_id: ${ticketId}`)
    expect(decisionDetails(ticketId)).toMatchObject({ kind: 'accept', targetSuperagentId: leadId,
      targetSuperagentName: 'Business Lead', routedTeamId: 'lead-team' })
  }

  it('routes an explicit accept through orchestrator_route, creates a Ticket, hands off to the lead and audits the routing', async () => {
    registerLead()
    const handOff = vi.spyOn(h.runtime.engine, 'handOffTeam')
    const trigger = explicit('1')
    await addCandidate(trigger)
    const result = await routeAccept(trigger.id, leadId)
    expect(result).toMatchObject({ decision: 'accept', ticket: expect.objectContaining({ ticket_id: expect.any(String) }) })
    expect(handOff).toHaveBeenCalledTimes(1)
    const handoffId = handOff.mock.results[0]!.value.id
    expect(result.handoff_id).toBe(handoffId)
    expect(handOff.mock.calls[0]![1]).toContain(`trigger_id: ${trigger.id}`)
    assertRouted(result, handoffId)
  })

  it('routes an inferred accept through orchestrator_eval_decide with the same handoff and Decision audit', async () => {
    registerLead()
    const handOff = vi.spyOn(h.runtime.engine, 'handOffTeam')
    const trigger = proactive('2')
    await addCandidate(trigger)
    const result = await evalAccept(trigger.id, leadId) as Record<string, unknown>
    expect(result).toMatchObject({ decision: 'accept', ticket: expect.objectContaining({ ticket_id: expect.any(String) }) })
    expect(handOff).toHaveBeenCalledTimes(1)
    const handoffId = handOff.mock.results[0]!.value.id
    expect(handOff.mock.calls[0]![1]).toContain(`trigger_id: ${trigger.id}`)
    assertRouted(result, handoffId)
  })

  it('refuses an unknown or disabled lead through both intake tools with the corresponding UserError', async () => {
    const first = explicit('3'), second = explicit('4')
    await addCandidate(first); await addCandidate(second)
    const unknown = await routeAccept(first.id, 'ghost-lead')
    expect(unknown).toMatchObject({ kind: 'accept', refused: new UserError('unknownSuperagent', { superagent: 'ghost-lead' }).message })
    await expect(evalAccept(first.id, 'ghost-lead')).rejects.toThrow(new UserError('unknownSuperagent', { superagent: 'ghost-lead' }))

    registerLead(true)
    const disabledError = new UserError('superagentDisabled', { superagent: leadId })
    const disabled = await routeAccept(second.id, leadId)
    expect(disabled).toMatchObject({ kind: 'accept', refused: disabledError.message })
    await expect(evalAccept(second.id, leadId)).rejects.toThrow(disabledError)
    expect(h.runtime.store.tickets.list()).toEqual([])
    expect(messageCount()).toBe(0)
  })

  it('keeps local behavior unchanged when no lead is named: no handoff, no routing result fields and no routing audit', async () => {
    registerLead()
    const send = vi.spyOn(h.runtime.engine, 'sendTeamMessage')
    const handOff = vi.spyOn(h.runtime.engine, 'handOffTeam')
    const first = explicit('5'), second = proactive('6')
    await addCandidate(first); await addCandidate(second)
    const before = messageCount()

    const routed = await routeAccept(first.id)
    expect(routed).toMatchObject({ decision: 'accept', ticket: expect.objectContaining({ ticket_id: expect.any(String) }) })
    for (const field of ['target_superagent_id', 'routed_team_id', 'handoff_id']) expect(routed).not.toHaveProperty(field)
    const evaluated = await evalAccept(second.id) as Record<string, unknown>
    expect(evaluated).toMatchObject({ decision: 'accept', ticket: expect.objectContaining({ ticket_id: expect.any(String) }) })
    for (const field of ['target_superagent_id', 'routed_team_id', 'handoff_id']) expect(evaluated).not.toHaveProperty(field)

    expect(send).not.toHaveBeenCalled()
    expect(handOff).not.toHaveBeenCalled()
    expect(messageCount()).toBe(before)
    for (const result of [routed, evaluated]) {
      const details = decisionDetails((result.ticket as { ticket_id: string }).ticket_id)
      expect(details.kind).toBe('accept')
      for (const field of ['targetSuperagentId', 'targetSuperagentName', 'routedTeamId']) expect(details).not.toHaveProperty(field)
    }
  })

  it('replays an accepted route with a target from its stored audit without a second handoff, inbox item or team', async () => {
    registerLead()
    const addTeam = vi.spyOn(h.runtime.engine, 'addTeam')
    const handOff = vi.spyOn(h.runtime.engine, 'handOffTeam')
    const send = vi.spyOn(h.runtime.engine, 'sendTeamMessage')
    const trigger = explicit('7')
    await addCandidate(trigger)

    const first = await routeAccept(trigger.id, leadId)
    const ticketId = (first.ticket as { ticket_id: string }).ticket_id
    const teamsBefore = h.runtime.engine.openTeams().length
    const messagesBefore = h.runtime.engine.messages('lead-team').length
    const inboxBefore = h.runtime.engine.inbox(leadId).length
    const second = await routeAccept(trigger.id, leadId)

    expect(second).toMatchObject({ decision: 'accept', reason: expect.stringContaining('Already accepted'),
      target_superagent_id: leadId, routed_team_id: 'lead-team' })
    expect(second).not.toHaveProperty('handoff_id')
    expect((second.ticket as { ticket_id: string }).ticket_id).toBe(ticketId)
    expect(handOff).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(addTeam).not.toHaveBeenCalled()
    expect(h.runtime.engine.openTeams()).toHaveLength(teamsBefore)
    expect(h.runtime.engine.messages('lead-team')).toHaveLength(messagesBefore)
    expect(h.runtime.engine.inbox(leadId)).toHaveLength(inboxBefore)
    expect(decisionDetails(ticketId)).toMatchObject({ kind: 'accept', targetSuperagentId: leadId, routedTeamId: 'lead-team' })

    // The same holds when the first accept had to create a direct team: the stored team id is reused, not recreated.
    // A superagent saved without the Engine's all-hands hook has no open team, so the first accept makes a direct team.
    h.runtime.store.team.superagents.save({ id: 'solo', name: 'Solo Lead', role: 'specialist', createdAt: '' })
    const direct = explicit('8')
    await addCandidate(direct)
    const created = await routeAccept(direct.id, 'solo')
    const createdTeams = h.runtime.engine.openTeams().length
    const createdMessages = h.runtime.engine.messages(String(created.routed_team_id)).length
    const replayed = await routeAccept(direct.id, 'solo')
    expect(replayed).toMatchObject({ target_superagent_id: 'solo', routed_team_id: created.routed_team_id })
    expect(replayed).not.toHaveProperty('handoff_id')
    expect(addTeam).toHaveBeenCalledTimes(1)
    expect(h.runtime.engine.openTeams()).toHaveLength(createdTeams)
    expect(h.runtime.engine.messages(String(created.routed_team_id))).toHaveLength(createdMessages)
  })

  it('never creates a team or ticket when the accept with a target is refused by the gate', async () => {
    registerLead()
    const addTeam = vi.spyOn(h.runtime.engine, 'addTeam')
    const trigger = proactive('11')
    await addCandidate(trigger)
    const beforeMessages = messageCount()
    const refused = await routeAccept(trigger.id, leadId)
    expect(refused).toMatchObject({ kind: 'accept', refused: expect.any(String) })
    expect(addTeam).not.toHaveBeenCalled()
    expect(h.runtime.store.tickets.list()).toEqual([])
    expect(messageCount()).toBe(beforeMessages)
  })

  it('distinguishes a human routing target from an unknown superagent', async () => {
    const trigger = explicit('12')
    await addCandidate(trigger)
    const refused = await routeAccept(trigger.id, 'me')
    expect(refused).toMatchObject({ kind: 'accept', refused: new UserError('humanNotRoutable', { superagent: 'me' }).message })
    expect(h.runtime.store.tickets.list()).toEqual([])
  })

  it('refuses a routing target on a non-accept assessment without a team, ticket or routing audit', async () => {
    registerLead()
    const addTeam = vi.spyOn(h.runtime.engine, 'addTeam')
    const first = proactive('9'), second = proactive('10')
    await addCandidate(first); await addCandidate(second)
    const refused = { decision: 'ignore', title: 'No work', scope: 'short', reason: 'needs no ticket',
      rule_assessments: [{ rule_id: 'copy', matched: false, reason: 'no copy change' }, { rule_id: 'visual', matched: false, reason: 'no visual change' }],
      direction, target_superagent_id: leadId }
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_eval_decide', { trigger_id: first.id, ...refused }))
      .rejects.toThrow(new UserError('targetOnNonAccept'))
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_eval_decide', { trigger_id: second.id, ...refused, decision: 'unavailable' }))
      .rejects.toThrow(new UserError('targetOnNonAccept'))
    expect(addTeam).not.toHaveBeenCalled()
    expect(h.runtime.store.tickets.list()).toEqual([])
    expect(h.runtime.store.triggers.disposition(first.id)?.decisionId).toBeUndefined()
    expect(h.runtime.store.triggers.disposition(second.id)?.decisionId).toBeUndefined()
  })
})
