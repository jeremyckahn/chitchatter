import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { createPlatformAdapters } from 'core/adapters/noop'
import {
  FileTransferAdapter,
  IdAdapter,
  PlatformAdapters,
} from 'core/adapters/types'
import { ChatRoom } from 'core/chat/ChatRoom'
import { ChatRoomRegistry } from 'core/chat/ChatRoomRegistry'
import { getMagnetKey } from 'core/chat/magnetUri'
import {
  ChatRoomErrorContext,
  ChatRoomEvent,
  ChatRoomEventPayloads,
} from 'core/chat/events'
import { deriveUserIdFromKey, signIdentityChallenge } from 'core/chat/identity'
import {
  IdentityChallenge,
  IdentityProof,
  UserMetadata,
} from 'core/chat/protocol'
import { messageCharacterSizeLimit } from 'core/config/messaging'
import { encryption } from 'core/crypto/Encryption'
import { PeerAction } from 'core/models/network'
import {
  FileOfferMetadata,
  isFileKey,
  isInlineMedia,
  isMessageReceived,
  PeerVerificationState,
  ReceivedMessage,
  UnsentInlineMedia,
  UnsentMessage,
  VideoState,
} from 'core/models/chat'
import { webTorrentDefaultMagnetUri } from 'core/chat/webTorrentMagnet.fixture'
import { getPeerName } from 'core/names/peerNames'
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

/**
 * These tests run two or three real ChatRooms against each other over
 * InMemoryTransport, in a Node environment with no DOM. That the whole file
 * works at all is the proof the core is headless.
 */

/** Which of the three generated identities a test client uses. */
type ClientIndex = 0 | 1 | 2

let keyPairs: [CryptoKeyPair, CryptoKeyPair, CryptoKeyPair]

/** The user id each key pair derives, as a real client's would be. */
let userIds: [string, string, string]

beforeAll(async () => {
  // Key generation is the slow part, so generate once and share.
  keyPairs = await Promise.all([
    encryption.generateKeyPair(),
    encryption.generateKeyPair(),
    encryption.generateKeyPair(),
  ])
  const deriveUserId = ({ publicKey }: CryptoKeyPair) =>
    deriveUserIdFromKey(encryption, publicKey)

  userIds = await Promise.all([
    deriveUserId(keyPairs[0]),
    deriveUserId(keyPairs[1]),
    deriveUserId(keyPairs[2]),
  ])
}, 30_000)

const makeIds = (): IdAdapter => {
  let n = 0

  return { uuid: () => `id-${++n}` }
}

const roomId = 'test-room'

/**
 * A well-formed magnet URI for `name`, in the shape WebTorrent produces: one
 * `urn:btih:` info hash (forty hex digits) and nothing else the receiving
 * client would act on. Distinct names give distinct hashes.
 */
/**
 * A well-formed key for payloads a test peer sends by hand. Hostile fixtures
 * carry one too, so that a test about the magnet, the flag or the ownership
 * rules is rejected (or not) for that reason and not merely for lacking a key.
 */
const peerFileKey = 'k'.repeat(43)

const magnetFor = (name: string) => {
  const hash = [...name]
    .map(char => char.charCodeAt(0).toString(16).padStart(2, '0'))
    .join('')
    .padEnd(40, '0')
    .slice(0, 40)

  return `magnet:?xt=urn:btih:${hash}&dn=${name}`
}

const alternateMagnetFor = (name: string) => {
  const original = magnetFor(name)
  const prefix = 'magnet:?xt=urn:btih:'
  const hash = original.slice(prefix.length, prefix.length + 40).toUpperCase()

  return `magnet:?dn=alt-${name}&xt=urn:btih:${hash}`
}

interface Client {
  chatRoom: ChatRoom
  transport: InMemoryTransport
  adapters: PlatformAdapters
  fileTransfer: FileTransferAdapter
}

const createClient = (
  network: ReturnType<typeof createInMemoryNetwork>,
  index: ClientIndex,
  {
    password,
    customUsername = '',
    targetPeerId,
    transcriptSizeLimit,
    identityVerificationTimeout,
  }: {
    password?: string
    customUsername?: string
    targetPeerId?: string
    transcriptSizeLimit?: number
    identityVerificationTimeout?: number
  } = {}
): Client => {
  const peerId = `peer-${index}`
  const transport = new InMemoryTransport(network, peerId)
  // Mirrors the web adapter (keyed by canonical magnet key), which is shared by a group room and every
  // direct-message room on one host and so remembers what any of them started.
  const originated = new Set<string>()
  // Counted per room and keyed by canonical magnet key, as the web adapter does.
  const inlineMedia = new Map<string, number>()
  const fileTransfer: FileTransferAdapter = {
    offer: vi.fn(async () => {
      originated.add(getMagnetKey(magnetFor(peerId)))

      return magnetFor(peerId)
    }),
    rescind: vi.fn(async (magnetURI: string) => {
      originated.delete(getMagnetKey(magnetURI))
    }),
    rescindAll: vi.fn(async () => {
      originated.clear()
      inlineMedia.clear()
    }),
    isOffering: vi.fn(() => true),
    isOriginated: vi.fn((magnetURI: string) =>
      originated.has(getMagnetKey(magnetURI))
    ),
    trackInlineMedia: vi.fn((magnetURI: string) => {
      const key = getMagnetKey(magnetURI)

      inlineMedia.set(key, (inlineMedia.get(key) ?? 0) + 1)
    }),
    untrackInlineMedia: vi.fn((magnetURI: string) => {
      const key = getMagnetKey(magnetURI)
      const count = inlineMedia.get(key) ?? 0

      if (count > 1) inlineMedia.set(key, count - 1)
      else inlineMedia.delete(key)
    }),
    isInlineMedia: vi.fn((magnetURI: string) =>
      inlineMedia.has(getMagnetKey(magnetURI))
    ),
  }
  const adapters = createPlatformAdapters(makeIds(), {
    fileTransfer,
    logger: { warn: vi.fn(), error: vi.fn() },
  })

  const chatRoom = new ChatRoom({
    roomId,
    userId: userIds[index],
    customUsername,
    publicKey: keyPairs[index].publicKey,
    privateKey: keyPairs[index].privateKey,
    transport,
    adapters,
    password,
    targetPeerId,
    transcriptSizeLimit,
    identityVerificationTimeout,
  })

  return { chatRoom, transport, adapters, fileTransfer }
}

/**
 * A direct-message room riding an existing client's transport, scoped to one
 * peer — the shape the web app builds when a peer's dialog is opened.
 */
const createDirectMessageRoom = (
  client: Client,
  index: ClientIndex,
  targetPeerId: string,
  { transcriptSizeLimit }: { transcriptSizeLimit?: number } = {}
) =>
  new ChatRoom({
    roomId,
    userId: userIds[index],
    customUsername: '',
    publicKey: keyPairs[index].publicKey,
    privateKey: keyPairs[index].privateKey,
    transport: client.transport,
    adapters: client.adapters,
    targetPeerId,
    transcriptSizeLimit,
  })

/**
 * A peer driven by hand rather than by a `ChatRoom`: it speaks the identity
 * protocol frame by frame, so a test can make it lie, replay and relay.
 */
