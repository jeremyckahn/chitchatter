import { useContext, useEffect, useMemo, useState } from 'react'
import { v4 as uuid } from 'uuid'

import { consoleLogger, createWebAdapters } from 'adapters/web'
import { ChatRoom } from 'core/chat/ChatRoom'
import { FileHandle } from 'core/chat/fileOffers'
import { encryption, PrivateRoomCredentials } from 'core/crypto/Encryption'
import { RoomConfig, TrysteroTransport } from 'core/transport/TrysteroTransport'
import { RoomContextProps } from 'contexts/RoomContext'
import { RoomFileTransferContext } from 'contexts/RoomFileTransferContext'
import { SettingsContext } from 'contexts/SettingsContext'
import { ShellContext } from 'contexts/ShellContext'
import {
  useChatRoomIsMessageSending,
  useChatRoomMessageLog,
  useChatRoomRejectedHistoryCount,
  useChatRoomPeers,
} from 'hooks/useChatRoomState'
import { time } from 'core/lib/Time'
import { FileTransferService } from 'services/FileTransfer'

import { useChatRoomNotifications } from './useChatRoomNotifications'

interface UseRoomConfig {
  roomId: string
  userId: string
  publicKey: CryptoKey
  getUuid?: typeof uuid
  encryptionService?: typeof encryption
  timeService?: typeof time
  targetPeerId?: string | null
  /**
   * Present for a private room. A public room joins the transport under its
   * own name, with the name as the signalling key.
   */
  privateRoomCredentials?: PrivateRoomCredentials
}

/**
 * Binds a {@link ChatRoom} to the React tree.
 *
 * All of the chat protocol lives in the core now; this hook's job is to build
 * the instance with web adapters, keep the component tree subscribed to it, and
 * hand the presentation concerns to `useChatRoomNotifications`.
 */
