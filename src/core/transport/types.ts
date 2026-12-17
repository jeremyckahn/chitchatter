import type {
  ActionProgressHandler,
  DataPayload,
  JsonValue,
  MessageAction,
  MessageContext as TrysteroMessageContext,
  SendOptions as TrysteroSendOptions,
} from '@trystero-p2p/core'

import { PeerAction } from 'core/models/network'

/**
 * Which feature registered a peer-join/leave handler. The transport keeps one
 * handler per type and fans each event out to all of them — this is what lets
 * chat, audio, video, screen share and file share each hold one handler, and
 * replace it when they register again, without clobbering the others.
 */
export enum PeerHookType {
  NEW_PEER = 'NEW_PEER',
  AUDIO = 'AUDIO',
  VIDEO = 'VIDEO',
  SCREEN = 'SCREEN',
  FILE_SHARE = 'FILE_SHARE',
}

export enum PeerStreamType {
  AUDIO = 'AUDIO',
  VIDEO = 'VIDEO',
  SCREEN = 'SCREEN',
}

export enum PeerConnectionType {
  DIRECT = 'DIRECT',
  RELAY = 'RELAY',
}

/**
 * Action names are prefixed with a namespace so that a single underlying room
 * can carry both group chat and direct messages.
 */
export enum ActionNamespace {
  GROUP = 'g',
  DIRECT_MESSAGE = 'dm',
}

/**
 * How a send is addressed: to every connected peer, or to one. Trystero also
 * takes a list of peers, but rejects the whole send if any of them has left,
 * so a send to a list could fail to reach the peers still connected.
 */
export type SendOptions = Omit<TrysteroSendOptions, 'target'> & {
  target?: string
}

export type ActionSender<T extends DataPayload> = (
  data: T,
  options?: SendOptions
) => ReturnType<MessageAction<T>['send']>

/**
 * Who a message arrived from. Trystero's own context also carries its user id
 * and roles, which chitchatter does not use: the identity peers are known by
 * here is chitchatter's own, proven by `ChatRoom`.
 */
export type MessageContext = Pick<TrysteroMessageContext, 'peerId'>

/**
 * Connects a callback to what peers send on an action.
 *
 * The data is `unknown`, whatever the action's sender is typed as: a peer runs
 * whatever client it likes, so a frame is only ever what its sender chose to
 * put on the wire. A receiver has to narrow it with a validator before using
 * it, and typing it any narrower would let the compiler wave that check off.
 */
export type ActionReceiver = (
  callback: (data: unknown, context: MessageContext) => unknown
) => void

export type ActionProgress = (fn: ActionProgressHandler) => void

/**
 * `[send, connectReceiver, onProgress, disconnectReceiver]`.
 *
 * The receiver is connect/disconnect rather than a plain callback because
 * Trystero has one action per name for the lifetime of the room, while
 * consumers come and go.
 */
export type PeerRoomAction<T extends DataPayload> = [
  ActionSender<T>,
  ActionReceiver,
  ActionProgress,
  () => void,
]

export type PeerJoinHandler = (peerId: string) => void

export type PeerLeaveHandler = (peerId: string) => void

/**
 * Receives a peer's media stream. `metadata` is whatever the sending peer
 * attached, unvalidated.
 */
export type PeerStreamHandler = (
  stream: MediaStream,
  peerId: string,
  metadata: JsonValue | undefined
) => void

/**
 * The transport surface the chat core depends on — deliberately narrower than
 * {@link TrysteroTransport}, which also carries the media-stream methods that
 * only the web app uses.
 *
 * Implemented by `TrysteroTransport` (WebRTC, production) and
 * `InMemoryTransport` (in-process, tests).
 */
export interface PeerTransport {
  /**
   * Resolves to this client's own peer id: the one other peers see its frames
   * arrive from. Identity proofs sign it, so that a proof cannot be relayed
   * through another connection. Asynchronous because Trystero derives it from
   * a key it generates when the room is joined.
   */
  getSelfId: () => Promise<string>
  makeAction: <T extends DataPayload>(
    peerAction: PeerAction,
    namespace: ActionNamespace
  ) => PeerRoomAction<T>
  onPeerJoin: (peerHookType: PeerHookType, fn: PeerJoinHandler) => void
  onPeerLeave: (peerHookType: PeerHookType, fn: PeerLeaveHandler) => void
  getPeers: () => string[]
  getPeerConnectionTypes: () => Promise<Record<string, PeerConnectionType>>
  leaveRoom: () => void
  flush: () => void
}

export type { DataPayload }
