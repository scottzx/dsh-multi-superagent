/** Canonical workspace paths: realpath, worktree fold, fail-open. No 1acp import. */
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, normalize, sep } from 'node:path'

/** A linked-worktree git file or commondir larger than this is ignored. */
const MAX_GIT_META_BYTES = 4096
/** Ancestor walk cap so a cyclic or enormous path cannot run unbound. */
const MAX_WALK = 64
/**
 * Directory suffixes that mark a checkout which may already have been deleted. The segment before the suffix is the
 * main workspace. Order matches the 1acp fold: the first matching suffix wins.
 */
const WORKTREE_SUFFIXES = [
  `${sep}.1agents${sep}worktrees`,
  `${sep}.1agents${sep}runtime${sep}worktrees`,
  `${sep}.agents${sep}worktrees`,
  `${sep}.claude${sep}worktrees`,
  `${sep}.worktrees`,
]

/** `path` with trailing separators removed. The filesystem root stays `/`. */
function stripTrailingSeparators(input: string): string {
  let value = input
  const isRoot = value === sep || /^[A-Za-z]:[\\/]?$/.test(value)
  while (!isRoot && value.length > 1 && value.endsWith(sep)) value = value.slice(0, -1)
  return value
}

function isRegularFile(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() && !info.isSymbolicLink() && info.size <= MAX_GIT_META_BYTES
  } catch {
    return false
  }
}

/** A directory that exists, is not a symlink, and really is a directory. */
function isRealDirectory(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isDirectory() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

function readSmallFile(path: string): string | undefined {
  if (!isRegularFile(path)) return undefined
  try { return readFileSync(path, 'utf8') } catch { return undefined }
}

/**
 * Resolve a live git worktree's `gitdir` back to its main workspace.
 * `commondir` must itself be a `.git` directory; a value that walks further up is refused. When `commondir` is absent,
 * a conventional `<main>/.git/worktrees/<name>` gitdir still folds.
 */
function resolveWorktreeGitdirPath(gitdir: string): string | undefined {
  if (isRegularFile(join(gitdir, 'commondir'))) {
    const commondirText = readSmallFile(join(gitdir, 'commondir'))?.trim()
    if (commondirText) {
      const common = stripTrailingSeparators(normalize(join(gitdir, commondirText)))
      if (basename(common) !== '.git') return undefined
      const main = dirname(common)
      if (isRealDirectory(common) && isRealDirectory(main)) return stripTrailingSeparators(main)
    }
  }
  const marker = `${sep}.git${sep}`
  const dotGitIndex = gitdir.lastIndexOf(marker)
  if (dotGitIndex > 0) {
    const main = stripTrailingSeparators(gitdir.slice(0, dotGitIndex))
    if (main) return main
  }
  return undefined
}

/** `gitdir:` target of a linked-worktree `.git` file, when that target is a real directory. */
function readGitdirTarget(gitFile: string, dir: string): string | undefined {
  const contents = readSmallFile(gitFile)
  if (!contents) return undefined
  const match = /^\s*gitdir:\s*(.+?)\s*($|\r?\n)/.exec(contents)
  const gitdir = match?.[1]?.trim()
  if (!gitdir) return undefined
  const target = gitdir.startsWith(sep) ? gitdir : join(dir, gitdir)
  return isRealDirectory(target) ? stripTrailingSeparators(target) : undefined
}

/**
 * Main workspace of a live linked worktree that contains `directory`, or `undefined` when there is none.
 * A `.git` directory stops the walk so a nested repository is not folded into an outer worktree. The path is then
 * kept as itself: a normal repository subdirectory is not a worktree.
 */
function discoverLiveWorktreeMain(directory: string): string | undefined {
  let cursor = directory
  for (let depth = 0; depth < MAX_WALK; depth += 1) {
    const gitEntry = join(cursor, '.git')
    if (isRegularFile(gitEntry)) {
      const target = readGitdirTarget(gitEntry, cursor)
      if (target) {
        const main = resolveWorktreeGitdirPath(target)
        if (main) return main
      }
    }
    if (isRealDirectory(gitEntry)) return undefined
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return undefined
}

/** Fold one known worktree-directory suffix back to the workspace in front of it. */
function collapseKnownWorktreePath(input: string): string | undefined {
  for (const suffix of WORKTREE_SUFFIXES) {
    const index = input.lastIndexOf(`${suffix}${sep}`)
    if (index < 0) continue
    const rest = input.slice(index + suffix.length + 1)
    const nameEnd = rest.indexOf(sep)
    const name = nameEnd < 0 ? rest : rest.slice(0, nameEnd)
    if (!name || name === '.' || name === '..') continue
    const root = stripTrailingSeparators(input.slice(0, index))
    if (root) return root
  }
  return undefined
}

function tryRealpath(candidate: string): string {
  try { return stripTrailingSeparators(realpathSync(candidate)) } catch { return stripTrailingSeparators(candidate) }
}

/**
 * True when a real `.git` directory sits strictly inside `path` and not at `root`. That is a nested repository, and a
 * worktree-prefix fold must not pull it out into the outer workspace. `root`'s own `.git` does not count.
 */
function containsNestedGitDirectory(path: string, root: string): boolean {
  let cursor = path
  for (let depth = 0; depth < MAX_WALK; depth += 1) {
    if (cursor === root) return false
    if (isRealDirectory(join(cursor, '.git'))) return true
    const parent = dirname(cursor)
    if (parent === cursor) return false
    cursor = parent
  }
  return false
}

/**
 * Resolve `cwd` to the canonical workspace path.
 *
 * Realpath removes symlinks, `..` and trailing separators. A live git worktree (a `.git` file) folds back to the main
 * repository. A deleted or path-only checkout under `.1agents/worktrees`, `.1agents/runtime/worktrees`,
 * `.agents/worktrees`, `.claude/worktrees` or `.worktrees` folds the same way. Any other directory, including a
 * subdirectory of a normal git repository, stays itself. Missing or unreadable input never throws.
 */
export function canonicalWorkspacePath(cwd: string): string {
  if (typeof cwd !== 'string') return '.'
  const stripped = stripTrailingSeparators(cwd.trim())
  if (!stripped) return '.'
  let resolved = stripped
  try { resolved = stripTrailingSeparators(realpathSync(stripped)) } catch { resolved = stripTrailingSeparators(normalize(stripped)) }
  if (isRealDirectory(resolved)) {
    const live = discoverLiveWorktreeMain(resolved)
    if (live) return tryRealpath(live)
  }
  const collapsed = collapseKnownWorktreePath(resolved)
  if (collapsed && !containsNestedGitDirectory(resolved, collapsed)) return tryRealpath(collapsed)
  const walked = discoverLiveWorktreeMain(resolved)
  if (walked) return tryRealpath(walked)
  return resolved
}
