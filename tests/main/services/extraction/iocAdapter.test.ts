import { createRequire } from 'module'
import { runInNewContext } from 'vm'
import { describe, it, expect } from 'vitest'
import * as esm from 'ioc-extractor'
import { extractIocs } from '@main/services/extraction/iocAdapter'

const MIXED_IOC_TEXT =
  'Contact admin@example.com from 8.8.8.8 or 2001:db8::1. ' +
  'Tracking UA-12345-6, pub-1234567890123456. ' +
  'CVE-2024-1234. ' +
  'Hash: ' +
  'a'.repeat(64) +
  '. ' +
  'BTC 1BoatSLRHtKNngkdXEeobR76b53LETtpyT.'

describe('iocAdapter', () => {
  describe('extractIocs', () => {
    it('returns empty array for empty input', () => {
      expect(extractIocs('')).toEqual([])
    })

    it('extracts IPv4 addresses', () => {
      const results = extractIocs('Server at 8.8.8.8')
      expect(
        results.some(
          (r) =>
            r.category === 'Infrastructure' &&
            r.subcategory === 'IPv4 Address' &&
            r.value === '8.8.8.8'
        )
      ).toBe(true)
    })

    it('extracts IPv6 addresses', () => {
      const results = extractIocs('Address: 2001:db8::1')
      expect(
        results.some(
          (r) =>
            r.category === 'Infrastructure' &&
            r.subcategory === 'IPv6 Address' &&
            r.value === '2001:db8::1'
        )
      ).toBe(true)
    })

    it('extracts email addresses', () => {
      const results = extractIocs('Contact admin@example.com')
      expect(
        results.some(
          (r) =>
            r.category === 'Infrastructure' &&
            r.subcategory === 'Email Address' &&
            r.value === 'admin@example.com'
        )
      ).toBe(true)
    })

    it('extracts SHA256 hashes', () => {
      const hash = 'a'.repeat(64)
      const results = extractIocs('Hash: ' + hash)
      expect(
        results.some(
          (r) =>
            r.category === 'Infrastructure' && r.subcategory === 'SHA256 Hash' && r.value === hash
        )
      ).toBe(true)
    })

    it('extracts CVEs', () => {
      const results = extractIocs('Affected by CVE-2024-1234')
      expect(
        results.some(
          (r) =>
            r.category === 'Vulnerability' && r.subcategory === 'CVE' && r.value === 'CVE-2024-1234'
        )
      ).toBe(true)
    })

    it('extracts Bitcoin addresses', () => {
      const results = extractIocs('BTC 1BoatSLRHtKNngkdXEeobR76b53LETtpyT')
      expect(
        results.some(
          (r) =>
            r.category === 'Cryptocurrency' &&
            r.subcategory === 'Bitcoin Address' &&
            r.value === '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'
        )
      ).toBe(true)
    })

    it('extracts Google Analytics tracking IDs', () => {
      const results = extractIocs('Tracking UA-12345-6')
      expect(
        results.some(
          (r) =>
            r.category === 'Tracking Code' &&
            r.subcategory === 'Google Analytics' &&
            r.value === 'UA-12345-6'
        )
      ).toBe(true)
    })

    it('extracts Google AdSense publisher IDs', () => {
      const results = extractIocs('Publisher pub-1234567890123456')
      expect(
        results.some(
          (r) =>
            r.category === 'Tracking Code' &&
            r.subcategory === 'Google AdSense' &&
            r.value === 'pub-1234567890123456'
        )
      ).toBe(true)
    })

    it('does not return urls entries', () => {
      const results = extractIocs('Visit https://example.com/page?q=1')
      expect(results.some((r) => r.subcategory === 'urls')).toBe(false)
    })

    it('does not return ssdeep entries', () => {
      // ssdeeps format: blocksize:hash1:hash2 — not mapped by the adapter
      const results = extractIocs('3:AXGBicFlgVNhBGcL6wCrFQEv:AXGBicFlgVNhBGcL6wCrFQEv')
      expect(results.some((r) => r.subcategory === 'ssdeep')).toBe(false)
    })

    it('extracts multiple IOC types from mixed text', () => {
      const results = extractIocs(MIXED_IOC_TEXT)
      const subcategories = new Set(results.map((r) => r.subcategory))
      expect(subcategories).toContain('Email Address')
      expect(subcategories).toContain('IPv4 Address')
      expect(subcategories).toContain('CVE')
      expect(subcategories).toContain('SHA256 Hash')
      expect(subcategories).toContain('Bitcoin Address')
    })

    it('returns ExtractedDatum shape with category, subcategory, value', () => {
      const results = extractIocs('8.8.8.8')
      expect(results.length).toBeGreaterThan(0)
      for (const r of results) {
        expect(typeof r.category).toBe('string')
        expect(typeof r.subcategory).toBe('string')
        expect(typeof r.value).toBe('string')
      }
    })
  })

  // Known answers for the domain pattern ioc-extractor builds, which its email pattern shares.
  describe('domains and email addresses', () => {
    const valuesOf = (text: string, subcategory: string): string[] =>
      extractIocs(text)
        .filter((r) => r.subcategory === subcategory)
        .map((r) => r.value)

    it.each([
      ['a name inside a sentence', 'See ledger.example.org.', ['ledger.example.org']],
      ['the last known ending of a longer run', 'a.com.b.c', ['a.com']],
      ['a two-part ending', 'desk.harrow.co.uk/pay', ['desk.harrow.co.uk']],
      [
        'hyphens inside a label',
        'north-gate-ledger.example.net',
        ['north-gate-ledger.example.net']
      ],
      ['a label that ends in a hyphen', 'north-.example.net', ['example.net']],
      ['two hyphens in a row', 'north--gate.example.net', ['north--gate.example.net']],
      ['three hyphens in a row', 'north---gate.example.net', ['north---gate.example.net']],
      [
        'the host of a preview site',
        'deploy-preview-12--heron.netlify.app',
        ['deploy-preview-12--heron.netlify.app']
      ],
      ['two hyphens after the name', 'a-b.example.net --', ['a-b.example.net']],
      ['a dash after the name', 'Visit north-gate.com -- our new site', ['north-gate.com']],
      ['a dash before the name', 'Our new site -- north-gate.com', ['north-gate.com']],
      // A dash with no spaces is read as part of the name: the text cannot tell the two apart.
      ['two names joined by two hyphens', 'foo.com--bar.net', ['foo.com--bar.net']],
      ['an internationalized name', 'xn--e1afmkfd.xn--p1ai', ['xn--e1afmkfd.xn--p1ai']],
      ['a label of 63 characters', `${'a'.repeat(63)}.com`, [`${'a'.repeat(63)}.com`]],
      ['a label of 128 characters', `${'a'.repeat(128)}.com`, []],
      ['an empty label before the ending', 'one.two..com', []],
      ['upper case, kept as written', 'Ledger.EXAMPLE.Org', ['Ledger.EXAMPLE.Org']],
      ['dots written in brackets', 'ledger[.]example[.]org', ['ledger.example.org']],
      ['words joined by dots, with no known ending', 'app.view.onSave.handler', []]
    ])('reads %s', (_, text, expected) => {
      expect(valuesOf(text, 'Domain Reference')).toEqual(expected)
    })

    // The app loads the CommonJS build and these tests the ES module one, so both are read.
    const BUILDS: [string, typeof esm][] = [
      ['ES module', esm],
      ['CommonJS', createRequire(import.meta.url)('ioc-extractor') as typeof esm]
    ]

    // Before patches/ioc-extractor@8.2.1.patch, each word multiplied the time by about ten.
    it.each(BUILDS)('reads 24 dotted words with no known ending in the %s build', (_, build) => {
      const words = `${'northgate.'.repeat(24)}.com`
      const text = `${words} desk@${words} https://${words} then ledger.example.org`
      // `timeout` stops a pattern that is still running, where the test's own limit cannot.
      const { domains, emails } = runInNewContext(
        'run()',
        { run: () => build.extractIOC(text, { strict: true, refang: true }) },
        { timeout: 4_000 }
      ) as ReturnType<typeof esm.extractIOC>
      expect({ domains, emails }).toEqual({ domains: ['ledger.example.org'], emails: [] })
    })

    it.each(BUILDS)(
      'keeps two hyphens in a name, and a name before a dash, in the %s build',
      (_, build) => {
        const text = 'https://north--gate.example.net or info@north-gate.example.org -- we answer'
        const { domains, emails, urls } = build.extractIOC(text, { strict: true, refang: true })
        expect({ domains, emails, urls }).toEqual({
          domains: ['north--gate.example.net', 'north-gate.example.org'],
          emails: ['info@north-gate.example.org'],
          urls: ['https://north--gate.example.net']
        })
      }
    )

    it('reads an email address before a dash', () => {
      expect(valuesOf('Mail info@north-gate.com -- we answer', 'Email Address')).toEqual([
        'info@north-gate.com'
      ])
    })

    it('reads the address up to the last known ending', () => {
      expect(
        valuesOf('m.calloway+desk@mail.harrow-desk.co.uk, x@one..com', 'Email Address')
      ).toEqual(['m.calloway+desk@mail.harrow-desk.co.uk'])
    })
  })
})
