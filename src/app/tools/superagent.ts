/** Organization tools: Bob manages the roster and rooms; a group's owner manages only its membership. */
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { ALICE_ID, ALL_HANDS_ID, UserError, key, sessionIdOfSuperagent, superagentActive, superagentLayerOf, type EngineForLead,
  type EngineForSpecialist, type Superagent } from '../../core/index.ts'
import type { RoomManager } from '../rooms.ts'
import type { Store } from '../store.ts'
import { tool, type Tool } from './tool.ts'

/** The lead's organization tools read local metadata and provision the Workbench room behind each team. */
export interface LeadTeamToolsHost {
  readonly engine: EngineForLead
  readonly store: Pick<Store, 'team'>
  readonly rooms: Pick<RoomManager, 'ensure' | 'postPerson'>
  /** The superagent identity of the main Session, which is the team's lead. */
  readonly leadId: string
  /** Provision a specialist's workspace brief and DSH Session so it is immediately ready to open and receive messages. */
  ensureSuperagentSession?(superagent: Superagent): Promise<void>
}
/** A specialist's own tools manage organization metadata only; conversation and task traffic stays inherited from 1ACP. */
export interface SuperagentToolsHost {
  readonly engine: EngineForSpecialist
  readonly rooms: Pick<RoomManager, 'sync' | 'removeMember'>
  readonly superagent: Superagent
  /** Provision a dynamically spawned subagent's workspace brief and DSH Session so it is immediately ready. */
  ensureSuperagentSession?(superagent: Superagent): Promise<void>
  /** Whether specialists may create groups themselves (`superagent_team_create_group`). Disabled by default. */
  readonly allowGroupCreation?: boolean
}

const MemberSchema = z.string().trim().min(1).max(200)
const CapabilitySchema = z.string().trim().min(1).max(200)
const TeamNameSchema = z.string().trim().min(1).max(160)
/**
 * A superagent's project directory: an absolute path the lead binds to it, so it is responsible for that project. It is not the
 * project root's own `AGENTS.md` that the Session reads: the Session works in `<project-root>/.1agents/roles/<id>`, or
 * `<stateDir>/.1agents/roles/<id>` when no project is bound.
 */
const DirectorySchema = z.string().trim().min(1).max(1000).optional()
  .describe('The absolute path of the project this specialist is responsible for. It does not change where its Session works.')
const RepoSchema = z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/)
const PersonaSchema = z.string().trim().min(1).max(4000)
const SkillSchema = z.string().trim().min(1).max(80)
const LayerSchema = z.enum(['pm', 'specialist'])
const LevelSchema = z.number().int().positive()
const SessionCapabilitiesSchema = z.object({
  pm: z.boolean(),
  resident: z.boolean(),
  homeCwd: z.string().trim().min(1).max(4096).refine(isAbsolute, 'homeCwd must be an absolute path'),
}).strict()

/**
 * Bob's tools. He hires business superagents, creates a room-backed group, names its owner, posts the person's request to
 * that owner, and dissolves a group. He is not a room member, so he does not join the conversation.
 */
