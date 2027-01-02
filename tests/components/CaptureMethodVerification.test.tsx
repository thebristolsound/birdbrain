// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import type { Capture, CaptureMethodRead, HashVerification } from '@shared/types'
import { CaptureMethodSection } from '@renderer/components/captures/CaptureMethodSection'
import { ForensicsTab } from '@renderer/components/captures/ForensicsTab'
import { HeadersTlsTab } from '@renderer/components/data/HeadersTlsTab'
import { capturesQueryOptions, useVerifyCapture } from '@renderer/lib/api/captures'
import { useExhibitsMutations } from '@renderer/lib/api/exhibits'
import { fakeBridge } from '../renderer/fakeBridge'
import { WITHHELD_WORDING } from '../helpers/captureMethodWording'

const CAPTURE: Capture = {
  id: 'cap-1',
  caseId: 'case-1',
  url: 'https://signed.example/',
  title: 'Signed page',
  hash: 'hash',
  timestamp: '2026-12-01T10:00:00.000Z',
  createdAt: '2026-12-01T10:00:01.000Z',
  format: 'mhtml',
  method: 'background',
  lastVerifiedStatus: 'verified'
}

const RECORDED: CaptureMethodRead = {
  status: 'recorded',
  facts: {
    boundTls: {
      protocol: 'TLS 1.3',
      keyExchange: '',
      cipher: 'AES_128_GCM',
      subjectName: 'signed.example',
      sanList: ['signed.example'],
      issuer: 'Signed Issuing CA',
      validFrom: '2026-10-02T00:00:00.000Z',
      validTo: '2026-12-31T00:00:00.000Z',
      signedCertificateTimestampList: [],
      certificateTransparencyCompliance: 'compliant',
      encryptedClientHello: false
    }
  }
}

function VerificationScreen({ from }: { from: 'capture' | 'exhibit' }) {
  const { data: captures } = useQuery(capturesQueryOptions(CAPTURE.caseId))
  const capture = captures?.[0] ?? CAPTURE
  const { verify } = useVerifyCapture(capture.id, capture.caseId)
  const { verify: verifyExhibit } = useExhibitsMutations(capture.caseId)
  return (
    <>
      <button onClick={() => (from === 'capture' ? verify() : verifyExhibit.mutate('ex-1'))}>
        Re-verify
      </button>
      <ForensicsTab capture={capture} caseId={capture.caseId} />
      <div data-testid="selected-capture-facts">
        <CaptureMethodSection capture={capture} caseId={capture.caseId} onShowCustody={vi.fn()} />
        <HeadersTlsTab capture={capture} />
      </div>
      <div data-testid="other-capture-facts">
        <CaptureMethodSection
          capture={{ ...CAPTURE, id: 'cap-2' }}
          caseId={capture.caseId}
          onShowCustody={vi.fn()}
        />
      </div>
    </>
  )
}

afterEach(cleanup)

describe.each(['capture', 'exhibit'] as const)('method facts after %s verification', (from) => {
  it.each(['withheld', 'unreadable'] as const)(
    'drops mounted signed values while refreshing and keeps them hidden for a %s read',
    async (outcome) => {
      let status: HashVerification['status'] = 'verified'
      let resolveRead!: (value: CaptureMethodRead) => void
      let rejectRead!: (error: Error) => void
      const freshRead = new Promise<CaptureMethodRead>((resolve, reject) => {
        resolveRead = resolve
        rejectRead = reject
      })
      const getMethodFacts = vi.fn(async () => (status === 'verified' ? RECORDED : freshRead))
      const verify = vi.fn(async () => {
        status = 'chain-broken'
        return { status, computedHash: 'hash', verifiedAt: '2026-12-01T11:00:00.000Z' }
      })
      fakeBridge({
        captures: {
          list: vi.fn(async () => [{ ...CAPTURE, lastVerifiedStatus: status }]),
          getMethodFacts,
          trustedTime: vi.fn(async () => ({
            trustedTime: status === 'verified' ? 'pending' : 'rfc3161'
          })),
          verify
        },
        settings: { get: vi.fn(async () => ({ tsaEnabled: true })) },
        exhibits: {
          verify: vi.fn(async () => ({
            exhibitId: 'ex-1',
            caseId: CAPTURE.caseId,
            kind: 'capture',
            status: 'chain-broken',
            capture: await verify()
          }))
        }
      })
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: 30_000 } }
      })
      render(
        <QueryClientProvider client={client}>
          <VerificationScreen from={from} />
        </QueryClientProvider>
      )
      const selected = screen.getByTestId('selected-capture-facts')
      const section = within(selected).getByTestId('capture-method-section')
      const boundTls = within(selected).getByTestId('bound-tls')
      const other = screen.getByTestId('other-capture-facts')
      await within(boundTls).findByText('Signed Issuing CA')
      fireEvent.click(within(section).getByTestId('capture-method-toggle'))
      fireEvent.click(within(other).getByTestId('capture-method-toggle'))
      expect(within(section).getByTestId('capture-method-row-connection').textContent).toContain(
        'TLS 1.3'
      )
      expect(within(other).getByTestId('capture-method-row-connection').textContent).toContain(
        'TLS 1.3'
      )
      expect(getMethodFacts).toHaveBeenCalledTimes(2)
      await screen.findByText('Timestamp pending')

      fireEvent.click(screen.getByRole('button', { name: 'Re-verify' }))
      await waitFor(() =>
        expect(screen.getByTestId('forensics-chain-status-label').textContent).toBe(
          'Chain check failed'
        )
      )
      await within(boundTls).findByText('Reading the Manifest entry…')
      expect(within(section).getByTestId('capture-method-summary').textContent).toBe(
        'Reading the Manifest entry…'
      )
      expect(within(section).queryByTestId('capture-method-body')).toBeNull()
      expect(within(boundTls).queryByTestId('bound-tls-details')).toBeNull()
      expect(within(other).queryByTestId('capture-method-body')).toBeNull()
      expect(getMethodFacts).toHaveBeenCalledTimes(4)
      // The Capture's own Re-verify also reads its trusted time again (#457).
      if (from === 'capture') {
        await screen.findByText('Timestamped')
        expect(screen.queryByText('Timestamp pending')).toBeNull()
      }

      if (outcome === 'withheld') resolveRead({ status: 'withheld' })
      else rejectRead(new Error('signed record unavailable'))
      const message =
        outcome === 'withheld' ? WITHHELD_WORDING : 'The Manifest entry could not be read.'
      await within(section).findByText(message)
      await within(boundTls).findByText(message)
      await within(other).findByText(message)
      expect(within(section).queryByTestId('capture-method-body')).toBeNull()
      expect(within(boundTls).queryByTestId('bound-tls-details')).toBeNull()
      client.clear()
    }
  )
})
