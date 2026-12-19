import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import localforage from 'localforage'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Navigate,
  Route,
  BrowserRouter,
  HashRouter,
  Routes,
} from 'react-router-dom'
import { useRegisterSW } from 'virtual:pwa-register/react'

import { WholePageLoading } from 'components/Loading/Loading'
import { Shell } from 'components/Shell'
import { isEnhancedConnectivityAvailable } from 'config/enhancedConnectivity'
import { homepageUrl, routes } from 'config/routes'
import { SettingsContext } from 'contexts/SettingsContext'
import { StorageContext } from 'contexts/StorageContext'
import {
  getParentFrameOrigin,
  getSdkConfigFromMessage,
  isSdkConfigurable,
  PostMessageEvent,
  PostMessageEventName,
  SdkConfig,
} from 'models/sdk'
import { RouterType } from 'models/router'
import { pickUserPreferences, UserSettings } from 'core/models/settings'
import {
  deletePersistedSettings,
  getEmbeddingSiteSettingsStorageKey,
  getParentFrameOriginFromBrowser,
  isFramedOnlyBySameOrigin,
  resolveSettingsLocation,
  SettingsLocation,
  SettingsScope,
} from 'models/settingsLocation'
import { QueryParamKeys } from 'models/shell'
import { About } from 'pages/About'
import { Disclaimer } from 'pages/Disclaimer'
import { Home } from 'pages/Home'
import { PrivateRoom } from 'pages/PrivateRoom'
import { PublicRoom } from 'pages/PublicRoom'
import { Settings } from 'pages/Settings'
import { serialization } from 'core/settings/serialization'
import { SettingsManager } from 'core/settings/SettingsManager'
import { createMemoryStorage } from 'core/adapters/noop'
import { StorageAdapter } from 'core/adapters/types'
import { createWebStorage } from 'adapters/web'
import { routerType } from 'config/router'

export interface BootstrapProps {
  persistedStorage?: typeof localforage
  initialUserSettings: UserSettings
  serializationService?: typeof serialization
}

const configListenerTimeout = 3000

// Create QueryClient instance for React Query
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 3,
      staleTime: Infinity,
      gcTime: Infinity,
    },
  },
})

const getConfigFromSdk = () => {
  const parentFrameOrigin = getParentFrameOrigin()

  return new Promise<SdkConfig>((resolve, reject) => {
    if (parentFrameOrigin === null) {
      reject(
        new Error(
          `The ${QueryParamKeys.PARENT_DOMAIN} query param is missing or not a valid URL`
        )
      )
      return
    }

    let expireTimout: NodeJS.Timeout

    const stopListening = () => {
      window.removeEventListener('message', handleMessage)
      clearTimeout(expireTimout)
    }

    expireTimout = setTimeout(() => {
      stopListening()
      reject(
        new Error(
          `No configuration received from the parent frame within ${configListenerTimeout}ms`
        )
      )
    }, configListenerTimeout)

    const handleMessage = (event: MessageEvent) => {
      const sdkConfig = getSdkConfigFromMessage(event)

      if (sdkConfig === null) return

      stopListening()
      resolve(sdkConfig)
    }

    window.addEventListener('message', handleMessage)

    const postMessageEvent: PostMessageEvent['data'] = {
      name: PostMessageEventName.CONFIG_REQUESTED,
      payload: {},
    }

    window.parent.postMessage(postMessageEvent, parentFrameOrigin)
  })
}

/**
 * Asks the parent frame for its SDK configuration, if the URL asks for it.
 * `null` when it was not requested, could not be requested or did not arrive,
 * with the reason logged.
 */
const requestSdkConfig = async (
  queryParams: URLSearchParams
): Promise<SdkConfig | null> => {
  if (!queryParams.has(QueryParamKeys.GET_SDK_CONFIG)) return null

  if (!isSdkConfigurable()) {
    console.warn(
      `Chitchatter configuration from the parent frame was not requested: ${QueryParamKeys.GET_SDK_CONFIG} only applies to a framed window with the ${QueryParamKeys.IS_EMBEDDED} query param`
    )
    return null
  }

  try {
    return await getConfigFromSdk()
  } catch (error) {
    console.error(
      'Chitchatter configuration from parent frame could not be loaded:',
      error
    )
    return null
  }
}

