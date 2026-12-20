import { createContext } from 'react'

interface StorageContextProps {
  /**
   * Deletes this instance's saved profile, and only that: embedded on another
   * site, the user's own profile is left alone.
   */
  deletePersistedSettings: () => Promise<void>
}

export const StorageContext = createContext<StorageContextProps>({
  deletePersistedSettings: () => Promise.resolve(),
})
