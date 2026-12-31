// Where the string that opens at `start` ends: the index of its closing quote. Read a character
// at a time, because a regular expression can run out of stack on one very long string.
function closingQuote(json: string, start: number): number {
  let at = start + 1
  while (json[at] !== '"') at += json[at] === '\\' ? 2 : 1
  return at
}

/**
 * The first of `paths` that a JSON object states more than once, or null. A path is the name of a
 * member, or the names of an object member and of a member inside it, joined by a dot. `JSON.parse`
 * keeps the last of several members with one name and says nothing. `json` has to be valid JSON.
 */
export function repeatedMember(json: string, paths: ReadonlySet<string>): string | null {
  const seen = new Set<string>()
  // What is open around the current place: the name of each object member, or null for a list.
  const open: (string | null)[] = []
  let text = [0, 0]
  for (let at = 0; at < json.length; at += 1) {
    const char = json[at]
    if (char === '"') {
      const end = closingQuote(json, at)
      text = [at, end + 1]
      at = end
    } else if (char === '{') open.push('')
    else if (char === '[') open.push(null)
    else if (char === '}' || char === ']') open.pop()
    // Only a name comes before a colon. One with a dot in it would read as two.
    else if (char === ':' && open.length <= 2) {
      const name = String(JSON.parse(json.slice(text[0], text[1])))
      open[open.length - 1] = name.includes('.') ? null : name
      if (open.includes(null)) continue
      const path = open.join('.')
      if (seen.has(path)) return path
      if (paths.has(path)) seen.add(path)
    }
  }
  return null
}
