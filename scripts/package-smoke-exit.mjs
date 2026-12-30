// How scripts/package-smoke.mjs ends, and the throwaway folders it clears then. Apart from that
// script because it runs on import, so a test cannot load it (tests/packageSmokeExit.test.ts covers
// this module).

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Makes failure the exit status that stands until `pass` replaces it, so a script that ends any
 * other way, such as by running out of things to wait for, does not read as a pass.
 *
 * process.exit() skips finally blocks, so `pass` and `fail` clear the folders, not their caller.
 *
 * @param {string[]} [folders] the folders to clear at the end; `scratchDir` adds to them
 */
export function startRun(folders = []) {
  process.exitCode = 1
  // A launch that Playwright gives up on rejects, and so do promises of its own that nothing
  // handles, which would end the script before it stops the app and clears up.
  process.on('unhandledRejection', (err) => {
    console.error(`package-smoke: unhandled rejection: ${String(err).split('\n')[0]}`)
  })

  function scratchDir(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    folders.push(dir)
    return dir
  }

  // Returns a line for each folder that is still there. One of them holds the throwaway signing
  // key, so a folder that cannot be deleted must not keep the next one from its turn.
  function clear() {
    const left = []
    for (const dir of folders.splice(0)) {
      try {
        // Retries: Windows holds a file for a moment after the process that had it open is killed.
        // These add up to 4 s for a folder that stays busy.
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 })
      } catch (err) {
        left.push(`package-smoke: could not delete ${JSON.stringify(dir)}: ${err.message}`)
      }
    }
    return left
  }

  function fail(message) {
    console.error(`package-smoke: ${message}`)
    for (const line of clear()) console.error(line)
    process.exit(1)
  }

  function pass(message) {
    const left = clear()
    if (left.length > 0) {
      for (const line of left) console.error(line)
      fail('every check passed, but the clean-up did not')
    }
    console.log(`package-smoke: ${message}`)
    // Explicit: a pipe left open by a grandchild that survived its stop must not turn a pass into a
    // hung job.
    process.exit(0)
  }

  return { scratchDir, fail, pass }
}
