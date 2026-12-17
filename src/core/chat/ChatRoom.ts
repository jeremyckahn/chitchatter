import { DownloadOrigin, PlatformAdapters } from 'core/adapters/types'
import {
  ChatRoomErrorContext,
  ChatRoomEvent,
  ChatRoomEventPayloads,
} from 'core/chat/events'
import {
  FileHandle,
  FileOffers,
  applyFileOffer,
  generateFileKey,
  isEveryFileInlineMedia,
  isOfferedByAnotherPeer,
  removeFileOffer,
  shouldRescindOffer,
} from 'core/chat/fileOffers'
import {
  generateIdentityChallenge,
  deriveUserId,
  parsePeerPublicKey,
  signIdentityChallenge,
  verifyIdentityChallenge,
} from 'core/chat/identity'
import { getMagnetKey, isSameMagnetUri } from 'core/chat/magnetUri'
import {
  MessageScope,
  signMessage,
  verifyMessageSignature,
  verifyTranscriptEntries,
} from 'core/chat/messageSignature'
import {
  applyPeerUpdate,
  findPeer,
  PeerStateUpdate,
  reconcilePeerMetadata,
  removePeer,
} from 'core/chat/peers'
import {
  IdentityChallenge,
  IdentityProof,
  MessageTranscript,
  UserMetadata,
} from 'core/chat/protocol'
import {
  ParsedTranscript,
  parseFileOfferMetadata,
  parseIdentityChallenge,
  parseIdentityProof,
  parseTranscript,
  parseTypingStatus,
  parseUnsentInlineMedia,
  parseUnsentMessage,
  parseUserMetadata,
} from 'core/chat/messageValidation'
import {
  applyTranscriptLimit,
  getInlineMediaUris,
  settleAuthorVerification,
  toWireEntry,
} from 'core/chat/transcript'
import {
  heldMessageLimit,
  identityVerificationTimeout,
  messageTranscriptSizeLimit,
  typingStatusExpiry,
} from 'core/config/messaging'
import { EncryptionService, encryption } from 'core/crypto/Encryption'
import {
  FileOfferMetadata,
  FileReference,
  InlineMedia,
  isInlineMedia,
  isMessageReceived,
  Message,
  MessageLog,
  Peer,
  PeerVerificationState,
  ReceivedInlineMedia,
  ReceivedMessage,
  TypingStatus,
  UnsentInlineMedia,
  UnsentMessage,
} from 'core/models/chat'
import { PeerAction } from 'core/models/network'
import { getDisplayUsername, getPeerDisplayName } from 'core/names/peerNames'
import {
  ActionNamespace,
  ActionSender,
  DataPayload,
  PeerConnectionType,
  PeerHookType,
  PeerTransport,
} from 'core/transport/types'

export interface ChatRoomOptions {
  roomId: string
  userId: string
  customUsername: string
  publicKey: CryptoKey
  privateKey: CryptoKey
  transport: PeerTransport
  adapters: PlatformAdapters
  /** Set for a private room. Its presence is what makes the room private. */
  password?: string
  /** Set for a direct-message room. Its presence scopes every action to one peer. */
  targetPeerId?: string | null
  encryptionService?: EncryptionService
  transcriptSizeLimit?: number
  /** How long a peer has to answer an identity challenge, in milliseconds. */
  identityVerificationTimeout?: number
}

export interface SelfState {
  userId: string
  customUsername: string
  isTyping: boolean
}

/** What a frame that failed validation was meant to be, for the log line. */
enum MalformedFrame {
  MESSAGE = 'message',
  INLINE_MEDIA = 'inline media message',
  TRANSCRIPT = 'transcript',
  FILE_OFFER = 'file offer',
  METADATA = 'peer metadata',
  IDENTITY_CHALLENGE = 'identity challenge',
  IDENTITY_PROOF = 'identity proof',
  TYPING_STATUS = 'typing status',
}

/**
 * The identity a peer has announced, and where proving it stands.
 *
 * A claim is made by metadata and proven only by answering a challenge this
 * client chose for it. Its `userId` and `publicKey` are the ones the answer is
 * checked against, so the proof covers exactly what was announced.
 */
interface PeerIdentityClaim {
  /** The user id the peer's metadata names. */
  readonly claimedUserId: string
  /**
   * The user id its key derives, which is what the peer is listed and
   * verified as. Equal to `claimedUserId` for an honest peer.
   */
  readonly userId: string
  readonly publicKeyString: string
  readonly publicKey: CryptoKey
  /** The challenge awaiting an answer; `null` once answered or timed out. */
  pendingChallenge: string | null
  timeout: ReturnType<typeof setTimeout> | null
}

/**
 * A headless Chitchatter chat room.
 *
 * Owns the transcript, the peer list, presence and typing status, and speaks
 * the peer protocol over an injected {@link PeerTransport}. It has no DOM and
 * no framework: a React app, a terminal UI or a test subscribes to the same
 * events and calls the same methods.
 *
 * State is read through the `get*` snapshot methods, which return the identical
 * reference until the underlying data actually changes — the contract React's
 * `useSyncExternalStore` requires.
 *
 * Audio, video and screen share are deliberately absent. The core tracks
 * *that* a peer's media is playing (via `Peer.audioChannelState`, `videoState`
 * and `screenShareState`, which hosts update through {@link updatePeer}) but
 * never touches a MediaStream.
 */
export class ChatRoom extends EventTarget {
  readonly roomId: string

  readonly userId: string

  readonly isPrivate: boolean

  readonly isDirectMessageRoom: boolean

  readonly targetPeerId: string | null

  private readonly transport: PeerTransport

  private readonly adapters: PlatformAdapters

  private readonly encryptionService: EncryptionService

  private readonly publicKey: CryptoKey

  private readonly privateKey: CryptoKey

  private readonly namespace: ActionNamespace

  private readonly transcriptSizeLimit: number

  private readonly identityVerificationTimeout: number

  private customUsername: string

  private messageLog: MessageLog = []

  private peers: Peer[] = []

  private fileOffers: FileOffers = {}

  private isMessageSending = false

  private isTyping = false

  private typingExpiryTimer: ReturnType<typeof setTimeout> | null = null

  private selfFileOffer: Readonly<FileReference> | null = null

  /**
   * The distinct inline-media magnets in this room's transcript that it has
   * reported to the adapter with `trackInlineMedia`. The adapter's record is
   * shared by every room on the file transfer and counts them per room, so
   * each room tracks a magnet once and releases it once: see
   * {@link syncTrackedInlineMedia}. Keyed by canonical magnet key, so alias
   * spellings of one torrent are one claim, with the URI it was tracked under.
   */
  private trackedInlineMedia: Map<string, string> = new Map()

  /**
   * Magnets this room started seeding through {@link sendInlineMedia}. Only
   * these are this room's own to stop seeding when they scroll out of its
   * transcript: see {@link mayStopSeedingOnEviction}. Keyed by canonical
   * magnet key.
   */
  private sentInlineMediaKeys: Set<string> = new Set()

  private selfOfferedFiles: readonly FileHandle[] | null = null

  private hasJoined = false

  private hasLeft = false

  /**
   * Peers known to have left. Verification is asynchronous, so metadata can
   * still be in flight when its sender goes; without this the peer is
   * resurrected into the list as a ghost that never leaves again.
   */
  private departedPeerIds: Set<string> = new Set()

  /**
   * The kinds of malformed frame already logged for each peer, keyed by peer
   * id. Only a peer's first bad frame of each kind is logged, so one sending
   * them in a loop cannot flood the log.
   */
  private malformedFramesWarnedAbout: Map<string, Set<MalformedFrame>> =
    new Map()

  /** Each peer's announced identity, keyed by peer id. */
  private identityClaims: Map<string, PeerIdentityClaim> = new Map()

  /**
   * The newest challenge each peer is waiting on us to answer. Only one answer
   * per peer is being signed at a time, and challenges that arrive meanwhile
   * replace one another here: a verifier only ever accepts its latest, so a
   * peer cannot make this client sign without limit.
   */
  private challengesToAnswer: Map<string, string> = new Map()

  /**
   * Live messages from peers not yet in the list, oldest first. They are
   * attributed once the sender's metadata lands: see {@link deliverFromPeer}.
   */
  private heldMessages: Map<string, Array<UnsentMessage | UnsentInlineMedia>> =
    new Map()

  /**
   * What each peer that is connected but not listed yet is owed once it is
   * (see {@link greetPeer}): the ids of the history it would have been handed
   * on connecting, and our own messages sent since, oldest first (see
   * {@link sendOwnMessage}). A peer keeps its entry until the hand-over has
   * finished, so that what we send meanwhile joins the end of the queue
   * rather than overtaking it.
   */
  private messagesForUnlistedPeers: Map<
    string,
    {
      historyIds: ReadonlySet<string>
      queued: Array<UnsentMessage | UnsentInlineMedia>
    }
  > = new Map()

  /** The peers whose queue {@link handOverQueuedMessages} is sending. */
  private peersBeingHandedOver: Set<string> = new Set()

  /**
   * The messages each peer sent while its identity check was running, by the
   * author they were attributed to, so that they take on the verdict once it
   * lands: see {@link settleMessagesAwaitingVerdict}.
   */
  private messagesAwaitingVerdict: Map<
    string,
    { authorId: string; messageIds: Set<string> }
  > = new Map()

  /**
   * The latest backfill each peer not listed yet handed over, already parsed
   * and cut to the transcript limit. A transcript is applied only once its
   * sender is listed: see {@link handleTranscript}.
   */
  private heldTranscripts: Map<string, ParsedTranscript> = new Map()

