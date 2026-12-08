import type { DbSnapshot } from '@shared/ipc'

// How a stored copy of the database reads in both lists of copies: the startup
// recovery window (#1739) and Settings → Database → Utilities (#1740) give each
// row the same second line and the same tooltip.

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

const age = new Intl.RelativeTimeFormat('en', { numeric: 'always' })

// The operator's own clock, unlike the UTC times on evidence rows: these name a copy
// by when it was made on this machine. `timeZone` is for tests.
export function copyDate(iso: string, form: 'day' | 'date' | 'time', timeZone?: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(form === 'day' ? {} : { year: 'numeric' }),
    ...(form === 'time' ? { hour: '2-digit', minute: '2-digit', hour12: false } : {}),
    timeZone
  }).format(new Date(iso))
}

export function copyAge(iso: string, nowMs: number): string {
  const elapsed = nowMs - new Date(iso).getTime()
  if (elapsed < MINUTE_MS) return 'just now'
  if (elapsed < HOUR_MS) return age.format(-Math.floor(elapsed / MINUTE_MS), 'minute')
  if (elapsed < DAY_MS) return age.format(-Math.floor(elapsed / HOUR_MS), 'hour')
  return age.format(-Math.floor(elapsed / DAY_MS), 'day')
}

export function copySize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
}

// Schema versions and file names sit here rather than on the row.
export function copyTooltip({ kind, fromVersion, toVersion, fileName }: DbSnapshot): string {
  return kind === 'before-restore'
    ? `Schema version ${fromVersion}, saved before a restore replaced it · ${fileName}`
    : `Schema version ${fromVersion}, saved before the update to ${toVersion} · ${fileName}`
}
