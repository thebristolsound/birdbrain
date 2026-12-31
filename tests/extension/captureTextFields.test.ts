// What the Companion's upload forms say about the page's text (#2164): text it read is sent, an
// empty one included, with a field that says it was read. Text it could not read is left out.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@extension/utils/pairing', () => ({ sessionToken: vi.fn(async () => 'token') }))

import { applyTagToUrl, createNoteOnUrl, sendMhtmlCapture } from '@extension/utils/api'

const URL = 'https://example.test/page'
const mhtml = new Blob(['mhtml'])
let sent: FormData[]

const routes = [
  {
    route: 'POST /api/captures',
    send: (textContent?: string) =>
      sendMhtmlCapture({
        source: 'manual',
        caseId: 'case-a',
        url: URL,
        title: 'Example',
        timestamp: '2026-12-29T00:00:00.000Z',
        textContent,
        mhtml,
        browserVersion: 'Chrome/150',
        userAgent: 'Mozilla/5.0',
        extensionVersion: '1.0.0'
      })
  },
  {
    route: 'POST /api/tags/apply',
    send: (textContent?: string) =>
      applyTagToUrl({
        caseId: 'case-a',
        url: URL,
        tagName: 'Evidence',
        payload: { textContent, mhtml }
      })
  },
  {
    route: 'POST /api/notes',
    send: (textContent?: string) =>
      createNoteOnUrl({
        caseId: 'case-a',
        url: URL,
        noteText: 'A passage',
        payload: { textContent, mhtml }
      })
  }
]

describe.each(routes)('the text fields of $route', ({ send }) => {
  beforeEach(() => {
    sent = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        sent.push(init?.body as FormData)
        return Response.json({ status: 'ok' })
      })
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    { read: 'text', textContent: 'page text' },
    { read: 'empty text', textContent: '' }
  ])('sends $read and says it was read', async ({ textContent }) => {
    await send(textContent)
    expect(sent).toHaveLength(1)
    expect(sent[0].get('textContent')).toBe(textContent)
    expect(sent[0].get('textRead')).toBe('true')
  })

  it('leaves both fields out when the text was not read', async () => {
    await send(undefined)
    expect(sent).toHaveLength(1)
    expect(sent[0].has('mhtml')).toBe(true)
    expect(sent[0].has('textContent')).toBe(false)
    expect(sent[0].has('textRead')).toBe(false)
  })
})
