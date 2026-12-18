import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query'
import type { SaveAnnotationsParams, UpsertAnnotationPinParams } from '@shared/ipc'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'

export const annotationsQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.annotations(captureId),
    queryFn: () => birdbrain.annotations.get(captureId)
  })

export function useAnnotationsMutations(captureId: string) {
  const queryClient = useQueryClient()
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.annotations(captureId) })
  }

  const save = useMutation({
    mutationFn: (params: SaveAnnotationsParams) => birdbrain.annotations.save(params),
    // The layer being saved goes in at once. An editor opened on this Capture before the save
    // answers then starts from it, not from the layer before it, which that editor's own next
    // save would write back over this one.
    onMutate: async ({ shapes, imageWidth, imageHeight }) => {
      const { queryKey } = annotationsQueryOptions(captureId)
      // A read still in flight would answer with the layer before this save.
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData(queryKey, (held) => {
        if (!held) return held
        // Stands in for a first layer until the save answers with the stored one.
        const before = held.annotations ?? {
          captureId,
          schemaVersion: 1,
          updatedAt: '',
          updatedBy: null
        }
        return { ...held, annotations: { ...before, shapes, imageWidth, imageHeight } }
      })
    },
    // A failed save leaves the cache holding a layer that was never stored.
    onError: invalidate,
    // The saved layer goes in before the editor is marked clean, or the editor would
    // load the layer read before this save. `invalidate` drops a read still in flight.
    onSuccess: (annotations) => {
      queryClient.setQueryData(
        annotationsQueryOptions(captureId).queryKey,
        (held) => held && { ...held, annotations }
      )
      invalidate()
    },
    meta: { action: 'save annotations' }
  })
  const upsertPin = useMutation({
    mutationFn: (params: UpsertAnnotationPinParams) => birdbrain.annotations.upsertPin(params),
    onSuccess: invalidate,
    meta: { action: 'save annotation pin' }
  })
  const deletePin = useMutation({
    mutationFn: (pinId: string) => birdbrain.annotations.deletePin(pinId),
    onSuccess: invalidate,
    meta: { action: 'delete annotation pin' }
  })
  const deleteAll = useMutation({
    mutationFn: (id: string) => birdbrain.annotations.delete(id),
    onSuccess: invalidate,
    meta: { action: 'delete annotations' }
  })

  return { save, upsertPin, deletePin, deleteAll }
}
