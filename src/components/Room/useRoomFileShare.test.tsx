import { act, renderHook, waitFor } from '@testing-library/react'
import { PropsWithChildren, useContext, useMemo } from 'react'
import { describe, expect, test, vi } from 'vitest'

import { RoomContext } from 'contexts/RoomContext'
import { ShellContext } from 'contexts/ShellContext'
import { createPlatformAdapters } from 'core/adapters/noop'
import { FileTransferAdapter } from 'core/adapters/types'
import { ChatRoom } from 'core/chat/ChatRoom'
import { encryption } from 'core/crypto/Encryption'
import {
  createInMemoryNetwork,
  InMemoryTransport,
} from 'core/transport/InMemoryTransport'
import { itemAt } from 'test-utils/itemAt'
import { mockEncryptionService } from 'test-utils/mocks/mockEncryptionService'

import { useRoomFileShare } from './useRoomFileShare'

/**
 * A real `ChatRoom` over `InMemoryTransport`, because what these tests are
 * about is the controls agreeing with the room: the offer state lives in the
 * core and the hook derives its "stop sharing" control from it, so a stub room
 * would be asserting against the test's own idea of the answer.
 */
const createRoom = ({
  offer = vi.fn(async () => 'magnet:self'),
}: { offer?: FileTransferAdapter['offer'] } = {}) => {
  const network = createInMemoryNetwork()
  const fileTransfer: FileTransferAdapter = {
    offer,
    download: vi.fn(async () => []),
    rescind: vi.fn(async () => {}),
    rescindAll: vi.fn(async () => {}),
    isOffering: vi.fn(() => true),
    isOriginated: vi.fn(() => false),
    getDownloadOrigin: vi.fn(() => undefined),
    trackInlineMedia: vi.fn(),
    untrackInlineMedia: vi.fn(),
    isInlineMedia: vi.fn(() => false),
  }

  const chatRoom = new ChatRoom({
    roomId: 'room-123',
    userId: 'self',
    customUsername: '',
    publicKey: encryption.cryptoKeyStub,
    privateKey: encryption.cryptoKeyStub,
    transport: new InMemoryTransport(network, 'peer-self'),
    encryptionService: mockEncryptionService,
    adapters: createPlatformAdapters({ uuid: () => 'id-1' }, { fileTransfer }),
  })

  return { chatRoom, fileTransfer }
}

/** The shell's and room's real defaults, with only `showAlert` observed. */
const createWrapper = () => {
  const showAlert = vi.fn()

  const Wrapper = ({ children }: PropsWithChildren) => {
    const shellDefaults = useContext(ShellContext)
    const roomDefaults = useContext(RoomContext)

    const shellValue = useMemo(
      () => ({ ...shellDefaults, showAlert }),
      [shellDefaults]
    )

    return (
      <ShellContext.Provider value={shellValue}>
        <RoomContext.Provider value={roomDefaults}>
          {children}
        </RoomContext.Provider>
      </ShellContext.Provider>
    )
  }

  return { Wrapper, showAlert }
}

const renderFileShare = (chatRoom: ChatRoom) => {
  const { Wrapper, showAlert } = createWrapper()
  const onInlineMediaUpload = vi.fn()

  const { result } = renderHook(
    () => useRoomFileShare({ chatRoom, onInlineMediaUpload }),
    { wrapper: Wrapper }
  )

  return { result, showAlert, onInlineMediaUpload }
}

/** See `fileListStub` for why this assertion is sound. */
const asFileList = (files: { name: string; type: string; size: number }[]) =>
  files as unknown as FileList

// A `FileList` cannot be constructed — it only ever comes from an `<input>` or
// a drag — and the hook uses it as an iterable of `name`/`type`/`size`, which
// is all `FileHandle` asks for. Nothing downstream of the stubbed file-transfer
// adapter touches the files themselves.
const fileListStub = [
  { name: 'doc.pdf', type: 'application/pdf', size: 10 },
] as unknown as FileList

