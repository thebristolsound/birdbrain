// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react'
import type {
  BirdbrainSettings,
  Case,
  ExportContentsSummary,
  ExportDialogPreflight,
  ExportOptions
} from '@shared/types'
import type {
  ArchiveExportResult,
  ArchiveProgressEvent,
  ExportProgressEvent,
  ExportResult
} from '@shared/ipc'

const presence = vi.hoisted(() => ({ present: true }))

vi.mock('motion/react', async () => {
  const React = await import('react')
  // Kept by tag, as motion does: a new component on each render would mount the whole dialog
  // again, and start its reads again.
  const motion = new Proxy<Record<string, unknown>>(
    {},
    {
      get: (made, tag: string) =>
        (made[tag] ??= React.forwardRef<
          HTMLElement,
          Record<string, unknown> & { children?: React.ReactNode }
        >(({ children, ...props }, ref) => {
          const { initial, animate, exit, transition, whileTap, whileHover, layout, ...domProps } =
            props
          void initial
          void animate
          void exit
          void transition
          void whileTap
          void whileHover
          void layout
          // forwardRef wraps P in PropsWithoutRef, which collapses an index-signature
          // props type through Omit and widens children to unknown. Narrow it back.
          return React.createElement(tag, { ...domProps, ref }, children as React.ReactNode)
        }))
    }
  )

  return {
    motion,
    AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
    // The export menu's AnimatePresence flips this false when the exit starts.
    useIsPresent: () => presence.present
  }
})

const notifySuccess = vi.hoisted(() => vi.fn())
const notifyError = vi.hoisted(() => vi.fn())
vi.mock('@renderer/lib/notify', () => ({
  notify: { success: notifySuccess, error: notifyError }
}))

import {
  ExportDialog,
  EXPORT_PRESETS,
  detectPreset
} from '@renderer/components/export/ExportDialog'
import { useCaseExports } from '@renderer/components/export/useCaseExport'
import { selectorMatchCountsQueryOptions } from '@renderer/lib/api/selectors'
import { fakeBridge } from '../renderer/fakeBridge'
import { stubMatchMedia } from './matchMediaStub'
import { NO_ANNOTATIONS } from '../renderer/annotationSummary'
import { STATEMENT_UNVERIFIED, STATEMENT_VERIFIED, folded } from '../helpers/operatorStatementText'

// Literal copies of the three selections the dialog submitted before it had one choice list,
// which `tests/main/services/exportKnownAnswer.test.ts` pins the bytes of. They are not read
// from the dialog's own table, so a change to that table cannot move them with it.
const FULL_SELECTION = {
  exportClass: 'evidence',
  include: {
    captures: true,
    screenshots: true,
    auditTrail: true,
    notes: true,
    annotations: 'burned'
  }
} as const
const WITHOUT_NOTES_SELECTION = {
  exportClass: 'evidence',
  include: {
    captures: true,
    screenshots: true,
    auditTrail: true,
    notes: false,
    annotations: 'burned'
  }
} as const
const WORKING_SELECTION = {
  exportClass: 'working-copy',
  include: {
    captures: true,
    screenshots: true,
    auditTrail: false,
    notes: true,
    annotations: 'burned'
  }
} as const

// The three package choices, each found by the name its label starts with.
const EVIDENCE = /^Evidence Package/
const WORKING = /^Working Copy/
const ARCHIVE = /^Case Archive/
// The fourth, which writes no package.
const FILES = /^Single files, not an Evidence Package/
const ARCHIVE_PATH = '/out/Case_One.birdbrain'
const CSV_PATH = '/out/Case_One_selector_matches.csv'

const CASE: Case = {
  id: 'case-1',
  name: 'Case One',
  isDemo: false,
  archived: false,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z'
}

const MB = 1024 * 1024
// Each figure differs, so that a row reading the wrong one shows it.
const CONTENTS: ExportContentsSummary = {
  pageArchives: { files: 12, bytes: 41 * MB },
  screenshots: {
    captureCount: 11,
    stored: { files: 10, bytes: 9.8 * MB },
    recorded: { files: 9, bytes: 8.5 * MB }
  },
  noteCount: { withPins: 3, withoutPins: 1 }
}
const PREFLIGHT: ExportDialogPreflight = {
  captureCount: 3,
  stampedCaptureCount: 1,
  unstampedCaptureCount: 2,
  pendingCaptureCount: 1,
  noneCaptureCount: 1,
  deletedCaptures: { status: 'read', count: 0, sites: [] },
  carriesOtherManifests: false,
  annotations: NO_ANNOTATIONS,
  contents: CONTENTS,
  holdsExhibits: true
}
const SETTINGS = {
  operatorName: 'Riley Quinn',
  operatorRole: 'Analyst',
  operatorOrganization: 'Harbour Watch'
} as BirdbrainSettings

