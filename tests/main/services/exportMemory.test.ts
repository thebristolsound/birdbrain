import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { closeDatabase } from '@main/services/db/core'
import type { CaptureLifecycle } from '@main/services/captureLifecycle'
import { generateReport } from '@main/services/export'
import {
  ingestLargePage,
  openStreamedExportCase,
  streamedExportOptions
} from '../../helpers/streamedExportCase'

// The export's peak memory stays well below the size of the file it writes, for page archives
// (#932) and for the screenshots the report and a Working Copy show (#2304). The measure is
// Linux's high-water mark of this process's resident memory, restarted just before the export,
// so a peak the process reached earlier is not counted as the export's.

// One memory figure of this process, in bytes: VmRSS is what is resident now, VmHWM the most
// that has been resident since the mark was last restarted.
const residentBytes = (field: 'VmRSS' | 'VmHWM'): number => {
  const line = new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm').exec(
    readFileSync('/proc/self/status', 'utf-8')
  )
  if (!line) throw new Error(`/proc/self/status has no ${field} line`)
  return Number(line[1]) * 1024
}

// Writing 5 to clear_refs restarts VmHWM from the memory resident now.
const restartPeakResident = (): void => writeFileSync('/proc/self/clear_refs', '5')

// The most the process grew by while `work` ran.
async function growthDuring(work: () => Promise<void>): Promise<number> {
  restartPeakResident()
  const residentBefore = residentBytes('VmRSS')
  await work()
  // VmHWM is at least the memory resident at any moment since the restart, so this is at
  // least the most the export grew by; a restart that did nothing would make it larger.
  return residentBytes('VmHWM') - residentBefore
}

const MiB = 1024 * 1024
const onLinux = it.runIf(process.platform === 'linux')

describe('streamed export memory', () => {
  let tempDir: string
  let caseId: string
  let lifecycle: CaptureLifecycle

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'bb-export-memory-'))
    ;({ caseId, lifecycle } = await openStreamedExportCase(tempDir))
  })

  afterEach(() => {
    closeDatabase()
    rmSync(tempDir, { recursive: true, force: true })
  })

  onLinux('holds a small part of the package in memory while it writes it', async () => {
    // Four 32 MiB page archives, streamed into the Case so ingest never holds one whole.
    const chunk = Buffer.alloc(MiB, 0x61)
    function* page(n: number): Generator<Buffer> {
      yield Buffer.from(`<html>${n}</html>`)
      for (let i = 0; i < 32; i++) yield chunk
    }
    for (let n = 0; n < 4; n++) await ingestLargePage(caseId, n, page(n))
    const outputPath = join(tempDir, 'memory.zip')

    const grewBytes = await growthDuring(() =>
      generateReport(caseId, streamedExportOptions(outputPath, { auditTrail: false }), lifecycle)
    )

    const packageBytes = statSync(outputPath).size
    expect(packageBytes).toBeGreaterThan(4 * 32 * MiB)
    expect(grewBytes).toBeLessThan(packageBytes / 3)
  })

  onLinux.each([
    ['an Evidence Package', { format: 'zip', exportClass: 'evidence' }],
    ['a Working Copy', { format: 'zip', exportClass: 'working-copy' }],
    ['an HTML report on its own', { format: 'html', exportClass: 'evidence' }]
  ] as const)('holds a small part of the screenshots in memory for %s', async (_, form) => {
    // One buffer refilled for each Capture, so ingest leaves no screenshot in memory to be reused.
    const screenshot = Buffer.alloc(16 * MiB)
    for (let n = 0; n < 8; n++) {
      await ingestLargePage(caseId, n, Buffer.from(`<html>${n}</html>`), screenshot.fill(0x61 + n))
    }
    const outputPath = join(tempDir, `memory.${form.format}`)

    // The choices the export dialog starts with: screenshots shown, with annotations drawn in.
    const grewBytes = await growthDuring(() =>
      generateReport(
        caseId,
        streamedExportOptions(
          outputPath,
          { auditTrail: false, screenshots: true, annotations: 'burned' },
          form
        ),
        lifecycle
      )
    )

    const writtenBytes = statSync(outputPath).size
    expect(writtenBytes).toBeGreaterThan(8 * 16 * MiB)
    expect(grewBytes).toBeLessThan(writtenBytes / 3)
  })
})
