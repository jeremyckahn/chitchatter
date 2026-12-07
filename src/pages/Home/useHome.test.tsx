import { Mock } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useNavigate } from 'react-router-dom'
import type { FC, ReactNode } from 'react'
import type { ShellContextProps } from 'contexts/ShellContext'
import { ShellContext } from 'contexts/ShellContext'

import { useHome } from './useHome'

vi.mock('react-router-dom', () => ({
  useNavigate: vi.fn(),
}))

vi.mock('config/router', () => ({
  routerType: 'browser',
}))

const mockSetTitle = vi.fn()

const MockShellContextProvider: FC<{ children: ReactNode }> = ({
  children,
}) => {
  return (
    // NOTE: Only properties necessary for the tests are mocked
    <ShellContext.Provider
      value={{ setTitle: mockSetTitle } as unknown as ShellContextProps}
    >
      {children}
    </ShellContext.Provider>
  )
}

describe('useHome Hook', () => {
  beforeEach(() => {
    vi.clearAllMocks()

    Object.defineProperty(window, 'location', {
      writable: true,
      value: {
        origin: 'http://localhost:3000',
      },
    })
  })

  it('should initialize with a UUID roomName and correct initial state', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    expect(result.current.roomName).toBeDefined()
    expect(result.current.showEmbedCode).toBe(false)
    expect(result.current.isRoomNameValid).toBe(true) // UUID is not empty
  })

  it('should call setTitle on mount', () => {
    renderHook(() => useHome(), { wrapper: MockShellContextProvider })
    expect(mockSetTitle).toHaveBeenCalledWith('Chitchatter')
  })

  it('should update roomName state when handleRoomNameChange is called', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })
    const event = {
      target: { value: 'newRoomName' },
    } as React.ChangeEvent<HTMLInputElement>

    act(() => {
      result.current.handleRoomNameChange(event)
    })

    expect(result.current.roomName).toBe('newRoomName')
  })

  it('should strip the room name prefix when handleRoomNameChange is called', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    const event = {
      target: { value: 'http://localhost:3000/public/prefixedRoomName' },
    } as React.ChangeEvent<HTMLInputElement>

    act(() => {
      result.current.handleRoomNameChange(event)
    })

    expect(result.current.roomName).toBe('prefixedRoomName')
  })

  it('should handle form submit', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })
    const event = {
      preventDefault: vi.fn(),
    } as unknown as React.SyntheticEvent<HTMLFormElement>

    act(() => {
      result.current.handleFormSubmit(event)
    })

    expect(event.preventDefault).toHaveBeenCalled()
  })

  it('should navigate to the public room when handleJoinPublicRoomClick is called', () => {
    const navigate = vi.fn()

    ;(useNavigate as Mock).mockReturnValue(navigate)

    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleJoinPublicRoomClick()
    })

    expect(navigate).toHaveBeenCalledWith(`/public/${result.current.roomName}`)
  })

  it('should navigate to the private room when handleJoinPrivateRoomClick is called', () => {
    const navigate = vi.fn()

    ;(useNavigate as Mock).mockReturnValue(navigate)
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleJoinPrivateRoomClick()
    })

    expect(navigate).toHaveBeenCalledWith(`/private/${result.current.roomName}`)
  })

  // handleRoomNameChange only reads `event.target.value`, so an object with
  // just that property stands in for the input's change event.
  const roomNameChangeEvent = (value: string) =>
    ({ target: { value } }) as React.ChangeEvent<HTMLInputElement>

  const joinHandlers = [
    ['handleJoinPublicRoomClick', 'public'],
    ['handleJoinPrivateRoomClick', 'private'],
  ] as const

  describe.each(joinHandlers)('%s', (joinHandler, roomType) => {
    it.each([
      ['team #1', 'team%20%231'],
      ['what?', 'what%3F'],
      ['100%', '100%25'],
      ['a/b', 'a%2Fb'],
    ])(
      'should encode the room name %j as one path segment',
      (roomName, encodedRoomName) => {
        const navigate = vi.fn()

        ;(useNavigate as Mock).mockReturnValue(navigate)

        const { result } = renderHook(() => useHome(), {
          wrapper: MockShellContextProvider,
        })

        act(() => {
          result.current.setRoomName(roomName)
        })

        act(() => {
          result.current[joinHandler]()
        })

        expect(navigate).toHaveBeenCalledWith(`/${roomType}/${encodedRoomName}`)
      }
    )
  })

  it('should reject a typed room name that contains %2F', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleRoomNameChange(roomNameChangeEvent('a%2Fb'))
    })

    expect(result.current.isRoomNameValid).toBe(false)
    expect(result.current.roomNameError).toBeDefined()
  })

  it('should accept a typed room name that contains a slash', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleRoomNameChange(roomNameChangeEvent('a/b'))
    })

    expect(result.current.isRoomNameValid).toBe(true)
    expect(result.current.roomNameError).toBeUndefined()
  })

  it('should decode the room name from a pasted room link', () => {
    const navigate = vi.fn()

    ;(useNavigate as Mock).mockReturnValue(navigate)

    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleRoomNameChange(
        roomNameChangeEvent('http://localhost:3000/public/team%20%231')
      )
    })

    expect(result.current.roomName).toBe('team #1')

    act(() => {
      result.current.handleJoinPublicRoomClick()
    })

    expect(navigate).toHaveBeenCalledWith('/public/team%20%231')
  })

  it('should keep the fragment of a pasted password link when joining', () => {
    const navigate = vi.fn()

    ;(useNavigate as Mock).mockReturnValue(navigate)

    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleRoomNameChange(
        roomNameChangeEvent('http://localhost:3000/private/room#secret=abc')
      )
    })

    expect(result.current.roomName).toBe('room')

    act(() => {
      result.current.handleJoinPrivateRoomClick()
    })

    expect(navigate).toHaveBeenCalledWith('/private/room#secret=abc')
  })

  it('should keep the query of a pasted room link when joining', () => {
    const navigate = vi.fn()

    ;(useNavigate as Mock).mockReturnValue(navigate)

    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleRoomNameChange(
        roomNameChangeEvent('http://localhost:3000/public/room?embed=1')
      )
    })

    expect(result.current.roomName).toBe('room')

    act(() => {
      result.current.handleJoinPublicRoomClick()
    })

    expect(navigate).toHaveBeenCalledWith('/public/room?embed=1')
  })

  it('should drop the pasted link fragment once the room name is edited', () => {
    const navigate = vi.fn()

    ;(useNavigate as Mock).mockReturnValue(navigate)

    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleRoomNameChange(
        roomNameChangeEvent('http://localhost:3000/private/room#secret=abc')
      )
    })

    act(() => {
      result.current.handleRoomNameChange(roomNameChangeEvent('room2'))
    })

    act(() => {
      result.current.handleJoinPrivateRoomClick()
    })

    expect(navigate).toHaveBeenCalledWith('/private/room2')
  })

  it.each([
    ['a trailing slash', 'http://localhost:3000/public/room/'],
    ['extra path segments', 'http://localhost:3000/public/room/extra'],
  ])(
    'should only take the first path segment of a pasted link with %s',
    (_description, link) => {
      const navigate = vi.fn()

      ;(useNavigate as Mock).mockReturnValue(navigate)

      const { result } = renderHook(() => useHome(), {
        wrapper: MockShellContextProvider,
      })

      act(() => {
        result.current.handleRoomNameChange(roomNameChangeEvent(link))
      })

      expect(result.current.roomName).toBe('room')

      act(() => {
        result.current.handleJoinPublicRoomClick()
      })

      expect(navigate).toHaveBeenCalledWith('/public/room')
    }
  )

  it.each([
    ['http://localhost:3000/public/a%2Fb', 'a/b'],
    ['http://localhost:3000/public/a%252Fb', 'a/b'],
  ])(
    'should read the pasted link %s as the room its page would open',
    (link, expectedRoomName) => {
      const navigate = vi.fn()

      ;(useNavigate as Mock).mockReturnValue(navigate)

      const { result } = renderHook(() => useHome(), {
        wrapper: MockShellContextProvider,
      })

      act(() => {
        result.current.handleRoomNameChange(roomNameChangeEvent(link))
      })

      // React Router gives the room page `a/b` as the roomId for both links
      expect(result.current.roomName).toBe(expectedRoomName)
      expect(result.current.isRoomNameValid).toBe(true)

      act(() => {
        result.current.handleJoinPublicRoomClick()
      })

      expect(navigate).toHaveBeenCalledWith('/public/a%2Fb')
    }
  )

  it('should keep a pasted room link name that is not valid percent-encoding', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleRoomNameChange(
        roomNameChangeEvent('http://localhost:3000/public/100%')
      )
    })

    expect(result.current.roomName).toBe('100%')
  })

  it('should not treat a link to another site as a room link', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    const link = 'https://example.com/public/room#secret=abc'

    act(() => {
      result.current.handleRoomNameChange(roomNameChangeEvent(link))
    })

    expect(result.current.roomName).toBe(link)
  })

  it('should not decode a room name that was typed rather than pasted', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleRoomNameChange(roomNameChangeEvent('team%20one'))
    })

    expect(result.current.roomName).toBe('team%20one')
  })

  it('should set showEmbedCode to true when handleGetEmbedCodeClick is called', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleGetEmbedCodeClick()
    })

    expect(result.current.showEmbedCode).toBe(true)
  })

  it('should set showEmbedCode to false when handleEmbedCodeWindowClose is called', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.handleGetEmbedCodeClick() // First, open it
      result.current.handleEmbedCodeWindowClose()
    })

    expect(result.current.showEmbedCode).toBe(false)
  })

  it('should validate room name correctly', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    act(() => {
      result.current.setRoomName('')
    })
    expect(result.current.isRoomNameValid).toBe(false)

    act(() => {
      result.current.setRoomName('validRoomName')
    })
    expect(result.current.isRoomNameValid).toBe(true)
  })

  it('should handle room names without any prefix', () => {
    const { result } = renderHook(() => useHome(), {
      wrapper: MockShellContextProvider,
    })

    const event = {
      target: { value: 'plainRoomName' },
    } as React.ChangeEvent<HTMLInputElement>

    act(() => {
      result.current.handleRoomNameChange(event)
    })

    expect(result.current.roomName).toBe('plainRoomName')
  })
})
