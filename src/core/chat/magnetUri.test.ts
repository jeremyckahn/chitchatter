import { describe, expect, it } from 'vitest'

import {
  getMagnetInfoHash,
  getMagnetKey,
  isSafeMagnetUri,
  isSameMagnetUri,
  magnetUriMaxLength,
} from 'core/chat/magnetUri'
import { webTorrentDefaultMagnetUri } from 'core/chat/webTorrentMagnet.fixture'

const infoHash = 'c'.repeat(40)
const topic = `xt=urn:btih:${infoHash}`
const tracker = (host: string) =>
  `tr=${encodeURIComponent(`wss://${host}/announce`)}`

describe('isSafeMagnetUri', () => {
  it.each([
    ['a bare magnet', `magnet:?${topic}`],
    ['a name', `magnet:?${topic}&dn=my+image+(1).png`],
    ['an encoded name', `magnet:?${topic}&dn=${encodeURIComponent('é & ü')}`],
    [
      'parameters in any order',
      `magnet:?dn=a&${tracker('t.example')}&${topic}`,
    ],
    [
      'a base32 hash',
      'magnet:?xt=urn:btih:' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.slice(0, 32),
    ],
    [
      'a hybrid v1 and v2 hash',
      `magnet:?${topic}&xt=urn:btmh:1220${'d'.repeat(64)}`,
    ],
    [
      'a local development tracker',
      `magnet:?${topic}&tr=${encodeURIComponent('ws://localhost:8000')}`,
    ],
    [
      'the magnet WebTorrent writes when no tracker is configured',
      webTorrentDefaultMagnetUri,
    ],
    [
      'a udp tracker, which a browser has no client for',
      `magnet:?${topic}&tr=${encodeURIComponent('udp://t.example:80')}`,
    ],
  ])('accepts %s', (_label, magnetURI) => {
    expect(isSafeMagnetUri(magnetURI)).toBe(true)
  })

  it('accepts as many trackers as it allows, and no more', () => {
    const withTrackers = (count: number) =>
      `magnet:?${topic}&${Array.from({ length: count }, (_, i) => tracker(`t${i}.example`)).join('&')}`

    expect(isSafeMagnetUri(withTrackers(32))).toBe(true)
    expect(isSafeMagnetUri(withTrackers(33))).toBe(false)
  })

  it('accepts a value right up to the length limit and not past it', () => {
    const prefix = `magnet:?${topic}&dn=`

    expect(
      isSafeMagnetUri(prefix + 'x'.repeat(magnetUriMaxLength - prefix.length))
    ).toBe(true)
    expect(
      isSafeMagnetUri(
        prefix + 'x'.repeat(magnetUriMaxLength - prefix.length + 1)
      )
    ).toBe(false)
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 5],
    ['an array', [`magnet:?${topic}`]],
    ['an empty string', ''],
    ['an http URL', 'https://example.com/a.torrent'],
    ['a bare info hash', infoHash],
    ['a different scheme', `stream-magnet:?${topic}`],
    ['an upper-case scheme', `MAGNET:?${topic}`],
    ['leading whitespace', ` magnet:?${topic}`],
    ['no parameters', 'magnet:?'],
    ['only a name', 'magnet:?dn=a'],
    ['only a v2 hash', `magnet:?xt=urn:btmh:1220${'d'.repeat(64)}`],
    ['trailing junk after the hash', `magnet:?${topic}zz`],
    ['an encoded hash', `magnet:?xt=urn%3Abtih%3A${infoHash}`],
    ['the same hash twice', `magnet:?${topic}&${topic}`],
    ['a stray ampersand', `magnet:?${topic}&`],
    ['a parameter with no value separator', `magnet:?${topic}&dn`],
    ['a malformed escape in the name', `magnet:?${topic}&dn=%E0%A4%A`],
    [
      'a web seed',
      `magnet:?${topic}&ws=${encodeURIComponent('https://a.example/')}`,
    ],
    [
      'an exact source',
      `magnet:?${topic}&xs=${encodeURIComponent('https://a.example/a.torrent')}`,
    ],
    [
      'an acceptable source',
      `magnet:?${topic}&as=${encodeURIComponent('https://a.example/')}`,
    ],
    ['a peer address', `magnet:?${topic}&x.pe=a.example:6881`],
    [
      'an upper-case parameter name',
      `magnet:?${topic}&WS=${encodeURIComponent('https://a.example/')}`,
    ],
    [
      'an http tracker',
      `magnet:?${topic}&tr=${encodeURIComponent('http://t.example/announce')}`,
    ],
    ['an unparseable tracker', `magnet:?${topic}&tr=%`],
  ])('rejects %s', (_label, value) => {
    expect(isSafeMagnetUri(value)).toBe(false)
  })
})

describe('getMagnetInfoHash / getMagnetKey / isSameMagnetUri', () => {
  // 20 bytes of 0xcc = 'c'.repeat(40) in hex and 'ZTGM'.repeat(8) (32 chars) in RFC 4648 base32
  const lowerHex = 'c'.repeat(40)
  const upperHex = 'C'.repeat(40)
  const base32OfC = 'ZTGM'.repeat(8)

  it('normalizes hex case, base32 encoding, parameter order, and extra params to the same infohash', () => {
    const a = `magnet:?xt=urn:btih:${lowerHex}`
    const b = `magnet:?dn=photo.png&xt=urn:btih:${upperHex}&${tracker('t.example')}`
    const c = `magnet:?xt=urn:btih:${base32OfC}`
    const d = `magnet:?xt=urn:btih:${base32OfC.toLowerCase()}&dn=other.png`

    expect(getMagnetInfoHash(a)).toBe(lowerHex)
    expect(getMagnetInfoHash(b)).toBe(lowerHex)
    expect(getMagnetInfoHash(c)).toBe(lowerHex)
    expect(getMagnetInfoHash(d)).toBe(lowerHex)

    expect(getMagnetKey(a)).toBe(`btih:${lowerHex}`)
    expect(isSameMagnetUri(a, b)).toBe(true)
    expect(isSameMagnetUri(a, c)).toBe(true)
    expect(isSameMagnetUri(b, d)).toBe(true)
  })

  it('accepts duplicate identical btih topics and rejects conflicting ones', () => {
    expect(
      getMagnetInfoHash(
        `magnet:?xt=urn:btih:${lowerHex}&xt=urn:btih:${base32OfC}`
      )
    ).toBe(lowerHex)
    expect(
      getMagnetInfoHash(
        `magnet:?xt=urn:btih:${'a'.repeat(40)}&xt=urn:btih:${'b'.repeat(40)}`
      )
    ).toBeNull()
  })

  it('distinguishes different infohashes', () => {
    expect(
      isSameMagnetUri(
        `magnet:?xt=urn:btih:${'a'.repeat(40)}`,
        `magnet:?xt=urn:btih:${'b'.repeat(40)}`
      )
    ).toBe(false)
  })

  it('falls back to exact string comparison for non-btih URIs', () => {
    expect(getMagnetInfoHash('magnet:synthetic')).toBeNull()
    expect(getMagnetKey('magnet:synthetic')).toBe('magnet:synthetic')
    expect(isSameMagnetUri('magnet:synthetic', 'magnet:synthetic')).toBe(true)
    expect(isSameMagnetUri('magnet:a', 'magnet:b')).toBe(false)
  })
})
