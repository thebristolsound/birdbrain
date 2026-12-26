import { useEffect, useRef, useState } from 'react'
import { useSelectorsMutations } from '@renderer/lib/api/selectors'
import type { SelectorRematchedStatus } from '@shared/ipc'

export type SelectorRescanStatus = 'idle' | 'running' | 'done' | 'error'

interface PendingPass {
  // null until `selectors:rescan` resolves.
  passId: string | null
  // How passes ended while `passId` was still null, keyed by their ids. React
  // Query delivers the resolved id on a later turn, so a short pass can report
  // first.
  endedEarly: Map<string, SelectorRematchedStatus>
}

/**
 * Drives the operator-invoked selector backfill (#829).
 *
 * `selectors:rescan` resolves as soon as the pass is scheduled, so the mutation's
 * own pending state says nothing about whether rows were written. `done` is set
 * only by the `event:selector:rematched` whose `passId` is the one that call
 * returned, so another pass over the same selector never settles this one.
 */
export function useSelectorRescan(caseId: string) {
  const { rescan } = useSelectorsMutations(caseId)
  const [status, setStatus] = useState<SelectorRescanStatus>('idle')
  // A ref rather than state: the subscription is installed once, so reading the
  // pending pass from a closure over state would pin it to its mount-time value.
  const pendingPass = useRef<PendingPass | null>(null)
  // Bumped by every run and every reset. A mutation callback that does not own
  // the current token belongs to a rescan the operator has moved on from:
  // without this, selecting another signal and then having the abandoned invoke
  // come back `null` or rejected paints "Rescan failed" onto the selector now
  // on screen, for a rescan nobody asked for. Only reset needs the guard — a
  // second run() replaces React Query's stored mutate callbacks, so a superseded
  // run's callbacks never fire in that case.
  const requestToken = useRef(0)

  // 'error' is reported as-is: a pass that failed part-way may still have
  // inserted rows, and saying "done" would overstate what ran.
  const settle = (outcome: SelectorRematchedStatus): void => {
    pendingPass.current = null
    setStatus(outcome)
  }

  useEffect(() => {
    return window.birdbrain.onSelectorRematched(({ passId, status: outcome }) => {
      const pending = pendingPass.current
      if (!pending) return
      if (pending.passId === null) pending.endedEarly.set(passId, outcome)
      else if (pending.passId === passId) settle(outcome)
    })
  }, [])

  const reset = (): void => {
    requestToken.current += 1
    pendingPass.current = null
    setStatus('idle')
  }

  const run = (selectorId: string): void => {
    requestToken.current += 1
    const token = requestToken.current
    const pending: PendingPass = { passId: null, endedEarly: new Map() }
    pendingPass.current = pending
    setStatus('running')
    rescan.mutate(selectorId, {
      onSuccess: (passId) => {
        if (requestToken.current !== token) return
        // The selector was gone by the time main read it, so no pass exists and
        // no event will ever clear 'running'. Reported as an error rather than
        // dropped quietly: the operator asked for a rescan that did not happen.
        if (passId === null) {
          settle('error')
          return
        }
        pending.passId = passId
        const outcome = pending.endedEarly.get(passId)
        if (outcome) settle(outcome)
      },
      onError: () => {
        if (requestToken.current !== token) return
        settle('error')
      }
    })
  }

  return { status, run, reset }
}
