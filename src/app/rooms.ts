/** Durable Workbench rooms backing local team conversations. */
import { ALL_HANDS_ID, UserError, openTeam, sessionIdOfSuperagent, type Engine, type Superagent, type Team } from '../core/index.ts'
import type { RoomHistoryPage, RoomMemberRef, RoomPostResult, RoomSnapshot, WorkbenchClient } from './workbench-client.ts'

/** The upstream room service's hard member cap. Check it before any mutating call so local validation fails closed. */
export const ROOM_MEMBER_CAP = 16

/** The Workbench room surface and local domain state RoomManager needs. */
export interface RoomManagerHost {
  readonly workbench: Pick<WorkbenchClient, 'roomCreate' | 'roomMembers' | 'roomPost' | 'roomHistory' | 'getRoom' | 'postRoomPerson'>
  readonly engine: Pick<Engine, 'team' | 'setTeamRoom' | 'superagent' | 'removeTeamMember'>
  readonly sessionHost: string
  readonly personSeatSessionId: string
}

const identityKey = (member: RoomMemberRef): string => `${member.host}\0${member.sessionId}`

/**
 * Maps local team rosters to Workbench room identities and keeps the durable room id on the Team.
 *
 * A human roster row always addresses Runtime's inert person seat; a bot addresses its own DSH Session. Room creation is
 * idempotent through `clientRequestId`, while membership sync is an explicit reconcile against the current local roster.
 */
export class RoomManager {
  constructor(private readonly host: RoomManagerHost) {}

  /** Ensure the team has its durable room, creating it once and recording it only after Workbench success. */
  async ensure(team: Team): Promise<Team> {
    if (team.roomId) return team
    const members = this.members(team)
    this.checkCapacity(members)
    const creator = this.creator(team)
    if (!creator) throw new Error(`Team ${team.id} has no room creator`)
    const room = await this.host.workbench.roomCreate({
      ...creator,
      title: team.name,
      members: members.filter(member => identityKey(member) !== identityKey(creator)),
      clientRequestId: `team-room:${team.id}`,
    })
    return this.host.engine.setTeamRoom(team.id, room.roomId)
  }

  /** Reconcile room membership with the current local roster, removing stale identities before adding missing ones. */
  async sync(team: Team): Promise<Team> {
    const ensured = await this.ensure(team)
    const roomId = ensured.roomId!
    const desired = this.members(ensured)
    this.checkCapacity(desired)
    const actor = this.creator(ensured)
    if (!actor) throw new Error(`Team ${ensured.id} has no room member identity`)
    const room = await this.host.workbench.roomMembers({ ...actor, roomId, action: 'list' })
    const desiredKeys = new Set(desired.map(identityKey))
    const currentKeys = new Set(room.members.map(identityKey))
    const removals = room.members.filter(member => !desiredKeys.has(identityKey(member)))
    const additions = desired.filter(member => !currentKeys.has(identityKey(member)))
    // Only the original creator may remove another member upstream. Use its durable identity when the view carries it.
    const remover: RoomMemberRef = room.createdBySessionId && room.createdByHost
      ? { sessionId: room.createdBySessionId, host: room.createdByHost }
      : actor
    for (const member of removals) {
      await this.host.workbench.roomMembers({ ...remover, roomId, action: 'remove', memberSessionId: member.sessionId })
    }
    for (const member of additions) {
      await this.host.workbench.roomMembers({ ...actor, roomId, action: 'add',
        memberSessionId: member.sessionId, memberHost: member.host })
    }
    return ensured
  }

  /**
   * Remove one bot from a group room, then from the local roster.
   *
   * The upstream remove runs first. A Workbench failure leaves the local member in place, so the same call can be retried.
   * A member the room does not currently list is treated as already removed. A team with no room yet is only changed locally.
   */
  async removeMember(teamId: string, by: string, memberId: string): Promise<Team> {
    const team = this.team(teamId)
    this.assertRemovable(team, by, memberId)
    const member = this.host.engine.superagent(memberId)!
    if (team.roomId) await this.removeUpstreamMember(team, sessionIdOfSuperagent(member))
    return this.host.engine.removeTeamMember(teamId, by, memberId)
  }

  /** Post a person's message through the authenticated Workbench relay, never as an agent. */
  async postPerson(teamId: string, text: string, messageId?: string): Promise<RoomPostResult> {
    const team = await this.ensure(this.team(teamId))
    if (team.observerOnly) throw new Error(`Team ${teamId} is observer-only; the person cannot post`)
    const person: RoomMemberRef = { sessionId: this.host.personSeatSessionId, host: this.host.sessionHost }
    if (!this.members(team).some(member => identityKey(member) === identityKey(person))) {
      throw new Error(`The person is not a member of team ${teamId}`)
    }
    return this.host.workbench.postRoomPerson({ ...person, roomId: team.roomId!, text,
      ...messageId !== undefined ? { messageId } : {} })
  }

  /** Post as any current room member through the private RPC, including the person seat for trusted server events. */
  async postMember(teamId: string, sessionId: string, text: string, messageId?: string): Promise<RoomPostResult> {
    const team = await this.ensure(this.team(teamId))
    if (!this.members(team).some(member => member.sessionId === sessionId && member.host === this.host.sessionHost)) {
      throw new Error(`Session ${sessionId} is not a member of team ${teamId}`)
    }
    return this.host.workbench.roomPost({ sessionId, host: this.host.sessionHost, roomId: team.roomId!, text,
      ...messageId !== undefined ? { messageId } : {} })
  }

