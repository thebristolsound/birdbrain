import { existsSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { pathToFileURL } from 'url'
import type { CaptureDeleteResult, SelfTestResult } from '@shared/ipc'
import type { Capture } from '@shared/types'
import type { EntryTimeLimit } from '@shared/verify/entryTimeLimits'
import { safeFilename } from '@shared/safeFilename'
import * as captureRepo from '@main/services/db/captureRepo'
import * as exhibitRepo from '@main/services/db/exhibitRepo'
import * as selectorRepo from '@main/services/db/selectorRepo'
import * as annotations from '@main/services/annotations'
import { planAnnotations } from '@main/services/reportAnnotations'
import { captureDeletion } from '@main/services/sharing/captureDeletedBy'
import { defaultCaptureStore } from '@main/services/captureStore'
import { readCaptureLinks } from '@main/services/captureLinks'
import { MHTML_PARTS_LIMITS, readMhtmlParts } from '@main/services/mhtmlParts'
import type { MhtmlPartsReader } from '@main/services/mhtmlPartsClient'
import {
  readBackgroundPersonaLabel,
  readCaptureMethodFacts,
  readCaptureTimeLimit
} from '@main/services/captureMethodFacts'
import { renderCapturePdf } from '@main/services/pdfExport'
import { getThumbnail } from '@main/services/thumbnails'
import { getCaptureServerPort } from '@main/services/captureServer'
import { getServerToken } from '@main/services/serverToken'
import { readManifestSnapshot, readSharedCaseSnapshot } from '@main/services/manifest'
import { getStorageRoot } from '@main/services/storage'
import { resolveTrustedTime, type TrustedTimeResult } from '@main/services/trustedTime'
import {
  BatchCrossCaseError,
  UnconfirmedExhibitIdError,
  type CaptureLifecycle
} from '@main/services/captureLifecycle'
import { OperatorNameRequiredError } from '@main/services/operatorName'
import { logger } from '@main/services/logger'
import { channel, ident } from '@main/services/logSafe'
import { IpcFailure } from '@main/ipcWrap'
import { snapshotSameCase, validateBatchPayload } from '@main/ipc/batchPayload'
import type { IpcHandlers } from '@main/ipc/handlers'
import type { OpenExternal, SaveDialog } from '@main/ipc/ports'

// Self-test fetches must fail fast when the capture server is down. Without an
// explicit timeout they inherit undici's 10s default, which on platforms whose
// loopback drops (rather than refuses) SYNs to unbound ports — e.g. WSL2 — hangs
// long enough to blow past test/UI deadlines.
const SELF_TEST_TIMEOUT_MS = 2000

// The self-tests report on *this process's* capture server, so they resolve the
// port from the live listener and refuse to probe at all when there is none.
// Probing the CAPTURE_SERVER_PORT constant instead meant any HTTP responder on
// 19845 was read as our server. Reaching that misread takes a process that
// registers these handlers with no server of its own — in the app there is
// none, because startup awaits startCaptureServer before any window exists and
// a startup failure exits; it is the unit-test process, which is where #462 was
// observed: a Birdbrain on the WSL2 Windows host, its listener invisible to
// `ss` inside the distro, answered the unauthenticated /api/status and took the
// pipeline test's POST. Resolving the port removes the dependency on that
// ordering rather than relying on it.
const SERVER_NOT_RUNNING_MSG = 'Capture server is not running'

export interface CapturePorts {
  dialog: SaveDialog
  shell: OpenExternal
  captureLifecycle: Pick<CaptureLifecycle, 'delete' | 'deleteMany' | 'duplicate' | 'verify'>
  mhtmlParts: MhtmlPartsReader
}

type CaptureChannel =
  | 'captures:list'
  | 'captures:get'
  | 'captures:delete'
  | 'captures:deleteMany'
  | 'captures:duplicate'
  | 'captures:setFavoriteMany'
  | 'captures:countsByCase'
  | 'captures:download'
  | 'captures:downloadPdf'
  | 'captures:downloadScreenshot'
  | 'captures:openExternal'
  | 'captures:testPipeline'
  | 'captures:testHttp'
  | 'captures:getContent'
  | 'captures:getThumbnail'
  | 'captures:matchingSelectorsForCase'
  | 'captures:toggleFavorite'
  | 'captures:isFavorite'
  | 'captures:listFavorites'
  | 'captures:getMhtmlUrl'
  | 'captures:getHtmlUrl'
  | 'captures:getLinks'
  | 'captures:listMhtmlParts'
  | 'captures:getMethodFacts'
  | 'captures:trustedTime'
  | 'captures:verify'
  | 'annotations:get'
  | 'annotations:save'
  | 'annotations:delete'
  | 'annotations:upsertPin'
  | 'annotations:deletePin'
  | 'annotations:restorePin'

// Called when `resolveTrustedTime` answers 'none', and fails when that is for want of evidence
// (#457): a Case manifest that is absent or holds no entry, or one where no `capture` entry records
// the Capture's bytes, which Verify reports as not anchored. An `exhibit` entry over the same bytes
// records an imported file, not the Capture. Another member's Capture is recorded in their chain,
// so the chains the Shared Case walk accepted count too. As in Verify, a row with no manifest index
// is from before the chain and needs no entry.
function assertManifestNamesCapture(caseDir: string, capture: Capture): void {
  const manifest = readManifestSnapshot(caseDir)
  if (manifest.entries.length === 0) {
    throw new IpcFailure('The Case manifest is missing or holds no entry', 'MANIFEST_EMPTY')
  }
  if (capture.manifestIndex === undefined) return
  const names = ({ type, contentHash }: Record<string, unknown>): boolean =>
    type === 'capture' && contentHash === capture.hash
  if (manifest.entries.some(names)) return
  const accepted = readSharedCaseSnapshot(caseDir, manifest).verification?.entries.values() ?? []
  for (const entries of accepted) if (entries.some(names)) return
  throw new IpcFailure('No Manifest Entry names this Capture', 'CAPTURE_NOT_IN_MANIFEST')
}

export function captureHandlers({
  dialog,
  shell,
  captureLifecycle,
  mhtmlParts
}: CapturePorts): IpcHandlers<CaptureChannel> {
  return {
    // Captures
    'captures:list': (_, caseId) => captureRepo.listCaptures(caseId),
    'captures:get': (_, id) => captureRepo.getCapture(id),
    'captures:delete': async (_, id): Promise<CaptureDeleteResult> => {
      try {
        return (await captureLifecycle.delete(id)) ? { deleted: true } : { deleted: false }
      } catch (err) {
        if (err instanceof OperatorNameRequiredError) {
          return { deleted: false, reason: 'operator_name_required' }
        }
        if (err instanceof UnconfirmedExhibitIdError) {
          return { deleted: false, reason: 'unconfirmed_id' }
        }
        throw err
      }
    },
    'captures:deleteMany': async (_, payload) => {
      const { caseId, captureIds } = validateBatchPayload(payload)
      try {
        return await captureLifecycle.deleteMany(caseId, captureIds)
      } catch (err) {
        if (err instanceof BatchCrossCaseError) {
          throw new IpcFailure(err.message, 'BATCH_CROSS_CASE')
        }
        throw err
      }
    },
    'captures:duplicate': (_, id) => captureLifecycle.duplicate(id),
    'captures:setFavoriteMany': (_, payload) => {
      const { caseId, captureIds } = validateBatchPayload(payload)
      if (typeof payload.favorite !== 'boolean') {
        throw new IpcFailure('Invalid batch payload', 'INVALID_BATCH_PAYLOAD')
      }
      const ids = snapshotSameCase(caseId, captureIds).map((c) => c.id)
      return { affected: captureRepo.setFavoriteMany(ids, payload.favorite) }
    },
    'captures:countsByCase': () => captureRepo.getCaptureCountsByCase(),

    'captures:download': async (_, captureId): Promise<string | null> => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) return null
      // Modern captures store a raw .mhtml artifact; only legacy pre-v11 rows have .html.
      const ext = capture.format === 'mhtml' ? 'mhtml' : 'html'
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: `${safeFilename(capture.title, 'capture')}.${ext}`,
        filters:
          ext === 'mhtml'
            ? [{ name: 'MHTML Archive', extensions: ['mhtml'] }]
            : [{ name: 'HTML', extensions: ['html'] }]
      })
      if (canceled || !filePath) return null
      const buffer = defaultCaptureStore.readArtifact(capture.caseId, captureId, ext)
      if (!buffer) throw new IpcFailure(`Capture file (.${ext}) not found`)
      writeFileSync(filePath, buffer)
      return filePath
    },

    'captures:downloadPdf': async (_, captureId): Promise<string | null> => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) return null
      const ext = capture.format === 'mhtml' ? 'mhtml' : 'html'
      const artifact = defaultCaptureStore.artifactPaths(capture.caseId, captureId, ext)
      if (!existsSync(artifact.abs)) throw new IpcFailure(`Capture file (.${ext}) not found`)
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: `${safeFilename(capture.title, 'capture')}.pdf`,
        filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
      })
      if (canceled || !filePath) return null
      // The trusted-time axis on the cover comes from the case manifest, never
      // from the captures.trustedTimeStatus mirror — the mirror is rebuildable
      // and can disagree with the tokens actually retained (#509). resolveTrustedTime
      // rather than reconcileCaptureTrustedTime: an export is a read path and
      // must not write the mirror as a side effect.
      const caseDir = join(getStorageRoot(), capture.caseId)
      const authorInstallationId = exhibitRepo.getExhibit(capture.id)?.authorInstallationId
      // The Persona of a background render comes from the signed entry and never from the row
      // (#543). A chain file that cannot be read stops the export, this installation's own or
      // another member's: a PDF with no Persona row would read as a Capture taken with none. A
      // Case with no chain file throws nothing.
      let trustedTime: TrustedTimeResult
      let personaLabel: string | null
      let timeLimit: EntryTimeLimit | null
      try {
        trustedTime = resolveTrustedTime(caseDir, capture.hash, authorInstallationId)
        personaLabel = readBackgroundPersonaLabel(capture)
        timeLimit = trustedTime.trustedTime === 'rfc3161' ? null : readCaptureTimeLimit(capture)
      } catch (err) {
        // The cause goes to the log alone, under a code that raises no toast: the window shows the
        // refusal below.
        logger.warn(
          'ipc',
          'ipc.request_refused',
          { channel: channel('captures:downloadPdf'), captureId: ident(captureId) },
          err
        )
        throw new IpcFailure(
          "No PDF was written. Birdbrain could not read the Case's signed records, so it cannot " +
            'tell whether this Capture was taken under a Persona.',
          'PDF_PERSONA_UNREADABLE'
        )
      }
      const pdf = await renderCapturePdf(
        capture,
        artifact.abs,
        trustedTime,
        personaLabel,
        timeLimit
      )
      writeFileSync(filePath, pdf)
      return filePath
    },

    'captures:downloadScreenshot': async (_, captureId): Promise<string | null> => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) return null
      const { canceled, filePath } = await dialog.showSaveDialog({
        defaultPath: `${safeFilename(capture.title, 'capture')}.png`,
        filters: [{ name: 'PNG Image', extensions: ['png'] }]
      })
      if (canceled || !filePath) return null
      const buffer = defaultCaptureStore.readArtifact(capture.caseId, captureId, 'png')
      if (!buffer) throw new IpcFailure('Screenshot (.png) not found')
      writeFileSync(filePath, buffer)
      return filePath
    },

    'captures:openExternal': async (_, url) => {
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new IpcFailure('Invalid URL', 'INVALID_URL')
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new IpcFailure('URL protocol not allowed', 'INVALID_URL_PROTOCOL')
      }

      await shell.openExternal(url)
    },

    // Capture pipeline test
    'captures:testPipeline': async () => {
      const port = getCaptureServerPort()
      if (port === null) {
        return { success: false, durationMs: 0, error: SERVER_NOT_RUNNING_MSG }
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/captures/test`, {
          method: 'POST',
          headers: { 'X-Birdbrain-Token': getServerToken() },
          signal: AbortSignal.timeout(SELF_TEST_TIMEOUT_MS)
        })
        // The capture server owns this response shape; res.json() is untyped, so
        // the contract entry is what pins it.
        return (await res.json()) as SelfTestResult
      } catch (err) {
        return { success: false, durationMs: 0, error: String(err) }
      }
    },

    // HTTP test (verifies Hono server is reachable)
    'captures:testHttp': async () => {
      const start = Date.now()
      const port = getCaptureServerPort()
      if (port === null) {
        return { success: false, durationMs: Date.now() - start, error: SERVER_NOT_RUNNING_MSG }
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
          signal: AbortSignal.timeout(SELF_TEST_TIMEOUT_MS)
        })
        const ok = res.ok
        return {
          success: ok,
          durationMs: Date.now() - start,
          error: ok ? undefined : `HTTP ${res.status}`
        }
      } catch (err) {
        return { success: false, durationMs: Date.now() - start, error: String(err) }
      }
    },

    // Captures - get content
    'captures:getContent': (_, captureId, type) => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) return null
      const buffer = defaultCaptureStore.readArtifact(capture.caseId, captureId, type)
      if (!buffer) return null
      if (type === 'png') return buffer.toString('base64')
      return buffer.toString('utf-8')
    },

    // Captures - get thumbnail
    'captures:getThumbnail': async (_, captureId) => {
      try {
        const capture = captureRepo.getCapture(captureId)
        if (!capture) return null
        const received = typeof exhibitRepo.getExhibit(captureId)?.authorInstallationId === 'string'
        const buffer = await getThumbnail(capture.caseId, captureId, defaultCaptureStore, {
          persist: !received
        })
        if (!buffer) return null
        return buffer.toString('base64')
      } catch (err) {
        logger.error('ipc', 'ipc.handler_threw', { captureId: ident(captureId) }, err)
        return null
      }
    },

    // Captures - matching selectors of every capture in a case
    'captures:matchingSelectorsForCase': (_, caseId) =>
      selectorRepo.getMatchingSelectorsForCase(caseId),

    // Captures - favorites
    'captures:toggleFavorite': (_, captureId) => captureRepo.toggleFavorite(captureId),
    'captures:isFavorite': (_, captureId) => captureRepo.isFavorite(captureId),
    'captures:listFavorites': (_, caseId) => captureRepo.listFavorites(caseId),

    'captures:getMhtmlUrl': (_, captureId): string | null => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture || !capture.mhtmlPath) return null
      const abs = defaultCaptureStore.resolveAbsolute(capture.mhtmlPath)
      // The Page tab reports null as a missing archive (#1128), so a file that is not
      // there is the only null; existsSync would read any failed stat as absent.
      try {
        statSync(abs)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
      return pathToFileURL(abs).toString()
    },

    // The pre-v11 `format: 'html'` artefact, as a file URL for the legacy viewer's
    // guest (#906). Resolved through artifactPaths rather than capture.htmlPath so it
    // answers for exactly the file captures:getContent reads: a row whose htmlPath is
    // unset or stale still has its bytes at the store's deterministic location, and
    // gating on the column would blank a capture that renders today.
    'captures:getHtmlUrl': (_, captureId): string | null => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) return null
      const { abs } = defaultCaptureStore.artifactPaths(capture.caseId, captureId, 'html')
      if (!existsSync(abs)) return null
      return pathToFileURL(abs).toString()
    },

    // The stored page's links for the Links tab (#1708): derived on demand, never stored.
    'captures:getLinks': (_, captureId) => readCaptureLinks(captureRepo.getCapture(captureId)),

    // The stored MHTML's parts for the MHTML Parts tab (#991): read on demand, writes nothing.
    // The read runs in a process of its own (#2183).
    'captures:listMhtmlParts': (_, captureId) =>
      readMhtmlParts(
        captureRepo.getCapture(captureId),
        defaultCaptureStore,
        MHTML_PARTS_LIMITS,
        mhtmlParts.read
      ),

    'captures:getMethodFacts': (_, captureId) => readCaptureMethodFacts(captureId),

    // The trusted-time axis for the Chain of custody section (#457): from the manifest and
    // never written to the mirror, as on the PDF cover above. A token the manifest still holds is
    // the answer even when the Capture's own entry is damaged; 'none' for want of evidence fails.
    'captures:trustedTime': (_, captureId) => {
      const capture = captureRepo.getCapture(captureId)
      if (!capture) return null
      const caseDir = join(getStorageRoot(), capture.caseId)
      const result = resolveTrustedTime(
        caseDir,
        capture.hash,
        exhibitRepo.getExhibit(capture.id)?.authorInstallationId
      )
      if (result.trustedTime === 'none') assertManifestNamesCapture(caseDir, capture)
      return result
    },

    'captures:verify': (_, captureId) => captureLifecycle.verify(captureId),

    // Annotations, on a Capture's screenshot or an image Exhibit, which its id names (#2552)
    'annotations:get': (_, captureId) => {
      const bundle = annotations.getAnnotationsOf(captureId, getStorageRoot())
      // The report draws no image Exhibit, whose read names no other author.
      if (!bundle.others) return bundle
      const authors = annotations.getAnnotationsByAuthor(captureId)
      return { ...bundle, undrawn: planAnnotations(authors, '', new Set()).undrawn }
    },
    // A save on a Capture another member deleted says who deleted it (#2535): the editor's banner
    // names them. The refusal's message is that member's name, or empty when no other member's
    // chain records the deletion. An image Exhibit's id names no deleted Capture, so its refusal
    // answers as it was.
    'annotations:save': (_, params) => {
      try {
        return annotations.saveAnnotationsOf(params)
      } catch (err) {
        // A lookup that fails itself leaves the save's own error to answer.
        let deletion: ReturnType<typeof captureDeletion>
        try {
          deletion = captureDeletion(params.captureId, getStorageRoot())
        } catch {
          throw err
        }
        if (deletion) throw new IpcFailure(deletion.deletedBy ?? '', 'CAPTURE_DELETED')
        throw err
      }
    },
    'annotations:delete': (_, captureId) => {
      annotations.deleteAnnotationsOf(captureId)
    },
    'annotations:upsertPin': (_, params) => annotations.upsertPinOf(params),
    'annotations:deletePin': (_, pinId, captureId) => {
      annotations.deletePinOf(pinId, captureId)
    },
    'annotations:restorePin': (_, pinId, captureId) => annotations.restorePinOf(pinId, captureId)
  }
}
