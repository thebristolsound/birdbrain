import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { createHash } from 'crypto'
import { join } from 'path'
import { ManifestEntrySchema } from '@shared/schemas'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'

// Known-answer fixture (#417): a whole Evidence Package at manifest schema 8, written once by the
// app's own ingest and export and frozen. fixtures/schema-8-package.README.md says how. The bytes
// and the answers below must never be regenerated: they show that a package already handed over
// still verifies, which only bytes that today's code did not write can show. What today's export
// writes is pinned in tests/main/services/exportKnownAnswer.test.ts, whose answers do move.
//
// When the file list fails, the fixture changed: regenerated, edited, or its line endings converted
// on checkout, which .gitattributes prevents. When only the verifier's answer fails, a schema or
// verifier change broke packages that are already in the world.

const FIXTURE_DIR = join(__dirname, 'fixtures', 'schema-8-package')

// `<sha256> <path>`, so that no digest sits beside a name the secret scan reads as a key.
const FILES = [
  '4c3f7ef621763b454111be05d8b5589ca09bb52b7960797d22ad7180c56b6649 VERIFY.md',
  '95d9691790f61d285cb8ef5b5efbc63627c3e5695f1aee2a9ddd0505099d0e3a certification.html',
  '0e8656545ef3cf965975b3b3f912c8badd064035909560e51aa75db4b951395f evidence.json',
  '1c61d37fe0518bc631cf25945658e8a1c3e343e5b8ddab8b7fc5f09fd767b242 export-entry.json',
  '5da61269a654ba73c1dc0c6ea843f7c57fc7f3516d0a8f40c481d0f0c47bd8cd manifest.jsonl',
  'a64f4684641b2bf1e352038993a46369f09ebc8447795173f07198cc54ef7969 pages/21f828f3-4e6d-48a3-ab08-44a0db3770b1.mhtml',
  'e275319bde47325d4cc212dac24eaa0092b3f485d90f906fed0989ae710d2329 pages/380c4293-0f94-4f9d-8dd3-ff6a17f1ba9d.mhtml',
  '349dc1a468e43733578cc4662e201d6fdfc55f1a5a260e2de63da622d5dd18a7 pages/619132c1-e00d-4414-81a1-28813d5aaee7.mhtml',
  '7d5371d3d9d5588cdb4c7851773488380aa8e9644001ad32ba5dad8084272746 pdfs/7d5371d3d9d5588cdb4c7851773488380aa8e9644001ad32ba5dad8084272746.pdf',
  'db0016f99d5008853159a2f6f12aa168c8914eec9566115ec13bc272836052f8 report.html',
  '7fa76d9f606465c7565063d9c167accfdd6f288b58bd1e335a67b915eef92c6e screenshots/7fa76d9f606465c7565063d9c167accfdd6f288b58bd1e335a67b915eef92c6e.png',
  '8ec76302ed5dc4d914f97d14bbd3e7d286bf653cce7e7166c1e1f1903e61527b screenshots/8ec76302ed5dc4d914f97d14bbd3e7d286bf653cce7e7166c1e1f1903e61527b.png',
  '96201fefb35d2b3a94438f7425f97854149a4eca2915a6904793f4c38d4ccf81 screenshots/96201fefb35d2b3a94438f7425f97854149a4eca2915a6904793f4c38d4ccf81.png',
  '31a91a51e1a85e54431bf84efbcc72bcc63a12ce1fb570d5c1486ee22f35a0c1 signing-public-key.pem',
  '9d4a45607f4ebcc1a03d67cb29a529b6afab13a1042caafe334e219bc39a5444 timestamps/21f828f3-4e6d-48a3-ab08-44a0db3770b1.tst',
  'fa02661f6f7f4784c2a73cfb62c119a99814ad23393b91effc1da56a9dd66fd4 timestamps/380c4293-0f94-4f9d-8dd3-ff6a17f1ba9d.tst',
  '6a488365976ee363da0a9bf175b14ffbc7bb5212be64f758cc725a55e7d2a9db transaction-records/6a488365976ee363da0a9bf175b14ffbc7bb5212be64f758cc725a55e7d2a9db.warc.gz',
  '01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b tsa-intermediates.pem',
  'ce7d6b44f5d510391be98c8d76b18709400a30cd87659bfebe1c6f97ff5181ee tsa-root.pem',
  '9ab26940be29866385b65e8a5a8fb74dc2f864f6db61bae5d04872ea43cdbc30 verify.sh'
]

// `<Content Hash> <capture id>`.
const CAPTURES = [
  'e275319bde47325d4cc212dac24eaa0092b3f485d90f906fed0989ae710d2329 380c4293-0f94-4f9d-8dd3-ff6a17f1ba9d',
  'a64f4684641b2bf1e352038993a46369f09ebc8447795173f07198cc54ef7969 21f828f3-4e6d-48a3-ab08-44a0db3770b1',
  '349dc1a468e43733578cc4662e201d6fdfc55f1a5a260e2de63da622d5dd18a7 619132c1-e00d-4414-81a1-28813d5aaee7'
]

