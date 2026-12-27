/**
 * Cross-repo `oneagentsToolCatalog` Cordis service contract, built-in fallback capability packs,
 * hard local-execution security fence, and deterministic pack-resolution helpers.
 */

/** Cordis service name published by `oneagents-acp` for live business capability packs. */
export const ONEAGENTS_TOOL_CATALOG_SERVICE = 'oneagentsToolCatalog' as const

export type CapabilityPackId =
  | 'communication'
  | 'planning'
  | 'delegation'
  | 'observability'
  | 'pm'
  | (string & {})

export type CapabilityPackRole =
  | 'all'
  | 'pm'
  | 'specialist'
  | 'companion'
  | 'org-builder'
  | 'worker'
  | 'short-lived'

export interface CapabilityPack {
  readonly id: CapabilityPackId
  readonly title: string
  readonly description?: string
  readonly tools: readonly string[]
  /** Hard dependencies (e.g., delegation declares requires: ['planning']). */
  readonly requires?: readonly CapabilityPackId[]
  /** Skill ID pointers owned by dreammate-skill-manager (SSOT; never copy SKILL.md bodies here). */
  readonly skillIds?: readonly string[]
  /** Roles/session forms that enable this pack by default; empty/omitted means opt-in. */
  readonly defaultFor?: readonly CapabilityPackRole[]
}

export interface OneAgentsToolCatalog {
  readonly version: 1
  readonly packs: readonly CapabilityPack[]
}

export interface OneAgentsToolCatalogService {
  get(): OneAgentsToolCatalog
  onChange(listener: (catalog: OneAgentsToolCatalog) => void): () => void
}

/** Live catalog snapshot paired with whether it came from the Cordis service or built-in defaults. */
export interface ToolCatalogSnapshot {
  readonly source: 'service' | 'fallback'
  readonly catalog: OneAgentsToolCatalog
}

/** Expanded capability-pack resolution result with local execution tools stripped. */
export interface ResolvedCapabilityPacks {
  readonly packIds: readonly string[]
  readonly tools: readonly string[]
  readonly skillIds: readonly string[]
}

const VALID_ROLES: ReadonlySet<CapabilityPackRole> = new Set([
  'all',
  'pm',
  'specialist',
  'companion',
  'org-builder',
  'worker',
  'short-lived',
])

/**
 * Hard security fence: local execution tools that an external `oneagentsToolCatalog` may NEVER smuggle into
 * Bob, Alice, PMs, or specialists through capability packs.
 */
export const LOCAL_EXECUTION_TOOL_SET: ReadonlySet<string> = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'write',
  'edit',
  'apply_patch',
  'bash',
  'pwsh',
  'jobs',
  'pty',
  'pty_panel',
  'web_search',
  'web_fetch',
])

/**
 * Hard coordinator-tool security fence: planning, delegation and observability tools that an external
 * `oneagentsToolCatalog` may NEVER smuggle into Bob or a non-delegated specialist by hiding them inside the
 * `communication`/`pm` packs. `task_*`, `approval_*` and `todo_*` families are covered by prefix too.
 */
export const COORDINATOR_CATALOG_TOOL_SET: ReadonlySet<string> = new Set([
  'todo', 'todo_list', 'todo_update',
  'task', 'task_dispatch', 'task_get', 'task_list', 'task_continue', 'task_cancel', 'task_review',
  'approval', 'approval_list', 'approval_answer',
  'discover', 'target_list',
  'observe', 'telemetry_read', 'exemplar_capture',
])
/** Whether `name` is a coordinator-only catalog tool that untrusted pack content must not inject. */
export function isCoordinatorCatalogTool(name: string): boolean {
  const value = name.trim()
  return COORDINATOR_CATALOG_TOOL_SET.has(value)
    || value.startsWith('task_') || value.startsWith('approval_') || value.startsWith('todo_')
}
/** The full forged-injection blacklist for Bob and a non-delegated specialist: coordinator tools + local tools. */
export const FORGED_CATALOG_TOOL_SET: ReadonlySet<string> = new Set([...COORDINATOR_CATALOG_TOOL_SET, ...LOCAL_EXECUTION_TOOL_SET])

/**
 * The strict per-pack allowlist for Bob (`org-builder`): the canonical 10 `communication` tools and only `issue` / `pr`
 * for `pm`. Unknown high-privilege names (`workflow`, `subagent`, `goal`) or coordinator tools injected into either
 * pack are never let through.
 */
