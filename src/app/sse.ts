/**
 * Server-Sent Events framing, shared by the two places `:3082` reads a `:36814` event stream: the `:3082` → browser proxy
 * (`src/app/http.ts`) and the executor's on-demand reconciliation watcher (`src/executor/a2a.ts`).
 *
 * The parser is incremental on purpose: a TCP chunk may split a frame anywhere, so bytes are buffered until the blank line
 * that terminates a frame arrives. Each frame keeps its original text, which is what the proxy forwards verbatim after it
 * decides the frame belongs to the Sessions the page asked about.
 */

/** One `text/event-stream` frame: its fields, plus the exact text it arrived as. */
export interface SseFrame {
  /** The frame exactly as it arrived, including its trailing blank line. */
  raw: string
  /** The `event:` field, when the frame names one. */
  event?: string
  /** The `id:` field, when the frame carries one. */
  id?: string
  /** The `data:` payload, with multiple `data:` lines joined by newlines. Empty for a comment-only frame. */
  data: string
}
/** The shortest frame terminator the protocol allows (`\n\n`); `\r\n\r\n` is matched too. */
const FRAME_END = /\r?\n\r?\n/

/** Parse one frame's text into its fields. A comment line (`: ping`) simply contributes no field. */
function frameOf(raw: string): SseFrame {
  let event: string | undefined
  let id: string | undefined
  const data: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    // A single space after the colon is part of the protocol, not part of the value.
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
    if (field === 'event') event = value
    else if (field === 'id') id = value
    else if (field === 'data') data.push(value)
  }
  return { raw, ...event !== undefined ? { event } : {}, ...id !== undefined ? { id } : {}, data: data.join('\n') }
}

/** An incremental `text/event-stream` parser: feed it chunks, get back the frames they completed. */
export class SseParser {
  private buffer = ''
  private readonly decoder = new TextDecoder()
  /** Decode one chunk and hand back every frame it finished, in order. */
  push(chunk: Uint8Array | string): SseFrame[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true })
    return this.drain(false)
  }
  /** Whatever the stream left without a terminating blank line, read as one last frame. */
  flush(): SseFrame[] {
    this.buffer += this.decoder.decode()
    return this.drain(true)
  }
  private drain(final: boolean): SseFrame[] {
    const frames: SseFrame[] = []
    for (;;) {
      const match = FRAME_END.exec(this.buffer)
      if (!match) break
      const end = match.index + match[0].length
      const raw = this.buffer.slice(0, end)
      this.buffer = this.buffer.slice(end)
      if (raw.trim()) frames.push(frameOf(raw))
    }
    if (final && this.buffer) {
      const raw = this.buffer
      this.buffer = ''
      if (raw.trim()) frames.push(frameOf(raw))
    }
    return frames
  }
}

/** A JSON object, or undefined for anything else. */
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
/** The trimmed strings of a value that may be one id or a list of them. */
function ids(value: unknown): string[] {
  const one = typeof value === 'string' ? value.trim() : ''
  if (one) return [one]
  if (!Array.isArray(value)) return []
  return value.flatMap(item => typeof item === 'string' && item.trim() ? [item.trim()] : [])
}
/**
 * The origin Sessions one event payload names, at its top level or under its `task` / `request` payload.
 *
 * `originSessionId` is the Session a job was dispatched for, and `ancestorOriginSessionIds` carries the same fact one hop
 * up a delegated chain, so a group listening for its members sees a specialist's job through either.
 */
export function originSessionsOf(payload: unknown): string[] {
  const outer = record(payload)
  const found: string[] = []
  for (const row of [outer, record(outer?.task), record(outer?.request)]) {
    if (!row) continue
    found.push(...ids(row.originSessionId ?? row.origin_session_id))
    found.push(...ids(row.ancestorOriginSessionIds ?? row.ancestor_origin_session_ids))
  }
  return [...new Set(found)]
}

/**
 * Whether the proxy forwards this frame to a page listening for `wanted` origin Sessions.
 *
 * A frame that names no Session at all, a comment/heartbeat frame, and the `snapshot` and `resync_required` control frames
 * are always forwarded: they carry no per-Session fact to filter on, and dropping a resync would leave the page stale. A
 * frame that names origins is forwarded iff one of them is wanted.
 */
export function frameBelongsTo(frame: SseFrame, wanted: ReadonlySet<string>): boolean {
  if (frame.event === 'snapshot' || frame.event === 'resync_required') return true
  if (!frame.data.trim()) return true
  let payload: unknown
  try { payload = JSON.parse(frame.data) as unknown } catch { return true }
  const named = originSessionsOf(payload)
  return named.length === 0 || named.some(id => wanted.has(id))
}
