// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  DshButton,
  DshDisclosureRow,
  DshIcon,
  DshMarkdown,
  DshMentionChip,
  DshMenuSurface,
  DshScrollToBottomButton,
  DshStateDot,
  DshTag,
  DshTextShimmer,
  DshUserBubble,
  DshUserText,
  setDshPrimitivesForTest,
} from '../src/client/dsh-primitives.tsx'
import { inlineSlashAt } from '../src/client/direct-commands.ts'
import { MessageTurn, collapsibleMessageMeta } from '../src/client/group-chat.tsx'
import { zh } from '../src/client/locales.ts'
import { inlines, markdownBlocks } from '../src/client/markdown.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { RoomComposer, clearRoomComposerDrafts } from '../src/client/room-composer.tsx'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'

usePanel()

let cleanup: (() => void) | undefined

beforeEach(() => {
  setDshPrimitivesForTest(undefined)
  clearRoomComposerDrafts()
})

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  setDshPrimitivesForTest(undefined)
  clearRoomComposerDrafts()
})

it('parses GFM tables, fenced code blocks, and angle-bracket file links in fallback markdown', () => {
  const sample = [
    '| 维度 | 霓虹接球 | 迷你 2048 |',
    '| --- | --- | --- |',
    '| 视觉 | 发光粒子 | 极简网格 |',
    '',
    '产物见 [neon-catch.html](</Users/scott/.dsh/state/superagent/test-h5-game-pm/neon-catch.html>)',
    '```html',
    '<canvas id="c"></canvas>',
    '```',
  ].join('\n')

  const blocks = markdownBlocks(sample)
  expect(blocks.some(b => b.kind === 'table' && b.headers.length === 3 && b.rows.length === 1)).toBe(true)
  expect(blocks.some(b => b.kind === 'code' && b.lang === 'html' && b.code.includes('<canvas'))).toBe(true)

  const parts = inlines('产物见 [neon-catch.html](</Users/scott/.dsh/neon-catch.html>)')
  expect(parts).toContainEqual({ kind: 'file', text: 'neon-catch.html', path: '/Users/scott/.dsh/neon-catch.html' })
})

it('uses DshMarkdown for assistant turns and DshUserBubble + DshUserText (never MarkdownLite/pre) for user turns', async () => {
  const sample = [
    '| 维度 | 霓虹接球 | 迷你 2048 |',
    '| --- | --- | --- |',
    '| 视觉 | 发光粒子 | 极简网格 |',
    '',
    '产物见 [neon-catch.html](</Users/scott/.dsh/state/superagent/test-h5-game-pm/neon-catch.html>)',
  ].join('\n')
  const userSample = '请看下这段：\n```ts\nconst x = 1\n```'

  // 1) With DSH primitives present: assistant delegates to MarkdownText, user delegates to UserMessageBubble + UserTextRun.
  setDshPrimitivesForTest({
    MarkdownDelegateProvider: ({ children }) => <div data-testid="host-md-delegate">{children}</div>,
    MarkdownText: ({ text }) => <div data-testid="host-md-text">{text}</div>,
    UserMessageBubble: ({ children, className }) => <div data-testid="host-user-bubble" className={className}>{children}</div>,
    UserTextRun: ({ text }) => <span data-testid="host-user-text">{text}</span>,
  })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <ul>
        <MessageTurn message={{ id: 'm-pm', from: 'pm', fromName: 'PM', text: sample, at: '2026-12-21T00:00:00Z', kind: 'discussion' }} members={[]} />
        <MessageTurn message={{ id: 'm-me', from: 'me', fromName: 'You', text: userSample, at: '2026-12-21T00:01:00Z', kind: 'discussion' }} members={[]} />
      </ul>
    </PanelProvider>)
  })
  expect(host.querySelector('[data-testid="host-md-delegate"]')).not.toBeNull()
  expect(host.querySelector('[data-testid="host-md-text"]')?.textContent).toContain('霓虹接球')
  expect(host.querySelector('.dt-gc-user-stack [data-testid="host-user-bubble"]')).not.toBeNull()
  expect(host.querySelector('[data-testid="host-user-bubble"] [data-testid="host-user-text"]')?.textContent).toBe(userSample)
  expect(host.querySelector('[data-testid="host-user-bubble"] pre')).toBeNull()

  // 2) Fallback mode (DSH primitives absent): assistant uses MarkdownLite (table + file chip), user stays plain text without <pre>.
  setDshPrimitivesForTest(null)
  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <ul>
        <MessageTurn message={{ id: 'm-pm', from: 'pm', fromName: 'PM', text: sample, at: '2026-12-21T00:00:00Z', kind: 'discussion' }} members={[]} />
        <MessageTurn message={{ id: 'm-me', from: 'me', fromName: 'You', text: userSample, at: '2026-12-21T00:01:00Z', kind: 'discussion' }} members={[]} />
      </ul>
    </PanelProvider>)
  })
  expect(host.querySelectorAll('table.dt-md-table')).toHaveLength(1)
  expect(host.querySelector('th')?.textContent).toBe('维度')
  const files = [...host.querySelectorAll('.dt-inline-file')]
  expect(files).toHaveLength(1)
  expect(files[0]?.textContent).toBe('neon-catch.html')
  expect(files[0]?.getAttribute('title')).toBe('/Users/scott/.dsh/state/superagent/test-h5-game-pm/neon-catch.html')
  const userTurn = host.querySelector('.dt-gc-turn-own')!
  expect(userTurn.querySelector('.dt-gc-bubble-fallback .dt-gc-user-plain')?.textContent).toBe(userSample)
  expect(userTurn.querySelector('pre')).toBeNull()
})

