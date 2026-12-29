// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, screen, cleanup, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Capture } from '@shared/types'
import { ForensicsTab } from '@renderer/components/captures/ForensicsTab'
import { fakeBridge } from '../renderer/fakeBridge'
import { pinNonUtcTimeZone } from './timeZoneStub'

const legacyCapture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com/evidence',
  title: 'Example',
  hash: 'h',
  timestamp: '2026-08-01T12:00:00.000Z',
  createdAt: '2026-08-01T12:00:01.000Z',
  format: 'html',
  method: 'extension'
}

const mhtmlCapture: Capture = { ...legacyCapture, format: 'mhtml' }

const STAMPED = {
  trustedTime: 'rfc3161',
  tsaName: 'Example TSA',
  stampedAt: '2026-09-01T21:04:05.000Z'
}
const PENDING = { trustedTime: 'pending' }

const STATES = ['Timestamped', 'Timestamp pending', 'No trusted timestamp']
const UNREADABLE = 'Trusted time could not be read.'

const settingsWith = (tsaEnabled: boolean) => vi.fn(async () => ({ tsaEnabled }))

// The app's own default staleTime, so a cached answer would be served if the query allowed it.
function mount(
  capture: Capture,
  trustedTime: (captureId: string) => Promise<unknown>,
  getSettings: () => Promise<unknown> = settingsWith(true)
) {
  const read = vi.fn(trustedTime)
  fakeBridge({ captures: { trustedTime: read }, settings: { get: getSettings } })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } }
  })
  const tree = (shown: Capture | null) => (
    <QueryClientProvider client={client}>
      {shown && <ForensicsTab capture={shown} caseId="case1" />}
    </QueryClientProvider>
  )
  const view = render(tree(capture))
  return { read, client, show: (shown: Capture | null) => view.rerender(tree(shown)) }
}

function expectNoTrustedTime() {
  for (const text of [...STATES, UNREADABLE]) expect(screen.queryByText(text)).toBeNull()
  expect(screen.queryByText('Trusted time')).toBeNull()
}

const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 20)))

afterEach(cleanup)

describe('ForensicsTab', () => {
  // The legacy banner has no icon, so its text carries the warning colour itself.
  it('draws the legacy HTML banner text in the warning token', () => {
    mount(legacyCapture, async () => PENDING)

    expect(screen.getByTestId('forensics-legacy-banner').className).toContain('text-warning-fg')
  })
})

// #1051: the record shows the attested time, so it must read the same on every machine.
describe('ForensicsTab capture times', () => {
  pinNonUtcTimeZone()

  it('renders Captured at and Created at in UTC, each from its own field', () => {
    mount(
      {
        ...legacyCapture,
        timestamp: '2026-08-01T21:04:05.000Z',
        createdAt: '2026-08-01T21:04:07.000Z'
      },
      async () => PENDING
    )

    expect(screen.getByText('Captured at').nextElementSibling?.textContent).toBe(
      'Aug 1, 2026 21:04:05 UTC'
    )
    expect(screen.getByText('Created at').nextElementSibling?.textContent).toBe(
      'Aug 1, 2026 21:04:07 UTC'
    )
  })

  it('shows the manifest stamp over a row that says none, with the TSA and its time in UTC', async () => {
    const { read } = mount({ ...mhtmlCapture, trustedTimeStatus: 'none' }, async () => STAMPED)

    const chip = await screen.findByText('Timestamped')
    expect(chip.getAttribute('title')).toBe('Example TSA — Sep 1, 2026 21:04:05 UTC')
    expect(chip.className).toContain('bg-success-surface')
    expect(chip.className).toContain('text-success-fg')
    expect(read).toHaveBeenCalledWith('cap1')
  })

  // #491: a stored result says when its check ran, so an old one does not read as current.
  it.each([
    ['verified', 'Matches the recorded hash'],
    ['chain-broken', 'Chain check failed']
  ] as const)(
    'shows when the stored check ran in the Chain status row, in UTC (%s)',
    (lastVerifiedStatus, label) => {
      mount(
        { ...mhtmlCapture, lastVerifiedStatus, lastVerifiedAt: '2026-08-01T21:04:05.000Z' },
        async () => PENDING
      )

      const line = screen.getByTestId('forensics-last-verification')
      expect(line.textContent).toBe('Last verification: Aug 1, 2026 21:04:05 UTC')
      expect(screen.getByText('Chain status').parentElement?.contains(line)).toBe(true)
      expect(screen.getByTestId('forensics-chain-status-label').textContent).toBe(label)
    }
  )

  it.each<[string, Partial<Capture>]>([
    ['a time but no stored status', { lastVerifiedAt: '2026-08-01T21:04:05.000Z' }],
    ['a stored status but no time', { lastVerifiedStatus: 'verified' }],
    [
      'both, on a legacy HTML Capture',
      {
        format: 'html',
        lastVerifiedStatus: 'legacy',
        lastVerifiedAt: '2026-08-01T21:04:05.000Z'
      }
    ]
  ])('shows no last verification for a Capture with %s', (_title, fields) => {
    mount({ ...mhtmlCapture, ...fields }, async () => PENDING)

    expect(screen.getByText('Identity')).toBeDefined()
    expect(screen.queryByTestId('forensics-last-verification')).toBeNull()
    expect(document.body.textContent).not.toMatch(/last verification|invalid date/i)
  })
})

