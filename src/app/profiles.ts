/**
 * A superagent's own files: the `AGENTS.md` of the directory its Session runs in, which DSH injects into every request, and the
 * skills it can read. The profile is what makes a superagent a person with a standing brief rather than a prompt string: the
 * brief is a file the person can read and edit, and the next request uses it.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkedSuperagentId, legacySuperagentDirectories, sessionWorkingDirectory, type Superagent } from '../core/index.ts'
import { specialistBoundarySummary } from './sessions.ts'

/** The most `AGENTS.md` may hold; a brief longer than this is a document, not a briefing. */
export const AGENTS_MD_LIMIT = 64 * 1024
/** The file DSH reads from a Session's working directory, and that the panel edits here. */
export const AGENTS_MD = 'AGENTS.md'

/** One skill a superagent can read. */
export interface SkillRow {
  name: string
  description: string
  /** Where the skill came from: bound to the superagent, shipped with the deployment, or in the superagent's own directory. */
  source: 'bound' | 'deployment' | 'directory'
  path: string
}
/** A superagent's profile as the panel reads it. */
export interface ProfileView {
  id: string
  name: string
  /** The directory its Session runs in. */
  directory: string
  /** Its `AGENTS.md`, when one exists. */
  agentsMd: { path: string; content: string; mtime: number } | null
  skills: SkillRow[]
}
/** What the panel writes to `AGENTS.md`: the new text, and the version it was editing. */
export interface AgentsMdWrite { content: string; baseMtime: number }

/** Raised when the file changed since the panel read it, so a save cannot silently overwrite someone else's edit. */
export class AgentsMdConflict extends Error {}

const splitFrontMatter = (text: string): { name?: string; description?: string } => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!match) return {}
  const field = (key: string) => new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(match[1]!)?.[1]?.trim()
  return { name: field('name'), description: field('description') }
}

/**
 * Reads and writes a superagent's profile. The directory is the role directory its Session runs in, so the file this edits is
 * the file DSH injects: `<project-root>/.1agents/roles/<id>`, or `<stateDir>/.1agents/roles/<id>` when no project is bound.
 * The bound project's own `AGENTS.md` is never used as the role brief.
 */
export class Profiles {
  /**
   * @param stateDir The deployment's state directory, the root of each superagent's role directory.
   * @param skills The deployment's own skills, by name, read-only here.
   */
  constructor(private readonly stateDir: string, private readonly skills: () => SkillRow[] = () => []) {}

