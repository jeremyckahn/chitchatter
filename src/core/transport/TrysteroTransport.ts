import type {
  AddMediaOptions,
  DataPayload,
  MessageAction,
  RemoveMediaOptions,
  Room,
  Unsubscribe,
} from '@trystero-p2p/core'
import { joinRoom, TorrentRoomConfig } from '@trystero-p2p/torrent'

import { sleep } from 'core/lib/sleep'
import { PeerAction } from 'core/models/network'
import {
  ActionNamespace,
  ActionProgress,
  ActionReceiver,
  ActionSender,
  MessageContext,
  PeerConnectionType,
  PeerHookType,
  PeerJoinHandler,
  PeerLeaveHandler,
  PeerRoomAction,
  PeerStreamHandler,
  PeerStreamType,
  PeerTransport,
} from 'core/transport/types'

const streamQueueAddDelay = 1000

/**
 * Whether `error` is Trystero's rejection of a send to a peer that is no
 * longer connected. Trystero types the error it rejects with as
 * `ActionError`, an `Error` with a `kind`.
 */
const isDisconnectedTargetError = (error: unknown): boolean =>
  error instanceof Error && 'kind' in error && error.kind === 'disconnected'

/**
 * The configuration this transport joins a room with. `identity` is not the
 * caller's to choose: see {@link TrysteroTransport}'s constructor.
 */
export type RoomConfig = Omit<TorrentRoomConfig, 'identity'>

/**
 * Trystero allows one action per name for the lifetime of the room, so the
 * action and the dispatcher that fans its messages out are shared by every
 * caller asking for that name. The receiver handles are not — see
 * {@link TrysteroTransport.makeAction}.
 */
interface SharedAction {
  actionObj: MessageAction<DataPayload>
  eventTarget: EventTarget
  /** Detaches the progress handler most recently set for this action. */
  stopProgress: Unsubscribe | null
}

export class TrysteroTransport implements PeerTransport {
  private room: Room

  private roomConfig: RoomConfig

  private peerJoinHandlers: Map<PeerHookType, PeerJoinHandler> = new Map()

  private peerLeaveHandlers: Map<PeerHookType, PeerLeaveHandler> = new Map()

  private peerStreamHandlers: Map<PeerStreamType, PeerStreamHandler> = new Map()

  /**
   * Which peers each join-hook type has already been told about.
   *
   * Handlers register after the room is joined (`ChatRoom` registers its own
   * in `join()`), so each one has to be given the peers that connected before
   * it existed. Recording what a hook type has already seen is what keeps a
   * handler that registers again from being told about the same peers twice.
   * The media hooks register none: they follow the peer list, not the
   * transport's peers, so as not to send media to a peer that has not
   * announced itself.
   */
  private announcedJoins: Map<PeerHookType, Set<string>> = new Map()

  private streamQueue: (() => Promise<any>)[] = []

  private isProcessingPendingStreams = false

  /**
   * Runs the queued stream operations in order. One that fails does not stop
   * the ones after it or leave the queue marked busy, which would keep every
   * later stream from ever being added. Failures are rethrown together once
   * the queue is empty. Nothing awaits the queue, so they surface as an
   * unhandled rejection, as a failed stream did before.
   */
  private processPendingStreams = async (): Promise<void> => {
    if (this.isProcessingPendingStreams) return

    this.isProcessingPendingStreams = true

    const failures: unknown[] = []

    try {
      while (this.streamQueue.length > 0) {
        const task = this.streamQueue.shift()

        try {
          await task?.()
        } catch (error) {
          failures.push(error)
        }
      }
    } finally {
      this.isProcessingPendingStreams = false
    }

    if (failures.length > 0) {
      throw new AggregateError(failures, 'Failed to add a media stream')
    }
  }

  private actions: Partial<Record<string, SharedAction>> = {}

