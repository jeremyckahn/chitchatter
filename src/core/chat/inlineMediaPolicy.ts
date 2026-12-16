import { DownloadLimits, DownloadRejectionReason } from 'core/adapters/types'

/**
 * What may be shown inline in a transcript, and how much of it a peer can make
 * every other member download without being asked.
 *
 * Inline media downloads as soon as its message is on screen, so these limits
 * are the only thing standing between one peer's share and every member's
 * disk, bandwidth and battery. The sender applies them to decide what to post
 * inline, and the receiver applies them again before downloading, because a
 * peer does not have to run this code.
 */

/**
 * The most bytes one inline share may hold, counting every file in it. Decimal
 * megabytes, as file managers report them.
 */
export const MAX_INLINE_MEDIA_BYTES = 25 * 1000 * 1000

/** The most files one inline share may hold. */
export const MAX_INLINE_MEDIA_FILES = 10

export const inlineMediaDownloadLimits: DownloadLimits = {
  maxBytes: MAX_INLINE_MEDIA_BYTES,
  maxFiles: MAX_INLINE_MEDIA_FILES,
}

// NOTE: These filename extensions are based on render-media, the upstream
// library used to embed media files:
// https://github.com/feross/render-media/blob/a445b2ab90fcd4a248552d32027b2bc6a02600c8/index.js#L15-L72
//
// SECURITY: Keep this map restricted to inert raster image and audio MIME
// types. Files come from untrusted peers and their blob URLs live in the app's
// own origin, so a format that can carry script runs with full access to the
// app's storage when opened in its own tab. Active formats such as `.svg`
// (`image/svg+xml`), `.html`, `.xml`, and `.pdf` must stay out of this map.
export const inlineImageMimeTypes = {
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
} as const satisfies Readonly<Record<`.${string}`, `image/${string}`>>

export const inlineAudioMimeTypes = {
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.oga': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
} as const satisfies Readonly<Record<`.${string}`, `audio/${string}`>>

export const inlineMediaMimeTypes = {
  ...inlineImageMimeTypes,
  ...inlineAudioMimeTypes,
} as const

export type InlineMediaMimeType =
  (typeof inlineMediaMimeTypes)[keyof typeof inlineMediaMimeTypes]

const isInlineMediaExtension = (
  ext: string
): ext is keyof typeof inlineMediaMimeTypes =>
  Object.hasOwn(inlineMediaMimeTypes, ext)

const getNormalizedExtension = (fileName: string): string => {
  const lastDotIndex = fileName.lastIndexOf('.')

  if (lastDotIndex <= 0) return ''

  return fileName.slice(lastDotIndex).toLowerCase()
}

/**
 * The fixed MIME type a file is rendered with, or `undefined` if its extension
 * is not one that can be previewed inline.
 */
export const getInlineMediaMimeType = (
  fileName: string
): InlineMediaMimeType | undefined => {
  const extension = getNormalizedExtension(fileName)

  return isInlineMediaExtension(extension)
    ? inlineMediaMimeTypes[extension]
    : undefined
}

/**
 * Which of `limits` a set of files breaks, or `undefined` if it fits. The file
 * count is checked first, so a share that breaks both reports the cheaper
 * check.
 *
 * Takes sizes rather than files so that the sender (with real files) and the
 * receiver (with sizes from torrent metadata) apply exactly the same rule.
 */
export const getDownloadLimitViolation = (
  fileSizes: readonly number[],
  { maxBytes, maxFiles }: DownloadLimits
): DownloadRejectionReason | undefined => {
  if (fileSizes.length > maxFiles) return DownloadRejectionReason.TOO_MANY_FILES

  const totalBytes = fileSizes.reduce((sum, size) => sum + size, 0)

  if (totalBytes > maxBytes) return DownloadRejectionReason.TOO_LARGE

  return undefined
}