// `<entryHash> <index> <type>`, the export entry last.
const ENTRIES = [
  'f06787a14d4e537331e572c55fa5d34ce1c590883c3f114dda1eb2ea97436c1d 0 capture',
  '1381959a7aa1603aa1c7d6b0588b393052c2c79c700e24af3e64597603840179 1 timestamp',
  '18449982a740daba5e598b8abdc9917ff271e1471b0201f13b16f7dbd7fafdd1 2 capture',
  '34374c5835326f75a38dc2620a61a48ce4588fc67b5aec438334574f672c5589 3 timestamp',
  'c300d3ce6f05e7d42a6a1df1dcd3031b61a706b23765f63d6d07ea8082b39b75 4 capture',
  '2445c3e492bf5d21de7eb31627700d2164a8d95465f6024a6a46b0d9b924a22e 5 export'
]

const PACKAGE_HASH = '011b5cae153d0696194fdd1b7fbf451a259fef19e0956a5ff73016deb6c1801f'

// Names and statuses only: reason text changes with copy fixes.
const CHECKS = [
  'pass manifest chain',
  'pass export entry',
  'pass evidence.json valid',
  'pass capture 380c4293-0f94-4f9d-8dd3-ff6a17f1ba9d content',
  'pass capture 380c4293-0f94-4f9d-8dd3-ff6a17f1ba9d screenshot',
  'skip capture 380c4293-0f94-4f9d-8dd3-ff6a17f1ba9d transaction record',
  'skip capture 380c4293-0f94-4f9d-8dd3-ff6a17f1ba9d pdf',
  'pass capture 380c4293-0f94-4f9d-8dd3-ff6a17f1ba9d timestamp',
  'pass capture 21f828f3-4e6d-48a3-ab08-44a0db3770b1 content',
  'pass capture 21f828f3-4e6d-48a3-ab08-44a0db3770b1 screenshot',
  'pass capture 21f828f3-4e6d-48a3-ab08-44a0db3770b1 transaction record',
  'skip capture 21f828f3-4e6d-48a3-ab08-44a0db3770b1 transaction record headers',
  'pass capture 21f828f3-4e6d-48a3-ab08-44a0db3770b1 pdf',
  'pass capture 21f828f3-4e6d-48a3-ab08-44a0db3770b1 timestamp',
  'pass capture 619132c1-e00d-4414-81a1-28813d5aaee7 content',
  'pass capture 619132c1-e00d-4414-81a1-28813d5aaee7 screenshot',
  'skip capture 619132c1-e00d-4414-81a1-28813d5aaee7 transaction record',
  'skip capture 619132c1-e00d-4414-81a1-28813d5aaee7 pdf',
  'skip capture 619132c1-e00d-4414-81a1-28813d5aaee7 timestamp',
  'pass evidence.json head',
  'pass evidence.json coverage',
  'pass evidence.json exhibits',
  'pass evidence.json artifact sweep',
  'pass package hash'
]

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Every file under the folder, so a missing or an added one changes the list. */
function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((found) => !found.isDirectory())
    .map((found) => join(found.parentPath, found.name))
    .map((path) => ({
      path: path.slice(dir.length + 1).replaceAll('\\', '/'),
      digest: sha256(readFileSync(path))
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1))
    .map(({ path, digest }) => `${digest} ${path}`)
}

function readChain(): Record<string, unknown>[] {
  const lines = readFileSync(join(FIXTURE_DIR, 'manifest.jsonl'), 'utf-8').split('\n')
  return [...lines, readFileSync(join(FIXTURE_DIR, 'export-entry.json'), 'utf-8')]
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

describe('frozen schema-8 fixture package', () => {
  it('holds the frozen files, byte for byte, and no other', () => {
    expect(listFiles(FIXTURE_DIR)).toEqual(FILES)
  })

  it('holds the shapes this fixture exists to pin', () => {
    const captures = readChain().filter((entry) => entry.type === 'capture')
    expect(captures).toHaveLength(3)
    const [manual, background, launched] = captures
    expect(manual).toHaveProperty('screenshotHash')
    expect(background).toMatchObject({ method: 'background' })
    expect(background).toHaveProperty('transactionRecordHash')
    expect(background).toHaveProperty('pdfHash')
    expect(launched).toMatchObject({
      method: 'launched',
      browserConnection: 'pipe',
      schemaVersion: 8
    })
    const stamped = readChain().filter((entry) => entry.type === 'timestamp')
    expect(stamped.map((entry) => entry.captureContentHash)).toEqual([
      manual.contentHash,
      background.contentHash
    ])
  })

  it('pins each Content Hash, each Entry Hash and the Package Hash', () => {
    const chain = readChain()
    expect(
      chain
        .filter((entry) => entry.type === 'capture')
        .map((entry) => `${entry.contentHash} ${entry.captureId}`)
    ).toEqual(CAPTURES)
    expect(chain.map((entry) => `${entry.entryHash} ${entry.index} ${entry.type}`)).toEqual(ENTRIES)
    expect(chain.at(-1)?.packageHash).toBe(PACKAGE_HASH)
  })

  // A key a later schema adds with a default would appear in the parsed entry and change what
  // the entry hashes to; a new required key would fail the parse.
  it('parses every frozen entry unchanged', () => {
    for (const entry of readChain()) expect(ManifestEntrySchema.parse(entry)).toEqual(entry)
  })

  it('gets the frozen answer from the package verifier', () => {
    const result = verifyEvidencePackage(FIXTURE_DIR)
    expect(result.checks.filter((check) => check.status === 'fail')).toEqual([])
    expect(result.checks.map(({ name, status }) => `${status} ${name}`)).toEqual(CHECKS)
    expect(result).toMatchObject({ pass: true })
    expect(result.notVerifiable).toBeFalsy()
    expect(result.unsupported).toBeFalsy()
    expect(result.noSignedEntry).toBeFalsy()
  })
})
