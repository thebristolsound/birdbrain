import { useQuery } from '@tanstack/react-query'
import { TriangleAlert } from 'lucide-react'
import type { Capture, TlsCertChainResult, TlsCertSummary } from '@shared/types'
import { captureMethodFactsQueryOptions } from '@renderer/lib/api/captures'
import {
  READING_TEXT,
  UNREADABLE_TEXT,
  WITHHELD_TEXT,
  boundTlsRows,
  connectionValue
} from '@renderer/components/captures/captureMethodModel'
import { formatExactUtc } from '@renderer/components/data/dataFormat'
import { Fact, FactList, MoreDetails } from '@renderer/components/data/MoreDetails'
import { FactValueText } from '@renderer/components/captures/CaptureMethodSection'

// What a Capture recorded of the connection, the site's certificate and the response (#119, #123).
// The page connection is the Bound TLS Details (#1816), read from the signed entry itself; the
// site certificate is the corroboration-only chain, fetched later over a connection of its own.
// Each section says which it is, and the two never share one.

export function parseHeaders(raw: string | undefined): Array<[string, string]> {
  if (!raw?.trim()) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      return parsed
        .filter((h): h is { name: string; value: string } => !!h && typeof h === 'object')
        .map((h) => [String(h.name), String(h.value)])
    }
    if (parsed && typeof parsed === 'object') {
      return Object.entries(parsed as Record<string, unknown>).map(([k, v]) => [k, String(v)])
    }
  } catch {
    // Not JSON: legacy rows stored headers as text.
    return [['headers', raw]]
  }
  return []
}

export function hasHeadersOrTls(capture: Capture): boolean {
  return (
    parseHeaders(capture.headers).length > 0 ||
    capture.tlsCertChain !== undefined ||
    capture.boundTls !== undefined ||
    capture.boundTlsAbsent !== undefined
  )
}

export type CertRole = 'Site' | 'Intermediate' | 'Root'

// A certificate's place in the chain (#1552), read from the chain alone: it is recorded leaf
// first, so position 0 is the site's, a later certificate that names itself as issuer is the
// root, and anything between is an intermediate. Nothing here checks a signature.
export function certRole(cert: TlsCertSummary, index: number): CertRole {
  if (index === 0) return 'Site'
  return cert.subject === cert.issuer ? 'Root' : 'Intermediate'
}

// What stands out about the site's certificate, by its own dates and names and the time it was
// fetched. A date that cannot be read says nothing.
export function certNotes(cert: TlsCertSummary, fetchedAt: string): string[] {
  const fetched = Date.parse(fetchedAt)
  return [
    Date.parse(cert.validTo) < fetched && 'The certificate had expired when it was fetched.',
    Date.parse(cert.validFrom) > fetched &&
      'The certificate was not valid yet when it was fetched.',
    cert.subject === cert.issuer && 'The certificate names itself as its issuer.'
  ].filter((note) => note !== false)
}

// The common name from a recorded distinguished name, for the card heading;
// the full name when there is no CN part.
export function commonName(name: string): string {
  const match = /(?:^|,\s*)CN=([^,]+)/.exec(name)
  return match ? match[1].trim() : name
}

const validity = ({ validFrom, validTo }: TlsCertSummary): string =>
  `${formatExactUtc(validFrom)} to ${formatExactUtc(validTo)}`

const HEADING = 'mb-1 text-[13px] font-semibold text-text-primary'

function SiteCertificate({ tls }: { tls: TlsCertChainResult }) {
  if ('error' in tls) {
    return (
      <p className="text-xs text-text-muted" data-testid="tls-error">
        Could not fetch the certificate from {tls.url} at {formatExactUtc(tls.refetchedAt)}:{' '}
        {tls.error}
      </p>
    )
  }
  const { chain } = tls
  const [site] = chain
  return (
    <div data-testid="tls-chain">
      <p className="mb-2 max-w-prose text-xs text-text-muted wrap-anywhere">
        Fetched from {tls.url} at {formatExactUtc(tls.refetchedAt)}, in a separate connection after
        the Capture. It does not show which certificate the captured page used.
      </p>
      {site && (
        <FactList>
          <Fact label="Name">{commonName(site.subject)}</Fact>
          <Fact label="Issuer">{commonName(site.issuer)}</Fact>
          <Fact label="Valid">{validity(site)}</Fact>
        </FactList>
      )}
      <div className="mt-2">
        <MoreDetails
          label={`Full chain (${chain.length} ${chain.length === 1 ? 'certificate' : 'certificates'})`}
          testId="tls-full-chain"
        >
          <ol className="space-y-3">
            {chain.map((cert, index) => (
              <li
                key={cert.fingerprint256}
                className="border-l-2 border-border pl-3"
                data-testid={`tls-cert-${index}`}
              >
                <p className="mb-1 font-medium text-text-primary" data-testid="tls-cert-role">
                  {certRole(cert, index)}
                </p>
                <FactList>
                  <Fact label="Subject">{cert.subject}</Fact>
                  <Fact label="Issuer">{cert.issuer}</Fact>
                  <Fact label="Valid">{validity(cert)}</Fact>
                  <Fact label="SHA-256 fingerprint" mono>
                    {cert.fingerprint256}
                  </Fact>
                </FactList>
              </li>
            ))}
          </ol>
        </MoreDetails>
      </div>
    </div>
  )
}

