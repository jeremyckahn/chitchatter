import { beforeAll, describe, expect, it, vi } from 'vitest'

import { createMemoryStorage } from 'core/adapters/noop'
import { StorageAdapter } from 'core/adapters/types'
import { deriveUserId, deriveUserIdFromKey } from 'core/chat/identity'
import {
  encryption,
  isIdentityPrivateKey,
  isIdentityPublicKey,
} from 'core/crypto/Encryption'
import { ColorMode, UserSettings } from 'core/models/settings'
import {
  ExtractablePrivateKeyError,
  serialization,
} from 'core/settings/serialization'
import {
  SettingsManager,
  userSettingsStorageKey,
} from 'core/settings/SettingsManager'
import {
  generateLegacyIdentity,
  LegacyIdentity,
} from 'test-utils/legacyIdentity'

let defaults: UserSettings

beforeAll(async () => {
  const { publicKey, privateKey } = await encryption.generateKeyPair()

  defaults = {
    userId: await deriveUserIdFromKey(encryption, publicKey),
    customUsername: '',
    colorMode: ColorMode.DARK,
    playSoundOnNewMessage: true,
    showNotificationOnNewMessage: true,
    showActiveTypingStatus: true,
    autoLoadMedia: true,
    isEnhancedConnectivityEnabled: true,
    publicKey,
    privateKey,
    selectedSound: 'default',
  }
}, 30_000)

/**
 * Storage that structured-clones every value on the way in and out, as
 * IndexedDB does, so that a test sees what a real reload would: a `CryptoKey`
 * survives, a function or a class instance does not.
 */
const createCloningStorage = (): StorageAdapter => {
  const storage = createMemoryStorage()

  return {
    getItem: async <T>(key: string) => {
      const value = await storage.getItem<T>(key)

      return value === null ? null : structuredClone(value)
    },
    setItem: async <T>(key: string, value: T) => {
      await storage.setItem(key, structuredClone(value))

      return value
    },
    removeItem: storage.removeItem,
  }
}

const createManager = () => {
  const storage = createCloningStorage()

  return {
    storage,
    manager: new SettingsManager({
      storage,
      serializationService: serialization,
    }),
  }
}

const readStored = (storage: StorageAdapter) =>
  storage.getItem<Record<string, unknown>>(userSettingsStorageKey)

