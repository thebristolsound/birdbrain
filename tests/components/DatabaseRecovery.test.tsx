// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type {
  DbRecoveryEmptyStartResult,
  DbRecoveryKeepResult,
  DbRecoveryRestoreResult,
  DbRecoveryStartResult,
  DbRecoveryState,
  DbSnapshot
} from '@shared/ipc'
import {
  WINDOW_CONTROLS_LEFT_PROPERTY,
  WINDOW_CONTROLS_RIGHT_PROPERTY
} from '@renderer/lib/windowControls'
import { DatabaseRecovery } from '@renderer/components/recovery/DatabaseRecovery'
import { copyAge, copyDate, copySize } from '@renderer/lib/databaseCopies'
import { fakeBridge } from '../renderer/fakeBridge'

const NOW = Date.parse('2026-12-01T15:00:00.000Z')
const MB = 1024 * 1024

const NEWEST: DbSnapshot = {
  fileName: 'pre-migration-v46-to-v47-2026-11-28T14-02-00-000Z.db',
  kind: 'pre-migration',
  fromVersion: 46,
  toVersion: 47,
  createdAt: '2026-11-28T14:02:00.000Z',
  sizeBytes: 48 * MB
}
const MIDDLE: DbSnapshot = {
  fileName: 'pre-migration-v45-to-v46-2026-11-19T09-15-00-000Z.db',
  kind: 'pre-migration',
  fromVersion: 45,
  toVersion: 46,
  createdAt: '2026-11-19T09:15:00.000Z',
  sizeBytes: 46 * MB
}
const OLDEST: DbSnapshot = {
  fileName: 'pre-migration-v44-to-v45-2026-11-02T17-40-00-000Z.db',
  kind: 'pre-migration',
  fromVersion: 44,
  toVersion: 45,
  createdAt: '2026-11-02T17:40:00.000Z',
  sizeBytes: 41 * MB
}
// The database a restore in Settings replaced (#1740).
const BEFORE_RESTORE: DbSnapshot = {
  fileName: 'before-restore-v47-2026-11-19T09-15-00-000Z.db',
  kind: 'before-restore',
  fromVersion: 47,
  toVersion: null,
  createdAt: '2026-11-19T09:15:00.000Z',
  sizeBytes: 46 * MB
}

// One promise per call, settled by the test, so each state between two calls is on screen.
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function mount(snapshots: DbSnapshot[], state: Partial<DbRecoveryState> = {}) {
  const keep = deferred<DbRecoveryKeepResult>()
  const restore = deferred<DbRecoveryRestoreResult>()
  const start = deferred<DbRecoveryStartResult>()
  const empty = deferred<DbRecoveryEmptyStartResult>()
  const dbRecovery = {
    state: vi.fn(async (): Promise<DbRecoveryState> => ({
      databasePath: '~/Library/Application Support/Birdbrain/birdbrain.db',
      snapshots,
      copiesFolderExists: true,
      ...state
    })),
    keepUnreadable: vi.fn<(fileName: string) => Promise<DbRecoveryKeepResult>>(() => keep.promise),
    restore: vi.fn<(fileName: string) => Promise<DbRecoveryRestoreResult>>(() => restore.promise),
    startAsIs: vi.fn<() => Promise<DbRecoveryStartResult>>(() => start.promise),
    startEmpty: vi.fn<() => Promise<DbRecoveryEmptyStartResult>>(() => empty.promise),
    openCopiesFolder: vi.fn(async () => {}),
    openDataFolder: vi.fn(async () => {}),
    quit: vi.fn(async () => {})
  }
  fakeBridge({ dbRecovery })
  render(<DatabaseRecovery now={() => NOW} />)
  await screen.findByTestId('db-recovery')
  const settle = <T,>(call: { resolve: (value: T) => void }, value: T) =>
    act(async () => call.resolve(value))
  return { dbRecovery, keep, restore, start, empty, settle }
}

const click = (name: string): void => {
  fireEvent.click(screen.getByRole('button', { name }))
}
const radios = (): HTMLInputElement[] => screen.getAllByRole('radio') as HTMLInputElement[]

// From the list to the confirmation and through it.
const confirmRestore = (): void => {
  click('Restore')
  click('Restore')
}

afterEach(cleanup)

describe('the copy line helpers', () => {
  it('writes a date three ways', () => {
    expect(copyDate(NEWEST.createdAt, 'day', 'UTC')).toBe('28 Nov')
    expect(copyDate(NEWEST.createdAt, 'date', 'UTC')).toBe('28 Nov 2026')
    expect(copyDate(NEWEST.createdAt, 'time', 'UTC')).toBe('28 Nov 2026, 14:02')
  })

  it('writes an age in minutes, hours and days', () => {
    const at = (ms: number): string => new Date(NOW - ms).toISOString()
    expect(copyAge(at(20_000), NOW)).toBe('just now')
    expect(copyAge(at(5 * 60_000), NOW)).toBe('5 minutes ago')
    expect(copyAge(at(3 * 3_600_000), NOW)).toBe('3 hours ago')
    expect(copyAge(NEWEST.createdAt, NOW)).toBe('3 days ago')
    expect(copyAge(OLDEST.createdAt, NOW)).toBe('28 days ago')
  })

  it('writes a size in whole units below a gigabyte', () => {
    expect(copySize(0)).toBe('0 B')
    expect(copySize(900)).toBe('900 B')
    expect(copySize(200 * 1024)).toBe('200 KB')
    expect(copySize(48 * MB)).toBe('48 MB')
    expect(copySize(2.5 * 1024 * MB)).toBe('2.5 GB')
  })
})

