import { beforeEach, describe, expect, it } from 'vitest'

import { encryption } from 'core/crypto/Encryption'
import { PeerAction } from 'core/models/network'
import { UnsentMessage } from 'core/models/chat'
import { UserMetadata } from 'core/chat/protocol'
import {
  createInMemoryNetwork,
  InMemoryTransport,
} from 'core/transport/InMemoryTransport'
import { ActionNamespace } from 'core/transport/types'
import { MessageScope } from 'core/chat/messageSignature'
import { itemAt } from 'test-utils/itemAt'
import {
  setUpTestIdentities,
  ClientIndex,
  keyPairs,
  userIds,
  roomId,
  signAs,
  createClient,
  createDirectMessageRoom,
  waitFor,
  settle,
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

/**
 * Regression tests for a bug-bounty report that claimed "transport-layer
 * peerId spoofing" lets any peer inject messages into a victim's direct-message
 * conversation (CWE-290/923). The report asserted that the sole defence for a
 * DM is {@link ChatRoom.isFromRoomPeer} — a string comparison against the
 * peerId, which the transport does not authenticate.
 *
 * That premise is wrong. `isFromRoomPeer` is a routing filter: a host keeps one
 * DM room per correspondent, all on the one `dm` namespace, so each must ignore
 * frames tagged with another peer's id. Authentication is separate and
 * identical to the group room's: a DM room runs its own identity handshake and
 * verifies every message's signature against the key the sender is *listed*
 * with (the key its own announced public key derives), under the `dm` scope.
 *
 * So owning a victim's peerId at the transport is not enough. To land a message
 * attributed to the victim, an attacker would need the victim's private key.
 * These tests model the report's own proof-of-concept — an attacker that has
 * captured the victim's public peerId and public key and speaks under them —
 * and show the forged message is dropped, while the same message carrying the
 * victim's real signature is delivered. The gap between those two outcomes is
 * exactly the victim's private key, which the spoof does not provide.
 */
describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  describe('direct-message peerId spoofing (CWE-290/923)', () => {
    const dmScope: MessageScope = {
      roomId,
      namespace: ActionNamespace.DIRECT_MESSAGE,
    }

    /**
     * An attacker that has seized the victim's transport peerId (the
     * "spoofing"/"peer replaced" step of the report) and announces the
     * victim's public identity, captured from the public tracker. It speaks
     * the DM namespace directly so it can lie about who it is, and sign with
     * whatever key a test hands it.
     */
    const createSpoofingPeer = (spoofedPeerId: string) => {
      const transport = new InMemoryTransport(network, spoofedPeerId)

      const [sendMetadata] = transport.makeAction<UserMetadata>(
        PeerAction.PEER_METADATA,
        ActionNamespace.DIRECT_MESSAGE
      )
      const [sendMessage] = transport.makeAction<UnsentMessage>(
        PeerAction.MESSAGE,
        ActionNamespace.DIRECT_MESSAGE
      )

      return {
        transport,
        /** Replays the victim's public key, so the room lists this peer as them. */
        announceAs: async (keyIndex: ClientIndex) =>
          sendMetadata({
            userId: userIds[keyIndex],
            customUsername: '',
            publicKeyString: await encryption.stringifyCryptoKey(
              keyPairs[keyIndex].publicKey
            ),
          }),
        /** Sends a DM to `target`, signed by `signer`, authored as `authorIndex`. */
        inject: async (
          id: string,
          target: string,
          signer: ClientIndex,
          authorIndex: ClientIndex
        ) =>
          sendMessage(
            await signAs(
              signer,
              {
                id,
                text: `text of ${id}`,
                timeSent: 1,
                authorId: userIds[authorIndex],
              },
              dmScope
            ),
            { target }
          ),
      }
    }

    it('drops a DM an attacker on the victim’s peerId cannot sign as the victim', async () => {
      // Alice's conversation with Bob (peer-1). Bob is offline; the attacker
      // has taken his peerId and his public identity.
      const alice = createClient(network, 0)
      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      await alice.chatRoom.join()
      await aliceToBob.join()

      const attacker = createSpoofingPeer('peer-1')

      // 1) Announce as Bob. Alice's DM room lists peer-1 as Bob, derived from
      //    Bob's public key — the id the attacker names is never trusted.
      await attacker.announceAs(1)
      await waitFor(
        () => aliceToBob.getPeers().length === 1,
        'alice to list the correspondent on peer-1'
      )

      expect(itemAt(aliceToBob.getPeers(), 0)).toMatchObject({
        peerId: 'peer-1',
        userId: userIds[1],
      })

      // 2) Inject a DM as Bob, signed with the only key the attacker holds:
      //    her own. It passes isFromRoomPeer (peer-1 === the target), then
      //    fails the signature check against Bob's listed key.
      await attacker.inject('forged', 'peer-0', 2, 1)
      await settle()

      expect(aliceToBob.getMessageLog()).toEqual([])
      expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
        'Dropped a message from peer peer-1 that it did not sign as itself'
      )
    })

    it('delivers the same DM when it carries the victim’s real signature', async () => {
      // The positive control: identical setup, but the message is signed with
      // Bob's real key. It is delivered — so the only thing standing between
      // the attacker and a forged DM is possession of that private key.
      const alice = createClient(network, 0)
      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      await alice.chatRoom.join()
      await aliceToBob.join()

      const correspondent = createSpoofingPeer('peer-1')

      await correspondent.announceAs(1)
      await waitFor(
        () => aliceToBob.getPeers().length === 1,
        'alice to list the correspondent on peer-1'
      )

      await correspondent.inject('genuine', 'peer-0', 1, 1)
      await waitFor(
        () => aliceToBob.getMessageLog().length === 1,
        'the correctly signed DM to arrive'
      )

      expect(itemAt(aliceToBob.getMessageLog(), 0)).toMatchObject({
        id: 'genuine',
        authorId: userIds[1],
      })
      expect(alice.adapters.logger.warn).not.toHaveBeenCalledWith(
        'Dropped a message from peer peer-1 that it did not sign as itself'
      )
    })
  })
})
