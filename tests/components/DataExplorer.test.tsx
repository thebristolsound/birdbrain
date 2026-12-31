// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach, type Mock } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react'
import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider
} from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { CaseManifestSnapshot } from '@shared/manifestSnapshot'
import type { BackgroundJobView, EnqueueResult } from '@shared/ipc'
import type {
  Capture,
  ExhibitToolReportResult,
  InventoryExhibitRow,
  InventoryStagedRow,
  MhtmlPartsListing,
  StagingToolReportResult,
  ToolReportRecording
} from '@shared/types'

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' }),
  useNavigate: () => vi.fn()
}))
vi.mock('@renderer/lib/notify', () => ({
  notify: { error: vi.fn(), warn: vi.fn(), success: vi.fn(), info: vi.fn() }
}))

import { DataExplorer } from '@renderer/components/dashboard/cases/DataExplorer'
import { notify } from '@renderer/lib/notify'
import { PARTS_CAPTION, UNANCHORED_PARTS_CAPTION } from '@renderer/components/data/mhtmlPartsModel'
import { queryKeys } from '@renderer/lib/api/keys'
import { queryClient as appQueryClient } from '@renderer/lib/queryClient'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'
import {
  CAPTURE_A,
  CAPTURES,
  HASH_A,
  INVENTORY,
  LEDGER_PDF,
  STAGED_PDF
} from '../renderer/dataFixtures'

function renderExplorer(
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  render(<DataExplorer />, { wrapper: Wrapper })
  return client
}

beforeEach(() => {
  fakeBridge({
    exhibits: { inventory: vi.fn(async () => ({ caseId: 'case1', rows: INVENTORY })) },
    captures: { list: vi.fn(async () => CAPTURES), getContent: vi.fn(async () => null) },
    selectors: {
      list: vi.fn(async () => [{ id: 's1' }, { id: 's2' }]),
      matchCounts: vi.fn(async () => ({})),
      matchingCaptures: vi.fn(async () => [])
    },
    manifest: {
      snapshot: vi.fn(async () => ({
        caseId: 'case1',
        entries: [{ index: 0, parsed: false, reason: 'x' }],
        chain: { valid: true },
        signers: [],
        head: null,
        citationRule: { prefixed: false, localMemberCode: null }
      }))
    },
    extractedData: {
      count: vi.fn(async () => 5),
      categories: vi.fn(async () => [{ category: 'emails', count: 1 }]),
      subcategories: vi.fn(async () => []),
      items: vi.fn(async () => []),
      search: vi.fn(async () => ({ results: [], truncated: false }))
    }
  })
})

afterEach(() => cleanup())

// The suite has no jest-dom matchers; text() reads a node's content for
// a plain toContain, and a nextSibling is the <dd> after a <dt>.
function text(node: Element | ChildNode | null | undefined): string {
  return node?.textContent ?? ''
}

async function tree() {
  return within(await screen.findByRole('tree', { name: 'Case data' }))
}

