import { PeerTransport } from 'core/transport/types'
import { PeerAction } from 'core/models/network'
import { useEffect, useRef, useState } from 'react'
import {
  ActionNamespace,
  ActionProgress,
  ActionSender,
  DataPayload,
  MessageContext,
} from 'core/transport/types'

/**
 * Sends and receives one peer action.
 *
 * What a peer sends arrives as `unknown`: `parse` has to turn it into a `T`,
 * or return `null` to have the frame dropped, before `onReceive` sees it. The
 * parser is required so that no consumer can skip the check. `T` excludes
 * `null`, which is what a parser returns for a frame it rejects.
 *
 * A peer's first rejected frame is logged and the rest are dropped quietly,
 * so that a peer sending them in a loop cannot flood the console.
 */
export const usePeerAction = <T extends NonNullable<DataPayload>>({
  peerRoom,
  peerAction,
  parse,
  onReceive,
  namespace,
}: {
  peerRoom: PeerTransport
  peerAction: PeerAction
  parse: (data: unknown) => T | null
  onReceive: (data: T, context: MessageContext) => void | Promise<void>
  namespace: ActionNamespace
}): [ActionSender<T>, ActionProgress] => {
  const [[sender, connectReceiver, progress, disconnectReceiver]] = useState(
    () => peerRoom.makeAction<T>(peerAction, namespace)
  )
  const peersWarnedAbout = useRef(new Set<string>())

  useEffect(() => {
    connectReceiver((payload, context) => {
      const data = parse(payload)

      if (data === null) {
        if (!peersWarnedAbout.current.has(context.peerId)) {
          peersWarnedAbout.current.add(context.peerId)
          console.warn(
            `Ignoring malformed ${peerAction} frames from peer ${context.peerId}`
          )
        }

        return
      }

      return onReceive(data, context)
    })

    return () => {
      disconnectReceiver()
    }
  }, [disconnectReceiver, onReceive, connectReceiver, parse, peerAction])

  return [sender, progress]
}