describe('ForensicsTab trusted time (#457)', () => {
  it('keeps the pending state while timestamping is on, over a row that says stamped', async () => {
    mount({ ...mhtmlCapture, trustedTimeStatus: 'rfc3161' }, async () => PENDING)

    const chip = await screen.findByText('Timestamp pending')
    expect(chip.className).toContain('bg-warning-surface')
    expect(chip.className).toContain('text-warning-fg')
    expect(screen.queryByText('Timestamped')).toBeNull()
    expect(screen.queryByText('No trusted timestamp')).toBeNull()
  })

  // Nothing is in flight with timestamping declined (#1169), so an amber state on every Capture
  // would read as something going wrong rather than as a setting.
  it('reads as the setting when timestamping is off', async () => {
    mount(mhtmlCapture, async () => PENDING, settingsWith(false))

    const chip = await screen.findByText('No trusted timestamp')
    expect(chip.getAttribute('title')).toContain('off for this installation')
    expect(chip.className).toContain('bg-surface')
    expect(chip.className).toContain('text-text-muted')
    expect(screen.queryByText('Timestamp pending')).toBeNull()
  })

  it('treats a settings read that has not resolved as on', async () => {
    mount(
      mhtmlCapture,
      async () => PENDING,
      () => new Promise(() => {})
    )

    expect(await screen.findByText('Timestamp pending')).toBeDefined()
  })

  // The manifest records tokens, not requests.
  it.each([
    [true, 'Timestamp pending'],
    [false, 'No trusted timestamp']
  ])('does not claim a timestamp was asked for with timestamping %s', async (enabled, text) => {
    mount(mhtmlCapture, async () => PENDING, settingsWith(enabled))

    const chip = await screen.findByText(text)
    expect(chip.getAttribute('title')).toMatch(/token is recorded for this capture/)
    expect(chip.getAttribute('title')).not.toMatch(/await|request/i)
  })

  it('shows a stamp already obtained when timestamping is off', async () => {
    mount(mhtmlCapture, async () => STAMPED, settingsWith(false))

    expect(await screen.findByText('Timestamped')).toBeDefined()
  })

  it.each([
    ['fails', () => Promise.reject(new Error('manifest unreadable'))],
    ['answers null', async () => null]
  ])('says trusted time could not be read when the read %s', async (_title, read) => {
    mount(mhtmlCapture, read)

    expect(await screen.findByText(UNREADABLE)).toBeDefined()
    for (const text of STATES) expect(screen.queryByText(text)).toBeNull()
  })

  it('never shows one Capture the value of another', async () => {
    let answerSecond!: (value: unknown) => void
    const { show } = mount(mhtmlCapture, (id) =>
      id === 'cap1' ? Promise.resolve(STAMPED) : new Promise((done) => (answerSecond = done))
    )
    await screen.findByText('Timestamped')

    show({ ...mhtmlCapture, id: 'cap2' })
    await settle()
    expectNoTrustedTime()

    answerSecond(PENDING)
    expect(await screen.findByText('Timestamp pending')).toBeDefined()
    expect(screen.queryByText('Timestamped')).toBeNull()
  })

  it('reads the manifest again when the section is reopened', async () => {
    let answer: unknown = PENDING
    const { read, show } = mount(mhtmlCapture, async () => answer)
    await screen.findByText('Timestamp pending')

    show(null)
    answer = STAMPED
    show(mhtmlCapture)

    expect(screen.queryByText('Timestamp pending')).toBeNull()
    expect(await screen.findByText('Timestamped')).toBeDefined()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('hides the last answer while the same Capture is read again', async () => {
    let answerAgain!: (value: unknown) => void
    const read = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(STAMPED)
      .mockReturnValueOnce(new Promise((done) => (answerAgain = done)))
    const { client } = mount(mhtmlCapture, read)
    await screen.findByText('Timestamped')

    act(() => void client.invalidateQueries({ queryKey: ['captures'] }))
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    await waitFor(expectNoTrustedTime)

    answerAgain(STAMPED)
    expect(await screen.findByText('Timestamped')).toBeDefined()
  })

  it('shows nothing for none', async () => {
    mount(mhtmlCapture, async () => ({ trustedTime: 'none' }))

    await settle()
    expect(screen.getByText('Hash chain')).toBeDefined()
    expectNoTrustedTime()
  })

  it('shows no state and no failure while the read is running', async () => {
    mount(mhtmlCapture, () => new Promise(() => {}))

    await settle()
    expectNoTrustedTime()
  })

  it('makes no trusted-time call for a legacy HTML Capture', async () => {
    const { read } = mount(legacyCapture, async () => STAMPED)

    await settle()
    expect(read).not.toHaveBeenCalled()
    expectNoTrustedTime()
  })
})
