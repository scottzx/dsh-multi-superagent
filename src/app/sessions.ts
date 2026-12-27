/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for the orchestrator, superagent, and companion DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId, UserMessage } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { Session, SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { PromptPresentation } from '@deepseek-ai/dsh-system-prompt'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { key, ROLE_TOOL_PRESETS, isExternalAcpPreset, isRootSuperagent, sessionIdOfSuperagent, sessionWorkingDirectory,
  superagentActive, superagentLayerOf, superagentResident, superagentSessionCapabilities,
  type ResidentToolPolicy, type SessionCapabilities, type Superagent, type SuperagentLayer } from '../core/index.ts'
import type { RoleModel } from '../policy.ts'
import { isLegacyCompanionSession } from './companion.ts'
import { canonicalWorkspacePath } from '../infra/workspace-path.ts'
import { findSuperagentBySession } from '../executor/superagent.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import { MissingToolRecovery, type RecoveryRole } from './missing-tool-recovery.ts'
import { PmAntiPollGuard } from './pm-anti-poll.ts'
import { PmReplyGuard, type KnownRoomRef } from './pm-reply-guard.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { companionSection, type PromptVersion, type Prompts } from './prompts.ts'
import { losslessJson } from '../infra/json.ts'
import type { Store } from './store.ts'
import { KV, type SessionForwardRule } from '../kv.ts'
import { PromoteError } from './promote.ts'
import { bobWritePathAllowed, residentWritePathAllowed } from './organization-paths.ts'
import { SUPERAGENT_WORKSPACE_READ_TOOLS } from './tools/files.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import type { DirectMessageRow } from './views/teams.ts'
import {
  DEFAULT_ONEAGENTS_TOOL_CATALOG,
  ONEAGENTS_TOOL_CATALOG_SERVICE,
  BOB_ALLOWED_TOOLS_BY_PACK,
  DELEGATION_WRITE_APPROVAL_TOOLS,
  OBSERVABILITY_ALLOWED_TOOLS,
  defaultPackIdsForRole,
  resolveBobCatalogTools,
  resolvePacks,
  sanitizeToolCatalog,
  type CapabilityPackRole,
  type OneAgentsToolCatalog,
  type OneAgentsToolCatalogService,
  type ToolCatalogSnapshot,
} from './tool-catalog.ts'

/** The organization file boundary lives in its own module; these stay exported here for the callers that used them. */
export { bobWritePathAllowed, residentWritePathAllowed } from './organization-paths.ts'

/**
 * The part of DSH's working-directory service this plugin uses: the directory a Session runs in, and a durable change of it.
 */
export interface WorkingDirectory {
  /** The Session's effective directory, read without filesystem I/O. */
  get(session: Session): string
  /** Change the Session's directory and commit it to its log. The directory must exist. */
  set(agent: Agent, path: string, signal?: AbortSignal): Promise<string>
}

/** Whether two paths name the same directory, even when one of them reaches the other through a symbolic link. */
const sameDirectory = (left: string, right: string): boolean => {
  if (left === right) return true
  try { return realpathSync(left) === realpathSync(right) } catch { return false }
}

/** Optional session creation overrides for agent preset and initial DSH model routing. */
export interface EnsureSessionOptions {
  agentPreset?: string
  model?: RoleModel | null
}

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  /** DSH's working-directory service, which owns the directory each Session runs in. */
  readonly workingDirectory: WorkingDirectory
  /** Deployment state directory, the fallback project root for a role with no explicit project. */
  readonly stateDir: string
  /** Alice's current Session, the business root that receives relays, notices and assessment cards. */
  businessSessionId(): string
  readonly store: Pick<Store, 'settings' | 'team' | 'get' | 'set' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Bind a resident Session in 1ACP's Workbench and declare its frozen Session capabilities. */
  bindSession?(sessionId: string, capabilities: SessionCapabilities): Promise<void>
  /** Tools to register on the main Session or on `superagent`'s specialist Session. */
  tools(agent: Agent, target: { superagent?: Superagent }): Tool[]
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section and tools.
 */
interface SessionBinding {
  disposers: (() => void)[]
  role: 'orchestrator' | 'superagent' | 'person'
  superagentId?: string
  /** The current inherited-tool mask, replaced when late coordinator tools arrive. */
  restriction?: () => void
  /** The inherited-tool names the applied mask allows, so an unchanged list is not restricted again. */
  allowedInherited?: readonly string[]
}

/**
 * The agent presets the main Session and the specialist Sessions are created with, which the bundle's patch defines.
 * `WORKER_PRESET` is kept only because `cordis.patch.yml` still declares it for historical Sessions.
 */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router', SUPERAGENT_PRESET = 'dsh-superagent-superagent',
  PERSON_PRESET = 'dsh-superagent-person'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/** What Bob is told if a tool outside organization work and bounded workspace reads is attempted. */
const BOB_ORGANIZATION_ONLY = 'Bob only builds the organization and consolidates role memory. Use the organization tools and bounded read/write/edit/glob/grep workspace access; dispatch and business execution belong to Alice and her PMs.'
/**
 * The two memory search tools inherited from the tdai-memory profile plugin. Memory is written per agent but readable
 * across every specialist's store. Bob keeps memory and Layer A only; Layer B belongs to Alice and business PMs.
 */
const MEMORY_TOOLS = ['tdai_memory_search', 'tdai_conversation_search']
const MEMORY_TOOL_SET = new Set<string>(MEMORY_TOOLS)
/**
 * Compatibility export for legacy tests. Internal runtime allow-lists and guards are driven by
 * business-semantic capability packs from `oneagentsToolCatalog` (`src/app/tool-catalog.ts`).
 * @deprecated Use `oneagentsToolCatalog` / `DEFAULT_ONEAGENTS_TOOL_CATALOG` capability packs instead.
 */
export const ONEAGENTS_LAYER_A_TOOLS = ['session_identity', 'session_bind', 'conversation_send', 'conversation_reply',
  'conversation_inbox', 'role_rules_get', 'room_create', 'room_members', 'room_post', 'room_history'] as const
/**
 * Compatibility export for legacy tests. Internal runtime allow-lists and guards are driven by
 * business-semantic capability packs from `oneagentsToolCatalog` (`src/app/tool-catalog.ts`).
 * @deprecated Use `oneagentsToolCatalog` / `DEFAULT_ONEAGENTS_TOOL_CATALOG` capability packs instead.
 */
export const ONEAGENTS_LAYER_B_TOOLS = ['task_dispatch', 'task_get', 'task_list', 'task_continue', 'task_cancel', 'task_review',
  'approval_list', 'approval_answer', 'target_list', 'exemplar_capture', 'telemetry_read', 'todo_list', 'todo_update'] as const
/** Local read-only filesystem tools granted to specialists with `filesystem: 'read' | 'read-write'`. */
export const READ_FS_TOOLS = ['read', 'read_image', 'glob', 'grep'] as const
/** Local write/edit filesystem tools granted to specialists with `filesystem: 'read-write'` (subject to workspace fence). */
export const WRITE_FS_TOOLS = ['write', 'edit', 'apply_patch'] as const
/** Local shell and terminal tools granted to specialists with `shell: true`. */
export const SHELL_TOOLS = ['bash', 'pwsh', 'jobs', 'pty', 'pty_panel'] as const
/** Web research tools granted to specialists with `web: true`. */
export const WEB_TOOLS = ['web_search', 'web_fetch'] as const
const READ_FS_TOOL_SET = new Set<string>(READ_FS_TOOLS)
const WORKSPACE_READ_TOOL_SET = new Set<string>(SUPERAGENT_WORKSPACE_READ_TOOLS)
const WRITE_FS_TOOL_SET = new Set<string>(WRITE_FS_TOOLS)
const SHELL_TOOL_SET = new Set<string>(SHELL_TOOLS)
const WEB_TOOL_SET = new Set<string>(WEB_TOOLS)
/** Bob's router file tools are the only preset execution tools he keeps; catalog inheritance is strictly `communication`. */
const BOB_WORKSPACE_TOOLS = ['read', 'write', 'edit', 'glob', 'grep'] as const
/** @deprecated Compatibility snapshot of Bob's default inherited tools; live sessions read `communication` from `oneagentsToolCatalog`. */
export const BOB_INHERITED_TOOLS = [...MEMORY_TOOLS, ...resolveBobCatalogTools(DEFAULT_ONEAGENTS_TOOL_CATALOG), ...BOB_WORKSPACE_TOOLS] as const
/** The plugin-owned business tools Alice may call in addition to her PM organization surface. */
const ALICE_BUSINESS_TOOL_SET = new Set<string>(['orchestrator_read', 'orchestrator_route', 'orchestrator_ticket_retry',
  'orchestrator_ticket_request_status', 'orchestrator_ticket_note', 'orchestrator_trigger_requeue', 'orchestrator_eval',
  'orchestrator_eval_read', 'orchestrator_eval_decide', 'orchestrator_reply', 'orchestrator_thread_unsubscribe'])
/** The plugin-owned organization tools a PM may call. Alice never receives the spawning/recruiting tool. */
const PM_GROUP_TOOLS = ['superagent_team_add_member', 'superagent_team_remove_member', 'superagent_team_spawn_subagent',
  'superagent_team_create_group'] as const
/** Bob's router preset exposes bounded filesystem tools for organization files, never a shell or research tools. */
const BOB_WORKSPACE_TOOL_SET = new Set<string>(BOB_WORKSPACE_TOOLS)
/** File-mutating workspace tools that Bob may invoke only inside organization directories. */
const BOB_WRITE_TOOLS = new Set<string>(['write', 'edit'])
const BOB_ORGANIZATION_PATH_ONLY = 'Bob may only write or edit organization files inside the deployment state directory or a .1agents/roles/ directory, never ordinary project source files.'
/** How many times one refresh may follow itself, so a tool set that keeps changing cannot spin forever. */
const MAX_REFRESH_ROUNDS = 5
/** DSH internal synthetic context message kinds injected into a Session inbox that must never be forwarded. */
const SYNTHETIC_FORWARD_SKIP_KINDS = new Set([
  'time-context',
  'agent-instructions',
  'working-directory',
  'runtime-context',
  'skill-catalog',
  'tdai-memory',
  'compaction',
])

/** Host prompt sections stripped from resident PM sessions so disabled local/orchestration guidance cannot mislead them. */
export const PM_STRIPPED_PROMPT_SECTIONS = [
  'deployment:persona-prefix',
  'tool:bash',
  'tool:pwsh',
  'tool:read',
  'tool:write',
  'tool:edit',
  'tool:apply_patch',
  'tool:glob',
  'tool:grep',
  'tool:jobs',
  'tool:pty',
  'tool:pty-panel',
  'tool:web_search',
  'tool:subagent',
  'tool:workflow',
  'tool:goal',
] as const

/** DSH native Timeline host tools retained for resident PM sessions when the host mounts `@deepseek-ai/dsh-timeline`. */
export const DSH_TIMELINE_HOST_TOOLS = ['timeline_tree', 'timeline_tasks', 'timeline_pull', 'timeline_read', 'timeline_reply'] as const

/** Host tools explicitly retained for resident PM sessions (url fetch, skill loader, host schedule CRUD, and native Timeline). */
export const PM_RETAINED_HOST_TOOLS = [
  'web_fetch',
  'skill',
  'schedule_create',
  'schedule_list',
  'schedule_view',
  'schedule_edit',
  ...DSH_TIMELINE_HOST_TOOLS,
] as const

/** Host prompt section name prefixes stripped from resident PM sessions. */
export const PM_STRIPPED_PROMPT_SECTION_PREFIXES = ['computer-use:'] as const

const PM_STRIPPED_PROMPT_SECTION_SET = new Set<string>(PM_STRIPPED_PROMPT_SECTIONS)

/** Whether `member` is currently a resident PM (excluding specialists and companions). */
function isResidentPm(member: Pick<Superagent, 'role' | 'resident' | 'layer' | 'roleKind'> | undefined): boolean {
  return Boolean(member && superagentResident(member) && superagentLayerOf(member) === 'pm' && member.roleKind !== 'companion')
}

/** Whether a host system-prompt section should be stripped for resident PM sessions. */
export function isPmStrippedPromptSection(name: string): boolean {
  if (PM_STRIPPED_PROMPT_SECTION_SET.has(name)) return true
  return PM_STRIPPED_PROMPT_SECTION_PREFIXES.some(prefix => name.startsWith(prefix))
}

/** Remove disallowed host sections from a resident PM's assembled prompt presentation while preserving plugin sections. */
export function filterPmPromptPresentation(assembly: PromptPresentation): PromptPresentation {
  if (!Array.isArray(assembly.sections)) return assembly
  const sections = assembly.sections.filter(section => !isPmStrippedPromptSection(section.name))
  if (sections.length === assembly.sections.length) return assembly
  return { ...assembly, sections }
}

/** Resolved tool surface for a resident superagent, shared by native DSH masks/guards and `/orchestrator/mcp`. */
export interface ResidentToolSurface {
  readonly layer: SuperagentLayer
  readonly policy: ResidentToolPolicy
  /** Expanded capability pack IDs active on this resident. */
  readonly packs: readonly string[]
  /** Skill ID pointers surfaced by the active capability packs (SSOT owned by dreammate-skill-manager). */
  readonly skillIds: readonly string[]
  /** Deduplicated inherited tool names in stable order for `tools.restrict({ allow })`. */
  readonly inherited: readonly string[]
  /** Full set of allowed tool names (inherited + plugin-owned tools for PM/Alice). */
  readonly allowed: ReadonlySet<string>
  /** Whether `WRITE_FS_TOOLS` are fenced to the resident's bound workspace/role directory. */
  readonly writeFenceToWorkspace: boolean
}

/** Deduplicate non-empty tool names while preserving order. */
function uniqueTools(names: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of names) {
    const name = raw.trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    result.push(name)
  }
  return result
}

