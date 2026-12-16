import type localforage from 'localforage'
import { v4 as uuid } from 'uuid'
import type { TorrentOptions } from 'webtorrent'

import {
  DownloadLimits,
  DownloadOptions,
  DownloadOrigin,
  DownloadRejectedError,
  FileTransferAdapter,
  IdAdapter,
  LoggerAdapter,
  NotifierAdapter,
  PlatformAdapters,
  SoundAdapter,
  StorageAdapter,
} from 'core/adapters/types'
import { FileHandle } from 'core/chat/fileOffers'
import { getMagnetKey } from 'core/chat/magnetUri'
import { time } from 'core/lib/Time'
import { getSharedAudio } from 'lib/Audio'
import type { FileTransfer } from 'secure-file-transfer'

import {
  assertDownloadWithinLimits,
  ChunkStoreConstructor,
  createLimitedChunkStore,
} from 'adapters/web/limitedChunkStore'
import { FileTransferService } from 'services/FileTransfer'
import { notification } from 'services/Notification'

/**
 * Browser implementations of the core's platform adapters.
 *
 * Each one is a thin wrapper around a service the app already had; the point of
 * the indirection is that `src/core` depends on the interface rather than on
 * the Web Audio, Notification, IndexedDB and WebTorrent APIs.
 */

export const webNotifier: NotifierAdapter = {
  notify: message => notification.showNotification(message),
}

/**
 * Plays the user's chosen notification sound through the Web Audio API.
 *
 * The underlying `Audio` is shared per sound rather than owned here: this is
 * built once per room, including the direct-message room each peer gets, and an
 * `AudioContext` apiece would exhaust the browser's cap.
 */
export const createWebSound = (audioDataUrl: string): SoundAdapter => ({
  playNewMessageSound: () => getSharedAudio(audioDataUrl).play(),
})

export const createWebStorage = (
  persistedStorage: typeof localforage
): StorageAdapter => ({
  getItem: <T>(key: string) => persistedStorage.getItem<T>(key),
  setItem: <T>(key: string, value: T) => persistedStorage.setItem(key, value),
  removeItem: (key: string) => persistedStorage.removeItem(key),
})

/**
 * The slice of {@link FileTransferService} the adapter uses. Narrow so a test
 * can supply a real, typed stand-in rather than a cast one.
 */
export interface FileTransferSource {
  fileTransfer: Pick<
    FileTransfer,
    'offer' | 'download' | 'rescind' | 'rescindAll' | 'isOffering'
  >
  /** The chunk store a download kept within limits stores its data in. */
  getChunkStore: () => Promise<ChunkStoreConstructor>
}

/**
 * Hands a limited chunk store to WebTorrent.
 *
 * `@types/webtorrent` declares the store option as a plain function whose
 * options hold DOM `File`s. WebTorrent in fact constructs it with `new` and
 * passes its own torrent files (lib/torrent.js, `new this._store(...)` with
 * `files: this.files`), which is what {@link ChunkStoreConstructor} describes.
 * The two declarations do not overlap, so the bridge has to go through
 * `unknown`; it is sound because the runtime contract is the latter.
 */
const toTorrentOptions = (store: ChunkStoreConstructor): TorrentOptions => ({
  store: store as unknown as TorrentOptions['store'],
})

interface SharedMagnetRecord {
  /** Torrents this client started with `offer`, keyed by canonical magnet key. */
  originated: Set<string>
  /**
   * First reason this client started downloading each torrent, keyed by
   * canonical magnet key. Kept as the first reason recorded so a forged claim
   * arriving later cannot reclassify an existing torrent.
   */
  downloadOrigins: Map<string, DownloadOrigin>
  /**
   * Magnets that are inline media in some room's transcript, keyed by
   * canonical magnet key, with how many rooms show each. A magnet is forgotten
   * only once the last of them lets go.
   */
  inlineMedia: Map<string, number>
  /** Latest raw magnet URI handed to `fileTransfer.offer` or `download` per canonical magnet key. */
  rawByKey: Map<string, string>
}

const recordsBySource = new WeakMap<FileTransferSource, SharedMagnetRecord>()
const adaptersBySource = new WeakMap<FileTransferSource, FileTransferAdapter>()

/**
 * What this client knows about the torrents of a file transfer service.
 *
 * `createWebAdapters` runs once per room, but every room of a session shares
 * one service (and so one WebTorrent client). Keeping the record on the service
 * rather than in each adapter's closure is what lets a direct-message room see
 * the torrents the group room started, and the other way round.
 */
const getSharedMagnetRecord = (source: FileTransferSource) => {
  const existing = recordsBySource.get(source)

  if (existing) return existing

  const created: SharedMagnetRecord = {
    originated: new Set(),
    downloadOrigins: new Map(),
    inlineMedia: new Map(),
    rawByKey: new Map(),
  }

  recordsBySource.set(source, created)

  return created
}

/**
 * Encrypted file transfer over WebTorrent.
 *
 * Cached per {@link FileTransferSource} so the group room, every direct-message
 * room, and UI components on the same service share one adapter instance with a
 * stable reference across renders.
 *
 * The underlying library takes a `FileList`/`File[]`, which the core's
 * structural `FileHandle` is the minimal shape of — the web app always passes
 * real `File`s, so the cast is sound here and nowhere else.
 */
