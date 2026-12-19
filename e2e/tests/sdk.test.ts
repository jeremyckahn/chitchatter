import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { BrowserContext, Frame, Page, expect, test } from '@playwright/test'

import { getMessageInput, sendMessage } from '../helpers/test-helpers'

/**
 * Embeds the app through the real SDK bundle, the way a site would with
 * `<script src="https://chitchatter.im/sdk.js">`.
 *
 * The unit tests in sdk/sdk.test.ts run the element in jsdom, which never
 * loads an iframe inside a shadow root, so only a real browser shows whether
 * an embed actually reaches a room and receives its configuration.
 */

const appOrigin = 'http://localhost:3000'

const runFile = promisify(execFile)

/**
 * Builds sdk/sdk.ts with the same bundler and flags as `npm run build:sdk`,
 * but with the app's local origin as the default root, so an element with no
 * `root-url` attribute embeds the app under test.
 */
const buildSdk = async (outDir: string): Promise<string> => {
  await runFile(
    path.resolve('node_modules/.bin/parcel'),
    [
      'build',
      'sdk/sdk.ts',
      '--no-content-hash',
      '--no-cache',
      '--no-source-maps',
      '--dist-dir',
      outDir,
    ],
    { env: { ...process.env, VITE_HOMEPAGE: `${appOrigin}/` } }
  )

  return readFile(path.join(outDir, 'sdk.js'), 'utf8')
}

const hostPage = (chatRoomAttributes: string) => `<!doctype html>
<html><body>
<script src="/sdk.js"></script>
<chat-room ${chatRoomAttributes}></chat-room>
</body></html>`

/**
 * Serves the SDK and a page that embeds it. By default on 127.0.0.1, which is
 * a different site from the app's localhost, as a real embedding site would
 * be. Pass `localhost` for a page on the app's own site but another origin:
 * browsers do not partition an iframe's storage by port, so such a page frames
 * an app that shares storage with the user's own tabs.
 */
const startHostServer = async (
  sdkSource: string,
  page: string,
  host = '127.0.0.1'
) => {
  const server = createServer((request, response) => {
    if (request.url === '/sdk.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' })
      response.end(sdkSource)
      return
    }

    if (request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end(page)
      return
    }

    response.writeHead(404).end()
  })

  await new Promise<void>(resolve => server.listen(0, host, resolve))
  // server.address() is an AddressInfo once a TCP server is listening.
  const { port } = server.address() as AddressInfo

  return { server, pageUrl: `http://${host}:${port}/` }
}

const stopServer = async (server: Server | undefined) => {
  server?.closeAllConnections()
  await new Promise(resolve => server?.close(resolve))
}

const getEmbedIframeSrc = (page: Page) =>
  page.evaluate(
    () =>
      document
        .querySelector('chat-room')
        ?.shadowRoot?.querySelector('iframe')
        ?.getAttribute('src') ?? null
  )

/**
 * Collects the app's report that it gave up waiting for the SDK's
 * configuration (see getConfigFromSdk in src/Bootstrap.tsx).
 */
const collectConfigFailures = (page: Page) => {
  const failures: string[] = []

  page.on('console', message => {
    const text = message.text()

    if (text.includes('configuration from parent frame could not be loaded')) {
      failures.push(text)
    }
  })

  return failures
}

/** The storage key the app keeps the user's own profile under. */
const ownProfileKey = 'userSettings'

/**
 * The storage key of the profile the app keeps for an embedding site; see
 * getEmbeddingSiteSettingsStorageKey in src/models/settingsLocation.ts.
 */
const getSiteProfileKey = (hostPageUrl: string) =>
  `${ownProfileKey}:embeddingSite:${new URL(hostPageUrl).origin}`

/**
 * Reads the user id of every profile saved in `frame`'s own storage, keyed by
 * storage key. Running in the frame means it sees exactly the storage the app
 * in that frame sees, partitioned or not.
 */
