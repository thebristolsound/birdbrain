import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  takeUncleanSession,
  markCleanExit,
  markCrashed,
  readRefusedLaunches,
  readSessions,
  recordRefusedLaunch,
  startSession,
  currentSession
} from '@main/services/sessionLog'

const INFO = { version: '1.0.0', platform: 'win32', installFormat: 'nsis' }

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'bb-session-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('sessionLog', () => {
  it('records a session that starts', () => {
    const rec = startSession(dir, INFO)
    expect(rec.cleanExit).toBe(false)
    expect(readSessions(dir)).toHaveLength(1)
  })

  it('reports no unclean session after a clean quit', () => {
    startSession(dir, INFO)
    markCleanExit(dir)
    startSession(dir, INFO)
    expect(takeUncleanSession(dir)).toBeNull()
  })

  it('records an outside kill as unclean without offering the crash prompt', () => {
    const first = startSession(dir, INFO)
    // No markCleanExit and no markCrashed: End task, kill -9 or power loss.
    startSession(dir, INFO)
    expect(readSessions(dir).find((r) => r.sessionId === first.sessionId)).toMatchObject({
      cleanExit: false,
      endedAt: null
    })
    expect(takeUncleanSession(dir)).toBeNull()
  })

  it('offers the crash prompt for a session that recorded its own fatal error', () => {
    const first = startSession(dir, INFO)
    markCrashed(dir)
    startSession(dir, INFO)
    expect(takeUncleanSession(dir)).toMatchObject({
      sessionId: first.sessionId,
      cleanExit: false,
      crashed: true
    })
  })

  it('keeps the lock when a session is marked crashed', () => {
    startSession(dir, INFO)
    markCrashed(dir)
    expect(existsSync(join(dir, 'session.lock'))).toBe(true)
  })

  it('never reports the current session as unclean', () => {
    startSession(dir, INFO)
    expect(takeUncleanSession(dir)).toBeNull()
  })

  it('offers a given crash exactly once', () => {
    startSession(dir, INFO)
    markCrashed(dir)
    startSession(dir, INFO)
    expect(takeUncleanSession(dir)).not.toBeNull()
    // Without take-once semantics this crash would re-prompt on every launch
    // until the 20-record cap evicted it.
    expect(takeUncleanSession(dir)).toBeNull()
  })

  it('caps stored sessions at 20', () => {
    for (let i = 0; i < 25; i++) {
      startSession(dir, INFO)
      markCleanExit(dir)
    }
    expect(readSessions(dir)).toHaveLength(20)
  })

  it('recovers from a corrupt sessions file', () => {
    startSession(dir, INFO)
    writeFileSync(join(dir, 'sessions.json'), '{ not json')
    expect(() => startSession(dir, INFO)).not.toThrow()
    // The first session's lock is still on disk (no markCleanExit ran), so the
    // second startSession reclaims it as an orphaned record alongside its own
    // — corrupting sessions.json must not also erase that crash evidence.
    expect(readSessions(dir)).toHaveLength(2)
  })

  it('reconstructs an unclean record when only the lock survives', () => {
    writeFileSync(join(dir, 'session.lock'), 'ghost-session')
    startSession(dir, INFO)
    const ghost = readSessions(dir).find((r) => r.sessionId === 'ghost-session')
    expect(ghost).toMatchObject({ cleanExit: false, version: 'unknown' })
    // Nothing says the ghost session crashed, so it is history, not a prompt.
    expect(takeUncleanSession(dir)).toBeNull()
  })

  it('returns a usable session when the log directory cannot be written', () => {
    writeFileSync(join(dir, 'unwritable'), '')
    const record = startSession(join(dir, 'unwritable', 'logs'), INFO)
    expect(record.sessionId).toBeTruthy()
    expect(currentSession()).toBe(record.sessionId)
  })

  // A file truncated mid-write loses trailing fields but keeps the id. Dropping
  // those records would discard crash evidence in exactly the situation where a
  // crash is most likely, so they are filled instead — every record readSessions
  // returns has the shape its consumers dereference.
  it('fills a partially written record instead of dropping it', () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([{ sessionId: 'truncated-abc' }, null, {}, { notASession: true }])
    )

    const records = readSessions(dir)

    // null, {} and the id-less object carry no identity and are dropped.
    expect(records).toHaveLength(1)
    expect(records[0]).toEqual({
      sessionId: 'truncated-abc',
      startedAt: '',
      endedAt: null,
      version: 'unknown',
      platform: 'unknown',
      installFormat: 'unknown',
      cleanExit: false
    })
  })

  it('surfaces a partially written crashed record', () => {
    writeFileSync(
      join(dir, 'sessions.json'),
      JSON.stringify([{ sessionId: 'truncated-abc', crashed: true }])
    )
    expect(takeUncleanSession(dir)?.sessionId).toBe('truncated-abc')
  })
})

