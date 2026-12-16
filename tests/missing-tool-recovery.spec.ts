import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { superagentPrompt } from '../src/app/context.ts'
import { MISSING_TOOL_PLACEHOLDER, missingToolRecoveryText, type RecoveryRole } from '../src/app/missing-tool-recovery.ts'
import { Sessions, type SessionsHost } from '../src/app/sessions.ts'
import { workingDirectoryFake } from './fixtures/working-directory.ts'

const SUPERAGENT = 'Your previous turn stopped because you attempted to call a local tool (such as bash, grep, read, write, edit, glob, or skill) that this resident superagent Session does not have. Never call or test local file/shell/research tools. Use room_post to speak in a room, room_history to read its conversation, and room_members to inspect membership. For delegated work, dispatch with task_dispatch, read tasks with task_get or task_list, continue with task_continue, cancel with task_cancel, review with task_review, and handle approvals with approval_list or approval_answer. Continue handling the pending request now with those inherited coordinator tools.'
const MASTER = 'Your previous turn stopped because you attempted to call a tool outside Bob\'s organization-building surface. Use organization_*, lead_team_*, orchestrator_read/settings/prompts, and bounded read/write/edit/glob/grep for organization files only. Business routing and Layer B dispatch belong to Alice; continue the organization work without calling shell, research, or task tools.'
const COMPANION = 'Your previous turn stopped because you attempted to call a tool that this read-only companion session does not have. Continue using only read-only tools or reply directly.'
const EXPECTED: Record<RecoveryRole, string> = { superagent: SUPERAGENT, master: MASTER, companion: COMPANION }

const pm = { id: 'pm', name: 'PM', role: 'specialist' as const, skills: ['review'], createdAt: '' }
const comp = {
  id: 'session-companion-pm', sessionId: 'session-companion-pm', name: 'PM Companion',
  role: 'specialist' as const, layer: 'specialist' as const, roleKind: 'companion' as const,
  parentSessionId: 'pm', createdAt: '',
}
const roster = [pm, comp]
const ticket = { id: 't1', mandate: { basis: { via: 'team' } } }

