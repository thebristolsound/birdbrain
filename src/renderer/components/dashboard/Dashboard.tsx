import { useRef, useCallback } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery } from '@tanstack/react-query'
import { useAppStore } from '@renderer/stores/appStore'
import { casesQueryOptions, useCasesMutations } from '@renderer/lib/api/cases'
import { captureCountsQueryOptions } from '@renderer/lib/api/captures'
import { failedRead } from '@renderer/components/ui'
import { useCaseArchiveImport } from '@renderer/components/dashboard/cases/useCaseArchiveImport'
import { ImportCaseDialog } from '@renderer/components/dashboard/cases/ImportCaseDialog'
import { HeroSection } from '@renderer/components/dashboard/HeroSection'
import { RecentCases } from '@renderer/components/dashboard/RecentCases'
import { RecentActivityFeed } from '@renderer/components/dashboard/RecentActivityFeed'
import { ExtensionBanner } from '@renderer/components/dashboard/ExtensionBanner'
import { DashboardFooter } from '@renderer/components/dashboard/DashboardFooter'

export function Dashboard() {
  const navigate = useNavigate()
  const casesRead = useQuery(casesQueryOptions)
  const countsRead = useQuery(captureCountsQueryOptions)
  const cases = casesRead.data
  const { update, remove } = useCasesMutations()
  const connectedToExtension = useAppStore((s) => s.connectedToExtension)
  const extensionVersions = useAppStore((s) => s.extensionVersions)
  const {
    report: importReport,
    error: importError,
    start: handleImportCase,
    close: closeImport
  } = useCaseArchiveImport()

  const recentCasesRef = useRef<HTMLDivElement>(null)

  const handleSelectCase = useCallback(
    (id: string) => {
      navigate({ to: '/cases/$caseId', params: { caseId: id } })
    },
    [navigate]
  )

  const handleNewCase = useCallback(() => {
    navigate({ to: '/cases/new' })
  }, [navigate])

  const handleOpenRecent = useCallback(() => {
    recentCasesRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [])

  const handleRenameCase = useCallback(
    async (id: string, name: string) => {
      await update.mutateAsync({ id, name })
    },
    [update]
  )

  const handleDeleteCase = useCallback(
    async (id: string) => {
      await remove.mutateAsync(id)
    },
    [remove]
  )

  return (
    <div data-testid="dashboard" className="grid-bg min-h-full">
      <HeroSection
        onNewInvestigation={handleNewCase}
        onOpenRecent={handleOpenRecent}
        onImportCase={handleImportCase}
      />

      {importError && (
        <div className="px-8 pb-4">
          <div
            role="alert"
            className="max-w-3xl mx-auto rounded border border-danger-line bg-danger-surface px-3 py-2 text-sm text-danger-fg"
          >
            {importError}
          </div>
        </div>
      )}

      <div ref={recentCasesRef}>
        <RecentCases
          cases={cases}
          captureCounts={countsRead.data}
          casesFailure={failedRead(['cases', casesRead])}
          countsFailure={failedRead(['capture counts', countsRead])}
          onSelectCase={handleSelectCase}
          onNewCase={handleNewCase}
          onRenameCase={handleRenameCase}
          onDeleteCase={handleDeleteCase}
        />
      </div>

      {cases && cases.length > 0 && <RecentActivityFeed />}

      <div className="px-8 pb-16">
        <div className="max-w-5xl mx-auto">
          <ExtensionBanner connected={connectedToExtension} versions={extensionVersions} />
        </div>
      </div>

      <DashboardFooter />

      {importReport && <ImportCaseDialog report={importReport} onClose={closeImport} />}
    </div>
  )
}