  /** Whether a backfill has been written into the log: only one ever is. */
  private hasBackfilled = false

  /**
   * The peers whose transcript has been checked. A peer greets a newcomer
   * with one, so a second is ignored: otherwise a peer could resend history
   * nobody signed until the count of rejected entries said whatever it liked,
   * and have every copy checked again.
   */
  private transcriptPeerIds: Set<string> = new Set()

  /**
   * How many entries of the history peers handed over were turned away, as
   * malformed or not signed by the author they name. Shown to the user, since
   * it means a peer tried to put words in someone's mouth.
   */
  private rejectedHistoryCount = 0

  /**
   * The public key of each author whose messages are in the log, by user id,
   * as it was received: what this client relays their messages with, so that a
   * newcomer can check them (see {@link greetPeer}). A user id is derived from
   * its key, so an id has exactly one key.
   */
  private authorKeys: Map<string, string> = new Map()

  /**
   * The live messages from each peer still having their signatures checked,
   * as a chain: each waits for the one before it, so that a peer's messages
   * land in the order it sent them. See {@link deliverFromPeer}.
   */
  private deliveries: Map<string, Promise<void>> = new Map()

  /** Our own public key as sent on the wire, exported once and reused. */
  private publicKeyString: Promise<string> | null = null

  // Snapshots are cached so that repeated reads without an intervening change
  // return the same reference.
  private messageLogSnapshot: MessageLog = []

  private peersSnapshot: readonly Peer[] = []

  private selfSnapshot: SelfState

  private connectionTypesSnapshot: Readonly<
    Record<string, PeerConnectionType>
  > = {}

  private senders: {
    message: ActionSender<UnsentMessage>
    inlineMedia: ActionSender<UnsentInlineMedia>
    transcript: ActionSender<MessageTranscript>
    metadata: ActionSender<UserMetadata>
    identityChallenge: ActionSender<IdentityChallenge>
    identityProof: ActionSender<IdentityProof>
    typingStatus: ActionSender<TypingStatus>
    fileOffer: ActionSender<FileOfferMetadata | null>
  } | null = null

  private disconnectReceivers: Array<() => void> = []

