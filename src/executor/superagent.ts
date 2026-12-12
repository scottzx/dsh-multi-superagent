/** Session lookup helpers for business superagents. Conversation and task execution belong to 1ACP rooms. */
import { sessionIdOfSuperagent, type Superagent } from '../core/index.ts'

/** Returns the default superagent session ID (`superagent-<superagentId>`) for a superagent that has no `sessionId` of its own. */
export const superagentSessionId = (superagentId: string): string => `superagent-${superagentId}`
/** Returns the superagent ID for a default superagent session ID (`superagent-<superagentId>`), or undefined for other sessions. */
export const superagentOfSession = (sessionId: string): string | undefined => sessionId.startsWith('superagent-') ? sessionId.slice('superagent-'.length) : undefined
/**
 * The Session `superagent` addresses: its own `sessionId` when one was set, such as when it was promoted from an ordinary
 * Session, and `superagent-<id>` otherwise.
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
