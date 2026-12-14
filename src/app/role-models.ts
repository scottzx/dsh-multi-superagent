/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'
import type { ModelCatalog, ModelCatalogFailure, ModelCatalogGroup, ModelCatalogModel } from './api.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Assemble the live provider/model catalog from `ctx.llm` and the optional host `agentDefaultModel` service. */
export async function readModelCatalog(ctx: Context): Promise<ModelCatalog> {
  const providers = ctx.llm.listProviders()
  const groups: ModelCatalogGroup[] = []
  const failures: ModelCatalogFailure[] = []
  const results = await Promise.all(providers.map(async provider => {
    try {
      const listed = await ctx.llm.listModels(provider.id)
      const models = await Promise.all(listed.map(async entry => {
        let reasoning: ModelCatalogModel['reasoning']
        if (typeof ctx.llm.resolveModelInfo === 'function') {
          try {
            const resolved = await ctx.llm.resolveModelInfo(provider.id, entry.id)
            if (resolved.reasoning) {
              reasoning = {
                efforts: resolved.reasoning.efforts.map(effort => ({
                  id: String(effort.id),
                  name: effort.name,
                  ...(effort.description ? { description: effort.description } : {}),
                })),
                ...(resolved.reasoning.defaultEffort ? { defaultEffort: String(resolved.reasoning.defaultEffort) } : {}),
              }
            }
          } catch {
            // Exact-route capability lookup is advisory; keep the listed model selectable even if metadata resolution fails.
          }
        }
        return {
          id: entry.id,
          name: entry.name,
          ...(entry.description ? { description: entry.description } : {}),
          ...(reasoning ? { reasoning } : {}),
        } satisfies ModelCatalogModel
      }))
      return { ok: true as const, group: { id: provider.id, name: provider.name, models } }
    } catch (error) {
      return { ok: false as const, failure: { provider: provider.id, message: error instanceof Error ? error.message : String(error) } }
    }
  }))
  for (const result of results) {
    if (result.ok) groups.push(result.group)
    else failures.push(result.failure)
  }
  const defaultService = ctx.get('agentDefaultModel' as never) as { currentSelection?: () => ModelSelection } | undefined
  let fallback: ModelSelection | undefined
  try { fallback = defaultService?.currentSelection?.() } catch { fallback = undefined }
  return {
    ...(fallback ? { default: fallback } : {}),
    routableProviders: providers.map(provider => provider.id),
    groups,
    failures,
  }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (!model) return
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const selected = await resolveRoleModel(ctx, model)
  // Avoid sessionController.selectModel because it mutates the global DSH default; select directly on the agent's model
  // projection so the loop uses this route for prompt assembly and requests without touching the host default.
  if (agent.model) agent.model.select(selected)
  else agent.session.append('model/selection', selected)
  await ctx.sessionPersistence.flush()
}
