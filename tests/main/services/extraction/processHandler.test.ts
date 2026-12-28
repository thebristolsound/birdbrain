import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import * as cheerio from 'cheerio'
import type { Selector } from '@shared/types'
import * as dataExtractor from '@main/services/dataExtractor'
import * as fieldExtractor from '@main/services/search/fieldExtractor'
import {
  handleExtractionMessage,
  handleProcessMessage,
  handleSelectorCheckMessage
} from '@main/services/extraction/processHandler'
import {
  FIXTURE_DIR,
  FIXTURE_KNOWN_ANSWERS,
  rowKeys
} from '../../../helpers/extractionKnownAnswers'
import { pagePastNodeLimit } from '../../../helpers/htmlParserInputs'

vi.mock('cheerio', { spy: true })

describe('handleExtractionMessage', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-extraction-handler-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  for (const [fixture, expected] of Object.entries(FIXTURE_KNOWN_ANSWERS)) {
    it(`returns the known rows for ${fixture}`, () => {
      const reply = handleExtractionMessage({
        id: 7,
        mhtmlPath: join(FIXTURE_DIR, fixture),
        htmlPath: join(dir, 'absent.html')
      })
      if (!reply.ok) throw new Error(`extraction failed: ${reply.error.message}`)
      expect(reply.id).toBe(7)
      expect(rowKeys(reply.rows)).toEqual(expected)
      expect(reply.durationMs).toBeGreaterThan(0)
    })
  }

  it('reads a legacy Capture from its .html file when there is no MHTML', () => {
    const htmlPath = join(dir, 'legacy.html')
    writeFileSync(htmlPath, '<html><body>write to wren@desk.example.net</body></html>')
    const reply = handleExtractionMessage({ id: 1, mhtmlPath: join(dir, 'none.mhtml'), htmlPath })
    expect(reply).toMatchObject({ ok: true })
    expect(reply.ok && rowKeys(reply.rows)).toEqual([
      'Infrastructure|Domain Reference|desk.example.net',
      'Infrastructure|Email Address|wren@desk.example.net'
    ])
  })

  it('reports the parser error for a page that cannot be read, not a page with no data', () => {
    vi.mocked(cheerio.load).mockImplementationOnce(() => {
      throw new TypeError('the parser threw')
    })
    expect(
      handleExtractionMessage({
        id: 2,
        mhtmlPath: join(FIXTURE_DIR, 'cnn-pope-synthetic.mhtml'),
        htmlPath: join(dir, 'absent.html')
      })
    ).toMatchObject({
      id: 2,
      ok: false,
      error: { name: 'TypeError', code: null, message: 'the parser threw' }
    })
  })

  it('answers for a page past the node limit: a failed extraction and a partial build', () => {
    const htmlPath = join(dir, 'large.html')
    writeFileSync(htmlPath, pagePastNodeLimit())
    const reply = handleExtractionMessage({
      id: 3,
      mhtmlPath: join(dir, 'none.mhtml'),
      htmlPath,
      fieldUrl: 'https://desk.example.net/large'
    })
    expect(reply).toMatchObject({
      id: 3,
      ok: false,
      error: { message: 'The page builds more than one page may hold.' },
      fieldBuild: { ok: true, result: { fields: [], outcome: 'partial' } }
    })
    const build = reply.fieldBuild?.ok ? reply.fieldBuild.result.skippedJson : null
    expect(JSON.parse(build ?? 'null')).toMatchObject({ mainDocumentSkipped: true })
  }, 60_000)

  it('prefers the MHTML when both files exist', () => {
    const htmlPath = join(dir, 'legacy.html')
    writeFileSync(htmlPath, '<html><body>write to wren@desk.example.net</body></html>')
    const reply = handleExtractionMessage({
      id: 1,
      mhtmlPath: join(FIXTURE_DIR, 'cnn-iran-synthetic.mhtml'),
      htmlPath
    })
    expect(reply.ok && rowKeys(reply.rows)).toEqual(
      FIXTURE_KNOWN_ANSWERS['cnn-iran-synthetic.mhtml']
    )
  })

  it('builds Case search fields in the utility process', () => {
    const mhtmlPath = join(dir, 'page.mhtml')
    const textPath = join(dir, 'page.txt')
    const url = 'https://quillmere.example.net/page'
    writeFileSync(
      mhtmlPath,
      [
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; type="text/html"; boundary="B"',
        '',
        '--B',
        'Content-Type: text/html',
        `Content-Location: ${url}`,
        '',
        '<a href="/contact">Contact</a>',
        '--B--',
        ''
      ].join('\r\n')
    )
    writeFileSync(
      textPath,
      'From: Wren <wren@quillmere.example.net>\nMessage-ID: <1@quillmere.example.net>\n'
    )

    const reply = handleExtractionMessage({
      id: 5,
      mhtmlPath,
      htmlPath: join(dir, 'absent.html'),
      fieldUrl: url,
      textPath
    })

    expect(reply.ok).toBe(true)
    if (!reply.ok || !reply.fieldBuild?.ok) throw new Error('field build failed')
    expect(reply.fieldBuild.result).toMatchObject({
      outcome: 'built',
      textHash: expect.any(String),
      fields: expect.arrayContaining([
        expect.objectContaining({ field: 'link.href', value: '/contact' }),
        expect.objectContaining({ field: 'header.from', norm: 'wren@quillmere.example.net' })
      ])
    })
    expect(reply.fieldBuild.durationMs).toBeGreaterThan(0)
  })

  it('reports a no-source field build when neither file exists', () => {
    const reply = handleExtractionMessage({
      id: 8,
      mhtmlPath: join(dir, 'none.mhtml'),
      htmlPath: join(dir, 'none.html'),
      fieldUrl: 'https://quillmere.example.net/none',
      textPath: join(dir, 'none.txt')
    })
    expect(reply).toMatchObject({ id: 8, ok: true, rows: [] })
    expect(reply.fieldBuild).toEqual({
      ok: true,
      result: { fields: [], textHash: null, outcome: 'no-source', skippedJson: null },
      durationMs: expect.any(Number)
    })
  })

  it('reports a read failure as a failed field build too, with the same error', () => {
    const htmlPath = join(dir, 'a-directory.html')
    mkdirSync(htmlPath)
    const reply = handleExtractionMessage({
      id: 9,
      mhtmlPath: join(dir, 'none.mhtml'),
      htmlPath,
      fieldUrl: 'https://quillmere.example.net/dir'
    })
    expect(reply).toMatchObject({ id: 9, ok: false, error: { code: 'EISDIR' } })
    expect(reply.fieldBuild).toEqual({
      ok: false,
      error: { name: 'Error', code: 'EISDIR', message: expect.any(String) },
      durationMs: 0
    })
  })

  it('reports a field extractor throw as a failed build and keeps the extracted rows', () => {
    vi.spyOn(fieldExtractor, 'extractFields').mockImplementation(() => {
      throw new Error('field extractor broke')
    })
    const reply = handleExtractionMessage({
      id: 10,
      mhtmlPath: join(FIXTURE_DIR, 'cnn-pope-synthetic.mhtml'),
      htmlPath: join(dir, 'none.html'),
      fieldUrl: 'https://quillmere.example.net/pope'
    })
    if (!reply.ok) throw new Error(`extraction failed: ${reply.error.message}`)
    expect(rowKeys(reply.rows)).toEqual(FIXTURE_KNOWN_ANSWERS['cnn-pope-synthetic.mhtml'])
    expect(reply.fieldBuild).toEqual({
      ok: false,
      error: { name: 'Error', code: null, message: 'field extractor broke' },
      durationMs: expect.any(Number)
    })
  })

  it('answers with no rows, without extracting, when neither file exists', () => {
    const extract = vi.spyOn(dataExtractor, 'extractData')
    const reply = handleExtractionMessage({
      id: 2,
      mhtmlPath: join(dir, 'none.mhtml'),
      htmlPath: join(dir, 'none.html')
    })
    expect(reply).toMatchObject({ id: 2, ok: true, rows: [] })
    expect(extract).not.toHaveBeenCalled()
  })

  it('tells an unreadable page file, a sound one with no HTML, one with HTML and no file apart', () => {
    const mhtmlPath = join(dir, 'page.mhtml')
    const htmlPath = join(dir, 'page.html')
    const request = { id: 6, mhtmlPath, htmlPath }
    expect(handleExtractionMessage(request)).toMatchObject({ ok: true, noHtml: 'no-file' })
    writeFileSync(htmlPath, '')
    expect.soft(handleExtractionMessage(request), 'empty legacy page').toMatchObject({
      ok: true,
      rows: [],
      noHtml: 'unreadable-page'
    })
    const part = (type: string, body: string): string =>
      `Content-Type: multipart/related; boundary="B"\r\n\r\n--B\r\nContent-Type: ${type}\r\n\r\n${body}\r\n--B--\r\n`
    for (const [name, mhtml, noHtml] of [
      ['empty file', '', 'unreadable-page'],
      ['NUL bytes', '\0'.repeat(4096), 'unreadable-page'],
      ['cut in its headers', 'MIME-Version: 1.0\r\nContent-Ty', 'unreadable-page'],
      [
        'no boundary',
        'MIME-Version: 1.0\r\nContent-Type: multipart/related\r\n\r\n',
        'unreadable-page'
      ],
      [
        'cut after its headers',
        'Content-Type: multipart/related; boundary="B"\r\n\r\n',
        'unreadable-page'
      ],
      ['image page', part('image/png', 'iVBORw0KGgo='), 'empty-page'],
      ['SVG page', part('image/svg+xml', '<svg/>'), 'empty-page'],
      ['XHTML page', part('application/xhtml+xml', '<html/>'), 'empty-page'],
      ['XML page', part('application/xml', '<feed/>'), 'empty-page']
    ]) {
      writeFileSync(mhtmlPath, mhtml)
      expect
        .soft(handleExtractionMessage(request), name)
        .toMatchObject({ ok: true, rows: [], noHtml })
    }
    const page = handleExtractionMessage({
      ...request,
      mhtmlPath: join(FIXTURE_DIR, 'cnn-pope-synthetic.mhtml')
    })
    expect(page.ok).toBe(true)
    expect(page).not.toHaveProperty('noHtml')
  })

  it('answers a read failure with the error name and errno code', () => {
    const htmlPath = join(dir, 'a-directory.html')
    mkdirSync(htmlPath)
    const reply = handleExtractionMessage({ id: 3, mhtmlPath: join(dir, 'none.mhtml'), htmlPath })
    expect(reply).toMatchObject({ id: 3, ok: false, error: { name: 'Error', code: 'EISDIR' } })
  })

  it('answers a non-Error throw with a generic error', () => {
    vi.spyOn(dataExtractor, 'extractData').mockImplementation(() => {
      throw 'not an Error'
    })
    const reply = handleExtractionMessage({
      id: 4,
      mhtmlPath: join(FIXTURE_DIR, 'cnn-pope-synthetic.mhtml'),
      htmlPath: join(dir, 'none.html')
    })
    expect(reply).toMatchObject({
      id: 4,
      ok: false,
      error: { name: 'Error', code: null, message: 'not an Error' }
    })
  })
})