describe('SettingsManager', () => {
  it('returns the defaults when nothing has been persisted', async () => {
    const { manager } = createManager()

    await expect(manager.load(defaults)).resolves.toMatchObject({
      userId: defaults.userId,
      colorMode: ColorMode.DARK,
      customUsername: '',
    })
  })

  it('round-trips settings through storage, CryptoKeys included', async () => {
    const { manager } = createManager()

    await manager.save({ ...defaults, customUsername: 'Ada' })

    const loaded = await manager.load(defaults)

    expect(loaded.customUsername).toBe('Ada')
    // The keys survive as usable CryptoKeys, not as the base64 they are stored as.
    expect(loaded.publicKey.type).toBe('public')
    expect(loaded.privateKey.type).toBe('private')
    await expect(encryption.stringifyCryptoKey(loaded.publicKey)).resolves.toBe(
      await encryption.stringifyCryptoKey(defaults.publicKey)
    )
  })

  it('stores the identity keys as CryptoKeys, never as strings', async () => {
    const { storage, manager } = createManager()

    await manager.save(defaults)

    const stored = await readStored(storage)

    expect(isIdentityPublicKey(stored?.['publicKey'])).toBe(true)
    expect(isIdentityPrivateKey(stored?.['privateKey'])).toBe(true)
  })

  it('stores a private key that cannot be read back out of storage', async () => {
    const { storage, manager } = createManager()

    await manager.save(defaults)

    const storedPrivateKey = (await readStored(storage))?.['privateKey']

    if (!isIdentityPrivateKey(storedPrivateKey)) {
      throw new Error('no private key was stored')
    }

    // What the report's proof of concept did with the stored key.
    expect(storedPrivateKey.extractable).toBe(false)
    await expect(
      globalThis.crypto.subtle.exportKey('pkcs8', storedPrivateKey)
    ).rejects.toThrow()
  })

  it('refuses to store an extractable private key', async () => {
    const { storage, manager } = createManager()
    const { keyPair } = await generateLegacyIdentity()

    await expect(
      manager.save({ ...defaults, ...keyPair })
    ).rejects.toBeInstanceOf(ExtractablePrivateKeyError)
    await expect(readStored(storage)).resolves.toBeNull()
  })

  it('keeps the identity across a reload', async () => {
    const { manager } = createManager()

    await manager.save(defaults)

    const loaded = await manager.load(defaults)
    const signature = await encryption.signString(loaded.privateKey, 'hello')

    // A real reload gets structured clones, not the keys it saved.
    expect(loaded.privateKey).not.toBe(defaults.privateKey)
    expect(loaded.userId).toBe(defaults.userId)
    await expect(
      encryption.verifySignature(defaults.publicKey, signature, 'hello')
    ).resolves.toBe(true)
  })

  it('does not rewrite settings that need no migration', async () => {
    const { storage, manager } = createManager()

    await manager.save(defaults)

    const setItem = vi.spyOn(storage, 'setItem')

    await manager.load(defaults)

    expect(setItem).not.toHaveBeenCalled()
  })

  it('fills in a setting absent from older persisted data', async () => {
    const { storage, manager } = createManager()

    await manager.save({ ...defaults, colorMode: ColorMode.LIGHT })

    // Simulate data written before `showActiveTypingStatus` existed.
    const stored = await storage.getItem<Record<string, unknown>>(
      userSettingsStorageKey
    )

    delete stored?.['showActiveTypingStatus']
    await storage.setItem(userSettingsStorageKey, stored)

    const loaded = await manager.load(defaults)

    expect(loaded.showActiveTypingStatus).toBe(defaults.showActiveTypingStatus)
    // The settings that *were* persisted still win over the defaults.
    expect(loaded.colorMode).toBe(ColorMode.LIGHT)
  })

  it('merges a partial change over the current settings', async () => {
    const { manager } = createManager()

    const updated = await manager.update(defaults, {
      customUsername: 'Grace',
    })

    expect(updated.customUsername).toBe('Grace')
    expect(updated.userId).toBe(defaults.userId)
    await expect(manager.load(defaults)).resolves.toMatchObject({
      customUsername: 'Grace',
    })
  })

  it('migrates a stored random user id to the one derived from the key', async () => {
    const { storage, manager } = createManager()

    await manager.save(defaults)

    // What settings saved before ids were derived from keys look like.
    const stored = await storage.getItem<Record<string, unknown>>(
      userSettingsStorageKey
    )

    await storage.setItem(userSettingsStorageKey, {
      ...stored,
      userId: '3f8a2c1e-0b7d-4e59-9a16-5c2d8e7f4b01',
    })

    await expect(manager.load(defaults)).resolves.toMatchObject({
      userId: defaults.userId,
    })
  })

  it('cannot be made to keep a user id that does not belong to the key', async () => {
    const { manager } = createManager()

    const saved = await manager.update(defaults, { userId: 'chosen-by-hand' })

    expect(saved.userId).toBe('chosen-by-hand')
    // Corrected on the way back in, which every load and import goes through.
    await expect(manager.load(defaults)).resolves.toMatchObject({
      userId: defaults.userId,
    })
  })

  describe('identity keys stored by an earlier version', () => {
    let legacy: LegacyIdentity
    let legacyUserId: string

    beforeAll(async () => {
      legacy = await generateLegacyIdentity()
      legacyUserId = await deriveUserId(legacy.publicKeyString)
    }, 30_000)

    /**
     * Writes settings the way every version before non-extractable keys did:
     * both identity keys as base64 strings.
     */
    const seedLegacySettings = async (
      storage: StorageAdapter,
      overrides: Record<string, unknown> = {}
    ) => {
      const {
        publicKey: _publicKey,
        privateKey: _privateKey,
        ...rest
      } = defaults

      await storage.setItem(userSettingsStorageKey, {
        ...rest,
        userId: legacyUserId,
        customUsername: 'Ada',
        colorMode: ColorMode.LIGHT,
        publicKey: legacy.publicKeyString,
        privateKey: legacy.privateKeyString,
        ...overrides,
      })
    }

    it('keeps the user’s identity', async () => {
      const { storage, manager } = createManager()

      await seedLegacySettings(storage)

      const loaded = await manager.load(defaults)

      expect(loaded.userId).toBe(legacyUserId)
      expect(loaded.userId).not.toBe(defaults.userId)
      await expect(
        encryption.stringifyCryptoKey(loaded.publicKey)
      ).resolves.toBe(legacy.publicKeyString)
    })

    it('keeps the user’s preferences', async () => {
      const { storage, manager } = createManager()

      await seedLegacySettings(storage)

      await expect(manager.load(defaults)).resolves.toMatchObject({
        customUsername: 'Ada',
        colorMode: ColorMode.LIGHT,
      })
    })

    it('migrates the private key to one that signs as the same user', async () => {
      const { storage, manager } = createManager()

      await seedLegacySettings(storage)

      const { privateKey } = await manager.load(defaults)
      const signature = await encryption.signString(privateKey, 'hello')

      // Verified with the key the earlier version made, so it is the same key.
      await expect(
        encryption.verifySignature(legacy.keyPair.publicKey, signature, 'hello')
      ).resolves.toBe(true)
    })

    it('migrates the private key to a non-extractable one', async () => {
      const { storage, manager } = createManager()

      await seedLegacySettings(storage)

      const { privateKey } = await manager.load(defaults)

      expect(privateKey.extractable).toBe(false)
      await expect(
        globalThis.crypto.subtle.exportKey('pkcs8', privateKey)
      ).rejects.toThrow()
    })

    it('removes the private key string from storage', async () => {
      const { storage, manager } = createManager()

      await seedLegacySettings(storage)
      await manager.load(defaults)

      const stored = await readStored(storage)

      expect(isIdentityPublicKey(stored?.['publicKey'])).toBe(true)
      expect(isIdentityPrivateKey(stored?.['privateKey'])).toBe(true)
      expect(Object.values(stored ?? {})).not.toContain(legacy.privateKeyString)
    })

    it('migrates once: the next load reads the migrated keys as they are', async () => {
      const { storage, manager } = createManager()

      await seedLegacySettings(storage)
      await manager.load(defaults)

      const setItem = vi.spyOn(storage, 'setItem')
      const reloaded = await manager.load(defaults)

      expect(setItem).not.toHaveBeenCalled()
      expect(reloaded.userId).toBe(legacyUserId)
      expect(reloaded.customUsername).toBe('Ada')
    })

    it('migrates again if an older tab writes the string back', async () => {
      const { storage, manager } = createManager()

      await seedLegacySettings(storage)
      await manager.load(defaults)
      // A tab still running the earlier version saves its settings.
      await seedLegacySettings(storage, { customUsername: 'Grace' })

      const loaded = await manager.load(defaults)
      const stored = await readStored(storage)

      expect(loaded.userId).toBe(legacyUserId)
      expect(loaded.customUsername).toBe('Grace')
      expect(isIdentityPrivateKey(stored?.['privateKey'])).toBe(true)
    })

    it('still loads, and retries next time, when the migrated settings cannot be written', async () => {
      const storage = createCloningStorage()
      const manager = new SettingsManager({
        storage: {
          ...storage,
          setItem: async () => {
            // What IndexedDB throws when it cannot clone a value.
            throw new DOMException('cannot clone', 'DataCloneError')
          },
        },
        serializationService: serialization,
      })

      await seedLegacySettings(storage)

      const loaded = await manager.load(defaults)

      expect(loaded.userId).toBe(legacyUserId)
      expect(loaded.privateKey.extractable).toBe(false)
      // Nothing was lost: the next load can migrate it again.
      expect((await readStored(storage))?.['privateKey']).toBe(
        legacy.privateKeyString
      )
    })

    it('migrates in memory, without failing, when storage is read-only', async () => {
      // How an embedded instance sees storage: its writes go nowhere.
      const storage = createCloningStorage()
      const manager = new SettingsManager({
        storage: {
          ...storage,
          setItem: async <T>(_key: string, value: T) => value,
        },
        serializationService: serialization,
      })

      await seedLegacySettings(storage)

      const loaded = await manager.load(defaults)

      expect(loaded.userId).toBe(legacyUserId)
      expect(loaded.privateKey.extractable).toBe(false)
      // Left for a load that can write to migrate.
      expect((await readStored(storage))?.['privateKey']).toBe(
        legacy.privateKeyString
      )
    })
  })

  describe('stored identity keys that cannot be used', () => {
    it.each([
      // What a JSON-only storage driver makes of a CryptoKey.
      ['empty objects', {}, {}],
      ['strings that are not keys', 'not a key', 'not a key either'],
      ['a missing private key', 'MIIBIjAN', undefined],
      ['nulls', null, null],
    ])(
      'replaces %s with the default identity, keeping the preferences',
      async (_case, publicKey: unknown, privateKey: unknown) => {
        const { storage, manager } = createManager()
        const { publicKey: _p, privateKey: _k, ...rest } = defaults

        await storage.setItem(userSettingsStorageKey, {
          ...rest,
          customUsername: 'Ada',
          publicKey,
          privateKey,
        })

        const loaded = await manager.load(defaults)
        const stored = await readStored(storage)

        expect(loaded.userId).toBe(defaults.userId)
        expect(loaded.customUsername).toBe('Ada')
        // The unusable keys are overwritten, not kept around.
        expect(isIdentityPrivateKey(stored?.['privateKey'])).toBe(true)
      }
    )

    it('replaces a stored extractable private key with the default identity', async () => {
      const { storage, manager } = createManager()
      const { keyPair } = await generateLegacyIdentity()

      // No version stored one, but a CryptoKey that can be exported must
      // never be accepted as the user's identity.
      await storage.setItem(userSettingsStorageKey, { ...defaults, ...keyPair })

      const loaded = await manager.load(defaults)

      expect(loaded.userId).toBe(defaults.userId)
      expect(loaded.privateKey.extractable).toBe(false)
    })

    it('fails loudly when even the defaults hold no usable key', async () => {
      const { manager } = createManager()

      await expect(
        manager.load({ ...defaults, privateKey: encryption.cryptoKeyStub })
      ).rejects.toThrow(TypeError)
    })
  })
})
