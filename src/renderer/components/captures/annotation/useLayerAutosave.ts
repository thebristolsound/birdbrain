import { useCallback, useEffect, useRef, useState } from 'react'
import type { AnnotationShape } from '@shared/types'
import { useAnnotationsMutations } from '@renderer/lib/api/annotations'
import { birdbrain } from '@renderer/lib/birdbrain'
import { saveFailure, type SaveFailure } from '@renderer/components/captures/annotation/saveFailure'

// The editor this saves for: what the canvas holds, and whether it has a change not yet stored.
interface Editor {
  shapes: AnnotationShape[]
  dirty: boolean
  clearDirty: (saved: AnnotationShape[]) => void
}

interface Options {
  captureId: string
  editor: Editor
  imageWidth: number
  imageHeight: number
  // Whether the stored layer has loaded. Nothing is saved before it, because a save replaces it.
  loaded: boolean
}

// About 0.8 s after the last change, and every 30 s while a save has failed.
export const SAVE_DELAY_MS = 800
export const RETRY_MS = 30_000

// The last save sent in this sitting, if any: being written, stored, or refused.
type Outcome =
  | { kind: 'none' }
  | { kind: 'sending' }
  | { kind: 'saved' }
  | { kind: 'failed'; failure: SaveFailure }

// What the header shows. Idle until the first change of the sitting.
export type SaveStatus =
  | { status: 'idle' }
  | { status: 'saving' }
  | { status: 'saved' }
  | { status: 'failed'; failure: SaveFailure }

interface Latest {
  editor: Editor
  loaded: boolean
  outcome: Outcome
}

// Whether a save could store the editor's change. Nothing can store one on a Capture that is gone.
function storable({ editor, loaded, outcome }: Latest): boolean {
  if (!loaded || !editor.dirty) return false
  return !(outcome.kind === 'failed' && outcome.failure.kind === 'capture-deleted')
}

/**
 * Saves the editor's layer on its own (#2535): about 0.8 s after the last change, again every 30
 * seconds after a failure until one succeeds, at once on Retry, and once more when the editor
 * goes. A failure stays on screen as `failed` until a save succeeds, retries included, so leaving
 * stays held while one is sent; every annotation stays on the canvas meanwhile, because the editor
 * is left marked as changed.
 */
export function useLayerAutosave({ captureId, editor, imageWidth, imageHeight, loaded }: Options) {
  // The two `mutate` functions keep their identity across renders, so a save's progress does not
  // restart the wait for the next one.
  const { save, saveQuietly } = useAnnotationsMutations(captureId)
  const mutateLoudly = save.mutate
  const mutateQuietly = saveQuietly.mutate
  const [outcome, setOutcome] = useState<Outcome>({ kind: 'none' })

  // The latest of each, for timers and for the flushes that outlive the render they were made in.
  const latest = useRef({ editor, imageWidth, imageHeight, loaded, outcome })
  useEffect(() => {
    latest.current = { editor, imageWidth, imageHeight, loaded, outcome }
  })

  const params = useCallback(
    (shapes: AnnotationShape[]) => ({
      captureId,
      shapes,
      imageWidth: latest.current.imageWidth,
      imageHeight: latest.current.imageHeight
    }),
    [captureId]
  )

  const send = useCallback(() => {
    if (!storable(latest.current)) return
    const { shapes } = latest.current.editor
    if (latest.current.outcome.kind !== 'failed') setOutcome({ kind: 'sending' })
    // Its own banner says when it fails, so it does not toast. Only the newest send's answer
    // lands here: an older one's would describe a layer the canvas has moved past.
    mutateQuietly(params(shapes), {
      onSuccess: () => {
        latest.current.editor.clearDirty(shapes)
        setOutcome({ kind: 'saved' })
      },
      onError: (error) => setOutcome({ kind: 'failed', failure: saveFailure(error) })
    })
  }, [params, mutateQuietly])

  useEffect(() => {
    if (!editor.dirty || !loaded) return
    const timer = setTimeout(send, SAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [editor.dirty, editor.shapes, loaded, send])

  // Tries again with no further change, until a save succeeds or there is nothing to retry.
  useEffect(() => {
    if (outcome.kind !== 'failed' || !outcome.failure.retries) return
    const timer = setTimeout(send, RETRY_MS)
    return () => clearTimeout(timer)
  }, [outcome, send])

  // The editor goes with its Capture or its tab: the change is sent once more, and a failure
  // then toasts, since the banner has gone with it. Intentional empty deps: unmount only.
  useEffect(
    () => () => {
      if (storable(latest.current)) mutateLoudly(params(latest.current.editor.shapes))
    },
    []
  )

  // Closing the window: the change is sent at once, straight to main, since the page may be gone
  // before a save could start. The window is held only while a save has failed, with the banner
  // saying why: a hold also cancels a quit after main has begun shutting down, so it is kept to
  // the case where the change is known not to be stored. The retry it sends then lands here.
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!storable(latest.current)) return
      if (latest.current.outcome.kind !== 'failed') {
        void birdbrain.annotations.save(params(latest.current.editor.shapes)).catch(() => {})
        return
      }
      event.preventDefault()
      event.returnValue = ''
      send()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [params, send])

  let status: SaveStatus
  if (outcome.kind === 'failed') status = { status: 'failed', failure: outcome.failure }
  else if (editor.dirty || outcome.kind === 'sending') status = { status: 'saving' }
  else if (outcome.kind === 'saved') status = { status: 'saved' }
  else status = { status: 'idle' }

  return { status, retry: send }
}
