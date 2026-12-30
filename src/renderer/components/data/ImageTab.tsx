import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type WheelEvent
} from 'react'
import { useQuery } from '@tanstack/react-query'
import { Minus, Plus } from 'lucide-react'
import type { StoredImageRefusal, StoredImageResult } from '@shared/ipc'
import { MIN_VISIBLE_PX, useZoomPan } from '@renderer/components/captures/annotation/useZoomPan'
import { AnnotationBanner } from '@renderer/components/captures/annotation/AnnotationBanner'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import { readableShapes } from '@renderer/components/captures/annotation/AnnotationEditor'
import { overlayOwnsKeys } from '@renderer/components/captures/annotation/keyboardShortcuts'
import {
  imageRedactionScope,
  type RedactionScope
} from '@renderer/components/captures/annotation/redactionScope'
import { PinsTab } from '@renderer/components/captures/annotation/PinsTab'
import {
  AnnotateButton,
  AnnotationsEyeButton
} from '@renderer/components/captures/CaptureViewerToolbar'
import { ScreenshotTabPanel } from '@renderer/components/captures/CaptureViewer'
import { countText } from '@renderer/components/data/mhtmlPartsModel'
import { annotationsQueryOptions } from '@renderer/lib/api/annotations'
import { storedImageQueryOptions } from '@renderer/lib/api/exhibits'

// The Data screen's Image tab (#2551): the stored file of an image Exhibit or a pooled image,
// with the zoom and pan of a Capture's Screenshot view. It shows the bytes main read and makes
// no claim about the digest.

export const IMAGE_TAB_HINT = 'read when shown'

// A decoded image takes four bytes a pixel whatever the file weighs, so a small file can ask
// for gigabytes. At this limit it takes 400 MB.
export const MAX_SHOWN_PIXELS = 100_000_000

const DETAILS = "The file's details are in Properties."

export function refusalSentence(refusal: StoredImageRefusal): string {
  switch (refusal.reason) {
    case 'not-found':
      return 'This file is no longer in the Case.'
    case 'missing':
      return refusal.path === null
        ? `No stored file is recorded for this row. ${DETAILS}`
        : `The stored file is not on disk at ${refusal.path}. ${DETAILS}`
    case 'not-an-image':
      return `The stored file does not start as any image format Birdbrain knows. ${DETAILS}`
    case 'unsupported-format':
      return `Birdbrain cannot display ${refusal.format} images. ${DETAILS}`
    case 'too-large':
      return `The stored file is ${countText(refusal.size)} bytes, over the ${countText(refusal.limit)}-byte limit this tab reads. ${DETAILS}`
  }
}

interface Size {
  width: number
  height: number
}

// Whether the app's own decoder reads the first frame to its end. An <img> cannot say: it fires
// `load` for a file cut off half way, and for one whose header is sound and whose pixels are
// not, and then paints part of the picture or none of it.
async function decodesInFull(dataUrl: string): Promise<boolean> {
  const comma = dataUrl.indexOf(',')
  const type = dataUrl.slice('data:'.length, dataUrl.indexOf(';'))
  // In the app's Chromium, and not yet in the TypeScript library this project compiles against.
  const { fromBase64 } = Uint8Array as unknown as { fromBase64: (text: string) => Uint8Array }
  const decoder = new ImageDecoder({
    type,
    data: fromBase64.call(Uint8Array, dataUrl.slice(comma + 1)) as Uint8Array<ArrayBuffer>
  })
  try {
    const { image } = await decoder.decode({ completeFramesOnly: true })
    image.close()
    return true
  } catch {
    return false
  } finally {
    decoder.close()
  }
}

function Notice({ children }: { children: string }) {
  return (
    <p role="alert" className="p-4 text-xs text-danger-fg" data-testid="image-tab-notice">
      {children}
    </p>
  )
}

const BUTTON =
  'flex h-8 items-center justify-center rounded-lg text-text-muted hover:bg-elevated hover:text-text-primary'

// The annotations of an image Exhibit (#2552), shown over its picture while reading. A pooled
// image is no Exhibit yet and takes none.
export interface ImageAnnotations {
  exhibitId: string
  overlayVisible: boolean
  toggleOverlay: () => void
  // Opens the Capture's editor on the picture, which reads the stored file again.
  onAnnotate: () => void
}