// The launched browser's live Selector check (#2423), answered by the ingest rule.
describe('handleSelectorCheckMessage', () => {
  const selector = (id: string, pattern: string, isRegex = false): Selector => ({
    id,
    caseId: 'case-1',
    pattern,
    isRegex,
    enabled: true,
    createdAt: '2026-12-07T00:00:00.000Z'
  })
  const TEXT = 'Acme Widgets order ACME-4471 shipped'
  // selectorMatch.test.ts's pair: a match given 30 s, nowhere near finished at 1 ms.
  const BACKTRACKING = selector('slow', '(a+)+b', true)
  const BACKTRACKING_TEXT = `${'a'.repeat(23)}X/aaab`

  it('answers one outcome per Selector, in the order sent', () => {
    const brand = selector('brand', 'acme widgets')
    const order = selector('order', 'ACME-\\d{4}', true)
    const harbor = selector('harbor', 'harbor')
    const reply = handleSelectorCheckMessage({
      id: 11,
      kind: 'selectors',
      text: TEXT,
      selectors: [harbor, brand, order]
    })
    expect(reply).toEqual({
      id: 11,
      kind: 'selectors',
      outcomes: ['no-match', 'match', 'match'],
      durationMs: expect.any(Number)
    })
    const reversed = handleSelectorCheckMessage({
      id: 12,
      kind: 'selectors',
      text: TEXT,
      selectors: [order, brand, harbor]
    })
    expect(reversed.outcomes).toEqual(['match', 'match', 'no-match'])
  })

  it('answers timeout for a Selector its budget ran out on, apart from no-match', () => {
    const reply = handleSelectorCheckMessage(
      {
        id: 13,
        kind: 'selectors',
        text: BACKTRACKING_TEXT,
        selectors: [BACKTRACKING, selector('absent', 'harbor')]
      },
      1
    )
    expect(reply.outcomes).toEqual(['timeout', 'no-match'])
  })

  it('answers an empty list for no Selectors', () => {
    expect(
      handleSelectorCheckMessage({ id: 14, kind: 'selectors', text: TEXT, selectors: [] }).outcomes
    ).toEqual([])
  })
})

describe('handleProcessMessage', () => {
  it('answers a Selector check as one', () => {
    const reply = handleProcessMessage({
      id: 21,
      kind: 'selectors',
      text: 'visit evil.com',
      selectors: [
        {
          id: 's',
          caseId: 'c',
          pattern: 'evil.com',
          isRegex: false,
          enabled: true,
          createdAt: '2026-12-07T00:00:00.000Z'
        }
      ]
    })
    expect(reply).toMatchObject({ id: 21, kind: 'selectors', outcomes: ['match'] })
  })

  it('answers a request with no kind as an extraction, as before the check existed', () => {
    const reply = handleProcessMessage({
      id: 22,
      mhtmlPath: join(FIXTURE_DIR, 'cnn-pope-synthetic.mhtml'),
      htmlPath: join(FIXTURE_DIR, 'absent.html')
    })
    if ('kind' in reply || !reply.ok) throw new Error('not an extraction reply')
    expect(rowKeys(reply.rows)).toEqual(FIXTURE_KNOWN_ANSWERS['cnn-pope-synthetic.mhtml'])
  })
})
