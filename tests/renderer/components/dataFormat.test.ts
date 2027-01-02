import { describe, it, expect } from 'vitest'
import {
  formatBytes,
  formatExactUtc,
  formatStamp,
  formatUtc,
  overLimitText,
  shortHash
} from '@renderer/components/data/dataFormat'
import { HASH_A } from '../dataFixtures'

describe('dataFormat', () => {
  it('formats sizes and says nothing for an unrecorded size', () => {
    expect(formatBytes(null)).toBe('—')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(15 * 1024 * 1024)).toBe('15 MB')
  })

  it('renders a fixed UTC stamp, with its zone where no heading names it', () => {
    expect(formatStamp('2026-09-01T10:00:00.000Z')).toBe('2026-09-01 10:00')
    expect(formatUtc('2026-09-01T10:00:00.000Z')).toBe('2026-09-01 10:00 UTC')
    expect(formatExactUtc('2026-09-01T10:00:02.900Z')).toBe('2026-09-01 10:00:02 UTC')
    // Text that is no date is given no zone.
    expect(formatStamp('not a date')).toBe('not a date')
    expect(formatUtc('not a date')).toBe('not a date')
    expect(formatExactUtc('not a date')).toBe('not a date')
  })

  it('shortens a hash to 14 characters and an ellipsis, and leaves a short one whole', () => {
    expect(shortHash(HASH_A)).toBe('a1b2c3d4e5f607…')
    expect(shortHash(HASH_A.slice(0, 14))).toBe(HASH_A.slice(0, 14))
    expect(shortHash('')).toBe('')
  })

  it('gives a size over the limit in bytes when the two would read the same', () => {
    expect(overLimitText(300, 200, 'Files are read')).toBe(
      'The file is 300 B. Files are read up to 200 B.'
    )
    expect(overLimitText(104_857_601, 104_857_600, 'Files are read')).toBe(
      'The file is 104,857,601 bytes. Files are read up to 104,857,600 bytes.'
    )
  })
})
