import { Browser, BrowserContext, JSHandle } from '@playwright/test'

import type { FileReference } from 'core/models/chat'

import type {
  downloadAsFreshClient as downloadAsFreshClientInBrowser,
  ForgedStreamMetadata,
  ForgedTranscriptEntry,
  HostilePeer,
  joinRoomAsHostilePeer,
  OverheardIdentity,
  OwnIdentity,
  ReceivedRoomContent,
} from './hostile-peer.browser'

export type {
  FileReference,
  ForgedStreamMetadata,
  ForgedTranscriptEntry,
  OverheardIdentity,
  OwnIdentity,
  ReceivedRoomContent,
}

type HostilePeerModule = {
  joinRoomAsHostilePeer: typeof joinRoomAsHostilePeer
  downloadAsFreshClient: typeof downloadAsFreshClientInBrowser
}

/**
 * Any same-origin page can import the app's source through Vite, so the hostile
 * peer runs on a blank one instead of booting a second copy of the app.
 */
const blankPagePath = '/e2e/helpers/hostile-peer.html'

const browserModulePath = '/e2e/helpers/hostile-peer.browser.ts'

const openBlankPage = async (context: BrowserContext) => {
  const page = await context.newPage()

  await page.goto(blankPagePath)

  return page
}

/**
 * A peer that is not running the Chitchatter UI, only its protocol.
 *
 * It exists to do what a modified client can: write a file offer for a magnet
 * URI that someone else offered, or hand a newcomer a transcript of its own
 * making. Everything is real: the browser, the WebRTC
 * connection, the tracker and the app's own transport.
 *
 * It does not announce itself until told to, and the room sends a peer it
 * does not list nothing but its own announcement. A test that needs it to see
 * what the room shares calls {@link HostilePeerSession.announceSelf} first.
 */
export interface HostilePeerSession {
  /** The file offers other peers have broadcast, with their keys. */
  getOfferedFiles: () => Promise<FileReference[]>
  /** The inline media other peers have posted, with their keys. */
  getInlineMediaFiles: () => Promise<FileReference[]>
  /** How many peers this one is currently connected to. */
  getPeerCount: () => Promise<number>
  /** The messages, transcripts and streams other peers have sent it. */
  getReceivedRoomContent: () => Promise<ReceivedRoomContent>
  /**
   * Announces itself under the user id its own key derives, so the room lists
   * it, as unverified since it never answers the challenge.
   */
  announceSelf: () => Promise<OwnIdentity>
  /** Offers `file` as this peer's own, replaying its magnet URI and key. */
  claim: (file: FileReference, isAllInlineMedia?: boolean) => Promise<void>
  /**
   * Answers as the room's history, to the peers here now and to any that join:
   * the transcript a newcomer to a public room is backfilled with. A peer
   * applies it only once it lists this one, so it waits on
   * {@link HostilePeerSession.announceSelf} or another announcement.
   *
   * The entries naming this peer's own key's user id as author are signed
   * with that key, as genuine history by it would be; the rest go as written.
   */
  serveTranscript: (entries: ForgedTranscriptEntry[]) => Promise<void>
  /** Withdraws this peer's file offer. */
  withdraw: () => Promise<void>
  /** The identities other peers have announced to this one. */
  getOverheardIdentities: () => Promise<OverheardIdentity[]>
  /**
   * Announces itself under another user's id with a key of its own, and
   * resolves with the identity that key really derives.
   */
  impersonate: (userId: string) => Promise<OwnIdentity>
  /** Re-announces an overheard identity verbatim, as its own. */
  replayIdentity: (userId: string) => Promise<void>
  /**
   * Sends a live message naming `authorId` as its author, signed with this
   * peer's own key as written by the user id that key derives.
   */
  sendMessage: (text: string, authorId: string) => Promise<void>
  /**
   * Plays a tone into every peer's browser, and every newcomer's, with
   * `metadata` attached to the stream. Resolves with the state of the audio
   * context making it, which is `running` when the tone is really audible.
   */
  playTone: (
    metadata: ForgedStreamMetadata,
    frequency?: number
  ) => Promise<AudioContextState>
  /** Leaves the room, as a peer that simply disconnects does. */
  leave: () => Promise<void>
  close: () => Promise<void>
}

