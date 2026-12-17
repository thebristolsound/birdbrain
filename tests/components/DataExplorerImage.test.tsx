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

beforeEach(() => {
  stubResizeObserver()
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

afterEach(() => cleanup())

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
    for (const id of ['cap-a', 'doc-a']) {
      await selectRow(id)
      expect(tabNames()).toEqual(['Properties'])
    }
  })
})
