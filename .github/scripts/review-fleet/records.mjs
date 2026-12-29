// The one-line disclosure, or the two-line alert that predates it.
const undisclosed = (body) =>
  body.replace(
    /^> (?:<sub>\*\*Written by [^\n]+ on behalf of Matt\.\*\*<\/sub>|\[!NOTE\]\n> Written by [^\n]+ on behalf of Matt\.)\n\n/,
    ''
  )

// Unknown machine text remains contract input. Only complete operational shapes are excluded.
export function operationalRecord(body) {
  const text = undisclosed(String(body)).trim()
  if (/^Cycle (?:release|withdrawal): PR #[1-9]\d*\.?$/.test(text)) return true
  if (/^Cycle claim: PR #[1-9]\d*\n(?:review|fix)\n<!-- dispatch run: [\w.-]+ -->$/.test(text))
    return true
  if (uploadRecord(text)) return true
  const friction =
    /^Friction notes: [^\n]+\n\n([\s\S]+)\n\n<details>\n<summary>Where these came from<\/summary>\n\nRun: https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/[1-9]\d*\nCommit: [a-f0-9]{40}\nDate: \d{4}-\d{2}-\d{2}\n\n<\/details>$/.exec(
      text
    )
  if (!friction) return false
  const rows = friction[1].split('\n').filter((line) => /^\| \d+ \|/.test(line))
  const sentences = friction[1].split('\n').filter((line) => /^\d+\. \S/.test(line))
  return (
    rows.length > 0 &&
    rows.length === sentences.length &&
    friction[1].includes('| # | from | kind | anchor | cost | fix |') &&
    rows.every((line) => {
      const cells = line
        .split(/(?<!\\)\|/)
        .slice(1, -1)
        .map((cell) => cell.trim())
      return (
        cells.length === 6 &&
        cells.every(Boolean) &&
        ['friction', 're-derived', 'confusing'].includes(cells[2].replaceAll('`', ''))
      )
    }) &&
    !friction[1]
      .replace(/<details>[\s\S]*?<\/details>/g, '')
      .split('\n')
      .some((line) => line.trim() && !/^\d+\. \S/.test(line))
  )
}

export function uploadRecord(body) {
  const text = undisclosed(String(body)).trim()
  const match =
    /^Taken at ([a-f0-9]{40})\.\n\n<details>\n<summary>[^<>\n]+<\/summary>\n\n([\s\S]+)\n\n<\/details>$/.exec(
      text
    )
  if (!match) return null
  const pairs = new Map()
  const urls = []
  for (const line of match[2].split('\n').filter((row) => row.trim())) {
    const row =
      /^- (Before|After), ([^<>\n:]+): !\[(?:before|after)\]\((https:\/\/github\.com\/user-attachments\/assets\/[a-f0-9-]+)\)$/.exec(
        line
      )
    if (!row) return null
    const key = row[2]
    const sides = pairs.get(key) ?? new Set()
    if (sides.has(row[1])) return null
    sides.add(row[1])
    pairs.set(key, sides)
    urls.push(row[3])
  }
  if (!pairs.size || [...pairs.values()].some((sides) => sides.size !== 2)) return null
  return { head: match[1], urls }
}
