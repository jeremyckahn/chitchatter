import { useContext, useEffect, useMemo, useState } from 'react'
import { v4 as uuid } from 'uuid'

import { consoleLogger, createWebAdapters } from 'adapters/web'
import { ChatRoom } from 'core/chat/ChatRoom'
import { FileHandle } from 'core/chat/fileOffers'
import { encryption } from 'core/crypto/Encryption'
import { RoomConfig, TrysteroTransport } from 'core/transport/TrysteroTransport'
import { RoomContextProps } from 'contexts/RoomContext'
import { SettingsContext } from 'contexts/SettingsContext'
import { ShellContext } from 'contexts/ShellContext'
import {
  useChatRoomIsMessageSending,
  useChatRoomMessageLog,
  useChatRoomPeers,
} from 'hooks/useChatRoomState'
import { time } from 'core/lib/Time'
import { FileTransferService } from 'services/FileTransfer'

import { useChatRoomNotifications } from './useChatRoomNotifications'

/**
 * The file transfer each direct-message room was built with, so that a dialog
 * remounting onto a conversation from the registry reuses it. Weak so that a
 * conversation the registry has forgotten takes its entry with it.
 */
const directMessageFileTransfers = new WeakMap<ChatRoom, FileTransferService>()

interface UseRoomConfig {
  roomId: string
  userId: string
  publicKey: CryptoKey
  getUuid?: typeof uuid
  encryptionService?: typeof encryption
  timeService?: typeof time
  targetPeerId?: string | null
}

/**
 * Binds a {@link ChatRoom} to the React tree.
 *
 * All of the chat protocol lives in the core now; this hook's job is to build
 * the instance with web adapters, keep the component tree subscribed to it, and
 * hand the presentation concerns to `useChatRoomNotifications`.
 */
export const useRoom = (
  { password, ...roomConfig }: RoomConfig,
  {
    roomId,
    userId,
    publicKey,
    targetPeerId = null,
    getUuid = uuid,
    encryptionService = encryption,
    timeService = time,
  }: UseRoomConfig
) => {
  const {
    setRoomId,
    setPassword,
    customUsername,
    transportRef,
    registerChatRoom,
    chatRoomRegistry,
  } = useContext(ShellContext)

  const settingsContext = useContext(SettingsContext)
  const { privateKey, selectedSound } = settingsContext.getUserSettings()

  const isDirectMessageRoom = typeof targetPeerId === 'string'

  // A direct-message room rides the group room's existing transport under a
  // separate action namespace, rather than joining the room a second time.
  const [transport] = useState(
    () =>
      transportRef.current ??
      new TrysteroTransport(
        { password: password ?? roomId, ...roomConfig },
        roomId
      )
  )

  transportRef.current = transport

  // One file transfer service per room, and only one: the core captures it
  // for the lifetime of its `ChatRoom`, so a second one would offer files the
  // room cannot rescind and seed torrents nothing ever stops. Each owns a
  // WebTorrent client, so each is destroyed once its room has left — the group
  // room's by the unmount cleanup below, a direct-message room's by the
  // registry when the group room clears it.
  const [{ chatRoom, fileTransferService }] = useState(() => {
    // A direct-message conversation outlives the dialog that shows it, so it is
    // taken from the registry when one already exists. This is what keeps a DM
    // transcript intact across closing and reopening the dialog — and its file
    // transfer is taken with it, rather than a fresh WebTorrent client being
    // started for every remount and never stopped.
    const existing =
      isDirectMessageRoom && targetPeerId
        ? chatRoomRegistry.getDirect(targetPeerId)
        : null

    if (existing) {
      let existingFileTransferService = directMessageFileTransfers.get(existing)

      if (!existingFileTransferService) {
        // Unreachable from the app, which registers every direct-message room
        // through this hook; only a room registered elsewhere lacks one. Built
        // so the dialog can still download, and remembered so that later
        // remounts reuse it rather than each leaving another client running.
        // Nothing owns it, so nothing destroys it.
        existingFileTransferService = new FileTransferService(
          roomConfig.rtcConfig ?? {}
        )

        directMessageFileTransfers.set(existing, existingFileTransferService)
      }

      return {
        chatRoom: existing,
        fileTransferService: existingFileTransferService,
      }
    }

    const createdFileTransferService = new FileTransferService(
      roomConfig.rtcConfig ?? {}
    )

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
        fileTransferService: createdFileTransferService,
        getUuid,
        timeService,
      }),
    })

    if (isDirectMessageRoom && targetPeerId) {
      directMessageFileTransfers.set(created, createdFileTransferService)

      // The registry runs this once the conversation's own `leave()` settles,
      // which is when nothing it started can still need the client.
      chatRoomRegistry.setDirect(targetPeerId, created, () =>
        createdFileTransferService.destroy()
      )
    }

    return {
      chatRoom: created,
      fileTransferService: createdFileTransferService,
    }
  })

  const messageLog = useChatRoomMessageLog(chatRoom)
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

    registerChatRoom(chatRoom)

    return () => {
      registerChatRoom(null)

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
      //
      // The WebTorrent client is destroyed only once the leave has settled,
      // either way: `leave()` is what rescinds our offers through it, and a
      // client destroyed underneath that would fail the rescind. A leave that
      // never settles therefore keeps the client, but not the room, alive.
      const leaving = Promise.all([
        chatRoomRegistry.clearDirect(),
        chatRoom.leave().finally(() => fileTransferService.destroy()),
      ])

      transport.leaveRoom()

      void leaving.catch(error => consoleLogger.error(error))
    }
  }, [
    chatRoom,
    chatRoomRegistry,
    fileTransferService,
    isDirectMessageRoom,
    registerChatRoom,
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
      fileTransferService,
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
      fileTransferService,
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
    isDirectMessageRoom,
    isPrivate: chatRoom.isPrivate,
    handleInlineMediaUpload,
    handleMessageChange,
    isMessageSending,
    messageLog,
    peerRoom: transport,
    roomContextValue,
    sendMessage,
    showVideoDisplay,
  }
}
