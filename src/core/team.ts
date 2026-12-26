/** Teams: room-backed organization metadata for superagents. */
import { isAbsolute } from 'node:path'
import { canonicalWorkspacePath } from '../infra/workspace-path.ts'
import { UserError } from './errors.ts'
import { ALICE_ID, ALL_HANDS_ID, RESERVED_SUPERAGENT_PRESETS, SUPERAGENT_HOST_PATTERN, TEAM_BOT_LIMIT,
  checkedSuperagentId, isRootSuperagent, openTeam, sessionIdOfSuperagent, superagentActive, superagentLayerOf,
  superagentResident } from './model.ts'
import type { ResidentRoleKind, ResidentToolPolicy, ResidentTriggerRule, SessionCapabilities, Superagent, SuperagentLayer,
  SessionCapabilityRoleKind, SuperagentSessionRecord, Team, TeamTask } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'

/** The fixed id of the person in a team chat; there is one, and it runs no Session. */
export const HUMAN_ID = 'me'
/** The name the standing all-hands group is stored under; the panel shows its own wording for it. */
export const ALL_HANDS_NAME = 'All-hands'
/** Who Alice is until someone renames her. She is the level-0 business root; Bob builds the organization around her. */
const ALICE_PERSONA = '你是 Alice，本部署的 L0 业务总助理与业务树根。你直接面对人承接正常业务，理解请求、拆解工作，并通过 Layer B 的 room_* 与 task_* 把实现和研究交给业务 PM；你不做本地执行，不负责招聘、建角色或组织建设。Bob 负责组织建设与沉淀，需要组织结构调整时把具体诉求交给他。'

/**
 * The `Teams` part owns superagent identities and room-backed team organization metadata. Conversation history, mentions,
 * task execution and task state belong to 1ACP rooms and task tools; this part never mirrors them locally.
 */
export class Teams extends EnginePart {
  constructor(options: EngineOptions) { super(options) }

  // Superagents and teams

