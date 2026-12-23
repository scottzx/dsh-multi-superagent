import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  ROSTER_KITTEN_MAIN_STATES,
  ROSTER_KITTEN_SHELLS,
  ROSTER_KITTEN_SUB_STATES,
  resolveRosterSubState,
  rosterKittenVisual,
} from '../src/client/roster-kitten-state.ts'
import { ROSTER_SPRITE_SYMBOL_IDS, composeRosterKittenLayers } from '../src/client/roster-kitten.tsx'
import { resolveA2ASubtaskStatus, type ResolvedNativeStatus } from '../src/client/session-status-dot.tsx'

const status = (state: ResolvedNativeStatus['state'], label: string = state): ResolvedNativeStatus => ({ state, label })

describe('v4 75-state orthogonal roster kitten kit', () => {
  it('maps the 5 main states orthogonally with the 5 subtask bar states and 3 shells', () => {
    expect(rosterKittenVisual({ shell: 'plain', parent: status('idle') }))
      .toEqual({ shell: 'plain', main: 'idle', sub: 'idle', hasUnread: false })
    expect(rosterKittenVisual({ shell: 'closed', parent: status('ongoing'), parentRunning: true }))
      .toEqual({ shell: 'closed', main: 'running', sub: 'idle', hasUnread: false })
    expect(rosterKittenVisual({ shell: 'open', parent: status('warning') }))
      .toEqual({ shell: 'open', main: 'warning', sub: 'idle', hasUnread: false })
    expect(rosterKittenVisual({ parent: status('error') }))
      .toEqual({ shell: 'plain', main: 'error', sub: 'idle', hasUnread: false })
    expect(rosterKittenVisual({ parent: status('done') }))
      .toEqual({ shell: 'plain', main: 'unread', sub: 'idle', hasUnread: false })

    // Idle parent + active child keeps main idle and lights the subtask bar.
    expect(rosterKittenVisual({
      parent: status('idle'),
      a2a: status('ongoing', 'child'),
    })).toEqual({ shell: 'plain', main: 'idle', sub: 'running', hasUnread: false })
    expect(rosterKittenVisual({
      parent: status('ongoing', 'children'),
      parentRunning: false,
    })).toEqual({ shell: 'plain', main: 'idle', sub: 'running', hasUnread: false })
    expect(rosterKittenVisual({
      parent: status('idle'),
      a2a: status('warning'),
    })).toEqual({ shell: 'plain', main: 'idle', sub: 'warning', hasUnread: false })
    expect(rosterKittenVisual({
      parent: status('idle'),
      a2a: status('error'),
    })).toEqual({ shell: 'plain', main: 'idle', sub: 'error', hasUnread: false })
    expect(rosterKittenVisual({
      parent: status('idle'),
      a2a: status('done'),
    })).toEqual({ shell: 'plain', main: 'idle', sub: 'unread', hasUnread: false })

    // Orthogonal: running parent + warning child shows BOTH running main icon and warning subtask bar.
    expect(rosterKittenVisual({
      shell: 'open',
      parent: status('ongoing'),
      a2a: status('warning'),
      parentRunning: true,
    })).toEqual({ shell: 'open', main: 'running', sub: 'warning', hasUnread: false })
  })

  it('enforces v4 SPEC §1.3 subtask bar priority: error > warning > running > unread > idle', () => {
    // Raw tasks & workers: failed beats waiting_for_user, running, and terminal.
    expect(resolveRosterSubState({
      tasks: [
        { jobId: 'j-warn', executionStatus: 'waiting_for_user' },
        { jobId: 'j-run', executionStatus: 'running' },
        { jobId: 'j-err', executionStatus: 'failed' },
      ],
    })).toBe('error')

    // Live task overrides roster worker with the same jobId.
    expect(resolveRosterSubState({
      tasks: [{ jobId: 'j-same', executionStatus: 'completed' }],
      workers: [{ jobId: 'j-same', executor: 'a2a', stage: 'failed' }],
    })).toBe('idle')

    expect(resolveRosterSubState({
      tasks: [{ jobId: 'j-warn', executionStatus: 'waiting_for_user' }],
      workers: [{ jobId: 'j-run', executor: 'a2a', stage: 'working' }],
    })).toBe('warning')

    expect(resolveRosterSubState({
      workers: [
        { jobId: 'j-arch', executor: 'a2a', stage: 'failed', archived: true },
        { jobId: 'j-dsh', executor: 'dsh', stage: 'working' },
      ],
      nativeChildrenRunning: true,
    })).toBe('running')

    expect(resolveRosterSubState({
      a2a: status('done'),
    })).toBe('unread')

    expect(resolveRosterSubState({})).toBe('idle')

    // Dismissed failed/blocked tasks no longer light up the error bar or status lamp.
    expect(resolveRosterSubState({
      tasks: [
        { jobId: 'j-fail-dismissed', executionStatus: 'failed', dismissed: true },
        { jobId: 'j-block-dismissed', executionStatus: 'blocked', dismissed: true },
      ],
    })).toBe('idle')
    const identityT = ((key: string) => key) as unknown as Parameters<typeof resolveA2ASubtaskStatus>[0]['t']
    expect(resolveA2ASubtaskStatus({
      tasks: [
        { jobId: 'j-fail-dismissed', executionStatus: 'failed', dismissed: true },
        { jobId: 'j-block-dismissed', executionStatus: 'blocked', dismissed: true },
      ],
      t: identityT,
    }).state).toBe('idle')
    expect(resolveA2ASubtaskStatus({
      tasks: [{ jobId: 'j-fail-live', executionStatus: 'failed' }],
      t: identityT,
    }).state).toBe('error')
  })

  it('decouples concurrent hasUnread sparkle strictly from explicitUnread, not plain completionUnread', () => {
    // Plain-text completionUnread without explicitUnread never lights up main or hasUnread.
    expect(rosterKittenVisual({
      parent: status('warning'),
      entry: { pendingInteraction: { kind: 'approval' }, completionUnread: true },
      tasks: [{ jobId: 'j-err', executionStatus: 'failed' }],
    })).toEqual({ shell: 'plain', main: 'warning', sub: 'error', hasUnread: false })

    expect(rosterKittenVisual({
      parent: status('ongoing'),
      parentRunning: true,
      entry: { running: true, completionUnread: true },
    })).toEqual({ shell: 'plain', main: 'running', sub: 'idle', hasUnread: false })

    expect(rosterKittenVisual({
      parent: status('idle'),
      entry: { running: false, completionUnread: true, completionFailed: false },
    })).toEqual({ shell: 'plain', main: 'idle', sub: 'idle', hasUnread: false })

    // Explicit unread lights up hasUnread when masked by warning or running.
    expect(rosterKittenVisual({
      parent: status('warning'),
      entry: { pendingInteraction: { kind: 'approval' }, completionUnread: true },
      tasks: [{ jobId: 'j-err', executionStatus: 'failed' }],
      explicitUnread: true,
    })).toEqual({ shell: 'plain', main: 'warning', sub: 'error', hasUnread: true })

    expect(rosterKittenVisual({
      parent: status('ongoing'),
      parentRunning: true,
      entry: { running: true, completionUnread: true },
      explicitUnread: true,
    })).toEqual({ shell: 'plain', main: 'running', sub: 'idle', hasUnread: true })

    // Idle parent with running native subagent AND explicitUnread keeps main=unread and sub=running.
    expect(rosterKittenVisual({
      parent: status('ongoing', 'children'),
      parentRunning: false,
      runningSubagentCount: 1,
      entry: { running: false, completionUnread: false, completionFailed: false },
      explicitUnread: true,
    })).toEqual({ shell: 'plain', main: 'unread', sub: 'running', hasUnread: false })

    // completionFailed still produces main=error with no redundant star.
    expect(rosterKittenVisual({
      parent: status('idle'),
      entry: { completionUnread: true, completionFailed: true },
    })).toEqual({ shell: 'plain', main: 'error', sub: 'idle', hasUnread: false })

    // No redundant star when main is already error or unread, unless explicitly overridden.
    expect(rosterKittenVisual({
      parent: status('error'),
      entry: { completionUnread: true, completionFailed: true },
      explicitUnread: true,
    }).hasUnread).toBe(false)
    expect(rosterKittenVisual({
      parent: status('done'),
      explicitUnread: true,
    }).hasUnread).toBe(false)
    expect(rosterKittenVisual({
      parent: status('idle'),
      hasUnread: true,
    }).hasUnread).toBe(true)
  })

  it('composes all 75 orthogonal combinations (3 shells × 5 main × 5 sub) plus unread indicator from the verified v4 sprite', () => {
    const expectedSymbols = [
      'r4-shell-plain-back', 'r4-shell-plain-front',
      'r4-shell-closed-back', 'r4-shell-closed-front',
      'r4-shell-open-back', 'r4-shell-open-front',
      'r4-head-idle', 'r4-head-running', 'r4-head-warning', 'r4-head-error', 'r4-head-unread',
      'r4-bar-idle', 'r4-bar-running', 'r4-bar-warning', 'r4-bar-error', 'r4-bar-unread',
      'r4-indicator-unread',
    ]
    for (const id of expectedSymbols) {
      expect(ROSTER_SPRITE_SYMBOL_IDS).toContain(id)
    }

    let count = 0
    for (const shell of ROSTER_KITTEN_SHELLS) {
      for (const main of ROSTER_KITTEN_MAIN_STATES) {
        for (const sub of ROSTER_KITTEN_SUB_STATES) {
          count += 1
          const off = composeRosterKittenLayers(shell, main, sub, false)
          expect(off).toContain('rk-layer-shell-back')
          expect(off).toContain('rk-layer-head')
          expect(off).toContain('rk-layer-shell-front')
          expect(off).toContain('rk-layer-bar')
          expect(off).not.toContain('rk-layer-unread')

          const on = composeRosterKittenLayers(shell, main, sub, true)
          expect(on).toContain('rk-layer-unread')
          expect(on).toContain('rk-unread-star')
        }
      }
    }
    expect(count).toBe(75)
  })

  it('ships verified v4 tokens and sprite with dual themes, reduced motion, no CDN, and no embedded styles', () => {
    const css = readFileSync(new URL('../src/client/dsh-roster-75-tokens.css', import.meta.url), 'utf8')
    expect(css).toContain('[data-theme="light"]')
    expect(css).toContain('[data-theme="dark"]')
    expect(css).toContain('@media (prefers-reduced-motion: reduce)')
    expect(css).toContain('.motion-reduced')
    expect(css).toContain('--rk-anim-play: paused')
    expect(css).not.toMatch(/https?:\/\//)

    const sprite = readFileSync(new URL('../src/client/kittens/r4/dsh-roster-75-sprite.svg', import.meta.url), 'utf8')
    expect(sprite).not.toContain('<style')
    expect(sprite).not.toMatch(/https?:\/\/(?!www\.w3\.org)/)
    expect(sprite).toContain('r4-emerald-back')
    expect(sprite).toContain('r4-porcelain-front')
    expect(sprite).toContain('r4-porcelain-open')
    expect(sprite).toContain('rk-spinner-arc')
    expect(sprite).toContain('rk-icon-warning')
    expect(sprite).toContain('rk-icon-error')
    expect(sprite).toContain('rk-icon-unread-info')
    expect(sprite).toContain('rk-unread-star')
  })
})
