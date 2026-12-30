/** Organization tools: Bob manages the roster and rooms; a group's owner manages only its membership. */
import { existsSync, mkdirSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { ALL_HANDS_ID, ROLE_TOOL_PRESETS, SUPERAGENT_HOST_PATTERN, UserError, WorkspaceBindingError, assertUniqueWorkspacePm,
  checkedCapabilityProjectRoot, checkedParentSessionId, checkedSessionCapabilities, checkedSuperagentHost,
  checkedSuperagentId, checkedSuperagentLevel, checkedWorkspaceId, isExternalAcpPreset, isRootSuperagent, key,
  newSuperagentId, sessionIdOfSuperagent, sessionWorkingDirectory, superagentActive, superagentLayerOf,
  superagentResident, superagentSessionCapabilities, type EngineForLead, type EngineForSpecialist,
  type SessionCapabilities, type Superagent } from '../../core/index.ts'
import type { PromoteRequest, PromoteResult } from '../promote.ts'
import { PromoteError } from '../promote.ts'
import type { RoomManager } from '../rooms.ts'
import { ROTATE_HANDOFF_MODES, RotateSessionError, type RotateSessionRequest, type RotateSessionResult } from '../session-rotate.ts'
import { ShellError, cleanupOrphanSession, normalizeShellErrorStatus, validatePresetAndModel,
  type BindSessionOptions, type ReleaseSession } from '../session-shell.ts'
import type { EnsureSessionOptions } from '../sessions.ts'
import type { Store } from '../store.ts'
import { WorkbenchHttpError, WorkbenchUnavailableError } from '../workbench-client.ts'
import { resolveWorkspaceUpdate, type WorkspaceBinding } from '../workspaces.ts'
import { superagentWorkspaceFileTools, superagentWorkspaceReadAllowed } from './files.ts'
import { tool, type Tool } from './tool.ts'

/** The lead's organization tools read local metadata and provision the Workbench room behind each team. */
export interface LeadTeamToolsHost {
  readonly engine: EngineForLead
  readonly store: Pick<Store, 'team'>
  readonly rooms: Pick<RoomManager, 'ensure' | 'postPerson'>
  /** The superagent identity of the main Session, which is the team's lead. */
  readonly leadId: string
  /** Optional deployment state directory used to compute role directories before minting new Sessions. */
  readonly stateDir?: string
  /** Whether `ONEAGENTS_SUPERAGENT_TOKEN` is configured (fails closed `403` for external ACP presets when `false`). */
  readonly hasSuperAgentToken?: boolean
  /** Mint a native DSH `session-<uuid>` when hiring a new resident superagent. */
  createNativeSession?(cwd: string | undefined, title: string, options?: EnsureSessionOptions): Promise<string | undefined>
  /** Bind a newly minted Session and declare its frozen capability stamp before roster commit. */
  bindSession?(sessionId: string, capabilities: SessionCapabilities, options?: BindSessionOptions): Promise<void>
  /** Provision a specialist's workspace brief and DSH Session so it is immediately ready to open and receive messages. */
  ensureSuperagentSession?(superagent: Superagent): Promise<void>
  /** Promote an ordinary DSH Session into a new or existing resident superagent via memory inheritance. */
  promote?(request: PromoteRequest): Promise<PromoteResult>
  /** Rotate an active resident superagent onto a fresh Session shell (changing preset/model or starting a new shift). */
  rotateSession?(superagentId: string, request: Omit<RotateSessionRequest, 'superagentId'>): Promise<RotateSessionResult>
  /** Release a live Session when a role is demoted or rolled back. */
  releaseSession?: ReleaseSession
  /** Archive a newly minted orphan Session if hiring fails before persistence. */
  archiveSession?(sessionId: string): Promise<boolean>
  /** Refresh a live Session's inherited tool mask immediately after policy/layer changes. */
  refreshRestrictionsFor?(sessionId: string): void
  /** Resolve `{ workspaceId, directory }` against local `ctx.workspaceRegistry`. */
  resolveWorkspaceBinding?(input: { workspaceId?: string; directory?: string }): WorkspaceBinding
}
/** A specialist's own tools manage organization metadata only; conversation and task traffic stays inherited from 1ACP. */
export interface SuperagentToolsHost {
  readonly engine: EngineForSpecialist
  readonly rooms: Pick<RoomManager, 'sync' | 'removeMember'>
  readonly superagent: Superagent
  /** Optional deployment state directory used to compute role directories before minting new Sessions. */
  readonly stateDir?: string
  /** Mint a native DSH `session-<uuid>` when dynamically spawning a subagent. */
  createNativeSession?(cwd: string | undefined, title: string): Promise<string | undefined>
  /** Provision a dynamically spawned subagent's workspace brief and DSH Session so it is immediately ready. */
  ensureSuperagentSession?(superagent: Superagent): Promise<void>
  /** Release a newly minted Session if spawning fails before persistence. */
  releaseSession?: ReleaseSession
  /** Archive a newly minted orphan Session if spawning fails before persistence. */
  archiveSession?(sessionId: string): Promise<boolean>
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
const WorkspaceIdSchema = z.string().trim().min(1).max(200)
const SuperagentHostSchema = z.string().trim().regex(SUPERAGENT_HOST_PATTERN, 'host must match host:<remote> (e.g. host:macbook)')
export const AgentPresetSchema = z.string().trim().min(1).max(200)
export const SuperagentModelSchema = z.object({
  provider: z.string().trim().min(1).max(200),
  model: z.string().trim().min(1).max(200),
  reasoningEffort: z.string().trim().min(1).max(80).optional(),
}).strict()
const RepoSchema = z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/)
const PersonaSchema = z.string().trim().min(1).max(4000)
const SkillSchema = z.string().trim().min(1).max(80)
const LayerSchema = z.enum(['pm', 'specialist'])
const LevelSchema = z.number().int().positive()
const RoleKindSchema = z.enum(['pm', 'architect', 'product', 'uiux', 'developer', 'deployer', 'tester', 'companion', 'custom'])
const ToolPolicySchema = z.object({
  filesystem: z.enum(['none', 'read', 'read-write']),
  shell: z.boolean(),
  web: z.boolean(),
  dispatch: z.boolean(),
  packs: z.array(z.string().trim().min(1).max(120)).max(32).optional(),
  specificTools: z.array(z.string().trim().min(1).max(120)).max(32).optional(),
  deniedTools: z.array(z.string().trim().min(1).max(120)).max(32).optional(),
  writeFenceToWorkspace: z.boolean().optional(),
}).strict()
const TriggerRuleSchema = z.object({
  id: z.string().trim().min(1).max(120),
  enabled: z.boolean(),
  event: z.enum(['task.dispatch_requested', 'task.completed', 'task.failed', 'approval.decided', 'review.completed', 'schedule.cron', 'manual']),
  action: z.enum(['assist_dispatch', 'distill_skill', 'distill_rule', 'custom']),
  scope: z.enum(['parent', 'workspace', 'all']).optional(),
  cooldownMs: z.number().int().nonnegative().max(86_400_000).optional(),
  cron: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(2000).optional(),
}).strict()
const ToolPolicyInputSchema = z.record(z.string(), z.unknown())
const TriggersInputSchema = z.array(z.record(z.string(), z.unknown())).max(32)
const SessionCapabilitiesSchema = z.object({
  pm: z.boolean(),
  resident: z.boolean(),
  homeCwd: z.string().trim().min(1).max(4096).refine(isAbsolute, 'homeCwd must be an absolute path'),
  roleKind: z.enum(['alice', 'bob', 'pm', 'specialist']).optional(),
  roleId: z.string().trim().min(1).max(128).optional(),
}).strict()
const PROMOTE_CREATE_ONLY_FIELDS = [
  'name', 'layer', 'level', 'role_kind', 'tool_policy', 'parent_session_id', 'triggers', 'join_all_hands',
  'session_capabilities', 'capabilities', 'persona', 'skills', 'repository', 'feishu_cli', 'acp_role_id',
  'companion_role_id', 'agent_preset', 'model',
] as const

/**
 * Bob's tools. He hires business superagents, creates a room-backed group, names its owner, posts the person's request to
 * that owner, and dissolves a group. He is not a room member, so he does not join the conversation.
 */
export function leadTeamTools(host: LeadTeamToolsHost): Tool[] {
  const { engine, leadId } = host
  return [
    tool({
      name: 'lead_team_create_superagent',
      description: 'Hire a business superagent (ID auto-generated; never ask for id). Read orchestrator_read workspaces first for workspace_id and presets for agent_preset (model is native-DSH only). PMs never edit files or run commands; they use capability packs. Joins all-hands unless join_all_hands=false. Never hire Alice.',
      schema: z.object({ name: z.string().trim().min(1).max(160),
        layer: LayerSchema.optional(), level: LevelSchema.optional(), role_kind: RoleKindSchema.optional(),
        tool_policy: ToolPolicyInputSchema.optional(), parent_session_id: MemberSchema.optional(),
        triggers: TriggersInputSchema.optional(), join_all_hands: z.boolean().optional(),
        session_capabilities: SessionCapabilitiesSchema.optional(),
        capabilities: z.array(CapabilitySchema).max(16).optional(), persona: PersonaSchema.optional(),
        skills: z.array(SkillSchema).max(16).optional(),
        workspace_id: WorkspaceIdSchema.optional()
          .describe('Local DSH workspace ID from orchestrator_read workspaces; binds its directory.'),
        host: SuperagentHostSchema.optional()
          .describe('Reserved 1ACP host:<remote> slot; omit for local host.'),
        directory: DirectorySchema,
        repository: RepoSchema.optional(), feishu_cli: z.string().trim().max(1000).optional(),
        acp_role_id: MemberSchema.optional(), companion_role_id: MemberSchema.optional(),
        agent_preset: AgentPresetSchema.optional().describe('Selectable preset from orchestrator_read presets.'),
        model: SuperagentModelSchema.optional().describe('Native DSH model only; refused for external ACP presets.') }).strict(),
      execute: async args => {
        const toolPolicy = args.tool_policy !== undefined ? ToolPolicySchema.parse(args.tool_policy) : undefined
        const triggers = args.triggers !== undefined ? z.array(TriggerRuleSchema).max(32).parse(args.triggers) : undefined
        const { targetPreset, model } = validatePresetAndModel(args.agent_preset, args.model)
        if (isExternalAcpPreset(targetPreset) && host.hasSuperAgentToken === false) {
          throw new ShellError(
            403,
            'Creating a superagent with an external ACP preset requires ONEAGENTS_SUPERAGENT_TOKEN',
            'superagent_capability_auth_required',
          )
        }
        const resolvedWorkspace = host.resolveWorkspaceBinding
          ? host.resolveWorkspaceBinding({
            ...args.workspace_id ? { workspaceId: args.workspace_id } : {},
            ...args.directory ? { directory: args.directory } : {},
          })
          : args.workspace_id
            ? (() => { throw new WorkspaceBindingError(`Unknown local DSH workspace: ${args.workspace_id}`, 400) })()
            : { ...args.directory ? { directory: args.directory } : {} }
        const resolvedId = checkedSuperagentId(newSuperagentId())
        const existingList = host.store.team.superagents.list()
        const layer = args.layer ?? 'pm'
        const level = checkedSuperagentLevel(args.level ?? 1, false)
        const explicitCapabilities = args.session_capabilities === undefined
          ? undefined
          : checkedSessionCapabilities(args.session_capabilities, layer)
        checkedCapabilityProjectRoot(resolvedWorkspace.directory, explicitCapabilities)
        if (args.parent_session_id !== undefined) {
          checkedParentSessionId(args.parent_session_id, resolvedId, existingList, { id: resolvedId, role: 'specialist' })
        }
        if (resolvedWorkspace.workspaceId !== undefined) {
          checkedWorkspaceId(resolvedWorkspace.workspaceId)
        }
        if (args.host !== undefined) {
          checkedSuperagentHost(args.host)
        }
        const draftSuperagent: Superagent = {
          id: resolvedId,
          name: args.name,
          role: 'specialist',
          resident: true,
          layer,
          level,
          createdAt: '',
          ...resolvedWorkspace.directory ? { directory: resolvedWorkspace.directory } : {},
          ...explicitCapabilities ? { sessionCapabilities: explicitCapabilities } : {},
        }
        assertUniqueWorkspacePm(draftSuperagent, existingList)
        const roleDir = host.stateDir
          ? sessionWorkingDirectory(draftSuperagent, host.stateDir, existsSync)
          : resolvedWorkspace.directory
        const capabilitiesHomeFallback = host.stateDir ?? explicitCapabilities?.homeCwd
        const capabilities = capabilitiesHomeFallback
          ? superagentSessionCapabilities(draftSuperagent, capabilitiesHomeFallback)
          : undefined
        if (roleDir && isAbsolute(roleDir) && !existsSync(roleDir)) mkdirSync(roleDir, { recursive: true })
        const nativeSessionId = host.createNativeSession
          ? await host.createNativeSession(roleDir, args.name, {
              agentPreset: targetPreset,
              ...(model ? { model } : {}),
            })
          : undefined
        if (nativeSessionId && host.bindSession && capabilities) {
          const allowMissingToken = !isExternalAcpPreset(targetPreset)
          try {
            if (allowMissingToken && host.hasSuperAgentToken === false) {
              await host.bindSession(nativeSessionId, capabilities, { allowMissingToken: true })
            } else {
              await host.bindSession(nativeSessionId, capabilities)
            }
          } catch (error) {
            await cleanupOrphanSession(
              { releaseSession: host.releaseSession, archiveSession: host.archiveSession },
              nativeSessionId,
              undefined,
              'orphan created',
            )
            if (error instanceof ShellError) throw error
            if (error instanceof WorkbenchHttpError) {
              throw new ShellError(normalizeShellErrorStatus(error.status), error.message, error.code)
            }
            if (error instanceof WorkbenchUnavailableError) {
              throw new ShellError(502, error.message, 'WORKBENCH_UNAVAILABLE')
            }
            throw error
          }
        }
        let superagent: Superagent
        try {
          superagent = engine.addSuperagent({ id: resolvedId,
            ...nativeSessionId ? { sessionId: nativeSessionId } : {},
            ...(args.agent_preset !== undefined ? { agentPreset: targetPreset } : {}),
            resident: true,
            name: args.name, role: 'specialist',
            ...args.layer !== undefined ? { layer: args.layer } : {}, ...args.level !== undefined ? { level: args.level } : {},
            ...args.role_kind !== undefined ? { roleKind: args.role_kind } : {},
            ...toolPolicy !== undefined ? { toolPolicy } : {},
            ...args.parent_session_id !== undefined ? { parentSessionId: args.parent_session_id } : {},
            ...triggers !== undefined ? { triggers } : {},
            ...args.join_all_hands !== undefined ? { joinAllHands: args.join_all_hands } : {},
            ...explicitCapabilities && capabilities ? { sessionCapabilities: capabilities } : {},
            ...args.capabilities ? { capabilities: args.capabilities } : {},
            ...args.persona ? { persona: args.persona } : {}, ...args.skills ? { skills: args.skills } : {},
            ...resolvedWorkspace.directory ? { directory: resolvedWorkspace.directory } : {},
            ...resolvedWorkspace.workspaceId ? { workspaceId: resolvedWorkspace.workspaceId } : {},
            ...args.host ? { host: args.host } : {},
            ...args.repository ? { repository: args.repository } : {},
            ...args.feishu_cli ? { feishuCli: args.feishu_cli } : {},
            ...args.acp_role_id ? { acpRoleId: args.acp_role_id } : {}, ...args.companion_role_id ? { companionRoleId: args.companion_role_id } : {},
            createdAt: '' })
        } catch (error) {
          await cleanupOrphanSession(
            { releaseSession: host.releaseSession, archiveSession: host.archiveSession },
            nativeSessionId,
            undefined,
            'orphan created',
          )
          throw error
        }
        await host.ensureSuperagentSession?.(superagent)
        const allHands = engine.team(ALL_HANDS_ID)
        return { superagent, ...allHands ? { all_hands: { id: allHands.id, name: allHands.name, lead_id: allHands.leadId } } : {} }
      },
    }),
    tool({
      name: 'lead_team_promote_session',
      description: 'Promote an ordinary DSH Session (from orchestrator_read sessions) into a new resident superagent (ID auto-generated) or merge its memory into target_superagent_id, archiving the source Session.',
      schema: z.object({
        source_session_id: z.string().trim().min(1).max(400),
        target_superagent_id: MemberSchema.optional().describe('Merge into an existing superagent; omit when creating a new one.'),
        name: z.string().trim().min(1).max(160).optional(),
        layer: LayerSchema.optional(),
        level: LevelSchema.optional(),
        role_kind: RoleKindSchema.optional(),
        tool_policy: ToolPolicyInputSchema.optional(),
        parent_session_id: MemberSchema.optional(),
        triggers: TriggersInputSchema.optional(),
        join_all_hands: z.boolean().optional(),
        session_capabilities: SessionCapabilitiesSchema.optional(),
        capabilities: z.array(CapabilitySchema).max(16).optional(),
        persona: PersonaSchema.optional(),
        skills: z.array(SkillSchema).max(16).optional(),
        workspace_id: WorkspaceIdSchema.optional(),
        host: SuperagentHostSchema.optional(),
        directory: DirectorySchema,
        repository: RepoSchema.optional(),
        feishu_cli: z.string().trim().max(1000).optional(),
        acp_role_id: MemberSchema.optional(),
        companion_role_id: MemberSchema.optional(),
        agent_preset: AgentPresetSchema.optional(),
        model: SuperagentModelSchema.optional(),
      }).strict(),
      execute: async args => {
        if (!host.promote) throw new PromoteError(501, 'This deployment cannot promote a Session', 'PROMOTE_UNSUPPORTED')
        if (args.target_superagent_id) {
          const conflicting = PROMOTE_CREATE_ONLY_FIELDS.filter(field => args[field] !== undefined)
          if (conflicting.length > 0) {
            throw new PromoteError(
              400,
              `Cannot pass create-only field(s) (${conflicting.join(', ')}) with target_superagent_id; merge accepts only source_session_id, target_superagent_id, workspace_id, directory, and host. Use lead_team_update_superagent to update role attributes.`,
              'PROMOTE_MERGE_FIELD_CONFLICT',
            )
          }
        }
        if (!args.target_superagent_id && !args.name) {
          throw new PromoteError(400, 'Promotion requires either target_superagent_id or name for a new superagent')
        }
        const toolPolicy = args.tool_policy !== undefined ? ToolPolicySchema.parse(args.tool_policy) : undefined
        const triggers = args.triggers !== undefined ? z.array(TriggerRuleSchema).max(32).parse(args.triggers) : undefined
        return await host.promote({
          sourceSessionId: args.source_session_id,
          mode: 'inherit',
          ...args.target_superagent_id ? { targetSuperagentId: args.target_superagent_id } : {
            newSuperagent: {
              name: args.name!,
              ...args.layer !== undefined ? { layer: args.layer } : {},
              ...args.level !== undefined ? { level: args.level } : {},
              ...args.role_kind !== undefined ? { roleKind: args.role_kind } : {},
              ...toolPolicy !== undefined ? { toolPolicy } : {},
              ...args.parent_session_id !== undefined ? { parentSessionId: args.parent_session_id } : {},
              ...triggers !== undefined ? { triggers } : {},
              ...args.join_all_hands !== undefined ? { joinAllHands: args.join_all_hands } : {},
              ...args.session_capabilities ? { sessionCapabilities: args.session_capabilities } : {},
              ...args.capabilities ? { capabilities: args.capabilities } : {},
              ...args.persona ? { persona: args.persona } : {},
              ...args.skills ? { skills: args.skills } : {},
              ...args.repository ? { repository: args.repository } : {},
              ...args.feishu_cli ? { feishuCli: args.feishu_cli } : {},
              ...args.acp_role_id ? { acpRoleId: args.acp_role_id } : {},
              ...args.companion_role_id ? { companionRoleId: args.companion_role_id } : {},
              ...args.agent_preset !== undefined ? { agentPreset: args.agent_preset } : {},
              ...args.model !== undefined ? { model: args.model } : {},
            },
          },
          ...args.directory ? { directory: args.directory } : {},
          ...args.workspace_id ? { workspaceId: args.workspace_id } : {},
          ...args.host ? { host: args.host } : {},
        })
      },
    }),
    tool({
      name: 'lead_team_rotate_session',
      description: 'Rotate an active resident onto a fresh Session shell (change agent_preset/model or new shift), keeping its ID; handoff_mode controls summary/in-flight work carryover.',
      schema: z.object({
        superagent_id: MemberSchema.describe('Superagent id, legacyId, or current sessionId.'),
        agent_preset: AgentPresetSchema.optional().describe('Target preset from orchestrator_read presets; defaults to current preset.'),
        model: SuperagentModelSchema.optional().describe('Native DSH model only; refused for external ACP presets.'),
        reason: z.string().trim().min(1).max(500).optional(),
        client_request_id: z.string().trim().min(1).max(200).optional(),
        handoff_mode: z.enum(ROTATE_HANDOFF_MODES).optional().describe('Context carryover: summary (default, ~8k handoff), work-only (drop old chat, keep 1ACP todos/work), or none (blank shell, 1ACP state still migrated).'),
      }).strict(),
      execute: async args => {
        if (!host.rotateSession) {
          throw new RotateSessionError(501, 'This deployment cannot rotate a superagent Session', 'ROTATE_UNSUPPORTED')
        }
        return await host.rotateSession(args.superagent_id, {
          ...args.agent_preset !== undefined ? { agentPreset: args.agent_preset } : {},
          ...args.model !== undefined ? { model: args.model } : {},
          ...args.reason !== undefined ? { reason: args.reason } : {},
          ...args.client_request_id !== undefined ? { clientRequestId: args.client_request_id } : {},
          ...args.handoff_mode !== undefined ? { handoffMode: args.handoff_mode } : {},
        })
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
      description: 'Update a superagent (omitted fields kept; null clears optional fields).',
      schema: z.object({ id: MemberSchema, name: z.string().trim().min(1).max(160).optional(),
        resident: z.boolean().optional(),
        layer: LayerSchema.optional(), level: LevelSchema.optional(), role_kind: RoleKindSchema.nullable().optional(),
        tool_policy: ToolPolicyInputSchema.nullable().optional(), parent_session_id: MemberSchema.nullable().optional(),
        triggers: TriggersInputSchema.nullable().optional(), join_all_hands: z.boolean().optional(),
        session_capabilities: SessionCapabilitiesSchema.nullable().optional(),
        capabilities: z.array(CapabilitySchema).max(16).nullable().optional(), persona: PersonaSchema.nullable().optional(),
        skills: z.array(SkillSchema).max(16).nullable().optional(),
        workspace_id: WorkspaceIdSchema.nullable().optional().describe('Local DSH workspace ID, or null to clear.'),
        host: SuperagentHostSchema.nullable().optional().describe('Reserved 1ACP host:<remote> slot, or null for local.'),
        directory: z.string().trim().min(1).max(1000).nullable().optional(),
        repository: RepoSchema.nullable().optional(), feishu_cli: z.string().trim().max(1000).nullable().optional(),
        acp_role_id: MemberSchema.nullable().optional(), companion_role_id: MemberSchema.nullable().optional(),
        disabled: z.boolean().optional() }).strict(),
      execute: async args => {
        const target = host.store.team.superagents.get(args.id)
          ?? host.store.team.superagents.list().find(member => member.legacyId === args.id)
        const targetId = target?.id ?? args.id
        const toolPolicy = args.tool_policy === undefined ? undefined
          : args.tool_policy === null ? null : ToolPolicySchema.parse(args.tool_policy)
        const triggers = args.triggers === undefined ? undefined
          : args.triggers === null ? null : z.array(TriggerRuleSchema).max(32).parse(args.triggers)
        const resolveBinding = (input: { workspaceId?: string; directory?: string }): WorkspaceBinding => host.resolveWorkspaceBinding
          ? host.resolveWorkspaceBinding(input)
          : input.workspaceId
            ? (() => { throw new WorkspaceBindingError(`Unknown local DSH workspace: ${input.workspaceId}`, 400) })()
            : { ...input.directory ? { directory: input.directory } : {} }
        const workspaceChange = resolveWorkspaceUpdate(resolveBinding, {
          ...args.workspace_id !== undefined ? { workspaceId: args.workspace_id } : {},
          ...args.directory !== undefined ? { directory: args.directory } : {},
        }, target)
        const superagent = engine.updateSuperagent(targetId, { ...args.name !== undefined ? { name: args.name } : {},
          ...args.resident !== undefined ? { resident: args.resident } : {},
          ...args.layer !== undefined ? { layer: args.layer } : {}, ...args.level !== undefined ? { level: args.level } : {},
          ...args.role_kind !== undefined ? { roleKind: args.role_kind } : {},
          ...toolPolicy !== undefined ? { toolPolicy } : {},
          ...args.parent_session_id !== undefined ? { parentSessionId: args.parent_session_id } : {},
          ...triggers !== undefined ? { triggers } : {},
          ...args.join_all_hands !== undefined ? { joinAllHands: args.join_all_hands } : {},
          ...args.session_capabilities !== undefined ? { sessionCapabilities: args.session_capabilities } : {},
          ...args.capabilities !== undefined ? { capabilities: args.capabilities } : {},
          ...args.persona !== undefined ? { persona: args.persona } : {},
          ...args.skills !== undefined ? { skills: args.skills } : {},
          ...workspaceChange.directory !== undefined ? { directory: workspaceChange.directory } : {},
          ...workspaceChange.workspaceId !== undefined ? { workspaceId: workspaceChange.workspaceId } : {},
          ...args.host !== undefined ? { host: args.host } : {},
          ...args.repository !== undefined ? { repository: args.repository || null } : {},
          ...args.feishu_cli !== undefined ? { feishuCli: args.feishu_cli || null } : {},
          ...args.acp_role_id !== undefined ? { acpRoleId: args.acp_role_id } : {},
          ...args.companion_role_id !== undefined ? { companionRoleId: args.companion_role_id } : {},
          ...args.disabled === undefined ? {} : { disabled: args.disabled ? { at: new Date().toISOString(), by: leadId } : null } })
        const sid = superagent.role === 'human' ? undefined : sessionIdOfSuperagent(superagent)
        if (args.resident === false && sid) {
          host.releaseSession?.(sid)
        } else if (superagentActive(superagent) && superagentResident(superagent)) {
          if (sid) host.refreshRestrictionsFor?.(sid)
          await host.ensureSuperagentSession?.(superagent)
        }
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
  const presetDenied = superagentLayerOf(superagent) === 'pm'
    ? []
    : (ROLE_TOOL_PRESETS[superagent.roleKind ?? 'custom'].deniedTools ?? [])
  const denied = new Set(
    [...presetDenied, ...(superagent.toolPolicy?.deniedTools ?? [])]
      .map(name => name.trim())
      .filter(Boolean),
  )
  const workspaceTools = superagentWorkspaceReadAllowed(superagent)
    ? superagentWorkspaceFileTools({ superagent, ...host.stateDir ? { stateDir: host.stateDir } : {} })
      .filter(item => !denied.has(item.name))
    : []
  if (superagentLayerOf(superagent) !== 'pm') return workspaceTools
  const teamTools = [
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
        id: MemberSchema.optional(),
        name: z.string().trim().min(1).max(160),
        layer: LayerSchema.optional(),
        level: LevelSchema.optional(),
        role_kind: RoleKindSchema.optional(),
        tool_policy: ToolPolicyInputSchema.optional(),
        parent_session_id: MemberSchema.optional(),
        triggers: TriggersInputSchema.optional(),
        join_all_hands: z.boolean().optional(),
        session_capabilities: SessionCapabilitiesSchema.optional(),
        persona: PersonaSchema.optional(),
        capabilities: z.array(CapabilitySchema).max(16).optional(),
        skills: z.array(SkillSchema).max(16).optional(),
        directory: DirectorySchema,
        repository: RepoSchema.optional(),
        feishu_cli: z.string().trim().min(1).max(1000).optional(),
      }).strict(),
      execute: async args => {
        const toolPolicy = args.tool_policy !== undefined ? ToolPolicySchema.parse(args.tool_policy) : undefined
        const triggers = args.triggers !== undefined ? z.array(TriggerRuleSchema).max(32).parse(args.triggers) : undefined
        const resolvedId = args.id?.trim() || newSuperagentId()
        const draftSuperagent: Superagent = {
          id: resolvedId,
          name: args.name,
          role: 'specialist',
          resident: true,
          createdAt: '',
          ...args.layer !== undefined ? { layer: args.layer } : {},
          ...args.directory ? { directory: args.directory } : {},
          ...args.session_capabilities ? { sessionCapabilities: args.session_capabilities } : {},
        }
        const roleDir = host.stateDir
          ? sessionWorkingDirectory(draftSuperagent, host.stateDir, existsSync)
          : args.directory
        if (roleDir && isAbsolute(roleDir) && !existsSync(roleDir)) mkdirSync(roleDir, { recursive: true })
        const nativeSessionId = host.createNativeSession
          ? await host.createNativeSession(roleDir, args.name)
          : undefined
        let result: { superagent: Superagent; team: ReturnType<EngineForSpecialist['addTeamMember']> }
        try {
          result = engine.spawnTeamSubagent(args.team_id, superagent.id, {
            id: resolvedId,
            ...nativeSessionId ? { sessionId: nativeSessionId } : {},
            resident: true,
            name: args.name,
            ...args.layer !== undefined ? { layer: args.layer } : {},
            ...args.level !== undefined ? { level: args.level } : {},
            ...args.role_kind !== undefined ? { roleKind: args.role_kind } : {},
            ...toolPolicy !== undefined ? { toolPolicy } : {},
            ...args.parent_session_id !== undefined ? { parentSessionId: args.parent_session_id } : {},
            ...triggers !== undefined ? { triggers } : {},
            ...args.join_all_hands !== undefined ? { joinAllHands: args.join_all_hands } : {},
            ...args.session_capabilities ? { sessionCapabilities: args.session_capabilities } : {},
            ...args.persona ? { persona: args.persona } : {},
            ...args.capabilities ? { capabilities: args.capabilities } : {},
            ...args.skills ? { skills: args.skills } : {},
            ...args.directory ? { directory: args.directory } : {},
            ...args.repository ? { repository: args.repository } : {},
            ...args.feishu_cli ? { feishuCli: args.feishu_cli } : {},
          })
        } catch (error) {
          await cleanupOrphanSession(
            { releaseSession: host.releaseSession, archiveSession: host.archiveSession },
            nativeSessionId,
            undefined,
            'orphan spawned',
          )
          throw error
        }
        const { superagent: created, team: updated } = result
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
  ].filter(item => !isRootSuperagent(superagent) || item.name !== 'superagent_team_spawn_subagent')
  return [...teamTools, ...workspaceTools]
}
