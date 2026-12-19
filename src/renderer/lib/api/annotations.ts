import { queryOptions, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { SaveAnnotationsParams, UpsertAnnotationPinParams } from '@shared/ipc'
import type { CaptureAnnotations } from '@shared/types'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'

export const annotationsQueryOptions = (captureId: string) =>
  queryOptions({
    queryKey: queryKeys.annotations(captureId),
    queryFn: () => birdbrain.annotations.get(captureId)
  })

// Kept for a Capture while any save of its layer is unanswered. Saves are numbered as they are sent.
interface UnansweredSaves {
  // The last layer known to be stored, never a pending one.
  stored: CaptureAnnotations | null
  // The highest number answered with a stored layer, or 0. A lower one's answer is older.
  storedBy: number
  newest: number
  unanswered: Set<number>
}

// Outside the hook: the editor that sent a save is often gone when the answer comes, and another
// one has sent the next.
const savesByClient = new WeakMap<QueryClient, Map<string, UnansweredSaves>>()

function savesOf(client: QueryClient) {
  const saves = savesByClient.get(client) ?? new Map<string, UnansweredSaves>()
  savesByClient.set(client, saves)
  return saves
}

// A sync round can bring another member's annotations to a Capture that is open (#2546). A Capture
// with a save unanswered is left alone, since a read would put the stored layer over the pending
// one: the last answer reads it again.
export function refetchAnnotationsAfterSync(client: QueryClient): void {
  const pending = savesOf(client)
  void client.invalidateQueries({
    queryKey: queryKeys.annotationsAll,
    predicate: ({ queryKey }) => !pending.has(queryKey[1] as string)
  })
}

const PENDING = 'pending:'

// Whether a cached layer is one being saved, not one read from the store.
export const isPendingLayer = (layer: CaptureAnnotations | null | undefined): boolean =>
  layer?.updatedAt.startsWith(PENDING) ?? false

// One save, by its number among those sent for its Capture.
interface Sent {
  saves: UnansweredSaves
  number: number
}

export function useAnnotationsMutations(captureId: string) {
  const queryClient = useQueryClient()
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.annotations(captureId) })
  }
  // A pin's text is a Note in its Case (#2540): writing, deleting or restoring a pin changes what
  // Notes lists. The Capture does not say its Case here, so every Case's notes are read again.
  const invalidatePin = () => {
    invalidate()
    queryClient.invalidateQueries({ queryKey: ['notes'] })
  }

  // A cached layer that is not a pending one was read from the store, or put there by `answered`.
  // Once one of these saves has answered with its layer, that says better what is stored.
  const noteStored = (saves: UnansweredSaves) => {
    const held = queryClient.getQueryData(annotationsQueryOptions(captureId).queryKey)
    if (!held || saves.storedBy > 0) return
    if (!isPendingLayer(held.annotations)) saves.stored = held.annotations
  }

  // `layer` is what the save stored, null when it left no layer, and absent when it failed.
  const answered = ({ saves, number }: Sent, layer?: CaptureAnnotations | null) => {
    saves.unanswered.delete(number)
    noteStored(saves)
    if (layer !== undefined && number > saves.storedBy) {
      saves.stored = layer
      saves.storedBy = number
    }
    // While the newest save is unanswered the cache keeps its layer, and an older answer only
    // changes what that save falls back to.
    if (!saves.unanswered.has(saves.newest)) {
      queryClient.setQueryData(
        annotationsQueryOptions(captureId).queryKey,
        (held) =>
          held && {
            ...held,
            annotations: saves.stored,
            // What a save stores has no author.
            ...(saves.storedBy > 0 && { annotationsAuthor: undefined })
          }
      )
    }
    // Read again only now: a read would put the stored layer over a pending one.
    if (saves.unanswered.size === 0) {
      savesOf(queryClient).delete(captureId)
      invalidate()
    }
  }

  const saveOptions = {
    mutationFn: (params: SaveAnnotationsParams) => birdbrain.annotations.save(params),
    // The layer being saved goes in at once. An editor opened on this Capture before the save
    // answers then starts from it, not from the layer before it, which that editor's own next
    // save would write back over this one.
    onMutate: async ({ shapes, imageWidth, imageHeight }: SaveAnnotationsParams) => {
      const { queryKey } = annotationsQueryOptions(captureId)
      // A read still in flight would answer with the layer before this save.
      await queryClient.cancelQueries({ queryKey })
      const saves = savesOf(queryClient).get(captureId) ?? {
        stored: null,
        storedBy: 0,
        newest: 0,
        unanswered: new Set<number>()
      }
      savesOf(queryClient).set(captureId, saves)
      noteStored(saves)
      const number = ++saves.newest
      saves.unanswered.add(number)
      queryClient.setQueryData(
        queryKey,
        (held) =>
          held && {
            ...held,
            annotations: {
              // Stands in for a first layer until the save answers with the stored one.
              ...(saves.stored ?? { captureId, schemaVersion: 1, updatedBy: null }),
              shapes,
              imageWidth,
              imageHeight,
              // A version of its own: an editor loads a layer only when the version changes, so
              // under the stored layer's version one that loaded this would keep it after the
              // save failed.
              updatedAt: `${PENDING}${crypto.randomUUID()}`
            }
          }
      )
      return { saves, number }
    },
    // The layer that was never stored comes out again, even if the read after it fails too.
    onError: (_error: unknown, _params: SaveAnnotationsParams, sent?: Sent) => {
      if (sent) answered(sent)
    },
    // The saved layer goes in before the editor is marked clean, or the editor would
    // load the layer read before this save. `invalidate` drops a read still in flight.
    onSuccess: (layer: CaptureAnnotations | null, _params: SaveAnnotationsParams, sent: Sent) =>
      answered(sent, layer)
  }
  const save = useMutation({ ...saveOptions, meta: { action: 'save annotations' } })
  // The same save, for an editor that shows a failure in its own banner rather than a toast.
  const saveQuietly = useMutation({
    ...saveOptions,
    meta: { action: 'save annotations', toast: false }
  })
  const upsertPin = useMutation({
    mutationFn: (params: UpsertAnnotationPinParams) => birdbrain.annotations.upsertPin(params),
    onSuccess: invalidatePin,
    meta: { action: 'save annotation pin' }
  })
  const deletePin = useMutation({
    mutationFn: (pinId: string) => birdbrain.annotations.deletePin(pinId, captureId),
    onSuccess: invalidatePin,
    meta: { action: 'delete annotation pin' }
  })
  const restorePin = useMutation({
    mutationFn: (pinId: string) => birdbrain.annotations.restorePin(pinId, captureId),
    onSuccess: invalidatePin,
    meta: { action: 'restore annotation pin' }
  })
  const deleteAll = useMutation({
    mutationFn: (id: string) => birdbrain.annotations.delete(id),
    onSuccess: invalidate,
    meta: { action: 'delete annotations' }
  })

  return { save, saveQuietly, upsertPin, deletePin, restorePin, deleteAll }
}
