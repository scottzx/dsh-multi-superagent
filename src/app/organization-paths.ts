/**
 * The organization file boundary: where deployment and role files live, and which paths a Session may change.
 *
 * One module owns the fence so the Session guard and Bob's own file tools share it by construction: a rule written
 * twice drifts, and a tool that resolves a path differently from the guard opens a hole.
 */
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { sessionWorkingDirectory, type Superagent } from '../core/index.ts'

/** Deployment database files in `stateDir` root that Bob's file tools must never overwrite directly. */
const PROTECTED_STATE_FILES = new Set(['orchestrator.sqlite', 'orchestrator.sqlite-wal', 'orchestrator.sqlite-shm', 'orchestrator.sqlite-journal'])

/** Resolve a path to its real location, following the symlinks of the part that already exists. */
export function resolveWithExistingRealpath(path: string): string {
  const normalized = resolve(path)
  const tail: string[] = []
  let current = normalized
  while (true) {
    try {
      const real = realpathSync(current)
      return tail.length ? resolve(real, ...tail.reverse()) : real
    } catch {
      const parent = dirname(current)
      if (parent === current) return normalized
      tail.push(basename(current))
      current = parent
    }
  }
}

/** Whether `target` is `root` itself or a directory inside it. */
export function insideDirectory(target: string, root: string): boolean {
  const diff = relative(root, target)
  return diff === '' || (diff !== '..' && !diff.startsWith(`..${sep}`) && !isAbsolute(diff))
}

/** Whether a path names a directory inside a `.1agents/roles/<id>` tree. */
export function insideOrganizationRolesDir(target: string): boolean {
  const segments = target.split(/[/\\]+/).filter(Boolean)
  for (let index = 0; index < segments.length - 1; index++) {
    if (segments[index] === '.1agents' && segments[index + 1] === 'roles' && index + 2 < segments.length) return true
  }
  return false
}

/** Whether the path is one of the deployment database files the plugin owns. */
function isProtectedStateDatabaseFile(realTarget: string, realState: string): boolean {
  const diff = relative(realState, realTarget)
  return !diff.includes('/') && !diff.includes('\\') && PROTECTED_STATE_FILES.has(diff)
}

/** Whether Bob's write/edit target path resolves inside `stateDir` (excluding SQLite DB files) or a `<project>/.1agents/roles/<id>/...` directory. */
export function bobWritePathAllowed(rawPath: string | undefined, baseCwd: string, stateDir: string): boolean {
  if (!rawPath || !rawPath.trim()) return false
  const resolved = resolve(baseCwd || stateDir, rawPath.trim())
  const realTarget = resolveWithExistingRealpath(resolved)
  const realState = resolveWithExistingRealpath(stateDir)
  if (isProtectedStateDatabaseFile(realTarget, realState)) return false
  return insideDirectory(realTarget, realState) || insideOrganizationRolesDir(realTarget)
}

/**
 * Whether every write target path for a resident specialist stays inside its bound workspace directory
 * (`member.directory`, or its role directory under `stateDir` when unbound), blocking `..` traversal and symlink escapes.
 */
export function residentWritePathAllowed(
  member: Pick<Superagent, 'id' | 'legacyId' | 'directory' | 'sessionCapabilities'>,
  tool: string,
  args: unknown,
  baseCwd?: string,
  stateDir?: string,
): boolean {
  const targets = toolWriteTargetPaths(tool, args)
  if (!targets.length) return false
  const allowedRoots: string[] = []
  const dir = member.directory?.trim()
  if (dir && isAbsolute(dir)) allowedRoots.push(resolveWithExistingRealpath(dir))
  if (stateDir && isAbsolute(stateDir)) {
    const roleDir = sessionWorkingDirectory(member as Superagent, stateDir, existsSync)
    allowedRoots.push(resolveWithExistingRealpath(roleDir))
  }
  if (!allowedRoots.length) return false
  const anchor = (baseCwd && isAbsolute(baseCwd) ? baseCwd : undefined)
    ?? (dir && isAbsolute(dir) ? dir : undefined)
    ?? (stateDir && isAbsolute(stateDir) ? sessionWorkingDirectory(member as Superagent, stateDir, existsSync) : undefined)
  if (!anchor) return false
  for (const rawPath of targets) {
    const resolved = resolve(anchor, rawPath)
    const realTarget = resolveWithExistingRealpath(resolved)
    if (!allowedRoots.some(root => insideDirectory(realTarget, root))) return false
  }
  return true
}

/** Extract all file paths targeted by a write tool call (`write`, `edit`, or `apply_patch`). */
function toolWriteTargetPaths(tool: string, args: unknown): string[] {
  if (!args || typeof args !== 'object') return []
  const record = args as Record<string, unknown>
  const found: string[] = []
  for (const field of ['file_path', 'path', 'filePath', 'target_path', 'targetPath', 'old_path', 'new_path', 'destination']) {
    const value = record[field]
    if (typeof value === 'string' && value.trim()) found.push(value.trim())
  }
  if (tool === 'apply_patch') {
    for (const field of ['patch', 'input', 'diff']) {
      const text = record[field]
      if (typeof text !== 'string' || !text.trim()) continue
      for (const line of text.split(/\r?\n/)) {
        const match = /^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/.exec(line.trim())
        if (match?.[1]?.trim()) found.push(match[1].trim())
      }
    }
  }
  return [...new Set(found)]
}
