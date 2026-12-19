import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { join } from 'path'
import type { AnnotationShape } from '@shared/types'
import { listCaptures } from '@main/services/db/captureRepo'
import { getInstallationId } from '@main/services/installationId'
import { appendManifestEntry } from '@main/services/manifest'
import { getStorageRoot } from '@main/services/storage'
import {
  annotatedCase,
  BLACK,
  legendRows,
  pixelsOf,
  reportImages,
  textOf,
  WHITE,
  type AnnotatedCase
} from '../../helpers/annotatedCase'

// #2549: the report prints every member's annotations, says so above the image, and lists each
// pin under it.

const MEMBER = 'B-member'
const THIRD = 'C-member'
const RED = [239, 68, 68]
const GREEN = [34, 197, 94]
// The colors of this installation's pins and of the first two members added (memberHues).
const ACCENT = '#4346d1'
const BLUE = '#0284c7'
const AMBER = '#b45309'
const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))

const box = (id: string, x: number, y: number, size: number, stroke: string): AnnotationShape => ({
  kind: 'rect',
  id,
  x,
  y,
  w: size,
  h: size,
  stroke,
  strokeWidth: 4
})
const redaction = (id: string, x: number, y: number, size: number): AnnotationShape => ({
  kind: 'redact',
  id,
  x,
  y,
  w: size,
  h: size,
  mode: 'solid'
})

const NOTE = 'This image differs from the original on purpose:'
const HELD = 'The original is held by the tool.'
const PACKAGED = 'The original is in the Evidence Package.'

