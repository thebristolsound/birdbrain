export interface UnreadableLine {
  /** Its place in the pasted text, from 1, blank lines included. */
  line: number
  text: string
}

export interface PastedUrls {
  /** Each address once, in the order pasted. */
  urls: string[]
  repeats: number
  unreadable: UnreadableLine[]
}

// What the queue also checks first of an address (`validateUrl` in main's recapture.ts).
function isWebAddress(text: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(text).protocol)
  } catch {
    return false
  }
}

// One entry per line. Splitting on any whitespace turned one malformed line into several
// unreadable ones, none of which matched what the operator pasted.
export function parsePastedUrls(value: string): PastedUrls {
  const urls = new Set<string>()
  const unreadable: UnreadableLine[] = []
  let repeats = 0
  for (const [index, raw] of value.split(/\r?\n/).entries()) {
    const text = raw.trim()
    if (!text) continue
    if (!isWebAddress(text)) unreadable.push({ line: index + 1, text })
    else if (urls.has(text)) repeats += 1
    else urls.add(text)
  }
  return { urls: [...urls], repeats, unreadable }
}

// How many line numbers are named, so that a long paste of prose does not push the buttons away.
const LINES_NAMED = 10

/** What the paste will not send, or null when it sends every line. */
export function pasteProblems({ repeats, unreadable }: PastedUrls): string | null {
  const parts: string[] = []
  if (repeats > 0) parts.push(`${repeats} ${repeats === 1 ? 'repeat' : 'repeats'} will be dropped`)
  if (unreadable.length === 1) parts.push(`1 line is not an address: line ${unreadable[0].line}`)
  if (unreadable.length > 1) {
    const named = unreadable.slice(0, LINES_NAMED).map(({ line }) => line)
    const rest = unreadable.length - named.length
    parts.push(
      `${unreadable.length} lines are not addresses: lines ${named.join(', ')}` +
        (rest > 0 ? ` and ${rest} more` : '')
    )
  }
  return parts.length > 0 ? parts.join(' · ') : null
}
