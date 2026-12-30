/** What the evaluation asks of an engine, and the longest it held the main process. */

import { performance } from 'perf_hooks'
import type { InvestigationView, RunRequest } from '@shared/investigation'

/**
 * Answers one request on the open Case with that run's result. The runner asks several requests
 * of one copy of the Case, so an engine that stores what it finds must not be passed as it is.
 */
export type EvalEngine = (request: RunRequest) => Promise<InvestigationView>

export interface RunCost {
  wallMs: number
  /** The longest stretch the main process ran without yielding, to about a millisecond. */
  longestStretchMs: number
}

export async function timed<T>(task: () => Promise<T>): Promise<{ value: T; cost: RunCost }> {
  const startedAt = performance.now()
  let last = startedAt
  let longest = 0
  const tick = (): void => {
    const now = performance.now()
    longest = Math.max(longest, now - last)
    last = now
  }
  const timer = setInterval(tick, 1)
  try {
    const value = await task()
    tick()
    return { value, cost: { wallMs: last - startedAt, longestStretchMs: longest } }
  } finally {
    clearInterval(timer)
  }
}
