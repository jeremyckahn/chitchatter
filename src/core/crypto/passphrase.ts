// `random-word-slugs` only exposes its word lists through this deep import.
import { wordList } from 'random-word-slugs/dist/words'

import { pickDistinctSecureRandom } from 'core/crypto/random'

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

/** The kinds of letter the estimator tells apart, each with its own pool. */
enum LetterScript {
  LATIN = 'latin',
  HAN = 'han',
  HANGUL = 'hangul',
  KANA = 'kana',
  OTHER = 'other',
}

/**
 * Roughly how many letters of each script a password is drawn from: the
 * basic Latin alphabet, the commonly used Han characters and Hangul
 * syllables, both kana syllabaries together, and a typical alphabet such as
 * Cyrillic or Greek for every other script. Accented Latin letters count as
 * Latin, so they are not overrated.
 */
const LETTER_POOL_SIZES: Readonly<Record<LetterScript, number>> = {
  [LetterScript.LATIN]: 26,
  [LetterScript.HAN]: 3000,
  [LetterScript.HANGUL]: 2350,
  [LetterScript.KANA]: 90,
  [LetterScript.OTHER]: 40,
}

const LETTER_SCRIPT_PATTERNS: readonly (readonly [LetterScript, RegExp])[] = [
  [LetterScript.LATIN, /\p{Script=Latin}/u],
  [LetterScript.HAN, /\p{Script=Han}/u],
  [LetterScript.HANGUL, /\p{Script=Hangul}/u],
  [LetterScript.KANA, /[\p{Script=Hiragana}\p{Script=Katakana}]/u],
]

/**
 * Keyboard rows, scanned both ways: any four or more keys in a row on one of
 * them count as a common pattern.
 */
const KEYBOARD_ROWS: readonly string[] = [
  '1234567890',
  'qwertyuiop',
  'asdfghjkl',
  'zxcvbnm',
  'azertyuiop',
  'qwertzuiop',
]

/**
 * Words that top every leaked-password list, and this app's own name, which
 * a guesser would try first for one of its rooms.
 */
const COMMON_PASSWORD_WORDS: readonly string[] = [
  'password',
  'passwort',
  'iloveyou',
  'letmein',
  'welcome',
  'admin',
  'login',
  'secret',
  'monkey',
  'dragon',
  'master',
  'shadow',
  'sunshine',
  'princess',
  'football',
  'baseball',
  'superman',
  'batman',
  'trustno',
  'chitchatter',
]

const MIN_COMMON_PATTERN_LENGTH = 4

const getKeyboardWalks = (row: string): string[] => {
  const walks: string[] = []

  for (const keys of [row, [...row].reverse().join('')]) {
    for (let start = 0; start < keys.length; start++) {
      for (
        let end = start + MIN_COMMON_PATTERN_LENGTH;
        end <= keys.length;
        end++
      ) {
        walks.push(keys.slice(start, end))
      }
    }
  }

  return walks
}

const COMMON_PATTERNS: ReadonlySet<string> = new Set([
  ...COMMON_PASSWORD_WORDS,
  ...KEYBOARD_ROWS.flatMap(getKeyboardWalks),
])

const LONGEST_COMMON_PATTERN_LENGTH = Math.max(
  ...[...COMMON_PATTERNS].map(pattern => pattern.length)
)

/** A common pattern counts as one pick from all of them. */
const COMMON_PATTERN_BITS = Math.log2(COMMON_PATTERNS.size)

const PASSPHRASE_WORD_SET = new Set(PASSPHRASE_WORDS)

const WORD_BITS = Math.log2(PASSPHRASE_WORDS.length)

/** What a token that repeats an earlier one adds. */
const REPEATED_TOKEN_BITS = 1

const DIGIT_POOL_SIZE = 10

const SYMBOL_POOL_SIZE = 33

const CAPITAL_FIRST_LETTER_BITS = 1

/** What choosing the case of each letter freely adds, per letter. */
const MIXED_CASE_BITS_PER_LETTER = 1

const TOKEN_PATTERN = /\p{L}+|\p{N}+|[^\p{L}\p{N}]+/gu

const SEPARATOR_PATTERN = /^[\s._-]+$/u

const DIGITS_PATTERN = /^\p{N}+$/u

const LETTERS_PATTERN = /^\p{L}+$/u

const capitalize = (word: string): string => {
  const [first = '', ...rest] = word

  return first.toUpperCase() + rest.join('')
}

const getLetterScript = (letter: string): LetterScript =>
  LETTER_SCRIPT_PATTERNS.find(([, pattern]) => pattern.test(letter))?.[0] ??
  LetterScript.OTHER

/**
 * The pool the letters of a token come from: the union of the pools of every
 * script in it.
 */
const getLetterPoolSize = (letters: readonly string[]): number =>
  [...new Set(letters.map(getLetterScript))].reduce(
    (poolSize, script) => poolSize + LETTER_POOL_SIZES[script],
    0
  )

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

/**
 * The shortest prefix that `characters` repeats at least twice over, such as
 * `ab` for `ababa`, or `undefined` if it does not repeat.
 */
const getRepeatingUnitLength = (
  characters: readonly string[]
): number | undefined => {
  for (let period = 1; period * 2 <= characters.length; period++) {
    if (
      characters.every(
        (character, index) =>
          index < period || character === characters[index - period]
      )
    ) {
      return period
    }
  }

  return undefined
}

interface CommonPatternMatch {
  start: number
  end: number
}