  /**
   * Register a superagent identity. @throws UserError when the id is taken, reserved for a companion Session, or when the
   * custom `sessionId` is invalid or already addressed by another superagent.
   */
  addSuperagent(superagent: Superagent): Superagent {
    const at = this.now()
    const id = checkedSuperagentId(superagent.id)
    if (clashesWithCompanion(id)) throw new UserError('companionIdReserved', { id })
    if (this.repo.team.superagents.get(id)) throw new UserError('superagentExists')
    const existingList = this.repo.team.superagents.list()
    const sessionId = superagent.sessionId === undefined ? undefined
      : checkedSessionId(superagent.sessionId, { role: superagent.role, superagents: existingList })
    const value: Superagent = { ...superagent, id, ...sessionId ? { sessionId } : {}, createdAt: superagent.createdAt || at }
    if (value.role === 'human') {
      // The person is a chat identity, not a PM or specialist; organization fields never belong to this roster row.
      delete value.layer
      delete value.level
      delete value.sessionCapabilities
      delete value.resident
      delete value.isRoot
      delete value.roleKind
      delete value.toolPolicy
      delete value.parentSessionId
      delete value.joinAllHands
      delete value.triggers
      delete value.promotedFromSessionId
      delete value.agentPreset
      delete value.sessionHistory
      delete value.workspaceId
      delete value.host
      delete value.avatarId
    } else {
      const root = value.isRoot === true || value.id === ALICE_ID || value.legacyId === ALICE_ID
      const layer = root ? 'pm' : (value.layer ?? 'pm')
      const level = checkedSuperagentLevel(value.level ?? (root ? 0 : 1), root)
      const sessionCapabilities = value.sessionCapabilities === undefined ? undefined
        : checkedSessionCapabilities(value.sessionCapabilities, layer)
      checkedCapabilityProjectRoot(value.directory, sessionCapabilities)
      value.layer = layer
      value.level = level
      if (sessionCapabilities) value.sessionCapabilities = sessionCapabilities
      if (value.agentPreset !== undefined) value.agentPreset = checkedAgentPreset(value.agentPreset)
      if (value.sessionHistory !== undefined) value.sessionHistory = normalizeSessionHistory(value.sessionHistory)
      if (value.roleKind === 'companion' && value.joinAllHands === undefined) value.joinAllHands = false
      if (value.toolPolicy !== undefined) value.toolPolicy = normalizeToolPolicy(value.toolPolicy)
      if (value.parentSessionId !== undefined) {
        value.parentSessionId = checkedParentSessionId(value.parentSessionId, value.id, existingList, value)
      }
      if (root) {
        delete value.workspaceId
      } else if (value.workspaceId !== undefined) {
        value.workspaceId = checkedWorkspaceId(value.workspaceId)
      }
      if (value.host !== undefined) {
        value.host = checkedSuperagentHost(value.host)
      }
      assertUniqueWorkspacePm(value, existingList)
    }
    if (sessionId === undefined) delete value.sessionId
    this.repo.team.superagents.save(value)
    this.emit('superagent.added', { superagentId: value.id })
    // A new business member joins the standing all-hands group unless opted out (e.g. companion default).
    if (value.role !== 'human') this.ensureAllHands()
    return value
  }
  /**
   * Alice is the level-0 business root. Every startup repairs historical level-1 rows and capability stamps to the
   * deployment state directory while preserving her name, persona and system-created role files. She has no project
   * binding: her Session lives in `<stateDir>/.1agents/roles/<id>`, never in Bob's top-level state directory.
   */
  ensureAlice(stateDir: string, defaultRootSessionId?: string): Superagent {
    const existing = this.repo.team.superagents.list().find(member => isRootSuperagent(member))
    if (existing) {
      const capabilities: SessionCapabilities = { pm: true, resident: true, homeCwd: stateDir, roleKind: 'alice', roleId: existing.id }
      const next: Superagent = {
        ...existing,
        role: 'specialist',
        layer: 'pm',
        level: 0,
        builtin: true,
        isRoot: true,
        resident: true,
        sessionCapabilities: capabilities,
      }
      delete next.directory
      delete next.workspaceId
      delete next.parentSessionId
      this.repo.team.superagents.save(next)
      this.ensureAllHands()
      return next
    }
    const rootSessionId = defaultRootSessionId?.trim()
    const rootId = rootSessionId || ALICE_ID
    return this.addSuperagent({
      id: rootId,
      ...rootSessionId ? { sessionId: rootSessionId } : {},
      name: 'Alice',
      role: 'specialist',
      layer: 'pm',
      level: 0,
      builtin: true,
      isRoot: true,
      resident: true,
      sessionCapabilities: { pm: true, resident: true, homeCwd: stateDir, roleKind: 'alice', roleId: rootId },
      persona: ALICE_PERSONA,
      createdAt: '',
    })
  }
  /**
   * The standing all-hands group: every opted-in resident business superagent belongs to it, and the person does too. Bob
   * does not. Its owner stays whoever it already has, when that member is still in it; otherwise Alice, or the first
   * business member. Hiring joins the group. It is not a group its owner edits, and it is not dissolved.
   */
  ensureAllHands(): Team | undefined {
    const bots = this.superagents().filter(superagent =>
      superagent.role === 'specialist' && superagentResident(superagent) && superagent.joinAllHands !== false)
    if (!bots.length) return undefined
    const memberIds = [...bots.map(superagent => superagent.id), ...this.humanIds()]
    const preferred = bots.find(superagent => isRootSuperagent(superagent))?.id ?? bots[0]!.id
    const current = this.repo.team.teams.get(ALL_HANDS_ID)
    if (!current) {
      const value: Team = { id: ALL_HANDS_ID, name: ALL_HANDS_NAME, kind: 'group', memberIds, leadId: preferred, createdAt: this.now() }
      this.repo.team.teams.save(value)
      this.emit('team.created', { teamId: value.id })
      return value
    }
    const kept = current.memberIds.filter(id => memberIds.includes(id))
    const added = memberIds.filter(id => !kept.includes(id))
    const leadId = current.leadId && kept.includes(current.leadId) ? current.leadId : preferred
    if (!added.length && leadId === current.leadId && kept.length === current.memberIds.length) return current
    const next: Team = { ...current, memberIds: [...kept, ...added], leadId }
    this.repo.team.teams.save(next)
    if (added.length) this.emit('team.members.added', { teamId: next.id, memberIds: added })
    return next
  }
  /**
   * Change a superagent's persona, skills, directory, disabled state, hierarchy or the Session it addresses. A field left
   * out is kept; `null` clears it, and clearing `sessionId` returns the superagent to `superagent-<id>`.
   * @throws UserError when the superagent is unknown, or any updated field violates roster invariants.
   */
  updateSuperagent(id: string, change: SuperagentChange): Superagent {
    const current = this.repo.team.superagents.get(id)
    if (!current) throw new UserError('unknownSuperagent', { superagent: id })
    const existingList = this.repo.team.superagents.list()
    const next: Superagent = { ...current }
    const aliceRoot = isRootSuperagent(current)
    if (aliceRoot) {
      // Alice's root identity is not a normal editable role declaration: configuration tools cannot demote or rebind her.
      next.role = 'specialist'
      next.layer = 'pm'
      next.level = 0
      next.builtin = true
      next.isRoot = true
      next.resident = true
      const homeCwd = this.options.stateDir ?? current.sessionCapabilities?.homeCwd
      if (homeCwd) next.sessionCapabilities = { pm: true, resident: true, homeCwd,
        roleKind: 'alice', roleId: current.sessionCapabilities?.roleId ?? current.id }
      delete next.directory
      delete next.workspaceId
    } else if (next.role === 'human') {
      // Updating the person's display fields must not introduce or retain organization-level metadata.
      delete next.layer
      delete next.level
      delete next.sessionCapabilities
      delete next.resident
      delete next.isRoot
      delete next.roleKind
      delete next.toolPolicy
      delete next.parentSessionId
      delete next.joinAllHands
      delete next.triggers
      delete next.agentPreset
      delete next.sessionHistory
      delete next.workspaceId
      delete next.host
    } else {
      next.layer = current.layer ?? 'pm'
      next.level = checkedSuperagentLevel(current.level ?? 1)
      if (change.layer !== undefined) next.layer = change.layer
      if (change.level !== undefined) next.level = checkedSuperagentLevel(change.level)
      if (change.sessionCapabilities === null) {
        if (current.sessionCapabilities !== undefined) throw new UserError('sessionCapabilitiesFrozen', { superagent: id })
        delete next.sessionCapabilities
      } else if (change.sessionCapabilities !== undefined) {
        const checked = checkedSessionCapabilities(change.sessionCapabilities, next.layer ?? 'pm')
        if (current.sessionCapabilities === undefined) next.sessionCapabilities = checked
        else next.sessionCapabilities = allowedSessionCapabilityUpdate(current.sessionCapabilities, checked, id)
      }
    }
    if (change.sessionId === null) delete next.sessionId
    else if (change.sessionId !== undefined) {
      next.sessionId = checkedSessionId(change.sessionId, { role: current.role, selfId: id, superagents: existingList })
    }
    if (change.agentPreset === null) delete next.agentPreset
    else if (change.agentPreset !== undefined && next.role !== 'human') {
      next.agentPreset = checkedAgentPreset(change.agentPreset)
    }
    if (change.sessionHistory === null) delete next.sessionHistory
    else if (change.sessionHistory !== undefined && next.role !== 'human') {
      next.sessionHistory = normalizeSessionHistory(change.sessionHistory)
    }
    if (change.name !== undefined) next.name = change.name
    if (change.capabilities === null) delete next.capabilities
    else if (change.capabilities) next.capabilities = [...change.capabilities]
    if (change.persona === null) delete next.persona
    else if (change.persona !== undefined) next.persona = change.persona
    if (change.skills === null) delete next.skills
    else if (change.skills) next.skills = [...change.skills]
    if (change.directory === null) delete next.directory
    else if (change.directory !== undefined && !aliceRoot) next.directory = change.directory
    if (change.workspaceId === null) delete next.workspaceId
    else if (change.workspaceId !== undefined && !aliceRoot && next.role !== 'human') {
      next.workspaceId = checkedWorkspaceId(change.workspaceId)
    } else if (change.directory === null && change.workspaceId === undefined) {
      delete next.workspaceId
    }
    if (change.host === null) delete next.host
    else if (change.host !== undefined && next.role !== 'human') {
      next.host = checkedSuperagentHost(change.host)
    }
    if (change.repository === null) delete next.repository
    else if (change.repository !== undefined) next.repository = change.repository
    if (change.feishuCli === null) delete next.feishuCli
    else if (change.feishuCli !== undefined) next.feishuCli = change.feishuCli
    if (change.disabled && (next.builtin || aliceRoot)) throw new UserError('builtinProtected')
    if (change.disabled === null) delete next.disabled
    else if (change.disabled) next.disabled = change.disabled
    if (change.resident === false && (next.builtin || aliceRoot)) throw new UserError('builtinProtected')
    if (change.resident !== undefined && next.role !== 'human') next.resident = change.resident
    if (change.roleKind === null) delete next.roleKind
    else if (change.roleKind !== undefined && next.role !== 'human') next.roleKind = change.roleKind
    if (change.toolPolicy === null) delete next.toolPolicy
    else if (change.toolPolicy !== undefined && next.role !== 'human') {
      next.toolPolicy = normalizeToolPolicy(change.toolPolicy)
    }
    if (change.triggers === null) delete next.triggers
    else if (change.triggers !== undefined && next.role !== 'human') {
      next.triggers = change.triggers.map(rule => ({ ...rule }))
    }
    if (change.joinAllHands !== undefined && next.role !== 'human') next.joinAllHands = change.joinAllHands
    if (change.parentSessionId === null) delete next.parentSessionId
    else if (change.parentSessionId !== undefined && next.role !== 'human') {
      next.parentSessionId = checkedParentSessionId(change.parentSessionId, id, existingList, next)
    }
    if (change.acpRoleId === null) delete next.acpRoleId
    else if (change.acpRoleId !== undefined) next.acpRoleId = change.acpRoleId
    if (change.companionRoleId === null) delete next.companionRoleId
    else if (change.companionRoleId !== undefined) next.companionRoleId = change.companionRoleId
    if (change.avatarId === null) delete next.avatarId
    else if (change.avatarId !== undefined && next.role !== 'human') next.avatarId = change.avatarId
    if (next.role !== 'human' && !aliceRoot) {
      if (change.sessionCapabilities === undefined && current.sessionCapabilities !== undefined
        && (change.layer !== undefined || change.directory !== undefined || change.resident !== undefined)) {
        const trimmedDir = next.directory?.trim()
        const nextPm = (next.layer ?? 'pm') === 'pm'
        // A layer flip carries the optional role identity with it (pm <-> specialist) while roleId stays stable.
        const nextRoleKind = current.sessionCapabilities.roleKind === undefined ? undefined
          : change.layer !== undefined && current.sessionCapabilities.pm !== nextPm
            ? (nextPm ? 'pm' : 'specialist')
            : current.sessionCapabilities.roleKind
        next.sessionCapabilities = {
          pm: nextPm,
          resident: superagentResident(next),
          homeCwd: trimmedDir && isAbsolute(trimmedDir) ? trimmedDir : current.sessionCapabilities.homeCwd,
          ...nextRoleKind !== undefined ? { roleKind: nextRoleKind } : {},
          ...current.sessionCapabilities.roleId !== undefined ? { roleId: current.sessionCapabilities.roleId } : {},
        }
      }
      if (next.sessionCapabilities !== undefined) checkedSessionCapabilities(next.sessionCapabilities, next.layer ?? 'pm')
    }
    checkedCapabilityProjectRoot(next.directory, next.sessionCapabilities)
    assertUniqueWorkspacePm(next, existingList)
    this.repo.team.superagents.save(next)
    if (next.role !== 'human' && (change.joinAllHands !== undefined || change.resident !== undefined)) {
      this.ensureAllHands()
    }
    this.emit('superagent.updated', { superagentId: id })
    return next
  }
  /** Every superagent identity, oldest first. */
  superagents(): Superagent[] { return this.repo.team.superagents.list() }
  /**
   * Create a team conversation. A group needs a business superagent owner among its members and holds at most `TEAM_BOT_LIMIT`
   * bots (except `all-hands`). Unless `observerOnly` is set, known human members are included so people can speak in the group;
   * specialist-only discussion groups (`observerOnly: true`) keep humans out of `memberIds` so people view them as observers.
   * @throws UserError when the id is taken, a member is unknown, a group has no owner in it, or a group has too many bots.
   */
  addTeam(team: Team): Team {
    const at = this.now()
    if (this.repo.team.teams.get(team.id)) throw new UserError('teamExists')
    const unique = [...new Set(team.memberIds)]
    for (const memberId of unique) if (!this.repo.team.superagents.get(memberId)) throw new UserError('unknownSuperagent', { superagent: memberId })
    if (team.kind === 'group' && (team.leadId === undefined || !unique.includes(team.leadId) || this.isHuman(team.leadId))) throw new UserError('teamLeadMissing')
    const bots = unique.filter(memberId => this.repo.team.superagents.get(memberId)?.role !== 'human')
    // The standing all-hands group holds every bot of the deployment, so the bot limit does not apply to it.
    if (team.id !== ALL_HANDS_ID && bots.length > TEAM_BOT_LIMIT) throw new UserError('teamTooLarge', { limit: String(TEAM_BOT_LIMIT) })
    const members = team.observerOnly ? unique : [...unique, ...this.humanIds().filter(id => !unique.includes(id))]
    const value = { ...team, memberIds: members, createdAt: team.createdAt || at }
    this.repo.team.teams.save(value)
    this.emit('team.created', { teamId: value.id })
    return value
  }
  /**
   * Name a group's owner. The new owner is already a member, and is not the person. Bob calls this; the owner cannot.
   * @throws UserError when the team is unknown, not a group, or the owner is not a business member of it.
   */
  setOwner(teamId: string, ownerId: string): Team {
    const team = this.teamOf(teamId)
    if (!openTeam(team)) throw new UserError('teamClosed')
    if (team.kind !== 'group') throw new UserError('notAGroup')
    const owner = this.superagent(ownerId)
    if (!owner || owner.role === 'human' || !team.memberIds.includes(ownerId)) throw new UserError('teamLeadMissing')
    const next = { ...team, leadId: ownerId }
    this.repo.team.teams.save(next)
    return next
  }
  /** Record the durable 1ACP room that backs this team conversation. */
  setRoom(teamId: string, roomId: string): Team {
    const team = this.teamOf(teamId)
    const next: Team = { ...team, roomId }
    this.repo.team.teams.save(next)
    return next
  }
  /**
   * The owner adds a business superagent to this group. The all-hands group is not edited this way: hiring joins it.
   * @throws UserError when the caller is not the owner, or the group cannot take another member.
   */
  addMember(teamId: string, by: string, memberId: string): Team {
    const team = this.ownedGroup(teamId, by)
    const member = this.superagent(memberId)
    if (!member || member.role === 'human') throw new UserError('unknownSuperagent', { superagent: memberId })
    if (team.memberIds.includes(memberId)) return team
    const memberIds = [...team.memberIds, memberId]
    const bots = memberIds.filter(id => this.superagent(id)?.role === 'specialist')
    if (bots.length > TEAM_BOT_LIMIT) throw new UserError('teamTooLarge', { limit: String(TEAM_BOT_LIMIT) })
    const next = { ...team, memberIds }
    this.repo.team.teams.save(next)
    this.emit('team.members.added', { teamId, memberIds: [memberId] })
    return next
  }
  /**
   * The group's owner dynamically spawns a new specialist subagent and adds it to the group. A subagent created this way
   * (`spawnedBy` set) cannot spawn further subagents, preventing unbounded recursion.
   * @throws UserError when caller is not the open group's owner, caller is a spawned subagent, the id exists, or the group is full.
   */
  spawnSubagent(teamId: string, by: string, spec: SubagentSpawnSpec): { superagent: Superagent; team: Team } {
    // Defense in depth: Alice is the level-0 business root and never spawns or hires roles (Bob handles organization building).
    const caller = this.superagent(by)
    if (by === ALICE_ID || (caller && isRootSuperagent(caller))) throw new UserError('subagentCannotSpawn')
    const team = this.ownedGroup(teamId, by)
    if (!caller) throw new UserError('unknownSuperagent', { superagent: by })
    if (!superagentActive(caller)) throw new UserError('superagentDisabled', { superagent: by })
    if (caller.spawnedBy) throw new UserError('subagentCannotSpawn')
    if (this.repo.team.superagents.get(spec.id)) throw new UserError('superagentExists')
    const bots = team.memberIds.filter(id => this.superagent(id)?.role === 'specialist')
    if (bots.length >= TEAM_BOT_LIMIT) throw new UserError('teamTooLarge', { limit: String(TEAM_BOT_LIMIT) })
    const superagent = this.addSuperagent({
      id: spec.id,
      ...(spec.sessionId !== undefined ? { sessionId: spec.sessionId } : {}),
      ...(spec.resident !== undefined ? { resident: spec.resident } : {}),
      name: spec.name,
      role: 'specialist',
      ...(spec.layer !== undefined ? { layer: spec.layer } : {}),
      ...(spec.level !== undefined ? { level: spec.level } : {}),
      ...(spec.roleKind !== undefined ? { roleKind: spec.roleKind } : {}),
      ...(spec.toolPolicy !== undefined ? { toolPolicy: spec.toolPolicy } : {}),
      ...(spec.parentSessionId !== undefined ? { parentSessionId: spec.parentSessionId } : {}),
      ...(spec.triggers !== undefined ? { triggers: spec.triggers } : {}),
      ...(spec.joinAllHands !== undefined ? { joinAllHands: spec.joinAllHands } : {}),
      ...(spec.sessionCapabilities !== undefined ? { sessionCapabilities: spec.sessionCapabilities } : {}),
      ...(spec.persona ? { persona: spec.persona } : {}),
      ...(spec.capabilities?.length ? { capabilities: [...spec.capabilities] } : {}),
      ...(spec.skills?.length ? { skills: [...spec.skills] } : {}),
      ...(spec.directory ? { directory: spec.directory } : {}),
      ...(spec.workspaceId ? { workspaceId: spec.workspaceId } : {}),
      ...(spec.host ? { host: spec.host } : {}),
      ...(spec.repository ? { repository: spec.repository } : {}),
      ...(spec.feishuCli ? { feishuCli: spec.feishuCli } : {}),
      spawnedBy: { superagentId: by, teamId: team.id },
      createdAt: '',
    })
    const updatedTeam = this.addMember(team.id, by, superagent.id)
    return { superagent, team: updatedTeam }
  }
  /**
   * The owner removes a member other than themselves. The person stays, and so does the owner.
   * @throws UserError when the caller is not the owner, or the member is the owner or the person.
   */
  removeMember(teamId: string, by: string, memberId: string): Team {
    const team = this.ownedGroup(teamId, by)
    if (memberId === by || memberId === team.leadId) throw new UserError('cannotRemoveSelf')
    if (this.isHuman(memberId)) throw new UserError('notAMember', { member: memberId })
    if (!team.memberIds.includes(memberId)) throw new UserError('notAMember', { member: memberId })
    const next = { ...team, memberIds: team.memberIds.filter(id => id !== memberId) }
    this.repo.team.teams.save(next)
    return next
  }
  /** Dissolve a group. Bob calls this; an owner cannot, and the all-hands group cannot be dissolved. */
  dissolve(teamId: string, summary: string): Team {
    const team = this.teamOf(teamId)
    if (team.id === ALL_HANDS_ID) throw new UserError('allHandsStanding')
    if (!openTeam(team)) throw new UserError('teamClosed')
    const closed: Team = { ...team, closed: { at: this.now(), by: 'bob', summary } }
    this.repo.team.teams.save(closed)
    this.emit('team.closed', { teamId, by: 'bob' })
    return closed
  }
  /** A group its owner may edit. The all-hands group is not one of them. */
  private ownedGroup(teamId: string, by: string): Team {
    const team = this.teamOf(teamId)
    if (!openTeam(team)) throw new UserError('teamClosed')
    if (team.kind !== 'group') throw new UserError('notAGroup')
    if (team.id === ALL_HANDS_ID) throw new UserError('allHandsStanding')
    if (team.leadId !== by) throw new UserError('notGroupOwner')
    return team
  }
  /**
   * The person's identity, created once at startup so a group can always include it. The person runs no Session: it stands
   * for whoever is typing in the panel. Its room messages belong to the durable room, not to local domain state.
   */
  ensureHuman(): Superagent {
    const existing = this.repo.team.superagents.get(HUMAN_ID)
    if (existing) {
      if (existing.layer !== undefined || existing.level !== undefined || existing.sessionCapabilities !== undefined
        || existing.agentPreset !== undefined || existing.sessionHistory !== undefined) {
        const next: Superagent = { ...existing }
        delete next.layer
        delete next.level
        delete next.sessionCapabilities
        delete next.agentPreset
        delete next.sessionHistory
        this.repo.team.superagents.save(next)
        this.joinTeams(next.id)
        return next
      }
      this.joinTeams(existing.id)
      return existing
    }
    const at = this.now()
    const human: Superagent = { id: HUMAN_ID, name: 'You', role: 'human', createdAt: at }
    this.repo.team.superagents.save(human)
    this.emit('superagent.added', { superagentId: human.id })
    this.joinTeams(human.id)
    return human
  }
  /**
   * Add the person to every non-observer team that lacks it, so a team created before the person existed can still be spoken to.
   * Specialist-only groups (`observerOnly: true`) keep humans out so people view them as observers.
   */
  private joinTeams(humanId: string): void {
    for (const team of this.repo.team.teams.list()) {
      if (team.observerOnly || team.memberIds.includes(humanId)) continue
      this.repo.team.teams.save({ ...team, memberIds: [...team.memberIds, humanId] })
    }
  }
  /** Whether `id` is the person, who runs no Session. */
  isHuman(id: string): boolean { return this.repo.team.superagents.get(id)?.role === 'human' }
  private humanIds(): string[] { return this.repo.team.superagents.list().filter(member => member.role === 'human').map(member => member.id) }
  /** The superagent `id`, or undefined when it is unknown. */
  superagent(id: string): Superagent | undefined { return this.repo.team.superagents.get(id) }
  /** The team `id`, or undefined when it is unknown. */
  team(id: string): Team | undefined { return this.repo.team.teams.get(id) }
  /** The open teams, oldest first. */
  openTeams(): Team[] { return this.repo.team.teams.list().filter(openTeam) }
  /** Legacy task rows, oldest first; read-only for mandate revalidation. */
  tasks(teamId: string): TeamTask[] { return this.repo.team.tasks.list(teamId) }

