# `src/core`

Chitchatter's application logic, with no presentation layer attached.

Everything in here must run unchanged in a browser, in Node, and in a terminal.
That is what makes a TUI (or any other non-web front end) possible without
re-implementing the chat protocol.

## The boundary rule

Nothing under `src/core` may:

- import `react`, `react-*`, `@mui/*` or `@emotion/*`
- import from `components/`, `contexts/`, `pages/`, `hooks/`, `services/` or
  `adapters/`
- import a browser-only package (`localforage`, `file-saver`, `streamsaver`,
  `secure-file-transfer`)
- touch `window`, `document`, `navigator`, `localStorage`, `sessionStorage`,
  `alert`, `Notification` or `AudioContext`
- read `import.meta.env` — build-time configuration is passed _in_, not read

The first four are enforced by `no-restricted-imports` / `no-restricted-globals`
in the `src/core/**/*.ts` override in `.eslintrc.json`, and `npm run lint` runs
with `--max-warnings=0`.

Lint cannot see through a transitive import that itself reaches for the DOM, so
the real backstop is the `core` Vitest project: it runs with
`environment: 'node'` and no `setupFiles`, so anything that needs a DOM fails
there. Run it alone with `npx vitest run --project core`.

## How platform capabilities get in

Through injected adapters (`src/core/adapters/types.ts`): notifications, sound,
storage, file transfer, clock, ids and logging. The web implementations live in
`src/adapters/web/`; `src/core/adapters/noop.ts` provides inert versions for
tests and headless consumers.

Of those, `fileTransfer`, `clock`, `ids` and `logger` are the ones the core
actually calls. `notifier`, `sound` and `storage` are declared and implemented
but unused from here: the web app decides what to announce in
`useChatRoomNotifications`, from the room's events, because wording an alert is
presentation. They are the slot a host without such a layer would use — not a
path the core takes.

`src/core/transport/TrysteroTransport.ts` is the one deliberate exception — it
owns the WebRTC/Trystero stack, so it is _not_ exported from `src/core/index.ts`.
Import it explicitly when you want it, and use `InMemoryTransport` in tests.

## What is intentionally _not_ here

Audio, video and screen share. They are inherently web-only and stay in
`src/components/Room/useRoom{Audio,Video,ScreenShare}.ts`. The core knows that a
peer's media is playing or stopped (`AudioState`, `VideoState`,
`ScreenShareState` on `Peer`) but never touches a `MediaStream`.

Web-only types that would otherwise leak DOM objects into the domain model live
in `src/models/media.ts`.

## How the web app consumes it

The React side owns three things the core does not: when rooms are created, how
long they live, and how components read their state.

### One transport, many rooms

`src/components/Room/useRoom.ts` creates a `TrysteroTransport` for the group
room and parks it on `ShellContext.transportRef`. A direct-message room does
**not** join the room a second time — it reuses that same transport under a
different action namespace (`ActionNamespace.GROUP = 'g'` vs
`DIRECT_MESSAGE = 'dm'` in `transport/types.ts`). One underlying WebRTC room
therefore carries group chat plus every DM.

It shares the group room's `FileTransferService` the same way, taken from the
`RoomFileTransferContext` that `Shell` provides around the peer list, so one
WebTorrent client seeds for every room and the group room's `rescindAll` on
leave ends all of it. That is safe only because no room's eviction stops a
torrent another room stands behind: see `ChatRoom.stopSeedingEvictedMedia`.

The consequence is the single sharpest edge in this design: **every room on a
transport shares that transport's actions, and every direct-message room shares
the `dm` namespace with every other one.** A DM room's receivers are called for
traffic from peers it has nothing to do with, so each one has to recognise its
own correspondent — which is what `ChatRoom.isFromRoomPeer` is for. A new
`dm.*` receiver that forgets to apply it will put one conversation's messages,
metadata, typing status or file offers into another's.

This is the normal case, not an edge case: `PeerListItem` renders its peer
dialog with MUI's `keepMounted`, so in any room with two or more peers every
peer already has a live DM `ChatRoom` attached to those shared actions.

### Lifetime

`ChatRoomRegistry` (`chat/ChatRoomRegistry.ts`) holds the open rooms: one group
room plus a DM room per peer. Rooms are registered there rather than owned by
the components that render them, because a DM conversation has to survive the
dialog closing and reopening with its transcript intact. Only the group room is
published to the shell (`registerGroupRoom`, together with its `FileTransferService`); when it unmounts it clears the
registry's DM rooms, leaves, and drops the transport.

