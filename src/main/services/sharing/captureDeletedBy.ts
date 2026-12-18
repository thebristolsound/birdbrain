import { join } from 'path'
import { listCaseMembers } from '@main/services/db/caseMemberRepo'
import { deletedCaptureCase } from '@main/services/db/workingRowRepo'
import { getInstallationIdIfSet } from '@main/services/installationId'
import { readMemberChainText } from '@main/services/manifest'
import { storedEntries } from '@main/services/sharing/entryAcceptance'

export interface CaptureDeletion {
  // The name of the member whose chain records the deletion, as the Members screen shows it. Null
  // when no other member's chain records one: this copy deleted the Capture itself.
  deletedBy: string | null
}

/**
 * Who deleted a Capture of a Shared Case that this database no longer holds, or null when it holds
 * no record of the Capture's deletion. Read from the member chains held here, so it writes
 * nothing and also answers for a Capture deleted before this was asked.
 */
export function captureDeletion(captureId: string, storageRoot: string): CaptureDeletion | null {
  const caseId = deletedCaptureCase(captureId)
  if (caseId === undefined) return null
  const self = getInstallationIdIfSet()
  const caseDir = join(storageRoot, caseId)
  for (const member of listCaseMembers(caseId)) {
    if (member.installationId === self) continue
    let text: string
    try {
      text = readMemberChainText(caseDir, member.installationId)
    } catch {
      // A roster id that cannot name a chain file has no chain here to read.
      continue
    }
    const deletion = storedEntries(Buffer.from(text, 'utf-8')).find(
      (entry) => entry.type === 'deletion' && entry.captureId === captureId
    )
    if (deletion) return { deletedBy: member.operatorName }
  }
  return { deletedBy: null }
}
