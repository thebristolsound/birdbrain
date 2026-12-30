// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { InventoryExhibitRow, InventoryStagedRow } from '@shared/types'
import { DataExplorer } from '@renderer/components/dashboard/cases/DataExplorer'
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
      }))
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
  it('states the stored digest and path of an image Exhibit in Properties', async () => {
    renderExplorer()
    await selectRow('img-a')
    fireEvent.click(screen.getByRole('tab', { name: 'Properties' }))
    const props = within(screen.getByTestId('properties-tab'))
    expect(props.getByText('Kind').nextSibling?.textContent).toBe('Image')
    expect(props.getByText('SHA-256').nextSibling?.textContent).toContain(HASH_IMAGE)
    expect(props.getByText('Relative path').nextSibling?.textContent).toContain(
      'case1/images/img-a.png'
    )
  })

  it('offers a Capture and a document Exhibit no picture', async () => {
    renderExplorer()
    await selectRow('cap-a')
    expect(tabNames()).toEqual(['Properties'])
    await selectRow('doc-a')
    expect(tabNames()).toEqual(['PDF', 'Properties'])
  })

  it('leads the strip of an image Exhibit, and of a pooled image, with its picture', async () => {
    const readImage = vi.fn(async () => ({
      status: 'read' as const,
      dataUrl: 'data:image/png;base64,AAAA'
    }))
    window.birdbrain.exhibits.readImage = readImage
    renderExplorer()
    await selectRow('img-a')
    expect(tabNames()).toEqual(['Image', 'Properties'])
    expect(await screen.findByAltText('dock.png')).toBeTruthy()
    expect(readImage).toHaveBeenLastCalledWith('case1', 'img-a')

    fireEvent.click(
      screen.getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    await selectRow('staged-img')
    expect(tabNames()).toEqual(['Image', 'Properties'])
    expect(await screen.findByAltText('pooled.png')).toBeTruthy()
    expect(readImage).toHaveBeenLastCalledWith('case1', 'staged-img')

    await selectRow('staged-1')
    expect(tabNames()).toEqual(['PDF', 'Properties'])
  })

  // Only an image the Case holds as an Exhibit takes annotations (#2552): a pooled image is not
  // an Exhibit yet, and a document is no image.
  it('offers a pooled image and a document Exhibit no Annotate, and E starts nothing', async () => {
    window.birdbrain.exhibits.readImage = vi.fn(async () => ({
      status: 'read' as const,
      dataUrl: 'data:image/png;base64,AAAA'
    }))
    renderExplorer()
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
    renderExplorer()
    await selectRow('img-a')
    expect((await screen.findByRole('alert')).textContent).toContain('is not on disk')
    fireEvent.click(screen.getByRole('tab', { name: 'Properties' }))
    expect(screen.getByTestId('properties-tab').textContent).toContain(HASH_IMAGE)
  })

  it('states a failed read and reads again on Retry', async () => {
    const readImage = vi
      .fn()
      .mockRejectedValueOnce(new Error('EACCES: permission denied'))
      .mockResolvedValue({ status: 'read', dataUrl: 'data:image/png;base64,AAAA' })
    window.birdbrain.exhibits.readImage = readImage
    renderExplorer()
    await selectRow('img-a')
    expect(
      await screen.findByText('Failed to load the image: EACCES: permission denied')
    ).toBeTruthy()
    expect(tabNames()).toEqual(['Image', 'Properties'])
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByAltText('dock.png')).toBeTruthy()
  })

  it('reads the stored file again each time the tab opens', async () => {
    const readImage = vi.fn(async () => ({
      status: 'read' as const,
      dataUrl: 'data:image/png;base64,AAAA'
    }))
    window.birdbrain.exhibits.readImage = readImage
    renderExplorer()
    await selectRow('img-a')
    await screen.findByAltText('dock.png')
    fireEvent.click(screen.getByRole('tab', { name: 'Properties' }))
    expect(screen.queryByAltText('dock.png')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Image' }))
    await screen.findByAltText('dock.png')
    expect(readImage).toHaveBeenCalledTimes(2)
  })
})
