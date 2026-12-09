import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createPlatformAdapters } from 'core/adapters/noop'
import { ChatRoom } from 'core/chat/ChatRoom'
import { ChatRoomErrorContext, ChatRoomEvent } from 'core/chat/events'
import { PeerAction } from 'core/models/network'
import {
  isMessageReceived,
  PeerVerificationState,
  VideoState,
} from 'core/models/chat'
import {
  createInMemoryNetwork,
  InMemoryTransport,
} from 'core/transport/InMemoryTransport'
import { ActionNamespace, PeerHookType } from 'core/transport/types'
import { itemAt } from 'test-utils/itemAt'
import {
  setUpTestIdentities,
  keyPairs,
  userIds,
  roomId,
  createClient,
  waitFor,
  settle,
  joinAll,
  makeIds,
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  describe('messaging between two clients', () => {
    it('delivers a message to the other peer with a receipt time', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.sendMessage('hello bob')
      await settle()

      const received = bob.chatRoom.getMessageLog()

      expect(received).toHaveLength(1)
      expect(received[0]).toMatchObject({
        text: 'hello bob',
        authorId: userIds[0],
      })
      expect(isMessageReceived(itemAt(received, 0))).toBe(true)
    })

    it('emits MESSAGE_RECEIVED exactly once, alongside MESSAGE_LOG_CHANGE', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const onReceived = vi.fn()
      const onLogChange = vi.fn()

      bob.chatRoom.on(ChatRoomEvent.MESSAGE_RECEIVED, onReceived)
      bob.chatRoom.on(ChatRoomEvent.MESSAGE_LOG_CHANGE, onLogChange)

      await alice.chatRoom.sendMessage('hello')
      await settle()

      expect(onReceived).toHaveBeenCalledTimes(1)
      expect(itemAt(onReceived.mock.calls, 0)[0].peerId).toBe('peer-0')
      expect(onLogChange).toHaveBeenCalled()
    })

    it("records the sender's own message optimistically, then marks it delivered", async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const logStates: boolean[] = []

      alice.chatRoom.on(ChatRoomEvent.MESSAGE_LOG_CHANGE, ({ messageLog }) => {
        logStates.push(messageLog.every(isMessageReceived))
      })

      await alice.chatRoom.sendMessage('hi')

      // First the unsent message, then the same message stamped as delivered.
      expect(logStates).toEqual([false, true])
      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
    })

    it('does not echo a message back to its sender', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      await alice.chatRoom.sendMessage('hello')
      await settle()

      expect(alice.chatRoom.getMessageLog()).toHaveLength(1)
    })

    it('reports its sending state around a send', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const states: boolean[] = []

      alice.chatRoom.on(
        ChatRoomEvent.SENDING_STATE_CHANGE,
        ({ isMessageSending }) => states.push(isMessageSending)
      )

      await alice.chatRoom.sendMessage('hi')

      expect(states).toEqual([true, false])
      expect(alice.chatRoom.getIsMessageSending()).toBe(false)
    })
  })

  describe('typing status', () => {
    it('announces typing immediately and expires it after the idle interval', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const statuses: boolean[] = []

      bob.chatRoom.on(ChatRoomEvent.TYPING_STATUS_CHANGE, ({ isTyping }) =>
        statuses.push(isTyping)
      )

      alice.chatRoom.notifyTyping()

      await waitFor(() => statuses.length === 1, 'the typing announcement')

      expect(statuses).toEqual([true])
      expect(alice.chatRoom.getSelf().isTyping).toBe(true)

      await waitFor(() => statuses.length === 2, 'the typing status to expire')

      expect(statuses).toEqual([true, false])
      expect(alice.chatRoom.getSelf().isTyping).toBe(false)
    }, 10_000)

    it('does not re-announce typing on every keystroke', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const statuses: boolean[] = []

      bob.chatRoom.on(ChatRoomEvent.TYPING_STATUS_CHANGE, ({ isTyping }) =>
        statuses.push(isTyping)
      )

      alice.chatRoom.notifyTyping()
      await waitFor(() => statuses.length === 1, 'the typing announcement')

      alice.chatRoom.notifyTyping()
      alice.chatRoom.notifyTyping()
      await settle()

      expect(statuses).toEqual([true])

      // Each keystroke pushed the expiry back rather than re-announcing.
      await waitFor(() => statuses.length === 2, 'the typing status to expire')

      expect(statuses).toEqual([true, false])
    }, 10_000)

    it('clears a peer typing flag when their message arrives', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      alice.chatRoom.notifyTyping()

      await waitFor(
        () => itemAt(bob.chatRoom.getPeers(), 0).isTypingGroupMessage,
        'bob to see alice typing'
      )

      await alice.chatRoom.sendMessage('done typing')

      await waitFor(
        () => !itemAt(bob.chatRoom.getPeers(), 0).isTypingGroupMessage,
        'the typing flag to clear'
      )
    })
  })

  describe('joining after the transport has already connected', () => {
    /**
     * The regression that broke PR #616. TrysteroTransport joins the room in
     * its constructor — which useRoom calls during render — while ChatRoom
     * registers its peer-join handler later, in join(). A peer that connects in
     * between must still be announced, or it gets no metadata exchange and the
     * newcomer gets no transcript backfill.
     */
    it('still exchanges metadata when peers connected before join()', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      // Force the transports to connect while neither ChatRoom is listening.
      alice.transport.onPeerJoin(PeerHookType.AUDIO, () => {})
      bob.transport.onPeerJoin(PeerHookType.AUDIO, () => {})

      expect(alice.transport.getPeers()).toEqual(['peer-1'])

      await joinAll(alice, bob)

      expect(alice.chatRoom.getPeers()).toHaveLength(1)
      expect(bob.chatRoom.getPeers()).toHaveLength(1)
      expect(itemAt(alice.chatRoom.getPeers(), 0).verificationState).toBe(
        PeerVerificationState.VERIFIED
      )
    })

    it('still backfills the transcript to a peer that connected before join()', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()
      await alice.chatRoom.sendMessage('said before anyone could hear it')

      const bob = createClient(network, 1)

      // Bob's transport connects before his ChatRoom starts listening.
      bob.transport.onPeerJoin(PeerHookType.AUDIO, () => {})

      await bob.chatRoom.join()
      await waitFor(
        () => bob.chatRoom.getMessageLog().length === 1,
        'the backfilled transcript'
      )

      expect(itemAt(bob.chatRoom.getMessageLog(), 0)).toMatchObject({
        text: 'said before anyone could hear it',
      })
    })
  })

  describe('snapshots', () => {
    it('returns an identical reference until the data changes', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const log = alice.chatRoom.getMessageLog()
      const peers = alice.chatRoom.getPeers()
      const self = alice.chatRoom.getSelf()

      expect(alice.chatRoom.getMessageLog()).toBe(log)
      expect(alice.chatRoom.getPeers()).toBe(peers)
      expect(alice.chatRoom.getSelf()).toBe(self)

      await alice.chatRoom.sendMessage('change it')

      expect(alice.chatRoom.getMessageLog()).not.toBe(log)
      // Peers did not change, so that snapshot is still stable.
      expect(alice.chatRoom.getPeers()).toBe(peers)
    })

    it('leaves the peers snapshot alone when updatePeer changes nothing', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const peers = alice.chatRoom.getPeers()

      alice.chatRoom.updatePeer('nobody-here', {
        videoState: VideoState.PLAYING,
      })

      expect(alice.chatRoom.getPeers()).toBe(peers)
    })

    it('leaves the peers snapshot alone when an update repeats what a peer already says', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const peers = alice.chatRoom.getPeers()
      const onPeerListChange = vi.fn()

      alice.chatRoom.on(ChatRoomEvent.PEER_LIST_CHANGE, onPeerListChange)

      // Every received message clears a typing flag that is usually already
      // clear. Re-rendering every subscriber for that is pure waste.
      alice.chatRoom.updatePeer('peer-1', { isTypingGroupMessage: false })

      expect(alice.chatRoom.getPeers()).toBe(peers)
      expect(onPeerListChange).not.toHaveBeenCalled()
    })
  })

  describe('errors', () => {
    it('reports a failed send instead of throwing out of sendMessage', async () => {
      const network2 = createInMemoryNetwork()
      const transport = new InMemoryTransport(network2, 'peer-0')
      const realMakeAction = transport.makeAction

      // Break only the MESSAGE sender, leaving the rest of the protocol intact.
      transport.makeAction = ((
        peerAction: PeerAction,
        namespace: ActionNamespace
      ) => {
        const action = realMakeAction(peerAction, namespace)

        if (peerAction !== PeerAction.MESSAGE) return action

        return [
          async () => {
            throw new Error('transport is gone')
          },
          action[1],
          action[2],
          action[3],
        ]
      }) as typeof transport.makeAction

      const chatRoom = new ChatRoom({
        roomId,
        userId: userIds[0],
        customUsername: '',
        publicKey: keyPairs[0].publicKey,
        privateKey: keyPairs[0].privateKey,
        transport,
        adapters: createPlatformAdapters(makeIds()),
      })

      // A message goes only to listed peers, so the room needs one for the
      // broken sender to be called at all.
      const bob = createClient(network2, 1)

      await Promise.all([chatRoom.join(), bob.chatRoom.join()])
      await waitFor(
        () => chatRoom.getPeers().length === 1,
        'the room to list Bob'
      )

      const onError = vi.fn()

      chatRoom.on(ChatRoomEvent.ERROR, onError)

      await expect(
        chatRoom.sendMessage('does not throw')
      ).resolves.toBeUndefined()

      expect(onError).toHaveBeenCalledTimes(1)
      expect(itemAt(onError.mock.calls, 0)[0]).toMatchObject({
        context: ChatRoomErrorContext.SEND_MESSAGE,
      })
      expect(itemAt(onError.mock.calls, 0)[0].error.message).toBe(
        'transport is gone'
      )
      // The sending flag is released even on failure, so the UI does not wedge.
      expect(chatRoom.getIsMessageSending()).toBe(false)
    })
  })
})
