/**
 * DSH's working-directory service as the plugin uses it: the directory each Session runs in, and a durable change of it.
 * `moves` records every change, so a test can see that a live Session was moved to its role directory.
 */
import { vi } from 'vitest'

export interface WorkingDirectoryFake {
  /** The directory a Session runs in; a Session with none recorded reads as the empty path. */
  get(session: { id: string }): string
  /** Change the directory of a Session. */
  set(agent: { id: string }, path: string, signal?: AbortSignal): Promise<string>
  /** Every change that was made, in order. */
  moves: { agentId: string; path: string }[]
  /** The directory each Session runs in, by Session id. */
  readonly current: Map<string, string>
}

/** A working-directory service that remembers what it was told, for tests that need to see a Session move. */
export function workingDirectoryFake(): WorkingDirectoryFake {
  const current = new Map<string, string>()
  const moves: { agentId: string; path: string }[] = []
  return {
    get: session => current.get(session.id) ?? '',
    set: vi.fn(async (agent: { id: string }, path: string) => {
      moves.push({ agentId: agent.id, path })
      current.set(agent.id, path)
      return path
    }),
    moves,
    current,
  }
}
