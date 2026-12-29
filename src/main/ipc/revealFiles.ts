import { existsSync, statSync } from 'fs'
import { basename, resolve } from 'path'
import { IpcFailure } from '@main/ipcWrap'
import type { IpcHandlers } from '@main/ipc/handlers'

// The two Electron shell calls these handlers make.
export interface RevealShell {
  showItemInFolder(path: string): void
  // Resolves with an error message, or an empty string when the file opened.
  openPath(path: string): Promise<string>
}

export interface RevealFiles {
  // Permits reveal and open for a file this process has just written.
  remember(filePath: string): void
  // Permits reveal, and never open, for a file this process has just written.
  rememberRevealOnly(filePath: string): void
  handlers: IpcHandlers<'shell:showItemInFolder' | 'shell:openPath'>
}

// Bounded with FIFO eviction so the allowlist can't grow for the life of the
// process; only recent files stay permitted, both kinds together.
const MAX_REVEALABLE_PATHS = 64

type Permission = 'open' | 'reveal'

// Whether two names reach one file: Windows and macOS ignore letter case, macOS also ignores which
// Unicode form an accented letter has, and a folder can be reached through a link. The stat runs
// only for names that could match, because one on an unreachable network folder blocks.
function sameFile(a: string, b: string): boolean {
  const name = (path: string): string => basename(path).normalize('NFC').toLowerCase()
  if (name(a) !== name(b)) return false
  try {
    const [one, other] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })]
    return one.dev === other.dev && one.ino === other.ino
  } catch {
    return false
  }
}

// Reveal/open is limited to files THIS process authored (export outputs). A
// renderer — even a compromised one — can't hand shell.openPath an arbitrary
// binary, because only paths recorded here on a successful export are openable.
//
// A saved copy of a stored evidence file can be revealed and never opened: its
// bytes came from outside, so opening one could run what an investigation
// collected. The stored original gets neither, and no code may record one here
// (the maintainer's ruling on #1194).
export function createRevealFiles(shell: RevealShell): RevealFiles {
  const permissions = new Map<string, Permission>()

  function permitted(path: string, action: Permission): string {
    if (!path) throw new IpcFailure('Path is required', 'INVALID_PATH')
    const permission = permissions.get(resolve(path))
    if (!permission || (action === 'open' && permission !== 'open')) {
      throw new IpcFailure('Path not permitted', 'FORBIDDEN_PATH')
    }
    if (!existsSync(path)) throw new IpcFailure('File not found', 'NOT_FOUND')
    return path
  }

  function record(filePath: string, permission: Permission): void {
    const resolved = resolve(filePath)
    // delete-then-set so re-exporting the same destination refreshes its recency.
    // Map.set on an already-present key keeps its original insertion position,
    // which would let a just-rewritten path be evicted by newer unrelated exports.
    permissions.delete(resolved)
    // The last write recorded here decides, under every name the file was recorded by: a copy
    // saved over an export must not open by the export's spelling of the path. A Capture download
    // is not recorded, so one saved over an export keeps that path openable.
    for (const known of permissions.keys()) {
      if (sameFile(known, resolved)) permissions.set(known, permission)
    }
    permissions.set(resolved, permission)
    if (permissions.size > MAX_REVEALABLE_PATHS) {
      permissions.delete(permissions.keys().next().value as string)
    }
  }

  return {
    remember: (filePath) => record(filePath, 'open'),
    rememberRevealOnly: (filePath) => record(filePath, 'reveal'),
    handlers: {
      'shell:showItemInFolder': (_, path) => {
        shell.showItemInFolder(permitted(path, 'reveal'))
      },
      'shell:openPath': async (_, path) => {
        const openError = await shell.openPath(permitted(path, 'open'))
        if (openError) throw new IpcFailure(openError, 'OPEN_PATH_FAILED')
      }
    }
  }
}
