import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ChatRoom } from 'core/chat/ChatRoom'
import { ChatRoomEvent } from 'core/chat/events'
import { findPeer } from 'core/chat/peers'
import { generateIdentityChallenge } from 'core/chat/identity'
import { encryption } from 'core/crypto/Encryption'
import { PeerAction } from 'core/models/network'
import {
  Message,
  InlineMedia,
  isMessageReceived,
  PeerVerificationState,
  UnsentInlineMedia,
  UnsentMessage,
} from 'core/models/chat'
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
  peerFileKey,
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

  /**
   * Holds back the `peerAction` frames `transport` receives from `fromPeerId`
   * until the returned function is called.
   */
  const delayFramesFrom = (
    transport: InMemoryTransport,
    fromPeerId: string,
    peerAction: PeerAction
  ) => {
    const receive = transport.receiveAction
    const heldAction = `${ActionNamespace.GROUP}.${peerAction}`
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
   * Holds back the announcements `transport` receives from `fromPeerId`: that
   * peer is connected, but this one does not list it yet, as when an
   * announcement is slow to arrive.
   */
  const delayAnnouncementsFrom = (
    transport: InMemoryTransport,
    fromPeerId: string
  ) => delayFramesFrom(transport, fromPeerId, PeerAction.PEER_METADATA)

  /**
   * Holds back the identity proofs `transport` receives from `fromPeerId`,
   * so that its check is still running until they are let through.
   */
  const delayProofsFrom = (transport: InMemoryTransport, fromPeerId: string) =>
    delayFramesFrom(transport, fromPeerId, PeerAction.IDENTITY_PROOF)

  /**
   * Passes the `peerAction` sends `transport` makes through `wrap`, so that a
   * test can hold them back or make them fail. Called before the room joins,
   * which is when it makes its actions.
   */
  const wrapSendsOf = (
    transport: InMemoryTransport,
    peerAction: PeerAction,
    wrap: <T extends DataPayload>(send: ActionSender<T>) => ActionSender<T>
  ) => {
    const makeAction = transport.makeAction

    transport.makeAction = <T extends DataPayload>(
      action: PeerAction,
      namespace: ActionNamespace
    ): PeerRoomAction<T> => {
      const [send, ...rest] = makeAction<T>(action, namespace)

      return action === peerAction ? [wrap(send), ...rest] : [send, ...rest]
    }
  }

  /**
   * Keeps the `peerAction` sends `transport` makes pending, and undelivered,
   * until the returned function is called.
   */
  const holdSendsOf = (
    transport: InMemoryTransport,
    peerAction: PeerAction
  ) => {
    let release: () => void = () => undefined
    const released = new Promise<void>(resolve => {
      release = resolve
    })

    wrapSendsOf(transport, peerAction, send => async (data, options) => {
      await released

      return send(data, options)
    })

    return () => release()
  }

  /** The verification state the first entry of `client`'s log shows. */
  const firstEntryVerification = ({ chatRoom }: { chatRoom: ChatRoom }) => {
    const [entry] = chatRoom.getMessageLog()

    return entry && isMessageReceived(entry)
      ? entry.authorVerificationState
      : undefined
  }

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

  describe('a message sent while a connected peer is not listed yet', () => {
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

    it('shows once when it is in the history handed over as well', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await alice.chatRoom.join()

      const releaseBob = delayAnnouncementsFrom(alice.transport, 'peer-1')

      await bob.chatRoom.join()
      await waitFor(
        () => bob.chatRoom.getPeers().length === 1,
        'Bob to list Alice'
      )
      await alice.chatRoom.sendMessage('in the history and sent live')

      const onMessageReceived = vi.fn()

      bob.chatRoom.on(ChatRoomEvent.MESSAGE_RECEIVED, onMessageReceived)
      releaseBob()

      await waitFor(
        () => bob.chatRoom.getMessageLog().length === 1,
        'the message to reach Bob'
      )
      await settle()

      expect(textsOf(bob.chatRoom.getMessageLog())).toEqual([
        'in the history and sent live',
      ])
      // Shown from the history first, so the live copy is not announced anew.
      expect(onMessageReceived).not.toHaveBeenCalled()
    })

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
      await settle()

      expect(bob.chatRoom.getMessageLog()).toEqual([])

      releaseBob()

      await waitFor(
        () => bob.chatRoom.getMessageLog().length === 1,
        'the message to reach Bob once Alice lists him'
      )
      expect(textsOf(bob.chatRoom.getMessageLog())).toEqual([
        'said while Bob was unlisted',
      ])
    })

    it('is handed over after the history, and only the most recent a transcript holds', async () => {
      const alice = createClient(network, 0, { transcriptSizeLimit: 2 })

      await alice.chatRoom.join()

      const lurker = createRawPeer(network, 'peer-9')

      await alice.chatRoom.sendMessage('one')
      await alice.chatRoom.sendMessage('two')
      await alice.chatRoom.sendMessage('three')
      await settle()

      expect(lurker.contentReceived).toEqual([])

      await lurker.announce(await metadataOf(2))
      await waitFor(
        () => liveTextsReceived(lurker).length === 2,
        'the queued messages to arrive'
      )
      await settle()

      expect(liveTextsReceived(lurker)).toEqual(['two', 'three'])
      expect(actionsReceived(lurker)[0]).toBe(PeerAction.MESSAGE_TRANSCRIPT)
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
      expect(
        actionsReceived(newcomer).indexOf(PeerAction.MESSAGE_TRANSCRIPT)
      ).toBeLessThan(actionsReceived(newcomer).indexOf(PeerAction.MESSAGE))
      expect(alice.chatRoom.getMessageLog().every(isMessageReceived)).toBe(true)
    })

    it('is not handed over when its send failed', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      let isFailing = false

      wrapSendsOf(
        alice.transport,
        PeerAction.MESSAGE,
        send => async (data, options) => {
          if (isFailing) throw new Error('The connection dropped')

          return send(data, options)
        }
      )

      await joinAll(alice, bob)

      const newcomer = createRawPeer(network, 'peer-9')

      isFailing = true
      await alice.chatRoom.sendMessage('never delivered')
      isFailing = false

      // Alice is shown that it did not go out...
      expect(alice.chatRoom.getMessageLog().some(isMessageReceived)).toBe(false)

      await newcomer.announce(await metadataOf(2))
      await waitFor(
        () =>
          newcomer.contentReceived.some(
            ({ peerAction, peerId }) =>
              peerAction === PeerAction.MESSAGE_TRANSCRIPT &&
              peerId === 'peer-0'
          ),
        "Alice's history to arrive"
      )
      await settle()

      // ...so no one is handed it later either.
      expect(liveTextsReceived(newcomer)).toEqual([])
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
      expect(liveTextsReceived(returning)).toEqual([])
    })
  })

  describe('the window for announcing late', () => {
    const window = 30

    const outlastWindow = () =>
      new Promise(resolve => setTimeout(resolve, window * 3))

    it('hands a peer listed only after it closes nothing said while it hid', async () => {
      // Private, so that no history is handed over either: a peer that lurks
      // and then announces itself learns nothing of what it lurked through.
      const alice = createClient(network, 0, {
        password: 'pw',
        lateAnnouncementWindow: window,
      })

      await alice.chatRoom.join()

      const lurker = createRawPeer(network, 'peer-9')

      await alice.chatRoom.sendMessage('said while the lurker hid')
      await outlastWindow()
      await lurker.announce(await metadataOf(2))
      await waitFor(
        () => alice.chatRoom.getPeers().length === 1,
        'Alice to list the lurker'
      )
      await settle()

      // Only what a newcomer is greeted with: Alice's typing status.
      expect(actionsReceived(lurker)).toEqual([PeerAction.TYPING_STATUS_CHANGE])
    })

    it('drops what it kept for a peer once it has closed', async () => {
      const alice = createClient(network, 0, {
        password: 'pw',
        lateAnnouncementWindow: window,
      })
      const now = vi.spyOn(alice.adapters.clock, 'now').mockReturnValue(1_000)

      try {
        await alice.chatRoom.join()

        const lurker = createRawPeer(network, 'peer-9')

        // Kept for it while the window is open...
        await alice.chatRoom.sendMessage('said while the window was open')

        // ...and dropped, with the peer, by the first send after it closes.
        now.mockReturnValue(1_000 + window + 1)
        await alice.chatRoom.sendMessage('said after the window closed')

        // Back inside the window, nothing stale is left to hand over.
        now.mockReturnValue(1_000)
        await lurker.announce(await metadataOf(2))
        await waitFor(
          () => alice.chatRoom.getPeers().length === 1,
          'Alice to list the lurker'
        )
        await settle()

        expect(actionsReceived(lurker)).toEqual([
          PeerAction.TYPING_STATUS_CHANGE,
        ])
      } finally {
        now.mockRestore()
      }
    })
  })

  describe('a repeated message id', () => {
    /**
     * Joins Alice and Bob, has Bob say something, and returns the entry Alice
     * shows for it, with a way to send her frames from Bob's connection.
     */
    const setUpBobsMessage = async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)
      await bob.chatRoom.sendMessage('what Bob said')
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        "Bob's message to reach Alice"
      )

      const [shown] = alice.chatRoom.getMessageLog()

      if (!shown || !isMessageReceived(shown) || !('text' in shown)) {
        throw new Error("Alice does not show Bob's message")
      }

      const onMessageReceived = vi.fn()

      alice.chatRoom.on(ChatRoomEvent.MESSAGE_RECEIVED, onMessageReceived)

      const [sendMessage] = bob.transport.makeAction<UnsentMessage>(
        PeerAction.MESSAGE,
        ActionNamespace.GROUP
      )
      const [sendInlineMedia] = bob.transport.makeAction<UnsentInlineMedia>(
        PeerAction.MEDIA_MESSAGE,
        ActionNamespace.GROUP
      )

      const { authorId, id, timeSent, text } = shown

      return {
        alice,
        shown,
        sent: { authorId, id, timeSent, text },
        onMessageReceived,
        sendMessage,
        sendInlineMedia,
      }
    }

    it('skips an exact copy of what is shown', async () => {
      const { alice, shown, sent, onMessageReceived, sendMessage } =
        await setUpBobsMessage()

      await sendMessage(sent)
      await settle()

      expect(alice.chatRoom.getMessageLog()).toEqual([shown])
      expect(onMessageReceived).not.toHaveBeenCalled()
    })

    it('shows other text under it as a new message, leaving the first as it was', async () => {
      const { alice, shown, sent, onMessageReceived, sendMessage } =
        await setUpBobsMessage()

      await sendMessage({ ...sent, text: 'an edit Bob never made visible' })
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 2,
        'the second message to be shown'
      )

      expect(alice.chatRoom.getMessageLog()[0]).toEqual(shown)
      expect(textsOf(alice.chatRoom.getMessageLog())).toEqual([
        'what Bob said',
        'an edit Bob never made visible',
      ])
      expect(onMessageReceived).toHaveBeenCalledTimes(1)
    })

    it('shows another kind under it as a new entry, leaving the first as it was', async () => {
      const { alice, shown, sent, sendInlineMedia } = await setUpBobsMessage()

      await sendInlineMedia({
        authorId: sent.authorId,
        id: sent.id,
        timeSent: sent.timeSent,
        magnetURI: magnetFor('picture'),
        fileKey: peerFileKey,
      })
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 2,
        'the image to be shown'
      )

      expect(alice.chatRoom.getMessageLog()[0]).toEqual(shown)
      expect(alice.chatRoom.getMessageLog()[1]).toMatchObject({
        id: sent.id,
        magnetURI: magnetFor('picture'),
      })
    })

    it("cannot be used by an impostor listed under the author's id to rewrite or mark down what is shown", async () => {
      const { alice, shown, sent, onMessageReceived } = await setUpBobsMessage()

      expect(shown.authorVerificationState).toBe(PeerVerificationState.VERIFIED)

      // Bob's public key, so it is listed under Bob's user id, but it cannot
      // prove it holds the key.
      const impostor = createRawPeer(network, 'peer-9')

      await impostor.announce(await metadataOf(1))
      await waitFor(
        () => alice.chatRoom.getPeers().length === 2,
        'the impostor to be listed'
      )

      const [sendAsImpostor] = impostor.transport.makeAction<UnsentMessage>(
        PeerAction.MESSAGE,
        ActionNamespace.GROUP
      )

      // An exact copy changes nothing, its verification included...
      await sendAsImpostor(sent)
      await settle()

      expect(alice.chatRoom.getMessageLog()).toEqual([shown])

      // ...and other text is a message of its own, never Bob's.
      await sendAsImpostor({ ...sent, text: 'forged' })
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 2,
        'the forgery to be shown'
      )

      const [first, second] = alice.chatRoom.getMessageLog()

      expect(first).toEqual(shown)
      expect(second).toMatchObject({ id: sent.id, text: 'forged' })
      expect(
        second && isMessageReceived(second) && second.authorVerificationState
      ).not.toBe(PeerVerificationState.VERIFIED)
      expect(onMessageReceived).toHaveBeenCalledTimes(1)
    })

    it('marks a relayed copy verified when its verified author sends it live', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const carol = createClient(network, 2)

      await joinAll(alice, bob)

      // Neither lists Carol yet, but Carol lists and verifies both of them.
      const releaseAtAlice = delayAnnouncementsFrom(alice.transport, 'peer-2')
      const releaseAtBob = delayAnnouncementsFrom(bob.transport, 'peer-2')

      await carol.chatRoom.join()
      await waitFor(
        () =>
          carol.chatRoom.getPeers().length === 2 &&
          carol.chatRoom
            .getPeers()
            .every(
              ({ verificationState }) =>
                verificationState === PeerVerificationState.VERIFIED
            ),
        'Carol to list and verify Alice and Bob'
      )

      // Queued for Carol at Bob, and relayed to her by Alice first.
      await bob.chatRoom.sendMessage('relayed, then sent')
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        "Bob's message to reach Alice"
      )

      releaseAtAlice()
      await waitFor(
        () => carol.chatRoom.getMessageLog().length === 1,
        "Alice's history to reach Carol"
      )
      expect(carol.chatRoom.getMessageLog()[0]).toMatchObject({
        isRelayed: true,
      })

      releaseAtBob()
      await waitFor(() => {
        const [entry] = carol.chatRoom.getMessageLog()

        return (
          entry !== undefined &&
          isMessageReceived(entry) &&
          entry.authorVerificationState === PeerVerificationState.VERIFIED
        )
      }, "Bob's live copy to vouch for the relayed one")

      expect(carol.chatRoom.getMessageLog()).toHaveLength(1)
      expect(carol.chatRoom.getMessageLog()[0]).not.toHaveProperty('isRelayed')
      expect(textsOf(carol.chatRoom.getMessageLog())).toEqual([
        'relayed, then sent',
      ])
    })

    it("vouches for its author's message once the author passes, though an impostor's copy came first", async () => {
      const alice = createClient(network, 0, {
        identityVerificationTimeout: 500,
      })
      const bob = createClient(network, 1)

      await alice.chatRoom.join()

      // Bob's public key, so it is listed under Bob's user id, and never
      // proves it: its check times out.
      const impostor = createRawPeer(network, 'peer-9')

      await impostor.announce(await metadataOf(1))
      await waitFor(
        () => alice.chatRoom.getPeers().length === 1,
        'the impostor to be listed'
      )

      const message: UnsentMessage = {
        authorId: userIds[1],
        id: 'bobs-message',
        timeSent: 1,
        text: 'what Bob said',
      }
      const [sendAsImpostor] = impostor.transport.makeAction<UnsentMessage>(
        PeerAction.MESSAGE,
        ActionNamespace.GROUP
      )

      await sendAsImpostor(message)
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        "the impostor's copy to be shown"
      )

      // Bob's own copy arrives while his check is still running.
      const releaseBobsProof = delayProofsFrom(alice.transport, 'peer-1')

      await bob.chatRoom.join()
      await waitFor(
        () =>
          findPeer(alice.chatRoom.getPeers(), 'peer-1')?.verificationState ===
          PeerVerificationState.VERIFYING,
        'Alice to list Bob and check him'
      )

      const [sendAsBob] = bob.transport.makeAction<UnsentMessage>(
        PeerAction.MESSAGE,
        ActionNamespace.GROUP
      )

      await sendAsBob(message)
      await settle()

      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
      expect(firstEntryVerification(alice)).toBe(
        PeerVerificationState.VERIFYING
      )

      releaseBobsProof()
      await waitFor(
        () => firstEntryVerification(alice) === PeerVerificationState.VERIFIED,
        'Bob passing to vouch for his message'
      )

      // The impostor failing afterwards does not mark it down.
      await waitFor(
        () =>
          findPeer(alice.chatRoom.getPeers(), 'peer-9')?.verificationState ===
          PeerVerificationState.UNVERIFIED,
        "the impostor's check to time out"
      )
      expect(firstEntryVerification(alice)).toBe(PeerVerificationState.VERIFIED)
      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
    })

    it('vouches for a relayed entry once its author, mid-check when the live copy came, passes', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const carol = createClient(network, 2)

      await joinAll(alice, bob)

      const releaseAtAlice = delayAnnouncementsFrom(alice.transport, 'peer-2')
      const releaseAtBob = delayAnnouncementsFrom(bob.transport, 'peer-2')
      const releaseBobsProof = delayProofsFrom(carol.transport, 'peer-1')

      await carol.chatRoom.join()
      await waitFor(
        () =>
          findPeer(carol.chatRoom.getPeers(), 'peer-0')?.verificationState ===
            PeerVerificationState.VERIFIED &&
          findPeer(carol.chatRoom.getPeers(), 'peer-1')?.verificationState ===
            PeerVerificationState.VERIFYING,
        'Carol to verify Alice and still be checking Bob'
      )

      await bob.chatRoom.sendMessage('relayed, then sent mid-check')
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        "Bob's message to reach Alice"
      )

      releaseAtAlice()
      await waitFor(
        () => carol.chatRoom.getMessageLog().length === 1,
        "Alice's history to reach Carol"
      )

      // Bob lists Carol and hands over his queued copy while she checks him.
      releaseAtBob()
      await waitFor(
        () => bob.chatRoom.getPeers().some(({ peerId }) => peerId === 'peer-2'),
        'Bob to list Carol'
      )
      await settle()

      expect(carol.chatRoom.getMessageLog()).toHaveLength(1)
      expect(carol.chatRoom.getMessageLog()[0]).toMatchObject({
        isRelayed: true,
      })

      releaseBobsProof()
      await waitFor(
        () => firstEntryVerification(carol) === PeerVerificationState.VERIFIED,
        'Bob passing to vouch for the relayed entry'
      )

      expect(carol.chatRoom.getMessageLog()).toHaveLength(1)
      expect(carol.chatRoom.getMessageLog()[0]).not.toHaveProperty('isRelayed')
    })

    it('raises nothing for a copy from a peer whose check fails', async () => {
      const alice = createClient(network, 0, {
        identityVerificationTimeout: 200,
      })

      await alice.chatRoom.join()

      const message: UnsentMessage = {
        authorId: userIds[1],
        id: 'bobs-message',
        timeSent: 1,
        text: 'what Bob said',
      }

      // Two impostors with Bob's public key, neither of which proves it.
      for (const peerId of ['peer-8', 'peer-9']) {
        const impostor = createRawPeer(network, peerId)
        const [send] = impostor.transport.makeAction<UnsentMessage>(
          PeerAction.MESSAGE,
          ActionNamespace.GROUP
        )

        await impostor.announce(await metadataOf(1))
        await waitFor(
          () =>
            alice.chatRoom.getPeers().some(({ peerId: id }) => id === peerId),
          `${peerId} to be listed`
        )
        await send(message)
        await settle()
      }

      await waitFor(
        () =>
          alice.chatRoom
            .getPeers()
            .every(
              ({ verificationState }) =>
                verificationState === PeerVerificationState.UNVERIFIED
            ),
        'both checks to time out'
      )

      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
      expect(firstEntryVerification(alice)).toBe(
        PeerVerificationState.UNVERIFIED
      )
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
