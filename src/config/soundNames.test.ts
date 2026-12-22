import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

describe.each([
  { baseUrl: '/', otherBaseUrl: '/chitchatter/' },
  { baseUrl: '/chitchatter/', otherBaseUrl: '/' },
])(
  'resolveSelectedSound on an instance served from $baseUrl',
  ({ baseUrl, otherBaseUrl }) => {
    beforeEach(() => {
      // The option URLs are built when the module is evaluated.
      vi.resetModules()
      vi.stubEnv('BASE_URL', baseUrl)
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    test('keeps every sound this instance offers', async () => {
      const { resolveSelectedSound, soundOptions } = await import(
        './soundNames'
      )

      for (const { value } of soundOptions) {
        expect(resolveSelectedSound(value)).toBe(value)
      }
    })

    test('maps a sound saved under another base path to this one', async () => {
      const { resolveSelectedSound } = await import('./soundNames')

      expect(resolveSelectedSound(`${otherBaseUrl}sounds/chime.mp3`)).toBe(
        `${baseUrl}sounds/chime.mp3`
      )
    })

    test.each([
      ['a sound this build does not have', '/sounds/knock.mp3'],
      ['an empty string', ''],
      ['a URL without a file name', '/sounds/'],
      ['a missing value', undefined],
      ['a value that is not a string', 42],
    ])('falls back to the default for %s', async (_description, sound) => {
      const { resolveSelectedSound } = await import('./soundNames')

      expect(resolveSelectedSound(sound)).toBe(
        `${baseUrl}sounds/new-message.aac`
      )
    })
  }
)
