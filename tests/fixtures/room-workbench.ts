/** In-memory Workbench room transport for Runtime and tool-surface tests. */
import { vi } from 'vitest'
import type { RoomCreateRequest, RoomHistoryPage, RoomHistoryRequest, RoomMember, RoomMembersRequest, RoomMessage,
  RoomPostRequest, RoomPostResult, RoomSnapshot, RoomView, WorkbenchRoomIndexEntry } from '../../src/app/workbench-client.ts'

const at = '2026-12-12T11:00:00.000Z'

/** A room store with the same identity and idempotency rules the Workbench client exposes. */
export function fakeRoomWorkbench() {
  const rooms = new Map<string, RoomView>()
  const messages = new Map<string, RoomMessage[]>()
  const requestIds = new Map<string, string>()
  const messageIds = new Map<string, RoomPostResult>()
  let created = 0
  const view = (roomId: string): RoomView => {
    const room = rooms.get(roomId)
    if (!room) throw new Error(`Unknown room ${roomId}`)
    return { ...room, members: room.members.map(member => ({ ...member })), memberCount: room.members.length }
  }
  const post = (input: RoomPostRequest, authorKind: RoomMessage['authorKind']): RoomPostResult => {
    if (input.messageId) {
      const existing = messageIds.get(input.messageId)
      if (existing) return { ...existing, replayed: true }
    }
    const room = view(input.roomId)
    const mentions = [...input.text.matchAll(/@([A-Za-z0-9_.:-]+)/g)].map(match => match[1]!)
    const history = messages.get(input.roomId) ?? []
    const message: RoomMessage = { seq: history.length + 1, messageId: input.messageId ?? `message-${input.roomId}-${history.length + 1}`,
      fromSessionId: input.sessionId, fromHost: input.host, text: input.text, mentions, createdAt: at, authorKind,
      wake: mentions.length ? 'scheduled' : 'none', ...mentions.length ? { recipients: mentions } : {} }
    history.push(message); messages.set(input.roomId, history)
    const result = { ...message, roomId: input.roomId, replayed: false }
    messageIds.set(message.messageId, result)
    void room
    return result
  }
  const workbench = {
    listRooms: (): WorkbenchRoomIndexEntry[] => [...rooms.values()].map(room => ({ roomId: room.roomId,
      ...room.title ? { title: room.title } : {},
      ...room.createdBySessionId ? { createdBySessionId: room.createdBySessionId } : {},
      members: room.members.map(member => ({ sessionId: member.sessionId, host: member.host })) })),
    roomCreate: vi.fn(async (input: RoomCreateRequest): Promise<RoomView> => {
      if (input.clientRequestId) {
        const existing = requestIds.get(input.clientRequestId)
        if (existing) return view(existing)
      }
      const roomId = `room-${++created}`
      const members: RoomMember[] = [{ sessionId: input.sessionId, host: input.host, joinedAt: at },
        ...(input.members ?? []).map(member => ({ ...member, joinedAt: at }))]
      rooms.set(roomId, { roomId, title: input.title, createdAt: at, createdBySessionId: input.sessionId,
        createdByHost: input.host, ...input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}, members,
        memberCount: members.length })
      messages.set(roomId, [])
      if (input.clientRequestId) requestIds.set(input.clientRequestId, roomId)
      return view(roomId)
    }),
    roomMembers: vi.fn(async (input: RoomMembersRequest): Promise<RoomView> => {
      const room = view(input.roomId)
      if (input.action === 'add' && input.memberSessionId) {
        if (!room.members.some(member => member.sessionId === input.memberSessionId && member.host === input.memberHost)) {
          room.members.push({ sessionId: input.memberSessionId, host: input.memberHost ?? input.host, joinedAt: at })
        }
      } else if (input.action === 'remove' && input.memberSessionId) {
        room.members = room.members.filter(member => member.sessionId !== input.memberSessionId)
      }
      rooms.set(input.roomId, room)
      return view(input.roomId)
    }),
    roomPost: vi.fn(async (input: RoomPostRequest) => post(input, 'agent')),
    postRoomPerson: vi.fn(async (input: RoomPostRequest) => post(input, 'person')),
    roomHistory: vi.fn(async (input: RoomHistoryRequest): Promise<RoomHistoryPage> => {
      const history = messages.get(input.roomId) ?? []
      const before = input.before === undefined ? undefined : history.findIndex(message => message.seq === input.before)
      const rows = before === undefined ? history : history.slice(0, before)
      return { roomId: input.roomId, messages: rows.slice(input.limit === undefined ? -50 : -input.limit) }
    }),
    getRoom: vi.fn(async (roomId: string): Promise<RoomSnapshot> => ({ ...view(roomId), messages: messages.get(roomId) ?? [] })),
    sessionBind: vi.fn(async () => {}),
    sessionCapabilityDeclare: vi.fn(async () => {}),
  }
  return { workbench, rooms, messages,
    history: (roomId: string) => messages.get(roomId) ?? [],
    personPosts: () => workbench.postRoomPerson.mock.results.map(result => result.value) }
}
