/**
 * What the core will let through as a magnet URI that came from a peer.
 *
 * The string goes straight to WebTorrent's `add`, which accepts far more than a
 * magnet: an `http(s)` URL is fetched as a .torrent file, a bare info hash is
 * looked up, and a magnet's `ws`, `xs` and `as` parameters name servers it will
 * request from. A host that downloads inline media as it renders it would send
 * a request to wherever a peer pointed it. So this is an allowlist of the shape
 * WebTorrent itself writes for a torrent a client offers — one info hash, an
 * optional display name, and trackers — and anything else is not treated as a
 * magnet at all.
 */

/** The parameters a magnet URI written by a client of this app can carry. */
enum MagnetParam {
  EXACT_TOPIC = 'xt',
  DISPLAY_NAME = 'dn',
  TRACKER = 'tr',
}

const magnetPrefix = 'magnet:?'

/**
 * Generous: a name is at most a file name, and each tracker is a short URL, so
 * a real magnet is a small fraction of this.
 */
export const magnetUriMaxLength = 4096

const maxTrackers = 32

const bitTorrentInfoHashTopic = /^urn:btih:([0-9a-f]{40}|[a-z2-7]{32})$/i

const base32Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

const base32ToHex = (value: string): string => {
  let bits = 0
  let bitCount = 0
  let hex = ''

  for (const ch of value.toUpperCase()) {
    const idx = base32Alphabet.indexOf(ch)

    bits = (bits << 5) | idx
    bitCount += 5

    while (bitCount >= 8) {
      bitCount -= 8
      hex += ((bits >> bitCount) & 0xff).toString(16).padStart(2, '0')
    }
  }

  return hex
}

/**
 * Extracts the canonical 40-character lowercase hex v1 BitTorrent infohash
 * from a magnet URI, converting 32-character base32 hashes to hex.
 * Returns `null` if the string carries no valid `urn:btih:` topic or carries
 * conflicting `urn:btih:` hashes.
 */
export const getMagnetInfoHash = (magnetURI: string): string | null => {
  if (!magnetURI.startsWith(magnetPrefix)) return null

  let infoHash: string | null = null

  for (const param of magnetURI.slice(magnetPrefix.length).split('&')) {
    const separator = param.indexOf('=')

    if (separator === -1) continue

    if (param.slice(0, separator) !== MagnetParam.EXACT_TOPIC) continue

    const match = bitTorrentInfoHashTopic.exec(param.slice(separator + 1))

    if (!match) continue

    const [, rawHash] = match

    if (rawHash === undefined) continue

    const next =
      rawHash.length === 32 ? base32ToHex(rawHash) : rawHash.toLowerCase()

    if (infoHash !== null && infoHash !== next) return null

    infoHash = next
  }

  return infoHash
}

/**
 * Canonical bookkeeping key for a magnet URI. Magnet URIs that refer to the
 * same v1 torrent (regardless of infohash case, base32 vs hex encoding, or
 * parameter order/extras) map to the same key. Non-btih strings fall back to
 * themselves unchanged.
 */
export const getMagnetKey = (magnetURI: string): string => {
  const infoHash = getMagnetInfoHash(magnetURI)

  return infoHash ? `btih:${infoHash}` : magnetURI
}

/** Whether two magnet URIs refer to the same torrent. */
export const isSameMagnetUri = (a: string, b: string): boolean =>
  getMagnetKey(a) === getMagnetKey(b)

/** The BEP 52 multihash of a hybrid torrent: `1220` is sha2-256, 32 bytes. */
const bitTorrentV2InfoHashTopic = /^urn:btmh:1220[0-9a-f]{64}$/i

/**
 * The trackers a magnet written by this app carries. A host that configures
 * trackers writes `ws:`/`wss:` ones, the only kind a browser can speak to. One
 * that does not gets `create-torrent`'s default announce list, which has five
 * `udp:` trackers beside two `wss:` ones, so a magnet for every image shared
 * on such a host names them. Refusing `udp:` would refuse all of those.
 *
 * `udp:` is inert in a browser: `bittorrent-tracker` leaves its UDP client out
 * of the browser build. `http(s):` is not allowed: nothing this app writes
 * carries it, and an HTTP tracker is a request to a host the sender chose.
 */
const trackerProtocols = ['ws:', 'wss:', 'udp:']

const decode = (value: string): string | null => {
  try {
    return decodeURIComponent(value)
  } catch {
    return null
  }
}

const isTrackerUrl = (encoded: string) => {
  const decoded = decode(encoded)

  if (decoded === null) return false

  try {
    return trackerProtocols.includes(new URL(decoded).protocol)
  } catch {
    return false
  }
}

/**
 * Whether `value` is a magnet URI this client should hand to its file
 * transfer. Everything it admits is a string, so the predicate is a plain
 * narrowing of `unknown`.
 */
export const isSafeMagnetUri = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  if (value.length > magnetUriMaxLength) return false
  if (!value.startsWith(magnetPrefix)) return false

  let infoHashes = 0
  let v2InfoHashes = 0
  let trackers = 0

  for (const param of value.slice(magnetPrefix.length).split('&')) {
    const separator = param.indexOf('=')

    // WebTorrent skips a parameter like this rather than failing on it; there
    // is no reason for a magnet to carry one, so neither do we.
    if (separator === -1) return false

    const key = param.slice(0, separator)
    const parameterValue = param.slice(separator + 1)

    switch (key) {
      case MagnetParam.EXACT_TOPIC:
        if (bitTorrentInfoHashTopic.test(parameterValue)) infoHashes++
        else if (bitTorrentV2InfoHashTopic.test(parameterValue)) v2InfoHashes++
        else return false

        break

      case MagnetParam.DISPLAY_NAME:
        // WebTorrent decodes the name itself and throws on a malformed one.
        if (decode(parameterValue) === null) return false

        break

      case MagnetParam.TRACKER:
        if (++trackers > maxTrackers || !isTrackerUrl(parameterValue)) {
          return false
        }

        break

      default:
        return false
    }
  }

  return infoHashes === 1 && v2InfoHashes <= 1
}