// A launch that found the app already running and closed (#654).
describe('refused launches', () => {
  const REFUSED = { version: '1.0.1', platform: 'linux', installFormat: 'appimage' }
  const refusedFile = (): string => join(dir, 'refused-launches.json')

  it('records a refused launch without touching the running session', () => {
    const running = startSession(dir, INFO)
    const sessions = readFileSync(join(dir, 'sessions.json'), 'utf8')
    const lock = readFileSync(join(dir, 'session.lock'), 'utf8')

    for (let i = 0; i < 25; i++) recordRefusedLaunch(dir, { ...REFUSED, version: `1.0.${i}` })

    // The newest 20, oldest first.
    expect(readRefusedLaunches(dir).map((r) => r.version)).toEqual(
      Array.from({ length: 20 }, (_, i) => `1.0.${i + 5}`)
    )
    expect(readFileSync(join(dir, 'sessions.json'), 'utf8')).toBe(sessions)
    expect(readFileSync(join(dir, 'session.lock'), 'utf8')).toBe(lock)
    expect(currentSession()).toBe(running.sessionId)
    expect(takeUncleanSession(dir)).toBeNull()

    markCleanExit(dir)
    expect(readSessions(dir)).toMatchObject([{ sessionId: running.sessionId, cleanExit: true }])
    expect(existsSync(join(dir, 'session.lock'))).toBe(false)
  })

  it('leaves an earlier crash to be offered by the next real launch', () => {
    const crashed = startSession(dir, INFO)
    markCrashed(dir)
    recordRefusedLaunch(dir, REFUSED)
    startSession(dir, INFO)
    expect(takeUncleanSession(dir)?.sessionId).toBe(crashed.sessionId)
  })

  it('holds the time, version, platform and install format, and nothing else', () => {
    const before = Date.now()
    recordRefusedLaunch(dir, REFUSED)

    const written = JSON.parse(readFileSync(refusedFile(), 'utf8'))
    expect(written).toEqual([{ at: expect.any(String), ...REFUSED }])
    expect(Date.parse(written[0].at)).toBeGreaterThanOrEqual(before)
    expect(Date.parse(written[0].at)).toBeLessThanOrEqual(Date.now())
  })

  it('creates a missing logs folder', () => {
    const logs = join(dir, 'not-yet', 'logs')
    recordRefusedLaunch(logs, REFUSED)
    expect(readRefusedLaunches(logs)).toMatchObject([REFUSED])
  })

  it('does not throw when the logs folder cannot be written', () => {
    writeFileSync(join(dir, 'unwritable'), '')
    const logs = join(dir, 'unwritable', 'logs')
    expect(() => recordRefusedLaunch(logs, REFUSED)).not.toThrow()
    expect(readRefusedLaunches(logs)).toEqual([])
  })

  it.each(['{ not json', '{}', 'null', ''])('starts again from a corrupt file: %j', (content) => {
    writeFileSync(refusedFile(), content)
    expect(readRefusedLaunches(dir)).toEqual([])
    expect(() => recordRefusedLaunch(dir, REFUSED)).not.toThrow()
    expect(readRefusedLaunches(dir)).toMatchObject([REFUSED])
  })

  // The running copy reads this file for its diagnostics while a refused one writes it. Writing in
  // place would show it an empty or torn file; a rename puts a new one under the name.
  it('replaces the file whole and leaves no temporary one', () => {
    recordRefusedLaunch(dir, REFUSED)
    const before = statSync(refusedFile()).ino
    recordRefusedLaunch(dir, { ...REFUSED, version: '1.0.2' })
    expect(statSync(refusedFile()).ino).not.toBe(before)
    expect(readRefusedLaunches(dir).map((r) => r.version)).toEqual(['1.0.1', '1.0.2'])
    expect(readdirSync(dir)).toEqual(['refused-launches.json'])
  })

  it('does not throw, and leaves no temporary file, when the file cannot be replaced', () => {
    mkdirSync(refusedFile())
    writeFileSync(join(refusedFile(), 'in-the-way'), '')
    expect(() => recordRefusedLaunch(dir, REFUSED)).not.toThrow()
    expect(readdirSync(dir)).toEqual(['refused-launches.json'])
  })

  // The snapshot carries these into a bug report, so a field this module never writes stays out.
  it('reads back only its own fields and drops an entry with no time', () => {
    writeFileSync(
      refusedFile(),
      JSON.stringify([null, 7, {}, { at: 't1', argv: ['birdbrain://case/x'], version: 3 }])
    )
    expect(readRefusedLaunches(dir)).toEqual([
      { at: 't1', version: 'unknown', platform: 'unknown', installFormat: 'unknown' }
    ])
  })
})

// `src/main/index.ts` is outside the unit runner, so its wiring is read from source, as
// tests/main/webviewBlockedRequests.test.ts does for the request filter.
describe('the refused launch in index.ts', () => {
  const boot = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf-8')

  it('is recorded before the refused process quits', () => {
    const opening = 'if (!gotSingleInstanceLock) {'
    expect(boot.split(opening)).toHaveLength(2)
    const start = boot.indexOf(opening)
    const refused = boot.slice(start, boot.indexOf('\n} else {', start))

    expect(refused).toContain('recordRefusedLaunch(sessionLogDir(), ')
    expect(refused).toContain('version: app.getVersion()')
    expect(refused).toContain('platform: process.platform')
    expect(refused).toContain('installFormat: detectInstallFormat(app.isPackaged)')
    expect(refused).not.toMatch(/argv|await/)
    expect(refused.indexOf('recordRefusedLaunch(')).toBeLessThan(refused.indexOf('app.quit()'))
    expect(boot.match(/recordRefusedLaunch\(/g)).toHaveLength(1)
  })
})