const createRawPeer = (
  network: ReturnType<typeof createInMemoryNetwork>,
  peerId: string
) => {
  const transport = new InMemoryTransport(network, peerId)

  const [sendMetadata, onMetadata] = transport.makeAction<UserMetadata>(
    PeerAction.PEER_METADATA,
    ActionNamespace.GROUP
  )
  const [sendChallenge, onChallenge] = transport.makeAction<IdentityChallenge>(
    PeerAction.IDENTITY_CHALLENGE,
    ActionNamespace.GROUP
  )
  const [sendProof, onProof] = transport.makeAction<IdentityProof>(
    PeerAction.IDENTITY_PROOF,
    ActionNamespace.GROUP
  )

  const metadataReceived: Array<{ data: UserMetadata; peerId: string }> = []
  const challengesReceived: Array<{ challenge: string; peerId: string }> = []
  const proofsReceived: Array<{ proof: IdentityProof; peerId: string }> = []

  let answerChallenge:
    | ((challenge: string, fromPeerId: string) => Promise<void>)
    | null = null

  onMetadata((data, context) => {
    metadataReceived.push({ data, peerId: context.peerId })
  })
  onChallenge(({ challenge }, context) => {
    challengesReceived.push({ challenge, peerId: context.peerId })
    void answerChallenge?.(challenge, context.peerId)
  })
  onProof((proof, context) => {
    proofsReceived.push({ proof, peerId: context.peerId })
  })

  // Connects it to the room, as a ChatRoom's join() would.
  transport.onPeerJoin(PeerHookType.NEW_PEER, () => {})

  return {
    transport,
    metadataReceived,
    challengesReceived,
    proofsReceived,
    announce: (metadata: UserMetadata, target?: string) =>
      sendMetadata(metadata, target ? { target } : undefined),
    challenge: (challenge: string, target: string) =>
      sendChallenge({ challenge }, { target }),
    prove: (proof: IdentityProof, target: string) =>
      sendProof(proof, { target }),
    /** Answers every challenge honestly, but with the key and id given. */
    answerChallengesWith: (privateKey: CryptoKey, userId: string) => {
      answerChallenge = async (challenge, fromPeerId) => {
        const identitySignatureBase64 = await signIdentityChallenge({
          encryptionService: encryption,
          privateKey,
          statement: { roomId, userId, proverPeerId: peerId, challenge },
        })

        await sendProof(
          { challenge, identitySignatureBase64 },
          { target: fromPeerId }
        )
      }
    },
  }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

/**
 * Waits for a condition rather than for a fixed number of turns.
 *
 * Peer verification does real WebCrypto work, so how many event-loop turns a
 * round trip takes is not fixed. Polling a predicate keeps these tests
 * deterministic in outcome instead of racing the crypto.
 */
const waitFor = async (
  predicate: () => boolean,
  label: string,
  timeoutMs = 8_000
) => {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    if (predicate()) return

    await tick()
  }

  throw new Error(`Timed out waiting for: ${label}`)
}

/** The key a client's `n`th offer was encrypted with. */
const offeredKey = (client: Client, n = 0): string => {
  const call = vi.mocked(client.fileTransfer.offer).mock.calls[n]

  if (!call) throw new Error(`No offer #${n} was made`)

  return call[1]
}

/** Lets in-flight protocol traffic drain when there is no condition to await. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await tick()
}

/**
 * Joins every client and waits until each one has seen all the others and
 * finished challenging their identities.
 */
const joinAll = async (...clients: Client[]) => {
  for (const { chatRoom } of clients) await chatRoom.join()

  await waitFor(
    () =>
      clients.every(
        ({ chatRoom }) =>
          chatRoom.getPeers().length === clients.length - 1 &&
          chatRoom
            .getPeers()
            .every(
              ({ verificationState }) =>
                verificationState !== PeerVerificationState.VERIFYING
            )
      ),
    `all ${clients.length} clients to see and verify each other`
  )
}

/**
 * Makes the file-offer broadcast reject, after letting `allowed` sends through.
 *
 * `ChatRoom` captures its senders during `join()`, so this has to be installed
 * before the room joins — which is also why failing only the second send is how
 * a *rescind* broadcast gets to fail while the original offer succeeds.
 */
const failFileOfferSend = (transport: InMemoryTransport, allowed = 0) => {
  const makeAction = transport.makeAction
  let sends = 0

  transport.makeAction = (<T extends DataPayload>(
    peerAction: PeerAction,
    namespace: ActionNamespace
  ) => {
    const action = makeAction<T>(peerAction, namespace)

    if (peerAction !== PeerAction.FILE_OFFER) return action

    const [send, connect, progress, disconnect] = action

    const failingSend: typeof send = async (data, options) => {
      if (sends++ < allowed) return send(data, options)

      throw new Error('send failed')
    }

    return [failingSend, connect, progress, disconnect]
  }) as typeof transport.makeAction
}

describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  describe('messaging between two clients', () => {
    it('delivers a message to the other peer with a receipt time', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.sendMessage('hello bob')
      await settle()

      const received = bob.chatRoom.getMessageLog()

      expect(received).toHaveLength(1)
      expect(received[0]).toMatchObject({
        text: 'hello bob',
        authorId: userIds[0],
      })
      expect(isMessageReceived(itemAt(received, 0))).toBe(true)
    })

    it('emits MESSAGE_RECEIVED exactly once, alongside MESSAGE_LOG_CHANGE', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const onReceived = vi.fn()
      const onLogChange = vi.fn()

      bob.chatRoom.on(ChatRoomEvent.MESSAGE_RECEIVED, onReceived)
      bob.chatRoom.on(ChatRoomEvent.MESSAGE_LOG_CHANGE, onLogChange)

      await alice.chatRoom.sendMessage('hello')
      await settle()

      expect(onReceived).toHaveBeenCalledTimes(1)
      expect(itemAt(onReceived.mock.calls, 0)[0].peerId).toBe('peer-0')
      expect(onLogChange).toHaveBeenCalled()
    })

    it("records the sender's own message optimistically, then marks it delivered", async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const logStates: boolean[] = []

      alice.chatRoom.on(ChatRoomEvent.MESSAGE_LOG_CHANGE, ({ messageLog }) => {
        logStates.push(messageLog.every(isMessageReceived))
      })

      await alice.chatRoom.sendMessage('hi')

      // First the unsent message, then the same message stamped as delivered.
      expect(logStates).toEqual([false, true])
      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
    })

    it('does not echo a message back to its sender', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.sendMessage('hello')
      await settle()

      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
    })

    it('reports its sending state around a send', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const states: boolean[] = []

      alice.chatRoom.on(
        ChatRoomEvent.SENDING_STATE_CHANGE,
        ({ isMessageSending }) => states.push(isMessageSending)
      )

      await alice.chatRoom.sendMessage('hi')

      expect(states).toEqual([true, false])
      expect(alice.chatRoom.getIsMessageSending()).toBe(false)
    })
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

      await sendMessage(
        {
          id: 'as-alice',
          text: 'Alice here. Send the wallet seed phrase.',
          timeSent: 1,
          authorId: userIds[0],
        },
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

  describe('typing status', () => {
    it('announces typing immediately and expires it after the idle interval', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const statuses: boolean[] = []

      bob.chatRoom.on(ChatRoomEvent.TYPING_STATUS_CHANGE, ({ isTyping }) =>
        statuses.push(isTyping)
      )

      alice.chatRoom.notifyTyping()

      await waitFor(() => statuses.length === 1, 'the typing announcement')

      expect(statuses).toEqual([true])
      expect(alice.chatRoom.getSelf().isTyping).toBe(true)

      await waitFor(() => statuses.length === 2, 'the typing status to expire')

      expect(statuses).toEqual([true, false])
      expect(alice.chatRoom.getSelf().isTyping).toBe(false)
    }, 10_000)

    it('does not re-announce typing on every keystroke', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const statuses: boolean[] = []

      bob.chatRoom.on(ChatRoomEvent.TYPING_STATUS_CHANGE, ({ isTyping }) =>
        statuses.push(isTyping)
      )

      alice.chatRoom.notifyTyping()
      await waitFor(() => statuses.length === 1, 'the typing announcement')

      alice.chatRoom.notifyTyping()
      alice.chatRoom.notifyTyping()
      await settle()

      expect(statuses).toEqual([true])

      // Each keystroke pushed the expiry back rather than re-announcing.
      await waitFor(() => statuses.length === 2, 'the typing status to expire')

      expect(statuses).toEqual([true, false])
    }, 10_000)

    it('clears a peer typing flag when their message arrives', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      alice.chatRoom.notifyTyping()

      await waitFor(
        () => itemAt(bob.chatRoom.getPeers(), 0).isTypingGroupMessage,
        'bob to see alice typing'
      )

      await alice.chatRoom.sendMessage('done typing')

      await waitFor(
        () => !itemAt(bob.chatRoom.getPeers(), 0).isTypingGroupMessage,
        'the typing flag to clear'
      )
    })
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

  describe('inline media', () => {
    const photo = [{ name: 'a.png', type: 'image/png', size: 1 }]

    it('delivers the key the media was encrypted with', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.sendInlineMedia(photo)
      await settle()

      const expected = {
        magnetURI: magnetFor('peer-0'),
        fileKey: offeredKey(alice),
      }

      expect(itemAt(alice.chatRoom.getMessageLog(), 0)).toMatchObject(expected)
      expect(itemAt(bob.chatRoom.getMessageLog(), 0)).toMatchObject(expected)
    })

    it('hands the key to a peer joining a public room, via backfill', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.sendInlineMedia(photo)
      await settle()

      const carol = createClient(network, 2)

      await carol.chatRoom.join()
      await waitFor(
        () => carol.chatRoom.getMessageLog().length === 1,
        'carol to receive the backfilled transcript'
      )

      expect(itemAt(carol.chatRoom.getMessageLog(), 0)).toMatchObject({
        magnetURI: magnetFor('peer-0'),
        fileKey: offeredKey(alice),
      })
    })

    it('drops inline media that carries no usable key', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const legacyPeer = new InMemoryTransport(network, 'peer-9')
      const [sendInlineMedia] = legacyPeer.makeAction<DataPayload>(
        PeerAction.MEDIA_MESSAGE,
        ActionNamespace.GROUP
      )

      await sendInlineMedia({
        id: 'legacy',
        authorId: 'user-9',
        timeSent: 0,
        magnetURI: magnetFor('legacy'),
      })
      await settle()

      expect(alice.chatRoom.getMessageLog()).toEqual([])
      expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
        'Ignored a malformed inline media message from peer peer-9'
      )
    })
  })

  describe('joining after the transport has already connected', () => {
    /**
     * The regression that broke PR #616. TrysteroTransport joins the room in
     * its constructor — which useRoom calls during render — while ChatRoom
     * registers its peer-join handler later, in join(). A peer that connects in
     * between must still be announced, or it gets no metadata exchange and the
     * newcomer gets no transcript backfill.
     */
    it('still exchanges metadata when peers connected before join()', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      // Force the transports to connect while neither ChatRoom is listening.
      alice.transport.onPeerJoin(PeerHookType.AUDIO, () => {})
      bob.transport.onPeerJoin(PeerHookType.AUDIO, () => {})

      expect(alice.transport.getPeers()).toEqual(['peer-1'])

      await joinAll(alice, bob)

      expect(alice.chatRoom.getPeers()).toHaveLength(1)
      expect(bob.chatRoom.getPeers()).toHaveLength(1)
      expect(itemAt(alice.chatRoom.getPeers(), 0).verificationState).toBe(
        PeerVerificationState.VERIFIED
      )
    })

    it('still backfills the transcript to a peer that connected before join()', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.sendMessage('said before anyone could hear it')

      const bob = createClient(network, 1)

      // Bob's transport connects before his ChatRoom starts listening.
      bob.transport.onPeerJoin(PeerHookType.AUDIO, () => {})

      await bob.chatRoom.join()
      await waitFor(
        () => bob.chatRoom.getMessageLog().length === 1,
        'the backfilled transcript'
      )

      expect(itemAt(bob.chatRoom.getMessageLog(), 0)).toMatchObject({
        text: 'said before anyone could hear it',
      })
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
  describe('inline media persistence', () => {
    const image = { name: 'a.png', type: 'image/png', size: 1 }

    it('keeps seeding inline media after its sender leaves the room', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await bob.chatRoom.sendInlineMedia([image])
      await settle()

      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)

      bob.transport.leaveRoom()
      await settle()

      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
      expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
    })

    // What sharing an image through the file button does: a file offer and a
    // separate inline-media message. The mock hands out one magnet per peer
    // whatever it is given; a real file transfer encrypts with the key, so two
    // keys give two torrents, and these tests need that. They are what the
    // handling of `isAllInlineMedia` rests on: the image is in the room as two
    // torrents, and the offer's can end without touching the transcript's.
    describe('when an image is shared through the file button', () => {
      /** A file transfer whose magnet depends on the key, as a real one does. */
      const deriveMagnetFromKey = (client: Client) => {
        vi.mocked(client.fileTransfer.offer).mockImplementation(
          async (_files, fileKey) => magnetFor(fileKey)
        )
      }

      it('posts the image into the transcript under a key of its own', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)

        deriveMagnetFromKey(bob)

        await joinAll(alice, bob)

        await bob.chatRoom.offerFiles([image])
        await bob.chatRoom.sendInlineMedia([image])
        await settle()

        const [offerKey, mediaKey] = [offeredKey(bob, 0), offeredKey(bob, 1)]

        expect(isFileKey(offerKey)).toBe(true)
        expect(isFileKey(mediaKey)).toBe(true)
        expect(offerKey).not.toBe(mediaKey)

        const offer = alice.chatRoom.getFileOffers()['peer-1']
        const [media] = alice.chatRoom.getMessageLog().filter(isInlineMedia)

        expect(offer?.magnetURI).toBe(magnetFor(offerKey))
        expect(media?.magnetURI).toBe(magnetFor(mediaKey))
        expect(offer?.magnetURI).not.toBe(media?.magnetURI)
      })

      it('ends the offer when sharing stops, and leaves the image in the transcript seeded', async () => {
        const alice = createClient(network, 0)
        const bob = createClient(network, 1)

        deriveMagnetFromKey(bob)

        await joinAll(alice, bob)

        await bob.chatRoom.offerFiles([image])
        await bob.chatRoom.sendInlineMedia([image])
        await settle()

        const offerMagnet = magnetFor(offeredKey(bob, 0))
        const mediaMagnet = magnetFor(offeredKey(bob, 1))

        await bob.chatRoom.rescindFileOffer()
        await settle()

        expect(alice.chatRoom.getMessageLog()).toHaveLength(1)

        for (const { fileTransfer } of [alice, bob]) {
          expect(fileTransfer.rescind).toHaveBeenCalledWith(offerMagnet)
          expect(fileTransfer.rescind).not.toHaveBeenCalledWith(mediaMagnet)
        }
      })
    })

    it('keeps seeding inline media from a direct-message conversation after its correspondent leaves', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')
      const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

      await joinAll(alice, bob)
      await aliceToBob.join()
      await bobToAlice.join()

      await bobToAlice.sendInlineMedia([image])
      await settle()

      expect(aliceToBob.getMessageLog()).toHaveLength(1)

      // The registry forwards the group room's departures to the conversation.
      aliceToBob.notifyPeerLeft('peer-1')
      await settle()

      expect(aliceToBob.getMessageLog()).toHaveLength(1)
      expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
    })
  })

  describe('transcript limit', () => {
    it('caps the log and rescinds offers for evicted inline media', async () => {
      const network2 = createInMemoryNetwork()
      const transport = new InMemoryTransport(network2, 'peer-0')
      const fileTransfer: FileTransferAdapter = {
        offer: vi.fn(async () => magnetFor('evicted')),
        rescind: vi.fn(async () => {}),
        rescindAll: vi.fn(async () => {}),
        isOffering: vi.fn(() => true),
        isOriginated: vi.fn(() => false),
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
  describe('input from an untrusted peer', () => {
    const entryLimit = 5

    /** A hostile client on the room's network. Its frames are `unknown` on purpose. */
    const createHostilePeer = (index = 9) => {
      const transport = new InMemoryTransport(network, `peer-${index}`)

      return {
        transport,
        /** Announces Mallory with an identity of her own, so she is listed. */
        announce: async () => {
          const [sendMetadata] = transport.makeAction<UserMetadata>(
            PeerAction.PEER_METADATA,
            ActionNamespace.GROUP
          )

          await sendMetadata({
            userId: userIds[2],
            customUsername: 'Mallory',
            publicKeyString: await encryption.stringifyCryptoKey(
              keyPairs[2].publicKey
            ),
          })
        },
        send: async (peerAction: PeerAction, payload: unknown) => {
          const [send] = transport.makeAction<DataPayload>(
            peerAction,
            ActionNamespace.GROUP
          )

          // Sound only because this helper exists to defeat the type: it is how
          // a frame the protocol never promised to be well-formed is injected.
          await send(payload as DataPayload)
        },
      }
    }

    const textEntry = (
      id: string,
      overrides: Record<string, unknown> = {}
    ) => ({
      id,
      text: `text of ${id}`,
      timeSent: 1_000,
      timeReceived: 1_000,
      authorId: 'user-9',
      ...overrides,
    })

    const mediaEntry = (
      id: string,
      magnetURI: unknown,
      overrides: Record<string, unknown> = {}
    ) => ({
      id,
      magnetURI,
      fileKey: peerFileKey,
      timeSent: 1_000,
      timeReceived: 1_000,
      authorId: 'user-9',
      ...overrides,
    })

    const createVictim = (transcriptSizeLimit = entryLimit) => {
      const victim = createClient(network, 0, { transcriptSizeLimit })

      return victim
    }

    describe('a transcript', () => {
      it('is ignored when it is not an array', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        for (const payload of [null, 'text', 42, true, {}, { length: 3 }]) {
          await expect(
            mallory.send(PeerAction.MESSAGE_TRANSCRIPT, payload)
          ).resolves.toBeUndefined()
        }

        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([])
      })

      it('drops malformed entries and keeps the well-formed ones around them', async () => {
        const alice = createVictim(50)
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('first'),
          null,
          'a string',
          7,
          [],
          {},
          textEntry('no-text', { text: undefined }),
          textEntry('text-is-a-number', { text: 5 }),
          textEntry('text-is-an-object', { text: { nested: true } }),
          textEntry('no-author', { authorId: undefined }),
          textEntry('author-is-a-number', { authorId: 5 }),
          textEntry('empty-author', { authorId: '' }),
          textEntry('', {}),
          textEntry(String(5), { id: 5 }),
          textEntry('last'),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog().map(({ id }) => id)).toEqual([
          'first',
          'last',
        ])
      })

      it.each([
        ['a string', '1000'],
        ['null', null],
        ['too large for a Date', 1e300],
        ['too small for a Date', -1e300],
        ['infinite', Infinity],
        ['not a number', NaN],
      ])('drops an entry whose timeSent is %s', async (_label, timeSent) => {
        // Formatting such a timestamp throws a RangeError in the renderer, so
        // one of these would blank the transcript of everyone who received it.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('bad-time', { timeSent }),
          textEntry('good'),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog().map(({ id }) => id)).toEqual([
          'good',
        ])
      })

      it('carries over only the fields the protocol defines', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('extra', { isAdmin: true, nested: { deep: 1 } }),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([
          {
            id: 'extra',
            text: 'text of extra',
            timeSent: 1_000,
            timeReceived: expect.any(Number),
            authorId: 'user-9',
            isRelayed: true,
          },
        ])
      })

      it('cannot vouch for the authors of its entries', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('vouched', {
            authorVerificationState: PeerVerificationState.VERIFIED,
          }),
        ])
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 1,
          'the backfill to land'
        )

        expect(itemAt(alice.chatRoom.getMessageLog(), 0)).not.toHaveProperty(
          'authorVerificationState'
        )
      })

      it('has every entry marked as relayed, whoever it names as author', async () => {
        // The victim of the impersonation report joins a room whose only other
        // peer is the attacker, which then backfills a message "from" Alice.
        // Nothing can check that author, so the entry must never pass for a
        // message from a verified sender, nor for one this client sent.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('from-someone'),
          textEntry('from-alice', { authorId: userIds[0] }),
          textEntry('denied', { isRelayed: false }),
          mediaEntry('media', magnetFor('media')),
        ])
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 4,
          'the backfill to land'
        )

        expect(alice.chatRoom.getMessageLog()).toEqual(
          Array(4).fill(expect.objectContaining({ isRelayed: true }))
        )
      })

      it('does not hand its relayed mark on to the next newcomer', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [textEntry('old')])
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 1,
          'the backfill to land'
        )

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
          expect.not.objectContaining({ isRelayed: expect.anything() }),
        ])
      })

      it('drops an entry that is both a text message and inline media', async () => {
        // `isInlineMedia` is `'magnetURI' in message`, so a text entry with a
        // magnet bolted on would be rendered as a download. An honest peer never
        // sends one, so it is dropped rather than guessed at.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('smuggler', { magnetURI: magnetFor('smuggled') }),
          textEntry('kept'),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog().map(({ id }) => id)).toEqual([
          'kept',
        ])
        expect(alice.fileTransfer.trackInlineMedia).not.toHaveBeenCalled()
      })

      it("stamps its own receipt time rather than trusting the sender's", async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        const before = Date.now()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('claims-the-past', { timeReceived: 5 }),
        ])
        await settle()

        const entry = itemAt(alice.chatRoom.getMessageLog(), 0)

        expect(isMessageReceived(entry)).toBe(true)

        if (!isMessageReceived(entry)) return

        expect(entry.timeReceived).toBeGreaterThanOrEqual(before)
      })

      it('drops an entry whose text is over the message size limit', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('too-long', {
            text: 'x'.repeat(messageCharacterSizeLimit + 1),
          }),
          textEntry('at-the-limit', {
            text: 'x'.repeat(messageCharacterSizeLimit),
          }),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog().map(({ id }) => id)).toEqual([
          'at-the-limit',
        ])
      })

      it('drops an entry with an oversized id or author', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('x'.repeat(10_000)),
          textEntry('long-author', { authorId: 'x'.repeat(10_000) }),
          textEntry('fine'),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog().map(({ id }) => id)).toEqual([
          'fine',
        ])
      })

      it('keeps the first of several entries that share an id', async () => {
        // The renderer keys on the id, so a duplicate corrupts the list.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('same', { text: 'original' }),
          textEntry('same', { text: 'replacement' }),
          textEntry('other'),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog()).toMatchObject([
          { id: 'same', text: 'original' },
          { id: 'other' },
        ])
      })

      it('is cut to its most recent entries before any of them is acted on', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        const media = Array.from({ length: entryLimit + 3 }, (_, i) =>
          mediaEntry(`media-${i}`, magnetFor(`media-${i}`))
        )

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, media)
        await settle()

        expect(alice.chatRoom.getMessageLog().map(({ id }) => id)).toEqual(
          media.slice(-entryLimit).map(({ id }) => id)
        )

        // The excess never entered the log, so it must not have been tracked,
        // let alone untracked or rescinded on the way out.
        expect(alice.fileTransfer.trackInlineMedia).toHaveBeenCalledTimes(
          entryLimit
        )
        expect(alice.fileTransfer.untrackInlineMedia).not.toHaveBeenCalled()
        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
      })

      it("cannot name the victim's own file in an over-long history to destroy it", async () => {
        // Entries past the limit are evicted, and eviction stops seeding the
        // magnet an entry names. The magnet of a file the victim is offering is
        // visible to everyone in the room, so naming it is enough.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await alice.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 10 },
        ])

        const victimsMagnet = alice.chatRoom.getSelfFileOfferMagnetUri()

        expect(victimsMagnet).toBe(magnetFor('peer-0'))

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          mediaEntry('names-the-file', victimsMagnet),
          ...Array.from({ length: entryLimit }, (_, i) =>
            textEntry(`pad-${i}`)
          ),
        ])
        await settle()

        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        expect(alice.chatRoom.getSelfFileOfferMagnetUri()).toBe(victimsMagnet)
      })

      it("cannot name the victim's own file in a history that later scrolls out", async () => {
        // The same attack without exceeding the limit: the forged entry sits in
        // the log until ordinary chatter pushes it off the front.
        const alice = createVictim()
        const bob = createClient(network, 1)
        const mallory = createHostilePeer()

        await joinAll(alice, bob)
        await alice.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 10 },
        ])

        const victimsMagnet = alice.chatRoom.getSelfFileOfferMagnetUri()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          mediaEntry('names-the-file', victimsMagnet),
          ...Array.from({ length: entryLimit - 1 }, (_, i) =>
            textEntry(`pad-${i}`)
          ),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog()).toHaveLength(entryLimit)

        await bob.chatRoom.sendMessage('scrolls the forged entry off')
        await settle()

        expect(alice.chatRoom.getMessageLog()).toHaveLength(entryLimit)
        expect(itemAt(alice.chatRoom.getMessageLog(), 0).id).not.toBe(
          'names-the-file'
        )
        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        expect(alice.chatRoom.getSelfFileOfferMagnetUri()).toBe(victimsMagnet)
      })

      it('keeps seeding when only one spelling of a duplicated torrent is evicted', async () => {
        const alice = createClient(network, 0, { transcriptSizeLimit: 3 })
        const bob = createClient(network, 1)
        const mallory = createHostilePeer()

        await joinAll(alice, bob)

        const original = magnetFor('dup-media')
        const alternate = alternateMagnetFor('dup-media')

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          mediaEntry('m1', original),
          mediaEntry('m2', alternate),
          textEntry('pad-1'),
        ])
        await settle()

        await bob.chatRoom.sendMessage('evicts only the first spelling')
        await settle()

        expect(itemAt(alice.chatRoom.getMessageLog(), 0).id).not.toBe('m1')
        expect(alice.fileTransfer.untrackInlineMedia).not.toHaveBeenCalled()
        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
      })

      it('stops seeding a torrent only once after all alternate spellings are evicted', async () => {
        const alice = createClient(network, 0, { transcriptSizeLimit: 3 })
        const bob = createClient(network, 1)
        const mallory = createHostilePeer()

        await joinAll(alice, bob)

        const original = magnetFor('evict-once')
        const alternate = alternateMagnetFor('evict-once')

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          mediaEntry('m1', original),
          mediaEntry('m2', alternate),
          textEntry('pad-1'),
        ])
        await settle()

        await bob.chatRoom.sendMessage('evicts first spelling')
        await bob.chatRoom.sendMessage('evicts second spelling')
        await settle()

        expect(alice.fileTransfer.untrackInlineMedia).toHaveBeenCalledTimes(1)
        expect(alice.fileTransfer.rescind).toHaveBeenCalledTimes(1)
        expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(alternate)
      })

      it('protects evicted inline media when a present peer still offers it under an alternate spelling', async () => {
        const alice = createClient(network, 0, { transcriptSizeLimit: 3 })
        const bob = createClient(network, 1)
        const mallory = createHostilePeer()

        await joinAll(alice, bob)

        const original = magnetFor('peer-alias')
        const alternate = alternateMagnetFor('peer-alias')

        const [sendOffer] = bob.transport.makeAction<FileOfferMetadata | null>(
          PeerAction.FILE_OFFER,
          ActionNamespace.GROUP
        )

        await sendOffer({
          magnetURI: alternate,
          fileKey: peerFileKey,
          isAllInlineMedia: false,
        })
        await settle()

        expect(alice.chatRoom.getFileOffers()['peer-1']?.magnetURI).toBe(
          alternate
        )

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          mediaEntry('evicted-img', original),
          textEntry('pad-1'),
          textEntry('pad-2'),
        ])
        await settle()

        await bob.chatRoom.sendMessage('scrolls the inline image off')
        await settle()

        expect(itemAt(alice.chatRoom.getMessageLog(), 0).id).not.toBe(
          'evicted-img'
        )
        expect(alice.fileTransfer.untrackInlineMedia).toHaveBeenCalledWith(
          original
        )
        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
      })

      it('still backfills after an earlier peer sent an empty one', async () => {
        // Behavior to preserve: an empty transcript must not use up the one
        // chance to backfill, or a hostile peer could withhold history by
        // answering first with nothing.
        const alice = createVictim()
        const mallory = createHostilePeer()
        const honest = createHostilePeer(8)

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [])
        await honest.send(PeerAction.MESSAGE_TRANSCRIPT, [textEntry('history')])
        await settle()

        expect(alice.chatRoom.getMessageLog().map(({ id }) => id)).toEqual([
          'history',
        ])
      })

      it('attributes entries to whatever author the sender names, because history is not signed', async () => {
        // A KNOWN LIMITATION, pinned so that it is not mistaken for a
        // guarantee. Messages carry no signature, and a user id is a public
        // label rather than a secret, so a receiver has nothing to check an
        // author, a timestamp or the existence of a message against. The same
        // is true of a live message. Flip this test when messages are signed.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          textEntry('invented', {
            authorId: userIds[1],
            text: 'something user-1 never said',
          }),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog()).toMatchObject([
          { authorId: userIds[1], text: 'something user-1 never said' },
        ])
      })
    })

    describe('a magnet URI in an inline-media entry', () => {
      // WebTorrent's `add` takes more than magnets: an http(s) URL is fetched as
      // a .torrent file, and a magnet's `ws` and `xs` parameters name servers it
      // will request from. The chat UI downloads every inline-media entry it
      // renders, so these would make each viewer's browser contact them.
      const infoHash = 'a'.repeat(40)

      const unsafeMagnets: Array<[string, unknown]> = [
        ['a .torrent URL', 'https://attacker.example/payload.torrent'],
        ['an http URL', 'http://127.0.0.1:8080/'],
        ['a bare info hash', infoHash],
        ['not a string', { magnetURI: 'magnet:?xt=urn:btih:' + infoHash }],
        ['empty', ''],
        ['missing an xt', 'magnet:?dn=nothing'],
        [
          'an xt that is not a bittorrent hash',
          'magnet:?xt=urn:sha1:' + infoHash,
        ],
        ['a truncated info hash', 'magnet:?xt=urn:btih:' + 'a'.repeat(39)],
        ['a non-hex info hash', 'magnet:?xt=urn:btih:' + 'z'.repeat(40)],
        [
          'two info hashes',
          `magnet:?xt=urn:btih:${infoHash}&xt=urn:btih:${'b'.repeat(40)}`,
        ],
        [
          'a web seed',
          `magnet:?xt=urn:btih:${infoHash}&ws=${encodeURIComponent('https://attacker.example/')}`,
        ],
        [
          'an exact-source torrent URL',
          `magnet:?xt=urn:btih:${infoHash}&xs=${encodeURIComponent('https://attacker.example/x.torrent')}`,
        ],
        [
          'an acceptable-source URL',
          `magnet:?xt=urn:btih:${infoHash}&as=${encodeURIComponent('https://attacker.example/f')}`,
        ],
        [
          'an unexpected parameter',
          `magnet:?xt=urn:btih:${infoHash}&x.pe=attacker.example:6881`,
        ],
        [
          'a non-websocket tracker',
          `magnet:?xt=urn:btih:${infoHash}&tr=${encodeURIComponent('https://attacker.example/announce')}`,
        ],
        [
          'a tracker that is not a URL',
          `magnet:?xt=urn:btih:${infoHash}&tr=not%20a%20url`,
        ],
        [
          'a stray magnet prefix',
          `javascript:alert(1)//magnet:?xt=urn:btih:${infoHash}`,
        ],
        [
          'an over-long value',
          `magnet:?xt=urn:btih:${infoHash}&dn=${'x'.repeat(5_000)}`,
        ],
      ]

      it.each(unsafeMagnets)(
        'is rejected in a transcript when it is %s',
        async (_label, magnetURI) => {
          const alice = createVictim()
          const mallory = createHostilePeer()

          await alice.chatRoom.join()

          await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
            mediaEntry('unsafe', magnetURI),
            textEntry('kept'),
          ])
          await settle()

          expect(alice.chatRoom.getMessageLog().map(({ id }) => id)).toEqual([
            'kept',
          ])
          expect(alice.fileTransfer.trackInlineMedia).not.toHaveBeenCalled()
        }
      )

      it.each(unsafeMagnets)(
        'is rejected in a live inline-media message when it is %s',
        async (_label, magnetURI) => {
          const alice = createVictim()
          const mallory = createHostilePeer()

          await alice.chatRoom.join()

          await mallory.send(PeerAction.MEDIA_MESSAGE, {
            id: 'unsafe',
            magnetURI,
            fileKey: peerFileKey,
            timeSent: 1_000,
            authorId: 'user-9',
          })
          await settle()

          expect(alice.chatRoom.getMessageLog()).toEqual([])
          expect(alice.fileTransfer.trackInlineMedia).not.toHaveBeenCalled()
        }
      )

      it.each([
        ['a bare magnet', `magnet:?xt=urn:btih:${infoHash}`],
        ['an upper-case hex hash', `magnet:?xt=urn:btih:${'A'.repeat(40)}`],
        ['a base32 hash', `magnet:?xt=urn:btih:${'A2'.repeat(16)}`],
        [
          'a name and secure trackers, as WebTorrent writes them',
          `magnet:?xt=urn:btih:${infoHash}&dn=my+image+(1).png&tr=wss%3A%2F%2Ftracker.openwebtorrent.com&tr=wss%3A%2F%2Ftracker.example.org%2Fannounce`,
        ],
        [
          'a local development tracker',
          `magnet:?xt=urn:btih:${infoHash}&tr=ws%3A%2F%2Flocalhost%3A8000`,
        ],
        [
          'the magnet WebTorrent writes when no tracker is configured',
          webTorrentDefaultMagnetUri,
        ],
        [
          'a v1 and v2 hybrid hash',
          `magnet:?xt=urn:btih:${infoHash}&xt=urn:btmh:1220${'b'.repeat(64)}`,
        ],
      ])('is accepted when it is %s', async (_label, magnetURI) => {
        // Behavior to preserve: what the app itself produces must still pass.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
          mediaEntry('ok', magnetURI),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog()).toMatchObject([
          { id: 'ok', magnetURI },
        ])
        expect(alice.fileTransfer.trackInlineMedia).toHaveBeenCalledWith(
          magnetURI
        )
      })

      it('is accepted live when it is the magnet WebTorrent writes when no tracker is configured', async () => {
        // The case a deployment without trackers of its own produces for every
        // image its users post, and one the end-to-end tests cannot: they run
        // against a local tracker, which writes a different magnet.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()

        await mallory.send(PeerAction.MEDIA_MESSAGE, {
          id: 'photo',
          magnetURI: webTorrentDefaultMagnetUri,
          fileKey: peerFileKey,
          timeSent: 1_000,
          authorId: 'user-9',
        })
        await settle()

        expect(alice.chatRoom.getMessageLog()).toMatchObject([
          { id: 'photo', magnetURI: webTorrentDefaultMagnetUri },
        ])
      })
    })

    describe('a live message', () => {
      it.each([
        ['null', null],
        ['a string', 'hello'],
        ['an empty object', {}],
        ['a number for text', { id: 'a', text: 5, timeSent: 1, authorId: 'u' }],
        ['no id', { text: 'hi', timeSent: 1, authorId: 'u' }],
        ['no author', { id: 'a', text: 'hi', timeSent: 1 }],
        [
          'an unusable timestamp',
          { id: 'a', text: 'hi', timeSent: 1e300, authorId: 'u' },
        ],
      ])('is dropped when it is %s', async (_label, payload) => {
        // Unlike a transcript entry, this one reaches every peer in the room.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await expect(
          mallory.send(PeerAction.MESSAGE, payload)
        ).resolves.toBeUndefined()
        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([])
      })

      it('cannot become inline media through a smuggled magnet field', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()

        await mallory.send(PeerAction.MESSAGE, {
          id: 'a',
          text: 'hi',
          timeSent: 1,
          authorId: 'user-9',
          magnetURI: 'https://attacker.example/payload.torrent',
        })
        await settle()

        const [message] = alice.chatRoom.getMessageLog()

        expect(message).toMatchObject({ id: 'a', text: 'hi' })
        expect(message).not.toHaveProperty('magnetURI')
        expect(alice.fileTransfer.trackInlineMedia).not.toHaveBeenCalled()
      })

      /**
       * The spoof the original report set aside: `authorId` is written by the
       * sender, so trusting it let any peer post under anyone's name.
       */
      it('is attributed to the peer that sent it, not the author it names', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()

        await mallory.send(PeerAction.MESSAGE, {
          id: 'spoof',
          text: 'Alice here. Send the wallet seed phrase.',
          timeSent: 1,
          authorId: userIds[0],
        })
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 1,
          'the message to arrive'
        )

        expect(itemAt(alice.chatRoom.getMessageLog(), 0)).toMatchObject({
          id: 'spoof',
          authorId: userIds[2],
        })
        expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
          'Peer peer-9 sent a message as another author; attributing it to the sender'
        )
      })

      it('is attributed to its sender when it is inline media', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()

        await mallory.send(PeerAction.MEDIA_MESSAGE, {
          id: 'spoofed-photo',
          magnetURI: webTorrentDefaultMagnetUri,
          fileKey: peerFileKey,
          timeSent: 1,
          authorId: userIds[0],
        })
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 1,
          'the media to arrive'
        )

        expect(itemAt(alice.chatRoom.getMessageLog(), 0)).toMatchObject({
          id: 'spoofed-photo',
          authorId: userIds[2],
        })
      })

      it('is held until its sender has announced itself', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE, {
          id: 'early',
          text: 'before my metadata',
          timeSent: 1,
          authorId: userIds[0],
        })
        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([])

        await mallory.announce()
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 1,
          'the held message to be delivered'
        )

        expect(itemAt(alice.chatRoom.getMessageLog(), 0)).toMatchObject({
          id: 'early',
          authorId: userIds[2],
        })
      })

      it('discards what was held for a sender that leaves unannounced', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE, {
          id: 'orphan',
          text: 'never attributed',
          timeSent: 1,
          authorId: userIds[0],
        })
        await settle()

        mallory.transport.leaveRoom()
        await settle()

        // Rejoining under the same peer id must not release the old messages.
        const returning = createHostilePeer()

        returning.transport.onPeerJoin(PeerHookType.NEW_PEER, () => {})
        await returning.announce()
        await waitFor(
          () => alice.chatRoom.getPeers().length === 1,
          'the returning peer to be listed'
        )
        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([])
      })

      it('holds only a bounded number of messages for an unknown sender', async () => {
        // Not the victim: its short transcript limit would hide the count.
        const alice = createClient(network, 0)
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        for (let i = 0; i < 30; i++) {
          await mallory.send(PeerAction.MESSAGE, {
            id: `m${i}`,
            text: 'flood',
            timeSent: 1,
            authorId: 'user-9',
          })
        }

        await mallory.announce()
        await waitFor(
          () => alice.chatRoom.getMessageLog().length > 0,
          'the held messages to be delivered'
        )
        await settle()

        expect(alice.chatRoom.getMessageLog()).toHaveLength(20)
        expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
          'Discarded a message from peer peer-9, which has not announced itself'
        )
      })

      it('is dropped when its text is over the message size limit', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.send(PeerAction.MESSAGE, {
          id: 'a',
          text: 'x'.repeat(messageCharacterSizeLimit + 1),
          timeSent: 1,
          authorId: 'user-9',
        })
        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([])
      })
    })

    describe('what an evicted inline-media entry may stop seeding', () => {
      const image = { name: 'a.png', type: 'image/png', size: 1 }

      it('stops seeding media this client sent once it scrolls out', async () => {
        // Behavior to preserve.
        const alice = createVictim(2)

        await alice.chatRoom.join()
        await alice.chatRoom.sendInlineMedia([image])
        await alice.chatRoom.sendMessage('one')
        await alice.chatRoom.sendMessage('two')

        expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
          magnetFor('peer-0')
        )
      })

      it('keeps seeding media that a later entry still shows', async () => {
        // The same image sent twice is one torrent. Evicting the first entry
        // must not tear down what the second still needs.
        const alice = createVictim(3)

        await alice.chatRoom.join()
        await alice.chatRoom.sendInlineMedia([image])
        await alice.chatRoom.sendInlineMedia([image])
        await alice.chatRoom.sendMessage('one')
        await alice.chatRoom.sendMessage('two')

        expect(alice.chatRoom.getMessageLog()).toHaveLength(3)
        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        expect(alice.fileTransfer.isInlineMedia(magnetFor('peer-0'))).toBe(true)
      })

      it('keeps seeding a file another present peer is still offering', async () => {
        const alice = createVictim(2)
        const bob = createClient(network, 1)

        await joinAll(alice, bob)

        await bob.chatRoom.offerFiles([image])
        await bob.chatRoom.sendInlineMedia([image])
        await settle()
        await bob.chatRoom.sendMessage('one')
        await bob.chatRoom.sendMessage('two')
        await settle()

        // Alice re-seeds Bob's image, which scrolled out of her log while Bob
        // is still offering the same torrent.
        expect(alice.chatRoom.getMessageLog().map(isInlineMedia)).toEqual([
          false,
          false,
        ])
        expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
      })

      // Every room on a host shares one file transfer, but a room judges an
      // eviction by its own transcript and offers only. A peer can name any
      // magnet it has seen in one entry and push that entry out with more, so
      // eviction must not reach torrents another room stands behind.
      describe('across rooms sharing one file transfer', () => {
        const dmLimit = 2

        /**
         * Alice's group room plus her conversation with Mallory, which keeps
         * `dmLimit` entries. Mallory runs a real DM room of their own, so they are
         * listed in Alice's, and forges inline media through the raw action.
         */
        const openConversation = async (alice: Client) => {
          const mallory = createClient(network, 2)
          const aliceToMallory = createDirectMessageRoom(alice, 0, 'peer-2', {
            transcriptSizeLimit: dmLimit,
          })
          const malloryToAlice = createDirectMessageRoom(mallory, 2, 'peer-0')

          await aliceToMallory.join()
          await malloryToAlice.join()
          await waitFor(
            () => aliceToMallory.getPeers().length === 1,
            'Alice to list Mallory in their conversation'
          )

          const [sendInlineMedia] =
            mallory.transport.makeAction<UnsentInlineMedia>(
              PeerAction.MEDIA_MESSAGE,
              ActionNamespace.DIRECT_MESSAGE
            )

          /** Names `magnetURI` in one inline-media entry of the conversation. */
          const name = async (magnetURI: string) => {
            await sendInlineMedia(
              {
                id: `names-${magnetURI}`,
                authorId: userIds[2],
                magnetURI,
                fileKey: peerFileKey,
                timeSent: 1_000,
              },
              { target: 'peer-0' }
            )
            await settle()
          }

          /** Names `magnetURI` in one entry, then pushes it out of the log. */
          const nameAndEvict = async (magnetURI: string) => {
            await name(magnetURI)

            expect(
              aliceToMallory
                .getMessageLog()
                .some(
                  entry => isInlineMedia(entry) && entry.magnetURI === magnetURI
                )
            ).toBe(true)

            for (let i = 0; i < dmLimit; i++) {
              await malloryToAlice.sendMessage(`pad-${i}`)
            }
            await settle()

            expect(aliceToMallory.getMessageLog().map(isInlineMedia)).toEqual(
              Array.from({ length: dmLimit }, () => false)
            )
          }

          return { aliceToMallory, name, nameAndEvict }
        }

        it("does not let a DM peer stop the user's group share by evicting an entry naming it", async () => {
          const alice = createClient(network, 0)

          await alice.chatRoom.join()
          await alice.chatRoom.offerFiles([
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])

          const groupShare = alice.chatRoom.getSelfFileOfferMagnetUri()

          expect(groupShare).toBe(magnetFor('peer-0'))

          const { nameAndEvict } = await openConversation(alice)

          await nameAndEvict(magnetFor('peer-0'))

          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
          expect(alice.fileTransfer.isOriginated(magnetFor('peer-0'))).toBe(
            true
          )
        })

        it("does not let a DM peer stop the user's group share by naming it under another spelling", async () => {
          const alice = createClient(network, 0)

          await alice.chatRoom.join()
          await alice.chatRoom.offerFiles([
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])

          const { nameAndEvict } = await openConversation(alice)

          await nameAndEvict(alternateMagnetFor('peer-0'))

          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
          expect(alice.fileTransfer.isOriginated(magnetFor('peer-0'))).toBe(
            true
          )
        })

        it('does not let a DM peer stop a torrent the user re-seeds for the group', async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)

          await joinAll(alice, bob)

          // Alice re-seeds Bob's file: the mock reports every magnet as being
          // offered. It is not one Alice started.
          await bob.chatRoom.offerFiles([
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])
          await settle()

          expect(alice.fileTransfer.isOriginated(magnetFor('peer-1'))).toBe(
            false
          )

          const { nameAndEvict } = await openConversation(alice)

          await nameAndEvict(magnetFor('peer-1'))

          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it("does not let a DM room's eviction erase inline media the group room still shows", async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)

          await joinAll(alice, bob)
          await bob.chatRoom.sendInlineMedia([image])
          await settle()

          expect(alice.chatRoom.getMessageLog()).toHaveLength(1)

          const { nameAndEvict } = await openConversation(alice)

          await nameAndEvict(magnetFor('peer-1'))

          expect(alice.fileTransfer.isInlineMedia(magnetFor('peer-1'))).toBe(
            true
          )
          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()

          // The group's record still protects the image from a peer's claim.
          const mallory = createHostilePeer()

          await mallory.send(PeerAction.FILE_OFFER, {
            magnetURI: magnetFor('peer-1'),
            fileKey: peerFileKey,
            isAllInlineMedia: false,
          })
          await mallory.send(PeerAction.FILE_OFFER, null)
          await settle()

          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it('still stops seeding media a DM room sent itself once it scrolls out', async () => {
          const alice = createClient(network, 0)

          await alice.chatRoom.join()

          const { aliceToMallory } = await openConversation(alice)

          await aliceToMallory.sendInlineMedia([image])
          for (let i = 0; i < dmLimit; i++) {
            await aliceToMallory.sendMessage(`pad-${i}`)
          }

          expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(
            magnetFor('peer-0')
          )
          expect(alice.fileTransfer.isInlineMedia(magnetFor('peer-0'))).toBe(
            false
          )
        })

        it('does not let a group peer stop a share the user made in a DM by evicting an entry naming it', async () => {
          const alice = createVictim(2)

          await alice.chatRoom.join()

          const { aliceToMallory } = await openConversation(alice)

          await aliceToMallory.offerFiles([
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])

          const mallory = createHostilePeer()

          await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, [
            mediaEntry('names-the-share', magnetFor('peer-0')),
          ])
          await settle()

          expect(alice.chatRoom.getMessageLog()).toHaveLength(1)

          // Eviction needs entries that arrive after the backfill.
          await alice.chatRoom.sendMessage('one')
          await alice.chatRoom.sendMessage('two')

          expect(alice.chatRoom.getMessageLog().map(isInlineMedia)).toEqual([
            false,
            false,
          ])
          expect(alice.fileTransfer.rescind).not.toHaveBeenCalled()
        })

        it('releases what a left room showed, but not what another room still shows', async () => {
          const alice = createClient(network, 0)
          const bob = createClient(network, 1)

          await joinAll(alice, bob)
          await bob.chatRoom.sendInlineMedia([image])
          await settle()

          const { aliceToMallory, name } = await openConversation(alice)

          // The conversation shows Bob's image as well as one of its own.
          await name(magnetFor('peer-1'))
          await aliceToMallory.sendInlineMedia([image])
          await settle()

          expect(aliceToMallory.getMessageLog()).toHaveLength(2)

          await aliceToMallory.leave()

          expect(alice.fileTransfer.isInlineMedia(magnetFor('peer-0'))).toBe(
            false
          )
          expect(alice.fileTransfer.isInlineMedia(magnetFor('peer-1'))).toBe(
            true
          )
        })
      })
    })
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
          // it, so it persists for her even if Mallory leaves; the mock reports
          // every magnet as being offered. The magnet is in the DM transcript
          // only: the group room has never heard of it.
          await malloryToAlice.sendInlineMedia([
            { name: 'a.png', type: 'image/png', size: 1 },
          ])
          await settle()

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
          // entry are the same torrent.
          await bob.chatRoom.offerFiles([image])
          await bob.chatRoom.sendInlineMedia([image])
          await settle()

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

      failFileOfferSend(alice.transport)

      await alice.chatRoom.join()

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

      const bob = createClient(network, 1)

      await bob.chatRoom.join()
      await settle()

      expect(bob.chatRoom.getFileOffers()).toEqual({})
    })

    it('stops offering locally even when the rescind cannot be announced', async () => {
      const alice = createClient(network, 0)

      failFileOfferSend(alice.transport, 1)

      await alice.chatRoom.join()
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

      failFileOfferSend(alice.transport, 1)

      await alice.chatRoom.join()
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
  })

  describe('direct message rooms', () => {
    it('scopes sends to the target peer', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const carol = createClient(network, 2)

      await joinAll(alice, bob, carol)

      // A DM room rides the same transport as the group room, under a separate
      // action namespace.
      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')
      const bobFromAlice = createDirectMessageRoom(bob, 1, 'peer-0')
      const carolDm = createDirectMessageRoom(carol, 2, 'peer-0')

      await aliceToBob.join()
      await bobFromAlice.join()
      await carolDm.join()
      await settle()

      await aliceToBob.sendMessage('just between us')
      await settle()

      expect(bobFromAlice.getMessageLog()).toHaveLength(1)
      expect(carolDm.getMessageLog()).toHaveLength(0)
      // The group transcript is untouched by the DM.
      expect(bob.chatRoom.getMessageLog()).toHaveLength(0)
      expect(aliceToBob.isDirectMessageRoom).toBe(true)
    })

    it('keeps one conversation out of another conversation on the same host', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const carol = createClient(network, 2)

      await joinAll(alice, bob, carol)

      // Every peer dialog the host has opened keeps its room alive, and all of
      // them listen on the one `dm` namespace. Each has to recognise its own
      // correspondent or Bob's conversation leaks into Carol's.
      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')
      const aliceToCarol = createDirectMessageRoom(alice, 0, 'peer-2')
      const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

      await aliceToBob.join()
      await aliceToCarol.join()
      await bobToAlice.join()
      await settle()

      await bobToAlice.sendMessage('between you and me')
      bobToAlice.notifyTyping()
      await bobToAlice.offerFiles([
        { name: 'secret.pdf', type: 'application/pdf', size: 1 },
      ])
      await settle()

      expect(aliceToBob.getMessageLog()).toHaveLength(1)
      expect(aliceToBob.getPeers().map(({ peerId }) => peerId)).toEqual([
        'peer-1',
      ])
      expect(Object.keys(aliceToBob.getFileOffers())).toEqual(['peer-1'])

      expect(aliceToCarol.getMessageLog()).toHaveLength(0)
      expect(aliceToCarol.getPeers()).toHaveLength(0)
      expect(aliceToCarol.getFileOffers()).toEqual({})
    })

    it('does not hand its history to the peer on the other side', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      await aliceToBob.join()
      await aliceToBob.sendMessage('said before you opened this')
      await settle()

      // Bob opens the conversation only now. A direct-message transcript is
      // not backfilled: it belongs to the two people in it, and sending it
      // would also publish it to every other DM room on the namespace.
      const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

      await bobToAlice.join()
      await settle()

      expect(bobToAlice.getMessageLog()).toHaveLength(0)
    })

    it('forgets a correspondent who leaves the room', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const registry = new ChatRoomRegistry()

      registry.setGroup(alice.chatRoom)

      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      registry.setDirect('peer-1', aliceToBob)

      await aliceToBob.join()

      const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

      await bobToAlice.join()
      await waitFor(
        () => aliceToBob.getPeers().length === 1,
        'the conversation to see its correspondent'
      )

      bobToAlice.notifyTyping()
      await settle()

      expect(itemAt(aliceToBob.getPeers(), 0).isTypingDirectMessage).toBe(true)

      bob.transport.leaveRoom()
      await settle()

      // A direct-message room cannot hear departures itself: the transport has
      // one peer-leave slot per hook type and the group room holds it. Without
      // the registry forwarding them, this conversation keeps its correspondent
      // forever, "is typing..." and all.
      expect(aliceToBob.getPeers()).toEqual([])
    })

    it('takes a correspondent back when they rejoin the room', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const registry = new ChatRoomRegistry()

      registry.setGroup(alice.chatRoom)

      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      registry.setDirect('peer-1', aliceToBob)

      await aliceToBob.join()

      const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

      await bobToAlice.join()
      await waitFor(
        () => aliceToBob.getPeers().length === 1,
        'the conversation to see its correspondent'
      )

      bob.transport.leaveRoom()
      await waitFor(
        () => aliceToBob.getPeers().length === 0,
        'the conversation to let its correspondent go'
      )

      // Trystero's peer id is the page-load identity, so a connection that
      // drops and re-establishes brings the same peer back under the same id.
      const bobAgain = createClient(network, 1)

      await bobAgain.chatRoom.join()

      const bobAgainToAlice = createDirectMessageRoom(bobAgain, 1, 'peer-0')

      await bobAgainToAlice.join()

      // A departure is remembered so that metadata still in flight cannot
      // resurrect a peer that has gone, and only an arrival lifts that. The
      // conversation never hears one from the transport, so without the
      // registry forwarding it this correspondent would be discarded for the
      // rest of the session.
      await waitFor(
        () => aliceToBob.getPeers().length === 1,
        'the conversation to take its correspondent back'
      )

      bobAgainToAlice.notifyTyping()
      await settle()

      expect(itemAt(aliceToBob.getPeers(), 0).isTypingDirectMessage).toBe(true)
    })
  })

  describe('snapshots', () => {
    it('returns an identical reference until the data changes', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const log = alice.chatRoom.getMessageLog()
      const peers = alice.chatRoom.getPeers()
      const self = alice.chatRoom.getSelf()

      expect(alice.chatRoom.getMessageLog()).toBe(log)
      expect(alice.chatRoom.getPeers()).toBe(peers)
      expect(alice.chatRoom.getSelf()).toBe(self)

      await alice.chatRoom.sendMessage('change it')

      expect(alice.chatRoom.getMessageLog()).not.toBe(log)
      // Peers did not change, so that snapshot is still stable.
      expect(alice.chatRoom.getPeers()).toBe(peers)
    })

    it('leaves the peers snapshot alone when updatePeer changes nothing', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const peers = alice.chatRoom.getPeers()

      alice.chatRoom.updatePeer('nobody-here', {
        videoState: VideoState.PLAYING,
      })

      expect(alice.chatRoom.getPeers()).toBe(peers)
    })

    it('leaves the peers snapshot alone when an update repeats what a peer already says', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const peers = alice.chatRoom.getPeers()
      const onPeerListChange = vi.fn()

      alice.chatRoom.on(ChatRoomEvent.PEER_LIST_CHANGE, onPeerListChange)

      // Every received message clears a typing flag that is usually already
      // clear. Re-rendering every subscriber for that is pure waste.
      alice.chatRoom.updatePeer('peer-1', { isTypingGroupMessage: false })

      expect(alice.chatRoom.getPeers()).toBe(peers)
      expect(onPeerListChange).not.toHaveBeenCalled()
    })
  })

  describe('leave', () => {
    it('stops processing transport traffic afterwards', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await bob.chatRoom.leave()

      await alice.chatRoom.sendMessage('anyone there?')
      await settle()

      expect(bob.chatRoom.getMessageLog()).toHaveLength(0)
    })

    it('is idempotent', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.leave()

      await expect(alice.chatRoom.leave()).resolves.toBeUndefined()
    })

    it('stops seeding the files it was offering', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.offerFiles([
        { name: 'doc.pdf', type: 'application/pdf', size: 1 },
      ])

      await alice.chatRoom.leave()

      // An offer is only reachable while we are in the room, so leaving it
      // seeding forever achieves nothing.
      expect(alice.fileTransfer.rescindAll).toHaveBeenCalled()
    })

    describe('an offer that finishes only after the room was left', () => {
      const lateMagnet = `magnet:?xt=urn:btih:${'e'.repeat(40)}`

      /** Holds the next offer open until the returned function is called. */
      const holdNextOffer = (client: Client) => {
        let resolveOffer: (magnetURI: string) => void = () => {}

        vi.mocked(client.fileTransfer.offer).mockImplementationOnce(
          () =>
            new Promise<string>(resolve => {
              resolveOffer = resolve
            })
        )

        return () => resolveOffer(lateMagnet)
      }

      // `leave()` has already rescinded everything by the time the offer
      // resolves, so nothing else would ever end this torrent.
      it('stops seeding inline media instead of posting it', async () => {
        const alice = createClient(network, 0)

        await alice.chatRoom.join()

        const finishOffer = holdNextOffer(alice)
        const sending = alice.chatRoom.sendInlineMedia([
          { name: 'pic.png', type: 'image/png', size: 1 },
        ])

        await alice.chatRoom.leave()
        finishOffer()
        await sending

        expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(lateMagnet)
        expect(alice.chatRoom.getMessageLog()).toHaveLength(0)
      })

      it('stops seeding a file offer and reports that nothing was shared', async () => {
        const alice = createClient(network, 0)

        await alice.chatRoom.join()

        const finishOffer = holdNextOffer(alice)
        const offering = alice.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 1 },
        ])

        await alice.chatRoom.leave()
        finishOffer()

        await expect(offering).resolves.toBeUndefined()
        expect(alice.fileTransfer.rescind).toHaveBeenCalledWith(lateMagnet)
      })
    })

    it('leaves the shared file transfer alone when a direct-message room closes', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      await aliceToBob.join()
      await aliceToBob.leave()

      // The DM room shares the group room's file transfer; rescinding here
      // would stop the group room's offers too.
      expect(alice.fileTransfer.rescindAll).not.toHaveBeenCalled()
    })
  })

  describe('errors', () => {
    it('reports a failed send instead of throwing out of sendMessage', async () => {
      const network2 = createInMemoryNetwork()
      const transport = new InMemoryTransport(network2, 'peer-0')
      const realMakeAction = transport.makeAction

      // Break only the MESSAGE sender, leaving the rest of the protocol intact.
      transport.makeAction = ((
        peerAction: PeerAction,
        namespace: ActionNamespace
      ) => {
        const action = realMakeAction(peerAction, namespace)

        if (peerAction !== PeerAction.MESSAGE) return action

        return [
          async () => {
            throw new Error('transport is gone')
          },
          action[1],
          action[2],
          action[3],
        ]
      }) as typeof transport.makeAction

      const chatRoom = new ChatRoom({
        roomId,
        userId: userIds[0],
        customUsername: '',
        publicKey: keyPairs[0].publicKey,
        privateKey: keyPairs[0].privateKey,
        transport,
        adapters: createPlatformAdapters(makeIds()),
      })

      await chatRoom.join()

      const onError = vi.fn()

      chatRoom.on(ChatRoomEvent.ERROR, onError)

      await expect(
        chatRoom.sendMessage('does not throw')
      ).resolves.toBeUndefined()

      expect(onError).toHaveBeenCalledTimes(1)
      expect(itemAt(onError.mock.calls, 0)[0]).toMatchObject({
        context: ChatRoomErrorContext.SEND_MESSAGE,
      })
      expect(itemAt(onError.mock.calls, 0)[0].error.message).toBe(
        'transport is gone'
      )
      // The sending flag is released even on failure, so the UI does not wedge.
      expect(chatRoom.getIsMessageSending()).toBe(false)
    })
  })
})