describe('the report of a Capture that several members annotated', () => {
  let held: AnnotatedCase
  let captureId: string

  beforeEach(async () => {
    held = await annotatedCase()
    captureId = await held.addCapture('First page')
  })

  afterEach(() => held.close())

  it('draws the annotations of both authors, in the image and in the package', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    held.receive(captureId, MEMBER, [box('m', 60, 10, 20, '#22c55e')])
    held.save(captureId, [box('o', 10, 10, 20, '#ef4444')])
    const html = await held.exportHtml()
    const at = await pixelsOf(reportImages(html)[0])
    expect([at(10, 20), at(60, 20), at(45, 20)]).toEqual([RED, GREEN, WHITE])
    const text = textOf(html)
    expect(text).toContain(
      `${NOTE} 2 annotations and 0 Redactions were drawn for this report. ${HELD}`
    )
    expect(text).toContain('Drawn: Test Operator, 1 rectangle; J. Lind, 1 rectangle.')

    const { zip, verified } = await held.exportZip()
    const report = zip.get('report.html')!.toString('utf-8')
    const inPackage = await pixelsOf(reportImages(report)[0])
    expect([inPackage(10, 20), inPackage(60, 20)]).toEqual([RED, GREEN])
    expect(textOf(report)).toContain(PACKAGED)
    expect(zip.get(`screenshots/${held.screenshotHash}.png`)).toEqual(held.screenshot)
    expect(verified.pass).toBe(true)
  })

  it('draws this installation’s over the members’, as the viewer does', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    held.receive(captureId, MEMBER, [box('m', 10, 10, 20, '#22c55e')])
    held.save(captureId, [box('o', 10, 10, 20, '#ef4444')])
    const at = await pixelsOf(reportImages(await held.exportHtml())[0])
    expect(at(10, 20)).toEqual(RED)
  })

  it('draws every Redaction over every annotation, whoever made either', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    held.receive(captureId, MEMBER, [redaction('m', 10, 10, 30), box('n', 60, 60, 10, '#22c55e')])
    held.save(captureId, [box('o', 20, 20, 10, '#ef4444'), redaction('p', 50, 50, 30)])
    const html = await held.exportHtml()
    const at = await pixelsOf(reportImages(html)[0])
    expect([at(20, 25), at(60, 65), at(12, 12), at(52, 52)]).toEqual([BLACK, BLACK, BLACK, BLACK])
    expect(textOf(html)).toContain(
      `${NOTE} 2 annotations and 2 Redactions were drawn for this report.`
    )
  })

  it('tells two pins of one number apart by color, and names each author with the note', async () => {
    held.share({ id: MEMBER, name: 'J. <Lind>' }, { id: THIRD, name: 'R. Okafor' })
    held.receive(captureId, MEMBER, [held.memberPin(captureId, MEMBER, 1, 50, 60)], {
      1: 'Paid <b>here</b>'
    })
    held.receive(captureId, THIRD, [held.memberPin(captureId, THIRD, 1, 80, 60)], { 1: '  ' })
    held.save(captureId, [held.ownPin(captureId, 'Mine', 20, 60)])
    const html = await held.exportHtml()
    expect(legendRows(html)).toEqual([
      ['1', ACCENT, 'Test Operator', 'Mine'],
      ['1', BLUE, 'J. &lt;Lind&gt;', 'Paid &lt;b&gt;here&lt;/b&gt;'],
      ['1', AMBER, 'R. Okafor', '(no note)']
    ])
    // 10 px above each tip, inside the marker and clear of its number.
    const at = await pixelsOf(reportImages(html)[0])
    expect([at(50, 50), at(80, 50), at(20, 50)]).toEqual([rgb(BLUE), rgb(AMBER), rgb(ACCENT)])
  })

  it('covers a pin under a Redaction in the image, and still lists it', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    held.receive(captureId, MEMBER, [redaction('m', 30, 20, 50)])
    held.save(captureId, [held.ownPin(captureId, 'Under it', 55, 60)])
    const html = await held.exportHtml()
    const at = await pixelsOf(reportImages(html)[0])
    expect([at(55, 50), at(55, 42)]).toEqual([BLACK, BLACK])
    expect(legendRows(html)).toEqual([['1', ACCENT, 'Test Operator', 'Under it']])
    expect(textOf(html)).toContain(
      'A pin that sits under a Redaction is covered in the image; its note still prints here.'
    )
  })

  it('lists a drawn pin whose note has not arrived, by the number in the image', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    held.receive(
      captureId,
      MEMBER,
      [held.memberPin(captureId, MEMBER, 2, 20, 60), held.memberPin(captureId, MEMBER, 1, 60, 60)],
      { 2: 'Here' }
    )
    expect(legendRows(await held.exportHtml())).toEqual([
      ['1', BLUE, 'J. Lind', '(no note)'],
      ['2', BLUE, 'J. Lind', 'Here']
    ])
  })

  // A release before #2546 saved a copy of the member's shapes in this installation's layer.
  it('lists a member’s pin once when this installation’s layer holds a copy of it', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    const theirs = held.memberPin(captureId, MEMBER, 1, 50, 60)
    held.receive(captureId, MEMBER, [theirs], { 1: 'Theirs' })
    held.save(captureId, [{ ...theirs, id: 'copied' }])
    const html = await held.exportHtml()
    expect(legendRows(html)).toEqual([['1', BLUE, 'J. Lind', 'Theirs']])
    const at = await pixelsOf(reportImages(html)[0])
    expect(at(50, 50)).toEqual(rgb(BLUE))
    expect(textOf(html)).toContain(`${NOTE} 1 annotation and 0 Redactions`)
  })

  it('draws a copied pin as the member’s when their own layer no longer does', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    const theirs = held.memberPin(captureId, MEMBER, 1, 50, 60)
    held.receive(captureId, MEMBER, [], { 1: 'Theirs' })
    held.save(captureId, [{ ...theirs, id: 'copied' }, held.ownPin(captureId, 'Mine', 20, 60)])
    const html = await held.exportHtml()
    expect(legendRows(html)).toEqual([
      ['1', ACCENT, 'Test Operator', 'Mine'],
      ['1', BLUE, 'J. Lind', 'Theirs']
    ])
    const at = await pixelsOf(reportImages(html)[0])
    expect([at(20, 50), at(50, 50)]).toEqual([rgb(ACCENT), rgb(BLUE)])
  })

  it('names the author when one other member drew everything', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    held.receive(captureId, MEMBER, [box('m', 60, 10, 20, '#22c55e')])
    expect(textOf(await held.exportHtml())).toContain('Drawn: J. Lind, 1 rectangle.')
  })

  // An engine limit: a box many times the image's size drew nothing.
  it('draws a Redaction far larger than the image over all of it', async () => {
    held.save(captureId, [{ ...redaction('r', -1e8, -1e8, 3e8) }])
    const at = await pixelsOf(reportImages(await held.exportHtml())[0])
    expect([at(0, 0), at(50, 50), at(99, 99)]).toEqual([BLACK, BLACK, BLACK])
  })

  describe('of a Case that came in a Case Archive', () => {
    const pinned = () => {
      held.save(captureId, [
        held.ownPin(captureId, 'Mine', 20, 60),
        box('o', 40, 10, 20, '#ef4444')
      ])
    }

    it('lists each pin once with its note, though the import gave its row a new id', async () => {
      pinned()
      await held.arrive({ elsewhere: false })
      const html = await held.exportHtml()
      expect(legendRows(html)).toEqual([['1', ACCENT, 'Test Operator', 'Mine']])
      expect(textOf(html)).toContain('Also drawn: 1 rectangle.')
    })

    it('does not print what another installation made under this Operator’s name', async () => {
      pinned()
      await held.arrive({ elsewhere: true })
      const html = await held.exportHtml()
      expect(legendRows(html)).toEqual([['1', ACCENT, 'Not recorded (imported)', 'Mine']])
      expect(textOf(html)).toContain('Also drawn: Not recorded (imported), 1 rectangle.')
    })

    // The archive of a Shared Case is imported under its Owner's id, whichever member exported it.
    it('does not take a Shared Case’s archive for this Operator’s own', async () => {
      held.share()
      const dir = join(getStorageRoot(), held.caseId)
      appendManifestEntry(dir, {
        type: 'member-add',
        caseId: held.caseId
      } as Parameters<typeof appendManifestEntry>[1])
      appendManifestEntry(dir, {
        type: 'import',
        caseId: held.caseId,
        sourceInstallationId: getInstallationId(),
        timestamp: '2099-01-01T00:00:00.000Z'
      } as Parameters<typeof appendManifestEntry>[1])
      pinned()
      const html = await held.exportHtml()
      expect(legendRows(html)).toEqual([['1', ACCENT, 'Not recorded (imported)', 'Mine']])
    })

    it('names this Operator for what they drew since', async () => {
      pinned()
      await held.arrive({ elsewhere: true })
      const [{ id }] = listCaptures(held.caseId)
      held.save(id, [held.ownPin(id, 'Added here', 60, 60), box('p', 40, 10, 20, '#ef4444')])
      const html = await held.exportHtml()
      expect(legendRows(html)).toEqual([
        ['1', ACCENT, 'Not recorded (imported)', 'Mine'],
        ['2', ACCENT, 'Test Operator', 'Added here']
      ])
      expect(textOf(html)).toContain('Also drawn: 1 rectangle.')
    })
  })

  it('counts one of each in the singular, and every other kind by name', async () => {
    held.save(captureId, [box('o', 10, 10, 10, '#ef4444')])
    expect(textOf(await held.exportHtml())).toContain(
      `${NOTE} 1 annotation and 0 Redactions were drawn for this report.`
    )
    held.save(captureId, [
      box('o', 10, 10, 10, '#ef4444'),
      box('p', 30, 10, 10, '#ef4444'),
      {
        kind: 'arrow',
        id: 'a',
        x1: 5,
        y1: 90,
        x2: 60,
        y2: 90,
        stroke: '#22c55e',
        strokeWidth: 2
      },
      { kind: 'highlight', id: 'h', x: 5, y: 50, w: 9, h: 9, color: '#facc15' },
      { kind: 'label', id: 'l', x: 30, y: 40, text: 'Seen', color: '#3b82f6', size: 'S' },
      { kind: 'draw', id: 'd', points: [5, 70, 9, 75, 20, 70], stroke: '#a855f7', strokeWidth: 2 },
      redaction('r', 80, 80, 10),
      held.ownPin(captureId, 'Noted', 80, 60)
    ])
    const text = textOf(await held.exportHtml())
    expect(text).toContain(`${NOTE} 7 annotations and 1 Redaction were drawn for this report.`)
    expect(text).toContain(
      'Also drawn: 2 rectangles, 1 arrow, 1 highlight, 1 text label, 1 free-draw stroke.'
    )
  })

  it('says nothing of annotations on a Capture nobody annotated', async () => {
    const html = await held.exportHtml()
    expect(reportImages(html)[0]).toEqual(held.screenshot)
    const text = textOf(html)
    expect(text).not.toContain(NOTE)
    expect(text).not.toContain('Annotation legend')
    expect(text).toContain(`image SHA-256 ${held.screenshotHash}`)
    expect(html).not.toContain('drawn-note')
  })

  // Not answered by a ticket: the report would print their work under a member's name.
  describe('of an author whose signature does not verify', () => {
    beforeEach(() => {
      held.share({ id: MEMBER, name: 'J. Lind' })
      held.save(captureId, [box('o', 10, 10, 20, '#ef4444')])
    })

    it('leaves the annotations out, and says whose', async () => {
      held.receive(
        captureId,
        'Z-stranger',
        [box('z', 60, 10, 20, '#22c55e'), held.memberPin(captureId, 'Z-stranger', 1, 60, 80)],
        { 1: 'Not theirs' }
      )
      const html = await held.exportHtml()
      const at = await pixelsOf(reportImages(html)[0])
      expect([at(10, 20), at(60, 20), at(60, 70)]).toEqual([RED, WHITE, WHITE])
      expect(legendRows(html)).toEqual([])
      const text = textOf(html)
      expect(text).not.toContain('Not theirs')
      expect(text).toContain(
        'The signatures of the annotations by Unknown member did not verify, so they are left out.'
      )
      expect(text).toContain(`${NOTE} 1 annotation and 0 Redactions`)
    })

    it('names two authors the roster does not hold once', async () => {
      held.receive(captureId, 'Y-stranger', [box('y', 60, 10, 20, '#22c55e')])
      held.receive(captureId, 'Z-stranger', [box('z', 60, 50, 20, '#22c55e')])
      expect(textOf(await held.exportHtml())).toContain('annotations by Unknown member did not')
    })

    it('does not print the image without a Redaction of theirs', async () => {
      held.receive(captureId, 'Z-stranger', [redaction('z', 60, 10, 20)])
      await expect(held.exportHtml()).rejects.toThrow(
        /The export stopped at the Capture "First page" \(Exhibit .*1\), and no file was written\. The signature of a Redaction by Unknown member does not verify\./
      )
    })
  })

  it.each([
    ['a kind this version does not know', [{ kind: 'stamp', id: 's' }], 'of kind "stamp"'],
    ['shapes that are no list', '{}', 'cannot read the stored annotations'],
    ['a malformed Redaction', [{ kind: 'redact', id: 'r', x: 1 }], 'of kind "redact"']
  ])('stops at a member’s layer that holds %s', async (_, shapes, message) => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    held.receive(captureId, MEMBER, shapes)
    held.save(captureId, [box('o', 10, 10, 20, '#ef4444')])
    await expect(held.exportHtml()).rejects.toThrow(message)
  })
})
