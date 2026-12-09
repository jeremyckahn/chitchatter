import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { PASSPHRASE_WORD_COUNT } from 'core/crypto/passphrase'
import { progressIndicatorDelay } from 'hooks/useDelayedFlag'

import {
  passphraseGeneratorHint,
  PasswordPrompt,
  unlockFailedMessage,
  weakPasswordMessage,
} from './PasswordPrompt'

const createDeferred = () => {
  let resolve: () => void = () => {}
  let reject: (reason: unknown) => void = () => {}
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })

  return { promise, resolve, reject }
}

interface RenderPromptOptions {
  notice?: string
  showPassphraseGenerator?: boolean
}

const renderPrompt = (
  onPasswordEntered: (password: string) => Promise<void>,
  { notice, showPassphraseGenerator = true }: RenderPromptOptions = {}
) =>
  render(
    <MemoryRouter>
      <PasswordPrompt
        isOpen
        onPasswordEntered={onPasswordEntered}
        notice={notice}
        showPassphraseGenerator={showPassphraseGenerator}
      />
    </MemoryRouter>
  )

const getPasswordField = () => screen.getByLabelText('Password')

describe('PasswordPrompt', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  test('submits the entered password', async () => {
    const onPasswordEntered = vi.fn(async () => {})

    renderPrompt(onPasswordEntered)

    await userEvent.type(getPasswordField(), 'sunshine42{Enter}')

    expect(onPasswordEntered).toHaveBeenCalledExactlyOnceWith('sunshine42')
  })

  test('locks the form while the room secret is being derived', async () => {
    const deferred = createDeferred()
    const onPasswordEntered = vi.fn(() => deferred.promise)

    renderPrompt(onPasswordEntered)

    await userEvent.type(getPasswordField(), 'sunshine42{Enter}')

    expect(getPasswordField()).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Go back' })).toBeDisabled()
    expect(
      screen.getByRole('button', { name: 'Generate passphrase' })
    ).toBeDisabled()

    await act(async () => {
      deferred.resolve()
    })
  })

  test('ignores repeated submissions while unlocking', async () => {
    const deferred = createDeferred()
    const onPasswordEntered = vi.fn(() => deferred.promise)

    renderPrompt(onPasswordEntered)

    await userEvent.type(getPasswordField(), 'sunshine42{Enter}')
    // The field is disabled now, so submit the form directly, as a second
    // Enter press or a double tap would.
    const form = getPasswordField().closest('form')

    await act(async () => {
      form?.requestSubmit()
    })

    expect(onPasswordEntered).toHaveBeenCalledOnce()

    await act(async () => {
      deferred.resolve()
    })
  })

  test('shows progress only once unlocking takes noticeable time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const deferred = createDeferred()

    renderPrompt(() => deferred.promise)

    await userEvent.type(getPasswordField(), 'sunshine42{Enter}')

    expect(screen.queryByText('Unlocking room…')).not.toBeInTheDocument()

    await act(async () => {
      vi.advanceTimersByTime(progressIndicatorDelay)
    })

    expect(
      screen.getByRole('button', { name: 'Unlocking room…' })
    ).toBeDisabled()

    await act(async () => {
      deferred.resolve()
    })
  })

  test('shows an error and unlocks the form when derivation fails', async () => {
    const onPasswordEntered = vi.fn(async () => {
      throw new Error('derivation failed')
    })

    renderPrompt(onPasswordEntered)

    await userEvent.type(getPasswordField(), 'sunshine42{Enter}')

    expect(await screen.findByText(unlockFailedMessage)).toBeInTheDocument()
    expect(getPasswordField()).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled()
  })

  test('refocuses the field after a failed unlock and clears the error on edit', async () => {
    const onPasswordEntered = vi.fn(async () => {
      throw new Error('derivation failed')
    })

    renderPrompt(onPasswordEntered)

    await userEvent.type(getPasswordField(), 'sunshine42{Enter}')
    await screen.findByText(unlockFailedMessage)

    // Disabling the field while unlocking dropped focus; the user should be
    // able to retype without clicking back into it.
    expect(getPasswordField()).toHaveFocus()

    await userEvent.keyboard('!')

    expect(screen.queryByText(unlockFailedMessage)).not.toBeInTheDocument()
    expect(getPasswordField()).toHaveValue('sunshine42!')
  })

  test('warns about a weak password but still submits it', async () => {
    const onPasswordEntered = vi.fn(async () => {})

    renderPrompt(onPasswordEntered)

    await userEvent.type(getPasswordField(), 'sunshine42')

    expect(screen.getByText(weakPasswordMessage)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled()

    await userEvent.keyboard('{Enter}')

    expect(onPasswordEntered).toHaveBeenCalledExactlyOnceWith('sunshine42')
  })

  test('does not warn about an empty field or a strong password', async () => {
    renderPrompt(async () => {})

    expect(screen.queryByText(weakPasswordMessage)).not.toBeInTheDocument()

    await userEvent.type(getPasswordField(), 'Xq7#mP2$vL9@wR4!')

    expect(screen.queryByText(weakPasswordMessage)).not.toBeInTheDocument()
  })

  test('fills the field with a generated passphrase in clear text', async () => {
    renderPrompt(async () => {})

    await userEvent.type(getPasswordField(), 'sunshine42')
    await userEvent.click(
      screen.getByRole('button', { name: 'Generate passphrase' })
    )

    expect(getPasswordField()).toHaveProperty(
      'value',
      expect.stringMatching(
        new RegExp(`^\\p{L}+(-\\p{L}+){${PASSPHRASE_WORD_COUNT - 1}}$`, 'u')
      )
    )
    expect(getPasswordField()).toHaveAttribute('type', 'text')
    expect(screen.queryByText(weakPasswordMessage)).not.toBeInTheDocument()
  })

  test('says the generator is only for new rooms', () => {
    renderPrompt(async () => {})

    expect(
      screen.getByRole('button', { name: 'Generate passphrase' })
    ).toHaveAccessibleDescription(passphraseGeneratorHint)
  })

  test('offers no generator unless asked to', () => {
    render(
      <MemoryRouter>
        <PasswordPrompt isOpen onPasswordEntered={async () => {}} />
      </MemoryRouter>
    )

    expect(
      screen.queryByRole('button', { name: 'Generate passphrase' })
    ).not.toBeInTheDocument()
    expect(screen.queryByText(passphraseGeneratorHint)).not.toBeInTheDocument()
  })

  test('shows a notice when one is given', () => {
    renderPrompt(async () => {}, {
      notice: 'This room link could not be read.',
    })

    expect(
      screen.getByText('This room link could not be read.')
    ).toBeInTheDocument()
  })
})