const SHOWN_CONNECTION_ROWS = new Set(['Protocol', 'Issuer', 'Valid'])

function PageConnection({ capture }: { capture: Capture }) {
  const read = useQuery(captureMethodFactsQueryOptions(capture.id))
  if (read.isPending) return <p className="text-xs text-text-muted">{READING_TEXT}</p>
  if (!read.isSuccess || read.data === null) {
    return <p className="text-xs text-text-muted">{UNREADABLE_TEXT}</p>
  }
  if (read.data.status === 'withheld') {
    return (
      <p className="text-xs text-danger-fg" data-testid="bound-tls-withheld">
        {WITHHELD_TEXT}
      </p>
    )
  }
  const facts = read.data.status === 'recorded' ? read.data.facts : {}
  if (!facts.boundTls) {
    return (
      <p className="text-xs">
        <FactValueText value={connectionValue(facts, capture.method === 'duplicate')} />
      </p>
    )
  }
  const rows = boundTlsRows(facts.boundTls)
  const list = (shown: boolean) => (
    <FactList>
      {rows
        .filter(([label]) => SHOWN_CONNECTION_ROWS.has(label) === shown)
        .map(([label, value]) => (
          <Fact key={label} label={label}>
            {value}
          </Fact>
        ))}
    </FactList>
  )
  return (
    <div data-testid="bound-tls-details">
      <p className="mb-2 text-xs text-text-muted">Reported by the browser during the Capture.</p>
      {list(true)}
      <div className="mt-2">
        <MoreDetails>{list(false)}</MoreDetails>
      </div>
    </div>
  )
}

export function HeadersTlsTab({ capture }: { capture: Capture }) {
  const headers = parseHeaders(capture.headers)
  const tls = capture.tlsCertChain
  const notes =
    tls && 'chain' in tls && tls.chain[0] ? certNotes(tls.chain[0], tls.refetchedAt) : []
  return (
    <div className="space-y-5 p-4" data-testid="headers-tls-tab">
      {(capture.httpStatus !== undefined || notes.length > 0) && (
        <div className="space-y-1 text-xs">
          {capture.httpStatus !== undefined && (
            <p className="font-medium text-text-primary" data-testid="http-status">
              HTTP {capture.httpStatus}
            </p>
          )}
          {notes.map((note) => (
            <p
              key={note}
              className="flex items-start gap-1.5 text-warning-fg"
              data-testid="tls-note"
            >
              <TriangleAlert aria-hidden size={12} className="mt-0.5 shrink-0" />
              {note}
            </p>
          ))}
        </div>
      )}
      <section data-testid="bound-tls">
        <h3 className={HEADING}>Page connection</h3>
        <PageConnection capture={capture} />
      </section>
      <section data-testid="tls-section">
        <h3 className={HEADING}>Site certificate</h3>
        {tls ? (
          <SiteCertificate tls={tls} />
        ) : (
          <p className="text-xs text-text-muted">
            No site certificate was fetched for this Capture.
          </p>
        )}
      </section>
      <section data-testid="response-headers">
        <h3 className={HEADING}>
          {headers.length > 0 ? `Response headers (${headers.length})` : 'Response headers'}
        </h3>
        {headers.length === 0 ? (
          <p className="max-w-prose text-xs text-text-muted">
            Not recorded here. If this Capture has a Transaction Record, the headers are in it, with
            Set-Cookie values replaced.
          </p>
        ) : (
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 font-mono text-[11px]">
            {headers.map(([name, value], index) => (
              // Indexed, not named: a response can repeat a header (`set-cookie`).
              <div key={`${index}-${name}`} className="contents">
                <dt className="text-text-muted">{name}</dt>
                <dd className="break-all text-text-secondary">{value}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>
    </div>
  )
}
