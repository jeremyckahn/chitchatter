import {
  AudioChannelName,
  AudioState,
  PeerAudioChannelState,
  ScreenShareState,
  VideoState,
} from 'core/models/chat'

/**
 * Narrowing of the media state peers announce, for the hooks in this folder.
 *
 * These live beside the media hooks rather than in `core/chat/messageValidation`
 * because audio, video and screen share are deliberately outside the core.
 * Like the core's parsers, each one takes what a peer sent as `unknown` and
 * returns a new value built from checked fields, or `null`.
 */

type UnknownRecord = Readonly<Record<string, unknown>>

const isUnknownRecord = (value: unknown): value is UnknownRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isOneOf = <T extends string>(
  members: readonly T[],
  value: unknown
): value is T => members.some(member => member === value)

const audioStates = Object.values(AudioState)
const audioChannelNames = Object.values(AudioChannelName)
const videoStates = Object.values(VideoState)
const screenShareStates = Object.values(ScreenShareState)

/**
 * The audio channels a peer announced, or `null` if `value` is not an
 * announcement. Only known channels are carried over, so a peer cannot write
 * other keys into its entry in the peer list. A known channel with an unknown
 * state makes the whole announcement invalid rather than half-applied.
 */
export const parsePeerAudioChannelState = (
  value: unknown
): Partial<PeerAudioChannelState> | null => {
  if (!isUnknownRecord(value)) return null

  const channelState: Partial<PeerAudioChannelState> = {}

  for (const channelName of audioChannelNames) {
    if (!(channelName in value)) continue

    const audioState = value[channelName]

    if (!isOneOf(audioStates, audioState)) return null

    channelState[channelName] = audioState
  }

  return channelState
}

/** A peer's video state, or `null` if `value` is not one. */
export const parseVideoState = (value: unknown): VideoState | null =>
  isOneOf(videoStates, value) ? value : null

/** A peer's screen share state, or `null` if `value` is not one. */
export const parseScreenShareState = (
  value: unknown
): ScreenShareState | null => (isOneOf(screenShareStates, value) ? value : null)
