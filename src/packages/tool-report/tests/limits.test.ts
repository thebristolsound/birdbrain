import { describe, expect, it } from 'vitest'
import { MAX_REPORT_BYTES, readToolReport } from '../index'
import type { Adapter } from '../index'
import {
  MAIGRET,
  SHERLOCK,
  SHERLOCK_HEADER,
  refused,
  sherlockRecord,
  sherlockRow,
  utf8
} from './helpers'

// A valid Sherlock report of exactly `size` bytes: the header, then one Claimed row whose
// last cell is padded with zeros to the end of the file.
function reportOfSize(size: number): Uint8Array {
  const head = utf8(`${SHERLOCK_HEADER}\r\n${sherlockRow('Alpha')}`)
  const bytes = new Uint8Array(size).fill(0x30)
  bytes.set(head)
  return bytes
}

describe('the byte limit', () => {
  it('is 33,554,432 bytes', () => {
    expect(MAX_REPORT_BYTES === 33_554_432).toBe(true)
  })

  it.each([33_554_431, 33_554_432])('reads a valid report of %i bytes', (size) => {
    const bytes = reportOfSize(size)
    expect(bytes.length).toBe(size)
    expect(readToolReport(bytes)).toEqual({
      ok: true,
      adapter: SHERLOCK,
      records: [sherlockRecord('Alpha', 2)]
    })
  })

  it('refuses a report of 33,554,433 bytes', () => {
    const bytes = reportOfSize(33_554_433)
    expect(bytes.length).toBe(33_554_433)
    expect(readToolReport(bytes)).toEqual(
      refused('size-limit', /33554433 bytes, over the 33554432/)
    )
  })

  it('refuses an oversize file before it asks an adapter', () => {
    let asked = 0
    const counting: Adapter = {
      description: { id: 'probe', version: 1, tool: 'Probe', identifierKind: 'handle' },
      read: () => {
        asked += 1
        return []
      }
    }
    expect(readToolReport(new Uint8Array(33_554_433), [counting])).toEqual(
      refused('size-limit', /over the 33554432/)
    )
    expect(asked).toBe(0)
  })
})

const maigretLine = (n: number): string =>
  `{"sitename":"Site${n}","username":"fixture_handle_01","url_user":"https://s${n}.example/u","status":{"status":"Claimed"},"is_similar":false}`

const maigretReport = (count: number): Uint8Array =>
  utf8(Array.from({ length: count }, (_, index) => maigretLine(index + 1)).join('\n') + '\n')

// `claimed` Claimed rows, each followed by an Available row while `available` lasts.
function sherlockReport(claimed: number, available: number): Uint8Array {
  const rows: string[] = []
  for (let n = 1; n <= Math.max(claimed, available); n += 1) {
    if (n <= claimed) rows.push(sherlockRow(`C${n}`))
    if (n <= available) rows.push(sherlockRow(`A${n}`, { exists: 'Available' }))
  }
  return utf8([SHERLOCK_HEADER, ...rows].join('\r\n') + '\r\n')
}

const TOO_MANY = /more than 25000 records/

describe('the record limit', () => {
  it.each([24_999, 25_000])('reads a Maigret report of %i records', (count) => {
    const bytes = maigretReport(count)
    expect(bytes.length).toBeLessThan(33_554_432)
    const report = readToolReport(bytes)
    if (!report.ok) throw new Error(report.refusal.message)
    expect(report.adapter).toEqual(MAIGRET)
    expect(report.records.length).toBe(count)
    expect(report.records[count - 1]).toEqual({
      site: `Site${count}`,
      address: `https://s${count}.example/u`,
      identifier: 'fixture_handle_01',
      similar: false,
      line: count
    })
  })

  it('refuses a Maigret report of 25,001 records', () => {
    const bytes = maigretReport(25_001)
    expect(bytes.length).toBeLessThan(33_554_432)
    expect(readToolReport(bytes)).toEqual(refused('record-limit', TOO_MANY))
  })

  it.each([24_999, 25_000])('reads a Sherlock report of %i Claimed rows', (count) => {
    const report = readToolReport(sherlockReport(count, 0))
    if (!report.ok) throw new Error(report.refusal.message)
    expect(report.records.length).toBe(count)
    expect(report.records[count - 1]).toEqual(sherlockRecord(`C${count}`, count + 1))
  })

  it('refuses a Sherlock report of 25,001 Claimed rows', () => {
    expect(readToolReport(sherlockReport(25_001, 0))).toEqual(refused('record-limit', TOO_MANY))
  })

  it('counts kept records, not rows', () => {
    const bytes = sherlockReport(25_000, 25_000)
    expect(bytes.length).toBeLessThan(33_554_432)
    const report = readToolReport(bytes)
    if (!report.ok) throw new Error(report.refusal.message)
    expect(report.records.length).toBe(25_000)
    // The Claimed and Available rows alternate, so the last kept row is on line 50,000.
    expect(report.records[24_999]).toEqual(sherlockRecord('C25000', 50_000))
  })

  it('refuses one more Claimed row', () => {
    const bytes = sherlockReport(25_001, 25_000)
    expect(bytes.length).toBeLessThan(33_554_432)
    expect(readToolReport(bytes)).toEqual(refused('record-limit', TOO_MANY))
  })

  it('reads one more Available row as the same 25,000 records', () => {
    const bytes = sherlockReport(25_000, 25_001)
    expect(bytes.length).toBeLessThan(33_554_432)
    const report = readToolReport(bytes)
    if (!report.ok) throw new Error(report.refusal.message)
    expect(report.records.length).toBe(25_000)
  })

  it('holds a supplied adapter to the same limit', () => {
    const many = (count: number): Adapter => ({
      description: { id: 'probe', version: 1, tool: 'Probe', identifierKind: 'handle' },
      read: () =>
        Array.from({ length: count }, (_, index) => ({
          site: 'Probe',
          address: null,
          identifier: null,
          similar: null,
          line: index + 1
        }))
    })
    expect(readToolReport(utf8('x'), [many(25_000)])).toMatchObject({ ok: true })
    expect(readToolReport(utf8('x'), [many(25_001)])).toEqual(refused('record-limit', TOO_MANY))
  })
})
