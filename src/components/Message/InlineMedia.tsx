import CloseIcon from '@mui/icons-material/Close'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import ButtonBase from '@mui/material/ButtonBase'
import CircularProgress from '@mui/material/CircularProgress'
import Dialog from '@mui/material/Dialog'
import IconButton from '@mui/material/IconButton'
import Typography from '@mui/material/Typography'
import { useContext, useEffect, useRef, useState } from 'react'

import { useRoomFileTransferAdapter } from 'contexts/RoomFileTransferContext'
import { SettingsContext } from 'contexts/SettingsContext'
import { DownloadRejectionReason } from 'core/adapters/types'
import {
  getInlineMediaMimeType,
  InlineMediaMimeType,
  MAX_INLINE_MEDIA_BYTES,
} from 'core/chat/inlineMediaPolicy'
import { FileReference } from 'core/models/chat'
import { useHasBeenVisible } from 'hooks/useHasBeenVisible'

import {
  InlineMediaDownload,
  InlineMediaDownloadState,
  InlineMediaFile,
  useInlineMediaDownload,
} from './useInlineMediaDownload'

type InlineMediaProps = FileReference

interface InlineFileProps {
  file: InlineMediaFile
}

const thumbnailMaxHeight = '300px'

// Twice the default MUI Dialog margin (32px), so the full-size image never
// touches the edges of the viewport.
const imagePreviewViewportInset = '64px'

const useBlobUrl = (
  file: Pick<InlineMediaFile, 'getBlob'>,
  mimeType: InlineMediaMimeType | undefined
) => {
  const [url, setUrl] = useState<string>()
  const [didFail, setDidFail] = useState(false)

  useEffect(() => {
    setUrl(undefined)
    setDidFail(false)

    if (!mimeType) return undefined

    let isCurrent = true
    let blobUrl: string | undefined

    // Read the raw Blob from WebTorrent and rebuild it with our fixed
    // allowlisted MIME type rather than calling getBlobURL (which derives the
    // Content-Type from the peer-controlled filename).
    file.getBlob((err, rawBlob) => {
      if (err || !rawBlob) {
        if (isCurrent) setDidFail(true)
        return
      }

      if (!isCurrent) return

      const safeBlob = new Blob([rawBlob], { type: mimeType })
      const createdUrl = URL.createObjectURL(safeBlob)

      blobUrl = createdUrl
      setUrl(createdUrl)
    })

    return () => {
      isCurrent = false

      if (blobUrl) URL.revokeObjectURL(blobUrl)
    }
  }, [file, mimeType])

  return { url, didFail }
}

export const InlineFile = ({ file }: InlineFileProps) => {
  const [isImagePreviewOpen, setIsImagePreviewOpen] = useState(false)

  const { name } = file
  const fixedMimeType = getInlineMediaMimeType(name)
  const isImage = fixedMimeType?.startsWith('image/') ?? false
  const isMediaSupported =
    fixedMimeType !== undefined && file.length <= MAX_INLINE_MEDIA_BYTES

  const { url, didFail } = useBlobUrl(
    file,
    isMediaSupported ? fixedMimeType : undefined
  )

  if (!isMediaSupported) {
    return (
      <Typography sx={{ fontStyle: 'italic' }}>
        Media preview not supported
      </Typography>
    )
  }

  if (didFail) {
    return (
      <Typography sx={{ fontStyle: 'italic' }}>
        Media failed to render
      </Typography>
    )
  }

  if (!url) return null

  if (!isImage) return <audio controls src={url} />

  return (
    <>
      <ButtonBase
        onClick={() => setIsImagePreviewOpen(true)}
        aria-label={`View ${name} full size`}
        sx={{ cursor: 'zoom-in' }}
      >
        <Box
          component="img"
          src={url}
          alt={name}
          sx={{ maxWidth: '100%', maxHeight: thumbnailMaxHeight }}
        />
      </ButtonBase>
      <Dialog
        open={isImagePreviewOpen}
        onClose={() => setIsImagePreviewOpen(false)}
        maxWidth={false}
        // MUI puts aria-label on the wrapper, so it goes on the paper, which
        // has role="dialog"
        PaperProps={{ 'aria-label': `${name} preview` }}
      >
        <IconButton
          aria-label="close"
          onClick={() => setIsImagePreviewOpen(false)}
          sx={{ position: 'absolute', right: 8, top: 8 }}
        >
          <CloseIcon />
        </IconButton>
        <Box
          component="img"
          src={url}
          alt={name}
          sx={{
            display: 'block',
            maxWidth: `calc(100vw - ${imagePreviewViewportInset})`,
            maxHeight: `calc(100vh - ${imagePreviewViewportInset})`,
          }}
        />
      </Dialog>
    </>
  )
}

// The height of the loading spinner, held while media waits to be scrolled to
// so that it starting to load does not move the transcript.
const placeholderHeight = '40px'

const rejectionMessages: Record<DownloadRejectionReason, string> = {
  [DownloadRejectionReason.TOO_LARGE]: 'Media too large to show',
  [DownloadRejectionReason.TOO_MANY_FILES]: 'Too many files to show',
}

export const InlineMedia = ({ magnetURI, fileKey }: InlineMediaProps) => {
  const fileTransfer = useRoomFileTransferAdapter()
  const { getUserSettings } = useContext(SettingsContext)
  const containerRef = useRef<HTMLDivElement>(null)
  const isVisible = useHasBeenVisible(containerRef)

  const download = useInlineMediaDownload(
    fileTransfer,
    { magnetURI, fileKey },
    { isVisible, isAutoLoadEnabled: getUserSettings().autoLoadMedia }
  )

  return (
    <Box
      ref={containerRef}
      sx={{
        minHeight:
          download.state === InlineMediaDownloadState.PENDING
            ? placeholderHeight
            : undefined,
      }}
    >
      <InlineMediaView download={download} />
    </Box>
  )
}

interface InlineMediaViewProps {
  download: InlineMediaDownload
}

/** What a message shows for each stage of its media's download. */
export const InlineMediaView = ({ download }: InlineMediaViewProps) => {
  switch (download.state) {
    case InlineMediaDownloadState.PENDING:
      return null

    case InlineMediaDownloadState.NOT_REQUESTED:
      return (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          {/* Inherits the message bubble's text color, which the theme's
              primary color does not contrast with. */}
          <Button
            variant="outlined"
            size="small"
            color="inherit"
            onClick={download.load}
          >
            Load
          </Button>
          <Typography sx={{ fontStyle: 'italic' }}>
            Auto-load media is off
          </Typography>
        </Box>
      )

    case InlineMediaDownloadState.LOADING:
      return <CircularProgress variant="indeterminate" color="inherit" />

    case InlineMediaDownloadState.FAILED:
      return (
        <Typography sx={{ fontStyle: 'italic' }}>
          Media failed to load
        </Typography>
      )

    case InlineMediaDownloadState.REJECTED:
      return (
        <Typography sx={{ fontStyle: 'italic' }}>
          {rejectionMessages[download.reason]}
        </Typography>
      )

    case InlineMediaDownloadState.READY:
      return (
        <>
          {/* A share can hold two files with the same name, so the name
              alone is not a unique key. The list never reorders. */}
          {download.files.map((file, index) => (
            <InlineFile file={file} key={`${index}-${file.name}`} />
          ))}
        </>
      )
  }
}
