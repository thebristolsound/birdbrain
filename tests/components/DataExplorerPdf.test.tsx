// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type {
  StoredPdfFilesResult,
  StoredPdfRefusal,
  StoredPdfResult,
  StoredPdfVersionsResult
} from '@shared/ipc'
import type { InventoryExhibitRow } from '@shared/types'
import { DataExplorer } from '@renderer/components/dashboard/cases/DataExplorer'
import { fakeBridge } from '../renderer/fakeBridge'
import { CAPTURE_A, CAPTURES, STAGED_PDF } from '../renderer/dataFixtures'
import type {
  PdfFiles,
  PdfReading,
  PdfText,
  PdfVersions
} from '../../src/packages/pdf-document/types'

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

const NO_VERSIONS: PdfVersions = {
  status: 'read',
  found: 0,
  versions: [],
  stopped: null,
  record: 'whole'
}

const NO_FILES: PdfFiles = {
  status: 'read',
  files: [],
  cut: false,
  pagesLeftOut: false,
  damaged: false,
  stopped: null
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

/** The screen on its Files list; it opens on the Summary. */
async function openFiles() {
  renderExplorer()
  const node = await screen.findByTestId('data-tree-node-data-sources')
  fireEvent.click(node.querySelector('button:last-of-type')!)
}

async function selectRow(id: string) {
  fireEvent.click(await screen.findByTestId(`artifact-row-${id}`))
}

async function open(result: StoredPdfResult) {
  const readPdf = answer(result)
  await openFiles()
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
      inventory: vi.fn(async () => ({ caseId: 'case1', rows: [CAPTURE_A, DOCUMENT, STAGED_PDF] })),
      readPdfVersions: vi.fn(async () => NO_VERSIONS),
      readPdfFiles: vi.fn(async () => NO_FILES)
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
    expect(tabNames()).toEqual(['PDF', 'Details'])
    expect(await pages()).toEqual([
      'Page 1 of 2First page\nits second line',
      'Page 2 of 2Second page'
    ])
    expect(notices()).toEqual([])
    const scope = screen.getByTestId('pdf-scope').textContent
    expect(scope).toContain('Visible text of each page')
    expect(scope).toContain('leaves out comments, stamps and form values')
    expect(scope).toContain('Damage or a faulty font can change it without a warning')
    expect(readPdf).toHaveBeenLastCalledWith('case1', 'doc-a')

    fireEvent.click(
      screen.getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    await selectRow('staged-1')
    expect(tabNames()).toEqual(['PDF', 'Details'])
    expect(await pages()).toHaveLength(2)
    expect(readPdf).toHaveBeenLastCalledWith('case1', 'staged-1')
  })

  it('offers a Capture no PDF tab', async () => {
    answer(READING)
    await openFiles()
    await selectRow('cap-a')
    // The text tab stands only while the text is read.
    await vi.waitFor(() => expect(tabNames()).toEqual(['Details']))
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
    // What changes the meaning of the text shows without opening anything.
    const facts = within(await screen.findByTestId('pdf-notable'))
    expect(facts.getByText('Encryption').nextSibling?.textContent).toContain('Standard')
    expect(facts.getByText('Form fields').nextSibling?.textContent).toContain('not in the text')
    expect(facts.getByText('XFA form').nextSibling?.textContent).toContain('does not read it')
    expect(facts.getByText('Portfolio').nextSibling?.textContent).toBe('Yes. See Files inside.')
    expect(facts.getByText('Signatures').nextSibling?.textContent).toContain('does not check')
    const other = within(screen.getByTestId('pdf-facts'))
    expect(other.queryByText('Encryption')).toBeNull()
    expect(other.getByText('Linearized').nextSibling?.textContent).toBe('Yes')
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
    expect(stated).toContain('No properties found.')
    expect(stated).toContain('No XMP metadata was read. The file may hold some')
    expect(screen.queryByTestId('pdf-xmp')).toBeNull()
    cleanup()

    await open({ ...READING, metadata: null, facts: null })
    expect((await screen.findByTestId('pdf-stated')).textContent).toContain('could not be read')
    expect(screen.getByTestId('pdf-facts').textContent).toContain('could not be read')
  })

  // A missing warning would read as none being there.
  it.each([
    ['with facts', READING],
    ['whose facts could not be worked out', { ...READING, facts: null }]
  ])('says that it did not look for scripts or actions in a PDF %s', async (_name, reading) => {
    await open(reading)
    const facts = within(await screen.findByTestId('pdf-facts'))
    expect(facts.getByText('Scripts and actions').nextSibling?.textContent).toBe('Not searched for')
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
    expect(notices()[0]).toContain('on pages 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 2 more')
  })

  it('says text is incomplete, never blank or a scan, when a character map is missing', async () => {
    await open({ ...READING, pages: ['', 'Second'], missingCharacterMaps: ['UniJIS-UTF16-H'] })
    expect(await pages()).toEqual(['Page 1 of 2No text found on this page.', 'Page 2 of 2Second'])
    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toContain('Some text is missing')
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
      'It stops partway through page 2 of 9.'
    ],
    ['damage on a page', { incompletePages: [2] }, 'Text may be missing or wrong on page 2,'],
    ['damage when it opened the file', { repaired: true }, 'Pages or text may be missing.'],
    [
      'a property left out',
      { metadata: { ...READING.metadata!, fieldsLeftOut: true } },
      'A PDF property is not shown'
    ],
    [
      'metadata cut short',
      { metadata: { ...READING.metadata!, cut: true } },
      'The PDF properties are too long to show in full.'
    ],
    [
      'damage in the metadata',
      { metadata: { ...READING.metadata!, damaged: true } },
      'The PDF properties are damaged.'
    ]
  ])('says so on %s', async (_name, change, text) => {
    await open({ ...READING, ...change })
    await screen.findByTestId('pdf-notice')
    expect(notices()).toHaveLength(1)
    expect(notices()[0]).toContain(text)
    expect(screen.queryByTestId('pdf-no-text')).toBeNull()
  })

  it.each<[StoredPdfRefusal | { status: 'password' | 'damaged' }, string]>([
    [{ status: 'password' }, 'needs a password, so it was not read'],
    [{ status: 'damaged' }, 'could not be opened. It may be damaged'],
    [{ status: 'too-large', size: 104857601, limit: 104857600 }, '104,857,601 bytes'],
    [{ status: 'changed' }, 'does not match its recorded SHA-256'],
    [{ status: 'missing', path: 'case1/documents/doc-a.pdf' }, 'case1/documents/doc-a.pdf'],
    [{ status: 'missing', path: null }, 'No stored file is recorded'],
    [{ status: 'not-found' }, 'no longer in the Case'],
    [{ status: 'timeout', seconds: 60 }, 'took more than 60 seconds and was stopped'],
    [{ status: 'crashed' }, 'Reading this PDF failed.']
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
    await openFiles()
    await selectRow('doc-a')
    expect(
      await screen.findByText('Failed to load the PDF: EACCES: permission denied')
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await pages()).toHaveLength(2)
  })
})

