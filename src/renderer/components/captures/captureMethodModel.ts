import type { BoundTls, CaptureInventory, ScrollToLoadRecord } from '@shared/schemas'
import type {
  BoundTlsAbsence,
  Capture,
  CaptureMethodFacts,
  CaptureMethodRead,
  CredentialHeaderName,
  PDF_ABSENCE_REASONS,
  SCREENSHOT_ABSENCE_REASONS,
  ScrollToLoadOutcome,
  TRANSACTION_RECORD_ABSENCE_REASONS
} from '@shared/types'
import { formatBytes, formatStamp } from '@renderer/components/data/dataTableModel'

// What the "How it was taken" section of Capture details and the Bound TLS Details block of the
// Headers & TLS tab say about a Capture (#1816). The wording is the accepted drawing's
// (CaptureMethod.dc.html, pinned in the issue), and report.html's where the drawing has none.

export const CAPTURE_METHOD_DOCS_URL = 'https://docs.birdbrain.cc/docs/features#capture'

// The form of a fact the Capture did not record, apart from a recorded "None".
export const NOT_RECORDED_TEXT = 'Not recorded by this Capture'

export const WITHHELD_TEXT =
  "Withheld. No verified Manifest Entry matches this Capture's database record, so these records cannot be shown as signed."

export const READING_TEXT = 'Reading the signed record…'
export const UNREADABLE_TEXT = 'The signed record could not be read.'

export const TRANSACTION_RECORD_ABSENCE_TEXT: Record<
  (typeof TRANSACTION_RECORD_ABSENCE_REASONS)[number],
  string
> = {
  'not-taken': 'this build does not take one for this kind of Capture',
  failed: 'the recording failed. The page archive is unaffected',
  'page-not-recorded': 'the recording did not cover the page itself',
  'back-forward-cache':
    'the browser restored the page from its back-forward cache, so no request loaded it'
}

export const PDF_ABSENCE_TEXT: Record<(typeof PDF_ABSENCE_REASONS)[number], string> = {
  'not-taken': 'this build does not take one for this kind of Capture',
  failed: 'the browser failed to render one',
  'not-taken-passive': 'a Capture taken without a click takes none'
}

// The second one names the check box in Settings (CapturePreferences.tsx).
export const SCREENSHOT_ABSENCE_TEXT: Record<(typeof SCREENSHOT_ABSENCE_REASONS)[number], string> =
  {
    failed: 'Birdbrain tried to take one and stored none',
    'turned-off': 'the Capture screenshots setting was off'
  }

export const BOUND_TLS_ABSENCE_TEXT: Record<BoundTlsAbsence, string> = {
  'not-recorded': 'the browser recorded no connection for the page',
  'not-https': 'the page was not loaded over HTTPS',
  'from-cache': 'the browser served the page from its cache, over no connection',
  'not-reported': "the browser did not report the connection's details"
}

const HEADER_NAMES: Record<CredentialHeaderName, string> = {
  authorization: 'Authorization',
  cookie: 'Cookie',
  'proxy-authorization': 'Proxy-Authorization',
  'set-cookie': 'Set-Cookie'
}

const count = new Intl.NumberFormat('en-US')

// A recorded value, "None" included, or the form of a fact the Capture did not record.
export type FactValue = { recorded: true; text: string; detail?: string } | { recorded: false }

const recorded = (text: string, detail?: string): FactValue => ({ recorded: true, text, detail })
const NOT_RECORDED: FactValue = { recorded: false }

export interface TransactionRecordCounts {
  inView: string
  more: Array<[string, number]>
  notes: string[]
}

export interface FactRow {
  key: string
  label: string
  // The one statement of what the row shows, on the label's hover title.
  about: string
  value: FactValue
  counts?: TransactionRecordCounts
}

export type SummaryTone = 'clear' | 'gaps' | 'quiet'

export interface Summary {
  tone: SummaryTone
  text: string
}

export type CaptureMethodView =
  | { kind: 'withheld' }
  | { kind: 'unreadable' }
  | { kind: 'facts'; summary: Summary; rows: FactRow[] }

