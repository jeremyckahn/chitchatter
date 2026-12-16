import { detectIncognito } from 'detectincognitojs'
import IdbChunkStore from 'idb-chunk-store'
import MemoryChunkStore from 'memory-chunk-store'
import { plaintextSize } from 'wormhole-crypto'

import {
  DownloadedFile,
  DownloadLimits,
  DownloadRejectedError,
} from 'core/adapters/types'
import { getDownloadLimitViolation } from 'core/chat/inlineMediaPolicy'

/**
 * Enforces download limits inside WebTorrent, before any content arrives.
 *
 * WebTorrent learns a torrent's file list and sizes from its metadata, which
 * the infohash in the magnet URI commits to, so a peer cannot lie about them.
 * It builds the torrent's chunk store from that metadata and only starts
 * requesting pieces once the store is ready, and it supports destroying the
 * torrent in response to its `metadata` event (lib/torrent.js, `_onMetadata`).
 * A chunk store is also the one hook `secure-file-transfer` lets a caller pass
 * in, through `torrentOpts.store`. So the store is where the limits go.
 */

/** The `abstract-chunk-store` interface, as far as WebTorrent uses it. */
export interface ChunkStore {
  readonly chunkLength: number
  put: (
    index: number,
    chunk: Uint8Array,
    callback?: (error: Error | null) => void
  ) => void
  get: (
    index: number,
    options: { offset?: number; length?: number } | null | undefined,
    callback?: (error: Error | null, chunk?: Uint8Array) => void
  ) => void
  close: (callback?: (error: Error | null) => void) => void
  destroy: (callback?: (error: Error | null) => void) => void
}

/** The torrent a store is built for, as far as the limits need it. */
export interface LimitedTorrent {
  once: (event: 'metadata', listener: () => void) => unknown
  destroy: () => void
}

/**
 * What WebTorrent passes a chunk store's constructor. It passes more (a name,
 * a path), which reaches the inner store unchanged.
 */
export interface ChunkStoreOptions {
  readonly length: number
  readonly files: readonly { readonly length: number }[]
  readonly torrent: LimitedTorrent
}

export type ChunkStoreConstructor = new (
  chunkLength: number,
  options: ChunkStoreOptions
) => ChunkStore

interface LimitedChunkStoreConfig {
  limits: DownloadLimits
  /** The store to keep the torrent's data in when it is within the limits. */
  store: ChunkStoreConstructor
  /** Called, during construction, when the torrent breaks the limits. */
  onRejected: (error: DownloadRejectedError) => void
}

/**
 * The decrypted size of each file of a torrent offered by
 * `secure-file-transfer`, which encrypts every file separately.
 *
 * Clamped at zero: a crafted torrent can hold a file too short to be valid
 * ciphertext, whose plaintext size would come out negative and offset the
 * others' in the total.
 */
const getPlaintextSizes = (files: ChunkStoreOptions['files']) =>
  files.map(({ length }) => Math.max(0, plaintextSize(length)))

/**
 * A chunk store constructor that refuses torrents breaking `limits`.
 *
 * Within the limits it is a pass-through to `store`. Beyond them it destroys
 * the torrent as soon as WebTorrent announces its metadata, which is before
 * WebTorrent has requested a single piece, and keeps it in an empty in-memory
 * store meanwhile so that nothing is written to IndexedDB.
 */
export const createLimitedChunkStore = ({
  limits,
  store,
  onRejected,
}: LimitedChunkStoreConfig): ChunkStoreConstructor =>
  class LimitedChunkStore implements ChunkStore {
    private readonly inner: ChunkStore

    constructor(chunkLength: number, options: ChunkStoreOptions) {
      const { files, torrent } = options
      const fileSizes = getPlaintextSizes(files)
      const violation = getDownloadLimitViolation(fileSizes, limits)

      if (violation === undefined) {
        this.inner = new store(chunkLength, options)

        return
      }

      this.inner = new MemoryChunkStore(chunkLength, options)

      // Not destroyed here: WebTorrent goes on to use the store once this
      // constructor returns. It emits `metadata` straight after, and checks
      // whether the torrent was destroyed before verifying or requesting
      // anything.
      torrent.once('metadata', () => torrent.destroy())

      onRejected(
        new DownloadRejectedError(
          violation,
          fileSizes.reduce((sum, size) => sum + size, 0),
          files.length
        )
      )
    }

    get chunkLength() {
      return this.inner.chunkLength
    }

    put: ChunkStore['put'] = (...args) => this.inner.put(...args)

    get: ChunkStore['get'] = (...args) => this.inner.get(...args)

    close: ChunkStore['close'] = (...args) => this.inner.close(...args)

    destroy: ChunkStore['destroy'] = (...args) => this.inner.destroy(...args)
  }

let defaultChunkStore: Promise<ChunkStoreConstructor> | undefined

/**
 * The store `secure-file-transfer` would have picked: IndexedDB, or memory in
 * a private window, where IndexedDB is unavailable. A limited store replaces
 * the library's choice, so it has to make the same one.
 */
export const getDefaultChunkStore = (): Promise<ChunkStoreConstructor> => {
  defaultChunkStore ??= detectIncognito().then(({ isPrivate }) =>
    isPrivate ? MemoryChunkStore : IdbChunkStore
  )

  return defaultChunkStore
}

/**
 * Rejects files that break `limits` even though they are already here.
 *
 * A torrent this client already holds, because it offered or downloaded it
 * before, is returned without being added again, so its store is never built
 * and never checks anything. Refusing it anyway keeps the outcome of a limited
 * download the same however the torrent got here.
 */
export const assertDownloadWithinLimits = (
  files: readonly DownloadedFile[],
  limits: DownloadLimits
) => {
  const fileSizes = files.map(({ length }) => length)
  const violation = getDownloadLimitViolation(fileSizes, limits)

  if (violation === undefined) return

  throw new DownloadRejectedError(
    violation,
    fileSizes.reduce((sum, size) => sum + size, 0),
    files.length
  )
}