export function leadTeamTools(host: LeadTeamToolsHost): Tool[] {
  const { engine, leadId } = host
  return [
    tool({
      name: 'lead_team_create_superagent',
      description: 'Hire a business superagent. It joins the all-hands group. Alice already exists; do not hire her again. Its directory names the project it is responsible for; its Session works in `<project-root>/.1agents/roles/<id>`, or `<stateDir>/.1agents/roles/<id>` when no project is bound.',
      schema: z.object({ id: MemberSchema, name: z.string().trim().min(1).max(160),
        layer: LayerSchema.optional(), level: LevelSchema.optional(), session_capabilities: SessionCapabilitiesSchema.optional(),
        capabilities: z.array(CapabilitySchema).max(16).optional(), persona: PersonaSchema.optional(),
        skills: z.array(SkillSchema).max(16).optional(), directory: DirectorySchema,
        repository: RepoSchema.optional(), feishu_cli: z.string().trim().max(1000).optional(),
        acp_role_id: MemberSchema.optional(), companion_role_id: MemberSchema.optional() }).strict(),
      execute: async args => {
        if (args.id === ALICE_ID) throw new UserError('builtinProtected')
        const superagent = engine.addSuperagent({ id: args.id, name: args.name, role: 'specialist',
          ...args.layer !== undefined ? { layer: args.layer } : {}, ...args.level !== undefined ? { level: args.level } : {},
          ...args.session_capabilities ? { sessionCapabilities: args.session_capabilities } : {},
          ...args.capabilities ? { capabilities: args.capabilities } : {},
          ...args.persona ? { persona: args.persona } : {}, ...args.skills ? { skills: args.skills } : {},
          ...args.directory ? { directory: args.directory } : {}, ...args.repository ? { repository: args.repository } : {},
          ...args.feishu_cli ? { feishuCli: args.feishu_cli } : {},
          ...args.acp_role_id ? { acpRoleId: args.acp_role_id } : {}, ...args.companion_role_id ? { companionRoleId: args.companion_role_id } : {},
          createdAt: '' })
        await host.ensureSuperagentSession?.(superagent)
        const allHands = engine.team(ALL_HANDS_ID)
        return { superagent, ...allHands ? { all_hands: { id: allHands.id, name: allHands.name, lead_id: allHands.leadId } } : {} }
      },
    }),
    tool({
      name: 'lead_team_list_superagents',
      description: 'List every superagent, and the all-hands group.',
      schema: z.object({}).strict(),
      execute: async () => ({ superagents: engine.superagents(), all_hands: engine.team(ALL_HANDS_ID) ?? null }),
    }),
    tool({
      name: 'lead_team_update_superagent',
      description: 'Change a superagent. A field left out is kept; null clears an optional one. Its directory names the project it is responsible for; its Session works in `<project-root>/.1agents/roles/<id>`, or `<stateDir>/.1agents/roles/<id>` when no project is bound.',
      schema: z.object({ id: MemberSchema, name: z.string().trim().min(1).max(160).optional(),
        layer: LayerSchema.optional(), level: LevelSchema.optional(),
        session_capabilities: SessionCapabilitiesSchema.nullable().optional(),
        capabilities: z.array(CapabilitySchema).max(16).nullable().optional(), persona: PersonaSchema.nullable().optional(),
        skills: z.array(SkillSchema).max(16).nullable().optional(), directory: z.string().trim().min(1).max(1000).nullable().optional(),
        repository: RepoSchema.nullable().optional(), feishu_cli: z.string().trim().max(1000).nullable().optional(),
        acp_role_id: MemberSchema.nullable().optional(), companion_role_id: MemberSchema.nullable().optional(),
        disabled: z.boolean().optional() }).strict(),
      execute: async args => {
        const superagent = engine.updateSuperagent(args.id, { ...args.name !== undefined ? { name: args.name } : {},
          ...args.layer !== undefined ? { layer: args.layer } : {}, ...args.level !== undefined ? { level: args.level } : {},
          ...args.session_capabilities !== undefined ? { sessionCapabilities: args.session_capabilities } : {},
          ...args.capabilities !== undefined ? { capabilities: args.capabilities } : {},
          ...args.persona !== undefined ? { persona: args.persona } : {},
          ...args.skills !== undefined ? { skills: args.skills } : {},
          ...args.directory !== undefined ? { directory: args.directory ?? null } : {},
          ...args.repository !== undefined ? { repository: args.repository || null } : {},
          ...args.feishu_cli !== undefined ? { feishuCli: args.feishu_cli || null } : {},
          ...args.acp_role_id !== undefined ? { acpRoleId: args.acp_role_id } : {},
          ...args.companion_role_id !== undefined ? { companionRoleId: args.companion_role_id } : {},
          ...args.disabled === undefined ? {} : { disabled: args.disabled ? { at: new Date().toISOString(), by: leadId } : null } })
        if (superagentActive(superagent)) await host.ensureSuperagentSession?.(superagent)
        return { superagent }
      },
    }),
    tool({
      name: 'lead_team_create',
      description: 'Create a group or a direct conversation and its durable room. You do not join it. For a group, name its owner and pass the person\'s request; that posts the request to the owner in the room.',
      schema: z.object({ id: MemberSchema, name: TeamNameSchema, kind: z.enum(['group', 'direct']), member_ids: z.array(MemberSchema).min(1).max(16),
        lead_id: MemberSchema.optional().describe('The group\'s owner. Required for a group, and one of member_ids.'),
        request: z.string().trim().min(1).max(4000).optional().describe('The person\'s request, posted to the owner in the room. Not a message from you in the group.') }).strict(),
      execute: async args => {
        const created = engine.addTeam({ id: args.id, name: args.name, kind: args.kind, memberIds: args.member_ids,
          ...args.lead_id ? { leadId: args.lead_id } : {}, createdAt: '' })
        const team = await host.rooms.ensure(created)
        if (!args.request) return { team }
        const owner = engine.superagent(team.leadId!)
        if (!owner) throw new UserError('teamLeadMissing')
        const posted = await host.rooms.postPerson(team.id, `@${sessionIdOfSuperagent(owner)}\n${args.request}`,
          key('team-request', team.id, owner.id, args.request))
        return { team, message_id: posted.messageId }
      },
    }),
    tool({
      name: 'lead_team_set_owner',
      description: 'Change a group\'s owner. The new owner is already in the group. You do not join it.',
      schema: z.object({ team_id: MemberSchema, owner_id: MemberSchema }).strict(),
      execute: async args => ({ team_id: args.team_id, owner_id: engine.setTeamOwner(args.team_id, args.owner_id).leadId }),
    }),
    tool({
      name: 'lead_team_dissolve',
      description: 'Dissolve a group when the person is done with that matter. A finished round is not a reason. The all-hands group cannot be dissolved.',
      schema: z.object({ team_id: MemberSchema, summary: z.string().trim().min(1).max(4000) }).strict(),
      execute: async args => {
        const team = engine.dissolveTeam(args.team_id, args.summary)
        return { team_id: team.id, closed: team.closed }
      },
    }),
    tool({
      name: 'lead_team_read',
      description: 'Read a team\'s organization metadata, including its durable roomId. Conversation history and task state belong to room_* and task_*.',
      schema: z.object({ team_id: MemberSchema }).strict(),
      execute: async args => {
        const team = engine.team(args.team_id)
        return team ? { team } : { error: 'Unknown team' }
      },
    }),
  ]
}