/**
 * An image Exhibit's annotations as stored, over its picture and moving with it. It takes no
 * pointer, so the picture still pans and zooms under it. A failed read says so, as on a Capture: a
 * picture that shows no annotations would otherwise read as one that has none.
 */
function AnnotationLayer({
  exhibitId,
  ...view
}: {
  exhibitId: string
  imageWidth: number
  imageHeight: number
  containerWidth: number
  containerHeight: number
  scale: number
  panX: number
  panY: number
  redactionScope: RedactionScope
}) {
  const layer = useQuery(annotationsQueryOptions(exhibitId))
  const bundle = layer.data
  if (layer.isError && !bundle) {
    return (
      // Under the eye and Annotate, which the banner would otherwise cover.
      <div className="absolute inset-x-0 top-12">
        <AnnotationBanner
          title="Annotations not loaded."
          body="The stored ones are unchanged. Retry to see and edit them."
          actions={[
            {
              label: 'Retry now',
              onClick: () => void layer.refetch(),
              disabled: layer.isFetching
            }
          ]}
        />
      </div>
    )
  }
  const shapes = readableShapes(bundle?.annotations?.shapes ?? [])
  if (shapes.length === 0) return null
  return (
    <div className="pointer-events-none absolute inset-0" data-testid="image-tab-annotations">
      <AnnotationCanvas
        {...view}
        shapes={shapes}
        draft={null}
        pinHue={bundle?.annotations?.authorHue}
      />
    </div>
  )
}

