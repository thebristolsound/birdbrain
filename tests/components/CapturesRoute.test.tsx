// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useSyncExternalStore, type ReactNode } from 'react'
import type { Capture, LaunchedBrowserSummary, WaybackLookupResult } from '@shared/types'
import type { PanelView } from '@renderer/components/launchedBrowser/captureSessionPanelModel'

// Hoisted: the factories run while the route's import graph is still loading,
// which is before a plain top-level const would be initialised.
const notifyError = vi.hoisted(() => vi.fn())
const notifyWarn = vi.hoisted(() => vi.fn())
// The Capture Session view the screen shows as a tab of its right panel, which CaptureSessionDock
// gives it: null with no launched browser, and while the top bar's mark hides the panel.
const hosted = vi.hoisted(() => ({ view: null as unknown, changed: () => {} }))
const route = vi.hoisted(() => ({ caseId: 'case1' }))
// The minimum each resizable column is given, by panel id.
const panelMinSizes = vi.hoisted(() => new Map<string, unknown>())

vi.mock('@renderer/lib/notify', () => ({
  notify: { error: notifyError, warn: notifyWarn, success: vi.fn(), info: vi.fn() }
}))

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ caseId: route.caseId })
}))

vi.mock('@renderer/components/launchedBrowser/CaptureSessionDock', () => ({
  useHostedCaptureSessionPanel: () =>
    useSyncExternalStore(
      (changed) => {
        hosted.changed = changed
        return () => (hosted.changed = () => {})
      },
      () => hosted.view
    ),
  CaptureSessionStripMarks: ({ view }: { view: { kind: string } }) => (
    <span>strip marks: {view.kind}</span>
  )
}))
// The panel has tests of its own. Here it says which form the route's right panel gave it.
vi.mock('@renderer/components/launchedBrowser/CaptureSessionPanel', () => ({
  CaptureSessionPanel: ({ form, tabbed }: { form: string; tabbed?: boolean }) => (
    <div>
      session panel: {form}
      {tabbed ? ', tabbed' : ''}
    </div>
  )
}))

vi.mock('react-resizable-panels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-resizable-panels')>()
  return {
    ...actual,
    Panel: (props: Parameters<typeof actual.Panel>[0]) => {
      panelMinSizes.set(String(props.id), props.minSize)
      return <actual.Panel {...props} />
    }
  }
})

// The route's own handler is what is under test; the capture list, viewer and
// note modal contribute nothing to it and each drag in their own data graph.
// The details panel and rail are each reduced to the one control that invokes
// the handler. Their labels differ because the route can mount both at once —
// the overlay panel renders *in addition to* the rail once forcedPanelOpen
// flips — and a shared label would turn a future default change into a
// "found multiple elements" failure rather than a failure about this handler.
// The list itself contributes nothing here; the batch-delete tests only need
// the callback seam the real list's selection bar invokes.
vi.mock('@renderer/components/captures/CaptureList', () => ({
  CaptureList: ({
    onDeleteSelection,
    onQuoteIntoNote
  }: {
    onDeleteSelection: (ids: string[]) => void
    onQuoteIntoNote: (id: string) => void
  }) => (
    <>
      <button onClick={() => onQuoteIntoNote('cap1')}>list: quote into note</button>
      <button onClick={() => onDeleteSelection(['cap1', 'cap2'])}>list: delete selection</button>
      <button onClick={() => onDeleteSelection(['cap1'])}>list: delete one selected</button>
    </>
  )
}))
vi.mock('@renderer/components/captures/CaptureViewer', () => ({
  CaptureViewer: () => null
}))
vi.mock('@renderer/components/notes/AddNoteModal', () => ({
  AddNoteModal: () => <div>add note modal</div>
}))
vi.mock('@renderer/components/captures/CaptureDetailsPanel', () => ({
  CaptureDetailsPanel: ({
    onOpenExternal,
    onCopyUrl,
    onCopyHash,
    onDuplicate,
    onDelete
  }: {
    onOpenExternal: () => void
    onCopyUrl: () => void
    onCopyHash: () => void
    onDuplicate: () => void
    onDelete: () => void
  }) => (
    <>
      <button onClick={onOpenExternal}>panel: open externally</button>
      <button onClick={onCopyUrl}>panel: copy url</button>
      <button onClick={onCopyHash}>panel: copy hash</button>
      <button onClick={onDuplicate}>panel: duplicate</button>
      <button onClick={onDelete}>panel: delete</button>
    </>
  )
}))
vi.mock('@renderer/components/captures/CaptureDetailsRail', () => ({
  CaptureDetailsRail: ({
    capture,
    onOpenExternal,
    onExpand
  }: {
    capture: Capture
    onOpenExternal: () => void
    onExpand: () => void
  }) => (
    <>
      <span>rail: {capture.title}</span>
      <button onClick={onOpenExternal}>rail: open externally</button>
      <button onClick={onExpand}>rail: expand</button>
    </>
  )
}))

import { CapturesRoute } from '@renderer/routes/cases/$caseId/captures'
import { useLayersStore } from '@renderer/components/captures/annotation/layersStore'
import { queryKeys } from '@renderer/lib/api/keys'
import { useAppStore } from '@renderer/stores/appStore'
import { fakeBridge, quietVpnWarning } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'
import { stubResizeObserver, stubResizeObserverWithWidth } from './resizeObserverStub'
import type { BatchDeleteResult } from '@shared/ipc'

const capture: Capture = {
  id: 'cap1',
  caseId: 'case1',
  url: 'https://example.com/evidence',
  title: 'Example',
  // A real digest rather than a stand-in, and in uppercase hex: the route hands
  // the stored value straight to the clipboard, so any normalisation introduced
  // in that wiring shows up here as well as in useCopyCaptureHash's own tests.
  hash: 'E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855',
  timestamp: '2026-08-01T12:00:00.000Z',
  createdAt: '2026-08-01T12:00:01.000Z',
  format: 'mhtml',
  method: 'extension'
}

const duplicateOf: Capture = {
  ...capture,
  id: 'cap2',
  method: 'duplicate',
  duplicateOfCaptureId: 'cap1'
}

// jsdom's viewport is 1024px wide, under the route's 1124px collapse
// threshold, so the rail is the variant that mounts here.
const OPEN_CONTROL = 'rail: open externally'
// Delete lives only on the full details panel, and at this viewport the rail is
// what mounts — so the overlay panel has to be opened first.
const EXPAND_CONTROL = 'rail: expand'
const DELETE_CONTROL = 'panel: delete'
const COPY_URL_CONTROL = 'panel: copy url'
const COPY_HASH_CONTROL = 'panel: copy hash'
const DUPLICATE_CONTROL = 'panel: duplicate'

let openExternal: ReturnType<typeof vi.fn>
let deleteMany: ReturnType<typeof vi.fn>
let duplicate: ReturnType<typeof vi.fn>
let writeText: ReturnType<typeof vi.fn>
// Held so the assertion can be on identity: the handler must pass the original
// rejection through as `cause`, not a rewrapped stand-in.
let cause: Error

const BATCH_CONTROL = 'list: delete selection'
const BATCH_OF_ONE_CONTROL = 'list: delete one selected'

// The two paragraphs of the delete dialogs, written out here and not read from the route.
const DELETE_ONE_TEXT =
  'This deletes the Capture and its files from this Case and cannot be undone. Database copies ' +
  'and backups saved earlier can still hold its address, title and text. Earlier exports, and ' +
  "other members' copies of a Shared Case, can still hold the Capture itself."
const MANIFEST_ONE_TEXT =
  "If the Capture has a Manifest Entry, its URL, capture time and hashes stay in the Case's " +
  'Manifest permanently and ship in every Evidence Package and Case Archive, and a deletion ' +
  'entry records that you deleted it.'
const DELETE_BATCH_TEXT =
  'This deletes these Captures and their files from this Case and cannot be undone. Database ' +
  'copies and backups saved earlier can still hold their addresses, titles and text. Earlier ' +
  "exports, and other members' copies of a Shared Case, can still hold the Captures themselves."
