import { queryOptions, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { PairingState } from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'

// The browsers paired with the app, and the code on show (#2379). Main pushes each change, and
// useServerStatus writes it into this query. The last-used times move without a push, so the
// query is read again each time the screen opens.
export const pairingQueryOptions = queryOptions({
  queryKey: queryKeys.pairing,
  queryFn: () => birdbrain.pairing.state(),
  staleTime: 0
})

export function followPairing(client: QueryClient): () => void {
  return window.birdbrain.onPairingChanged((state) => {
    client.setQueryData(queryKeys.pairing, state)
  })
}

export function usePairingMutations() {
  const queryClient = useQueryClient()
  const write = (state: PairingState): void => {
    queryClient.setQueryData(queryKeys.pairing, state)
  }

  const showCode = useMutation({ mutationFn: () => birdbrain.pairing.showCode(), onSuccess: write })
  const remove = useMutation({
    mutationFn: (id: string) => birdbrain.pairing.remove(id),
    onSuccess: write
  })

  return { showCode, remove }
}
