import { messageCharacterSizeLimit } from 'core/config/messaging'
import { isIdentityChallenge } from 'core/chat/identity'
import { isSafeMagnetUri } from 'core/chat/magnetUri'
import {
  IdentityChallenge,
  IdentityProof,
  UserMetadata,
} from 'core/chat/protocol'
import {
  FileOfferMetadata,
  isFileKey,
  ReceivedInlineMedia,
  ReceivedMessage,
  TypingStatus,
  UnsentInlineMedia,
  UnsentMessage,
} from 'core/models/chat'

/**
 * Narrowing of what peers send into the shapes the rest of the core trusts.
 *
 * A peer is a stranger with a keyboard: every frame it sends arrives as
 * `unknown`, and nothing downstream may see a field this module did not check.
 * Each parser therefore builds a *new* object out of the fields it validated
 * instead of passing the received one on, which is what stops an extra field
 * (a smuggled `magnetURI` turns a text message into a download) coming along.
 *
 * What this cannot do is say whether a well-formed message is *true*: that a
 * message is signed is checked here, but not that the signature is valid,
 * which takes the author's key and real cryptography. That happens next, in
 * `ChatRoom.deliverFromPeer` for a live message and in
 * `verifyTranscriptEntries` for a transcript, and nothing is shown before it.
 */

/** User ids and message ids are UUIDs; this leaves room without inviting abuse. */
export const identifierMaxLength = 256

/** The most milliseconds from the epoch a `Date`, and so a timestamp, can hold. */
const maxTimestampMagnitude = 8.64e15

type UnknownRecord = Readonly<Record<string, unknown>>

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isIdentifier = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= identifierMaxLength

/**
 * A timestamp the renderer can format. `Intl.DateTimeFormat` throws a
 * `RangeError` for anything outside the `Date` range and for `NaN`, which would
 * blank the transcript of everyone who received it.
 */
const isTimestamp = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  Math.abs(value) <= maxTimestampMagnitude

/**
 * Generous bounds for the key material a peer sends: an SPKI RSA-4096 public
 * key is about 740 base64 characters and its signature about 690.
 */
const publicKeyMaxLength = 4_096
const signatureMaxLength = 2_048

/**
 * Longer names are cut rather than rejected: a peer whose name is too long is
 * still a peer, and dropping its metadata would hide it from the room.
 */
export const customUsernameMaxLength = 256

const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/

const isBase64 = (value: unknown, maxLength: number): value is string =>
  typeof value === 'string' &&
  value.length <= maxLength &&
  base64Pattern.test(value)

const isMessageText = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= messageCharacterSizeLimit

type Envelope = Pick<
  UnsentMessage,
  'id' | 'timeSent' | 'authorId' | 'signature'
>

const parseEnvelope = (record: UnknownRecord): Envelope | null => {
  const { id, timeSent, authorId, signature } = record

  if (
    !isIdentifier(id) ||
    !isIdentifier(authorId) ||
    !isTimestamp(timeSent) ||
    !isBase64(signature, signatureMaxLength)
  ) {
    return null
  }

  return { id, timeSent, authorId, signature }
}

/** A text message, or `null` if `value` is not exactly one. */
export const parseUnsentMessage = (value: unknown): UnsentMessage | null => {
  if (!isRecord(value)) return null

  const envelope = parseEnvelope(value)
  const { text } = value

  if (!envelope || !isMessageText(text)) return null

  return { ...envelope, text }
}

/** An inline-media message, or `null` if `value` is not exactly one. */
export const parseUnsentInlineMedia = (
  value: unknown
): UnsentInlineMedia | null => {
  if (!isRecord(value)) return null

  const envelope = parseEnvelope(value)
  const { magnetURI, fileKey } = value

  // Without its key the media could never be decrypted. Older peers send
  // none, because files used to be encrypted with the room id.
  if (!envelope || !isSafeMagnetUri(magnetURI) || !isFileKey(fileKey)) {
    return null
  }

  return { ...envelope, magnetURI, fileKey }
}

/**
 * A file offer, or `null` if `value` is not exactly one. A withdrawal is sent
 * as `null` and never reaches this; see `ChatRoom.handleFileOffer`.
 */
export const parseFileOfferMetadata = (
  value: unknown
): FileOfferMetadata | null => {
  if (!isRecord(value)) return null

  const { magnetURI, fileKey, isAllInlineMedia } = value

  if (
    !isSafeMagnetUri(magnetURI) ||
    !isFileKey(fileKey) ||
    typeof isAllInlineMedia !== 'boolean'
  ) {
    return null
  }

  return { magnetURI, fileKey, isAllInlineMedia }
}

/**
 * A typing status, or `null` if `value` is not exactly one. Anything but a
 * boolean would leak into the peer list and the `TYPING_STATUS_CHANGE` event,
 * both of which promise one: a `0` there renders as a literal "0".
 */
