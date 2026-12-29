// The screenshot tool answers the built extension in the app's place. CI runs none of its browser
// scenarios, so this asks the extension's own client whether it takes those answers for the app's.
import { afterEach, expect, it, vi } from 'vitest'
import { BASE_URL, getStatus } from '@extension/utils/api'
// @ts-expect-error - local script has no declarations
import * as worker from '../../scripts/agent-pipeline/extension-worker.mjs'

const { appOf, PAIRING, serve } = worker

afterEach(() => vi.unstubAllGlobals())

it('gives a paired extension a status it accepts', async () => {
  const { defaults, session } = await appOf(process.cwd(), 'dark')
  const server = await serve(defaults, false, session)
  const send = globalThis.fetch
  const get = async () => ({ birdbrainPairing: PAIRING })
  vi.stubGlobal('chrome', { storage: { local: { get } } })
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    send(url.replace(BASE_URL, `http://127.0.0.1:${server.port}`), init)
  )
  try {
    expect(await getStatus()).toMatchObject({ paired: true, activeCase: { id: 'case-1' } })
    expect(server.unknown).toEqual([])
  } finally {
    server.close()
  }
})
