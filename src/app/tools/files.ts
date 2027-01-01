/**
 * Bob's organization file tools: traverse a directory tree, create a folder, and move a folder.
 *
 * These tools are plugin-owned, so the Session's `tools.guard` does not run for them: the boundary is enforced here,
 * with the same fence the guard applies to Bob's `write` and `edit` calls (`organization-paths.ts`). A path outside
 * the deployment state directory or a `.1agents/roles/` directory is refused before any filesystem call.
 */
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, statSync, type Dirent } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { ROLE_TOOL_PRESETS, superagentLayerOf, type Superagent } from '../../core/index.ts'
import { bobWritePathAllowed, insideDirectory, resolveSuperagentReadPath, resolveWithExistingRealpath } from '../organization-paths.ts'
import { tool, type Tool } from './tool.ts'

/** What Bob's file tools need from the host: the deployment state directory and the directory his Session works in. */
export interface BobFileToolsHost {
  /** The deployment state directory: the root of the organization files Bob owns. */
  readonly stateDir: string
  /** The directory Bob's Session works in; relative paths resolve from it. */
  readonly baseCwd: () => string
}

const PathSchema = z.string().trim().min(1).max(4096)
  .describe('An absolute path, or a path relative to the Session\'s working directory.')

/** Resolve one path against Bob's working directory and refuse it when it leaves the organization boundary. */
function organizationPath(host: BobFileToolsHost, raw: string, label: string): string {
  const base = host.baseCwd() || host.stateDir
  const resolved = resolve(base, raw.trim())
  if (!bobWritePathAllowed(resolved, base, host.stateDir)) {
    throw new Error(`${label} is outside the organization files Bob may change. It must stay inside the deployment state directory or a .1agents/roles/ directory.`)
  }
  return resolved
}

/** One folder or file of a traversed tree. */
interface TreeEntry {
  /** The path relative to the traversed root. */
  path: string
  /** The name of the entry. */
  name: string
  /** Whether the entry is a folder or a file. */
  type: 'file' | 'directory'
  /** The size of a file, in bytes. */
  size?: number
  /** The entries of a folder, when the traversal went deep enough to list them. */
  children?: TreeEntry[]
}

/** What one traversal found. */
interface TreeWalk {
  entries: TreeEntry[]
  /** Whether the limit cut the traversal short. */
  truncated: boolean
  directories: number
  files: number
  /** The entries that were left out, such as symlinks, which are never followed. */
  skipped: number
  /** The entries skipped because they matched `ignoreDirs`, `alwaysSkipDirs`, or `alwaysSkipPath`. */
  ignored: number
}

/** Optional directory-skip filters for `walkTree`. */
interface WalkTreeOptions {
  ignoreDirs?: ReadonlySet<string>
  alwaysSkipDirs?: ReadonlySet<string>
  alwaysSkipPath?: (fullPath: string) => boolean
}

/** The size of a file, or undefined when it cannot be read. */
function fileSize(path: string): number | undefined {
  try { return statSync(path).size } catch { return undefined }
}

/**
 * Traverse the folders under `root`, at most `depth` levels deep and `limit` entries in all. A symlink is never
 * followed: it can leave the boundary or lead back into the tree.
 */
function walkTree(root: string, depth: number, includeFiles: boolean, limit: number, options?: WalkTreeOptions): TreeWalk {
  const walk: TreeWalk = { entries: [], truncated: false, directories: 0, files: 0, skipped: 0, ignored: 0 }
  const alwaysSkipLower = options?.alwaysSkipDirs
    ? new Set([...options.alwaysSkipDirs].map(name => name.toLowerCase()))
    : undefined
  const ignoreLower = options?.ignoreDirs
    ? new Set([...options.ignoreDirs].map(name => name.toLowerCase()))
    : undefined
  const visit = (directory: string, level: number): TreeEntry[] => {
    const entries: TreeEntry[] = []
    let items: Dirent[]
    try { items = readdirSync(directory, { withFileTypes: true }) } catch { return entries }
    items.sort((left, right) => left.name.localeCompare(right.name))
    for (const item of items) {
      if (walk.truncated) break
      if (!options && walk.directories + walk.files >= limit) { walk.truncated = true; break }
      const full = join(directory, item.name)
      if (item.isSymbolicLink()) { walk.skipped++; continue }
      if (item.isDirectory()) {
        const lower = item.name.toLowerCase()
        if (alwaysSkipLower?.has(lower) || ignoreLower?.has(lower) || options?.alwaysSkipPath?.(full)) { walk.ignored++; continue }
        if (options && walk.directories + walk.files >= limit) { walk.truncated = true; break }
        walk.directories++
        const entry: TreeEntry = { path: relative(root, full), name: item.name, type: 'directory' }
        if (level < depth) entry.children = visit(full, level + 1)
        entries.push(entry)
      } else if (item.isFile()) {
        if (!includeFiles) continue
        if (options?.alwaysSkipPath?.(full)) { walk.ignored++; continue }
        if (options && walk.directories + walk.files >= limit) { walk.truncated = true; break }
        walk.files++
        const size = fileSize(full)
        entries.push({ path: relative(root, full), name: item.name, type: 'file', ...size !== undefined ? { size } : {} })
      } else {
        walk.skipped++
      }
    }
    return entries
  }
  walk.entries = visit(root, 1)
  return walk
}

