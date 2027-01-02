import { useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle } from 'lucide-react'
import type { StoredPdfFilesResult, StoredPdfVersionsResult } from '@shared/ipc'
import { ReadFailed } from '@renderer/components/ui'
import { formatBytes } from '@renderer/components/data/dataFormat'
import { Fact, FactList, MoreDetails } from '@renderer/components/data/MoreDetails'
import {
  storedPdfFilesQueryOptions,
  storedPdfQueryOptions,
  storedPdfVersionsQueryOptions
} from '@renderer/lib/api/exhibits'
import { countText } from '@renderer/components/data/mhtmlPartsModel'
import {
  factRows,
  FILE_DAMAGED,
  FILE_WITHOUT_CONTENT,
  FILES_MEASURED,
  FILES_SCOPE,
  filesNotices,
  hasNoText,
  NO_FILES_FOUND,
  readingNotices,
  refusalSentence,
  TEXT_SCOPE,
  textNotices,
  unopenedVersion,
  versionName,
  versionScope,
  versionsNotices,
  versionSpan,
  versionsSummary
} from '@renderer/components/data/pdfModel'
import type {
  PdfFile,
  PdfMetadata,
  PdfReading,
  PdfText,
  PdfVersion,
  PdfVersions
} from '../../../packages/pdf-document/types'

function Heading({ children }: { children: string }) {
  return <h3 className="mb-1.5 text-xs font-semibold text-text-primary">{children}</h3>
}

function Caption({ children }: { children: string }) {
  return <p className="mb-2 text-xs leading-relaxed text-text-muted">{children}</p>
}

