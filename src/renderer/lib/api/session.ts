import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type { SessionStateEvent } from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'

// Session control moved from the localhost HTTP server to IPC (#228); the
// server is extension-only now. Every mutation returns the new snapshot, so
// the cache is set from the response rather than refetched.
export const sessionQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.session,
    queryFn: () => birdbrain.session.snapshot()
  })

// The Cases the Case screen opened whose push from main is still to come. Main pushes the session
// state once for each activation, and a busy window can handle that push well after the reply, so
// the reply does not end the wait.
const openedHere: string[] = []

/** Whether a push naming this Case answers the Case screen opening it here. Takes one opening. */
export function takeOpenedHere(caseId: string): boolean {
  const index = openedHere.indexOf(caseId)
  if (index === -1) return false
  openedHere.splice(index, 1)
  return true
}

// Main pushes nothing for an activation it refuses. It answers one that a launched browser's pin
// holds off with the Case it kept.
async function openCaseHere(caseId: string): Promise<SessionStateEvent> {
  openedHere.push(caseId)
  try {
    const snapshot = await birdbrain.session.activateCase(caseId)
    if (snapshot.activeCaseId !== caseId) takeOpenedHere(caseId)
    return snapshot
  } catch (error) {
    takeOpenedHere(caseId)
    throw error
  }
}

export function useSessionMutations() {
  const queryClient = useQueryClient()
  const write = (snapshot: SessionStateEvent): void => {
    queryClient.setQueryData(queryKeys.session, snapshot)
  }

  const activateCase = useMutation({
    mutationFn: (caseId: string) => birdbrain.session.activateCase(caseId),
    onSuccess: write
  })

  // The Case screen's own activation. `activateCase` is for a launch, whose push opens the Case.
  const openCase = useMutation({
    mutationFn: openCaseHere,
    onSuccess: write
  })

  const start = useMutation({
    mutationFn: () => birdbrain.session.start(),
    onSuccess: write
  })

  const stop = useMutation({
    mutationFn: () => birdbrain.session.stop(),
    onSuccess: write
  })

  return { activateCase, openCase, start, stop }
}
