import { HTMLAttributes } from 'react'
import { PrismAsyncLight as SyntaxHighlighter } from 'react-syntax-highlighter'
import YouTube from 'react-youtube'
import Box from '@mui/material/Box'
import Tooltip from '@mui/material/Tooltip'
import Typography, { TypographyProps } from '@mui/material/Typography'
import Link, { LinkProps } from '@mui/material/Link'
import styled from '@mui/material/styles/styled'
import { materialDark } from 'react-syntax-highlighter/dist/esm/styles/prism'
import Markdown, { ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'

import {
  InlineMedia as I_InlineMedia,
  Message as IMessage,
  isMessageReceived,
  isInlineMedia,
  PeerVerificationState,
} from 'core/models/chat'
import {
  PeerNameDisplay,
  SharedPeerNameBadge,
  peerFingerprintLabel,
} from 'components/PeerNameDisplay'
import {
  getPeerFingerprint,
  isMessageAuthorKeyProven,
} from 'core/names/peerNames'
import { CopyableBlock } from 'components/CopyableBlock/CopyableBlock'
import { ErrorBoundary } from 'components/ErrorBoundary'

import { AuthorVerificationBadge } from './AuthorVerificationBadge'
import { InlineMedia } from './InlineMedia'

const StyledMarkdown = styled(Markdown)({})

export interface MessageProps {
  message: IMessage | I_InlineMedia
  showAuthor: boolean
  userId: string
  /**
   * Called when the whole message, author line included, fails to render and
   * is replaced by a notice. The transcript uses it to give the next message
   * an author line of its own, since this one no longer shows its author.
   */
  onRenderFailure?: () => void
}

const typographyFactory =
  (overrides: TypographyProps) => (args: HTMLAttributes<HTMLElement>) => {
    return <Typography {...args} {...overrides} />
  }

const linkFactory =
  (overrides: LinkProps) => (args: HTMLAttributes<HTMLElement>) => {
    return <Link {...args} {...overrides} />
  }

const componentMap = {
  h1: typographyFactory({ variant: 'h1' }),
  h2: typographyFactory({ variant: 'h2' }),
  h3: typographyFactory({ variant: 'h3' }),
  h4: typographyFactory({ variant: 'h4' }),
  h5: typographyFactory({ variant: 'h5' }),
  h6: typographyFactory({ variant: 'h6' }),
  p: typographyFactory({ variant: 'body1' }),
  a: linkFactory({
    variant: 'body1',
    underline: 'always',
    color: 'primary.contrastText',
    target: '_blank',
    rel: 'noopener noreferrer',
  }),
  // https://github.com/remarkjs/react-markdown#use-custom-components-syntax-highlight
  code({
    node,
    className,
    children,
    style,
    ...props
  }: HTMLAttributes<HTMLElement> & ExtraProps) {
    const match = /language-(\w+)/.exec(className || '')

    return match ? (
      <CopyableBlock>
        <SyntaxHighlighter
          children={String(children).replace(/\n$/, '')}
          language={match[1]}
          style={materialDark}
          PreTag="div"
          {...props}
        />
      </CopyableBlock>
    ) : (
      <code className={className} {...props}>
        {children}
      </code>
    )
  },
}

const spaceNeededForSideDateTooltip = 850

const getYouTubeVideoId = (videoUrl: string) => {
  const trimmedMessage = videoUrl.trim()

  const matchArray =
    trimmedMessage.match(/https:\/\/www.youtube.com\/watch\?v=(\S{8,})$/) ||
    trimmedMessage.match(/https:\/\/youtu.be\/(\S{8,})$/)

  return matchArray?.pop()
}

const isYouTubeLink = (message: IMessage) => {
  return typeof getYouTubeVideoId(message.text) === 'string'
}

/** What a bubble holds: inline media, a YouTube embed or Markdown text. */
const MessageContent = ({ message }: { message: IMessage | I_InlineMedia }) => {
  if (isInlineMedia(message)) {
    return (
      <InlineMedia magnetURI={message.magnetURI} fileKey={message.fileKey} />
    )
  }

  if (isYouTubeLink(message)) {
    return <YouTube videoId={getYouTubeVideoId(message.text)} />
  }

  return (
    <StyledMarkdown
      components={componentMap}
      remarkPlugins={[remarkGfm]}
      sx={{
        '& pre': {
          overflow: 'auto',
        },
        '& ol': {
          pl: 2,
          listStyleType: 'decimal',
        },
        '& ul': {
          pl: 2,
          listStyleType: 'disc',
        },
      }}
    >
      {message.text}
    </StyledMarkdown>
  )
}

export const unrenderableMessageText = "This message couldn't be displayed."
export const unrenderableMessageNotice = "A message couldn't be displayed"

/**
 * Shown inside the bubble when its content throws, so the author line,
 * verification badge and time stay. Nothing of the message or the error is
 * shown: either may hold text a peer chose.
 */
const UnrenderableMessageContent = () => (
  <Typography variant="body1" sx={{ fontStyle: 'italic' }}>
    {unrenderableMessageText}
  </Typography>
)

/** Shown in place of the whole message when even its frame throws. */
const UnrenderableMessage = () => (
  <Typography
    variant="caption"
    display="block"
    sx={{
      textAlign: 'center',
      color: 'text.secondary',
      clear: 'both',
      py: 0.5,
    }}
  >
    {unrenderableMessageNotice}
  </Typography>
)

const MessageView = ({
  message,
  showAuthor,
  userId,
}: Omit<MessageProps, 'onRenderFailure'>) => {
  let backgroundColor: string

  if (message.authorId === userId) {
    backgroundColor = isMessageReceived(message)
      ? 'primary.main'
      : 'primary.light'
  } else {
    backgroundColor = 'secondary.main'
  }

  const authorVerificationState = isMessageReceived(message)
    ? message.authorVerificationState
    : undefined

  const isAuthorUnverified =
    authorVerificationState === PeerVerificationState.UNVERIFIED

  // Only an author that has proven it holds the key can be vouched for by the
  // key's fingerprint. An unverified or still-verifying sender may name any
  // user id, and showing that id's fingerprint would lend it weight.
  const isAuthorKeyProven = isMessageAuthorKeyProven(message, userId)

  const authorFingerprint = isAuthorKeyProven
    ? getPeerFingerprint(message.authorId)
    : null

  // Each bubble carries the cue, not just the author line its run shares.
  let outline = 'none'
  let outlineColor = 'transparent'

  if (isAuthorUnverified) {
    outline = '2px dashed'
    outlineColor = 'error.main'
  }

  return (
    <Box className="Message">
      {showAuthor && (
        <Typography
          variant="caption"
          display="block"
          sx={{
            textAlign: message.authorId === userId ? 'right' : 'left',
          }}
        >
          <Tooltip
            title={
              authorFingerprint === null
                ? ''
                : `${peerFingerprintLabel}: ${authorFingerprint}`
            }
          >
            {/* A Tooltip anchors to its child by ref, which PeerNameDisplay does not forward. */}
            <Box component="span">
              <PeerNameDisplay>{message.authorId}</PeerNameDisplay>
            </Box>
          </Tooltip>
          <SharedPeerNameBadge userId={message.authorId} />
          <AuthorVerificationBadge
            verificationState={authorVerificationState}
          />
        </Typography>
      )}
      <Tooltip
        placement={
          window.innerWidth >= spaceNeededForSideDateTooltip ? 'left' : 'top'
        }
        title={String(
          Intl.DateTimeFormat(undefined, {
            dateStyle: 'short',
            timeStyle: 'short',
          }).format(message.timeSent)
        )}
      >
        <Box
          sx={{
            color:
              message.authorId === userId
                ? 'primary.contrastText'
                : 'secondary.contrastText',
            backgroundColor,
            margin: 0.5,
            padding: '0.5em 0.75em',
            borderRadius: 6,
            float: message.authorId === userId ? 'right' : 'left',
            transition: 'background-color 1s',
            wordBreak: 'break-word',
            outline,
            outlineColor,
          }}
          maxWidth="85%"
        >
          <ErrorBoundary fallback={<UnrenderableMessageContent />}>
            <MessageContent message={message} />
          </ErrorBoundary>
        </Box>
      </Tooltip>
    </Box>
  )
}

/**
 * One message of the transcript. A message that fails to render is replaced on
 * its own rather than taking the room down with it: its content first, and the
 * whole message only if its author line or bubble throws too.
 */
export const Message = ({ onRenderFailure, ...props }: MessageProps) => (
  <ErrorBoundary fallback={<UnrenderableMessage />} onError={onRenderFailure}>
    <MessageView {...props} />
  </ErrorBoundary>
)
