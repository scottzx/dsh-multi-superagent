/**
 * Deterministic memory handoff extractor for Session Promotion.
 *
 * Primary path: flushes DSH session persistence and runs `1session trajectory <sourceSessionId> --view handoff --no-index --json`
 * so promoted superagent Sessions inherit a bounded, redacted, deterministic trajectory without an extra LLM call.
 *
 * Fallback path: when `1session` is unavailable (ENOENT, non-zero exit, unparseable output, or in-memory test sessions not on
 * disk), reads events directly from the live `Agent.session` or `sessionPersistence` and deterministically renders metadata plus
 * up to the last 10 user/assistant turns (omitting reasoning blocks and bulky tool results, keeping tool names), bounded to ~8000
 * characters.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Default timeout for invoking `1session trajectory` (milliseconds). */
export const ONE_SESSION_TIMEOUT_MS = 15_000
/** Maximum stdout/stderr buffer for `1session trajectory` (bytes). */
export const ONE_SESSION_MAX_BUFFER = 2 * 1024 * 1024
/** Maximum number of recent turns kept by the deterministic fallback extractor. */
export const FALLBACK_MAX_TURNS = 10
/** Maximum markdown character budget for the deterministic fallback extractor. */
export const FALLBACK_MAX_CHARS = 8_000

/** Raw JSON payload emitted by `1session trajectory <id> --view handoff --no-index --json`. */
export interface OneSessionTrajectory {
  schemaVersion?: string
  view?: string
  redacted?: boolean
  redactionCount?: number
  session?: {
    id?: string
    provider?: string
    workspace?: string
    createdAt?: string
    updatedAt?: string
    sizeBytes?: number
  }
  stats?: {
    totalTurns?: number
    includedTurns?: number
    totalEvents?: number
    droppedNoiseEvents?: number
    filesChanged?: number
    commands?: number
    errors?: number
    models?: string[]
  }
  goal?: string
  turns?: unknown[]
  deliverables?: unknown[]
  pitfalls?: unknown[]
  truncated?: boolean
  charBudget?: number
  charCount?: number
  markdown: string
}

/** Normalized handoff artifact consumed by promotion memory persistence and `agent.inject`. */
export interface SessionHandoff {
  sourceSessionId: string
  extractor: '1session' | 'fallback'
  cwd?: string
  agentPreset?: string
  totalTurns: number
  includedTurns: number
  goal?: string
  redacted?: boolean
  charCount: number
  markdown: string
}

