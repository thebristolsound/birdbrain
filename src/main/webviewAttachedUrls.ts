// The `src` each <webview> guest was admitted on, so the request filter can let an evidence
// viewer read that one file and nothing else (#896). Kept out of index.ts so it is reachable
// by tests, for the reason windowSize.ts gives.
//
// The src is known at `will-attach-webview`, before the guest exists; the guest is known at
// `web-contents-created`, which carries no src. On Electron 45 the guest's
// `web-contents-created` came straight after its `will-attach-webview` and ahead of its first
// request. The viewers in e2e/legacy-html-guard.spec.ts and e2e/mhtml-link-interactivity.spec.ts
// load their artefact only while that order holds. A guest bound to nothing has no attached
// URL, and the request filter reads that as no file at all.

/** Structural, so the registry is testable without a guest. A webview's WebContents satisfies it. */
export interface AttachedGuest {
  readonly id: number
  once(event: 'destroyed', listener: () => void): unknown
}

export interface AttachedUrlRegistry {
  /** From `will-attach-webview`: the src just admitted, or null when the attach was refused. */
  attaching(src: string | null): void
  /** From `web-contents-created` for a webview guest: binds it to the src admitted for it. */
  bind(guest: AttachedGuest): void
  /** The src the guest was admitted on, or null for a guest the registry did not bind. */
  urlOf(webContentsId: number | undefined): string | null
}

export function createAttachedUrlRegistry(): AttachedUrlRegistry {
  // Held for one guest only: `bind` takes it, so a second guest cannot inherit it.
  let pending: string | null = null
  const urls = new Map<number, string>()

  return {
    attaching(src) {
      pending = src
    },
    bind(guest) {
      const src = pending
      pending = null
      if (src === null) return
      urls.set(guest.id, src)
      guest.once('destroyed', () => urls.delete(guest.id))
    },
    urlOf(webContentsId) {
      if (webContentsId === undefined) return null
      return urls.get(webContentsId) ?? null
    }
  }
}
