// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import {
  BOUND_TLS_ABSENCES,
  CREDENTIAL_HEADER_NAMES,
  PDF_ABSENCE_REASONS,
  SCROLL_TO_LOAD_OUTCOMES,
  SCREENSHOT_ABSENCE_REASONS,
  TRANSACTION_RECORD_ABSENCE_REASONS,
  type Capture,
  type CaptureMethodFacts,
  type CaptureMethodRead
} from '@shared/types'
import { CaptureInventorySchema, type CaptureInventory } from '@shared/schemas'
import { CaptureMethodSection } from '@renderer/components/captures/CaptureMethodSection'
import {
  captureMethodView,
  factRows,
  inventoryGaps,
  scrollToLoadText
} from '@renderer/components/captures/captureMethodModel'
import { fakeBridge } from '../renderer/fakeBridge'
import {
  BOUND_TLS_ABSENCE_WORDING,
  NOTHING_MISSING_WORDING as NOTHING_MISSING_TEXT,
  NOT_RECORDED_WORDING as NOT_RECORDED_TEXT,
  PDF_ABSENCE_WORDING,
  SCREENSHOT_ABSENCE_WORDING,
  SCROLL_TO_LOAD_WORDING,
  TRANSACTION_RECORD_ABSENCE_WORDING,
  WITHHELD_WORDING as WITHHELD_TEXT
} from '../helpers/captureMethodWording'

// The "How it was taken" section of Capture details (#1816), against the accepted drawing's
// frames. The reason lists are iterated against the wording the helper writes out, so a reason
// added to the schema fails here until it has wording.

const INVENTORY = CaptureInventorySchema.parse({
  mhtml: { present: true, pinnedImages: 2, pinnedImagesNotLoaded: 0 },
  transactionRecord: {
    present: true,
    exchanges: 318,
    cached: 14,
    cancelled: 6,
    failed: 0,
    inFlight: 0,
    finishedWithoutResponse: 1,
    bodiesOmitted: 0,
    incompleteRequestBodies: 2,
    webSockets: 1,
    recordedTargets: 4,
    unrecordedTargets: 0,
    replacedHeaders: ['authorization', 'cookie'],
    budget: { totalBytes: 64 * 1024 * 1024, resourceBytes: 8 * 1024 * 1024 }
  },
  screenshot: {
    present: true,
    scaled: false,
    truncated: false,
    trimmed: false,
    contentWidth: 1440,
    contentHeight: 9000,
    width: 1440,
    height: 9000
  },
  pdf: { present: true, afterCollection: true }
})

const DETAILED_COUNTS = {
  failed: 2,
  inFlight: 3,
  bodiesOmitted: 5,
  cached: 7,
  cancelled: 11,
  finishedWithoutResponse: 13,
  incompleteRequestBodies: 17,
  webSockets: 19,
  recordedTargets: 23,
  unrecordedTargets: 29,
  servedByServiceWorker: 31,
  requestBodiesWithheld: 37,
  httpCacheDisabled: true
} as const

function withInventory(patch: (inventory: CaptureInventory) => void): CaptureInventory {
  const copy = structuredClone(INVENTORY)
  patch(copy)
  return CaptureInventorySchema.parse(copy)
}

const FACTS: CaptureMethodFacts = {
  inventory: INVENTORY,
  scrollToLoad: {
    requested: true,
    ran: true,
    outcome: 'height-cap',
    endHeight: 16000,
    scrollLockLifted: true
  },
  boundTls: {
    protocol: 'TLS 1.3',
    keyExchange: '',
    keyExchangeGroup: 'X25519',
    cipher: 'AES_128_GCM',
    subjectName: 'ferrylog.example',
    sanList: ['ferrylog.example'],
    issuer: 'Example Issuing CA R3',
    validFrom: '2026-10-02T00:00:00.000Z',
    validTo: '2026-12-31T00:00:00.000Z',
    signedCertificateTimestampList: [],
    certificateTransparencyCompliance: 'compliant',
    encryptedClientHello: false
  },
  egressKind: 'proxy',
  egressLabel: 'Harbor proxy, Amsterdam exit, rotating residential pool',
  userAgent: 'Mozilla/5.0 Electron/39',
  tlsSkipped: 'egress-not-direct'
}

