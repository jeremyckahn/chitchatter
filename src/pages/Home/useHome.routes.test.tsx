import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { FC, ReactNode } from 'react'
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useParams,
} from 'react-router-dom'
import type { ShellContextProps } from 'contexts/ShellContext'
import { ShellContext } from 'contexts/ShellContext'

import { useHome } from './useHome'

vi.mock('config/router', () => ({
  routerType: 'browser',
}))

const MockShellContextProvider: FC<{ children: ReactNode }> = ({
  children,
}) => {
  return (
    // NOTE: Only properties necessary for the tests are mocked
    <ShellContext.Provider
      value={{ setTitle: vi.fn() } as unknown as ShellContextProps}
    >
      {children}
    </ShellContext.Provider>
  )
}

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
  render(
    <MockShellContextProvider>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/" element={<HomeHarness />} />
          <Route path="/public/:roomId" element={<RoomProbe />} />
          <Route path="/private/:roomId" element={<RoomProbe />} />
        </Routes>
      </MemoryRouter>
    </MockShellContextProvider>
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

  it('should keep the secret of a pasted password link in the hash', () => {
    joinRoom(
      `${window.location.origin}/private/room#secret=abc`,
      'Join private room'
    )

    expect(screen.getByTestId('room-id').textContent).toBe('room')
    expect(screen.getByTestId('hash').textContent).toBe('#secret=abc')
  })

  it('should join the linked room when a pasted link has a trailing slash', () => {
    joinRoom(`${window.location.origin}/public/room/`, 'Join public room')

    expect(screen.getByTestId('room-id').textContent).toBe('room')
  })
})
