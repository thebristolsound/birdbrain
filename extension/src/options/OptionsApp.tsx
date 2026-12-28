import { useCallback, useEffect, useState } from 'react'
import { PairingSection } from '@extension/options/PairingSection'
import { BASE_URL, getStatus } from '@extension/utils/api'
import { openInApp } from '@extension/utils/appLink'
import { applyExtensionTheme } from '@extension/utils/theme'
import { extensionVersionOf } from '@shared/extensionVersion'

// This page pairs the browser with the app (#2379) and otherwise reads: the
// connection and the app's screenshot setting. Every other control the operator
// might expect to find here lives in the desktop app, which the footnote says.

const REFRESH_MS = 30_000

type Phase = 'loading' | 'connected' | 'unpaired' | 'offline'

// ---------- Icons ----------
// Geometry mirrors the popup's own set (PopupApp.tsx) so the two extension
// surfaces draw the same shapes; the popup keeps its copies module-private.

const Lock = () => (
  <svg
    width={13}
    height={13}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    className="mt-px shrink-0 text-text-faint"
  >
    <rect x="3" y="11" width="18" height="11" rx="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
)

const Logo = () => (
  <span className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-[5px] bg-accent">
    <svg
      className="h-[15px] w-[15px] text-white"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <circle cx="12" cy="12" r="6" />
      <circle cx="12" cy="12" r="2" />
    </svg>
  </span>
)

// ---------- Copy, per state ----------
// Each state the operator can act on says what to do next rather than leaving a
// blank field.

function connectionLabel(phase: Phase): { text: string; dot: string; tone: string } {
  if (phase === 'connected') {
    return { text: 'Connected', dot: 'bg-emerald-500', tone: 'text-emerald-500' }
  }
  if (phase === 'offline') {
    return { text: 'Not connected', dot: 'bg-text-faint', tone: 'text-text-muted' }
  }
  if (phase === 'unpaired') {
    return { text: 'Not paired', dot: 'bg-text-faint', tone: 'text-text-muted' }
  }
  return { text: 'Checking', dot: 'bg-text-faint', tone: 'text-text-muted' }
}

function connectionNote(phase: Phase): string {
  if (phase === 'offline') {
    return 'Birdbrain is not running. Open the desktop app and this page reconnects on its own.'
  }
  if (phase === 'unpaired') {
    return 'Birdbrain is running. This browser can send it nothing until the two are paired.'
  }
  return 'The desktop app must be running. Status refreshes every 30 seconds.'
}

function screenshotPill(phase: Phase, captureScreenshots: boolean): { text: string; dot: string } {
  if (phase !== 'connected') return { text: 'Unknown', dot: 'bg-text-faint' }
  return captureScreenshots
    ? { text: 'On', dot: 'bg-emerald-500' }
    : { text: 'Off', dot: 'bg-text-faint' }
}

const SCREENSHOT_COPY =
  'Set in the app under Settings → Capture. MHTML and page text are captured either way. ' +
  'Very tall pages may have their screenshots cut short. Full-page and scrolling captures scroll ' +
  'the page while frames are taken — Birdbrain hides its own toast, highlights and overlays ' +
  'during the shot so they never appear in the evidence image.'

function screenshotNote(phase: Phase): string | null {
  if (phase === 'unpaired') {
    return 'Pair this browser to see the setting that is actually in force.'
  }
  if (phase !== 'offline') return null
  return 'Open the desktop app to see the setting that is actually in force.'
}

// ---------- Page ----------

export function OptionsPage() {
  const [phase, setPhase] = useState<Phase>('loading')
  const [captureScreenshots, setCaptureScreenshots] = useState(false)

  const version = extensionVersionOf(chrome.runtime.getManifest())

  const refresh = useCallback(async (): Promise<void> => {
    try {
      // The case list is the one part of the payload this page never shows.
      const status = await getStatus({ includeCases: false })
      if (status.theme) applyExtensionTheme(status.theme)
      setPhase(!status.running ? 'offline' : status.paired ? 'connected' : 'unpaired')
      if (status.paired) setCaptureScreenshots(status.captureScreenshots)
    } catch {
      setPhase('offline')
    }
  }, [])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])

  function handlePaired(): void {
    void refresh()
    // The service worker would otherwise not know until its next 30 s status check.
    void chrome.runtime.sendMessage({ type: 'CASE_ACTIVATED' }).catch(() => {})
  }

  const connection = connectionLabel(phase)
  const pill = screenshotPill(phase, captureScreenshots)
  const screenshotHint = screenshotNote(phase)

  return (
    <main className="mx-auto max-w-[520px] px-[26px] pt-10 pb-12 font-body">
      <div className="flex items-center gap-[10px]">
        <Logo />
        <div>
          <h1 className="font-display text-[15px] font-bold text-text-primary">Birdbrain</h1>
          <p className="text-[11px] text-text-muted">Extension options &middot; v{version}</p>
        </div>
      </div>

      <div className="mt-[22px] rounded-lg border border-border bg-card">
        <section className="border-b border-border px-4 py-[14px]">
          <h2 className="text-xs font-semibold text-text-primary">Connection</h2>
          <div className="mt-2 flex items-center gap-2">
            <span className="flex-1 rounded-md border border-border bg-canvas px-[10px] py-[6px] font-mono text-[11.5px] text-text-secondary">
              {BASE_URL}
            </span>
            <span
              role="status"
              className={`inline-flex items-center gap-[5px] text-[11px] ${connection.tone}`}
            >
              <span className={`h-[6px] w-[6px] rounded-full ${connection.dot}`} />
              {connection.text}
            </span>
          </div>
          <p className="mt-[6px] text-[10.5px] text-text-faint">{connectionNote(phase)}</p>
        </section>

        <PairingSection refused={phase === 'unpaired'} onPaired={handlePaired} />

        <section className="px-4 py-[14px]">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold text-text-primary">Screenshots</h2>
            <span className="inline-flex items-center gap-[5px] rounded-full border border-border px-[9px] py-[2px] text-[10.5px] font-semibold text-text-secondary">
              <span className={`h-[5px] w-[5px] rounded-full ${pill.dot}`} />
              {pill.text}
            </span>
          </div>
          <p className="mt-[5px] text-[10.5px] leading-[1.55] text-text-faint">{SCREENSHOT_COPY}</p>
          {screenshotHint && (
            <p className="mt-[5px] text-[10.5px] leading-[1.55] text-text-faint">
              {screenshotHint}
            </p>
          )}
        </section>
      </div>

      <div className="mt-3 flex gap-[9px] rounded-lg border border-border bg-canvas px-[14px] py-3">
        <Lock />
        <p className="text-[11px] leading-[1.55] text-text-muted">
          Cases, Selectors and the ignore list are managed in the Birdbrain app.{' '}
          <button
            type="button"
            onClick={() => openInApp('settings')}
            className="cursor-pointer border-none bg-transparent p-0 font-body text-[11px] font-semibold text-accent hover:underline"
          >
            Open Birdbrain settings
          </button>
        </p>
      </div>
    </main>
  )
}
