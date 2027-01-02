// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import {
  BOUND_TLS_ABSENCES,
  type Capture,
  type CaptureMethodRead,
  type TlsCertChain
} from '@shared/types'
import { BoundTlsSchema } from '@shared/schemas'
import {
  HeadersTlsTab,
  certNotes,
  certRole,
  hasHeadersOrTls
} from '@renderer/components/data/HeadersTlsTab'
import { fakeBridge } from '../renderer/fakeBridge'
import {
  BOUND_TLS_ABSENCE_WORDING,
  NOT_RECORDED_WORDING as NOT_RECORDED_TEXT,
  WITHHELD_WORDING as WITHHELD_TEXT
} from '../helpers/captureMethodWording'

// The Page connection section of the Headers & TLS tab (#1816), the Bound TLS Details: a block of
// its own, apart from the site certificate, which describes a later connection.

const BOUND_TLS = BoundTlsSchema.parse({
  protocol: 'TLS 1.3',
  keyExchange: '',
  keyExchangeGroup: 'X25519',
  cipher: 'AES_128_GCM',
  subjectName: 'bound-subject.example',
  sanList: ['bound-alt.example', 'other-alt.example'],
  issuer: 'Bound Issuing CA',
  validFrom: '2026-10-02T00:00:00.000Z',
  validTo: '2026-12-31T00:00:00.000Z',
  signedCertificateTimestampList: [],
  certificateTransparencyCompliance: 'compliant',
  encryptedClientHello: false
})

const CHAIN: TlsCertChain = {
  url: 'https://chain.example/',
  refetchedAt: '2026-12-01T10:41:00.000Z',
  chain: [
    {
      subject: 'CN=chain-leaf.example',
      issuer: 'CN=Chain Issuing CA',
      validFrom: '2026-01-01',
      validTo: '2027-01-01',
      fingerprint256: 'AA:BB',
      serialNumber: '01',
      subjectAltNames: []
    }
  ]
}

const capture = (over: Partial<Capture> = {}): Capture => ({
  id: 'cap-1',
  caseId: 'case-1',
  url: 'https://bound-subject.example/',
  title: 'Page',
  hash: 'h',
  timestamp: '2026-12-01T10:00:00.000Z',
  createdAt: '2026-12-01T10:00:01.000Z',
  format: 'mhtml',
  method: 'background',
  manifestIndex: 1,
  headers: JSON.stringify({ server: 'nginx' }),
  tlsCertChain: CHAIN,
  ...over
})

let getMethodFacts: ReturnType<typeof vi.fn>

function renderTab(c: Capture) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  render(<HeadersTlsTab capture={c} />, { wrapper: Wrapper })
}

beforeEach(() => {
  getMethodFacts = vi.fn(async (): Promise<CaptureMethodRead | null> => ({
    status: 'recorded',
    facts: { boundTls: BOUND_TLS }
  }))
  fakeBridge({ captures: { getMethodFacts } })
})

afterEach(() => cleanup())

describe('HeadersTlsTab: Response headers', () => {
  const NONE_IN_ROW =
    'Not recorded here. If this Capture has a Transaction Record, the headers are in it, with Set-Cookie values replaced.'

  // Background and launched-browser Captures store '{}' (captureRow.ts), not an absent value.
  it.each([undefined, '{}'])('says where the headers can be when the row holds %s', (headers) => {
    renderTab(capture({ headers }))
    expect(screen.getByText(NONE_IN_ROW)).toBeTruthy()
  })

  it('lists the headers of the row, without that line', () => {
    renderTab(capture())
    expect(screen.getByText('nginx')).toBeTruthy()
    expect(screen.queryByText(NONE_IN_ROW)).toBeNull()
  })
})

