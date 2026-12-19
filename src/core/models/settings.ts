export enum ColorMode {
  DARK = 'dark',
  LIGHT = 'light',
}

const ColorModeValueStrings = Object.values(ColorMode).map(String)

export const isColorMode = (color: string): color is ColorMode => {
  return ColorModeValueStrings.includes(color)
}

export interface UserSettings {
  colorMode: ColorMode
  userId: string
  customUsername: string
  playSoundOnNewMessage: boolean
  showNotificationOnNewMessage: boolean
  showActiveTypingStatus: boolean
  /**
   * Whether inline media in a room downloads by itself once its message is on
   * screen. Off, each item waits for the user to load it.
   */
  autoLoadMedia: boolean
  isEnhancedConnectivityEnabled: boolean
  publicKey: CryptoKeyPair['publicKey']
  privateKey: CryptoKeyPair['privateKey']
  selectedSound: string
}

/**
 * What a setting is to the user, which decides whether it may cross into a
 * context that is not the user's own, such as Chitchatter embedded on someone
 * else's site.
 */
export enum UserSettingKind {
  /**
   * Names the user to peers, or proves who they are. Never carried from the
   * user's own profile into an embedding site's.
   */
  IDENTITY = 'identity',
  /** Changes only how the app behaves locally. Peers never receive it. */
  PREFERENCE = 'preference',
}

/**
 * The kind of every setting. Keyed by every key of {@link UserSettings}, so a
 * new setting does not compile until it has been classified.
 */
export const userSettingKinds = {
  colorMode: UserSettingKind.PREFERENCE,
  userId: UserSettingKind.IDENTITY,
  customUsername: UserSettingKind.IDENTITY,
  playSoundOnNewMessage: UserSettingKind.PREFERENCE,
  showNotificationOnNewMessage: UserSettingKind.PREFERENCE,
  showActiveTypingStatus: UserSettingKind.PREFERENCE,
  autoLoadMedia: UserSettingKind.PREFERENCE,
  isEnhancedConnectivityEnabled: UserSettingKind.PREFERENCE,
  publicKey: UserSettingKind.IDENTITY,
  privateKey: UserSettingKind.IDENTITY,
  selectedSound: UserSettingKind.PREFERENCE,
} as const satisfies Record<keyof UserSettings, UserSettingKind>

type UserSettingKeyOfKind<Kind extends UserSettingKind> = {
  [Key in keyof typeof userSettingKinds]: (typeof userSettingKinds)[Key] extends Kind
    ? Key
    : never
}[keyof typeof userSettingKinds]

export type UserPreferences = Pick<
  UserSettings,
  UserSettingKeyOfKind<UserSettingKind.PREFERENCE>
>

/**
 * The preferences in `settings`, without any of its identity. The return type
 * admits exactly the {@link UserSettingKind.PREFERENCE} keys, so this cannot
 * leak an identity setting, nor silently drop a new preference.
 */
export const pickUserPreferences = (
  settings: UserSettings
): UserPreferences => ({
  colorMode: settings.colorMode,
  playSoundOnNewMessage: settings.playSoundOnNewMessage,
  showNotificationOnNewMessage: settings.showNotificationOnNewMessage,
  showActiveTypingStatus: settings.showActiveTypingStatus,
  autoLoadMedia: settings.autoLoadMedia,
  isEnhancedConnectivityEnabled: settings.isEnhancedConnectivityEnabled,
  selectedSound: settings.selectedSound,
})
