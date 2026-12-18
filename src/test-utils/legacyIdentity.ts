import { EncryptionService } from 'core/crypto/Encryption'

export interface LegacyIdentity {
  /** The pair as the old version held it in memory: both halves extractable. */
  keyPair: CryptoKeyPair
  /** Base64 SPKI, as stored and exported. */
  publicKeyString: string
  /** Base64 PKCS#8, as stored and exported. */
  privateKeyString: string
}

/**
 * An identity key pair the way versions before non-extractable keys made it
 * and stored it: generated extractable, with both halves saved as base64
 * strings. For testing that such data still loads and imports.
 */
export const generateLegacyIdentity = async (): Promise<LegacyIdentity> => {
  const { subtle } = globalThis.crypto

  const keyPair = await subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      hash: 'SHA-256',
      modulusLength: 2048,
      publicExponent: new Uint8Array([0x01, 0x00, 0x01]),
    },
    true,
    ['sign', 'verify']
  )

  const [spki, pkcs8] = await Promise.all([
    subtle.exportKey('spki', keyPair.publicKey),
    subtle.exportKey('pkcs8', keyPair.privateKey),
  ])

  return {
    keyPair,
    publicKeyString: EncryptionService.arrayBufferToBase64(spki),
    privateKeyString: EncryptionService.arrayBufferToBase64(pkcs8),
  }
}
