/** Birth memory, living cards, sleep consolidation, and stage-signal interpretation. */
import { dirname, join, relative } from 'node:path'

/** One compact completed job from the 1acp birth view. Prompt text and secrets are never accepted. */
export interface BirthJob {
  title: string
  traceId: string
  resultDigest?: string
  artifacts: Array<{ name: string; sha256?: string }>
}

/** A routing card stored on the active roster. It is display metadata, not a prompt. */
export interface LivingCard { summary: string; currentFocus: string; updatedAt: string }

/** The three questions asked when a complex task or todo list clears. */
export interface ConsolidationRequest {
  superagentId: string
  cardDrift?: { summary: string; currentFocus: string }
  facts?: string[]
  templateProposal?: string
}

const MAX_JOBS = 4
const MAX_JOB_BYTES = 1024
const SECRET = /token|secret|password|authorization|api[_-]?key/iu

/** Turn the newest completed jobs into a one-line card. Titles only; no prompt text. */
export function birthCard(jobs: readonly BirthJob[], at: string): LivingCard {
  const titles = jobs.map(job => job.title.trim()).filter(Boolean).slice(0, MAX_JOBS)
  const summary = (titles.slice(0, 2).join('; ') || 'New resident workspace').slice(0, 240)
  return { summary, currentFocus: (titles[0] ?? summary).slice(0, 160), updatedAt: at }
}

/** Keep only safe, compact birth rows. Anything over 1 KiB or shaped like a secret is dropped. */
export function sanitizeBirthJobs(raw: unknown): BirthJob[] {
  const rows = Array.isArray(raw) ? raw : []
  return rows.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const row = item as Record<string, unknown>
    if (Object.keys(row).some(key => SECRET.test(key))) return []
    const title = typeof row.title === 'string' ? row.title.trim() : ''
    const traceId = typeof row.traceId === 'string' ? row.traceId.trim() : ''
    const resultDigest = typeof row.resultDigest === 'string' && /^[a-f0-9]{64}$/i.test(row.resultDigest) ? row.resultDigest.toLowerCase() : undefined
    if (!title || title === '[redacted]' || !traceId) return []
    const artifacts = (Array.isArray(row.artifacts) ? row.artifacts : []).flatMap(artifact => {
      if (!artifact || typeof artifact !== 'object') return []
      const value = artifact as Record<string, unknown>
      const name = typeof value.name === 'string' ? value.name.trim() : ''
      if (!name || name === '[redacted]') return []
      const sha256 = typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(value.sha256) ? value.sha256.toLowerCase() : undefined
      return [{ name: name.slice(0, 80), ...sha256 ? { sha256 } : {} }]
    }).slice(0, 8)
    const job = { title: title.slice(0, 180), traceId: traceId.slice(0, 180), ...resultDigest ? { resultDigest } : {}, artifacts }
    return Buffer.byteLength(JSON.stringify(job)) <= MAX_JOB_BYTES ? [job] : []
  }).slice(0, MAX_JOBS)
}

/** Files a new resident may receive. Existing README.md and AGENTS.md are never included. */
export function genesisFiles(roleDir: string, jobs: readonly BirthJob[], exists: (path: string) => boolean): Array<{ path: string; content: string }> {
  const card = birthCard(jobs, '')
  const memory = ['# Genesis memory', '', card.summary, '', ...jobs.map(job => `- ${job.title} (${job.traceId})`)].join('\n') + '\n'
  const candidates = [
    ['README.md', `# ${card.currentFocus}\n\n${card.summary}\n`],
    ['AGENTS.md', `# Resident\n\n${card.summary}\n`],
    ['tdai-memory/genesis.md', memory],
  ] as const
  return candidates.flatMap(([name, content]) => {
    const path = join(roleDir, name)
    if (!path.startsWith(roleDir) || relative(roleDir, path).startsWith('..') || exists(path)) return []
    return [{ path, content }]
  })
}

/** Facts worth keeping are short and few. Transcripts and secret-shaped text are skipped. */
export function durableFacts(facts: readonly string[] | undefined): string[] {
  if (!facts?.length || facts.length > 5) return []
  return facts.flatMap(fact => {
    const text = fact.trim()
    if (!text || text.length > 240 || SECRET.test(text) || text.split('\n').length > 2) return []
    return [text]
  })
}

/** Consecutive gate failures stop the habit. A downgrade candidate only asks a person. */
export function stageSignalKind(name: string, data: { suggestion?: string; consecutiveFailures?: number } = {}): 'revert-to-stage0' | 'downgrade-candidate' | undefined {
  const suggestion = data.suggestion ?? (name === 'revert-to-stage0' || name === 'downgrade-candidate' ? name : undefined)
  if (name === 'task_health' || suggestion) {
    if (suggestion === 'revert-to-stage0' || (data.consecutiveFailures ?? 0) >= 2) return 'revert-to-stage0'
    if (suggestion === 'downgrade-candidate') return 'downgrade-candidate'
  }
  return undefined
}

/** Parent directory creation for a planned file. The caller writes only paths this module returned. */
export function parentOf(path: string): string { return dirname(path) }
