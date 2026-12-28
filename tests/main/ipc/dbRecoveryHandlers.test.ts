import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import { closedDbRecoveryHandlers, dbRecoveryHandlers } from '@main/ipc/dbRecoveryHandlers'
import { RecoveryBusyError, type RecoveryLaunch } from '@main/services/db/dbStartupRecovery'
import type {
  DbRecoveryEmptyStartResult,
  DbRecoveryKeepResult,
  DbRecoveryRestoreResult,
  DbRecoveryStartResult
} from '@shared/ipc'
import Database from 'better-sqlite3'

// The recovery window's handlers, called directly with fake ports: no Electron
// mock and no handler registration.

const caller: IpcCaller = { send: vi.fn() }
const SNAPSHOT = 'pre-migration-v46-to-v47-2026-11-28T14-02-00-000Z.db'

async function refusal(run: () => unknown): Promise<{ message: string; code?: string }> {
  try {
    await run()
  } catch (err) {
    if (err instanceof IpcFailure) return { message: err.message, code: err.code }
    throw err
  }
  throw new Error('expected a refusal')
}

describe('dbRecoveryHandlers', () => {
  let home = ''
  let dbPath = ''

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'db-recovery-handlers-'))
    mkdirSync(join(home, 'data'))
    dbPath = join(home, 'data', 'birdbrain.db')
    writeFileSync(dbPath, '')
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  function setup(restoreResult: DbRecoveryRestoreResult = { status: 'restored' }) {
    const recovery = {
      keep: vi.fn(async (): Promise<DbRecoveryKeepResult> => ({ status: 'kept' })),
      restore: vi.fn(async () => restoreResult),
      startAsIs: vi.fn((): DbRecoveryStartResult => ({ status: 'started' })),
      startEmpty: vi.fn(async (): Promise<DbRecoveryEmptyStartResult> => ({ status: 'started' }))
    }
    const ports = {
      recovery,
      launch: 'unreadable' as RecoveryLaunch,
      onStartedAsIs: vi.fn(),
      onStartedEmpty: vi.fn(),
      openPath: vi.fn(async () => ''),
      homeDir: home,
      onRestored: vi.fn(),
      onReadable: vi.fn(),
      quit: vi.fn()
    }
    return { ports, recovery, handlers: dbRecoveryHandlers(dbPath, ports) }
  }

  it('describes the file and an empty list when there is no snapshot folder', () => {
    const { handlers } = setup()

    expect(handlers['dbRecovery:state'](caller)).toEqual({
      databasePath: join('~', 'data', 'birdbrain.db'),
      snapshots: [],
      copiesFolderExists: false
    })
  })

  it('lists the stored snapshots, newest first, without their paths', () => {
    const dir = join(home, 'data', 'db-snapshots')
    mkdirSync(dir)
    writeFileSync(join(dir, SNAPSHOT), 'twelve bytes')
    writeFileSync(join(dir, 'unreadable-database-2026-12-06T10-00-00-000Z.db'), 'kept')
    const { handlers } = setup()

    expect(handlers['dbRecovery:state'](caller)).toMatchObject({
      copiesFolderExists: true,
      snapshots: [
        {
          fileName: SNAPSHOT,
          fromVersion: 46,
          toVersion: 47,
          createdAt: '2026-11-28T14:02:00.000Z',
          sizeBytes: 12
        }
      ]
    })
  })

  it('shows a database path outside the home folder whole', () => {
    const ports = { ...setup().ports, homeDir: join(home, 'elsewhere') }

    expect(dbRecoveryHandlers(dbPath, ports)['dbRecovery:state'](caller)).toMatchObject({
      databasePath: dbPath
    })
  })

  it('hands the chosen snapshot to the copy step', async () => {
    const { handlers, recovery, ports } = setup()

    expect(await handlers['dbRecovery:keepUnreadable'](caller, SNAPSHOT)).toEqual({
      status: 'kept'
    })
    expect(recovery.keep).toHaveBeenCalledWith(SNAPSHOT)
    expect(ports.onRestored).not.toHaveBeenCalled()
  })

  // #2392. The restore's answer is awaited, so the window's other calls are served meanwhile.
  it('answers the state while a restore runs, and lets startup go on once it has restored', async () => {
    const { handlers, recovery, ports } = setup()
    let answer: (result: DbRecoveryRestoreResult) => void = () => {}
    recovery.restore.mockReturnValue(new Promise((resolve) => (answer = resolve)))

    const restored = handlers['dbRecovery:restore'](caller, SNAPSHOT)

    expect(handlers['dbRecovery:state'](caller)).toMatchObject({ snapshots: [] })
    expect(ports.onRestored).not.toHaveBeenCalled()
    answer({ status: 'restored' })
    expect(await restored).toEqual({ status: 'restored' })
    expect(ports.onRestored).toHaveBeenCalledOnce()
  })

  it('refuses a call made while another recovery step runs, and holds startup back', async () => {
    const { handlers, recovery, ports } = setup()
    recovery.keep.mockRejectedValue(new RecoveryBusyError())
    recovery.restore.mockRejectedValue(new RecoveryBusyError())
    recovery.startAsIs.mockImplementation(() => {
      throw new RecoveryBusyError()
    })
    recovery.startEmpty.mockRejectedValue(new RecoveryBusyError())
    const busy = {
      message: 'Another step of the database recovery is running',
      code: 'RECOVERY_BUSY'
    }

    expect(await refusal(() => handlers['dbRecovery:keepUnreadable'](caller, SNAPSHOT))).toEqual(
      busy
    )
    expect(await refusal(() => handlers['dbRecovery:restore'](caller, SNAPSHOT))).toEqual(busy)
    expect(await refusal(() => handlers['dbRecovery:startAsIs'](caller))).toEqual(busy)
    expect(await refusal(() => handlers['dbRecovery:startEmpty'](caller))).toEqual(busy)
    expect(ports.onStartedEmpty).not.toHaveBeenCalled()
    expect(ports.onRestored).not.toHaveBeenCalled()
    expect(ports.onReadable).not.toHaveBeenCalled()
    expect(ports.onStartedAsIs).not.toHaveBeenCalled()
  })

  it('passes any other failure of a recovery step on as it is', async () => {
    const { handlers, recovery } = setup()
    const failure = new Error('the disk went away')
    recovery.restore.mockRejectedValue(failure)

    await expect(handlers['dbRecovery:restore'](caller, SNAPSHOT)).rejects.toBe(failure)
  })

  it('lets startup go on once a restore succeeds', async () => {
    const { handlers, recovery, ports } = setup()

    expect(await handlers['dbRecovery:restore'](caller, SNAPSHOT)).toEqual({ status: 'restored' })
    expect(recovery.restore).toHaveBeenCalledWith(SNAPSHOT)
    expect(ports.onRestored).toHaveBeenCalledOnce()
    expect(ports.onReadable).not.toHaveBeenCalled()
  })

  it('lets startup go on, as a file that reads, when the copy step finds it readable', async () => {
    const { handlers, recovery, ports } = setup()
    recovery.keep.mockResolvedValue({ status: 'readable' })

    expect(await handlers['dbRecovery:keepUnreadable'](caller, SNAPSHOT)).toEqual({
      status: 'readable'
    })
    expect(ports.onReadable).toHaveBeenCalledOnce()
    expect(ports.onRestored).not.toHaveBeenCalled()
  })

  it('lets startup go on, as a file that reads, when the restore step finds it readable', async () => {
    const { handlers, ports } = setup({ status: 'readable' })

    expect(await handlers['dbRecovery:restore'](caller, SNAPSHOT)).toEqual({ status: 'readable' })
    expect(ports.onReadable).toHaveBeenCalledOnce()
    expect(ports.onRestored).not.toHaveBeenCalled()
  })

  it('holds startup back when the recovery has ended, and shortens the kept copy path', async () => {
    const keptCopyPath = join(home, 'data', 'db-snapshots', 'unreadable-database-1.db')
    const { handlers, recovery, ports } = setup({ status: 'ended', keptCopyPath })
    recovery.keep.mockResolvedValue({ status: 'ended', keptCopyPath })
    const shown = { status: 'ended', keptCopyPath: '~/data/db-snapshots/unreadable-database-1.db' }

    expect(await handlers['dbRecovery:restore'](caller, SNAPSHOT)).toEqual(shown)
    expect(await handlers['dbRecovery:keepUnreadable'](caller, SNAPSHOT)).toEqual(shown)
    expect(ports.onRestored).not.toHaveBeenCalled()
    expect(ports.onReadable).not.toHaveBeenCalled()
  })

  it.each<DbRecoveryRestoreResult>([
    { status: 'restore_failed' },
    { status: 'snapshot_refused' },
    { status: 'copy_failed', cause: 'disk-full' }
  ])('holds startup back on $status', async (result) => {
    const { handlers, ports } = setup(result)

    expect(await handlers['dbRecovery:restore'](caller, SNAPSHOT)).toEqual(result)
    expect(ports.onRestored).not.toHaveBeenCalled()
    expect(ports.onReadable).not.toHaveBeenCalled()
  })

  describe('on a launch that found no database file', () => {
    const databaseMissing = (launch: RecoveryLaunch): unknown => {
      const state = dbRecoveryHandlers(dbPath, { ...setup().ports, launch })['dbRecovery:state'](
        caller
      )
      return (state as { databaseMissing?: true }).databaseMissing
    }

    it('says that the file is missing, only on that launch and while there is none', () => {
      expect(databaseMissing('missing')).toBeUndefined()

      rmSync(dbPath)

      expect(databaseMissing('missing')).toBe(true)
      expect(databaseMissing('unreadable')).toBeUndefined()
      expect(databaseMissing('restore_ended')).toBeUndefined()
    })

    it('does not answer that the file is missing when it cannot tell', () => {
      rmSync(dbPath)
      symlinkSync('birdbrain.db', dbPath)

      expect(() => databaseMissing('missing')).toThrow('ELOOP')
    })

    it('lets startup go on, once and as an empty start, when the operator chooses it', async () => {
      const { handlers, ports } = setup()

      expect(await handlers['dbRecovery:startEmpty'](caller)).toEqual({ status: 'started' })
      expect(ports.onStartedEmpty).toHaveBeenCalledOnce()
      expect(ports.onStartedAsIs).not.toHaveBeenCalled()
      expect(ports.onRestored).not.toHaveBeenCalled()
      expect(ports.onReadable).not.toHaveBeenCalled()
    })

    it.each<DbRecoveryEmptyStartResult>([
      { status: 'file_present' },
      { status: 'not_offered' },
      { status: 'copy_failed', cause: 'disk-full' }
    ])('holds startup back when the empty start answers $status', async (result) => {
      const { handlers, recovery, ports } = setup()
      recovery.startEmpty.mockResolvedValue(result)

      expect(await handlers['dbRecovery:startEmpty'](caller)).toEqual(result)
      expect(ports.onStartedEmpty).not.toHaveBeenCalled()
      expect(ports.onReadable).not.toHaveBeenCalled()
    })

    it('goes on as a file that reads when the empty start finds one', async () => {
      const { handlers, recovery, ports } = setup()
      recovery.startEmpty.mockResolvedValue({ status: 'readable' })

      expect(await handlers['dbRecovery:startEmpty'](caller)).toEqual({ status: 'readable' })
      expect(ports.onReadable).toHaveBeenCalledOnce()
      expect(ports.onStartedEmpty).not.toHaveBeenCalled()
    })

    it('holds startup back when the recovery ended with nothing kept', async () => {
      const ended: DbRecoveryRestoreResult = { status: 'ended', keptCopyPath: null }
      const { handlers, ports } = setup(ended)

      expect(await handlers['dbRecovery:restore'](caller, SNAPSHOT)).toEqual(ended)
      expect(ports.onRestored).not.toHaveBeenCalled()
    })
  })

  describe('on the launch after a restore that ended a recovery', () => {
    const COPY = 'unreadable-database-2026-12-06T10-00-00-000Z.db'
    const writeMarker = (body: string): void => writeFileSync(`${dbPath}.restore-ended`, body)
    const earlier = (): unknown => {
      const ports = { ...setup().ports, launch: 'restore_ended' as const }
      const state = dbRecoveryHandlers(dbPath, ports)['dbRecovery:state'](caller)
      return (state as { earlierFailure?: unknown }).earlierFailure
    }
    const writeDatabase = (): void => {
      rmSync(dbPath)
      const db = new Database(dbPath)
      db.exec('CREATE TABLE marker (name TEXT)')
      db.close()
    }

    it('names the kept copy the marker gives, found, and a file that reads', () => {
      mkdirSync(join(home, 'data', 'db-snapshots'))
      writeFileSync(join(home, 'data', 'db-snapshots', COPY), 'kept')
      writeMarker(JSON.stringify({ version: 1, keptCopy: COPY }))
      writeDatabase()

      expect(earlier()).toEqual({
        keptCopyPath: join('~', 'data', 'db-snapshots', COPY),
        keptCopyFound: true,
        database: 'reads'
      })
    })

    it('says the kept copy was not found when it is gone, and that the file is unreadable', () => {
      writeMarker(JSON.stringify({ version: 1, keptCopy: COPY }))

      expect(earlier()).toEqual({
        keptCopyPath: join('~', 'data', 'db-snapshots', COPY),
        keptCopyFound: false,
        database: 'unreadable'
      })
    })

    it.each([
      ['is not JSON', 'half a mark'],
      ['names a file outside the copies folder', JSON.stringify({ keptCopy: '../birdbrain.db' })],
      ['names no copy', JSON.stringify({ version: 1 })]
    ])('names no copy when the marker %s, and says the file is missing', (_what, body) => {
      writeMarker(body)
      rmSync(dbPath)

      expect(earlier()).toEqual({ keptCopyPath: null, keptCopyFound: false, database: 'missing' })
    })

    it('does not answer that the file is missing when it cannot tell', () => {
      writeMarker(JSON.stringify({ version: 1, keptCopy: COPY }))
      rmSync(dbPath)
      symlinkSync('birdbrain.db', dbPath)

      expect(earlier).toThrow('ELOOP')
    })

    it('lets startup go on when the operator starts on the file as it is', () => {
      const { handlers, ports } = setup()

      expect(handlers['dbRecovery:startAsIs'](caller)).toEqual({ status: 'started' })
      expect(ports.onStartedAsIs).toHaveBeenCalledOnce()
      expect(ports.onRestored).not.toHaveBeenCalled()
      expect(ports.onReadable).not.toHaveBeenCalled()
    })

    it.each<DbRecoveryStartResult>([{ status: 'unreadable' }, { status: 'not_offered' }])(
      'holds startup back when the start answers $status',
      (result) => {
        const { handlers, recovery, ports } = setup()
        recovery.startAsIs.mockReturnValue(result)

        expect(handlers['dbRecovery:startAsIs'](caller)).toEqual(result)
        expect(ports.onStartedAsIs).not.toHaveBeenCalled()
      }
    )

    it('holds startup back, and shortens the path, when the start finds the recovery ended', () => {
      const { handlers, recovery, ports } = setup()
      recovery.startAsIs.mockReturnValue({
        status: 'ended',
        keptCopyPath: join(home, 'data', 'db-snapshots', COPY)
      })

      expect(handlers['dbRecovery:startAsIs'](caller)).toEqual({
        status: 'ended',
        keptCopyPath: `~/data/db-snapshots/${COPY}`
      })
      expect(ports.onStartedAsIs).not.toHaveBeenCalled()
    })
  })

  it('opens the copies folder and the data folder', async () => {
    const { handlers, ports } = setup()

    await handlers['dbRecovery:openCopiesFolder'](caller)
    expect(ports.openPath).toHaveBeenLastCalledWith(join(home, 'data', 'db-snapshots'))
    await handlers['dbRecovery:openDataFolder'](caller)
    expect(ports.openPath).toHaveBeenLastCalledWith(join(home, 'data'))
  })

  it('refuses when the folder does not open', async () => {
    const { handlers, ports } = setup()
    ports.openPath.mockResolvedValue('No application is registered')

    expect(await refusal(() => handlers['dbRecovery:openDataFolder'](caller))).toEqual({
      message: 'Could not open the folder',
      code: 'OPEN_FAILED'
    })
  })

  it('quits', () => {
    const { handlers, ports } = setup()

    handlers['dbRecovery:quit'](caller)
    expect(ports.quit).toHaveBeenCalledOnce()
  })
})

describe('closedDbRecoveryHandlers', () => {
  it('refuses every recovery channel', async () => {
    const handlers = closedDbRecoveryHandlers()
    const calls = [
      () => handlers['dbRecovery:state'](caller),
      () => handlers['dbRecovery:keepUnreadable'](caller, SNAPSHOT),
      () => handlers['dbRecovery:restore'](caller, SNAPSHOT),
      () => handlers['dbRecovery:startAsIs'](caller),
      () => handlers['dbRecovery:startEmpty'](caller),
      () => handlers['dbRecovery:openCopiesFolder'](caller),
      () => handlers['dbRecovery:openDataFolder'](caller),
      () => handlers['dbRecovery:quit'](caller)
    ]

    expect(Object.keys(handlers)).toHaveLength(calls.length)
    for (const call of calls) {
      expect(await refusal(call)).toEqual({
        message: 'Database recovery runs only at startup',
        code: 'RECOVERY_CLOSED'
      })
    }
  })
})