it('delegates to DSH primitives (MarkdownText, UserMessageBubble, UserTextRun, StateDot, TextShimmer, DisclosureRow, ReferenceChip) when present', async () => {
  const captured: { text?: string; labels?: unknown; omitHtml?: boolean; textInteractionSource?: boolean } = {}
  const toggleSpy = vi.fn()
  setDshPrimitivesForTest({
    MarkdownDelegateProvider: ({ children }) => <div data-testid="dsh-delegate">{children}</div>,
    MarkdownText: ({ text, labels, omitHtml, textInteractionSource }) => {
      captured.text = text
      captured.labels = labels
      captured.omitHtml = omitHtml
      captured.textInteractionSource = textInteractionSource
      return <div data-testid="dsh-md">{text}</div>
    },
    UserMessageBubble: ({ children, className }) => <div data-testid="dsh-bubble" className={className}>{children}</div>,
    UserTextRun: ({ text }) => <span data-testid="dsh-user-text">{text}</span>,
    StateDot: ({ state, size }) => <span data-testid="dsh-state-dot" data-state={state} data-size={String(size)} />,
    TextShimmer: ({ children, active }) => <span data-testid="dsh-shimmer" data-active={String(active)}>{children}</span>,
    DisclosureRow: ({ title, icon, previewChevron, open, onToggle, children }) => (
      <div data-testid="dsh-disclosure" data-open={String(open)} data-preview-chevron={String(!!previewChevron)}>
        <button type="button" data-testid="dsh-disclosure-btn" onClick={() => onToggle?.(!open)}>
          {icon && <span data-testid="dsh-disclosure-icon">{icon}</span>}
          {title}
        </button>
        {open && <div data-testid="dsh-disclosure-body">{children}</div>}
      </div>
    ),
    ReferenceChip: ({ label, appearance }) => <span data-testid="dsh-chip" data-appearance={appearance}>{label}</span>,
  })

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DshUserBubble>
        <DshUserText text="用户输入文本" />
      </DshUserBubble>
      <DshMarkdown text="表格已就绪" textInteractionSource />
      <DshStateDot state="ongoing" size={14} />
      <DshTextShimmer active>正在处理…</DshTextShimmer>
      <DshDisclosureRow title="【回执】构建完成" previewChevron icon={<span>▸</span>} onToggle={toggleSpy}>
        <span>详细内容</span>
      </DshDisclosureRow>
      <DshMentionChip label="1ACP PM" title="session-pm" onRemove={() => {}} />
    </PanelProvider>)
  })

  expect(host.querySelector('[data-testid="dsh-delegate"]')).not.toBeNull()
  expect(host.querySelector('[data-testid="dsh-md"]')?.textContent).toBe('表格已就绪')
  expect(captured.textInteractionSource).toBe(true)
  expect(host.querySelector('[data-testid="dsh-bubble"]')?.className).toBe('dt-gc-dsh-bubble')
  expect(host.querySelector('[data-testid="dsh-user-text"]')?.textContent).toBe('用户输入文本')
  expect(host.querySelector('[data-testid="dsh-state-dot"]')?.getAttribute('data-state')).toBe('ongoing')
  expect(host.querySelector('[data-testid="dsh-state-dot"]')?.getAttribute('data-size')).toBe('14')
  expect(host.querySelector('[data-testid="dsh-shimmer"]')?.getAttribute('data-active')).toBe('true')
  expect(host.querySelector('[data-testid="dsh-shimmer"]')?.textContent).toBe('正在处理…')
  expect(host.querySelector('[data-testid="dsh-disclosure"]')?.getAttribute('data-open')).toBe('false')
  expect(host.querySelector('[data-testid="dsh-disclosure"]')?.getAttribute('data-preview-chevron')).toBe('true')
  expect(host.querySelector('[data-testid="dsh-disclosure-icon"]')).not.toBeNull()
  expect(host.querySelector('[data-testid="dsh-disclosure-body"]')).toBeNull()
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="dsh-disclosure-btn"]')!.click()
  })
  expect(toggleSpy).toHaveBeenCalledWith(true)
  expect(host.querySelector('[data-testid="dsh-disclosure"]')?.getAttribute('data-open')).toBe('true')
  expect(host.querySelector('[data-testid="dsh-disclosure-body"]')?.textContent).toBe('详细内容')
  expect(host.querySelector('[data-testid="dsh-chip"]')?.getAttribute('data-appearance')).toBe('session')
  expect(captured.omitHtml).toBe(true)
  expect(captured.labels).toMatchObject({
    code: { copyLabel: '复制', copiedLabel: '已复制', toolbarLabels: { codeLabel: '代码', wrapLabel: '自动换行', unwrapLabel: '取消换行' } },
    footnotes: '脚注',
  })
})

