import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { initDatabase, closeDatabase, getDb } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { insertCapture, deleteCapture } from '@main/services/db/captureRepo'
import { upsertCaseMember } from '@main/services/db/caseMemberRepo'
import {
  getInstallationId,
  initInstallationId,
  resetInstallationId
} from '@main/services/installationId'
import { captureDeletion } from '@main/services/sharing/captureDeletedBy'

const MEMBER = '7f9c2e1a-4b3d-4c8e-9a1f-2d6b8e0c5a47'

describe('captureDeletion', () => {
  let dir: string
  let storageRoot: string
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'birdbrain-deleted-by-'))
    storageRoot = join(dir, 'storage')
    resetInstallationId()
    initInstallationId(dir)
    await initDatabase(':memory:')
  })
  afterEach(() => {
    closeDatabase()
    resetInstallationId()
    rmSync(dir, { recursive: true, force: true })
  })

  // A Capture of a Case this installation owns, with one other member, deleted as a Shared Case's
  // deletion records it.
  function deletedCapture() {
    const c = createCase({ name: 'C' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://example.com',
      title: 'Example',
      hash: 'abc',
      timestamp: '2026-12-01T00:00:00.000Z'
    })
    const member = (installationId: string, operatorName: string, addedAtIndex: number) =>
      upsertCaseMember({
        caseId: c.id,
        installationId,
        publicKeyPem: `key-${addedAtIndex}`,
        memberCode: addedAtIndex === 0 ? 'OW' : 'RV',
        operatorName,
        nodeId: `node-${addedAtIndex}`,
        role: addedAtIndex === 0 ? 'owner' : 'member',
        addedAtIndex,
        revokedAtIndex: null
      })
    member(getInstallationId(), 'This Operator', 0)
    member(MEMBER, 'R. Vance', 1)
    deleteCapture(cap.id)
    getDb().prepare('INSERT INTO deleted_captures (id, case_id) VALUES (?, ?)').run(cap.id, c.id)
    return cap
  }

  // Writes the member's chain with one deletion of `captureId` in it.
  function memberChainDeletes(caseId: string, captureId: string) {
    const entry = {
      type: 'deletion',
      captureId,
      caseId,
      timestamp: '2026-12-02T00:00:00.000Z',
      contentHash: 'a'.repeat(64),
      operatorId: MEMBER,
      operatorName: 'R. Vance',
      toolVersion: '1.0.0',
      index: 0,
      prevHash: '0'.repeat(64),
      schemaVersion: 8,
      entryHash: 'b'.repeat(64)
    }
    mkdirSync(join(storageRoot, caseId), { recursive: true })
    writeFileSync(
      join(storageRoot, caseId, `manifest.${MEMBER}.jsonl`),
      `${JSON.stringify(entry)}\n`
    )
  }

  it('names the member whose chain deleted the Capture', () => {
    const cap = deletedCapture()
    memberChainDeletes(cap.caseId, cap.id)
    expect(captureDeletion(cap.id, storageRoot)).toEqual({ deletedBy: 'R. Vance' })
  })

  it('names nobody when no other member chain records the deletion', () => {
    const cap = deletedCapture()
    expect(captureDeletion(cap.id, storageRoot)).toEqual({ deletedBy: null })
  })

  it('names nobody for a deletion of another Capture', () => {
    const cap = deletedCapture()
    memberChainDeletes(cap.caseId, 'another-capture')
    expect(captureDeletion(cap.id, storageRoot)).toEqual({ deletedBy: null })
  })

  it('answers null for a Capture with no record of its deletion', () => {
    const c = createCase({ name: 'Held' })
    const cap = insertCapture({
      caseId: c.id,
      url: 'https://example.com',
      title: 'Example',
      hash: 'abc',
      timestamp: '2026-12-01T00:00:00.000Z'
    })
    expect(captureDeletion(cap.id, storageRoot)).toBeNull()
    expect(captureDeletion('no-such-capture', storageRoot)).toBeNull()
  })
})
