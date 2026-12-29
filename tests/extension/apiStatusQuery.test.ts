// getStatus() gained an optional includeCases flag for the options page (#406).
// The three existing zero-argument callers (background.ts, PopupApp.tsx and
// api.ts's own checkConnection) must keep hitting the unqualified URL, because
// the server only skips the case list when the query string says so.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
vi.mock('@extension/utils/pairing', () => ({
  sessionToken: vi.fn(),
  ProtocolMismatchError: class extends Error {}
}))

import { ApiError, BASE_URL, getCases, getStatus } from '@extension/utils/api'
import { ProtocolMismatchError, sessionToken } from '@extension/utils/pairing'

let requested: string[] = []

function stubFetch(body: Record<string, unknown>): void {
  requested = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      requested.push(url)
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => body
      } as unknown as Response
    })
  )
}

beforeEach(() => {
  vi.mocked(sessionToken).mockReset().mockResolvedValue(null)
  stubFetch({ running: true })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('getStatus query string', () => {
  it('exports the one address the extension talks to', () => {
    expect(BASE_URL).toBe('http://127.0.0.1:19845')
  })

  it('sends no query string when called with no argument', async () => {
    await getStatus()

    expect(requested).toEqual([`${BASE_URL}/api/status`])
  })

  it('sends no query string when cases are explicitly wanted', async () => {
    await getStatus({ includeCases: true })

    expect(requested).toEqual([`${BASE_URL}/api/status`])
  })

  it('asks the server to skip the case list when told to', async () => {
    await getStatus({ includeCases: false })

    expect(requested).toEqual([`${BASE_URL}/api/status?includeCases=0`])
  })
})

// #631: inside the extension the status check carries its version, so the app can flag a copy
// Chrome has not reloaded as soon as it connects.
describe('getStatus reports the extension version', () => {
  function stubManifest(manifest: { version: string; version_name?: string }): void {
    vi.stubGlobal('chrome', { runtime: { getManifest: () => manifest } })
  }

  it('sends the full release string from version_name', async () => {
    stubManifest({ version: '1.0.1.20', version_name: '1.0.1-beta.20' })
    await getStatus()

    expect(requested).toEqual([`${BASE_URL}/api/status?extensionVersion=1.0.1-beta.20`])
  })

  it('sends version when the manifest has no version_name', async () => {
    stubManifest({ version: '1.0.0' })
    await getStatus()

    expect(requested).toEqual([`${BASE_URL}/api/status?extensionVersion=1.0.0`])
  })

  it('keeps the case-list flag beside the version', async () => {
    stubManifest({ version: '1.0.1', version_name: '1.0.1' })
    await getStatus({ includeCases: false })

    expect(requested).toEqual([`${BASE_URL}/api/status?includeCases=0&extensionVersion=1.0.1`])
  })
})

// #2379: a session ends with the app, so the first request after a restart carries a token the app
// no longer knows.
describe('the session token', () => {
  const sentTokens = () =>
    vi
      .mocked(fetch)
      .mock.calls.map(
        ([, init]) => (init?.headers as Record<string, string>)['X-Birdbrain-Token'] ?? null
      )

  // Knows one token: status says whether it was sent, and any other route refuses without it.
  function appKnowing(good: string): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const known = new Headers(init?.headers).get('X-Birdbrain-Token') === good
        if (url.includes('/api/status'))
          return Response.json({ running: true, paired: known, protocol: 1 })
        return known ? Response.json([]) : Response.json({ error: 'Unauthorized' }, { status: 401 })
      })
    )
  }

  it('goes with the status check, which says the browser is paired', async () => {
    vi.mocked(sessionToken).mockResolvedValue('good')
    appKnowing('good')
    expect((await getStatus()).paired).toBe(true)
    expect(sentTokens()).toEqual(['good'])
  })

  it('is renewed once when the app does not know it', async () => {
    vi.mocked(sessionToken).mockImplementation(async (refused) => (refused ? 'good' : 'stale'))
    appKnowing('good')
    expect((await getStatus()).paired).toBe(true)
    expect(await getCases()).toEqual([])
    expect(sentTokens()).toEqual(['stale', 'good', 'stale', 'good'])
    expect(sessionToken).toHaveBeenCalledWith('stale')
  })

  it('is never sent to an app of another version, whose number the status still gives', async () => {
    vi.mocked(sessionToken).mockRejectedValue(new ProtocolMismatchError())
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ running: true, paired: true, protocol: 2 }))
    )
    expect(await getStatus()).toEqual({ running: true, paired: false, protocol: 2 })
    expect(sentTokens()).toEqual([null])
    await expect(getCases()).rejects.toMatchObject({
      status: 426,
      detail: expect.stringContaining('Reload Birdbrain Capture at chrome://extensions')
    })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('is not renewed when the app came back as another version', async () => {
    vi.mocked(sessionToken).mockImplementation(async (refused) => {
      if (refused) throw new ProtocolMismatchError()
      return 'stale'
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ running: true, paired: false, protocol: 2 }))
    )
    expect(await getStatus()).toEqual({ running: true, paired: false, protocol: 2 })
  })

  it('leaves the status unpaired when it cannot be renewed', async () => {
    vi.mocked(sessionToken).mockImplementation(async (refused) => (refused ? null : 'stale'))
    appKnowing('good')
    expect((await getStatus()).paired).toBe(false)
    await expect(getCases()).rejects.toMatchObject({
      status: 401,
      detail: 'This browser is not paired with Birdbrain'
    })
    expect(sentTokens()).toEqual(['stale', 'stale'])
  })

  it('reads an app that does not speak of pairing as unpaired', async () => {
    vi.mocked(sessionToken).mockResolvedValue('good')
    stubFetch({ running: true, serverToken: 'from-an-older-app' })
    expect((await getStatus()).paired).toBe(false)
  })

  it('does not take the word of a program that opened no session', async () => {
    stubFetch({ running: true, paired: true, sessionActive: true })
    expect((await getStatus()).paired).toBe(false)
  })

  it('sends no request but the status check without one', async () => {
    await expect(getCases()).rejects.toBeInstanceOf(ApiError)
    expect(requested).toEqual([])
    await getStatus()
    expect(requested).toHaveLength(1)
  })
})
