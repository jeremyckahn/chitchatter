import { act, renderHook, waitFor } from '@testing-library/react'

import {
  DownloadOrigin,
  DownloadRejectedError,
  DownloadRejectionReason,
  FileTransferAdapter,
} from 'core/adapters/types'
import { inlineMediaDownloadLimits } from 'core/chat/inlineMediaPolicy'

import {
  InlineMediaDownloadState,
  useInlineMediaDownload,
} from './useInlineMediaDownload'

type Download = FileTransferAdapter['download']

const file = {
  magnetURI: `magnet:?xt=urn:btih:${'e'.repeat(40)}`,
  fileKey: 'k'.repeat(43),
}

/** A promise with its settle functions, so a test decides when it settles. */
const deferred = () => {
  let resolve: (files: Awaited<ReturnType<Download>>) => void = () => {}
  let reject: (error: unknown) => void = () => {}

  const promise = new Promise<Awaited<ReturnType<Download>>>((res, rej) => {
    resolve = res
    reject = rej
  })

  return { promise, resolve, reject }
}

/** On screen with auto-loading on: what downloads at once. */
const wanted = { isVisible: true, isAutoLoadEnabled: true }

const transferWith = (
  download: Download
): Pick<FileTransferAdapter, 'download'> => ({
  download: vi.fn(download),
})