/** The folders that must be created for `target` to exist, from the topmost missing one down. */
function missingFolders(target: string): string[] {
  const missing: string[] = []
  let current = target
  while (!existsSync(current)) {
    missing.unshift(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return missing
}

/**
 * Bob's file tools over the organization files: the tree under a directory, a new folder, and a moved folder.
 */
export function bobFileTools(host: BobFileToolsHost): Tool[] {
  return [
    tool({
      name: 'lead_file_tree',
      description: 'List the folders and files under an organization directory as a tree, so you can see what a role directory or the deployment state directory holds before you create or move something.',
      schema: z.object({
        path: PathSchema.optional().describe('The directory to traverse. Defaults to the Session\'s working directory.'),
        depth: z.number().int().min(1).max(8).default(3).describe('How many levels below the root to list.'),
        include_files: z.boolean().default(true).describe('List files as well as folders.'),
        limit: z.number().int().min(1).max(1000).default(200).describe('The most entries to return; the result says when it left the rest out.'),
      }).strict(),
      execute: async args => {
        const root = organizationPath(host, args.path ?? (host.baseCwd() || host.stateDir), 'The path')
        let isDirectory = false
        try { isDirectory = statSync(root).isDirectory() } catch { /* reported below */ }
        if (!isDirectory) throw new Error(`The path ${root} is not a directory that exists.`)
        const walk = walkTree(root, args.depth, args.include_files, args.limit)
        return {
          root,
          depth: args.depth,
          truncated: walk.truncated,
          counts: { directories: walk.directories, files: walk.files, skipped: walk.skipped },
          entries: walk.entries,
        }
      },
    }),
    tool({
      name: 'lead_file_mkdir',
      description: 'Create a folder inside the organization files, with its missing parents. It refuses any path outside the deployment state directory or a .1agents/roles/ directory.',
      schema: z.object({
        path: PathSchema.describe('The folder to create.'),
        parents: z.boolean().default(true).describe('Create the missing parent folders as well.'),
      }).strict(),
      execute: async args => {
        const target = organizationPath(host, args.path, 'The folder')
        if (existsSync(target)) {
          if (!statSync(target).isDirectory()) throw new Error(`The path ${target} exists and is not a folder.`)
          return { path: target, created: [], existed: true }
        }
        if (!args.parents) {
          const parent = dirname(target)
          if (!existsSync(parent)) throw new Error(`The parent folder ${parent} does not exist. Create it first, or set parents.`)
          if (!statSync(parent).isDirectory()) throw new Error(`The parent ${parent} is not a folder.`)
          mkdirSync(target)
          return { path: target, created: [target], existed: false }
        }
        const created = missingFolders(target)
        try {
          mkdirSync(target, { recursive: true })
        } catch (error) {
          throw new Error(`The folder ${target} could not be created: ${error instanceof Error ? error.message : String(error)}`)
        }
        return { path: target, created, existed: false }
      },
    }),
    tool({
      name: 'lead_file_move',
      description: 'Move or rename a folder inside the organization files. The folder and its destination must both stay inside the deployment state directory or a .1agents/roles/ directory, and an existing destination is never overwritten.',
      schema: z.object({
        source: PathSchema.describe('The folder to move.'),
        destination: PathSchema.describe('The folder\'s new path. It must not exist yet.'),
      }).strict(),
      execute: async args => {
        const source = organizationPath(host, args.source, 'The source folder')
        const destination = organizationPath(host, args.destination, 'The destination folder')
        if (!existsSync(source)) throw new Error(`The source folder ${source} does not exist.`)
        if (!statSync(source).isDirectory()) throw new Error(`The source ${source} is not a folder; this tool moves folders only.`)
        if (existsSync(destination)) throw new Error(`The destination ${destination} already exists; it is never overwritten.`)
        const realSource = resolveWithExistingRealpath(source)
        const realDestination = resolveWithExistingRealpath(destination)
        if (insideDirectory(realDestination, realSource)) throw new Error(`The destination ${destination} is inside the folder being moved.`)
        if (insideDirectory(resolveWithExistingRealpath(host.stateDir), realSource)) {
          throw new Error(`The deployment state directory ${host.stateDir} is inside the folder being moved; moving it would break the deployment.`)
        }
        const parent = dirname(destination)
        if (!existsSync(parent)) throw new Error(`The destination folder ${parent} does not exist. Create it first with lead_file_mkdir.`)
        renameSync(source, destination)
        return { source, destination, moved: true }
      },
    }),
  ]
}

/**
 * The scaffolding tool is reserved for a later round: its name, description and schema are fixed here so the tool
 * surface does not change when it is implemented. It is not registered, so Bob never finds a tool that refuses every
 * call it makes.
 */
export const RESERVED_SCAFFOLD_TOOL = {
  name: 'lead_file_scaffold',
  description: 'Reserved for a later round: lay down a role or project scaffold inside the organization files. Not registered yet.',
  schema: z.object({
    path: PathSchema.describe('The folder the scaffold is laid down in.'),
    kind: z.enum(['role', 'project']).describe('What the scaffold lays down.'),
  }).strict(),
}

/** Read-only plugin-owned workspace inspection tools exposed to PMs and read-capable specialists. */
export const SUPERAGENT_WORKSPACE_READ_TOOLS = ['superagent_workspace_tree', 'superagent_workspace_read'] as const

const RESTRICTED_DIR_SEGMENTS = new Set(['.git', '.ssh', '.aws', '.docker', '.kube', '.gnupg', '.azure', '.gcloud'])
const ALWAYS_SKIPPED_DIRS = RESTRICTED_DIR_SEGMENTS
const DEFAULT_IGNORED_WORKSPACE_DIRS = new Set([
  ...ALWAYS_SKIPPED_DIRS,
  'node_modules', 'dist', 'build', 'lib', '.next', '.nuxt', '.output', '.turbo', '.cache',
  'target', '__pycache__', '.venv', 'venv', 'vendor', 'coverage', '.pytest_cache',
])
const MAX_WORKSPACE_READ_FILE_BYTES = 2 * 1024 * 1024
const MAX_WORKSPACE_READ_LINES = 400
const MAX_WORKSPACE_READ_BYTES = 32 * 1024
const SAFE_ENV_FILES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist', '.env.schema'])
const SENSITIVE_BASENAMES = new Set([
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
  '.envrc', '.dev.vars', 'auth.json', 'credentials',
  '.npmrc', '.netrc', '.pypirc', '.yarnrc', '.yarnrc.yml', '.htpasswd',
  'credentials.json', 'secrets.json', 'secrets.yaml', 'secrets.yml',
])
const PRIVATE_KEY_PATTERN = /^id_(?:rsa|ed25519|ecdsa|dsa)(?:[._-]|$)/
const SENSITIVE_EXTENSIONS = [
  '.pem', '.key', '.p12', '.pfx', '.jks', '.kdbx', '.ovpn',
  '.keystore', '.jceks', '.ppk', '.tfstate', '.tfstate.backup', '.tfvars',
  '.sqlite', '.sqlite3', '.sqlite-wal', '.sqlite-shm', '.sqlite-journal',
  '.db', '.db-wal', '.db-shm', '.db-journal',
]
const SERVICE_ACCOUNT_PATTERN = /(?:^|[._-])service[-_]?account(?:[._-].*)?\.json$/
const SENSITIVE_NAME_PATTERN = /(?:^|[._-])(secret|secrets|token|tokens|credential|credentials)(?:[._-].*)?\.(json|ya?ml|toml|ini|txt)$/

/** Whether `realPath` is inside a restricted directory segment (`.git`, `.ssh`, `.aws`, `.docker`, `.kube`, `.gnupg`, `.azure`, `.gcloud`, or `.config/gh`). */
function hasRestrictedDirSegment(realPath: string): boolean {
  const segments = realPath.split(/[/\\]+/).filter(Boolean).map(segment => segment.toLowerCase())
  for (let index = 0; index < segments.length; index++) {
    if (RESTRICTED_DIR_SEGMENTS.has(segments[index]!)) return true
    if (segments[index] === '.config' && segments[index + 1] === 'gh') return true
  }
  return false
}

/** Whether `realPath` points to a secret, credential, private key, restricted dir, or database file. */
export function isSensitiveWorkspaceFile(realPath: string): boolean {
  if (hasRestrictedDirSegment(realPath)) return true
  const base = basename(realPath).toLowerCase()
  if ((base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) && !SAFE_ENV_FILES.has(base)) return true
  if (SENSITIVE_BASENAMES.has(base)) return true
  if (PRIVATE_KEY_PATTERN.test(base) && !base.endsWith('.pub')) return true
  if (SENSITIVE_EXTENSIONS.some(ext => base.endsWith(ext))) return true
  if (SERVICE_ACCOUNT_PATTERN.test(base)) return true
  if (SENSITIVE_NAME_PATTERN.test(base)) return true
  return false
}

/** Whether `member` is allowed to receive the read-only workspace tools. */
export function superagentWorkspaceReadAllowed(member: Pick<Superagent, 'layer' | 'roleKind' | 'toolPolicy'>): boolean {
  if (superagentLayerOf(member) === 'pm') return true
  const filesystem = member.toolPolicy?.filesystem ?? ROLE_TOOL_PRESETS[member.roleKind ?? 'custom'].filesystem
  return filesystem === 'read' || filesystem === 'read-write'
}

/** Truncate `line` cleanly at a Unicode code-point boundary so its UTF-8 byte length stays within `maxBytes`. */
function truncateUtf8CodePoints(line: string, maxBytes: number): string {
  let out = ''
  let bytes = 0
  for (const ch of line) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out
}

/** Read-only workspace orientation tools for a superagent's bound project/role directory. */
export function superagentWorkspaceFileTools(host: { superagent: Superagent; stateDir?: string }): Tool[] {
  return [
    tool({
      name: 'superagent_workspace_tree',
      description: 'List folders and files under your bound project workspace as a read-only tree (skips build/dependency dirs by default; never crosses workspace boundary, follows symlinks, or enters restricted dirs).',
      schema: z.object({
        path: z.string().trim().min(1).max(4096).optional()
          .describe('Relative to project root or absolute path inside workspace; defaults to bound project root or role directory.'),
        depth: z.number().int().min(1).max(6).default(3)
          .describe('Directory levels to traverse (1-6, default 3).'),
        include_files: z.boolean().default(true)
          .describe('List files as well as folders.'),
        include_ignored: z.boolean().default(false)
          .describe('Include normally skipped build/dependency dirs (never .git/.ssh/.aws/.docker/.kube/.gnupg/.azure/.gcloud/.config/gh).'),
        limit: z.number().int().min(1).max(500).default(200)
          .describe('Max entries to return (1-500, default 200).'),
      }).strict(),
      execute: async args => {
        const { root, resolved, relativePath } = resolveSuperagentReadPath(host.superagent, args.path, host.stateDir)
        if (hasRestrictedDirSegment(resolved)) {
          throw new Error(`Refused to inspect restricted directory ${relativePath}.`)
        }
        let isDirectory = false
        try { isDirectory = statSync(resolved).isDirectory() } catch { /* reported below */ }
        if (!isDirectory) throw new Error(`The path ${relativePath} is not a directory that exists.`)
        const ignoreDirs = args.include_ignored ? ALWAYS_SKIPPED_DIRS : DEFAULT_IGNORED_WORKSPACE_DIRS
        const walk = walkTree(resolved, args.depth, args.include_files, args.limit, {
          ignoreDirs,
          alwaysSkipDirs: ALWAYS_SKIPPED_DIRS,
          alwaysSkipPath: hasRestrictedDirSegment,
        })
        return {
          root,
          target: resolved,
          relative_path: relativePath,
          depth: args.depth,
          truncated: walk.truncated,
          counts: {
            directories: walk.directories,
            files: walk.files,
            skipped: walk.skipped,
            ignored: walk.ignored,
          },
          entries: walk.entries,
        }
      },
    }),
    tool({
      name: 'superagent_workspace_read',
      description: 'Read a UTF-8 text file inside your bound project workspace (read-only, line-ranged, max 400 lines / 32 KiB per call; truncated=range/byte capped, has_more=lines remain). Refuses paths outside workspace, binary files, and secret/credential files.',
      schema: z.object({
        path: z.string().trim().min(1).max(4096)
          .describe('File path relative to project root or absolute path inside workspace.'),
        start_line: z.number().int().min(1).default(1)
          .describe('1-based first line to read (default 1).'),
        end_line: z.number().int().min(1).optional()
          .describe('1-based last line inclusive (max 400 lines per call).'),
      }).strict(),
      execute: async args => {
        if (args.end_line !== undefined && args.end_line < args.start_line) {
          throw new Error('end_line must be greater than or equal to start_line.')
        }
        const { root, resolved, relativePath } = resolveSuperagentReadPath(host.superagent, args.path, host.stateDir)
        // Refuse sensitive paths BEFORE any stat/open so existence or file type is never leaked.
        if (isSensitiveWorkspaceFile(resolved)) {
          throw new Error(`Refused to read sensitive/credential file ${relativePath}.`)
        }
        let fd: number
        try {
          fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code
          if (code === 'ENOENT') throw new Error(`The file ${relativePath} does not exist.`)
          if (code === 'ELOOP') throw new Error(`Refused to follow symlink ${relativePath}.`)
          if (code === 'EISDIR') throw new Error(`The path ${relativePath} is a directory; use superagent_workspace_tree to inspect folders.`)
          throw new Error(`The file ${relativePath} could not be opened: ${code ?? (error instanceof Error ? error.message : String(error))}`)
        }
        let buffer: Buffer
        try {
          const stats = fstatSync(fd)
          if (stats.isDirectory()) {
            throw new Error(`The path ${relativePath} is a directory; use superagent_workspace_tree to inspect folders.`)
          }
          if (!stats.isFile()) {
            throw new Error(`The path ${relativePath} is not a readable regular file.`)
          }
          if (stats.size > MAX_WORKSPACE_READ_FILE_BYTES) {
            throw new Error(`File is too large for superagent_workspace_read (${stats.size} bytes; limit 2 MiB). Delegate large file inspection to a worker.`)
          }
          const chunks: Buffer[] = []
          let totalRead = 0
          const maxBytes = MAX_WORKSPACE_READ_FILE_BYTES + 1
          const scratch = Buffer.allocUnsafe(64 * 1024)
          while (true) {
            const toRead = Math.min(scratch.length, maxBytes - totalRead)
            const bytesRead = readSync(fd, scratch, 0, toRead, null)
            if (bytesRead === 0) break
            totalRead += bytesRead
            if (totalRead > MAX_WORKSPACE_READ_FILE_BYTES) {
              throw new Error(`File is too large for superagent_workspace_read (${totalRead}+ bytes; limit 2 MiB). Delegate large file inspection to a worker.`)
            }
            chunks.push(Buffer.from(scratch.subarray(0, bytesRead)))
          }
          buffer = Buffer.concat(chunks, totalRead)
        } finally {
          closeSync(fd)
        }
        if (buffer.subarray(0, 8192).includes(0)) {
          throw new Error('Binary file cannot be read as text.')
        }
        const text = buffer.toString('utf8')
        const lines = (() => {
          if (text.length === 0) return []
          const normalized = text.replace(/\r\n/g, '\n')
          const parts = normalized.split('\n')
          if (normalized.endsWith('\n')) parts.pop()
          return parts
        })()
        const totalLines = lines.length
        if (totalLines === 0) {
          return {
            root,
            target: resolved,
            relative_path: relativePath,
            start_line: args.start_line,
            end_line: 0,
            total_lines: 0,
            truncated: false,
            has_more: false,
            content: '',
          }
        }
        if (args.start_line > totalLines) {
          return {
            root,
            target: resolved,
            relative_path: relativePath,
            start_line: args.start_line,
            end_line: totalLines,
            total_lines: totalLines,
            truncated: false,
            has_more: false,
            content: '',
          }
        }
        const requestedEnd = args.end_line ?? totalLines
        const targetEnd = Math.min(requestedEnd, totalLines)
        const maxEnd = Math.min(targetEnd, args.start_line + MAX_WORKSPACE_READ_LINES - 1)
        const selected: string[] = []
        let usedBytes = 0
        let byteTruncated = false
        for (let index = args.start_line - 1; index < maxEnd; index++) {
          const line = lines[index]!
          const prefix = selected.length ? '\n' : ''
          const needed = Buffer.byteLength(prefix + line, 'utf8')
          if (usedBytes + needed <= MAX_WORKSPACE_READ_BYTES) {
            selected.push(line)
            usedBytes += needed
          } else if (selected.length === 0) {
            selected.push(truncateUtf8CodePoints(line, MAX_WORKSPACE_READ_BYTES))
            byteTruncated = true
            break
          } else {
            byteTruncated = true
            break
          }
        }
        const actualEndLine = args.start_line + selected.length - 1
        const truncated = byteTruncated || actualEndLine < targetEnd
        const hasMore = actualEndLine < totalLines
        return {
          root,
          target: resolved,
          relative_path: relativePath,
          start_line: args.start_line,
          end_line: actualEndLine,
          total_lines: totalLines,
          truncated,
          has_more: hasMore,
          content: selected.join('\n'),
        }
      },
    }),
  ]
}
