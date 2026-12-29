import { describe, expect, test } from 'vitest'

import { getWebAppRoom } from './webAppUrl.ts'

describe('getWebAppRoom', () => {
  test.each([
    'https://chitchatter.im',
    'https://chitchatter.im/',
    'https://chitchatter.im/?a=b#c',
  ])('locates a room on the instance at %s', url => {
    expect(getWebAppRoom(url, 'my-room')).toEqual({
      appId: 'https://chitchatter.im_undefined',
      roomUrl: 'https://chitchatter.im/public/my-room',
    })
  })

  test('keeps the port', () => {
    expect(getWebAppRoom('http://localhost:3000', 'my-room')).toEqual({
      appId: 'http://localhost:3000_undefined',
      roomUrl: 'http://localhost:3000/public/my-room',
    })
  })

  test('keeps the path an instance is served under out of the app ID only', () => {
    expect(
      getWebAppRoom('https://user.github.io/chitchatter/', 'my-room')
    ).toEqual({
      appId: 'https://user.github.io_undefined',
      roomUrl: 'https://user.github.io/chitchatter/public/my-room',
    })
  })

  test('escapes the room name in the link', () => {
    expect(getWebAppRoom('https://chitchatter.im', 'a room?')?.roomUrl).toBe(
      'https://chitchatter.im/public/a%20room%3F'
    )
  })

  test.each(['', 'chitchatter.im', 'localhost:3000', 'file:///tmp'])(
    'rejects %j, which is not a web address',
    url => {
      expect(getWebAppRoom(url, 'my-room')).toBeNull()
    }
  )
})