describe('useInlineMediaDownload', () => {
  test('downloads with the message’s own magnet URI and key, within the inline limits', () => {
    const transfer = transferWith(() => deferred().promise)

    renderHook(() => useInlineMediaDownload(transfer, file, wanted))

    expect(transfer.download).toHaveBeenCalledOnce()
    expect(transfer.download).toHaveBeenCalledWith(
      file.magnetURI,
      file.fileKey,
      {
        origin: DownloadOrigin.INLINE_MEDIA,
        limits: inlineMediaDownloadLimits,
      }
    )
  })

  test('renders once on mount rather than resetting a state it already has', () => {
    const transfer = transferWith(() => deferred().promise)
    let renders = 0

    renderHook(() => {
      renders++

      return useInlineMediaDownload(transfer, file, wanted)
    })

    expect(renders).toBe(1)
  })

  test('is loading until the download settles, then ready with its files', async () => {
    const pending = deferred()
    const transfer = transferWith(() => pending.promise)

    const { result } = renderHook(() =>
      useInlineMediaDownload(transfer, file, wanted)
    )

    expect(result.current).toEqual({ state: InlineMediaDownloadState.LOADING })

    pending.resolve([])

    await waitFor(() =>
      expect(result.current).toEqual({
        state: InlineMediaDownloadState.READY,
        files: [],
      })
    )
  })

  // Regression: a rejected download escaped the effect unhandled, and the
  // message showed a spinner forever.
  test('fails, rather than loading forever, when the file cannot be decrypted', async () => {
    const transfer = transferWith(() =>
      Promise.reject(new Error('The password is wrong'))
    )

    const { result } = renderHook(() =>
      useInlineMediaDownload(transfer, file, wanted)
    )

    await waitFor(() =>
      expect(result.current).toEqual({ state: InlineMediaDownloadState.FAILED })
    )
  })

  test('ignores a download that settles after its reference changed', async () => {
    const first = deferred()
    const second = deferred()
    const transfer = transferWith(
      vi
        .fn<Download>()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise)
    )

    const { result, rerender } = renderHook(
      ({ fileKey }) =>
        useInlineMediaDownload(transfer, { ...file, fileKey }, wanted),
      { initialProps: { fileKey: file.fileKey } }
    )

    rerender({ fileKey: 'j'.repeat(43) })
    second.resolve([])

    await waitFor(() =>
      expect(result.current.state).toBe(InlineMediaDownloadState.READY)
    )

    // The superseded download failing late must not overwrite the current one.
    // Settled inside `act` so any state update it makes is applied before the
    // assertion, rather than after it, which would let this pass regardless.
    await act(async () => {
      first.reject(new Error('late'))
      await first.promise.catch(() => {})
    })

    expect(result.current.state).toBe(InlineMediaDownloadState.READY)
  })

  test('is refused, not failed, when the media breaks the inline limits', async () => {
    const transfer = transferWith(() =>
      Promise.reject(
        new DownloadRejectedError(
          DownloadRejectionReason.TOO_LARGE,
          250_000_000,
          1
        )
      )
    )

    const { result } = renderHook(() =>
      useInlineMediaDownload(transfer, file, wanted)
    )

    await waitFor(() =>
      expect(result.current).toEqual({
        state: InlineMediaDownloadState.REJECTED,
        reason: DownloadRejectionReason.TOO_LARGE,
      })
    )
    expect(transfer.download).toHaveBeenCalledOnce()
  })

  describe('when it starts', () => {
    test('waits, without downloading, until the message is on screen', () => {
      const transfer = transferWith(() => deferred().promise)

      const { result, rerender } = renderHook(
        ({ isVisible }) =>
          useInlineMediaDownload(transfer, file, {
            isVisible,
            isAutoLoadEnabled: true,
          }),
        { initialProps: { isVisible: false } }
      )

      expect(result.current).toEqual({
        state: InlineMediaDownloadState.PENDING,
      })
      expect(transfer.download).not.toHaveBeenCalled()

      rerender({ isVisible: true })

      expect(result.current).toEqual({
        state: InlineMediaDownloadState.LOADING,
      })
      expect(transfer.download).toHaveBeenCalledOnce()
    })

    test('waits for the user to ask when auto-loading is off', () => {
      const transfer = transferWith(() => deferred().promise)

      const { result } = renderHook(() =>
        useInlineMediaDownload(transfer, file, {
          isVisible: true,
          isAutoLoadEnabled: false,
        })
      )

      expect(result.current.state).toBe(InlineMediaDownloadState.NOT_REQUESTED)
      expect(transfer.download).not.toHaveBeenCalled()

      act(() => {
        if (result.current.state === InlineMediaDownloadState.NOT_REQUESTED) {
          result.current.load()
        }
      })

      expect(result.current.state).toBe(InlineMediaDownloadState.LOADING)
      expect(transfer.download).toHaveBeenCalledOnce()
    })

    test('does not offer to load media that is not on screen yet', () => {
      const transfer = transferWith(() => deferred().promise)

      const { result } = renderHook(() =>
        useInlineMediaDownload(transfer, file, {
          isVisible: false,
          isAutoLoadEnabled: false,
        })
      )

      expect(result.current.state).toBe(InlineMediaDownloadState.PENDING)
    })

    test('starts once auto-loading is turned on', () => {
      const transfer = transferWith(() => deferred().promise)

      const { result, rerender } = renderHook(
        ({ isAutoLoadEnabled }) =>
          useInlineMediaDownload(transfer, file, {
            isVisible: true,
            isAutoLoadEnabled,
          }),
        { initialProps: { isAutoLoadEnabled: false } }
      )

      rerender({ isAutoLoadEnabled: true })

      expect(result.current.state).toBe(InlineMediaDownloadState.LOADING)
      expect(transfer.download).toHaveBeenCalledOnce()
    })

    test('carries on with a started download when its conditions lapse', async () => {
      const pending = deferred()
      const transfer = transferWith(() => pending.promise)

      const { result, rerender } = renderHook(
        (conditions: { isVisible: boolean; isAutoLoadEnabled: boolean }) =>
          useInlineMediaDownload(transfer, file, conditions),
        { initialProps: wanted }
      )

      rerender({ isVisible: false, isAutoLoadEnabled: false })
      pending.resolve([])

      await waitFor(() =>
        expect(result.current.state).toBe(InlineMediaDownloadState.READY)
      )
      expect(transfer.download).toHaveBeenCalledOnce()
    })
  })
})
