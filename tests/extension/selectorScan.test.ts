// @vitest-environment jsdom
//
// Known-answer test for the page scan: the matches the content script reports
// and the text it marks, for regex Selectors whose pattern can match nothing,
// and the page's own nodes, which the marks leave as they are.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { removeInjectedBirdbrainUi } from '../../extension/src/captureHygiene'
import type { SelectorMatchInfo } from '@shared/schemas'
import { installCustomHighlights, markedText } from './customHighlights'

type SendResponse = (response?: unknown) => void
type Listener = (message: unknown, sender: unknown, sendResponse: SendResponse) => unknown

const listeners: Listener[] = []

const PAGE_HTML = '<main><p>Send it to wallet 42</p><p>The Wallet is empty</p></main>'

function dispatch(message: unknown): unknown[] {
  const responses: unknown[] = []
  for (const listener of listeners) {
    listener(message, {}, (r) => responses.push(r))
  }
  return responses
}

function scan(pattern: string, isRegex = true): SelectorMatchInfo[] {
  const selector = {
    id: 'sel-1',
    caseId: 'case-1',
    pattern,
    isRegex,
    enabled: true,
    createdAt: '2026-12-01T00:00:00.000Z'
  }
  const [matches] = dispatch({
    type: 'CHECK_SELECTORS',
    selectors: [{ caseId: 'case-1', caseName: 'Case One', selectors: [selector] }]
  })
  return matches as SelectorMatchInfo[]
}

// The scan is synchronous, so a loop that never ends would hold the test runner
// past any timeout. Searching for empty text over and over is that loop: throw.
function failOnEndlessEmptySearch(): void {
  const indexOf = String.prototype.indexOf
  let emptySearches = 0
  vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (
    this: string,
    search: string,
    position?: number
  ) {
    if (search === '' && ++emptySearches > 1000) {
      throw new Error('the scan searches the page for empty text without end')
    }
    return indexOf.call(this, search, position)
  })
}

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    runtime: {
      onMessage: { addListener: (fn: Listener) => listeners.push(fn) },
      sendMessage: vi.fn()
    }
  })
  installCustomHighlights()
  // Side-effecting import: registers the content script's onMessage listener
  await import('../../extension/src/content')
})

beforeEach(() => {
  document.head.innerHTML = ''
  document.body.innerHTML = PAGE_HTML
  // jsdom does not implement innerText, which the scan reads
  Object.defineProperty(document.body, 'innerText', {
    configurable: true,
    get: () => Array.from(document.querySelectorAll('p'), (p) => p.textContent).join('\n\n')
  })
  failOnEndlessEmptySearch()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('CHECK_SELECTORS with a regex that can match nothing', () => {
  it('reports and marks only the matches that hold text', () => {
    const baseline = document.documentElement.outerHTML

    const matches = scan('wallet|')

    expect(matches.map(({ matchText, index }) => ({ matchText, index }))).toEqual([
      { matchText: 'wallet', index: 11 },
      { matchText: 'Wallet', index: 26 }
    ])
    expect(markedText()).toEqual(['wallet', 'Wallet'])

    dispatch({ type: 'CLEAR_HIGHLIGHTS' })
    expect(document.documentElement.outerHTML).toBe(baseline)
  })

  it('finds every word when the pattern also matches between words', () => {
    const words = ['Send', 'it', 'to', 'wallet', '42', 'The', 'Wallet', 'is', 'empty']

    expect(scan('\\w*').map((m) => m.matchText)).toEqual(words)
    expect(markedText()).toEqual(words)
  })

  it('reports nothing and leaves the page alone when no match holds text', () => {
    const baseline = document.documentElement.outerHTML

    expect(scan('(foo)?')).toEqual([])
    expect(document.documentElement.outerHTML).toBe(baseline)
  })

  it('reports the same matches as the pattern without the empty alternative', () => {
    const expected = scan('wallet').map((match) => ({ ...match, pattern: 'wallet|' }))

    expect(expected).toHaveLength(2)
    expect(scan('wallet|')).toEqual(expected)
  })
})

describe('CHECK_SELECTORS and the page the marks are on', () => {
  const LIVE_PAGE =
    '<main><p>Alice has 5 coins</p><p>Sent by alice</p>' +
    '<svg><text>alice, by hand</text></svg><textarea>note about alice here</textarea></main>'

  function allTextNodes(): Node[] {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    const nodes: Node[] = []
    while (walker.nextNode()) nodes.push(walker.currentNode)
    return nodes
  }

  it('marks matches in place, on the text nodes the page made', () => {
    document.body.innerHTML = LIVE_PAGE
    const body = document.body.innerHTML
    const nodes = allTextNodes()

    expect(scan('alice')).toHaveLength(2)

    expect(markedText()).toEqual(['Alice', 'alice', 'alice', 'alice'])
    expect(document.body.innerHTML).toBe(body)
    allTextNodes().forEach((node, i) => expect(node).toBe(nodes[i]))
    expect(document.querySelector('textarea')!.value).toBe('note about alice here')
  })

  it('shows what the page writes to a text node it kept', () => {
    document.body.innerHTML = LIVE_PAGE
    const kept = document.querySelector('p')!.firstChild!
    scan('alice')

    kept.nodeValue = 'Alice has 6 coins'

    expect(document.querySelector('p')!.textContent).toBe('Alice has 6 coins')
    expect(scan('6 coins')).toHaveLength(1)
    expect(markedText()).toEqual(['6 coins'])
  })

  it.each([
    ['the session ends', () => dispatch({ type: 'CLEAR_HIGHLIGHTS' })],
    ['a Capture begins', () => dispatch({ type: 'PREPARE_FOR_CAPTURE' })],
    ['the background strips the tab itself', removeInjectedBirdbrainUi]
  ])('takes every mark and its style off when %s', (_when, clear) => {
    const baseline = document.documentElement.outerHTML
    scan('wallet')
    expect(CSS.highlights.size).toBe(1)
    expect(document.documentElement.outerHTML).not.toBe(baseline)

    clear()

    expect(CSS.highlights.size).toBe(0)
    expect(document.documentElement.outerHTML).toBe(baseline)
  })

  // Six of these letters are twelve in lower case, which puts `alice` past the end of the text.
  const LONGER_IN_LOWER_CASE = `<p>${'\u0130'.repeat(6)} alice</p>`

  it('still answers a regex Selector for text that is longer in lower case', () => {
    document.body.innerHTML = LONGER_IN_LOWER_CASE

    expect(scan('alice').map((match) => match.matchText)).toEqual(['alice'])
  })

  it('ends the scan for a plain Selector whose match text comes out empty', () => {
    document.body.innerHTML = LONGER_IN_LOWER_CASE

    expect(scan('alice', false)).toHaveLength(1)
    expect(markedText()).toEqual([])
  })
})