export const createWebFileTransfer = (
  fileTransferService: FileTransferSource
): FileTransferAdapter => {
  const existing = adaptersBySource.get(fileTransferService)

  if (existing) return existing

  const { fileTransfer } = fileTransferService
  const { originated, downloadOrigins, inlineMedia, rawByKey } =
    getSharedMagnetRecord(fileTransferService)

  const resolveRawMagnet = (magnetURI: string) => {
    if (fileTransfer.isOffering(magnetURI)) return magnetURI

    const known = rawByKey.get(getMagnetKey(magnetURI))

    return known && fileTransfer.isOffering(known) ? known : magnetURI
  }

  /**
   * Downloads `magnetURI` unless its files break `limits`, in which case it
   * rejects with a {@link DownloadRejectedError} once the torrent's metadata
   * is in, without downloading any content.
   *
   * The library waits for the torrent to finish, and a torrent destroyed on
   * its metadata never does, so its promise is raced against the store's
   * verdict rather than awaited alone. The losing promise never settles and is
   * collected with the torrent.
   */
  const downloadWithinLimits = async (
    magnetURI: string,
    fileKey: string,
    limits: DownloadLimits,
    { doSave, onProgress }: Pick<DownloadOptions, 'doSave' | 'onProgress'>
  ) => {
    const store = await fileTransferService.getChunkStore()

    let rejectOverLimit: (error: DownloadRejectedError) => void = () => {}

    const overLimit = new Promise<never>((_resolve, reject) => {
      rejectOverLimit = reject
    })

    const torrentOpts = toTorrentOptions(
      createLimitedChunkStore({
        limits,
        store,
        onRejected: error => rejectOverLimit(error),
      })
    )

    const files = await Promise.race([
      fileTransfer.download(magnetURI, fileKey, {
        doSave,
        onProgress,
        torrentOpts,
      }),
      overLimit,
    ])

    assertDownloadWithinLimits(files, limits)

    return files
  }

  const adapter: FileTransferAdapter = {
    offer: async (files: readonly FileHandle[], fileKey: string) => {
      const magnetURI = await fileTransfer.offer(
        files as unknown as File[],
        fileKey
      )
      const key = getMagnetKey(magnetURI)

      originated.add(key)
      rawByKey.set(key, magnetURI)

      return magnetURI
    },
    download: async (
      magnetURI: string,
      fileKey: string,
      { origin, doSave, onProgress, limits }: DownloadOptions
    ) => {
      const key = getMagnetKey(magnetURI)

      // Recorded synchronously before the download settles so a withdrawal
      // racing an in-flight download still sees it, and intentionally never
      // cleared on failure: a peer could otherwise post a duplicate inline
      // entry with a bad `fileKey` to erase an existing `INLINE_MEDIA` origin
      // and reopen #648. Only `rescind` and `rescindAll` clear recorded origins.
      if (!downloadOrigins.has(key)) {
        downloadOrigins.set(key, origin)
      }

      if (!rawByKey.has(key)) {
        rawByKey.set(key, magnetURI)
      }

      if (limits) {
        return downloadWithinLimits(magnetURI, fileKey, limits, {
          doSave,
          onProgress,
        })
      }

      const downloadOpts =
        doSave === undefined && onProgress === undefined
          ? undefined
          : { doSave, onProgress }

      return downloadOpts
        ? fileTransfer.download(magnetURI, fileKey, downloadOpts)
        : fileTransfer.download(magnetURI, fileKey)
    },
    rescind: async (magnetURI: string) => {
      const target = resolveRawMagnet(magnetURI)
      const key = getMagnetKey(magnetURI)

      // The inline-media count is left alone: it belongs to the rooms that
      // show the magnet, and each releases its own claim when it stops.
      originated.delete(key)
      downloadOrigins.delete(key)
      rawByKey.delete(key)

      await fileTransfer.rescind(target)
    },
    rescindAll: async () => {
      originated.clear()
      downloadOrigins.clear()
      inlineMedia.clear()
      rawByKey.clear()

      await fileTransfer.rescindAll()
    },
    isOffering: (magnetURI: string) =>
      fileTransfer.isOffering(resolveRawMagnet(magnetURI)),
    isOriginated: (magnetURI: string) =>
      originated.has(getMagnetKey(magnetURI)),
    getDownloadOrigin: (magnetURI: string) =>
      downloadOrigins.get(getMagnetKey(magnetURI)),
    trackInlineMedia: (magnetURI: string) => {
      const key = getMagnetKey(magnetURI)

      inlineMedia.set(key, (inlineMedia.get(key) ?? 0) + 1)
    },
    untrackInlineMedia: (magnetURI: string) => {
      const key = getMagnetKey(magnetURI)
      const count = inlineMedia.get(key)

      // Already forgotten, as after `rescindAll`: nothing left to release.
      if (count === undefined) return

      if (count > 1) {
        inlineMedia.set(key, count - 1)
      } else {
        inlineMedia.delete(key)
      }
    },
    isInlineMedia: (magnetURI: string) =>
      inlineMedia.has(getMagnetKey(magnetURI)),
  }

  adaptersBySource.set(fileTransferService, adapter)

  return adapter
}

export const webIds: IdAdapter = { uuid: () => uuid() }

export const consoleLogger: LoggerAdapter = {
  warn: (message, ...rest) => console.warn(message, ...rest),
  error: (message, ...rest) => console.error(message, ...rest),
}

export const createWebAdapters = ({
  selectedSound,
  fileTransferService,
  getUuid = uuid,
  persistedStorage,
  timeService = time,
}: {
  selectedSound: string
  fileTransferService: FileTransferService
  getUuid?: typeof uuid
  persistedStorage?: typeof localforage
  timeService?: typeof time
}): PlatformAdapters => ({
  notifier: webNotifier,
  sound: createWebSound(selectedSound),
  storage: persistedStorage
    ? createWebStorage(persistedStorage)
    : {
        getItem: async () => null,
        setItem: async <T>(_key: string, value: T) => value,
        removeItem: async () => {},
      },
  fileTransfer: createWebFileTransfer(fileTransferService),
  clock: { now: () => timeService.now() },
  ids: { uuid: () => getUuid() },
  logger: consoleLogger,
})
