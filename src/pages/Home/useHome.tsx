import { ShellContext } from 'contexts/ShellContext'
import React, { useContext, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { RoomNameGenerator, RoomNameType } from 'core/config/roomNames'
import { routerType } from 'config/router'
import { RouterType } from 'models/router'

type RoomType = 'public' | 'private'

/**
 * Matches the room segment of a room route. Only the first segment after the
 * room type is the room name, so a trailing slash or extra segments in a
 * pasted link don't become part of it.
 */
const rRoomRoutePath = /^\/(?:public|private)\/([^/]+)/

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

interface RoomLink {
  roomName: string
  /**
   * The link's query and fragment, such as a private room's `#secret=…` or
   * `?embed=1`. They are kept when the room is joined, as they were before
   * the room name was encoded.
   */
  suffix: string
}

/**
 * Reads the room name, query and fragment from a link to a room on this site.
 * Returns `null` for anything that isn't such a link.
 */
const parseRoomLink = (value: string): RoomLink | null => {
  let url: URL

  try {
    url = new URL(value)
  } catch {
    return null
  }

  if (url.origin !== window.location.origin) return null

  let path: string
  let suffix: string

  if (routerType === RouterType.HASH) {
    // The route is in the fragment, e.g. `#/private/room?embed=1#secret=…`
    const route = url.hash.replace(/^#/, '')
    const routeEnd = route.search(/[?#]/)

    path = routeEnd === -1 ? route : route.slice(0, routeEnd)
    suffix = routeEnd === -1 ? '' : route.slice(routeEnd)
  } else {
    path = url.pathname
    suffix = `${url.search}${url.hash}`
  }

  const encodedRoomName = path.match(rRoomRoutePath)?.[1]

  if (encodedRoomName === undefined) return null

  return { roomName: decodeRoomPathSegment(encodedRoomName), suffix }
}

/**
 * The room name as a single URL path segment. Without encoding, characters
 * such as `#`, `?` and `/` end the segment, so the user would join a different
 * room than the one they named, or none at all.
 */
const toRoomPathSegment = (roomName: string): string =>
  encodeURIComponent(roomName)

/**
 * React Router turns `%2F` in a route param into `/`, so a room page never
 * gets a `roomId` containing `%2F`: a typed name containing it would join the
 * same room as the name with `/` in its place. Such names are rejected
 * instead.
 */
const rEncodedSlash = /%2F/
const roomNameEncodedSlashError =
  'Room names can’t contain “%2F”: it opens the same room as “/”.'

export const useHome = () => {
  const { setTitle } = useContext(ShellContext)
  const [roomNameType, setRoomNameType] = useState<RoomNameType>(
    RoomNameType.UUID
  )
  const [roomName, setRoomName] = useState(() =>
    RoomNameGenerator.generate(roomNameType)
  )
  const [pastedRoomLink, setPastedRoomLink] = useState<RoomLink | null>(null)
  const [showEmbedCode, setShowEmbedCode] = useState(false)
  const navigate = useNavigate()

  useEffect(() => {
    setTitle('Chitchatter')
  }, [setTitle])

  const handleRoomNameChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const { value } = event.target
    const roomLink = parseRoomLink(value)

    setPastedRoomLink(roomLink)
    setRoomName(roomLink === null ? value : roomLink.roomName)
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

  const getRoomPath = (roomType: RoomType) => {
    // A pasted link's query and fragment belong only to the name it was
    // pasted with, not to a name the user has since edited or regenerated.
    const suffix =
      pastedRoomLink !== null && pastedRoomLink.roomName === roomName
        ? pastedRoomLink.suffix
        : ''

    return `/${roomType}/${toRoomPathSegment(roomName)}${suffix}`
  }

  const handleJoinPublicRoomClick = () => {
    navigate(getRoomPath('public'))
  }

  const handleJoinPrivateRoomClick = () => {
    navigate(getRoomPath('private'))
  }

  const handleGetEmbedCodeClick = () => {
    setShowEmbedCode(true)
  }

  const handleEmbedCodeWindowClose = () => {
    setShowEmbedCode(false)
  }

  const roomNameError = rEncodedSlash.test(roomName)
    ? roomNameEncodedSlashError
    : undefined
  const isRoomNameValid = roomName.length > 0 && roomNameError === undefined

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
    roomNameError,
  }
}
