// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { StoredExifResult } from '@shared/ipc'
import type { InventoryExhibitRow, InventoryStagedRow } from '@shared/types'
import { DataExplorer } from '@renderer/components/dashboard/cases/DataExplorer'
import { readExif } from '../../src/packages/image-exif/index'
import type { ExifDate } from '../../src/packages/image-exif/types'
import { jpegWith, makeExif, TAG } from '../helpers/makeExif'
import { fakeBridge } from '../renderer/fakeBridge'
import { CAPTURE_A, CAPTURES, STAGED_PDF } from '../renderer/dataFixtures'
import { stubResizeObserver } from './resizeObserverStub'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' }),
  useNavigate: () => vi.fn()
}))

// The image Exhibit on the Data screen (#2551).

const HASH_IMAGE = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'

const IMAGE: InventoryExhibitRow = {
  ...CAPTURE_A,
  id: 'img-a',
  kind: 'image',
  origin: 'manual-upload',
  exhibitNumber: 3,
  citation: '3',
  name: 'dock.png',
  contentHash: HASH_IMAGE,
  path: 'case1/images/img-a.png'
}

const DOCUMENT: InventoryExhibitRow = {
  ...IMAGE,
  id: 'doc-a',
  kind: 'document',
  name: 'report.pdf',
  path: 'case1/documents/doc-a.pdf'
}

const STAGED_IMAGE: InventoryStagedRow = {
  ...STAGED_PDF,
  id: 'staged-img',
  kind: 'image',
  name: 'pooled.png',
  path: 'case1/staging/staged-img.png'
}

function renderExplorer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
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

const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.textContent)

// The Image tab reads a shown picture to its end with the app's decoder, which jsdom lacks.
class ImageDecoderStub {
  decode = async () => ({ image: { close: () => {} } })
  close = () => {}
}

beforeEach(() => {
  stubResizeObserver()
  vi.stubGlobal('ImageDecoder', ImageDecoderStub)
  Object.assign(Uint8Array, { fromBase64: () => new Uint8Array() })
  fakeBridge({
    exhibits: {
      inventory: vi.fn(async () => ({
        caseId: 'case1',
        rows: [CAPTURE_A, IMAGE, DOCUMENT, STAGED_IMAGE, STAGED_PDF]
      })),
      readExif: vi.fn(async () => ({ status: 'none' }))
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

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('DataExplorer, an image Exhibit (#2551)', () => {
  it('states the stored digest and path of an image Exhibit in Details', async () => {
    await openFiles()
    await selectRow('img-a')
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }))
    const props = within(screen.getByTestId('properties-tab'))
    expect(props.getByText('SHA-256').nextSibling?.textContent).toContain(HASH_IMAGE)
    expect(props.getByText('Stored path').nextSibling?.textContent).toContain(
      'case1/images/img-a.png'
    )
  })

  it('offers a Capture and a document Exhibit no picture', async () => {
    await openFiles()
    await selectRow('cap-a')
    await vi.waitFor(() => expect(tabNames()).toEqual(['Details']))
    await selectRow('doc-a')
    expect(tabNames()).toEqual(['PDF', 'Details'])
  })

  it('leads the strip of an image Exhibit, and of a pooled image, with its picture', async () => {
    const readImage = vi.fn(async () => ({
      status: 'read' as const,
      dataUrl: 'data:image/png;base64,AAAA'
    }))
    window.birdbrain.exhibits.readImage = readImage
    await openFiles()
    await selectRow('img-a')
    expect(tabNames()).toEqual(['Image', 'Details'])
    expect(await screen.findByAltText('dock.png')).toBeTruthy()
    expect(readImage).toHaveBeenLastCalledWith('case1', 'img-a')

    fireEvent.click(
      screen.getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    await selectRow('staged-img')
    expect(tabNames()).toEqual(['Image', 'Details'])
    expect(await screen.findByAltText('pooled.png')).toBeTruthy()
    expect(readImage).toHaveBeenLastCalledWith('case1', 'staged-img')

    await selectRow('staged-1')
    expect(tabNames()).toEqual(['PDF', 'Details'])
  })

  // Only an image the Case holds as an Exhibit takes annotations (#2552): a pooled image is not
  // an Exhibit yet, and a document is no image.
  it('offers a pooled image and a document Exhibit no Annotate, and E starts nothing', async () => {
    window.birdbrain.exhibits.readImage = vi.fn(async () => ({
      status: 'read' as const,
      dataUrl: 'data:image/png;base64,AAAA'
    }))
    await openFiles()
    await selectRow('doc-a')
    fireEvent.keyDown(window, { key: 'e' })
    expect(screen.queryByTestId('annotate-button')).toBeNull()
    expect(screen.queryByTestId('annotating-header')).toBeNull()

    fireEvent.click(
      screen.getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    await selectRow('staged-img')
    const img = (await screen.findByAltText('pooled.png')) as HTMLImageElement
    Object.defineProperty(img, 'naturalWidth', { value: 40 })
    Object.defineProperty(img, 'naturalHeight', { value: 20 })
    fireEvent.load(img)
    fireEvent.keyDown(window, { key: 'e' })
    expect(screen.queryByTestId('annotate-button')).toBeNull()
    expect(screen.queryByTestId('annotating-header')).toBeNull()
  })

  it('says why no picture shows, with the details a tab away', async () => {
    window.birdbrain.exhibits.readImage = vi.fn(async () => ({
      status: 'refused' as const,
      refusal: { reason: 'missing' as const, path: 'case1/images/img-a.png' }
    }))
    await openFiles()
    await selectRow('img-a')
    expect((await screen.findByRole('alert')).textContent).toContain('is not on disk')
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }))
    expect(screen.getByTestId('properties-tab').textContent).toContain(HASH_IMAGE)
  })

  it('states a failed read and reads again on Retry', async () => {
    const readImage = vi
      .fn()
      .mockRejectedValueOnce(new Error('EACCES: permission denied'))
      .mockResolvedValue({ status: 'read', dataUrl: 'data:image/png;base64,AAAA' })
    window.birdbrain.exhibits.readImage = readImage
    await openFiles()
    await selectRow('img-a')
    expect(
      await screen.findByText('Failed to load the image: EACCES: permission denied')
    ).toBeTruthy()
    expect(tabNames()).toEqual(['Image', 'Details'])
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByAltText('dock.png')).toBeTruthy()
  })

  it('reads the stored file again each time the tab opens', async () => {
    const readImage = vi.fn(async () => ({
      status: 'read' as const,
      dataUrl: 'data:image/png;base64,AAAA'
    }))
    window.birdbrain.exhibits.readImage = readImage
    await openFiles()
    await selectRow('img-a')
    await screen.findByAltText('dock.png')
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }))
    expect(screen.queryByAltText('dock.png')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Image' }))
    await screen.findByAltText('dock.png')
    expect(readImage).toHaveBeenCalledTimes(2)
  })
})

