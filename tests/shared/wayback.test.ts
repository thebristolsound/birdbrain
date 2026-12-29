import { describe, expect, it } from 'vitest'
import { isSameArchivedAddress, isSnapshotOfUrl, parseSnapshotUrl } from '@shared/wayback'

describe('isSameArchivedAddress', () => {
  it.each([
    ['http and https', 'http://example.com/a', 'https://example.com/a'],
    ['host case', 'https://EXAMPLE.com/a', 'https://example.com/a'],
    ['a default http port', 'http://example.com:80/a', 'https://example.com/a'],
    ['a default https port', 'https://example.com:443/a', 'http://example.com/a'],
    ['a fragment', 'https://example.com/a#x', 'https://example.com/a'],
    ['an empty fragment', 'https://example.com/a#', 'https://example.com/a'],
    ['a trailing slash', 'https://example.com/a/', 'https://example.com/a'],
    ['the root slash', 'https://example.com', 'https://example.com/'],
    ['a path slash before a query', 'https://example.com/a/?x=1', 'https://example.com/a?x=1'],
    ['nothing', 'https://example.com:8443/A?b=1&a=2', 'https://example.com:8443/A?b=1&a=2']
  ])('matches addresses that differ by %s', (_, a, b) => {
    expect(isSameArchivedAddress(a, b)).toBe(true)
    expect(isSameArchivedAddress(b, a)).toBe(true)
  })

  it.each([
    ['a www. prefix', 'https://www.example.com/', 'https://example.com/'],
    ['a subdomain', 'https://sub.example.com/', 'https://example.com/'],
    ['the path', 'https://example.com/a', 'https://example.com/b'],
    ['path case', 'https://example.com/A', 'https://example.com/a'],
    ['a second trailing slash', 'https://example.com/a//', 'https://example.com/a'],
    ['a query value', 'https://example.com/?x=1', 'https://example.com/?x=2'],
    ['query order', 'https://example.com/?a=1&b=2', 'https://example.com/?b=2&a=1'],
    ['a missing query', 'https://example.com/?x=1', 'https://example.com/'],
    ['an empty query', 'https://example.com/a?', 'https://example.com/a'],
    ['a port', 'https://example.com:8443/a', 'https://example.com/a'],
    ['port 443 on http', 'http://example.com:443/a', 'https://example.com/a'],
    ['port 80 on https', 'https://example.com:80/a', 'http://example.com/a'],
    ['a slash inside the query', 'https://example.com/a?u=b/', 'https://example.com/a?u=b'],
    ['credentials', 'http://user:pass@example.com/', 'http://example.com/'],
    ['the user name', 'http://one@example.com/', 'http://two@example.com/'],
    ['the password alone', 'http://u:one@example.com/', 'http://u:two@example.com/']
  ])('does not match addresses that differ by %s', (_, a, b) => {
    expect(isSameArchivedAddress(a, b)).toBe(false)
    expect(isSameArchivedAddress(b, a)).toBe(false)
  })

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['not a URL', 'not a url'],
    ['without a scheme', 'example.com/a'],
    ['without a scheme but with a port', 'example.com:80/a'],
    ['without a host', 'https://']
  ])('never matches an address that is %s, even against itself', (_, address) => {
    expect(isSameArchivedAddress(address, address)).toBe(false)
    expect(isSameArchivedAddress(address, 'https://example.com/a')).toBe(false)
    expect(isSameArchivedAddress('https://example.com/a', address)).toBe(false)
  })

  // Both addresses go through the URL parser before they are compared. These rows state what
  // that does to the comparison: which spellings it makes equal, and which it leaves apart.
  describe('after standard URL parsing', () => {
    it.each([
      ['a dot segment', 'https://example.com/x/../a', 'https://example.com/a'],
      ['an escaped dot segment', 'https://example.com/x/%2e%2e/a', 'https://example.com/a'],
      ['an escape in the host', 'https://ex%61mple.com/a', 'https://example.com/a'],
      ['scheme case', 'HTTPS://example.com/a', 'https://example.com/a'],
      ['an empty port', 'https://example.com:/a', 'https://example.com/a']
    ])('matches addresses that differ by %s', (_, a, b) => {
      expect(isSameArchivedAddress(a, b)).toBe(true)
      expect(isSameArchivedAddress(b, a)).toBe(true)
    })

    it.each([
      ['an escaped letter in the path', 'https://example.com/%41', 'https://example.com/A'],
      ['the case of an escape', 'https://example.com/%c3%a9', 'https://example.com/%C3%A9'],
      ['a dot after the host', 'https://example.com./a', 'https://example.com/a'],
      ['nothing but are not http(s)', 'ftp://example.com/a', 'ftp://example.com/a']
    ])('does not match addresses that differ by %s', (_, a, b) => {
      expect(isSameArchivedAddress(a, b)).toBe(false)
      expect(isSameArchivedAddress(b, a)).toBe(false)
    })
  })
})

describe('parseSnapshotUrl', () => {
  it('takes the time and the archived address out of an archive.org link', () => {
    expect(
      parseSnapshotUrl('https://web.archive.org/web/20250101120000/https://example.com/a?b=/c#d')
    ).toEqual({ cdxTimestamp: '20250101120000', originalUrl: 'https://example.com/a?b=/c#d' })
  })

  it.each([
    ['empty', ''],
    ['without an address', 'https://web.archive.org/web/20250101120000/'],
    ['with a short time', 'https://web.archive.org/web/2025/https://example.com/a'],
    [
      'with a replay modifier',
      'https://web.archive.org/web/20250101120000id_/https://example.com/a'
    ],
    ['over http', 'http://web.archive.org/web/20250101120000/https://example.com/a'],
    ['on another host', 'https://web.archive.org.example/web/20250101120000/https://example.com/a'],
    ['after other text', ' https://web.archive.org/web/20250101120000/https://example.com/a']
  ])('refuses a link %s', (_, link) => {
    expect(parseSnapshotUrl(link)).toBeNull()
  })
})

describe('isSnapshotOfUrl', () => {
  const link = (address: string): string => `https://web.archive.org/web/20250101120000/${address}`
  const page = 'https://example.com/a'
  const other = 'https://www.example.com/a'

  it('needs both the recorded address and the address in the link to match', () => {
    const matches = (originalUrl: string, linked: string): boolean =>
      isSnapshotOfUrl({ originalUrl, snapshotUrl: link(linked) }, page)
    expect(matches('http://example.com:80/a/', 'http://EXAMPLE.com/a')).toBe(true)
    expect(matches(page, other)).toBe(false)
    expect(matches(other, page)).toBe(false)
    expect(matches(other, other)).toBe(false)
    expect(matches('', page)).toBe(false)
  })

  it('does not match when the link is not a snapshot link', () => {
    expect(isSnapshotOfUrl({ originalUrl: page, snapshotUrl: page }, page)).toBe(false)
    expect(isSnapshotOfUrl({ originalUrl: page, snapshotUrl: '' }, page)).toBe(false)
  })

  it('does not match when the capture address is missing or unreadable', () => {
    for (const address of ['', 'not a url']) {
      expect(isSnapshotOfUrl({ originalUrl: address, snapshotUrl: link(address) }, address)).toBe(
        false
      )
    }
  })
})
