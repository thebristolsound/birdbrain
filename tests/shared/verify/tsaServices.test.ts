import { X509Certificate } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { KNOWN_TSA_SERVICES } from '@shared/verify/tsaServices'

const FIXTURES = join(process.cwd(), 'tests/fixtures/timestamp')

describe('KNOWN_TSA_SERVICES', () => {
  it('lists DigiCert and FreeTSA, each with a file of its own', () => {
    expect(KNOWN_TSA_SERVICES.map(({ name, word, rootFile }) => [name, word, rootFile])).toEqual([
      ['DigiCert', 'digicert', 'tsa-root.pem'],
      ['FreeTSA', 'freetsa', 'tsa-root-freetsa.pem']
    ])
  })

  // VERIFY.md prints the fingerprint and verify.sh compares with it. Both are
  // literals, so this pins each to the certificate that ships.
  it.each(KNOWN_TSA_SERVICES)('pins $name to one self-signed root', ({ rootPem, rootSha256 }) => {
    const root = new X509Certificate(rootPem)
    expect(rootPem.split('-----BEGIN ')).toHaveLength(2)
    expect(root.subject).toBe(root.issuer)
    expect(root.verify(root.publicKey)).toBe(true)
    expect(root.fingerprint256).toBe(rootSha256)
  })

  it.each([
    ['DigiCert', 'digicert-trusted-root-g4.pem'],
    ['FreeTSA', 'freetsa-root.pem']
  ])('holds the root of %s that the committed sample verifies to', (name, file) => {
    const { rootPem } = KNOWN_TSA_SERVICES.find((service) => service.name === name)!
    const committed = new X509Certificate(readFileSync(join(FIXTURES, file)))
    expect(new X509Certificate(rootPem).fingerprint256).toBe(committed.fingerprint256)
  })

  // sh and Markdown embed these fields as they are.
  it.each(KNOWN_TSA_SERVICES)('spells $name so that sh can embed it', (service) => {
    expect(service.name).toMatch(/^[A-Za-z0-9]+$/)
    expect(service.word).toMatch(/^[a-z0-9]+$/)
    expect(service.rootFile).toMatch(/^tsa-root[a-z-]*\.pem$/)
    expect(service.rootSha256).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
  })
})
