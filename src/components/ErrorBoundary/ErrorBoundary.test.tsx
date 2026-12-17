import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { ErrorBoundary } from './ErrorBoundary'

const Thrower = (): never => {
  throw new TypeError('kaboom')
}

describe('ErrorBoundary', () => {
  // React, jsdom and the boundary all report what it catches, which is
  // expected here and would only bury the test output.
  const silenceCaughtError = (event: ErrorEvent) => {
    event.preventDefault()
  }

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    window.addEventListener('error', silenceCaughtError)
  })

  afterEach(() => {
    window.removeEventListener('error', silenceCaughtError)
    vi.restoreAllMocks()
  })

  test('renders its children while they do not throw', () => {
    render(
      <ErrorBoundary fallback="fallback">
        <p>fine</p>
      </ErrorBoundary>
    )

    screen.getByText('fine')
    expect(screen.queryByText('fallback')).toBeNull()
  })

  test('shows its fallback, and not the error, when its children throw', () => {
    render(
      <ErrorBoundary fallback={<p>fallback</p>}>
        <Thrower />
      </ErrorBoundary>
    )

    screen.getByText('fallback')
    expect(screen.queryByText('kaboom')).toBeNull()
  })

  test('shows the error when it has no fallback', () => {
    render(
      <MemoryRouter>
        <ErrorBoundary>
          <Thrower />
        </ErrorBoundary>
      </MemoryRouter>
    )

    screen.getByText('kaboom')
  })

  test('logs what it catches', () => {
    render(
      <ErrorBoundary fallback="fallback">
        <Thrower />
      </ErrorBoundary>
    )

    expect(console.error).toHaveBeenCalledWith(
      'Uncaught error:',
      expect.objectContaining({ message: 'kaboom' }),
      expect.anything()
    )
  })

  test('reports what it catches to onError', () => {
    const onError = vi.fn()

    render(
      <ErrorBoundary fallback="fallback" onError={onError}>
        <Thrower />
      </ErrorBoundary>
    )

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'kaboom' })
    )
  })
})
