import { act, renderHook } from '@testing-library/react'
import { describe, expect, test, vi } from 'vitest'

import { createPeer } from 'core/chat/peers'
import { encryption } from 'core/crypto/Encryption'
import { Peer, PeerVerificationState, StreamType } from 'core/models/chat'
import { ActionSender } from 'core/transport/types'

import {
  StreamTransport,
  useSendToListedPeers,
  useStreamToListedPeers,
} from './useListedPeerMedia'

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

// jsdom has no `MediaStream`. The hook only hands a stream to the transport
// and compares it with the one it sent before, so an object with an id is a
// faithful stand-in.
const fakeStream = (id: string) => ({ id }) as MediaStream

const createTransport = () => ({
  addStream: vi.fn<StreamTransport['addStream']>(async () => {}),
  removeStream: vi.fn<StreamTransport['removeStream']>(),
})

/**
 * Makes the transport's next add wait, as one queued behind other streams
 * does, until the returned function lets it run.
 */
const holdNextAdd = (peerRoom: ReturnType<typeof createTransport>) => {
  let runAdd = () => {}

  peerRoom.addStream.mockImplementationOnce(
    () =>
      new Promise<void>(resolve => {
        runAdd = resolve
      })
  )

  return async () => {
    await act(async () => {
      runAdd()
    })
  }
}

const renderStream = (
  peerRoom: StreamTransport,
  initialProps: { stream: MediaStream | null; peerList: readonly Peer[] }
) =>
  renderHook(
    ({ stream, peerList }) =>
      useStreamToListedPeers({
        peerRoom,
        stream,
        streamType: StreamType.MICROPHONE,
        peerList,
      }),
    { initialProps }
  )

