/** Superagent runner: one resident DSH Session per specialist, launched and delivered to like an Assignment. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { sessionIdOfSuperagent, sessionWorkingDirectory, type InboxBatch } from '../core/index.ts'
import type { EngineForSuperagentRunner, Superagent, SuperagentRunner, Team, TeamMessage, TeamTask } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import type { Sessions } from '../app/sessions.ts'

/** How long a member's mentions are gathered before one batch is delivered, so a burst is read at once rather than one by one. */
export const INBOX_DEBOUNCE_MS = 2000
/** Returns the default superagent session ID (`superagent-<superagentId>`) for a superagent that has no `sessionId` of its own. */
export const superagentSessionId = (superagentId: string): string => `superagent-${superagentId}`
/** Returns the superagent ID for a default superagent session ID (`superagent-<superagentId>`), or undefined for other sessions. */
export const superagentOfSession = (sessionId: string): string | undefined => sessionId.startsWith('superagent-') ? sessionId.slice('superagent-'.length) : undefined
/**
 * The Session `superagent` addresses: its own `sessionId` when one was set, such as when it was promoted from an ordinary
 * Session, and `superagent-<id>` otherwise. Every lookup, delivery and cancel goes through this.
 */
export const resolveSuperagentSessionId = (id: string, superagent?: Pick<Superagent, 'id' | 'sessionId'>): string =>
  superagent ? sessionIdOfSuperagent(superagent) : superagentSessionId(id)
/**
 * The superagent a Session belongs to, by the Session id it actually addresses. A promoted superagent addresses a Session
 * such as `session-<uuid>`, so the prefix alone no longer identifies one: the roster does. The person in the team chat runs
 * no Session, and a companion's Session (`superagent-companion-*`) is not a superagent's, so neither matches.
 */
export function findSuperagentBySession(sessionId: string, superagents: readonly Superagent[]): Superagent | undefined {
  return superagents.find(superagent => superagent.role !== 'human' && !superagent.sessionId?.trim().startsWith('superagent-companion-')
    && sessionIdOfSuperagent(superagent) === sessionId)
}
/** Builds the first message of a superagent's turn: its task, the team's talk, and the other tasks' reports. */
export function superagentTaskMessage(team: Team, task: TeamTask, messages: TeamMessage[], others: TeamTask[]): string {
  const talk = messages.filter(message => message.from !== task.assigneeId).slice(-12)
  const reports = others.filter(item => item.state === 'done' || item.state === 'failed').map(item => `**${item.assigneeId}**: ${item.report ?? item.reason ?? item.state}`)
  return JSON.stringify({ team_id: team.id, team_name: team.name, task_id: task.id, assignee_id: task.assigneeId, task: task.text,
    outputs: task.outputs, after: task.after, ...talk.length ? { talk: talk.map(message => `${message.from}: ${message.text}`) } : {},
    ...reports.length ? { reports } : {} })
}
/**
 * Builds the one message that carries a bot's inbox: every group it was mentioned in, the talk of each group around those
 * mentions, and the mentions themselves. A bot reads one batch whatever happened across its groups, so several groups and
 * several people mentioning it at once cost one turn rather than one each.
 */
export function inboxMessage(batch: InboxBatch, lead = false): string {
  const tool = lead ? 'lead_team_message' : 'superagent_team_message'
  return JSON.stringify({
    kind: 'team_inbox',
    batch_id: batch.batchId,
    teams: batch.teams.map(group => ({
      team_id: group.teamId,
      team_name: group.teamName,
      team_kind: group.teamKind,
      ...group.omitted ? { omitted: group.omitted } : {},
      context: group.context.map(message => ({ id: message.id, from: message.from, text: message.text, at: message.at })),
      mentions: group.mentions.map(message => ({ id: message.id, from: message.from, text: message.text, at: message.at, kind: message.kind })),
    })),
    note: `You were mentioned in these groups. Answer each group with ${tool} using its team_id; only its at argument wakes anyone, so writing @ wakes nobody. Omit at when closing or when no further reply is needed. Do not poll, do not reply across groups, and do not report a task.`,
  })
}

