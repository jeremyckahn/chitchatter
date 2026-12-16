import { BrowserContext, expect, Page, test } from '@playwright/test'

import { joinAsHostilePeer } from '../helpers/hostile-peer'

/**
 * Inline media downloads by itself on every member's device, so a peer that
 * could post any file as inline media could make every member download as
 * much as it liked. The app's own sender keeps inline shares to 25 MB, but a
 * peer need not run the app: here a hostile one posts an inline entry naming
 * a 30 MB file that an honest member shared as a plain download, and a
 * newcomer's browser must refuse it from its torrent metadata, before
 * downloading its content.
 */

const connectionTimeout = 25_000

const megabyte = 1000 * 1000

/** Over the 25 MB inline limit, so the honest sender shares it as a download. */
const largeFileBytes = 30 * megabyte

const smallPhotoBytes = 1 * megabyte

const historyMarker = 'History from the hostile peer'

/**
 * Counts the bytes each page receives over WebRTC data channels, which is how
 * both the chat protocol and WebTorrent move data between browsers. The
 * network log cannot see it, so the counter is the only witness to whether a
 * download really happened.
 */
const countReceivedBytes = async (context: BrowserContext) => {
  await context.addInitScript(() => {
    // The counter is a property this script adds to the page's window, which
    // its type does not know about; nothing else on the page defines it.
    const counter = window as unknown as { bytesReceived: number }

    counter.bytesReceived = 0

    const sizeOf = (data: unknown) => {
      if (data instanceof ArrayBuffer) return data.byteLength
      if (ArrayBuffer.isView(data)) return data.byteLength
      if (data instanceof Blob) return data.size
      if (typeof data === 'string') return data.length

      return 0
    }

    // A channel can have several message listeners, so each event is
    // counted once however many of them see it.
    const counted = new WeakSet<Event>()

    const count = (event: Event) => {
      if (counted.has(event) || !(event instanceof MessageEvent)) return

      counted.add(event)
      counter.bytesReceived += sizeOf(event.data)
    }

    // Every byte a peer sends arrives as a message event on a data channel.
    // Hooking the channel's prototype sees each one without replacing any
    // constructor the page's WebRTC code relies on.
    const channelPrototype = RTCDataChannel.prototype
    const addEventListener = channelPrototype.addEventListener

    channelPrototype.addEventListener = function (
      this: RTCDataChannel,
      ...args: Parameters<RTCDataChannel['addEventListener']>
    ) {
      const [type] = args

      if (type === 'message') addEventListener.call(this, 'message', count)

      return addEventListener.apply(this, args)
    }

    const onmessage = Object.getOwnPropertyDescriptor(
      channelPrototype,
      'onmessage'
    )

    Object.defineProperty(channelPrototype, 'onmessage', {
      ...onmessage,
      set(this: RTCDataChannel, handler: RTCDataChannel['onmessage']) {
        addEventListener.call(this, 'message', count)
        onmessage?.set?.call(this, handler)
      },
    })
  })
}

const getReceivedBytes = (page: Page) =>
  page.evaluate(
    // Set by `countReceivedBytes`, which runs before any page script
    () => (window as unknown as { bytesReceived: number }).bytesReceived
  )

const pngOfSize = (name: string, size: number) => ({
  name,
  mimeType: 'image/png',
  buffer: Buffer.alloc(size),
})

test.describe('Inline media limits', () => {
  test.describe.configure({ timeout: 120_000 })

  let sharerContext: BrowserContext | undefined
  let newcomerContext: BrowserContext | undefined
  let attacker: Awaited<ReturnType<typeof joinAsHostilePeer>> | undefined

  test.afterEach(async () => {
    await Promise.all([
      sharerContext?.close(),
      newcomerContext?.close(),
      attacker?.close(),
    ])

    sharerContext = undefined
    newcomerContext = undefined
    attacker = undefined
  })

  test('a newcomer refuses inline media over the limit without downloading it', async ({
    browser,
  }) => {
    sharerContext = await browser.newContext()

    const sharer = await sharerContext.newPage()

    await sharer.goto('/')
    await sharer.getByRole('button', { name: /join public room/i }).click()
    await sharer.waitForURL(/\/public\/.+/)

    const roomUrl = sharer.url()
    const roomId = new URL(roomUrl).pathname.split('/').pop() ?? ''

    // The honest sender shares the large file as a download only, and says so.
    await sharer
      .locator('#file-upload')
      .setInputFiles(pngOfSize('poster.png', largeFileBytes))
    await expect(
      sharer.getByText(
        "This file is too large to show in the chat, so it's shared as a download instead."
      )
    ).toBeVisible({ timeout: connectionTimeout })

    attacker = await joinAsHostilePeer(browser, roomId)

    await expect
      .poll(() => attacker?.getPeerCount(), { timeout: connectionTimeout })
      .toBe(1)

    const own = await attacker.announceSelf()

    await expect
      .poll(async () => (await attacker?.getOfferedFiles())?.length ?? 0, {
        timeout: connectionTimeout,
      })
      .toBe(1)

    const [largeFile] = await attacker.getOfferedFiles()

    if (!largeFile) throw new Error('The large file was never offered')

    const now = Date.now()

    // Posts the large file into the history as inline media, which the
    // honest sender never would.
    await attacker.serveTranscript([
      {
        id: 'forged-text',
        authorId: own.userId,
        timeSent: now - 1_000,
        text: historyMarker,
      },
      {
        id: 'forged-media',
        authorId: own.userId,
        timeSent: now,
        magnetURI: largeFile.magnetURI,
        fileKey: largeFile.fileKey,
      },
    ])

    newcomerContext = await browser.newContext()
    await countReceivedBytes(newcomerContext)

    const newcomer = await newcomerContext.newPage()

    await newcomer.goto(roomUrl)

    await expect(newcomer.getByText(historyMarker)).toBeVisible({
      timeout: connectionTimeout,
    })
    await expect(newcomer.getByText('Media too large to show')).toBeVisible({
      timeout: connectionTimeout,
    })

    // An honest photo, posted live, still arrives in full. It is also what
    // shows that the byte counter sees downloads at all.
    await sharer
      .locator('#file-upload')
      .setInputFiles(pngOfSize('photo.png', smallPhotoBytes))
    await expect(
      newcomer.getByRole('button', { name: /photo\.png full size/i })
    ).toBeVisible({ timeout: connectionTimeout })

    const receivedBytes = await getReceivedBytes(newcomer)

    expect(receivedBytes).toBeGreaterThan(smallPhotoBytes)
    expect(receivedBytes).toBeLessThan(smallPhotoBytes + 5 * megabyte)
  })
})
