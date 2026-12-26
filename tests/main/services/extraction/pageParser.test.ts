import { describe, it, expect } from 'vitest'
import * as cheerio from 'cheerio'
import { MAX_PAGE_NODES, parseStoredPage } from '@main/services/extraction/pageParser'
import { pagePastNodeLimit, SVG_SELECT_IN_TABLE } from '../../../helpers/htmlParserInputs'

// Every page also has an `html`, a `head` and a `body` element, written or not.
const SKELETON = 3

describe('parseStoredPage', () => {
  // The count is exact: a page is read at its own size and refused at one node less.
  for (const [what, html, nodes] of [
    ['an empty page', '', 0],
    ['each element', '<p></p><div><br></div>', 3],
    ['each attribute', '<p id="a" class="b"></p>', 3],
    ['each text', '<p>one</p><p>two</p>', 4],
    ['text split by a character the parser reads apart as one', '<p>one &amp; two</p>', 2],
    ['each comment', '<p></p><!--a--><!--b-->', 3],
    ['text moved out of a table', '<table>moved<tr></tr></table>', 4],
    ['a template and its content', '<template><i></i></template>', 3],
    [
      'the attributes a repeated tag adds, once each',
      '<body id="a"><body id="b" class="c"><html lang="en">',
      3
    ]
  ] as const) {
    it(`counts ${what}`, () => {
      expect(parseStoredPage(html, { maxNodes: SKELETON + nodes })).not.toBeNull()
      expect(parseStoredPage(html, { maxNodes: SKELETON + nodes - 1 })).toBeNull()
    })
  }

  it('builds the tree cheerio builds without a limit', () => {
    for (const html of [
      '<!doctype html><title>T</title><p>one<b>two<p>three</b><!--c--><table>x<td>y</table>',
      '<template><i>t</i></template><svg><a xlink:href="/a">s</a></svg><select><option>o',
      SVG_SELECT_IN_TABLE
    ]) {
      const page = parseStoredPage(html)
      expect(page?.html()).toBe(cheerio.load(html).html())
      expect(page?.text()).toBe(cheerio.load(html).text())
    }
  })

  it('records where an element was written only when asked', () => {
    const located = (sourceLocations: boolean) =>
      parseStoredPage('<p>x</p>', { sourceLocations })?.('p').get(0)?.sourceCodeLocation
    expect(located(true)).toMatchObject({ startOffset: 0, endOffset: 8 })
    expect(located(false)).toBeUndefined()
  })

  it('counts each page on its own', () => {
    const options = { maxNodes: SKELETON + 1 }
    expect(parseStoredPage('<p></p>', options)).not.toBeNull()
    expect(parseStoredPage('<p></p>', options)).not.toBeNull()
  })

  it('refuses a page past the default limit', () => {
    expect(MAX_PAGE_NODES).toBe(1_000_000)
    expect(parseStoredPage(pagePastNodeLimit())).toBeNull()
  })
})
