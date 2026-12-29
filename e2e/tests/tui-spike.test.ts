import { expect, test } from '@playwright/test'

import { startTuiSpike, TerminalProcess } from '../../scripts/tuiSpikeProcess'
import { getMessageInput, sendMessage } from '../helpers/test-helpers'

/**
 * Regression test for https://github.com/jeremyckahn/chitchatter/issues/617.
 *
 * `scripts/tui-spike.test.ts` covers two terminals talking to each other. This
 * covers a terminal talking to the real app, whose WebRTC stack is the
 * browser's rather than the one Node is given.
 */
test.describe('Terminal client', () => {
  test.describe.configure({ timeout: 90_000 })

  let terminal: TerminalProcess | null = null

  test.afterEach(async () => {
    await terminal?.stop()
    terminal = null
  })

  test('exchanges messages with a browser tab', async ({ page, baseURL }) => {
    const roomId = `tui-spike-${Date.now()}`

    await page.goto(`/public/${roomId}`)
    await expect(getMessageInput(page)).toBeVisible()

    terminal = startTuiSpike({
      roomId,
      trackerUrl: 'ws://localhost:8000',
      username: 'Terminal',
      url: baseURL,
    })
    await terminal.waitForOutput(`${baseURL}/public/${roomId}`)
    await terminal.waitForOutput('* someone joined')

    await sendMessage(page, 'hello from the browser')
    await terminal.waitForOutput(': hello from the browser')

    terminal.type('hello from the terminal')
    await expect(page.getByText('hello from the terminal')).toBeVisible()
  })
})
