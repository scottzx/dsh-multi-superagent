/** Canonical JSON cleaning for the values a tool returns: DSH accepts only lossless JSON, so no key may hold `undefined`. */

/**
 * A copy of `value` that survives a JSON round trip without loss. A key whose value is `undefined`, a function or a symbol
 * is dropped, an array item that is `undefined` becomes `null`, a number JSON cannot carry becomes `null`, a Date becomes
 * its ISO text, and a cycle becomes `null`. Everything else is copied as it is, so a value that is already lossless JSON
 * comes back unchanged.
 *
 * @param value - the value a tool returned.
 * @returns the detached, lossless JSON value.
 */
export function losslessJson(value: unknown): unknown {
  return clean(value, new Set<object>())
}

/**
 * The copy of one value, with the objects on the way to it, so a cycle is cut instead of followed.
 */
function clean(value: unknown, ancestors: Set<object>): unknown {
  if (value === null) return null
  const type = typeof value
  if (type === 'string' || type === 'boolean') return value
  if (type === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null
  if (type === 'bigint') return (value as bigint).toString()
  if (type === 'undefined' || type === 'function' || type === 'symbol') return null
  if (type !== 'object') return null
  const object = value as object
  // A cycle: JSON cannot carry it, and following it would never end.
  if (ancestors.has(object)) return null
  // An invalid Date has no ISO text; JSON writes it as null.
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  ancestors.add(object)
  try {
    // A sparse array's holes are `undefined`, which JSON writes as null; `Array.from` reads every index.
    if (Array.isArray(value)) return Array.from(value, item => clean(item, ancestors))
    const copy: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const kind = typeof item
      if (kind === 'undefined' || kind === 'function' || kind === 'symbol') continue
      // `defineProperty` keeps a `__proto__` key an own property instead of changing the prototype.
      Object.defineProperty(copy, key, { value: clean(item, ancestors), enumerable: true, configurable: true, writable: true })
    }
    return copy
  } finally {
    ancestors.delete(object)
  }
}
