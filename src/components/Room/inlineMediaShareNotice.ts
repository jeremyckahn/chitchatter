import { DownloadRejectionReason } from 'core/adapters/types'
import { FileHandle, InlineMediaSharePlan } from 'core/chat/fileOffers'
import { MAX_INLINE_MEDIA_FILES } from 'core/chat/inlineMediaPolicy'

/**
 * What to tell the sender when media they picked is shared as a download
 * rather than shown in the chat, or `undefined` when nothing needs saying.
 *
 * Without it, a sender whose photo never appears in the transcript has no way
 * to tell that it was too large rather than lost.
 */
export const getInlineMediaShareNotice = (
  plan: InlineMediaSharePlan<FileHandle>
): string | undefined => {
  const { rejection, rejectedFiles, unpreviewableFiles } = plan

  switch (rejection) {
    case DownloadRejectionReason.TOO_MANY_FILES:
      return `Up to ${MAX_INLINE_MEDIA_FILES} files can be shown in the chat at once, so these are shared as a download instead.`

    case DownloadRejectionReason.TOO_LARGE:
      return rejectedFiles.length > 1
        ? "These files are too large to show in the chat, so they're shared as a download instead."
        : "This file is too large to show in the chat, so it's shared as a download instead."

    case undefined:
      break
  }

  const [onlyUnpreviewableFile, ...otherUnpreviewableFiles] = unpreviewableFiles

  if (!onlyUnpreviewableFile) return undefined

  return otherUnpreviewableFiles.length > 0
    ? "These files can't be shown in the chat, so they're shared as a download instead."
    : `${onlyUnpreviewableFile.name} can't be shown in the chat, so it's shared as a download instead.`
}