const capture = (over: Partial<Capture> = {}): Capture => ({
  id: 'cap-1',
  caseId: 'case-1',
  url: 'https://ferrylog.example/notice',
  title: 'Notice',
  hash: 'h',
  timestamp: '2026-12-01T10:00:00.000Z',
  createdAt: '2026-12-01T10:00:01.000Z',
  format: 'mhtml',
  method: 'background',
  manifestIndex: 3,
  ...over
})

const recorded = (facts: CaptureMethodFacts): CaptureMethodRead => ({ status: 'recorded', facts })

function rowValue(view: ReturnType<typeof captureMethodView>, key: string) {
  if (view.kind !== 'facts') throw new Error(`no rows in a ${view.kind} view`)
  const row = view.rows.find((candidate) => candidate.key === key)
  if (!row) throw new Error(`no ${key} row`)
  return row.value
}

describe('captureMethodModel wording', () => {
  it.each(TRANSACTION_RECORD_ABSENCE_REASONS)(
    'words an absent Transaction Record for %s',
    (reason) => {
      const facts = {
        inventory: withInventory((i) => {
          i.transactionRecord = { present: false, reason }
        })
      }
      expect(rowValue(captureMethodView(capture(), recorded(facts)), 'transaction-record')).toEqual(
        {
          recorded: true,
          text: 'Absent',
          detail: TRANSACTION_RECORD_ABSENCE_WORDING[reason]
        }
      )
    }
  )

  it.each(PDF_ABSENCE_REASONS)('words an absent PDF for %s', (reason) => {
    const facts = {
      inventory: withInventory((i) => {
        i.pdf = { present: false, reason }
      })
    }
    expect(rowValue(captureMethodView(capture(), recorded(facts)), 'pdf')).toEqual({
      recorded: true,
      text: 'Absent',
      detail: PDF_ABSENCE_WORDING[reason]
    })
  })

  it.each(SCROLL_TO_LOAD_OUTCOMES)('words a Scroll-to-load that ended with %s', (outcome) => {
    const text = scrollToLoadText({
      requested: true,
      ran: true,
      outcome,
      endHeight: 8420,
      scrollLockLifted: false
    })
    expect(text).toBe(SCROLL_TO_LOAD_WORDING[outcome])
  })

  // #2380: only a `companion` Capture, or a Duplicate of one, records the phase as not requested.
  it('says a phase nobody asked for was not requested', () => {
    expect(scrollToLoadText({ requested: false, ran: false, scrollLockLifted: false })).toBe(
      'Not requested'
    )
  })

  it("states each ending in the drawing's words", () => {
    const at = (outcome: (typeof SCROLL_TO_LOAD_OUTCOMES)[number]) =>
      scrollToLoadText({
        requested: true,
        ran: true,
        outcome,
        endHeight: 16000,
        scrollLockLifted: true
      })
    expect(at('nothing-to-scroll')).toBe('Ran · the page did not scroll · lifted a scroll lock')
    expect(at('height-cap')).toBe(
      'Ran · stopped at the height limit, 16,000 px · lifted a scroll lock'
    )
    expect(at('stopped-growing')).toBe(
      'Ran · the page stopped growing at 16,000 px · lifted a scroll lock'
    )
    expect(at('time-budget')).toBe(
      'Ran · stopped when time ran out, at 16,000 px · lifted a scroll lock'
    )
  })

  it('states a Scroll-to-load that did not run', () => {
    expect(scrollToLoadText({ requested: true, ran: false, scrollLockLifted: false })).toBe(
      'Did not run'
    )
    expect(scrollToLoadText({ requested: true, ran: false, scrollLockLifted: true })).toBe(
      'Did not run · lifted a scroll lock'
    )
  })

  it.each(BOUND_TLS_ABSENCES)(
    'words absent Bound TLS Details for %s, as a recorded None',
    (absence) => {
      const view = captureMethodView(capture(), recorded({ boundTlsAbsent: absence }))
      expect(rowValue(view, 'connection')).toEqual({
        recorded: true,
        text: 'None',
        detail: BOUND_TLS_ABSENCE_WORDING[absence]
      })
    }
  )

  it('never calls the Transaction Record complete', () => {
    const view = captureMethodView(capture(), recorded(FACTS))
    expect(JSON.stringify(view)).not.toMatch(/complete/i)
  })
})

