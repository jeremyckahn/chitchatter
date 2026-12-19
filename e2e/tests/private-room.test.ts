import { randomUUID } from 'node:crypto'

import { Browser, BrowserContext, Page, expect, test } from '@playwright/test'

import { getMessageInput } from '../helpers/test-helpers'
import type {
  countSwarmPeers,
  getPrivateTransportRoomId,
} from '../helpers/tracker-observer.browser'

/**
 * Private rooms derive their secret from the password with a deliberately slow
 * KDF (see `EncryptionService.encodePassword`). These tests drive real peers
 * over the local tracker to check that the derivation still gates the room,
 * that every way of getting the secret agrees on it, and that links copied by
 * clients from before the work factor still work.
 */

const password = 'correct horse battery staple'

const peerConnectTimeout = 45_000

const privateRoomEmptyHint = /Not seeing anyone\?/

declare global {
  interface Window {
    peerConnections?: RTCPeerConnection[]
  }
}

/**
 * Records every WebRTC connection the page creates, before any of its code
 * runs, so a test can see connections the app never shows.
 */
const recordPeerConnections = (): void => {
  const NativePeerConnection = window.RTCPeerConnection
  const created: RTCPeerConnection[] = []

  window.peerConnections = created

  window.RTCPeerConnection = class extends NativePeerConnection {
    constructor(configuration?: RTCConfiguration) {
      super(configuration)
      created.push(this)
    }
  }
}

/** How many of the page's WebRTC connections are up right now. */
const getConnectedPeerConnectionCount = (page: Page): Promise<number> =>
  page.evaluate(
    () =>
      (window.peerConnections ?? []).filter(
        ({ connectionState }) => connectionState === 'connected'
      ).length
  )

/**
 * The secret a client from before the work factor put in a room link. This is
 * the fast, unstretched digest the fix moved away from; the test rebuilds it
 * only to prove that such links keep working. It is computed in the page with
 * WebCrypto, exactly as those clients did.
 */
const legacyRoomSecret = (
  page: Page,
  roomId: string,
  roomPassword: string
): Promise<string> =>
  page.evaluate(
    async ([id, secret]) => {
      const data = new TextEncoder().encode(`${id}_${secret}`)
      const digest = await crypto.subtle.digest('SHA-256', data)

      return btoa(String.fromCharCode(...new Uint8Array(digest)))
    },
    [roomId, roomPassword] as const
  )

type TrackerObserverModule = {
  countSwarmPeers: typeof countSwarmPeers
  getPrivateTransportRoomId: typeof getPrivateTransportRoomId
}

/**
 * Asks the tracker, as an outsider who knows `roomId` and nothing else, how
 * many peers are in the swarm the room name maps to, and how many are in the
 * swarm the app announces the private room under. The second count is the
 * control: it shows the observer derives info hashes as Trystero does, so an
 * empty first count means the room is not there rather than a broken probe.
 */
const observeTrackerSwarms = async (
  browser: Browser,
  contexts: BrowserContext[],
  roomId: string,
  roomPassword: string
): Promise<{ underRoomName: number; underTransportRoomId: number }> => {
  const observer = await newPeer(browser, contexts)

  // Any same-origin page can import the app's source through Vite. This blank
  // one exists for the hostile-peer helpers, and serves here for the same
  // reason: it does not boot a copy of the app.
  await observer.goto('/e2e/helpers/hostile-peer.html')

  return observer.evaluate(
    async ([modulePath, room, secret]) => {
      const module: TrackerObserverModule = await import(
        /* @vite-ignore */ new URL(modulePath, window.location.href).href
      )
      const transportRoomId = await module.getPrivateTransportRoomId(
        room,
        secret
      )

      return {
        underRoomName: await module.countSwarmPeers(room),
        underTransportRoomId: await module.countSwarmPeers(transportRoomId),
      }
    },
    ['/e2e/helpers/tracker-observer.browser.ts', roomId, roomPassword] as const
  )
}

const roomLink = (roomId: string, hashParams?: Record<string, string>) =>
  hashParams === undefined
    ? `/private/${roomId}`
    : `/private/${roomId}#${new URLSearchParams(hashParams)}`

const newPeer = async (
  browser: Browser,
  contexts: BrowserContext[]
): Promise<Page> => {
  const context = await browser.newContext()

  contexts.push(context)

  return context.newPage()
}

const joinWithPassword = async (
  page: Page,
  roomId: string,
  roomPassword: string
): Promise<void> => {
  await page.goto(roomLink(roomId))
  await page.getByRole('textbox', { name: 'Password' }).fill(roomPassword)
  await page.getByRole('button', { name: 'Submit' }).click()
  await expect(getMessageInput(page)).toBeVisible({ timeout: 15_000 })
}

