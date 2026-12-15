import { beforeAll, describe, expect, it } from 'vitest'

import { deriveUserIdFromKey } from 'core/chat/identity'
import {
  getMessageSignatureStatement,
  MessageScope,
  signMessage,
  SignedEntry,
  UnsignedEntry,
  UnsignedInlineMedia,
  UnsignedMessage,
  verifyMessageSignature,
  verifyTranscriptEntries,
} from 'core/chat/messageSignature'
import { parseUnsentMessage } from 'core/chat/messageValidation'
import { encryption } from 'core/crypto/Encryption'
import { ActionNamespace } from 'core/transport/types'
import { itemAt } from 'test-utils/itemAt'

const scope: MessageScope = {
  roomId: 'room-1',
  namespace: ActionNamespace.GROUP,
}

const magnetURI = `magnet:?xt=urn:btih:${'e'.repeat(40)}`
const fileKey = 'k'.repeat(43)

let alice: CryptoKeyPair
let bob: CryptoKeyPair
let aliceId: string
let bobId: string
let aliceKey: string
let bobKey: string

beforeAll(async () => {
  ;[alice, bob] = await Promise.all([
    encryption.generateKeyPair(),
    encryption.generateKeyPair(),
  ])
  ;[aliceId, bobId, aliceKey, bobKey] = await Promise.all([
    deriveUserIdFromKey(encryption, alice.publicKey),
    deriveUserIdFromKey(encryption, bob.publicKey),
    encryption.stringifyCryptoKey(alice.publicKey),
    encryption.stringifyCryptoKey(bob.publicKey),
  ])
}, 30_000)

const text = (overrides: Partial<UnsignedMessage> = {}): UnsignedMessage => ({
  id: 'm1',
  text: 'hello',
  timeSent: 1_000,
  authorId: aliceId,
  ...overrides,
})

const media = (
  overrides: Partial<UnsignedInlineMedia> = {}
): UnsignedInlineMedia => ({
  id: 'i1',
  magnetURI,
  fileKey,
  timeSent: 1_000,
  authorId: aliceId,
  ...overrides,
})

const sign = <T extends UnsignedEntry>(
  message: T,
  { privateKey }: CryptoKeyPair = alice,
  signedScope: MessageScope = scope
) =>
  signMessage({
    encryptionService: encryption,
    privateKey,
    scope: signedScope,
    message,
  })

const verify = (
  message: SignedEntry,
  { publicKey }: CryptoKeyPair = alice,
  verifiedScope: MessageScope = scope
) =>
  verifyMessageSignature({
    encryptionService: encryption,
    publicKey,
    scope: verifiedScope,
    message,
  })

describe('getMessageSignatureStatement', () => {
  it('covers the scope, the envelope and the content, in a fixed order', () => {
    expect(getMessageSignatureStatement(scope, text())).toBe(
      JSON.stringify([
        'chitchatter-message-v1',
        'room-1',
        ActionNamespace.GROUP,
        'm1',
        aliceId,
        1_000,
        'text',
        'hello',
      ])
    )
  })

  it('tells text from inline media, whatever the text says', () => {
    // A text that spells out a magnet and a key must not produce the
    // statement of an inline-media message.
    const spoof = text({ text: `${magnetURI}","${fileKey}` })

    expect(getMessageSignatureStatement(scope, spoof)).not.toBe(
      getMessageSignatureStatement(scope, media({ id: 'm1' }))
    )
  })

  it('ignores anything on the message but the fields it signs', () => {
    const decorated = { ...text(), signature: 'AAAA', isRelayed: true }

    expect(getMessageSignatureStatement(scope, decorated)).toBe(
      getMessageSignatureStatement(scope, text())
    )
  })
})

