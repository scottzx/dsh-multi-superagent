/** Stable content-derived identifiers and random logical superagent identifiers. */
import { createHash, randomUUID } from 'node:crypto'

/** Prefix for newly generated logical superagent identifiers (`sa-<uuid>`), decoupled from physical Session ids. */
export const SUPERAGENT_ID_PREFIX = 'sa-'

/** Mint a new logical superagent identifier (`sa-<uuid>`) independent of any underlying DSH Session shell id. */
export function newSuperagentId(): string {
  return `${SUPERAGENT_ID_PREFIX}${randomUUID()}`
}

export function key(...values: string[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32)
}
