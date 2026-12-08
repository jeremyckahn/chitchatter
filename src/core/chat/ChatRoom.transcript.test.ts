import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createPlatformAdapters } from 'core/adapters/noop'
import { FileTransferAdapter } from 'core/adapters/types'
import { ChatRoom } from 'core/chat/ChatRoom'
import { PeerAction } from 'core/models/network'
import { isMessageReceived, ReceivedMessage } from 'core/models/chat'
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
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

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

      const transcript: ReceivedMessage[] = [
        {
          id: 'other',
          text: 'theirs',
          timeSent: 0,
          timeReceived: 0,
          authorId: 'user-9',
        },
      ]
      const impostor = new InMemoryTransport(network, 'peer-9')
      const [sendTranscript] = impostor.makeAction<any>(
        PeerAction.MESSAGE_TRANSCRIPT,
        ActionNamespace.GROUP
      )

      await sendTranscript(transcript)
      await settle()

      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
      expect(itemAt(alice.chatRoom.getMessageLog(), 0)).toMatchObject({
        text: 'mine',
      })
    })

    it('drops transcript inline media that carries no usable key, keeping the rest', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const envelope = { timeSent: 0, timeReceived: 0, authorId: 'user-9' }
      const validMedia = {
        ...envelope,
        id: 'media',
        magnetURI: magnetFor('ok'),
        fileKey: peerFileKey,
      }

      const impostor = new InMemoryTransport(network, 'peer-9')
      const [sendTranscript] = impostor.makeAction<DataPayload>(
        PeerAction.MESSAGE_TRANSCRIPT,
        ActionNamespace.GROUP
      )

      await sendTranscript([
        { ...envelope, id: 'text', text: 'hello' },
        // What a peer on an older version backfills
        { ...envelope, id: 'keyless', magnetURI: magnetFor('legacy') },
        { ...validMedia, id: 'short-key', fileKey: 'guessable' },
        validMedia,
      ])
      await settle()

      expect(alice.chatRoom.getMessageLog()).toMatchObject([
        { id: 'text', text: 'hello' },
        { id: 'media', magnetURI: magnetFor('ok'), fileKey: peerFileKey },
      ])
      expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
        'Discarded 2 entries of the transcript from peer peer-9'
      )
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