describe('HeadersTlsTab: Bound TLS Details', () => {
  it('states that it is reading the signed record while the read is pending', () => {
    getMethodFacts.mockReturnValue(new Promise(() => {}))
    renderTab(capture())
    const block = screen.getByTestId('bound-tls')
    expect(within(block).getByText('Reading the Manifest entry…')).toBeTruthy()
    expect(within(block).queryByTestId('bound-tls-details')).toBeNull()
    expect(within(block).queryByTestId('fact-recorded')).toBeNull()
    expect(within(block).queryByTestId('fact-not-recorded')).toBeNull()
  })

  it('shows them in a block of their own, and no bound value inside a certificate card', async () => {
    renderTab(capture())
    const details = await screen.findByTestId('bound-tls-details')
    const block = screen.getByTestId('bound-tls')
    expect(within(block).getByText('Page connection')).toBeTruthy()
    expect(within(block).getByText('Reported by the browser during the Capture.')).toBeTruthy()
    expect(details.textContent).toContain('TLS 1.3')
    expect(details.textContent).toContain('Bound Issuing CA')
    expect(details.textContent).toContain('2026-10-02 00:00:00 UTC to 2026-12-31 00:00:00 UTC')
    expect(
      Array.from(details.querySelectorAll('dt')).map((label) => [
        label.textContent,
        label.nextElementSibling?.textContent
      ])
    ).toEqual([
      ['Protocol', 'TLS 1.3'],
      ['Issuer', 'Bound Issuing CA'],
      ['Valid', '2026-10-02 00:00:00 UTC to 2026-12-31 00:00:00 UTC'],
      ['Key exchange', 'not applicable, group X25519'],
      ['Cipher', 'AES_128_GCM'],
      ['Subject', 'bound-subject.example'],
      ['Alternative names', 'bound-alt.example, other-alt.example']
    ])
    // The last four are behind More details, closed at first.
    const more = within(details).getByText('More details').closest('details')
    expect(more?.open).toBe(false)
    expect(more?.querySelectorAll('dt')).toHaveLength(4)
    expect(screen.getByTestId('headers-tls-tab').textContent).not.toMatch(/\bcomplete\b/i)

    const chain = screen.getByTestId('tls-section')
    expect(block.contains(chain)).toBe(false)
    expect(chain.contains(block)).toBe(false)
    for (const card of within(chain).getAllByTestId(/^tls-cert-\d+$/)) {
      expect(card.textContent).not.toContain('bound-subject.example')
      expect(card.textContent).not.toContain('Bound Issuing CA')
      expect(card.textContent).not.toContain('TLS 1.3')
    }
  })

  it('says of the site certificate alone that it came from a later connection', async () => {
    renderTab(capture())
    await screen.findByTestId('bound-tls-details')
    const later = 'in a separate connection after the Capture. It does not show which certificate'
    expect(screen.getByTestId('tls-section').textContent).toContain(later)
    expect(screen.getByTestId('bound-tls').textContent).not.toContain('separate connection')
  })

  it('states a reported key exchange and MAC, without an absent group or alternative names', async () => {
    getMethodFacts.mockResolvedValue({
      status: 'recorded',
      facts: {
        boundTls: {
          ...BOUND_TLS,
          keyExchange: 'ECDHE_RSA',
          keyExchangeGroup: undefined,
          mac: 'HMAC-SHA256',
          sanList: []
        }
      }
    })
    renderTab(capture())
    const details = await screen.findByTestId('bound-tls-details')
    const value = (label: string) =>
      within(details).getByText(label, { exact: true }).nextElementSibling?.textContent
    expect(value('Key exchange')).toBe('ECDHE_RSA')
    expect(value('Cipher')).toBe('AES_128_GCM, MAC HMAC-SHA256')
    expect(value('Alternative names')).toBe('None')
  })

  it.each(BOUND_TLS_ABSENCES)('words an absence for %s as a recorded None', async (absence) => {
    getMethodFacts.mockResolvedValue({ status: 'recorded', facts: { boundTlsAbsent: absence } })
    renderTab(capture())
    const value = await within(screen.getByTestId('bound-tls')).findByTestId('fact-recorded')
    expect(value.textContent).toBe(`None · ${BOUND_TLS_ABSENCE_WORDING[absence]}`)
  })

  it('shows the not-recorded form for a Capture whose entry records neither', async () => {
    getMethodFacts.mockResolvedValue({ status: 'recorded', facts: {} })
    renderTab(capture({ method: 'extension' }))
    const value = await within(screen.getByTestId('bound-tls')).findByTestId('fact-not-recorded')
    expect(value.textContent).toBe(NOT_RECORDED_TEXT)
  })

  it("states a Duplicate's connection as a recorded None", async () => {
    getMethodFacts.mockResolvedValue({ status: 'recorded', facts: {} })
    renderTab(capture({ method: 'duplicate', duplicateOfCaptureId: 'src' }))
    const value = await within(screen.getByTestId('bound-tls')).findByTestId('fact-recorded')
    expect(value.textContent).toBe('None · a Duplicate loads no page')
  })

  it('states a read that failed or found no Capture', async () => {
    getMethodFacts.mockRejectedValue(new Error('no'))
    renderTab(capture())
    const block = screen.getByTestId('bound-tls')
    expect(await within(block).findByText('The Manifest entry could not be read.')).toBeTruthy()
    cleanup()
    getMethodFacts.mockResolvedValue(null)
    renderTab(capture())
    expect(
      await within(screen.getByTestId('bound-tls')).findByText(
        'The Manifest entry could not be read.'
      )
    ).toBeTruthy()
  })

  it('withholds them when the chain did not verify', async () => {
    getMethodFacts.mockResolvedValue({ status: 'withheld' })
    renderTab(capture())
    expect((await screen.findByTestId('bound-tls-withheld')).textContent).toBe(WITHHELD_TEXT)
    expect(screen.queryByTestId('bound-tls-details')).toBeNull()
  })

  it('opens the tab for a Capture whose row mirrors only Bound TLS Details or their absence', () => {
    const bare = capture({ headers: undefined, tlsCertChain: undefined })
    expect(hasHeadersOrTls(bare)).toBe(false)
    expect(hasHeadersOrTls({ ...bare, boundTls: BOUND_TLS })).toBe(true)
    expect(hasHeadersOrTls({ ...bare, boundTlsAbsent: 'not-https' })).toBe(true)
  })
})