const MANIFEST_BATCH_TEXT =
  'For each Capture that has a Manifest Entry, its URL, capture time and hashes stay in the ' +
  "Case's Manifest permanently and ship in every Evidence Package and Case Archive, and a " +
  'deletion entry records that you deleted it.'
const SESSION_PANEL = 'session panel: rail, tabbed'
const SESSION_OVERLAY = 'session panel: overlay, tabbed'

const BROWSER: LaunchedBrowserSummary = {
  family: 'chrome',
  label: 'Google Chrome',
  caseId: 'case1',
  version: '149.0.7827.55',
  connection: 'pipe',
  extensionWarnings: [],
  sessionStartedAt: null,
  tabs: [{ targetId: 't1', title: 'Tuesday sailings', url: 'https://ferry.test/routes/tue' }]
}
const OPEN_SESSION: PanelView = { kind: 'open', browser: BROWSER }

function cleanDeleteResult(ids: string[]): BatchDeleteResult {
  return {
    outcomes: ids.map((captureId) => ({ captureId, status: 'deleted' as const })),
    deletedIds: ids,
    failedIds: [],
    manifest: { baseIndex: 4, committedEntries: ids.length }
  }
}

// Renders, opens the batch confirm dialog and presses through it, returning
// the result dialog. Every batch test starts here, so the sequence lives in
// one place.
async function runBatchDelete() {
  renderRoute()
  fireEvent.click(await screen.findByText(BATCH_CONTROL))
  const confirm = await screen.findByTestId('batch-delete-confirm')
  fireEvent.click(within(confirm).getByText('Delete 2 captures'))
  return screen.findByTestId('batch-delete-result')
}

function renderRoute() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
  const result = render(<CapturesRoute />, { wrapper: Wrapper })
  // What CaptureSessionDock gives the screen changes, as when a launched browser opens or closes.
  const showSession = (view: PanelView | null) => {
    hosted.view = view
    act(() => hosted.changed())
  }
  // The address names another Case while the screen stays open, as a birdbrain:// link does.
  const openCase = (caseId: string) => {
    route.caseId = caseId
    result.rerender(<CapturesRoute />)
  }
  return { ...result, client, showSession, openCase }
}

const NARROW_WIDTH = window.innerWidth

// jsdom is 1024px wide, under the 1124px threshold, so the details column is
// forced to its rail. Widening first is the only way to reach the docked panel.
function renderRouteWide() {
  window.innerWidth = 1400
  return renderRoute()
}

