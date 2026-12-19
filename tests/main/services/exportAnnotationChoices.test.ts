import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readdirSync, rmSync } from 'fs'
import { join } from 'path'
import type { AnnotationShape, ExportOptions } from '@shared/types'
import type { AnnotationGroup } from '@shared/annotationGroups'
import {
  findUndrawnAnnotations,
  getExportPreflight,
  UndrawnAnnotations
} from '@main/services/export'
import { getDb } from '@main/services/db/core'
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

// #2550: which groups of annotations an export draws, and what it does when some cannot be.

const burn = vi.hoisted(() => ({ fail: [] as string[] }))
vi.mock('@main/services/burnAnnotations', async (original) => {
  const real = await original<typeof import('@main/services/burnAnnotations')>()
  return {
    ...real,
    burnAnnotations: (...args: Parameters<typeof real.burnAnnotations>) => {
      const [, ...layers] = args
      const drawn = layers.flatMap(({ shapes }) => shapes.map(({ kind }) => kind as string))
      if (burn.fail.some((kind) => drawn.includes(kind))) throw new Error('The picture failed.')
      return real.burnAnnotations(...args)
    }
  }
})

const MEMBER = 'B-member'
const RED = [239, 68, 68]
const GREEN = [34, 197, 94]
const BLUE = [59, 130, 246]
const PURPLE = [168, 85, 247]
const ACCENT = [67, 70, 209]

const RECT: AnnotationShape = {
  kind: 'rect',
  id: 'a',
  x: 6,
  y: 6,
  w: 20,
  h: 14,
  stroke: '#ef4444',
  strokeWidth: 4
}
const REDACTION: AnnotationShape = {
  kind: 'redact',
  id: 'r',
  x: 70,
  y: 70,
  w: 20,
  h: 20,
  mode: 'solid'
}
const SHAPES: AnnotationShape[] = [
  RECT,
  { kind: 'arrow', id: 'w', x1: 60, y1: 10, x2: 95, y2: 10, stroke: '#22c55e', strokeWidth: 4 },
  { kind: 'highlight', id: 'h', x: 5, y: 80, w: 30, h: 10, color: '#000000' },
  { kind: 'label', id: 'l', x: 60, y: 24, text: 'No', color: '#3b82f6', size: 'S' },
  { kind: 'draw', id: 'd', points: [40, 95, 50, 95, 60, 95], stroke: '#a855f7', strokeWidth: 6 },
  REDACTION
]
const UNKNOWN = { kind: 'stamp', id: 'u' }
const UNKNOWN_REASON = 'This version of Birdbrain cannot draw an annotation of kind "stamp".'
const BAD_RECT = { kind: 'rect', id: 'b', x: 1 }
const BAD_REDACTION = { kind: 'redact', id: 'b', x: 1 }

