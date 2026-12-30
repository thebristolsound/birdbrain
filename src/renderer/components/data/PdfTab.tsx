import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle } from 'lucide-react'
import type { StoredPdfResult } from '@shared/ipc'
import { ReadFailed } from '@renderer/components/ui'
import { storedPdfQueryOptions } from '@renderer/lib/api/exhibits'
import { countText } from '@renderer/components/data/mhtmlPartsModel'
import {
  factRows,
  hasNoText,
  readingNotices,
  refusalSentence,
  TEXT_SCOPE
} from '@renderer/components/data/pdfModel'
import type { PdfMetadata, PdfReading } from '../../../packages/pdf-document/types'

function Heading({ children }: { children: string }) {
  return <h3 className="mb-1.5 text-[11px] font-semibold text-text-primary">{children}</h3>
}

function Caption({ children }: { children: string }) {
  return <p className="mb-2 text-[11px] leading-relaxed text-text-faint">{children}</p>
}

function Rows({ children }: { children: ReactNode }) {
  return <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-xs">{children}</dl>
}

const VALUE = 'whitespace-pre-wrap wrap-anywhere text-text-secondary'

function Page({ number, of, text }: { number: number; of: number; text: string | null }) {
  const blank = text === null || text.trim() === ''
  return (
    <section
      // Only the pages in view are laid out, since a PDF can hold thousands.
      className="border-b border-border px-4 py-3 [contain-intrinsic-size:auto_300px] [content-visibility:auto] last:border-b-0"
      data-testid={`pdf-page-${number}`}
    >
      <Heading>{`Page ${countText(number)} of ${countText(of)}`}</Heading>
      {blank ? (
        <p className="text-xs text-text-faint">
          {text === null ? 'This page could not be read.' : 'No text was read from this page.'}
        </p>
      ) : (
        <div className="whitespace-pre-wrap wrap-anywhere font-mono text-xs leading-[1.75] text-text-secondary">
          {text}
        </div>
      )}
    </section>
  )
}

function Stated({ metadata }: { metadata: PdfMetadata | null }) {
  if (metadata === null) return <Caption>The metadata could not be read.</Caption>
  const { info, language, xmp } = metadata
  return (
    <>
      <Caption>
        The file says this of itself, and whoever made or edited it could write anything. Text is
        shown as written, and a number by its value.
      </Caption>
      {info.length === 0 && language === null ? (
        <p className="text-xs text-text-muted">No properties were read.</p>
      ) : (
        <Rows>
          {info.map(({ name, value, custom }) => (
            <div key={`${custom} ${name}`} className="contents">
              <dt className="max-w-[140px] wrap-anywhere text-text-faint">
                <span>{name}</span>
                {custom && (
                  <span className="ml-1.5 rounded bg-elevated px-1.5 py-px text-[10px] text-text-muted">
                    custom
                  </span>
                )}
              </dt>
              <dd className={VALUE}>
                {value === '' ? <span className="text-text-faint">(empty)</span> : value}
              </dd>
            </div>
          ))}
          {language !== null && (
            <div className="contents">
              <dt className="text-text-faint">Document language</dt>
              <dd className={VALUE}>{language}</dd>
            </div>
          )}
        </Rows>
      )}
      {xmp === null ? (
        <p className="mt-3 text-xs text-text-muted">
          No XMP was read. The file may hold some in a form the reader does not take.
        </p>
      ) : (
        <>
          <p className="mb-1 mt-3 text-xs text-text-faint">XMP, as the reader repaired it</p>
          <pre
            className="whitespace-pre-wrap wrap-anywhere rounded border border-border bg-canvas p-2 font-mono text-[11px] text-text-secondary"
            data-testid="pdf-xmp"
          >
            {xmp}
          </pre>
        </>
      )}
    </>
  )
}

function Reading({ reading }: { reading: PdfReading }) {
  const { pageCount, pages, metadata } = reading
  const facts = factRows(reading)
  return (
    <div className="flex h-full min-h-0">
      <div className="min-w-0 flex-1 overflow-auto" data-testid="pdf-text">
        <p
          className="border-b border-border px-4 py-2 text-[11px] leading-relaxed text-text-faint"
          data-testid="pdf-scope"
        >
          {TEXT_SCOPE}
        </p>
        {readingNotices(reading).map((notice) => (
          <p
            key={notice}
            className="mx-4 mt-3 flex items-start gap-1.5 rounded border border-warning-line bg-warning-surface px-2.5 py-1.5 text-[11px] text-warning-fg"
            data-testid="pdf-notice"
          >
            <AlertTriangle aria-hidden className="mt-px h-3 w-3 shrink-0" />
            {notice}
          </p>
        ))}
        {hasNoText(reading) ? (
          <p className="p-9 text-center text-xs text-text-muted" data-testid="pdf-no-text">
            No text was found on the pages of this PDF. They may be scans, or damaged.
          </p>
        ) : (
          pages.map((text, index) => (
            <Page key={index} number={index + 1} of={pageCount} text={text} />
          ))
        )}
      </div>
      <aside className="w-[340px] shrink-0 overflow-auto border-l border-border px-4 py-3">
        <section className="mb-5" data-testid="pdf-stated">
          <Heading>Stated in the file</Heading>
          <Stated metadata={metadata} />
        </section>
        <section data-testid="pdf-facts">
          <Heading>Worked out by the reader</Heading>
          {facts.length === 0 ? (
            <Caption>These could not be worked out.</Caption>
          ) : (
            <Rows>
              {facts.map(([label, value]) => (
                <div key={label} className="contents">
                  <dt className="text-text-faint">{label}</dt>
                  <dd className={VALUE}>{value}</dd>
                </div>
              ))}
            </Rows>
          )}
        </section>
      </aside>
    </div>
  )
}

function PdfTab({ result }: { result: StoredPdfResult }) {
  if (result.status === 'read') return <Reading reading={result} />
  return (
    <p role="alert" className="p-4 text-xs text-danger-fg" data-testid="pdf-refused">
      {refusalSentence(result)}
    </p>
  )
}

/**
 * The text and metadata of a document Exhibit or a pooled PDF (#1190), read from the stored file
 * each time the tab is shown. Everything from the file renders as text: no address in it is a link.
 */
export function StoredPdfRead({ caseId, id }: { caseId: string; id: string }) {
  const { data, isPending, isError, error, refetch } = useQuery(storedPdfQueryOptions(caseId, id))
  if (isError) return <ReadFailed what="the PDF" error={error} onRetry={() => void refetch()} />
  if (isPending) return <p className="p-4 text-xs text-text-muted">Reading the stored PDF…</p>
  return <PdfTab result={data} />
}
