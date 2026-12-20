import { describe, expect, test, vi } from 'vitest'

import { userSettingsStorageKey } from 'core/settings/SettingsManager'

import {
  deletePersistedSettings,
  FrameLike,
  getEmbeddingSiteSettingsStorageKey,
  getParentFrameOriginFromBrowser,
  isFramedOnlyBySameOrigin,
  resolveSettingsLocation,
  SettingsScope,
} from './settingsLocation'

const appOrigin = 'https://chitchatter.example'
const hostOrigin = 'https://host.example'

const createDomStringList = (
  items: readonly string[]
): Pick<DOMStringList, 'length' | 'item'> => ({
  length: items.length,
  item: index => items[index] ?? null,
})

/** A window that is not framed: its `parent` is itself. */
const createTopFrame = (origin: string): FrameLike => {
  const frame: FrameLike = {
    get parent() {
      return frame
    },
    location: { origin },
  }

  return frame
}

/** A window on another origin, whose location the browser will not reveal. */
const createCrossOriginTopFrame = (): FrameLike => {
  const frame: FrameLike = {
    get parent() {
      return frame
    },
    location: {
      get origin(): string {
        throw new DOMException('Blocked a cross-origin frame', 'SecurityError')
      },
    },
  }

  return frame
}

const createChildFrame = (
  parent: FrameLike,
  origin: string,
  ancestorOrigins?: readonly string[]
): FrameLike => ({
  parent,
  location: {
    origin,
    ...(ancestorOrigins && {
      ancestorOrigins: createDomStringList(ancestorOrigins),
    }),
  },
})

describe('isFramedOnlyBySameOrigin', () => {
  test('is true for a window that is not framed', () => {
    expect(isFramedOnlyBySameOrigin(createTopFrame(appOrigin))).toBe(true)
  })

  test('is true for a window that is not framed, even with an opaque origin', () => {
    expect(isFramedOnlyBySameOrigin(createTopFrame('null'))).toBe(true)
  })

  test('is true when every ancestor is on the same origin', () => {
    const top = createTopFrame(appOrigin)
    const middle = createChildFrame(top, appOrigin)

    expect(isFramedOnlyBySameOrigin(createChildFrame(middle, appOrigin))).toBe(
      true
    )
  })

  test('is false when the parent is cross-origin', () => {
    const frame = createChildFrame(createCrossOriginTopFrame(), appOrigin)

    expect(isFramedOnlyBySameOrigin(frame)).toBe(false)
  })

  test('is false when the parent reports a different origin', () => {
    const frame = createChildFrame(createTopFrame(hostOrigin), appOrigin)

    expect(isFramedOnlyBySameOrigin(frame)).toBe(false)
  })

  test('is false when only the top window is cross-origin', () => {
    const top = createCrossOriginTopFrame()
    const middle = createChildFrame(top, appOrigin)

    expect(isFramedOnlyBySameOrigin(createChildFrame(middle, appOrigin))).toBe(
      false
    )
  })

  test('is false when a cross-origin page sits between same-origin frames', () => {
    // The page in the middle is the one that chose this frame's URL, so a
    // same-origin top window does not make the frame the user's own.
    const top = createTopFrame(appOrigin)
    const middle = createChildFrame(top, hostOrigin)

    expect(isFramedOnlyBySameOrigin(createChildFrame(middle, appOrigin))).toBe(
      false
    )
  })

  test('is false for an opaque origin framed by another opaque origin', () => {
    // Sandboxed frames both report "null" without being the same origin.
    const frame = createChildFrame(createTopFrame('null'), 'null')

    expect(isFramedOnlyBySameOrigin(frame)).toBe(false)
  })

  test('terminates on a cyclic frame tree', () => {
    const frames: FrameLike[] = []
    const first: FrameLike = {
      get parent() {
        return frames[1] ?? first
      },
      location: { origin: appOrigin },
    }
    const second = createChildFrame(first, appOrigin)

    frames.push(first, second)

    expect(isFramedOnlyBySameOrigin(first)).toBe(true)
  })
})