  // Helpers

  private teamOf(teamId: string): Team { const team = this.repo.team.teams.get(teamId); if (!team) throw new UserError('unknownTeam'); return team }

}

/**
 * A specialist id must not start with `companion-`. Its Session would be `superagent-companion-…`,
 * the same id as another specialist's companion Session.
 */
export function clashesWithCompanion(superagentId: string): boolean {
  return superagentId.startsWith('companion-')
}
/**
 * Prefixes a superagent's own Session id may not use: a companion's Session (`superagent-companion-…`) belongs to a
 * companion, `worker-…` names a historical Ticket worker, and `orchestrator-…` is the main Session's own namespace.
 */
export const RESERVED_SESSION_PREFIXES = ['superagent-companion-', 'worker-', 'orchestrator-'] as const
/**
 * Normalizes the Session id a person gave a superagent and proves it may address that Session: it is not blank, it is not in
 * a reserved namespace, the person in the team chat has none at all, and no other superagent already addresses that Session.
 * @throws UserError `humanHasNoSession`, `invalidSessionId` or `sessionIdTaken`.
 */
export function checkedSessionId(sessionId: string, options: { role?: Superagent['role']; selfId?: string;
  superagents: readonly Superagent[] }): string {
  if (options.role === 'human') throw new UserError('humanHasNoSession')
  const value = sessionId.trim()
  if (!value || RESERVED_SESSION_PREFIXES.some(prefix => value.startsWith(prefix))) throw new UserError('invalidSessionId', { sessionId: value })
  const taken = options.superagents.some(superagent => superagent.id !== options.selfId && sessionIdOfSuperagent(superagent) === value)
  if (taken) throw new UserError('sessionIdTaken', { sessionId: value })
  return value
}
/**
 * Validate and normalize a superagent's `agentPreset`: must be non-empty, contain no whitespace or control characters,
 * fit within 200 characters, and must not name one of the reserved internal presets (`router`, `person`, `worker`).
 * @throws UserError `invalidAgentPreset`.
 */