/**
 * Resolve the effective tool surface for a resident superagent against `catalog`:
 * - `layer === 'pm'` strictly refuses local `fs`/`shell`/`web_search` tools; inherits `MEMORY_TOOLS` + explicitly
 *   retained host tools (`PM_RETAINED_HOST_TOOLS`: `web_fetch`, `skill`, `schedule_*`, `timeline_*` when the host mounts
 *   `@deepseek-ai/dsh-timeline`) + PM default and opted-in capability packs (minus `deniedTools`) + PM group tools
 *   (Alice adds business tools, without spawn).
 * - `layer === 'specialist'` merges `ROLE_TOOL_PRESETS[member.roleKind ?? 'custom']` with `member.toolPolicy` overrides on
 *   top of `MEMORY_TOOLS` + role default/opted-in packs (never granting `delegation` by default; `dispatch: true` adds
 *   `'delegation'`, transitively pulling `'planning'`), plus local fs/shell/web/specificTools minus `deniedTools`.
 */
export function resolveResidentToolSurface(
  member: Pick<Superagent, 'id' | 'role' | 'isRoot' | 'level' | 'legacyId' | 'layer' | 'roleKind' | 'toolPolicy'>,
  catalog: OneAgentsToolCatalog = DEFAULT_ONEAGENTS_TOOL_CATALOG,
): ResidentToolSurface {
  const layer = superagentLayerOf(member)
  if (layer === 'pm') {
    const root = isRootSuperagent(member)
    const seedPacks = uniqueTools([...defaultPackIdsForRole(catalog, 'pm'), ...(member.toolPolicy?.packs ?? [])])
    const resolved = resolvePacks(catalog, seedPacks)
    const deniedTools = uniqueTools(member.toolPolicy?.deniedTools ?? [])
    const denied = new Set(deniedTools)
    const inherited = uniqueTools([...MEMORY_TOOLS, ...PM_RETAINED_HOST_TOOLS, ...resolved.tools]).filter(name => !denied.has(name))
    const own = [
      ...(root
        ? [...PM_GROUP_TOOLS.filter(name => name !== 'superagent_team_spawn_subagent'), ...ALICE_BUSINESS_TOOL_SET]
        : [...PM_GROUP_TOOLS]),
      ...SUPERAGENT_WORKSPACE_READ_TOOLS.filter(name => !denied.has(name)),
    ]
    return {
      layer: 'pm',
      policy: {
        filesystem: 'none',
        shell: false,
        web: false,
        dispatch: true,
        ...resolved.packIds.length ? { packs: [...resolved.packIds] } : {},
        ...deniedTools.length ? { deniedTools } : {},
        writeFenceToWorkspace: true,
      },
      packs: resolved.packIds,
      skillIds: resolved.skillIds,
      inherited,
      allowed: new Set<string>([...inherited, ...own]),
      writeFenceToWorkspace: true,
    }
  }
  const roleKind = member.roleKind ?? 'custom'
  const preset = ROLE_TOOL_PRESETS[roleKind]
  const override = member.toolPolicy
  const filesystem = override?.filesystem ?? preset.filesystem
  const shell = override?.shell ?? preset.shell
  const web = override?.web ?? preset.web
  const dispatch = override?.dispatch ?? preset.dispatch
  const writeFenceToWorkspace = override?.writeFenceToWorkspace ?? preset.writeFenceToWorkspace ?? true
  const specificTools = uniqueTools([...(preset.specificTools ?? []), ...(override?.specificTools ?? [])])
  const deniedTools = uniqueTools([...(preset.deniedTools ?? []), ...(override?.deniedTools ?? [])])
  const denied = new Set(deniedTools)

  // Non-PM specialists NEVER inherit `delegation` by default; `dispatch: true` or explicit `packs` must opt in.
  const packRole: CapabilityPackRole = roleKind === 'companion' ? 'companion' : 'specialist'
  // Only the known role-default packs may enter `basePacks`: an untrusted catalog cannot inject an unknown `evil`
  // pack through `defaultFor: ['specialist' | 'companion' | 'all']`. Explicit preset/override packs remain opt-in.
  const allowedDefaultPacks = new Set<string>(roleKind === 'companion'
    ? ['communication', 'observability'] : ['communication', 'pm'])
  const basePacks = defaultPackIdsForRole(catalog, packRole).filter(id => allowedDefaultPacks.has(id))
  const explicitSeedPacks = uniqueTools([
    ...(preset.packs ?? []),
    ...(override?.packs ?? []),
    ...(dispatch ? ['delegation'] : []),
  ])
  const explicitResolved = resolvePacks(catalog, explicitSeedPacks)
  const seedPacks = uniqueTools([...basePacks, ...explicitSeedPacks])
  const resolved = resolvePacks(catalog, seedPacks)

  // A non-delegated specialist/companion must never inherit delegation write/approval tools, and untrusted
  // communication/pm/observability packs are confined to their canonical tool allowlists (no forged high-privilege names).
  // `delegationOptIn` includes transitively expanded requires edges (e.g. a custom opt-in pack `requires: ['delegation']`).
  const delegationOptIn = dispatch || explicitResolved.packIds.includes('delegation')
  let resolvedTools = resolved.tools
  if (!delegationOptIn) {
    const allowedNames = new Set<string>()
    for (const packId of resolved.packIds) {
      if (packId === 'communication' || packId === 'pm') {
        for (const name of BOB_ALLOWED_TOOLS_BY_PACK[packId]) allowedNames.add(name)
      } else if (packId === 'observability') {
        for (const name of OBSERVABILITY_ALLOWED_TOOLS) allowedNames.add(name)
      } else if (explicitResolved.packIds.includes(packId)) {
        const pack = catalog.packs.find(item => item.id.trim() === packId)
        for (const name of pack?.tools ?? []) allowedNames.add(name.trim())
      }
    }
    resolvedTools = resolved.tools.filter(name => allowedNames.has(name) && !DELEGATION_WRITE_APPROVAL_TOOLS.has(name))
  }

  const candidates: string[] = [...MEMORY_TOOLS, ...resolvedTools]
  if (filesystem === 'read' || filesystem === 'read-write') candidates.push(...READ_FS_TOOLS)
  if (filesystem === 'read-write') candidates.push(...WRITE_FS_TOOLS)
  if (shell) candidates.push(...SHELL_TOOLS)
  if (web) candidates.push(...WEB_TOOLS)
  if (specificTools.length) candidates.push(...specificTools)

  const inherited = uniqueTools(candidates).filter(name => !denied.has(name))
  const own = (filesystem === 'read' || filesystem === 'read-write')
    ? SUPERAGENT_WORKSPACE_READ_TOOLS.filter(name => !denied.has(name))
    : []
  return {
    layer: 'specialist',
    policy: {
      filesystem,
      shell,
      web,
      dispatch,
      ...resolved.packIds.length ? { packs: [...resolved.packIds] } : {},
      ...specificTools.length ? { specificTools } : {},
      ...deniedTools.length ? { deniedTools } : {},
      writeFenceToWorkspace,
    },
    packs: resolved.packIds,
    skillIds: resolved.skillIds,
    inherited,
    allowed: new Set<string>([...inherited, ...own]),
    writeFenceToWorkspace,
  }
}

