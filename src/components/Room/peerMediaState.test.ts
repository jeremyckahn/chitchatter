import { describe, expect, it } from 'vitest'

import {
  AudioChannelName,
  AudioState,
  ScreenShareState,
  VideoState,
} from 'core/models/chat'

import {
  parsePeerAudioChannelState,
  parseScreenShareState,
  parseVideoState,
} from './peerMediaState'

describe('parsePeerAudioChannelState', () => {
  it.each([AudioState.PLAYING, AudioState.STOPPED])(
    'accepts a microphone that is %s',
    audioState => {
      expect(
        parsePeerAudioChannelState({
          [AudioChannelName.MICROPHONE]: audioState,
        })
      ).toEqual({ [AudioChannelName.MICROPHONE]: audioState })
    }
  )

  it('accepts every known channel', () => {
    const channels = {
      [AudioChannelName.MICROPHONE]: AudioState.PLAYING,
      [AudioChannelName.SCREEN_SHARE]: AudioState.STOPPED,
    }

    expect(parsePeerAudioChannelState(channels)).toEqual(channels)
  })

  it('accepts an announcement of no channels', () => {
    expect(parsePeerAudioChannelState({})).toEqual({})
  })

  it('carries over only known channels', () => {
    const input = {
      [AudioChannelName.MICROPHONE]: AudioState.PLAYING,
      peerId: 'someone-else',
    }
    const parsed = parsePeerAudioChannelState(input)

    expect(parsed).toEqual({
      [AudioChannelName.MICROPHONE]: AudioState.PLAYING,
    })
    expect(parsed).not.toBe(input)
  })

  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['a bare state', AudioState.PLAYING],
    ['an array', [AudioState.PLAYING]],
    ['an unknown microphone state', { [AudioChannelName.MICROPHONE]: 'LOUD' }],
    ['a numeric microphone state', { [AudioChannelName.MICROPHONE]: 1 }],
    [
      'a valid microphone beside an invalid screen share',
      {
        [AudioChannelName.MICROPHONE]: AudioState.PLAYING,
        [AudioChannelName.SCREEN_SHARE]: null,
      },
    ],
  ])('rejects %s', (_, value) => {
    expect(parsePeerAudioChannelState(value)).toBeNull()
  })
})

describe('parseVideoState', () => {
  it.each(Object.values(VideoState))('accepts %s', videoState => {
    expect(parseVideoState(videoState)).toBe(videoState)
  })

  it.each<[string, unknown]>([
    ['null', null],
    ['a lowercase state', 'playing'],
    ['a screen share state', ScreenShareState.SHARING],
    ['an object', { videoState: VideoState.PLAYING }],
    ['a number', 0],
  ])('rejects %s', (_, value) => {
    expect(parseVideoState(value)).toBeNull()
  })
})

describe('parseScreenShareState', () => {
  it.each(Object.values(ScreenShareState))('accepts %s', screenShareState => {
    expect(parseScreenShareState(screenShareState)).toBe(screenShareState)
  })

  it.each<[string, unknown]>([
    ['null', null],
    ['a video state', VideoState.PLAYING],
    ['an object', { screenShareState: ScreenShareState.SHARING }],
    ['a boolean', true],
  ])('rejects %s', (_, value) => {
    expect(parseScreenShareState(value)).toBeNull()
  })
})
