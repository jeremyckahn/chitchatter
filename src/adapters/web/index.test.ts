import { describe, expect, it, vi } from 'vitest'

import { createWebFileTransfer, FileTransferSource } from 'adapters/web'

const files = [{ name: 'doc.pdf', type: 'application/pdf', size: 10 }]

/**
 * A stand-in for the WebTorrent-backed library that behaves like it where the
 * adapter depends on it: `offer` and `download` both land in one torrent map,
 * and `rescind` removes from it.
 */
const createSource = () => {
  const torrents = new Set<string>()
  let offered = 0

  const source: FileTransferSource = {
    fileTransfer: {
      offer: vi.fn(async () => {
        const magnetURI = `magnet:offered-${++offered}`

        torrents.add(magnetURI)

        return magnetURI
      }),
      rescind: vi.fn((magnetURI: string) => {
        torrents.delete(magnetURI)
      }),
      rescindAll: vi.fn(() => {
        torrents.clear()
      }),
      isOffering: vi.fn((magnetURI: string) => torrents.has(magnetURI)),
    },
  }

  /** What the library does on `download`: seeds it without `offer`. */
  const download = (magnetURI: string) => {
    torrents.add(magnetURI)
  }

  return { source, download }
}

describe('createWebFileTransfer', () => {
  describe('isOriginated', () => {
    it('is true for a torrent started through offer', async () => {
      const { source } = createSource()
      const adapter = createWebFileTransfer(source)

      const magnetURI = await adapter.offer(files, 'room')

      expect(adapter.isOriginated(magnetURI)).toBe(true)
    })

    it('is false for a torrent the client only re-seeds after downloading it', () => {
      const { source, download } = createSource()
      const adapter = createWebFileTransfer(source)

      download('magnet:downloaded')

      expect(adapter.isOffering('magnet:downloaded')).toBe(true)
      expect(adapter.isOriginated('magnet:downloaded')).toBe(false)
    })

    it('is false for a magnet nobody offered', () => {
      const { source } = createSource()

      expect(createWebFileTransfer(source).isOriginated('magnet:x')).toBe(false)
    })

    it('does not record an offer that failed', async () => {
      const { source } = createSource()
      const adapter = createWebFileTransfer(source)

      vi.mocked(source.fileTransfer.offer).mockRejectedValueOnce(
        new Error('encryption failed')
      )

      await expect(adapter.offer(files, 'room')).rejects.toThrow(
        'encryption failed'
      )

      expect(adapter.isOriginated('magnet:offered-1')).toBe(false)
    })
  })

  describe('sharing between adapters on one service', () => {
    // `createWebAdapters` runs once per room but every room of a session shares
    // the one service, so the record has to follow the service, not the adapter:
    // a direct-message room must see what the group room started.
    it('lets one adapter see what another started', async () => {
      const { source } = createSource()
      const groupRoom = createWebFileTransfer(source)
      const directMessageRoom = createWebFileTransfer(source)

      const magnetURI = await groupRoom.offer(files, 'room')

      expect(directMessageRoom.isOriginated(magnetURI)).toBe(true)
    })

    it('keeps separate services separate', async () => {
      const first = createWebFileTransfer(createSource().source)
      const second = createWebFileTransfer(createSource().source)

      const magnetURI = await first.offer(files, 'room')

      expect(second.isOriginated(magnetURI)).toBe(false)
    })
  })

  describe('inline media', () => {
    it('knows a magnet once it is tracked and forgets it once untracked', () => {
      const adapter = createWebFileTransfer(createSource().source)

      expect(adapter.isInlineMedia('magnet:img')).toBe(false)

      adapter.trackInlineMedia('magnet:img')

      expect(adapter.isInlineMedia('magnet:img')).toBe(true)

      adapter.untrackInlineMedia('magnet:img')

      expect(adapter.isInlineMedia('magnet:img')).toBe(false)
    })

    // A direct-message room's transcript is invisible to the group room, so
    // the record has to be shared for either to protect the other's media.
    it('lets one adapter see what another tracked', () => {
      const { source } = createSource()
      const groupRoom = createWebFileTransfer(source)
      const directMessageRoom = createWebFileTransfer(source)

      directMessageRoom.trackInlineMedia('magnet:img')

      expect(groupRoom.isInlineMedia('magnet:img')).toBe(true)
    })

    it('keeps separate services separate', () => {
      const first = createWebFileTransfer(createSource().source)
      const second = createWebFileTransfer(createSource().source)

      first.trackInlineMedia('magnet:img')

      expect(second.isInlineMedia('magnet:img')).toBe(false)
    })

    // A direct-message room letting go of a magnet must not erase it while the
    // group room still shows it, or the group room loses the protection the
    // record gives its media.
    it('keeps a magnet until every room that tracked it has untracked it', () => {
      const { source } = createSource()
      const groupRoom = createWebFileTransfer(source)
      const directMessageRoom = createWebFileTransfer(source)

      groupRoom.trackInlineMedia('magnet:img')
      directMessageRoom.trackInlineMedia('magnet:img')
      directMessageRoom.untrackInlineMedia('magnet:img')

      expect(groupRoom.isInlineMedia('magnet:img')).toBe(true)

      groupRoom.untrackInlineMedia('magnet:img')

      expect(groupRoom.isInlineMedia('magnet:img')).toBe(false)
    })

    it('ignores an untrack of a magnet nobody tracked', () => {
      const adapter = createWebFileTransfer(createSource().source)

      adapter.untrackInlineMedia('magnet:img')
      adapter.trackInlineMedia('magnet:img')

      expect(adapter.isInlineMedia('magnet:img')).toBe(true)
    })

    // The count belongs to the rooms that show the magnet, which release it
    // themselves. A rescind clearing it would leave a room still showing the
    // magnet with a claim the record no longer holds.
    it('leaves the record to the rooms when a magnet is rescinded', async () => {
      const { source } = createSource()
      const adapter = createWebFileTransfer(source)

      const magnetURI = await adapter.offer(files, 'room')

      adapter.trackInlineMedia(magnetURI)
      await adapter.rescind(magnetURI)

      expect(adapter.isInlineMedia(magnetURI)).toBe(true)

      adapter.untrackInlineMedia(magnetURI)

      expect(adapter.isInlineMedia(magnetURI)).toBe(false)
    })

    it('ignores the untracks of rooms still open after rescindAll', async () => {
      const { source } = createSource()
      const groupRoom = createWebFileTransfer(source)
      const directMessageRoom = createWebFileTransfer(source)

      groupRoom.trackInlineMedia('magnet:img')
      directMessageRoom.trackInlineMedia('magnet:img')
      await groupRoom.rescindAll()
      directMessageRoom.untrackInlineMedia('magnet:img')
      groupRoom.trackInlineMedia('magnet:img')

      expect(groupRoom.isInlineMedia('magnet:img')).toBe(true)
    })

    it('forgets every magnet on rescindAll', async () => {
      const adapter = createWebFileTransfer(createSource().source)

      adapter.trackInlineMedia('magnet:one')
      adapter.trackInlineMedia('magnet:two')

      await adapter.rescindAll()

      expect(adapter.isInlineMedia('magnet:one')).toBe(false)
      expect(adapter.isInlineMedia('magnet:two')).toBe(false)
    })
  })

  describe('rescinding', () => {
    it('forgets a torrent once it is rescinded and passes the call through', async () => {
      const { source } = createSource()
      const adapter = createWebFileTransfer(source)

      const magnetURI = await adapter.offer(files, 'room')

      await adapter.rescind(magnetURI)

      expect(source.fileTransfer.rescind).toHaveBeenCalledWith(magnetURI)
      expect(adapter.isOriginated(magnetURI)).toBe(false)
      expect(adapter.isOffering(magnetURI)).toBe(false)
    })

    it('forgets every torrent on rescindAll', async () => {
      const { source } = createSource()
      const adapter = createWebFileTransfer(source)

      const first = await adapter.offer(files, 'room')
      const second = await adapter.offer(files, 'room')

      await adapter.rescindAll()

      expect(source.fileTransfer.rescindAll).toHaveBeenCalledTimes(1)
      expect(adapter.isOriginated(first)).toBe(false)
      expect(adapter.isOriginated(second)).toBe(false)
    })

    it('matches alternate magnet URI spellings across originated, inlineMedia, isOffering, and rescind', async () => {
      const hash = 'c'.repeat(40)
      const offeredUri = `magnet:?xt=urn:btih:${hash}&dn=pic.png`
      const alternateUri = `magnet:?dn=other.png&xt=urn:btih:${hash.toUpperCase()}`
      const torrents = new Set<string>()
      const source: FileTransferSource = {
        fileTransfer: {
          offer: vi.fn(async () => {
            torrents.add(offeredUri)
            return offeredUri
          }),
          rescind: vi.fn((uri: string) => {
            torrents.delete(uri)
          }),
          rescindAll: vi.fn(() => {
            torrents.clear()
          }),
          isOffering: vi.fn((uri: string) => torrents.has(uri)),
        },
      }
      const adapter = createWebFileTransfer(source)

      await adapter.offer(files, 'room')
      adapter.trackInlineMedia(offeredUri)

      expect(adapter.isOriginated(alternateUri)).toBe(true)
      expect(adapter.isInlineMedia(alternateUri)).toBe(true)
      expect(adapter.isOffering(alternateUri)).toBe(true)

      await adapter.rescind(alternateUri)

      expect(source.fileTransfer.rescind).toHaveBeenCalledWith(offeredUri)
      expect(adapter.isOriginated(offeredUri)).toBe(false)
      expect(adapter.isOffering(offeredUri)).toBe(false)

      // The inline-media count belongs to the rooms, not to the torrent: a
      // room's release under another spelling is what clears it.
      expect(adapter.isInlineMedia(offeredUri)).toBe(true)

      adapter.untrackInlineMedia(alternateUri)

      expect(adapter.isInlineMedia(offeredUri)).toBe(false)
    })

    it('counts alternate spellings of a magnet as one inline-media entry', () => {
      const hash = 'd'.repeat(40)
      const uri = `magnet:?xt=urn:btih:${hash}&dn=pic.png`
      const alternateUri = `magnet:?dn=other.png&xt=urn:btih:${hash.toUpperCase()}`
      const adapter = createWebFileTransfer(createSource().source)

      adapter.trackInlineMedia(uri)
      adapter.trackInlineMedia(alternateUri)
      adapter.untrackInlineMedia(uri)

      expect(adapter.isInlineMedia(alternateUri)).toBe(true)

      adapter.untrackInlineMedia(alternateUri)

      expect(adapter.isInlineMedia(uri)).toBe(false)
    })
  })
})
