// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import Konva from 'konva'
import type { AnnotationShape } from '@shared/types'
import { AnnotationCanvas } from '@renderer/components/captures/annotation/AnnotationCanvas'
import type { MemberLayerView } from '@renderer/components/captures/annotation/memberLayers'
import {
  useAnnotationEditor,
  type AnnotationTool
} from '@renderer/components/captures/annotation/useAnnotationEditor'

// #2546: another member's annotations are drawn beneath this installation's, dimmed and named,
// and no gesture selects, moves, resizes or deletes them.

function stubContext(canvas: HTMLCanvasElement) {
  return new Proxy({ canvas } as Record<string, unknown>, {
    get(target, key: string) {
      if (key in target) return target[key]
      if (key === 'getImageData') return () => ({ data: [0, 0, 0, 0] })
      if (key === 'measureText') return () => ({ width: 0 })
      // Konva reads it to draw a stroked, filled shape at part strength through a buffer.
      if (key === 'getTransform') return () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })
      return () => undefined
    },
    set(target, key: string, value) {
      target[key] = value
      return true
    }
  })
}

const SCALE = 0.5

const OWN: AnnotationShape = {
  kind: 'rect',
  id: 'own',
  x: 100,
  y: 100,
  w: 200,
  h: 100,
  stroke: '#ef4444',
  strokeWidth: 4
}
const THEIR_RECT: AnnotationShape = {
  kind: 'rect',
  id: 'theirs',
  x: 800,
  y: 400,
  w: 300,
  h: 200,
  stroke: '#3b82f6',
  strokeWidth: 4
}
const THEIR_REDACTION: AnnotationShape = {
  kind: 'redact',
  id: 'hidden',
  x: 1200,
  y: 800,
  w: 200,
  h: 100,
  mode: 'solid'
}
const THEIR_PIN: AnnotationShape = {
  kind: 'pin',
  id: 'their-pin',
  pinId: 'b-pin-1',
  number: 1,
  x: 1500,
  y: 1000
}
const MEMBER: MemberLayerView = {
  authorInstallationId: 'B',
  name: 'B Member',
  hue: 1,
  shapes: [THEIR_RECT, THEIR_REDACTION, THEIR_PIN],
  updatedAt: '2026-12-17T10:00:00.000Z',
  verified: true,
  printed: true
}

let editor: ReturnType<typeof useAnnotationEditor>
let preview: boolean
let members: MemberLayerView[]
let memberFade: Record<string, number> | undefined
let ownFade: number | undefined
let reading: boolean
let memberRedactions: AnnotationShape[]
const onMemberPress = vi.fn()
const onReset = vi.fn()

function Harness() {
  editor = useAnnotationEditor({
    initialShapes: [OWN],
    onPinRemoved: () => undefined,
    onPinRestored: () => undefined
  })
  return (
    <AnnotationCanvas
      imageUrl=""
      imageWidth={2000}
      imageHeight={1600}
      shapes={editor.shapes}
      draft={editor.draft}
      editable={!preview && !reading}
      memberRedactions={memberRedactions}
      onResetView={onReset}
      preview={preview}
      tool={editor.tool}
      selectedIds={editor.selectedIds}
      onSelect={editor.selectMany}
      onMove={editor.moveSelected}
      onShapeChange={editor.updateShape}
      onDraftBegin={editor.beginDraft}
      onDraftExtend={editor.extendDraft}
      onDraftCommit={editor.commitDraft}
      onLabelFinish={editor.finishLabel}
      onDraftCancel={editor.cancelDraft}
      members={members}
      memberFade={memberFade}
      ownFade={ownFade}
      onMemberPress={onMemberPress}
      containerWidth={1000}
      containerHeight={800}
      scale={SCALE}
      panX={0}
      panY={0}
    />
  )
}

let under: string | null
let rerender: (ui: React.ReactElement) => void

