/** Pure room-to-group-chat mappings. No React, network, or host objects cross this boundary. */
import type { RoomMemberView, RoomMessageView, RoomTranscriptRow } from '../app/api.ts'
import type { SuperagentRow } from '../app/views/teams.ts'

export const HUMAN_ID = 'me'

type UnknownRecord = Record<string, unknown>
const record = (value: unknown): UnknownRecord | undefined => value && typeof value === 'object' && !Array.isArray(value)
  ? value as UnknownRecord : undefined
const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined
const number = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

/** Raw Workbench records use `fromSessionId`/`authorKind`; normalized room views use `sender.kind`. */
function seatOf(message: RoomMessageView): { kind?: string; sessionId?: string; superagentId?: string; name?: string } {
  const raw = record(message) ?? {}
  const sender = record(raw.sender) ?? record(raw.author) ?? raw
  const authorKind = sender.kind ?? sender.authorKind ?? sender.seat ?? raw.authorKind
  const kind = authorKind === 'human' ? 'person' : text(authorKind)
  return { kind, sessionId: text(sender.sessionId) ?? text(raw.fromSessionId),
    superagentId: text(sender.superagentId), name: text(sender.name) ?? text(raw.fromName) }
}

function memberSeat(member: RoomMemberView): { kind?: string; sessionId?: string; superagentId?: string; name?: string; role?: string } {
  const raw = record(member) ?? {}
  const authorKind = raw.kind ?? raw.memberKind ?? raw.authorKind ?? raw.seat
  return { kind: authorKind === 'human' ? 'person' : text(authorKind),
    sessionId: text(raw.sessionId), superagentId: text(raw.superagentId), name: text(raw.name), role: text(raw.role) }
}

function findMember(roster: readonly SuperagentRow[], sessionId?: string, superagentId?: string): SuperagentRow | undefined {
  return roster.find(member => !!sessionId && member.sessionId === sessionId)
    ?? roster.find(member => !!superagentId && member.id === superagentId)
    ?? roster.find(member => !!sessionId && member.id === sessionId)
}