/**
 * Moves `page` to `path` the way the app's own links do, without reloading
 * it, so whatever WebRTC connections the tab holds stay open.
 */
const navigateInApp = async (page: Page, path: string): Promise<void> => {
  await page.evaluate(target => {
    window.history.pushState({}, '', target)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, path)
}

/**
 * Takes `page`, still in the room it is in, to private room `roomId` without
 * reloading, and enters `roomPassword` there.
 */
const followIntoPrivateRoom = async (
  page: Page,
  roomId: string,
  roomPassword: string
): Promise<void> => {
  await navigateInApp(page, roomLink(roomId))
  await page.getByRole('textbox', { name: 'Password' }).fill(roomPassword)
  await page.getByRole('button', { name: 'Submit' }).click()
  await expect(getMessageInput(page)).toBeVisible({ timeout: 15_000 })
}

/** Puts `pages` in one public room and waits for them to connect. */
const meetInPublicRoom = async (
  pages: [Page, Page],
  lobbyId = `e2e-lobby-${randomUUID()}`
): Promise<void> => {
  const [first, second] = pages

  for (const page of pages) {
    await page.goto(`/public/${lobbyId}`)
    await expect(getMessageInput(page)).toBeVisible({ timeout: 15_000 })
  }

  await expectConnected(first, second)
}

const openPeerList = async (page: Page): Promise<void> => {
  const closeButton = page.getByRole('button', { name: 'Close peer list' })

  if (!(await closeButton.isVisible())) {
    await page.getByRole('button', { name: 'Peer list', exact: true }).click()
  }

  await expect(closeButton).toBeVisible()
}

/**
 * Proves two pages reached each other: a message sent from one shows up on
 * the other. A message sent before the peers have finished connecting is not
 * delivered, so each attempt sends a fresh one until one gets through.
 */
const expectConnected = async (from: Page, to: Page): Promise<void> => {
  let attempt = 0

  await expect(async () => {
    const message = `ping ${randomUUID()} #${++attempt}`
    const input = getMessageInput(from)

    await input.fill(message)
    await input.press('Enter')
    await expect(to.getByText(message)).toBeVisible({ timeout: 4_000 })
  }).toPass({ timeout: peerConnectTimeout })
}

test.describe('Private rooms', () => {
  let contexts: BrowserContext[] = []

  test.afterEach(async () => {
    await Promise.all(contexts.map(context => context.close()))
    contexts = []
  })

  test('peers that enter the same password connect', async ({ browser }) => {
    test.setTimeout(90_000)
    const roomId = `e2e-${randomUUID()}`
    const alice = await newPeer(browser, contexts)
    const bob = await newPeer(browser, contexts)

    await joinWithPassword(alice, roomId, password)
    await joinWithPassword(bob, roomId, password)

    await expectConnected(alice, bob)
    await expectConnected(bob, alice)
  })

  test('a generated passphrase connects peers who share it', async ({
    browser,
  }) => {
    test.setTimeout(90_000)
    const roomId = `e2e-${randomUUID()}`
    const alice = await newPeer(browser, contexts)
    const bob = await newPeer(browser, contexts)

    await alice.goto(roomLink(roomId))
    await alice.getByRole('button', { name: 'Generate passphrase' }).click()

    // The passphrase is shown in clear text so it can be copied and sent to
    // the other peers out of band.
    const passwordField = alice.getByRole('textbox', { name: 'Password' })

    await expect(passwordField).toHaveAttribute('type', 'text')
    const passphrase = await passwordField.inputValue()

    expect(passphrase).toMatch(/^\p{L}+(-\p{L}+){5}$/u)
    await expect(alice.getByText(/This password looks weak/)).toBeHidden()

    await alice.getByRole('button', { name: 'Submit' }).click()
    await expect(getMessageInput(alice)).toBeVisible({ timeout: 15_000 })

    await joinWithPassword(bob, roomId, passphrase)

    await expectConnected(alice, bob)
    await expectConnected(bob, alice)
  })

  test('a weak password is warned about but still connects peers', async ({
    browser,
  }) => {
    test.setTimeout(90_000)
    const roomId = `e2e-${randomUUID()}`
    const weakPassword = 'sunshine42'
    const alice = await newPeer(browser, contexts)
    const bob = await newPeer(browser, contexts)

    for (const page of [alice, bob]) {
      await page.goto(roomLink(roomId))
      await page.getByRole('textbox', { name: 'Password' }).fill(weakPassword)
      await expect(page.getByText(/This password looks weak/)).toBeVisible()

      const submitButton = page.getByRole('button', { name: 'Submit' })

      await expect(submitButton).toBeEnabled()
      await submitButton.click()
      await expect(getMessageInput(page)).toBeVisible({ timeout: 15_000 })
    }

    await expectConnected(alice, bob)
    await expectConnected(bob, alice)
  })

  test('peers that enter different passwords stay apart', async ({
    browser,
  }) => {
    test.setTimeout(90_000)
    const roomId = `e2e-${randomUUID()}`
    const alice = await newPeer(browser, contexts)
    const mallory = await newPeer(browser, contexts)

    await joinWithPassword(alice, roomId, password)
    await joinWithPassword(mallory, roomId, `${password}!`)

    // Give a matching pair ample time to have connected, then check that
    // neither side ever saw the other.
    await openPeerList(alice)
    await openPeerList(mallory)
    await alice.waitForTimeout(10_000)

    await expect(alice.getByText(privateRoomEmptyHint)).toBeVisible()
    await expect(mallory.getByText(privateRoomEmptyHint)).toBeVisible()
  })

  // Trystero 0.23 to 0.26 kept the connection between two peers open for
  // about two minutes after they left a room, and joined it to the next room
  // they had in common without that room's password-encrypted signalling.
  // These two tests take that path: two peers connected in a public room move
  // to a private room without reloading. A client modified to skip Trystero's
  // own password check was needed to get through on 0.26, so the first test
  // shows the room stays closed to a wrong password on this path, and the
  // second that the path still connects peers who know it.
  test('a peer from a room just left cannot follow into a private room without its password', async ({
    browser,
  }) => {
    test.setTimeout(120_000)
    const roomId = `e2e-${randomUUID()}`
    const alice = await newPeer(browser, contexts)
    const mallory = await newPeer(browser, contexts)

    await meetInPublicRoom([alice, mallory])

    await followIntoPrivateRoom(alice, roomId, password)
    await followIntoPrivateRoom(mallory, roomId, 'not the password')

    await openPeerList(alice)
    await openPeerList(mallory)

    const fromMallory = `from mallory ${randomUUID()}`
    const fromAlice = `from alice ${randomUUID()}`

    // Keeps talking across the whole window, so that a connection made at any
    // point in it would carry a message through.
    for (let i = 0; i < 5; i++) {
      for (const [page, text] of [
        [mallory, fromMallory],
        [alice, fromAlice],
      ] as const) {
        const input = getMessageInput(page)

        await input.fill(`${text} #${i}`)
        await input.press('Enter')
      }

      await alice.waitForTimeout(2_000)
    }

    await expect(alice.getByText(fromMallory)).toHaveCount(0)
    await expect(mallory.getByText(fromAlice)).toHaveCount(0)
    await expect(alice.getByText(privateRoomEmptyHint)).toBeVisible()
    await expect(mallory.getByText(privateRoomEmptyHint)).toBeVisible()
  })

  test('a peer from a room just left follows into a private room with its password', async ({
    browser,
  }) => {
    test.setTimeout(120_000)
    const roomId = `e2e-${randomUUID()}`
    const alice = await newPeer(browser, contexts)
    const bob = await newPeer(browser, contexts)

    await meetInPublicRoom([alice, bob])

    await followIntoPrivateRoom(alice, roomId, password)
    await followIntoPrivateRoom(bob, roomId, password)

    await expectConnected(alice, bob)
    await expectConnected(bob, alice)
  })

  // The reported attack: Mallory shares a public room with Alice, stays in it,
  // and waits for Alice to open the private room of the same name. Both rooms
  // announce on the same tracker topic, because the password is not part of
  // it. On Trystero 0.26 the connection from the public room stayed open and
  // was reused for the private room, guarded only by a password check that a
  // modified client could skip. Two unmodified clients would stay apart on
  // 0.26 as well, so besides checking that no message crosses, this checks
  // the cause: once Alice is in the private room, no WebRTC connection of
  // hers is still up.
  // Regression: a private room announced under its bare name, and Trystero
  // derives the tracker identifier from the room ID alone. Anybody holding the
  // link but not the password could find the room's swarm on a public tracker
  // and watch who came and went.
  test('a private room cannot be found on the tracker without its password', async ({
    browser,
  }) => {
    test.setTimeout(120_000)
    const roomId = `e2e-${randomUUID()}`
    const alice = await newPeer(browser, contexts)
    const bob = await newPeer(browser, contexts)

    await joinWithPassword(alice, roomId, password)
    await joinWithPassword(bob, roomId, password)
    await expectConnected(alice, bob)

    expect(
      await observeTrackerSwarms(browser, contexts, roomId, password)
    ).toEqual({ underRoomName: 0, underTransportRoomId: 2 })
  })

  test('a peer left in a public room cannot reach the private room of the same name', async ({
    browser,
  }) => {
    test.setTimeout(120_000)
    const roomId = `e2e-${randomUUID()}`
    const alice = await newPeer(browser, contexts)
    const mallory = await newPeer(browser, contexts)

    await alice.context().addInitScript(recordPeerConnections)
    await meetInPublicRoom([alice, mallory], roomId)

    // Shows the recording sees the connection that is meant to go away.
    expect(await getConnectedPeerConnectionCount(alice)).toBeGreaterThan(0)

    await followIntoPrivateRoom(alice, roomId, password)
    await openPeerList(alice)

    const fromMallory = `from mallory ${randomUUID()}`
    const fromAlice = `from alice ${randomUUID()}`

    // Keeps talking across the whole window, so that a connection made at any
    // point in it would carry a message through.
    for (let i = 0; i < 5; i++) {
      for (const [page, text] of [
        [mallory, fromMallory],
        [alice, fromAlice],
      ] as const) {
        const input = getMessageInput(page)

        await input.fill(`${text} #${i}`)
        await input.press('Enter')
      }

      await alice.waitForTimeout(2_000)
    }

    await expect(alice.getByText(fromMallory)).toHaveCount(0)
    await expect(mallory.getByText(fromAlice)).toHaveCount(0)
    await expect(alice.getByText(privateRoomEmptyHint)).toBeVisible()
    expect(await getConnectedPeerConnectionCount(alice)).toBe(0)
  })

  test('a link copied by an older client joins peers who typed the password', async ({
    browser,
  }) => {
    test.setTimeout(90_000)
    const roomId = `e2e-${randomUUID()}`
    const alice = await newPeer(browser, contexts)
    const bob = await newPeer(browser, contexts)

    await joinWithPassword(alice, roomId, password)

    const legacySecret = await legacyRoomSecret(alice, roomId, password)

    await bob.goto(roomLink(roomId, { secret: legacySecret }))
    await expect(getMessageInput(bob)).toBeVisible({ timeout: 15_000 })
    await expect(bob.getByRole('textbox', { name: 'Password' })).toHaveCount(0)

    await expectConnected(bob, alice)
    await expectConnected(alice, bob)
  })

  test('a link copied from the share dialog joins without a password', async ({
    browser,
  }) => {
    test.setTimeout(90_000)
    const roomId = `e2e-${randomUUID()}`
    const alice = await newPeer(browser, contexts)
    const bob = await newPeer(browser, contexts)

    await alice
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write'])
    await joinWithPassword(alice, roomId, password)

    await alice.getByRole('button', { name: 'Copy current URL' }).click()
    await alice.getByRole('button', { name: 'Advanced' }).click()
    await alice.getByLabel('I understand the risks').check()
    await alice
      .getByRole('dialog')
      .getByRole('textbox', { name: 'Password' })
      .fill(password)
    await alice.getByRole('button', { name: 'Copy URL with password' }).click()
    await expect(
      alice.getByText('Private room URL with password copied to clipboard')
    ).toBeVisible({ timeout: 15_000 })

    const copiedLink = new URL(
      await alice.evaluate(() => navigator.clipboard.readText())
    )
    const copiedSecret = new URLSearchParams(copiedLink.hash.slice(1)).get(
      'secret'
    )

    // Only the stretched (v2) secret may leave the browser, never the legacy
    // digest that is cheap to test password guesses against.
    expect(copiedSecret).toMatch(/^v2\./)
    expect(copiedSecret).not.toBe(
      await legacyRoomSecret(alice, roomId, password)
    )

    await bob.goto(`${copiedLink.pathname}${copiedLink.hash}`)
    await expect(getMessageInput(bob)).toBeVisible({ timeout: 15_000 })
    await expect(bob.getByRole('textbox', { name: 'Password' })).toHaveCount(0)

    await expectConnected(bob, alice)
  })

  test('an unreadable link falls back to the password prompt', async ({
    page,
  }) => {
    await page.goto(
      roomLink(`e2e-${randomUUID()}`, { secret: 'not-a-room-secret' })
    )

    await expect(
      page.getByText("This room link couldn't be read.", { exact: false })
    ).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('textbox', { name: 'Password' })).toBeVisible()
    // The peer is joining a room that already has a password, so a new one
    // would leave them alone in it.
    await expect(
      page.getByRole('button', { name: 'Generate passphrase' })
    ).toBeHidden()
  })

  test('the share dialog refuses a wrong password', async ({ page }) => {
    const roomId = `e2e-${randomUUID()}`

    await joinWithPassword(page, roomId, password)

    await page.getByRole('button', { name: 'Copy current URL' }).click()
    await page.getByRole('button', { name: 'Advanced' }).click()
    await page.getByLabel('I understand the risks').check()
    await page
      .getByRole('dialog')
      .getByRole('textbox', { name: 'Password' })
      .fill('not the password')
    await page.getByRole('button', { name: 'Copy URL with password' }).click()

    await expect(
      page.getByText('Incorrect password entered. Please wait 2s to retry.')
    ).toBeVisible({ timeout: 15_000 })
  })
})