/** Injectable subprocess runner for `1session`, used to test exact CLI arguments and fallback behavior. */
export type OneSessionRunner = (
  command: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>

export interface ExtractHandoffOptions {
  /** Abort signal forwarded to `execFile`. */
  signal?: AbortSignal
  /** Timeout override in milliseconds (defaults to 15s). */
  timeoutMs?: number
  /** Injectable command runner for tests. */
  runner?: OneSessionRunner
  /** Environment override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv
}

export interface HandoffMetadata {
  promotedAt: string
  targetSuperagentId: string
  targetSessionId: string
  memoryFilePath?: string
  merged?: boolean
  targetAgentPreset?: string
  activeWorkSummary?: string
}

/** Shell handoff transition kinds sharing one YAML-sanitized memory file and silent-injection formatter. */
export type ShellHandoffKind = 'promote' | 'merge' | 'rotate'

/** Normalized metadata for durable handoff memory files and silent `agent.inject` context across promote, merge, and rotate. */
export interface ShellHandoffMemoryInput {
  kind: ShellHandoffKind
  timestamp: string
  superagentId: string
  superagentName?: string
  fromSessionId: string
  toSessionId: string
  fromAgentPreset?: string
  toAgentPreset?: string
  reason?: string
  memoryFilePath?: string
  activeWorkSummary?: string
}

const defaultRunner: OneSessionRunner = (command, args, options) =>
  new Promise((resolvePromise, rejectPromise) => {
    execFile(
      command,
      [...args],
      {
        encoding: 'utf8',
        env: options.env,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        signal: options.signal,
      },
      (error, stdout, stderr) => {
        if (error) {
          rejectPromise(error)
          return
        }
        resolvePromise({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      },
    )
  })

/** Build child environment preserving `HOME`, `DSH_HOME`, `DSH_SESSIONS_DIR`, and `PATH`. */
function buildOneSessionEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  for (const key of ['HOME', 'DSH_HOME', 'DSH_SESSIONS_DIR', 'PATH'] as const) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key]
  }
  return env
}

function parseTrajectoryJson(stdout: string): OneSessionTrajectory | undefined {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const record = parsed as Record<string, unknown>
  if (typeof record.markdown !== 'string' || !record.markdown.trim()) return undefined
  return record as unknown as OneSessionTrajectory
}

/** Read live session metadata (`cwd` and `agentPreset`) without waking cold sessions. */
function liveSessionMetadata(ctx: Context, sourceSessionId: string): { cwd?: string; agentPreset?: string } {
  const agent = ctx.agents?.get(sourceSessionId as SessionId)
  if (!agent) return {}
  let cwd: string | undefined
  try {
    const working = ctx.workingDirectory?.get(agent.session)
    if (typeof working === 'string' && working.trim()) cwd = working.trim()
  } catch { /* ignore */ }
  const header = (agent.session as { header?: { cwd?: unknown; agentPreset?: unknown } } | undefined)?.header
  if (!cwd && typeof header?.cwd === 'string' && header.cwd.trim()) cwd = header.cwd.trim()
  const agentPreset = typeof header?.agentPreset === 'string' && header.agentPreset.trim() ? header.agentPreset.trim() : undefined
  return { ...cwd ? { cwd } : {}, ...agentPreset ? { agentPreset } : {} }
}

/** Read raw events for fallback extraction from live `Agent.session` or persisted session log. */
async function readSourceEvents(ctx: Context, sourceSessionId: string): Promise<{ events: readonly SessionEvent[]; cwd?: string; agentPreset?: string }> {
  const liveMeta = liveSessionMetadata(ctx, sourceSessionId)
  const id = sourceSessionId as SessionId
  const agent = ctx.agents?.get(id)
  if (agent) {
    const session = agent.session as {
      snapshotEvents?: () => readonly SessionEvent[]
      readEvents?: () => Promise<readonly SessionEvent[]> | readonly SessionEvent[]
    }
    let events: readonly SessionEvent[] = []
    if (typeof session.snapshotEvents === 'function') {
      events = session.snapshotEvents()
    } else if (typeof session.readEvents === 'function') {
      events = await session.readEvents()
    }
    return { events, ...liveMeta }
  }
  if (typeof ctx.sessionPersistence?.open === 'function') {
    try {
      await using handle = await ctx.sessionPersistence.open(id, 'read')
      const loaded: SessionEvent[] = []
      for (let offset = 0; ; ) {
        const { events: batch } = await handle.read(offset, 512)
        if (!batch.length) break
        loaded.push(...batch)
        offset += batch.length
      }
      return { events: loaded, ...liveMeta }
    } catch {
      return { events: [], ...liveMeta }
    }
  }
  return { events: [], ...liveMeta }
}

interface ExtractedTurn {
  index: number
  user: string
  assistant: string[]
  tools: string[]
}

function summarizeUserContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text.trim())
    } else if (block.type === 'image') {
      parts.push('[image]')
    } else if (block.type === 'file') {
      const name = typeof block.name === 'string' && block.name.trim() ? `: ${block.name.trim()}` : ''
      parts.push(`[file${name}]`)
    }
  }
  return parts.join('\n').trim()
}

function extractAssistantContent(content: unknown): { text: string; tools: string[] } {
  if (!Array.isArray(content)) return { text: '', tools: [] }
  const texts: string[] = []
  const tools: string[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    const type = typeof block.type === 'string' ? block.type : ''
    // Omit reasoning/thinking blocks and bulky tool results.
    if (type === 'reasoning' || type === 'thinking' || type === 'redacted_thinking' || type === 'tool_result' || type === 'tool-result') {
      continue
    }
    if (type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      texts.push(block.text.trim())
    } else if (type === 'tool-call' || type === 'tool_call' || type === 'tool_use' || type === 'toolCall') {
      const name = typeof block.name === 'string' ? block.name.trim()
        : typeof block.toolName === 'string' ? block.toolName.trim() : ''
      if (name) tools.push(name)
    }
  }
  return { text: texts.join('\n').trim(), tools }
}

