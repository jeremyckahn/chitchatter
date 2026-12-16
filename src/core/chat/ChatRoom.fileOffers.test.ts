import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DownloadOrigin } from 'core/adapters/types'
import { inlineMediaDownloadLimits } from 'core/chat/inlineMediaPolicy'
import { ChatRoomErrorContext, ChatRoomEvent } from 'core/chat/events'
import { PeerAction } from 'core/models/network'
import {
  FileOfferMetadata,
  isFileKey,
  isInlineMedia,
  UnsentInlineMedia,
} from 'core/models/chat'
import {
  createInMemoryNetwork,
  InMemoryTransport,
} from 'core/transport/InMemoryTransport'
import { ActionNamespace, DataPayload } from 'core/transport/types'
import { itemAt } from 'test-utils/itemAt'
import {
  setUpTestIdentities,
  userIds,
  roomId,
  peerFileKey,
  magnetFor,
  alternateMagnetFor,
  createClient,
  createDirectMessageRoom,
  offeredKey,
  settle,
  joinAll,
  failFileOfferSend,
  waitFor,
  signAs,
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  describe('file offers', () => {
    it('propagates an offer to peers and records it against the offering peer', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const onOfferChange = vi.fn()

      bob.chatRoom.on(ChatRoomEvent.FILE_OFFER_CHANGE, onOfferChange)

      await alice.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 10 },
      ])
      await settle()

      const fileKey = offeredKey(alice)

      expect(onOfferChange).toHaveBeenCalledTimes(1)
      expect(bob.chatRoom.getFileOffers()['peer-0']).toEqual({
        magnetURI: magnetFor('peer-0'),
        fileKey,
        isAllInlineMedia: false,
      })
      expect(itemAt(bob.chatRoom.getPeers(), 0).offeredFile).toEqual({
        magnetURI: magnetFor('peer-0'),
        fileKey,
      })
    })

    it('leaves the peers snapshot alone when an offer is repeated', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 10 },
      ])
      await settle()

      const peersBefore = bob.chatRoom.getPeers()
      const offer = bob.chatRoom.getFileOffers()['peer-0']

      // What alice's greeting does when it reaches a peer that already has
      // the offer.
      const [resend] = alice.transport.makeAction<DataPayload>(
        PeerAction.FILE_OFFER,
        ActionNamespace.GROUP
      )

      await resend({ ...offer })
      await settle()

      expect(bob.chatRoom.getPeers()).toBe(peersBefore)
    })

    it('encrypts each offer with a fresh random key rather than the room id', async () => {
      const alice = createClient(network, 0, { password: 'hunter2' })

      await alice.chatRoom.join()

      const files = [{ name: 'doc.pdf', type: 'application/pdf', size: 10 }]

      await alice.chatRoom.offerFiles(files)
      await alice.chatRoom.rescindFileOffer()
      await alice.chatRoom.offerFiles(files)

      const [first, second] = [offeredKey(alice, 0), offeredKey(alice, 1)]

      expect(isFileKey(first)).toBe(true)
      expect(isFileKey(second)).toBe(true)
      expect(first).not.toBe(second)
      expect([first, second]).not.toContain(roomId)
      expect([first, second]).not.toContain('hunter2')
    })

    it('ignores an offer that carries no usable key', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const onOfferChange = vi.fn()

      alice.chatRoom.on(ChatRoomEvent.FILE_OFFER_CHANGE, onOfferChange)

      // What a peer on an older version sends: the key used to be the room id,
      // so there was no key in the offer.
      const legacyPeer = new InMemoryTransport(network, 'peer-9')
      const [sendFileOffer] = legacyPeer.makeAction<DataPayload>(
        PeerAction.FILE_OFFER,
        ActionNamespace.GROUP
      )

      await sendFileOffer({
        magnetURI: magnetFor('legacy'),
        isAllInlineMedia: false,
      })
      await sendFileOffer({
        magnetURI: magnetFor('short-key'),
        fileKey: 'guessable',
        isAllInlineMedia: false,
      })
      await settle()

      expect(onOfferChange).not.toHaveBeenCalled()
      expect(alice.chatRoom.getFileOffers()).toEqual({})
      expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
        'Ignored a malformed file offer from peer peer-9'
      )
    })

    it('clears the offer on both sides when it is rescinded', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 10 },
      ])
      await settle()

      await alice.chatRoom.rescindFileOffer()
      await settle()

      expect(bob.chatRoom.getFileOffers()).toEqual({})
      expect(itemAt(bob.chatRoom.getPeers(), 0).offeredFile).toBeNull()
      expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
        magnetFor('peer-0')
      )
    })

    it('rescinds an all-inline-media offer like any other', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      await alice.chatRoom.offerFiles([
        { name: 'a.png', type: 'image/png', size: 1 },
      ])
      await alice.chatRoom.rescindFileOffer()

      expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
        magnetFor('peer-0')
      )
    })

    // Anyone can post an inline-media message naming a magnet they have seen.
    // If the sharer's own rescind deferred to the transcript, as a receiver's
    // does, that would be a way to keep a file seeding after its owner asked
    // to stop sharing it.
    it("rescinds the sharer's own offer even when a peer has posted its magnet as inline media", async () => {
      const alice = createClient(network, 0)
      const mallory = createClient(network, 1)

      vi.mocked(mallory.fileTransfer.offer).mockImplementation(async () =>
        magnetFor('peer-0')
      )

      await joinAll(alice, mallory)

      await alice.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 10 },
      ])
      await mallory.chatRoom.sendInlineMedia([
        { name: 'a.png', type: 'image/png', size: 1 },
      ])
      await settle()

      expect(alice.chatRoom.getMessageLog().filter(isInlineMedia)).toHaveLength(
        1
      )

      await alice.chatRoom.rescindFileOffer()

      expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
        magnetFor('peer-0')
      )
    })

    it('re-sends a standing offer to a peer that joins later', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 10 },
      ])

      const bob = createClient(network, 1)

      await bob.chatRoom.join()
      await settle()

      // Without the key the late joiner would see the offer and be unable to
      // decrypt it.
      expect(bob.chatRoom.getFileOffers()['peer-0']).toMatchObject({
        magnetURI: magnetFor('peer-0'),
        fileKey: offeredKey(alice),
      })
    })

    it('drops a departing peer offer and rescinds it', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await bob.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 10 },
      ])
      await settle()

      bob.transport.leaveRoom()
      await settle()

      expect(alice.chatRoom.getFileOffers()).toEqual({})
      expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
        magnetFor('peer-1')
      )
    })

    it('tells subscribers an offer is gone when the peer leaves', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await bob.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 10 },
      ])
      await settle()

      const onOfferChange = vi.fn()

      alice.chatRoom.on(ChatRoomEvent.FILE_OFFER_CHANGE, onOfferChange)

      bob.transport.leaveRoom()
      await settle()

      // Every other mutation of this snapshot announces itself, and
      // `useChatRoomFileOffers` re-reads on nothing else — removing an offer
      // silently leaves a subscriber holding a departed peer's.
      expect(onOfferChange).toHaveBeenCalledTimes(1)
      expect(alice.chatRoom.getFileOffers()).toEqual({})
    })

    describe("a peer replaying another peer's magnet URI", () => {
      /**
       * Sends raw file-offer frames the way a hostile client would: nothing in
       * the protocol stops a peer writing any magnet URI it has seen.
       */
      const createForger = async (
        index: number,
        namespace: ActionNamespace = ActionNamespace.GROUP
      ) => {
        const transport = new InMemoryTransport(network, `peer-${index}`)
        const [send] = transport.makeAction<FileOfferMetadata | null>(
          PeerAction.FILE_OFFER,
          namespace
        )

        return {
          transport,
          offer: (magnetURI: string, isAllInlineMedia = false) =>
            send({ magnetURI, fileKey: peerFileKey, isAllInlineMedia }),
          withdraw: () => send(null),
        }
      }

      it("does not destroy the sharer's own torrent", async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)

        await joinAll(alice, bob)

        await alice.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 10 },
        ])
        await settle()

        const mallory = await createForger(2)

        await mallory.offer(magnetFor('peer-0'))
        await mallory.withdraw()
        await settle()

        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()
        // Still Alice's own offer, key and all: a replayed magnet is filed
        // under the replaying peer, so it cannot swap in a key of its own.
        expect(bob.chatRoom.getFileOffers()).toEqual({
          'peer-0': {
            magnetURI: magnetFor('peer-0'),
            fileKey: offeredKey(alice),
            isAllInlineMedia: false,
          },
        })
      })

      it('does not destroy inline media in the transcript, whatever flag the peer sends', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)

        await joinAll(alice, bob)

        await alice.chatRoom.sendInlineMedia([
          { name: 'a.png', type: 'image/png', size: 1 },
        ])
        await settle()

        // Bob renders the inline media entry, downloading it as inline media.
        await bob.fileTransfer.download(
          magnetFor('peer-0'),
          offeredKey(alice),
          {
            origin: DownloadOrigin.INLINE_MEDIA,
            limits: inlineMediaDownloadLimits,
          }
        )

        const mallory = await createForger(2)

        await mallory.offer(magnetFor('peer-0'), false)
        await mallory.withdraw()
        await settle()

        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()
      })

      it('does not destroy a torrent when the claiming peer leaves instead of withdrawing', async () => {
        const alice = createClient(network, 0)

        await alice.chatRoom.join()
        await alice.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 10 },
        ])

        const mallory = await createForger(2)

        await mallory.offer(magnetFor('peer-0'))
        mallory.transport.leaveRoom()
        await settle()

        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
      })

      // A direct-message room is a separate ChatRoom with its own state, but it
      // shares the group room's file transfer, so a `rescind` it issues
      // destroys the same torrent. The protections have to hold across rooms.
      describe('through a direct-message room', () => {
        it('does not destroy a torrent the group room is sharing', async () => {
          const alice = createClient(network, 0)
          const aliceToMallory = createDirectMessageRoom(alice, 0, 'peer-2')

          await alice.chatRoom.join()
          await aliceToMallory.join()
          await alice.chatRoom.offerFiles([
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])

          const mallory = await createForger(2, ActionNamespace.DIRECT_MESSAGE)

          await mallory.offer(magnetFor('peer-0'))
          await mallory.withdraw()
          await settle()

          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it('does not destroy a torrent a direct-message room is sharing, when claimed in the group room', async () => {
          const alice = createClient(network, 0)
          const aliceToMallory = createDirectMessageRoom(alice, 0, 'peer-1')

          await alice.chatRoom.join()
          await aliceToMallory.join()
          await aliceToMallory.offerFiles([
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])

          const mallory = await createForger(1)

          await mallory.offer(magnetFor('peer-0'))
          await mallory.withdraw()
          await settle()

          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it('does not stop seeding inline media from a direct-message transcript, when its author claims it in the group room', async () => {
          const alice = createClient(network, 0)
          const mallory = createClient(network, 2)
          const aliceToMallory = createDirectMessageRoom(alice, 0, 'peer-2')
          const malloryToAlice = createDirectMessageRoom(mallory, 2, 'peer-0')

          await alice.chatRoom.join()
          await aliceToMallory.join()
          await malloryToAlice.join()

          // Mallory sends Alice an image in the DM. Alice downloads and seeds
          // it as inline media, so it persists for her even if Mallory leaves.
          // The magnet is in the DM transcript only: the group room has never
          // heard of it.
          await malloryToAlice.sendInlineMedia([
            { name: 'a.png', type: 'image/png', size: 1 },
          ])
          await settle()

          await alice.fileTransfer.download(
            magnetFor('peer-2'),
            offeredKey(mallory),
            {
              origin: DownloadOrigin.INLINE_MEDIA,
              limits: inlineMediaDownloadLimits,
            }
          )

          expect(aliceToMallory.getMessageLog()).toHaveLength(1)
          expect(alice.chatRoom.getMessageLog()).toHaveLength(0)

          // Mallory knows the magnet, having authored it, and names it in a
          // group file offer before withdrawing it.
          const [send] = mallory.transport.makeAction<FileOfferMetadata | null>(
            PeerAction.FILE_OFFER,
            ActionNamespace.GROUP
          )

          await send({
            magnetURI: magnetFor('peer-2'),
            fileKey: peerFileKey,
            isAllInlineMedia: false,
          })
          await send(null)
          await settle()

          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it("does not stop re-seeding a file the client downloaded, on a direct-message peer's say-so", async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)
          const bobToMallory = createDirectMessageRoom(bob, 1, 'peer-2')

          await joinAll(alice, bob)
          await bobToMallory.join()

          // Bob downloaded Alice's file, so his client is seeding it too: the
          // mock reports every magnet as being offered.
          await alice.chatRoom.offerFiles([
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])
          await settle()

          const mallory = await createForger(2, ActionNamespace.DIRECT_MESSAGE)

          await mallory.offer(magnetFor('peer-0'))
          await mallory.withdraw()
          await settle()

          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()
        })
      })

      describe("the accepted cost of not rescinding on a direct-message peer's say-so", () => {
        it('drops a withdrawn direct-message offer from the room without stopping the seed', async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)
          const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')
          const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

          await joinAll(alice, bob)
          await aliceToBob.join()
          await bobToAlice.join()

          await aliceToBob.offerFiles([
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])
          await settle()

          expect(Object.keys(bobToAlice.getFileOffers())).toEqual(['peer-0'])

          await aliceToBob.rescindFileOffer()
          await settle()

          // The offer is gone for the UI, but Bob keeps seeding what he may
          // have downloaded until he leaves the group room.
          expect(bobToAlice.getFileOffers()).toEqual({})
          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()
        })
      })

      it('does not stop a re-seed while the real owner still offers the file', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)

        await joinAll(alice, bob)

        // Alice re-seeds Bob's file (the mock reports every magnet as being
        // offered), so nothing but the ownership rules stands between Mallory
        // and her copy.
        await bob.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 10 },
        ])
        await settle()

        const mallory = await createForger(2)

        await mallory.offer(magnetFor('peer-1'))
        await settle()

        // The claim is shown like any offer: it cannot be told apart from the
        // owner announcing again, and downloading it works either way.
        expect(Object.keys(alice.chatRoom.getFileOffers()).sort()).toEqual([
          'peer-1',
          'peer-2',
        ])

        await mallory.withdraw()
        await settle()

        expect(Object.keys(alice.chatRoom.getFileOffers())).toEqual(['peer-1'])
        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
      })

      it('stops the re-seed once the last peer offering the file is gone', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)

        await joinAll(alice, bob)

        await bob.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 10 },
        ])
        await settle()

        const mallory = await createForger(2)

        await mallory.offer(magnetFor('peer-1'))
        await settle()

        bob.transport.leaveRoom()
        await settle()

        // Mallory still stands behind the file, so the seed stays.
        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()

        await mallory.withdraw()
        await settle()

        expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
          magnetFor('peer-1')
        )
      })

      describe('a file announced as inline media', () => {
        const image = { name: 'a.png', type: 'image/png', size: 1 }

        it('is recorded with the flag its peer sent', async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)

          await joinAll(alice, bob)

          await bob.chatRoom.offerFiles([image])
          await settle()

          expect(alice.chatRoom.getFileOffers()['peer-1']).toEqual({
            magnetURI: magnetFor('peer-1'),
            fileKey: offeredKey(bob),
            isAllInlineMedia: true,
          })
        })

        // The flag is the offering peer's to write, and nothing is kept
        // seeded on its say-so.
        it('is let go of by a receiver when its offer ends, like any other file', async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)

          await joinAll(alice, bob)

          // Alice re-seeds what Bob offered: the mock reports every magnet as
          // being offered.
          await bob.chatRoom.offerFiles([image])
          await settle()

          bob.transport.leaveRoom()
          await settle()

          expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
            magnetFor('peer-1')
          )
        })

        it('keeps being seeded by a receiver whose transcript shows it, after its owner leaves and the offer is replayed', async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)

          await joinAll(alice, bob)

          // One magnet per peer in the mock, so the offer and the transcript
          // entry are the same torrent. Alice downloads it as inline media.
          await bob.chatRoom.offerFiles([image])
          await bob.chatRoom.sendInlineMedia([image])
          await settle()

          await alice.fileTransfer.download(
            magnetFor('peer-1'),
            offeredKey(bob, 1),
            {
              origin: DownloadOrigin.INLINE_MEDIA,
              limits: inlineMediaDownloadLimits,
            }
          )

          bob.transport.leaveRoom()
          await settle()

          const mallory = await createForger(2)

          await mallory.offer(magnetFor('peer-1'), false)
          await mallory.withdraw()
          await settle()

          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        })
      })

      describe("a false inline media flag on another peer's file", () => {
        const document = { name: 'doc.pdf', type: 'application/pdf', size: 10 }

        /** Alice shares a document, which Bob then re-seeds. */
        const shareDocument = async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)

          await joinAll(alice, bob)
          await alice.chatRoom.offerFiles([document])
          await settle()

          return { alice, bob }
        }

        it('lets a receiver stop seeding once the owner has withdrawn and the claimant has left', async () => {
          const { alice, bob } = await shareDocument()
          const mallory = await createForger(2)

          await mallory.offer(magnetFor('peer-0'), true)
          await settle()

          // Recorded as sent. It decides nothing about the seed.
          expect(bob.chatRoom.getFileOffers()['peer-2']).toEqual({
            magnetURI: magnetFor('peer-0'),
            fileKey: peerFileKey,
            isAllInlineMedia: true,
          })

          await alice.chatRoom.rescindFileOffer()
          await settle()

          // Mallory still stands behind the file, as any claimant would.
          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()

          mallory.transport.leaveRoom()
          await settle()

          expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(
            magnetFor('peer-0')
          )
        })

        it('lets a receiver stop seeding when the claimant withdraws before the owner', async () => {
          const { alice, bob } = await shareDocument()
          const mallory = await createForger(2)

          await mallory.offer(magnetFor('peer-0'), true)
          await mallory.withdraw()
          await settle()

          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()

          await alice.chatRoom.rescindFileOffer()
          await settle()

          expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(
            magnetFor('peer-0')
          )
        })

        it('does not pin the file when the claimant repeats it after the owner has withdrawn', async () => {
          const { alice, bob } = await shareDocument()
          const mallory = await createForger(2)

          await mallory.offer(magnetFor('peer-0'), true)
          await settle()
          await alice.chatRoom.rescindFileOffer()
          await settle()

          await mallory.offer(magnetFor('peer-0'), true)
          await settle()

          mallory.transport.leaveRoom()
          await settle()

          expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(
            magnetFor('peer-0')
          )
        })

        it('does not pin the file from a second claimant either', async () => {
          const { alice, bob } = await shareDocument()
          const mallory = await createForger(2)
          const accomplice = await createForger(3)

          await mallory.offer(magnetFor('peer-0'), true)
          await settle()
          await alice.chatRoom.rescindFileOffer()
          await settle()

          await accomplice.offer(magnetFor('peer-0'), true)
          await settle()
          mallory.transport.leaveRoom()
          await settle()

          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()

          accomplice.transport.leaveRoom()
          await settle()

          expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(
            magnetFor('peer-0')
          )
        })

        // Moving on to another file ends a claim as a withdrawal would. If the
        // document kept seeding through that, no later withdrawal or
        // departure would name it and it would be pinned after all.
        it('ends the seed when the claimant moves on to another file', async () => {
          const { alice, bob } = await shareDocument()
          const mallory = await createForger(2)

          await mallory.offer(magnetFor('peer-0'), true)
          await settle()
          await alice.chatRoom.rescindFileOffer()
          await settle()

          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()

          await mallory.offer(magnetFor('elsewhere'))
          await settle()

          // The last offer of the document ended there, so the seed did too.
          expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(
            magnetFor('peer-0')
          )
        })

        // Which of the claim and the owner's offer a receiver hears first
        // makes no difference, in either order.
        it('does not pin the file on a receiver that heard the flagged claim before the owner', async () => {
          const bob = createClient(network, 1)

          await bob.chatRoom.join()

          const mallory = await createForger(2)
          const owner = await createForger(0)

          await mallory.offer(magnetFor('peer-0'), true)
          await owner.offer(magnetFor('peer-0'), false)
          await settle()

          await owner.withdraw()
          await settle()

          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()

          mallory.transport.leaveRoom()
          await settle()

          expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(
            magnetFor('peer-0')
          )
        })

        it("leaves the owner's own flag as sent when an unflagged claim arrived first", async () => {
          const bob = createClient(network, 1)

          await bob.chatRoom.join()

          const mallory = await createForger(2)
          const owner = await createForger(0)

          await mallory.offer(magnetFor('peer-0'), false)
          await owner.offer(magnetFor('peer-0'), true)
          await settle()

          expect(bob.chatRoom.getFileOffers()['peer-0']?.isAllInlineMedia).toBe(
            true
          )
          expect(bob.chatRoom.getFileOffers()['peer-2']?.isAllInlineMedia).toBe(
            false
          )
        })
      })

      describe('a peer that replaces its offer with another file', () => {
        it('ends the seed of the file it was offering, as a withdrawal would', async () => {
          const bob = createClient(network, 1)

          await bob.chatRoom.join()

          const owner = await createForger(0)

          await owner.offer(magnetFor('first'))
          await owner.offer(magnetFor('second'))
          await settle()

          expect(bob.fileTransfer.rescind).toHaveBeenCalledTimes(1)
          expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(
            magnetFor('first')
          )
          expect(bob.chatRoom.getFileOffers()['peer-0']?.magnetURI).toBe(
            magnetFor('second')
          )
        })

        it('leaves the seed alone when it only announces the same file again', async () => {
          const bob = createClient(network, 1)

          await bob.chatRoom.join()

          const owner = await createForger(0)

          await owner.offer(magnetFor('first'))
          await owner.offer(magnetFor('first'))
          await settle()

          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it('leaves the seed alone while another peer still offers the file', async () => {
          const bob = createClient(network, 1)

          await bob.chatRoom.join()

          const owner = await createForger(0)
          const other = await createForger(2)

          await owner.offer(magnetFor('first'))
          await other.offer(magnetFor('first'))
          await owner.offer(magnetFor('second'))
          await settle()

          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it("does not destroy the sharer's own torrent when a claim on it is replaced", async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)

          await joinAll(alice, bob)
          await alice.chatRoom.offerFiles([
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])
          await settle()

          const mallory = await createForger(2)

          await mallory.offer(magnetFor('peer-0'))
          await mallory.offer(magnetFor('elsewhere'))
          await settle()

          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it('ends the seed of a file announced as inline media too', async () => {
          const bob = createClient(network, 1)

          await bob.chatRoom.join()

          const owner = await createForger(0)

          await owner.offer(magnetFor('first'), true)
          await owner.offer(magnetFor('second'))
          await settle()

          expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(
            magnetFor('first')
          )
        })

        it("leaves inline media in this room's transcript seeded", async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)

          await joinAll(alice, bob)

          await alice.chatRoom.sendInlineMedia([
            { name: 'a.png', type: 'image/png', size: 1 },
          ])
          await settle()

          await bob.fileTransfer.download(
            magnetFor('peer-0'),
            offeredKey(alice),
            {
              origin: DownloadOrigin.INLINE_MEDIA,
              limits: inlineMediaDownloadLimits,
            }
          )

          expect(bob.chatRoom.getMessageLog()).toHaveLength(1)

          // Alice offers the magnet her image was posted under, unflagged, and
          // then moves on to another file.
          const [send] = alice.transport.makeAction<FileOfferMetadata | null>(
            PeerAction.FILE_OFFER,
            ActionNamespace.GROUP
          )

          await send({
            magnetURI: magnetFor('peer-0'),
            fileKey: peerFileKey,
            isAllInlineMedia: false,
          })
          await send({
            magnetURI: magnetFor('elsewhere'),
            fileKey: peerFileKey,
            isAllInlineMedia: false,
          })
          await settle()

          expect(bob.chatRoom.getFileOffers()['peer-0']?.magnetURI).toBe(
            magnetFor('elsewhere')
          )
          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it('protects transcript inline media when a peer withdraws or replaces an offer under an alternate magnet spelling', async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)

          await joinAll(alice, bob)

          await alice.chatRoom.sendInlineMedia([
            { name: 'a.png', type: 'image/png', size: 1 },
          ])
          await settle()

          const offered = magnetFor('peer-0')
          const alternate = alternateMagnetFor('peer-0')

          await bob.fileTransfer.download(offered, offeredKey(alice), {
            origin: DownloadOrigin.INLINE_MEDIA,
            limits: inlineMediaDownloadLimits,
          })

          const [send] = alice.transport.makeAction<FileOfferMetadata | null>(
            PeerAction.FILE_OFFER,
            ActionNamespace.GROUP
          )

          await send({
            magnetURI: offered,
            fileKey: peerFileKey,
            isAllInlineMedia: false,
          })
          await send({
            magnetURI: alternate,
            fileKey: peerFileKey,
            isAllInlineMedia: false,
          })
          await send(null)
          await settle()

          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it('leaves inline media from a direct-message transcript seeded, when its author replaces a group offer of it', async () => {
          const alice = createClient(network, 0)
          const mallory = createClient(network, 2)
          const aliceToMallory = createDirectMessageRoom(alice, 0, 'peer-2')
          const malloryToAlice = createDirectMessageRoom(mallory, 2, 'peer-0')

          await alice.chatRoom.join()
          await aliceToMallory.join()
          await malloryToAlice.join()

          // The image is in the DM transcript only: the group room has never
          // heard of its magnet.
          await malloryToAlice.sendInlineMedia([
            { name: 'a.png', type: 'image/png', size: 1 },
          ])
          await settle()

          await alice.fileTransfer.download(
            magnetFor('peer-2'),
            offeredKey(mallory),
            {
              origin: DownloadOrigin.INLINE_MEDIA,
              limits: inlineMediaDownloadLimits,
            }
          )

          expect(aliceToMallory.getMessageLog()).toHaveLength(1)
          expect(alice.chatRoom.getMessageLog()).toHaveLength(0)

          const [send] = mallory.transport.makeAction<FileOfferMetadata | null>(
            PeerAction.FILE_OFFER,
            ActionNamespace.GROUP
          )

          await send({
            magnetURI: magnetFor('peer-2'),
            fileKey: peerFileKey,
            isAllInlineMedia: false,
          })
          await send({
            magnetURI: magnetFor('elsewhere'),
            fileKey: peerFileKey,
            isAllInlineMedia: false,
          })
          await settle()

          expect(alice.chatRoom.getFileOffers()['peer-2']?.magnetURI).toBe(
            magnetFor('elsewhere')
          )
          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it('does not stop a seed when the offer is replaced in a direct-message room', async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)
          const bobToMallory = createDirectMessageRoom(bob, 1, 'peer-2')

          await joinAll(alice, bob)
          await bobToMallory.join()

          // Bob re-seeds Alice's file for the group: the mock reports every
          // magnet as being offered.
          await alice.chatRoom.offerFiles([
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])
          await settle()

          const mallory = await createForger(2, ActionNamespace.DIRECT_MESSAGE)

          await mallory.offer(magnetFor('peer-0'))
          await mallory.offer(magnetFor('elsewhere'))
          await settle()

          expect(bobToMallory.getFileOffers()['peer-2']?.magnetURI).toBe(
            magnetFor('elsewhere')
          )
          expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()
        })
      })

      it('keeps the file available when its owner reconnects under a new peer id before the old one is gone', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)

        await joinAll(alice, bob)

        // Alice re-seeds what Bob offered: the mock reports every magnet as
        // being offered.
        await bob.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 10 },
        ])
        await settle()

        // Bob's connection comes back under a new peer id while the transport
        // still lists the old one, so the same file is announced twice.
        const returning = await createForger(5)

        await returning.offer(magnetFor('peer-1'))
        await settle()

        bob.transport.leaveRoom()
        await settle()

        expect(alice.chatRoom.getFileOffers()['peer-5']).toEqual({
          magnetURI: magnetFor('peer-1'),
          fileKey: peerFileKey,
          isAllInlineMedia: false,
        })
        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
      })

      it('still lets a peer rejoin and offer the same file after its old session left', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)

        await joinAll(alice, bob)

        await bob.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 10 },
        ])
        await settle()

        bob.transport.leaveRoom()
        await settle()

        const returning = await createForger(5)

        await returning.offer(magnetFor('peer-1'))
        await settle()

        expect(alice.chatRoom.getFileOffers()['peer-5']).toEqual({
          magnetURI: magnetFor('peer-1'),
          fileKey: peerFileKey,
          isAllInlineMedia: false,
        })
      })
    })

    it('stops seeding a file the room was never told about', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      failFileOfferSend(alice.transport)

      await joinAll(alice, bob)

      await expect(
        alice.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 10 },
        ])
      ).rejects.toThrow('send failed')

      // The torrent exists by the time the broadcast fails. Left seeding, it
      // would be handed to every future joiner by `greetPeer` while the UI
      // reports the share as failed and offers no way to stop it.
      expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
        magnetFor('peer-0')
      )
      expect(alice.chatRoom.getSelfFileOfferMagnetUri()).toBeNull()

      const carol = createClient(network, 2)

      await carol.chatRoom.join()
      await waitFor(
        () => alice.chatRoom.getPeers().length === 2,
        'Alice to list Carol'
      )
      await settle()

      expect(bob.chatRoom.getFileOffers()).toEqual({})
      expect(carol.chatRoom.getFileOffers()).toEqual({})
    })

    it('stops offering locally even when the rescind cannot be announced', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      // The one send allowed is the offer to Bob, so the rescind is what fails.
      failFileOfferSend(alice.transport, 1)

      await joinAll(alice, bob)
      await alice.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 10 },
      ])

      const onError = vi.fn()

      alice.chatRoom.on(ChatRoomEvent.ERROR, onError)

      await alice.chatRoom.rescindFileOffer()

      // The user asked to stop sharing, so the file stops being offered and the
      // stop control comes free again. A failure to announce it is the room's to
      // report, not the caller's to be wedged by.
      expect(alice.chatRoom.getSelfFileOfferMagnetUri()).toBeNull()
      expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
        magnetFor('peer-0')
      )
      expect(onError).toHaveBeenCalledTimes(1)
      expect(itemAt(onError.mock.calls, 0)[0]).toMatchObject({
        context: ChatRoomErrorContext.RESCIND_FILE_OFFER,
      })
    })

    it('reports once when both the announcement and the rescind fail', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      // The one send allowed is the offer to Bob, so the rescind is what fails.
      failFileOfferSend(alice.transport, 1)

      await joinAll(alice, bob)
      await alice.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 10 },
      ])

      vi.mocked(alice.fileTransfer.rescind).mockRejectedValueOnce(
        new Error('rescind failed')
      )

      const onError = vi.fn()

      alice.chatRoom.on(ChatRoomEvent.ERROR, onError)

      await alice.chatRoom.rescindFileOffer()

      // One action for the user, one report. The first failure wins, so the
      // announcement is what gets reported and the seed failure adds nothing.
      expect(alice.chatRoom.getSelfFileOfferMagnetUri()).toBeNull()
      expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
        magnetFor('peer-0')
      )
      expect(onError).toHaveBeenCalledTimes(1)
      expect(itemAt(onError.mock.calls, 0)[0]).toMatchObject({
        context: ChatRoomErrorContext.RESCIND_FILE_OFFER,
        error: expect.objectContaining({ message: 'send failed' }),
      })
    })

    it('reports a failure to stop seeding instead of letting it escape', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await bob.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 10 },
      ])
      await settle()

      const onError = vi.fn()

      alice.chatRoom.on(ChatRoomEvent.ERROR, onError)
      vi.mocked(alice.fileTransfer.rescind).mockRejectedValueOnce(
        new Error('rescind failed')
      )

      bob.transport.leaveRoom()
      await settle()

      // Nothing awaits this rescind. In a browser an unhandled rejection is a
      // console warning; in the Node host this core is built for, it ends the
      // process by default.
      expect(onError).toHaveBeenCalledTimes(1)
      expect(itemAt(onError.mock.calls, 0)[0]).toMatchObject({
        context: ChatRoomErrorContext.STOP_SEEDING,
      })
    })

    // Regression tests for https://github.com/jeremyckahn/chitchatter/issues/685:
    // a peer forging an inline-media entry naming another peer's offered file
    // must not pin that torrent once the receiver downloaded it as a file offer.
    describe('a forged inline-media entry naming another peer’s file offer', () => {
      const document = { name: 'doc.pdf', type: 'application/pdf', size: 10 }

      const sendForgedInlineMedia = async (
        mallory: ReturnType<typeof createClient>,
        magnetURI: string,
        namespace: ActionNamespace = ActionNamespace.GROUP,
        target?: string
      ) => {
        const [sendMedia] = mallory.transport.makeAction<UnsentInlineMedia>(
          PeerAction.MEDIA_MESSAGE,
          namespace
        )

        await sendMedia(
          // Signed as Mallory's own: what is forged is the magnet it names.
          await signAs(
            2,
            {
              id: `forged-${magnetURI}`,
              authorId: userIds[2],
              magnetURI,
              fileKey: peerFileKey,
              timeSent: 1_000,
            },
            { roomId, namespace }
          ),
          target ? { target } : undefined
        )
        await settle()
      }

      it('stops seeding when the forged entry arrives after the offer download', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)
        const mallory = createClient(network, 2)

        await joinAll(alice, bob, mallory)

        await alice.chatRoom.offerFiles([document])
        await settle()

        const offerMagnet = magnetFor('peer-0')
        const offerKey = offeredKey(alice)

        // Bob downloads Alice's file offer first.
        await bob.fileTransfer.download(offerMagnet, offerKey, {
          origin: DownloadOrigin.FILE_OFFER,
        })

        // Mallory forges an inline-media entry naming Alice's offered magnet,
        // and Bob's inline renderer tries to download it too.
        await sendForgedInlineMedia(mallory, offerMagnet)
        await bob.fileTransfer.download(offerMagnet, peerFileKey, {
          origin: DownloadOrigin.INLINE_MEDIA,
          limits: inlineMediaDownloadLimits,
        })

        expect(bob.chatRoom.getMessageLog().filter(isInlineMedia)).toHaveLength(
          1
        )

        // Alice withdraws her offer: Bob stops seeding because the first
        // download origin was FILE_OFFER.
        await alice.chatRoom.rescindFileOffer()
        await settle()

        expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(offerMagnet)
      })

      it('keeps seeding until eviction when the forged entry arrives before the offer download', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1, { transcriptSizeLimit: 2 })
        const mallory = createClient(network, 2)

        await joinAll(alice, bob, mallory)

        await alice.chatRoom.offerFiles([document])
        await settle()

        const offerMagnet = magnetFor('peer-0')
        const offerKey = offeredKey(alice)

        // Mallory's forged entry arrives and renders before Bob downloads the
        // offer, so Bob's client fetches the torrent as inline media first.
        await sendForgedInlineMedia(mallory, offerMagnet)
        await bob.fileTransfer.download(offerMagnet, peerFileKey, {
          origin: DownloadOrigin.INLINE_MEDIA,
          limits: inlineMediaDownloadLimits,
        })

        // Later Bob also clicks download on Alice's offer: the first recorded
        // origin stays INLINE_MEDIA.
        await bob.fileTransfer.download(offerMagnet, offerKey, {
          origin: DownloadOrigin.FILE_OFFER,
        })

        // Alice withdrawing does not drop what Bob fetched as inline media.
        await alice.chatRoom.rescindFileOffer()
        await settle()

        expect(bob.fileTransfer.rescind).not.toHaveBeenCalled()

        // Once the forged entry scrolls out of Bob's transcript, seeding stops.
        await bob.chatRoom.sendMessage('one')
        await bob.chatRoom.sendMessage('two')
        await settle()

        expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(offerMagnet)
      })

      it('stops seeding when the forged entry arrives in a direct message while the offer is in the group room', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)
        const mallory = createClient(network, 2)
        const bobToMallory = createDirectMessageRoom(bob, 1, 'peer-2')
        const malloryToBob = createDirectMessageRoom(mallory, 2, 'peer-1')

        await joinAll(alice, bob, mallory)
        await bobToMallory.join()
        await malloryToBob.join()

        await alice.chatRoom.offerFiles([document])
        await settle()

        const offerMagnet = magnetFor('peer-0')
        const offerKey = offeredKey(alice)

        // Bob downloads Alice's group offer.
        await bob.fileTransfer.download(offerMagnet, offerKey, {
          origin: DownloadOrigin.FILE_OFFER,
        })

        // Mallory sends a forged inline-media entry naming that magnet in a DM,
        // even under an alternate URI spelling, and Bob's DM renderer fetches it.
        await sendForgedInlineMedia(
          mallory,
          alternateMagnetFor('peer-0'),
          ActionNamespace.DIRECT_MESSAGE,
          'peer-1'
        )
        await bob.fileTransfer.download(
          alternateMagnetFor('peer-0'),
          peerFileKey,
          {
            origin: DownloadOrigin.INLINE_MEDIA,
            limits: inlineMediaDownloadLimits,
          }
        )

        expect(bobToMallory.getMessageLog().filter(isInlineMedia)).toHaveLength(
          1
        )

        // Alice withdraws her group offer: Bob stops seeding despite the DM entry.
        await alice.chatRoom.rescindFileOffer()
        await settle()

        expect(bob.fileTransfer.rescind).toHaveBeenCalledWith(offerMagnet)
      })
    })
  })
})