describe('DataExplorer (#1149)', () => {
  it('renders the five groups without counts, and counts on the rows under them', async () => {
    renderExplorer()
    const rail = await tree()
    expect(text(rail.getByTestId('data-tree-node-data-sources'))).toContain('Data Sources')
    expect(text(rail.getByTestId('data-tree-node-staging'))).toContain('Staging')
    for (const group of ['data-sources', 'staging', 'views', 'indicators', 'results']) {
      expect(rail.queryByTestId(`data-tree-count-${group}`)).toBeNull()
    }
    expect(text(rail.getByTestId('data-tree-count-kind:capture'))).toContain('3')
    expect(rail.getByTestId('data-tree-node-views')).toBeTruthy()
    expect(rail.getByTestId('data-tree-node-results')).toBeTruthy()
    expect(text(rail.getByTestId('data-tree-node-kind:capture'))).toContain('Captures')
    await waitFor(() =>
      expect(text(rail.getByTestId('data-tree-count-keyword-hits'))).toContain('2')
    )
    await waitFor(() =>
      expect(text(rail.getByTestId('data-tree-count-indicator-category:emails'))).toContain('1')
    )
    expect(text(rail.getByTestId('data-tree-count-manifest-ledger'))).toContain('1')
    // One Capture's persisted verify state is tampered; its thumbnail has no
    // persisted state and the renderer infers none for it (X36).
    expect(text(rail.getByTestId('data-tree-count-integrity-exceptions'))).toContain('1')
  })

  it('rows read the density token for their height', async () => {
    renderExplorer()
    const rail = await tree()
    const row = rail.getByText('Captures').closest('button')
    expect(row?.className).toContain('h-[var(--d-tree)]')
  })

  it('shows every anchored row in the table with the six columns, and a pooled row only under Staging', async () => {
    renderExplorer()
    const table = within(await screen.findByTestId('artifact-table'))
    expect(table.getByText('Name')).toBeTruthy()
    for (const head of ['Source', 'Kind', 'Size', 'SHA-256', 'Captured']) {
      expect(table.getByText(head)).toBeTruthy()
    }
    expect(text(table.getByTestId('artifact-row-cap-a'))).not.toContain('example.com')
    expect(text(table.getByTestId('artifact-row-thumb-a'))).toContain('Exhibit 1')
    expect(text(table.getByTestId('artifact-row-cap-a'))).toContain(`${HASH_A.slice(0, 14)}…`)
    expect(text(table.getByTestId('artifact-row-cap-a'))).toContain('Exhibit 1')
    expect(text(table.getByTestId('artifact-row-thumb-a'))).toContain('thumbnail')
    // CAPTURED is the Capture's capture time on the Capture and on its Derived
    // File, read from the Capture row and not the inventory's commit time.
    expect(text(table.getByTestId('artifact-row-cap-a'))).toContain('2026-09-01 09:58')
    expect(text(table.getByTestId('artifact-row-thumb-a'))).toContain('2026-09-01 09:58')
    expect(table.queryByTestId('artifact-row-staged-1')).toBeNull()

    // A legacy Capture with no entry and no file says both.
    const legacy = table.getByTestId('artifact-row-cap-legacy')
    expect(text(within(legacy).getByTestId('unanchored-cap-legacy'))).toContain('unanchored')
    expect(within(legacy).getByLabelText('File missing on disk')).toBeTruthy()

    fireEvent.click(
      (await tree()).getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    const staged = await screen.findByTestId('artifact-row-staged-1')
    expect(text(within(staged).getByTestId('not-anchored-staged-1'))).toContain('not anchored')
    expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull()
  })

  it('renders the Staging group with Upload, and inline Commit and Discard on the pooled row', async () => {
    renderExplorer()
    fireEvent.click(
      (await tree()).getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    expect(((await screen.findByTestId('staging-upload')) as HTMLButtonElement).disabled).toBe(
      false
    )
    expect((screen.getByTestId('staging-commit-staged-1') as HTMLButtonElement).disabled).toBe(
      false
    )
    expect((screen.getByTestId('staging-discard-staged-1') as HTMLButtonElement).disabled).toBe(
      false
    )
  })

  it('search filters the table by name, kind, hash and Exhibit, and never says text', async () => {
    renderExplorer()
    const input = await screen.findByTestId('data-search')
    expect((input as HTMLInputElement).placeholder).not.toMatch(/text/i)
    fireEvent.change(input, { target: { value: HASH_A.slice(0, 10) } })
    expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
    expect(screen.queryByTestId('artifact-row-cap-legacy')).toBeNull()
    fireEvent.change(input, { target: { value: 'Exhibit 2' } })
    expect(await screen.findByTestId('artifact-row-cap-legacy')).toBeTruthy()
    expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull()
    fireEvent.change(input, { target: { value: 'zzz' } })
    expect(await screen.findByText('No files match this search.')).toBeTruthy()
  })

  // The strip used to close when the search hid the selected row and to be
  // absent until a row was clicked; the mock falls back to the first file
  // (#1552), and the strip is now absent only when the table is empty.
  it('shows the first row in the strip with nothing selected, with the breadcrumb', async () => {
    renderExplorer()
    const strip = within(await screen.findByTestId('artifact-tabs'))
    expect(strip.getByText('Example page')).toBeTruthy()
    expect(text(strip.getByTestId('artifact-tabs-subtitle'))).toBe('Exhibit 1 / raw')
    expect(screen.getByTestId('artifact-row-cap-a').getAttribute('aria-selected')).toBe('false')

    fireEvent.click(screen.getByTestId('artifact-row-thumb-a'))
    await waitFor(() =>
      expect(text(screen.getByTestId('artifact-tabs-subtitle'))).toBe('Exhibit 1 / derived')
    )
  })

  it('falls back to the first visible row when the search hides the selected one', async () => {
    renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-thumb-a'))
    fireEvent.change(screen.getByTestId('data-search'), { target: { value: 'Old page' } })
    await waitFor(() =>
      expect(within(screen.getByTestId('artifact-tabs')).getByText('Old page')).toBeTruthy()
    )
    expect(text(screen.getByTestId('artifact-tabs-subtitle'))).toBe('Exhibit 2 / raw')
    fireEvent.change(screen.getByTestId('data-search'), { target: { value: 'zzz' } })
    await waitFor(() => expect(screen.queryByTestId('artifact-tabs')).toBeNull())
  })

  // X47 (#1332): a row main marks as waiting on an operator name shows no number anywhere on
  // the Data screen, and the Properties tab says why.
  it('shows a row waiting on an operator name as unnumbered, with the reason', async () => {
    vi.mocked(window.birdbrain.exhibits.inventory).mockResolvedValue({
      caseId: 'case1',
      rows: INVENTORY.map((row) =>
        row.id === 'cap-a' ? { ...row, unnumberedReason: 'operator_name_required' } : row
      )
    })
    renderExplorer()
    const table = within(await screen.findByTestId('artifact-table'))
    const row = table.getByTestId('artifact-row-cap-a')
    expect(text(row)).toContain('Unnumbered')
    expect(text(row)).not.toContain('Exhibit 1')

    fireEvent.click(row)
    const strip = within(await screen.findByTestId('artifact-tabs'))
    expect(text(strip.getByTestId('artifact-tabs-subtitle'))).toBe('Unnumbered / raw')
    const props = within(strip.getByTestId('properties-tab'))
    expect(text(props.getByText('Exhibit Number').nextSibling)).toContain(
      'Unnumbered until an operator name is set in Settings'
    )

    const rail = await tree()
    fireEvent.click(rail.getByLabelText('Expand Captures'))
    fireEvent.click(
      rail.getByTestId('data-tree-node-exhibit:cap-a').querySelector('button:last-of-type')!
    )
    expect(screen.getByTestId('data-node-subtitle').textContent).toBe('Unnumbered')
  })

  it('selecting a row opens the strip with the Properties tab', async () => {
    const client = renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'))
    const strip = within(await screen.findByTestId('artifact-tabs'))
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.captureContent('cap-a', 'txt'))?.status).toBe('success')
    )
    // No extracted text and no headers are stubbed, and the stubbed snapshot's
    // only line is unreadable, so no entry names the row, and the Capture has no
    // stored MHTML path, so it has no MHTML Parts: Properties alone (#1150, a
    // tab with no data is absent).
    expect(strip.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Properties'])
    const props = within(strip.getByTestId('properties-tab'))
    expect(text(props.getByText('Exhibit Number').nextSibling)).toContain('Exhibit 1')
    expect(text(props.getByText('Origin').nextSibling)).toContain('extension')
    expect(text(props.getByText('Size (recorded at ingest)').nextSibling)).toContain('2.0 KB')
    expect(text(props.getByText('Relative path').nextSibling)).toContain('case1/cap-a.mhtml')
    expect(text(props.getByText('Collector').nextSibling)).toContain(
      'Birdbrain 1.4.2 · extension 1.4.0 · browser Chrome 140'
    )
    expect(text(props.getByText('SHA-256').nextSibling)).toContain(HASH_A)
  })

  it('shows parent and derivation for a Derived File', async () => {
    renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-thumb-a'))
    fireEvent.click(await screen.findByRole('tab', { name: 'Properties' }))
    const props = within(await screen.findByTestId('properties-tab'))
    expect(text(props.getByText('Parent').nextSibling)).toContain('Example page')
    expect(text(props.getByText('Derivation').nextSibling)).toContain('thumbnail')
    expect(props.queryByText('Collector')).toBeNull()
  })

  it('opens the IOC browser from the Extracted Data group', async () => {
    renderExplorer()
    fireEvent.click(
      (await tree()).getByTestId('data-tree-node-indicators').querySelector('button:last-of-type')!
    )
    expect(await screen.findByPlaceholderText('Search Extracted Data…')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Reprocess/ })).toBeTruthy()
    expect(screen.queryByTestId('artifact-table')).toBeNull()
  })

  // #2346: the group's view asks for a category from the rail, so picking the
  // collapsed group has to show its categories.
  it('opens the collapsed Extracted Data group when its label is picked', async () => {
    window.birdbrain.extractedData.subcategories = vi.fn(async () => [
      { subcategory: 'personal', count: 1 }
    ])
    renderExplorer()
    const rail = await tree()
    const emailsKey = 'data-tree-node-indicator-category:emails'
    const group = () => within(rail.getByTestId('data-tree-node-indicators')).getByRole('treeitem')
    await rail.findByTestId(emailsKey)
    fireEvent.click(rail.getByLabelText('Collapse Extracted Data'))
    expect(rail.queryByTestId(emailsKey)).toBeNull()

    fireEvent.click(group())
    expect(await screen.findByText('Select a category under Extracted Data')).toBeTruthy()
    expect(group().getAttribute('aria-selected')).toBe('true')
    expect(group().getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(within(rail.getByTestId(emailsKey)).getByRole('treeitem'))
    expect(await screen.findByText('personal')).toBeTruthy()

    // The chevron still closes the selected group, and the selection stays on it.
    fireEvent.click(group())
    fireEvent.click(rail.getByLabelText('Collapse Extracted Data'))
    expect(rail.queryByTestId(emailsKey)).toBeNull()
    expect(group().getAttribute('aria-selected')).toBe('true')
    expect(group().getAttribute('aria-expanded')).toBe('false')

    // A re-pick of the group during a search ends the search and opens it again.
    const input = screen.getByPlaceholderText('Search Extracted Data…') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'someone' } })
    expect(await screen.findByText(/No values match/)).toBeTruthy()
    fireEvent.click(group())
    expect(await screen.findByText('Select a category under Extracted Data')).toBeTruthy()
    expect(input.value).toBe('')
    expect(group().getAttribute('aria-selected')).toBe('true')
    expect(rail.getByTestId(emailsKey)).toBeTruthy()
  })

  // #2346 opens only Indicators on a pick; every other group with children keeps the
  // state its chevron left. Staging has no children, so it has no open state to keep.
  it('leaves every other collapsed group closed when its label is picked', async () => {
    renderExplorer()
    const rail = await tree()
    const groups = [
      { key: 'data-sources', label: 'Data Sources', child: 'kind:capture' },
      { key: 'views', label: 'Views', child: 'file-types' },
      { key: 'results', label: 'Results', child: 'keyword-hits' }
    ]
    for (const { key, label, child } of groups) {
      const group = () => within(rail.getByTestId(`data-tree-node-${key}`)).getByRole('treeitem')
      await rail.findByTestId(`data-tree-node-${child}`)
      fireEvent.click(rail.getByLabelText(`Collapse ${label}`))
      fireEvent.click(group())
      expect(group().getAttribute('aria-selected')).toBe('true')
      expect(group().getAttribute('aria-expanded')).toBe('false')
      expect(rail.queryByTestId(`data-tree-node-${child}`)).toBeNull()
    }
  })

  // The unreviewed view (docs/plans/2026-10-09-case-retrieval-first-slice.md, D8): its
  // rail row under Views replaces the table and the strip, and takes the view's total.
  it('opens the unreviewed view from its row under Views, with no Verify there', async () => {
    const listUnreviewed = vi.fn(async () => ({
      captures: 3,
      total: 2,
      ungrouped: 2,
      notCurrent: 0,
      partial: 0,
      rareLimit: 2,
      groups: { from: [], 'reply-to': [], 'link-host': [], rare: [] }
    }))
    window.birdbrain.cases.listUnreviewed = listUnreviewed
    renderExplorer()
    const rail = await tree()
    const row = rail.getByTestId('data-tree-node-unreviewed')
    expect(text(row)).toContain('Unreviewed Captures')
    // Absent, not 0, until the view has read.
    expect(rail.queryByTestId('data-tree-count-unreviewed')).toBeNull()

    fireEvent.click(row.querySelector('button:last-of-type')!)
    expect(await screen.findByTestId('unreviewed-view')).toBeTruthy()
    expect(listUnreviewed).toHaveBeenCalledWith('case1', 2)
    expect(screen.queryByTestId('artifact-table')).toBeNull()
    expect(screen.queryByTestId('node-verify')).toBeNull()
    expect(screen.queryByTestId('row-verify')).toBeNull()
    await waitFor(() => expect(text(rail.getByTestId('data-tree-count-unreviewed'))).toBe('2'))

    // Another node brings the table back; the row keeps its count.
    fireEvent.click(
      rail.getByTestId('data-tree-node-kind:capture').querySelector('button:last-of-type')!
    )
    expect(await screen.findByTestId('artifact-table')).toBeTruthy()
    expect(text(rail.getByTestId('data-tree-count-unreviewed'))).toBe('2')
  })

  it('keeps the rail and the Indicators columns on one selection', async () => {
    window.birdbrain.extractedData.subcategories = vi.fn(async () => [
      { subcategory: 'personal', count: 1 }
    ])
    renderExplorer()
    const rail = await tree()
    fireEvent.click(
      (await rail.findByTestId('data-tree-node-indicator-category:emails')).querySelector(
        'button:last-of-type'
      )!
    )
    // The rail's pick selects the category column and lists its subcategories.
    expect(await screen.findByText('personal')).toBeTruthy()
    expect(screen.queryByTestId('artifact-table')).toBeNull()

    // A pick in the columns opens the category in the rail and selects the row.
    fireEvent.click(screen.getByText('personal'))
    const sub = await rail.findByTestId('data-tree-node-indicator-subcategory:emails/personal')
    expect(within(sub).getByRole('treeitem').getAttribute('aria-selected')).toBe('true')
    expect(
      within(rail.getByTestId('data-tree-node-indicator-category:emails'))
        .getByRole('treeitem')
        .getAttribute('aria-expanded')
    ).toBe('true')
  })

  // Re-picking the node already showing changes no selection, so only the rail
  // click count can tell the Extracted Data view to leave search mode.
  describe('a rail re-pick of the Extracted Data node already showing ends a search', () => {
    async function searchOnEmails() {
      window.birdbrain.extractedData.subcategories = vi.fn(async () => [
        { subcategory: 'personal', count: 1 }
      ])
      renderExplorer()
      const rail = await tree()
      const emails = await rail.findByTestId('data-tree-node-indicator-category:emails')
      fireEvent.click(emails.querySelector('button:last-of-type')!)
      expect(await screen.findByText('personal')).toBeTruthy()
      const input = screen.getByPlaceholderText('Search Extracted Data…') as HTMLInputElement
      fireEvent.change(input, { target: { value: 'someone' } })
      expect(await screen.findByText(/No values match/)).toBeTruthy()
      return { emails, input }
    }

    it('from a click', async () => {
      const { emails, input } = await searchOnEmails()
      fireEvent.click(emails.querySelector('button:last-of-type')!)
      expect(await screen.findByText('personal')).toBeTruthy()
      expect(input.value).toBe('')
    })

    it('from Show only this in its menu', async () => {
      const { emails, input } = await searchOnEmails()
      fireEvent.contextMenu(emails)
      const menu = await screen.findByRole('menu')
      fireEvent.click(within(menu).getByTestId('context-menu-item-node-show-only'))
      expect(await screen.findByText('personal')).toBeTruthy()
      expect(input.value).toBe('')
    })
  })

  it('titles the main pane for every node kind, and collapses a subtree from its twist', async () => {
    renderExplorer()
    const rail = await tree()
    const select = (key: string) =>
      fireEvent.click(
        rail.getByTestId(`data-tree-node-${key}`).querySelector('button:last-of-type')!
      )
    const heading = () => screen.getByTestId('data-node-title').textContent

    expect(heading()).toBe('All data sources')
    select('kind:capture')
    expect(heading()).toBe('Captures')
    select('views')
    expect(heading()).toBe('File types')
    fireEvent.click(rail.getByLabelText('Expand File Types'))
    select('file-type:MHTML')
    expect(heading()).toBe('MHTML')
    select('results')
    expect(heading()).toBe('Results')
    select('keyword-hits')
    expect(heading()).toBe('Selector matches')
    select('integrity-exceptions')
    expect(heading()).toBe('Integrity exceptions')
    expect(screen.getByTestId('artifact-row-cap-a')).toBeTruthy()
    expect(screen.queryByTestId('artifact-row-cap-legacy')).toBeNull()
    expect(screen.queryByTestId('artifact-row-thumb-a')).toBeNull()
    select('manifest-ledger')
    expect(heading()).toBe('Manifest')
    expect(await rail.findByRole('treeitem', { name: /^Manifest\s*1$/ })).toBeTruthy()

    fireEvent.click(rail.getByLabelText('Expand Captures'))
    select('exhibit:cap-a')
    expect(heading()).toBe('Example page')
    expect(screen.getByTestId('data-node-subtitle').textContent).toBe('Exhibit 1')
    fireEvent.click(rail.getByLabelText('Expand Example page'))
    select('derived:thumb-a')
    expect(heading()).toBe('thumbnail')
    expect(screen.getByTestId('data-node-subtitle').textContent).toBe('Derived File')

    // Collapsing Data Sources hides the kind subgroup and the rows under it.
    fireEvent.click(rail.getByLabelText('Collapse Data Sources'))
    expect(rail.queryByTestId('data-tree-node-kind:capture')).toBeNull()
    expect(rail.queryByTestId('data-tree-node-exhibit:cap-a')).toBeNull()
  })

  it('modifier-click builds a multi-selection that a node change clears (#1552)', async () => {
    renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'), { ctrlKey: true })
    fireEvent.click(screen.getByTestId('artifact-row-thumb-a'), { metaKey: true })
    const multi = () =>
      ['cap-a', 'cap-legacy', 'thumb-a'].filter(
        (id) =>
          screen.getByTestId(`artifact-row-${id}`).getAttribute('data-multi-selected') === 'true'
      )
    expect(multi()).toEqual(['cap-a', 'thumb-a'])
    fireEvent.click(screen.getByTestId('artifact-row-cap-a'), { ctrlKey: true })
    expect(multi()).toEqual(['thumb-a'])
    fireEvent.click(
      (await tree())
        .getByTestId('data-tree-node-kind:capture')
        .querySelector('button:last-of-type')!
    )
    await waitFor(() => expect(multi()).toEqual([]))
  })

  it('clears the search from its button', async () => {
    renderExplorer()
    const input = (await screen.findByTestId('data-search')) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'zzz' } })
    expect(await screen.findByText('No files match this search.')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Clear search'))
    expect(input.value).toBe('')
    expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
  })

  it('says the search matches no file when it hides every integrity exception', async () => {
    renderExplorer()
    fireEvent.click(
      (await tree())
        .getByTestId('data-tree-node-integrity-exceptions')
        .querySelector('button:last-of-type')!
    )
    expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
    fireEvent.change(screen.getByTestId('data-search'), { target: { value: 'zzz' } })

    expect(await screen.findByText('No files match this search.')).toBeTruthy()
    expect(screen.queryByText(/^No exceptions among/)).toBeNull()
    expect(text(screen.getByTestId('bucket-exception'))).toMatch(/^1 integrity exception/)
  })

  it('still says there are no exceptions when the search is only spaces', async () => {
    vi.mocked(window.birdbrain.exhibits.inventory).mockResolvedValue({ caseId: 'case1', rows: [] })
    renderExplorer()
    fireEvent.click(
      (await tree())
        .getByTestId('data-tree-node-integrity-exceptions')
        .querySelector('button:last-of-type')!
    )
    const input = (await screen.findByTestId('data-search')) as HTMLInputElement
    fireEvent.change(input, { target: { value: '   ' } })

    expect(input.value).toBe('   ')
    expect(screen.getByText('No exceptions among the verified rows.')).toBeTruthy()
    expect(screen.queryByText('No files match this search.')).toBeNull()
  })

  it('shows a pooled row’s properties as not anchored, with its stated source', async () => {
    renderExplorer()
    fireEvent.click(
      (await tree()).getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    fireEvent.click(await screen.findByTestId('artifact-row-staged-1'))
    expect(text(screen.getByTestId('artifact-tabs-subtitle'))).toBe('manual-upload / staging')
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['PDF', 'Properties'])
    fireEvent.click(screen.getByRole('tab', { name: 'Properties' }))
    const props = within(await screen.findByTestId('properties-tab'))
    expect(text(props.getByText('Kind').nextSibling)).toBe('Document (not anchored)')
    expect(text(props.getByText('Origin').nextSibling)).toBe('manual-upload')
    expect(text(props.getByText('Arrived').nextSibling)).toBe('2026-09-10T12:00:00.000Z')
    expect(props.queryByText('Exhibit Number')).toBeNull()
  })
})

