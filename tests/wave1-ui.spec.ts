// Wave 1 static guards: CSS geometry, contrast tokens, and the localized copy behind the quick fixes.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { en, zh } from '../src/client/locales.ts'

const read = (name: string) => readFileSync(join(process.cwd(), 'src/client', name), 'utf8')
const roster = read('roster.css'), client = read('client.css'), group = read('group-chat.css')
const rule = (source: string, selector: string) => source.split('\n').map(line => line.trim())
  .find(line => line.startsWith(`${selector} {`) || line.startsWith(`${selector}{`))

it('clamps roster ticket titles to two lines and reveals the archive action only on hover or focus', () => {
  const clamp = rule(roster, '.dt-roster-name-clamp')!
  expect(clamp).toContain('display: -webkit-box')
  expect(clamp).toContain('-webkit-line-clamp: 2')
  expect(clamp).toContain('-webkit-box-orient: vertical')
  expect(clamp).toContain('line-height: 1.35')
  const archive = rule(roster, '.dt-roster-archive')!
  expect(archive).toContain('position: absolute')
  expect(archive).toContain('opacity: 0')
  expect(archive).not.toContain('visibility: hidden') // keyboard users can still tab to the hidden action
  expect(roster).toContain('.dt-roster-worker:hover .dt-roster-archive, .dt-roster-worker:focus-within .dt-roster-archive, .dt-roster-archive:focus-visible')
})

it('indents roster children to the right of the parent avatar and title, with a hairline guide', () => {
  const children = rule(roster, '.dt-roster-children')!
  const margin = Number(/margin: 0 0 4px (\d+)px/.exec(children)?.[1])
  const padding = Number(/padding: 0 0 0 (\d+)px/.exec(children)?.[1])
  expect(children).toContain('border-left: 1px solid')
  // Parent avatar starts ~40px after the twist; parent title starts ~76px in. Child lamp and title must sit to their right.
  const childLamp = margin + 1 + padding + 8
  expect(childLamp).toBeGreaterThan(40)
  expect(childLamp + 8 + 8 + 8).toBeGreaterThan(76)
})

const luminance = (hex: string) => {
  const channels = [1, 3, 5].map(index => parseInt(hex.slice(index, index + 2), 16) / 255)
    .map(value => value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
}
const contrast = (a: string, b: string) => {
  const first = luminance(a), second = luminance(b)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

it('uses WCAG AA colors for secondary copy and count markers only in the light theme', () => {
  const scoped = 'body:not([data-ds-dark-theme]) .dt-page, body:not([data-ds-dark-theme]) .dt-embedded, body:not([data-ds-dark-theme]) .dt-roster, body:not([data-ds-dark-theme]) .dt-gc-shell'
  const tokens = rule(client, scoped)!
  expect(tokens).toContain('--dsw-alias-label-secondary: #5F6368')
  expect(tokens).toContain('--dsw-alias-label-tertiary: #5F6368')
  expect(tokens).toContain('--dsw-alias-label-caption: #6B7075')
  expect(tokens).toContain('--dsw-alias-label-quaternary: #6B7075')
  expect(contrast('#5F6368', '#ffffff')).toBeGreaterThanOrEqual(4.5)
  expect(contrast('#6B7075', '#ffffff')).toBeGreaterThanOrEqual(4.5)
  expect(client).toContain('~6.05:1')
  expect(client).toContain('~5.0:1')
  // DSH's ThemePresenter marks dark theme with body[data-ds-dark-theme]; the fixed light values must never reach it.
  const overrides = client.split('\n').filter(line => line.includes('--dsw-alias-label-secondary: #5F6368'))
  expect(overrides).toHaveLength(1)
  expect(overrides[0]).toContain('body:not([data-ds-dark-theme])')
  expect(overrides[0]).not.toContain('body[data-ds-dark-theme]')
})

it('keeps group messages within a reading column and marks an active send button with the primary fill', () => {
  expect(rule(group, '.dt-gc-track')).toContain('max-width: calc(var(--dsh-chat-content-width, 748px) + 2 * var(--dsh-composer-side-clearance, clamp(16px, 3vw, 28px)))')
  expect(rule(group, '.dt-gc-track')).toContain('margin: 0 auto')
  expect(rule(group, '.dt-gc-composer-wrap')).toContain('max-width: none')
  expect(rule(group, '.dt-gc-composer')).toContain('max-width: var(--dsh-composer-card-max-width, var(--dsh-chat-content-width, 748px))')
  expect(rule(group, ".dt-gc-send[data-active='true']")).toContain('background: var(--dsw-alias-button-primary-fill')
  expect(rule(group, '.dt-gc-send:disabled')).toContain('opacity: 0.5')
  const composer = read('room-composer.tsx')
  expect(composer).toContain("t('groupComposerHint')")
  expect(composer).not.toContain('Shift+Enter 换行')
})

it('names all four status tabs differently and words the empty and confirmation copy in both languages', () => {
  const headings = ['statusTitle', 'statusTitle.channel', 'statusTitle.trigger', 'statusTitle.eval', 'statusTitle.execution'] as const
  expect(new Set(headings.map(key => zh[key])).size).toBe(headings.length)
  expect(new Set(headings.map(key => en[key])).size).toBe(headings.length)
  expect(zh['statusTitle.channel']).toBe('通讯渠道状态')
  expect(zh['statusTitle.trigger']).toBe('触发线程')
  expect(zh['statusTitle.eval']).toBe('评估队列')
  expect(zh['statusTitle.execution']).toBe('执行队列')
  expect(en['statusTitle.channel']).toBe('Channel status')
  expect(en['statusTitle.trigger']).toBe('Trigger threads')
  expect(en['statusTitle.eval']).toBe('Evaluation queue')
  expect(en['statusTitle.execution']).toBe('Execution queue')
  expect(zh.rosterEmpty).toContain('点击右侧「新建业务主理」')
  expect(zh.threadsNoneHint).toContain('筛选')
  expect(zh.decisionsNoneHint).toContain('通讯渠道状态')
  expect(zh.groupComposerHint).not.toContain('Enter 发送')
  expect(zh.promptResetSectionConfirm).toContain('丢弃')
  expect(zh.superagentDisableConfirm).toContain('启用')
  expect(en.decisionsNoneHint).toContain('Channel status')
})
