// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { DbUtilities } from '@renderer/components/settings/db/DbUtilities'
import { dbIsOpenQueryOptions, dbSnapshotsQueryOptions } from '@renderer/lib/api/db'
import { copyDate } from '@renderer/lib/databaseCopies'
import type { DbRestoreResult, DbSnapshot, NoteDriftReport, NoteRepairResult } from '@shared/ipc'
import { fakeBridge } from '../renderer/fakeBridge'

const snapshot: DbSnapshot = {
  fileName: 'pre-migration-v26-to-v27-2026-08-01T09-00-00-000Z.db',
  kind: 'pre-migration',
  fromVersion: 26,
  toVersion: 27,
  createdAt: '2026-08-01T09:00:00.000Z',
  sizeBytes: 2_097_152
}

const olderSnapshot: DbSnapshot = {
  fileName: 'pre-migration-v24-to-v25-2026-07-01T09-00-00-000Z.db',
  kind: 'pre-migration',
  fromVersion: 24,
  toVersion: 25,
  createdAt: '2026-07-01T09:00:00.000Z',
  sizeBytes: 1_048_576
}

// The database the latest restore replaced (#1740).
const restoreCopy: DbSnapshot = {
  fileName: 'before-restore-v27-2026-08-02T10-21-00-000Z.db',
  kind: 'before-restore',
  fromVersion: 27,
  toVersion: null,
  createdAt: '2026-08-02T10:21:00.000Z',
  sizeBytes: 54_525_952
}

// The copy a restore saved, which its result's Undo restore restores.
const SAVED = 'before-restore-v27-2026-08-03T08-00-00-000Z.db'

function ipcError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code })
}

function withClient(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>
  }
}

function renderUtilities() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return { ...render(<DbUtilities />, { wrapper: withClient(client) }), client }
}

// Each row carries its file name in its tooltip and nowhere else, so the row is
// found by that, and its one button is the control that belongs to that copy.
function rowFor(fileName: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(`[title*="${fileName}"]`)
  if (!row) throw new Error(`no row rendered for ${fileName}`)
  return row
}

function restoreButtonFor(fileName: string): HTMLElement {
  return within(rowFor(fileName)).getByRole('button')
}

function copiesCard(): HTMLElement {
  return screen.getByText('Database copies').closest('.rounded-lg') as HTMLElement
}

function restoreCard(): HTMLElement {
  return screen.getByText('Restore Database').closest('.rounded-lg') as HTMLElement
}

function cardFor(title: string): HTMLElement {
  return screen.getByText(title).closest('.rounded-lg') as HTMLElement
}

function confirmDialog(): HTMLElement {
  return screen.getByRole('dialog')
}

afterEach(() => {
  cleanup()
})

describe('DbUtilities export controls (#1537)', () => {
  it('names the table and format selects', async () => {
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]) } })
    renderUtilities()
    expect(screen.getByLabelText('Table to export').tagName).toBe('SELECT')
    expect(screen.getByLabelText('Export format').tagName).toBe('SELECT')
  })
})

describe('DbUtilities confirm labels (#1538)', () => {
  it('confirms Purge Archived Cases with a button named Purge', () => {
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]) } })
    renderUtilities()
    fireEvent.click(screen.getByRole('button', { name: 'Purge' }))

    const dialog = screen.getByRole('dialog', { name: 'Purge Archived Cases' })
    expect(
      within(dialog).getByText(
        'Deletes every archived Case from the database with all its records: Captures, Exhibits, Selectors, Notes, pooled files and the rest. Tags and the files on disk stay. This cannot be undone.'
      )
    ).toBeDefined()
    expect(within(dialog).getByRole('button', { name: 'Purge' })).toBeDefined()
    expect(within(dialog).queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('confirms Clean Orphans with a button named Clean', async () => {
    const findOrphans = vi.fn().mockResolvedValue({
      dbOrphans: [],
      fileOrphans: ['case-1/orphan.html'],
      unsettledCases: []
    })
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]), findOrphans } })
    renderUtilities()
    fireEvent.click(screen.getByRole('button', { name: 'Scan' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Clean' }))

    const dialog = screen.getByRole('dialog', { name: 'Clean Orphans' })
    expect(
      within(dialog).getByText(
        'Removes 0 Capture records and 1 file, and writes no deletion entry to the Manifest. This cannot be undone.'
      )
    ).toBeDefined()
    expect(within(dialog).getByRole('button', { name: 'Clean' })).toBeDefined()
    expect(within(dialog).queryByRole('button', { name: 'Delete' })).toBeNull()
  })

  it('counts one Capture record and several files before a clean', async () => {
    const findOrphans = vi.fn().mockResolvedValue({
      dbOrphans: [
        {
          table: 'captures',
          id: 'capture-1',
          caseId: 'case-1',
          missingPaths: ['case-1/page.mhtml']
        }
      ],
      fileOrphans: ['case-1/orphan.html', 'case-1/orphan.png'],
      unsettledCases: []
    })
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]), findOrphans } })
    renderUtilities()
    fireEvent.click(screen.getByRole('button', { name: 'Scan' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Clean' }))

    expect(
      within(confirmDialog()).getByText(
        'Removes 1 Capture record and 2 files, and writes no deletion entry to the Manifest. This cannot be undone.'
      )
    ).toBeDefined()
  })

  it.each([
    [
      ['case-1'],
      'No orphans found. 1 Case holds files that no record names, and the Manifest does not settle whether a signed entry named them. Those files are not listed.'
    ],
    [['case-1', 'case-2'], 'No orphans found. 2 Cases hold files that no record names']
  ])('says which files a scan could not judge (#1190): %o', async (unsettledCases, text) => {
    const findOrphans = vi
      .fn()
      .mockResolvedValue({ dbOrphans: [], fileOrphans: [], unsettledCases })
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]), findOrphans } })
    renderUtilities()
    fireEvent.click(screen.getByRole('button', { name: 'Scan' }))
    expect(await screen.findByText(text, { exact: false })).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Clean' })).toBeNull()
  })
})