function harness() {
  const presets: { id: string; preset: string }[] = []
  const guards = new Map<string, (execution: { name: string }) => string | undefined>()
  const agents = new Map<string, { id: string; status: string; ctx: Context; session: { id: string; header: object; snapshotEvents: () => [] } }>()
  const known = ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'skill', 'bash', 'write', 'edit', 'pwsh']
  let identity = ''
  let closing = false
  let seq = 0
  const ctx = new Context()
  const workingDirectory = workingDirectoryFake()
  const controller = {
    create: vi.fn(async ({ sessionId, workspaceId }: { sessionId: string; workspaceId: string }) => {
      if (agents.has(sessionId)) return
      // A Session starts in the workspace it was created for, as DSH does.
      workingDirectory.current.set(sessionId, workspaceId)
      const preset = {}
      const agentCtx = new Context()
      agentCtx.reflect.provide('tools', {
        get: (name: string, scope?: object) => scope === preset && known.includes(name) ? { name } : undefined,
        restrict: () => () => {},
        guard: (check: (execution: { name: string }) => string | undefined) => { guards.set(sessionId, check); return () => {} },
        register: () => () => {},
      })
      agentCtx.reflect.provide('systemPrompt', { section: (spec: { text?: (context: object) => string }) => {
        if (sessionId === 'superagent-pm' && spec.text) identity = spec.text({})
        return () => {}
      } })
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      const session = { id: sessionId, header: {}, snapshotEvents: () => [] as [] }
      const agent = { id: sessionId, status: 'idle', ctx: agentCtx, session }
      bindScopeParent(agent, preset)
      agents.set(sessionId, agent)
    }),
    resolveAgent: vi.fn(async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    rename: vi.fn(async () => {}),
  }
  ctx.reflect.provide('sessionController', controller)
  ctx.reflect.provide('workspaceRegistry', { create: async (cwd: string) => ({ id: cwd }) })
  ctx.reflect.provide('permissionPresets', { set: (session: { id: string }, preset: string) => { presets.push({ id: session.id, preset }) } })
  ctx.reflect.provide('agents', agents)
  ctx.reflect.provide('agentPresets', { select: async () => '' })
  const host = {
    context: ctx,
    workingDirectory,
    stateDir: '/state',
    store: { tickets: { get: (id: string) => id === 't1' ? ticket : undefined, list: () => [ticket] },
      settings: () => ({ eval: { model: null }, executor: { model: null } }),
      team: { superagents: { get: (id: string) => roster.find(item => item.id === id), list: () => roster },
          teams: { list: () => [] }, tasks: { list: () => [] } },
      get: () => undefined, set: () => {}, keys: () => [] },
    prompts: { current: () => ({ revision: 1, config: { skills: {} } }), version: () => { throw new Error('unused') },
      compose: (_config: unknown, role: string) => role === 'superagent' ? superagentPrompt : '', skills: () => [] },
    effects: { enqueue: () => {}, handle: () => {}, idle: async () => {}, pending: () => false },
    health: { get: () => undefined, set: () => {}, release: () => {} },
    masterId: 'master', businessSessionId: () => 'superagent-pm', lifetime: new AbortController().signal, closing: () => closing, environment: () => [], tools: () => [],
  } as unknown as SessionsHost
  const sessions = new Sessions(host)
  const prompt = vi.spyOn(sessions, 'prompt').mockResolvedValue(undefined)
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  sessions.install()
  const emitAt = (id: string, type: string, seqNo: number, data: unknown): number => {
    const agent = agents.get(id)
    if (!agent) throw new Error(`missing agent ${id}`)
    ctx.emit('session/event', agent.session as never, { type, seq: seqNo, time: 1_700_000_000_000 + seqNo, surfaceOp: 'append', data } as never)
    return seqNo
  }
  const emit = (id: string, type: string, data: unknown): number => emitAt(id, type, ++seq, data)
  const assistant = (id: string, content: readonly { type: string; text?: string; name?: string }[], turn = 1) =>
    emit(id, 'assistant/message', { turn, step: 1, message: { role: 'assistant', content } })
  const stop = (id: string, turn = 1, text = MISSING_TOOL_PLACEHOLDER) => assistant(id, [{ type: 'text', text }], turn)
  const end = (id: string, turn = 1, reason?: { kind: string }) => emit(id, 'turn/end', { turn, ...reason ? { reason } : {} })
  const recover = (id: string, turn: number, text?: string) => {
    const hit = stop(id, turn, text)
    end(id, turn, { kind: 'completed' })
    return hit
  }
  const replay = (id: string, type: string, seqNo: number, data: unknown) => emitAt(id, type, seqNo, data)
  return { ctx, sessions, prompt, warn, guards, presets, agents, emit, assistant, stop, end, recover, replay, identity: () => identity,
    setClosing: (value: boolean) => { closing = value } }
}

async function open() {
  const h = harness()
  await h.sessions.ensure('master', '/state', 'Bob', 'orchestrator')
  await h.sessions.ensure('superagent-pm', '/srv/pm', 'PM', 'superagent')
  await h.sessions.ensure('session-companion-pm', '/srv/pm', 'PM companion', 'superagent')
  h.prompt.mockClear()
  h.warn.mockClear()
  return h
}