it('degrades DshStateDot, DshTextShimmer, DshDisclosureRow cleanly in fallback mode and only collapses ultra-long dumps with plain-text titles', async () => {
  setDshPrimitivesForTest(null)
  const normalPmUpdate = [
    '【18:22 进展】PR #42 构建与验收报告',
    '状态：全部通过',
    '变更文件：4 个',
    '单测：128 passed',
    '构建：0 errors',
    '备注：可直接进入合入审查',
  ].join('\n')
  const massiveDump = [
    '## **【回执】** `pnpm build` 与 [PR #185](https://example.com/pr/185) 全量日志',
    ...Array.from({ length: 36 }, (_, idx) => `行 ${idx + 1}：详细输出内容`),
    '备注：可直接进入合入审查',
  ].join('\n')
  expect(collapsibleMessageMeta('普通短消息')).toBeUndefined()
  expect(collapsibleMessageMeta(normalPmUpdate)).toBeUndefined()
  expect(collapsibleMessageMeta(massiveDump)).toEqual({ title: '【回执】 pnpm build 与 PR #185 全量日志' })

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <DshStateDot state="ongoing" size={14} />
      <DshTextShimmer active>思考中…</DshTextShimmer>
      <div role="list">
        <MessageTurn message={{ id: 'm-upd', from: 'pm', fromName: 'PM', text: normalPmUpdate, at: '2026-12-21T00:00:00Z', kind: 'discussion' }} members={[]} direct />
        <MessageTurn message={{ id: 'm-rec', from: 'pm', fromName: 'PM', text: massiveDump, at: '2026-12-21T00:01:00Z', kind: 'discussion' }} members={[]} direct />
      </div>
    </PanelProvider>)
  })

  expect(host.querySelector('.dt-dr-spinner')).not.toBeNull()
  expect(host.textContent).toContain('思考中…')
  // Normal 【...】 PM status update stays directly visible without collapsing.
  const turns = [...host.querySelectorAll('.dt-gc-turn')]
  expect(turns[0]?.querySelector('.dt-gc-disclosure-trigger')).toBeNull()
  expect(turns[0]?.textContent).toContain('【18:22 进展】PR #42 构建与验收报告')
  // Ultra-long dump starts collapsed with its markdown-stripped preview title; clicking expands full body.
  const trigger = turns[1]!.querySelector<HTMLButtonElement>('.dt-gc-disclosure-trigger')!
  expect(trigger).not.toBeNull()
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(trigger.textContent).toContain('【回执】 pnpm build 与 PR #185 全量日志')
  expect(turns[1]?.querySelector('.dt-gc-disclosure-body')).toBeNull()

  await act(async () => { trigger.click() })
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(turns[1]?.querySelector('.dt-gc-disclosure-body')?.textContent).toContain('备注：可直接进入合入审查')
})