function clipText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 16) return text.slice(0, maxChars)
  return `${text.slice(0, maxChars - 14).trimEnd()} … [truncated]`
}

function renderTurnMarkdown(turn: ExtractedTurn, perMessageBudget: number): string {
  const lines: string[] = [`### Turn ${turn.index}`]
  if (turn.user) lines.push(`**User:** ${clipText(turn.user, perMessageBudget)}`)
  if (turn.tools.length) lines.push(`**Tools:** ${turn.tools.join(', ')}`)
  const assistantText = turn.assistant.join('\n\n').trim()
  if (assistantText) lines.push(`**Assistant:** ${clipText(assistantText, perMessageBudget)}`)
  return lines.join('\n')
}

/** Deterministically extract metadata and up to the last 10 turns from raw DSH `SessionEvent`s. */
export function buildFallbackHandoff(
  sourceSessionId: string,
  events: readonly SessionEvent[],
  metadata: { cwd?: string; agentPreset?: string } = {},
): SessionHandoff {
  let cwd = metadata.cwd
  let agentPreset = metadata.agentPreset
  const turns: ExtractedTurn[] = []
  let current: ExtractedTurn | undefined

  const pushTool = (name: string) => {
    const trimmed = name.trim()
    if (!trimmed) return
    if (!current) {
      current = { index: turns.length + 1, user: '', assistant: [], tools: [] }
      turns.push(current)
    }
    if (!current.tools.includes(trimmed)) current.tools.push(trimmed)
  }

  for (const rawEvent of events) {
    const event = rawEvent as { type?: unknown; data?: Record<string, unknown> }
    const type = typeof event.type === 'string' ? event.type : ''
    const data = event.data && typeof event.data === 'object' ? event.data : undefined

    if (type === 'session/header' && data) {
      if (!cwd && typeof data.cwd === 'string' && data.cwd.trim()) cwd = data.cwd.trim()
      if (!agentPreset && typeof data.agentPreset === 'string' && data.agentPreset.trim()) agentPreset = data.agentPreset.trim()
      continue
    }
    if (type === 'working-directory/changed' && data) {
      const nextCwd = typeof data.path === 'string' ? data.path.trim()
        : typeof data.cwd === 'string' ? data.cwd.trim() : ''
      if (nextCwd) cwd = nextCwd
      continue
    }
    if (type === 'user/message' && data) {
      const source = data.source && typeof data.source === 'object' ? data.source as { kind?: unknown; form?: unknown } : undefined
      if (source?.kind === 'time-context' || (source?.kind === 'dsh-superagent' && source.form === 'notice')) continue
      const text = summarizeUserContent(data.content)
      if (!text) continue
      current = { index: turns.length + 1, user: text, assistant: [], tools: [] }
      turns.push(current)
      continue
    }
    if (type === 'assistant/message' && data) {
      const message = data.message && typeof data.message === 'object' ? data.message as { content?: unknown } : undefined
      const { text, tools } = extractAssistantContent(message?.content)
      if (!text && !tools.length) continue
      if (!current) {
        current = { index: turns.length + 1, user: '', assistant: [], tools: [] }
        turns.push(current)
      }
      if (text) current.assistant.push(text)
      for (const tool of tools) pushTool(tool)
      continue
    }
    if ((type === 'tool/call' || type === 'tool/result') && data) {
      // Omit bulky tool arguments/results; keep only the tool name.
      const toolName = typeof data.name === 'string' ? data.name
        : typeof data.toolName === 'string' ? data.toolName : ''
      if (toolName) pushTool(toolName)
    }
  }

  const totalTurns = turns.length
  const recent = turns.slice(-FALLBACK_MAX_TURNS)
  const headerLines = [
    '# Session Handoff',
    '',
    `- Source Session: \`${sourceSessionId}\``,
    ...cwd ? [`- Workspace: \`${cwd}\``] : [],
    ...agentPreset ? [`- Agent Preset: \`${agentPreset}\``] : [],
    `- Turns: ${recent.length} included / ${totalTurns} total`,
  ]
  const header = headerLines.join('\n')

  if (!recent.length) {
    const markdown = `${header}\n\nNo recorded conversation turns were found in the source Session.`
    return {
      sourceSessionId,
      extractor: 'fallback',
      ...cwd ? { cwd } : {},
      ...agentPreset ? { agentPreset } : {},
      totalTurns: 0,
      includedTurns: 0,
      charCount: markdown.length,
      markdown,
    }
  }

  const sectionIntro = `${header}\n\n## Recent Turns\n\n`
  const remainingBudget = Math.max(512, FALLBACK_MAX_CHARS - sectionIntro.length)
  const perTurnBudget = Math.max(200, Math.floor(remainingBudget / recent.length))
  const perMessageBudget = Math.max(120, Math.floor(perTurnBudget * 0.55))

  const renderedNewestFirst: string[] = []
  let used = 0
  for (let index = recent.length - 1; index >= 0; index--) {
    const block = renderTurnMarkdown(recent[index]!, perMessageBudget)
    const separator = renderedNewestFirst.length ? 2 : 0
    if (used + separator + block.length > remainingBudget && renderedNewestFirst.length > 0) break
    renderedNewestFirst.push(clipText(block, remainingBudget - used - separator))
    used += separator + renderedNewestFirst.at(-1)!.length
  }
  const includedBlocks = renderedNewestFirst.reverse()
  const markdown = clipText(`${sectionIntro}${includedBlocks.join('\n\n')}`, FALLBACK_MAX_CHARS)
  const firstUserGoal = turns[0]?.user ? clipText(turns[0].user, 240) : undefined

  return {
    sourceSessionId,
    extractor: 'fallback',
    ...cwd ? { cwd } : {},
    ...agentPreset ? { agentPreset } : {},
    totalTurns,
    includedTurns: includedBlocks.length,
    ...firstUserGoal ? { goal: firstUserGoal } : {},
    charCount: markdown.length,
    markdown,
  }
}