beforeEach(() => {
  localStorage.clear()
  preview = false
  members = [MEMBER]
  memberFade = undefined
  ownFade = undefined
  reading = false
  memberRedactions = []
  onReset.mockReset()
  under = null
  onMemberPress.mockReset()
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement
  ) {
    return stubContext(this) as unknown as RenderingContext
  } as HTMLCanvasElement['getContext'])
  vi.spyOn(Konva.Stage.prototype, 'getIntersection').mockImplementation(function (
    this: Konva.Stage
  ) {
    if (under === null) return null
    const slot = this.findOne(`#${under}`) as Konva.Group | undefined
    return (slot?.findOne((n: Konva.Node) => n instanceof Konva.Shape) as Konva.Shape) ?? null
  })
  ;({ rerender } = render(<Harness />))
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function content(): Element {
  const el = document.querySelector('.konvajs-content')
  if (!el) throw new Error('the Konva stage is not mounted')
  return el
}

type Point = [number, number]
const at = ([x, y]: Point) => ({ clientX: x * SCALE, clientY: y * SCALE })
const memberGroups = () => Konva.stages[0].find<Konva.Group>('.member-annotation')
const theirTags = () => Konva.stages[0].find<Konva.Group>('.member-redaction-tag')
const groupOf = (shape: AnnotationShape) => `member-B-${shape.id}`

function drag(from: Point, to: Point, on: string | null) {
  under = on
  fireEvent.mouseDown(content(), { ...at(from), button: 0, buttons: 1 })
  fireEvent.mouseMove(content(), { ...at(to), buttons: 1 })
  fireEvent.mouseUp(content(), { ...at(to), button: 0 })
}
const click = (p: Point, on: string | null) => drag(p, p, on)
const pick = (tool: AnnotationTool) => act(() => editor.setTool(tool))

