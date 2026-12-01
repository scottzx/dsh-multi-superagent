// @vitest-environment jsdom
// The dedicated Group Chat workspace: reading width, localized shortcut hint, and send-button states.
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { GroupChatPage } from '../src/client/group-chat.tsx'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { settle, translator, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()

it('localizes the composer hint and only activates the send button once there is something to send', async () => {
  // No member is busy, so the composer shows the shortcut hint instead of a busy summary.
  const detail = server.teamDetails.team1!
  server.teamDetails.team1 = { ...detail, statuses: detail.statuses.map(status => ({ ...status, state: 'idle' as const, queued: 0 })) }
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  try {
    await act(async () => { root.render(<PanelProvider t={translator(zh)}><GroupChatPage teamId="team1" /></PanelProvider>) })
    await settle()
    const send = () => host.querySelector<HTMLButtonElement>('.dt-gc-send')!
    expect(host.querySelector('.dt-gc-track')).not.toBeNull()
    expect(host.querySelector('.dt-gc-composer-hint')?.textContent).toBe(zh.groupComposerHint)
    expect(send().disabled).toBe(true)
    expect(send().getAttribute('data-active')).toBeNull()
    await type(host.querySelector<HTMLTextAreaElement>('.dt-gc-textarea')!, '请看一下')
    expect(send().disabled).toBe(false)
    expect(send().getAttribute('data-active')).toBe('true')
    await act(async () => { send().click() })
    await settle()
    expect(server.requests.some(request => request.path === 'teams/team1/message' && request.method === 'POST')).toBe(true)
  } finally {
    act(() => { root.unmount() })
    host.remove()
  }
})
