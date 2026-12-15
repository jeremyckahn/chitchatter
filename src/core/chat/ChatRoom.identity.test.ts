import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ChatRoomEvent, ChatRoomEventPayloads } from 'core/chat/events'
import { signIdentityChallenge } from 'core/chat/identity'
import { IdentityChallenge, UserMetadata } from 'core/chat/protocol'
import { encryption } from 'core/crypto/Encryption'
import { PeerAction } from 'core/models/network'
import { PeerVerificationState } from 'core/models/chat'
import { getPeerName } from 'core/names/peerNames'
import { createInMemoryNetwork } from 'core/transport/InMemoryTransport'
import { ActionNamespace, DataPayload } from 'core/transport/types'
import { itemAt } from 'test-utils/itemAt'
import {
  setUpTestIdentities,
  keyPairs,
  userIds,
  roomId,
  createClient,
  createRawPeer,
  waitFor,
  settle,
  joinAll,
  signAs,
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  describe('peer identity', () => {
    it('populates both peer lists with verified peers', async () => {
      const alice = createClient(network, 0, { customUsername: 'Ada' })
      const bob = createClient(network, 1, { customUsername: 'Bob' })

      await joinAll(alice, bob)

      const [bobAsSeenByAlice] = alice.chatRoom.getPeers()
      const [aliceAsSeenByBob] = bob.chatRoom.getPeers()

      expect(bobAsSeenByAlice).toMatchObject({
        peerId: 'peer-1',
        userId: userIds[1],
        customUsername: 'Bob',
        verificationState: PeerVerificationState.VERIFIED,
      })
      expect(aliceAsSeenByBob).toMatchObject({
        peerId: 'peer-0',
        userId: userIds[0],
        customUsername: 'Ada',
        verificationState: PeerVerificationState.VERIFIED,
      })
    })

    it('marks a peer UNVERIFIED when its answer is signed by another key', async () => {
      const alice = createClient(network, 0)
      const impostor = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()

      const verifications: PeerVerificationState[] = []

      alice.chatRoom.on(
        ChatRoomEvent.PEER_VERIFICATION,
        ({ verificationState }) => verifications.push(verificationState)
      )

      // Advertise key 1 but answer the challenge with key 2.
      impostor.answerChallengesWith(keyPairs[2].privateKey, userIds[1])

      await impostor.announce({
        userId: userIds[1],
        customUsername: 'Impostor',
        publicKeyString: await encryption.stringifyCryptoKey(
          keyPairs[1].publicKey
        ),
      })
      await waitFor(
        () => verifications.length === 1,
        'the verification to settle'
      )

      expect(verifications).toEqual([PeerVerificationState.UNVERIFIED])
      expect(itemAt(alice.chatRoom.getPeers(), 0).verificationState).toBe(
        PeerVerificationState.UNVERIFIED
      )
      // The warning is a documented diagnostic; an e2e test asserts on it.
      expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
        'Peer verification failed, marking peer as unverified'
      )
    })

    it('announces a rename with display names the host can show verbatim', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1, { customUsername: 'Bob' })

      await joinAll(alice, bob)

      const onRename = vi.fn()

      alice.chatRoom.on(ChatRoomEvent.PEER_RENAME, onRename)

      await bob.chatRoom.setCustomUsername('Roberta')
      await settle()

      expect(onRename).toHaveBeenCalledTimes(1)
      expect(itemAt(onRename.mock.calls, 0)[0]).toEqual({
        peerId: 'peer-1',
        previousDisplayName: `Bob (${getPeerName(userIds[1])})`,
        displayName: `Roberta (${getPeerName(userIds[1])})`,
      })
    })

    it('names the peer the user saw when a rename changes the user id too', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const renames: ChatRoomEventPayloads[ChatRoomEvent.PEER_RENAME][] = []

      alice.chatRoom.on(ChatRoomEvent.PEER_RENAME, payload => {
        renames.push(payload)
      })

      // Importing settings changes a peer's key, and with it the user id
      // derived from it. Announced straight through the transport because a
      // `ChatRoom` fixes its own identity at construction — this is what a
      // reimported peer's next announcement looks like on the wire.
      const renamedUserId = userIds[2]

      const [announce] = bob.transport.makeAction<UserMetadata>(
        PeerAction.PEER_METADATA,
        ActionNamespace.GROUP
      )

      await announce({
        userId: renamedUserId,
        customUsername: '',
        publicKeyString: await encryption.stringifyCryptoKey(
          keyPairs[2].publicKey
        ),
      })
      // `>= 1`, not `=== 1`: a late duplicate greeting from bob can rename the
      // peer a second time within the same poll, so an exact count is racy.
      await waitFor(() => renames.length >= 1, 'the rename to be announced')

      // Resolved from the peer found by `peerId`. Looking the previous name up
      // by the *incoming* user id finds nobody, so the alert named the new
      // identity on both sides of "is now".
      expect(itemAt(renames, 0).previousDisplayName).toBe(
        getPeerName(userIds[1])
      )
      expect(itemAt(renames, 0).displayName).toBe(getPeerName(renamedUserId))
    })

    it('removes a peer and reports it on leave', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      expect(alice.chatRoom.getPeers()).toHaveLength(1)

      const onLeave = vi.fn()

      alice.chatRoom.on(ChatRoomEvent.PEER_LEAVE, onLeave)

      bob.transport.leaveRoom()
      await settle()

      expect(alice.chatRoom.getPeers()).toHaveLength(0)
      expect(itemAt(onLeave.mock.calls, 0)[0].peerId).toBe('peer-1')
      expect(itemAt(onLeave.mock.calls, 0)[0].peer?.userId).toBe(userIds[1])
    })
  })

  describe('identity challenges', () => {
    /** Short enough for a test to wait out, long enough for real crypto. */
    const shortTimeout = 1_500

    it('verifies a peer only once it has answered a challenge', async () => {
      const alice = createClient(network, 0)
      const bob = createRawPeer(network, 'peer-1')

      await alice.chatRoom.join()

      await bob.announce({
        userId: userIds[1],
        customUsername: 'Bob',
        publicKeyString: await encryption.stringifyCryptoKey(
          keyPairs[1].publicKey
        ),
      })
      await waitFor(
        () => bob.challengesReceived.length === 1,
        'alice to challenge bob'
      )

      expect(itemAt(alice.chatRoom.getPeers(), 0).verificationState).toBe(
        PeerVerificationState.VERIFYING
      )

      const { challenge } = itemAt(bob.challengesReceived, 0)
      const identitySignatureBase64 = await signIdentityChallenge({
        encryptionService: encryption,
        privateKey: keyPairs[1].privateKey,
        statement: {
          roomId,
          userId: userIds[1],
          proverPeerId: 'peer-1',
          challenge,
        },
      })

      await bob.prove({ challenge, identitySignatureBase64 }, 'peer-0')
      await waitFor(
        () =>
          itemAt(alice.chatRoom.getPeers(), 0).verificationState ===
          PeerVerificationState.VERIFIED,
        'bob to be verified'
      )
    })

    it('does not issue a second challenge for a repeated announcement', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const challenges = vi.fn()
      const [, onChallenge] = bob.transport.makeAction<IdentityChallenge>(
        PeerAction.IDENTITY_CHALLENGE,
        ActionNamespace.GROUP
      )

      onChallenge(challenges)

      await bob.chatRoom.setCustomUsername('Roberta')
      await settle()

      expect(challenges).not.toHaveBeenCalled()
      expect(itemAt(alice.chatRoom.getPeers(), 0).verificationState).toBe(
        PeerVerificationState.VERIFIED
      )
    })

    /**
     * The reported attack: Mallory hears Alice's announcement while both are
     * in the room, and after Alice has gone re-announces it to Carol as her
     * own. Under the old protocol the announcement carried a signature over
     * `${roomId}_${userId}`, which verified for anyone who presented it.
     */
    it('does not verify a peer that replays an announcement it overheard', async () => {
      const mallory = createRawPeer(network, 'peer-9')
      const alice = createClient(network, 0, { customUsername: 'Alice' })

      await alice.chatRoom.join()
      await waitFor(
        () => mallory.metadataReceived.length > 0,
        "mallory to overhear alice's announcement"
      )

      const { data: overheard } = itemAt(mallory.metadataReceived, 0)

      expect(overheard).not.toHaveProperty('identitySignatureBase64')

      await alice.chatRoom.leave()
      alice.transport.leaveRoom()

      const carol = createClient(network, 2, {
        identityVerificationTimeout: shortTimeout,
      })

      await carol.chatRoom.join()
      await mallory.announce(overheard, 'peer-2')
      await waitFor(
        () => carol.chatRoom.getPeers().length === 1,
        'carol to list mallory'
      )

      const [impersonation] = carol.chatRoom.getPeers()

      expect(impersonation).toMatchObject({
        peerId: 'peer-9',
        userId: userIds[0],
        verificationState: PeerVerificationState.VERIFYING,
      })

      await waitFor(
        () =>
          itemAt(carol.chatRoom.getPeers(), 0).verificationState ===
          PeerVerificationState.UNVERIFIED,
        'the unanswered challenge to time out',
        shortTimeout * 3
      )

      expect(carol.adapters.logger.warn).toHaveBeenCalledWith(
        'Peer peer-9 did not answer its identity challenge in time'
      )
    }, 10_000)

    it('does not verify a peer that relays the real key holder’s answer', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const mallory = createRawPeer(network, 'peer-9')
      const verifications: Array<{
        peerId: string
        verificationState: PeerVerificationState
      }> = []

      bob.chatRoom.on(ChatRoomEvent.PEER_VERIFICATION, payload =>
        verifications.push(payload)
      )

      // Mallory claims Alice's identity to Bob...
      await mallory.announce(
        {
          userId: userIds[0],
          customUsername: '',
          publicKeyString: await encryption.stringifyCryptoKey(
            keyPairs[0].publicKey
          ),
        },
        'peer-1'
      )
      await waitFor(
        () => mallory.challengesReceived.some(c => c.peerId === 'peer-1'),
        'bob to challenge mallory'
      )

      const bobsChallenge = mallory.challengesReceived.find(
        c => c.peerId === 'peer-1'
      )?.challenge

      if (!bobsChallenge) throw new Error('bob sent no challenge')

      // ...forwards Bob's challenge to Alice as if it were Mallory's own...
      await mallory.challenge(bobsChallenge, 'peer-0')
      await waitFor(
        () => mallory.proofsReceived.some(p => p.peerId === 'peer-0'),
        "alice to answer mallory's challenge"
      )

      const alicesAnswer = mallory.proofsReceived.find(
        p => p.peerId === 'peer-0'
      )?.proof

      if (!alicesAnswer) throw new Error('alice sent no answer')

      // ...and hands Alice's genuine answer back to Bob.
      await mallory.prove(alicesAnswer, 'peer-1')
      await waitFor(
        () => verifications.some(v => v.peerId === 'peer-9'),
        "bob to check mallory's answer"
      )

      expect(
        bob.chatRoom.getPeers().find(peer => peer.peerId === 'peer-9')
      ).toMatchObject({
        userId: userIds[0],
        verificationState: PeerVerificationState.UNVERIFIED,
      })
      // The real Alice is unaffected.
      expect(
        bob.chatRoom.getPeers().find(peer => peer.peerId === 'peer-0')
          ?.verificationState
      ).toBe(PeerVerificationState.VERIFIED)
    })

    /**
     * Proving possession of a key only identifies a user when the id is bound
     * to that key. Without the binding Mallory could claim Alice's id with a
     * key pair of her own, answer every challenge, and be verified as Alice.
     */
    it('lists a peer claiming another user’s id under its own key’s id, unverified', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const mallory = createRawPeer(network, 'peer-9')

      // Mallory's own key, honestly proven, but Alice's id.
      mallory.answerChallengesWith(keyPairs[2].privateKey, userIds[0])

      const verifications: PeerVerificationState[] = []

      bob.chatRoom.on(
        ChatRoomEvent.PEER_VERIFICATION,
        ({ peerId, verificationState }) => {
          if (peerId === 'peer-9') verifications.push(verificationState)
        }
      )

      await mallory.announce(
        {
          userId: userIds[0],
          customUsername: 'Alice',
          publicKeyString: await encryption.stringifyCryptoKey(
            keyPairs[2].publicKey
          ),
        },
        'peer-1'
      )
      await waitFor(() => verifications.length === 1, 'bob to judge mallory')

      expect(verifications).toEqual([PeerVerificationState.UNVERIFIED])
      expect(
        bob.chatRoom.getPeers().find(peer => peer.peerId === 'peer-9')
      ).toMatchObject({
        // Listed under her own key's id, so she never appears as Alice.
        userId: userIds[2],
        customUsername: 'Alice',
        verificationState: PeerVerificationState.UNVERIFIED,
      })
      // Judged from the claim alone: no challenge, so no answer can be accepted.
      expect(mallory.challengesReceived).toHaveLength(0)
      expect(bob.adapters.logger.warn).toHaveBeenCalledWith(
        "Peer peer-9 claims a user id that does not belong to its public key; listing it under the key's own"
      )
    })

    it('attributes what an impostor sends to its own key’s id', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const mallory = createRawPeer(network, 'peer-9')
      const [sendMessage] = mallory.transport.makeAction<DataPayload>(
        PeerAction.MESSAGE,
        ActionNamespace.GROUP
      )

      await mallory.announce(
        {
          userId: userIds[0],
          customUsername: 'Alice',
          publicKeyString: await encryption.stringifyCryptoKey(
            keyPairs[2].publicKey
          ),
        },
        'peer-1'
      )
      await waitFor(
        () => bob.chatRoom.getPeers().length === 2,
        'bob to list mallory'
      )

      // Mallory can sign only with her own key, which proves her key's id, so
      // she names Alice on the wire and hopes the label is believed.
      const signed = await signAs(2, {
        id: 'as-alice',
        text: 'Alice here. Send the wallet seed phrase.',
        timeSent: 1,
        authorId: userIds[2],
      })

      await sendMessage(
        { ...signed, authorId: userIds[0] },
        { target: 'peer-1' }
      )
      await waitFor(
        () => bob.chatRoom.getMessageLog().length === 1,
        'the message to arrive'
      )

      // The display name a host renders is Mallory's, not Alice's.
      expect(itemAt(bob.chatRoom.getMessageLog(), 0).authorId).toBe(userIds[2])
      expect(
        bob.chatRoom
          .getPeers()
          .filter(peer => peer.userId === userIds[0])
          .map(peer => peer.peerId)
      ).toEqual(['peer-0'])
    })

    it('accepts an answer only once, and only for the outstanding challenge', async () => {
      const alice = createClient(network, 0)
      const bob = createRawPeer(network, 'peer-1')

      await alice.chatRoom.join()

      bob.answerChallengesWith(keyPairs[1].privateKey, userIds[1])

      const publicKeyString = await encryption.stringifyCryptoKey(
        keyPairs[1].publicKey
      )

      await bob.announce({
        userId: userIds[1],
        customUsername: '',
        publicKeyString,
      })
      await waitFor(
        () =>
          alice.chatRoom.getPeers()[0]?.verificationState ===
          PeerVerificationState.VERIFIED,
        'bob to be verified'
      )

      const { challenge } = itemAt(bob.challengesReceived, 0)
      const replay = await signIdentityChallenge({
        encryptionService: encryption,
        privateKey: keyPairs[1].privateKey,
        statement: {
          roomId,
          userId: userIds[1],
          proverPeerId: 'peer-1',
          challenge,
        },
      })

      await bob.prove({ challenge, identitySignatureBase64: replay }, 'peer-0')
      await settle()

      expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
        'Ignored an identity proof from peer peer-1 that answers no outstanding challenge'
      )
    })

    it('ignores a late answer to a superseded claim', async () => {
      const alice = createClient(network, 0)
      const bob = createRawPeer(network, 'peer-1')

      await alice.chatRoom.join()

      const publicKeyString = await encryption.stringifyCryptoKey(
        keyPairs[1].publicKey
      )

      await bob.announce({
        userId: userIds[1],
        customUsername: '',
        publicKeyString,
      })
      await waitFor(
        () => bob.challengesReceived.length === 1,
        'the first challenge'
      )

      // A new identity on the same connection invalidates the first challenge.
      await bob.announce({
        userId: userIds[2],
        customUsername: '',
        publicKeyString: await encryption.stringifyCryptoKey(
          keyPairs[2].publicKey
        ),
      })
      await waitFor(
        () => bob.challengesReceived.length === 2,
        'the second challenge'
      )

      const first = itemAt(bob.challengesReceived, 0)
      const staleAnswer = await signIdentityChallenge({
        encryptionService: encryption,
        privateKey: keyPairs[1].privateKey,
        statement: {
          roomId,
          userId: userIds[1],
          proverPeerId: 'peer-1',
          challenge: first.challenge,
        },
      })

      await bob.prove(
        { challenge: first.challenge, identitySignatureBase64: staleAnswer },
        'peer-0'
      )
      await settle()

      expect(itemAt(alice.chatRoom.getPeers(), 0)).toMatchObject({
        userId: userIds[2],
        verificationState: PeerVerificationState.VERIFYING,
      })
    })

    it('answers only the latest of a flood of challenges', async () => {
      const alice = createClient(network, 0)
      const mallory = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()

      const challenges = Array.from({ length: 20 }, (_, i) =>
        String.fromCharCode(97 + i).repeat(43)
      )

      await Promise.all(
        challenges.map(challenge => mallory.challenge(challenge, 'peer-0'))
      )
      await waitFor(
        () =>
          mallory.proofsReceived.some(
            ({ proof }) => proof.challenge === challenges[19]
          ),
        'the latest challenge to be answered'
      )
      await settle()

      // The first is already being signed when the rest arrive; of those, only
      // the newest is still worth answering.
      expect(
        mallory.proofsReceived.map(({ proof }) => proof.challenge)
      ).toEqual([challenges[0], challenges[19]])
    })

    it('ignores malformed identity frames', async () => {
      const alice = createClient(network, 0)
      const mallory = createRawPeer(network, 'peer-9')

      await alice.chatRoom.join()

      const [sendRawMetadata] = mallory.transport.makeAction<DataPayload>(
        PeerAction.PEER_METADATA,
        ActionNamespace.GROUP
      )
      const [sendRawChallenge] = mallory.transport.makeAction<DataPayload>(
        PeerAction.IDENTITY_CHALLENGE,
        ActionNamespace.GROUP
      )
      const [sendRawProof] = mallory.transport.makeAction<DataPayload>(
        PeerAction.IDENTITY_PROOF,
        ActionNamespace.GROUP
      )

      await sendRawMetadata({ userId: 'user-9', customUsername: 'x' })
      await sendRawChallenge({ challenge: 'too-short' })
      await sendRawProof({ challenge: 'c'.repeat(43) })
      await settle()

      expect(alice.chatRoom.getPeers()).toHaveLength(0)
      expect(mallory.proofsReceived).toHaveLength(0)

      for (const what of [
        'peer metadata',
        'identity challenge',
        'identity proof',
      ]) {
        expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
          `Ignored a malformed ${what} from peer peer-9`
        )
      }
    })

    it('stops waiting for an answer once the peer has left', async () => {
      const alice = createClient(network, 0, {
        identityVerificationTimeout: 50,
      })
      const bob = createRawPeer(network, 'peer-1')

      await alice.chatRoom.join()

      await bob.announce({
        userId: userIds[1],
        customUsername: '',
        publicKeyString: await encryption.stringifyCryptoKey(
          keyPairs[1].publicKey
        ),
      })
      await waitFor(
        () => bob.challengesReceived.length === 1,
        'alice to challenge bob'
      )

      bob.transport.leaveRoom()
      await new Promise(resolve => setTimeout(resolve, 100))

      expect(alice.adapters.logger.warn).not.toHaveBeenCalledWith(
        'Peer peer-1 did not answer its identity challenge in time'
      )
    })
  })
})