// A failed inventory read used to look like a clean Case ("No exceptions among
// the verified rows."), and a failed snapshot read like one still in flight.
describe('DataExplorer failed reads (#1656)', () => {
  const EMPTY_SNAPSHOT: CaseManifestSnapshot = {
    caseId: 'case1',
    entries: [],
    chain: { valid: true },
    signers: [],
    head: null,
    citationRule: { prefixed: false, localMemberCode: null }
  }

  async function selectNode(key: string) {
    fireEvent.click(
      (await tree()).getByTestId(`data-tree-node-${key}`).querySelector('button:last-of-type')!
    )
  }

  function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  // Waits until the inventory has resolved and its result has had time to
  // render, so the captures read is the only one still in flight.
  async function inventorySettled(client: QueryClient) {
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.exhibitInventory('case1'))?.status).toBe('success')
    )
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)))
  }

  // In this test and the next, the rail is gone, so no node but the default is
  // in reach, and "No exceptions among the verified rows." renders inside the
  // table: the absence of both is what proves no node can show the all-clear.
  it('replaces the screen with the error and a retry when the inventory read fails', async () => {
    const inventory = vi.mocked(window.birdbrain.exhibits.inventory)
    inventory.mockRejectedValueOnce(new Error('database is locked'))
    inventory.mockResolvedValue({ caseId: 'case1', rows: [] })
    renderExplorer()

    expect(await screen.findByText('Failed to load case data: database is locked')).toBeTruthy()
    expect(screen.queryByRole('tree')).toBeNull()
    expect(screen.queryByTestId('artifact-table')).toBeNull()

    // The retry reads an empty Case, which keeps its existing empty message.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await selectNode('integrity-exceptions')
    expect(await screen.findByText('No exceptions among the verified rows.')).toBeTruthy()
    expect(screen.queryByText(/Failed to load/)).toBeNull()
  })

  // The captures carry each Capture's persisted verify state; without them a
  // tampered Capture used to drop out of the exceptions.
  it('replaces the screen with the error and a retry when the captures read fails', async () => {
    vi.mocked(window.birdbrain.captures.list).mockRejectedValueOnce(new Error('disk offline'))
    renderExplorer()

    expect(await screen.findByText('Failed to load captures: disk offline')).toBeTruthy()
    expect(screen.queryByRole('tree')).toBeNull()
    expect(screen.queryByTestId('artifact-table')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await selectNode('integrity-exceptions')
    expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
    expect(screen.queryByText(/Failed to load/)).toBeNull()
  })

  // Until the captures arrive every Capture reads as unverified, so Integrity
  // Exceptions used to say "No exceptions" for a tampered one meanwhile.
  it('holds the loading screen until the first captures read settles', async () => {
    const captures = deferred<Capture[]>()
    vi.mocked(window.birdbrain.captures.list).mockReturnValueOnce(captures.promise)
    const client = renderExplorer()
    await inventorySettled(client)

    expect(screen.getByText('Loading case data...')).toBeTruthy()
    expect(screen.queryByRole('tree')).toBeNull()

    await act(async () => captures.resolve(CAPTURES))
    await selectNode('integrity-exceptions')
    expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
  })

  // With the network down, a paused inventory read used to skip the loading
  // screen and let Integrity Exceptions say "No exceptions" with nothing read.
  it('loads and then shows the data while the network is down (#1665)', async () => {
    const captures = deferred<Capture[]>()
    vi.mocked(window.birdbrain.captures.list).mockReturnValueOnce(captures.promise)
    onlineManager.setOnline(false)
    try {
      renderExplorer(new QueryClient({ defaultOptions: appQueryClient.getDefaultOptions() }))

      expect(await screen.findByText('Loading case data...')).toBeTruthy()
      expect(screen.queryByText('No exceptions among the verified rows.')).toBeNull()

      await act(async () => captures.resolve(CAPTURES))
      await selectNode('integrity-exceptions')
      expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
    } finally {
      onlineManager.setOnline(true)
    }
  })

  // A retry of a read that never succeeded starts over from no data.
  it('holds the loading screen while a retry of a failed captures read is in flight', async () => {
    const list = vi.mocked(window.birdbrain.captures.list)
    const retried = deferred<Capture[]>()
    list.mockRejectedValueOnce(new Error('disk offline'))
    list.mockReturnValueOnce(retried.promise)
    renderExplorer()

    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText(/Failed to load/)).toBeNull())
    expect(screen.getByText('Loading case data...')).toBeTruthy()
    expect(screen.queryByRole('tree')).toBeNull()

    await act(async () => retried.resolve(CAPTURES))
    await selectNode('integrity-exceptions')
    expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
  })

  it('shows the error and a retry on the Manifest node when the snapshot read fails', async () => {
    const snapshot = vi.mocked(window.birdbrain.manifest.snapshot)
    snapshot.mockRejectedValueOnce(new Error('manifest unreadable'))
    snapshot.mockResolvedValue(EMPTY_SNAPSHOT)
    renderExplorer()
    await selectNode('manifest-ledger')

    expect(await screen.findByText('Failed to load the Manifest: manifest unreadable')).toBeTruthy()
    expect(screen.queryByText('Loading the Manifest…')).toBeNull()
    expect(screen.queryByTestId('data-tree-count-manifest-ledger')).toBeNull()

    // The retry reads an empty Manifest, which keeps its existing empty message.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No entries.')).toBeTruthy()
    expect(screen.queryByTestId('ledger-signers')).toBeNull()
    expect(screen.queryByText(/Failed to load/)).toBeNull()
  })

  it('withdraws the verdict and the Manifest count when a later snapshot read fails', async () => {
    const client = renderExplorer()
    await selectNode('manifest-ledger')
    expect((await screen.findAllByTestId('chain-verdict')).length).toBeGreaterThan(0)
    expect(text(screen.getByTestId('data-tree-count-manifest-ledger'))).toContain('1')

    vi.mocked(window.birdbrain.manifest.snapshot).mockRejectedValueOnce(
      new Error('manifest unreadable')
    )
    await act(() => client.invalidateQueries({ queryKey: queryKeys.manifestSnapshot('case1') }))

    expect(await screen.findByText('Failed to load the Manifest: manifest unreadable')).toBeTruthy()
    expect(screen.queryAllByTestId('chain-verdict')).toEqual([])
    expect(screen.queryByTestId('manifest-ledger-view')).toBeNull()
    expect(screen.queryByTestId('data-tree-count-manifest-ledger')).toBeNull()
  })
})

