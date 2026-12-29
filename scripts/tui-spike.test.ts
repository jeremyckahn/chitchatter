import { createServer } from 'node:net'

import { afterEach, describe, expect, test } from 'vitest'

import {
  startNodeProcess,
  startTuiSpike,
  TerminalProcess,
} from './tuiSpikeProcess.ts'

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer()

    server.on('error', reject)
    server.listen(0, () => {
      const address = server.address()

      server.close(() => {
        if (address && typeof address === 'object') resolve(address.port)
        else reject(new Error('No port was assigned'))
      })
    })
  })

describe('tui-spike', () => {
  const processes: TerminalProcess[] = []

  const track = (terminalProcess: TerminalProcess): TerminalProcess => {
    processes.push(terminalProcess)

    return terminalProcess
  }

  afterEach(async () => {
    await Promise.all(processes.splice(0).map(({ stop }) => stop()))
  })

  test('two terminals in the same room exchange messages', async () => {
    const port = await getFreePort()
    const tracker = track(
      startNodeProcess([
        'node_modules/bittorrent-tracker/bin/cmd.js',
        '--ws',
        '--port',
        String(port),
      ])
    )

    await tracker.waitForOutput('WebSocket tracker')

    const room = {
      roomId: 'tui-spike-test',
      trackerUrl: `ws://localhost:${port}`,
    }
    const alice = track(startTuiSpike({ ...room, username: 'Alice' }))
    const bob = track(startTuiSpike({ ...room, username: 'Bob' }))

    await Promise.all([
      alice.waitForOutput('* someone joined'),
      bob.waitForOutput('* someone joined'),
    ])

    alice.type('hello from Alice')
    await expect(
      bob.waitForOutput('): hello from Alice')
    ).resolves.toBeUndefined()

    bob.type('hello from Bob')
    await expect(
      alice.waitForOutput('): hello from Bob')
    ).resolves.toBeUndefined()
  }, 120_000)
})
