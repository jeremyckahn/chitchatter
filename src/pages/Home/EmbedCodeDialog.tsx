import { PrismAsyncLight as SyntaxHighlighter } from 'react-syntax-highlighter'
import Button from '@mui/material/Button'
import Typography from '@mui/material/Typography'
import Divider from '@mui/material/Divider'
import Dialog from '@mui/material/Dialog'
import { materialDark } from 'react-syntax-highlighter/dist/esm/styles/prism'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogContentText from '@mui/material/DialogContentText'
import DialogTitle from '@mui/material/DialogTitle'
import Link from '@mui/material/Link'
import { CopyableBlock } from 'components/CopyableBlock/CopyableBlock'

import { iframeFeatureAllowList } from 'config/iframeFeatureAllowList'
import { homepageUrl } from 'config/routes'
import { ChatEmbedAttributes } from 'models/sdk'

interface EmbedCodeDialogProps {
  showEmbedCode: boolean
  handleEmbedCodeWindowClose: () => void
  roomName: string
}

// NOTE: This must be "markup", not its alias "html". PrismAsyncLight only
// registers async loaders by canonical Prism language name, so an alias is
// treated as unsupported and silently falls back to unhighlighted text.
export const embedCodeLanguage = 'markup'

const basePackageHomepage =
  import.meta.env.VITE_HOMEPAGE ?? window.location.origin
const packageHomepage = basePackageHomepage.endsWith('/')
  ? basePackageHomepage
  : `${basePackageHomepage}/`

export const EmbedCodeDialog = ({
  showEmbedCode,
  handleEmbedCodeWindowClose,
  roomName,
}: EmbedCodeDialogProps) => {
  // Encoded so that characters such as `#`, `?` and `/` stay part of the room
  // name rather than ending the path segment.
  const iframeSrc = new URL(
    `${packageHomepage}public/${encodeURIComponent(roomName)}`
  )

  iframeSrc.search = new URLSearchParams({ embed: '1' }).toString()

  const needsRootUrlAttribute =
    new URL(packageHomepage).origin !== homepageUrl.origin

  const chatRoomAttributes = {
    width: '800',
    height: '800',
    [ChatEmbedAttributes.ROOM_NAME]: roomName,
    ...(needsRootUrlAttribute && {
      [ChatEmbedAttributes.ROOT_URL]: packageHomepage,
    }),
  }

  const attributesString = Object.entries(chatRoomAttributes)
    .map(([key, value]) => `${key}="${value}"`)
    .join(' ')

  // NOTE: The script src is inaccurate in the local development environment.
  const sdkEmbedCode = `<script src="${packageHomepage}sdk.js"></script>

<chat-room ${attributesString} />`

  return (
    <Dialog open={showEmbedCode} onClose={handleEmbedCodeWindowClose}>
      <DialogTitle>Embedding Chitchatter</DialogTitle>
      <DialogContent>
        <DialogContentText
          sx={{
            mb: 2,
          }}
        >
          Copy and paste this <code>iframe</code> HTML snippet into your
          project:
        </DialogContentText>
        <CopyableBlock>
          <SyntaxHighlighter
            language={embedCodeLanguage}
            style={materialDark}
            PreTag="div"
            lineProps={{
              style: {
                wordBreak: 'break-all',
                whiteSpace: 'pre-wrap',
              },
            }}
            wrapLines={true}
          >
            {`<iframe src="${iframeSrc}" allow="${iframeFeatureAllowList.join(
              ';'
            )}" width="800" height="800" />`}
          </SyntaxHighlighter>
        </CopyableBlock>
        <Divider sx={{ my: 2 }} />
        <Typography
          variant="h3"
          sx={theme => ({
            fontSize: theme.typography.h6.fontSize,
            fontWeight: theme.typography.h6.fontWeight,
            mb: 2,
          })}
        >
          Advanced Embedding
        </Typography>
        <DialogContentText
          sx={{
            mb: 2,
          }}
        >
          As an alternative to using an <code>iframe</code>, you can use the{' '}
          <Link
            href="https://github.com/jeremyckahn/chitchatter#SDK"
            target="_blank"
          >
            Chitchatter SDK
          </Link>{' '}
          to embed a chat room as a{' '}
          <Link
            href="https://developer.mozilla.org/en-US/docs/Web/API/Web_components"
            target="_blank"
          >
            Web Component
          </Link>{' '}
          with additional configuration options:
        </DialogContentText>
        <CopyableBlock>
          <SyntaxHighlighter
            language={embedCodeLanguage}
            style={materialDark}
            PreTag="div"
            lineProps={{
              style: {
                wordBreak: 'break-all',
                whiteSpace: 'pre-wrap',
              },
            }}
            wrapLines={true}
          >
            {sdkEmbedCode}
          </SyntaxHighlighter>
        </CopyableBlock>
      </DialogContent>
      <DialogActions>
        <Button onClick={handleEmbedCodeWindowClose}>Close</Button>
      </DialogActions>
    </Dialog>
  )
}
