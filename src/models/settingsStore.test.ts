import { describe, expect, test, vi } from 'vitest'

import { createMemoryStorage } from 'core/adapters/noop'
import { StorageAdapter } from 'core/adapters/types'
import { ColorMode, UserSettings } from 'core/models/settings'
import { userSettingsStorageKey } from 'core/settings/SettingsManager'
import {
  getEmbeddingSiteSettingsStorageKey,
  SettingsLocation,
  SettingsScope,
} from 'models/settingsLocation'
import { mockSerialization } from 'test-utils/mocks/mockSerializationService'
import { userSettingsStubFactory } from 'test-utils/stubs/userSettings'

import { loadSettingsStore, RunExclusively } from './settingsStore'

const hostOrigin = 'https://host.example'
const siteLocation: SettingsLocation = {
  scope: SettingsScope.EMBEDDING_SITE,
  hostOrigin,
}
const siteStorageKey = getEmbeddingSiteSettingsStorageKey(hostOrigin)

/** Runs tasks one at a time, as the Web Locks API does for one lock. */
const createSerialRunner = (): RunExclusively => {
  let queue: Promise<void> = Promise.resolve()

  return (_name, task) => {
    const run = queue.then(task)

    queue = run.catch(() => {})

    return run
  }
}

/** Runs every task at once, as if there were no lock. */
const runUnguarded: RunExclusively = (_name, task) => task()

const createStorage = async (
  storedSettings: ReadonlyMap<string, UserSettings> = new Map()
): Promise<StorageAdapter> => {
  const storage = createMemoryStorage()

  for (const [key, settings] of storedSettings) {
    await storage.setItem(
      key,
      await mockSerialization.serializeUserSettings(settings)
    )
  }

  return storage
}

const load = (
  storage: StorageAdapter,
  defaults: UserSettings,
  overrides: Partial<Parameters<typeof loadSettingsStore>[0]> = {}
) =>
  loadSettingsStore({
    location: siteLocation,
    storage,
    isEmbedded: true,
    defaults,
    serializationService: mockSerialization,
    runExclusively: createSerialRunner(),
    ...overrides,
  })

describe('loadSettingsStore', () => {
  describe('with a sound saved under another base path', () => {
    const createStorageWithForeignSound = () =>
      createStorage(
        new Map([
          [
            userSettingsStorageKey,
            userSettingsStubFactory({
              selectedSound: '/chitchatter/sounds/chime.mp3',
            }),
          ],
        ])
      )

    test("corrects the user's own profile in a single save", async () => {
      const storage = await createStorageWithForeignSound()
      const setItemSpy = vi.spyOn(storage, 'setItem')

      const { userSettings } = await load(storage, userSettingsStubFactory(), {
        location: { scope: SettingsScope.MAIN },
        isEmbedded: false,
      })

      expect(userSettings.selectedSound).toBe('/sounds/chime.mp3')
      expect(setItemSpy).toHaveBeenCalledTimes(1)
      await expect(
        storage.getItem(userSettingsStorageKey)
      ).resolves.toMatchObject({ selectedSound: '/sounds/chime.mp3' })
    })

    test.each<SettingsLocation>([
      siteLocation,
      { scope: SettingsScope.EPHEMERAL },
    ])('corrects the sound carried over to $scope', async location => {
      const storage = await createStorageWithForeignSound()

      const { userSettings } = await load(storage, userSettingsStubFactory(), {
        location,
      })

      expect(userSettings.selectedSound).toBe('/sounds/chime.mp3')
    })
  })

  test('saves a new site profile as soon as it is loaded', async () => {
    const storage = await createStorage()
    const defaults = userSettingsStubFactory({ userId: 'fresh-user' })

    await load(storage, defaults)

    await expect(storage.getItem(siteStorageKey)).resolves.toMatchObject({
      userId: 'fresh-user',
    })
  })

  test('gives concurrent loads of a new site profile one identity', async () => {
    // Two embeds of the same site, or two tabs, loading it for the first
    // time. Each brings a fresh identity; only one may become the profile's.
    const storage = await createStorage()
    const runExclusively = createSerialRunner()

    const [first, second] = await Promise.all([
      load(storage, userSettingsStubFactory({ userId: 'first-user' }), {
        runExclusively,
      }),
      load(storage, userSettingsStubFactory({ userId: 'second-user' }), {
        runExclusively,
      }),
    ])

    expect(second.userSettings.userId).toBe(first.userSettings.userId)
    await expect(storage.getItem(siteStorageKey)).resolves.toMatchObject({
      userId: first.userSettings.userId,
    })
  })

  test('relies on the lock to give concurrent loads one identity', async () => {
    // Shows the lock is what the previous test depends on.
    const storage = await createStorage()

    const [first, second] = await Promise.all([
      load(storage, userSettingsStubFactory({ userId: 'first-user' }), {
        runExclusively: runUnguarded,
      }),
      load(storage, userSettingsStubFactory({ userId: 'second-user' }), {
        runExclusively: runUnguarded,
      }),
    ])

    expect(second.userSettings.userId).not.toBe(first.userSettings.userId)
  })

  test("locks on the profile's own storage key", async () => {
    const storage = await createStorage()
    const runExclusively = vi.fn<RunExclusively>((_name, task) => task())

    await load(storage, userSettingsStubFactory(), { runExclusively })

    expect(runExclusively).toHaveBeenCalledWith(
      expect.stringContaining(siteStorageKey),
      expect.any(Function)
    )
  })

  test("never writes the user's own profile for an embedding site", async () => {
    const ownSettings = userSettingsStubFactory({ userId: 'own-user' })
    const storage = await createStorage(
      new Map([[userSettingsStorageKey, ownSettings]])
    )
    const setItemSpy = vi.spyOn(storage, 'setItem')

    await load(storage, userSettingsStubFactory())

    expect(setItemSpy.mock.calls.map(([key]) => key)).toEqual([siteStorageKey])
  })

  test("seeds a new site profile with the user's preferences only", async () => {
    const storage = await createStorage(
      new Map([
        [
          userSettingsStorageKey,
          userSettingsStubFactory({
            userId: 'own-user',
            customUsername: 'Alice',
            colorMode: ColorMode.LIGHT,
          }),
        ],
      ])
    )

    const { userSettings } = await load(
      storage,
      userSettingsStubFactory({ userId: 'fresh-user' })
    )

    expect(userSettings).toMatchObject({
      userId: 'fresh-user',
      customUsername: '',
      colorMode: ColorMode.LIGHT,
    })
  })

  test('saves nothing for an embedding site that is not confirmed', async () => {
    const storage = await createStorage()
    const setItemSpy = vi.spyOn(storage, 'setItem')

    await load(storage, userSettingsStubFactory(), {
      location: { scope: SettingsScope.EPHEMERAL },
    })

    expect(setItemSpy).not.toHaveBeenCalled()
  })

  test("saves the user's own profile in their own context", async () => {
    const storage = await createStorage()

    await load(storage, userSettingsStubFactory({ userId: 'own-user' }), {
      location: { scope: SettingsScope.MAIN },
      isEmbedded: false,
    })

    await expect(
      storage.getItem(userSettingsStorageKey)
    ).resolves.toMatchObject({ userId: 'own-user' })
  })

  test("never writes the user's own profile when embedded in their context", async () => {
    const storage = await createStorage()
    const setItemSpy = vi.spyOn(storage, 'setItem')

    await load(storage, userSettingsStubFactory(), {
      location: { scope: SettingsScope.MAIN },
      isEmbedded: true,
    })

    expect(setItemSpy).not.toHaveBeenCalled()
  })
})