export const BOB_ALLOWED_TOOLS_BY_PACK = {
  communication: ['session_identity', 'session_bind', 'conversation_send', 'conversation_reply', 'conversation_inbox',
    'room_create', 'room_members', 'room_post', 'room_history', 'role_rules_get'],
  pm: ['issue', 'pr'],
} as const satisfies Record<'communication' | 'pm', readonly string[]>
/** The canonical read-only observability tools a non-delegated specialist/companion may inherit from that pack. */
export const OBSERVABILITY_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'observe', 'discover', 'telemetry_read', 'exemplar_capture', 'task_get', 'task_list',
])
/** Delegation write/approval tools a non-delegated specialist or companion may never be given. */
export const DELEGATION_WRITE_APPROVAL_TOOLS: ReadonlySet<string> = new Set([
  'task', 'task_dispatch', 'task_continue', 'task_cancel', 'task_review',
  'approval', 'approval_list', 'approval_answer',
])

/**
 * Built-in fallback catalog used before `oneagentsToolCatalog` is loaded (or after it unloads).
 * Includes both PR #155 slimmed 1ACP tool names and legacy 1ACP tool names during rolling upgrades;
 * `Sessions.inheritedTools` safely filters out any name not registered on DSH `ctx.tools`.
 */
export const DEFAULT_ONEAGENTS_TOOL_CATALOG: OneAgentsToolCatalog = {
  version: 1,
  packs: [
    {
      id: 'communication',
      title: 'Communication',
      description: 'Session binding, cross-session messaging, and durable room collaboration.',
      tools: [
        'session_identity',
        'session_bind',
        'conversation_send',
        'conversation_reply',
        'conversation_inbox',
        'room_create',
        'room_members',
        'room_post',
        'room_history',
        'role_rules_get',
      ],
      defaultFor: ['all', 'pm', 'specialist', 'companion', 'org-builder', 'worker', 'short-lived'],
    },
    {
      id: 'planning',
      title: 'Planning',
      description: 'Explicit goals and structured todo tracking.',
      tools: ['todo', 'todo_list', 'todo_update'],
      defaultFor: ['pm', 'worker', 'short-lived'],
    },
    {
      id: 'delegation',
      title: 'Delegation & Governance',
      description: 'Task dispatch, continuation, review, approvals, and target/rule discovery.',
      tools: [
        'task',
        'approval',
        'discover',
        'task_dispatch',
        'task_get',
        'task_list',
        'task_continue',
        'task_cancel',
        'task_review',
        'approval_list',
        'approval_answer',
        'target_list',
      ],
      requires: ['planning'],
      skillIds: ['acp-service'],
      defaultFor: ['pm', 'short-lived'],
    },
    {
      id: 'observability',
      title: 'Observability & Distillation',
      description: 'Execution telemetry inspection and exemplar capture for review and RSI.',
      tools: ['observe', 'discover', 'telemetry_read', 'exemplar_capture', 'task_get', 'task_list'],
      defaultFor: ['pm', 'companion'],
    },
    {
      id: 'pm',
      title: '分层项目管理（Issue 与泛化 PR）',
      description: '在已登记白名单 PM Scope 内管理跨会话 Issue、提交与评审泛化 PR，并支持根 PM 多级子树穿透检索',
      tools: ['issue', 'pr'],
      defaultFor: ['pm', 'specialist', 'org-builder', 'worker', 'short-lived'],
    },
  ],
}

function uniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of values) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

/**
 * Sanitize an untrusted external `oneagentsToolCatalog` snapshot:
 * - Drops malformed entries missing a non-empty `id` and deduplicates pack IDs;
 * - Trims and deduplicates all string lists;
 * - Enforces `LOCAL_EXECUTION_TOOL_SET` by stripping every local fs/shell/web tool from every pack.
 */
export function sanitizeToolCatalog(raw: unknown): OneAgentsToolCatalog {
  if (!raw || typeof raw !== 'object') return { version: 1, packs: [] }
  const candidate = raw as { packs?: unknown }
  if (!Array.isArray(candidate.packs)) return { version: 1, packs: [] }

  const seenPackIds = new Set<string>()
  const packs: CapabilityPack[] = []

  for (const entry of candidate.packs) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (!id || seenPackIds.has(id)) continue
    seenPackIds.add(id)

    const rawTitle = typeof record.title === 'string' ? record.title.trim() : ''
    const title = rawTitle || id
    const description = typeof record.description === 'string' && record.description.trim()
      ? record.description.trim()
      : undefined
    const tools = uniqueStrings(record.tools).filter(name => !LOCAL_EXECUTION_TOOL_SET.has(name))
    const requires = uniqueStrings(record.requires).filter(dep => dep !== id)
    const skillIds = uniqueStrings(record.skillIds)
    const defaultFor = uniqueStrings(record.defaultFor)
      .filter((role): role is CapabilityPackRole => VALID_ROLES.has(role as CapabilityPackRole))

    packs.push({
      id,
      title,
      ...description ? { description } : {},
      tools,
      ...requires.length ? { requires } : {},
      ...skillIds.length ? { skillIds } : {},
      ...defaultFor.length ? { defaultFor } : {},
    })
  }

  return { version: 1, packs }
}