export function checkedAgentPreset(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed
    || trimmed.length > 200
    || /[\s\u0000-\u001f\u007f]/.test(trimmed)
    || (RESERVED_SUPERAGENT_PRESETS as readonly string[]).includes(trimmed)) {
    throw new UserError('invalidAgentPreset', { agentPreset: trimmed })
  }
  return trimmed
}
/** Maximum historical Session shift records retained on a superagent (most recent kept). */
const MAX_SESSION_HISTORY = 100

/** Copy, deduplicate (by `sessionId`, keeping latest), and bound a superagent's chronological shift history records. */
export function normalizeSessionHistory(records: readonly SuperagentSessionRecord[]): SuperagentSessionRecord[] {
  const bySessionId = new Map<string, SuperagentSessionRecord>()
  for (const record of records) {
    const sessionId = typeof record.sessionId === 'string' ? record.sessionId.trim() : ''
    const startedAt = typeof record.startedAt === 'string' ? record.startedAt.trim() : ''
    if (!sessionId || !startedAt) continue
    const agentPreset = typeof record.agentPreset === 'string' && record.agentPreset.trim() ? record.agentPreset.trim() : undefined
    const rotatedAt = typeof record.rotatedAt === 'string' && record.rotatedAt.trim() ? record.rotatedAt.trim() : undefined
    const reason = typeof record.reason === 'string' && record.reason.trim() ? record.reason.trim() : undefined
    const clientRequestId = typeof record.clientRequestId === 'string' && record.clientRequestId.trim()
      ? record.clientRequestId.trim() : undefined
    if (bySessionId.has(sessionId)) bySessionId.delete(sessionId)
    bySessionId.set(sessionId, {
      sessionId,
      ...(agentPreset ? { agentPreset } : {}),
      startedAt,
      ...(rotatedAt ? { rotatedAt } : {}),
      ...(reason ? { reason } : {}),
      ...(clientRequestId ? { clientRequestId } : {}),
      ...(typeof record.archived === 'boolean' ? { archived: record.archived } : {}),
    })
  }
  const deduped = [...bySessionId.values()]
  return deduped.length > MAX_SESSION_HISTORY ? deduped.slice(-MAX_SESSION_HISTORY) : deduped
}
/** Capability levels are non-negative safe integers at every write boundary; only Alice may be level 0. */
export function checkedSuperagentLevel(value: unknown, allowZero = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) throw new UserError('invalidSuperagentLevel')
  return value
}
/** The four Session role identity values a capability declaration may carry. */
const SESSION_CAPABILITY_ROLE_KINDS: ReadonlySet<string> = new Set<SessionCapabilityRoleKind>(['alice', 'bob', 'pm', 'specialist'])
/** Whether a `roleKind` agrees with the declaration's `pm` flag (`alice`/`pm` need true; `bob`/`specialist` false). */
export function sessionCapabilityRoleKindConsistent(pm: boolean, roleKind: SessionCapabilityRoleKind | undefined): boolean {
  if (roleKind === undefined) return true
  return (roleKind === 'alice' || roleKind === 'pm') === pm
}
/** Validate and copy an explicit Session capability declaration, including its layer and roleKind invariants. */
export function checkedSessionCapabilities(value: unknown, layer: SuperagentLayer): SessionCapabilities {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new UserError('invalidSessionCapabilities')
  const capabilities = value as Record<string, unknown>
  if (typeof capabilities.pm !== 'boolean' || typeof capabilities.resident !== 'boolean'
    || typeof capabilities.homeCwd !== 'string' || !isAbsolute(capabilities.homeCwd)) {
    throw new UserError('invalidSessionCapabilities')
  }
  if (capabilities.pm !== (layer === 'pm')) throw new UserError('invalidSessionCapabilities')
  let roleKind: SessionCapabilityRoleKind | undefined
  if (capabilities.roleKind !== undefined) {
    if (typeof capabilities.roleKind !== 'string' || !SESSION_CAPABILITY_ROLE_KINDS.has(capabilities.roleKind)) {
      throw new UserError('invalidSessionCapabilities')
    }
    roleKind = capabilities.roleKind as SessionCapabilityRoleKind
    if (!sessionCapabilityRoleKindConsistent(capabilities.pm, roleKind)) throw new UserError('invalidSessionCapabilities')
  }
  let roleId: string | undefined
  if (capabilities.roleId !== undefined) {
    if (typeof capabilities.roleId !== 'string') throw new UserError('invalidSessionCapabilities')
    const trimmed = capabilities.roleId.trim()
    if (!trimmed || trimmed.length > 128) throw new UserError('invalidSessionCapabilities')
    roleId = trimmed
  }
  return {
    pm: capabilities.pm,
    resident: capabilities.resident,
    homeCwd: capabilities.homeCwd,
    ...roleKind !== undefined ? { roleKind } : {},
    ...roleId !== undefined ? { roleId } : {},
  }
}
/**
 * Admit a new declaration against the frozen previous one: the core triple must be unchanged, and `roleKind`/`roleId`
 * may only be filled in once from `undefined` (after that both fields are frozen and cannot change or be cleared).
 */