describe('DbUtilities — Repair Notes (#662)', () => {
  const NOTHING: NoteDriftReport = { drifted: [], unrepairable: [], inSharedCases: 0 }
  const notes = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `note-${i + 1}`, caseId: 'case-1' }))

  function setup(
    report: NoteDriftReport | Error,
    repaired: NoteRepairResult | Error = { notesRepaired: 0, casesSkipped: 0 }
  ) {
    const answer = <T,>(value: T | Error) =>
      value instanceof Error ? vi.fn().mockRejectedValue(value) : vi.fn().mockResolvedValue(value)
    const findDriftedNotes = answer(report)
    const repairDriftedNotes = answer(repaired)
    fakeBridge({
      db: { snapshots: vi.fn().mockResolvedValue([]), findDriftedNotes, repairDriftedNotes }
    })
    renderUtilities()
    const card = screen
      .getByRole('button', { name: 'Check Notes' })
      .closest('.rounded-lg.border.p-4') as HTMLElement
    return { findDriftedNotes, repairDriftedNotes, card }
  }
  const check = () => fireEvent.click(screen.getByRole('button', { name: 'Check Notes' }))

  it.each<[string, NoteDriftReport, string, 'success' | 'danger', boolean]>([
    ['nothing', NOTHING, 'No Notes need repair.', 'success', false],
    ['one', { ...NOTHING, drifted: notes(1) }, 'Found 1 Note to repair.', 'danger', true],
    ['two', { ...NOTHING, drifted: notes(2) }, 'Found 2 Notes to repair.', 'danger', true],
    [
      'one that cannot be repaired',
      { ...NOTHING, unrepairable: notes(1) },
      '1 Note cannot be repaired: note-1.',
      'danger',
      false
    ],
    [
      'two that cannot be repaired, one with no id',
      { ...NOTHING, unrepairable: [...notes(1), { id: null, caseId: 'case-1' }] },
      '2 Notes cannot be repaired: note-1, a row with no id.',
      'danger',
      false
    ],
    [
      'one in a Shared Case',
      { ...NOTHING, inSharedCases: 1 },
      '1 Note in a Shared Case differs and is left as it is.',
      'danger',
      false
    ],
    [
      'two in Shared Cases',
      { ...NOTHING, inSharedCases: 2 },
      '2 Notes in Shared Cases differ and are left as they are.',
      'danger',
      false
    ],
    [
      'all three',
      { drifted: notes(1), unrepairable: notes(1), inSharedCases: 1 },
      'Found 1 Note to repair. 1 Note cannot be repaired: note-1. ' +
        '1 Note in a Shared Case differs and is left as it is.',
      'danger',
      true
    ]
  ])('reports a check that found %s', async (_name, report, message, color, repairs) => {
    const { card } = setup(report)
    expect(within(card).queryByRole('button', { name: 'Repair' })).toBeNull()
    check()

    const line = await within(card).findByText(message)
    expect(line.className).toContain(`text-${color}-fg`)
    expect(within(card).queryByRole('button', { name: 'Repair' }) !== null).toBe(repairs)
  })

  it.each<[number, NoteRepairResult, string, 'success' | 'danger']>([
    [1, { notesRepaired: 1, casesSkipped: 0 }, 'Repaired 1 Note.', 'success'],
    [2, { notesRepaired: 2, casesSkipped: 0 }, 'Repaired 2 Notes.', 'success'],
    [
      2,
      { notesRepaired: 1, casesSkipped: 1 },
      'Repaired 1 Note. ' +
        '1 Case was left unchanged, because it holds a Note that cannot be repaired.',
      'danger'
    ],
    [
      2,
      { notesRepaired: 0, casesSkipped: 2 },
      'Repaired 0 Notes. ' +
        '2 Cases were left unchanged, because each holds a Note that cannot be repaired.',
      'danger'
    ]
  ])('confirms a repair of %i, then reports %o', async (found, result, message, color) => {
    const { card, repairDriftedNotes } = setup({ ...NOTHING, drifted: notes(found) }, result)
    check()
    fireEvent.click(await within(card).findByRole('button', { name: 'Repair' }))

    const dialog = screen.getByRole('dialog', { name: 'Repair Notes' })
    expect(
      within(dialog).getByText(
        `Rewrites the stored plain text and Mentions of ${found} Note${found === 1 ? '' : 's'} ` +
          `from the ${found === 1 ? 'Note itself' : 'Notes themselves'}. ` +
          'Words that are only in the stored plain text are lost. This cannot be undone.'
      )
    ).toBeDefined()
    const confirm = within(dialog).getByRole('button', { name: 'Repair' })
    expect(confirm.className).toContain('bg-red-600')
    expect(repairDriftedNotes).not.toHaveBeenCalled()
    fireEvent.click(confirm)

    const line = await within(card).findByText(message)
    expect(line.className).toContain(`text-${color}-fg`)
    expect(repairDriftedNotes).toHaveBeenCalledExactlyOnceWith()
    // The report is used up: another repair needs another check.
    expect(within(card).queryByRole('button', { name: 'Repair' })).toBeNull()
  })

  it('shows why a check failed, and offers no repair from an earlier one', async () => {
    const { card, findDriftedNotes } = setup({ ...NOTHING, drifted: notes(1) })
    check()
    await within(card).findByRole('button', { name: 'Repair' })

    findDriftedNotes.mockRejectedValueOnce(new Error('database is locked'))
    check()
    expect((await within(card).findByText('database is locked')).className).toContain('danger')
    expect(within(card).queryByRole('button', { name: 'Repair' })).toBeNull()

    findDriftedNotes.mockRejectedValueOnce('no message')
    check()
    expect(await within(card).findByText('Check failed')).toBeDefined()
  })

  it('shows why a repair failed', async () => {
    const { card, repairDriftedNotes } = setup(
      { ...NOTHING, drifted: notes(1) },
      new Error('disk full')
    )
    const repair = async () => {
      fireEvent.click(await within(card).findByRole('button', { name: 'Repair' }))
      fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Repair' }))
    }
    check()
    await repair()
    expect((await within(card).findByText('disk full')).className).toContain('danger')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    repairDriftedNotes.mockRejectedValueOnce('no message')
    await repair()
    expect(await within(card).findByText('Repair failed')).toBeDefined()
  })
})

