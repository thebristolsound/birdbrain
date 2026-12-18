import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import type { AnnotationShape } from '@shared/types'
import {
  annotatedCase,
  BLACK,
  pixelsOf,
  reportImages,
  textOf,
  WHITE,
  type AnnotatedCase
} from '../../helpers/annotatedCase'

// Known answers committed before #2549 and #2550 change the report (ADR-0064): what an export of
// an annotated Case holds both before and after. This installation's annotations print where and
// as they did, the packaged screenshot and its digest are the stored ones whoever annotated it,
// and the package verifies.

const RED = [239, 68, 68]
const GREEN = [34, 197, 94]
// #facc15 at 40% over white, which a rasteriser may round either way.
const YELLOW_AT_40 = [253, 234, 161]
const PURPLE = [168, 85, 247]
const PIN_ACCENT = [67, 70, 209]
const MEMBER = 'B-member'

const SHAPES: AnnotationShape[] = [
  { kind: 'redact', id: 'r', x: 70, y: 70, w: 20, h: 20, mode: 'solid' },
  { kind: 'rect', id: 'a', x: 6, y: 6, w: 20, h: 14, stroke: '#ef4444', strokeWidth: 4 },
  { kind: 'arrow', id: 'w', x1: 60, y1: 10, x2: 95, y2: 10, stroke: '#22c55e', strokeWidth: 4 },
  { kind: 'highlight', id: 'h', x: 5, y: 80, w: 30, h: 10, color: '#facc15' },
  { kind: 'draw', id: 'd', points: [40, 95, 50, 95, 60, 95], stroke: '#a855f7', strokeWidth: 6 },
  // Over the Redaction, which prints last all the same.
  { kind: 'rect', id: 'b', x: 75, y: 75, w: 10, h: 10, stroke: '#ef4444', strokeWidth: 4 }
]

describe('an annotated Case, before and after the report prints every member', () => {
  let held: AnnotatedCase
  let captureId: string

  beforeEach(async () => {
    held = await annotatedCase()
    captureId = await held.addCapture('First page')
  })

  afterEach(() => held.close())

  // Where each of this installation's annotations prints, and one place that stays as captured.
  async function expectOwnPrinted(image: Buffer) {
    const at = await pixelsOf(image)
    expect({
      rect: at(6, 12),
      insideRect: at(15, 13),
      arrow: at(65, 10),
      stroke: at(50, 95),
      pin: at(48, 50),
      redaction: at(72, 72),
      overRedaction: at(75, 80)
    }).toEqual({
      rect: RED,
      insideRect: WHITE,
      arrow: GREEN,
      stroke: PURPLE,
      pin: PIN_ACCENT,
      redaction: BLACK,
      overRedaction: BLACK
    })
    const highlight = at(20, 85)
    for (const [i, level] of YELLOW_AT_40.entries()) {
      expect(Math.abs(highlight[i] - level)).toBeLessThanOrEqual(2)
    }
  }

  it('prints every kind of one author, and the note of their pin', async () => {
    held.save(captureId, [...SHAPES, held.ownPin(captureId, 'My only note', 48, 60)])
    const html = await held.exportHtml()
    await expectOwnPrinted(reportImages(html)[0])
    const text = textOf(html)
    expect(text.split('My only note')).toHaveLength(2)
    expect(text).toContain('Annotation legend')
    expect(text).toContain(`unannotated original SHA-256 ${held.screenshotHash}`)
    expect(text).toContain(
      'Hashing the image reproduced here will not reproduce the digest below, and that mismatch ' +
        'is expected rather than evidence of alteration.'
    )
  })

  it('packages the screenshot as stored, by its digest, whoever annotated it, and verifies', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    held.receive(
      captureId,
      MEMBER,
      [
        { kind: 'redact', id: 'm', x: 40, y: 5, w: 10, h: 10, mode: 'solid' },
        held.memberPin(captureId, MEMBER, 1, 30, 60)
      ],
      { 1: 'Their note' }
    )
    held.save(captureId, [...SHAPES, held.ownPin(captureId, 'My note', 48, 60)])

    const { zip, verified } = await held.exportZip()
    const name = `screenshots/${held.screenshotHash}.png`
    expect([...zip.keys()].filter((key) => key.startsWith('screenshots/'))).toEqual([name])
    expect(zip.get(name)).toEqual(held.screenshot)
    expect(createHash('sha256').update(zip.get(name)!).digest('hex')).toBe(held.screenshotHash)
    expect(verified.checks.filter(({ status }) => status === 'fail')).toEqual([])
    expect(verified.checks.length).toBeGreaterThan(0)
    expect(verified.pass).toBe(true)
    const html = zip.get('report.html')!.toString('utf-8')
    await expectOwnPrinted(reportImages(html)[0])
    expect(textOf(html)).toContain(`unannotated original SHA-256 ${held.screenshotHash}`)
  })

  it('burns this installation’s annotations into the copied screenshot of a Working Copy', async () => {
    held.save(captureId, [...SHAPES, held.ownPin(captureId, 'My note', 48, 60)])
    const { zip, verified } = await held.exportZip({ exportClass: 'working-copy' })
    await expectOwnPrinted(zip.get(`screenshots/${captureId}.png`)!)
    expect(verified.notVerifiable).toBeTruthy()
  })
})
