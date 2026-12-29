// How many desk commands one person has left. An agent with no limit keeps going: in the first
// session two agents told to stop at 130 used 352 and 679.

export const DEFAULT_LIMIT = 300
const WARN_FROM = 60
const WARN_EVERY = 20

/** Counts the commands one desk runs, and says when to wrap up. */
export function createBudget(limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error('the limit must be 1 or more')
  let used = 0
  return {
    /** Takes one command. `allowed` is false once the limit is spent. */
    take() {
      if (used >= limit) {
        return {
          allowed: false,
          note: `You have used all ${limit} commands. Stop here and write your report.`
        }
      }
      used += 1
      const left = limit - used
      const warn = left <= WARN_FROM && left % WARN_EVERY === 0
      return { allowed: true, note: warn ? `${left} commands left: agree a conclusion.` : null }
    },
    used: () => used
  }
}
