/** Per-session display mode for resident PM native Sessions (`direct` 1:1 room vs. `native` DSH transcript). */
import { useSyncExternalStore } from 'react'

export type DirectMode = 'direct' | 'native'

const STORAGE_KEY = 'dsh-superagent/direct-mode'
const memory = new Map<string, DirectMode>()
const listeners = new Set<() => void>()
let hydrated = false

function hydrate(): void {
  if (hydrated) return
  hydrated = true
  try {
    if (typeof sessionStorage === 'undefined') return
    const raw = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null') as Record<string, unknown> | null
    if (!raw || typeof raw !== 'object') return
    for (const [key, value] of Object.entries(raw)) {
      if (value === 'direct' || value === 'native') memory.set(key, value)
    }
  } catch {
    // SessionStorage may be blocked in restricted contexts; memory state still works.
  }
}

function persist(): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(memory)))
  } catch {
    // Persistence is a convenience only.
  }
}

function emit(): void {
  for (const listener of [...listeners]) listener()
}

/** Resident PM sessions default to `direct` so users land in the clean 1:1 room unless they switch to native. */
export function getDirectMode(sessionId: string | undefined): DirectMode {
  if (!sessionId) return 'native'
  hydrate()
  return memory.get(sessionId) ?? 'direct'
}

export function setDirectMode(sessionId: string, mode: DirectMode): void {
  if (!sessionId) return
  hydrate()
  if (memory.get(sessionId) === mode) return
  memory.set(sessionId, mode)
  persist()
  emit()
}

export function toggleDirectMode(sessionId: string): DirectMode {
  const next: DirectMode = getDirectMode(sessionId) === 'direct' ? 'native' : 'direct'
  setDirectMode(sessionId, next)
  return next
}

export function subscribeDirectMode(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Reactive hook returning the current `direct` / `native` mode for one resident PM Session. */
export function useDirectMode(sessionId: string | undefined): DirectMode {
  return useSyncExternalStore(
    subscribeDirectMode,
    () => getDirectMode(sessionId),
    () => getDirectMode(sessionId),
  )
}

/** Clear stored modes (used by tests to isolate runs). */
export function clearDirectModeCache(): void {
  memory.clear()
  hydrated = true
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // Ignore storage errors in tests.
  }
  emit()
}
