/** The bundle's patch, read with the entry-list dialect DSH reads bundle patches with, and the agent preset it defines. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PERSON_PRESET, ROUTER_PRESET, SUPERAGENT_PRESET, WORKER_PRESET } from '../src/app/sessions.ts'
import tsdownConfig from '../tsdown.config.ts'

interface Row { id?: string; name: string; disabled?: unknown; config?: Record<string, unknown> & { plugins?: Row[] } | Row[] }
/** The patch as DSH reads it: Cordis's include plugin parses `!!js` scalars, and applies the inserts to an entry list. */
async function patched(): Promise<Row[]> {
  const cordis = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/cordis/package.json'))
  const include = cordis.resolve('@deepseek-ai/cordis-plugin-include')
  const { entryListSchema, applyEntryPatches } = await import(include) as {
    entryListSchema: unknown; applyEntryPatches(data: Row[], patches: unknown[], warn: (message: string) => void): Row[] }
  const yaml = await import(createRequire(include).resolve('js-yaml')) as { load(text: string, options: { schema: unknown }): unknown }
  const patches = yaml.load(readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8'), { schema: entryListSchema }) as unknown[]
  const warnings: string[] = []
  const rows = applyEntryPatches([], patches, message => { warnings.push(message) })
  expect(warnings).toEqual([])
  return rows
}
/** Every plugin row of a preset, those inside groups too. */
const flat = (rows: readonly Row[]): Row[] => rows.flatMap(row => [row, ...Array.isArray(row.config) ? flat(row.config) : []])

/** A preset the patch defines, by its id. */
const presetOf = (rows: readonly Row[], id: string) => rows.map(row => row.config as { id?: string; order?: number; plugins: Row[] })
  .find(config => config?.id === id)!

it('defines the worker preset Executor Sessions run under, with a shell that moves long commands to the background', async () => {
  const rows = await patched()
  expect(rows.map(row => row.id)).toEqual(['dsh-superagent', 'dsh-superagent-github', 'dsh-superagent-feishu', 'dsh-superagent-worker-preset',
    'dsh-superagent-router-preset', 'dsh-superagent-superagent-preset', 'dsh-superagent-person-preset'])
  const preset = presetOf(rows, WORKER_PRESET)
  expect(preset.id).toBe(WORKER_PRESET)
  const plugins = flat(preset.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  expect(named('@deepseek-ai/dsh-bash-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-pwsh-sandbox')).toEqual([{ timeoutMs: 5000, maxTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-jobs')).toEqual([{ waitTimeoutMs: 5000, maxWaitTimeoutMs: 5000 }])
  expect(named('@deepseek-ai/dsh-tool-web')).toEqual([expect.objectContaining({ fetch: false })])
  // Spawned subagents run under standard, whose shell moves a command to the background only after 60 s; forked ones, which would run under
  // this preset, are left out.
  expect(named('@deepseek-ai/dsh-tool-subagent')).toEqual([expect.objectContaining({ provider: 'spawn', agentPreset: 'standard' })])
  // What a worker needs, and none of what asks a person, presents, plans, changes the profile, schedules, sets goals or runs workflows.
  for (const name of ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner', '@deepseek-ai/dsh-agent-instructions']) expect(named(name).length).toBeGreaterThan(0)
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-plugin-manager/tools',
    '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names).not.toContain(name)
})

it('defines the router preset Bob runs under: bounded organization file tools only, with no shell, job, web, or skill execution tools', async () => {
  const rows = await patched()
  const router = presetOf(rows, ROUTER_PRESET), superagent = presetOf(rows, SUPERAGENT_PRESET)
  expect(router.order).toBe(901)
  const plugins = flat(router.plugins)
  const named = (preset: Row[], name: string) => preset.filter(row => row.name === name).map(row => row.config)
  // ROUTER_PRESET includes `@deepseek-ai/dsh-tool-fs` and `@deepseek-ai/dsh-tool-fs-search` so Bob can read and maintain
  // organization files under `sessions.ts`'s path-boundary `tools.guard` (while Alice runs under `SUPERAGENT_PRESET` with
  // all `fs` tools masked and guarded off in `sessions.ts`).
  for (const name of ['@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-compaction-tool-result-pruner']) {
    expect(named(plugins, name).length, name).toBeGreaterThan(0)
  }
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-pwsh-sandbox', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh',
    '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-skill-filesystem',
    '@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-tool-web',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode',
    '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names, name).not.toContain(name)
  // Business superagents still keep full execution tools in their preset; `sessions.ts` masks/guards them off for Alice and PMs.
  const specialistPlugins = flat(superagent.plugins)
  for (const name of ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-jobs',
    '@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-skill-filesystem']) expect(named(specialistPlugins, name).length, name).toBeGreaterThan(0)
})

it('defines the inert person preset with only baseline instructions and time context', async () => {
  const rows = await patched()
  const person = presetOf(rows, PERSON_PRESET)
  expect(person.order).toBe(903)
  expect(person.plugins.map(row => row.name)).toEqual(['@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context'])
})

it('aligns the browser client __ModuleLoader__ id and bundle patch plugin entries with package.json name', async () => {
  const { name: packageName } = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { name: string }
  expect(packageName).toBe('@1agents/dsh-superagent')

  const configs = Array.isArray(tsdownConfig) ? tsdownConfig : [tsdownConfig]
  const clientConfig = configs.find(entry => {
    const out = typeof entry === 'object' && entry !== null ? entry.outputOptions : undefined
    return typeof out === 'object' && out !== null && out.entryFileNames === 'client.js'
  })
  const outputOptions = typeof clientConfig === 'object' && clientConfig !== null ? clientConfig.outputOptions : undefined
  const banner = typeof outputOptions === 'object' && outputOptions !== null ? outputOptions.banner : undefined
  expect(typeof banner).toBe('string')
  const match = /window\.__ModuleLoader__\.load\(\{\s*id:\s*("[^"]+"),/.exec(banner as string)
  expect(match?.[1]).toBeDefined()
  expect(JSON.parse(match![1]!)).toBe(packageName)

  const rows = await patched()
  const byId = (id: string) => rows.find(row => row.id === id)?.name
  expect(byId('dsh-superagent')).toBe(packageName)
  expect(byId('dsh-superagent-github')).toBe(`${packageName}/github-watch`)
  expect(byId('dsh-superagent-feishu')).toBe(`${packageName}/feishu-watch`)
})
