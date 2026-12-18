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
  verified: true
}

let editor: ReturnType<typeof useAnnotationEditor>
let preview: boolean
let members: MemberLayerView[]
let memberFade: Record<string, number> | undefined
let ownFade: number | undefined
const onMemberPress = vi.fn()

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
      editable={!preview}
      preview={preview}
      tool={editor.tool}
      selectedIds={editor.selectedIds}
      onSelect={editor.selectMany}
      onMove={editor.moveSelected}
      onShapeChange={editor.updateShape}
      onDraftBegin={editor.beginDraft}
      onDraftExtend={editor.extendDraft}
      onDraftCommit={editor.commitDraft}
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
      expect(tags()).toEqual(['B Member', 'B Member'])
      const rect = Konva.stages[0].findOne<Konva.Group>(`#${groupOf(THEIR_RECT)}`)!
      act(() => {
        rect.fire('mouseenter')
      })
      expect(rect.opacity()).toBe(1)
      expect(tags()).toEqual(['B Member · Rectangle · 1 day ago', 'B Member'])
      act(() => {
        rect.fire('mouseleave')
      })
      const redaction = Konva.stages[0].findOne<Konva.Group>(`#${groupOf(THEIR_REDACTION)}`)!
      act(() => {
        redaction.fire('mouseenter')
      })
      expect(tags()).toEqual(['B Member', "B Member's Redaction. Read-only."])
      act(() => {
        redaction.fire('mouseleave')
      })
      // A pin carries its author's color, so it is named on hover alone.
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
    expect(tags()).toEqual(['B Member · not verified', 'B Member · not verified'])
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

  it('draws none of them, and no tag, in the preview', () => {
    preview = true
    rerender(<Harness />)
    expect(memberGroups()).toHaveLength(0)
    expect(screen.queryAllByTestId('member-annotation-tag')).toHaveLength(0)
  })
})
