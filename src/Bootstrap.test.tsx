import { afterEach, beforeEach, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import persistedStorage from 'localforage'

import { createMemoryStorage } from 'core/adapters/noop'
import { ColorMode, UserSettings } from 'core/models/settings'
import { QueryParamKeys } from 'models/shell'
import { isPostMessageEvent, PostMessageEventName } from 'models/sdk'
import { userSettingsStorageKey } from 'core/settings/SettingsManager'
import { getPeerName } from 'core/names/peerNames'
import {
  mockSerialization,
  mockSerializedPrivateKey,
  mockSerializedPublicKey,
} from 'test-utils/mocks/mockSerializationService'
import { userSettingsStubFactory } from 'test-utils/stubs/userSettings'
import * as settingsLocation from 'models/settingsLocation'
import {
  getEmbeddingSiteSettingsStorageKey,
  getParentFrameOriginFromBrowser,
  isFramedOnlyBySameOrigin,
} from 'models/settingsLocation'

import { DEFAULT_SOUND } from 'config/soundNames'
import { routes } from 'config/routes'
import { notification } from 'services/Notification'
import { settings as settingsService } from 'services/Settings'

import Bootstrap, { BootstrapProps } from './Bootstrap'

vi.mock('localforage')

// jsdom cannot build a cross-origin frame tree, so the two functions that read
// one are stood in for. By default they run for real; a test that needs a
// particular frame tree sets their results.
vi.mock('models/settingsLocation', async importOriginal => {
  const actual = await importOriginal<typeof settingsLocation>()

  return {
    ...actual,
    isFramedOnlyBySameOrigin: vi.fn(actual.isFramedOnlyBySameOrigin),
    getParentFrameOriginFromBrowser: vi.fn(
      actual.getParentFrameOriginFromBrowser
    ),
  }
})

const userSettingsStub = userSettingsStubFactory()

beforeEach(() => {
  vi.clearAllMocks()
  // Back to the real implementations, in case a test set a frame tree.
  vi.mocked(isFramedOnlyBySameOrigin).mockReset()
  vi.mocked(getParentFrameOriginFromBrowser).mockReset()
  window.history.replaceState({}, '', '/')
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

const renderBootstrap = async (overrides: Partial<BootstrapProps> = {}) => {
  render(
    <Bootstrap
      persistedStorage={persistedStorage}
      initialUserSettings={userSettingsStub}
      serializationService={mockSerialization}
      {...overrides}
    />
  )

  // https://kentcdodds.com/blog/fix-the-not-wrapped-in-act-warning#an-alternative-waiting-for-the-mocked-promise
  await act(async () => {
    await Promise.resolve()
  })
}

test('renders', async () => {
  await renderBootstrap()
})

test('checks persistedStorage for user settings', async () => {
  await renderBootstrap()
  expect(persistedStorage.getItem).toHaveBeenCalledWith(userSettingsStorageKey)
})

test('updates persisted user settings', async () => {
  await renderBootstrap({
    initialUserSettings: { ...userSettingsStub, userId: 'abc123' },
  })

  expect(persistedStorage.setItem).toHaveBeenCalledWith(
    userSettingsStorageKey,
    {
      colorMode: 'dark',
      userId: 'abc123',
      customUsername: '',
      playSoundOnNewMessage: true,
      showNotificationOnNewMessage: true,
      showActiveTypingStatus: true,
      autoLoadMedia: true,
      isEnhancedConnectivityEnabled: true,
      publicKey: mockSerializedPublicKey,
      privateKey: mockSerializedPrivateKey,
      selectedSound: DEFAULT_SOUND,
    }
  )
})

describe('a sound saved under another base path', () => {
  const foreignSound = '/chitchatter/sounds/chime.mp3'
  const localSound = '/sounds/chime.mp3'

  test('is corrected when the settings load', async () => {
    vi.mocked(persistedStorage.getItem).mockResolvedValueOnce({
      selectedSound: foreignSound,
    })

    await renderBootstrap()

    await waitFor(() => {
      expect(persistedStorage.setItem).toHaveBeenCalledWith(
        userSettingsStorageKey,
        expect.objectContaining({ selectedSound: localSound })
      )
    })
  })

  test('is corrected when a profile is imported', async () => {
    // The Settings page asks for it, and jsdom has no Notification API.
    vi.spyOn(notification, 'requestPermission').mockResolvedValue()
    vi.spyOn(settingsService, 'importSettings').mockResolvedValue(
      userSettingsStubFactory({
        customUsername: 'Imported',
        selectedSound: foreignSound,
      })
    )
    window.history.replaceState({}, '', routes.SETTINGS)

    await renderBootstrap()
    await screen.findByRole('button', { name: 'Import profile data' })

    const input = document.querySelector('input[type="file"]')

    if (!(input instanceof HTMLInputElement)) {
      throw new Error('profile import input not rendered')
    }

    fireEvent.change(input, {
      target: { files: [new File(['{}'], 'profile.json')] },
    })

    await waitFor(() => {
      expect(persistedStorage.setItem).toHaveBeenLastCalledWith(
        userSettingsStorageKey,
        expect.objectContaining({
          customUsername: 'Imported',
          selectedSound: localSound,
        })
      )
    })
    // The app now uses it too, not only storage.
    expect(await screen.findByRole('combobox', { name: 'Sound' })).toHaveValue(
      'Chime'
    )
  })
})

test('reads, but never writes, persisted user settings when embedded', async () => {
  window.history.replaceState({}, '', `/?${QueryParamKeys.IS_EMBEDDED}`)

  await renderBootstrap()

  // Not framed by another site, so this is the user's own profile, but an
  // embedded instance applies its host's configuration, which is not the
  // user's own, so nothing it computes is saved.
  expect(persistedStorage.getItem).toHaveBeenCalledWith(userSettingsStorageKey)
  expect(persistedStorage.setItem).not.toHaveBeenCalled()
})

describe('where the profile lives', () => {
  const hostOrigin = 'https://host.example'
  const siteStorageKey = getEmbeddingSiteSettingsStorageKey(hostOrigin)

  // The user's own profile, as saved by chitchatter.im in their own tab.
  const ownSettings = userSettingsStubFactory({
    userId: 'own-user',
    customUsername: 'Alice',
    colorMode: ColorMode.LIGHT,
  })

  // A fresh identity, as Init generates on every load.
  const freshSettings = userSettingsStub

  // Backs the mocked localforage with a real store, so reads see what was
  // saved before the app loaded.
  const useStoredSettings = async (
    storedSettings: ReadonlyMap<string, UserSettings>
  ) => {
    const storage = createMemoryStorage()

    for (const [key, settings] of storedSettings) {
      await storage.setItem(
        key,
        await mockSerialization.serializeUserSettings(settings)
      )
    }

    vi.mocked(persistedStorage.getItem).mockImplementation(<T,>(key: string) =>
      storage.getItem<T>(key)
    )
    vi.mocked(persistedStorage.setItem).mockImplementation(
      <T,>(key: string, value: T) => storage.setItem(key, value)
    )
  }

  const setFrameTree = ({
    hasOnlySameOriginAncestors,
    browserReportedParentOrigin,
  }: {
    hasOnlySameOriginAncestors: boolean
    browserReportedParentOrigin: string | null
  }) => {
    vi.mocked(isFramedOnlyBySameOrigin).mockReturnValue(
      hasOnlySameOriginAncestors
    )
    vi.mocked(getParentFrameOriginFromBrowser).mockReturnValue(
      browserReportedParentOrigin
    )
  }

  // Renders until the app shows the user as `expectedUserId`.
  const renderAsUser = async (expectedUserId: string) => {
    await renderBootstrap()
    await screen.findAllByText(getPeerName(expectedUserId))
  }

  // The drawer's theme toggle shows the light-mode icon in light mode.
  const isInLightMode = () =>
    screen.queryAllByTestId('Brightness4Icon').length > 0

  const setItemKeys = () =>
    vi.mocked(persistedStorage.setItem).mock.calls.map(([key]) => key)

  afterEach(() => {
    vi.mocked(persistedStorage.getItem).mockReset()
    vi.mocked(persistedStorage.setItem).mockReset()
  })

  describe('framed only by pages on its own origin', () => {
    beforeEach(async () => {
      setFrameTree({
        hasOnlySameOriginAncestors: true,
        browserReportedParentOrigin: null,
      })
      await useStoredSettings(new Map([[userSettingsStorageKey, ownSettings]]))
    })

    test("uses and saves the user's own profile", async () => {
      await renderAsUser(ownSettings.userId)

      expect(
        screen.queryAllByText(ownSettings.customUsername)
      ).not.toHaveLength(0)
      await waitFor(() => {
        expect(setItemKeys()).toEqual([userSettingsStorageKey])
      })
    })

    test("uses, but never writes, the user's own profile when embedded", async () => {
      window.history.replaceState({}, '', `/?${QueryParamKeys.IS_EMBEDDED}`)

      await renderAsUser(ownSettings.userId)

      expect(
        screen.queryAllByText(ownSettings.customUsername)
      ).not.toHaveLength(0)
      expect(persistedStorage.setItem).not.toHaveBeenCalled()
    })
  })

  describe('embedded by a site whose origin the browser reports', () => {
    beforeEach(() => {
      setFrameTree({
        hasOnlySameOriginAncestors: false,
        browserReportedParentOrigin: hostOrigin,
      })
      window.history.replaceState({}, '', `/?${QueryParamKeys.IS_EMBEDDED}`)
    })

    test("never takes the user's own identity", async () => {
      await useStoredSettings(new Map([[userSettingsStorageKey, ownSettings]]))

      await renderAsUser(freshSettings.userId)

      expect(
        screen.queryAllByText(getPeerName(ownSettings.userId))
      ).toHaveLength(0)
      expect(screen.queryAllByText(ownSettings.customUsername)).toHaveLength(0)
    })

    test("carries the user's own preferences over", async () => {
      await useStoredSettings(new Map([[userSettingsStorageKey, ownSettings]]))

      await renderAsUser(freshSettings.userId)

      expect(isInLightMode()).toBe(true)
    })

    test("saves a fresh profile for the site and never touches the user's own", async () => {
      await useStoredSettings(new Map([[userSettingsStorageKey, ownSettings]]))

      await renderAsUser(freshSettings.userId)

      await waitFor(() => {
        expect(persistedStorage.setItem).toHaveBeenCalledWith(
          siteStorageKey,
          expect.objectContaining({
            userId: freshSettings.userId,
            customUsername: '',
            colorMode: ownSettings.colorMode,
          })
        )
      })
      expect(new Set(setItemKeys())).toEqual(new Set([siteStorageKey]))
    })

    test("reuses the site's profile on a later visit", async () => {
      const siteSettings = userSettingsStubFactory({
        userId: 'site-user',
        customUsername: 'Site name',
        colorMode: ColorMode.DARK,
      })

      await useStoredSettings(
        new Map([
          [userSettingsStorageKey, ownSettings],
          [siteStorageKey, siteSettings],
        ])
      )

      await renderAsUser(siteSettings.userId)

      expect(
        screen.queryAllByText(siteSettings.customUsername)
      ).not.toHaveLength(0)
      // The site's own copy of a preference wins over the user's.
      expect(isInLightMode()).toBe(false)
    })

    test("never uses another site's profile", async () => {
      await useStoredSettings(
        new Map([
          [userSettingsStorageKey, ownSettings],
          [
            getEmbeddingSiteSettingsStorageKey('https://other.example'),
            userSettingsStubFactory({ userId: 'other-site-user' }),
          ],
        ])
      )

      await renderAsUser(freshSettings.userId)

      expect(
        screen.queryAllByText(getPeerName('other-site-user'))
      ).toHaveLength(0)
    })

    test('treats a plain iframe without the embed param the same way', async () => {
      window.history.replaceState({}, '', '/')
      await useStoredSettings(new Map([[userSettingsStorageKey, ownSettings]]))

      await renderAsUser(freshSettings.userId)

      await waitFor(() => {
        expect(setItemKeys()).toContain(siteStorageKey)
      })
      expect(setItemKeys()).not.toContain(userSettingsStorageKey)
    })
  })

  describe('embedded by a site whose origin cannot be confirmed', () => {
    beforeEach(async () => {
      setFrameTree({
        hasOnlySameOriginAncestors: false,
        browserReportedParentOrigin: null,
      })
      window.history.replaceState({}, '', `/?${QueryParamKeys.IS_EMBEDDED}`)
      await useStoredSettings(new Map([[userSettingsStorageKey, ownSettings]]))
    })

    test("uses a fresh identity with the user's own preferences", async () => {
      await renderAsUser(freshSettings.userId)

      expect(screen.queryAllByText(ownSettings.customUsername)).toHaveLength(0)
      expect(isInLightMode()).toBe(true)
    })

    test('saves nothing', async () => {
      await renderAsUser(freshSettings.userId)

      expect(persistedStorage.setItem).not.toHaveBeenCalled()
    })
  })
})

describe('SDK configuration', () => {
  const parentOrigin = 'https://host.example'

  const sdkQueryString = new URLSearchParams({
    [QueryParamKeys.IS_EMBEDDED]: '',
    [QueryParamKeys.GET_SDK_CONFIG]: '',
    [QueryParamKeys.PARENT_DOMAIN]: encodeURIComponent(parentOrigin),
  }).toString()

  // A real, distinct Window stands in for the embedding page.
  const createParentWindow = (): Window => {
    const iframe = document.createElement('iframe')

    document.body.appendChild(iframe)

    const { contentWindow } = iframe

    if (contentWindow === null) throw new Error('iframe has no window')

    return contentWindow
  }

  const postConfig = (source: Window, payload: unknown) => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { name: PostMessageEventName.CONFIG, payload },
        origin: parentOrigin,
        source,
      })
    )
  }

  // Answers the app's configRequested message with the given payload, the
  // way the SDK's <chat-room /> element does.
  const respondToConfigRequests = (parentWindow: Window, payload: unknown) => {
    vi.spyOn(parentWindow, 'postMessage').mockImplementation(
      (message: unknown) => {
        const event = new MessageEvent('message', { data: message })

        if (!isPostMessageEvent(event)) return
        if (event.data.name !== PostMessageEventName.CONFIG_REQUESTED) return

        postConfig(parentWindow, payload)
      }
    )
  }

  test('applies the allowlisted config from the parent frame', async () => {
    const parentWindow = createParentWindow()

    vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow)
    window.history.replaceState({}, '', `/?${sdkQueryString}`)
    respondToConfigRequests(parentWindow, {
      customUsername: 'Alice',
      userId: 'sdk-user',
    })

    await renderBootstrap()
    await screen.findAllByText('Alice')

    // The user id derives from the key, so the host cannot choose it.
    expect(screen.queryAllByText(getPeerName('sdk-user'))).toHaveLength(0)
    expect(
      screen.queryAllByText(getPeerName(userSettingsStub.userId))
    ).not.toHaveLength(0)
  })

  test('never takes identity keys from the parent frame', async () => {
    const parentWindow = createParentWindow()

    vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow)
    window.history.replaceState({}, '', `/?${sdkQueryString}`)
    const attackerKeys = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    )

    respondToConfigRequests(parentWindow, {
      customUsername: 'Alice',
      publicKey: attackerKeys.publicKey,
      privateKey: attackerKeys.privateKey,
    })
    const serializeSpy = vi.spyOn(mockSerialization, 'serializeUserSettings')

    await renderBootstrap()
    await screen.findAllByText('Alice')

    for (const [settings] of serializeSpy.mock.calls) {
      expect(settings.publicKey).not.toBe(attackerKeys.publicKey)
      expect(settings.privateKey).not.toBe(attackerKeys.privateKey)
    }
  })

  test('applies live config to a framed embed without getSdkConfig', async () => {
    // getSdkConfig only requests config at startup. A hand-built embed that
    // omits it still takes live config updates from its parent frame.
    const parentWindow = createParentWindow()

    vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow)
    const queryParams = new URLSearchParams(sdkQueryString)

    queryParams.delete(QueryParamKeys.GET_SDK_CONFIG)
    window.history.replaceState({}, '', `/?${queryParams}`)
    const parentPostMessageSpy = vi.spyOn(parentWindow, 'postMessage')

    await renderBootstrap()
    await screen.findAllByText(getPeerName(userSettingsStub.userId))

    expect(screen.queryAllByTestId('Brightness4Icon')).toHaveLength(0)

    act(() => {
      postConfig(parentWindow, { colorMode: ColorMode.LIGHT })
    })

    // The drawer's theme toggle shows the light-mode icon once applied.
    expect(await screen.findAllByTestId('Brightness4Icon')).not.toHaveLength(0)
    expect(parentPostMessageSpy).not.toHaveBeenCalled()
  })

  test('ignores live config from a window other than the parent', async () => {
    const parentWindow = createParentWindow()

    vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow)
    window.history.replaceState({}, '', `/?${sdkQueryString}`)
    respondToConfigRequests(parentWindow, {})

    await renderBootstrap()
    await screen.findAllByText(getPeerName(userSettingsStub.userId))

    // E.g. a sibling frame on the host page that knows the parent's origin.
    const otherWindow = createParentWindow()

    // dispatchEvent runs listeners synchronously, so by the time act returns
    // the message has been handled and any resulting render has flushed.
    act(() => {
      postConfig(otherWindow, { userId: 'impostor' })
    })

    expect(screen.queryAllByText(getPeerName('impostor'))).toHaveLength(0)
    expect(
      screen.queryAllByText(getPeerName(userSettingsStub.userId))
    ).not.toHaveLength(0)
  })

  test('logs why config could not be loaded when parentDomain is invalid', async () => {
    const parentWindow = createParentWindow()

    vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow)
    const queryParams = new URLSearchParams(sdkQueryString)

    queryParams.set(QueryParamKeys.PARENT_DOMAIN, 'not-a-url')
    window.history.replaceState({}, '', `/?${queryParams}`)
    const consoleErrorSpy = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {})

    await renderBootstrap()

    await waitFor(() => {
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('could not be loaded'),
        expect.objectContaining({
          message: expect.stringContaining(QueryParamKeys.PARENT_DOMAIN),
        })
      )
    })
  })

  test('ignores config posted to a top-level window', async () => {
    // A page that opens Chitchatter in a new window controls its URL and can
    // post to it, but must not be able to configure it: without the embed
    // param, the instance persists its settings as the user's own.
    const queryParams = new URLSearchParams(sdkQueryString)

    queryParams.delete(QueryParamKeys.IS_EMBEDDED)
    window.history.replaceState({}, '', `/?${queryParams}`)
    const postMessageSpy = vi.spyOn(window, 'postMessage')
    const sendConfig = () => postConfig(window, { customUsername: 'Mallory' })
    const configInterval = setInterval(sendConfig, 0)

    try {
      await renderBootstrap()

      await waitFor(() => {
        expect(persistedStorage.setItem).toHaveBeenCalled()
      })
    } finally {
      clearInterval(configInterval)
    }

    expect(postMessageSpy).not.toHaveBeenCalled()
    expect(persistedStorage.setItem).not.toHaveBeenCalledWith(
      userSettingsStorageKey,
      expect.objectContaining({ customUsername: 'Mallory' })
    )
  })

  // Posts config from `source` until settings have been computed, then
  // returns every settings object the app computed along the way.
  const renderWhilePostingConfig = async (source: Window) => {
    const serializeSpy = vi.spyOn(mockSerialization, 'serializeUserSettings')
    const sendConfig = () => postConfig(source, { customUsername: 'Mallory' })
    const configInterval = setInterval(sendConfig, 0)

    try {
      await renderBootstrap()

      await waitFor(() => {
        expect(serializeSpy).toHaveBeenCalled()
      })
    } finally {
      clearInterval(configInterval)
    }

    return serializeSpy.mock.calls.map(([settings]) => settings)
  }

  test('ignores config in a top-level window even with every SDK param', async () => {
    // Isolates the framed-window check: the URL carries embed, getSdkConfig
    // and parentDomain, but there is no parent frame to take config from.
    window.history.replaceState({}, '', `/?${sdkQueryString}`)
    const postMessageSpy = vi.spyOn(window, 'postMessage')

    const computedSettings = await renderWhilePostingConfig(window)

    expect(postMessageSpy).not.toHaveBeenCalled()
    for (const settings of computedSettings) {
      expect(settings.customUsername).not.toBe('Mallory')
    }
  })

  test('says why config was not requested when the window is not configurable', async () => {
    window.history.replaceState({}, '', `/?${sdkQueryString}`)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await renderBootstrap()

    await waitFor(() => {
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(QueryParamKeys.GET_SDK_CONFIG)
      )
    })
  })

  test('does not warn about config when getSdkConfig is absent', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await renderBootstrap()

    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining(QueryParamKeys.GET_SDK_CONFIG)
    )
  })

  test('ignores config in a framed window without the embed param', async () => {
    // Isolates the embed check: the window is framed and the message comes
    // from its parent, but without embed the instance persists its settings
    // as the user's own, so the parent must not configure it.
    const parentWindow = createParentWindow()

    vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow)
    const queryParams = new URLSearchParams(sdkQueryString)

    queryParams.delete(QueryParamKeys.IS_EMBEDDED)
    window.history.replaceState({}, '', `/?${queryParams}`)
    const parentPostMessageSpy = vi.spyOn(parentWindow, 'postMessage')

    const computedSettings = await renderWhilePostingConfig(parentWindow)

    expect(parentPostMessageSpy).not.toHaveBeenCalled()
    for (const settings of computedSettings) {
      expect(settings.customUsername).not.toBe('Mallory')
    }
    expect(persistedStorage.setItem).not.toHaveBeenCalledWith(
      userSettingsStorageKey,
      expect.objectContaining({ customUsername: 'Mallory' })
    )
  })

  describe('when the browser does not report the parent origin', () => {
    beforeEach(() => {
      vi.mocked(isFramedOnlyBySameOrigin).mockReturnValue(false)
      vi.mocked(getParentFrameOriginFromBrowser).mockReturnValue(null)
    })

    test("keeps the site's profile under the origin the SDK handshake confirmed", async () => {
      const parentWindow = createParentWindow()

      vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow)
      window.history.replaceState({}, '', `/?${sdkQueryString}`)
      respondToConfigRequests(parentWindow, {})

      await renderBootstrap()

      await waitFor(() => {
        expect(persistedStorage.setItem).toHaveBeenCalledWith(
          getEmbeddingSiteSettingsStorageKey(parentOrigin),
          expect.anything()
        )
      })
      expect(persistedStorage.setItem).not.toHaveBeenCalledWith(
        userSettingsStorageKey,
        expect.anything()
      )
    })

    test("shows the host's configuration but never saves it", async () => {
      // The host configures the embed on every load. Saved, a value it later
      // stops setting would outlive its configuration.
      const parentWindow = createParentWindow()
      const siteStorageKey = getEmbeddingSiteSettingsStorageKey(parentOrigin)

      vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow)
      window.history.replaceState({}, '', `/?${sdkQueryString}`)
      respondToConfigRequests(parentWindow, {
        customUsername: 'Host name',
        colorMode: ColorMode.LIGHT,
      })

      await renderBootstrap()
      await screen.findAllByText('Host name')

      await waitFor(() => {
        expect(persistedStorage.setItem).toHaveBeenCalledWith(
          siteStorageKey,
          expect.anything()
        )
      })
      for (const [key, value] of vi.mocked(persistedStorage.setItem).mock
        .calls) {
        if (key !== siteStorageKey) continue

        expect(value).not.toMatchObject({ customUsername: 'Host name' })
        expect(value).not.toMatchObject({ colorMode: ColorMode.LIGHT })
      }
    })

    test("keeps the host's configuration out of a save the user makes", async () => {
      const parentWindow = createParentWindow()
      const siteStorageKey = getEmbeddingSiteSettingsStorageKey(parentOrigin)

      vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow)
      window.history.replaceState({}, '', `/?${sdkQueryString}`)
      respondToConfigRequests(parentWindow, { customUsername: 'Host name' })

      await renderBootstrap()
      await screen.findAllByText('Host name')

      // The default color mode is dark, so this saves light mode.
      fireEvent.click(screen.getByText('Change theme'))

      await waitFor(() => {
        expect(persistedStorage.setItem).toHaveBeenCalledWith(
          siteStorageKey,
          expect.objectContaining({ colorMode: ColorMode.LIGHT })
        )
      })
      expect(persistedStorage.setItem).toHaveBeenLastCalledWith(
        siteStorageKey,
        expect.objectContaining({ customUsername: '' })
      )
    })

    test('keeps nothing under a parentDomain the parent never confirms', async () => {
      // A page can claim any parentDomain. If the page at that origin is not
      // really the parent, the config request never reaches it, so no
      // config arrives, and the claimed origin must not key a profile:
      // otherwise any site could read another site's.
      const parentWindow = createParentWindow()

      vi.spyOn(window, 'parent', 'get').mockReturnValue(parentWindow)
      vi.spyOn(parentWindow, 'postMessage').mockImplementation(() => {})
      window.history.replaceState({}, '', `/?${sdkQueryString}`)
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {})

      await renderBootstrap()

      await waitFor(
        () => {
          expect(consoleErrorSpy).toHaveBeenCalledWith(
            expect.stringContaining('could not be loaded'),
            expect.anything()
          )
        },
        { timeout: 5000 }
      )
      await screen.findAllByText(getPeerName(userSettingsStub.userId))

      expect(persistedStorage.setItem).not.toHaveBeenCalled()
    }, 10_000)
  })
})