/**
 * Render a concise role & tool boundary summary for a resident specialist (`layer === 'specialist'`),
 * naming its `roleKind`, bound project workspace, active capability packs/skills, and effective tool policy.
 * Returns an empty string for PMs.
 */
export function specialistBoundarySummary(
  superagent: Pick<Superagent, 'id' | 'role' | 'isRoot' | 'level' | 'legacyId' | 'layer' | 'roleKind' | 'toolPolicy' | 'directory'>,
  catalog: OneAgentsToolCatalog = DEFAULT_ONEAGENTS_TOOL_CATALOG,
): string {
  if (superagentLayerOf(superagent) !== 'specialist') return ''
  const surface = resolveResidentToolSurface(superagent, catalog)
  const { policy } = surface
  const roleKind = superagent.roleKind ?? 'custom'
  const workspace = superagent.directory?.trim() || '(unbound)'
  const fsLabel = policy.filesystem === 'read-write'
    ? 'read-write (read, write, edit, apply_patch)'
    : policy.filesystem === 'read'
      ? 'read (read-only: read, read_image, glob, grep)'
      : 'none'
  const lines = [
    `Role kind: ${roleKind}`,
    `Project workspace: ${workspace}`,
    `Authorized tools: filesystem=${fsLabel}; shell=${policy.shell ? 'enabled' : 'disabled'}; web=${policy.web ? 'enabled' : 'disabled'}; dispatch=${policy.dispatch ? 'enabled' : 'disabled'}`,
    `Write fence: ${surface.writeFenceToWorkspace ? 'enforced (writes restricted to bound workspace / role directory)' : 'disabled'}`,
  ]
  if (surface.packs.length) lines.push(`Capability packs: ${surface.packs.join(', ')}`)
  if (surface.skillIds.length) lines.push(`Pack skills: ${surface.skillIds.join(', ')}`)
  if (policy.specificTools?.length) lines.push(`Specific tools: ${policy.specificTools.join(', ')}`)
  if (policy.deniedTools?.length) lines.push(`Denied tools: ${policy.deniedTools.join(', ')}`)
  return lines.join('\n')
}

