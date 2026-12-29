// Wording shared by every surface that shows a pinned or looked-up archive.org
// snapshot beside the capture it corroborates: the Wayback panel, the export
// dialog and the exhibit's corroboration block in report.html. Also the rule that
// decides which references that block may call snapshots of the captured URL.
//
// The interval is the whole point of the phrasing. A snapshot taken a year before
// the capture corroborates something different from one taken an hour after it, and
// the reader is the one who has to weigh that — so the direction is always stated in
// words rather than left to a signed number.

/** Milliseconds from the capture to the snapshot; negative means before. */
export function snapshotDeltaMs(snapshotIso: string, captureIso: string): number | null {
  const snapshot = Date.parse(snapshotIso)
  const capture = Date.parse(captureIso)
  if (Number.isNaN(snapshot) || Number.isNaN(capture)) return null
  return snapshot - capture
}

/**
 * `2d 3h after capture` / `45m before capture`, or null when either timestamp is
 * unparseable — a caller with no interval to state should say nothing rather than
 * print a delta it cannot compute. `reference` names what `captureIso` is the time of,
 * for a snapshot of some other URL than the capture's own.
 */
export function formatSnapshotDelta(
  snapshotIso: string,
  captureIso: string,
  reference = 'capture'
): string | null {
  const deltaMs = snapshotDeltaMs(snapshotIso, captureIso)
  if (deltaMs === null) return null
  const direction = `${deltaMs < 0 ? 'before' : 'after'} ${reference}`
  // Rounded once, to minutes, then carried up. Rounding each unit separately
  // produces "23h 60m" at the boundaries.
  const totalMinutes = Math.round(Math.abs(deltaMs) / 60_000)
  if (totalMinutes < 60) return `${totalMinutes}m ${direction}`
  const totalHours = Math.floor(totalMinutes / 60)
  const restMinutes = totalMinutes % 60
  if (totalHours < 24) {
    return `${totalHours}h ${restMinutes ? `${restMinutes}m ` : ''}${direction}`
  }
  const days = Math.floor(totalHours / 24)
  const restHours = totalHours % 24
  return `${days}d ${restHours ? `${restHours}h ` : ''}${direction}`
}

/**
 * The parts of an archive.org replay link, or null for a link that is not of the form
 * `https://web.archive.org/web/<14 digits>/<address>`. The digits are not checked to be a date.
 */
export function parseSnapshotUrl(
  snapshotUrl: string
): { cdxTimestamp: string; originalUrl: string } | null {
  const match = /^https:\/\/web\.archive\.org\/web\/(\d{14})\/(.+)$/.exec(snapshotUrl)
  return match ? { cdxTimestamp: match[1], originalUrl: match[2] } : null
}

/** What is left of a web address once the differences below are ignored; null if it is not one. */
function archivedAddressKey(address: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(address)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  // `host` is lowercase and leaves out the port only when it is the default of the address's own
  // scheme, so port 443 on http stays a difference.
  const { username, password, host, pathname } = parsed
  // Read from `href`, because `search` is empty for both `/a?` and `/a`.
  const [beforeFragment] = parsed.href.split('#')
  const queryStart = beforeFragment.indexOf('?')
  const query = queryStart === -1 ? '' : beforeFragment.slice(queryStart)
  return `${username}:${password}@${host}${pathname.replace(/\/$/, '')}${query}`
}

/**
 * Whether two addresses, each read by the URL parser first, are the same one for a pinned snapshot
 * (#867). Two spellings of one parsed address match: dot segments, an escaped dot in a dot segment,
 * escapes in the host, scheme case and an empty port make no difference. Between the parsed
 * addresses, only http against https, host case, a default port, the fragment and one trailing
 * slash of the path are ignored; a `www.` prefix or any other difference is a mismatch. An address
 * that is empty or cannot be read as http(s) matches nothing, itself included.
 *
 * Not `canonicalizeUrl`, which decides what a Tag or Note binds to: that rule keeps http and
 * https apart, drops credentials and returns an unreadable address as itself.
 */
export function isSameArchivedAddress(a: string, b: string): boolean {
  const key = archivedAddressKey(a)
  return key !== null && key === archivedAddressKey(b)
}

/**
 * Whether a pinned reference is shown to be of `captureUrl`: both the original address it records
 * and the address inside its archive.org link must match. An imported row can hold two that differ.
 */
export function isSnapshotOfUrl(
  ref: { originalUrl: string; snapshotUrl: string },
  captureUrl: string
): boolean {
  const link = parseSnapshotUrl(ref.snapshotUrl)
  return (
    link !== null &&
    isSameArchivedAddress(ref.originalUrl, captureUrl) &&
    isSameArchivedAddress(link.originalUrl, captureUrl)
  )
}

/**
 * How many rows a lookup for a link in a stored page asks archive.org for (#1737). Enough
 * to show the closest version and a count; a result this long means there may be more.
 */
export const WAYBACK_LINK_LOOKUP_LIMIT = 20