const readSavedUserIds = (frame: Frame) =>
  frame.evaluate(async () => {
    // localforage's database and object store names for the app's instance.
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('chitchatter')

      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const storeName = 'keyvaluepairs'
    const userIds: Record<string, string> = {}

    if (!db.objectStoreNames.contains(storeName)) {
      db.close()
      return userIds
    }

    const store = db.transaction(storeName).objectStore(storeName)
    const [keys, values] = await Promise.all(
      [store.getAllKeys(), store.getAll()].map(
        request =>
          new Promise<unknown[]>((resolve, reject) => {
            request.onsuccess = () => resolve(request.result)
            request.onerror = () => reject(request.error)
          })
      )
    )

    keys?.forEach((key, index) => {
      const value: unknown = values?.[index]

      if (
        typeof key === 'string' &&
        typeof value === 'object' &&
        value !== null &&
        'userId' in value &&
        typeof value.userId === 'string'
      ) {
        userIds[key] = value.userId
      }
    })

    db.close()

    return userIds
  })

/** The frame the embedded app runs in, once its room has loaded. */
const getLoadedAppFrame = async (embedder: Page): Promise<Frame> => {
  await expect(
    embedder
      .frameLocator('chat-room iframe')
      .getByRole('textbox', { name: 'Your message' })
  ).toBeVisible({ timeout: 15000 })

  const appFrame = embedder
    .frames()
    .find(frame => frame.url().startsWith(`${appOrigin}/`))

  if (appFrame === undefined) throw new Error('The app frame did not load')

  return appFrame
}

/** Waits for `frame` to have saved a profile under `key`, and returns its user id. */
const waitForSavedUserId = async (frame: Frame, key: string) => {
  await expect
    .poll(async () => (await readSavedUserIds(frame))[key])
    .toBeTruthy()

  const userId = (await readSavedUserIds(frame))[key]

  if (userId === undefined) throw new Error(`No profile saved under ${key}`)

  return userId
}