/**
 * Finds the common patterns in lower-case `characters`, left to right, taking
 * the longest one at each position.
 */
const findCommonPatterns = (
  characters: readonly string[]
): CommonPatternMatch[] => {
  const matches: CommonPatternMatch[] = []
  let start = 0

  while (start < characters.length) {
    let end = Math.min(characters.length, start + LONGEST_COMMON_PATTERN_LENGTH)

    while (
      end - start >= MIN_COMMON_PATTERN_LENGTH &&
      !COMMON_PATTERNS.has(characters.slice(start, end).join(''))
    ) {
      end--
    }

    if (end - start >= MIN_COMMON_PATTERN_LENGTH) {
      matches.push({ start, end })
      start = end
    } else {
      start++
    }
  }

  return matches
}

/**
 * The bits in a sequence of lower-case characters from one pool. A sequence
 * that repeats counts as one copy plus the bits to say how many; a run
 * counts as little more than one character; common patterns count as one
 * pick each, with the rest scored around them; anything else counts by the
 * size of its pool.
 */
const getSequenceBits = (
  characters: readonly string[],
  poolSize: number
): number => {
  if (characters.length === 0) return 0

  const unitLength = getRepeatingUnitLength(characters)

  if (unitLength !== undefined) {
    return (
      getSequenceBits(characters.slice(0, unitLength), poolSize) +
      Math.log2(characters.length / unitLength)
    )
  }

  if (isRun(characters)) return Math.log2(poolSize * characters.length)

  const matches = findCommonPatterns(characters)

  if (matches.length > 0) {
    let bits = matches.length * COMMON_PATTERN_BITS
    let gapStart = 0

    for (const { start, end } of matches) {
      bits += getSequenceBits(characters.slice(gapStart, start), poolSize)
      gapStart = end
    }

    return bits + getSequenceBits(characters.slice(gapStart), poolSize)
  }

  return characters.length * Math.log2(poolSize)
}

/** The bits that the choice of upper and lower case adds to a token. */
const getCaseBits = (token: string, lowerCaseToken: string): number => {
  if (token === lowerCaseToken || token === token.toUpperCase()) return 0

  if (token === capitalize(lowerCaseToken)) return CAPITAL_FIRST_LETTER_BITS

  return [...token].length * MIXED_CASE_BITS_PER_LETTER
}

const getTokenBits = (token: string): number => {
  if (SEPARATOR_PATTERN.test(token)) return 0

  const lowerCaseToken = token.toLowerCase()

  if (PASSPHRASE_WORD_SET.has(lowerCaseToken)) return WORD_BITS

  const characters = [...lowerCaseToken]

  if (DIGITS_PATTERN.test(token)) {
    return getSequenceBits(characters, DIGIT_POOL_SIZE)
  }

  if (!LETTERS_PATTERN.test(token)) {
    return getSequenceBits(characters, SYMBOL_POOL_SIZE)
  }

  return (
    getSequenceBits(characters, getLetterPoolSize(characters)) +
    getCaseBits(token, lowerCaseToken)
  )
}

/**
 * A rough estimate of the bits of entropy in a password, small enough to run
 * on every keystroke. The password is split into runs of letters, digits and
 * symbols. Each counts by the size of its character class (letters by their
 * script), a word from `PASSPHRASE_WORDS` counts as one pick from that list,
 * and word separators count for nothing. Repetition is discounted: a token
 * seen earlier in the password adds one bit, and a token that repeats itself,
 * such as `abab`, counts as one copy. A run such as `aaaa` or `1234` counts
 * as little more than one character, a keyboard row such as `qwerty` or a
 * well-known password such as `password` as one pick from a short list, and
 * a capital first letter adds one bit. It knows no other dictionary words, so
 * it overrates a long password made of common words.
 */
export const estimatePasswordBits = (password: string): number => {
  const seenTokens = new Set<string>()

  return (password.match(TOKEN_PATTERN) ?? []).reduce((bits, token) => {
    if (SEPARATOR_PATTERN.test(token)) return bits

    const lowerCaseToken = token.toLowerCase()

    if (seenTokens.has(lowerCaseToken)) return bits + REPEATED_TOKEN_BITS

    seenTokens.add(lowerCaseToken)

    return bits + getTokenBits(token)
  }, 0)
}

/** Whether `estimatePasswordBits` reaches `STRONG_PASSWORD_MIN_BITS`. */
export const getPasswordStrength = (password: string): PasswordStrength =>
  estimatePasswordBits(password) >= STRONG_PASSWORD_MIN_BITS
    ? PasswordStrength.STRONG
    : PasswordStrength.WEAK

/**
 * The bits of entropy in a passphrase from `generatePassphrase`: its words
 * are all different, so each is picked from the words not yet used.
 */
export const getPassphraseBits = (
  wordCount: number = PASSPHRASE_WORD_COUNT
): number =>
  Array.from({ length: wordCount }, (_, index) =>
    Math.log2(PASSPHRASE_WORDS.length - index)
  ).reduce((bits, wordBits) => bits + wordBits, 0)

/**
 * Picks `wordCount` different words from `PASSPHRASE_WORDS` with a CSPRNG
 * and joins them with hyphens. The words never repeat, since the strength
 * estimate discounts a repeated word.
 */
export const generatePassphrase = (
  wordCount: number = PASSPHRASE_WORD_COUNT
): string => pickDistinctSecureRandom(PASSPHRASE_WORDS, wordCount).join('-')
