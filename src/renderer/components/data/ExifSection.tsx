import { useQuery } from '@tanstack/react-query'
import type { StoredExifResult } from '@shared/ipc'
import { ReadFailed } from '@renderer/components/ui'
import { storedExifQueryOptions } from '@renderer/lib/api/exhibits'
import { EXIF_CAPTION, exifNotice, exifRows } from '@renderer/components/data/exifModel'

function Outcome({ result }: { result: StoredExifResult }) {
  const notice = exifNotice(result)
  if (result.status !== 'read' || notice !== null) {
    return <p className="text-text-muted">{notice}</p>
  }
  return (
    <>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2">
        {exifRows(result).map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-text-faint">{label}</dt>
            <dd className="wrap-anywhere text-text-secondary">{value}</dd>
          </div>
        ))}
      </dl>
      {result.partial && (
        <p className="mt-2 text-text-muted">
          Some EXIF data could not be read, so a field may be missing.
        </p>
      )}
    </>
  )
}

/**
 * The camera, date and location an image Exhibit or a pooled image states (#47), read from the
 * stored file each time Details is shown. All of it is text: no map loads.
 */
export function StoredExifRead({ caseId, id }: { caseId: string; id: string }) {
  const { data, isPending, isError, error, refetch } = useQuery(storedExifQueryOptions(caseId, id))
  return (
    <section className="border-b border-border p-4 text-xs" data-testid="exif-data">
      <h3 className="font-semibold text-text-primary">EXIF data</h3>
      <p className="mb-2 text-text-muted">{EXIF_CAPTION}</p>
      {isError ? (
        <ReadFailed what="the EXIF data" error={error} onRetry={() => void refetch()} />
      ) : isPending ? (
        <p className="text-text-muted">Reading the file…</p>
      ) : (
        <Outcome result={data} />
      )}
    </section>
  )
}
