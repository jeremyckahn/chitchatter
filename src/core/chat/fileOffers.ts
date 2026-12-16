import { DownloadRejectionReason } from 'core/adapters/types'
import {
  getDownloadLimitViolation,
  getInlineMediaMimeType,
  inlineMediaDownloadLimits,
} from 'core/chat/inlineMediaPolicy'
import { isSameMagnetUri } from 'core/chat/magnetUri'
import { generateRandomBase64Url } from 'core/crypto/random'
import { FILE_KEY_BYTE_LENGTH, FileOfferMetadata } from 'core/models/chat'

/**
 * The minimum a file needs to look like for the core to reason about it. The
 * DOM `File` satisfies this, as does a plain object from a non-browser host.
 */
export interface FileHandle {
  name: string
  type: string
  size: number
}

/**
 * A fresh random key for one file offer, as unpadded base64url so it matches
 * `isFileKey`.
 *
 * Files used to be encrypted with the room id, which made every file in a
 * room only as secret as its name — readable by anyone who saw the torrent on
 * the tracker and could guess the name, and blind to a private room's
 * password. A random key that only travels over the room's peer connections
 * depends on neither.
 */
export const generateFileKey = (): string =>
  generateRandomBase64Url(FILE_KEY_BYTE_LENGTH)

const mediaTypes = ['image', 'audio', 'video']

/**
 * Formats that sit under a media type but can carry script. A host that
 * renders them from its own origin lets a peer run code there, so they are
 * always shared as plain downloads. These are Web platform MIME types, so they
 * are not modelled as an enum.
 */
const activeContentTypes = ['image/svg+xml']

/**
 * Whether a file is an image, audio or video by its MIME type, whether or not
 * it can be previewed. Active content such as SVG never counts.
 */
export const isMediaFile = ({ type }: FileHandle) => {
  // Drop any parameters ("; charset=...") so they cannot dodge the denylist
  const [mimeType = ''] = type.split(';')
  const bareMimeType = mimeType.trim().toLowerCase()
  const [topLevelType = ''] = bareMimeType.split('/')

  return (
    mediaTypes.includes(topLevelType) &&
    !activeContentTypes.includes(bareMimeType)
  )
}

/**
 * Whether a file can be rendered inline in the transcript rather than
 * downloaded: media whose extension the transcript can preview. Video and
 * formats such as MP3 or WebP cannot, so posting them inline would only make
 * every member download something they are then shown no preview of.
 */
export const isInlineMediaFile = (file: FileHandle) =>
  isMediaFile(file) && getInlineMediaMimeType(file.name) !== undefined

/**
 * How a selection of files is shared, as far as inline media goes. Generic over
 * the file type so that a caller holding real DOM `File`s gets `File`s back.
 */
export interface InlineMediaSharePlan<T extends FileHandle> {
  /**
   * The files to post into the transcript as one inline share. Empty when none
   * can be previewed, or when together they break the inline limits.
   */
  inlineFiles: readonly T[]
  /** Previewable files that were not posted inline because of `rejection`. */
  rejectedFiles: readonly T[]
  /** Which inline limit the previewable files broke together, if any. */
  rejection: DownloadRejectionReason | undefined
  /** Media files whose format cannot be previewed, so are only downloadable. */
  unpreviewableFiles: readonly T[]
}

/**
 * Decides which files of a selection go into the transcript as inline media.
 *
 * Every file is still offered for download; this only picks the inline share.
 * The previewable files of a selection go together or not at all: if together
 * they break {@link inlineMediaDownloadLimits}, none is posted inline, so the
 * receiver never has to refuse a share an honest sender made.
 */
export const planInlineMediaShare = <T extends FileHandle>(
  files: readonly T[]
): InlineMediaSharePlan<T> => {
  const previewableFiles = files.filter(isInlineMediaFile)
  const unpreviewableFiles = files.filter(
    file => isMediaFile(file) && !isInlineMediaFile(file)
  )
  const rejection =
    previewableFiles.length > 0
      ? getDownloadLimitViolation(
          previewableFiles.map(({ size }) => size),
          inlineMediaDownloadLimits
        )
      : undefined

  return rejection
    ? {
        inlineFiles: [],
        rejectedFiles: previewableFiles,
        rejection,
        unpreviewableFiles,
      }
    : {
        inlineFiles: previewableFiles,
        rejectedFiles: [],
        rejection: undefined,
        unpreviewableFiles,
      }
}

/**
 * Whether `files`, all of them, may be posted as one inline share: every file
 * can be previewed and together they keep within the inline limits.
 */
export const isEveryFileInlineMedia = (
  files: readonly FileHandle[] | null | undefined
) =>
  Boolean(
    files &&
      files.length > 0 &&
      files.every(isInlineMediaFile) &&
      getDownloadLimitViolation(
        files.map(({ size }) => size),
        inlineMediaDownloadLimits
      ) === undefined
  )

/**
 * Who is offering what, keyed by peer id.
 *
 * `Readonly` because `ChatRoom.getFileOffers` hands this very object to
 * subscribers: the offers only change through an event they re-read on, so a
 * caller writing into the snapshot would change core state invisibly — the
 * reference stays the same, and `useSyncExternalStore` never re-renders.
 */
export type FileOffers = Readonly<Record<string, FileOfferMetadata>>

export const applyFileOffer = (
  offers: FileOffers,
  peerId: string,
  metadata: FileOfferMetadata
): FileOffers => ({ ...offers, [peerId]: metadata })

export const removeFileOffer = (
  offers: FileOffers,
  peerId: string
): FileOffers => {
  const { [peerId]: _removed, ...rest } = offers

  return rest
}

/**
 * Whether a peer other than `peerId` is currently offering `magnetURI`.
 *
 * A magnet URI is a bearer identifier: the app broadcasts every file's to the
 * whole room, so anyone can name one as their own offer, and nothing in the
 * protocol distinguishes that from the real owner announcing it again (for one
 * who reconnected under a new peer id, say). So a withdrawal is not trusted to
 * end the seed while somebody else still stands behind the same file; the seed
 * ends with the last offerer.
 */
export const isOfferedByAnotherPeer = (
  offers: FileOffers,
  peerId: string,
  magnetURI: string
): boolean =>
  Object.entries(offers).some(
    ([offeringPeerId, offer]) =>
      offeringPeerId !== peerId && isSameMagnetUri(offer.magnetURI, magnetURI)
  )

/**
 * Whether an offer should be rescinded now that it has been withdrawn, replaced
 * or its peer has left.
 *
 * Nothing the offering peer wrote decides this, its `isAllInlineMedia` flag
 * included. `isProtected` is the receiver's own knowledge of what must stay
 * seeded (files it originated, anything a transcript refers to, and whatever
 * the caller adds), and it is the only thing that spares an offer here.
 * Inline media is covered that way: `ChatRoom.sendInlineMedia` posts a
 * transcript entry under a key of its own, so its torrent is not the one an
 * offer of the same file made.
 */
export const shouldRescindOffer = (
  metadata: FileOfferMetadata | undefined | null,
  isOffering: (magnetURI: string) => boolean,
  isProtected: (magnetURI: string) => boolean
): boolean =>
  Boolean(
    metadata &&
      !isProtected(metadata.magnetURI) &&
      isOffering(metadata.magnetURI)
  )