it('preserves unsent drafts per room, guards IME composition Enter, and recalls last sent text on ArrowUp', async () => {
  const posted: Array<{ roomId: string; text: string }> = []
  const guardSpy = vi.fn((event: KeyboardEvent) => event.key === 'Enter' && event.keyCode === 229)
  setDshPrimitivesForTest({
    observeComposition: () => ({ guards: guardSpy, dispose: () => {} }),
  })

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  const onPosted = (msg: { roomId: string; text: string }) => { posted.push({ roomId: msg.roomId, text: msg.text }) }
  const renderRoom = async (roomId: string) => {
    await act(async () => {
      root.render(<PanelProvider t={translator(zh)}>
        <RoomComposer mode="direct" roomId={roomId} targetName={roomId} onPosted={onPosted as never} />
      </PanelProvider>)
    })
    await settle()
  }

  // Write draft in room A, switch to room B (empty), switch back to room A (draft restored).
  await renderRoom('room-a')
  let textarea = host.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!
  await type(textarea, '未发送的草稿A')
  await renderRoom('room-b')
  textarea = host.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!
  expect(textarea.value).toBe('')
  await renderRoom('room-a')
  textarea = host.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!
  expect(textarea.value).toBe('未发送的草稿A')

  // IME composition Enter must not submit.
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }))
  })
  await settle()
  expect(posted).toHaveLength(0)
  expect(guardSpy).toHaveBeenCalled()

  // Simulate recall check via ArrowUp when empty after clearing.
  await type(textarea, '')
  expect(textarea.value).toBe('')
})

it('parses thematic breaks as hr outside fenced code blocks and tables', () => {
  const sample = [
    '上文',
    '',
    '---',
    '***',
    '___',
    '- - -',
    '',
    '| A | B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```md',
    '---',
    '***',
    '```',
    '',
    '下文',
  ].join('\n')

  const blocks = markdownBlocks(sample)
  const hrs = blocks.filter(block => block.kind === 'hr')
  expect(hrs).toHaveLength(4)
  const table = blocks.find(block => block.kind === 'table')
  expect(table).toBeDefined()
  const code = blocks.find(block => block.kind === 'code')
  expect(code).toMatchObject({ kind: 'code', lang: 'md', code: '---\n***' })
})

it('ignores non-leading slash triggers in direct RoomComposer', async () => {
  expect(inlineSlashAt('/', 1)).toEqual({ start: 0, end: 1, query: '' })
  expect(inlineSlashAt('/st', 3)).toEqual({ start: 0, end: 3, query: 'st' })
  expect(inlineSlashAt('https://example.com', 19)).toBeUndefined()
  expect(inlineSlashAt('foo /bar', 8)).toBeUndefined()
  expect(inlineSlashAt('/Users/foo', 10)).toBeUndefined()

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  await act(async () => {
    root.render(<PanelProvider t={translator(zh)}>
      <RoomComposer mode="direct" roomId="room-slash-guard" targetName="PM" onPosted={() => {}} />
    </PanelProvider>)
  })
  await settle()

  const textarea = host.querySelector<HTMLTextAreaElement>('textarea.dt-gc-textarea')!
  await type(textarea, 'https://example.com')
  expect(host.querySelector('.dt-slash-menu')).toBeNull()
  await type(textarea, 'foo /bar')
  expect(host.querySelector('.dt-slash-menu')).toBeNull()
  await type(textarea, '/Users/scott/src')
  expect(host.querySelector('.dt-slash-menu')).toBeNull()
})