describe('HeadersTlsTab: what stands out', () => {
  const leaf = CHAIN.chain[0]

  it('gives the HTTP status first, and no note on a certificate with nothing unusual', () => {
    renderTab(capture({ httpStatus: 404 }))
    expect(screen.getByTestId('http-status').textContent).toBe('HTTP 404')
    expect(screen.queryAllByTestId('tls-note')).toEqual([])
  })

  it('notes an expired or self-issued certificate above the sections', () => {
    const chain = [{ ...leaf, issuer: leaf.subject, validTo: '2026-11-30' }]
    renderTab(capture({ tlsCertChain: { ...CHAIN, chain } }))
    expect(screen.getAllByTestId('tls-note').map((note) => note.textContent)).toEqual([
      'The certificate had expired when it was fetched.',
      'The certificate names itself as its issuer.'
    ])
  })

  it('compares the dates with the time of the fetch, and says nothing of one it cannot read', () => {
    const fetched = '2026-12-01T00:00:00.000Z'
    expect(certNotes({ ...leaf, validFrom: '2026-12-02' }, fetched)).toEqual([
      'The certificate was not valid yet when it was fetched.'
    ])
    expect(certNotes({ ...leaf, validFrom: '?', validTo: '?' }, fetched)).toEqual([])
  })

  it('names the place of each certificate from the chain alone', () => {
    expect(certRole(leaf, 0)).toBe('Site')
    expect(certRole(leaf, 1)).toBe('Intermediate')
    expect(certRole({ ...leaf, issuer: leaf.subject }, 1)).toBe('Root')
  })

  it('says why no certificate was fetched', () => {
    const failed = { url: CHAIN.url, refetchedAt: CHAIN.refetchedAt, error: 'timed out' }
    renderTab(capture({ tlsCertChain: failed }))
    expect(screen.getByTestId('tls-error').textContent).toBe(
      'Could not fetch the certificate from https://chain.example/ at 2026-12-01 10:41:00 UTC: timed out'
    )
  })
})
