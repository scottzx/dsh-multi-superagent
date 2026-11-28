/**
 * Standing companion Session for a specialist that set `companionRoleId`.
 * The Session is a real DSH Session the person opens from the sidebar. It is not a Superagent and it is not in all-hands.
 */
import { superagentActive, superagentWorkspace, type Superagent } from '../core/index.ts'

const PREFIX = 'superagent-companion-'

/**
 * A specialist id must not start with `companion-`. Its session would be `superagent-companion-…`,
 * which is the same id as some other specialist's companion session.
 */
export function clashesWithCompanion(superagentId: string): boolean {
  return superagentId.startsWith('companion-')
}

/** Deterministic Session id for the companion of `pmId`. */
export const companionSessionId = (pmId: string): string => `${PREFIX}${pmId}`

/** The specialist id of a companion Session, or undefined when `sessionId` is not one. */
export function pmOfCompanionSession(sessionId: string): string | undefined {
  if (!sessionId.startsWith(PREFIX)) return undefined
  const id = sessionId.slice(PREFIX.length)
  return id.length > 0 ? id : undefined
}

/** What `ensureCompanionSession` asks the host to open. `companion` uses the superagent preset and stays out of the team table. */
export interface CompanionSessions {
  ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker' | 'superagent' | 'companion'): Promise<unknown>
}

/**
 * Create or resolve `superagent-companion-<pmId>` in the specialist's own directory.
 * No-op unless `companionRoleId` is set. Does not register a Superagent and does not join all-hands.
 * @returns the Session id, or undefined when this specialist has no companion.
 */
export async function ensureCompanionSession(pm: Superagent, sessions: CompanionSessions, stateDir: string): Promise<string | undefined> {
  if (pm.role === 'human' || !superagentActive(pm) || !pm.companionRoleId?.trim()) return undefined
  const id = companionSessionId(pm.id)
  await sessions.ensure(id, superagentWorkspace(pm, stateDir), `${pm.name} companion`, 'companion')
  return id
}

/**
 * Apply optional ACP / companion role ids. A field left out is kept; `null` clears it.
 * The Engine's superagent change does not know these fields, so the HTTP route saves the result itself.
 */
export function assignRoleIds(superagent: Superagent, change: { acpRoleId?: string | null; companionRoleId?: string | null }): Superagent {
  const next: Superagent = { ...superagent }
  const apply = (key: 'acpRoleId' | 'companionRoleId', value: string | null | undefined) => {
    if (value === undefined) return
    if (value === null) delete next[key]
    else next[key] = value
  }
  apply('acpRoleId', change.acpRoleId)
  apply('companionRoleId', change.companionRoleId)
  return next
}

/** System prompt for the companion Session: low noise, read-only, and off the specialist's working turn. */
export function companionPrompt(pm: Superagent | undefined): string {
  const who = pm ? `${pm.name} (${pm.id})` : 'this specialist'
  return [
    `You are the companion of ${who}.`,
    'This Session is a standing one-to-one place for evolving norms. It is not a superagent, it is not in all-hands, and it does not join group chats.',
    'Keep the noise low. Do not steer, interrupt, or message the specialist\'s working Session. Improvement notes arrive queued; take them up when you are free.',
    'Read the workspace to ground a suggestion. Do not run commands or edit the project from here. A norm change waits for the person in this Session.',
    'Do not approve, stop, or send a ticket back from here.',
  ].join('\n')
}
