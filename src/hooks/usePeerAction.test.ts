import { renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { parseVideoState } from 'components/Room/peerMediaState'
import { PeerAction } from 'core/models/network'
import { VideoState } from 'core/models/chat'
import {
  createInMemoryNetwork,
  InMemoryTransport,
} from 'core/transport/InMemoryTransport'
import { ActionNamespace, DataPayload } from 'core/transport/types'

import { usePeerAction } from './usePeerAction'

describe('usePeerAction', () => {
  let network: ReturnType<typeof createInMemoryNetwork>
  let receiver: InMemoryTransport
  let sender: InMemoryTransport

  beforeEach(() => {
    network = createInMemoryNetwork()
    receiver = new InMemoryTransport(network, 'receiver')
    sender = new InMemoryTransport(network, 'sender')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** Sends `payload` as a modified client would: whatever it likes. */
  const sendRaw = async (payload: DataPayload) => {
    const [send] = sender.makeAction<DataPayload>(
      PeerAction.VIDEO_CHANGE,
      ActionNamespace.GROUP
    )

    await send(payload)
  }

  const renderVideoAction = () => {
    const onReceive = vi.fn()

    renderHook(() =>
      usePeerAction({
        peerRoom: receiver,
        peerAction: PeerAction.VIDEO_CHANGE,
        namespace: ActionNamespace.GROUP,
        parse: parseVideoState,
        onReceive,
      })
    )

    return onReceive
  }

  test('hands a frame its parser accepts to onReceive', async () => {
    const onReceive = renderVideoAction()

    await sendRaw(VideoState.PLAYING)

    await waitFor(() => {
      expect(onReceive).toHaveBeenCalledWith(VideoState.PLAYING, {
        peerId: 'sender',
      })
    })
  })

  test.each<[string, DataPayload]>([
    ['null', null],
    ['an unknown state', 'EXPLODING'],
    ['an object', { videoState: VideoState.PLAYING }],
  ])('drops %s, which its parser rejects', async (_label, payload) => {
    const onReceive = renderVideoAction()

    await sendRaw(payload)
    // A well-formed frame after it shows the receiver was connected, so the
    // malformed one was dropped rather than never delivered.
    await sendRaw(VideoState.STOPPED)

    await waitFor(() => {
      expect(onReceive).toHaveBeenCalledTimes(1)
    })
    expect(onReceive).toHaveBeenCalledWith(VideoState.STOPPED, {
      peerId: 'sender',
    })
    expect(console.warn).toHaveBeenCalledWith(
      `Ignoring malformed ${PeerAction.VIDEO_CHANGE} frames from peer sender`
    )
  })

  test("warns about a peer's malformed frames once, however many it sends", async () => {
    const onReceive = renderVideoAction()

    for (let i = 0; i < 5; i++) await sendRaw('EXPLODING')
    await sendRaw(VideoState.PLAYING)

    await waitFor(() => {
      expect(onReceive).toHaveBeenCalledTimes(1)
    })
    expect(console.warn).toHaveBeenCalledTimes(1)
  })
})