describe('DataExplorer when a rail or keyword read fails (#683)', () => {
  const locked = () => new Error('database is locked')

  beforeEach(() => {
    vi.mocked(window.birdbrain.selectors.matchCounts).mockResolvedValue({ s1: 3 })
    vi.mocked(window.birdbrain.selectors.matchingCaptures).mockResolvedValue(['cap-a'])
  })

  async function selectNode(key: string) {
    fireEvent.click(
      (await (await tree()).findByTestId(`data-tree-node-${key}`)).querySelector(
        'button:last-of-type'
      )!
    )
  }

  async function expectFailure(what: string) {
    expect((await screen.findByTestId('read-failed')).textContent).toContain(
      `Failed to load ${what}: database is locked`
    )
  }

  /** The notice of a read behind the whole rail: inside the rail, above the tree. */
  async function expectRailFailure(what: string) {
    await expectFailure(what)
    const notice = screen.getByTestId('read-failed')
    const railTree = screen.getByRole('tree', { name: 'Case data' })
    expect(railTree.closest('aside')?.contains(notice)).toBe(true)
    expect(notice.compareDocumentPosition(railTree)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  }

  async function retry() {
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByTestId('read-failed')).toBeNull())
  }

  it('gives Selector matches no count, not 0, until the selectors are read', async () => {
    vi.mocked(window.birdbrain.selectors.list).mockRejectedValueOnce(locked())
    renderExplorer()
    const rail = await tree()

    await expectRailFailure('selectors')
    expect(rail.getByTestId('data-tree-node-keyword-hits')).toBeTruthy()
    expect(rail.queryByTestId('data-tree-count-keyword-hits')).toBeNull()

    await retry()
    expect(text(await rail.findByTestId('data-tree-count-keyword-hits'))).toBe('2')
  })

  it('gives each keyword no count, not 0, until the match counts are read', async () => {
    vi.mocked(window.birdbrain.selectors.matchCounts).mockRejectedValueOnce(locked())
    renderExplorer()
    const rail = await tree()
    await rail.findByTestId('data-tree-count-keyword-hits')
    fireEvent.click(rail.getByLabelText('Expand Selector matches'))

    await expectRailFailure('selector match counts')
    expect(rail.getByTestId('data-tree-node-keyword:s1')).toBeTruthy()
    expect(rail.queryByTestId('data-tree-count-keyword:s1')).toBeNull()
    expect(rail.queryByTestId('data-tree-count-keyword:s2')).toBeNull()

    await retry()
    expect(text(await rail.findByTestId('data-tree-count-keyword:s1'))).toBe('3')
    // Read, and absent from the counts: this one did match nothing.
    expect(text(rail.getByTestId('data-tree-count-keyword:s2'))).toBe('0')
  })

  it('gives Selector matches no count, not 0, while the selectors are being read', async () => {
    vi.mocked(window.birdbrain.selectors.list).mockReturnValue(new Promise(() => {}))
    renderExplorer()
    const rail = await tree()
    // The other reads behind the rail have answered, so only this one is still out.
    await rail.findByTestId('data-tree-node-indicator-category:emails')

    expect(window.birdbrain.selectors.list).toHaveBeenCalledOnce()
    expect(rail.getByTestId('data-tree-node-keyword-hits')).toBeTruthy()
    expect(rail.queryByTestId('data-tree-count-keyword-hits')).toBeNull()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('gives each keyword no count, not 0, while the match counts are being read', async () => {
    vi.mocked(window.birdbrain.selectors.matchCounts).mockReturnValue(new Promise(() => {}))
    renderExplorer()
    const rail = await tree()
    await rail.findByTestId('data-tree-count-keyword-hits')
    fireEvent.click(rail.getByLabelText('Expand Selector matches'))

    expect(window.birdbrain.selectors.matchCounts).toHaveBeenCalledOnce()
    for (const id of ['s1', 's2']) {
      expect(rail.getByTestId(`data-tree-node-keyword:${id}`)).toBeTruthy()
      expect(rail.queryByTestId(`data-tree-count-keyword:${id}`)).toBeNull()
    }
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('reads the selectors and the match counts again from one Retry when both failed', async () => {
    vi.mocked(window.birdbrain.selectors.list).mockRejectedValueOnce(locked())
    vi.mocked(window.birdbrain.selectors.matchCounts).mockRejectedValueOnce(locked())
    const client = renderExplorer()
    const rail = await tree()
    await waitFor(() => {
      for (const key of [queryKeys.selectors('case1'), queryKeys.selectorMatchCounts('case1')]) {
        expect(client.getQueryState(key)?.status).toBe('error')
      }
    })
    await expectRailFailure('selectors')

    await retry()
    expect(text(await rail.findByTestId('data-tree-count-keyword-hits'))).toBe('2')
    fireEvent.click(rail.getByLabelText('Expand Selector matches'))
    expect(text(await rail.findByTestId('data-tree-count-keyword:s1'))).toBe('3')
  })

  it('shows a failed Extracted Data categories read in the rail, and the rows after a Retry', async () => {
    vi.mocked(window.birdbrain.extractedData.categories).mockRejectedValueOnce(locked())
    renderExplorer()
    const rail = await tree()

    await expectRailFailure('Extracted Data categories')
    expect(rail.queryByTestId('data-tree-node-indicator-category:emails')).toBeNull()

    await retry()
    expect(await rail.findByTestId('data-tree-node-indicator-category:emails')).toBeTruthy()
  })

  it('shows a failed subcategories read under the opened category, and its rows after a Retry', async () => {
    vi.mocked(window.birdbrain.extractedData.categories).mockResolvedValue([
      { category: 'emails', count: 1 },
      { category: 'phones', count: 1 }
    ])
    vi.mocked(window.birdbrain.extractedData.subcategories).mockImplementation(
      async (_caseId, category) => [{ subcategory: `${category}-sub`, count: 1 }]
    )
    vi.mocked(window.birdbrain.extractedData.subcategories).mockRejectedValueOnce(locked())
    renderExplorer()
    const rail = await tree()
    fireEvent.click(await rail.findByLabelText('Expand emails'))

    await expectFailure('subcategories')
    const order = Array.from(
      document.querySelectorAll('[data-testid^="data-tree-node-"], [data-testid="read-failed"]')
    ).map((element) => element.getAttribute('data-testid'))
    const at = order.indexOf('read-failed')
    expect(order.slice(at - 1, at + 2)).toEqual([
      'data-tree-node-indicator-category:emails',
      'read-failed',
      'data-tree-node-indicator-category:phones'
    ])
    // A tree owns only tree items; this one sits at the level of the category's children.
    const item = screen.getByTestId('read-failed').parentElement
    expect(item?.getAttribute('role')).toBe('treeitem')
    expect(item?.getAttribute('aria-level')).toBe('3')

    // Another category's read worked, so only the one that failed says so.
    fireEvent.click(rail.getByLabelText('Expand phones'))
    expect(
      await rail.findByTestId('data-tree-node-indicator-subcategory:phones/phones-sub')
    ).toBeTruthy()
    expect(screen.getAllByTestId('read-failed')).toHaveLength(1)

    await retry()
    expect(
      await rail.findByTestId('data-tree-node-indicator-subcategory:emails/emails-sub')
    ).toBeTruthy()
  })

  it('shows no failure under an opened category while its subcategories are being read', async () => {
    vi.mocked(window.birdbrain.extractedData.subcategories).mockReturnValue(new Promise(() => {}))
    renderExplorer()
    const rail = await tree()
    fireEvent.click(await rail.findByLabelText('Expand emails'))

    await waitFor(() => expect(window.birdbrain.extractedData.subcategories).toHaveBeenCalledOnce())
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('keeps the subcategories of an opened category when their refetch fails', async () => {
    vi.mocked(window.birdbrain.extractedData.subcategories).mockResolvedValue([
      { subcategory: 'personal', count: 1 }
    ])
    const client = renderExplorer()
    const rail = await tree()
    fireEvent.click(await rail.findByLabelText('Expand emails'))
    await rail.findByTestId('data-tree-node-indicator-subcategory:emails/personal')

    vi.mocked(window.birdbrain.extractedData.subcategories).mockRejectedValueOnce(locked())
    const queryKey = queryKeys.extractedDataSubcategories('case1', 'emails')
    await act(async () => {
      await client.refetchQueries({ queryKey, exact: true })
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    expect(client.getQueryState(queryKey)?.status).toBe('error')
    expect(rail.getByTestId('data-tree-node-indicator-subcategory:emails/personal')).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('shows a failed keyword match read in place of the table, and its files after a Retry', async () => {
    vi.mocked(window.birdbrain.selectors.matchingCaptures).mockRejectedValueOnce(locked())
    renderExplorer()
    const rail = await tree()
    await rail.findByTestId('data-tree-count-keyword-hits')
    fireEvent.click(rail.getByLabelText('Expand Selector matches'))
    await selectNode('keyword:s1')

    await expectFailure('the matching captures')
    expect(screen.queryByText('No files under this node.')).toBeNull()

    await retry()
    expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
  })

  it('says a keyword is loading its matches, and that it has no files once they are read as none', async () => {
    let answer!: (captureIds: string[]) => void
    vi.mocked(window.birdbrain.selectors.matchingCaptures).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve
      })
    )
    renderExplorer()
    const rail = await tree()
    await rail.findByTestId('data-tree-count-keyword-hits')
    fireEvent.click(rail.getByLabelText('Expand Selector matches'))
    await selectNode('keyword:s1')

    expect(await screen.findByText('Loading matches…')).toBeTruthy()
    expect(screen.queryByText('No files under this node.')).toBeNull()

    await act(async () => answer([]))
    expect(await screen.findByText('No files under this node.')).toBeTruthy()
    expect(screen.queryByText('Loading matches…')).toBeNull()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('keeps the counts, the categories and the matched files when every refetch fails', async () => {
    const client = renderExplorer()
    const rail = await tree()
    await rail.findByTestId('data-tree-node-indicator-category:emails')
    await rail.findByTestId('data-tree-count-keyword-hits')
    fireEvent.click(rail.getByLabelText('Expand Selector matches'))
    await selectNode('keyword:s1')
    await screen.findByTestId('artifact-row-cap-a')

    vi.mocked(window.birdbrain.selectors.list).mockRejectedValueOnce(locked())
    vi.mocked(window.birdbrain.selectors.matchCounts).mockRejectedValueOnce(locked())
    vi.mocked(window.birdbrain.selectors.matchingCaptures).mockRejectedValueOnce(locked())
    vi.mocked(window.birdbrain.extractedData.categories).mockRejectedValueOnce(locked())
    const keys = [
      queryKeys.selectors('case1'),
      queryKeys.selectorMatchCounts('case1'),
      queryKeys.selectorMatchingCaptures('case1', ['s1']),
      queryKeys.extractedDataCategories('case1')
    ]
    // Query results reach the screen on a later tick, so wait for one before looking.
    await act(async () => {
      await Promise.all(keys.map((queryKey) => client.refetchQueries({ queryKey, exact: true })))
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    for (const key of keys) expect(client.getQueryState(key)?.status).toBe('error')
    expect(text(rail.getByTestId('data-tree-count-keyword-hits'))).toBe('2')
    expect(text(rail.getByTestId('data-tree-count-keyword:s1'))).toBe('3')
    expect(rail.getByTestId('data-tree-node-indicator-category:emails')).toBeTruthy()
    expect(screen.getByTestId('artifact-row-cap-a')).toBeTruthy()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })
})

// The MHTML Parts tab (#991): present for a Capture with a stored MHTML, read only while it
// shows, and only once the text read has settled, so a tab that would lead for a moment never
// starts a read the strip then drops.
describe('DataExplorer MHTML Parts tab (#991)', () => {
  const STORED: Capture[] = CAPTURES.map((capture) => ({
    ...capture,
    mhtmlPath: `case1/${capture.id}.mhtml`
  }))
  const LISTING: MhtmlPartsListing = {
    status: 'listed',
    readAt: '2026-11-10T09:00:00.000Z',
    fileSize: 1086,
    topContentType: 'multipart/related',
    boundary: '----b',
    snapshotLocation: 'https://example.com/page',
    fieldsTruncated: false,
    closed: true,
    totalParts: 1,
    unterminatedParts: 0,
    truncated: false,
    parts: [
      {
        position: 1,
        htmlPart: 0,
        mainDocument: true,
        contentType: 'text/html',
        transferEncoding: 'binary',
        contentLocation: 'https://example.com/page',
        contentId: null,
        offset: 343,
        size: 107,
        sha256: HASH_A,
        headersTerminated: true,
        endsAtEndOfFile: false,
        fieldsTruncated: false
      }
    ]
  }

  function stub(text: () => Promise<string | null> = async () => null) {
    window.birdbrain.captures.list = vi.fn(async () => STORED)
    window.birdbrain.captures.getContent = vi.fn(text)
    const listMhtmlParts = vi.fn<(captureId: string) => Promise<MhtmlPartsListing>>(
      async () => LISTING
    )
    window.birdbrain.captures.listMhtmlParts = listMhtmlParts
    return listMhtmlParts
  }

  async function stripTabs(expected: string[]) {
    await waitFor(() =>
      expect(
        within(screen.getByTestId('artifact-tabs'))
          .getAllByRole('tab')
          .map((tab) => tab.textContent)
      ).toEqual(expected)
    )
  }

  it('leads with the tab for a Capture with no text, and reads it as it shows', async () => {
    const listMhtmlParts = stub()
    renderExplorer()
    await screen.findByTestId('artifact-tabs')
    await stripTabs(['MHTML Parts', 'Properties'])
    expect(await screen.findByTestId('mhtml-parts-table')).toBeTruthy()
    expect(listMhtmlParts).toHaveBeenCalledWith('cap-a')
    expect(text(screen.getByTestId('artifact-tabs'))).toContain('read when shown')
  })

  it('gives no tab to a Capture stored as HTML', async () => {
    const listMhtmlParts = stub()
    const client = renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-legacy'))
    await waitFor(() =>
      expect(text(screen.getByTestId('artifact-tabs-subtitle'))).toBe('Exhibit 2 / raw')
    )
    // The tab waits for the text read, so its absence counts only once that read has settled.
    await waitFor(() =>
      expect(client.getQueryState(queryKeys.captureContent('cap-legacy', 'txt'))?.status).toBe(
        'success'
      )
    )
    await stripTabs(['Properties'])
    expect(listMhtmlParts).not.toHaveBeenCalledWith('cap-legacy')
  })

  it('says nothing is anchored for an MHTML Capture the row shows as unanchored', async () => {
    stub()
    window.birdbrain.captures.list = vi.fn(async () =>
      STORED.map((capture) => ({ ...capture, format: 'mhtml' as const }))
    )
    renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-legacy'))
    await waitFor(() =>
      expect(text(screen.getByTestId('artifact-tabs-subtitle'))).toBe('Exhibit 2 / raw')
    )
    await stripTabs(['MHTML Parts', 'Properties'])
    expect(text(await screen.findByTestId('mhtml-parts-caption'))).toBe(UNANCHORED_PARTS_CAPTION)
  })

  it('says only the whole file is anchored for an MHTML Capture the row shows as anchored', async () => {
    stub()
    renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'))
    await waitFor(() =>
      expect(text(screen.getByTestId('artifact-tabs-subtitle'))).toBe('Exhibit 1 / raw')
    )
    await stripTabs(['MHTML Parts', 'Properties'])
    expect(text(await screen.findByTestId('mhtml-parts-caption'))).toBe(PARTS_CAPTION)
  })

  it('with extracted text, leads with the text and reads the parts only when picked', async () => {
    const listMhtmlParts = stub(async () => 'line one\nline two')
    // The app's client keeps a read fresh for 30 s, so only the tab's own query options make
    // each showing read the file again.
    renderExplorer(new QueryClient({ defaultOptions: appQueryClient.getDefaultOptions() }))
    await screen.findByTestId('artifact-tabs')
    await stripTabs(['Extracted Text', 'MHTML Parts', 'Properties'])
    expect(listMhtmlParts).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('tab', { name: 'MHTML Parts' }))
    expect(await screen.findByTestId('mhtml-parts-table')).toBeTruthy()
    expect(listMhtmlParts).toHaveBeenCalledTimes(1)
    expect(listMhtmlParts).toHaveBeenCalledWith('cap-a')

    // Nothing is kept between showings, so showing the tab again reads the file again, and the
    // earlier listing is not shown while that read runs.
    fireEvent.click(screen.getByRole('tab', { name: 'Properties' }))
    await screen.findByTestId('properties-tab')
    // A query with gcTime 0 is dropped on the next timer tick after its tab unmounts.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
    let resolveReread!: (listing: MhtmlPartsListing) => void
    listMhtmlParts.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveReread = resolve
      })
    )
    fireEvent.click(screen.getByRole('tab', { name: 'MHTML Parts' }))
    expect(await screen.findByText('Reading the stored MHTML…')).toBeTruthy()
    expect(screen.queryByTestId('mhtml-parts-table')).toBeNull()
    expect(listMhtmlParts).toHaveBeenCalledTimes(2)
    await act(async () => resolveReread(LISTING))
    expect(await screen.findByTestId('mhtml-parts-table')).toBeTruthy()
  })

  it('places the tab between Extracted Text and Headers & TLS', async () => {
    stub(async () => 'line one')
    window.birdbrain.captures.list = vi.fn(async () =>
      STORED.map((capture) => ({ ...capture, headers: '{"content-type":"text/html"}' }))
    )
    renderExplorer()
    await screen.findByTestId('artifact-tabs')
    await stripTabs(['Extracted Text', 'MHTML Parts', 'Headers & TLS', 'Properties'])
  })

  it('adds no tab and starts no read while the text is loading', async () => {
    let resolveText!: (value: string | null) => void
    const pending = new Promise<string | null>((resolve) => {
      resolveText = resolve
    })
    const listMhtmlParts = stub(() => pending)
    renderExplorer()
    await screen.findByTestId('artifact-tabs')
    await stripTabs(['Properties'])
    expect(listMhtmlParts).not.toHaveBeenCalled()

    await act(async () => resolveText(null))
    await stripTabs(['MHTML Parts', 'Properties'])
    await waitFor(() => expect(listMhtmlParts).toHaveBeenCalledWith('cap-a'))
  })

  it('counts a failed text read as settled', async () => {
    const listMhtmlParts = stub(async () => {
      throw new Error('sidecar unreadable')
    })
    renderExplorer()
    await screen.findByTestId('artifact-tabs')
    await stripTabs(['MHTML Parts', 'Properties'])
    await waitFor(() => expect(listMhtmlParts).toHaveBeenCalledWith('cap-a'))
  })

  it('shows a failed read with a Retry that reads again', async () => {
    const listMhtmlParts = stub()
    listMhtmlParts.mockRejectedValueOnce(new Error('EACCES: permission denied'))
    renderExplorer()
    expect(
      await screen.findByText('Failed to load the MHTML parts: EACCES: permission denied')
    ).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('mhtml-parts-table')).toBeTruthy()
    expect(listMhtmlParts).toHaveBeenCalledTimes(2)
  })

  it('copies a part’s hash to the clipboard as listed', async () => {
    const writeText = vi.fn<(value: string) => Promise<void>>(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    stub()
    renderExplorer()
    fireEvent.click(await screen.findByTestId('mhtml-part-copy-sha256'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(HASH_A))
  })

  // The part hash takes the digest copy's shape check (#2117).
  it.each([
    [
      'malformed',
      'not-a-digest',
      "Copied the stored SHA-256 (computed now, not anchored), but it isn't a 64-character hex digest"
    ],
    ['empty', '', 'Nothing was copied: the stored SHA-256 (computed now, not anchored) is empty']
  ])('warns on a part’s %s hash rather than announcing a copy', async (_case, sha256, warning) => {
    const writeText = vi.fn<(value: string) => Promise<void>>(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    vi.mocked(notify.warn).mockClear()
    vi.mocked(notify.success).mockClear()
    stub().mockResolvedValue({ ...LISTING, parts: [{ ...LISTING.parts[0], sha256 }] })
    renderExplorer()
    fireEvent.click(await screen.findByTestId('mhtml-part-copy-sha256'))

    await waitFor(() => expect(notify.warn).toHaveBeenCalledExactlyOnceWith(warning))
    expect(notify.success).not.toHaveBeenCalled()
    if (sha256 === '') expect(writeText).not.toHaveBeenCalled()
    else expect(writeText).toHaveBeenCalledExactlyOnceWith(sha256)
  })
})

// The fixture's anchored list: two Exhibits (`cap-a`, `cap-legacy`), one
// Derived File of `cap-a` (`thumb-a`), and a pooled file under Staging.
describe('DataExplorer Verify buttons: the Exhibits each one verifies', () => {
  let verify: ReturnType<typeof vi.fn>

  beforeEach(() => {
    verify = vi.fn(async (_caseId: string, exhibitId: string) => ({
      exhibitId,
      caseId: 'case1',
      kind: 'capture',
      status: 'verified'
    }))
    window.birdbrain.exhibits.verify = verify as typeof window.birdbrain.exhibits.verify
  })

  const verifiedIds = () => verify.mock.calls.map(([, exhibitId]) => exhibitId)

  async function select(key: string) {
    fireEvent.click(
      (await tree()).getByTestId(`data-tree-node-${key}`).querySelector('button:last-of-type')!
    )
  }

  // Clicks, then waits for the run to end, so the ids read are the whole run.
  async function press(testId: string) {
    const button = (await screen.findByTestId(testId)) as HTMLButtonElement
    fireEvent.click(button)
    await waitFor(() => expect(verify).toHaveBeenCalled())
    await waitFor(() => expect(button.disabled).toBe(false))
    return verifiedIds()
  }

  it.each(['data-sources', 'views', 'file-types', 'results'])(
    'node-verify on the top-level node %s passes every anchored Exhibit and nothing else',
    async (key) => {
      renderExplorer()
      await screen.findByTestId('artifact-row-cap-a')
      await select(key)
      // The table lists the Derived File too; it is not passed.
      expect(screen.getByTestId('artifact-row-thumb-a')).toBeTruthy()

      expect(await press('node-verify')).toEqual(['cap-a', 'cap-legacy'])
    }
  )

  it('node-verify on a top-level node passes the Exhibits Verify all passes', async () => {
    renderExplorer()
    await screen.findByTestId('artifact-row-cap-a')
    const fromNode = await press('node-verify')
    verify.mockClear()

    await select('integrity-exceptions')
    expect(screen.queryByTestId('node-verify')).toBeNull()
    expect(await press('verify-all')).toEqual(fromNode)
  })

  it('node-verify on a narrower node passes only the Exhibits under that node', async () => {
    renderExplorer()
    const rail = await tree()
    await screen.findByTestId('artifact-row-cap-a')
    fireEvent.click(rail.getByLabelText('Expand Captures'))
    await select('exhibit:cap-a')
    expect(screen.queryByTestId('artifact-row-cap-legacy')).toBeNull()
    expect(screen.getByTestId('artifact-row-thumb-a')).toBeTruthy()

    expect(await press('node-verify')).toEqual(['cap-a'])
  })

  it('node-verify passes only the Exhibits a search has left in the table', async () => {
    renderExplorer()
    await screen.findByTestId('artifact-row-cap-a')
    fireEvent.change(screen.getByTestId('data-search'), { target: { value: 'Exhibit 2' } })
    await waitFor(() => expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull())
    expect(screen.getByTestId('artifact-row-cap-legacy')).toBeTruthy()

    expect(await press('node-verify')).toEqual(['cap-legacy'])
  })

  it('has no node-verify while a search leaves no Exhibit in the table', async () => {
    renderExplorer()
    await screen.findByTestId('artifact-row-cap-a')
    expect(screen.getByTestId('node-verify')).toBeTruthy()
    fireEvent.change(screen.getByTestId('data-search'), { target: { value: 'no-such-row' } })
    await waitFor(() => expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull())

    expect(screen.queryByTestId('node-verify')).toBeNull()
  })

  it('row-verify passes the selected Exhibit alone', async () => {
    renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-legacy'))

    expect(await press('row-verify')).toEqual(['cap-legacy'])
  })

  it('row-verify on a Derived File passes its parent Exhibit, not the file', async () => {
    renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-thumb-a'))

    expect(await press('row-verify')).toEqual(['cap-a'])
  })

  it('a Derived File node has no node-verify, and its row-verify passes the parent', async () => {
    renderExplorer()
    const rail = await tree()
    await screen.findByTestId('artifact-row-cap-a')
    fireEvent.click(rail.getByLabelText('Expand Captures'))
    fireEvent.click(rail.getByLabelText('Expand Example page'))
    await select('derived:thumb-a')
    expect(screen.getByTestId('artifact-row-thumb-a')).toBeTruthy()
    expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull()
    expect(screen.queryByTestId('node-verify')).toBeNull()

    expect(await press('row-verify')).toEqual(['cap-a'])
  })

  describe('the empty Integrity Exceptions table after a check that did not finish', () => {
    const NONE_UNFINISHED = 'No exceptions among the verified rows.'
    const unfinished = (count: string) =>
      `No exceptions among the verified rows. A check did not finish for ${count}.`

    // Rejects the check of each named Exhibit; every other one verifies.
    function throwFor(...ids: string[]) {
      verify.mockImplementation(async (_caseId: string, exhibitId: string) => {
        if (ids.includes(exhibitId)) throw new Error('EBUSY')
        return { exhibitId, caseId: 'case1', kind: 'capture', status: 'verified' }
      })
    }

    it('says a check did not finish for 1 Exhibit when the only exception’s recheck throws', async () => {
      throwFor('cap-a')
      renderExplorer()
      await select('integrity-exceptions')
      expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
      expect(screen.queryByTestId('artifact-row-cap-legacy')).toBeNull()

      expect(await press('verify-all')).toEqual(['cap-a', 'cap-legacy'])
      expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull()
      expect(screen.getByText(unfinished('1 Exhibit'))).toBeTruthy()
      expect(screen.queryByText(NONE_UNFINISHED)).toBeNull()
    })

    it('says a check did not finish for 2 Exhibits when the rechecks of both exceptions throw', async () => {
      vi.mocked(window.birdbrain.captures.list).mockResolvedValue(
        CAPTURES.map((capture) => ({ ...capture, lastVerifiedStatus: 'tampered' }))
      )
      throwFor('cap-a', 'cap-legacy')
      renderExplorer()
      await select('integrity-exceptions')
      expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
      expect(screen.getByTestId('artifact-row-cap-legacy')).toBeTruthy()

      expect(await press('verify-all')).toEqual(['cap-a', 'cap-legacy'])
      expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull()
      expect(screen.getByText(unfinished('2 Exhibits'))).toBeTruthy()
      expect(screen.queryByText(NONE_UNFINISHED)).toBeNull()
    })

    it('drops the unfinished count once a later check of that row verifies it', async () => {
      throwFor('cap-a')
      renderExplorer()
      await select('integrity-exceptions')
      await press('verify-all')
      expect(screen.getByText(unfinished('1 Exhibit'))).toBeTruthy()

      verify.mockClear()
      throwFor()
      expect(await press('verify-all')).toEqual(['cap-a', 'cap-legacy'])
      expect(screen.getByText(NONE_UNFINISHED)).toBeTruthy()
      expect(screen.queryByText(/A check did not finish/)).toBeNull()
    })
  })

  // Nothing stores the result of a check of an Exhibit that is not a Capture, so
  // the exception is gone when the screen opens again, and the row is unverified.
  it('speaks only of verified rows once a found exception is forgotten with the screen', async () => {
    const document: InventoryExhibitRow = {
      ...CAPTURE_A,
      id: 'doc-a',
      kind: 'document',
      origin: 'manual-upload',
      name: 'statement.pdf',
      path: 'case1/doc-a.pdf'
    }
    vi.mocked(window.birdbrain.exhibits.inventory).mockResolvedValue({
      caseId: 'case1',
      rows: [document]
    })
    vi.mocked(window.birdbrain.captures.list).mockResolvedValue([])
    verify.mockResolvedValue({
      exhibitId: 'doc-a',
      caseId: 'case1',
      kind: 'document',
      status: 'tampered'
    })
    renderExplorer()
    await select('integrity-exceptions')
    expect(await press('verify-all')).toEqual(['doc-a'])
    expect(await screen.findByTestId('artifact-row-doc-a')).toBeTruthy()
    cleanup()

    renderExplorer()
    await select('integrity-exceptions')
    expect(await screen.findByText('No exceptions among the verified rows.')).toBeTruthy()
    expect(screen.queryByTestId('artifact-row-doc-a')).toBeNull()
    expect(text(screen.getByTestId('bucket-unverified'))).toBe('1 unverified')
    expect(screen.queryByText(/checked so far/)).toBeNull()
    expect(verify).toHaveBeenCalledOnce()
  })

  // A verify that does not settle until released, to hold a run in flight.
  function holdVerify() {
    let release = () => {}
    verify.mockImplementation(
      (_caseId: string, exhibitId: string) =>
        new Promise((resolve) => {
          release = () =>
            resolve({ exhibitId, caseId: 'case1', kind: 'capture', status: 'verified' })
        })
    )
    return () => release()
  }

  it('labels node-verify "Verify listed", at rest and while a run is in flight', async () => {
    renderExplorer()
    const button = (await screen.findByTestId('node-verify')) as HTMLButtonElement
    expect(button.textContent).toBe('Verify listed')
    expect(button.getAttribute('title')).toBe('Verify every Exhibit the table lists')
    expect(button.getAttribute('aria-label')).toBeNull()
    expect(button.disabled).toBe(false)

    const release = holdVerify()
    fireEvent.click(screen.getByTestId('row-verify'))
    await waitFor(() => expect(button.disabled).toBe(true))
    expect(button.textContent).toBe('Verify listed')
    release()
    await waitFor(() => expect(button.disabled).toBe(false))
    expect(button.textContent).toBe('Verify listed')
  })

  it('labels row-verify "Verify Exhibit", at rest and while a run is in flight', async () => {
    renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-legacy'))
    const button = (await screen.findByTestId('row-verify')) as HTMLButtonElement
    expect(button.textContent).toBe('Verify Exhibit')
    expect(button.getAttribute('title')).toBeNull()
    expect(button.getAttribute('aria-label')).toBeNull()
    expect(button.disabled).toBe(false)

    const release = holdVerify()
    fireEvent.click(button)
    await waitFor(() => expect(button.disabled).toBe(true))
    expect(button.textContent).toBe('Verify Exhibit')
    release()
    await waitFor(() => expect(button.disabled).toBe(false))
    expect(button.textContent).toBe('Verify Exhibit')
    expect(verifiedIds()).toEqual(['cap-legacy'])
  })

  it('labels row-verify "Verify Exhibit" on a Derived File, whose parent it verifies', async () => {
    renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-thumb-a'))
    expect((await screen.findByTestId('row-verify')).textContent).toBe('Verify Exhibit')
  })

  it('leaves no button on the Data screen named "Verify" alone', async () => {
    renderExplorer()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'))
    await screen.findByTestId('row-verify')
    expect(screen.getAllByRole('button', { name: /^Verify/ }).map(text)).toEqual([
      'Verify listed',
      'Verify Exhibit'
    ])

    await select('integrity-exceptions')
    expect(screen.getAllByRole('button', { name: /^Verify/ }).map(text)).toEqual([
      'Verify all',
      'Verify Exhibit'
    ])
  })

  it('a pooled file has neither button', async () => {
    renderExplorer()
    await screen.findByTestId('artifact-row-cap-a')
    await select('staging')
    fireEvent.click(await screen.findByTestId('artifact-row-staged-1'))
    await screen.findByRole('tab', { name: 'Properties' })

    expect(screen.queryByTestId('node-verify')).toBeNull()
    expect(screen.queryByTestId('row-verify')).toBeNull()
  })
})

// The Tool report tab for a pooled file (#2443). The fixture's pooled PDF stays unread; a
// pooled attachment is read whenever its row shows in the strip.
describe('DataExplorer Tool report tab (#2443)', () => {
  const STAGED_REPORT: InventoryStagedRow = {
    ...STAGED_PDF,
    id: 'staged-report',
    kind: 'attachment',
    name: 'sherlock.csv',
    path: 'case1/staging/staged-report.csv'
  }
  // The one address the Case does not hold.
  const CODE = 'https://code.example/h'
  const READING: StagingToolReportResult = {
    status: 'report',
    report: {
      ok: true,
      adapter: { id: 'sherlock-csv', version: 1, tool: 'Sherlock', identifierKind: 'handle' },
      records: [
        {
          site: 'ExampleForum',
          address: 'https://example.com/page/',
          identifier: 'h',
          similar: null,
          line: 2
        },
        { site: 'ExampleCode', address: CODE, identifier: 'h', similar: null, line: 3 }
      ]
    }
  }
  let readToolReport: Mock<() => Promise<StagingToolReportResult>>

  beforeEach(() => {
    readToolReport = vi.fn(async () => READING)
    Object.assign(window.birdbrain.staging, { readToolReport })
    Object.assign(window.birdbrain.recapture, { listJobs: vi.fn(async () => []) })
    vi.mocked(window.birdbrain.exhibits.inventory).mockResolvedValue({
      caseId: 'case1',
      rows: [...INVENTORY, STAGED_REPORT]
    })
  })

  afterEach(() => useAppStore.getState().setSelectedCaptureId(null))

  async function openPooled(id: string) {
    fireEvent.click(
      (await tree()).getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    fireEvent.click(await screen.findByTestId(`artifact-row-${id}`))
  }

  const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.textContent)

  it('reads a pooled attachment once, and adds the tab after Properties with the count', async () => {
    renderExplorer()
    await openPooled('staged-report')
    await waitFor(() => expect(tabNames()).toEqual(['Properties', 'Tool report']))
    expect(readToolReport.mock.calls).toEqual([['case1', 'staged-report']])

    fireEvent.click(screen.getByRole('tab', { name: 'Tool report' }))
    const strip = within(screen.getByTestId('artifact-tabs'))
    // The count alone, as frames 1, 3 and 5 of the drawing show it.
    expect(await within(strip.getByRole('tablist')).findByText('2')).toBeTruthy()
    expect(strip.getByTestId('tool-report-adapter').textContent).toBe(
      'Preview · read by the Sherlock adapter sherlock-csv.v1'
    )
    // ExampleForum's address is cap-a's under a trailing slash: the Case holds it.
    fireEvent.click(strip.getByTestId('tool-report-held-0'))
    expect(useAppStore.getState().selectedCaptureId).toBe('cap-a')
    expect(readToolReport).toHaveBeenCalledTimes(1)
  })

  it('does not read a pooled PDF as a tool report', async () => {
    renderExplorer()
    await openPooled('staged-1')
    await waitFor(() => expect(tabNames()).toEqual(['PDF', 'Properties']))
    expect(readToolReport).not.toHaveBeenCalled()
  })

  it('says in Properties that a file no adapter recognized was not read, with no tab', async () => {
    readToolReport.mockResolvedValue({
      status: 'report',
      report: { ok: false, refusal: { kind: 'unknown-format', message: 'main says' } }
    })
    renderExplorer()
    await openPooled('staged-report')
    const props = within(await screen.findByTestId('properties-tab'))
    expect(text((await props.findByText('Tool report')).nextSibling)).toBe(
      'Not read as a tool report. ' +
        "Birdbrain reads Maigret's NDJSON report and Sherlock's CSV report."
    )
    expect(tabNames()).toEqual(['Properties'])
  })

  it('shows a pool refusal in the tab with its reason, and no Properties line', async () => {
    readToolReport.mockResolvedValue({ status: 'refused', reason: 'changed' })
    renderExplorer()
    await openPooled('staged-report')
    expect(within(await screen.findByTestId('properties-tab')).queryByText('Tool report')).toBe(
      null
    )
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
    expect(text(await screen.findByTestId('tool-report-refused'))).toBe(
      'Not read as a tool report. The stored file does not match its recorded hash. ' +
        'No records are shown.'
    )
  })

  // Main answers the size limit before it compares hashes, so a file of 4 KB on arrival that
  // is over the limit now is not the file that arrived.
  const SIZE_LIMIT: StagingToolReportResult = {
    status: 'report',
    report: { ok: false, refusal: { kind: 'size-limit', message: 'main says' } }
  }

  it('shows a pooled file that grew past the size limit as changed, in the tab', async () => {
    readToolReport.mockResolvedValue(SIZE_LIMIT)
    renderExplorer()
    await openPooled('staged-report')
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
    expect(text(await screen.findByTestId('tool-report-refused'))).toBe(
      'Not read as a tool report. The stored file does not match its recorded hash. ' +
        'No records are shown.'
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Properties' }))
    expect(within(screen.getByTestId('properties-tab')).queryByText('Tool report')).toBeNull()
  })

  it('says in Properties that a file which arrived over the size limit was not read', async () => {
    readToolReport.mockResolvedValue(SIZE_LIMIT)
    vi.mocked(window.birdbrain.exhibits.inventory).mockResolvedValue({
      caseId: 'case1',
      rows: [...INVENTORY, { ...STAGED_REPORT, sizeBytes: 40_000_000 }]
    })
    renderExplorer()
    await openPooled('staged-report')
    const props = within(await screen.findByTestId('properties-tab'))
    expect(text((await props.findByText('Tool report')).nextSibling)).toBe(
      'Not read as a tool report. The file is over 32 MB, the limit for a tool report.'
    )
    expect(tabNames()).toEqual(['Properties'])
  })

  it('shows the reading state, then a failed read with a Retry that reads again', async () => {
    let fail!: (reason: Error) => void
    readToolReport.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject
        })
    )
    renderExplorer()
    await openPooled('staged-report')
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
    expect(await screen.findByTestId('tool-report-reading')).toBeTruthy()

    fail(new Error('database is locked'))
    expect(
      await screen.findByText('Failed to load the tool report: database is locked')
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByTestId('tool-report-list')).toBeTruthy()
    expect(readToolReport).toHaveBeenCalledTimes(2)
  })

  // The design reads the file each time the preview opens, and the read is what compares the
  // bytes with the hash recorded on arrival, so an earlier reading never stands in for it.
  function readOnce() {
    let answer!: (result: StagingToolReportResult) => void
    readToolReport.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        })
    )
    return (result: StagingToolReportResult) => act(() => answer(result))
  }
  const CHANGED =
    'Not read as a tool report. The stored file does not match its recorded hash. ' +
    'No records are shown.'

  it('reads the file again when the row is opened again, showing nothing of the earlier reading', async () => {
    renderExplorer()
    await openPooled('staged-report')
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
    expect(await screen.findByTestId('tool-report-list')).toBeTruthy()

    const answer = readOnce()
    fireEvent.click(screen.getByTestId('artifact-row-staged-1'))
    await waitFor(() => expect(tabNames()).toEqual(['PDF', 'Properties']))
    fireEvent.click(screen.getByTestId('artifact-row-staged-report'))
    await waitFor(() => expect(readToolReport).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('tab', { name: 'Tool report' }))
    expect(screen.getByTestId('tool-report-reading')).toBeTruthy()
    expect(screen.queryByTestId('tool-report-list')).toBeNull()
    expect(screen.queryByTestId('tool-report-capture')).toBeNull()

    // The file changed on disk after the first reading.
    await answer({ status: 'refused', reason: 'changed' })
    expect(text(await screen.findByTestId('tool-report-refused'))).toBe(CHANGED)
    expect(screen.queryByTestId('tool-report-list')).toBeNull()
    expect(screen.queryByTestId('tool-report-capture')).toBeNull()
  })

  it('reads the file again when the Data screen opens again on the row', async () => {
    const client = renderExplorer()
    await openPooled('staged-report')
    expect(await screen.findByRole('tab', { name: 'Tool report' })).toBeTruthy()
    cleanup()

    readToolReport.mockResolvedValueOnce({ status: 'refused', reason: 'missing' })
    renderExplorer(client)
    await openPooled('staged-report')
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
    expect(text(await screen.findByTestId('tool-report-refused'))).toContain(
      'The stored file is gone'
    )
    expect(readToolReport).toHaveBeenCalledTimes(2)
  })

  it('reads nothing on a window focus or a reconnect while the row stays selected', async () => {
    renderExplorer()
    await openPooled('staged-report')
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
    expect(await screen.findByTestId('tool-report-list')).toBeTruthy()
    try {
      act(() => {
        focusManager.setFocused(false)
        focusManager.setFocused(true)
        onlineManager.setOnline(false)
        onlineManager.setOnline(true)
      })
      await act(async () => {})
      expect(screen.getByTestId('tool-report-list')).toBeTruthy()
      expect(readToolReport).toHaveBeenCalledTimes(1)
    } finally {
      focusManager.setFocused(undefined)
      onlineManager.setOnline(true)
    }
  })

  it('reads the row again when a Commit finds its stored file changed, and shows the refusal', async () => {
    const commit = vi.fn(async () => ({
      outcomes: [{ stagingId: 'staged-report', status: 'refused', reason: 'changed' }]
    }))
    Object.assign(window.birdbrain.staging, { commit })
    renderExplorer()
    await openPooled('staged-report')
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
    expect(await screen.findByTestId('tool-report-list')).toBeTruthy()

    const answer = readOnce()
    fireEvent.click(screen.getByTestId('staging-commit-staged-report'))
    await waitFor(() => expect(readToolReport).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('tool-report-reading')).toBeTruthy()
    expect(screen.queryByTestId('tool-report-list')).toBeNull()
    await answer({ status: 'refused', reason: 'changed' })
    expect(text(await screen.findByTestId('tool-report-refused'))).toBe(CHANGED)
    expect(screen.queryByTestId('tool-report-capture')).toBeNull()
  })

  // Reading again must not make a Tool report tab appear on a file already found to be none.
  it('shows no Tool report tab while a file an earlier reading found to be no report is read again', async () => {
    const unknown: StagingToolReportResult = {
      status: 'report',
      report: { ok: false, refusal: { kind: 'unknown-format', message: 'main says' } }
    }
    readToolReport.mockResolvedValue(unknown)
    renderExplorer()
    await openPooled('staged-report')
    expect(
      await within(await screen.findByTestId('properties-tab')).findByText('Tool report')
    ).toBeTruthy()

    const answer = readOnce()
    fireEvent.click(screen.getByTestId('artifact-row-staged-1'))
    await waitFor(() => expect(tabNames()).toEqual(['PDF', 'Properties']))
    fireEvent.click(screen.getByTestId('artifact-row-staged-report'))
    await waitFor(() => expect(readToolReport).toHaveBeenCalledTimes(2))
    expect(tabNames()).toEqual(['Properties'])
    await answer(unknown)
    expect(
      await within(screen.getByTestId('properties-tab')).findByText('Tool report')
    ).toBeTruthy()
    expect(tabNames()).toEqual(['Properties'])
  })

  it('shows nothing of an earlier reading under Properties while the file is read again', async () => {
    readToolReport.mockResolvedValue({
      status: 'report',
      report: { ok: false, refusal: { kind: 'unknown-format', message: 'main says' } }
    })
    renderExplorer()
    await openPooled('staged-report')
    const line = () => within(screen.getByTestId('properties-tab')).queryByText('Tool report')
    await waitFor(() => expect(line()).toBeTruthy())

    const answer = readOnce()
    fireEvent.click(screen.getByTestId('artifact-row-staged-1'))
    await waitFor(() => expect(tabNames()).toEqual(['PDF', 'Properties']))
    fireEvent.click(screen.getByTestId('artifact-row-staged-report'))
    await waitFor(() => expect(readToolReport).toHaveBeenCalledTimes(2))
    expect(line()).toBeNull()

    // The file changed on disk, and the refusal shows in the tab, not under Properties.
    await answer({ status: 'refused', reason: 'changed' })
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
    expect(text(await screen.findByTestId('tool-report-refused'))).toBe(CHANGED)
    fireEvent.click(screen.getByRole('tab', { name: 'Properties' }))
    expect(line()).toBeNull()
  })

  it('keeps main’s reasons when Properties is opened before the queue answers, until another row', async () => {
    let answer!: (result: EnqueueResult) => void
    const enqueue = vi.fn(
      () =>
        new Promise<EnqueueResult>((resolve) => {
          answer = resolve
        })
    )
    Object.assign(window.birdbrain.recapture, { enqueue })
    Object.assign(window.birdbrain.egress, quietVpnWarning())
    renderExplorer()
    await openPooled('staged-report')
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
    fireEvent.click(await screen.findByTestId('tool-report-select-all'))
    fireEvent.click(screen.getByTestId('tool-report-capture'))
    await waitFor(() => expect(enqueue).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('tab', { name: 'Properties' }))
    expect(screen.queryByTestId('tool-report')).toBeNull()
    const reason = 'Set an operator name in Settings first'
    await act(async () =>
      answer({ batchId: 'b1', accepted: 0, jobIds: [], rejected: [{ url: CODE, reason }] })
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Tool report' }))
    expect(text(await screen.findByTestId('tool-report-sent'))).toContain('0 queued, 1 rejected')
    expect(
      within(screen.getByTestId('tool-report-rejections'))
        .getAllByRole('listitem')
        .map((item) => item.textContent)
    ).toEqual([`${CODE}: ${reason}`])

    fireEvent.click(screen.getByTestId('artifact-row-staged-1'))
    await waitFor(() => expect(tabNames()).toEqual(['PDF', 'Properties']))
    fireEvent.click(screen.getByTestId('artifact-row-staged-report'))
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
    expect(await screen.findByTestId('tool-report-list')).toBeTruthy()
    expect(screen.queryByTestId('tool-report-sent')).toBeNull()
  })

  // Two pooled reports, each with CODE as its one address the Case does not hold.
  describe('a Capture from a second pooled row while the first row’s waits', () => {
    const OTHER_REPORT: InventoryStagedRow = {
      ...STAGED_REPORT,
      id: 'staged-report-2',
      name: 'sherlock-2.csv',
      path: 'case1/staging/staged-report-2.csv'
    }
    const WHY_FIRST = 'Points at a loopback address'
    const WHY_OTHER = 'Set an operator name in Settings first'

    beforeEach(() => {
      vi.mocked(window.birdbrain.exhibits.inventory).mockResolvedValue({
        caseId: 'case1',
        rows: [...INVENTORY, STAGED_REPORT, OTHER_REPORT]
      })
    })

    function pendingEnqueues() {
      const answers: ((result: EnqueueResult) => void)[] = []
      const enqueue = vi.fn<(params: { urls: string[] }) => Promise<EnqueueResult>>(
        () =>
          new Promise((resolve) => {
            answers.push(resolve)
          })
      )
      const egress = quietVpnWarning()
      Object.assign(window.birdbrain.recapture, { enqueue })
      Object.assign(window.birdbrain.egress, egress)
      const answer = (call: number, reason: string) =>
        act(async () =>
          answers[call]({
            batchId: 'b',
            accepted: 0,
            jobIds: [],
            rejected: [{ url: CODE, reason }]
          })
        )
      return { enqueue, egress, answer }
    }

    async function selectAllOn(id: string) {
      fireEvent.click(screen.getByTestId(`artifact-row-${id}`))
      fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
      fireEvent.click(await screen.findByTestId('tool-report-select-all'))
      return screen.getByTestId('tool-report-capture') as HTMLButtonElement
    }

    const reasons = () =>
      within(screen.getByTestId('tool-report-rejections'))
        .getAllByRole('listitem')
        .map((item) => item.textContent)

    // The first row's Capture waits on main while the Operator sends one from the other row.
    async function sendFromBoth() {
      const queue = pendingEnqueues()
      renderExplorer()
      await openPooled('staged-report')
      fireEvent.click(await selectAllOn('staged-report'))
      await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(1))
      const other = await selectAllOn('staged-report-2')
      expect(other.disabled).toBe(false)
      fireEvent.click(other)
      await waitFor(() => expect(queue.enqueue).toHaveBeenCalledTimes(2))
      expect(queue.enqueue.mock.calls.map(([{ urls }]) => urls)).toEqual([[CODE], [CODE]])
      for (const call of [0, 1]) {
        expect(queue.egress.checkVpnWarning.mock.invocationCallOrder[call]).toBeLessThan(
          queue.enqueue.mock.invocationCallOrder[call]
        )
      }
      return queue
    }

    it('keeps the first row’s answer on it when it answers before the other row', async () => {
      const { answer } = await sendFromBoth()
      const first = await selectAllOn('staged-report')
      expect(first.disabled).toBe(true)

      await answer(0, WHY_FIRST)
      expect(reasons()).toEqual([`${CODE}: ${WHY_FIRST}`])
      expect(first.disabled).toBe(false)
      await answer(1, WHY_OTHER)
      expect(reasons()).toEqual([`${CODE}: ${WHY_FIRST}`])
    })

    it('keeps the first row’s answer on it when the other row answers first', async () => {
      const { answer } = await sendFromBoth()
      await answer(1, WHY_OTHER)
      expect(reasons()).toEqual([`${CODE}: ${WHY_OTHER}`])

      const first = await selectAllOn('staged-report')
      expect(screen.queryByTestId('tool-report-sent')).toBeNull()
      expect(first.disabled).toBe(true)
      await answer(0, WHY_FIRST)
      expect(reasons()).toEqual([`${CODE}: ${WHY_FIRST}`])
    })
  })
})

// The same tab over a committed attachment (#2299), read through the Exhibit's own channel.
describe('DataExplorer Tool report tab of a committed file (#2299)', () => {
  const REPORT: InventoryExhibitRow = {
    ...LEDGER_PDF,
    id: 'report-a',
    kind: 'attachment',
    name: 'sherlock.csv',
    path: 'case1/attachments/report-a.csv',
    // The row's size is not the signed one, and the screen draws no conclusion from it.
    sizeBytes: 40_000_000
  }
  const CODE = 'https://code.example/h'
  const READING: ExhibitToolReportResult = {
    status: 'report',
    report: {
      ok: true,
      adapter: { id: 'sherlock-csv', version: 1, tool: 'Sherlock', identifierKind: 'handle' },
      records: [{ site: 'ExampleCode', address: CODE, identifier: 'h', similar: null, line: 2 }]
    },
    recording: 'possible'
  }
  const SHERLOCK_V1 = {
    id: 'sherlock-csv',
    version: 1,
    tool: 'Sherlock',
    identifierKind: 'handle'
  } as const
  let readToolReport: Mock<() => Promise<ExhibitToolReportResult>>
  let readPooled: Mock<() => Promise<StagingToolReportResult>>

  beforeEach(() => {
    readToolReport = vi.fn(async () => READING)
    readPooled = vi.fn(async () => ({ status: 'refused', reason: 'not_found' }) as const)
    Object.assign(window.birdbrain.exhibits, { readToolReport })
    Object.assign(window.birdbrain.staging, { readToolReport: readPooled })
    Object.assign(window.birdbrain.recapture, { listJobs: vi.fn(async () => []) })
    vi.mocked(window.birdbrain.exhibits.inventory).mockResolvedValue({
      caseId: 'case1',
      rows: [...INVENTORY, LEDGER_PDF, REPORT]
    })
  })

  const tabNames = () => screen.getAllByRole('tab').map((tab) => tab.textContent)
  const openRow = async (id: string) =>
    fireEvent.click(await screen.findByTestId(`artifact-row-${id}`))
  const openTab = async () =>
    fireEvent.click(await screen.findByRole('tab', { name: 'Tool report' }))
  const properties = async () => within(await screen.findByTestId('properties-tab'))

  it('reads a committed attachment once, and lists its records with Capture', async () => {
    renderExplorer()
    await openRow('report-a')
    await openTab()

    expect(await screen.findByTestId('tool-report-list')).toBeTruthy()
    expect(readToolReport.mock.calls).toEqual([['case1', 'report-a']])
    expect(readPooled).not.toHaveBeenCalled()
    expect(text(screen.getByTestId('tool-report-not-anchored'))).toBe('not anchored')
    expect(text(screen.getByTestId('tool-report-notice'))).toBe(
      'This preview is not stored. A Capture made from it carries no record of this report. ' +
        'Choose Read as tool report in Properties to store the list.'
    )
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select ExampleCode' }))
    expect((screen.getByTestId('tool-report-capture') as HTMLButtonElement).disabled).toBe(false)
  })

  const openProperties = () => fireEvent.click(screen.getByRole('tab', { name: /^Properties/ }))
  const recordWith = (answer: ToolReportRecording) => {
    const recordToolReport = vi.fn(async () => answer)
    Object.assign(window.birdbrain.exhibits, { recordToolReport })
    return recordToolReport
  }

  it('records the reading from Properties, and then shows the recorded list', async () => {
    const adapter = { ...SHERLOCK_V1 }
    const record = recordWith({ status: 'recorded', adapter, recordCount: 1 })
    renderExplorer()
    await openRow('report-a')
    await screen.findByRole('tab', { name: 'Tool report' })
    openProperties()
    expect(text((await (await properties()).findByText('Tool report')).nextSibling)).toContain(
      'The list of this report is not recorded.'
    )
    if (READING.status !== 'report' || !READING.report.ok) throw new Error('unreachable')
    readToolReport.mockResolvedValue({
      status: 'recorded',
      report: READING.report,
      recordedAt: '2026-12-01T10:02:00.000Z',
      earlierVersion: null,
      newerVersion: null
    })
    fireEvent.click(screen.getByTestId('read-as-tool-report'))
    await waitFor(() => expect(record.mock.calls).toEqual([['case1', 'report-a']]))
    await waitFor(() => expect(screen.queryByTestId('read-as-tool-report')).toBeNull())
    expect(screen.queryByTestId('tool-report-recording-failure')).toBeNull()
    await openTab()
    expect(text(await screen.findByTestId('tool-report-anchored'))).toBe('anchored')
  })

  it('says beside the button why nothing was recorded, and not on another row', async () => {
    recordWith({ status: 'unrecorded', reason: 'operator_name_required' })
    vi.mocked(window.birdbrain.exhibits.inventory).mockResolvedValue({
      caseId: 'case1',
      rows: [...INVENTORY, REPORT, { ...REPORT, id: 'report-b', name: 'sherlock-2.csv' }]
    })
    renderExplorer()
    await openRow('report-a')
    await screen.findByRole('tab', { name: 'Tool report' })
    openProperties()
    fireEvent.click(await screen.findByTestId('read-as-tool-report'))
    expect(text(await screen.findByTestId('tool-report-recording-failure'))).toBe(
      'Set an Operator name in Settings. Nothing was recorded.'
    )
    expect((await screen.findByTestId('read-as-tool-report')).textContent).toBe(
      'Read as tool report'
    )
    await openRow('report-b')
    await screen.findByRole('tab', { name: 'Tool report' })
    openProperties()
    await screen.findByTestId('read-as-tool-report')
    expect(screen.queryByTestId('tool-report-recording-failure')).toBeNull()
  })

  it('marks a committed record whose address already waits in the queue', async () => {
    const waiting: BackgroundJobView = {
      jobId: 'j1',
      batchId: 'b1',
      caseId: 'case1',
      url: CODE,
      state: 'queued',
      attempts: 0,
      queuedAt: '2026-12-28T09:00:00.000Z'
    }
    Object.assign(window.birdbrain.recapture, { listJobs: vi.fn(async () => [waiting]) })
    renderExplorer()
    await openRow('report-a')
    await openTab()

    expect(text(await screen.findByTestId('tool-report-queued-0'))).toBe('Queued')
    expect(screen.queryByRole('checkbox', { name: 'Select ExampleCode' })).toBeNull()
  })

  it('sends a Capture from a committed record, and keeps the answer off another report', async () => {
    const reason = 'Points at a loopback address'
    const enqueue = vi.fn<(params: { urls: string[] }) => Promise<EnqueueResult>>(async () => ({
      batchId: 'b1',
      accepted: 0,
      jobIds: [],
      rejected: [{ url: CODE, reason }]
    }))
    Object.assign(window.birdbrain.recapture, { enqueue })
    Object.assign(window.birdbrain.egress, quietVpnWarning())
    vi.mocked(window.birdbrain.exhibits.inventory).mockResolvedValue({
      caseId: 'case1',
      rows: [...INVENTORY, REPORT, { ...REPORT, id: 'report-b', name: 'sherlock-2.csv' }]
    })
    renderExplorer()
    await openRow('report-a')
    await openTab()
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select ExampleCode' }))
    fireEvent.click(screen.getByTestId('tool-report-capture'))

    expect(text(await screen.findByTestId('tool-report-rejections'))).toBe(`${CODE}: ${reason}`)
    expect(enqueue.mock.calls.map(([{ urls }]) => urls)).toEqual([[CODE]])

    await openRow('report-b')
    await openTab()
    expect(await screen.findByTestId('tool-report-list')).toBeTruthy()
    expect(readToolReport).toHaveBeenLastCalledWith('case1', 'report-b')
    expect(screen.queryByTestId('tool-report-sent')).toBeNull()
  })

  it('reads no committed PDF and no Capture', async () => {
    renderExplorer()
    await openRow('file-a')
    await waitFor(() => expect(tabNames()).toContain('PDF'))
    await openRow('cap-a')
    await waitFor(() => expect(tabNames()).not.toContain('PDF'))
    expect(tabNames()).not.toContain('Tool report')
    expect(readToolReport).not.toHaveBeenCalled()
  })

  it('says in Properties that a file no adapter recognized was not read, with no tab', async () => {
    readToolReport.mockResolvedValue({
      status: 'report',
      report: { ok: false, refusal: { kind: 'unknown-format', message: 'main says' } },
      recording: 'other-member'
    })
    renderExplorer()
    await openRow('report-a')
    expect(text((await (await properties()).findByText('Tool report')).nextSibling)).toBe(
      'Not read as a tool report. ' +
        "Birdbrain reads Maigret's NDJSON report and Sherlock's CSV report."
    )
    expect(screen.queryByTestId('read-as-tool-report')).toBeNull()
    expect(tabNames()).not.toContain('Tool report')
  })

  it('says in Properties that the Manifest does not confirm a file, with no tab', async () => {
    readToolReport.mockResolvedValue({ status: 'refused', reason: 'unverified' })
    renderExplorer()
    await openRow('report-a')
    expect(text((await (await properties()).findByText('Tool report')).nextSibling)).toBe(
      'Not read as a tool report. The Manifest does not confirm this file.'
    )
    expect(tabNames()).not.toContain('Tool report')
  })

  it('takes the list away when a Verify finds the file changed', async () => {
    Object.assign(window.birdbrain.exhibits, {
      verify: vi.fn(async () => ({
        exhibitId: 'report-a',
        caseId: 'case1',
        kind: 'attachment',
        status: 'tampered'
      }))
    })
    renderExplorer()
    await openRow('report-a')
    await openTab()
    expect(await screen.findByTestId('tool-report-list')).toBeTruthy()

    readToolReport.mockResolvedValue({ status: 'refused', reason: 'changed' })
    fireEvent.click(screen.getByTestId('row-verify'))
    expect(text(await screen.findByTestId('tool-report-refused'))).toBe(
      'Not read as a tool report. The stored file does not match its recorded hash. ' +
        'No records are shown.'
    )
    expect(screen.queryByTestId('tool-report-list')).toBeNull()
    expect(readToolReport).toHaveBeenCalledTimes(2)
  })
})

// From a Mention of the file in a note (#1192).
describe('a file asked for from a Mention', () => {
  const PIER: InventoryExhibitRow = { ...LEDGER_PDF, id: 'file-b', kind: 'image', name: 'pier.jpg' }

  function seedFiles() {
    const inventory = vi.fn(async () => ({
      caseId: 'case1',
      rows: [...INVENTORY, LEDGER_PDF, PIER]
    }))
    Object.assign(window.birdbrain.exhibits, {
      inventory,
      readImage: vi.fn(() => new Promise(() => {}))
    })
    return inventory
  }

  const rowIds = () =>
    within(screen.getByTestId('artifact-table'))
      .getAllByTestId(/^artifact-row-/)
      .map((row) => row.getAttribute('data-testid'))
  const selected = (id: string) =>
    screen.getByTestId(`artifact-row-${id}`).getAttribute('aria-selected')

  it('selects the file on arrival, and once', async () => {
    seedFiles()
    useAppStore.getState().openFileExhibit('file-a')
    renderExplorer()
    expect(await screen.findByTestId('artifact-row-file-a')).toBeTruthy()
    await waitFor(() => expect(selected('file-a')).toBe('true'))
    expect(useAppStore.getState().fileRequest).toBeNull()

    cleanup()
    renderExplorer()
    expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
    expect(selected('file-a')).toBe('false')
  })

  it('selects it whatever the screen showed, and opens no annotation editor on an image', async () => {
    seedFiles()
    renderExplorer()
    const rail = await tree()
    fireEvent.click(
      rail.getByTestId('data-tree-node-staging').querySelector('button:last-of-type')!
    )
    fireEvent.change(screen.getByLabelText(/^Search files/), { target: { value: 'report' } })
    expect(rowIds()).toEqual(['artifact-row-staged-1'])

    act(() => useAppStore.getState().openFileExhibit('file-b'))
    await waitFor(() => expect(rowIds()).toEqual(['artifact-row-file-b']))
    expect(selected('file-b')).toBe('true')
    expect(screen.queryByTestId('image-pins')).toBeNull()
    expect(screen.getByTestId('artifact-tabs')).toBeTruthy()
  })

  it('closes the annotation editor when the image open in it is asked for as a file', async () => {
    seedFiles()
    useAppStore.getState().openImageExhibit('file-b')
    renderExplorer()
    await waitFor(() => expect(useAppStore.getState().imageRequest).toBeNull())
    expect(screen.queryByTestId('artifact-tabs')).toBeNull()

    act(() => useAppStore.getState().openFileExhibit('file-b'))
    expect(await screen.findByTestId('artifact-tabs')).toBeTruthy()
    expect(selected('file-b')).toBe('true')
  })

  it('drops a request for a file this Case does not hold', async () => {
    seedFiles()
    useAppStore.getState().openFileExhibit('gone')
    renderExplorer()
    expect(await screen.findByTestId('artifact-row-file-a')).toBeTruthy()
    await waitFor(() => expect(useAppStore.getState().fileRequest).toBeNull())
    expect(rowIds()).toContain('artifact-row-cap-a')
  })

  it('waits for a read in progress before it drops a request', async () => {
    const inventory = seedFiles()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    // What an earlier visit read, before the file was committed.
    client.setQueryData(
      queryKeys.exhibitInventory('case1'),
      { caseId: 'case1', rows: INVENTORY },
      { updatedAt: 1 }
    )
    let answer = () => {}
    inventory.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ caseId: 'case1', rows: [...INVENTORY, LEDGER_PDF] })
        })
    )
    useAppStore.getState().openFileExhibit('file-a')
    renderExplorer(client)
    expect(await screen.findByTestId('artifact-row-cap-a')).toBeTruthy()
    expect(useAppStore.getState().fileRequest).toBe('file-a')

    await act(async () => answer())
    await waitFor(() => expect(rowIds()).toEqual(['artifact-row-file-a']))
    expect(useAppStore.getState().fileRequest).toBeNull()
  })
})
