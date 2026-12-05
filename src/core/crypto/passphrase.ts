// `random-word-slugs` only exposes its word lists through this deep import.
import { wordList } from 'random-word-slugs/dist/words'

import { pickSecureRandom } from 'core/crypto/random'

export enum PasswordStrength {
  WEAK = 'weak',
  STRONG = 'strong',
}

/** The words a generated passphrase is made of, without duplicates. */
export const PASSPHRASE_WORDS: readonly string[] = [
  ...new Set<string>(
    [...wordList.adjective, ...wordList.noun].map(({ word }) => word)
  ),
]

/** How many words `generatePassphrase` picks unless told otherwise. */
export const PASSPHRASE_WORD_COUNT = 6

/**
 * The estimate a password needs to count as strong. A generated passphrase
 * of `PASSPHRASE_WORD_COUNT` words is above it.
 */
export const STRONG_PASSWORD_MIN_BITS = 50

const PASSPHRASE_WORD_SET = new Set(PASSPHRASE_WORDS)

const WORD_BITS = Math.log2(PASSPHRASE_WORDS.length)

const DIGIT_POOL_SIZE = 10

const SINGLE_CASE_LETTER_POOL_SIZE = 26

const MIXED_CASE_LETTER_POOL_SIZE = 52

const SYMBOL_POOL_SIZE = 33

const CAPITAL_FIRST_LETTER_BITS = 1

const TOKEN_PATTERN = /\p{L}+|\p{N}+|[^\p{L}\p{N}]+/gu

const SEPARATOR_PATTERN = /^[\s._-]+$/u

const DIGITS_PATTERN = /^\p{N}+$/u

const LETTERS_PATTERN = /^\p{L}+$/u

const capitalize = (word: string): string => {
  const [first = '', ...rest] = word

  return first.toUpperCase() + rest.join('')
}

/** True for a run such as `aaaa`, `abcd` or `4321`. */
const isRun = (characters: readonly string[]): boolean => {
  const codePoints = characters.map(character => character.codePointAt(0) ?? 0)
  const steps = new Set(
    codePoints
      .slice(1)
      .map((codePoint, index) => codePoint - (codePoints[index] ?? 0))
  )
  const [step] = steps

  return steps.size === 1 && step !== undefined && Math.abs(step) <= 1
}

const getCharacterBits = (
  characters: readonly string[],
  poolSize: number
): number =>
  isRun(characters)
    ? Math.log2(poolSize * characters.length)
    : characters.length * Math.log2(poolSize)

const getTokenBits = (token: string): number => {
  if (SEPARATOR_PATTERN.test(token)) return 0

  const lowerCaseToken = token.toLowerCase()

  if (PASSPHRASE_WORD_SET.has(lowerCaseToken)) return WORD_BITS

  const characters = [...lowerCaseToken]

  if (DIGITS_PATTERN.test(token)) {
    return getCharacterBits(characters, DIGIT_POOL_SIZE)
  }

  if (!LETTERS_PATTERN.test(token)) {
    return getCharacterBits(characters, SYMBOL_POOL_SIZE)
  }

  if (token === lowerCaseToken || token === token.toUpperCase()) {
    return getCharacterBits(characters, SINGLE_CASE_LETTER_POOL_SIZE)
  }

  if (token === capitalize(lowerCaseToken)) {
    return (
      getCharacterBits(characters, SINGLE_CASE_LETTER_POOL_SIZE) +
      CAPITAL_FIRST_LETTER_BITS
    )
  }

  return getCharacterBits(characters, MIXED_CASE_LETTER_POOL_SIZE)
}

/**
 * A rough estimate of the bits of entropy in a password, small enough to run
 * on every keystroke. Letters, digits and symbols count by the size of their
 * character class, a word from `PASSPHRASE_WORDS` counts as one pick from
 * that list, a run such as `aaaa` or `1234` counts as little more than one
 * character, a capital first letter adds one bit, and word separators count
 * for nothing. It knows no other dictionary words, so it overrates a long
 * password made of common words.
 */
export const estimatePasswordBits = (password: string): number =>
  (password.match(TOKEN_PATTERN) ?? []).reduce(
    (bits, token) => bits + getTokenBits(token),
    0
  )

/** Whether `estimatePasswordBits` reaches `STRONG_PASSWORD_MIN_BITS`. */
export const getPasswordStrength = (password: string): PasswordStrength =>
  estimatePasswordBits(password) >= STRONG_PASSWORD_MIN_BITS
    ? PasswordStrength.STRONG
    : PasswordStrength.WEAK

/** The bits of entropy in a passphrase from `generatePassphrase`. */
export const getPassphraseBits = (
  wordCount: number = PASSPHRASE_WORD_COUNT
): number => wordCount * WORD_BITS

/**
 * Picks `wordCount` words from `PASSPHRASE_WORDS` with a CSPRNG and joins
 * them with hyphens.
 */
export const generatePassphrase = (
  wordCount: number = PASSPHRASE_WORD_COUNT
): string =>
  Array.from({ length: wordCount }, () =>
    pickSecureRandom(PASSPHRASE_WORDS)
  ).join('-')
