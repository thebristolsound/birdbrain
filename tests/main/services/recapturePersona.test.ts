import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import { MANIFEST_FILENAME } from '@shared/constants'
import { initStorage, ensureCaseDir, getStorageRoot } from '@main/services/storage'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase, setAutoCapturePolicy } from '@main/services/db/caseRepo'
import { getCapture, listCaptures } from '@main/services/db/captureRepo'
import * as backgroundJobRepo from '@main/services/db/backgroundJobRepo'
import {
  createPersona,
  getPersona,
  softDeletePersona,
  updatePersona
} from '@main/services/db/personaRepo'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { initSettings, updateSettings } from '@main/services/settings'
import { createCaptureLifecycle, verifyCapture } from '@main/services/captureLifecycle'
import type { SelectorLifecycle } from '@main/services/selectorLifecycle'
import { MIN_FREE_MEMORY_BYTES } from '@main/services/backgroundJobPool'
import {
  LINK_PERSONA_ERROR,
  PersonaSessionUnusable,
  RecaptureCancelled,
  RecaptureTimeout,
  createRecaptureService,
  type RenderedPage,
  type RenderPage
} from '@main/services/recapture'
import { logger } from '@main/services/logger'
import { ManifestEntrySchema } from '@shared/schemas'
import type { BackgroundJobView } from '@shared/ipc'
import type { CaptureEvent } from '@shared/types'

vi.mock('@main/services/tlsCertChain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@main/services/tlsCertChain')>()
  return { ...actual, fetchCertChain: vi.fn(async () => null) }
})

// A Background Job queued with a Persona (#2404, slice 2 of #1499): what the queue refuses,
// which Persona a stored Capture is stamped with, when a job ends without rendering, and that
// one Persona's session never has two renders.

function page(url: string, overrides: Partial<RenderedPage> = {}): RenderedPage {
  return {
    mhtmlStream: (async function* () {
      yield Buffer.from(`mhtml-of-${url}`)
    })(),
    screenshot: Buffer.from('png-bytes'),
    screenshotRecord: {
      scaled: false,
      truncated: false,
      trimmed: false,
      contentWidth: 1280,
      contentHeight: 800,
      width: 1280,
      height: 800
    },
    scrollToLoad: {
      requested: true,
      ran: true,
      outcome: 'stopped-growing',
      endHeight: 800,
      scrollLockLifted: true
    },
    imageSourcePinning: { present: true, pinnedImages: 0, pinnedImagesNotLoaded: 0 },
    text: 'page text',
    title: 'Page Title',
    finalUrl: url,
    httpStatus: 200,
    userAgent: 'HiddenWindow UA',
    browserVersion: 'Chrome/130',
    transactionRecord: { present: false, reason: 'failed', error: new Error('not recorded') },
    pdf: { present: false, reason: 'failed', error: new Error('not printed') },
    cleanup: async () => {},
    ...overrides
  }
}

const A = 'https://example.com/a'
const B = 'https://example.org/b'
const C = 'https://example.net/c'

