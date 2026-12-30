import { ChevronRight, Settings, ArrowLeft } from 'lucide-react'
import logoImg from '@renderer/assets/logo.png'
import { Button } from '@renderer/components/ui'
import { useMatchRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { caseQueryOptions } from '@renderer/lib/api/cases'
import { SearchBar } from '@renderer/components/search/SearchBar'
import { PinNoteSearch } from '@renderer/components/notes/PinNoteSearch'
import { StatusGroup } from '@renderer/components/status/StatusGroup'
import { LaunchControl } from '@renderer/components/status/LaunchControl'
import { CaseMenu } from '@renderer/components/dashboard/CaseMenu'
import { useUpdateStatus } from '@renderer/hooks/useUpdateStatus'
import {
  WINDOW_CONTROLS_LEFT_PROPERTY,
  WINDOW_CONTROLS_RIGHT_PROPERTY
} from '@renderer/lib/windowControls'

// Margins that keep the bar's content clear of the native window controls: the OS title
// bar is hidden and this bar stands in for it. lib/windowControls.ts publishes the room
// each side needs. They go on the outermost item of each side rather than on the header,
// because the two side groups are `flex-1 basis-0` and padding on either would make them
// unequal, moving the search off the window's centre (e2e/topbar-layout.spec.ts). The
// -0.25rem is the logo's own `-ml-1`, which the inline margin replaces.
const START_INSET = {
  marginLeft: `calc(-0.25rem + var(${WINDOW_CONTROLS_LEFT_PROPERTY}, 0px))`
} as const
const END_INSET = { marginRight: `var(${WINDOW_CONTROLS_RIGHT_PROPERTY}, 0px)` } as const

// The room the right controls can have: the window's width less --bar-rest, which is what the left
// half and the search need at their least (344 pixels, and 472 where the Case name shows). Past it
// the one part of the controls that can give way does: the name of another Case in the recording
// mark. The layout measures the controls, so no count, word or icon in them is part of the sum.
const CONTROLS_ROOM = {
  maxWidth: `calc(100vw - var(--bar-rest) - var(${WINDOW_CONTROLS_LEFT_PROPERTY}, 0px))`
} as const

const HEADER_CLASS =
  'app-drag flex h-12 shrink-0 items-center gap-3 border-b border-border bg-surface px-4'

export function TopBar() {
  const navigate = useNavigate()
  const router = useRouter()
  const matchRoute = useMatchRoute()
  const { status: updateStatus } = useUpdateStatus()
  const updateAvailable =
    updateStatus?.state === 'available' || updateStatus?.state === 'downloaded'

  const isOnSettings = Boolean(matchRoute({ to: '/settings' }))
  // The rail shows on Case screens and the new-Case wizard (__root.tsx), and holds Settings at
  // its foot. Where there is no rail, Settings stays in this bar.
  const hasRail = Boolean(matchRoute({ to: '/cases/$caseId', fuzzy: true }))
  const isOnDashboard = Boolean(matchRoute({ to: '/' }))
  // The pattern also matches the wizard's literal `new` segment, which is not a case.
  const isOnWizard = Boolean(matchRoute({ to: '/cases/new' }))
  const caseMatch = isOnWizard ? false : matchRoute({ to: '/cases/$caseId', fuzzy: true })
  const activeCaseId = caseMatch ? (caseMatch as { caseId: string }).caseId : null

  const { data: activeCase, isPending: caseLoading } = useQuery({
    ...caseQueryOptions(activeCaseId ?? ''),
    enabled: !!activeCaseId
  })
  // The Case the capture control acts on. While the Case on a Case screen is still loading it is
  // the one the address names, so a click then does not ask which Case. An address that names
  // no Case, or one that could not be read, leaves none.
  const controlCaseId = activeCase?.id ?? (activeCaseId && caseLoading ? activeCaseId : null)
  // Simplified settings header
  if (isOnSettings) {
    return (
      <header className={HEADER_CLASS}>
        {/* Logo */}
        <div className="flex items-center gap-2 px-1 -ml-1" style={START_INSET}>
          <img src={logoImg} alt="Birdbrain" className="h-6 w-6" />
          <span className="font-display text-xs font-extrabold tracking-tight text-text-primary">
            Birdbrain
          </span>
        </div>

        {/* Return button */}
        <Button variant="ghost" size="sm" onClick={() => router.history.back()} className="gap-1.5">
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Return to Birdbrain</span>
        </Button>

        <div className="flex-1" />

        {/* How the app is doing, the same control as on a Case (2026-11-08 top bar), then the
            capture control, which carries the recording mark. A launched browser's mark opens the
            panel as a popover, since Settings has no rail (`2d`), and the extension's opens the
            capture menu. Open ‹Case› stays on the dashboard's. */}
        <StatusGroup />
        <div className="flex shrink-0 items-center gap-2" style={END_INSET}>
          <LaunchControl caseId={null} showOpenCase={false} />
        </div>
      </header>
    )
  }

  return (
    <header className={HEADER_CLASS}>
      {/* The side groups share what the search leaves equally, so the search sits at the
          window's centre until a side needs more than its half. The case name's track
          gives way first, down to 160 pixels; then the search shrinks. Below 1,000 pixels the
          name hides and its track narrows (design review of 2026-11-04). */}
      <div className="grid flex-1 basis-0 grid-cols-[max-content_max-content_minmax(10rem,max-content)] items-center gap-3 max-[1000px]:grid-cols-[max-content_max-content_minmax(2rem,max-content)]">
        {/* Logo — click to go home */}
        <button
          onClick={() => navigate({ to: '/' })}
          className="flex items-center gap-2 rounded-md px-1 -ml-1 hover:bg-elevated transition-colors"
          style={START_INSET}
          title="Home"
        >
          <img src={logoImg} alt="Birdbrain" className="h-6 w-6" />
          <span className="font-display text-xs font-extrabold tracking-tight text-text-primary">
            Birdbrain
          </span>
        </button>

        {/* The Case name opens the Case menu: Switch Case, sharing, the exports, Import and Case
            settings. A sync that is running or has stopped shows beside the name. */}
        {activeCaseId && (
          <>
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-faint" />
            <CaseMenu place="name" caseId={activeCaseId} caseData={activeCase ?? undefined} />
          </>
        )}
      </div>

      {/* The z-index lifts the results dropdown above sticky headers in the page below. */}
      {activeCaseId && (
        <div className="relative z-50 flex min-w-32 flex-[0_1_400px]">
          <SearchBar key={activeCaseId} caseId={activeCaseId} />
        </div>
      )}
      {activeCaseId && <PinNoteSearch key={activeCaseId} caseId={activeCaseId} />}

      {/* Right controls, on every screen: how the app is doing, then the capture control, the
          bar's one filled button at rest and the recording mark while a session records; then
          Settings, where no rail holds it. This bar is the only row of chrome above a Case
          screen. The outer box takes half of what the search leaves, and never less than its
          controls need, so the search gives way instead of sitting over them. Once the search
          is at its least, the recording mark cuts the name of another Case shorter. */}
      <div className="flex min-w-min flex-1 basis-0 justify-end">
        <div
          data-testid="topbar-controls"
          className="flex w-max min-w-min shrink-0 items-center gap-2 whitespace-nowrap [--bar-rest:472px] max-[1000px]:[--bar-rest:344px]"
          style={CONTROLS_ROOM}
        >
          <StatusGroup />
          {hasRail ? (
            <div className="flex items-center gap-2" style={END_INSET}>
              <LaunchControl caseId={controlCaseId} showOpenCase={false} />
            </div>
          ) : (
            <>
              <LaunchControl caseId={null} showOpenCase={isOnDashboard} />
              <Button
                variant="ghost"
                size="icon"
                onClick={() => navigate({ to: '/settings' })}
                title={updateAvailable ? 'Settings — update available' : 'Settings'}
                className="relative"
                style={END_INSET}
              >
                <Settings className="h-3.5 w-3.5" />
                {updateAvailable && (
                  <span
                    data-testid="topbar-update-dot"
                    className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-accent"
                  />
                )}
              </Button>
            </>
          )}
        </div>
      </div>
    </header>
  )
}