export function scrollToLoadText({
  requested,
  ran,
  outcome,
  endHeight,
  scrollLockLifted
}: ScrollToLoadRecord): string {
  if (!requested) return 'Not requested'
  const lock = scrollLockLifted ? 'lifted a scroll lock' : 'no scroll lock lifted'
  if (!ran) return scrollLockLifted ? `Did not run · ${lock}` : 'Did not run'
  const height = endHeight === undefined ? undefined : `${count.format(endHeight)} px`
  const endings: Record<ScrollToLoadOutcome, string> = {
    'nothing-to-scroll': 'the page did not scroll',
    'height-cap': `stopped at the height limit${height ? `, ${height}` : ''}`,
    'stopped-growing': `the page stopped growing${height ? ` at ${height}` : ''}`,
    'time-budget': `stopped when time ran out${height ? `, at ${height}` : ''}`
  }
  return `Ran · ${outcome ? endings[outcome] : 'no ending recorded'} · ${lock}`
}

export function egressText({ egressKind, egressLabel }: CaptureMethodFacts): string | undefined {
  if (egressKind === 'proxy') {
    return egressLabel
      ? `Birdbrain asked the browser to use the proxy "${egressLabel}"`
      : 'Birdbrain asked the browser to use a proxy'
  }
  if (egressKind === 'tor') {
    return `Birdbrain asked the browser to use Tor${egressLabel ? `, labelled "${egressLabel}"` : ''}`
  }
  return undefined
}

const ABOUT = {
  pageArchive: 'Whether the signed entry records the page archive, the MHTML file.',
  screenshot: "The screenshot's size, and whether it was scaled down, cut short or trimmed.",
  pdf: 'Whether the PDF is present, or why it is absent.',
  transactionRecord: 'Whether the Transaction Record is present, and the exchanges it lacks.',
  valuesReplaced: 'The credential headers the Transaction Record keeps without their values.',
  keptUnder: 'The size limits the Transaction Record was kept under.',
  scrollToLoad: 'Whether Scroll-to-load ran, and how it ended.',
  connection: 'The TLS connection that carried the page, as the browser summarised it.',
  egress: 'The Egress Birdbrain asked the browser to use, and the user agent it sent.',
  refetch: 'Whether the certificate chain was fetched again after the Capture.'
}

function transactionRecordCounts(
  record: Extract<CaptureInventory['transactionRecord'], { present: true }>
): TransactionRecordCounts {
  const { servedByServiceWorker, requestBodiesWithheld } = record
  const optional = (label: string, value: number | undefined): Array<[string, number]> =>
    value === undefined ? [] : [[label, value]]
  return {
    inView: `Failed ${count.format(record.failed)} · still in flight ${count.format(
      record.inFlight
    )} · body left out ${count.format(record.bodiesOmitted)}`,
    more: [
      ['Served from the cache', record.cached],
      ...optional('Served by a service worker', servedByServiceWorker),
      ['Cancelled', record.cancelled],
      ['Finished with no response', record.finishedWithoutResponse],
      ['Request body not handed over in full', record.incompleteRequestBodies],
      ...optional('Request body withheld', requestBodiesWithheld),
      ['WebSockets, messages not recorded', record.webSockets],
      ['Targets recorded', record.recordedTargets],
      ['Targets not recorded', record.unrecordedTargets]
    ],
    notes: record.httpCacheDisabled ? ['HTTP cache disabled on the recorded targets'] : []
  }
}

