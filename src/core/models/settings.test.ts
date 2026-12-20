import { describe, expect, test } from 'vitest'

import {
  ColorMode,
  pickUserPreferences,
  UserSettingKind,
  userSettingKinds,
  UserSettings,
} from 'core/models/settings'

const settingsKeys = Object.keys(userSettingKinds)

const keysOfKind = (kind: UserSettingKind) =>
  Object.entries(userSettingKinds)
    .filter(([, settingKind]) => settingKind === kind)
    .map(([key]) => key)

// Keys are never read through CryptoKey methods here, so a plain object with
// the CryptoKey shape stands in for a real key without needing WebCrypto.
const createKey = (type: KeyType): CryptoKey => ({
  algorithm: { name: 'ECDSA' },
  extractable: true,
  type,
  usages: [],
})

const settings: UserSettings = {
  colorMode: ColorMode.LIGHT,
  userId: 'user-id',
  customUsername: 'Alice',
  playSoundOnNewMessage: false,
  showNotificationOnNewMessage: false,
  showActiveTypingStatus: false,
  autoLoadMedia: false,
  isEnhancedConnectivityEnabled: false,
  publicKey: createKey('public'),
  privateKey: createKey('private'),
  selectedSound: 'chime',
}

describe('userSettingKinds', () => {
  test('classifies identity material as identity', () => {
    expect(keysOfKind(UserSettingKind.IDENTITY).sort()).toEqual(
      ['customUsername', 'privateKey', 'publicKey', 'userId'].sort()
    )
  })

  test('classifies every setting', () => {
    expect(settingsKeys.sort()).toEqual(Object.keys(settings).sort())
  })
})

describe('pickUserPreferences', () => {
  test('returns exactly the preference settings', () => {
    expect(Object.keys(pickUserPreferences(settings)).sort()).toEqual(
      keysOfKind(UserSettingKind.PREFERENCE).sort()
    )
  })

  test('carries each preference value over unchanged', () => {
    expect(pickUserPreferences(settings)).toEqual({
      colorMode: ColorMode.LIGHT,
      playSoundOnNewMessage: false,
      showNotificationOnNewMessage: false,
      showActiveTypingStatus: false,
      autoLoadMedia: false,
      isEnhancedConnectivityEnabled: false,
      selectedSound: 'chime',
    })
  })

  test('leaves out every identity setting', () => {
    const preferences = pickUserPreferences(settings)

    for (const key of keysOfKind(UserSettingKind.IDENTITY)) {
      expect(preferences).not.toHaveProperty(key)
    }
  })
})
