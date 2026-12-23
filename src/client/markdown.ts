/** Lightweight parser for the Markdown subset used in reports and questions, plus plain-text URL linkification; never interprets raw HTML. */

export type Inline =
  | { kind: 'text' | 'bold' | 'code'; text: string }
  | { kind: 'link'; text: string; url: string }
  | { kind: 'file'; text: string; path: string }

export type Block =
  | { kind: 'heading' | 'paragraph'; text: string }
  | { kind: 'hr' }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'code'; lang?: string; code: string }
  | { kind: 'table'; headers: string[]; rows: string[][] }

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname.length > 24 ? `${parsed.pathname.slice(0, 24)}…` : parsed.pathname
    return `${parsed.host}${path === '/' ? '' : path}`
  } catch (error) { void error /* Not a URL after all; show it as written. */; return url }
}
/** Splits plain text into text and bare-URL link nodes, excluding trailing sentence punctuation from URLs. */
export function linkify(text: string): Inline[] {
  return text.split(/(https?:\/\/[^\s)，。]*[^\s)，。.,;:!?'"])/).filter(Boolean).map((part): Inline => /^https?:\/\//.test(part)
    ? { kind: 'link', text: shortUrl(part), url: part } : { kind: 'text', text: part })
}
/**
 * Parse inline bold, code, HTTP(S) links, and angle-bracket/absolute local file links (`[name](</abs/path>)` or
 * `[name](/abs/path)`) without ever interpreting raw HTML.
 */
export function inlines(text: string): Inline[] {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((?:https?:\/\/[^)\s]+|<[^>]+>|\/[^)\s]+)\))/).flatMap((part): Inline[] => {
    if (/^\*\*[^*]+\*\*$/.test(part)) return [{ kind: 'bold', text: part.slice(2, -2) }]
    if (/^`[^`]+`$/.test(part)) return [{ kind: 'code', text: part.slice(1, -1) }]
    const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(part)
    if (link) return [{ kind: 'link', text: link[1]!, url: link[2]! }]
    const angleFile = /^\[([^\]]+)\]\(<([^>]+)>\)$/.exec(part)
    if (angleFile) {
      const target = angleFile[2]!.trim()
      return /^https?:\/\//.test(target)
        ? [{ kind: 'link', text: angleFile[1]!, url: target }]
        : [{ kind: 'file', text: angleFile[1]!, path: target }]
    }
    const absFile = /^\[([^\]]+)\]\((\/[^)\s]+)\)$/.exec(part)
    if (absFile) return [{ kind: 'file', text: absFile[1]!, path: absFile[2]! }]
    return linkify(part)
  })
}

const isThematicBreak = (line: string): boolean =>
  /^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/.test(line)
const isTableRow = (line: string): boolean => line.includes('|') && line.trim().length > 0
const isTableSeparator = (line: string): boolean => {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  if (!trimmed) return false
  const cells = trimmed.split('|')
  return cells.length >= 1 && cells.every(cell => /^\s*:?-{3,}:?\s*$/.test(cell))
}
const splitTableRow = (line: string): string[] => {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(cell => cell.trim())
}

export function markdownBlocks(text: string): Block[] {
  const blocks: Block[] = []
  const lines = text.split('\n')
  let list: Extract<Block, { kind: 'list' }> | undefined
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    // Fenced code block.
    const fence = /^```([^\s`]*)\s*$/.exec(line.trim())
    if (fence) {
      list = undefined
      const codeLines: string[] = []
      while (++i < lines.length && !/^```\s*$/.test(lines[i]!.trim())) {
        codeLines.push(lines[i]!)
      }
      blocks.push({ kind: 'code', ...fence[1] ? { lang: fence[1] } : {}, code: codeLines.join('\n') })
      continue
    }
    // GFM pipe table: header row followed by separator row.
    if (isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      list = undefined
      const headers = splitTableRow(line)
      const rows: string[][] = []
      i += 1
      while (i + 1 < lines.length && isTableRow(lines[i + 1]!) && lines[i + 1]!.trim()) {
        rows.push(splitTableRow(lines[++i]!))
      }
      blocks.push({ kind: 'table', headers, rows })
      continue
    }
    // Thematic break (`---`, `***`, `___`, or spaced variants) outside fenced code blocks and tables.
    if (isThematicBreak(line)) {
      list = undefined
      blocks.push({ kind: 'hr' })
      continue
    }
    const item = /^\s*[-*]\s+(.*)$/.exec(line) ?? /^\s*\d+[.)]\s+(.*)$/.exec(line)
    if (item) {
      const ordered = !/^\s*[-*]/.test(line)
      if (!list || list.ordered !== ordered) blocks.push(list = { kind: 'list', ordered, items: [] })
      list.items.push(item[1]!)
      continue
    }
    list = undefined
    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    if (line.trim()) blocks.push(heading ? { kind: 'heading', text: heading[1]! } : { kind: 'paragraph', text: line })
  }
  return blocks
}
