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
import {
  ActionNamespace,
  DataPayload,
  PeerHookType,
} from 'core/transport/types'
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
  joinAll,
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

    const sendMessageFrom = async (
      transport: InMemoryTransport,
      id: string,
      target: string
    ) => {
      const [sendMessage] = transport.makeAction<UnsentMessage>(
        PeerAction.MESSAGE,
        ActionNamespace.GROUP
      )

      await sendMessage(
        { id, text: `text of ${id}`, timeSent: 1, authorId: 'anyone' },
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

      await sendMessageFrom(bob.transport, 'early', 'peer-0')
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

      await sendMessageFrom(mallory.transport, 'phish', 'peer-0')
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
     * is listed, and what it sends attributed, as that user. Only the mark
     * tells the two apart.
     */
    it('marks a replayer’s messages UNVERIFIED once its challenge goes unanswered', async () => {
      const alice = createClient(network, 0, {
        identityVerificationTimeout: shortTimeout,
      })
      const mallory = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()
      await announceAs(mallory, 1)
      await waitFor(
        () => mallory.challengesReceived.length === 1,
        'alice to challenge mallory'
      )

      await sendMessageFrom(mallory.transport, 'replayed', 'peer-0')
      await waitFor(
        () => alice.chatRoom.getMessageLog().length === 1,
        'the message to arrive'
      )

      expect(itemAt(alice.chatRoom.getMessageLog(), 0).authorId).toBe(
        userIds[1]
      )
      expect(verificationOf(alice, 'replayed')).toBe(
        PeerVerificationState.VERIFYING
      )

      await waitFor(
        () =>
          verificationOf(alice, 'replayed') ===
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

      await sendMessageFrom(bob.transport, 'parting', 'peer-0')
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

      await sendMessageFrom(bob.transport, 'first-identity', 'peer-0')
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
        authors: Record<string, string>,
        target: string
      ) => {
        const [sendTranscript] = transport.makeAction<DataPayload>(
          PeerAction.MESSAGE_TRANSCRIPT,
          ActionNamespace.GROUP
        )

        await sendTranscript(
          Object.entries(authors).map(([id, authorId]) => ({
            id,
            text: `text of ${id}`,
            timeSent: 1,
            timeReceived: 1,
            authorId,
          })),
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

      it('attributes the entries its verified sender wrote to it, and leaves the rest relayed', async () => {
        const alice = createClient(network, 0)
        const bob = createRawPeer(network, 'peer-1')

        bob.answerChallengesWith(keyPairs[1].privateKey, userIds[1])

        await alice.chatRoom.join()
        await announceAs(bob, 1)
        await waitFor(() => isVerified(alice), 'bob to be verified')

        await sendTranscriptFrom(
          bob.transport,
          { own: userIds[1], others: userIds[2], 'as-alice': userIds[0] },
          'peer-0'
        )
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 3,
          'the backfill to land'
        )

        expect(isRelayed(alice, 'own')).toBe(false)
        expect(verificationOf(alice, 'own')).toBe(
          PeerVerificationState.VERIFIED
        )

        // What bob says about anyone else, alice included, is still only his
        // account of it.
        for (const id of ['others', 'as-alice']) {
          expect(isRelayed(alice, id)).toBe(true)
          expect(verificationOf(alice, id)).toBeUndefined()
        }
      })

      it('attributes them once a sender that backfilled before announcing itself is listed and verified', async () => {
        const alice = createClient(network, 0)
        const bob = createRawPeer(network, 'peer-1')

        bob.answerChallengesWith(keyPairs[1].privateKey, userIds[1])

        await alice.chatRoom.join()
        await sendTranscriptFrom(
          bob.transport,
          { own: userIds[1], others: userIds[2] },
          'peer-0'
        )
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 2,
          'the backfill to land'
        )

        // Nobody is listed for the connection yet, so there is no one to
        // attribute anything to.
        expect(isRelayed(alice, 'own')).toBe(true)

        await announceAs(bob, 1)
        await waitFor(
          () => verificationOf(alice, 'own') === PeerVerificationState.VERIFIED,
          'bob’s own entry to take on his verdict'
        )

        expect(isRelayed(alice, 'own')).toBe(false)
        expect(isRelayed(alice, 'others')).toBe(true)
      })

      it('marks a replayer’s own entries UNVERIFIED once its challenge goes unanswered', async () => {
        const alice = createClient(network, 0, {
          identityVerificationTimeout: shortTimeout,
        })
        const mallory = createRawPeer(network, 'peer-9')

        await alice.chatRoom.join()
        await announceAs(mallory, 1)
        await waitFor(
          () => alice.chatRoom.getPeers().length === 1,
          'alice to list mallory as bob'
        )

        await sendTranscriptFrom(
          mallory.transport,
          { 'as-bob': userIds[1] },
          'peer-0'
        )
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 1,
          'the backfill to land'
        )

        expect(verificationOf(alice, 'as-bob')).toBe(
          PeerVerificationState.VERIFYING
        )

        await waitFor(
          () =>
            verificationOf(alice, 'as-bob') ===
            PeerVerificationState.UNVERIFIED,
          'the unanswered challenge to time out'
        )
        expect(isRelayed(alice, 'as-bob')).toBe(false)
      })

      it('never attributes entries to a peer other than the one that sent them', async () => {
        // Mallory hands over history "by" Bob without announcing herself.
        // The real Bob proving his identity afterwards must not vouch for it.
        const alice = createClient(network, 0)
        const mallory = createRawPeer(network, 'peer-9')
        const bob = createRawPeer(network, 'peer-1')

        bob.answerChallengesWith(keyPairs[1].privateKey, userIds[1])

        await alice.chatRoom.join()
        await sendTranscriptFrom(
          mallory.transport,
          { forged: userIds[1] },
          'peer-0'
        )
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 1,
          'the backfill to land'
        )

        await announceAs(bob, 1)
        await waitFor(() => isVerified(alice), 'bob to be verified')

        expect(isRelayed(alice, 'forged')).toBe(true)
        expect(verificationOf(alice, 'forged')).toBeUndefined()
      })
    })

    it('keeps its verdicts out of the transcript it hands a newcomer', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)
      await bob.chatRoom.sendMessage('hello')
      await waitFor(
        () =>
          verificationOf(alice, alice.chatRoom.getMessageLog()[0]?.id ?? '') ===
          PeerVerificationState.VERIFIED,
        'the message to arrive verified'
      )
      await bob.chatRoom.leave()
      bob.transport.leaveRoom()

      const newcomer = new InMemoryTransport(network, 'peer-5')
      const transcripts: unknown[] = []
      const [, onTranscript] = newcomer.makeAction<DataPayload>(
        PeerAction.MESSAGE_TRANSCRIPT,
        ActionNamespace.GROUP
      )

      onTranscript(transcript => {
        transcripts.push(transcript)
      })
      newcomer.onPeerJoin(PeerHookType.NEW_PEER, () => {})

      await waitFor(() => transcripts.length === 1, 'the backfill to arrive')

      expect(transcripts[0]).toEqual([
        expect.not.objectContaining({
          authorVerificationState: expect.anything(),
        }),
      ])
    })
  })
})
