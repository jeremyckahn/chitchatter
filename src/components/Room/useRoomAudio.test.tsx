import { act, renderHook } from '@testing-library/react'
import { PropsWithChildren, useContext, useMemo, useState } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { ShellContext } from 'contexts/ShellContext'
import { AudioChannelName, StreamType } from 'core/models/chat'
import { TrysteroTransport } from 'core/transport/TrysteroTransport'
import { AudioChannel } from 'models/media'

import { useRoomAudio } from './useRoomAudio'

/**
 * These tests drive `useRoomAudio` through a real `TrysteroTransport` over a
 * stub of Trystero's `Room`, so that a stream reaches the hook the way it does
 * in the app: fanned out by the transport to every `onPeerStream` handler,
 * with only the sender's `metadata` to say what it is.
 */
const stub = vi.hoisted(() => {
  type StreamHandler = (
    stream: unknown,
    context: { peerId: string; metadata: unknown }
  ) => void

  type LeaveHandler = (context: { peerId: string }) => void

  const createStubRoom = () => {
    // What the transport subscribed, kept so a test can play Trystero's part.
    const handlers: {
      stream: StreamHandler | null
      leave: LeaveHandler | null
    } = { stream: null, leave: null }

    const room = {
      onPeerJoin: () => () => {},
      onPeerLeave: (handler: LeaveHandler) => {
        handlers.leave = handler
        return () => {}
      },
      onPeerStream: (handler: StreamHandler) => {
        handlers.stream = handler
        return () => {}
      },
      getSelf: async () => ({ peerId: 'self-peer-id' }),
      getPeers: () => ({}),
      makeAction: () => ({
        send: async () => {},
        onMessage: () => () => {},
        onReceiveProgress: () => () => {},
      }),
      leave: async () => {},
      addStream: async () => {},
      removeStream: () => {},
    }

    return {
      room,
      emitStream: (stream: unknown, peerId: string, metadata: unknown) =>
        handlers.stream?.(stream, { peerId, metadata }),
      emitLeave: (peerId: string) => handlers.leave?.({ peerId }),
    }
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

/** Enough of a `MediaStream` for the hook to see that it carries audio. */
const createAudioStream = () => ({ getAudioTracks: () => [{}] })

/** The shell's real defaults, with `peerAudioChannels` held in real state. */
const createWrapper = () => {
  const channels: { current: Record<string, AudioChannel> } = { current: {} }

  const Wrapper = ({ children }: PropsWithChildren) => {
    const shellDefaults = useContext(ShellContext)
    const [peerAudioChannels, setPeerAudioChannels] = useState<
      Record<string, AudioChannel>
    >({})

    channels.current = peerAudioChannels

    const shellValue = useMemo(
      () => ({ ...shellDefaults, peerAudioChannels, setPeerAudioChannels }),
      [shellDefaults, peerAudioChannels]
    )

    return (
      <ShellContext.Provider value={shellValue}>
        {children}
      </ShellContext.Provider>
    )
  }

  return { Wrapper, channels }
}

const renderRoomAudio = () => {
  stub.state.current = stub.createStubRoom()

  // The config is only passed through to the mocked `joinRoom`.
  const peerRoom = new TrysteroTransport({ appId: 'test' } as never, 'room')
  const trysteroRoom = stub.state.current
  const { Wrapper, channels } = createWrapper()

  renderHook(() => useRoomAudio({ peerRoom }), { wrapper: Wrapper })

  const receiveStream = (metadata: unknown, stream = createAudioStream()) => {
    act(() => {
      trysteroRoom.emitStream(stream, 'peer-1', metadata)
    })
  }

  const disconnectPeer = () => {
    act(() => {
      trysteroRoom.emitLeave('peer-1')
    })
  }

  return { channels, receiveStream, disconnectPeer }
}

describe('useRoomAudio', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  test('plays a stream that identifies itself as a microphone, starting muted', () => {
    const { channels, receiveStream } = renderRoomAudio()

    receiveStream({ type: StreamType.MICROPHONE })

    const audio = channels.current['peer-1']?.[AudioChannelName.MICROPHONE]

    expect(audio).toBeInstanceOf(HTMLAudioElement)
    expect(audio?.autoplay).toBe(true)
    // Unmuted by `useUnlistedPeerAudioMute` once the peer is listed, so it is
    // never heard before then, not even for a frame.
    expect(audio?.muted).toBe(true)
  })

  test('silences the previous element when a peer sends a second microphone stream', () => {
    const { channels, receiveStream } = renderRoomAudio()

    receiveStream({ type: StreamType.MICROPHONE })

    const first = channels.current['peer-1']?.[AudioChannelName.MICROPHONE]

    if (!first) throw new Error('The first stream was not played')

    // As if the peer had been listed and the mute hook had released it.
    first.muted = false
    const pause = vi.spyOn(first, 'pause').mockImplementation(() => {})

    receiveStream({ type: StreamType.MICROPHONE })

    const second = channels.current['peer-1']?.[AudioChannelName.MICROPHONE]

    expect(second).not.toBe(first)
    expect(first.muted).toBe(true)
    expect(pause).toHaveBeenCalled()
    expect(first.srcObject).toBeNull()
  })

  test.each([
    ['no metadata', undefined],
    ['null metadata', null],
    ['string metadata', 'MICROPHONE'],
    ['array metadata', [StreamType.MICROPHONE]],
    ['an object without a type', {}],
    ['a non-microphone type', { type: StreamType.WEBCAM }],
    ['an unknown type', { type: 'NOT_A_STREAM_TYPE' }],
  ])('does not play a stream with %s', (_description, metadata) => {
    const { channels, receiveStream } = renderRoomAudio()

    receiveStream(metadata)

    expect(channels.current).toEqual({})
  })

  test('releases the microphone audio of a peer that leaves', () => {
    const { channels, receiveStream, disconnectPeer } = renderRoomAudio()

    receiveStream({ type: StreamType.MICROPHONE })

    const audio = channels.current['peer-1']?.[AudioChannelName.MICROPHONE]

    if (!audio) throw new Error('The stream was not played')

    audio.muted = false
    const pause = vi.spyOn(audio, 'pause').mockImplementation(() => {})

    disconnectPeer()

    expect(
      channels.current['peer-1']?.[AudioChannelName.MICROPHONE]
    ).toBeUndefined()
    expect(audio.muted).toBe(true)
    expect(pause).toHaveBeenCalled()
    expect(audio.srcObject).toBeNull()
  })

  test('does not play a microphone stream that carries no audio', () => {
    const { channels, receiveStream } = renderRoomAudio()

    receiveStream({ type: StreamType.MICROPHONE }, { getAudioTracks: () => [] })

    expect(channels.current).toEqual({})
  })
})