export const joinAsHostilePeer = async (
  browser: Browser,
  roomId: string
): Promise<HostilePeerSession> => {
  const context = await browser.newContext()
  const page = await openBlankPage(context)

  const peer: JSHandle<HostilePeer> = await page.evaluateHandle(
    async ({ modulePath, room }) => {
      // The URL is only known at run time, which is the point: the module is
      // the app's source, served by Vite to this page.
      const module: HostilePeerModule = await import(
        /* @vite-ignore */ new URL(modulePath, window.location.href).href
      )

      return module.joinRoomAsHostilePeer(room)
    },
    { modulePath: browserModulePath, room: roomId }
  )

  return {
    getOfferedFiles: () => peer.evaluate(p => p.getOfferedFiles()),
    getInlineMediaFiles: () => peer.evaluate(p => p.getInlineMediaFiles()),
    getPeerCount: () => peer.evaluate(p => p.getPeerCount()),
    getReceivedRoomContent: () =>
      peer.evaluate(p => p.getReceivedRoomContent()),
    announceSelf: () => peer.evaluate(p => p.announceSelf()),
    claim: (file, isAllInlineMedia = false) =>
      peer.evaluate((p, [claimed, isInline]) => p.claim(claimed, isInline), [
        file,
        isAllInlineMedia,
      ] as const),
    serveTranscript: entries =>
      peer.evaluate((p, forged) => p.serveTranscript(forged), entries),
    withdraw: () => peer.evaluate(p => p.withdraw()),
    getOverheardIdentities: () =>
      peer.evaluate(p => p.getOverheardIdentities()),
    impersonate: userId =>
      peer.evaluate((p, claimed) => p.impersonate(claimed), userId),
    replayIdentity: userId =>
      peer.evaluate((p, replayed) => p.replayIdentity(replayed), userId),
    sendMessage: (text, authorId) =>
      peer.evaluate((p, [body, author]) => p.sendMessage(body, author), [
        text,
        authorId,
      ] as const),
    playTone: async (metadata, frequency = 1451) => {
      // A click is what lets the page's audio context start: without it the
      // tone would be silence, and a test of muting it would prove nothing.
      await page.mouse.click(1, 1)

      return peer.evaluate((p, [tagged, hz]) => p.playTone(tagged, hz), [
        metadata,
        frequency,
      ] as const)
    },
    leave: () => peer.evaluate(p => p.leave()),
    close: () => context.close(),
  }
}

/**
 * Downloads `file` as a client that was never in the room and returns its
 * decrypted text. Rejects if no seeder delivers it within `timeoutMs`, which is
 * what a destroyed torrent looks like from outside. The key comes from what a
 * peer in the room saw, since nothing outside the room can derive it.
 */
export const downloadFileAsLateJoiner = async (
  browser: Browser,
  file: FileReference,
  timeoutMs = 15_000
): Promise<string> => {
  const context = await browser.newContext()

  try {
    const page = await openBlankPage(context)

    const download = page.evaluate(
      async ([modulePath, wanted]) => {
        const module: HostilePeerModule = await import(
          /* @vite-ignore */ new URL(modulePath, window.location.href).href
        )

        return module.downloadAsFreshClient(wanted)
      },
      [browserModulePath, file] as const
    )

    let timer: ReturnType<typeof setTimeout> | undefined

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `The file was not delivered within ${timeoutMs}ms: no peer is seeding it`
            )
          ),
        timeoutMs
      )
    })

    try {
      return await Promise.race([download, timeout])
    } finally {
      clearTimeout(timer)
    }
  } finally {
    await context.close()
  }
}