/** Host dependencies used by the superagent runner. */
export interface SuperagentRunnerHost {
  /** DSH Cordis context: agents and their events. */
  readonly context: Context
  /** Where the runner reports what happened to superagent turns. */
  readonly engine: EngineForSuperagentRunner
  readonly store: Pick<Store, 'team' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which superagent launches and deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  /** Session manager for superagent Sessions. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'holds'>
  readonly machine: Pick<Machine, 'stateDir'>
  /** The main Session, which is the lead's Session: a mention of the lead is delivered there, not to a superagent Session. */
  readonly masterId?: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Whether processing is paused, which holds superagent launches and deliveries. */
  paused(): boolean
}

/**
 * Runs superagent turns: one Session per superagent, launched, delivered to and stopped like an Assignment. A turn's first
 * message carries its task, the team's talk and the other tasks' reports; later team messages are delivered to the running
 * turn. A turn that ends without a report is recorded ended, and a task's end cancels its Session. `Runtime` constructs it,
 * passes it to the `Engine` as the `SuperagentRunner` port, and starts and stops it with the rest of the runtime.
 */
export class SuperagentRunnerImpl implements SuperagentRunner {
  private readonly disposers: (() => void)[] = []
  constructor(private readonly host: SuperagentRunnerHost) {
    host.effects.handle('superagent-launch', payload => this.launch(payload), { limit: () => host.paused() ? 0 : 4, retry: [5000, 300_000] })
    host.effects.handle('superagent-delivery', payload => this.deliverTurn(payload), { limit: () => host.paused() ? 0 : 4, retry: [2000, 60_000], quiet: true })
    // One wake per member, retried at the debounce window: a burst of mentions settles into a single batch.
    host.effects.handle('superagent-inbox', payload => this.wakeInbox(payload), { limit: () => host.paused() ? 0 : 8, retry: [INBOX_DEBOUNCE_MS, 60_000] })
  }
  /** Enqueues a `superagent-launch` effect to start a superagent's turn on a team task. */
  start(team: Team, task: TeamTask): void { this.host.effects.enqueue('superagent-launch', task.id, { teamId: team.id, taskId: task.id }) }
  /** Enqueues a `superagent-delivery` effect to steer a team's new messages into a running superagent turn. */
  deliver(team: Team, task: TeamTask): void { this.host.effects.enqueue('superagent-delivery', task.id, { teamId: team.id, taskId: task.id }) }
  /**
   * Wake a member because mentions of it wait in its inbox: one effect per member, deduplicated by its id, so several groups
   * and several people mentioning the same bot at once produce one batch rather than one turn each.
   */
  wake(botId: string): void { this.host.effects.enqueue('superagent-inbox', botId, { botId }) }
  /** Cancels a superagent turn; the task's end has already been recorded in the domain. */
  stop(team: Team, task: TeamTask, _reason: string): void {
    this.host.store.afterCommit(() => {
      if (task.turn?.state === 'ended') return
      this.host.context.agents.get(this.sessionIdOf(task.assigneeId) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
    })
  }
  /** The Session `superagentId` addresses today: its own `sessionId` when it has one, `superagent-<id>` otherwise. */
  private sessionIdOf(superagentId: string): string {
    const superagent = this.host.store.team.superagents.get(superagentId)
    return resolveSuperagentSessionId(superagentId, superagent)
  }
  private async launch({ teamId, taskId }: { teamId: string; taskId: string }): Promise<void> {
    if (this.host.closing() || this.host.paused()) throw new Later('Processing is paused')
    const team = this.host.store.team.teams.get(teamId)
    const task = team && this.host.store.team.tasks.get(taskId)
    if (!team || !task || task.teamId !== teamId || !task.turn || task.turn.state !== 'pending') return
    const sessionId = this.sessionIdOf(task.assigneeId)
    const requestId = `superagent-task:${task.id}`
    // A finished task, or a prompt this session already holds, must not be prompted again. Sync the turn when it is still working.
    const held = task.state === 'working' && await this.host.sessions.holds(sessionId, requestId)
    if (task.state !== 'working' || held) {
      if (task.state === 'working') {
        this.host.engine.superagentStarted(teamId, taskId)
        this.host.engine.superagentDelivered(teamId, taskId)
      }
      return
    }
    // The specialist's own role directory, which never holds the bound project's rules.
    const superagent = this.host.store.team.superagents.get(task.assigneeId)
    const workspace = superagent ? sessionWorkingDirectory(superagent, this.host.machine.stateDir)
      : join(this.host.machine.stateDir, '.1agents', 'roles', task.assigneeId)
    mkdirSync(workspace, { recursive: true })
    await this.host.sessions.ensure(sessionId, workspace, superagent?.name ?? task.assigneeId, 'superagent')
    const current = this.host.store.team.tasks.get(taskId)
    if (!current || current.teamId !== teamId || current.state !== 'working' || !current.turn || current.turn.state !== 'pending') return
    if (await this.host.sessions.holds(sessionId, requestId)) {
      this.host.engine.superagentStarted(teamId, taskId)
      this.host.engine.superagentDelivered(teamId, taskId)
      return
    }
    const messages = this.host.store.team.messages.list(teamId)
    const others = this.host.store.team.tasks.list(teamId).filter(item => item.id !== task.id)
    await this.host.sessions.prompt(sessionId, requestId, superagentTaskMessage(team, current, messages, others), 'queue',
      () => { if (!this.alive(teamId, taskId)) throw new Error('The task ended before its superagent launch') })
    this.host.engine.superagentStarted(teamId, taskId)
    this.host.engine.superagentDelivered(teamId, taskId)
  }
  private async deliverTurn({ teamId, taskId }: { teamId: string; taskId: string }): Promise<void> {
    const team = this.host.store.team.teams.get(teamId)
    const task = team && this.host.store.team.tasks.get(taskId)
    if (!team || !task || task.teamId !== teamId || task.state !== 'working' || !task.turn || task.turn.state === 'ended') return
    const delivered = task.turn.deliveredAt
    // Do not steer the assignee's own lines back into the turn that just sent them.
    const messages = this.host.store.team.messages.list(teamId).filter(message => message.from !== task.assigneeId && (!delivered || message.at > delivered))
    if (!messages.length) return
    const sessionId = this.sessionIdOf(task.assigneeId)
    // A superagent keeps its role directory across deliveries, so it reads the same brief every time.
    const superagent = this.host.store.team.superagents.get(task.assigneeId)
    const workspace = superagent ? sessionWorkingDirectory(superagent, this.host.machine.stateDir)
      : join(this.host.machine.stateDir, '.1agents', 'roles', task.assigneeId)
    if (!this.host.context.agents.get(sessionId as SessionId)) {
      mkdirSync(workspace, { recursive: true })
      await this.host.sessions.ensure(sessionId, workspace, superagent?.name ?? task.assigneeId, 'superagent')
    }
    await this.host.sessions.prompt(sessionId, `superagent-deliver:${task.id}:${messages.at(-1)!.id}`,
      messages.map(message => `${message.from}: ${message.text}`).join('\n'), 'steer')
    this.host.engine.superagentDelivered(teamId, taskId)
  }
  /**
   * Deliver a bot's pending mentions as one batch. A bot that is still busy leaves them in its inbox: the mentions wait for the
   * bot to be free rather than being steered into a turn that is already working. A mention that just arrived waits
   * `INBOX_DEBOUNCE_MS` first, so nearly simultaneous mentions merge into one batch instead of one turn each; this effect's
   * retry delay is that same window.
   */
  private async wakeInbox({ botId }: { botId: string }): Promise<void> {
    if (this.host.closing() || this.host.paused()) throw new Later('Processing is paused')
    const superagent = this.host.store.team.superagents.get(botId)
    if (!superagent || superagent.role === 'human' || superagent.disabled) return
    // A bot in the middle of a task reads its inbox with that task; it is woken again when it is free.
    if (this.workingTurn(botId)) throw new Later('The bot is busy with a task')
    const first = this.host.store.team.inbox.list(botId, 'pending')[0]
    if (!first) return
    // Hold the batch open for one window from the first pending mention, so a burst of mentions becomes one batch.
    if (Date.now() - Date.parse(first.at) < INBOX_DEBOUNCE_MS) throw new Later('Waiting for mentions to settle')
    const batch = this.host.engine.takeBatch(botId)
    if (!batch) return
    const sessionId = this.sessionIdOf(botId)
    const requestId = `superagent-inbox:${batch.batchId}`
    const workspace = sessionWorkingDirectory(superagent, this.host.machine.stateDir)
    mkdirSync(workspace, { recursive: true })
    await this.host.sessions.ensure(sessionId, workspace, superagent.name, 'superagent')
    // A prompt this session already holds is not sent again. A turn that started while the session was opening must not
    // swallow the batch: leave it pending and retry once that turn has ended.
    const alreadyHeld = await this.host.sessions.holds(sessionId, requestId)
    if (this.workingTurn(botId)) throw new Later('The bot is busy with a task')
    if (!alreadyHeld) {
      await this.host.sessions.prompt(sessionId, requestId, inboxMessage(batch), 'queue',
        () => { if (this.host.closing()) throw new Error('dsh-superagent stopped before its inbox was delivered') })
    }
    if (alreadyHeld || await this.host.sessions.holds(sessionId, requestId)) this.host.engine.deliverBatch(botId, batch)
  }
  /** Whether `botId` has a team turn that is still working and has not ended. */
  private workingTurn(botId: string): boolean {
    return this.host.store.team.teams.list().some(team => this.host.store.team.tasks.list(team.id)
      .some(task => task.assigneeId === botId && task.state === 'working' && !!task.turn && task.turn.state !== 'ended'))
  }
  private alive(teamId: string, taskId: string): boolean {
    const task = this.host.store.team.tasks.get(taskId)
    return !!task && task.teamId === teamId && task.state === 'working' && !!task.turn && task.turn.state !== 'ended'
  }
  /**
   * A superagent Session went idle: end the task turn it was running, then wake it again for anything that was mentioned while
   * it was busy. Mentions that arrived during a task wait in the inbox, so this is what makes them reach the bot.
   */
  private idle(superagentId: string): void {
    for (const team of this.host.store.team.teams.list()) {
      const task = this.host.store.team.tasks.list(team.id).find(item => item.assigneeId === superagentId && item.state === 'working'
        && item.turn && item.turn.state !== 'ended')
      if (task) { this.host.engine.superagentTurnEnded(team.id, task.id); break }
    }
    if (this.host.store.team.inbox.list(superagentId, 'pending').length) this.wake(superagentId)
  }
  /** Subscribes to host agent events so an idle superagent turn is recorded. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      // A promoted superagent addresses a `session-<uuid>` of its own, so the roster, not the prefix, names it.
      const superagentId = findSuperagentBySession(agent.id, this.host.store.team.superagents.list())?.id
      if (superagentId === undefined) return
      if (status === 'running') return
      if (status !== 'idle' || this.host.lifetime.aborted || this.host.closing()) return
      void Promise.resolve().then(() => this.idle(superagentId))
    }))
  }
  /** Cancels every superagent Session that runs a task, keeping their inbox. */
  async shutdown(): Promise<void> {
    const ids = [...new Set(this.host.store.team.teams.list().flatMap(team => this.host.store.team.tasks.list(team.id).map(task => task.assigneeId)))]
    for (const id of ids) this.host.context.agents.get(this.sessionIdOf(id) as SessionId)?.cancel({ kind: 'user' }, { keepInbox: true })
  }
  /** Unsubscribes from host agent events. */
  dispose(): void { for (const dispose of this.disposers.splice(0)) dispose() }
}
