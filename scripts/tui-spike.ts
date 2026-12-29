/**
 * A terminal chat client for Chitchatter, in about 150 lines.
 *
 * This is a spike, not a product. Its job is to show that `src/core` is usable
 * outside a browser: it builds a real ChatRoom over the real TrysteroTransport
 * and runs the whole chat protocol without importing a line of React, MUI or
 * DOM code.
 *
 * Two of these in the same room exchange messages with each other and with a
 * browser tab. `scripts/tui-spike.test.ts` covers the former and
 * `e2e/tests/tui-spike.test.ts` the latter.
 *
 * The headlessness of the core itself is proven independently of this script
 * by the `core` Vitest project:
 * `npx vitest run --project core` runs the full protocol between several
 * clients over InMemoryTransport with `environment: 'node'` and no DOM.
 *
 * Run it with:
 *
 *   npm run spike:tui -- <room-id>
 *
 * then open http://localhost:3000/public/<room-id> in a browser (`npm run dev`)
 * and type in both. To chat with another instance of the web app, name it:
 *
 *   npm run spike:tui -- <room-id> --url https://chitchatter.im
 *
 * Point it at a local tracker with
 * CHITCHATTER_TRACKER_URL=ws://localhost:8000 to match `npm run dev`. Set
 * CHITCHATTER_STUN_URLS to choose the STUN servers, or to an empty string to
 * use none.
 */
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { parseArgs } from 'node:util'

// Trystero's torrent strategy expects a browser WebRTC stack. Node has none,
// so install one before anything imports Trystero. This is the whole extent of
// the platform gap for a terminal host; see NodePeerConnection for why it is
// not node-datachannel's polyfill as is.
import { NodePeerConnection } from './nodePeerConnection.ts'
import { getWebAppRoom } from './webAppUrl.ts'

Object.assign(globalThis, { RTCPeerConnection: NodePeerConnection })

const { ChatRoom } = await import('../src/core/chat/ChatRoom.ts')
const { ChatRoomEvent } = await import('../src/core/chat/events.ts')
const { deriveUserIdFromKey } = await import('../src/core/chat/identity.ts')
const { createPlatformAdapters } = await import('../src/core/adapters/noop.ts')
const { encryption } = await import('../src/core/crypto/Encryption.ts')
const { isInlineMedia } = await import('../src/core/models/chat.ts')
const { getDisplayUsername } = await import('../src/core/names/peerNames.ts')
const { TrysteroTransport } = await import(
  '../src/core/transport/TrysteroTransport.ts'
)

const exitWithUsage = (problem: string): never => {
  console.error(problem)
  console.error('Usage: npm run spike:tui -- <room-id> [--url <web-app-url>]')
  process.exit(1)
}

const parseArguments = () => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: { url: { type: 'string', default: 'http://localhost:3000' } },
    })
  } catch (error) {
    return exitWithUsage(error instanceof Error ? error.message : String(error))
  }
}

const {
  positionals: [roomId = exitWithUsage('A room ID is required.')],
  values: { url },
} = parseArguments()

const webAppRoom =
  getWebAppRoom(url, roomId) ??
  exitWithUsage(`"${url}" is not a URL such as https://chitchatter.im.`)

const customUsername = process.env['CHITCHATTER_USERNAME'] ?? 'Terminal'

// Only an instance built with a different appId needs the override.
const appId = process.env['CHITCHATTER_APP_ID'] ?? webAppRoom.appId

console.log(`Generating a keypair…`)

const { publicKey, privateKey } = await encryption.generateKeyPair()

// Peers ignore anyone whose id does not match the public key they announce, so
// this cannot be an arbitrary id. The web app does the same (see Init.tsx).
const userId = await deriveUserIdFromKey(encryption, publicKey)

// Mirrors src/config/trackerUrls.ts, which the core may not import because it
// reads import.meta.env.
const trackerUrl = process.env['CHITCHATTER_TRACKER_URL']

// Comma-separated. Unset means Trystero's default STUN servers. An empty string
// means none, which is enough to reach peers on the same network and spares
// them the wait for a STUN server that cannot be reached.
const stunUrls = process.env['CHITCHATTER_STUN_URLS']

const transport = new TrysteroTransport(
  {
    appId,
    // A public room's Trystero password is its room id, which is what gives
    // the room encryption a key either way. See useRoom's ChatRoom setup.
    password: roomId,
    relayConfig: {
      urls: trackerUrl ? [trackerUrl] : undefined,
      redundancy: 4,
    },
    rtcConfig:
      stunUrls === undefined
        ? undefined
        : {
            iceServers: stunUrls
              .split(',')
              .filter(Boolean)
              .map(urls => ({ urls })),
          },
  },
  roomId
)

const chatRoom = new ChatRoom({
  roomId,
  userId,
  customUsername,
  publicKey,
  privateKey,
  transport,
  // No notifications, no sound, no file transfer: a terminal has no business
  // with any of them, and the core does not care.
  adapters: createPlatformAdapters(
    { uuid: () => globalThis.crypto.randomUUID() },
    { logger: { warn: () => {}, error: console.error } }
  ),
})

const nameFor = (id: string) =>
  getDisplayUsername(id, {
    selfUserId: userId,
    selfCustomUsername: customUsername,
    peers: chatRoom.getPeers(),
  })

const log = (line: string) => {
  // Keep the prompt on the last line while messages scroll above it.
  stdout.write(`\r\x1b[K${line}\n> `)
}

chatRoom.on(ChatRoomEvent.MESSAGE_RECEIVED, ({ message }) => {
  log(
    isInlineMedia(message)
      ? `${nameFor(message.authorId)} shared media`
      : `${nameFor(message.authorId)}: ${message.text}`
  )
})

chatRoom.on(ChatRoomEvent.PEER_JOIN, () => {
  log('* someone joined')
})

chatRoom.on(ChatRoomEvent.PEER_LEAVE, ({ peer }) => {
  log(`* ${peer ? nameFor(peer.userId) : 'someone'} left`)
})

chatRoom.on(
  ChatRoomEvent.PEER_RENAME,
  ({ previousDisplayName, displayName }) => {
    log(`* ${previousDisplayName} is now ${displayName}`)
  }
)

chatRoom.on(ChatRoomEvent.TYPING_STATUS_CHANGE, ({ peerId, isTyping }) => {
  if (!isTyping) return

  const peer = chatRoom.getPeers().find(({ peerId: id }) => id === peerId)

  if (peer) log(`* ${nameFor(peer.userId)} is typing…`)
})

chatRoom.on(ChatRoomEvent.ERROR, ({ error, context }) => {
  log(`! ${context}: ${error.message}`)
})

await chatRoom.join()

console.log(`Joined "${roomId}" as ${nameFor(userId)}.`)
console.log(`Open ${webAppRoom.roomUrl} to chat from a browser.`)
console.log(`Type a message and press enter. Ctrl-C to leave.\n`)

const rl = createInterface({ input: stdin, output: stdout, prompt: '> ' })

const shutDown = async () => {
  rl.close()
  await chatRoom.leave()
  transport.leaveRoom()
  console.log('\nLeft the room.')
  process.exit(0)
}

process.on('SIGINT', () => {
  void shutDown()
})

rl.prompt()

for await (const line of rl) {
  const text = line.trim()

  if (text) await chatRoom.sendMessage(text)

  rl.prompt()
}

await shutDown()
