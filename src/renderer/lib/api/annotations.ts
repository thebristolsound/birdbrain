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
      // A version of its own: an editor loads a layer only when the version changes, so under the
      // stored layer's version one that loaded this would keep it after the save failed.
      const pendingVersion = `pending:${crypto.randomUUID()}`
      const before = queryClient.getQueryData(queryKey)?.annotations ?? null
      queryClient.setQueryData(
        queryKey,
        (held) =>
          held && {
            ...held,
            annotations: {
              // Stands in for a first layer until the save answers with the stored one.
              ...(before ?? { captureId, schemaVersion: 1, updatedBy: null }),
              shapes,
              imageWidth,
              imageHeight,
              updatedAt: pendingVersion
            }
          }
      )
      return { before, pendingVersion }
    },
    // The layer that was never stored comes out again, even if the read after it fails too.
    onError: (_error, _params, sent) => {
      queryClient.setQueryData(annotationsQueryOptions(captureId).queryKey, (held) =>
        held && sent && held.annotations?.updatedAt === sent.pendingVersion
          ? { ...held, annotations: sent.before }
          : held
      )
      invalidate()
    },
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