function inventoryRows(inventory: CaptureInventory | undefined): FactRow[] {
  if (!inventory) {
    return [
      { key: 'page-archive', label: 'Page archive', about: ABOUT.pageArchive, value: NOT_RECORDED },
      { key: 'screenshot', label: 'Screenshot', about: ABOUT.screenshot, value: NOT_RECORDED },
      { key: 'pdf', label: 'PDF', about: ABOUT.pdf, value: NOT_RECORDED },
      {
        key: 'transaction-record',
        label: 'Transaction Record',
        about: ABOUT.transactionRecord,
        value: NOT_RECORDED
      }
    ]
  }
  const { screenshot, pdf, transactionRecord } = inventory
  const flags = screenshot.present
    ? [
        screenshot.scaled && 'scaled down',
        screenshot.truncated && 'cut short',
        screenshot.trimmed && 'trailing background trimmed'
      ].filter((flag): flag is string => typeof flag === 'string')
    : []
  const rows: FactRow[] = [
    {
      key: 'page-archive',
      label: 'Page archive',
      about: ABOUT.pageArchive,
      value: recorded('Present')
    },
    {
      key: 'screenshot',
      label: 'Screenshot',
      about: ABOUT.screenshot,
      value: screenshot.present
        ? recorded(
            ['Present', ...flags].join(', '),
            `${count.format(screenshot.width)} × ${count.format(screenshot.height)} px of a ${count.format(
              screenshot.contentWidth
            )} × ${count.format(screenshot.contentHeight)} page`
          )
        : recorded('Absent', SCREENSHOT_ABSENCE_TEXT[screenshot.reason])
    },
    {
      key: 'pdf',
      label: 'PDF',
      about: ABOUT.pdf,
      value: pdf.present ? recorded('Present') : recorded('Absent', PDF_ABSENCE_TEXT[pdf.reason])
    }
  ]
  if (!transactionRecord.present) {
    rows.push({
      key: 'transaction-record',
      label: 'Transaction Record',
      about: ABOUT.transactionRecord,
      value: recorded('Absent', TRANSACTION_RECORD_ABSENCE_TEXT[transactionRecord.reason])
    })
    return rows
  }
  const { exchanges, replacedHeaders, budget } = transactionRecord
  rows.push(
    {
      key: 'transaction-record',
      label: 'Transaction Record',
      about: ABOUT.transactionRecord,
      value: recorded(
        'Present',
        `${count.format(exchanges)} ${exchanges === 1 ? 'response' : 'responses'}`
      ),
      counts: transactionRecordCounts(transactionRecord)
    },
    {
      key: 'values-replaced',
      label: 'Values replaced',
      about: ABOUT.valuesReplaced,
      value: recorded(
        replacedHeaders.length > 0
          ? replacedHeaders.map((name) => HEADER_NAMES[name]).join(', ')
          : 'None'
      )
    },
    {
      key: 'kept-under',
      label: 'Kept under',
      about: ABOUT.keptUnder,
      value: recorded(
        `${formatBytes(budget.totalBytes)} in all, ${formatBytes(budget.resourceBytes)} per body`
      )
    }
  )
  return rows
}

export function connectionValue(facts: CaptureMethodFacts, duplicate: boolean): FactValue {
  const { boundTls, boundTlsAbsent } = facts
  if (boundTls) return recorded(boundTls.protocol, "details in the Data screen's Headers & TLS tab")
  if (boundTlsAbsent) return recorded('None', BOUND_TLS_ABSENCE_TEXT[boundTlsAbsent])
  if (duplicate) return recorded('None', 'a Duplicate observes nothing')
  return NOT_RECORDED
}

export function factRows(facts: CaptureMethodFacts, duplicate: boolean): FactRow[] {
  const egress = egressText(facts)
  const rows: FactRow[] = [
    ...inventoryRows(facts.inventory),
    {
      key: 'scroll-to-load',
      label: 'Scroll-to-load',
      about: ABOUT.scrollToLoad,
      value: facts.scrollToLoad ? recorded(scrollToLoadText(facts.scrollToLoad)) : NOT_RECORDED
    },
    {
      key: 'connection',
      label: 'Connection',
      about: ABOUT.connection,
      value: connectionValue(facts, duplicate)
    },
    {
      key: 'egress',
      label: 'Egress',
      about: ABOUT.egress,
      value: egress
        ? recorded(egress, facts.userAgent ? `user agent sent: ${facts.userAgent}` : undefined)
        : NOT_RECORDED
    }
  ]
  if (facts.tlsSkipped === 'egress-not-direct') {
    rows.push({
      key: 'certificate-refetch',
      label: 'Certificate re-fetch',
      about: ABOUT.refetch,
      value: recorded('Skipped', 'the Egress was not Direct')
    })
  }
  return rows
}

