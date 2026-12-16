import { RefObject, useEffect, useState } from 'react'

/**
 * How far outside the viewport an element counts as visible, so that media just
 * below the fold has started loading by the time it is scrolled to.
 */
const visibilityMargin = '200px'

/**
 * Whether the element in `ref` has been on screen, or near it, at least once.
 *
 * Latched: once true it stays true, since what it gates (a download) should
 * not stop when the element scrolls away. Where `IntersectionObserver` is
 * unavailable it is true from the start, so content still loads rather than
 * waiting for a signal that never comes.
 */
export const useHasBeenVisible = (ref: RefObject<Element | null>) => {
  const [hasBeenVisible, setHasBeenVisible] = useState(
    () => typeof IntersectionObserver === 'undefined'
  )

  useEffect(() => {
    const element = ref.current

    if (hasBeenVisible || !element) return undefined

    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(({ isIntersecting }) => isIntersecting)) {
          setHasBeenVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: visibilityMargin }
    )

    observer.observe(element)

    return () => observer.disconnect()
  }, [ref, hasBeenVisible])

  return hasBeenVisible
}
