import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildFallbackHandoff,
  extractSessionHandoff,
  FALLBACK_MAX_CHARS,
  FALLBACK_MAX_TURNS,
  formatHandoffInjection,
  formatInheritedMemoryMarkdown,
  ONE_SESSION_MAX_BUFFER,
  ONE_SESSION_TIMEOUT_MS,
  safeHandoffFilename,
  writeInheritedMemoryFile,
  type OneSessionRunner,
} from '../src/app/session-handoff.ts'

function fakeContext(options: {
  liveEvents?: unknown[]
  persistedEvents?: unknown[]
  cwd?: string
  agentPreset?: string
  live?: boolean
} = {}) {
  const flush = vi.fn(async () => {})
  const open = vi.fn(async () => {
    let sent = false
    return {
      read: async () => {
        if (sent) return { events: [] }
        sent = true
        return { events: options.persistedEvents ?? [] }
      },
      [Symbol.asyncDispose]: async () => {},
    }
  })
  const liveAgent = options.live === false
    ? undefined
    : {
        id: 'session-abc-123',
        session: {
          id: 'session-abc-123',
          header: { cwd: options.cwd, agentPreset: options.agentPreset },
          snapshotEvents: () => options.liveEvents ?? [],
        },
      }
  const ctx = {
    sessionPersistence: { flush, open },
    agents: { get: (id: string) => (liveAgent && id === liveAgent.id ? liveAgent : undefined) },
    workingDirectory: { get: () => options.cwd ?? '' },
  }
  return { ctx: ctx as never, flush, open }
}

