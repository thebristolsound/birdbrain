// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { Capture } from '@shared/types'

vi.mock('@renderer/hooks/useCaptureThumbnail', () => ({
  useCaptureThumbnail: () => ({ thumbnail: null, loading: false })
}))

import { RecentCapturesStrip } from '@renderer/components/overview/RecentCapturesStrip'
import { pinNonUtcTimeZone } from './timeZoneStub'

function capture(id: string, lastVerifiedStatus?: Capture['lastVerifiedStatus']): Capture {
  return {
    id,
    caseId: 'case1',
    url: `https://example.com/${id}`,
    title: id,
    hash: id,
    timestamp: '2026-08-02T00:00:00.000Z',
    createdAt: '2026-08-02T00:00:00.000Z',
    format: 'mhtml',
    method: 'extension',
    ...(lastVerifiedStatus ? { lastVerifiedStatus } : {})
  }
}

afterEach(() => cleanup())

it('gives the shield a text alternative that names each persisted outcome and its check time', () => {
  const checked = { lastVerifiedAt: '2026-08-01T21:04:05.000Z' }
  render(
    <RecentCapturesStrip
      captures={[
        { ...capture('a', 'verified'), ...checked },
        { ...capture('b', 'tampered'), ...checked },
        { ...capture('c', 'chain-broken'), ...checked },
        { ...capture('g', 'missing'), ...checked },
        { ...capture('d', 'legacy'), ...checked },
        { ...capture('e', 'verifier-too-old'), ...checked },
        capture('f')
      ]}
      lastVisitAt={null}
      onOpen={vi.fn()}
    />
  )
  const labels = screen.getAllByRole('img').map((node) => node.getAttribute('aria-label'))
  expect(labels).toEqual([
    'Matches the recorded hash. Last verification: Aug 1, 2026 21:04:05 UTC',
    'Verification failed. Last verification: Aug 1, 2026 21:04:05 UTC',
    'Verification failed. Last verification: Aug 1, 2026 21:04:05 UTC',
    'Verification failed. Last verification: Aug 1, 2026 21:04:05 UTC',
    'Legacy HTML. Last verification: Aug 1, 2026 21:04:05 UTC',
    'Verifier too old. Last verification: Aug 1, 2026 21:04:05 UTC',
    'Not yet verified'
  ])
})

it('marks only the captures made since the last visit as new', () => {
  render(
    <RecentCapturesStrip
      captures={[
        { ...capture('before'), createdAt: '2026-08-01T00:00:00.000Z' },
        { ...capture('after'), createdAt: '2026-08-03T00:00:00.000Z' }
      ]}
      lastVisitAt="2026-08-02T00:00:00.000Z"
      onOpen={vi.fn()}
    />
  )
  const cards = screen.getAllByTestId('overview-recent-item')
  expect(cards.map((card) => card.textContent?.includes('NEW'))).toEqual([false, true])
})

// #491: a stored result says when its check ran, so an old one does not read as current.
describe('RecentCapturesStrip last verification (#491)', () => {
  pinNonUtcTimeZone()

  const lastVerifiedAt = '2026-08-01T21:04:05.000Z'

  it.each<[string, Capture, string]>([
    [
      'a failed check with a time',
      { ...capture('a', 'tampered'), lastVerifiedAt },
      'Verification failed. Last verification: Aug 1, 2026 21:04:05 UTC'
    ],
    [
      'a passed check with a time',
      { ...capture('d', 'verified'), lastVerifiedAt },
      'Matches the recorded hash. Last verification: Aug 1, 2026 21:04:05 UTC'
    ],
    ['a time but no stored status', { ...capture('b'), lastVerifiedAt }, 'Not yet verified'],
    ['a stored status but no time', capture('c', 'verified'), 'Matches the recorded hash']
  ])(
    'names the last verification time in the hover text and label of the shield: %s',
    (_title, shown, title) => {
      render(<RecentCapturesStrip captures={[shown]} lastVisitAt={null} onOpen={vi.fn()} />)

      const shield = screen.getByRole('img')
      expect(shield.closest('[title]')?.getAttribute('title')).toBe(title)
      expect(shield.getAttribute('aria-label')).toBe(title)
    }
  )
})
