import { ShieldCheck, ShieldAlert } from 'lucide-react'
import type { Capture } from '@shared/types'
import { useCaptureThumbnail } from '@renderer/hooks/useCaptureThumbnail'
import { withLastVerification } from '@renderer/components/captures/lastVerification'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import { useTimeTick } from '@renderer/hooks/useTimeTick'
import { getProvenanceColor } from '@renderer/components/captures/getProvenanceColor'
import logoImg from '@renderer/assets/logo.png'

interface RecentCapturesStripProps {
  captures: Capture[]
  lastVisitAt: string | null
  onOpen: (captureId: string) => void
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

// getProvenanceColor's words, but for two: tampered and chain-broken share the red shield, so
// they share one label, and an absent status has never been checked.
function shieldLabelFor(status?: Capture['lastVerifiedStatus']): string {
  if (!status) return 'Not yet verified'
  if (status === 'tampered' || status === 'chain-broken') return 'Verification failed'
  return getProvenanceColor(status).label
}

function RecentCaptureCard({
  capture,
  isNew,
  now,
  onOpen
}: {
  capture: Capture
  isNew: boolean
  now: number
  onOpen: (id: string) => void
}) {
  const { thumbnail } = useCaptureThumbnail(capture.id)
  const ShieldIcon = capture.lastVerifiedStatus === 'verified' ? ShieldCheck : ShieldAlert
  const shieldLabel = shieldLabelFor(capture.lastVerifiedStatus)
  const shieldColor = getProvenanceColor(capture.lastVerifiedStatus).text

  return (
    <button
      onClick={() => onOpen(capture.id)}
      data-testid="overview-recent-item"
      className="w-[172px] shrink-0 text-left"
    >
      <div className="relative aspect-[172/107] w-full overflow-hidden rounded-md border border-border-strong bg-elevated">
        {thumbnail ? (
          <img src={thumbnail} alt="" className="h-full w-full object-cover object-top" />
        ) : (
          <div className="grid h-full w-full place-items-center bg-gradient-to-br from-accent-subtle to-elevated">
            <img
              src={logoImg}
              alt=""
              data-testid="overview-recent-fallback"
              className="h-[46px] w-[46px] opacity-[.28] brightness-[1.9] grayscale"
            />
          </div>
        )}
        {/* A card chip over a screenshot: the mock's black/40 scrim
            over a white page left the red shield at 1.03:1. */}
        <span
          title={withLastVerification(shieldLabel, capture)}
          className="absolute right-1.5 top-1.5 flex h-[18px] w-[18px] items-center justify-center rounded-full border border-border bg-card/95"
        >
          <ShieldIcon
            size={11}
            strokeWidth={2}
            className={shieldColor}
            aria-label={withLastVerification(shieldLabel, capture)}
            role="img"
          />
        </span>
        {/* Card-backed: a sky tint over a gray screenshot left NEW at 1.3 to 1. */}
        {isNew ? (
          <span className="absolute left-1.5 top-1.5 rounded-full border border-border bg-card/95 px-1.5 py-px font-display text-[10px] font-bold tracking-wide text-hue-sky-fg">
            NEW
          </span>
        ) : null}
      </div>
      <div className="mt-2">
        {/* Two lines high for a one-line title too, so the row below is level across cards. */}
        <div
          data-testid="overview-recent-title"
          className="line-clamp-2 h-[2lh] font-display text-[11px] font-semibold leading-snug text-text-primary"
        >
          {capture.title || hostOf(capture.url)}
        </div>
        {/* As high as the citation chip, so a card without one keeps the same row. */}
        <div className="mt-1 flex min-h-[18px] items-center gap-1.5">
          {capture.exhibitCitation ? (
            <span
              data-testid="overview-recent-citation"
              className="shrink-0 rounded border border-border-strong px-1 font-mono text-[10px] leading-4 text-text-secondary"
            >
              {capture.exhibitCitation}
            </span>
          ) : null}
          <span className="truncate font-body text-[10px] text-text-muted">
            {hostOf(capture.url)}
          </span>
          <span className="shrink-0 font-body text-[10px] text-text-faint">
            · {formatRelativeTime(capture.createdAt, now)}
          </span>
        </div>
      </div>
    </button>
  )
}

export function RecentCapturesStrip({ captures, lastVisitAt, onOpen }: RecentCapturesStripProps) {
  const now = useTimeTick(60_000)
  if (captures.length === 0) {
    return <p className="font-body text-xs text-text-faint">No captures yet.</p>
  }
  return (
    <div
      className="flex items-start gap-[var(--d-gap)] overflow-x-auto pb-1"
      data-testid="overview-recent-captures"
    >
      {captures.map((cap) => (
        <RecentCaptureCard
          key={cap.id}
          capture={cap}
          isNew={lastVisitAt != null && cap.createdAt > lastVisitAt}
          now={now}
          onOpen={onOpen}
        />
      ))}
    </div>
  )
}