describe('captureMethodView', () => {
  it.each([1, 318])('states the number of recorded responses for %i exchanges', (exchanges) => {
    const inventory = withInventory((i) => {
      if (!i.transactionRecord.present) throw new Error('Expected the fixture Transaction Record')
      i.transactionRecord.exchanges = exchanges
    })
    expect(
      rowValue(captureMethodView(capture(), recorded({ inventory })), 'transaction-record')
    ).toEqual({
      recorded: true,
      text: 'Present',
      detail: exchanges === 1 ? '1 response' : '318 responses'
    })
  })

  it('states the distinct total and per-body Transaction Record limits', () => {
    expect(rowValue(captureMethodView(capture(), recorded(FACTS)), 'kept-under')).toEqual({
      recorded: true,
      text: '64 MB in all, 8.0 MB per body'
    })
  })

  it('shows the nothing-missing line when the only non-zero counts are cancelled and cached', () => {
    const view = captureMethodView(capture(), recorded(FACTS))
    expect(view).toMatchObject({
      kind: 'facts',
      summary: { tone: 'clear', text: NOTHING_MISSING_TEXT }
    })
  })

  it('names a cut and scaled screenshot, an absent file, and failed or in-flight responses', () => {
    const inventory = withInventory((i) => {
      if (!i.screenshot.present) throw new Error('Expected the fixture screenshot')
      i.screenshot.truncated = true
      i.screenshot.scaled = true
      i.pdf = { present: false, reason: 'failed' }
      if (i.transactionRecord.present) {
        i.transactionRecord.failed = 9
        i.transactionRecord.inFlight = 3
        i.transactionRecord.bodiesOmitted = 30
      }
    })
    expect(inventoryGaps(inventory)).toEqual([
      'Screenshot scaled down and cut short',
      'no PDF',
      '12 responses not recorded in full'
    ])
  })

  it('names no gap for a screenshot that only had its trailing background trimmed', () => {
    const inventory = withInventory((i) => {
      if (!i.screenshot.present) throw new Error('Expected the fixture screenshot')
      i.screenshot.trimmed = true
    })
    expect(inventoryGaps(inventory)).toEqual([])
    expect(captureMethodView(capture(), recorded({ inventory }))).toMatchObject({
      summary: { tone: 'clear', text: NOTHING_MISSING_TEXT }
    })
  })

  it('names an absent Transaction Record as a gap', () => {
    const inventory = withInventory((i) => {
      i.transactionRecord = { present: false, reason: 'failed' }
    })
    expect(inventoryGaps(inventory)).toEqual(['no Transaction Record'])
  })

  it('names one missing response in the singular', () => {
    const inventory = withInventory((i) => {
      if (!i.transactionRecord.present) throw new Error('Expected the fixture Transaction Record')
      i.transactionRecord.failed = 1
    })
    expect(inventoryGaps(inventory)).toEqual(['1 response not recorded in full'])
  })

  it.each([
    [false, false, false, 'Present'],
    [true, false, false, 'Present, scaled down'],
    [false, true, false, 'Present, cut short'],
    [false, false, true, 'Present, trailing background trimmed'],
    [true, true, false, 'Present, scaled down, cut short'],
    [true, false, true, 'Present, scaled down, trailing background trimmed'],
    [false, true, true, 'Present, cut short, trailing background trimmed'],
    [true, true, true, 'Present, scaled down, cut short, trailing background trimmed']
  ] as const)(
    'states screenshot dimensions and only recorded flags for scaled=%s, cut=%s, trimmed=%s',
    (scaled, truncated, trimmed, text) => {
      const inventory = withInventory((i) => {
        if (!i.screenshot.present) throw new Error('Expected the fixture screenshot')
        i.screenshot = {
          ...i.screenshot,
          scaled,
          truncated,
          trimmed,
          width: 720,
          height: 4000,
          contentWidth: 1440,
          contentHeight: 9000
        }
      })
      expect(rowValue(captureMethodView(capture(), recorded({ inventory })), 'screenshot')).toEqual(
        {
          recorded: true,
          text,
          detail: '720 × 4,000 px of a 1,440 × 9,000 page'
        }
      )
    }
  )

  it.each(SCREENSHOT_ABSENCE_REASONS)(
    'words a screenshot absent because %s, without dimensions',
    (reason) => {
      const inventory = withInventory((i) => {
        i.screenshot = { present: false, reason }
      })
      const view = captureMethodView(capture(), recorded({ inventory }))
      expect(view).toMatchObject({
        summary: { tone: 'gaps', text: 'no screenshot' }
      })
      expect(factRows({ inventory }, false).find(({ key }) => key === 'screenshot')?.value).toEqual(
        {
          recorded: true,
          text: 'Absent',
          detail: SCREENSHOT_ABSENCE_WORDING[reason]
        }
      )
    }
  )

  it('lists the replaced credential headers by name, and a recorded None when there are none', () => {
    const inventory = withInventory((i) => {
      if (!i.transactionRecord.present) throw new Error('Expected the fixture Transaction Record')
      i.transactionRecord.replacedHeaders = [...CREDENTIAL_HEADER_NAMES]
    })
    expect(
      rowValue(captureMethodView(capture(), recorded({ inventory })), 'values-replaced')
    ).toEqual({
      recorded: true,
      text: 'Authorization, Cookie, Proxy-Authorization, Set-Cookie',
      detail: undefined
    })
    const none = withInventory((i) => {
      if (i.transactionRecord.present) i.transactionRecord.replacedHeaders = []
    })
    expect(
      rowValue(captureMethodView(capture(), recorded({ inventory: none })), 'values-replaced')
    ).toMatchObject({
      text: 'None'
    })
  })

  it('states what Birdbrain asked the browser to do, with the label and the user agent sent', () => {
    const view = captureMethodView(capture(), recorded(FACTS))
    expect(rowValue(view, 'egress')).toEqual({
      recorded: true,
      text: 'Birdbrain asked the browser to use the proxy "Harbor proxy, Amsterdam exit, rotating residential pool"',
      detail: 'user agent sent: Mozilla/5.0 Electron/39'
    })
    expect(rowValue(view, 'certificate-refetch')).toEqual({
      recorded: true,
      text: 'Skipped',
      detail: 'the Egress was not Direct'
    })
    const tor = captureMethodView(capture(), recorded({ egressKind: 'tor', egressLabel: 'Relay' }))
    expect(rowValue(tor, 'egress')).toMatchObject({
      text: 'Birdbrain asked the browser to use Tor, labelled "Relay"'
    })
    const unlabelled = captureMethodView(capture(), recorded({ egressKind: 'proxy' }))
    expect(rowValue(unlabelled, 'egress')).toMatchObject({
      text: 'Birdbrain asked the browser to use a proxy'
    })
  })

  it("gives a Duplicate its source's facts and a recorded None for Bound TLS Details", () => {
    const { inventory, scrollToLoad, egressKind, egressLabel } = FACTS
    const view = captureMethodView(
      capture({ method: 'duplicate', duplicateOfCaptureId: 'src' }),
      recorded({ inventory, scrollToLoad, egressKind, egressLabel }),
      '12'
    )
    expect(view).toMatchObject({
      summary: {
        text: "Files, Scroll-to-load and Egress are Capture 12's. No Bound TLS Details: a Duplicate observes nothing."
      }
    })
    expect(rowValue(view, 'connection')).toEqual({
      recorded: true,
      text: 'None',
      detail: 'a Duplicate observes nothing'
    })
    expect(rowValue(view, 'transaction-record')).toMatchObject({ recorded: true, text: 'Present' })
  })

  it('shows an extension Capture as not recording any fact, apart from a skipped re-fetch', () => {
    const view = captureMethodView(
      capture({ method: 'extension' }),
      recorded({ tlsSkipped: 'egress-not-direct' })
    )
    expect(view).toMatchObject({
      summary: { tone: 'quiet', text: 'Extension Captures do not record how they were taken.' }
    })
    if (view.kind !== 'facts') throw new Error('expected facts')
    const refetch = view.rows.filter((row) => row.value.recorded)
    expect(refetch.map((row) => row.key)).toEqual(['certificate-refetch'])
    expect(view.rows.length).toBeGreaterThan(1)
  })

  it('shows a legacy Capture as predating these records, with no fact recorded', () => {
    const view = captureMethodView(capture({ format: 'html', manifestIndex: undefined }), {
      status: 'no-entry'
    })
    expect(view).toMatchObject({
      summary: { tone: 'quiet', text: 'This Capture predates these records.' }
    })
    if (view.kind !== 'facts') throw new Error('expected facts')
    expect(view.rows.every((row) => !row.value.recorded)).toBe(true)
  })

  it('withholds the facts when the chain did not verify', () => {
    expect(captureMethodView(capture(), { status: 'withheld' })).toEqual({ kind: 'withheld' })
  })

  it('reads an unknown Capture as unreadable', () => {
    expect(captureMethodView(capture(), null)).toEqual({ kind: 'unreadable' })
  })

  it('keeps failed, in flight and body left out in view, and the other counts behind a disclosure', () => {
    const inventory = withInventory((i) => {
      if (!i.transactionRecord.present) throw new Error('Expected the fixture Transaction Record')
      Object.assign(i.transactionRecord, DETAILED_COUNTS)
    })
    const rows = factRows({ inventory }, false)
    const record = rows.find((row) => row.key === 'transaction-record')
    expect(record?.counts).toEqual({
      inView: 'Failed 2 · still in flight 3 · body left out 5',
      more: [
        ['Served from the cache', 7],
        ['Served by a service worker', 31],
        ['Cancelled', 11],
        ['Finished with no response', 13],
        ['Request body not handed over in full', 17],
        ['Request body withheld', 37],
        ['WebSockets, messages not recorded', 19],
        ['Targets recorded', 23],
        ['Targets not recorded', 29]
      ],
      notes: ['HTTP cache disabled on the recorded targets']
    })
  })

  it('omits optional counts and the cache note when the signed entry records neither', () => {
    const record = factRows(FACTS, false).find((row) => row.key === 'transaction-record')
    expect(record?.counts).toEqual({
      inView: 'Failed 0 · still in flight 0 · body left out 0',
      more: [
        ['Served from the cache', 14],
        ['Cancelled', 6],
        ['Finished with no response', 1],
        ['Request body not handed over in full', 2],
        ['WebSockets, messages not recorded', 1],
        ['Targets recorded', 4],
        ['Targets not recorded', 0]
      ],
      notes: []
    })
  })
})

