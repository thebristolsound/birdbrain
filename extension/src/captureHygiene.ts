// This function is also passed to chrome.scripting.executeScript, so its body
// must stay self-contained and may not close over module state.
// `keepSelection` leaves the operator's selection alone, for the start of a new content script
// (#2890), which holds the selection itself while a capture runs. No capture may rely on it.
export function removeInjectedBirdbrainUi(keepSelection = false): void {
  // The capture toast host (#981), matched on toast.ts's TOAST_SELECTOR for
  // the same reason as the selection bar below; kept in step by hand.
  document
    .querySelectorAll('div[data-birdbrain-ui="capture-toast"]')
    .forEach((node) => node.remove())
  // A host an extension version from before the marker left in the tab carries
  // only the id. It is told from a page's own element by its open shadow root
  // holding the toast; a page can forge that pair as it can the marker, the
  // limit toast.ts states.
  document.querySelectorAll('div#birdbrain-capture-toast').forEach((node) => {
    if (node.shadowRoot?.querySelector('.toast')) node.remove()
  })
  // The in-page selection bar host (#393) — kept in step by hand with
  // selectionBar.ts, per the captureSuppression.ts header. Matched on the
  // marker attribute render() sets rather than on the host id: this runs
  // before the MHTML and screenshot frames, so an id match would delete a
  // page-owned element out of the evidence.
  document
    .querySelectorAll('div[data-birdbrain-ui="selection-bar"]')
    .forEach((node) => node.remove())
  // The Selector matches content.ts marks, under its HIGHLIGHT_NAME. An older extension version
  // wrapped each match in a <mark> instead, and one may still be in a tab it left behind.
  CSS.highlights.delete('birdbrain-selector-highlight')
  document.querySelectorAll('mark.birdbrain-selector-highlight').forEach((mark) => {
    const parent = mark.parentNode
    mark.replaceWith(...Array.from(mark.childNodes))
    parent?.normalize()
  })
  document
    // The birdbrain-styles-* node is the div shadow style host an older version
    // of content.ts created. Constraining to div narrows accidental collisions with
    // page-owned elements; it is not an ownership proof — a page-owned div
    // reusing the extension's id prefix would still be removed
    .querySelectorAll('style[data-birdbrain-highlight="true"], div[id^="birdbrain-styles-"]')
    .forEach((node) => node.remove())
  if (keepSelection) return
  // The operator's selection highlight (#993), which selectionBar.ts holds and puts back on
  // release. This strip runs when no script could be started in the page, or when a teardown in the
  // one there failed. Nothing is held here, so the selection is emptied, a caret included.
  // Of what selectionBar.ts held before this ran, a page selection and a text field's selection
  // come back on release; a selection inside an email or number input does not.
  window.getSelection()?.removeAllRanges()
  // An embedded frame has a selection of its own (#2168). The walk is the one readableDocuments in
  // selectionBar.ts makes, kept in step by hand: a frame from another site is passed over, not the
  // frames inside it. Chrome does not report an error thrown here to the background, so the capture
  // can go on and show what was not cleared.
  const shadowRootsUnder = (root: Document | ShadowRoot): ShadowRoot[] =>
    Array.from(root.querySelectorAll('*')).flatMap((element) => {
      const isHtml = element.namespaceURI === 'http://www.w3.org/1999/xhtml'
      // A form reports its controls named "shadowRoot" here: only a fragment is a root.
      const own = element.shadowRoot
      const shadow =
        own?.nodeType === 11
          ? own
          : isHtml
            ? chrome.dom?.openOrClosedShadowRoot(element as HTMLElement)
            : null
      return shadow ? [shadow, ...shadowRootsUnder(shadow)] : []
    })
  const framesIn = (view: Window, doc: Document | null): Window[] => [
    ...Array.from({ length: view.length }, (_, index) => view[index]),
    // The window's own list leaves out the frames inside web components.
    ...(doc ? shadowRootsUnder(doc) : [])
      .flatMap((root) =>
        Array.from(root.querySelectorAll<HTMLIFrameElement | HTMLObjectElement>('iframe, object'))
      )
      .flatMap((holder) => holder.contentWindow ?? [])
  ]
  const clearFrames = (frames: Window[]): void => {
    for (const view of frames) {
      let doc: Document | null = null
      try {
        doc = view.document
      } catch {
        // Another site's
      }
      if (doc) view.getSelection()?.removeAllRanges()
      clearFrames(framesIn(view, doc))
    }
  }
  clearFrames(framesIn(window, document))
}
