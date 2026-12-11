import {
  ChangeEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
  SyntheticEvent,
} from 'react'
import { useNavigate } from 'react-router-dom'
import Alert from '@mui/material/Alert'
import Button from '@mui/material/Button'
import CircularProgress from '@mui/material/CircularProgress'
import InputAdornment from '@mui/material/InputAdornment'
import IconButton from '@mui/material/IconButton'
import TextField from '@mui/material/TextField'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogContentText from '@mui/material/DialogContentText'
import DialogTitle from '@mui/material/DialogTitle'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'
import Visibility from '@mui/icons-material/Visibility'
import VisibilityOff from '@mui/icons-material/VisibilityOff'

import {
  generatePassphrase,
  getPasswordStrength,
  PasswordStrength,
} from 'core/crypto/passphrase'
import { useDelayedFlag } from 'hooks/useDelayedFlag'
import { QueryParamKeys } from 'models/shell'

export const unlockFailedMessage = "Couldn't unlock the room. Please try again."

export const weakPasswordMessage =
  "This password looks weak: anyone who sees the room's connection traffic could guess it offline."

export const passphraseGeneratorHint =
  'Only for starting a new room: send the passphrase to the people you invite. If you are joining a room, enter the password you were given instead.'

const passphraseGeneratorHintId = 'password-prompt-generator-hint'

interface PasswordPromptProps {
  isOpen: boolean
  /**
   * Called with the entered password. Deriving the room secret from it is
   * deliberately slow, so the prompt stays in a pending state until the
   * returned promise settles, and shows an error if it rejects.
   */
  onPasswordEntered: (password: string) => Promise<void>
  /** Context shown above the form, e.g. why a room link wasn't enough. */
  notice?: string
  /**
   * Offers to fill the field with a generated passphrase. Leave it off where
   * the user must be joining an existing room, since a new password would
   * leave them alone in it with no error shown.
   */
  showPassphraseGenerator?: boolean
}

export const PasswordPrompt = ({
  isOpen,
  onPasswordEntered,
  notice,
  showPassphraseGenerator = false,
}: PasswordPromptProps) => {
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [isUnlocking, setIsUnlocking] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | undefined>()
  const showProgress = useDelayedFlag(isUnlocking)

  // A successful unlock unmounts the prompt before the pending state is
  // cleared, so the cleanup must not touch state after that.
  const isMounted = useRef(true)

  useEffect(() => {
    isMounted.current = true

    return () => {
      isMounted.current = false
    }
  }, [])

  // The field is disabled while unlocking, which drops focus. Hand it back once
  // a failed attempt re-enables it, so the user can retype straight away.
  const passwordInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (errorMessage !== undefined && !isUnlocking) {
      passwordInputRef.current?.focus()
    }
  }, [errorMessage, isUnlocking])

  const queryParams = useMemo(
    () => new URLSearchParams(window.location.search),
    []
  )

  const isEmbedded = queryParams.has(QueryParamKeys.IS_EMBEDDED)

  const navigate = useNavigate()

  const handleFormSubmit = async (event: SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault()

    // Ignore repeat submissions (Enter pressed twice, a double tap) while a
    // derivation is already running.
    if (isUnlocking || password.length === 0) return

    setIsUnlocking(true)
    setErrorMessage(undefined)

    try {
      await onPasswordEntered(password)
    } catch (error) {
      console.error(error)
      if (isMounted.current) setErrorMessage(unlockFailedMessage)
    } finally {
      if (isMounted.current) setIsUnlocking(false)
    }
  }

  const handleClickShowPassword = () => {
    setShowPassword(!showPassword)
  }

  const handlePasswordChange = (e: ChangeEvent<HTMLInputElement>) => {
    setPassword(e.target.value)
    setErrorMessage(undefined)
  }

  // A generated passphrase has to reach the other peers out of band, so it is
  // shown in clear text to make it easy to copy.
  const handleGeneratePassphraseClick = () => {
    setPassword(generatePassphrase())
    setShowPassword(true)
    setErrorMessage(undefined)
  }

  const handleGoBackClick = () => {
    navigate(-1)
  }

  // Weak passwords are only warned about, never refused: every peer has to
  // enter the same password, including in rooms that already use a weak one.
  const isWeakPassword =
    password.length > 0 &&
    getPasswordStrength(password) === PasswordStrength.WEAK

  const passwordToggleLabel = showPassword ? 'Hide password' : 'Show password'

  return (
    <Dialog open={isOpen}>
      <form onSubmit={handleFormSubmit}>
        <DialogTitle>Room Password</DialogTitle>
        <DialogContent>
          {notice && (
            <Alert severity="info" sx={{ mb: 2 }}>
              {notice}
            </Alert>
          )}
          <DialogContentText sx={{ mb: 2 }}>
            You will only be able to connect to room peers that enter the same
            password. Due to the decentralized nature of Chitchatter, it is
            impossible to know if the password you enter will match the password
            entered by other peers.
          </DialogContentText>
          <DialogContentText sx={{ mb: 2 }}>
            If there is a mismatch, you will be in the room but be unable to
            connect to others. An error will not be shown.
          </DialogContentText>
          <TextField
            autoFocus
            margin="dense"
            id="password"
            label="Password"
            type={showPassword ? 'text' : 'password'}
            fullWidth
            variant="outlined"
            value={password}
            onChange={handlePasswordChange}
            inputRef={passwordInputRef}
            disabled={isUnlocking}
            error={errorMessage !== undefined}
            helperText={errorMessage}
            InputProps={{
              endAdornment: (
                <InputAdornment position="end">
                  <Tooltip title={passwordToggleLabel}>
                    <IconButton
                      aria-label={passwordToggleLabel}
                      onClick={handleClickShowPassword}
                    >
                      {showPassword ? <Visibility /> : <VisibilityOff />}
                    </IconButton>
                  </Tooltip>
                </InputAdornment>
              ),
            }}
          />
          {isWeakPassword && (
            <Alert severity="warning" sx={{ mt: 1 }}>
              {weakPasswordMessage}
            </Alert>
          )}
          {showPassphraseGenerator && (
            <>
              <Button
                onClick={handleGeneratePassphraseClick}
                disabled={isUnlocking}
                aria-describedby={passphraseGeneratorHintId}
                sx={{ mt: 1 }}
              >
                Generate passphrase
              </Button>
              <Typography
                id={passphraseGeneratorHintId}
                variant="body2"
                color="text.secondary"
              >
                {passphraseGeneratorHint}
              </Typography>
            </>
          )}
        </DialogContent>
        <DialogActions>
          {!isEmbedded && (
            <Button
              color="secondary"
              onClick={handleGoBackClick}
              disabled={isUnlocking}
            >
              Go back
            </Button>
          )}
          <Button
            type="submit"
            disabled={password.length === 0 || isUnlocking}
            startIcon={
              showProgress ? (
                <CircularProgress size={16} color="inherit" />
              ) : undefined
            }
          >
            {showProgress ? 'Unlocking room…' : 'Submit'}
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  )
}
