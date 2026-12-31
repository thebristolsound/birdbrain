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
import { KEY_COMPARISON } from '@main/services/verifyProcedure'
import {
  buildHtmlReport,
  resolveCaptureEngineFacts,
  resolveLinkSources,
  type CaptureEngineEntry,
  type ExportFileExhibit,
  type ExportSharedCase,
  type ReportData
} from '@main/services/reportHtml'
import { ManifestEntrySchema, type ManifestEntry } from '@shared/schemas'
import type { Capture, ExhibitVerification, ExportOptions, HashVerification } from '@shared/types'
import { chainAnchorsFromEntries } from '@shared/verify'
import type { SharedCaseVerifyResult } from '@shared/verify'
import { KNOWN_TSA_SERVICES } from '@shared/verify/tsaServices'
import { packageFileOf } from '../../../src/packages/evidence-package-contents/index'
import { memberChainPath } from '../../../src/packages/evidence-package-layout/index'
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
  SCROLL_NOT_REQUESTED,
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
    timeLimitByCaptureId: new Map(),
    entrySignatureByCaptureId: new Map(captures.map(({ id }) => [id, 'signed'])),
    captureEngineByCaptureId: new Map(),
    linkSourceByCaptureId: new Map(),
    unreconciledChainCaptureIds: [],
    tsaTrust: { roots: KNOWN_TSA_SERVICES, unlistedToken: false, unlistedRequiredToken: false },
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

// The exhibit sheets alone. The legend, the scope section and the method section print a state's
// name in every report, so a search of the whole report proves nothing about an exhibit.
function exhibitSheets(report: string): string {
  const sheets = report
    .split('<section class="sheet exhibit">')
    .slice(1)
    .map((sheet) => sheet.split('</section>')[0])
  expect(sheets.length).toBeGreaterThan(0)
  return sheets.join('\n')
}

const SCT = ENGINE_BOUND_TLS.signedCertificateTimestampList[0]

const LAUNCHED_BODIES_LABEL =
  'Responses recorded without their body: every body the launched browser returned as text, which the capture engine does not keep, and any body over the size budget or not returned by the browser'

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
        'Responses recorded without their body, which was over the size budget, was not returned by the browser, or had not arrived when the capture engine stopped waiting for it',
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
      'Responses recorded without their body, which was over the size budget, was not returned by the browser, or had not arrived when the capture engine stopped waiting for it',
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