describe('getParentFrameOriginFromBrowser', () => {
  const top = createTopFrame(hostOrigin)

  test('returns the closest ancestor origin the browser reports', () => {
    const frame = createChildFrame(top, appOrigin, [
      hostOrigin,
      'https://top.example',
    ])

    expect(getParentFrameOriginFromBrowser(frame)).toBe(hostOrigin)
  })

  test('returns null when the browser does not report ancestor origins', () => {
    expect(
      getParentFrameOriginFromBrowser(createChildFrame(top, appOrigin))
    ).toBe(null)
  })

  test('returns null for a window that is not framed', () => {
    const frame = createChildFrame(top, appOrigin, [])

    expect(getParentFrameOriginFromBrowser(frame)).toBe(null)
  })

  test('returns null when the parent origin is hidden', () => {
    // E.g. the embedding page set referrerpolicy="no-referrer" on the iframe.
    const frame = createChildFrame(top, appOrigin, ['null'])

    expect(getParentFrameOriginFromBrowser(frame)).toBe(null)
  })
})

describe('resolveSettingsLocation', () => {
  test("uses the user's own profile when only framed by the same origin", () => {
    expect(
      resolveSettingsLocation({
        hasOnlySameOriginAncestors: true,
        confirmedHostOrigin: hostOrigin,
      })
    ).toEqual({ scope: SettingsScope.MAIN })
  })

  test("uses the embedding site's profile when its origin is confirmed", () => {
    expect(
      resolveSettingsLocation({
        hasOnlySameOriginAncestors: false,
        confirmedHostOrigin: hostOrigin,
      })
    ).toEqual({ scope: SettingsScope.EMBEDDING_SITE, hostOrigin })
  })

  test('keeps nothing when the embedding origin is not confirmed', () => {
    expect(
      resolveSettingsLocation({
        hasOnlySameOriginAncestors: false,
        confirmedHostOrigin: null,
      })
    ).toEqual({ scope: SettingsScope.EPHEMERAL })
  })
})

describe('getEmbeddingSiteSettingsStorageKey', () => {
  test("differs from the user's own profile", () => {
    expect(getEmbeddingSiteSettingsStorageKey(hostOrigin)).not.toBe(
      userSettingsStorageKey
    )
  })

  test('differs between sites', () => {
    expect(getEmbeddingSiteSettingsStorageKey(hostOrigin)).not.toBe(
      getEmbeddingSiteSettingsStorageKey('https://other.example')
    )
  })
})

describe('deletePersistedSettings', () => {
  const createStorage = () => ({
    clear: vi.fn(() => Promise.resolve()),
    removeItem: vi.fn((_key: string) => Promise.resolve()),
  })

  test("clears everything from the user's own profile", async () => {
    const storage = createStorage()

    await deletePersistedSettings({ scope: SettingsScope.MAIN }, storage)

    expect(storage.clear).toHaveBeenCalledTimes(1)
    expect(storage.removeItem).not.toHaveBeenCalled()
  })

  test("removes only the embedding site's profile", async () => {
    const storage = createStorage()

    await deletePersistedSettings(
      { scope: SettingsScope.EMBEDDING_SITE, hostOrigin },
      storage
    )

    expect(storage.clear).not.toHaveBeenCalled()
    expect(storage.removeItem).toHaveBeenCalledTimes(1)
    expect(storage.removeItem).toHaveBeenCalledWith(
      getEmbeddingSiteSettingsStorageKey(hostOrigin)
    )
  })

  test('touches nothing when nothing was kept', async () => {
    const storage = createStorage()

    await deletePersistedSettings({ scope: SettingsScope.EPHEMERAL }, storage)

    expect(storage.clear).not.toHaveBeenCalled()
    expect(storage.removeItem).not.toHaveBeenCalled()
  })
})
