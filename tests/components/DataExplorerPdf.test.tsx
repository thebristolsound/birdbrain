// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { StoredPdfRefusal, StoredPdfResult } from '@shared/ipc'
import type { InventoryExhibitRow } from '@shared/types'
import { DataExplorer } from '@renderer/components/dashboard/cases/DataExplorer'
import { fakeBridge } from '../renderer/fakeBridge'
import { CAPTURE_A, CAPTURES, STAGED_PDF } from '../renderer/dataFixtures'
import type { PdfReading } from '../../src/packages/pdf-document/types'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' }),
  useNavigate: () => vi.fn()
}))

// The text and metadata of a PDF on the Data screen (#1190).

const DOCUMENT: InventoryExhibitRow = {
  ...CAPTURE_A,
  id: 'doc-a',
  kind: 'document',
  origin: 'manual-upload',
  exhibitNumber: 3,
  citation: '3',
  name: 'ledger.pdf',
  path: 'case1/documents/doc-a.pdf'
}

const READING: PdfReading = {
  status: 'read',
  pageCount: 2,
  pages: ['First page\nits second line', 'Second page'],
  lastPageCut: false,
  missingCharacterMaps: [],
  repaired: false,
  incompletePages: [],
  metadata: {
    info: [
      { name: 'Title', value: 'Ledger', custom: false },
      { name: 'CreationDate', value: "D:20260102030405+01'00'", custom: false },
      { name: 'CaseRef', value: 'X-1', custom: true }
    ],
    fieldsLeftOut: false,
    language: 'en-GB',
    xmp: '<x:xmpmeta>packet</x:xmpmeta>',
    cut: false,
    damaged: false
  },
  facts: {
    pdfVersion: '1.7',
    encryption: null,
    linearized: false,
    form: false,
    xfa: false,
    portfolio: false,
    signatures: false
  }
}

function answer(result: StoredPdfResult) {
  const readPdf = vi.fn(async () => result)
  window.birdbrain.exhibits.readPdf = readPdf
  return readPdf
}

function renderExplorer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <DataExplorer />
    </QueryClientProvider>
  )
}

async function selectRow(id: string) {
  fireEvent.click(await screen.findByTestId(`artifact-row-${id}`))
}

async function open(result: StoredPdfResult) {
  const readPdf = answer(result)
  renderExplorer()
  await selectRow('doc-a')
  return readPdf
}

const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.textContent)
const pages = async () =>
  (await screen.findAllByTestId(/^pdf-page-/)).map((page) => page.textContent)
const notices = () => screen.queryAllByTestId('pdf-notice').map((notice) => notice.textContent)

beforeEach(() => {
  fakeBridge({
    exhibits: {
      inventory: vi.fn(async () => ({ caseId: 'case1', rows: [CAPTURE_A, DOCUMENT, STAGED_PDF] }))
    },
    captures: { list: vi.fn(async () => CAPTURES), getContent: vi.fn(async () => null) },
    selectors: {
      list: vi.fn(async () => []),
      matchCounts: vi.fn(async () => ({})),
      matchingCaptures: vi.fn(async () => [])
    },
    manifest: {
      snapshot: vi.fn(async () => ({
        caseId: 'case1',
        entries: [],
        chain: { valid: true },
        signers: [],
        head: null,
        citationRule: { prefixed: false, localMemberCode: null }
      }))
    },
    extractedData: { categories: vi.fn(async () => []) }
  })
})

afterEach(() => cleanup())

