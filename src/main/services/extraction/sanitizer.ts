import { adapter, type Htmlparser2TreeAdapterMap } from 'parse5-htmlparser2-tree-adapter'
import { parseStoredPage } from '@main/services/extraction/pageParser'

export const MAX_HTML_BYTES = 5 * 1024 * 1024

// The most text a page's addresses may hold in all.
const MAX_ADDRESS_CHARS = 4 * MAX_HTML_BYTES

const TOO_LARGE = 'The page builds more than one page may hold.'

export interface SanitizedHtml {
  text: string
  attrs: {
    href: string[]
    src: string[]
    action: string[]
    mailto: string[]
  }
}

const BLOCKED_SCHEMES = /^(javascript:|data:|blob:|about:)/i

function filterScheme(url: string): string | null {
  const trimmed = url.trim()
  return BLOCKED_SCHEMES.test(trimmed) ? null : trimmed
}

// The elements a browser gives a line or a cell of their own unless the page's style sheets say
// otherwise, and its form controls. Rows and row groups are not named: the parser lets them hold
// text only in a cell. Left out are `<wbr>`, which marks where one word may wrap, and what a
// browser sets inside the line: an image, an icon, a player or an embedded frame.
const SEPARATE_ON_SCREEN = new Set(
  [
    'address article aside blockquote br center dd details dialog dir div dl dt fieldset',
    'figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr legend li listing main menu',
    'nav ol p plaintext pre search section summary ul xmp',
    'caption table td th',
    'button input marquee meter optgroup option progress select textarea'
  ].flatMap((names) => names.split(' '))
)

function standsApart(node: Htmlparser2TreeAdapterMap['node']): boolean {
  if (!adapter.isElementNode(node) || !SEPARATE_ON_SCREEN.has(node.tagName)) return false
  // A browser shows nothing for a hidden input.
  return node.tagName !== 'input' || node.attribs.type?.toLowerCase() !== 'hidden'
}

/**
 * The text under a node, with a space on each side of an element that stands apart on screen.
 * A page may hold no whitespace between such elements, and their text joined end to end gives
 * addresses that are not on the page. It keeps its own stack, for deep nesting, and visits each
 * node once, for a page of a million.
 */
function separatedText(root: Htmlparser2TreeAdapterMap['node']): string {
  let text = ''
  const pending: (Htmlparser2TreeAdapterMap['node'] | string)[] = [root]
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (typeof next === 'string') {
      text += next
    } else if (adapter.isTextNode(next)) {
      text += next.data
    } else if ('children' in next) {
      if (standsApart(next)) {
        text += ' '
        pending.push(' ')
      }
      for (let i = next.children.length - 1; i >= 0; i--) pending.push(next.children[i])
    }
  }
  return text
}

/**
 * The visible text and link addresses of a page. Throws when the parser does, and when the
 * page is past the parser's limit: an empty result says the page holds nothing, which a page
 * that could not be read does not show.
 */
export function sanitizeHtml(html: string): SanitizedHtml {
  // Enforce a true byte cap (not UTF-16 code units): multi-byte characters
  // would otherwise let the input exceed MAX_HTML_BYTES.
  const input =
    Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES
      ? Buffer.from(html, 'utf8').slice(0, MAX_HTML_BYTES).toString('utf8')
      : html
  const $ = parseStoredPage(input)
  if (!$) throw new Error(TOO_LARGE)

  // Remove noise subtrees
  $('script, style, svg, template, noscript, iframe').remove()

  // Harvest attrs
  const hrefs: string[] = []
  const srcs: string[] = []
  const actions: string[] = []
  const mailtos: string[] = []
  let addressChars = 0
  // Counted as each is kept, so a page past the ceiling is not read to its end first.
  const keep = (list: string[], address: string): void => {
    addressChars += address.length
    if (addressChars > MAX_ADDRESS_CHARS) throw new Error(TOO_LARGE)
    list.push(address)
  }

  $('[href]').each((_, el) => {
    const val = $(el).attr('href')
    if (!val) return
    if (val.trim().toLowerCase().startsWith('mailto:')) {
      // Extract email: strip prefix, take part before '?', URL-decode
      const withoutPrefix = val.trim().slice('mailto:'.length)
      const emailPart = withoutPrefix.split('?')[0]
      let email = emailPart
      try {
        email = decodeURIComponent(emailPart)
      } catch {
        // Not percent-encoded text: kept as written.
      }
      keep(mailtos, email)
    } else {
      const filtered = filterScheme(val)
      if (filtered) keep(hrefs, filtered)
    }
  })

  $('[src]').each((_, el) => {
    const val = $(el).attr('src')
    if (!val) return
    const filtered = filterScheme(val)
    if (filtered) keep(srcs, filtered)
  })

  $('[action]').each((_, el) => {
    const val = $(el).attr('action')
    if (!val) return
    const filtered = filterScheme(val)
    if (filtered) keep(actions, filtered)
  })

  // Extract visible text. `separatedText` leaves comments out, and the reads above select only
  // elements, so no step removes them.
  const text = separatedText($('body')[0] ?? $.root()[0])
    .replace(/[\s\u00a0]+/g, ' ')
    .trim()

  return { text, attrs: { href: hrefs, src: srcs, action: actions, mailto: mailtos } }
}
