import { saveAs } from 'file-saver'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { deriveUserId, deriveUserIdFromKey } from 'core/chat/identity'
import { encryption, isIdentityPrivateKey } from 'core/crypto/Encryption'
import { ColorMode } from 'core/models/settings'
import { generateLegacyIdentity } from 'test-utils/legacyIdentity'
import { userSettingsStubFactory } from 'test-utils/stubs/userSettings'

import { settings } from './Settings'

vi.mock('file-saver', () => ({ saveAs: vi.fn() }))

let publicKeyString: string
let privateKeyString: string
let derivedUserId: string

beforeAll(async () => {
  // A profile exported by an earlier version carried both keys as strings.
  const legacy = await generateLegacyIdentity()

  publicKeyString = legacy.publicKeyString
  privateKeyString = legacy.privateKeyString
  derivedUserId = await deriveUserId(publicKeyString)
}, 30_000)

const profileFile = (overrides: Record<string, unknown> = {}) =>
  new File(
    [
      JSON.stringify({
        colorMode: ColorMode.LIGHT,
        userId: '3f8a2c1e-0b7d-4e59-9a16-5c2d8e7f4b01',
        customUsername: 'Ada',
        playSoundOnNewMessage: true,
        showNotificationOnNewMessage: false,
        showActiveTypingStatus: true,
        autoLoadMedia: true,
        isEnhancedConnectivityEnabled: true,
        selectedSound: 'default',
        publicKey: publicKeyString,
        privateKey: privateKeyString,
        ...overrides,
      }),
    ],
    'chitchatter-profile.json'
  )

describe('SettingsService.importSettings', () => {
  it('imports a profile exported before ids were derived from keys', async () => {
    const imported = await settings.importSettings(profileFile())

    expect(imported).toMatchObject({
      customUsername: 'Ada',
      colorMode: ColorMode.LIGHT,
      // The random UUID in the file is replaced by the key's id.
      userId: derivedUserId,
    })

    if (!('publicKey' in imported)) {
      throw new Error('the identity was not imported')
    }

    await expect(
      encryption.stringifyCryptoKey(imported.publicKey)
    ).resolves.toBe(publicKeyString)
  })

  it('imports the private key of an older profile as non-extractable', async () => {
    const imported = await settings.importSettings(profileFile())

    if (!('privateKey' in imported)) {
      throw new Error('the identity was not imported')
    }

    expect(isIdentityPrivateKey(imported.privateKey)).toBe(true)
    await expect(
      crypto.subtle.exportKey('pkcs8', imported.privateKey)
    ).rejects.toThrow()
  })

  it('imports a profile without keys as preferences alone', async () => {
    const imported = await settings.importSettings(
      profileFile({
        userId: undefined,
        publicKey: undefined,
        privateKey: undefined,
      })
    )

    expect(imported).toMatchObject({ customUsername: 'Ada' })
    expect(imported).not.toHaveProperty('userId')
    expect(imported).not.toHaveProperty('publicKey')
    expect(imported).not.toHaveProperty('privateKey')
  })

  it('rejects a profile whose keys are unusable', async () => {
    await expect(
      settings.importSettings(profileFile({ privateKey: 'not a key' }))
    ).rejects.toThrow()
  })

  it('ignores a user id in the file that does not belong to its key', async () => {
    await expect(
      settings.importSettings(profileFile({ userId: 'chosen-by-hand' }))
    ).resolves.toMatchObject({ userId: derivedUserId })
  })

  it('imports a profile exported before media auto-loading could be turned off', async () => {
    await expect(
      settings.importSettings(profileFile({ autoLoadMedia: undefined }))
    ).resolves.toMatchObject({ autoLoadMedia: true })
  })

  it('keeps the auto-load choice a profile holds', async () => {
    await expect(
      settings.importSettings(profileFile({ autoLoadMedia: false }))
    ).resolves.toMatchObject({ autoLoadMedia: false })
  })

  it('rejects a profile whose auto-load choice is not a boolean', async () => {
    await expect(
      settings.importSettings(profileFile({ autoLoadMedia: 'yes' }))
    ).rejects.toThrow()
  })

  it('rejects a file that is not a profile', async () => {
    await expect(
      settings.importSettings(new File(['{}'], 'not-a-profile.json'))
    ).rejects.toThrow()
  })
})

// jsdom's Blob has no `text()`.
const readText = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()

    reader.addEventListener('load', () => resolve(String(reader.result)))
    reader.addEventListener('error', () => reject(reader.error))
    reader.readAsText(blob)
  })

describe('SettingsService.exportSettings', () => {
  afterEach(() => {
    vi.mocked(saveAs).mockClear()
  })

  const exportAndRead = async () => {
    const keyPair = await encryption.generateKeyPair()
    const userSettings = userSettingsStubFactory({
      customUsername: 'Ada',
      userId: await deriveUserIdFromKey(encryption, keyPair.publicKey),
      ...keyPair,
    })

    await settings.exportSettings(userSettings)

    const [blob, fileName] = vi.mocked(saveAs).mock.calls[0] ?? []

    if (!(blob instanceof Blob)) throw new Error('nothing was saved')

    return { userSettings, fileName, file: new File([blob], String(fileName)) }
  }

  it('writes no identity keys and no user id to the file', async () => {
    const { file } = await exportAndRead()
    const exported: unknown = JSON.parse(await readText(file))

    expect(exported).toMatchObject({ customUsername: 'Ada' })
    expect(exported).not.toHaveProperty('publicKey')
    expect(exported).not.toHaveProperty('privateKey')
    expect(exported).not.toHaveProperty('userId')
  })

  it('writes a file that imports back as the same preferences', async () => {
    const { file, userSettings } = await exportAndRead()

    await expect(settings.importSettings(file)).resolves.toEqual({
      colorMode: userSettings.colorMode,
      customUsername: userSettings.customUsername,
      playSoundOnNewMessage: userSettings.playSoundOnNewMessage,
      showNotificationOnNewMessage: userSettings.showNotificationOnNewMessage,
      showActiveTypingStatus: userSettings.showActiveTypingStatus,
      autoLoadMedia: userSettings.autoLoadMedia,
      isEnhancedConnectivityEnabled: userSettings.isEnhancedConnectivityEnabled,
      selectedSound: userSettings.selectedSound,
    })
  })
})
