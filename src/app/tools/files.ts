/**
 * Bob's organization file tools: traverse a directory tree, create a folder, and move a folder.
 *
 * These tools are plugin-owned, so the Session's `tools.guard` does not run for them: the boundary is enforced here,
 * with the same fence the guard applies to Bob's `write` and `edit` calls (`organization-paths.ts`). A path outside
 * the deployment state directory or a `.1agents/roles/` directory is refused before any filesystem call.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, statSync, type Dirent } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { bobWritePathAllowed, insideDirectory, resolveWithExistingRealpath } from '../organization-paths.ts'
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
}

/** The size of a file, or undefined when it cannot be read. */
function fileSize(path: string): number | undefined {
  try { return statSync(path).size } catch { return undefined }
}

/**
 * Traverse the folders under `root`, at most `depth` levels deep and `limit` entries in all. A symlink is never
 * followed: it can leave the boundary or lead back into the tree.
 */
function walkTree(root: string, depth: number, includeFiles: boolean, limit: number): TreeWalk {
  const walk: TreeWalk = { entries: [], truncated: false, directories: 0, files: 0, skipped: 0 }
  const visit = (directory: string, level: number): TreeEntry[] => {
    const entries: TreeEntry[] = []
    let items: Dirent[]
    try { items = readdirSync(directory, { withFileTypes: true }) } catch { return entries }
    items.sort((left, right) => left.name.localeCompare(right.name))
    for (const item of items) {
      if (walk.directories + walk.files >= limit) { walk.truncated = true; break }
      const full = join(directory, item.name)
      if (item.isSymbolicLink()) { walk.skipped++; continue }
      if (item.isDirectory()) {
        walk.directories++
        const entry: TreeEntry = { path: relative(root, full), name: item.name, type: 'directory' }
        if (level < depth) entry.children = visit(full, level + 1)
        entries.push(entry)
      } else if (item.isFile()) {
        if (!includeFiles) continue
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