function StoredImage({
  name,
  dataUrl,
  annotations
}: {
  name: string
  dataUrl: string
  annotations?: ImageAnnotations
}) {
  const surface = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const [container, setContainer] = useState<Size>({ width: 0, height: 0 })
  const [image, setImage] = useState<Size | null>(null)
  const [undecodable, setUndecodable] = useState(false)
  // Whether the decoder read the picture to its end; null until it answers.
  const [decoded, setDecoded] = useState<boolean | null>(null)
  const incomplete = decoded === false

  const { width: cw, height: ch } = container
  const iw = image?.width ?? 0
  const ih = image?.height ?? 0
  const tooManyPixels = iw * ih > MAX_SHOWN_PIXELS
  const shown = image !== null && !tooManyPixels

  // useZoomPan fits an image to the width alone. Given the width the image has when it fits the
  // height, it fits both; `left` puts that narrower frame back in the middle of the real one.
  const frame = ih > 0 ? Math.min(cw, (ch * iw) / ih) : 0
  const left = (cw - frame) / 2
  const zoomPan = useZoomPan({
    imageWidth: iw,
    imageHeight: ih,
    containerWidth: frame,
    containerHeight: ch
  })
  const { scale, userScale, fitScale, panX, panY, setPanX, setPanY, zoomAt, reset } = zoomPan

  useLayoutEffect(() => {
    const el = surface.current
    if (!el) return
    const measure = () => setContainer({ width: el.clientWidth, height: el.clientHeight })
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [])

  // `reset` is a new function when the image's size arrives and when the frame changes size, and
  // the hook keeps its old pan for both. A zoomed image stays where the Operator put it.
  const placed = useRef<typeof reset | null>(null)
  useLayoutEffect(() => {
    if (placed.current === reset) return
    placed.current = reset
    if (userScale === 1) reset()
  }, [reset, userScale])

  useEffect(() => {
    if (!shown) return
    let current = true
    void decodesInFull(dataUrl).then((whole) => {
      if (current) setDecoded(whole)
    })
    return () => {
      current = false
    }
  }, [shown, dataUrl])

  // The Screenshot view's pan limits, against the real frame and not the narrower one.
  const pan = (dx: number, dy: number) => {
    const keep = (next: number, rendered: number, room: number) =>
      Math.max(MIN_VISIBLE_PX - rendered, Math.min(room - MIN_VISIBLE_PX, next))
    setPanX((x) => keep(left + x + dx, iw * scale, cw) - left)
    setPanY((y) => keep(y + dy, ih * scale, ch))
  }
  const zoomCentre = (factor: number) => zoomAt(factor, cw / 2 - left, ch / 2)
  const zoomIn = () => zoomCentre(1.25)
  const zoomOut = () => zoomCentre(0.8)
  const oneToOne = () => zoomCentre(1 / fitScale / userScale)
  // Only a picture read to its end is annotated, so no annotation is placed on part of one.
  const canAnnotate = annotations !== undefined && shown && decoded === true

  // The Screenshot view's zoom keys. Attached on every render, so they act on the current view.
  useEffect(() => {
    if (!shown) return
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target?.closest?.('input, textarea, [contenteditable="true"]')) return
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (event.key === '+' || event.key === '=') zoomIn()
      else if (event.key === '-') zoomOut()
      else if (event.key === '0') reset()
      else if (event.key === '1') oneToOne()
      // A Capture's screenshot keys for its annotations: Shift+A hides and shows them, E edits.
      // An open dialog or menu keeps them, as it does on a Capture.
      else if (annotations && overlayOwnsKeys()) return
      else if (annotations && event.shiftKey && (event.key === 'A' || event.key === 'a')) {
        if (!event.repeat) annotations.toggleOverlay()
      } else if (canAnnotate && !event.shiftKey && (event.key === 'e' || event.key === 'E')) {
        if (!event.repeat) annotations.onAnnotate()
      } else return
      event.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    const { deltaX, deltaY, clientX, clientY, currentTarget } = event
    if (event.ctrlKey || event.metaKey) {
      const box = currentTarget.getBoundingClientRect()
      zoomAt(Math.pow(1.1, -deltaY / 100), clientX - box.left - left, clientY - box.top)
    } else if (event.shiftKey) {
      pan(-deltaY, 0)
    } else {
      pan(-deltaX, -deltaY)
    }
  }
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button > 1) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { x: event.clientX, y: event.clientY }
  }
  const onPointerMove = ({ clientX, clientY }: PointerEvent) => {
    if (!drag.current) return
    const { x, y } = drag.current
    drag.current = { x: clientX, y: clientY }
    pan(clientX - x, clientY - y)
  }
  const endDrag = () => {
    drag.current = null
  }

  if (undecodable) {
    return (
      <Notice>{`The stored file could not be decoded as an image. It may be damaged or cut short. ${DETAILS}`}</Notice>
    )
  }
  if (tooManyPixels) {
    return (
      <Notice>{`The image is ${countText(iw)} by ${countText(ih)} pixels, over the ${countText(MAX_SHOWN_PIXELS)}-pixel limit this tab shows. ${DETAILS}`}</Notice>
    )
  }
  return (
    <div className="@container/viewer flex h-full flex-col" data-testid="image-tab">
      {incomplete && (
        <p
          role="alert"
          className="shrink-0 border-b border-warning-line bg-warning-surface px-3.5 py-1.5 text-xs text-warning-fg"
          data-testid="image-tab-incomplete"
        >
          The stored file could not be decoded in full. What shows here may be part of the image or
          blank. {DETAILS}
        </p>
      )}
      <div className="relative min-h-0 flex-1 bg-canvas">
        <div
          ref={surface}
          className="absolute inset-0 cursor-grab touch-none select-none overflow-hidden active:cursor-grabbing"
          data-testid="image-tab-surface"
          onWheel={onWheel}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDoubleClick={reset}
        >
          {/* Hidden until its size is known: a hidden image is not decoded, so one over the
              pixel limit is taken away before it costs any memory. */}
          <img
            src={dataUrl}
            alt={name}
            draggable={false}
            className="absolute left-0 top-0 max-w-none"
            style={
              shown
                ? {
                    width: iw * scale,
                    height: ih * scale,
                    transform: `translate(${left + panX}px, ${panY}px)`
                  }
                : { display: 'none' }
            }
            onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) =>
              setImage({ width: naturalWidth, height: naturalHeight })
            }
            onError={() => setUndecodable(true)}
          />
        </div>
        {shown && annotations?.overlayVisible && (
          <AnnotationLayer
            exhibitId={annotations.exhibitId}
            imageWidth={iw}
            imageHeight={ih}
            containerWidth={cw}
            containerHeight={ch}
            scale={scale}
            panX={left + panX}
            panY={panY}
            redactionScope={imageRedactionScope(dataUrl)}
          />
        )}
        {shown && annotations && (
          <div className="absolute right-3 top-3 z-20 flex items-center gap-1 rounded-lg border border-border-strong bg-card p-1 shadow-[var(--shadow-menu)]">
            <AnnotationsEyeButton
              visible={annotations.overlayVisible}
              disabled={false}
              onToggle={annotations.toggleOverlay}
            />
            <AnnotateButton disabled={!canAnnotate} onClick={annotations.onAnnotate} />
          </div>
        )}
        {shown && (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center px-3">
            <div
              className="pointer-events-auto flex items-center rounded-2xl border border-border-strong bg-card p-1.5"
              style={{ boxShadow: 'var(--shadow-overlay)' }}
            >
              <button
                type="button"
                aria-label="Zoom out"
                onClick={zoomOut}
                className={`${BUTTON} w-8`}
              >
                <Minus size={16} />
              </button>
              <span
                className="min-w-[3.5rem] text-center text-xs tabular-nums text-text-muted"
                data-testid="image-tab-scale"
              >
                {Math.round(scale * 100)}%
              </span>
              <button
                type="button"
                aria-label="Zoom in"
                onClick={zoomIn}
                className={`${BUTTON} w-8`}
              >
                <Plus size={16} />
              </button>
              <button type="button" onClick={reset} className={`${BUTTON} px-2 text-xs`}>
                Fit
              </button>
              <button type="button" onClick={oneToOne} className={`${BUTTON} px-2 text-xs`}>
                1:1
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export function ImageTab({
  name,
  result,
  annotations
}: {
  name: string
  result: StoredImageResult
  annotations?: ImageAnnotations
}) {
  if (result.status === 'refused') return <Notice>{refusalSentence(result.refusal)}</Notice>
  return <StoredImage name={name} dataUrl={result.dataUrl} annotations={annotations} />
}

/**
 * A Capture's editor on an image Exhibit (#2552). A Working Copy applies its Redactions, and the
 * report does not print these images yet (#1195). It reads the stored file again, and leaves when
 * the file no longer reads as an image.
 */
export function ImageExhibitEditor({
  caseId,
  exhibitId,
  name,
  overlayVisible,
  setOverlayVisible,
  onDone
}: {
  caseId: string
  exhibitId: string
  name: string
  overlayVisible: boolean
  setOverlayVisible: (next: boolean) => void
  onDone: () => void
}) {
  const { data, isError } = useQuery(storedImageQueryOptions(caseId, exhibitId))
  const { data: bundle } = useQuery(annotationsQueryOptions(exhibitId))
  const unreadable = isError || data?.status === 'refused'
  useEffect(() => {
    if (unreadable) onDone()
  }, [unreadable, onDone])
  if (data?.status !== 'read') {
    return <p className="p-4 text-xs text-text-muted">Reading the stored image…</p>
  }
  // The Capture's Pins tab sits in its details panel beside the viewer (#2541); the Data screen
  // has none, so the image's tab sits beside its editor, where the editor's legend was. Its column
  // is there before the pins load, so the picture is placed once, in the width it keeps.
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className="@container/viewer flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
        <ScreenshotTabPanel
          key={exhibitId}
          caseId={caseId}
          captureId={exhibitId}
          imageUrl={data.dataUrl}
          title={name}
          annotating
          // An image Exhibit is not in the Captures list, so it never leaves it while annotated.
          gone={false}
          onStartAnnotating={() => {}}
          onStopAnnotating={onDone}
          overlayVisible={overlayVisible}
          setOverlayVisible={setOverlayVisible}
          layers={false}
          redactionScope={imageRedactionScope(data.dataUrl)}
          backLeaves
          placeAtFit
        />
      </div>
      <aside
        data-testid="image-pins"
        className="w-72 shrink-0 overflow-y-auto border-l border-border bg-surface"
      >
        {bundle && (
          <PinsTab
            key={exhibitId}
            captureId={exhibitId}
            pins={bundle.pins}
            deletedPins={bundle.deletedPins}
            hue={bundle.annotations?.authorHue}
            subject="image"
          />
        )}
      </aside>
    </div>
  )
}
