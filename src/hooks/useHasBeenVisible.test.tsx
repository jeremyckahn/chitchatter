import { act, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { useHasBeenVisible } from './useHasBeenVisible'

/**
 * Stands in for the browser's observer, which jsdom lacks: a test reports
 * intersections through {@link FakeIntersectionObserver.intersect}.
 */
class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = []

  readonly observed: Element[] = []

  disconnect = vi.fn()

  constructor(
    private readonly callback: (entries: { isIntersecting: boolean }[]) => void,
    readonly options?: IntersectionObserverInit
  ) {
    FakeIntersectionObserver.instances.push(this)
  }

  observe = (element: Element) => {
    this.observed.push(element)
  }

  intersect = (isIntersecting: boolean) => {
    act(() => this.callback([{ isIntersecting }]))
  }
}

const Probe = () => {
  const ref = useRef<HTMLDivElement>(null)
  const hasBeenVisible = useHasBeenVisible(ref)

  return <div ref={ref}>{hasBeenVisible ? 'visible' : 'not yet'}</div>
}

const latestObserver = () => {
  const observer = FakeIntersectionObserver.instances.at(-1)

  if (!observer) throw new Error('Expected an IntersectionObserver')

  return observer
}

describe('useHasBeenVisible', () => {
  beforeEach(() => {
    FakeIntersectionObserver.instances = []
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test('is false until the element comes into view, then stays true', () => {
    render(<Probe />)

    const observer = latestObserver()

    expect(observer.observed).toEqual([screen.getByText('not yet')])

    observer.intersect(false)
    screen.getByText('not yet')

    observer.intersect(true)
    screen.getByText('visible')
    expect(observer.disconnect).toHaveBeenCalled()

    // Scrolling away again does not un-see it
    observer.intersect(false)
    screen.getByText('visible')
  })

  test('counts an element just outside the viewport as visible', () => {
    render(<Probe />)

    expect(latestObserver().options?.rootMargin).toBe('200px')
  })

  test('stops observing when unmounted', () => {
    const { unmount } = render(<Probe />)
    const observer = latestObserver()

    unmount()

    expect(observer.disconnect).toHaveBeenCalled()
  })

  test('treats everything as visible where the browser cannot observe', () => {
    vi.stubGlobal('IntersectionObserver', undefined)

    render(<Probe />)

    screen.getByText('visible')
  })
})