describe('DbUtilities — database copies (#1740)', () => {
  it('shows the empty state when there is no copy of either kind', async () => {
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]) } })

    renderUtilities()

    expect(
      await screen.findByText(
        'No copies yet. Birdbrain makes one before an update that changes the database, and ' +
          'before a restore if a database is open.'
      )
    ).toBeDefined()
    expect(within(copiesCard()).queryByRole('button')).toBeNull()
    expect(screen.queryByText('File names and schema versions show on hover.')).toBeNull()
  })

  it('lists both kinds in one row design, with the details on hover', async () => {
    fakeBridge({
      db: { snapshots: vi.fn().mockResolvedValue([snapshot, restoreCopy, olderSnapshot]) }
    })

    renderUtilities()
    await screen.findByText('Before your latest restore')

    const card = copiesCard()
    // The restore copy is listed first even when the list it came from puts an update copy first.
    expect(
      rowFor(restoreCopy.fileName).compareDocumentPosition(rowFor(snapshot.fileName)) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      within(card).getByText(
        'Birdbrain keeps a copy before each update that changes the database, up to three, and ' +
          'one before your latest restore if a database was open.'
      )
    ).toBeDefined()
    expect(within(card).getByText('Before updates')).toBeDefined()
    expect(
      within(rowFor(restoreCopy.fileName)).getByText(
        `The database you replaced on ${copyDate(restoreCopy.createdAt, 'date')}`
      )
    ).toBeDefined()
    expect(within(rowFor(snapshot.fileName)).getByText('Before an update')).toBeDefined()
    expect(within(rowFor(olderSnapshot.fileName)).getByText('Before an update')).toBeDefined()
    // The second line: when, how long ago, how big.
    expect(
      within(rowFor(restoreCopy.fileName)).getByText(
        new RegExp(`^${copyDate(restoreCopy.createdAt, 'time')} · .+ · 52 MB$`)
      )
    ).toBeDefined()
    expect(rowFor(restoreCopy.fileName).title).toBe(
      `Schema version 27, saved before a restore replaced it · ${restoreCopy.fileName}`
    )
    expect(rowFor(snapshot.fileName).title).toBe(
      `Schema version 26, saved before the update to 27 · ${snapshot.fileName}`
    )
    expect(within(card).queryByText(new RegExp(snapshot.fileName))).toBeNull()
    expect(within(card).queryByText(/Schema v/)).toBeNull()
    expect(within(card).getByText('File names and schema versions show on hover.')).toBeDefined()
  })

  it('confirms a copy restore by saying the current database is copied first', async () => {
    fakeBridge({
      db: {
        isOpen: vi.fn().mockResolvedValue(true),
        snapshots: vi.fn().mockResolvedValue([snapshot])
      }
    })

    renderUtilities()
    await screen.findByText('Before an update')
    fireEvent.click(restoreButtonFor(snapshot.fileName))

    const dialog = confirmDialog()
    await within(dialog).findByText(/^Birdbrain saves a copy/)
    expect(
      within(dialog).getByText(`Restore the copy from ${copyDate(snapshot.createdAt, 'date')}?`)
    ).toBeDefined()
    expect(dialog.textContent).toContain(
      'Birdbrain saves a copy of the current database first, so you can undo this. ' +
        `Anything added after ${copyDate(snapshot.createdAt, 'time')} will not be in the app. ` +
        'Capture files on disk are not changed.'
    )
    // A restore can be undone, so it is not confirmed with the destructive button.
    const confirm = within(dialog).getByRole('button', { name: 'Restore' })
    expect(confirm.className).not.toContain('bg-red-600')
  })

  it('confirms Restore from File before the file picker opens', async () => {
    const restore = vi.fn().mockResolvedValue({ restored: false })
    fakeBridge({
      db: {
        isOpen: vi.fn().mockResolvedValue(true),
        snapshots: vi.fn().mockResolvedValue([]),
        restore
      }
    })

    renderUtilities()
    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))

    const dialog = confirmDialog()
    await within(dialog).findByText(/^Birdbrain saves a copy/)
    expect(within(dialog).getByText('Restore the database from a file?')).toBeDefined()
    expect(dialog.textContent).toContain(
      'Birdbrain saves a copy of the current database first, so you can undo this. Anything ' +
        'not in the file will not be in the app. Capture files on disk are not changed.'
    )
    expect(restore).not.toHaveBeenCalled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Choose file...' }))
    await waitFor(() => expect(restore).toHaveBeenCalledOnce())
    expect(await screen.findByText('Restore cancelled.')).toBeDefined()
  })

  it('reports a copy restore by its date, and Undo restore restores the copy it saved', async () => {
    const restoreSnapshot = vi
      .fn<(params: { fileName: string }) => Promise<DbRestoreResult>>()
      .mockResolvedValueOnce({ restored: true, savedCopy: SAVED })
      .mockResolvedValueOnce({ restored: true, savedCopy: 'before-restore-v27-later.db' })
    const saved: DbSnapshot = {
      ...restoreCopy,
      fileName: SAVED,
      createdAt: '2026-08-03T08:00:00.000Z'
    }
    const snapshots = vi
      .fn()
      .mockResolvedValueOnce([snapshot, olderSnapshot])
      .mockResolvedValue([saved, snapshot, olderSnapshot])
    fakeBridge({ db: { snapshots, restoreSnapshot } })

    renderUtilities()
    await screen.findAllByText('Before an update')
    fireEvent.click(restoreButtonFor(olderSnapshot.fileName))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Restore' }))

    expect(
      await screen.findByText(`Restored the copy from ${copyDate(olderSnapshot.createdAt, 'date')}`)
    ).toBeDefined()
    expect(restoreSnapshot).toHaveBeenCalledWith({ fileName: olderSnapshot.fileName })
    expect(
      screen.getByText('The database you replaced is saved under Database copies.')
    ).toBeDefined()
    // The saved copy is at the top of the list once it is refetched.
    await waitFor(() => expect(rowFor(SAVED)).toBeDefined())
    // The confirmation stays mounted for its exit animation, so it has to be gone before the
    // check below can tell whether Undo restore opened another.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    // No confirmation: undoing is itself a restore that saves a copy first.
    fireEvent.click(screen.getByRole('button', { name: 'Undo restore' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(restoreSnapshot).toHaveBeenLastCalledWith({ fileName: SAVED }))
    expect(
      await screen.findByText(`Restored the copy from ${copyDate(saved.createdAt, 'date')}`)
    ).toBeDefined()
  })

  it('marks only the control that started a restore as in progress', async () => {
    let finish: (value: DbRestoreResult) => void = () => {}
    const restoreSnapshot = vi.fn(
      () =>
        new Promise<DbRestoreResult>((resolve) => {
          finish = resolve
        })
    )
    fakeBridge({
      db: { snapshots: vi.fn().mockResolvedValue([snapshot, olderSnapshot]), restoreSnapshot }
    })

    renderUtilities()
    await screen.findAllByText('Before an update')
    fireEvent.click(restoreButtonFor(snapshot.fileName))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Restore' }))

    // A shared flag would put "Restoring..." on both rows and read as two
    // restores running over one database.
    await waitFor(() =>
      expect(restoreButtonFor(snapshot.fileName).textContent).toBe('Restoring...')
    )
    expect(restoreButtonFor(olderSnapshot.fileName).textContent).toBe('Restore')

    finish({ restored: true, savedCopy: SAVED })
    await waitFor(() => expect(screen.queryByText('Restoring...')).toBeNull())
  })

  it('reports Restore from File, with Undo restore only when a copy was saved', async () => {
    const restore = vi
      .fn()
      .mockResolvedValueOnce({ restored: true, savedCopy: SAVED })
      .mockResolvedValueOnce({ restored: true, savedCopy: null })
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]), restore } })

    renderUtilities()
    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))

    expect(await screen.findByText('Restored the database from the file')).toBeDefined()
    expect(screen.getByRole('button', { name: 'Undo restore' })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Undo restore' })).toBeNull())
    expect(screen.getByText('Restored the database from the file')).toBeDefined()
    expect(
      screen.queryByText('The database you replaced is saved under Database copies.')
    ).toBeNull()
    // #2430: a restore with no database open says that it saved nothing.
    expect(
      within(screen.getByRole('status')).getByText(
        'No copy was saved, because Birdbrain had no database open.'
      )
    ).toBeDefined()
  })

  it('reports a copy restore that saved no copy, with no Undo restore', async () => {
    const restoreSnapshot = vi.fn().mockResolvedValue({ restored: true, savedCopy: null })
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([snapshot]), restoreSnapshot } })

    renderUtilities()
    await screen.findByText('Before an update')
    fireEvent.click(restoreButtonFor(snapshot.fileName))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Restore' }))

    const result = await within(copiesCard()).findByRole('status')
    expect(
      within(result).getByText('No copy was saved, because Birdbrain had no database open.')
    ).toBeDefined()
    expect(within(result).queryByRole('button')).toBeNull()
  })

  // #2430: both confirmations promise a copy only when main says a database is open.
  describe.each([
    {
      confirmation: 'Restore from File',
      open: () => fireEvent.click(screen.getByRole('button', { name: 'Restore from File' })),
      rest: 'Anything not in the file will not be in the app. Capture files on disk are not changed.'
    },
    {
      confirmation: 'a listed copy',
      open: () => fireEvent.click(restoreButtonFor(snapshot.fileName)),
      rest:
        `Anything added after ${copyDate(snapshot.createdAt, 'time')} will not be in the app. ` +
        'Capture files on disk are not changed.'
    }
  ])('the confirmation of $confirmation', ({ open, rest }) => {
    const PROMISED = 'Birdbrain saves a copy of the current database first, so you can undo this.'
    const NO_COPY =
      'Birdbrain has no database open, so it saves no copy of the current file and you cannot ' +
      'undo this.'
    const UNKNOWN =
      'Birdbrain cannot tell whether a database is open, so it may save no copy of the current ' +
      'file and you may not be able to undo this.'

    async function confirmWith(isOpen: () => Promise<boolean>) {
      fakeBridge({ db: { isOpen, snapshots: vi.fn().mockResolvedValue([snapshot]) } })
      const { client } = renderUtilities()
      await screen.findByText('Before an update')
      open()
      return { client, dialog: confirmDialog() }
    }

    it('says that no copy is saved with no database open', async () => {
      const { dialog } = await confirmWith(async () => false)
      expect(await within(dialog).findByText(`${NO_COPY} ${rest}`)).toBeDefined()
      expect(dialog.textContent).not.toContain(PROMISED)
    })

    it('promises no copy when the answer cannot be read', async () => {
      const { client, dialog } = await confirmWith(async () => {
        throw new Error('no answer')
      })
      await waitFor(() =>
        expect(client.getQueryState(dbIsOpenQueryOptions.queryKey)?.status).toBe('error')
      )
      expect(within(dialog).getByText(`${UNKNOWN} ${rest}`)).toBeDefined()
    })

    it('promises no copy before the answer arrives, then follows it', async () => {
      let answer: (open: boolean) => void = () => {}
      const { dialog } = await confirmWith(
        () =>
          new Promise<boolean>((resolve) => {
            answer = resolve
          })
      )
      expect(within(dialog).getByText(`${UNKNOWN} ${rest}`)).toBeDefined()
      answer(true)
      expect(await within(dialog).findByText(`${PROMISED} ${rest}`)).toBeDefined()
    })

    // React Query keeps the earlier answer through a refetch, and after one that fails.
    it('drops an earlier promise while the state is read again and when that read fails', async () => {
      let fail: (err: Error) => void = () => {}
      const isOpen = vi
        .fn<() => Promise<boolean>>()
        .mockResolvedValueOnce(true)
        .mockImplementation(
          () =>
            new Promise<boolean>((_, reject) => {
              fail = reject
            })
        )
      const { client, dialog } = await confirmWith(isOpen)
      await within(dialog).findByText(`${PROMISED} ${rest}`)

      act(() => {
        void client.invalidateQueries({ queryKey: dbIsOpenQueryOptions.queryKey })
      })
      expect(await within(dialog).findByText(`${UNKNOWN} ${rest}`)).toBeDefined()

      fail(new Error('no answer'))
      await waitFor(() =>
        expect(client.getQueryState(dbIsOpenQueryOptions.queryKey)?.status).toBe('error')
      )
      expect(client.getQueryData(dbIsOpenQueryOptions.queryKey)).toBe(true)
      expect(within(dialog).getByText(`${UNKNOWN} ${rest}`)).toBeDefined()
    })
  })

  // Frame 10 of the design: each refusal or failure the handlers send, as it reads.
  it.each([
    {
      code: 'DB_RESTORE_COPY_FAILED',
      message:
        'Birdbrain could not save a copy of the current database first: the disk is full. ' +
        'Nothing was changed.',
      title: 'Not restored'
    },
    {
      code: 'DB_IN_USE',
      message:
        'Another program is reading the database, such as an AI agent connected to Birdbrain. ' +
        'Wait for it to finish or close it, then try the restore again.',
      title: 'Not restored'
    },
    {
      code: 'DB_RESTORE_FAILED',
      message: 'The current database is unchanged and still open.',
      title: 'The restore failed'
    }
  ])('reports $code as "$title" in the card that started it', async ({ code, message, title }) => {
    const restoreSnapshot = vi.fn().mockRejectedValue(ipcError(message, code))
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([snapshot]), restoreSnapshot } })

    renderUtilities()
    await screen.findByText('Before an update')
    fireEvent.click(restoreButtonFor(snapshot.fileName))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Restore' }))

    const result = await within(copiesCard()).findByRole('alert')
    expect(within(result).getByText(title)).toBeDefined()
    expect(within(result).getByText(message)).toBeDefined()
    expect(within(result).queryByRole('button')).toBeNull()
    // And the card is usable again rather than stuck on the row that failed.
    expect(restoreButtonFor(snapshot.fileName).textContent).toBe('Restore')
  })

  // #2431: both restores, when the file was replaced and could not be opened, and when nothing was
  // replaced and the earlier database could not be opened either.
  describe.each([
    {
      source: 'a chosen file',
      channel: 'restore',
      card: restoreCard,
      start: () => {
        fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
        fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))
      }
    },
    {
      source: 'a listed copy',
      channel: 'restoreSnapshot',
      card: copiesCard,
      start: () => {
        fireEvent.click(restoreButtonFor(snapshot.fileName))
        fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Restore' }))
      }
    }
  ])('a restore of $source that ends with no database open', ({ channel, card, start }) => {
    const TITLE = 'The database was restored but could not be opened'

    it('says that the database was restored, and Undo restore restores the saved copy', async () => {
      const restoreSnapshot = vi.fn().mockResolvedValue({ restored: true, savedCopy: null })
      const first = channel === 'restore' ? vi.fn() : restoreSnapshot
      first.mockResolvedValueOnce({ restored: true, openFailed: true, savedCopy: SAVED })
      fakeBridge({
        db: {
          snapshots: vi.fn().mockResolvedValue([snapshot]),
          restoreSnapshot,
          [channel]: first
        }
      })

      renderUtilities()
      await screen.findByText('Before an update')
      start()

      const result = await within(card()).findByRole('alert')
      expect(within(result).getByText(TITLE)).toBeDefined()
      expect(
        within(result).getByText(
          'Birdbrain has no database open. The database you replaced is saved under Database ' +
            'copies.'
        )
      ).toBeDefined()
      expect(screen.queryByText('The restore failed')).toBeNull()

      fireEvent.click(within(result).getByRole('button', { name: 'Undo restore' }))
      await waitFor(() => expect(restoreSnapshot).toHaveBeenLastCalledWith({ fileName: SAVED }))
      expect(await within(card()).findByRole('status')).toBeDefined()
      expect(screen.queryByText(TITLE)).toBeNull()
    })

    it('offers no Undo restore when it saved no copy, though an earlier one is listed', async () => {
      const restore = vi
        .fn()
        .mockResolvedValue({ restored: true, openFailed: true, savedCopy: null })
      fakeBridge({
        db: { snapshots: vi.fn().mockResolvedValue([restoreCopy, snapshot]), [channel]: restore }
      })

      renderUtilities()
      await screen.findByText('Before an update')
      start()

      const result = await within(card()).findByRole('alert')
      expect(within(result).getByText(TITLE)).toBeDefined()
      expect(
        within(result).getByText('Birdbrain has no database open. No copy was saved.')
      ).toBeDefined()
      expect(within(result).queryByRole('button')).toBeNull()
    })

    it('does not say that a restore happened when nothing was replaced', async () => {
      const message =
        'The current database was not replaced, but it could not be opened. Restart Birdbrain.'
      fakeBridge({
        db: {
          snapshots: vi.fn().mockResolvedValue([snapshot]),
          [channel]: vi.fn().mockRejectedValue(ipcError(message, 'DB_REOPEN_FAILED'))
        }
      })

      renderUtilities()
      await screen.findByText('Before an update')
      start()

      const result = await within(card()).findByRole('alert')
      expect(within(result).getByText('The restore failed')).toBeDefined()
      expect(within(result).getByText(message)).toBeDefined()
      expect(within(result).queryByRole('button')).toBeNull()
      expect(screen.queryByText(TITLE)).toBeNull()
    })
  })

  it('reports a Restore from File refusal in its own card', async () => {
    const restore = vi
      .fn()
      .mockRejectedValue(
        ipcError(
          'The chosen file is not a Birdbrain database. Nothing was changed.',
          'DB_RESTORE_REJECTED'
        )
      )
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([snapshot]), restore } })

    renderUtilities()
    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))

    const result = await screen.findByRole('alert')
    expect(within(result).getByText('Not restored')).toBeDefined()
    expect(within(copiesCard()).queryByRole('alert')).toBeNull()
  })

  // A later restore can prune the copy an earlier result's Undo restore names.
  it('shows one result at a time, so a later restore removes the earlier Undo restore', async () => {
    const restoreSnapshot = vi.fn().mockResolvedValue({ restored: true, savedCopy: SAVED })
    const restore = vi
      .fn()
      .mockRejectedValue(
        ipcError(
          'The chosen file is not a Birdbrain database. Nothing was changed.',
          'DB_RESTORE_REJECTED'
        )
      )
    fakeBridge({
      db: { snapshots: vi.fn().mockResolvedValue([snapshot]), restoreSnapshot, restore }
    })

    renderUtilities()
    await screen.findByText('Before an update')
    fireEvent.click(restoreButtonFor(snapshot.fileName))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Restore' }))
    expect(await screen.findByRole('button', { name: 'Undo restore' })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))

    expect(await screen.findByRole('alert')).toBeDefined()
    expect(screen.queryByRole('button', { name: 'Undo restore' })).toBeNull()
    expect(within(copiesCard()).queryByRole('status')).toBeNull()
  })

  // Review of #2424, S2: the file picker opens after the confirmation, so cancelling it is not a
  // restore and leaves the earlier result where it was.
  it('keeps the earlier result and its Undo restore when the file picker is cancelled', async () => {
    const restoreSnapshot = vi.fn().mockResolvedValue({ restored: true, savedCopy: SAVED })
    const restore = vi.fn().mockResolvedValue({ restored: false })
    fakeBridge({
      db: { snapshots: vi.fn().mockResolvedValue([snapshot]), restoreSnapshot, restore }
    })

    renderUtilities()
    await screen.findByText('Before an update')
    fireEvent.click(restoreButtonFor(snapshot.fileName))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Restore' }))
    expect(await screen.findByRole('button', { name: 'Undo restore' })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))

    expect(await screen.findByText('Restore cancelled.')).toBeDefined()
    expect(restore).toHaveBeenCalledOnce()
    expect(
      within(copiesCard()).getByText(
        `Restored the copy from ${copyDate(snapshot.createdAt, 'date')}`
      )
    ).toBeDefined()
    fireEvent.click(within(copiesCard()).getByRole('button', { name: 'Undo restore' }))
    await waitFor(() => expect(restoreSnapshot).toHaveBeenLastCalledWith({ fileName: SAVED }))
  })

  // Review of #2424, R2-1: the same when the earlier result is Restore from File's own, which
  // then shares its card with the cancelled line.
  it('says the picker was cancelled under an earlier Restore from File result', async () => {
    const restoreSnapshot = vi
      .fn()
      .mockResolvedValue({ restored: true, savedCopy: 'before-restore-v27-later.db' })
    const restore = vi
      .fn()
      .mockResolvedValueOnce({ restored: true, savedCopy: SAVED })
      .mockResolvedValueOnce({ restored: false })
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]), restore, restoreSnapshot } })

    renderUtilities()
    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))
    expect(await screen.findByRole('button', { name: 'Undo restore' })).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))

    expect(await screen.findByText('Restore cancelled.')).toBeDefined()
    expect(restore).toHaveBeenCalledTimes(2)
    const card = restoreCard()
    expect(within(card).getByText('Restore cancelled.')).toBeDefined()
    expect(within(card).getByText('Restored the database from the file')).toBeDefined()
    fireEvent.click(within(card).getByRole('button', { name: 'Undo restore' }))
    await waitFor(() => expect(restoreSnapshot).toHaveBeenLastCalledWith({ fileName: SAVED }))
  })

  // Review of #2424, R3-2: the other direction, so the line does not outlive the next result.
  it('drops the cancelled line when a later Restore from File restores', async () => {
    const LATER = 'before-restore-v27-2026-08-04T08-00-00-000Z.db'
    const restoreSnapshot = vi
      .fn()
      .mockResolvedValue({ restored: true, savedCopy: 'before-restore-v27-later.db' })
    const restore = vi
      .fn()
      .mockResolvedValueOnce({ restored: true, savedCopy: SAVED })
      .mockResolvedValueOnce({ restored: false })
      .mockResolvedValueOnce({ restored: true, savedCopy: LATER })
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]), restore, restoreSnapshot } })

    renderUtilities()
    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))
    expect(await screen.findByRole('button', { name: 'Undo restore' })).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))
    expect(await screen.findByText('Restore cancelled.')).toBeDefined()

    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Choose file...' }))
    await waitFor(() => expect(restore).toHaveBeenCalledTimes(3))
    // Undo restore is disabled while the restore runs, so enabled means its result is on screen.
    await waitFor(() =>
      expect(
        (within(restoreCard()).getByRole('button', { name: 'Undo restore' }) as HTMLButtonElement)
          .disabled
      ).toBe(false)
    )
    const card = restoreCard()
    expect(within(card).getByText('Restored the database from the file')).toBeDefined()
    expect(within(card).queryByText('Restore cancelled.')).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: 'Undo restore' }))
    await waitFor(() => expect(restoreSnapshot).toHaveBeenLastCalledWith({ fileName: LATER }))
  })

  it('shows an unreadable database as a dialog only Quit closes', async () => {
    const message =
      'Quit Birdbrain. At the next start, the recovery window offers the copy saved before this ' +
      'restore.'
    const restoreSnapshot = vi.fn().mockRejectedValue(ipcError(message, 'DB_RESTORE_UNREADABLE'))
    const quit = vi.fn(async () => {})
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([snapshot]), restoreSnapshot, quit } })

    renderUtilities()
    await screen.findByText('Before an update')
    fireEvent.click(restoreButtonFor(snapshot.fileName))
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Restore' }))

    // Found by its title: the confirmation may still be leaving the screen.
    const title = await screen.findByText('The restore failed and the database cannot be read')
    const dialog = title.closest('[role="dialog"]') as HTMLElement
    expect(within(dialog).getByText(message)).toBeDefined()
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.getAllByRole('dialog')).toEqual([dialog]))
    expect(within(copiesCard()).queryByRole('alert')).toBeNull()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Quit' }))
    expect(quit).toHaveBeenCalledOnce()
  })
})

