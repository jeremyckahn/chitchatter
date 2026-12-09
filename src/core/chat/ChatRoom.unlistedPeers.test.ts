import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ChatRoomEvent } from 'core/chat/events'
import { generateIdentityChallenge } from 'core/chat/identity'
import { encryption } from 'core/crypto/Encryption'
import { PeerAction } from 'core/models/network'
import { PeerVerificationState, UnsentMessage } from 'core/models/chat'
import { createInMemoryNetwork } from 'core/transport/InMemoryTransport'
import { ActionNamespace } from 'core/transport/types'
import {
  setUpTestIdentities,
  keyPairs,
  userIds,
  magnetFor,
  createClient,
  createDirectMessageRoom,
  createRawPeer,
  metadataOf,
  offeredKey,
  waitFor,
  settle,
  joinAll,
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

/**
 * A peer is listed only once it announces itself, so a peer that never does
 * appears in nobody's peer list. These tests hold the room to sending such a
 * peer nothing but what it needs to be listed: our announcement, and answers
 * to its identity challenges.
 */
describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  const doc = { name: 'doc.pdf', type: 'application/pdf', size: 10 }

  const actionsReceived = (peer: ReturnType<typeof createRawPeer>) =>
    peer.contentReceived.map(({ peerAction }) => peerAction)

  describe('a peer that has not announced itself', () => {
    it('receives no messages, inline media, file offers or typing status', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)
      await alice.chatRoom.sendMessage('history a newcomer would be owed')

      const onBobSeesTyping = vi.fn()

      bob.chatRoom.on(ChatRoomEvent.TYPING_STATUS_CHANGE, onBobSeesTyping)

      const lurker = createRawPeer(network, 'peer-9')

      // Alice greets it, which is what lets it announce itself back.
      await waitFor(
        () => lurker.metadataReceived.some(({ peerId }) => peerId === 'peer-0'),
        'Alice to introduce herself to the lurker'
      )

      alice.chatRoom.notifyTyping()
      await alice.chatRoom.sendMessage('for the room')
      await alice.chatRoom.sendInlineMedia([
        { name: 'cat.png', type: 'image/png', size: 10 },
      ])
      await alice.chatRoom.offerFiles([doc])
      await settle()

      // The listed peer got all of it...
      expect(bob.chatRoom.getMessageLog()).toHaveLength(3)
      expect(bob.chatRoom.getFileOffers()['peer-0']).toBeDefined()
      expect(onBobSeesTyping).toHaveBeenCalledWith({
        peerId: 'peer-0',
        isTyping: true,
      })

      // ...and the lurker none of it, nor the history.
      expect(lurker.contentReceived).toEqual([])
      expect(alice.chatRoom.getPeers().map(({ peerId }) => peerId)).toEqual([
        'peer-1',
      ])
    })

    it('still has its identity challenges answered', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const lurker = createRawPeer(network, 'peer-9')

      await lurker.challenge(generateIdentityChallenge(), 'peer-0')

      // Answering is part of being listed on the lurker's side, which is the
      // lurker's business: it says nothing about what Alice owes the lurker.
      await waitFor(
        () => lurker.proofsReceived.length === 1,
        'Alice to answer the challenge'
      )
      expect(lurker.contentReceived).toEqual([])
    })
  })

  describe('once a peer announces itself', () => {
    it('hands it the history and the standing offer, then what follows', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)
      await alice.chatRoom.sendMessage('said before the lurker spoke up')
      await alice.chatRoom.offerFiles([doc])

      const lurker = createRawPeer(network, 'peer-9')

      await settle()
      expect(lurker.contentReceived).toEqual([])

      await lurker.announce(await metadataOf(2))
      await waitFor(
        () =>
          actionsReceived(lurker).includes(PeerAction.MESSAGE_TRANSCRIPT) &&
          actionsReceived(lurker).includes(PeerAction.FILE_OFFER),
        'the history and the offer to arrive'
      )

      const transcript = lurker.contentReceived.find(
        ({ peerAction }) => peerAction === PeerAction.MESSAGE_TRANSCRIPT
      )
      const offer = lurker.contentReceived.find(
        ({ peerAction }) => peerAction === PeerAction.FILE_OFFER
      )

      expect(transcript?.data).toEqual([
        expect.objectContaining({ text: 'said before the lurker spoke up' }),
      ])
      expect(offer?.data).toEqual({
        magnetURI: magnetFor('peer-0'),
        fileKey: offeredKey(alice),
        isAllInlineMedia: false,
      })

      await alice.chatRoom.sendMessage('now that you are here')
      await waitFor(
        () => actionsReceived(lurker).includes(PeerAction.MESSAGE),
        'the next message to arrive'
      )
    })

    it('hands it the same when it announces itself before the room hears it join', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.sendMessage('history')
      await alice.chatRoom.offerFiles([doc])

      // The other order: listed first, so the greeting on joining is the second
      // trigger rather than the first.
      const lurker = createRawPeer(network, 'peer-9', { isJoinDeferred: true })

      await lurker.announce(await metadataOf(2))
      await waitFor(
        () =>
          actionsReceived(lurker).includes(PeerAction.MESSAGE_TRANSCRIPT) &&
          actionsReceived(lurker).includes(PeerAction.FILE_OFFER),
        'the history and the offer to arrive on announcing'
      )

      lurker.connect()
      await settle()

      expect(alice.chatRoom.getPeers().map(({ peerId }) => peerId)).toEqual([
        'peer-9',
      ])
    })

    it('includes a listed peer that failed the identity check', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const impostor = createRawPeer(network, 'peer-9')

      // Bob's user id with a key of its own: listed under that key's id, and
      // unverified. The peer list shows it, so it is part of the room.
      await impostor.announce({
        userId: userIds[1],
        customUsername: '',
        publicKeyString: await encryption.stringifyCryptoKey(
          keyPairs[2].publicKey
        ),
      })
      await waitFor(
        () =>
          alice.chatRoom.getPeers()[0]?.verificationState ===
          PeerVerificationState.UNVERIFIED,
        'the impostor to be listed as unverified'
      )

      await alice.chatRoom.sendMessage('visible to everyone listed')
      await waitFor(
        () => actionsReceived(impostor).includes(PeerAction.MESSAGE),
        'the message to reach the unverified peer'
      )
    })

    it('keeps sending to the peers that stay when one leaves', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const carol = createClient(network, 2)

      await joinAll(alice, bob, carol)
      await bob.chatRoom.leave()
      bob.transport.leaveRoom()
      await waitFor(
        () => alice.chatRoom.getPeers().length === 1,
        'Bob to leave the list'
      )

      // A send to a peer that has gone is dropped, not failed, so the room
      // carries on with the peers that stayed.
      await alice.chatRoom.sendMessage('after Bob left')
      await settle()

      expect(carol.chatRoom.getMessageLog()).toHaveLength(1)
    })
  })

  describe('a direct-message room', () => {
    it('sends to its correspondent without waiting to list it', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      // Bob has no conversation open with Alice, so he never announces himself
      // in hers. He was listed in the group room for her to open it at all.
      const received: UnsentMessage[] = []
      const [, onDirectMessage] = bob.transport.makeAction<UnsentMessage>(
        PeerAction.MESSAGE,
        ActionNamespace.DIRECT_MESSAGE
      )

      onDirectMessage(message => {
        received.push(message)
      })

      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      await aliceToBob.join()
      await aliceToBob.sendMessage('just for Bob')
      await settle()

      expect(aliceToBob.getPeers()).toEqual([])
      expect(received.map(({ text }) => text)).toEqual(['just for Bob'])
    })
  })
})
