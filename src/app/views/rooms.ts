/** Normalized Workbench room views consumed by the panel and the legacy team-chat adapter. */
import type { RoomMemberView, RoomMessageView, RoomProcessRequestView, RoomSnapshotView, RoomTopicMeta } from '../api.ts'
import type { RoomMessage, RoomSnapshot } from '../workbench-client.ts'

/** The roster fields needed to name a room seat. Human rows are deliberately ignored in favour of Runtime's person seat. */
export interface RoomRosterMember {
  id: string
  name: string
  role: string
  sessionId: string
}

const personSeat = (): RoomMemberView => ({ kind: 'person', name: 'You' })

/** Resolve a Workbench Session identity to the roster seat that owns it. */
function memberView(sessionId: string, personSeatSessionId: string, roster: readonly RoomRosterMember[]): RoomMemberView {
  if (sessionId === personSeatSessionId) return personSeat()
  const known = roster.find(member => member.sessionId === sessionId)
  return known
    ? { kind: 'session', sessionId, superagentId: known.id, name: known.name, role: known.role }
    : { kind: 'session', sessionId, name: sessionId, role: 'specialist' }
}

/** Normalize one durable room message. Room traffic is discussion; wake metadata stays in the Workbench SSE stream. */
export function roomMessageView(message: RoomMessage, roomId: string, personSeatSessionId: string,
  roster: readonly RoomRosterMember[]): RoomMessageView {
  return {
    messageId: message.messageId,
    seq: message.seq,
    roomId,
    sender: memberView(message.fromSessionId, personSeatSessionId, roster),
    text: message.text,
    ...message.mentions.length ? { mentions: message.mentions } : {},
    createdAt: message.createdAt,
    ...message.topicId ? { topicId: message.topicId } : {},
    ...message.topicTitle ? { topicTitle: message.topicTitle } : {},
  }
}

/** Normalize a Workbench snapshot and attach the already-merged process requests for its bot members. */
export function roomSnapshotView(snapshot: RoomSnapshot, personSeatSessionId: string, roster: readonly RoomRosterMember[],
  processRequests: RoomProcessRequestView[] = [], topics: Record<string, RoomTopicMeta> = {}): RoomSnapshotView {
  const members = snapshot.members.map(member => memberView(member.sessionId, personSeatSessionId, roster))
  return {
    roomId: snapshot.roomId,
    title: snapshot.title ?? snapshot.roomId,
    createdAt: snapshot.createdAt ?? '',
    createdBySessionId: snapshot.createdBySessionId ?? '',
    maxAutoHops: snapshot.maxAutoHops ?? 0,
    autoHops: snapshot.autoHops ?? 0,
    memberCount: snapshot.memberCount ?? members.length,
    members,
    messages: snapshot.messages.map(message => roomMessageView(message, snapshot.roomId, personSeatSessionId, roster)),
    viewer: personSeat(),
    ...processRequests.length ? { processRequests } : {},
    topics,
  }
}

/** The room's bot origin Session ids, used to aggregate approvals without asking about the inert person seat. */
export function roomBotSessionIds(snapshot: RoomSnapshot, personSeatSessionId: string,
  roster: readonly RoomRosterMember[]): string[] {
  const botSessions = new Set(roster.map(member => member.sessionId))
  return [...new Set(snapshot.members.map(member => member.sessionId))]
    .filter(sessionId => sessionId !== personSeatSessionId && botSessions.has(sessionId))
}
