import { EncryptionService } from 'core/crypto/Encryption'

/**
 * `byteLength` cryptographically random bytes as unpadded base64url: safe in
 * a URL or a JSON string, and the shape file keys and identity challenges
 * are checked against.
 */
export const generateRandomBase64Url = (byteLength: number): string => {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(byteLength))

  return EncryptionService.arrayBufferToBase64(bytes.buffer)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

const UINT32_RANGE = 2 ** 32

/**
 * Returns a uniformly distributed integer in `[0, exclusiveMax)`, using
 * rejection sampling so that no value is more likely than another.
 */
export const getSecureRandomIndex = (exclusiveMax: number): number => {
  const unbiasedLimit = UINT32_RANGE - (UINT32_RANGE % exclusiveMax)
  const buffer = new Uint32Array(1)

  let value: number

  // Values at or above the limit would make the lowest indices more likely
  // than the rest, so they are discarded and a fresh value is drawn.
  do {
    globalThis.crypto.getRandomValues(buffer)
    const [drawn] = buffer

    if (drawn === undefined) throw new Error('getRandomValues filled no value')

    value = drawn
  } while (value >= unbiasedLimit)

  return value % exclusiveMax
}

/** Picks one item uniformly at random. Throws on an empty list. */
export const pickSecureRandom = <T>(items: readonly T[]): T => {
  const item = items[getSecureRandomIndex(items.length)]

  if (item === undefined) throw new Error('Cannot pick from an empty list')

  return item
}