  constructor({
    roomId,
    userId,
    customUsername,
    publicKey,
    privateKey,
    transport,
    adapters,
    password,
    targetPeerId = null,
    encryptionService = encryption,
    transcriptSizeLimit = messageTranscriptSizeLimit,
    identityVerificationTimeout:
      verificationTimeout = identityVerificationTimeout,
  }: ChatRoomOptions) {
    super()

    this.roomId = roomId
    this.userId = userId
    this.customUsername = customUsername
    this.publicKey = publicKey
    this.privateKey = privateKey
    this.transport = transport
    this.adapters = adapters
    this.encryptionService = encryptionService
    this.transcriptSizeLimit = transcriptSizeLimit
    this.identityVerificationTimeout = verificationTimeout

    this.isPrivate = password !== undefined
    this.targetPeerId = targetPeerId
    this.isDirectMessageRoom = typeof targetPeerId === 'string'
    this.namespace = this.isDirectMessageRoom
      ? ActionNamespace.DIRECT_MESSAGE
      : ActionNamespace.GROUP

    this.selfSnapshot = {
      userId,
      customUsername,
      isTyping: false,
    }
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * Binds the protocol to the transport and announces this peer.
   *
   * Handlers are registered exactly once, here — not during a render pass,
   * which is how the React version of this code used to do it.
   */
  join = async () => {
    if (this.hasJoined) return

    this.hasJoined = true

    const [sendMessage, connectMessage, , disconnectMessage] =
      this.transport.makeAction<UnsentMessage>(
        PeerAction.MESSAGE,
        this.namespace
      )
    const [sendInlineMedia, connectInlineMedia, , disconnectInlineMedia] =
      this.transport.makeAction<UnsentInlineMedia>(
        PeerAction.MEDIA_MESSAGE,
        this.namespace
      )
    const [sendTranscript, connectTranscript, , disconnectTranscript] =
      this.transport.makeAction<MessageTranscript>(
        PeerAction.MESSAGE_TRANSCRIPT,
        this.namespace
      )
    const [sendMetadata, connectMetadata, , disconnectMetadata] =
      this.transport.makeAction<UserMetadata>(
        PeerAction.PEER_METADATA,
        this.namespace
      )
    const [
      sendIdentityChallenge,
      connectIdentityChallenge,
      ,
      disconnectIdentityChallenge,
    ] = this.transport.makeAction<IdentityChallenge>(
      PeerAction.IDENTITY_CHALLENGE,
      this.namespace
    )
    const [sendIdentityProof, connectIdentityProof, , disconnectIdentityProof] =
      this.transport.makeAction<IdentityProof>(
        PeerAction.IDENTITY_PROOF,
        this.namespace
      )
    const [sendTypingStatus, connectTypingStatus, , disconnectTypingStatus] =
      this.transport.makeAction<TypingStatus>(
        PeerAction.TYPING_STATUS_CHANGE,
        this.namespace
      )
    const [sendFileOffer, connectFileOffer, , disconnectFileOffer] =
      this.transport.makeAction<FileOfferMetadata | null>(
        PeerAction.FILE_OFFER,
        this.namespace
      )

    this.senders = {
      message: sendMessage,
      inlineMedia: sendInlineMedia,
      transcript: sendTranscript,
      metadata: sendMetadata,
      identityChallenge: sendIdentityChallenge,
      identityProof: sendIdentityProof,
      typingStatus: sendTypingStatus,
      fileOffer: sendFileOffer,
    }

    connectMessage(this.handleMessage)
    connectInlineMedia(this.handleInlineMedia)
    connectTranscript(this.handleTranscript)
    connectMetadata(this.handleMetadata)
    connectIdentityChallenge(this.handleIdentityChallenge)
    connectIdentityProof(this.handleIdentityProof)
    connectTypingStatus(this.handleTypingStatus)
    connectFileOffer(this.handleFileOffer)

    this.disconnectReceivers = [
      disconnectMessage,
      disconnectInlineMedia,
      disconnectTranscript,
      disconnectMetadata,
      disconnectIdentityChallenge,
      disconnectIdentityProof,
      disconnectTypingStatus,
      disconnectFileOffer,
    ]

    if (!this.isDirectMessageRoom) {
      this.transport.onPeerJoin(PeerHookType.NEW_PEER, this.handlePeerJoin)
      this.transport.onPeerLeave(PeerHookType.NEW_PEER, this.handlePeerLeave)
    }

    await this.announceSelf()
  }

  /**
   * Detaches this room's receivers. Does *not* tear down the transport: a
   * direct-message room shares one transport with the group room it was opened
   * from, so disposing of it is the host's decision, via
   * {@link PeerTransport.leaveRoom}.
   */
  leave = async () => {
    if (this.hasLeft) return

    this.hasLeft = true

    this.clearTypingExpiry()

    for (const peerId of [...this.identityClaims.keys()]) {
      this.forgetIdentityClaim(peerId)
    }

    this.heldMessages.clear()
    this.messagesForUnlistedPeers.clear()
    this.peersBeingHandedOver.clear()
    this.messagesAwaitingVerdict.clear()
    this.heldTranscripts.clear()
    this.transcriptPeerIds.clear()
    this.deliveries.clear()

    if (this.isTyping) {
      await this.sendTypingStatus(false)
    }

    for (const disconnect of this.disconnectReceivers) disconnect()

    this.disconnectReceivers = []
    this.senders = null

    // A room that has been left shows nothing any more, so it no longer stands
    // behind the inline media in its transcript. The rooms still open keep
    // their own claim on any of it they show.
    for (const magnetURI of this.trackedInlineMedia.values()) {
      this.adapters.fileTransfer.untrackInlineMedia(magnetURI)
    }

    this.trackedInlineMedia.clear()
    this.sentInlineMediaKeys.clear()

    // Our file offers are only reachable while we are in the room, so leaving
    // ends the seeding. A direct-message room shares the group room's file
    // transfer, so only the group room may do this.
    if (!this.isDirectMessageRoom) {
      try {
        await this.adapters.fileTransfer.rescindAll()
      } catch (error) {
        this.reportError(error, ChatRoomErrorContext.LEAVE)
      }
    }
  }

  // ------------------------------------------------------------- state access

  getMessageLog = (): MessageLog => this.messageLogSnapshot

  getPeers = (): readonly Peer[] => this.peersSnapshot

  getSelf = (): Readonly<SelfState> => this.selfSnapshot

  getConnectionTypes = (): Readonly<Record<string, PeerConnectionType>> =>
    this.connectionTypesSnapshot

  getIsMessageSending = () => this.isMessageSending

  getFileOffers = (): FileOffers => this.fileOffers

  getSelfFileOfferMagnetUri = () => this.selfFileOffer?.magnetURI ?? null

  /**
   * How many entries of the history peers handed over were turned away:
   * malformed, or not signed by the author they name. Changes are announced
   * with {@link ChatRoomEvent.REJECTED_HISTORY_CHANGE}.
   */
  getRejectedHistoryCount = () => this.rejectedHistoryCount

  /**
   * The one place our own offer is recorded, so that every change announces
   * itself. A host's stop-sharing control reads
   * {@link getSelfFileOfferMagnetUri} on this event; writing the field
   * directly would leave it showing a share that no longer exists, or none
   * where one does.
   */
  private setSelfFileOffer = (
    offer: Readonly<FileReference> | null,
    files: readonly FileHandle[] | null
  ) => {
    const magnetURI = offer?.magnetURI ?? null
    const hasChanged = this.getSelfFileOfferMagnetUri() !== magnetURI

    this.selfFileOffer = offer
    this.selfOfferedFiles = files

    if (hasChanged)
      this.emit(ChatRoomEvent.SELF_FILE_OFFER_CHANGE, { magnetURI })
  }

  // ------------------------------------------------------------------ typed events

  on = <T extends ChatRoomEvent>(
    event: T,
    listener: (payload: ChatRoomEventPayloads[T]) => void
  ) => {
    const handler = (e: Event) => {
      listener((e as CustomEvent<ChatRoomEventPayloads[T]>).detail)
    }

    this.addEventListener(event, handler)

    return () => {
      this.removeEventListener(event, handler)
    }
  }

  private emit = <T extends ChatRoomEvent>(
    event: T,
    payload: ChatRoomEventPayloads[T]
  ) => {
    this.dispatchEvent(new CustomEvent(event, { detail: payload }))
  }

  // ------------------------------------------------------------------ commands

  sendMessage = async (text: string) => {
    if (this.isMessageSending || this.hasLeft) return

    this.stopTyping()
    this.setIsMessageSending(true)

    try {
      const unsentMessage: UnsentMessage = await signMessage({
        encryptionService: this.encryptionService,
        privateKey: this.privateKey,
        scope: this.messageScope,
        message: {
          authorId: this.userId,
          text,
          timeSent: this.adapters.clock.now(),
          id: this.adapters.ids.uuid(),
        },
      })

      if (this.hasLeft) return

      this.appendToMessageLog(unsentMessage)

      await this.sendOwnMessage(this.senders?.message, unsentMessage)
      this.markOwnMessageDelivered(unsentMessage.id)
    } catch (error) {
      this.reportError(error, ChatRoomErrorContext.SEND_MESSAGE)
    } finally {
      this.setIsMessageSending(false)
    }
  }

  /**
   * Offers `files` to the room and posts them into the transcript as inline
   * media.
   */
  sendInlineMedia = async (files: readonly FileHandle[]) => {
    if (this.hasLeft) return

    // Hosts pick the inline share with `planInlineMediaShare`, so this only
    // catches one that did not. Receivers refuse such a share anyway; posting
    // it would only leave a message nobody can load.
    if (!isEveryFileInlineMedia(files)) {
      this.reportError(
        new Error('These files cannot be posted as inline media'),
        ChatRoomErrorContext.SEND_INLINE_MEDIA
      )

      return
    }

    this.setIsMessageSending(true)

    try {
      const fileKey = generateFileKey()
      const magnetURI = await this.adapters.fileTransfer.offer(files, fileKey)

      let unsentInlineMedia: UnsentInlineMedia

      try {
        unsentInlineMedia = await signMessage({
          encryptionService: this.encryptionService,
          privateKey: this.privateKey,
          scope: this.messageScope,
          message: {
            authorId: this.userId,
            magnetURI,
            fileKey,
            timeSent: this.adapters.clock.now(),
            id: this.adapters.ids.uuid(),
          },
        })
      } catch (error) {
        // Nothing will ever post the torrent, so nothing would rescind it.
        this.stopSeeding(magnetURI)

        throw error
      }

      // Left while the offer was being made: nothing will post or rescind it.
      if (this.hasLeft) {
        this.stopSeeding(magnetURI)

        return
      }

      this.sentInlineMediaKeys.add(getMagnetKey(magnetURI))
      this.appendToMessageLog(unsentInlineMedia)

      await this.sendOwnMessage(this.senders?.inlineMedia, unsentInlineMedia)
      this.markOwnMessageDelivered(unsentInlineMedia.id)
    } catch (error) {
      this.reportError(error, ChatRoomErrorContext.SEND_INLINE_MEDIA)
    } finally {
      this.setIsMessageSending(false)
    }
  }

  /**
   * Reports local typing activity. Safe and cheap to call on every keystroke:
   * the first call announces typing immediately, and subsequent calls only push
   * back the expiry.
   */
  notifyTyping = () => {
    if (this.hasLeft) return

    if (!this.isTyping) {
      this.isTyping = true
      this.updateSelfSnapshot()
      void this.sendTypingStatus(true)
    }

    this.clearTypingExpiry()

    this.typingExpiryTimer = setTimeout(() => {
      this.stopTyping()
    }, typingStatusExpiry)
  }

  setCustomUsername = async (customUsername: string) => {
    if (this.customUsername === customUsername) return

    this.customUsername = customUsername
    this.updateSelfSnapshot()

    await this.announceSelf()
  }

  /**
   * Applies host-owned state to a peer — media status from the web app's audio,
   * video and screen-share hooks, which the core does not itself observe.
   */
  updatePeer = (peerId: string, updates: PeerStateUpdate) => {
    const existing = findPeer(this.peers, peerId)

    if (!existing) return

    // Compared by value, not by reference: `applyPeerUpdate` always clones the
    // peer it touches, so a reference check can never see a no-op. Most updates
    // are no-ops — every received message clears a typing flag that is usually
    // already clear — and each one would otherwise re-render every subscriber.
    const isUnchanged = Object.entries(updates).every(
      ([key, value]) => existing[key as keyof PeerStateUpdate] === value
    )

    if (isUnchanged) return

    this.setPeers(applyPeerUpdate(this.peers, peerId, updates))
  }

  /**
   * Offers `files` to the room and returns the magnet URI peers can fetch them
   * by — or `undefined` when the room has already been left and there was
   * nothing to offer them to. A caller showing a "stop sharing" control has to
   * tell those apart: `undefined` means no share exists to stop.
   */
  offerFiles = async (
    files: readonly FileHandle[]
  ): Promise<string | undefined> => {
    if (this.hasLeft) return

    const fileKey = generateFileKey()
    const magnetURI = await this.adapters.fileTransfer.offer(files, fileKey)

    // Left while the offer was being made, so `leave()` has already rescinded
    // everything it knew about. Nothing else would ever end this one.
    if (this.hasLeft) {
      this.stopSeeding(magnetURI)

      return
    }

    this.setSelfFileOffer({ magnetURI, fileKey }, files)

    try {
      await this.sendToRecipients(this.senders?.fileOffer, {
        magnetURI,
        fileKey,
        isAllInlineMedia: isEveryFileInlineMedia(files),
      })
    } catch (error) {
      // The torrent exists by now, but nobody was told about it. Left seeding
      // it would still be handed to every future joiner by `greetPeer`, while
      // the caller reports the share as failed and has no stop control left to
      // undo it with.
      this.setSelfFileOffer(null, null)

      this.stopSeeding(magnetURI)

      throw error
    }

    return magnetURI
  }

  rescindFileOffer = async () => {
    const magnetURI = this.getSelfFileOfferMagnetUri()

    if (!magnetURI) return

    // Cleared before anything that can fail: the user asked to stop sharing, so
    // the room stops offering whether or not the announcement gets through.
    // Holding the state until it does would wedge the stop control while the
    // file kept seeding, with nothing left able to rescind it.
    this.setSelfFileOffer(null, null)

    // Two things can fail here, telling the peers and stopping the seed, but
    // they are one action to the user, so only the first failure is reported.
    let failure: unknown = null

    try {
      await this.sendToRecipients(this.senders?.fileOffer, null)
    } catch (error) {
      failure = error
    }

    // An offer of inline media ends like any other. The web app also posts a
    // shared image into the transcript, but through `sendInlineMedia` and so
    // under a key of its own: the torrent that ends here is not the one the
    // transcript shows. Nothing a peer has posted is consulted, or a peer
    // could keep this client seeding a file its user asked to stop sharing.
    if (this.adapters.fileTransfer.isOffering(magnetURI)) {
      try {
        await this.adapters.fileTransfer.rescind(magnetURI)
      } catch (error) {
        failure ??= error
      }
    }

    if (failure !== null) {
      this.reportError(failure, ChatRoomErrorContext.RESCIND_FILE_OFFER)
    }
  }

  /** Refreshes the direct-vs-relay classification for the current peers. */
  refreshConnectionTypes = async () => {
    try {
      const connectionTypes = await this.transport.getPeerConnectionTypes()

      this.connectionTypesSnapshot = { ...connectionTypes }
      this.emit(ChatRoomEvent.CONNECTION_TYPES_CHANGE, { connectionTypes })
    } catch (error) {
      this.reportError(error, ChatRoomErrorContext.REFRESH_CONNECTION_TYPES)
    }
  }

  // ------------------------------------------------------------------ handlers

  private handleMessage = (
    payload: unknown,
    { peerId }: { peerId: string }
  ) => {
    if (!this.isFromRoomPeer(peerId)) return

    const message = parseUnsentMessage(payload)

    if (!message) {
      this.warnMalformed(MalformedFrame.MESSAGE, peerId)

      return
    }

    this.deliverFromPeer(peerId, message)
  }

  private handleInlineMedia = (
    payload: unknown,
    { peerId }: { peerId: string }
  ) => {
    if (!this.isFromRoomPeer(peerId)) return

    const inlineMedia = parseUnsentInlineMedia(payload)

    if (!inlineMedia) {
      this.warnMalformed(MalformedFrame.INLINE_MEDIA, peerId)

      return
    }

    this.deliverFromPeer(peerId, inlineMedia)
  }

  /**
   * Adds a live message to the transcript under the identity of the peer that
   * sent it, once its signature shows that peer wrote it.
   *
   * The `authorId` a message carries is the sender's say-so, so it is never
   * used: a peer could otherwise write into the transcript as anyone. The
   * author is the user id of the sending connection's entry in the peer list,
   * which is what the identity check (see {@link handleMetadata}) vouches
   * for, and the signature is checked against the key that entry was listed
   * with. A message the sender did not sign as itself is dropped: a peer that
   * replays someone else's announcement cannot speak under their name. A
   * message from a peer not in the list yet is held until its metadata
   * arrives, since there is nobody to attribute it to.
   *
   * Checking a signature takes a moment, so each peer's messages are checked
   * one after another and land in the order the peer sent them.
   */
  private deliverFromPeer = (
    peerId: string,
    message: UnsentMessage | UnsentInlineMedia
  ) => {
    const sender = findPeer(this.peers, peerId)

    if (!sender) {
      this.holdMessage(peerId, message)

      return
    }

    // Taken now, with the sender: the key the sender is listed with is the one
    // its messages are checked against and relayed with.
    const publicKeyString = this.identityClaims.get(peerId)?.publicKeyString

    if (publicKeyString === undefined) return

    const previous = this.deliveries.get(peerId) ?? Promise.resolve()
    const delivery = previous
      .then(() =>
        this.verifyAndDeliver(peerId, sender, publicKeyString, message)
      )
      .catch(error => {
        this.reportError(error, ChatRoomErrorContext.RECEIVE_MESSAGE)
      })

    this.deliveries.set(peerId, delivery)

    void delivery.then(() => {
      if (this.deliveries.get(peerId) === delivery) {
        this.deliveries.delete(peerId)
      }
    })
  }

  private verifyAndDeliver = async (
    peerId: string,
    sender: Peer,
    publicKeyString: string,
    message: UnsentMessage | UnsentInlineMedia
  ) => {
    const isSignedBySender = await verifyMessageSignature({
      encryptionService: this.encryptionService,
      publicKey: sender.publicKey,
      scope: this.messageScope,
      message: { ...message, authorId: sender.userId },
    })

    if (this.hasLeft) return

    if (!isSignedBySender) {
      this.adapters.logger.warn(
        `Dropped a message from peer ${peerId} that it did not sign as itself`
      )

      return
    }

    if (message.authorId !== sender.userId) {
      this.adapters.logger.warn(
        `Peer ${peerId} sent a message as another author; attributing it to the sender`
      )
    }

    const verificationState = this.getSenderVerificationState(peerId, sender)

    const received: ReceivedMessage | ReceivedInlineMedia = {
      ...message,
      authorId: sender.userId,
      timeReceived: this.adapters.clock.now(),
      authorVerificationState: verificationState,
    }

    if (verificationState === PeerVerificationState.VERIFYING) {
      this.awaitVerdict(peerId, received)
    }

    this.authorKeys.set(sender.userId, publicKeyString)
    this.appendToMessageLog(received)

    if (!isInlineMedia(received)) {
      this.updatePeer(peerId, { isTypingGroupMessage: false })
    }

    this.emit(ChatRoomEvent.MESSAGE_RECEIVED, { message: received, peerId })
  }

  /**
   * Where the identity check of a message's sender stands now. The sender is
   * as it was listed when the message arrived; if it has since left or
   * announced another identity, it never proved the one it wrote under unless
   * its check had already settled.
   */
  private getSenderVerificationState = (peerId: string, sender: Peer) => {
    const current = findPeer(this.peers, peerId)

    if (current?.userId === sender.userId) return current.verificationState

    return sender.verificationState === PeerVerificationState.VERIFYING
      ? PeerVerificationState.UNVERIFIED
      : sender.verificationState
  }

  private awaitVerdict = (
    peerId: string,
    { id, authorId }: ReceivedMessage | ReceivedInlineMedia
  ) => {
    const awaiting = this.messagesAwaitingVerdict.get(peerId)

    if (awaiting?.authorId === authorId) {
      awaiting.messageIds.add(id)

      return
    }

    this.messagesAwaitingVerdict.set(peerId, {
      authorId,
      messageIds: new Set([id]),
    })
  }

  /**
   * Marks what a peer sent while its identity check was running with the
   * check's verdict: VERIFIED only if the peer went on to prove its identity.
   * A peer that left, or that switched to another identity, before proving
   * the one it wrote under never did, so its messages are UNVERIFIED.
   */
  private settleMessagesAwaitingVerdict = (
    peerId: string,
    verificationState: PeerVerificationState
  ) => {
    const awaiting = this.messagesAwaitingVerdict.get(peerId)

    if (!awaiting) return

    this.messagesAwaitingVerdict.delete(peerId)
    this.setMessageLog(
      settleAuthorVerification(this.messageLog, {
        ...awaiting,
        verificationState,
      })
    )
  }

  private holdMessage = (
    peerId: string,
    message: UnsentMessage | UnsentInlineMedia
  ) => {
    if (this.departedPeerIds.has(peerId)) return

    const held = this.heldMessages.get(peerId) ?? []

    if (held.length >= heldMessageLimit) {
      this.adapters.logger.warn(
        `Discarded a message from peer ${peerId}, which has not announced itself`
      )

      return
    }

    this.heldMessages.set(peerId, [...held, message])
  }

  /** Delivers what a newly listed peer sent before it was known. */
  private releaseHeldMessages = (peerId: string) => {
    const held = this.heldMessages.get(peerId)

    if (!held) return

    this.heldMessages.delete(peerId)

    for (const message of held) this.deliverFromPeer(peerId, message)
  }

  /**
   * Backfills an empty log with the history a peer hands over on arrival.
   *
   * What this establishes, and what it cannot:
   *
   * - The *shape*. The payload arrives as `unknown`, is cut to the most recent
   *   entries the log can hold before any of them is looked at, and each
   *   survivor is rebuilt from validated fields only.
   * - The *sender* is a peer in the list. A transcript from a peer that has
   *   not announced itself is held until it does (see
   *   {@link applyHeldTranscript}), and dropped if it leaves first: otherwise
   *   a peer could write the history this client is shown while appearing in
   *   nobody's peer list.
   * - The *authors*. Every entry must be signed by the key its `authorId`
   *   derives from (see {@link verifyTranscriptEntries}), so the peer handing
   *   history over can neither invent a message nor change, re-date or
   *   re-attribute one. What it can still do is leave messages out, and write
   *   messages of its own, under its own name or a key it made up.
   * - Nothing a transcript says may *act on* this client beyond showing the
   *   history. In particular an entry naming a torrent must not be able to end
   *   a seed: see {@link stopSeedingEvictedMedia}.
   *
   * Entries that are malformed or not signed by their author are counted (see
   * {@link getRejectedHistoryCount}), so the user can be told that a peer
   * tried to put words in someone's mouth.
   */
  private handleTranscript = (
    payload: unknown,
    { peerId }: { peerId: string }
  ) => {
    if (!this.isFromRoomPeer(peerId)) return

    // A transcript only backfills a log that is empty when it arrives; it
    // never overwrites messages this peer already has.
    if (this.hasBackfilled || this.messageLog.length) return

    if (this.transcriptPeerIds.has(peerId)) return

    const parsed = parseTranscript(payload, {
      limit: this.transcriptSizeLimit,
      receivedAt: this.adapters.clock.now(),
    })

    if (!parsed) {
      this.warnMalformed(MalformedFrame.TRANSCRIPT, peerId)

      return
    }

    if (parsed.discardedCount > 0) {
      this.adapters.logger.warn(
        `Discarded ${parsed.discardedCount} entries of the transcript from peer ${peerId}`
      )
    }

    if (!findPeer(this.peers, peerId)) {
      // Neither held for a peer known to have gone, nor beyond one per peer.
      if (!this.departedPeerIds.has(peerId)) {
        this.heldTranscripts.set(peerId, parsed)
      }

      return
    }

    void this.applyBackfill(peerId, parsed)
  }

  /** Applies the transcript a newly listed peer handed over while unlisted. */
  private applyHeldTranscript = (peerId: string) => {
    const held = this.heldTranscripts.get(peerId)

    if (!held) return

    this.heldTranscripts.delete(peerId)

    void this.applyBackfill(peerId, held)
  }

  /**
   * Writes the entries of a listed peer's backfill whose authors signed them
   * into the log, ahead of anything that arrived while they were being
   * checked: the history is older than all of it.
   *
   * An empty backfill, or one with nothing genuine in it, changes nothing, and
   * must not use up the chance of a later peer's.
   */
  private applyBackfill = async (peerId: string, parsed: ParsedTranscript) => {
    this.transcriptPeerIds.add(peerId)

    try {
      const { entries, rejectedCount, authorKeys } =
        await verifyTranscriptEntries({
          encryptionService: this.encryptionService,
          scope: this.messageScope,
          authorKeys: parsed.authorKeys,
          entries: parsed.messageLog,
        })

      if (this.hasLeft) return

      if (rejectedCount > 0) {
        this.adapters.logger.warn(
          `Discarded ${rejectedCount} entries of the transcript from peer ${peerId} that their authors did not sign`
        )
      }

      this.addRejectedHistory(parsed.malformedCount + rejectedCount)

      if (!entries.length || this.hasBackfilled) return

      this.hasBackfilled = true

      for (const [authorId, publicKeyString] of authorKeys) {
        this.authorKeys.set(authorId, publicKeyString)
      }

      const presentIds = new Set(this.messageLog.map(({ id }) => id))

      this.setMessageLog([
        ...entries.filter(({ id }) => !presentIds.has(id)),
        ...this.messageLog,
      ])
    } catch (error) {
      this.reportError(error, ChatRoomErrorContext.RECEIVE_TRANSCRIPT)
    }
  }

  private addRejectedHistory = (count: number) => {
    if (count <= 0) return

    this.rejectedHistoryCount += count
    this.emit(ChatRoomEvent.REJECTED_HISTORY_CHANGE, {
      rejectedHistoryCount: this.rejectedHistoryCount,
    })
  }

  private warnMalformed = (what: MalformedFrame, peerId: string) => {
    const warnedAbout = this.malformedFramesWarnedAbout.get(peerId) ?? new Set()

    if (warnedAbout.has(what)) return

    warnedAbout.add(what)
    this.malformedFramesWarnedAbout.set(peerId, warnedAbout)
    this.adapters.logger.warn(`Ignored a malformed ${what} from peer ${peerId}`)
  }

  /**
   * Folds a peer's announcement into the peer list and, when it claims an
   * identity this client has not yet checked, challenges the peer to prove it.
   *
   * Metadata proves nothing by itself. Anything signed once and broadcast can
   * be replayed by whoever received it, so a peer is only marked VERIFIED by
   * {@link handleIdentityProof}, once it has signed a challenge chosen here for
   * this connection. Until then it is listed as VERIFYING.
   *
   * A peer is always listed under the user id its public key derives (see
   * {@link deriveUserId}), not the one it names. One that names a different
   * id is marked UNVERIFIED at once and never challenged: proving possession
   * of a key says nothing about an id that belongs to another.
   */
  private handleMetadata = async (
    payload: unknown,
    { peerId }: { peerId: string }
  ) => {
    if (!this.isFromRoomPeer(peerId)) return

    const metadata = parseUserMetadata(payload)

    if (!metadata) {
      this.warnMalformed(MalformedFrame.METADATA, peerId)

      return
    }

    const { userId, customUsername, publicKeyString } = metadata

    const knownClaim = this.findRepeatedClaim(peerId, metadata)
    const publicKey =
      knownClaim?.publicKey ??
      (await parsePeerPublicKey(this.encryptionService, publicKeyString))

    if (!publicKey) {
      this.adapters.logger.warn(
        `Could not parse the public key advertised by peer ${peerId}; ignoring its metadata`
      )

      return
    }

    // The peer is listed under the id its key derives, whatever id it named.
    // A peer that names another user's id can then never appear as them: not
    // in the peer list, and not as the author of what it sends.
    const listedUserId =
      knownClaim?.userId ?? (await deriveUserId(publicKeyString))
    const isUserIdBoundToKey = userId === listedUserId

    // Deliberately not `transport.getPeers().includes(peerId)`: that couples
    // correctness to transport timing and drops metadata from a live peer whose
    // connection has not yet surfaced in the transport's peer list.
    if (this.hasLeft || this.departedPeerIds.has(peerId)) return

    // Resolved from the peer this metadata belongs to, found by `peerId`. The
    // incoming `userId` is the *new* identity, so looking the previous name up
    // by it reports a name the user has never seen — `Breezy Bear is now Alice
    // (Breezy Bear)` — whenever a settings import changes the user id.
    const previousPeer = findPeer(this.peers, peerId)

    // Checked after the await above, so that a duplicate greeting that arrived
    // while the key was parsing does not issue a second challenge.
    const isNewClaim =
      previousPeer === null || this.findRepeatedClaim(peerId, metadata) === null

    if (isNewClaim) {
      this.settleMessagesAwaitingVerdict(
        peerId,
        PeerVerificationState.UNVERIFIED
      )
      this.forgetIdentityClaim(peerId)
      this.identityClaims.set(peerId, {
        claimedUserId: userId,
        userId: listedUserId,
        publicKeyString,
        publicKey,
        pendingChallenge: null,
        timeout: null,
      })
    }

    const getVerificationState = (): PeerVerificationState => {
      if (!isNewClaim && previousPeer) return previousPeer.verificationState

      // A peer that named an id other than its own is misrepresenting itself
      // even though it is listed under its own: it is shown as unverified and
      // never challenged, so no proof is accepted for it.
      return isUserIdBoundToKey
        ? PeerVerificationState.VERIFYING
        : PeerVerificationState.UNVERIFIED
    }

    const verificationState = getVerificationState()

    const { peers, addedPeer, rename } = reconcilePeerMetadata(this.peers, {
      peerId,
      userId: listedUserId,
      customUsername,
      publicKey,
      verificationState,
    })

    this.setPeers(peers)
    this.releaseHeldMessages(peerId)
    this.applyHeldTranscript(peerId)

    if (isNewClaim) {
      if (isUserIdBoundToKey) {
        void this.challengePeerIdentity(peerId)
      } else {
        this.adapters.logger.warn(
          `Peer ${peerId} claims a user id that does not belong to its public key; listing it under the key's own`
        )
        this.reportVerification(peerId, verificationState)
      }
    }

    if (addedPeer) {
      // This peer may not know us either — its transport could have connected
      // before our room was listening, so the greeting we sent on its join
      // went nowhere. Greet it now that we have proof it is there.
      void this.greetPeer(peerId)

      // Tell the newcomer whether we are mid-sentence, so its typing indicator
      // starts out correct rather than waiting for our next keystroke.
      await this.sendTypingStatus(this.isTyping, peerId)
    } else if (rename && previousPeer) {
      this.emit(ChatRoomEvent.PEER_RENAME, {
        peerId,
        previousDisplayName: getPeerDisplayName(previousPeer),
        displayName: getDisplayUsername(listedUserId, {
          selfUserId: this.userId,
          selfCustomUsername: this.customUsername,
          peers,
        }),
      })
    }
  }

  /**
   * The claim a peer's metadata repeats, already parsed and judged, or `null`
   * when the metadata claims something new.
   */
  private findRepeatedClaim = (
    peerId: string,
    { userId, publicKeyString }: UserMetadata
  ): PeerIdentityClaim | null => {
    const claim = this.identityClaims.get(peerId)

    if (
      !claim ||
      claim.claimedUserId !== userId ||
      claim.publicKeyString !== publicKeyString
    ) {
      return null
    }

    return claim
  }

  /**
   * Sends `peerId` a fresh challenge for the identity it claims, and gives it
   * {@link identityVerificationTimeout} to answer.
   */
  private challengePeerIdentity = async (peerId: string) => {
    const claim = this.identityClaims.get(peerId)

    if (!claim || !this.senders) return

    const challenge = generateIdentityChallenge()

    claim.pendingChallenge = challenge
    claim.timeout = setTimeout(() => {
      if (this.identityClaims.get(peerId) !== claim) return
      if (claim.pendingChallenge !== challenge) return

      claim.pendingChallenge = null
      claim.timeout = null

      this.adapters.logger.warn(
        `Peer ${peerId} did not answer its identity challenge in time`
      )
      this.settleVerification(peerId, PeerVerificationState.UNVERIFIED)
    }, this.identityVerificationTimeout)

    try {
      await this.senders.identityChallenge({ challenge }, { target: peerId })
    } catch (error) {
      this.reportError(error, ChatRoomErrorContext.CHALLENGE_PEER_IDENTITY)
    }
  }

  /**
   * Proves our identity to a peer that challenged it, by signing its challenge
   * together with the room id, our user id and our own peer id.
   */
  private handleIdentityChallenge = async (
    payload: unknown,
    { peerId }: { peerId: string }
  ) => {
    if (!this.isFromRoomPeer(peerId)) return

    const parsed = parseIdentityChallenge(payload)

    if (!parsed) {
      this.warnMalformed(MalformedFrame.IDENTITY_CHALLENGE, peerId)

      return
    }

    const isAnswering = this.challengesToAnswer.has(peerId)

    this.challengesToAnswer.set(peerId, parsed.challenge)

    // Already answering this peer: the loop below picks this one up next.
    if (isAnswering) return

    for (
      let challenge = this.challengesToAnswer.get(peerId);
      challenge !== undefined && !this.hasLeft;
      challenge = this.takeNewerChallenge(peerId, challenge)
    ) {
      await this.answerIdentityChallenge(peerId, challenge)
    }

    this.challengesToAnswer.delete(peerId)
  }

  /**
   * The challenge that arrived from `peerId` while `answered` was being
   * answered, or `undefined` when there is none.
   */
  private takeNewerChallenge = (peerId: string, answered: string) => {
    const latest = this.challengesToAnswer.get(peerId)

    return latest === answered ? undefined : latest
  }

  private answerIdentityChallenge = async (
    peerId: string,
    challenge: string
  ) => {
    try {
      const identitySignatureBase64 = await signIdentityChallenge({
        encryptionService: this.encryptionService,
        privateKey: this.privateKey,
        statement: {
          roomId: this.roomId,
          userId: this.userId,
          proverPeerId: await this.transport.getSelfId(),
          challenge,
        },
      })

      await this.senders?.identityProof(
        { challenge, identitySignatureBase64 },
        { target: peerId }
      )
    } catch (error) {
      this.reportError(error, ChatRoomErrorContext.ANSWER_IDENTITY_CHALLENGE)
    }
  }

  /**
   * Checks a peer's answer to the challenge this client sent it.
   *
   * The answer is accepted only for the challenge still outstanding for that
   * peer, and only once: a proof for any other challenge — a stale one, one
   * sent to somebody else, or one already used — is discarded. The statement
   * it is checked against is built here, from the identity the peer claimed
   * and the peer id the answer arrived from, never from the answer itself.
   */
  private handleIdentityProof = async (
    payload: unknown,
    { peerId }: { peerId: string }
  ) => {
    if (!this.isFromRoomPeer(peerId)) return

    const proof = parseIdentityProof(payload)

    if (!proof) {
      this.warnMalformed(MalformedFrame.IDENTITY_PROOF, peerId)

      return
    }

    const claim = this.identityClaims.get(peerId)

    if (!claim || claim.pendingChallenge !== proof.challenge) {
      this.adapters.logger.warn(
        `Ignored an identity proof from peer ${peerId} that answers no outstanding challenge`
      )

      return
    }

    // Spent before the await, so the same answer cannot be checked twice.
    claim.pendingChallenge = null
    this.clearIdentityTimeout(claim)

    const verificationState = await verifyIdentityChallenge({
      encryptionService: this.encryptionService,
      publicKey: claim.publicKey,
      identitySignatureBase64: proof.identitySignatureBase64,
      statement: {
        roomId: this.roomId,
        userId: claim.userId,
        proverPeerId: peerId,
        challenge: proof.challenge,
      },
    })

    // The peer may have left, or announced a different identity, while the
    // signature was being checked. Either way this result no longer applies.
    if (this.hasLeft || this.identityClaims.get(peerId) !== claim) return

    this.settleVerification(peerId, verificationState)
  }

  /** Records a verdict on a listed peer, then reports it. */
  private settleVerification = (
    peerId: string,
    verificationState: PeerVerificationState
  ) => {
    if (!findPeer(this.peers, peerId)) return

    this.setPeers(applyPeerUpdate(this.peers, peerId, { verificationState }))
    this.settleMessagesAwaitingVerdict(peerId, verificationState)
    this.reportVerification(peerId, verificationState)
  }

  /** Logs and announces a verdict already in the peer list. */
  private reportVerification = (
    peerId: string,
    verificationState: PeerVerificationState
  ) => {
    if (verificationState === PeerVerificationState.UNVERIFIED) {
      this.adapters.logger.warn(
        'Peer verification failed, marking peer as unverified'
      )
    }

    this.emit(ChatRoomEvent.PEER_VERIFICATION, { peerId, verificationState })
  }

  private clearIdentityTimeout = (claim: PeerIdentityClaim) => {
    if (claim.timeout === null) return

    clearTimeout(claim.timeout)
    claim.timeout = null
  }

  /** Drops a peer's claim, so that any answer still in flight is discarded. */
  private forgetIdentityClaim = (peerId: string) => {
    const claim = this.identityClaims.get(peerId)

    if (!claim) return

    this.clearIdentityTimeout(claim)
    this.identityClaims.delete(peerId)
  }

  private handleTypingStatus = (
    payload: unknown,
    { peerId }: { peerId: string }
  ) => {
    if (!this.isFromRoomPeer(peerId)) return

    const typingStatus = parseTypingStatus(payload)

    if (!typingStatus) {
      this.warnMalformed(MalformedFrame.TYPING_STATUS, peerId)

      return
    }

    const { isTyping } = typingStatus

    this.updatePeer(peerId, {
      isTypingGroupMessage: isTyping && !this.isDirectMessageRoom,
      isTypingDirectMessage: isTyping && this.isDirectMessageRoom,
    })

    this.emit(ChatRoomEvent.TYPING_STATUS_CHANGE, { peerId, isTyping })
  }

  private handleFileOffer = (
    payload: unknown,
    { peerId }: { peerId: string }
  ) => {
    if (!this.isFromRoomPeer(peerId)) return

    // `null` is a withdrawal. Anything else has to be a complete offer, rebuilt
    // from checked fields: one without a usable key could never be downloaded.
    const metadata = payload === null ? null : parseFileOfferMetadata(payload)

    if (payload !== null && !metadata) {
      this.warnMalformed(MalformedFrame.FILE_OFFER, peerId)

      return
    }

    if (metadata) {
      const standing = this.fileOffers[peerId]
      const replaced =
        standing && standing.magnetURI !== metadata.magnetURI ? standing : null

      // A peer that moves on to another file no longer stands behind the one
      // it was offering, so that offer ends as a withdrawal would. Otherwise
      // the old file would be left seeding with no offer on record, and no
      // later withdrawal or departure would name it.
      if (replaced && this.shouldStopSeedingOffer(peerId, replaced)) {
        this.stopSeeding(replaced.magnetURI)
      }

      this.fileOffers = applyFileOffer(this.fileOffers, peerId, metadata)
    } else {
      const withdrawn = this.fileOffers[peerId]

      if (withdrawn && this.shouldStopSeedingOffer(peerId, withdrawn)) {
        this.stopSeeding(withdrawn.magnetURI)
      }

      this.fileOffers = removeFileOffer(this.fileOffers, peerId)
    }

    // `updatePeer` skips no-op updates by reference, so a repeated offer has
    // to reuse the reference the peer already holds, or every greeting that
    // re-sends it would re-render the peer list.
    const current = findPeer(this.peers, peerId)?.offeredFile ?? null
    const isSameOffer =
      metadata !== null &&
      current?.magnetURI === metadata.magnetURI &&
      current.fileKey === metadata.fileKey

    this.updatePeer(peerId, {
      offeredFile: isSameOffer
        ? current
        : metadata && {
            magnetURI: metadata.magnetURI,
            fileKey: metadata.fileKey,
          },
    })
    this.emit(ChatRoomEvent.FILE_OFFER_CHANGE, { peerId, metadata })
  }

  /**
   * Whether a peer's withdrawn or replaced offer, or a departed peer's, means
   * this client should stop seeding it. Decided from this client's own records, not from anything
   * the peer wrote: see {@link shouldRescindOffer}.
   */
  private shouldStopSeedingOffer = (
    peerId: string,
    offer: FileOfferMetadata
  ) => {
    // A direct-message room cannot tell which torrents its peer's offer made
    // this client seed: downloads happen outside the core, and the file
    // transfer it would rescind through is shared with the group room, so a
    // magnet the peer names may well be one this client re-seeds for the group.
    // Stopping on its say-so would hand every DM peer a way to destroy those.
    // Leaving the group room still ends all seeding.
    if (this.isDirectMessageRoom) return false

    return shouldRescindOffer(
      offer,
      this.adapters.fileTransfer.isOffering,
      magnetURI =>
        this.isProtectedFromPeerRescind(magnetURI) ||
        isOfferedByAnotherPeer(this.fileOffers, peerId, magnetURI)
    )
  }

  /**
   * Whether a peer's offer withdrawal or departure must leave this client's
   * torrent alone.
   *
   * Decided from this client's own records, not from the transcript: a peer can
   * post a forged inline-media entry naming someone else's offered magnet, so
   * merely appearing in a transcript does not make a torrent inline media. A
   * legitimate magnet is never both a file offer and inline media because
   * `sendInlineMedia` creates its own key and torrent, so checking whether this
   * client originated the torrent or first downloaded it as inline media
   * separates the two without depending on message order across rooms.
   *
   * Known gap (tracked in #705): the attacker controls when to post, so
   * arriving before receivers download the offer is the normal case for a
   * deliberate attack rather than a rare race — Mallory can post a forged
   * inline-media entry the moment Alice's offer is broadcast, causing
   * receivers' transcripts to fetch it as `INLINE_MEDIA` before anyone clicks
   * download on the offer, keeping it seeded until the entry scrolls out.
   */
  private isProtectedFromPeerRescind = (magnetURI: string) =>
    this.adapters.fileTransfer.isOriginated(magnetURI) ||
    this.adapters.fileTransfer.getDownloadOrigin(magnetURI) ===
      DownloadOrigin.INLINE_MEDIA

  private handlePeerJoin = (peerId: string) => {
    this.departedPeerIds.delete(peerId)

    if (
      !this.isDirectMessageRoom &&
      !this.isRecipient(peerId) &&
      !this.messagesForUnlistedPeers.has(peerId)
    ) {
      this.messagesForUnlistedPeers.set(peerId, {
        historyIds: new Set(this.messageLog.map(({ id }) => id)),
        queued: [],
      })
    }

    this.emit(ChatRoomEvent.PEER_JOIN, { peerId })

    void this.greetPeer(peerId)
  }

  /**
   * Introduces this peer to `peerId` and hands over whatever it is owed on
   * arrival: our identity, the room's history, and any file we are offering.
   *
   * Called both when the transport reports a join and when a peer we did not
   * know announces itself. Either trigger alone is insufficient: a peer's
   * transport can connect — firing the other side's join handler — before its
   * own room is listening, so the greeting it was sent is lost. Running this
   * from both makes the exchange independent of who was ready first.
   *
   * It settles rather than looping: a greeting only provokes a greeting back
   * when the recipient did not already know the sender.
   *
   * Only the introduction goes to a peer that has not announced itself. The
   * history and the file offer wait until it is a recipient (see
   * {@link isRecipient}), which in a group room means listed. The trigger that
   * lists a peer runs this again, so whichever of the two comes second finds
   * the peer listed and hands them over, followed by the messages we sent
   * while it was connected but not listed (see {@link sendOwnMessage}).
   */
  private greetPeer = async (peerId: string) => {
    const isOwedRoomContent = this.isRecipient(peerId)
    // A peer listed after it connected is handed the history as it stood when
    // it connected, as it was before it had to be listed first. What was said
    // since reaches it live from whoever said it, and would otherwise arrive
    // twice.
    const historyIds = this.messagesForUnlistedPeers.get(peerId)?.historyIds

    try {
      // Sent concurrently, so that exporting our public key for the first time
      // does not delay the newcomer's transcript.
      await Promise.all([
        this.announceSelf(peerId),

        // Public rooms backfill history for newcomers. Private rooms do not:
        // joining with the password should not hand over what was said before.
        // Neither do direct-message rooms, whose history belongs to the two
        // people in it and is already on both sides.
        this.isPrivate || this.isDirectMessageRoom || !isOwedRoomContent
          ? Promise.resolve()
          : this.sendTranscript(peerId, historyIds),

        this.selfFileOffer && isOwedRoomContent
          ? this.senders?.fileOffer(
              {
                magnetURI: this.selfFileOffer.magnetURI,
                fileKey: this.selfFileOffer.fileKey,
                isAllInlineMedia: isEveryFileInlineMedia(this.selfOfferedFiles),
              },
              { target: peerId }
            )
          : Promise.resolve(),
      ])

      if (isOwedRoomContent) await this.handOverQueuedMessages(peerId)
    } catch (error) {
      this.reportError(error, ChatRoomErrorContext.GREET_PEER)
    }
  }

  /**
   * Hands `peerId` the history, as it stood when the peer connected if it has
   * been waiting to be listed since (`historyIds`), with the public key of
   * each author so the peer can check every signature itself. An entry whose
   * author's key this client does not hold could not be checked, and is left
   * out.
   */
  private sendTranscript = async (
    peerId: string,
    historyIds: ReadonlySet<string> | undefined
  ) => {
    const history = this.messageLog
      .filter(isMessageReceived)
      .filter(({ id }) => historyIds?.has(id) ?? true)

    const ownKey = history.some(({ authorId }) => authorId === this.userId)
      ? await this.getPublicKeyString()
      : null

    const authorKeys = new Set<string>()
    const entries: MessageTranscript['entries'] = []

    for (const entry of history) {
      const key =
        entry.authorId === this.userId
          ? ownKey
          : this.authorKeys.get(entry.authorId)

      if (!key) continue

      authorKeys.add(key)
      entries.push(toWireEntry(entry))
    }

    await this.senders?.transcript(
      { authorKeys: [...authorKeys], entries },
      { target: peerId }
    )
  }

  /**
   * Sends a newly listed peer the messages kept for it while it was not, in
   * order, then sends it everything else directly. What we send while this
   * runs joins the end of the queue, so nothing overtakes the older messages.
   */
  private handOverQueuedMessages = async (peerId: string) => {
    const owed = this.messagesForUnlistedPeers.get(peerId)

    if (!owed || this.peersBeingHandedOver.has(peerId)) return

    const { queued } = owed

    this.peersBeingHandedOver.add(peerId)

    try {
      for (
        let message = queued.shift();
        message && this.isRecipient(peerId);
        message = queued.shift()
      ) {
        await (isInlineMedia(message)
          ? this.senders?.inlineMedia(message, { target: peerId })
          : this.senders?.message(message, { target: peerId }))
      }
    } finally {
      this.peersBeingHandedOver.delete(peerId)

      if (this.messagesForUnlistedPeers.get(peerId) === owed) {
        this.messagesForUnlistedPeers.delete(peerId)
      }
    }
  }

  private handlePeerLeave = (peerId: string) => {
    this.departedPeerIds.add(peerId)
    this.forgetIdentityClaim(peerId)
    this.heldMessages.delete(peerId)
    this.messagesForUnlistedPeers.delete(peerId)
    this.peersBeingHandedOver.delete(peerId)
    this.malformedFramesWarnedAbout.delete(peerId)

    // A sender that leaves before announcing itself never said who it was, so
    // what it handed over is never shown.
    this.heldTranscripts.delete(peerId)
    this.settleMessagesAwaitingVerdict(peerId, PeerVerificationState.UNVERIFIED)

    const peer = findPeer(this.peers, peerId)
    const offer = this.fileOffers[peerId]

    if (offer && this.shouldStopSeedingOffer(peerId, offer)) {
      this.stopSeeding(offer.magnetURI)
    }

    // Announced like any other change to the offer snapshot: subscribers re-read
    // it on this event and nothing else, so dropping the offer silently would
    // leave them holding a departed peer's.
    if (offer) {
      this.fileOffers = removeFileOffer(this.fileOffers, peerId)
      this.emit(ChatRoomEvent.FILE_OFFER_CHANGE, { peerId, metadata: null })
    }

    if (peer) this.setPeers(removePeer(this.peers, peerId))

    this.emit(ChatRoomEvent.PEER_LEAVE, { peerId, peer })
  }

  /**
   * Tells this room that `peerId` is gone.
   *
   * A direct-message room cannot learn this from the transport: there is one
   * peer-leave slot per {@link PeerHookType} and the group room holds it, so
   * registering a second handler would clobber the first. {@link
   * ChatRoomRegistry} forwards the group room's departures instead. Without it
   * a conversation keeps its correspondent indefinitely, typing status and all.
   */
  notifyPeerLeft = (peerId: string) => {
    this.handlePeerLeave(peerId)
  }

  /**
   * Tells this room that `peerId` is back — the mirror of {@link
   * notifyPeerLeft}, forwarded by {@link ChatRoomRegistry} for the same reason.
   *
   * It has to exist because {@link notifyPeerLeft} is a one-way door otherwise:
   * a departure is remembered so that metadata still in flight cannot
   * resurrect a peer that has gone, and only a join clears that. A
   * direct-message room never hears a join from the transport, so without this
   * a correspondent whose connection blips returns under the same peer id and
   * has their metadata discarded for the rest of the session — the conversation
   * keeps working but loses its peer, and with it the typing indicator.
   */
  notifyPeerJoined = (peerId: string) => {
    this.handlePeerJoin(peerId)
  }

  // ------------------------------------------------------------------ internals

  /**
   * Announces who we claim to be. It carries no proof: every peer that hears
   * it challenges us, and {@link handleIdentityChallenge} answers.
   */
  private announceSelf = async (targetPeerId?: string) => {
    if (!this.senders) return

    try {
      const publicKeyString = await this.getPublicKeyString()

      await this.senders?.metadata(
        {
          userId: this.userId,
          customUsername: this.customUsername,
          publicKeyString,
        },
        targetPeerId ? { target: targetPeerId } : this.sendOptions()
      )
    } catch (error) {
      this.reportError(error, ChatRoomErrorContext.ANNOUNCE_SELF)
    }
  }

  /**
   * Our own public key as sent on the wire, exported once. A failed export is
   * not cached: the next call tries again.
   */
  private getPublicKeyString = async () => {
    this.publicKeyString ??= this.encryptionService.stringifyCryptoKey(
      this.publicKey
    )

    try {
      return await this.publicKeyString
    } catch (error) {
      this.publicKeyString = null

      throw error
    }
  }

  /** What every message this room sends or receives is signed for. */
  private get messageScope(): MessageScope {
    return { roomId: this.roomId, namespace: this.namespace }
  }

  private sendTypingStatus = async (
    isTyping: boolean,
    targetPeerId?: string
  ) => {
    try {
      if (targetPeerId) {
        await this.senders?.typingStatus({ isTyping }, { target: targetPeerId })
      } else {
        await this.sendToRecipients(this.senders?.typingStatus, { isTyping })
      }
    } catch (error) {
      this.reportError(error, ChatRoomErrorContext.SEND_TYPING_STATUS)
    }
  }

  private stopTyping = () => {
    this.clearTypingExpiry()

    if (!this.isTyping) return

    this.isTyping = false
    this.updateSelfSnapshot()
    void this.sendTypingStatus(false)
  }

  private clearTypingExpiry = () => {
    if (this.typingExpiryTimer === null) return

    clearTimeout(this.typingExpiryTimer)
    this.typingExpiryTimer = null
  }

  /**
   * Whether an incoming action belongs to this room.
   *
   * Every room on a transport shares that transport's actions, and a
   * direct-message room shares the `dm` namespace with every *other*
   * direct-message room the host has open — so each one has to recognise its
   * own correspondent. Without this, one conversation's transcript, metadata,
   * typing status or file offer lands in another's.
   */
  private isFromRoomPeer = (peerId: string) =>
    !this.isDirectMessageRoom || peerId === this.targetPeerId

  /**
   * Scopes our announcement to one peer in a direct-message room, or
   * broadcasts it. Nothing else is broadcast: a peer has to hear who we are
   * before it can announce itself back and be listed, but everything else
   * goes only to {@link getRecipients}.
   */
  private sendOptions = () =>
    this.targetPeerId ? { target: this.targetPeerId } : undefined

  /**
   * The peers this room sends its content to: the one correspondent of a
   * direct-message room, or else every peer in the peer list.
   *
   * Never every peer on the transport. A peer is listed only once it has
   * announced itself, so one that never does would otherwise read the room's
   * messages and file offers while appearing in nobody's peer list. A listed
   * peer that failed the identity check is still a recipient: the list, with
   * its verification badge, is what the user sees as the room.
   */
  private getRecipients = (): string[] => {
    if (this.isDirectMessageRoom) {
      return this.targetPeerId === null ? [] : [this.targetPeerId]
    }

    return this.peers.map(({ peerId }) => peerId)
  }

  private isRecipient = (peerId: string) =>
    this.getRecipients().includes(peerId)

  /**
   * Sends `data` to each of {@link getRecipients}, one peer at a time: a send
   * addressed to a list of peers fails as a whole when any of them has left
   * (see `SendOptions`), and would then miss the peers still here.
   */
  private sendToRecipients = async <T extends DataPayload>(
    send: ActionSender<T> | undefined,
    data: T,
    recipients: readonly string[] = this.getRecipients()
  ) => {
    if (!send) return

    await Promise.all(recipients.map(peerId => send(data, { target: peerId })))
  }

  /**
   * Sends one of our own messages to the room.
   *
   * A peer that is connected but not listed yet is kept a copy instead, to be
   * handed over once it is listed (see {@link greetPeer}). It is usually an
   * honest peer whose announcement has not landed yet, and it used to be sent
   * the message straight away and hold it until we were listed: this keeps it
   * from missing what was said in that gap. As that receiver held, each peer
   * is kept at most the first {@link heldMessageLimit}, so a peer that never
   * announces itself costs no more than that, and is never sent any of them.
   */
  private sendOwnMessage = async <T extends UnsentMessage | UnsentInlineMedia>(
    send: ActionSender<T> | undefined,
    message: T
  ) => {
    for (const [peerId, { queued }] of this.messagesForUnlistedPeers) {
      // Only while it is unlisted: once listed, the queue is being handed
      // over, and what is added to it is owed in full.
      if (queued.length >= heldMessageLimit && !this.isRecipient(peerId)) {
        this.adapters.logger.warn(
          `Kept no more messages for peer ${peerId}, which has not announced itself`
        )

        continue
      }

      queued.push(message)
    }

    await this.sendToRecipients(
      send,
      message,
      this.getRecipients().filter(
        peerId => !this.messagesForUnlistedPeers.has(peerId)
      )
    )
  }

  private appendToMessageLog = (message: Message | InlineMedia) => {
    this.setMessageLog([...this.messageLog, message])
  }

  /** Stamps one of our own messages as delivered once the sends resolve. */
  private markOwnMessageDelivered = (id: string) => {
    this.setMessageLog(
      this.messageLog.map(message =>
        message.id === id && !isMessageReceived(message)
          ? { ...message, timeReceived: this.adapters.clock.now() }
          : message
      )
    )
  }

  private setMessageLog = (messages: MessageLog) => {
    const { messageLog, evicted } = applyTranscriptLimit(
      messages,
      this.transcriptSizeLimit
    )

    // Released before eviction is judged, so that the adapter's record then
    // says whether any *other* room still shows an evicted magnet.
    this.syncTrackedInlineMedia(messageLog)
    this.stopSeedingEvictedMedia(evicted, messageLog)

    this.messageLog = messageLog
    this.messageLogSnapshot = messageLog
    this.emit(ChatRoomEvent.MESSAGE_LOG_CHANGE, { messageLog })
  }

  /**
   * Brings the adapter's shared record in line with the inline media this
   * room's transcript now shows: tracks each magnet that has just appeared and
   * releases each one that has just left, once per room either way.
   *
   * The record is shared by every room on the file transfer, so it has to
   * count rooms rather than hold a flag. Otherwise a direct-message room whose
   * transcript lost a magnet would erase it from the record while the group
   * room still shows it, and eviction in another room could stop seeding media
   * still visible here (see {@link stopSeedingEvictedMedia}).
   */
  private syncTrackedInlineMedia = (messageLog: MessageLog) => {
    const shown = new Map<string, string>()

    for (const magnetURI of getInlineMediaUris(messageLog)) {
      const key = getMagnetKey(magnetURI)

      if (!shown.has(key)) shown.set(key, magnetURI)
    }

    for (const [key, magnetURI] of this.trackedInlineMedia) {
      if (shown.has(key)) continue

      this.trackedInlineMedia.delete(key)
      this.adapters.fileTransfer.untrackInlineMedia(magnetURI)
    }

    // A room that has been left must not take a claim it will never release.
    if (this.hasLeft) return

    for (const [key, magnetURI] of shown) {
      if (this.trackedInlineMedia.has(key)) continue

      this.trackedInlineMedia.set(key, magnetURI)
      this.adapters.fileTransfer.trackInlineMedia(magnetURI)
    }
  }

  /**
   * Lets go of the inline media that has scrolled out of the transcript, which
   * is unreachable now, rather than holding its torrent open forever.
   *
   * An entry is a claim about a torrent, not proof this client has anything to
   * do with it: a peer's transcript can name any magnet it has seen, including
   * one for a file this client is offering. So an entry going away ends the
   * seed only when nothing else stands behind it — no entry still in this or
   * any other room's transcript, no offer of our own, no present peer offering
   * it — and when the torrent is this room's to stop at all: see
   * {@link mayStopSeedingOnEviction}. That is the rule
   * {@link shouldStopSeedingOffer} applies to a withdrawn offer, for the same
   * reason: a magnet is a bearer identifier anyone can write.
   *
   * Runs after {@link syncTrackedInlineMedia} has released the evicted
   * magnets, so the adapter's record speaks only for the other rooms.
   */
  private stopSeedingEvictedMedia = (
    evicted: MessageLog,
    remaining: MessageLog
  ) => {
    // Distinct by canonical torrent key, so a magnet evicted twice in one batch
    // (even under alternate URI spellings) is let go of once. Checked first, as
    // nearly every call evicts nothing.
    const evictedByKey = new Map<string, string>()

    for (const uri of getInlineMediaUris(evicted)) {
      const key = getMagnetKey(uri)

      if (!evictedByKey.has(key)) evictedByKey.set(key, uri)
    }

    if (!evictedByKey.size) return

    const stillShown = new Set(getInlineMediaUris(remaining).map(getMagnetKey))

    for (const [key, magnetURI] of evictedByKey) {
      if (stillShown.has(key)) continue

      // Another room's transcript still shows it.
      if (this.adapters.fileTransfer.isInlineMedia(magnetURI)) continue

      if (this.isStillOffered(magnetURI)) continue

      if (!this.mayStopSeedingOnEviction(magnetURI)) continue

      if (this.adapters.fileTransfer.isOffering(magnetURI)) {
        this.stopSeeding(magnetURI)
      }
    }
  }

  /**
   * Whether an evicted magnet is this room's to stop seeding.
   *
   * Media this room sent itself always is: nothing but its own transcript
   * entry stood behind it. Beyond that, the file transfer is shared with every
   * other room, and this room can only see its own offers:
   *
   * - A torrent this client started (`isOriginated`) belongs to whichever room
   *   offered it — possibly one whose offer this room cannot see, such as the
   *   group share a direct-message peer names to end it. It is stopped by its
   *   own room's rescind, or by leaving.
   * - A direct-message room does not stop anything else either. A torrent it
   *   did not start may be one this client re-seeds for the group room, which
   *   it cannot see the offers of, so a DM peer naming that magnet in one entry
   *   and pushing it out with more would end the group's seed. Leaving the group
   *   room still ends all seeding, as {@link shouldStopSeedingOffer} relies on.
   * - Beyond media this room sent itself, eviction only stops torrents this
   *   client downloaded as inline media, so evicting a forged inline-media entry
   *   cannot stop a torrent that entered through a file offer.
   */
  private mayStopSeedingOnEviction = (magnetURI: string) => {
    if (this.sentInlineMediaKeys.has(getMagnetKey(magnetURI))) return true

    if (this.isDirectMessageRoom) return false

    return (
      !this.adapters.fileTransfer.isOriginated(magnetURI) &&
      this.adapters.fileTransfer.getDownloadOrigin(magnetURI) ===
        DownloadOrigin.INLINE_MEDIA
    )
  }

  /** Whether this client or a present peer has an offer standing for a magnet. */
  private isStillOffered = (magnetURI: string) => {
    const selfMagnet = this.getSelfFileOfferMagnetUri()

    return (
      (selfMagnet !== null && isSameMagnetUri(selfMagnet, magnetURI)) ||
      Object.values(this.fileOffers).some(offer =>
        isSameMagnetUri(offer.magnetURI, magnetURI)
      )
    )
  }

  private setPeers = (peers: Peer[]) => {
    this.peers = peers
    this.peersSnapshot = peers
    this.emit(ChatRoomEvent.PEER_LIST_CHANGE, { peers })
  }

  private setIsMessageSending = (isMessageSending: boolean) => {
    if (this.isMessageSending === isMessageSending) return

    this.isMessageSending = isMessageSending
    this.emit(ChatRoomEvent.SENDING_STATE_CHANGE, { isMessageSending })
  }

  private updateSelfSnapshot = () => {
    this.selfSnapshot = {
      userId: this.userId,
      customUsername: this.customUsername,
      isTyping: this.isTyping,
    }
  }

  /**
   * Stops seeding a file, reporting a failure rather than letting it escape.
   *
   * None of the callers have anything left to do with the outcome — the offer
   * or the transcript entry that advertised the file is already gone — but an
   * unhandled rejection is a console warning in a browser and, by default, the
   * end of the process in the Node host this core is built for.
   */
  private stopSeeding = (magnetURI: string) => {
    this.sentInlineMediaKeys.delete(getMagnetKey(magnetURI))

    void this.adapters.fileTransfer
      .rescind(magnetURI)
      .catch(error =>
        this.reportError(error, ChatRoomErrorContext.STOP_SEEDING)
      )
  }

  private reportError = (error: unknown, context: ChatRoomErrorContext) => {
    const wrapped = error instanceof Error ? error : new Error(String(error))

    this.adapters.logger.error(`ChatRoom.${context}`, wrapped)
    this.emit(ChatRoomEvent.ERROR, { error: wrapped, context })
  }
}
