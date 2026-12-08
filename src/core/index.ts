/** Reusable proactive-agent core: model, ports, engine and in-memory repositories. */
export * from './model.ts'
export * from './ports.ts'
export { Engine, type AssignmentFacts, type DelegationFacts, type EngineForExecutor, type EngineForLead, type EngineForMainSession, type EngineForPeople,
  type EngineForSettings, type EngineForSources, type EngineForSpecialist, type EngineForSuperagentRunner, type EngineForTeamPanel,
  type EngineOptions, type Outcome, type ReceiveResult, type Reply, type ReplyRequest, type WorkerReport } from './engine.ts'
export { BATCH_CONTEXT, BATCH_MENTIONS, HUMAN_ID, RESERVED_SESSION_PREFIXES, Teams, checkedSessionId, clashesWithCompanion, inCycle, taskReason,
  type InboxBatch, type InboxBatchGroup, type SendOptions,
  type SubagentSpawnSpec, type SuperagentChange, type TeamEventInput, type TeamEventResult } from './team.ts'
export { UserError, USER_ERRORS, type UserErrorCode } from './errors.ts'
export { REASONS, reasonText, said, type Reason, type ReasonCode } from './reasons.ts'
export { MemoryRepositories } from './memory.ts'
export { canRetry, ticketStage, type TicketStage } from './stage.ts'
export { key } from './ids.ts'
