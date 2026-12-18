import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { animate } from 'motion/react'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import type { AnnotationShape } from '@shared/types'
import { annotationsQueryOptions, useAnnotationsMutations } from '@renderer/lib/api/annotations'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import { PinCommentPopover } from '@renderer/components/captures/annotation/PinCommentPopover'
import { PinLegend, type PinLegendRow } from '@renderer/components/captures/annotation/PinLegend'
import {
  isPin,
  pinPopoverStyle,
  type PinAnnotation
} from '@renderer/components/captures/annotation/pinGeometry'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import { useAnnotationKeyboardShortcuts } from '@renderer/components/captures/annotation/keyboardShortcuts'
import type { useAnnotationEditor } from '@renderer/components/captures/annotation/useAnnotationEditor'
import type { useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'

type EditorApi = ReturnType<typeof useAnnotationEditor>
type ZoomPanApi = ReturnType<typeof useZoomPan>

interface Props {
  captureId: string
  imageUrl: string
  imageWidth: number
  imageHeight: number
  containerWidth: number
  containerHeight: number
  editor: EditorApi
  zoomPan: ZoomPanApi
  overlayVisible: boolean
  // Shift+A, and a drawing tool's key pressed while the annotations are hidden.
  toggleOverlay: () => void
  nudgeHidden: () => void
  // Reading shows the annotations with no tool; annotating edits them.
  annotating: boolean
  onStartAnnotating: () => void
  onStopAnnotating: () => void
  // Closes a menu of the toolbar's, and says whether one was open.
  closeMenu: () => boolean
  // Animated zoom for the buttons and keys; the wheel and a drag stay immediate.
  zoomBy: (delta: number) => void
  fit: () => void
  oneToOne: () => void
}

const EMPTY_ANNOTATIONS_VERSION_MARKER = '__empty__'

export function AnnotationEditor(props: Props) {
  const {
    captureId,
    imageUrl,
    imageWidth,
    imageHeight,
    containerWidth,
    containerHeight,
    editor,
    zoomPan,
    overlayVisible,
    toggleOverlay,
    nudgeHidden,
    annotating,
    onStartAnnotating,
    onStopAnnotating,
    closeMenu,
    zoomBy,
    fit,
    oneToOne
  } = props

  const { data: bundle } = useQuery(annotationsQueryOptions(captureId))
  const mutations = useAnnotationsMutations(captureId)
  const { setShapes, dirty } = editor

  const [popoverPinShapeId, setPopoverPinShapeId] = useState<string | null>(null)
  // The pin dropped in this sitting whose note has not been added yet.
  const [draftPinShapeId, setDraftPinShapeId] = useState<string | null>(null)
  const [legendOpenShapeId, setLegendOpenShapeId] = useState<string | null>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const syncedAnnotationsVersionRef = useRef<string | null>(null)
  const annotationsVersion = bundle?.annotations?.updatedAt ?? EMPTY_ANNOTATIONS_VERSION_MARKER
  // Not the query's success: a read that fails after a failed save still leaves the stored layer
  // held, and the canvas has to go back to it.
  const held = bundle !== undefined

  // In the commit itself, so no change can be made after the editor is marked clean
  // and then be lost to the layer loaded here.
  useLayoutEffect(() => {
    if (!held || dirty) return
    if (syncedAnnotationsVersionRef.current === annotationsVersion) return
    setShapes(bundle?.annotations?.shapes ?? [])
    syncedAnnotationsVersionRef.current = annotationsVersion
  }, [held, dirty, setShapes, bundle?.annotations?.shapes, annotationsVersion])

  const closePopover = () => {
    setPopoverPinShapeId(null)
    setDraftPinShapeId(null)
  }

  // Leaving takes the open note and the selection with it, so reading starts clean.
  const [wasAnnotating, setWasAnnotating] = useState(annotating)
  if (annotating !== wasAnnotating) {
    setWasAnnotating(annotating)
    if (!annotating) {
      closePopover()
      setLegendOpenShapeId(null)
    }
  }
  const handleZoomAt = (delta: number, cx: number, cy: number) => {
    closePopover()
    zoomPan.zoomAt(delta, cx, cy)
  }
  const handlePan = (dx: number, dy: number) => {
    closePopover()
    zoomPan.setPan(dx, dy)
  }
  const handleResetView = () => {
    closePopover()
    zoomPan.reset()
  }

  // The layer fades out and back in 250 ms; hidden, it draws nothing.
  const reduce = useReduceMotion()
  const [fade, setFade] = useState(overlayVisible ? 1 : 0)
  // Where a fade starts: the opacity the last one reached, even one cut short.
  const fadeRef = useRef(fade)
  useEffect(() => {
    if (reduce) return
    const controls = animate(fadeRef.current, overlayVisible ? 1 : 0, {
      duration: 0.25,
      ease: 'easeOut',
      onUpdate: (value) => {
        fadeRef.current = value
        setFade(value)
      }
    })
    return () => controls.stop()
  }, [overlayVisible, reduce])
  const layerOpacity = reduce ? (overlayVisible ? 1 : 0) : fade

  useAnnotationKeyboardShortcuts({
    annotating,
    start: onStartAnnotating,
    toggleOverlay,
    nudgeHidden,
    escape: () => {
      if (closeMenu()) return
      if (popoverPinShapeId !== null) {
        closePopover()
        return
      }
      if (editor.selectedIds.length > 0) {
        editor.select(null)
        setLegendOpenShapeId(null)
        return
      }
      onStopAnnotating()
    },
    setTool: editor.setTool,
    getTool: () => editor.tool,
    // No tool works until the stored layer is here: an edit before it would be saved over it.
    canUseTool: (tool) => held && (overlayVisible || tool === 'select' || tool === 'hand'),
    // While hidden, no key changes what the Operator cannot see (#2565): hidden annotations
    // cannot be seen to be selected, moved or deleted.
    removeSelected: () => {
      if (overlayVisible) editor.removeSelected()
    },
    selectAll: () => {
      if (overlayVisible) editor.selectAll()
    },
    nudge: (dx, dy) => {
      if (overlayVisible) editor.moveSelected(dx, dy)
    },
    undo: () => {
      if (overlayVisible) editor.undo()
    },
    redo: () => {
      if (overlayVisible) editor.redo()
    },
    zoomIn: () => {
      closePopover()
      zoomBy(1.25)
    },
    zoomOut: () => {
      closePopover()
      zoomBy(0.8)
    },
    resetView: () => {
      closePopover()
      fit()
    },
    oneToOne: () => {
      closePopover()
      oneToOne()
    }
  })

  // The latest editor state, for callbacks that outlive the render they were made in.
  const editorRef = useRef(editor)
  editorRef.current = editor
  const heldRef = useRef(held)
  useEffect(() => {
    heldRef.current = held
  }, [held])

  // Nothing is saved before the stored layer has loaded, because a save replaces it.
  useEffect(() => {
    if (!editor.dirty || !held) return
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      mutations.save.mutate(
        { captureId, shapes: editor.shapes, imageWidth, imageHeight },
        {
          onSuccess: () => editor.clearDirty(editor.shapes)
        }
      )
    }, 800)
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [editor.dirty, held, editor.shapes, captureId, imageWidth, imageHeight, mutations.save])

  // Flush on unmount if dirty. Intentional empty deps: this effect's cleanup must run only on unmount.
  // The cleanup reads the latest editor state via editorRef to avoid stale closure.
  useEffect(() => {
    return () => {
      const e = editorRef.current
      if (e.dirty && heldRef.current) {
        mutations.save.mutate({ captureId, shapes: e.shapes, imageWidth, imageHeight })
      }
    }
  }, [])

  const onPinDrop = async (x: number, y: number) => {
    const tempPinId = crypto.randomUUID()
    const pin = await mutations.upsertPin.mutateAsync({ captureId, id: tempPinId, body: '' })
    const draft: AnnotationShape = {
      kind: 'pin',
      id: crypto.randomUUID(),
      pinId: pin.id,
      x,
      y,
      number: pin.number
    }
    editor.beginDraft(draft)
    editor.commitDraft()
    setPopoverPinShapeId(draft.id)
    setDraftPinShapeId(draft.id)
  }

  const pinShapes = editor.shapes.filter(isPin).sort((a, b) => a.number - b.number)
  const pinMeta = (shape: PinAnnotation) => {
    const pin = bundle?.pins.find((p) => p.id === shape.pinId)
    const when = pin ? formatRelativeTime(pin.createdAt) : ''
    return when ? `Pin ${shape.number} · ${when}` : `Pin ${shape.number}`
  }
  const legendRows: PinLegendRow[] = pinShapes.map((shape) => ({
    shapeId: shape.id,
    number: shape.number,
    body: bundle?.pins.find((p) => p.id === shape.pinId)?.body ?? '',
    meta: pinMeta(shape)
  }))
  const toggleLegendRow = (shapeId: string) => {
    const next = legendOpenShapeId === shapeId ? null : shapeId
    setLegendOpenShapeId(next)
    // Selecting the pin draws its ring on the canvas, which is how the open
    // row points at the mark it describes.
    editor.select(next)
  }

  const popoverShape = pinShapes.find((s) => s.id === popoverPinShapeId)
  const popoverPin = popoverShape
    ? bundle?.pins.find((p) => p.id === popoverShape.pinId)
    : undefined

  return (
    <div className="relative h-full w-full">
      <AnnotationCanvas
        imageUrl={imageUrl}
        imageWidth={imageWidth}
        imageHeight={imageHeight}
        pinHue={bundle?.annotations?.authorHue}
        shapes={layerOpacity > 0 ? editor.shapes : []}
        shapesOpacity={layerOpacity}
        // Reading draws no draft, so a drag cut short by leaving is not left on the screen, nor
        // committed by the next release.
        draft={overlayVisible && annotating ? editor.draft : null}
        selectedIds={editor.selectedIds}
        onSelect={(ids) => {
          // A click on the canvas selects nothing while reading, where a selection would be the
          // start of an edit.
          if (!annotating) return
          editor.selectMany(ids)
          if (ids.length === 0) closePopover()
        }}
        onMove={editor.moveSelected}
        onShapeChange={editor.updateShape}
        deletion={editor.deletion}
        editable={overlayVisible && annotating && held}
        tool={editor.tool}
        color={editor.drawColor}
        strokeWidth={editor.drawStroke}
        onDraftBegin={editor.beginDraft}
        onDraftExtend={editor.extendDraft}
        onDraftCommit={editor.commitDraft}
        onPinDrop={onPinDrop}
        onPinClick={(pinId) => {
          if (!annotating) return
          const shape = pinShapes.find((s) => s.pinId === pinId)
          if (!shape) return
          setPopoverPinShapeId(shape.id)
          if (shape.id !== draftPinShapeId) setDraftPinShapeId(null)
        }}
        containerWidth={containerWidth}
        containerHeight={containerHeight}
        scale={zoomPan.scale}
        panX={zoomPan.panX}
        panY={zoomPan.panY}
        onZoomAt={handleZoomAt}
        onPan={handlePan}
        onResetView={handleResetView}
      />
      {overlayVisible && legendRows.length > 0 && (
        <PinLegend rows={legendRows} openShapeId={legendOpenShapeId} onToggle={toggleLegendRow} />
      )}
      <PinCommentPopover
        // Remounted per pin, so moving straight from one pin to another never
        // carries the first one's half-typed note or edit state across.
        key={popoverShape?.id ?? 'none'}
        open={annotating && overlayVisible && popoverShape !== undefined}
        isDraft={popoverShape !== undefined && popoverShape.id === draftPinShapeId}
        initialBody={popoverPin?.body ?? ''}
        meta={popoverShape ? pinMeta(popoverShape) : ''}
        style={
          popoverShape
            ? pinPopoverStyle(popoverShape, zoomPan, imageHeight, containerWidth)
            : undefined
        }
        saving={mutations.upsertPin.isPending}
        onSave={(body) => {
          if (!popoverShape) return
          mutations.upsertPin.mutate({ captureId, id: popoverShape.pinId, body })
          closePopover()
        }}
        onCancelDraft={() => {
          if (popoverShape) editor.removeShape(popoverShape.id)
          closePopover()
        }}
        onDelete={() => {
          if (popoverShape) editor.removeShape(popoverShape.id)
          closePopover()
        }}
        onClose={closePopover}
      />
    </div>
  )
}