beforeEach(() => {
  stubMatchMedia(false)
  stubResizeObserver()
  localStorage.clear()
  cause = new Error('EACCES')
  openExternal = vi.fn(async () => {
    throw cause
  })
  deleteMany = vi.fn(async () => cleanDeleteResult(['cap1', 'cap2']))
  duplicate = vi.fn(async () => ({ status: 'duplicated' as const, capture: duplicateOf }))
  writeText = vi.fn(async () => undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  fakeBridge({
    captures: { list: vi.fn(async () => [capture]), openExternal, deleteMany, duplicate },
    settings: { get: vi.fn(async () => ({ detailsPanelCollapsed: false })) },
    launchedBrowser: { popOutState: vi.fn(async () => false) }
  })
  useAppStore.getState().setSelectedCaptureId(capture.id)
})

afterEach(() => {
  cleanup()
  hosted.view = null
  route.caseId = 'case1'
  panelMinSizes.clear()
  window.innerWidth = NARROW_WIDTH
  notifyError.mockReset()
  notifyWarn.mockReset()
  useAppStore.getState().setSelectedCaptureId(null)
  useAppStore.setState({
    activeViewerTab: 'screenshot',
    viewerTabs: {},
    displayedCaptureIds: null
  })
  useAppStore.getState().clearCaptureSelection()
})

describe('CapturesRoute', () => {
  it("reports a failed shell launch when the capture's URL cannot be opened", async () => {
    renderRoute()

    fireEvent.click(await screen.findByText(OPEN_CONTROL))

    await waitFor(() => expect(notifyError).toHaveBeenCalledOnce())
    expect(openExternal).toHaveBeenCalledWith('https://example.com/evidence')
    const [message, opts] = notifyError.mock.calls[0]
    // Exact match, not a substring: notify keys its toast id off the message so
    // repeats collapse onto one, and a message that grew the URL would stack a
    // separate toast per capture. It would fail here.
    expect(message).toBe("Couldn't open the link in your browser")
    expect(opts.cause).toBe(cause)
  })

  it('says nothing when the capture URL opens successfully', async () => {
    openExternal.mockResolvedValue(undefined)
    renderRoute()

    fireEvent.click(await screen.findByText(OPEN_CONTROL))

    await waitFor(() => expect(openExternal).toHaveBeenCalledOnce())
    expect(notifyError).not.toHaveBeenCalled()
  })

  // #825. Copy URL is one capability reached two ways, and the route is what
  // binds both to the capture the operator is looking at.
  describe('copy URL', () => {
    it("copies the selected capture's URL from the actions menu", async () => {
      renderRouteWide()

      fireEvent.click(await screen.findByText(COPY_URL_CONTROL))

      await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://example.com/evidence'))
    })

    // The accelerator is mounted on the route rather than on the panel
    // precisely so it survives this layout: jsdom is 1024px wide, so the
    // details column is its 40px rail and the menu item is not on screen.
    it('copies it on ctrl+C even with the details panel collapsed to its rail', async () => {
      renderRoute()
      await screen.findByText(OPEN_CONTROL)
      expect(screen.queryByText(COPY_URL_CONTROL)).toBeNull()

      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })
      )

      await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://example.com/evidence'))
    })

    it('copies nothing when no capture is selected', async () => {
      useAppStore.getState().setSelectedCaptureId(null)
      renderRoute()

      document.body.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })
      )

      await waitFor(() => expect(screen.getByText(BATCH_CONTROL)).toBeDefined())
      expect(writeText).not.toHaveBeenCalled()
    })
  })

  // #826. The menu item is the only route to this one, so the wiring from the
  // selected capture through to the clipboard is what these pin.
  describe('copy SHA-256', () => {
    it("copies the selected capture's digest from the actions menu", async () => {
      renderRouteWide()

      fireEvent.click(await screen.findByText(COPY_HASH_CONTROL))

      await waitFor(() => expect(writeText).toHaveBeenCalledWith(capture.hash))
      // Verbatim end to end, not just inside the hook: the fixture is uppercase
      // hex, so a normalising step anywhere in this path would show here.
      expect(writeText.mock.calls[0][0]).toBe(
        'E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855'
      )
    })

    // The route renders the panel from two call sites, and at this viewport the
    // overlay one is what the rail's expand control mounts.
    it('copies it from the overlay panel the rail expands into', async () => {
      renderRoute()

      fireEvent.click(await screen.findByText(EXPAND_CONTROL))
      fireEvent.click(await screen.findByText(COPY_HASH_CONTROL))

      await waitFor(() => expect(writeText).toHaveBeenCalledWith(capture.hash))
    })
  })

  // #827. The route owns the mutation for the same reason it owns the copy-URL
  // accelerator: the panel is rendered from two call sites and is absent
  // whenever the details column is a rail.
  describe('duplicate', () => {
    it('duplicates the selected capture from the actions menu', async () => {
      renderRouteWide()

      fireEvent.click(await screen.findByText(DUPLICATE_CONTROL))

      await waitFor(() => expect(duplicate).toHaveBeenCalledWith('cap1'))
      expect(duplicate).toHaveBeenCalledOnce()
    })

    it('duplicates nothing when no capture is selected', async () => {
      useAppStore.getState().setSelectedCaptureId(null)
      renderRouteWide()

      await waitFor(() => expect(screen.queryByText(DUPLICATE_CONTROL)).toBeNull())
      expect(duplicate).not.toHaveBeenCalled()
    })
  })

  // #582. The old copy said deletion "will permanently remove the capture and its
  // files", which an operator reads as redaction. It is not: the append-only
  // manifest keeps the URL, and every Evidence Package and Case Archive ships it. The
  // disclosure has to be at the point of decision, so assert on the dialog rather than
  // a doc.
  it('discloses that deleting a capture does not redact it from the manifest', async () => {
    renderRoute()

    fireEvent.click(await screen.findByText(EXPAND_CONTROL))
    fireEvent.click(await screen.findByText(DELETE_CONTROL))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Deleting is not redacting.')).toBeDefined()
    expect(dialog.textContent).toContain(DELETE_ONE_TEXT)
    expect(dialog.textContent).toContain(MANIFEST_ONE_TEXT)
  })

  // X47 (#1332): main refuses to sign a `deletion` entry with no operator name.
  describe('single delete', () => {
    async function confirmDelete(remove: ReturnType<typeof vi.fn>) {
      fakeBridge({
        captures: { list: vi.fn(async () => [capture]), delete: remove },
        settings: { get: vi.fn(async () => ({ detailsPanelCollapsed: false })) }
      })
      renderRoute()
      fireEvent.click(await screen.findByText(EXPAND_CONTROL))
      fireEvent.click(await screen.findByText(DELETE_CONTROL))
      const dialog = await screen.findByRole('dialog')
      fireEvent.click(within(dialog).getByText('Delete'))
      await waitFor(() => expect(remove).toHaveBeenCalledWith('cap1'))
    }

    it('says why a delete was refused for want of an operator name and keeps the selection', async () => {
      await confirmDelete(vi.fn(async () => ({ deleted: false, reason: 'operator_name_required' })))

      await waitFor(() =>
        expect(notifyWarn).toHaveBeenCalledWith('No Operator name. Set one in Settings → Operator.')
      )
      expect(useAppStore.getState().selectedCaptureId).toBe('cap1')
    })

    // ADR-0059: main keeps a Capture whose id no signed record confirms, and the Operator is told
    // which one and why.
    it('names the capture a delete kept because its id is not confirmed', async () => {
      await confirmDelete(vi.fn(async () => ({ deleted: false, reason: 'unconfirmed_id' })))

      await waitFor(() =>
        expect(notifyWarn).toHaveBeenCalledWith(
          '"Example" was kept: the case\'s signed records do not confirm which entry it is, so ' +
            'its deletion cannot be signed'
        )
      )
      expect(useAppStore.getState().selectedCaptureId).toBe('cap1')
    })

    it('moves the selection off a deleted capture and says nothing', async () => {
      await confirmDelete(vi.fn(async () => ({ deleted: true })))

      await waitFor(() => expect(useAppStore.getState().selectedCaptureId).toBeNull())
      expect(notifyWarn).not.toHaveBeenCalled()
    })
  })

  // The Case holds cap4, cap3, cap2 and cap1, newest first. The list hides cap4, and drops its
  // deleted rows before the delete call is answered, as the real one can.
  describe('the selection after a delete from a filtered list', () => {
    const inCase = ['cap4', 'cap3', 'cap2', 'cap1'].map((id): Capture => ({
      ...capture,
      id,
      title: `Page ${id}`,
      exhibitCitation: id.slice(3)
    }))
    const showInList = (displayedCaptureIds: string[] | null) =>
      useAppStore.setState({ displayedCaptureIds })
    const selected = () => useAppStore.getState().selectedCaptureId

    function dropFromList(ids: string[]) {
      const shown = useAppStore.getState().displayedCaptureIds
      showInList(shown && shown.filter((id) => !ids.includes(id)))
    }

    function renderFiltered(
      selectedId: string,
      shown: string[] | null = ['cap3', 'cap2', 'cap1'],
      captures = inCase
    ) {
      const remove = vi.fn(async (id: string) => {
        dropFromList([id])
        return { deleted: true }
      })
      deleteMany.mockImplementation(async ({ captureIds }: { captureIds: string[] }) => {
        dropFromList(captureIds)
        return cleanDeleteResult(captureIds)
      })
      fakeBridge({
        captures: { list: vi.fn(async () => captures), delete: remove, deleteMany },
        settings: { get: vi.fn(async () => ({ detailsPanelCollapsed: false })) },
        launchedBrowser: { popOutState: vi.fn(async () => false) }
      })
      useAppStore.getState().setSelectedCaptureId(selectedId)
      showInList(shown)
      renderRouteWide()
      return remove
    }

    async function openDelete() {
      fireEvent.click(await screen.findByText(DELETE_CONTROL))
      return screen.findByRole('dialog')
    }

    it('names the Capture in the dialog, and keeps that name while the dialog closes', async () => {
      const remove = renderFiltered('cap2')
      const dialog = await openDelete()
      expect(within(dialog).getByRole('heading').textContent).toBe('Delete Exhibit 2, "Page cap2"?')

      fireEvent.click(within(dialog).getByText('Delete'))

      await waitFor(() => expect(selected()).not.toBe('cap2'))
      expect(remove).toHaveBeenCalledExactlyOnceWith('cap2')
      expect(dialog.isConnected).toBe(true)
      expect(dialog.textContent).toContain('Delete Exhibit 2, "Page cap2"?')
    })

    it('names a Capture with no title and no Exhibit Number by its address', async () => {
      renderFiltered('bare', null, [{ ...capture, id: 'bare', title: '' }])

      expect(within(await openDelete()).getByRole('heading').textContent).toBe(
        `Delete "${capture.url}"?`
      )
    })

    it.each([
      ['the row below', 'cap2', ['cap3', 'cap2', 'cap1'], 'cap1'],
      ['the row above the last row', 'cap1', ['cap3', 'cap2', 'cap1'], 'cap2'],
      ['nothing when no row is left', 'cap2', ['cap2'], null],
      ['nothing when the list was hiding the Capture', 'cap4', ['cap3', 'cap2'], null],
      ['the next in the whole Case when the list is collapsed', 'cap3', null, 'cap2']
    ])('selects %s', async (_, selectedId, shown, expected) => {
      renderFiltered(selectedId, shown)

      fireEvent.click(within(await openDelete()).getByText('Delete'))

      await waitFor(() => expect(selected()).toBe(expected))
    })

    it('keeps a selection made while the delete ran', async () => {
      const remove = renderFiltered('cap2')
      remove.mockImplementation(async () => {
        useAppStore.getState().setSelectedCaptureId('cap3')
        return { deleted: true }
      })

      fireEvent.click(within(await openDelete()).getByText('Delete'))

      await waitFor(() => expect(useAppStore.getState().openDialogCount).toBe(0))
      expect(selected()).toBe('cap3')
    })

    it('selects the nearest row left after a batch delete', async () => {
      renderFiltered('cap2')
      fireEvent.click(await screen.findByText(BATCH_CONTROL))
      const confirm = await screen.findByTestId('batch-delete-confirm')
      fireEvent.click(within(confirm).getByText('Delete 2 captures'))

      await screen.findByTestId('batch-delete-result')
      expect(selected()).toBe('cap3')
    })

    it('selects the nearest row left after a retry deletes the shown Capture', async () => {
      renderFiltered('cap2')
      deleteMany.mockResolvedValueOnce({
        outcomes: [
          { captureId: 'cap1', status: 'deleted' },
          { captureId: 'cap2', status: 'rolled_back', stage: 'artifacts', error: 'EACCES' }
        ],
        deletedIds: ['cap1'],
        failedIds: ['cap2'],
        haltedAt: 'cap2',
        manifest: { baseIndex: 4, committedEntries: 1 }
      } satisfies BatchDeleteResult)
      fireEvent.click(await screen.findByText(BATCH_CONTROL))
      const confirm = await screen.findByTestId('batch-delete-confirm')
      fireEvent.click(within(confirm).getByText('Delete 2 captures'))
      const result = await screen.findByTestId('batch-delete-result')
      expect(selected()).toBe('cap2')
      showInList(['cap3', 'cap2'])

      fireEvent.click(within(result).getByText('Retry 1 failed'))

      await waitFor(() => expect(selected()).toBe('cap3'))
    })
  })

  // #396. The bar hands its ids up to the route, which owns both dialogs so
  // they outlive the bar once the selection empties.
  describe('batch delete', () => {
    it('confirms the count and repeats the manifest disclosure before deleting', async () => {
      renderRoute()

      fireEvent.click(await screen.findByText(BATCH_CONTROL))

      const confirm = await screen.findByTestId('batch-delete-confirm')
      expect(within(confirm).getByText('Delete 2 captures?')).toBeDefined()
      expect(within(confirm).getByText('Deleting is not redacting.')).toBeDefined()
      expect(confirm.textContent).toContain(DELETE_BATCH_TEXT)
      expect(confirm.textContent).toContain(MANIFEST_BATCH_TEXT)
      // Nothing is written until the operator confirms.
      expect(deleteMany).not.toHaveBeenCalled()

      fireEvent.click(within(confirm).getByText('Cancel'))
      await waitFor(() => expect(screen.queryByTestId('batch-delete-confirm')).toBeNull())
      expect(deleteMany).not.toHaveBeenCalled()
    })

    it('reads as the single dialog does for a batch of one', async () => {
      renderRoute()

      fireEvent.click(await screen.findByText(BATCH_OF_ONE_CONTROL))

      const confirm = await screen.findByTestId('batch-delete-confirm')
      expect(within(confirm).getByText('Delete 1 capture?')).toBeDefined()
      expect(within(confirm).getByText('Deleting is not redacting.')).toBeDefined()
      expect(confirm.textContent).toContain(DELETE_ONE_TEXT)
      expect(confirm.textContent).toContain(MANIFEST_ONE_TEXT)
    })

    it('reports a clean batch as deleted N of N with the committed entry count', async () => {
      const result = await runBatchDelete()

      expect(deleteMany).toHaveBeenCalledWith({ caseId: 'case1', captureIds: ['cap1', 'cap2'] })
      expect(within(result).getByText('Deleted 2 of 2')).toBeDefined()
      expect(
        within(result).getByText(/All selected Captures were deleted from this Case\./)
      ).toBeDefined()
      expect(within(result).getByText(/2 deletion entries were appended/)).toBeDefined()
      // Nothing failed, so there is nothing to retry.
      expect(within(result).queryByText(/Retry/)).toBeNull()
    })

    // Prefix-commit: the mutation resolves even when part of the batch failed,
    // so the dialog has to key off the outcomes rather than an error.
    it('spells out the rolled-back, unattempted and rejected parts of a partial batch', async () => {
      deleteMany.mockResolvedValue({
        outcomes: [
          { captureId: 'cap1', status: 'deleted' },
          { captureId: 'cap2', status: 'rolled_back', stage: 'db', error: 'SqliteError' },
          { captureId: 'cap3', status: 'not_attempted' },
          { captureId: 'cap4', status: 'rejected', reason: 'not_found' },
          { captureId: 'cap5', status: 'rejected', reason: 'duplicate' }
        ],
        deletedIds: ['cap1'],
        failedIds: ['cap2', 'cap3'],
        haltedAt: 'cap2',
        manifest: { baseIndex: 4, committedEntries: 1 }
      } satisfies BatchDeleteResult)

      const result = await runBatchDelete()

      expect(within(result).getByText('Deleted 1 of 2')).toBeDefined()
      expect(within(result).getByText(/1 deletion entry was appended/)).toBeDefined()
      expect(
        within(result).getByText(/its files were removed but its database record remains/)
      ).toBeDefined()
      expect(within(result).getByText(/SqliteError/)).toBeDefined()
      expect(within(result).getByText(/1 capture was not attempted/)).toBeDefined()
      expect(within(result).getByText(/1 was already gone/)).toBeDefined()
      expect(within(result).getByText(/1 duplicate id was ignored/)).toBeDefined()
      // The clean line must not appear alongside the failures.
      expect(within(result).queryByText(/All selected Captures were deleted/)).toBeNull()
    })

    it("says a teammate's capture was kept rather than claiming every capture was removed", async () => {
      deleteMany.mockResolvedValue({
        outcomes: [
          { captureId: 'cap1', status: 'deleted' },
          { captureId: 'cap2', status: 'rejected', reason: 'not_author' }
        ],
        deletedIds: ['cap1'],
        failedIds: [],
        manifest: { baseIndex: 4, committedEntries: 1 }
      } satisfies BatchDeleteResult)

      const result = await runBatchDelete()

      expect(
        within(result).getByText(/1 was kept: only the member who captured it can delete it/)
      ).toBeDefined()
      expect(within(result).queryByText(/All selected Captures were deleted/)).toBeNull()
    })

    it('says the captures were kept for want of an operator name (X47)', async () => {
      deleteMany.mockResolvedValue({
        outcomes: [
          { captureId: 'cap1', status: 'rejected', reason: 'operator_name_required' },
          { captureId: 'cap2', status: 'rejected', reason: 'operator_name_required' }
        ],
        deletedIds: [],
        failedIds: [],
        manifest: { baseIndex: 4, committedEntries: 0 }
      } satisfies BatchDeleteResult)

      const result = await runBatchDelete()

      expect(within(result).getByText('Deleted 0 of 2')).toBeDefined()
      expect(
        within(result).getByText('2 were kept: no Operator name. Set one in Settings → Operator.')
      ).toBeDefined()
      expect(within(result).queryByText(/All selected Captures were deleted/)).toBeNull()
      expect(within(result).queryByText(/Retry/)).toBeNull()
    })

    it('names each capture a batch kept because its id is not confirmed', async () => {
      deleteMany.mockResolvedValue({
        outcomes: [
          { captureId: 'cap1', status: 'rejected', reason: 'unconfirmed_id' },
          { captureId: 'cap2', status: 'rejected', reason: 'unconfirmed_id' }
        ],
        deletedIds: [],
        failedIds: [],
        manifest: { baseIndex: 4, committedEntries: 0 }
      } satisfies BatchDeleteResult)
      const second: Capture = { ...capture, id: 'cap2', exhibitCitation: '2' }
      fakeBridge({
        captures: { list: vi.fn(async () => [capture, second]), deleteMany },
        settings: { get: vi.fn(async () => ({ detailsPanelCollapsed: false })) },
        launchedBrowser: { popOutState: vi.fn(async () => false) }
      })

      const result = await runBatchDelete()

      expect(within(result).getByTestId('batch-delete-unconfirmed').textContent).toBe(
        '"Example", "Example" (Exhibit 2) were kept: the case\'s signed records do not confirm ' +
          'which entries they are, so their deletions cannot be signed.'
      )
      expect(within(result).queryByText(/All selected Captures were deleted/)).toBeNull()
      expect(within(result).queryByText(/Retry/)).toBeNull()
    })

    it('names the artifact stage when the files themselves could not be removed', async () => {
      deleteMany.mockResolvedValue({
        outcomes: [
          { captureId: 'cap1', status: 'rolled_back', stage: 'artifacts', error: 'EACCES' },
          { captureId: 'cap2', status: 'not_attempted' }
        ],
        deletedIds: [],
        failedIds: ['cap1', 'cap2'],
        haltedAt: 'cap1',
        manifest: { baseIndex: 4, committedEntries: 0 }
      } satisfies BatchDeleteResult)

      const result = await runBatchDelete()

      expect(within(result).getByText('Deleted 0 of 2')).toBeDefined()
      expect(
        within(result).getByText(/its files could not be removed, so it is intact/)
      ).toBeDefined()
      // committedEntries is 0, so the manifest sentence is suppressed entirely.
      expect(within(result).queryByText(/appended/)).toBeNull()
    })

    it('retries only the failed ids, never the rejected ones', async () => {
      deleteMany.mockResolvedValueOnce({
        outcomes: [
          { captureId: 'cap1', status: 'rolled_back', stage: 'db', error: 'SqliteError' },
          { captureId: 'cap2', status: 'rejected', reason: 'not_found' }
        ],
        deletedIds: [],
        failedIds: ['cap1'],
        haltedAt: 'cap1',
        manifest: { baseIndex: 4, committedEntries: 0 }
      } satisfies BatchDeleteResult)
      deleteMany.mockResolvedValueOnce(cleanDeleteResult(['cap1']))

      const result = await runBatchDelete()
      fireEvent.click(within(result).getByText('Retry 1 failed'))

      await waitFor(() => expect(deleteMany).toHaveBeenCalledTimes(2))
      expect(deleteMany).toHaveBeenLastCalledWith({ caseId: 'case1', captureIds: ['cap1'] })
      expect(await screen.findByText('Deleted 1 of 1')).toBeDefined()
    })

    it('drops deleted rows from the selection and moves the detail off a deleted capture', async () => {
      useAppStore.getState().selectAllCaptures(['cap1', 'cap2', 'cap3'])
      renderRoute()

      fireEvent.click(await screen.findByText(BATCH_CONTROL))
      const confirm = await screen.findByTestId('batch-delete-confirm')
      fireEvent.click(within(confirm).getByText('Delete 2 captures'))

      await screen.findByTestId('batch-delete-result')
      expect([...useAppStore.getState().selectedCaptureIds]).toEqual(['cap3'])
      // cap1 was the detail selection and the case has nothing left to fall
      // back to (the captures query returns cap1 alone).
      expect(useAppStore.getState().selectedCaptureId).toBeNull()
    })

    it('keeps the confirm dialog up when the whole call is rejected', async () => {
      deleteMany.mockRejectedValue(new Error('BATCH_CROSS_CASE'))
      renderRoute()

      fireEvent.click(await screen.findByText(BATCH_CONTROL))
      const confirm = await screen.findByTestId('batch-delete-confirm')
      fireEvent.click(within(confirm).getByText('Delete 2 captures'))

      await waitFor(() => expect(deleteMany).toHaveBeenCalledOnce())
      expect(screen.queryByTestId('batch-delete-result')).toBeNull()
      expect(screen.getByTestId('batch-delete-confirm')).toBeDefined()
    })
  })

  // The other Case holds a Capture of the same id, so nothing but the switch can close a dialog.
  describe('a switch to another Case', () => {
    it('closes the delete question', async () => {
      const { openCase } = renderRouteWide()
      fireEvent.click(await screen.findByText(DELETE_CONTROL))
      expect(screen.getByRole('dialog')).toBeTruthy()

      openCase('case2')

      expect(await screen.findByText(DELETE_CONTROL)).toBeTruthy()
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('closes the question before a batch delete', async () => {
      const { openCase } = renderRoute()
      fireEvent.click(await screen.findByText(BATCH_CONTROL))
      expect(screen.getByTestId('batch-delete-confirm')).toBeTruthy()

      openCase('case2')

      expect(await screen.findByText(BATCH_CONTROL)).toBeTruthy()
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('closes the result of a batch delete', async () => {
      const { openCase } = renderRoute()
      fireEvent.click(await screen.findByText(BATCH_CONTROL))
      fireEvent.click(screen.getByText('Delete 2 captures'))
      await screen.findByTestId('batch-delete-result')

      openCase('case2')

      expect(await screen.findByText(BATCH_CONTROL)).toBeTruthy()
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('shows no result over it from a batch delete that was still running', async () => {
      let finish: (result: BatchDeleteResult) => void = () => {}
      deleteMany.mockReturnValue(new Promise((resolve) => (finish = resolve)))
      const { openCase } = renderRoute()
      fireEvent.click(await screen.findByText(BATCH_CONTROL))
      fireEvent.click(screen.getByText('Delete 2 captures'))
      await waitFor(() => expect(deleteMany).toHaveBeenCalledOnce())

      openCase('case2')
      await act(async () => {
        finish(cleanDeleteResult(['cap1', 'cap2']))
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('closes a note being written, and does not open one on the way back', async () => {
      const { openCase } = renderRoute()
      fireEvent.click(await screen.findByText('list: quote into note'))
      expect(await screen.findByText('add note modal')).toBeTruthy()

      openCase('case2')
      expect(await screen.findByText(OPEN_CONTROL)).toBeTruthy()
      expect(screen.queryByText('add note modal')).toBeNull()

      openCase('case1')
      expect(await screen.findByText(OPEN_CONTROL)).toBeTruthy()
      expect(screen.queryByText('add note modal')).toBeNull()
    })
  })

  // #397. Which of the three columns render, and in which form, is the whole
  // point of the layout rework — so assert the branches rather than the pixels.
  describe('column layout', () => {
    it('docks the details panel on a wide viewport', async () => {
      renderRouteWide()

      expect(await screen.findByTestId('capture-details-aside')).toBeDefined()
      expect(screen.getByText(DELETE_CONTROL)).toBeDefined()
      expect(screen.getByText(BATCH_CONTROL)).toBeDefined()
    })

    it('swaps the list for its rail when the list is collapsed', async () => {
      localStorage.setItem('captureListCollapsed', 'true')
      renderRouteWide()

      expect(await screen.findByTestId('capture-list-rail')).toBeDefined()
      expect(screen.queryByText(BATCH_CONTROL)).toBeNull()
    })

    it('restores the list when the rail is expanded', async () => {
      localStorage.setItem('captureListCollapsed', 'true')
      renderRouteWide()

      fireEvent.click(await screen.findByTestId('capture-list-rail-expand'))

      expect(await screen.findByText(BATCH_CONTROL)).toBeDefined()
      expect(screen.queryByTestId('capture-list-rail')).toBeNull()
      expect(localStorage.getItem('captureListCollapsed')).toBe('false')
    })

    // #2530: annotating folds the list without touching the Operator's own choice or width.
    describe('while annotating', () => {
      afterEach(() => useAppStore.setState({ annotating: false }))

      it('folds the list to its rail and brings it back at its width after', async () => {
        localStorage.setItem('listColumnWidth', '340')
        renderRouteWide()
        await screen.findByText(BATCH_CONTROL)

        act(() => useAppStore.getState().setAnnotating(true))
        expect(await screen.findByTestId('capture-list-rail')).toBeDefined()
        expect(screen.queryByText(BATCH_CONTROL)).toBeNull()
        expect(localStorage.getItem('captureListCollapsed')).not.toBe('true')

        act(() => useAppStore.getState().setAnnotating(false))
        expect(await screen.findByText(BATCH_CONTROL)).toBeDefined()
        expect(screen.queryByTestId('capture-list-rail')).toBeNull()
        expect(localStorage.getItem('listColumnWidth')).toBe('340')
      })

      it('keeps the list open for the sitting once its rail is expanded', async () => {
        renderRouteWide()
        await screen.findByText(BATCH_CONTROL)
        act(() => useAppStore.getState().setAnnotating(true))

        fireEvent.click(await screen.findByTestId('capture-list-rail-expand'))
        expect(await screen.findByText(BATCH_CONTROL)).toBeDefined()

        act(() => useAppStore.getState().setAnnotating(false))
        act(() => useAppStore.getState().setAnnotating(true))
        expect(await screen.findByTestId('capture-list-rail')).toBeDefined()
      })

      it('leaves a list the Operator collapsed on its rail after', async () => {
        localStorage.setItem('captureListCollapsed', 'true')
        renderRouteWide()
        await screen.findByTestId('capture-list-rail')
        act(() => useAppStore.getState().setAnnotating(true))
        act(() => useAppStore.getState().setAnnotating(false))
        expect(screen.getByTestId('capture-list-rail')).toBeDefined()
      })

      it('ends when the Operator leaves the screen', async () => {
        const { unmount } = renderRouteWide()
        await screen.findByText(BATCH_CONTROL)
        act(() => useAppStore.getState().setAnnotating(true))
        unmount()
        expect(useAppStore.getState().annotating).toBe(false)
      })
    })

    it('steps through captures from the collapsed list rail', async () => {
      const second: Capture = { ...capture, id: 'cap2', url: 'https://example.com/second' }
      fakeBridge({
        captures: { list: vi.fn(async () => [capture, second]), openExternal, deleteMany },
        settings: { get: vi.fn(async () => ({ detailsPanelCollapsed: false })) }
      })
      localStorage.setItem('captureListCollapsed', 'true')
      renderRouteWide()

      const next = await screen.findByTitle('Next capture')
      await waitFor(() => expect((next as HTMLButtonElement).disabled).toBe(false))

      fireEvent.click(next)
      expect(useAppStore.getState().selectedCaptureId).toBe('cap2')

      fireEvent.click(screen.getByTitle('Previous capture'))
      expect(useAppStore.getState().selectedCaptureId).toBe('cap1')
    })

    it('gives the Wayback tab the full width, hiding both side columns', async () => {
      renderRouteWide()
      await screen.findByTestId('capture-details-aside')

      act(() => useAppStore.getState().setActiveViewerTab('wayback'))

      expect(screen.queryByTestId('capture-details-aside')).toBeNull()
      expect(screen.queryByText(BATCH_CONTROL)).toBeNull()
      // Not even the rail: the list disappears outright on this tab.
      expect(screen.queryByTestId('capture-list-rail')).toBeNull()
    })

    it('keeps a collapsed details rail reachable on the Wayback tab', async () => {
      renderRoute()
      await screen.findByText(OPEN_CONTROL)

      act(() => useAppStore.getState().setActiveViewerTab('wayback'))

      expect(screen.getByTestId('capture-details-aside').className).toContain('w-10')
      expect(screen.getByText(OPEN_CONTROL)).toBeDefined()
    })

    it('keeps the forced-collapse overlay reaching the route handlers', async () => {
      renderRoute()

      fireEvent.click(await screen.findByText(EXPAND_CONTROL))

      expect(screen.getByText(DELETE_CONTROL)).toBeDefined()
      expect(screen.getByTestId('capture-details-overlay')).toBeDefined()
      // The 40px rail stays mounted beside the overlay rather than being
      // replaced by it — its expand button is the only way back to the details
      // once the overlay is closed. This is what makes `detailsOverlay` a
      // separate output rather than a fourth `details` state, so assert it:
      // folding the two together would strand the operator under 1100px.
      expect(screen.getByTestId('capture-details-aside').className).toContain('w-10')
      expect(screen.getByText(OPEN_CONTROL)).toBeDefined()
      expect(screen.getByText(EXPAND_CONTROL)).toBeDefined()
    })

    // The overlay is opaque and 400px wide, so leaving it up on the full-bleed
    // Wayback tab hides the snapshot list and its pin controls behind it.
    it('drops the forced-collapse overlay when the Wayback tab takes the full width', async () => {
      renderRoute()

      fireEvent.click(await screen.findByText(EXPAND_CONTROL))
      expect(screen.getByTestId('capture-details-overlay')).toBeDefined()

      act(() => useAppStore.getState().setActiveViewerTab('wayback'))

      expect(screen.queryByTestId('capture-details-overlay')).toBeNull()
      // The rail it was expanded from is still there to re-open it with.
      expect(screen.getByTestId('capture-details-aside').className).toContain('w-10')
    })
  })

  // #919. The viewer remembers its tab per capture, so moving between two captures that were both
  // left on Wayback keeps the panel on screen. The panel here is the real one.
  describe('Wayback panel', () => {
    // The same page as the first, captured at another time.
    const second: Capture = {
      ...capture,
      id: 'cap2',
      timestamp: '2024-03-10T12:00:00.000Z',
      createdAt: '2024-03-10T12:00:01.000Z'
    }
    const PENDING_HINT = 'Pick the end of the range'
    let list: ReturnType<typeof vi.fn>
    let lookup: ReturnType<typeof vi.fn>

    // Eight daily snapshots ending two days after the capture: two pages, all inside 30 days.
    function lookupResult({ url, timestamp }: Capture): WaybackLookupResult {
      const snapshots = Array.from({ length: 8 }, (_, i) => {
        const iso = new Date(Date.parse(timestamp) + (i - 5) * 86_400_000).toISOString()
        const cdx = iso.replace(/\D/g, '').slice(0, 14)
        return {
          timestamp: iso,
          snapshotUrl: `https://web.archive.org/web/${cdx}/${url}`,
          originalUrl: url,
          statusCode: 200,
          mimeType: 'text/html'
        }
      })
      return { snapshots, closestIndex: 5, checkedAt: '2026-08-02T12:00:00.000Z' }
    }

    beforeEach(() => {
      list = vi.fn(async () => [capture, second])
      lookup = vi.fn(async (id: string) => lookupResult(id === second.id ? second : capture))
      fakeBridge({
        captures: { list, openExternal, deleteMany },
        settings: { get: vi.fn(async () => ({ detailsPanelCollapsed: false })) },
        wayback: { list: vi.fn(async () => []), lookup },
        egress: quietVpnWarning()
      })
      // Both captures, because one that was never viewed opens on Screenshot. That unmounts the
      // panel, and its state would then be fresh with or without the key.
      useAppStore.setState({
        activeViewerTab: 'wayback',
        viewerTabs: { cap1: 'wayback', cap2: 'wayback' }
      })
    })

    afterEach(() => {
      useAppStore.getState().setWaybackSelection(null)
    })

    const rows = () => screen.getAllByTestId('wayback-snapshot-row')
    const filter = () => screen.getByLabelText<HTMLInputElement>('Filter snapshots')
    const previousPage = () => screen.getByTestId<HTMLButtonElement>('wayback-prev-page')
    // The calendar toggle can read "All time" too, but only a preset carries aria-pressed.
    const isPressed = (name: RegExp) =>
      screen.queryByRole('button', { name, pressed: true }) !== null
    const calendar = () => within(screen.getByTestId('wayback-calendar'))
    const toggleCalendar = () => fireEvent.click(screen.getByTestId('wayback-calendar-toggle'))
    const select = (id: string) => act(() => useAppStore.getState().selectCapture(id))

    async function lookUp() {
      fireEvent.click(await screen.findByTestId('wayback-lookup-btn'))
      await screen.findAllByTestId('wayback-snapshot-row')
    }

    // Typing and presets return to page one and a preset closes the calendar, hence the order.
    // The calendar is left open, two months back, with the first day of a range picked.
    async function dirtyPanel(pagedMonth: string) {
      await lookUp()
      fireEvent.change(filter(), { target: { value: 'text/html' } })
      fireEvent.click(screen.getByRole('button', { name: /30 days of capture$/ }))
      fireEvent.click(screen.getByTestId('wayback-next-page'))
      toggleCalendar()
      fireEvent.click(calendar().getByLabelText('Previous month'))
      fireEvent.click(calendar().getByLabelText('Previous month'))
      fireEvent.click(calendar().getByLabelText(`${pagedMonth} 5`))
      expectDirtyPanel(pagedMonth)
    }

    function expectDirtyPanel(pagedMonth: string) {
      expect(filter().value).toBe('text/html')
      expect(isPressed(/30 days of capture$/)).toBe(true)
      expect(rows()).toHaveLength(2)
      expect(previousPage().disabled).toBe(false)
      expect(calendar().getByText(pagedMonth)).toBeDefined()
      expect(calendar().getByText(PENDING_HINT)).toBeDefined()
    }

    // Apply comes last: it puts a range picked earlier in force, and changes nothing without one.
    function expectFreshPanel(captureMonth: string) {
      expect(screen.getByTestId('wayback-panel')).toBeDefined()
      expect(filter().value).toBe('')
      expect(isPressed(/^All time$/)).toBe(true)
      expect(screen.queryByTestId('wayback-calendar')).toBeNull()
      toggleCalendar()
      expect(calendar().getByText(captureMonth)).toBeDefined()
      expect(calendar().getByText('Range: all snapshots')).toBeDefined()
      fireEvent.click(screen.getByTestId('wayback-calendar-apply'))
      expect(isPressed(/^All time$/)).toBe(true)
    }

    it('gives the next capture a fresh Wayback panel (#919)', async () => {
      renderRoute()
      await dirtyPanel('June 2026')

      select('cap2')

      // Gone as soon as a lookup starts, which is before the VPN check lets the call out.
      expect(screen.getByTestId('wayback-idle')).toBeDefined()
      expectFreshPanel('March 2024')
      expect(screen.getByTestId('wayback-summary').textContent).toBe('Not looked up yet')
      expect(lookup).toHaveBeenCalledTimes(1)

      await lookUp()
      expect(lookup).toHaveBeenCalledTimes(2)
      expect(lookup).toHaveBeenLastCalledWith('cap2')
      expect(rows()).toHaveLength(6)
      expect(previousPage().disabled).toBe(true)
    })

    // A duplicate has the address and the time of its source, so only the id tells them apart.
    it('gives a duplicate of the capture a fresh Wayback panel', async () => {
      list.mockResolvedValue([capture, duplicateOf])
      renderRoute()
      await dirtyPanel('June 2026')

      select(duplicateOf.id)

      expectFreshPanel('August 2026')
    })

    // The range is the only thing left behind here: the duplicate opens on the same month.
    it('drops a date range that was picked but not applied', async () => {
      list.mockResolvedValue([capture, duplicateOf])
      renderRoute()
      await screen.findByTestId('wayback-panel')
      toggleCalendar()
      fireEvent.click(calendar().getByLabelText('August 2026 5'))
      fireEvent.click(calendar().getByLabelText('August 2026 9'))
      toggleCalendar()

      select(duplicateOf.id)

      expectFreshPanel('August 2026')
    })

    it('does not bring back the filters left on a capture when returning to it', async () => {
      renderRoute()
      await dirtyPanel('June 2026')
      select('cap2')
      await dirtyPanel('January 2024')
      // A custom range on top of the preset, so that both have something to lose.
      fireEvent.click(calendar().getByLabelText('January 2024 9'))
      fireEvent.click(screen.getByTestId('wayback-calendar-apply'))
      toggleCalendar()
      expect(calendar().getByText(/^Range: .*2024/)).toBeDefined()

      select('cap1')

      expectFreshPanel('August 2026')
      expect(lookup).toHaveBeenCalledTimes(2)
    })

    it('closes with a move to a capture that was left on another tab', async () => {
      useAppStore.setState({ viewerTabs: { cap1: 'wayback', cap2: 'screenshot' } })
      renderRoute()
      await screen.findByTestId('wayback-panel')

      select('cap2')

      expect(screen.queryByTestId('wayback-panel')).toBeNull()
    })

    it('returns to the Screenshot tab from its close button after a move', async () => {
      renderRoute()
      await screen.findByTestId('wayback-panel')
      select('cap2')

      fireEvent.click(screen.getByTestId('wayback-panel-close'))

      expect(useAppStore.getState().activeViewerTab).toBe('screenshot')
      expect(screen.queryByTestId('wayback-panel')).toBeNull()
    })

    it('keeps the filters when the screen renders again with the same capture', async () => {
      const { client, showSession } = renderRoute()
      await dirtyPanel('June 2026')

      // The row has to change: React Compiler reuses the panel element while the capture is the
      // same object, and the panel would then survive any key. The rail shows the new row is in.
      // A new capture arrives at the front, so a key of the list position or length fails too.
      list.mockResolvedValue([{ ...second, id: 'cap3' }, { ...capture, title: 'Renamed' }, second])
      act(() => void client.invalidateQueries({ queryKey: queryKeys.captures('case1') }))
      await screen.findByText('rail: Renamed')

      expectDirtyPanel('June 2026')

      // A Capture Session opening beside the panel is not a change of capture either.
      act(() => showSession(OPEN_SESSION))

      expectDirtyPanel('June 2026')
    })
  })

  // The fold reads the screen's own width. Before the first measurement it reads the window less
  // the 72-pixel side rail, which is what the tests above run on.
  describe('the details fold', () => {
    let reportWidth: (width: number) => void

    beforeEach(() => {
      reportWidth = stubResizeObserverWithWidth()
    })

    it('folds the details panel when the screen is narrower than 1,052 pixels', async () => {
      renderRouteWide()
      await screen.findByText('panel: open externally')
      act(() => reportWidth(1_051))
      expect(await screen.findByText(OPEN_CONTROL)).toBeDefined()
      expect(screen.queryByText('panel: open externally')).toBeNull()
    })

    it('docks it again from 1,052 pixels, whatever the window measures', async () => {
      renderRoute()
      await screen.findByText(OPEN_CONTROL)
      act(() => reportWidth(1_052))
      expect(await screen.findByText('panel: open externally')).toBeDefined()
    })
  })

  // #2547: Open Layers, in the message a try at changing another member's annotation raises,
  // opens the details panel folded to its rail, where the Layers tab is.
  describe('Open Layers', () => {
    it('opens the details panel folded to its rail', async () => {
      renderRoute()
      await screen.findByText(OPEN_CONTROL)
      expect(screen.queryByText('panel: open externally')).toBeNull()
      act(() => useLayersStore.getState().openLayers())
      expect(await screen.findByText('panel: open externally')).toBeDefined()
      expect(useLayersStore.getState().tab).toBe('layers')
    })

    it('leaves an open details panel open', async () => {
      const update = vi.fn(async () => ({ detailsPanelCollapsed: true }))
      fakeBridge({
        captures: { list: vi.fn(async () => [capture]), openExternal, deleteMany, duplicate },
        settings: { get: vi.fn(async () => ({ detailsPanelCollapsed: false })), update },
        launchedBrowser: { popOutState: vi.fn(async () => false) }
      })
      renderRouteWide()
      await screen.findByText('panel: open externally')
      act(() => useLayersStore.getState().openLayers())
      await nextTurnRoute()
      expect(screen.getByText('panel: open externally')).toBeDefined()
      expect(screen.queryByText(OPEN_CONTROL)).toBeNull()
      expect(update).not.toHaveBeenCalled()
    })
  })

  // The details and the Capture Session are two tabs of one right panel, so the screen keeps to
  // four columns.
  describe('the right panel while a Capture Session shows', () => {
    let reportWidth: (width: number) => void
    const tab = (name: string) => screen.getByRole('tab', { name })
    const selected = (name: string) => tab(name).getAttribute('aria-selected')

    beforeEach(() => {
      reportWidth = stubResizeObserverWithWidth()
    })

    it('is the details panel alone, with no tab row, while none shows', async () => {
      renderRouteWide()
      await screen.findByText('panel: open externally')
      expect(screen.queryByRole('tablist')).toBeNull()
      expect(screen.queryByRole('tab')).toBeNull()
    })

    it('shows the Capture Session tab when a session starts', async () => {
      const { showSession } = renderRouteWide()
      await screen.findByText('panel: open externally')
      showSession(OPEN_SESSION)
      expect(await screen.findByText(SESSION_PANEL)).toBeDefined()
      expect(selected('Capture Session')).toBe('true')
      expect(selected('Details')).toBe('false')
      // One column for both: the details wait in the same panel, behind their tab.
      const column = screen.getByTestId('capture-details-aside')
      expect(within(column).getByRole('tablist')).toBeDefined()
      expect(within(column).getByText('panel: open externally').closest('[hidden]')).not.toBeNull()
    })

    it('shows the Details tab when a Capture is selected', async () => {
      const second: Capture = { ...capture, id: 'cap2', url: 'https://example.com/second' }
      fakeBridge({
        captures: { list: vi.fn(async () => [capture, second]), openExternal, deleteMany },
        settings: { get: vi.fn(async () => ({ detailsPanelCollapsed: false })) },
        launchedBrowser: { popOutState: vi.fn(async () => false) }
      })
      const { showSession } = renderRouteWide()
      await screen.findByText('panel: open externally')
      showSession(OPEN_SESSION)
      await screen.findByText(SESSION_PANEL)
      expect(selected('Capture Session')).toBe('true')

      act(() => useAppStore.getState().selectCapture('cap2'))
      expect(selected('Details')).toBe('true')
      expect(screen.queryByText(SESSION_PANEL)).toBeNull()
      expect(screen.getByText('panel: open externally').closest('[hidden]')).toBeNull()
    })

    it('opens on Details when the screen is reached with a Capture selected', async () => {
      hosted.view = OPEN_SESSION
      renderRouteWide()
      await screen.findByText('panel: open externally')
      expect(selected('Details')).toBe('true')
      expect(screen.queryByText(SESSION_PANEL)).toBeNull()
    })

    it('shows the panel with no Capture selected, on the Capture Session tab', async () => {
      useAppStore.getState().setSelectedCaptureId(null)
      hosted.view = OPEN_SESSION
      renderRouteWide()
      expect(await screen.findByText(SESSION_PANEL)).toBeDefined()
      expect(selected('Capture Session')).toBe('true')
      fireEvent.mouseDown(tab('Details'))
      expect(selected('Details')).toBe('true')
      expect(screen.getByText('Select a Capture to see its details.')).toBeDefined()
    })

    it('is the details panel alone again once the session has gone', async () => {
      hosted.view = OPEN_SESSION
      const { showSession } = renderRouteWide()
      await screen.findByText('panel: open externally')
      expect(screen.getByRole('tablist')).toBeDefined()
      showSession(null)
      expect(screen.queryByRole('tablist')).toBeNull()
      expect(screen.getByText('panel: open externally')).toBeDefined()
    })

    // The viewer's 480 pixels are the point where the one right panel folds to its strip.
    it('keeps the viewer at 480 pixels while the panel is docked, and at 360 otherwise', async () => {
      const { showSession } = renderRouteWide()
      await screen.findByText('panel: open externally')
      expect(panelMinSizes.get('capture-viewer')).toBe(360)
      showSession(OPEN_SESSION)
      await screen.findByText(SESSION_PANEL)
      expect(panelMinSizes.get('capture-viewer')).toBe(480)
      expect(panelMinSizes.get('capture-list')).toBe(240)
      expect(panelMinSizes.get('capture-details')).toBe(320)
      // Folded to its strip, the panel no longer holds the viewer to 480.
      act(() => reportWidth(1_053))
      await screen.findByText('strip marks: open')
      expect(panelMinSizes.get('capture-viewer')).toBe(360)
    })

    it('folds to one strip below 1,054 pixels, which says what the session strip says', async () => {
      hosted.view = OPEN_SESSION
      renderRouteWide()
      await screen.findByText('panel: open externally')
      act(() => reportWidth(1_054))
      expect(screen.getByRole('tablist')).toBeDefined()
      act(() => reportWidth(1_053))
      const strip = await screen.findByTestId('capture-details-aside')
      expect(strip.className).toContain('w-10')
      expect(within(strip).getByText('strip marks: open')).toBeDefined()
      expect(within(strip).getByText(OPEN_CONTROL)).toBeDefined()
      expect(screen.queryByRole('tablist')).toBeNull()
      expect(screen.getAllByTestId('capture-details-aside')).toHaveLength(1)
    })

    it('opens the overlay on the Capture Session tab from the strip, and closes it', async () => {
      hosted.view = OPEN_SESSION
      renderRouteWide()
      await screen.findByText('panel: open externally')
      act(() => reportWidth(1_053))
      await screen.findByText('strip marks: open')
      expect(screen.queryByTestId('capture-details-overlay')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Expand the Capture Session panel' }))
      const overlay = screen.getByTestId('capture-details-overlay')
      expect(within(overlay).getByText(SESSION_OVERLAY)).toBeDefined()
      expect(within(overlay).getByRole('tab', { name: 'Capture Session' })).toBeDefined()
      expect(selected('Capture Session')).toBe('true')

      fireEvent.click(within(overlay).getByRole('button', { name: 'Collapse panel' }))
      expect(screen.queryByTestId('capture-details-overlay')).toBeNull()
      // The details rail's own control opens the same overlay on the Details tab.
      fireEvent.click(screen.getByText(EXPAND_CONTROL))
      expect(selected('Details')).toBe('true')
      expect(screen.queryByText(SESSION_OVERLAY)).toBeNull()
    })

    it('shows the strip with no Capture selected, when the panel is folded', async () => {
      useAppStore.getState().setSelectedCaptureId(null)
      hosted.view = OPEN_SESSION
      renderRouteWide()
      await screen.findByText(SESSION_PANEL)
      act(() => reportWidth(1_053))
      const strip = await screen.findByTestId('capture-details-aside')
      expect(within(strip).getByText('strip marks: open')).toBeDefined()
      expect(within(strip).queryByText(OPEN_CONTROL)).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Expand the Capture Session panel' }))
      expect(screen.getByText(SESSION_OVERLAY)).toBeDefined()
    })

    // The saved preference folds the details alone. A starting session shows its panel over it,
    // so its Capture control is on screen, and the Operator's fold of that panel is not saved.
    it('opens over a collapsed details panel, and leaves the saved preference alone', async () => {
      const update = vi.fn(async () => ({ detailsPanelCollapsed: true }))
      fakeBridge({
        captures: { list: vi.fn(async () => [capture]), openExternal, deleteMany },
        settings: { get: vi.fn(async () => ({ detailsPanelCollapsed: true })), update },
        launchedBrowser: { popOutState: vi.fn(async () => false) }
      })
      const { showSession } = renderRouteWide()
      // Collapsed by the preference: the rail, on a window wide enough to dock the panel.
      expect((await screen.findByTestId('capture-details-aside')).className).toContain('w-10')
      await screen.findByText(OPEN_CONTROL)

      showSession(OPEN_SESSION)
      expect(await screen.findByText(SESSION_PANEL)).toBeDefined()
      expect(selected('Capture Session')).toBe('true')

      fireEvent.click(screen.getByRole('button', { name: 'Collapse panel' }))
      expect(screen.queryByText(SESSION_PANEL)).toBeNull()
      expect(screen.getByText('strip marks: open')).toBeDefined()
      // One click from the stop control: the strip opens the docked panel on its tab.
      fireEvent.click(screen.getByRole('button', { name: 'Expand the Capture Session panel' }))
      expect(screen.getByText(SESSION_PANEL)).toBeDefined()
      expect(screen.queryByTestId('capture-details-overlay')).toBeNull()

      showSession(null)
      expect(screen.getByTestId('capture-details-aside').className).toContain('w-10')
      expect(screen.getByText(OPEN_CONTROL)).toBeDefined()
      expect(update).not.toHaveBeenCalled()
    })

    it('opens again for the next session after the Operator folded it', async () => {
      hosted.view = OPEN_SESSION
      const { showSession } = renderRouteWide()
      await screen.findByText('panel: open externally')
      fireEvent.mouseDown(tab('Capture Session'))
      fireEvent.click(screen.getByRole('button', { name: 'Collapse panel' }))
      expect(screen.getByText('strip marks: open')).toBeDefined()
      showSession(null)
      showSession(OPEN_SESSION)
      expect(await screen.findByText(SESSION_PANEL)).toBeDefined()
    })

    it('keeps the strip on the Wayback tab, and opens the overlay from it', async () => {
      hosted.view = OPEN_SESSION
      renderRouteWide()
      await screen.findByText('panel: open externally')

      act(() => useAppStore.getState().setActiveViewerTab('wayback'))
      const strip = screen.getByTestId('capture-details-aside')
      expect(strip.className).toContain('w-10')
      expect(within(strip).getByText('strip marks: open')).toBeDefined()
      expect(screen.queryByRole('tablist')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'Expand the Capture Session panel' }))
      expect(screen.getByText(SESSION_OVERLAY)).toBeDefined()
    })

    it('closes an overlay left open as the Wayback tab takes the width', async () => {
      hosted.view = OPEN_SESSION
      renderRouteWide()
      await screen.findByText('panel: open externally')
      act(() => reportWidth(1_053))
      fireEvent.click(await screen.findByText(EXPAND_CONTROL))
      expect(screen.getByTestId('capture-details-overlay')).toBeDefined()

      act(() => useAppStore.getState().setActiveViewerTab('wayback'))
      expect(screen.queryByTestId('capture-details-overlay')).toBeNull()
      expect(screen.getByText('strip marks: open')).toBeDefined()
    })
  })
})

// Lets a store change reach the route's effects.
function nextTurnRoute(): Promise<void> {
  return act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
}
