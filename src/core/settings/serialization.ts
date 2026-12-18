import { ColorMode, UserSettings } from 'core/models/settings'
import {
  AllowedKeyType,
  encryption,
  isIdentityPrivateKey,
  isIdentityPublicKey,
} from 'core/crypto/Encryption'
import { deriveUserIdFromKey } from 'core/chat/identity'
import { isBoolean, isRecord, isString } from 'core/lib/type-guards'

/**
 * User settings in the form they are persisted in: as they are, identity keys
 * included as `CryptoKey`s. IndexedDB stores a `CryptoKey` by structured
 * clone and keeps it non-extractable, so the private key never leaves
 * WebCrypto and no script can read it out of storage.
 *
 * A host whose storage cannot hold a `CryptoKey` (one that writes JSON, say)
 * loses the identity between runs: {@link SettingsManager.load} then starts a
 * new one rather than failing.
 */
export type SerializedUserSettings = UserSettings

/**
 * What storage may hold under the settings key. The identity keys are
 * `unknown` until {@link restoreIdentityKeyPair} has checked them: they are
 * `CryptoKey`s when saved by this version, base64 strings when saved before
 * the private key was made non-extractable, and anything at all when storage
 * was tampered with or could not hold a `CryptoKey`.
 */
export type StoredUserSettings = Omit<
  UserSettings,
  'publicKey' | 'privateKey'
> & {
  publicKey: unknown
  privateKey: unknown
}

/**
 * Thrown rather than persisting an extractable private key, which is exactly
 * what would let a script copy the user's identity out of storage.
 */
export class ExtractablePrivateKeyError extends Error {
  override readonly name = 'ExtractablePrivateKeyError'

  constructor() {
    super('Refusing to persist an extractable identity private key')
  }
}

/**
 * Imports an identity key pair stored as base64 strings, the way every
 * version before non-extractable keys stored it and exported it. The private
 * key comes back non-extractable. `null` when either string is not a key.
 */
const importLegacyIdentityKeyPair = async (
  publicKeyString: string,
  privateKeyString: string
): Promise<CryptoKeyPair | null> => {
  try {
    const [publicKey, privateKey] = await Promise.all([
      encryption.parseCryptoKeyString(publicKeyString, AllowedKeyType.PUBLIC),
      encryption.parseCryptoKeyString(privateKeyString, AllowedKeyType.PRIVATE),
    ])

    return { publicKey, privateKey }
  } catch {
    return null
  }
}

/**
 * The identity key pair stored settings hold, or `null` when they hold none
 * this client can use.
 *
 * Accepts a pair stored by this version, and migrates one stored as strings by
 * an earlier version, importing its private key non-extractable. An
 * extractable `CryptoKey` is refused: no version stored one, and accepting it
 * would hand a script the means to copy the identity.
 */
export const restoreIdentityKeyPair = async ({
  publicKey,
  privateKey,
}: Pick<
  StoredUserSettings,
  'publicKey' | 'privateKey'
>): Promise<CryptoKeyPair | null> => {
  if (isIdentityPublicKey(publicKey) && isIdentityPrivateKey(privateKey)) {
    return { publicKey, privateKey }
  }

  if (isString(publicKey) && isString(privateKey)) {
    return importLegacyIdentityKeyPair(publicKey, privateKey)
  }

  return null
}

/**
 * A profile as written to an exported file: the user's preferences, without
 * their identity. The private key cannot be exported (it is non-extractable),
 * and the user id is derived from the key, so a profile imported into another
 * browser keeps that browser's identity.
 */
export type ExportedUserSettings = Omit<
  UserSettings,
  'userId' | 'publicKey' | 'privateKey'
>

/**
 * The preferences an imported profile holds. `selectedSound` is optional
 * because profiles were exported before it existed; without it, the current
 * choice stays.
 */
export type ImportedPreferences = Omit<ExportedUserSettings, 'selectedSound'> &
  Partial<Pick<UserSettings, 'selectedSound'>>

/**
 * A profile read from an exported file. Files exported before identity keys
 * were made non-extractable carry the user's identity as well, and importing
 * one restores it: all three identity fields together, or none of them.
 */
export type ImportedUserSettings =
  | ImportedPreferences
  | (ImportedPreferences &
      Pick<UserSettings, 'userId' | 'publicKey' | 'privateKey'>)

/**
 * Settings added since profiles could first be exported, with the value a
 * profile that predates each one takes. An exported profile is user data, so
 * an older one still has to import.
 */
const defaultsForLaterSettings = {
  autoLoadMedia: true,
} as const satisfies Partial<ExportedUserSettings>

