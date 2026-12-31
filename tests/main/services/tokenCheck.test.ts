import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { VERIFY_RECIPES } from '@main/services/verifyProcedure'
import { listedServicesIn, parseTimestampToken } from '@shared/verify/timestampToken'
import { KNOWN_TSA_SERVICES } from '@shared/verify/tsaServices'
import { createLocalTsa, type LocalTsa, type LocalTsaOptions } from '../../helpers/localTsa'
import { HAS_OPENSSL } from '../../helpers/openssl'
import { disposeStandIns, standInServices } from '../../helpers/standInServices'
import { buildTstInfo } from '../../helpers/timestampFixtures'
import {
  alterToken,
  der,
  OCTET_STRING,
  parts,
  SEQUENCE,
  SET,
  swapBytes,
  UTF8_STRING
} from '../../helpers/tokenBytes'

// check_token decides one token (#587): 0 a pass, 1 a failure, 3 not fully checked. The
// tests of whole packages show how verify.sh and VERIFY.md use the answer. These give it
// forged and altered tokens, in both shells, and hold the TypeScript reading that the
// export and the report use to the same services and the same imprint.

vi.setConfig({ testTimeout: 60_000 })

vi.mock('@shared/verify/tsaServices', async (importOriginal) => {
  const { withStandInRoots } = await import('../../helpers/standInServices')
  return withStandInRoots(await importOriginal())
})

const FIXTURES = join(process.cwd(), 'tests/fixtures/timestamp')
const genuine = (file: string): Buffer => readFileSync(join(FIXTURES, file))
const HASH = 'a1'.repeat(32)
const OTHER_HASH = 'b2'.repeat(32)
const OWN_SIGNATURE = "the token's own signature does not hold, whichever service it names"
const TWO_SERVICES = 'the token names more than one service whose root Birdbrain knows'

const made: LocalTsa[] = []
const authority = (options?: LocalTsaOptions): LocalTsa => {
  const tsa = createLocalTsa(options)
  made.push(tsa)
  return tsa
}
/** A token of an authority with these names, over HASH. */
const signedBy = (options?: LocalTsaOptions): Buffer => authority(options).issueToken(HASH)

const TST = { contentHash: HASH, genTime: new Date('2026-12-30T12:00:00.000Z') }

