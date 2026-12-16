// A superagent's own files: its role directory, its AGENTS.md, and the skills it can read.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { AGENTS_MD_LIMIT, AgentsMdConflict, Profiles } from '../src/app/profiles.ts'
import type { Superagent } from '../src/core/index.ts'

let stateDir: string
beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'profiles-')) })
afterEach(() => { rmSync(stateDir, { recursive: true, force: true }) })

const member = (fields: Partial<Superagent> = {}): Superagent =>
  ({ id: 'writer', name: 'Writer', role: 'specialist', createdAt: '', ...fields })

/** The directory a specialist's Session runs in. */
const role = (id: string, projectRoot = stateDir): string => join(projectRoot, '.1agents', 'roles', id)

it('gives each superagent its own role directory, so each has its own AGENTS.md', () => {
  const profiles = new Profiles(stateDir)
  const one = profiles.read(member())
  const two = profiles.read(member({ id: 'researcher', name: 'Researcher' }))
  expect(one.directory).toBe(role('writer'))
  expect(two.directory).toBe(role('researcher'))
  // The directory is created on read, so its AGENTS.md can be written straight away.
  expect(one.agentsMd).toBeNull()
})

it('keeps the bound project out of the directory the Session runs in', () => {
  const profiles = new Profiles(stateDir)
  const project = join(stateDir, 'checkout')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'AGENTS.md'), '# The project rules\n')
  const profile = profiles.read(member({ directory: project }))
  // The project it is responsible for is not the project root where its Session works: it never reads the root rules.
  expect(profile.directory).toBe(role('writer', project))
  expect(profile.agentsMd).toBeNull()
  expect(existsSync(join(role('writer', project), 'AGENTS.md'))).toBe(false)
})

it('writes and reads AGENTS.md as the file DSH injects from the working directory', () => {
  const profiles = new Profiles(stateDir)
  const first = profiles.read(member())
  const written = profiles.writeAgentsMd(member(), { content: '# Writer\n\nYou write the copy.', baseMtime: first.agentsMd?.mtime ?? 0 })
  expect(written.agentsMd?.content).toBe('# Writer\n\nYou write the copy.')
  expect(readFileSync(join(role('writer'), 'AGENTS.md'), 'utf8')).toBe('# Writer\n\nYou write the copy.')
  // Reading it back sees the same text, which is what the next request injects.
  expect(profiles.read(member()).agentsMd?.content).toBe('# Writer\n\nYou write the copy.')
})

it('refuses a save over a change it did not see, so an edit is never silently lost', () => {
  const profiles = new Profiles(stateDir)
  const seen = profiles.read(member())
  profiles.writeAgentsMd(member(), { content: 'first', baseMtime: seen.agentsMd?.mtime ?? 0 })
  const stale = seen.agentsMd?.mtime ?? 0
  // Someone else saved in between; the file on disk is newer than what this editor read.
  const current = profiles.read(member()).agentsMd!.mtime
  if (current === stale) {
    // A coarse filesystem clock can leave the mtime equal; touch it forward so the conflict is still exercised.
    writeFileSync(join(role('writer'), 'AGENTS.md'), 'other')
    const touched = profiles.read(member()).agentsMd!.mtime + 1
    expect(() => profiles.writeAgentsMd(member(), { content: 'mine', baseMtime: touched - 2 })).toThrow(AgentsMdConflict)
  } else {
    expect(() => profiles.writeAgentsMd(member(), { content: 'mine', baseMtime: stale })).toThrow(AgentsMdConflict)
  }
})

it('refuses a brief larger than the limit', () => {
  const profiles = new Profiles(stateDir)
  const base = profiles.read(member()).agentsMd?.mtime ?? 0
  expect(() => profiles.writeAgentsMd(member(), { content: 'x'.repeat(AGENTS_MD_LIMIT + 1), baseMtime: base })).toThrow(RangeError)
})

