import localforage from 'localforage'

import { userSettingsStorageKey } from 'core/settings/SettingsManager'

/**
 * Whose profile an instance of the app runs on.
 *
 * Chitchatter can be embedded by any site, and that site chooses the room. If
 * an embedded instance ran on the user's own profile, every embedding site
 * would learn the user's identity, display name and public key, and could
 * link the same user across sites. So only the user's own context gets their
 * profile; an embedding site gets a profile of its own.
 */
export enum SettingsScope {
  /**
   * The user's own profile: the app is not framed, or every page framing it
   * is on the app's own origin and could read the profile directly anyway.
   */
  MAIN = 'main',
  /**
   * A profile kept for one embedding site, saved under that site's origin as
   * the browser reports it.
   */
  EMBEDDING_SITE = 'embeddingSite',
  /**
   * Framed by a site whose origin the browser could not confirm. Keying a
   * profile by an origin the host only claims would let one site read
   * another's, so nothing is kept.
   */
  EPHEMERAL = 'ephemeral',
}

export type SettingsLocation =
  | { scope: SettingsScope.MAIN }
  | { scope: SettingsScope.EMBEDDING_SITE; hostOrigin: string }
  | { scope: SettingsScope.EPHEMERAL }

/**
 * The parts of a `Window` used to inspect how the app is framed. Narrow so
 * tests can describe a frame tree, including cross-origin frames whose
 * location cannot be read, without casting.
 */
export interface FrameLike {
  readonly parent: FrameLike
  readonly location: {
    readonly origin: string
    /** Absent in browsers that do not implement it, such as Firefox. */
    readonly ancestorOrigins?: Pick<DOMStringList, 'length' | 'item'>
  }
}

/** The origin browsers report for a sandboxed or otherwise opaque context. */
const opaqueOrigin = 'null'

/**
 * Whether every frame above `frame` is on its own origin. True when `frame`
 * is not framed at all.
 *
 * Each ancestor is checked, not just the top: a same-origin top window does
 * not help if a cross-origin page in between is the one that chose the URL.
 * Reading a cross-origin frame's origin throws, which counts as a mismatch.
 */
export const isFramedOnlyBySameOrigin = (
  frame: FrameLike = window
): boolean => {
  const ownOrigin = frame.location.origin
  // `parent` is the frame itself at the top, which ends the walk. Tracking
  // every frame visited also ends it if a tree is ever cyclic.
  const visited = new Set<FrameLike>([frame])

  for (
    let ancestor = frame.parent;
    !visited.has(ancestor);
    ancestor = ancestor.parent
  ) {
    visited.add(ancestor)

    // Two opaque origins are equal as strings without being the same origin.
    if (ownOrigin === opaqueOrigin) return false

    try {
      if (ancestor.location.origin !== ownOrigin) return false
    } catch {
      return false
    }
  }

  return true
}

/**
 * The origin of the page directly framing `frame`, as the browser reports it,
 * or `null` when it does not report one: the browser lacks
 * `location.ancestorOrigins`, `frame` is not framed, or the embedding page's
 * referrer policy hides its origin.
 */
export const getParentFrameOriginFromBrowser = (
  frame: FrameLike = window
): string | null => {
  const { ancestorOrigins } = frame.location

  if (ancestorOrigins === undefined || ancestorOrigins.length === 0) return null

  const origin = ancestorOrigins.item(0)

  return origin === null || origin === opaqueOrigin ? null : origin
}

/**
 * Where this instance's profile lives.
 *
 * `confirmedHostOrigin` must be an origin the browser vouches for, never one
 * the host merely claims: see {@link SettingsScope.EPHEMERAL}.
 */
export const resolveSettingsLocation = ({
  hasOnlySameOriginAncestors,
  confirmedHostOrigin,
}: {
  /** The result of {@link isFramedOnlyBySameOrigin}. */
  hasOnlySameOriginAncestors: boolean
  confirmedHostOrigin: string | null
}): SettingsLocation => {
  if (hasOnlySameOriginAncestors) return { scope: SettingsScope.MAIN }

  if (confirmedHostOrigin === null) return { scope: SettingsScope.EPHEMERAL }

  return {
    scope: SettingsScope.EMBEDDING_SITE,
    hostOrigin: confirmedHostOrigin,
  }
}

/** The storage key of the profile kept for the site at `hostOrigin`. */
export const getEmbeddingSiteSettingsStorageKey = (hostOrigin: string) =>
  `${userSettingsStorageKey}:${SettingsScope.EMBEDDING_SITE}:${hostOrigin}`

/**
 * Deletes the profile at `location`, and only that profile: deleting data in
 * an embedding site's profile must not touch the user's own, nor another
 * site's.
 */
export const deletePersistedSettings = async (
  location: SettingsLocation,
  persistedStorage: Pick<typeof localforage, 'clear' | 'removeItem'>
): Promise<void> => {
  switch (location.scope) {
    case SettingsScope.MAIN:
      await persistedStorage.clear()
      return

    case SettingsScope.EMBEDDING_SITE:
      await persistedStorage.removeItem(
        getEmbeddingSiteSettingsStorageKey(location.hostOrigin)
      )
      return

    case SettingsScope.EPHEMERAL:
      return
  }
}
