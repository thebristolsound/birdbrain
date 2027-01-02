// Just enough cron to say when a scheduled workflow was next due. It reads the five
// numeric fields GitHub accepts (`*`, lists, ranges, steps) in UTC, and throws on
// anything else: a schedule read wrongly would call a dead job healthy.

const FIELDS = [
  ['minute', 0, 59],
  ['hour', 0, 23],
  ['day of month', 1, 31],
  ['month', 1, 12],
  ['day of week', 0, 6]
]
const MINUTE = 60_000
// Long enough for a yearly schedule to come round three times.
const HORIZON_MINUTES = 3 * 366 * 24 * 60
const DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays']

const parseField = (text, [name, low, high]) => {
  const values = new Set()
  for (const part of text.split(',')) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part)
    if (!match) throw new Error(`cannot read the ${name} field "${text}"`)
    const step = match[4] === undefined ? 1 : Number(match[4])
    const from = match[1] === '*' ? low : Number(match[2])
    let to = from
    if (match[1] === '*' || (match[4] !== undefined && match[3] === undefined)) to = high
    else if (match[3] !== undefined) to = Number(match[3])
    if (step < 1 || from < low || to > high || from > to) {
      throw new Error(`the ${name} field "${text}" is out of range`)
    }
    for (let value = from; value <= to; value += step) values.add(value)
  }
  return values
}

export const parseCron = (expression) => {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) throw new Error(`"${expression}" is not a five-field schedule`)
  // Cron joins these two with "or" when both are set. No workflow here needs that.
  if (parts[2] !== '*' && parts[4] !== '*') {
    throw new Error(`"${expression}" sets both a day of month and a day of week`)
  }
  const [minute, hour, day, month, weekday] = parts.map((part, i) => parseField(part, FIELDS[i]))
  return { minute, hour, day, month, weekday }
}

const fires = (cron, date) =>
  cron.minute.has(date.getUTCMinutes()) &&
  cron.hour.has(date.getUTCHours()) &&
  cron.day.has(date.getUTCDate()) &&
  cron.month.has(date.getUTCMonth() + 1) &&
  cron.weekday.has(date.getUTCDay())

// The time of the nth scheduled start strictly after `after` (milliseconds), over every
// schedule the workflow has.
export const nthFireAfter = (expressions, after, n) => {
  const crons = expressions.map(parseCron)
  let seen = 0
  let at = Math.floor(after / MINUTE) * MINUTE
  for (let step = 0; step < HORIZON_MINUTES; step++) {
    at += MINUTE
    const date = new Date(at)
    if (crons.some((cron) => fires(cron, date)) && ++seen === n) return at
  }
  throw new Error(`"${expressions.join('; ')}" does not come round ${n} times in three years`)
}

const two = (value) => String(value).padStart(2, '0')

// Plain words for the shapes this repository uses, and the cron text for any other.
export const describeSchedule = (expressions) => {
  const words = expressions.map((expression) => {
    const [minute, hour, day, month, weekday] = expression.trim().split(/\s+/)
    if (day !== '*' || month !== '*') return null
    if (/^\d+(,\d+)*$/.test(minute) && hour === '*' && weekday === '*') {
      const minutes = minute.split(',').map((value) => `:${two(value)}`)
      return `hourly at ${minutes.join(', ')}`
    }
    if (!/^\d+$/.test(minute) || !/^\d+$/.test(hour)) return null
    const time = `${two(hour)}:${two(minute)} UTC`
    if (weekday === '*') return `daily at ${time}`
    return /^[0-6]$/.test(weekday) ? `${DAYS[Number(weekday)]} at ${time}` : null
  })
  return words.every(Boolean) ? words.join('; ') : expressions.join('; ')
}
