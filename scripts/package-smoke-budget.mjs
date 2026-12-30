// The one time limit all stages of scripts/package-smoke.mjs share. Apart from that script because
// it runs on import, so a test cannot load it (tests/packageSmokeBudget.test.ts covers this module).

/**
 * Starts a budget of `totalMs` and returns the function that says how long a wait may still take:
 * `limitMs`, or what is left of the budget when that is less. Never below 1, because `spawnSync`
 * and Playwright read a timeout of 0 as no limit at all.
 *
 * @param {number} totalMs
 * @returns {(limitMs?: number) => number}
 */
export function startBudget(totalMs) {
  const endsAt = Date.now() + totalMs
  return (limitMs = totalMs) => Math.max(1, Math.min(limitMs, endsAt - Date.now()))
}