function allowedSessionCapabilityUpdate(previous: SessionCapabilities, next: SessionCapabilities, id: string): SessionCapabilities {
  if (previous.pm !== next.pm || previous.resident !== next.resident || previous.homeCwd !== next.homeCwd) {
    throw new UserError('sessionCapabilitiesFrozen', { superagent: id })
  }
  if (previous.roleKind !== undefined && previous.roleKind !== next.roleKind) {
    throw new UserError('sessionCapabilitiesFrozen', { superagent: id })
  }
  if (previous.roleId !== undefined && previous.roleId !== next.roleId) {
    throw new UserError('sessionCapabilitiesFrozen', { superagent: id })
  }
  return {
    ...next,
    ...previous.roleKind !== undefined ? { roleKind: previous.roleKind } : {},
    ...previous.roleId !== undefined ? { roleId: previous.roleId } : {},
  }
}
/** A bound project and a frozen capability stamp must name the same project root. */
export function checkedCapabilityProjectRoot(directory: string | undefined, capabilities: SessionCapabilities | undefined): void {
  if (directory !== undefined && capabilities !== undefined && directory.trim() !== capabilities.homeCwd.trim()) {
    throw new UserError('invalidSessionCapabilities')
  }
}
/** Normalize an absolute directory path to its canonical workspace root, or undefined if absent or relative. */
function canonicalAbsoluteDirectory(directory: string | undefined): string | undefined {
  const raw = directory?.trim()
  if (!raw || !isAbsolute(raw)) return undefined
  const canonical = canonicalWorkspacePath(raw)
  return isAbsolute(canonical) ? canonical : undefined
}
/** Whether a roster row counts as an active, non-archived, non-root resident PM occupying its workspace directory. */
function isOccupyingWorkspacePm(member: Superagent): boolean {
  return member.role !== 'human'
    && superagentResident(member)
    && superagentActive(member)
    && member.status !== 'archived'
    && superagentLayerOf(member) === 'pm'
    && !isRootSuperagent(member)
}
/**
 * Enforce at most one active, non-archived, non-root resident PM per canonical workspace directory.
 * Resident specialists (`layer === 'specialist'`) are unrestricted and may coexist arbitrarily in the same workspace.
 * @throws UserError `workspacePmExists` when another active PM already occupies the same canonical workspace.
 */
