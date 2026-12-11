import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  getSecureRandomIndex,
  pickDistinctSecureRandom,
  pickSecureRandom,
} from 'core/crypto/random'

const UINT32_RANGE = 2 ** 32

/**
 * Makes `crypto.getRandomValues` fill a `Uint32Array` with `values`, one per
 * call, in order.
 */
const stubRandomValues = (values: readonly number[]) => {
  const queue = [...values]

  return vi
    .spyOn(globalThis.crypto, 'getRandomValues')
    .mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
      const next = queue.shift()

      if (next === undefined) throw new Error('No stubbed random value left')
      if (!(array instanceof Uint32Array)) throw new Error('Expected Uint32')

      array[0] = next

      return array
    })
}

describe('getSecureRandomIndex', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('stays within [0, exclusiveMax)', () => {
    for (const exclusiveMax of [1, 2, 3, 7, 628, 1000]) {
      for (let draw = 0; draw < 200; draw++) {
        const index = getSecureRandomIndex(exclusiveMax)

        expect(Number.isInteger(index)).toBe(true)
        expect(index).toBeGreaterThanOrEqual(0)
        expect(index).toBeLessThan(exclusiveMax)
      }
    }
  })

  it('maps a drawn value onto the range by its remainder', () => {
    stubRandomValues([10])

    expect(getSecureRandomIndex(3)).toBe(1)
  })

  it('draws again when a value is at or above the unbiased limit', () => {
    // With 3 values, 2^32 % 3 = 1, so the very top value would bias index 0.
    const getRandomValues = stubRandomValues([UINT32_RANGE - 1, 5])

    expect(getSecureRandomIndex(3)).toBe(2)
    expect(getRandomValues).toHaveBeenCalledTimes(2)
  })

  it('keeps the highest value below the limit', () => {
    // The limit for 3 is 2^32 - 1, so 2^32 - 2 is accepted on the first draw.
    const getRandomValues = stubRandomValues([UINT32_RANGE - 2])

    expect(getSecureRandomIndex(3)).toBe((UINT32_RANGE - 2) % 3)
    expect(getRandomValues).toHaveBeenCalledOnce()
  })
})

describe('pickSecureRandom', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('picks the item at the drawn index', () => {
    stubRandomValues([1])

    expect(pickSecureRandom(['a', 'b', 'c'])).toBe('b')
  })

  it('only picks items from the list', () => {
    const items = ['a', 'b', 'c']

    for (let draw = 0; draw < 100; draw++) {
      expect(items).toContain(pickSecureRandom(items))
    }
  })

  it('throws on an empty list', () => {
    expect(() => pickSecureRandom([])).toThrow('Cannot pick from an empty list')
  })
})

describe('pickDistinctSecureRandom', () => {
  it('picks the requested number of different items from the list', () => {
    const items = ['a', 'b', 'c', 'd', 'e']

    for (let draw = 0; draw < 100; draw++) {
      const picks = pickDistinctSecureRandom(items, 3)

      expect(picks).toHaveLength(3)
      expect(new Set(picks).size).toBe(3)
      for (const pick of picks) expect(items).toContain(pick)
    }
  })

  it('can pick every item, each once', () => {
    const items = ['a', 'b', 'c', 'd', 'e']

    expect([...pickDistinctSecureRandom(items, items.length)].sort()).toEqual(
      items
    )
  })

  it('picks nothing when asked for nothing', () => {
    expect(pickDistinctSecureRandom(['a'], 0)).toEqual([])
    expect(pickDistinctSecureRandom([], 0)).toEqual([])
  })

  it('does not change the list it picks from', () => {
    const items = ['a', 'b', 'c', 'd', 'e']

    pickDistinctSecureRandom(items, 4)

    expect(items).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it.each([-1, 1.5, Number.NaN])('refuses a count of %s', count => {
    expect(() => pickDistinctSecureRandom(['a', 'b'], count)).toThrow(
      RangeError
    )
  })

  it('refuses more picks than the list has', () => {
    expect(() => pickDistinctSecureRandom(['a', 'b'], 3)).toThrow(RangeError)
  })
})
