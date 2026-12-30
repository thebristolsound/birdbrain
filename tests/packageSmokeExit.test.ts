import { spawnSync } from 'child_process'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { afterEach, beforeEach, expect, it } from 'vitest'

const MODULE = pathToFileURL(join(process.cwd(), 'scripts', 'package-smoke-exit.mjs')).href
// Deleting it throws on every system: no path may hold a null character.
const UNDELETABLE = 'busy\0folder'

let folder: string

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'package-smoke-exit-'))
})

afterEach(() => rmSync(folder, { recursive: true, force: true }))

// In a process of its own, since the exit status is what these tests are about. The time limit is
// for a script that never ends, which then has the status null.
function run(body: string, folders = [folder]) {
  const code = `
    import { startRun } from ${JSON.stringify(MODULE)}
    const { scratchDir, fail, pass } = startRun(${JSON.stringify(folders)})
    ${body}`
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    timeout: 20_000
  })
}

it('ends a pass with status 0, and clears the folders', () => {
  const { status, stdout, stderr } = run(`pass('all good')`)
  expect({ status, stdout, stderr }).toEqual({
    status: 0,
    stdout: 'package-smoke: all good\n',
    stderr: ''
  })
  expect(existsSync(folder)).toBe(false)
})

it('ends a failure with its reason and status 1, and clears the folders', () => {
  const { status, stderr } = run(`fail('no answer')`)
  expect({ status, stderr }).toEqual({ status: 1, stderr: 'package-smoke: no answer\n' })
  expect(existsSync(folder)).toBe(false)
})

it('clears a folder it made itself', () => {
  const { status, stdout } = run(`console.log(scratchDir('package-smoke-made-')); pass('done')`)
  const made = stdout.split('\n')[0]
  expect(status).toBe(0)
  expect(made).toContain('package-smoke-made-')
  expect(existsSync(made)).toBe(false)
})

// The open timer stands for the page server or a pipe of the app, which keep a process alive.
it.each(['first', 'last'])('still ends with status 1 when the %s folder stays', (place) => {
  const { status, stderr } = run(
    `setInterval(() => {}, 1000)
    Promise.reject(new Error('the Capture failed')).catch((err) => fail(err.message))`,
    place === 'first' ? [UNDELETABLE, folder] : [folder, UNDELETABLE]
  )
  expect(status).toBe(1)
  expect(stderr).toMatch(/^package-smoke: the Capture failed\npackage-smoke: could not delete /)
  expect(existsSync(folder)).toBe(false)
})

it('does not pass when a folder cannot be deleted', () => {
  const { status, stdout, stderr } = run(`pass('all good')`, [UNDELETABLE, folder])
  expect(status).toBe(1)
  expect(stdout).toBe('')
  expect(stderr).toContain('every check passed, but the clean-up did not')
  expect(existsSync(folder)).toBe(false)
})

it('goes on after an unhandled rejection, and still ends with the status of the run', () => {
  const { status, stderr } = run(
    `Promise.reject(new Error('from Playwright'))
    setTimeout(() => pass('all good'), 50)`
  )
  expect(status).toBe(0)
  expect(stderr).toBe('package-smoke: unhandled rejection: Error: from Playwright\n')
})

it('ends with status 1 when the script stops without a pass or a failure', () => {
  expect(run(`Promise.reject(new Error('nothing handles this'))`).status).toBe(1)
  expect(run('').status).toBe(1)
})
