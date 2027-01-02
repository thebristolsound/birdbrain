import { useCallback, useState } from 'react'
import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type {
  ExhibitToolReportResult,
  ExhibitVerification,
  ToolReportRecording
} from '@shared/types'
import { queryKeys } from '@renderer/lib/api/keys'
import { notify } from '@renderer/lib/notify'
import { birdbrain } from '@renderer/lib/birdbrain'

// The Exhibit model's read paths (ADR-0023, X36/X37). The renderer never
// computes chain state: the inventory says what the Case holds and whether the
// bytes are on disk, the snapshot carries the chain verdict, and verify is the
// only integrity claim a screen can make about one Exhibit.

export const exhibitInventoryQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.exhibitInventory(caseId),
    queryFn: () => birdbrain.exhibits.inventory(caseId),
    enabled: !!caseId
  })

export const manifestSnapshotQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.manifestSnapshot(caseId),
    queryFn: () => birdbrain.manifest.snapshot(caseId),
    enabled: !!caseId
  })

// A stored image (#2551). Read on every open and dropped on close: it can be a 100 MB file, and
// an answer kept by id could outlive the file it was read from.
export const storedImageQueryOptions = (caseId: string, id: string) =>
  queryOptions({
    queryKey: queryKeys.storedImage(caseId, id),
    queryFn: () => birdbrain.exhibits.readImage(caseId, id),
    staleTime: 0,
    gcTime: 0
  })

// A stored PDF's text and metadata (#1190), kept no longer than the image above and for the same
// reasons.
export const storedPdfQueryOptions = (caseId: string, id: string) =>
  queryOptions({
    queryKey: queryKeys.storedPdf(caseId, id),
    queryFn: () => birdbrain.exhibits.readPdf(caseId, id),
    staleTime: 0,
    gcTime: 0
  })

// The earlier versions that PDF holds and the files packed in it (#1191), with the settings above.
export const storedPdfVersionsQueryOptions = (caseId: string, id: string) =>
  queryOptions({
    queryKey: queryKeys.storedPdfVersions(caseId, id),
    queryFn: () => birdbrain.exhibits.readPdfVersions(caseId, id),
    staleTime: 0,
    gcTime: 0
  })

export const storedPdfFilesQueryOptions = (caseId: string, id: string) =>
  queryOptions({
    queryKey: queryKeys.storedPdfFiles(caseId, id),
    queryFn: () => birdbrain.exhibits.readPdfFiles(caseId, id),
    staleTime: 0,
    gcTime: 0
  })

// The camera, date and location in a stored image (#47), kept no longer than the image above, so
// that they too are what the file holds now.
export const storedExifQueryOptions = (caseId: string, id: string) =>
  queryOptions({
    queryKey: queryKeys.storedExif(caseId, id),
    queryFn: () => birdbrain.exhibits.readExif(caseId, id),
    staleTime: 0,
    gcTime: 0
  })

// A committed attachment read as a tool report (#2299), with the settings and the reasons of
// `stagingToolReportQueryOptions`: main checks the file on each read, so each open reads again.
export const exhibitToolReportQueryOptions = (caseId: string, exhibitId: string) =>
  queryOptions<ExhibitToolReportResult>({
    queryKey: queryKeys.exhibitToolReport(caseId, exhibitId),
    queryFn: () => birdbrain.exhibits.readToolReport(caseId, exhibitId),
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false
  })

// A refusal is a whole sentence, which can name Verify; any other failure is the disk's reason.
function copyFailure(err: unknown): string {
  if (!(err instanceof Error)) return "Couldn't save a copy."
  const refused = 'code' in err && err.code === 'EXHIBIT_COPY_REFUSED'
  return refused ? err.message : `Couldn't save a copy. ${err.message}`
}

export function useExhibitsMutations(caseId: string) {
  const queryClient = useQueryClient()

  // Verify one Exhibit. The result is written into the per-Exhibit cache slot
  // so a view can show the outcome immediately, and the captures list is
  // invalidated because a Capture's verify persists `lastVerifiedStatus` on
  // its row — the same field the Overview's VerifyBar reads. A list read from the file is read
  // again, so none stays beside a verdict that the file changed.
  const verify = useMutation<ExhibitVerification, unknown, string>({
    mutationFn: (exhibitId) => birdbrain.exhibits.verify(caseId, exhibitId),
    onSuccess: (result, exhibitId) => {
      queryClient.resetQueries({ queryKey: queryKeys.captureMethodFactsAll })
      queryClient.setQueryData(queryKeys.exhibitVerification(caseId, exhibitId), result)
      queryClient.invalidateQueries({ queryKey: queryKeys.captures(caseId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.exhibitInventory(caseId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.manifestSnapshot(caseId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.exhibitToolReport(caseId, exhibitId) })
    },
    meta: { action: 'verify an Exhibit' }
  })

  // Resolves with the path written, or null when the dialog was canceled. It writes one file
  // outside the Case and records nothing, so no query goes stale.
  const saveCopy = useMutation<string | null, unknown, string>({
    mutationFn: (exhibitId) => birdbrain.exhibits.saveCopy(caseId, exhibitId),
    onError: (err) => notify.error(copyFailure(err), { code: 'mutation.failed', cause: err }),
    meta: { toast: false }
  })

  // Main reads the file again and answers with what came of it, a refusal included. A recorded
  // list is a new Derived File and a new entry. A call that failed may have written both.
  const recordToolReport = useMutation<ToolReportRecording, unknown, string>({
    mutationFn: (exhibitId) => birdbrain.exhibits.recordToolReport(caseId, exhibitId),
    onSettled: (_result, _err, exhibitId) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.exhibitToolReport(caseId, exhibitId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.exhibitInventory(caseId) })
      queryClient.invalidateQueries({ queryKey: queryKeys.manifestSnapshot(caseId) })
    },
    meta: { action: 'read a file as a tool report' }
  })

  return { verify, saveCopy, recordToolReport }
}

export interface VerifyAllProgress {
  done: number
  total: number
}

// "Verify all" (X37): one `exhibits:verify` per Exhibit, in sequence, with
// progress. Sequential on purpose — there is deliberately no batch channel,
// and running the hashes in parallel would contend for the same disk. A
// rejected verify is reported through the mutation cache's onError and the
// loop continues, so one unreadable file does not stop the others.
export function useVerifyAll(caseId: string) {
  const { verify } = useExhibitsMutations(caseId)
  const [progress, setProgress] = useState<VerifyAllProgress | null>(null)

  const run = useCallback(
    async (
      exhibitIds: string[],
      onResult?: (result: ExhibitVerification) => void,
      onFailure?: (exhibitId: string) => void
    ) => {
      setProgress({ done: 0, total: exhibitIds.length })
      try {
        for (const [index, exhibitId] of exhibitIds.entries()) {
          try {
            onResult?.(await verify.mutateAsync(exhibitId))
          } catch {
            // The mutation cache toasts the error; the caller is told so the
            // row does not keep reading a stale persisted state as verified.
            onFailure?.(exhibitId)
          }
          setProgress({ done: index + 1, total: exhibitIds.length })
        }
      } finally {
        setProgress(null)
      }
    },
    [verify]
  )

  return { run, progress, running: progress !== null }
}
