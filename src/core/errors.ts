/** User-facing error codes mapped to their category ('missing' or 'refused') and English message template. */
export const USER_ERRORS = {
  unknownTicket: ['missing', 'Unknown ticket'],
  unknownProblem: ['missing', 'Unavailable Eval not found'],
  unknownTrigger: ['missing', 'Unknown trigger'],
  unknownAssignment: ['missing', 'Unknown assignment'],
  unknownBlock: ['missing', 'Unknown settings block: {block}'],
  unknownPromptRevision: ['missing', 'Unknown prompt revision {revision}'],
  unknownPromptPart: ['refused', 'Unknown built-in prompt part {part}'],
  ticketEnded: ['refused', 'Ticket has ended'],
  assignmentEnded: ['refused', 'Assignment has ended; a newer assignment owns this ticket'],
  evalFinished: ['refused', 'Eval {eval} has finished or a later eval replaced it; decide the trigger\'s current eval'],
  notAdmissible: ['refused', 'Trigger is not admissible: {reason}'],
  notExplicit: ['refused', 'An accept through orchestrator_route is for explicit requests from allowed senders; assess proactive candidates with orchestrator_eval and orchestrator_eval_decide'],
  ticketStopped: ['refused', 'A person stopped this ticket; new work needs an accept through orchestrator_route'],
  mandateRevoked: ['refused', 'The current policy no longer holds this ticket\'s mandate; new work needs an accept through orchestrator_route'],
  notRetryable: ['refused', 'Only an open ticket can be retried, and only when its worker last reported failed or blocked and no person has sent a message since, or when delivering an Input to its worker failed'],
  sourceThread: ['refused', 'This is the thread the ticket started on; it stays subscribed'],
  followedThread: ['refused', 'This thread is the ticket\'s own, such as its pull request\'s; it stays subscribed'],
  notFollowing: ['refused', 'This ticket does not follow that thread'],
  questionWithResult: ['refused', 'A question for a person cannot also be a ready result or an answer; report it separately'],
  askerWithoutQuestion: ['refused', 'The message that raised a question needs the question it raised'],
  notAsker: ['refused', 'A question must name the person\'s message that raised it, which reached this ticket'],
  notAnswerable: ['refused', 'An answer must name the person\'s question it answers, which reached this ticket'],
  ackEnded: ['refused', 'Ticket ended; do not acknowledge historical requests'],
  notReached: ['refused', 'Trigger does not belong to this worker'],
  handedBack: ['refused', 'This ticket handed that trigger back already'],
  handedBackHere: ['refused', 'The worker of this ticket handed that trigger back as beyond it: accept it as new work, attach it to another ticket, or ignore it'],
  workerDecides: ['refused', 'This message reached ticket {tickets} on its thread: its worker decides whether it belongs there and hands back what does not, which then arrives as a candidate. Only a stop goes through orchestrator_route, with kind stop'],
  ackNoChannel: ['refused', 'Acknowledgement requires an assigned human source message'],
  ackNotPerson: ['refused', 'Use the original human trigger, not a bot, CI or worker report'],
  notReady: ['refused', 'Ticket is not ready for delivery. Keep progress internal and wait for a verified ready report; do not relabel progress as an answer or send it through another channel.'],
  notAttention: ['refused', 'Attention requires the ticket\'s current attention question in human_action. Routine unfinished work stays internal.'],
  notQuestion: ['refused', 'An answer must target the original human question, not a worker report or automated trigger'],
  noAnswer: ['refused', 'No worker answer is ready for this human trigger. Wait for the worker\'s report, or request one with orchestrator_ticket_request_status, which acts only on a worker that reported waiting; ordinary progress cannot be relabelled as an answer.'],
  noChannel: ['refused', 'No reply channel for this ticket or trigger'],
  panelOnlyEnvironment: ['refused', 'The execution environment (ticket directory, prepare command, blocked commands) can only be changed in the management panel'],
  panelOnlyAccounts: ['refused', 'Source fields that setup reads, such as account CLIs, can only be changed in the management panel'],
  setupComplete: ['refused', 'Setup is complete'],
  modelUnavailable: ['refused', 'The {block} model is not available: {error}'],
  promptTooLong: ['refused', 'Prompt configuration exceeds {limit} characters'],
  promptPlaceholders: ['refused', 'The “{part}” template must keep {placeholders}, which the system fills in'],
  promptPartEmpty: ['refused', 'The “{part}” part cannot be empty; reset it to follow its built-in text'],
  sourceNotInstalled: ['refused', 'The {source} Source kind is not installed'],
  noLabels: ['refused', 'This Source has no names to refresh'],
  nothingToSync: ['refused', 'The {source} Source\'s part of the Policy has nothing to sync from, or the Source is off or waiting for setup'],
  unknownSuperagent: ['missing', 'Unknown superagent {superagent}'],
  unknownTeam: ['missing', 'Unknown team {team}'],
  unknownTask: ['missing', 'Unknown team task {task}'],
  superagentExists: ['refused', 'A superagent with that id already exists'],
  teamExists: ['refused', 'A team with that id already exists'],
  teamLeadMissing: ['refused', 'A group needs an owner who is one of its members'],
  notGroupOwner: ['refused', 'You are not this group\'s owner'],
  notAGroup: ['refused', 'This is a direct conversation, not a group'],
  allHandsStanding: ['refused', 'The all-hands group is standing: hiring decides its membership, and it is not dissolved'],
  cannotRemoveSelf: ['refused', 'The owner cannot remove themselves'],
  builtinProtected: ['refused', 'Alice is the default business superagent: her name can change, and she cannot be disabled or removed'],
  notAMember: ['refused', '{member} is not a member of this team'],
  teamClosed: ['refused', 'This team round is closed'],
  teamTooLarge: ['refused', 'A group team holds at most {limit} bots besides you'],
  tooManyMentions: ['refused', 'A message mentions at most {limit} members'],
  mentionSelf: ['refused', 'Use the text to address yourself; a message cannot mention its own sender'],
  unknownMessage: ['missing', 'Unknown team message {message}'],
  noProposedTasks: ['refused', 'This team has no proposed tasks to dispatch'],
  taskNotWorking: ['refused', 'This team task is not working'],
  outputsMissing: ['refused', 'A done task must report the deliverables it declared'],
  superagentDisabled: ['refused', 'This superagent is disabled; enable it before it can take a turn or a message'],
  subagentCannotSpawn: ['refused', 'A dynamically spawned subagent cannot spawn its own subagents'],
  ticketNotYours: ['refused', 'This ticket is not a team ticket you delegated, and you are not in its open group'],
  dualKeyBlocked: ['refused', 'A dual-key proposal is still open ({kind}). Do not approve it yourself; escalate it to a person with superagent_ticket_stop_or_escalate'],
  reviewLockRequired: ['refused', 'Accepting a result needs result_revision and result_digest, so a newer submission is not overwritten'],
  reviewConflict: ['refused', 'The gateway refused the review ({error}). The ticket was not advanced'],
  delegationMissing: ['refused', 'This ticket has no delegation job to review on the gateway'],
  companionMissing: ['refused', 'This superagent has no companion. Set companionRoleId before sending a note'],
} as const satisfies Record<string, readonly ['missing' | 'refused', string]>
export type UserErrorCode = keyof typeof USER_ERRORS

/**
 * Structured error thrown by Engine parts and application services when a caller request is invalid or references missing state.
 * Tool handlers and HTTP routes inspect its code and missing flag to return appropriate status responses, while the web panel localizes the code.
 */
export class UserError extends Error {
  readonly missing: boolean
  constructor(readonly code: UserErrorCode, readonly values: Record<string, string> = {}) {
    const [kind, text] = USER_ERRORS[code]
    super(text.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match))
    this.missing = kind === 'missing'
  }
}
