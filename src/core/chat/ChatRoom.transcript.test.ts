import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createPlatformAdapters } from 'core/adapters/noop'
import { FileTransferAdapter } from 'core/adapters/types'
import { ChatRoom } from 'core/chat/ChatRoom'
import { ChatRoomEvent } from 'core/chat/events'
import { PeerAction } from 'core/models/network'
import { isMessageReceived } from 'core/models/chat'
import {
  createInMemoryNetwork,
  InMemoryTransport,
} from 'core/transport/InMemoryTransport'
import { ActionNamespace, DataPayload } from 'core/transport/types'
import { itemAt } from 'test-utils/itemAt'
import {
  setUpTestIdentities,
  keyPairs,
  userIds,
  roomId,
  peerFileKey,
  magnetFor,
  createClient,
  waitFor,
  settle,
  joinAll,
  makeIds,
  Client,
  createRawPeer,
  metadataOf,
  publicKeyStringOf,
  signAs,
  signedTranscriptOf,
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  /** Puts a transcript on the wire as `transport`'s peer, unchecked. */
  const sendTranscriptFrom = async (
    transport: InMemoryTransport,
    payload: DataPayload
  ) => {
    const [sendTranscript] = transport.makeAction<DataPayload>(
      PeerAction.MESSAGE_TRANSCRIPT,
      ActionNamespace.GROUP
    )

    await sendTranscript(payload)
  }

  /** A transcript of `ids`, each written and signed by identity 2. */
  const historyOf = (...ids: string[]) =>
    signedTranscriptOf(
      ids.map(id => [2, { id, text: `text of ${id}`, timeSent: 0 }])
    )

  const logIds = (client: Client) =>
    client.chatRoom.getMessageLog().map(({ id }) => id)

  describe('transcript backfill', () => {
    it('hands history to a peer joining a public room', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.sendMessage('said before carol arrived')
      await settle()

      const carol = createClient(network, 2)

      await carol.chatRoom.join()
      await settle()

      expect(carol.chatRoom.getMessageLog()).toHaveLength(1)
      expect(itemAt(carol.chatRoom.getMessageLog(), 0)).toMatchObject({
        text: 'said before carol arrived',
      })
    })

    it('withholds history in a private room', async () => {
      const password = 'hunter2'
      const alice = createClient(network, 0, { password })
      const bob = createClient(network, 1, { password })

      await joinAll(alice, bob)

      await alice.chatRoom.sendMessage('secret')
      await settle()

      const carol = createClient(network, 2, { password })

      await carol.chatRoom.join()
      await settle()

      expect(carol.chatRoom.getMessageLog()).toHaveLength(0)
      expect(carol.chatRoom.isPrivate).toBe(true)
    })

    it('does not overwrite a log the joiner already has', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.sendMessage('mine')

      const impostor = createRawPeer(network, 'peer-9')

      await impostor.announce(await metadataOf(2))
      await sendTranscriptFrom(impostor.transport, await historyOf('other'))
      await settle()

      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
      expect(itemAt(alice.chatRoom.getMessageLog(), 0)).toMatchObject({
        text: 'mine',
      })
    })

    it('drops transcript inline media that carries no usable key, keeping the rest', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const envelope = { timeSent: 0, authorId: userIds[2] }
      const media = (id: string, fileKey: string) =>
        signAs(2, { ...envelope, id, magnetURI: magnetFor(id), fileKey })
      const { fileKey: _fileKey, ...keyless } = await media(
        'keyless',
        peerFileKey
      )

      const impostor = createRawPeer(network, 'peer-9')

      await impostor.announce(await metadataOf(2))
      await sendTranscriptFrom(impostor.transport, {
        authorKeys: [await publicKeyStringOf(2)],
        entries: [
          await signAs(2, { ...envelope, id: 'text', text: 'hello' }),
          // What a peer on an older version backfills
          keyless,
          await media('short-key', 'guessable'),
          await media('media', peerFileKey),
        ],
      })
      await settle()

      expect(alice.chatRoom.getMessageLog()).toMatchObject([
        { id: 'text', text: 'hello' },
        { id: 'media', magnetURI: magnetFor('media'), fileKey: peerFileKey },
      ])
      expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
        'Discarded 2 entries of the transcript from peer peer-9'
      )
    })
  })

  describe('a backfill from a peer that has not announced itself', () => {
    it('is never shown while the peer stays out of the peer list', async () => {
      const alice = createClient(network, 0)
      const hidden = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()
      await sendTranscriptFrom(hidden.transport, await historyOf('invisible'))
      await settle()

      expect(alice.chatRoom.getPeers()).toEqual([])
      expect(alice.chatRoom.getMessageLog()).toEqual([])
    })

    it('is shown once the peer announces itself', async () => {
      const alice = createClient(network, 0)
      const late = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()
      await sendTranscriptFrom(late.transport, await historyOf('held'))
      await settle()

      expect(alice.chatRoom.getMessageLog()).toEqual([])

      await late.announce(await metadataOf(2))
      await waitFor(
        () => logIds(alice).length === 1,
        'the held backfill to land'
      )

      expect(logIds(alice)).toEqual(['held'])
    })

    it('keeps only the latest one the peer sent', async () => {
      const alice = createClient(network, 0)
      const late = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()
      await sendTranscriptFrom(late.transport, await historyOf('first'))
      await sendTranscriptFrom(late.transport, await historyOf('second'))
      await late.announce(await metadataOf(2))
      await waitFor(() => logIds(alice).length > 0, 'the held backfill to land')
      await settle()

      expect(logIds(alice)).toEqual(['second'])
    })

    it('is dropped when the peer leaves without announcing itself, leaving room for another', async () => {
      const alice = createClient(network, 0)
      const hidden = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()
      await sendTranscriptFrom(hidden.transport, await historyOf('abandoned'))
      await settle()

      hidden.transport.leaveRoom()

      const honest = createRawPeer(network, 'peer-8')

      await honest.announce(await metadataOf(1))
      await sendTranscriptFrom(honest.transport, await historyOf('honest'))
      await waitFor(
        () => logIds(alice).length > 0,
        'the honest backfill to land'
      )
      await settle()

      expect(logIds(alice)).toEqual(['honest'])
    })

    it('is not shown once another listed peer has backfilled the log', async () => {
      const alice = createClient(network, 0)
      const late = createRawPeer(network, 'peer-9')
      const listed = createRawPeer(network, 'peer-8')

      await alice.chatRoom.join()
      await sendTranscriptFrom(late.transport, await historyOf('late'))
      await listed.announce(await metadataOf(1))
      await sendTranscriptFrom(listed.transport, await historyOf('listed'))
      await waitFor(
        () => logIds(alice).length > 0,
        'the listed peer’s backfill to land'
      )

      await late.announce(await metadataOf(2))
      await waitFor(
        () => alice.chatRoom.getPeers().length === 2,
        'the late peer to be listed'
      )
      await settle()

      expect(logIds(alice)).toEqual(['listed'])
    })
  })

  describe('signed history', () => {
    /** Mallory, listed under her own key, handing over `transcript`. */
    const serveAsMallory = async (transcript: DataPayload) => {
      const mallory = createRawPeer(network, 'peer-9')

      await mallory.announce(await metadataOf(2))
      await sendTranscriptFrom(mallory.transport, transcript)
    }

    const text = (id: string) => ({ id, text: `text of ${id}`, timeSent: 0 })

    it('drops entries their named authors did not sign, including ones naming the joiner', async () => {
      // The reported attack: the history names the joiner, and a user who was
      // never in the room, as authors of things they never said.
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await serveAsMallory({
        authorKeys: [await publicKeyStringOf(2)],
        entries: [
          await signAs(2, { ...text('as-alice'), authorId: userIds[0] }),
          await signAs(2, {
            ...text('as-a-stranger'),
            authorId: 'f'.repeat(64),
          }),
          await signAs(2, { ...text('her-own'), authorId: userIds[2] }),
        ],
      })
      await waitFor(
        () => logIds(alice).length === 1,
        'mallory’s own entry to land'
      )

      expect(logIds(alice)).toEqual(['her-own'])
      expect(alice.chatRoom.getRejectedHistoryCount()).toBe(2)
      expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
        'Discarded 2 entries of the transcript from peer peer-9 that their authors did not sign'
      )
    })

    it('does not count what a longer history than this client keeps holds beyond it as rejected', async () => {
      // A host can keep fewer entries than the peer handing history over, and
      // the oldest are then cut unread: they are not forgeries.
      const alice = createClient(network, 0, { transcriptSizeLimit: 2 })

      await alice.chatRoom.join()
      await serveAsMallory({
        authorKeys: [await publicKeyStringOf(2)],
        entries: await Promise.all(
          ['a', 'b', 'c'].map(id =>
            signAs(2, { ...text(id), authorId: userIds[2] })
          )
        ),
      })
      await waitFor(() => logIds(alice).length === 2, 'the backfill to land')

      expect(logIds(alice)).toEqual(['b', 'c'])
      expect(alice.chatRoom.getRejectedHistoryCount()).toBe(0)
    })

    it('checks one transcript per peer, however often it resends one', async () => {
      // Otherwise the count of rejected history would be the attacker's to
      // set, and every copy would be checked again.
      const alice = createClient(network, 0)
      const forged = {
        authorKeys: [await publicKeyStringOf(2)],
        entries: [
          await signAs(2, { ...text('as-alice'), authorId: userIds[0] }),
        ],
      }

      await alice.chatRoom.join()

      const mallory = createRawPeer(network, 'peer-9')

      await mallory.announce(await metadataOf(2))
      await waitFor(
        () => alice.chatRoom.getPeers().length === 1,
        'alice to list mallory'
      )

      for (let i = 0; i < 5; i++) {
        await sendTranscriptFrom(mallory.transport, forged)
      }
      await waitFor(
        () => alice.chatRoom.getRejectedHistoryCount() > 0,
        'the forged entry to be turned away'
      )
      await settle()

      expect(alice.chatRoom.getRejectedHistoryCount()).toBe(1)
    })

    it('still checks the transcript of another peer after one was turned away', async () => {
      const alice = createClient(network, 0)
      const forged = {
        authorKeys: [await publicKeyStringOf(2)],
        entries: [
          await signAs(2, { ...text('as-alice'), authorId: userIds[0] }),
        ],
      }

      await alice.chatRoom.join()
      await serveAsMallory(forged)
      await waitFor(
        () => alice.chatRoom.getRejectedHistoryCount() === 1,
        'the first forged entry to be turned away'
      )

      const trudy = createRawPeer(network, 'peer-8')

      await trudy.announce(await metadataOf(1))
      await sendTranscriptFrom(trudy.transport, {
        authorKeys: [await publicKeyStringOf(1)],
        entries: [
          await signAs(1, { ...text('as-alice-too'), authorId: userIds[0] }),
        ],
      })
      await waitFor(
        () => alice.chatRoom.getRejectedHistoryCount() === 2,
        'the second forged entry to be turned away'
      )
    })

    it('drops an entry whose text was changed after its author signed it', async () => {
      const alice = createClient(network, 0)
      const genuine = await signAs(1, {
        ...text('edited'),
        authorId: userIds[1],
      })

      await alice.chatRoom.join()
      await serveAsMallory({
        authorKeys: [await publicKeyStringOf(1)],
        entries: [{ ...genuine, text: 'I agreed to pay the invoice' }],
      })
      await waitFor(
        () => alice.chatRoom.getRejectedHistoryCount() === 1,
        'the entry to be turned away'
      )

      expect(alice.chatRoom.getMessageLog()).toEqual([])
    })

    it.each([
      ['re-dated', { timeSent: 5 }],
      ['given another id', { id: 'another-id' }],
    ])(
      'drops an entry its author signed but the relay %s',
      async (_, change) => {
        const alice = createClient(network, 0)
        const genuine = await signAs(1, {
          ...text('genuine'),
          authorId: userIds[1],
        })

        await alice.chatRoom.join()
        await serveAsMallory({
          authorKeys: [await publicKeyStringOf(1)],
          entries: [{ ...genuine, ...change }],
        })
        await waitFor(
          () => alice.chatRoom.getRejectedHistoryCount() === 1,
          'the entry to be turned away'
        )

        expect(alice.chatRoom.getMessageLog()).toEqual([])
      }
    )

    it('drops an entry when the transcript does not carry its author’s key', async () => {
      // Mallory's own key verifies nothing Bob wrote, and she cannot pair her
      // key with Bob's id: a key's author is the id it derives.
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await serveAsMallory({
        authorKeys: [await publicKeyStringOf(2)],
        entries: [await signAs(1, { ...text('bobs'), authorId: userIds[1] })],
      })
      await waitFor(
        () => alice.chatRoom.getRejectedHistoryCount() === 1,
        'the entry to be turned away'
      )

      expect(alice.chatRoom.getMessageLog()).toEqual([])
    })

    it.each([
      [
        'another room',
        { roomId: 'another-room', namespace: ActionNamespace.GROUP },
      ],
      [
        'a direct-message conversation',
        { roomId, namespace: ActionNamespace.DIRECT_MESSAGE },
      ],
    ])('drops an entry signed in %s', async (_, scope) => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await serveAsMallory({
        authorKeys: [await publicKeyStringOf(1)],
        entries: [
          await signAs(
            1,
            { ...text('elsewhere'), authorId: userIds[1] },
            scope
          ),
        ],
      })
      await waitFor(
        () => alice.chatRoom.getRejectedHistoryCount() === 1,
        'the entry to be turned away'
      )

      expect(alice.chatRoom.getMessageLog()).toEqual([])
    })

    it('keeps the messages of an author who has left, relayed by another peer', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)
      await alice.chatRoom.sendMessage('said by alice')
      await waitFor(
        () => bob.chatRoom.getMessageLog().length === 1,
        'bob to receive alice’s message'
      )

      await alice.chatRoom.leave()
      alice.transport.leaveRoom()

      const carol = createClient(network, 2)

      await carol.chatRoom.join()
      await waitFor(
        () => carol.chatRoom.getMessageLog().length === 1,
        'carol to be handed the history'
      )

      expect(itemAt(carol.chatRoom.getMessageLog(), 0)).toMatchObject({
        text: 'said by alice',
        authorId: userIds[0],
        isRelayed: true,
      })
      expect(carol.chatRoom.getRejectedHistoryCount()).toBe(0)
    })

    it('lets an honest backfill land after a forged one was turned away', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await serveAsMallory({
        authorKeys: [await publicKeyStringOf(2)],
        entries: [await signAs(2, { ...text('forged'), authorId: userIds[0] })],
      })
      await waitFor(
        () => alice.chatRoom.getRejectedHistoryCount() === 1,
        'the forged entry to be turned away'
      )

      const honest = createRawPeer(network, 'peer-8')

      await honest.announce(await metadataOf(1))
      await sendTranscriptFrom(
        honest.transport,
        await signedTranscriptOf([[1, text('genuine')]])
      )
      await waitFor(() => logIds(alice).length === 1, 'the honest backfill')

      expect(logIds(alice)).toEqual(['genuine'])
      // What was turned away is still reported.
      expect(alice.chatRoom.getRejectedHistoryCount()).toBe(1)
    })

    it('announces each change to the count of turned-away history', async () => {
      const alice = createClient(network, 0)
      const counts: number[] = []

      alice.chatRoom.on(
        ChatRoomEvent.REJECTED_HISTORY_CHANGE,
        ({ rejectedHistoryCount }) => counts.push(rejectedHistoryCount)
      )

      await alice.chatRoom.join()
      await serveAsMallory({
        authorKeys: [await publicKeyStringOf(2)],
        entries: [
          await signAs(2, { ...text('one'), authorId: userIds[0] }),
          await signAs(2, { ...text('two'), authorId: userIds[1] }),
        ],
      })
      await waitFor(() => counts.length === 1, 'the count to be announced')

      expect(counts).toEqual([2])
    })

    it('puts the history ahead of a live message that arrived while it was held', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const late = createRawPeer(network, 'peer-9')

      await joinAll(alice, bob)
      await sendTranscriptFrom(late.transport, await historyOf('older'))
      await bob.chatRoom.sendMessage('live')
      await waitFor(() => logIds(alice).length === 1, 'the live message')

      await late.announce(await metadataOf(2))
      await waitFor(() => logIds(alice).length === 2, 'the held history')

      expect(alice.chatRoom.getMessageLog()).toMatchObject([
        { id: 'older', isRelayed: true },
        { text: 'live' },
      ])
    })
  })

  describe('backfill of a message sent with no peers present', () => {
    /**
     * What room.test.ts:136 depends on: it sends a message without waiting for
     * a peer connection, so the only way that message reaches the other
     * browser is the transcript a joining peer is handed.
     */
    it('delivers a message sent before anyone joined, via backfill', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      expect(alice.chatRoom.getPeers()).toHaveLength(0)

      await alice.chatRoom.sendMessage('hello, nobody')

      const bob = createClient(network, 1)

      await bob.chatRoom.join()
      await waitFor(
        () => bob.chatRoom.getMessageLog().length === 1,
        'bob to receive the backfilled message'
      )

      expect(itemAt(bob.chatRoom.getMessageLog(), 0)).toMatchObject({
        text: 'hello, nobody',
        authorId: userIds[0],
      })
    })

    it('marks an own message delivered so it is eligible for backfill', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.sendMessage('no peers yet')

      // Only messages carrying timeReceived are backfilled, so a send with no
      // peers present must still stamp its own message.
      expect(alice.chatRoom.getMessageLog().every(isMessageReceived)).toBe(true)
    })
  })

  // Inline media is meant to outlive its sender: every peer that received it
  // keeps seeding it for as long as it is in the transcript. The mock reports
  // every magnet as being offered, so each recipient here is a re-seeder, and a
  // `rescind` call would mean the persistence was broken. (That the mock does
  // surface a rescind when one is due is shown by 'drops a departing peer
  // offer and rescinds it'; that eviction from the transcript still ends the
  // seeding, as intended, by 'caps the log and rescinds offers for evicted
  // inline media'.)

  describe('transcript limit', () => {
    it('caps the log and rescinds offers for evicted inline media', async () => {
      const network2 = createInMemoryNetwork()
      const transport = new InMemoryTransport(network2, 'peer-0')
      const fileTransfer: FileTransferAdapter = {
        offer: vi.fn(async () => magnetFor('evicted')),
        download: vi.fn(async () => []),
        rescind: vi.fn(async () => {}),
        rescindAll: vi.fn(async () => {}),
        isOffering: vi.fn(() => true),
        isOriginated: vi.fn(() => false),
        getDownloadOrigin: vi.fn(() => undefined),
        trackInlineMedia: vi.fn(),
        untrackInlineMedia: vi.fn(),
        isInlineMedia: vi.fn(() => false),
      }

      const chatRoom = new ChatRoom({
        roomId,
        userId: userIds[0],
        customUsername: '',
        publicKey: keyPairs[0].publicKey,
        privateKey: keyPairs[0].privateKey,
        transport,
        adapters: createPlatformAdapters(makeIds(), { fileTransfer }),
        transcriptSizeLimit: 3,
      })

      await chatRoom.join()

      await chatRoom.sendInlineMedia([
        { name: 'a.png', type: 'image/png', size: 1 },
      ])
      for (const text of ['one', 'two', 'three']) {
        await chatRoom.sendMessage(text)
      }

      expect(chatRoom.getMessageLog()).toHaveLength(3)
      expect(chatRoom.getMessageLog().map((m: any) => m.text)).toEqual([
        'one',
        'two',
        'three',
      ])
      expect(fileTransfer.rescind).toHaveBeenCalledWith(magnetFor('evicted'))
    })
  })

  // Everything a peer sends is untrusted, and a transcript is the largest thing
  // one can send at once. These tests put raw frames on the wire the way a
  // hostile client would, bypassing the types the honest sender is held to.
})