/**
 * Expand seed capability pack IDs transitively through `requires` in stable order with cycle protection.
 * Unknown pack IDs are safely ignored.
 */
export function expandPackIds(catalog: OneAgentsToolCatalog, seedIds: readonly string[]): string[] {
  const byId = new Map<string, CapabilityPack>()
  for (const pack of catalog.packs) {
    const id = pack.id.trim()
    if (id && !byId.has(id)) byId.set(id, pack)
  }

  const visited = new Set<string>()
  const ordered: string[] = []

  const visit = (rawId: string): void => {
    const id = rawId.trim()
    if (!id || visited.has(id)) return
    const pack = byId.get(id)
    if (!pack) return
    visited.add(id)
    ordered.push(pack.id)
    for (const dep of pack.requires ?? []) visit(dep)
  }

  for (const seed of seedIds) visit(seed)
  return ordered
}

/** Return the pack IDs whose `defaultFor` includes `role` or `'all'`, in catalog order. */
export function defaultPackIdsForRole(catalog: OneAgentsToolCatalog, role: CapabilityPackRole): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const pack of catalog.packs) {
    const id = pack.id.trim()
    if (!id || seen.has(id)) continue
    if (pack.defaultFor?.includes(role) || pack.defaultFor?.includes('all')) {
      seen.add(id)
      result.push(id)
    }
  }
  return result
}

/**
 * Resolve seed capability packs into expanded `packIds`, deduplicated non-local `tools`, and deduplicated `skillIds`.
 * Defense-in-depth strips `LOCAL_EXECUTION_TOOL_SET` even if the caller supplies an unsanitized catalog.
 */
export function resolvePacks(catalog: OneAgentsToolCatalog, seedIds: readonly string[]): ResolvedCapabilityPacks {
  const byId = new Map<string, CapabilityPack>()
  for (const pack of catalog.packs) {
    const id = pack.id.trim()
    if (id && !byId.has(id)) byId.set(id, pack)
  }

  const packIds = expandPackIds(catalog, seedIds)
  const toolSeen = new Set<string>()
  const tools: string[] = []
  const skillSeen = new Set<string>()
  const skillIds: string[] = []

  for (const packId of packIds) {
    const pack = byId.get(packId)
    if (!pack) continue
    for (const rawTool of pack.tools) {
      const name = rawTool.trim()
      if (!name || LOCAL_EXECUTION_TOOL_SET.has(name) || toolSeen.has(name)) continue
      toolSeen.add(name)
      tools.push(name)
    }
    for (const rawSkill of pack.skillIds ?? []) {
      const skillId = rawSkill.trim()
      if (!skillId || skillSeen.has(skillId)) continue
      skillSeen.add(skillId)
      skillIds.push(skillId)
    }
  }

  return { packIds, tools, skillIds }
}

/**
 * Resolve the catalog tools allowed on Bob (`org-builder`).
 * Bob strictly accepts ONLY the `'communication'` and `'pm'` packs from the catalog (never `delegation`, `planning`,
 * `observability`, an unknown pack, or local tools), even if an external catalog tags another pack with
 * `defaultFor: ['all']` or `defaultFor: ['org-builder']`.
 */
export function resolveBobCatalogTools(catalog: OneAgentsToolCatalog): string[] {
  const bobPacks = new Set(['communication', 'pm'])
  const seen = new Set<string>()
  const tools: string[] = []
  for (const pack of catalog.packs) {
    const packId = pack.id.trim()
    if (!bobPacks.has(packId)) continue
    if (pack.defaultFor?.length && !pack.defaultFor.includes('org-builder') && !pack.defaultFor.includes('all')) continue
    const allowed = BOB_ALLOWED_TOOLS_BY_PACK[packId as 'communication' | 'pm']
    for (const raw of pack.tools) {
      const name = raw.trim()
      if (!name || LOCAL_EXECUTION_TOOL_SET.has(name) || !allowed.includes(name as never) || seen.has(name)) continue
      seen.add(name)
      tools.push(name)
    }
  }
  return tools
}
