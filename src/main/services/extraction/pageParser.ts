import * as cheerio from 'cheerio'
import { adapter } from 'parse5-htmlparser2-tree-adapter'

// The one place a stored page is parsed, for the Links tab, the Case search field build
// and the Extracted Data. The tree is counted while it is built, and given up on at a
// fixed size. What the parser buffers before it adds a node is not counted: it grows only
// with the page's own length, which the callers limit.

/**
 * The most one page may build, counting each element, attribute, text, comment and
 * template content. The largest of 13,117 saved pages builds 209,477 from 3 MB, and at that
 * rate a part at the 8 MB ceiling (htmlParts.ts) builds 560,000. The largest tree measured
 * under this limit took 1 GB.
 */
export const MAX_PAGE_NODES = 1_000_000

class PageNodeLimitError extends Error {}

/**
 * The parsed page, or null when it would build more than `maxNodes`. A null page was not
 * read: a caller reports it as skipped or failed, never as a page that holds nothing.
 */
export function parseStoredPage(
  html: string,
  { sourceLocations = false, maxNodes = MAX_PAGE_NODES } = {}
): cheerio.CheerioAPI | null {
  let nodes = 0
  const count = (added: number): void => {
    nodes += added
    if (nodes > maxNodes) throw new PageNodeLimitError()
  }
  const treeAdapter: typeof adapter = {
    ...adapter,
    createElement(tagName, namespace, attributes) {
      count(1 + attributes.length)
      return adapter.createElement(tagName, namespace, attributes)
    },
    // The attributes of a second `html` or `body` tag, of which only new names are kept.
    adoptAttributes(recipient, attributes) {
      count(attributes.filter(({ name }) => !(name in recipient.attribs)).length)
      adapter.adoptAttributes(recipient, attributes)
    },
    createDocumentFragment() {
      count(1)
      return adapter.createDocumentFragment()
    },
    createCommentNode(data) {
      count(1)
      return adapter.createCommentNode(data)
    },
    // Text joins the text before it where there is one, which adds no node.
    insertText(parent, text) {
      const before = parent.children.length
      adapter.insertText(parent, text)
      count(parent.children.length - before)
    },
    insertTextBefore(parent, text, reference) {
      const before = parent.children.length
      adapter.insertTextBefore(parent, text, reference)
      count(parent.children.length - before)
    }
  }
  try {
    return cheerio.load(html, { sourceCodeLocationInfo: sourceLocations, treeAdapter })
  } catch (err) {
    if (err instanceof PageNodeLimitError) return null
    throw err
  }
}