  /** Post as a bot Session that belongs to the team. The person seat and non-members are rejected locally. */
  async postAgent(teamId: string, sessionId: string, text: string, messageId?: string): Promise<RoomPostResult> {
    const team = await this.ensure(this.team(teamId))
    const member = this.roster(team).find(item => item.role !== 'human' && sessionIdOfSuperagent(item) === sessionId)
    if (!member) throw new Error(`Session ${sessionId} is not a bot member of team ${teamId}`)
    return this.host.workbench.roomPost({ sessionId, host: this.host.sessionHost, roomId: team.roomId!, text,
      ...messageId !== undefined ? { messageId } : {} })
  }

  /** Read one durable history page as a current room member. */
  async history(teamId: string, sessionId: string, limit?: number, before?: number): Promise<RoomHistoryPage> {
    const team = await this.ensure(this.team(teamId))
    if (!this.members(team).some(member => member.sessionId === sessionId && member.host === this.host.sessionHost)) {
      throw new Error(`Session ${sessionId} is not a member of team ${teamId}`)
    }
    return this.host.workbench.roomHistory({ sessionId, host: this.host.sessionHost, roomId: team.roomId!,
      ...limit !== undefined ? { limit } : {}, ...before !== undefined ? { before } : {} })
  }

  /** Read history for the panel viewer: the person seat when present, otherwise the first bot in an observer-only room. */
  async historyForViewer(teamId: string, limit?: number, before?: number): Promise<RoomHistoryPage> {
    const team = await this.ensure(this.team(teamId))
    const person = { sessionId: this.host.personSeatSessionId, host: this.host.sessionHost }
    const reader = this.members(team).some(member => identityKey(member) === identityKey(person)) ? person : this.members(team)[0]
    if (!reader) throw new Error(`Team ${teamId} has no room member identity`)
    return this.history(teamId, reader.sessionId, limit, before)
  }

  /** Read the authenticated Workbench snapshot, including its recent message window. */
  snapshot(roomId: string): Promise<RoomSnapshot> { return this.host.workbench.getRoom(roomId) }

  private team(teamId: string): Team {
    const team = this.host.engine.team(teamId)
    if (!team) throw new Error(`Unknown team ${teamId}`)
    return team
  }

  /** The current roster's room identities, de-duplicated because every human row maps to the same person seat. */
  private members(team: Team): RoomMemberRef[] {
    const seen = new Set<string>()
    const members: RoomMemberRef[] = []
    for (const member of this.roster(team)) {
      if (team.observerOnly && member.role === 'human') continue
      const identity = this.identityOf(member)
      const id = identityKey(identity)
      if (seen.has(id)) continue
      seen.add(id)
      members.push(identity)
    }
    return members
  }

  /** Resolve every local member before any remote call; an unknown roster row is a hard failure. */
  private roster(team: Team): Superagent[] {
    return team.memberIds.map(id => {
      const member = this.host.engine.superagent(id)
      if (!member) throw new Error(`Team ${team.id} names unknown member ${id}`)
      return member
    })
  }

  private identityOf(member: Superagent): RoomMemberRef {
    return { sessionId: member.role === 'human' ? this.host.personSeatSessionId : sessionIdOfSuperagent(member),
      host: this.host.sessionHost }
  }

  /** The creator selection order is lead, first bot, then person; observer-only teams must have a bot. */
  private creator(team: Team): RoomMemberRef | undefined {
    if (team.leadId !== undefined) {
      const lead = this.host.engine.superagent(team.leadId)
      if (!lead || !team.memberIds.includes(team.leadId)) throw new Error(`Team ${team.id} has an invalid lead`)
      if (!team.observerOnly || lead.role !== 'human') return this.identityOf(lead)
    }
    const firstBot = this.roster(team).find(member => member.role !== 'human')
    if (firstBot) return this.identityOf(firstBot)
    if (!team.observerOnly && this.roster(team).some(member => member.role === 'human')) {
      return { sessionId: this.host.personSeatSessionId, host: this.host.sessionHost }
    }
    return undefined
  }

  private checkCapacity(members: readonly RoomMemberRef[]): void {
    if (members.length > ROOM_MEMBER_CAP) throw new Error(`Team room would have ${members.length} members; the limit is ${ROOM_MEMBER_CAP}`)
  }

  /** The same refusals as `Teams.removeMember`, checked before any upstream mutation so a bad call changes nothing. */
  private assertRemovable(team: Team, by: string, memberId: string): void {
    if (!openTeam(team)) throw new UserError('teamClosed')
    if (team.kind !== 'group') throw new UserError('notAGroup')
    if (team.id === ALL_HANDS_ID) throw new UserError('allHandsStanding')
    if (team.leadId !== by) throw new UserError('notGroupOwner')
    if (memberId === by || memberId === team.leadId) throw new UserError('cannotRemoveSelf')
    const member = this.host.engine.superagent(memberId)
    if (!member || member.role === 'human' || !team.memberIds.includes(memberId)) throw new UserError('notAMember', { member: memberId })
  }

  /** Drop one Session from the durable room. Absence is success; a refused remove is thrown and leaves the local roster. */
  private async removeUpstreamMember(team: Team, memberSessionId: string): Promise<void> {
    const roomId = team.roomId
    if (!roomId) return
    const actor = this.creator(team)
    if (!actor) throw new Error(`Team ${team.id} has no room member identity`)
    const room = await this.host.workbench.roomMembers({ ...actor, roomId, action: 'list' })
    const present = room.members.some(member => member.sessionId === memberSessionId && member.host === this.host.sessionHost)
    if (!present) return
    const remover: RoomMemberRef = room.createdBySessionId && room.createdByHost
      ? { sessionId: room.createdBySessionId, host: room.createdByHost }
      : actor
    await this.host.workbench.roomMembers({ ...remover, roomId, action: 'remove', memberSessionId })
  }
}
