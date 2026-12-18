import { beforeAll, describe, expect, it } from 'vitest'

import { deriveUserId, deriveUserIdFromKey } from 'core/chat/identity'
import { encryption, isIdentityPrivateKey } from 'core/crypto/Encryption'
import { ColorMode, UserSettings } from 'core/models/settings'
import {
  parseExportedProfile,
  restoreIdentityKeyPair,
  serialization,
  toExportedUserSettings,
} from 'core/settings/serialization'
import {
  generateLegacyIdentity,
  LegacyIdentity,
} from 'test-utils/legacyIdentity'

let settings: UserSettings
let legacy: LegacyIdentity

beforeAll(async () => {
  const keyPair = await encryption.generateKeyPair()

  settings = {
    userId: await deriveUserIdFromKey(encryption, keyPair.publicKey),
    customUsername: 'Ada',
    colorMode: ColorMode.LIGHT,
    playSoundOnNewMessage: true,
    showNotificationOnNewMessage: false,
    showActiveTypingStatus: true,
    autoLoadMedia: false,
    isEnhancedConnectivityEnabled: true,
    selectedSound: 'chime.mp3',
    ...keyPair,
  }
  legacy = await generateLegacyIdentity()
}, 30_000)

const preferences = {
  colorMode: ColorMode.LIGHT,
  customUsername: 'Ada',
  playSoundOnNewMessage: true,
  showNotificationOnNewMessage: false,
  showActiveTypingStatus: true,
  autoLoadMedia: false,
  isEnhancedConnectivityEnabled: true,
  selectedSound: 'chime.mp3',
}

describe('toExportedUserSettings', () => {
  it('writes the preferences and nothing that identifies the user', () => {
    expect(toExportedUserSettings(settings)).toEqual(preferences)
  })

  it('produces a file that imports as preferences alone', async () => {
    const roundTripped = await parseExportedProfile(
      JSON.parse(JSON.stringify(toExportedUserSettings(settings)))
    )

    expect(roundTripped).toEqual(preferences)
  })
})

describe('parseExportedProfile', () => {
  it('imports the preferences of a profile without keys', async () => {
    await expect(parseExportedProfile(preferences)).resolves.toEqual(
      preferences
    )
  })

  it('imports the identity of a profile exported by an earlier version', async () => {
    const imported = await parseExportedProfile({
      ...preferences,
      userId: '3f8a2c1e-0b7d-4e59-9a16-5c2d8e7f4b01',
      publicKey: legacy.publicKeyString,
      privateKey: legacy.privateKeyString,
    })

    if (imported === null || !('privateKey' in imported)) {
      throw new Error('the identity was not imported')
    }

    // The id comes from the key, never from the file.
    expect(imported.userId).toBe(await deriveUserId(legacy.publicKeyString))
    expect(isIdentityPrivateKey(imported.privateKey)).toBe(true)
    await expect(
      encryption.stringifyCryptoKey(imported.publicKey)
    ).resolves.toBe(legacy.publicKeyString)
  })

  it('keeps nothing from the file but the fields it checked', async () => {
    const imported = await parseExportedProfile({
      ...preferences,
      userId: 'chosen-by-hand',
      somethingElse: 'rides along',
    })

    expect(imported).toEqual(preferences)
  })

  it('leaves the sound unchanged for a profile that predates choosing one', async () => {
    const { selectedSound: _selectedSound, ...withoutSound } = preferences

    await expect(parseExportedProfile(withoutSound)).resolves.toEqual(
      withoutSound
    )
  })

  it('imports a profile that predates media auto-loading', async () => {
    const { autoLoadMedia: _autoLoadMedia, ...withoutAutoLoad } = preferences

    await expect(parseExportedProfile(withoutAutoLoad)).resolves.toMatchObject({
      autoLoadMedia: true,
    })
  })

  it.each([
    ['is not an object', 'a profile'],
    ['is null', null],
    ['has no preferences', {}],
    ['has an unknown color mode', { ...preferences, colorMode: 'sepia' }],
    ['has a non-boolean switch', { ...preferences, autoLoadMedia: 'yes' }],
    ['has a non-string sound', { ...preferences, selectedSound: 42 }],
  ])('rejects a file that %s', async (_case, data: unknown) => {
    await expect(parseExportedProfile(data)).resolves.toBeNull()
  })

  it.each([
    ['only a public key', { publicKey: 'public' }],
    ['only a private key', { privateKey: 'private' }],
    ['keys that are not keys', { publicKey: 'nope', privateKey: 'nope' }],
    ['keys that are not strings', { publicKey: {}, privateKey: {} }],
  ])('rejects a profile with %s', async (_case, keys) => {
    await expect(
      parseExportedProfile({ ...preferences, ...keys })
    ).resolves.toBeNull()
  })
})

describe('restoreIdentityKeyPair', () => {
  it('returns a pair stored by this version as it is', async () => {
    const { publicKey, privateKey } = settings

    await expect(
      restoreIdentityKeyPair({ publicKey, privateKey })
    ).resolves.toEqual({ publicKey, privateKey })
  })

  it('refuses a pair whose private key can be exported', async () => {
    await expect(restoreIdentityKeyPair(legacy.keyPair)).resolves.toBeNull()
  })

  it('refuses a public key with a string private key', async () => {
    await expect(
      restoreIdentityKeyPair({
        publicKey: settings.publicKey,
        privateKey: legacy.privateKeyString,
      })
    ).resolves.toBeNull()
  })
})

describe('SerializationService', () => {
  it('serializes settings as they are, keys included', async () => {
    const serialized = await serialization.serializeUserSettings(settings)

    expect(serialized).toEqual(settings)
    expect(serialized.privateKey).toBe(settings.privateKey)
  })

  it('derives the user id on the way back, whatever was stored', async () => {
    const restored = await serialization.deserializeUserSettings({
      ...settings,
      userId: 'chosen-by-hand',
    })

    expect(restored?.userId).toBe(settings.userId)
  })
})
