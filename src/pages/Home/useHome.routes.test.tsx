import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useParams,
} from 'react-router-dom'

import { useHome } from './useHome'

vi.mock('config/router', () => ({
  routerType: 'browser',
}))

const HomeHarness = () => {
  const {
    roomName,
    handleRoomNameChange,
    handleJoinPublicRoomClick,
    handleJoinPrivateRoomClick,
  } = useHome()

  return (
    <>
      <input
        aria-label="Room name"
        value={roomName}
        onChange={handleRoomNameChange}
      />
      <button onClick={handleJoinPublicRoomClick}>Join public room</button>
      <button onClick={handleJoinPrivateRoomClick}>Join private room</button>
    </>
  )
}

// Shows what the room pages read: `useParams().roomId` and the URL hash
const RoomProbe = () => {
  const { roomId } = useParams()
  const { hash } = useLocation()

  return (
    <>
      <output data-testid="room-id">{roomId}</output>
      <output data-testid="hash">{hash}</output>
    </>
  )
}

const renderApp = (initialPath = '/') =>
  // No ShellContext provider: `useHome` only calls `setTitle`, and the
  // context's default value provides a no-op one.
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/" element={<HomeHarness />} />
        <Route path="/public/:roomId" element={<RoomProbe />} />
        <Route path="/private/:roomId" element={<RoomProbe />} />
      </Routes>
    </MemoryRouter>
  )

const joinRoom = (value: string, button: string) => {
  renderApp()
  fireEvent.change(screen.getByLabelText('Room name'), { target: { value } })
  fireEvent.click(screen.getByText(button))
}

describe('useHome room routes', () => {
  it.each(['team #1', 'what?', '100%', 'a/b', 'café'])(
    'should give the room page the typed room name %j as its roomId',
    roomName => {
      joinRoom(roomName, 'Join public room')

      expect(screen.getByTestId('room-id').textContent).toBe(roomName)
    }
  )

  it.each(['/public/a%2Fb', '/public/a%252Fb', '/public/team%20%231'])(
    'should join the same room as the pasted room link %s',
    path => {
      renderApp(path)

      const roomIdFromLink = screen.getByTestId('room-id').textContent

      cleanup()

      joinRoom(`${window.location.origin}${path}`, 'Join public room')

      expect(screen.getByTestId('room-id').textContent).toBe(roomIdFromLink)
    }
  )

  it('should not carry the fragment of a pasted password link over', () => {
    joinRoom(
      `${window.location.origin}/private/room#secret=abc`,
      'Join private room'
    )

    expect(screen.getByTestId('room-id').textContent).toBe('room')
    expect(screen.getByTestId('hash').textContent).toBe('')
  })

  it('should join the linked room when a pasted link has a trailing slash', () => {
    joinRoom(`${window.location.origin}/public/room/`, 'Join public room')

    expect(screen.getByTestId('room-id').textContent).toBe('room')
  })
})
