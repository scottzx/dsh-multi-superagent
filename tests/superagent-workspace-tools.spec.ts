/**
 * Read-only superagent workspace tools (`superagent_workspace_tree` and `superagent_workspace_read`): root binding and
 * role-dir fallback, ignore/depth/limit/symlink rules, line-range and UTF-8-safe byte truncation, binary/size/secret
 * blocking, role-policy gating, and `deniedTools` opt-out.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveSuperagentReadPath, superagentReadRoots } from '../src/app/organization-paths.ts'
import { bobFileTools, superagentWorkspaceFileTools, superagentWorkspaceReadAllowed } from '../src/app/tools/files.ts'
import { superagentTools, type SuperagentToolsHost } from '../src/app/tools/superagent.ts'
import type { Tool } from '../src/app/tools/tool.ts'
import { sessionWorkingDirectory, type Superagent } from '../src/core/index.ts'

const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}

async function run(tools: Tool[], name: string, args: Record<string, unknown> = {}) {
  const found = tools.find(item => item.name === name)
  if (!found) throw new Error(`Missing tool ${name}`)
  const parsed = found.schema.parse(args)
  return await found.execute(parsed, new AbortController().signal) as Record<string, unknown>
}

function makePm(overrides: Partial<Superagent> = {}): Superagent {
  return {
    id: 'pm-ws',
    name: 'Workspace PM',
    role: 'specialist',
    layer: 'pm',
    resident: true,
    createdAt: '',
    ...overrides,
  }
}

describe('superagentReadRoots & resolveSuperagentReadPath', () => {
  it('prefers member.directory as primaryRoot, includes roleDir as allowed root, falls back to roleDir, and fails closed when neither is bound', () => {
    const projectDir = tempDir('sa-ws-proj-')
    const stateDir = tempDir('sa-ws-state-')
    const pm = makePm({ directory: projectDir })
    const roleDir = sessionWorkingDirectory(pm, stateDir)
    mkdirSync(roleDir, { recursive: true })
    writeFileSync(join(roleDir, 'AGENTS.md'), '# Role brief\n', 'utf8')

    const roots = superagentReadRoots(pm, stateDir)
    expect(roots.primaryRoot).toBe(projectDir)
    expect(roots.allowedRoots).toHaveLength(2)

    const resolvedRole = resolveSuperagentReadPath(pm, join(roleDir, 'AGENTS.md'), stateDir)
    expect(resolvedRole.relativePath).toBe('.1agents/roles/pm-ws/AGENTS.md')

    // Distinct role dir via sessionCapabilities.homeCwd becomes a second allowed root with its own relative path.
    const separateHomeCwd = tempDir('sa-ws-homecwd-')
    const pmSeparate = makePm({
      directory: projectDir,
      sessionCapabilities: { pm: true, resident: true, homeCwd: separateHomeCwd },
    })
    const separateRoleDir = sessionWorkingDirectory(pmSeparate, stateDir)
    mkdirSync(separateRoleDir, { recursive: true })
    writeFileSync(join(separateRoleDir, 'AGENTS.md'), '# Separate role\n', 'utf8')
    const separateRoots = superagentReadRoots(pmSeparate, stateDir)
    expect(separateRoots.primaryRoot).toBe(projectDir)
    expect(separateRoots.allowedRoots).toHaveLength(2)
    expect(resolveSuperagentReadPath(pmSeparate, join(separateRoleDir, 'AGENTS.md'), stateDir).relativePath).toBe('AGENTS.md')

    const unbound = makePm({ directory: undefined })
    const unboundRoots = superagentReadRoots(unbound, stateDir)
    expect(unboundRoots.primaryRoot).toBe(sessionWorkingDirectory(unbound, stateDir))
    expect(unboundRoots.allowedRoots).toHaveLength(1)

    expect(() => resolveSuperagentReadPath(makePm({ directory: undefined }), 'a.txt')).toThrow(/No workspace or role directory/)
    expect(() => resolveSuperagentReadPath(makePm({ directory: 'relative/path' }), 'a.txt')).toThrow(/No workspace or role directory/)
    expect(() => resolveSuperagentReadPath(pm, 'src\0bad.ts', stateDir)).toThrow(/NUL/)

    // Prefix collision (`/ws` vs `/ws2`) must be refused.
    const prefixBase = tempDir('sa-ws-prefix-')
    const ws = join(prefixBase, 'ws')
    const ws2 = join(prefixBase, 'ws2')
    mkdirSync(ws, { recursive: true })
    mkdirSync(ws2, { recursive: true })
    writeFileSync(join(ws2, 'secret.txt'), 'nope\n', 'utf8')
    expect(() => resolveSuperagentReadPath(makePm({ directory: ws }), join(ws2, 'secret.txt'), stateDir)).toThrow(/outside/)

    // Symlinked roleDir escaping its anchor must NOT be added to allowedRoots.
    const escapeProject = tempDir('sa-ws-role-proj-')
    const escapeOutside = tempDir('sa-ws-role-out-')
    writeFileSync(join(escapeOutside, 'AGENTS.md'), 'escaped\n', 'utf8')
    mkdirSync(join(escapeProject, '.1agents', 'roles'), { recursive: true })
    symlinkSync(escapeOutside, join(escapeProject, '.1agents', 'roles', 'pm-ws'))
    const escapedPm = makePm({ directory: escapeProject })
    expect(superagentReadRoots(escapedPm, stateDir).allowedRoots).toHaveLength(1)
    expect(() => resolveSuperagentReadPath(escapedPm, join(escapeProject, '.1agents', 'roles', 'pm-ws', 'AGENTS.md'), stateDir)).toThrow(/outside/)
  })
})

describe('superagent_workspace_tree', () => {
  it('respects depth, limit, include_files, include_ignored, always skips .git & symlinks, and refuses restricted/outside targets', async () => {
    const ws = tempDir('sa-tree-ws-')
    const outside = tempDir('sa-tree-out-')
    const stateDir = tempDir('sa-tree-state-')
    mkdirSync(join(ws, 'src', 'deep', 'nested'), { recursive: true })
    mkdirSync(join(ws, '.git', 'hooks'), { recursive: true })
    mkdirSync(join(ws, '.ssh'), { recursive: true })
    mkdirSync(join(ws, '.aws'), { recursive: true })
    mkdirSync(join(ws, '.docker'), { recursive: true })
    mkdirSync(join(ws, '.GIT'), { recursive: true })
    mkdirSync(join(ws, '.config', 'gh'), { recursive: true })
    mkdirSync(join(ws, 'sub', '.config', 'gh'), { recursive: true })
    mkdirSync(join(ws, 'sub2', '.CONFIG', 'GH'), { recursive: true })
    mkdirSync(join(ws, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(ws, 'dist'), { recursive: true })
    writeFileSync(join(ws, 'README.md'), '# hello\n', 'utf8')
    writeFileSync(join(ws, 'src', 'index.ts'), 'export {}\n', 'utf8')
    writeFileSync(join(ws, 'src', 'deep', 'leaf.ts'), 'export const leaf = 1\n', 'utf8')
    writeFileSync(join(ws, 'src', 'deep', 'nested', 'too-deep.ts'), 'x\n', 'utf8')
    writeFileSync(join(ws, '.git', 'config'), '[core]\n', 'utf8')
    writeFileSync(join(ws, '.ssh', 'id_ed25519'), 'PRIVATE\n', 'utf8')
    writeFileSync(join(ws, '.aws', 'credentials'), 'AWS\n', 'utf8')
    writeFileSync(join(ws, '.docker', 'config.json'), '{}', 'utf8')
    writeFileSync(join(ws, '.config', 'gh', 'hosts.yml'), 'github.com: {}\n', 'utf8')
    writeFileSync(join(ws, '.config', 'app.json'), '{"ok":true}\n', 'utf8')
    writeFileSync(join(ws, 'sub', '.config', 'gh', 'hosts.yml'), 'github.com: {}\n', 'utf8')
    writeFileSync(join(ws, 'sub2', '.CONFIG', 'GH', 'config.yml'), 'git_protocol: https\n', 'utf8')
    writeFileSync(join(ws, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}\n', 'utf8')
    symlinkSync(outside, join(ws, 'escape-link'))

    const tools = superagentWorkspaceFileTools({ superagent: makePm({ directory: ws }), stateDir })

    // Default skips restricted dirs (.git/.ssh/.aws/.docker case-insensitively), node_modules, dist, and symlinks.
    const defaultTree = await run(tools, 'superagent_workspace_tree', { depth: 2 })
    expect(defaultTree).toMatchObject({ relative_path: '.', depth: 2, truncated: false })
    const names = (defaultTree.entries as { name: string }[]).map(entry => entry.name)
    expect(names).toContain('README.md')
    expect(names).toContain('src')
    for (const hidden of ['.git', '.GIT', '.ssh', '.aws', '.docker', 'node_modules', 'dist', 'escape-link']) {
      expect(names, hidden).not.toContain(hidden)
    }
    const counts = defaultTree.counts as { directories: number; files: number; skipped: number; ignored: number }
    expect(counts.skipped).toBeGreaterThanOrEqual(1)
    expect(counts.ignored).toBeGreaterThanOrEqual(6)

    // include_ignored shows node_modules/dist, still never restricted dirs (.git/.ssh/.aws/.docker/.GIT/.config/gh).
    const ignoredTree = await run(tools, 'superagent_workspace_tree', { depth: 2, include_ignored: true })
    const ignoredNames = (ignoredTree.entries as { name: string }[]).map(entry => entry.name)
    expect(ignoredNames).toContain('node_modules')
    expect(ignoredNames).toContain('dist')
    for (const hidden of ['.git', '.GIT', '.ssh', '.aws', '.docker']) {
      expect(ignoredNames, hidden).not.toContain(hidden)
    }

    // Walking depth 3 keeps .config and .config/app.json while skipping .config/gh at every depth & case (both default and include_ignored).
    const collectPaths = (entries: { path: string; children?: { path: string; children?: unknown[] }[] }[]): string[] =>
      entries.flatMap(entry => [entry.path, ...(entry.children ? collectPaths(entry.children as never) : [])])
    for (const includeIgnored of [false, true]) {
      const deepTree = await run(tools, 'superagent_workspace_tree', { depth: 3, include_ignored: includeIgnored })
      const paths = collectPaths(deepTree.entries as never)
      expect(paths, `include_ignored=${includeIgnored} .config`).toContain('.config')
      expect(paths, `include_ignored=${includeIgnored} .config/app.json`).toContain('.config/app.json')
      expect(paths, `include_ignored=${includeIgnored} .config/gh`).not.toContain('.config/gh')
      expect(paths, `include_ignored=${includeIgnored} sub/.config/gh`).not.toContain('sub/.config/gh')
      expect(paths, `include_ignored=${includeIgnored} sub2/.CONFIG/GH`).not.toContain('sub2/.CONFIG/GH')
      const deepCounts = deepTree.counts as { ignored: number }
      // 4 top-level restricted dirs on case-insensitive FS (macOS, where .git/.GIT collapse) / 5 on case-sensitive FS (Linux) + 3 .config/gh variants (+ node_modules/dist when include_ignored=false).
      expect(deepCounts.ignored, `include_ignored=${includeIgnored}`).toBeGreaterThanOrEqual(includeIgnored ? 7 : 9)
    }

    // Bob's lead_file_tree keeps exact original limit semantics (no `ignored` count field).
    const bobTree = await run(bobFileTools({ stateDir, baseCwd: () => stateDir }), 'lead_file_tree', { path: stateDir, limit: 1 })
    expect(bobTree.counts).not.toHaveProperty('ignored')

    // include_files: false returns directories only.
    const dirsOnly = await run(tools, 'superagent_workspace_tree', { include_files: false })
    expect((dirsOnly.counts as { files: number }).files).toBe(0)

    // limit truncates cleanly.
    const limited = await run(tools, 'superagent_workspace_tree', { limit: 2 })
    expect(limited.truncated).toBe(true)
    const limitedCounts = limited.counts as { directories: number; files: number }
    expect(limitedCounts.directories + limitedCounts.files).toBe(2)

    // Traversal, outside path, symlink escape, and restricted dir targets are refused.
    await expect(run(tools, 'superagent_workspace_tree', { path: '../outside' })).rejects.toThrow(/outside/)
    await expect(run(tools, 'superagent_workspace_tree', { path: outside })).rejects.toThrow(/outside/)
    await expect(run(tools, 'superagent_workspace_tree', { path: 'escape-link' })).rejects.toThrow(/outside/)
    await expect(run(tools, 'superagent_workspace_tree', { path: '.git' })).rejects.toThrow(/restricted/)
    await expect(run(tools, 'superagent_workspace_tree', { path: '.ssh' })).rejects.toThrow(/restricted/)
    await expect(run(tools, 'superagent_workspace_tree', { path: '.aws' })).rejects.toThrow(/restricted/)
    await expect(run(tools, 'superagent_workspace_tree', { path: '.config/gh' })).rejects.toThrow(/restricted/)
    await expect(run(tools, 'superagent_workspace_tree', { path: 'sub2/.CONFIG/GH' })).rejects.toThrow(/restricted/)
  })
})

describe('superagent_workspace_read', () => {
  it('handles line ranges, trailing newlines, empty files, start_line past EOF, 400-line & 32 KiB UTF-8-safe truncation, and role dir reads', async () => {
    const ws = tempDir('sa-read-ws-')
    const stateDir = tempDir('sa-read-state-')
    const pm = makePm({ directory: ws })
    const roleDir = sessionWorkingDirectory(pm, stateDir)
    mkdirSync(roleDir, { recursive: true })
    writeFileSync(join(roleDir, 'AGENTS.md'), 'role-line-1\nrole-line-2\n', 'utf8')
    writeFileSync(join(ws, 'two-lines.txt'), 'a\nb\n', 'utf8')
    writeFileSync(join(ws, 'crlf.txt'), 'one\r\ntwo\r\nthree\r\n', 'utf8')
    writeFileSync(join(ws, 'empty.txt'), '', 'utf8')
    writeFileSync(join(ws, 'many.txt'), Array.from({ length: 450 }, (_, idx) => `line-${idx + 1}`).join('\n') + '\n', 'utf8')
    // Single line > 32 KiB made of 3-byte CJK chars and another made of 4-byte emoji to verify UTF-8 code-point truncation.
    const longCjk = '中'.repeat(12_000)
    writeFileSync(join(ws, 'long-cjk.txt'), longCjk, 'utf8')
    const longEmoji = 'a' + '🚀'.repeat(9_000)
    writeFileSync(join(ws, 'long-emoji.txt'), longEmoji, 'utf8')
    // Multi-line byte cap: 5 lines of 10 KiB each (> 32 KiB total).
    writeFileSync(join(ws, 'multi-big.txt'), Array.from({ length: 5 }, (_, idx) => String(idx).repeat(10_000)).join('\n') + '\n', 'utf8')
    writeFileSync(join(ws, 'token-parser.ts'), 'export function parseToken(s: string) { return s }\n', 'utf8')
    writeFileSync(join(ws, 'secret-service.ts'), 'export class SecretService {}\n', 'utf8')
    writeFileSync(join(ws, 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA test\n', 'utf8')
    writeFileSync(join(ws, '.env.example'), 'API_URL=https://example.com\n', 'utf8')

    const tools = superagentWorkspaceFileTools({ superagent: pm, stateDir })

    // Trailing newline counts as 2 lines, not 3; CRLF normalized cleanly.
    expect(await run(tools, 'superagent_workspace_read', { path: 'two-lines.txt' })).toMatchObject({
      start_line: 1, end_line: 2, total_lines: 2, truncated: false, has_more: false, content: 'a\nb',
    })
    expect(await run(tools, 'superagent_workspace_read', { path: 'crlf.txt', start_line: 1, end_line: 2 })).toMatchObject({
      start_line: 1, end_line: 2, total_lines: 3, truncated: false, has_more: true, content: 'one\ntwo',
    })

    // Empty file.
    expect(await run(tools, 'superagent_workspace_read', { path: 'empty.txt' })).toMatchObject({
      start_line: 1, end_line: 0, total_lines: 0, truncated: false, has_more: false, content: '',
    })

    // start_line > total_lines.
    expect(await run(tools, 'superagent_workspace_read', { path: 'two-lines.txt', start_line: 10 })).toMatchObject({
      start_line: 10, end_line: 2, total_lines: 2, truncated: false, has_more: false, content: '',
    })

    // 400-line cap and ranged slice.
    const capped = await run(tools, 'superagent_workspace_read', { path: 'many.txt' })
    expect(capped).toMatchObject({ start_line: 1, end_line: 400, total_lines: 450, truncated: true, has_more: true })
    expect((capped.content as string).split('\n')).toHaveLength(400)

    const slice = await run(tools, 'superagent_workspace_read', { path: 'many.txt', start_line: 401, end_line: 450 })
    expect(slice).toMatchObject({ start_line: 401, end_line: 450, total_lines: 450, truncated: false, has_more: false })

    // Single >32 KiB UTF-8 line (CJK and 4-byte emoji) is capped cleanly without breaking code points.
    const cjk = await run(tools, 'superagent_workspace_read', { path: 'long-cjk.txt' })
    expect(cjk).toMatchObject({ start_line: 1, end_line: 1, total_lines: 1, truncated: true, has_more: false })
    const cjkContent = cjk.content as string
    expect(Buffer.byteLength(cjkContent, 'utf8')).toBeLessThanOrEqual(32 * 1024)
    expect(cjkContent.includes('\uFFFD')).toBe(false)
    expect(cjkContent.length).toBeGreaterThan(10_000)

    const emoji = await run(tools, 'superagent_workspace_read', { path: 'long-emoji.txt' })
    expect(emoji).toMatchObject({ start_line: 1, end_line: 1, total_lines: 1, truncated: true, has_more: false })
    const emojiContent = emoji.content as string
    expect(Buffer.byteLength(emojiContent, 'utf8')).toBeLessThanOrEqual(32 * 1024)
    expect(emojiContent.includes('\uFFFD')).toBe(false)
    expect(Buffer.from(emojiContent, 'utf8').toString('utf8')).toBe(emojiContent)

    // Multi-line byte truncation sets both truncated and has_more.
    const multiBig = await run(tools, 'superagent_workspace_read', { path: 'multi-big.txt' })
    expect(multiBig).toMatchObject({ start_line: 1, end_line: 3, total_lines: 5, truncated: true, has_more: true })

    // Safe source, public key, and template files are allowed.
    expect(await run(tools, 'superagent_workspace_read', { path: 'token-parser.ts' })).toMatchObject({
      relative_path: 'token-parser.ts', truncated: false, has_more: false,
    })
    expect(await run(tools, 'superagent_workspace_read', { path: 'secret-service.ts' })).toMatchObject({
      relative_path: 'secret-service.ts', truncated: false, has_more: false,
    })
    expect(await run(tools, 'superagent_workspace_read', { path: 'id_ed25519.pub' })).toMatchObject({
      relative_path: 'id_ed25519.pub', truncated: false, has_more: false,
    })
    expect(await run(tools, 'superagent_workspace_read', { path: '.env.example' })).toMatchObject({
      relative_path: '.env.example', content: 'API_URL=https://example.com',
    })

    // Reading role dir (e.g. AGENTS.md) is allowed.
    expect(await run(tools, 'superagent_workspace_read', { path: join(roleDir, 'AGENTS.md') })).toMatchObject({
      relative_path: '.1agents/roles/pm-ws/AGENTS.md', content: 'role-line-1\nrole-line-2',
    })
  })

  it('refuses invalid ranges, directories, large files, binary files, symlink escapes, NUL bytes, and sensitive files', async () => {
    const ws = tempDir('sa-sec-ws-')
    const outside = tempDir('sa-sec-out-')
    const stateDir = tempDir('sa-sec-state-')
    mkdirSync(join(ws, 'sub'), { recursive: true })
    mkdirSync(join(ws, '.git'), { recursive: true })
    mkdirSync(join(ws, '.docker'), { recursive: true })
    mkdirSync(join(ws, '.kube'), { recursive: true })
    mkdirSync(join(ws, '.config', 'gh'), { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'nope\n', 'utf8')
    symlinkSync(join(outside, 'secret.txt'), join(ws, 'escape-file.txt'))
    writeFileSync(join(ws, 'big.txt'), 'x'.repeat(2 * 1024 * 1024 + 1), 'utf8')
    writeFileSync(join(ws, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]))

    const sensitiveFiles = [
      '.env', '.env.local', 'token.env', '.envrc', '.dev.vars',
      'server.key', 'cert.pem', 'id_rsa', 'id_ed25519_work',
      'auth.json', 'credentials', 'client_secret_abc.json', 'secrets.json', 'secrets.prod.yaml',
      'my-service-account.json', 'data.sqlite', 'app.db-journal', 'main.tfstate',
      '.git/config', '.docker/config.json', '.kube/config', '.config/gh/hosts.yml',
    ]
    for (const rel of sensitiveFiles) {
      writeFileSync(join(ws, rel), 'SECRET=1\n', 'utf8')
    }

    const tools = superagentWorkspaceFileTools({ superagent: makePm({ directory: ws }), stateDir })
    await expect(run(tools, 'superagent_workspace_read', { path: 'sub', start_line: 5, end_line: 2 })).rejects.toThrow(/end_line/)
    await expect(run(tools, 'superagent_workspace_read', { path: 'sub' })).rejects.toThrow(/directory/)
    await expect(run(tools, 'superagent_workspace_read', { path: 'missing.txt' })).rejects.toThrow(/does not exist/)
    await expect(run(tools, 'superagent_workspace_read', { path: 'big.txt' })).rejects.toThrow(/too large/)
    await expect(run(tools, 'superagent_workspace_read', { path: 'bin.dat' })).rejects.toThrow(/Binary/)
    await expect(run(tools, 'superagent_workspace_read', { path: 'escape-file.txt' })).rejects.toThrow(/outside/)
    await expect(run(tools, 'superagent_workspace_read', { path: 'sub\0.txt' })).rejects.toThrow(/NUL/)
    // Non-existent sensitive path is refused BEFORE stat/open so existence is not leaked.
    await expect(run(tools, 'superagent_workspace_read', { path: 'missing.env' })).rejects.toThrow(/sensitive/i)
    for (const rel of sensitiveFiles) {
      await expect(run(tools, 'superagent_workspace_read', { path: rel }), rel).rejects.toThrow(/sensitive/i)
    }

    // FIFO must fail immediately without hanging (O_NONBLOCK + fstat regular-file check).
    if (process.platform !== 'win32') {
      const fifoPath = join(ws, 'pipe.fifo')
      execFileSync('mkfifo', [fifoPath])
      await expect(run(tools, 'superagent_workspace_read', { path: 'pipe.fifo' })).rejects.toThrow(/not a readable regular file/)
    }
  })

  it('gates tool exposure by role policy and respects deniedTools', () => {
    const pm = makePm()
    const architect: Superagent = { id: 'arch', name: 'Arch', role: 'specialist', layer: 'specialist', roleKind: 'architect', createdAt: '' }
    const developer: Superagent = { id: 'dev', name: 'Dev', role: 'specialist', layer: 'specialist', roleKind: 'developer', createdAt: '' }
    const customNone: Superagent = { id: 'none', name: 'None', role: 'specialist', layer: 'specialist', roleKind: 'custom', createdAt: '' }
    const customRead: Superagent = {
      id: 'read', name: 'Read', role: 'specialist', layer: 'specialist', roleKind: 'custom',
      toolPolicy: { filesystem: 'read', shell: false, web: false, dispatch: false, deniedTools: ['superagent_workspace_tree'] },
      createdAt: '',
    }

    expect(superagentWorkspaceReadAllowed(pm)).toBe(true)
    expect(superagentWorkspaceReadAllowed(architect)).toBe(true)
    expect(superagentWorkspaceReadAllowed(developer)).toBe(true)
    expect(superagentWorkspaceReadAllowed(customNone)).toBe(false)
    expect(superagentWorkspaceReadAllowed(customRead)).toBe(true)

    const names = (superagent: Superagent) => superagentTools({
      engine: {} as unknown as SuperagentToolsHost['engine'],
      rooms: { sync: async team => team, removeMember: async () => { throw new Error('unused') } },
      superagent,
    }).map(item => item.name)

    expect(names(architect)).toEqual(['superagent_workspace_tree', 'superagent_workspace_read'])
    expect(names(customNone)).toEqual([])
    expect(names(customRead)).toEqual(['superagent_workspace_read'])
  })
})