describe('DbUtilities — search index rebuild', () => {
  it('reports the link and header search counts beside the text index counts', async () => {
    const rebuildFts = vi.fn().mockResolvedValue({
      rowsIndexed: 5,
      textsHealed: 2,
      fieldExhibitsIndexed: 3,
      fieldExhibitsNoSource: 1,
      fieldExhibitsFailed: 0
    })
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]), rebuildFts } })

    renderUtilities()
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild' }))

    expect(
      await screen.findByText(
        'Rebuilt FTS indexes. 5 rows indexed, 2 text(s) healed from disk. ' +
          'Link and header search: 3 capture(s) indexed, 1 whose stored page was not found, 0 failed.'
      )
    ).toBeDefined()
    expect(rebuildFts).toHaveBeenCalledOnce()
  })
})

describe('DbUtilities — Vacuum card', () => {
  // Vacuum no longer writes planner statistics, so the card promises no faster queries.
  it('says only that Vacuum reclaims space', () => {
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]) } })
    renderUtilities()

    expect(screen.getByText('Reclaim unused space.')).toBeDefined()
    expect(screen.queryByText(/optimi/i)).toBeNull()
  })
})

describe('DbUtilities — card descriptions', () => {
  it.each([
    ['Rebuild FTS Indexes', 'Rebuilds search for Captures and Notes.'],
    ['Repair Notes', 'Finds Notes whose stored plain text or Mentions no longer match the Note.'],
    ['Backup Database', 'Copies the database file alone, without capture files or Manifests.'],
    [
      'Restore Database',
      'Replace the current database with a backup file. Restart Birdbrain after restoring a copy from an older version.'
    ]
  ])('describes what the %s card does', (title, description) => {
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]) } })
    renderUtilities()

    expect(cardFor(title).querySelector('p')?.textContent).toBe(description)
  })

  it('explains the orphan scan in the tooltip of Scan', () => {
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]) } })
    renderUtilities()

    expect(screen.getByRole('button', { name: 'Scan' }).getAttribute('title')).toBe(
      'Finds Captures whose files are missing, and files no record names.'
    )
  })

  it.each(['Purge Archived Cases', 'Find & Clean Orphans', 'Export Table'])(
    'gives the %s card no description',
    (title) => {
      fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([]) } })
      renderUtilities()

      expect(cardFor(title).querySelector('p')).toBeNull()
    }
  )
})

