/** Bob's organization file tools: the tree, the new folder, the moved folder, and the boundary they keep. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bobFileTools, RESERVED_SCAFFOLD_TOOL } from '../src/app/tools/files.ts'
import type { Tool } from '../src/app/tools/tool.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const cleanup: string[] = []
afterEach(() => { for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true }) })

/** A deployment state directory with one resident role in it. */
function deployment(): string {
  const stateDir = mkdtempSync(join(tmpdir(), 'bob-file-tools-'))
  cleanup.push(stateDir)
  mkdirSync(join(stateDir, 'roles', 'pm'), { recursive: true })
  writeFileSync(join(stateDir, 'roles', 'pm', 'AGENTS.md'), '# pm')
  return stateDir
}

/** Bob's file tools over one deployment state directory. */
const tools = (stateDir: string): Tool[] => bobFileTools({ stateDir, baseCwd: () => stateDir })

/** Run one tool with its schema applied, so the defaults count. */
async function run(list: Tool[], name: string, args: unknown): Promise<Record<string, unknown>> {
  const found = list.find(item => item.name === name)
  if (!found) throw new Error(`Missing tool ${name}`)
  return await found.execute(found.schema.parse(args), new AbortController().signal) as Record<string, unknown>
}

describe('Bob\'s organization file tools', () => {
  it('lists the tree of an organization directory', async () => {
    const stateDir = deployment()
    const result = await run(tools(stateDir), 'lead_file_tree', { path: stateDir })
    expect(result).toMatchObject({ root: stateDir, depth: 3, truncated: false,
      counts: { directories: 2, files: 1, skipped: 0 },
      entries: [{ name: 'roles', type: 'directory', path: 'roles',
        children: [{ name: 'pm', type: 'directory', path: join('roles', 'pm'),
          children: [{ name: 'AGENTS.md', type: 'file', path: join('roles', 'pm', 'AGENTS.md'), size: 4 }] }] }] })
  })

  it('leaves out what the depth or the limit cuts, and says so', async () => {
    const stateDir = deployment()
    const shallow = await run(tools(stateDir), 'lead_file_tree', { path: stateDir, depth: 1 })
    expect(shallow).toMatchObject({ depth: 1, truncated: false, entries: [{ name: 'roles', type: 'directory' }] })
    expect((shallow.entries as { children?: unknown[] }[])[0]!.children).toBeUndefined()
    const limited = await run(tools(stateDir), 'lead_file_tree', { path: stateDir, limit: 1 })
    expect(limited).toMatchObject({ truncated: true, counts: { directories: 1, files: 0 } })
  })

  it('refuses a path outside the organization files', async () => {
    const stateDir = deployment()
    for (const name of ['lead_file_tree', 'lead_file_mkdir']) {
      await expect(run(tools(stateDir), name, { path: '/etc' })).rejects.toThrow(/outside the organization files/)
    }
    await expect(run(tools(stateDir), 'lead_file_move', { source: '/etc', destination: join(stateDir, 'roles', 'pm') }))
      .rejects.toThrow(/outside the organization files/)
  })

  it('creates a folder with its missing parents, and reports what it created', async () => {
    const stateDir = deployment()
    const result = await run(tools(stateDir), 'lead_file_mkdir', { path: join(stateDir, 'roles', 'qa', 'notes') })
    expect(result).toMatchObject({ path: join(stateDir, 'roles', 'qa', 'notes'), existed: false,
      created: [join(stateDir, 'roles', 'qa'), join(stateDir, 'roles', 'qa', 'notes')] })
    expect(existsSync(join(stateDir, 'roles', 'qa', 'notes'))).toBe(true)
    const again = await run(tools(stateDir), 'lead_file_mkdir', { path: join(stateDir, 'roles', 'qa', 'notes') })
    expect(again).toMatchObject({ existed: true, created: [] })
  })

  it('moves a folder, and never overwrites an existing destination', async () => {
    const stateDir = deployment()
    const moved = await run(tools(stateDir), 'lead_file_move', { source: join(stateDir, 'roles', 'pm'), destination: join(stateDir, 'roles', 'lead') })
    expect(moved).toMatchObject({ moved: true, source: join(stateDir, 'roles', 'pm'), destination: join(stateDir, 'roles', 'lead') })
    expect(existsSync(join(stateDir, 'roles', 'lead', 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(stateDir, 'roles', 'pm'))).toBe(false)
    await expect(run(tools(stateDir), 'lead_file_move', { source: join(stateDir, 'roles', 'lead'), destination: join(stateDir, 'roles') }))
      .rejects.toThrow(/already exists/)
  })

  it('refuses a move that breaks the deployment or the folder it moves', async () => {
    const stateDir = deployment()
    await expect(run(tools(stateDir), 'lead_file_move', { source: join(stateDir, 'roles', 'pm'), destination: join(stateDir, 'roles', 'pm', 'inner') }))
      .rejects.toThrow(/inside the folder being moved/)
    await expect(run(tools(stateDir), 'lead_file_move', { source: join(stateDir, 'roles', 'pm', 'AGENTS.md'), destination: join(stateDir, 'roles', 'file') }))
      .rejects.toThrow(/not a folder/)
    await expect(run(tools(stateDir), 'lead_file_move', { source: join(stateDir, 'roles', 'missing'), destination: join(stateDir, 'roles', 'new') }))
      .rejects.toThrow(/does not exist/)
  })

  it('reserves the scaffolding tool without registering it', () => {
    expect(RESERVED_SCAFFOLD_TOOL.name).toBe('lead_file_scaffold')
    expect(tools(deployment()).map(item => item.name)).not.toContain(RESERVED_SCAFFOLD_TOOL.name)
  })
})

describe('Bob\'s file tools on the main Session', () => {
  let h: Host
  beforeEach(async () => { h = await startRuntime() })
  afterEach(async () => { await h.stop() })

  it('gives Bob the three file tools, and no other role', () => {
    const bob = h.tools.get(h.runtime.masterId)!
    expect([...bob.keys()]).toEqual(expect.arrayContaining(['lead_file_tree', 'lead_file_mkdir', 'lead_file_move']))
    expect(bob.has(RESERVED_SCAFFOLD_TOOL.name)).toBe(false)
    expect(h.tools.get(h.runtime.businessSessionId())!.has('lead_file_tree')).toBe(false)
  })

  it('creates a folder in the deployment state directory, and refuses one outside it', async () => {
    const created = await h.runTool(h.runtime.masterId, 'lead_file_mkdir', { path: join(h.directory, 'roles', 'qa') }) as Record<string, unknown>
    expect(created).toMatchObject({ existed: false })
    expect(existsSync(join(h.directory, 'roles', 'qa'))).toBe(true)
    await expect(h.runTool(h.runtime.masterId, 'lead_file_mkdir', { path: join(tmpdir(), 'bob-outside') }))
      .rejects.toThrow(/outside the organization files/)
  })
})
