import { describe, expect, it } from 'vitest'
import { versionsDiffer } from '@renderer/lib/extensionVersion'

// #631: any difference counts, in either direction, and so does an extension that reported none.
describe('versionsDiffer', () => {
  it.each([
    ['an older extension', '1.0.1-beta.19', '1.0.1-beta.20', true],
    ['a newer extension', '1.0.2', '1.0.1', true],
    ['an extension that reported no version', null, '1.0.1', true],
    ['the bundled version', '1.0.1-beta.20', '1.0.1-beta.20', false]
  ])('%s', (_, version, appVersion, differs) => {
    expect(versionsDiffer({ version, appVersion })).toBe(differs)
  })

  it('is no warning while no extension is connected', () => {
    expect(versionsDiffer(null)).toBe(false)
  })
})