/**
 * Extract a deterministic handoff from `sourceSessionId`.
 * Flushes `ctx.sessionPersistence`, runs `1session trajectory <id> --view handoff --no-index --json`,
 * and falls back to deterministic local event extraction if `1session` is unavailable or fails.
 */
export async function extractSessionHandoff(
  ctx: Context,
  sourceSessionId: string,
  options: ExtractHandoffOptions = {},
): Promise<SessionHandoff> {
  if (typeof ctx.sessionPersistence?.flush === 'function') {
    await ctx.sessionPersistence.flush()
  }
  const runner = options.runner ?? defaultRunner
  const timeout = options.timeoutMs ?? ONE_SESSION_TIMEOUT_MS
  const env = buildOneSessionEnv(options.env ?? process.env)
  const liveMeta = liveSessionMetadata(ctx, sourceSessionId)

  try {
    const { stdout } = await runner(
      '1session',
      ['trajectory', sourceSessionId, '--view', 'handoff', '--no-index', '--json'],
      { env, timeout, maxBuffer: ONE_SESSION_MAX_BUFFER, ...options.signal ? { signal: options.signal } : {} },
    )
    const parsed = parseTrajectoryJson(stdout)
    if (parsed) {
      const markdown = parsed.markdown.trim()
      const cwd = parsed.session?.workspace?.trim() || liveMeta.cwd
      const totalTurns = typeof parsed.stats?.totalTurns === 'number' ? parsed.stats.totalTurns
        : Array.isArray(parsed.turns) ? parsed.turns.length : 0
      const includedTurns = typeof parsed.stats?.includedTurns === 'number' ? parsed.stats.includedTurns : totalTurns
      return {
        sourceSessionId,
        extractor: '1session',
        ...cwd ? { cwd } : {},
        ...liveMeta.agentPreset ? { agentPreset: liveMeta.agentPreset } : {},
        totalTurns,
        includedTurns,
        ...parsed.goal?.trim() ? { goal: parsed.goal.trim() } : {},
        ...typeof parsed.redacted === 'boolean' ? { redacted: parsed.redacted } : {},
        charCount: typeof parsed.charCount === 'number' ? parsed.charCount : markdown.length,
        markdown,
      }
    }
  } catch (error) {
    if (options.signal?.aborted) throw error
    // Fall through to deterministic local extraction when `1session` is unavailable, exits non-zero, or returns unparseable output.
  }

  const { events, cwd, agentPreset } = await readSourceEvents(ctx, sourceSessionId)
  return buildFallbackHandoff(sourceSessionId, events, { cwd, agentPreset })
}

