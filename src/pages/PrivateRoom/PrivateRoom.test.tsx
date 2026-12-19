import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { encryption, PrivateRoomCredentials } from 'core/crypto/Encryption'

import { invalidLinkNotice, PrivateRoom } from './PrivateRoom'

vi.mock('components/Room', () => ({
  Room: ({
    roomId,
    privateRoomCredentials,
  }: {
    roomId: string
    privateRoomCredentials?: PrivateRoomCredentials
  }) => (
    <div data-testid="room">
      {`${roomId}|${privateRoomCredentials?.secret ?? ''}|${privateRoomCredentials?.transportRoomId ?? ''}`}
    </div>
  ),
}))

vi.mock('hooks/useThrottledRoomMount', () => ({
  useThrottledRoomMount: () => true,
}))

vi.mock('services/Notification', () => ({
  notification: { requestPermission: () => {} },
}))

const roomId = 'team-sync-2026'
const legacySecret = 'pn9emZ19UNxo/0Ml/imYLDIu43ihuVNpGsmBglQR5OQ='
const currentSecret = 'v2.HkewEwK6hKoGia0Kcg25zaypd5eEMDAwbMjltBdOY5A='

const renderPrivateRoom = (hash = '') => {
  window.history.replaceState(null, '', `/private/${roomId}${hash}`)

  return render(
    <MemoryRouter initialEntries={[`/private/${roomId}`]}>
      <Routes>
        <Route
          path="/private/:roomId"
          element={<PrivateRoom userId="user-1" />}
        />
      </Routes>
    </MemoryRouter>
  )
}

const renderPrivateRoomWithNavigation = (initialRoomId: string, hash = '') => {
  window.history.replaceState(null, '', `/private/${initialRoomId}${hash}`)

  return render(
    <MemoryRouter initialEntries={[`/private/${initialRoomId}`]}>
      <Routes>
        <Route
          path="/private/:roomId"
          element={
            <>
              <PrivateRoom userId="user-1" />
              <Link to="/private/other-room">Go to other room</Link>
            </>
          }
        />
      </Routes>
    </MemoryRouter>
  )
}

/**
 * Asserts the room was joined with `secret`, and under the transport room ID
 * derived from it rather than under the room's bare name.
 */
const expectRoomJoinedWith = async (secret: string) => {
  const { transportRoomId } = await encryption.derivePrivateRoomCredentials(
    roomId,
    secret
  )

  expect(transportRoomId).not.toBe(roomId)
  expect(await screen.findByTestId('room')).toHaveTextContent(
    `${roomId}|${secret}|${transportRoomId}`
  )
}

describe('PrivateRoom', () => {
  beforeEach(() => {
    vi.spyOn(encryption, 'encodePassword').mockResolvedValue(currentSecret)
    vi.spyOn(encryption, 'resolveRoomLinkSecret').mockResolvedValue(
      currentSecret
    )
  })

  afterEach(() => {
    window.history.replaceState(null, '', '/')
  })

  test('asks for the password when the link carries no secret', () => {
    renderPrivateRoom()

    expect(screen.getByLabelText('Password')).toBeInTheDocument()
    expect(screen.queryByTestId('room')).not.toBeInTheDocument()
  })

  test('offers a generated passphrase when the link carries no secret', () => {
    renderPrivateRoom()

    expect(
      screen.getByRole('button', { name: 'Generate passphrase' })
    ).toBeInTheDocument()
  })

  test('joins with the secret derived from the typed password', async () => {
    renderPrivateRoom()

    await userEvent.type(screen.getByLabelText('Password'), 'sunshine42{Enter}')

    await expectRoomJoinedWith(currentSecret)
    expect(encryption.encodePassword).toHaveBeenCalledWith(roomId, 'sunshine42')
  })

  test('upgrades a legacy link secret without asking for the password', async () => {
    renderPrivateRoom(`#secret=${encodeURIComponent(legacySecret)}`)

    await expectRoomJoinedWith(currentSecret)
    expect(encryption.resolveRoomLinkSecret).toHaveBeenCalledExactlyOnceWith(
      roomId,
      legacySecret
    )
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument()
  })

  test('falls back to the password prompt for an unreadable link', async () => {
    vi.mocked(encryption.resolveRoomLinkSecret).mockResolvedValue(undefined)

    renderPrivateRoom('#secret=garbage')

    expect(await screen.findByText(invalidLinkNotice)).toBeInTheDocument()
    expect(screen.getByLabelText('Password')).toBeInTheDocument()
    expect(screen.queryByTestId('room')).not.toBeInTheDocument()
  })

  test('does not offer a generated passphrase after an unreadable link', async () => {
    vi.mocked(encryption.resolveRoomLinkSecret).mockResolvedValue(undefined)

    renderPrivateRoom('#secret=garbage')

    // Regression: a peer following a link was offered a new password, which
    // would have left them alone in the room with no error shown.
    expect(await screen.findByText(invalidLinkNotice)).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Generate passphrase' })
    ).not.toBeInTheDocument()
  })

  test('falls back to the password prompt when a link cannot be resolved', async () => {
    vi.mocked(encryption.resolveRoomLinkSecret).mockRejectedValue(
      new Error('derivation failed')
    )

    renderPrivateRoom(`#secret=${encodeURIComponent(currentSecret)}`)

    expect(await screen.findByText(invalidLinkNotice)).toBeInTheDocument()
  })

  test('derives the secret from a pwd link parameter once', async () => {
    renderPrivateRoom('#pwd=sunshine42')

    await expectRoomJoinedWith(currentSecret)
    // Regression: the parameter was re-derived on every render.
    expect(encryption.encodePassword).toHaveBeenCalledExactlyOnceWith(
      roomId,
      'sunshine42'
    )
  })

  test('starts fresh when the room ID changes without a reload', async () => {
    renderPrivateRoomWithNavigation(roomId)

    await userEvent.type(screen.getByLabelText('Password'), 'sunshine42{Enter}')
    await expectRoomJoinedWith(currentSecret)

    await userEvent.click(
      screen.getByRole('link', { name: 'Go to other room' })
    )

    // Regression: the previous room's secret was reused for the new room.
    expect(await screen.findByLabelText('Password')).toBeInTheDocument()
    expect(screen.queryByTestId('room')).not.toBeInTheDocument()
  })

  test('does not carry an unreadable link notice into the next room', async () => {
    vi.mocked(encryption.resolveRoomLinkSecret).mockResolvedValue(undefined)

    renderPrivateRoomWithNavigation(roomId, '#secret=garbage')

    expect(await screen.findByText(invalidLinkNotice)).toBeInTheDocument()

    // The open password dialog hides the rest of the page from the
    // accessibility tree, so the link has to be queried as hidden.
    await userEvent.click(
      screen.getByRole('link', { name: 'Go to other room', hidden: true })
    )

    // The next room has no link of its own, so it asks for the password
    // without blaming a link it was never given.
    expect(await screen.findByLabelText('Password')).toBeInTheDocument()
    expect(screen.queryByText(invalidLinkNotice)).not.toBeInTheDocument()
    expect(screen.queryByTestId('room')).not.toBeInTheDocument()
  })

  test('clears the secret from the address bar', async () => {
    renderPrivateRoom(`#secret=${encodeURIComponent(currentSecret)}`)

    await expectRoomJoinedWith(currentSecret)
    await waitFor(() => {
      expect(window.location.hash).not.toContain('secret')
    })
  })
})