// The gaps an Operator would not expect (the accepted answer to the brief's question 2): a
// scaled or cut screenshot, an absent file, and failed or in-flight responses. Cancelled and
// cached responses never reach it.
export function inventoryGaps({ screenshot, transactionRecord, pdf }: CaptureInventory): string[] {
  const gaps: string[] = []
  const cuts = [
    screenshot.present && screenshot.scaled && 'scaled down',
    screenshot.present && screenshot.truncated && 'cut short'
  ].filter((cut): cut is string => typeof cut === 'string')
  if (cuts.length > 0) gaps.push(`Screenshot ${cuts.join(' and ')}`)
  if (!screenshot.present) gaps.push('no screenshot')
  if (!transactionRecord.present) gaps.push('no Transaction Record')
  if (!pdf.present) gaps.push('no PDF')
  if (transactionRecord.present) {
    const missing = transactionRecord.failed + transactionRecord.inFlight
    if (missing > 0) {
      gaps.push(
        `${count.format(missing)} ${missing === 1 ? 'response' : 'responses'} not recorded in full`
      )
    }
  }
  return gaps
}

export const NOTHING_MISSING_TEXT = 'Page archive, screenshot, Transaction Record and PDF present.'

function summaryOf(
  capture: Capture,
  read: Exclude<CaptureMethodRead, { status: 'withheld' }>,
  sourceCitation: string | undefined
): Summary {
  if (read.status === 'no-entry') {
    return { tone: 'quiet', text: 'This Capture predates these records.' }
  }
  if (capture.method === 'extension') {
    return { tone: 'quiet', text: 'Extension Captures do not record how they were taken.' }
  }
  if (capture.method === 'duplicate') {
    const source = sourceCitation ? `Capture ${sourceCitation}'s` : "the source Capture's"
    return {
      tone: 'clear',
      text: `Files, Scroll-to-load and Egress are ${source}. No Bound TLS Details: a Duplicate observes nothing.`
    }
  }
  const { inventory } = read.facts
  if (!inventory) return { tone: 'quiet', text: 'This Capture predates these records.' }
  const gaps = inventoryGaps(inventory)
  return gaps.length > 0
    ? { tone: 'gaps', text: gaps.join(' · ') }
    : { tone: 'clear', text: NOTHING_MISSING_TEXT }
}

export function captureMethodView(
  capture: Capture,
  read: CaptureMethodRead | null,
  sourceCitation?: string
): CaptureMethodView {
  if (read === null) return { kind: 'unreadable' }
  if (read.status === 'withheld') return { kind: 'withheld' }
  const facts = read.status === 'recorded' ? read.facts : {}
  return {
    kind: 'facts',
    summary: summaryOf(capture, read, sourceCitation),
    rows: factRows(facts, capture.method === 'duplicate')
  }
}

// The Bound TLS Details as the Headers & TLS tab lists them, report.html's fields in the
// drawing's order.
export function boundTlsRows(tls: BoundTls): Array<[string, string]> {
  const keyExchange = tls.keyExchange || 'not applicable, as the browser reported it'
  return [
    ['Protocol', tls.protocol],
    [
      'Key exchange',
      `${keyExchange}${tls.keyExchangeGroup ? `, group ${tls.keyExchangeGroup}` : ''}`
    ],
    ['Cipher', `${tls.cipher}${tls.mac ? `, MAC ${tls.mac}` : ''}`],
    ['Subject', tls.subjectName],
    ['Alternative names', tls.sanList.length > 0 ? tls.sanList.join(', ') : 'None'],
    ['Issuer', tls.issuer],
    ['Valid', `${formatStamp(tls.validFrom)} to ${formatStamp(tls.validTo)} UTC`]
  ]
}