function toolTargetPath(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  for (const field of ['file_path', 'path', 'filePath', 'target_path', 'targetPath']) {
    const value = record[field]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

const PERSON_INERT = 'This person seat is inert. It cannot run tools or start a model turn.'
const SUPERAGENT_DISABLED = 'This superagent is disabled; new work waits until it is enabled'
const SUPERAGENT_DELEGATE_ONLY = 'A resident PM does not run commands, edit files, or use host search/read tools locally. Use superagent_workspace_tree / superagent_workspace_read for quick bounded read-only orientation inside your bound project workspace, and use your mounted communication, planning, delegation, and observability capability-pack tools per their live schemas to collaborate in rooms, track goals and todos, delegate implementation and research to workers, review deliveries, and handle approvals; that keeps this context clean.'

function specialistPermissionCategory(tool: string, catalog: OneAgentsToolCatalog): string {
  if (WRITE_FS_TOOL_SET.has(tool)) return 'filesystem write (filesystem: "read-write")'
  if (READ_FS_TOOL_SET.has(tool) || WORKSPACE_READ_TOOL_SET.has(tool)) return 'filesystem read (filesystem: "read" or "read-write")'
  if (SHELL_TOOL_SET.has(tool)) return 'local shell (shell: true)'
  if (WEB_TOOL_SET.has(tool)) return 'web access (web: true)'
  const delegationTools = resolvePacks(catalog, ['delegation']).tools
  if (delegationTools.includes(tool)) return 'delegation capability pack (dispatch: true or toolPolicy.packs)'
  const owningPack = catalog.packs.find(pack => pack.tools.includes(tool))
  if (owningPack) return `capability pack (toolPolicy.packs: ["${owningPack.id}"])`
  return `specific tool access (specificTools: ["${tool}"])`
}

/** Input accepted by `superagentToolGuard` from both native `agent.ctx.tools.guard` and `/orchestrator/mcp`. */
export interface SuperagentToolGuardInput {
  member: Pick<Superagent, 'id' | 'role' | 'isRoot' | 'level' | 'legacyId' | 'disabled' | 'resident' | 'layer'
    | 'roleKind' | 'toolPolicy' | 'directory' | 'sessionCapabilities'> | undefined
  tool: string
  args?: unknown
  baseCwd?: string
  stateDir?: string
  catalog?: OneAgentsToolCatalog
}

/**
 * Why a superagent tool call is refused, or undefined when it may run.
 * - PMs keep memory, explicitly retained host tools (including native `timeline_*`), PM/opted-in capability packs, and
 *   PM organization tools (Alice adds business tools, never spawn) and never run local tools.
 * - Specialists are bounded by `resolveResidentToolSurface(member, catalog)`, with `WRITE_FS_TOOLS` fenced to their
 *   workspace/role directory unless `writeFenceToWorkspace === false`.
 */
export function superagentToolGuard(input: SuperagentToolGuardInput): string | undefined {
  if (!input.member || !superagentActive(input.member) || !superagentResident(input.member)) return SUPERAGENT_DISABLED
  if (isRootSuperagent(input.member) && input.tool === 'superagent_team_spawn_subagent') {
    return 'Alice is the business root, not the organization builder. Bob handles hiring and role creation; delegate implementation and research to business PMs using your mounted delegation tools.'
  }
  const catalog = input.catalog ?? DEFAULT_ONEAGENTS_TOOL_CATALOG
  const surface = resolveResidentToolSurface(input.member, catalog)
  if (!surface.allowed.has(input.tool)) {
    if (surface.layer === 'pm') {
      if (surface.policy.deniedTools?.includes(input.tool)) {
        return `Tool "${input.tool}" is disabled by this role's toolPolicy.deniedTools.`
      }
      return SUPERAGENT_DELEGATE_ONLY
    }
    return `This resident specialist is not granted "${input.tool}" (${specialistPermissionCategory(input.tool, catalog)}). Enable this permission in the resident's role configuration (toolPolicy) if needed.`
  }
  if (surface.layer === 'specialist' && WRITE_FS_TOOL_SET.has(input.tool) && surface.writeFenceToWorkspace) {
    if (!residentWritePathAllowed(input.member, input.tool, input.args, input.baseCwd, input.stateDir)) {
      const workspaceLabel = input.member.directory?.trim() || 'its role directory'
      return `Write tool "${input.tool}" is fenced to this resident's workspace (${workspaceLabel}). Refused because the target path is missing or resolves outside the workspace boundary.`
    }
  }
  return undefined
}
/**
 * The guard call one superagent's tool makes, with the facts it reads fresh from the roster and live capability-pack catalog.
 * The native Session's `tools.guard` and the ACP MCP endpoint both go through this, so the two surfaces cannot refuse
 * different calls.
 */
export function superagentToolRefusal(
  store: Pick<Store, 'team'>,
  superagentId: string,
  tool: string,
  options?: {
    args?: unknown
    baseCwd?: string
    stateDir?: string
    catalog?: OneAgentsToolCatalog | (() => OneAgentsToolCatalog)
  },
): string | undefined {
  const catalog = typeof options?.catalog === 'function' ? options.catalog() : options?.catalog
  return superagentToolGuard({
    member: store.team.superagents.get(superagentId),
    tool,
    args: options?.args,
    baseCwd: options?.baseCwd,
    stateDir: options?.stateDir,
    ...catalog ? { catalog } : {},
  })
}
/**
 * Creates and decorates the orchestrator, specialist, companion, and inert person-seat DSH `Agent` sessions with role models, system prompt sections from `Prompts`, and restricted tool sets.
 * `Runtime`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 * When a gateway replaces a missing tool call with its plain-text stop, queues bounded corrections (at most two consecutive) for a master, superagent, or companion Session.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  /** Person seats are routing identities only; remembering them here makes every delivery path fail closed. */
  private readonly personSeats = new Set<string>()
  private readonly retryHealth = new RetryHealth()
  /** Corrections for gateway stops that never become a tool call, so `tools.guard` cannot answer them. */
  private readonly missingTools = new MissingToolRecovery(requestId => String(this.promptedId(requestId)))
  /** Same-turn anti-poll circuit breaker for resident PM sessions. */
  private readonly pmAntiPoll = new PmAntiPollGuard()
  /** Single-shot reply-omission guard for resident PM sessions woken by a room message. */
  private readonly pmReplyGuard = new PmReplyGuard(requestId => String(this.promptedId(requestId)))
  private readonly ctx: Context
  private acpInjection?: ReturnType<Context['inject']>
  private catalogInjection?: ReturnType<Context['inject']>
  /** Live sanitized capability-pack catalog (from `oneagentsToolCatalog` or built-in defaults). */
  private catalogSnapshot: OneAgentsToolCatalog = DEFAULT_ONEAGENTS_TOOL_CATALOG
  private catalogSource: 'service' | 'fallback' = 'fallback'
  /** The listener that refreshes every allow-list when DSH's tool set changes; released with the plugin. */
  private toolsChange?: () => void
  /** Disposers for always-on conversation forwarding listeners (`agent/inbox/inserted` and `agent/pre-step`). */
  private readonly forwardDisposers: (() => void)[] = []
  /** In-flight forward request ids preventing races between `agent/inbox/inserted` and `agent/pre-step`. */
  private readonly inFlightForwards = new Set<string>()
  /** True while a refresh runs, so the `tools/change` its own `restrict()` emits does not start another one. */
  private refreshingRestrictions = false
  /** A change was announced while a refresh or a decoration was running; the masks are recomputed once it is done. */
  private pendingRefresh = false
  /** The Sessions being decorated now: their tool registration must not start a refresh of its own. */
  private decorating = 0
  /** Registers ordered `relay` and `notice` effect handlers that deliver to Alice, the business root. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to Alice, the business root, in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.businessSessionId(), requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
      this.missingTools.clear(agent.id)
      this.pmAntiPoll.clear(agent.id)
      this.pmReplyGuard.clear(agent.id)
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      if (!agent || !binding) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
      const recovered = this.recoverMissingTool(agent.id, event)
      if (this.isResidentPmBinding(binding)) {
        this.pmAntiPoll.observe(agent.id, event)
        this.guardPmReply(agent.id, event, recovered)
      } else {
        this.pmAntiPoll.clear(agent.id)
        this.pmReplyGuard.clear(agent.id)
      }
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        if (isLegacyCompanionSession(sessionId)) return
        if (this.forwardRule(sessionId)) return
        const agent = ctx.agents.get(sessionId as SessionId)
        // A native or promoted resident addresses a `session-<uuid>`, so the roster decides, not the id's prefix.
        const member = findSuperagentBySession(sessionId, this.host.store.team.superagents.list())
        const expected = sessionId === this.host.masterId ? ROUTER_PRESET
          : this.personSeats.has(sessionId) ? PERSON_PRESET
            : member ? (member.agentPreset?.trim() || SUPERAGENT_PRESET) : undefined
        if (!expected || preset === expected || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, expected).catch(() => {})
      })
    })
    // `oneagents-acp` may load after a Session was decorated. Its arrival makes coordinator tools resolvable,
    // so the masks are recomputed; the mask is replaced only after the old one is lifted, because two masks intersect.
    this.acpInjection = ctx.inject(['oneagentsAcpMcp'], () => {
      this.refreshRestrictions()
      return () => {}
    })
    // Live business capability-pack catalog published by `oneagents-acp`: sanitize every snapshot through the local-tool
    // fence, hot-refresh all Session masks on change, and cleanly fall back to built-in defaults if the service unloads.
    this.catalogInjection = ctx.inject([ONEAGENTS_TOOL_CATALOG_SERVICE], child => {
      const service = child.get(ONEAGENTS_TOOL_CATALOG_SERVICE) as OneAgentsToolCatalogService | undefined
      if (!service || typeof service.get !== 'function') return
      const apply = (raw: OneAgentsToolCatalog): void => {
        this.catalogSnapshot = sanitizeToolCatalog(raw)
        this.catalogSource = 'service'
        this.refreshRestrictions()
      }
      try {
        apply(service.get())
      } catch (error) {
        this.ctx.logger.warn('dsh-superagent: could not read %s snapshot: %s', ONEAGENTS_TOOL_CATALOG_SERVICE, String(error))
      }
      let off: (() => void) | undefined
      if (typeof service.onChange === 'function') {
        try {
          off = service.onChange(next => { apply(next) })
        } catch (error) {
          this.ctx.logger.warn('dsh-superagent: could not subscribe to %s changes: %s', ONEAGENTS_TOOL_CATALOG_SERVICE, String(error))
        }
      }
      let cleaned = false
      return () => {
        if (cleaned) return
        cleaned = true
        const unsubscribe = off
        off = undefined
        try { unsubscribe?.() } catch { /* ignore */ }
        this.catalogSnapshot = DEFAULT_ONEAGENTS_TOOL_CATALOG
        this.catalogSource = 'fallback'
        this.refreshRestrictions()
      }
    })
    // The 1ACP coordinator tools register after several awaits, long after this plugin decorated the Sessions: the
    // `tools/change` signal is what says the set a Session may call changed, so every allow-list is recomputed then.
    this.toolsChange = ctx.on('tools/change', () => this.refreshRestrictions())
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
    // Always-on conversation forwarding for promoted/archived source Sessions:
    // 1. `agent/inbox/inserted` fires immediately when ANY message enters the source inbox (before `ArchivedSessionGate`),
    //    so incoming messages are forwarded even while the source Session is archived.
    // 2. `agent/pre-step` rejects running a model step on a forwarded source Session EVEN IF a user manually unarchives it,
    //    preventing split-brain conversations.
    this.forwardDisposers.push(ctx.on('agent/inbox/inserted', ({ agent, message }) => {
      this.forwardIncomingMessage(agent.id, message)
    }))
    this.forwardDisposers.push(ctx.on('agent/pre-step', (payload, next) => {
      if (!this.forwardRule(payload.agent.id)) return next()
      for (const message of payload.messages) {
        this.forwardIncomingMessage(payload.agent.id, message)
      }
      return Promise.resolve({ kind: 'reject' as const })
    }))
  }
  /** Current live capability-pack catalog snapshot and its source (`service` vs `fallback`). */
  toolCatalog(): ToolCatalogSnapshot {
    return { source: this.catalogSource, catalog: this.catalogSnapshot }
  }
  /** Read the durable forwarding rule for `sourceSessionId`, if it was promoted into a superagent Session. */
  forwardRule(sourceSessionId: string): SessionForwardRule | undefined {
    const id = sourceSessionId.trim()
    if (!id) return undefined
    return this.host.store.get(KV.sessions.forwards)?.[id]
  }
  /** Follow durable forwarding rules (`A -> B -> C`) with cycle protection, returning the live destination Session id. */
  resolveForwardTarget(sessionId: string): string {
    const forwards = this.host.store.get(KV.sessions.forwards)
    if (!forwards) return sessionId
    let current = sessionId
    const visited = new Set<string>([current])
    while (true) {
      const rule = forwards[current]
      if (!rule) return current
      const next = rule.targetSessionId.trim()
      if (!next || visited.has(next)) return current
      visited.add(next)
      current = next
    }
  }
  /**
   * Durably record a forwarding rule `sourceSessionId -> targetSessionId`, refusing self-forwarding and any forwarding cycle.
   * @throws PromoteError(409) when self-forwarding or a cycle would be introduced.
   */
  recordForward(sourceSessionId: string, targetSessionId: string, targetSuperagentId: string,
    promotedAt = new Date().toISOString()): SessionForwardRule {
    const source = sourceSessionId.trim()
    const target = targetSessionId.trim()
    const superagentId = targetSuperagentId.trim()
    if (!source || !target || !superagentId) {
      throw new PromoteError(400, 'Forwarding rule requires non-empty sourceSessionId, targetSessionId, and targetSuperagentId')
    }
    if (source === target) {
      throw new PromoteError(409, `Session ${source} cannot forward to itself`)
    }
    const forwards = this.host.store.get(KV.sessions.forwards) ?? {}
    // Walk from `target` through existing forwards: reaching `source` means adding `source -> target` creates a cycle.
    let cursor: string | undefined = target
    const visited = new Set<string>([target])
    while (cursor) {
      if (cursor === source) {
        throw new PromoteError(409, `Forwarding ${source} to ${target} would create a cycle`)
      }
      const next: string | undefined = forwards[cursor]?.targetSessionId?.trim()
      if (!next || visited.has(next)) break
      visited.add(next)
      cursor = next
    }
    const rule: SessionForwardRule = { targetSessionId: target, targetSuperagentId: superagentId, promotedAt }
    this.host.store.set(KV.sessions.forwards, { ...forwards, [source]: rule })
    return rule
  }
  /** Idempotently forward an incoming message on a promoted source Session to its resolved target superagent Session. */
  private forwardIncomingMessage(sourceSessionId: string, message: UserMessage): void {
    const rule = this.forwardRule(sourceSessionId)
    if (!rule) return
    const source = message.source && typeof message.source === 'object'
      ? message.source as Record<string, unknown>
      : undefined
    const sourceKind = typeof source?.kind === 'string' ? source.kind : undefined
    if (sourceKind && SYNTHETIC_FORWARD_SKIP_KINDS.has(sourceKind)) return
    if (source?.form === 'instructions' || source?.form === 'context') return
    if (sourceKind === 'dsh-superagent' && source?.form === 'notice') return
    if (typeof message.id === 'string' && message.id.startsWith('dsh-superagent:forward:')) return
    const targetSessionId = this.resolveForwardTarget(sourceSessionId)
    if (!targetSessionId || targetSessionId === sourceSessionId) return
    const parts: string[] = []
    for (const block of message.content ?? []) {
      if (block.type === 'text') {
        const trimmed = block.text.trim()
        if (trimmed) parts.push(trimmed)
      } else if (block.type === 'image') {
        parts.push('[image attachment]')
      } else {
        const record = block as unknown as Record<string, unknown>
        const label = typeof record.name === 'string' && record.name.trim() ? `: ${record.name.trim()}` : ''
        parts.push(`[${String(block.type)} attachment${label}]`)
      }
    }
    const body = parts.join('\n').trim()
    if (!body) return
    const requestId = `forward:${sourceSessionId}:${String(message.id)}`
    if (this.inFlightForwards.has(requestId)) return
    this.inFlightForwards.add(requestId)
    const meta: string[] = []
    if (sourceKind) meta.push(`source=${sourceKind}`)
    for (const field of ['sender', 'from', 'fromSessionId', 'fromHost', 'originSessionId', 'agentId', 'logicalMessageId', 'rpcId'] as const) {
      const value = source?.[field]
      if (typeof value === 'string' && value.trim()) meta.push(`${field}=${value.trim()}`)
    }
    const metaSuffix = meta.length ? ` (${meta.join(', ')})` : ''
    const formatted = `[Forwarded from archived session ${sourceSessionId}${metaSuffix}]\n\n${body}`
    void Promise.resolve(this.prompt(targetSessionId, requestId, formatted, 'queue'))
      .catch(error => {
        this.ctx.logger.warn('dsh-superagent: could not forward message %s from %s to %s: %s',
          String(message.id), sourceSessionId, targetSessionId, String(error))
      })
      .finally(() => {
        this.inFlightForwards.delete(requestId)
      })
  }
  /** Resolve the desired preset for a superagent Session: explicit override, then roster `agentPreset`, then `SUPERAGENT_PRESET`. */
  private resolveSuperagentPreset(sessionId?: string, override?: string): string {
    const explicit = override?.trim()
    if (explicit) return explicit
    if (sessionId) {
      const member = findSuperagentBySession(sessionId, this.host.store.team.superagents.list())
      const configured = member?.agentPreset?.trim()
      if (configured) return configured
    }
    return SUPERAGENT_PRESET
  }
  /**
   * Resolves or creates session `id`, initializes its role model (skipped for external ACP presets), decorates it with
   * prompts/skills/tools, sets `danger-full-access` on the orchestrator only, binds it in 1ACP Workbench before returning,
   * and renames it to `title`. A resident owns the directory it is given.
   */
  async ensure(
    id: string,
    cwd: string,
    title: string,
    role: 'orchestrator' | 'superagent' | 'person',
    options?: EnsureSessionOptions,
  ): Promise<Agent> {
    const ctx = this.ctx
    if (role === 'person') this.personSeats.add(id)
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    const existed = !('error' in result)
    const createdPreset = role === 'orchestrator' ? ROUTER_PRESET
      : role === 'person' ? PERSON_PRESET
        : this.resolveSuperagentPreset(id, options?.agentPreset)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with (either one of the bundle's presets or an explicit ACP/host preset).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id, agentPreset: createdPreset })
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    return await this.configureAgent(result.agent, id, cwd, title, role, existed, {
      ...(existed ? (options?.agentPreset ? { agentPreset: options.agentPreset } : {}) : { agentPreset: createdPreset }),
      ...(options?.model !== undefined ? { model: options.model } : {}),
    })
  }
  /**
   * Mint a native DSH Session (`session-<uuid>`) by omitting `sessionId` in `sessionController.create`, then optionally
   * register it in the roster, decorate it, rename it, and bind it in 1ACP's Workbench before returning.
   */
  async createNative(
    cwd: string,
    title: string,
    role: 'orchestrator' | 'superagent' | 'person' = 'superagent',
    register?: (sessionId: string) => void | Promise<void>,
    options?: EnsureSessionOptions,
  ): Promise<{ sessionId: string; agent: Agent }> {
    const ctx = this.ctx
    const workspace = await ctx.workspaceRegistry.create(cwd)
    const agentPreset = role === 'orchestrator' ? ROUTER_PRESET
      : role === 'person' ? PERSON_PRESET
        : this.resolveSuperagentPreset(undefined, options?.agentPreset)
    const created = await ctx.sessionController.create({ workspaceId: workspace.id, agentPreset })
    const rawId = created && typeof created === 'object' && 'sessionId' in created ? String(created.sessionId ?? '').trim() : ''
    if (!rawId) throw new Error('sessionController.create did not return a native sessionId')
    if (role === 'person') this.personSeats.add(rawId)
    try {
      if (register) await register(rawId)
    } catch (error) {
      const orphan = ctx.agents.get(rawId as SessionId)
      try { orphan?.cancel({ kind: 'user' }, { keepInbox: false }) } catch { /* ignore */ }
      this.releaseById(rawId)
      throw error
    }
    const result = await ctx.sessionController.resolveAgent(rawId as SessionId)
    if ('error' in result) throw result.error
    const member = role === 'superagent' ? this.superagentOf(result.agent) : undefined
    const targetCwd = member ? sessionWorkingDirectory(member, this.host.stateDir, existsSync) : cwd
    const agent = await this.configureAgent(result.agent, rawId, targetCwd, title, role, targetCwd !== cwd, {
      agentPreset,
      ...(options?.model !== undefined ? { model: options.model } : {}),
    })
    return { sessionId: rawId, agent }
  }
  /** Shared post-resolve setup for `ensure` and `createNative`: directory alignment, role model, decoration, rename, and Workbench bind. */
  private async configureAgent(
    agent: Agent,
    id: string,
    cwd: string,
    title: string,
    role: 'orchestrator' | 'superagent' | 'person',
    moveIfNeeded: boolean,
    options?: EnsureSessionOptions,
  ): Promise<Agent> {
    const ctx = this.ctx
    // A resident owns its directory: a Session that still runs in another one is moved, so its next request
    // reads the brief of its own directory rather than the one it had.
    if (moveIfNeeded && (role === 'superagent' || role === 'person')) await this.moveTo(agent, cwd)
    if (role !== 'person') {
      const registry = ctx.workspaceRegistry as {
        archivedSessionIds?: readonly SessionId[]
        unarchiveSession?: (sessionId: SessionId) => Promise<void> | void
      } | undefined
      if (typeof registry?.unarchiveSession === 'function') {
        const archived = registry.archivedSessionIds
        if (!Array.isArray(archived) || archived.includes(id as SessionId)) {
          try {
            await registry.unarchiveSession(id as SessionId)
          } catch (error) {
            ctx.logger.warn('dsh-superagent could not unarchive %s session %s: %s', role, id, String(error))
          }
        }
      }
      const member = role === 'superagent' ? this.superagentOf(agent) : undefined
      const headerPreset = (agent.session as { header?: { agentPreset?: unknown } } | undefined)?.header?.agentPreset
      const sessionPreset = typeof headerPreset === 'string' && headerPreset.trim() ? headerPreset.trim() : undefined
      const effectivePreset = options?.agentPreset?.trim()
        || sessionPreset
        || member?.agentPreset?.trim()
        || (role === 'orchestrator' ? ROUTER_PRESET : SUPERAGENT_PRESET)
      // External ACP presets (e.g. `oneagents-acp-*`) own their own model routing; never stamp DSH `model/selection`.
      if (!isExternalAcpPreset(effectivePreset)) {
        const settings = this.host.store.settings()
        const defaultModel = role === 'orchestrator' || (member && isRootSuperagent(member)) ? settings.eval.model : settings.executor.model
        const model = options?.model !== undefined ? options.model : defaultModel
        try {
          await initializeRoleModel(ctx, agent, model)
        } catch (error) {
          // Fall back to DSH's default model rather than leaving a newly created Session half-initialized and undeliverable.
          ctx.logger.warn('dsh-superagent: configured %s model (%s/%s) is unavailable, falling back to DSH default: %s',
            role, model?.provider ?? '', model?.model ?? '', String(error))
        }
      }
    }
    await this.decorate(agent)
    // A resident superagent stays on the preset's own permission. It never receives `danger-full-access`.
    // Bob receives `danger-full-access` only so approved organization writes do not stall on UI prompts; `tools.guard` runs
    // monotonically after permission presets and enforces both his tool allow-list and his organization-path write boundary.
    if (role === 'orchestrator') ctx.permissionPresets.set(agent.session, 'danger-full-access')
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    // Bob and every roster role are Workbench routing targets. Bob is a non-PM organization resident; roster roles keep
    // their frozen capability stamp (`{ pm: layer === 'pm', resident: true, homeCwd }`).
    const member = role === 'superagent' ? this.superagentOf(agent) : undefined
    const capabilities: SessionCapabilities | undefined = role === 'orchestrator'
      ? { pm: false, resident: true, homeCwd: this.host.stateDir, roleKind: 'bob', roleId: this.host.masterId }
      : member ? superagentSessionCapabilities(member, this.host.stateDir) : undefined
    if (role !== 'person' && capabilities && this.host.bindSession) {
      await Promise.resolve().then(() => this.host.bindSession!(id, capabilities)).catch(error => {
        this.ctx.logger.warn('dsh-superagent could not bind %s session %s: %s', role, id, String(error))
      })
    }
    return agent
  }
  /** Create or resolve the deployment's inert person seat. It is a room identity, never a model Session. */
  ensurePersonSeat(sessionId: string, cwd: string): Promise<Agent> {
    return this.ensure(sessionId, cwd, 'You', 'person')
  }
  /**
   * The Agent of a Session, resolved without waking or creating anything. A Session that has no durable log yields an error
   * result so `holds()` can answer `false`.
   */
  private async resolveSessionAgent(sessionId: string): Promise<{ agent: Agent } | { error: unknown }> {
    return this.ctx.sessionController.resolveAgent(sessionId as SessionId)
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const targetSessionId = this.resolveForwardTarget(sessionId)
    const resolved = await this.resolveSessionAgent(targetSessionId)
    return !('error' in resolved) && await this.agentDelivery.holds(resolved.agent, key(requestId))
  }
  /**
   * Move a live Session to the directory its role owns, when it still runs in another one. DSH reads `AGENTS.md` from the
   * working directory, so a specialist that stays in its old directory keeps reading the old brief.
   */
  private async moveTo(agent: Agent, cwd: string): Promise<void> {
    if (sameDirectory(this.host.workingDirectory.get(agent.session), cwd)) return
    try {
      // DSH refuses to move a Session to a directory that does not exist.
      if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true })
      await this.host.workingDirectory.set(agent, cwd, this.host.lifetime)
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not move %s to %s: %s', agent.id, cwd, String(error))
    }
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    const targetSessionId = this.resolveForwardTarget(sessionId)
    if (this.personSeats.has(targetSessionId)) throw new Error(PERSON_INERT)
    const resolved = await this.resolveSessionAgent(targetSessionId)
    if ('error' in resolved) throw resolved.error
    await this.agentDelivery.send(resolved.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Reads recent user/assistant text messages and live status from a specialist's native DSH Session without waking it. */
  async readMessages(sessionId: string, options?: { after?: string; limit?: number }): Promise<{ status: 'idle' | 'working' | 'offline'; messages: DirectMessageRow[] }> {
    const id = sessionId as SessionId
    const agent = this.ctx.agents.get(id)
    const status: 'idle' | 'working' | 'offline' = !agent ? 'offline' : agent.status === 'idle' ? 'idle' : 'working'
    let events: readonly SessionEvent[] = []
    if (agent) {
      events = agent.session.snapshotEvents()
    } else {
      await this.ctx.sessionPersistence.flush()
      try {
        await using handle = await this.ctx.sessionPersistence.open(id, 'read')
        const loaded: SessionEvent[] = []
        for (let offset = 0; ; ) {
          const { events: batch } = await handle.read(offset, 512)
          if (!batch.length) break
          loaded.push(...batch)
          offset += batch.length
        }
        events = loaded
      } catch (error) {
        if (error instanceof Error && (error.name === 'SessionPersistenceNotFoundError' || /not found/i.test(error.message))) {
          return { status: 'offline', messages: [] }
        }
        throw error
      }
    }
    const after = options?.after
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)))
    const rows: DirectMessageRow[] = []
    for (const event of events) {
      if (event.type === 'user/message') {
        const text = event.data.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
        if (!text) continue
        const at = new Date(event.time).toISOString()
        if (after && at <= after) continue
        const sourceObj = typeof event.data.source === 'object' && event.data.source ? event.data.source as { kind?: unknown; form?: unknown } : undefined
        const source = sourceObj && 'kind' in sourceObj ? String(sourceObj.kind) : undefined
        if (source === 'time-context' || (source === 'dsh-superagent' && sourceObj?.form === 'notice')) continue
        rows.push({
          seq: Number(event.seq),
          id: String(event.data.id ?? `seq-${event.seq}`),
          role: 'user',
          text,
          at,
          ...source ? { source } : {},
        })
      } else if (event.type === 'assistant/message') {
        const text = event.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
        if (!text) continue
        const at = new Date(event.time).toISOString()
        if (after && at <= after) continue
        const msgId = 'id' in event.data.message && event.data.message.id ? String(event.data.message.id) : `seq-${event.seq}`
        rows.push({
          seq: Number(event.seq),
          id: msgId,
          role: 'assistant',
          text,
          at,
        })
      }
    }
    return { status, messages: rows.slice(-limit) }
  }
  /** Enqueues a steering relay to Alice, the business root; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into Alice, the business root; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached Alice or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /**
   * Injects a notice into Alice, the business root, without waking her; no-op if her Session does not exist yet.
   * `businessSessionId()` is read at delivery time so a promoted/rebound Alice remains the target.
   */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.businessSessionId() as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether Alice still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /**
   * Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present.
   * The value is cleaned first: DSH accepts only lossless JSON, so a key that holds `undefined` would fail its output check.
   */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: async (args, execution) => losslessJson(await execute(schema.parse(args), execution.signal)) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  /**
   * Decorate the Sessions this plugin owns: the main Session, each specialist, and each companion. A Session of the profile
   * that is none of those (a person's own Session, or a subagent of one) is left exactly as it is.
   *
   * The registration a decoration does announces a tool change: the refresh that follows is held back until the Session is
   * whole, so a half-decorated Session is never measured.
   */
  private async decorate(agent: Agent): Promise<void> {
    this.decorating++
    try {
      this.decorateSession(agent)
    } finally {
      this.decorating--
    }
    this.refreshPending()
  }
  /** The decoration itself: the prompt section, the tools, the mask and the guard of one Session. */
  private decorateSession(agent: Agent): void {
    if (this.bindings.has(agent)) return
    if (this.personSeats.has(agent.id)) { this.decoratePerson(agent); return }
    // Opening a historical `superagent-companion-*` log must never decorate it as a resident superagent.
    if (isLegacyCompanionSession(agent.id)) return
    const host = this.host
    const master = agent.id === host.masterId
    const superagent = master ? undefined : this.superagentOf(agent)
    if (!master && !superagent) return
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    const role = master ? 'orchestrator' as const : 'superagent' as const
    const binding: SessionBinding = { disposers: [], role, ...superagent ? { superagentId: superagent.id } : {} }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = superagent ? this.host.store.team.superagents.get(superagent.id) ?? superagent : undefined
      const promptRole = master ? 'orchestrator' : current && isRootSuperagent(current) ? 'alice' : 'superagent'
      const composed = host.prompts.compose(version.config, promptRole)
      const who = current ? this.personaOf(current.id) : ''
      const companion = current?.roleKind === 'companion'
        ? `\n\n${companionSection(version.config, this.parentPmOf(current))}`
        : ''
      return `[dsh-superagent prompt revision ${version.revision}]\n${who ? `${who.trim()}\n\n` : ''}${composed}${companion}`
    }, ...(master ? { complete: true } : {}) }))
    const ownTools = new Set<string>()
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, { superagent })) {
      ownTools.add(tool.name)
      register(tool.name, tool.description, tool.schema, tool.execute)
    }
    if (master) {
      // Bob inherits memory and the catalog's `communication` pack only. His own organization tools and bounded router
      // file tools are admitted by name; every delegation, planning, shell, research, and other execution tool is refused
      // even if registered later. File writes/edits stay bounded to organization directories (`stateDir` or `/.1agents/roles/`).
      this.restrictInherited(agent, binding, this.bobInheritedTools())
      binding.disposers.push(agent.ctx.tools.guard(execution => {
        if (ownTools.has(execution.name) || MEMORY_TOOL_SET.has(execution.name)
          || resolveBobCatalogTools(this.catalogSnapshot).includes(execution.name)) {
          return undefined
        }
        if (!BOB_WORKSPACE_TOOL_SET.has(execution.name)) return BOB_ORGANIZATION_ONLY
        if (BOB_WRITE_TOOLS.has(execution.name)) {
          const baseCwd = this.host.workingDirectory.get(agent.session) || this.host.stateDir
          const targetPath = toolTargetPath(execution.arguments)
          if (!bobWritePathAllowed(targetPath, baseCwd, this.host.stateDir)) return BOB_ORGANIZATION_PATH_ONLY
        }
        return undefined
      }))
    } else if (superagent) {
      this.superagentOnly(agent, binding, superagent.id)
    }
  }
  /**
   * Who this superagent is, appended to the shared prompt: its name, the capabilities the lead registered, its active
   * capability packs/skills, and its persona. Read at each model request, so a change applies to the next turn without
   * recreating the Session.
   */
  private personaOf(id: string): string {
    const superagent = this.host.store.team.superagents.get(id)
    if (!superagent) return ''
    const capabilities = superagent.capabilities?.length ? `\nCapabilities: ${superagent.capabilities.join('; ')}` : ''
    // The persona is the seed of AGENTS.md, which DSH injects from the working directory; naming it here too would say it twice.
    const skills = superagent.skills?.length ? `\nSkills in your scope (assign to delegated workers as needed): ${superagent.skills.join(', ')}` : ''
    const repository = superagent.repository ? `\nGitHub repository you watch: ${superagent.repository}` : ''
    const feishu = superagent.feishuCli ? `\nYour Feishu bot CLI: ${superagent.feishuCli}` : ''
    const directory = superagent.directory ? `\nProject directory you are responsible for: ${superagent.directory}` : ''
    const workspaceId = superagent.workspaceId ? `\nBound local DSH workspace ID: ${superagent.workspaceId}` : ''
    const host = superagent.host ? `\nTarget host: ${superagent.host}` : ''
    // The removed-tool warning is not repeated here: `runtime/superagent` (prompts/superagent.md) states it verbatim.
    const acpRole = superagent.acpRoleId ? `\nDefault ACP execution target/role: ${superagent.acpRoleId}` : ''
    const boundary = specialistBoundarySummary(superagent, this.catalogSnapshot)
    const specialistSection = boundary ? `\n\n## Specialist Role & Tool Boundary\n${boundary}` : ''
    let pmPackSummary = ''
    if (!boundary) {
      const surface = resolveResidentToolSurface(superagent, this.catalogSnapshot)
      if (surface.packs.length) pmPackSummary += `\nCapability packs: ${surface.packs.join(', ')}`
      if (surface.skillIds.length) pmPackSummary += `\nPack skills: ${surface.skillIds.join(', ')}`
    }
    return `\n\nYou are ${superagent.name} (${superagent.role}).${capabilities}${skills}${repository}${feishu}${directory}${workspaceId}${host}${acpRole}${pmPackSummary}${specialistSection}`
  }
  /**
   * The superagent identity of `agent`'s Session, or undefined when it is not a superagent Session. Looked up by the
   * Session the superagent actually addresses, so one promoted from an ordinary `session-<uuid>` is found too.
   */
  private superagentOf(agent: Agent): Superagent | undefined {
    return findSuperagentBySession(agent.id, this.host.store.team.superagents.list())
  }
  /**
   * The tools among `names` this Session actually inherits, in their given order. `restrict()` refuses an unknown tool name,
   * so a profile without the plugin that registers one keeps an allow-list of only the names that exist.
   *
   * The global view and the parent scope's view are the unrestricted ones: the Session's own mask sits on the Session's
   * own layer, which neither of them holds, so the names a late 1ACP registration adds are found here either way.
   */
  private inheritedTools(agent: Agent, names: readonly string[]): string[] {
    const parent = scopeParentOf(agent)
    return names.filter(name => agent.ctx.tools.get(name) !== undefined || agent.ctx.tools.get(name, parent) !== undefined)
  }
  /** Whether two allow-lists name the same tools in the same order. */
  private sameAllowList(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((name, index) => name === right[index])
  }
  /** Replace one Session's inherited-tool mask, lifting the old mask first so newly registered globals are discoverable. */
  private restrictInherited(agent: Agent, binding: SessionBinding, names: readonly string[]): void {
    const inherited = this.inheritedTools(agent, names)
    // The mask already allows exactly these tools: restricting again would emit `tools/change` and refresh in a loop.
    if (binding.restriction && binding.allowedInherited && this.sameAllowList(binding.allowedInherited, inherited)) return
    const previous = binding.restriction
    binding.restriction = undefined
    previous?.()
    const applied = binding.allowedInherited
    try {
      this.applyMask(agent, binding, inherited)
    } catch (error) {
      // The new list was refused: put the mask the Session had back, so it never loses the surface it may call.
      if (applied) {
        try { this.applyMask(agent, binding, applied) } catch { this.failClosed(agent, binding) }
      } else this.failClosed(agent, binding)
      throw error
    }
  }
  /** Apply one allow-list as the Session's mask and record the names it allows. */
  private applyMask(agent: Agent, binding: SessionBinding, allow: readonly string[]): void {
    binding.restriction = agent.ctx.tools.restrict({ allow: [...allow] })
    binding.allowedInherited = allow
  }
  /**
   * Leave the Session with the most restrictive mask the registry still accepts: nothing at all. The recorded list is
   * cleared first, so the next change rebuilds the mask instead of trusting a list that was never applied.
   */
  private failClosed(agent: Agent, binding: SessionBinding): void {
    binding.allowedInherited = undefined
    try {
      binding.restriction = agent.ctx.tools.restrict({ allow: [] })
      binding.allowedInherited = []
    } catch {
      binding.restriction = undefined
      binding.allowedInherited = undefined
    }
  }
  /** Resolve the parent PM for a companion resident (explicit `parentSessionId` first, then same-cwd PM). */
  private parentPmOf(member: Superagent): Superagent | undefined {
    const all = this.host.store.team.superagents.list()
    const explicit = member.parentSessionId?.trim()
    if (explicit) {
      const direct = all.find(other => other.role !== 'human' && (other.id === explicit || sessionIdOfSuperagent(other) === explicit))
      if (direct) return direct
    }
    const dir = member.directory?.trim()
    if (dir && isAbsolute(dir)) {
      const canonical = canonicalWorkspacePath(dir)
      return all.find(other =>
        other.id !== member.id && other.role !== 'human' && superagentResident(other)
        && superagentLayerOf(other) === 'pm' && other.directory && isAbsolute(other.directory)
        && canonicalWorkspacePath(other.directory) === canonical)
    }
    return undefined
  }
  /** Bob's live inherited tools: memory, the catalog's `communication` pack only, and bounded workspace file tools. */
  private bobInheritedTools(): string[] {
    return uniqueTools([...MEMORY_TOOLS, ...resolveBobCatalogTools(this.catalogSnapshot), ...BOB_WORKSPACE_TOOLS])
  }
  /** The inherited surface selected by `resolveResidentToolSurface`, with unknown names filtered out. */
  private inheritedSuperagentTools(agent: Agent, superagent: Superagent | undefined): string[] {
    if (!superagent || !superagentResident(superagent)) return []
    return this.inheritedTools(agent, resolveResidentToolSurface(superagent, this.catalogSnapshot).inherited)
  }
  /** Whether `binding` currently corresponds to a resident PM (never Bob, specialists, or companions). */
  private isResidentPmBinding(binding: SessionBinding): boolean {
    if (binding.role !== 'superagent' || !binding.superagentId) return false
    return isResidentPm(this.host.store.team.superagents.get(binding.superagentId))
  }
  /** Apply the resolved resident mask, PM prompt de-pollution filter, and shared + anti-poll guards. */
  private superagentOnly(agent: Agent, binding: SessionBinding, superagentId: string): void {
    this.restrictInherited(agent, binding, this.inheritedSuperagentTools(agent, this.host.store.team.superagents.get(superagentId)))
    if (typeof agent.ctx.on === 'function') {
      // Prepend so this filter runs outside downstream waterfall listeners (such as tdai-memory, which returns a fresh
      // presentation without calling `next()`), keeping `tdai:profile` / `dsh-superagent-policy` intact while stripping
      // unrelated host sections for resident PMs.
      binding.disposers.push(agent.ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
        const presented = typeof next === 'function' ? await next() : assembly
        const current = this.host.store.team.superagents.get(superagentId)
        if (!isResidentPm(current)) return presented
        return filterPmPromptPresentation(presented)
      }, { prepend: true }))
    }
    binding.disposers.push(agent.ctx.tools.guard(execution => {
      const refusal = superagentToolRefusal(this.host.store, superagentId, execution.name, {
        args: execution.arguments,
        baseCwd: this.host.workingDirectory.get(agent.session) || this.host.stateDir,
        stateDir: this.host.stateDir,
        catalog: () => this.catalogSnapshot,
      })
      if (refusal) return refusal
      const current = this.host.store.team.superagents.get(superagentId)
      if (!isResidentPm(current)) return undefined
      const callId = typeof execution.callId === 'string' && execution.callId.trim() ? execution.callId : undefined
      if (!this.pmAntiPoll.isTurnActive(agent.id) && callId === undefined && agent.status !== 'running') {
        return undefined
      }
      const decision = this.pmAntiPoll.check({
        sessionId: agent.id,
        tool: execution.name,
        args: execution.arguments,
        callId,
      })
      if (!decision.blocked) return undefined
      if (decision.blockedCount >= 2) {
        this.ctx.logger.warn(
          'dsh-superagent: PM anti-poll repeated refusal for %s (tool=%s, reason=%s, blocked=%d)',
          agent.id,
          execution.name,
          decision.reason,
          decision.blockedCount,
        )
      }
      return decision.message
    }))
  }
  /**
   * Immediately refresh the inherited tool mask for a single live Session after `updateSuperagent` mutates its
   * `toolPolicy`, `layer`, or `roleKind`, without restarting the host. `tools.guard` already reads roster state fresh.
   */
  refreshRestrictionsFor(sessionId: string): boolean {
    const agent = this.ctx.agents.get(sessionId as SessionId)
    const binding = agent ? this.bindings.get(agent) : undefined
    if (!agent || !binding || binding.role === 'person') return false
    const previous = this.refreshingRestrictions
    this.refreshingRestrictions = true
    try {
      if (binding.role === 'orchestrator') {
        this.restrictInherited(agent, binding, this.bobInheritedTools())
      } else if (binding.superagentId) {
        const superagent = this.host.store.team.superagents.get(binding.superagentId)
        this.restrictInherited(agent, binding, this.inheritedSuperagentTools(agent, superagent))
      }
      return true
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent could not refresh the tool allow-list for %s: %s', agent.id, String(error))
      return false
    } finally {
      this.refreshingRestrictions = previous
    }
  }
  /**
   * Recompute existing masks after late 1ACP registration or capability-pack catalog updates.
   * A change announced while this runs, or while a Session is being decorated, is taken up by the next round, so a tool
   * that registered during the refresh is not swallowed. The rounds are bounded, so a tool set that keeps changing
   * cannot spin forever.
   */
  private refreshRestrictions(): void {
    if (this.refreshingRestrictions || this.decorating > 0) { this.pendingRefresh = true; return }
    this.refreshingRestrictions = true
    try {
      for (let round = 0; round < MAX_REFRESH_ROUNDS; round++) {
        this.pendingRefresh = false
        this.refreshMasks()
        if (!this.pendingRefresh) break
      }
    } finally {
      this.refreshingRestrictions = false
    }
  }
  /** Recompute every Session's mask once; a failure is logged and leaves that Session's mask as it was. */
  private refreshMasks(): void {
    for (const [agent, binding] of this.bindings) {
      if (binding.role === 'person') continue
      try {
        if (binding.role === 'orchestrator') this.restrictInherited(agent, binding, this.bobInheritedTools())
        else if (binding.superagentId) {
          const superagent = this.host.store.team.superagents.get(binding.superagentId)
          this.restrictInherited(agent, binding, this.inheritedSuperagentTools(agent, superagent))
        }
      } catch (error) {
        this.ctx.logger.warn('dsh-superagent could not refresh the tool allow-list for %s: %s', agent.id, String(error))
      }
    }
  }
  /** Recompute the masks when a change was announced while the Sessions were being decorated. */
  private refreshPending(): void {
    if (!this.pendingRefresh || this.decorating > 0) return
    this.refreshRestrictions()
  }
  /** A person seat has no prompt, tools, model retry tracking, skills, or Workbench binding: it only names a room member. */
  private decoratePerson(agent: Agent): void {
    const binding: SessionBinding = { disposers: [], role: 'person' }
    this.bindings.set(agent, binding)
    binding.restriction = agent.ctx.tools.restrict({ allow: [] })
    binding.disposers.push(agent.ctx.tools.guard(() => PERSON_INERT))
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Master and active resident superagents only; legacy companion logs are left untouched. */
  private recoveryRole(sessionId: string): RecoveryRole | undefined {
    if (sessionId === this.host.masterId) return 'master'
    if (isLegacyCompanionSession(sessionId)) return undefined
    const member = findSuperagentBySession(sessionId, this.host.store.team.superagents.list())
    if (!member) return undefined
    return member.roleKind === 'companion' ? 'companion' : 'superagent'
  }
  /** Known local durable rooms used by the PM reply guard to match room-wake messages accurately. */
  private knownRooms(): KnownRoomRef[] {
    const teams = (this.host.store.team as Partial<Store['team']>).teams
    if (typeof teams?.list !== 'function') return []
    return teams.list().flatMap(team => team.roomId ? [{ roomId: team.roomId, kind: team.kind }] : [])
  }
  /** Queue a single-shot reminder when a resident PM finishes a room-woken turn without posting to that room. */
  private guardPmReply(sessionId: string, event: { type: string; seq: number; data: unknown }, suppressSend: boolean): void {
    const effect = this.pmReplyGuard.observe({
      sessionId,
      closing: this.host.closing(),
      knownRooms: this.knownRooms(),
      suppressSend,
      event,
    })
    if (!effect) return
    this.ctx.logger.warn('dsh-superagent: PM reply guard nudging %s for room %s (requestId=%s)',
      sessionId, effect.roomId, effect.requestId)
    try {
      void Promise.resolve(this.prompt(sessionId, effect.requestId, effect.text, 'queue')).catch(error => {
        this.ctx.logger.warn('dsh-superagent: could not send PM reply guard reminder to %s: %s', sessionId, String(error))
      })
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent: could not send PM reply guard reminder to %s: %s', sessionId, String(error))
    }
  }
  /**
   * Queue a correction when this turn's assistant text is only the gateway's missing-tool placeholder and the turn
   * completes, or names no reason. Any other end, a closing host, and a third consecutive stop do not send.
   */
  private recoverMissingTool(sessionId: string, event: { type: string; seq: number; data: unknown }): boolean {
    const effect = this.missingTools.observe({ sessionId, role: this.recoveryRole(sessionId), closing: this.host.closing(), event })
    if (!effect) return false
    if (effect.kind === 'give-up') {
      this.ctx.logger.warn('dsh-superagent: missing-tool recovery stopped for %s at seq %s', effect.sessionId, effect.seq)
      return false
    }
    try {
      void Promise.resolve(this.prompt(sessionId, effect.requestId, effect.text, 'queue')).catch(error => {
        this.ctx.logger.warn('dsh-superagent: could not send missing-tool recovery to %s: %s', sessionId, String(error))
      })
    } catch (error) {
      this.ctx.logger.warn('dsh-superagent: could not send missing-tool recovery to %s: %s', sessionId, String(error))
    }
    return true
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    this.missingTools.clear(agent.id)
    this.pmAntiPoll.clear(agent.id)
    this.pmReplyGuard.clear(agent.id)
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    if (binding.restriction) {
      const release = binding.restriction
      binding.restriction = undefined
      try { release() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release a Session tool restriction: %s', String(error)) }
    }
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /**
   * Releases the prompt section, tools and guard registered on the live Session `sessionId`, when this plugin decorated it.
   * A superagent that moves to another Session calls this for the one it no longer addresses, so that Session stops acting as
   * it. A Session that is not live, or that this plugin never decorated, needs nothing released.
   */
  releaseById(sessionId: string): void {
    const agent = this.ctx.agents.get(sessionId as SessionId)
    if (agent) this.release(agent)
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void {
    // The listeners go first: releasing a Session's mask announces a change, and nothing must answer it any more.
    this.toolsChange?.()
    this.toolsChange = undefined
    for (const dispose of this.forwardDisposers.splice(0)) dispose()
    this.inFlightForwards.clear()
    this.acpInjection?.dispose()
    this.acpInjection = undefined
    for (const agent of [...this.bindings.keys()]) this.release(agent)
    this.catalogInjection?.dispose()
    this.catalogInjection = undefined
    this.catalogSnapshot = DEFAULT_ONEAGENTS_TOOL_CATALOG
    this.catalogSource = 'fallback'
    this.missingTools.dispose()
    this.pmAntiPoll.dispose()
    this.pmReplyGuard.dispose()
  }
}
