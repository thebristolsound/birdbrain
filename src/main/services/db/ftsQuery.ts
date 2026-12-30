// FTS5 reads an unquoted term as query syntax, so a search box entry such as
// `example.com` or `alice@example.org` is a syntax error rather than a search
// (#1590). The query is split the way FTS5's own lexer splits it, and only a
// word FTS5 rejects is rewritten, as an exact phrase: one holding a character
// outside FTS5's query alphabet, a hyphen inside a word, a colon that follows
// no column name (`localhost:3000`) or two plus signs together (`C++`). A word
// that starts or ends with one `+` is rewritten too, although FTS5 can read it:
// `kestrel +442071234567` would ask for the two side by side. Everything else
// passes through byte for byte, so plain words, quoted phrases, operators,
// column filters, NEAR groups and parentheses keep their meaning, and a
// malformed query such as `foo AND` still fails.

// FTS5 separates tokens on these four characters only.
const WHITESPACE = new Set([' ', '\t', '\n', '\r'])

// FTS5 reads each of these as a token of its own, ending the word before it.
const DELIMITERS = new Set(['(', ')', '{', '}', ','])

// FTS5's bareword characters: ASCII letters, digits, underscore, 0x1A and any
// non-ASCII character.
const BW = '[A-Za-z0-9_\\x1A\\u0080-\\uFFFF]'

// A word built only from bareword characters and the operator characters FTS5
// accepts inside a word run. Anything else in a word is an FTS5 syntax error.
const READABLE_WORD = new RegExp(`^(?:${BW}|[:*^+-])*$`)

// ASCII letters and digits and any non-ASCII character. The default tokenizer
// splits on every other ASCII character, so a phrase with none of these is
// empty.
const SEARCHABLE = /[A-Za-z0-9\u0080-\uFFFF]/

function isBoundary(ch: string): boolean {
  return WHITESPACE.has(ch) || DELIMITERS.has(ch) || ch === '"'
}

// Index of the quote closing the string opened at `start`, or -1 when the
// string runs to the end. A doubled quote inside a string is a literal quote.
function closingQuote(query: string, start: number): number {
  for (let i = start + 1; i < query.length; i++) {
    if (query[i] !== '"') continue
    if (query[i + 1] !== '"') return i
    i++
  }
  return -1
}

function phrase(text: string): string {
  return `"${text.replace(/"/g, '""')}"`
}

// Whether a word made only of bareword and operator characters is text to look
// up rather than query syntax. `body` is the word without its column filter.
// `joined` says that a `+` at one end of it touches a quoted string.
function isLiteral(body: string, columns: string, joined: boolean): boolean {
  // `acme-title:fraud` is `acme` with a column exclusion, and `acme*title:fraud`
  // is a prefix and a column filter. A phrase would drop both, so FTS5 gets the
  // word as written, even where it refuses it.
  if (new RegExp(`[-*](?:${columns}):`, 'i').test(body)) return false
  // With the filter off, a colon left in the word follows no column name FTS5
  // could use, and FTS5 refuses `++` anywhere.
  if (body.includes(':') || body.includes('++')) return true
  // `foo+bar` and `foo+"bar"` are phrases already. Quoting a `+` that touches a
  // string would turn that phrase into a search for both parts anywhere.
  return !joined && (body.startsWith('+') || body.endsWith('+'))
}

// FTS5 reads `-` only as the start of a column exclusion such as
// `-title:acme`. Between two bareword characters and not followed by a column
// name and `:`, it is a hyphenated word (`well-known`, `2026-10-11`), which
// FTS5 rejects. `before` and `after` are the characters around the word.
function prepareWord(word: string, columns: string, before: string, after: string): string {
  // Keep a leading column filter and a trailing prefix `*` as syntax, and
  // search the rest as a phrase: `title:example.com*` -> `title:"example.com"*`.
  const filter = new RegExp(`^(?:-?(?:${columns}))?:`, 'i').exec(word)?.[0] ?? ''
  const hyphenated = new RegExp(`${BW}-(?!(?:${columns}):)${BW}`, 'i')
  const joined = (before === '"' && word.startsWith('+')) || (after === '"' && word.endsWith('+'))
  if (
    READABLE_WORD.test(word) &&
    !hyphenated.test(word) &&
    !isLiteral(word.slice(filter.length), columns, joined)
  ) {
    return word
  }
  const star = word.endsWith('*') ? '*' : ''
  const body = word.slice(filter.length, word.length - star.length)
  // Left as written, so FTS5 still refuses them: a body starting with `-` or
  // `^`, where a phrase would drop the operator and match the excluded or
  // unanchored word (`acme -example.com`), and a body with nothing to search
  // for, which would be an empty phrase that `acme AND &` matches nowhere.
  if (/^[-^]/.test(body) || !SEARCHABLE.test(body)) return word
  return `${filter}${phrase(body)}${star}`
}

// `columns` names the FTS table's columns, so that a column filter in front of
// a punctuated word stays a filter.
export function toFtsMatchQuery(query: string, columns: readonly string[]): string {
  const names = columns.join('|')
  let out = ''
  // A rewritten word can end in a quote; another quote straight after it would
  // read as an escaped quote, so the two are separated by a space. A query
  // that needs no rewriting never has two such pieces next to each other.
  const append = (piece: string) => {
    out += out.endsWith('"') && piece.startsWith('"') ? ` ${piece}` : piece
  }
  let i = 0
  while (i < query.length) {
    const ch = query[i]
    if (WHITESPACE.has(ch) || DELIMITERS.has(ch)) {
      out += ch
      i++
    } else if (ch === '"') {
      const end = closingQuote(query, i)
      // An unclosed quote is an FTS5 error, so the rest becomes one phrase.
      if (end === -1) {
        append(phrase(query.slice(i)))
        break
      }
      append(query.slice(i, end + 1))
      i = end + 1
    } else {
      let end = i
      while (end < query.length && !isBoundary(query[end])) end++
      append(prepareWord(query.slice(i, end), names, query.charAt(i - 1), query.charAt(end)))
      i = end
    }
  }
  return out
}
