/**
 * Companion templates and legacy log-id guard.
 *
 * Companions are now ordinary native `session-<uuid>` residents with `layer: 'specialist'` and `roleKind: 'companion'`.
 * The legacy `superagent-companion-<pmId>` sidecar mechanism is retired; only the built-in prompt template, the three
 * default declarative trigger presets, and a thin prefix guard for historical read-only logs remain here.
 */
import { clashesWithCompanion, type ResidentTriggerRule, type Superagent } from '../core/index.ts'

export { clashesWithCompanion }

/** Historical Session prefix reserved so opening archived companion logs never triggers resident decoration. */
export const LEGACY_COMPANION_PREFIX = 'superagent-companion-'

/** Whether `sessionId` names a retired `superagent-companion-*` log that must stay undecorated and read-only. */
export function isLegacyCompanionSession(sessionId: string): boolean {
  return sessionId.startsWith(LEGACY_COMPANION_PREFIX) && sessionId.length > LEGACY_COMPANION_PREFIX.length
}

/**
 * Three toggleable default trigger presets for a `roleKind: 'companion'` resident specialist:
 * 1. `assist_dispatch`: prepare decomposition/template/risk hints when parent PM dispatches a task;
 * 2. `distill_skill`: capture reusable workflows and exemplars when a task completes;
 * 3. `distill_rule`: analyze failures and draft norm refinements when a task fails.
 */
export const COMPANION_DEFAULT_TRIGGERS: readonly ResidentTriggerRule[] = [
  {
    id: 'companion-assist-dispatch',
    enabled: true,
    event: 'task.dispatch_requested',
    action: 'assist_dispatch',
    scope: 'parent',
    cooldownMs: 60_000,
    prompt: 'Review the incoming task dispatch context for your parent PM and prepare concise decomposition, template, or risk notes.',
  },
  {
    id: 'companion-distill-skill',
    enabled: true,
    event: 'task.completed',
    action: 'distill_skill',
    scope: 'parent',
    cooldownMs: 60_000,
    prompt: 'Inspect the completed task outcome and capture reusable workflows, exemplars, or skill improvements without interrupting the PM.',
  },
  {
    id: 'companion-distill-rule',
    enabled: true,
    event: 'task.failed',
    action: 'distill_rule',
    scope: 'parent',
    cooldownMs: 60_000,
    prompt: 'Analyze the task failure root cause and draft candidate norm or guardrail refinements for human review.',
  },
]

/**
 * The built-in text of the companion prompt. `runtime/companion` overrides it, and `{who}` is filled with the
 * parent PM's name and id when the prompt section is read at each model request.
 */
export const COMPANION_PROMPT = [
  'You are the companion of {who}.',
  'This Session is a standing one-to-one place for evolving norms. It is not a superagent, it is not in all-hands, and it does not join group chats.',
  'Keep the noise low. Do not steer, interrupt, or message the specialist\'s working Session. Improvement notes arrive queued; take them up when you are free.',
  'Read the workspace to ground a suggestion. Do not run commands or edit the project from here. A norm change waits for the person in this Session.',
  'Do not approve, stop, or send a ticket back from here.',
].join('\n')

/** System prompt for a companion resident: low noise, grounded in workspace reads, and off the parent PM's working turn. */
export function companionPrompt(pm: Superagent | undefined, template = COMPANION_PROMPT): string {
  const who = pm ? `${pm.name} (${pm.id})` : 'this specialist'
  return template.replace(/\{who\}/g, () => who)
}
