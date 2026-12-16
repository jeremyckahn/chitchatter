import { EventEmitter } from 'events'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { encryptedSize } from 'wormhole-crypto'

import {
  assertDownloadWithinLimits,
  ChunkStore,
  ChunkStoreOptions,
  createLimitedChunkStore,
} from 'adapters/web/limitedChunkStore'
import {
  DownloadedFile,
  DownloadRejectedError,
  DownloadRejectionReason,
} from 'core/adapters/types'
import {
  inlineMediaDownloadLimits,
  MAX_INLINE_MEDIA_BYTES,
  MAX_INLINE_MEDIA_FILES,
} from 'core/chat/inlineMediaPolicy'

const pieceLength = 16 * 1024

/** Records what it was built with, so a test can tell whether it was. */
class RecordingChunkStore implements ChunkStore {
  static instances: RecordingChunkStore[] = []

  readonly chunks = new Map<number, Uint8Array>()

  constructor(
    readonly chunkLength: number,
    readonly options: ChunkStoreOptions
  ) {
    RecordingChunkStore.instances.push(this)
  }

  put: ChunkStore['put'] = (index, chunk, callback) => {
    this.chunks.set(index, chunk)
    callback?.(null)
  }

  get: ChunkStore['get'] = (index, _options, callback) => {
    callback?.(null, this.chunks.get(index))
  }

  close: ChunkStore['close'] = callback => callback?.(null)

  destroy: ChunkStore['destroy'] = callback => callback?.(null)
}

/**
 * A torrent as the limited store sees it: an emitter of `metadata` that can be
 * destroyed. WebTorrent emits `metadata` right after building the store.
 */
class FakeTorrent extends EventEmitter {
  destroy = vi.fn()
}

/** Torrent file lengths for files of these plaintext sizes, as offered. */
const encryptedFiles = (...plaintextSizes: number[]) =>
  plaintextSizes.map(size => ({ length: encryptedSize(size) }))

const build = (files: ChunkStoreOptions['files']) => {
  const torrent = new FakeTorrent()
  const onRejected = vi.fn<(error: DownloadRejectedError) => void>()
  const LimitedChunkStore = createLimitedChunkStore({
    limits: inlineMediaDownloadLimits,
    store: RecordingChunkStore,
    onRejected,
  })
  const options: ChunkStoreOptions = {
    length: files.reduce((sum, { length }) => sum + length, 0),
    files,
    torrent,
  }
  const store = new LimitedChunkStore(pieceLength, options)

  return { torrent, onRejected, store, options }
}

afterEach(() => {
  RecordingChunkStore.instances = []
})

describe('createLimitedChunkStore', () => {
  it('passes a torrent within the limits through to the inner store', () => {
    const { torrent, onRejected, store, options } = build(
      encryptedFiles(1_000_000, 2_000_000)
    )

    torrent.emit('metadata')

    expect(onRejected).not.toHaveBeenCalled()
    expect(torrent.destroy).not.toHaveBeenCalled()
    expect(RecordingChunkStore.instances).toHaveLength(1)
    expect(RecordingChunkStore.instances[0]?.options).toBe(options)
    expect(store.chunkLength).toBe(pieceLength)
  })

  it('delegates reads and writes to the inner store', () => {
    const { store } = build(encryptedFiles(1_000))
    const chunk = new Uint8Array([1, 2, 3])
    const onGet = vi.fn()

    store.put(0, chunk)
    store.get(0, null, onGet)

    expect(RecordingChunkStore.instances[0]?.chunks.get(0)).toBe(chunk)
    expect(onGet).toHaveBeenCalledWith(null, chunk)
  })

  it('accepts files whose decrypted total is exactly the byte limit', () => {
    const half = MAX_INLINE_MEDIA_BYTES / 2
    const { onRejected } = build(encryptedFiles(half, half))

    expect(onRejected).not.toHaveBeenCalled()
  })

  it('refuses a torrent one byte over the limit without building the inner store', () => {
    const { torrent, onRejected } = build(
      encryptedFiles(MAX_INLINE_MEDIA_BYTES + 1)
    )

    expect(RecordingChunkStore.instances).toHaveLength(0)
    expect(onRejected).toHaveBeenCalledTimes(1)

    const [error] = onRejected.mock.calls[0] ?? []

    expect(error).toBeInstanceOf(DownloadRejectedError)
    expect(error).toMatchObject({
      reason: DownloadRejectionReason.TOO_LARGE,
      totalBytes: MAX_INLINE_MEDIA_BYTES + 1,
      fileCount: 1,
    })

    // WebTorrent still uses the store until the constructor returns, so the
    // torrent is destroyed on its metadata event, before any piece request.
    expect(torrent.destroy).not.toHaveBeenCalled()

    torrent.emit('metadata')

    expect(torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('refuses the reported 250 MB video', () => {
    const { onRejected } = build(encryptedFiles(250 * 1024 * 1024))

    expect(onRejected).toHaveBeenCalledWith(
      expect.objectContaining({ reason: DownloadRejectionReason.TOO_LARGE })
    )
  })

  it('refuses a torrent with too many files, however small', () => {
    const { torrent, onRejected } = build(
      encryptedFiles(
        ...Array.from({ length: MAX_INLINE_MEDIA_FILES + 1 }, () => 10)
      )
    )

    expect(onRejected).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: DownloadRejectionReason.TOO_MANY_FILES,
        fileCount: MAX_INLINE_MEDIA_FILES + 1,
      })
    )

    torrent.emit('metadata')

    expect(torrent.destroy).toHaveBeenCalledTimes(1)
  })

  it('does not let files too short to be ciphertext offset the total', () => {
    // A plaintext size computed from a 1-byte "file" is negative. Unclamped,
    // nine of them would pull an over-limit total back under the limit.
    const { onRejected } = build([
      ...encryptedFiles(MAX_INLINE_MEDIA_BYTES + 100),
      ...Array.from({ length: 9 }, () => ({ length: 1 })),
    ])

    expect(onRejected).toHaveBeenCalledWith(
      expect.objectContaining({ reason: DownloadRejectionReason.TOO_LARGE })
    )
  })

  it('keeps a refused torrent in a working store until it is destroyed', () => {
    const { store } = build(encryptedFiles(MAX_INLINE_MEDIA_BYTES + 1))
    const onGet = vi.fn()

    store.get(0, null, onGet)

    return vi.waitFor(() => {
      expect(onGet).toHaveBeenCalledWith(
        expect.objectContaining({ notFound: true })
      )
    })
  })
})

describe('assertDownloadWithinLimits', () => {
  /** A decrypted file of `length` bytes, as `download` resolves to. */
  const downloadedFile = (length: number): DownloadedFile => ({
    name: 'photo.png',
    length,
    createReadStream: async function* () {},
    getBlob: callback => callback(undefined, new Blob()),
  })

  it('passes files within the limits', () => {
    expect(() =>
      assertDownloadWithinLimits(
        [downloadedFile(MAX_INLINE_MEDIA_BYTES)],
        inlineMediaDownloadLimits
      )
    ).not.toThrow()
  })

  it('rejects files already here that break the limits', () => {
    expect(() =>
      assertDownloadWithinLimits(
        [downloadedFile(MAX_INLINE_MEDIA_BYTES), downloadedFile(1)],
        inlineMediaDownloadLimits
      )
    ).toThrow(
      expect.objectContaining({
        reason: DownloadRejectionReason.TOO_LARGE,
        totalBytes: MAX_INLINE_MEDIA_BYTES + 1,
        fileCount: 2,
      })
    )
  })
})
