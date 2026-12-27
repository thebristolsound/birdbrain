import { useEffect, useId, useState } from 'react'
import { Clock, Stamp } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import type { Capture } from '@shared/types'
import { captureTrustedTimeQueryOptions, useVerifyCapture } from '@renderer/lib/api/captures'
import { settingsQueryOptions } from '@renderer/lib/api/settings'
import { getProvenanceColor } from '@renderer/components/captures/getProvenanceColor'
import { formatUtcTimestamp } from '@renderer/components/captures/waybackPanelModel'
import { lastVerificationLine } from '@renderer/components/captures/lastVerification'

interface Props {
  capture: Capture
  caseId: string
}

export function ForensicsTab({ capture, caseId }: Props) {
  const verify = useVerifyCapture(capture.id, caseId)
  const provenance = getProvenanceColor(capture.lastVerifiedStatus)
  const lastVerification = lastVerificationLine(capture)
  const [headersOpen, setHeadersOpen] = useState(false)
  const headersRegionId = useId()
  const isMhtml = capture.format === 'mhtml'
  const hasHeaders = hasMeaningfulHeaders(capture.headers)

  useEffect(() => {
    setHeadersOpen(false)
  }, [capture.id])

  return (
    <div>
      {capture.format === 'html' && (
        <div
          className="mx-5 mt-4 rounded-lg border border-warning-line bg-warning-surface p-3 text-xs text-warning-fg"
          data-testid="forensics-legacy-banner"
        >
          Legacy HTML capture — captured before forensic chain (v2). Hash present, chain metadata
          unavailable.
        </div>
      )}

      {isMhtml && (
        <Section title="Hash chain">
          <Row label="Hash (SHA-256)" value={capture.hash} />
          <Row label="Previous hash" value={capture.prevHash} />
          <Row label="Entry hash" value={capture.entryHash} />
          <Row label="Manifest index" value={capture.manifestIndex} />
          <div>
            <div className="text-text-faint">Chain status</div>
            <div className={`flex items-center gap-2 ${provenance.text}`}>
              <span
                data-testid="forensics-chain-status-dot"
                className={`inline-block h-1.5 w-1.5 rounded-full ${provenance.dot} ${
                  verify.isPending ? 'animate-pulse' : ''
                }`}
              />
              <span data-testid="forensics-chain-status-label">{provenance.label}</span>
            </div>
            {lastVerification && (
              <div data-testid="forensics-last-verification" className="text-text-muted">
                {lastVerification}
              </div>
            )}
          </div>
          <TrustedTime captureId={capture.id} />
        </Section>
      )}

      <Section title="Identity">
        <Row label="URL" value={capture.url} />
        <Row label="Title" value={capture.title} />
        <Row label="Captured at" value={formatUtcTimestamp(capture.timestamp)} />
        <Row label="Created at" value={formatUtcTimestamp(capture.createdAt)} />
        {!isMhtml && <Row label="Hash (SHA-256)" value={capture.hash} />}
      </Section>

      {isMhtml && (
        <Section title="Capture environment">
          <Row label="Tool version" value={capture.toolVersion} />
          <Row label="Extension version" value={capture.extensionVersion} />
          <Row label="Browser version" value={capture.browserVersion} />
          <Row label="User agent" value={capture.userAgent} />
          <Row label="HTTP status" value={capture.httpStatus || undefined} />
        </Section>
      )}

      {isMhtml && (capture.operatorName || capture.operatorId) && (
        <Section title="Operator">
          <Row label="Operator name" value={capture.operatorName} />
          <Row label="Operator ID" value={capture.operatorId} />
        </Section>
      )}

      {hasHeaders && (
        <Section
          title="Headers"
          action={
            <button
              type="button"
              onClick={() => setHeadersOpen((v) => !v)}
              aria-label={headersOpen ? 'Hide headers' : 'Show headers'}
              aria-controls={headersRegionId}
              aria-expanded={headersOpen}
              className="rounded-md px-2 py-0.5 text-[11px] text-accent hover:bg-accent-subtle"
              data-testid="forensics-headers-toggle"
            >
              {headersOpen ? 'Hide' : 'Show'}
            </button>
          }
        >
          {headersOpen && (
            <pre
              id={headersRegionId}
              className="whitespace-pre-wrap break-all text-[11px] text-text-muted"
            >
              {capture.headers}
            </pre>
          )}
        </Section>
      )}
    </div>
  )
}