export const parseTypingStatus = (value: unknown): TypingStatus | null => {
  if (!isRecord(value)) return null

  const { isTyping } = value

  if (typeof isTyping !== 'boolean') return null

  return { isTyping }
}

/**
 * One transcript entry. The wire has no tag saying which kind it is, so the
 * fields decide, as they do for `isInlineMedia`: an entry that is both a text
 * message and a media message is ambiguous, and an honest peer never sends one.
 */
const parseTranscriptEntry = (
  value: unknown,
  receivedAt: number
): ReceivedMessage | ReceivedInlineMedia | null => {
  if (!isRecord(value)) return null

  const hasMagnet = 'magnetURI' in value
  const hasText = 'text' in value

  if (hasMagnet === hasText) return null

  const parsed = hasMagnet
    ? parseUnsentInlineMedia(value)
    : parseUnsentMessage(value)

  // Stamped here rather than carried over: `timeReceived` is when *this* client
  // got the entry, which is not something a sender can know. Every entry of a
  // transcript is relayed, whatever author it names: what vouches for it is
  // its author's signature, not the peer handing it over.
  return parsed && { ...parsed, timeReceived: receivedAt, isRelayed: true }
}

export interface ParsedTranscript {
  /**
   * The well-formed entries, oldest first, at most `limit` of them. Their
   * signatures have yet to be checked: see `verifyTranscriptEntries`.
   */
  messageLog: Array<ReceivedMessage | ReceivedInlineMedia>
  /** The well-formed public keys of the entries' authors, each once. */
  authorKeys: string[]
  /** How many entries were discarded: invalid, duplicate or beyond the limit. */
  discardedCount: number
  /**
   * How many of the entries within the limit were discarded as invalid or
   * duplicate: what an honest peer never sends, unlike entries beyond a limit
   * that may be smaller than its own.
   */
  malformedCount: number
}

/**
 * Narrows a received transcript to at most the `limit` most recent entries that
 * are well formed and unique by id, and as many well-formed author keys, or
 * `null` if it is not a transcript at all.
 *
 * The cut happens before any entry or key is looked at, so the work done on a
 * transcript is bounded by `limit` however long the sender made it. A
 * transcript of `limit` entries has at most `limit` authors, so no more keys
 * than that are needed either.
 */
export const parseTranscript = (
  value: unknown,
  { limit, receivedAt }: { limit: number; receivedAt: number }
): ParsedTranscript | null => {
  if (!isRecord(value)) return null

  const { entries, authorKeys } = value

  if (!Array.isArray(entries) || !Array.isArray(authorKeys)) return null

  // `Array.isArray` narrows `unknown` to `any[]`; keep that from spreading.
  const received: readonly unknown[] = entries
  const receivedKeys: readonly unknown[] = authorKeys
  const candidates = received.slice(Math.max(received.length - limit, 0))

  const seenIds = new Set<string>()
  const messageLog: ParsedTranscript['messageLog'] = []

  for (const candidate of candidates) {
    const entry = parseTranscriptEntry(candidate, receivedAt)

    if (!entry || seenIds.has(entry.id)) continue

    seenIds.add(entry.id)
    messageLog.push(entry)
  }

  const keys = new Set<string>()

  for (const key of receivedKeys.slice(0, limit)) {
    if (isBase64(key, publicKeyMaxLength)) keys.add(key)
  }

  return {
    messageLog,
    authorKeys: [...keys],
    discardedCount: received.length - messageLog.length,
    malformedCount: candidates.length - messageLog.length,
  }
}

/** A peer's metadata announcement, or `null` if `value` is not exactly one. */
export const parseUserMetadata = (value: unknown): UserMetadata | null => {
  if (!isRecord(value)) return null

  const { userId, customUsername, publicKeyString } = value

  if (
    !isIdentifier(userId) ||
    typeof customUsername !== 'string' ||
    !isBase64(publicKeyString, publicKeyMaxLength)
  ) {
    return null
  }

  return {
    userId,
    customUsername: customUsername.slice(0, customUsernameMaxLength),
    publicKeyString,
  }
}

/** An identity challenge, or `null` if `value` is not exactly one. */
export const parseIdentityChallenge = (
  value: unknown
): IdentityChallenge | null => {
  if (!isRecord(value)) return null

  const { challenge } = value

  if (!isIdentityChallenge(challenge)) return null

  return { challenge }
}

/** An answer to an identity challenge, or `null` if `value` is not one. */
export const parseIdentityProof = (value: unknown): IdentityProof | null => {
  if (!isRecord(value)) return null

  const { challenge, identitySignatureBase64 } = value

  if (
    !isIdentityChallenge(challenge) ||
    !isBase64(identitySignatureBase64, signatureMaxLength)
  ) {
    return null
  }

  return { challenge, identitySignatureBase64 }
}