it('lists the skills a superagent can read: bound, the deployment\'s own, and its directory\'s', () => {
  const shipped = join(stateDir, 'shipped-skill.md')
  writeFileSync(shipped, '---\nname: feishu\ndescription: Work with Feishu\n---\n\nBody')
  const local = join(role('writer'), '.agents', 'skills', 'house-style')
  mkdirSync(local, { recursive: true })
  writeFileSync(join(local, 'SKILL.md'), '---\nname: house-style\ndescription: The house voice\n---\n\nBody')
  const profiles = new Profiles(stateDir, () => [{ name: 'feishu', description: 'Work with Feishu', source: 'deployment', path: shipped }])
  const profile = profiles.read(member({ skills: ['feishu', 'transcribe'] }))
  const byName = Object.fromEntries(profile.skills.map(skill => [skill.name, skill]))
  // A name both bound and shipped is listed once, as bound: the superagent was given it on purpose.
  expect(byName.feishu?.source).toBe('bound')
  expect(byName.feishu?.description).toBe('Work with Feishu')
  expect(byName.transcribe?.source).toBe('bound')
  expect(byName['house-style']?.source).toBe('directory')
  expect(byName['house-style']?.description).toBe('The house voice')
  expect(profiles.skill(member({ skills: ['feishu'] }), 'feishu')?.content).toContain('Body')
  expect(profiles.skill(member(), 'nope')).toBeUndefined()
})

it('seeds AGENTS.md from a persona once, and never overwrites a brief a person already wrote', () => {
  const profiles = new Profiles(stateDir)
  const seeded = profiles.read(member({ persona: 'You write the copy, and nothing else.' }))
  expect(seeded.agentsMd?.content).toContain('You write the copy, and nothing else.')
  profiles.writeAgentsMd(member({ persona: 'You write the copy, and nothing else.' }),
    { content: '# Writer\n\nA brief a person wrote.', baseMtime: seeded.agentsMd!.mtime })
  // The persona is only a seed: reading again keeps the person's brief rather than restoring the persona.
  expect(profiles.read(member({ persona: 'A different persona.' })).agentsMd?.content).toBe('# Writer\n\nA brief a person wrote.')
})

it('carries the brief of the directory the specialist used before over, exactly once', () => {
  const legacy = join(stateDir, 'superagents', 'writer')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'AGENTS.md'), '# Writer\n\nThe old brief.\n')
  const profiles = new Profiles(stateDir)
  expect(profiles.read(member()).agentsMd?.content).toBe('# Writer\n\nThe old brief.\n')
  // A later change in the old directory does not overwrite the brief the role directory now holds.
  writeFileSync(join(legacy, 'AGENTS.md'), '# Writer\n\nA newer old brief.\n')
  expect(profiles.read(member()).agentsMd?.content).toBe('# Writer\n\nThe old brief.\n')
})

it('carries the previous `.agents/role` brief into the shared project role directory', () => {
  const legacy = join(stateDir, '.agents', 'role', 'writer')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'AGENTS.md'), '# Writer\n\nThe previous role brief.\n')
  const profiles = new Profiles(stateDir)
  expect(profiles.read(member()).agentsMd?.content).toBe('# Writer\n\nThe previous role brief.\n')
  expect(existsSync(join(role('writer'), 'AGENTS.md'))).toBe(true)
})

it('carries Alice\'s brief over from her own old directory', () => {
  const legacy = join(stateDir, 'specialists', 'alice')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'AGENTS.md'), '# Alice\n\nAlice\'s brief.\n')
  const profiles = new Profiles(stateDir)
  expect(profiles.read(member({ id: 'alice', name: 'Alice' })).agentsMd?.content).toBe('# Alice\n\nAlice\'s brief.\n')
})

it('does not carry a project AGENTS.md over: those are the project\'s rules', () => {
  const project = join(stateDir, 'checkout')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'AGENTS.md'), '# The project rules\n')
  const profiles = new Profiles(stateDir)
  const profile = profiles.read(member({ directory: project }))
  expect(profile.agentsMd).toBeNull()
  expect(profile.directory).toBe(role('writer', project))
})

it('carries the specialist\'s own skills over when the role directory has none', () => {
  const legacy = join(stateDir, 'superagents', 'writer', '.agents', 'skills', 'house-style')
  mkdirSync(legacy, { recursive: true })
  writeFileSync(join(legacy, 'SKILL.md'), '---\nname: house-style\ndescription: The house voice\n---\n\nBody')
  const profiles = new Profiles(stateDir)
  const profile = profiles.read(member())
  expect(profile.skills.map(skill => skill.name)).toContain('house-style')
  expect(profile.skills.find(skill => skill.name === 'house-style')?.source).toBe('directory')
})

