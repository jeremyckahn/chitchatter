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

  it('never repeats a word', () => {
    const words = generatePassphrase(PASSPHRASE_WORDS.length).split('-')

    expect(new Set(words).size).toBe(PASSPHRASE_WORDS.length)
  })

  it('refuses more words than the list has', () => {
    expect(() => generatePassphrase(PASSPHRASE_WORDS.length + 1)).toThrow(
      RangeError
    )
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
    // Words are picked without repeats, so the real entropy is a little
    // below one full pick from the list per word.
    expect(estimatePasswordBits(passphrase)).toBeGreaterThanOrEqual(
      getPassphraseBits()
    )
    expect(estimatePasswordBits(passphrase)).toBeCloseTo(getPassphraseBits(), 1)
    expect(getPasswordStrength(passphrase)).toBe(PasswordStrength.STRONG)
  })
})

describe('getPassphraseBits', () => {
  it('counts each word as a pick from the words not yet used', () => {
    const wordCount = PASSPHRASE_WORDS.length

    expect(getPassphraseBits(1)).toBeCloseTo(Math.log2(wordCount))
    expect(getPassphraseBits(2)).toBeCloseTo(
      Math.log2(wordCount) + Math.log2(wordCount - 1)
    )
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
    // Repetition
    'red-red-red-red-red-red',
    'abababababab',
    'passwordpassword',
    'iloveyouiloveyou',
    'monkeymonkey',
    'MonkeyMonkey',
    'a1a1a1a1a1a1a1a1',
    '123412341234123412',
    'Password123!Password123!',
    // Keyboard rows and well-known passwords
    'qwertyuiopas',
    'zxcvbnmasdfghjkl',
    'password1234567890',
    'Chitchatter2026!',
  ])('rates %s as weak', password => {
    expect(getPasswordStrength(password)).toBe(PasswordStrength.WEAK)
  })

  it.each([
    'Xq7#mP2$vL9@wR4!',
    'qmzvtrkpwxjd',
    'correct horse battery staple',
    // Letters outside the Latin alphabet come from larger pools
    '日本語のパスワード',
    'секретныйпароль',
  ])('rates %s as strong', password => {
    expect(getPasswordStrength(password)).toBe(PasswordStrength.STRONG)
  })

  it('rates a single list word as weak, whatever its case', () => {
    const [word = ''] = PASSPHRASE_WORDS

    expect(getPasswordStrength(word)).toBe(PasswordStrength.WEAK)
    expect(getPasswordStrength(word.toUpperCase())).toBe(PasswordStrength.WEAK)
  })

  it('counts list words joined by separators as one pick each', () => {
    const words = PASSPHRASE_WORDS.slice(0, 5)

    expect(estimatePasswordBits(words.join(' '))).toBeCloseTo(
      5 * Math.log2(PASSPHRASE_WORDS.length)
    )
    expect(getPasswordStrength(words.join('_'))).toBe(PasswordStrength.WEAK)
  })

  it('gives a repeated word one bit instead of a fresh pick', () => {
    const [first = '', second = ''] = PASSPHRASE_WORDS

    expect(estimatePasswordBits(`${first}-${second}-${first}`)).toBeCloseTo(
      estimatePasswordBits(`${first}-${second}`) + 1
    )
  })

  it('scores a keyboard row like a single pick, in either direction', () => {
    expect(estimatePasswordBits('qwerty')).toBeLessThan(10)
    expect(estimatePasswordBits('ytrewq')).toBeLessThan(10)
    expect(estimatePasswordBits('qwerty')).toBeCloseTo(
      estimatePasswordBits('password')
    )
  })

  it('still scores the rest of a password around a common pattern', () => {
    expect(estimatePasswordBits('qmzvtrkpwxjdqwerty')).toBeGreaterThan(
      estimatePasswordBits('qmzvtrkpwxjd')
    )
  })

  it('rates a passphrase in a non-Latin script by a pool larger than 26', () => {
    expect(estimatePasswordBits('日本語')).toBeGreaterThan(3 * Math.log2(1000))
    expect(estimatePasswordBits('пароль')).toBeGreaterThan(6 * Math.log2(26))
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
