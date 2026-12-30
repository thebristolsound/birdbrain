import { readFileSync, statSync } from 'fs'
import { extname } from 'path'
import { z } from 'zod'
import type { McpServer } from '@modelcontextprotocol/server'
import { verifyCapture } from '@main/services/captureLifecycle'
import { defaultCaptureStore } from '@main/services/captureStore'
import { getCapture } from '@main/services/db/captureRepo'
import { getCase } from '@main/services/db/caseRepo'
import { getExhibit } from '@main/services/db/exhibitRepo'
import { getCaseInventory, getManifestSnapshot, verifyExhibit } from '@main/services/exhibits'
import type { InventoryRow } from '@shared/types'
import { readOperatorName } from '../config'
import {
  MAX_IMAGE_BYTES,
  READ_ONLY,
  failure,
  json,
  page,
  pageInput,
  storedFilePath
} from '../results'
import {
  WITHHELD_MARK,
  WITHHELD_RULE,
  isWithheld,
  refuseContent,
  withheldIn,
  withoutTitle
} from '../withheld'

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp'
}
const TEXT_TYPES = new Set(['.txt', '.md', '.csv', '.json', '.html', '.htm', '.xml', '.eml'])

// A Capture's Exhibit is named by its page title, so a withheld one is named by its address. An
// uploaded file keeps its file name.
function inventoryRow(row: InventoryRow, withheld: ReadonlySet<string>) {
  if (row.entity !== 'exhibit' || !withheld.has(row.id)) return row
  const name = row.kind === 'capture' ? (getCapture(row.id)?.url ?? null) : row.name
  return { ...row, name, ...WITHHELD_MARK }
}

export function registerCustodyTools(server: McpServer, userDataPath: string): void {
  server.registerTool(
    'list_exhibits',
    {
      description:
        "A Case's Exhibit inventory: every Capture and uploaded file with its Exhibit " +
        'Number, content hash and Derived Files, plus files still in the Staging Pool ' +
        `(not yet anchored in the manifest). ${WITHHELD_RULE}`,
      inputSchema: z.object({ caseId: z.string() }),
      annotations: READ_ONLY
    },
    ({ caseId }) => {
      const withheld = withheldIn(caseId)
      const { rows, ...inventory } = getCaseInventory(
        caseId,
        defaultCaptureStore,
        readOperatorName(userDataPath)
      )
      return json({ ...inventory, rows: rows.map((row) => inventoryRow(row, withheld)) })
    }
  )

  server.registerTool(
    'get_exhibit_file',
    {
      description:
        'The stored file of a non-Capture Exhibit: images inline, text paged, anything ' +
        'else (PDF, archives) as its metadata and path on disk. Use the capture tools for ' +
        `a Capture Exhibit. ${WITHHELD_RULE}`,
      inputSchema: z.object({ exhibitId: z.string(), ...pageInput }),
      annotations: READ_ONLY
    },
    ({ exhibitId, offset, length }) => {
      const exhibit = getExhibit(exhibitId)
      if (!exhibit) return failure(`No Exhibit with id ${exhibitId}`)
      if (isWithheld(exhibitId)) return refuseContent(exhibitId)
      if (exhibit.kind === 'capture') {
        return failure(`Exhibit ${exhibitId} is a Capture; use get_capture_text or get_capture`)
      }
      if (!exhibit.path) return failure(`Exhibit ${exhibitId} records no stored file`)
      const path = storedFilePath(exhibit.path)
      const ext = extname(exhibit.name || exhibit.path).toLowerCase()
      const mimeType = IMAGE_TYPES[ext]
      if (mimeType && statSync(path).size <= MAX_IMAGE_BYTES) {
        return {
          content: [{ type: 'image', data: readFileSync(path).toString('base64'), mimeType }]
        }
      }
      if (TEXT_TYPES.has(ext)) {
        return json({ ...exhibit, ...page(readFileSync(path, 'utf-8'), offset, length) })
      }
      return json({ ...exhibit, absolutePath: path, inline: false })
    }
  )

  server.registerTool(
    'get_manifest',
    {
      description:
        "This installation's own signed, hash-chained custody manifest for a Case: its " +
        'entries, the chain verdict and the key that applies to each segment. No ' +
        'segments are listed when the chain does not verify. Entries older than per-entry ' +
        'signing carry no signature. In a Shared Case other ' +
        "members' manifests are not read here and the verdict does not cover them; " +
        "verify_exhibit checks each Exhibit against its author's manifest. The verdict " +
        '"unsupported" means this build cannot read a newer entry, never tampering.',
      inputSchema: z.object({ caseId: z.string() }),
      annotations: READ_ONLY
    },
    // The id goes into a path, so only a Case the database holds reaches it.
    ({ caseId }) => {
      const found = getCase(caseId)
      if (!found) return failure(`No Case with id ${caseId}`)
      return json(getManifestSnapshot(found.id))
    }
  )

  server.registerTool(
    'verify_capture',
    {
      description:
        'Re-hash a Capture and check it against the signed manifest. A "verified" result with ' +
        'no manifestIndex means that the database records no Manifest Entry for the Capture, ' +
        'and the integrity check did not look for one: only the stored page was checked, ' +
        'against the hash in the database. The page text and the screenshot are checked only ' +
        'when the Manifest Entry holds their hashes. Reports integrity ' +
        '(verified, tampered, missing, chain-broken, legacy, verifier-too-old) and trusted ' +
        'time (rfc3161, pending, none) as separate axes. Records nothing.',
      inputSchema: z.object({ captureId: z.string() }),
      annotations: READ_ONLY
    },
    async ({ captureId }) => {
      const result = await verifyCapture(captureId, defaultCaptureStore, { record: false })
      return json(withoutTitle(result, isWithheld(captureId)))
    }
  )

  server.registerTool(
    'verify_exhibit',
    {
      description:
        'Verify any Exhibit, including uploaded files and Derived Files, against the ' +
        'signed manifest. A Capture Exhibit carries the verify_capture result. Records ' +
        'nothing.',
      inputSchema: z.object({ caseId: z.string(), exhibitId: z.string() }),
      annotations: READ_ONLY
    },
    async ({ caseId, exhibitId }) => {
      const result = await verifyExhibit(caseId, exhibitId, defaultCaptureStore, { record: false })
      if (!withheldIn(caseId).has(exhibitId)) return json(result)
      const { capture, ...verification } = result
      return json({
        ...verification,
        ...WITHHELD_MARK,
        ...(capture ? { capture: withoutTitle(capture, true) } : {})
      })
    }
  )
}