function Facts({ rows }: { rows: [label: string, value: string][] }) {
  return (
    <FactList>
      {rows.map(([label, value]) => (
        <Fact key={label} label={label}>
          {value}
        </Fact>
      ))}
    </FactList>
  )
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
          {text === null ? 'This page could not be read.' : 'No text found on this page.'}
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
  if (metadata === null) return <Caption>The PDF properties could not be read.</Caption>
  const { info, language, xmp } = metadata
  return (
    <>
      <Caption>Written by whoever made or edited the file. Birdbrain does not check it.</Caption>
      {info.length === 0 && language === null ? (
        <p className="text-xs text-text-muted">No properties found.</p>
      ) : (
        <FactList>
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
        </FactList>
      )}
      {xmp === null ? (
        <p className="mt-3 text-xs text-text-muted">
          No XMP metadata was read. The file may hold some in a form Birdbrain does not read.
        </p>
      ) : (
        <>
          <p className="mb-1 mt-3 text-xs text-text-muted">
            XMP metadata, after repairs by the PDF reader
          </p>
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

function Notice({ children, testId }: { children: string; testId: string }) {
  return (
    <p
      className="flex items-start gap-1.5 rounded border border-warning-line bg-warning-surface px-2.5 py-1.5 text-[11px] text-warning-fg"
      data-testid={testId}
    >
      <AlertTriangle aria-hidden className="mt-px h-3 w-3 shrink-0" />
      {children}
    </p>
  )
}

/** A text by page, under what it leaves out. */
function Text({ text, notices }: { text: PdfText; notices: string[] }) {
  return (
    <>
      {notices.map((notice) => (
        <div key={notice} className="mx-4 mt-3">
          <Notice testId="pdf-notice">{notice}</Notice>
        </div>
      ))}
      {hasNoText(text) ? (
        <p className="p-9 text-center text-xs text-text-muted" data-testid="pdf-no-text">
          No text found. The pages may be scans, or the file may be damaged.
        </p>
      ) : (
        text.pages.map((page, index) => (
          <Page key={index} number={index + 1} of={text.pageCount} text={page} />
        ))
      )}
    </>
  )
}

function VersionText({ version, versions }: { version: PdfVersion; versions: PdfVersions }) {
  const { text } = version
  return (
    <>
      <p
        role="status"
        className="border-b border-border bg-elevated px-4 py-2 text-[11px] leading-relaxed text-text-secondary"
        data-testid="pdf-version-scope"
      >
        {versionScope(version, versions)}
      </p>
      {text.status === 'read' ? (
        <Text text={text} notices={textNotices(text)} />
      ) : (
        <p className="p-4 text-xs text-text-muted" data-testid="pdf-version-refused">
          {unopenedVersion(text)}
        </p>
      )}
    </>
  )
}

function VersionButton(props: {
  name: string
  detail: string
  shown: boolean
  onShow: () => void
}) {
  const { name, detail, shown, onShow } = props
  return (
    <button
      type="button"
      aria-pressed={shown}
      onClick={onShow}
      className={`w-full rounded border px-2.5 py-1.5 text-left text-xs ${
        shown
          ? 'border-accent bg-accent-subtle text-text-primary'
          : 'border-border text-text-secondary hover:bg-hover'
      }`}
    >
      <span className="block font-medium">{name}</span>
      <span className="block text-[11px] text-text-faint">{detail}</span>
    </button>
  )
}

/** The answer of a read, or what stands in its place while there is none. */
function Answer<Result>(props: {
  query: {
    data?: Result
    isPending: boolean
    isError: boolean
    error: unknown
    refetch: () => unknown
  }
  what: string
  children: (result: Result) => ReactNode
}) {
  const { query, what, children } = props
  if (query.isError) {
    return (
      <ReadFailed compact what={what} error={query.error} onRetry={() => void query.refetch()} />
    )
  }
  if (query.isPending) return <p className="text-xs text-text-muted">{`Looking for ${what}…`}</p>
  return children(query.data as Result)
}

function Versions(props: {
  result: StoredPdfVersionsResult
  shown: PdfVersion | null
  onShow: (version: PdfVersion | null) => void
}) {
  const { result, shown, onShow } = props
  if (result.status !== 'read') {
    return <Caption>{`Not checked for earlier versions. ${refusalSentence(result)}`}</Caption>
  }
  const { found, versions } = result
  return (
    <>
      <Caption>{versionsSummary(result)}</Caption>
      <div className="space-y-1.5">
        {versionsNotices(result).map((notice) => (
          <Notice key={notice} testId="pdf-versions-notice">
            {notice}
          </Notice>
        ))}
        {versions.length > 0 && (
          <>
            <VersionButton
              name={`${versionName(found + 1, result)}, latest`}
              detail="Whole file"
              shown={shown === null}
              onShow={() => onShow(null)}
            />
            {versions.map((version) => (
              <VersionButton
                key={version.number}
                name={versionName(version.number, result)}
                detail={versionSpan(version)}
                shown={shown === version}
                onShow={() => onShow(version)}
              />
            ))}
          </>
        )}
      </div>
    </>
  )
}

function PackedFile({ file: { name, page, content } }: { file: PdfFile }) {
  return (
    <li className="border-b border-border py-2 text-xs last:border-b-0" data-testid="pdf-file">
      <p className="wrap-anywhere text-text-primary">
        {name === '' ? <span className="text-text-faint">(no name)</span> : name}
      </p>
      {page !== null && (
        <p className="text-[11px] text-text-faint">{`In a comment on page ${countText(page)}`}</p>
      )}
      {content.status === 'read' ? (
        <>
          <p className="text-text-secondary" title={`${countText(content.size)} bytes`}>
            {formatBytes(content.size)}
          </p>
          <p className="wrap-anywhere font-mono text-[11px] text-text-secondary">
            {`SHA-256 (computed now) ${content.sha256}`}
          </p>
          {content.damaged && <p className="text-warning-fg">{FILE_DAMAGED}</p>}
        </>
      ) : (
        <p className="text-text-muted">{FILE_WITHOUT_CONTENT[content.status]}</p>
      )}
    </li>
  )
}

function PackedFiles({ result }: { result: StoredPdfFilesResult }) {
  if (result.status !== 'read') {
    return <Caption>{`Not checked for files inside. ${refusalSentence(result)}`}</Caption>
  }
  const { files } = result
  return (
    <>
      <div className="space-y-1.5">
        {filesNotices(result).map((notice) => (
          <Notice key={notice} testId="pdf-files-notice">
            {notice}
          </Notice>
        ))}
      </div>
      {files.length === 0 ? (
        <Caption>{NO_FILES_FOUND}</Caption>
      ) : (
        <ul>
          {files.map((file, index) => (
            <PackedFile key={index} file={file} />
          ))}
        </ul>
      )}
    </>
  )
}

function Reading({ caseId, id, reading }: { caseId: string; id: string; reading: PdfReading }) {
  const versions = useQuery(storedPdfVersionsQueryOptions(caseId, id))
  const files = useQuery(storedPdfFilesQueryOptions(caseId, id))
  // The earlier version whose text shows. Null for the file as it is.
  const [shown, setShown] = useState<PdfVersion | null>(null)
  const { notable, other } = factRows(reading)
  return (
    <div className="flex h-full min-h-0">
      <div
        // Another version starts at its top.
        key={shown?.number}
        className="min-w-0 flex-1 overflow-auto"
        data-testid="pdf-text"
      >
        <p
          className="border-b border-border px-4 py-2 text-xs leading-relaxed text-text-muted"
          data-testid="pdf-scope"
        >
          {TEXT_SCOPE}
        </p>
        {shown && versions.data?.status === 'read' ? (
          <VersionText version={shown} versions={versions.data} />
        ) : (
          <Text text={reading} notices={readingNotices(reading)} />
        )}
      </div>
      <aside className="w-[340px] shrink-0 overflow-auto border-l border-border px-4 py-3">
        <section className="mb-5" data-testid="pdf-versions">
          <Heading>Earlier versions</Heading>
          <Answer query={versions} what="earlier versions">
            {(result) => <Versions result={result} shown={shown} onShow={setShown} />}
          </Answer>
        </section>
        <section className="mb-5" data-testid="pdf-files">
          <Heading>Files inside</Heading>
          <Answer query={files} what="files inside">
            {(result) => <PackedFiles result={result} />}
          </Answer>
        </section>
        {notable.length > 0 && (
          <section className="mb-5" data-testid="pdf-notable">
            <Heading>Also in this file</Heading>
            <Facts rows={notable} />
          </section>
        )}
        <div className="space-y-1.5">
          <MoreDetails label="PDF properties" testId="pdf-stated">
            <Stated metadata={reading.metadata} />
          </MoreDetails>
          <MoreDetails label="Other facts" testId="pdf-facts">
            {reading.facts === null && <Caption>These facts could not be read.</Caption>}
            <Facts rows={other} />
          </MoreDetails>
          <MoreDetails label="How files are found" testId="pdf-files-method">
            <Caption>{FILES_SCOPE}</Caption>
            <Caption>{FILES_MEASURED}</Caption>
          </MoreDetails>
        </div>
      </aside>
    </div>
  )
}

/**
 * The text and metadata of a document Exhibit or a pooled PDF (#1190), then the earlier versions it
 * holds and the files packed in it (#1191), read from the stored file each time the tab is shown.
 * Everything from the file renders as text: no address in it is a link.
 */
export function StoredPdfRead({ caseId, id }: { caseId: string; id: string }) {
  const { data, isPending, isError, error, refetch } = useQuery(storedPdfQueryOptions(caseId, id))
  if (isError) return <ReadFailed what="the PDF" error={error} onRetry={() => void refetch()} />
  if (isPending) return <p className="p-4 text-xs text-text-muted">Reading the stored PDF…</p>
  // The versions and files are asked for only now: a file that gives no text gives no history.
  if (data.status === 'read') return <Reading caseId={caseId} id={id} reading={data} />
  return (
    <p role="alert" className="p-4 text-xs text-danger-fg" data-testid="pdf-refused">
      {refusalSentence(data)}
    </p>
  )
}
