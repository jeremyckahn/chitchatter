import { useEffect, useState } from 'react'

import {
  DownloadedFile,
  DownloadOrigin,
  DownloadRejectedError,
  DownloadRejectionReason,
  FileTransferAdapter,
} from 'core/adapters/types'
import { inlineMediaDownloadLimits } from 'core/chat/inlineMediaPolicy'
import { FileReference } from 'core/models/chat'

export enum InlineMediaDownloadState {
  /** Not on screen yet, so not downloading. */
  PENDING = 'PENDING',
  /** On screen, but auto-loading is off and the user has not asked for it. */
  NOT_REQUESTED = 'NOT_REQUESTED',
  LOADING = 'LOADING',
  READY = 'READY',
  FAILED = 'FAILED',
  /** Refused before downloading, for breaking the inline media limits. */
  REJECTED = 'REJECTED',
}

/** The part of a downloaded file that rendering it needs. */
export type InlineMediaFile = Pick<
  DownloadedFile,
  'name' | 'length' | 'getBlob'
>

export type InlineMediaDownload =
  | { state: InlineMediaDownloadState.PENDING }
  | { state: InlineMediaDownloadState.NOT_REQUESTED; load: () => void }
  | { state: InlineMediaDownloadState.LOADING }
  | {
      state: InlineMediaDownloadState.READY
      files: readonly InlineMediaFile[]
    }
  | { state: InlineMediaDownloadState.FAILED }
  | {
      state: InlineMediaDownloadState.REJECTED
      reason: DownloadRejectionReason
    }

/** What the download has come to once it has started. */
type StartedDownload = Extract<
  InlineMediaDownload,
  {
    state:
      | InlineMediaDownloadState.LOADING
      | InlineMediaDownloadState.READY
      | InlineMediaDownloadState.FAILED
      | InlineMediaDownloadState.REJECTED
  }
>

export interface InlineMediaDownloadConditions {
  /** Whether the message is, or has been, on screen. */
  isVisible: boolean
  /** The user's "Auto-load media" setting. */
  isAutoLoadEnabled: boolean
}

/**
 * Downloads and decrypts the inline media a message refers to, once the
 * message is on screen and either auto-loading is on or the user asks.
 *
 * Inline media arrives from any peer in the room, and every member downloads
 * it, so nothing starts before it is wanted: a newcomer handed the room's
 * history only fetches what they scroll to. Once started, a download carries
 * on even if the message scrolls away or the setting changes.
 *
 * The download keeps to {@link inlineMediaDownloadLimits}. A peer that ignored
 * them on its side gets a refusal rather than every member's bandwidth: that
 * is the REJECTED state, which never retries.
 *
 * A download can also fail: the key a peer sent may not decrypt the torrent (a
 * malformed or hostile peer), or the data may be corrupt. That has to end the
 * loading state. Left unhandled, the rejection escaped the effect and the
 * message showed a spinner forever.
 *
 * Takes only the slice of {@link FileTransferAdapter} it uses, so a test can
 * hand it a typed stand-in rather than a cast one.
 */
export const useInlineMediaDownload = (
  fileTransfer: Pick<FileTransferAdapter, 'download'>,
  { magnetURI, fileKey }: FileReference,
  { isVisible, isAutoLoadEnabled }: InlineMediaDownloadConditions
): InlineMediaDownload => {
  const [isRequested, setIsRequested] = useState(false)
  const shouldStart = isVisible && (isAutoLoadEnabled || isRequested)

  // Latched, so a download that has started is not abandoned when the message
  // scrolls away. Initialized from the first render's answer and updated during
  // render (rather than in an effect) so that a message that is wanted at once
  // renders once, not twice.
  const [isStarted, setIsStarted] = useState(shouldStart)

  if (shouldStart && !isStarted) setIsStarted(true)

  const [download, setDownload] = useState<StartedDownload>({
    state: InlineMediaDownloadState.LOADING,
  })

  useEffect(() => {
    if (!isStarted) return undefined

    // Set false on cleanup, so a download that settles after the message has
    // gone (or after its reference changed) does not update stale state.
    let isCurrent = true

    // Only a changed reference has anything to reset. The first run finds the
    // initial LOADING state, and replacing it with an equal object would
    // render every message twice for nothing.
    setDownload(previous =>
      previous.state === InlineMediaDownloadState.LOADING
        ? previous
        : { state: InlineMediaDownloadState.LOADING }
    )

    fileTransfer
      .download(magnetURI, fileKey, {
        origin: DownloadOrigin.INLINE_MEDIA,
        limits: inlineMediaDownloadLimits,
      })
      .then(
        files => {
          if (isCurrent) {
            setDownload({ state: InlineMediaDownloadState.READY, files })
          }
        },
        (error: unknown) => {
          if (error instanceof DownloadRejectedError) {
            console.warn('Inline media was refused', error)

            if (isCurrent) {
              setDownload({
                state: InlineMediaDownloadState.REJECTED,
                reason: error.reason,
              })
            }

            return
          }

          console.error('Inline media could not be downloaded', error)

          if (isCurrent) setDownload({ state: InlineMediaDownloadState.FAILED })
        }
      )

    return () => {
      isCurrent = false
    }
  }, [fileTransfer, magnetURI, fileKey, isStarted])

  if (isStarted) return download

  if (isVisible) {
    return {
      state: InlineMediaDownloadState.NOT_REQUESTED,
      load: () => setIsRequested(true),
    }
  }

  return { state: InlineMediaDownloadState.PENDING }
}
