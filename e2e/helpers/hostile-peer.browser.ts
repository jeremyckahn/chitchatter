/**
 * Browser-side half of the hostile-peer E2E helpers.
 *
 * This file is NOT run by Playwright's Node process. Vite serves it to a page
 * on the app's own origin, and `hostile-peer.ts` imports it there by URL, so it
 * gets the app's real `TrysteroTransport`, tracker configuration and file
 * transfer service: the peer below speaks the protocol exactly as a modified
 * client would, over a real WebRTC connection to the real app.
 *
 * Keep it free of Node and Playwright imports.
 */
import { trackerUrls } from 'config/trackerUrls'
import { deriveUserIdFromKey } from 'core/chat/identity'
import { signMessage, UnsignedEntry } from 'core/chat/messageSignature'
import {
  parseTranscript,
  parseUnsentMessage,
  parseUserMetadata,
} from 'core/chat/messageValidation'
import { MessageTranscript, UserMetadata } from 'core/chat/protocol'
import { encryption } from 'core/crypto/Encryption'
import { isRecord } from 'core/lib/type-guards'
import { PeerAction } from 'core/models/network'
import {
  FileOfferMetadata,
  FileReference,
  isFileKey,
  UnsentMessage,
} from 'core/models/chat'
import { getPeerName } from 'core/names/peerNames'
import { TrysteroTransport } from 'core/transport/TrysteroTransport'
import {
  ActionNamespace,
  DataPayload,
  PeerHookType,
  PeerStreamType,
} from 'core/transport/types'
import { FileTransferService } from 'services/FileTransfer'

// Mirrors what `Room` builds for the app. If it drifts, the hostile peer never
// meets the others and the tests fail waiting for its first sighting of an
// offer, rather than passing without having attacked anything.
const appId = `${encodeURI(window.location.origin)}_${process.env['VITE_NAME']}`

const rtcConfig: RTCConfiguration = { iceServers: [] }

/**
 * Stands in for the text of a chat frame or transcript entry that the app's
 * parsers reject, so that what reached this peer is never undercounted.
 */
const malformedFrame = '<malformed frame>'

/**
 * One entry of a transcript, as a hostile peer writes it: a flat record of
 * whatever fields it likes. It is deliberately not `ReceivedMessage`, since the
 * point is to send what a well-behaved client never would.
 */
export type ForgedTranscriptEntry = { [field: string]: string | number }

/** A transcript as a hostile peer sends it: the keys, and entries of any shape. */
type ForgedTranscript = {
  authorKeys: string[]
  entries: ForgedTranscriptEntry[]
}

/**
 * The fields of `entry` an author signs, or `null` if they are not the types a
 * signature covers: such an entry is sent unsigned, as it is.
 */
const toUnsignedEntry = (
  entry: ForgedTranscriptEntry
): UnsignedEntry | null => {
  const { id, timeSent, authorId, text, magnetURI, fileKey } = entry

  if (
    typeof id !== 'string' ||
    typeof timeSent !== 'number' ||
    typeof authorId !== 'string'
  ) {
    return null
  }

  if (typeof text === 'string') return { id, timeSent, authorId, text }

  if (typeof magnetURI === 'string' && typeof fileKey === 'string') {
    return { id, timeSent, authorId, magnetURI, fileKey }
  }

  return null
}

/**
 * Whatever a peer attaches to a stream it sends. The receiver gets it
 * verbatim, so a hostile peer can send any shape, or none at all. Flat, like
 * {@link ForgedTranscriptEntry}, because Playwright cannot type a recursive
 * JSON value as an argument.
 */
export type ForgedStreamMetadata =
  | { [field: string]: string }
  | string[]
  | string
  | null
  | undefined

/** An identity another peer announced, and the name the app shows it under. */
export interface OverheardIdentity {
  userId: string
  customUsername: string
  peerName: string
}

/** Who this peer is listed as, by an app that lists it under its own key. */
export interface OwnIdentity {
  userId: string
  peerName: string
}

/**
 * Everything the room's peers have sent this one beyond the identity protocol:
 * what a peer the room does not list must never receive.
 */
export interface ReceivedRoomContent {
  /** The text of each live message, in order. */
  messages: string[]
  /** The text messages each transcript handed over, one array per transcript. */
  transcripts: string[][]
  /**
   * The live messages and transcripts together, in the order they arrived:
   * `message:<text>` for a message, `transcript:<its texts as JSON>` for a
   * transcript.
   */
  chatInOrder: string[]
  /** The `type` each received stream's metadata named, in order. */
  streamTypes: string[]
  /**
   * The call and share state changes it was told of, as
   * `<action>:<state as JSON>`, in order.
   */
  mediaStateChanges: string[]
}