test.describe('SDK <chat-room> embed', () => {
  test.setTimeout(90 * 1000)

  let sdkOutDir = ''
  let sdkSource = ''

  test.beforeAll(async () => {
    test.setTimeout(120 * 1000)
    sdkOutDir = await mkdtemp(path.join(tmpdir(), 'chitchatter-sdk-e2e-'))
    sdkSource = await buildSdk(sdkOutDir)
  })

  test.afterAll(async () => {
    if (sdkOutDir) await rm(sdkOutDir, { recursive: true, force: true })
  })

  // Regression test for https://github.com/jeremyckahn/chitchatter/issues/720
  test('joins the public room named after the embedding page when no attributes are set', async ({
    browser,
  }) => {
    let hostServer: Server | undefined
    let embedderContext: BrowserContext | undefined
    let peerContext: BrowserContext | undefined

    try {
      const host = await startHostServer(sdkSource, hostPage(''))

      hostServer = host.server

      embedderContext = await browser.newContext()
      const embedder = await embedderContext.newPage()
      const configFailures = collectConfigFailures(embedder)

      await embedder.goto(host.pageUrl)

      await expect
        .poll(() => getEmbedIframeSrc(embedder))
        .toContain(`${appOrigin}/public/${encodeURIComponent(host.pageUrl)}?`)

      const room = embedder.frameLocator('chat-room iframe')

      await expect(
        room.getByRole('textbox', { name: 'Your message' })
      ).toBeVisible({ timeout: 15000 })

      // A visitor who opens that room directly must land in the same room.
      peerContext = await browser.newContext()
      const peer = await peerContext.newPage()

      await peer.goto(`/public/${encodeURIComponent(host.pageUrl)}`)
      await expect(getMessageInput(peer)).toBeVisible()

      const greeting = 'Hello from outside the embed'

      await sendMessage(peer, greeting)
      await expect(room.getByText(greeting)).toBeVisible({ timeout: 25000 })

      expect(configFailures).toEqual([])
    } finally {
      await embedderContext?.close()
      await peerContext?.close()
      await stopServer(hostServer)
    }
  })

  test('passes its attributes to the embedded room', async ({ browser }) => {
    let hostServer: Server | undefined
    let embedderContext: BrowserContext | undefined

    try {
      const host = await startHostServer(
        sdkSource,
        // Dark is the app's default color mode, so light shows the SDK's
        // configuration arrived.
        hostPage('room="sdk e2e room" color-mode="light"')
      )

      hostServer = host.server

      embedderContext = await browser.newContext()
      const embedder = await embedderContext.newPage()
      const configFailures = collectConfigFailures(embedder)

      await embedder.goto(host.pageUrl)

      await expect
        .poll(() => getEmbedIframeSrc(embedder))
        .toContain(`${appOrigin}/public/${encodeURIComponent('sdk e2e room')}?`)

      const room = embedder.frameLocator('chat-room iframe')

      await expect(
        room.getByRole('textbox', { name: 'Your message' })
      ).toBeVisible({ timeout: 15000 })

      await expect(room.locator('body')).toHaveCSS(
        'background-color',
        'rgb(255, 255, 255)'
      )

      expect(configFailures).toEqual([])
    } finally {
      await embedderContext?.close()
      await stopServer(hostServer)
    }
  })

  test("gives a same-site embedding page a profile of its own, never the user's", async ({
    browser,
  }) => {
    let hostServer: Server | undefined
    let context: BrowserContext | undefined

    try {
      context = await browser.newContext()

      // The user has used the app directly, so has a profile of their own.
      const appPage = await context.newPage()

      await appPage.goto('/')
      const ownUserId = await waitForSavedUserId(
        appPage.mainFrame(),
        ownProfileKey
      )

      // A page on the app's site but another origin shares the app's storage,
      // so the embedded app could read the user's own profile.
      const host = await startHostServer(sdkSource, hostPage(''), 'localhost')

      hostServer = host.server

      const embedder = await context.newPage()

      await embedder.goto(host.pageUrl)
      const appFrame = await getLoadedAppFrame(embedder)
      const siteProfileKey = getSiteProfileKey(host.pageUrl)
      const siteUserId = await waitForSavedUserId(appFrame, siteProfileKey)

      expect(siteUserId).not.toBe(ownUserId)
      expect((await readSavedUserIds(appFrame))[ownProfileKey]).toBe(ownUserId)

      // The site's profile is kept across visits.
      await embedder.reload()
      const reloadedAppFrame = await getLoadedAppFrame(embedder)

      expect(await waitForSavedUserId(reloadedAppFrame, siteProfileKey)).toBe(
        siteUserId
      )
    } finally {
      await context?.close()
      await stopServer(hostServer)
    }
  })

  test('keeps a profile for a cross-site embedding page across visits', async ({
    browser,
  }) => {
    let hostServer: Server | undefined
    let embedderContext: BrowserContext | undefined

    try {
      const host = await startHostServer(sdkSource, hostPage(''))

      hostServer = host.server

      embedderContext = await browser.newContext()
      const embedder = await embedderContext.newPage()

      await embedder.goto(host.pageUrl)
      const siteProfileKey = getSiteProfileKey(host.pageUrl)
      const siteUserId = await waitForSavedUserId(
        await getLoadedAppFrame(embedder),
        siteProfileKey
      )

      await embedder.reload()
      const reloadedAppFrame = await getLoadedAppFrame(embedder)

      expect(await waitForSavedUserId(reloadedAppFrame, siteProfileKey)).toBe(
        siteUserId
      )
      // An embedded instance never writes the user's own profile.
      expect(
        (await readSavedUserIds(reloadedAppFrame))[ownProfileKey]
      ).toBeUndefined()
    } finally {
      await embedderContext?.close()
      await stopServer(hostServer)
    }
  })
})
