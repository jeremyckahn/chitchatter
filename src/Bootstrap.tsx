import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import localforage from 'localforage'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  withoutHostConfig,
} from 'models/sdk'
import { RouterType } from 'models/router'
import { UserSettings } from 'core/models/settings'
import {
  deletePersistedSettings,
  getParentFrameOriginFromBrowser,
  isFramedOnlyBySameOrigin,
  resolveSettingsLocation,
} from 'models/settingsLocation'
import { loadSettingsStore, SettingsStore } from 'models/settingsStore'
import { QueryParamKeys } from 'models/shell'
import { About } from 'pages/About'
import { Disclaimer } from 'pages/Disclaimer'
import { Home } from 'pages/Home'
import { PrivateRoom } from 'pages/PrivateRoom'
import { PublicRoom } from 'pages/PublicRoom'
import { Settings } from 'pages/Settings'
import { serialization } from 'core/settings/serialization'
import { createWebStorage } from 'adapters/web'
import { routerType } from 'config/router'
import { resolveSelectedSound } from 'config/soundNames'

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

  // What the host has configured through the SDK. Applied, but never saved:
  // see withoutHostConfig.
  const hostConfigRef = useRef<SdkConfig>({})
  // The settings as last saved: a save takes back each setting the host set
  // from here.
  const savedSettingsRef = useRef<UserSettings>(initialUserSettings)

  const persistUserSettings = useCallback(
    async (newUserSettings: UserSettings) => {
      // Nothing can change settings before they have loaded: the app renders
      // only once they have.
      if (settingsStore === null) return

      const settingsToSave = withoutHostConfig(
        newUserSettings,
        hostConfigRef.current,
        savedSettingsRef.current
      )

      savedSettingsRef.current = settingsToSave
      await settingsStore.manager.save(settingsToSave)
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

      // Also saves the profile, so one loaded for the first time is kept.
      const { manager, userSettings: persistedUserSettings } =
        await loadSettingsStore({
          location,
          storage: createWebStorage(persistedStorage),
          isEmbedded,
          defaults: initialUserSettings,
          serializationService,
        })

      hostConfigRef.current = sdkConfig ?? {}
      savedSettingsRef.current = persistedUserSettings

      setSettingsStore({ location, manager })
      setUserSettings({
        ...userSettings,
        ...persistedUserSettings,
        ...sdkConfig,
      })
      setHasLoadedSettings(true)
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

      hostConfigRef.current = { ...hostConfigRef.current, ...overrideConfig }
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
      const mergedSettings = {
        ...userSettings,
        ...changedSettings,
      }
      // An imported profile arrives here, holding the sound URL of the
      // instance that exported it.
      const newSettings = {
        ...mergedSettings,
        selectedSound: resolveSelectedSound(mergedSettings.selectedSound),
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
