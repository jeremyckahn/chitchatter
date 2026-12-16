import type { FileHandle } from 'core/chat/fileOffers'

/**
 * How the core reaches the outside world.
 *
 * Everything the chat logic needs that is not pure computation arrives through
 * one of these. The web app satisfies them with the browser APIs it already
 * used (see src/adapters/web); a terminal or test host supplies its own, or the
 * inert versions in ./noop.
 */

/**
 * Out-of-band alerting — a desktop notification on the web, nothing in a TUI.
 *
 * Nothing in `src/core` calls this yet: the web app decides what to announce in
 * `useChatRoomNotifications`, off the room's events, because wording an alert
 * is presentation. The adapter stays because that decision is the host's, and
 * a host without a `useChatRoomNotifications` of its own needs somewhere to
 * put it — but do not assume the core routes notifications through it.
 */
export interface NotifierAdapter {
  notify: (message: string) => void
}

/** @see NotifierAdapter — the same applies: the host plays the sound today. */
export interface SoundAdapter {
  playNewMessageSound: () => void
}

/** Key/value persistence. IndexedDB on the web, a config file elsewhere. */
export interface StorageAdapter {
  getItem: <T>(key: string) => Promise<T | null>
  setItem: <T>(key: string, value: T) => Promise<T>
  removeItem: (key: string) => Promise<void>
}

/** Why this client started downloading a torrent. */
export enum DownloadOrigin {
  FILE_OFFER = 'FILE_OFFER',
  INLINE_MEDIA = 'INLINE_MEDIA',
}

/**
 * The minimal shape of a downloaded file that the save and inline-media
 * preview paths consume. `WebTorrent.TorrentFile` satisfies it structurally so
 * `src/core` stays independent of WebTorrent and `secure-file-transfer`.
 */
export interface DownloadedFile {
  readonly name: string
  readonly length: number
  createReadStream: () => AsyncIterable<Uint8Array | string>
  getBlob: (
    callback: (err: string | Error | undefined, blob?: Blob) => void
  ) => void
}

/** Which of a download's {@link DownloadLimits} it broke. */
export enum DownloadRejectionReason {
  TOO_LARGE = 'TOO_LARGE',
  TOO_MANY_FILES = 'TOO_MANY_FILES',
}

/**
 * The most a download may hold. `maxBytes` counts the decrypted size of every
 * file together, so it means the same thing as the size of the files the
 * sender picked.
 */
export interface DownloadLimits {
  readonly maxBytes: number
  readonly maxFiles: number
}

/**
 * Thrown by {@link FileTransferAdapter.download} when a torrent breaks the
 * limits it was asked to keep. An adapter that can see the torrent's size
 * before any of its content (WebTorrent can, from its metadata) must refuse it
 * then, rather than after downloading it.
 */
export class DownloadRejectedError extends Error {
  override readonly name = 'DownloadRejectedError'

  constructor(
    readonly reason: DownloadRejectionReason,
    readonly totalBytes: number,
    readonly fileCount: number
  ) {
    super(
      `Download rejected (${reason}): ${fileCount} file(s), ${totalBytes} bytes`
    )
  }
}

interface BaseDownloadOptions {
  doSave?: boolean
  onProgress?: (progress: number) => void
}

/**
 * Options for {@link FileTransferAdapter.download}.
 *
 * Inline media downloads without the user asking, on every member's device, so
 * the type makes limits mandatory for it: a download of inline media without
 * them does not compile. A file offer is downloaded only when the user clicks,
 * so it may go without.
 */
export type DownloadOptions = BaseDownloadOptions &
  (
    | { origin: DownloadOrigin.INLINE_MEDIA; limits: DownloadLimits }
    | { origin: DownloadOrigin.FILE_OFFER; limits?: DownloadLimits }
  )

/**
 * Encrypted file transfer. The web app backs this with WebTorrent via
 * secure-file-transfer; a host that cannot seed torrents supplies the no-op
 * version and simply never offers files.
 */
export interface FileTransferAdapter {
  /**
   * Encrypts `files` with `fileKey` and seeds them, resolving to the magnet
   * URI that identifies them. The key is the core's to generate and share;
   * the adapter only uses it.
   */
  offer: (files: readonly FileHandle[], fileKey: string) => Promise<string>
  /**
   * Downloads and decrypts `magnetURI` using `fileKey`, recording
   * `options.origin` when the download starts if no origin has been recorded
   * for this torrent yet. Keeping the first origin recorded lets the core tell
   * whether a torrent entered this client through a file offer or an
   * inline-media entry.
   *
   * With `options.limits`, rejects with a {@link DownloadRejectedError} if the
   * files break them, without downloading their content.
   */
  download: (
    magnetURI: string,
    fileKey: string,
    options: DownloadOptions
  ) => Promise<readonly DownloadedFile[]>
  rescind: (magnetURI: string) => Promise<void>
  rescindAll: () => Promise<void>
  isOffering: (magnetURI: string) => boolean
  /**
   * Whether this client started seeding `magnetURI` itself through `offer`, as
   * opposed to re-seeding it after downloading it from someone else.
   *
   * It is the adapter's to answer, not a room's, because the adapter is shared:
   * a group room and each direct-message room offer and rescind through the one
   * instance, so only it sees every torrent this client started. A peer's say-so
   * must never stop one of these.
   */
  isOriginated: (magnetURI: string) => boolean
  /**
   * The first {@link DownloadOrigin} recorded when this client started
   * downloading `magnetURI`, or `undefined` if it has not downloaded it (or
   * has since rescinded it).
   */
  getDownloadOrigin: (magnetURI: string) => DownloadOrigin | undefined
  /**
   * Records that `magnetURI` is inline media in one more room's transcript,
   * and {@link untrackInlineMedia} releases that room's claim once it has left
   * the transcript. A room calls each once per magnet, however many entries
   * show it.
   *
   * Inline media is meant to outlive its sender: every peer that received it
   * keeps seeding it for as long as it is in a transcript. Each room only sees
   * its own transcript, but they share this adapter, so the record lives here
   * for eviction in one room to know whether another room still shows the
   * magnet. It is counted per room, so one room letting go does not erase a
   * magnet another still shows. {@link rescindAll} forgets every magnet;
   * {@link rescind} leaves the counts to the rooms that hold them, and an
   * untrack of a magnet already forgotten does nothing.
   */
  trackInlineMedia: (magnetURI: string) => void
  untrackInlineMedia: (magnetURI: string) => void
  /** Whether any room's transcript refers to `magnetURI` as inline media. */
  isInlineMedia: (magnetURI: string) => boolean
}

/** Injectable so tests can control time instead of waiting for it. */
export interface ClockAdapter {
  now: () => number
}

export interface IdAdapter {
  uuid: () => string
}

export interface LoggerAdapter {
  warn: (message: string, ...rest: unknown[]) => void
  error: (message: string, ...rest: unknown[]) => void
}

export interface PlatformAdapters {
  notifier: NotifierAdapter
  sound: SoundAdapter
  storage: StorageAdapter
  fileTransfer: FileTransferAdapter
  clock: ClockAdapter
  ids: IdAdapter
  logger: LoggerAdapter
}