  constructor(config: RoomConfig, roomId: string) {
    this.roomConfig = config

    // Trystero's own user identity is ephemeral, a fresh key per page load as
    // its peer id was before 0.27. Its default persists a key in IndexedDB and
    // shows the id derived from it to every peer in every room, which would
    // make one browser recognisable across rooms and visits. Chitchatter has
    // its own identity, which the user controls, and never reads Trystero's.
    this.room = joinRoom({ ...this.roomConfig, identity: 'none' }, roomId)

    this.room.onPeerJoin(({ peerId }) => {
      for (const [peerHookType, peerJoinHandler] of this.peerJoinHandlers) {
        this.markJoinAnnounced(peerHookType, peerId)
        peerJoinHandler(peerId)
      }
    })

    this.room.onPeerLeave(({ peerId }) => {
      // Forgotten on the way out, so that a peer which comes back is announced
      // again rather than treated as one we have already greeted.
      for (const announced of this.announcedJoins.values()) {
        announced.delete(peerId)
      }

      for (const [, peerLeaveHandler] of this.peerLeaveHandlers) {
        peerLeaveHandler(peerId)
      }
    })

    this.room.onPeerStream((stream, { peerId, metadata }) => {
      for (const [, peerStreamHandler] of this.peerStreamHandlers) {
        peerStreamHandler(stream, peerId, metadata)
      }
    })
  }

  /**
   * Trystero's id for this client: the peer id other peers see its frames
   * arrive from. It is derived from a key Trystero generates when the room is
   * joined, so it is only known once that key exists. It is the same for every
   * room this tab joins under one app id.
   */
  getSelfId = async (): Promise<string> => {
    const { peerId } = await this.room.getSelf()

    return peerId
  }

  flush = () => {
    this.onPeerJoinFlush()
    this.onPeerLeaveFlush()
    this.onPeerStreamFlush()
  }

  leaveRoom = () => {
    // `leave()` releases the room synchronously — a new `joinRoom` for it
    // succeeds straight away — and only its goodbye to peers is awaited.
    // Nothing here depends on that goodbye arriving, so a failure to deliver
    // it is ignored rather than left as an unhandled rejection.
    this.room.leave().catch(() => {})
    this.flush()
  }

  onPeerJoin = (peerHookType: PeerHookType, fn: PeerJoinHandler) => {
    const alreadyConnected = this.getPeers()

    this.peerJoinHandlers.set(peerHookType, fn)

    // The room is joined in this class's constructor, but handlers register
    // later: ChatRoom registers its own in join(). Without this replay a peer
    // that connects in between fires into an empty handler map and is never
    // announced to anyone, which costs the peer its metadata exchange and the
    // newcomer its transcript backfill.
    for (const peerId of alreadyConnected) {
      if (this.announcedJoins.get(peerHookType)?.has(peerId)) continue

      this.markJoinAnnounced(peerHookType, peerId)
      fn(peerId)
    }
  }

  private markJoinAnnounced = (peerHookType: PeerHookType, peerId: string) => {
    const announced = this.announcedJoins.get(peerHookType) ?? new Set<string>()

    announced.add(peerId)
    this.announcedJoins.set(peerHookType, announced)
  }

  onPeerJoinFlush = () => {
    this.peerJoinHandlers = new Map()
    this.announcedJoins = new Map()
  }

  onPeerLeave = (peerHookType: PeerHookType, fn: PeerLeaveHandler) => {
    this.peerLeaveHandlers.set(peerHookType, fn)
  }

  onPeerLeaveFlush = () => {
    this.peerLeaveHandlers = new Map()
  }

  onPeerStream = (peerStreamType: PeerStreamType, fn: PeerStreamHandler) => {
    this.peerStreamHandlers.set(peerStreamType, fn)
  }

  onPeerStreamFlush = () => {
    this.peerStreamHandlers = new Map()
  }

  getPeers = () => {
    const peers = this.room.getPeers()

    return Object.keys(peers)
  }

  getPeerConnectionTypes = async () => {
    const peers = this.room.getPeers()

    const peerConnections: Record<string, PeerConnectionType> = {}

    await Promise.all(
      Object.entries(peers).map(async ([peerId, { connection }]) => {
        // Only a peer reached through another peer has no connection of its
        // own, and that needs Trystero's `scale()` plugin, which is not used.
        if (!connection) return

        const stats = await connection.getStats()
        let selectedLocalCandidate

        // https://stackoverflow.com/a/61571171/470685
        for (const { type, state, localCandidateId } of stats.values())
          if (
            type === 'candidate-pair' &&
            state === 'succeeded' &&
            localCandidateId
          ) {
            selectedLocalCandidate = localCandidateId
            break
          }

        const isRelay =
          !!selectedLocalCandidate &&
          stats.get(selectedLocalCandidate)?.candidateType === 'relay'

        peerConnections[peerId] = isRelay
          ? PeerConnectionType.RELAY
          : PeerConnectionType.DIRECT
      })
    )

    return peerConnections
  }