describe('DbUtilities — ages of database copies', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('ages a listed copy as the minutes pass while the panel stays open', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date('2026-08-03T09:00:00.000Z'))
    const copy = { ...restoreCopy, createdAt: '2026-08-03T08:30:00.000Z' }
    fakeBridge({ db: { snapshots: vi.fn().mockResolvedValue([copy]) } })

    renderUtilities()
    expect(await screen.findByText(/ · 30 minutes ago · /)).toBeDefined()

    act(() => {
      vi.advanceTimersByTime(60 * 60_000)
    })
    expect(screen.getByText(/ · 1 hour ago · /)).toBeDefined()
  })

  it('dates a copy that appears after the panel opened from the time it is listed', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    vi.setSystemTime(new Date('2026-08-03T09:00:00.000Z'))
    const later = { ...restoreCopy, createdAt: '2026-08-03T10:00:00.000Z' }
    const snapshots = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([later])
    fakeBridge({ db: { snapshots } })

    const { client } = renderUtilities()
    await screen.findByText(
      'No copies yet. Birdbrain makes one before an update that changes the database, and ' +
        'before a restore if a database is open.'
    )
    act(() => {
      vi.advanceTimersByTime(3 * 60 * 60_000)
    })
    await act(() => client.invalidateQueries({ queryKey: dbSnapshotsQueryOptions.queryKey }))

    // React Query tells the panel about the new list in a later timer task, which act does not wait
    // for.
    const row = await waitFor(() => rowFor(later.fileName))
    expect(within(row).getByText(/ · 2 hours ago · /)).toBeDefined()
  })
})

