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
  // Remove HTML comments
  $('*')
    .contents()
    .filter((_, el) => el.type === 'comment')
    .remove()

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

  // Extract visible text
  const bodyEl = $('body')
  const rawText = bodyEl.length ? bodyEl.text() : $.root().text()
  const text = rawText.replace(/[\s\u00a0]+/g, ' ').trim()

  return { text, attrs: { href: hrefs, src: srcs, action: actions, mailto: mailtos } }
}