/**
 * Brings a parsed profile up to the current shape by filling in settings it
 * predates. Values it does hold are kept as they are, for
 * {@link parseExportedProfile} to check.
 */
export const migrateExportedProfile = (data: unknown): unknown =>
  isRecord(data) ? { ...defaultsForLaterSettings, ...data } : data

/**
 * Whether `data` holds every preference an exported profile must, each of the
 * right type. The identity fields of an older profile are left `unknown`, for
 * {@link restoreIdentityKeyPair} to check.
 */
const isExportedProfile = (
  data: unknown
): data is ImportedPreferences & {
  publicKey?: unknown
  privateKey?: unknown
} =>
  isRecord(data) &&
  Object.values(ColorMode).includes(data['colorMode']) &&
  isString(data['customUsername']) &&
  isBoolean(data['playSoundOnNewMessage']) &&
  isBoolean(data['showNotificationOnNewMessage']) &&
  isBoolean(data['showActiveTypingStatus']) &&
  isBoolean(data['isEnhancedConnectivityEnabled']) &&
  isBoolean(data['autoLoadMedia']) &&
  (data['selectedSound'] === undefined || isString(data['selectedSound']))

/**
 * Parses the contents of an exported profile file, or returns `null` when it
 * is not one.
 *
 * Builds a new object from the fields it checked, so nothing else in the file
 * rides along into the user's settings. A profile that carries identity keys
 * (one exported by an older version) must carry a usable pair, and the user
 * id is derived from it, never taken from the file.
 */
export const parseExportedProfile = async (
  data: unknown
): Promise<ImportedUserSettings | null> => {
  const profile = migrateExportedProfile(data)

  if (!isExportedProfile(profile)) return null

  const preferences: ImportedPreferences = {
    colorMode: profile.colorMode,
    customUsername: profile.customUsername,
    playSoundOnNewMessage: profile.playSoundOnNewMessage,
    showNotificationOnNewMessage: profile.showNotificationOnNewMessage,
    showActiveTypingStatus: profile.showActiveTypingStatus,
    isEnhancedConnectivityEnabled: profile.isEnhancedConnectivityEnabled,
    autoLoadMedia: profile.autoLoadMedia,
    ...(profile.selectedSound === undefined
      ? {}
      : { selectedSound: profile.selectedSound }),
  }

  if (profile.publicKey === undefined && profile.privateKey === undefined) {
    return preferences
  }

  const keyPair =
    isString(profile.publicKey) && isString(profile.privateKey)
      ? await importLegacyIdentityKeyPair(profile.publicKey, profile.privateKey)
      : null

  if (keyPair === null) return null

  return {
    ...preferences,
    ...keyPair,
    userId: await deriveUserIdFromKey(encryption, keyPair.publicKey),
  }
}

export class SerializationService {
  /**
   * Converts settings to the form they are persisted in. Refuses an
   * extractable private key: see {@link ExtractablePrivateKeyError}.
   */
  serializeUserSettings = async (
    userSettings: UserSettings
  ): Promise<SerializedUserSettings> => {
    if (userSettings.privateKey.extractable) {
      throw new ExtractablePrivateKeyError()
    }

    return { ...userSettings }
  }

  /**
   * Converts stored settings back to live ones, or returns `null` when they
   * hold no usable identity key pair (see {@link restoreIdentityKeyPair}).
   */
  deserializeUserSettings = async (
    storedUserSettings: StoredUserSettings
  ): Promise<UserSettings | null> => {
    const {
      publicKey: storedPublicKey,
      privateKey: storedPrivateKey,
      ...storedUserSettingsRest
    } = storedUserSettings

    const keyPair = await restoreIdentityKeyPair({
      publicKey: storedPublicKey,
      privateKey: storedPrivateKey,
    })

    if (keyPair === null) return null

    return {
      ...storedUserSettingsRest,
      // Always recomputed, never trusted from storage: a user's id is a
      // function of their public key (see `deriveUserIdFromKey`), and an id
      // that disagreed with it would be shown as unverified to every peer.
      // This is also what migrates settings saved with a random UUID.
      userId: await deriveUserIdFromKey(encryption, keyPair.publicKey),
      ...keyPair,
    }
  }
}

export const serialization = new SerializationService()

/** Converts settings to the form they are written to an exported file in. */
export const toExportedUserSettings = ({
  userId: _userId,
  publicKey: _publicKey,
  privateKey: _privateKey,
  ...preferences
}: UserSettings): ExportedUserSettings => preferences
