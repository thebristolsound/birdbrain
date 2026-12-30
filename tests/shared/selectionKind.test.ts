import { describe, it, expect } from 'vitest'
import {
  classifySelection,
  isActionableSelection,
  isQuoteTextOf,
  normalizeSelection,
  selectionQuoteText,
  selectionToTagName,
  SELECTION_KINDS,
  SELECTION_MAX_LENGTH,
  SELECTION_MIN_LENGTH,
  SELECTION_QUOTE_MAX_LENGTH
} from '@shared/selectionKind'

/**
 * Known answers for the classifier, one row per branch of the mock's
 * `selKindOf` (2026-08-21 handoff, template 15820-15832) plus the ordering
 * cases where two branches could both fire.
 *
 * These are frozen expectations, not illustrations: the kind chip and the
 * derived pattern are what the operator confirms before a Selector enters the
 * case, so a regex edited without meaning to would change what gets watched.
 */
const KNOWN_ANSWERS: Array<{
  input: string
  value: string
  kind: (typeof SELECTION_KINDS)[number]
  note: string
}> = [
  {
    input: 'https://cracked-forum.example.net/threads/88213',
    value: 'cracked-forum.example.net',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  {
    input: 'HTTP://Meridian-Trust-Secure.com/login?a=1',
    value: 'Meridian-Trust-Secure.com',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  // A tracking parameter with no path in front of it is what a plain split
  // on '/' let through: the value kept the query and the note became false
  // about it.
  {
    input: 'https://meridian-trust-secure.com?utm_source=mail',
    value: 'meridian-trust-secure.com',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  {
    input: 'https://meridian-trust-secure.com#refund',
    value: 'meridian-trust-secure.com',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  {
    input: 'https://operator:hunter2@meridian-trust-secure.com/inbox',
    value: 'meridian-trust-secure.com',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  {
    input: 'https://meridian-trust-secure.com:8443/inbox',
    value: 'meridian-trust-secure.com:8443',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  // A fully qualified name's trailing dot is not in the page text a Selector
  // is tested against, so keeping it would match almost nothing (#879).
  {
    input: 'https://example.com./x',
    value: 'example.com',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  {
    input: 'https://example.com.:8443/x',
    value: 'example.com:8443',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  // With the dot gone these would leave a bare port or colon, and ':' is a
  // substring of nearly every capture's text.
  {
    input: 'https://.:/x',
    value: '',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  {
    input: 'https://..:/x',
    value: '',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  {
    input: 'https://.:8443/x',
    value: '',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  {
    input: 'https://:8443/x',
    value: '',
    kind: 'domain',
    note: 'Path stripped — watches for this host anywhere in a page.'
  },
  {
    input: 'accounts@meridian-trust.com',
    value: 'accounts@meridian-trust.com',
    kind: 'email',
    note: ''
  },
  {
    input: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
    value: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq',
    kind: 'btc address',
    note: ''
  },
  {
    input: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
    value: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
    kind: 'btc address',
    note: ''
  },
  { input: '192.168.0.14', value: '192.168.0.14', kind: 'ipv4', note: '' },
  {
    input: 'd41d8cd98f00b204e9800998ecf8427e',
    value: 'd41d8cd98f00b204e9800998ecf8427e',
    kind: 'hash',
    note: ''
  },
  { input: '@nightowl.7', value: '@nightowl.7', kind: 'handle', note: '' },
  { input: 'payload_final.zip', value: 'payload_final.zip', kind: 'filename', note: '' },
  { input: 'meridian-trust.com', value: 'meridian-trust.com', kind: 'domain', note: '' },
  { input: 'wire transfer', value: 'wire transfer', kind: 'text', note: '' },
  {
    input: 'the funds were moved before anyone at the branch noticed anything',
    value: 'the funds were moved before anyone at the branch noticed anything',
    kind: 'text',
    note: ''
  }
]

describe('classifySelection', () => {
  it.each(KNOWN_ANSWERS)('classifies $input as $kind', ({ input, value, kind, note }) => {
    expect(classifySelection(input)).toEqual({ value, kind, note })
  })

  it('strips trailing sentence punctuation before classifying', () => {
    // Selected mid-sentence, a domain would otherwise be watched with a full
    // stop on the end and match nothing.
    expect(classifySelection('meridian-trust.com.')).toEqual({
      value: 'meridian-trust.com',
      kind: 'domain',
      note: ''
    })
    expect(classifySelection('192.168.0.14,')).toMatchObject({ kind: 'ipv4' })
  })

  it('collapses internal whitespace, so a wrapped selection reads as one line', () => {
    expect(classifySelection('  wire\n   transfer  ')).toEqual({
      value: 'wire transfer',
      kind: 'text',
      note: ''
    })
    expect(normalizeSelection('a\t\tb\n c ')).toBe('a b c')
  })

  it('never annotates a Bitcoin address with a checksum claim', () => {
    // The mock says "Checksum valid - also watched on the chain feed." The
    // test here is a shape regex and there is no chain feed, so shipping that
    // note would state two things the app cannot back.
    const { note } = classifySelection('1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa')
    expect(note).toBe('')
  })

  it('prefers the more specific kind where two branches could match', () => {
    // A filename is also a bare dotted token; the filename branch runs first.
    expect(classifySelection('index.html').kind).toBe('filename')
    // A 32-char hex string is also a bare word; the hash branch runs first.
    expect(classifySelection('d41d8cd98f00b204e9800998ecf8427e').kind).toBe('hash')
  })

  it('falls back to text for an empty selection rather than throwing', () => {
    expect(classifySelection('')).toEqual({ value: '', kind: 'text', note: '' })
  })
})

describe('isActionableSelection', () => {
  it('rejects a stray double-click and a whole paragraph', () => {
    expect(isActionableSelection('ab')).toBe(false)
    expect(isActionableSelection('abc')).toBe(true)
    expect(isActionableSelection('x'.repeat(SELECTION_MAX_LENGTH))).toBe(true)
    expect(isActionableSelection('x'.repeat(SELECTION_MAX_LENGTH + 1))).toBe(false)
  })

  it('measures the collapsed form, not the raw one', () => {
    // Three characters plus padding is actionable; padding alone is not.
    expect(isActionableSelection('   abc   ')).toBe(true)
    expect(isActionableSelection('     ')).toBe(false)
    expect(SELECTION_MIN_LENGTH).toBe(3)
  })

  // Each passes the length bounds but derives an empty value, and an empty
  // Selector is a substring of every capture's text (#877, #879).
  it.each([
    '...',
    'https://operator@',
    'https:///path',
    'https://?utm=1',
    'https://#frag',
    'https://@/x',
    'https://.:/x',
    'https://..:/x',
    'https://:8443/x'
  ])('rejects %s, whose derived value is empty', (input) => {
    expect(classifySelection(input).value).toBe('')
    expect(isActionableSelection(input)).toBe(false)
  })

  it('still offers a URL whose authority is non-empty', () => {
    expect(isActionableSelection('https://example.com/x')).toBe(true)
    expect(classifySelection('https://example.com/x')).toMatchObject({
      value: 'example.com',
      kind: 'domain'
    })
  })
})

describe('selectionToTagName', () => {
  it.each([
    ['Meridian Trust', 'meridian-trust'],
    // Slugified from the stripped host, truncated at 22, then the hyphen the
    // truncation landed on is dropped.
    ['https://cracked-forum.example.net/threads/88213', 'cracked-forum-example'],
    ['accounts@meridian-trust.com', 'accounts-meridian-trus'],
    ['@nightowl.7', 'nightowl-7'],
    ['   ', 'tagged'],
    ['!!! ???', 'tagged']
  ])('derives %s -> %s', (input, expected) => {
    expect(selectionToTagName(input)).toBe(expected)
  })

  // Letters outside a-z are letters: three people named in three alphabets
  // must not share the fallback Tag.
  it.each([
    ['Иванов', 'иванов'],
    ['محمد', 'محمد'],
    ['王小明', '王小明'],
    ['राम शर्मा', 'राम-शर्मा'],
    ['Müller', 'müller'],
    ['São Paulo', 'são-paulo'],
    ['José Pérez', 'josé-pérez']
  ])('keeps the letters of %s', (input, expected) => {
    expect(selectionToTagName(input)).toBe(expected)
  })

  it('gives one name for an accent typed as one character or as two', () => {
    expect(selectionToTagName('Mu\u0308ller')).toBe('m\u00fcller')
    expect(selectionToTagName('Mu\u0308ller')).toBe(selectionToTagName('M\u00fcller'))
  })

  // Lowercasing the Turkish capital leaves a combining dot over the i, which
  // draws the same as a plain i.
  it.each([
    ['one character', '\u0130brahim'],
    ['a letter and a dot', 'I\u0307brahim']
  ])('gives a plain i for a dotted capital typed as %s', (_label, input) => {
    expect(selectionToTagName(input)).toBe('ibrahim')
  })

  it.each([
    ['a heart emoji', '\u2764\ufe0f\u2764\ufe0f\u2764\ufe0f'],
    ['a joined emoji', '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}'],
    ['blank Hangul fillers', '\u3164\u3164\u3164'],
    ['an accent on no letter', '- \u0301 -']
  ])('falls back when %s leaves no visible letter or digit', (_label, input) => {
    expect(selectionToTagName(input)).toBe('tagged')
  })

  it('leaves no invisible character in a name', () => {
    expect(selectionToTagName('\u2764\ufe0f Müller \u2764\ufe0f Bank')).toBe('müller-bank')
    // A soft hyphen a page put there for line breaking, and an Arabic
    // direction mark, both of which a copied name can carry.
    expect(selectionToTagName('Mül\u00adler')).toBe('müller')
    expect(selectionToTagName('\u200fمح\u200fمد')).toBe('محمد')
  })

  it('cuts a long name between characters in any alphabet', () => {
    expect(selectionToTagName('Александр Константинович')).toBe('александр-константинов')
    // The 22nd place holds the joining hyphen.
    expect(selectionToTagName('абвгдежзийклмнопрстуф хц')).toBe('абвгдежзийклмнопрстуф')
    // Each of these letters is two UTF-16 units; a cut by units would keep 11.
    const cut = selectionToTagName('\u{20bb7}'.repeat(30))
    expect(cut).toBe('\u{20bb7}'.repeat(22))
  })

  it('never ends on the hyphen a truncation landed in', () => {
    const name = selectionToTagName('alpha bravo charlie delta echo')
    expect(name.endsWith('-')).toBe(false)
    expect(name.length).toBeLessThanOrEqual(22)
  })

  it('never returns the empty string, because tags.name is NOT NULL', () => {
    for (const input of ['', '---', '。。。']) {
      expect(selectionToTagName(input)).not.toBe('')
    }
  })
})

// A Quote keeps the passage's line breaks (#1003).
describe('selectionQuoteText', () => {
  const ADDRESS = '  Acme Holdings Ltd\n12 Harbour Road\n\nBristol BS1 4AA \n'

  it('trims the raw selection and keeps its line structure', () => {
    expect(selectionQuoteText(ADDRESS)).toBe(
      'Acme Holdings Ltd\n12 Harbour Road\n\nBristol BS1 4AA'
    )
  })

  it('keeps indentation inside the passage untouched', () => {
    expect(selectionQuoteText('if (x) {\n  run()\n}')).toBe('if (x) {\n  run()\n}')
  })

  it('accepts a passage exactly at the cap', () => {
    const atCap = `a${'\n'.repeat(SELECTION_QUOTE_MAX_LENGTH - 2)}b`
    expect(selectionQuoteText(atCap)).toBe(atCap)
  })

  it('falls back to the collapsed passage over the cap, never a truncated one', () => {
    const overCap = `a${'\n'.repeat(SELECTION_QUOTE_MAX_LENGTH - 1)}b`
    expect(selectionQuoteText(overCap)).toBe('a b')
  })

  it('caps at 1000 characters, above the actionable maximum of the collapsed form', () => {
    expect(SELECTION_QUOTE_MAX_LENGTH).toBe(1000)
    expect(SELECTION_QUOTE_MAX_LENGTH).toBeGreaterThan(SELECTION_MAX_LENGTH)
  })

  it('reads an empty selection as empty', () => {
    expect(selectionQuoteText('')).toBe('')
    expect(selectionQuoteText('  \n ')).toBe('')
  })
})

describe('isQuoteTextOf', () => {
  it('accepts the quote text of the passage the bar was raised for', () => {
    const raw = 'Acme Holdings Ltd\n12 Harbour Road'
    expect(isQuoteTextOf(selectionQuoteText(raw), normalizeSelection(raw))).toBe(true)
  })

  it('rejects text that is a different passage once collapsed', () => {
    expect(
      isQuoteTextOf('Acme Holdings Ltd\nSomewhere else', 'Acme Holdings Ltd 12 Harbour Road')
    ).toBe(false)
  })

  it('accepts quote text exactly at the cap', () => {
    const atCap = `a${'\n'.repeat(SELECTION_QUOTE_MAX_LENGTH - 2)}b`
    expect(atCap).toHaveLength(SELECTION_QUOTE_MAX_LENGTH)
    expect(isQuoteTextOf(atCap, 'a b')).toBe(true)
  })

  it('rejects quote text over the cap even when it collapses to the passage', () => {
    const overCap = `a${'\n'.repeat(SELECTION_QUOTE_MAX_LENGTH - 1)}b`
    expect(isQuoteTextOf(overCap, 'a b')).toBe(false)
  })

  it('rejects untrimmed quote text, which the content script never sends', () => {
    expect(isQuoteTextOf(' a\nb', 'a b')).toBe(false)
  })

  it('rejects an empty pair rather than reading two blanks as a match', () => {
    expect(isQuoteTextOf('', '')).toBe(false)
  })
})
