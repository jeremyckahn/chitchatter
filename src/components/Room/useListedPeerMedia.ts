import { useCallback, useEffect, useRef } from 'react'

import { Peer, StreamType } from 'core/models/chat'
import { TrysteroTransport } from 'core/transport/TrysteroTransport'
import { ActionSender, DataPayload } from 'core/transport/types'

/**
 * The part of the transport that sends media, so that a test can stand in for
 * it with something the compiler still checks.
 */
export type StreamTransport = Pick<
  TrysteroTransport,
  'addStream' | 'removeStream'
>

/** A stream, and the peers it has been sent to. */
interface SentStream {
  stream: MediaStream
  peerIds: Set<string>
}

/**
 * Sends `stream` to every peer in the peer list, and only to them: to each one
 * as it is listed, and away from each one as it leaves the list. A new stream
 * replaces the old one everywhere, and `null` stops sending.
 *
 * A peer is listed only once it has announced itself. The transport's own
 * peers include any that never do, and a stream sent to them would let a peer
 * that appears in nobody's list hear and watch the room.
 *
 * Returns the handler for a peer the transport reports gone, which forgets
 * that the peer was sent the stream. A peer that drops out and comes back
 * between two renders, so that the list never shows it leave, is then still
 * sent the stream on its new connection.
 *
 * The transport adds streams from a queue, to targets fixed when the add was
 * queued, and a removal does not cancel an add still waiting there. So once
 * an add has run, the stream is taken back from any of its targets that this
 * hook no longer counts as sent it: one that left, or left the list, while
 * the add waited could otherwise be given the stream on a new connection
 * without announcing itself again.
 */
export const useStreamToListedPeers = ({
  peerRoom,
  stream,
  streamType,
  peerList,
}: {
  peerRoom: StreamTransport
  stream: MediaStream | null | undefined
  streamType: StreamType
  peerList: readonly Peer[]
}): ((peerId: string) => void) => {
  const sent = useRef<SentStream | null>(null)

  useEffect(() => {
    const previous = sent.current

    if (previous && previous.stream !== stream) {
      if (previous.peerIds.size > 0) {
        peerRoom.removeStream(previous.stream, {
          target: [...previous.peerIds],
        })
      }

      sent.current = null
    }

    if (!stream) return

    const current = sent.current ?? { stream, peerIds: new Set<string>() }

    sent.current = current

    const listedPeerIds = new Set(peerList.map(({ peerId }) => peerId))
    const unlisted = [...current.peerIds].filter(
      peerId => !listedPeerIds.has(peerId)
    )
    const newlyListed = [...listedPeerIds].filter(
      peerId => !current.peerIds.has(peerId)
    )

    if (unlisted.length > 0) {
      peerRoom.removeStream(stream, { target: unlisted })

      for (const peerId of unlisted) current.peerIds.delete(peerId)
    }

    // One call for every peer listed since the last render, not one per peer:
    // the transport spaces out the streams it adds, so a call started in a
    // full room would otherwise reach its last peer seconds after its first.
    if (newlyListed.length > 0) {
      for (const peerId of newlyListed) current.peerIds.add(peerId)

      void peerRoom
        .addStream(stream, {
          target: newlyListed,
          metadata: { type: streamType },
        })
        .then(() => {
          const isStillSent = (peerId: string) =>
            sent.current?.stream === stream && sent.current.peerIds.has(peerId)
          const noLongerWanted = newlyListed.filter(
            peerId => !isStillSent(peerId)
          )

          if (noLongerWanted.length > 0) {
            peerRoom.removeStream(stream, { target: noLongerWanted })
          }
        })
    }
  }, [peerList, peerRoom, stream, streamType])

  return useCallback(
    (peerId: string) => {
      const current = sent.current

      if (!current?.peerIds.has(peerId)) return

      peerRoom.removeStream(current.stream, { target: peerId })
      current.peerIds.delete(peerId)
    },
    [peerRoom]
  )
}

/**
 * Wraps `send` so that it reaches each peer in the peer list, one at a time,
 * rather than every peer on the transport. For the media state a peer
 * announces alongside its streams: a peer that is not sent the streams has no
 * business knowing when they start and stop.
 *
 * The returned function keeps its identity while the list changes, so an
 * effect that calls it does not run again for every peer that comes and goes.
 */
export const useSendToListedPeers = <T extends DataPayload>(
  send: ActionSender<T>,
  peerList: readonly Peer[]
): ((data: T) => Promise<void>) => {
  const listed = useRef(peerList)

  useEffect(() => {
    listed.current = peerList
  }, [peerList])

  return useCallback(
    async (data: T) => {
      await Promise.all(
        listed.current.map(({ peerId }) => send(data, { target: peerId }))
      )
    },
    [send]
  )
}
