import { useId, useState } from 'react'
import { Circle, Info } from 'lucide-react'
import type { DeletedCaptureSite } from '@shared/types'

// What the dialog knows about the deleted Captures the export's Manifests hold entries for
// (#608, #2438).
// `reading` and `failed` are states of their own so that neither reads as a count of zero.
export type DeletedCapturesState =
  | { kind: 'reading' }
  | { kind: 'failed' }
  | { kind: 'read'; count: number; sites: DeletedCaptureSite[] }

interface DeletedCapturesNoticeProps {
  state: DeletedCapturesState
  // False for a Working Copy, the one choice that holds no Manifest.
  carriesManifest: boolean
  // The export carries another member's Manifest, or one from an earlier Case, so an entry can be
  // in any of them (#2438). False until the preflight answers, and when all of it failed.
  severalManifests: boolean
  // The dialog was opened for a selection; the deleted Captures are outside it.
  selection: boolean
}

const TEST_ID = 'export-deleted-captures-notice'

const deletedCaptures = (count: number): string =>
  `${count} deleted ${count === 1 ? 'Capture' : 'Captures'}`

// The wording is the accepted drawing's (#608, "Design input"): the Manifest is the subject of
// every sentence, and Cancel in the footer is the only action offered. Where the export carries
// several, the subject is all of them. While counting, how many it carries is not known yet, so
// that sentence names none.
export function DeletedCapturesNotice({
  state,
  carriesManifest,
  severalManifests,
  selection
}: DeletedCapturesNoticeProps) {
  const [showSites, setShowSites] = useState(false)
  const sitesId = useId()

  if (state.kind === 'reading') {
    return (
      <p data-testid={TEST_ID} className="mb-4 flex gap-2 text-sm text-text-secondary">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-accent" strokeWidth={1.8} />
        <span>Counting deleted Captures…</span>
      </p>
    )
  }

  if (state.kind === 'failed') {
    return (
      <p data-testid={TEST_ID} className="mb-4 flex gap-2 text-sm text-text-secondary">
        <Circle className="mt-1 h-3 w-3 shrink-0 text-warning-fg" strokeWidth={2.5} />
        <span>
          {carriesManifest && severalManifests
            ? 'Birdbrain could not count deleted Captures in the Manifests in this export. The ' +
              'Manifests go out whole, as always, so any they hold go out too.'
            : `Birdbrain could not count deleted Captures in the Manifest. ${
                carriesManifest
                  ? 'The Manifest goes out whole, as always, so any it holds go out too.'
                  : 'A Working Copy holds no Manifest, so any it holds are left out.'
              }`}
        </span>
      </p>
    )
  }

  const { count, sites } = state
  if (count === 0) return null

  if (!carriesManifest) {
    return (
      <p data-testid={TEST_ID} className="mb-4 flex gap-2 text-sm text-text-secondary">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-accent" strokeWidth={1.8} />
        <span>
          A Working Copy holds no Manifest, so the entries for {deletedCaptures(count)} are left
          out.
        </span>
      </p>
    )
  }

  const full = selection ? 'full ' : ''
  const holds = severalManifests
    ? `The ${full}Manifests in this export hold ${count === 1 ? 'an entry' : 'entries'}`
    : `The ${full}Manifest holds entries`
  const scope = selection ? ', outside this selection' : ''
  const consequence =
    count === 1
      ? 'Its address, time and hashes go out with this export.'
      : 'Their addresses, times and hashes go out with this export.'
  const noun = sites.length === 1 ? 'site' : 'sites'

  return (
    <div data-testid={TEST_ID} className="mb-4">
      <div className="flex gap-2 rounded-lg bg-accent-subtle px-3 py-2.5 text-sm text-text-primary">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-accent" strokeWidth={1.8} />
        <div className="min-w-0 flex-1">
          <p>
            {holds} for {deletedCaptures(count)}
            {scope}. {consequence}{' '}
            <button
              type="button"
              aria-expanded={showSites}
              aria-controls={sitesId}
              onClick={() => setShowSites((shown) => !shown)}
              className="text-xs text-accent underline underline-offset-2 hover:text-accent-hover"
            >
              {showSites ? `Hide ${noun}` : `Show ${noun}`}
            </button>
          </p>
          {showSites && (
            <ul
              id={sitesId}
              data-testid="export-deleted-captures-sites"
              className="mt-2 max-h-24 space-y-0.5 overflow-y-auto font-mono text-[11px] text-text-secondary"
            >
              {sites.map(({ site, count: siteCount }) => (
                <li key={site ?? ''} className="truncate">
                  {site ?? 'No site recorded'} · {siteCount}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <p className="mt-2 text-xs text-text-secondary">
        Nothing in Birdbrain removes these entries: {severalManifests ? 'a' : 'the'} Manifest only
        grows. Cancel if this export should not go out.
      </p>
    </div>
  )
}
