import { randomUUID } from 'node:crypto'

import { Browser, BrowserContext, Page, expect, test } from '@playwright/test'

import { getMessageInput } from '../helpers/test-helpers'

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