/** A view of `storage` that reads it but drops every write. */
const createReadOnlyStorage = (storage: StorageAdapter): StorageAdapter => ({
  ...storage,
  setItem: <T,>(_key: string, value: T) => Promise.resolve(value),
  removeItem: () => Promise.resolve(),
})

interface SettingsStore {
  location: SettingsLocation
  /** Saves to the profile at `location`. */
  manager: SettingsManager
}

/**
 * Loads the profile at `location`, layered over `defaults`, and returns the
 * manager that saves it.
 */
const loadSettingsStore = async ({
  location,
  storage,
  isEmbedded,
  defaults,
  serializationService,
}: {
  location: SettingsLocation
  storage: StorageAdapter
  isEmbedded: boolean
  defaults: UserSettings
  serializationService: typeof serialization
}): Promise<SettingsStore & { userSettings: UserSettings }> => {
  // The user's own profile. Only the user's own context writes it, and not
  // when embedded even there: an embedded instance applies its host's
  // configuration, which is not the user's own.
  const mainManager = new SettingsManager({
    storage:
      location.scope === SettingsScope.MAIN && !isEmbedded
        ? storage
        : createReadOnlyStorage(storage),
    serializationService,
  })

  if (location.scope === SettingsScope.MAIN) {
    return {
      location,
      manager: mainManager,
      userSettings: await mainManager.load(defaults),
    }
  }

  // An embedding site chooses the room, so it must never see the user's own
  // identity: that would hand every site the same id, display name and public
  // key, to link the user across sites. Only the user's preferences, which
  // peers never receive, carry over. They seed the site's profile; once it
  // has been saved, the site's own copy applies.
  const userPreferences = pickUserPreferences(await mainManager.load(defaults))

  const manager =
    location.scope === SettingsScope.EMBEDDING_SITE
      ? new SettingsManager({
          storage,
          serializationService,
          storageKey: getEmbeddingSiteSettingsStorageKey(location.hostOrigin),
        })
      : new SettingsManager({
          storage: createMemoryStorage(),
          serializationService,
        })

  return {
    location,
    manager,
    userSettings: await manager.load({ ...defaults, ...userPreferences }),
  }
}

