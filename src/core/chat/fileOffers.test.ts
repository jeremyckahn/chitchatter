import { describe, expect, it, vi } from 'vitest'

import { DownloadRejectionReason } from 'core/adapters/types'
import {
  applyFileOffer,
  FileHandle,
  FileOffers,
  generateFileKey,
  isEveryFileInlineMedia,
  isInlineMediaFile,
  isMediaFile,
  planInlineMediaShare,
  isOfferedByAnotherPeer,
  removeFileOffer,
  shouldRescindOffer,
} from 'core/chat/fileOffers'
import {
  FILE_KEY_BYTE_LENGTH,
  FileOfferMetadata,
  isFileKey,
} from 'core/models/chat'
import {
  MAX_INLINE_MEDIA_BYTES,
  MAX_INLINE_MEDIA_FILES,
} from 'core/chat/inlineMediaPolicy'

const fileKey = generateFileKey()

const file = (name: string, type: string, size = 1): FileHandle => ({
  name,
  type,
  size,
})

const photo = (name: string, size = 1) => file(name, 'image/png', size)

describe('isMediaFile', () => {
  it.each([
    ['image/png', true],
    ['image/svg+xml', false],
    ['IMAGE/SVG+XML', false],
    ['image/svg+xml; charset=utf-8', false],
    ['audio/mpeg', true],
    ['video/mp4', true],
    ['application/pdf', false],
    ['text/plain', false],
    ['', false],
  ])('treats %s as media: %s', (type, expected) => {
    expect(isMediaFile(file('f', type))).toBe(expected)
  })
})

describe('isInlineMediaFile', () => {
  it.each([
    ['photo.png', 'image/png', true],
    ['photo.JPG', 'image/jpeg', true],
    ['clip.ogg', 'audio/ogg', true],
    // Media the transcript cannot preview: inline, every member would
    // download it only to be told there is no preview.
    ['holiday.mp4', 'video/mp4', false],
    ['song.mp3', 'audio/mpeg', false],
    ['photo.webp', 'image/webp', false],
    // A previewable name does not make a non-media file inline
    ['photo.png', 'application/octet-stream', false],
    ['poc.svg', 'image/svg+xml', false],
    ['poc.png', 'image/svg+xml', false],
  ])('treats %s (%s) as inline media: %s', (name, type, expected) => {
    expect(isInlineMediaFile(file(name, type))).toBe(expected)
  })
})

describe('isEveryFileInlineMedia', () => {
  it('is true when every file is inline media within the limits', () => {
    expect(
      isEveryFileInlineMedia([photo('a.png'), file('b.ogg', 'audio/ogg')])
    ).toBe(true)
  })

  it('is false when any file is not', () => {
    expect(
      isEveryFileInlineMedia([photo('a.png'), file('b.zip', 'application/zip')])
    ).toBe(false)
    expect(
      isEveryFileInlineMedia([photo('a.png'), file('b.mp4', 'video/mp4')])
    ).toBe(false)
  })

  it('does not treat an SVG as inline media, so it is shared as a download', () => {
    expect(isEveryFileInlineMedia([file('poc.svg', 'image/svg+xml')])).toBe(
      false
    )
  })

  it('is false when the files together are over the byte limit', () => {
    expect(
      isEveryFileInlineMedia([photo('a.png', MAX_INLINE_MEDIA_BYTES)])
    ).toBe(true)
    expect(
      isEveryFileInlineMedia([
        photo('a.png', MAX_INLINE_MEDIA_BYTES),
        photo('b.png', 1),
      ])
    ).toBe(false)
  })

  it('is false for more files than the inline limit', () => {
    const photos = (count: number) =>
      Array.from({ length: count }, (_, index) => photo(`${index}.png`))

    expect(isEveryFileInlineMedia(photos(MAX_INLINE_MEDIA_FILES))).toBe(true)
    expect(isEveryFileInlineMedia(photos(MAX_INLINE_MEDIA_FILES + 1))).toBe(
      false
    )
  })

  it('is false for an empty, null or undefined list', () => {
    expect(isEveryFileInlineMedia([])).toBe(false)
    expect(isEveryFileInlineMedia(null)).toBe(false)
    expect(isEveryFileInlineMedia(undefined)).toBe(false)
  })
})

