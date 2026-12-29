import { PeerConnection } from 'node-datachannel'
import {
  RTCPeerConnection as PolyfillPeerConnection,
  RTCSessionDescription,
} from 'node-datachannel/polyfill'

/**
 * The polyfill, minus the members replaced below. Its own types for them are
 * narrower than the WebRTC spec's (a description that is never `null`, a
 * required argument), so a subclass could not correct them otherwise.
 */
const BasePeerConnection: new (
  config: RTCConfiguration & { peerConnection: PeerConnection }
) => Omit<
  PolyfillPeerConnection,
  'localDescription' | 'remoteDescription' | 'setLocalDescription'
> = PolyfillPeerConnection

/**
 * libdatachannel takes ICE servers as URLs with any credentials inline, and
 * percent-decodes those credentials.
 */
const getNativeIceServers = ({ iceServers = [] }: RTCConfiguration): string[] =>
  iceServers.flatMap(({ urls, username, credential }) =>
    [urls].flat().map(url => {
      if (!username || !credential) return url

      const schemeEnd = url.indexOf(':') + 1
      const auth = [username, credential].map(encodeURIComponent).join(':')

      return `${url.slice(0, schemeEnd)}${auth}@${url.slice(schemeEnd)}`
    })
  )

const toSessionDescription = (
  description: ReturnType<PeerConnection['localDescription']>
): RTCSessionDescription | null =>
  // libdatachannel gives a description that is not set yet no usable type.
  description?.sdp && description.type !== 'unspec'
    ? new RTCSessionDescription({
        type: description.type,
        sdp: description.sdp,
      })
    : null

/**
 * An `RTCPeerConnection` for Node that negotiates the way Trystero expects.
 *
 * `node-datachannel`'s own polyfill departs from the WebRTC spec in three ways
 * that together keep Trystero from ever announcing an offer, so two Node peers
 * never find each other:
 *
 * - It negotiates by itself. `createDataChannel()` moves the connection
 *   straight to `have-local-offer`, and Trystero only makes an offer from
 *   `stable`.
 * - `localDescription` and `remoteDescription` are empty objects rather than
 *   `null` before they are set, so Trystero takes them to be set already.
 * - `setLocalDescription()` ignores a call with no argument, which is how
 *   Trystero makes both its offers and its answers.
 */
export class NodePeerConnection extends BasePeerConnection {
  #native: PeerConnection

  constructor(config: RTCConfiguration = {}) {
    const native = new PeerConnection('chitchatter', {
      iceServers: getNativeIceServers(config),
      iceTransportPolicy: config.iceTransportPolicy ?? 'all',
      disableAutoNegotiation: true,
    })

    super({ ...config, peerConnection: native })

    this.#native = native
  }

  get localDescription(): RTCSessionDescription | null {
    return toSessionDescription(this.#native.localDescription())
  }

  get remoteDescription(): RTCSessionDescription | null {
    return toSessionDescription(this.#native.remoteDescription())
  }

  async setLocalDescription(
    description?: RTCLocalSessionDescriptionInit
  ): Promise<void> {
    const implicitType =
      this.signalingState === 'have-remote-offer' ? 'answer' : 'offer'

    this.#native.setLocalDescription(description?.type ?? implicitType)
  }
}