describe('useStreamToListedPeers', () => {
  test('sends nothing until there is a stream', () => {
    const peerRoom = createTransport()

    renderStream(peerRoom, { stream: null, peerList: [listedPeer('peer-1')] })

    expect(peerRoom.addStream).not.toHaveBeenCalled()
    expect(peerRoom.removeStream).not.toHaveBeenCalled()
  })

  test('sends a new stream to the listed peers, in one call', () => {
    const peerRoom = createTransport()
    const microphone = fakeStream('microphone')

    renderStream(peerRoom, {
      stream: microphone,
      peerList: [
        listedPeer('peer-1'),
        // Listed but unverified: the list, not the identity check, is the bar.
        listedPeer('peer-2', PeerVerificationState.UNVERIFIED),
      ],
    })

    expect(peerRoom.addStream).toHaveBeenCalledTimes(1)
    expect(peerRoom.addStream).toHaveBeenCalledWith(microphone, {
      target: ['peer-1', 'peer-2'],
      metadata: { type: StreamType.MICROPHONE },
    })
  })

  test('sends nothing to a room with nobody listed, whoever is connected', () => {
    const peerRoom = createTransport()

    renderStream(peerRoom, { stream: fakeStream('microphone'), peerList: [] })

    // Never a broadcast: that would reach a peer that has not announced itself.
    expect(peerRoom.addStream).not.toHaveBeenCalled()
  })

  test('sends the stream to a peer when it is listed, and only to it', () => {
    const peerRoom = createTransport()
    const microphone = fakeStream('microphone')
    const peerList = [listedPeer('peer-1')]
    const { rerender } = renderStream(peerRoom, {
      stream: microphone,
      peerList,
    })

    peerRoom.addStream.mockClear()

    rerender({ stream: microphone, peerList: [...peerList] })

    expect(peerRoom.addStream).not.toHaveBeenCalled()

    rerender({
      stream: microphone,
      peerList: [...peerList, listedPeer('peer-2')],
    })

    expect(peerRoom.addStream).toHaveBeenCalledTimes(1)
    expect(peerRoom.addStream).toHaveBeenCalledWith(microphone, {
      target: ['peer-2'],
      metadata: { type: StreamType.MICROPHONE },
    })
  })

  test('takes the stream back from a peer that leaves the list', () => {
    const peerRoom = createTransport()
    const microphone = fakeStream('microphone')
    const { rerender } = renderStream(peerRoom, {
      stream: microphone,
      peerList: [listedPeer('peer-1'), listedPeer('peer-2')],
    })

    rerender({ stream: microphone, peerList: [listedPeer('peer-2')] })

    expect(peerRoom.removeStream).toHaveBeenCalledTimes(1)
    expect(peerRoom.removeStream).toHaveBeenCalledWith(microphone, {
      target: ['peer-1'],
    })
  })

  test('replaces a stream everywhere it was sent', () => {
    const peerRoom = createTransport()
    const first = fakeStream('first')
    const second = fakeStream('second')
    const peerList = [listedPeer('peer-1')]
    const { rerender } = renderStream(peerRoom, { stream: first, peerList })

    peerRoom.addStream.mockClear()

    rerender({ stream: second, peerList })

    expect(peerRoom.removeStream).toHaveBeenCalledWith(first, {
      target: ['peer-1'],
    })
    expect(peerRoom.addStream).toHaveBeenCalledWith(second, {
      target: ['peer-1'],
      metadata: { type: StreamType.MICROPHONE },
    })
  })

  test('stops sending when the stream ends', () => {
    const peerRoom = createTransport()
    const microphone = fakeStream('microphone')
    const peerList = [listedPeer('peer-1'), listedPeer('peer-2')]
    const { rerender } = renderStream(peerRoom, {
      stream: microphone,
      peerList,
    })

    peerRoom.addStream.mockClear()

    rerender({ stream: null, peerList })

    expect(peerRoom.removeStream).toHaveBeenCalledWith(microphone, {
      target: ['peer-1', 'peer-2'],
    })
    expect(peerRoom.addStream).not.toHaveBeenCalled()

    // A peer listed afterwards is not sent the stream that ended.
    rerender({ stream: null, peerList: [...peerList, listedPeer('peer-3')] })

    expect(peerRoom.addStream).not.toHaveBeenCalled()
  })

  test('sends the stream again to a peer that left and came back between renders', () => {
    const peerRoom = createTransport()
    const microphone = fakeStream('microphone')
    const { result, rerender } = renderStream(peerRoom, {
      stream: microphone,
      peerList: [listedPeer('peer-1')],
    })

    peerRoom.addStream.mockClear()

    // The transport reports the departure...
    result.current('peer-1')

    expect(peerRoom.removeStream).toHaveBeenCalledWith(microphone, {
      target: 'peer-1',
    })

    // ...and the list next seen already has the peer back.
    rerender({ stream: microphone, peerList: [listedPeer('peer-1')] })

    expect(peerRoom.addStream).toHaveBeenCalledWith(microphone, {
      target: ['peer-1'],
      metadata: { type: StreamType.MICROPHONE },
    })
  })

  test('takes the stream back from a peer that left while the add was queued', async () => {
    const peerRoom = createTransport()
    const microphone = fakeStream('microphone')
    const runAdd = holdNextAdd(peerRoom)
    const { result, rerender } = renderStream(peerRoom, {
      stream: microphone,
      peerList: [listedPeer('peer-1'), listedPeer('peer-2')],
    })

    // Peer 1 drops out before its add has run, and is back on a new connection
    // under the same id, unannounced, by the time it does.
    result.current('peer-1')
    rerender({ stream: microphone, peerList: [listedPeer('peer-2')] })
    peerRoom.removeStream.mockClear()

    await runAdd()

    expect(peerRoom.removeStream).toHaveBeenCalledTimes(1)
    expect(peerRoom.removeStream).toHaveBeenCalledWith(microphone, {
      target: ['peer-1'],
    })
  })

  test('takes a replaced stream back once its queued add has run', async () => {
    const peerRoom = createTransport()
    const first = fakeStream('first')
    const second = fakeStream('second')
    const peerList = [listedPeer('peer-1')]
    const runAdd = holdNextAdd(peerRoom)
    const { rerender } = renderStream(peerRoom, { stream: first, peerList })

    rerender({ stream: second, peerList })
    peerRoom.removeStream.mockClear()

    await runAdd()

    expect(peerRoom.removeStream).toHaveBeenCalledWith(first, {
      target: ['peer-1'],
    })
  })

  test('leaves the stream with the peers still listed once its add has run', async () => {
    const peerRoom = createTransport()
    const runAdd = holdNextAdd(peerRoom)

    renderStream(peerRoom, {
      stream: fakeStream('microphone'),
      peerList: [listedPeer('peer-1')],
    })

    await runAdd()

    expect(peerRoom.removeStream).not.toHaveBeenCalled()
  })

  test('does nothing for a departed peer it never sent the stream to', () => {
    const peerRoom = createTransport()
    const { result } = renderStream(peerRoom, {
      stream: fakeStream('microphone'),
      peerList: [],
    })

    result.current('peer-9')

    expect(peerRoom.removeStream).not.toHaveBeenCalled()
  })
})

describe('useSendToListedPeers', () => {
  const renderSend = (send: ActionSender<string>, peerList: readonly Peer[]) =>
    renderHook(({ peers }) => useSendToListedPeers(send, peers), {
      initialProps: { peers: peerList },
    })

  test('sends to each listed peer, one at a time', async () => {
    const send = vi.fn<ActionSender<string>>(async () => {})
    const { result } = renderSend(send, [
      listedPeer('peer-1'),
      listedPeer('peer-2'),
    ])

    await result.current('PLAYING')

    expect(send.mock.calls).toEqual([
      ['PLAYING', { target: 'peer-1' }],
      ['PLAYING', { target: 'peer-2' }],
    ])
  })

  test('sends nothing with nobody listed', async () => {
    const send = vi.fn<ActionSender<string>>(async () => {})
    const { result } = renderSend(send, [])

    await result.current('PLAYING')

    expect(send).not.toHaveBeenCalled()
  })

  test('reaches the current list without changing identity', async () => {
    const send = vi.fn<ActionSender<string>>(async () => {})
    const { result, rerender } = renderSend(send, [listedPeer('peer-1')])
    const sendBefore = result.current

    rerender({ peers: [listedPeer('peer-2')] })

    expect(result.current).toBe(sendBefore)

    await result.current('STOPPED')

    expect(send.mock.calls).toEqual([['STOPPED', { target: 'peer-2' }]])
  })
})
