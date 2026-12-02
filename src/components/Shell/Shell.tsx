import { AlertColor } from '@mui/material/Alert'
import Box from '@mui/material/Box'
import CssBaseline from '@mui/material/CssBaseline'
import MuiDrawer from '@mui/material/Drawer'
import Link from '@mui/material/Link'
import { ThemeProvider } from '@mui/material/styles'
import Typography from '@mui/material/Typography'
import { useWindowSize } from '@react-hook/window-size'
import {
  PropsWithChildren,
  SyntheticEvent,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { ErrorBoundary } from 'components/ErrorBoundary'
import { SharedPeerNamesProvider } from 'components/PeerNameDisplay'
import { SettingsContext } from 'contexts/SettingsContext'
import { RoomFileTransferContext } from 'contexts/RoomFileTransferContext'
import { GroupRoomRegistration, ShellContext } from 'contexts/ShellContext'
import { ChatRoomRegistry } from 'core/chat/ChatRoomRegistry'
import { TrysteroTransport } from 'core/transport/TrysteroTransport'
import {
  AudioChannelName,
  AudioState,
  Peer,
  PeerAudioChannelState,
  ScreenShareState,
  VideoState,
} from 'core/models/chat'
import {
  useChatRoomConnectionTypes,
  useChatRoomPeers,
} from 'hooks/useChatRoomState'
import { AudioChannel } from 'models/media'
import { AlertOptions, QueryParamKeys } from 'models/shell'

import { allowAdvancedRoomLinkSharing } from './constants'
import { Drawer } from './Drawer'
import {
  EnvironmentUnsupportedDialog,
  isEnvironmentSupported,
} from './EnvironmentUnsupportedDialog'
import { NotificationArea } from './NotificationArea'
import { PeerList, peerListWidth } from './PeerList'
import { QRCodeDialog } from './QRCodeDialog'
import { RoomShareDialog } from './RoomShareDialog'
import { RouteContent } from './RouteContent'
import { ServerConnectionFailureDialog } from './ServerConnectionFailureDialog'
import { ShellAppBar } from './ShellAppBar'
import { UpgradeDialog } from './UpgradeDialog'
import { useConnectionTest } from './useConnectionTest'
import { useShellTheme } from './useShellTheme'
import { useUnlistedPeerAudioMute } from './useUnlistedPeerAudioMute'

export interface ShellProps extends PropsWithChildren {
  userPeerId: string
  appNeedsUpdate: boolean
}

const queryParams = new URLSearchParams(window.location.search)

export const Shell = ({ appNeedsUpdate, children, userPeerId }: ShellProps) => {
  const { getUserSettings, updateUserSettings } = useContext(SettingsContext)
  const isEmbedded = queryParams.get(QueryParamKeys.IS_EMBEDDED) !== null

  const theme = useShellTheme()

  const [windowWidth] = useWindowSize()
  const defaultSidebarsOpen = windowWidth >= theme.breakpoints.values.lg

  const transportRef = useRef<TrysteroTransport | null>(null)
  const chatRoomRegistryRef = useRef<ChatRoomRegistry>(new ChatRoomRegistry())
  // The active group room, as React state rather than a ref, so that the tree
  // re-renders when the Room mounts and registers it.
  const [groupRoom, setGroupRoom] = useState<GroupRoomRegistration | null>(null)
  const chatRoom = groupRoom?.chatRoom ?? null
  const [isAlertShowing, setIsAlertShowing] = useState(false)
  const [isDrawerOpen, setIsDrawerOpen] = useState(defaultSidebarsOpen)
  const [isQRCodeDialogOpen, setIsQRCodeDialogOpen] = useState(false)
  const [isRoomShareDialogOpen, setIsRoomShareDialogOpen] = useState(false)
  const [alertSeverity, setAlertSeverity] = useState<AlertColor>('info')
  const [showAppBar, setShowAppBar] = useState(true)
  const [showRoomControls, setShowRoomControls] = useState(!isEmbedded)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [title, setTitle] = useState('')
  const [alertText, setAlertText] = useState('')
  const [roomId, setRoomId] = useState<string | undefined>(undefined)
  const [password, setPassword] = useState<string | undefined>(undefined)
  const [isPeerListOpen, setIsPeerListOpen] = useState(defaultSidebarsOpen)
  const [
    isServerConnectionFailureDialogOpen,
    setIsServerConnectionFailureDialogOpen,
  ] = useState(false)
  const [tabHasFocus, setTabHasFocus] = useState(true)
  const [audioChannelState, setAudioChannelState] =
    useState<PeerAudioChannelState>({
      [AudioChannelName.MICROPHONE]: AudioState.STOPPED,
      [AudioChannelName.SCREEN_SHARE]: AudioState.STOPPED,
    })
  const [videoState, setVideoState] = useState<VideoState>(VideoState.STOPPED)
  const [screenState, setScreenState] = useState<ScreenShareState>(
    ScreenShareState.NOT_SHARING
  )
  const [customUsername, setCustomUsername] = useState(
    getUserSettings().customUsername
  )
  const [peerAudioChannels, setPeerAudioChannels] = useState<
    Record<string, AudioChannel>
  >({})

  // The peer list and connection classifications are snapshots of the active
  // room's state, not copies kept in sync with it.
  const peerList = useChatRoomPeers(chatRoom)
  const peerConnectionTypes = useChatRoomConnectionTypes(chatRoom)

  useUnlistedPeerAudioMute(peerList, peerAudioChannels)

  const registerGroupRoom = useCallback(
    (registration: GroupRoomRegistration | null) => {
      chatRoomRegistryRef.current.setGroup(registration?.chatRoom ?? null)
      setGroupRoom(registration)
    },
    []
  )

  const showAlert = useCallback((message: string, options?: AlertOptions) => {
    setAlertText(message)
    setAlertSeverity(options?.severity ?? 'info')
    setIsAlertShowing(true)
  }, [])

  const { connectionTestResults } = useConnectionTest()

  const updatePeer = useCallback(
    (peerId: string, updatedProperties: Partial<Peer>) => {
      chatRoomRegistryRef.current
        .getGroup()
        ?.updatePeer(peerId, updatedProperties)
    },
    []
  )

  const shellContextValue = useMemo(
    () => ({
      isEmbedded,
      tabHasFocus,
      showRoomControls,
      setShowRoomControls,
      setTitle,
      showAlert,
      isPeerListOpen,
      setIsQRCodeDialogOpen,
      roomId,
      setRoomId,
      password,
      setPassword,
      setIsPeerListOpen,
      peerList,
      isServerConnectionFailureDialogOpen,
      setIsServerConnectionFailureDialogOpen,
      peerConnectionTypes,
      audioChannelState,
      setAudioChannelState,
      videoState,
      setVideoState,
      screenState,
      setScreenState,
      peerAudioChannels,
      setPeerAudioChannels,
      customUsername,
      setCustomUsername,
      connectionTestResults,
      updatePeer,
      chatRoom,
      registerGroupRoom,
      chatRoomRegistry: chatRoomRegistryRef.current,
      transportRef,
    }),
    [
      isEmbedded,
      isPeerListOpen,
      setIsQRCodeDialogOpen,
      roomId,
      setRoomId,
      password,
      setPassword,
      peerList,
      isServerConnectionFailureDialogOpen,
      setIsServerConnectionFailureDialogOpen,
      peerConnectionTypes,
      tabHasFocus,
      showRoomControls,
      setShowRoomControls,
      setTitle,
      showAlert,
      audioChannelState,
      setAudioChannelState,
      videoState,
      setVideoState,
      screenState,
      setScreenState,
      peerAudioChannels,
      setPeerAudioChannels,
      customUsername,
      setCustomUsername,
      connectionTestResults,
      updatePeer,
      chatRoom,
      registerGroupRoom,
    ]
  )

  const handleAlertClose = (
    _event?: SyntheticEvent | Event,
    reason?: string
  ) => {
    if (reason === 'clickaway') {
      return
    }

    setIsAlertShowing(false)
  }

  useEffect(() => {
    if (customUsername === getUserSettings().customUsername) return

    updateUserSettings({ customUsername })
  }, [customUsername, getUserSettings, updateUserSettings])

  useEffect(() => {
    document.title = title
  }, [title])

  const enterFullscreen = async () => {
    const body: any = document.body

    try {
      if (body.requestFullscreen) {
        await body.requestFullscreen()
      } else if (body.webkitRequestFullscreen) {
        await body.webkitRequestFullscreen()
      } else if (body.mozRequestFullScreen) {
        await body.mozRequestFullScreen()
      } else if (body.msRequestFullscreen) {
        await body.msRequestFullscreen()
      }
    } catch (_e) {
      // Silence harmless errors
    }
  }

  const exitFullscreen = async () => {
    const document: any = window.document

    try {
      if (document.exitFullscreen) {
        await document.exitFullscreen()
      } else if (document.webkitExitFullscreen) {
        await document.webkitExitFullscreen()
      } else if (document.mozCancelFullScreen) {
        await document.mozCancelFullScreen()
      } else if (document.msExitFullScreen) {
        await document.msExitFullScreen()
      }
    } catch (_e) {
      // Silence harmless errors
    }
  }

  useEffect(() => {
    if (isFullscreen) {
      enterFullscreen()
      setShowRoomControls(false)
      setShowAppBar(false)
    } else {
      exitFullscreen()
      setShowAppBar(true)

      if (!isEmbedded) {
        setShowRoomControls(true)
      }
    }
  }, [isFullscreen, setShowRoomControls, setShowAppBar, isEmbedded])

  useEffect(() => {
    if (isFullscreen) setShowAppBar(showRoomControls)
  }, [isFullscreen, showRoomControls, setShowAppBar])

  useEffect(() => {
    const handleFocus = () => {
      setTabHasFocus(true)
    }
    const handleBlur = () => {
      setTabHasFocus(false)
    }
    const handleFullscreen = () => {
      setIsFullscreen(!!document.fullscreenElement)
    }

    window.addEventListener('focus', handleFocus)
    window.addEventListener('blur', handleBlur)
    document.addEventListener('fullscreenchange', handleFullscreen)
    return () => {
      window.removeEventListener('focus', handleFocus)
      window.removeEventListener('blur', handleBlur)
      document.removeEventListener('fullscreenchange', handleFullscreen)
    }
  }, [])

  const handleDrawerOpen = () => {
    setIsDrawerOpen(true)
  }

  const handleDrawerClose = () => {
    setIsDrawerOpen(false)
  }

  const handlePeerListClick = () => {
    setIsPeerListOpen(!isPeerListOpen)
  }

  const copyToClipboard = async (
    content: string,
    alert: string,
    severity: AlertColor = 'success'
  ) => {
    await navigator.clipboard.writeText(content)
    shellContextValue.showAlert(alert, { severity })
  }

  const handleLinkButtonClick = async () => {
    if (
      roomId !== undefined &&
      password !== undefined &&
      allowAdvancedRoomLinkSharing
    ) {
      setIsRoomShareDialogOpen(true)
    } else {
      copyToClipboard(window.location.href, 'Current URL copied to clipboard')
    }
  }

  const handleQRCodeDialogClose = () => {
    setIsQRCodeDialogOpen(false)
  }

  const handleRoomShareDialogClose = () => {
    setIsRoomShareDialogOpen(false)
  }

  return (
    <ShellContext.Provider value={shellContextValue}>
      <SharedPeerNamesProvider>
        <ThemeProvider theme={theme}>
          <CssBaseline />
          {isEnvironmentSupported ? (
            <>
              <UpgradeDialog appNeedsUpdate={appNeedsUpdate} />
              <Box
                className="Chitchatter"
                sx={{
                  // NOTE: 100vh on mobile Safari includes the area behind the
                  // browser toolbar, which pushes the message input off screen.
                  // 100dvh tracks the visible viewport instead. 100vh stays as
                  // the fallback for browsers without dynamic viewport units.
                  height: '100vh',
                  '@supports (height: 100dvh)': {
                    height: '100dvh',
                  },
                  display: 'flex',
                  overflow: 'hidden',
                }}
              >
                <NotificationArea
                  alertSeverity={alertSeverity}
                  alertText={alertText}
                  isAlertShowing={isAlertShowing}
                  onAlertClose={handleAlertClose}
                />
                <ShellAppBar
                  onDrawerOpen={handleDrawerOpen}
                  onLinkButtonClick={handleLinkButtonClick}
                  isDrawerOpen={isEmbedded ? false : isDrawerOpen}
                  isPeerListOpen={isPeerListOpen}
                  title={title}
                  onPeerListClick={handlePeerListClick}
                  onRoomControlsClick={() =>
                    setShowRoomControls(!showRoomControls)
                  }
                  setIsQRCodeDialogOpen={setIsQRCodeDialogOpen}
                  showAppBar={showAppBar}
                  isFullscreen={isFullscreen}
                  setIsFullscreen={setIsFullscreen}
                />
                {isEmbedded ? null : (
                  <Drawer
                    isDrawerOpen={isDrawerOpen}
                    onDrawerClose={handleDrawerClose}
                  />
                )}
                <RouteContent
                  isDrawerOpen={isEmbedded ? true : isDrawerOpen}
                  isPeerListOpen={isPeerListOpen}
                  showAppBar={showAppBar}
                >
                  <ErrorBoundary>{children}</ErrorBoundary>
                </RouteContent>
                <MuiDrawer
                  sx={{
                    flexShrink: { xs: 1, sm: 0 },
                    pointerEvents: 'none',
                    width: peerListWidth,
                    '& .MuiDrawer-paper': {
                      width: peerListWidth,
                      boxSizing: 'border-box',
                    },
                    ...(isPeerListOpen && {
                      pointerEvents: 'auto',
                    }),
                  }}
                  variant="persistent"
                  anchor="right"
                  open={isPeerListOpen}
                >
                  {/* The peer list is outside the room, but the offers it lists
                  are the group room's, so it downloads them through that
                  room's own file transfer service. Its own error boundary
                  keeps a failure there, such as rendering a peer with no room
                  service provided, from taking the whole app down with it. */}
                  <ErrorBoundary>
                    <RoomFileTransferContext.Provider
                      value={groupRoom?.fileTransferService ?? null}
                    >
                      <PeerList
                        userId={userPeerId}
                        roomId={roomId}
                        onPeerListClose={handlePeerListClick}
                        peerList={peerList}
                        peerConnectionTypes={peerConnectionTypes}
                        peerAudioChannelState={audioChannelState}
                        peerAudioChannels={peerAudioChannels}
                        connectionTestResults={connectionTestResults}
                        isPrivateRoom={password !== undefined}
                      />
                    </RoomFileTransferContext.Provider>
                  </ErrorBoundary>
                  {isEmbedded ? (
                    <Typography
                      variant="caption"
                      sx={{
                        padding: '1em 1em 1.75em 1em',
                        textAlign: 'center',
                      }}
                    >
                      This conversation is powered by{' '}
                      <Link
                        href="https://github.com/jeremyckahn/chitchatter"
                        target="_blank"
                      >
                        Chitchatter
                      </Link>
                    </Typography>
                  ) : null}
                </MuiDrawer>
                <QRCodeDialog
                  isOpen={isQRCodeDialogOpen}
                  handleClose={handleQRCodeDialogClose}
                />
                <RoomShareDialog
                  isOpen={isRoomShareDialogOpen}
                  handleClose={handleRoomShareDialogClose}
                  roomId={roomId ?? ''}
                  password={password ?? ''}
                  showAlert={showAlert}
                  copyToClipboard={copyToClipboard}
                />
                <ServerConnectionFailureDialog />
              </Box>
            </>
          ) : (
            <EnvironmentUnsupportedDialog />
          )}
        </ThemeProvider>
      </SharedPeerNamesProvider>
    </ShellContext.Provider>
  )
}