describe('planInlineMediaShare', () => {
  it('posts the previewable files of a selection inline', () => {
    const files = [
      photo('a.png'),
      file('b.zip', 'application/zip'),
      file('c.ogg', 'audio/ogg'),
    ]

    expect(planInlineMediaShare(files)).toEqual({
      inlineFiles: [files[0], files[2]],
      rejectedFiles: [],
      rejection: undefined,
      unpreviewableFiles: [],
    })
  })

  it('lists media it cannot preview, which is only shared as a download', () => {
    const video = file('holiday.mp4', 'video/mp4', 250 * 1024 * 1024)

    expect(planInlineMediaShare([video])).toEqual({
      inlineFiles: [],
      rejectedFiles: [],
      rejection: undefined,
      unpreviewableFiles: [video],
    })
  })

  it('posts nothing inline when the previewable files together are too large', () => {
    const files = [
      photo('a.png', 10_000_000),
      photo('b.png', 10_000_000),
      photo('c.png', 10_000_000),
    ]

    expect(planInlineMediaShare(files)).toEqual({
      inlineFiles: [],
      rejectedFiles: files,
      rejection: DownloadRejectionReason.TOO_LARGE,
      unpreviewableFiles: [],
    })
  })

  it('posts nothing inline when there are too many previewable files', () => {
    const files = Array.from({ length: MAX_INLINE_MEDIA_FILES + 1 }, (_, i) =>
      photo(`${i}.png`)
    )

    expect(planInlineMediaShare(files)).toMatchObject({
      inlineFiles: [],
      rejection: DownloadRejectionReason.TOO_MANY_FILES,
    })
  })

  it('counts only the previewable files against the limits', () => {
    const files = [
      photo('a.png', 1_000),
      file('big.zip', 'application/zip', 2 * MAX_INLINE_MEDIA_BYTES),
    ]

    expect(planInlineMediaShare(files).inlineFiles).toEqual([files[0]])
  })

  it('hands a File[] back to a caller that passed File[]', () => {
    // No assertion needed at the call site: the generic parameter carries the
    // caller's own file type through, so a web caller holding real `File`s
    // does not have to widen the core's structural `FileHandle` back.
    const files = [photo('a.png'), file('b.pdf', 'application/pdf')]
    const inline: readonly FileHandle[] =
      planInlineMediaShare(files).inlineFiles

    expect(inline).toEqual([files[0]])
  })
})

describe('generateFileKey', () => {
  it('produces a key that passes the wire validator', () => {
    expect(isFileKey(generateFileKey())).toBe(true)
  })

  it('encodes FILE_KEY_BYTE_LENGTH bytes as unpadded base64url', () => {
    const key = generateFileKey()

    expect(key).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(key).not.toContain('=')

    const base64 = key.replace(/-/g, '+').replace(/_/g, '/')

    expect(atob(base64)).toHaveLength(FILE_KEY_BYTE_LENGTH)
  })

  it('makes 256-bit keys', () => {
    // Pinned, so that shrinking the key is a decision someone makes on purpose
    expect(FILE_KEY_BYTE_LENGTH * 8).toBe(256)
    expect(generateFileKey()).toHaveLength(43)
  })

  it('uses the platform CSPRNG', () => {
    const getRandomValues = vi.spyOn(globalThis.crypto, 'getRandomValues')

    generateFileKey()

    expect(getRandomValues).toHaveBeenCalledOnce()
    getRandomValues.mockRestore()
  })

  it('never repeats a key', () => {
    const keys = new Set(Array.from({ length: 1000 }, generateFileKey))

    expect(keys.size).toBe(1000)
  })
})

describe('applyFileOffer / removeFileOffer', () => {
  const metadata: FileOfferMetadata = {
    magnetURI: 'magnet:a',
    fileKey,
    isAllInlineMedia: false,
  }

  it('records an offer against its peer', () => {
    expect(applyFileOffer({}, 'peer-1', metadata)).toEqual({
      'peer-1': metadata,
    })
  })

  it('replaces an existing offer from the same peer', () => {
    const replacement: FileOfferMetadata = {
      magnetURI: 'magnet:b',
      fileKey,
      isAllInlineMedia: true,
    }

    expect(
      applyFileOffer({ 'peer-1': metadata }, 'peer-1', replacement)
    ).toEqual({ 'peer-1': replacement })
  })

  it('does not mutate the offers it is given', () => {
    const offers = { 'peer-1': metadata }

    applyFileOffer(offers, 'peer-2', metadata)
    removeFileOffer(offers, 'peer-1')

    expect(offers).toEqual({ 'peer-1': metadata })
  })

  it('removes an offer and ignores an unknown peer', () => {
    expect(removeFileOffer({ 'peer-1': metadata }, 'peer-1')).toEqual({})
    expect(removeFileOffer({ 'peer-1': metadata }, 'nobody')).toEqual({
      'peer-1': metadata,
    })
  })
})

