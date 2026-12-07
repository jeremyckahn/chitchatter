import { Browser, BrowserContext, Page, expect, test } from '@playwright/test'

import { lateAnnouncementWindow } from 'core/config/messaging'
import { StreamType, VideoState } from 'core/models/chat'
import { PeerAction } from 'core/models/network'

import { HostilePeerSession, joinAsHostilePeer } from '../helpers/hostile-peer'
import { sendMessage } from '../helpers/test-helpers'

/**
 * What the room sends a peer it does not list, run for real: Alice and Bob are
 * the app in real browsers, the lurker a browser that joins the room over
 * WebRTC and never announces itself.
 *
 * A peer is listed only once it announces itself, so a lurker appears in
 * nobody's peer list. Were it sent the room's calls and chat, it could hear,
 * watch and read the room unseen. It is sent only what it needs to be listed,
 * and everything else once it is.
 */

test.use({
  launchOptions: {
    args: [
      // Kept from the project's own launch options, which this replaces.
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      // A real microphone and camera for Alice's call, granted without a prompt.
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
    ],
  },
})

const connectionTimeout = 25_000

/**
 * How long the lurker is given to receive anything after Bob has received all
 * of it. Everything Alice sends goes out to her peers together, so this is
 * generous.
 */
const withholdingSettleMs = 3_000

/**
 * How far past the room's window for a late announcement the lurker stays
 * quiet, to allow for Alice hearing it connect a little after it heard her.
 */
const lurkMarginMs = 2_000

// A 1x1 PNG: shared, it is both a file offer and an image in the transcript.
const pixelPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
)

const pixelAltText = 'pixel.png'

const saidBeforeAnnouncing = 'said while the lurker was hiding'

const saidAfterAnnouncing = 'said once the lurker was listed'

/**
 * How long after connecting the newcomer announces itself: an honest client
 * that is a little slow, well inside `lateAnnouncementWindow`.
 */
const honestAnnouncementDelayMs = 2_000

const saidBeforeItConnected = 'said before the newcomer connected'

const firstSaidWhileUnlisted = 'first thing said before it was listed'

const secondSaidWhileUnlisted = 'second thing said before it was listed'

const saidOnceListed = 'said once the newcomer was listed'

const verifiedPeerLabel =
  'This person has proven they hold the key behind the fingerprint shown. Names are not unique, so compare the fingerprint to be sure who this is.'