describe('the annotations an export draws', () => {
  let held: AnnotatedCase
  let captureId: string

  beforeEach(async () => {
    burn.fail = []
    held = await annotatedCase()
    captureId = await held.addCapture('First page')
  })

  afterEach(() => held.close())

  // Stores this installation's layer as another version of the app would have left it.
  const store = (shapes: unknown[], id = captureId) => {
    getDb().prepare('DELETE FROM annotations WHERE capture_id = ?').run(id)
    held.save(id, [RECT])
    getDb()
      .prepare('UPDATE annotations SET shapes_json = ? WHERE capture_id = ?')
      .run(JSON.stringify(shapes), id)
  }

  const agreed = (redaction = false) => [{ captureId, redaction }]

  // Which groups' marks an image shows.
  async function shownIn(image: Buffer): Promise<AnnotationGroup[]> {
    const at = await pixelsOf(image)
    const same = (a: number[], b: number[]) => a.join() === b.join()
    const seen: Array<[AnnotationGroup, boolean]> = [
      ['boxes', same(at(6, 12), RED) && same(at(65, 10), GREEN)],
      ['highlights', !same(at(20, 85), WHITE)],
      ['labels', same(at(62, 26), BLUE)],
      ['strokes', same(at(50, 95), PURPLE)],
      ['pins', same(at(48, 50), ACCENT)],
      ['redactions', same(at(80, 80), BLACK)]
    ]
    return seen.flatMap(([group, shown]) => (shown ? [group] : []))
  }

  const ALL: AnnotationGroup[] = ['boxes', 'highlights', 'labels', 'strokes', 'pins', 'redactions']

  it.each([[[]], ...ALL.map((group) => [[group]]), [ALL]] as AnnotationGroup[][][])(
    'leaves %j out of the report and of a Working Copy, and nothing else',
    async (withoutAnnotations) => {
      held.save(captureId, [...SHAPES, held.ownPin(captureId, 'The note', 48, 60)])
      const left = ALL.filter((group) => !withoutAnnotations.includes(group))

      const { zip, verified } = await held.exportZip({ withoutAnnotations })
      const html = zip.get('report.html')!.toString('utf-8')
      expect(await shownIn(reportImages(html)[0])).toEqual(left)
      expect(legendRows(html)).toHaveLength(left.includes('pins') ? 1 : 0)
      expect(textOf(html).includes('The note')).toBe(left.includes('pins'))
      expect(textOf(html).includes('Annotation legend')).toBe(left.includes('pins'))
      expect(zip.get(`screenshots/${held.screenshotHash}.png`)).toEqual(held.screenshot)
      expect(verified.pass).toBe(true)

      const copy = await held.exportZip({ exportClass: 'working-copy', withoutAnnotations })
      expect(await shownIn(copy.zip.get(`screenshots/${captureId}.png`)!)).toEqual(left)
    }
  )

  it('draws the same with every switch on as with no choice made', async () => {
    held.save(captureId, [...SHAPES, held.ownPin(captureId, 'The note', 48, 60)])
    // The time of the export, in UTC and in local time.
    const exportedAt = (html: string) => html.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z( \([^)]*\))?/g, '')
    expect(exportedAt(await held.exportHtml({ withoutAnnotations: [] }))).toBe(
      exportedAt(await held.exportHtml())
    )
  })

  it('switches a member’s annotations with this installation’s', async () => {
    held.share({ id: MEMBER, name: 'J. Lind' })
    held.receive(captureId, MEMBER, [RECT, held.memberPin(captureId, MEMBER, 1, 30, 60)], {
      1: 'Theirs'
    })
    const html = await held.exportHtml({ withoutAnnotations: ['pins'] })
    const at = await pixelsOf(reportImages(html)[0])
    expect([at(6, 12), at(30, 50)]).toEqual([RED, WHITE])
    expect(textOf(html)).not.toContain('Theirs')
  })

  describe('when some cannot be drawn', () => {
    const files = () => readdirSync(held.tempDir, { recursive: true }).sort()
    const stopped = async (options: Partial<ExportOptions> = {}) => {
      const before = files()
      const error = await held.exportZip(options).then(
        () => null,
        (err: unknown) => err
      )
      expect(error).toBeInstanceOf(UndrawnAnnotations)
      expect(files()).toEqual(before)
      return (error as UndrawnAnnotations).captures
    }
    const findings = (options: Partial<ExportOptions> = {}) =>
      findUndrawnAnnotations(held.caseId, {
        format: 'zip',
        exportClass: 'evidence',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: true,
          annotations: 'burned'
        },
        outputPath: '',
        ...options
      })

    it('names every such Capture before anything is written, and the check before agrees', async () => {
      const second = await held.addCapture('Second page')
      await held.addCapture('Clean page')
      store([RECT, BAD_RECT])
      store([BAD_REDACTION], second)
      const expected = [
        expect.objectContaining({ captureId, title: 'First page', redaction: false }),
        expect.objectContaining({ captureId: second, title: 'Second page', redaction: true })
      ]
      const found = findings()
      expect(found).toHaveLength(2)
      expect(found).toEqual(expect.arrayContaining(expected))
      expect(await stopped()).toEqual(found)
      expect(findings({ undrawnAccepted: agreed() }).map((c) => c.captureId)).toEqual([second])
      expect(findings({ captureIds: [captureId] }).map((c) => c.captureId)).toEqual([captureId])
      expect(await stopped({ undrawnAccepted: agreed() })).toHaveLength(1)
    })

    it('leaves the annotations out once agreed, still draws the Redactions, and says so', async () => {
      store([RECT, BAD_RECT, REDACTION])
      held.ownPin(captureId, 'The note', 48, 60)
      const { zip, verified } = await held.exportZip({ undrawnAccepted: agreed() })
      const html = zip.get('report.html')!.toString('utf-8')
      expect(await shownIn(reportImages(html)[0])).toEqual(['redactions'])
      const text = textOf(html)
      expect(text).toContain('0 annotations and 1 Redaction were drawn for this report.')
      expect(text).toContain(
        'The annotations on this Capture could not be drawn, so they are left out. This version ' +
          'of Birdbrain cannot read the &quot;y&quot; of an annotation of kind &quot;rect&quot;.'
      )
      expect(text).not.toContain('The note')
      expect(verified.pass).toBe(true)
    })

    it.each([
      ['a Redaction', BAD_REDACTION],
      ['a kind that could be one', UNKNOWN]
    ])('leaves the image out when %s cannot be drawn, and says why', async (_, shape) => {
      store([RECT, shape])
      const { zip, verified } = await held.exportZip({ undrawnAccepted: agreed(true) })
      const html = zip.get('report.html')!.toString('utf-8')
      expect(reportImages(html)).toEqual([])
      expect(html).not.toContain(held.screenshot.toString('base64').slice(0, 60))
      expect(textOf(html)).toContain(
        'The image is left out, because a Redaction on it could not be drawn and the image would ' +
          'show what the Redaction hides. This version of Birdbrain cannot'
      )
      // The original stays in the package, as it does under any Redaction.
      expect(zip.get(`screenshots/${held.screenshotHash}.png`)).toEqual(held.screenshot)
      expect(verified.pass).toBe(true)

      const copy = (
        await held.exportZip({ exportClass: 'working-copy', undrawnAccepted: agreed(true) })
      ).zip
      expect([...copy.keys()].filter((name) => name.startsWith('screenshots/'))).toEqual([])
      const marker = JSON.parse(copy.get('WORKING-COPY.json')!.toString('utf-8'))
      expect(marker.contents.screenshotCount).toBe(0)
      expect(marker.captures[0].screenshotPath).toBeNull()
      expect(marker.captures[0].annotationsLeftOut).toEqual([
        expect.stringContaining('The image is left out')
      ])
    })

    it('says nothing of it in the marker of a Working Copy that leaves nothing out', async () => {
      held.save(captureId, [RECT])
      const { zip } = await held.exportZip({ exportClass: 'working-copy' })
      const marker = JSON.parse(zip.get('WORKING-COPY.json')!.toString('utf-8'))
      expect(marker.captures[0]).not.toHaveProperty('annotationsLeftOut')
    })

    it('asks again when the Operator agreed before a Redaction was among them', async () => {
      store([BAD_REDACTION])
      const unaware = { undrawnAccepted: agreed(false) }
      expect(findings(unaware)).toEqual([expect.objectContaining({ redaction: true })])
      expect(await stopped(unaware)).toEqual([expect.objectContaining({ redaction: true })])
      expect(findings({ undrawnAccepted: agreed(true) })).toEqual([])
    })

    // The stored annotations say nothing of it, so only the drawing finds it out.
    it('asks again when the Redaction turns out not to be drawable either', async () => {
      store([BAD_RECT, REDACTION])
      burn.fail = ['redact']
      expect(await stopped({ undrawnAccepted: agreed(false) })).toEqual([
        expect.objectContaining({ redaction: true })
      ])
    })

    it('does not stop on a group that is switched off', async () => {
      store([BAD_RECT, REDACTION])
      expect(findings({ withoutAnnotations: ['boxes'] })).toEqual([])
      const html = await held.exportHtml({ withoutAnnotations: ['boxes'] })
      expect(await shownIn(reportImages(html)[0])).toEqual(['redactions'])
      expect(textOf(html)).not.toContain('left out')
    })

    it('keeps the image when Redactions are switched off, whatever cannot be drawn', async () => {
      store([BAD_REDACTION])
      expect(findings({ withoutAnnotations: ['redactions'] })).toEqual([])
      store([UNKNOWN, RECT])
      const withoutAnnotations: AnnotationGroup[] = ['redactions']
      expect(findings({ withoutAnnotations })).toEqual([
        expect.objectContaining({ redaction: false, reason: UNKNOWN_REASON })
      ])
      const html = await held.exportHtml({ withoutAnnotations, undrawnAccepted: agreed() })
      expect(reportImages(html)[0]).toEqual(held.screenshot)
    })

    it('asks nothing while the report shows no screenshot or no annotation', () => {
      store([UNKNOWN])
      const include = {
        captures: true,
        screenshots: true,
        auditTrail: true,
        notes: true,
        annotations: 'burned'
      } as const
      expect(findings({ include: { ...include, screenshots: false } })).toEqual([])
      expect(findings({ include: { ...include, annotations: 'none' } })).toEqual([])
      expect(findings({ withoutAnnotations: ALL })).toEqual([])
      expect(findings({ include })).toHaveLength(1)
    })

    it('asks about an unverified author’s Redaction, and about nothing else of theirs', async () => {
      held.share({ id: MEMBER, name: 'J. Lind' })
      held.receive(captureId, 'Z-stranger', [BAD_RECT])
      expect(findings()).toEqual([])
      getDb().prepare('DELETE FROM annotations').run()
      held.receive(captureId, 'Z-stranger', [REDACTION])
      expect(findings()).toEqual([
        expect.objectContaining({
          redaction: true,
          reason: 'The signature of a Redaction by Unknown member does not verify.'
        })
      ])
      expect(findings({ withoutAnnotations: ['redactions'] })).toEqual([])
      const html = await held.exportHtml({ undrawnAccepted: agreed(true) })
      expect(reportImages(html)).toEqual([])
      expect(textOf(html)).toContain('did not verify, so they are left out.')
    })

    it('asks nothing about a Capture whose screenshot is gone, which has no image to draw on', () => {
      store([BAD_RECT])
      const stored = files()
        .map(String)
        .filter((path) => path.endsWith('.png'))
      expect(stored).toHaveLength(1)
      rmSync(join(held.tempDir, stored[0]))
      expect(findings()).toEqual([])
    })

    it('asks when drawing itself fails, and prints the Redactions alone once agreed', async () => {
      held.save(captureId, [RECT, REDACTION])
      burn.fail = ['rect']
      expect(findings()).toEqual([])
      expect(await stopped()).toEqual([
        expect.objectContaining({
          redaction: false,
          reason: 'Birdbrain could not draw on the screenshot file.'
        })
      ])
      const html = await held.exportHtml({ undrawnAccepted: agreed() })
      expect(await shownIn(reportImages(html)[0])).toEqual(['redactions'])
      // The drawing engine's own message names nothing a reader of the report knows.
      expect(html).not.toContain('The picture failed.')

      burn.fail = ['redact']
      expect(await stopped()).toEqual([expect.objectContaining({ redaction: true })])
      expect(reportImages(await held.exportHtml({ undrawnAccepted: agreed(true) }))).toEqual([])
    })
  })

  // The thumbnail is made from the screenshot as captured.
  describe('the thumbnail in a Working Copy', () => {
    const thumbnails = async (options: Partial<ExportOptions> = {}) => {
      const { zip } = await held.exportZip({ exportClass: 'working-copy', ...options })
      return [...zip.keys()].filter((name) => name.endsWith('_thumb.jpg'))
    }
    const include = {
      captures: false,
      screenshots: false,
      auditTrail: true,
      notes: false,
      annotations: 'burned'
    } as const

    beforeEach(() => held.addThumbnails())

    it('stays beside a screenshot that no Redaction changes', async () => {
      held.save(captureId, [RECT])
      expect(await thumbnails()).toEqual([`pages/${captureId}_thumb.jpg`])
      held.save(captureId, [RECT, REDACTION])
      expect(await thumbnails({ withoutAnnotations: ['redactions'] })).toHaveLength(1)
    })

    it('is left out where a Redaction is printed, with or without the screenshot', async () => {
      const clean = await held.addCapture('Clean page')
      await held.addThumbnails()
      held.save(captureId, [REDACTION])
      expect(await thumbnails()).toEqual([`pages/${clean}_thumb.jpg`])
      expect(await thumbnails({ include })).toEqual([`pages/${clean}_thumb.jpg`])
      // An Evidence Package keeps every original.
      const { zip, verified } = await held.exportZip()
      expect([...zip.keys()].filter((name) => name.endsWith('_thumb.jpg'))).toHaveLength(2)
      expect(verified.pass).toBe(true)
    })

    it('is left out with an image that could not have its Redaction drawn', async () => {
      store([BAD_REDACTION])
      expect(await thumbnails({ undrawnAccepted: agreed(true) })).toEqual([])
    })
  })

  describe('as the dialog counts them', () => {
    it('counts each group over the Captures asked for, every member’s included', async () => {
      const second = await held.addCapture('Second page')
      await held.addCapture('Clean page')
      held.share({ id: MEMBER, name: 'J. Lind' })
      held.save(captureId, [...SHAPES, held.ownPin(captureId, 'The note', 48, 60)])
      held.receive(second, MEMBER, [RECT, REDACTION, { ...REDACTION, id: 's' }], { 1: 'Theirs' })
      const whole = getExportPreflight(held.caseId)
      expect(whole.captureCount).toBe(3)
      expect(whole.annotations).toEqual({
        captureCount: 2,
        groups: { boxes: 3, highlights: 1, labels: 1, strokes: 1, pins: 2, redactions: 3 },
        redactedCaptureCount: 2,
        unverifiedAuthors: []
      })
      expect(getExportPreflight(held.caseId, [second]).annotations).toEqual({
        captureCount: 1,
        groups: { boxes: 1, highlights: 0, labels: 0, strokes: 0, pins: 1, redactions: 2 },
        redactedCaptureCount: 1,
        unverifiedAuthors: []
      })
    })

    it('names an author it leaves out, and counts only their Redactions', () => {
      held.share({ id: MEMBER, name: 'J. Lind' })
      held.receive(captureId, 'Z-stranger', [RECT, REDACTION])
      expect(getExportPreflight(held.caseId).annotations).toMatchObject({
        captureCount: 1,
        groups: { boxes: 0, redactions: 1 },
        redactedCaptureCount: 1,
        unverifiedAuthors: ['Unknown member']
      })
    })

    it('counts a Redaction the export is about to ask about', () => {
      store([BAD_REDACTION])
      expect(getExportPreflight(held.caseId).annotations).toMatchObject({
        captureCount: 1,
        groups: { redactions: 1 }
      })
    })

    it('counts nothing a deleted layer held', () => {
      held.save(captureId, [RECT])
      getDb().prepare("UPDATE annotations SET deleted_at = '2026-12-18T00:00:00.000Z'").run()
      expect(getExportPreflight(held.caseId).annotations.captureCount).toBe(0)
    })
  })
})