describe('shouldRescindOffer', () => {
  const isOffering = vi.fn(() => true)
  const notProtected = () => false

  it('rescinds a non-inline offer that is still being seeded', () => {
    expect(
      shouldRescindOffer(
        { magnetURI: 'magnet:a', fileKey, isAllInlineMedia: false },
        isOffering,
        notProtected
      )
    ).toBe(true)
  })

  it('rescinds an all-inline-media offer like any other', () => {
    // The flag is written by the offering peer. What keeps media seeded is the
    // receiver's own transcript, which reaches this function as `isProtected`.
    expect(
      shouldRescindOffer(
        { magnetURI: 'magnet:a', fileKey, isAllInlineMedia: true },
        isOffering,
        notProtected
      )
    ).toBe(true)
  })

  it('spares a protected magnet even when the peer says it is not inline media', () => {
    // The flag is written by the withdrawing peer, so it cannot be what keeps
    // the receiver's own files and transcript media alive.
    expect(
      shouldRescindOffer(
        { magnetURI: 'magnet:a', fileKey, isAllInlineMedia: false },
        isOffering,
        magnetURI => magnetURI === 'magnet:a'
      )
    ).toBe(false)
  })

  it('does nothing when the offer is not being seeded', () => {
    expect(
      shouldRescindOffer(
        { magnetURI: 'magnet:a', fileKey, isAllInlineMedia: false },
        () => false,
        notProtected
      )
    ).toBe(false)
  })

  it('tolerates a missing offer', () => {
    expect(shouldRescindOffer(null, isOffering, notProtected)).toBe(false)
    expect(shouldRescindOffer(undefined, isOffering, notProtected)).toBe(false)
  })
})

describe('isOfferedByAnotherPeer', () => {
  const offers: FileOffers = {
    'peer-1': { magnetURI: 'magnet:a', fileKey, isAllInlineMedia: false },
    'peer-2': { magnetURI: 'magnet:b', fileKey, isAllInlineMedia: false },
  }

  it('is false when only the peer itself offers the magnet', () => {
    expect(isOfferedByAnotherPeer(offers, 'peer-1', 'magnet:a')).toBe(false)
  })

  it('is true when a different peer offers the same magnet', () => {
    expect(
      isOfferedByAnotherPeer(
        {
          ...offers,
          'peer-3': { magnetURI: 'magnet:a', fileKey, isAllInlineMedia: false },
        },
        'peer-1',
        'magnet:a'
      )
    ).toBe(true)
  })

  it('judges each magnet on its own', () => {
    expect(isOfferedByAnotherPeer(offers, 'peer-1', 'magnet:b')).toBe(true)
    expect(isOfferedByAnotherPeer(offers, 'peer-1', 'magnet:z')).toBe(false)
  })

  it('is false when nobody offers anything', () => {
    expect(isOfferedByAnotherPeer({}, 'peer-1', 'magnet:a')).toBe(false)
  })

  it('matches alternate magnet URI spellings of the same infohash', () => {
    const hash = 'a'.repeat(40)
    const canonical = `magnet:?xt=urn:btih:${hash}`
    const alternate = `magnet:?dn=file.bin&xt=urn:btih:${hash.toUpperCase()}`

    expect(
      isOfferedByAnotherPeer(
        {
          'peer-2': { magnetURI: canonical, fileKey, isAllInlineMedia: false },
        },
        'peer-1',
        alternate
      )
    ).toBe(true)
  })
})

describe('the offers snapshot type', () => {
  it('rejects a write at compile time', () => {
    // Each `@ts-expect-error` below *is* the assertion: `tsc` fails on an
    // unused directive, so dropping the `Readonly` breaks the build. It
    // matters because `ChatRoom.getFileOffers` hands this very object out, and
    // writing into it changes core state without the event subscribers re-read
    // on — the reference does not change, so nothing re-renders.
    const offers: FileOffers = {
      'peer-1': { magnetURI: 'magnet:a', fileKey, isAllInlineMedia: false },
    }

    // @ts-expect-error — a snapshot is not a place to add an offer
    offers['peer-2'] = {
      magnetURI: 'magnet:b',
      fileKey,
      isAllInlineMedia: false,
    }

    // @ts-expect-error — nor to replace one
    offers['peer-1'] = {
      magnetURI: 'magnet:c',
      fileKey,
      isAllInlineMedia: true,
    }

    // `readonly` leaves no runtime trace, so both writes above really land —
    // which is the point: the compiler is the only thing standing between a
    // consumer and the room's own state, so the type has to carry it.
    expect(Object.keys(offers)).toEqual(['peer-1', 'peer-2'])
  })
})