describe("another member's annotations on the canvas", () => {
  it('draws every one of them at 45%, beneath this installation’s', () => {
    expect(memberGroups().map((g) => [g.id(), g.opacity()])).toEqual([
      [groupOf(THEIR_RECT), 0.45],
      [groupOf(THEIR_PIN), 0.45],
      [groupOf(THEIR_REDACTION), 0.45]
    ])
    const ownLayer = Konva.stages[0].findOne('#own')!.getLayer()!
    for (const group of memberGroups()) expect(group.getLayer()!.index).toBeLessThan(ownLayer.index)
  })

  it('comes up to full strength on hover, and its tag says who, what and when', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.parse('2026-12-18T10:00:00.000Z'))
    try {
      const tags = () => screen.getAllByTestId('member-annotation-tag').map((t) => t.textContent)
      expect(tags()).toEqual(['B Member', 'B Member', 'B Member'])
      const rect = Konva.stages[0].findOne<Konva.Group>(`#${groupOf(THEIR_RECT)}`)!
      act(() => {
        rect.fire('mouseenter')
      })
      expect(rect.opacity()).toBe(1)
      expect(tags()).toEqual(['B Member · Rectangle · 1 day ago', 'B Member', 'B Member'])
      act(() => {
        rect.fire('mouseleave')
      })
      const redaction = Konva.stages[0].findOne<Konva.Group>(`#${groupOf(THEIR_REDACTION)}`)!
      act(() => {
        redaction.fire('mouseenter')
      })
      expect(tags()).toEqual(['B Member', "B Member's Redaction. Read-only.", 'B Member'])
      act(() => {
        redaction.fire('mouseleave')
      })
      const pin = Konva.stages[0].findOne<Konva.Group>(`#${groupOf(THEIR_PIN)}`)!
      act(() => {
        pin.fire('mouseenter')
      })
      expect(tags()).toEqual(['B Member', 'B Member', 'B Member · Pin · 1 day ago'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks the name of an author whose rows did not verify, at rest and on hover', () => {
    members = [{ ...MEMBER, verified: false }]
    rerender(<Harness />)
    const tags = () => screen.getAllByTestId('member-annotation-tag').map((t) => t.textContent)
    expect(tags()).toEqual([0, 1, 2].map(() => 'B Member · not verified'))
    act(() => {
      Konva.stages[0].findOne<Konva.Group>(`#${groupOf(THEIR_REDACTION)}`)!.fire('mouseenter')
    })
    expect(tags()[1]).toBe("B Member's Redaction. Read-only. · not verified")
  })

  it('places each tag above the top left of its annotation', () => {
    const [rectTag] = screen.getAllByTestId('member-annotation-tag')
    expect(rectTag.style.left).toBe(`${THEIR_RECT.x * SCALE - 2 * SCALE}px`)
    expect(rectTag.style.top).toBe(`${THEIR_RECT.y * SCALE - 2 * SCALE - 4}px`)
  })

  it('reports a press with Select, and selects, moves and resizes nothing of theirs', () => {
    drag([900, 450], [1000, 550], groupOf(THEIR_RECT))
    expect(onMemberPress).toHaveBeenCalledWith(MEMBER, THEIR_RECT)
    expect(editor.selectedIds).toEqual([])
    expect(MEMBER.shapes[0]).toEqual(THEIR_RECT)
    click([1500, 990], groupOf(THEIR_PIN))
    expect(onMemberPress).toHaveBeenLastCalledWith(MEMBER, THEIR_PIN)
    expect(editor.selectedIds).toEqual([])
  })

  it('leaves them out of a box drawn over them, and out of Select all', () => {
    drag([50, 50], [1900, 1500], null)
    expect(editor.selectedIds).toEqual(['own'])
    act(() => editor.selectAll())
    expect(editor.selectedIds).toEqual(['own'])
    act(() => editor.removeSelected())
    expect(editor.shapes).toEqual([])
    expect(memberGroups()).toHaveLength(3)
  })

  it('lets a drawing tool draw over them', () => {
    pick('rect')
    drag([850, 450], [1050, 550], null)
    expect(editor.shapes.map((s) => s.kind)).toEqual(['rect', 'rect'])
    expect(onMemberPress).not.toHaveBeenCalled()
    // Only a pin listens under a drawing tool, so a press on it opens its note.
    expect(memberGroups().map((g) => [g.id(), g.listening()])).toEqual([
      [groupOf(THEIR_RECT), false],
      [groupOf(THEIR_PIN), true],
      [groupOf(THEIR_REDACTION), false]
    ])
  })

  it('fades a member out as Layers turns them off', () => {
    memberFade = { B: 0.5 }
    rerender(<Harness />)
    expect(memberGroups().map((g) => g.opacity())).toEqual([0.225, 0.225, 0.225])
    expect(screen.getAllByTestId('member-annotation-tag')[0].style.opacity).toBe('0.5')
    memberFade = { B: 0 }
    rerender(<Harness />)
    expect(memberGroups()).toHaveLength(0)
    expect(screen.queryAllByTestId('member-annotation-tag')).toHaveLength(0)
  })

  it("takes no press on this installation's while Layers fades them out", () => {
    ownFade = 0.5
    rerender(<Harness />)
    const own = Konva.stages[0].findOne('#own')!
    expect(own.getLayer()!.opacity()).toBe(0.5)
    expect(own.isListening()).toBe(false)
    expect(memberGroups().map((g) => g.opacity())).toEqual([0.45, 0.45, 0.45])
    ownFade = 1
    rerender(<Harness />)
    expect(own.isListening()).toBe(true)
  })

  // The report leaves out an author whose rows do not verify, so the tag must not promise it hides.
  it('says a Redaction of theirs is hidden in the report only when the report prints it', () => {
    const said = () => theirTags().flatMap((g) => g.find<Konva.Text>('Text').map((t) => t.text()))
    expect(said()).toEqual(['Hidden in report'])
    members = [{ ...MEMBER, verified: false, printed: false }]
    rerender(<Harness />)
    expect(said()).toEqual(['Not in report'])
    // This installation's own from an archive, which the report prints.
    members = [{ ...MEMBER, verified: false, printed: true }]
    rerender(<Harness />)
    expect(said()).toEqual(['Hidden in report'])
  })

  // It is the only warning that the report omits the Redaction, and 45% leaves it hard to read.
  it('keeps that tag at full strength at rest, and fades it with its member', () => {
    const strength = () =>
      theirTags().map((g) => g.findOne<Konva.Text>('Text')!.getAbsoluteOpacity())
    expect(strength()).toEqual([1])
    expect(theirTags()[0].isListening()).toBe(false)
    memberFade = { B: 0.5 }
    rerender(<Harness />)
    expect(strength()).toEqual([0.5])
    memberFade = { B: 0 }
    rerender(<Harness />)
    expect(strength()).toEqual([])
    memberFade = undefined
    preview = true
    rerender(<Harness />)
    expect(strength()).toEqual([])
  })

  it('warns on a pin under any printed Redaction, whoever made either', () => {
    const pin = (id: string, x: number, y: number) => ({ ...THEIR_PIN, id, x, y })
    const under = { x: THEIR_REDACTION.x + 5, y: THEIR_REDACTION.y + 5 }
    const badges = () => Konva.stages[0].find('.pin-warning').length
    act(() => editor.setShapes([pin('own-pin', under.x, under.y)]))
    expect(badges()).toBe(0)
    memberRedactions = [THEIR_REDACTION]
    rerender(<Harness />)
    expect(badges()).toBe(1)
    // Switched off in Layers, the member's Redaction still prints.
    members = []
    rerender(<Harness />)
    expect(badges()).toBe(1)
    // Their pin under this installation's Redaction.
    members = [{ ...MEMBER, shapes: [pin('theirs', 100, 100)] }]
    memberRedactions = []
    act(() => editor.setShapes([{ ...THEIR_REDACTION, id: 'own-redaction', x: 90, y: 90 }]))
    expect(badges()).toBe(1)
    members = [{ ...members[0], verified: false, printed: false }]
    rerender(<Harness />)
    expect(badges()).toBe(0)
  })

  it('takes a double-click on theirs while reading as one on the screenshot, but not on a pin', () => {
    const twice = (on: string) => {
      under = on
      for (const detail of [1, 2]) {
        fireEvent.mouseDown(content(), { ...at([900, 450]), button: 0, buttons: 1, detail })
        fireEvent.mouseUp(content(), { ...at([900, 450]), button: 0, detail })
      }
    }
    reading = true
    rerender(<Harness />)
    act(() => editor.select('own'))
    twice(groupOf(THEIR_PIN))
    expect(onReset).not.toHaveBeenCalled()
    expect(editor.selectedIds).toEqual(['own'])
    twice(groupOf(THEIR_RECT))
    expect(onReset).toHaveBeenCalledTimes(1)
    expect(editor.selectedIds).toEqual([])
    expect(onMemberPress).not.toHaveBeenCalled()
  })

  it('draws theirs as the report prints them in the preview: undimmed, untagged, Redactions last', () => {
    const own = { ...THEIR_RECT, id: 'own', x: 100 }
    act(() => editor.setShapes([{ ...THEIR_REDACTION, id: 'own-redaction', x: 50 }, own]))
    preview = true
    rerender(<Harness />)
    expect(memberGroups()).toHaveLength(0)
    expect(screen.queryAllByTestId('member-annotation-tag')).toHaveLength(0)
    const theirs = Konva.stages[0].find<Konva.Group>('.printed-member-annotation')
    expect(theirs).toHaveLength(3)
    expect(theirs.map((g) => g.getAbsoluteOpacity())).toEqual([1, 1, 1])
    expect(theirs.every((g) => !g.isListening())).toBe(true)
    // Bottom to top: their two marks, this installation's, then both Redactions.
    const order = theirs[0].getParent()!.getChildren()
    expect(order.map((node) => (theirs.includes(node as Konva.Group) ? 'theirs' : 'own'))).toEqual([
      'theirs',
      'theirs',
      'own',
      'theirs',
      'own'
    ])
  })
})

// #2536 and #2537: the two later kinds are read-only here as the rest are.
describe("another member's text labels and strokes", () => {
  const LABEL: AnnotationShape = {
    kind: 'label',
    id: 'their-label',
    x: 800,
    y: 400,
    text: 'Same operator?',
    color: '#3b82f6',
    size: 'M'
  }
  const STROKE: AnnotationShape = {
    kind: 'draw',
    id: 'their-stroke',
    points: [1200, 800, 1300, 900, 1400, 820],
    stroke: '#3b82f6',
    strokeWidth: 4
  }
  const THEIR_LAYER = [LABEL, STROKE]
  const OWN_LABEL: AnnotationShape = { ...LABEL, id: 'own-label', x: 100, y: 600, text: 'Mine' }
  const field = () => document.querySelector('textarea')

  const doubleClick = (p: Point, on: string) => {
    under = on
    for (const detail of [1, 2]) {
      fireEvent.mouseDown(content(), { ...at(p), button: 0, buttons: 1, detail })
      fireEvent.mouseUp(content(), { ...at(p), button: 0, detail })
    }
  }
  const doubleTap = (p: Point, on: string) => {
    under = on
    const finger = { ...at(p), pointerType: 'touch', pointerId: 7, isPrimary: true, button: 0 }
    for (let i = 0; i < 2; i++) {
      fireEvent.pointerDown(content(), { ...finger, buttons: 1 })
      fireEvent.pointerUp(content(), { ...finger, buttons: 0 })
    }
  }

  beforeEach(() => {
    members = [{ ...MEMBER, shapes: THEIR_LAYER }]
    rerender(<Harness />)
    act(() => editor.setShapes([OWN, OWN_LABEL]))
  })

  it('are drawn dimmed, each under a name tag at its top left', () => {
    expect(memberGroups().map((g) => [g.id(), g.opacity(), g.find('Shape').length > 0])).toEqual([
      [groupOf(LABEL), 0.45, true],
      [groupOf(STROKE), 0.45, true]
    ])
    const [label, stroke] = screen.getAllByTestId('member-annotation-tag')
    expect([label.style.left, label.style.top]).toEqual(['400px', '196px'])
    // The top left of the painted stroke, half its width out from its points.
    expect([stroke.style.left, stroke.style.top]).toEqual(['599px', '395px'])
    act(() => {
      Konva.stages[0].findOne<Konva.Group>(`#${groupOf(LABEL)}`)!.fire('mouseenter')
      Konva.stages[0].findOne<Konva.Group>(`#${groupOf(STROKE)}`)!.fire('mouseenter')
    })
    expect(screen.getAllByTestId('member-annotation-tag')[1].textContent).toContain('Free-draw')
  })

  it.each([
    ['double-click', doubleClick],
    ['double tap', doubleTap]
  ])('open no field on a %s, as this installation’s label does', (_gesture, twice) => {
    twice([820, 410], groupOf(LABEL))
    expect(field()).toBeNull()
    expect(editor.draft).toBeNull()
    expect(editor.selectedIds).toEqual([])
    expect(onMemberPress).toHaveBeenCalledWith(members[0], LABEL)
    expect(Konva.stages[0].find('.resize-handle')).toHaveLength(0)
    twice([120, 610], 'own-label')
    expect(field()?.value).toBe('Mine')
  })

  it('take no selection, handle, move or resize from any gesture', () => {
    drag([820, 410], [920, 510], groupOf(LABEL))
    drag([1300, 900], [1400, 1000], groupOf(STROKE))
    drag([700, 300], [1900, 1500], null)
    act(() => editor.selectAll())
    expect(editor.selectedIds).toEqual(['own', 'own-label'])
    act(() => editor.removeSelected())
    expect(editor.shapes).toEqual([])
    expect(memberGroups()).toHaveLength(2)
    expect(members[0].shapes).toEqual(THEIR_LAYER)
    expect(Konva.stages[0].find('.resize-handle')).toHaveLength(0)
  })

  it('let the Text label tool place a label of this installation’s over them', () => {
    pick('label')
    expect(memberGroups().map((g) => g.listening())).toEqual([false, false])
    click([820, 410], null)
    expect(field()?.value).toBe('')
    expect(editor.draft).toMatchObject({ kind: 'label', text: '', x: 820, y: 410 })
    expect(onMemberPress).not.toHaveBeenCalled()
  })
})
