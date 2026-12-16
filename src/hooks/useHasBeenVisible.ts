import { RefObject, useEffect, useState } from 'react'

/**
 * How far outside its scroll container an element counts as visible, so that
 * media just below the fold has started loading by the time it is scrolled to.
 */
const visibilityMargin = '200px'

const scrollingOverflowValues = new Set(['auto', 'scroll', 'overlay'])

/**
 * The nearest ancestor of `element` that scrolls vertically, or `null` if the
 * page itself is what scrolls.
 *
 * An observer measuring against the viewport clips its target to every
 * scrolling ancestor before applying its margin, so an element below the fold
 * of a scrolling transcript would only count once it was really on screen.
 * Observing against the transcript itself makes the margin extend it instead.
 */
export const getScrollParent = (element: Element): Element | null => {
  for (
    let parent = element.parentElement;
    parent !== null;
    parent = parent.parentElement
  ) {
    if (scrollingOverflowValues.has(getComputedStyle(parent).overflowY)) {
      return parent
    }
  }

  return null
}

/**
 * Whether the element in `ref` has been on screen, or near it, at least once.
 *
 * Latched: once true it stays true, since what it gates (a download) should
 * not stop when the element scrolls away. Where `IntersectionObserver` is
 * unavailable it is true from the start, so content still loads rather than
 * waiting for a signal that never comes.
 */
export const useHasBeenVisible = (ref: RefObject<Element | null>): boolean => {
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
      { root: getScrollParent(element), rootMargin: visibilityMargin }
    )

    observer.observe(element)

    return () => observer.disconnect()
  }, [ref, hasBeenVisible])

  return hasBeenVisible
}
