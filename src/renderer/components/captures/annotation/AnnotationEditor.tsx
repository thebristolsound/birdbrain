import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnnotationShapeSchema } from '@shared/schemas'
import { useQuery } from '@tanstack/react-query'
import { animate } from 'motion/react'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import type { AnnotationShape } from '@shared/types'
import { annotationsQueryOptions, useAnnotationsMutations } from '@renderer/lib/api/annotations'
import { caseQueryOptions } from '@renderer/lib/api/cases'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import {
  PinCommentPopover,
  type PinNoteText
} from '@renderer/components/captures/annotation/PinCommentPopover'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'
import { PIN_FILTER_ATTRIBUTE } from '@renderer/components/captures/annotation/PinsTab'
import { stepPin } from '@renderer/components/captures/annotation/pinsTabModel'
import {
  isPin,
  pinPopoverStyle,
  type PinAnnotation
} from '@renderer/components/captures/annotation/pinGeometry'
import {
  PIN_UNDER_REDACTION,
  pinsUnderRedaction
} from '@renderer/components/captures/annotation/pinWarning'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import { useAnnotationKeyboardShortcuts } from '@renderer/components/captures/annotation/keyboardShortcuts'
import type { useAnnotationEditor } from '@renderer/components/captures/annotation/useAnnotationEditor'
import type { useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'

type EditorApi = ReturnType<typeof useAnnotationEditor>
type ZoomPanApi = ReturnType<typeof useZoomPan>

interface Props {
  captureId: string
  // The Case a pin's note is saved in (#2540).
  caseId: string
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
  // Preview report: the screenshot as the report prints it, with drawing off.
  previewing?: boolean
  onStartAnnotating: () => void
  onStopAnnotating: () => void
  // Closes a menu of the toolbar's, and says whether one was open.
  closeMenu: () => boolean
  // Animated zoom for the buttons and keys; the wheel and a drag stay immediate.
  zoomBy: (delta: number) => void
  fit: () => void
  oneToOne: () => void
  // False on an image Exhibit, whose report does not print it yet, so a Redaction would hide
  // nothing (#2552): its key X then does nothing.
  redaction?: boolean
  // Brings an image point into view, for a pin chosen from the Pins tab or with ] and [.
  reveal: (x: number, y: number) => void
}

const EMPTY_ANNOTATIONS_VERSION_MARKER = '__empty__'
const NO_IDS: string[] = []

// A stored label or stroke the schema refuses, such as one with no text or no points, would
// throw while it is drawn, so the editor reads the layer without it.
export function readableShapes(shapes: AnnotationShape[]): AnnotationShape[] {
  return shapes.filter(
    (shape) =>
      (shape.kind !== 'label' && shape.kind !== 'draw') ||
      AnnotationShapeSchema.safeParse(shape).success
  )
}

export function AnnotationEditor(props: Props) {
  const {
    captureId,
    caseId,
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
    previewing = false,
    onStartAnnotating,
    onStopAnnotating,
    closeMenu,
    zoomBy,
    fit,
    oneToOne,
    redaction = true,
    reveal
  } = props

  const { data: bundle } = useQuery(annotationsQueryOptions(captureId))
  const { data: caseRecord } = useQuery(caseQueryOptions(caseId))
  const mutations = useAnnotationsMutations(captureId)
  const { setShapes, dirty } = editor

  const [popoverPinShapeId, setPopoverPinShapeId] = useState<string | null>(null)
  // The pin dropped in this sitting whose note has not been added yet.
  const [draftPinShapeId, setDraftPinShapeId] = useState<string | null>(null)
  // The pins whose notes are being written, and the text of each pin's note whose write failed: it
  // stays in the open note, and comes back when that pin is opened again in this sitting.
  const [savingPinShapeIds, setSavingPinShapeIds] = useState<string[]>([])
  const [unsavedNotes, setUnsavedNotes] = useState<Record<string, PinNoteText>>({})
  const syncedAnnotationsVersionRef = useRef<string | null>(null)
  const annotationsVersion = bundle?.annotations?.updatedAt ?? EMPTY_ANNOTATIONS_VERSION_MARKER
  // Not the query's success: a read that fails after a failed save still leaves the stored layer
  // held, and the canvas has to go back to it.
  const held = bundle !== undefined
  // Set in the same commit that puts the stored layer on the canvas, so an effect that reads
  // the shapes runs again once they are there.
  const [layerLoaded, setLayerLoaded] = useState(false)

  // In the commit itself, so no change can be made after the editor is marked clean
  // and then be lost to the layer loaded here.
  useLayoutEffect(() => {
    if (!held || dirty) return
    if (syncedAnnotationsVersionRef.current === annotationsVersion) return
    setShapes(readableShapes(bundle?.annotations?.shapes ?? []))
    syncedAnnotationsVersionRef.current = annotationsVersion
    setLayerLoaded(true)
  }, [held, dirty, setShapes, bundle?.annotations?.shapes, annotationsVersion])

  const closePopover = () => {
    setPopoverPinShapeId(null)
    setDraftPinShapeId(null)
  }

  // Leaving takes the open note and the selection with it, so reading starts clean.
  const [wasAnnotating, setWasAnnotating] = useState(annotating)
  if (annotating !== wasAnnotating) {
    setWasAnnotating(annotating)
    if (!annotating) closePopover()
  }
  // The preview has no notes open; one left open would come back over it.
  const [wasPreviewing, setWasPreviewing] = useState(previewing)
  if (previewing !== wasPreviewing) {
    setWasPreviewing(previewing)
    if (previewing) closePopover()
  }
  // Editing is annotating outside the preview.
  const editing = annotating && !previewing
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
    // The preview shows every annotation, as the report prints them: nothing hides them, and a
    // drawing tool's key, disabled there, points at no eye.
    toggleOverlay: () => {
      if (!previewing) toggleOverlay()
    },
    nudgeHidden: () => {
      if (!previewing) nudgeHidden()
    },
    escape: () => {
      if (closeMenu()) return
      if (popoverPinShapeId !== null) {
        closePopover()
        return
      }
      if (editor.selectedIds.length > 0) {
        editor.select(null)
        return
      }
      onStopAnnotating()
    },
    setTool: editor.setTool,
    getTool: () => editor.tool,
    // No tool works until the stored layer is here: an edit before it would be saved over it.
    canUseTool: (tool) =>
      held && ((overlayVisible && !previewing) || tool === 'select' || tool === 'hand'),
    offersTool: (tool) => redaction || tool !== 'redact',
    // While hidden, no key changes what the Operator cannot see (#2565): hidden annotations
    // cannot be seen to be selected, moved or deleted. The preview changes nothing stored.
    removeSelected: () => {
      if (overlayVisible && !previewing) editor.removeSelected()
    },
    selectAll: () => {
      if (overlayVisible && !previewing) editor.selectAll()
    },
    nudge: (dx, dy) => {
      if (overlayVisible && !previewing) editor.moveSelected(dx, dy)
    },
    undo: () => {
      if (overlayVisible && !previewing) editor.undo()
    },
    redo: () => {
      if (overlayVisible && !previewing) editor.redo()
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
    },
    stepPin: (direction) => {
      // Hidden annotations cannot be seen to be selected.
      if (!overlayVisible) return
      const pins = editor.shapes.filter(isPin)
      // The preview selects nothing, so it steps from the pin it last brought into view.
      const current = previewing
        ? pins.find((p) => p.id === previewPinId)
        : pins.find((p) => editor.selectedIds.includes(p.id))
      const next = stepPin(pins, current?.id ?? null, direction)
      if (next) showPin(next)
    },
    focusPinFilter: () => {
      const field = document.querySelector<HTMLInputElement>(`[${PIN_FILTER_ATTRIBUTE}]`)
      if (!field) return false
      field.focus()
      field.select()
      return true
    }
  })

  // Selects a pin and brings it into view, closing a note open on another pin. The preview draws
  // no selection, and one it hid would be left for a Delete after it, so there it only shows it.
  const [shownPin, setShownPin] = useState<{ id: string; inPreview: boolean } | null>(null)
  const previewPinId = previewing && shownPin?.inPreview ? shownPin.id : null
  const showPin = (shape: PinAnnotation) => {
    if (popoverPinShapeId !== shape.id) closePopover()
    setShownPin({ id: shape.id, inPreview: previewing })
    if (!previewing) editor.select(shape.id)
    reveal(shape.x, shape.y)
  }

  // The Pins tab marks the rows of the pins selected here, and in the preview the pin it showed
  // (#2541).
  const { setSelected, clearSelected, handled } = usePinFocusStore.getState()
  const markedIds = previewing ? (previewPinId ? [previewPinId] : []) : editor.selectedIds
  const selectedPinIds = editor.shapes
    .filter(isPin)
    .filter((s) => markedIds.includes(s.id))
    .map((s) => s.pinId)
    .join(' ')
  useEffect(() => {
    setSelected(captureId, selectedPinIds ? selectedPinIds.split(' ') : [])
  }, [captureId, selectedPinIds, setSelected])
  useEffect(() => () => clearSelected(captureId), [captureId, clearSelected])

  // A row chosen in the Pins tab selects its pin here, once the stored layer has loaded.
  const request = usePinFocusStore((s) => (s.request?.captureId === captureId ? s.request : null))
  useEffect(() => {
    if (!request || !layerLoaded) return
    handled(request.seq)
    const shape = editor.shapes.filter(isPin).find((s) => s.pinId === request.pinId)
    if (!shape || (!overlayVisible && !request.unhide)) return
    if (!overlayVisible) toggleOverlay()
    showPin(shape)
    // Only a new request acts; the editor and view it reads are the ones current then.
  }, [request, layerLoaded])

  const openNote = useRef(popoverPinShapeId)
  useLayoutEffect(() => {
    openNote.current = popoverPinShapeId
  }, [popoverPinShapeId])

  const onPinDrop = async (x: number, y: number) => {
    const tempPinId = crypto.randomUUID()
    const noteBefore = openNote.current
    const pin = await mutations.upsertPin.mutateAsync({ captureId, id: tempPinId, body: '' })
    const dropped: AnnotationShape = {
      kind: 'pin',
      id: crypto.randomUUID(),
      pinId: pin.id,
      x,
      y,
      number: pin.number
    }
    editor.addShape(dropped)
    // A pin whose record was slow to save opens no note over a label or another pin's note opened
    // meanwhile: it would take the caret, and the label would finish half typed or the note be lost.
    if (editor.typingLabel()) return
    if (openNote.current !== null && openNote.current !== noteBefore) return
    setPopoverPinShapeId(dropped.id)
    setDraftPinShapeId(dropped.id)
  }

  const forgetUnsaved = (shapeId: string) =>
    setUnsavedNotes((held) =>
      Object.fromEntries(Object.entries(held).filter(([id]) => id !== shapeId))
    )

  // The note closes once it is stored. A write that fails raises the toast every failed change
  // does, and leaves the note open with the text as typed.
  const savePinNote = async (shape: PinAnnotation, text: PinNoteText) => {
    setSavingPinShapeIds((ids) => [...ids, shape.id])
    try {
      await mutations.upsertPin.mutateAsync({ captureId, id: shape.pinId, ...text })
    } catch {
      setUnsavedNotes((held) => ({ ...held, [shape.id]: text }))
      return
    } finally {
      setSavingPinShapeIds((ids) => ids.filter((id) => id !== shape.id))
    }
    forgetUnsaved(shape.id)
    // Another pin opened meanwhile keeps its note open.
    setPopoverPinShapeId((id) => (id === shape.id ? null : id))
    setDraftPinShapeId((id) => (id === shape.id ? null : id))
  }

  const pinShapes = editor.shapes.filter(isPin).sort((a, b) => a.number - b.number)
  const pinMeta = (shape: PinAnnotation) => {
    const pin = bundle?.pins.find((p) => p.id === shape.pinId)
    const when = pin ? formatRelativeTime(pin.createdAt) : ''
    return when ? `Pin ${shape.number} · ${when}` : `Pin ${shape.number}`
  }
  const warnedPins = pinsUnderRedaction(editor.shapes)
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
        draft={overlayVisible && editing ? editor.draft : null}
        // The preview draws no selection.
        selectedIds={previewing ? NO_IDS : editor.selectedIds}
        onSelect={(ids) => {
          // A click on the canvas selects nothing while reading, where a selection would be the
          // start of an edit, and nothing in the preview. While reading, a click on empty space
          // still lets go of a pin chosen in the Pins tab.
          if (!editing) {
            if (!annotating && ids.length === 0) editor.select(null)
            return
          }
          editor.selectMany(ids)
          if (ids.length === 0) closePopover()
        }}
        onMove={editor.moveSelected}
        onShapeChange={editor.updateShape}
        deletion={editor.deletion}
        editable={overlayVisible && editing && held}
        preview={previewing}
        tool={editor.tool}
        color={editor.drawColor}
        strokeWidth={editor.drawStroke}
        labelSize={editor.labelSize}
        onLabelFinish={editor.finishLabel}
        onDraftCancel={editor.cancelDraft}
        onDraftBegin={editor.beginDraft}
        onDraftExtend={editor.extendDraft}
        onDraftCommit={editor.commitDraft}
        onPinDrop={onPinDrop}
        droppedPinId={draftPinShapeId}
        onPinClick={(pinId) => {
          if (!editing) return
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
      <PinCommentPopover
        // Remounted per pin, so moving straight from one pin to another never
        // carries the first one's half-typed note or edit state across.
        key={popoverShape?.id ?? 'none'}
        open={editing && overlayVisible && popoverShape !== undefined}
        isDraft={popoverShape !== undefined && popoverShape.id === draftPinShapeId}
        pinId={popoverShape?.pinId}
        caseId={caseId}
        caseName={caseRecord?.name ?? 'this Case'}
        initialBody={popoverPin?.body ?? ''}
        initialBodyDoc={popoverPin?.bodyDoc ?? null}
        unsaved={popoverShape ? unsavedNotes[popoverShape.id] : undefined}
        // Another row holds the id of this pin's Note, so its text is stored as plain text.
        plainText={popoverPin?.noteState === 'taken'}
        readOnly={popoverPin?.readOnly === true}
        meta={popoverShape ? pinMeta(popoverShape) : ''}
        warning={popoverShape && warnedPins.has(popoverShape.id) ? PIN_UNDER_REDACTION : undefined}
        style={
          popoverShape
            ? pinPopoverStyle(popoverShape, zoomPan, imageHeight, containerWidth)
            : undefined
        }
        saving={popoverShape !== undefined && savingPinShapeIds.includes(popoverShape.id)}
        onSave={(text) => {
          if (popoverShape) void savePinNote(popoverShape, text)
        }}
        onDiscardUnsaved={() => {
          if (popoverShape) forgetUnsaved(popoverShape.id)
        }}
        onCancelDraft={() => {
          if (popoverShape) editor.removeShape(popoverShape.id)
          closePopover()
        }}
        onDelete={() => {
          if (popoverShape) editor.deleteShape(popoverShape.id)
          closePopover()
        }}
        onClose={closePopover}
      />
    </div>
  )
}
