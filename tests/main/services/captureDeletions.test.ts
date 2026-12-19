import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import type { CaptureStore } from '@main/services/captureStore'
import { captureDeletions } from '@main/services/captureDeletions'

// Who deleted each Capture of a Case, for the Notes banner over a pin note it kept (#2540): read
// from this installation's chain and each member chain beside it, never from a lineage chain.

function deletion(captureId: string, operatorName: string, timestamp: string, caseId = 'case-1') {
  return {
    type: 'deletion',
    captureId,
    caseId,
    timestamp,
    contentHash: 'h',
    operatorId: 'op',
    operatorName,
    toolVersion: '1.0.0',
    index: 1,
    prevHash: 'p',
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    entryHash: 'e'
  }
}

const lines = (...entries: object[]) => entries.map((e) => JSON.stringify(e)).join('\n') + '\n'

describe('captureDeletions', () => {
  let dir: string
  let store: CaptureStore
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-capture-deletions-'))
    mkdirSync(join(dir, 'case-1'))
    store = { caseDir: (caseId: string) => join(dir, caseId) } as unknown as CaptureStore
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('reads the deletions of this installation and of each member', () => {
    writeFileSync(
      join(dir, 'case-1', 'manifest.jsonl'),
      lines({ type: 'capture', captureId: 'cap-0' }, deletion('cap-1', 'R. Vance', '2026-12-12'))
    )
    writeFileSync(
      join(dir, 'case-1', 'manifest.member-b.jsonl'),
      lines(deletion('cap-2', 'J. Lind', '2026-12-13T09:00:00.000Z'))
    )
    expect(captureDeletions('case-1', store)).toEqual([
      { captureId: 'cap-1', operatorName: 'R. Vance', timestamp: '2026-12-12' },
      { captureId: 'cap-2', operatorName: 'J. Lind', timestamp: '2026-12-13T09:00:00.000Z' }
    ])
  })

  it("keeps the first record of a deletion, and leaves out another Case's and a lineage chain's", () => {
    writeFileSync(
      join(dir, 'case-1', 'manifest.jsonl'),
      lines(
        deletion('cap-1', 'R. Vance', '2026-12-12'),
        deletion('cap-1', 'Later', '2026-12-14'),
        deletion('cap-3', 'Elsewhere', '2026-12-12', 'case-9')
      )
    )
    mkdirSync(join(dir, 'case-1', 'lineage', 'case-0'), { recursive: true })
    writeFileSync(
      join(dir, 'case-1', 'lineage', 'case-0', 'manifest.member-c.jsonl'),
      lines(deletion('cap-4', 'Source', '2026-10-01'))
    )
    expect(captureDeletions('case-1', store)).toEqual([
      { captureId: 'cap-1', operatorName: 'R. Vance', timestamp: '2026-12-12' }
    ])
  })

  it('gives nothing for a Case with no chain written yet', () => {
    expect(captureDeletions('case-2', store)).toEqual([])
  })
})
