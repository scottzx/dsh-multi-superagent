import { expect, it } from 'vitest'
import { en, zh, type DshSuperagentKey } from '../src/client/locales.ts'
import { isLocalizedRawError, reasonDetail, reasonLabel, type T } from '../src/client/text.ts'

const translator = (dict: Record<DshSuperagentKey, string>) =>
  ((key: DshSuperagentKey, values: Record<string, string> = {}) =>
    (dict[key] ?? key).replace(/\{(\w+)\}/g, (_match, name: string) => values[name] ?? '')) as T

const zhT = translator(zh)
const enT = translator(en)
const dictionaries = [{ t: zhT, dict: zh }, { t: enT, dict: en }] as const

type Kind = 'executionTargetProbeFailed' | 'executionTargetUnavailable' | 'replacesJobRef' | 'timeout' | 'invalidParams' | 'lifecycleMode' | 'escalationDeclined' | 'sessionNotListed'
const known: readonly (readonly [string, Kind])[] = [
  ['Execution target unavailable: read_only_probe_failed', 'executionTargetProbeFailed'],
  ['execution target unavailable', 'executionTargetUnavailable'],
  ['replacesJobRef must use the same ledger source', 'replacesJobRef'],
  ['The operation was aborted due to timeout', 'timeout'],
  ['The operation timed out', 'timeout'],
  ['The operation was aborted due to timeout.', 'timeout'],
  ['Invalid method parameters', 'invalidParams'],
  ['INVALID METHOD PARAMETERS', 'invalidParams'],
  ['Formal lifecycleMode requires a published formal target or a verified formal role snapshot', 'lifecycleMode'],
  ['Formal lifecycle mode requires a published formal target', 'lifecycleMode'],
  ["Escalation was declined — I'll keep everything inside the workspace sandbox; no external calls were made.", 'escalationDeclined'],
  ['sessionNotListed', 'sessionNotListed'],
  ['Session reference "sess-123" is released', 'sessionNotListed'],
  ['Session sess-123 is not listed', 'sessionNotListed'],
]

it('folds every known raw English error into a localized label, next step and tucked-away raw text', () => {
  for (const [raw, kind] of known) {
    for (const { t, dict } of dictionaries) {
      const key = `errorLocal.${kind}` as DshSuperagentKey
      const hintKey = `errorLocalHint.${kind}` as DshSuperagentKey
      expect(reasonDetail(t, raw)).toEqual({ label: dict[key], raw, hint: dict[hintKey], code: kind })
      expect(reasonLabel(t, raw)).toBe(dict[key])
      expect(isLocalizedRawError(raw)).toBe(true)
    }
  }
})

it('keeps the read-only probe failure distinct from other unavailable-target reasons in both languages', () => {
  const probe = 'Execution target unavailable: read_only_probe_failed'
  const refused = 'Execution target unavailable: connection_refused'
  for (const { t, dict } of dictionaries) {
    const probeDetail = reasonDetail(t, probe)
    const refusedDetail = reasonDetail(t, refused)
    expect(probeDetail.code).toBe('executionTargetProbeFailed')
    expect(refusedDetail.code).toBe('executionTargetUnavailable')
    expect(probeDetail.label).toBe(dict['errorLocal.executionTargetProbeFailed'])
    expect(refusedDetail.label).toBe(dict['errorLocal.executionTargetUnavailable'])
    expect(probeDetail.hint).toBe(dict['errorLocalHint.executionTargetProbeFailed'])
    expect(refusedDetail.hint).toBe(dict['errorLocalHint.executionTargetUnavailable'])
    expect(probeDetail.label).not.toBe(refusedDetail.label)
    expect(probeDetail.hint).not.toBe(refusedDetail.hint)
    expect(refusedDetail.label).not.toContain('read-only probe')
    expect(refusedDetail.label).not.toContain('只读探活')
    expect(refusedDetail.raw).toBe(refused)
  }
  expect(zh['errorLocal.executionTargetProbeFailed']).toContain('只读探活失败')
  expect(en['errorLocal.executionTargetProbeFailed']).toContain('read-only probe failed')
})

it('leaves unknown raw text verbatim, with no hint, raw disclosure or code', () => {
  const unknown = 'The button is already blue'
  for (const { t } of dictionaries) {
    expect(reasonDetail(t, unknown)).toEqual({ label: unknown })
    expect(reasonLabel(t, unknown)).toBe(unknown)
  }
  expect(isLocalizedRawError(unknown)).toBe(false)
})

it('does not localize human sentences that merely mention a timeout or an unlisted session', () => {
  const humanNotes = [
    'I timed out waiting for the meeting link',
    'The session we discussed is not listed in the agenda',
  ]
  for (const note of humanNotes) {
    expect(isLocalizedRawError(note)).toBe(false)
    for (const { t } of dictionaries) {
      expect(reasonDetail(t, note)).toEqual({ label: note })
      expect(reasonLabel(t, note)).toBe(note)
    }
  }
})

it('keeps the existing host-error truncation and empty-reason behavior for unstructured strings', () => {
  expect(reasonLabel(zhT, 'TypeError: bad value\nsecond line')).toBe('TypeError: bad value')
  expect(reasonLabel(zhT, '')).toBe('')
  expect(reasonDetail(zhT, undefined)).toEqual({ label: '' })
})

it('keeps structured reasons label-only and joined with the Chinese separator', () => {
  const batch = [{ code: 'not_a_member', triggerId: '1' }, { code: 'no_mention', triggerId: '2' }]
  for (const { t, dict } of dictionaries) {
    const joined = `${dict['reason.not_a_member']}；${dict['reason.no_mention']}`
    expect(reasonDetail(t, batch)).toEqual({ label: joined })
    expect(reasonLabel(t, batch)).toBe(joined)
  }
  expect(reasonDetail(zhT, { code: 'retried' })).toEqual({ label: zh['reason.retried'] })
  expect(reasonDetail(enT, { code: 'retried' })).toEqual({ label: en['reason.retried'] })
})

it('never lets a raw English paragraph leak into the visible label', () => {
  const paragraph = "Escalation was declined — I'll keep everything inside the workspace sandbox; no approval was granted."
  for (const { t, dict } of dictionaries) {
    const { label, raw, hint } = reasonDetail(t, paragraph)
    expect(label).toBe(dict['errorLocal.escalationDeclined'])
    expect(label).not.toContain("I'll keep everything")
    expect(label).not.toContain('no approval was granted')
    expect(label.length).toBeLessThan(paragraph.length)
    expect(raw).toBe(paragraph)
    expect(hint).toBe(dict['errorLocalHint.escalationDeclined'])
  }
  for (const [raw] of known) {
    expect(reasonDetail(zhT, raw).label.length).toBeLessThanOrEqual(60)
    expect(reasonDetail(enT, raw).label.length).toBeLessThanOrEqual(60)
    expect(reasonDetail(zhT, raw).label).not.toContain('\n')
    expect(reasonDetail(enT, raw).label).not.toContain('\n')
  }
})
