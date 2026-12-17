import { beforeAll, vi } from 'vitest'

import { createPlatformAdapters } from 'core/adapters/noop'
import {
  DownloadOptions,
  DownloadOrigin,
  FileTransferAdapter,
  IdAdapter,
  PlatformAdapters,
} from 'core/adapters/types'
import { ChatRoom } from 'core/chat/ChatRoom'
import { getMagnetKey } from 'core/chat/magnetUri'
import { deriveUserIdFromKey, signIdentityChallenge } from 'core/chat/identity'
import {
  MessageScope,
  signMessage,
  UnsignedEntry,
} from 'core/chat/messageSignature'
import {
  IdentityChallenge,
  IdentityProof,
  MessageTranscript,
  UserMetadata,
} from 'core/chat/protocol'
import {
  parseIdentityChallenge,
  parseIdentityProof,
  parseUserMetadata,
} from 'core/chat/messageValidation'
import { encryption } from 'core/crypto/Encryption'
import { PeerAction } from 'core/models/network'
import { PeerVerificationState } from 'core/models/chat'
import {
  createInMemoryNetwork,
  InMemoryTransport,
} from 'core/transport/InMemoryTransport'
import {
  ActionNamespace,
  DataPayload,
  PeerHookType,
} from 'core/transport/types'

/**
 * Shared harness for the `ChatRoom.*.test.ts` files.
 *
 * Those tests run two or three real ChatRooms against each other over
 * InMemoryTransport, in a Node environment with no DOM. That they work at all
 * is the proof the core is headless.
 *
 * Every test file that uses this harness must call `setUpTestIdentities()` at
 * its top level, so the key pairs and user ids exist before any client is
 * created.
 */

/** Which of the three generated identities a test client uses. */
export type ClientIndex = 0 | 1 | 2

export let keyPairs: [CryptoKeyPair, CryptoKeyPair, CryptoKeyPair]

/** The user id each key pair derives, as a real client's would be. */
export let userIds: [string, string, string]

/**
 * Generates the three identities once per test file. Key generation is the
 * slow part, so every test in a file shares them.
 */
