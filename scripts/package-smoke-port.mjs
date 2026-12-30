/* global AbortSignal */
// How scripts/package-smoke.mjs asks the app's capture server for its status. Apart from that
// script because it runs on import, so a test cannot load it (tests/packageSmokePort.test.ts covers
// this module).

/**
 * Returns the status the server at `url` answers with, `null` when nothing listens there, and
 * `false` when something holds the port but gives no status: no answer in time, an error status, or
 * an answer that is not HTTP or not JSON. That is not a free port.
 *
 * @param {string} url
 * @param {number} timeoutMs
 */
export async function readStatus(url, timeoutMs) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok && (await res.json())
  } catch (err) {
    return err.cause?.code === 'ECONNREFUSED' ? null : false
  }
}
