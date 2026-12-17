import { render, screen } from '@testing-library/react'
import { funAnimalName } from 'fun-animal-names'

import { SettingsContext } from 'contexts/SettingsContext'
import { PeerVerificationState, ReceivedMessage } from 'core/models/chat'
import { unverifiedAuthorLabel } from 'components/Message/AuthorVerificationBadge'
import { unrenderableMessageNotice } from 'components/Message/Message'
import { userSettingsContextStubFactory } from 'test-utils/stubs/settingsContext'

import {
  ChatTranscript,
  getRejectedHistoryLabel,
  historyDividerLabel,
} from './ChatTranscript'

const selfUserId = 'self-user'
const peerUserId = 'peer-user'

const received = (
  id: string,
  authorVerificationState?: PeerVerificationState
): ReceivedMessage => ({
  id,
  text: `text of ${id}`,
  timeSent: 1,
  timeReceived: 2,
  authorId: peerUserId,
  signature: 'c2lnbmF0dXJl',
  authorVerificationState,
})

const relayed = (id: string): ReceivedMessage => ({
  ...received(id),
  isRelayed: true,
})

const renderTranscript = (
  messageLog: ReceivedMessage[],
  rejectedHistoryCount?: number
) =>
  render(
    <SettingsContext.Provider
      value={userSettingsContextStubFactory({ userId: selfUserId })}
    >
      <ChatTranscript
        messageLog={messageLog}
        userId={selfUserId}
        rejectedHistoryCount={rejectedHistoryCount}
      />
    </SettingsContext.Provider>
  )

describe('ChatTranscript', () => {
  test('shows one author line for a run of messages by the same sender', () => {
    renderTranscript([
      received('a', PeerVerificationState.VERIFIED),
      received('b', PeerVerificationState.VERIFIED),
    ])

    expect(screen.getAllByText(funAnimalName(peerUserId))).toHaveLength(1)
  })

  test('starts a new run when an unverified sender writes under the same id, and flags each of its messages', () => {
    renderTranscript([
      received('a', PeerVerificationState.VERIFIED),
      received('b', PeerVerificationState.UNVERIFIED),
      received('c', PeerVerificationState.UNVERIFIED),
      received('d', PeerVerificationState.VERIFIED),
    ])

    expect(screen.getAllByText(funAnimalName(peerUserId))).toHaveLength(4)
    expect(screen.getAllByLabelText(unverifiedAuthorLabel)).toHaveLength(2)
  })

  test('keeps relayed history and live messages from the same sender in separate runs', () => {
    renderTranscript([
      relayed('a'),
      relayed('b'),
      received('c', PeerVerificationState.VERIFIED),
    ])

    expect(screen.getAllByText(funAnimalName(peerUserId))).toHaveLength(2)
  })

  test('sets relayed history apart from what arrived live with one divider', () => {
    const { container } = renderTranscript([
      relayed('a'),
      relayed('b'),
      received('c', PeerVerificationState.VERIFIED),
    ])

    expect(screen.getAllByText(historyDividerLabel)).toHaveLength(1)

    // Between the last of the history and the first live message.
    const order = [
      ...container.querySelectorAll('.Message, .HistoryDivider'),
    ].map(element =>
      element.classList.contains('HistoryDivider')
        ? 'divider'
        : element.textContent
    )

    expect(order).toEqual([
      expect.stringContaining('text of a'),
      expect.stringContaining('text of b'),
      'divider',
      expect.stringContaining('text of c'),
    ])
  })

  test('shows the divider under history that nothing has followed yet', () => {
    renderTranscript([relayed('a')])

    expect(screen.getByText(historyDividerLabel)).toBeInTheDocument()
  })

  test('shows no divider when there is no relayed history', () => {
    renderTranscript([received('a', PeerVerificationState.VERIFIED)])

    expect(screen.queryByText(historyDividerLabel)).toBeNull()
  })

  test('says how much history was turned away, under the history that was not', () => {
    renderTranscript([relayed('a')], 3)

    expect(screen.getByRole('status')).toHaveTextContent(
      getRejectedHistoryLabel(3)
    )
  })

  test('says history was turned away even when none of it was kept', () => {
    renderTranscript([received('a', PeerVerificationState.VERIFIED)], 1)

    expect(screen.getByRole('status')).toHaveTextContent(
      '1 earlier message could not be verified and was hidden'
    )
  })

  test('says nothing about turned-away history when there was none', () => {
    renderTranscript([relayed('a')])

    expect(screen.queryByRole('status')).toBeNull()
  })

  describe('a message that could not be rendered at all', () => {
    // React, jsdom and the boundaries all report what they catch, which is
    // expected here and would only bury the test output.
    const silenceCaughtError = (event: ErrorEvent) => {
      event.preventDefault()
    }

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      window.addEventListener('error', silenceCaughtError)
    })

    afterEach(() => {
      window.removeEventListener('error', silenceCaughtError)
      vi.restoreAllMocks()
    })

    test("does not let its author's next message pass under someone else's author line", () => {
      const otherUserId = 'other-user'

      renderTranscript([
        {
          ...received('a', PeerVerificationState.VERIFIED),
          authorId: otherUserId,
        },
        // `Intl.DateTimeFormat` throws a `RangeError` for `NaN`, which takes
        // the whole message down, author line included.
        {
          ...received('b', PeerVerificationState.VERIFIED),
          timeSent: Number.NaN,
        },
        received('c', PeerVerificationState.VERIFIED),
      ])

      screen.getByText(unrenderableMessageNotice)

      const nextMessage = screen.getByText('text of c').closest('.Message')

      expect(nextMessage).not.toBeNull()
      expect(nextMessage).toHaveTextContent(funAnimalName(peerUserId))
    })
  })
})
