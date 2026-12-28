import { useState, useEffect, useRef } from 'react'
import { useNavigate } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { casesQueryOptions } from '@renderer/lib/api/cases'
import { settingsQueryOptions } from '@renderer/lib/api/settings'
import { takeDeepLink } from '@renderer/lib/api/system'
import { followDeepLink } from '@renderer/lib/deepLink'
import type { BirdbrainSettings } from '@shared/types'

type Section = BirdbrainSettings['lastActiveSection']

type RestorableSection = Exclude<Section, 'settings' | 'selectors' | 'tags'>

const SECTION_PATHS: Record<RestorableSection, string> = {
  overview: '/cases/$caseId/overview',
  captures: '/cases/$caseId/captures',
  notes: '/cases/$caseId/notes',
  signals: '/cases/$caseId/signals',
  data: '/cases/$caseId/data'
}

// Sections that no longer exist as routes (#400/#700) but are still written in
// settings files from before this release. Mapped rather than left to the
// fallback below, so an operator who was last on Selectors lands on the screen
// that replaced it instead of on Captures.
const LEGACY_SECTIONS: Record<'selectors' | 'tags', RestorableSection> = {
  selectors: 'signals',
  tags: 'signals'
}

interface ResolveInput {
  lastActiveCaseId: string | null
  lastActiveSection: Section
  cases: Array<{ id: string }>
}

type RouteResult = { to: '/' } | { to: '/settings' } | { to: string; params: { caseId: string } }

export function resolveStartRoute(input: ResolveInput): RouteResult {
  const { lastActiveCaseId, lastActiveSection, cases } = input

  if (cases.length === 0) {
    return { to: '/' }
  }

  if (lastActiveSection === 'settings') {
    return { to: '/settings' }
  }

  const section: RestorableSection =
    lastActiveSection === 'selectors' || lastActiveSection === 'tags'
      ? LEGACY_SECTIONS[lastActiveSection]
      : lastActiveSection in SECTION_PATHS
        ? (lastActiveSection as RestorableSection)
        : 'captures'

  const matchedCase = lastActiveCaseId ? cases.find((c) => c.id === lastActiveCaseId) : null
  const targetCase = matchedCase ?? cases[0]

  return {
    to: SECTION_PATHS[section],
    params: { caseId: targetCase.id }
  }
}

export function useSessionRestore() {
  const [restoring, setRestoring] = useState(true)
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { data: cases, isLoading, isError } = useQuery(casesQueryOptions)
  const hasRestoredRef = useRef(false)

  useEffect(() => {
    if (hasRestoredRef.current) return
    if (isLoading) return
    if (cases === undefined && !isError) return

    // Once only, and with no cleanup: the cases can change while the restore waits, which runs this
    // effect again, and a restore given up then would leave the loading screen up for good.
    hasRestoredRef.current = true

    async function startRoute(): Promise<RouteResult | null> {
      if (isError) return null
      const settings = await queryClient.fetchQuery(settingsQueryOptions)
      return resolveStartRoute({
        lastActiveCaseId: settings.lastActiveCaseId,
        lastActiveSection: settings.lastActiveSection,
        cases: cases ?? []
      })
    }

    async function restore() {
      try {
        // A failed read opens the dashboard; the query cache logs the failure.
        const route = await startRoute().catch(() => null)
        // A deep link takes the place of the start route (#650). Asked for last, because main holds
        // each link until this call and sends it at once afterwards.
        const target = await takeDeepLink()
        if (target) await followDeepLink(target, navigate)
        else if (route) await navigate(route as Parameters<typeof navigate>[0])
      } finally {
        setRestoring(false)
      }
    }

    void restore()
  }, [isLoading, isError, cases, navigate, queryClient])

  return { restoring }
}