export const useRoom = (
  // The password comes from `privateRoomCredentials` instead, so that it can
  // never be passed without the transport room ID that belongs to it.
  roomConfig: Omit<RoomConfig, 'password'>,
  {
    roomId,
    userId,
    publicKey,
    targetPeerId = null,
    getUuid = uuid,
    encryptionService = encryption,
    timeService = time,
    privateRoomCredentials,
  }: UseRoomConfig
) => {
  const password = privateRoomCredentials?.secret

  const {
    setRoomId,
    setPassword,
    customUsername,
    transportRef,
    registerGroupRoom,
    chatRoomRegistry,
  } = useContext(ShellContext)

  const settingsContext = useContext(SettingsContext)
  const { privateKey, selectedSound } = settingsContext.getUserSettings()

  const isDirectMessageRoom = typeof targetPeerId === 'string'

  // What `Shell` provides around the peer list, which is where a
  // direct-message room is rendered: the group room's service. Read
  // unconditionally, as hooks must be, but only a DM room uses it.
  const groupFileTransferService = useContext(RoomFileTransferContext)

  // The core captures this instance for the lifetime of its `ChatRoom`, so it
  // is fixed once, like the `ChatRoom` below, and the instance components
  // download through (see `RoomFileTransferContext`) can never drift from the
  // one the room holds.
  //
  // The group room builds the session's one service. A direct-message room
  // adopts it, as it does the transport, rather than building a second
  // WebTorrent client: one of its own would be rescinded by nothing, since
  // only the group room's `leave()` calls `rescindAll`. Sharing is safe because
  // a DM room's eviction never stops a torrent it did not send itself (see
  // `ChatRoom.mayStopSeedingOnEviction`), and it keeps a DM `ChatRoom` reused
  // from the registry on a remount bound to the same service this hook
  // returns, as both are the group room's.
  const [fileTransferService] = useState(() => {
    if (!isDirectMessageRoom) {
      return new FileTransferService(roomConfig.rtcConfig ?? {})
    }

    if (!groupFileTransferService) {
      throw new Error(
        "A direct-message room was rendered outside the group room's RoomFileTransferContext. Render it inside the provider holding the group room's FileTransferService."
      )
    }

    return groupFileTransferService
  })

  // A direct-message room rides the group room's existing transport under a
  // separate action namespace, rather than joining the room a second time.
  //
  // A private room announces under the room ID derived from its secret, not
  // its name: see `EncryptionService.derivePrivateRoomCredentials`.
  const [transport] = useState(() => {
    if (transportRef.current) return transportRef.current

    // A direct-message room has no credentials of its own, so a transport it
    // built would announce a private room under its bare name, keyed by that
    // name: the leak the derived room ID exists to close. The group room
    // registers its file transfer service and its transport together and
    // releases them together, so this only fires in the same moment as the
    // file transfer check above, and the peer list's error boundary contains
    // it.
    if (isDirectMessageRoom) {
      throw new Error(
        "A direct-message room was rendered without the group room's transport. Render it only while the group room it belongs to is joined."
      )
    }

    return new TrysteroTransport(
      { ...roomConfig, password: password ?? roomId },
      privateRoomCredentials?.transportRoomId ?? roomId
    )
  })

  transportRef.current = transport

  const [chatRoom] = useState(() => {
    // A direct-message conversation outlives the dialog that shows it, so it is
    // taken from the registry when one already exists. This is what keeps a DM
    // transcript intact across closing and reopening the dialog.
    const existing =
      isDirectMessageRoom && targetPeerId
        ? chatRoomRegistry.getDirect(targetPeerId)
        : null

    if (existing) return existing

    const created = new ChatRoom({
      roomId,
      userId,
      customUsername,
      publicKey,
      privateKey,
      transport,
      password,
      targetPeerId,
      encryptionService,
      adapters: createWebAdapters({
        selectedSound,
        fileTransferService,
        getUuid,
        timeService,
      }),
    })

    if (isDirectMessageRoom && targetPeerId) {
      chatRoomRegistry.setDirect(targetPeerId, created)
    }

    return created
  })

  const messageLog = useChatRoomMessageLog(chatRoom)
  const rejectedHistoryCount = useChatRoomRejectedHistoryCount(chatRoom)
  const isMessageSending = useChatRoomIsMessageSending(chatRoom)
  const peerList = useChatRoomPeers(chatRoom)

  const [isShowingMessages, setIsShowingMessages] = useState(true)

  const [selfVideoStream, setSelfVideoStream] = useState<MediaStream | null>(
    null
  )
  const [peerVideoStreams, setPeerVideoStreams] = useState<
    Record<string, MediaStream>
  >({})
  const [selfScreenStream, setSelfScreenStream] = useState<MediaStream | null>(
    null
  )
  const [peerScreenStreams, setPeerScreenStreams] = useState<
    Record<string, MediaStream>
  >({})

  const showVideoDisplay = Boolean(
    selfVideoStream ||
      selfScreenStream ||
      Object.values({ ...peerVideoStreams, ...peerScreenStreams }).length > 0
  )

  // Derived, not stored: there is nothing to show but messages when no video is
  // on screen. The previous implementation set state during render to do this.
  const isShowingMessagesResolved = showVideoDisplay ? isShowingMessages : true

  // The stored flag is reset too, so that hiding the transcript during one call
  // does not silently hide it again at the start of the next one — the control
  // that would unhide it is not even on screen in between.
  useEffect(() => {
    if (!showVideoDisplay) setIsShowingMessages(true)
  }, [showVideoDisplay])

  // Given the resolved value, not the stored one: a transcript that is on
  // screen and focused should not also announce itself with a sound or a
  // desktop notification.
  const { unreadMessages } = useChatRoomNotifications(chatRoom, {
    isShowingMessages: isShowingMessagesResolved,
    isDirectMessageRoom,
  })

  useEffect(() => {
    // join() is idempotent, so a reused direct-message room is left alone.
    void chatRoom.join()
  }, [chatRoom])

  useEffect(() => {
    // Only the group room owns the transport's lifetime. A direct-message room
    // shares it and stays joined until the group room goes away, which is what
    // the registry cleanup below takes care of.
    if (isDirectMessageRoom) return

    // Registered together, so the peer list in the shell downloads this room's
    // offers through the client this room seeds and rescinds through.
    registerGroupRoom({ chatRoom, fileTransferService })

    return () => {
      registerGroupRoom(null)

      // Cleared synchronously. React can run the next room's `useState`
      // initialiser — which adopts `transportRef.current` whenever it is set —
      // before an awaited teardown would have resumed, and that room would
      // then be bound to the transport this cleanup is about to leave.
      transportRef.current = null

      // Started here but deliberately not awaited before `leaveRoom()`. Each
      // `leave()` dispatches its final typing status and detaches its
      // receivers synchronously, which is all it needs the transport for; what
      // it goes on to await is WebTorrent releasing our file offers. Gating
      // the room exit on that would leave us joined and visible to peers long
      // after the user navigated away, and joined for good if it never
      // settles.
      const leaving = Promise.all([
        chatRoomRegistry.clearDirect(),
        chatRoom.leave(),
      ])

      transport.leaveRoom()

      void leaving.catch(error => consoleLogger.error(error))
    }
  }, [
    chatRoom,
    chatRoomRegistry,
    fileTransferService,
    isDirectMessageRoom,
    registerGroupRoom,
    transport,
    transportRef,
  ])

  useEffect(() => {
    if (isDirectMessageRoom) return

    void chatRoom.setCustomUsername(customUsername)
  }, [chatRoom, customUsername, isDirectMessageRoom])

  // Reclassify connections whenever the roster changes, so the peer list's
  // direct-vs-relay indicator stays current.
  useEffect(() => {
    void chatRoom.refreshConnectionTypes()
  }, [chatRoom, peerList])

  // Guarded like the room id below. A direct-message room is rendered with no
  // password of its own — one dialog per peer, all mounted — so without this
  // it publishes `undefined` over the private room's password and the shell
  // loses the secret its share dialog is built from.
  useEffect(() => {
    if (isDirectMessageRoom) return

    setPassword(password)

    return () => {
      setPassword(undefined)
    }
  }, [password, setPassword, isDirectMessageRoom])

  useEffect(() => {
    if (isDirectMessageRoom) return

    setRoomId(roomId)

    return () => {
      setRoomId(undefined)
    }
  }, [roomId, setRoomId, isDirectMessageRoom])

  const roomContextValue: RoomContextProps = useMemo(
    () => ({
      isPrivate: chatRoom.isPrivate,
      isMessageSending,
      isShowingMessages: isShowingMessagesResolved,
      setIsShowingMessages,
      unreadMessages,
      selfVideoStream,
      setSelfVideoStream,
      peerVideoStreams,
      setPeerVideoStreams,
      selfScreenStream,
      setSelfScreenStream,
      peerScreenStreams,
      setPeerScreenStreams,
    }),
    [
      chatRoom,
      isMessageSending,
      isShowingMessagesResolved,
      unreadMessages,
      selfVideoStream,
      peerVideoStreams,
      selfScreenStream,
      peerScreenStreams,
    ]
  )

  const sendMessage = (message: string) => chatRoom.sendMessage(message)

  const handleInlineMediaUpload = (files: FileHandle[]) =>
    chatRoom.sendInlineMedia(files)

  const handleMessageChange = () => {
    if (!settingsContext.getUserSettings().showActiveTypingStatus) return

    chatRoom.notifyTyping()
  }

  return {
    chatRoom,
    fileTransferService,
    isDirectMessageRoom,
    isPrivate: chatRoom.isPrivate,
    handleInlineMediaUpload,
    handleMessageChange,
    isMessageSending,
    messageLog,
    rejectedHistoryCount,
    peerRoom: transport,
    roomContextValue,
    sendMessage,
    showVideoDisplay,
  }
}