test.describe('A peer the room does not list', () => {
  test.describe.configure({ timeout: 90_000 })

  let contexts: BrowserContext[] = []
  let lurker: HostilePeerSession | undefined

  test.afterEach(async () => {
    await Promise.all([
      ...contexts.map(context => context.close()),
      lurker?.close(),
    ])

    contexts = []
    lurker = undefined
  })

  const openClient = async (browser: Browser): Promise<Page> => {
    const context = await browser.newContext({
      permissions: ['microphone', 'camera'],
    })

    contexts.push(context)

    return context.newPage()
  }

  const joinPublicRoom = async (page: Page, roomId?: string) => {
    if (roomId) {
      await page.goto(`/public/${roomId}`)
    } else {
      await page.goto('/')
      await page.getByRole('button', { name: /join public room/i }).click()
      await page.waitForURL(/\/public\/.+/)
    }

    return new URL(page.url()).pathname.split('/').pop() ?? ''
  }

  test('is sent no call, chat or files until it announces itself', async ({
    browser,
  }) => {
    const alice = await openClient(browser)
    const bob = await openClient(browser)
    const roomId = await joinPublicRoom(alice)

    await joinPublicRoom(bob, roomId)

    // Alice and Bob have listed each other, so what Bob receives below is
    // what a listed peer is sent.
    for (const page of [alice, bob]) {
      await expect(
        page.locator(`[aria-label="${verifiedPeerLabel}"]`).first()
      ).toBeVisible({ timeout: connectionTimeout })
    }

    const hidden = await joinAsHostilePeer(browser, roomId)

    lurker = hidden

    await expect
      .poll(() => hidden.getPeerCount(), { timeout: connectionTimeout })
      .toBe(2)

    const connectedAt = Date.now()

    // Alice talks, shares an image, and starts a call with her camera on.
    await sendMessage(alice, saidBeforeAnnouncing)
    await alice.locator('#file-upload').setInputFiles({
      name: pixelAltText,
      mimeType: 'image/png',
      buffer: pixelPng,
    })
    await expect(alice.getByTestId('FolderIcon')).toBeVisible()
    await alice.getByRole('button', { name: 'call' }).click()
    await alice.getByRole('button', { name: 'toggle camera' }).click()

    // Bob, who is listed, gets all of it...
    await expect(bob.getByText(saidBeforeAnnouncing)).toBeVisible({
      timeout: connectionTimeout,
    })
    await expect(bob.getByAltText(pixelAltText)).toBeVisible({
      timeout: connectionTimeout,
    })
    await expect(
      bob.getByRole('button', { name: /download files being offered by/i })
    ).toBeVisible({ timeout: connectionTimeout })
    await expect(bob.getByLabel('Their microphone volume')).toBeVisible({
      timeout: connectionTimeout,
    })
    await expect
      .poll(() => bob.locator('video').count(), { timeout: connectionTimeout })
      .toBeGreaterThan(0)

    // ...and the lurker, connected to Alice all along, none of it.
    await alice.waitForTimeout(withholdingSettleMs)

    expect(await hidden.getReceivedRoomContent()).toEqual({
      messages: [],
      transcripts: [],
      chatInOrder: [],
      streamTypes: [],
      mediaStateChanges: [],
    })
    expect(await hidden.getOfferedFiles()).toEqual([])
    expect(await hidden.getInlineMediaFiles()).toEqual([])

    // It stays quiet past the time an honest peer's announcement can take
    // (`lateAnnouncementWindow`), so it is lurking: nothing said while it hid
    // is handed over live. This public room hands it the history any
    // newcomer gets, and that is all.
    await alice.waitForTimeout(
      Math.max(
        0,
        lateAnnouncementWindow + lurkMarginMs - (Date.now() - connectedAt)
      )
    )

    // Announcing itself is what any real client does on connecting, and then
    // it is greeted like any newcomer: the history, the file, the call.
    const { peerName } = await hidden.announceSelf()

    await expect(
      alice.getByRole('listitem').filter({ hasText: peerName })
    ).toBeVisible({ timeout: connectionTimeout })

    await expect
      .poll(async () => (await hidden.getReceivedRoomContent()).transcripts, {
        timeout: connectionTimeout,
      })
      .toContainEqual([saidBeforeAnnouncing])
    await expect
      .poll(() => hidden.getOfferedFiles(), { timeout: connectionTimeout })
      .toHaveLength(1)
    await expect
      .poll(async () => (await hidden.getReceivedRoomContent()).streamTypes, {
        timeout: connectionTimeout,
      })
      .toEqual(
        expect.arrayContaining([StreamType.MICROPHONE, StreamType.WEBCAM])
      )

    await sendMessage(alice, saidAfterAnnouncing)
    await alice.getByRole('button', { name: 'toggle camera' }).click()

    await expect
      .poll(async () => (await hidden.getReceivedRoomContent()).messages, {
        timeout: connectionTimeout,
      })
      .toEqual([saidAfterAnnouncing])
    await expect
      .poll(
        async () => (await hidden.getReceivedRoomContent()).mediaStateChanges,
        { timeout: connectionTimeout }
      )
      .toEqual([
        `${PeerAction.VIDEO_CHANGE}:${JSON.stringify(VideoState.STOPPED)}`,
      ])
  })

  test('is handed what was said before it was listed when it announces itself in time', async ({
    browser,
  }) => {
    const alice = await openClient(browser)
    const roomId = await joinPublicRoom(alice)

    // Part of the history any newcomer to this public room is handed.
    await sendMessage(alice, saidBeforeItConnected)

    const newcomer = await joinAsHostilePeer(browser, roomId)

    lurker = newcomer

    // Alice greets every peer that connects with her announcement, so once it
    // has heard hers she knows it is there, and keeps what she says for it.
    await expect
      .poll(async () => (await newcomer.getOverheardIdentities()).length, {
        timeout: connectionTimeout,
      })
      .toBeGreaterThan(0)

    const connectedAt = Date.now()

    await sendMessage(alice, firstSaidWhileUnlisted)
    await sendMessage(alice, secondSaidWhileUnlisted)

    await alice.waitForTimeout(
      Math.max(0, honestAnnouncementDelayMs - (Date.now() - connectedAt))
    )

    // Not listed yet, so nothing has been sent to it.
    expect((await newcomer.getReceivedRoomContent()).chatInOrder).toEqual([])
    // Timed from when it heard Alice, a moment after she heard it connect:
    // half the window leaves room for that gap.
    expect(Date.now() - connectedAt).toBeLessThan(lateAnnouncementWindow / 2)

    const { peerName } = await newcomer.announceSelf()

    await expect(
      alice.getByRole('listitem').filter({ hasText: peerName })
    ).toBeVisible({ timeout: connectionTimeout })

    await sendMessage(alice, saidOnceListed)

    // The history first, then what was kept for it while it was unlisted, in
    // the order it was said, then what was said once it was listed: each live
    // message exactly once.
    const expectedChat = [
      `transcript:${JSON.stringify([
        saidBeforeItConnected,
        firstSaidWhileUnlisted,
        secondSaidWhileUnlisted,
      ])}`,
      `message:${firstSaidWhileUnlisted}`,
      `message:${secondSaidWhileUnlisted}`,
      `message:${saidOnceListed}`,
    ]

    await expect
      .poll(async () => (await newcomer.getReceivedRoomContent()).chatInOrder, {
        timeout: connectionTimeout,
      })
      .toEqual(expectedChat)

    // Nothing arrives a second time later on.
    await alice.waitForTimeout(withholdingSettleMs)

    expect((await newcomer.getReceivedRoomContent()).chatInOrder).toEqual(
      expectedChat
    )
  })
})
