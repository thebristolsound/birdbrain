// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import type { CaseManifestSnapshot } from '@shared/manifestSnapshot'

const navigate = vi.hoisted(() => vi.fn())
vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: 'case1' }),
  useNavigate: () => navigate
}))
const notifySuccess = vi.hoisted(() => vi.fn())
const notifyWarn = vi.hoisted(() => vi.fn())
const notifyError = vi.hoisted(() => vi.fn())
vi.mock('@renderer/lib/notify', () => ({
  notify: { success: notifySuccess, error: notifyError, warn: notifyWarn, info: vi.fn() }
}))

import { DataExplorer } from '@renderer/components/dashboard/cases/DataExplorer'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge } from '../renderer/fakeBridge'
import { CAPTURE_A, CAPTURES, HASH_A, HASH_STAGED, INVENTORY } from '../renderer/dataFixtures'

const SNAPSHOT: CaseManifestSnapshot = {
  caseId: 'case1',
  entries: [
    {
      index: 0,
      parsed: true,
      entry: {
        type: 'capture',
        captureId: 'cap-a',
        caseId: 'case1',
        url: 'https://example.com/page',
        timestamp: '2026-09-01T10:00:00.000Z',
        contentHash: HASH_A,
        sizeBytes: 2048,
        operatorId: 'op',
        operatorName: 'Op',
        toolVersion: '1.0.0',
        index: 0,
        prevHash: '',
        schemaVersion: 2,
        entryHash: 'e'.repeat(64)
      }
    }
  ],
  chain: { valid: true },
  signers: [],
  head: { index: 0, entryHash: 'e'.repeat(64) },
  citationRule: { prefixed: false, localMemberCode: null }
}

let verify: ReturnType<typeof vi.fn>
let saveCopy: ReturnType<typeof vi.fn>
let showItemInFolder: ReturnType<typeof vi.fn>
let upload: ReturnType<typeof vi.fn>
let commit: ReturnType<typeof vi.fn>
let discard: ReturnType<typeof vi.fn>
let writeText: ReturnType<typeof vi.fn>
let snapshot: ReturnType<typeof vi.fn>
let selectorsList: ReturnType<typeof vi.fn>
let matchCounts: ReturnType<typeof vi.fn>
let matchingCaptures: ReturnType<typeof vi.fn>

function renderExplorer() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  return render(<DataExplorer />, { wrapper: Wrapper })
}

async function tree() {
  return within(await screen.findByRole('tree', { name: 'Case data' }))
}

async function select(key: string) {
  fireEvent.click(
    (await tree()).getByTestId(`data-tree-node-${key}`).querySelector('button:last-of-type')!
  )
}

/** The screen on its Files list; it opens on the Summary. */
async function openFiles() {
  renderExplorer()
  await select('data-sources')
}

/** The thumbnail of `cap-a` in the table, under its own node. */
async function thumbnailRow() {
  fireEvent.click((await tree()).getByLabelText('Expand Captures'), { shiftKey: true })
  await select('derived:thumb-a')
  return screen.findByTestId('artifact-row-thumb-a')
}

async function openMenu(element: HTMLElement) {
  fireEvent.contextMenu(element)
  return screen.findByRole('menu')
}

// A right-click that mounts nothing. Radix opens its menu synchronously on
// the event, so a tick later is a settled answer, not a race.
async function expectNoMenu(element: HTMLElement) {
  fireEvent.contextMenu(element)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(screen.queryByRole('menu')).toBeNull()
}

function item(menu: HTMLElement, id: string) {
  return within(menu).getByTestId(`context-menu-item-${id}`)
}