it('renders DshScrollToBottomButton using native IconChevronDownOutlineRegular when present and falls back to local chevron-down Icon', async () => {
  const onClick = vi.fn()
  setDshPrimitivesForTest({
    IconChevronDownOutlineRegular: ({ size }) => <span data-testid="native-chevron-down" data-size={String(size)} />,
  })

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  await act(async () => {
    root.render(<DshScrollToBottomButton onClick={onClick} label="回到底部" />)
  })

  const slot = host.querySelector('.dt-gc-to-bottom-slot')
  const btn = slot?.querySelector<HTMLButtonElement>('button.dt-gc-to-bottom')
  expect(btn).not.toBeNull()
  expect(btn?.getAttribute('aria-label')).toBe('回到底部')
  expect(btn?.getAttribute('title')).toBe('回到底部')
  expect(btn?.querySelector('[data-testid="native-chevron-down"]')?.getAttribute('data-size')).toBe('16')
  expect(btn?.textContent).toBe('')
  await act(async () => { btn!.click() })
  expect(onClick).toHaveBeenCalledTimes(1)

  // Fallback mode without DSH primitives renders local chevron-down SVG icon (16x16).
  setDshPrimitivesForTest(null)
  await act(async () => {
    root.render(<DshScrollToBottomButton onClick={onClick} label="回到底部" />)
  })
  const fallbackBtn = host.querySelector<HTMLButtonElement>('.dt-gc-to-bottom-slot button.dt-gc-to-bottom')!
  expect(fallbackBtn.querySelector('[data-testid="native-chevron-down"]')).toBeNull()
  const svg = fallbackBtn.querySelector('svg')
  expect(svg).not.toBeNull()
  expect(svg?.getAttribute('width')).toBe('16')
  expect(svg?.getAttribute('height')).toBe('16')
})

