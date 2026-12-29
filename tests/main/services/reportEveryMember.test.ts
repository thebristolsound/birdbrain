import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { AnnotationShape } from '@shared/types'
import { listCaptures } from '@main/services/db/captureRepo'
import { getCaptureAnnotations } from '@main/services/annotations'
import { getExportPreflight } from '@main/services/export'
import { getInstallationId } from '@main/services/installationId'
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

  // #2375: with four members besides the Owner, the Owner's pins had the first member's color.
  it('gives the Owner’s pins a color of their own in a report from a member’s copy', async () => {
    const owner = 'A-owner'
    held.roster([
      { id: owner, name: 'O. Reyes' },
      { id: MEMBER, name: 'J. Lind' },
      { id: getInstallationId(), name: 'Test Operator' },
      { id: THIRD, name: 'R. Okafor' },
      { id: 'D-member', name: 'S. Ito' }
    ])
    held.receive(captureId, owner, [held.memberPin(captureId, owner, 1, 50, 60)], { 1: 'Owned' })
    held.receive(captureId, MEMBER, [held.memberPin(captureId, MEMBER, 1, 80, 60)], { 1: 'Theirs' })
    held.save(captureId, [held.ownPin(captureId, 'Mine', 20, 60)])
    const html = await held.exportHtml()
    expect(legendRows(html)).toEqual([
      ['1', ACCENT, 'Test Operator', 'Mine'],
      ['1', AMBER, 'O. Reyes', 'Owned'],
      ['1', BLUE, 'J. Lind', 'Theirs']
    ])
    const at = await pixelsOf(reportImages(html)[0])
    expect([at(20, 50), at(50, 50), at(80, 50)]).toEqual([rgb(ACCENT), rgb(AMBER), rgb(BLUE)])
    // The hues the screen draws the same pins in.
    const { others } = getCaptureAnnotations(captureId, getStorageRoot())
    expect(others?.map((o) => [o.authorName, o.authorHue])).toEqual([
      ['O. Reyes', 2],
      ['J. Lind', 1]
    ])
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

  describe('when an earlier version copied a member’s annotations into this installation’s layer', () => {
    const pin = () => held.memberPin(captureId, MEMBER, 1, 30, 60)
    const boxOf = () => box('m', 10, 10, 20, '#22c55e')
    const redactionOf = () => redaction('r', 60, 60, 20)
    const added = box('o', 70, 10, 20, '#ef4444')

    beforeEach(() => held.share({ id: MEMBER, name: 'J. Lind' }, { id: THIRD, name: 'R. Okafor' }))

    it('counts and draws each once, and names the member for it', async () => {
      held.receive(captureId, MEMBER, [boxOf(), redactionOf(), pin()], { 1: 'Theirs' })
      held.save(captureId, [boxOf(), redactionOf(), pin(), added])
      const html = await held.exportHtml()
      const text = textOf(html)
      expect(text).toContain(`${NOTE} 3 annotations and 1 Redaction were drawn for this report.`)
      expect(text).toContain('Also drawn: Test Operator, 1 rectangle; J. Lind, 1 rectangle.')
      expect(legendRows(html)).toEqual([['1', BLUE, 'J. Lind', 'Theirs']])
      const at = await pixelsOf(reportImages(html)[0])
      expect([at(10, 20), at(70, 20), at(70, 70), at(30, 50)]).toEqual([
        GREEN,
        RED,
        BLACK,
        rgb(BLUE)
      ])
      const { groups } = getExportPreflight(held.caseId).annotations
      expect([groups.boxes, groups.redactions, groups.pins]).toEqual([2, 1, 1])
    })

    it('lists a copied pin in a third member’s layer under its holder alone', async () => {
      held.receive(captureId, MEMBER, [pin()], { 1: 'Theirs' })
      held.receive(captureId, THIRD, [pin()])
      const html = await held.exportHtml()
      expect(legendRows(html)).toEqual([['1', BLUE, 'J. Lind', 'Theirs']])
      expect(textOf(html)).toContain(`${NOTE} 1 annotation and 0 Redactions`)
    })

    it('names the member for a copied pin they have since deleted', async () => {
      held.receive(captureId, MEMBER, [], { 1: 'Theirs' })
      held.deletePin(captureId, MEMBER, 1)
      held.save(captureId, [pin()])
      expect(legendRows(await held.exportHtml())).toEqual([['1', BLUE, 'J. Lind', '(no note)']])
    })

    it('names nobody for a copied pin whose record has not arrived', async () => {
      held.receive(captureId, MEMBER, [])
      held.save(captureId, [pin(), added])
      expect(legendRows(await held.exportHtml())).toEqual([
        ['1', ACCENT, 'Not recorded (copied)', '(no note)']
      ])
    })

    it('names nobody for a copied pin whose holder’s signature does not verify', async () => {
      held.receive(captureId, 'Z-stranger', [held.memberPin(captureId, 'Z-stranger', 1, 30, 60)], {
        1: 'Not theirs'
      })
      held.save(captureId, [held.memberPin(captureId, 'Z-stranger', 1, 30, 60)])
      const html = await held.exportHtml()
      expect(legendRows(html).map(([number, , ...said]) => [number, ...said])).toEqual([
        ['1', 'Not recorded (copied)', '(no note)']
      ])
      expect(html).not.toContain('Not theirs')
    })

    it('names nobody for a changed copy', async () => {
      held.receive(captureId, MEMBER, [boxOf(), pin()], { 1: 'Theirs' })
      held.save(captureId, [box('m', 60, 10, 20, '#22c55e'), pin()])
      expect(textOf(await held.exportHtml())).toContain(
        'Also drawn: Not recorded (copied), 1 rectangle; J. Lind, 1 rectangle.'
      )
    })

    it('names nobody where the records do not show who copied whom', async () => {
      held.receive(captureId, MEMBER, [boxOf()])
      held.save(captureId, [boxOf()])
      const text = textOf(await held.exportHtml())
      expect(text).toContain(`${NOTE} 1 annotation and 0 Redactions`)
      expect(text).toContain('Drawn: Not recorded (copied), 1 rectangle.')
    })

    it('draws a Redaction and its changed copy, which hides something else', async () => {
      held.receive(captureId, MEMBER, [redactionOf(), pin()], { 1: 'Theirs' })
      held.save(captureId, [{ ...redactionOf(), x: 10 } as AnnotationShape, pin()])
      const html = await held.exportHtml()
      const at = await pixelsOf(reportImages(html)[0])
      expect([at(20, 70), at(70, 70)]).toEqual([BLACK, BLACK])
      expect(textOf(html)).toContain(`${NOTE} 1 annotation and 2 Redactions`)
    })

    it('names nobody for what is stored before a copy, which the member can have deleted', async () => {
      held.receive(captureId, MEMBER, [pin()], { 1: 'Theirs' })
      held.save(captureId, [boxOf(), pin(), added])
      expect(textOf(await held.exportHtml())).toContain(
        'Also drawn: Not recorded (copied), 1 rectangle; Test Operator, 1 rectangle.'
      )
    })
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

  // The Operator is named on the strength of the Capture's signed entry, never without it.
  it.each([
    [
      'does not verify',
      (text: string) => text.replace('https://example.com/', 'https://example.org/')
    ],
    ['is missing', () => '']
  ])('names nobody when the chain that records the Capture %s', async (_, change) => {
    held.save(captureId, [held.ownPin(captureId, 'Mine', 20, 60)])
    const path = join(getStorageRoot(), held.caseId, 'manifest.jsonl')
    const before = readFileSync(path, 'utf-8')
    expect(legendRows(await held.exportHtml())[0][2]).toBe('Test Operator')
    expect(change(before)).not.toBe(before)
    writeFileSync(path, change(before))
    expect(legendRows(await held.exportHtml())[0][2]).toBe('Not recorded (imported)')
  })

  it('gives a copied pin with no record no note of an own pin that has its number', async () => {
    held.ownPin(captureId, 'My undrawn note', 20, 60)
    held.save(captureId, [held.memberPin(captureId, MEMBER, 1, 40, 60)])
    expect(
      legendRows(await held.exportHtml()).map(([number, , author, note]) => [number, author, note])
    ).toEqual([
      ['1', 'Test Operator', 'My undrawn note'],
      ['1', 'Not recorded (copied)', '(no note)']
    ])
  })

  describe('of a Case that came in a Case Archive', () => {
    const pinned = () => {
      held.save(captureId, [
        held.ownPin(captureId, 'Mine', 20, 60),
        box('o', 40, 10, 20, '#ef4444')
      ])
    }

    // The archive's header names its exporter and is not signed, and no chain covers its rows.
    it('names nobody when the archive says this installation exported it', async () => {
      pinned()
      await held.arrive({ elsewhere: false })
      const html = await held.exportHtml()
      expect(legendRows(html)).toEqual([['1', ACCENT, 'Not recorded (imported)', 'Mine']])
      expect(textOf(html)).toContain('Also drawn: Not recorded (imported), 1 rectangle.')
    })

    it('does not print what another installation made under this Operator’s name', async () => {
      pinned()
      await held.arrive({ elsewhere: true })
      const html = await held.exportHtml()
      expect(legendRows(html)).toEqual([['1', ACCENT, 'Not recorded (imported)', 'Mine']])
      expect(textOf(html)).toContain('Also drawn: Not recorded (imported), 1 rectangle.')
    })

    // Where nothing holds the Captures' ids they stay, so the entries from before the import name
    // them, and only their place in the chain tells that they arrived.
    it.each([
      ['another installation', true],
      ['this installation', false]
    ])('names nobody when %s exported it and the Captures keep their ids', async (_, elsewhere) => {
      pinned()
      await held.arrive({ elsewhere, alone: true })
      expect(listCaptures(held.caseId).map(({ id }) => id)).toContain(captureId)
      const html = await held.exportHtml()
      expect(legendRows(html)).toEqual([['1', ACCENT, 'Not recorded (imported)', 'Mine']])
      expect(textOf(html)).toContain('Also drawn: Not recorded (imported), 1 rectangle.')
    })

    it('names nobody on a Capture made between two imports that kept its id', async () => {
      await held.arrive({ elsewhere: true, alone: true })
      const between = await held.addCapture('Between')
      held.save(between, [held.ownPin(between, 'Mine', 20, 60)])
      expect(legendRows(await held.exportHtml())[0][2]).toBe('Test Operator')
      await held.arrive({ elsewhere: false, alone: true })
      expect(legendRows(await held.exportHtml())[0][2]).toBe('Not recorded (imported)')
    })

    // v1.0.1-beta.27 gave a record a new id on import and left the old one in the layer (#2578).
    it('lists and counts each pin once when an earlier import renamed only its record', async () => {
      held.save(captureId, [
        held.ownPin(captureId, 'First', 20, 60),
        held.ownPin(captureId, 'Second', 60, 60)
      ])
      await held.arrive({ elsewhere: true })
      held.renameDrawnPins(listCaptures(held.caseId)[0].id)
      expect(
        legendRows(await held.exportHtml()).map(([number, , , note]) => [number, note])
      ).toEqual([
        ['1', 'First'],
        ['2', 'Second']
      ])
      expect(getExportPreflight(held.caseId).annotations.groups.pins).toBe(2)
    })

    // An imported layer holds no author, and nothing stored tells what was added to it since.
    it('names nobody for an imported Capture, even once this Operator edits it', async () => {
      pinned()
      await held.arrive({ elsewhere: true })
      const [{ id }] = listCaptures(held.caseId)
      held.save(id, [
        box('o', 40, 10, 20, '#ef4444'),
        held.ownPin(id, 'Added here', 60, 60),
        box('p', 10, 10, 20, '#ef4444')
      ])
      const edited = await held.exportHtml()
      expect(legendRows(edited).map(([, , author]) => author)).toEqual([
        'Not recorded (imported)',
        'Not recorded (imported)'
      ])
      expect(textOf(edited)).toContain('Also drawn: Not recorded (imported), 2 rectangles.')

      held.share({ id: MEMBER, name: 'J. Lind' })
      held.receive(id, MEMBER, [box('m', 60, 10, 20, '#22c55e')])
      const shared = textOf(await held.exportHtml())
      expect(shared).toContain(
        'Also drawn: Not recorded (imported), 2 rectangles; J. Lind, 1 rectangle.'
      )
      expect(shared).not.toContain('Test Operator, ')
    })

    it('names nobody after a second archive, exported and imported here', async () => {
      pinned()
      await held.arrive({ elsewhere: true })
      await held.addCapture('Made here')
      await held.arrive({ elsewhere: false })
      const html = await held.exportHtml()
      expect(legendRows(html)).toEqual([['1', ACCENT, 'Not recorded (imported)', 'Mine']])
    })

    it('names this Operator on a Capture made in the Case since', async () => {
      pinned()
      await held.arrive({ elsewhere: true })
      const since = await held.addCapture('Made here')
      held.share({ id: MEMBER, name: 'J. Lind' })
      held.save(since, [box('p', 40, 10, 20, '#ef4444'), held.ownPin(since, 'Here', 60, 60)])
      held.receive(since, MEMBER, [box('m', 10, 10, 20, '#22c55e')])
      const html = await held.exportHtml()
      expect(legendRows(html).map(([, , author, note]) => [author, note])).toEqual([
        ['Not recorded (imported)', 'Mine'],
        ['Test Operator', 'Here']
      ])
      expect(textOf(html)).toContain(
        'Also drawn: Test Operator, 1 rectangle; J. Lind, 1 rectangle.'
      )
    })

    // The colleague's rows have no author in the archive they exported, and read as this
    // installation's, which hid the Operator's own.
    describe('that a colleague exported, with this Operator’s annotations beside theirs', () => {
      const OPERATOR = 'A-operator'

      beforeEach(async () => {
        held.share({ id: OPERATOR, name: 'Test Operator' })
        held.receive(
          captureId,
          OPERATOR,
          [redaction('mine', 60, 60, 20), held.memberPin(captureId, OPERATOR, 1, 30, 60)],
          { 1: 'My note' }
        )
        held.save(captureId, [
          box('b', 10, 10, 20, '#22c55e'),
          held.ownPin(captureId, 'A colleague’s', 80, 40)
        ])
        await held.arrive({ elsewhere: true, as: OPERATOR })
      })

      it('applies the Operator’s Redaction to the printed image', async () => {
        const html = await held.exportHtml()
        const at = await pixelsOf(reportImages(html)[0])
        expect([at(70, 70), at(10, 20)]).toEqual([BLACK, GREEN])
        const text = textOf(html)
        expect(text).toContain(`${NOTE} 3 annotations and 1 Redaction were drawn for this report.`)
        expect(text).toContain('Also drawn: Not recorded (imported), 1 rectangle.')
        expect(legendRows(html).map(([number, , ...said]) => [number, ...said])).toEqual([
          ['1', 'Not recorded (imported)', 'A colleague’s'],
          ['1', 'Not recorded (imported)', 'My note']
        ])
      })

      it('tells the two pins numbered 1 apart by color', async () => {
        const colors = legendRows(await held.exportHtml()).map(([, color]) => color)
        expect(new Set(colors).size).toBe(2)
      })

      it('applies it to the copied screenshot of a Working Copy, and leaves the thumbnail out', async () => {
        await held.addThumbnails()
        const { zip } = await held.exportZip({ exportClass: 'working-copy' })
        const copied = [...zip].filter(([name]) => /^screenshots\/.*\.png$/.test(name))
        expect(copied).toHaveLength(1)
        expect((await pixelsOf(copied[0][1]))(70, 70)).toEqual(BLACK)
        expect([...zip.keys()].filter((name) => name.endsWith('_thumb.jpg'))).toEqual([])
      })

      it('stacks the two layers as the editor does, the colleague’s on top', async () => {
        const [{ id }] = listCaptures(held.caseId)
        held.save(id, [box('b', 60, 10, 20, '#22c55e')])
        held.setShapes(id, OPERATOR, [box('mine', 60, 10, 20, '#ef4444')])
        const at = await pixelsOf(reportImages(await held.exportHtml())[0])
        expect(at(60, 20)).toEqual(GREEN)
      })

      // A release before #2546 copied the Operator's pin into the colleague's layer.
      it('draws a pin the colleague’s layer copied in the Operator’s color, once', async () => {
        const [{ id }] = listCaptures(held.caseId)
        const [color] = legendRows(await held.exportHtml())
          .filter(([, , , note]) => note === 'My note')
          .map(([, marker]) => marker)
        const [theirs] = getCaptureAnnotations(id, getStorageRoot()).others!
        held.save(
          id,
          theirs.layer!.shapes.filter((shape) => shape.kind === 'pin')
        )
        const rows = legendRows(await held.exportHtml()).filter(([, , , note]) => note)
        expect(rows.map(([, marker, , note]) => [marker, note])).toContainEqual([color, 'My note'])
        expect(rows.filter(([, , , note]) => note === 'My note')).toHaveLength(1)
      })

      it('counts it in the export dialog', () => {
        const { groups, redactedCaptureCount } = getExportPreflight(held.caseId).annotations
        expect([groups.redactions, groups.pins, groups.boxes, redactedCaptureCount]).toEqual([
          1, 2, 1, 1
        ])
      })

      it('still applies it once the Operator edits the colleague’s layer', async () => {
        const [{ id }] = listCaptures(held.caseId)
        held.save(id, [box('b', 10, 10, 20, '#22c55e'), box('p', 10, 60, 20, '#ef4444')])
        const at = await pixelsOf(reportImages(await held.exportHtml())[0])
        expect([at(70, 70), at(10, 70)]).toEqual([BLACK, RED])
      })

      it('stops rather than print the image when it cannot be read', async () => {
        const [{ id }] = listCaptures(held.caseId)
        held.corrupt(id, OPERATOR)
        await expect(held.exportHtml()).rejects.toThrow('cannot read the stored annotations')
      })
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