beforeEach(() => {
  verify = vi.fn(async (_caseId: string, exhibitId: string) => ({
    exhibitId,
    caseId: 'case1',
    kind: 'capture',
    status: 'verified'
  }))
  saveCopy = vi.fn(async () => null)
  showItemInFolder = vi.fn(async () => undefined)
  upload = vi.fn(async () => [])
  commit = vi.fn(async (_caseId: string, ids: string[]) => ({
    outcomes: ids.map((stagingId) => ({
      stagingId,
      status: 'committed',
      exhibitId: 'ex-new',
      exhibitNumber: 3
    }))
  }))
  discard = vi.fn(async (_caseId: string, ids: string[]) => ({ discarded: ids }))
  writeText = vi.fn(async () => undefined)
  snapshot = vi.fn(async () => SNAPSHOT)
  selectorsList = vi.fn(async () => [])
  matchCounts = vi.fn(async () => ({}))
  matchingCaptures = vi.fn(async () => [])
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  fakeBridge({
    exhibits: {
      inventory: vi.fn(async () => ({ caseId: 'case1', rows: INVENTORY })),
      verify,
      saveCopy
    },
    shell: { showItemInFolder },
    captures: { list: vi.fn(async () => CAPTURES), getContent: vi.fn(async () => null) },
    selectors: { list: selectorsList, matchCounts, matchingCaptures },
    manifest: { snapshot },
    extractedData: { count: vi.fn(async () => 0) },
    staging: { upload, commit, discard }
  })
  useAppStore.getState().setSelectedCaptureId(null)
  useAppStore.setState({ exhibitChecks: {} })
})

afterEach(() => {
  cleanup()
  navigate.mockReset()
  notifySuccess.mockReset()
  notifyWarn.mockReset()
  notifyError.mockReset()
})