  makeAction = <T extends DataPayload>(
    peerAction: PeerAction,
    namespace: ActionNamespace
  ): PeerRoomAction<T> => {
    const actionName = `${namespace}.${peerAction}`
    const eventName = `peerRoomAction.${actionName}`

    const shared =
      this.actions[actionName] ?? this.makeSharedAction(actionName, eventName)

    const { actionObj, eventTarget } = shared

    // A send aimed at a peer that has just left is dropped rather than
    // rejected. That is what Trystero did before 0.27 and what
    // `InMemoryTransport` does: a peer leaving between deciding to message it
    // and the send is ordinary, not an error for the caller to report.
    const sender: ActionSender<T> = async (data, options) => {
      try {
        await actionObj.send(data, options)
      } catch (error) {
        if (options?.target && isDisconnectedTargetError(error)) return

        throw error
      }
    }

    // Replaces the action's progress handler, as assigning Trystero's
    // `onReceiveProgress` did before 0.27 turned it into a subscription.
    const progress: ActionProgress = fn => {
      shared.stopProgress?.()
      shared.stopProgress = actionObj.onReceiveProgress(fn)
    }

    type ActionParameters = [T, MessageContext]

    // Each caller gets its own handle on the shared dispatcher. One namespace
    // can carry several rooms — a host keeps a direct-message room per peer —
    // and a single shared handle would let one room's disconnect detach
    // another room's receiver.
    let handler: ((event: CustomEventInit<ActionParameters>) => void) | null =
      null

    const connectReceiver: ActionReceiver<T> = callback => {
      handler = (event: CustomEventInit<ActionParameters>) => {
        const { detail: receiverArguments } = event

        if (typeof receiverArguments === 'undefined') {
          throw new TypeError('Invalid receiver arguments')
        }

        callback(...receiverArguments)
      }

      eventTarget.addEventListener(eventName, handler)
    }

    const detatchDispatchReceiver = () => {
      if (!handler) return

      eventTarget.removeEventListener(eventName, handler)
      handler = null
    }

    return [sender, connectReceiver, progress, detatchDispatchReceiver]
  }

  private makeSharedAction = (
    actionName: string,
    eventName: string
  ): SharedAction => {
    const actionObj = this.room.makeAction<DataPayload>(actionName)
    const eventTarget = new EventTarget()

    actionObj.onMessage((data, { peerId }) => {
      const context: MessageContext = { peerId }

      eventTarget.dispatchEvent(
        new CustomEvent(eventName, { detail: [data, context] })
      )
    })

    const shared: SharedAction = { actionObj, eventTarget, stopProgress: null }

    this.actions[actionName] = shared

    return shared
  }

  /**
   * Queues `stream` to be added for its targets. The returned promise settles,
   * never rejecting, once the add has run: the targets were fixed when it was
   * queued, so a caller whose idea of them has changed meanwhile can take the
   * stream back from the peers it no longer wants to have it.
   */
  addStream = (stream: MediaStream, options?: AddMediaOptions): Promise<void> =>
    new Promise(resolve => {
      // New streams need to be added as a delayed queue to prevent race
      // conditions on the receiver's end where streams and their metadata get
      // mixed up.
      this.streamQueue.push(
        async () => {
          try {
            await this.addStreamToConnectedPeers(stream, options)
          } finally {
            resolve()
          }
        },
        () => sleep(streamQueueAddDelay)
      )

      void this.processPendingStreams()
    })

  /**
   * Adds `stream` for the peers still connected. Trystero rejects when a peer
   * leaves while its stream is being set up, which is ordinary — the peers
   * that stayed still get the stream — so that rejection is dropped, as it is
   * for a send to a peer that has left.
   */
  private addStreamToConnectedPeers = async (
    stream: MediaStream,
    options?: AddMediaOptions
  ): Promise<void> => {
    try {
      await this.room.addStream(stream, options)
    } catch (error) {
      if (isDisconnectedTargetError(error)) return

      throw error
    }
  }

  removeStream = (stream: MediaStream, options?: RemoveMediaOptions): void => {
    this.room.removeStream(stream, options)
  }
}