/** Sanitize a Session id into a safe single filename component that cannot escape its parent directory. */
export function safeSessionFileSegment(sessionId: string): string {
  const sanitized = sessionId
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._-]+/, '')
    .slice(0, 120)
  return sanitized || createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
}

/** Build a sanitized filename `inherited-<safeSourceId>.md` that cannot escape its parent directory. */
export function safeHandoffFilename(sourceSessionId: string): string {
  return `inherited-${safeSessionFileSegment(sourceSessionId)}.md`
}

/** Whether `target` resolves strictly inside `root` (never equal to `root`, never escaping via `..`). */
export function insideDirectory(target: string, root: string): boolean {
  const diff = relative(root, target)
  return diff !== '' && diff !== '..' && !diff.startsWith(`..${sep}`) && !isAbsolute(diff)
}

/** Collapse CR/LF/NUL characters so single-line YAML frontmatter scalars cannot break out of the header block. */
export function sanitizeFrontmatterScalar(value: string): string {
  return value.replace(/[\r\n\u0000]+/g, ' ').trim()
}

/**
 * Persist shell handoff memory to `<roleDir>/tdai-memory/<filename>`.
 * Strictly path-fences the destination inside `<roleDir>/tdai-memory`.
 */
export function writeShellMemoryFile(roleDir: string, filename: string, content: string): string {
  const resolvedRole = resolve(roleDir)
  const memoryDir = resolve(resolvedRole, 'tdai-memory')
  if (!insideDirectory(memoryDir, resolvedRole)) {
    throw new Error(`Invalid role directory for shell memory: ${roleDir}`)
  }
  const filePath = resolve(memoryDir, filename)
  if (!insideDirectory(filePath, memoryDir)) {
    throw new Error(`Shell memory filename escaped tdai-memory directory: ${filename}`)
  }
  mkdirSync(memoryDir, { recursive: true })
  writeFileSync(filePath, content, 'utf8')
  return filePath
}

/** Format durable markdown for promote, merge, or rotate transitions with YAML-sanitized frontmatter and optional active 1ACP work snapshot. */
export function formatShellMemoryMarkdown(handoff: SessionHandoff, meta: ShellHandoffMemoryInput): string {
  const safeCwd = handoff.cwd ? sanitizeFrontmatterScalar(handoff.cwd) : ''
  const safeFromPreset = meta.fromAgentPreset ? sanitizeFrontmatterScalar(meta.fromAgentPreset) : ''
  const safeToPreset = meta.toAgentPreset ? sanitizeFrontmatterScalar(meta.toAgentPreset) : ''
  const safeReason = meta.reason ? sanitizeFrontmatterScalar(meta.reason) : ''
  const frontmatter = meta.kind === 'rotate'
    ? [
        `superagent_id: ${sanitizeFrontmatterScalar(meta.superagentId)}`,
        `from_session_id: ${sanitizeFrontmatterScalar(meta.fromSessionId)}`,
        `to_session_id: ${sanitizeFrontmatterScalar(meta.toSessionId)}`,
        `rotated_at: ${sanitizeFrontmatterScalar(meta.timestamp)}`,
        ...safeFromPreset ? [`from_agent_preset: ${safeFromPreset}`] : [],
        ...safeToPreset ? [`to_agent_preset: ${safeToPreset}`] : [],
        ...safeReason ? [`reason: ${safeReason}`] : [],
        `extractor: ${sanitizeFrontmatterScalar(handoff.extractor)}`,
        ...safeCwd ? [`workspace: ${safeCwd}`] : [],
        `turns_included: ${handoff.includedTurns}`,
        `turns_total: ${handoff.totalTurns}`,
      ]
    : [
        `source_session_id: ${sanitizeFrontmatterScalar(handoff.sourceSessionId)}`,
        `target_superagent_id: ${sanitizeFrontmatterScalar(meta.superagentId)}`,
        `target_session_id: ${sanitizeFrontmatterScalar(meta.toSessionId)}`,
        `promoted_at: ${sanitizeFrontmatterScalar(meta.timestamp)}`,
        `mode: ${meta.kind === 'merge' ? 'merge-inherit' : 'new-inherit'}`,
        `extractor: ${sanitizeFrontmatterScalar(handoff.extractor)}`,
        ...safeCwd ? [`workspace: ${safeCwd}`] : [],
        ...handoff.agentPreset ? [`agent_preset: ${sanitizeFrontmatterScalar(handoff.agentPreset)}`] : [],
        ...safeToPreset ? [`to_agent_preset: ${safeToPreset}`] : [],
        `turns_included: ${handoff.includedTurns}`,
        `turns_total: ${handoff.totalTurns}`,
      ]
  const lines = [
    '---',
    ...frontmatter,
    '---',
    '',
    handoff.markdown.trim(),
    ...(meta.activeWorkSummary?.trim() ? ['', '## Active 1ACP Work Snapshot', '', meta.activeWorkSummary.trim()] : []),
    '',
  ]
  return lines.join('\n')
}