/** Project room seats onto the existing roster shape, retaining known capabilities and other roster metadata. */
export function roomMembersToRoster(members: readonly RoomMemberView[], roster: readonly SuperagentRow[] = []): SuperagentRow[] {
  const rows: SuperagentRow[] = []
  const seen = new Set<string>()
  for (const member of members) {
    const seat = memberSeat(member)
    const known = findMember(roster, seat.sessionId, seat.superagentId)
    const person = seat.kind === 'person' || seat.superagentId === HUMAN_ID || known?.role === 'human'
      || !!seat.sessionId?.startsWith('person-')
    const id = person ? HUMAN_ID : known?.id ?? seat.superagentId ?? seat.sessionId ?? seat.name
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = person
      ? (known?.name ?? (seat.name && !seat.name.startsWith('person-') ? seat.name : 'You'))
      : (known?.name ?? seat.name ?? id)
    rows.push({ ...known, id, name, role: person ? 'human' : known?.role ?? seat.role ?? 'specialist',
      sessionId: person ? seat.sessionId ?? known?.sessionId ?? '' : seat.sessionId ?? known?.sessionId ?? id })
  }
  return rows
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Replace raw `@sessionId` / `@superagentId` tokens with the roster display name without changing prose. */
export function displayRoomMentions(value: string, roster: readonly SuperagentRow[]): string {
  let result = value
  const aliases = roster.flatMap(member => [member.sessionId, member.id]
    .filter((alias): alias is string => !!alias)
    .map(alias => ({ alias, name: member.name })))
    .sort((left, right) => right.alias.length - left.alias.length)
  for (const { alias, name } of aliases) {
    result = result.replace(new RegExp(`(?<![A-Za-z0-9._%+-])@${escapeRegExp(alias)}(?![A-Za-z0-9_-])`, 'g'), `@${name}`)
  }
  return result
}

/**
 * Strip trailing auto-injected `@<alias>` tokens from a human message in a 1:1 direct room so the UI bubble reads cleanly.
 * Mentions inside the prose are never modified.
 */
export function stripTrailingRoomMention(value: string, aliases: readonly string[]): string {
  const unique = [...new Set(aliases.map(alias => alias.trim()).filter(Boolean))]
    .sort((left, right) => right.length - left.length)
  if (!unique.length) return value
  let result = value
  let changed = true
  while (changed) {
    changed = false
    for (const alias of unique) {
      const pattern = new RegExp(`(?:^|\\s)@${escapeRegExp(alias)}\\s*$`)
      const match = pattern.exec(result)
      if (!match) continue
      result = result.slice(0, match.index)
      changed = true
      break
    }
  }
  return result.trimEnd()
}

function mentionId(value: string, roster: readonly SuperagentRow[]): string {
  const token = value.startsWith('@') ? value.slice(1) : value
  return findMember(roster, token, token)?.id
    ?? roster.find(member => member.name === token)?.id
    ?? token
}

/** Map one normalized room message to the row shape already consumed by the group-chat transcript. */
export function roomMessageToRow(
  message: RoomMessageView,
  roster: readonly SuperagentRow[],
  options?: { direct?: boolean; directAliases?: readonly string[] },
): RoomTranscriptRow {
  const seat = seatOf(message)
  const known = findMember(roster, seat.sessionId, seat.superagentId)
  const person = seat.kind === 'person' || seat.superagentId === HUMAN_ID || known?.role === 'human'
    || !!seat.sessionId?.startsWith('person-')
  const from = person ? HUMAN_ID : known?.id ?? seat.superagentId ?? seat.sessionId ?? seat.name ?? 'unknown'
  const fromName = person
    ? (known?.name ?? (seat.name && !seat.name.startsWith('person-') ? seat.name : 'You'))
    : (known?.name ?? seat.name ?? from)
  const mentions = message.mentions?.map(mention => mentionId(mention, roster))
  const rawText = options?.direct && person
    ? stripTrailingRoomMention(message.text, options.directAliases ?? [])
    : message.text
  return { id: message.messageId, from, fromName, text: displayRoomMentions(rawText, roster), at: message.createdAt,
    kind: 'discussion', ...mentions?.length ? { mentions } : {},
    ...typeof message.seq === 'number' ? { seq: message.seq } : {},
    ...message.topicId ? { topicId: message.topicId } : {},
    ...message.topicTitle ? { topicTitle: message.topicTitle } : {} }
}

/** Stable room ordering: sequence first, then timestamp and id for old/incomplete records. */
export function sortRoomMessages(messages: readonly RoomMessageView[]): RoomMessageView[] {
  return [...messages].sort((left, right) => {
    const leftSeq = number(left.seq), rightSeq = number(right.seq)
    if (leftSeq !== undefined || rightSeq !== undefined) {
      if (leftSeq === undefined) return 1
      if (rightSeq === undefined) return -1
      if (leftSeq !== rightSeq) return leftSeq - rightSeq
    }
    const byTime = left.createdAt.localeCompare(right.createdAt)
    return byTime || left.messageId.localeCompare(right.messageId)
  })
}

/**
 * Merge snapshot/history batches by both message id and sequence. A later batch replaces an earlier row with the
 * same id or sequence, so replay cannot duplicate a message and an updated body cannot be hidden by an older copy.
 */
export function mergeRoomMessages(...groups: (readonly RoomMessageView[] | undefined)[]): RoomMessageView[] {
  const byId = new Map<string, RoomMessageView>()
  const bySeq = new Map<number, RoomMessageView>()
  for (const message of sortRoomMessages(groups.flatMap(group => group ?? []))) {
    const seq = number(message.seq)
    const previousId = byId.get(message.messageId)
    if (previousId && seq !== undefined && bySeq.get(seq) === previousId) bySeq.delete(seq)
    const oldSeq = previousId ? number(previousId.seq) : undefined
    if (oldSeq !== undefined && bySeq.get(oldSeq) === previousId) bySeq.delete(oldSeq)
    const previousSeq = seq === undefined ? undefined : bySeq.get(seq)
    if (previousSeq && previousSeq.messageId !== message.messageId) byId.delete(previousSeq.messageId)
    byId.set(message.messageId, message)
    if (seq !== undefined) bySeq.set(seq, message)
  }
  return sortRoomMessages([...byId.values()])
}
