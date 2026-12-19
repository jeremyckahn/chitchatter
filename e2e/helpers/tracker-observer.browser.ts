/**
 * Browser-side helper that looks at the local tracker the way an outsider can:
 * with no part in any room, it asks the tracker how many peers are in a swarm.
 *
 * Like `hostile-peer.browser.ts`, this file is NOT run by Playwright's Node
 * process. Vite serves it to a page on the app's own origin, so it gets the
 * app's real tracker configuration and room secret derivation.
 *
 * Keep it free of Node and Playwright imports.
 */
import { trackerUrls } from 'config/trackerUrls'
import { encryption } from 'core/crypto/Encryption'
import { isRecord } from 'core/lib/type-guards'

// Mirrors what `Room` builds for the app. If it drifts, every swarm looks
// empty, which the tests catch by also counting a swarm that must have peers.
const appId = `${encodeURI(window.location.origin)}_${process.env['VITE_NAME']}`

const scrapeTimeout = 10_000

/**
 * Trystero's `hashTopic`: unpadded base64url of SHA-256. Rebuilt here rather
 * than imported, because importing `@trystero-p2p/core` from this page makes
 * Vite optimize a new dependency and reload the page under the test.
 */
const hashTopic = async (topic: string): Promise<string> => {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(topic)
  )

  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/**
 * The info hash Trystero's torrent strategy announces a room under: the first
 * 20 characters of the hash of the hash of `["Trystero", appId, roomId]`. It
 * is derived from public values only, which is what lets an outsider compute
 * it for any room ID it knows.
 */
const getInfoHash = async (transportRoomId: string): Promise<string> => {
  const rootTopic = await hashTopic(
    JSON.stringify(['Trystero', appId, transportRoomId])
  )

  return (await hashTopic(rootTopic)).slice(0, 20)
}

const getTrackerUrl = (): string => {
  const [trackerUrl] = trackerUrls ?? []

  if (trackerUrl === undefined) {
    throw new Error('The E2E app has no tracker URL configured')
  }

  return trackerUrl
}

/** Reads the peer count out of a tracker's reply to a scrape. */
const getScrapedPeerCount = (reply: unknown): number | undefined => {
  if (!isRecord(reply) || reply['action'] !== 'scrape') return undefined

  const { files } = reply

  if (!isRecord(files)) return undefined

  const [stats] = Object.values(files)

  if (!isRecord(stats)) return undefined

  const { complete, incomplete } = stats

  return typeof complete === 'number' && typeof incomplete === 'number'
    ? complete + incomplete
    : undefined
}

/**
 * How many peers the tracker reports in the swarm Trystero would join for
 * `transportRoomId`. A scrape does not join the swarm, so the count does not
 * include the observer.
 */
export const countSwarmPeers = async (
  transportRoomId: string
): Promise<number> => {
  const infoHash = await getInfoHash(transportRoomId)
  const socket = new WebSocket(getTrackerUrl())

  try {
    return await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('The tracker did not answer the scrape')),
        scrapeTimeout
      )

      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({ action: 'scrape', info_hash: infoHash }))
      })

      socket.addEventListener('message', ({ data }: MessageEvent<unknown>) => {
        if (typeof data !== 'string') return

        const count = getScrapedPeerCount(JSON.parse(data))

        if (count === undefined) return

        clearTimeout(timer)
        resolve(count)
      })

      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('Could not reach the tracker'))
      })
    })
  } finally {
    socket.close()
  }
}

/**
 * The room ID the app announces private room `roomId` under when joined with
 * `password`, derived exactly as the app derives it.
 */
export const getPrivateTransportRoomId = async (
  roomId: string,
  password: string
): Promise<string> => {
  const secret = await encryption.encodePassword(roomId, password)
  const { transportRoomId } = await encryption.derivePrivateRoomCredentials(
    roomId,
    secret
  )

  return transportRoomId
}