/** Build the concise silent `agent.inject` payload (zero LLM turn) for promote, merge, or rotate transitions. */
export function formatShellHandoffInjection(
  handoff: SessionHandoff,
  meta: ShellHandoffMemoryInput,
): { summary: string; text: string } {
  if (meta.kind === 'rotate') {
    const summary = `Session rotated from ${meta.fromSessionId} (${meta.toAgentPreset ?? ''})`
    const headerLines = [
      `[Session Rotated — Inherited Shift from ${meta.fromSessionId}]`,
      `Superagent: ${meta.superagentName ?? meta.superagentId} (${meta.superagentId})`,
      `Rotated at: ${meta.timestamp}`,
      `Previous Session: ${meta.fromSessionId}${meta.fromAgentPreset ? ` (preset: ${meta.fromAgentPreset})` : ''}`,
      `Current Session: ${meta.toSessionId}${meta.toAgentPreset ? ` (preset: ${meta.toAgentPreset})` : ''}`,
      ...meta.reason ? [`Reason: ${meta.reason}`] : [],
      `Extractor: ${handoff.extractor} (${handoff.includedTurns}/${handoff.totalTurns} turns)`,
      ...meta.memoryFilePath ? [`Durable Memory File: ${meta.memoryFilePath}`] : [],
      'Note: Your previous Session shift has been archived and any future messages addressed to it will be automatically forwarded here. You have taken over this role\'s long-term memory (AGENTS.md and tdai-memory) as well as all in-flight 1ACP tasks, approvals, todos, and room memberships.',
    ]
    const sections = [headerLines.join('\n')]
    if (meta.activeWorkSummary?.trim()) {
      sections.push(`## In-Flight 1ACP Work\n\n${meta.activeWorkSummary.trim()}`)
    }
    sections.push(handoff.markdown.trim())
    return { summary, text: sections.join('\n\n') }
  }

  const merged = meta.kind === 'merge'
  const summary = merged
    ? `Inherited memory merged from ${handoff.sourceSessionId}`
    : `Inherited memory from ${handoff.sourceSessionId}`
  const headerLines = [
    `[Inherited Session Memory — ${merged ? 'Merged' : 'Promoted'} from ${handoff.sourceSessionId}]`,
    `Promoted at: ${meta.timestamp}`,
    `Source Session: ${handoff.sourceSessionId}`,
    `Extractor: ${handoff.extractor} (${handoff.includedTurns}/${handoff.totalTurns} turns)`,
    ...handoff.cwd ? [`Source Workspace: ${handoff.cwd}`] : [],
    ...handoff.agentPreset ? [`Source Preset: ${handoff.agentPreset}`] : [],
    ...meta.toAgentPreset ? [`Target Preset: ${meta.toAgentPreset}`] : [],
    ...meta.memoryFilePath ? [`Durable Memory File: ${meta.memoryFilePath}`] : [],
    'Note: The source Session has been archived. Any future messages addressed to it will be automatically forwarded here.',
  ]
  const sections = [headerLines.join('\n')]
  if (meta.activeWorkSummary?.trim()) {
    sections.push(`## In-Flight 1ACP Work\n\n${meta.activeWorkSummary.trim()}`)
  }
  sections.push(handoff.markdown.trim())
  return { summary, text: sections.join('\n\n') }
}

