import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createAttachedUrlRegistry, type AttachedGuest } from '@main/webviewAttachedUrls'

const ARTEFACT = 'file:///home/op/birdbrain/case-1/cap-1.mhtml'
const OTHER = 'file:///home/op/birdbrain/case-2/cap-2.html'

function fakeGuest(id: number): { guest: AttachedGuest; destroy: () => void } {
  let onDestroyed: (() => void) | null = null
  const guest: AttachedGuest = {
    id,
    once(_event, listener) {
      onDestroyed = listener
    }
  }
  return { guest, destroy: () => onDestroyed?.() }
}

// #896. The request filter admits a guest's attached URL and no other file, so what this
// registry returns for a guest is the one file that guest may read.
describe('createAttachedUrlRegistry', () => {
  it('binds the admitted src to the guest created next, and to no later guest', () => {
    const registry = createAttachedUrlRegistry()
    const first = fakeGuest(7)
    const second = fakeGuest(8)

    registry.attaching(ARTEFACT)
    registry.bind(first.guest)
    registry.bind(second.guest)

    expect(registry.urlOf(7)).toBe(ARTEFACT)
    expect(registry.urlOf(8)).toBeNull()
  })

  it('binds each guest to its own src when two attach in turn', () => {
    const registry = createAttachedUrlRegistry()
    registry.attaching(ARTEFACT)
    registry.bind(fakeGuest(7).guest)
    registry.attaching(OTHER)
    registry.bind(fakeGuest(8).guest)

    expect(registry.urlOf(7)).toBe(ARTEFACT)
    expect(registry.urlOf(8)).toBe(OTHER)
  })

  it('binds nothing after a refused attach, even when an earlier one was admitted', () => {
    const registry = createAttachedUrlRegistry()
    registry.attaching(ARTEFACT)
    registry.attaching(null)
    registry.bind(fakeGuest(7).guest)

    expect(registry.urlOf(7)).toBeNull()
  })

  it('answers null for a guest Electron names no id for, or one never bound', () => {
    const registry = createAttachedUrlRegistry()
    registry.attaching(ARTEFACT)
    registry.bind(fakeGuest(7).guest)

    expect(registry.urlOf(undefined)).toBeNull()
    expect(registry.urlOf(42)).toBeNull()
  })

  it('forgets a guest once it is destroyed', () => {
    const registry = createAttachedUrlRegistry()
    const { guest, destroy } = fakeGuest(7)
    registry.attaching(ARTEFACT)
    registry.bind(guest)
    destroy()

    expect(registry.urlOf(7)).toBeNull()
  })
})

// `src/main/index.ts` is outside the unit runner, so its wiring is read from source, as
// tests/main/webviewBlockedRequests.test.ts does for the request filter.
describe('the attached-URL wiring in index.ts', () => {
  const boot = readFileSync(join(process.cwd(), 'src/main/index.ts'), 'utf-8')

  function block(opening: string, closing: string): string {
    expect(boot.split(opening)).toHaveLength(2)
    const start = boot.indexOf(opening)
    return boot.slice(start, boot.indexOf(closing, start))
  }

  it('records the src attach admitted, and null for a refused one, before it can return', () => {
    const attach = block("win.webContents.on('will-attach-webview'", '\n  })')
    const record = 'attachedUrls.attaching(decision.allowed ? params.src : null)'
    expect(attach).toContain(record)
    expect(attach.indexOf('decideWebviewAttach(')).toBeLessThan(attach.indexOf(record))
    expect(attach.indexOf(record)).toBeLessThan(attach.indexOf('return'))
    expect(attach).toContain('storageRootUrl: storageRootUrl()')
  })

  // The helper's answers are pinned in tests/main/storageRootUrl.test.ts; a local copy here
  // would bypass them.
  it('takes the storage root URL from its tested module', () => {
    expect(boot).toContain("import { storageRootUrl } from '@main/storageRootUrl'")
    expect(boot).not.toMatch(/function storageRootUrl\b|const storageRootUrl\b/)
  })

  it('binds every webview guest as it is created', () => {
    const created = block("app.on('web-contents-created'", '\n})')
    const guard = "if (contents.getType() !== 'webview') return"
    expect(created.indexOf(guard)).toBeLessThan(created.indexOf('attachedUrls.bind(contents)'))
    // Ahead of the early return the evidence viewers take.
    expect(created.indexOf('attachedUrls.bind(contents)')).toBeLessThan(
      created.indexOf('guardEveryFrame(contents, partition)')
    )
  })

  it("hands the request filter the requesting guest's attached URL", () => {
    const filter = block('guestSession.webRequest.onBeforeRequest(', '\n    })')
    expect(filter).toContain('const attachedUrl = attachedUrls.urlOf(details.webContentsId)')
    expect(filter).toContain('decideWebviewRequest({ partition, url: details.url, attachedUrl })')
  })
})
