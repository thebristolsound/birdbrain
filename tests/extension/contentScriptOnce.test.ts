// @vitest-environment jsdom
//
// The worker can start content.js in a page where Chrome runs it too (#2890). Both runs share one
// world, and only the first may listen, or every message is answered twice.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const addListener = vi.fn()
const world = globalThis as { birdbrainContentScriptStarted?: unknown }

async function runContentScript(): Promise<void> {
  vi.resetModules()
  await import('../../extension/src/content')
}

beforeEach(() => {
  addListener.mockClear()
  delete world.birdbrainContentScriptStarted
  vi.stubGlobal('chrome', { runtime: { onMessage: { addListener } } })
})

describe('content.js run twice in one page', () => {
  it('listens for messages and for selections once', async () => {
    const onDocument = vi.spyOn(document, 'addEventListener')
    await runContentScript()
    await runContentScript()

    expect(addListener).toHaveBeenCalledTimes(1)
    expect(onDocument.mock.calls.filter(([type]) => type === 'mouseup')).toHaveLength(1)
    onDocument.mockRestore()
  })

  it('still starts where the page has an element with the name of the flag', async () => {
    world.birdbrainContentScriptStarted = document.createElement('div')
    await runContentScript()

    expect(addListener).toHaveBeenCalledTimes(1)
  })
})