/**
 * A group's owner keeps organization tools only. Room conversation uses inherited `room_post`, `room_history` and
 * `room_members`; task execution uses inherited `task_*`. A non-PM has no plugin-owned team tools.
 */
export function superagentTools(host: SuperagentToolsHost): Tool[] {
  const { engine, superagent } = host
  if (superagentLayerOf(superagent) !== 'pm') return []
  return [
    tool({
      name: 'superagent_team_add_member',
      description: 'As this group\'s owner, add a business superagent. Not the all-hands group, whose membership follows hiring.',
      schema: z.object({ team_id: MemberSchema, member_id: MemberSchema }).strict(),
      execute: async args => {
        const team = await host.rooms.sync(engine.addTeamMember(args.team_id, superagent.id, args.member_id))
        return { team_id: args.team_id, member_ids: team.memberIds, room_id: team.roomId }
      },
    }),
    tool({
      name: 'superagent_team_spawn_subagent',
      description: 'As this group\'s owner, spawn a new specialist subagent and add it directly to this group. Dynamically spawned subagents cannot spawn further subagents. Its directory names the project it is responsible for; its Session works in `<project-root>/.1agents/roles/<id>`, or `<stateDir>/.1agents/roles/<id>` when no project is bound.',
      schema: z.object({
        team_id: MemberSchema,
        id: MemberSchema,
        name: z.string().trim().min(1).max(160),
        layer: LayerSchema.optional(),
        level: LevelSchema.optional(),
        session_capabilities: SessionCapabilitiesSchema.optional(),
        persona: PersonaSchema.optional(),
        capabilities: z.array(CapabilitySchema).max(16).optional(),
        skills: z.array(SkillSchema).max(16).optional(),
        directory: DirectorySchema,
        repository: RepoSchema.optional(),
        feishu_cli: z.string().trim().min(1).max(1000).optional(),
      }).strict(),
      execute: async args => {
        const { superagent: created, team: updated } = engine.spawnTeamSubagent(args.team_id, superagent.id, {
          id: args.id,
          name: args.name,
          ...args.layer !== undefined ? { layer: args.layer } : {},
          ...args.level !== undefined ? { level: args.level } : {},
          ...args.session_capabilities ? { sessionCapabilities: args.session_capabilities } : {},
          ...args.persona ? { persona: args.persona } : {},
          ...args.capabilities ? { capabilities: args.capabilities } : {},
          ...args.skills ? { skills: args.skills } : {},
          ...args.directory ? { directory: args.directory } : {},
          ...args.repository ? { repository: args.repository } : {},
          ...args.feishu_cli ? { feishuCli: args.feishu_cli } : {},
        })
        await host.ensureSuperagentSession?.(created)
        const team = await host.rooms.sync(updated)
        return { team_id: team.id, superagent: created, member_ids: team.memberIds, room_id: team.roomId }
      },
    }),
    tool({
      name: 'superagent_team_remove_member',
      description: 'As this group\'s owner, remove a member other than yourself. You cannot dissolve the group by leaving it.',
      schema: z.object({ team_id: MemberSchema, member_id: MemberSchema }).strict(),
      execute: async args => {
        // Upstream membership is removed before the local roster, so a Workbench failure can be retried.
        const team = await host.rooms.removeMember(args.team_id, superagent.id, args.member_id)
        return { team_id: args.team_id, member_ids: team.memberIds, room_id: team.roomId }
      },
    }),
    // Disabled by default (`allowGroupCreation !== true`): group creation stays reserved to Bob until explicitly enabled.
    ...host.allowGroupCreation ? [tool({
      name: 'superagent_team_create_group',
      description: 'Create a business discussion group with yourself as owner. Set include_humans=false for a specialist-only group that humans observe read-only.',
      schema: z.object({
        id: MemberSchema,
        name: TeamNameSchema,
        member_ids: z.array(MemberSchema).min(1).max(16),
        include_humans: z.boolean().optional().describe('Include human members in the group (default true). Set false for a specialist-only observer group.'),
      }).strict(),
      execute: async args => {
        const members = args.member_ids.includes(superagent.id) ? args.member_ids : [superagent.id, ...args.member_ids]
        const created = engine.addTeam({
          id: args.id,
          name: args.name,
          kind: 'group',
          memberIds: members,
          leadId: superagent.id,
          ...args.include_humans === false ? { observerOnly: true as const } : {},
          createdAt: '',
        })
        const team = await host.rooms.sync(created)
        return { team }
      },
    })] : [],
  // Alice is the business root. Hiring and role creation belong to Bob, so she never receives the spawn tool.
  ].filter(item => superagent.id !== ALICE_ID || item.name !== 'superagent_team_spawn_subagent')
}
