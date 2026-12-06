import { afterEach, describe, expect, it, vi } from 'vitest'

import { PeerAction } from 'core/models/network'
import { TrysteroTransport } from 'core/transport/TrysteroTransport'
import { ActionNamespace, PeerHookType } from 'core/transport/types'

/**
 * These tests drive `TrysteroTransport` against a stub of Trystero's `Room`.
 *
 * The real transport cannot be exercised in process — it wants WebRTC and a
 * tracker — but its handler bookkeeping can be, and that bookkeeping is where a
 * lost `onPeerJoin` cost PR #616 a round of red CI: the room is joined in the
 * constructor while handlers register later, so a peer that connects in between
 * has to be replayed, exactly once per hook type.
 */

type StubMessageHandler = (
  data: unknown,
  context: { peerId: string; userId: string; roles: string[] }
) => void

type StubProgressHandler = (progress: number, context: unknown) => void

interface StubAction {
  send: ReturnType<typeof vi.fn>
  messageHandlers: Set<StubMessageHandler>
  progressHandlers: Set<StubProgressHandler>
  onMessage: (handler: StubMessageHandler) => () => void
  onReceiveProgress: (handler: StubProgressHandler) => () => void
}

const stub = vi.hoisted(() => {
  type PeerContext = { peerId: string; userId: string }

  /**
   * Subscribes `handler` to `handlers` and returns the unsubscribe function,
   * as every Trystero `on*` method does since 0.27.
   */
  const subscribe = <T>(handlers: Set<T>, handler: T) => {
    handlers.add(handler)

    return () => {
      handlers.delete(handler)
    }
  }

  const createStubRoom = () => {
    const peers: Record<string, { connection: null }> = {}
    const actions = new Map<string, StubAction>()
    const joinHandlers = new Set<(context: PeerContext) => void>()
    const leaveHandlers = new Set<(context: PeerContext) => void>()

    const room = {
      onPeerJoin: (handler: (context: PeerContext) => void) =>
        subscribe(joinHandlers, handler),
      onPeerLeave: (handler: (context: PeerContext) => void) =>
        subscribe(leaveHandlers, handler),
      onPeerStream: () => () => {},
      getSelf: async () => ({ peerId: 'self-peer-id' }),
      getPeers: () => peers,
      // Trystero has one action per name per room, and this transport asks for
      // each name only once, so a second call for a name is a bug.
      makeAction: (name: string) => {
        if (actions.has(name)) {
          throw new Error(`Action ${name} was already made`)
        }

        const messageHandlers = new Set<StubMessageHandler>()
        const progressHandlers = new Set<StubProgressHandler>()

        const action: StubAction = {
          send: vi.fn(async () => {}),
          messageHandlers,
          progressHandlers,
          onMessage: handler => subscribe(messageHandlers, handler),
          onReceiveProgress: handler => subscribe(progressHandlers, handler),
        }

        actions.set(name, action)

        return action
      },
      leave: vi.fn(async () => {}),
      addStream: vi.fn(async () => {}),
      removeStream: vi.fn(),
    }

    return {
      room,
      actions,
      connectPeer: (peerId: string) => {
        peers[peerId] = { connection: null }
        for (const handler of joinHandlers) handler({ peerId, userId: 'user' })
      },
      disconnectPeer: (peerId: string) => {
        delete peers[peerId]
        for (const handler of leaveHandlers) handler({ peerId, userId: 'user' })
      },
      receive: (name: string, data: unknown, peerId: string) => {
        for (const handler of actions.get(name)?.messageHandlers ?? []) {
          handler(data, { peerId, userId: 'user', roles: [] })
        }
      },
    }
  }

  const state: { current: ReturnType<typeof createStubRoom> } = {
    current: createStubRoom(),
  }

  return {
    createStubRoom,
    state,
    joinRoom: vi.fn(() => state.current.room),
  }
})

vi.mock('@trystero-p2p/torrent', () => ({
  joinRoom: stub.joinRoom,
}))

const createTransport = () => {
  stub.state.current = stub.createStubRoom()

  // The config is only passed through to the mocked `joinRoom`.
  const transport = new TrysteroTransport(
    { appId: 'test' } as never,
    'test-room'
  )

  return { transport, trysteroRoom: stub.state.current }
}

const makeAction = (transport: TrysteroTransport) =>
  transport.makeAction<{ text: string }>(
    PeerAction.MESSAGE,
    ActionNamespace.DIRECT_MESSAGE
  )

const actionName = `${ActionNamespace.DIRECT_MESSAGE}.${PeerAction.MESSAGE}`

