// What `removeInjectedBirdbrainUi` (extension/src/captureHygiene.ts) takes out, by the same
// selectors (D6): nodes, and the Selector highlight, which is an entry in the page's registry of
// highlights and no node. The unmarked one is a toast of an extension version from before the marker.
// The app counts them itself, in a `companion` Capture and in a launched browser that has the
// extension (#2951), so a Capture does not rest on the extension's word alone. A count says what is on
// the page at that moment: something drawn and taken off again between two counts is not seen.
export const BIRDBRAIN_NODES_SCRIPT = `(() => {
  const marked = document.querySelectorAll(
    'div[data-birdbrain-ui="capture-toast"], div[data-birdbrain-ui="selection-bar"], ' +
      'mark.birdbrain-selector-highlight, style[data-birdbrain-highlight="true"], ' +
      'div[id^="birdbrain-styles-"]'
  )
  const unmarked = Array.from(document.querySelectorAll('div#birdbrain-capture-toast')).filter(
    (node) => node.shadowRoot && node.shadowRoot.querySelector('.toast')
  )
  const highlights = CSS.highlights.has('birdbrain-selector-highlight') ? 1 : 0
  return marked.length + unmarked.length + highlights
})()`

export class BirdbrainUiOnPage extends Error {
  readonly code = 'BIRDBRAIN_UI_ON_PAGE'
  constructor() {
    super(
      "The page still held Birdbrain's own interface, or something marked like it, so the Capture was " +
        'abandoned.'
    )
    this.name = 'BirdbrainUiOnPage'
  }
}
