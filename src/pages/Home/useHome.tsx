import { ShellContext } from 'contexts/ShellContext'
import React, { useContext, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { RoomNameGenerator, RoomNameType } from 'core/config/roomNames'
import { routerType } from 'config/router'
import { RouterType } from 'models/router'

enum RoomType {
  PUBLIC = 'public',
  PRIVATE = 'private',
}

/**
 * Matches the room segment of a room route. Only the first segment after the
 * room type is the room name, so a trailing slash or extra segments in a
 * pasted link don't become part of it.
 */
const rRoomRoutePath = new RegExp(
  `^/(?:${Object.values(RoomType).join('|')})/([^/]+)`
)

/**
 * Decodes a room link's path segment the way React Router builds the
 * `roomId` param from it: the segment is percent-decoded, and any `%2F` left
 * after that becomes `/` as well. The result is the `roomId` the room page
 * would read for that link. A segment that is not valid percent-encoding is
 * kept as it is.
 */
const decodeRoomPathSegment = (segment: string): string => {
  try {
    return decodeURIComponent(segment).replace(/%2F/g, '/')
  } catch {
    return segment
  }
}

/**
 * Reads the room name from a link to a room on this site. The link's query and
 * fragment, such as a private room's `#secret=…`, are dropped: only the name
 * goes into the room name field. Returns `null` for anything that isn't such a
 * link.
 */
const parseRoomNameFromLink = (value: string): string | null => {
  let url: URL

  try {
    url = new URL(value)
  } catch {
    return null
  }

  if (url.origin !== window.location.origin) return null

  // With the hash router, the route is in the fragment, e.g.
  // `#/private/room?embed=1#secret=…`; the room name ends at its `?` or `#`.
  const path =
    routerType === RouterType.HASH
      ? url.hash.replace(/^#/, '').split(/[?#]/)[0]
      : url.pathname
  const encodedRoomName = path?.match(rRoomRoutePath)?.[1]

  return encodedRoomName === undefined
    ? null
    : decodeRoomPathSegment(encodedRoomName)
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

    setRoomName(parseRoomNameFromLink(value) ?? value)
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

  const getRoomPath = (roomType: RoomType) =>
    `/${roomType}/${toRoomPathSegment(roomName)}`

  const handleJoinPublicRoomClick = () => {
    navigate(getRoomPath(RoomType.PUBLIC))
  }

  const handleJoinPrivateRoomClick = () => {
    navigate(getRoomPath(RoomType.PRIVATE))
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
