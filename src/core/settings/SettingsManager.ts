import { StorageAdapter } from 'core/adapters/types'
import { UserSettings } from 'core/models/settings'
import {
  SerializationService,
  StoredUserSettings,
} from 'core/settings/serialization'

export const userSettingsStorageKey = 'userSettings'

/**
 * Loads, merges and persists user settings.
 *
 * Settings go through {@link SerializationService} on the way to and from
 * storage. They are stored with their identity keys as `CryptoKey`s, which
 * IndexedDB keeps non-extractable, and what comes back out is checked: see
 * {@link SettingsManager.load}.
 */
export class SettingsManager {
  private readonly storage: StorageAdapter

  private readonly serializationService: SerializationService

  private readonly storageKey: string

  constructor({
    storage,
    serializationService,
    storageKey = userSettingsStorageKey,
  }: {
    storage: StorageAdapter
    serializationService: SerializationService
    storageKey?: string
  }) {
    this.storage = storage
    this.serializationService = serializationService
    this.storageKey = storageKey
  }

  /**
   * Reads persisted settings, layered over `defaults`.
   *
   * Layering is the migration strategy: a setting added since the user last
   * saved is absent from storage and so takes its default, rather than arriving
   * as `undefined`.
   *
   * The stored identity keys are migrated or replaced, and the result written
   * back straight away, when they are not a pair this version would have
   * stored:
   *
   * - Keys stored as base64 strings, as every version before non-extractable
   *   keys stored them, are imported with the private key non-extractable. The
   *   user keeps their identity, and the settings no longer hold a string a
   *   script could copy. (The storage engine may keep the old bytes on disk
   *   until it compacts them; that is outside what a page can control.)
   * - Keys that are not usable at all are replaced by the identity in
   *   `defaults`. The user gets a new identity, but keeps their preferences,
   *   rather than being unable to start the app.
   */
  load = async (defaults: UserSettings): Promise<UserSettings> => {
    const serializedDefaults =
      await this.serializationService.serializeUserSettings(defaults)
    const persisted = await this.storage.getItem<Partial<StoredUserSettings>>(
      this.storageKey
    )
    const layered: StoredUserSettings = { ...serializedDefaults, ...persisted }

    const loaded =
      (await this.serializationService.deserializeUserSettings(layered)) ??
      (await this.serializationService.deserializeUserSettings({
        ...layered,
        publicKey: serializedDefaults.publicKey,
        privateKey: serializedDefaults.privateKey,
      }))

    if (loaded === null) {
      throw new TypeError('The default settings hold no usable identity keys')
    }

    if (persisted && persisted.privateKey !== loaded.privateKey) {
      try {
        await this.save(loaded)
      } catch {
        // Best-effort. The settings are usable in memory either way, and a
        // failed write (a full quota, or storage that cannot clone a
        // `CryptoKey`) must not stop the app from starting: what is stored is
        // left as it was, and the next load migrates it again.
      }
    }

    return loaded
  }

  save = async (userSettings: UserSettings): Promise<UserSettings> => {
    await this.storage.setItem(
      this.storageKey,
      await this.serializationService.serializeUserSettings(userSettings)
    )

    return userSettings
  }

  update = async (
    userSettings: UserSettings,
    changes: Partial<UserSettings>
  ): Promise<UserSettings> => this.save({ ...userSettings, ...changes })
}
