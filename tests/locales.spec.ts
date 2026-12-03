import { expect, it } from 'vitest'
import type { EffectKind } from '../src/app/effects.ts'
import { en, zh, type DshSuperagentKey } from '../src/client/locales.ts'
import { reasonLabel, type T } from '../src/client/text.ts'
import { REASONS, USER_ERRORS } from '../src/core/index.ts'

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()

it('names the same placeholders in both languages', () => {
  const keys = Object.keys(zh) as DshSuperagentKey[]
  expect(keys.filter(key => placeholders(zh[key]).join() !== placeholders(en[key]).join())).toEqual([])
  expect(keys.filter(key => !zh[key] || !en[key])).toEqual([])
})

it('words a reason by its code with its values, each of a batch, and words a person or an assessor wrote as written', () => {
  const t = ((key: DshSuperagentKey, values: Record<string, string> = {}) => (zh[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => values[name] ?? '')) as T
  expect(reasonLabel(t, 'retried')).toBe(zh['reason.retried'])
  expect(reasonLabel(t, [{ code: 'routed', values: { ticket: 't1' } }])).toBe('已转给工单 t1')
  expect(reasonLabel(t, [{ code: 'not_a_member', triggerId: '1' }, { code: 'no_mention', triggerId: '2' }]))
    .toBe(`${zh['reason.not_a_member']}；${zh['reason.no_mention']}`)
  expect(reasonLabel(t, [{ code: 'said', values: { text: 'The button is already blue' } }])).toBe('The button is already blue')
  // A code the panel has no words for reads as the host words it.
  expect(reasonLabel(t, { code: 'some_new_filter' })).toBe('some_new_filter')
  expect(reasonLabel(t, 'The button is already blue')).toBe('The button is already blue')
})

it('names every health entry of dsh-superagent itself, which the overview shows when it fails', () => {
  // Each entry by its writer: dsh-superagent, the model budget retries, every kind of the effect queue, Channel messages, the
  // sources and the unavailable Evals of the last hour.
  const entries = { runtime: 0, models: 0, reply: 0, assessment: 0, relay: 0, notice: 0, evals: 0, github: 0, feishu: 0, history: 0,
    'superagent-launch': 0, 'superagent-delivery': 0, 'superagent-inbox': 0, 'a2a-launch': 0, 'a2a-delivery': 0
  } satisfies Record<EffectKind | 'runtime' | 'models' | 'reply' | 'evals' | 'github' | 'feishu' | 'history', 0>
  expect(Object.keys(entries).filter(name => !(`health.${name}` in zh))).toEqual([])
})

it('words every refusal the host words by code, in both languages', () => {
  expect(Object.keys(USER_ERRORS).filter(code => !zh[`userError.${code}` as DshSuperagentKey]
    || !en[`userError.${code}` as DshSuperagentKey])).toEqual([])
})

it('has words for every reason code the core records', () => {
  expect(Object.keys(REASONS).filter(code => code !== 'said' && !(`reason.${code}` in zh))).toEqual([])
})

it('words the companion prompt part with the glossary and keeps its placeholder in both languages', () => {
  expect(zh['promptPart.runtime/companion']).toContain('只读参谋')
  expect(zh['promptPart.runtime/companion']).toContain('业务主理')
  expect(zh['promptPartHint.runtime/companion']).toContain('业务主理')
  expect(zh['promptReadBy.companion']).toContain('只读参谋')
  expect(en['promptPart.runtime/companion']).toContain('Companion')
  expect(Object.keys(zh).filter(key => key.includes('companion') && Object.keys(en).includes(key) === false)).toEqual([])
})

it('words the reasons agents read in the glossary\'s words: a sender on the list, a Thread', () => {
  expect(Object.values(REASONS).filter(text => /\b(member|members|topic)\b/i.test(text))).toEqual([])
})

it('aligns Chinese UI copy to the cross-repo glossary and forbids deprecated ambiguous terms', () => {
  const deprecated = ['过程请求', '规范提议', '交接提议', '程序检查', '晋升 Formal', '全部渠道']
  const hits = Object.entries(zh).flatMap(([key, text]) => deprecated.filter(word => text.includes(word)).map(word => `${key}: ${word}`))
  expect(hits).toEqual([])
  expect(zh['term.ticket']).toBe('授权工单')
  expect(zh['meaning.ticket']).toContain('质检单')
  expect(zh['term.channel']).toBe('通讯渠道')
  expect(zh['meaning.channel']).toContain('版本阶段')
  expect(zh['term.superagent']).toBe('业务主理')
  expect(zh.rosterCompanion).toBe('只读参谋')
  expect(zh.superagentAcpRole).toContain('执行角色')
  expect(zh['userError.dualKeyBlocked']).toContain('高危治理审批')
  expect(zh['userError.dualKeyBlocked']).toContain('把关教练')
  expect(zh['userError.companionMissing']).toContain('只读参谋')
  expect(zh['userError.companionMissing']).toContain('规则改进建议')
})

it('points the roster empty state at the create button on its right and keeps L1 terms intact', () => {
  expect(zh.rosterEmpty).toContain('点击右侧「新建业务主理」')
  expect(zh.rosterEmpty).not.toContain('在下方登记')
  expect(zh['statusTitle.channel']).toContain('通讯渠道')
  expect(zh.superagentAcpRole).toContain('执行角色')
  expect(zh.rosterCompanion).toBe('只读参谋')
})
