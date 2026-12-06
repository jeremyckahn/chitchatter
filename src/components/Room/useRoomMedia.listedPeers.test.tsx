import { act, renderHook, waitFor } from '@testing-library/react'
import { PropsWithChildren, useContext, useMemo, useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { RoomContext } from 'contexts/RoomContext'
import { ShellContext } from 'contexts/ShellContext'
import { createPeer } from 'core/chat/peers'
import { encryption } from 'core/crypto/Encryption'
import {
  AudioChannelName,
  AudioState,
  Peer,
  PeerVerificationState,
  ScreenShareState,
  StreamType,
  VideoState,
} from 'core/models/chat'
import { PeerAction } from 'core/models/network'
import { TrysteroTransport } from 'core/transport/TrysteroTransport'
import { ActionNamespace } from 'core/transport/types'

import { useRoomAudio } from './useRoomAudio'
import { useRoomScreenShare } from './useRoomScreenShare'
import { useRoomVideo } from './useRoomVideo'

/**
 * The microphone, camera and screen share hooks are where the room's media
 * leaves this client. These tests drive each one through a real
 * `TrysteroTransport` over a stub of Trystero's `Room`, which records every
 * stream added and every frame sent, and hold them to sending to the peers in
 * the peer list and nobody else: a peer that has not announced itself is on
 * the transport but not in the list, and must not be able to hear or watch
 * the room, nor learn when a call starts or stops.
 */
const stub = vi.hoisted(() => {
  const createStubRoom = () => {
    // Every send, by action name, so a test can see whom each frame went to.
    const sends = new Map<
      string,
      Array<{ data: unknown; options: { target?: unknown } | undefined }>
    >()

    const room = {
      onPeerJoin: () => () => {},
      onPeerLeave: () => () => {},
      onPeerStream: () => () => {},
      getSelf: async () => ({ peerId: 'self-peer-id' }),
      getPeers: () => ({}),
      makeAction: (actionName: string) => ({
        send: async (data: unknown, options?: { target?: unknown }) => {
          sends.set(actionName, [
            ...(sends.get(actionName) ?? []),
            { data, options },
          ])
        },
        onMessage: () => () => {},
        onReceiveProgress: () => () => {},
      }),
      leave: async () => {},
      addStream: vi.fn(async (..._args: unknown[]) => {}),
      removeStream: vi.fn((..._args: unknown[]) => {}),
    }

    return { room, sends }
  }

  const state: { current: ReturnType<typeof createStubRoom> } = {
    current: createStubRoom(),
  }

  return {
    createStubRoom,
    state,
    joinRoom: () => state.current.room,
  }
})

vi.mock('@trystero-p2p/torrent', () => ({
  joinRoom: stub.joinRoom,
}))

const listedPeer = (
  peerId: string,
  verificationState = PeerVerificationState.VERIFIED
): Peer =>
  createPeer({
    peerId,
    userId: `user-${peerId}`,
    customUsername: '',
    publicKey: encryption.cryptoKeyStub,
    verificationState,
  })

// Listed but unverified still counts: the list is the bar, not the check.
const peerList = [
  listedPeer('peer-1'),
  listedPeer('peer-2', PeerVerificationState.UNVERIFIED),
]

const listedPeerIds = ['peer-1', 'peer-2']

// jsdom has no `MediaStream`. The hooks only hand a stream to the transport
// and stop its tracks, so an object with an id and no tracks is a faithful
// stand-in.
const fakeStream = (id: string) =>
  ({
    id,
    getTracks: () => [],
    getAudioTracks: () => [],
    removeTrack: () => {},
  }) as unknown as MediaStream

/** The shell's defaults with `peerList`, and the room's streams in state. */
const Wrapper = ({ children }: PropsWithChildren) => {
  const shellDefaults = useContext(ShellContext)
  const roomDefaults = useContext(RoomContext)
  const [selfVideoStream, setSelfVideoStream] = useState<MediaStream | null>(
    null
  )
  const [selfScreenStream, setSelfScreenStream] = useState<MediaStream | null>(
    null
  )

  const shellValue = useMemo(
    () => ({ ...shellDefaults, peerList }),
    [shellDefaults]
  )
  const roomValue = useMemo(
    () => ({
      ...roomDefaults,
      selfVideoStream,
      setSelfVideoStream,
      selfScreenStream,
      setSelfScreenStream,
    }),
    [roomDefaults, selfVideoStream, selfScreenStream]
  )

  return (
    <ShellContext.Provider value={shellValue}>
      <RoomContext.Provider value={roomValue}>{children}</RoomContext.Provider>
    </ShellContext.Provider>
  )
}

const createTransport = () => {
  stub.state.current = stub.createStubRoom()

  // The config is only passed through to the mocked `joinRoom`.
  return new TrysteroTransport({ appId: 'test' } as never, 'room')
}

/** The frames sent for `peerAction`, as `[data, target]` pairs. */
const sentFor = (peerAction: PeerAction) =>
  (
    stub.state.current.sends.get(`${ActionNamespace.GROUP}.${peerAction}`) ?? []
  ).map(({ data, options }) => [data, options?.target])

/** A frame for each listed peer, addressed to it, and no other. */
const toEachListedPeer = (data: unknown) =>
  listedPeerIds.map(peerId => [data, peerId])

const expectStreamToListedPeersOnly = (
  stream: MediaStream,
  streamType: StreamType
) => {
  const { addStream } = stub.state.current.room

  expect(addStream).toHaveBeenCalledTimes(1)
  expect(addStream).toHaveBeenCalledWith(stream, {
    target: listedPeerIds,
    metadata: { type: streamType },
  })
}

describe('the media hooks', () => {
  const microphone = fakeStream('microphone')
  const camera = fakeStream('camera')
  const screen = fakeStream('screen')

  beforeEach(() => {
    Object.defineProperty(window.navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: async () => [],
        getUserMedia: async ({ video }: MediaStreamConstraints) =>
          video ? camera : microphone,
        getDisplayMedia: async () => screen,
      },
    })
  })

  afterEach(() => {
    Reflect.deleteProperty(window.navigator, 'mediaDevices')
  })

  test('useRoomAudio sends the microphone and its state to listed peers only', async () => {
    const peerRoom = createTransport()
    const { result } = renderHook(() => useRoomAudio({ peerRoom }), {
      wrapper: Wrapper,
    })

    act(() => {
      result.current.setIsSpeakingToRoom(true)
    })

    await waitFor(() => {
      expect(stub.state.current.room.addStream).toHaveBeenCalled()
    })
    expectStreamToListedPeersOnly(microphone, StreamType.MICROPHONE)
    expect(sentFor(PeerAction.AUDIO_CHANGE)).toEqual(
      toEachListedPeer({ [AudioChannelName.MICROPHONE]: AudioState.PLAYING })
    )

    act(() => {
      result.current.setIsSpeakingToRoom(false)
    })

    await waitFor(() => {
      expect(sentFor(PeerAction.AUDIO_CHANGE)).toHaveLength(4)
    })
    expect(sentFor(PeerAction.AUDIO_CHANGE).slice(2)).toEqual(
      toEachListedPeer({ [AudioChannelName.MICROPHONE]: AudioState.STOPPED })
    )
  })

  test('useRoomVideo sends the camera and its state to listed peers only', async () => {
    const peerRoom = createTransport()
    const { result } = renderHook(() => useRoomVideo({ peerRoom }), {
      wrapper: Wrapper,
    })

    act(() => {
      result.current.setIsCameraEnabled(true)
    })

    await waitFor(() => {
      expect(stub.state.current.room.addStream).toHaveBeenCalled()
    })
    expectStreamToListedPeersOnly(camera, StreamType.WEBCAM)
    expect(sentFor(PeerAction.VIDEO_CHANGE)).toEqual(
      toEachListedPeer(VideoState.PLAYING)
    )

    act(() => {
      result.current.setIsCameraEnabled(false)
    })

    await waitFor(() => {
      expect(sentFor(PeerAction.VIDEO_CHANGE)).toHaveLength(4)
    })
    expect(sentFor(PeerAction.VIDEO_CHANGE).slice(2)).toEqual(
      toEachListedPeer(VideoState.STOPPED)
    )
  })

  test('useRoomScreenShare sends the screen and its state to listed peers only', async () => {
    const peerRoom = createTransport()
    const { result } = renderHook(() => useRoomScreenShare({ peerRoom }), {
      wrapper: Wrapper,
    })

    await act(async () => {
      await result.current.handleScreenShareStart()
    })

    await waitFor(() => {
      expect(stub.state.current.room.addStream).toHaveBeenCalled()
    })
    expectStreamToListedPeersOnly(screen, StreamType.SCREEN_SHARE)
    expect(sentFor(PeerAction.SCREEN_SHARE)).toEqual(
      toEachListedPeer(ScreenShareState.SHARING)
    )

    act(() => {
      result.current.handleScreenShareStop()
    })

    expect(sentFor(PeerAction.SCREEN_SHARE).slice(2)).toEqual(
      toEachListedPeer(ScreenShareState.NOT_SHARING)
    )
  })
})
