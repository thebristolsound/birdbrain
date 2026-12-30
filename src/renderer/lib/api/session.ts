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

// The Case of each call made from its own screen whose push from main is still to come: the Case
// screen's activation, and the capture menu's activation and Capture Session start. Main pushes the
// session state once for each, and a busy window can handle that push well after the reply, so the
// reply does not end the wait.
const openedHere: string[] = []

/** Whether a push naming this Case answers a call made from its own screen. Takes one call. */
export function takeOpenedHere(caseId: string): boolean {
  const index = openedHere.indexOf(caseId)
  if (index === -1) return false
  openedHere.splice(index, 1)
  return true
}

// Main pushes nothing for a call it refuses. It answers an activation that a launched browser's
// pin holds off with the Case it kept, and a start with the Case that session records into.
async function fromHere(
  caseId: string,
  call: () => Promise<SessionStateEvent>
): Promise<SessionStateEvent> {
  openedHere.push(caseId)
  try {
    const snapshot = await call()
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

  // For a Case already on screen. `activateCase` is for a launch, whose push opens the Case.
  const openCase = useMutation({
    mutationFn: (caseId: string) => fromHere(caseId, () => birdbrain.session.activateCase(caseId)),
    onSuccess: write
  })

  // Main starts the session in its Active Case, so `caseId` is the one activated just before.
  const start = useMutation({
    mutationFn: (caseId: string) => fromHere(caseId, () => birdbrain.session.start()),
    onSuccess: write
  })

  const stop = useMutation({
    mutationFn: () => birdbrain.session.stop(),
    onSuccess: write
  })

  return { activateCase, openCase, start, stop }
}
