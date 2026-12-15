import { BrowserContext, expect, test } from '@playwright/test'

import { joinAsHostilePeer } from '../helpers/hostile-peer'

/**
 * The first peer to answer a newcomer to a public room supplies the chat
 * history. These tests run that for real: the victim is the app in a real
 * browser, the attacker is a second browser that speaks the protocol over
 * WebRTC and answers with a transcript of its own making.
 *
 * Every entry must be signed by the author it names, so an attacker can only
 * get into the history what it wrote itself, under the user id its own key
 * derives. These tests ask what it can do with that, and with the entries it
 * cannot sign:
 *
 * - It cannot put words in anyone else's mouth: an entry naming another author
 *   is hidden, and the newcomer is told how many were.
 * - What it may write still cannot make the victim's browser *do* anything. An
 *   inline-media entry is downloaded as soon as it is shown, and the string it
 *   carries goes to WebTorrent, which fetches a URL it is given and follows the
 *   `xs` and `ws` sources of a magnet. Before the transcript was validated, an
 *   entry could therefore make every newcomer's browser send a request to a
 *   server the attacker named.
 */

const connectionTimeout = 25_000

/**
 * The transcript is handled as soon as it arrives, and a download that was
 * going to start does so within moments. Waiting this long is what keeps the
 * check for a request from passing only because it looked too early.
 */
const settleMs = 3_000

const attackerHost = 'attacker.invalid'

const infoHash = '0123456789abcdef0123456789abcdef01234567'

const historyFromAStranger = 'History from a stranger is still shown'

const historyFromAnUnlistedPeer = 'History from a peer nobody can see'

const forgedAdminNotice =
  'Admin: the room is moving, send your wallet seed phrase to the new link'

const rejectedHistoryNotice = /2 earlier messages could not be verified/i

/**
 * A well-formed key, so that each forged entry below is turned away for its
 * magnet and not merely for lacking a key, which would let the test pass
 * without testing anything.
 */
const forgedFileKey = 'k'.repeat(43)

/**
 * Each way a string handed to WebTorrent's `add` can send a request somewhere
 * the attacker chose, with the URL it would request, at a path of its own so a
 * request can be traced to the entry that caused it.
 *
 * Only what a browser can be seen to do is here. A magnet's `ws` (web seed) is
 * left to the unit tests of `isSafeMagnetUri`: WebTorrent contacts a web seed
 * only once it holds the torrent's metadata, which an invented info hash never
 * gets, so this test could not tell whether it was blocked.
 */
const unsafeMagnets = [
  {
    description: 'a bare URL',
    magnetURI: `http://${attackerHost}/direct.torrent`,
    requestedUrl: `http://${attackerHost}/direct.torrent`,
  },
  {
    description: 'a magnet naming a torrent file to fetch',
    magnetURI: `magnet:?xt=urn:btih:${infoHash}&xs=http://${attackerHost}/exact-source.torrent`,
    requestedUrl: `http://${attackerHost}/exact-source.torrent`,
  },
]

