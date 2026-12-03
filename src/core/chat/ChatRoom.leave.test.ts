import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createInMemoryNetwork } from 'core/transport/InMemoryTransport'
import {
  setUpTestIdentities,
  Client,
  createClient,
  createDirectMessageRoom,
  settle,
  joinAll,
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  describe('leave', () => {
    it('stops processing transport traffic afterwards', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await bob.chatRoom.leave()

      await alice.chatRoom.sendMessage('anyone there?')
      await settle()

      expect(bob.chatRoom.getMessageLog()).toHaveLength(0)
    })

    it('is idempotent', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.leave()

      await expect(alice.chatRoom.leave()).resolves.toBeUndefined()
    })

    it('stops seeding the files it was offering', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 1 },
      ])

      await alice.chatRoom.leave()

      // An offer is only reachable while we are in the room, so leaving it
      // seeding forever achieves nothing.
      expect(alice.fileTransfer.rescindAll).toHaveBeenCalled()
    })

    describe('an offer that finishes only after the room was left', () => {
      const lateMagnet = `magnet:?xt=urn:btih:${'e'.repeat(40)}`

      /** Holds the next offer open until the returned function is called. */
      const holdNextOffer = (client: Client) => {
        let resolveOffer: (magnetURI: string) => void = () => {}

        vi.mocked(client.fileTransfer.offer).mockImplementationOnce(
          () =>
            new Promise<string>(resolve => {
              resolveOffer = resolve
            })
        )

        return () => resolveOffer(lateMagnet)
      }

      // `leave()` has already rescinded everything by the time the offer
      // resolves, so nothing else would ever end this torrent.
      it('stops seeding inline media instead of posting it', async () => {
        const alice = createClient(network, 0)

        await alice.chatRoom.join()

        const finishOffer = holdNextOffer(alice)
        const sending = alice.chatRoom.sendInlineMedia([
          { name: 'pic.png', type: 'image/png', size: 1 },
        ])

        await alice.chatRoom.leave()
        finishOffer()
        await sending

        expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(lateMagnet)
        expect(alice.chatRoom.getMessageLog()).toHaveLength(0)
      })

      it('stops seeding a file offer and reports that nothing was shared', async () => {
        const alice = createClient(network, 0)

        await alice.chatRoom.join()

        const finishOffer = holdNextOffer(alice)
        const offering = alice.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 1 },
        ])

        await alice.chatRoom.leave()
        finishOffer()

        await expect(offering).resolves.toBeUndefined()
        expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(lateMagnet)
      })
    })

    it('leaves the shared file transfer alone when a direct-message room closes', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      await aliceToBob.join()
      await aliceToBob.leave()

      // The DM room shares the group room's file transfer; rescinding here
      // would stop the group room's offers too.
      expect(alice.fileTransfer.rescindAll).not.toHaveBeenCalled()
    })
  })
})