  /** The directory a superagent runs in, created when missing so its `AGENTS.md` can be written. */
  workspace(superagent: Superagent): string {
    const directory = sessionWorkingDirectory(superagent, this.stateDir, existsSync)
    if (!existsSync(directory)) mkdirSync(directory, { recursive: true })
    return directory
  }
  /** A superagent's profile: its directory, its `AGENTS.md` if it has one, and the skills it can read. */
  read(superagent: Superagent): ProfileView {
    const directory = this.workspace(superagent)
    this.carryOver(superagent, directory)
    const path = join(directory, AGENTS_MD)
    // A persona registered before AGENTS.md existed (and for specialists, their initial role/tool boundary summary)
    // seeds the file once, so the panel edits the same text DSH injects, and a later manual edit is never overwritten.
    if (!existsSync(path)) {
      const persona = superagent.persona?.trim()
      const boundary = specialistBoundarySummary(superagent)
      if (persona || boundary) {
        const parts = [`# ${superagent.name}`]
        if (persona) parts.push(persona)
        if (boundary) parts.push(`## Role & Tool Boundary\n\n${boundary}`)
        writeFileSync(path, `${parts.join('\n\n')}\n`)
      }
    }
    const agentsMd = existsSync(path)
      ? { path, content: readFileSync(path, 'utf8'), mtime: Math.round(statSync(path).mtimeMs) }
      : null
    return { id: superagent.id, name: superagent.name, directory, agentsMd, skills: this.skillsOf(superagent, directory) }
  }
  /**
   * Move the specialist's own files over from the directory it used before the role directory existed. Only its own brief and
   * skills move: an `AGENTS.md` in the bound project directory is that project's rules, and the specialist must not read them.
   * The copy happens only while the role directory has none, so it repeats safely on every startup.
   */
  private carryOver(superagent: Superagent, directory: string): void {
    // `.agents/role/<id>` was the previous role directory; the older state-local `superagents/` and `specialists/`
    // directories remain fallbacks for deployments that predate it. Also fall back to `legacyId` for v15-migrated roles.
    const ids = [superagent.id]
    const legacyId = superagent.legacyId?.trim()
    if (legacyId && legacyId !== superagent.id) ids.push(checkedSuperagentId(legacyId))
    const legacy = ids.flatMap(id => [
      join(this.stateDir, '.agents', 'role', id),
      ...legacySuperagentDirectories(id, this.stateDir),
    ])
    const path = join(directory, AGENTS_MD)
    if (!existsSync(path)) {
      for (const old of legacy) {
        const source = join(old, AGENTS_MD)
        if (!existsSync(source)) continue
        copyFileSync(source, path)
        break
      }
    }
    const skills = join(directory, '.agents', 'skills')
    if (existsSync(skills)) return
    for (const old of legacy) {
      const source = join(old, '.agents', 'skills')
      if (!existsSync(source)) continue
      mkdirSync(join(directory, '.agents'), { recursive: true })
      cpSync(source, skills, { recursive: true })
      break
    }
  }
  /**
   * Write a superagent's `AGENTS.md`. An empty body deletes nothing: it writes an empty brief, which is what a person clearing
   * the box means, and DSH injects nothing for an empty file.
   * @throws AgentsMdConflict when the file changed since `baseMtime`; the caller shows the newer text instead.
   */
  writeAgentsMd(superagent: Superagent, write: AgentsMdWrite): ProfileView {
    const directory = this.workspace(superagent)
    const path = join(directory, AGENTS_MD)
    if (write.content.length > AGENTS_MD_LIMIT) throw new RangeError(`AGENTS.md exceeds ${AGENTS_MD_LIMIT} bytes`)
    if (existsSync(path) && Math.round(statSync(path).mtimeMs) !== write.baseMtime) throw new AgentsMdConflict('AGENTS.md changed since it was read')
    writeFileSync(path, write.content)
    return this.read(superagent)
  }
  /**
   * The skills a superagent can read: the ones the lead bound to it, the deployment's own, and any in its directory's
   * `.agents/skills`. A bound name that the deployment also ships is listed once, as bound.
   */
  skillsOf(superagent: Superagent, directory = this.workspace(superagent)): SkillRow[] {
    const rows = new Map<string, SkillRow>()
    for (const skill of this.skills()) rows.set(skill.name, { ...skill, source: 'deployment' })
    for (const name of superagent.skills ?? []) {
      const known = rows.get(name)
      rows.set(name, { name, description: known?.description ?? '', source: 'bound', path: known?.path ?? '' })
    }
    const local = join(directory, '.agents', 'skills')
    if (existsSync(local)) {
      for (const entry of readdirSync(local)) {
        const path = join(local, entry, 'SKILL.md')
        if (!existsSync(path)) continue
        const { name, description } = splitFrontMatter(readFileSync(path, 'utf8'))
        if (name) rows.set(name, { name, description: description ?? '', source: 'directory', path })
      }
    }
    return [...rows.values()]
  }
  /** The text of one skill's `SKILL.md`, when the superagent can read it. */
  skill(superagent: Superagent, name: string): { name: string; content: string } | undefined {
    const row = this.skillsOf(superagent).find(skill => skill.name === name)
    if (!row?.path) return undefined
    return { name: row.name, content: readFileSync(row.path, 'utf8') }
  }
}