describe('verifyMessageSignature', () => {
  it('accepts a text message and inline media signed by the key', async () => {
    expect(await verify(await sign(text()))).toBe(true)
    expect(await verify(await sign(media()))).toBe(true)
  })

  it('returns the message with its signature added', async () => {
    const signed = await sign(text())

    expect(signed).toEqual({ ...text(), signature: expect.any(String) })
  })

  it.each<[string, (message: SignedEntry) => SignedEntry]>([
    ['edited', message => ({ ...message, text: 'goodbye' })],
    ['re-dated', message => ({ ...message, timeSent: 2_000 })],
    ['given another id', message => ({ ...message, id: 'm2' })],
    ['given to another author', message => ({ ...message, authorId: bobId })],
  ])('rejects a message %s after signing', async (_label, tamper) => {
    expect(await verify(tamper(await sign(text())))).toBe(false)
  })

  it('rejects inline media pointed at another file', async () => {
    const signed = await sign(media())

    expect(
      await verify({ ...signed, magnetURI: `${magnetURI.slice(0, -1)}f` })
    ).toBe(false)
    expect(await verify({ ...signed, fileKey: 'j'.repeat(43) })).toBe(false)
  })

  it.each([
    ['empty', ''],
    ['a lone surrogate', '\ud800 alone'],
    ['emoji and combining marks', '😀 e\u0301'],
    ['a right-to-left override', '\u202e reversed'],
    ['JSON punctuation', '"],["inlineMedia","'],
    ['a NUL character', 'a\u0000b'],
  ])(
    'verifies %s text after the JSON round trip the transport makes',
    async (_label, body) => {
      const signed = await sign(text({ text: body }))
      // What a receiver does with the frame: parse the JSON, then validate it.
      const received = parseUnsentMessage(JSON.parse(JSON.stringify(signed)))

      expect(received).toEqual(signed)
      expect(received && (await verify(received))).toBe(true)
    }
  )

  it('rejects a signature by another key', async () => {
    expect(await verify(await sign(text(), bob))).toBe(false)
  })

  it.each<[string, MessageScope]>([
    ['another room', { roomId: 'room-2', namespace: ActionNamespace.GROUP }],
    [
      'a direct message with the same room id',
      { roomId: 'room-1', namespace: ActionNamespace.DIRECT_MESSAGE },
    ],
  ])('rejects a message replayed into %s', async (_label, otherScope) => {
    expect(await verify(await sign(text()), alice, otherScope)).toBe(false)
  })

  it.each([
    ['empty', ''],
    ['not base64', '!!!'],
    ['the wrong length', 'AAAA'],
  ])(
    'fails rather than throws for a signature that is %s',
    async (_label, signature) => {
      expect(await verify({ ...text(), signature })).toBe(false)
    }
  )
})

describe('verifyTranscriptEntries', () => {
  const verifyAll = (authorKeys: string[], entries: SignedEntry[]) =>
    verifyTranscriptEntries({
      encryptionService: encryption,
      scope,
      authorKeys,
      entries,
    })

  it('keeps the entries each author signed, in order, with their keys', async () => {
    const entries = [
      await sign(text({ id: 'a' })),
      await sign(text({ id: 'b', authorId: bobId }), bob),
      await sign(media({ id: 'c' })),
    ]

    const verified = await verifyAll([bobKey, aliceKey], entries)

    expect(verified.entries).toEqual(entries)
    expect(verified.rejectedCount).toBe(0)
    expect(verified.authorKeys).toEqual(
      new Map([
        [aliceId, aliceKey],
        [bobId, bobKey],
      ])
    )
  })

  it('drops an entry signed by a key other than its author’s', async () => {
    // Bob signs a message naming Alice: his key verifies the signature, but
    // it does not derive Alice's id.
    const forged = await sign(text({ id: 'forged' }), bob)
    const genuine = await sign(text({ id: 'b', authorId: bobId }), bob)

    const verified = await verifyAll([aliceKey, bobKey], [forged, genuine])

    expect(verified.entries.map(({ id }) => id)).toEqual(['b'])
    expect(verified.rejectedCount).toBe(1)
  })

  it('drops an entry whose author’s key was not handed over', async () => {
    const verified = await verifyAll([bobKey], [await sign(text())])

    expect(verified.entries).toEqual([])
    expect(verified.rejectedCount).toBe(1)
    expect(verified.authorKeys.size).toBe(0)
  })

  it('matches keys to authors by the id they derive, not by their order', async () => {
    const verified = await verifyAll(
      ['not a key', bobKey, aliceKey],
      [await sign(text())]
    )

    expect(itemAt(verified.entries, 0).id).toBe('m1')
  })

  it('hands on only the keys of authors it kept an entry by', async () => {
    const verified = await verifyAll([aliceKey, bobKey], [await sign(text())])

    expect([...verified.authorKeys.keys()]).toEqual([aliceId])
  })

  it('drops an entry signed for another scope', async () => {
    const signed = await sign(text(), alice, {
      roomId: 'room-1',
      namespace: ActionNamespace.DIRECT_MESSAGE,
    })

    expect((await verifyAll([aliceKey], [signed])).rejectedCount).toBe(1)
  })
})