const Bootstrap = ({
  persistedStorage: persistedStorageProp = localforage.createInstance({
    name: 'chitchatter',
    description: 'Persisted settings data for chitchatter',
  }),
  initialUserSettings,
  serializationService = serialization,
}: BootstrapProps) => {
  const Router = routerType === RouterType.HASH ? HashRouter : BrowserRouter
  const queryParams = useMemo(
    () => new URLSearchParams(window.location.search),
    []
  )

  const [persistedStorage] = useState(persistedStorageProp)
  const [hasLoadedSettings, setHasLoadedSettings] = useState(false)
  const [settingsStore, setSettingsStore] = useState<SettingsStore | null>(null)
  const [userSettings, setUserSettings] =
    useState<UserSettings>(initialUserSettings)
  const { userId } = userSettings

  const isEmbedded = queryParams.has(QueryParamKeys.IS_EMBEDDED)

  const persistUserSettings = useCallback(
    async (newUserSettings: UserSettings) => {
      // Nothing can change settings before they have loaded: the app renders
      // only once they have.
      if (settingsStore === null) return newUserSettings

      return settingsStore.manager.save(newUserSettings)
    },
    [settingsStore]
  )

  const {
    needRefresh: [appNeedsUpdate],
  } = useRegisterSW()

  useEffect(() => {
    ;(async () => {
      if (hasLoadedSettings) return

      const sdkConfig = await requestSdkConfig(queryParams)

      const location = resolveSettingsLocation({
        hasOnlySameOriginAncestors: isFramedOnlyBySameOrigin(),
        // Both are origins the browser vouches for, never ones the host only
        // claims: ancestorOrigins comes from the browser itself, and the SDK
        // config is only accepted from a parent whose real origin is the one
        // it declared.
        confirmedHostOrigin:
          getParentFrameOriginFromBrowser() ??
          (sdkConfig === null ? null : getParentFrameOrigin()),
      })

      // Layering persisted settings over the defaults is what migrates data
      // saved by an older version: a setting added since then takes its default
      // rather than arriving undefined.
      const { manager, userSettings: persistedUserSettings } =
        await loadSettingsStore({
          location,
          storage: createWebStorage(persistedStorage),
          isEmbedded,
          defaults: initialUserSettings,
          serializationService,
        })

      const computedUserSettings: UserSettings = {
        ...userSettings,
        ...persistedUserSettings,
        ...sdkConfig,
      }

      setSettingsStore({ location, manager })
      setUserSettings(computedUserSettings)
      setHasLoadedSettings(true)

      await manager.save(computedUserSettings)
    })()
  }, [
    hasLoadedSettings,
    userSettings,
    queryParams,
    persistedStorage,
    isEmbedded,
    initialUserSettings,
    serializationService,
  ])

  useEffect(() => {
    if (!isSdkConfigurable()) return

    const handleConfigMessage = (event: MessageEvent) => {
      if (!hasLoadedSettings) return

      const overrideConfig = getSdkConfigFromMessage(event)

      if (overrideConfig === null) return

      setUserSettings({
        ...userSettings,
        ...overrideConfig,
      })
    }

    window.addEventListener('message', handleConfigMessage)

    return () => {
      window.removeEventListener('message', handleConfigMessage)
    }
  }, [hasLoadedSettings, userSettings])

  const settingsContextValue = {
    updateUserSettings: async (changedSettings: Partial<UserSettings>) => {
      const newSettings = {
        ...userSettings,
        ...changedSettings,
      }

      await persistUserSettings(newSettings)

      setUserSettings(newSettings)
    },
    getUserSettings: () => {
      return {
        ...userSettings,
        // If enhanced connectivity is not available, always return false
        isEnhancedConnectivityEnabled: isEnhancedConnectivityAvailable
          ? userSettings.isEnhancedConnectivityEnabled
          : false,
      }
    },
  }

  const storageContextValue = {
    deletePersistedSettings: async () => {
      if (settingsStore === null) return

      await deletePersistedSettings(settingsStore.location, persistedStorage)
    },
  }

  const routerProps =
    Router === BrowserRouter ? { basename: homepageUrl.pathname } : {}

  return (
    <QueryClientProvider client={queryClient}>
      <Router {...routerProps}>
        <StorageContext.Provider value={storageContextValue}>
          <SettingsContext.Provider value={settingsContextValue}>
            {hasLoadedSettings ? (
              <Shell appNeedsUpdate={appNeedsUpdate} userPeerId={userId}>
                <Routes>
                  {[routes.ROOT, routes.INDEX_HTML].map(path => (
                    <Route
                      key={path}
                      path={path}
                      element={<Home userId={userId} />}
                    />
                  ))}
                  <Route path={routes.ABOUT} element={<About />} />
                  <Route path={routes.DISCLAIMER} element={<Disclaimer />} />
                  <Route
                    path={routes.SETTINGS}
                    element={<Settings userId={userId} />}
                  />
                  <Route
                    path={routes.PUBLIC_ROOM}
                    element={<PublicRoom userId={userId} />}
                  />
                  <Route
                    path={routes.PRIVATE_ROOM}
                    element={<PrivateRoom userId={userId} />}
                  />
                  <Route
                    path="*"
                    element={<Navigate to={routes.ROOT} replace />}
                  />
                </Routes>
              </Shell>
            ) : (
              <WholePageLoading />
            )}
          </SettingsContext.Provider>
        </StorageContext.Provider>
      </Router>
    </QueryClientProvider>
  )
}

export default Bootstrap
