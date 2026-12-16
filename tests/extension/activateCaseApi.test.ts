// The popup gives up on a Case switch the app does not answer (#2427). A switch still waiting for its
// token then must not reach the app later, behind a popup that has already read the Active Case.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { BASE_URL, activateCase } from '@extension/utils/api'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('activateCase', () => {
  it('sends no switch once its signal is aborted, though the token comes later', async () => {
    let answerStatus!: () => void
    const sent: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        // As fetch does: a request whose signal is already aborted is never sent.
        init?.signal?.throwIfAborted()
        sent.push(url)
        if (url.endsWith('/activate')) return Response.json({ status: 'refused', case: null })
        await new Promise<void>((resolve) => (answerStatus = resolve))
        return Response.json({ running: true, serverToken: 'popup-token' })
      })
    )
    const request = new AbortController()
    const switched = activateCase('case-b', request.signal)
    await vi.waitFor(() => expect(sent).toEqual([`${BASE_URL}/api/status`]))

    request.abort()
    answerStatus()

    await expect(switched).rejects.toThrow()
    expect(sent).toEqual([`${BASE_URL}/api/status`])

    // Self-proving: the same call with a signal nobody aborted is sent, and its answer is read.
    await expect(activateCase('case-b', new AbortController().signal)).resolves.toEqual({
      status: 'refused',
      case: null
    })
    expect(sent.at(-1)).toBe(`${BASE_URL}/api/cases/case-b/activate`)
  })
})
