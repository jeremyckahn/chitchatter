import { resolveSelectedSound } from 'config/soundNames'
import { createMemoryStorage } from 'core/adapters/noop'
import { StorageAdapter } from 'core/adapters/types'
import { pickUserPreferences, UserSettings } from 'core/models/settings'
import { SerializationService } from 'core/settings/serialization'
import {
  SettingsManager,
  userSettingsStorageKey,
} from 'core/settings/SettingsManager'
import {
  getEmbeddingSiteSettingsStorageKey,
  SettingsLocation,
  SettingsScope,
} from 'models/settingsLocation'

/**
 * Runs `task` while no other task holding the lock called `name` runs, in
 * this window or in any other tab or frame that shares its storage.
 */
export type RunExclusively = (
  name: string,
  task: () => Promise<void>
) => Promise<void>

/**
 * {@link RunExclusively} through the Web Locks API, whose locks are shared by
 * every tab and frame of an origin, within the same storage partition. Where
 * the API is missing (outside a secure context), `task` runs unguarded.
 */
export const runExclusivelyAcrossTabs: RunExclusively = async (name, task) => {
  if (!('locks' in navigator)) {
    await task()
    return
  }

  await navigator.locks.request(name, task)
}

/** A view of `storage` that reads it but drops every write. */
const createReadOnlyStorage = (storage: StorageAdapter): StorageAdapter => ({
  ...storage,
  setItem: <T>(_key: string, value: T) => Promise.resolve(value),
  removeItem: () => Promise.resolve(),
})

export interface SettingsStore {
  location: SettingsLocation
  /** Saves to the profile at `location`. */
  manager: SettingsManager
}

/**
 * Loads `manager`'s profile, layered over `defaults`, with its sound mapped to
 * one this instance serves (see {@link resolveSelectedSound}).
 */
const loadProfile = async (
  manager: SettingsManager,
  defaults: UserSettings
): Promise<UserSettings> => {
  const userSettings = await manager.load(defaults)

  return {
    ...userSettings,
    selectedSound: resolveSelectedSound(userSettings.selectedSound),
  }
}

/**
 * Loads `manager`'s profile, layered over `defaults`, and saves it at once,
 * so that a profile loaded for the first time exists in storage from then on.
 *
 * Both happen under one lock, keyed by the profile's storage key. Otherwise
 * two instances loading the same new profile at once (two tabs, or two embeds
 * on one page) would each create an identity of their own, and every later
 * save from either would replace the other's, so the user's identity would
 * change from one load to the next.
 */
const loadAndSave = async (
  manager: SettingsManager,
  storageKey: string,
  defaults: UserSettings,
  runExclusively: RunExclusively
): Promise<UserSettings> => {
  let userSettings = defaults

  await runExclusively(`chitchatter:${storageKey}`, async () => {
    userSettings = await loadProfile(manager, defaults)
    await manager.save(userSettings)
  })

  return userSettings
}

/**
 * Loads the profile at `location`, layered over `defaults`, and returns the
 * manager that saves it.
 *
 * Layering persisted settings over the defaults is what migrates data saved
 * by an older version: a setting added since then takes its default rather
 * than arriving undefined.
 */
export const loadSettingsStore = async ({
  location,
  storage,
  isEmbedded,
  defaults,
  serializationService,
  runExclusively = runExclusivelyAcrossTabs,
}: {
  location: SettingsLocation
  storage: StorageAdapter
  isEmbedded: boolean
  defaults: UserSettings
  serializationService: SerializationService
  runExclusively?: RunExclusively
}): Promise<SettingsStore & { userSettings: UserSettings }> => {
  // The user's own profile. Only the user's own context writes it, and not
  // when embedded even there: an embedded instance applies its host's
  // configuration, which is not the user's own.
  const mainManager = new SettingsManager({
    storage:
      location.scope === SettingsScope.MAIN && !isEmbedded
        ? storage
        : createReadOnlyStorage(storage),
    serializationService,
  })

  switch (location.scope) {
    case SettingsScope.MAIN:
      return {
        location,
        manager: mainManager,
        userSettings: await loadAndSave(
          mainManager,
          userSettingsStorageKey,
          defaults,
          runExclusively
        ),
      }

    case SettingsScope.EMBEDDING_SITE:
    case SettingsScope.EPHEMERAL: {
      // An embedding site chooses the room, so it must never see the user's
      // own identity: that would hand every site the same id, display name
      // and public key, to link the user across sites. Only the user's
      // preferences, which peers never receive, carry over. They seed the
      // site's profile; once it has been saved, the site's own copy applies.
      const siteDefaults = {
        ...defaults,
        ...pickUserPreferences(await loadProfile(mainManager, defaults)),
      }

      if (location.scope === SettingsScope.EPHEMERAL) {
        const manager = new SettingsManager({
          storage: createMemoryStorage(),
          serializationService,
        })

        return { location, manager, userSettings: siteDefaults }
      }

      const storageKey = getEmbeddingSiteSettingsStorageKey(location.hostOrigin)
      const manager = new SettingsManager({
        storage,
        serializationService,
        storageKey,
      })

      return {
        location,
        manager,
        userSettings: await loadAndSave(
          manager,
          storageKey,
          siteDefaults,
          runExclusively
        ),
      }
    }
  }
}
