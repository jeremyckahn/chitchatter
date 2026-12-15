import { deriveUserId, parsePeerPublicKey } from 'core/chat/identity'
import { EncryptionService } from 'core/crypto/Encryption'
import { UnsentInlineMedia, UnsentMessage } from 'core/models/chat'
import { ActionNamespace } from 'core/transport/types'

/**
 * Separates message signatures from anything else an identity key signs, such
 * as the identity proof (`chitchatter-identity-proof-v2`).
 */
const messageSignatureDomain = 'chitchatter-message-v1'

/**
 * What a signature covers, so that a signed text message can never be read as
 * inline media, nor the other way round.
 */
export enum SignedContentKind {
  TEXT = 'text',
  INLINE_MEDIA = 'inlineMedia',
}

/**
 * Where a message was said. Both parts are signed, so a message cannot be
 * replayed into another room, nor out of a direct-message conversation into
 * the group room it shares a room id with.
 */
export interface MessageScope {
  roomId: string
  namespace: ActionNamespace
}

/** A message as its author writes it, before signing. */
export type UnsignedMessage = Omit<UnsentMessage, 'signature'>

/** Inline media as its author writes it, before signing. */
export type UnsignedInlineMedia = Omit<UnsentInlineMedia, 'signature'>

export type UnsignedEntry = UnsignedMessage | UnsignedInlineMedia

export type SignedEntry = UnsentMessage | UnsentInlineMedia

const getSignedContent = (
  message: UnsignedEntry
): [SignedContentKind, ...string[]] =>
  'magnetURI' in message
    ? [SignedContentKind.INLINE_MEDIA, message.magnetURI, message.fileKey]
    : [SignedContentKind.TEXT, message.text]

/**
 * The plaintext an author signs for a message, and a receiver rebuilds to
 * check it.
 *
 * It names the message (`id`), its author, when it was written and what it
 * says, so none of them can be changed without the signature failing: a peer
 * relaying the message can neither re-date it, nor give it to someone else,
 * nor change a word of it.
 *
 * Built only from the fields it is given, never from a signature or anything
 * else on the message, and serialized as a JSON array so that no choice of
 * text can make two different statements produce the same bytes.
 */
export const getMessageSignatureStatement = (
  { roomId, namespace }: MessageScope,
  message: UnsignedEntry
): string =>
  JSON.stringify([
    messageSignatureDomain,
    roomId,
    namespace,
    message.id,
    message.authorId,
    message.timeSent,
    ...getSignedContent(message),
  ])

/** Signs `message` with its author's private key. */
export const signMessage = async <T extends UnsignedEntry>({
  encryptionService,
  privateKey,
  scope,
  message,
}: {
  encryptionService: EncryptionService
  privateKey: CryptoKey
  scope: MessageScope
  message: T
}): Promise<T & { signature: string }> => {
  const signature = await encryptionService.signString(
    privateKey,
    getMessageSignatureStatement(scope, message)
  )

  return {
    ...message,
    signature: EncryptionService.arrayBufferToBase64(signature),
  }
}

/**
 * Whether `message` carries a valid signature by the holder of `publicKey`.
 *
 * It says nothing about whether that key belongs to the author the message
 * names: the caller picks the key, from the author id (see
 * {@link verifyTranscriptEntries}) or from the peer the message came from.
 * A malformed signature is a failure, not an error.
 */
export const verifyMessageSignature = async ({
  encryptionService,
  publicKey,
  scope,
  message,
}: {
  encryptionService: EncryptionService
  publicKey: CryptoKey
  scope: MessageScope
  message: SignedEntry
}): Promise<boolean> => {
  try {
    return await encryptionService.verifySignature(
      publicKey,
      EncryptionService.base64ToArrayBuffer(message.signature),
      getMessageSignatureStatement(scope, message)
    )
  } catch {
    return false
  }
}

export interface VerifiedTranscript<T extends SignedEntry> {
  /** The entries whose author signed them, in the order they were given. */
  entries: T[]
  /** How many entries were turned away. */
  rejectedCount: number
  /**
   * The public key of each author of an accepted entry, keyed by the user id
   * it derives, as received: what this client relays them with in turn.
   */
  authorKeys: ReadonlyMap<string, string>
}

/**
 * Keeps the transcript entries whose author really wrote them.
 *
 * Entries are relayed by a peer that cannot vouch for anyone but itself, so
 * each one has to prove its own author. A user id is the hash of its owner's
 * public key (see {@link deriveUserId}), so the keys a transcript carries are
 * matched to authors by deriving each key's id, never by any label the sender
 * put on them. An entry is kept only when a key that derives its `authorId`
 * verifies its signature. The author need not be in the room, or ever have
 * been seen: the proof travels with the message.
 */
export const verifyTranscriptEntries = async <T extends SignedEntry>({
  encryptionService,
  scope,
  authorKeys,
  entries,
}: {
  encryptionService: EncryptionService
  scope: MessageScope
  authorKeys: readonly string[]
  entries: readonly T[]
}): Promise<VerifiedTranscript<T>> => {
  const keysByAuthor = new Map<
    string,
    { publicKeyString: string; publicKey: CryptoKey }
  >()

  await Promise.all(
    authorKeys.map(async publicKeyString => {
      const publicKey = await parsePeerPublicKey(
        encryptionService,
        publicKeyString
      )

      if (!publicKey) return

      keysByAuthor.set(await deriveUserId(publicKeyString), {
        publicKeyString,
        publicKey,
      })
    })
  )

  const verdicts = await Promise.all(
    entries.map(async entry => {
      const author = keysByAuthor.get(entry.authorId)

      return (
        author !== undefined &&
        (await verifyMessageSignature({
          encryptionService,
          publicKey: author.publicKey,
          scope,
          message: entry,
        }))
      )
    })
  )

  const verified = entries.filter((_entry, index) => verdicts[index] === true)
  const verifiedAuthorKeys = new Map<string, string>()

  for (const { authorId } of verified) {
    const author = keysByAuthor.get(authorId)

    if (author) verifiedAuthorKeys.set(authorId, author.publicKeyString)
  }

  return {
    entries: verified,
    rejectedCount: entries.length - verified.length,
    authorKeys: verifiedAuthorKeys,
  }
}
