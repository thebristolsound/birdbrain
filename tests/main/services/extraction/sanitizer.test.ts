import { describe, it, expect, vi } from 'vitest'
import * as cheerio from 'cheerio'
import { sanitizeHtml, MAX_HTML_BYTES } from '@main/services/extraction/sanitizer'
import {
  elementsCopiedByConcat,
  pagePastNodeLimit,
  SVG_SELECT_IN_TABLE
} from '../../../helpers/htmlParserInputs'

vi.mock('cheerio', { spy: true })

// The address is set on the parsed page: parsing tens of megabytes is slow under coverage.
function pageOfLinks(count: number, href: string): cheerio.CheerioAPI {
  const $ = cheerio.load('<a>1</a>'.repeat(count))
  $('a').attr('href', href)
  return $
}

describe('sanitizeHtml', () => {
  // (a) script content must not appear in text
  it('removes script tag content from text', () => {
    const result = sanitizeHtml("<script>alert('x@y.com')</script><p>Hi</p>")
    expect(result.text).toContain('Hi')
    expect(result.text).not.toContain('x@y.com')
  })

  // (b) style tag content must not appear in text
  it('removes style tag content from text', () => {
    const result = sanitizeHtml(
      '<style>.a{background:url(https://evil.example/img.png)}</style><p>Hi</p>'
    )
    expect(result.text).toBe('Hi')
    expect(result.text).not.toContain('url')
  })

  // (c) href attribute is harvested
  it('harvests href attributes and preserves link text', () => {
    const result = sanitizeHtml('<a href="https://example.com/page">link</a>')
    expect(result.attrs.href).toContain('https://example.com/page')
    expect(result.text).toContain('link')
  })

  // (d) cid src is harvested but does not appear in text
  it('harvests cid: src without leaking to text', () => {
    const result = sanitizeHtml('<img src="cid:css-abc@mhtml.blink">')
    expect(result.attrs.src).toContain('cid:css-abc@mhtml.blink')
    // The cid string should not appear as visible text
    expect(result.text).not.toContain('css-abc@mhtml.blink')
  })

  // (e) mailto href is unwrapped into attrs.mailto
  it('extracts mailto address stripping prefix and query', () => {
    const result = sanitizeHtml('<a href="mailto:foo@bar.com?subject=hi">Email</a>')
    expect(result.attrs.mailto).toContain('foo@bar.com')
    expect(result.attrs.href).not.toContain('mailto:foo@bar.com?subject=hi')
  })

  // (f) SVG subtree is removed
  it('removes SVG path data from text', () => {
    const result = sanitizeHtml('<svg><path d="M10.94,75.75 L1.12,33.7"/></svg><p>content</p>')
    expect(result.text).toBe('content')
    expect(result.text).not.toContain('M10.94')
  })

  // (g) javascript: href is filtered out
  it('filters javascript: hrefs from attrs.href', () => {
    const result = sanitizeHtml('<a href="javascript:void(0)">x</a>')
    expect(result.attrs.href).not.toContain('javascript:void(0)')
    expect(result.attrs.href.some((h) => /javascript:/i.test(h))).toBe(false)
  })

  // (h) malformed HTML does not throw
  it('handles malformed HTML without throwing', () => {
    expect(() => sanitizeHtml('<div><span>unclosed')).not.toThrow()
    const result = sanitizeHtml('<div><span>unclosed')
    expect(result.text.length).toBeGreaterThan(0)
  })

  // (i) oversized input is truncated before parsing
  it('truncates oversized input to MAX_HTML_BYTES before parsing', () => {
    // Plain text bigger than the cap, with a sentinel past the cap that must be dropped.
    const filler = 'a'.repeat(MAX_HTML_BYTES)
    const big = filler + '<p>SENTINEL_PAST_CAP</p>'
    const result = sanitizeHtml(big)
    expect(result.text).not.toContain('SENTINEL_PAST_CAP')
  })

  // (j) HTML comments do not leak into text
  it('removes HTML comments from text', () => {
    const result = sanitizeHtml('<!-- email: leak@bad.com --><p>hi</p>')
    expect(result.text).toBe('hi')
    expect(result.text).not.toContain('leak@bad.com')
  })

  // (k) byte-true truncation for multi-byte input
  it('enforces MAX_HTML_BYTES as a byte cap for multi-byte input', () => {
    // '☃' is 3 bytes in UTF-8 but 1 UTF-16 code unit. Enough snowmen to exceed
    // the byte cap while the .length (code units) stays under it.
    const snowmen = '☃'.repeat(MAX_HTML_BYTES) + '<p>SENTINEL_PAST_CAP</p>'
    const result = sanitizeHtml(snowmen)
    expect(result.text).not.toContain('SENTINEL_PAST_CAP')
  })

  // (l) a page the parser cannot read is an error, not an empty page
  it('throws what the parser throws, and what a query on the parsed page throws', () => {
    const fail = (): never => {
      throw new TypeError('the page could not be read')
    }
    vi.mocked(cheerio.load).mockImplementationOnce(fail)
    expect(() => sanitizeHtml('<p>x</p>')).toThrow('the page could not be read')
    vi.mocked(cheerio.load).mockImplementationOnce(() => fail as unknown as cheerio.CheerioAPI)
    expect(() => sanitizeHtml('<p>x</p>')).toThrow('the page could not be read')
  })

  it('throws for a page past the node limit, not an empty page', () => {
    expect(() => sanitizeHtml(pagePastNodeLimit())).toThrow(
      'The page builds more than one page may hold.'
    )
  })

  it('reads addresses up to their text ceiling, and throws past it', () => {
    const MB = 1024 * 1024
    const holding = (chars: number) => pageOfLinks(1, 'x'.repeat(chars))
    vi.mocked(cheerio.load).mockReturnValueOnce(holding(20 * MB))
    expect(sanitizeHtml('').attrs.href[0]).toHaveLength(20 * MB)
    vi.mocked(cheerio.load).mockReturnValueOnce(holding(20 * MB + 1))
    expect(() => sanitizeHtml('')).toThrow('The page builds more than one page may hold.')
  })

  it('stops at the address that passes the ceiling, and decodes none after it', () => {
    const page = pageOfLinks(6, `mailto:${'x'.repeat(7 * 1024 * 1024)}`)
    vi.mocked(cheerio.load).mockReturnValueOnce(page)
    const decode = vi.spyOn(globalThis, 'decodeURIComponent')
    expect(() => sanitizeHtml('')).toThrow('The page builds more than one page may hold.')
    expect(decode).toHaveBeenCalledTimes(3)
    decode.mockRestore()
  })

  // (m) markup parse5 7 threw on
  it('reads a page with an SVG select in a table cell', () => {
    expect(
      sanitizeHtml(`<a href="https://ledger.example.org/a">Ledger</a>${SVG_SELECT_IN_TABLE}`)
    ).toEqual({
      text: 'Ledger x',
      attrs: { href: ['https://ledger.example.org/a'], src: [], action: [], mailto: [] }
    })
  })

  // (n) nesting deep enough to overflow the stack in domutils 3
  it('reads the text of 4,000 nested elements', () => {
    expect(sanitizeHtml(`${'<div>'.repeat(4000)}wren@desk.example.net`).text).toBe(
      'wren@desk.example.net'
    )
  })

  // (o) #2633: collecting the comments copied the whole list of nodes for each element
  it('copies nodes in proportion to the page, not to its square', () => {
    const copied = (paragraphs: number): number =>
      elementsCopiedByConcat(() => {
        const { text } = sanitizeHtml('<p>word</p>'.repeat(paragraphs))
        expect(text).toHaveLength(5 * paragraphs - 1)
      })
    expect(copied(4000)).toBeLessThanOrEqual(2 * copied(2000))
  })

  // (p) the answers the step that removed comments gave, before it was dropped
  const noAttrs = { href: [], src: [], action: [], mailto: [] }
  it.each([
    ['between two words', 'a<!--x-->b', 'ab', noAttrs],
    ['before <html>', '<!--early@bad.example--><html><body><p>hi</p></body></html>', 'hi', noAttrs],
    [
      'in <head>',
      '<html><head><!--head@bad.example--><title>T</title></head><body>hi</body></html>',
      'hi',
      noAttrs
    ],
    [
      'in a nested element',
      '<div><p>one <b>two<!--deep@bad.example--> three</b></p></div>',
      'one two three',
      noAttrs
    ],
    ['after </html>', '<html><body><p>hi</p></body></html><!--late@bad.example-->', 'hi', noAttrs],
    [
      'in a page of frames, which has no body',
      '<html><!--f@bad.example--><frameset><!--g@bad.example--><frame src="https://ledger.example.org/f"></frameset></html>',
      '',
      { ...noAttrs, src: ['https://ledger.example.org/f'] }
    ],
    [
      'that is conditional and holds a link and an email',
      '<p>hi</p><!--[if IE]><a href="https://bad.example/ie">ie@bad.example</a><![endif]--><a href="https://ledger.example.org/a">Ledger</a>',
      'hi Ledger',
      { ...noAttrs, href: ['https://ledger.example.org/a'] }
    ],
    ['alone on the page', '<!--only@bad.example-->', '', noAttrs]
  ])('leaves out a comment %s', (_, html, text, attrs) => {
    expect(sanitizeHtml(html)).toEqual({ text, attrs })
  })

  // (q) values that a page shows apart were joined into one that is not on it
  it.each([
    ['<table><tr><th>1.2.3.4</th><td>5</td><td>6</td></tr><tr><td>7</td></tr></table>', 4],
    ['<p>1.2.3.4</p><p>5</p>', 2],
    ['1.2.3.4<br>5', 2],
    ['1.2.3.4<hr>5', 2],
    ['1.2.3.4<div>5</div>6', 3],
    ['<ul><li>1.2.3.4</li><li>5</li></ul>', 2],
    ['<dl><dt>1.2.3.4</dt><dd>5</dd></dl>', 2],
    ['<h2>1.2.3.4</h2><h3>5</h3>', 2],
    ['<select><option>1.2.3.4</option><option>5</option></select>', 2],
    ['1.2.3.4<button>5</button>6', 3],
    ['1.2.3.4<textarea>5</textarea>6', 3],
    ['1.2.3.4<input>5', 2],
    ['<details><summary>1.2.3.4</summary>5</details>', 2]
  ])('keeps apart the text the page shows apart in %s', (html, pieces) => {
    const { text } = sanitizeHtml(html)
    expect(text.split(' ')).toHaveLength(pieces)
    expect(text.split(' ')[0]).toBe('1.2.3.4')
  })

  // One element to a case, so a name dropped from the list fails its own.
  it.each(
    [
      'address article aside blockquote center dd details dialog dir div dl dt fieldset figcaption',
      'figure footer form h1 h2 h3 h4 h5 h6 header hgroup legend li listing main menu nav ol p pre',
      'search section summary ul xmp',
      'button marquee meter optgroup option progress select textarea'
    ].flatMap((names) => names.split(' '))
  )('puts a space on each side of <%s>', (name) => {
    expect(sanitizeHtml(`1.2.3.4<${name}>5</${name}>6`).text).toBe('1.2.3.4 5 6')
  })

  // An element that holds the rest of the page, a table, and what only a table may hold
  it.each([
    ['plaintext', '1.2.3.4<plaintext>5'],
    ['table', '1.2.3.4<table></table>5'],
    ['caption', '<table><caption>1.2.3.4</caption><caption>5</caption></table>'],
    ['td', '<table><tr><td>1.2.3.4</td><td>5</td></tr></table>'],
    ['th', '<table><tr><th>1.2.3.4</th><th>5</th></tr></table>'],
    ['a row', '<table><tr><td>1.2.3.4</td></tr><tr><td>5</td></tr></table>'],
    [
      'a row group',
      '<table><thead><tr><td>1.2.3.4</td></tr></thead><tbody><tr><td>5</td></tr></tbody></table>'
    ]
  ])('puts one space between two values parted by %s', (_, html) => {
    expect(sanitizeHtml(html).text).toBe('1.2.3.4 5')
  })

  it.each([
    ['185.220.<b>101.5</b>', '185.220.101.5'],
    ['<a>wren</a><span>@desk</span>.exam<wbr>ple.net', 'wren@desk.example.net'],
    ['<p>one <i>t</i>wo</p>', 'one two'],
    ['185.220.<input type="HIDDEN" value="x">101.5', '185.220.101.5']
  ])('keeps whole the text that the page shows whole in %s', (html, text) => {
    expect(sanitizeHtml(html).text).toBe(text)
  })
})
