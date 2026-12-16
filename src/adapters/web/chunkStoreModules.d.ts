// Typings for the untyped packages the web file transfer adapter uses. Only
// what the adapter calls is declared.

declare module 'memory-chunk-store' {
  import type { ChunkStoreConstructor } from 'adapters/web/limitedChunkStore'

  const MemoryChunkStore: ChunkStoreConstructor

  export default MemoryChunkStore
}

declare module 'idb-chunk-store' {
  import type { ChunkStoreConstructor } from 'adapters/web/limitedChunkStore'

  const IdbChunkStore: ChunkStoreConstructor

  export default IdbChunkStore
}

declare module 'wormhole-crypto' {
  /** Given an encrypted size, the size of the plaintext it holds. */
  export const plaintextSize: (encryptedSize: number) => number

  /** Given a plaintext size, the size of its encrypted form. */
  export const encryptedSize: (plaintextSize: number) => number
}
