import { useState } from 'react'
import { Puzzle, FolderOpen, CheckCircle, BookOpen } from 'lucide-react'
import { Badge, Card, Button } from '@renderer/components/ui'
import { openExtensionFolder } from '@renderer/lib/api/system'
import { startTour } from '@renderer/components/onboarding/startTour'
import { SignalText } from '@renderer/components/status/SignalText'
import { EXTENSIONS_PAGE } from '@renderer/components/status/statusGroupModel'
import { versionsDiffer, type ExtensionVersions } from '@renderer/lib/extensionVersion'
import { cn } from '@renderer/lib/utils'

interface ExtensionBannerProps {
  connected: boolean
  /** The connected extension's reported version beside the app's, or null while none is. */
  versions?: ExtensionVersions | null
}

const ROW = 'p-[var(--d-card)] flex items-center justify-between gap-5'

export function ExtensionBanner({ connected, versions = null }: ExtensionBannerProps) {
  const [folderError, setFolderError] = useState<string | null>(null)

  const handleOpenFolder = async () => {
    setFolderError(null)
    try {
      await openExtensionFolder()
    } catch (err) {
      setFolderError('Could not open the extension folder. Reinstall Birdbrain, then try again.')
      console.error('Failed to open extension folder:', err)
    }
  }

  const connectedRow = (
    <>
      <div className="flex items-center gap-5">
        <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center flex-shrink-0">
          <CheckCircle className="h-6 w-6 text-success-fg" />
        </div>
        <div>
          <h4 className="font-display font-bold text-sm text-text-primary">
            Browser Extension Connected
          </h4>
        </div>
      </div>
      <div className="flex items-center gap-3">
        <Badge
          variant="success"
          size="pill"
          className="h-auto px-3 py-1 font-display text-[11px] font-semibold"
        >
          <CheckCircle className="h-3.5 w-3.5" />
          Connected
        </Badge>
      </div>
    </>
  )

  // An extension from another release still connects, so the row stays and the advice is added
  // under it (#631). The versions show here only; the status rows are too narrow for both.
  const advice = connected && versions && versionsDiffer(versions) ? versions : null

  // The mock's `browser` anchor rings a top-bar Browser button that opens a
  // simulated Chrome window. This app has neither, so the tour step rings the
  // banner it is actually describing — present in both connected states, and on
  // the dashboard route the step already declares. Sent back as #707.
  return (
    <Card data-tour="browser" className={cn('mt-8', advice ? 'overflow-hidden' : ROW)}>
      {advice ? (
        <>
          <div className={ROW}>{connectedRow}</div>
          <div
            data-testid="extension-version-advice"
            className="flex flex-col gap-2 border-t border-border px-[var(--d-card)] pb-3.5 pt-2.5 text-xs text-text-secondary"
          >
            <p className="flex gap-2">
              <span
                aria-hidden="true"
                className="mt-1 h-2 w-2 shrink-0 rounded-full shadow-[inset_0_0_0_1.5px_var(--color-warning-mark)] forced-colors:border-2"
              />
              <span>
                <SignalText
                  text={`The extension's version does not match this app. Reload it at ${EXTENSIONS_PAGE}. If the versions still differ, load the extension folder below, then remove any other Birdbrain entry.`}
                />
              </span>
            </p>
            <p className="pl-4 font-mono text-[11px] text-text-muted">
              {advice.version === null
                ? 'Extension version not reported'
                : `Extension ${advice.version}`}
              {` · this app ${advice.appVersion}`}
            </p>
            <div className="pl-4">
              <button
                type="button"
                onClick={handleOpenFolder}
                className="text-xs text-accent underline underline-offset-2"
              >
                Open extension folder
              </button>
              {folderError && (
                <p role="alert" className="mt-2 text-xs text-danger-fg">
                  {folderError}
                </p>
              )}
            </div>
          </div>
        </>
      ) : connected ? (
        connectedRow
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-5">
            <div className="w-12 h-12 rounded-2xl bg-accent-subtle border border-accent/20 flex items-center justify-center flex-shrink-0">
              <Puzzle className="h-6 w-6 text-accent" />
            </div>
            <div>
              <h4 className="font-display font-bold text-sm text-text-primary mb-0.5">
                Install the Browser Extension
              </h4>
              <p className="text-[11px] text-text-muted leading-relaxed">
                Open extension folder reveals the bundled files in your file manager. Follow the
                install walkthrough to load them in your browser and pair it with this app.
              </p>
              {folderError && (
                <p role="alert" className="mt-2 text-xs text-danger-fg">
                  {folderError}
                </p>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-3 whitespace-nowrap">
            <button
              data-testid="extension-banner-install-walkthrough"
              onClick={() => startTour('ext')}
              className="flex h-7 items-center gap-2 px-[11px] font-display font-medium text-xs rounded-md border border-border-strong text-text-muted hover:bg-elevated hover:text-text-primary transition-colors"
            >
              <BookOpen className="h-3.5 w-3.5" />
              Install walkthrough
            </button>
            <Button
              onClick={handleOpenFolder}
              className="gap-2 px-3.5 font-display font-bold active:scale-[0.98]"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              Open extension folder
            </Button>
          </div>
        </>
      )}
    </Card>
  )
}