describe('useRoomFileShare', () => {
  test('offers the selected files and shows the stop control', async () => {
    const { chatRoom, fileTransfer } = createRoom()
    const { result } = renderFileShare(chatRoom)

    await act(async () => {
      await result.current.handleFileShareStart(fileListStub)
    })

    expect(fileTransfer.offer).toHaveBeenCalled()
    await waitFor(() => expect(result.current.isSharingFile).toBe(true))
  })

  test('reports a share that could not be offered', async () => {
    const { chatRoom } = createRoom({
      offer: vi.fn(async () => {
        throw new Error('offer failed')
      }),
    })
    const { result, showAlert } = renderFileShare(chatRoom)

    await act(async () => {
      await result.current.handleFileShareStart(fileListStub)
    })

    expect(showAlert).toHaveBeenCalledWith('The file could not be shared', {
      severity: 'error',
    })

    // No stop control for a share that never happened, and the picker is usable
    // again rather than stuck disabled.
    expect(result.current.isSharingFile).toBe(false)
    expect(result.current.isFileSharingEnabled).toBe(true)
  })

  test('reports a share the room refused outright', async () => {
    const { chatRoom, fileTransfer } = createRoom()

    await chatRoom.leave()

    const { result, showAlert } = renderFileShare(chatRoom)

    await act(async () => {
      await result.current.handleFileShareStart(fileListStub)
    })

    // `offerFiles` resolves without doing anything once the room has been
    // left. Treating that as success put a "stop sharing" control on screen
    // with nothing behind it to stop, and claimed the encryption had finished.
    expect(fileTransfer.offer).not.toHaveBeenCalled()
    expect(showAlert).not.toHaveBeenCalledWith('Encryption complete', {
      severity: 'success',
    })
    expect(showAlert).toHaveBeenCalledWith('The file could not be shared', {
      severity: 'error',
    })
    expect(result.current.isSharingFile).toBe(false)
  })

  test('keeps the selected file name after the source list is emptied in place', async () => {
    const { chatRoom } = createRoom()
    const { result } = renderFileShare(chatRoom)

    // A real `<input>` keeps returning the same `FileList` object and empties
    // it in place when the input is reset after selection. State has to hold
    // a copy: storing the live list leaves the stop-sharing label without
    // the file's name as soon as the input is cleared.
    const liveList = [
      { name: 'hello.txt', type: 'text/plain', size: 5 },
    ] as unknown as FileList

    await act(async () => {
      await result.current.handleFileShareStart(liveList)
    })
    ;(liveList as unknown as File[]).length = 0

    expect(result.current.sharedFiles?.length).toBe(1)
    expect(itemAt(result.current.sharedFiles ?? [], 0).name).toBe('hello.txt')
  })

  test('releases the stop control when the room stops offering', async () => {
    const { chatRoom } = createRoom()
    const { result } = renderFileShare(chatRoom)

    await act(async () => {
      await result.current.handleFileShareStart(fileListStub)
    })

    await waitFor(() => expect(result.current.isSharingFile).toBe(true))

    await act(async () => {
      result.current.handleFileShareStop()
    })

    // Read back from the room rather than tracked here, so the control cannot
    // disagree with it about whether a share exists.
    await waitFor(() => expect(result.current.isSharingFile).toBe(false))
    expect(chatRoom.getSelfFileOfferMagnetUri()).toBeNull()
  })

  describe('inline media', () => {
    test('posts previewable media inline and confirms the share', async () => {
      const { chatRoom } = createRoom()
      const { result, showAlert, onInlineMediaUpload } =
        renderFileShare(chatRoom)
      const photo = { name: 'photo.png', type: 'image/png', size: 1_000 }

      await act(async () => {
        await result.current.handleFileShareStart(
          asFileList([
            photo,
            { name: 'doc.pdf', type: 'application/pdf', size: 10 },
          ])
        )
      })

      expect(onInlineMediaUpload).toHaveBeenCalledWith([photo])
      expect(showAlert).toHaveBeenLastCalledWith('Encryption complete', {
        severity: 'success',
      })
    })

    // Regression: a video was posted inline, so every member downloaded it in
    // full, whatever its size, only to be shown no preview.
    test('shares a video as a download only, and says so', async () => {
      const { chatRoom, fileTransfer } = createRoom()
      const { result, showAlert, onInlineMediaUpload } =
        renderFileShare(chatRoom)

      await act(async () => {
        await result.current.handleFileShareStart(
          asFileList([
            { name: 'holiday.mp4', type: 'video/mp4', size: 250_000_000 },
          ])
        )
      })

      expect(fileTransfer.offer).toHaveBeenCalled()
      expect(onInlineMediaUpload).not.toHaveBeenCalled()
      expect(showAlert).toHaveBeenLastCalledWith(
        "holiday.mp4 can't be shown in the chat, so it's shared as a download instead.",
        { severity: 'info' }
      )
    })

    test('shares photos too large together as a download only, and says so', async () => {
      const { chatRoom } = createRoom()
      const { result, showAlert, onInlineMediaUpload } =
        renderFileShare(chatRoom)
      const photo = (name: string) => ({
        name,
        type: 'image/png',
        size: 10_000_000,
      })

      await act(async () => {
        await result.current.handleFileShareStart(
          asFileList([photo('a.png'), photo('b.png'), photo('c.png')])
        )
      })

      expect(onInlineMediaUpload).not.toHaveBeenCalled()
      expect(showAlert).toHaveBeenLastCalledWith(
        "These files are too large to show in the chat, so they're shared as a download instead.",
        { severity: 'info' }
      )
    })
  })
})
