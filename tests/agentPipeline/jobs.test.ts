import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error - local script has no declarations
import { planJob, weekAllocation } from '../../scripts/agent-pipeline/jobs.mjs'
const dirs: string[] = []
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'planning-job-'))
  dirs.push(dir)
  return dir
}
const source = {
  number: 1,
  state: 'open',
  title: 'Fix a source edge',
  body: 'Preserve the contract',
  assignees: [],
  updated_at: '2026-12-02T00:00:00Z'
}
const read =
  (queued: () => boolean) =>
  ([path]: string[]) => {
    if (path.includes('/pulls?')) return []
    if (path.includes('/issues?')) return [source]
    if (path.endsWith('/issues/1')) return source
    if (path.includes('/labels?'))
      return [{ name: 'ready-for-agent' }, ...(queued() ? [{ name: 'queued' }] : [])]
    if (path.includes('/comments?') || path.includes('/blocked_by?')) return []
    throw Error('unexpected fixture read')
  }
it('assigns the ISO week consistently across year boundaries', () => {
  expect(weekAllocation(new Date('2027-01-01T00:00:00Z'))).toBe('2026-W53')
  expect(weekAllocation(new Date('2027-01-04T00:00:00Z'))).toBe('2027-W01')
})
describe.skipIf(process.env.BIRDBRAIN_PIPELINE_PROBES !== '1')(
  'planning controller with an injected model',
  () => {
    it('saves a rechecked report before releasing the allocation and skips another session that week', async () => {
      const state = temp()
      let sessions = 0
      const dependencies = {
        read: read(() => false),
        ensureProbe: async () => {},
        model: async ({ inputs }: { inputs: { digest: string } }) => {
          sessions++
          return {
            model: 'fixture-model',
            text: JSON.stringify({
              schemaVersion: 1,
              inputDigest: inputs.digest,
              queue: [
                {
                  number: 1,
                  reason: 'Ready',
                  size: 'Small',
                  evidenceRisk: 'Unknown',
                  unknowns: 'None recorded',
                  sources: ['https://github.com/thebristolsound/birdbrain/issues/1']
                }
              ],
              triage: []
            }),
            tokenUsage: null,
            calls: []
          }
        }
      }
      const result = await planJob(process.cwd(), state, dependencies)
      expect(result.status).toBe('completed')
      expect(JSON.parse(readFileSync(result.report, 'utf8')).proposals.queue).toHaveLength(1)
      expect(existsSync(join(state, 'planning/run.lock'))).toBe(false)
      expect((await planJob(process.cwd(), state, dependencies)).status).toBe('skipped')
      expect(sessions).toBe(1)
    })
    it('holds the allocation after a live eligibility change and starts no fix session', async () => {
      const state = temp()
      let queued = false
      let sessions = 0
      const dependencies = {
        read: read(() => queued),
        ensureProbe: async () => {},
        model: async ({ inputs }: { inputs: { digest: string } }) => {
          sessions++
          queued = true
          return {
            model: 'fixture-model',
            text: JSON.stringify({
              schemaVersion: 1,
              inputDigest: inputs.digest,
              queue: [
                {
                  number: 1,
                  reason: 'Ready',
                  size: 'Small',
                  evidenceRisk: 'Unknown',
                  unknowns: 'None recorded',
                  sources: ['https://github.com/thebristolsound/birdbrain/issues/1']
                }
              ],
              triage: []
            })
          }
        }
      }
      await expect(planJob(process.cwd(), state, dependencies)).rejects.toThrow('stale')
      expect(existsSync(join(state, 'planning/run.lock'))).toBe(true)
      await expect(planJob(process.cwd(), state, dependencies)).rejects.toThrow('unfinished')
      expect(sessions).toBe(1)
    })
  }
)