it('reuses an existing legacyId role directory and falls back to sessionId when absent', () => {
  const project = join(stateDir, 'project')
  const legacyDir = role('pm-dsh-superagent', project)
  mkdirSync(join(legacyDir, '.agents', 'skills', 'ops'), { recursive: true })
  writeFileSync(join(legacyDir, 'AGENTS.md'), '# Existing PM brief\n')
  writeFileSync(join(legacyDir, 'durable.md'), 'durable note')
  writeFileSync(join(legacyDir, '.agents', 'skills', 'ops', 'SKILL.md'), '---\nname: ops\ndescription: Ops skill\n---\n\nBody')

  const profiles = new Profiles(stateDir)
  const migrated = member({
    id: 'superagent-pm-dsh-superagent',
    sessionId: 'superagent-pm-dsh-superagent',
    legacyId: 'pm-dsh-superagent',
    name: 'PM',
    directory: project,
  })
  const existing = profiles.read(migrated)
  expect(existing.directory).toBe(legacyDir)
  expect(existing.agentsMd?.content).toBe('# Existing PM brief\n')
  expect(existing.skills.map(skill => skill.name)).toContain('ops')
  expect(existsSync(join(legacyDir, 'durable.md'))).toBe(true)

  // When no legacyId directory exists on disk, a new role directory under `<project>/.1agents/roles/<sessionId>` is created.
  const freshNative = member({
    id: 'session-93c2c05b-acd8-4a18-bf53-bff94be41c1a',
    sessionId: 'session-93c2c05b-acd8-4a18-bf53-bff94be41c1a',
    legacyId: 'pm-1acp',
    name: 'PM 1ACP',
    directory: project,
  })
  const created = profiles.read(freshNative)
  expect(created.directory).toBe(role('session-93c2c05b-acd8-4a18-bf53-bff94be41c1a', project))
  expect(existsSync(created.directory)).toBe(true)
})

it('carries over legacyId AGENTS.md and skills from pre-role directories when migrating to sessionId', () => {
  const legacyRole = join(stateDir, '.agents', 'role', 'pm-legacy')
  mkdirSync(join(legacyRole, '.agents', 'skills', 'review'), { recursive: true })
  writeFileSync(join(legacyRole, 'AGENTS.md'), '# Legacy PM\n\nCarried over via legacyId.\n')
  writeFileSync(join(legacyRole, '.agents', 'skills', 'review', 'SKILL.md'), '---\nname: review\ndescription: Review\n---\n\nSteps')

  const profiles = new Profiles(stateDir)
  const migrated = member({
    id: 'session-migrated-uuid-1',
    sessionId: 'session-migrated-uuid-1',
    legacyId: 'pm-legacy',
    name: 'Legacy PM',
  })
  const profile = profiles.read(migrated)
  expect(profile.directory).toBe(role('session-migrated-uuid-1'))
  expect(profile.agentsMd?.content).toBe('# Legacy PM\n\nCarried over via legacyId.\n')
  expect(profile.skills.map(skill => skill.name)).toContain('review')
})

it('seeds specialist AGENTS.md with roleKind, workspace, and tool boundary once without overwriting manual edits', () => {
  const project = join(stateDir, 'app-repo')
  mkdirSync(project, { recursive: true })
  const profiles = new Profiles(stateDir)
  const dev = member({
    id: 'session-dev-1',
    sessionId: 'session-dev-1',
    name: 'Backend Dev',
    layer: 'specialist',
    roleKind: 'developer',
    directory: project,
    persona: 'Own backend APIs and tests.',
    toolPolicy: {
      filesystem: 'read-write',
      shell: true,
      web: false,
      dispatch: false,
      specificTools: ['lsp'],
      deniedTools: ['pty_panel'],
      writeFenceToWorkspace: true,
    },
  })
  const seeded = profiles.read(dev)
  expect(seeded.agentsMd?.content).toContain('# Backend Dev')
  expect(seeded.agentsMd?.content).toContain('Own backend APIs and tests.')
  expect(seeded.agentsMd?.content).toContain('Role kind: developer')
  expect(seeded.agentsMd?.content).toContain(`Project workspace: ${project}`)
  expect(seeded.agentsMd?.content).toContain('filesystem=read-write')
  expect(seeded.agentsMd?.content).toContain('shell=enabled')
  expect(seeded.agentsMd?.content).toContain('web=disabled')
  expect(seeded.agentsMd?.content).toContain('dispatch=disabled')
  expect(seeded.agentsMd?.content).toContain('Specific tools: lsp')
  expect(seeded.agentsMd?.content).toContain('Denied tools: pty_panel')
  expect(seeded.agentsMd?.content).toContain('Write fence: enforced')

  // Manual edits to AGENTS.md are never overwritten on subsequent reads.
  profiles.writeAgentsMd(dev, { content: '# Backend Dev\n\nCustom manual handbook.\n', baseMtime: seeded.agentsMd!.mtime })
  const afterManual = profiles.read({ ...dev, roleKind: 'architect' })
  expect(afterManual.agentsMd?.content).toBe('# Backend Dev\n\nCustom manual handbook.\n')
})
