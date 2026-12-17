import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DownloadOrigin } from 'core/adapters/types'
import { ChatRoomEvent } from 'core/chat/events'
import { inlineMediaDownloadLimits } from 'core/chat/inlineMediaPolicy'
import { UserMetadata } from 'core/chat/protocol'
import { messageCharacterSizeLimit } from 'core/config/messaging'
import { encryption } from 'core/crypto/Encryption'
import { PeerAction } from 'core/models/network'
import {
  FileOfferMetadata,
  isInlineMedia,
  isMessageReceived,
  PeerVerificationState,
  UnsentInlineMedia,
} from 'core/models/chat'
import { webTorrentDefaultMagnetUri } from 'core/chat/webTorrentMagnet.fixture'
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
  publicKeyStringOf,
  signAs,
  peerFileKey,
  magnetFor,
  alternateMagnetFor,
  Client,
  createClient,
  createDirectMessageRoom,
  createRawPeer,
  metadataOf,
  waitFor,
  settle,
  joinAll,
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  describe('input from an untrusted peer', () => {
    const entryLimit = 5

    const isUnknownRecord = (
      value: unknown
    ): value is Readonly<Record<string, unknown>> =>
      typeof value === 'object' && value !== null && !Array.isArray(value)

    /**
     * `entry` with a signature by identity `signer` over its fields, as an
     * author signs a message, signed as written by `authorId` (the entry's own
     * by default). An entry whose fields are not the types a signature covers
     * is returned as it is: it is turned away before any signature is looked
     * at, so each malformed entry below is dropped for its own flaw, not for
     * lacking a signature.
     */
    const signRaw = async (
      entry: unknown,
      { signer = 2, authorId }: { signer?: ClientIndex; authorId?: string } = {}
    ): Promise<unknown> => {
      if (!isUnknownRecord(entry)) return entry

      const { id, timeSent, text, magnetURI, fileKey } = entry
      const signedAuthorId = authorId ?? entry['authorId']

      if (
        typeof id !== 'string' ||
        typeof timeSent !== 'number' ||
        typeof signedAuthorId !== 'string'
      ) {
        return entry
      }

      const envelope = { id, timeSent, authorId: signedAuthorId }
      let signed: { signature: string }

      if (typeof text === 'string') {
        signed = await signAs(signer, { ...envelope, text })
      } else if (typeof magnetURI === 'string' && typeof fileKey === 'string') {
        signed = await signAs(signer, { ...envelope, magnetURI, fileKey })
      } else {
        return entry
      }

      return { ...entry, signature: signed.signature }
    }

    /** The identity whose user id `entry` names as author, or Mallory's. */
    const authorIndexOf = (entry: unknown): ClientIndex => {
      const authorId = isUnknownRecord(entry) ? entry['authorId'] : undefined

      if (authorId === userIds[0]) return 0
      if (authorId === userIds[1]) return 1

      return 2
    }

    /** A hostile client on the room's network. Its frames are `unknown` on purpose. */
    const createHostilePeer = (index = 9) => {
      const transport = new InMemoryTransport(network, `peer-${index}`)

      /** Announces Mallory with an identity of her own, so she is listed. */
      const announce = async () => {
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
      }

      const send = async (peerAction: PeerAction, payload: unknown) => {
        const [sendFrame] = transport.makeAction<DataPayload>(
          peerAction,
          ActionNamespace.GROUP
        )

        // Sound only because this helper exists to defeat the type: it is how
        // a frame the protocol never promised to be well-formed is injected.
        await sendFrame(payload as DataPayload)
      }

      return {
        transport,
        announce,
        send,
        /**
         * Hands over `entries` as the room's history, having announced Mallory
         * first: a transcript is only ever applied from a peer in the list.
         *
         * Each entry is signed by the author it names, as genuine history is,
         * and the key of each of those authors is handed over with them. So what an entry
         * is dropped for is its own flaw: see `signRaw`. Anything but a list
         * is sent as it is, as the whole transcript.
         */
        sendTranscript: async (entries: unknown) => {
          await announce()
          await send(
            PeerAction.MESSAGE_TRANSCRIPT,
            Array.isArray(entries)
              ? {
                  authorKeys: await Promise.all(
                    [...new Set(entries.map(authorIndexOf))].map(
                      publicKeyStringOf
                    )
                  ),
                  entries: await Promise.all(
                    entries.map((entry: unknown) =>
                      signRaw(entry, { signer: authorIndexOf(entry) })
                    )
                  ),
                }
              : entries
          )
        },
        /**
         * Sends a live message signed by Mallory as herself, as an honest
         * client signs what it sends, whatever author `payload` names.
         */
        sendSigned: async (peerAction: PeerAction, payload: unknown) =>
          send(peerAction, await signRaw(payload, { authorId: userIds[2] })),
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
      authorId: userIds[2],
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
      authorId: userIds[2],
      ...overrides,
    })

    const createVictim = (transcriptSizeLimit = entryLimit) => {
      const victim = createClient(network, 0, { transcriptSizeLimit })

      return victim
    }

    describe('a transcript', () => {
      it('is ignored when it is not a transcript', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.announce()

        const bareList = [await signRaw(textEntry('bare'))]

        for (const payload of [
          null,
          'text',
          42,
          true,
          {},
          { length: 3 },
          bareList,
          { entries: bareList },
          { entries: bareList, authorKeys: 'not a list' },
        ]) {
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

        await mallory.sendTranscript([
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

        await mallory.sendTranscript([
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

        await mallory.sendTranscript([
          textEntry('extra', { isAdmin: true, nested: { deep: 1 } }),
        ])
        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([
          {
            id: 'extra',
            text: 'text of extra',
            timeSent: 1_000,
            timeReceived: expect.any(Number),
            authorId: userIds[2],
            signature: expect.any(String),
            isRelayed: true,
          },
        ])
      })

      it('cannot vouch for the authors of its entries', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.sendTranscript([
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
        // Even genuine history, signed by its authors, comes from no peer in
        // the room right now and no one checked who held the key when it was
        // written. So no entry may pass for a message from a verified sender,
        // nor for one this client sent, even one Alice herself signed.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.sendTranscript([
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
        await mallory.sendTranscript([textEntry('old')])
        await waitFor(
          () => alice.chatRoom.getMessageLog().length === 1,
          'the backfill to land'
        )

        // History is handed over once the newcomer has announced itself.
        const newcomer = createRawPeer(network, 'peer-5')

        await newcomer.announce(await metadataOf(1))

        const transcripts = () =>
          newcomer.contentReceived.filter(
            ({ peerAction }) => peerAction === PeerAction.MESSAGE_TRANSCRIPT
          )

        await waitFor(
          () => transcripts().length === 1,
          'the backfill to arrive'
        )

        expect(itemAt(transcripts(), 0).data).toEqual({
          authorKeys: [await publicKeyStringOf(2)],
          entries: [
            expect.not.objectContaining({ isRelayed: expect.anything() }),
          ],
        })
      })

      it('drops an entry that is both a text message and inline media', async () => {
        // `isInlineMedia` is `'magnetURI' in message`, so a text entry with a
        // magnet bolted on would be rendered as a download. An honest peer never
        // sends one, so it is dropped rather than guessed at.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()

        await mallory.sendTranscript([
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

        await mallory.sendTranscript([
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

        await mallory.sendTranscript([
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

        await mallory.sendTranscript([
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

        await mallory.sendTranscript([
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

        await mallory.sendTranscript(media)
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

        await mallory.sendTranscript([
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

        await mallory.sendTranscript([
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

        await mallory.sendTranscript([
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

        await mallory.sendTranscript([
          mediaEntry('m1', original),
          mediaEntry('m2', alternate),
          textEntry('pad-1'),
        ])
        await settle()

        await alice.fileTransfer.download(original, peerFileKey, {
          origin: DownloadOrigin.INLINE_MEDIA,
          limits: inlineMediaDownloadLimits,
        })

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

        await mallory.sendTranscript([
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

        await mallory.sendTranscript([])
        await honest.sendTranscript([textEntry('history')])
        await settle()

        expect(alice.chatRoom.getMessageLog().map(({ id }) => id)).toEqual([
          'history',
        ])
      })

      it('drops an entry its sender wrote in the name of another author', async () => {
        // A user id is a public label rather than a secret, so the only proof
        // that a user wrote an entry is a signature by the key that id is
        // derived from. Mallory has her own key and Bob's public one, which
        // signs nothing.
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()

        await mallory.send(PeerAction.MESSAGE_TRANSCRIPT, {
          authorKeys: [await publicKeyStringOf(1), await publicKeyStringOf(2)],
          entries: [
            await signRaw(
              textEntry('invented', {
                authorId: userIds[1],
                text: 'something user-1 never said',
              })
            ),
            await signRaw(textEntry('her-own')),
          ],
        })
        await waitFor(
          () => alice.chatRoom.getRejectedHistoryCount() === 1,
          'the forged entry to be turned away'
        )

        expect(alice.chatRoom.getMessageLog()).toMatchObject([
          { id: 'her-own', authorId: userIds[2] },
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

          await mallory.sendTranscript([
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

          await mallory.announce()
          await mallory.sendSigned(PeerAction.MEDIA_MESSAGE, {
            id: 'unsafe',
            magnetURI,
            fileKey: peerFileKey,
            timeSent: 1_000,
            authorId: userIds[2],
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

        await mallory.sendTranscript([mediaEntry('ok', magnetURI)])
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

        await mallory.sendSigned(PeerAction.MEDIA_MESSAGE, {
          id: 'photo',
          magnetURI: webTorrentDefaultMagnetUri,
          fileKey: peerFileKey,
          timeSent: 1_000,
          authorId: userIds[2],
        })
        await settle()

        expect(alice.chatRoom.getMessageLog()).toMatchObject([
          { id: 'photo', magnetURI: webTorrentDefaultMagnetUri },
        ])
      })
    })

    describe('a typing status', () => {
      /** Alice's record of Mallory, once Mallory has announced herself. */
      const setUp = async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()
        const typingEvents: boolean[] = []

        await alice.chatRoom.join()
        await mallory.announce()
        await settle()

        alice.chatRoom.on(
          ChatRoomEvent.TYPING_STATUS_CHANGE,
          ({ isTyping }) => {
            typingEvents.push(isTyping)
          }
        )

        const malloryAsSeenByAlice = () =>
          alice.chatRoom.getPeers().find(({ peerId }) => peerId === 'peer-9')

        expect(malloryAsSeenByAlice()).toBeDefined()

        return { alice, mallory, typingEvents, malloryAsSeenByAlice }
      }

      it('is applied when it is well formed', async () => {
        const { mallory, typingEvents, malloryAsSeenByAlice } = await setUp()

        await mallory.send(PeerAction.TYPING_STATUS_CHANGE, { isTyping: true })
        await settle()

        expect(typingEvents).toEqual([true])
        expect(malloryAsSeenByAlice()?.isTypingGroupMessage).toBe(true)
      })

      it.each<[string, unknown]>([
        ['null', null],
        ['a bare string', 'typing'],
        ['missing its flag', {}],
        ['a string flag', { isTyping: 'yes' }],
        ['a numeric flag', { isTyping: 0 }],
      ])('is dropped when it is %s', async (_label, payload) => {
        // A `null` used to throw while being destructured, and anything but a
        // boolean was emitted as-is on an event that promises a boolean.
        const { alice, mallory, typingEvents, malloryAsSeenByAlice } =
          await setUp()

        await expect(
          mallory.send(PeerAction.TYPING_STATUS_CHANGE, payload)
        ).resolves.toBeUndefined()
        await settle()

        expect(typingEvents).toEqual([])
        expect(malloryAsSeenByAlice()?.isTypingGroupMessage).toBe(false)
        expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
          'Ignored a malformed typing status from peer peer-9'
        )
      })
    })

    describe('a malformed frame', () => {
      const typingWarning = 'Ignored a malformed typing status from peer peer-9'
      const messageWarning = 'Ignored a malformed message from peer peer-9'

      /** How often Alice has logged `warning`. */
      const timesWarned = (alice: Client, warning: string) =>
        vi
          .mocked(alice.adapters.logger.warn)
          .mock.calls.filter(([message]) => message === warning).length

      const setUp = async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()
        await settle()

        return { alice, mallory }
      }

      it('is logged only the first time a peer sends one of its kind', async () => {
        // Logging every one handed a peer sending them in a loop a way to
        // flood the console.
        const { alice, mallory } = await setUp()

        for (let i = 0; i < 5; i++) {
          await mallory.send(PeerAction.TYPING_STATUS_CHANGE, null)
        }
        await settle()

        expect(timesWarned(alice, typingWarning)).toBe(1)
      })

      it('is logged once for each kind a peer sends', async () => {
        const { alice, mallory } = await setUp()

        await mallory.send(PeerAction.TYPING_STATUS_CHANGE, null)
        await mallory.send(PeerAction.MESSAGE, null)
        await mallory.send(PeerAction.TYPING_STATUS_CHANGE, null)
        await mallory.send(PeerAction.MESSAGE, null)
        await settle()

        expect(timesWarned(alice, typingWarning)).toBe(1)
        expect(timesWarned(alice, messageWarning)).toBe(1)
      })

      it('is logged for each peer that sends one', async () => {
        const { alice, mallory } = await setUp()
        const trudy = createHostilePeer(8)

        await trudy.announce()
        await settle()

        await mallory.send(PeerAction.TYPING_STATUS_CHANGE, null)
        await trudy.send(PeerAction.TYPING_STATUS_CHANGE, null)
        await settle()

        expect(timesWarned(alice, typingWarning)).toBe(1)
        expect(
          timesWarned(
            alice,
            'Ignored a malformed typing status from peer peer-8'
          )
        ).toBe(1)
      })

      it('is logged again once the peer has left and come back', async () => {
        const { alice, mallory } = await setUp()

        await mallory.send(PeerAction.TYPING_STATUS_CHANGE, null)
        await settle()

        mallory.transport.leaveRoom()
        await settle()

        const returningMallory = createHostilePeer()

        // Listening is what has the network announce the join, as a ChatRoom's
        // join() does.
        returningMallory.transport.onPeerJoin(PeerHookType.NEW_PEER, () => {})
        await returningMallory.announce()
        await waitFor(
          () =>
            alice.chatRoom.getPeers().some(({ peerId }) => peerId === 'peer-9'),
          'Mallory to be listed again'
        )

        await returningMallory.send(PeerAction.TYPING_STATUS_CHANGE, null)
        await settle()

        expect(timesWarned(alice, typingWarning)).toBe(2)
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
        await mallory.announce()

        await expect(
          mallory.sendSigned(PeerAction.MESSAGE, payload)
        ).resolves.toBeUndefined()
        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([])
      })

      it('cannot become inline media through a smuggled magnet field', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()

        await mallory.sendSigned(PeerAction.MESSAGE, {
          id: 'a',
          text: 'hi',
          timeSent: 1,
          authorId: userIds[2],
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

        await mallory.sendSigned(PeerAction.MESSAGE, {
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

      it('is dropped when it is signed as the author it names rather than as its sender', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()
        await waitFor(
          () => alice.chatRoom.getPeers().length === 1,
          'alice to list mallory'
        )

        await mallory.send(
          PeerAction.MESSAGE,
          await signRaw(textEntry('as-alice', { authorId: userIds[0] }))
        )
        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([])
        expect(alice.adapters.logger.warn).toHaveBeenCalledWith(
          'Dropped a message from peer peer-9 that it did not sign as itself'
        )
      })

      it.each([
        ['unsigned', undefined],
        ['signed with garbage', 'AAAA'],
      ])('is dropped when it is %s', async (_label, signature) => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()
        await waitFor(
          () => alice.chatRoom.getPeers().length === 1,
          'alice to list mallory'
        )

        const signed = await signAs(2, {
          id: 'tampered',
          text: 'text of tampered',
          timeSent: 1_000,
          authorId: userIds[2],
        })

        await mallory.send(PeerAction.MESSAGE, { ...signed, signature })
        await settle()

        expect(alice.chatRoom.getMessageLog()).toEqual([])
      })

      it('keeps the order its sender sent it in, whatever signatures take to check', async () => {
        const alice = createClient(network, 0)
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()
        await waitFor(
          () => alice.chatRoom.getPeers().length === 1,
          'alice to list mallory'
        )

        // A long message first: if checks ran side by side, a short one sent
        // after it could land first.
        const ids = ['long', 'a', 'b', 'c', 'd']

        for (const id of ids) {
          await mallory.sendSigned(
            PeerAction.MESSAGE,
            textEntry(id, { text: id === 'long' ? 'x'.repeat(5_000) : id })
          )
        }

        await waitFor(
          () => alice.chatRoom.getMessageLog().length === ids.length,
          'every message to land'
        )

        expect(alice.chatRoom.getMessageLog().map(({ id }) => id)).toEqual(ids)
      })

      it('is attributed to its sender when it is inline media', async () => {
        const alice = createVictim()
        const mallory = createHostilePeer()

        await alice.chatRoom.join()
        await mallory.announce()

        await mallory.sendSigned(PeerAction.MEDIA_MESSAGE, {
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

        await mallory.sendSigned(PeerAction.MESSAGE, {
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

        await mallory.sendSigned(PeerAction.MESSAGE, {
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
          await mallory.sendSigned(PeerAction.MESSAGE, {
            id: `m${i}`,
            text: 'flood',
            timeSent: 1,
            authorId: userIds[2],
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

        await mallory.announce()
        await mallory.sendSigned(PeerAction.MESSAGE, {
          id: 'a',
          text: 'x'.repeat(messageCharacterSizeLimit + 1),
          timeSent: 1,
          authorId: userIds[2],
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

      it('does not stop a file offer torrent when a forged inline-media entry naming it scrolls out', async () => {
        const alice = createVictim(2)
        const bob = createClient(network, 1)
        const mallory = createHostilePeer()

        await joinAll(alice, bob)
        await mallory.announce()

        await bob.chatRoom.offerFiles([
          { name: 'doc.pdf', type: 'application/pdf', size: 10 },
        ])
        await settle()

        const offerMagnet = magnetFor('peer-1')

        // Alice downloads Bob's offer first, then Mallory forges an inline-media
        // entry naming it and scrolls it off the transcript.
        await alice.fileTransfer.download(offerMagnet, peerFileKey, {
          origin: DownloadOrigin.FILE_OFFER,
        })
        await mallory.sendSigned(PeerAction.MEDIA_MESSAGE, {
          id: 'forged-offer-media',
          magnetURI: offerMagnet,
          fileKey: peerFileKey,
          timeSent: 1_000,
          authorId: userIds[2],
        })
        await settle()

        await alice.fileTransfer.download(offerMagnet, peerFileKey, {
          origin: DownloadOrigin.INLINE_MEDIA,
          limits: inlineMediaDownloadLimits,
        })

        // Even if the entry scrolls out after Bob is no longer listed as offering
        // (or while Bob's offer is gone), eviction only stops torrents started as
        // inline media.
        await alice.chatRoom.sendMessage('one')
        await alice.chatRoom.sendMessage('two')
        await settle()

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
              await signAs(
                2,
                {
                  id: `names-${magnetURI}`,
                  authorId: userIds[2],
                  magnetURI,
                  fileKey: peerFileKey,
                  timeSent: 1_000,
                },
                { roomId, namespace: ActionNamespace.DIRECT_MESSAGE }
              ),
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

          await alice.fileTransfer.download(magnetFor('peer-1'), peerFileKey, {
            origin: DownloadOrigin.INLINE_MEDIA,
            limits: inlineMediaDownloadLimits,
          })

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

          await mallory.sendTranscript([
            mediaEntry('names-the-share', magnetFor('peer-0')),
          ])
          await waitFor(
            () => alice.chatRoom.getMessageLog().length === 1,
            'the backfill to land'
          )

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
})