describe('TrysteroTransport', () => {
  it("reports Trystero's id for this client as its self id", async () => {
    const { transport } = createTransport()

    await expect(transport.getSelfId()).resolves.toBe('self-peer-id')
  })

  it("joins with an ephemeral Trystero identity, whatever the caller's config", () => {
    createTransport()

    // A persisted identity would show every peer, in every room, the same id
    // for this browser.
    expect(stub.joinRoom).toHaveBeenLastCalledWith(
      expect.objectContaining({ appId: 'test', identity: 'none' }),
      'test-room'
    )
  })

  it('tells a leave handler which peer left', () => {
    const { transport, trysteroRoom } = createTransport()
    const onLeave = vi.fn()

    transport.onPeerLeave(PeerHookType.NEW_PEER, onLeave)
    trysteroRoom.connectPeer('bob')
    trysteroRoom.disconnectPeer('bob')

    expect(onLeave).toHaveBeenCalledWith('bob')
  })

  it('lists the ids of the connected peers', () => {
    const { transport, trysteroRoom } = createTransport()

    trysteroRoom.connectPeer('bob')
    trysteroRoom.connectPeer('carol')

    expect(transport.getPeers()).toEqual(['bob', 'carol'])
  })

  it('announces a peer that connected before the handler was registered', () => {
    const { transport, trysteroRoom } = createTransport()

    // The room is joined during render; ChatRoom registers its handler in an
    // effect. A peer connecting in that window must not be lost.
    trysteroRoom.connectPeer('bob')

    const onJoin = vi.fn()

    transport.onPeerJoin(PeerHookType.NEW_PEER, onJoin)

    expect(onJoin).toHaveBeenCalledWith('bob')
  })

  it('announces each peer once per hook type however often it re-registers', () => {
    const { transport, trysteroRoom } = createTransport()

    trysteroRoom.connectPeer('bob')

    const onAudioJoin = vi.fn()

    // The media hooks register in their render bodies, so this happens on every
    // render. Re-announcing a connected peer there re-queues its media streams.
    transport.onPeerJoin(PeerHookType.AUDIO, onAudioJoin)
    transport.onPeerJoin(PeerHookType.AUDIO, onAudioJoin)
    transport.onPeerJoin(PeerHookType.AUDIO, onAudioJoin)

    expect(onAudioJoin).toHaveBeenCalledTimes(1)
  })

  it('does not replay a peer a registered handler was already told about', () => {
    const { transport, trysteroRoom } = createTransport()
    const onJoin = vi.fn()

    transport.onPeerJoin(PeerHookType.NEW_PEER, onJoin)
    trysteroRoom.connectPeer('bob')
    expect(onJoin).toHaveBeenCalledTimes(1)

    transport.onPeerJoin(PeerHookType.NEW_PEER, onJoin)

    expect(onJoin).toHaveBeenCalledTimes(1)
  })

  it('replays a connected peer to a hook type that registers later', () => {
    const { transport, trysteroRoom } = createTransport()

    transport.onPeerJoin(PeerHookType.NEW_PEER, vi.fn())
    trysteroRoom.connectPeer('bob')

    const onFileShareJoin = vi.fn()

    transport.onPeerJoin(PeerHookType.FILE_SHARE, onFileShareJoin)

    expect(onFileShareJoin).toHaveBeenCalledWith('bob')
  })

  it('announces a peer again once it has left and reconnected', () => {
    const { transport, trysteroRoom } = createTransport()
    const onJoin = vi.fn()

    transport.onPeerJoin(PeerHookType.NEW_PEER, onJoin)
    trysteroRoom.connectPeer('bob')
    trysteroRoom.disconnectPeer('bob')
    trysteroRoom.connectPeer('bob')

    expect(onJoin).toHaveBeenCalledTimes(2)
  })

  it('delivers one action to every receiver connected to it', () => {
    const { transport, trysteroRoom } = createTransport()

    // Several rooms share one action: a host keeps a direct-message room per
    // peer, and all of them listen on the `dm` namespace.
    const [, connectFirst] = makeAction(transport)
    const [, connectSecond] = makeAction(transport)
    const onFirst = vi.fn()
    const onSecond = vi.fn()

    connectFirst(onFirst)
    connectSecond(onSecond)

    trysteroRoom.receive(actionName, { text: 'hello' }, 'bob')

    expect(onFirst).toHaveBeenCalledWith({ text: 'hello' }, { peerId: 'bob' })
    expect(onSecond).toHaveBeenCalledWith({ text: 'hello' }, { peerId: 'bob' })
  })

  it('disconnects only the receiver that asked to be disconnected', () => {
    const { transport, trysteroRoom } = createTransport()

    const [, connectFirst, , disconnectFirst] = makeAction(transport)
    const [, connectSecond] = makeAction(transport)
    const onFirst = vi.fn()
    const onSecond = vi.fn()

    connectFirst(onFirst)
    connectSecond(onSecond)
    disconnectFirst()

    trysteroRoom.receive(actionName, { text: 'hello' }, 'bob')

    expect(onFirst).not.toHaveBeenCalled()
    expect(onSecond).toHaveBeenCalledTimes(1)
  })

  it('hands a receiver only the peer id from the message context', () => {
    const { transport, trysteroRoom } = createTransport()
    const [, connect] = makeAction(transport)
    const onMessage = vi.fn()

    connect(onMessage)
    trysteroRoom.receive(actionName, { text: 'hello' }, 'bob')

    expect(onMessage).toHaveBeenCalledWith({ text: 'hello' }, { peerId: 'bob' })
  })

  it('drops a targeted send to a peer that is no longer connected', async () => {
    const { transport, trysteroRoom } = createTransport()
    const [send] = makeAction(transport)
    const action = trysteroRoom.actions.get(actionName)

    action?.send.mockRejectedValueOnce(
      Object.assign(new Error('no active peer'), { kind: 'disconnected' })
    )

    await expect(
      send({ text: 'hello' }, { target: 'bob' })
    ).resolves.toBeUndefined()
  })

  it('rejects a targeted send that fails for any other reason', async () => {
    const { transport, trysteroRoom } = createTransport()
    const [send] = makeAction(transport)
    const action = trysteroRoom.actions.get(actionName)
    const error = Object.assign(new Error('timed out'), { kind: 'timeout' })

    action?.send.mockRejectedValueOnce(error)

    await expect(send({ text: 'hello' }, { target: 'bob' })).rejects.toBe(error)
  })

  it('sends to one peer or to all of them, never to a list', async () => {
    const { transport } = createTransport()
    const [send] = makeAction(transport)

    // Trystero rejects a send to a list outright if any peer in it has left,
    // so the peers still connected would miss it.
    // @ts-expect-error A send cannot be addressed to a list of peers.
    await send({ text: 'hello' }, { target: ['bob', 'carol'] })
  })

  it('rejects a broadcast that fails, even as disconnected', async () => {
    const { transport, trysteroRoom } = createTransport()
    const [send] = makeAction(transport)
    const action = trysteroRoom.actions.get(actionName)
    const error = Object.assign(new Error('gone'), { kind: 'disconnected' })

    action?.send.mockRejectedValueOnce(error)

    await expect(send({ text: 'hello' })).rejects.toBe(error)
  })

  it('keeps only the most recently set progress handler', () => {
    const { transport, trysteroRoom } = createTransport()
    const [, , onProgress] = makeAction(transport)
    const first = vi.fn()
    const second = vi.fn()

    onProgress(first)
    onProgress(second)

    const handlers = trysteroRoom.actions.get(actionName)?.progressHandlers

    expect(handlers && [...handlers]).toEqual([second])
  })

  it('leaves the Trystero room when it leaves', () => {
    const { transport, trysteroRoom } = createTransport()

    transport.leaveRoom()

    expect(trysteroRoom.room.leave).toHaveBeenCalledTimes(1)
  })

  it('does not leave a failed goodbye unhandled when it leaves', async () => {
    const { transport, trysteroRoom } = createTransport()

    trysteroRoom.room.leave.mockRejectedValueOnce(new Error('relay closed'))
    transport.leaveRoom()

    // An unhandled rejection here would fail the run.
    await vi.waitFor(() => {
      expect(trysteroRoom.room.leave).toHaveBeenCalledTimes(1)
    })
  })

  describe('adding streams', () => {
    // Neither test environment has `MediaStream`. The stub room only records
    // what it is given, so any object stands in for one.
    const camera = { id: 'camera' } as MediaStream
    const microphone = { id: 'microphone' } as MediaStream

    afterEach(() => {
      vi.useRealTimers()
    })

    it('adds the next stream after a peer leaves while one is being added', async () => {
      vi.useFakeTimers()
      const { transport, trysteroRoom } = createTransport()

      trysteroRoom.room.addStream.mockRejectedValueOnce(
        Object.assign(new Error('no active peer'), { kind: 'disconnected' })
      )

      transport.addStream(camera)
      transport.addStream(microphone)
      await vi.runAllTimersAsync()

      expect(trysteroRoom.room.addStream.mock.calls).toEqual([
        [camera, undefined],
        [microphone, undefined],
      ])
    })

    it('adds a stream queued after the queue has emptied', async () => {
      vi.useFakeTimers()
      const { transport, trysteroRoom } = createTransport()

      trysteroRoom.room.addStream.mockRejectedValueOnce(
        Object.assign(new Error('no active peer'), { kind: 'disconnected' })
      )

      transport.addStream(camera)
      await vi.runAllTimersAsync()
      transport.addStream(microphone)
      await vi.runAllTimersAsync()

      expect(trysteroRoom.room.addStream).toHaveBeenLastCalledWith(
        microphone,
        undefined
      )
    })

    it('reports when a queued add has run, whether or not it succeeded', async () => {
      vi.useFakeTimers()
      const { transport, trysteroRoom } = createTransport()
      const settled: string[] = []

      trysteroRoom.room.addStream.mockRejectedValueOnce(
        Object.assign(new Error('no active peer'), { kind: 'disconnected' })
      )

      void transport.addStream(camera).then(() => settled.push('camera'))
      void transport
        .addStream(microphone)
        .then(() => settled.push('microphone'))
      await vi.advanceTimersByTimeAsync(0)

      // The microphone waits its turn behind the camera.
      expect(settled).toEqual(['camera'])
      expect(trysteroRoom.room.addStream).toHaveBeenCalledTimes(1)

      await vi.runAllTimersAsync()

      expect(settled).toEqual(['camera', 'microphone'])
    })
  })
})
