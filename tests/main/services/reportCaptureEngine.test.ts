/**
 * report.html states the capture engine's fields from the signed entry (the
 * capture engine plan's Step 5, #1927). Nothing in the app writes the fields
 * yet, so every entry here is hand-made: the step 1 fixtures, signed through
 * the same chain builder the package tests use.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { resolveExportCaptureEngine, resolveExportLinkSources } from '@main/services/export'
import { readManifestSnapshot } from '@main/services/manifest'
import {
  buildHtmlReport,
  resolveCaptureEngineFacts,
  resolveLinkSources,
  type CaptureEngineEntry,
  type ReportData
} from '@main/services/reportHtml'
import { ManifestEntrySchema, type ManifestEntry } from '@shared/schemas'
import type { Capture, ExportOptions } from '@shared/types'
import type { SharedCaseVerifyResult } from '@shared/verify'
import { buildSignedChain } from '../../helpers/egressPackage'
import {
  ENGINE_BOUND_TLS,
  ENGINE_CAPTURE_ID,
  ENGINE_CASE_ID,
  ENGINE_HASHES,
  ENGINE_INVENTORY,
  ENGINE_SCROLL_TO_LOAD,
  engineCaptureEntry,
  engineFields
} from '../../helpers/captureEnginePackage'
import {
  LAUNCHED_INVENTORY,
  LAUNCHED_TRANSACTION_RECORD,
  PASSIVE_INVENTORY
} from '../../helpers/launchedBrowser'
import {
  SCREENSHOT_FAILED,
  SCREENSHOT_TURNED_OFF,
  companionFields,
  companionFieldsWithout
} from '../../helpers/companion'

const OPTIONS: ExportOptions = {
  format: 'zip',
  exportClass: 'evidence',
  include: {
    captures: true,
    screenshots: false,
    auditTrail: true,
    notes: false,
    annotations: 'none'
  },
  outputPath: '/tmp/unused.zip'
}

function capture(overrides: Partial<Capture> = {}): Capture {
  return {
    id: ENGINE_CAPTURE_ID,
    caseId: ENGINE_CASE_ID,
    url: 'https://example.com/page',
    title: 'Page',
    hash: ENGINE_HASHES.page,
    timestamp: '2026-10-18T12:00:00.000Z',
    createdAt: '2026-10-18T12:00:00.000Z',
    format: 'mhtml',
    method: 'background',
    screenshotHash: ENGINE_HASHES.screenshot,
    ...overrides
  }
}

function reportData(captures: Capture[], extra: Partial<ReportData> = {}): ReportData {
  return {
    caseId: ENGINE_CASE_ID,
    caseName: 'Engine Case',
    dateRange: null,
    exportTimestamp: '2026-10-18T12:30:00.000Z',
    captures,
    verifications: [],
    screenshots: new Map(),
    annotations: new Map(),
    installationId: 'install-1',
    operatorName: 'Casey Operator',
    operatorRole: '',
    operatorOrganization: '',
    tsaUrl: 'https://tsa.example/timestamp',
    preflight: {
      captureCount: captures.length,
      stampedCaptureCount: 0,
      unstampedCaptureCount: captures.length,
      pendingCaptureCount: 0,
      noneCaptureCount: captures.length
    },
    toolVersion: '0.4.0',
    manifestHead: null,
    packagedPaths: new Map(),
    chainIdByCaptureId: new Map(captures.map(({ id }) => [id, id])),
    entriesUnderCarriedKeys: false,
    trustedTimeByCaptureId: new Map(),
    entrySignatureByCaptureId: new Map(captures.map(({ id }) => [id, 'signed'])),
    captureEngineByCaptureId: new Map(),
    linkSourceByCaptureId: new Map(),
    unreconciledChainCaptureIds: [],
    tsaTrustAnchorBundled: true,
    waybackRefsByCaptureId: new Map(),
    fileExhibits: [],
    exhibitNumberByCaptureId: new Map(captures.map(({ id }, i) => [id, i + 1])),
    exhibitCitationByCaptureId: new Map(),
    derivedFilesByCaptureId: new Map(),
    selectionScope: null,
    ...extra
  }
}

// The signed chain as readManifestSnapshot hands it to the export: parsed lines.
function signedEntries(bodies: Record<string, unknown>[]): Record<string, unknown>[] {
  return buildSignedChain(bodies).map((line) => JSON.parse(line) as Record<string, unknown>)
}

function reportFor(fields: Record<string, unknown>, row: Partial<Capture> = {}): string {
  const facts = resolveCaptureEngineFacts(signedEntries([engineCaptureEntry(fields)]), true)
  return buildHtmlReport(reportData([capture(row)], { captureEngineByCaptureId: facts }), OPTIONS)
}

// What the capture engine blocks add: the report minus the same report built
// without the facts. They are inserted at one point in the exhibit, so the
// shared prefix and suffix leave exactly the new text.
function addedText(withFacts: string, without: string): string {
  let start = 0
  while (start < without.length && withFacts[start] === without[start]) start++
  let end = 0
  while (
    end < without.length - start &&
    withFacts[withFacts.length - 1 - end] === without[without.length - 1 - end]
  ) {
    end++
  }
  return withFacts.slice(start, withFacts.length - end)
}

const SCT = ENGINE_BOUND_TLS.signedCertificateTimestampList[0]

const LAUNCHED_BODIES_LABEL =
  'Responses recorded without their body: every body the launched browser returned as text, which the capture engine does not keep (rulings of 2026-10-17 and 2026-10-26 on durable messages and character sets), and any body over the size budget or not returned by the browser'

describe('resolveCaptureEngineFacts', () => {
  it('reads the six fields from a signed schema-6 capture entry, keyed by its capture id', () => {
    const resolved = resolveCaptureEngineFacts(signedEntries([engineCaptureEntry()]), true)

    expect([...resolved.keys()]).toEqual([ENGINE_CAPTURE_ID])
    expect(resolved.get(ENGINE_CAPTURE_ID)).toEqual({
      facts: {
        inventory: ENGINE_INVENTORY,
        scrollToLoad: ENGINE_SCROLL_TO_LOAD,
        transactionRecordHash: ENGINE_HASHES.transactionRecord,
        boundTls: ENGINE_BOUND_TLS,
        pdfHash: ENGINE_HASHES.pdf
      },
      chainVerified: true
    })
  })

  it("carries the caller's chain verdict with each Capture's fields", () => {
    const resolved = resolveCaptureEngineFacts(signedEntries([engineCaptureEntry()]), false)
    expect(resolved.get(ENGINE_CAPTURE_ID)?.chainVerified).toBe(false)
  })

  it('carries boundTlsAbsent when the entry has it', () => {
    const fields = engineFields({ boundTls: undefined, boundTlsAbsent: 'from-cache' })
    const facts = resolveCaptureEngineFacts(signedEntries([engineCaptureEntry(fields)]), true).get(
      ENGINE_CAPTURE_ID
    )?.facts

    expect(facts?.boundTlsAbsent).toBe('from-cache')
    expect(facts?.boundTls).toBeUndefined()
  })

  it('lets the last entry for a capture win', () => {
    const later = engineFields({
      scrollToLoad: { requested: true, ran: false, scrollLockLifted: false }
    })
    const replaced = resolveCaptureEngineFacts(
      signedEntries([engineCaptureEntry(), engineCaptureEntry(later)]),
      true
    )
    expect(replaced.get(ENGINE_CAPTURE_ID)?.facts.scrollToLoad).toEqual({
      requested: true,
      ran: false,
      scrollLockLifted: false
    })

    const cleared = resolveCaptureEngineFacts(
      signedEntries([engineCaptureEntry(), engineCaptureEntry({})]),
      true
    )
    expect(cleared.has(ENGINE_CAPTURE_ID)).toBe(false)
  })

  it('yields nothing for an entry the strict schema refuses', () => {
    // Schema-6 fields under a schema-5 stamp, which the verifier rejects.
    const refused = { ...engineCaptureEntry(), schemaVersion: 5 }
    expect(resolveCaptureEngineFacts(signedEntries([refused]), true).size).toBe(0)
  })

  it('skips entries that are not capture entries', () => {
    const deletion = { type: 'deletion', captureId: ENGINE_CAPTURE_ID }
    const facts = resolveCaptureEngineFacts([deletion, { type: 'capture' }], true)
    expect(facts.size).toBe(0)
  })

  // In a Shared Case a deletion its author did not write leaves the Capture in
  // the package (evidencePackage.ts), so a deletion naming it must not clear
  // the fields its capture entry records.
  it('keeps the fields when a deletion entry names the same capture', () => {
    const [captureLine] = signedEntries([engineCaptureEntry()])
    const deletion = { type: 'deletion', captureId: ENGINE_CAPTURE_ID }
    const resolved = resolveCaptureEngineFacts([captureLine, deletion], true)

    expect(resolved.get(ENGINE_CAPTURE_ID)?.facts.inventory).toEqual(ENGINE_INVENTORY)
  })
})

describe('report.html capture engine fields', () => {
  it('renders every field of a Capture carrying all of them', () => {
    const html = reportFor(engineFields())

    // Inventory: each file, the MHTML counts, and the screenshot record.
    expect(html).toContain('Artifact inventory')
    expect(html).toContain(
      '12 images were offered as a set of sources and pinned to the source the page displayed before the screenshot and the save'
    )
    expect(html).toMatch(
      /and 10 of them were still loading, or had failed to load, just before the save\. The counts cover\s+only images in the page's own document/
    )
    expect(html).toMatch(
      /outside frames, shadow roots and\s+<code>picture<\/code> elements, that had finished loading/
    )
    expect(html).toMatch(/an image still loading when the wait before the pin ended, one/)
    expect(html).toMatch(/taken, 1280 × 24800 pixels, of a\s+content area of 1280 × 40000 CSS/)
    expect(html).toMatch(/Scaled\s+down: no\. Cut short of the content height: yes\./)
    expect(html).toContain('Trailing background trimmed: yes.')
    expect(html).toContain(ENGINE_HASHES.transactionRecord)
    expect(html).toContain('taken, printed after network collection stopped')
    expect(html).toContain(ENGINE_HASHES.pdf)

    // Transaction Record counts, each value distinct in the fixture.
    const counts: Array<[string, number]> = [
      ['Exchanges recorded as a request and a response (each redirect hop counts)', 14],
      ['Served from the cache, recorded as a request only', 1],
      ['Cancelled, recorded as a request only', 2],
      ['Failed, recorded as a request only', 3],
      ['Still in flight when collection stopped, recorded as a request only', 4],
      ['Finished with no response, recorded as a request only', 13],
      [
        'Responses recorded without their body, which was over the size budget or which the browser did not return',
        5
      ],
      ['Requests whose body the browser did not hand over in full', 6],
      ['WebSocket connections opened, whose messages are not recorded', 7],
      ['Targets recorded: the page, and the frames and workers whose setup answered', 8],
      [
        'Targets not recorded, whose setup failed, did not answer, or was not attempted; requests made in or below one may be missing from the record',
        9
      ]
    ]
    for (const [label, value] of counts) {
      expect(html).toContain(`<li>${label}: <span class="mono">${value}</span></li>`)
    }
    expect(html).toContain('Headers present with their values replaced: <code>cookie</code>, ')
    expect(html).toContain('<code>set-cookie</code>. Each named header appears in the record')
    expect(html).toMatch(/A token\s+in a URL, a body, or any other header stays in the record\./)
    expect(html).toContain(
      '47.7 MB (50000000 bytes) in total, 9.5 MB (10000000 bytes) per resource'
    )

    // Scroll-to-load.
    expect(html).toContain(
      'Requested, and ran; it stopped when the page stopped growing and scrolling made no progress.'
    )
    expect(html).toContain(
      'The last height it read of the document or inner panel it scrolled was 40000 CSS pixels.'
    )
    expect(html).toContain("It lifted the page's scroll lock")

    // Bound TLS Details, every field.
    expect(html).toContain("Bound TLS Details: the browser's summary of the captured transaction")
    expect(html).toContain(
      'They hold no certificate bytes, so they support no independent signature check.'
    )
    for (const line of [
      'Protocol: TLS 1.2',
      'Key exchange: ECDHE_RSA, group P-256',
      'Cipher: AES_128_CBC, MAC HMAC-SHA1',
      'Subject: example.com',
      'Subject alternative names: example.com, www.example.com',
      'Issuer: Example Issuing CA',
      'Certificate validity period, as the browser reported it: 2026-09-01T00:00:00Z to 2026-12-01T00:00:00Z',
      'Certificate Transparency compliance, as the browser reported it: compliant',
      'Server signature algorithm: 1025 (TLS SignatureScheme code point)',
      'Encrypted Client Hello: not used'
    ]) {
      expect(html).toContain(`<li>${line}</li>`)
    }
    expect(html).toContain('Signed certificate timestamps: 1')
    expect(html).toContain(
      `${SCT.logDescription} (log ID <span class="mono break">${SCT.logId}</span>), at ` +
        `2026-09-01T00:00:01Z; status as reported: ${SCT.status}; origin: ${SCT.origin}; ` +
        `${SCT.hashAlgorithm} with ${SCT.signatureAlgorithm}, signature ` +
        `<span class="mono break">${SCT.signatureData}</span>`
    )
  })

  it('keeps Bound TLS Details in a block of their own, apart from the TLS Cert Chain note', () => {
    const tlsCertChain = {
      url: 'https://example.com/page',
      refetchedAt: '2026-10-18T12:00:05.000Z',
      chain: []
    }
    const html = reportFor(engineFields(), { tlsCertChain })
    const blocks = html.split('<div class="note">')
    const bound = blocks.filter((block) => block.includes('Bound TLS Details'))
    const corroboration = blocks.filter((block) =>
      block.includes('Corroboration only — not bound to the capture')
    )

    expect(bound).toHaveLength(1)
    expect(corroboration).toHaveLength(1)
    expect(bound[0]).not.toContain('Corroboration only')
    expect(corroboration[0]).not.toContain('Bound TLS Details')
  })

  it('states each absence and the shapes with optional parts left out', () => {
    const html = reportFor(
      engineFields({
        inventory: {
          ...ENGINE_INVENTORY,
          mhtml: { present: true, pinnedImages: 1, pinnedImagesNotLoaded: 0 },
          transactionRecord: { present: false, reason: 'not-taken' },
          pdf: { present: false, reason: 'failed' }
        },
        transactionRecordHash: undefined,
        pdfHash: undefined,
        scrollToLoad: { requested: true, ran: false, scrollLockLifted: false },
        boundTls: undefined,
        boundTlsAbsent: 'not-recorded'
      })
    )

    expect(html).toContain(
      '1 image was offered as a set of sources and pinned to the source the page displayed before the screenshot and the save'
    )
    expect(html).toContain(
      'Transaction Record:</strong> not taken: the build that made this capture does not take this file.'
    )
    expect(html).toContain(
      'PDF:</strong> not stored: the capture engine attempted this file and stored none.'
    )
    expect(html).not.toContain('<p class="note-title">Transaction Record</p>')
    expect(html).toContain('Requested, and did not run. It did not lift a scroll lock.')
    expect(html).toContain(
      'The manifest entry records no Bound TLS Details: this capture has no Transaction Record.'
    )
  })

  // A schema-7 Capture a newer Shared Case member synced can reach the report
  // before any writer here takes one, so each schema-7 reason renders a
  // sentence. The wording waits on the maintainer (#1830's review).
  it.each([
    [
      'page-not-recorded',
      'transactionRecord',
      'Transaction Record',
      'not taken: the network recording did not cover this page'
    ],
    [
      'back-forward-cache',
      'transactionRecord',
      'Transaction Record',
      'not taken: the browser restored this page from its back-forward cache, so no request loaded it'
    ],
    ['not-taken-passive', 'pdf', 'PDF', 'not taken: a capture taken without a click takes no PDF']
  ])('states the schema-7 absence %s on the %s part', (reason, part, label, text) => {
    const fields = engineFields({
      inventory: { ...ENGINE_INVENTORY, [part]: { present: false, reason } },
      ...(part === 'pdf'
        ? { pdfHash: undefined }
        : { transactionRecordHash: undefined, boundTls: undefined, boundTlsAbsent: 'not-recorded' })
    })
    const facts = resolveCaptureEngineFacts(signedEntries([engineCaptureEntry(fields, 7)]), true)
    const html = buildHtmlReport(
      reportData([capture()], { captureEngineByCaptureId: facts }),
      OPTIONS
    )
    expect(html).toContain(`${label}:</strong> ${text}.`)
  })

  describe('the schema-7 members of a present Transaction Record part', () => {
    const SERVICE_WORKER_LABEL = 'Served by a service worker'
    const WITHHELD_LABEL =
      'Requests whose body the capture engine withheld; a Transaction Record from a launched browser holds no request body'
    const CACHE_DISABLED =
      '<p>The entry records that the capture engine disabled the HTTP cache on the recorded targets.</p>'
    const row = (label: string, count: number): string =>
      `<li>${label}: <span class="mono">${count}</span></li>`
    const OLD_LABELS = [
      'Exchanges recorded as a request and a response (each redirect hop counts)',
      'Served from the cache, recorded as a request only',
      'Cancelled, recorded as a request only',
      'Failed, recorded as a request only',
      'Still in flight when collection stopped, recorded as a request only',
      'Finished with no response, recorded as a request only',
      'Responses recorded without their body, which was over the size budget or which the browser did not return',
      'Requests whose body the browser did not hand over in full',
      'WebSocket connections opened, whose messages are not recorded',
      'Targets recorded: the page, and the frames and workers whose setup answered',
      'Targets not recorded, whose setup failed, did not answer, or was not attempted; requests made in or below one may be missing from the record'
    ]
    // reportAt signs a schema-7 entry as `launched`, whose record keeps no text body.
    const LAUNCHED_LABELS = OLD_LABELS.map((label, i) => (i === 6 ? LAUNCHED_BODIES_LABEL : label))

    function reportAt(schemaVersion: number, transactionRecord: Record<string, unknown>): string {
      const fields = engineFields({
        method: schemaVersion >= 7 ? 'launched' : 'background',
        inventory: { ...ENGINE_INVENTORY, transactionRecord }
      })
      const facts = resolveCaptureEngineFacts(
        signedEntries([engineCaptureEntry(fields, schemaVersion)]),
        true
      )
      expect(facts.size).toBe(1)
      return buildHtmlReport(reportData([capture()], { captureEngineByCaptureId: facts }), OPTIONS)
    }

    function transactionRecordNote(html: string): string {
      const notes = html
        .split('<div class="note">')
        .filter((block) => block.includes('<p class="note-title">Transaction Record</p>'))
      expect(notes).toHaveLength(1)
      return notes[0]
    }

    function countLabels(note: string): string[] {
      return [...note.matchAll(/<li>(.*?): <span class="mono">\d+<\/span><\/li>/g)].map(
        ([, label]) => label
      )
    }

    it('states both counts, the disabled HTTP cache, and that a token in a response body stays', () => {
      const note = transactionRecordNote(reportAt(7, LAUNCHED_TRANSACTION_RECORD))

      expect(note).toContain(row(SERVICE_WORKER_LABEL, 15))
      expect(note).toContain(row(WITHHELD_LABEL, 16))
      expect(note).toContain(CACHE_DISABLED)
      expect(note).toMatch(
        /A token\s+in a URL, a response body, or any other header stays in the record\./
      )
      expect(note).not.toMatch(/in a URL, a body,/)
      // Each new row sits beside the schema-6 row it qualifies.
      expect(countLabels(note)).toEqual([
        LAUNCHED_LABELS[0],
        LAUNCHED_LABELS[1],
        SERVICE_WORKER_LABEL,
        ...LAUNCHED_LABELS.slice(2, 8),
        WITHHELD_LABEL,
        ...LAUNCHED_LABELS.slice(8)
      ])
    })

    it('states a zero count it carries', () => {
      const note = transactionRecordNote(
        reportAt(7, {
          ...ENGINE_INVENTORY.transactionRecord,
          servedByServiceWorker: 0,
          requestBodiesWithheld: 0
        })
      )
      expect(note).toContain(row(SERVICE_WORKER_LABEL, 0))
      expect(note).toContain(row(WITHHELD_LABEL, 0))
    })

    it('states the withheld bodies and a response body under an empty replaced-header list', () => {
      const note = transactionRecordNote(
        reportAt(7, {
          ...ENGINE_INVENTORY.transactionRecord,
          replacedHeaders: [],
          requestBodiesWithheld: 3
        })
      )
      expect(note).toContain(
        'The entry names no header whose value was replaced. A token in a URL, a response body, or any header stays in the record.'
      )
      expect(note).toContain(row(WITHHELD_LABEL, 3))
    })

    it.each([
      [
        'servedByServiceWorker',
        { servedByServiceWorker: 2 },
        row(SERVICE_WORKER_LABEL, 2),
        [WITHHELD_LABEL, CACHE_DISABLED]
      ],
      [
        'requestBodiesWithheld',
        { requestBodiesWithheld: 4 },
        row(WITHHELD_LABEL, 4),
        [SERVICE_WORKER_LABEL, CACHE_DISABLED]
      ],
      [
        'httpCacheDisabled',
        { httpCacheDisabled: true },
        CACHE_DISABLED,
        [SERVICE_WORKER_LABEL, WITHHELD_LABEL]
      ]
    ])('states %s alone and nothing for the other two', (_, member, shown, hidden) => {
      const note = transactionRecordNote(
        reportAt(7, { ...ENGINE_INVENTORY.transactionRecord, ...member })
      )
      expect(note).toContain(shown)
      for (const text of hidden) expect(note).not.toContain(text)
      const withheld = 'requestBodiesWithheld' in member
      expect(note.includes('in a URL, a response body, or any other header')).toBe(withheld)
      expect(note.includes('in a URL, a body, or any other header')).toBe(!withheld)
    })

    it('renders a record without them as before, at schema 6 and at schema 7', () => {
      const at6 = transactionRecordNote(reportAt(6, ENGINE_INVENTORY.transactionRecord))
      const at7 = transactionRecordNote(reportAt(7, ENGINE_INVENTORY.transactionRecord))

      expect(at7).toBe(at6.replace(OLD_LABELS[6], LAUNCHED_BODIES_LABEL))
      expect(countLabels(at6)).toEqual(OLD_LABELS)
      expect(at6).toMatch(/<\/ul>\s*<p>Headers present with their values replaced:/)
      expect(at6).toMatch(/A token\s+in a URL, a body, or any other header stays in the record\./)
      expect(at6).not.toContain('response body')
      expect(at6).not.toContain('service worker')
      expect(at6).not.toContain('withheld')
      expect(at6).not.toContain('HTTP cache')

      const empty = transactionRecordNote(
        reportAt(6, { ...ENGINE_INVENTORY.transactionRecord, replacedHeaders: [] })
      )
      expect(empty).toContain(
        'The entry names no header whose value was replaced. A token in a URL, a body, or any header stays in the record.'
      )
    })
  })

  it.each([
    ['not-https', 'the main document was not served over HTTPS'],
    ['from-cache', 'the response for the main document reported a cache hit'],
    [
      'not-reported',
      'the browser reported no security details on the response for the main document, the window committed a page after network recording stopped, or the page the capture saved was not one that response loaded'
    ]
  ])('states the Bound TLS absence %s', (reason, text) => {
    const html = reportFor(engineFields({ boundTls: undefined, boundTlsAbsent: reason }))
    expect(html).toContain(`The manifest entry records no Bound TLS Details: ${text}.`)
  })

  it.each([
    ['nothing-to-scroll', 'it found nothing to scroll'],
    ['height-cap', 'it stopped when the page reached the height limit the phase scrolls to'],
    ['time-budget', 'it stopped when the phase reached its time limit']
  ])('states the Scroll-to-load outcome %s', (outcome, text) => {
    const html = reportFor(engineFields({ scrollToLoad: { ...ENGINE_SCROLL_TO_LOAD, outcome } }))
    expect(html).toContain(`Requested, and ran; ${text}.`)
  })

  it('states a phase that ran with no outcome or end height recorded', () => {
    const html = reportFor(
      engineFields({ scrollToLoad: { requested: true, ran: true, scrollLockLifted: false } })
    )
    expect(html).toContain(
      'Requested, and ran; the entry records no outcome. It did not lift a scroll lock.'
    )
    expect(html).not.toContain('The last height it read')
  })

  it('states an empty replaced-header list and the TLS fields a connection may not report', () => {
    const html = reportFor(
      engineFields({
        inventory: {
          ...ENGINE_INVENTORY,
          transactionRecord: { ...ENGINE_INVENTORY.transactionRecord, replacedHeaders: [] }
        },
        boundTls: {
          ...ENGINE_BOUND_TLS,
          keyExchange: '',
          keyExchangeGroup: undefined,
          mac: undefined,
          sanList: [],
          serverSignatureAlgorithm: undefined,
          signedCertificateTimestampList: [],
          encryptedClientHello: true
        }
      })
    )

    expect(html).toContain(
      'The entry names no header whose value was replaced. A token in a URL, a body, or any header stays in the record.'
    )
    expect(html).toContain('<li>Key exchange: not applicable, as the browser reported it</li>')
    expect(html).toContain('<li>Cipher: AES_128_CBC</li>')
    expect(html).toContain('<li>Subject alternative names: none</li>')
    expect(html).toContain('<li>Server signature algorithm: not reported</li>')
    expect(html).toContain('<li>Encrypted Client Hello: used</li>')
    expect(html).toContain('Signed certificate timestamps: 0')
  })

  // Every free-text value the browser reported; the closed enums, the integers
  // and the schema-checked dates cannot carry markup.
  const TLS_TEXT_FIELDS = [
    'protocol',
    'keyExchange',
    'keyExchangeGroup',
    'cipher',
    'mac',
    'subjectName',
    'issuer'
  ] as const
  const SCT_TEXT_FIELDS = [
    'status',
    'origin',
    'logDescription',
    'logId',
    'hashAlgorithm',
    'signatureAlgorithm',
    'signatureData'
  ] as const
  const markup = (name: string): string => `<i>${name}</i>`
  const escaped = (name: string): string => `&lt;i&gt;${name}&lt;/i&gt;`

  it.each(TLS_TEXT_FIELDS)('escapes the reported TLS field %s', (name) => {
    const html = reportFor(
      engineFields({ boundTls: { ...ENGINE_BOUND_TLS, [name]: markup(name) } })
    )
    expect(html).toContain(escaped(name))
    expect(html).not.toContain(markup(name))
  })

  it('escapes a reported subject alternative name', () => {
    const html = reportFor(
      engineFields({ boundTls: { ...ENGINE_BOUND_TLS, sanList: ['a.example', markup('san')] } })
    )
    expect(html).toContain(`a.example, ${escaped('san')}`)
    expect(html).not.toContain(markup('san'))
  })

  it.each(SCT_TEXT_FIELDS)('escapes the reported timestamp field %s', (name) => {
    const html = reportFor(
      engineFields({
        boundTls: {
          ...ENGINE_BOUND_TLS,
          signedCertificateTimestampList: [{ ...SCT, [name]: markup(name) }]
        }
      })
    )
    expect(html).toContain(escaped(name))
    expect(html).not.toContain(markup(name))
  })

  it('renders a Capture without the fields as today, whatever its row holds', () => {
    // The row's mirror columns carry values, and its signed entry carries none.
    const mirrored = capture({
      inventory: ENGINE_INVENTORY as Capture['inventory'],
      scrollToLoad: ENGINE_SCROLL_TO_LOAD as Capture['scrollToLoad'],
      transactionRecordHash: ENGINE_HASHES.transactionRecord,
      boundTls: ENGINE_BOUND_TLS as Capture['boundTls'],
      pdfHash: ENGINE_HASHES.pdf
    })
    const facts = resolveCaptureEngineFacts(signedEntries([engineCaptureEntry({})]), true)
    expect(facts.size).toBe(0)

    const today = buildHtmlReport(reportData([capture()]), OPTIONS)
    const withRow = buildHtmlReport(
      reportData([mirrored], { captureEngineByCaptureId: facts }),
      OPTIONS
    )

    expect(withRow).toBe(today)
    for (const title of ['Artifact inventory', 'Scroll-to-load', 'Bound TLS Details']) {
      expect(today).not.toContain(title)
    }
  })

  it("states the signed entry's values when the row's columns were edited after ingest", () => {
    const edited = capture({
      inventory: {
        ...ENGINE_INVENTORY,
        transactionRecord: { ...ENGINE_INVENTORY.transactionRecord, exchanges: 999 }
      } as Capture['inventory'],
      scrollToLoad: { ...ENGINE_SCROLL_TO_LOAD, outcome: 'time-budget' } as Capture['scrollToLoad'],
      transactionRecordHash: 'f'.repeat(64),
      boundTls: { ...ENGINE_BOUND_TLS, subjectName: 'forged.example' } as Capture['boundTls'],
      pdfHash: 'e'.repeat(64)
    })
    const html = reportFor(engineFields(), edited)

    expect(html).toContain(
      '<li>Exchanges recorded as a request and a response (each redirect hop counts): <span class="mono">14</span></li>'
    )
    expect(html).not.toContain('<span class="mono">999</span>')
    expect(html).toContain('it stopped when the page stopped growing')
    expect(html).not.toContain('it stopped when the phase reached its time limit')
    expect(html).toContain('<li>Subject: example.com</li>')
    expect(html).not.toContain('forged.example')
    expect(html).toContain(ENGINE_HASHES.transactionRecord)
    expect(html).not.toContain('f'.repeat(64))
    expect(html).not.toContain('e'.repeat(64))
  })

  it('finds the fields by the id the signed entry names when the row was renamed', () => {
    const facts = new Map<string, CaptureEngineEntry>([
      [
        ENGINE_CAPTURE_ID,
        {
          facts: { scrollToLoad: { requested: true, ran: false, scrollLockLifted: false } },
          chainVerified: true
        }
      ]
    ])
    const renamed = capture({ id: 'renamed-row-id' })
    const html = buildHtmlReport(
      reportData([renamed], {
        chainIdByCaptureId: new Map([['renamed-row-id', ENGINE_CAPTURE_ID]]),
        captureEngineByCaptureId: facts
      }),
      OPTIONS
    )
    expect(html).toContain('Requested, and did not run.')
  })

  it('never calls the Transaction Record complete or uses an unqualified assurance word', () => {
    // A connection whose reported values hold none of the words checked, so
    // only the report's own wording is tested.
    const fields = engineFields({
      boundTls: {
        ...ENGINE_BOUND_TLS,
        certificateTransparencyCompliance: 'unknown',
        signedCertificateTimestampList: [{ ...SCT, status: 'Unknown' }]
      }
    })
    const added = addedText(reportFor(fields), buildHtmlReport(reportData([capture()]), OPTIONS))

    expect(added).toContain('Transaction Record')
    for (const word of [
      /complete/i,
      /tamper-proof/i,
      /court-admissible/i,
      /forensically sound/i,
      /\bverified\b/i,
      /\bcompliant\b/i,
      /\bguarantee/i,
      /\bproves?\b/i,
      /\bauthentic/i
    ]) {
      expect(added).not.toMatch(word)
    }
    // The record is named as a packet capture, or as bytes from the wire, only
    // to say it is not one.
    expect(added.match(/packet capture/g)).toHaveLength(1)
    expect(added).toContain('It is not a packet capture and holds no bytes read from the network')
    expect(added).not.toMatch(/\bwire\b/i)
  })

  it('states the validity period and Certificate Transparency compliance as the browser reported them', () => {
    const added = addedText(
      reportFor(engineFields()),
      buildHtmlReport(reportData([capture()]), OPTIONS)
    )

    // The reported value `compliant` appears once, on the row that qualifies it.
    expect(added.match(/compliant/g)).toHaveLength(1)
    expect(added).toContain(
      '<li>Certificate Transparency compliance, as the browser reported it: compliant</li>'
    )
    expect(added).not.toMatch(/<li>Valid/)
    expect(added).toContain(
      '<li>Certificate validity period, as the browser reported it: 2026-09-01T00:00:00Z to 2026-12-01T00:00:00Z</li>'
    )
  })
})

// The export's read of the chain: the fields are quoted only when the chain
// verifies over the same snapshot they are read from (resolveExportCaptureEngine).
describe('report.html capture engine fields over a chain that does not verify', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-report-engine-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  function reportOver(lines: string[]): string {
    writeFileSync(join(dir, 'manifest.jsonl'), lines.join('\n') + '\n', 'utf-8')
    const engine = resolveExportCaptureEngine(readManifestSnapshot(dir), { chains: [] })
    return buildHtmlReport(reportData([capture()], { captureEngineByCaptureId: engine }), OPTIONS)
  }

  it('quotes the fields from a chain that verifies', () => {
    const html = reportOver(buildSignedChain([engineCaptureEntry()]))

    expect(html).toContain('Artifact inventory')
    expect(html).toContain(
      '<li>Exchanges recorded as a request and a response (each redirect hop counts): <span class="mono">14</span></li>'
    )
    expect(html).not.toContain('Capture engine fields not reported')
  })

  it('reports a tampered entry as unverified and quotes none of its values', () => {
    const [line] = buildSignedChain([engineCaptureEntry()])
    const tampered = JSON.parse(line) as {
      inventory: { transactionRecord: { exchanges: number } }
      signature?: string
    }
    tampered.inventory.transactionRecord.exchanges = 999
    delete tampered.signature
    const html = reportOver([JSON.stringify(tampered)])

    expect(html).toContain('Capture engine fields not reported')
    expect(html).toMatch(/the manifest chain did not\s+verify when this report was generated/)
    expect(html).not.toContain('<span class="mono">999</span>')
    expect(html).not.toContain('Artifact inventory')
    expect(html).not.toContain('signed manifest entry for this capture records')
    expect(html).not.toContain('Bound TLS Details')
  })

  // The walk keeps a member chain's entries only when it accepted that chain,
  // so a refused chain's Capture reaches the export with no entry at all.
  it("quotes an accepted member's fields and states nothing for a refused member's", () => {
    writeFileSync(join(dir, 'manifest.jsonl'), buildSignedChain([]).join('\n'), 'utf-8')
    const accepted = signedEntries([engineCaptureEntry()]) as ManifestEntry[]
    const verification: SharedCaseVerifyResult = {
      valid: false,
      outcome: 'chain-broken',
      findings: [{ outcome: 'chain-broken', installationId: 'member-refused', reason: 'broken' }],
      owner: {
        valid: true,
        trustedTimes: new Map(),
        captureHashesByIndex: new Map(),
        captureEntriesByIndex: new Map()
      },
      memberChains: new Map(),
      members: [],
      citations: new Map(),
      exclusions: [],
      lineage: [],
      entries: new Map([
        ['local', []],
        ['member-accepted', accepted]
      ]),
      localInstallationId: 'local'
    }
    const engine = resolveExportCaptureEngine(readManifestSnapshot(dir), {
      chains: [],
      verification
    })
    const refused = capture({ id: 'refused-member-capture' })
    const html = buildHtmlReport(
      reportData([capture(), refused], { captureEngineByCaptureId: engine }),
      OPTIONS
    )

    expect(engine.get(ENGINE_CAPTURE_ID)?.chainVerified).toBe(true)
    expect(engine.has(refused.id)).toBe(false)
    expect(html.match(/Artifact inventory/g)).toHaveLength(1)
    expect(html).not.toContain('Capture engine fields not reported')
  })
})

// ADR-0040: a link Capture's source prints beside the "Supersedes" and "Duplicate of" rows,
// read from the signed entry over a chain that verified, never from the editable row.
describe('report.html on a link Capture', () => {
  const LINK = {
    linkedFromCaptureId: 'source-capture-id',
    linkedFromContentHash: '5'.repeat(64),
    linkHref: 'http://example.com/page?a=1&b=<2>'
  }
  const row = (label: string, value: string) =>
    `<div class="rail-row">
    <div class="rail-label">${label}</div>
    <div class="rail-value">${value}</div>
  </div>`
  const label = (text: string) => `<div class="rail-label">${text}</div>`

  function reportWith(chainVerified: boolean, captureRow: Partial<Capture> = {}): string {
    const linkSourceByCaptureId = resolveLinkSources(
      signedEntries([engineCaptureEntry(LINK)]),
      chainVerified
    )
    return buildHtmlReport(reportData([capture(captureRow)], { linkSourceByCaptureId }), OPTIONS)
  }

  it('prints the source, its Content Hash and the link address from the entry', () => {
    const html = reportWith(true)
    expect(html).toContain(row('From a link in', 'source-capture-id'))
    expect(html).toContain(row('Link source SHA-256', '5'.repeat(64)))
    expect(html).toContain(row('Link address', 'http://example.com/page?a=1&amp;b=&lt;2&gt;'))
  })

  // A Capture link job renders in the background, so its entry carries both schema-6 sets.
  it('prints the link rows and the capture engine fields from one entry carrying both', () => {
    const entries = signedEntries([engineCaptureEntry({ ...engineFields(), ...LINK })])
    const html = buildHtmlReport(
      reportData([capture()], {
        captureEngineByCaptureId: resolveCaptureEngineFacts(entries, true),
        linkSourceByCaptureId: resolveLinkSources(entries, true)
      }),
      OPTIONS
    )
    expect(html).toContain(row('From a link in', 'source-capture-id'))
    expect(html).toContain(row('Link address', 'http://example.com/page?a=1&amp;b=&lt;2&gt;'))
    expect(html).toContain('Artifact inventory')
    expect(html).toContain(ENGINE_HASHES.transactionRecord)
    expect(html).toContain(ENGINE_HASHES.pdf)
  })

  it('prints the entry values over edited row values', () => {
    const html = reportWith(true, {
      linkedFromCaptureId: 'forged-source',
      linkedFromContentHash: 'f'.repeat(64),
      linkHref: 'http://forged.example/'
    })
    expect(html).toContain(row('Link address', 'http://example.com/page?a=1&amp;b=&lt;2&gt;'))
    for (const forged of ['forged-source', 'f'.repeat(64), 'forged.example']) {
      expect(html).not.toContain(forged)
    }
  })

  it('reports the source as unverified over a chain that did not verify', () => {
    const html = reportWith(false)
    expect(html).toContain(row('From a link in', 'not reported: the manifest chain did not verify'))
    expect(html).not.toContain(label('Link source SHA-256'))
    expect(html).not.toContain('source-capture-id')
  })

  // The Shared Case walk keeps another member's entries only from a chain it accepted, so
  // their link rows print as verified while the local chain holds no entry for the Capture.
  it("prints an accepted member's link source from that member's entry", () => {
    const dir = mkdtempSync(join(tmpdir(), 'bb-report-link-'))
    try {
      writeFileSync(join(dir, 'manifest.jsonl'), buildSignedChain([]).join('\n'), 'utf-8')
      const accepted = signedEntries([engineCaptureEntry(LINK)]) as ManifestEntry[]
      const verification: SharedCaseVerifyResult = {
        valid: true,
        outcome: 'pass',
        findings: [],
        owner: {
          valid: true,
          trustedTimes: new Map(),
          captureHashesByIndex: new Map(),
          captureEntriesByIndex: new Map()
        },
        memberChains: new Map(),
        members: [],
        citations: new Map(),
        exclusions: [],
        lineage: [],
        entries: new Map([
          ['local', []],
          ['member-accepted', accepted]
        ]),
        localInstallationId: 'local'
      }
      const linkSourceByCaptureId = resolveExportLinkSources(readManifestSnapshot(dir), {
        chains: [],
        verification
      })
      const html = buildHtmlReport(reportData([capture()], { linkSourceByCaptureId }), OPTIONS)

      expect(linkSourceByCaptureId.get(ENGINE_CAPTURE_ID)?.chainVerified).toBe(true)
      expect(html).toContain(row('From a link in', 'source-capture-id'))
      expect(html).toContain(row('Link source SHA-256', '5'.repeat(64)))
      expect(html).not.toContain('not reported: the manifest chain did not verify')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prints none of the rows from the row alone, or for any other Capture', () => {
    const rowOnly = buildHtmlReport(reportData([capture(LINK)]), OPTIONS)
    const plain = buildHtmlReport(
      reportData([capture()], {
        linkSourceByCaptureId: resolveLinkSources(signedEntries([engineCaptureEntry()]), true)
      }),
      OPTIONS
    )
    for (const html of [rowOnly, plain]) {
      for (const text of ['From a link in', 'Link source SHA-256', 'Link address']) {
        expect(html).not.toContain(label(text))
      }
    }
  })
})

describe('report.html for a Capture taken in a launched browser', () => {
  const SOURCE_ID = 'source-capture-id'
  const LAUNCHED = engineFields({
    method: 'launched',
    inventory: {
      ...LAUNCHED_INVENTORY,
      mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 }
    }
  })
  const BACKGROUND_BODIES =
    'Responses recorded without their body, which was over the size budget or which the browser did not return'

  function launchedFacts(entries: Record<string, unknown>[]) {
    return resolveCaptureEngineFacts(signedEntries(entries), true)
  }

  function render(facts: Map<string, CaptureEngineEntry>): string {
    return buildHtmlReport(reportData([capture()], { captureEngineByCaptureId: facts }), OPTIONS)
  }

  it('says no image was pinned, and that the engine kept no text body', () => {
    const facts = launchedFacts([engineCaptureEntry(LAUNCHED, 7)])
    expect(facts.get(ENGINE_CAPTURE_ID)?.facts.launchedBrowser).toBe(true)
    const html = render(facts)

    expect(html).toMatch(
      /Page archive \(MHTML\):<\/strong> taken\. No Image Source Pinning runs for a capture\s+taken in a browser Birdbrain launched, so no image was pinned before the screenshot or the\s+save; the entry's two pinning counts, 0 and 0, are not the result of a pin\./
    )
    expect(html).not.toContain('offered as a set of sources and pinned')
    expect(html).toContain(`<li>${LAUNCHED_BODIES_LABEL}: <span class="mono">5</span></li>`)
    expect(html).not.toContain(BACKGROUND_BODIES)
  })

  it("reads a Duplicate's browser from the entry it copies", () => {
    const duplicate = engineCaptureEntry(
      {
        ...LAUNCHED,
        method: 'duplicate',
        duplicateOfCaptureId: SOURCE_ID,
        duplicatedAt: '2026-10-31T12:30:00.000Z'
      },
      7
    )
    const ofLaunched = launchedFacts([
      engineCaptureEntry({ ...LAUNCHED, captureId: SOURCE_ID }, 7),
      duplicate
    ])
    expect(ofLaunched.get(ENGINE_CAPTURE_ID)?.facts.launchedBrowser).toBe(true)
    expect(render(ofLaunched)).toContain(LAUNCHED_BODIES_LABEL)

    const ofBackground = launchedFacts([
      engineCaptureEntry({ ...LAUNCHED, method: 'background', captureId: SOURCE_ID }, 7),
      duplicate
    ])
    expect(ofBackground.get(ENGINE_CAPTURE_ID)?.facts.launchedBrowser).toBeUndefined()
    expect(render(ofBackground)).toContain(BACKGROUND_BODIES)

    // A source missing from the chain names no browser.
    expect(launchedFacts([duplicate]).get(ENGINE_CAPTURE_ID)?.facts.launchedBrowser).toBeUndefined()
  })
})

// Ruling 47 of #1833, and the rulings #2481 records: the Exhibit names a `launched` entry's
// Persona, from that signed entry and only over a chain that verified, and nothing otherwise.
describe("report.html on a launched Capture's Persona", () => {
  const PERSONA = { personaId: 'p-harbor', personaLabel: 'Harbor Desk' }
  const LAUNCHED = engineFields({
    method: 'launched',
    inventory: {
      ...LAUNCHED_INVENTORY,
      mhtml: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 }
    }
  })
  const row = (label: string, value: string) =>
    `<div class="rail-row">
    <div class="rail-label">${label}</div>
    <div class="rail-value">${value}</div>
  </div>`
  const PERSONA_ROW = row('Persona', "Harbor Desk, captured in the Persona's launched browser")
  const PERSONA_LABEL = '<div class="rail-label">Persona</div>'

  function reportOf(
    entries: Record<string, unknown>[],
    chainVerified = true,
    captureRow: Partial<Capture> = {}
  ): string {
    const facts = resolveCaptureEngineFacts(signedEntries(entries), chainVerified)
    return buildHtmlReport(
      reportData([capture(captureRow)], { captureEngineByCaptureId: facts }),
      OPTIONS
    )
  }

  it('prints the label and the wording on the row after the Method row', () => {
    const entries = signedEntries([engineCaptureEntry({ ...LAUNCHED, ...PERSONA }, 7)])
    const resolved = resolveCaptureEngineFacts(entries, true).get(ENGINE_CAPTURE_ID)
    expect(resolved?.launchedPersonaLabel).toBe('Harbor Desk')

    const html = reportOf([engineCaptureEntry({ ...LAUNCHED, ...PERSONA }, 7)], true, {
      method: 'launched'
    })
    expect(html).toContain(`${row('Method', 'launched')}${PERSONA_ROW}`)
    expect(html.split(PERSONA_LABEL)).toHaveLength(2)
  })

  it('escapes the label', () => {
    const html = reportOf([
      engineCaptureEntry({ ...LAUNCHED, ...PERSONA, personaLabel: 'Desk <b>&"' }, 7)
    ])
    expect(html).toContain(
      row('Persona', "Desk &lt;b&gt;&amp;&quot;, captured in the Persona's launched browser")
    )
  })

  it('prints the label of the signed entry, never the row', () => {
    const html = reportOf([engineCaptureEntry({ ...LAUNCHED, ...PERSONA }, 7)], true, {
      method: 'launched',
      personaId: 'p-forged',
      personaLabel: 'Forged Desk'
    })
    expect(html).toContain(PERSONA_ROW)
    expect(html).not.toContain('Forged Desk')
  })

  it('prints no Persona row for a launched entry with no Persona', () => {
    const entries = [engineCaptureEntry(LAUNCHED, 7)]
    expect(
      resolveCaptureEngineFacts(signedEntries(entries), true).get(ENGINE_CAPTURE_ID)
    ).not.toHaveProperty('launchedPersonaLabel')
    expect(reportOf(entries)).not.toContain(PERSONA_LABEL)
  })

  it('prints no Persona row from the Capture row alone', () => {
    const html = buildHtmlReport(reportData([capture({ method: 'launched', ...PERSONA })]), OPTIONS)
    expect(html).not.toContain(PERSONA_LABEL)
    expect(html).not.toContain('Harbor Desk')
  })

  // #600: ruling 47's wording for a Capture taken without a click, beside the `launched` one.
  it('prints the launched-passive wording for a launched-passive entry with a Persona', () => {
    const entries = [engineCaptureEntry({ ...LAUNCHED, ...PERSONA, method: 'launched-passive' }, 7)]
    expect(
      resolveCaptureEngineFacts(signedEntries(entries), true).get(ENGINE_CAPTURE_ID)
        ?.launchedPersonaLabel
    ).toBe('Harbor Desk')
    const html = reportOf(entries)
    expect(html).toContain(
      row('Persona', "Harbor Desk, taken without a click in the Persona's launched browser")
    )
    expect(html).not.toContain("captured in the Persona's launched browser")
  })

  // A Duplicate re-anchors its source's Persona fields.
  it('prints no Persona row for any other method carrying a Persona', () => {
    const others: Array<[string, Record<string, unknown>[]]> = [
      ['background', [engineCaptureEntry({ ...LAUNCHED, ...PERSONA, method: 'background' }, 7)]],
      ['extension', [engineCaptureEntry({ ...PERSONA, method: 'extension' }, 7)]],
      ['companion', [engineCaptureEntry({ ...PERSONA, method: 'companion' }, 8)]],
      [
        'duplicate',
        [
          engineCaptureEntry({ ...LAUNCHED, ...PERSONA, captureId: 'source-capture-id' }, 7),
          engineCaptureEntry(
            {
              ...LAUNCHED,
              ...PERSONA,
              method: 'duplicate',
              duplicateOfCaptureId: 'source-capture-id',
              duplicatedAt: '2026-10-31T12:30:00.000Z'
            },
            7
          )
        ]
      ]
    ]
    for (const [method, entries] of others) {
      const signed = signedEntries(entries)
      // Each entry parses, so the absent row is the method's doing and not a refusal.
      expect(
        signed.every((entry) => ManifestEntrySchema.safeParse(entry).success),
        method
      ).toBe(true)
      expect(
        resolveCaptureEngineFacts(signed, true).get(ENGINE_CAPTURE_ID)?.launchedPersonaLabel,
        method
      ).toBeUndefined()
      expect(reportOf(entries), method).not.toContain(PERSONA_LABEL)
    }
  })

  it('prints no Persona row over a chain that did not verify', () => {
    const html = reportOf([engineCaptureEntry({ ...LAUNCHED, ...PERSONA }, 7)], false)
    expect(html).not.toContain(PERSONA_LABEL)
    expect(html).not.toContain('Harbor Desk')
    expect(html).toContain('Capture engine fields not reported')
  })

  // A launched entry always carries an inventory today; one without any capture engine field
  // still prints its Persona, and no capture engine block or unverified note of its own.
  it('prints the Persona of an entry with no capture engine field, and no engine block', () => {
    const entries = [engineCaptureEntry({ method: 'launched', ...PERSONA }, 7)]
    const resolved = resolveCaptureEngineFacts(signedEntries(entries), true)
    expect(resolved.get(ENGINE_CAPTURE_ID)).toEqual({
      facts: {},
      chainVerified: true,
      launchedMethod: 'launched',
      launchedPersonaLabel: 'Harbor Desk'
    })

    const verified = reportOf(entries)
    expect(verified).toContain(PERSONA_ROW)
    expect(verified).not.toContain('Artifact inventory')

    const unverified = reportOf(entries, false)
    expect(unverified).not.toContain(PERSONA_LABEL)
    expect(unverified).not.toContain('Capture engine fields not reported')
  })

  describe('through the export resolver', () => {
    let dir = ''

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'bb-report-persona-'))
    })

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
    })

    function reportOver(lines: string[]): string {
      writeFileSync(join(dir, 'manifest.jsonl'), lines.join('\n') + '\n', 'utf-8')
      const engine = resolveExportCaptureEngine(readManifestSnapshot(dir), { chains: [] })
      return buildHtmlReport(reportData([capture()], { captureEngineByCaptureId: engine }), OPTIONS)
    }

    it('prints the Persona from a chain that verifies', () => {
      const html = reportOver(
        buildSignedChain([engineCaptureEntry({ ...LAUNCHED, ...PERSONA }, 7)])
      )
      expect(html).toContain(PERSONA_ROW)
    })

    it('prints none from a tampered entry', () => {
      const [line] = buildSignedChain([engineCaptureEntry({ ...LAUNCHED, ...PERSONA }, 7)])
      const tampered = JSON.parse(line) as { personaLabel: string; signature?: string }
      tampered.personaLabel = 'Forged Desk'
      delete tampered.signature
      const html = reportOver([JSON.stringify(tampered)])

      expect(html).toContain('Capture engine fields not reported')
      expect(html).not.toContain(PERSONA_LABEL)
      expect(html).not.toContain('Forged Desk')
    })
  })
})

// #600: the Exhibit says a `launched-passive` entry was taken without a click, under which rule
// (ruling 48), and that both launched methods' Capture Scope is the launched browser, from the
// signed entry and only over a chain that verified.
describe('report.html on a launched-passive Capture', () => {
  const PERSONA = { personaId: 'p-harbor', personaLabel: 'Harbor Desk' }
  // The entry shape of PASSIVE_CAPTURE_BODY: no Scroll-to-load and no PDF.
  const passive = (passiveRule: string | undefined, extra: Record<string, unknown> = {}) =>
    engineCaptureEntry(
      {
        method: 'launched-passive',
        inventory: PASSIVE_INVENTORY,
        transactionRecordHash: ENGINE_HASHES.transactionRecord,
        boundTls: ENGINE_BOUND_TLS,
        ...(passiveRule === undefined ? {} : { passiveRule }),
        ...extra
      },
      7
    )
  const row = (label: string, value: string) =>
    `<div class="rail-row">
    <div class="rail-label">${label}</div>
    <div class="rail-value">${value}</div>
  </div>`
  const SCOPE_ROW = row(
    'Capture Scope',
    'the launched browser, which the entry states through its method as a boundary the ' +
      'capture engine enforced, not as an operator declaration'
  )
  const LABELS = ['Persona', 'Passive capture', 'Capture Scope'].map(
    (label) => `<div class="rail-label">${label}</div>`
  )

  function reportOf(
    entries: Record<string, unknown>[],
    chainVerified = true,
    captureRow: Partial<Capture> = {}
  ): string {
    const facts = resolveCaptureEngineFacts(signedEntries(entries), chainVerified)
    return buildHtmlReport(
      reportData([capture({ method: 'launched-passive', ...captureRow })], {
        captureEngineByCaptureId: facts
      }),
      OPTIONS
    )
  }

  it('prints the Persona, the rule and the Capture Scope, in that order after the Method', () => {
    const html = reportOf([passive('selector-match', PERSONA)])
    expect(html).toContain(
      row('Method', 'launched-passive') +
        row('Persona', "Harbor Desk, taken without a click in the Persona's launched browser") +
        row(
          'Passive capture',
          'taken without a click, under the rule “pages a Selector matches” (selector-match)'
        ) +
        SCOPE_ROW
    )
  })

  it('names the every-page rule in the words the Operator chooses it by', () => {
    expect(reportOf([passive('every-page')])).toContain(
      row(
        'Passive capture',
        'taken without a click, under the rule “every page that loads” (every-page)'
      )
    )
  })

  it('still says it was taken without a click when the entry names no Persona', () => {
    const html = reportOf([passive('every-page')])
    expect(html).not.toContain(LABELS[0])
    expect(html).toContain(LABELS[1])
    expect(html).toContain(SCOPE_ROW)
  })

  it('says the entry names no rule when it carries none', () => {
    const entries = [passive(undefined)]
    expect(signedEntries(entries).every((e) => ManifestEntrySchema.safeParse(e).success)).toBe(true)
    expect(reportOf(entries)).toContain(
      row('Passive capture', 'taken without a click; the entry names no rule')
    )
  })

  it('reads the rule from the signed entry, never the row', () => {
    const resolved = resolveCaptureEngineFacts(
      signedEntries([passive('selector-match')]),
      true
    ).get(ENGINE_CAPTURE_ID)
    expect(resolved).toMatchObject({
      launchedMethod: 'launched-passive',
      passiveRule: 'selector-match'
    })
    // A row edited to another method still reports the entry's.
    expect(reportOf([passive('selector-match')], true, { method: 'extension' })).toContain(
      '(selector-match)'
    )
  })

  it('prints none of the three rows over a chain that did not verify', () => {
    const html = reportOf([passive('selector-match', PERSONA)], false)
    for (const label of LABELS) expect(html).not.toContain(label)
    expect(html).not.toContain('Harbor Desk')
    expect(html).not.toContain('without a click')
    expect(html).toContain('Capture engine fields not reported')
  })

  it('prints none of them from the Capture row alone', () => {
    const html = buildHtmlReport(
      reportData([capture({ method: 'launched-passive', ...PERSONA })]),
      OPTIONS
    )
    for (const label of LABELS) expect(html).not.toContain(label)
  })

  it("prints none of them for a Duplicate carrying its source's rule", () => {
    const entries = [
      passive('selector-match', { ...PERSONA, captureId: 'source-capture-id' }),
      passive('selector-match', {
        ...PERSONA,
        method: 'duplicate',
        duplicateOfCaptureId: 'source-capture-id',
        duplicatedAt: '2026-10-31T12:30:00.000Z'
      })
    ]
    expect(signedEntries(entries).every((e) => ManifestEntrySchema.safeParse(e).success)).toBe(true)
    const html = reportOf(entries, true, { method: 'duplicate' })
    for (const label of LABELS) expect(html).not.toContain(label)
  })

  // #600 criterion 4: a clicked Capture's Capture Scope is the launched browser too.
  it('states the Capture Scope of a launched Capture, and no passive row', () => {
    const entries = [engineCaptureEntry(engineFields({ method: 'launched' }), 7)]
    const html = reportOf(entries, true, { method: 'launched' })
    expect(html).toContain(SCOPE_ROW)
    expect(html).not.toContain(LABELS[1])
    expect(reportOf(entries, false, { method: 'launched' })).not.toContain(LABELS[2])
  })

  it('states the Capture Scope of a launched entry with no capture engine field', () => {
    const entries = [engineCaptureEntry({ method: 'launched' }, 7)]
    expect(resolveCaptureEngineFacts(signedEntries(entries), true).get(ENGINE_CAPTURE_ID)).toEqual({
      facts: {},
      chainVerified: true,
      launchedMethod: 'launched'
    })
    expect(reportOf(entries, true, { method: 'launched' })).toContain(SCOPE_ROW)
  })

  it('states no Capture Scope for any other method', () => {
    for (const method of ['background', 'extension']) {
      const entries = [engineCaptureEntry(engineFields({ method }), 7)]
      expect(signedEntries(entries).every((e) => ManifestEntrySchema.safeParse(e).success)).toBe(
        true
      )
      const html = reportOf(entries, true, { method: method as Capture['method'] })
      expect(html, method).toContain('Artifact inventory')
      expect(html, method).not.toContain(LABELS[2])
    }
  })

  // #599 criterion 1: never described as operator-witnessed.
  it('never calls a launched-passive Capture witnessed', () => {
    const html = reportOf([passive('selector-match', PERSONA)])
    expect(html).toContain('without a click')
    expect(html).not.toMatch(/witness/i)
  })
})

// Companion step 3 (#2378) gives the screenshot an absent form, and the report
// takes one guard for it: no screenshot line. Its wording for the absence is
// Companion step 5's.
describe('report.html for a Capture whose screenshot is absent', () => {
  it.each([SCREENSHOT_FAILED, SCREENSHOT_TURNED_OFF])(
    'renders no screenshot line for a screenshot absent as $reason, and does not throw',
    (screenshot) => {
      const entry = engineCaptureEntry(companionFieldsWithout(screenshot), 8)
      const facts = resolveCaptureEngineFacts(signedEntries([entry]), true)
      expect(facts.get(ENGINE_CAPTURE_ID)?.facts.inventory?.screenshot).toEqual(screenshot)

      let html = ''
      expect(() => {
        html = buildHtmlReport(
          reportData([capture({ screenshotHash: undefined })], {
            captureEngineByCaptureId: facts
          }),
          OPTIONS
        )
      }).not.toThrow()

      expect(html).toContain('Artifact inventory')
      expect(html).not.toContain('<strong>Screenshot:</strong>')
      expect(html).toContain(
        'Transaction Record:</strong> not taken: the network recording did not cover this page.'
      )
      expect(html).toContain('PDF:</strong> taken, printed after network collection stopped')
    }
  )

  it('still renders the screenshot line for the same Capture with its screenshot', () => {
    const entry = engineCaptureEntry(companionFields(), 8)
    const facts = resolveCaptureEngineFacts(signedEntries([entry]), true)
    const html = buildHtmlReport(
      reportData([capture()], { captureEngineByCaptureId: facts }),
      OPTIONS
    )
    expect(html).toMatch(
      /<strong>Screenshot:<\/strong> taken, 1280 × 24800 pixels, of a\s+content area of 1280 × 40000 CSS/
    )
  })
})
