import { vi } from 'vitest'
import { PropsWithChildren } from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter as Router, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

import { userSettingsContextStubFactory } from 'test-utils/stubs/settingsContext'
import { mockEncryptionService } from 'test-utils/mocks/mockEncryptionService'
import { SettingsContext } from 'contexts/SettingsContext'
import { Time } from 'core/lib/Time'
import { PeerAction } from 'core/models/network'
import { ActionNamespace } from 'core/transport/types'

import { Room, RoomProps } from './'

const mockUserId = 'user-id'
const mockRoomId = 'room-123'

const userSettingsStub = userSettingsContextStubFactory({
  userId: mockUserId,
})

window.AudioContext = vi.fn().mockImplementation(() => {})
const mockGetUuid = vi.fn()
const mockMessagedSender = vi.fn().mockImplementation(() => Promise.resolve([]))

const mockTimeService = new Time()
const mockNowTime = 1234

mockTimeService.now = () => mockNowTime

// Mock fetch for TURN server API
global.fetch = vi.fn().mockResolvedValue({
  ok: true,
  headers: {
    get: vi.fn().mockReturnValue('application/json'),
  },
  json: vi.fn().mockResolvedValue({
    urls: ['turn:relay1.expressturn.com:3478'],
    username: 'efQUQ79N77B5BNVVKF',
    credential: 'N4EAUgpjMzPLrxSS',
  }),
})

// Create QueryClient for tests
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
    },
  },
})

vi.mock('../../lib/Audio')

/**
 * Counts how many WebTorrent-backed file-transfer clients a room builds. The
 * real one is expensive and talks to trackers; what matters here is only how
 * many of it a render produces.
 */
const { fileTransferConstructions } = vi.hoisted(() => ({
  fileTransferConstructions: vi.fn(),
}))

vi.mock('services/FileTransfer', () => ({
  FileTransferService: class {
    fileTransfer = {
      offer: vi.fn(async () => 'magnet:a'),
      rescind: vi.fn(async () => {}),
      rescindAll: vi.fn(async () => {}),
      isOffering: vi.fn(() => false),
    }

    constructor() {
      fileTransferConstructions()
    }
  },
}))

/**
 * What the room subscribed to each action, so a test can play a peer's part.
 * Trystero calls a receiver with the data and the sending peer's context.
 */
const { actionReceivers } = vi.hoisted(() => ({
  actionReceivers: new Map<
    string,
    (data: unknown, context: { peerId: string }) => void
  >(),
}))

vi.mock('@trystero-p2p/torrent', () => ({
  joinRoom: () => ({
    makeAction: (actionName: string) => ({
      send: mockMessagedSender,
      onMessage: (
        receiver: (data: unknown, context: { peerId: string }) => void
      ) => {
        actionReceivers.set(actionName, receiver)

        return () => {}
      },
      onReceiveProgress: () => () => {},
    }),
    ping: () => Promise.resolve(0),
    leave: async () => {},
    getSelf: async () => ({ peerId: 'self-peer-id' }),
    getPeers: () => ({}),
    addStream: async () => {},
    removeStream: () => {},
    replaceTrack: async () => {},
    onPeerJoin: () => () => {},
    onPeerLeave: () => () => {},
    onPeerStream: () => () => {},
  }),
}))

const RouteStub = ({ children }: PropsWithChildren) => {
  return (
    <QueryClientProvider client={queryClient}>
      <Router initialEntries={['/public/abc123']}>
        <SettingsContext.Provider value={userSettingsStub}>
          <Routes>
            <Route path="/public/:roomId" element={children}></Route>
          </Routes>
        </SettingsContext.Provider>
      </Router>
    </QueryClientProvider>
  )
}

const RoomStub = (props: RoomProps) => {
  return (
    <Room
      encryptionService={mockEncryptionService}
      timeService={mockTimeService}
      {...props}
    />
  )
}

describe('Room', () => {
  test('is available', () => {
    render(
      <RouteStub>
        <RoomStub userId={mockUserId} roomId={mockRoomId} />
      </RouteStub>
    )
  })

  test('send button is disabled', () => {
    render(
      <RouteStub>
        <RoomStub userId={mockUserId} roomId={mockRoomId} />
      </RouteStub>
    )

    const sendButton = screen.getByLabelText('Send')

    expect(sendButton).toBeDisabled()
  })

  test('inputting text enabled send button', async () => {
    render(
      <RouteStub>
        <RoomStub userId={mockUserId} roomId={mockRoomId} />
      </RouteStub>
    )

    const sendButton = screen.getByLabelText('Send')
    const textInput = screen.getByPlaceholderText('Your message')

    await userEvent.type(textInput, 'hello')

    expect(sendButton).not.toBeDisabled()
  })

  test('sending a message clears the text input', async () => {
    render(
      <RouteStub>
        <RoomStub userId={mockUserId} roomId={mockRoomId} />
      </RouteStub>
    )

    const sendButton = screen.getByLabelText('Send')
    const textInput = screen.getByPlaceholderText('Your message')

    await userEvent.type(textInput, 'hello')
    await userEvent.click(sendButton)

    expect(textInput).toHaveValue('')
  })

  test('builds one file-transfer client for the room, not one per render', async () => {
    fileTransferConstructions.mockClear()

    render(
      <RouteStub>
        <RoomStub userId={mockUserId} roomId={mockRoomId} />
      </RouteStub>
    )

    const sendButton = screen.getByLabelText('Send')
    const textInput = screen.getByPlaceholderText('Your message')

    await userEvent.type(textInput, 'hello')
    await userEvent.click(sendButton)

    // The room re-renders on every peer-list change, typing event, sending
    // state change and connection refresh. Keying the file transfer on an
    // `rtcConfig` object literal rebuilt during render meant a fresh
    // WebTorrent client for each one — while the core held on to the first,
    // so every later one was both dead weight and a split source of truth
    // about what is being seeded.
    expect(fileTransferConstructions).toHaveBeenCalledTimes(1)
  })

  test('message is sent to listed peers', async () => {
    render(
      <RouteStub>
        <RoomStub
          getUuid={mockGetUuid.mockImplementation(() => 'abc123')}
          userId={mockUserId}
          roomId={mockRoomId}
        />
      </RouteStub>
    )

    // A peer is listed, and so sent messages, once it announces itself.
    await act(async () => {
      actionReceivers.get(
        `${ActionNamespace.GROUP}.${PeerAction.PEER_METADATA}`
      )?.(
        { userId: 'peer-user', customUsername: '', publicKeyString: 'AAAA' },
        { peerId: 'peer-1' }
      )
    })
    // Listing it is what has the room greet it with the history.
    await waitFor(() =>
      expect(mockMessagedSender).toHaveBeenCalledWith(
        { authorKeys: [], entries: [] },
        { target: 'peer-1' }
      )
    )

    const sendButton = screen.getByLabelText('Send')
    const textInput = screen.getByPlaceholderText('Your message')

    await userEvent.type(textInput, 'hello')
    await userEvent.click(sendButton)

    // Signed before it is sent, so it goes out once the signature is made.
    await waitFor(() =>
      expect(mockMessagedSender).toHaveBeenCalledWith(
        {
          authorId: mockUserId,
          text: 'hello',
          timeSent: mockNowTime,
          id: 'abc123',
          signature: expect.any(String),
        },
        { target: 'peer-1' }
      )
    )
  })
})
