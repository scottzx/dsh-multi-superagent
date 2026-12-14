import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentModel, agentEvents, installModelSelection, modelSelectionProjectionDefinition, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { SessionId, buildSessionHeader, type EpochHeader, type Session, type SessionEvent, type SessionLogOffset } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId, createUserMessage } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel, readModelCatalog } from '../src/app/role-models.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })

async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  const saveSelection = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  ctx.reflect.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') }),
    saveSelection,
  })
  const events: SessionEvent[] = []
  const sessionId = SessionId('role-model')
  let projection = modelSelectionProjectionDefinition.init(buildSessionHeader(sessionId), 0 as SessionLogOffset)
  let latestHeader: EpochHeader | undefined
  const session = {
    id: sessionId,
    get seq() { return events.length },
    snapshotEvents: () => [...events],
    requestHeader: () => latestHeader,
    append(type: string, data: unknown) {
      const event = { seq: events.length, time: Date.now(), type, data } as SessionEvent
      events.push(event)
      if (type === 'request/header') latestHeader = (data as { header: EpochHeader }).header
      projection = modelSelectionProjectionDefinition.apply(projection, event)
      return event
    },
  } as unknown as Session
  const hostDefaults = { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') }
  const model = new AgentModel(() => projection, session, hostDefaults)
  const agent = { id: session.id, ctx, session, model, options: hostDefaults } as unknown as Agent
  installModelSelection(ctx)
  const record = (selection: ModelSelection) => {
    session.append('request/header', { header: { config: selection }, reason: 'initial' })
  }
  return { ctx, agent, resolve, flush, saveSelection, record }
}

it('selects the role model on the agent without mutating the host default', async () => {
  const { ctx, agent, record, flush, saveSelection } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect(agent.model.current()).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  expect(saveSelection).not.toHaveBeenCalled()
  record({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.model.current()).toEqual({ provider: 'worker-provider', model: 'worker-model' })
})

it('lets a later explicit selection win and emits a model-switch notice on the next step', async () => {
  const { ctx, agent, record } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  record({ provider: 'worker', model: 'one' })
  const manual: ModelSelection = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  agent.model.select(manual)
  expect(agent.model.current()).toEqual(manual)
  const input = [createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } })]
  const decision = await agentEvents(ctx, agent).waterfall('agent/pre-step', {
    messages: input,
    turn: 2,
    step: 1,
    signal: new AbortController().signal,
    modelSelection: manual,
  }, async () => ({ kind: 'enter' as const, messages: input }))
  expect(decision.kind).toBe('enter')
  if (decision.kind === 'enter') {
    expect(decision.messages).toHaveLength(2)
    expect(decision.messages[1]!.source).toMatchObject({ kind: 'model-selection' })
  }
})

it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing: ModelSelection = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
  expect(agent.model.current()).toEqual(existing)
})

it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  expect(agent.model.current()).toMatchObject({ provider: 'host', model: 'default', reasoningEffort: 'high' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})

it('assembles the live model catalog from ctx.llm and isolates provider failures', async () => {
  const ctx = new Context(); contexts.push(ctx)
  ctx.reflect.provide('agentDefaultModel', {
    currentSelection: () => ({ provider: 'alpha', model: 'a1' }),
  })
  ctx.reflect.provide('llm', {
    listProviders: () => [{ id: 'alpha', name: 'Alpha' }, { id: 'broken', name: 'Broken' }],
    listModels: async (provider: string) => {
      if (provider === 'broken') throw new Error('provider offline')
      return [{ provider: 'alpha', id: 'a1', name: 'Alpha One' }]
    },
    resolveModelInfo: async (provider: string, model: string) => ({
      provider,
      id: model,
      name: 'Alpha One',
      reasoning: { efforts: [{ id: ReasoningEffortId('high'), name: 'High' }], defaultEffort: ReasoningEffortId('high') },
    }),
  })
  expect(await readModelCatalog(ctx)).toEqual({
    default: { provider: 'alpha', model: 'a1' },
    routableProviders: ['alpha', 'broken'],
    groups: [{
      id: 'alpha',
      name: 'Alpha',
      models: [{
        id: 'a1',
        name: 'Alpha One',
        reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
      }],
    }],
    failures: [{ provider: 'broken', message: 'provider offline' }],
  })
})
