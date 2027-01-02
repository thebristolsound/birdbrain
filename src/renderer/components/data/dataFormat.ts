// How the Data screen prints a size, a time and a digest.

export function formatBytes(bytes: number | null): string {
  if (bytes === null) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

// A fixed UTC rendering, `YYYY-MM-DD HH:MM`, so two operators reading the same Case see the same
// string. Text that is no date shows as it is.
export function formatStamp(iso: string): string {
  const ts = new Date(iso)
  if (Number.isNaN(ts.getTime())) return iso
  return ts.toISOString().slice(0, 16).replace('T', ' ')
}

// The same with its zone, where no heading names it.
export function formatUtc(iso: string): string {
  const stamp = formatStamp(iso)
  return stamp === iso ? iso : `${stamp} UTC`
}

// The same to the second, where a reader compares it with another record.
export function formatExactUtc(iso: string): string {
  const ts = new Date(iso)
  if (Number.isNaN(ts.getTime())) return iso
  return `${ts.toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

// 14 hex characters and an ellipsis, so a shortened hash reads as shortened.
const SHORT_HASH_LENGTH = 14

export function shortHash(hash: string): string {
  return hash.length > SHORT_HASH_LENGTH ? `${hash.slice(0, SHORT_HASH_LENGTH)}…` : hash
}

/**
 * A file over a size limit, as two sizes. They are in bytes when they round to the same text, so
 * a file just over the limit does not read as one at it.
 */
export function overLimitText(size: number, limit: number, allowed: string): string {
  const same = formatBytes(size) === formatBytes(limit)
  const text = (bytes: number): string =>
    same ? `${bytes.toLocaleString('en-US')} bytes` : formatBytes(bytes)
  return `The file is ${text(size)}. ${allowed} up to ${text(limit)}.`
}
