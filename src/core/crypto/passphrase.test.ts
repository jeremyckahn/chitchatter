import { describe, expect, it, vi } from 'vitest'

import {
  estimatePasswordBits,
  generatePassphrase,
  getPassphraseBits,
  getPasswordStrength,
  PASSPHRASE_WORD_COUNT,
  PASSPHRASE_WORDS,
  PasswordStrength,
  STRONG_PASSWORD_MIN_BITS,
} from 'core/crypto/passphrase'

const passphraseWords: ReadonlySet<string> = new Set(PASSPHRASE_WORDS)

describe('generatePassphrase', () => {
  it('has PASSPHRASE_WORD_COUNT words by default', () => {
    expect(generatePassphrase().split('-')).toHaveLength(PASSPHRASE_WORD_COUNT)
  })

  it('has the requested number of words', () => {
    expect(generatePassphrase(8).split('-')).toHaveLength(8)
  })

  it('only uses words from the word list', () => {
    for (const word of generatePassphrase(20).split('-')) {
      expect(passphraseWords.has(word)).toBe(true)
    }
  })

  it('uses the platform CSPRNG and never Math.random', () => {
    const mathRandom = vi.spyOn(Math, 'random')
    const getRandomValues = vi.spyOn(globalThis.crypto, 'getRandomValues')

    try {
      generatePassphrase()

      expect(getRandomValues.mock.calls.length).toBeGreaterThanOrEqual(
        PASSPHRASE_WORD_COUNT
      )
      expect(mathRandom).not.toHaveBeenCalled()
    } finally {
      mathRandom.mockRestore()
      getRandomValues.mockRestore()
    }
  })

  it('is rated strong, with an estimate equal to its real entropy', () => {
    const passphrase = generatePassphrase()

    expect(getPassphraseBits()).toBeGreaterThanOrEqual(STRONG_PASSWORD_MIN_BITS)
    expect(estimatePasswordBits(passphrase)).toBeCloseTo(getPassphraseBits())
    expect(getPasswordStrength(passphrase)).toBe(PasswordStrength.STRONG)
  })
})

describe('getPasswordStrength', () => {
  it.each([
    'password',
    'Password123!',
    'summer2026',
    'sunshine42',
    'qwertyuiop',
    'abcdefghijklmnopqrstuvwxyz',
    '9876543210',
    'aaaaaaaaaaaaaaaaaaaaaaaa',
    '!!!!!!!!!!!!!!!!',
  ])('rates %s as weak', password => {
    expect(getPasswordStrength(password)).toBe(PasswordStrength.WEAK)
  })

  it.each(['Xq7#mP2$vL9@wR4!', 'qmzvtrkpwxjd', 'correct horse battery staple'])(
    'rates %s as strong',
    password => {
      expect(getPasswordStrength(password)).toBe(PasswordStrength.STRONG)
    }
  )

  it('rates a single list word as weak, whatever its case', () => {
    const [word = ''] = PASSPHRASE_WORDS

    expect(getPasswordStrength(word)).toBe(PasswordStrength.WEAK)
    expect(getPasswordStrength(word.toUpperCase())).toBe(PasswordStrength.WEAK)
  })

  it('counts list words joined by separators as one pick each', () => {
    const words = PASSPHRASE_WORDS.slice(0, 5)

    expect(estimatePasswordBits(words.join(' '))).toBeCloseTo(
      getPassphraseBits(5)
    )
    expect(getPasswordStrength(words.join('_'))).toBe(PasswordStrength.WEAK)
  })

  it('puts the threshold between 10 and 11 random lowercase letters', () => {
    expect(getPasswordStrength('qmzvtrkpwx')).toBe(PasswordStrength.WEAK)
    expect(getPasswordStrength('qmzvtrkpwxj')).toBe(PasswordStrength.STRONG)
  })

  it('gives an empty password no entropy', () => {
    expect(estimatePasswordBits('')).toBe(0)
    expect(getPasswordStrength('')).toBe(PasswordStrength.WEAK)
  })
})
