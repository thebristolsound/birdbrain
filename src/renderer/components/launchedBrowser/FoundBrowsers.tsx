import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { LaunchedBrowserOption } from '@shared/types'
import { Button, SectionLabel } from '@renderer/components/ui'
import { queryKeys } from '@renderer/lib/api/keys'
import {
  chooseBrowserExecutable,
  chosenBrowserRefusalQueryOptions,
  launchedBrowsersQueryOptions
} from '@renderer/lib/api/launchedBrowser'

// Found browsers in Settings (S1, `1a`). Main records a version only for a launch that passed
// its checks, so a row's version is the one from that launch.
export function FoundBrowsers() {
  const queryClient = useQueryClient()
  const { data: browsers, isError } = useQuery(launchedBrowsersQueryOptions)
  const [choosing, setChoosing] = useState(false)
  const [refusal, setRefusal] = useState('')
  const { data: savedRefusal } = useQuery(chosenBrowserRefusalQueryOptions)
  // A refused pick leaves the saved choice in place, so its refusal shows over the saved one.
  const shownRefusal = refusal || savedRefusal

  async function choose() {
    setChoosing(true)
    try {
      const chosen = await chooseBrowserExecutable()
      setRefusal('')
      if (chosen) {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.launchedBrowsers }),
          queryClient.invalidateQueries({ queryKey: queryKeys.chosenBrowserRefusal })
        ])
      }
    } catch (error) {
      setRefusal((error as Error).message)
    } finally {
      setChoosing(false)
    }
  }

  return (
    <section aria-labelledby="launched-browsers-heading" className="border-t border-border pt-4">
      <SectionLabel id="launched-browsers-heading" className="mb-2.5">
        Browsers for a Capture Session
      </SectionLabel>
      {isError && (
        <p role="alert" className="text-[11px] text-danger-fg">
          Birdbrain could not list the browsers it can launch.
        </p>
      )}
      {browsers?.length === 0 && (
        <p className="text-[11px] text-text-muted">
          Birdbrain found no supported browser in the usual install folders.
        </p>
      )}
      {browsers && browsers.length > 0 && (
        <ul className="flex flex-col rounded border border-border">
          {browsers.map((browser) => (
            <BrowserRow key={browser.executablePath} browser={browser} />
          ))}
        </ul>
      )}
      <div className="mt-2.5 flex items-center gap-2">
        <Button variant="outline" size="sm" onClick={() => void choose()} disabled={choosing}>
          Choose an executable…
        </Button>
      </div>
      {shownRefusal && (
        <p role="alert" className="mt-1 text-[11px] text-danger-fg">
          {shownRefusal}
        </p>
      )}
    </section>
  )
}

function BrowserRow({ browser }: { browser: LaunchedBrowserOption }) {
  const { label, executablePath, chosen, lastVersion } = browser
  return (
    <li className="flex items-center gap-2.5 border-b border-border px-2.5 py-[7px] text-xs last:border-b-0">
      <span data-browser-label className="font-semibold text-text-primary">
        {label}
      </span>
      {chosen && (
        <span title={executablePath} className="min-w-0 truncate font-mono text-[11px]">
          {executablePath}
        </span>
      )}
      {lastVersion && <span className="font-mono text-[11px]">{lastVersion}</span>}
      <span className="flex-1" />
      <span className="shrink-0 text-[11px] text-text-muted">
        {lastVersion ? 'last version recorded' : 'no version recorded'}
      </span>
    </li>
  )
}