describe('a Background Job under a Persona', () => {
  let tempDir: string
  let dbPath: string
  let caseId: string
  let events: CaptureEvent[]
  let personaId: string
  const selectorLifecycle = {
    runActiveSelectorsForCapture: vi.fn()
  } as unknown as SelectorLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'birdbrain-persona-jobs-'))
    dbPath = join(tempDir, 'birdbrain.db')
    initStorage(join(tempDir, 'captures'))
    await initDatabase(dbPath)
    initSettings(tempDir)
    resetInstallationId()
    initInstallationId(tempDir)
    updateSettings({ operatorName: 'Op' })
    caseId = createCase({ name: 'Persona jobs' }).id
    ensureCaseDir(caseId)
    events = []
    personaId = createPersona({ label: 'Harbor Desk' }).id
  })

  afterEach(() => {
    vi.restoreAllMocks()
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  // Every render call, with the Persona it named, and a render held until the test ends it.
  function renders(overrides: Partial<RenderedPage> = {}) {
    const calls: Array<{ url: string; personaId: string | undefined }> = []
    const rendering: string[] = []
    const gates = new Map<string, { resolve: () => void; reject: (err: Error) => void }>()
    let held = false
    const renderPage: RenderPage = async (url, opts) => {
      calls.push({ url, personaId: opts.personaId })
      if (held) {
        rendering.push(url)
        try {
          await new Promise<void>((resolve, reject) => {
            gates.set(url, { resolve, reject })
            opts.signal?.addEventListener('abort', () => reject(new RecaptureCancelled()))
          })
        } finally {
          rendering.splice(rendering.indexOf(url), 1)
        }
      }
      return page(url, overrides)
    }
    return {
      renderPage,
      calls,
      rendering,
      hold: () => {
        held = true
      },
      finish: (url: string) => gates.get(url)!.resolve(),
      fail: (url: string, err: Error) => gates.get(url)!.reject(err)
    }
  }

  function makeService(
    renderPage: RenderPage,
    { concurrency = 2, timeoutMs = 45_000 }: { concurrency?: number; timeoutMs?: number } = {}
  ) {
    return createRecaptureService({
      renderPage,
      captureLifecycle: createCaptureLifecycle({
        selectorLifecycle,
        emitCaptureEvent: (e) => events.push(e)
      }),
      emitEvent: (e) => events.push(e),
      timeoutMs,
      concurrency,
      freeMemory: () => MIN_FREE_MEMORY_BYTES * 4
    })
  }

  function captureEntries(): Array<Record<string, unknown>> {
    return readFileSync(join(getStorageRoot(), caseId, MANIFEST_FILENAME), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.type === 'capture')
  }

  const jobOf = (id: string): BackgroundJobView => backgroundJobRepo.getJob(id)!
  const skipReasons = (): Array<string | undefined> =>
    events.filter(({ type }) => type === 'skipped').map(({ skipReason }) => skipReason)

  describe('the stamp', () => {
    it("signs the Persona's id and label, mirrors both on the row, and renders under it", async () => {
      const { renderPage, calls } = renders()
      const svc = makeService(renderPage)
      const { jobIds, accepted } = svc.enqueue([{ url: A, caseId }], { personaId })
      expect(accepted).toBe(1)
      expect(jobOf(jobIds[0])).toMatchObject({ state: 'running', personaId })
      await svc.idle()

      expect(calls).toEqual([{ url: A, personaId }])
      const [entry] = captureEntries()
      const parsed = ManifestEntrySchema.safeParse(entry)
      expect(parsed.success ? [] : parsed.error.issues).toEqual([])
      expect(entry).toMatchObject({
        method: 'background',
        personaId,
        personaLabel: 'Harbor Desk',
        schemaVersion: 7
      })
      const [row] = listCaptures(caseId)
      expect(row).toMatchObject({ method: 'background', personaId, personaLabel: 'Harbor Desk' })
      await expect(verifyCapture(row.id)).resolves.toMatchObject({ status: 'verified' })
      expect(jobOf(jobIds[0])).toMatchObject({ state: 'stored', personaId, captureId: row.id })
    })

    it('stamps every Capture of a call that queues several', async () => {
      const { renderPage, calls } = renders()
      const svc = makeService(renderPage)
      svc.enqueue([A, B].map((url) => ({ url, caseId })))
      await svc.idle()
      const sources = listCaptures(caseId)
      const { accepted } = svc.enqueue(
        sources.map(({ id, url }) => ({ url, caseId, supersedesCaptureId: id })),
        { personaId }
      )
      expect(accepted).toBe(2)
      await svc.idle()

      expect(calls.slice(2).map((call) => call.personaId)).toEqual([personaId, personaId])
      const recaptures = listCaptures(caseId).filter((c) => c.supersedesCaptureId !== undefined)
      expect(recaptures.map(({ personaId: id, personaLabel }) => [id, personaLabel])).toEqual([
        [personaId, 'Harbor Desk'],
        [personaId, 'Harbor Desk']
      ])
      expect(captureEntries().filter((entry) => entry.personaId === personaId)).toHaveLength(2)
    })

    it('writes no Persona field for a job with none, and names none to the render', async () => {
      const { renderPage, calls } = renders()
      const seen: Array<Record<string, unknown>> = []
      const svc = makeService(async (url, opts) => {
        seen.push(opts)
        return renderPage(url, opts)
      })
      const { jobIds } = svc.enqueue([{ url: A, caseId }])
      await svc.idle()

      expect(calls).toEqual([{ url: A, personaId: undefined }])
      expect(seen[0]).not.toHaveProperty('personaId')
      const [entry] = captureEntries()
      expect(entry).not.toHaveProperty('personaId')
      expect(entry).not.toHaveProperty('personaLabel')
      expect(entry.schemaVersion).toBe(6)
      const row = getDb().prepare('SELECT persona_id, persona_label FROM captures').get()
      expect(row).toEqual({ persona_id: null, persona_label: null })
      expect(jobOf(jobIds[0])).not.toHaveProperty('personaId')
    })

    it('stamps the label the Persona has when the job starts, and keeps it through a later rename', async () => {
      const { renderPage, hold, finish, rendering } = renders()
      hold()
      const svc = makeService(renderPage, { concurrency: 1 })
      svc.enqueue([{ url: A, caseId }])
      // Queued behind the running job, then renamed before it starts.
      svc.enqueue([{ url: B, caseId }], { personaId })
      updatePersona({ id: personaId, label: 'Harbor Desk 2' })
      finish(A)
      await vi.waitFor(() => expect(rendering).toEqual([B]))
      finish(B)
      await svc.idle()

      const stamped = listCaptures(caseId).find((c) => c.url === B)!
      expect(stamped.personaLabel).toBe('Harbor Desk 2')
      const signed = captureEntries().find((entry) => entry.personaId === personaId)!
      expect(signed.personaLabel).toBe('Harbor Desk 2')

      updatePersona({ id: personaId, label: 'Renamed later' })
      expect(getCapture(stamped.id)!.personaLabel).toBe('Harbor Desk 2')
      expect(captureEntries().find((entry) => entry.personaId === personaId)!.personaLabel).toBe(
        'Harbor Desk 2'
      )
      await expect(verifyCapture(stamped.id)).resolves.toMatchObject({ status: 'verified' })
    })

    it('words the sign-in warning with the stamped label, and says that a job with no Persona ran signed out', async () => {
      const { renderPage } = renders({ finalUrl: 'https://example.com/login', title: 'Sign in' })
      const svc = makeService(renderPage, { concurrency: 1 })
      const { jobIds: withPersona } = svc.enqueue([{ url: A, caseId }], { personaId })
      const { jobIds: without } = svc.enqueue([{ url: 'https://example.com/z', caseId }])
      await svc.idle()

      const warning =
        "This may be a sign-in page. Harbor Desk's cookies may have expired or may not cover this site."
      expect(jobOf(withPersona[0]).warning).toBe(warning)
      expect(jobOf(without[0]).warning).toBe(
        'This may be a sign-in page. The job used no Persona, so it ran signed out.'
      )
      const stored = events.filter(({ type }) => type === 'stored')
      expect(stored.map((event) => event.warning)).toEqual([warning, jobOf(without[0]).warning])
      expect(warning).not.toMatch(/clean|not signed in/)
    })
  })

  describe('enqueue', () => {
    it('rejects every address, with the label, when the Persona is deleted, and queues nothing', () => {
      softDeletePersona(personaId)
      const { renderPage, calls } = renders()
      const svc = makeService(renderPage)
      const reason =
        'Harbor Desk was deleted, so nothing was queued. Choose another Persona or none, then capture again.'
      expect(
        svc.enqueue(
          [
            { url: A, caseId },
            { url: B, caseId }
          ],
          { personaId }
        )
      ).toEqual({
        batchId: expect.any(String),
        accepted: 0,
        jobIds: [],
        rejected: [
          { url: A, reason },
          { url: B, reason }
        ],
        personaDeleted: reason
      })
      expect(svc.listJobs({ caseId })).toEqual([])
      expect(calls).toEqual([])
      expect(events).toEqual([])
    })

    it('rejects every address when the id names no Persona at all', () => {
      const svc = makeService(renders().renderPage)
      const { accepted, rejected, personaDeleted } = svc.enqueue([{ url: A, caseId }], {
        personaId: randomUUID()
      })
      expect(accepted).toBe(0)
      expect(personaDeleted).toBe(rejected[0].reason)
      expect(rejected).toEqual([
        {
          url: A,
          reason:
            'This Persona was deleted, so nothing was queued. Choose another Persona or none, then capture again.'
        }
      ])
      expect(svc.listJobs({ caseId })).toEqual([])
    })

    it('marks the deleted-Persona refusal of a call that has no address left', () => {
      softDeletePersona(personaId)
      const svc = makeService(renders().renderPage)
      expect(svc.enqueue([], { personaId })).toEqual({
        batchId: expect.any(String),
        accepted: 0,
        jobIds: [],
        rejected: [],
        personaDeleted:
          'Harbor Desk was deleted, so nothing was queued. Choose another Persona or none, then capture again.'
      })
    })

    it('leaves the mark off every other answer, the operator-name refusal included', async () => {
      const svc = makeService(renders().renderPage)
      const stored = svc.enqueue([{ url: A, caseId }], { personaId })
      expect(stored.accepted).toBe(1)
      expect(stored).not.toHaveProperty('personaDeleted')
      await svc.idle()

      setAutoCapturePolicy(caseId, { exclusions: ['example.org'], mode: 'stack' })
      const excluded = svc.enqueue([{ url: B, caseId }], { personaId })
      expect(excluded).toMatchObject({ accepted: 0, rejected: [{ url: B }] })
      expect(excluded).not.toHaveProperty('personaDeleted')

      // The operator gate answers first, so a deleted Persona is not what refused this call.
      softDeletePersona(personaId)
      updateSettings({ operatorName: '' })
      const unnamed = svc.enqueue(
        [
          { url: A, caseId },
          { url: B, caseId }
        ],
        { personaId }
      )
      expect(unnamed).toMatchObject({
        accepted: 0,
        rejected: [
          { url: A, reason: 'Operator name required' },
          { url: B, reason: 'Operator name required' }
        ]
      })
      expect(unnamed).not.toHaveProperty('personaDeleted')
    })

    it('refuses a Persona on a Capture link call', async () => {
      const { renderPage } = renders()
      const svc = makeService(renderPage)
      svc.enqueue([{ url: A, caseId }])
      await svc.idle()
      const [source] = listCaptures(caseId)
      const linkHref = 'https://example.com/linked'
      expect(
        svc.enqueueLink({
          urls: [linkHref],
          caseId,
          linkedFrom: { captureId: source.id, linkHref },
          personaId
        })
      ).toMatchObject({ accepted: 0, rejected: [{ url: linkHref, reason: LINK_PERSONA_ERROR }] })
      expect(svc.listJobs({ caseId })).toHaveLength(1)
    })
  })

  describe('a Persona gone when the job starts', () => {
    const GONE =
      'Harbor Desk was deleted, so this attempt was stopped before it sent anything to the site.'

    // A job under the Persona waiting behind a running one, so the Persona can go meanwhile.
    function queuedBehind() {
      const r = renders()
      r.hold()
      const svc = makeService(r.renderPage, { concurrency: 1 })
      svc.enqueue([{ url: A, caseId }])
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: B, caseId }], { personaId })
      return { ...r, svc, id }
    }

    it('ends a queued job skipped without rendering, and a retry leaves it alone', async () => {
      const info = vi.spyOn(logger, 'info')
      const { svc, id, finish, calls } = queuedBehind()
      softDeletePersona(personaId)
      finish(A)
      await svc.idle()

      expect(calls.map(({ url }) => url)).toEqual([A])
      expect(jobOf(id)).toMatchObject({
        state: 'skipped',
        failureKind: 'persona-gone',
        error: GONE
      })
      expect(skipReasons()).toEqual([GONE])
      expect(listCaptures(caseId).map(({ url }) => url)).toEqual([A])
      expect(
        info.mock.calls.filter(([, code]) => code === 'backgroundRenderer.job_skipped')
      ).toEqual([
        [
          'backgroundRenderer',
          'backgroundRenderer.job_skipped',
          expect.objectContaining({ failureKind: 'persona-gone' })
        ]
      ])

      expect(svc.retry({ jobId: id })).toEqual({ retried: 0 })
      expect(jobOf(id).state).toBe('skipped')
    })

    it('ends a held job the same way once its Batch resumes', async () => {
      const { renderPage, calls } = renders()
      const id = randomUUID()
      backgroundJobRepo.insertQueuedJobs([
        { id, batchId: 'earlier', caseId, url: A, personaId, queuedAt: '2026-12-01T00:00:00.000Z' }
      ])
      const svc = makeService(renderPage)
      svc.recoverStoredJobs()
      expect(jobOf(id)).toMatchObject({ state: 'held', personaId })
      softDeletePersona(personaId)
      expect(svc.resume('earlier')).toEqual({ resumed: 1 })
      await svc.idle()

      expect(calls).toEqual([])
      expect(jobOf(id)).toMatchObject({
        state: 'skipped',
        failureKind: 'persona-gone',
        error: GONE
      })
      expect(listCaptures(caseId)).toEqual([])
    })

    it('ends a job whose Persona id names no row with the sentence that has no label', async () => {
      const { svc, id, finish, calls } = queuedBehind()
      // As a restored copy that predates the Persona leaves it.
      getDb().prepare('DELETE FROM personas WHERE id = ?').run(personaId)
      finish(A)
      await svc.idle()

      expect(calls.map(({ url }) => url)).toEqual([A])
      expect(jobOf(id)).toMatchObject({
        state: 'skipped',
        failureKind: 'persona-gone',
        error:
          "This job's Persona is no longer in the database, so this attempt was stopped before it sent anything to the site."
      })
    })

    // The first attempt had reached the site, so the row may speak only for the second.
    it('says only that this attempt sent nothing when a failed job is retried', async () => {
      const { renderPage, hold, rendering, fail, calls } = renders()
      hold()
      const svc = makeService(renderPage)
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await vi.waitFor(() => expect(rendering).toEqual([A]))
      fail(A, new Error('the page crashed'))
      await svc.idle()
      expect(jobOf(id)).toMatchObject({ state: 'failed', attempts: 1 })

      softDeletePersona(personaId)
      expect(svc.retry({ jobId: id })).toEqual({ retried: 1 })
      await svc.idle()

      expect(calls.map(({ url }) => url)).toEqual([A])
      expect(jobOf(id)).toMatchObject({
        state: 'skipped',
        failureKind: 'persona-gone',
        attempts: 2,
        error: GONE
      })
    })
  })

  // The capture log names the Persona from the event alone (#2434).
  describe('the Persona on the activity feed', () => {
    const named = (id: string): Array<[string, string | undefined]> =>
      events
        .filter(({ jobId }) => jobId === id)
        .map(({ type, personaLabel }) => [type, personaLabel])
    const goneMarks = (): string[] =>
      events.filter((event) => 'personaGone' in event).map(({ type }) => type)

    it('names it on every event of a stored job, and in no job row or log line', async () => {
      const logged = (['info', 'warn', 'error'] as const).map((level) => vi.spyOn(logger, level))
      const svc = makeService(renders().renderPage)
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await svc.idle()

      expect(named(id)).toEqual([
        ['queued', 'Harbor Desk'],
        ['received', 'Harbor Desk'],
        ['stored', 'Harbor Desk']
      ])
      expect(goneMarks()).toEqual([])
      const lines = logged.flatMap(({ mock }) => mock.calls)
      expect(lines.map(([, code]) => code)).toContain('backgroundRenderer.job_stored')
      expect(JSON.stringify(lines)).not.toContain('Harbor Desk')
      const rows = getDb().prepare('SELECT * FROM background_jobs').all()
      expect(rows).toHaveLength(1)
      expect(JSON.stringify(rows)).not.toContain('Harbor Desk')
    })

    it('names it on every event of a failed job and of its retry', async () => {
      let attempts = 0
      const svc = makeService(async (url) => {
        if (++attempts === 1) throw new Error('render broke')
        return page(url)
      })
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await svc.idle()
      svc.retry({ jobId: id })
      await svc.idle()

      expect(named(id)).toEqual([
        ['queued', 'Harbor Desk'],
        ['received', 'Harbor Desk'],
        ['failed', 'Harbor Desk'],
        ['queued', 'Harbor Desk'],
        ['received', 'Harbor Desk'],
        ['stored', 'Harbor Desk']
      ])
    })

    it('names it when a running job and a queued one are cancelled', async () => {
      const { renderPage, hold, rendering } = renders()
      hold()
      const svc = makeService(renderPage)
      const {
        batchId,
        jobIds: [running, queued]
      } = svc.enqueue(
        [
          { url: A, caseId },
          { url: B, caseId }
        ],
        { personaId }
      )
      await vi.waitFor(() => expect(rendering).toEqual([A]))
      expect(svc.cancel({ batchId })).toEqual({ cancelled: 2, refused: 0 })
      await svc.idle()

      expect(named(running)).toEqual([
        ['queued', 'Harbor Desk'],
        ['received', 'Harbor Desk'],
        ['skipped', 'Harbor Desk']
      ])
      expect(named(queued)).toEqual([
        ['queued', 'Harbor Desk'],
        ['skipped', 'Harbor Desk']
      ])
      expect(goneMarks()).toEqual([])
    })

    it('names a started job as its Capture is stamped, through a rename before and after the start', async () => {
      const { renderPage, hold, finish, rendering } = renders()
      hold()
      const svc = makeService(renderPage, { concurrency: 1 })
      svc.enqueue([{ url: A, caseId }])
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: B, caseId }], { personaId })
      updatePersona({ id: personaId, label: 'Harbor Desk 2' })
      finish(A)
      await vi.waitFor(() => expect(rendering).toEqual([B]))
      updatePersona({ id: personaId, label: 'Renamed later' })
      finish(B)
      await svc.idle()

      expect(named(id)).toEqual([
        ['queued', 'Harbor Desk'],
        ['received', 'Harbor Desk 2'],
        ['stored', 'Harbor Desk 2']
      ])
      expect(listCaptures(caseId).find(({ url }) => url === B)!.personaLabel).toBe('Harbor Desk 2')
    })

    it('marks only the end of a job whose Persona was deleted before it started', async () => {
      const { renderPage, hold, finish } = renders()
      hold()
      const svc = makeService(renderPage, { concurrency: 1 })
      svc.enqueue([{ url: A, caseId }])
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: B, caseId }], { personaId })
      softDeletePersona(personaId)
      finish(A)
      await svc.idle()

      expect(named(id)).toEqual([
        ['queued', 'Harbor Desk'],
        ['received', 'Harbor Desk'],
        ['skipped', 'Harbor Desk']
      ])
      expect(goneMarks()).toEqual(['skipped'])
      expect(events.at(-1)).toMatchObject({ jobId: id, type: 'skipped', personaGone: true })
    })

    it('marks the end of a job whose Persona id has no row, and carries no name key', async () => {
      const { renderPage, hold, finish } = renders()
      hold()
      const svc = makeService(renderPage, { concurrency: 1 })
      svc.enqueue([{ url: A, caseId }])
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: B, caseId }], { personaId })
      getDb().prepare('DELETE FROM personas WHERE id = ?').run(personaId)
      events = []
      finish(A)
      await svc.idle()

      const own = events.filter(({ jobId }) => jobId === id)
      expect(own.map(({ type }) => type)).toEqual(['received', 'skipped'])
      for (const event of own) expect(event).not.toHaveProperty('personaLabel')
      expect(goneMarks()).toEqual(['skipped'])
    })

    it('names it, with no mark, on a job stopped by a session that could not be reset', async () => {
      const svc = makeService(async () => {
        throw new PersonaSessionUnusable(new Error('undo broke'))
      })
      svc.enqueue([{ url: A, caseId }], { personaId })
      await svc.idle()
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: B, caseId }], { personaId })
      await svc.idle()

      expect(jobOf(id).failureKind).toBe('persona-session')
      expect(named(id).at(-1)).toEqual(['skipped', 'Harbor Desk'])
      expect(goneMarks()).toEqual([])
    })

    it('carries no Persona key on any event of a job with none', async () => {
      const svc = makeService(renders().renderPage)
      svc.enqueue([{ url: A, caseId }])
      await svc.idle()

      expect(events.map(({ type }) => type)).toEqual(['queued', 'received', 'stored'])
      for (const event of events) expect(event).not.toHaveProperty('personaLabel')
      expect(goneMarks()).toEqual([])
    })

    it('names it on the end of a job that fails while a restore has the database closed', async () => {
      const { renderPage, hold, fail, rendering } = renders()
      hold()
      const svc = makeService(renderPage)
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await vi.waitFor(() => expect(rendering).toEqual([A]))
      closeDatabase()
      fail(A, new Error('render broke'))
      await svc.idle()

      expect(named(id).at(-1)).toEqual(['failed', 'Harbor Desk'])
      expect(events.at(-1)).toMatchObject({ type: 'failed', error: 'render broke' })
    })
  })

  describe('held, retried and restored jobs', () => {
    it('renders a job held across a restart under its Persona once resumed', async () => {
      const id = randomUUID()
      backgroundJobRepo.insertQueuedJobs([
        { id, batchId: 'earlier', caseId, url: A, personaId, queuedAt: '2026-12-01T00:00:00.000Z' }
      ])
      const { renderPage, calls } = renders()
      const svc = makeService(renderPage)
      svc.recoverStoredJobs()
      svc.resume('earlier')
      await svc.idle()

      expect(calls).toEqual([{ url: A, personaId }])
      expect(listCaptures(caseId)[0]).toMatchObject({ personaId, personaLabel: 'Harbor Desk' })
      expect(jobOf(id)).toMatchObject({ state: 'stored', personaId })
    })

    it('renders a failed job under its Persona again when it is retried', async () => {
      let attempts = 0
      const calls: Array<string | undefined> = []
      const svc = makeService(async (url, opts) => {
        calls.push(opts.personaId)
        if (++attempts === 1) throw new Error('render broke')
        return page(url)
      })
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await svc.idle()
      expect(jobOf(id)).toMatchObject({ state: 'failed', personaId })

      expect(svc.retry({ jobId: id })).toEqual({ retried: 1 })
      await svc.idle()
      expect(calls).toEqual([personaId, personaId])
      expect(jobOf(id)).toMatchObject({ state: 'stored', attempts: 2, personaId })
      expect(listCaptures(caseId)[0]).toMatchObject({ personaId, personaLabel: 'Harbor Desk' })
    })

    it('writes a running job back with its Persona when the restored copy has no row for it', async () => {
      const backup = join(tempDir, 'backup.db')
      const { renderPage, hold, finish, rendering } = renders()
      hold()
      const svc = makeService(renderPage)
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      expect(rendering).toEqual([A])
      const live = jobOf(id)
      getDb().prepare('DELETE FROM background_jobs WHERE id = ?').run(id)
      getDb().exec(`VACUUM INTO '${backup}'`)

      const before = svc.beginRestore()
      closeDatabase()
      copyFileSync(backup, dbPath)
      await initDatabase(dbPath)
      svc.finishRestore(before)
      expect(jobOf(id)).toEqual(live)
      expect(live.personaId).toBe(personaId)

      finish(A)
      await svc.idle()
      expect(jobOf(id)).toMatchObject({ state: 'stored', personaId })
      expect(listCaptures(caseId)[0]).toMatchObject({ personaId, personaLabel: 'Harbor Desk' })
    })
  })

  describe('one render per Persona', () => {
    it('starts the second job under a Persona only after the first has ended', async () => {
      const { renderPage, hold, finish, rendering, calls } = renders()
      hold()
      const svc = makeService(renderPage)
      const { jobIds } = svc.enqueue(
        [
          { url: A, caseId },
          { url: B, caseId }
        ],
        { personaId }
      )
      await vi.waitFor(() => expect(rendering).toEqual([A]))
      // The second slot is free and the site differs: only the Persona holds the job back.
      expect(jobIds.map((id) => jobOf(id).state)).toEqual(['running', 'queued'])
      expect(svc.status()).toMatchObject({ running: 1, queued: 1, concurrency: 2 })

      finish(A)
      await vi.waitFor(() => expect(rendering).toEqual([B]))
      expect(jobOf(jobIds[0]).state).toBe('stored')
      finish(B)
      await svc.idle()
      expect(calls.map(({ url }) => url)).toEqual([A, B])
    })

    it('renders a job under one Persona beside one under another, and beside one under none', async () => {
      const other = createPersona({ label: 'Night Shift' }).id
      const { renderPage, hold, finish, rendering } = renders()
      hold()
      const svc = makeService(renderPage)
      svc.enqueue([{ url: A, caseId }], { personaId })
      svc.enqueue([{ url: B, caseId }], { personaId: other })
      await vi.waitFor(() => expect(rendering).toEqual([A, B]))
      finish(B)
      svc.enqueue([{ url: C, caseId }])
      await vi.waitFor(() => expect(rendering).toEqual([A, C]))
      finish(A)
      finish(C)
      await svc.idle()
      expect(listCaptures(caseId)).toHaveLength(3)
    })

    it("holds the Persona until a render the queue's own deadline gave up on has settled", async () => {
      const { renderPage, hold, finish, rendering, calls } = renders()
      hold()
      const svc = makeService(renderPage, { timeoutMs: 40 })
      const { jobIds } = svc.enqueue(
        [
          { url: A, caseId },
          { url: B, caseId }
        ],
        { personaId }
      )
      await vi.waitFor(() => expect(jobOf(jobIds[0]).state).toBe('failed'))
      // The first job has ended, and its render is still winding down on the session.
      expect(rendering).toEqual([A])
      expect(jobOf(jobIds[1]).state).toBe('queued')
      expect(calls).toHaveLength(1)

      finish(A)
      await vi.waitFor(() => expect(rendering).toEqual([B]))
      finish(B)
      await vi.waitFor(() => expect(jobOf(jobIds[1]).state).not.toBe('running'))
    })

    it('holds the Persona while its job stores the Capture, after the render has returned its page', async () => {
      let releaseStream: () => void = () => {}
      const streaming = new Promise<void>((resolve) => (releaseStream = resolve))
      let ingesting: () => void = () => {}
      const reachedIngest = new Promise<void>((resolve) => (ingesting = resolve))
      const calls: string[] = []
      const svc = makeService(async (url) => {
        calls.push(url)
        if (url !== A) return page(url)
        return page(url, {
          mhtmlStream: (async function* () {
            ingesting()
            await streaming
            yield Buffer.from(`mhtml-of-${url}`)
          })()
        })
      })
      const {
        jobIds: [first]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await reachedIngest

      // The render has settled, a slot is free and the site differs: only the running job holds
      // the Persona.
      const {
        jobIds: [second]
      } = svc.enqueue([{ url: B, caseId }], { personaId })
      expect(jobOf(second).state).toBe('queued')
      expect(calls).toEqual([A])

      releaseStream()
      await svc.idle()
      expect(calls).toEqual([A, B])
      expect([first, second].map((id) => jobOf(id).state)).toEqual(['stored', 'stored'])
    })
  })

  describe("a session a render could not reset (the consent blocker's undo failed)", () => {
    it('fails that job, then ends every later job under the Persona without rendering', async () => {
      const other = createPersona({ label: 'Night Shift' }).id
      const calls: Array<string | undefined> = []
      const svc = makeService(async (url, opts) => {
        calls.push(opts.personaId)
        if (calls.length === 1) throw new PersonaSessionUnusable(new Error('undo broke'))
        return page(url)
      })
      const {
        jobIds: [failed]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await svc.idle()
      expect(jobOf(failed)).toMatchObject({
        state: 'failed',
        failureKind: 'render',
        error: expect.stringContaining('Restart Birdbrain')
      })

      const {
        jobIds: [later]
      } = svc.enqueue([{ url: B, caseId }], { personaId })
      svc.retry({ jobId: failed })
      svc.enqueue([{ url: C, caseId }], { personaId: other })
      await svc.idle()

      const reason =
        "Harbor Desk's session could not be reset after an earlier render, so this attempt was stopped before it sent anything to the site. Restart Birdbrain to capture with Harbor Desk again."
      for (const id of [later, failed]) {
        expect(jobOf(id)).toMatchObject({
          state: 'skipped',
          failureKind: 'persona-session',
          error: reason
        })
      }
      // One render for the job that failed, none for the two refused, one for the other Persona.
      expect(calls).toEqual([personaId, other])
      expect(listCaptures(caseId).map(({ personaId: id }) => id)).toEqual([other])
    })
  })

  describe('deleting the Persona', () => {
    // What `persona:delete` hands the queue: the clear, which soft-deletes the row.
    const clear = vi.fn(async (id: string) => softDeletePersona(id))
    const stoppedForDelete =
      'This job was stopped because Harbor Desk was being deleted or was no longer in the database. Nothing was stored.'
    const skipReasonsOf = (id: string): Array<string | undefined> =>
      events
        .filter(({ type, jobId }) => type === 'skipped' && jobId === id)
        .map(({ skipReason }) => skipReason)

    beforeEach(() => {
      clear.mockClear()
    })

    it('stops a rendering job, waits for its render to end, and only then clears', async () => {
      const { renderPage, hold, rendering, calls } = renders()
      hold()
      const svc = makeService(renderPage)
      const {
        jobIds: [running, queued]
      } = svc.enqueue(
        [
          { url: A, caseId },
          { url: B, caseId }
        ],
        { personaId }
      )
      await vi.waitFor(() => expect(rendering).toEqual([A]))

      const order: string[] = []
      const deleted = svc.withPersonaStopped(personaId, async () => {
        order.push(`clear with ${rendering.length} rendering, job ${jobOf(running).state}`)
        expect(skipReasons()).toEqual([])
        // No job under the Persona starts while the session is cleared.
        await new Promise((resolve) => setTimeout(resolve, 20))
        order.push(`queued job ${jobOf(queued).state}`)
        return clear(personaId)
      })
      await expect(deleted).resolves.toBe(true)
      // Read as the delete resolves: the stopped job's end is already in its row.
      expect(jobOf(running)).toMatchObject({ state: 'cancelled', error: stoppedForDelete })
      await svc.idle()

      expect(order).toEqual(['clear with 0 rendering, job running', 'queued job queued'])
      expect(skipReasonsOf(running)).toEqual([stoppedForDelete])
      // The job that waited starts once the delete is done, and finds its Persona gone.
      expect(jobOf(queued)).toMatchObject({ state: 'skipped', failureKind: 'persona-gone' })
      expect(calls.map(({ url }) => url)).toEqual([A])
      expect(skipReasons()).toEqual([
        stoppedForDelete,
        'Harbor Desk was deleted, so this attempt was stopped before it sent anything to the site.'
      ])
      expect(listCaptures(caseId)).toEqual([])
      expect(getPersona(personaId)).toBeUndefined()
    })

    it('does not say the Persona was deleted when the deletion fails after it stopped the job', async () => {
      const { renderPage, hold, rendering } = renders()
      hold()
      const svc = makeService(renderPage)
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await vi.waitFor(() => expect(rendering).toEqual([A]))

      const failure = new Error('the session could not be cleared')
      await expect(svc.withPersonaStopped(personaId, () => Promise.reject(failure))).rejects.toBe(
        failure
      )
      await svc.idle()

      expect(jobOf(id)).toMatchObject({ state: 'cancelled', error: 'Cancelled' })
      expect(skipReasons()).toEqual(['Cancelled'])
      expect(getPersona(personaId)).toMatchObject({ id: personaId, label: 'Harbor Desk' })
      expect(listCaptures(caseId)).toEqual([])
    })

    it('runs the job that waited behind the stopped one when the deletion fails', async () => {
      const { renderPage, hold, finish, rendering } = renders()
      hold()
      const svc = makeService(renderPage)
      const {
        jobIds: [stopped, waiting]
      } = svc.enqueue(
        [
          { url: A, caseId },
          { url: B, caseId }
        ],
        { personaId }
      )
      await vi.waitFor(() => expect(rendering).toEqual([A]))

      const failure = new Error('the profiles could not be removed')
      await expect(
        svc.withPersonaStopped(personaId, async () => {
          expect(jobOf(waiting).state).toBe('queued')
          throw failure
        })
      ).rejects.toBe(failure)

      await vi.waitFor(() => expect(rendering).toEqual([B]))
      finish(B)
      await svc.idle()
      expect(jobOf(stopped)).toMatchObject({ state: 'cancelled', error: 'Cancelled' })
      expect(jobOf(waiting)).toMatchObject({ state: 'stored', personaId })
      expect(listCaptures(caseId)).toMatchObject([
        { url: B, personaId, personaLabel: 'Harbor Desk' }
      ])
    })

    // The second call waits for the job the first one stopped, and that job for the first deletion.
    it('settles two overlapping deletions of a rendering Persona when the first one fails', async () => {
      const { renderPage, hold, rendering } = renders()
      hold()
      const svc = makeService(renderPage)
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await vi.waitFor(() => expect(rendering).toEqual([A]))

      const failure = new Error('the profiles could not be removed')
      const first = svc.withPersonaStopped(personaId, () => Promise.reject(failure))
      const second = svc.withPersonaStopped(personaId, () => clear(personaId))
      await expect(first).rejects.toBe(failure)
      await expect(second).resolves.toBe(true)
      await svc.idle()

      expect(jobOf(id)).toMatchObject({ state: 'cancelled', error: 'Cancelled' })
      expect(skipReasons()).toEqual(['Cancelled'])
      expect(getPersona(personaId)).toBeUndefined()
    })

    it('counts a cancel of the stopped job and refuses its retry while the deletion runs', async () => {
      const { renderPage, hold, rendering, calls } = renders()
      hold()
      const svc = makeService(renderPage)
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await vi.waitFor(() => expect(rendering).toEqual([A]))

      const answers: unknown[] = []
      await svc.withPersonaStopped(personaId, async () => {
        answers.push(svc.cancel({ jobId: id }), svc.retry({ jobId: id }))
        return clear(personaId)
      })
      await svc.idle()

      expect(answers).toEqual([{ cancelled: 1, refused: 0 }, { retried: 0 }])
      expect(jobOf(id)).toMatchObject({ state: 'cancelled', error: stoppedForDelete })
      expect(skipReasons()).toEqual([stoppedForDelete])
      expect(calls).toHaveLength(1)
    })

    it('lets a job whose render had returned its page store its Capture with the stamp first', async () => {
      let releaseStream: () => void = () => {}
      const streaming = new Promise<void>((resolve) => (releaseStream = resolve))
      let ingesting: () => void = () => {}
      const reachedIngest = new Promise<void>((resolve) => (ingesting = resolve))
      const svc = makeService(async (url) =>
        page(url, {
          mhtmlStream: (async function* () {
            ingesting()
            await streaming
            yield Buffer.from(`mhtml-of-${url}`)
          })()
        })
      )
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await reachedIngest

      let cleared = false
      const deleted = svc.withPersonaStopped(personaId, async () => {
        cleared = true
        return clear(personaId)
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(cleared).toBe(false)
      releaseStream()
      await deleted

      expect(jobOf(id)).toMatchObject({ state: 'stored', personaId })
      expect(listCaptures(caseId)[0]).toMatchObject({ personaId, personaLabel: 'Harbor Desk' })
    })

    it('keeps the plain cancel wording for a job the Operator cancelled before the delete', async () => {
      const { renderPage, hold, rendering } = renders()
      hold()
      const svc = makeService(renderPage)
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await vi.waitFor(() => expect(rendering).toEqual([A]))
      expect(svc.cancel({ jobId: id })).toEqual({ cancelled: 1, refused: 0 })
      await svc.withPersonaStopped(personaId, () => clear(personaId))
      expect(jobOf(id)).toMatchObject({ state: 'cancelled', error: 'Cancelled' })
    })

    it("waits for a render the queue's own deadline gave up on, and only then clears", async () => {
      const { renderPage, hold, finish, rendering } = renders()
      hold()
      const svc = makeService(renderPage, { timeoutMs: 40 })
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await vi.waitFor(() => expect(jobOf(id).state).toBe('failed'))
      // The job has ended, and its render is still winding down on the session.
      expect(rendering).toEqual([A])

      const order: string[] = []
      const deleted = svc.withPersonaStopped(personaId, async () => {
        order.push(`clear with ${rendering.length} rendering`)
        return clear(personaId)
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(order).toEqual([])

      finish(A)
      await expect(deleted).resolves.toBe(true)
      expect(order).toEqual(['clear with 0 rendering'])
      expect(jobOf(id)).toMatchObject({ state: 'failed', failureKind: 'timeout' })
    })

    it('leaves a job whose render had already ended to end as that render does', async () => {
      let ended = false
      let fail: (err: Error) => void = () => {}
      // As the renderer at its deadline: it says the render will return no page, then winds down.
      const svc = makeService(async (_url, opts) => {
        opts.onEnd?.()
        ended = true
        return new Promise<RenderedPage>((_resolve, reject) => (fail = reject))
      })
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await vi.waitFor(() => expect(ended).toBe(true))

      const deleted = svc.withPersonaStopped(personaId, () => clear(personaId))
      fail(new RecaptureTimeout(40))
      await expect(deleted).resolves.toBe(true)

      expect(jobOf(id)).toMatchObject({
        state: 'failed',
        failureKind: 'timeout',
        error: 'Timed out after 0.04 s'
      })
      expect(clear).toHaveBeenCalledTimes(1)
    })

    it('holds the Persona until the last of two overlapping deletes is done', async () => {
      const { renderPage, calls } = renders()
      const svc = makeService(renderPage)
      const release: Array<() => void> = []
      const held = (): Promise<void> => new Promise((resolve) => release.push(resolve))
      const first = svc.withPersonaStopped(personaId, async () => {
        await held()
        return false
      })
      const second = svc.withPersonaStopped(personaId, async () => {
        await held()
        return clear(personaId)
      })
      const {
        jobIds: [id]
      } = svc.enqueue([{ url: A, caseId }], { personaId })
      await vi.waitFor(() => expect(release).toHaveLength(2))

      release[0]()
      await expect(first).resolves.toBe(false)
      // The second delete is still clearing the session.
      expect(jobOf(id).state).toBe('queued')
      expect(calls).toEqual([])

      release[1]()
      await expect(second).resolves.toBe(true)
      await svc.idle()
      expect(jobOf(id)).toMatchObject({ state: 'skipped', failureKind: 'persona-gone' })
      expect(calls).toEqual([])
    })

    it('releases the Persona when the clear fails, and clears a Persona with no job at once', async () => {
      const { renderPage, calls } = renders()
      const svc = makeService(renderPage)
      await expect(
        svc.withPersonaStopped(personaId, async () => {
          throw new Error('clear broke')
        })
      ).rejects.toThrow('clear broke')
      svc.enqueue([{ url: A, caseId }], { personaId })
      await svc.idle()
      expect(calls).toEqual([{ url: A, personaId }])
    })
  })
})
