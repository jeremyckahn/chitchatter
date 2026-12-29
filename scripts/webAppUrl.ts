/** Where a web app instance's rooms are, for a client that is not on its page. */
export interface WebAppRoom {
  /** The Trystero app ID that the instance's browser tabs join rooms with. */
  appId: string
  /** The page that opens the room in a browser. */
  roomUrl: string
}

/**
 * Locates a public room on the web app instance served from `url`, or returns
 * `null` if `url` is not a web address.
 */
export const getWebAppRoom = (
  url: string,
  roomId: string
): WebAppRoom | null => {
  if (!URL.canParse(url)) return null

  const { origin, pathname, protocol } = new URL(url)

  if (protocol !== 'http:' && protocol !== 'https:') return null

  return {
    // Must match the `appId` default in src/components/Room/Room.tsx, or the
    // two join different rooms. It ends in "undefined" because it is built
    // from VITE_NAME, which nothing sets.
    appId: `${encodeURI(origin)}_undefined`,
    roomUrl: `${origin}${pathname.replace(/\/+$/, '')}/public/${encodeURIComponent(roomId)}`,
  }
}
