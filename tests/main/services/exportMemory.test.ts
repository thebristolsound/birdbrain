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

// The export's peak memory stays well below the size of the package it writes (#932). The
// measure is Linux's high-water mark of this process's resident memory, restarted just before
// the export, so a peak the process reached earlier is not counted as the export's.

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
    const MiB = 1024 * 1024
    const chunk = Buffer.alloc(MiB, 0x61)
    function* page(n: number): Generator<Buffer> {
      yield Buffer.from(`<html>${n}</html>`)
      for (let i = 0; i < 32; i++) yield chunk
    }
    for (let n = 0; n < 4; n++) await ingestLargePage(caseId, n, page(n))
    const outputPath = join(tempDir, 'memory.zip')

    restartPeakResident()
    const residentBefore = residentBytes('VmRSS')
    await generateReport(
      caseId,
      streamedExportOptions(outputPath, { auditTrail: false }),
      lifecycle
    )
    // VmHWM is at least the memory resident at any moment since the restart, so this is at
    // least the most the export grew by; a restart that did nothing would make it larger.
    const grewBytes = residentBytes('VmHWM') - residentBefore

    const packageBytes = statSync(outputPath).size
    expect(packageBytes).toBeGreaterThan(4 * 32 * MiB)
    expect(grewBytes).toBeLessThan(packageBytes / 3)
  })
})
