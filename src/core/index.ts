/** Reusable proactive-agent core: model, ports, engine and in-memory repositories. */
export * from './model.ts'
export * from './avatars.ts'
export * from './ports.ts'
export { Engine, type AssignmentFacts, type DelegationFacts, type EngineForExecutor, type EngineForLead, type EngineForMainSession, type EngineForPeople,
  type EngineForSettings, type EngineForSources, type EngineForSpecialist, type EngineForTeamPanel,
  type EngineOptions, type Outcome, type ReceiveResult, type Reply, type ReplyRequest, type WorkerReport } from './engine.ts'
export { HUMAN_ID, RESERVED_SESSION_PREFIXES, Teams, WorkspaceBindingError, assertUniqueWorkspacePm, checkedAgentPreset,
  checkedCapabilityProjectRoot, checkedParentSessionId, checkedSessionCapabilities, checkedSessionId,
  checkedSuperagentHost, checkedSuperagentLevel, checkedWorkspaceId, clashesWithCompanion,
  normalizeSessionHistory, sessionCapabilityRoleKindConsistent, type SubagentSpawnSpec, type SuperagentChange } from './team.ts'
export { UserError, USER_ERRORS, type UserErrorCode } from './errors.ts'
export { REASONS, reasonText, said, type Reason, type ReasonCode } from './reasons.ts'
export { MemoryRepositories } from './memory.ts'
export { canRetry, ticketStage, type TicketStage } from './stage.ts'
export { SUPERAGENT_ID_PREFIX, key, newSuperagentId } from './ids.ts'
export { canonicalWorkspacePath } from '../infra/workspace-path.ts'
export { WORKSPACE_ROOT_ID, buildWorkspaceTree, nearestActiveAncestor, workspaceOwnerOf } from './workspace-tree.ts'
export type { WorkspaceParentSource, WorkspaceParentWarning, WorkspaceParentWarningCode, WorkspaceResident,
  WorkspaceTree, WorkspaceTreeNode } from './workspace-tree.ts'
