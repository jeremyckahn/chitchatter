import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ChatRoomRegistry } from 'core/chat/ChatRoomRegistry'
import { createInMemoryNetwork } from 'core/transport/InMemoryTransport'
import { itemAt } from 'test-utils/itemAt'
import {
  setUpTestIdentities,
  createClient,
  createDirectMessageRoom,
  waitFor,
  settle,
  joinAll,
} from 'core/chat/ChatRoom.testHarness'

setUpTestIdentities()

describe('ChatRoom', () => {
  let network: ReturnType<typeof createInMemoryNetwork>

  beforeEach(() => {
    network = createInMemoryNetwork()
  })

  describe('direct message rooms', () => {
    it('scopes sends to the target peer', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const carol = createClient(network, 2)

      await joinAll(alice, bob, carol)

      // A DM room rides the same transport as the group room, under a separate
      // action namespace.
      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')
      const bobFromAlice = createDirectMessageRoom(bob, 1, 'peer-0')
      const carolDm = createDirectMessageRoom(carol, 2, 'peer-0')

      await aliceToBob.join()
      await bobFromAlice.join()
      await carolDm.join()
      await settle()

      await aliceToBob.sendMessage('just between us')
      await settle()

      expect(bobFromAlice.getMessageLog()).toHaveLength(1)
      expect(carolDm.getMessageLog()).toHaveLength(0)
      // The group transcript is untouched by the DM.
      expect(bob.chatRoom.getMessageLog()).toHaveLength(0)
      expect(aliceToBob.isDirectMessageRoom).toBe(true)
    })

    it('keeps one conversation out of another conversation on the same host', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)
      const carol = createClient(network, 2)

      await joinAll(alice, bob, carol)

      // Every peer dialog the host has opened keeps its room alive, and all of
      // them listen on the one `dm` namespace. Each has to recognise its own
      // correspondent or Bob's conversation leaks into Carol's.
      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')
      const aliceToCarol = createDirectMessageRoom(alice, 0, 'peer-2')
      const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

      await aliceToBob.join()
      await aliceToCarol.join()
      await bobToAlice.join()
      await settle()

      await bobToAlice.sendMessage('between you and me')
      bobToAlice.notifyTyping()
      await bobToAlice.offerFiles([
        { name: 'secret.pdf', type: 'application/pdf', size: 1 },
      ])
      await settle()

      expect(aliceToBob.getMessageLog()).toHaveLength(1)
      expect(aliceToBob.getPeers().map(({ peerId }) => peerId)).toEqual([
        'peer-1',
      ])
      expect(Object.keys(aliceToBob.getFileOffers())).toEqual(['peer-1'])

      expect(aliceToCarol.getMessageLog()).toHaveLength(0)
      expect(aliceToCarol.getPeers()).toHaveLength(0)
      expect(aliceToCarol.getFileOffers()).toEqual({})
    })

    it('does not hand its history to the peer on the other side', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      await aliceToBob.join()
      await aliceToBob.sendMessage('said before you opened this')
      await settle()

      // Bob opens the conversation only now. A direct-message transcript is
      // not backfilled: it belongs to the two people in it, and sending it
      // would also publish it to every other DM room on the namespace.
      const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

      await bobToAlice.join()
      await settle()

      expect(bobToAlice.getMessageLog()).toHaveLength(0)
    })

    it('forgets a correspondent who leaves the room', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const registry = new ChatRoomRegistry()

      registry.setGroup(alice.chatRoom)

      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      registry.setDirect('peer-1', aliceToBob)

      await aliceToBob.join()

      const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

      await bobToAlice.join()
      await waitFor(
        () => aliceToBob.getPeers().length === 1,
        'the conversation to see its correspondent'
      )

      bobToAlice.notifyTyping()
      await settle()

      expect(itemAt(aliceToBob.getPeers(), 0).isTypingDirectMessage).toBe(true)

      bob.transport.leaveRoom()
      await settle()

      // A direct-message room cannot hear departures itself: the transport has
      // one peer-leave slot per hook type and the group room holds it. Without
      // the registry forwarding them, this conversation keeps its correspondent
      // forever, "is typing..." and all.
      expect(aliceToBob.getPeers()).toEqual([])
    })

    it('takes a correspondent back when they rejoin the room', async () => {
      const alice = createClient(network, 0)
      const bob = createClient(network, 1)

      await joinAll(alice, bob)

      const registry = new ChatRoomRegistry()

      registry.setGroup(alice.chatRoom)

      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')

      registry.setDirect('peer-1', aliceToBob)

      await aliceToBob.join()

      const bobToAlice = createDirectMessageRoom(bob, 1, 'peer-0')

      await bobToAlice.join()
      await waitFor(
        () => aliceToBob.getPeers().length === 1,
        'the conversation to see its correspondent'
      )

      bob.transport.leaveRoom()
      await waitFor(
        () => aliceToBob.getPeers().length === 0,
        'the conversation to let its correspondent go'
      )

      // Trystero's peer id is the page-load identity, so a connection that
      // drops and re-establishes brings the same peer back under the same id.
      const bobAgain = createClient(network, 1)

      await bobAgain.chatRoom.join()

      const bobAgainToAlice = createDirectMessageRoom(bobAgain, 1, 'peer-0')

      await bobAgainToAlice.join()

      // A departure is remembered so that metadata still in flight cannot
      // resurrect a peer that has gone, and only an arrival lifts that. The
      // conversation never hears one from the transport, so without the
      // registry forwarding it this correspondent would be discarded for the
      // rest of the session.
      await waitFor(
        () => aliceToBob.getPeers().length === 1,
        'the conversation to take its correspondent back'
      )

      bobAgainToAlice.notifyTyping()
      await settle()

      expect(itemAt(aliceToBob.getPeers(), 0).isTypingDirectMessage).toBe(true)
    })

    it('clears every conversation before reporting one that failed to leave', async () => {
      const alice = createClient(network, 0)

      await alice.chatRoom.join()

      const registry = new ChatRoomRegistry()
      const aliceToBob = createDirectMessageRoom(alice, 0, 'peer-1')
      const aliceToCarol = createDirectMessageRoom(alice, 0, 'peer-2')

      await aliceToBob.join()
      await aliceToCarol.join()

      let finishBobLeave = () => {}

      vi.spyOn(aliceToBob, 'leave').mockImplementation(
        () =>
          new Promise<void>(resolve => {
            finishBobLeave = resolve
          })
      )

      vi.spyOn(aliceToCarol, 'leave').mockRejectedValue(new Error('boom'))

      registry.setDirect('peer-1', aliceToBob)
      registry.setDirect('peer-2', aliceToCarol)

      let isCleared = false

      // Caught at once so the early rejection is not reported as unhandled
      // while the test is still holding Bob's leave open.
      const clearing = registry
        .clearDirect()
        .catch((error: unknown) => error)
        .finally(() => {
          isCleared = true
        })

      await settle()

      // The host releases what these rooms share once this settles, so it
      // must not settle on Carol's failure while Bob is still leaving.
      expect(isCleared).toBe(false)
      expect(registry.getDirect('peer-1')).toBeNull()

      finishBobLeave()

      expect(await clearing).toEqual(new Error('boom'))
    })
  })
})