describe('DataExplorer, the history of a PDF (#1191)', () => {
  const text = (...lines: string[]): PdfText => ({
    pageCount: lines.length,
    pages: lines,
    lastPageCut: false,
    missingCharacterMaps: [],
    repaired: false,
    incompletePages: []
  })

  const TWO: PdfVersions = {
    ...NO_VERSIONS,
    found: 2,
    versions: [
      { number: 2, size: 2_400, text: { status: 'read', ...text('Amount 900') } },
      { number: 1, size: 1_200, text: { status: 'read', ...text('Amount 100') } }
    ]
  }

  async function openWith(versions: StoredPdfVersionsResult, files: StoredPdfFilesResult) {
    const readPdfVersions = vi.fn(async () => versions)
    const readPdfFiles = vi.fn(async () => files)
    Object.assign(window.birdbrain.exhibits, { readPdfVersions, readPdfFiles })
    await open(READING)
    await pages()
    // Both sections wait for their answer.
    await vi.waitFor(() => expect(screen.queryByText(/^Looking for/)).toBeNull())
    return { readPdfVersions, readPdfFiles }
  }

  const section = (id: 'pdf-versions' | 'pdf-files') => screen.getByTestId(id)
  const notes = (id: 'pdf-versions-notice' | 'pdf-files-notice') =>
    screen.queryAllByTestId(id).map((notice) => notice.textContent)

  it('says that no earlier version was found, and not that the PDF never changed', async () => {
    const { readPdfVersions, readPdfFiles } = await openWith(NO_VERSIONS, NO_FILES)
    expect(section('pdf-versions').textContent).toContain('No earlier version found.')
    expect(section('pdf-versions').textContent).toContain('The PDF may still have been changed')
    expect(within(section('pdf-versions')).queryAllByRole('button')).toEqual([])
    expect(section('pdf-files').textContent).toContain('No files found')
    expect(section('pdf-files').textContent).toContain('A PDF can hold files in other places.')
    expect(section('pdf-files').textContent).not.toContain('SHA-256')
    expect([...notes('pdf-versions-notice'), ...notes('pdf-files-notice')]).toEqual([])
    expect(readPdfVersions).toHaveBeenCalledExactlyOnceWith('case1', 'doc-a')
    expect(readPdfFiles).toHaveBeenCalledExactlyOnceWith('case1', 'doc-a')
  })

  it('shows the text of the version picked, says which it is, and goes back to the latest', async () => {
    await openWith(TWO, NO_FILES)
    const buttons = within(section('pdf-versions')).getAllByRole('button')
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Version 3 of 3, latestWhole file',
      'Version 2 of 3The first 2,400 bytes of the file',
      'Version 1 of 3The first 1,200 bytes of the file'
    ])
    const pressed = () => buttons.map((button) => button.getAttribute('aria-pressed'))
    expect(pressed()).toEqual(['true', 'false', 'false'])
    expect(section('pdf-versions').textContent).toContain('2 earlier versions found in this file.')
    expect(screen.queryByTestId('pdf-version-scope')).toBeNull()

    fireEvent.click(buttons[2])
    expect(await pages()).toEqual(['Page 1 of 1Amount 100'])
    expect(pressed()).toEqual(['false', 'false', 'true'])
    const scope = screen.getByTestId('pdf-version-scope').textContent
    expect(scope).toContain('This is version 1 of 3: the first 1,200 bytes')
    expect(scope).toContain('on the right are for the latest version')

    fireEvent.click(buttons[0])
    expect(await pages()).toHaveLength(2)
    expect(screen.queryByTestId('pdf-version-scope')).toBeNull()
  })

  it('says what is missing from the text of a version, or why it has none', async () => {
    const { versions } = TWO
    await openWith(
      {
        ...TWO,
        found: 3,
        versions: [
          { ...versions[0], text: { status: 'read', ...text('a'), incompletePages: [1] } },
          { ...versions[1], text: { status: 'password' } },
          { number: 3, size: 9, text: { status: 'damaged' } }
        ]
      },
      NO_FILES
    )
    const buttons = within(section('pdf-versions')).getAllByRole('button')
    fireEvent.click(buttons[1])
    expect(notices()[0]).toContain('on page 1,')
    fireEvent.click(buttons[2])
    expect(screen.getByTestId('pdf-version-refused').textContent).toContain('needs a password')
    fireEvent.click(buttons[3])
    expect(screen.getByTestId('pdf-version-refused').textContent).toContain('could not be opened')
    expect(screen.queryAllByTestId(/^pdf-page-/)).toEqual([])
  })

  it.each<[string, Partial<PdfVersions>, string, number]>([
    [
      'the record breaks off with none found',
      { found: 0, versions: [], record: 'broken' },
      "The PDF's save history is damaged, so Birdbrain cannot tell if there are earlier versions.",
      0
    ],
    [
      'the record breaks off',
      { record: 'broken' },
      'is damaged, so there may be more versions.',
      1
    ],
    ['the record is too long', { record: 'limit' }, 'saved more times than Birdbrain follows', 1],
    [
      'the count limit was reached',
      { found: 3_000, stopped: 'count' },
      'so only the latest 2 of 3,000 earlier versions are listed.',
      1
    ],
    [
      'the text limit was reached',
      { versions: TWO.versions.slice(0, 1), stopped: 'text' },
      'more text than Birdbrain reads, so only the latest 1 of 2 earlier versions is listed.',
      1
    ],
    [
      'the time was up',
      { versions: [], stopped: 'time' },
      'Reading the versions took too long, so none is listed.',
      1
    ]
  ])('says so when %s', async (_name, change, sentence, count) => {
    await openWith({ ...TWO, ...change }, NO_FILES)
    expect(section('pdf-versions').textContent).toContain(sentence)
    expect(notes('pdf-versions-notice')).toHaveLength(count)
  })

  it('lists each file with its size and hash, or says why it has none', async () => {
    const sha256 = 'ab'.repeat(32)
    const content = { status: 'read', size: 1_234, sha256, damaged: false } as const
    await openWith(NO_VERSIONS, {
      ...NO_FILES,
      files: [
        { name: 'ledger.csv', page: null, content },
        { name: '', page: 7, content: { ...content, damaged: true } },
        { name: 'gone.txt', page: null, content: { status: 'unreadable' } },
        { name: 'late.txt', page: null, content: { status: 'not-reached' } }
      ]
    })
    const listed = screen.getAllByTestId('pdf-file').map((file) => file.textContent)
    const said = screen.getByTestId('pdf-files-method').textContent
    expect(said).toContain('does not store or open these files')
    // Two files under one key: one is not listed, and the other can have its size and hash.
    expect(said).toContain('lists two files under one key, one name shows')
    expect(said).toContain('its size and hash can belong to the other file')
    expect(listed[0]).toBe(`ledger.csv1.2 KBSHA-256 (computed now) ${sha256}`)
    expect(screen.getByText('1.2 KB', { selector: 'li:first-child p' }).title).toBe('1,234 bytes')
    expect(listed[1]).toContain('(no name)In a comment on page 7')
    expect(listed[1]).toContain('size and SHA-256 may be wrong')
    expect(listed[2]).toContain('could not be read')
    expect(listed[3]).toContain('Not unpacked')
    expect(screen.queryByText(/^No files found/)).toBeNull()
  })

  it.each<[string, Partial<PdfFiles>, string]>([
    ['damage was met', { damaged: true }, 'a file may be missing from this list'],
    ['the count limit was reached', { cut: true, pagesLeftOut: true }, 'Only the first 0 files'],
    ['pages were left out', { pagesLeftOut: true }, 'Not every page was searched'],
    ['the size limit was reached', { stopped: 'size' }, 'larger than Birdbrain unpacks'],
    ['the time was up', { stopped: 'time' }, 'took too long']
  ])('says so for the files when %s', async (_name, change, sentence) => {
    await openWith(NO_VERSIONS, { ...NO_FILES, ...change })
    expect(notes('pdf-files-notice')).toHaveLength(1)
    expect(notes('pdf-files-notice')[0]).toContain(sentence)
  })

  it('keeps the text and the other section when a read is refused or fails', async () => {
    await openWith({ status: 'timeout', seconds: 60 }, { status: 'crashed' })
    expect(section('pdf-versions').textContent).toContain('took more than 60 seconds')
    expect(section('pdf-files').textContent).toContain('Reading this PDF failed.')
    expect(await pages()).toHaveLength(2)
    cleanup()

    const readPdfVersions = vi
      .fn()
      .mockRejectedValueOnce(new Error('EACCES'))
      .mockResolvedValue(TWO)
    Object.assign(window.birdbrain.exhibits, { readPdfVersions })
    await open(READING)
    expect(await screen.findByText('Failed to load earlier versions: EACCES')).toBeTruthy()
    expect(await pages()).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Version 1 of 3')).toBeTruthy()
  })

  it('asks for neither when the PDF itself was not read', async () => {
    const readPdfVersions = vi.fn(async () => NO_VERSIONS)
    window.birdbrain.exhibits.readPdfVersions = readPdfVersions
    await open({ status: 'password' })
    await screen.findByRole('alert')
    expect(readPdfVersions).not.toHaveBeenCalled()
  })

  // A claim about who changed a PDF, or that it is whole, is more than was looked at.
  it('claims no more than was found', async () => {
    await openWith(TWO, NO_FILES)
    const said = `${section('pdf-versions').textContent} ${section('pdf-files').textContent}`
    expect(said).not.toMatch(/original|tamper|forg|all files|verified/i)
  })
})
