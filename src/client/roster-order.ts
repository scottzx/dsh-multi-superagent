/** Persistent manual drag-and-drop ordering for sidebar resident PMs and group chats. */
export const ROSTER_ORDER_STORAGE_KEY = 'dsh-superagent.roster.order.v1'

export interface RosterOrderState {
  pm: string[]
  groups: string[]
}

const DEFAULT_ORDER: RosterOrderState = { pm: [], groups: [] }

function toUniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item === 'string' && item && !seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

export function readRosterOrder(): RosterOrderState {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return { pm: [], groups: [] }
    const raw = window.localStorage.getItem(ROSTER_ORDER_STORAGE_KEY)
    if (!raw) return { pm: [], groups: [] }
    const parsed = JSON.parse(raw) as Partial<RosterOrderState> | null
    if (!parsed || typeof parsed !== 'object') return { pm: [], groups: [] }
    return {
      pm: toUniqueStrings(parsed.pm),
      groups: toUniqueStrings(parsed.groups),
    }
  } catch {
    return { ...DEFAULT_ORDER, pm: [], groups: [] }
  }
}

export function writeRosterOrder(order: RosterOrderState): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(ROSTER_ORDER_STORAGE_KEY, JSON.stringify({
      pm: toUniqueStrings(order.pm),
      groups: toUniqueStrings(order.groups),
    }))
  } catch {
    // Ignore private-mode, quota, or jsdom storage errors.
  }
}

export function clearRosterOrder(): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.removeItem(ROSTER_ORDER_STORAGE_KEY)
  } catch {
    // Ignore storage errors.
  }
}

/** Items present in `order` come first in `order`'s sequence; remaining items preserve their original relative order. */
export function applyCustomOrder<T>(
  items: readonly T[],
  getId: (item: T) => string,
  order: readonly string[],
): T[] {
  if (order.length === 0 || items.length <= 1) return [...items]
  const rank = new Map<string, number>()
  for (const id of order) {
    if (!rank.has(id)) rank.set(id, rank.size)
  }
  const ordered: Array<{ item: T; rank: number; index: number }> = []
  const rest: T[] = []
  items.forEach((item, index) => {
    const r = rank.get(getId(item))
    if (r !== undefined) ordered.push({ item, rank: r, index })
    else rest.push(item)
  })
  if (ordered.length === 0) return [...items]
  ordered.sort((a, b) => a.rank - b.rank || a.index - b.index)
  return [...ordered.map(entry => entry.item), ...rest]
}

/** Moves `draggedId` immediately before or after `targetId`; returns unchanged if `draggedId === targetId` or either is missing. */
export function reorderIds(
  currentIds: readonly string[],
  draggedId: string,
  targetId: string,
  position: 'before' | 'after',
): string[] {
  if (draggedId === targetId) return [...currentIds]
  const fromIndex = currentIds.indexOf(draggedId)
  const targetIndex = currentIds.indexOf(targetId)
  if (fromIndex === -1 || targetIndex === -1) return [...currentIds]
  const next = currentIds.filter(id => id !== draggedId)
  const insertAt = next.indexOf(targetId)
  if (insertAt === -1) return [...currentIds]
  next.splice(position === 'before' ? insertAt : insertAt + 1, 0, draggedId)
  return next
}

/** Updates one sibling group's order inside a flat persisted list without clobbering other sibling groups. */
export function mergeSiblingOrder(
  existingOrder: readonly string[],
  siblingIds: readonly string[],
  draggedId: string,
  targetId: string,
  position: 'before' | 'after',
): string[] {
  if (draggedId === targetId) return [...existingOrder]
  if (!siblingIds.includes(draggedId) || !siblingIds.includes(targetId)) return [...existingOrder]
  const reordered = reorderIds(siblingIds, draggedId, targetId, position)
  const siblingSet = new Set(reordered)
  const preserved = existingOrder.filter(id => !siblingSet.has(id))
  return [...preserved, ...reordered]
}
