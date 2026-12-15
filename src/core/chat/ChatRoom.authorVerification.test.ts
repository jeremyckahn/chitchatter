import { beforeEach, describe, expect, it } from 'vitest'

import { signIdentityChallenge } from 'core/chat/identity'
import { encryption } from 'core/crypto/Encryption'
import { PeerAction } from 'core/models/network'
import {
  isMessageReceived,
  PeerVerificationState,
  UnsentMessage,
} from 'core/models/chat'
import {
  createInMemoryNetwork,
  InMemoryTransport,
} from 'core/transport/InMemoryTransport'
import { ActionNamespace, DataPayload } from 'core/transport/types'
import { itemAt } from 'test-utils/itemAt'
import {
  setUpTestIdentities,
  ClientIndex,
  keyPairs,
  userIds,
  roomId,
  Client,
  createClient,
  createRawPeer,
  waitFor,
  settle,
  joinAll,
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

  describe('author verification on received messages', () => {
    /** Short enough for a test to wait out, long enough for real crypto. */
    const shortTimeout = 1_500

    /** Sends a message signed, as its author, by identity `signer`. */
    const sendMessageFrom = async (
      transport: InMemoryTransport,
      id: string,
      target: string,
      signer: ClientIndex
    ) => {
      const [sendMessage] = transport.makeAction<UnsentMessage>(
        PeerAction.MESSAGE,
        ActionNamespace.GROUP
      )

      await sendMessage(
        await signAs(signer, {
          id,
          text: `text of ${id}`,
          timeSent: 1,
          authorId: userIds[signer],
        }),
        { target }
      )
    }

    const verificationOf = (client: Client, id: string) => {
      const entry = client.chatRoom
        .getMessageLog()
        .find(message => message.id === id)

      if (!entry) throw new Error(`No message ${id} in the log`)

      return isMessageReceived(entry)
        ? entry.authorVerificationState
        : undefined
    }

    const announceAs = async (
      peer: ReturnType<typeof createRawPeer>,
      keyIndex: ClientIndex,
      userId = userIds[keyIndex]
    ) =>
      peer.announce({
        userId,
        customUsername: '',
        publicKeyString: await encryption.stringifyCryptoKey(
          keyPairs[keyIndex].publicKey
        ),
      })

    it('marks a message from a verified peer VERIFIED', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)
      await bob.chatRoom.sendMessage('hello')
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        'the message to arrive'
      )

      const [received] = alice.chatRoom.getMessageLog()

      expect(received).toMatchObject({
        authorId: userIds[1],
        authorVerificationState: PeerVerificationState.VERIFIED,
      })
    })

    it('does not mark the sender’s own messages', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)
      await bob.chatRoom.sendMessage('hello')
      await waitFor(
        () => bob.chatRoom.getMessageLog().every(isMessageReceived),
        'the message to be delivered'
      )

      expect(itemAt(bob.chatRoom.getMessageLog(), 0)).not.toHaveProperty(
        'authorVerificationState'
      )
    })

    it('marks a message sent mid-check VERIFYING, then gives it the verdict', async () => {
      const alice = createClient(network, 0)
      const bob = createRawPeer(network, 'peer-1')

      await alice.chatRoom.join()
      await announceAs(bob, 1)
      await waitFor(
        () => bob.challengesReceived.length === 1,
        'alice to challenge bob'
      )

      await sendMessageFrom(bob.transport, 'early', 'peer-0', 1)
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        'the message to arrive'
      )

      expect(verificationOf(alice, 'early')).toBe(
        PeerVerificationState.VERIFYING
      )

      const { challenge } = itemAt(bob.challengesReceived, 0)

      await bob.prove(
        {
          challenge,
          identitySignatureBase64: await signIdentityChallenge({
            encryptionService: encryption,
            privateKey: keyPairs[1].privateKey,
            statement: {
              roomId,
              userId: userIds[1],
              proverPeerId: 'peer-1',
              challenge,
            },
          }),
        },
        'peer-0'
      )
      await waitFor(
        () => verificationOf(alice, 'early') === PeerVerificationState.VERIFIED,
        'the message to take on the verdict'
      )
    })

    it('marks what a peer naming another user’s id sends UNVERIFIED', async () => {
      const alice = createClient(network, 0)
      const mallory = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()
      await announceAs(mallory, 2, userIds[1])
      await waitFor(
        () => alice.chatRoom.getPeers().length === 1,
        'alice to list mallory'
      )

      await sendMessageFrom(mallory.transport, 'phish', 'peer-0', 2)
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        'the message to arrive'
      )

      expect(verificationOf(alice, 'phish')).toBe(
        PeerVerificationState.UNVERIFIED
      )
    })

    /**
     * A replayed announcement names the real user's id and key, so the peer
     * is listed as that user. It does not hold their private key, so nothing
     * it sends is signed as them, and none of it may be shown under their
     * name.
     */
    it('drops what a replayer sends, which it cannot sign as the user it replays', async () => {
      const alice = createClient(network, 0)
      const mallory = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()
      await announceAs(mallory, 1)
      await waitFor(
        () => alice.chatRoom.getPeers().length === 1,
        'alice to list mallory as bob'
      )

      // Signed with the only key Mallory has: her own.
      await sendMessageFrom(mallory.transport, 'replayed', 'peer-0', 2)
      await settle()

      expect(alice.chatRoom.getMessageLog()).toEqual([])
      expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
        'Dropped a message from peer peer-9 that it did not sign as itself'
      )
    })

    it('marks a peer’s messages UNVERIFIED once its challenge goes unanswered', async () => {
      const alice = createClient(network, 0, {
        identityVerificationTimeout: shortTimeout,
      })
      const mallory = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()
      await announceAs(mallory, 2)
      await waitFor(
        () => mallory.challengesReceived.length === 1,
        'alice to challenge mallory'
      )

      await sendMessageFrom(mallory.transport, 'unproven', 'peer-0', 2)
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        'the message to arrive'
      )

      expect(verificationOf(alice, 'unproven')).toBe(
        PeerVerificationState.VERIFYING
      )

      await waitFor(
        () =>
          verificationOf(alice, 'unproven') ===
          PeerVerificationState.UNVERIFIED,
        'the unanswered challenge to time out',
        shortTimeout * 3
      )
    }, 10_000)

    it('marks messages UNVERIFIED when their sender leaves before proving itself', async () => {
      const alice = createClient(network, 0)
      const bob = createRawPeer(network, 'peer-1')

      await alice.chatRoom.join()
      await announceAs(bob, 1)
      await waitFor(
        () => bob.challengesReceived.length === 1,
        'alice to challenge bob'
      )

      await sendMessageFrom(bob.transport, 'parting', 'peer-0', 1)
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        'the message to arrive'
      )

      bob.transport.leaveRoom()

      await waitFor(
        () =>
          verificationOf(alice, 'parting') === PeerVerificationState.UNVERIFIED,
        'the message to be marked unverified'
      )
    })

    it('marks messages UNVERIFIED when their sender switches identity before proving the first', async () => {
      const alice = createClient(network, 0)
      const bob = createRawPeer(network, 'peer-1')

      await alice.chatRoom.join()
      await announceAs(bob, 1)
      await waitFor(
        () => bob.challengesReceived.length === 1,
        'alice to challenge bob'
      )

      await sendMessageFrom(bob.transport, 'first-identity', 'peer-0', 1)
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        'the message to arrive'
      )

      // Bob now proves possession of a different key. That proves nothing
      // about the identity the first message was written under.
      bob.answerChallengesWith(keyPairs[2].privateKey, userIds[2])
      await announceAs(bob, 2)
      await waitFor(
        () =>
          alice.chatRoom.getPeers()[0]?.verificationState ===
          PeerVerificationState.VERIFIED,
        'bob to prove his second identity'
      )

      expect(verificationOf(alice, 'first-identity')).toBe(
        PeerVerificationState.UNVERIFIED
      )
    })

    describe('in a backfill', () => {
      const sendTranscriptFrom = async (
        transport: InMemoryTransport,
        entries: Array<[ClientIndex, string]>,
        target: string
      ) => {
        const [sendTranscript] = transport.makeAction<DataPayload>(
          PeerAction.MESSAGE_TRANSCRIPT,
          ActionNamespace.GROUP
        )

        await sendTranscript(
          await signedTranscriptOf(
            entries.map(([author, id]) => [
              author,
              { id, text: `text of ${id}`, timeSent: 1 },
            ])
          ),
          { target }
        )
      }

      const isRelayed = (client: Client, id: string) => {
        const entry = client.chatRoom
          .getMessageLog()
          .find(message => message.id === id)

        if (!entry) throw new Error(`No message ${id} in the log`)

        return isMessageReceived(entry) && entry.isRelayed === true
      }

      const isVerified = (client: Client) =>
        client.chatRoom.getPeers()[0]?.verificationState ===
        PeerVerificationState.VERIFIED

      it('shows every signed entry as relayed history, with no verdict, whoever wrote it', async () => {
        // An entry stands on its author's signature, not on the identity
        // check of the peer that relayed it: one the relaying peer wrote
        // itself is history like any other.
        const alice = createClient(network, 0)
        const bob = createRawPeer(network, 'peer-1')

        bob.answerChallengesWith(keyPairs[1].privateKey, userIds[1])

        await alice.chatRoom.join()
        await announceAs(bob, 1)
        await waitFor(() => isVerified(alice), 'bob to be verified')

        await sendTranscriptFrom(
          bob.transport,
          [
            [1, 'own'],
            [2, 'others'],
            [0, 'by-alice'],
          ],
          'peer-0'
        )
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 3,
          'the backfill to land'
        )

        for (const id of ['own', 'others', 'by-alice']) {
          expect(isRelayed(alice, id)).toBe(true)
          expect(verificationOf(alice, id)).toBeUndefined()
        }
      })

      it('shows a backfill from a sender that announces itself late, once it is listed', async () => {
        const alice = createClient(network, 0)
        const bob = createRawPeer(network, 'peer-1')

        bob.answerChallengesWith(keyPairs[1].privateKey, userIds[1])

        await alice.chatRoom.join()
        await sendTranscriptFrom(
          bob.transport,
          [
            [1, 'own'],
            [2, 'others'],
          ],
          'peer-0'
        )
        await settle()

        // Nobody is listed for the connection yet, so the backfill is held
        // rather than shown.
        expect(alice.chatRoom.getMessageLog()).toEqual([])

        await announceAs(bob, 1)
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 2,
          'bob’s backfill to land'
        )

        expect(isRelayed(alice, 'own')).toBe(true)
        expect(isRelayed(alice, 'others')).toBe(true)
      })

      it('never shows a backfill from a peer that does not announce itself, whoever wrote it', async () => {
        // Mallory hands over genuine history by Bob without announcing
        // herself. The real Bob proving his identity afterwards must not
        // bring it into view: it came from nobody in the peer list.
        const alice = createClient(network, 0)
        const mallory = createRawPeer(network, 'peer-9')
        const bob = createRawPeer(network, 'peer-1')

        bob.answerChallengesWith(keyPairs[1].privateKey, userIds[1])

        await alice.chatRoom.join()
        await sendTranscriptFrom(mallory.transport, [[1, 'relayed']], 'peer-0')

        await announceAs(bob, 1)
        await waitFor(() => isVerified(alice), 'bob to be verified')
        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([])
      })
    })

    it('keeps its verdicts out of the transcript it hands a newcomer', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)
      await bob.chatRoom.sendMessage('hello')
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        'the message to arrive'
      )
      await waitFor(
        () =>
          verificationOf(alice, alice.chatRoom.getMessageLog()[0]?.id ?? '') ===
          PeerVerificationState.VERIFIED,
        'the message to arrive verified'
      )
      await bob.chatRoom.leave()
      bob.transport.leaveRoom()

      // History is handed over once the newcomer has announced itself.
      const newcomer = createRawPeer(network, 'peer-5')

      await announceAs(newcomer, 2)

      const transcripts = () =>
        newcomer.contentReceived.filter(
          ({ peerAction }) => peerAction === PeerAction.MESSAGE_TRANSCRIPT
        )

      await waitFor(() => transcripts().length === 1, 'the backfill to arrive')

      expect(itemAt(transcripts(), 0).data).toEqual({
        authorKeys: [await publicKeyStringOf(1)],
        entries: [
          expect.not.objectContaining({
            authorVerificationState: expect.anything(),
          }),
        ],
      })
    })
  })
})
