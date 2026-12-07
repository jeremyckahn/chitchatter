import { ShellContext } from 'contexts/ShellContext'
import React, { useContext, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { RoomNameGenerator, RoomNameType } from 'core/config/roomNames'
import { routerType } from 'config/router'
import { RouterType } from 'models/router'

const roomTypePrefixes = ['public', 'private']
const roomTypePrefixesDelimitedForRegExp = roomTypePrefixes.join('|')
const rRoomNameAppPrefix =
  routerType === RouterType.HASH
    ? `^${window.location.origin}/#/(${roomTypePrefixesDelimitedForRegExp})/`
    : `^${window.location.origin}/(${roomTypePrefixesDelimitedForRegExp})/`

/**
 * A room link's path holds the room name percent-encoded, so a name taken from
 * a pasted link is decoded back to the name it stands for. A segment that is
 * not valid percent-encoding is kept as it is.
 */
const decodeRoomNameFromLink = (encodedRoomName: string): string => {
  try {
    return decodeURIComponent(encodedRoomName)
  } catch {
    return encodedRoomName
  }
}

/**
 * The room name as a single URL path segment. Without encoding, characters
 * such as `#`, `?` and `/` end the segment, so the user would join a different
 * room than the one they named, or none at all.
 */
const toRoomPathSegment = (roomName: string): string =>
  encodeURIComponent(roomName)

export const useHome = () => {
  const { setTitle } = useContext(ShellContext)
  const [roomNameType, setRoomNameType] = useState<RoomNameType>(
    RoomNameType.UUID
  )
  const [roomName, setRoomName] = useState(() =>
    RoomNameGenerator.generate(roomNameType)
  )
  const [showEmbedCode, setShowEmbedCode] = useState(false)
  const navigate = useNavigate()

  useEffect(() => {
    setTitle('Chitchatter')
  }, [setTitle])

  const handleRoomNameChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const { value } = event.target
    const roomNameAppPrefix = new RegExp(rRoomNameAppPrefix)

    setRoomName(
      roomNameAppPrefix.test(value)
        ? decodeRoomNameFromLink(value.replace(roomNameAppPrefix, ''))
        : value
    )
  }

  const handleRoomNameTypeChange = (
    _event: React.MouseEvent<HTMLElement>,
    newType: RoomNameType | null
  ) => {
    if (newType !== null) {
      setRoomNameType(newType)
      setRoomName(RoomNameGenerator.generate(newType))
    }
  }

  const regenerateRoomName = () => {
    setRoomName(RoomNameGenerator.generate(roomNameType))
  }

  const handleFormSubmit = (event: React.SyntheticEvent<HTMLFormElement>) => {
    event.preventDefault()
  }

  const handleJoinPublicRoomClick = () => {
    navigate(`/public/${toRoomPathSegment(roomName)}`)
  }

  const handleJoinPrivateRoomClick = () => {
    navigate(`/private/${toRoomPathSegment(roomName)}`)
  }

  const handleGetEmbedCodeClick = () => {
    setShowEmbedCode(true)
  }

  const handleEmbedCodeWindowClose = () => {
    setShowEmbedCode(false)
  }

  const isRoomNameValid = roomName.length > 0

  return {
    roomName,
    roomNameType,
    setRoomName,
    showEmbedCode,
    handleRoomNameChange,
    handleRoomNameTypeChange,
    regenerateRoomName,
    handleFormSubmit,
    handleJoinPublicRoomClick,
    handleJoinPrivateRoomClick,
    handleGetEmbedCodeClick,
    handleEmbedCodeWindowClose,
    isRoomNameValid,
  }
}
