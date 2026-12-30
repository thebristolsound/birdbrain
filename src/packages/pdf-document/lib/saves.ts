// Finds where each saved version of a PDF ends (#1191). A program that saves a PDF without
// rewriting it adds the changed objects to the end, then a cross-reference section that names the
// one before it (`/Prev`), then an end mark: `startxref`, where that section starts, `%%EOF`. So
// the file still holds each earlier version whole, from its first byte to its own end mark.
//
// The versions are found by following those links back from the last end mark, never by counting
// end marks: a PDF packed inside this one has its own, and one arranged for fast web viewing has
// two sections and was saved once.

const SPACE = /[\0\t\n\f\r ]*/y
const COMMENT = /%[^\r\n]*/y
const TOKEN = /<<|>>|<[^>]*>|\/[^\0\t\n\f\r ()<>[\]{}/%]*|[^\0\t\n\f\r ()<>[\]{}/%]+|[^]/y
const PARENTHESIS = /\\[^]|[()]/g
const END_MARK = /startxref[\0\t\n\f\r ]+(\d+)[\0\t\n\f\r ]+%%EOF(?:\r\n|\r|\n)?/y
// What a save adds: the header of an object, or a table where it adds none. Only at the start of a
// line, since a comment, or other bytes after the end of a sound file, can have one within a line.
const LATER_SAVE =
  /(?:^|[\r\n])[\0\t\f ]*(?:\d+[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+obj|xref[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+\d+)\b/
// As much of that as a file that ends within it has, down to its first character.
const LATER_SAVE_CUT =
  /(?:^|[\r\n])[\0\t\f ]*(?:\d+(?:[\0\t\n\f\r ]+(?:\d+(?:[\0\t\n\f\r ]+(?:ob?)?)?)?)?|x(?:re?)?|xref(?:[\0\t\n\f\r ]+(?:\d+[\0\t\n\f\r ]*)?)?)$/

/** The position after what `pattern` matches at `at`, which is `at` for no match. */
function after(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at
  return pattern.test(text) ? pattern.lastIndex : at
}

function skipSpace(text: string, at: number): number {
  for (;;) {
    const next = after(COMMENT, text, after(SPACE, text, at))
    if (next === at) return at
    at = next
  }
}

interface Token {
  text: string
  end: number
}

/** The next token, with a string of any length as `(`. Null at the end of the file. */
function nextToken(text: string, at: number): Token | null {
  const start = skipSpace(text, at)
  const end = after(TOKEN, text, start)
  if (end === start) return null
  const token = text.slice(start, end)
  if (token !== '(') return { text: token, end }
  let depth = 1
  PARENTHESIS.lastIndex = end
  for (;;) {
    const found = PARENTHESIS.exec(text)
    if (!found) return null
    if (found[0] === '(') depth += 1
    if (found[0] === ')') depth -= 1
    if (depth === 0) return { text: token, end: PARENTHESIS.lastIndex }
  }
}

interface Dictionary {
  /** The first token of each entry's value: of a reference such as `9 0 R`, the object's number. */
  entries: Map<string, string>
  end: number
}

function readDictionary(text: string, at: number): Dictionary | null {
  let token = nextToken(text, at)
  if (token?.text !== '<<') return null
  const entries = new Map<string, string>()
  let depth = 1
  let named: string | null = null
  while (depth > 0) {
    token = nextToken(text, token.end)
    if (!token) return null
    const { text: value } = token
    if (value === '>>' || value === ']') depth -= 1
    else if (depth === 1) {
      if (named !== null) {
        entries.set(named, value)
        named = null
      } else if (value.startsWith('/')) {
        named = value.replace(/#([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      }
    }
    if (value === '<<' || value === '[') depth += 1
  }
  return { entries, end: token.end }
}

/** One cross-reference section, and the end mark right after it. */
interface Section {
  /** Where links and end marks say it starts, which is not counted from bytes before the header. */
  at: number
  /** Where it starts in the file. */
  start: number
  /** Where the section before it starts, as the file says. Null when it names none. */
  previous: string | null
  root: string | undefined
  /** Whether it is a table that lists no object. */
  empty: boolean
  /** Null when no end mark follows. */
  mark: { names: number; end: number } | null
}

function readSection(text: string, header: number, at: number): Section | null {
  const start = skipSpace(text, header + at)
  let dictionary: Dictionary | null
  let end: number
  let empty = false
  if (text.startsWith('xref', start)) {
    const trailer = text.indexOf('trailer', start)
    if (trailer < 0) return null
    dictionary = readDictionary(text, trailer + 'trailer'.length)
    if (!dictionary) return null
    end = dictionary.end
    empty = !/[nf]/.test(text.slice(start + 'xref'.length, trailer))
  } else {
    let token: Token | null = { text: '', end: start }
    for (const expected of [/^\d+$/, /^\d+$/, /^obj$/]) {
      token = nextToken(text, token.end)
      if (!token || !expected.test(token.text)) return null
    }
    dictionary = readDictionary(text, token.end)
    const stream = dictionary && nextToken(text, dictionary.end)
    if (!dictionary || stream?.text !== 'stream') return null
    // Past the data first, which can hold any bytes.
    const length = Number(dictionary.entries.get('/Length'))
    const close = text.indexOf('endstream', stream.end + (Number.isInteger(length) ? length : 0))
    const object = close < 0 ? null : nextToken(text, close + 'endstream'.length)
    if (object?.text !== 'endobj') return null
    end = object.end
  }
  END_MARK.lastIndex = skipSpace(text, end)
  const mark = END_MARK.exec(text)
  const { entries } = dictionary
  return {
    at,
    start,
    previous: entries.get('/Prev') ?? null,
    root: entries.get('/Root'),
    empty,
    mark: mark && { names: Number(mark[1]), end: END_MARK.lastIndex }
  }
}

export interface SavedVersions {
  /** Where each earlier version ends, the latest first. */
  ends: number[]
  record: 'whole' | 'broken' | 'limit'
}

/** The sections from the latest back, up to the limit, and how far that led. */
function followSections(
  text: string,
  maxSaves: number
): { sections: Section[]; record: SavedVersions['record'] } {
  const sections: Section[] = []
  const last = text.lastIndexOf('startxref')
  // The reader opens a file with other bytes before the header, and counts from the header.
  const header = Math.max(0, text.slice(0, 1024).indexOf('%PDF-'))
  const seen = new Set<number>()
  let next = last < 0 ? undefined : nextToken(text, last + 'startxref'.length)?.text
  for (;;) {
    const at = /^\d+$/.test(next ?? '') ? Number(next) : -1
    const section = at < 0 || seen.has(at) ? null : readSection(text, header, at)
    if (!section) return { sections, record: 'broken' }
    seen.add(at)
    sections.push(section)
    if (section.previous === null) return { sections, record: 'whole' }
    if (sections.length === maxSaves) return { sections, record: 'limit' }
    next = section.previous
  }
}

const hasLaterSave = (rest: string): boolean => LATER_SAVE.test(rest) || LATER_SAVE_CUT.test(rest)

/** Finds the earlier versions a PDF holds, given its bytes as Latin-1 text. */
export function findSaves(text: string, maxSaves: number): SavedVersions {
  const { sections, record: followed } = followSections(text, maxSaves)
  let record = followed
  const ends: number[] = []
  let newer: Section | null = null
  for (let index = 0; index < sections.length; index += 1) {
    const section = sections[index]
    let { mark } = section
    const before = sections.at(index + 1)
    // Arranged for fast web viewing: the first page's section is at the start of the file, and the
    // end mark that names it follows the other section, at the end. The one right after it counts
    // for nothing, also where a program has it name the section too. Where the section named comes
    // after the other, that end mark is of an ordinary older save, and it is wrong.
    if (before?.mark?.names === section.at && section.start < before.start) {
      mark = before.mark
      index += 1
    }
    if (newer) {
      if (mark?.names !== section.at || mark.end > newer.start) {
        return { ends, record: record === 'limit' ? 'limit' : 'broken' }
      }
      // Word ends its export with a section that lists nothing. One that lists nothing itself can
      // still name a stream that does (`/XRefStm`), which is then among the bytes before it.
      const added = text.slice(mark.end, newer.start).trim() !== '' || !newer.empty
      if (added || newer.root !== section.root) ends.push(mark.end)
    } else if (
      record === 'whole' &&
      (mark?.names !== section.at || hasLaterSave(text.slice(mark.end)))
    ) {
      // A file cut short in a save lost that save's end mark. The end mark left last is then this
      // section's own, or that of the save before the cut, with a part of the later save after it.
      record = 'broken'
    }
    newer = section
  }
  return { ends, record }
}