// The Shared Case walk over an empty local chain and one member's accepted entries, with another
// member's chain refused.
const walkAccepting = (accepted: ManifestEntry[]): SharedCaseVerifyResult => ({
  valid: false,
  outcome: 'chain-broken',
  findings: [{ outcome: 'chain-broken', installationId: 'member-refused', reason: 'broken' }],
  owner: {
    valid: true,
    trustedTimes: new Map(),
    captureHashesByIndex: new Map(),
    captureEntriesByIndex: new Map(),
    anchoring: chainAnchorsFromEntries([])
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
    const engine = resolveExportCaptureEngine(readManifestSnapshot(dir), {
      chains: [],
      verification: walkAccepting(accepted)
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

  // A member can duplicate another member's Capture, and the copy's entry is on the copying
  // member's own chain.
  describe("a copy of another member's launched Capture", () => {
    const LAUNCHED = engineFields({ inventory: LAUNCHED_INVENTORY })
    const original = engineCaptureEntry(
      { ...LAUNCHED, method: 'launched', captureId: 'original' },
      7
    )
    const copy = engineCaptureEntry(
      {
        ...LAUNCHED,
        method: 'duplicate',
        duplicateOfCaptureId: 'original',
        duplicatedAt: '2026-10-31T12:30:00.000Z'
      },
      7
    )

    function engineOver(
      localLines: string[],
      member: Record<string, unknown>
    ): ReturnType<typeof resolveExportCaptureEngine> {
      writeFileSync(join(dir, 'manifest.jsonl'), localLines.join('\n'), 'utf-8')
      return resolveExportCaptureEngine(readManifestSnapshot(dir), {
        chains: [],
        verification: walkAccepting(signedEntries([member]) as ManifestEntry[])
      })
    }

    it('reads the browser from the original, in either direction', () => {
      for (const [local, member] of [
        [copy, original],
        [original, copy]
      ]) {
        const engine = engineOver(buildSignedChain([local]), member)
        expect(engine.get(ENGINE_CAPTURE_ID)?.facts.launchedBrowser).toBe(true)
      }
    })

    // The member's own chain verifies, so its copy is quoted, but not with a method from a local
    // entry that did not verify.
    it('reads no browser from an original on a local chain that does not verify', () => {
      const [line] = buildSignedChain([original])
      const tampered = { ...JSON.parse(line), url: 'https://edited.example.com/' }
      const engine = engineOver([JSON.stringify(tampered)], copy)

      expect(engine.get('original')?.chainVerified).toBe(false)
      expect(engine.get(ENGINE_CAPTURE_ID)?.chainVerified).toBe(true)
      expect(engine.get(ENGINE_CAPTURE_ID)?.facts.inventory).toBeDefined()
      expect(engine.get(ENGINE_CAPTURE_ID)?.facts.launchedBrowser).toBeUndefined()
    })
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
          captureEntriesByIndex: new Map(),
          anchoring: chainAnchorsFromEntries([])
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
    'Responses recorded without their body, which was over the size budget, was not returned by the browser, or had not arrived when the capture engine stopped waiting for it'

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

    // A source missing from the chain names no browser, so only a family the Duplicate signs does.
    expect(launchedFacts([duplicate]).get(ENGINE_CAPTURE_ID)?.facts.launchedBrowser).toBeUndefined()
    const withFamily = launchedFacts([{ ...duplicate, browserFamily: 'chrome' }])
    expect(withFamily.get(ENGINE_CAPTURE_ID)?.facts.launchedBrowser).toBe(true)
    expect(render(withFamily)).toContain(LAUNCHED_BODIES_LABEL)
    expect(render(withFamily)).not.toContain(BACKGROUND_BODIES)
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
      const resolved = resolveCaptureEngineFacts(signed, true).get(ENGINE_CAPTURE_ID)
      expect(resolved?.launchedPersonaLabel, method).toBeUndefined()
      expect(resolved?.backgroundPersonaLabel, method).toBeUndefined()
      expect(reportOf(entries), method).not.toContain(PERSONA_LABEL)
    }
  })

  it('prints no Persona row over a chain that did not verify', () => {
    const html = reportOf([engineCaptureEntry({ ...LAUNCHED, ...PERSONA }, 7)], false)
    expect(html).not.toContain(PERSONA_LABEL)
    expect(html).not.toContain('Harbor Desk')
    expect(html).toContain('Capture engine fields not reported')
  })

  // #543: Birdbrain rendered the page through the Persona's session, and nobody was present.
  describe('and on a background Capture', () => {
    const BACKGROUND = { method: 'background', ...PERSONA }
    const BACKGROUND_ROW = row('Persona', 'Harbor Desk, persona session used')

    it('prints the label and the wording on the row after the Method row', () => {
      const html = reportOf([engineCaptureEntry(engineFields(BACKGROUND), 7)], true, {
        method: 'background'
      })
      expect(html).toContain(`${row('Method', 'background')}${BACKGROUND_ROW}`)
      expect(html.split(PERSONA_LABEL)).toHaveLength(2)
      expect(html).not.toContain('launched browser')
    })

    it('escapes the label', () => {
      const fields = engineFields({ ...BACKGROUND, personaLabel: 'Desk <b>&"' })
      expect(reportOf([engineCaptureEntry(fields, 7)])).toContain(
        row('Persona', 'Desk &lt;b&gt;&amp;&quot;, persona session used')
      )
    })

    it('prints the label of the signed entry, never the row', () => {
      const html = reportOf([engineCaptureEntry(engineFields(BACKGROUND), 7)], true, {
        method: 'background',
        personaId: 'p-forged',
        personaLabel: 'Forged Desk'
      })
      expect(html).toContain(BACKGROUND_ROW)
      expect(html).not.toContain('Forged Desk')
    })

    it('prints no Persona row for an entry with no Persona, whatever the Capture row says', () => {
      const html = reportOf([engineCaptureEntry(engineFields({ method: 'background' }), 7)], true, {
        method: 'background',
        ...PERSONA
      })
      expect(html).not.toContain(PERSONA_LABEL)
      expect(html).not.toContain('Harbor Desk')
    })

    it('prints the Persona of an entry with no capture engine field, and no engine block', () => {
      const entries = [engineCaptureEntry(BACKGROUND, 7)]
      expect(
        resolveCaptureEngineFacts(signedEntries(entries), true).get(ENGINE_CAPTURE_ID)
      ).toEqual({ facts: {}, chainVerified: true, backgroundPersonaLabel: 'Harbor Desk' })

      const verified = reportOf(entries)
      expect(verified).toContain(BACKGROUND_ROW)
      expect(verified).not.toContain('Artifact inventory')

      const unverified = reportOf(entries, false)
      expect(unverified).not.toContain(PERSONA_LABEL)
      expect(unverified).not.toContain('Capture engine fields not reported')
    })

    it('prints no Persona row over a chain that did not verify', () => {
      const html = reportOf([engineCaptureEntry(engineFields(BACKGROUND), 7)], false)
      expect(html).not.toContain(PERSONA_LABEL)
      expect(html).not.toContain('Harbor Desk')
    })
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

    it('prints the Persona of a background entry only from a line nobody edited', () => {
      const [line] = buildSignedChain([
        engineCaptureEntry(engineFields({ method: 'background', ...PERSONA }), 7)
      ])
      const signed = reportOver([line])
      expect(signed).toContain(row('Persona', 'Harbor Desk, persona session used'))

      const edited = line.replace('"Harbor Desk"', '"Forged Desk"')
      expect(edited).not.toBe(line)
      const html = reportOver([edited])
      expect(html).not.toContain(PERSONA_LABEL)
      expect(html).not.toContain('Forged Desk')
      expect(html).not.toContain('Harbor Desk')
    })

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
    // The method section speaks of a capture taken without a click in every report.
    expect(exhibitSheets(html)).not.toContain('without a click')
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
    expect(exhibitSheets(html)).toContain('without a click')
    expect(html).not.toMatch(/witness/i)
  })
})

// #2380, the Companion design's D13: what a `companion` Capture's method means, and what its entry
// records, printed only in a report that holds one.
describe('report.html on a companion Capture', () => {
  const SOURCE_ID = 'source-capture-id'
  const MEANING =
    "The method companion names a capture taken through the Birdbrain Companion in the Operator's " +
    'own browser, after the page had loaded. Such a capture is operator-witnessed. It holds no ' +
    'Transaction Record and no Bound TLS Details and records no HTTP status, and the page was not ' +
    'sent through the Egress. It can hold a PDF. Where its exhibit prints an inventory, a ' +
    'screenshot that was not stored is listed there with the reason.'
  const companion = (fields = companionFields(), captureId = ENGINE_CAPTURE_ID) =>
    engineCaptureEntry({ ...fields, captureId }, 8)
  const duplicate = (fields = companionFields()) =>
    companion({
      ...fields,
      method: 'duplicate',
      duplicateOfCaptureId: SOURCE_ID,
      duplicatedAt: '2026-12-30T12:30:00.000Z'
    })

  // The report on one read of line-wrapped prose.
  function reportOf(
    entries: Record<string, unknown>[],
    { chainVerified = true, row = {} }: { chainVerified?: boolean; row?: Partial<Capture> } = {}
  ): string {
    const signed = signedEntries(entries)
    expect(signed.every((entry) => ManifestEntrySchema.safeParse(entry).success)).toBe(true)
    return buildHtmlReport(
      reportData([capture({ method: 'companion', ...row })], {
        captureEngineByCaptureId: resolveCaptureEngineFacts(signed, chainVerified)
      }),
      OPTIONS
    ).replace(/\s+/g, ' ')
  }

  it('says once what the method means, in the method section', () => {
    const html = reportOf([companion()])
    expect(html.split(MEANING)).toHaveLength(2)
    expect(exhibitSheets(html)).not.toContain(MEANING)
    expect(html.indexOf(MEANING)).toBeGreaterThan(
      html.indexOf('<h2>Method of capture and preservation</h2>')
    )
  })

  it('says it for an entry with no capture engine field, and prints no engine block', () => {
    const entries = [companion({ method: 'companion' })]
    expect(resolveCaptureEngineFacts(signedEntries(entries), true).get(ENGINE_CAPTURE_ID)).toEqual({
      facts: {},
      chainVerified: true,
      companion: true
    })
    const html = reportOf(entries)
    expect(html).toContain(MEANING)
    expect(html).not.toContain('Artifact inventory')
  })

  // The sentence says what the printed method means and quotes no entry, so a chain that did not
  // verify does not remove it.
  it('says it over a chain that did not verify, and quotes no value there', () => {
    const html = reportOf([companion()], { chainVerified: false })
    expect(html).toContain(MEANING)
    expect(html).toContain('Capture engine fields not reported')
    expect(html).not.toContain('Artifact inventory')
  })

  it('says it from the signed entry only, never from the Capture row', () => {
    const fields = engineFields({ method: 'background' })
    expect(reportOf([engineCaptureEntry(fields, 8)])).not.toContain('The method companion')
    expect(reportOf([companion()], { row: { method: 'background' } })).toContain(MEANING)
  })

  it('never says that images were pinned, and explains the two pinning counts', () => {
    const html = reportOf([companion()])
    expect(html).toContain(
      'Page archive (MHTML):</strong> taken. No Image Source Pinning runs for a capture taken ' +
        "through the Companion, so no image was pinned before the screenshot or the save; the entry's " +
        'two pinning counts, 12 and 10, are not the result of a pin.'
    )
    expect(html).not.toContain('offered as a set of sources and pinned')
    expect(html).not.toContain('browser Birdbrain launched, so no image')
  })

  it.each([
    [SCREENSHOT_FAILED, 'not stored: the capture engine attempted this file and stored none'],
    [
      SCREENSHOT_TURNED_OFF,
      'not taken: the setting for screenshots was off when this capture was taken'
    ]
  ])('names a screenshot absent as $reason, with the reason', (screenshot, text) => {
    const html = reportOf([companion(companionFieldsWithout(screenshot))], {
      row: { screenshotHash: undefined }
    })
    expect(html).toContain(`<li><strong>Screenshot:</strong> ${text}.</li>`)
  })

  it('says that no network recording ran, and why', () => {
    const html = reportOf([companion()])
    expect(html).toContain(
      'Transaction Record:</strong> not taken: no network recording ran, because the page had ' +
        'loaded before the Companion attached to it.'
    )
    expect(html).not.toContain('the network recording did not cover this page')
  })

  it('finds the method by the id the signed entry names when the row was renamed', () => {
    const facts = resolveCaptureEngineFacts(signedEntries([companion()]), true)
    const html = buildHtmlReport(
      reportData([capture({ id: 'renamed-row-id', method: 'companion' })], {
        chainIdByCaptureId: new Map([['renamed-row-id', ENGINE_CAPTURE_ID]]),
        captureEngineByCaptureId: facts
      }),
      OPTIONS
    )
    expect(html.replace(/\s+/g, ' ')).toContain(MEANING)
  })

  it('still renders the screenshot line for the same Capture with its screenshot', () => {
    expect(reportOf([companion()])).toContain(
      '<strong>Screenshot:</strong> taken, 1280 × 24800 pixels, of a content area of 1280 × 40000 CSS'
    )
  })

  it('does not say that a network recording ran before its PDF', () => {
    const html = reportOf([companion()])
    expect(html).toContain(
      'PDF:</strong> taken, printed after the other files were taken; the entry'
    )
    expect(html).not.toContain('printed after network collection stopped')
  })

  it('says when Scroll-to-load was not requested', () => {
    const html = reportOf([companion(companionFields({ scrollToLoad: SCROLL_NOT_REQUESTED }))])
    expect(html).toContain(
      '<p class="note-title">Scroll-to-load</p> <p>Not requested, so it did not run.</p>'
    )
    expect(reportOf([companion()])).toContain('<p>Requested, and ran; ')
  })

  it("words a Duplicate's files by the companion entry it copies, and not its method", () => {
    const html = reportOf(
      [
        companion(companionFields(), SOURCE_ID),
        duplicate(companionFieldsWithout(SCREENSHOT_FAILED))
      ],
      { row: { method: 'duplicate' } }
    )
    expect(html).toContain('for a capture taken through the Companion, so no image was pinned')
    expect(html).toContain('<strong>Screenshot:</strong> not stored:')
    expect(html).not.toContain('The method companion')
  })

  // An archive import can rename the source's row, and the Duplicate names it by that row id.
  it('words a Duplicate by the companion entry that took its bytes when its source id is in no entry', () => {
    const html = reportOf([companion(companionFields(), 'id-before-the-import'), duplicate()], {
      row: { method: 'duplicate' }
    })
    expect(html).toContain('for a capture taken through the Companion, so no image was pinned')
    expect(html).toContain('printed after the other files were taken')
    expect(html).toContain('not taken: no network recording ran, because')
  })

  it("claims neither pinning nor a recording when no entry took a companion Duplicate's bytes", () => {
    const html = reportOf([duplicate()], { row: { method: 'duplicate' } })
    expect(html).toContain(
      'Page archive (MHTML):</strong> taken. The manifest entries this report read do not include ' +
        'the one this capture was copied from, so the report does not say whether Image Source ' +
        "Pinning ran. The entry's two pinning counts are 12 and 10."
    )
    expect(html).toContain('not taken: no network recording covered this page.')
    expect(html).toContain('PDF:</strong> taken; the entry anchors it')
    expect(html).not.toContain('offered as a set of sources and pinned')
    expect(html).not.toContain('network collection stopped')
  })

  it('leaves the wording of a background Duplicate with no source entry as it was', () => {
    const html = reportOf([duplicate(engineFields())], { row: { method: 'duplicate' } })
    expect(html).toContain('offered as a set of sources and pinned')
    expect(html).toContain('printed after network collection stopped')
  })

  // `page-not-recorded` fits a copy of a `companion` Capture too, and so does the Content Hash of a
  // `companion` entry with the same bytes. The family decides before either.
  it.each([
    ['no other entry', []],
    [
      'a companion entry that took the same bytes',
      [companion(companionFields(), 'companion-of-the-same-bytes')]
    ]
  ])('words a launched Duplicate by the family it signs, beside %s', (_beside, others) => {
    const own = duplicate({ ...companionFields(), browserFamily: 'chrome' })
    for (const other of others) expect(other.contentHash).toBe(own.contentHash)
    const html = reportOf([...others, own], { row: { method: 'duplicate' } })
    expect(html).toContain('in a browser Birdbrain launched, so no image was pinned')
    expect(html).not.toContain('through the Companion, so no image was pinned')
    expect(html).toContain('not taken: the network recording did not cover this page.')
    expect(html).toContain('printed after network collection stopped')
    expect(html).not.toContain('offered as a set of sources and pinned')
    expect(html).not.toContain('do not include the one this capture was copied from')
  })
})

// Ticket W2.5 of the copy plan (#2361): the report says what a check showed and no more. Each state
// is read from the exhibit's own sheet, because the legend prints every state in every report.
describe('what report.html says about a result, the Manifest and a time', () => {
  const HASH = 'c'.repeat(64)

  const words = (html: string): string => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')

  const checked = (overrides: Partial<HashVerification> = {}): HashVerification => ({
    captureId: ENGINE_CAPTURE_ID,
    url: 'https://example.com/page',
    title: 'Page',
    storedHash: ENGINE_HASHES.page,
    computedHash: ENGINE_HASHES.page,
    status: 'verified',
    manifestIndex: 4,
    trustedTime: 'none',
    ...overrides
  })

  const file = (overrides: Partial<ExportFileExhibit> = {}): ExportFileExhibit => ({
    id: 'file-1',
    kind: 'document',
    origin: 'upload',
    exhibitNumber: 2,
    citation: '2',
    name: 'statement.pdf',
    contentHash: HASH,
    storedPath: 'documents/file-1.pdf',
    sizeBytes: 10,
    committedAt: '2026-10-18T12:10:00.000Z',
    manifestIndex: 7,
    packagedPath: 'documents/file-1.pdf',
    timestampTokenPath: null,
    derivedFiles: [],
    trustedTime: { trustedTime: 'none' },
    entrySignature: 'signed',
    ...overrides
  })

  const fileChecked = (
    status: ExhibitVerification['status'],
    reason?: string
  ): ExhibitVerification => ({
    exhibitId: 'file-1',
    caseId: ENGINE_CASE_ID,
    kind: 'document',
    status,
    ...(reason ? { reason } : {})
  })

  const captureReport = (
    verification: Partial<HashVerification>,
    row: Partial<Capture> = {},
    extra: Partial<ReportData> = {}
  ): string =>
    buildHtmlReport(
      reportData([capture(row)], { verifications: [checked(verification)], ...extra }),
      OPTIONS
    )

  const fileReport = (overrides: Partial<ExportFileExhibit>): string =>
    buildHtmlReport(reportData([], { fileExhibits: [file(overrides)] }), OPTIONS)

  const CHAIN_BROKEN =
    'The Manifest chain did not verify, or the check found no entry in it that matches this ' +
    "exhibit, so this result does not show the exhibit's place in the chain. It does not say " +
    'whether the stored bytes changed. Reported reason: Entry 3 does not follow entry 2.'

  it('names the Manifest Entry a matching Capture was checked against', () => {
    const html = captureReport({})
    expect(words(exhibitSheets(html))).toContain(
      'Matches the recorded hash The stored page matches the hash recorded for this capture, and ' +
        'Manifest Entry #4 records the same hash. Each other file that entry names matches the ' +
        'hash it records for that file. The Manifest chain reconciles.'
    )
    expect(html).toContain('1 / 1')
    expect(words(html)).toContain('1 of 1 marked “Matches the recorded hash”')
  })

  it('says no entry was looked for when the case record names none', () => {
    const sheet = words(exhibitSheets(captureReport({ manifestIndex: undefined })))
    expect(sheet).toContain(
      'The stored page matches the hash recorded for this capture. The case record names no ' +
        'Manifest Entry for this capture and the check did not look for one, so that hash is the ' +
        "case record's own, and the capture's other files were not checked."
    )
    expect(sheet).not.toContain('Manifest Entry #')
  })

  it.each([
    [7, 'The stored file matches the hash in its Manifest Entry, #7, and the Manifest chain'],
    [null, 'The stored file matches the hash in its Manifest Entry, and the Manifest chain']
  ])('states a matching file recorded at entry %s', (manifestIndex, sentence) => {
    const html = fileReport({ manifestIndex, verification: fileChecked('verified') })
    expect(words(exhibitSheets(html))).toContain(
      `Matches the recorded hash ${sentence} reconciles.`
    )
    expect(html).toContain('1 / 1')
  })

  it('counts a chain-broken Capture out, and prints the reason beside it', () => {
    const html = captureReport({
      status: 'chain-broken',
      reason: 'Entry 3 does not follow entry 2'
    })
    expect(words(exhibitSheets(html))).toContain(`Chain check failed ${CHAIN_BROKEN}`)
    expect(html).toMatch(/0 \/ 1<\/[^>]+>\s*<[^>]+>Marked “Matches the recorded hash”</)
  })

  it('says the same of a chain-broken file', () => {
    const html = fileReport({
      verification: fileChecked('chain-broken', 'Entry 3 does not follow entry 2')
    })
    expect(words(exhibitSheets(html))).toContain(`Chain check failed ${CHAIN_BROKEN}`)
  })

  it('says of a changed exhibit only that it no longer matches', () => {
    expect(
      words(exhibitSheets(captureReport({ status: 'tampered', reason: 'Screenshot differs' })))
    ).toContain(
      'Changed since capture A stored file of this capture no longer matches the hash recorded ' +
        'for it. Reported reason: Screenshot differs.'
    )
    expect(words(exhibitSheets(fileReport({ verification: fileChecked('tampered') })))).toContain(
      'Changed since capture The stored file no longer matches the hash recorded for this exhibit.'
    )
  })

  it('words the signature and the time of an exhibit', () => {
    const CLOCK =
      'The time shown is the one in the case record, which Birdbrain takes from the clock of the ' +
      'computer that records an exhibit. This report gives no independent corroboration of that ' +
      'time.'
    const sheet = (overrides: Partial<ExportFileExhibit>): string =>
      words(exhibitSheets(fileReport(overrides)))

    const plain = sheet({})
    expect(plain).toContain(
      'Present The Manifest Entry for this exhibit has a signature field. Birdbrain signs an ' +
        'entry with RSA over its Entry Hash. This row says only that the field is present, not ' +
        'that the signature verifies. VERIFY.md gives the check and the key to use.'
    )
    expect(plain).toContain(
      `No RFC 3161 token attesting this exhibit's Content Hash is retained. ${CLOCK}`
    )
    expect(plain).toContain(
      'Not verified in this export · Local clock only · recorded 2026-10-18T12:10:00Z'
    )
    expect(plain).toContain(`Content Hash (SHA-256) ${HASH}`)
    expect(plain).toContain('This exhibit is a file added to the case (recorded origin: upload).')

    expect(sheet({ trustedTime: { trustedTime: 'pending' } })).toContain(
      "No RFC 3161 token attesting this exhibit's Content Hash is recorded; the Manifest does " +
        `not state whether one was ever requested. ${CLOCK}`
    )
    const stamped = sheet({
      trustedTime: {
        trustedTime: 'rfc3161',
        tsaName: 'Test Authority',
        stampedAt: '2026-10-18T12:11:00.000Z'
      }
    })
    expect(stamped).toContain(
      "The retained token states, as the assertion of Test Authority, that this exhibit's " +
        'Content Hash existed no later than 2026-10-18T12:11:00Z. This report has not checked ' +
        "the authority's signature; VERIFY.md step 6 gives that check. The token dates " +
        'the hashed bytes only. It does not show where they came from or who published them.'
    )
    expect(stamped).toContain('RFC 3161 token retained · recorded 2026-10-18T12:10:00Z')

    expect(sheet({ entrySignature: 'unsigned-legacy' })).toContain(
      "Absent No per-entry signature covers this exhibit's Manifest Entry. An entry written " +
        'before per-entry signing has none. An entry whose schema version requires a signature ' +
        'fails the check of the Manifest chain without one.'
    )
    expect(sheet({ entrySignature: 'no-entry' })).toContain(
      'No Manifest Entry found This report found no Manifest Entry for this exhibit, so it has ' +
        'no signature to report.'
    )
  })

  it('says an older HTML Capture is not enclosed, not that a file could not be read', () => {
    const HTML_PAGE =
      'This capture was stored as an HTML page by an older version of Birdbrain, and an ' +
      'Evidence Package does not enclose that file. The metadata below'
    const UNREAD =
      'The MHTML archive for this capture could not be read when this package was assembled. ' +
      'The metadata below'
    const older = words(captureReport({ status: 'legacy' }, { format: 'html' }))
    expect(older).toContain(HTML_PAGE)
    expect(older).not.toContain('could not be read when this package was assembled')
    const unread = words(captureReport({ status: 'missing' }))
    expect(unread).toContain(UNREAD)
    expect(unread).not.toContain('stored as an HTML page by an older version')
  })

  it('says that a file is not enclosed only when the package holds no copy of it', () => {
    const NOT_ENCLOSED =
      'Stored file not available The stored bytes of this exhibit could not be read when this ' +
      'package was assembled.'
    expect(words(exhibitSheets(fileReport({ packagedPath: null })))).toContain(NOT_ENCLOSED)
    expect(words(fileReport({}))).not.toContain('Stored file not available')
  })

  it.each([
    ['in the Evidence Package', 'screenshots/shot.png'],
    ['held by the tool', null]
  ])('says that the original of an annotated image is %s', (where, screenshot) => {
    const html = captureReport(
      {},
      {},
      {
        screenshots: new Map([[ENGINE_CAPTURE_ID, packageFileOf(Buffer.from('image'))]]),
        annotations: new Map([
          [
            ENGINE_CAPTURE_ID,
            {
              drawn: [{ author: 'Casey Operator', self: true, counts: { rect: 1 } }],
              legend: [],
              leftOut: []
            }
          ]
        ]),
        packagedPaths: new Map([
          [
            ENGINE_CAPTURE_ID,
            { pageArchive: null, screenshot, timestampToken: null, screenshotDigest: HASH }
          ]
        ])
      }
    )
    expect(words(exhibitSheets(html))).toContain(
      `1 annotation and 0 Redactions were drawn for this report. The original is ${where}.`
    )
  })

  it('says on the sheet of an absent Capture why its row is kept', () => {
    expect(words(exhibitSheets(captureReport({ status: 'missing' })))).toContain(
      'Absent The stored artifact could not be read at verification time. This row is retained ' +
        'rather than removed so that the gap is visible.'
    )
  })

  describe('of a Shared Case', () => {
    const OTHER_CHAIN = "The chain of another member is checked under that member's key;"
    const sharedReport = (chainPaths: string[]): string => {
      const sharedCase: ExportSharedCase = {
        verified: true,
        finding: null,
        members: [
          {
            installationId: 'install-1',
            memberCode: 'CO',
            operatorName: 'Casey',
            role: 'owner',
            revoked: false
          },
          {
            installationId: 'install-2',
            memberCode: 'RP',
            operatorName: 'Robin',
            role: 'member',
            revoked: false
          }
        ],
        lineage: [],
        exclusions: [],
        chainPaths
      }
      return words(captureReport({}, {}, { sharedCase }))
    }

    it('names no other chain when the export holds none', () => {
      const report = sharedReport([])
      expect(report).not.toContain('The chain of another member')
      expect(report).toContain(
        'Shared Case This Case is shared. Each member keeps its own signed chain. The export ' +
          "entry is signed with the exporting member's installation key. CO"
      )
    })

    it('says how to check the chain of another member', () => {
      expect(sharedReport([memberChainPath('install-2')])).toContain(
        `${OTHER_CHAIN} VERIFY.md step 4a says how to find it.`
      )
    })
  })

  it('prints the sections around the exhibits', () => {
    const html = captureReport({ status: 'legacy' })
    const report = words(html)
    const sentences = [
      'Operator and tool',
      'This report states what Birdbrain recorded and the result of each check it ran. It does ' +
        'not show that the captured content is true, and the Manifest does not constrain the ' +
        "Operator, who holds this installation's signing key.",
      'Any page numbers come from the program that printed this report. Sections and exhibits ' +
        'are listed in document order.',
      'Of each exhibit marked “Matches the recorded hash”: that its stored page or file matches ' +
        'the SHA-256 recorded for it. Where that result names a Manifest Entry, that the entry ' +
        'records the same Content Hash, in a hash-chained Manifest. Where the exhibit says “RFC ' +
        '3161 token retained”, that the token names this Content Hash and a time. The token ' +
        "states, as the authority's assertion, that the hash existed no later than that time; " +
        "this report has not checked the authority's signature. This is stated for each exhibit " +
        'and never for the package as a whole: the ' +
        'exhibit index gives each result, and any capture recorded there as changed since ' +
        'capture, chain check failed, absent, legacy or not verified is excluded from this ' +
        'statement.',
      'Operator name, role and organization are entered by the operator and are not ' +
        'cryptographically authenticated by Birdbrain. Nor that the Operator, who holds this ' +
        "installation's signing key, did not write a new, consistent chain. A trusted timestamp " +
        'rests on the authority that issued it, not on the Operator.',
      'it is labeled as corroboration',
      'Every capture time shown is the one in the case record. Birdbrain takes it from the clock ' +
        'of the computer that records the capture. A timestamp token states the ' +
        "authority's own time, which the exhibit prints separately. No exhibit is presented as " +
        'timestamped unless a token is retained for it.',
      "Each page was saved as an MHTML archive, so the page's HTML and the stylesheets and " +
        'images the browser had loaded are kept together in one file rather than fetched again ' +
        'at reading time. A Capture made by an older version may be an HTML page instead; its ' +
        'exhibit says so. The saved page was hashed with SHA-256 when it was stored. A Capture ' +
        'can also hold a screenshot. One that Birdbrain rendered itself, or took in a browser it ' +
        'launched, can also hold a Transaction Record and, unless it was taken without a click, ' +
        'a PDF. Where the Manifest Entry carries an inventory and the Manifest chain verified, ' +
        'the exhibit prints what it records about the files taken, with its reason for a ' +
        'Transaction Record or a PDF that was not.',
      'Each exhibit that has a Manifest Entry has its digest recorded there, with the entry ' +
        "index, the previous entry's hash and the hash of the entry itself. The exhibit says " +
        'when it has none. Editing, removing or reordering a line breaks the chain at that ' +
        'point. Removing lines from the end leaves a shorter chain that still reconciles, which ' +
        'is why the head, where this report has one, is printed below and, in a package, signed ' +
        'into the export entry. A chain rewritten whole with no signatures can also reconcile; ' +
        'its exhibits then show no signature. An entry written since per-entry signing began is ' +
        'signed with the key of the installation that wrote it. The Operator holds this ' +
        "installation's key, so they could write a new, consistent chain. Changing a capture's " +
        'bytes does not break the chain; hashing the file again and comparing it with the entry ' +
        'finds that.',
      'Where an exhibit has an RFC 3161 token, its Content Hash, not its content, was sent to a ' +
        'Time-Stamping Authority and the token it returned was kept and bundled under ' +
        'timestamps/ . A token asserts that the digest existed',
      'Where annotations or Redactions are drawn on an exhibit image, the exhibit says so. ' +
        'Drawing them does not change the stored image.',
      "Manifest reference The Manifest, with the other members' chains this installation holds " +
        'in a Shared Case, holds entries Birdbrain wrote for captures, committed files, ' +
        'deletions, timestamps, imports, and exported packages and archives, and each entry ' +
        'names the installation that wrote it. A report exported on its own writes no entry. The ' +
        'Manifest does not record who held the files. A capture made before the Manifest existed ' +
        'has no entry; its exhibit says so. The values below identify the Manifest state this ' +
        'report was generated against.',
      'The chain must reconcile to any head hash printed under “Manifest reference”.',
      'For each capture entry, hash its stored page in pages/ and, where the entry records them, ' +
        'its screenshot, Transaction Record and PDF. Those three are named by their own SHA-256.',
      'An entry written before entries were signed carries no signature, so step 2 does not ' +
        'cover it.',
      'Verify each signed entry of manifest.jsonl against signing-public-key.pem . A pass shows ' +
        'that the holder of that key signed the entry, not who that was. ' +
        KEY_COMPARISON,
      'evidence.json lists every other file in this package with its SHA-256, except ' +
        "export-entry.json . That file is this export's signed Manifest Entry, written after the " +
        'index; VERIFY.md says how to check it.'
    ]
    for (const sentence of sentences) expect(report).toContain(sentence)

    expect(report).not.toMatch(/chain of custody/i)
    expect(report).not.toMatch(/local system clock|system clock only/)
    expect(report).not.toMatch(/artefact|organisation|labelled|behaviour/)
    expect(html).not.toContain('>Verified<')
  })

  it('says why it names no head when it was given none', () => {
    const html = captureReport({}, {}, { manifestHead: null })
    // Once on the cover and once under "Manifest reference".
    expect(
      html.split(
        'Not available: the Manifest holds no entry, or this export could not read its last line.'
      )
    ).toHaveLength(3)
    expect(html).not.toContain('Head entry hash')
  })

  it('names the Manifest file as hash-chained and no more', () => {
    const html = captureReport({})
    const row = html.match(
      /<div class="field-label">Manifest file<\/div>\s*<div class="field-value">(.*?)<\/div>/s
    )?.[1]
    expect(row).toBe('<code>manifest.jsonl</code> (hash-chained)')
    expect(html).not.toContain('append-only')
  })

  it('says whose roots are enclosed in step 6', () => {
    expect(words(captureReport({}))).toContain(
      'one of the self-signed roots shipped in this package: tsa-root.pem (DigiCert), ' +
        'tsa-root-freetsa.pem (FreeTSA). The package encloses a root for each service that ' +
        "Birdbrain knows and a token in its chains names. A token of another service needs that service's own root, and is not fully checked until then. Each file is a convenience copy, not an independent anchor:"
    )
  })

  it('keeps the exhibit tag on one line', () => {
    const html = captureReport({})
    expect(html).toContain('<span class="exhibit-tag">Exhibit 1</span>')
    const style = html.slice(html.indexOf('<style>'), html.indexOf('</style>'))
    expect(style).toMatch(/\.exhibit-tag \{[^}]*white-space: nowrap;/)
  })

  it('counts no exhibit as matching when no verification ran', () => {
    expect(words(buildHtmlReport(reportData([capture()]), OPTIONS))).toContain(
      'No verification was run for this export , so no exhibit is counted as matching its ' +
        'recorded hash; the figure is not a finding of failure.'
    )
  })

  it('names no section for the failure of the chain that names a Derived File', () => {
    const derived = {
      id: 'derived-1',
      derivation: 'thumbnail',
      toolVersion: '0.4.0',
      contentHash: HASH,
      storedPath: 'thumbnails/derived-1.webp',
      anchoring: 'chain-unverified' as const,
      packagedPath: 'documents/derived-1.webp',
      manifestIndex: 8
    }
    expect(words(fileReport({ derivedFiles: [derived] }))).toContain(
      'It is enclosed so that a reviewer can check it against the manifest directly.'
    )
  })

  it('explains each state of the index in the legend', () => {
    const [, legend] = captureReport({}).match(
      /How to read the state column<\/p>([\s\S]*?)<\/section>/
    )!
    const rows = [...legend.matchAll(/<div class="legend-row">([\s\S]*?)<\/div>/g)].map((m) =>
      m[1]
        .replace(/<[^>]+>/g, '|')
        .replace(/\s+/g, ' ')
        .split('|')
        .map((part) => part.trim())
        .filter(Boolean)
    )
    expect(rows).toEqual([
      [
        'Matches the recorded hash',
        'The stored page or file matches the hash recorded for it. The exhibit says whether a ' +
          'Manifest Entry holds that hash too.'
      ],
      ['Changed since capture', 'A stored file no longer matches the hash recorded for it.'],
      [
        'Chain check failed',
        'The Manifest chain did not verify, or the check found no entry in it that matches this ' +
          'exhibit. This does not say whether the bytes changed.'
      ],
      [
        'Absent',
        'The stored artifact could not be read at verification time. The row is retained rather ' +
          'than removed.'
      ],
      [
        'Legacy record',
        'The capture predates the hash-chained manifest; its digest is recorded but not chain-bound.'
      ],
      [
        'Not verified in this export',
        'No verification ran for this exhibit, so no result is stated.'
      ],
      [
        'Not readable by this build',
        'The Manifest holds an entry from a newer Birdbrain. This is not a finding of alteration.'
      ],
      [
        'Local clock',
        "No RFC 3161 token attesting this exhibit's Content Hash is retained; the recorded time " +
          'is the one in the case record, which Birdbrain takes from the clock of the computer ' +
          'that records an exhibit.'
      ]
    ])
  })
})
