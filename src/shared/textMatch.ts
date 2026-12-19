// Plain-text matching, whatever the case, shared by the Pins tab's filter (#2541) and the pin note
// search (#2548), so a text found by one is found by the other and marked the same way.

const pattern = (q: string, flags: string) =>
  new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)

// Whether `text` holds the query. An empty query matches every text.
export function textMatcher(query: string): (text: string) => boolean {
  const q = query.trim()
  if (q === '') return () => true
  const matches = pattern(q, 'i')
  return (text) => matches.test(text)
}

// A text split around each match of the query, for a screen to mark the matches. The match runs on
// the text as written: a lower-cased copy can differ in length (İ becomes two characters), and its
// positions would then cut the text in the wrong places.
export function matchParts(text: string, query: string): Array<{ text: string; match: boolean }> {
  const q = query.trim()
  if (q === '') return [{ text, match: false }]
  const parts: Array<{ text: string; match: boolean }> = []
  let at = 0
  for (const found of text.matchAll(pattern(q, 'gi'))) {
    if (found.index > at) parts.push({ text: text.slice(at, found.index), match: false })
    parts.push({ text: found[0], match: true })
    at = found.index + found[0].length
  }
  if (at < text.length) parts.push({ text: text.slice(at), match: false })
  return parts
}
