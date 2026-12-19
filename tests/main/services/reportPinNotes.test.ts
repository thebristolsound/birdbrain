import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ExportOptions } from '@shared/types'
import { getDb } from '@main/services/db/core'
import { deletePin, upsertPin } from '@main/services/annotations'
import { createNote } from '@main/services/db/noteRepo'
import { annotatedCase, legendRows, textOf, type AnnotatedCase } from '../../helpers/annotatedCase'

// A pin's text is its Note's (#2540), or its own copy where no Note of its author's holds its id.
// The report's legend (#2549) and notes.md each print that text once, and from the same source.

const MEMBER = 'B-member'

describe('the note of each pin in an Evidence Package', () => {
  let held: AnnotatedCase
  let captureId: string

  beforeEach(async () => {
    held = await annotatedCase()
    captureId = await held.addCapture('First page')
    held.share({ id: MEMBER, name: 'J. Lind' })
    getDb()
      .prepare("UPDATE cases SET shared_at = '2026-12-01T00:00:00.000Z' WHERE id = ?")
      .run(held.caseId)
  })

  afterEach(() => held.close())

  async function exported(options: Partial<ExportOptions> = {}) {
    const { zip, verified } = await held.exportZip({
      include: {
        captures: true,
        screenshots: true,
        auditTrail: false,
        notes: true,
        annotations: 'burned'
      },
      ...options
    })
    expect(verified.pass).toBe(true)
    const report = zip.get('report.html')!.toString('utf-8')
    const notesMd = zip.get('notes.md')!.toString('utf-8')
    return {
      legend: legendRows(report).map(([number, , author, note]) => [number, author, note]),
      // How often each prints the text.
      times: (text: string) => [
        textOf(report).split(text).length - 1,
        notesMd.split(text).length - 1
      ],
      notesMd
    }
  }

  const memberPins = (...numbers: number[]) =>
    numbers.map((number) => held.memberPin(captureId, MEMBER, number, 20 * number, 60))

  it('is the Note’s text, for this Operator’s pin and for a member’s', async () => {
    held.save(captureId, [held.ownPin(captureId, 'Mine', 80, 60)])
    held.receive(captureId, MEMBER, memberPins(1), { 1: 'Stale copy' })
    held.receiveNote(captureId, MEMBER, 1, 'The Note')
    const { legend, times } = await exported()
    expect(legend).toEqual([
      ['1', 'Test Operator', 'Mine'],
      ['1', 'J. Lind', 'The Note']
    ])
    expect([times('Mine'), times('The Note'), times('Stale copy')]).toEqual([
      [1, 1],
      [1, 1],
      [0, 0]
    ])
  })

  it('is the pin’s own copy while the Note of a member’s pin has not arrived', async () => {
    held.receive(captureId, MEMBER, memberPins(1), { 1: 'Only the copy' })
    const { legend, times } = await exported()
    expect(legend).toEqual([['1', 'J. Lind', 'Only the copy']])
    expect(times('Only the copy')).toEqual([1, 1])
  })

  it('is the pin’s own copy when the Note under its id is another author’s', async () => {
    const pin = upsertPin({ captureId, body: 'My copy' })
    held.save(captureId, [
      { kind: 'pin', id: 's', pinId: pin.id, number: pin.number, x: 50, y: 60 }
    ])
    getDb()
      .prepare(
        `UPDATE notes SET body = 'Their note', author_installation_id = ?, row_signature = NULL
          WHERE id = ?`
      )
      .run(MEMBER, pin.id)
    const { legend, times } = await exported()
    expect(legend).toEqual([['1', 'Test Operator', 'My copy']])
    expect(times('My copy')).toEqual([1, 1])
    // It is an ordinary note here, which the report never prints.
    expect(times('Their note')).toEqual([0, 1])
  })

  it('is nothing once the Note was deleted, and the copy is not printed for it', async () => {
    held.receive(captureId, MEMBER, memberPins(1), { 1: 'Kept copy' })
    held.receiveNote(captureId, MEMBER, 1, '', '2026-12-17T11:00:00.000Z')
    const { legend, times } = await exported()
    expect(legend).toEqual([['1', 'J. Lind', '(no note)']])
    expect(times('Kept copy')).toEqual([0, 0])
  })

  // As the Notes screen lists them: a Note outlives its Capture, and a pin's own copy does not.
  it('is in notes.md alone when the pin’s Capture was deleted, with pins on or off', async () => {
    const gone = await held.addCapture('Gone page')
    held.save(gone, [held.ownPin(gone, 'Mine on the deleted page', 80, 60)])
    const theirs = [1, 2].map((number) => held.memberPin(gone, MEMBER, number, 20 * number, 60))
    held.receive(gone, MEMBER, theirs, { 1: 'Their copy there', 2: 'Another copy' })
    held.receiveNote(gone, MEMBER, 1, 'Their Note there')
    held.save(captureId, [held.ownPin(captureId, 'Still here', 80, 60)])
    expect(await held.deleteCapture(gone)).toBe(true)
    for (const withoutAnnotations of [[], ['pins' as const]]) {
      const { legend, times } = await exported({ withoutAnnotations })
      const shown = withoutAnnotations.length === 0
      expect(legend).toEqual(shown ? [['1', 'Test Operator', 'Still here']] : [])
      expect(times('Still here')).toEqual(shown ? [1, 1] : [0, 0])
      expect([times('Mine on the deleted page'), times('Their Note there')]).toEqual([
        [0, 1],
        [0, 1]
      ])
      expect([times('Their copy there'), times('Another copy')]).toEqual([
        [0, 0],
        [0, 0]
      ])
    }
  })

  // "One rule for a pin's note" in the storage design: off in the report means off in notes.md.
  it('leaves with its pin when Pins and notes is switched off, and notes.md says so', async () => {
    held.save(captureId, [held.ownPin(captureId, 'Mine', 80, 60)])
    held.receive(captureId, MEMBER, memberPins(1), { 1: 'Only the copy' })
    createNote({ caseId: held.caseId, captureId, title: 'Ordinary', body: 'An ordinary note' })
    const { legend, times, notesMd } = await exported({ withoutAnnotations: ['pins'] })
    expect(legend).toEqual([])
    expect([times('Mine'), times('Only the copy')]).toEqual([
      [0, 0],
      [0, 0]
    ])
    expect(notesMd).toContain('An ordinary note')
    expect(notesMd).toContain('Pin notes left out: 2 notes on pins are not included here')
  })

  it('is not printed under a member’s name when their Note does not verify', async () => {
    held.save(captureId, [held.ownPin(captureId, 'Mine', 80, 60)])
    held.receive(captureId, MEMBER, memberPins(1), { 1: 'Copy' })
    held.receiveNote(captureId, MEMBER, 1, 'Signed text')
    getDb().prepare("UPDATE notes SET body = 'Changed text' WHERE body = 'Signed text'").run()
    const { legend, times } = await exported()
    expect(legend).toEqual([['1', 'Test Operator', 'Mine']])
    expect(times('Changed text')[0]).toBe(0)
  })

  it('goes with a deleted pin', async () => {
    const pin = upsertPin({ captureId, body: 'Deleted with it' })
    held.save(captureId, [held.ownPin(captureId, 'Mine', 80, 60)])
    deletePin(pin.id)
    const { times } = await exported()
    expect(times('Deleted with it')).toEqual([0, 0])
  })
})