export function assertUniqueWorkspacePm(candidate: Superagent, existingList: readonly Superagent[]): void {
  if (!isOccupyingWorkspacePm(candidate)) return
  const cwd = canonicalAbsoluteDirectory(candidate.directory)
  if (!cwd) return
  const existing = existingList.find(other =>
    other.id !== candidate.id
    && isOccupyingWorkspacePm(other)
    && canonicalAbsoluteDirectory(other.directory) === cwd)
  if (existing) {
    throw new UserError('workspacePmExists', { cwd, existingSessionId: sessionIdOfSuperagent(existing) })
  }
}
/**
 * Validate an explicit `parentSessionId` at write time: the root cannot have a parent, a member cannot reference itself,
 * the target must exist as an active non-archived resident superagent (never `human`), and the resulting parent chain
 * must be acyclic.
 * @throws UserError `rootCannotHaveParent`, `invalidParentSelf`, `invalidParentNotResident`, or `parentCycleDetected`.
 */
export function checkedParentSessionId(
  parentSessionId: string,
  selfId: string,
  superagents: readonly Superagent[],
  self?: Pick<Superagent, 'id' | 'role' | 'isRoot' | 'level' | 'legacyId' | 'sessionId'>,
): string {
  const selfMember = self ?? superagents.find(member => member.id === selfId)
  if ((selfMember && isRootSuperagent(selfMember)) || selfId === ALICE_ID) {
    throw new UserError('rootCannotHaveParent')
  }
  const targetId = parentSessionId.trim()
  if (!targetId) throw new UserError('invalidParentNotResident', { parentSessionId: targetId })
  const selfIds = new Set<string>([selfId])
  if (selfMember && selfMember.role !== 'human') selfIds.add(sessionIdOfSuperagent(selfMember))
  if (selfIds.has(targetId)) throw new UserError('invalidParentSelf')
  const findByRef = (ref: string): Superagent | undefined =>
    superagents.find(member => member.id === ref || (member.role !== 'human' && sessionIdOfSuperagent(member) === ref))
  const target = findByRef(targetId)
  if (!target || target.role === 'human' || !superagentResident(target) || !superagentActive(target) || target.status === 'archived') {
    throw new UserError('invalidParentNotResident', { parentSessionId: targetId })
  }
  const visited = new Set<string>()
  let cursor: Superagent | undefined = target
  while (cursor) {
    if (selfIds.has(cursor.id) || (cursor.role !== 'human' && selfIds.has(sessionIdOfSuperagent(cursor)))) {
      throw new UserError('parentCycleDetected', { parentSessionId: targetId })
    }
    if (visited.has(cursor.id)) break
    visited.add(cursor.id)
    const nextRef = cursor.parentSessionId?.trim()
    if (!nextRef) break
    if (selfIds.has(nextRef)) {
      throw new UserError('parentCycleDetected', { parentSessionId: targetId })
    }
    cursor = findByRef(nextRef)
  }
  return targetId
}
/** Normalize and copy a resident tool policy, trimming and deduplicating `packs`, `specificTools`, and `deniedTools`. */
function normalizeToolPolicy(policy: ResidentToolPolicy): ResidentToolPolicy {
  const uniqueList = (items?: readonly string[]): string[] | undefined => {
    if (!items) return undefined
    const seen = new Set<string>()
    const result: string[] = []
    for (const raw of items) {
      const value = raw.trim()
      if (!value || seen.has(value)) continue
      seen.add(value)
      result.push(value)
    }
    return result.length ? result : undefined
  }
  const packs = uniqueList(policy.packs)
  const specificTools = uniqueList(policy.specificTools)
  const deniedTools = uniqueList(policy.deniedTools)
  return {
    filesystem: policy.filesystem,
    shell: policy.shell,
    web: policy.web,
    dispatch: policy.dispatch,
    ...(packs ? { packs } : {}),
    ...(specificTools ? { specificTools } : {}),
    ...(deniedTools ? { deniedTools } : {}),
    ...(policy.writeFenceToWorkspace !== undefined ? { writeFenceToWorkspace: policy.writeFenceToWorkspace } : {}),
  }
}
/** Validation error raised when a superagent workspace binding or reserved host target is invalid. */
export class WorkspaceBindingError extends Error {
  constructor(message: string, readonly status: 400 | 404 = 400) { super(message) }
}
/** Validate and normalize a local DSH `workspaceId` at the write boundary. */
export function checkedWorkspaceId(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed) throw new WorkspaceBindingError('workspaceId must be a non-empty string')
  return trimmed
}
/** Validate and normalize a reserved 1ACP `host:<remote>` target at the write boundary. */
export function checkedSuperagentHost(value: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed || !SUPERAGENT_HOST_PATTERN.test(trimmed)) {
    throw new WorkspaceBindingError(`Invalid host target "${String(value)}": expected host:<remote> matching ${SUPERAGENT_HOST_PATTERN.source}`)
  }
  return trimmed
}
/** A change to a superagent: a field left out is kept, and `null` clears an optional one. */
export interface SuperagentChange { name?: string; capabilities?: string[] | null; persona?: string | null;
  skills?: string[] | null; directory?: string | null; workspaceId?: string | null; host?: string | null;
  repository?: string | null; feishuCli?: string | null;
  disabled?: { at: string; by: string } | null; acpRoleId?: string | null; companionRoleId?: string | null;
  layer?: SuperagentLayer; level?: number; sessionCapabilities?: SessionCapabilities | null;
  /** The Session this superagent addresses; `null` goes back to `superagent-<id>`. */
  sessionId?: string | null;
  /** Preferred DSH/ACP agent preset for this superagent's current Session; `null` returns to default. */
  agentPreset?: string | null;
  /** Chronological shift history of rotated Sessions; `null` clears it. */
  sessionHistory?: SuperagentSessionRecord[] | null;
  resident?: boolean; roleKind?: ResidentRoleKind | null; toolPolicy?: ResidentToolPolicy | null;
  parentSessionId?: string | null; triggers?: ResidentTriggerRule[] | null; joinAllHands?: boolean;
  avatarId?: string | null }
/** Specification for dynamically spawning a specialist subagent inside an owned project group. */
export interface SubagentSpawnSpec {
  id: string
  sessionId?: string
  resident?: boolean
  name: string
  layer?: SuperagentLayer
  level?: number
  roleKind?: ResidentRoleKind
  toolPolicy?: ResidentToolPolicy
  parentSessionId?: string
  triggers?: ResidentTriggerRule[]
  joinAllHands?: boolean
  sessionCapabilities?: SessionCapabilities
  persona?: string
  capabilities?: string[]
  skills?: string[]
  directory?: string
  workspaceId?: string
  host?: string
  repository?: string
  feishuCli?: string
}