The registry also forwards the group room's `PEER_JOIN` and `PEER_LEAVE` to the
DM room for that peer, because the transport has one join and one leave slot per
`PeerHookType` and the group room holds both. **Both directions have to be
forwarded.** A room that is told a peer left remembers it, so that metadata
still in flight cannot resurrect a peer that has gone — and only a join lifts
that, so forwarding the departure alone leaves a conversation that can never
take its correspondent back.

Because that forwarding makes DM rooms emit membership events too, the web app
only announces them for the group room: `useChatRoomNotifications` takes an
`isDirectMessageRoom` flag and subscribes to `PEER_JOIN`, `PEER_LEAVE` and
`PEER_RENAME` only when it is false. Otherwise one departure raises a snackbar
per open conversation, which — see `keepMounted` above — is per peer in the
room.

### Reading state

Components do not hold copies of core state. `useChatRoomSnapshot`
(`src/hooks/useChatRoomSnapshot.ts`) subscribes to a room's events through
`useSyncExternalStore`, and `src/hooks/useChatRoomState.ts` wraps it as
`useChatRoomPeers`, `useChatRoomMessageLog`, `useChatRoomFileOffers`,
`useChatRoomSelfFileOffer`, `useChatRoomIsMessageSending` and
`useChatRoomConnectionTypes`. Each takes the slice of the room it reads
(`ChatRoomPeerSource` and friends) rather than a whole `ChatRoom`, so a
component can declare what it needs and a test stub is checked against the real
members.

This extends to state the host might be tempted to keep itself. The
stop-sharing control is a view of `getSelfFileOfferMagnetUri` through
`useChatRoomSelfFileOffer`, not a `useState` the handlers write: the room
refuses an offer outright once it has been left, and clears its own before a
rescind can fail, so a second copy of the answer can only disagree with it.

`useSyncExternalStore` requires `getSnapshot` to return an identical reference
until the data actually changes, which is why `ChatRoom` caches its snapshots
instead of building a fresh array per read. **A `get*` method that returns a new
object every call will spin the renderer**, so any new snapshot accessor must
cache the same way, and a mutation that changes nothing must not emit its event.

One corollary worth knowing: `ShellContext.peerList` is a snapshot of the
**group** room only. Per-room state — a DM's roster, its typing status — has to
be read from that room via these hooks, not from the shell.

### Errors

A room does not throw out of the operations nothing can be done about — a failed
broadcast, a rescind that cannot be announced, a teardown that half-succeeds.
It reports them on `ChatRoomEvent.ERROR` and carries on, so a host decides
whether that is a snackbar, a log line or nothing at all. The payload's
`context` is a `ChatRoomErrorContext`, not a string, so a host can switch on
which operation failed. Nothing in the web app subscribes to it today; the
adapter's logger is the only consumer.

### Input from peers

Every message, inline-media message, file offer and transcript a room receives
arrives as `unknown` and is narrowed by `chat/messageValidation.ts` before
anything else sees it. A parser builds a new object from the fields it checked,
so nothing rides along, and a frame that fails is dropped with a warning rather
than thrown on. A new action that carries chat content belongs behind one of
these parsers, not behind a type annotation on its handler.

What that gives you, and what it does not:

- **Shape, then signature.** A parser checks shape only. Truth comes from the
  signature every text and inline-media message carries
  (`chat/messageSignature.ts`): its author signs the room, the namespace, the
  id, the author id, the time and the content with the identity key the author
  id is derived from. A live message is checked against the key of the peer
  that sent it and attributed to that peer; a transcript entry is checked
  against the key, among the `authorKeys` the transcript carries, that derives
  the entry's `authorId`. Anything that fails is dropped before it reaches the
  log, and failed history is counted (`getRejectedHistoryCount`) so a host can
  say so. A new kind of chat content must be signed the same way, with its own
  `SignedContentKind`. What a signature does not prove is that the author is
  anyone in particular: a key pair is free to make, so a relayed entry is
  shown under its author's generated name, never as verified, and the history
  a newcomer sees is still the one peer's selection of what was said.
- **A magnet URI is not a magnet.** The string reaches WebTorrent's `add`, which
  also fetches `http(s)` URLs and follows `ws`/`xs` sources, so
  `chat/magnetUri.ts` admits only the shape a client of this app writes.
  Anything that downloads a peer-supplied identifier needs the same check.