describe('deterministic memory handoff extractor', () => {
  it('flushes persistence and invokes 1session trajectory with exact CLI flags and preserved environment', async () => {
    const order: string[] = []
    const { ctx, flush } = fakeContext({ cwd: '/Users/scott/src/1acp', agentPreset: 'default' })
    flush.mockImplementation(async () => { order.push('flush') })

    const calls: Parameters<OneSessionRunner>[] = []
    const runner: OneSessionRunner = async (command, args, opts) => {
      order.push('exec')
      calls.push([command, args, opts])
      return {
        stdout: JSON.stringify({
          schemaVersion: '1',
          view: 'handoff',
          redacted: true,
          redactionCount: 2,
          session: { id: 'session-abc-123', provider: 'dsh', workspace: '/Users/scott/src/1acp' },
          stats: { totalTurns: 6, includedTurns: 4 },
          goal: 'Refactor promotion flow',
          turns: [{}, {}, {}, {}],
          deliverables: ['src/app/promote.ts'],
          pitfalls: [],
          charCount: 42,
          markdown: '# Trajectory Handoff\n\nImplemented promotion redesign.',
        }),
        stderr: '',
      }
    }

    const customEnv = {
      HOME: '/Users/scott',
      DSH_HOME: '/Users/scott/.dsh',
      DSH_SESSIONS_DIR: '/Users/scott/.dsh/sessions',
      PATH: '/opt/homebrew/bin:/usr/bin',
    }
    const handoff = await extractSessionHandoff(ctx, 'session-abc-123', { runner, env: customEnv })

    expect(order).toEqual(['flush', 'exec'])
    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBe('1session')
    expect(calls[0]![1]).toEqual(['trajectory', 'session-abc-123', '--view', 'handoff', '--no-index', '--json'])
    expect(calls[0]![2]).toMatchObject({
      timeout: ONE_SESSION_TIMEOUT_MS,
      maxBuffer: ONE_SESSION_MAX_BUFFER,
      env: expect.objectContaining(customEnv),
    })
    expect(handoff).toEqual({
      sourceSessionId: 'session-abc-123',
      extractor: '1session',
      cwd: '/Users/scott/src/1acp',
      agentPreset: 'default',
      totalTurns: 6,
      includedTurns: 4,
      goal: 'Refactor promotion flow',
      redacted: true,
      charCount: 42,
      markdown: '# Trajectory Handoff\n\nImplemented promotion redesign.',
    })
  })

  it('falls back deterministically when 1session is unavailable (ENOENT, non-zero exit, or invalid JSON)', async () => {
    const events: unknown[] = []
    for (let turn = 1; turn <= 12; turn++) {
      events.push({
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `User turn ${turn}` }] },
      })
      events.push({
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'reasoning', text: `SECRET_REASONING_${turn}` },
              { type: 'tool-call', name: `tool_${turn}` },
              { type: 'text', text: `Assistant reply ${turn}` },
            ],
          },
        },
      })
      events.push({
        type: 'tool/result',
        data: { name: `tool_${turn}`, output: `BULKY_TOOL_RESULT_BODY_${turn}_${'x'.repeat(2000)}` },
      })
    }

    const failures: OneSessionRunner[] = [
      async () => { throw Object.assign(new Error('spawn 1session ENOENT'), { code: 'ENOENT' }) },
      async () => { throw Object.assign(new Error('Command failed with exit code 1'), { code: 1 }) },
      async () => ({ stdout: '{not valid json', stderr: '' }),
      async () => ({ stdout: JSON.stringify({ markdown: '' }), stderr: '' }),
    ]

    for (const runner of failures) {
      const { ctx } = fakeContext({ liveEvents: events, cwd: '/srv/project', agentPreset: 'default' })
      const handoff = await extractSessionHandoff(ctx, 'session-abc-123', { runner })
      expect(handoff.extractor).toBe('fallback')
      expect(handoff.cwd).toBe('/srv/project')
      expect(handoff.agentPreset).toBe('default')
      expect(handoff.totalTurns).toBe(12)
      expect(handoff.includedTurns).toBe(FALLBACK_MAX_TURNS)
      // Keeps only the last 10 turns (3..12), omits 1..2, omits reasoning & bulky tool results, keeps tool names.
      expect(handoff.markdown).toContain('User turn 12')
      expect(handoff.markdown).toContain('User turn 3')
      expect(handoff.markdown).not.toContain('User turn 1\n')
      expect(handoff.markdown).not.toContain('SECRET_REASONING_')
      expect(handoff.markdown).not.toContain('BULKY_TOOL_RESULT_BODY_')
      expect(handoff.markdown).toContain('tool_12')
      expect(handoff.markdown.length).toBeLessThanOrEqual(FALLBACK_MAX_CHARS)
    }
  })

  it('reads cold persisted events in fallback mode and bounds massive transcripts to ~8000 chars', async () => {
    const hugeEvents = [
      { type: 'session/header', data: { cwd: '/srv/cold-repo', agentPreset: 'codex-default' } },
      ...Array.from({ length: 12 }, (_, idx) => ([
        { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Prompt ${idx + 1}: ${'A'.repeat(2500)}` }] } },
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `Answer ${idx + 1}: ${'B'.repeat(2500)}` }] } } },
      ])).flat(),
    ]
    const { ctx, open } = fakeContext({ live: false, persistedEvents: hugeEvents })
    const runner: OneSessionRunner = async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }

    const handoff = await extractSessionHandoff(ctx, 'session-cold-9', { runner })
    expect(open).toHaveBeenCalledWith('session-cold-9', 'read')
    expect(handoff.extractor).toBe('fallback')
    expect(handoff.cwd).toBe('/srv/cold-repo')
    expect(handoff.agentPreset).toBe('codex-default')
    expect(handoff.totalTurns).toBe(12)
    expect(handoff.markdown.length).toBeLessThanOrEqual(FALLBACK_MAX_CHARS)
    expect(handoff.markdown).toContain('Prompt 12:')
  })

  it('rethrows when aborted via AbortSignal instead of falling back', async () => {
    const { ctx } = fakeContext()
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    const runner: OneSessionRunner = async (_cmd, _args, opts) => {
      opts.signal?.throwIfAborted()
      return { stdout: '', stderr: '' }
    }
    await expect(extractSessionHandoff(ctx, 'session-abc-123', { runner, signal: controller.signal })).rejects.toThrow('cancelled')
  })

  it('sanitizes filenames, writes durable memory strictly inside tdai-memory, and formats agent.inject context', () => {
    expect(safeHandoffFilename('session-267d01f9')).toBe('inherited-session-267d01f9.md')
    expect(safeHandoffFilename('../../etc/passwd')).toBe('inherited-etc_passwd.md')
    expect(safeHandoffFilename('...')).toMatch(/^inherited-[0-9a-f]{16}\.md$/)

    const roleDir = mkdtempSync(join(tmpdir(), 'dsh-handoff-role-'))
    try {
      const handoff = buildFallbackHandoff('session-src-1', [
        { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Ship v2' }] } } as never,
        { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Ready to ship v2.' }] } } } as never,
      ], { cwd: '/srv/app', agentPreset: 'default' })

      const meta = {
        promotedAt: '2026-12-17T03:00:00.000Z',
        targetSuperagentId: 'pm-app',
        targetSessionId: 'session-native-1',
        merged: false,
      }
      const writtenPath = writeInheritedMemoryFile(roleDir, handoff, meta)
      expect(writtenPath).toBe(join(roleDir, 'tdai-memory', 'inherited-session-src-1.md'))
      const fileText = readFileSync(writtenPath, 'utf8')
      expect(fileText).toContain('source_session_id: session-src-1')
      expect(fileText).toContain('target_session_id: session-native-1')
      expect(fileText).toContain('Ship v2')

      const injection = formatHandoffInjection(handoff, { ...meta, memoryFilePath: writtenPath })
      expect(injection.summary).toContain('session-src-1')
      expect(injection.text).toContain('session-src-1')
      expect(injection.text).toContain('2026-12-17T03:00:00.000Z')
      expect(injection.text).toContain('/srv/app')
      expect(injection.text).toContain('archived')
      expect(injection.text).toContain('forwarded')
      expect(injection.text).toContain('Ship v2')

      // YAML scalar sanitization + optional targetAgentPreset + activeWorkSummary in unified template.
      const sanitizedMd = formatInheritedMemoryMarkdown(
        { ...handoff, agentPreset: 'old\npreset', cwd: '/srv/a\r\nb' },
        {
          promotedAt: '2026-12-17T03:00:00.000Z',
          targetSuperagentId: 'sa-123\n---\ninjected: true',
          targetSessionId: 'session-native-1',
          targetAgentPreset: 'oneagents-acp-agy2-pm\nextra: 1',
          activeWorkSummary: '### Active Tasks\n- `job-7` Running',
          merged: false,
        },
      )
      expect(sanitizedMd.split('\n').filter(line => line === '---')).toHaveLength(2)
      expect(sanitizedMd).toContain('target_superagent_id: sa-123 --- injected: true')
      expect(sanitizedMd).toContain('to_agent_preset: oneagents-acp-agy2-pm extra: 1')
      expect(sanitizedMd).toContain('## Active 1ACP Work Snapshot')
      expect(sanitizedMd).toContain('job-7')

      const richInjection = formatHandoffInjection(handoff, {
        ...meta,
        memoryFilePath: writtenPath,
        targetAgentPreset: 'oneagents-acp-agy2-pm',
        activeWorkSummary: '### Active Tasks\n- `job-7` Running',
      })
      expect(richInjection.text).toContain('Target Preset: oneagents-acp-agy2-pm')
      expect(richInjection.text).toContain('## In-Flight 1ACP Work')
      expect(richInjection.text).toContain('job-7')
    } finally {
      rmSync(roleDir, { recursive: true, force: true })
    }
  })
})
