import { join } from 'path'
import { ManifestEntrySchema } from '@shared/schemas'
import { getInstallationIdIfSet } from '@main/services/installationId'
import { logger } from '@main/services/logger'
import { ident } from '@main/services/logSafe'
import { readManifestSnapshot, readMemberChainText } from '@main/services/manifest'
import type { CaseMember } from '@shared/types'

/**
 * When a member left the Case: the time of the `member-revoke` entry the roster names, read from
 * the Owner's chain as this replica holds it. Null for a member with access, and when no Owner's
 * chain here holds the entry, so a date is never made up.
 */
export function memberLeftAt(
  member: CaseMember,
  members: readonly CaseMember[],
  storageRoot: string
): string | null {
  if (member.revokedAtIndex === null) return null
  const owner = members.find((m) => m.role === 'owner')
  if (!owner) return null
  const caseDir = join(storageRoot, member.caseId)
  let chain: string
  try {
    chain =
      owner.installationId === getInstallationIdIfSet()
        ? readManifestSnapshot(caseDir).jsonl.toString('utf-8')
        : readMemberChainText(caseDir, owner.installationId)
  } catch (err) {
    // The annotations load without the date.
    logger.warn('sharing', 'sharing.member_left_unreadable', { caseId: ident(member.caseId) }, err)
    return null
  }
  // Read again after every save, so only the few lines that can be the entry are parsed.
  for (const line of chain.split('\n')) {
    if (!line.includes('member-revoke')) continue
    const { data: entry } = ManifestEntrySchema.safeParse(parseLine(line))
    if (
      entry?.type === 'member-revoke' &&
      entry.index === member.revokedAtIndex &&
      entry.memberInstallationId === member.installationId
    ) {
      return entry.timestamp
    }
  }
  return null
}

// A torn line is no entry, as the manifest's own lenient read has it.
function parseLine(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}
