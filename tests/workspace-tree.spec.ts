import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WORKSPACE_ROOT_ID, buildWorkspaceTree, canonicalWorkspacePath, nearestActiveAncestor, workspaceOwnerOf,
  type Superagent, type WorkspaceResident, type WorkspaceTree, type WorkspaceTreeNode } from '../src/core/index.ts'

let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ws-tree-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

const resolved = (path: string): string => realpathSync(path)

function writeWorktree(main: string, worktree: string, commondir = '../..\n'): void {
  const gitdir = join(main, '.git', 'worktrees', 'feat')
  mkdirSync(gitdir, { recursive: true })
  writeFileSync(join(main, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(gitdir, 'commondir'), commondir)
  writeFileSync(join(gitdir, 'HEAD'), 'ref: refs/heads/feat\n')
  mkdirSync(worktree, { recursive: true })
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitdir}\n`)
}

describe('canonicalWorkspacePath', () => {
  it('realpath-normalizes symlinks, dot segments and trailing separators', () => {
    const notes = join(root, 'notes', '2024')
    mkdirSync(notes, { recursive: true })
    const link = join(root, 'link')
    symlinkSync(notes, link)
    expect(canonicalWorkspacePath(`${link}/`)).toBe(resolved(notes))
    expect(canonicalWorkspacePath(join(link, '..', 'notes', '2024', '..', '2024') + '/')).toBe(resolved(notes))
    expect(canonicalWorkspacePath('')).toBe('.')
    expect(canonicalWorkspacePath('   ')).toBe('.')
    expect(canonicalWorkspacePath('/no/such/../missing')).toBe('/no/missing')
  })

  it('folds a live git worktree .git file back to the main repository', () => {
    const main = join(root, 'main')
    const worktree = join(root, 'wt')
    writeWorktree(main, worktree)
    mkdirSync(join(worktree, 'pkg'))
    mkdirSync(join(main, 'src'))
    expect(canonicalWorkspacePath(worktree)).toBe(resolved(main))
    expect(canonicalWorkspacePath(join(worktree, 'pkg'))).toBe(resolved(main))
    expect(canonicalWorkspacePath(join(worktree, 'missing', 'leaf'))).toBe(resolved(main))
    expect(canonicalWorkspacePath(join(main, 'src'))).toBe(resolved(join(main, 'src')))
    expect(canonicalWorkspacePath(main)).toBe(resolved(main))
  })

  it('does not let a nested repository escape into the outer worktree', () => {
    const main = join(root, 'main')
    const worktree = join(root, 'wt')
    writeWorktree(main, worktree)
    const nested = join(worktree, 'nested', 'src')
    mkdirSync(join(worktree, 'nested', '.git'), { recursive: true })
    mkdirSync(nested)
    expect(canonicalWorkspacePath(nested)).toBe(resolved(nested))
    expect(canonicalWorkspacePath(join(worktree, 'nested'))).toBe(resolved(join(worktree, 'nested')))
  })

  it('refuses a commondir that does not land on .git', () => {
    const main = join(root, 'main')
    const gitdir = join(root, 'evil', 'linked')
    mkdirSync(gitdir, { recursive: true })
    mkdirSync(main)
    writeFileSync(join(gitdir, 'commondir'), `../../..\n`)
    const worktree = join(root, 'evil-wt')
    mkdirSync(worktree)
    writeFileSync(join(worktree, '.git'), `gitdir: ${gitdir}\n`)
    expect(canonicalWorkspacePath(worktree)).toBe(resolved(worktree))
    expect(canonicalWorkspacePath(join(main, '.github', 'worktrees', 'feat'))).toBe(join(main, '.github', 'worktrees', 'feat'))
  })

  it('folds a leftover worktree directory but not a nested repository under that prefix', () => {
    const main = join(root, 'main')
    mkdirSync(join(main, '.git'), { recursive: true })
    const leftover = join(main, '.agents', 'worktrees', 'gone')
    mkdirSync(leftover, { recursive: true })
    const nested = join(main, '.claude', 'worktrees', 'feat', 'nested')
    mkdirSync(join(nested, '.git'), { recursive: true })
    mkdirSync(join(nested, 'src'))
    expect(canonicalWorkspacePath(leftover)).toBe(resolved(main))
    expect(canonicalWorkspacePath(join(leftover, 'src'))).toBe(resolved(main))
    expect(canonicalWorkspacePath(nested)).toBe(resolved(nested))
    expect(canonicalWorkspacePath(join(nested, 'src'))).toBe(resolved(join(nested, 'src')))
  })

  it('folds deleted and path-only worktree prefixes, and keeps a non-git directory', () => {
    const main = join(root, 'main')
    mkdirSync(main)
    const suffixes = [
      ['.1agents', 'worktrees'],
      ['.1agents', 'runtime', 'worktrees'],
      ['.agents', 'worktrees'],
      ['.claude', 'worktrees'],
      ['.worktrees'],
    ]
    for (const parts of suffixes) {
      expect(canonicalWorkspacePath(join(main, ...parts, 'gone', 'src'))).toBe(resolved(main))
    }
    const notes = join(root, 'notes', '2024')
    mkdirSync(notes, { recursive: true })
    mkdirSync(join(root, '.worktrees'))
    expect(canonicalWorkspacePath(notes)).toBe(resolved(notes))
    expect(canonicalWorkspacePath(join(root, 'notes'))).toBe(resolved(join(root, 'notes')))
    expect(canonicalWorkspacePath(join(root, '.worktrees'))).toBe(resolved(join(root, '.worktrees')))
  })
})

function resident(id: string, cwd: string, extra: Partial<WorkspaceResident> = {}): WorkspaceResident {
  return { id, name: id, cwd, ...extra }
}

function node(tree: WorkspaceTree, id: string): WorkspaceTreeNode {
  const found = tree.nodes.find(item => item.id === id)
  if (!found) throw new Error(`missing active node ${id}`)
  return found
}

function preorder(item: WorkspaceTreeNode): WorkspaceTreeNode[] {
  return [item, ...item.children.flatMap(preorder)]
}

function assertNoOrphans(tree: WorkspaceTree): void {
  const activeIds = new Set(tree.nodes.map(item => item.id))
  const archivedIds = new Set(tree.archived.map(item => item.id))
  expect(activeIds.has(WORKSPACE_ROOT_ID)).toBe(true)
  expect([...activeIds].some(id => archivedIds.has(id))).toBe(false)
  for (const item of tree.nodes) {
    if (item.id === WORKSPACE_ROOT_ID) {
      expect(item.parentId).toBeUndefined()
      expect(item.depth).toBe(0)
      expect(item.level).toBe(0)
      expect(item.compressed).toBe(false)
      expect(item.status).toBe('active')
    } else {
      expect(item.parentId && activeIds.has(item.parentId) && !archivedIds.has(item.parentId)).toBe(true)
      const parent = tree.nodes.find(candidate => candidate.id === item.parentId)
      expect(parent?.children.some(child => child === item)).toBe(true)
      expect(item.depth).toBe((parent?.depth ?? -1) + 1)
    }
  }
  expect(tree.nodes[0]).toBe(tree.root)
  expect(tree.nodes).toEqual(preorder(tree.root))
  expect(new Set(tree.nodes.flatMap(item => item.children.map(child => child.id))).size).toBe(tree.nodes.length - 1)
  for (const item of tree.archived) {
    expect(item.status).toBe('archived')
    expect(item.parentId).toBeUndefined()
    expect(item.children).toEqual([])
    expect(item.depth).toBe(0)
    expect(activeIds.has(item.id)).toBe(false)
  }
}

describe('path-compressed workspace tree', () => {
  const home = '/ws/org'
  const org = '/ws/org/company'
  const team = '/ws/org/company/team'
  const app = '/ws/org/company/team/app'
  const outside = '/other/proj'

  it('keeps the new roster fields without changing capabilities', () => {
    const listed: Superagent = {
      id: 'pm', name: 'PM', role: 'specialist', capabilities: ['plan'], summary: 'ships the tree',
      currentFocus: 'path compression', updatedAt: '2026-01-01T00:00:00.000Z', status: 'active', createdAt: '',
    }
    const archived: Superagent = { ...listed, status: 'archived' }
    expect(listed.capabilities).toEqual(['plan'])
    expect(archived.status).toBe('archived')
    expect(listed.summary).toBe('ships the tree')
  })

  it('uses Alice as the root without duplicating her roster entry and accepts her display name', () => {
    const tree = buildWorkspaceTree([
      resident('alice', home, { name: 'Alice Prime', level: 0 }),
      resident('app', app),
    ], home, 'Alice Prime')
    assertNoOrphans(tree)
    expect(tree.root).toMatchObject({ id: 'alice', name: 'Alice Prime', cwd: home, level: 0, parentId: undefined })
    expect(tree.nodes.map(item => item.id)).toEqual(['alice', 'app'])
    expect(tree.nodes.filter(item => item.id === 'alice')).toEqual([tree.root])
    expect(node(tree, 'app').parentId).toBe('alice')
  })

  it('compresses empty directories and hangs each active resident on its nearest ancestor', () => {
    const tree = buildWorkspaceTree([
      resident('company', org, { name: 'Company', level: 1, summary: 'org', currentFocus: 'platform', updatedAt: '2026-01-02T00:00:00.000Z' }),
      resident('app', app, { name: 'App', level: 2, status: 'active' }),
      resident('rel', 'relative/proj'),
      resident('blank', '   '),
    ], home)
    assertNoOrphans(tree)
    expect(tree.root).toMatchObject({ id: 'alice', name: 'Alice', cwd: home, level: 0, depth: 0, compressed: false })
    expect(tree.nodes.map(item => item.id)).toEqual(['alice', 'company', 'app'])
    expect(tree.nodes.map(item => item.cwd)).not.toContain(team)
    expect(node(tree, 'company')).toMatchObject({
      parentId: 'alice', depth: 1, level: 1, compressed: false, status: 'active', summary: 'org',
      currentFocus: 'platform', updatedAt: '2026-01-02T00:00:00.000Z',
    })
    expect(node(tree, 'app')).toMatchObject({ parentId: 'company', depth: 2, level: 2, compressed: true, status: 'active' })
    expect(tree.root.children.map(item => item.id)).toEqual(['company'])
    expect(node(tree, 'company').children.map(item => item.id)).toEqual(['app'])
    expect(nearestActiveAncestor(app, tree.nodes, home).id).toBe('company')
    expect(nearestActiveAncestor(join(app, 'src'), [
      resident('company', org), resident('app', app),
    ], home).id).toBe('app')
    expect(nearestActiveAncestor(org, [resident('company', org), resident('app', app)], home).id).toBe('alice')
    expect(workspaceOwnerOf(join(app, 'src', 'main.ts'), [resident('company', org), resident('app', app)], home).id).toBe('app')
    expect(workspaceOwnerOf(outside, [resident('company', org)], home).id).toBe('alice')
  })

  it('rehangs descendants when a middle resident appears', () => {
    const before = buildWorkspaceTree([resident('company', org), resident('app', app)], home)
    expect(node(before, 'app').parentId).toBe('company')
    expect(node(before, 'app').compressed).toBe(true)
    const after = buildWorkspaceTree([
      resident('company', org), resident('team', team), resident('app', app),
    ], home)
    assertNoOrphans(after)
    expect(after.nodes.map(item => item.cwd)).not.toContain(join(team, 'empty'))
    expect(node(after, 'team')).toMatchObject({ parentId: 'company', compressed: false, depth: 2 })
    expect(node(after, 'app')).toMatchObject({ parentId: 'team', compressed: false, depth: 3 })
    expect(node(after, 'company').children.map(item => item.id)).toEqual(['team'])
    expect(nearestActiveAncestor(app, [resident('company', org), resident('team', team), resident('app', app)], home).id).toBe('team')
  })

  it('collapses children upward when a middle resident is archived and leaves no orphans', () => {
    const tree = buildWorkspaceTree([
      resident('company', org),
      resident('team', team, { status: 'archived', summary: 'paused', updatedAt: '2026-02-01T00:00:00.000Z' }),
      resident('app', app),
      resident('out', outside),
    ], home)
    assertNoOrphans(tree)
    expect(tree.nodes.map(item => item.id)).toEqual(['alice', 'out', 'company', 'app'])
    expect(node(tree, 'app').parentId).toBe('company')
    expect(node(tree, 'app').compressed).toBe(true)
    expect(tree.archived.map(item => item.id)).toEqual(['team'])
    expect(tree.archived[0]).toMatchObject({ cwd: team, summary: 'paused', updatedAt: '2026-02-01T00:00:00.000Z', compressed: false })
    expect(tree.nodes.some(item => item.parentId === 'team' || item.children.some(child => child.id === 'team'))).toBe(false)
    expect(nearestActiveAncestor(join(team, 'app', 'src'), [
      resident('company', org), resident('team', team, { status: 'archived' }), resident('app', app),
    ], home).id).toBe('app')
    expect(workspaceOwnerOf(team, [
      resident('company', org), resident('team', team, { status: 'archived' }),
    ], home).id).toBe('company')
  })

  it('breaks same-path ties by id and does not let a resident replace Alice', () => {
    const shared = '/ws/org/company/app'
    const tree = buildWorkspaceTree([
      resident('b', shared, { name: 'Bee' }),
      resident('a', shared, { name: 'Aye' }),
      resident('alice', '/ws/org/stolen', { name: 'Not Alice' }),
      resident('a', '/ws/org/duplicate', { name: 'Second' }),
      resident('out', outside, { directory: '/ignored', cwd: outside }),
    ], home)
    assertNoOrphans(tree)
    expect(tree.root).toMatchObject({ id: 'alice', cwd: home })
    expect(tree.root.parentId).toBeUndefined()
    expect(tree.nodes.filter(item => item.id === 'alice')).toEqual([tree.root])
    expect(tree.nodes.some(item => item.cwd === '/ws/org/stolen' || item.cwd === '/ws/org/duplicate')).toBe(false)
    expect(node(tree, 'a').parentId).toBe('alice')
    expect(node(tree, 'b').parentId).toBe('alice')
    const child = '/ws/org/company/app/web'
    const residents = [resident('b', shared), resident('a', shared)]
    expect(nearestActiveAncestor(child, residents, home).id).toBe('a')
    expect(workspaceOwnerOf(shared, residents, home).id).toBe('a')
    expect(workspaceOwnerOf(child, residents, home).id).toBe('a')
    expect(node(tree, 'out').parentId).toBe('alice')
    expect(node(tree, 'out').compressed).toBe(true)
  })

  it('keeps Alice as the root when a resident path contains the Alice home', () => {
    const tree = buildWorkspaceTree([
      resident('above', '/ws', { level: 1 }),
      resident('inside', '/ws/org/app'),
      resident('same', home, { name: 'Home PM' }),
      { id: 'dir', name: 'From directory', directory: outside },
    ], `${home}/`)
    assertNoOrphans(tree)
    expect(tree.root.parentId).toBeUndefined()
    expect(tree.root.cwd).toBe(home)
    expect(node(tree, 'above').parentId).toBe('alice')
    expect(node(tree, 'inside').parentId).toBe('same')
    expect(node(tree, 'same').parentId).toBe('alice')
    expect(node(tree, 'above').children.map(item => item.id)).toEqual([])
    expect(node(tree, 'same').cwd).toBe(home)
    expect(node(tree, 'dir')).toMatchObject({ parentId: 'alice', cwd: outside, level: 1 })
    expect(workspaceOwnerOf(home, [resident('same', home)], home).id).toBe('same')
    expect(nearestActiveAncestor(home, [resident('same', home)], home).id).toBe('alice')
    expect(tree.archived).toEqual([])
  })

  it('uses a folded worktree path when choosing the owner', () => {
    const main = join(root, 'repo')
    const worktree = join(root, 'repo-wt')
    writeWorktree(main, worktree)
    const residents = [resident('pm', main, { name: 'PM' })]
    expect(workspaceOwnerOf(join(worktree, 'src', 'index.ts'), residents, main).id).toBe('pm')
    expect(nearestActiveAncestor(worktree, residents, main).id).toBe('alice')
    const tree = buildWorkspaceTree([resident('pm', main), resident('wt', worktree, { name: 'WT' })], main)
    assertNoOrphans(tree)
    expect(node(tree, 'pm').cwd).toBe(resolved(main))
    expect(node(tree, 'wt').cwd).toBe(resolved(main))
    expect(node(tree, 'wt').parentId).toBe('alice')
  })
})