// What an image says of itself, in Details (#47).
describe('DataExplorer, the EXIF data of an image', () => {
  const READING = {
    status: 'read',
    make: 'Acme',
    model: 'Model One',
    taken: { text: '2024:05:01 10:20:30', standard: true, offset: { text: '+02:00' } },
    location: {
      latitude: [51, 28, 40.12],
      latitudeRef: 'N',
      longitude: [0, 0, 5.31],
      longitudeRef: 'W'
    },
    partial: false,
    fields: {},
    tiffPage: null
  } satisfies StoredExifResult
  const NOTHING: StoredExifResult = {
    ...READING,
    make: null,
    model: null,
    taken: null,
    location: null
  }

  async function openDetails(id: string) {
    await openFiles()
    await selectRow(id)
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }))
  }

  /** The section's text once it has read `result`, and the rows it shows. */
  async function shown(result: StoredExifResult) {
    window.birdbrain.exhibits.readExif = vi.fn(async () => result)
    await openDetails('img-a')
    const section = await screen.findByTestId('exif-data')
    await vi.waitFor(() => expect(section.textContent).not.toContain('Reading the file'))
    const rows = within(section)
      .queryAllByRole('term')
      .map((term) => [term.textContent, term.nextSibling?.textContent])
    return { text: section.textContent, rows }
  }

  it('shows them for an Exhibit and a pooled image, as stated in the file and not checked', async () => {
    const readExif = vi.fn(async () => READING)
    window.birdbrain.exhibits.readExif = readExif
    await openDetails('img-a')
    expect(
      await screen.findByRole('heading', {
        name: 'EXIF data'
      })
    ).toBeTruthy()
    expect(
      screen.getByText('Written in the file by a camera or a program. Birdbrain does not check it.')
    ).toBeTruthy()
    expect(await screen.findByText('Model One')).toBeTruthy()
    expect(readExif).toHaveBeenLastCalledWith('case1', 'img-a')

    fireEvent.click(
      screen.getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    await selectRow('staged-img')
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }))
    expect(await screen.findByText('Model One')).toBeTruthy()
    expect(readExif).toHaveBeenLastCalledWith('case1', 'staged-img')
  })

  it('reads none for a Capture or a document', async () => {
    const readExif = vi.fn(async () => READING)
    window.birdbrain.exhibits.readExif = readExif
    await openFiles()
    for (const id of ['cap-a', 'doc-a']) {
      await selectRow(id)
      fireEvent.click(screen.getByRole('tab', { name: 'Details' }))
      expect(screen.getByTestId('properties-tab')).toBeTruthy()
      expect(screen.queryByTestId('exif-data')).toBeNull()
    }
    expect(readExif).not.toHaveBeenCalled()
  })

  it('writes the date as the file does, with its offset, and the location in both forms', async () => {
    expect((await shown(READING)).rows).toEqual([
      ['Camera make', 'Acme'],
      ['Camera model', 'Model One'],
      ['Date taken', '2024:05:01 10:20:30, offset +02:00'],
      ['Location', '51° 28′ 40.12″ N, 0° 0′ 5.31″ W (51.477811, -0.001475)']
    ])
  })

  it.each([
    ['N', 'E', '33.858333, 151.200000'],
    ['N', 'W', '33.858333, -151.200000'],
    ['S', 'E', '-33.858333, 151.200000'],
    ['S', 'W', '-33.858333, -151.200000']
  ] as const)('gives a location %s and %s as (%s)', async (latitudeRef, longitudeRef, decimal) => {
    const latitude: [number, number, number] = [33, 51, 30]
    const longitude: [number, number, number] = [151, 12, 0]
    const location = { latitude, latitudeRef, longitude, longitudeRef }
    expect((await shown({ ...NOTHING, location })).rows).toEqual([
      ['Location', `33° 51′ 30″ ${latitudeRef}, 151° 12′ 0″ ${longitudeRef} (${decimal})`]
    ])
  })

  it('keeps six decimals of a second', async () => {
    const latitude: [number, number, number] = [51, 28, 40.1234567]
    const { rows } = await shown({ ...READING, location: { ...READING.location, latitude } })
    expect(rows.at(-1)?.[1]).toContain('51° 28′ 40.123457″ N')
  })

  it.each<[string, ExifDate]>([
    [
      '2024:05:01 10:20:30, no time zone recorded',
      { text: '2024:05:01 10:20:30', standard: true, offset: null }
    ],
    [
      '2024:05:01 10:20:30, time zone could not be read',
      { text: '2024:05:01 10:20:30', standard: true, offset: 'unreadable' }
    ],
    // Text in another layout can hold a time zone, so none is said to be missing.
    [
      '2024-05-01T10:20:30Z, not in the EXIF date format',
      { text: '2024-05-01T10:20:30Z', standard: false, offset: null }
    ],
    [
      '2024/05/01 10:20, offset +02:00, not in the EXIF date format',
      { text: '2024/05/01 10:20', standard: false, offset: { text: '+02:00' } }
    ]
  ])('leaves out what the file does not record, and gives a date as %j', async (words, taken) => {
    const { rows } = await shown({ ...NOTHING, taken })
    expect(rows).toEqual([['Date taken', words]])
  })

  // From the file's bytes to the words: a file that holds a date is not said to hold none.
  it.each([
    ['the file was changed', { image: { [TAG.dateTime]: '2024:01:01 10:00:00' } }],
    ['the picture was digitized', { photo: { [TAG.digitized]: '2024:01:01 10:00:00' } }]
  ])('says other dates are not shown when the file has only the date %s', async (_, tables) => {
    const { text, rows } = await shown(readExif(jpegWith(makeExif(tables))))
    expect(text).toContain(
      'The EXIF data has no camera, date taken or location. Other EXIF fields are not shown.'
    )
    expect(rows).toEqual([])
  })

  it('says a date is not valid and a location is incomplete', async () => {
    const { rows } = await shown({ ...NOTHING, taken: 'invalid', location: 'incomplete' })
    expect(rows).toEqual([
      ['Date taken', 'Recorded, but not a valid date'],
      ['Location', 'Recorded, but incomplete or out of range']
    ])
  })

  it('says when a part of the data could not be read', async () => {
    const { text, rows } = await shown({ ...NOTHING, make: 'Acme', partial: true })
    expect(rows).toEqual([['Camera make', 'Acme']])
    expect(text).toContain('Some EXIF data could not be read, so a field may be missing.')
  })

  it.each<[StoredExifResult, string]>([
    [NOTHING, 'The EXIF data has no camera, date taken or location.'],
    [{ status: 'none' }, 'No EXIF data found.'],
    [{ status: 'unreadable' }, 'The EXIF data could not be read. The file may hold some.'],
    [{ status: 'not-found' }, 'This file is no longer in the Case.'],
    [{ status: 'missing', path: 'case1/a.jpg' }, 'The stored file is not on disk at case1/a.jpg'],
    [{ status: 'missing', path: null }, 'No stored file is recorded.'],
    [{ status: 'changed' }, 'does not match its recorded SHA-256'],
    [
      { status: 'too-large', size: 104857601, limit: 104857600 },
      '104,857,601 bytes. EXIF data is read from files up to 104,857,600 bytes.'
    ],
    [{ status: 'timeout', seconds: 30 }, 'took more than 30 seconds and was stopped'],
    [{ status: 'crashed' }, 'Reading the EXIF data failed.']
  ])('says of %j why it shows none', async (result, words) => {
    const { text, rows } = await shown(result)
    expect(text).toContain(words)
    expect(rows).toEqual([])
  })

  it('states a failed read and reads again on Retry', async () => {
    window.birdbrain.exhibits.readExif = vi
      .fn()
      .mockRejectedValueOnce(new Error('EACCES: permission denied'))
      .mockResolvedValue(READING)
    await openDetails('img-a')
    expect(
      await screen.findByText('Failed to load the EXIF data: EACCES: permission denied')
    ).toBeTruthy()
    expect(screen.getByTestId('properties-tab').textContent).toContain(HASH_IMAGE)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Model One')).toBeTruthy()
  })
})