let client: QueryClient
let getMethodFacts: ReturnType<typeof vi.fn>
let list: ReturnType<typeof vi.fn>

function renderSection(c: Capture, onShowCustody = vi.fn()) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const mounted = client
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={mounted}>{children}</QueryClientProvider>
  }
  render(<CaptureMethodSection capture={c} caseId="case-1" onShowCustody={onShowCustody} />, {
    wrapper: Wrapper
  })
  return onShowCustody
}

beforeEach(() => {
  getMethodFacts = vi.fn(async (): Promise<CaptureMethodRead | null> => recorded(FACTS))
  list = vi.fn(async () => [capture({ id: 'src', exhibitCitation: '12' })])
  fakeBridge({ captures: { getMethodFacts, list } })
})

afterEach(() => cleanup())

describe('CaptureMethodSection', () => {
  it('shows one line at rest and the facts when opened', async () => {
    renderSection(capture())
    const summary = await screen.findByText(NOTHING_MISSING_TEXT)
    expect(summary.closest('[data-tone]')?.getAttribute('data-tone')).toBe('clear')
    expect(screen.queryByTestId('capture-method-body')).toBeNull()
    expect(getMethodFacts).toHaveBeenCalledWith('cap-1')

    fireEvent.click(screen.getByTestId('capture-method-toggle'))
    const body = screen.getByTestId('capture-method-body')
    expect(within(body).getByTestId('capture-method-row-egress').textContent).toContain(
      'Harbor proxy, Amsterdam exit, rotating residential pool'
    )
    expect(within(body).getByTestId('capture-method-row-connection').textContent).toBe(
      "ConnectionTLS 1.3 · details in the Data screen's Headers & TLS tab"
    )
    expect(within(body).getByTestId('capture-method-row-scroll-to-load').textContent).toContain(
      'stopped at the height limit, 16,000 px'
    )
  })

  it('opens the other counts behind their disclosure', async () => {
    getMethodFacts.mockResolvedValue(
      recorded({
        ...FACTS,
        inventory: withInventory((i) => {
          if (!i.transactionRecord.present)
            throw new Error('Expected the fixture Transaction Record')
          Object.assign(i.transactionRecord, DETAILED_COUNTS)
        })
      })
    )
    renderSection(capture())
    fireEvent.click(await screen.findByTestId('capture-method-toggle'))
    expect(screen.getByTestId('capture-method-counts-in-view').textContent).toBe(
      'Failed 2 · still in flight 3 · body left out 5'
    )
    expect(screen.queryByTestId('capture-method-more-counts')).toBeNull()
    const more = screen.getByTestId('capture-method-more-toggle')
    expect(more.textContent).toBe('9 more counts')
    fireEvent.click(more)
    expect(
      within(screen.getByTestId('capture-method-more-counts'))
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual([
      'Served from the cache 7',
      'Served by a service worker 31',
      'Cancelled 11',
      'Finished with no response 13',
      'Request body not handed over in full 17',
      'Request body withheld 37',
      'WebSockets, messages not recorded 19',
      'Targets recorded 23',
      'Targets not recorded 29',
      'HTTP cache disabled on the recorded targets'
    ])
    expect(screen.getByTestId('capture-method-section').textContent).not.toMatch(/\bcomplete\b/i)
    expect(more.textContent).toBe('Fewer counts')
  })

  it('tells a recorded None from a fact the Capture did not record, by test id', async () => {
    getMethodFacts.mockResolvedValue(
      recorded({ inventory: INVENTORY, boundTlsAbsent: 'not-https' })
    )
    renderSection(capture())
    fireEvent.click(await screen.findByTestId('capture-method-toggle'))
    const connection = screen.getByTestId('capture-method-row-connection')
    expect(within(connection).getByTestId('fact-recorded').textContent).toBe(
      'None · the page was not loaded over HTTPS'
    )
    const egress = screen.getByTestId('capture-method-row-egress')
    expect(within(egress).getByTestId('fact-not-recorded').textContent).toBe(NOT_RECORDED_TEXT)
    expect(within(egress).queryByTestId('fact-recorded')).toBeNull()
  })

  it('names the gaps with a ring at rest', async () => {
    getMethodFacts.mockResolvedValue(
      recorded({
        inventory: withInventory((i) => {
          if (!i.screenshot.present) throw new Error('Expected the fixture screenshot')
          i.screenshot.truncated = true
        })
      })
    )
    renderSection(capture())
    const summary = await screen.findByText('Screenshot cut short')
    const line = summary.closest('[data-tone]')
    expect(line?.getAttribute('data-tone')).toBe('gaps')
    expect(line?.querySelector('.border-warning-mark')).not.toBeNull()
  })

  it('draws no ring when nothing is missing', async () => {
    renderSection(capture())
    const line = (await screen.findByText(NOTHING_MISSING_TEXT)).closest('[data-tone]')
    expect(line?.querySelector('.border-warning-mark')).toBeNull()
  })

  it('opens and closes the section from its chevron', async () => {
    renderSection(capture())
    fireEvent.click(await screen.findByRole('button', { name: 'Expand how it was taken' }))
    expect(screen.getByTestId('capture-method-body')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Collapse how it was taken' }))
    expect(screen.queryByTestId('capture-method-body')).toBeNull()
  })

  it('withholds every value when the chain did not verify, and links to the verification result', async () => {
    getMethodFacts.mockResolvedValue({ status: 'withheld' })
    const onShowCustody = renderSection(capture())
    expect(await screen.findByText(WITHHELD_TEXT)).toBeTruthy()
    expect(screen.queryByTestId('fact-recorded')).toBeNull()
    expect(screen.getByTestId('capture-method-toggle')).toHaveProperty('disabled', true)
    expect(
      screen.queryByRole('button', { name: /^(Expand|Collapse) how it was taken$/ })
    ).toBeNull()
    fireEvent.click(screen.getByTestId('capture-method-show-custody'))
    expect(onShowCustody).toHaveBeenCalledTimes(1)
  })

  it("names a Duplicate's source by its citation", async () => {
    renderSection(capture({ method: 'duplicate', duplicateOfCaptureId: 'src' }))
    expect(
      await screen.findByText(
        "Files, Scroll-to-load and Egress are Capture 12's. No Bound TLS Details: a Duplicate observes nothing."
      )
    ).toBeTruthy()
  })

  it('states a read that failed', async () => {
    getMethodFacts.mockRejectedValue(new Error('no'))
    renderSection(capture())
    expect(await screen.findByText('The signed record could not be read.')).toBeTruthy()
  })

  it('links the section head to the docs page that explains these facts', async () => {
    renderSection(capture())
    const link = await screen.findByTestId('capture-method-docs-link')
    expect(link.getAttribute('href')).toBe('https://docs.birdbrain.cc/docs/features#capture')
    expect(link.getAttribute('target')).toBe('_blank')
  })

  it('gives each row one statement of what it shows', async () => {
    renderSection(capture())
    fireEvent.click(await screen.findByTestId('capture-method-toggle'))
    for (const row of screen.getAllByTestId(/^capture-method-row-/)) {
      const title = row.firstElementChild?.getAttribute('title') ?? ''
      expect(title).toMatch(/^[^.]+\.$/)
    }
  })
})