describe('the startup recovery window', () => {
  it('renders nothing until it knows what is stored', () => {
    fakeBridge({ dbRecovery: { state: vi.fn(() => new Promise<DbRecoveryState>(() => {})) } })
    const { container } = render(<DatabaseRecovery />)
    expect(container.innerHTML).toBe('')
  })

  it('says so and offers to quit when the copies cannot be listed', async () => {
    const quit = vi.fn(async () => {})
    fakeBridge({
      dbRecovery: { state: vi.fn(async () => Promise.reject(new Error('EACCES'))), quit }
    })
    render(<DatabaseRecovery />)

    expect(
      await screen.findByText(
        'Nothing has been changed. Birdbrain could not list the saved copies, so it will quit.'
      )
    ).toBeTruthy()
    expect(
      screen.getByRole('heading', { name: 'Birdbrain could not open its database' })
    ).toBeTruthy()
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Quit'])
    click('Quit')
    expect(quit).toHaveBeenCalledOnce()
  })

  it('names the window in a bar that stays clear of the window controls', async () => {
    await mount([NEWEST])
    const bar = screen.getByRole('banner')
    expect(within(bar).getByText('Birdbrain')).toBeTruthy()
    expect(within(bar).getByText('Database recovery')).toBeTruthy()
    expect(bar.style.paddingLeft).toContain(`var(${WINDOW_CONTROLS_LEFT_PROPERTY}, 0px)`)
    expect(bar.style.paddingRight).toContain(`var(${WINDOW_CONTROLS_RIGHT_PROPERTY}, 0px)`)
  })

  describe('with several copies', () => {
    it('says nothing has changed and lists the copies, newest chosen', async () => {
      await mount([NEWEST, MIDDLE, OLDEST])

      expect(
        screen.getByRole('heading', { name: 'Birdbrain could not read its database' })
      ).toBeTruthy()
      expect(
        screen.getByText(
          'Nothing has been changed. Restore a copy to start Birdbrain, or quit and leave the file as it is.'
        )
      ).toBeTruthy()
      const list = screen.getByRole('radiogroup', { name: 'Copies' })
      expect(within(list).getAllByText('Before an update')).toHaveLength(3)
      expect(radios().map(({ checked }) => checked)).toEqual([true, false, false])
      expect(
        within(list).getByText(`${copyDate(NEWEST.createdAt, 'time')} · 3 days ago · 48 MB`)
      ).toBeTruthy()
      expect(
        screen.getByText(
          'Capture files on disk are not changed. Captures newer than the copy stay on disk and do not show in the app.'
        )
      ).toBeTruthy()
    })

    it('keeps schema versions and the file name in a tooltip', async () => {
      await mount([NEWEST, MIDDLE])
      expect(radios()[0].closest('label')?.title).toBe(
        `Schema version 46, saved before the update to 47 · ${NEWEST.fileName}`
      )
      expect(screen.queryByText(NEWEST.fileName)).toBeNull()
    })

    it('names a copy saved before a restore as one, in the same row design', async () => {
      await mount([NEWEST, BEFORE_RESTORE, OLDEST])
      const list = screen.getByRole('radiogroup', { name: 'Copies' })
      expect(within(list).getAllByText('Before an update')).toHaveLength(2)
      expect(radios()[1].closest('label')?.textContent).toMatch(/^Before a restore/)
      expect(radios()[1].closest('label')?.title).toBe(
        `Schema version 47, saved before a restore replaced it · ${BEFORE_RESTORE.fileName}`
      )
      expect(
        within(list).getByText(
          `${copyDate(BEFORE_RESTORE.createdAt, 'time')} · 12 days ago · 46 MB`
        )
      ).toBeTruthy()
    })

    it('offers no folder link, no file picker and no empty start', async () => {
      await mount([NEWEST, MIDDLE])
      expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
        'Quit',
        'Restore'
      ])
      expect(document.querySelector('input[type="file"]')).toBeNull()
    })

    it('quits from the list', async () => {
      const { dbRecovery } = await mount([NEWEST, MIDDLE])
      click('Quit')
      expect(dbRecovery.quit).toHaveBeenCalledOnce()
      expect(dbRecovery.keepUnreadable).not.toHaveBeenCalled()
      expect(dbRecovery.restore).not.toHaveBeenCalled()
    })
  })

  describe('with one copy', () => {
    it('links to the copies folder', async () => {
      const { dbRecovery } = await mount([NEWEST])
      click('Open the copies folder')
      expect(dbRecovery.openCopiesFolder).toHaveBeenCalledOnce()
      expect(screen.queryByRole('button', { name: 'Open the data folder' })).toBeNull()
    })

    it('says so when the folder does not open', async () => {
      const { dbRecovery } = await mount([NEWEST])
      dbRecovery.openCopiesFolder.mockRejectedValue(new Error('Could not open the folder'))
      click('Open the copies folder')
      expect((await screen.findByRole('alert')).textContent).toBe(
        'Birdbrain could not open the folder.'
      )
    })
  })

  describe('with no copy', () => {
    it('says there is no copy, names the file and offers only to quit', async () => {
      const { dbRecovery } = await mount([])

      expect(
        screen.getByText(
          'Nothing has been changed. There is no saved copy to restore, so Birdbrain will quit and leave the file as it is.'
        )
      ).toBeTruthy()
      expect(screen.getByText('Database file')).toBeTruthy()
      expect(screen.getByText('~/Library/Application Support/Birdbrain/birdbrain.db')).toBeTruthy()
      expect(screen.getByText('Keep this file.')).toBeTruthy()
      expect(screen.queryByRole('radiogroup')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull()

      click('Open the data folder')
      expect(dbRecovery.openDataFolder).toHaveBeenCalledOnce()
      click('Open the copies folder')
      expect(dbRecovery.openCopiesFolder).toHaveBeenCalledOnce()
      click('Quit')
      expect(dbRecovery.quit).toHaveBeenCalledOnce()
    })

    it('leaves the copies folder link out when there is no such folder', async () => {
      await mount([], { copiesFolderExists: false })
      expect(screen.getByRole('button', { name: 'Open the data folder' })).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Open the copies folder' })).toBeNull()
    })

    it('says so when the data folder does not open', async () => {
      const { dbRecovery } = await mount([])
      dbRecovery.openDataFolder.mockRejectedValue(new Error('Could not open the folder'))
      click('Open the data folder')
      expect((await screen.findByRole('alert')).textContent).toBe(
        'Birdbrain could not open the folder.'
      )
    })
  })

  describe('restoring', () => {
    it('asks before it restores the chosen copy, and goes back without restoring', async () => {
      const { dbRecovery } = await mount([NEWEST, MIDDLE, OLDEST])
      fireEvent.click(radios()[1])
      click('Restore')

      const date = copyDate(MIDDLE.createdAt, 'date')
      expect(screen.getByRole('heading', { name: `Restore the copy from ${date}?` })).toBeTruthy()
      expect(
        screen.getByText(
          'Birdbrain first copies the unreadable file to the copies folder and keeps it. Then it ' +
            `replaces the database with the copy from ${copyDate(MIDDLE.createdAt, 'time')}.`
        )
      ).toBeTruthy()
      expect(
        screen.getByText(
          'Anything recorded after that time is not in the copy. Capture files on disk are not changed.'
        )
      ).toBeTruthy()
      expect(dbRecovery.keepUnreadable).not.toHaveBeenCalled()

      click('Back')
      expect(radios().map(({ checked }) => checked)).toEqual([false, true, false])
      expect(dbRecovery.keepUnreadable).not.toHaveBeenCalled()
      expect(dbRecovery.restore).not.toHaveBeenCalled()
    })

    it('copies the unreadable file, then restores, then says it is starting', async () => {
      const { dbRecovery, keep, restore, settle } = await mount([NEWEST, MIDDLE])
      confirmRestore()

      const date = copyDate(NEWEST.createdAt, 'date')
      expect(screen.getByRole('heading', { name: `Restoring the copy from ${date}` })).toBeTruthy()
      expect(screen.getByText('Copying the unreadable file to the copies folder')).toBeTruthy()
      expect(dbRecovery.keepUnreadable).toHaveBeenCalledWith(NEWEST.fileName)
      expect(dbRecovery.restore).not.toHaveBeenCalled()

      await settle(keep, { status: 'kept' })
      expect(screen.getByText('Copied the unreadable file to the copies folder')).toBeTruthy()
      expect(screen.getByText('Restoring the copy')).toBeTruthy()
      expect(dbRecovery.restore).toHaveBeenCalledWith(NEWEST.fileName)

      await settle(restore, { status: 'restored' })
      expect(screen.getByRole('status').textContent).toBe(
        `Restored the copy from ${date}. Starting Birdbrain...`
      )
      expect(screen.queryAllByRole('button')).toEqual([])
    })

    const READABLE =
      'Birdbrain can read the database now. Nothing was replaced. Starting Birdbrain...'

    it('says it is starting, with nothing replaced, when the file reads again', async () => {
      const { dbRecovery, keep, settle } = await mount([NEWEST, MIDDLE])
      confirmRestore()
      await settle(keep, { status: 'readable' })

      expect(screen.getByRole('status').textContent).toBe(READABLE)
      expect(dbRecovery.restore).not.toHaveBeenCalled()
      expect(screen.queryAllByRole('button')).toEqual([])
    })

    it('says the same when the restore step finds the file readable', async () => {
      const { keep, restore, settle } = await mount([NEWEST])
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, { status: 'readable' })

      expect(screen.getByRole('status').textContent).toBe(READABLE)
    })

    it('marks a refused copy, keeps the others on offer and chooses the next', async () => {
      const { dbRecovery, keep, settle } = await mount([NEWEST, MIDDLE])
      confirmRestore()
      await settle(keep, { status: 'snapshot_refused' })

      expect(screen.getByRole('alert').textContent).toBe(
        `The copy from ${copyDate(NEWEST.createdAt, 'day')} could not be read. ` +
          'Nothing was replaced. Choose another copy.'
      )
      expect(screen.getByText('This copy could not be read either')).toBeTruthy()
      expect(radios().map(({ disabled, checked }) => [disabled, checked])).toEqual([
        [true, false],
        [false, true]
      ])
      expect(dbRecovery.restore).not.toHaveBeenCalled()

      // The notice goes once the operator moves on to another copy.
      click('Restore')
      expect(screen.queryByRole('alert')).toBeNull()
    })

    it('leaves nothing to choose when the only copy is refused', async () => {
      const { keep, settle } = await mount([NEWEST])
      confirmRestore()
      await settle(keep, { status: 'snapshot_refused' })

      expect(screen.getByRole('alert').textContent).toBe(
        `The copy from ${copyDate(NEWEST.createdAt, 'day')} could not be read. Nothing was replaced.`
      )
      expect((screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement).disabled).toBe(
        true
      )
      expect(screen.getByRole('button', { name: 'Quit' })).toBeTruthy()
    })

    it.each([
      ['disk-full', ': the disk is full.'],
      ['no-permission', ': Birdbrain does not have permission.'],
      ['unknown', '.']
    ] as const)('says nothing was replaced when the copy fails (%s)', async (cause, ending) => {
      const { dbRecovery, keep, settle } = await mount([NEWEST, MIDDLE])
      confirmRestore()
      await settle(keep, { status: 'copy_failed', cause })

      expect(screen.getByRole('alert').textContent).toBe(
        'Nothing was replaced. Birdbrain could not copy the unreadable file to the copies ' +
          `folder${ending}`
      )
      expect(dbRecovery.restore).not.toHaveBeenCalled()
      expect(radios().map(({ checked }) => checked)).toEqual([true, false])
    })

    it('reports a copy step that throws as a failed copy', async () => {
      const { dbRecovery, keep } = await mount([NEWEST])
      confirmRestore()
      await act(async () => keep.reject(new Error('no handler')))

      expect(screen.getByRole('alert').textContent).toBe(
        'Nothing was replaced. Birdbrain could not copy the unreadable file to the copies folder.'
      )
      expect(dbRecovery.restore).not.toHaveBeenCalled()
    })

    it('says the restore failed and that the unreadable file is kept', async () => {
      const { keep, restore, settle } = await mount([NEWEST, MIDDLE])
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, { status: 'restore_failed' })

      expect(screen.getByRole('alert').textContent).toBe(
        'The restore failed. The unreadable file is kept in the copies folder. ' +
          'Choose another copy, or quit.'
      )
      expect(radios().map(({ disabled }) => disabled)).toEqual([false, false])
    })

    const CHANGED =
      'A restore failed and may have changed the database file. The file as it was is in ' +
      'the copies folder. Restore a copy to start Birdbrain, or quit.'

    it('stops saying nothing has changed once a restore has failed', async () => {
      const { keep, restore, settle } = await mount([NEWEST, MIDDLE])
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, { status: 'restore_failed' })

      expect(screen.getByText(CHANGED)).toBeTruthy()
      expect(document.body.textContent).not.toContain('Nothing has been changed')
      expect(document.body.textContent).not.toContain('leave the file as it is')

      // It stays that way after the notice is gone and the operator comes back to the list.
      click('Restore')
      click('Back')
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByText(CHANGED)).toBeTruthy()
    })

    it.each<DbRecoveryKeepResult>([
      { status: 'snapshot_refused' },
      { status: 'copy_failed', cause: 'unknown' }
    ])('still says nothing has changed after %o, which replaces nothing', async (result) => {
      const { keep, settle } = await mount([NEWEST, MIDDLE])
      confirmRestore()
      await settle(keep, result)

      expect(document.body.textContent).toContain('Nothing has been changed.')
    })

    it('reports a restore step that throws as a failed restore', async () => {
      const { keep, restore, settle } = await mount([NEWEST])
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await act(async () => restore.reject(new Error('no handler')))

      expect(screen.getByRole('alert').textContent).toContain('The restore failed.')
      expect(screen.getByText(CHANGED)).toBeTruthy()
    })

    // One restore may reach the replace. When it fails there, the window offers no other.
    const KEPT = '~/Library/Application Support/Birdbrain/db-snapshots/unreadable-database-1.db'

    const expectEndedScreen = (): void => {
      expect(
        screen.getByRole('heading', { name: 'Birdbrain could not restore its database' })
      ).toBeTruthy()
      expect(
        screen.getByText(
          'A restore failed and may have changed the database file. The file as it was is in ' +
            'the copies folder. Birdbrain will not try another restore. Quit, and keep the copy below.'
        )
      ).toBeTruthy()
      expect(screen.getByText('Copy of the file as it was')).toBeTruthy()
      expect(screen.getByText(KEPT)).toBeTruthy()
      // Quit and the two folder links, and nothing that restores or chooses a copy.
      expect(screen.getAllByRole('button').map(({ textContent }) => textContent)).toEqual([
        'Open the data folder',
        'Open the copies folder',
        'Quit'
      ])
      expect(screen.queryAllByRole('radio')).toEqual([])
      expect(document.body.textContent).not.toContain('Nothing has been changed')
    }

    it('offers only to quit, and names the kept copy, when the restore ends the recovery', async () => {
      const { dbRecovery, keep, restore, settle } = await mount([NEWEST, MIDDLE], {
        copiesFolderExists: false
      })
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, { status: 'ended', keptCopyPath: KEPT })

      expectEndedScreen()
      click('Open the copies folder')
      click('Open the data folder')
      expect(dbRecovery.openCopiesFolder).toHaveBeenCalledOnce()
      expect(dbRecovery.openDataFolder).toHaveBeenCalledOnce()
      click('Quit')
      expect(dbRecovery.quit).toHaveBeenCalledOnce()
      expect(dbRecovery.restore).toHaveBeenCalledOnce()
    })

    it('shows the same screen when the copy step says the recovery has ended', async () => {
      const { dbRecovery, keep, settle } = await mount([NEWEST])
      confirmRestore()
      await settle(keep, { status: 'ended', keptCopyPath: KEPT })

      expectEndedScreen()
      expect(dbRecovery.restore).not.toHaveBeenCalled()
    })

    it('says so on that screen when a folder does not open', async () => {
      const { dbRecovery, keep, restore, settle } = await mount([NEWEST])
      dbRecovery.openCopiesFolder.mockRejectedValue(new Error('Could not open the folder'))
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, { status: 'ended', keptCopyPath: KEPT })
      click('Open the copies folder')

      expect((await screen.findByRole('alert')).textContent).toBe(
        'Birdbrain could not open the folder.'
      )
    })

    it.each<[DbRecoveryRestoreResult, string]>([
      [{ status: 'snapshot_refused' }, 'could not be read. Nothing was replaced.'],
      [{ status: 'copy_failed', cause: 'disk-full' }, 'Nothing was replaced.']
    ])('reports %o from the restore step in its own words', async (result, text) => {
      const { keep, restore, settle } = await mount([NEWEST, MIDDLE])
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, result)

      expect(screen.getByRole('alert').textContent).toContain(text)
    })
  })

  // #429: the launch found no database file and at least one copy.
  describe('when the database file is not there', () => {
    const gone = { databaseMissing: true } as const
    const buttons = (): Array<string | null> =>
      screen.getAllByRole('button').map(({ textContent }) => textContent)

    it('says the file is not there, lists the copies and offers a restore first', async () => {
      const { dbRecovery } = await mount([NEWEST, BEFORE_RESTORE, OLDEST], gone)

      expect(
        screen.getByRole('heading', { name: 'Birdbrain could not find its database' })
      ).toBeTruthy()
      expect(
        screen.getByText(
          'The database file is not there. Nothing has been changed. Restore a copy, start ' +
            'with an empty database, or quit.'
        )
      ).toBeTruthy()
      expect(radios().map(({ checked }) => checked)).toEqual([true, false, false])
      expect(buttons()).toEqual([
        'Open the data folder',
        'Open the copies folder',
        'Quit',
        'Start with an empty database',
        'Restore'
      ])
      expect(
        ['Quit', 'Start with an empty database', 'Restore'].map((name) =>
          screen.getByRole('button', { name }).className.includes('bg-accent-fill')
        )
      ).toEqual([false, false, true])
      click('Quit')
      expect(dbRecovery.quit).toHaveBeenCalledOnce()
    })

    it('says there is no copy, and offers the empty start, when the copies are gone', async () => {
      await mount([], { ...gone, copiesFolderExists: false })

      expect(
        screen.getByText(
          'The database file is not there, and there is no saved copy now. Start with an empty ' +
            'database, or quit.'
        )
      ).toBeTruthy()
      expect(document.body.textContent).not.toContain('Keep this file')
      expect(buttons()).toEqual(['Open the data folder', 'Quit', 'Start with an empty database'])
    })

    it('restores the copy without naming a file it copies first', async () => {
      const { dbRecovery, keep, restore, settle } = await mount([NEWEST], gone)
      click('Restore')

      expect(
        screen.getByText(
          'The database file is not there. Birdbrain puts the copy from ' +
            `${copyDate(NEWEST.createdAt, 'time')} in its place.`
        )
      ).toBeTruthy()
      click('Restore')
      expect(screen.getByRole('status').textContent).toBe('Restoring the copy')
      await settle(keep, { status: 'kept' })
      expect(screen.getByRole('status').textContent).toBe('Restoring the copy')
      expect(dbRecovery.restore).toHaveBeenCalledWith(NEWEST.fileName)
      await settle(restore, { status: 'restored' })
      expect(screen.getByRole('status').textContent).toBe(
        `Restored the copy from ${copyDate(NEWEST.createdAt, 'date')}. Starting Birdbrain...`
      )
    })

    it.each([
      ['disk-full', ': the disk is full.'],
      ['no-permission', ': Birdbrain does not have permission.'],
      ['unknown', '.']
    ] as const)('says nothing was changed when the copy fails (%s)', async (cause, ending) => {
      const { keep, settle } = await mount([NEWEST], gone)
      confirmRestore()
      await settle(keep, { status: 'copy_failed', cause })

      expect((await screen.findByRole('alert')).textContent).toBe(
        'Nothing was changed. Birdbrain could not copy what is left of the database to the ' +
          `copies folder${ending}`
      )
    })

    it('stops saying nothing has been changed once a restore has failed', async () => {
      const { keep, restore, settle } = await mount([NEWEST], gone)
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, { status: 'restore_failed' })

      expect((await screen.findByRole('alert')).textContent).toBe(
        'The restore failed. Choose another copy, start with an empty database, or quit.'
      )
      expect(
        screen.getByText(
          'The database file is not there, and a restore failed. Restore a copy, start with an ' +
            'empty database, or quit.'
        )
      ).toBeTruthy()
      expect(document.body.textContent).not.toContain('Nothing has been changed')
    })

    it.each([
      ['nothing was kept', null],
      ['a log was kept', '~/db-snapshots/unreadable-database-2026-12-06T10-00-00-000Z.db-wal'],
      ['an index was kept', '~/db-snapshots/unreadable-database-2026-12-06T10-00-00-000Z.db-shm']
    ])('offers only to quit when the restore ends the recovery and %s', async (_what, path) => {
      const { keep, restore, settle } = await mount([NEWEST], gone)
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, { status: 'ended', keptCopyPath: path })

      expect(
        screen.getByRole('heading', { name: 'Birdbrain could not restore its database' })
      ).toBeTruthy()
      expect(
        screen.getByText(
          'A restore failed, and Birdbrain will not try another one now. Quit, and start ' +
            'Birdbrain again to choose a copy.'
        )
      ).toBeTruthy()
      const text = document.body.textContent ?? ''
      expect(text.includes(`Copy kept before the restore: ${path}`)).toBe(path !== null)
      expect(text.includes('Copy kept before the restore')).toBe(path !== null)
      expect(text).not.toContain('Copy of the file as it was')
      expect(buttons()).toEqual(['Open the data folder', 'Open the copies folder', 'Quit'])
    })
  })

  describe('the empty start', () => {
    const gone = { databaseMissing: true } as const
    const EMPTY = 'Start with an empty database'
    const DATABASE = '~/Library/Application Support/Birdbrain/birdbrain.db'
    const FILE_PRESENT =
      'A database file is there now, so Birdbrain did not start with an empty one. Nothing was ' +
      'changed.'
    const thereNow = (snapshots: DbSnapshot[]): DbRecoveryState => ({
      databasePath: DATABASE,
      snapshots,
      copiesFolderExists: true
    })
    const chooseEmpty = (): void => {
      click(EMPTY)
      click('Start')
    }

    it('asks first, and goes back with no call made', async () => {
      const { dbRecovery } = await mount([NEWEST, MIDDLE], gone)
      click(EMPTY)

      expect(screen.getByRole('heading', { name: 'Start with an empty database?' })).toBeTruthy()
      expect(
        screen.getByText(
          'Birdbrain creates a new database that holds none of your earlier Cases. The saved ' +
            'copies and the capture files stay on disk.'
        )
      ).toBeTruthy()
      expect(screen.getAllByRole('button').map(({ textContent }) => textContent)).toEqual([
        'Back',
        'Start'
      ])
      click('Back')

      expect(
        screen.getByRole('heading', { name: 'Birdbrain could not find its database' })
      ).toBeTruthy()
      expect(dbRecovery.startEmpty).not.toHaveBeenCalled()
      expect(dbRecovery.state).toHaveBeenCalledOnce()
    })

    it('starts once confirmed, takes no second call meanwhile, and says so', async () => {
      const { dbRecovery, empty, settle } = await mount([NEWEST], gone)
      chooseEmpty()
      click('Start')
      click('Back')
      expect(dbRecovery.startEmpty).toHaveBeenCalledOnce()

      await settle(empty, { status: 'started' })

      expect(screen.getByRole('status').textContent).toBe(
        'Starting Birdbrain with an empty database...'
      )
      expect(screen.queryAllByRole('button')).toEqual([])
      expect(dbRecovery.restore).not.toHaveBeenCalled()
    })

    it('stays on offer when every copy is refused', async () => {
      const { keep, settle } = await mount([NEWEST], gone)
      confirmRestore()
      await settle(keep, { status: 'snapshot_refused' })

      expect((screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement).disabled).toBe(
        true
      )
      expect((screen.getByRole('button', { name: EMPTY }) as HTMLButtonElement).disabled).toBe(
        false
      )
    })

    it('shows the unreadable file that came back, and offers no empty start on it', async () => {
      const { dbRecovery, empty, settle } = await mount([NEWEST], gone)
      dbRecovery.state.mockResolvedValue(thereNow([NEWEST]))
      chooseEmpty()
      await settle(empty, { status: 'file_present' })

      expect((await screen.findByRole('alert')).textContent).toBe(FILE_PRESENT)
      expect(
        screen.getByRole('heading', { name: 'Birdbrain could not read its database' })
      ).toBeTruthy()
      expect(screen.queryByRole('button', { name: EMPTY })).toBeNull()
    })

    it('says it is starting when the file that came back reads', async () => {
      const { empty, settle } = await mount([NEWEST], gone)
      chooseEmpty()
      await settle(empty, { status: 'readable' })

      expect(screen.getByRole('status').textContent).toBe(
        'Birdbrain can read the database now. Nothing was replaced. Starting Birdbrain...'
      )
    })

    it('says so when a leftover log cannot be kept, and reads the state again', async () => {
      const { dbRecovery, empty, settle } = await mount([NEWEST], gone)
      chooseEmpty()
      await settle(empty, { status: 'copy_failed', cause: 'disk-full' })

      expect((await screen.findByRole('alert')).textContent).toBe(
        'Nothing was changed. Birdbrain could not copy what is left of the database to the ' +
          'copies folder: the disk is full.'
      )
      expect(dbRecovery.state).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('button', { name: EMPTY })).toBeTruthy()
    })

    it.each<[string, (empty: ReturnType<typeof deferred<DbRecoveryEmptyStartResult>>) => void]>([
      ['is not offered', (empty) => empty.resolve({ status: 'not_offered' })],
      ['throws', (empty) => empty.reject(new Error('no handler'))]
    ])('says nothing was replaced when the start %s', async (_what, answer) => {
      const { dbRecovery, empty } = await mount([NEWEST], gone)
      chooseEmpty()
      await act(async () => answer(empty))

      expect((await screen.findByRole('alert')).textContent).toBe(
        'Birdbrain did not start. Nothing was replaced.'
      )
      expect(dbRecovery.state).toHaveBeenCalledTimes(2)
      expect(screen.getByRole('button', { name: EMPTY })).toBeTruthy()
    })

    // The service removes the leftover logs one after the other, so a start that throws can
    // have removed the first.
    it.each<[string, () => Promise<DbRecoveryState>, string]>([
      [
        'the file still gone',
        async () => ({ ...thereNow([NEWEST]), ...gone }),
        'The database file is not there. Restore a copy, start with an empty database, or quit.'
      ],
      [
        'an unreadable file there',
        async () => thereNow([NEWEST]),
        'Restore a copy to start Birdbrain, or quit and leave the file as it is.'
      ],
      [
        'an unreadable file there and no copy',
        async () => thereNow([]),
        'There is no saved copy to restore, so Birdbrain will quit and leave the file as it is.'
      ],
      [
        'a state that cannot be read',
        async () => Promise.reject(new Error('EACCES')),
        'Birdbrain could not list the saved copies, so it will quit.'
      ]
    ])(
      'does not say that nothing changed after a start that threw, with %s',
      async (_what, state, text) => {
        const { dbRecovery, empty } = await mount([NEWEST], gone)
        dbRecovery.state.mockImplementation(state)
        chooseEmpty()
        await act(async () => empty.reject(new Error('EPERM')))

        expect(await screen.findByText(text)).toBeTruthy()
        expect(document.body.textContent).not.toContain('Nothing has been changed')
      }
    )

    it('can be confirmed again after a start that failed', async () => {
      const { dbRecovery, empty } = await mount([NEWEST], gone)
      chooseEmpty()
      await act(async () => empty.reject(new Error('EPERM')))
      await screen.findByRole('alert')

      chooseEmpty()

      expect(dbRecovery.startEmpty).toHaveBeenCalledTimes(2)
      await screen.findByRole('alert')
    })

    it('still does not say so when the next start answers that a log was not kept', async () => {
      const { dbRecovery, empty } = await mount([NEWEST], gone)
      chooseEmpty()
      await act(async () => empty.reject(new Error('EPERM')))
      await screen.findByRole('alert')

      dbRecovery.startEmpty.mockResolvedValue({ status: 'copy_failed', cause: 'disk-full' })
      chooseEmpty()

      expect(await screen.findByText(/could not copy what is left of the database/)).toBeTruthy()
      expect(document.body.textContent).not.toContain('Nothing has been changed')
    })

    it('ends when the recovery has ended', async () => {
      const { empty, settle } = await mount([NEWEST], gone)
      chooseEmpty()
      await settle(empty, { status: 'ended', keptCopyPath: null })

      expect(
        screen.getByRole('heading', { name: 'Birdbrain could not restore its database' })
      ).toBeTruthy()
    })

    it('follows a file that came back when a restore fails, and claims no kept copy', async () => {
      const { dbRecovery, keep, restore, settle } = await mount([NEWEST, MIDDLE], gone)
      dbRecovery.state.mockResolvedValue(thereNow([MIDDLE]))
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, { status: 'restore_failed' })

      expect((await screen.findByRole('alert')).textContent).toBe(
        'The restore failed. A database file is there now, and Birdbrain did not change it. ' +
          'Choose a copy, or quit.'
      )
      expect(
        screen.getByRole('heading', { name: 'Birdbrain could not read its database' })
      ).toBeTruthy()
      expect(document.body.textContent).not.toMatch(/not there|is kept|in the copies folder/)
      expect(radios().map(({ checked }) => checked)).toEqual([true])
    })

    it('claims no kept copy when a file comes back only after a restore had failed', async () => {
      const { dbRecovery, keep, restore, empty, settle } = await mount([NEWEST], gone)
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, { status: 'restore_failed' })
      dbRecovery.state.mockResolvedValue(thereNow([NEWEST]))
      chooseEmpty()
      await settle(empty, { status: 'file_present' })

      expect((await screen.findByRole('alert')).textContent).toBe(FILE_PRESENT)
      expect(document.body.textContent).not.toContain('is in the copies folder')
    })

    it('follows a file that came back when the copy step fails', async () => {
      const { dbRecovery, keep, settle } = await mount([NEWEST], gone)
      dbRecovery.state.mockResolvedValue(thereNow([NEWEST]))
      confirmRestore()
      await settle(keep, { status: 'copy_failed', cause: 'unknown' })

      expect((await screen.findByRole('alert')).textContent).toBe(
        'Nothing was replaced. Birdbrain could not copy the unreadable file to the copies folder.'
      )
      expect(document.body.textContent).not.toContain('not there')
    })

    it.each<[string, DbRecoveryKeepResult, string]>([
      ['a copy step', { status: 'copy_failed', cause: 'unknown' }, 'Nothing has been changed. '],
      ['a restore', { status: 'kept' }, '']
    ])('quits when the state cannot be read again after %s fails', async (_what, kept, lead) => {
      const { dbRecovery, keep, restore } = await mount([NEWEST], gone)
      dbRecovery.state.mockRejectedValue(new Error('EACCES'))
      confirmRestore()
      await act(async () => keep.resolve(kept))
      if (kept.status === 'kept') await act(async () => restore.reject(new Error('no handler')))

      expect(
        screen.getByRole('heading', { name: 'Birdbrain could not open its database' })
      ).toBeTruthy()
      expect(screen.getByText(/could not list the saved copies/).textContent).toBe(
        `${lead}Birdbrain could not list the saved copies, so it will quit.`
      )
    })
  })

  // The launch after a restore that ended a recovery: the marker opens the window whatever
  // the file is, and only here may the operator start on the file as it is.
  describe('after a restore that failed on an earlier start', () => {
    const KEPT = '~/Library/Application Support/Birdbrain/db-snapshots/unreadable-database-1.db'
    const LEAD = 'A restore failed on an earlier start and may have changed the database file.'
    const reads = { keptCopyPath: KEPT, keptCopyFound: true, database: 'reads' } as const
    const buttons = (): Array<string | null> =>
      screen.getAllByRole('button').map(({ textContent }) => textContent)

    it('names the kept copy and offers a restore, a start on the file as it is, and quit', async () => {
      const { dbRecovery } = await mount([NEWEST, MIDDLE], { earlierFailure: reads })

      expect(screen.getByRole('heading', { name: 'An earlier restore failed' })).toBeTruthy()
      expect(
        screen.getByText(
          `${LEAD} Birdbrain can read the file now. Restore a copy, start on the file as it is, or quit.`
        )
      ).toBeTruthy()
      expect(screen.getByText('Copy of the file as it was')).toBeTruthy()
      expect(screen.getByText(KEPT)).toBeTruthy()
      expect(screen.queryByText(/did not find/)).toBeNull()
      expect(radios().map(({ checked }) => checked)).toEqual([true, false])
      expect(buttons()).toEqual([
        'Open the data folder',
        'Open the copies folder',
        'Quit',
        'Start on the file as it is',
        'Restore'
      ])
      expect(document.body.textContent).not.toContain('Nothing has been changed')
      click('Quit')
      expect(dbRecovery.quit).toHaveBeenCalledOnce()
      expect(dbRecovery.startAsIs).not.toHaveBeenCalled()
    })

    it('asks before it starts on the file as it is, and goes back without starting', async () => {
      const { dbRecovery } = await mount([NEWEST], { earlierFailure: reads })
      click('Start on the file as it is')

      expect(screen.getByRole('heading', { name: 'Start on the file as it is?' })).toBeTruthy()
      expect(
        screen.getByText(
          'Birdbrain opens the database file as it is now and replaces nothing. The earlier ' +
            'restore may have changed the file, so it may not hold what it held before.'
        )
      ).toBeTruthy()
      expect(
        screen.getByText(
          'Birdbrain will not show this window for that restore again. The copy of the file as ' +
            'it was stays in the copies folder.'
        )
      ).toBeTruthy()
      expect(buttons()).toEqual(['Back', 'Start'])
      click('Back')

      expect(screen.getByRole('heading', { name: 'An earlier restore failed' })).toBeTruthy()
      expect(dbRecovery.startAsIs).not.toHaveBeenCalled()
    })

    it.each([
      ['with a path the copy is not at', KEPT],
      ['with no path', null]
    ])('does not say the copy stays when it was not found, %s', async (_what, keptCopyPath) => {
      await mount([NEWEST], {
        earlierFailure: { keptCopyPath, keptCopyFound: false, database: 'reads' }
      })
      click('Start on the file as it is')

      expect(
        screen.getByText(
          'Birdbrain will not show this window for that restore again. Birdbrain did not find ' +
            'the copy it kept of the file as it was.'
        )
      ).toBeTruthy()
      expect(document.body.textContent).not.toContain('stays in the copies folder')
    })

    it('starts on the file as it is once confirmed, and says nothing was replaced', async () => {
      const { dbRecovery, start, settle } = await mount([NEWEST], { earlierFailure: reads })
      click('Start on the file as it is')
      click('Start')
      await settle(start, { status: 'started' })

      expect(dbRecovery.startAsIs).toHaveBeenCalledOnce()
      expect(screen.getByRole('status').textContent).toBe(
        'Nothing was replaced. Starting Birdbrain on the file as it is...'
      )
      expect(dbRecovery.keepUnreadable).not.toHaveBeenCalled()
      expect(dbRecovery.restore).not.toHaveBeenCalled()
    })

    it('stops offering the start when the file cannot be read by then', async () => {
      const { start, settle } = await mount([NEWEST], { earlierFailure: reads })
      click('Start on the file as it is')
      click('Start')
      await settle(start, { status: 'unreadable' })

      expect(screen.getByRole('alert').textContent).toBe(
        'Birdbrain cannot read the file now, so it did not start. Nothing was replaced.'
      )
      expect(buttons()).toEqual([
        'Open the data folder',
        'Open the copies folder',
        'Quit',
        'Restore'
      ])
      expect(
        screen.getByText(
          `${LEAD} Birdbrain cannot read the file. Restore a copy to start Birdbrain, or quit.`
        )
      ).toBeTruthy()
    })

    it('reports a start that throws, and still offers it', async () => {
      const { start } = await mount([NEWEST], { earlierFailure: reads })
      click('Start on the file as it is')
      click('Start')
      await act(async () => start.reject(new Error('no handler')))

      expect(screen.getByRole('alert').textContent).toBe(
        'Birdbrain did not start. Nothing was replaced.'
      )
      expect(screen.getByRole('button', { name: 'Start on the file as it is' })).toBeTruthy()
    })

    it('shows the no-retry screen when the start says the recovery has ended', async () => {
      const { start, settle } = await mount([NEWEST], { earlierFailure: reads })
      click('Start on the file as it is')
      click('Start')
      await settle(start, { status: 'ended', keptCopyPath: KEPT })

      expect(
        screen.getByRole('heading', { name: 'Birdbrain could not restore its database' })
      ).toBeTruthy()
      expect(buttons()).toEqual(['Open the data folder', 'Open the copies folder', 'Quit'])
    })

    it('says the file as it is now is copied first when a copy is restored', async () => {
      const { dbRecovery, keep, restore, settle } = await mount([NEWEST], { earlierFailure: reads })
      click('Restore')

      expect(
        screen.getByText(
          /^Birdbrain first copies the database file as it is now to the copies folder and keeps it\./
        )
      ).toBeTruthy()
      click('Restore')
      expect(screen.getByRole('status').textContent).toBe(
        'Copying the database file as it is now to the copies folder'
      )
      await settle(keep, { status: 'kept' })
      expect(screen.getByRole('status').textContent).toContain(
        'Copied the database file as it is now to the copies folder'
      )
      await settle(restore, { status: 'restore_failed' })

      expect(dbRecovery.keepUnreadable).toHaveBeenCalledWith(NEWEST.fileName)
      expect(screen.getByRole('alert').textContent).toBe(
        'The restore failed. A copy of the file as it was before it is kept in the copies ' +
          'folder. Choose another copy, or quit.'
      )
      expect(screen.getByRole('heading', { name: 'An earlier restore failed' })).toBeTruthy()
    })

    it('names the file as it is now when it cannot be copied', async () => {
      const { keep, settle } = await mount([NEWEST], { earlierFailure: reads })
      confirmRestore()
      await settle(keep, { status: 'copy_failed', cause: 'disk-full' })

      expect(screen.getByRole('alert').textContent).toBe(
        'Nothing was replaced. Birdbrain could not copy the database file as it is now to the ' +
          'copies folder: the disk is full.'
      )
    })

    it('offers the restore and no start when the file cannot be read', async () => {
      await mount([NEWEST, MIDDLE], {
        earlierFailure: { ...reads, database: 'unreadable' }
      })

      expect(
        screen.getByText(
          `${LEAD} Birdbrain cannot read the file. Restore a copy to start Birdbrain, or quit.`
        )
      ).toBeTruthy()
      expect(buttons()).toEqual([
        'Open the data folder',
        'Open the copies folder',
        'Quit',
        'Restore'
      ])
    })

    const gone = { ...reads, database: 'missing' } as const

    it('offers the copies and the empty start when the file is not there', async () => {
      const { dbRecovery, empty, settle } = await mount([NEWEST, MIDDLE], { earlierFailure: gone })

      expect(
        screen.getByText(
          `${LEAD} The file is not there now. Restore a copy, start with an empty database, or quit.`
        )
      ).toBeTruthy()
      expect(screen.getByText(KEPT)).toBeTruthy()
      expect(radios().map(({ checked }) => checked)).toEqual([true, false])
      expect(document.body.textContent).not.toContain('will not create a new one')
      expect(buttons()).toEqual([
        'Open the data folder',
        'Open the copies folder',
        'Quit',
        'Start with an empty database',
        'Restore'
      ])

      click('Start with an empty database')
      click('Start')
      await settle(empty, { status: 'started' })
      expect(dbRecovery.startEmpty).toHaveBeenCalledOnce()
      expect(screen.getByRole('status').textContent).toBe(
        'Starting Birdbrain with an empty database...'
      )
    })

    it('says what is left to choose when a restore fails with the file still gone', async () => {
      const { keep, restore, settle } = await mount([NEWEST, MIDDLE], { earlierFailure: gone })
      confirmRestore()
      await settle(keep, { status: 'kept' })
      await settle(restore, { status: 'restore_failed' })

      expect((await screen.findByRole('alert')).textContent).toBe(
        'The restore failed. Choose another copy, start with an empty database, or quit.'
      )
      expect(screen.getByRole('heading', { name: 'An earlier restore failed' })).toBeTruthy()
    })

    it('shows the file that came back, with no empty start', async () => {
      const { dbRecovery, empty, settle } = await mount([NEWEST], { earlierFailure: gone })
      dbRecovery.state.mockResolvedValue({
        databasePath: '~/birdbrain.db',
        snapshots: [NEWEST],
        copiesFolderExists: true,
        earlierFailure: reads
      })
      click('Start with an empty database')
      click('Start')
      await settle(empty, { status: 'file_present' })

      expect((await screen.findByRole('alert')).textContent).toContain(
        'A database file is there now'
      )
      expect(buttons().slice(2)).toEqual(['Quit', 'Start on the file as it is', 'Restore'])
    })

    it.each<[DbRecoveryKeepResult, string]>([
      [
        { status: 'copy_failed', cause: 'unknown' },
        'Nothing was changed. Birdbrain could not copy what is left of the database to the ' +
          'copies folder.'
      ],
      [{ status: 'kept' }, 'Birdbrain did not start. Nothing was replaced.']
    ])('offers only to quit when the copies are gone by the time %o', async (kept, notice) => {
      const { dbRecovery, keep, restore, settle } = await mount([NEWEST], { earlierFailure: gone })
      dbRecovery.state.mockResolvedValue({
        databasePath: '~/birdbrain.db',
        snapshots: [],
        copiesFolderExists: true,
        earlierFailure: gone
      })
      confirmRestore()
      await settle(keep, kept)
      if (kept.status === 'kept') await settle(restore, { status: 'restore_failed' })

      expect((await screen.findByRole('alert')).textContent).toBe(notice)
      expect(buttons()).toEqual(['Open the data folder', 'Open the copies folder', 'Quit'])
    })

    it('offers only to quit when the file is not there and there is no copy', async () => {
      await mount([], { copiesFolderExists: false, earlierFailure: gone })

      expect(
        screen.getByText(
          `${LEAD} The file is not there now, and Birdbrain will not create a new one in its ` +
            'place. Quit to leave everything as it is.'
        )
      ).toBeTruthy()
      expect(screen.getByText(KEPT)).toBeTruthy()
      expect(screen.queryAllByRole('radio')).toEqual([])
      expect(buttons()).toEqual(['Open the data folder', 'Quit'])
    })

    it('offers the start and quit when there is no copy to restore', async () => {
      await mount([], { earlierFailure: reads })

      expect(
        screen.getByText(
          `${LEAD} Birdbrain can read the file now. There is no saved copy to restore. Start ` +
            'on the file as it is, or quit.'
        )
      ).toBeTruthy()
      expect(buttons()).toEqual([
        'Open the data folder',
        'Open the copies folder',
        'Quit',
        'Start on the file as it is'
      ])
    })

    it('offers only to quit when the file cannot be read and there is no copy', async () => {
      await mount([], { earlierFailure: { ...reads, database: 'unreadable' } })

      expect(
        screen.getByText(
          `${LEAD} Birdbrain cannot read the file, and there is no saved copy to restore. ` +
            'Quit to leave the file as it is.'
        )
      ).toBeTruthy()
      expect(buttons()).toEqual(['Open the data folder', 'Open the copies folder', 'Quit'])
    })

    it('says the kept copy was not found, with its path when the marker gives one', async () => {
      await mount([NEWEST], { earlierFailure: { ...reads, keptCopyFound: false } })
      expect(screen.getByText(KEPT)).toBeTruthy()
      expect(screen.getByText('Birdbrain did not find this copy.')).toBeTruthy()
      cleanup()

      await mount([NEWEST], {
        earlierFailure: { keptCopyPath: null, keptCopyFound: false, database: 'reads' }
      })
      expect(screen.queryByText(KEPT)).toBeNull()
      expect(screen.getByText('Birdbrain did not find the copy it kept.')).toBeTruthy()
      // The choice is still the operator's.
      expect(screen.getByRole('button', { name: 'Start on the file as it is' })).toBeTruthy()
    })
  })

  // Criterion 6 of #429: with no file there, no screen speaks of one.
  it.each<[string, Partial<DbRecoveryState>]>([
    ['on a launch that found no file', { databaseMissing: true }],
    [
      'after a restore that failed on an earlier start',
      { earlierFailure: { keptCopyPath: null, keptCopyFound: false, database: 'missing' } }
    ]
  ])(
    'never speaks of a file it cannot read or copy when none is there, %s',
    async (_what, state) => {
      const seen: string[] = []
      const look = (): void => void seen.push(document.body.textContent ?? '')
      const log = '~/db-snapshots/unreadable-database-1.db-wal'
      const restores: DbRecoveryRestoreResult[] = [
        { status: 'restore_failed' },
        { status: 'copy_failed', cause: 'unknown' },
        { status: 'snapshot_refused' },
        { status: 'ended', keptCopyPath: null },
        { status: 'ended', keptCopyPath: log },
        { status: 'restored' }
      ]
      for (const result of restores) {
        const { keep, restore, settle } = await mount([NEWEST, MIDDLE], state)
        look()
        click('Restore')
        look()
        click('Restore')
        look()
        await settle(keep, { status: 'kept' })
        look()
        await settle(restore, result)
        look()
        cleanup()
      }
      const starts: DbRecoveryEmptyStartResult[] = [
        { status: 'copy_failed', cause: 'unknown' },
        { status: 'not_offered' },
        { status: 'started' }
      ]
      for (const result of starts) {
        const { empty, settle } = await mount([NEWEST], state)
        click('Start with an empty database')
        look()
        click('Start')
        await settle(empty, result)
        look()
        cleanup()
      }
      expect(seen).toHaveLength(36)

      for (const text of seen) {
        expect(text).not.toMatch(
          /could not read (its database|the file)|cannot read the file|the unreadable file|the (database )?file as it is/
        )
      }
    }
  )

  it('never says that a file which passes the check is undamaged', async () => {
    const { keep, restore, settle } = await mount([NEWEST, MIDDLE])
    const seen: string[] = [document.body.textContent ?? '']
    click('Restore')
    seen.push(document.body.textContent ?? '')
    click('Restore')
    await settle(keep, { status: 'kept' })
    seen.push(document.body.textContent ?? '')
    await settle(restore, { status: 'restored' })
    seen.push(document.body.textContent ?? '')
    cleanup()
    const again = await mount([NEWEST])
    confirmRestore()
    await again.settle(again.keep, { status: 'readable' })
    seen.push(document.body.textContent ?? '')
    cleanup()
    const last = await mount([NEWEST])
    confirmRestore()
    await last.settle(last.keep, { status: 'ended', keptCopyPath: '~/db-snapshots/copy.db' })
    seen.push(document.body.textContent ?? '')
    cleanup()
    const earlier = await mount([NEWEST], {
      earlierFailure: { keptCopyPath: '~/copy.db', keptCopyFound: true, database: 'reads' }
    })
    seen.push(document.body.textContent ?? '')
    click('Start on the file as it is')
    seen.push(document.body.textContent ?? '')
    click('Start')
    await earlier.settle(earlier.start, { status: 'started' })
    seen.push(document.body.textContent ?? '')
    expect(seen).toHaveLength(9)

    for (const text of seen) {
      expect(text).not.toMatch(/undamaged|intact|healthy|verified|safe|valid|repaired|is fine/i)
    }
  })
})
