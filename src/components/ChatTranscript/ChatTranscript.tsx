import { useRef, useEffect, useState, useContext } from 'react'
import Box, { BoxProps } from '@mui/material/Box'
import Divider from '@mui/material/Divider'
import Typography from '@mui/material/Typography'
import useTheme from '@mui/material/styles/useTheme'

import {
  Message as IMessage,
  InlineMedia,
  isMessageReceived,
  PeerVerificationState,
} from 'core/models/chat'
import { Message } from 'components/Message'
import { ShellContext } from 'contexts/ShellContext'

export interface ChatTranscriptProps extends BoxProps {
  messageLog: Array<IMessage | InlineMedia>
  userId: string
  /**
   * How many entries of the history peers handed over were turned away, as
   * malformed or not signed by the author they name.
   */
  rejectedHistoryCount?: number
}

export const historyDividerLabel = 'Messages above were sent before you joined'

export const getRejectedHistoryLabel = (count: number) =>
  count === 1
    ? '1 earlier message could not be verified and was hidden'
    : `${count} earlier messages could not be verified and were hidden`

/**
 * Where the history this client was handed on joining ends and what it saw
 * live begins. Relayed history is signed by its authors, but the peer that
 * relayed it may have left messages out, so it is set apart rather than
 * flagged message by message.
 */
const HistoryDivider = () => (
  <Divider className="HistoryDivider" sx={{ clear: 'both', my: 1 }}>
    <Typography variant="caption" color="text.secondary">
      {historyDividerLabel}
    </Typography>
  </Divider>
)

/**
 * Tells the user that some of the history a peer handed over was turned away.
 * That only happens when a peer is tampering with it, so it is not hidden.
 */
const RejectedHistoryNotice = ({ count }: { count: number }) => (
  <Typography
    className="RejectedHistoryNotice"
    role="status"
    variant="caption"
    color="warning.main"
    sx={{ clear: 'both', display: 'block', textAlign: 'center', my: 1 }}
  >
    {getRejectedHistoryLabel(count)}
  </Typography>
)

const getAuthorVerificationState = (message: IMessage | InlineMedia) =>
  isMessageReceived(message) ? message.authorVerificationState : undefined

const isRelayed = (message: IMessage | InlineMedia) =>
  isMessageReceived(message) && message.isRelayed === true

export const ChatTranscript = ({
  messageLog,
  userId,
  rejectedHistoryCount = 0,
  sx,
}: ChatTranscriptProps) => {
  const { showRoomControls } = useContext(ShellContext)
  const theme = useTheme()
  const boxRef = useRef<HTMLDivElement>(null)
  const [previousMessageLogLength, setPreviousMessageLogLength] = useState(0)
  // Messages replaced whole by a notice, author line and all. The message
  // after one starts a run of its own, or it would show under the last author
  // line above it, which may be someone else's.
  const [unrenderedMessageIds, setUnrenderedMessageIds] = useState<
    ReadonlySet<string>
  >(() => new Set())

  const markUnrendered = (messageId: string) => {
    setUnrenderedMessageIds(ids =>
      ids.has(messageId) ? ids : new Set([...ids, messageId])
    )
  }

  useEffect(() => {
    const { current: boxEl } = boxRef

    if (!boxEl) return

    const { scrollHeight, clientHeight, scrollTop, children } = boxEl
    const scrollTopMax = scrollHeight - clientHeight

    const lastChild = children[children.length - 1]

    if (!lastChild) return

    const lastChildHeight = lastChild.clientHeight
    const previousScrollTopMax = scrollTopMax - lastChildHeight

    // Accounts for rounding errors in layout calculations
    const marginBuffer = 1

    const wasPreviouslyScrolledToBottom =
      Math.ceil(scrollTop) >= Math.ceil(previousScrollTopMax) - marginBuffer
    const wasMessageLogPreviouslyEmpty = previousMessageLogLength === 0
    const shouldScrollToLatestMessage =
      wasPreviouslyScrolledToBottom || wasMessageLogPreviouslyEmpty

    if (
      shouldScrollToLatestMessage &&
      // scrollTo is not defined in the unit test environment
      'scrollTo' in boxEl
    ) {
      boxEl.scrollTo({ top: scrollTopMax })
    }
  }, [messageLog, previousMessageLogLength])

  useEffect(() => {
    setPreviousMessageLogLength(messageLog.length)
  }, [messageLog.length])

  const transcriptMaxWidth = theme.breakpoints.values.md
  const transcriptPaddingX = `(50% - ${
    transcriptMaxWidth / 2
  }px) - ${theme.spacing(1)}`
  const transcriptMinPadding = theme.spacing(1)

  return (
    <Box
      ref={boxRef}
      className="ChatTranscript"
      sx={[
        {
          display: 'flex',
          flexDirection: 'column',
          flexGrow: 1,
          overflow: 'auto',
          pb: transcriptMinPadding,
          pt: showRoomControls ? theme.spacing(10) : theme.spacing(2),
          px: `max(${transcriptPaddingX}, ${transcriptMinPadding})`,
          transition: `padding-top ${theme.transitions.duration.short}ms ${theme.transitions.easing.easeInOut}`,
          width: '100%',
        },
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      {rejectedHistoryCount > 0 && !messageLog.some(isRelayed) && (
        <RejectedHistoryNotice count={rejectedHistoryCount} />
      )}
      {messageLog.map((message, idx) => {
        const previousMessage = messageLog[idx - 1]
        const nextMessage = messageLog[idx + 1]
        const isLastOfHistory =
          isRelayed(message) &&
          (nextMessage === undefined || !isRelayed(nextMessage))

        // A run of messages shares one author line, which carries the
        // sender's verification badge. Two peers can be listed under the same
        // user id, one verified and one not, so a change in verification
        // starts a new run as well. A message from an unverified sender always
        // gets its own line and badge, so that none of them passes for one
        // from the verified user that shares its name. Relayed history, which
        // the divider sets apart, never shares a run with a live message. A
        // message that could not be rendered shows no author line, so it
        // cannot lend one to the message after it.
        const isFirstMessageInGroup =
          previousMessage === undefined ||
          unrenderedMessageIds.has(previousMessage.id) ||
          previousMessage.authorId !== message.authorId ||
          getAuthorVerificationState(previousMessage) !==
            getAuthorVerificationState(message) ||
          isRelayed(previousMessage) !== isRelayed(message)

        return (
          // This wrapper div is necessary for accurate layout calculations
          // when new messages cause the transcript to scroll to the bottom.
          <div key={message.id}>
            <Message
              message={message}
              userId={userId}
              onRenderFailure={() => {
                markUnrendered(message.id)
              }}
              showAuthor={
                isFirstMessageInGroup ||
                getAuthorVerificationState(message) ===
                  PeerVerificationState.UNVERIFIED
              }
            />
            {isLastOfHistory && (
              <>
                <HistoryDivider />
                {rejectedHistoryCount > 0 && (
                  <RejectedHistoryNotice count={rejectedHistoryCount} />
                )}
              </>
            )}
          </div>
        )
      })}
    </Box>
  )
}
