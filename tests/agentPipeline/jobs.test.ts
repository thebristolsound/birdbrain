import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// @ts-expect-error - local script has no declarations
import { planJob, weekAllocation } from '../../scripts/agent-pipeline/jobs.mjs'
// @ts-expect-error - local script has no declarations
import { startRun } from '../../scripts/agent-pipeline/runs.mjs'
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
    it('resumes an explicitly identified failed collection, preserving its original allocation', async () => {
      const state = temp(),
        directory = join(state, 'planning')
      const run = startRun(directory, weekAllocation())
      writeFileSync(
        join(directory, `${run.id}.failure.json`),
        JSON.stringify({
          status: 'failed',
          report: null,
          reason: 'gh api repos/owner/repo failed: TLS handshake timeout'
        })
      )
      let sessions = 0
      const dependencies = {
        resumeId: run.id,
        ensureProbe: async () => {},
        read: read(() => false),
        model: async ({ inputs }: { inputs: { digest: string } }) => {
          sessions++
          return {
            text: JSON.stringify({
              schemaVersion: 1,
              inputDigest: inputs.digest,
              queue: [],
              triage: []
            })
          }
        }
      }
      const result = await planJob(process.cwd(), state, dependencies)
      expect(result.report).toContain(run.id)
      expect(existsSync(join(directory, `${run.id}.failure.json`))).toBe(true)
      expect(existsSync(join(directory, `${run.id}.model-start.json`))).toBe(true)
      expect(sessions).toBe(1)
    })
    it('cannot resume collection once a model allocation was persisted', async () => {
      const state = temp(),
        directory = join(state, 'planning')
      const run = startRun(directory, weekAllocation())
      writeFileSync(
        join(directory, `${run.id}.failure.json`),
        JSON.stringify({
          status: 'failed',
          report: null,
          reason: 'gh api repos/owner/repo failed'
        })
      )
      writeFileSync(join(directory, `${run.id}.model-start.json`), '{}')
      await expect(planJob(process.cwd(), state, { resumeId: run.id })).rejects.toThrow(
        'no model claim'
      )
      expect(existsSync(join(directory, 'run.lock'))).toBe(true)
    })
    it('permits only one explicitly selected diagnostic attempt and preserves both model claims', async () => {
      const state = temp(),
        directory = join(state, 'planning')
      const run = startRun(directory, weekAllocation())
      const failure = {
        status: 'failed',
        report: null,
        reason: 'model returned an unapproved output item'
      }
      writeFileSync(join(directory, `${run.id}.failure.json`), JSON.stringify(failure))
      writeFileSync(join(directory, `${run.id}.model-start.json`), JSON.stringify({ id: run.id }))
      let calls = 0
      const dependencies = {
        resumeId: run.id,
        diagnosticRetry: true,
        ensureProbe: async () => {},
        read: read(() => false),
        model: async () => {
          calls++
          throw Error(failure.reason)
        }
      }
      await expect(planJob(process.cwd(), state, dependencies)).rejects.toThrow('unapproved output')
      expect(existsSync(join(directory, `${run.id}.model-start-2.json`))).toBe(true)
      await expect(planJob(process.cwd(), state, dependencies)).rejects.toThrow('no model claim')
      expect(calls).toBe(1)
    })
  }
)
