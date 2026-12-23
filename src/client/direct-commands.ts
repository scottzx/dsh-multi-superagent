/** Pure registry and matching helpers for Direct Room `/` slash commands. */
import type { DshSuperagentKey } from './locales.ts'

export interface DirectSlashCommand {
  id: string
  command: string
  labelKey: DshSuperagentKey
  descKey: DshSuperagentKey
  kind: 'template' | 'action'
  /** For `template` commands, the text inserted into the composer. */
  templateKey?: DshSuperagentKey
}

/** Ordered catalog of honest Direct Room slash commands (prompt templates and real room actions). */
export const DIRECT_SLASH_COMMANDS: readonly DirectSlashCommand[] = [
  {
    id: 'status',
    command: '/status',
    labelKey: 'slashCmdStatusLabel',
    descKey: 'slashCmdStatusDesc',
    kind: 'template',
    templateKey: 'slashCmdStatusTemplate',
  },
  {
    id: 'todo',
    command: '/todo',
    labelKey: 'slashCmdTodoLabel',
    descKey: 'slashCmdTodoDesc',
    kind: 'template',
    templateKey: 'slashCmdTodoTemplate',
  },
  {
    id: 'summary',
    command: '/summary',
    labelKey: 'slashCmdSummaryLabel',
    descKey: 'slashCmdSummaryDesc',
    kind: 'template',
    templateKey: 'slashCmdSummaryTemplate',
  },
  {
    id: 'plan',
    command: '/plan',
    labelKey: 'slashCmdPlanLabel',
    descKey: 'slashCmdPlanDesc',
    kind: 'template',
    templateKey: 'slashCmdPlanTemplate',
  },
  {
    id: 'review',
    command: '/review',
    labelKey: 'slashCmdReviewLabel',
    descKey: 'slashCmdReviewDesc',
    kind: 'template',
    templateKey: 'slashCmdReviewTemplate',
  },
  {
    id: 'native',
    command: '/native',
    labelKey: 'slashCmdNativeLabel',
    descKey: 'slashCmdNativeDesc',
    kind: 'action',
  },
  {
    id: 'refresh',
    command: '/refresh',
    labelKey: 'slashCmdRefreshLabel',
    descKey: 'slashCmdRefreshDesc',
    kind: 'action',
  },
  {
    id: 'clear',
    command: '/clear',
    labelKey: 'slashCmdClearLabel',
    descKey: 'slashCmdClearDesc',
    kind: 'action',
  },
]

/**
 * Detect a leading `/query` slash trigger before the caret.
 * Ignores mid-sentence paths or URLs (`https://...`, `check /Users/foo`, `/Users/foo`).
 */
export function inlineSlashAt(text: string, caret: number): { start: number; end: number; query: string } | undefined {
  const end = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, end)
  const match = /^\/([^\s/]{0,32})$/.exec(before)
  if (!match) return undefined
  return { start: 0, end, query: match[1] ?? '' }
}

/** Case-insensitive filter across command token (with or without `/`), label, and description. */
export function filterSlashCommands(
  commands: readonly DirectSlashCommand[],
  query: string,
  t: (key: DshSuperagentKey) => string,
): DirectSlashCommand[] {
  const needle = query.trim().replace(/^\/+/, '').toLowerCase()
  if (!needle) return [...commands]
  return commands.filter(cmd => {
    const bare = cmd.command.replace(/^\/+/, '').toLowerCase()
    return bare.includes(needle)
      || cmd.command.toLowerCase().includes(needle)
      || t(cmd.labelKey).toLowerCase().includes(needle)
      || t(cmd.descKey).toLowerCase().includes(needle)
  })
}
