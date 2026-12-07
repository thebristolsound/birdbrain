import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcCaller } from '@main/ipc/handlers'
import { closedDbRecoveryHandlers, dbRecoveryHandlers } from '@main/ipc/dbRecoveryHandlers'
import type { DbRecoveryKeepResult, DbRecoveryRestoreResult } from '@shared/ipc'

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
      keep: vi.fn((): DbRecoveryKeepResult => ({ status: 'kept' })),
      restore: vi.fn(() => restoreResult)
    }
    const ports = {
      recovery,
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

  it('hands the chosen snapshot to the copy step', () => {
    const { handlers, recovery, ports } = setup()

    expect(handlers['dbRecovery:keepUnreadable'](caller, SNAPSHOT)).toEqual({ status: 'kept' })
    expect(recovery.keep).toHaveBeenCalledWith(SNAPSHOT)
    expect(ports.onRestored).not.toHaveBeenCalled()
  })

  it('lets startup go on once a restore succeeds', () => {
    const { handlers, recovery, ports } = setup()

    expect(handlers['dbRecovery:restore'](caller, SNAPSHOT)).toEqual({ status: 'restored' })
    expect(recovery.restore).toHaveBeenCalledWith(SNAPSHOT)
    expect(ports.onRestored).toHaveBeenCalledOnce()
    expect(ports.onReadable).not.toHaveBeenCalled()
  })

  it('lets startup go on, as a file that reads, when the copy step finds it readable', () => {
    const { handlers, recovery, ports } = setup()
    recovery.keep.mockReturnValue({ status: 'readable' })

    expect(handlers['dbRecovery:keepUnreadable'](caller, SNAPSHOT)).toEqual({ status: 'readable' })
    expect(ports.onReadable).toHaveBeenCalledOnce()
    expect(ports.onRestored).not.toHaveBeenCalled()
  })

  it('lets startup go on, as a file that reads, when the restore step finds it readable', () => {
    const { handlers, ports } = setup({ status: 'readable' })

    expect(handlers['dbRecovery:restore'](caller, SNAPSHOT)).toEqual({ status: 'readable' })
    expect(ports.onReadable).toHaveBeenCalledOnce()
    expect(ports.onRestored).not.toHaveBeenCalled()
  })

  it('holds startup back when the recovery has ended, and shortens the kept copy path', () => {
    const keptCopyPath = join(home, 'data', 'db-snapshots', 'unreadable-database-1.db')
    const { handlers, recovery, ports } = setup({ status: 'ended', keptCopyPath })
    recovery.keep.mockReturnValue({ status: 'ended', keptCopyPath })
    const shown = { status: 'ended', keptCopyPath: '~/data/db-snapshots/unreadable-database-1.db' }

    expect(handlers['dbRecovery:restore'](caller, SNAPSHOT)).toEqual(shown)
    expect(handlers['dbRecovery:keepUnreadable'](caller, SNAPSHOT)).toEqual(shown)
    expect(ports.onRestored).not.toHaveBeenCalled()
    expect(ports.onReadable).not.toHaveBeenCalled()
  })

  it.each<DbRecoveryRestoreResult>([
    { status: 'restore_failed' },
    { status: 'snapshot_refused' },
    { status: 'copy_failed', cause: 'disk-full' }
  ])('holds startup back on $status', (result) => {
    const { handlers, ports } = setup(result)

    expect(handlers['dbRecovery:restore'](caller, SNAPSHOT)).toEqual(result)
    expect(ports.onRestored).not.toHaveBeenCalled()
    expect(ports.onReadable).not.toHaveBeenCalled()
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
