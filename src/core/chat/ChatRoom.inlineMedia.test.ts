import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ChatRoomErrorContext, ChatRoomEvent } from 'core/chat/events'
import { MAX_INLINE_MEDIA_BYTES } from 'core/chat/inlineMediaPolicy'
import { PeerAction } from 'core/models/network'
import { isFileKey, isInlineMedia } from 'core/models/chat'
import {
  createInMemoryNetwork,
  InMemoryTransport,
} from 'core/transport/InMemoryTransport'
import { ActionNamespace, DataPayload } from 'core/transport/types'
import { itemAt } from 'test-utils/itemAt'
import {
  setUpTestIdentities,
  magnetFor,
  Client,
  createClient,
  createDirectMessageRoom,
  waitFor,
  offeredKey,
  settle,
  joinAll,
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  describe('inline media', () => {
    const photo = [{ name: 'a.png', type: 'image/png', size: 1 }]

    it('delivers the key the media was encrypted with', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.sendInlineMedia(photo)
      await settle()

      const expected = {
        magnetURI: magnetFor('peer-0'),
        fileKey: offeredKey(alice),
      }

      expect(itemAt(alice.chatRoom.getMessageLog(), 0)).toMatchObject(expected)
      expect(itemAt(bob.chatRoom.getMessageLog(), 0)).toMatchObject(expected)
    })

    it('hands the key to a peer joining a public room, via backfill', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.sendInlineMedia(photo)
      await settle()

      const carol = createClient(network, 2)

      await carol.chatRoom.join()
      await waitFor(
        () => carol.chatRoom.getMessageLog().length === 1,
        'carol to receive the backfilled transcript'
      )

      expect(itemAt(carol.chatRoom.getMessageLog(), 0)).toMatchObject({
        magnetURI: magnetFor('peer-0'),
        fileKey: offeredKey(alice),
      })
    })

    it.each([
      [
        'a video, which cannot be previewed',
        [{ name: 'holiday.mp4', type: 'video/mp4', size: 250_000_000 }],
      ],
      [
        'images over the byte limit together',
        [
          { name: 'a.png', type: 'image/png', size: MAX_INLINE_MEDIA_BYTES },
          { name: 'b.png', type: 'image/png', size: 1 },
        ],
      ],
    ])(
      'refuses to post %s as inline media, and reports it',
      async (_description, files) => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)
        const onError = vi.fn()

        await joinAll(alice, bob)
        alice.chatRoom.on(ChatRoomEvent.ERROR, onError)

        await alice.chatRoom.sendInlineMedia(files)
        await settle()

        // Receivers would refuse it anyway, so nothing is seeded or posted.
        expect(alice.fileTransfer.offer).not.toHaveBeenCalled()
        expect(alice.chatRoom.getMessageLog()).toEqual([])
        expect(bob.chatRoom.getMessageLog()).toEqual([])
        expect(itemAt(onError.mock.calls, 0)[0]).toMatchObject({
          context: ChatRoomErrorContext.SEND_INLINE_MEDIA,
        })
      }
    )

    it('drops inline media that carries no usable key', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const legacyPeer = new InMemoryTransport(network, 'peer-9')
      const [sendInlineMedia] = legacyPeer.makeAction<DataPayload>(
        PeerAction.MEDIA_MESSAGE,
        ActionNamespace.GROUP
      )

      await sendInlineMedia({
        id: 'legacy',
        authorId: 'user-9',
        timeSent: 0,
        magnetURI: magnetFor('legacy'),
      })
      await settle()

      expect(alice.chatRoom.getMessageLog()).toEqual([])
      expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
        'Ignored a malformed inline media message from peer peer-9'
      )
    })
  })

  describe('inline media persistence', () => {
    const image = { name: 'a.png', type: 'image/png', size: 1 }

    it('keeps seeding inline media after its sender leaves the room', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await bob.chatRoom.sendInlineMedia([image])
      await settle()

      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)

      bob.transport.leaveRoom()
      await settle()

      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
      expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
    })

    // What sharing an image through the file button does: a file offer and a
    // separate inline-media message. The mock hands out one magnet per peer
    // whatever it is given; a real file transfer encrypts with the key, so two
    // keys give two torrents, and these tests need that. They are what the
    // handling of `isAllInlineMedia` rests on: the image is in the room as two
    // torrents, and the offer's can end without touching the transcript's.
    describe('when an image is shared through the file button', () => {
      /** A file transfer whose magnet depends on the key, as a real one does. */
      const deriveMagnetFromKey = (client: Client) => {
        vi.mocked(client.fileTransfer.offer).mockImplementation(
          async (_files, fileKey) => magnetFor(fileKey)
        )
      }

      it('posts the image into the transcript under a key of its own', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)

        deriveMagnetFromKey(bob)

        await joinAll(alice, bob)

        await bob.chatRoom.offerFiles([image])
        await bob.chatRoom.sendInlineMedia([image])
        await settle()

        const [offerKey, mediaKey] = [offeredKey(bob, 0), offeredKey(bob, 1)]

        expect(isFileKey(offerKey)).toBe(true)
        expect(isFileKey(mediaKey)).toBe(true)
        expect(offerKey).not.toBe(mediaKey)

        const offer = alice.chatRoom.getFileOffers()['peer-1']
        const [media] = alice.chatRoom.getMessageLog().filter(isInlineMedia)

        expect(offer?.magnetURI).toBe(magnetFor(offerKey))
        expect(media?.magnetURI).toBe(magnetFor(mediaKey))
        expect(offer?.magnetURI).not.toBe(media?.magnetURI)
      })

      it('ends the offer when sharing stops, and leaves the image in the transcript seeded', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)

        deriveMagnetFromKey(bob)

        await joinAll(alice, bob)

        await bob.chatRoom.offerFiles([image])
        await bob.chatRoom.sendInlineMedia([image])
        await settle()

        const offerMagnet = magnetFor(offeredKey(bob, 0))
        const mediaMagnet = magnetFor(offeredKey(bob, 1))

        await bob.chatRoom.rescindFileOffer()
        await settle()

        expect(alice.chatRoom.getMessageLog()).toHaveLength(1)

        for (const { fileTransfer } of [alice, bob]) {
          expect(fileTransfer.rescind).toHaveBeenCalledWith(offerMagnet)
          expect(fileTransfer.rescind).not.toHaveBeenCalledWith(mediaMagnet)
        }
      })
    })

    it('keeps seeding inline media from a direct-message conversation after its correspondent leaves', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')
      const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

      await joinAll(alice, bob)
      await aliceToBob.join()
      await bobToAlice.join()

      await bobToAlice.sendInlineMedia([image])
      await settle()

      expect(aliceToBob.getMessageLog()).toHaveLength(1)

      // The registry forwards the group room's departures to the conversation.
      aliceToBob.notifyPeerLeft('peer-1')
      await settle()

      expect(aliceToBob.getMessageLog()).toHaveLength(1)
      expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
    })
  })
})