describe('missing-tool recovery', () => {
  let h: Awaited<ReturnType<typeof open>>
  beforeEach(async () => { h = await open() })
  afterEach(() => { h.sessions.dispose() })

  it('warns the resident PM not to probe local tools', () => {
    expect(missingToolRecoveryText('superagent')).toBe(SUPERAGENT)
    expect(missingToolRecoveryText('master')).toBe(MASTER)
    expect(missingToolRecoveryText('companion')).toBe(COMPANION)
    expect(superagentPrompt).toContain('Do not probe or call bash, read, grep, glob, write, edit, web_search, web_fetch, or skill.')
    expect(superagentPrompt).toContain('calling any local tool aborts the turn.')
    expect(superagentPrompt).toContain('task_dispatch')
    expect(superagentPrompt).not.toContain('superagent_delegate')
    const warning = 'calling any local tool aborts the turn.'
    // The composed prompt carries the warning from prompts/superagent.md once, not again from persona text.
    expect(h.identity().split(warning)).toHaveLength(2)
    expect(h.identity()).not.toContain('You are a pure-orchestration project manager. You have no local file, shell, or research tools.')
  })

  it.each([
    ['superagent', 'superagent-pm'],
    ['master', 'master'],
    ['companion', 'session-companion-pm'],
  ] as const)('queues one %s correction for the gateway placeholder', async (role, id) => {
    const hit = h.stop(id, 1, `  ${MISSING_TOOL_PLACEHOLDER.toUpperCase()}  `)
    const ended = h.end(id, 1, { kind: 'completed' })
    expect(h.prompt).toHaveBeenCalledTimes(1)
    expect(h.prompt).toHaveBeenCalledWith(id, `missing-tool-recovery:${id}:${hit}`, EXPECTED[role], 'queue')
    h.replay(id, 'assistant/message', hit, { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: MISSING_TOOL_PLACEHOLDER }] } })
    h.replay(id, 'turn/end', ended, { turn: 1, reason: { kind: 'completed' } })
    expect(h.prompt).toHaveBeenCalledTimes(1)
  })

  it('corrects at most twice and warns instead of looping', () => {
    const [first, second, third] = [1, 2, 3].map(turn => h.recover('superagent-pm', turn))
    expect(h.prompt.mock.calls.map(call => call[1])).toEqual([
      `missing-tool-recovery:superagent-pm:${first}`,
      `missing-tool-recovery:superagent-pm:${second}`,
    ])
    expect(h.prompt).toHaveBeenCalledTimes(2)
    expect(h.warn).toHaveBeenCalledTimes(1)
    expect(h.warn).toHaveBeenCalledWith('dsh-superagent: missing-tool recovery stopped for %s at seq %s', 'superagent-pm', third)
    h.replay('superagent-pm', 'assistant/message', third!, { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: MISSING_TOOL_PLACEHOLDER }] } })
    h.replay('superagent-pm', 'turn/end', third! + 1, { turn: 3, reason: { kind: 'completed' } })
    expect(h.prompt).toHaveBeenCalledTimes(2)
    expect(h.warn).toHaveBeenCalledTimes(1)
  })

  it('clears the streak after a real reply, a tool call, a tool result, or someone else\'s message', () => {
    h.recover('master', 1)
    h.recover('master', 2)
    h.assistant('master', [{ type: 'text', text: 'The route is ready.' }], 3)
    h.end('master', 3, { kind: 'completed' })
    expect(h.prompt).toHaveBeenCalledTimes(2)
    h.recover('master', 4)
    h.recover('master', 5)
    expect(h.prompt).toHaveBeenCalledTimes(4)

    h.assistant('superagent-pm', [{ type: 'text', text: MISSING_TOOL_PLACEHOLDER }, { type: 'tool-call', name: 'bash' }], 1)
    h.end('superagent-pm', 1, { kind: 'completed' })
    h.assistant('superagent-pm', [{ type: 'toolCall', name: 'grep' }], 2)
    h.end('superagent-pm', 2, { kind: 'completed' })
    expect(h.prompt).toHaveBeenCalledTimes(4)
    h.recover('superagent-pm', 3)
    h.recover('superagent-pm', 4)
    h.emit('superagent-pm', 'tool/result', { turn: 5, step: 1, message: { content: [{ type: 'text', text: 'ok' }] } })
    h.recover('superagent-pm', 6)
    expect(h.prompt).toHaveBeenCalledTimes(7)

    h.recover('session-companion-pm', 1)
    h.recover('session-companion-pm', 2)
    h.emit('session-companion-pm', 'user/message', { id: 'person-1', role: 'user', content: [{ type: 'text', text: 'a new question' }], source: { kind: 'user' } })
    h.recover('session-companion-pm', 3)
    expect(h.prompt).toHaveBeenCalledTimes(10)
    const requestId = h.prompt.mock.calls.at(-1)![1]
    h.emit('session-companion-pm', 'user/message', { id: String(h.sessions.promptedId(requestId)), role: 'user', content: [{ type: 'text', text: COMPANION }], source: { kind: 'dsh-superagent', form: 'relay' } })
    h.recover('session-companion-pm', 4)
    expect(h.prompt).toHaveBeenCalledTimes(11)
    h.recover('session-companion-pm', 5)
    expect(h.prompt).toHaveBeenCalledTimes(11)
    expect(h.warn).toHaveBeenCalledWith('dsh-superagent: missing-tool recovery stopped for %s at seq %s', 'session-companion-pm', expect.any(Number))
  })

  it('ignores discussion, a non-completed end, workers, and a closing host', () => {
    const discussed = `We saw: ${MISSING_TOOL_PLACEHOLDER}`
    h.assistant('superagent-pm', [{ type: 'text', text: discussed }], 1)
    h.end('superagent-pm', 1, { kind: 'completed' })
    h.assistant('superagent-pm', [
      { type: 'text', text: '(The model asked for a tool this session ' },
      { type: 'reasoning', text: 'not part of the text' },
      { type: 'text', text: 'doesn\'t have.)' },
    ], 2)
    h.end('superagent-pm', 2, { kind: 'completed' })
    expect(h.prompt).toHaveBeenCalledTimes(1)
    for (const [turn, kind] of [[3, 'aborted'], [4, 'canceled'], [5, 'error'], [6, 'blocked'], [7, 'max-tokens'], [8, 'interrupted'], [9, 'forked']] as const) {
      h.stop('master', turn)
      h.end('master', turn, { kind })
    }
    h.end('master', 10, { kind: 'completed' })
    h.setClosing(true)
    h.recover('session-companion-pm', 1)
    h.setClosing(false)
    h.stop('session-companion-pm', 2)
    h.end('session-companion-pm', 2)
    expect(h.prompt).toHaveBeenCalledTimes(2)
    expect(h.prompt).toHaveBeenCalledWith('superagent-pm', expect.stringMatching(/^missing-tool-recovery:superagent-pm:\d+$/), SUPERAGENT, 'queue')
    expect(h.prompt).toHaveBeenCalledWith('session-companion-pm', expect.stringMatching(/^missing-tool-recovery:session-companion-pm:\d+$/), COMPANION, 'queue')
  })

  it('keeps the cap when a recovery is followed by time-context and a notice', () => {
    const injected = (turn: number) => {
      const requestId = h.prompt.mock.calls.at(-1)![1] as string
      h.emit('superagent-pm', 'user/message', { id: String(h.sessions.promptedId(requestId)), role: 'user', content: [{ type: 'text', text: SUPERAGENT }], source: { kind: 'dsh-superagent', form: 'relay' } })
      h.emit('superagent-pm', 'user/message', { id: `6f1c2a40-6b7e-4d2a-9c31-0a6e5b7d4c1${turn}`, role: 'user', content: [{ type: 'text', text: 'Current time: 2026-11-29T22:17:20+08:00' }], source: { kind: 'time-context', form: 'snapshot' } })
      h.emit('superagent-pm', 'user/message', { id: `notice:prompts:${turn}`, role: 'user', content: [{ type: 'text', text: '{"prompts":1}' }], source: { kind: 'dsh-superagent', form: 'notice' } })
      for (const kind of ['system', 'skill', 'compaction']) {
        h.emit('superagent-pm', 'user/message', { id: `${kind}-${turn}`, role: 'user', content: [{ type: 'text', text: kind }], source: { kind } })
      }
    }
    h.recover('superagent-pm', 1)
    injected(1)
    h.recover('superagent-pm', 2)
    injected(2)
    const third = h.recover('superagent-pm', 3)
    expect(h.prompt).toHaveBeenCalledTimes(2)
    expect(h.warn).toHaveBeenCalledTimes(1)
    expect(h.warn).toHaveBeenCalledWith('dsh-superagent: missing-tool recovery stopped for %s at seq %s', 'superagent-pm', third)
  })

  it('forgets a superagent streak when Sessions is disposed', async () => {
    h.recover('superagent-pm', 1)
    h.recover('superagent-pm', 2)
    h.sessions.dispose()
    await h.sessions.ensure('superagent-pm', '/srv/pm', 'PM', 'superagent')
    h.recover('superagent-pm', 3)
    expect(h.prompt).toHaveBeenCalledTimes(3)
    expect(h.warn).not.toHaveBeenCalled()
  })

  it('forgets a master streak when its agent is disposed', async () => {
    h.recover('master', 1)
    h.recover('master', 2)
    h.ctx.emit('agent/disposed', { agent: h.agents.get('master') } as never)
    await h.sessions.ensure('master', '/state', 'Bob', 'orchestrator')
    h.recover('master', 3)
    expect(h.prompt).toHaveBeenCalledTimes(3)
    expect(h.warn).not.toHaveBeenCalled()
  })

  it('logs a correction that cannot be queued and does not throw', async () => {
    h.prompt.mockRejectedValueOnce(new Error('inbox closed'))
    h.recover('superagent-pm', 1)
    await vi.waitFor(() => expect(h.warn).toHaveBeenCalledWith(
      'dsh-superagent: could not send missing-tool recovery to %s: %s', 'superagent-pm', expect.stringContaining('inbox closed')))
    h.warn.mockClear()
    h.prompt.mockImplementationOnce(() => { throw new Error('sync fail') })
    expect(() => h.recover('superagent-pm', 2)).not.toThrow()
    expect(h.warn).toHaveBeenCalledWith(
      'dsh-superagent: could not send missing-tool recovery to %s: %s', 'superagent-pm', expect.stringContaining('sync fail'))
  })
})
