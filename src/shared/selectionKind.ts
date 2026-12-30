/**
 * Classify a selected passage into the kind of thing an investigator is most
 * likely to want watched, and derive the value a Selector or Tag should carry.
 *
 * Ported from the standalone design mock's `selKindOf` (2026-08-21 handoff,
 * template 15820-15832) so the app matches the pixels it was designed against.
 * It lives in `@shared` rather than under `components/notes/` because the
 * extension's own selection bar needs the same answers, and the extension
 * resolves `@shared` as a runtime value — a copy of the regexes in two places
 * is two classifiers that drift.
 *
 * One deliberate divergence from the mock: the mock annotates a Bitcoin
 * address with "Checksum valid - also watched on the chain feed." Neither
 * clause is true here — the test below is a shape regex, not a base58check
 * verification, and there is no chain feed — so the note is dropped rather
 * than shipped as a claim the app cannot back.
 */

export const SELECTION_KINDS = [
  'text',
  'domain',
  'email',
  'btc address',
  'ipv4',
  'hash',
  'handle',
  'filename'
] as const

export type SelectionKind = (typeof SELECTION_KINDS)[number]

export interface ClassifiedSelection {
  /** What a Selector should match on — the raw text, or a narrowed form of it. */
  value: string
  kind: SelectionKind
  /** Operator-facing explanation of a non-obvious transform. Empty when there is none. */
  note: string
}

/**
 * Below the minimum a selection is a stray double-click, above the maximum it
 * is a paragraph rather than an identifier. Exported so the extension bar
 * (#393) raises on exactly the same passages this one does.
 */
export const SELECTION_MIN_LENGTH = 3
export const SELECTION_MAX_LENGTH = 160

/** Cap on a derived tag name, so a selected sentence cannot become the tag list. */
const TAG_NAME_MAX_LENGTH = 22

/**
 * Whitespace collapsing happens here as well as at the selection site: a
 * caller that hands over raw `Selection.toString()` gets the same answer as
 * one that pre-normalised it, which is what makes this safe to share.
 */
export function normalizeSelection(raw: string): string {
  return (raw || '').replace(/\s+/g, ' ').trim()
}

/**
 * Cap on a Quote's body (#1003). `SELECTION_MAX_LENGTH` measures the collapsed
 * passage, so the raw one it came from is otherwise unbounded: every run of
 * whitespace counts once there and in full here.
 */
export const SELECTION_QUOTE_MAX_LENGTH = 1000

/**
 * A Quote's body: the selection trimmed and otherwise as the page laid it out,
 * so an address or code block keeps its lines (#1003). Over the cap it falls
 * back to the collapsed passage, never a truncated one.
 */
export function selectionQuoteText(raw: string): string {
  const trimmed = (raw || '').trim()
  return trimmed.length <= SELECTION_QUOTE_MAX_LENGTH ? trimmed : normalizeSelection(trimmed)
}

/**
 * Whether `quoteText` is a well-formed Quote body for the passage `text`: what
 * `selectionQuoteText` returns for it, so trimmed, within the cap, and the same
 * passage once whitespace is collapsed. An empty pair is not a match.
 */
export function isQuoteTextOf(quoteText: string, text: string): boolean {
  const passage = normalizeSelection(text)
  return (
    passage !== '' &&
    quoteText === quoteText.trim() &&
    quoteText.length <= SELECTION_QUOTE_MAX_LENGTH &&
    normalizeSelection(quoteText) === passage
  )
}

/** Whether a passage is worth offering an action bar for at all. */
export function isActionableSelection(raw: string): boolean {
  const text = normalizeSelection(raw)
  if (text.length < SELECTION_MIN_LENGTH || text.length > SELECTION_MAX_LENGTH) return false
  // Checked on the derived value rather than per input shape: an empty
  // pattern is a substring of every capture's text, so a Selector made from
  // it would match the whole case (#877).
  return classifySelection(text).value.trim() !== ''
}

export function classifySelection(raw: string): ClassifiedSelection {
  // Trailing sentence punctuation is part of the prose, never part of the
  // identifier — a domain selected mid-sentence would otherwise be watched
  // with a full stop on the end and match nothing.
  const text = normalizeSelection(raw).replace(/[.,;:]+$/, '')

  if (/^https?:\/\/\S+$/i.test(text)) {
    // Cut at the first of `/`, `?` or `#` rather than `/` alone: a URL with a
    // query and no path carries the query into the value otherwise, and a
    // tracking parameter is the one URL rather than the host. Userinfo is a
    // credential, so it goes too. The port stays — `host:8443` is a
    // different service, not the same host. A fully qualified name's trailing
    // dot goes, because page text names the host without it. A port with no
    // host before it derives nothing: `:` alone is in nearly every capture.
    const authority = text.replace(/^https?:\/\//i, '').split(/[/?#]/)[0]
    const host = authority.slice(authority.lastIndexOf('@') + 1).replace(/\.+(:\d*)?$/, '$1')
    return {
      value: /^:\d*$/.test(host) ? '' : host,
      kind: 'domain',
      // A Selector is a case-insensitive substring test over a capture's
      // extracted text (selectorMatch.selectorMatchOutcome), never over its URL,
      // so this cannot promise to match every URL on the host.
      note: 'Path stripped — watches for this host anywhere in a page.'
    }
  }
  if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(text)) return { value: text, kind: 'email', note: '' }
  if (/^(bc1[a-z0-9]{20,}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/.test(text)) {
    return { value: text, kind: 'btc address', note: '' }
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return { value: text, kind: 'ipv4', note: '' }
  if (/^[a-f0-9]{32,64}$/i.test(text)) return { value: text, kind: 'hash', note: '' }
  if (/^@[\w.]{2,}$/.test(text)) return { value: text, kind: 'handle', note: '' }
  if (/^[\w.-]+\.(zip|rar|7z|php|js|html?|png|jpe?g|exe|txt|json)$/i.test(text)) {
    return { value: text, kind: 'filename', note: '' }
  }
  if (/^[\w-]+(\.[\w-]+)+$/.test(text)) return { value: text, kind: 'domain', note: '' }

  return { value: text, kind: 'text', note: '' }
}

/**
 * The tag name a selection becomes (mock `selAsTag`). Slugified because a tag
 * is a label the operator will filter and type by, not a quotation; a
 * selection that slugifies to nothing falls back to `tagged` rather than
 * creating a nameless tag — `tags.name` is NOT NULL.
 *
 * Letters and digits of every alphabet are kept, or every name outside a-z
 * would land on the one `tagged` Tag. Characters that draw nothing (variation
 * selectors, soft hyphens, direction marks) go first, so none can split a name
 * or make a second Tag for it. A combining mark counts only after a letter or
 * digit. Lookalike letters of two alphabets stay two names.
 */
export function selectionToTagName(raw: string): string {
  const { value } = classifySelection(raw)
  const words = value
    .replace(/\p{Default_Ignorable_Code_Point}+/gu, '')
    .toLowerCase()
    // The lower case of a Turkish İ is an i with a second dot over its own.
    .replace(/i\u0307/g, 'i')
    .normalize('NFC')
    .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu)
  // Spread by code point, so the cut cannot leave half of a character.
  const slug = [...(words ?? []).join('-')]
    .slice(0, TAG_NAME_MAX_LENGTH)
    .join('')
    // A slice can land on the hyphen the slug was joined with.
    .replace(/-$/, '')
  return slug || 'tagged'
}