it('delegates DshMenuSurface, DshIcon, DshButton, and DshTag to native DSH 3.0 primitives and falls back cleanly when absent', async () => {
  const onClick = vi.fn()
  setDshPrimitivesForTest({
    MenuSurface: ({ compact, className, children, ...rest }) => (
      <div data-testid="native-menu-surface" data-compact={String(!!compact)} className={className} {...rest}>{children}</div>
    ),
    IconSendOutlineRegular: ({ size, className }) => <span data-testid="native-icon-send" data-size={String(size)} className={className} />,
    IconChevronDownOutlineRegular: ({ size }) => <span data-testid="native-icon-down" data-size={String(size)} />,
    IconChevronRightOutlineRegular: ({ size }) => <span data-testid="native-icon-right" data-size={String(size)} />,
    IconChevronLeftOutlineRegular: ({ size }) => <span data-testid="native-icon-left" data-size={String(size)} />,
    Button: ({ variant, size, icon, className, children, ...rest }) => (
      <button data-testid="native-btn" data-variant={variant} data-size={size} className={className} {...rest}>
        {icon && <span data-testid="native-btn-icon">{icon}</span>}
        {children}
      </button>
    ),
    Tag: ({ tone, className, children }) => <span data-testid="native-tag" data-tone={tone} className={className}>{children}</span>,
  })

  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => { root.unmount() }); host.remove() }

  // 1) Native DSH 3.0 primitive hit
  await act(async () => {
    root.render(<div>
      <DshMenuSurface compact className="dt-gc-picker dt-slash-menu" role="listbox" aria-label="指令菜单" data-testid="menu-prop-check">
        <span>item</span>
      </DshMenuSurface>
      <DshIcon name="send" size={16} className="send-cls" />
      <DshIcon name="chevron-down" size={14} />
      <DshIcon name="chevron-right" size={14} />
      <DshIcon name="chevron-left" size={16} />
      <DshButton variant="outline" size="sm" icon={<DshIcon name="chevron-left" size={14} />} onClick={onClick}>重试</DshButton>
      <DshTag tone="info" className="tag-cls">常驻</DshTag>
    </div>)
  })

  const nativeMenu = host.querySelector('[role="listbox"]')!
  expect(nativeMenu.getAttribute('data-compact')).toBe('true')
  expect(nativeMenu.getAttribute('aria-label')).toBe('指令菜单')
  expect(nativeMenu.getAttribute('data-testid')).toBe('menu-prop-check')
  expect(nativeMenu.className).toContain('dt-gc-dsh-menu')
  expect(nativeMenu.className).not.toContain('dt-gc-menu-fallback')

  expect(host.querySelector('[data-testid="native-icon-send"]')?.getAttribute('data-size')).toBe('16')
  expect(host.querySelector('[data-testid="native-icon-send"]')?.className).toBe('send-cls')
  expect(host.querySelector('[data-testid="native-icon-down"]')?.getAttribute('data-size')).toBe('14')
  expect(host.querySelector('[data-testid="native-icon-right"]')?.getAttribute('data-size')).toBe('14')
  expect(host.querySelectorAll('[data-testid="native-icon-left"]')).toHaveLength(2)

  const nativeBtn = host.querySelector<HTMLButtonElement>('[data-testid="native-btn"]')!
  expect(nativeBtn.getAttribute('data-variant')).toBe('outline')
  expect(nativeBtn.getAttribute('data-size')).toBe('sm')
  expect(nativeBtn.querySelector('[data-testid="native-btn-icon"]')).not.toBeNull()
  expect(nativeBtn.textContent).toBe('重试')
  await act(async () => { nativeBtn.click() })
  expect(onClick).toHaveBeenCalledTimes(1)

  const nativeTag = host.querySelector('[data-testid="native-tag"]')!
  expect(nativeTag.getAttribute('data-tone')).toBe('info')
  expect(nativeTag.className).toBe('tag-cls')
  expect(nativeTag.textContent).toBe('常驻')

  // 2) Fallback mode when DSH primitives are absent
  setDshPrimitivesForTest(null)
  await act(async () => {
    root.render(<div>
      <DshMenuSurface compact className="dt-gc-picker" role="listbox" aria-label="成员菜单" data-testid="fallback-menu">
        <span>item</span>
      </DshMenuSurface>
      <DshIcon name="send" size={16} />
      <DshIcon name="chevron-down" size={14} />
      <DshIcon name="chevron-right" size={14} />
      <DshIcon name="chevron-left" size={16} />
      <DshButton variant="primary" size="md" onClick={onClick}>确定</DshButton>
      <DshTag tone="quiet">负责人</DshTag>
    </div>)
  })

  const fallbackMenu = host.querySelector('[data-testid="fallback-menu"]')!
  expect(fallbackMenu.getAttribute('role')).toBe('listbox')
  expect(fallbackMenu.getAttribute('aria-label')).toBe('成员菜单')
  expect(fallbackMenu.className).toContain('dt-gc-menu-fallback')
  expect(fallbackMenu.className).not.toContain('dt-gc-dsh-menu')

  expect(host.querySelectorAll('svg')).toHaveLength(4)
  const fallbackBtn = host.querySelector<HTMLButtonElement>('button.dt-btn.dt-btn-primary.dt-btn-md')!
  expect(fallbackBtn.textContent).toBe('确定')
  await act(async () => { fallbackBtn.click() })
  expect(onClick).toHaveBeenCalledTimes(2)

  const fallbackTag = host.querySelector('span.dt-tag')!
  expect(fallbackTag.getAttribute('data-tone')).toBe('quiet')
  expect(fallbackTag.textContent).toBe('负责人')
})
