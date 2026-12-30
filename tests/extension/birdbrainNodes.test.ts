// @vitest-environment jsdom
//
// The engine's count of Birdbrain nodes against the Companion's own strip (#2380, Companion design
// D6): it counts what `removeInjectedBirdbrainUi` takes out, and nothing the strip leaves.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { removeInjectedBirdbrainUi } from '../../extension/src/captureHygiene'
import { HIGHLIGHT_NAME, installCustomHighlights } from './customHighlights'

// Named here and not imported, for the reason pairing.test.ts gives.
const { BIRDBRAIN_NODES_SCRIPT } = await vi.importActual<{ BIRDBRAIN_NODES_SCRIPT: string }>(
  '@main/services/companionCapture'
)
// The strip looks for frames through `chrome.dom`, which jsdom does not have.
vi.stubGlobal('chrome', {})
installCustomHighlights()
const count = (): unknown => window.eval(BIRDBRAIN_NODES_SCRIPT)

function add(html: string, shadow?: string): void {
  document.body.insertAdjacentHTML('beforeend', html)
  if (shadow) document.body.lastElementChild!.attachShadow({ mode: 'open' }).innerHTML = shadow
}

afterEach(() => (document.body.innerHTML = ''))

describe('the count of Birdbrain nodes', () => {
  it.each<[string, string, string?]>([
    ['the capture toast', '<div data-birdbrain-ui="capture-toast"></div>'],
    [
      'a toast from before the marker',
      '<div id="birdbrain-capture-toast"></div>',
      '<div class="toast"></div>'
    ],
    ['the selection bar', '<div data-birdbrain-ui="selection-bar"></div>'],
    [
      'a highlight of an older extension version',
      '<mark class="birdbrain-selector-highlight">crew</mark>'
    ],
    ['the highlight style', '<style data-birdbrain-highlight="true"></style>'],
    ['the style host', '<div id="birdbrain-styles-abc123"></div>']
  ])('is one with %s, and none once it is stripped', (_what, html, shadow) => {
    add(html, shadow)
    expect(count()).toBe(1)
    removeInjectedBirdbrainUi()
    expect(count()).toBe(0)
  })

  it('is one with the Selector highlight, which is not a node, and none once it is stripped', () => {
    CSS.highlights.set(HIGHLIGHT_NAME, new Highlight())
    expect(count()).toBe(1)
    removeInjectedBirdbrainUi()
    expect(count()).toBe(0)
  })

  it('leaves out what the strip leaves on the page', () => {
    CSS.highlights.set('the-page-has-its-own', new Highlight())
    add('<div id="birdbrain-capture-toast">The page’s own</div>')
    add('<p data-birdbrain-ui="capture-toast"></p><mark>crew</mark>')
    const page = document.body.innerHTML
    removeInjectedBirdbrainUi()
    expect(document.body.innerHTML).toBe(page)
    expect([...CSS.highlights.keys()]).toEqual(['the-page-has-its-own'])
    expect(count()).toBe(0)
  })
})