export const setUpTestIdentities = () => {
  beforeAll(async () => {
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
}

/** A deterministic id adapter, so ids in assertions are predictable. */
export const makeIds = (): IdAdapter => {
  let n = 0

  return { uuid: () => `id-${++n}` }
}

export const roomId = 'test-room'

/** `Omit` applied to each member of a union, rather than to their overlap. */
type WithoutAuthor<T> = T extends unknown ? Omit<T, 'authorId'> : never

/** What a group room of these tests signs its messages for. */
export const groupScope: MessageScope = {
  roomId,
  namespace: ActionNamespace.GROUP,
}

/** Signs `message` as the client with identity `index` does its own. */
export const signAs = <T extends UnsignedEntry>(
  index: ClientIndex,
  message: T,
  scope: MessageScope = groupScope
) =>
  signMessage({
    encryptionService: encryption,
    privateKey: keyPairs[index].privateKey,
    scope,
    message,
  })

/** The public key of identity `index`, as it is sent on the wire. */
export const publicKeyStringOf = (index: ClientIndex) =>
  encryption.stringifyCryptoKey(keyPairs[index].publicKey)

/**
 * A transcript as an honest peer hands it over: each entry signed by the
 * identity it is paired with, which is also its author, and the public key of
 * every author.
 */
export const signedTranscriptOf = async (
  entries: Array<[ClientIndex, WithoutAuthor<UnsignedEntry>]>
): Promise<MessageTranscript> => {
  const authors = [...new Set(entries.map(([index]) => index))]

  return {
    authorKeys: await Promise.all(authors.map(publicKeyStringOf)),
    entries: await Promise.all(
      entries.map(([index, entry]) =>
        signAs(index, { ...entry, authorId: userIds[index] })
      )
    ),
  }
}

/**
 * A well-formed key for payloads a test peer sends by hand. Hostile fixtures
 * carry one too, so that a test about the magnet, the flag or the ownership
 * rules is rejected (or not) for that reason and not merely for lacking a key.
 */
export const peerFileKey = 'k'.repeat(43)

/**
 * A well-formed magnet URI for `name`, in the shape WebTorrent produces: one
 * `urn:btih:` info hash (forty hex digits) and nothing else the receiving
 * client would act on. Distinct names give distinct hashes.
 */
export const magnetFor = (name: string) => {
  const hash = [...name]
    .map(char => char.charCodeAt(0).toString(16).padStart(2, '0'))
    .join('')
    .padEnd(40, '0')
    .slice(0, 40)

  return `magnet:?xt=urn:btih:${hash}&dn=${name}`
}

/** The same torrent as `magnetFor(name)`, spelled differently. */
export const alternateMagnetFor = (name: string) => {
  const original = magnetFor(name)
  const prefix = 'magnet:?xt=urn:btih:'
  const hash = original.slice(prefix.length, prefix.length + 40).toUpperCase()

  return `magnet:?dn=alt-${name}&xt=urn:btih:${hash}`
}

export interface Client {
  chatRoom: ChatRoom
  transport: InMemoryTransport
  adapters: PlatformAdapters
  fileTransfer: FileTransferAdapter
}

export const createClient = (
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
  const downloadOrigins = new Map<string, DownloadOrigin>()
  // Counted per room and keyed by canonical magnet key, as the web adapter does.
  const inlineMedia = new Map<string, number>()
  const fileTransfer: FileTransferAdapter = {
    offer: vi.fn(async () => {
      originated.add(getMagnetKey(magnetFor(peerId)))

      return magnetFor(peerId)
    }),
    download: vi.fn(
      async (
        magnetURI: string,
        _fileKey: string,
        { origin }: DownloadOptions
      ) => {
        const key = getMagnetKey(magnetURI)

        if (!downloadOrigins.has(key)) {
          downloadOrigins.set(key, origin)
        }

        return []
      }
    ),
    rescind: vi.fn(async (magnetURI: string) => {
      const key = getMagnetKey(magnetURI)

      originated.delete(key)
      downloadOrigins.delete(key)
    }),
    rescindAll: vi.fn(async () => {
      originated.clear()
      downloadOrigins.clear()
      inlineMedia.clear()
    }),
    isOffering: vi.fn(() => true),
    isOriginated: vi.fn((magnetURI: string) =>
      originated.has(getMagnetKey(magnetURI))
    ),
    getDownloadOrigin: vi.fn((magnetURI: string) =>
      downloadOrigins.get(getMagnetKey(magnetURI))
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
export const createDirectMessageRoom = (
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

/** The announcement a client with identity `index` makes on joining. */
export const metadataOf = async (
  index: ClientIndex
): Promise<UserMetadata> => ({
  userId: userIds[index],
  customUsername: '',
  publicKeyString: await encryption.stringifyCryptoKey(
    keyPairs[index].publicKey
  ),
})

/**
 * What a room sends only to the peers it lists: everything but the identity
 * protocol, which a peer needs before it can be listed at all.
 */
export const roomContentActions = [
  PeerAction.MESSAGE,
  PeerAction.MEDIA_MESSAGE,
  PeerAction.MESSAGE_TRANSCRIPT,
  PeerAction.FILE_OFFER,
  PeerAction.TYPING_STATUS_CHANGE,
] as const

/**
 * A peer driven by hand rather than by a `ChatRoom`: it speaks the identity
 * protocol frame by frame, so a test can make it lie, replay and relay.
 */
export const createRawPeer = (
  network: ReturnType<typeof createInMemoryNetwork>,
  peerId: string,
  {
    isJoinDeferred = false,
  }: {
    /**
     * Holds back the transport's join until `connect()`, so a test can have
     * this peer announce itself before the room hears it arrive.
     */
    isJoinDeferred?: boolean
  } = {}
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
  const contentReceived: Array<{
    peerAction: (typeof roomContentActions)[number]
    data: unknown
    peerId: string
  }> = []
  const challengesReceived: Array<{ challenge: string; peerId: string }> = []
  const proofsReceived: Array<{ proof: IdentityProof; peerId: string }> = []

  let answerChallenge:
    | ((challenge: string, fromPeerId: string) => Promise<void>)
    | null = null

  // What a ChatRoom sends is narrowed with the parsers it uses itself, and a
  // frame they reject fails the test: a room under test sending one is a bug.
  onMetadata((payload, context) => {
    const data = parseUserMetadata(payload)

    if (!data) throw new TypeError('A room sent malformed metadata')

    metadataReceived.push({ data, peerId: context.peerId })
  })
  onChallenge((payload, context) => {
    const parsed = parseIdentityChallenge(payload)

    if (!parsed) throw new TypeError('A room sent a malformed challenge')

    challengesReceived.push({
      challenge: parsed.challenge,
      peerId: context.peerId,
    })
    void answerChallenge?.(parsed.challenge, context.peerId)
  })
  onProof((payload, context) => {
    const proof = parseIdentityProof(payload)

    if (!proof) throw new TypeError('A room sent a malformed proof')

    proofsReceived.push({ proof, peerId: context.peerId })
  })

  for (const peerAction of roomContentActions) {
    const [, onContent] = transport.makeAction<DataPayload>(
      peerAction,
      ActionNamespace.GROUP
    )

    onContent((data, context) => {
      contentReceived.push({ peerAction, data, peerId: context.peerId })
    })
  }

  // Connects it to the room, as a ChatRoom's join() would.
  const connect = () => transport.onPeerJoin(PeerHookType.NEW_PEER, () => {})

  if (!isJoinDeferred) connect()

  return {
    transport,
    metadataReceived,
    challengesReceived,
    proofsReceived,
    /** The room content it was sent, in order: see {@link roomContentActions}. */
    contentReceived,
    connect,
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

/** Yields one macrotask turn. */
export const tick = () => new Promise(resolve => setTimeout(resolve, 0))

/**
 * Waits for a condition rather than for a fixed number of turns.
 *
 * Peer verification does real WebCrypto work, so how many event-loop turns a
 * round trip takes is not fixed. Polling a predicate keeps these tests
 * deterministic in outcome instead of racing the crypto.
 */
export const waitFor = async (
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
export const offeredKey = (client: Client, n = 0): string => {
  const call = vi.mocked(client.fileTransfer.offer).mock.calls[n]

  if (!call) throw new Error(`No offer #${n} was made`)

  return call[1]
}

/** Lets in-flight protocol traffic drain when there is no condition to await. */
export const settle = async () => {
  for (let i = 0; i < 10; i++) await tick()
}

/**
 * Joins every client and waits until each one has seen all the others and
 * finished challenging their identities.
 */
export const joinAll = async (...clients: Client[]) => {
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
export const failFileOfferSend = (
  transport: InMemoryTransport,
  allowed = 0
) => {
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
