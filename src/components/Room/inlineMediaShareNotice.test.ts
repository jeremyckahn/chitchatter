import { describe, expect, test } from 'vitest'

import { FileHandle, planInlineMediaShare } from 'core/chat/fileOffers'
import {
  MAX_INLINE_MEDIA_BYTES,
  MAX_INLINE_MEDIA_FILES,
} from 'core/chat/inlineMediaPolicy'

import { getInlineMediaShareNotice } from './inlineMediaShareNotice'

const photo = (name: string, size = 1): FileHandle => ({
  name,
  type: 'image/png',
  size,
})

const noticeFor = (files: FileHandle[]) =>
  getInlineMediaShareNotice(planInlineMediaShare(files))

describe('getInlineMediaShareNotice', () => {
  test('says nothing when the media is shown in the chat', () => {
    expect(noticeFor([photo('a.png'), photo('b.png')])).toBeUndefined()
  })

  test('says nothing for a selection with no media in it', () => {
    expect(
      noticeFor([{ name: 'doc.pdf', type: 'application/pdf', size: 1 }])
    ).toBeUndefined()
  })

  test('names a single file that cannot be shown', () => {
    expect(
      noticeFor([{ name: 'holiday.mp4', type: 'video/mp4', size: 1 }])
    ).toBe(
      "holiday.mp4 can't be shown in the chat, so it's shared as a download instead."
    )
  })

  test('speaks of several files that cannot be shown together', () => {
    expect(
      noticeFor([
        { name: 'a.mp4', type: 'video/mp4', size: 1 },
        { name: 'b.mp3', type: 'audio/mpeg', size: 1 },
      ])
    ).toBe(
      "These files can't be shown in the chat, so they're shared as a download instead."
    )
  })

  test('says a single file is too large', () => {
    expect(noticeFor([photo('a.png', MAX_INLINE_MEDIA_BYTES + 1)])).toBe(
      "This file is too large to show in the chat, so it's shared as a download instead."
    )
  })

  test('says several files are too large together', () => {
    expect(
      noticeFor([
        photo('a.png', 10_000_000),
        photo('b.png', 10_000_000),
        photo('c.png', 10_000_000),
      ])
    ).toBe(
      "These files are too large to show in the chat, so they're shared as a download instead."
    )
  })

  test('gives the file count limit when there are too many files', () => {
    expect(
      noticeFor(
        Array.from({ length: MAX_INLINE_MEDIA_FILES + 1 }, (_, index) =>
          photo(`${index}.png`)
        )
      )
    ).toBe(
      `Up to ${MAX_INLINE_MEDIA_FILES} files can be shown in the chat at once, so these are shared as a download instead.`
    )
  })
})
