import { ColorMode, UserSettings } from 'core/models/settings'
import { AllowedKeyType, encryption } from 'core/crypto/Encryption'
import { deriveUserIdFromKey } from 'core/chat/identity'

export interface SerializedUserSettings
  extends Omit<UserSettings, 'publicKey' | 'privateKey'> {
  publicKey: string
  privateKey: string
}

/**
 * Settings added since profiles could first be exported, with the value a
 * profile that predates each one takes. An exported profile is user data, so
 * an older one still has to import.
 */
const defaultsForLaterSettings = {
  autoLoadMedia: true,
} as const satisfies Partial<SerializedUserSettings>

/**
 * Brings a parsed profile up to the current shape by filling in settings it
 * predates. Values it does hold are kept as they are, for
 * {@link isSerializedUserSettings} to check.
 */
export const migrateSerializedUserSettings = (data: unknown): unknown =>
  typeof data === 'object' && data !== null
    ? { ...defaultsForLaterSettings, ...data }
    : data

export const isSerializedUserSettings = (
  data: any
): data is SerializedUserSettings => {
  return (
    typeof data === 'object' &&
    data !== null &&
    'colorMode' in data &&
    Object.values(ColorMode).includes(data.colorMode) &&
    'userId' in data &&
    typeof data.userId === 'string' &&
    'customUsername' in data &&
    typeof data.customUsername === 'string' &&
    'playSoundOnNewMessage' in data &&
    typeof data.playSoundOnNewMessage === 'boolean' &&
    'showNotificationOnNewMessage' in data &&
    typeof data.showNotificationOnNewMessage === 'boolean' &&
    'showActiveTypingStatus' in data &&
    typeof data.showActiveTypingStatus === 'boolean' &&
    'isEnhancedConnectivityEnabled' in data &&
    typeof data.isEnhancedConnectivityEnabled === 'boolean' &&
    'autoLoadMedia' in data &&
    typeof data.autoLoadMedia === 'boolean' &&
    'publicKey' in data &&
    typeof data.publicKey === 'string' &&
    'privateKey' in data &&
    typeof data.privateKey === 'string'
  )
}

export class SerializationService {
  serializeUserSettings = async (
    userSettings: UserSettings
  ): Promise<SerializedUserSettings> => {
    const {
      publicKey: publicCryptoKey,
      privateKey: privateCryptoKey,
      ...userSettingsRest
    } = userSettings

    const publicKey = await encryption.stringifyCryptoKey(publicCryptoKey)

    const privateKey = await encryption.stringifyCryptoKey(privateCryptoKey)

    return {
      ...userSettingsRest,
      publicKey,
      privateKey,
    }
  }

  deserializeUserSettings = async (
    serializedUserSettings: SerializedUserSettings
  ): Promise<UserSettings> => {
    const {
      publicKey: publicCryptoKeyString,
      privateKey: privateCryptoKeyString,
      ...userSettingsForIndexedDbRest
    } = serializedUserSettings

    const publicKey = await encryption.parseCryptoKeyString(
      publicCryptoKeyString,
      AllowedKeyType.PUBLIC
    )
    const privateKey = await encryption.parseCryptoKeyString(
      privateCryptoKeyString,
      AllowedKeyType.PRIVATE
    )

    return {
      ...userSettingsForIndexedDbRest,
      // Always recomputed, never trusted from storage or an imported file: a
      // user's id is a function of their public key (see `deriveUserIdFromKey`), and
      // an id that disagreed with it would be shown as unverified to every
      // peer. This is also what migrates settings saved with a random UUID.
      userId: await deriveUserIdFromKey(encryption, publicKey),
      publicKey,
      privateKey,
    }
  }
}

export const serialization = new SerializationService()
