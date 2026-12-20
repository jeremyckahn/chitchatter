import { ColorMode, isColorMode, UserSettings } from 'core/models/settings'
import { isBoolean, isString } from 'core/lib/type-guards'
import { QueryParamKeys } from 'models/shell'

export enum PostMessageEventName {
  CONFIG = 'config',
  CONFIG_REQUESTED = 'configRequested',
}

export enum ChatEmbedAttributes {
  COLOR_MODE = 'color-mode',
  PLAY_MESSAGE_SOUND = 'play-message-sound',
  ROOM_NAME = 'room',
  ROOT_URL = 'root-url',
  USER_NAME = 'user-name',
}

/**
 * The settings an embedding page may configure through the SDK. This is
 * deliberately an allowlist: the host page is untrusted — anyone can embed
 * Chitchatter and name their own origin as the parent — so it must never be
 * able to set identity material such as the keypair.
 *
 * `userId` is not configurable either. It is derived from the public key
 * (see `deriveUserIdFromKey`), so a host-chosen id could never match the key
 * and peers would show the user as unverified. A host that wants to name its
 * users sets `customUsername`, the `user-name` attribute, instead.
 */
const sdkConfigKeys = [
  'colorMode',
  'customUsername',
  'playSoundOnNewMessage',
] as const satisfies readonly (keyof UserSettings)[]

type SdkConfigKey = (typeof sdkConfigKeys)[number]

export type SdkConfig = Partial<Pick<UserSettings, SdkConfigKey>>

const copySetting = <Key extends keyof UserSettings>(
  target: UserSettings,
  source: Readonly<UserSettings>,
  key: Key
): void => {
  target[key] = source[key]
}

/**
 * `settings` as they may be saved, without what the host configured: each
 * setting the host set, and that still holds the host's value, takes back its
 * value from `savedSettings`. A setting the user has since changed keeps the
 * user's value, since that choice is the user's own.
 *
 * The host configures an embed on every load, so its values never need
 * saving, and saving them would outlive the host's configuration: a name or
 * color mode the host stopped setting would stick.
 */
export const withoutHostConfig = (
  settings: Readonly<UserSettings>,
  hostConfig: Readonly<SdkConfig>,
  savedSettings: Readonly<UserSettings>
): UserSettings => {
  const settingsToSave = { ...settings }

  for (const key of sdkConfigKeys) {
    const hostValue = hostConfig[key]

    if (hostValue !== undefined && settings[key] === hostValue) {
      copySetting(settingsToSave, savedSettings, key)
    }
  }

  return settingsToSave
}

// Keyed by every SdkConfigKey, so adding a key to sdkConfigKeys does not
// compile until it has a validator here.
const sdkConfigValidators: {
  [K in SdkConfigKey]: (value: unknown) => value is UserSettings[K]
} = {
  colorMode: (value): value is ColorMode =>
    isString(value) && isColorMode(value),
  customUsername: isString,
  playSoundOnNewMessage: isBoolean,
}

export interface PostMessageEvent extends MessageEvent {
  data: {
    name: PostMessageEventName
    payload: unknown
  }
}

const postMessageEventNames: readonly string[] =
  Object.values(PostMessageEventName)

const isPostMessageEventName = (name: unknown): name is PostMessageEventName =>
  typeof name === 'string' && postMessageEventNames.includes(name)

export const isPostMessageEvent = (
  event: MessageEvent
): event is PostMessageEvent => {
  const data: unknown = event.data

  if (typeof data !== 'object' || data === null) return false
  if (!('name' in data && isPostMessageEventName(data.name))) return false
  if (!('payload' in data && typeof data.payload === 'object')) return false
  if (data.payload === null) return false

  return true
}

export enum IgnoredSdkConfigReason {
  KEY_NOT_ALLOWED = 'key not allowed',
  INVALID_VALUE = 'invalid value',
}

export interface IgnoredSdkConfigField {
  key: string
  reason: IgnoredSdkConfigReason
}

export interface ParsedSdkConfig {
  config: SdkConfig
  ignored: readonly IgnoredSdkConfigField[]
}