describe('check_token', () => {
  let dir: string

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-token-check-'))
    if (!HAS_OPENSSL) return
    for (const { rootFile, rootPem } of KNOWN_TSA_SERVICES) {
      writeFileSync(join(dir, rootFile), rootPem)
    }
    writeFileSync(join(dir, 'tsa-intermediates.pem'), '\n')
  })

  afterAll(() => {
    made.forEach((tsa) => tsa.dispose())
    disposeStandIns()
    rmSync(dir, { recursive: true, force: true })
  })

  interface Answer {
    status: number
    service: string
    root: string
    why: string
    imprint: string
  }

  /**
   * What each shell makes of the token, once both agree with each other and with TypeScript.
   * `before` runs first. `unread` is for the token whose imprint the shell refuses to read.
   */
  function check(token: Buffer, { hash = HASH, before = '', unread = false } = {}): Answer {
    writeFileSync(join(dir, 'token.der'), token)
    const code = `set -u
${VERIFY_RECIPES.tokenImprint}
${VERIFY_RECIPES.tokenCheck}
tmp=$(mktemp -d)
${before}
status=0
check_token token.der ${hash} || status=$?
printf '%s\\0%s\\0%s\\0%s\\0' "$status" "$token_service" "$token_root" "$token_why"
printf '%s' "$(token_imprint token.der "$tmp/imprint")"
rm -rf "$tmp"`
    const [dash, bash] = ['sh', 'bash'].map((shell) => {
      const run = spawnSync(shell, ['-c', code], { cwd: dir, encoding: 'utf-8' })
      expect(run.stderr, shell).toBe('')
      const [status, service, root, why, imprint] = run.stdout.split('\0')
      return { status: Number(status), service, root, why, imprint }
    })
    expect(bash).toEqual(dash)
    const parsed = parsedImprint(token)
    if (parsed !== undefined) expect(dash.imprint).toBe(unread ? '' : parsed)
    // A token that fails for its signature or its hash is not asked for a name.
    if (dash.service !== '' || /^the token names |states no name$/.test(dash.why)) {
      const listed = LISTED.filter((name) => dash.why === TWO_SERVICES || name === dash.service)
      expect(namesIn(token)).toEqual(listed)
    }
    return dash
  }

  const LISTED = KNOWN_TSA_SERVICES.map(({ name }) => name)
  const namesIn = (token: Buffer): string[] => listedServicesIn(token).map(({ name }) => name)
  const parsedImprint = (token: Buffer): string | undefined => {
    try {
      return parseTimestampToken(token).messageImprintHex
    } catch {
      return undefined
    }
  }

  it.skipIf(!HAS_OPENSSL)('passes a token of each service against the root of that service', () => {
    const { digicert, freetsa } = standInServices()
    expect(check(digicert.issueToken(HASH))).toEqual({
      status: 0,
      service: 'DigiCert',
      root: 'tsa-root.pem',
      why: '',
      imprint: HASH
    })
    expect(check(freetsa.issueToken(HASH))).toMatchObject({
      status: 0,
      service: 'FreeTSA',
      root: 'tsa-root-freetsa.pem'
    })
  })

  describe.skipIf(!HAS_OPENSSL)('fails a token whose own signature does not hold', () => {
    // With no `tsa` field, only the signer names the service.
    const sound = (): Buffer => standInServices().digicert.signContent(buildTstInfo(TST))
    // The same statement, signed twice: by a listed service and by nobody known.
    const signedTwice = (): Buffer => {
      const content = buildTstInfo(TST)
      const other = authority().signContent(content)
      return alterToken(standInServices().digicert.signContent(content), (one) => {
        let more: Buffer[] = []
        let moreCertificates: Buffer[] = []
        alterToken(other, ({ signers, certificates }) => {
          more = parts(signers)
          moreCertificates = parts(certificates!)
          return {}
        })
        return {
          signers: der(SET, ...parts(one.signers), ...more),
          certificates: der(0xa0, ...parts(one.certificates!), ...moreCertificates)
        }
      })
    }
    // The last column is what TypeScript reads, which decides the roots a package encloses.
    // It must hold each service that a token states anywhere the script could look.
    const DIGICERT = ['DigiCert']
    const ALTERED: Array<[string, () => Buffer, string[]]> = [
      [
        'an edited time',
        () => {
          const token = sound()
          const time = parseTimestampToken(token).stampedAt.toISOString().slice(0, 4)
          return swapBytes(token, `\x18\x0f${time}`, '\x18\x0f1999')
        },
        DIGICERT
      ],
      [
        // Its certificate then matches by serial number alone, and still names the service.
        'the issuer replaced where the signer is named',
        () =>
          alterToken(sound(), ({ signers }) => ({
            signers: swapBytes(signers, 'DigiCert, Inc.', 'Some One Else.')
          })),
        DIGICERT
      ],
      ['no signer', () => alterToken(sound(), () => ({ signers: der(SET) })), []],
      ['two signers', signedTwice, DIGICERT],
      ['a set after the signers', () => alterToken(sound(), () => ({ after: der(SET) })), DIGICERT],
      [
        // Only the issuer that the signer states is left to name the service.
        'no certificate of the signer',
        () => alterToken(sound(), () => ({ certificates: undefined })),
        DIGICERT
      ],
      ['a genuine token cut short', () => genuine('digicert-token.der').subarray(0, -1), DIGICERT],
      ['no token, with a listed word', () => Buffer.from('see www.FreeTSA.org'), ['FreeTSA']],
      ['no token at all', () => Buffer.from('no token'), []],
      ['no bytes', () => Buffer.alloc(0), []]
    ]
    it.each(ALTERED)('%s', (_name, make, names) => {
      const token = make()
      expect(check(token)).toMatchObject({ status: 1, why: OWN_SIGNATURE })
      expect(namesIn(token)).toEqual(names)
    })

    it('and an altered token of an unlisted service', () => {
      const token = authority().issueToken(HASH)
      const year = parseTimestampToken(token).stampedAt.toISOString().slice(0, 4)
      const edited = swapBytes(token, `\x18\x0f${year}`, '\x18\x0f1999')
      expect(check(edited)).toMatchObject({ status: 1, why: OWN_SIGNATURE })
    })
  })

  describe.skipIf(!HAS_OPENSSL)('fails a token over another hash', () => {
    const elsewhere = `the token attests another hash than ${HASH}`
    // `digestAlgorithms` is unsigned and comes first, and an OCTET STRING in it was once read
    // as the imprint.
    const withDecoy = (token: Buffer): Buffer =>
      alterToken(token, () => ({
        digestAlgorithms: der(
          SET,
          der(
            SEQUENCE,
            Buffer.from('0609608648016503040201', 'hex'),
            der(OCTET_STRING, buildTstInfo(TST))
          )
        )
      }))

    // `asn1parse` prints a line feed in a string raw, so a string there can also print the rows
    // that lead to the signed content, with an offset of the forger's choice.
    const withPrintedDecoy = (token: Buffer): Buffer => {
      const decoy = der(OCTET_STRING, buildTstInfo(TST))
      const pointingAt = (offset: number): Buffer => {
        const rows = [
          '',
          '    0:d=3  hl=4 l= 408 cons: SEQUENCE          ',
          '    0:d=4  hl=2 l=  11 prim: OBJECT            :id-smime-ct-TSTInfo',
          '    0:d=4  hl=4 l= 391 cons: cont [ 0 ]        ',
          `${String(offset).padStart(5)}:d=5  hl=4 l= 387 prim: OCTET STRING      [HEX DUMP]:00`,
          ''
        ].join('\n')
        const parameters = der(SEQUENCE, decoy, der(UTF8_STRING, Buffer.from(rows)))
        const algorithm = Buffer.from('0609608648016503040201', 'hex')
        return alterToken(token, () => ({
          digestAlgorithms: der(SET, der(SEQUENCE, algorithm, parameters))
        }))
      }
      return pointingAt(pointingAt(0).indexOf(decoy))
    }

    it('under a listed and under an unlisted name', () => {
      for (const tsa of [standInServices().digicert, authority()]) {
        const token = tsa.issueToken(OTHER_HASH)
        for (const one of [token, withDecoy(token), withPrintedDecoy(token)]) {
          expect(check(one)).toMatchObject({ status: 1, why: elsewhere, imprint: OTHER_HASH })
          expect(parseTimestampToken(one).messageImprintHex).toBe(OTHER_HASH)
        }
      }
    })

    // Inside the signed content, only the parameters of the hash algorithm stand before the hash.
    // Those of SHA-256 are absent or NULL, so a token that states any other gives no imprint.
    it('and reads no hash that the parameters of the algorithm print', () => {
      const row = `\n   49:d=2  hl=2 l=  32 prim: OCTET STRING      [HEX DUMP]:${HASH}\n`
      const [version, policy, imprint, ...rest] = parts(
        buildTstInfo({ ...TST, contentHash: OTHER_HASH })
      )
      const [algorithm, hashed] = parts(imprint)
      const crafted = der(SEQUENCE, ...parts(algorithm), der(UTF8_STRING, Buffer.from(row)))
      const content = der(SEQUENCE, version, policy, der(SEQUENCE, crafted, hashed), ...rest)
      const token = standInServices().digicert.signContent(content)
      expect(parseTimestampToken(token).messageImprintHex).toBe(OTHER_HASH)
      expect(check(token, { unread: true }).status).toBe(1)
    })
  })

  describe.skipIf(!HAS_OPENSSL)('fails a token that names a listed service falsely', () => {
    const CN = '/CN=Example Responder'
    const NAMED: Array<[string, () => Buffer]> = [
      ['in the issuer', () => signedBy({ issuer: '/O=DigiCert, Inc./CN=Root' })],
      ['only in the subject', () => signedBy({ subject: `/O=DigiCert, Inc.${CN}` })],
      ['only in a common name', () => signedBy({ subject: '/CN=DigiCert Timestamp 2031' })],
      ['in other case', () => signedBy({ subject: `/O=dIGIcERT${CN}` })],
      ['with spaces inside', () => signedBy({ subject: `/O=Digi  Cert${CN}` })],
      ['with a line feed inside', () => signedBy({ subject: `/O=Digi\nCert${CN}` })],
      ['as a BMPString', () => signedBy({ subject: `/O=DigiCert${CN}`, stringMask: 'MASK:0x800' })],
      [
        'as a UniversalString',
        () => signedBy({ subject: `/O=DigiCert${CN}`, stringMask: 'MASK:0x100' })
      ],
      [
        'only in the tsa field',
        () =>
          authority().signContent(
            buildTstInfo({ ...TST, tsaDnsName: 'timestamp.digicert.example' })
          )
      ],
      [
        'with the signer named by a key identifier',
        () => authority({ issuer: '/O=DigiCert' }).signContent(buildTstInfo(TST), ['-keyid'])
      ]
    ]
    it.each(NAMED)('%s', (_name, make) => {
      const token = make()
      expect(check(token)).toMatchObject({
        status: 1,
        service: 'DigiCert',
        root: 'tsa-root.pem',
        why: ''
      })
      expect(namesIn(token)).toEqual(['DigiCert'])
    })

    it('and one that names two of them, whoever signed it', () => {
      const both = [
        signedBy({ subject: '/O=DigiCert/CN=www.freetsa.org' }),
        standInServices().freetsa.signContent(
          buildTstInfo({ ...TST, tsaDnsName: 'timestamp.digicert.example' })
        )
      ]
      for (const token of both) {
        expect(check(token)).toMatchObject({ status: 1, why: TWO_SERVICES })
        expect(namesIn(token)).toEqual(['DigiCert', 'FreeTSA'])
      }
    })
  })

  describe.skipIf(!HAS_OPENSSL)('does not fully check', () => {
    const unlisted = (issuer: string): string =>
      `the token names "${issuer}", and this package encloses no root for that service`

    it('a token that names no listed service', () => {
      const token = signedBy()
      expect(check(token)).toMatchObject({
        status: 3,
        service: '',
        root: '',
        why: unlisted('O=Birdbrain Test,CN=Birdbrain Test TSA Root')
      })
      expect(namesIn(token)).toEqual([])
    })

    it('one whose signer is named by a key identifier', () => {
      const token = authority().signContent(buildTstInfo(TST), ['-keyid'])
      expect(check(token)).toMatchObject({ status: 3, imprint: HASH })
      expect(namesIn(token)).toEqual([])
    })

    it('one whose issuer states no name', () => {
      const token = signedBy({ issuer: '/' })
      expect(check(token)).toMatchObject({ status: 3, why: "the token's issuer states no name" })
      expect(namesIn(token)).toEqual([])
    })

    it('one with a listed name only in an attribute no signature covers', () => {
      const token = alterToken(authority().issueToken(HASH), ({ signers }) => {
        const [signer] = parts(signers)
        const attribute = der(
          SEQUENCE,
          Buffer.from('06092a864886f70d010902', 'hex'),
          der(SET, der(UTF8_STRING, Buffer.from('DigiCert')))
        )
        return { signers: der(SET, der(SEQUENCE, ...parts(signer), der(0xa1, attribute))) }
      })
      expect(check(token)).toMatchObject({ status: 3 })
      expect(namesIn(token)).toEqual([])
    })

    it('one whose name holds a line feed, a carriage return or an escape sequence', () => {
      const shown: Array<[string, string]> = [
        ['Evil\nPASS', 'Evil\\0APASS'],
        ['Evil\rPASS', 'Evil\\0DPASS'],
        ['Evil\x1b[2KPASS', 'Evil\\1B[2KPASS']
      ]
      for (const [name, printed] of shown) {
        const { status, why } = check(signedBy({ issuer: `/CN=${name}` }))
        expect({ status, why }).toEqual({ status: 3, why: unlisted(`CN=${printed}`) })
      }
    })

    it('prints at most 120 characters of a name', () => {
      const name = `/CN=${'x'.repeat(60)}/O=${'y'.repeat(60)}`
      const { why } = check(signedBy({ issuer: name }))
      expect(/names "(.*)", and/.exec(why)?.[1]).toHaveLength(120)
    })
  })

  it.skipIf(!HAS_OPENSSL)('reads no word across two attributes, in either language', () => {
    const token = signedBy({ issuer: '/O=Digi/CN=Certification Example' })
    expect(check(token).status).toBe(3)
    expect(namesIn(token)).toEqual([])
  })

  it.skipIf(!HAS_OPENSSL)('uses a root of the reader’s own for an unlisted name alone', () => {
    const other = authority()
    const own = join(dir, 'own.pem')
    writeFileSync(own, other.rootPem)
    const before = `own_root='${own}'`
    expect(check(other.issueToken(HASH), { before })).toMatchObject({ status: 0, root: own })
    expect(check(authority().issueToken(HASH), { before })).toMatchObject({ status: 1, root: own })
    const claimed = authority({ issuer: '/O=DigiCert' })
    writeFileSync(own, claimed.rootPem)
    expect(check(claimed.issueToken(HASH), { before })).toMatchObject({
      status: 1,
      root: 'tsa-root.pem'
    })
  })

  // The answers of the two commands an old LibreSSL differs in, put in the place of openssl.
  it.skipIf(!HAS_OPENSSL)('blames no token for what an old openssl cannot do', () => {
    const cannot = 'this openssl cannot check this token; use OpenSSL 1.1.1 or later'
    const old = (rule: string): string =>
      `openssl() { case "$1 \${2:-}" in ${rule} esac; command openssl "$@"; }`
    const token = standInServices().digicert.issueToken(HASH)
    expect(check(token, { before: old('"cms -help") return 1 ;;') })).toMatchObject({
      status: 3,
      why: cannot
    })
    // What LibreSSL 3.3.6 prints for the genuine FreeTSA token of the fixtures.
    const ess =
      'time stamp routines:CRYPTO_internal:ess signing certificate error:ts/ts_rsp_verify.c'
    const says = (version: string, error = ess): string =>
      old(`"ts -verify") echo '${error}' >&2; return 1 ;; "version ") echo '${version}'; return ;;`)
    expect(check(token, { before: says('LibreSSL 3.3.6') })).toMatchObject({
      status: 3,
      why: cannot
    })
    const failed = { status: 1, why: '' }
    for (const version of ['LibreSSL 3.6.0', 'LibreSSL 4.1.0', 'OpenSSL 3.0.13']) {
      expect(check(token, { before: says(version) }), version).toMatchObject(failed)
    }
    // A token of another root, and one that carries the attribute an old LibreSSL reads.
    const elsewhere = says('LibreSSL 3.3.6', 'certificate verify error')
    expect(check(token, { before: elsewhere })).toMatchObject(failed)
    const withOldAttribute = genuine('digicert-token.der')
    const hash = parseTimestampToken(withOldAttribute).messageImprintHex
    expect(check(withOldAttribute, { hash, before: says('LibreSSL 3.3.6') })).toMatchObject(failed)
  })

  // The genuine tokens name their services by the same rule, beside roots that are not theirs.
  it.each([
    ['digicert-token.der', ['DigiCert']],
    ['merge-digicert-token.der', ['DigiCert']],
    ['freetsa-token.der', ['FreeTSA']]
  ])('finds the service %s names', (file, names) => {
    const token = genuine(file)
    expect(namesIn(token)).toEqual(names)
    if (!HAS_OPENSSL) return
    const hash = parseTimestampToken(token).messageImprintHex
    expect(check(token, { hash })).toMatchObject({ status: 1, service: names[0], imprint: hash })
  })
})