// The preflight read and the generate write are a query and a mutation now, so
// the dialog needs a client. retry:false keeps a failed export from being
// retried behind the assertions.
function renderDialog(
  onClose = vi.fn(),
  selectedCaptureIds?: string[],
  scope: { selector?: { id: string; name: string }; startWithFiles?: boolean } = {},
  client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  })
) {
  return render(
    <QueryClientProvider client={client}>
      <ExportDialog
        caseId="case-1"
        caseName="Case One"
        selectedCaptureIds={selectedCaptureIds}
        onClose={onClose}
        {...scope}
      />
    </QueryClientProvider>
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function lastOptions(generateReport: ReturnType<typeof vi.fn>): ExportOptions {
  const [, options] = generateReport.mock.calls.at(-1) as [string, ExportOptions]
  return options
}

/** The class and the item set of the last export submitted, which decide the package. */
function lastSelection(generateReport: ReturnType<typeof vi.fn>) {
  const { exportClass, include } = lastOptions(generateReport)
  return { exportClass, include }
}

describe('ExportDialog', () => {
  let preflight: ReturnType<typeof vi.fn>
  let getCase: ReturnType<typeof vi.fn>
  let getSettings: ReturnType<typeof vi.fn>
  let generateReport: ReturnType<typeof vi.fn>
  let showItemInFolder: ReturnType<typeof vi.fn>
  let openPath: ReturnType<typeof vi.fn>
  let onExportProgress: ReturnType<typeof vi.fn>
  let listCasePins: ReturnType<typeof vi.fn>
  let exportArchive: ReturnType<typeof vi.fn>
  let matchCounts: ReturnType<typeof vi.fn>
  let exportMatches: ReturnType<typeof vi.fn>
  let progressCb: ((event: ExportProgressEvent) => void) | null
  // Every listener the app has for archive progress, minus those it has stopped, so a step
  // reaches only these, as it would in the app.
  const archiveListeners = new Set<(event: ArchiveProgressEvent) => void>()
  const onArchiveProgress = (cb: (event: ArchiveProgressEvent) => void) => {
    archiveListeners.add(cb)
    return () => archiveListeners.delete(cb)
  }
  function sendArchiveProgress(event: ArchiveProgressEvent) {
    act(() => archiveListeners.forEach((listener) => listener(event)))
  }

  beforeEach(() => {
    stubMatchMedia(false)
    progressCb = null
    preflight = vi.fn().mockResolvedValue(PREFLIGHT)
    getCase = vi.fn().mockResolvedValue(CASE)
    getSettings = vi.fn().mockResolvedValue(SETTINGS)
    generateReport = vi.fn().mockResolvedValue({
      canceled: false,
      filePath: 'Case_One_evidence.zip'
    } satisfies ExportResult)
    showItemInFolder = vi.fn().mockResolvedValue(undefined)
    openPath = vi.fn().mockResolvedValue(undefined)
    onExportProgress = vi.fn((cb: (event: ExportProgressEvent) => void) => {
      progressCb = cb
      return vi.fn()
    })
    listCasePins = vi.fn().mockResolvedValue([])
    exportArchive = vi.fn().mockResolvedValue({
      canceled: false,
      filePath: ARCHIVE_PATH
    } satisfies ArchiveExportResult)
    matchCounts = vi.fn().mockResolvedValue({ s1: 4, s2: 7 })
    exportMatches = vi.fn().mockResolvedValue({ exported: true, path: CSV_PATH })
    archiveListeners.clear()
    // A Case Archive export and its failure outlive the dialog, so each test starts with none.
    useCaseExports.setState({ pending: {}, failed: {} })
    fakeBridge({
      export: { preflight, generateReport },
      cases: { get: getCase, exportArchive },
      settings: { get: getSettings },
      shell: { showItemInFolder, openPath },
      selectors: { matchCounts, exportMatches },
      wayback: { listForCase: listCasePins },
      onExportProgress,
      onArchiveProgress
    })
  })

  afterEach(() => {
    cleanup()
    notifySuccess.mockReset()
    notifyError.mockReset()
  })

  // Pinned Wayback references (#401): corroboration the package's report will
  // carry, stated before the operator exports rather than discovered in the
  // document afterwards.
  const PINS = [
    {
      id: 'ref-1',
      captureId: 'cap-1',
      snapshotTimestamp: '2026-07-01T09:30:00.000Z',
      snapshotUrl: 'https://web.archive.org/web/20260701093000/https://example.com/',
      originalUrl: 'https://example.com/',
      checkedAt: '2026-08-01T00:00:00.000Z',
      pinnedAt: '2026-08-01T00:01:00.000Z',
      captureTimestamp: '2026-07-03T09:30:00.000Z'
    },
    {
      id: 'ref-2',
      captureId: 'cap-2',
      snapshotTimestamp: '2026-06-01T09:30:00.000Z',
      snapshotUrl: 'https://web.archive.org/web/20260601093000/https://example.com/b',
      originalUrl: 'https://example.com/b',
      checkedAt: '2026-08-01T00:00:00.000Z',
      pinnedAt: '2026-08-01T00:01:00.000Z',
      captureTimestamp: '2026-06-01T09:30:00.000Z'
    }
  ]

  it('unpins only the right-clicked reference and refreshes the export list', async () => {
    listCasePins.mockResolvedValue(PINS)
    const unpin = vi.fn(async () => {
      listCasePins.mockResolvedValue([PINS[0]])
      return true
    })
    fakeBridge({
      export: { preflight, generateReport },
      cases: { get: getCase },
      settings: { get: getSettings },
      wayback: { listForCase: listCasePins, unpin },
      onExportProgress
    })
    const onClose = vi.fn()
    renderDialog(onClose)
    const rows = await screen.findAllByTestId('export-pinned-wayback-row')
    fireEvent.contextMenu(rows[1])
    const menu = await screen.findByRole('menu', {
      name: 'Snapshot actions: 2026-06-01T09:30:00.000Z'
    })
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent)
    ).toEqual(['Unpin from case', 'Customize this menu…'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Unpin from case' }))
    await waitFor(() => expect(unpin).toHaveBeenCalledWith('ref-2'))
    await waitFor(() => expect(screen.getAllByTestId('export-pinned-wayback-row')).toHaveLength(1))
    expect(screen.getByTestId('export-pinned-wayback-row').textContent).toContain('2026-07-01')
    expect(onClose).not.toHaveBeenCalled()
  })

  it('lists the pinned Wayback snapshots the report will carry', async () => {
    listCasePins.mockResolvedValue(PINS)
    renderDialog()

    const block = await screen.findByTestId('export-pinned-wayback')
    expect(within(block).getAllByTestId('export-pinned-wayback-row')).toHaveLength(2)
    expect(block.textContent).toContain('2026-07-01 09:30 UTC')
    expect(block.textContent).toContain('2d before capture')
    // The boundary, stated in the dialog: a pin is a reference, not content.
    expect(block.textContent).toContain(
      'Listed as archive.org references. Snapshots are not packaged.'
    )
  })

  // An imported Case Archive can carry any text as the timestamp of a pin (#870).
  it.each([
    ['text that is not a date', 'not-a-date'],
    ['an empty string', '']
  ])('opens with a marked row for a pin whose stored timestamp is %s', async (_name, stored) => {
    listCasePins.mockResolvedValue([{ ...PINS[0], snapshotTimestamp: stored }, PINS[1]])
    renderDialog()

    const [bad, good, ...rest] = await screen.findAllByTestId('export-pinned-wayback-row')
    expect(rest).toEqual([])
    // The whole text of the row, so neither a ' UTC' suffix nor an interval can be there.
    expect(bad.textContent).toBe(`Invalid timestamp${stored}`)
    expect(within(bad).getByText('Invalid timestamp')).toBeDefined()
    expect(good.textContent).toBe('2026-06-01 09:30 UTC0m after capture')
    expect(screen.getByTestId('export-submit')).toBeDefined()
  })

  // jsdom does no layout, so the classes that truncate stand in for the width of the row.
  it('truncates a stored timestamp that is not a date, and keeps all of it in the title', async () => {
    const stored = 'x'.repeat(5000)
    listCasePins.mockResolvedValue([{ ...PINS[0], snapshotTimestamp: stored }])
    renderDialog()

    const value = await screen.findByTitle(stored)
    expect(value.textContent).toBe(stored)
    expect([...value.classList]).toEqual(expect.arrayContaining(['min-w-0', 'truncate']))
    expect(value.classList.contains('shrink-0')).toBe(false)
  })

  it.each([
    ['not-a-date', 'Invalid timestamp: not-a-date'],
    ['', 'Invalid timestamp'],
    ['   ', 'Invalid timestamp']
  ])('names the menu of a pin stored as "%s" and unpins it', async (stored, name) => {
    const unpin = vi.fn(async () => true)
    listCasePins.mockResolvedValue([{ ...PINS[0], snapshotTimestamp: stored }, PINS[1]])
    fakeBridge({
      export: { preflight, generateReport },
      cases: { get: getCase },
      settings: { get: getSettings },
      wayback: { listForCase: listCasePins, unpin },
      onExportProgress
    })
    renderDialog()

    const [bad] = await screen.findAllByTestId('export-pinned-wayback-row')
    fireEvent.contextMenu(bad)
    const menu = await screen.findByRole('menu', { name: `Snapshot actions: ${name}` })
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Unpin from case' }))
    await waitFor(() => expect(unpin).toHaveBeenCalledWith('ref-1'))
  })

  it('shows only the pins belonging to a scoped selection', async () => {
    listCasePins.mockResolvedValue(PINS)
    renderDialog(vi.fn(), ['cap-2'])

    const block = await screen.findByTestId('export-pinned-wayback')
    const rows = within(block).getAllByTestId('export-pinned-wayback-row')
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toContain('2026-06-01 09:30 UTC')
  })

  it('drops the pinned-snapshot block under Working Copy — there is no report', async () => {
    listCasePins.mockResolvedValue(PINS)
    renderDialog()

    await screen.findByTestId('export-pinned-wayback')
    fireEvent.click(screen.getByLabelText(WORKING))

    // The pins are unchanged; what changed is that this class carries no report
    // for them to be "included in", so the promise must not be on screen.
    expect(screen.queryByTestId('export-pinned-wayback')).toBeNull()
    expect(screen.getByRole<HTMLInputElement>('radio', { name: WORKING }).checked).toBe(true)

    fireEvent.click(screen.getByLabelText(EVIDENCE))
    expect(await screen.findByTestId('export-pinned-wayback')).toBeDefined()
  })

  it('renders no pinned-snapshot block when the case has none', async () => {
    renderDialog()

    await screen.findByTestId('export-scope-row')
    expect(screen.queryByTestId('export-pinned-wayback')).toBeNull()
  })

  it('shows the un-stamped capture warning before export', async () => {
    renderDialog()

    expect((await screen.findByTestId('export-trusted-time-notice')).textContent).toBe(
      '2 Captures will export without RFC 3161 trusted time.'
    )
    expect(preflight).toHaveBeenCalledWith('case-1', undefined)
  })

  it('exports the Evidence Package preset by default', async () => {
    renderDialog()

    fireEvent.click(screen.getByText('Export'))

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    const options = lastOptions(generateReport)
    expect(options.format).toBe('zip')
    expect(options.exportClass).toBe('evidence')
    expect(options.outputPath).toBe('Case One_evidence.zip')
    // The class and all five include toggles decide what lands in the package.
    expect(lastSelection(generateReport)).toEqual(FULL_SELECTION)
    // Whole-case export: no selection scope key at all, never [].
    expect('captureIds' in options).toBe(false)
  })

  // AC 1: presets map to the decided classes.
  it('maps the Working Copy preset to the working-copy class and a marked filename', async () => {
    renderDialog()

    fireEvent.click(screen.getByLabelText(WORKING))
    fireEvent.click(screen.getByText('Export'))

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    const options = lastOptions(generateReport)
    expect(lastSelection(generateReport)).toEqual(WORKING_SELECTION)
    expect(options.outputPath).toBe('Case One_working_copy.zip')
  })

  // The checkbox stands where a third preset stood, so it has to submit that preset's
  // selection and leave the Evidence Package the chosen choice.
  it('leaves Operator notes out of an Evidence Package from its checkbox', async () => {
    renderDialog()

    const leaveOut = screen.getByRole<HTMLInputElement>('checkbox', {
      name: 'Leave out Operator notes'
    })
    expect(leaveOut.checked).toBe(false)
    fireEvent.click(leaveOut)

    expect(leaveOut.checked).toBe(true)
    expect(screen.getByRole<HTMLInputElement>('radio', { name: EVIDENCE }).checked).toBe(true)
    expect(screen.getByText('Customise contents')).toBeDefined()
    fireEvent.click(screen.getByText('Export'))

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(lastSelection(generateReport)).toEqual(WITHOUT_NOTES_SELECTION)
    expect(lastOptions(generateReport).outputPath).toBe('Case One_evidence.zip')
  })

  it.each([
    ['Working Copy', WORKING],
    ['Case Archive', /^Case Archive/]
  ])('still leaves Operator notes out after a look at %s and back', async (_name, otherChoice) => {
    renderDialog()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Leave out Operator notes' }))

    fireEvent.click(screen.getByLabelText(otherChoice))
    fireEvent.click(screen.getByLabelText(EVIDENCE))

    expect(
      screen.getByRole<HTMLInputElement>('checkbox', { name: 'Leave out Operator notes' }).checked
    ).toBe(true)
    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(lastSelection(generateReport)).toEqual(WITHOUT_NOTES_SELECTION)
  })

  it('exports a Working Copy as its preset after notes were left out of the Evidence Package', async () => {
    renderDialog()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Leave out Operator notes' }))
    fireEvent.click(screen.getByLabelText(WORKING))
    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(lastSelection(generateReport)).toEqual(WORKING_SELECTION)
  })

  it('offers the checkbox under the Evidence Package only while it is the chosen choice', () => {
    renderDialog()

    fireEvent.click(screen.getByLabelText(WORKING))
    expect(screen.queryByRole('checkbox', { name: 'Leave out Operator notes' })).toBeNull()

    fireEvent.click(screen.getByLabelText(EVIDENCE))
    expect(
      screen.getByRole<HTMLInputElement>('checkbox', { name: 'Leave out Operator notes' }).checked
    ).toBe(false)
  })

  // The same item from the checklist, so the two controls cannot disagree.
  it('ticks the checkbox when Operator notes are unticked in the checklist', () => {
    renderDialog()

    fireEvent.click(screen.getByText('Customise contents'))
    fireEvent.click(screen.getByLabelText('Operator notes'))

    expect(
      screen.getByRole<HTMLInputElement>('checkbox', { name: 'Leave out Operator notes' }).checked
    ).toBe(true)
    expect(screen.getByRole<HTMLInputElement>('radio', { name: EVIDENCE }).checked).toBe(true)
    expect(screen.queryByText('Custom selection')).toBeNull()
  })

  // AC 1: custom detection works — toggling an item off a preset drops the
  // radio selection and flips the disclosure label.
  it('detects a custom selection when an item is toggled off a preset', async () => {
    renderDialog()

    fireEvent.click(screen.getByText('Customise contents'))
    fireEvent.click(screen.getByLabelText('Screenshots'))

    expect(screen.getByText('Custom selection')).toBeDefined()
    const radios = screen.getAllByRole('radio')
    expect(radios.some((r) => (r as HTMLInputElement).checked)).toBe(false)

    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(lastOptions(generateReport).include.screenshots).toBe(false)
  })

  // AC 1: Evidence Package invariants are not deselectable.
  it('renders Manifest and Certification always-on and not deselectable', async () => {
    renderDialog()

    fireEvent.click(screen.getByText('Customise contents'))
    const manifest = screen.getByLabelText('Manifest (always the full chain)') as HTMLInputElement
    const certification = screen.getByLabelText('Certification') as HTMLInputElement
    for (const invariant of [manifest, certification]) {
      expect(invariant.checked).toBe(true)
      expect(invariant.disabled).toBe(true)
      fireEvent.click(invariant)
      expect(invariant.checked).toBe(true)
    }
    // Still the Evidence Package preset: clicking the invariants changed nothing.
    expect(screen.getByText('Customise contents')).toBeDefined()
  })

  // #844: the evidence zip ships every page archive whatever the toggle says,
  // so the evidence class offers no unchecked state for the zip to contradict.
  it('renders Captures always-on in an evidence package and says why', async () => {
    renderDialog()

    fireEvent.click(screen.getByText('Customise contents'))
    const captures = screen.getByLabelText('Captures (page archives)') as HTMLInputElement
    expect(captures.checked).toBe(true)
    expect(captures.disabled).toBe(true)
    fireEvent.click(captures)
    expect(captures.checked).toBe(true)
    expect(screen.getByTestId('export-captures-invariant-note').textContent).toBe(
      'Always in an Evidence Package'
    )

    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(lastOptions(generateReport).include.captures).toBe(true)
  })

  // #887: the pinned-snapshot notice promises references that render inside
  // the exhibit modules, which drop out when captures are excluded. A custom
  // evidence export must therefore never reach the report with captures off.
  it('keeps the pinned-snapshot promise true in a custom evidence export', async () => {
    listCasePins.mockResolvedValue(PINS)
    renderDialog()

    await screen.findByTestId('export-pinned-wayback')
    fireEvent.click(screen.getByText('Customise contents'))
    for (const item of ['Screenshots', 'Operator notes', 'Integrity verification']) {
      fireEvent.click(screen.getByLabelText(item))
    }
    fireEvent.click(screen.getByLabelText('Captures (page archives)'))
    expect(screen.getByText('Custom selection')).toBeDefined()

    expect(screen.getByTestId('export-pinned-wayback').textContent).toContain(
      'Listed as archive.org references'
    )
    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    const options = lastOptions(generateReport)
    expect(options.exportClass).toBe('evidence')
    expect(options.include.captures).toBe(true)
  })

  // #887: a Working Copy may drop its page archives, and switching class from
  // there must not carry the unchecked box into the evidence package.
  it('does not carry an unchecked Captures from a Working Copy into an evidence package', async () => {
    listCasePins.mockResolvedValue(PINS)
    renderDialog()

    await screen.findByTestId('export-pinned-wayback')
    fireEvent.click(screen.getByLabelText(WORKING))
    fireEvent.click(screen.getByText('Customise contents'))
    const wcCaptures = screen.getByLabelText('Captures (page archives)') as HTMLInputElement
    expect(wcCaptures.disabled).toBe(false)
    fireEvent.click(wcCaptures)
    expect(wcCaptures.checked).toBe(false)
    expect(screen.queryByTestId('export-captures-invariant-note')).toBeNull()
    expect(screen.queryByTestId('export-pinned-wayback')).toBeNull()

    fireEvent.click(screen.getByLabelText(EVIDENCE))
    const captures = screen.getByLabelText('Captures (page archives)') as HTMLInputElement
    expect(captures.checked).toBe(true)
    expect(captures.disabled).toBe(true)
    expect(screen.getByTestId('export-pinned-wayback')).toBeDefined()

    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(lastOptions(generateReport).include.captures).toBe(true)
  })

  it('lets a Working Copy export leave its page archives out', async () => {
    renderDialog()

    fireEvent.click(screen.getByLabelText(WORKING))
    fireEvent.click(screen.getByText('Customise contents'))
    fireEvent.click(screen.getByLabelText('Captures (page archives)'))
    expect(screen.getByText('Custom selection')).toBeDefined()

    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    const options = lastOptions(generateReport)
    expect(options.exportClass).toBe('working-copy')
    expect(options.include.captures).toBe(false)
  })

  // Each class is described once, under its name. ADR-0010 has the Working Copy's label carry
  // the weight, so its line says what a recipient cannot do with one.
  it('describes each choice once, under its name, with its file type', () => {
    renderDialog()

    const choices = within(screen.getByRole('radiogroup', { name: 'Export as' }))
      .getAllByRole('radio')
      .map((radio) => radio.closest('label')?.textContent)
    expect(choices).toEqual([
      'Evidence Package.zipFor handing over. A recipient can check its integrity.',
      'Working Copy.zipFor your own use. No Certification, and a recipient cannot check it.',
      'Case Archive.birdbrainThe whole Case, to import into another installation.',
      'Single files, not an Evidence PackageNo Manifest or Certification, and a recipient cannot check these files.'
    ])
    for (const choice of [EVIDENCE, WORKING, ARCHIVE]) {
      fireEvent.click(screen.getByLabelText(choice))
      expect(screen.queryByTestId('export-custody-card')).toBeNull()
      expect(screen.queryByTestId('export-working-copy-notice')).toBeNull()
    }
  })

  it('offers a Working Copy no Certification and no verification row', () => {
    renderDialog()

    fireEvent.click(screen.getByLabelText(WORKING))
    // The invariant rows do not exist for a Working Copy — there is no
    // Manifest or Certification to render as always-on.
    fireEvent.click(screen.getByText('Customise contents'))
    expect(screen.queryByLabelText('Certification')).toBeNull()
    expect(screen.queryByLabelText('Integrity verification')).toBeNull()
  })

  it('threads the purpose-or-authority text into the export options, trimmed', async () => {
    renderDialog()

    fireEvent.change(screen.getByPlaceholderText(/Disclosure under/), {
      target: { value: '  Disclosure under CPS request 2026/114  ' }
    })
    fireEvent.click(screen.getByText('Export'))

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(lastOptions(generateReport).purposeOrAuthority).toBe(
      'Disclosure under CPS request 2026/114'
    )
  })

  it('omits purposeOrAuthority entirely when the field is blank', async () => {
    renderDialog()

    fireEvent.click(screen.getByText('Export'))

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect('purposeOrAuthority' in lastOptions(generateReport)).toBe(false)
  })

  it('shows the demonstration-case notice only for a demo case', async () => {
    getCase.mockResolvedValue({ ...CASE, isDemo: true })
    renderDialog()

    expect((await screen.findByTestId('export-demo-notice')).textContent).toBe(
      'Demonstration Case: the Captures it was seeded with are fixture data, not evidence. An Evidence Package and a Working Copy say so.'
    )

    cleanup()
    getCase.mockResolvedValue(CASE)
    renderDialog()
    await screen.findByTestId('export-trusted-time-notice')
    expect(screen.queryByTestId('export-demo-notice')).toBeNull()
  })

  it('states the whole-case scope from the preflight count', async () => {
    renderDialog()

    await waitFor(() =>
      expect(screen.getByTestId('export-scope-row').textContent).toBe('Whole Case · 3 Captures')
    )
    expect(screen.getByRole('heading', { name: 'Export Case One' })).toBeDefined()
  })

  it('states a selection scope, the manifest note, and passes captureIds through', async () => {
    renderDialog(vi.fn(), ['cap-1', 'cap-2'])

    expect(screen.getByRole('heading', { name: 'Export 2 Captures' })).toBeDefined()
    expect(screen.getByTestId('export-scope-row').textContent).toBe('Selection from Case One')
    expect(screen.getByTestId('export-scope-manifest-note').textContent).toBe(
      'The full Manifest chain is included.'
    )

    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    expect(lastOptions(generateReport).captureIds).toEqual(['cap-1', 'cap-2'])
  })

  // A Working Copy ships no Manifest, so the chain note would be untrue of one.
  it('drops the manifest note for a Working Copy selection export', () => {
    renderDialog(vi.fn(), ['cap-1'])
    expect(screen.getByTestId('export-scope-manifest-note')).toBeDefined()
    fireEvent.click(screen.getByLabelText(WORKING))

    expect(screen.getByRole('heading', { name: 'Export 1 Capture' })).toBeDefined()
    expect(screen.getByTestId('export-scope-row').textContent).toBe('Selection from Case One')
    expect(screen.queryByTestId('export-scope-manifest-note')).toBeNull()
  })

  it('renders the live step and percent from export progress events', async () => {
    const gate = deferred<ExportResult>()
    generateReport.mockReturnValue(gate.promise)
    renderDialog()

    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(onExportProgress).toHaveBeenCalled())

    act(() => {
      progressCb?.({ caseId: 'case-1', step: 'Verifying capture 2 of 3...', percent: 30 })
    })

    expect(await screen.findByText('Verifying capture 2 of 3...')).toBeDefined()
    expect(screen.getByText('30%')).toBeDefined()

    gate.resolve({ canceled: false, filePath: 'Case_One_evidence.zip' })
  })

  it('ignores progress events for other cases', async () => {
    const gate = deferred<ExportResult>()
    generateReport.mockReturnValue(gate.promise)
    renderDialog()

    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(onExportProgress).toHaveBeenCalled())

    act(() => {
      progressCb?.({ caseId: 'other-case', step: 'Should not show', percent: 99 })
    })

    expect(screen.queryByText('Should not show')).toBeNull()
    gate.resolve({ canceled: false, filePath: 'Case_One_evidence.zip' })
  })

  // The mock's completion (Birdbrain.dc.html 6160): the dialog closes and a
  // toast names what was written and where, in place of an in-dialog panel.
  it('closes and raises an Export written toast naming the class and path', async () => {
    const onClose = vi.fn()
    renderDialog(onClose)

    fireEvent.click(screen.getByText('Export'))

    await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
    const [title, opts] = notifySuccess.mock.calls[0]
    expect(title).toBe('Export written')
    expect(opts.description).toBe('Evidence Package · Case_One_evidence.zip')
    expect(opts.action.label).toBe('Show in folder')
    expect(onClose).toHaveBeenCalledOnce()
    // Held on the progress view while the dialog animates out, never the form.
    expect(screen.getByText('Exporting Case One')).toBeDefined()
    expect(screen.queryByTestId('export-submit')).toBeNull()

    opts.action.onClick()
    expect(showItemInFolder).toHaveBeenCalledWith('Case_One_evidence.zip')
    expect(openPath).not.toHaveBeenCalled()
  })

  it('names a Working Copy as such in the toast', async () => {
    generateReport.mockResolvedValue({
      canceled: false,
      filePath: '/out/Case_One_working_copy.zip'
    })
    renderDialog()

    fireEvent.click(screen.getByLabelText(WORKING))
    fireEvent.click(screen.getByText('Export'))

    await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
    const [title, opts] = notifySuccess.mock.calls[0]
    expect(title).toBe('Export written')
    expect(opts.description).toBe('Working Copy · /out/Case_One_working_copy.zip')
    expect(opts.action.label).toBe('Show in folder')
    opts.action.onClick()
    expect(showItemInFolder).toHaveBeenCalledWith('/out/Case_One_working_copy.zip')
  })

  it('reports a failed reveal from the toast action instead of dropping it', async () => {
    showItemInFolder.mockRejectedValue(new Error('no such directory'))
    renderDialog()

    fireEvent.click(screen.getByText('Export'))
    await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
    notifySuccess.mock.calls[0][1].action.onClick()

    await waitFor(() => expect(notifyError).toHaveBeenCalledOnce())
    expect(notifyError.mock.calls[0][0]).toBe("Couldn't show the file in its folder.")
  })

  // UI pass finding: Close mid-run left the export going with no completion
  // signal at all. The dialog now says when the run continues, and the toast
  // still arrives after the dialog has unmounted.
  it('still raises the toast when the dialog was closed mid-run', async () => {
    const gate = deferred<ExportResult>()
    generateReport.mockReturnValue(gate.promise)
    const onClose = vi.fn()
    const { unmount } = renderDialog(onClose)

    expect(screen.queryByText(/if you close this/i)).toBeNull()
    fireEvent.click(screen.getByText('Export'))
    expect((await screen.findByTestId('export-close-note')).textContent).toBe(
      'If you close this, the export continues unless it needs to ask about an annotation.'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledOnce()
    unmount()

    await act(async () => {
      gate.resolve({ canceled: false, filePath: 'Case_One_evidence.zip' })
    })

    await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
    expect(notifySuccess.mock.calls[0][0]).toBe('Export written')
    expect(onClose).toHaveBeenCalledOnce()
  })

  // Review finding on #1578: both parents pass a plain setter, so a first run
  // finishing after Close used to close the window the operator had reopened.
  it('leaves a reopened dialog open when the earlier export finishes', async () => {
    const gate = deferred<ExportResult>()
    generateReport.mockReturnValueOnce(gate.promise)
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
    })
    function Host() {
      const [open, setOpen] = useState(true)
      return (
        <QueryClientProvider client={client}>
          <button onClick={() => setOpen(true)}>Reopen</button>
          {open && (
            <ExportDialog caseId="case-1" caseName="Case One" onClose={() => setOpen(false)} />
          )}
        </QueryClientProvider>
      )
    }
    render(<Host />)

    fireEvent.click(screen.getByText('Export'))
    await screen.findByTestId('export-close-note')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByText('Exporting Case One')).toBeNull()
    fireEvent.click(screen.getByText('Reopen'))
    expect(await screen.findByText('Export Case One')).toBeDefined()

    await act(async () => {
      gate.resolve({ canceled: false, filePath: 'Case_One_evidence.zip' })
    })

    await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
    expect(screen.getByText('Export Case One')).toBeDefined()
  })

  it('returns to the form when the save dialog is canceled (no false success)', async () => {
    generateReport.mockResolvedValue({ canceled: true } satisfies ExportResult)
    const onClose = vi.fn()
    renderDialog(onClose)

    fireEvent.click(screen.getByText('Export'))

    await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('Export')).toBeDefined())
    expect(notifySuccess).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('surfaces an error and offers retry', async () => {
    generateReport.mockRejectedValueOnce(new Error('disk full'))
    renderDialog()

    fireEvent.click(screen.getByText('Export'))

    expect(await screen.findByText(/disk full/)).toBeDefined()
    expect(screen.getByText('Try again')).toBeDefined()
    expect(notifySuccess).not.toHaveBeenCalled()
  })

  describe('Case Archive', () => {
    function chooseArchive() {
      fireEvent.click(screen.getByLabelText(ARCHIVE))
    }

    it('hides the contents, the purpose field and the Trusted Time notice, which do not apply', async () => {
      listCasePins.mockResolvedValue(PINS)
      renderDialog()
      await screen.findByTestId('export-trusted-time-notice')
      await screen.findByTestId('export-pinned-wayback')
      expect(screen.getByText('Customise contents')).toBeDefined()
      expect(screen.getByPlaceholderText(/Disclosure under/)).toBeDefined()

      chooseArchive()

      expect(screen.getByRole<HTMLInputElement>('radio', { name: ARCHIVE }).checked).toBe(true)
      expect(screen.getByRole<HTMLInputElement>('radio', { name: EVIDENCE }).checked).toBe(false)
      expect(screen.queryByText('Customise contents')).toBeNull()
      expect(screen.queryByPlaceholderText(/Disclosure under/)).toBeNull()
      expect(screen.queryByTestId('export-trusted-time-notice')).toBeNull()
      expect(screen.queryByTestId('export-pinned-wayback')).toBeNull()
      expect(screen.queryByRole('checkbox')).toBeNull()

      fireEvent.click(screen.getByLabelText(EVIDENCE))
      expect(screen.getByText('Customise contents')).toBeDefined()
      expect(screen.getByTestId('export-trusted-time-notice')).toBeDefined()
    })

    it('exports the Case Archive, raises its notice and closes', async () => {
      const onClose = vi.fn()
      renderDialog(onClose)
      chooseArchive()

      fireEvent.click(screen.getByTestId('export-submit'))

      await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
      expect(exportArchive).toHaveBeenCalledWith('case-1', undefined)
      expect(generateReport).not.toHaveBeenCalled()
      const [title, opts] = notifySuccess.mock.calls[0]
      expect(title).toBe('Case Archive saved')
      expect(opts.description).toBe(ARCHIVE_PATH)
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      // The progress view is what shows once the dialog has been told to close.
      expect(screen.getByText('Exporting Case One')).toBeDefined()
      expect(screen.queryByTestId('export-submit')).toBeNull()
      expect(archiveListeners.size).toBe(0)
    })

    it('shows the archive export step by step, for its own Case only', async () => {
      const gate = deferred<ArchiveExportResult>()
      exportArchive.mockReturnValue(gate.promise)
      renderDialog()
      chooseArchive()
      expect(screen.queryByText(/if you close this/i)).toBeNull()

      fireEvent.click(screen.getByTestId('export-submit'))

      expect(await screen.findByText('Preparing archive…')).toBeDefined()
      expect(screen.getByTestId('export-close-note').textContent).toBe(
        'The export continues if you close this.'
      )
      sendArchiveProgress({ caseId: 'case-1', step: 'Bundling captures...', percent: 55 })
      expect(screen.getByText('Bundling captures...')).toBeDefined()
      expect(screen.getByText('55%')).toBeDefined()
      sendArchiveProgress({ caseId: 'other-case', step: 'Should not show', percent: 99 })
      expect(screen.queryByText('Should not show')).toBeNull()

      await act(async () => gate.resolve({ canceled: false, filePath: ARCHIVE_PATH }))
    })

    it('returns to the form when the save dialog is cancelled', async () => {
      exportArchive.mockResolvedValue({ canceled: true } satisfies ArchiveExportResult)
      const onClose = vi.fn()
      renderDialog(onClose)
      chooseArchive()

      fireEvent.click(screen.getByTestId('export-submit'))

      await waitFor(() => expect(exportArchive).toHaveBeenCalledOnce())
      expect((await screen.findByTestId('export-submit')).textContent).toBe('Export')
      expect(screen.getByRole<HTMLInputElement>('radio', { name: ARCHIVE }).checked).toBe(true)
      expect(notifySuccess).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      expect(screen.queryByTestId('export-error')).toBeNull()
    })

    it('shows a failure in the dialog, keeps it for the Case, and clears it on a retry', async () => {
      exportArchive.mockRejectedValueOnce(new Error('disk full'))
      const onClose = vi.fn()
      renderDialog(onClose)
      chooseArchive()

      fireEvent.click(screen.getByTestId('export-submit'))

      expect((await screen.findByTestId('export-error')).textContent).toBe('Error: disk full')
      expect(screen.getByTestId('export-submit').textContent).toBe('Try again')
      expect(onClose).not.toHaveBeenCalled()
      expect(notifySuccess).not.toHaveBeenCalled()
      // Kept outside the dialog, where the Case menu shows it until it is dismissed.
      expect(useCaseExports.getState().failed).toEqual({
        'case-1': { message: 'disk full', encrypted: false }
      })
      // It is the archive's failure, so it does not show against another choice.
      fireEvent.click(screen.getByLabelText(EVIDENCE))
      expect(screen.queryByTestId('export-error')).toBeNull()
      expect(screen.getByTestId('export-submit').textContent).toBe('Export')

      chooseArchive()
      fireEvent.click(screen.getByTestId('export-submit'))

      await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
      expect(useCaseExports.getState().failed).toEqual({})
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    })

    it('keeps exporting, and still raises the notice, after the dialog is closed', async () => {
      const gate = deferred<ArchiveExportResult>()
      exportArchive.mockReturnValue(gate.promise)
      const onClose = vi.fn()
      const { unmount } = renderDialog(onClose)
      chooseArchive()
      fireEvent.click(screen.getByTestId('export-submit'))
      await screen.findByTestId('export-close-note')

      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
      expect(onClose).toHaveBeenCalledOnce()
      unmount()
      // The run and its listener belong to the Case, so both are still there.
      expect(useCaseExports.getState().pending['case-1']).toBeDefined()
      expect(archiveListeners.size).toBe(1)
      sendArchiveProgress({ caseId: 'case-1', step: 'Bundling captures...', percent: 55 })
      expect(useCaseExports.getState().pending['case-1']).toEqual({
        step: 'Bundling captures...',
        percent: 55
      })

      await act(async () => gate.resolve({ canceled: false, filePath: ARCHIVE_PATH }))

      await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
      expect(notifySuccess.mock.calls[0][0]).toBe('Case Archive saved')
      expect(useCaseExports.getState().pending).toEqual({})
      expect(archiveListeners.size).toBe(0)
      expect(onClose).toHaveBeenCalledOnce()
    })

    it('keeps a failure for the Case when the dialog was closed before it failed', async () => {
      const gate = deferred<ArchiveExportResult>()
      exportArchive.mockReturnValue(gate.promise)
      const { unmount } = renderDialog()
      chooseArchive()
      fireEvent.click(screen.getByTestId('export-submit'))
      await screen.findByTestId('export-close-note')
      unmount()

      await act(async () => gate.reject(new Error('disk full')))

      await waitFor(() =>
        expect(useCaseExports.getState().failed).toEqual({
          'case-1': { message: 'disk full', encrypted: false }
        })
      )
      expect(useCaseExports.getState().pending).toEqual({})
    })

    // An export still running for the Case shows when the choice is made again, so a second
    // cannot start beside it. The other choices are free to export meanwhile.
    it('shows a Case Archive export already running for the Case in place of a second start', () => {
      useCaseExports.setState({
        pending: { 'case-1': { step: 'Bundling captures...', percent: 55 } },
        failed: {}
      })
      renderDialog()
      expect(screen.getByTestId('export-submit')).toBeDefined()

      chooseArchive()

      expect(screen.getByText('Bundling captures...')).toBeDefined()
      expect(screen.getByText('55%')).toBeDefined()
      expect(screen.queryByTestId('export-submit')).toBeNull()
      expect(exportArchive).not.toHaveBeenCalled()
    })

    // A Case Archive holds the whole Case, so a selection cannot be exported as one.
    it('is disabled for a selection, with the reason under its name', () => {
      renderDialog(vi.fn(), ['cap-1', 'cap-2'])

      const radio = screen.getByRole<HTMLInputElement>('radio', { name: ARCHIVE })
      expect(radio.disabled).toBe(true)
      const reason = document.getElementById(radio.getAttribute('aria-describedby') ?? '')
      expect(reason?.textContent).toBe('For the whole Case only. Not available for a selection.')
      expect(radio.checked).toBe(false)
      expect(screen.getByRole<HTMLInputElement>('radio', { name: EVIDENCE }).checked).toBe(true)
      expect(screen.getByRole<HTMLInputElement>('radio', { name: WORKING }).disabled).toBe(false)
    })

    // A passphrase on the archive (#418, ADR-0071).
    describe('encrypted with a passphrase', () => {
      const PASSPHRASE = '  brass anchor  tidal maple '
      const encryption = () => screen.getByRole('switch', { name: 'Encrypt with a passphrase' })
      const first = () => screen.getByLabelText<HTMLInputElement>('Passphrase')
      const second = () => screen.getByLabelText<HTMLInputElement>('Repeat the passphrase')
      const enter = (field: HTMLElement, value: string) =>
        fireEvent.change(field, { target: { value } })
      const submit = () => fireEvent.click(screen.getByTestId('export-submit'))

      it('is offered for a Case Archive only, and is off at first', () => {
        renderDialog()
        expect(screen.queryByText('Encrypt with a passphrase')).toBeNull()

        chooseArchive()

        expect(encryption().getAttribute('aria-checked')).toBe('false')
        expect(screen.queryByLabelText('Passphrase')).toBeNull()
        fireEvent.click(screen.getByLabelText(FILES))
        expect(screen.queryByText('Encrypt with a passphrase')).toBeNull()
      })

      it('says beside the fields that a lost passphrase cannot be recovered', () => {
        renderDialog()
        chooseArchive()
        fireEvent.click(encryption())

        expect(first().type).toBe('password')
        expect(second().type).toBe('password')
        const describing = (first().getAttribute('aria-describedby') ?? '')
          .split(' ')
          .map((id) => document.getElementById(id)?.textContent)
        expect(describing).toContain(
          'Birdbrain cannot recover a lost passphrase. Without it, nobody can open this file.'
        )
        // The file the export will write.
        expect(screen.getByText('.birdbrain.age')).toBeDefined()
      })

      it('exports with the passphrase exactly as it was typed', async () => {
        const onClose = vi.fn()
        renderDialog(onClose)
        chooseArchive()
        fireEvent.click(encryption())
        enter(first(), PASSPHRASE)
        enter(second(), PASSPHRASE)

        submit()

        await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
        expect(exportArchive).toHaveBeenCalledExactlyOnceWith('case-1', PASSPHRASE)
        expect(JSON.stringify(notifySuccess.mock.calls)).not.toContain(PASSPHRASE.trim())
        expect(JSON.stringify(useCaseExports.getState())).not.toContain(PASSPHRASE.trim())
      })

      it.each(['', PASSPHRASE])('exports nothing without one, with "%s" repeated', (repeated) => {
        renderDialog()
        chooseArchive()
        fireEvent.click(encryption())
        enter(second(), repeated)
        expect(screen.queryByRole('alert')).toBeNull()

        submit()

        expect(exportArchive).not.toHaveBeenCalled()
        expect(screen.getByRole('alert').textContent).toBe('Enter a passphrase.')
        expect(first().getAttribute('aria-invalid')).toBe('true')
        expect(document.activeElement).toBe(first())
      })

      // The last pair differs by one space, which is part of a passphrase.
      it.each([
        ['nothing in the second field', PASSPHRASE, ''],
        ['another word', PASSPHRASE, 'brass anchor tidal elm'],
        ['one space fewer', PASSPHRASE, PASSPHRASE.trimEnd()]
      ])('exports nothing with %s, until the two match', async (_name, one, two) => {
        renderDialog()
        chooseArchive()
        fireEvent.click(encryption())
        enter(first(), one)
        enter(second(), two)

        submit()

        expect(exportArchive).not.toHaveBeenCalled()
        const problem = screen.getByRole('alert')
        expect(problem.textContent).toBe('The two passphrases do not match.')
        expect(second().getAttribute('aria-invalid')).toBe('true')
        expect(second().getAttribute('aria-describedby')).toBe(problem.id)
        // Outside the form that scrolls, where a small window still shows it.
        expect(screen.getByTestId('export-form-scroll').contains(problem)).toBe(false)
        expect(document.activeElement).toBe(second())

        enter(first(), PASSPHRASE)
        enter(second(), PASSPHRASE)
        expect(screen.queryByRole('alert')).toBeNull()
        submit()
        await waitFor(() =>
          expect(exportArchive).toHaveBeenCalledExactlyOnceWith('case-1', PASSPHRASE)
        )
      })

      it('forgets the passphrase and exports without one once switched off', async () => {
        renderDialog()
        chooseArchive()
        fireEvent.click(encryption())
        enter(first(), PASSPHRASE)
        submit()
        expect(screen.getByRole('alert')).toBeDefined()

        fireEvent.click(encryption())
        expect(screen.queryByLabelText('Passphrase')).toBeNull()
        fireEvent.click(encryption())
        expect(first().value).toBe('')
        expect(second().value).toBe('')
        expect(screen.queryByRole('alert')).toBeNull()
        fireEvent.click(encryption())
        submit()

        await waitFor(() =>
          expect(exportArchive).toHaveBeenCalledExactlyOnceWith('case-1', undefined)
        )
      })

      it('keeps the passphrase for another try after the save box is closed', async () => {
        exportArchive.mockResolvedValueOnce({ canceled: true } satisfies ArchiveExportResult)
        renderDialog()
        chooseArchive()
        fireEvent.click(encryption())
        enter(first(), PASSPHRASE)
        enter(second(), PASSPHRASE)
        submit()
        await waitFor(() => expect(exportArchive).toHaveBeenCalledOnce())
        await screen.findByTestId('export-submit')

        expect(first().value).toBe(PASSPHRASE)
        submit()

        await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
        expect(exportArchive).toHaveBeenLastCalledWith('case-1', PASSPHRASE)
      })

      // An encrypted export whose dialog closed while it ran, and which then failed.
      async function failAfterClosing() {
        const gate = deferred<ArchiveExportResult>()
        exportArchive.mockReturnValueOnce(gate.promise)
        const { unmount } = renderDialog()
        chooseArchive()
        fireEvent.click(encryption())
        enter(first(), PASSPHRASE)
        enter(second(), PASSPHRASE)
        submit()
        await screen.findByTestId('export-close-note')
        unmount()
        await act(async () => gate.reject(new Error('disk full')))
        await waitFor(() => expect(useCaseExports.getState().failed['case-1']).toBeDefined())
      }

      it('asks for the passphrase again after a failure that came once the dialog had closed', async () => {
        await failAfterClosing()
        expect(useCaseExports.getState().failed).toEqual({
          'case-1': { message: 'disk full', encrypted: true }
        })

        renderDialog()
        chooseArchive()

        expect(screen.getByTestId('export-error').textContent).toBe('Error: disk full')
        expect(encryption().getAttribute('aria-checked')).toBe('true')
        expect(first().value).toBe('')
        expect(second().value).toBe('')
        expect(screen.getByText('.birdbrain.age')).toBeDefined()

        expect(screen.getByTestId('export-submit').textContent).toBe('Try again')
        submit()
        expect(exportArchive).toHaveBeenCalledOnce()
        expect(screen.getByRole('alert').textContent).toBe('Enter a passphrase.')

        enter(first(), PASSPHRASE)
        enter(second(), PASSPHRASE)
        submit()
        await waitFor(() => expect(exportArchive).toHaveBeenCalledTimes(2))
        expect(exportArchive).toHaveBeenLastCalledWith('case-1', PASSPHRASE)
      })

      it('lets that switch be turned off, which exports without a passphrase', async () => {
        await failAfterClosing()
        renderDialog()
        chooseArchive()

        fireEvent.click(encryption())

        expect(encryption().getAttribute('aria-checked')).toBe('false')
        submit()
        await waitFor(() => expect(exportArchive).toHaveBeenCalledTimes(2))
        expect(exportArchive).toHaveBeenLastCalledWith('case-1', undefined)
      })

      it('does not show the last failure beside a passphrase to correct', async () => {
        exportArchive.mockRejectedValueOnce(new Error('disk full'))
        renderDialog()
        chooseArchive()
        fireEvent.click(encryption())
        enter(first(), PASSPHRASE)
        enter(second(), PASSPHRASE)
        submit()
        expect((await screen.findByTestId('export-error')).textContent).toBe('Error: disk full')

        enter(second(), 'brass anchor tidal elm')
        submit()

        expect(screen.getByRole('alert').textContent).toBe('The two passphrases do not match.')
        expect(screen.queryByTestId('export-error')).toBeNull()
        expect(exportArchive).toHaveBeenCalledOnce()
      })

      it('says nothing of the passphrase while it is typed, until the next press', () => {
        renderDialog()
        chooseArchive()
        fireEvent.click(encryption())
        submit()
        expect(screen.getByRole('alert').textContent).toBe('Enter a passphrase.')

        enter(first(), 'b')
        expect(screen.queryByRole('alert')).toBeNull()
        expect(second().getAttribute('aria-invalid')).toBeNull()

        submit()
        expect(screen.getByRole('alert').textContent).toBe('The two passphrases do not match.')
        enter(second(), 'x')
        expect(screen.queryByRole('alert')).toBeNull()
        expect(exportArchive).not.toHaveBeenCalled()
      })

      it('leaves no passphrase in the other exports', async () => {
        renderDialog()
        chooseArchive()
        fireEvent.click(encryption())
        enter(first(), PASSPHRASE)
        fireEvent.click(screen.getByLabelText(EVIDENCE))

        submit()

        await waitFor(() => expect(generateReport).toHaveBeenCalledOnce())
        expect(JSON.stringify(generateReport.mock.calls)).not.toContain(PASSPHRASE.trim())
        expect(exportArchive).not.toHaveBeenCalled()
      })
    })
  })

  describe('Files', () => {
    const SELECTOR = { id: 's1', name: 'Acme mentions' }
    const filesRadio = () => screen.getByRole<HTMLInputElement>('radio', { name: FILES })
    const renderSelector = (onClose = vi.fn()) =>
      renderDialog(onClose, ['cap-1', 'cap-2'], { selector: SELECTOR, startWithFiles: true })
    const reasonOf = (radio: HTMLElement) =>
      document.getElementById(radio.getAttribute('aria-describedby') ?? '')?.textContent

    it('is offered for the whole Case and for a Selector, and not for other selections', () => {
      renderDialog()
      expect(filesRadio().checked).toBe(false)
      expect(screen.getByRole<HTMLInputElement>('radio', { name: EVIDENCE }).checked).toBe(true)
      cleanup()

      renderDialog(vi.fn(), ['cap-1'], { selector: SELECTOR })
      expect(filesRadio().checked).toBe(false)
      cleanup()

      renderDialog(vi.fn(), ['cap-1'], { startWithFiles: true })
      expect(screen.queryByRole('radio', { name: FILES })).toBeNull()
      expect(screen.queryByText('or')).toBeNull()
      expect(screen.getByRole<HTMLInputElement>('radio', { name: EVIDENCE }).checked).toBe(true)
      expect(matchCounts).toHaveBeenCalledTimes(2)
    })

    it('opens on the matches of one Selector, named by the Selector', async () => {
      renderSelector()

      expect(filesRadio().checked).toBe(true)
      expect(await screen.findByLabelText('Matches · 4 rows')).toBeDefined()
      expect(screen.getByTestId('export-files-matches').textContent).toBe('Matches · 4 rowsCSV')
      expect(screen.getByRole('heading', { name: 'Export Acme mentions' })).toBeDefined()
      expect(screen.getByTestId('export-scope-row').textContent).toBe(
        'Selector · 2 Captures from Case One'
      )
      expect(screen.getByTestId('export-submit').textContent).toBe('Save 1 file')
    })

    it('counts the matches of every Selector for the whole Case, and one row as one', async () => {
      renderDialog(vi.fn(), undefined, { startWithFiles: true })
      expect(await screen.findByLabelText('Matches · 11 rows')).toBeDefined()
      cleanup()

      matchCounts.mockResolvedValue({ s2: 1 })
      renderDialog(vi.fn(), undefined, { startWithFiles: true })
      expect(await screen.findByLabelText('Matches · 1 row')).toBeDefined()
    })

    it.each([
      ['a Selector', ['cap-1'], SELECTOR, 'This Selector has no matches to save.'],
      ['the whole Case', undefined, undefined, 'This Case has no matches to save.']
    ])('is held with its reason when %s has no matches', async (_name, ids, selector, reason) => {
      // Another Selector's matches do not count for this one.
      matchCounts.mockResolvedValue(selector ? { s2: 7 } : {})
      renderDialog(vi.fn(), ids, { selector, startWithFiles: true })

      await waitFor(() => expect(filesRadio().disabled).toBe(true))
      expect(filesRadio().checked).toBe(false)
      expect(reasonOf(filesRadio())).toBe(reason)
      expect(screen.queryByTestId('export-files-matches')).toBeNull()
      // Nothing is chosen in its place, so nothing else can be exported by the same press.
      const submit = () => screen.getByTestId<HTMLButtonElement>('export-submit')
      expect(submit().disabled).toBe(true)
      for (const choice of [EVIDENCE, WORKING, ARCHIVE]) {
        expect(screen.getByRole<HTMLInputElement>('radio', { name: choice }).checked).toBe(false)
      }

      fireEvent.click(screen.getByLabelText(EVIDENCE))
      expect(submit().disabled).toBe(false)
      fireEvent.click(submit())
      await waitFor(() => expect(generateReport).toHaveBeenCalledOnce())
      expect(exportMatches).not.toHaveBeenCalled()
    })

    it('shows no number and stays open to choose while the count is read, and when it fails', async () => {
      const gate = deferred<Record<string, number>>()
      matchCounts.mockReturnValue(gate.promise)
      renderSelector()
      expect(screen.getByLabelText('Matches')).toBeDefined()

      await act(async () => gate.reject(new Error('locked')))

      expect(screen.getByLabelText('Matches')).toBeDefined()
      expect(filesRadio().disabled).toBe(false)
      fireEvent.click(screen.getByTestId('export-submit'))
      await waitFor(() => expect(exportMatches).toHaveBeenCalledOnce())
    })

    // Signals reads the counts before the dialog opens, and they stay fresh for 30 seconds.
    it('reads a cached count again, and is not held by it when that read fails', async () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: 30_000 } }
      })
      client.setQueryData(selectorMatchCountsQueryOptions('case-1').queryKey, { s1: 0 })
      const gate = deferred<Record<string, number>>()
      matchCounts.mockReturnValue(gate.promise)
      renderDialog(vi.fn(), ['cap-1'], { selector: SELECTOR, startWithFiles: true }, client)
      expect(filesRadio().disabled).toBe(true)

      await act(async () => gate.reject(new Error('locked')))

      await waitFor(() => expect(filesRadio().disabled).toBe(false))
      expect(filesRadio().checked).toBe(true)
      expect(screen.getByTestId('export-files-matches').textContent).toBe('MatchesCSV')
      expect(screen.getByTestId<HTMLButtonElement>('export-submit').disabled).toBe(false)
    })

    it('hides what only a package has, and brings it back with the package', async () => {
      listCasePins.mockResolvedValue(PINS)
      preflight.mockResolvedValue({
        ...PREFLIGHT,
        deletedCaptures: { status: 'read', count: 2, sites: [{ site: 'a.example', count: 2 }] }
      })
      renderDialog(vi.fn(), ['cap-1'], { selector: SELECTOR })
      const packageOnly = [
        'export-trusted-time-notice',
        'export-pinned-wayback',
        'export-deleted-captures-notice',
        'export-scope-manifest-note'
      ]
      for (const id of packageOnly) expect(await screen.findByTestId(id)).toBeDefined()
      expect(screen.getAllByRole('switch').length).toBeGreaterThan(0)

      fireEvent.click(screen.getByLabelText(FILES))

      for (const id of packageOnly) expect(screen.queryByTestId(id)).toBeNull()
      expect(screen.queryByText('Customise contents')).toBeNull()
      expect(screen.queryByRole('switch')).toBeNull()
      expect(screen.queryByPlaceholderText(/Disclosure under/)).toBeNull()

      fireEvent.click(screen.getByLabelText(EVIDENCE))
      for (const id of packageOnly) expect(screen.getByTestId(id)).toBeDefined()
      expect(screen.queryByTestId('export-files-matches')).toBeNull()
    })

    it('does not claim that a CSV says it is from a demonstration Case', async () => {
      getCase.mockResolvedValue({ ...CASE, isDemo: true })
      renderSelector()

      expect((await screen.findByTestId('export-demo-notice')).textContent).toBe(
        'Demonstration Case: the Captures it was seeded with are fixture data, not evidence.'
      )
    })

    it('saves the matches of its Selector, says the file is no package, and closes', async () => {
      const onClose = vi.fn()
      renderSelector(onClose)
      await screen.findByLabelText('Matches · 4 rows')

      fireEvent.click(screen.getByTestId('export-submit'))

      await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
      expect(exportMatches).toHaveBeenCalledExactlyOnceWith('case-1', 's1')
      expect(generateReport).not.toHaveBeenCalled()
      expect(exportArchive).not.toHaveBeenCalled()
      const [title, opts] = notifySuccess.mock.calls[0]
      expect(title).toBe('Saved 1 file')
      expect(opts.description).toBe(
        `Not an Evidence Package: no Manifest or Certification. ${CSV_PATH}`
      )
      // A sentence is shown whole; a notice cuts any other subtitle to one line.
      expect(opts.wrap).toBe(true)
      opts.action.onClick()
      expect(showItemInFolder).toHaveBeenCalledWith(CSV_PATH)
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
      expect(screen.queryByTestId('export-submit')).toBeNull()
    })

    it('saves every match for the whole Case', async () => {
      renderDialog()
      fireEvent.click(screen.getByLabelText(FILES))
      fireEvent.click(screen.getByTestId('export-submit'))
      await waitFor(() =>
        expect(exportMatches).toHaveBeenCalledExactlyOnceWith('case-1', undefined)
      )
    })

    it('returns to the form and says nothing was saved when the save box is closed', async () => {
      exportMatches.mockResolvedValueOnce({ exported: false })
      const onClose = vi.fn()
      renderSelector(onClose)

      fireEvent.click(screen.getByTestId('export-submit'))

      expect((await screen.findByRole('status')).textContent).toBe(
        'Nothing saved. You closed the save box.'
      )
      expect(screen.getByTestId('export-submit').textContent).toBe('Save 1 file')
      expect(filesRadio().checked).toBe(true)
      expect(notifySuccess).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()

      // It is about Files, so it leaves with that choice and is not there on the way back.
      fireEvent.click(screen.getByLabelText(EVIDENCE))
      expect(screen.queryByRole('status')).toBeNull()
      fireEvent.click(screen.getByLabelText(FILES))
      expect(screen.queryByRole('status')).toBeNull()
    })

    it('drops the word on a closed save box when the next save fails', async () => {
      exportMatches
        .mockResolvedValueOnce({ exported: false })
        .mockRejectedValueOnce(new Error('disk full'))
      renderSelector()
      fireEvent.click(screen.getByTestId('export-submit'))
      expect(await screen.findByRole('status')).toBeDefined()

      fireEvent.click(screen.getByTestId('export-submit'))

      expect((await screen.findByTestId('export-error')).textContent).toBe('Error: disk full')
      expect(screen.queryByRole('status')).toBeNull()
    })

    it('shows a failed write in the dialog, for this choice only, and offers a retry', async () => {
      exportMatches.mockRejectedValueOnce(new Error('disk full'))
      const onClose = vi.fn()
      renderSelector(onClose)

      fireEvent.click(screen.getByTestId('export-submit'))

      expect((await screen.findByTestId('export-error')).textContent).toBe('Error: disk full')
      expect(screen.getByTestId('export-submit').textContent).toBe('Try again')
      expect(onClose).not.toHaveBeenCalled()
      fireEvent.click(screen.getByLabelText(EVIDENCE))
      expect(screen.queryByTestId('export-error')).toBeNull()

      fireEvent.click(screen.getByLabelText(FILES))
      fireEvent.click(screen.getByTestId('export-submit'))
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
    })

    it('still raises its notice when the dialog was closed during the save', async () => {
      const gate = deferred<{ exported: boolean; path?: string }>()
      exportMatches.mockReturnValue(gate.promise)
      const onClose = vi.fn()
      const { unmount } = renderSelector(onClose)
      fireEvent.click(screen.getByTestId('export-submit'))
      expect(await screen.findByText('Saving 1 file…')).toBeDefined()
      expect(screen.getByTestId('export-close-note').textContent).toBe(
        'The export continues if you close this.'
      )
      unmount()

      await act(async () => gate.resolve({ exported: true, path: CSV_PATH }))

      await waitFor(() => expect(notifySuccess).toHaveBeenCalledOnce())
      expect(onClose).not.toHaveBeenCalled()
    })

    // The options an export is asked for with, whether or not Files was looked at first.
    it.each([
      [EVIDENCE, FULL_SELECTION, 'Case One_evidence.zip'],
      [WORKING, WORKING_SELECTION, 'Case One_working_copy.zip']
    ])('leaves the options of %s as they were', async (choice, selection, outputPath) => {
      renderSelector()
      fireEvent.click(screen.getByLabelText(choice))
      fireEvent.click(screen.getByTestId('export-submit'))

      await waitFor(() => expect(generateReport).toHaveBeenCalledOnce())
      expect(lastOptions(generateReport)).toEqual({
        format: 'zip',
        ...selection,
        outputPath,
        captureIds: ['cap-1', 'cap-2']
      })
      expect(exportMatches).not.toHaveBeenCalled()
    })

    it('leaves a Case Archive export as it was', async () => {
      renderDialog(vi.fn(), undefined, { startWithFiles: true })
      fireEvent.click(screen.getByLabelText(ARCHIVE))
      fireEvent.click(screen.getByTestId('export-submit'))

      await waitFor(() =>
        expect(exportArchive).toHaveBeenCalledExactlyOnceWith('case-1', undefined)
      )
      expect(generateReport).not.toHaveBeenCalled()
      expect(exportMatches).not.toHaveBeenCalled()
    })
  })

  // jsdom lays nothing out, so these read the structure: which element scrolls, and what
  // sits outside it. `e2e/export.spec.ts` checks the rendered result at 1440 by 900.
  describe('layout', () => {
    function scrollingAncestor(el: HTMLElement): HTMLElement | null {
      const dialog = screen.getByRole('dialog')
      for (let node = el.parentElement; node && dialog.contains(node); node = node.parentElement) {
        if (/(^|\s)overflow-(y-)?(auto|scroll)(\s|$)/.test(node.getAttribute('class') ?? '')) {
          return node
        }
      }
      return null
    }

    it('scrolls the form and keeps the heading and the footer outside it', () => {
      renderDialog()

      expect(scrollingAncestor(screen.getByRole('radiogroup'))).not.toBeNull()
      expect(scrollingAncestor(screen.getByPlaceholderText(/Disclosure under/))).not.toBeNull()
      expect(scrollingAncestor(screen.getByRole('heading', { name: 'Export Case One' }))).toBeNull()
      expect(scrollingAncestor(screen.getByTestId('export-scope-row'))).toBeNull()
      expect(scrollingAncestor(screen.getByRole('button', { name: 'Cancel' }))).toBeNull()
      expect(scrollingAncestor(screen.getByTestId('export-submit'))).toBeNull()
    })

    it('shows a failure beside the retry button, outside the form that scrolls', async () => {
      generateReport.mockRejectedValueOnce(new Error('disk full'))
      renderDialog()

      fireEvent.click(screen.getByTestId('export-submit'))

      const failure = await screen.findByTestId('export-error')
      expect(failure.textContent).toBe('Error: disk full')
      expect(scrollingAncestor(failure)).toBeNull()
    })

    it('draws each notice as an icon and text in its tier colour, with no filled box', async () => {
      getCase.mockResolvedValue({ ...CASE, isDemo: true })
      generateReport.mockRejectedValueOnce(new Error('disk full'))
      renderDialog()
      await screen.findByTestId('export-demo-notice')
      await screen.findByTestId('export-trusted-time-notice')
      fireEvent.click(screen.getByTestId('export-submit'))
      await screen.findByTestId('export-error')

      const tiers = {
        'export-demo-notice': 'text-danger-fg',
        'export-error': 'text-danger-fg',
        'export-trusted-time-notice': 'text-warning-fg'
      }
      for (const [testId, colour] of Object.entries(tiers)) {
        const notice = screen.getByTestId(testId)
        const classes = (notice.getAttribute('class') ?? '').split(/\s+/)
        expect(classes, testId).toContain(colour)
        expect(
          classes.filter((name) => /^(bg-|border)|-surface$/.test(name)),
          testId
        ).toEqual([])
        expect(notice.querySelector('svg'), testId).not.toBeNull()
      }
    })
  })

  // What each item of the checklist holds (#1555).
  describe('the figures beside the items', () => {
    const PAGES = 'Captures (page archives)'
    const customise = () => fireEvent.click(screen.getByText('Customise contents'))
    const tick = (name: string) => fireEvent.click(screen.getByRole('checkbox', { name }))
    const settled = () => screen.findByText('Whole Case · 3 Captures')
    // Found by the item's whole accessible name, so text that joined the name would fail here.
    const detail = (name: string): string | null => {
      const id = screen.getByRole('checkbox', { name }).getAttribute('aria-describedby')
      return id === null ? null : (document.getElementById(id)?.textContent ?? `no element ${id}`)
    }
    const details = () =>
      Object.fromEntries(
        within(screen.getByTestId('export-checklist'))
          .getAllByRole('checkbox')
          .map((box) => box.getAttribute('aria-label') ?? box.closest('label')?.textContent ?? '')
          .map((name) => [name, detail(name)])
      )

    it('describes each item of an Evidence Package', async () => {
      renderDialog()
      await settled()
      customise()

      expect(details()).toEqual({
        'Manifest (always the full chain)': 'SHA-256 per Exhibit',
        Certification: 'HTML · covered by the Package Hash',
        [PAGES]: 'MHTML · 12 files · 41 MB',
        Screenshots: 'PNG · 10 files · 9.8 MB',
        'Operator notes': '3 notes',
        'Integrity verification': null
      })
    })

    // Its screenshots are drawn again for the copy, one for each Capture, so no size is known.
    it('describes each item of a Working Copy', async () => {
      renderDialog()
      await settled()
      fireEvent.click(screen.getByLabelText(WORKING))
      customise()

      expect(details()).toEqual({
        [PAGES]: 'MHTML · 12 files · 41 MB',
        Screenshots: 'PNG · 11 files',
        'Operator notes': '3 notes'
      })
    })

    it('leaves the pages a Working Copy holds back out of its count, and gives no size', async () => {
      preflight.mockResolvedValue({
        ...PREFLIGHT,
        annotations: { ...NO_ANNOTATIONS, pagesLeftOutCount: 2 }
      })
      renderDialog()
      await settled()
      customise()
      expect(detail(PAGES)).toBe('MHTML · 12 files · 41 MB')

      fireEvent.click(screen.getByLabelText(WORKING))
      expect(detail(PAGES)).toBe('MHTML · 10 files')

      fireEvent.click(screen.getByRole('switch', { name: 'Redactions' }))
      expect(detail(PAGES)).toBe('MHTML · 12 files · 41 MB')
    })

    // A signed entry keeps its screenshot in the package whatever the box says (#1986).
    it('counts the screenshots an Evidence Package keeps with Screenshots off', async () => {
      renderDialog()
      await settled()
      customise()
      tick('Screenshots')

      expect(detail('Screenshots')).toBe('PNG · 9 files · 8.5 MB')
    })

    it('says nothing of an item that is left out', async () => {
      renderDialog()
      await settled()
      fireEvent.click(screen.getByLabelText(WORKING))
      customise()
      for (const item of [PAGES, 'Screenshots', 'Operator notes']) tick(item)

      expect(details()).toEqual({ [PAGES]: null, Screenshots: null, 'Operator notes': null })
    })

    it('counts no pin notes when the export leaves the pins out', async () => {
      renderDialog()
      await settled()
      customise()
      fireEvent.click(screen.getByRole('switch', { name: 'Pins and notes' }))
      expect(detail('Operator notes')).toBe('1 note')

      fireEvent.click(screen.getByRole('switch', { name: 'Pins and notes' }))
      expect(detail('Operator notes')).toBe('3 notes')
      tick('Screenshots')
      expect(detail('Operator notes')).toBe('1 note')
    })

    it.each([
      ['while the preflight is read', () => new Promise(() => {}), 'Counting deleted Captures'],
      [
        'when the preflight failed',
        () => Promise.reject(new Error('manifest unreadable')),
        'could not count deleted Captures'
      ]
    ])('gives no figure %s', async (_when, read, notice) => {
      preflight.mockImplementation(read)
      renderDialog()
      await screen.findByText(notice, { exact: false })
      customise()

      expect(details()).toEqual({
        'Manifest (always the full chain)': 'SHA-256 per Exhibit',
        Certification: 'HTML · covered by the Package Hash',
        [PAGES]: null,
        Screenshots: null,
        'Operator notes': null,
        'Integrity verification': null
      })
    })
  })

  // Focus, Tab and Escape only (#1536). The known answers are the export
  // options: walking the dialog by keyboard must leave them what the preset
  // table says.
  describe('keyboard', () => {
    // Starts with one Tab off the panel, where the dialog opens: the panel
    // itself is not a stop, so the walk would never wrap back to it.
    function tabStops(): HTMLElement[] {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Tab' })
      const stops: HTMLElement[] = [document.activeElement as HTMLElement]
      for (let i = 0; i < 20; i++) {
        fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Tab' })
        if (document.activeElement === stops[0]) break
        stops.push(document.activeElement as HTMLElement)
      }
      return stops
    }

    it('is a modal dialog with a name for every phase', () => {
      renderDialog()

      const dialog = screen.getByRole('dialog', { name: 'Export Case One' })
      expect(dialog.getAttribute('aria-modal')).toBe('true')
    })

    // Not onto the checked preset radio, its first control: an arrow key
    // there switches the export to a Working Copy.
    it('moves focus onto the panel when it opens, with Close first and the preset group second', () => {
      renderDialog()

      expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'Export Case One' }))
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Tab' })
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Tab' })
      expect(document.activeElement).toBe(screen.getByRole('radio', { name: EVIDENCE }))
    })

    it('walks its own controls and wraps, with the choices as one stop', () => {
      renderDialog()

      const stops = tabStops()

      const label = (el: HTMLElement) =>
        el.tagName === 'INPUT'
          ? el.getAttribute('type')
          : el.getAttribute('aria-label') || el.textContent || el.getAttribute('role')
      expect(stops.map(label)).toEqual([
        'Close',
        'radio',
        'checkbox',
        'Customise contents',
        // The five groups of annotations, then Redactions.
        ...Array.from({ length: 6 }, () => 'switch'),
        'text',
        'Cancel',
        'Export'
      ])
      expect(document.activeElement).toBe(stops[0])
    })

    it('closes from the button in the header without exporting', () => {
      const onClose = vi.fn()
      renderDialog(onClose)

      fireEvent.click(screen.getByRole('button', { name: 'Close' }))

      expect(onClose).toHaveBeenCalledTimes(1)
      expect(generateReport).not.toHaveBeenCalled()
    })

    it('closes on Escape without exporting', () => {
      const onClose = vi.fn()
      renderDialog(onClose)

      fireEvent.keyDown(window, { key: 'Escape' })

      expect(onClose).toHaveBeenCalledTimes(1)
      expect(generateReport).not.toHaveBeenCalled()
    })

    it('leaves the export options at the preset after a full keyboard walk', async () => {
      renderDialog()
      tabStops()
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Tab', shiftKey: true })

      fireEvent.click(screen.getByTestId('export-submit'))

      await waitFor(() => expect(generateReport).toHaveBeenCalledTimes(1))
      const options = lastOptions(generateReport)
      expect(lastSelection(generateReport)).toEqual(FULL_SELECTION)
      expect(options.purposeOrAuthority).toBeUndefined()
    })

    // The Export button unmounts when the progress phase replaces the form, so
    // focus falls to the body with the dialog still up.
    it('brings Tab back into the dialog after the form gives way to progress', async () => {
      const gate = deferred<ExportResult>()
      generateReport.mockReturnValue(gate.promise)
      renderDialog()
      screen.getByTestId('export-submit').focus()

      fireEvent.click(screen.getByTestId('export-submit'))
      await screen.findByText('Exporting Case One')
      expect(document.activeElement).toBe(document.body)

      fireEvent.keyDown(document.body, { key: 'Tab' })

      expect(document.activeElement).toBe(screen.getByText('Close'))
      gate.resolve({ canceled: false, filePath: 'Case_One_evidence.zip' })
    })

    // In the export menu the dialog sits in an AnimatePresence, which keeps it
    // mounted through the exit. Focus and Escape go when the exit starts.
    it('hands focus back and lets go of Escape once its exit starts', () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
      })
      const onClose = vi.fn()
      function Host({ open }: { open: boolean }) {
        return (
          <QueryClientProvider client={client}>
            <button data-testid="opener">Export</button>
            {open && <ExportDialog caseId="case-1" caseName="Case One" onClose={onClose} />}
          </QueryClientProvider>
        )
      }
      const { rerender } = render(<Host open={false} />)
      const opener = screen.getByTestId('opener')
      opener.focus()
      rerender(<Host open />)
      expect(document.activeElement).not.toBe(opener)

      try {
        presence.present = false
        rerender(<Host open />)

        expect(screen.getByRole('dialog', { name: 'Export Case One' })).toBeTruthy()
        expect(document.activeElement).toBe(opener)
        fireEvent.keyDown(window, { key: 'Escape' })
        expect(onClose).not.toHaveBeenCalled()
      } finally {
        presence.present = true
      }
    })

    it('hands focus back to the opener when the parent unmounts it', () => {
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
      })
      function Host({ open }: { open: boolean }) {
        return (
          <QueryClientProvider client={client}>
            <button data-testid="opener">Export</button>
            {open && <ExportDialog caseId="case-1" caseName="Case One" onClose={vi.fn()} />}
          </QueryClientProvider>
        )
      }
      const { rerender } = render(<Host open={false} />)
      const opener = screen.getByTestId('opener')
      opener.focus()
      rerender(<Host open />)
      expect(document.activeElement).not.toBe(opener)

      rerender(<Host open={false} />)

      expect(document.activeElement).toBe(opener)
    })
  })
  // #608, criteria 1, 2 and 5 to 9: the deleted Captures whose entries the Manifest still holds.
  describe('deleted Captures notice', () => {
    const NOTICE = 'export-deleted-captures-notice'
    const SEVEN = {
      status: 'read',
      count: 7,
      sites: [
        { site: 'ferrylog.example', count: 4 },
        { site: 'harborboard.example', count: 2 },
        { site: 'tidepool.example', count: 1 }
      ]
    } satisfies ExportDialogPreflight['deletedCaptures']
    const SENTENCE =
      'The Manifest holds entries for 7 deleted Captures. Their addresses, times and hashes go ' +
      'out with this export.'
    const NO_REMEDY =
      'Nothing in Birdbrain removes these entries: the Manifest only grows. Cancel if this ' +
      'export should not go out.'
    const FAILED = 'Birdbrain could not count deleted Captures in the Manifest.'

    function withDeleted(deletedCaptures: ExportDialogPreflight['deletedCaptures']) {
      preflight.mockResolvedValue({ ...PREFLIGHT, deletedCaptures })
    }

    // The notice reads its reading state first; the trusted-time notice shows once the
    // preflight has arrived, so the deleted-Captures notice is settled after it.
    async function settledNotice(): Promise<HTMLElement> {
      await screen.findByTestId('export-trusted-time-notice')
      return screen.getByTestId(NOTICE)
    }

    it('leaves the dialog unchanged with no recorded deletion', async () => {
      renderDialog()

      await screen.findByTestId('export-trusted-time-notice')
      expect(screen.queryByTestId(NOTICE)).toBeNull()
    })

    it('states the count in one sentence, with no site in view until the link is pressed', async () => {
      withDeleted(SEVEN)
      renderDialog()

      const notice = await settledNotice()
      expect(notice.querySelector('p')?.textContent).toBe(`${SENTENCE} Show sites`)
      expect(notice.textContent).toContain(NO_REMEDY)
      expect(screen.queryByTestId('export-deleted-captures-sites')).toBeNull()
      expect(notice.textContent).not.toContain('ferrylog')

      const toggle = within(notice).getByRole('button', { name: 'Show sites' })
      expect(toggle.getAttribute('aria-expanded')).toBe('false')
      fireEvent.click(toggle)

      const sites = within(notice).getByTestId('export-deleted-captures-sites')
      expect(
        within(sites)
          .getAllByRole('listitem')
          .map((item) => item.textContent)
      ).toEqual(['ferrylog.example · 4', 'harborboard.example · 2', 'tidepool.example · 1'])
      expect(toggle.textContent).toBe('Hide sites')
      expect(toggle.getAttribute('aria-expanded')).toBe('true')
      expect(toggle.getAttribute('aria-controls')).toBe(sites.id)
      // No full address anywhere in the dialog: hosts only.
      expect(screen.getByRole('dialog').textContent).not.toMatch(/https?:|example\//)

      fireEvent.click(toggle)
      expect(within(notice).queryByTestId('export-deleted-captures-sites')).toBeNull()
      expect(toggle.textContent).toBe('Show sites')
    })

    it('offers no action of its own and does not present leaving anything out', async () => {
      withDeleted(SEVEN)
      renderDialog()

      const notice = await settledNotice()
      // The link that shows the sites is its one control: nothing dismisses it or removes
      // the entries.
      expect(
        within(notice)
          .getAllByRole('button')
          .map((button) => button.textContent)
      ).toEqual(['Show sites'])
      expect(notice.textContent).not.toMatch(/Integrity verification|audit trail|leave out/i)
    })

    it('is plain information, the last notice above the footer', async () => {
      withDeleted(SEVEN)
      renderDialog()

      const notice = await settledNotice()
      const trustedTime = screen.getByTestId('export-trusted-time-notice')
      const form = screen.getByTestId('export-form-scroll')
      expect(form.lastElementChild).toBe(notice)
      expect(
        trustedTime.compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      const classes = [notice, ...notice.querySelectorAll('*')].flatMap((el) =>
        (el.getAttribute('class') ?? '').split(/\s+/)
      )
      expect(classes.filter((name) => /warning|danger/.test(name))).toEqual([])
      expect(classes).toContain('bg-accent-subtle')
    })

    it('shows the same notice for a Case Archive, which carries the Manifest', async () => {
      withDeleted(SEVEN)
      renderDialog()

      await settledNotice()
      fireEvent.click(screen.getByLabelText(ARCHIVE))

      const notice = screen.getByTestId(NOTICE)
      expect(notice.querySelector('p')?.textContent).toBe(`${SENTENCE} Show sites`)
      expect(notice.textContent).toContain(NO_REMEDY)
      expect(screen.getByTestId('export-form-scroll').lastElementChild).toBe(notice)
    })

    it('says in one line that a Working Copy leaves the entries out', async () => {
      withDeleted(SEVEN)
      renderDialog()

      await settledNotice()
      fireEvent.click(screen.getByLabelText(WORKING))

      const notice = screen.getByTestId(NOTICE)
      expect(notice.textContent).toBe(
        'A Working Copy holds no Manifest, so the entries for 7 deleted Captures are left out.'
      )
      expect(within(notice).queryByRole('button')).toBeNull()
    })

    // Review finding on #2400: choosing the archive keeps the Working Copy preset selected, so
    // the notice has to follow the archive choice, not the preset alone.
    it('shows the full notice again when a Working Copy gives way to a Case Archive', async () => {
      withDeleted(SEVEN)
      renderDialog()

      await settledNotice()
      fireEvent.click(screen.getByLabelText(WORKING))
      fireEvent.click(screen.getByLabelText(ARCHIVE))

      const notice = screen.getByTestId(NOTICE)
      expect(notice.querySelector('p')?.textContent).toBe(`${SENTENCE} Show sites`)
      expect(notice.textContent).toContain(NO_REMEDY)
    })

    it('names the full Manifest for a selection, whose Captures exclude the deleted ones', async () => {
      withDeleted(SEVEN)
      renderDialog(vi.fn(), ['cap-1'])

      const notice = await settledNotice()
      expect(notice.querySelector('p')?.textContent).toBe(
        'The full Manifest holds entries for 7 deleted Captures, outside this selection. Their ' +
          'addresses, times and hashes go out with this export. Show sites'
      )
    })

    it('words one deleted Capture and one site in the singular', async () => {
      withDeleted({ status: 'read', count: 1, sites: [{ site: null, count: 1 }] })
      renderDialog()

      const notice = await settledNotice()
      expect(notice.querySelector('p')?.textContent).toBe(
        'The Manifest holds entries for 1 deleted Capture. Its address, time and hashes go out ' +
          'with this export. Show site'
      )
      fireEvent.click(within(notice).getByRole('button', { name: 'Show site' }))
      expect(within(notice).getByRole('listitem').textContent).toBe('No site recorded · 1')
    })

    it('says it is counting while the count is read, and never shows a zero', async () => {
      const pending = deferred<ExportDialogPreflight>()
      preflight.mockReturnValue(pending.promise)
      renderDialog()

      const notice = await screen.findByTestId(NOTICE)
      expect(notice.textContent).toBe('Counting deleted Captures…')

      fireEvent.click(screen.getByLabelText(WORKING))
      expect(screen.getByTestId(NOTICE).textContent).toBe('Counting deleted Captures…')
    })

    it('says the count could not be read when the preflight fails', async () => {
      preflight.mockRejectedValue(new Error('manifest unreadable'))
      renderDialog()

      await screen.findByText(FAILED, { exact: false })
      const notice = screen.getByTestId(NOTICE)
      expect(notice.textContent).toBe(
        `${FAILED} The Manifest goes out whole, as always, so any it holds go out too.`
      )
      expect(notice.textContent).not.toMatch(/\d/)

      fireEvent.click(screen.getByLabelText(WORKING))
      expect(screen.getByTestId(NOTICE).textContent).toBe(
        `${FAILED} A Working Copy holds no Manifest, so any it holds are left out.`
      )
    })

    // #2438: the count covers every chain the export carries, and one that cannot be read, or is
    // missing, leaves no number to show.
    const GOES_OUT = 'The Manifest goes out whole, as always, so any it holds go out too.'
    it.each([
      ['an Evidence Package', EVIDENCE, GOES_OUT],
      ['a Case Archive', ARCHIVE, GOES_OUT],
      ['a Working Copy', WORKING, 'A Working Copy holds no Manifest, so any it holds are left out.']
    ])(
      'says the count could not be read for %s when a chain is unreadable',
      async (_, label, rest) => {
        withDeleted({ status: 'unreadable' })
        renderDialog()

        // The trusted-time counts still arrive; only this count is missing.
        await screen.findByTestId('export-trusted-time-notice')
        fireEvent.click(screen.getByLabelText(label))
        const notice = screen.getByTestId(NOTICE)
        expect(notice.textContent).toBe(`${FAILED} ${rest}`)
        expect(notice.textContent).not.toMatch(/\d/)
      }
    )

    // #2438: an entry can be in another member's Manifest or an earlier Case's, so the notice
    // names all of them. Every test above has the one Manifest, and keeps the sentences of #608.
    describe('when the export carries several Manifests', () => {
      function withSeveral(deletedCaptures: ExportDialogPreflight['deletedCaptures']) {
        preflight.mockResolvedValue({ ...PREFLIGHT, deletedCaptures, carriesOtherManifests: true })
      }
      const ONE = {
        status: 'read',
        count: 1,
        sites: [{ site: 'ferrylog.example', count: 1 }]
      } satisfies ExportDialogPreflight['deletedCaptures']
      const GROWS =
        'Nothing in Birdbrain removes these entries: a Manifest only grows. Cancel if this ' +
        'export should not go out.'
      const SEVEN_GO_OUT = 'Their addresses, times and hashes go out with this export. Show sites'

      it.each([
        ['an Evidence Package', EVIDENCE],
        ['a Case Archive', ARCHIVE]
      ])('names the Manifests in this export for %s', async (_, label) => {
        withSeveral(SEVEN)
        renderDialog()

        await settledNotice()
        fireEvent.click(screen.getByLabelText(label))
        const notice = screen.getByTestId(NOTICE)
        expect([...notice.querySelectorAll('p')].map((p) => p.textContent)).toEqual([
          `The Manifests in this export hold entries for 7 deleted Captures. ${SEVEN_GO_OUT}`,
          GROWS
        ])
      })

      it('words one deleted Capture in the singular', async () => {
        withSeveral(ONE)
        renderDialog()

        const notice = await settledNotice()
        expect(notice.querySelector('p')?.textContent).toBe(
          'The Manifests in this export hold an entry for 1 deleted Capture. Its address, time ' +
            'and hashes go out with this export. Show site'
        )
      })

      it.each([
        [SEVEN, `entries for 7 deleted Captures, outside this selection. ${SEVEN_GO_OUT}`],
        [
          ONE,
          'an entry for 1 deleted Capture, outside this selection. Its address, time and hashes ' +
            'go out with this export. Show site'
        ]
      ])('names the full Manifests for a selection: $count', async (deletedCaptures, rest) => {
        withSeveral(deletedCaptures)
        renderDialog(vi.fn(), ['cap-1'])

        const notice = await settledNotice()
        expect(notice.querySelector('p')?.textContent).toBe(
          `The full Manifests in this export hold ${rest}`
        )
      })

      it.each([
        ['an Evidence Package', EVIDENCE],
        ['a Case Archive', ARCHIVE]
      ])('names them when the count could not be read for %s', async (_, label) => {
        withSeveral({ status: 'unreadable' })
        renderDialog()

        await settledNotice()
        fireEvent.click(screen.getByLabelText(label))
        expect(screen.getByTestId(NOTICE).textContent).toBe(
          'Birdbrain could not count deleted Captures in the Manifests in this export. The ' +
            'Manifests go out whole, as always, so any they hold go out too.'
        )
      })

      it('keeps the sentences of a Working Copy, which holds no Manifest', async () => {
        withSeveral(SEVEN)
        const { unmount } = renderDialog()

        await settledNotice()
        fireEvent.click(screen.getByLabelText(WORKING))
        expect(screen.getByTestId(NOTICE).textContent).toBe(
          'A Working Copy holds no Manifest, so the entries for 7 deleted Captures are left out.'
        )
        unmount()

        withSeveral({ status: 'unreadable' })
        renderDialog()
        await settledNotice()
        fireEvent.click(screen.getByLabelText(WORKING))
        expect(screen.getByTestId(NOTICE).textContent).toBe(
          `${FAILED} A Working Copy holds no Manifest, so any it holds are left out.`
        )
      })
    })
  })

  // The statement report.html makes in the Operator's name (#2594). The words are literal copies,
  // which `tests/main/services/export.test.ts` holds the report to as well.
  describe('Operator statement', () => {
    const OPERATOR = 'Operator: Riley Quinn — Analyst, Harbour Watch.'
    const region = { name: 'Operator statement' }
    const statement = () => screen.findByRole('region', region)
    const words = (el: HTMLElement) =>
      [...el.querySelectorAll('p')].map((paragraph) => folded(paragraph.textContent))
    const expectNone = () => {
      expect(screen.queryByRole('region', region)).toBeNull()
      expect(screen.queryByTestId('export-statement-unread')).toBeNull()
    }
    const exportEnabled = () => !(screen.getByTestId('export-submit') as HTMLButtonElement).disabled
    const customise = () =>
      fireEvent.click(screen.getByRole('button', { name: 'Customise contents' }))

    it('shows the words and the Operator the report prints, above Export', async () => {
      renderDialog()

      const shown = await statement()
      expect(words(shown)).toEqual([STATEMENT_VERIFIED, OPERATOR])
      expect(shown.querySelector('strong')).toBeNull()
      expect(
        shown.compareDocumentPosition(screen.getByTestId('export-submit')) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      // In the footer, so scrolling the form never takes it out of view.
      expect(screen.getByTestId('export-form-scroll').contains(shown)).toBe(false)
      expect(generateReport).not.toHaveBeenCalled()
    })

    it('changes form at once when Integrity verification is switched', async () => {
      renderDialog()
      await statement()
      customise()
      const switchVerification = () =>
        fireEvent.click(screen.getByRole('checkbox', { name: 'Integrity verification' }))

      switchVerification()
      const shown = screen.getByRole('region', region)
      expect(words(shown)).toEqual([STATEMENT_UNVERIFIED, OPERATOR])
      expect(folded(shown.querySelector('strong')?.textContent)).toBe(
        'No verification was run for this export'
      )

      switchVerification()
      expect(words(screen.getByRole('region', region))[0]).toBe(STATEMENT_VERIFIED)
    })

    it('says no verification ran for a Case that holds nothing', async () => {
      preflight.mockResolvedValue({ ...PREFLIGHT, captureCount: 0, holdsExhibits: false })
      renderDialog()

      expect(words(await statement())[0]).toBe(STATEMENT_UNVERIFIED)
    })

    it('refers to the run for a Case that holds only committed files', async () => {
      preflight.mockResolvedValue({ ...PREFLIGHT, captureCount: 0, holdsExhibits: true })
      renderDialog()

      expect(words(await statement())[0]).toBe(STATEMENT_VERIFIED)
    })

    it('shows it for a selection', async () => {
      renderDialog(vi.fn(), ['cap-1'])

      expect(words(await statement())).toEqual([STATEMENT_VERIFIED, OPERATOR])
      expect(preflight).toHaveBeenCalledWith('case-1', ['cap-1'])
    })

    it('shows it for a custom Evidence Package', async () => {
      renderDialog()
      await statement()
      customise()
      fireEvent.click(screen.getByRole('checkbox', { name: 'Screenshots' }))

      expect(screen.getByRole('button', { name: 'Custom selection' })).toBeDefined()
      expect(words(await statement())).toEqual([STATEMENT_VERIFIED, OPERATOR])
    })

    it('names the Operator alone when no role or organisation is set', async () => {
      getSettings.mockResolvedValue({ ...SETTINGS, operatorRole: '', operatorOrganization: '' })
      renderDialog()

      expect(words(await statement())[1]).toBe('Operator: Riley Quinn.')
    })

    it('shows none for a Working Copy, a Case Archive or single files, which have no report', async () => {
      renderDialog()
      await statement()

      // Each from the Evidence Package, since a Working Copy stays selected behind the other two.
      for (const name of [WORKING, ARCHIVE, FILES]) {
        fireEvent.click(screen.getByRole('radio', { name }))
        expectNone()
        fireEvent.click(screen.getByRole('radio', { name: EVIDENCE }))
        expect(words(await statement())[0]).toBe(STATEMENT_VERIFIED)
      }
    })

    it.each([
      ['the preflight', () => preflight],
      ['the settings', () => getSettings]
    ])('shows none while %s is read, and leaves Export enabled', async (_name, read) => {
      read().mockReturnValue(deferred<never>().promise)
      renderDialog()
      // The other read has answered once these waits end.
      await waitFor(() => expect(getSettings).toHaveBeenCalled())
      await act(async () => {})

      expectNone()
      expect(exportEnabled()).toBe(true)
    })

    it.each([
      ['the preflight', () => preflight],
      ['the settings', () => getSettings]
    ])('says it could not be shown when reading %s fails', async (_name, read) => {
      read().mockRejectedValue(new Error('unreadable'))
      renderDialog()

      expect((await screen.findByTestId('export-statement-unread')).textContent).toBe(
        'Birdbrain could not show the Operator statement. The report still makes it in your name.'
      )
      expect(screen.queryByRole('region', region)).toBeNull()
      expect(exportEnabled()).toBe(true)

      // Each from the Evidence Package with the sentence in view: a statement that mounts again
      // reads the settings again, and shows nothing until that read fails too.
      for (const name of [WORKING, FILES]) {
        fireEvent.click(screen.getByRole('radio', { name }))
        expectNone()
        fireEvent.click(screen.getByRole('radio', { name: EVIDENCE }))
        await screen.findByTestId('export-statement-unread')
      }
    })

    // The export refuses to start without a name, and says so itself.
    it('shows none when no Operator name is set', async () => {
      getSettings.mockResolvedValue({ ...SETTINGS, operatorName: '  ' })
      renderDialog()
      await screen.findByTestId('export-trusted-time-notice')
      await waitFor(() => expect(getSettings).toHaveBeenCalled())
      await act(async () => {})

      expectNone()
    })
  })
})

// The table behind the two zip choices, pinned value by value against the literal copies, so a
// drive-by edit to it shows up as a failed known answer, not a silently different package.
describe('EXPORT_PRESETS / detectPreset', () => {
  it('pins the two zip choices to the selections they have always submitted', () => {
    expect(Object.keys(EXPORT_PRESETS)).toEqual(['full', 'working'])
    expect(EXPORT_PRESETS.full.selection).toEqual(FULL_SELECTION)
    expect(EXPORT_PRESETS.working.selection).toEqual(WORKING_SELECTION)
  })

  it('reads an Evidence Package with or without Operator notes as the same choice', () => {
    expect(detectPreset(FULL_SELECTION)).toBe('full')
    expect(detectPreset(WITHOUT_NOTES_SELECTION)).toBe('full')
    expect(detectPreset(WORKING_SELECTION)).toBe('working')
  })

  it('reads any other selection as custom', () => {
    expect(
      detectPreset({
        ...FULL_SELECTION,
        include: { ...FULL_SELECTION.include, screenshots: false }
      })
    ).toBe('custom')
    expect(
      detectPreset({
        ...WITHOUT_NOTES_SELECTION,
        include: { ...WITHOUT_NOTES_SELECTION.include, annotations: 'none' }
      })
    ).toBe('custom')
    // Operator notes are the Evidence Package's own checkbox, not the Working Copy's.
    expect(
      detectPreset({
        ...WORKING_SELECTION,
        include: { ...WORKING_SELECTION.include, notes: false }
      })
    ).toBe('custom')
    // The class takes part: the Evidence Package's items under the other class match neither.
    expect(detectPreset({ exportClass: 'working-copy', include: FULL_SELECTION.include })).toBe(
      'custom'
    )
  })
})