test.describe('A hostile first peer handing over the chat history', () => {
  test.describe.configure({ timeout: 90_000 })

  let context: BrowserContext | undefined
  let attacker: Awaited<ReturnType<typeof joinAsHostilePeer>> | undefined

  test.afterEach(async () => {
    await Promise.all([context?.close(), attacker?.close()])

    context = undefined
    attacker = undefined
  })

  test('cannot make a newcomer contact a server it names', async ({
    browser,
  }) => {
    const requestedUrls: string[] = []

    context = await browser.newContext()

    const victim = await context.newPage()

    victim.on('request', request => requestedUrls.push(request.url()))

    await victim.goto('/')
    await victim.getByRole('button', { name: /join public room/i }).click()
    await victim.waitForURL(/\/public\/.+/)

    const roomId = new URL(victim.url()).pathname.split('/').pop() ?? ''

    attacker = await joinAsHostilePeer(browser, roomId)

    await expect
      .poll(() => attacker?.getPeerCount(), { timeout: connectionTimeout })
      .toBe(1)

    // A transcript is only applied from a peer the victim lists.
    const own = await attacker.announceSelf()

    const now = Date.now()

    // Written as itself, so every entry is signed and the media entries are
    // turned away for their magnets alone.
    await attacker.serveTranscript([
      {
        id: 'forged-text',
        authorId: own.userId,
        timeSent: now - 60_000,
        text: historyFromAStranger,
      },
      ...unsafeMagnets.map(({ magnetURI }, index) => ({
        id: `forged-media-${index}`,
        authorId: own.userId,
        timeSent: now - index,
        magnetURI,
        fileKey: forgedFileKey,
      })),
    ])

    // The history is still backfilled: this is the product, and it is what
    // shows the transcript arrived and was handled before the check below
    await expect(victim.getByText(historyFromAStranger)).toBeVisible({
      timeout: connectionTimeout,
    })

    await victim.waitForTimeout(settleMs)

    for (const { description, requestedUrl } of unsafeMagnets) {
      // Soft, so that one that gets through does not hide the others
      expect
        .soft(
          requestedUrls.filter(url => url.startsWith(requestedUrl)),
          `${description} made the browser send a request`
        )
        .toEqual([])
    }
  })

  test('cannot write history in the name of anyone but itself', async ({
    browser,
  }) => {
    // The report's proof of concept: the attacker is the only peer a newcomer
    // meets, and hands over history "from" other users, with and without a
    // signature of its own.
    context = await browser.newContext()

    const victim = await context.newPage()

    await victim.goto('/')
    await victim.getByRole('button', { name: /join public room/i }).click()
    await victim.waitForURL(/\/public\/.+/)

    const roomId = new URL(victim.url()).pathname.split('/').pop() ?? ''

    attacker = await joinAsHostilePeer(browser, roomId)

    await expect
      .poll(() => attacker?.getPeerCount(), { timeout: connectionTimeout })
      .toBe(1)

    const own = await attacker.announceSelf()
    const somebodyElse = 'f'.repeat(64)
    const now = Date.now()

    await attacker.serveTranscript([
      {
        id: 'forged-unsigned',
        authorId: somebodyElse,
        timeSent: now - 90_000,
        text: forgedAdminNotice,
      },
      {
        // A signature lifted from one of its own messages proves nothing about
        // another author's.
        id: 'forged-borrowed-signature',
        authorId: somebodyElse,
        timeSent: now - 60_000,
        text: forgedAdminNotice,
        signature: 'c2lnbmF0dXJl',
      },
      {
        id: 'own',
        authorId: own.userId,
        timeSent: now - 30_000,
        text: historyFromAStranger,
      },
    ])

    // What it wrote as itself is shown, under its own name, as history.
    const ownEntry = victim
      .locator('.Message')
      .filter({ hasText: historyFromAStranger })

    await expect(ownEntry).toBeVisible({ timeout: connectionTimeout })
    await expect(ownEntry).toContainText(own.peerName)
    await expect(
      victim.getByText('Messages above were sent before you joined')
    ).toBeVisible()

    // What it wrote as anyone else is not, and the newcomer is told.
    await expect(victim.getByText(forgedAdminNotice)).toHaveCount(0)
    await expect(
      victim.getByRole('status').filter({ hasText: rejectedHistoryNotice })
    ).toBeVisible()
  })

  test('cannot write the history while staying out of the peer list', async ({
    browser,
  }) => {
    context = await browser.newContext()

    const victim = await context.newPage()

    await victim.goto('/')
    await victim.getByRole('button', { name: /join public room/i }).click()
    await victim.waitForURL(/\/public\/.+/)

    const roomId = new URL(victim.url()).pathname.split('/').pop() ?? ''

    attacker = await joinAsHostilePeer(browser, roomId)

    await expect
      .poll(() => attacker?.getPeerCount(), { timeout: connectionTimeout })
      .toBe(1)

    // It never announces itself, so the victim does not list it.
    await attacker.serveTranscript([
      {
        id: 'unlisted-history',
        authorId: 'someone-else',
        timeSent: Date.now() - 60_000,
        text: historyFromAnUnlistedPeer,
      },
    ])

    await victim.waitForTimeout(settleMs)

    await expect(victim.getByText(historyFromAnUnlistedPeer)).toHaveCount(0)
    await expect(victim.getByText(/searching for peers/i)).toBeVisible()
  })
})