- **A file key is the only secret a file has.** Each offer and inline-media
  message carries a random `fileKey` (`generateFileKey` in `chat/fileOffers.ts`)
  that decrypts its torrent. Unlike the magnet URI, which the tracker and swarm
  see, the key only crosses the room's peer connections, so never log it, put it
  in a notification or send it anywhere else. A payload without a well-formed
  key (`isFileKey`) is dropped: it could never be decrypted.
- **The identity private key never leaves WebCrypto.** It is generated
  non-extractable (`EncryptionService.generateKeyPair`) and persisted as the
  `CryptoKey` it is, which IndexedDB stores by structured clone without making
  it exportable, so a script in the page can sign with it while the page is open
  but cannot copy it out. Nothing may turn it into a string:
  `stringifyCryptoKey` refuses private keys, `SerializationService` refuses to
  persist an extractable one, and an exported profile holds preferences only.
  Settings saved by earlier versions hold the key as a PKCS#8 string;
  `SettingsManager.load` imports it non-extractable and writes the settings back
  without it. This does not protect against someone who can read the browser
  profile from disk, which is an accepted limit.
- **A room password must stay slow to test.** The private room secret encrypts
  the signalling offers that public trackers relay to anybody who announces the
  room's swarm, so those offers are an offline password oracle for anyone who
  knows the room name. `EncryptionService.encodePassword` therefore stretches
  the password with PBKDF2-SHA256 (`roomSecretKdfIterations`) and produces a
  versioned `v2.` secret. Never hand the transport anything unstretched, and
  never lower the work factor: both reopen cheap offline guessing, and changing
  the derivation splits old and new clients. Room links from before the work
  factor carry the legacy (v1) digest, which `resolveRoomLinkSecret` upgrades.

An entry in the transcript is a claim about a torrent, not proof this client has
anything to do with it, so it can never be what ends a seed on its own: see
`ChatRoom.stopSeedingEvictedMedia`. Every room on a host shares one file
transfer while each sees only its own transcript and offers, so eviction never
stops a torrent this client started unless the evicting room sent it as inline
media itself, and a direct-message room stops nothing else (leaving the group
room ends all seeding). The adapter's inline-media record is counted per room
(`trackInlineMedia` / `untrackInlineMedia`), so one room letting go of a magnet
does not erase it while another still shows it.

## Running it headless

```sh
npx vitest run --project core   # the whole protocol, in Node, with no DOM
npm run spike:tui -- <room-id>  # a terminal client built on this core
```

The Vitest `core` project is the authoritative proof: it runs several
`ChatRoom`s against each other over `InMemoryTransport` with
`environment: 'node'` and no setup files. `scripts/tui-spike.ts` is a
demonstration rather than a test, and its header documents exactly how far it
currently gets.

### Testing `ChatRoom`

`ChatRoom`'s tests are split by feature area into `chat/ChatRoom.<area>.test.ts`
(`messaging`, `identity`, `authorVerification`, `transcript`, `inlineMedia`,
`untrustedInput`, `fileOffers`, `directMessages`, `leave`). Keep it that way:

- Add a test to the file for its area. When a feature fits none of them, start
  a new `ChatRoom.<area>.test.ts` rather than a catch-all file.
- Shared setup — client and raw-peer factories, magnet helpers, `waitFor`,
  `joinAll` and the like — lives in `chat/ChatRoom.testHarness.ts`. Add a new
  helper there once a second file needs it, instead of copying it between
  test files.
- Every file that uses the harness calls `setUpTestIdentities()` at its top
  level and wraps its tests in `describe('ChatRoom', …)`, so full test names
  stay stable.

## Map

| Area                  | Entry point                   |
| --------------------- | ----------------------------- |
| The chat client       | `chat/ChatRoom.ts`            |
| Event catalog         | `chat/events.ts`              |
| Wire payloads         | `chat/protocol.ts`            |
| Peer identity         | `chat/identity.ts`            |
| Transcript policy     | `chat/transcript.ts`          |
| Input from peers      | `chat/messageValidation.ts`   |
| Magnet URI check      | `chat/magnetUri.ts`           |
| Peer-list reducers    | `chat/peers.ts`               |
| File offers           | `chat/fileOffers.ts`          |
| Open-room bookkeeping | `chat/ChatRoomRegistry.ts`    |
| Transport contract    | `transport/types.ts`          |
| Platform adapters     | `adapters/types.ts`           |
| Settings              | `settings/SettingsManager.ts` |
| Name resolution       | `names/peerNames.ts`          |