// The trusted-time axis (#120), beside the chain status so the two read independently. It comes
// from the manifest and never from the Capture row, whose copy is rebuildable and can disagree.
// 'none' draws nothing. It is the answer for a Capture that was never eligible, and for another
// member's Capture with no token yet, because 'pending' is read from this installation's chain.
function TrustedTime({ captureId }: { captureId: string }) {
  const { data, isError, isFetching } = useQuery(captureTrustedTimeQueryOptions(captureId))
  const { data: settings } = useQuery(settingsQueryOptions)

  if (isFetching) return null
  // Said rather than left blank, so a failed read does not look like 'none'.
  if (isError || !data) {
    return (
      <TrustedTimeRow>
        <span className="text-text-muted">Trusted time could not be read.</span>
      </TrustedTimeRow>
    )
  }
  if (data.trustedTime === 'rfc3161') {
    const detail = [data.tsaName, data.stampedAt && formatUtcTimestamp(data.stampedAt)]
      .filter(Boolean)
      .join(' — ')
    return (
      <TrustedTimeRow>
        <span
          title={detail || 'RFC 3161 trusted timestamp'}
          className="flex items-center gap-1 rounded-lg bg-success-surface px-2 py-1 text-[11px] text-success-fg"
        >
          <Stamp className="h-3 w-3" />
          Timestamped
        </span>
      </TrustedTimeRow>
    )
  }
  if (data.trustedTime === 'pending') {
    // With timestamping declined (#1169) a Capture with no token is the operator's own decision,
    // so it is neutral rather than amber. The titles state only what holds either way: the
    // manifest records tokens, not requests. Settings not yet loaded read as on, the default.
    const timestampingEnabled = settings?.tsaEnabled ?? true
    return (
      <TrustedTimeRow>
        {timestampingEnabled ? (
          <span
            title="No trusted timestamp token is recorded for this capture yet"
            className="flex items-center gap-1 rounded-lg bg-warning-surface px-2 py-1 text-[11px] text-warning-fg"
          >
            <Clock className="h-3 w-3" />
            Timestamp pending
          </span>
        ) : (
          <span
            title="Trusted timestamping is off for this installation; no token is recorded for this capture"
            className="flex items-center gap-1 rounded-lg bg-surface px-2 py-1 text-[11px] text-text-muted"
          >
            <Stamp className="h-3 w-3" />
            No trusted timestamp
          </span>
        )}
      </TrustedTimeRow>
    )
  }
  return null
}

function TrustedTimeRow({ children }: { children: React.ReactNode }) {
  return (
    <div data-testid="forensics-trusted-time">
      <div className="text-text-faint">Trusted time</div>
      <div className="flex">{children}</div>
    </div>
  )
}

function Section({
  title,
  children,
  action
}: {
  title: string
  children: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <section className="border-b border-border px-5 py-4 [&:last-child]:border-b-0">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-text-faint">{title}</h3>
        {action}
      </div>
      <div className="space-y-3 font-mono text-xs">{children}</div>
    </section>
  )
}

function Row({ label, value }: { label: string; value: string | number | undefined | null }) {
  if (value === undefined || value === null || value === '') return null
  return (
    <div>
      <div className="text-text-faint">{label}</div>
      <div className="break-all text-text-secondary">{String(value)}</div>
    </div>
  )
}

function hasMeaningfulHeaders(headers: string | null | undefined) {
  const trimmed = headers?.trim()
  if (!trimmed) return false

  try {
    const parsed = JSON.parse(trimmed)
    if (Array.isArray(parsed)) return parsed.length > 0
    if (parsed && typeof parsed === 'object') return Object.keys(parsed).length > 0
  } catch {
    return !trimmed.startsWith('{') && !trimmed.startsWith('[')
  }

  return true
}