describe('DbUtilities when the copies read fails (#683)', () => {
  it('shows the failure and a Retry, not the empty text, and keeps Restore from File', async () => {
    const snapshots = vi
      .fn()
      .mockRejectedValueOnce(new Error('database is locked'))
      .mockResolvedValue([snapshot])
    fakeBridge({ db: { snapshots } })
    renderUtilities()

    expect((await within(copiesCard()).findByTestId('read-failed')).textContent).toContain(
      'Failed to load database copies: database is locked'
    )
    expect(screen.queryByText(/No copies yet/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Restore from File' }))
    expect(within(confirmDialog()).getByRole('button', { name: 'Choose file...' })).toBeDefined()
    fireEvent.click(within(confirmDialog()).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(within(copiesCard()).getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Before an update')).toBeDefined()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('does not say there are no copies while they are still being read', () => {
    fakeBridge({ db: { snapshots: vi.fn(() => new Promise(() => {})) } })
    renderUtilities()

    expect(copiesCard()).toBeDefined()
    expect(screen.queryByText(/No copies yet/)).toBeNull()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })

  it('keeps the listed copies when a refetch fails', async () => {
    const snapshots = vi
      .fn()
      .mockResolvedValueOnce([snapshot])
      .mockRejectedValue(new Error('database is locked'))
    fakeBridge({ db: { snapshots } })
    const { client } = renderUtilities()
    await screen.findByText('Before an update')

    // Query results reach the screen on a later tick, so wait for one before looking.
    await act(async () => {
      await client.refetchQueries({ queryKey: dbSnapshotsQueryOptions.queryKey })
      await new Promise((resolve) => setTimeout(resolve, 20))
    })

    expect(client.getQueryState(dbSnapshotsQueryOptions.queryKey)?.status).toBe('error')
    expect(rowFor(snapshot.fileName)).toBeDefined()
    expect(screen.queryByTestId('read-failed')).toBeNull()
  })
})