/** Build the concise silent `agent.inject` payload (zero LLM turn) for a clean (`work-only`) session rotation omitting prior chat history. */
export function formatCleanRotationInjection(meta: Omit<ShellHandoffMemoryInput, 'kind' | 'memoryFilePath'>): { summary: string; text: string } {
  const summary = `Session rotated from ${meta.fromSessionId} (clean shift, work-only${meta.toAgentPreset ? `, ${meta.toAgentPreset}` : ''})`
  const headerLines = [
    `[Session Rotated — Clean Shift (work-only) from ${meta.fromSessionId}]`,
    `Superagent: ${meta.superagentName ?? meta.superagentId} (${meta.superagentId})`,
    `Rotated at: ${meta.timestamp}`,
    `Previous Session: ${meta.fromSessionId}${meta.fromAgentPreset ? ` (preset: ${meta.fromAgentPreset})` : ''}`,
    `Current Session: ${meta.toSessionId}${meta.toAgentPreset ? ` (preset: ${meta.toAgentPreset})` : ''}`,
    ...meta.reason ? [`Reason: ${meta.reason}`] : [],
    'Handoff Mode: work-only (prior conversation transcript intentionally omitted)',
    'Note: Clean rotation — prior conversation history was intentionally omitted to prevent carrying over stale or polluted context. Your previous Session shift has been archived and future messages addressed to it will be automatically forwarded here. You keep this role\'s long-term files (AGENTS.md and tdai-memory) and all migrated 1ACP state (todos, in-flight tasks, approvals, cases, and room memberships). Call todo(action="list") to review your current todo board.',
  ]
  const sections = [headerLines.join('\n')]
  if (meta.activeWorkSummary?.trim()) {
    sections.push(`## In-Flight 1ACP Work\n\n${meta.activeWorkSummary.trim()}`)
  }
  return { summary, text: sections.join('\n\n') }
}

/** Format durable markdown written to `<roleDir>/tdai-memory/inherited-<safeSourceId>.md`. */
export function formatInheritedMemoryMarkdown(handoff: SessionHandoff, meta: HandoffMetadata): string {
  return formatShellMemoryMarkdown(handoff, {
    kind: meta.merged ? 'merge' : 'promote',
    timestamp: meta.promotedAt,
    superagentId: meta.targetSuperagentId,
    fromSessionId: handoff.sourceSessionId,
    toSessionId: meta.targetSessionId,
    ...(meta.targetAgentPreset ? { toAgentPreset: meta.targetAgentPreset } : {}),
    ...(meta.memoryFilePath ? { memoryFilePath: meta.memoryFilePath } : {}),
    ...(meta.activeWorkSummary ? { activeWorkSummary: meta.activeWorkSummary } : {}),
  })
}

/**
 * Persist inherited handoff memory to `<roleDir>/tdai-memory/inherited-<safeSourceId>.md`.
 * Strictly path-fences the destination inside `<roleDir>/tdai-memory`.
 */
export function writeInheritedMemoryFile(roleDir: string, handoff: SessionHandoff, meta: HandoffMetadata): string {
  return writeShellMemoryFile(roleDir, safeHandoffFilename(handoff.sourceSessionId), formatInheritedMemoryMarkdown(handoff, meta))
}

/** Build the concise silent `agent.inject` payload (zero LLM turn) for a promoted or merged superagent Session. */
export function formatHandoffInjection(handoff: SessionHandoff, meta: HandoffMetadata): { summary: string; text: string } {
  return formatShellHandoffInjection(handoff, {
    kind: meta.merged ? 'merge' : 'promote',
    timestamp: meta.promotedAt,
    superagentId: meta.targetSuperagentId,
    fromSessionId: handoff.sourceSessionId,
    toSessionId: meta.targetSessionId,
    ...(meta.targetAgentPreset ? { toAgentPreset: meta.targetAgentPreset } : {}),
    ...(meta.memoryFilePath ? { memoryFilePath: meta.memoryFilePath } : {}),
    ...(meta.activeWorkSummary ? { activeWorkSummary: meta.activeWorkSummary } : {}),
  })
}
