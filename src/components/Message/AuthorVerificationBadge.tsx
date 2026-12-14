import NoEncryptionIcon from '@mui/icons-material/NoEncryption'
import CircularProgress from '@mui/material/CircularProgress'
import Tooltip from '@mui/material/Tooltip'

import { PeerVerificationState } from 'core/models/chat'

export const unverifiedAuthorLabel =
  'The sender of this message could not be verified with public-key cryptography. They may be misrepresenting themself. Be careful with what you share.'

export const verifyingAuthorLabel = 'Attempting to verify the sender...'

export interface AuthorVerificationBadgeProps {
  verificationState: PeerVerificationState | undefined
}

/**
 * Flags a live message whose sender has not proven its identity: one from an
 * unverified sender, and one whose sender is still being checked. A verified
 * sender, this client's own messages and relayed history, whose authors
 * signed it, get no badge.
 */
export const AuthorVerificationBadge = ({
  verificationState,
}: AuthorVerificationBadgeProps) => {
  switch (verificationState) {
    case PeerVerificationState.UNVERIFIED:
      return (
        <Tooltip title={unverifiedAuthorLabel}>
          <NoEncryptionIcon
            color="error"
            fontSize="inherit"
            sx={{ verticalAlign: 'middle', ml: 0.5 }}
          />
        </Tooltip>
      )

    case PeerVerificationState.VERIFYING:
      return (
        <Tooltip title={verifyingAuthorLabel}>
          <CircularProgress
            size={10}
            sx={{ verticalAlign: 'middle', ml: 0.5 }}
          />
        </Tooltip>
      )

    case PeerVerificationState.VERIFIED:
    case undefined:
      return null
  }
}