const allowedSdkConfigKeys: readonly string[] = sdkConfigKeys

const copySdkConfigField = <K extends SdkConfigKey>(
  config: SdkConfig,
  payload: object,
  key: K
): boolean => {
  // getOwnPropertyDescriptor types `value` as any; it is confined here by
  // annotating it unknown, and only the validator below narrows it. Reading
  // own properties only also ignores anything on the prototype chain.
  const value: unknown = Object.getOwnPropertyDescriptor(payload, key)?.value

  if (!sdkConfigValidators[key](value)) return false

  config[key] = value

  return true
}

/**
 * Copies only the allowlisted, correctly typed fields out of an untrusted
 * config payload. Anything else — unknown fields, identity keys, or allowlisted
 * fields of the wrong type — is dropped, and reported in `ignored` (by key
 * only, never value) so the caller can say why a setting did not apply.
 */
export const parseSdkConfig = (payload: unknown): ParsedSdkConfig => {
  const config: SdkConfig = {}
  const ignored: IgnoredSdkConfigField[] = []

  if (typeof payload !== 'object' || payload === null) {
    return { config, ignored }
  }

  for (const key of Object.keys(payload)) {
    if (!allowedSdkConfigKeys.includes(key)) {
      ignored.push({ key, reason: IgnoredSdkConfigReason.KEY_NOT_ALLOWED })
    }
  }

  for (const key of sdkConfigKeys) {
    if (!Object.hasOwn(payload, key)) continue

    if (!copySdkConfigField(config, payload, key)) {
      ignored.push({ key, reason: IgnoredSdkConfigReason.INVALID_VALUE })
    }
  }

  return { config, ignored }
}

/**
 * Whether this window is an embedded Chitchatter instance that may take
 * configuration from its parent frame: the `embed` query param must be present
 * and the window must actually be framed. A top-level window has no parent to
 * take configuration from, which is what keeps a page that merely opens
 * Chitchatter from configuring it — and, because embedded instances never
 * persist settings, from writing to the user's own.
 *
 * This does not require `getSdkConfig`. That param only asks for configuration
 * at startup; a framed embed may still receive live updates without it.
 */
export const isSdkConfigurable = (): boolean => {
  const queryParams = new URLSearchParams(window.location.search)

  return queryParams.has(QueryParamKeys.IS_EMBEDDED) && window.parent !== window
}

/**
 * Returns the parent frame's origin as declared by the `parentDomain` query
 * param, or `null` if it is missing or not a valid URL. The embedding page
 * chooses this value, so it only identifies the parent; it does not make the
 * parent trustworthy.
 */
export const getParentFrameOrigin = (): string | null => {
  const queryParams = new URLSearchParams(window.location.search)
  const parentDomain = queryParams.get(QueryParamKeys.PARENT_DOMAIN)

  if (parentDomain === null) return null

  try {
    return new URL(decodeURIComponent(parentDomain)).origin
  } catch {
    return null
  }
}

/**
 * Extracts the SDK configuration from a `config` message, or returns `null` if
 * the message is not one this instance should accept. A message is accepted
 * only when this instance is SDK-configurable, the message was sent by the
 * direct parent frame (not an opener or another frame), its origin matches the
 * declared parent origin, and it is a well-formed `config` message.
 */
export const getSdkConfigFromMessage = (
  event: MessageEvent
): SdkConfig | null => {
  // The source check is first because it is the cheapest, and it rejects most
  // unrelated messages before any URL parsing.
  if (event.source !== window.parent) return null
  if (!isSdkConfigurable()) return null

  const parentFrameOrigin = getParentFrameOrigin()

  if (parentFrameOrigin === null) return null
  if (event.origin !== parentFrameOrigin) return null
  if (!isPostMessageEvent(event)) return null
  if (event.data.name !== PostMessageEventName.CONFIG) return null

  const { config, ignored } = parseSdkConfig(event.data.payload)

  if (ignored.length > 0) {
    console.warn(
      'Chitchatter ignored fields of the configuration from the parent frame:',
      ignored.map(({ key, reason }) => `${key} (${reason})`).join(', ')
    )
  }

  return config
}
