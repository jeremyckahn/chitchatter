import { BrowserContext, Locator, Page, expect, test } from '@playwright/test'

import { sendMessage } from '../helpers/test-helpers'
import { itemAt } from '../../src/test-utils/itemAt'

/**
 * The history a newcomer to a public room is handed by a peer already there.
 *
 * Every entry carries its author's signature, so it is shown under its author
 * whichever peer handed it over, with no flag. A divider sets the history
 * apart from what is said once the newcomer is here.
 */

const connectionTimeout = 25_000

const historyDividerLabel = 'Messages above were sent before you joined'

const unverifiedAuthorLabel =
  'The sender of this message could not be verified with public-key cryptography. They may be misrepresenting themself. Be careful with what you share.'

const verifiedLabel =
  'This person has proven they hold the key behind the fingerprint shown. Names are not unique, so compare the fingerprint to be sure who this is.'

const transcriptMessage = (page: Page, text: string): Locator =>
  page.locator('.Message').filter({ hasText: text })

const badges = (page: Page, label: string): Locator =>
  page.locator('.Message').locator(`[aria-label="${label}"]`)

/**
 * The transcript as it reads: which of `texts` each message holds, and where
 * the divider is.
 */
const transcriptOrder = async (
  page: Page,
  texts: string[]
): Promise<Array<string | undefined>> => {
  const contents = await page
    .locator('.Message, .HistoryDivider')
    .evaluateAll(elements =>
      elements.map(element =>
        element.classList.contains('HistoryDivider')
          ? null
          : (element.textContent ?? '')
      )
    )

  return contents.map(content =>
    content === null ? 'divider' : texts.find(text => content.includes(text))
  )
}

const verifiedPeers = (page: Page): Locator =>
  page
    .getByRole('listitem')
    .filter({ has: page.locator(`[aria-label="${verifiedLabel}"]`) })

test.describe('Backfilled history', () => {
  test.describe.configure({ timeout: 90_000 })

  let contexts: BrowserContext[] = []

  test.afterEach(async () => {
    await Promise.all(contexts.map(context => context.close()))
    contexts = []
  })

  test('is shown under its authors, unflagged, above a divider', async ({
    browser,
  }) => {
    const pages: Page[] = []

    for (let i = 0; i < 3; i++) {
      const context = await browser.newContext()

      contexts.push(context)
      pages.push(await context.newPage())
    }

    const alice = itemAt(pages, 0)
    const carol = itemAt(pages, 1)
    const bob = itemAt(pages, 2)

    await alice.goto('/')
    await alice.getByRole('button', { name: /join public room/i }).click()
    await alice.waitForURL(/\/public\/.+/)

    const roomUrl = new URL(alice.url()).pathname

    await carol.goto(roomUrl)
    await expect(verifiedPeers(alice)).toHaveCount(1, {
      timeout: connectionTimeout,
    })

    const fromAlice = 'Morning! Did the build go out?'
    const fromCarol = 'Yes, shipped an hour ago.'

    await sendMessage(alice, fromAlice)
    await sendMessage(carol, fromCarol)
    await expect(alice.getByText(fromCarol)).toBeVisible({
      timeout: connectionTimeout,
    })

    await bob.goto(roomUrl)
    await expect(transcriptMessage(bob, fromAlice)).toBeVisible({
      timeout: connectionTimeout,
    })
    await expect(transcriptMessage(bob, fromCarol)).toBeVisible()
    await expect(verifiedPeers(bob)).toHaveCount(2, {
      timeout: connectionTimeout,
    })

    // Bob's history came from Alice or Carol, whichever answered first, and
    // both messages are signed by their authors: neither is flagged.
    await expect(badges(bob, unverifiedAuthorLabel)).toHaveCount(0)
    await expect(bob.getByText(historyDividerLabel)).toHaveCount(1)

    // What is said once Bob is here goes below the divider.
    const welcome = 'Welcome, Bob!'

    await sendMessage(alice, welcome)
    await expect(transcriptMessage(bob, welcome)).toBeVisible({
      timeout: connectionTimeout,
    })
    expect(await transcriptOrder(bob, [fromAlice, fromCarol, welcome])).toEqual(
      [fromAlice, fromCarol, 'divider', welcome]
    )
  })
})