describe('Data screen context menus (#1151)', () => {
  it('exhibit row: names the row, copies the hash and path unchanged, verifies, and opens the Capture', async () => {
    await openFiles()
    const menu = await openMenu(await screen.findByTestId('artifact-row-cap-a'))
    expect(menu.getAttribute('aria-label')).toBe('Actions for Example page')
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((el) => el.textContent)
    ).toEqual([
      'Open in CapturesEnter',
      'Copy SHA-256',
      'Copy stored path',
      'Save a copy…',
      'Verify',
      'Customize this menu…'
    ])

    fireEvent.click(item(menu, 'exhibit-copy-hash'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(HASH_A))

    const again = await openMenu(await screen.findByTestId('artifact-row-cap-a'))
    fireEvent.click(item(again, 'exhibit-copy-path'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('case1/cap-a.mhtml'))

    const third = await openMenu(await screen.findByTestId('artifact-row-cap-a'))
    fireEvent.click(item(third, 'exhibit-verify'))
    await waitFor(() => expect(verify).toHaveBeenCalledWith('case1', 'cap-a'))

    const fourth = await openMenu(await screen.findByTestId('artifact-row-cap-a'))
    fireEvent.click(item(fourth, 'exhibit-open'))
    expect(useAppStore.getState().selectedCaptureId).toBe('cap-a')
    expect(navigate).toHaveBeenCalledWith({
      to: '/cases/$caseId/captures',
      params: { caseId: 'case1' }
    })
  })

  // The Details tab's Copy beside SHA-256 checks the stored value as the
  // row's right-click Copy SHA-256 does (#2117).
  it.each([
    ['valid', HASH_A, 'Copied SHA-256', null],
    ['malformed', 'not-a-digest', null, 'Copied the stored SHA-256, but it is not a valid SHA-256'],
    ['empty', '', null, 'Nothing was copied: the stored SHA-256 is empty']
  ])('Details Copy SHA-256 on a %s stored hash', async (_case, contentHash, success, warning) => {
    const rows = INVENTORY.map((row) => (row.id === CAPTURE_A.id ? { ...row, contentHash } : row))
    window.birdbrain.exhibits.inventory = vi.fn(async () => ({
      caseId: 'case1',
      rows
    })) as typeof window.birdbrain.exhibits.inventory
    await openFiles()
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'))
    fireEvent.click(await screen.findByRole('tab', { name: 'Details' }))
    fireEvent.click(screen.getByTestId('copy-sha-256'))

    if (warning === null) {
      await waitFor(() => expect(notifySuccess).toHaveBeenCalledWith(success))
      expect(notifyWarn).not.toHaveBeenCalled()
    } else {
      await waitFor(() => expect(notifyWarn).toHaveBeenCalledExactlyOnceWith(warning))
      expect(notifySuccess).not.toHaveBeenCalled()
    }
    if (contentHash === '') expect(writeText).not.toHaveBeenCalled()
    else expect(writeText).toHaveBeenCalledExactlyOnceWith(contentHash)
  })

  it('staged row menu: an empty stored hash copies nothing and says so', async () => {
    const rows = INVENTORY.map((row) =>
      row.rowType === 'staged' ? { ...row, contentHash: '' } : row
    )
    window.birdbrain.exhibits.inventory = vi.fn(async () => ({
      caseId: 'case1',
      rows
    })) as typeof window.birdbrain.exhibits.inventory
    renderExplorer()
    await select('staging')
    const menu = await openMenu(await screen.findByTestId('artifact-row-staged-1'))
    fireEvent.click(item(menu, 'staged-copy-hash'))

    await waitFor(() =>
      expect(notifyWarn).toHaveBeenCalledExactlyOnceWith(
        'Nothing was copied: the stored SHA-256 of an uncommitted file is empty'
      )
    )
    expect(writeText).not.toHaveBeenCalled()
  })

  it('derived row: opens and verifies the parent Capture', async () => {
    renderExplorer()
    const menu = await openMenu(await thumbnailRow())
    expect(menu.getAttribute('aria-label')).toBe('Actions for Thumbnail')
    expect(item(menu, 'exhibit-open').textContent).toContain('Open its Capture')
    expect(item(menu, 'exhibit-verify').textContent).toBe('Verify its Exhibit')
    fireEvent.click(item(menu, 'exhibit-verify'))
    await waitFor(() => expect(verify).toHaveBeenCalledWith('case1', 'cap-a'))
  })

  it('inline routes: Enter opens the Capture, the details verify and copy', async () => {
    await openFiles()
    const row = await screen.findByTestId('artifact-row-cap-a')
    fireEvent.keyDown(row, { key: 'Enter' })
    expect(navigate).toHaveBeenCalledTimes(1)

    // Enter on an inline button is that button's activation, not an open: the
    // row handler neither cancels it nor opens anything.
    await select('staging')
    const commitButton = await screen.findByTestId('staging-commit-staged-1')
    expect(fireEvent.keyDown(commitButton, { key: 'Enter' })).toBe(true)
    expect(navigate).toHaveBeenCalledTimes(1)
    await select('data-sources')
    fireEvent.click(await screen.findByTestId('artifact-row-cap-a'))

    fireEvent.click(await screen.findByTestId('row-verify'))
    await waitFor(() => expect(verify).toHaveBeenCalledWith('case1', 'cap-a'))

    fireEvent.click(screen.getByRole('tab', { name: 'Details' }))
    fireEvent.click(screen.getByTestId('copy-sha-256'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(HASH_A))
    fireEvent.click(screen.getByTestId('copy-stored-path'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('case1/cap-a.mhtml'))
    // A path is not a digest: its copy takes no shape check (#2117).
    await waitFor(() => expect(notifySuccess).toHaveBeenCalledWith('Copied stored path'))
    expect(notifyWarn).not.toHaveBeenCalled()

    // The pane header verifies every Exhibit the table lists.
    fireEvent.click(screen.getByTestId('node-verify'))
    await waitFor(() => expect(verify).toHaveBeenCalledWith('case1', 'cap-legacy'))
  })

  it('tree node: expands and collapses all under it, and verifies the subtree', async () => {
    renderExplorer()
    const rail = await tree()
    const menu = await openMenu(rail.getByTestId('data-tree-node-kind:capture'))
    expect(menu.getAttribute('aria-label')).toBe('Actions for Captures')

    fireEvent.click(item(menu, 'node-expand-below'))
    expect(rail.getByTestId('data-tree-node-exhibit:cap-a')).toBeTruthy()
    expect(rail.getByTestId('data-tree-node-derived:thumb-a')).toBeTruthy()

    const second = await openMenu(rail.getByTestId('data-tree-node-kind:capture'))
    fireEvent.click(item(second, 'node-collapse-below'))
    expect(rail.queryByTestId('data-tree-node-exhibit:cap-a')).toBeNull()

    const third = await openMenu(rail.getByTestId('data-tree-node-kind:capture'))
    fireEvent.click(item(third, 'node-verify'))
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(2))
    expect(verify.mock.calls.map((c) => c[1])).toEqual(['cap-a', 'cap-legacy'])

    // Shift+click on a twist is the inline route for Expand all.
    fireEvent.click(rail.getByLabelText('Expand Captures'), { shiftKey: true })
    expect(rail.getByTestId('data-tree-node-derived:thumb-a')).toBeTruthy()
  })

  it('node Verify covers only the Exhibits a search leaves under the node', async () => {
    renderExplorer()
    const rail = await tree()
    fireEvent.change(screen.getByTestId('data-search'), { target: { value: 'Exhibit 2' } })
    await waitFor(() => expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull())

    const menu = await openMenu(rail.getByTestId('data-tree-node-kind:capture'))
    fireEvent.click(item(menu, 'node-verify'))
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(1))
    expect(verify.mock.calls.map((c) => c[1])).toEqual(['cap-legacy'])
  })

  it('drops node Verify while a search leaves no Exhibit under the node', async () => {
    renderExplorer()
    const rail = await tree()
    fireEvent.change(screen.getByTestId('data-search'), { target: { value: 'no-such-row' } })
    await waitFor(() => expect(screen.queryByTestId('artifact-row-cap-a')).toBeNull())

    const menu = await openMenu(rail.getByTestId('data-tree-node-kind:capture'))
    expect(within(menu).queryByText(/^Verify/)).toBeNull()
    expect(item(menu, 'node-expand-below')).toBeTruthy()
    fireEvent.keyDown(menu, { key: 'Escape' })
    // Problems has no subtree, so nothing is left to offer.
    await expectNoMenu(rail.getByTestId('data-tree-node-integrity-exceptions'))
  })

  it('node Verify on Problems covers the Exhibits it lists now', async () => {
    renderExplorer()
    const rail = await tree()
    const first = await openMenu(rail.getByTestId('data-tree-node-integrity-exceptions'))
    expect(item(first, 'node-verify').textContent).toBe('Verify 2 Exhibits')
    fireEvent.click(item(first, 'node-verify'))
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(2))
    // cap-a comes back clean. cap-legacy has no file on disk, whatever a check said of it.
    await waitFor(() =>
      expect(rail.getByTestId('data-tree-count-integrity-exceptions').textContent).toBe('1')
    )
    const second = await openMenu(rail.getByTestId('data-tree-node-integrity-exceptions'))
    expect(item(second, 'node-verify').textContent).toBe('Verify 1 Exhibit')
  })

  it('mounts no menu on a node with no Exhibits to verify and nothing under it', async () => {
    renderExplorer()
    const rail = await tree()
    for (const key of ['summary', 'staging', 'manifest-ledger', 'unreviewed']) {
      await expectNoMenu(rail.getByTestId(`data-tree-node-${key}`))
    }
    // A made file's node is a leaf and its row is not an Exhibit; the row's
    // own menu in the table verifies the Exhibit instead.
    fireEvent.click(rail.getByLabelText('Expand Captures'), { shiftKey: true })
    await expectNoMenu(rail.getByTestId('data-tree-node-derived:thumb-a'))
    expect(verify).not.toHaveBeenCalled()
  })

  it('a leaf with Exhibits offers Show and Verify, without the subtree items', async () => {
    renderExplorer()
    const rail = await tree()
    fireEvent.click(rail.getByLabelText('Expand By file type'))
    const menu = await openMenu(rail.getByTestId('data-tree-node-file-type:MHTML'))
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((el) => el.textContent)
    ).toEqual(['ShowEnter', 'Verify 1 Exhibit', 'Customize this menu…'])
    fireEvent.click(item(menu, 'node-show-only'))
    expect(screen.getByTestId('data-node-title').textContent).toBe('MHTML')
  })

  it('node Verify on a Selector node: the pane header covers exactly the matched rows', async () => {
    selectorsList.mockResolvedValue([
      { id: 's1', caseId: 'case1', pattern: 'proton', isRegex: false, enabled: true }
    ])
    matchCounts.mockResolvedValue({ s1: 1 })
    matchingCaptures.mockResolvedValue(['cap-legacy'])
    renderExplorer()
    const rail = await tree()
    await waitFor(() => expect(rail.getByLabelText('Expand Selector matches')).toBeTruthy())
    fireEvent.click(rail.getByLabelText('Expand Selector matches'))
    await select('keyword:s1')
    expect(await screen.findByTestId('artifact-row-cap-legacy')).toBeTruthy()

    // The header reads the same session context as the table and the menu,
    // so the Selector's hits are what it verifies — not nothing, not everything.
    fireEvent.click(await screen.findByTestId('node-verify'))
    await waitFor(() => expect(verify).toHaveBeenCalledTimes(1))
    expect(verify.mock.calls[0][1]).toBe('cap-legacy')

    const menu = await openMenu(rail.getByTestId('data-tree-node-keyword:s1'))
    expect(item(menu, 'node-verify').getAttribute('data-disabled')).toBeNull()
  })

  it('staged row: commits, confirms a discard, and says whose hash it copied', async () => {
    renderExplorer()
    await select('staging')
    const row = await screen.findByTestId('artifact-row-staged-1')

    const menu = await openMenu(row)
    expect(menu.getAttribute('aria-label')).toBe('Actions for report.pdf')
    fireEvent.click(item(menu, 'staged-copy-hash'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(HASH_STAGED))
    expect(notifySuccess).toHaveBeenCalledWith('Copied SHA-256 of an uncommitted file')

    const second = await openMenu(await screen.findByTestId('artifact-row-staged-1'))
    fireEvent.click(item(second, 'staged-discard'))
    const dialog = await screen.findByTestId('discard-staged-dialog')
    expect(within(dialog).getByRole('heading').textContent).toBe('Discard report.pdf?')
    expect(dialog.textContent).toContain(
      'The Manifest will have no record that it was added. You cannot undo this.'
    )
    expect(dialog.textContent).not.toContain('Staging Pool')
    expect(discard).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByTestId('discard-staged-cancel'))
    await waitFor(() => expect(screen.queryByTestId('discard-staged-dialog')).toBeNull())

    fireEvent.click(screen.getByTestId('staging-discard-staged-1'))
    fireEvent.click(
      within(await screen.findByTestId('discard-staged-dialog')).getByTestId(
        'discard-staged-confirm'
      )
    )
    await waitFor(() => expect(discard).toHaveBeenCalledWith('case1', ['staged-1']))

    const third = await openMenu(await screen.findByTestId('artifact-row-staged-1'))
    fireEvent.click(item(third, 'staged-commit'))
    await waitFor(() => expect(commit).toHaveBeenCalledWith('case1', ['staged-1']))

    fireEvent.click(screen.getByTestId('staging-commit-staged-1'))
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(2))

    fireEvent.click(screen.getByTestId('staging-upload'))
    await waitFor(() => expect(upload).toHaveBeenCalledWith('case1'))
  })

  it('ledger entry: no menu; the row click shows its target and the cells copy on click', async () => {
    renderExplorer()
    await select('manifest-ledger')
    fireEvent.click(await screen.findByTestId('ledger-technical'))
    const row = await screen.findByTestId('ledger-row-0')
    // Everything the entry can do is on the row itself, so a menu would only
    // repeat it.
    await expectNoMenu(row)
    fireEvent.click(within(row).getByTitle(/Click to copy/))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('e'.repeat(64)))

    fireEvent.click(await screen.findByTestId('ledger-row-0'))
    expect(screen.getByTestId('data-node-title').textContent).toBe('Example page')
    expect((await screen.findByTestId('artifact-row-cap-a')).getAttribute('aria-selected')).toBe(
      'true'
    )
  })

  it('ledger row: Enter on a hash cell is that cell’s copy, Enter on the row shows its target', async () => {
    renderExplorer()
    await select('manifest-ledger')
    fireEvent.click(await screen.findByTestId('ledger-technical'))
    const row = await screen.findByTestId('ledger-row-0')
    const cell = within(row).getByTitle(/Click to copy/)
    // Not cancelled, so the button's own activation (its click) is what runs;
    // the row does not read it as a Show target.
    expect(fireEvent.keyDown(cell, { key: 'Enter' })).toBe(true)
    expect(screen.getByTestId('data-node-title').textContent).toBe('Manifest')
    fireEvent.click(cell)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('e'.repeat(64)))
    expect(screen.getByTestId('data-node-title').textContent).toBe('Manifest')

    fireEvent.keyDown(row, { key: 'Enter' })
    expect(screen.getByTestId('data-node-title').textContent).toBe('Example page')
  })

  // A tampered manifest line can parse with any entry hash (#2117).
  it('ledger row: a malformed entry hash is copied as stored and not announced as a digest', async () => {
    const [first] = SNAPSHOT.entries
    if (!first.parsed) throw new Error('the fixture entry is parsed')
    snapshot.mockResolvedValue({
      ...SNAPSHOT,
      entries: [{ ...first, entry: { ...first.entry, entryHash: 'not-a-digest' } }]
    })
    renderExplorer()
    await select('manifest-ledger')
    fireEvent.click(await screen.findByTestId('ledger-technical'))
    const row = await screen.findByTestId('ledger-row-0')
    fireEvent.click(within(row).getByTitle(/Click to copy/))

    await waitFor(() =>
      expect(notifyWarn).toHaveBeenCalledExactlyOnceWith(
        'Copied the stored entry hash, but it is not a valid SHA-256'
      )
    )
    expect(writeText).toHaveBeenCalledExactlyOnceWith('not-a-digest')
    expect(notifySuccess).not.toHaveBeenCalled()
  })

  it('ledger row: an unreadable line shows no hash and copies none; only a readable first entry is called the first', async () => {
    snapshot.mockResolvedValue({
      ...SNAPSHOT,
      entries: [...SNAPSHOT.entries, { index: 1, parsed: false, reason: 'bad json' }]
    })
    renderExplorer()
    await select('manifest-ledger')
    const cells = (id: string) =>
      Array.from(screen.getByTestId(id).children).map((el) => el.textContent)
    fireEvent.click(await screen.findByTestId('ledger-technical'))
    expect(cells('ledger-row-0').slice(5)).toEqual([`${'e'.repeat(14)}…`, 'First entry'])
    expect(cells('ledger-row-1').slice(2)).toEqual([
      'Unreadable entry',
      'Unknown',
      'bad json',
      '',
      ''
    ])
    expect(within(screen.getByTestId('ledger-row-1')).queryByTitle(/Click to copy/)).toBeNull()
    expect(writeText).not.toHaveBeenCalled()
  })

  // #1194: the stored original is never revealed; a copy the Operator saved is.
  describe('Save a copy', () => {
    const fromMenu = async (id: string) =>
      item(await openMenu(await screen.findByTestId(`artifact-row-${id}`)), 'exhibit-save-copy')
    const fromDetails = async (id: string) => {
      fireEvent.click(await screen.findByTestId(`artifact-row-${id}`))
      fireEvent.click(await screen.findByRole('tab', { name: /Details/ }))
      return screen.findByTestId('save-copy')
    }
    const ROUTES = [
      ['the menu', fromMenu],
      ['the Details tab', fromDetails]
    ] as const

    it.each(ROUTES)('from %s: names the row, and the notice shows the copy', async (_, route) => {
      saveCopy.mockResolvedValue('/out/page.mhtml')
      await openFiles()
      fireEvent.click(await route('cap-a'))

      await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
      expect(saveCopy).toHaveBeenCalledExactlyOnceWith('case1', 'cap-a')
      const [title, { description, action }] = notifySuccess.mock.calls[0]
      expect([title, description, action.label]).toEqual([
        'Copy saved',
        '/out/page.mhtml',
        'Show in folder'
      ])
      action.onClick()
      expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith('/out/page.mhtml')
    })

    it('says nothing when the dialog was canceled', async () => {
      await openFiles()
      fireEvent.click(await fromMenu('cap-a'))
      await waitFor(() => expect(saveCopy).toHaveBeenCalledOnce())
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(notifySuccess).not.toHaveBeenCalled()
      expect(notifyError).not.toHaveBeenCalled()
    })

    it.each([
      [
        { message: 'report.pdf was not saved. Run Verify on it.', code: 'EXHIBIT_COPY_REFUSED' },
        'report.pdf was not saved. Run Verify on it.'
      ],
      [new Error('ENOSPC: no space left'), "Couldn't save a copy. ENOSPC: no space left"]
    ])('says why a copy was not saved', async (failure, notice) => {
      saveCopy.mockRejectedValue(failure)
      await openFiles()
      fireEvent.click(await fromMenu('cap-a'))
      await waitFor(() => expect(notifyError).toHaveBeenCalledOnce())
      expect(notifyError.mock.calls[0][0]).toBe(notice)
      expect(notifySuccess).not.toHaveBeenCalled()
    })

    const withoutPath = () => {
      window.birdbrain.exhibits.inventory = vi.fn(async () => ({
        caseId: 'case1',
        rows: INVENTORY.map((row) => (row.id === 'cap-a' ? { ...row, path: null } : row))
      })) as typeof window.birdbrain.exhibits.inventory
    }

    it('is off in the menu of a row with no stored file, and absent from its details', async () => {
      withoutPath()
      await openFiles()
      const control = await fromMenu('cap-a')
      expect(control.matches('[data-disabled]')).toBe(true)
      fireEvent.click(control)
      expect(saveCopy).not.toHaveBeenCalled()

      fireEvent.click(screen.getByTestId('artifact-row-cap-a'))
      expect(await screen.findByTestId('properties-tab')).toBeTruthy()
      expect(screen.queryByTestId('save-copy')).toBeNull()
    })

    it('is off in the menu of a made file, and absent from its details', async () => {
      renderExplorer()
      const row = await thumbnailRow()
      const control = item(await openMenu(row), 'exhibit-save-copy')
      expect(control.matches('[data-disabled]')).toBe(true)
      fireEvent.click(control)
      expect(saveCopy).not.toHaveBeenCalled()

      fireEvent.click(row)
      expect(await screen.findByTestId('properties-tab')).toBeTruthy()
      expect(screen.queryByTestId('save-copy')).toBeNull()
    })

    it('is not offered on a pooled file, which is not evidence yet', async () => {
      renderExplorer()
      await select('staging')
      const row = await screen.findByTestId('artifact-row-staged-1')
      const menu = await openMenu(row)
      expect(within(menu).queryByText(/save a copy/i)).toBeNull()
      fireEvent.keyDown(menu, { key: 'Escape' })
      fireEvent.click(row)
      fireEvent.click(await screen.findByRole('tab', { name: /Details/ }))
      await screen.findByTestId('properties-tab')
      expect(screen.queryByTestId('save-copy')).toBeNull()
    })
  })

  it('never offers a reveal-in-folder route', async () => {
    await openFiles()
    for (const row of [() => screen.findByTestId('artifact-row-cap-a'), thumbnailRow]) {
      const menu = await openMenu(await row())
      expect(within(menu).queryByText(/reveal|folder|absolute/i)).toBeNull()
      fireEvent.keyDown(menu, { key: 'Escape' })
    }
  })
})