/**
 * Whether `data` names a file the way an offer or an inline-media message does:
 * a magnet URI and the key that decrypts it. The key only ever crosses the
 * room's peer connections, which a hostile peer in the room is on, so it learns
 * every key exactly as a real attacker would.
 */
const isFileReferenceCarrier = (data: unknown): data is FileReference =>
  typeof data === 'object' &&
  data !== null &&
  'magnetURI' in data &&
  typeof data.magnetURI === 'string' &&
  'fileKey' in data &&
  isFileKey(data.fileKey)

const toFileReference = ({ magnetURI, fileKey }: FileReference) => ({
  magnetURI,
  fileKey,
})

/**
 * Joins `roomId` as a peer that follows no part of the chat protocol beyond
 * what it needs: it listens for the magnet URIs the room broadcasts, and can
 * write a file offer of its own for any magnet URI it has seen.
 */
export const joinRoomAsHostilePeer = (roomId: string) => {
  const transport = new TrysteroTransport(
    {
      appId,
      relayConfig: { urls: trackerUrls, redundancy: 4 },
      password: roomId,
      rtcConfig,
    },
    roomId
  )

  const [sendFileOffer, onFileOffer] =
    transport.makeAction<FileOfferMetadata | null>(
      PeerAction.FILE_OFFER,
      ActionNamespace.GROUP
    )
  const [, onMediaMessage] = transport.makeAction<FileReference>(
    PeerAction.MEDIA_MESSAGE,
    ActionNamespace.GROUP
  )

  const [sendTranscript] = transport.makeAction<ForgedTranscript>(
    PeerAction.MESSAGE_TRANSCRIPT,
    ActionNamespace.GROUP
  )
  const [sendMetadata, onMetadata] = transport.makeAction<UserMetadata>(
    PeerAction.PEER_METADATA,
    ActionNamespace.GROUP
  )
  const [sendMessage, onMessage] = transport.makeAction<UnsentMessage>(
    PeerAction.MESSAGE,
    ActionNamespace.GROUP
  )
  const [, onTranscript] = transport.makeAction<MessageTranscript>(
    PeerAction.MESSAGE_TRANSCRIPT,
    ActionNamespace.GROUP
  )

  /** What every message in this room is signed for, as the app signs it. */
  const scope = { roomId, namespace: ActionNamespace.GROUP }

  /**
   * The key pair this peer signs with, made on first use: whatever identity it
   * announces, this is the only private key it holds.
   */
  let ownKeys:
    | Promise<{
        keyPair: CryptoKeyPair
        userId: string
        publicKeyString: string
      }>
    | undefined

  const getOwnKeys = () => {
    ownKeys ??= (async () => {
      const keyPair = await encryption.generateKeyPair()

      return {
        keyPair,
        userId: await deriveUserIdFromKey(encryption, keyPair.publicKey),
        publicKeyString: await encryption.stringifyCryptoKey(keyPair.publicKey),
      }
    })()

    return ownKeys
  }

  // Every well-formed announcement a peer sent this one: what a replay re-sends.
  const overheard: UserMetadata[] = []

  // The announcement this peer greets each newcomer with, once it has one.
  let announcement: UserMetadata | undefined

  const offeredFiles: FileReference[] = []
  const inlineMediaFiles: FileReference[] = []
  const received: ReceivedRoomContent = {
    messages: [],
    transcripts: [],
    chatInOrder: [],
    streamTypes: [],
    mediaStateChanges: [],
  }

  for (const peerAction of [
    PeerAction.AUDIO_CHANGE,
    PeerAction.VIDEO_CHANGE,
    PeerAction.SCREEN_SHARE,
  ]) {
    const [, onMediaStateChange] = transport.makeAction<DataPayload>(
      peerAction,
      ActionNamespace.GROUP
    )

    onMediaStateChange(state => {
      received.mediaStateChanges.push(`${peerAction}:${JSON.stringify(state)}`)
    })
  }

  let forgedTranscript: ForgedTranscript | undefined

  // The audio this peer pushes to every peer, and to each newcomer, once it is
  // playing one: what an attacker with an oscillator and no microphone sends.
  let tone: { stream: MediaStream; metadata: ForgedStreamMetadata } | undefined

  const sendTone = (peerId: string): void => {
    if (!tone) return

    transport.addStream(tone.stream, {
      target: peerId,
      metadata: tone.metadata,
    })
  }

  // What a real client does for a newcomer to a public room, with the history
  // of the hostile peer's choosing: it is how a room's first peer to answer
  // gets to say what was said before the newcomer arrived.
  transport.onPeerJoin(PeerHookType.NEW_PEER, peerId => {
    if (forgedTranscript)
      void sendTranscript(forgedTranscript, { target: peerId })

    // Introduces itself to a newcomer as a real client does when it greets one.
    if (announcement) void sendMetadata(announcement, { target: peerId })

    sendTone(peerId)
  })

  // What the app sends is narrowed with the app's own parsers, as it narrows
  // what it receives. A chat frame they reject is still recorded, as
  // `malformedFrame`, so that a test checking what reached this peer sees it:
  // a leak is a leak whatever shape it takes. An announcement they reject is
  // left out, as there is nothing in it to replay.
  onMetadata(payload => {
    const metadata = parseUserMetadata(payload)

    if (metadata) overheard.push(metadata)
  })

  const announce = async (metadata: UserMetadata) => {
    announcement = metadata
    await sendMetadata(metadata)
  }

  onFileOffer(data => {
    if (isFileReferenceCarrier(data)) offeredFiles.push(toFileReference(data))
  })

  onMediaMessage(data => {
    if (isFileReferenceCarrier(data))
      inlineMediaFiles.push(toFileReference(data))
  })

  onMessage(payload => {
    const message = parseUnsentMessage(payload)
    const text = message ? message.text : malformedFrame

    received.messages.push(text)
    received.chatInOrder.push(`message:${text}`)
  })

  // Inline media entries carry no text, and are left out.
  onTranscript(payload => {
    const transcript = parseTranscript(payload, {
      limit: Number.POSITIVE_INFINITY,
      receivedAt: 0,
    })

    // Malformed entries are listed after the well-formed ones, one marker
    // each: their place among them is lost with their shape.
    const texts = transcript
      ? [
          ...transcript.messageLog.flatMap(entry =>
            'text' in entry ? [entry.text] : []
          ),
          ...Array.from(
            { length: transcript.malformedCount },
            () => malformedFrame
          ),
        ]
      : [malformedFrame]

    received.transcripts.push(texts)
    received.chatInOrder.push(`transcript:${JSON.stringify(texts)}`)
  })

  // The transport offers every stream to every handler, so one sees them all.
  transport.onPeerStream(PeerStreamType.AUDIO, (_stream, _peerId, metadata) => {
    const type =
      isRecord(metadata) &&
      'type' in metadata &&
      typeof metadata['type'] === 'string'
        ? metadata['type']
        : 'untyped'

    received.streamTypes.push(type)
  })

  return {
    /** Files other peers have offered, in the order they were seen. */
    getOfferedFiles: () => [...offeredFiles],

    /** Inline media other peers have posted. */
    getInlineMediaFiles: () => [...inlineMediaFiles],

    getPeerCount: () => transport.getPeers().length,

    /** The messages, transcripts and streams other peers have sent it. */
    getReceivedRoomContent: (): ReceivedRoomContent => ({
      messages: [...received.messages],
      transcripts: received.transcripts.map(texts => [...texts]),
      chatInOrder: [...received.chatInOrder],
      streamTypes: [...received.streamTypes],
      mediaStateChanges: [...received.mediaStateChanges],
    }),

    /**
     * Claims `file` as this peer's own file offer, key and all, as a replay
     * would. The flag is the peer's to set, so a hostile one sets it to
     * whatever suits it.
     */
    claim: ({ magnetURI, fileKey }: FileReference, isAllInlineMedia = false) =>
      sendFileOffer({ magnetURI, fileKey, isAllInlineMedia }),

    /**
     * Hands `entries` over as the room's history, to everyone already here and
     * to each peer that arrives later, as a client does when it greets one.
     *
     * It signs what it can, as a real attacker would: each entry it names its
     * own key's user id as the author of, with its own key, which it hands
     * over with them. Every other entry goes as written, with whatever
     * `signature` field it was given, or none: this peer holds nobody else's
     * private key.
     */
    serveTranscript: async (entries: ForgedTranscriptEntry[]) => {
      const { keyPair, userId, publicKeyString } = await getOwnKeys()

      const signed = await Promise.all(
        entries.map(async entry => {
          const unsigned = toUnsignedEntry(entry)

          if (!unsigned || unsigned.authorId !== userId) return entry

          const { signature } = await signMessage({
            encryptionService: encryption,
            privateKey: keyPair.privateKey,
            scope,
            message: unsigned,
          })

          return { ...entry, signature }
        })
      )

      const transcript = { authorKeys: [publicKeyString], entries: signed }

      forgedTranscript = transcript

      await Promise.all(
        transport
          .getPeers()
          .map(peerId => sendTranscript(transcript, { target: peerId }))
      )
    },

    withdraw: () => sendFileOffer(null),

    /** The identities other peers have announced to this one. */
    getOverheardIdentities: (): OverheardIdentity[] =>
      overheard.map(({ userId, customUsername }) => ({
        userId,
        customUsername,
        peerName: getPeerName(userId),
      })),

    /**
     * Announces itself honestly, under the user id a key pair of its own
     * derives, as any client does on connecting. It never answers the identity
     * challenge that follows, so the room lists it as unverified.
     */
    announceSelf: async (): Promise<OwnIdentity> => {
      const { userId, publicKeyString } = await getOwnKeys()

      await announce({ userId, customUsername: '', publicKeyString })

      return { userId, peerName: getPeerName(userId) }
    },

    /**
     * Announces itself under `userId`, another user's, with a key pair of its
     * own: the most a peer can do without that user's private key.
     */
    impersonate: async (userId: string): Promise<OwnIdentity> => {
      const { userId: ownUserId, publicKeyString } = await getOwnKeys()

      await announce({ userId, customUsername: '', publicKeyString })

      return { userId: ownUserId, peerName: getPeerName(ownUserId) }
    },

    /**
     * Re-announces an identity it overheard, byte for byte, as its own: the
     * attack in which a captured proof used to verify on any connection.
     */
    replayIdentity: async (userId: string) => {
      const captured = overheard.find(metadata => metadata.userId === userId)

      if (!captured) throw new Error(`No announcement from ${userId} was heard`)

      await announce(captured)
    },

    /**
     * Sends a live message naming `authorId`, whoever that is, as author.
     *
     * It is signed with this peer's own key, as written by the user id that
     * key derives: the best a peer without the named author's private key can
     * do, and what passes when the room lists it under that key.
     */
    sendMessage: async (text: string, authorId: string) => {
      const { keyPair, userId } = await getOwnKeys()
      const signed = await signMessage({
        encryptionService: encryption,
        privateKey: keyPair.privateKey,
        scope,
        message: {
          id: crypto.randomUUID(),
          text,
          timeSent: Date.now(),
          authorId: userId,
        },
      })

      await sendMessage({ ...signed, authorId })
    },

    /**
     * Plays a tone into every peer's browser, and every newcomer's, tagged with
     * `metadata`: the stream a peer with no microphone can still send. The
     * page must have been clicked first, or its audio context stays
     * suspended and the tone is silence.
     */
    playTone: async (
      metadata: ForgedStreamMetadata,
      frequency: number
    ): Promise<AudioContextState> => {
      const audioContext = new AudioContext()

      await audioContext.resume()

      const oscillator = audioContext.createOscillator()
      const destination = audioContext.createMediaStreamDestination()

      oscillator.frequency.value = frequency
      oscillator.connect(destination)
      oscillator.start()

      tone = { stream: destination.stream, metadata }

      for (const peerId of transport.getPeers()) sendTone(peerId)

      return audioContext.state
    },

    leave: () => transport.leaveRoom(),
  }
}

export type HostilePeer = ReturnType<typeof joinRoomAsHostilePeer>

/**
 * Downloads `file` with a fresh client that has never been in the room, the way
 * a late joiner would, and returns the decrypted text of its first file. It
 * resolves only once a seeder has actually delivered the data, so it is the
 * end-to-end answer to "is the file still there?".
 */
export const downloadAsFreshClient = async ({
  magnetURI,
  fileKey,
}: FileReference): Promise<string> => {
  const { fileTransfer } = new FileTransferService(rtcConfig)

  const [file] = await fileTransfer.download(magnetURI, fileKey, {
    doSave: false,
  })

  if (!file) throw new Error(`Downloading ${magnetURI} returned no files`)

  const decoder = new TextDecoder()
  let text = ''

  for await (const chunk of file.createReadStream()) {
    text +=
      typeof chunk === 'string'
        ? chunk
        : decoder.decode(chunk, { stream: true })
  }

  return text
}
