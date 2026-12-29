import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { initServerToken, getServerToken } from '@main/services/serverToken'
import {
  disposeLogger,
  flushSync as flushLogger,
  initLogger,
  readRecentEntries
} from '@main/services/logger'

describe('serverToken', () => {
  let tempDir: string
  let logDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-token-'))
    logDir = mkdtempSync(join(tmpdir(), 'birdbrain-token-log-'))
    initLogger(logDir, 'server-token-test-session')
  })

  afterEach(() => {
    disposeLogger()
    rmSync(tempDir, { recursive: true, force: true })
    rmSync(logDir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  it('replaces the token an earlier version gave to anyone who asked (#2379)', () => {
    const tokenPath = join(tempDir, 'server-token')
    const handedOut = 'a'.repeat(64)
    writeFileSync(tokenPath, handedOut, 'utf-8')

    initServerToken(tempDir)

    const token = getServerToken()
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(token).not.toBe(handedOut)
    expect(readFileSync(tokenPath, 'utf-8')).toBe(token)
  })

  it('returns a token even before init is called', () => {
    // Module-level fallback prevents an empty string reaching captureServer
    // if init is skipped (tests, unusual startup orders).
    expect(getServerToken()).toMatch(/^[0-9a-f]{64}$/)
  })

  it('keeps an in-memory token when persistence fails', () => {
    const missingDir = join(tempDir, 'does', 'not', 'exist')

    initServerToken(missingDir)

    expect(getServerToken()).toMatch(/^[0-9a-f]{64}$/)
    expect(existsSync(join(missingDir, 'server-token'))).toBe(false)
    flushLogger()
    const entries = readRecentEntries(10)
    expect(
      entries.some(
        (e) => e.source === 'serverToken' && e.code === 'serverToken.token_persist_failed'
      )
    ).toBe(true)
  })
})
