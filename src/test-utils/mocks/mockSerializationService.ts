import { encryption } from 'core/crypto/Encryption'
import { serialization, StoredUserSettings } from 'core/settings/serialization'

export const mockSerialization = serialization

// The stub keys are not real `CryptoKey`s, so the real deserializer would
// reject them. Tests that render the app with stub settings use this instead.
mockSerialization.deserializeUserSettings = async (
  storedUserSettings: StoredUserSettings
) => {
  const { publicKey, privateKey, ...userSettingsRest } = storedUserSettings

  return {
    publicKey: encryption.cryptoKeyStub,
    privateKey: encryption.cryptoKeyStub,
    ...userSettingsRest,
  }
}
