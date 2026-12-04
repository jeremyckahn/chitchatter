import { describe, expect, it } from 'vitest'

import trysteroCorePackage from '@trystero-p2p/core/package.json'
import trysteroTorrentPackage from '@trystero-p2p/torrent/package.json'

/**
 * Trystero 0.23 to 0.26 kept one WebRTC connection per peer and app id and
 * shared it between rooms, for about two minutes after a room was left. A peer
 * reached that way joined the next room without the password-encrypted
 * signalling, behind a password check only one side of the connection ran, so
 * a peer from another room could join a password-protected room without its
 * password. 0.27 removed the shared connections: every connection to a room is
 * signalled with that room's key.
 *
 * Nothing in process can stand up WebRTC to show that directly, so this guards
 * the one way the behaviour comes back: a Trystero older than 0.27.
 */

const minimumVersion: readonly [number, number] = [0, 27]

/** `[major, minor]` of a `major.minor.patch` version string. */
const parseMajorMinor = (version: string): [number, number] => {
  const match = /^(\d+)\.(\d+)\./.exec(version)

  if (!match?.[1] || !match[2]) {
    throw new Error(`Unrecognised version: ${version}`)
  }

  return [Number(match[1]), Number(match[2])]
}

const isAtLeast = (
  [major, minor]: readonly [number, number],
  [minMajor, minMinor]: readonly [number, number]
) => major > minMajor || (major === minMajor && minor >= minMinor)

describe('Trystero version', () => {
  it.each([
    ['@trystero-p2p/core', trysteroCorePackage.version],
    ['@trystero-p2p/torrent', trysteroTorrentPackage.version],
  ])(
    '%s is at least 0.27, which does not share connections between rooms',
    (_name, version) => {
      expect(isAtLeast(parseMajorMinor(version), minimumVersion)).toBe(true)
    }
  )

  it('installs the torrent strategy at the same version as the core', () => {
    expect(trysteroTorrentPackage.version).toBe(trysteroCorePackage.version)
  })

  it('reads a version older than 0.27 as too old', () => {
    expect(isAtLeast(parseMajorMinor('0.26.9'), minimumVersion)).toBe(false)
    expect(isAtLeast(parseMajorMinor('0.27.0'), minimumVersion)).toBe(true)
    expect(isAtLeast(parseMajorMinor('1.0.0'), minimumVersion)).toBe(true)
  })
})
