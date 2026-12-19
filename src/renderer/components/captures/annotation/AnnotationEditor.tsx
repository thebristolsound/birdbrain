import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnnotationShapeSchema } from '@shared/schemas'
import { useQuery } from '@tanstack/react-query'
import { animate } from 'motion/react'
import { CircleAlert } from 'lucide-react'
import { useReduceMotion } from '@renderer/hooks/useReduceMotion'
import type { AnnotationShape } from '@shared/types'
import { annotationsQueryOptions, useAnnotationsMutations } from '@renderer/lib/api/annotations'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import { PinCommentPopover } from '@renderer/components/captures/annotation/PinCommentPopover'
import { usePinFocusStore } from '@renderer/components/captures/annotation/pinFocusStore'
import { PIN_FILTER_ATTRIBUTE } from '@renderer/components/captures/annotation/PinsTab'
import {
  useHiddenMembers,
  useLayersStore
} from '@renderer/components/captures/annotation/layersStore'
import { useMemberFade } from '@renderer/components/captures/annotation/useMemberFade'
import { stepThrough } from '@renderer/components/captures/annotation/pinsTabModel'
import {
  isPin,
  pinPopoverStyle,
  type PinAnnotation
} from '@renderer/components/captures/annotation/pinGeometry'
import {
  PIN_UNDER_REDACTION,
  pinsUnderRedaction
} from '@renderer/components/captures/annotation/pinWarning'
import {
  OWN_LAYER,
  marked,
  memberLayerViews,
  printedLayers,
  undrawnText,
  type MemberLayerView
} from '@renderer/components/captures/annotation/memberLayers'
import { formatRelativeTime } from '@renderer/lib/formatRelativeTime'
import { useAnnotationKeyboardShortcuts } from '@renderer/components/captures/annotation/keyboardShortcuts'
import type { useAnnotationEditor } from '@renderer/components/captures/annotation/useAnnotationEditor'
import type { useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'

type EditorApi = ReturnType<typeof useAnnotationEditor>
type ZoomPanApi = ReturnType<typeof useZoomPan>

interface Props {
  captureId: string
  // The Case, whose members this Operator may have switched off in Layers (#2547).
  caseId?: string
  // False while this Operator's own annotations are switched off there.
  ownVisible?: boolean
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
  // A try at changing another member's annotation, which only they can change (#2546).
  onReadOnly?: (memberName: string) => void
}

// Another member's pin: whose, and which shape on the screenshot.
interface MemberPin {
  authorInstallationId: string
  shapeId: string
}

const EMPTY_ANNOTATIONS_VERSION_MARKER = '__empty__'

// Under another member's note, as the Pins tab says it.
function memberPinMeta({ name, verified }: MemberLayerView, createdAt: string | undefined): string {
  const when = createdAt ? formatRelativeTime(createdAt) : ''
  return marked(when ? `Note by ${name} · ${when}` : `Note by ${name}`, verified)
}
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
    ownVisible = true,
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
    reveal,
    onReadOnly
  } = props

  const { data: bundle } = useQuery(annotationsQueryOptions(captureId))
  const mutations = useAnnotationsMutations(captureId)
  const { setShapes, dirty } = editor

  const [popoverPinShapeId, setPopoverPinShapeId] = useState<string | null>(null)
  // Another member's pin whose note is open, read-only.
  const [memberPopover, setMemberPopover] = useState<MemberPin | null>(null)
  // Another member's pin chosen in the Pins tab or with ] and [, ringed while nothing is selected.
  const [focusedMemberPin, setFocusedMemberPin] = useState<MemberPin | null>(null)
  // The pin dropped in this sitting whose note has not been added yet.
  const [draftPinShapeId, setDraftPinShapeId] = useState<string | null>(null)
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
    setMemberPopover(null)
  }

  // Every other member's annotations, read-only: never in the editor's shapes, so nothing that
  // selects, moves, resizes, deletes or saves reaches them.
  const allMembers = memberLayerViews(bundle?.others)
  // A member switched off in Layers fades from this Operator's view, and nothing of theirs can be
  // pressed, stepped to or opened. The report, and so the preview, still prints them (#2547).
  const hiddenMembers = useHiddenMembers(caseId)
  const memberFade = useMemberFade(
    [OWN_LAYER, ...allMembers.map((m) => m.authorInstallationId)],
    ownVisible ? hiddenMembers.filter((id) => id !== OWN_LAYER) : hiddenMembers
  )
  const ownFade = previewing ? 1 : memberFade[OWN_LAYER]
  // Nothing hidden changes where the Operator cannot see it (#2565), whichever control hid it.
  const canEdit = overlayVisible && ownVisible && !previewing
  const members = allMembers.filter((m) => !hiddenMembers.includes(m.authorInstallationId))
  // What the report prints beside this installation's, switched off in Layers or not.
  const { own: ownPrinted, members: printed } = printedLayers(editor.shapes, bundle)
  const undrawn = bundle?.undrawn
  const memberRedactions = printed.flatMap((m) => m.shapes.filter((s) => s.kind === 'redact'))
  const printedPins = [ownPrinted, ...printed.map((m) => m.shapes)].flatMap((shapes) =>
    shapes.filter(isPin).sort((a, b) => a.number - b.number)
  )

  // Leaving takes the open note and the selection with it, so reading starts clean.
  const [wasAnnotating, setWasAnnotating] = useState(annotating)
  if (annotating !== wasAnnotating) {
    setWasAnnotating(annotating)
    if (!annotating) {
      closePopover()
      setFocusedMemberPin(null)
    }
  }
  // The preview has no notes open; one left open would come back over it.
  const [wasPreviewing, setWasPreviewing] = useState(previewing)
  if (previewing !== wasPreviewing) {
    setWasPreviewing(previewing)
    if (previewing) closePopover()
  }
  // What cannot be seen has no ring and no open note, and neither comes back when it shows again.
  const isGone = (pin: MemberPin | null) =>
    pin !== null && (!overlayVisible || hiddenMembers.includes(pin.authorInstallationId))
  if (isGone(memberPopover)) setMemberPopover(null)
  if (isGone(focusedMemberPin)) setFocusedMemberPin(null)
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
      if (popoverPinShapeId !== null || memberPopover !== null) {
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
    canUseTool: (tool) => held && (canEdit || tool === 'select' || tool === 'hand'),
    offersTool: (tool) => redaction || tool !== 'redact',
    // While hidden, no key changes what the Operator cannot see (#2565): hidden annotations
    // cannot be seen to be selected, moved or deleted. The preview changes nothing stored.
    removeSelected: () => {
      if (canEdit) editor.removeSelected()
    },
    selectAll: () => {
      if (canEdit) editor.selectAll()
    },
    nudge: (dx, dy) => {
      if (canEdit) editor.moveSelected(dx, dy)
    },
    undo: () => {
      if (canEdit) editor.undo()
    },
    redo: () => {
      if (canEdit) editor.redo()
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
      // The preview steps through the pins the report prints. Otherwise this installation's
      // come first, then each member's, as the Pins tab lists them (#2546).
      const inOrder = (shapes: AnnotationShape[], author: string | null) =>
        shapes
          .filter(isPin)
          .sort((a, b) => a.number - b.number)
          .map((shape) => ({ shape, author }))
      const steps = previewing
        ? printedPins.map((shape) => ({ shape, author: null }))
        : [
            ...(ownVisible ? inOrder(editor.shapes, null) : []),
            ...members.flatMap((m) => inOrder(m.shapes, m.authorInstallationId))
          ]
      const keyOf = (step: { shape: PinAnnotation; author: string | null }) =>
        `${step.author ?? ''}:${step.shape.id}`
      // The preview selects nothing, so it steps from the pin it last brought into view.
      const current = previewing
        ? steps.find((p) => p.shape.id === previewPinId)
        : focusedMemberPin && editor.selectedIds.length === 0
          ? steps.find(
              (p) =>
                p.author === focusedMemberPin.authorInstallationId &&
                p.shape.id === focusedMemberPin.shapeId
            )
          : steps.find((p) => p.author === null && editor.selectedIds.includes(p.shape.id))
      const next = stepThrough(steps, current ? keyOf(current) : null, direction, keyOf)
      if (!next) return
      if (next.author === null) showPin(next.shape)
      else showMemberPin({ authorInstallationId: next.author, shapeId: next.shape.id })
    },
    focusPinFilter: () => {
      const focus = () => {
        const field = document.querySelector<HTMLInputElement>(`[${PIN_FILTER_ATTRIBUTE}]`)
        if (!field) return false
        field.focus()
        field.select()
        return true
      }
      if (focus()) return true
      // With Layers open, the key brings Pins back and finds its field there.
      if (!document.querySelector('[data-testid="layers-panel"]')) return false
      useLayersStore.getState().setTab('pins')
      requestAnimationFrame(() => focus())
      return true
    }
  })

  // Selects a pin and brings it into view, closing a note open on another pin. The preview draws
  // no selection, and one it hid would be left for a Delete after it, so there it only shows it.
  const [shownPin, setShownPin] = useState<{ id: string; inPreview: boolean } | null>(null)
  const previewPinId = previewing && shownPin?.inPreview ? shownPin.id : null
  const showPin = (shape: PinAnnotation) => {
    if (popoverPinShapeId !== shape.id) closePopover()
    setFocusedMemberPin(null)
    setShownPin({ id: shape.id, inPreview: previewing })
    if (!previewing) editor.select(shape.id)
    reveal(shape.x, shape.y)
  }
  // Another member's pin is brought into view and ringed, never selected: nothing of theirs is
  // this installation's to change. While editing, its note opens read-only.
  const showMemberPin = (pin: MemberPin) => {
    const shape = members
      .find((m) => m.authorInstallationId === pin.authorInstallationId)
      ?.shapes.filter(isPin)
      .find((s) => s.id === pin.shapeId)
    if (!shape) return
    if (
      memberPopover?.authorInstallationId !== pin.authorInstallationId ||
      memberPopover.shapeId !== pin.shapeId
    ) {
      closePopover()
    }
    editor.select(null)
    setShownPin(null)
    setFocusedMemberPin(pin)
    if (editing) setMemberPopover(pin)
    reveal(shape.x, shape.y)
  }

  // The Pins tab marks the rows of the pins selected here, and in the preview the pin it showed
  // (#2541).
  const { setSelected, clearSelected, handled } = usePinFocusStore.getState()
  const markedIds = previewing ? (previewPinId ? [previewPinId] : []) : editor.selectedIds
  const focusedMemberShape =
    !previewing && editor.selectedIds.length === 0 && focusedMemberPin
      ? members
          .find((m) => m.authorInstallationId === focusedMemberPin.authorInstallationId)
          ?.shapes.find((s) => s.id === focusedMemberPin.shapeId)
      : undefined
  const selectedPinIds = [
    ...(previewing ? printedPins : editor.shapes.filter(isPin))
      .filter((s) => markedIds.includes(s.id))
      .map((s) => s.pinId),
    ...(focusedMemberShape && isPin(focusedMemberShape) ? [focusedMemberShape.pinId] : [])
  ].join(' ')
  useEffect(() => {
    setSelected(captureId, selectedPinIds ? selectedPinIds.split(' ') : [])
  }, [captureId, selectedPinIds, setSelected])
  useEffect(() => () => clearSelected(captureId), [captureId, clearSelected])

  // A row chosen in the Pins tab selects its pin here, once the stored layer has loaded.
  const request = usePinFocusStore((s) => (s.request?.captureId === captureId ? s.request : null))
  useEffect(() => {
    if (!request || !layerLoaded) return
    handled(request.seq)
    if (!overlayVisible) return
    const isAsked = (s: PinAnnotation) => s.pinId === request.pinId
    if (previewing) {
      // The preview draws only the pins the report prints.
      const pin = printedPins.find(isAsked)
      if (pin) showPin(pin)
      return
    }
    // A release before #2546 saved a copy of a member's pin in this installation's layer. The row
    // is the member's, whose record it lists, so their pin is the one shown.
    const isTheirs = bundle?.others?.some((m) => m.pins.some((p) => p.id === request.pinId))
    const shape = editor.shapes.filter(isPin).find(isAsked)
    if (shape && ownVisible && !isTheirs) {
      showPin(shape)
      return
    }
    for (const member of members) {
      const theirs = member.shapes.filter(isPin).find(isAsked)
      if (theirs) {
        showMemberPin({ authorInstallationId: member.authorInstallationId, shapeId: theirs.id })
        return
      }
    }
    // Only a new request acts; the editor and view it reads are the ones current then.
  }, [request, layerLoaded])

  // One note is open at a time, this installation's or another member's.
  const openOwnNote = (shapeId: string) => {
    setMemberPopover(null)
    setFocusedMemberPin(null)
    setPopoverPinShapeId(shapeId)
  }

  const onPinDrop = async (x: number, y: number) => {
    const tempPinId = crypto.randomUUID()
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
    openOwnNote(dropped.id)
    setDraftPinShapeId(dropped.id)
  }

  const pinShapes = editor.shapes.filter(isPin).sort((a, b) => a.number - b.number)
  const pinMeta = (shape: PinAnnotation) => {
    const pin = bundle?.pins.find((p) => p.id === shape.pinId)
    const when = pin ? formatRelativeTime(pin.createdAt) : ''
    return when ? `Pin ${shape.number} · ${when}` : `Pin ${shape.number}`
  }
  // Whether the report prints a Redaction over the pin, whoever made either.
  const isCovered = (pin: PinAnnotation) =>
    pinsUnderRedaction([pin], [...editor.shapes, ...memberRedactions]).size > 0
  const memberPopoverOf = (pin: MemberPin | null) => {
    if (!pin) return null
    const member = members.find((m) => m.authorInstallationId === pin.authorInstallationId)
    const shape = member?.shapes.filter(isPin).find((s) => s.id === pin.shapeId)
    if (!member || !shape) return null
    const note = bundle?.others
      ?.find((m) => m.authorInstallationId === pin.authorInstallationId)
      ?.pins.find((p) => p.id === shape.pinId)
    return { member, shape, note }
  }
  const openMember = memberPopoverOf(memberPopover)
  const onMemberPress = (member: MemberLayerView, shape: AnnotationShape) => {
    if (!editing || !overlayVisible) return
    // One fading out after its switch went off.
    if (hiddenMembers.includes(member.authorInstallationId)) return
    if (shape.kind === 'pin') {
      showMemberPin({ authorInstallationId: member.authorInstallationId, shapeId: shape.id })
      return
    }
    if (editor.tool === 'select') onReadOnly?.(member.name)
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
        shapes={layerOpacity > 0 && ownFade > 0 ? (previewing ? ownPrinted : editor.shapes) : []}
        members={previewing ? printed : allMembers}
        memberFade={memberFade}
        ownFade={ownFade}
        onMemberPress={onMemberPress}
        memberRedactions={memberRedactions}
        focusedMemberPin={focusedMemberShape ? focusedMemberPin : null}
        shapesOpacity={layerOpacity}
        // Reading draws no draft, so a drag cut short by leaving is not left on the screen, nor
        // committed by the next release.
        draft={canEdit && annotating ? editor.draft : null}
        // The preview draws no selection.
        selectedIds={previewing ? NO_IDS : editor.selectedIds}
        onSelect={(ids) => {
          // A click on the canvas selects nothing while reading, where a selection would be the
          // start of an edit, and nothing in the preview. While reading, a click on empty space
          // still lets go of a pin chosen in the Pins tab.
          if (!editing) {
            if (!annotating && ids.length === 0) {
              editor.select(null)
              setFocusedMemberPin(null)
            }
            return
          }
          setFocusedMemberPin(null)
          editor.selectMany(ownVisible ? ids : NO_IDS)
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
        onPinClick={(pinId) => {
          if (!editing) return
          const shape = pinShapes.find((s) => s.pinId === pinId)
          if (!shape) return
          openOwnNote(shape.id)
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
      {previewing && undrawn && (
        <p
          role="status"
          className="neu-overlay pointer-events-none absolute inset-x-0 top-3 mx-auto flex w-fit max-w-[90%] gap-2 rounded-lg px-3 py-2 text-sm text-warning-fg"
        >
          <CircleAlert aria-hidden className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.8} />
          {undrawnText(undrawn)}
        </p>
      )}
      <PinCommentPopover
        // Remounted per pin, so moving straight from one pin to another never
        // carries the first one's half-typed note or edit state across.
        key={popoverShape?.id ?? 'none'}
        open={annotating && canEdit && popoverShape !== undefined}
        isDraft={popoverShape !== undefined && popoverShape.id === draftPinShapeId}
        initialBody={popoverPin?.body ?? ''}
        meta={popoverShape ? pinMeta(popoverShape) : ''}
        warning={popoverShape && isCovered(popoverShape) ? PIN_UNDER_REDACTION : undefined}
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
          if (popoverShape) editor.deleteShape(popoverShape.id)
          closePopover()
        }}
        onClose={closePopover}
      />
      {openMember && (
        <PinCommentPopover
          key={`${openMember.member.authorInstallationId}:${openMember.shape.id}`}
          open={editing && overlayVisible}
          readOnly
          isDraft={false}
          initialBody={openMember.note?.body ?? ''}
          meta={memberPinMeta(openMember.member, openMember.note?.createdAt)}
          warning={
            openMember.member.verified && isCovered(openMember.shape)
              ? PIN_UNDER_REDACTION
              : undefined
          }
          style={pinPopoverStyle(openMember.shape, zoomPan, imageHeight, containerWidth)}
          onSave={() => undefined}
          onCancelDraft={closePopover}
          onDelete={() => undefined}
          onClose={closePopover}
        />
      )}
    </div>
  )
}