describe('DataExplorer, a PDF (#1190)', () => {
  it('leads the strip of a document Exhibit, and of a pooled PDF, with its text by page', async () => {
    const readPdf = await open(READING)
    expect(tabNames()).toEqual(['PDF', 'Properties'])
    expect(await pages()).toEqual([
      'Page 1 of 2First page\nits second line',
      'Page 2 of 2Second page'
    ])
    expect(notices()).toEqual([])
    const scope = screen.getByTestId('pdf-scope').textContent
    expect(scope).toContain('visible area')
    expect(scope).toContain('annotations are not included')
    expect(scope).toContain('Damage in the file, or a font that does not say correctly')
    expect(scope).toContain('without a notice')
    expect(readPdf).toHaveBeenLastCalledWith('case1', 'doc-a')

    fireEvent.click(
      screen.getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    await selectRow('staged-1')
    expect(tabNames()).toEqual(['PDF', 'Properties'])
    expect(await pages()).toHaveLength(2)
    expect(readPdf).toHaveBeenLastCalledWith('case1', 'staged-1')
  })

  it('offers a Capture no PDF tab', async () => {
    answer(READING)
    renderExplorer()
    await selectRow('cap-a')
    expect(tabNames()).toEqual(['Properties'])
  })

  it('lists what the file says as written, apart from what the reader worked out', async () => {
    await open(READING)
    const stated = within(await screen.findByTestId('pdf-stated'))
    const value = (name: string) => stated.getByText(name).closest('dt')?.nextSibling?.textContent
    expect(value('Title')).toBe('Ledger')
    expect(value('CreationDate')).toBe("D:20260102030405+01'00'")
    expect(value('CaseRef')).toBe('X-1')
    expect(stated.getByText('custom').closest('dt')?.textContent).toContain('CaseRef')
    expect(stated.getByTestId('pdf-xmp').textContent).toBe('<x:xmpmeta>packet</x:xmpmeta>')
    expect(value('Document language')).toBe('en-GB')
    expect(stated.queryByText('PDF version')).toBeNull()

    const facts = within(screen.getByTestId('pdf-facts'))
    expect(facts.getByText('PDF version').nextSibling?.textContent).toBe('1.7')
    expect(facts.getByText('Pages').nextSibling?.textContent).toBe('2')
    expect(facts.getByText('Encryption').nextSibling?.textContent).toBe('None')
    expect(facts.queryByText('Title')).toBeNull()
    expect(facts.queryByText(/language/i)).toBeNull()
    expect(facts.queryByText('Form fields')).toBeNull()
  })

  it('says which parts of a file it does not read', async () => {
    await open({
      ...READING,
      facts: {
        ...READING.facts!,
        encryption: 'Standard',
        linearized: true,
        form: true,
        xfa: true,
        portfolio: true,
        signatures: true
      }
    })
    const facts = within(await screen.findByTestId('pdf-facts'))
    expect(facts.getByText('Encryption').nextSibling?.textContent).toContain('Standard')
    expect(facts.getByText('Form fields').nextSibling?.textContent).toContain('not in the text')
    expect(facts.getByText('XFA form').nextSibling?.textContent).toContain('not read')
    expect(facts.getByText('Portfolio').nextSibling?.textContent).toContain('not read')
    expect(facts.getByText('Signatures').nextSibling?.textContent).toContain('checks none')
    expect(facts.getByText('Linearized').nextSibling?.textContent).toBe('Yes')
  })

  // The library does not report every property or packet it could not take.
  it('says no metadata was read, not that the file has none, apart from a failed reading', async () => {
    const none = {
      info: [],
      fieldsLeftOut: false,
      language: null,
      xmp: null,
      cut: false,
      damaged: false
    }
    await open({ ...READING, metadata: none })
    const stated = (await screen.findByTestId('pdf-stated')).textContent
    expect(stated).toContain('No properties were read')
    expect(stated).toContain('No XMP was read. The file may hold some')
    expect(screen.queryByTestId('pdf-xmp')).toBeNull()
    cleanup()

    await open({ ...READING, metadata: null, facts: null })
    expect((await screen.findByTestId('pdf-stated')).textContent).toContain('could not be read')
    expect(screen.getByTestId('pdf-facts').textContent).toContain('could not be worked out')
  })

  it('says a PDF without text may be a scan, and lists no blank page', async () => {
    await open({ ...READING, pages: ['', ' \n'] })
    expect((await screen.findByTestId('pdf-no-text')).textContent).toContain('may be scans')
    expect(screen.queryAllByTestId(/^pdf-page-/)).toEqual([])
    expect(notices()).toEqual([])
  })

  it.each<[string, Partial<PdfReading>]>([
    ['a page the reader met damage on', { incompletePages: [2] }],
    ['a file it opened past damage', { repaired: true }],
    ['pages the limit left unread', { pageCount: 9 }]
  ])('does not say a PDF has no text after %s', async (_name, change) => {
    await open({ ...READING, pages: ['', ''], ...change })
    expect(await pages()).toHaveLength(2)
    expect(notices()).toHaveLength(1)
    expect(screen.queryByTestId('pdf-no-text')).toBeNull()
  })

  it('names the first ten pages with damage, and counts the rest', async () => {
    const incompletePages = Array.from({ length: 12 }, (_, n) => n + 1)
    await open({ ...READING, pageCount: 12, pages: incompletePages.map(String), incompletePages })
    await screen.findByTestId('pdf-notice')
    expect(notices()[0]).toContain('on pages 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 2 more.')
  })

  it('says text is incomplete, never blank or a scan, when a character map is missing', async () => {
    await open({ ...READING, pages: ['', 'Second'], missingCharacterMaps: ['UniJIS-UTF16-H'] })
    expect(await pages()).toEqual([
      'Page 1 of 2No text was read from this page.',
      'Page 2 of 2Second'
    ])
    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toContain('The text is incomplete')
    expect(notices()[0]).toContain('UniJIS-UTF16-H')
    cleanup()

    await open({ ...READING, pages: ['', ''], missingCharacterMaps: ['UniJIS-UTF16-H'] })
    await screen.findAllByTestId('pdf-notice')
    expect(screen.queryByTestId('pdf-no-text')).toBeNull()
  })

  it.each<[string, Partial<PdfReading>, string]>([
    ['one page it could not read', { pages: ['First', null] }, '1 page could not be read'],
    ['pages it could not read', { pages: [null, null] }, '2 pages could not be read'],
    ['a stop at the page limit', { pageCount: 9 }, 'Only the first 2 of 9 pages were read'],
    [
      'a stop at the text limit',
      { pageCount: 9, lastPageCut: true },
      'stops part of the way through page 2 of 9'
    ],
    ['damage on a page', { incompletePages: [2] }, 'not support, on page 2. Text there may be'],
    ['damage when it opened the file', { repaired: true }, 'pages or text may be missing'],
    [
      'a property left out',
      { metadata: { ...READING.metadata!, fieldsLeftOut: true } },
      'The metadata is incomplete'
    ],
    [
      'metadata cut short',
      { metadata: { ...READING.metadata!, cut: true } },
      'The metadata is longer than this tab reads'
    ],
    [
      'damage in the metadata',
      { metadata: { ...READING.metadata!, damaged: true } },
      'The metadata may be incomplete'
    ]
  ])('says so on %s', async (_name, change, text) => {
    await open({ ...READING, ...change })
    await screen.findByTestId('pdf-notice')
    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toContain(text)
    expect(screen.queryByTestId('pdf-no-text')).toBeNull()
  })

  it.each<[StoredPdfRefusal | { status: 'password' | 'damaged' }, string]>([
    [{ status: 'password' }, 'opens only with a password'],
    [{ status: 'damaged' }, 'is damaged, or uses something'],
    [{ status: 'too-large', size: 104857601, limit: 104857600 }, '104,857,601 bytes'],
    [{ status: 'changed' }, 'no longer has the SHA-256'],
    [{ status: 'missing', path: 'case1/documents/doc-a.pdf' }, 'case1/documents/doc-a.pdf'],
    [{ status: 'missing', path: null }, 'No stored file is recorded'],
    [{ status: 'not-found' }, 'no longer in the Case'],
    [{ status: 'timeout', seconds: 60 }, 'did not finish in 60 seconds'],
    [{ status: 'crashed' }, 'stopped before it had read this PDF']
  ])('says why nothing shows: %o', async (refusal, text) => {
    await open(refusal)
    expect((await screen.findByRole('alert')).textContent).toContain(text)
    expect(screen.queryAllByTestId(/^pdf-page-/)).toEqual([])
    expect(screen.queryByTestId('pdf-stated')).toBeNull()
  })

  it('states a failed read and reads again on Retry', async () => {
    const readPdf = vi
      .fn()
      .mockRejectedValueOnce(new Error('EACCES: permission denied'))
      .mockResolvedValue(READING)
    window.birdbrain.exhibits.readPdf = readPdf
    renderExplorer()
    await selectRow('doc-a')
    expect(
      await screen.findByText('Failed to load the PDF: EACCES: permission denied')
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await pages()).toHaveLength(2)
  })
})
