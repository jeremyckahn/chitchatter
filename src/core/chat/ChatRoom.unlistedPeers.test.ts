import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ChatRoomEvent } from 'core/chat/events'
import { generateIdentityChallenge } from 'core/chat/identity'
import { parseUnsentMessage } from 'core/chat/messageValidation'
import { encryption } from 'core/crypto/Encryption'
import { PeerAction } from 'core/models/network'
import {
  InlineMedia,
  isMessageReceived,
  Message,
  PeerVerificationState,
  UnsentMessage,
} from 'core/models/chat'
import { heldMessageLimit } from 'core/config/messaging'
import {
  createInMemoryNetwork,
  InMemoryTransport,
} from 'core/transport/InMemoryTransport'
import {
  ActionNamespace,
  ActionSender,
  DataPayload,
  PeerRoomAction,
} from 'core/transport/types'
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

  const textsOf = (messageLog: ReadonlyArray<Message | InlineMedia>) =>
    messageLog.map(entry => ('text' in entry ? entry.text : null))

  /** The texts of the live messages `peer` was sent, in order. */
  const liveTextsReceived = (peer: ReturnType<typeof createRawPeer>) =>
    peer.contentReceived.flatMap(({ peerAction, data }) =>
      peerAction === PeerAction.MESSAGE &&
      typeof data === 'object' &&
      data !== null &&
      'text' in data
        ? [data.text]
        : []
    )

  /** The texts of each history `peer` was sent, one array per history. */
  const transcriptTextsReceived = (peer: ReturnType<typeof createRawPeer>) =>
    peer.contentReceived.flatMap(({ peerAction, data }) =>
      peerAction === PeerAction.MESSAGE_TRANSCRIPT &&
      typeof data === 'object' &&
      data !== null &&
      'entries' in data &&
      Array.isArray(data.entries)
        ? [
            data.entries.flatMap((entry: unknown) =>
              typeof entry === 'object' && entry !== null && 'text' in entry
                ? [entry.text]
                : []
            ),
          ]
        : []
    )

  /**
   * Holds back the announcements `transport` receives from `fromPeerId` until
   * the returned function is called: that peer is connected, but this one does
   * not list it yet, as when an announcement is slow to arrive.
   */
  const delayAnnouncementsFrom = (
    transport: InMemoryTransport,
    fromPeerId: string
  ) => {
    const receive = transport.receiveAction
    const heldAction = `${ActionNamespace.GROUP}.${PeerAction.PEER_METADATA}`
    const held: Array<() => void> = []
    let isHolding = true

    transport.receiveAction = (actionName, data, peerId) => {
      if (isHolding && peerId === fromPeerId && actionName === heldAction) {
        held.push(() => receive(actionName, data, peerId))

        return
      }

      receive(actionName, data, peerId)
    }

    return () => {
      isHolding = false

      for (const deliver of held.splice(0)) deliver()
    }
  }

  /**
   * Keeps the `peerAction` sends `transport` makes pending, and undelivered,
   * until the returned function is called. Called before the room joins,
   * which is when it makes its actions.
   */
  const holdSendsOf = (
    transport: InMemoryTransport,
    peerAction: PeerAction
  ) => {
    let release: () => void = () => undefined
    const released = new Promise<void>(resolve => {
      release = resolve
    })
    const makeAction = transport.makeAction

    transport.makeAction = <T extends DataPayload>(
      action: PeerAction,
      namespace: ActionNamespace
    ): PeerRoomAction<T> => {
      const [send, ...rest] = makeAction<T>(action, namespace)
      const held: ActionSender<T> = async (data, options) => {
        await released

        return send(data, options)
      }

      return action === peerAction ? [held, ...rest] : [send, ...rest]
    }

    return () => release()
  }

  describe('a peer that has not announced itself', () => {
    it('receives no messages, inline media, file offers, withdrawals or typing status', async () => {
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

      await alice.chatRoom.rescindFileOffer()
      await settle()

      // Nor the withdrawal, which only Bob is told of.
      expect(bob.chatRoom.getFileOffers()['peer-0']).toBeUndefined()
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
        ({ peerAction, peerId }) =>
          peerAction === PeerAction.MESSAGE_TRANSCRIPT && peerId === 'peer-0'
      )
      const offer = lurker.contentReceived.find(
        ({ peerAction }) => peerAction === PeerAction.FILE_OFFER
      )

      expect(transcript?.data).toEqual({
        authorKeys: [
          await encryption.stringifyCryptoKey(keyPairs[0].publicKey),
        ],
        entries: [
          expect.objectContaining({ text: 'said before the lurker spoke up' }),
        ],
      })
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

  /**
   * A peer that is connected but not listed yet is usually an honest one
   * whose announcement has not landed. It used to be sent our messages at
   * once and hold them until it listed us, so it must not miss them now.
   */
  describe('a message sent while a connected peer is not listed yet', () => {
    it('reaches a newcomer to a private room, which hands over no history', async () => {
      const alice = createClient(network, 0, { password: 'pw' })
      const bob = createClient(network, 1, { password: 'pw' })

      await alice.chatRoom.join()

      const releaseBob = delayAnnouncementsFrom(alice.transport, 'peer-1')

      await bob.chatRoom.join()
      await waitFor(
        () => bob.chatRoom.getPeers().length === 1,
        'Bob to list Alice'
      )
      await alice.chatRoom.sendMessage('said while Bob was unlisted')
      await alice.chatRoom.sendInlineMedia([
        { name: 'cat.png', type: 'image/png', size: 10 },
      ])
      await settle()

      // Nothing reaches him while Alice does not list him...
      expect(bob.chatRoom.getMessageLog()).toEqual([])

      releaseBob()

      // ...and all of it once she does.
      await waitFor(
        () => bob.chatRoom.getMessageLog().length === 2,
        'the message and the image to reach Bob once Alice lists him'
      )
      expect(textsOf(bob.chatRoom.getMessageLog())).toEqual([
        'said while Bob was unlisted',
        null,
      ])
    })

    it('arrives live after the history in a public room, and shows once', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await alice.chatRoom.join()
      await alice.chatRoom.sendMessage('before Bob came')

      const releaseBob = delayAnnouncementsFrom(alice.transport, 'peer-1')

      await bob.chatRoom.join()
      await waitFor(
        () => bob.chatRoom.getPeers().length === 1,
        'Bob to list Alice'
      )
      await alice.chatRoom.sendMessage('while Bob was unlisted')

      const onMessageReceived = vi.fn()

      bob.chatRoom.on(ChatRoomEvent.MESSAGE_RECEIVED, onMessageReceived)
      releaseBob()

      await waitFor(
        () => bob.chatRoom.getMessageLog().length === 2,
        'the history and the message to reach Bob'
      )
      await settle()

      expect(textsOf(bob.chatRoom.getMessageLog())).toEqual([
        'before Bob came',
        'while Bob was unlisted',
      ])
      // Sent live rather than in the history, as before: announced as a new
      // message, and shown as sent by its verified author.
      expect(onMessageReceived).toHaveBeenCalledTimes(1)
      expect(bob.chatRoom.getMessageLog()[1]).toMatchObject({
        authorVerificationState: PeerVerificationState.VERIFIED,
      })
      expect(bob.chatRoom.getMessageLog()[1]).not.toHaveProperty('isRelayed')
    })

    it('reaches a newcomer whose announcement was late, though it already had another history', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const carol = createClient(network, 2)

      await joinAll(alice, carol)
      await carol.chatRoom.sendMessage('before Bob came')

      const releaseBob = delayAnnouncementsFrom(alice.transport, 'peer-1')

      await bob.chatRoom.join()

      // Carol has listed Bob and handed him her history, so his log is no
      // longer empty and any history Alice hands him later is ignored.
      await waitFor(
        () =>
          bob.chatRoom.getPeers().length === 2 &&
          bob.chatRoom.getMessageLog().length === 1,
        "Bob to list both and take Carol's history"
      )
      expect(alice.chatRoom.getPeers()).toHaveLength(1)

      await alice.chatRoom.sendMessage('while Bob was unlisted')
      await settle()

      expect(textsOf(bob.chatRoom.getMessageLog())).toEqual(['before Bob came'])

      releaseBob()

      await waitFor(
        () => bob.chatRoom.getMessageLog().length === 2,
        "Alice's message to reach Bob once she lists him"
      )
      await settle()

      expect(textsOf(bob.chatRoom.getMessageLog())).toEqual([
        'before Bob came',
        'while Bob was unlisted',
      ])
    })

    it('stays ahead of what is sent while it is still being handed over', async () => {
      const alice = createClient(network, 0)
      // Alice's history is still on its way to the newcomer when she speaks
      // again, so the messages she kept for it have not gone out yet.
      const releaseHistory = holdSendsOf(
        alice.transport,
        PeerAction.MESSAGE_TRANSCRIPT
      )

      await alice.chatRoom.join()
      await alice.chatRoom.sendMessage('history')

      const newcomer = createRawPeer(network, 'peer-9')

      await alice.chatRoom.sendMessage('one')
      await alice.chatRoom.sendMessage('two')
      await newcomer.announce(await metadataOf(2))
      await waitFor(
        () => alice.chatRoom.getPeers().length === 1,
        'Alice to list the newcomer'
      )

      const sendingThree = alice.chatRoom.sendMessage('three')

      await settle()

      // Listed, but not sent ahead of what it is owed first.
      expect(liveTextsReceived(newcomer)).toEqual([])

      releaseHistory()
      await sendingThree
      await waitFor(
        () => liveTextsReceived(newcomer).length === 3,
        'all three messages to arrive'
      )
      await settle()

      expect(liveTextsReceived(newcomer)).toEqual(['one', 'two', 'three'])
      // The history comes first, and leaves out what follows it live.
      expect(
        actionsReceived(newcomer).indexOf(PeerAction.MESSAGE_TRANSCRIPT)
      ).toBeLessThan(actionsReceived(newcomer).indexOf(PeerAction.MESSAGE))
      expect(transcriptTextsReceived(newcomer)).toEqual([['history']])
      expect(alice.chatRoom.getMessageLog().every(isMessageReceived)).toBe(true)
    })

    it('keeps as many for a peer as a receiver used to hold for it', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.sendMessage('history')

      const newcomer = createRawPeer(network, 'peer-9')
      const said = Array.from(
        { length: heldMessageLimit + 1 },
        (_, index) => `message ${index}`
      )

      for (const text of said) await alice.chatRoom.sendMessage(text)
      await settle()

      expect(newcomer.contentReceived).toEqual([])

      await newcomer.announce(await metadataOf(2))
      await waitFor(
        () => liveTextsReceived(newcomer).length === heldMessageLimit,
        'the kept messages to arrive'
      )
      await settle()

      // The history as it stood when the newcomer connected, then the first
      // messages said since, as many as a receiver held for an unlisted
      // sender before. The rest were dropped there too.
      expect(transcriptTextsReceived(newcomer)).toEqual([['history']])
      expect(liveTextsReceived(newcomer)).toEqual(
        said.slice(0, heldMessageLimit)
      )
    })

    it('drops nothing sent once the peer is listed, however much it is still owed', async () => {
      const alice = createClient(network, 0)
      const releaseHistory = holdSendsOf(
        alice.transport,
        PeerAction.MESSAGE_TRANSCRIPT
      )

      await alice.chatRoom.join()

      const newcomer = createRawPeer(network, 'peer-9')
      const said = Array.from(
        { length: heldMessageLimit },
        (_, index) => `message ${index}`
      )

      for (const text of said) await alice.chatRoom.sendMessage(text)

      await newcomer.announce(await metadataOf(2))
      await waitFor(
        () => alice.chatRoom.getPeers().length === 1,
        'Alice to list the newcomer'
      )

      // Its queue is full and not yet handed over when Alice speaks again.
      const sendingLast = alice.chatRoom.sendMessage('once listed')

      releaseHistory()
      await sendingLast
      await waitFor(
        () => liveTextsReceived(newcomer).length === heldMessageLimit + 1,
        'every message to arrive'
      )

      expect(liveTextsReceived(newcomer)).toEqual([...said, 'once listed'])
    })

    it('is not in the history another peer hands a slow newcomer, so it shows once', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const carol = createClient(network, 2)

      await joinAll(alice, carol)

      // Neither has heard Bob announce himself when Alice speaks.
      const releaseBobToAlice = delayAnnouncementsFrom(
        alice.transport,
        'peer-1'
      )
      const releaseBobToCarol = delayAnnouncementsFrom(
        carol.transport,
        'peer-1'
      )

      await bob.chatRoom.join()
      await waitFor(
        () => bob.chatRoom.getPeers().length === 2,
        'Bob to list both'
      )
      await alice.chatRoom.sendMessage('while Bob was unlisted')
      await waitFor(
        () => carol.chatRoom.getMessageLog().length === 1,
        'Carol to receive it'
      )

      releaseBobToCarol()
      await waitFor(
        () => carol.chatRoom.getPeers().length === 2,
        'Carol to list Bob'
      )
      await settle()
      releaseBobToAlice()

      await waitFor(
        () => bob.chatRoom.getMessageLog().length >= 1,
        'the message to reach Bob'
      )
      await settle()

      // Once, and live from Alice as before, not relayed in Carol's history.
      expect(textsOf(bob.chatRoom.getMessageLog())).toEqual([
        'while Bob was unlisted',
      ])
      expect(bob.chatRoom.getMessageLog()[0]).not.toHaveProperty('isRelayed')
    })

    it('is dropped when the peer leaves without announcing itself', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const lurker = createRawPeer(network, 'peer-9')

      await alice.chatRoom.sendMessage('while the lurker was here')
      lurker.transport.leaveRoom()
      await settle()

      // Back under the same peer id, and announcing itself this time.
      const returning = createRawPeer(network, 'peer-9')

      await returning.announce(await metadataOf(2))
      await waitFor(
        () =>
          actionsReceived(returning).includes(PeerAction.MESSAGE_TRANSCRIPT),
        'the history to arrive'
      )
      await settle()

      // It is handed the history like any newcomer, but nothing live.
      expect(transcriptTextsReceived(returning)).toEqual([
        ['while the lurker was here'],
      ])
      expect(liveTextsReceived(returning)).toEqual([])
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

      onDirectMessage(payload => {
        const message = parseUnsentMessage(payload)

        if (!message) throw new TypeError('Alice sent a malformed message')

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
