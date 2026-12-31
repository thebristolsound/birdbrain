import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import { createHash, createSign, generateKeyPairSync, X509Certificate } from 'crypto'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'fs'
import { delimiter, dirname, join } from 'path'
import { tmpdir } from 'os'
import { Readable } from 'stream'
import sharp from 'sharp'
import { initDatabase, closeDatabase } from '@main/services/db/core'
import { createCase } from '@main/services/db/caseRepo'
import { createNote } from '@main/services/db/noteRepo'
import { initStorage, ensureCaseDir } from '@main/services/storage'
import { appendManifestEntry, initManifest } from '@main/services/manifest'
import {
  createCaptureLifecycle,
  ingestMhtmlCapture,
  type CaptureLifecycle
} from '@main/services/captureLifecycle'
import { createSelectorLifecycle } from '@main/services/selectorLifecycle'
import { generateReport } from '@main/services/export'
import { commitStagedFiles, uploadToStaging } from '@main/services/staging'
import { backfillCase } from '@main/services/exhibitBackfill'
import { listExhibits } from '@main/services/db/exhibitRepo'
import { seedUnanchoredDerivedFile } from '../../helpers/mixedKindCase'
import { initSettings, updateSettings } from '@main/services/settings'
import { initInstallationId, resetInstallationId } from '@main/services/installationId'
import { KEY_COMPARISON, VERIFY_RECIPES } from '@main/services/verifyProcedure'
import { buildVerifyRunbook } from '@main/services/verifyRunbook'
import { VERIFY_SCRIPT } from '@main/services/verifyScript'
import { MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import { canonicalStringify } from '@shared/verify'
import { DEFAULT_TSA_URL } from '@shared/constants'
import { PACKAGE_ROOT_FILES } from '../../../src/packages/evidence-package-layout/index'
import { HAS_OPENSSL } from '../../helpers/openssl'
import { followByHand } from '../../helpers/imprintByHand'
import { HAS_JQ, jqIsRequired } from '../../helpers/jq'
import { createLocalTsa, type LocalTsa } from '../../helpers/localTsa'
import { disposeStandIns, standInServices } from '../../helpers/standInServices'
import {
  extractRunbookBlocks,
  runRunbookBlocks,
  type RunbookBlock
} from '../../helpers/runbookBlocks'
import { runVerifyScript } from '../../helpers/verifyScript'
import {
  checkConformance,
  verdictsAgree,
  type BinaryVerdict,
  type ScriptVerdict
} from '../../helpers/verifyConformance'
import { defaultCaptureStore } from '@main/services/captureStore'
import { verifyEvidencePackage } from '@shared/verify/evidencePackage'
import {
  ENGINE_ENTRY_FIELDS_WITHOUT_FILES,
  seedEngineCapture,
  type EngineEntryFields
} from '../../helpers/captureEngineCapture'
import {
  ENGINE_HASHES,
  ENGINE_INVENTORY,
  ENGINE_SCROLL_TO_LOAD
} from '../../helpers/captureEnginePackage'
import {
  LINEAGE_DIRECTORY,
  lineageChainPath,
  memberChainPath,
  pdfPath,
  screenshotPath,
  transactionRecordPath
} from '../../../src/packages/evidence-package-layout/index'
import {
  RECEIPT_CASE_ID,
  RECEIPT_MEMBER_ID,
  RECEIPT_OWNER_ID,
  writeReceiptPackage,
  writeSharedCasePackage,
  writeUnmergedMemberPackage
} from '../../helpers/receiptPackage'
import {
  chainText,
  dropExportEntry,
  dropTimestamps,
  firstFormCapture,
  forgeUnsignedCapture,
  hashOfIndex,
  makePreSigningPackage,
  readEntries,
  relinkExportEntry,
  resignExportEntry,
  signFiles,
  writeManifest
} from '../../helpers/unsignedChain'
import { getPublicKeyPem } from '@main/services/signingKey'
import { CaptureInventorySchema, ScrollToLoadRecordSchema } from '@shared/schemas'

// 60 s, not the 15 s in vitest.config.ts: this suite crosses 15 s when several agent
// sessions share the cores, and a timeout here turns a local preflight into a false fail.
vi.setConfig({ testTimeout: 60_000 })

// #584: the shipped VERIFY.md is executed against a real evidence package, and
// the verify.sh that ships beside it is run on that package and on deliberately
// corrupted copies of it.
//
// Runbook text nobody executes drifts from the packages it describes. #578 (a
// step-6 openssl invocation that could not work as written) and #579 (a CA chain
// file that broke the documented verify) were both found by a human reading the
// document against a package by hand, which is not a repeatable process. This
// file makes that drift a build failure: the blocks come from the GENERATOR, so
// editing runbook prose cannot cause a false pass, and step 6's placeholders are
// bound from the package rather than from today's command text.
//
// The roots are the one substitution. helpers/standInServices puts the root of a
// local authority, and its fingerprint, in the place of each listed service's, so
// the tests can have tokens over hashes they control, signed under a listed name.
// Everything else (the chain, signatures, hashes, the artifact
// index, packageHash, the certificates lifted out of the token) is the real
// export path's output.

vi.mock('@shared/verify/tsaServices', async (importOriginal) => {
  const { withStandInRoots } = await import('../../helpers/standInServices')
  return withStandInRoots(await importOriginal())
})

afterAll(disposeStandIns)

const RUNS = HAS_OPENSSL && HAS_JQ

// What check_token says of a token createLocalTsa() signs under its own name.
const UNLISTED =
  'the token names "O=Birdbrain Test,CN=Birdbrain Test TSA Root", and this package encloses no ' +
  'root for that service'

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

const UNCHECKED_ONE =
  '1 timestamp(s) are not fully checked. A forged timestamp gives this same result, so do not ' +
  'rely on their times.\n'

const PAGE = join(process.cwd(), 'website/content/docs/threat-model.mdx')

// What verify.sh prints under every PASS of a package that holds no export entry.
const PASS_LIMITS_NO_ENTRY =
  'The signatures show which key signed each signed entry, not who held the key.\n' +
  'No check here binds report.html, certification.html or any notes.md beyond\n' +
  'the unsigned index.\n'
// What it prints there when step 5 matched the signed Package Hash instead.
const PASS_LIMITS =
  'The signatures show which key signed each signed entry, not who held the key.\n' +
  'The Package Hash that export-entry.json signed binds the files that evidence.json lists.\n' +
  'The folder may hold a file that the index does not list.\n'

/** Stored (uncompressed) ZIP local-file entries — the reader the export tests use. */
function readStoredZipEntries(path: string): Map<string, Buffer> {
  const zip = readFileSync(path)
  const entries = new Map<string, Buffer>()
  let offset = 0
  while (offset < zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8)
    const compressedSize = zip.readUInt32LE(offset + 18)
    const nameLength = zip.readUInt16LE(offset + 26)
    const extraLength = zip.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const dataStart = nameStart + nameLength + extraLength
    const name = zip.subarray(nameStart, nameStart + nameLength).toString('utf-8')
    if (method !== 0) throw new Error(`Unexpected compressed ZIP entry in test: ${name}`)
    entries.set(name, zip.subarray(dataStart, dataStart + compressedSize))
    offset = dataStart + compressedSize
  }
  return entries
}

function unpack(entries: Map<string, Buffer>, dir: string): void {
  for (const [name, data] of entries) {
    const target = join(dir, name)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, data)
  }
}

interface ManifestLine {
  type: string
  captureId?: string
  captureContentHash?: string
  tsaToken?: string
  screenshotHash?: string
}

const manifestLines = (dir: string): ManifestLine[] =>
  readFileSync(join(dir, 'manifest.jsonl'), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ManifestLine)

/** The index of the first entry that holds a token. */
const stampIndex = (dir: string): number =>
  manifestLines(dir).findIndex(({ type }) => type === 'timestamp')

/**
 * Binds the runbook's angle-bracket placeholders from the package itself: one
 * binding per enclosed token, pairing the digest its SIGNED entry attests with
 * the `timestamps/<token>.tst` file carrying those exact bytes. Nothing here
 * reads a command out of the runbook, so a rewritten step 6 binds the same way
 * today's does.
 */
function bindingsFor(dir: string, entries: Map<string, Buffer>): Array<Record<string, string>> {
  const tokenPaths = [...entries.keys()].filter((name) => name.startsWith('timestamps/'))
  const bindings: Array<Record<string, string>> = []
  for (const entry of manifestLines(dir)) {
    if (entry.type !== 'timestamp' || typeof entry.tsaToken !== 'string') continue
    const signedBytes = Buffer.from(entry.tsaToken, 'base64')
    const path = tokenPaths.find((p) => entries.get(p)!.equals(signedBytes))
    if (path === undefined || entry.captureContentHash === undefined) continue
    const token = path.replace(/^timestamps\//, '').replace(/\.tst$/, '')
    if (bindings.some((b) => b['<token>'] === token)) continue
    bindings.push({ '<contentHash>': entry.captureContentHash, '<token>': token })
  }
  return bindings
}

// Text that picks out each step 5 block of the shipped runbook, and only it.
const CONTENT_BLOCK = '.screenshotHash'
const EXHIBIT_BLOCK = `select(.type == "exhibit")'`
const DERIVED_BLOCK = `select(.type == "derivation")'`

/** The step 5 block of the runbook `dir` encloses that carries `marker`. */
function step5Block(dir: string, marker: string): RunbookBlock {
  const runbook = readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
  const matches = extractRunbookBlocks(runbook).filter(
    ({ section, code }) => section.startsWith('Step 5') && code.includes(marker)
  )
  expect(matches, marker).toHaveLength(1)
  return matches[0]
}

/** Sets `$line` to one capture's entry, as the runbook's step 2 sets it to the first line. */
const pickCapture = (id: string): RunbookBlock => ({
  section: 'test setup',
  ordinal: 0,
  code: `line=$(jq -c 'select(.type == "capture" and .captureId == "${id}")' manifest.jsonl)\n`,
  placeholders: []
})

/**
 * Runs blocks under plain `sh` with no errexit and no pipefail, options an interactive
 * shell starts without, so the status is the block's own and not the harness's options.
 */
function runPlain(
  blocks: RunbookBlock[],
  cwd: string,
  shell: 'sh' | 'bash' = 'sh',
  options: string[] = []
): { status: number; stdout: string } {
  const code = blocks.map((block) => block.code).join('\n')
  try {
    const stdout = execFileSync(shell, [...options, '-c', code], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    return { status: 0, stdout }
  } catch (error) {
    const spawned = error as { status?: number; stdout?: string }
    return { status: spawned.status ?? 1, stdout: spawned.stdout ?? '' }
  }
}

describe('the shipped runbook and verify.sh, executed against a real evidence package', () => {
  let tsa: LocalTsa | null = null
  let tempDir = ''
  let packageDir = ''
  let entries = new Map<string, Buffer>()
  let captureId = ''
  let contentHash = ''
  let captureLifecycle: CaptureLifecycle
  let caseId = ''
  let exhibitId = ''
  let exhibitNumber = 0

  beforeAll(() => {
    if (!RUNS) return
    tsa = standInServices().digicert
  })

  beforeEach(async () => {
    if (!RUNS) return
    tempDir = mkdtempSync(join(tmpdir(), 'bb-runbook-exec-'))
    initStorage(join(tempDir, 'captures'))
    await initDatabase(':memory:')
    resetInstallationId()
    initInstallationId(tempDir)
    initSettings(tempDir)
    updateSettings({
      operatorName: 'Test Operator',
      operatorRole: 'Analyst',
      operatorOrganization: 'Test Org'
    })

    const testCase = createCase({ name: 'Runbook Execution', description: 'VERIFY.md under test' })
    ensureCaseDir(testCase.id)
    const caseDir = join(tempDir, 'captures', testCase.id)
    initManifest(caseDir)
    captureLifecycle = createCaptureLifecycle({
      selectorLifecycle: createSelectorLifecycle({ emitRematched: () => {} })
    })

    const payload = '<html><body>Runbook execution evidence</body></html>'
    const { capture } = await ingestMhtmlCapture({
      caseId: testCase.id,
      url: 'https://example.com/evidence',
      title: 'Evidence Page',
      timestamp: '2026-04-05T12:00:00.000Z',
      stream: Readable.from([Buffer.from(payload)]) as unknown as ReadableStream<Uint8Array>,
      textContent: payload,
      headers: {},
      browserVersion: '',
      userAgent: '',
      httpStatus: 200,
      extensionVersion: '',
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0',
      // A real PNG, because the thumbnail backfill below renders one from it:
      // the derived file it anchors is what makes step 5's derived-file block
      // and verify.sh's derived-file loop run over something rather than over
      // an empty set.
      screenshot: await sharp({
        create: { width: 24, height: 24, channels: 4, background: { r: 3, g: 3, b: 3, alpha: 1 } }
      })
        .png()
        .toBuffer()
    })
    captureId = capture.id
    contentHash = capture.hash
    caseId = testCase.id

    // A committed attachment, so the package this runbook is executed against
    // holds an exhibit of another kind and its own `exhibit` entry (#1156).
    const uploads = join(tempDir, 'uploads')
    mkdirSync(uploads)
    const attachment = join(uploads, 'bundle.zip')
    writeFileSync(attachment, Buffer.from('PK\u0003\u0004 runbook attachment payload'))
    const [staged] = await uploadToStaging(testCase.id, [attachment])
    await commitStagedFiles(testCase.id, [staged.id])
    const committed = listExhibits(testCase.id).find((e) => e.kind !== 'capture')!
    exhibitId = committed.id
    exhibitNumber = committed.exhibitNumber

    // Anchors the capture's thumbnail as a Derived File (X34). No `renumber`
    // entry: the capture's Exhibit Number is on its own capture entry (X46).
    await backfillCase(testCase.id, { toolVersion: '0.1.0' })

    // A token genuinely issued over THIS capture's content hash, so step 6's
    // `-digest <contentHash>` is fed the digest the signed entry binds. The
    // committed DigiCert fixture stamps a hash no capture can reproduce, which
    // is why it cannot stand in here (see helpers/localTsa.ts).
    appendManifestEntry(caseDir, {
      type: 'timestamp',
      caseId: testCase.id,
      captureContentHash: capture.hash,
      timestamp: '2026-04-05T12:01:00.000Z',
      tsaToken: tsa!.issueToken(capture.hash).toString('base64'),
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    })

    const outputPath = join(tempDir, 'evidence.zip')
    await generateReport(
      testCase.id,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots: true,
          auditTrail: true,
          notes: false,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath
      },
      captureLifecycle
    )

    entries = readStoredZipEntries(outputPath)
    packageDir = join(tempDir, 'unpacked')
    mkdirSync(packageDir)
    unpack(entries, packageDir)
  })

  afterEach(() => {
    closeDatabase()
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  })

  /** A copy of the good package, for a test that needs to damage one. */
  const corruptedCopy = (name: string): string => {
    const dir = join(tempDir, name)
    cpSync(packageDir, dir, { recursive: true })
    return dir
  }

  /**
   * Re-exports the case through the real export path with the given options
   * and unpacks the result under `name`, for a test that needs a package
   * shaped differently from the one `beforeEach` already built (a deletion
   * or a selection scope applied after the timestamp entry above).
   */
  const exportPackage = async (
    name: string,
    {
      screenshots = true,
      ofCase = caseId,
      notes = false,
      ...options
    }: { captureIds?: string[]; screenshots?: boolean; ofCase?: string; notes?: boolean } = {}
  ): Promise<string> => {
    const outputPath = join(tempDir, `${name}.zip`)
    await generateReport(
      ofCase,
      {
        format: 'zip',
        include: {
          captures: true,
          screenshots,
          auditTrail: true,
          notes,
          annotations: 'none'
        },
        exportClass: 'evidence',
        outputPath,
        ...options
      },
      captureLifecycle
    )
    const dir = join(tempDir, name)
    unpack(readStoredZipEntries(outputPath), dir)
    return dir
  }

  /**
   * Removes rows from the unsigned index, the way anyone deleting a file from a
   * package would: leave them and step 1 reports the missing file, which is the
   * easy case. What step 6 has to catch is the tidy version of the same edit.
   */
  const dropArtifacts = (dir: string, match: (path: string) => boolean): void => {
    const path = join(dir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(path, 'utf-8')) as {
      artifacts: Array<{ path: string }>
    }
    evidence.artifacts = evidence.artifacts.filter((a) => !match(a.path))
    writeFileSync(path, JSON.stringify(evidence, null, 2))
  }

  it.skipIf(!RUNS)('executes every shell block of the generated runbook', async () => {
    // A capture with no token, after the stamped one, for the time-limit block of step 6 (#798).
    const { id } = await ingestUnstamped()
    const dir = await exportPackage('every-block')
    // The VERIFY.md this package ships, so the blocks run are the bytes it encloses.
    const blocks = extractRunbookBlocks(
      readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
    )
    // A runbook that stopped carrying executable steps would otherwise pass by
    // having nothing to run, which is the failure this file exists to close.
    expect(blocks.length).toBeGreaterThanOrEqual(8)

    const result = runRunbookBlocks(blocks, {
      cwd: dir,
      bindings: bindingsFor(dir, entries).map((binding) => ({
        ...binding,
        '<captureId>': id,
        '<entryIndex>': String(stampIndex(dir))
      }))
    })

    expect(
      result.ok,
      `${result.failedBlock ?? 'a block'} failed:\n${result.stdout}\n${result.stderr}`
    ).toBe(true)
    expect(result.executed.length).toBeGreaterThanOrEqual(blocks.length)
    // The canonical TSA proof is the one step a binary PASS never covers, so
    // assert it ran rather than trusting the aggregate exit code.
    expect(result.stdout).toContain('TOKEN OK: DigiCert, tsa-root.pem')
    expect(result.stdout).toContain('TIME LIMIT OK: ')
  })

  // #798: the block that checks the token a time limit rests on.
  describe("the runbook's time-limit block", () => {
    interface Limited {
      dir: string
      /** The capture with no token, and the index of its entry. */
      id: string
      at: number
      stamp: number
    }

    async function limited(): Promise<Limited> {
      const { id } = await ingestUnstamped()
      const dir = await exportPackage('limited')
      const at = manifestLines(dir).findIndex(
        (line) => line.type === 'capture' && line.captureId === id
      )
      return { dir, id, at, stamp: stampIndex(dir) }
    }

    /** The one block, over the capture and the entry a reader would give it. */
    function block(dir: string, capture: string, stamp: number | string): RunbookBlock[] {
      const blocks = extractRunbookBlocks(
        readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
      ).filter(({ code }) => code.includes('TIME LIMIT OK'))
      expect(blocks).toHaveLength(1)
      expect(blocks[0].placeholders).toEqual(['<captureId>', '<entryIndex>'])
      return blocks.map((found) => ({
        ...found,
        code: found.code.replace('<captureId>', capture).replace('<entryIndex>', String(stamp))
      }))
    }

    function editManifest(dir: string, edit: (lines: string[]) => string[]): void {
      const path = join(dir, 'manifest.jsonl')
      const lines = readFileSync(path, 'utf-8').trimEnd().split('\n')
      writeFileSync(path, edit(lines).join('\n') + '\n')
    }

    const FAILURES: Array<{
      name: string
      run: (limit: Limited, shell: 'sh' | 'bash') => { status: number; stdout: string }
      says: (limit: Limited) => string
    }> = [
      {
        name: 'a token over another hash',
        run: ({ dir, id, stamp }, shell) => {
          editManifest(dir, (lines) =>
            lines.map((line, index) =>
              index === stamp
                ? JSON.stringify({
                    ...JSON.parse(line),
                    tsaToken: tsa!.issueToken('f'.repeat(64)).toString('base64')
                  })
                : line
            )
          )
          return runPlain(block(dir, id, stamp), dir, shell)
        },
        says: ({ stamp }) =>
          `TIME LIMIT FAIL: the token in entry ${stamp} of manifest.jsonl does not verify: the ` +
          `token attests another hash than ${contentHash}\n`
      },
      {
        name: 'a package whose root is missing',
        run: ({ dir, id, stamp }, shell) => {
          rmSync(join(dir, PACKAGE_ROOT_FILES.tsaRoot))
          return runPlain(block(dir, id, stamp), dir, shell)
        },
        says: ({ stamp }) =>
          `TIME LIMIT NOT FULLY CHECKED: entry ${stamp} of manifest.jsonl: the token names ` +
          'DigiCert, and this package holds no tsa-root.pem that can be used\n' +
          'ROOT FAIL: tsa-root.pem is missing: Birdbrain encloses it whenever a token names ' +
          'DigiCert\n'
      },
      {
        name: 'a token that follows the capture',
        run: ({ dir, stamp }, shell) => runPlain(block(dir, captureId, stamp), dir, shell),
        says: ({ stamp }) =>
          `NO TOKEN BEFORE THE CAPTURE: entry ${stamp} of manifest.jsonl holds no token, or does ` +
          'not come before entry 0\n'
      },
      {
        name: 'an entry that holds no token',
        run: ({ dir, id }, shell) => runPlain(block(dir, id, 0), dir, shell),
        says: ({ at }) =>
          'NO TOKEN BEFORE THE CAPTURE: entry 0 of manifest.jsonl holds no token, or does not ' +
          `come before entry ${at}\n`
      },
      {
        name: 'a capture no chain holds',
        run: ({ dir, stamp }, shell) => runPlain(block(dir, 'no-such-capture', stamp), dir, shell),
        says: () => 'NO CHAIN HOLDS CAPTURE: no-such-capture\n'
      },
      {
        name: 'a chain it cannot read',
        run: ({ dir, id, stamp }, shell) => {
          editManifest(dir, (lines) => [...lines, 'not json'])
          return runPlain(block(dir, id, stamp), dir, shell)
        },
        says: ({ id }) => `CHAIN UNREADABLE: manifest.jsonl\nNO CHAIN HOLDS CAPTURE: ${id}\n`
      },
      {
        name: 'an empty chain',
        run: ({ dir, id, stamp }, shell) => {
          writeFileSync(join(dir, 'manifest.jsonl'), '')
          return runPlain(block(dir, id, stamp), dir, shell)
        },
        says: ({ id }) => `NO CHAIN HOLDS CAPTURE: ${id}\n`
      },
      {
        name: 'a package with no manifest',
        run: ({ dir, id, stamp }, shell) => {
          rmSync(join(dir, 'manifest.jsonl'))
          return runPlain(block(dir, id, stamp), dir, shell)
        },
        says: ({ id }) => `CHAIN MISSING: manifest.jsonl\nNO CHAIN HOLDS CAPTURE: ${id}\n`
      },
      {
        name: 'a folder it cannot list',
        run: ({ dir, id, stamp }, shell) => {
          const [found] = block(dir, id, stamp)
          const code = `find() { return 1; }\n${found.code.replace('ts -verify', 'ts -no-such')}`
          return runPlain([{ ...found, code }], dir, shell)
        },
        says: ({ stamp }) =>
          'CHAINS NOT LISTED: the list of chains is incomplete\n' +
          `TIME LIMIT FAIL: the token in entry ${stamp} of manifest.jsonl does not verify\n`
      }
    ]

    for (const shell of ['sh', 'bash'] as const) {
      it.skipIf(!RUNS)(`passes under ${shell} and prints the time in the token`, async () => {
        const { dir, id, at, stamp } = await limited()
        expect(stamp).toBeGreaterThan(0)
        const { status, stdout } = runPlain(block(dir, id, stamp), dir, shell)

        expect(status, stdout).toBe(0)
        const [ok, time, ...rest] = stdout.split('\n')
        expect(ok).toBe(
          `TIME LIMIT OK: entry ${at} of manifest.jsonl, for the capture, follows the token in ` +
            `entry ${stamp}`
        )
        expect(rest).toEqual([''])
        // The time the report states, which the reader compares with this one.
        const printed = new Date(time.replace('Time stamp: ', ''))
        const report = readFileSync(join(dir, PACKAGE_ROOT_FILES.report), 'utf-8')
        expect(report).toContain(
          `signed no earlier than ${printed.toISOString().replace('.000Z', 'Z')}, the time `
        )
        expect(report).toContain(`in the token of Manifest Entry #${stamp}.`)
      })

      // The token of a deleted capture has no `.tst` file, so the words below the block take it
      // from its line. They are run here as printed.
      it.skipIf(!RUNS)(
        `does not fully check a token of an unlisted service under ${shell}`,
        async () => {
          const otherTsa = createLocalTsa()
          try {
            const doomed = await ingestUnstamped('<html><body>deleted capture</body></html>')
            const token = otherTsa.issueToken(doomed.hash).toString('base64')
            const stamp = appendStamp(token, doomed.hash)
            await captureLifecycle.delete(doomed.id)
            const { id } = await ingestUnstamped()
            const dir = await exportPackage('other-authority')
            expect(stamp).toBeGreaterThan(stampIndex(dir))
            expect(readdirSync(join(dir, 'timestamps'))).toHaveLength(1)

            const [found] = block(dir, id, stamp)
            const { status, stdout } = runPlain([found], dir, shell)
            expect(status).toBe(3)
            const named = /^TIME LIMIT NOT FULLY CHECKED: entry (\d+) of (\S+): (.*)\n$/.exec(
              stdout
            )
            expect(named?.[3], stdout).toBe(UNLISTED)

            const runbook = readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
            const recipe =
              /`(jq -r '[^`]*"timestamp" and \.index == <entryIndex>[^`]*' <chain>)`/.exec(
                runbook
              )![1]
            const decode = `${recipe} | openssl base64 -d -A`
              .replace('<entryIndex>', named![1])
              .replace('<chain>', named![2])
            const taken = execFileSync(shell, ['-c', decode], { cwd: dir })
            expect(taken.toString('base64')).toBe(token)
            // Step 6c, over the decoded file, reads the certificates of its authority.
            const decoded = join(tempDir, 'decoded.tst')
            writeFileSync(decoded, taken)
            const authority = extractRunbookBlocks(runbook).filter(({ code }) =>
              code.startsWith('openssl pkcs7 ')
            )
            expect(authority).toHaveLength(1)
            const read = authority.map((command) => ({
              ...command,
              code: command.code.replace('timestamps/<token>.tst', decoded)
            }))
            expect(read[0].code).not.toBe(authority[0].code)
            expect(runPlain(read, dir, shell).stdout).toContain('Birdbrain Test')

            const root = join(tempDir, 'other-root.pem')
            writeFileSync(root, otherTsa.rootPem)
            const code = found.code.replace('\nown_root=\n', `\nown_root=${root}\n`)
            expect(code).not.toBe(found.code)
            const again = runPlain([{ ...found, code }], dir, shell)
            expect(again.status, again.stdout).toBe(0)
            expect(again.stdout).toContain('TIME LIMIT OK: ')
          } finally {
            otherTsa.dispose()
          }
        }
      )

      for (const { name, run, says } of FAILURES) {
        it.skipIf(!RUNS)(`fails on ${name} under ${shell}`, async () => {
          const limit = await limited()
          expect(run(limit, shell)).toEqual({ status: 1, stdout: says(limit) })
        })
      }
    }
  })

  it.skipIf(!RUNS)('ships verify.sh and passes it on a good package', () => {
    expect(entries.has(PACKAGE_ROOT_FILES.verifyScript)).toBe(true)

    const run = runVerifyScript(packageDir)
    expect(run.status, run.output).toBe(0)
    expect(run.output).toContain('verify.sh: PASS')
    for (const step of [1, 2, 3, 4, 5, 6]) {
      expect(run.output).toContain(`== Step ${step} -`)
    }
    expect(run.output).toContain('TSA signature verifies to tsa-root.pem')
    // A Case this installation signed throughout is one run under the enclosed
    // key (#1657), and its certification keeps the single key field.
    const last = manifestLines(packageDir).length - 1
    expect(run.output).toContain(
      `entries 0 to ${last}: ${last + 1} signed entr(ies) verified under signing-public-key.pem ` +
        `(SHA-256 ${sha256(entries.get(PACKAGE_ROOT_FILES.signingPublicKey)!)})`
    )
    expect(run.output).not.toContain('import entry')
    // #2599: what a PASS leaves the recipient to check, each stated once.
    expect(run.output.split(KEY_COMPARISON)).toHaveLength(2)
    expect(run.output.split(PASS_LIMITS)).toHaveLength(2)
    expect(run.output).not.toContain('No check here binds')
    expect(entries.get(PACKAGE_ROOT_FILES.certification)!.toString('utf-8')).toContain(
      'Signing key (SHA-256 of signing-public-key.pem)'
    )
  })

  // #1986: the Screenshots option leaves the image out of the report only, so
  // the anchored screenshot is enclosed and step 5 finds it.
  it.skipIf(!RUNS)('passes verify.sh on a package exported with screenshots off', async () => {
    const dir = await exportPackage('no-screenshots', { screenshots: false })
    const { screenshotHash } = manifestLines(dir).find(({ type }) => type === 'capture')!
    const shot = readFileSync(join(dir, screenshotPath(screenshotHash!)))
    expect(sha256(shot)).toBe(screenshotHash)

    const run = runVerifyScript(dir)
    expect(run.status, run.output).toBe(0)
    expect(run.output).toContain('verify.sh: PASS')
  })

  it.skipIf(!RUNS)('records verify.sh in the package index', () => {
    const evidence = JSON.parse(entries.get('evidence.json')!.toString('utf-8')) as {
      artifacts: Array<{ path: string; sha256: string; sizeBytes: number }>
    }
    const artifact = evidence.artifacts.find((a) => a.path === PACKAGE_ROOT_FILES.verifyScript)
    expect(artifact).toBeDefined()
    expect(artifact!.sha256).toBe(sha256(entries.get(PACKAGE_ROOT_FILES.verifyScript)!))
  })

  it.skipIf(!RUNS)('binds the committed exhibit and the capture thumbnail', () => {
    // #1156: verify.sh walks the same set the binary does — every kind of
    // exhibit, plus the derived files computed from them — so a PASS covers
    // what the package holds rather than its captures alone.
    const run = runVerifyScript(packageDir)
    expect(run.status, run.output).toBe(0)
    expect(run.output).toContain('1 exhibit(s) of other kinds bound to the signed chain')
    expect(run.output).toContain('1 derived file(s) bound to the signed chain')
    // The thumbnail's entry records what determined its bytes (#1319), so the
    // PASS above recomputed that entry's hash over the nested parameter map.
    const derivation = manifestLines(packageDir).find((line) => line.type === 'derivation')
    expect(derivation).toHaveProperty('derivationParameters.paddedRows')
  })

  // Both shipped verifiers on every package below, good and damaged. Each row
  // states what Package Verification (the binary's core) and verify.sh must
  // say, so a rule changed in one and not the other fails here. Where the two
  // differ by design, `divergence` says why, and the row fails if they stop
  // differing as well as if they start.
  interface ConformanceRow {
    name: string
    /** The package under test: a damaged copy of the good one, or a fresh export. */
    build: () => string | Promise<string>
    binary: BinaryVerdict
    script: ScriptVerdict
    /** Steps verify.sh names in its FAIL and INCOMPLETE lines, a sub-step by its id. */
    steps: Array<number | string>
    /** Substrings verify.sh's output must contain, and must not. */
    says?: string[] | (() => string[])
    saysNot?: string[]
    /** A Package Verification check, by name prefix, that must fail with this reason. */
    binaryFails?: { name: string; reason: string; only?: true }
    /** Whether VERIFY.md's export-entry block passes the package. Not run when absent. */
    block?: 'pass' | 'fail'
    /** The whole of what that block prints. */
    blockSays?: string
    divergence?: string
  }

  const setEra = (dir: string, version: number): void => {
    const path = join(dir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
    evidence.schemaVersion = version
    writeFileSync(path, JSON.stringify(evidence, null, 2))
  }

  /** A copy of the good package with its export entry removed. */
  const strippedEntryCopy = (name: string): string => {
    const dir = corruptedCopy(name)
    rmSync(join(dir, 'export-entry.json'))
    return dir
  }

  /** Writes `schemaVersion` as raw JSON text, for values JSON.stringify cannot produce. */
  const writeEraLiteral = (dir: string, literal: string): void => {
    const path = join(dir, 'evidence.json')
    const text = readFileSync(path, 'utf-8')
    writeFileSync(path, text.replace(/"schemaVersion": \d+/, `"schemaVersion": ${literal}`))
  }

  const ingestDuplicate = async (
    url: string,
    payload: string,
    timestamp: string,
    intoCase = caseId
  ) =>
    (
      await ingestMhtmlCapture({
        caseId: intoCase,
        url,
        title: 'Another Page',
        timestamp,
        stream: Readable.from([Buffer.from(payload)]) as unknown as ReadableStream<Uint8Array>,
        textContent: payload,
        headers: {},
        browserVersion: '',
        userAgent: '',
        httpStatus: 200,
        extensionVersion: '',
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
    ).capture

  /**
   * Appends a timestamp entry naming `hash`, the stamped capture's by default,
   * through the real append path, so the chain stays genuinely signed and only
   * the entry's own token is under test. Returns the entry's index.
   */
  const appendStamp = (tsaToken?: string, hash = contentHash): number =>
    appendManifestEntry(join(tempDir, 'captures', caseId), {
      type: 'timestamp',
      caseId,
      captureContentHash: hash,
      timestamp: '2026-04-05T12:04:00.000Z',
      ...(tsaToken === undefined ? {} : { tsaToken }),
      operatorId: 'op',
      operatorName: 'Test Operator',
      toolVersion: '0.1.0'
    }).index

  /**
   * A row for a timestamp entry whose tsaToken is `value`, present and not a
   * string, appended before `scope` shapes the export.
   */
  const malformedTokenRow = (
    slug: string,
    name: string,
    value: unknown,
    scope: () => Promise<{ captureIds?: string[] } | void> = async () => {}
  ): ConformanceRow => {
    let index = -1
    return {
      name,
      build: async () => {
        index = appendStamp(value as string)
        return exportPackage(`malformed-token-${slug}`, (await scope()) ?? {})
      },
      binary: 'fail',
      script: 'fail',
      steps: [6],
      says: () => [
        `FAIL [step 6] timestamp entry ${index}: its tsaToken is present but is not a string`
      ],
      binaryFails: { name: 'manifest chain', reason: 'Invalid entry shape' }
    }
  }

  // #1517: a token genuinely issued over another digest, which a stamp naming
  // an exhibit's hash can still carry.
  const refusedToken = (): Buffer => tsa!.issueToken('f'.repeat(64))
  const bindingToken = (hash: string): string => tsa!.issueToken(hash).toString('base64')

  /** An unstamped capture of its own page, for a test that decides its stamps. */
  const ingestUnstamped = (payload = '<html><body>unstamped capture</body></html>') =>
    ingestDuplicate('https://example.com/unstamped', payload, '2026-04-05T12:03:30.000Z')

  const committedHash = (): string =>
    listExhibits(caseId).find((e) => e.id === exhibitId)!.contentHash

  /** Points the unsigned index at the bytes now at `path`, or drops its row if they are gone. */
  const reindexFile = (dir: string, path: string): void => {
    dropArtifacts(dir, (listed) => listed === path)
    if (!existsSync(join(dir, path))) return
    const indexPath = join(dir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(indexPath, 'utf-8')) as {
      artifacts: Array<{ path: string; sha256: string; sizeBytes: number }>
    }
    const bytes = readFileSync(join(dir, path))
    evidence.artifacts.push({ path, sha256: sha256(bytes), sizeBytes: bytes.length })
    writeFileSync(indexPath, JSON.stringify(evidence, null, 2))
  }

  /** The package without DigiCert's root, with its index and its signature remade to match. */
  const removeAnchor = (dir: string): void => {
    rmSync(join(dir, PACKAGE_ROOT_FILES.tsaRoot), { force: true })
    reindexFile(dir, PACKAGE_ROOT_FILES.tsaRoot)
    signFiles(dir)
  }

  /** A package whose unstamped capture was given a refused token, then a binding one. */
  const refusedThenBinding = async (name: string) => {
    const { id, hash } = await ingestUnstamped()
    const refused = refusedToken()
    appendStamp(refused.toString('base64'), hash)
    const index = appendStamp(bindingToken(hash), hash)
    return { dir: await exportPackage(name), id, hash, refused, index }
  }

  /**
   * A package with a refused token and then two binding ones over one hash. The
   * serial numbers differ, so the bytes do. The first binding one is enclosed.
   */
  const refusedThenTwoBinding = async (name: string, exhibit?: { id: string; hash: string }) => {
    const { id, hash } = exhibit ?? (await ingestUnstamped())
    appendStamp(refusedToken().toString('base64'), hash)
    const first = tsa!.issueToken(hash)
    const second = tsa!.issueToken(hash)
    expect(first.equals(second)).toBe(false)
    const index = appendStamp(first.toString('base64'), hash)
    appendStamp(second.toString('base64'), hash)
    const dir = await exportPackage(name)
    expect(readFileSync(join(dir, 'timestamps', `${id}.tst`)).equals(first)).toBe(true)
    return { dir, id, hash, index, tokenSha: sha256(first) }
  }

  // A SHA-256 digest whose bytes are all printable, which asn1parse prints as text.
  const PRINTABLE_DIGEST = '41'.repeat(32)

  /** A package holding one exhibit, whose only stamp carries `tsaToken`. */
  const onlyToken = async (
    name: string,
    tsaToken: string,
    kind: 'capture' | 'exhibit' = 'capture'
  ) => {
    const { id, hash } =
      kind === 'capture' ? await ingestUnstamped() : { id: exhibitId, hash: committedHash() }
    appendStamp(tsaToken, hash)
    return { dir: await exportPackage(name, { captureIds: [id] }), id, hash }
  }

  /**
   * A row for an exhibit with signed string tokens of which none binds. The
   * selection leaves the stamped capture out, so nothing else in the package
   * needs a token.
   */
  const noBindingTokenRow = (
    name: string,
    token: (hash: string) => string,
    shape: (dir: string, id: string) => void,
    binaryReason = 'timestamp token file missing',
    kind: 'capture' | 'exhibit' = 'capture'
  ): ConformanceRow => {
    let expected = ''
    return {
      name,
      build: async () => {
        const hash =
          kind === 'capture'
            ? sha256(Buffer.from('<html><body>unstamped capture</body></html>'))
            : committedHash()
        const built = await onlyToken(name.replace(/\W+/g, '-'), token(hash), kind)
        expect(built.hash).toBe(hash)
        shape(built.dir, built.id)
        expected =
          `FAIL [step 6] ${kind} ${built.id}: no signed token attests its content hash ${hash}: ` +
          'each one that names it attests something else or cannot be read'
        return built.dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [6],
      says: () => [expected],
      saysNot: [
        'belong only to deleted or out-of-scope captures',
        'not the token of any signed timestamp entry',
        'no enclosed file holds those bytes',
        // What a shell says of a length that is no number, in dash and in bash.
        'arithmetic expression',
        'syntax error'
      ],
      binaryFails: { name: kind, reason: binaryReason }
    }
  }

  /** Guards the reading of a digest whose last byte a text dump can cut off. */
  const lastByteRow = (byte: string): ConformanceRow => ({
    name: `a content hash that ends in ${byte}`,
    build: async () => {
      let n = 0
      const page = (): string => `<html><body>page ${n}</body></html>`
      while (!sha256(Buffer.from(page())).endsWith(byte)) n++
      const { hash } = await ingestUnstamped(page())
      expect(hash.endsWith(byte)).toBe(true)
      appendStamp(bindingToken(hash), hash)
      return exportPackage(`hash-ends-in-${byte}`)
    },
    binary: 'pass',
    script: 'pass',
    steps: [],
    saysNot: ['FAIL']
  })

  const LOOSE_JSON =
    'FAIL [step 4] entry at position 1: Invalid JSON, it holds a value spelled outside the ' +
    'JSON grammar, or more than one value'

  /**
   * A copy of the good package with manifest line 1 rewritten by `respell`, and
   * the unsigned index rehashed so step 1 still passes.
   */
  const respelledCopy = (name: string, respell: (line: string) => string): string => {
    const dir = corruptedCopy(`loose-json-${name.replace(/\W+/g, '-')}`)
    const path = join(dir, 'manifest.jsonl')
    const lines = readFileSync(path, 'utf-8').split('\n')
    const respelled = respell(lines[1])
    expect(respelled).not.toBe(lines[1])
    lines[1] = respelled
    writeFileSync(path, lines.join('\n'))
    const evidencePath = join(dir, 'evidence.json')
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf-8')) as {
      artifacts: Array<{ path: string; sha256: string; sizeBytes: number }>
    }
    const bytes = readFileSync(path)
    for (const artifact of evidence.artifacts) {
      if (artifact.path !== 'manifest.jsonl') continue
      artifact.sha256 = sha256(bytes)
      artifact.sizeBytes = bytes.length
    }
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2))
    return dir
  }

  /**
   * #1922: a row for manifest line 1 respelled into text JSON.parse rejects. Step 5 fails each
   * too: the manifest is a file of the list whose Package Hash the export entry signed.
   */
  const looseJsonRow = (
    name: string,
    respell: (line: string) => string,
    steps: number[]
  ): ConformanceRow => ({
    name: `an entry line that holds ${name}`,
    build: () => respelledCopy(name, respell),
    binary: 'fail',
    script: 'fail',
    steps,
    says: [LOOSE_JSON],
    binaryFails: { name: 'manifest chain', reason: 'Invalid JSON (at index 1)' }
  })

  const ENTRY_LOOSE_JSON =
    'FAIL [step 5] export-entry.json is not valid JSON: it holds a value spelled outside the ' +
    'JSON grammar, or more than one value'
  const ENTRY_UNPARSED =
    'FAIL [step 5] export-entry.json is not valid JSON: jq cannot parse it, so its declared ' +
    'scope cannot be trusted'

  /**
   * #2088: a row for export-entry.json respelled into text JSON.parse rejects.
   * evidence.json does not list the file, so step 1 still passes.
   */
  const looseEntryRow = (
    name: string,
    respell: (entry: string) => string,
    says = ENTRY_LOOSE_JSON
  ): ConformanceRow => ({
    name: `an export entry that holds ${name}`,
    build: () => {
      const dir = corruptedCopy(`loose-entry-${name.replace(/\W+/g, '-')}`)
      const path = join(dir, 'export-entry.json')
      const entry = readFileSync(path, 'utf-8')
      const respelled = respell(entry)
      expect(respelled).not.toBe(entry)
      writeFileSync(path, respelled)
      return dir
    },
    binary: 'fail',
    script: 'fail',
    steps: [5],
    says: [says],
    binaryFails: { name: 'export entry', reason: 'export-entry.json is not valid JSON' }
  })

  /** The export entry with its index, N, spelled as `literal(N)`. */
  const entryIndexAs =
    (literal: (index: string) => string) =>
    (entry: string): string =>
      entry.replace(/"index":(\d+)(?=[,}])/, (_, index: string) => `"index":${literal(index)}`)

  // jq 1.7 reads a lowercase nan as null. jq 1.6 rejects it, so steps 2 and 6
  // fail on that line as well.
  const jqReadsNan = ((): boolean => {
    try {
      execFileSync('jq', ['empty'], { input: 'nan', stdio: ['pipe', 'ignore', 'ignore'] })
      return true
    } catch {
      return false
    }
  })()

  /** Line 1 with its index, 1, spelled as `literal`. */
  const indexAs =
    (literal: string) =>
    (line: string): string =>
      line.replace(/"index":1(?=[,}])/, `"index":${literal}`)

  /**
   * #2604: a row for a package holding one unsigned capture entry whose
   * schemaVersion is not 1. The chain holds no signature: a changed entry body
   * moves its entryHash and would break every later signed entry.
   */
  const unsignedVersionRow = (label: string, schemaVersion: unknown, says: string) => ({
    name: `an unsigned entry whose schemaVersion is ${label}`,
    build: () => {
      const dir = corruptedCopy(`unsigned-version-${label.replace(/\W+/g, '-')}`)
      dropExportEntry(dir)
      dropTimestamps(dir)
      writeManifest(dir, chainText([{ ...firstFormCapture(dir), schemaVersion }]), 1)
      return dir
    },
    binary: 'fail' as const,
    script: 'fail' as const,
    steps: [2],
    says: [
      'FAIL [step 2] entry 0 carries no signature: only an entry at schemaVersion 1 may be ' +
        `unsigned, and ${says}`
    ],
    binaryFails: { name: 'manifest chain', reason: 'Invalid entry shape (at index 0)' }
  })

  /** What both verifiers and the runbook say of an unsigned entry of another type. */
  const unsignedType = (index: number, type: string): string =>
    `FAIL [step 2] entry ${index} carries no signature: only a capture or deletion entry may be ` +
    `unsigned, and its type is "${type}"`

  /** Every entry of `dir` in an unsigned form at version 1, which only a capture ever had. */
  const everyEntryUnsigned = (dir: string): string =>
    chainText(
      readEntries(dir).map((entry) =>
        entry.type === 'capture' ? firstFormCapture(dir) : { ...entry, schemaVersion: 1 }
      )
    )

  const NO_SIGNED_ENTRY = {
    binary: 'no signed entry' as const,
    script: 'no signed entry' as const,
    steps: [],
    says: [
      '   no entry in manifest.jsonl is signed\n',
      'verify.sh: NO SIGNED ENTRY - nothing failed, but no entry in manifest.jsonl is signed, so ' +
        'anyone could have written the chain.\n',
      'verify.sh: NO SIGNED ENTRY - nothing failed, but no entry in manifest.jsonl is signed.\n' +
        'Anyone could have written this chain'
    ],
    saysNot: ['PASS', 'FAIL', 'tamper', 'alter']
  }
  const CUT_SHORT = 'entries may have been removed from the end of the chain'

  /** #2657: the last entry cut off the chain and saved, signed as it was, as the export entry. */
  const cutShortCopy = (): string => {
    const dir = corruptedCopy('cut-short')
    // The entry cut off is a timestamp, whose token file no entry would then account for.
    dropTimestamps(dir)
    const lines = readFileSync(join(dir, 'manifest.jsonl'), 'utf-8').split('\n').filter(Boolean)
    const cut = lines.pop()!
    writeManifest(dir, `${lines.join('\n')}\n`)
    writeFileSync(join(dir, PACKAGE_ROOT_FILES.exportEntry), cut)
    return dir
  }
  /** A copy of the good package whose export entry carries `change`, signed again. */
  const resignedCopy = (name: string, change: Record<string, unknown>): string => {
    const dir = corruptedCopy(name)
    resignExportEntry(dir, change)
    return dir
  }
  const skippedIndexCopy = (): string =>
    resignedCopy('skipped-index', { index: readEntries(packageDir).length + 1 })
  const workingCopyEntryCopy = (): string =>
    resignedCopy('working-copy-entry', { exportClass: 'working-copy' })

  const NO_EVIDENCE = 'the Case held no evidence at export'
  /** The package of a new Case, exported as an Operator would before any Capture. */
  const newCasePackage = (name: string): Promise<string> =>
    exportPackage(name, { ofCase: createCase({ name, description: '' }).id })
  /** The package of a Case that holds one file in the Staging Pool and nothing committed. */
  const stagingOnlyPackage = async (): Promise<string> => {
    const { id } = createCase({ name: 'Staging only', description: '' })
    const file = join(tempDir, 'uploads', 'uncommitted.zip')
    writeFileSync(file, Buffer.from('PK\u0003\u0004 never committed'))
    await uploadToStaging(id, [file])
    return exportPackage('staging-only', { ofCase: id })
  }
  let firstExportCapture = ''
  /**
   * The package of a Case with one Capture, its manifest emptied and the export
   * entry replaced by the genuine one of the Case's first, empty, export.
   */
  const emptiedToFirstExport = async (): Promise<string> => {
    const { id } = createCase({ name: 'Emptied', description: '' })
    const first = await exportPackage('emptied-first', { ofCase: id })
    firstExportCapture = (
      await ingestDuplicate(
        'https://example.com/later',
        '<html><body>captured after the first export</body></html>',
        '2026-04-05T12:10:00.000Z',
        id
      )
    ).id
    const dir = await exportPackage('emptied-second', { ofCase: id })
    writeFileSync(join(dir, 'manifest.jsonl'), '')
    reindexFile(dir, 'manifest.jsonl')
    cpSync(join(first, 'export-entry.json'), join(dir, 'export-entry.json'))
    return dir
  }
  let firstExportUpload = ''
  /** The same package of a Case whose one exhibit is an upload, which `captures` never lists. */
  const emptiedUploadOnly = async (): Promise<string> => {
    const { id } = createCase({ name: 'Emptied upload', description: '' })
    const first = await exportPackage('emptied-upload-first', { ofCase: id })
    const file = join(tempDir, 'uploads', 'only.zip')
    writeFileSync(file, Buffer.from('PK\u0003\u0004 the only exhibit'))
    const [staged] = await uploadToStaging(id, [file])
    await commitStagedFiles(id, [staged.id])
    firstExportUpload = listExhibits(id)[0].id
    const dir = await exportPackage('emptied-upload-second', { ofCase: id })
    writeFileSync(join(dir, 'manifest.jsonl'), '')
    reindexFile(dir, 'manifest.jsonl')
    cpSync(join(first, 'export-entry.json'), join(dir, 'export-entry.json'))
    const index = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf-8')) as {
      captures: unknown[]
      exhibits: Array<{ id: string }>
    }
    expect(index.captures).toEqual([])
    expect(index.exhibits.map((row) => row.id)).toEqual([firstExportUpload])
    return dir
  }
  /** That package with its index rows gone too, and its page left in the folder and in `artifacts`. */
  const rowsRemoved = async (): Promise<string> => {
    const dir = await emptiedToFirstExport()
    writeManifest(dir, '')
    const index = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf-8')) as {
      captures: unknown[]
      exhibits: unknown[]
      artifacts: Array<{ path: string }>
    }
    expect([index.captures, index.exhibits]).toEqual([[], []])
    const page = `pages/${firstExportCapture}.mhtml`
    expect(existsSync(join(dir, page))).toBe(true)
    expect(index.artifacts.map(({ path }) => path).filter((path) => path.includes('/'))).toEqual([
      page
    ])
    return dir
  }
  /** That package, its manifest holding `text`, which is no entry, instead of nothing. */
  const manifestOf = async (text: string): Promise<string> => {
    const dir = await emptiedToFirstExport()
    writeFileSync(join(dir, 'manifest.jsonl'), text)
    reindexFile(dir, 'manifest.jsonl')
    const { captures } = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf-8')) as {
      captures: Array<{ id: string }>
    }
    expect(captures.map(({ id }) => id)).toEqual([firstExportCapture])
    return dir
  }
  /** The package of an empty Case beside a lineage folder that holds no chain. */
  const emptyLineagePackage = (name: string): Promise<string> =>
    editedNoEvidence(name, (dir) =>
      mkdirSync(join(dir, LINEAGE_DIRECTORY, 'source-case'), { recursive: true })
    )
  /** What each checker adds to that line: the Case and the time the signed entry names. */
  const signedFor = (dir: string): string => {
    const { caseId: signedCase, timestamp } = JSON.parse(
      readFileSync(join(dir, 'export-entry.json'), 'utf-8')
    ) as { caseId: string; timestamp: string }
    expect(signedCase).toMatch(/^[0-9a-f-]{36}$/)
    expect(new Date(timestamp).toISOString()).toBe(timestamp)
    return `${NO_EVIDENCE}. The signed entry names Case ${signedCase} and the time ${timestamp}`
  }
  /** What verify.sh prints for such a package, with what VERIFY.md says to do with both. */
  const scriptSays = (name: string): string =>
    `   export-entry.json is the first entry of the chain: ${signedFor(join(tempDir, name))}. ` +
    'Compare both with what you were told about the Case: evidence.json is unsigned.\n'
  /** Why step 5 and the block fail a list of files that is not the one the entry signed. */
  const HASH_MISMATCH =
    'FAIL [step 5] the list of files in evidence.json does not match the Package Hash that ' +
    'export-entry.json signed, so this is not the package that entry was signed for\n'
  const HASH_MISMATCH_BLOCK =
    'PACKAGE HASH MISMATCH: the list of files in evidence.json is not the one export-entry.json signed\n'
  /** What the block prints first of a chain that holds entries. */
  const ENTRY_FOLLOWS = 'export entry follows the last line of manifest.jsonl\n'
  /** What it prints next when the Package Hash matches. */
  const FILES_SIGNED = 'export-entry.json signed the list of files in evidence.json\n'
  const editIndex = (dir: string, edit: (index: Record<string, unknown>) => void): void => {
    const path = join(dir, 'evidence.json')
    const index = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
    edit(index)
    writeFileSync(path, JSON.stringify(index, null, 2))
  }
  /** Encloses a file under each of `names`, lists it in the index and signs the new list. */
  const encloseSigned = (dir: string, names: string[]): void => {
    const bytes = Buffer.from('an enclosed file')
    for (const name of names) writeFileSync(join(dir, name), bytes)
    editIndex(dir, (index) =>
      (index.artifacts as unknown[]).push(
        ...names.map((path) => ({ path, sha256: sha256(bytes), sizeBytes: bytes.length }))
      )
    )
    signFiles(dir)
  }
  /** What every checker says of a list of files, beside entries, that the entry did not sign. */
  const LIST_CHANGED = {
    binary: 'fail',
    script: 'fail',
    steps: [5],
    says: [HASH_MISMATCH],
    binaryFails: { name: 'package hash', reason: 'does not match the packageHash', only: true },
    block: 'fail',
    blockSays: ENTRY_FOLLOWS + HASH_MISMATCH_BLOCK
  } satisfies Partial<ConformanceRow>
  const indexedCase = (dir: string): string =>
    (JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf-8')) as { case: { id: string } }).case
      .id
  /**
   * The good package with its manifest emptied, every exhibit, page and token gone from the
   * folder and the index, and `from`'s genuine first export entry in place of its own.
   */
  const emptiedWithEntryOf = (name: string, from: string): string => {
    const dir = corruptedCopy(name)
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (file.isDirectory()) rmSync(join(dir, file.name), { recursive: true })
    }
    writeManifest(dir, '')
    cpSync(join(from, 'export-entry.json'), join(dir, 'export-entry.json'))
    return dir
  }
  /** That package with the first export entry of another Case of this installation. */
  const emptiedToOtherCase = async (name: string): Promise<string> =>
    emptiedWithEntryOf(name, await newCasePackage(`${name}-other`))
  const caseMismatch = (name: string): string => {
    const signed = indexedCase(join(tempDir, `${name}-other`))
    expect(signed).not.toBe(caseId)
    return `export-entry.json names Case ${signed}, but evidence.json names Case ${caseId}`
  }
  /** The package of an empty Case whose export entry, signed again, or index has `edit`. */
  const editedNoEvidence = async (name: string, edit: (dir: string) => void): Promise<string> => {
    const dir = await newCasePackage(name)
    edit(dir)
    return dir
  }
  const withoutCaseId = (name: string): Promise<string> =>
    editedNoEvidence(name, (dir) => resignExportEntry(dir, { caseId: undefined }))
  const withoutIndexedCase = (name: string): Promise<string> =>
    editedNoEvidence(name, (dir) =>
      editIndex(dir, (index) => delete (index.case as { id?: string }).id)
    )
  /** The package of an empty Case whose signed export entry declares a selection. */
  const selectionOfNothing = (name: string, captureIds = ['c9']): Promise<string> =>
    editedNoEvidence(name, (dir) => resignExportEntry(dir, { scope: 'selection', captureIds }))

  /** The package of an empty Case whose signed export entry has `change` in its scope. */
  const noEvidenceScope = (name: string, change: Record<string, unknown>): Promise<string> =>
    editedNoEvidence(name, (dir) => resignExportEntry(dir, change))

  /** The good package with its manifest emptied, and nothing else wrong with it. */
  const emptiedCopy = (name: string, indexVersion?: number): string => {
    const dir = corruptedCopy(name)
    dropTimestamps(dir)
    writeManifest(dir, '', indexVersion)
    return dir
  }

  /** The block of the package's runbook that checks the export entry. */
  const exportEntryBlock = (): RunbookBlock => {
    const runbook = readFileSync(join(packageDir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
    const blocks = extractRunbookBlocks(runbook).filter(({ code }) =>
      code.includes('EXPORT ENTRY FAILS')
    )
    expect(blocks).toHaveLength(1)
    return blocks[0]
  }

  /** What every checker says of an empty manifest beside a signed selection. */
  const SELECTION_FAILS = {
    binary: 'fail',
    script: 'fail',
    steps: [5],
    says: [
      'FAIL [step 5] manifest.jsonl holds no entries, but export-entry.json declares a ' +
        'selection of exhibits, so entries were removed from the chain\n'
    ],
    saysNot: [NO_EVIDENCE],
    binaryFails: {
      name: 'export entry',
      reason:
        'manifest.jsonl holds no entries, but export-entry.json declares a selection of ' +
        'exhibits, so entries were removed from the chain'
    },
    block: 'fail',
    blockSays:
      'CHAIN EMPTY: manifest.jsonl, but export-entry.json declares a selection of exhibits\n'
  } satisfies Partial<ConformanceRow>

  const SCOPE_FAILS = {
    binary: 'fail',
    script: 'fail',
    steps: [5],
    says: [
      'FAIL [step 5] export-entry.json holds a scope or captureIds that no export of a whole ' +
        'Case writes, so nothing signed says that this Case held no evidence\n'
    ],
    saysNot: [NO_EVIDENCE],
    block: 'fail',
    blockSays:
      'EXPORT ENTRY FAILS: export-entry.json holds a scope or captureIds that no export of a ' +
      'whole Case writes\n'
  } satisfies Partial<ConformanceRow>

  const CONFORMANCE: ConformanceRow[] = [
    {
      name: 'the good package',
      build: () => packageDir,
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: ['verify.sh: PASS']
    },
    // Documents with no signed entry of their own. Each file matches its own row of the unsigned
    // index, so only the Package Hash the export entry signed can fail these packages.
    {
      name: 'a report edited after the export, with its index row corrected',
      build: () => {
        const dir = corruptedCopy('edited-report')
        const path = join(dir, 'report.html')
        writeFileSync(path, readFileSync(path, 'utf-8').replaceAll('Evidence Page', 'Other Page'))
        reindexFile(dir, 'report.html')
        return dir
      },
      ...LIST_CHANGED
    },
    {
      name: 'a certification removed after the export, with its index row',
      build: () => {
        const dir = corruptedCopy('no-certification')
        rmSync(join(dir, 'certification.html'))
        dropArtifacts(dir, (path) => path === 'certification.html')
        return dir
      },
      ...LIST_CHANGED
    },
    {
      name: 'the documents of an earlier export of the same Case',
      build: async () => {
        await ingestUnstamped()
        const dir = await exportPackage('earlier-documents')
        for (const file of ['report.html', 'certification.html']) {
          cpSync(join(packageDir, file), join(dir, file))
          reindexFile(dir, file)
        }
        return dir
      },
      ...LIST_CHANGED
    },
    {
      // Self-describing means self-checking: step 1 re-hashes the script along
      // with everything else, so an edited verify.sh fails the package it claims
      // to verify instead of quietly reporting on its own terms.
      name: 'an edited verify.sh',
      build: () => {
        const dir = corruptedCopy('edited-script')
        const path = join(dir, PACKAGE_ROOT_FILES.verifyScript)
        writeFileSync(path, `${readFileSync(path, 'utf-8')}\n# edited after packaging\n`)
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [1]
    },
    {
      name: 'a substituted page',
      build: () => {
        const dir = corruptedCopy('corrupt-page')
        writeFileSync(join(dir, 'pages', `${captureId}.mhtml`), '<html>substituted</html>')
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [1, 5],
      says: ['does not match the contentHash in its signed entry', 'verify.sh: FAIL']
    },
    {
      name: 'a substituted exhibit',
      build: () => {
        const dir = corruptedCopy('corrupt-exhibit')
        writeFileSync(join(dir, 'attachments', `${exhibitId}.zip`), 'substituted attachment')
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [1, 5],
      says: () => [
        `Exhibit ${exhibitNumber}:`,
        'does not match the contentHash in its signed entry'
      ]
    },
    {
      // AC 2's wording, the same in both shipped verifiers: a Derived File has no
      // number of its own (X31), so it is cited by its parent's and its
      // derivation. The parent Capture's number comes off its capture entry.
      name: 'a substituted derived file',
      build: () => {
        const dir = corruptedCopy('corrupt-derived')
        writeFileSync(join(dir, 'pages', `${captureId}_thumb.jpg`), 'substituted thumbnail')
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [1, 5],
      says: ['Exhibit 1, derivation thumbnail', 'does not match the outputHash in its signed entry']
    },
    {
      // #1156 round 4: the states that reach a Derived File are anchored and
      // enclosed (the good package), anchored with its bytes gone, named by no
      // entry, and named over a chain that does not verify. The export stops
      // on bytes it cannot read (#2225), so this package lost the file and its
      // index rows after it was written.
      name: 'a derived file whose bytes are gone',
      build: () => {
        const dir = corruptedCopy('lost-derived')
        const thumbPath = `pages/${captureId}_thumb.jpg`
        rmSync(join(dir, thumbPath))
        dropArtifacts(dir, (path) => path === thumbPath)
        const evidencePath = join(dir, 'evidence.json')
        const evidence = JSON.parse(readFileSync(evidencePath, 'utf-8')) as {
          exhibits: Array<{ id: string; derivedFiles: unknown[] }>
        }
        evidence.exhibits.find((e) => e.id === captureId)!.derivedFiles = []
        writeFileSync(evidencePath, JSON.stringify(evidence, null, 2))
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: [
        'Exhibit 1, derivation thumbnail',
        'is missing and nothing signed accounts for its absence'
      ],
      binaryFails: { name: 'derivation thumbnail', reason: 'is missing from the package' }
    },
    {
      // Held back, so neither verifier has anything to say about it. Before the
      // fix the binary FAILed this package and verify.sh PASSed it.
      name: 'a derived file no entry names',
      build: async () => {
        const attachment = listExhibits(caseId).find((e) => e.kind !== 'capture')!
        const unanchored = seedUnanchoredDerivedFile(tempDir, caseId, attachment.id)
        rmSync(join(tempDir, 'captures', unanchored.storedPath))
        return exportPackage('no-entry-derived')
      },
      binary: 'pass',
      script: 'pass',
      steps: []
    },
    {
      name: 'an edited entry body',
      build: () => {
        const dir = corruptedCopy('corrupt-body')
        const lines = readFileSync(join(dir, 'manifest.jsonl'), 'utf-8').split('\n')
        const edited = JSON.parse(lines[0]) as Record<string, unknown>
        edited.url = 'https://substituted.example/page'
        lines[0] = JSON.stringify(edited)
        writeFileSync(join(dir, 'manifest.jsonl'), lines.join('\n'))
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [1, 3],
      says: ['does not hash to its own entryHash']
    },
    {
      name: 'a signed entry whose signature was removed',
      build: () => {
        const dir = corruptedCopy('removed-signature')
        const lines = readFileSync(join(dir, 'manifest.jsonl'), 'utf-8').split('\n')
        const entry = JSON.parse(lines[1]) as Record<string, unknown>
        delete entry.signature
        lines[1] = JSON.stringify(entry)
        writeFileSync(join(dir, 'manifest.jsonl'), lines.join('\n'))
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [1, 2],
      says: [
        'unsigned but follows a signed entry',
        'needs no private key, so the package fails',
        '1 entr(ies) carry no signature, so step 2 does not cover them'
      ],
      saysNot: ['tampering']
    },
    {
      // #2604. The entry's own hash holds, since it leaves the signature out,
      // so the chain and the signed export entry still verify.
      name: 'entry 0 at schemaVersion 2 with its signature removed',
      build: () => {
        const dir = corruptedCopy('unsigned-first-entry')
        const bodies = readEntries(dir)
        bodies[0] = { ...firstFormCapture(dir), schemaVersion: 2 }
        dropExportEntry(dir)
        writeManifest(
          dir,
          chainText(bodies, (body) => body !== bodies[0]),
          1
        )
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [2],
      says: [
        'FAIL [step 2] entry 0 carries no signature: only an entry at schemaVersion 1 may be ' +
          'unsigned, and its schemaVersion is 2'
      ],
      binaryFails: { name: 'manifest chain', reason: 'Invalid signature (at index 0)' }
    },
    {
      name: 'every signature removed at schemaVersion 2',
      build: () => {
        const dir = corruptedCopy('unsigned-throughout')
        const bodies = [
          firstFormCapture(dir),
          ...readEntries(dir).filter(({ type }) => type === 'timestamp')
        ].map((body) => ({ ...body, schemaVersion: 2 }))
        expect(bodies).toHaveLength(2)
        dropExportEntry(dir)
        writeManifest(dir, chainText(bodies), 1)
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [2],
      says: [0, 1].map(
        (index) =>
          `FAIL [step 2] entry ${index} carries no signature: only an entry at schemaVersion 1 ` +
          'may be unsigned, and its schemaVersion is 2'
      ),
      binaryFails: { name: 'manifest chain', reason: 'Invalid signature (at index 0)' }
    },
    unsignedVersionRow('absent', undefined, 'it states no schemaVersion'),
    unsignedVersionRow('a string', '1', 'its schemaVersion is "1"'),
    unsignedVersionRow('0', 0, 'its schemaVersion is 0'),
    unsignedVersionRow('fractional', 1.5, 'its schemaVersion is 1.5'),
    {
      // Control: a Case begun before entries were signed and continued after.
      name: 'entries at schemaVersion 1 followed by signed ones',
      build: () => {
        const dir = corruptedCopy('signed-later')
        const bodies = readEntries(dir)
        bodies[0] = firstFormCapture(dir)
        dropExportEntry(dir)
        writeManifest(
          dir,
          chainText(bodies, (body) => body !== bodies[0]),
          1
        )
        return dir
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: ['verify.sh: PASS', '1 entr(ies) carry no signature, so step 2 does not cover them'],
      saysNot: ['FAIL', 'is signed']
    },
    // #2614's table: what someone without the signing key can do to a package.
    {
      name: 'only the capture entry, unsigned at version 1 with its page, URL and time replaced',
      build: () => {
        const dir = corruptedCopy('forged-unsigned-capture')
        forgeUnsignedCapture(dir)
        return dir
      },
      ...NO_SIGNED_ENTRY
    },
    {
      name: 'that capture entry with the original page and its unsigned token entry kept',
      build: () => {
        const dir = corruptedCopy('forged-with-token')
        const capture = { ...firstFormCapture(dir), url: 'https://forged.example/page' }
        const [stamp] = readEntries(dir).filter(({ type }) => type === 'timestamp')
        dropExportEntry(dir)
        writeManifest(dir, chainText([capture, { ...stamp, schemaVersion: 1 }]), 1)
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [2],
      says: [unsignedType(1, 'timestamp')],
      binaryFails: { name: 'manifest chain', reason: 'Invalid entry shape (at index 1)' }
    },
    {
      name: 'every entry rewritten unsigned at version 1 with the export entry removed',
      build: () => {
        const dir = corruptedCopy('rewritten-unsigned')
        dropExportEntry(dir)
        writeManifest(dir, everyEntryUnsigned(dir), 1)
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [2],
      says: () =>
        readEntries(packageDir).flatMap(({ type }, index) =>
          type === 'capture' ? [] : [unsignedType(index, type as string)]
        ),
      binaryFails: { name: 'manifest chain', reason: 'Invalid entry shape (at index 1)' }
    },
    {
      name: 'every entry rewritten unsigned at version 1 with the export entry kept',
      build: () => {
        const dir = corruptedCopy('rewritten-unsigned-entry-kept')
        writeManifest(dir, everyEntryUnsigned(dir))
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [2, 5],
      binaryFails: { name: 'export entry', reason: 'prevHash does not match' }
    },
    {
      // Every signature holds, so only the text can say what may be missing.
      name: 'a signed chain with its last entry cut off and the export entry removed',
      build: () => {
        const dir = corruptedCopy('cut-short')
        const lines = readFileSync(join(dir, 'manifest.jsonl'), 'utf-8').split('\n').filter(Boolean)
        expect(JSON.parse(lines.pop()!)).toMatchObject({ type: 'timestamp' })
        dropExportEntry(dir)
        dropTimestamps(dir)
        writeManifest(dir, `${lines.join('\n')}\n`, 1)
        return dir
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: ['verify.sh: PASS', CUT_SHORT],
      saysNot: ['FAIL']
    },
    {
      // A forger can copy this shape, so it gets the forged package's result.
      name: 'a genuine package from before entries were signed',
      build: () => {
        const dir = corruptedCopy('pre-signing')
        makePreSigningPackage(dir)
        return dir
      },
      ...NO_SIGNED_ENTRY
    },
    {
      // The export entry's signature covers the last entryHash, and so the chain.
      name: 'an unsigned chain that a signed export entry binds',
      build: () => {
        const dir = corruptedCopy('unsigned-but-sealed')
        dropTimestamps(dir)
        writeManifest(dir, chainText([firstFormCapture(dir)]))
        relinkExportEntry(dir)
        return dir
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: ['verify.sh: PASS', '   no entry in manifest.jsonl is signed\n'],
      saysNot: ['FAIL', 'NO SIGNED ENTRY']
    },
    {
      // read drops a NUL byte, so steps 2 to 4 once verified the line, and jq
      // stops at it, so steps 5 and 6 read nothing after it. With an exhibit
      // substituted and the tokens stripped, this package once passed.
      name: 'a substituted exhibit behind a NUL byte, with the tokens stripped',
      build: () => {
        const dir = corruptedCopy('nul-byte-entry')
        writeFileSync(join(dir, 'attachments', `${exhibitId}.zip`), 'substituted attachment')
        rmSync(join(dir, 'timestamps'), { recursive: true, force: true })
        dropArtifacts(dir, (path) => path.startsWith('timestamps/'))
        const path = join(dir, 'manifest.jsonl')
        const lines = readFileSync(path, 'utf-8').split('\n')
        lines[1] = `{\u0000${lines[1].slice(1)}`
        writeFileSync(path, lines.join('\n'))
        const evidencePath = join(dir, 'evidence.json')
        const evidence = JSON.parse(readFileSync(evidencePath, 'utf-8')) as {
          artifacts: Array<{ path: string; sha256: string }>
        }
        for (const artifact of evidence.artifacts) {
          if (artifact.path === 'manifest.jsonl' || artifact.path.startsWith('attachments/')) {
            artifact.sha256 = sha256(readFileSync(join(dir, artifact.path)))
          }
        }
        writeFileSync(evidencePath, JSON.stringify(evidence, null, 2))
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [4, 5],
      says: ['entry at position 1: Invalid JSON, it holds a NUL byte'],
      saysNot: ['PASS'],
      binaryFails: { name: 'manifest chain', reason: 'Invalid JSON (at index 1)' }
    },
    {
      // jq skips a byte-order mark at the start of its input, so a per-line
      // read accepts the line, and stops at one in the middle of a file, so
      // step 5 once read nothing after it. JSON.parse rejects the line.
      name: 'an entry line that begins with a byte-order mark',
      build: () => {
        const dir = corruptedCopy('bom-led-entry')
        const path = join(dir, 'manifest.jsonl')
        const lines = readFileSync(path, 'utf-8').split('\n')
        lines[1] = `\ufeff${lines[1]}`
        writeFileSync(path, lines.join('\n'))
        return dir
      },
      binary: 'fail',
      script: 'fail',
      // Steps 5 and 6 read the copy jq wrote of the file, which stops at the
      // mark and is reported INCOMPLETE; step 6 then finds a token no entry
      // in that copy names. Step 4 has already failed.
      steps: [1, 4, 6],
      says: ['entry at position 1: Invalid JSON, it begins with a byte-order mark'],
      binaryFails: { name: 'manifest chain', reason: 'Invalid JSON (at index 1)' }
    },
    // #1922: jq 1.7 reads each spelling below and JSON.parse rejects it. jq also
    // recomputes the entryHash from its own reading, so a spelling that reads
    // as 1 leaves the line's hash and signature verifying, and before the fix
    // verify.sh passed a package the binary failed.
    ...['01', '+1', '1.'].map((literal) =>
      looseJsonRow(`the index 1 spelled ${literal}`, indexAs(literal), [4, 5])
    ),
    // These read as another value, so the recomputed entryHash no longer
    // matches either.
    ...['00', '-01', '01.5', '.5', '1.e5', 'NaN', '-nan', 'Infinity', 'infinity', '-Infinity'].map(
      (literal) => looseJsonRow(`the index spelled ${literal}`, indexAs(literal), [3, 4, 5])
    ),
    looseJsonRow('the index spelled nan', indexAs('nan'), jqReadsNan ? [3, 4, 5] : [2, 3, 4, 5, 6]),
    // Every field read of this line yields two values, so steps 2 and 3 fail too.
    looseJsonRow('a second value after the first', (line) => `${line}{"b":2}`, [2, 3, 4, 5]),
    {
      // A line of JSON whitespace holds no value, so step 4 fails it on its
      // index and never names its spelling. Inserting it also changes the
      // index the signed export entry hashes, and moves the position step 5
      // expects that entry at.
      name: 'a line of spaces and a tab between two entries',
      build: () => respelledCopy('spaces', (line) => `${line}\n \t `),
      binary: 'fail',
      script: 'fail',
      steps: [2, 3, 4, 5],
      says: ['FAIL [step 4] entry at position 2 declares index , so the chain is not contiguous'],
      saysNot: ['Invalid JSON'],
      binaryFails: {
        name: 'package hash',
        reason: 'does not match the packageHash in the signed export entry'
      }
    },
    {
      // The same spellings inside a string are text to both verifiers.
      name: 'an entry whose strings hold 01, +1, .5, NaN and Infinity as text',
      build: async () => {
        appendManifestEntry(join(tempDir, 'captures', caseId), {
          type: 'timestamp',
          caseId,
          captureContentHash: contentHash,
          timestamp: '2026-04-05T12:04:00.000Z',
          operatorId: 'op',
          operatorName: 'Operator "01" +1 .5 NaN Infinity -nan 1.e5 {}{} \\',
          toolVersion: '0.1.0'
        })
        const dir = await exportPackage('loose-spellings-as-text')
        expect(readFileSync(join(dir, 'manifest.jsonl'), 'utf-8')).toContain(
          '"Operator \\"01\\" +1 .5 NaN Infinity -nan 1.e5 {}{} \\\\"'
        )
        return dir
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      saysNot: ['FAIL']
    },
    // #2088: jq reads 0N, +N and N. as N, so the export entry's hash and
    // signature still verified, and before the fix verify.sh passed a package
    // the binary failed.
    ...(
      [
        ['with a leading zero', (index: string) => `0${index}`],
        ['with a plus sign', (index: string) => `+${index}`],
        ['with a trailing point', (index: string) => `${index}.`]
      ] as const
    ).map(([label, literal]) => looseEntryRow(`its index spelled ${label}`, entryIndexAs(literal))),
    // jq reads these as another value, or two, so the entry already failed
    // before the fix, under the message that it does not verify.
    ...['NaN', 'Infinity'].map((literal) =>
      looseEntryRow(
        `its index spelled ${literal}`,
        entryIndexAs(() => literal)
      )
    ),
    looseEntryRow('a second value after the first', (entry) => `${entry.trimEnd()}{"b":2}`),
    // Step 5 reads the entry with its newlines deleted and its NUL bytes
    // dropped, so each of these read as the signed entry. jq skips the mark.
    looseEntryRow('a newline inside true', (entry) => entry.replace(':true', ':tru\ne')),
    looseEntryRow('a NUL byte after its opening brace', (entry) => `{\u0000${entry.slice(1)}`),
    looseEntryRow('a leading byte-order mark', (entry) => `\ufeff${entry}`),
    // The spelling check counts one value in each, and jq prints every field
    // step 5 reads before it stops at the stray character, so before the jq
    // parse check verify.sh passed these.
    ...(
      [
        ['a closing brace', '}'],
        ['a closing bracket', ']'],
        ['a comma', ',']
      ] as const
    ).map(([label, stray]) =>
      looseEntryRow(
        `${label} after the record`,
        (entry) => `${entry.trimEnd()}${stray}`,
        ENTRY_UNPARSED
      )
    ),
    {
      // JSON.parse reads a newline between two tokens as whitespace.
      name: 'an export entry with a newline after its opening brace',
      build: () => {
        const dir = corruptedCopy('entry-newline-between-tokens')
        const path = join(dir, 'export-entry.json')
        writeFileSync(path, `{\n${readFileSync(path, 'utf-8').slice(1)}`)
        return dir
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      saysNot: ['FAIL']
    },
    {
      name: 'an export entry whose strings hold its loose spellings and stray characters as text',
      build: async () => {
        updateSettings({ operatorName: 'Operator "04" +4 4. NaN Infinity \ufeff {}{} } ] ,' })
        const dir = await exportPackage('loose-entry-spellings-as-text')
        expect(readFileSync(join(dir, 'export-entry.json'), 'utf-8')).toContain(
          '"operatorName":"Operator \\"04\\" +4 4. NaN Infinity \ufeff {}{} } ] ,"'
        )
        return dir
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      saysNot: ['FAIL']
    },
    {
      // A shell `read` loop skips a last line with no newline after it, and
      // step 5 reads the manifest with jq, which does not. A deletion signed by
      // a key the package does not enclose, written that way, once reached
      // step 5 without steps 2 to 4 reading it.
      name: 'a forged entry written as the last line with no newline',
      build: () => {
        const dir = corruptedCopy('unterminated-forgery')
        const path = join(dir, 'manifest.jsonl')
        const lines = readFileSync(path, 'utf-8').split('\n').filter(Boolean)
        const last = JSON.parse(lines.at(-1)!) as Record<string, unknown>
        const body = {
          type: 'deletion',
          caseId,
          captureId,
          contentHash,
          timestamp: '2026-04-05T12:02:00.000Z',
          operatorId: 'op',
          operatorName: 'Test Operator',
          toolVersion: '0.1.0',
          schemaVersion: last.schemaVersion,
          index: lines.length,
          prevHash: last.entryHash
        }
        const entryHash = sha256(Buffer.from(canonicalStringify(body)))
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
        const signature = createSign('sha256').update(entryHash).sign(privateKey, 'base64')
        writeFileSync(
          path,
          [...lines, JSON.stringify({ ...body, entryHash, signature })].join('\n')
        )
        return dir
      },
      binary: 'fail',
      script: 'fail',
      // Step 5 also fails export-entry.json, which names the head before it.
      steps: [1, 2, 5],
      says: ['signature does not verify under signing-public-key.pem'],
      binaryFails: { name: 'manifest chain', reason: 'Invalid signature' }
    },
    {
      // The attack step 6a warns about: anyone who can rewrite the package can
      // swap the convenience root. The token is untouched and still byte-bound to
      // its signed entry, so only `openssl ts -verify` catches this.
      name: 'a swapped TSA anchor',
      build: () => {
        const dir = corruptedCopy('swapped-anchor')
        const other = createLocalTsa()
        try {
          writeFileSync(join(dir, 'tsa-root.pem'), other.rootPem)
        } finally {
          other.dispose()
        }
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [1, 6],
      says: [
        'FAIL [step 6] tsa-root.pem is not the root of DigiCert that Birdbrain encloses: its ' +
          'SHA-256 is ',
        'not fully checked: the token names DigiCert, and this package holds no tsa-root.pem ' +
          'that can be used'
      ]
    },
    {
      // Genuinely issued over the right imprint, by an authority the chain never
      // named. A digest match is not provenance.
      name: 'a token no signed entry accounts for',
      build: () => {
        const dir = corruptedCopy('unbound-token')
        const tokenPath = [...entries.keys()].find((name) => name.startsWith('timestamps/'))!
        const other = createLocalTsa()
        try {
          writeFileSync(join(dir, tokenPath), other.issueToken(contentHash))
        } finally {
          other.dispose()
        }
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [1, 6],
      says: ['not the token of any signed timestamp entry']
    },
    {
      // The strip attack: delete the tokens AND their rows from the unsigned
      // index, so step 1 is silent. Nothing on disk then says a trusted time was
      // ever claimed — only the signed manifest does, which is why step 6 has to
      // take its work set from there rather than from `timestamps/`.
      name: 'tokens the signed manifest carries, stripped',
      build: () => {
        const dir = corruptedCopy('stripped-tokens')
        rmSync(join(dir, 'timestamps'), { recursive: true, force: true })
        dropArtifacts(dir, (path) => path.startsWith('timestamps/'))
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [5, 6],
      says: ['no enclosed file holds those bytes'],
      saysNot: ['PASS']
    },
    {
      // Deletion never removes the capture's earlier manifest entries, so the
      // signed chain still carries a `timestamp` entry for this content hash —
      // but the deletion means no page, screenshot or token for it is ever
      // packaged again. Step 6's required work set has to know that, the same
      // way step 5 already does for the page and screenshot.
      name: 'an export after the timestamped capture was deleted',
      build: async () => {
        await captureLifecycle.delete(captureId)
        return exportPackage('post-deletion')
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: ['expected absent', 'only for captures this package does not enclose'],
      saysNot: ['FAIL', 'The signed chain carries no']
    },
    {
      // Timestamp entries are keyed by content hash alone, so an exemption keyed
      // on the deleted duplicate's hash would also exempt the live capture.
      name: 'a stripped live token whose content hash a deleted capture shares',
      build: async () => {
        const payload = '<html><body>Runbook execution evidence</body></html>'
        const duplicate = await ingestDuplicate(
          'https://example.com/evidence-again',
          payload,
          '2026-04-05T12:03:00.000Z'
        )
        expect(duplicate.hash).toBe(contentHash)
        await captureLifecycle.delete(duplicate.id)
        const dir = await exportPackage('shared-hash-stripped')
        rmSync(join(dir, 'timestamps'), { recursive: true, force: true })
        dropArtifacts(dir, (path) => path.startsWith('timestamps/'))
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [5, 6],
      says: () => [`FAIL [step 6] capture ${captureId}`, 'no enclosed file holds those bytes'],
      saysNot: ['PASS']
    },
    {
      // Selects only the untimestamped capture, so the timestamped one's page,
      // screenshot AND signed token are all legitimately unenclosed.
      name: 'a selection that excludes the timestamped capture',
      build: async () => {
        const other = await ingestDuplicate(
          'https://example.com/other',
          '<html><body>second, unselected capture</body></html>',
          '2026-04-05T12:02:00.000Z'
        )
        return exportPackage('selection-scoped', { captureIds: [other.id] })
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: ['outside the signed export selection'],
      saysNot: ['FAIL']
    },
    // #1725. Package Verification rejects a timestamp entry whose tsaToken is
    // present and not a string, null included, as a malformed entry. The
    // script once skipped it as carrying no token and passed the package.
    malformedTokenRow('number', 'a signed timestamp entry whose tsaToken is a number', 7),
    malformedTokenRow('null', 'a signed timestamp entry whose tsaToken is null', null),
    // The malformed entry fails its chain whatever the scope, so neither a
    // deletion nor a selection that leaves the capture's token expected absent
    // excuses it.
    malformedTokenRow(
      'deleted',
      'a tsaToken that is a number, on a capture deleted before the export',
      7,
      async () => {
        await captureLifecycle.delete(captureId)
      }
    ),
    malformedTokenRow(
      'selection',
      'a tsaToken that is a number, on a capture outside the export selection',
      7,
      async () => {
        const other = await ingestDuplicate(
          'https://example.com/other',
          '<html><body>second, unselected capture</body></html>',
          '2026-04-05T12:05:00.000Z'
        )
        return { captureIds: [other.id] }
      }
    ),
    {
      // A stamp with no token at all makes no trusted-time claim, as before.
      name: 'a signed timestamp entry with no tsaToken',
      build: () => {
        appendStamp()
        return exportPackage('tokenless-stamp')
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      saysNot: ['FAIL']
    },
    {
      // #587: neither a pass nor a failure of this package, and exit 0 would report it
      // as the former. A forged token under a name of its own gives the same.
      name: 'a token of a service whose root no package encloses',
      build: async () => {
        const { hash } = await ingestUnstamped()
        const other = createLocalTsa()
        try {
          appendStamp(other.issueToken(hash).toString('base64'), hash)
        } finally {
          other.dispose()
        }
        return exportPackage('unlisted-service')
      },
      binary: 'pass',
      script: 'incomplete',
      steps: [6],
      says: ['verify.sh: INCOMPLETE', `not fully checked: ${UNLISTED}`],
      saysNot: ['PASS', 'FAIL'],
      divergence: 'Package Verification checks no signature of an authority, so it needs no anchor'
    },
    {
      name: 'a root removed, with the index and the signature over it remade',
      build: () => {
        const dir = corruptedCopy('no-anchor')
        removeAnchor(dir)
        return dir
      },
      binary: 'pass',
      script: 'fail',
      steps: [6],
      says: [
        'FAIL [step 6] tsa-root.pem is missing: Birdbrain encloses it whenever a token names ' +
          'DigiCert',
        'INCOMPLETE [step 6]'
      ],
      divergence: 'Package Verification checks no signature of an authority, so it needs no anchor'
    },
    {
      name: 'a TSA anchor removed after the export, with its index row',
      build: () => {
        const dir = corruptedCopy('anchor-removed')
        rmSync(join(dir, 'tsa-root.pem'))
        dropArtifacts(dir, (path) => path === 'tsa-root.pem')
        return dir
      },
      ...LIST_CHANGED,
      steps: [5, 6]
    },
    // #1517: both verifiers once took the first token naming an exhibit's hash,
    // where the packager encloses the first one that attests it.
    ...(['capture', 'committed exhibit'] as const).flatMap((kind): ConformanceRow[] => {
      const row = (name: string, ahead: () => string[]): ConformanceRow => {
        let verified = ''
        return {
          name: `${name}, on a ${kind}`,
          build: async () => {
            const { id, hash } =
              kind === 'capture'
                ? await ingestUnstamped()
                : { id: exhibitId, hash: committedHash() }
            for (const token of ahead()) appendStamp(token, hash)
            appendStamp(bindingToken(hash), hash)
            verified = `timestamps/${id}.tst: TSA signature verifies to tsa-root.pem over imprint ${hash}`
            return exportPackage(`${name}-${kind}`.replace(/\W+/g, '-'))
          },
          binary: 'pass',
          script: 'pass',
          steps: [],
          says: () => [verified],
          saysNot: ['FAIL']
        }
      }
      return [
        row('a refused token ahead of the binding one', () => [refusedToken().toString('base64')]),
        // Bytes asn1parse rejects, a string that decodes to nothing, an empty
        // string, and a DER SEQUENCE that holds no digest.
        row('an unreadable token ahead of the binding one', () => [
          Buffer.from('not a timestamp token').toString('base64'),
          '@@@@',
          '',
          Buffer.from('3003020101', 'hex').toString('base64')
        ])
      ]
    }),
    {
      name: 'a refused token ahead of the binding one, with no enclosed anchor',
      build: async () => {
        const { dir } = await refusedThenBinding('refused-first-no-anchor')
        removeAnchor(dir)
        return dir
      },
      binary: 'pass',
      script: 'fail',
      steps: [6],
      says: ['tsa-root.pem is missing'],
      saysNot: ['no signed token attests'],
      divergence: 'Package Verification checks no signature of an authority, so it needs no anchor'
    },
    {
      // A rule that picked the token whose bytes are enclosed would take the
      // refused one here, and with no anchor nothing after it would object.
      name: 'a binding token replaced by the refused one',
      build: async () => {
        const { dir, id, refused } = await refusedThenBinding('binding-replaced')
        const path = `timestamps/${id}.tst`
        expect(readFileSync(join(dir, path)).equals(refused)).toBe(false)
        writeFileSync(join(dir, path), refused)
        reindexFile(dir, path)
        removeAnchor(dir)
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [6],
      says: ['no enclosed file holds those bytes'],
      binaryFails: {
        name: 'capture',
        reason: 'timestamp token does not match the signed manifest'
      }
    },
    noBindingTokenRow(
      'an exhibit whose only signed token attests another digest',
      () => refusedToken().toString('base64'),
      (dir) => {
        writeFileSync(join(dir, PACKAGE_ROOT_FILES.tsaRoot), tsa!.rootPem)
        reindexFile(dir, PACKAGE_ROOT_FILES.tsaRoot)
      }
    ),
    noBindingTokenRow(
      'an exhibit whose only signed token attests another digest, with no enclosed anchor',
      () => refusedToken().toString('base64'),
      removeAnchor
    ),
    noBindingTokenRow(
      'an exhibit whose only signed token attests another digest and is enclosed, with no anchor',
      () => refusedToken().toString('base64'),
      (dir, id) => {
        const stamp = manifestLines(dir).filter(({ type }) => type === 'timestamp')
        const path = `timestamps/${id}.tst`
        mkdirSync(join(dir, 'timestamps'), { recursive: true })
        writeFileSync(join(dir, path), Buffer.from(stamp[stamp.length - 1].tsaToken!, 'base64'))
        reindexFile(dir, path)
        removeAnchor(dir)
      },
      'timestamp imprint does not bind this capture'
    ),
    noBindingTokenRow(
      'an exhibit whose only signed token is an empty string',
      () => '',
      () => {}
    ),
    // The script keeps one token per line, and the schema lets a tsaToken hold
    // any string: what follows a line break is never a token of its own.
    noBindingTokenRow(
      'a token string whose second line spells a binding record',
      (hash) => `AAAA\n${hash} ${bindingToken(hash)}`,
      () => {}
    ),
    {
      name: 'a binding token wrapped over several lines',
      build: async () => {
        const { hash } = await ingestUnstamped()
        appendStamp(bindingToken(hash).replace(/(.{64})/g, '$1\r\n'), hash)
        return exportPackage('wrapped-token')
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      saysNot: ['FAIL']
    },
    {
      // asn1parse fails on the tail; the package verifier and openssl ts read past it.
      name: 'a binding token with bytes after its end',
      build: async () => {
        const { hash } = await ingestUnstamped()
        const tailed = Buffer.concat([tsa!.issueToken(hash), Buffer.from('\n')])
        appendStamp(tailed.toString('base64'), hash)
        return exportPackage('tailed-token')
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      saysNot: ['FAIL']
    },
    // What is read past is a tail and never a missing end, with or without
    // bytes standing where the end was.
    noBindingTokenRow(
      'an exhibit whose only signed token is cut short',
      (hash) => tsa!.issueToken(hash).subarray(0, 1000).toString('base64'),
      () => {}
    ),
    noBindingTokenRow(
      'an exhibit whose only signed token is cut short and filled with zeros',
      (hash) => {
        const token = tsa!.issueToken(hash)
        // Zeros read as empty values, two bytes each, so not every cut stops asn1parse.
        const cuts = Array.from({ length: 800 }, (_, i) => Buffer.from(token).fill(0, 600 + i))
        const parses = (input: Buffer): boolean => {
          const args = ['asn1parse', '-inform', 'DER']
          return spawnSync('openssl', args, { input, stdio: 'pipe' }).status === 0
        }
        return cuts.find((cut) => !parses(cut))!.toString('base64')
      },
      () => {}
    ),
    // asn1parse prints this one's imprint before it reaches the cut, because the
    // values around the imprint state no length. So the failed read has to decide.
    noBindingTokenRow(
      'an exhibit whose only signed token has indefinite lengths and is cut short',
      (hash) => {
        const token = tsa!.issueToken(hash)
        // SEQUENCE { OID, [0] { SEQUENCE { ..., each opened by a tag and a 3-byte length.
        const opened = [token.subarray(0, 2), token.subarray(15, 17), token.subarray(19, 21)]
        expect(opened.map((tag) => tag.toString('hex'))).toEqual(['3082', 'a082', '3082'])
        return Buffer.concat([
          Buffer.from('3080', 'hex'),
          token.subarray(4, 15),
          Buffer.from('a0803080', 'hex'),
          token.subarray(23, 1000)
        ]).toString('base64')
      },
      () => {}
    ),
    {
      // The package verifier and the packager compare the hash an entry names
      // exactly, so none of these names the capture. The last one would start a
      // record of its own if its line break reached the script's list.
      name: 'binding tokens whose entries name the hash with white space in it',
      build: async () => {
        const { id, hash } = await ingestUnstamped()
        const token = bindingToken(hash)
        const spaced = [
          `${hash}\n`,
          `${hash}\t`,
          ` ${hash}`,
          `${hash.slice(0, 8)} ${hash.slice(8)}`
        ]
        for (const named of [...spaced, `x\n${hash} ${token}`]) appendStamp(token, named)
        const dir = await exportPackage('spaced-hash')
        expect(existsSync(join(dir, 'timestamps', `${id}.tst`))).toBe(false)
        return dir
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      saysNot: ['FAIL']
    },
    noBindingTokenRow(
      'a committed exhibit whose only signed token attests another digest',
      () => refusedToken().toString('base64'),
      () => {},
      'timestamp token file missing',
      'exhibit'
    ),
    // asn1parse prints these 64 bytes as text, which spells the content hash.
    // With no anchor, nothing after the reading of the imprint would object.
    noBindingTokenRow(
      'a token over a SHA-512 digest that spells the content hash in ASCII, with no anchor',
      (hash) => tsa!.issueToken(Buffer.from(hash).toString('hex'), 'sha512').toString('base64'),
      removeAnchor
    ),
    {
      // The other side of that refusal: a SHA-256 digest of 32 printable bytes
      // is printed as text too, so the script reads no imprint from a token that
      // does attest it. No file with such a digest can be made for a test, so
      // the entry names one that is absent and both verifiers fail in step 5.
      // Step 6 is what the refusal adds.
      name: 'a token over a digest of 32 printable bytes, which the script cannot read',
      build: () => {
        appendManifestEntry(join(tempDir, 'captures', caseId), {
          type: 'exhibit',
          exhibitId: 'printable-digest',
          caseId,
          kind: 'document',
          origin: 'manual-upload',
          name: 'printable.pdf',
          exhibitNumber: 99,
          path: `${caseId}/documents/printable-digest.pdf`,
          contentHash: PRINTABLE_DIGEST,
          sizeBytes: 1,
          timestamp: '2026-04-05T12:03:00.000Z',
          operatorId: 'op',
          operatorName: 'Test Operator',
          toolVersion: '0.1.0'
        })
        appendStamp(bindingToken(PRINTABLE_DIGEST), PRINTABLE_DIGEST)
        return exportPackage('printable-digest')
      },
      binary: 'fail',
      script: 'fail',
      steps: [5, 6],
      says: [
        `exhibit printable-digest: no signed token attests its content hash ${PRINTABLE_DIGEST}`
      ],
      binaryFails: { name: 'exhibit printable-digest', reason: 'documents/printable-digest.pdf' }
    },
    // The rule is the first token that attests the hash, not any of them.
    ...(['capture', 'committed exhibit'] as const).map((kind): ConformanceRow => {
      let verified = ''
      return {
        name: `a refused token and then two binding ones, on a ${kind}`,
        build: async () => {
          const { dir, id, hash } = await refusedThenTwoBinding(
            `two-binding-${kind}`.replace(/\W+/g, '-'),
            kind === 'capture' ? undefined : { id: exhibitId, hash: committedHash() }
          )
          verified = `timestamps/${id}.tst: TSA signature verifies to tsa-root.pem over imprint ${hash}`
          return dir
        },
        binary: 'pass',
        script: 'pass',
        steps: [],
        says: () => [verified],
        saysNot: ['FAIL']
      }
    }),
    lastByteRow('00'),
    lastByteRow('20'),
    // #853 on the shell surface. The binary FAILs a v2 package whose export entry
    // was deleted; verify.sh ships inside the same zip, so a silent `[ -f ]`
    // would have the two enclosed verifiers disagree about the same file.
    // evidence.json lists neither itself nor export-entry.json under `artifacts`,
    // so none of these edits disturbs step 1.
    {
      name: 'no export entry in a package that states the post-scope era',
      build: () => strippedEntryCopy('stripped-export-entry'),
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: [
        'FAIL [step 5] export-entry.json is missing',
        'Birdbrain seals every package at or above version 2 with a signed export entry, so ' +
          'either the file was removed or the index was changed'
      ]
    },
    {
      // JSON.stringify cannot write 2.0, so the float goes in as text. The
      // binary parses it to 2 and FAILs; the script must not read "2.0" as
      // unreadable and PASS the same zip.
      name: 'no export entry and the era written as 2.0',
      build: () => {
        const dir = strippedEntryCopy('float-era')
        writeEraLiteral(dir, '2.0')
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: ['FAIL [step 5] export-entry.json is missing', 'states schema version 2,']
    },
    {
      // A v1 index with no entry still verifies (#398), and says it cannot tell
      // an old package from a stripped one instead of saying nothing.
      name: 'no export entry in a package that states the pre-scope era',
      build: () => {
        const dir = strippedEntryCopy('pre-scope-era')
        setEra(dir, 1)
        return dir
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: ['cannot tell which', PASS_LIMITS_NO_ENTRY],
      saysNot: ['FAIL', 'The Package Hash that']
    },
    {
      name: 'no export entry and an index that is not JSON',
      build: () => {
        const dir = strippedEntryCopy('unreadable-era')
        writeFileSync(join(dir, 'evidence.json'), '{ not json')
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [1, 5],
      says: [
        'no readable schema version',
        'and the Birdbrain verifier rejects such an index outright'
      ]
    },
    // Codex review of #1495. These three are well-formed JSON whose `artifacts`
    // all match, so step 1 passes and only `schemaVersion` is unusable. The
    // binary rejects each through EvidencePackageSchema, so a note here would
    // have the script print PASS over a package the verifier beside it FAILs.
    ...(
      [
        ['null', 'null'],
        ['a string', '"2"'],
        ['fractional', '1.5']
      ] as const
    ).map(([label, literal]): ConformanceRow => ({
      name: `no export entry and an era that is ${label}`,
      build: () => {
        const dir = strippedEntryCopy(`unusable-era-${label.replace(/\W/g, '-')}`)
        writeEraLiteral(dir, literal)
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: ['no readable schema version']
    })),
    // #2657: the entry verifies under the enclosed key and links to the chain's end in each.
    {
      name: 'a signed entry in place of the export entry after the chain was cut short',
      build: cutShortCopy,
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: ['FAIL [step 5] export-entry.json is a timestamp entry, not an export entry'],
      saysNot: ['declares a whole-case package'],
      binaryFails: { name: 'export entry', reason: "is a 'timestamp' entry" }
    },
    {
      name: 'an export entry whose index is not the next one',
      build: skippedIndexCopy,
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: () => {
        const count = readEntries(packageDir).length
        return [
          `FAIL [step 5] export-entry.json declares index ${count + 1}, but the entry ` +
            `after the last line of manifest.jsonl has position ${count}`
        ]
      },
      saysNot: ['declares a whole-case package'],
      binaryFails: { name: 'export entry', reason: 'index does not continue' }
    },
    {
      name: 'an export entry whose index is a string',
      build: () =>
        resignedCopy('string-index-entry', { index: String(readEntries(packageDir).length) }),
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: () => {
        const count = readEntries(packageDir).length
        return [`FAIL [step 5] export-entry.json declares index ${count}, but the entry after`]
      },
      saysNot: ['declares a whole-case package'],
      binaryFails: { name: 'export entry', reason: 'export-entry.json is not a valid manifest' }
    },
    {
      name: 'an export entry that records a working copy',
      build: workingCopyEntryCopy,
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: ['FAIL [step 5] export-entry.json records the export of a working copy'],
      saysNot: ['declares a whole-case package'],
      binaryFails: { name: 'export entry', reason: 'declares a working-copy export' }
    },
    // #2475: an empty chain passes only when a verified export entry is its first entry.
    {
      name: 'the package of a Case that held no evidence',
      build: () => newCasePackage('no-evidence'),
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: () => [scriptSays('no-evidence'), PASS_LIMITS],
      saysNot: ['FAIL', 'No check here binds'],
      block: 'pass'
    },
    {
      name: 'the package of a Case that holds only a Staging Pool file',
      build: stagingOnlyPackage,
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: () => [scriptSays('staging-only'), PASS_LIMITS],
      saysNot: ['FAIL', 'No check here binds'],
      block: 'pass'
    },
    {
      // The manifest holds the first export's entry, so it is not empty.
      name: 'the second package of a Case that held no evidence',
      build: async () => {
        const { id } = createCase({ name: 'Exported twice', description: '' })
        await exportPackage('twice-first', { ofCase: id })
        return exportPackage('twice-second', { ofCase: id })
      },
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: [`   ${FILES_SIGNED}`, PASS_LIMITS],
      saysNot: ['FAIL', NO_EVIDENCE, 'No check here binds']
    },
    {
      name: 'an emptied manifest beside an export entry that is not the first',
      build: () => emptiedCopy('emptied-later-entry'),
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: ['FAIL [step 5] export-entry.json does not verify against the enclosed key'],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'export entry', reason: 'prevHash does not match' }
    },
    {
      name: "an emptied manifest beside the Case's genuine first export entry",
      build: emptiedToFirstExport,
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: () => [
        'FAIL [step 5] manifest.jsonl holds no entries, but evidence.json lists ' +
          `${firstExportCapture}, so entries were removed from the chain`
      ],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'evidence.json coverage', reason: 'absent from the verified manifest' }
    },
    {
      name: 'an emptied manifest of a Case whose one exhibit is an upload',
      build: emptiedUploadOnly,
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: () => [
        'FAIL [step 5] manifest.jsonl holds no entries, but evidence.json lists ' +
          `${firstExportUpload}, so entries were removed from the chain`
      ],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'evidence.json exhibits', reason: 'absent from the verified manifest' }
    },
    {
      // Only the Package Hash the entry signed tells this package from the one the Case's
      // first export wrote.
      name: "an emptied package with the Case's first export entry and every trace removed",
      build: async () => {
        await emptiedToFirstExport()
        const dir = join(tempDir, 'emptied-second')
        for (const file of readdirSync(dir, { withFileTypes: true })) {
          if (file.isDirectory()) rmSync(join(dir, file.name), { recursive: true })
        }
        writeManifest(dir, '')
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: [HASH_MISMATCH],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'package hash', reason: 'does not match the packageHash', only: true },
      block: 'fail',
      blockSays: HASH_MISMATCH_BLOCK
    },
    {
      name: "the first emptied package, its index's exhibit rows removed and a page still enclosed",
      build: rowsRemoved,
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: () => [
        'FAIL [step 5] manifest.jsonl holds no entries, but evidence.json lists files in a ' +
          `subfolder: pages/${firstExportCapture}.mhtml, so entries were removed from the chain\n`
      ],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'export entry', reason: 'evidence.json lists files in a subfolder' }
    },
    {
      // An empty chain has no hash to tie the entry to it, so the Case both name must do it.
      name: "an emptied package that holds another Case's genuine first export entry",
      build: () => emptiedToOtherCase('emptied-other-case'),
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: () => [
        `FAIL [step 5] ${caseMismatch('emptied-other-case')}, so nothing signed says that this Case held no evidence\n`
      ],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'export entry', reason: 'but evidence.json names Case' }
    },
    {
      name: 'the package of a Case that held no evidence, its export entry with no caseId',
      build: () => withoutCaseId('no-case-id'),
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: ['FAIL [step 5] export-entry.json names no Case, so nothing signed says'],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'export entry', reason: 'export-entry.json is not a valid manifest' }
    },
    {
      name: 'the package of a Case that held no evidence, its index with no case.id',
      build: () => withoutIndexedCase('no-index-case'),
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: ['FAIL [step 5] evidence.json names no Case, so nothing signed says'],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'export entry', reason: 'evidence.json names no Case' }
    },
    {
      // A record of what remains, not a rule: every checker reads the files the index lists, and
      // none compares the folder with it.
      name: 'the package of a Case that held no evidence beside a page the index does not list',
      build: () =>
        editedNoEvidence('unlisted-page', (dir) => {
          mkdirSync(join(dir, 'pages'))
          writeFileSync(join(dir, 'pages', 'c1.mhtml'), 'a page left behind')
        }),
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: () => [scriptSays('unlisted-page')],
      saysNot: ['FAIL', 'c1.mhtml'],
      block: 'pass'
    },
    // The files that VERIFY.md and verify.sh name as reported although the index lists none of them.
    ...(
      [
        ['a member chain', memberChainPath('other'), 'unknown-member: chain for installation'],
        [
          'a lineage chain',
          lineageChainPath('source-case', 'other'),
          'roster-invalid: lineage chains'
        ]
      ] as const
    ).map(([what, path, reason]): ConformanceRow => ({
      name: `the package of a Case that held no evidence beside ${what} the index does not list`,
      build: () =>
        editedNoEvidence(`unlisted-${what.replace(/\W/g, '-')}`, (dir) => {
          mkdirSync(dirname(join(dir, path)), { recursive: true })
          writeFileSync(join(dir, path), '')
        }),
      binary: 'fail',
      script: 'fail',
      steps: [4, '4a'],
      says: ['FAIL [step 4] manifest.jsonl holds no entries'],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'shared case', reason },
      block: 'fail',
      blockSays: 'CHAIN EMPTY: manifest.jsonl, in a Shared Case package\n'
    })),
    {
      name: 'the package of a Case that held no evidence beside a token file the index does not list',
      build: () =>
        editedNoEvidence('unlisted-token', (dir) => {
          mkdirSync(join(dir, 'timestamps'))
          writeFileSync(join(dir, 'timestamps', 'c1.tst'), 'a token left behind')
        }),
      binary: 'pass',
      script: 'fail',
      steps: [6],
      says: ['FAIL [step 6] timestamps/c1.tst: these bytes are not the token of any signed'],
      block: 'pass',
      divergence: 'only verify.sh reads the token files that no signed entry accounts for'
    },
    {
      name: 'the first emptied package, its exhibit rows removed and its page listed at the root',
      build: async () => {
        const dir = await rowsRemoved()
        const page = `pages/${firstExportCapture}.mhtml`
        cpSync(join(dir, page), join(dir, 'c1.mhtml'))
        rmSync(join(dir, 'pages'), { recursive: true })
        reindexFile(dir, page)
        reindexFile(dir, 'c1.mhtml')
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: [HASH_MISMATCH],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'package hash', reason: 'does not match the packageHash', only: true },
      block: 'fail',
      blockSays: HASH_MISMATCH_BLOCK
    },
    {
      // The same record, for the one folder the checkers do list.
      name: 'the package of a Case that held no evidence beside a plain file under lineage',
      build: () =>
        editedNoEvidence('lineage-file', (dir) => {
          mkdirSync(join(dir, LINEAGE_DIRECTORY))
          writeFileSync(join(dir, LINEAGE_DIRECTORY, 'readme.txt'), 'not a chain')
        }),
      binary: 'pass',
      script: 'pass',
      steps: [],
      says: () => [scriptSays('lineage-file')],
      saysNot: ['FAIL', 'readme.txt'],
      block: 'pass'
    },
    {
      // The export refuses a selection of nothing, so no empty Case signs such an entry.
      name: 'an empty manifest beside an export entry that declares a selection',
      build: () => selectionOfNothing('empty-selection'),
      ...SELECTION_FAILS
    },
    {
      name: 'an empty manifest beside an export entry that declares a selection of nothing',
      build: () => selectionOfNothing('empty-selection-of-nothing', []),
      ...SELECTION_FAILS,
      binaryFails: { ...SELECTION_FAILS.binaryFails, only: true }
    },
    {
      name: 'an empty manifest beside an export entry that declares a selection and names none',
      build: () => noEvidenceScope('scope-no-ids', { scope: 'selection' }),
      ...SELECTION_FAILS,
      binaryFails: { name: 'export entry', reason: 'scope and captureIds are inconsistent' }
    },
    // A whole-case export writes neither key, whatever the value.
    {
      name: 'an empty manifest beside an export entry with captureIds and no scope',
      build: () => noEvidenceScope('ids-no-scope', { captureIds: ['c9'] }),
      ...SCOPE_FAILS,
      binaryFails: { name: 'export entry', reason: 'scope and captureIds are inconsistent' }
    },
    {
      name: 'an empty manifest beside an export entry whose scope is "Selection"',
      build: () => noEvidenceScope('scope-capital', { scope: 'Selection' }),
      ...SCOPE_FAILS,
      binaryFails: { name: 'export entry', reason: 'export-entry.json is not a valid manifest' }
    },
    {
      // The index is unsigned, so the Case both files name says nothing about the files.
      name: "that emptied package, its index edited to name the other entry's Case",
      build: async () => {
        const dir = await emptiedToOtherCase('emptied-relabelled')
        const signed = indexedCase(join(tempDir, 'emptied-relabelled-other'))
        editIndex(dir, (index) => Object.assign(index.case as object, { id: signed }))
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [5],
      says: [HASH_MISMATCH],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'package hash', reason: 'does not match the packageHash', only: true },
      block: 'fail',
      blockSays: HASH_MISMATCH_BLOCK
    },
    {
      name: 'the package of a Case that held no evidence beside an empty lineage folder',
      build: () => emptyLineagePackage('empty-lineage'),
      binary: 'fail',
      script: 'fail',
      steps: [4, '4a'],
      says: ['FAIL [step 4] manifest.jsonl holds no entries'],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'shared case', reason: 'roster-invalid: lineage chains' }
    },
    {
      // The maintainer's ruling of 2026-12-28. Nothing signed says what the Case held.
      name: 'an emptied manifest with no export entry and a version 1 index',
      build: () => {
        const dir = emptiedCopy('emptied-no-entry', 1)
        dropExportEntry(dir)
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [4],
      says: ['FAIL [step 4] manifest.jsonl holds no entries'],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'export entry', reason: 'manifest.jsonl holds no entries' }
    },
    {
      name: 'the package of a Case that held no evidence, its manifest a blank line',
      build: async () => {
        const dir = await newCasePackage('no-evidence-blank')
        writeFileSync(join(dir, 'manifest.jsonl'), '\n')
        reindexFile(dir, 'manifest.jsonl')
        return dir
      },
      binary: 'fail',
      script: 'fail',
      steps: [4, 5],
      says: ['FAIL [step 4] manifest.jsonl holds no entries'],
      saysNot: [NO_EVIDENCE],
      binaryFails: { name: 'package hash', reason: 'does not match the packageHash' }
    }
  ]

  describe('both shipped verifiers', () => {
    for (const row of CONFORMANCE) {
      it.skipIf(!RUNS)(`agree on ${row.name}`, async () => {
        const dir = await row.build()
        const result = checkConformance(dir)
        const output = result.scriptOutput
        expect(
          { binary: result.binary, script: result.script, steps: result.scriptSteps },
          `${output}\nPackage Verification failed: ${result.binaryFailures.map((f) => f.name).join(', ')}`
        ).toEqual({ binary: row.binary, script: row.script, steps: row.steps })
        expect(verdictsAgree(result), row.divergence ?? 'the verifiers disagree').toBe(
          row.divergence === undefined
        )
        const says = typeof row.says === 'function' ? row.says() : (row.says ?? [])
        for (const text of says) expect(output).toContain(text)
        for (const text of row.saysNot ?? []) expect(output).not.toContain(text)
        if (row.binaryFails) {
          const { name, reason } = row.binaryFails
          const failure = result.binaryFailures.find((f) => f.name.startsWith(name))
          expect(failure?.reason).toContain(reason)
          if (row.binaryFails.only) expect(result.binaryFailures).toHaveLength(1)
        }
        if (row.block) {
          const { status, stdout } = runPlain([exportEntryBlock()], dir)
          expect(status === 0 ? 'pass' : 'fail', stdout).toBe(row.block)
          expect(stdout.includes(NO_EVIDENCE), stdout).toBe(row.block === 'pass')
          if (row.blockSays) expect(stdout).toBe(row.blockSays)
        }
      })
    }
  })

  // #2475: the line that says so is the export entry's reason in Package Verification.
  it.skipIf(!RUNS)(
    'Package Verification says it only of a Case that held no evidence',
    async () => {
      const exportEntryOf = (dir: string) =>
        verifyEvidencePackage(dir).checks.filter(({ name }) => name === 'export entry')
      for (const dir of [await newCasePackage('no-evidence-binary'), await stagingOnlyPackage()]) {
        expect(readFileSync(join(dir, 'manifest.jsonl'), 'utf-8')).toBe('')
        expect(exportEntryOf(dir)).toEqual([
          { name: 'export entry', status: 'pass', reason: signedFor(dir) }
        ])
      }
      expect(exportEntryOf(packageDir)).toEqual([{ name: 'export entry', status: 'pass' }])
      for (const dir of [emptiedCopy('emptied-binary'), await emptiedToFirstExport()]) {
        expect(JSON.stringify(verifyEvidencePackage(dir))).not.toContain(NO_EVIDENCE)
      }
    }
  )

  // #2475: an index that states no list is not an index that lists nothing.
  it.skipIf(!RUNS)('verify.sh does not say it when the index cannot be read', async () => {
    const dir = await newCasePackage('no-evidence-index')
    for (const text of ['', '{ not json', '{"schemaVersion":3,"artifacts":[]}']) {
      writeFileSync(join(dir, 'evidence.json'), text)
      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(1)
      expect(output).toContain(
        'FAIL [step 5] manifest.jsonl holds no entries, and the exhibits evidence.json lists ' +
          'could not be read'
      )
      expect(output).not.toContain(NO_EVIDENCE)
    }
  })

  // A row is an exhibit whatever its id, and a list that is no list is not an empty one.
  it.skipIf(!RUNS)('verify.sh and the runbook count the rows of the index', async () => {
    const dir = await newCasePackage('no-evidence-rows')
    const path = join(dir, 'evidence.json')
    const good = readFileSync(path, 'utf-8')
    const both = (text: string, failure: string, printed: string): void => {
      writeFileSync(path, text)
      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(1)
      expect(output).toContain(`FAIL [step 5] manifest.jsonl holds no entries, ${failure}`)
      expect(output).not.toContain(NO_EVIDENCE)
      expect(runPlain([exportEntryBlock()], dir)).toEqual({ status: 1, stdout: `${printed}\n` })
      expect(verifyEvidencePackage(dir).pass).toBe(false)
    }
    const withLists = (lists: Record<string, unknown>): string =>
      JSON.stringify({ ...(JSON.parse(good) as object), ...lists })
    const listing = (lists: Record<string, unknown>, listed: string): void =>
      both(
        withLists(lists),
        `but evidence.json lists ${listed}, so entries were removed from the chain`,
        `CHAIN EMPTY: manifest.jsonl, but evidence.json lists ${listed}`
      )
    const unreadable = (text: string): void =>
      both(
        text,
        'and the exhibits evidence.json lists could not be read',
        'INDEX UNREADABLE: evidence.json'
      )

    // The shell drops line breaks at the end of a value and NUL bytes anywhere in it.
    for (const id of ['', undefined, null, '\n', '\u0000', ' ']) {
      listing({ captures: [{ id }] }, 'an exhibit with no id')
      listing({ exhibits: [{ id }, { id }] }, 'an exhibit with no id')
    }
    listing({ captures: [{ id: 'b' }], exhibits: [{ id: '' }] }, 'an exhibit with no id, b')
    listing({ captures: [{ id: 5 }], exhibits: [{ id: 'e' }] }, '5, e')
    for (const exhibits of [false, null, {}, '', 0]) unreadable(withLists({ exhibits }))
    for (const captures of [false, null, {}, undefined]) unreadable(withLists({ captures }))
    unreadable(`${good}\n${good}`)

    // Version 1 of the index has no list of exhibits.
    writeFileSync(path, withLists({ schemaVersion: 1, exhibits: undefined }))
    expect(runVerifyScript(dir).status).toBe(0)
    expect(verifyEvidencePackage(dir).pass).toBe(true)
    expect(runPlain([exportEntryBlock()], dir).status).toBe(0)
  })

  // The rule above rests on this: the export puts no file of an empty Case in a subfolder.
  it.skipIf(!RUNS)('lists only root files in the package of a Case with only a note', async () => {
    const { id } = createCase({ name: 'Only a note', description: '' })
    createNote({ caseId: id, title: 'Plan', body: 'Nothing captured yet' })
    const dir = await exportPackage('only-a-note', { ofCase: id, notes: true })
    const { artifacts } = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf-8')) as {
      artifacts: Array<{ path: string }>
    }
    expect(artifacts.map(({ path }) => path).sort()).toEqual([
      'VERIFY.md',
      'certification.html',
      'manifest.jsonl',
      'notes.md',
      'report.html',
      'signing-public-key.pem',
      'tsa-intermediates.pem',
      'verify.sh'
    ])
    expect(checkConformance(dir)).toMatchObject({ binary: 'pass', script: 'pass' })
    expect(runPlain([exportEntryBlock()], dir).status).toBe(0)
  })

  it.skipIf(!RUNS)('needs a list of enclosed files beside an empty manifest', async () => {
    const dir = await newCasePackage('no-evidence-files')
    for (const artifacts of [undefined, false, {}, [{ path: 5 }], [{}]]) {
      editIndex(dir, (index) => Object.assign(index, { artifacts }))
      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(1)
      expect(output).toContain(
        'FAIL [step 5] manifest.jsonl holds no entries, and the files evidence.json lists could ' +
          'not be read'
      )
      expect(output).not.toContain(NO_EVIDENCE)
      expect(runPlain([exportEntryBlock()], dir)).toEqual({
        status: 1,
        stdout: 'INDEX UNREADABLE: evidence.json\n'
      })
      expect(verifyEvidencePackage(dir).pass).toBe(false)
    }
  })

  // jq escapes U+007F and Birdbrain does not. A web server can send one in a response header, and
  // the signed entry of the Capture keeps it.
  describe('a U+007F in a response header', () => {
    // Two-byte characters in a line longer than the 4 KiB of text that jq reads at a time. The
    // padding moves them across the place where it stops.
    const long = (padding: number): string => 'x'.repeat(padding) + '\u00e9'.repeat(6_000)
    const ROWS: Array<{ name: string; headers: Record<string, string> }> = [
      { name: 'in the middle', headers: { 'x-a': 'a\u007fb' } },
      {
        name: 'alone, first, last and repeated',
        headers: { 'x-a': '\u007f', b: '\u007f\u007fc\u007f' }
      },
      {
        name: 'beside the text that jq would write for it',
        headers: { 'x-a': '\\u007f', 'x-b': '\\\u007f', 'x-c': '\\\\u007f "\u007f"' }
      },
      {
        name: 'beside other scripts and separators',
        headers: { 'x-a': '\u007f\u00e9\u{1f600}\u2028\u0085' }
      },
      { name: 'in a long entry', headers: { 'x-a': `\u007f${long(0)}` } },
      {
        name: 'in a long entry, one byte on',
        headers: { 'x-a': `\u007f${long(1)}` }
      }
    ]

    const ingestWith = (headers: Record<string, string>) =>
      ingestMhtmlCapture({
        caseId,
        url: 'https://example.com/delete-character',
        title: 'A page with an odd header',
        timestamp: '2026-04-05T12:04:00.000Z',
        stream: Readable.from([Buffer.from('odd header')]) as unknown as ReadableStream<Uint8Array>,
        textContent: 'odd header',
        headers,
        browserVersion: '',
        userAgent: '',
        httpStatus: 200,
        extensionVersion: '',
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
    const lineOf = (dir: string, id: string): string =>
      readFileSync(join(dir, 'manifest.jsonl'), 'utf-8')
        .split('\n')
        .find((line) => line.includes(`"captureId":"${id}"`) && line.includes('"type":"capture"'))!
    /** What the step 3 block of the enclosed VERIFY.md prints for one capture's entry. */
    const rehashedByHand = (dir: string, id: string): string => {
      const runbook = readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
      const recipe = extractRunbookBlocks(runbook).filter(({ section }) =>
        section.startsWith('Step 3')
      )
      expect(recipe).toHaveLength(1)
      // bash, because the echo of dash rewrites every backslash of the line it is given.
      return runPlain([pickCapture(id), ...recipe], dir, 'bash').stdout.split(' ')[0]
    }

    for (const { name, headers } of ROWS) {
      it.skipIf(!RUNS)(`passes an unedited package that holds one ${name}`, async () => {
        const { capture } = await ingestWith(headers)
        const dir = await exportPackage('odd-header')
        const entry = JSON.parse(lineOf(dir, capture.id)) as { headers: object; entryHash: string }
        expect(entry.headers).toEqual(headers)
        const { binary, script, scriptOutput } = checkConformance(dir)
        expect({ binary, script }, scriptOutput).toEqual({ binary: 'pass', script: 'pass' })
        expect(rehashedByHand(dir, capture.id)).toBe(entry.entryHash)
      })
    }

    // The enclosed manifest is whole, so the entry is there though its Capture is not.
    it.skipIf(!RUNS)('passes a selection that leaves the Capture out', async () => {
      const { capture } = await ingestWith({ 'x-a': 'a\u007fb' })
      const dir = await exportPackage('odd-header-left-out', { captureIds: [captureId] })
      expect(lineOf(dir, capture.id)).toContain('\u007f')
      const { binary, script, scriptOutput } = checkConformance(dir)
      expect({ binary, script }, scriptOutput).toEqual({ binary: 'pass', script: 'pass' })
    })

    // The limit that step 3 of VERIFY.md states: jq cannot read half of a surrogate pair.
    it.skipIf(!RUNS).each([
      ['high', 'a\ud83db', '"a\\ud83db"'],
      ['low', 'a\ude00b', '"a\\ude00b"']
    ])('cannot recompute an entry that holds an unpaired %s surrogate', async (_, value, text) => {
      const { capture } = await ingestWith({ 'x-a': value })
      const dir = await exportPackage('odd-header-half-pair')
      const line = lineOf(dir, capture.id)
      expect(line).toContain(text)
      const { binary, script, scriptOutput } = checkConformance(dir)
      expect({ binary, script }, scriptOutput).toEqual({ binary: 'pass', script: 'fail' })
      expect(scriptOutput).toMatch(/FAIL \[step 3\] entry \d*: its body does not hash to its own/)
      const { entryHash } = JSON.parse(line) as { entryHash: string }
      const byHand = rehashedByHand(dir, capture.id)
      expect(byHand).toMatch(/^[0-9a-f]{64}$/)
      expect(byHand).not.toBe(entryHash)
    })

    it.skipIf(!RUNS)('fails an entry whose U+007F was edited after it was signed', async () => {
      const { capture } = await ingestWith({ 'x-a': 'a\u007fb' })
      const good = await exportPackage('odd-header-edited')
      const line = lineOf(good, capture.id)
      const manifest = readFileSync(join(good, 'manifest.jsonl'), 'utf-8')
      for (const edited of ['ab', 'a\\\\u007fb', 'a\u007f\u007fb', 'a\ufffdb']) {
        const changed = line.replace('a\u007fb', () => edited)
        expect(changed).not.toBe(line)
        writeFileSync(
          join(good, 'manifest.jsonl'),
          manifest.replace(line, () => changed)
        )
        const { binary, script, scriptOutput } = checkConformance(good)
        expect({ binary, script }, edited).toEqual({ binary: 'fail', script: 'fail' })
        expect(scriptOutput).toMatch(/FAIL \[step 3\] entry \d+: its body does not hash to its own/)
      }
    })
  })

  // #1455: the same comparison beside a manifest that holds entries.
  describe('the Package Hash beside a manifest that holds entries', () => {
    const blockIn = (dir: string, shell: 'sh' | 'bash') =>
      runPlain([exportEntryBlock()], dir, shell)
    const passes = (dir: string): void => {
      const { binary, script, scriptOutput } = checkConformance(dir)
      expect({ binary, script }, scriptOutput).toEqual({ binary: 'pass', script: 'pass' })
      expect(scriptOutput).toContain(`   ${FILES_SIGNED}`)
      for (const shell of ['sh', 'bash'] as const) {
        expect(blockIn(dir, shell)).toEqual({ status: 0, stdout: ENTRY_FOLLOWS + FILES_SIGNED })
      }
    }

    // A committed file keeps its own extension, so a genuine path can hold any script.
    it.skipIf(!RUNS)('passes an unedited package whose paths are not all ASCII', async () => {
      const extensions = ['.\u0442\u0435\u0441\u0442', '.\u{1f600}', '.\uff21']
      const files = extensions.map((extension) => join(tempDir, 'uploads', `file${extension}`))
      for (const file of files) writeFileSync(file, `uploaded as ${file}`)
      const staged = await uploadToStaging(caseId, files)
      await commitStagedFiles(
        caseId,
        staged.map(({ id }) => id)
      )
      const dir = await exportPackage('other-scripts')
      const { artifacts } = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf-8')) as {
        artifacts: Array<{ path: string }>
      }
      for (const extension of extensions) {
        expect(artifacts.filter(({ path }) => path.endsWith(extension))).toHaveLength(1)
      }
      passes(dir)
    })

    // The Package Hash sorts by UTF-16 unit, so U+1F600 comes before U+FF21, and jq sorts by
    // code point, which puts it after.
    it.skipIf(!RUNS)('sorts the paths as Birdbrain does', () => {
      const dir = corruptedCopy('sorted-paths')
      const names = [
        'x.\uff21',
        'x.\u{1f600}',
        'x.\u{1f600}a',
        'x.\u{1f601}',
        'x.\u{20000}',
        'x.\u{10ffff}',
        'x.\ud7ff',
        'x.\ue000',
        'x.\u00e9',
        'x.e',
        'x',
        'x.\u0085',
        'x.\u2028',
        // The control characters a file name can hold, but for the two that sha256sum prints
        // in another form.
        ...Array.from({ length: 32 }, (_, code) => String.fromCharCode(code))
          .filter((control) => !'\0\n\r'.includes(control))
          .map((control) => `c.${control}`)
      ]
      encloseSigned(dir, names)
      const byUnit = [...names].sort()
      const byCodePoint = [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      expect(byUnit).not.toEqual(byCodePoint)
      passes(dir)
    })

    // jq does not write these as Birdbrain does, so the script makes no claim either way.
    it.skipIf(!RUNS)('is incomplete on a path jq would not write as Birdbrain does', () => {
      const reason = 'evidence.json lists a file whose path holds U+007F or U+FFFD'
      for (const name of ['x.\u007f', 'x.\ufffd']) {
        const dir = corruptedCopy(`unhashed-${name.codePointAt(2)}`)
        encloseSigned(dir, [name])
        const { binary, script, scriptSteps, scriptOutput } = checkConformance(dir)
        expect({ binary, script, scriptSteps }, scriptOutput).toEqual({
          binary: 'pass',
          script: 'incomplete',
          scriptSteps: [5]
        })
        expect(scriptOutput).toContain(
          `INCOMPLETE [step 5] ${reason}, which this script cannot hash as Birdbrain does, so the ` +
            'signed Package Hash was not compared. birdbrain-verify compares it\n'
        )
        expect(scriptOutput).not.toContain(FILES_SIGNED)
        for (const shell of ['sh', 'bash'] as const) {
          expect(blockIn(dir, shell)).toEqual({
            status: 1,
            stdout: `${ENTRY_FOLLOWS}PACKAGE HASH NOT COMPARED: ${reason}\n`
          })
        }
        // Another row that Birdbrain never writes is a failure, whatever that path holds.
        editIndex(dir, (index) => {
          Object.assign((index.artifacts as object[])[0], { sha256: 'caf\u00e9' })
        })
        expect(runVerifyScript(dir).output).toContain(
          'FAIL [step 5] evidence.json lists a file whose sha256 or sizeBytes Birdbrain does not write'
        )
      }
    })

    // Real files, so the signed entry of each names it too. Only the Package Hash is left
    // INCOMPLETE: a line feed and a carriage return fail other steps, as VERIFY.md says.
    describe('a committed file whose name jq or sha256sum writes in another form', () => {
      /** Whether this sha256sum marks the path of a carriage return, as coreutils 9 does. */
      const marksReturn = (): boolean => {
        const file = join(tempDir, 'marked.a\rb')
        writeFileSync(file, '')
        return execFileSync('sha256sum', [file], { encoding: 'utf-8' }).startsWith('\\')
      }
      const ROWS: Array<{
        name: string
        file: string
        failed: () => number[]
        hash?: 'compared'
      }> = [
        { name: 'U+0001 in the extension', file: 'x.a\u0001b', failed: () => [], hash: 'compared' },
        { name: 'a tab in the extension', file: 'x.a\tb', failed: () => [], hash: 'compared' },
        { name: 'U+FFFD in the extension', file: 'x.a\ufffdb', failed: () => [] },
        { name: 'U+007F in the extension', file: 'x.a\u007fb', failed: () => [] },
        {
          name: 'U+007F before the extension',
          file: 'x\u007f.txt',
          failed: () => [],
          hash: 'compared'
        },
        {
          name: 'a line feed in the extension',
          file: 'x.a\nb',
          failed: () => [1, 5],
          hash: 'compared'
        },
        {
          name: 'a carriage return in the extension',
          file: 'x.a\rb',
          failed: () => (marksReturn() ? [5] : []),
          hash: 'compared'
        }
      ]
      for (const { name, file, failed, hash } of ROWS) {
        it.skipIf(!RUNS)(`gives each checker's verdict on ${name}`, async () => {
          const { id } = createCase({ name: 'Odd name', description: '' })
          const upload = join(tempDir, 'uploads', file)
          writeFileSync(upload, 'an odd name')
          const [staged] = await uploadToStaging(id, [upload])
          await commitStagedFiles(id, [staged.id])
          const dir = await exportPackage('odd-name', { ofCase: id })

          expect(verifyEvidencePackage(dir).pass).toBe(true)
          const { status, output } = runVerifyScript(dir)
          const failures = [...output.matchAll(/^ {3}FAIL \[step (\w+)\]/gm)].map(([, at]) =>
            Number(at)
          )
          expect(failures, output).toEqual(failed())
          expect(status, output).toBe(failures.length > 0 ? 1 : hash === 'compared' ? 0 : 3)
          const block = blockIn(dir, 'sh')
          if (hash === 'compared') {
            expect(output).toContain(`   ${FILES_SIGNED}`)
            expect(output).not.toContain('INCOMPLETE')
            expect(block).toEqual({ status: 0, stdout: ENTRY_FOLLOWS + FILES_SIGNED })
          } else {
            expect(
              output.match(/^ {3}INCOMPLETE \[step 5\] .*birdbrain-verify compares it$/gm)
            ).toHaveLength(1)
            expect(block.status).toBe(1)
            expect(block.stdout).toContain('PACKAGE HASH NOT COMPARED: evidence.json lists a file')
          }
          // The closing lines do not send the reader to a command that cannot finish the check.
          const closing =
            'VERIFY.md gives the command for each step. Where a\n' +
            'line names birdbrain-verify, no command there can finish that check: run ' +
            'birdbrain-verify.\n'
          expect(output.endsWith(closing), output).toBe(status === 3)
        })
      }
    })

    it.skipIf(!RUNS)('fails what is missing or malformed on either side', () => {
      const dir = corruptedCopy('hash-missing')
      const good = readFileSync(join(dir, 'evidence.json'), 'utf-8')
      const fails = (reason: string): void => {
        const { script, scriptOutput } = checkConformance(dir)
        expect(script, scriptOutput).toBe('fail')
        expect(scriptOutput).toContain(
          `FAIL [step 5] ${reason}, so the signed Package Hash cannot be compared\n`
        )
        expect(blockIn(dir, 'sh')).toEqual({
          status: 1,
          stdout: `${ENTRY_FOLLOWS}PACKAGE HASH NOT COMPARED: ${reason}\n`
        })
      }
      for (const artifacts of [undefined, {}, 'none']) {
        editIndex(dir, (index) => Object.assign(index, { artifacts }))
        fails('evidence.json holds no list of files')
      }
      writeFileSync(join(dir, 'evidence.json'), good)
      editIndex(
        dir,
        (index) => delete (index.artifacts as Array<{ sizeBytes?: number }>)[0].sizeBytes
      )
      fails('evidence.json lists a file without its path, sha256 or sizeBytes')
      writeFileSync(join(dir, 'evidence.json'), good)
      resignExportEntry(dir, { packageHash: undefined })
      fails('export-entry.json holds no packageHash')
      resignExportEntry(dir, { packageHash: '' })
      fails('the packageHash of export-entry.json is not 64 lower-case hexadecimal characters')

      rmSync(join(dir, 'evidence.json'))
      resignExportEntry(dir, { packageHash: 'f'.repeat(64) })
      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(1)
      expect(output).toContain(
        'FAIL [step 5] the list of files in evidence.json could not be read, so the signed ' +
          'Package Hash cannot be compared\n'
      )
      expect(blockIn(dir, 'sh')).toEqual({
        status: 1,
        stdout:
          ENTRY_FOLLOWS +
          'PACKAGE HASH NOT COMPARED: jq failed on export-entry.json or evidence.json\n'
      })
    })

    // An entry that does not verify signs nothing, so there is no hash of its to compare.
    it.skipIf(!RUNS)('compares nothing with an entry that does not verify', () => {
      const dir = corruptedCopy('hash-unsigned')
      const path = join(dir, 'export-entry.json')
      const entry = JSON.parse(readFileSync(path, 'utf-8')) as object
      writeFileSync(path, JSON.stringify({ ...entry, packageHash: 'f'.repeat(64) }))
      const { output } = runVerifyScript(dir)
      expect(output).toContain('FAIL [step 5] export-entry.json does not verify against')
      expect(output).not.toContain('Package Hash')
    })
  })

  // The Package Hash of an empty manifest's list of files: what is missing or malformed on either
  // side fails in its own words, and what jq would write in other bytes is refused, not hashed.
  describe('the Package Hash beside an empty manifest', () => {
    type Row = Record<string, unknown>
    const editRow = (dir: string, edit: (row: Row) => unknown): void =>
      editIndex(dir, (index) => {
        edit((index.artifacts as Row[]).find(({ path }) => path === 'report.html')!)
      })
    const bothFail = (dir: string, reason: string): void => {
      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(1)
      expect(output).toContain(
        `FAIL [step 5] ${reason}, so the signed Package Hash cannot be compared\n`
      )
      expect(output).not.toContain(NO_EVIDENCE)
      for (const shell of ['sh', 'bash'] as const) {
        expect(runPlain([exportEntryBlock()], dir, shell)).toEqual({
          status: 1,
          stdout: `PACKAGE HASH NOT COMPARED: ${reason}\n`
        })
      }
    }

    it.skipIf(!RUNS)('needs a Package Hash in the entry', async () => {
      const dir = await newCasePackage('hash-entry')
      const good = hashOfIndex(dir)
      const malformed =
        'the packageHash of export-entry.json is not 64 lower-case hexadecimal characters'
      for (const [value, reason] of [
        [undefined, 'export-entry.json holds no packageHash'],
        [null, 'export-entry.json holds no packageHash'],
        ['', malformed],
        [5, malformed],
        [[good], malformed],
        [good.slice(1), malformed],
        [good.toUpperCase(), malformed],
        [`${good.slice(1)}g`, malformed],
        [`${good}\n`, malformed]
      ] as const) {
        resignExportEntry(dir, { packageHash: value })
        bothFail(dir, reason)
        expect(verifyEvidencePackage(dir).pass, JSON.stringify(value)).toBe(false)
      }
      resignExportEntry(dir, { packageHash: 'f'.repeat(64) })
      expect(runVerifyScript(dir).output).toContain(HASH_MISMATCH)
      expect(runPlain([exportEntryBlock()], dir)).toEqual({
        status: 1,
        stdout: HASH_MISMATCH_BLOCK
      })
      resignExportEntry(dir, { packageHash: good })
      expect(checkConformance(dir)).toMatchObject({ binary: 'pass', script: 'pass' })
      expect(runPlain([exportEntryBlock()], dir).status).toBe(0)
    })

    it.skipIf(!RUNS)('needs a path, a sha256 and a size in every row of the index', async () => {
      const dir = await newCasePackage('hash-rows')
      const good = readFileSync(join(dir, 'evidence.json'), 'utf-8')
      const without = (edit: (row: Row) => unknown): void => {
        writeFileSync(join(dir, 'evidence.json'), good)
        editRow(dir, edit)
      }
      const incomplete = 'evidence.json lists a file without its path, sha256 or sizeBytes'
      for (const edit of [
        (row: Row) => delete row.sha256,
        (row: Row) => delete row.sizeBytes,
        (row: Row) => (row.sizeBytes = String(row.sizeBytes))
      ]) {
        without(edit)
        bothFail(dir, incomplete)
        expect(verifyEvidencePackage(dir).pass).toBe(false)
      }
      // A list that is absent or no list, and a row with no path, fail at the check before.
      for (const artifacts of [undefined, {}, [{ sha256: 'f'.repeat(64), sizeBytes: 1 }]]) {
        editIndex(dir, (index) => Object.assign(index, { artifacts }))
        expect(runVerifyScript(dir).output).toContain(
          'FAIL [step 5] manifest.jsonl holds no entries, and the files evidence.json lists ' +
            'could not be read'
        )
        expect(runPlain([exportEntryBlock()], dir).stdout).toBe('INDEX UNREADABLE: evidence.json\n')
        expect(verifyEvidencePackage(dir).pass).toBe(false)
      }
    })

    it.skipIf(!RUNS)('hashes a path outside ASCII as Birdbrain does', async () => {
      const dir = await newCasePackage('hash-path')
      encloseSigned(dir, ['caf\u00e9.txt', '\uff21.txt', '\u{1f600}.txt'])
      expect(checkConformance(dir)).toMatchObject({ binary: 'pass', script: 'pass' })
      for (const shell of ['sh', 'bash'] as const) {
        expect(runPlain([exportEntryBlock()], dir, shell).status).toBe(0)
      }
    })

    // The documents of an empty Case have no such path. Each list is signed, so only the refusal
    // can fail it. Package Verification hashes it.
    it.skipIf(!RUNS)('fails a list whose bytes jq would not write as Birdbrain does', async () => {
      for (const name of ['del\u007f.txt', 'lost\ufffd.txt']) {
        const dir = await newCasePackage(`hash-path-${name.slice(0, 4)}`)
        encloseSigned(dir, [name])
        expect(checkConformance(dir).binary).toBe('pass')
        bothFail(dir, 'evidence.json lists a file whose path holds U+007F or U+FFFD')
      }
    })

    it.skipIf(!RUNS)('fails a row whose sha256 or size Birdbrain does not write', async () => {
      const unwritten =
        'evidence.json lists a file whose sha256 or sizeBytes Birdbrain does not write'
      const dir = await newCasePackage('hash-size')
      for (const sizeBytes of [1.5, -1, 2 ** 53]) {
        editRow(dir, (row) => (row.sizeBytes = sizeBytes))
        bothFail(dir, unwritten)
        expect(verifyEvidencePackage(dir).pass).toBe(false)
      }
      editRow(dir, (row) => Object.assign(row, { sizeBytes: 1, sha256: `${'f'.repeat(63)}\u00e9` }))
      // Signed for, so the Package Hash matches and only the refusal can fail it in step 5.
      signFiles(dir)
      const failed = verifyEvidencePackage(dir).checks.filter(({ status }) => status === 'fail')
      expect(failed.map((check) => check.name)).not.toContain('package hash')
      bothFail(dir, unwritten)
    })

    // A jq that stops on the list has compared nothing, which is not a pass.
    it.skipIf(!RUNS)('fails a genuine package when jq fails on the list', async () => {
      const dir = await newCasePackage('hash-jq-fails')
      const bin = mkdtempSync(join(tmpdir(), 'bb-jq-'))
      try {
        // Only the read of the list passes these options together.
        writeFileSync(
          join(bin, 'jq'),
          `#!/bin/sh\n[ "$1" != -cSrn ] || exit 5\nPATH=\${PATH#*:}\nexec jq "$@"\n`,
          { mode: 0o755 }
        )
        const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` }
        const { status, output } = runVerifyScript(dir, { env })
        expect(status, output).toBe(1)
        expect(output.match(/FAIL \[step .*/g)).toEqual([
          'FAIL [step 5] the list of files in evidence.json could not be read, so the signed ' +
            'Package Hash cannot be compared'
        ])
        expect(output).not.toContain(NO_EVIDENCE)
      } finally {
        rmSync(bin, { recursive: true, force: true })
      }
      const block = exportEntryBlock()
      const jq = 'jq() { [ "$1" != -cSrn ] || return 5; command jq "$@"; }'
      for (const shell of ['sh', 'bash'] as const) {
        expect(runPlain([{ ...block, code: `${jq}\n${block.code}` }], dir, shell)).toEqual({
          status: 1,
          stdout: 'PACKAGE HASH NOT COMPARED: jq failed on export-entry.json or evidence.json\n'
        })
      }
      expect(runVerifyScript(dir).status).toBe(0)
      expect(runPlain([block], dir).status).toBe(0)
    })

    it.skipIf(!RUNS)('reads the list as Package Verification does', async () => {
      const dir = await newCasePackage('hash-form')
      const path = join(dir, 'evidence.json')
      // Rows in another order, a key no reader knows, and a size spelled as 1.0e3 and as 1000.0.
      for (const name of ['z "quoted" \\ name.txt', 'a.txt', '~.txt']) {
        writeFileSync(join(dir, name), 'x'.repeat(1000))
        editIndex(dir, (index) => {
          const artifacts = index.artifacts as Row[]
          const row = { sizeBytes: 1000, path: name, sha256: sha256(Buffer.from('x'.repeat(1000))) }
          artifacts.unshift({ ...row, later: 'a field of a newer index' })
        })
      }
      const text = readFileSync(path, 'utf-8')
      for (const spelled of ['1000', '1000.0', '1.0e3']) {
        writeFileSync(path, text.replaceAll('"sizeBytes": 1000,', `"sizeBytes": ${spelled},`))
        expect(readFileSync(path, 'utf-8').split(`: ${spelled},`)).toHaveLength(4)
        signFiles(dir)
        const { binary, script, scriptOutput } = checkConformance(dir)
        expect({ binary, script }, scriptOutput).toEqual({ binary: 'pass', script: 'pass' })
        expect(runPlain([exportEntryBlock()], dir).status).toBe(0)
      }
    })
  })

  it.skipIf(!RUNS)('no scope of another value passes beside an empty manifest', async () => {
    const dir = await newCasePackage('no-evidence-scopes')
    const entry = JSON.parse(readFileSync(join(dir, 'export-entry.json'), 'utf-8')) as object
    expect(Object.keys(entry)).not.toContain('scope')
    expect(Object.keys(entry)).not.toContain('captureIds')
    for (const scope of [null, 'whole', 'selection\n', '', 5, false, ['selection'], {}]) {
      resignExportEntry(dir, { scope })
      const { binary, script, scriptSteps, scriptOutput } = checkConformance(dir)
      expect({ binary, script, scriptSteps }, scriptOutput).toEqual({
        binary: 'fail',
        script: 'fail',
        scriptSteps: [5]
      })
      expect(scriptOutput).toContain(SCOPE_FAILS.says[0])
      expect(runPlain([exportEntryBlock()], dir)).toEqual({
        status: 1,
        stdout: SCOPE_FAILS.blockSays
      })
    }
  })

  // Every value that is no Case id fails, in the entry and in the index, and so does no time.
  it.skipIf(!RUNS)('verify.sh and the runbook need a Case and a time in words', async () => {
    const dir = await newCasePackage('no-evidence-names')
    const block = exportEntryBlock()
    const both = (reason: string): void => {
      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(1)
      expect(output).toContain(`FAIL [step 5] ${reason}, so nothing signed says`)
      expect(output).not.toContain(NO_EVIDENCE)
      expect(runPlain([block], dir)).toEqual({ status: 1, stdout: `CASE NOT NAMED: ${reason}\n` })
      const row = verifyEvidencePackage(dir).checks.find(({ name }) => name === 'export entry')
      expect(row?.status).toBe('fail')
    }
    const id = indexedCase(dir)
    for (const other of [null, '', 5, [id]]) {
      editIndex(dir, (index) => Object.assign(index.case as object, { id: other }))
      both('evidence.json names no Case')
    }
    editIndex(dir, (index) => delete index.case)
    both('evidence.json names no Case')
    // A `case` that is no object cannot be compared at all, which is not a pass either.
    editIndex(dir, (index) => Object.assign(index, { case: id }))
    const { status, output } = runVerifyScript(dir)
    expect(status, output).toBe(1)
    expect(output).toContain(
      'FAIL [step 5] manifest.jsonl holds no entries, and the Case export-entry.json and ' +
        'evidence.json name could not be read\n'
    )
    expect(output).not.toContain(NO_EVIDENCE)
    expect(runPlain([block], dir)).toEqual({
      status: 1,
      stdout: 'CASE NOT COMPARED: jq failed on export-entry.json or evidence.json\n'
    })
    expect(verifyEvidencePackage(dir).checks.filter((c) => c.status === 'fail')).toEqual([
      { name: 'export entry', status: 'fail', reason: 'evidence.json names no Case' }
    ])
    editIndex(dir, (index) => Object.assign(index, { case: { id } }))
    expect(runPlain([block], dir).status).toBe(0)
    for (const other of ['', null, 5]) {
      resignExportEntry(dir, { caseId: other })
      both('export-entry.json names no Case')
    }
    for (const timestamp of ['', undefined]) {
      resignExportEntry(dir, { caseId: id, timestamp })
      both('export-entry.json states no time')
    }
  })

  // #2604: the runbook's own command applies the rule the script does.
  describe("the runbook's command for unsigned entries", () => {
    /** Runs the block the package encloses, which exits with the block's own status. */
    const listUnsigned = (dir: string): { status: number; stdout: string } => {
      const runbook = readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
      const blocks = extractRunbookBlocks(runbook).filter(({ code }) =>
        code.includes('def unsigned:')
      )
      expect(blocks).toHaveLength(1)
      return runPlain(blocks, dir)
    }

    it.skipIf(!RUNS)('passes a signed chain and one that began unsigned at version 1', () => {
      const count = readEntries(packageDir).length
      expect(listUnsigned(packageDir)).toEqual({
        status: 0,
        stdout: `${count} of ${count} entries carry a signature\n`
      })
      const dir = corruptedCopy('by-hand-signed-later')
      const bodies = readEntries(dir)
      bodies[0] = firstFormCapture(dir)
      writeManifest(
        dir,
        chainText(bodies, (body) => body !== bodies[0])
      )
      expect(listUnsigned(dir)).toEqual({
        status: 0,
        stdout:
          'unsigned: index 0 capture, schemaVersion 1\n' +
          `${count - 1} of ${count} entries carry a signature\n`
      })
    })

    const FAILING = [
      { name: 'at schemaVersion 2', version: 2, at: 0 },
      { name: 'with no schemaVersion', version: undefined, at: 0 },
      { name: 'whose schemaVersion is a string', version: '1', at: 0 },
      { name: 'at schemaVersion 1 after a signed one', version: 1, at: 1 },
      { name: 'of a type never written unsigned', version: 1, at: 0, type: 'timestamp' }
    ]
    for (const { name, version, at, type = 'capture' } of FAILING) {
      it.skipIf(!RUNS)(`fails an unsigned entry ${name}`, () => {
        const dir = corruptedCopy('by-hand-fails')
        const bodies = readEntries(dir)
        const altered = { ...firstFormCapture(dir), type, schemaVersion: version }
        bodies.splice(at, 1, altered)
        writeManifest(
          dir,
          chainText(bodies, (body) => body !== altered)
        )
        const run = listUnsigned(dir)
        expect(run.stdout).toContain(`UNSIGNED ENTRY FAILS: index ${at}\n`)
        expect(run.status).not.toBe(0)
      })
    }

    it.skipIf(!RUNS)('counts no signature in a chain that holds none', () => {
      const dir = corruptedCopy('by-hand-unsigned')
      forgeUnsignedCapture(dir)
      expect(listUnsigned(dir)).toEqual({
        status: 0,
        stdout: 'unsigned: index 0 capture, schemaVersion 1\n0 of 1 entries carry a signature\n'
      })
    })

    it.skipIf(!RUNS)('fails a manifest that holds no entries', () => {
      const dir = corruptedCopy('by-hand-empty')
      writeFileSync(join(dir, 'manifest.jsonl'), '')
      expect(listUnsigned(dir).status).not.toBe(0)
    })

    // #2475: the export entry decides on an empty chain, and only a first one can.
    it.skipIf(!RUNS)('leaves an empty manifest to a first export entry, and no other', async () => {
      const dir = await newCasePackage('by-hand-no-evidence')
      expect(listUnsigned(dir)).toEqual({
        status: 0,
        stdout: 'manifest.jsonl holds no entries, so export-entry.json decides\n'
      })
      const path = join(dir, 'export-entry.json')
      const entry = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
      for (const change of [{ type: 'capture' }, { index: 1 }, { prevHash: 'f'.repeat(64) }]) {
        writeFileSync(path, JSON.stringify({ ...entry, ...change }))
        expect(listUnsigned(dir).status, JSON.stringify(change)).not.toBe(0)
      }
      writeFileSync(path, '')
      expect(listUnsigned(dir).status).not.toBe(0)
      dropExportEntry(dir)
      expect(listUnsigned(dir).status).not.toBe(0)
      rmSync(join(dir, 'manifest.jsonl'))
      expect(listUnsigned(dir).status).not.toBe(0)
    })
  })

  // #2657: what verify.sh requires of the export entry beside its signature and entryHash.
  describe("the runbook's command for the export entry", () => {
    const checkExportEntry = (dir: string, shell: 'sh' | 'bash') =>
      runPlain([exportEntryBlock()], dir, shell)

    const FAILING = [
      {
        name: 'a signed entry of another type',
        build: cutShortCopy,
        says: 'EXPORT ENTRY FAILS: its type is timestamp, not export\n'
      },
      {
        name: 'an index that is not the next one',
        build: skippedIndexCopy,
        says: /^EXPORT ENTRY FAILS: its index is \d+, and the manifest holds \d+ entries\n$/
      },
      {
        name: 'an index that is a string',
        build: () =>
          resignedCopy('string-index', { index: String(readEntries(packageDir).length) }),
        says: /^EXPORT ENTRY FAILS: its index is \d+, and the manifest holds \d+ entries\n$/
      },
      {
        name: 'the entry of a working copy',
        build: workingCopyEntryCopy,
        says: 'EXPORT ENTRY FAILS: it records a working copy\n'
      },
      {
        name: 'a prevHash that is not the last entryHash',
        build: () => resignedCopy('other-head', { prevHash: 'f'.repeat(64) }),
        says: 'EXPORT ENTRY FAILS: its prevHash is not the entryHash of the last line of the manifest\n'
      },
      {
        name: 'an export entry that is missing',
        build: () => strippedEntryCopy('entry-missing'),
        says: 'EXPORT ENTRY MISSING OR EMPTY: export-entry.json\n'
      },
      {
        name: 'an export entry that is empty',
        build: () => {
          const dir = corruptedCopy('entry-empty')
          writeFileSync(join(dir, 'export-entry.json'), '')
          return dir
        },
        says: 'EXPORT ENTRY MISSING OR EMPTY: export-entry.json\n'
      },
      {
        name: 'an export entry that holds only a line break',
        build: () => {
          const dir = corruptedCopy('entry-blank')
          writeFileSync(join(dir, 'export-entry.json'), '\n')
          return dir
        },
        says: 'EXPORT ENTRY FAILS: it is not one JSON object\n'
      },
      {
        name: 'an export entry that is not JSON',
        build: () => {
          const dir = corruptedCopy('entry-not-json')
          writeFileSync(join(dir, 'export-entry.json'), 'not json')
          return dir
        },
        says: 'EXPORT ENTRY NOT CHECKED: jq failed on export-entry.json or manifest.jsonl\n'
      },
      {
        name: 'a manifest that is missing',
        build: () => {
          const dir = corruptedCopy('entry-no-manifest')
          rmSync(join(dir, 'manifest.jsonl'))
          return dir
        },
        says: 'CHAIN MISSING: manifest.jsonl\n'
      },
      {
        name: 'an emptied manifest beside an export entry that is not the first',
        build: () => emptiedCopy('entry-emptied'),
        says: /^EXPORT ENTRY FAILS: its index is \d+, and the manifest holds 0 entries\nits prevHash is not/
      },
      {
        name: "an emptied manifest beside the Case's first export entry",
        build: emptiedToFirstExport,
        says: /^CHAIN EMPTY: manifest\.jsonl, but evidence\.json lists [0-9a-f-]+\n$/
      },
      {
        name: 'an emptied manifest beside an index that lists only an upload',
        build: emptiedUploadOnly,
        says: /^CHAIN EMPTY: manifest\.jsonl, but evidence\.json lists [0-9a-f-]+\n$/
      },
      {
        name: 'an empty manifest beside only a lineage chain',
        build: () =>
          editedNoEvidence('entry-only-lineage', (dir) => {
            const path = join(dir, lineageChainPath('source-case', 'other'))
            mkdirSync(dirname(path), { recursive: true })
            writeFileSync(path, '')
          }),
        says: 'CHAIN EMPTY: manifest.jsonl, in a Shared Case package\n'
      },
      {
        name: 'a page still enclosed beside an empty manifest and an index with no exhibit',
        build: rowsRemoved,
        says: /^CHAIN EMPTY: manifest\.jsonl, but evidence\.json lists files in a subfolder: pages\/[0-9a-f-]+\.mhtml\n$/
      },
      // A file with a size is not a file with an entry.
      ...[
        ['a line feed', '\n'],
        ['a carriage return and a line feed', '\r\n'],
        ['spaces and a line feed', '   \n'],
        ['a value that is no object', '5\n']
      ].map(([held, text]) => ({
        name: `a manifest that holds only ${held}`,
        build: () => manifestOf(text),
        says: 'CHAIN EMPTY: manifest.jsonl holds no entry\n'
      })),
      {
        name: 'a manifest that is not JSON',
        build: () => manifestOf('not json\n'),
        says: 'CHAIN UNREADABLE: manifest.jsonl\n'
      },
      {
        name: 'a manifest that is not JSON past its first entry',
        build: () => {
          const dir = corruptedCopy('entry-manifest-tail')
          appendFileSync(join(dir, 'manifest.jsonl'), 'not json\n')
          return dir
        },
        says: 'CHAIN UNREADABLE: manifest.jsonl\n'
      },
      {
        name: 'an empty manifest beside a lineage folder that holds no chain',
        build: () => emptyLineagePackage('entry-empty-lineage'),
        says: 'CHAIN EMPTY: manifest.jsonl, in a Shared Case package\n'
      },
      {
        name: "an emptied package that holds another Case's first export entry",
        build: () => emptiedToOtherCase('entry-other-case'),
        says: /^CASE NOT NAMED: export-entry\.json names Case [0-9a-f-]+, but evidence\.json names Case [0-9a-f-]+\n$/
      },
      {
        name: 'an export entry with no caseId',
        build: () => withoutCaseId('entry-no-case-id'),
        says: 'CASE NOT NAMED: export-entry.json names no Case\n'
      },
      {
        name: 'an index with no case.id',
        build: () => withoutIndexedCase('entry-no-index-case'),
        says: 'CASE NOT NAMED: evidence.json names no Case\n'
      },
      {
        name: 'an empty manifest beside an export entry that declares a selection',
        build: () => selectionOfNothing('entry-empty-selection'),
        says: 'CHAIN EMPTY: manifest.jsonl, but export-entry.json declares a selection of exhibits\n'
      },
      {
        name: 'an empty manifest beside a member chain',
        build: async () => {
          const dir = await newCasePackage('entry-empty-shared')
          writeFileSync(join(dir, memberChainPath('other')), '')
          return dir
        },
        says: 'CHAIN EMPTY: manifest.jsonl, in a Shared Case package\n'
      },
      {
        name: 'an empty manifest beside an index that is empty',
        build: async () => {
          const dir = await newCasePackage('entry-empty-index')
          writeFileSync(join(dir, 'evidence.json'), '')
          return dir
        },
        says: 'INDEX UNREADABLE: evidence.json\n'
      }
    ]
    for (const shell of ['sh', 'bash'] as const) {
      it.skipIf(!RUNS)(`says under ${shell} that a Case held no evidence at export`, async () => {
        const dir = await newCasePackage('entry-no-evidence')
        expect(checkExportEntry(dir, shell)).toEqual({
          status: 0,
          stdout: `export entry is the first entry of the chain: ${signedFor(dir)}\n`
        })
      })
      it.skipIf(!RUNS)(`fails an empty manifest when find fails under ${shell}`, async () => {
        const dir = await newCasePackage('entry-find-fails')
        const block = exportEntryBlock()
        const failing = { ...block, code: `find() { return 1; }\n${block.code}` }
        expect(runPlain([failing], dir, shell)).toEqual({
          status: 1,
          stdout: 'CHAINS NOT LISTED: the list of chains is incomplete\n'
        })
      })
      // A genuine package: a hash that was not taken is not one that differs.
      it.skipIf(!RUNS)(
        `does not compare a hash sha256sum did not print under ${shell}`,
        async () => {
          const dir = await newCasePackage('entry-no-sha256sum')
          const block = exportEntryBlock()
          for (const without of ['sha256sum() { return 127; }', 'sha256sum() { :; }']) {
            const failing = { ...block, code: `${without}\n${block.code}` }
            expect(runPlain([failing], dir, shell), without).toEqual({
              status: 1,
              stdout: 'PACKAGE HASH NOT COMPARED: sha256sum printed no hash\n'
            })
          }
          expect(checkExportEntry(dir, shell).status).toBe(0)
        }
      )
      it.skipIf(!RUNS)(`passes the good package under ${shell}`, () => {
        expect(checkExportEntry(packageDir, shell)).toEqual({
          status: 0,
          stdout: ENTRY_FOLLOWS + FILES_SIGNED
        })
      })
      for (const { name, build, says } of FAILING) {
        it.skipIf(!RUNS)(`fails ${name} under ${shell}`, async () => {
          const { status, stdout } = checkExportEntry(await build(), shell)
          if (typeof says === 'string') expect(stdout).toBe(says)
          else expect(stdout).toMatch(says)
          expect(status).toBe(1)
        })
      }
    }
  })

  // #2475: what VERIFY.md tells the reader of such a package to run, and what the blocks it
  // tells the reader to leave out print. This holds the written steps to the two verifiers.
  it.skipIf(!RUNS)(
    'passes the by-hand steps on the package of a Case that held no evidence',
    async () => {
      const dir = await newCasePackage('by-hand-steps')
      const runbook = readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
      const block = (marker: string): RunbookBlock => {
        const found = extractRunbookBlocks(runbook).filter(({ code }) => code.includes(marker))
        expect(found, marker).toHaveLength(1)
        return found[0]
      }
      const said = runbook.replace(/\s+/g, ' ')
      expect(said).toContain(
        'run step 1, the block above, and the recipes of steps 2 and 3 with ' +
          '`line=$(cat export-entry.json)`, and stop there.'
      )

      for (const marker of ['sha256sum -c -', 'def unsigned:', 'EXPORT ENTRY FAILS']) {
        expect(runPlain([block(marker)], dir).status, marker).toBe(0)
      }
      expect(runPlain([block('NO SIGNED ENTRY')], dir)).toEqual({ status: 0, stdout: '' })

      const signature = block('openssl dgst -sha256 -verify')
      const code = signature.code.replace(
        "line=$(sed -n '1p' manifest.jsonl)",
        'line=$(cat export-entry.json)'
      )
      expect(code).not.toBe(signature.code)
      const { stdout } = runPlain([{ ...signature, code }], dir)
      expect(stdout).toContain('Verified OK')
      const { entryHash } = JSON.parse(readFileSync(join(dir, 'export-entry.json'), 'utf-8')) as {
        entryHash: string
      }
      const hashed = runPlain([{ ...signature, code }, block('del(.entryHash, .signature)')], dir)
      expect(hashed.stdout.trim().split('\n').at(-1)).toBe(`${entryHash}  -`)

      for (const shell of ['sh', 'bash'] as const) {
        for (const marker of [
          EXHIBIT_BLOCK,
          DERIVED_BLOCK,
          'token_imprint() {',
          'receipt=$(mktemp)',
          'echo "head OK'
        ]) {
          const { status, stdout } = runOver(block(marker), dir, contentHash, shell)
          expect(stdout, marker).toBe('CHAIN MISSING OR EMPTY: manifest.jsonl\n')
          expect(status, marker).not.toBe(0)
        }
      }
    }
  )

  // A list `echo` did not start is a list with a chain missing. In the braces only the last
  // command's status counts, so `find` would hide the failure without the `&&`.
  it.skipIf(!RUNS)('all four blocks fail when a chain list cannot be written', () => {
    const runbook = readFileSync(join(packageDir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
    const page = readFileSync(join(process.cwd(), 'website/content/docs/threat-model.mdx'), 'utf-8')
    const listing = extractRunbookBlocks(runbook).filter(({ code }) =>
      ['token_imprint() {', 'receipt=$(mktemp)', 'echo "head OK'].some((text) =>
        code.includes(text)
      )
    )
    expect(listing).toHaveLength(3)
    const echo = 'echo() { [ "$1" != manifest.jsonl ] && command echo "$@"; }'
    for (const block of [...listing, imprintBlock(page)]) {
      const failing = { ...block, code: `${echo}\n${block.code}` }
      for (const shell of ['sh', 'bash'] as const) {
        const { status, stdout } = runOver(failing, packageDir, contentHash, shell)
        expect(stdout, block.section).toMatch(
          /^CHAINS NOT LISTED: the list of chains is incomplete\n/
        )
        expect(status, block.section).not.toBe(0)
      }
    }
  })

  /** The one block of `text` that reads a token's imprint. */
  const imprintBlock = (text: string): RunbookBlock => {
    const blocks = extractRunbookBlocks(text).filter(({ code }) =>
      code.includes('token_imprint() {')
    )
    expect(blocks).toHaveLength(1)
    return blocks[0]
  }

  /** Runs `block` over `hash`. runPlain fills no placeholder, so the hash goes in first. */
  const runOver = (
    block: RunbookBlock,
    target: string,
    hash: string,
    shell: 'sh' | 'bash' = 'sh',
    options: string[] = []
  ): { status: number; stdout: string } =>
    runPlain(
      [{ ...block, code: block.code.split('<contentHash>').join(hash) }],
      target,
      shell,
      options
    )

  /**
   * Copies of `dir` whose manifest is missing, is empty, holds a line that is
   * not JSON, and is missing beside a member chain with the same entries.
   */
  const brokenChains = (
    dir: string
  ): Record<'missing' | 'empty' | 'unreadable' | 'memberOnly', string> => {
    const copyOf = (name: string): string => {
      const copy = `${dir}-${name}`
      cpSync(dir, copy, { recursive: true })
      return copy
    }
    const missing = copyOf('missing')
    rmSync(join(missing, 'manifest.jsonl'))
    const empty = copyOf('empty')
    writeFileSync(join(empty, 'manifest.jsonl'), '')
    const unreadable = copyOf('unreadable')
    appendFileSync(join(unreadable, 'manifest.jsonl'), 'not json\n')
    const memberOnly = copyOf('member-only')
    cpSync(join(memberOnly, 'manifest.jsonl'), join(memberOnly, memberChainPath('other')))
    rmSync(join(memberOnly, 'manifest.jsonl'))
    return { missing, empty, unreadable, memberOnly }
  }

  /** Exports the case again with two tokens naming the committed exhibit, neither binding it. */
  const unattestedPackage = (name: string): Promise<string> => {
    appendStamp(refusedToken().toString('base64'), committedHash())
    appendStamp(Buffer.from('no token').toString('base64'), committedHash())
    return exportPackage(name)
  }

  it.skipIf(!RUNS)(
    "the runbook's imprint block prints the first token that attests the hash and fails when none does",
    async () => {
      const { dir, id, hash, index } = await refusedThenBinding('imprint-block')
      const enclosed = sha256(readFileSync(join(dir, 'timestamps', `${id}.tst`)))
      const { missing, empty, unreadable, memberOnly } = brokenChains(dir)
      const refusedHash = committedHash()
      const unattested = await unattestedPackage('imprint-block-unattested')
      const block = imprintBlock(readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8'))

      for (const shell of ['sh', 'bash'] as const) {
        expect(runOver(block, dir, hash, shell)).toEqual({
          status: 0,
          stdout: `manifest.jsonl entry ${index} attests ${hash}; its token has SHA-256 ${enclosed}\n`
        })
        const FAILING = [
          [unattested, refusedHash, `NO TOKEN ATTESTS ${refusedHash}: 2 signed token(s) name it\n`],
          [dir, refusedHash, `no signed token names ${refusedHash}\n`],
          [missing, hash, 'CHAIN MISSING OR EMPTY: manifest.jsonl\n'],
          [empty, hash, 'CHAIN MISSING OR EMPTY: manifest.jsonl\n'],
          [unreadable, hash, 'CHAIN UNREADABLE: manifest.jsonl\n'],
          [
            memberOnly,
            hash,
            'CHAIN MISSING OR EMPTY: manifest.jsonl\n' +
              `${memberChainPath('other')} entry ${index} attests ${hash}; ` +
              `its token has SHA-256 ${enclosed}\n`
          ]
        ]
        for (const [target, forHash, stdout] of FAILING) {
          expect(runOver(block, target, forHash, shell)).toEqual({ status: 1, stdout })
        }
      }
    }
  )

  it.skipIf(!RUNS)(
    "the runbook's imprint block prints only the first of two tokens that attest the hash",
    async () => {
      const { dir, hash, index, tokenSha } = await refusedThenTwoBinding('imprint-block-two')
      const block = imprintBlock(readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8'))
      for (const shell of ['sh', 'bash'] as const) {
        expect(runOver(block, dir, hash, shell)).toEqual({
          status: 0,
          stdout: `manifest.jsonl entry ${index} attests ${hash}; its token has SHA-256 ${tokenSha}\n`
        })
      }
    }
  )

  // zsh stops at a file pattern that matches nothing, as bash does under failglob. Most
  // packages hold no member chain, so a pattern there hid the token of a stamped exhibit.
  // At a zsh prompt, history expansion rewrites the `[!0-9+]` of the recipe as well, so
  // both documents have to send the reader to a file.
  it.skipIf(!RUNS)(
    'both imprint blocks find the token where an unmatched file pattern is an error',
    async () => {
      const { dir, hash, index, refused } = await refusedThenBinding('failglob')
      expect(
        readdirSync(dir).filter((name) => /^(manifest\..+\.jsonl|lineage)$/.test(name))
      ).toEqual([])
      const tokenSha = sha256(Buffer.from(manifestLines(dir)[index].tsaToken!, 'base64'))
      const runbook = readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
      const page = readFileSync(
        join(process.cwd(), 'website/content/docs/threat-model.mdx'),
        'utf-8'
      )
      const failglob = ['-O', 'failglob']
      expect(runOver(imprintBlock(runbook), dir, hash, 'bash', failglob)).toEqual({
        status: 0,
        stdout: `manifest.jsonl entry ${index} attests ${hash}; its token has SHA-256 ${tokenSha}\n`
      })
      expect(runOver(imprintBlock(page), dir, hash, 'bash', failglob)).toEqual({
        status: 0,
        stdout:
          `manifest.jsonl entry ${index - 1}: imprint ${'f'.repeat(64)}, ` +
          `token SHA-256 ${sha256(refused)}\n` +
          `manifest.jsonl entry ${index}: imprint ${hash}, token SHA-256 ${tokenSha}\n`
      })
      for (const text of [runbook, page]) {
        expect(text.replace(/\s+/g, ' ')).toContain('run `sh <file>` in the package directory')
      }
    }
  )

  // A chain `find` did not list is a chain nobody read, so neither a token found in the
  // Owner's chain nor "no signed token names" is an answer over the package.
  it.skipIf(!RUNS)('both imprint blocks fail when find cannot list the chains', async () => {
    const { dir, hash, index, tokenSha } = await refusedThenTwoBinding('find-fails')
    const unnamed = committedHash()
    for (const [path, found] of [
      [
        join(dir, PACKAGE_ROOT_FILES.verifyRunbook),
        `entry ${index} attests ${hash}; its token has SHA-256 ${tokenSha}\n`
      ],
      [
        join(process.cwd(), 'website/content/docs/threat-model.mdx'),
        `entry ${index}: imprint ${hash}, token SHA-256 ${tokenSha}\n`
      ]
    ]) {
      const block = imprintBlock(readFileSync(path, 'utf-8'))
      const failing = { ...block, code: `find() { return 1; }\n${block.code}` }
      for (const shell of ['sh', 'bash'] as const) {
        const read = runOver(failing, dir, hash, shell)
        expect(read.status, path).toBe(1)
        expect(read.stdout).toMatch(/^CHAINS NOT LISTED: the list of chains is incomplete\n/)
        expect(read.stdout).toContain(`manifest.jsonl ${found}`)
        expect(runOver(failing, dir, unnamed, shell), path).toEqual({
          status: 1,
          stdout: 'CHAINS NOT LISTED: the list of chains is incomplete\n'
        })
      }
    }
  })

  // Shapes an export can produce, or that differ from one only in their token, each
  // through both programs and the timestamp step of both documents.
  describe('a token that does not attest the hash ahead of the one that does', () => {
    interface Shape {
      name: string
      ahead: () => string
      binding?: (hash: string) => string
      binary: BinaryVerdict
      damage?: (dir: string, id: string) => void
      script: ScriptVerdict
      says: string
      byHand: 'pass' | 'fail' | 'incomplete'
    }
    let otherTsa: LocalTsa | null = null
    let forger: LocalTsa | null = null

    beforeAll(() => {
      if (!RUNS) return
      otherTsa = createLocalTsa()
      forger = createLocalTsa({
        subject: '/O=DigiCert, Inc./CN=Forger',
        issuer: '/O=DigiCert, Inc.'
      })
    })

    afterAll(() => {
      otherTsa?.dispose()
      forger?.dispose()
    })

    const refused = (): string => refusedToken().toString('base64')
    // Package Verification checks no TSA signature, so it passes these by design.
    const UNLISTED_BINDING = {
      binding: (hash: string) => otherTsa!.issueToken(hash).toString('base64'),
      binary: 'pass',
      script: 'incomplete',
      says: `not fully checked: ${UNLISTED}`,
      byHand: 'incomplete'
    } as const
    const SHAPES: Shape[] = [
      { name: 'a refused token, then an unlisted one', ahead: refused, ...UNLISTED_BINDING },
      { name: 'an empty token, then an unlisted one', ahead: () => '', ...UNLISTED_BINDING },
      {
        name: 'an empty token, with the file of the binding one missing',
        ahead: () => '',
        damage: (dir, id) => {
          rmSync(join(dir, 'timestamps', `${id}.tst`))
          reindexFile(dir, `timestamps/${id}.tst`)
          signFiles(dir)
        },
        binary: 'fail',
        script: 'fail',
        says: 'no enclosed file holds those bytes',
        byHand: 'fail'
      },
      {
        name: 'an empty token, with the binding one signed under a listed name that is false',
        ahead: () => '',
        binding: (hash) => forger!.issueToken(hash).toString('base64'),
        binary: 'pass',
        script: 'fail',
        says: 'TSA signature does not verify to tsa-root.pem',
        byHand: 'fail'
      }
    ]

    for (const { name, ahead, binding = bindingToken, damage, ...row } of SHAPES) {
      it.skipIf(!RUNS)(`gives each checker's verdict on ${name}`, async () => {
        const { id, hash } = await ingestUnstamped()
        appendStamp(ahead(), hash)
        const token = binding(hash)
        appendStamp(token, hash)
        const dir = await exportPackage(name.replace(/\W+/g, '-'), { captureIds: [id] })
        expect(readFileSync(join(dir, 'timestamps', `${id}.tst`)).toString('base64')).toBe(token)
        damage?.(dir, id)

        const { binary, script, scriptSteps, scriptOutput } = checkConformance(dir)
        expect({ binary, script, scriptSteps }, scriptOutput).toEqual({
          binary: row.binary,
          script: row.script,
          scriptSteps: [6]
        })
        expect(scriptOutput).toContain(row.says)
        const taken = [sha256(Buffer.from(token, 'base64'))]
        const runbook = readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
        expect(followByHand(runbook, dir, hash)).toMatchObject({ verdict: row.byHand, taken })
        // The page is for packages of older versions, and its command knows no third result.
        const page = readFileSync(PAGE, 'utf-8')
        expect(followByHand(page, dir, hash)).toMatchObject({
          verdict: row.byHand === 'incomplete' ? 'fail' : row.byHand,
          taken
        })
      })
    }
  })

  describe('which roots a package encloses (#587)', () => {
    const DIGICERT_LINE = 'TSA signature verifies to tsa-root.pem over imprint'

    // The setting says who is asked next. Only the tokens say who signed.
    it.skipIf(!RUNS)('encloses the root of the token, whatever authority is set', async () => {
      const { id, hash } = await ingestUnstamped()
      appendStamp(bindingToken(hash), hash)
      updateSettings({ tsaUrl: 'https://tsa.example/timestamp' })
      const dir = await exportPackage('setting-changed', { captureIds: [id] })
      expect(readFileSync(join(dir, PACKAGE_ROOT_FILES.tsaRoot), 'utf-8')).toBe(tsa!.rootPem)
      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(0)
      expect(output).toContain(`${DIGICERT_LINE} ${hash} (DigiCert)`)
      for (const path of [join(dir, PACKAGE_ROOT_FILES.verifyRunbook), PAGE]) {
        expect(followByHand(readFileSync(path, 'utf-8'), dir, hash).verdict, path).toBe('pass')
      }
    })

    it.skipIf(!RUNS)(
      'checks a Case stamped under an own address, exported on the default',
      async () => {
        const other = createLocalTsa()
        try {
          const { id, hash } = await ingestUnstamped()
          updateSettings({ tsaUrl: 'https://tsa.example/timestamp' })
          const at = appendStamp(other.issueToken(hash).toString('base64'), hash)
          updateSettings({ tsaUrl: DEFAULT_TSA_URL })
          const later = await ingestUnstamped('<html><body>later</body></html>')
          const dir = await exportPackage('own-address', { captureIds: [id, later.id] })
          expect(existsSync(join(dir, PACKAGE_ROOT_FILES.tsaRoot))).toBe(true)

          const { status, output } = runVerifyScript(dir)
          expect(status, output).toBe(3)
          expect(output.split(UNCHECKED_ONE)).toHaveLength(3)
          expect(output).toContain(
            `INCOMPLETE [step 6] timestamps/${id}.tst: not fully checked: ${UNLISTED}`
          )
          expect(output.split("The name is the token's own statement, not proof")).toHaveLength(2)

          const runbook = readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
          expect(followByHand(runbook, dir, hash).verdict).toBe('incomplete')
          const limit = extractRunbookBlocks(runbook)
            .filter(({ code }) => code.includes('TIME LIMIT OK'))
            .map((block) => ({
              ...block,
              code: block.code.replace('<captureId>', later.id).replace('<entryIndex>', String(at))
            }))
          expect(runPlain(limit, dir)).toEqual({
            status: 3,
            stdout: `TIME LIMIT NOT FULLY CHECKED: entry ${at} of manifest.jsonl: ${UNLISTED}\n`
          })
        } finally {
          other.dispose()
        }
      }
    )

    it.skipIf(!RUNS)('encloses both roots for tokens of both services', async () => {
      const { freetsa } = standInServices()
      const { id, hash } = await ingestUnstamped()
      appendStamp(freetsa.issueToken(hash).toString('base64'), hash)
      const dir = await exportPackage('both-services')
      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(0)
      expect(output).toContain(`${DIGICERT_LINE} ${contentHash} (DigiCert)`)
      expect(output).toContain(
        `timestamps/${id}.tst: TSA signature verifies to tsa-root-freetsa.pem over imprint ` +
          `${hash} (FreeTSA)`
      )
      const index = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf-8'))
      const roots = ['tsa-root.pem', 'tsa-root-freetsa.pem']
      expect(
        index.verificationMaterials.tsaRoots.map(({ path }: { path: string }) => path)
      ).toEqual(roots)
      const listed = index.artifacts.map(({ path }: { path: string }) => path)
      expect(listed).toEqual(expect.arrayContaining(roots))
      const report = readFileSync(join(dir, PACKAGE_ROOT_FILES.report), 'utf-8')
      expect(report).toContain('<code>tsa-root.pem</code> (DigiCert), <code>tsa-root-freetsa.pem')
      expect(report).not.toContain('Some timestamps are not fully checked')
    })

    // The export reads the token of a deleted capture, and verify.sh requires none for it.
    it.skipIf(!RUNS)(
      'passes, with no alert, on an unlisted token of a deleted capture',
      async () => {
        const other = createLocalTsa()
        try {
          const { id, hash } = await ingestUnstamped()
          appendStamp(other.issueToken(hash).toString('base64'), hash)
          const alert = 'Some timestamps are not fully checked by this package alone'
          const report = (dir: string) =>
            readFileSync(join(dir, PACKAGE_ROOT_FILES.report), 'utf-8')
          expect(report(await exportPackage('unlisted-active'))).toContain(alert)

          await captureLifecycle.delete(id)
          const dir = await exportPackage('unlisted-deleted')
          const { status, output } = runVerifyScript(dir)
          expect(status, output).toBe(0)
          expect(report(dir)).not.toContain(alert)
          const index = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf-8'))
          expect(index.warnings.tsaTrustAnchorNote).toContain(
            'At least one token names a service whose root this package does not enclose.'
          )
        } finally {
          other.dispose()
        }
      }
    )

    it.skipIf(!RUNS)('encloses the root that a deleted capture alone needs', async () => {
      await captureLifecycle.delete(captureId)
      const dir = await exportPackage('deleted-stamp')
      expect(existsSync(join(dir, PACKAGE_ROOT_FILES.tsaRoot))).toBe(true)
      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(0)
      expect(output).toContain('so they are expected absent and need no root')
    })

    interface RootRow {
      name: string
      damage: (dir: string) => void
      fails: string[]
    }
    const own = (): string => createdOther!.rootPem
    let createdOther: LocalTsa | null = null
    beforeAll(() => {
      if (RUNS) createdOther = createLocalTsa()
    })
    afterAll(() => createdOther?.dispose())

    const NOT_THE_ROOT = (file: string, name: string): string =>
      `FAIL [step 6] ${file} is not the root of ${name} that Birdbrain encloses: its SHA-256 is `
    const ROOTS: RootRow[] = [
      {
        name: "a root of the packager's own in the empty FreeTSA slot, not in the index",
        damage: (dir) => writeFileSync(join(dir, 'tsa-root-freetsa.pem'), own()),
        fails: [NOT_THE_ROOT('tsa-root-freetsa.pem', 'FreeTSA')]
      },
      {
        name: "a root of the packager's own in the empty FreeTSA slot, in the index",
        damage: (dir) => {
          writeFileSync(join(dir, 'tsa-root-freetsa.pem'), own())
          reindexFile(dir, 'tsa-root-freetsa.pem')
          signFiles(dir)
        },
        fails: [NOT_THE_ROOT('tsa-root-freetsa.pem', 'FreeTSA')]
      },
      {
        name: "the genuine root and one of the packager's own in one file",
        damage: (dir) => {
          appendFileSync(join(dir, 'tsa-root.pem'), own())
          reindexFile(dir, 'tsa-root.pem')
          signFiles(dir)
        },
        fails: ['FAIL [step 6] tsa-root.pem holds more than one certificate, so it was not used']
      },
      {
        name: 'a root file that is no certificate',
        damage: (dir) => {
          writeFileSync(join(dir, 'tsa-root.pem'), 'no certificate\n')
          reindexFile(dir, 'tsa-root.pem')
          signFiles(dir)
        },
        fails: ['FAIL [step 6] tsa-root.pem could not be read as a certificate']
      }
    ]
    for (const { name, damage, fails } of ROOTS) {
      it.skipIf(!RUNS)(`fails ${name}, in both verifiers`, () => {
        const dir = corruptedCopy(name.replace(/\W+/g, '-'))
        damage(dir)
        const { binary, binaryFailures, script, scriptSteps, scriptOutput } = checkConformance(dir)
        expect({ binary, script, scriptSteps }, scriptOutput).toEqual({
          binary: 'fail',
          script: 'fail',
          scriptSteps: [6]
        })
        for (const line of fails) expect(scriptOutput).toContain(line)
        expect(binaryFailures.map((failure) => failure.name)).toEqual([
          expect.stringMatching(/^timestamp root tsa-root/)
        ])
        // Step 6a's own block says so too, or prints a fingerprint other than the table's.
        const [roots] = extractRunbookBlocks(
          readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
        ).filter(({ code }) => code.includes('subject and issuer must be identical'))
        const { status, stdout } = runPlain([roots], dir)
        if (fails[0].includes('its SHA-256 is')) {
          expect(stdout).toContain(new X509Certificate(own()).fingerprint256)
        } else {
          expect(status).toBe(1)
          expect(stdout).toContain('ROOT FAIL: tsa-root.pem')
        }
      })
    }

    it.skipIf(!RUNS)('names another tsa-root file as not used, and does not fail it', () => {
      const dir = corruptedCopy('extra-root')
      writeFileSync(join(dir, 'tsa-root-foo.pem'), own())
      const { status, output } = runVerifyScript(dir)
      expect(status, output).toBe(0)
      expect(output).toContain('tsa-root-foo.pem is not a file Birdbrain encloses and was not used')
    })
  })

  // The schema lets a tsaToken hold any string. verify.sh and the page drop every
  // character up to code 32 from it, so the by-hand block has to as well.
  it.skipIf(!RUNS)(
    'reads a token with a control character in it as verify.sh does, by hand and on the page',
    async () => {
      const controls = Array.from({ length: 33 }, (_, code) => String.fromCharCode(code)).join('')
      const { hash } = await ingestUnstamped()
      const token = bindingToken(hash)
      const index = appendStamp(`${token.slice(0, 40)}${controls}${token.slice(40)}`, hash)
      const dir = await exportPackage('control-characters')
      expect(checkConformance(dir)).toMatchObject({ binary: 'pass', script: 'pass' })

      const tokenSha = sha256(Buffer.from(token, 'base64'))
      const runbook = readFileSync(join(dir, PACKAGE_ROOT_FILES.verifyRunbook), 'utf-8')
      const page = readFileSync(
        join(process.cwd(), 'website/content/docs/threat-model.mdx'),
        'utf-8'
      )
      for (const shell of ['sh', 'bash'] as const) {
        expect(runOver(imprintBlock(runbook), dir, hash, shell)).toEqual({
          status: 0,
          stdout: `manifest.jsonl entry ${index} attests ${hash}; its token has SHA-256 ${tokenSha}\n`
        })
        expect(runOver(imprintBlock(page), dir, hash, shell)).toEqual({
          status: 0,
          stdout: `manifest.jsonl entry ${index}: imprint ${hash}, token SHA-256 ${tokenSha}\n`
        })
      }
    }
  )

  // The threat model page prints the same reading for a package whose own
  // VERIFY.md has the old step.
  it.skipIf(!RUNS)(
    "the threat model page's block lists each token's imprint and fails when none attests the hash",
    async () => {
      const page = readFileSync(
        join(process.cwd(), 'website/content/docs/threat-model.mdx'),
        'utf-8'
      )
      const block = imprintBlock(page)
      expect(block.code).toContain(VERIFY_RECIPES.tokenImprint)

      const { dir, id, hash, index, refused } = await refusedThenBinding('page-block')
      const enclosed = sha256(readFileSync(join(dir, 'timestamps', `${id}.tst`)))
      const listed =
        `manifest.jsonl entry ${index - 1}: imprint ${'f'.repeat(64)}, ` +
        `token SHA-256 ${sha256(refused)}\n` +
        `manifest.jsonl entry ${index}: imprint ${hash}, token SHA-256 ${enclosed}\n`
      const { missing, empty, unreadable, memberOnly } = brokenChains(dir)

      const wrapped = await ingestUnstamped('<html><body>wrapped token</body></html>')
      const wrappedIndex = appendStamp(
        bindingToken(wrapped.hash).replace(/(.{64})/g, '$1\r\n'),
        wrapped.hash
      )
      const refusedHash = committedHash()
      const later = await unattestedPackage('page-block-later')
      const wrappedToken = sha256(readFileSync(join(later, 'timestamps', `${wrapped.id}.tst`)))

      const NO_CHAIN = 'CHAIN MISSING, EMPTY OR UNREADABLE: manifest.jsonl\n'
      for (const shell of ['sh', 'bash'] as const) {
        expect(runOver(block, dir, hash, shell)).toEqual({ status: 0, stdout: listed })
        expect(runOver(block, later, wrapped.hash, shell)).toEqual({
          status: 0,
          stdout:
            `manifest.jsonl entry ${wrappedIndex}: imprint ${wrapped.hash}, ` +
            `token SHA-256 ${wrappedToken}\n`
        })
        const unattested = runOver(block, later, refusedHash, shell)
        expect(unattested.status).toBe(1)
        expect(unattested.stdout).toMatch(
          new RegExp(
            `^manifest\\.jsonl entry \\d+: imprint f{64}, .*\n` +
              `manifest\\.jsonl entry \\d+: imprint unreadable, .*\n` +
              `NO TOKEN ATTESTS ${refusedHash}\n$`
          )
        )
        for (const target of [missing, empty]) {
          expect(runOver(block, target, hash, shell)).toEqual({
            status: 1,
            stdout: NO_CHAIN
          })
        }
        expect(runOver(block, unreadable, hash, shell)).toEqual({
          status: 1,
          stdout: `CHAIN UNREADABLE: manifest.jsonl\n${listed}`
        })
        expect(runOver(block, memberOnly, hash, shell)).toEqual({
          status: 1,
          stdout: NO_CHAIN + listed.replaceAll('manifest.jsonl', memberChainPath('other'))
        })
        // An exhibit nobody stamped makes no claim, which is not a failure of the package.
        expect(runOver(block, dir, refusedHash, shell)).toEqual({
          status: 1,
          stdout: `no signed token names ${refusedHash}\n`
        })
      }
    }
  )

  // The member chain makes it a Shared Case package, which fails with no export
  // entry (#2658). Steps 2 and 4a still say what the chains lack. The Birdbrain
  // verifier cannot open the package at all.
  it.skipIf(!RUNS)('fails an unsigned chain beside a member chain it cannot read', () => {
    const dir = corruptedCopy('unsigned-and-incomplete')
    forgeUnsignedCapture(dir)
    mkdirSync(join(dir, memberChainPath('unreadable')))
    const { status, output } = runVerifyScript(dir)
    expect(status, output).toBe(1)
    expect(output).toContain(
      'FAIL [step 5] export-entry.json is missing from a Shared Case package'
    )
    expect(output).toContain(
      `INCOMPLETE [step 4a] ${memberChainPath('unreadable')}: the file cannot be read`
    )
    expect(output).toContain('   no entry in manifest.jsonl is signed\n')
    expect(output).not.toContain('NO SIGNED ENTRY')
  })

  // The comparison is numeric, so 1.0 is version 1. Only step 2 is asserted:
  // jq 1.7 and above keep the spelling when they recompute the entryHash, so
  // step 3 fails a package Package Verification passes.
  it.skipIf(!RUNS)('lets an unsigned entry spell schemaVersion 1 as 1.0', () => {
    const dir = corruptedCopy('unsigned-version-float')
    dropExportEntry(dir)
    dropTimestamps(dir)
    const text = chainText([firstFormCapture(dir)])
    const respelled = text.replace('"schemaVersion":1,', '"schemaVersion":1.0,')
    expect(respelled).not.toBe(text)
    writeManifest(dir, respelled, 1)
    expect(verifyEvidencePackage(dir).pass).toBe(true)
    const { output } = runVerifyScript(dir)
    expect(output).toContain('1 entr(ies) carry no signature')
    expect(output).not.toContain('FAIL [step 2]')
  })

  // #1453: each of these blocks once printed its MISMATCH line and exited 0, so
  // only verify.sh could fail the package. Each case runs the runbook's own
  // block, under the harness and under a plain shell, which has no pipefail to
  // carry a failure out of a loop.
  describe("the runbook's step 5 blocks on a tampered package", () => {
    const screenshotOf = (dir: string): string => {
      const capture = readFileSync(join(dir, 'manifest.jsonl'), 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { type: string; screenshotHash?: string })
        .find((line) => line.type === 'capture')!
      return screenshotPath(capture.screenshotHash!)
    }

    const TAMPERED = [
      {
        name: 'a substituted page',
        file: 'page',
        marker: CONTENT_BLOCK,
        path: () => join('pages', `${captureId}.mhtml`),
        mismatch: () => 'CONTENT MISMATCH',
        // The block goes on to the screenshot after the page fails.
        alsoSays: () => 'screenshot OK'
      },
      {
        name: 'a changed screenshot',
        file: 'screenshot',
        marker: CONTENT_BLOCK,
        path: () => screenshotOf(packageDir),
        mismatch: () => 'SCREENSHOT MISMATCH',
        alsoSays: () => 'content OK'
      },
      {
        name: 'a substituted exhibit',
        file: 'exhibit',
        marker: EXHIBIT_BLOCK,
        path: () => join('attachments', `${exhibitId}.zip`),
        mismatch: () => `EXHIBIT ${exhibitNumber} MISMATCH`
      },
      {
        name: 'a substituted derived file',
        file: 'derived file',
        marker: DERIVED_BLOCK,
        path: () => `pages/${captureId}_thumb.jpg`,
        mismatch: () => `DERIVED FILE MISMATCH: pages/${captureId}_thumb.jpg`
      }
    ]

    it.skipIf(!RUNS)('pass the good package under a plain shell', () => {
      const GOOD = [
        { marker: CONTENT_BLOCK, says: ['content OK', 'screenshot OK'] },
        { marker: EXHIBIT_BLOCK, says: [`exhibit ${exhibitNumber} OK`] },
        { marker: DERIVED_BLOCK, says: [`derived pages/${captureId}_thumb.jpg OK`] }
      ]
      // One shell per block, so each status is that block's own.
      for (const { marker, says } of GOOD) {
        const result = runPlain(
          [pickCapture(captureId), step5Block(packageDir, marker)],
          packageDir
        )
        expect(result.status, result.stdout).toBe(0)
        expect(result.stdout).not.toContain('MISMATCH')
        for (const text of says) expect(result.stdout).toContain(text)
      }
    })

    it.skipIf(!RUNS)('pass a capture entry with no screenshot hash', () => {
      // The block reads only $line, so dropping the field from it is an entry
      // that anchors no screenshot.
      const noShot: RunbookBlock = {
        ...pickCapture(captureId),
        code: `line=$(jq -c 'select(.type == "capture" and .captureId == "${captureId}") | del(.screenshotHash)' manifest.jsonl)\n`
      }
      const blocks = [noShot, step5Block(packageDir, CONTENT_BLOCK)]

      const harness = runRunbookBlocks(blocks, { cwd: packageDir })
      expect(harness.ok, `${harness.stdout}\n${harness.stderr}`).toBe(true)
      const plain = runPlain(blocks, packageDir)
      expect(plain.status, plain.stdout).toBe(0)
      for (const out of [harness.stdout, plain.stdout]) {
        expect(out).toContain('content OK')
        expect(out).not.toMatch(/screenshot/i)
      }
    })

    // Pasted into a fresh shell without step 2, the block has no hash to compare, and an
    // empty want equals the empty got of a page it could not name.
    it.skipIf(!RUNS)('exit non-zero when $line holds no expected hash', () => {
      const noHash: RunbookBlock = {
        ...pickCapture(captureId),
        code: `line=$(jq -c 'select(.type == "capture" and .captureId == "${captureId}") | del(.contentHash)' manifest.jsonl)\n`
      }
      for (const blocks of [
        [step5Block(packageDir, CONTENT_BLOCK)],
        [noHash, step5Block(packageDir, CONTENT_BLOCK)]
      ]) {
        const harness = runRunbookBlocks(blocks, { cwd: packageDir })
        expect(harness.ok, harness.stdout).toBe(false)
        // Under nounset an unset $line aborts the block before it prints a verdict.
        if (blocks.length > 1) {
          expect(harness.stdout).toContain('CONTENT MISMATCH: no expected hash')
        }
        for (const shell of ['sh', 'bash'] as const) {
          const plain = runPlain(blocks, packageDir, shell)
          expect(plain.status, `${shell}: ${plain.stdout}`).not.toBe(0)
          expect(plain.stdout).toContain('CONTENT MISMATCH: no expected hash')
          expect(plain.stdout).not.toContain('content OK')
        }
      }
    })

    // A loop that kept only its last file's result would pass every one-file case above,
    // so this package encloses two of each and damages only the one read first.
    it.skipIf(!RUNS)(
      'exit non-zero when an earlier file differs and a later one matches',
      async () => {
        const screenshot = await sharp({
          create: { width: 24, height: 24, channels: 4, background: { r: 9, g: 9, b: 9, alpha: 1 } }
        })
          .png()
          .toBuffer()
        const payload = '<html><body>Second capture</body></html>'
        const { capture: second } = await ingestMhtmlCapture({
          caseId,
          url: 'https://example.com/second',
          title: 'Second Page',
          timestamp: '2026-04-05T12:02:00.000Z',
          stream: Readable.from([Buffer.from(payload)]) as unknown as ReadableStream<Uint8Array>,
          textContent: payload,
          headers: {},
          browserVersion: '',
          userAgent: '',
          httpStatus: 200,
          extensionVersion: '',
          operatorId: 'op',
          operatorName: 'Test Operator',
          toolVersion: '0.1.0',
          screenshot
        })
        const attachment = join(tempDir, 'uploads', 'second.zip')
        writeFileSync(attachment, Buffer.from('PK\u0003\u0004 second attachment payload'))
        const [staged] = await uploadToStaging(caseId, [attachment])
        await commitStagedFiles(caseId, [staged.id])
        await backfillCase(caseId, { toolVersion: '0.1.0' })
        const dir = await exportPackage('runbook-two-of-each')

        const lines = readFileSync(join(dir, 'manifest.jsonl'), 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
        const exhibits = lines
          .filter((line) => line.type === 'exhibit')
          .map((line) => ({
            number: line.exhibitNumber as number,
            rel: (line.path as string).split('/').slice(1).join('/')
          }))
        const derived = lines
          .filter((line) => line.type === 'derivation')
          .map((line) => `pages/${(line.outputPath as string).split('/').pop()}`)
        expect(exhibits).toHaveLength(2)
        expect(exhibits[0].rel).toBe(`attachments/${exhibitId}.zip`)
        expect(derived).toEqual([`pages/${captureId}_thumb.jpg`, `pages/${second.id}_thumb.jpg`])

        for (const path of [exhibits[0].rel, derived[0]]) {
          const bytes = readFileSync(join(dir, path))
          bytes[0] ^= 0xff
          writeFileSync(join(dir, path), bytes)
        }

        const CASES = [
          {
            marker: EXHIBIT_BLOCK,
            mismatch: `EXHIBIT ${exhibits[0].number} MISMATCH`,
            ok: `exhibit ${exhibits[1].number} OK`
          },
          {
            marker: DERIVED_BLOCK,
            mismatch: `DERIVED FILE MISMATCH: ${derived[0]}`,
            ok: `derived ${derived[1]} OK`
          }
        ]
        for (const { marker, mismatch, ok } of CASES) {
          const blocks = [step5Block(dir, marker)]
          const harness = runRunbookBlocks(blocks, { cwd: dir })
          expect(harness.ok, harness.stdout).toBe(false)
          expect(harness.failedBlock).toMatch(/\(Step 5/)

          const plain = runPlain(blocks, dir)
          expect(plain.status, plain.stdout).not.toBe(0)
          for (const out of [harness.stdout, plain.stdout]) {
            expect(out).toContain(mismatch)
            expect(out).toContain(ok)
          }
        }
      }
    )

    // #2203: each block once read a manifest it could not open or parse as one holding no
    // exhibit, and exited 0. A row that `keepsRead` damages the manifest after its exhibits,
    // so the block still reports the entries jq read before it failed.
    const EMPTY_MANIFEST = 'CHAIN MISSING OR EMPTY: manifest.jsonl'
    const UNREAD_MANIFEST = [
      { name: 'a missing manifest', damage: (path: string) => rmSync(path), says: EMPTY_MANIFEST },
      {
        name: 'an empty manifest',
        damage: (path: string) => writeFileSync(path, ''),
        says: EMPTY_MANIFEST
      },
      {
        name: 'a manifest of one blank line',
        damage: (path: string) => writeFileSync(path, '\n'),
        says: EMPTY_MANIFEST
      },
      {
        name: 'a manifest of whitespace only',
        damage: (path: string) => writeFileSync(path, '   \n\n'),
        says: EMPTY_MANIFEST
      },
      {
        name: 'a manifest holding only null',
        damage: (path: string) => writeFileSync(path, 'null\n'),
        says: EMPTY_MANIFEST
      },
      {
        name: 'a manifest line that is not JSON',
        damage: (path: string) => appendFileSync(path, 'not json\n'),
        says: 'CHAIN UNREADABLE: manifest.jsonl',
        keepsRead: true
      },
      {
        name: 'a manifest line jq cannot index',
        damage: (path: string) => appendFileSync(path, '5\n'),
        says: 'CHAIN UNREADABLE: manifest.jsonl',
        keepsRead: true
      },
      // The entry test stops at the first object, so only a manifest with none before its bad
      // line fails if that test ran before the read and named the manifest empty.
      {
        name: 'a manifest whose only line is not JSON',
        damage: (path: string) => writeFileSync(path, 'not json\n'),
        says: 'CHAIN UNREADABLE: manifest.jsonl'
      },
      {
        name: 'a manifest whose only line jq cannot index',
        damage: (path: string) => writeFileSync(path, '5\n'),
        says: 'CHAIN UNREADABLE: manifest.jsonl'
      }
    ]

    for (const { name, damage, says, keepsRead } of UNREAD_MANIFEST) {
      it.skipIf(!RUNS)(`exit non-zero on ${name}`, () => {
        const dir = corruptedCopy(`runbook-unread-${name.replace(/\W/g, '-')}`)
        const blocks = [EXHIBIT_BLOCK, DERIVED_BLOCK].map((marker) => step5Block(dir, marker))
        const intact = blocks.map((block) => runPlain([block], dir))
        damage(join(dir, 'manifest.jsonl'))
        blocks.forEach((block, i) => {
          expect(intact[i].status, intact[i].stdout).toBe(0)
          expect(intact[i].stdout).not.toBe('')
          const harness = runRunbookBlocks([block], { cwd: dir })
          expect(harness.ok, harness.stdout).toBe(false)
          for (const shell of ['sh', 'bash'] as const) {
            const plain = runPlain([block], dir, shell)
            expect(plain.status, `${shell}: ${plain.stdout}`).not.toBe(0)
            expect(plain.stdout).toBe(`${says}\n${keepsRead ? intact[i].stdout : ''}`)
          }
        })
      })
    }

    for (const row of TAMPERED) {
      it.skipIf(!RUNS)(`exit non-zero on ${row.name}`, () => {
        const dir = corruptedCopy(`runbook-${row.name.replace(/\W/g, '-')}`)
        const path = join(dir, row.path())
        const bytes = readFileSync(path)
        bytes[0] ^= 0xff
        writeFileSync(path, bytes)
        const blocks = [pickCapture(captureId), step5Block(dir, row.marker)]

        const harness = runRunbookBlocks(blocks, { cwd: dir })
        expect(harness.ok, harness.stdout).toBe(false)
        expect(harness.failedBlock).toMatch(/\(Step 5/)
        expect(harness.stdout).toContain(row.mismatch())

        const plain = runPlain(blocks, dir)
        expect(plain.status, plain.stdout).not.toBe(0)
        expect(plain.stdout).toContain(row.mismatch())
        if (row.alsoSays) expect(plain.stdout).toContain(row.alsoSays())
      })

      it.skipIf(!RUNS)(`exit non-zero on a deleted ${row.file}`, () => {
        const dir = corruptedCopy(`runbook-deleted-${row.file.replace(/ /g, '-')}`)
        rmSync(join(dir, row.path()))
        const blocks = [pickCapture(captureId), step5Block(dir, row.marker)]

        // Under errexit and pipefail the failed hash aborts the block before it
        // prints a verdict, so only the failure is pinned here.
        const harness = runRunbookBlocks(blocks, { cwd: dir })
        expect(harness.ok, harness.stdout).toBe(false)
        expect(harness.failedBlock).toMatch(/\(Step 5/)

        const plain = runPlain(blocks, dir)
        expect(plain.status, plain.stdout).not.toBe(0)
        expect(plain.stdout).toContain(row.mismatch())
        if (row.alsoSays) expect(plain.stdout).toContain(row.alsoSays())
      })
    }
  })

  // Step 4 of docs/plans/2026-10-10-capture-engine-first-slice.md: the two
  // verifiers agree on each file present, absent, changed and missing, in a
  // package the export path wrote from a Capture built by hand. A changed or
  // missing file is written with its index row made to agree, so step 5 is
  // the only step of verify.sh left to catch it.
  describe('the Transaction Record and the PDF in both shipped verifiers (#1926)', () => {
    const ENGINE_ID = 'engine-capture'
    const FILES = [
      {
        label: 'Transaction Record',
        check: 'transaction record',
        field: 'transactionRecordHash',
        path: transactionRecordPath(ENGINE_HASHES.transactionRecord)
      },
      { label: 'PDF', check: 'pdf', field: 'pdfHash', path: pdfPath(ENGINE_HASHES.pdf) }
    ]

    const engineExport = async (name: string, fields?: EngineEntryFields): Promise<string> => {
      await seedEngineCapture({
        caseDir: join(tempDir, 'captures', caseId),
        caseId,
        captureId: ENGINE_ID,
        store: defaultCaptureStore,
        fields
      })
      return exportPackage(name)
    }

    const reindex = (dir: string, path: string): void => {
      const indexPath = join(dir, 'evidence.json')
      const evidence = JSON.parse(readFileSync(indexPath, 'utf-8')) as {
        artifacts: Array<{ path: string; sha256: string; sizeBytes: number }>
      }
      evidence.artifacts = evidence.artifacts.flatMap((artifact) => {
        if (artifact.path !== path) return [artifact]
        if (!existsSync(join(dir, path))) return []
        const bytes = readFileSync(join(dir, path))
        return [{ path, sha256: sha256(bytes), sizeBytes: bytes.length }]
      })
      writeFileSync(indexPath, JSON.stringify(evidence, null, 2))
    }

    const binaryRow = (dir: string, check: string) =>
      verifyEvidencePackage(dir).checks.find((c) => c.name === `capture ${ENGINE_ID} ${check}`)

    it.skipIf(!RUNS)('agree on both files present: PASS', async () => {
      const dir = await engineExport('engine-present')
      const result = checkConformance(dir)
      expect({ binary: result.binary, script: result.script }, result.scriptOutput).toEqual({
        binary: 'pass',
        script: 'pass'
      })
      for (const { check } of FILES) expect(binaryRow(dir, check)?.status).toBe('pass')
      expect(result.scriptOutput).toContain(
        '1 Transaction Record(s) and 1 PDF(s) bound to the signed chain'
      )
    })

    it.skipIf(!RUNS)('agree on an entry that anchors neither: SKIP, and no FAIL', async () => {
      const dir = await engineExport('engine-absent', ENGINE_ENTRY_FIELDS_WITHOUT_FILES)
      const result = checkConformance(dir)
      expect({ binary: result.binary, script: result.script }, result.scriptOutput).toEqual({
        binary: 'pass',
        script: 'pass'
      })
      for (const { check } of FILES) expect(binaryRow(dir, check)?.status).toBe('skip')
      expect(result.scriptOutput).toContain(
        '0 Transaction Record(s) and 0 PDF(s) bound to the signed chain'
      )
    })

    for (const { label, check, field, path } of FILES) {
      it.skipIf(!RUNS)(`agree on a changed byte in the ${label}: FAIL`, async () => {
        const dir = await engineExport(`engine-changed-${check.replace(/\W/g, '-')}`)
        const bytes = readFileSync(join(dir, path))
        bytes[0] ^= 0xff
        writeFileSync(join(dir, path), bytes)
        reindex(dir, path)
        const result = checkConformance(dir)
        expect(
          { binary: result.binary, script: result.script, steps: result.scriptSteps },
          result.scriptOutput
        ).toEqual({ binary: 'fail', script: 'fail', steps: [5] })
        expect(binaryRow(dir, check)).toMatchObject({
          status: 'fail',
          reason: `capture ${ENGINE_ID}: ${label} hash does not match manifest`
        })
        expect(result.scriptOutput).toContain(
          `FAIL [step 5] capture ${ENGINE_ID}: ${path} does not match its own content address`
        )
      })

      it.skipIf(!RUNS)(`agree on a missing ${label}: FAIL`, async () => {
        const dir = await engineExport(`engine-missing-${check.replace(/\W/g, '-')}`)
        rmSync(join(dir, path))
        reindex(dir, path)
        const result = checkConformance(dir)
        expect(
          { binary: result.binary, script: result.script, steps: result.scriptSteps },
          result.scriptOutput
        ).toEqual({ binary: 'fail', script: 'fail', steps: [5] })
        expect(binaryRow(dir, check)).toMatchObject({
          status: 'fail',
          reason: `capture ${ENGINE_ID}: ${label} file missing`
        })
        expect(result.scriptOutput).toContain(
          `FAIL [step 5] capture ${ENGINE_ID}: ${path} is missing but its signed entry carries ` +
            `a ${field}`
        )
      })
    }

    it.skipIf(!RUNS)("runs the runbook's step 5 commands over both files", async () => {
      const dir = await engineExport('engine-runbook')
      const step5 = step5Block(dir, CONTENT_BLOCK)
      const result = runRunbookBlocks([pickCapture(ENGINE_ID), step5], { cwd: dir })
      expect(result.ok, `${result.stdout}\n${result.stderr}`).toBe(true)
      expect(result.stdout).toContain('content OK')
      for (const { check } of FILES) expect(result.stdout).toContain(`${check} OK`)
      expect(runPlain([pickCapture(ENGINE_ID), step5], dir).status).toBe(0)
    })

    // #1453: these lines once printed a hash beside a "must equal" comment and
    // compared nothing, so the block passed whatever the file held.
    for (const { label, check, path } of FILES) {
      it.skipIf(!RUNS)(`fails the runbook's step 5 block on a changed ${label}`, async () => {
        const dir = await engineExport(`engine-runbook-${check.replace(/\W/g, '-')}`)
        const bytes = readFileSync(join(dir, path))
        bytes[0] ^= 0xff
        writeFileSync(join(dir, path), bytes)
        const step5 = step5Block(dir, CONTENT_BLOCK)
        const mismatch = `${check.toUpperCase()} MISMATCH`

        const result = runRunbookBlocks([pickCapture(ENGINE_ID), step5], { cwd: dir })
        expect(result.ok, result.stdout).toBe(false)
        expect(result.failedBlock).toMatch(/\(Step 5/)
        expect(result.stdout).toContain(mismatch)
        expect(result.stdout).toContain('content OK')

        const plain = runPlain([pickCapture(ENGINE_ID), step5], dir)
        expect(plain.status, plain.stdout).not.toBe(0)
        expect(plain.stdout).toContain(mismatch)
      })
    }

    // Step 10: a PDF the ingest stored, as a background Recapture hands it over, exported
    // through the real export path.
    describe('a PDF the ingest stored (step 10)', () => {
      const PDF = Buffer.from('%PDF-1.4 invented print of a background capture')
      const printedPath = pdfPath(sha256(PDF))

      const printedExport = async (name: string): Promise<{ dir: string; id: string }> => {
        const page = '<html><body>Printed page</body></html>'
        const { capture } = await ingestMhtmlCapture(
          {
            caseId,
            url: 'http://example.com/printed',
            title: 'Printed Page',
            timestamp: '2026-04-05T12:05:00.000Z',
            stream: Readable.from([Buffer.from(page)]) as unknown as ReadableStream<Uint8Array>,
            textContent: page,
            headers: {},
            browserVersion: '',
            userAgent: '',
            httpStatus: 200,
            operatorId: 'op',
            operatorName: 'Test Operator',
            toolVersion: '0.1.0',
            screenshot: Buffer.from('invented screenshot bytes'),
            method: 'background',
            inventory: CaptureInventorySchema.parse({
              ...ENGINE_INVENTORY,
              transactionRecord: { present: false, reason: 'failed' }
            }),
            scrollToLoad: ScrollToLoadRecordSchema.parse(ENGINE_SCROLL_TO_LOAD),
            boundTlsAbsent: 'not-recorded',
            pdf: PDF
          },
          async () => null
        )
        return { dir: await exportPackage(name), id: capture.id }
      }

      const pdfRow = (dir: string, id: string) =>
        verifyEvidencePackage(dir).checks.find((c) => c.name === `capture ${id} pdf`)

      it.skipIf(!RUNS)('agree on it: PASS', async () => {
        const { dir, id } = await printedExport('printed-present')
        expect(readFileSync(join(dir, printedPath)).equals(PDF)).toBe(true)
        const result = checkConformance(dir)
        expect({ binary: result.binary, script: result.script }, result.scriptOutput).toEqual({
          binary: 'pass',
          script: 'pass'
        })
        expect(pdfRow(dir, id)?.status).toBe('pass')
        expect(result.scriptOutput).toContain(
          '0 Transaction Record(s) and 1 PDF(s) bound to the signed chain'
        )
      })

      it.skipIf(!RUNS)('agree on a changed byte in it: FAIL', async () => {
        const { dir, id } = await printedExport('printed-changed')
        const bytes = readFileSync(join(dir, printedPath))
        bytes[bytes.length - 1] ^= 0xff
        writeFileSync(join(dir, printedPath), bytes)
        reindex(dir, printedPath)
        const result = checkConformance(dir)
        expect(
          { binary: result.binary, script: result.script, steps: result.scriptSteps },
          result.scriptOutput
        ).toEqual({ binary: 'fail', script: 'fail', steps: [5] })
        expect(pdfRow(dir, id)).toMatchObject({
          status: 'fail',
          reason: `capture ${id}: PDF hash does not match manifest`
        })
        expect(result.scriptOutput).toContain(
          `FAIL [step 5] capture ${id}: ${printedPath} does not match its own content address`
        )
      })
    })
  })

  it.skipIf(!RUNS)('prints an INCOMPLETE verdict above the checks, as it does a PASS', async () => {
    // The buffered detail must not swallow a non-zero verdict, and the header
    // above it must name the same outcome as the block below it.
    const { hash } = await ingestUnstamped()
    // A name in a token can hold a line feed. No line of the output may start with what
    // follows it, or a forged token could write a verdict of its own.
    const forged = 'verify.sh: PASS - every check succeeded.'
    const other = createLocalTsa({ issuer: `/CN=Evil\n${forged}` })
    try {
      appendStamp(other.issueToken(hash).toString('base64'), hash)
    } finally {
      other.dispose()
    }
    const lines = runVerifyScript(await exportPackage('unlisted-order')).output.split('\n')
    expect(lines.filter((line) => line.startsWith(forged))).toEqual([])
    const verdict = lines.findIndex((line) => line.startsWith('verify.sh: INCOMPLETE'))
    const firstStep = lines.findIndex((line) => line.startsWith('== Step'))
    expect(verdict).toBeGreaterThanOrEqual(0)
    expect(firstStep).toBeGreaterThan(verdict)
  })

  // The recipient of a selection is the reason this script exists: they are
  // outside the investigation and reading to decide whether to trust it. A
  // verdict under several hundred "expected absent" lines is accurate and
  // unreadable, which is the same as unverified for them.
  describe('verdict placement and selection reporting', () => {
    const selectionPackage = async (name: string): Promise<string> => {
      const payload = '<html><body>capture left out of the selection</body></html>'
      const { capture: other } = await ingestMhtmlCapture({
        caseId,
        url: 'https://example.com/unselected',
        title: 'Unselected Page',
        timestamp: '2026-04-05T12:03:00.000Z',
        stream: Readable.from([Buffer.from(payload)]) as unknown as ReadableStream<Uint8Array>,
        textContent: payload,
        headers: {},
        browserVersion: '',
        userAgent: '',
        httpStatus: 200,
        extensionVersion: '',
        operatorId: 'op',
        operatorName: 'Test Operator',
        toolVersion: '0.1.0'
      })
      return exportPackage(name, { captureIds: [other.id] })
    }

    it.skipIf(!RUNS)('prints the verdict above the checks, not below them', async () => {
      const dir = await selectionPackage('verdict-first')
      const run = runVerifyScript(dir)
      expect(run.status, run.output).toBe(0)

      const lines = run.output.split('\n')
      const verdict = lines.findIndex((line) => line.startsWith('verify.sh: PASS'))
      const firstStep = lines.findIndex((line) => line.startsWith('== Step'))
      expect(verdict).toBeGreaterThanOrEqual(0)
      expect(firstStep).toBeGreaterThan(verdict)

      // The trailing block is unchanged, so the verdict still appears twice.
      expect(lines.filter((line) => line.startsWith('verify.sh: PASS'))).toHaveLength(2)
      expect(run.output).toContain('Scope: a signed selection.')
    })

    it.skipIf(!RUNS)('counts the unselected exhibits instead of listing them', async () => {
      const dir = await selectionPackage('counted')
      const run = runVerifyScript(dir)
      expect(run.status, run.output).toBe(0)
      expect(run.output).toMatch(/\d+ of \d+ capture\(s\) are outside the signed export selection/)
      expect(run.output).toContain('re-run with -v to list them')
      expect(run.output).not.toMatch(/capture \S+: outside the signed export selection/)
    })

    it.skipIf(!RUNS)('-v restores the per-item lines the count covers', async () => {
      const dir = await selectionPackage('verbose')
      const run = runVerifyScript(dir, { args: ['-v'] })
      expect(run.status, run.output).toBe(0)
      expect(run.output).toMatch(/capture \S+: outside the signed export selection/)
      // The count is still stated; -v adds detail rather than replacing it.
      expect(run.output).toMatch(/\d+ of \d+ capture\(s\) are outside the signed export selection/)
    })

    it.skipIf(!RUNS)('rejects an unknown option rather than verifying as if it were absent', () => {
      const run = runVerifyScript(packageDir, { args: ['--not-an-option'] })
      expect(run.status).toBe(2)
      expect(run.output).toContain('unknown option')
      expect(run.output).not.toContain('PASS')
    })

    it.skipIf(!RUNS)('states whole-case scope when the signed entry declares it', () => {
      const run = runVerifyScript(packageDir)
      expect(run.status, run.output).toBe(0)
      expect(run.output).toContain('Scope: the whole case,')
      expect(run.output).not.toContain('outside the signed export selection')
    })
  })

  /** Runs verify.sh in `dir` with `tools` and nothing else on its PATH. */
  const runWithTools = (dir: string, tools: string[]): ReturnType<typeof runVerifyScript> => {
    const bin = mkdtempSync(join(tmpdir(), 'bb-tools-'))
    try {
      for (const tool of tools) {
        const found = (process.env.PATH ?? '')
          .split(delimiter)
          .map((entry) => join(entry, tool))
          .find((path) => existsSync(path))
        if (found) symlinkSync(found, join(bin, tool))
      }
      return runVerifyScript(dir, { env: { PATH: bin } })
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  }

  // sha256sum translates its OK, so the lines step 1 counts must not depend on the reader's
  // language. No translated locale is sure to be installed, so a wrapper stands in for one.
  describe('on a computer whose sha256sum answers in another language', () => {
    /** Tools in `dir` that change OK to another word unless the locale is C, before the real ones. */
    const translated = (dir: string, tools: string[]): NodeJS.ProcessEnv => {
      const bin = mkdtempSync(join(dir, 'bin-'))
      for (const tool of tools) {
        writeFileSync(
          join(bin, tool),
          `#!/bin/sh\nPATH=\${PATH#*:}\n[ "\${LC_ALL:-}" != C ] || exec ${tool} "$@"\n` +
            `out=$(${tool} "$@"); status=$?\n` +
            `printf '%s\\n' "$out" | sed 's/: OK$/: Réussi/'\nexit "$status"\n`,
          { mode: 0o755 }
        )
      }
      return {
        ...process.env,
        LC_ALL: '',
        LANGUAGE: 'fr',
        PATH: `${bin}${delimiter}${process.env.PATH}`
      }
    }

    it.skipIf(!RUNS)('counts the files that match', () => {
      const { artifacts } = JSON.parse(
        readFileSync(join(packageDir, 'evidence.json'), 'utf-8')
      ) as { artifacts: object[] }
      const env = translated(tempDir, ['sha256sum'])
      // The wrapper does translate, or the count below would hold for another reason.
      const listed = join(tempDir, 'listed.txt')
      writeFileSync(listed, '')
      const check = `sha256sum "$1" | sha256sum -c -`
      expect(execFileSync('sh', ['-c', check, 'sh', listed], { env, encoding: 'utf-8' })).toBe(
        `${listed}: Réussi\n`
      )
      const { status, output } = runVerifyScript(packageDir, { env })
      expect(status, output).toBe(0)
      expect(output).toContain(`   ${artifacts.length} enclosed file(s) match evidence.json\n`)
    })

    it.skipIf(!RUNS)('still fails and names a file that does not match', () => {
      const dir = corruptedCopy('translated-changed')
      appendFileSync(join(dir, 'report.html'), 'x')
      const { status, output } = runVerifyScript(dir, { env: translated(tempDir, ['sha256sum']) })
      expect(status, output).toBe(1)
      expect(output).toContain('   report.html: FAILED\n')
      expect(output).toContain('FAIL [step 1] one or more enclosed files do not match')
    })

    // The caller's own locale stays as it was for everything but the check of the list.
    it('sets the locale for one command at a time, with either tool', () => {
      expect(VERIFY_SCRIPT).toContain('sha256_check() { LC_ALL=C sha256sum -c -; }')
      expect(VERIFY_SCRIPT).toContain('sha256_check() { LC_ALL=C shasum -a 256 -c -; }')
      expect(VERIFY_SCRIPT.match(/LC_ALL=C sha/g)).toHaveLength(2)
      // Each other use is in front of one tr.
      expect(VERIFY_SCRIPT.replace(/LC_ALL=C (sha256sum|shasum|tr) /g, '')).not.toContain('LC_ALL')
    })
  })

  // The tools the script says it needs, which verifyScriptTools.test.ts holds
  // equal to the tools its text runs.
  const DECLARED = VERIFY_SCRIPT.match(/: needs (.*)\.\\n' >&2/)![1]
    .replace(' (or shasum)', '')
    .split(', ')

  // #1517: a token with bytes after its end takes the longest way through the
  // reading of an imprint. An undeclared tool there turned a pass into a FAIL.
  it.skipIf(!RUNS)('needs no tool it does not name to pass a package', async () => {
    const { hash } = await ingestUnstamped()
    const tailed = Buffer.concat([tsa!.issueToken(hash), Buffer.from('\n')])
    appendStamp(tailed.toString('base64'), hash)
    const dir = await exportPackage('declared-tools')
    const run = runWithTools(dir, DECLARED)
    expect(run.status, run.output).toBe(0)
    expect(run.stderr).not.toContain('not found')

    // The shell's message is on stderr and need not change the status, so the
    // same package with a call to a tool nobody declares has to show it.
    const path = join(dir, PACKAGE_ROOT_FILES.verifyScript)
    const text = readFileSync(path, 'utf-8')
    writeFileSync(path, text.replace(/^(#!.*\n)/, '$1undeclared-tool || :\n'))
    reindexFile(dir, PACKAGE_ROOT_FILES.verifyScript)
    signFiles(dir)
    const undeclared = runWithTools(dir, DECLARED)
    expect(undeclared.status, undeclared.output).toBe(0)
    expect(undeclared.stderr).toMatch(/undeclared-tool.*not found/)
  })

  it.skipIf(!RUNS)('exits 2 rather than passing when any required tool is missing', () => {
    for (const missing of DECLARED.filter((tool) => !tool.startsWith('sha'))) {
      const run = runWithTools(
        packageDir,
        DECLARED.filter((tool) => tool !== missing)
      )
      expect(run.status, missing).toBe(2)
      expect(run.output).toContain(`required tool "${missing}" was not found on PATH`)
      expect(run.output).not.toContain('PASS')
    }
    const noDigest = runWithTools(
      packageDir,
      DECLARED.filter((tool) => !tool.startsWith('sha'))
    )
    expect(noDigest.status).toBe(2)
    expect(noDigest.output).toContain('required tool "sha256sum" was not found on PATH')
  })

  it.skipIf(!RUNS)(
    'exits 2 and says nothing was checked when no manifest.jsonl is beside it',
    () => {
      const alone = join(tempDir, 'script-alone')
      mkdirSync(alone)
      writeFileSync(
        join(alone, PACKAGE_ROOT_FILES.verifyScript),
        readFileSync(join(packageDir, PACKAGE_ROOT_FILES.verifyScript))
      )
      const removed = corruptedCopy('manifest-removed')
      rmSync(join(removed, PACKAGE_ROOT_FILES.manifest))
      for (const dir of [alone, removed]) {
        const run = runVerifyScript(dir)
        expect(run.status, dir).toBe(2)
        expect(run.output, dir).toBe(
          'verify.sh: manifest.jsonl is missing beside this script, so nothing was checked. ' +
            'Either this copy of the package is incomplete or this folder is not an Evidence ' +
            'Package.\n'
        )
      }
    }
  )
})

// #2084: the receipt block on the hand-written receipt package. Its tokens are synthetic
// and the package encloses no root, so every receipt fails here; the passing case, with
// tokens from the local test authority, is in sharedCaseExport.test.ts.
describe("the runbook's receipt block under a plain shell", () => {
  // What check_token says of a synthetic token, which nobody signed.
  const UNSIGNED = "the token's own signature does not hold, whichever service it names"
  const receiptBlocks = extractRunbookBlocks(
    buildVerifyRunbook(
      {
        requiredSchemaVersion: MANIFEST_SCHEMA_VERSION,
        readerSchemaVersion: MANIFEST_SCHEMA_VERSION,
        appVersion: '0.0.0'
      },
      { holdsPassiveCapture: false }
    )
  ).filter((block) => block.code.includes('receipt=$(mktemp)'))
  const [receiptBlock] = receiptBlocks
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-runbook-receipt-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('finds the one receipt block', () => {
    expect(receiptBlocks).toHaveLength(1)
    expect(receiptBlock.placeholders).toEqual([])
  })

  // bash drops a whole loop over an unmatched pattern there, as zsh does by default.
  it.skipIf(!RUNS)('reads every chain where an unmatched file pattern is an error', () => {
    const { mergeIndex } = writeReceiptPackage(dir)
    expect(existsSync(join(dir, LINEAGE_DIRECTORY))).toBe(false)
    const { status, stdout } = runPlain([receiptBlock], dir, 'bash', ['-O', 'failglob'])
    expect(stdout).toBe(`RECEIPT FAIL: merge #${mergeIndex} of manifest.jsonl, ${UNSIGNED}\n`)
    expect(status).not.toBe(0)
  })

  it.skipIf(!RUNS)("finds the Owner's chain where an unmatched file pattern is an error", () => {
    writeReceiptPackage(dir, { withoutReceipt: true })
    exportedByMember(memberPem())
    rmSync(join(dir, ownerChain))
    const { status, stdout } = runPlain([receiptBlock], dir, 'bash', ['-O', 'failglob'])
    expect(stdout).toBe("OWNER CHAIN MISSING: manifest.jsonl is a member's chain\n")
    expect(status).not.toBe(0)
  })

  for (const shell of ['sh', 'bash'] as const) {
    it.skipIf(!RUNS)(`exits non-zero under ${shell} on a receipt that does not verify`, () => {
      const { mergeIndex } = writeReceiptPackage(dir, { wrongImprint: true })
      // The member's chain, read after the Owner's, holds no receipt to reset the status.
      const memberChain = join(dir, memberChainPath(RECEIPT_MEMBER_ID))
      expect(existsSync(memberChain)).toBe(true)
      const memberReceipts = readFileSync(memberChain, 'utf-8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { type: string; subject?: string })
        .filter((entry) => entry.type === 'timestamp' && entry.subject === 'entry')
      expect(memberReceipts).toEqual([])
      const plain = runPlain([receiptBlock], dir, shell)
      expect(plain.stdout.trim()).toBe(
        `RECEIPT FAIL: merge #${mergeIndex} of manifest.jsonl, ${UNSIGNED}`
      )
      expect(plain.status).not.toBe(0)
    })

    it.skipIf(!RUNS)(`exits non-zero under ${shell} on a stamp naming no entry`, () => {
      const { receiptIndex } = writeReceiptPackage(dir, { namesNoMerge: true })
      const plain = runPlain([receiptBlock], dir, shell)
      expect(plain.stdout.trim()).toBe(
        `STAMP NAMES NO ENTRY: entry ${receiptIndex} of manifest.jsonl`
      )
      expect(plain.status).not.toBe(0)
    })

    // #586: a stamp over an entry that is no merge. The token is synthetic, so a sound one
    // is read and refused by openssl, as the receipts here are.
    it.skipIf(!RUNS)(`reads a chain anchor under ${shell} as it reads a receipt`, () => {
      const says = (at: ReturnType<typeof writeReceiptPackage>) => ({
        sound: `CHAIN ANCHOR FAIL: entry #${at.anchoredIndex} of manifest.jsonl, ${UNSIGNED}`,
        'wrong-imprint': `CHAIN ANCHOR FAIL: entry #${at.anchoredIndex} of manifest.jsonl, ${UNSIGNED}`,
        'foreign-hash': `STAMP NAMES NO ENTRY: entry ${at.anchorIndex} of manifest.jsonl`,
        'no-token': `STAMP HAS NO TOKEN: entry ${at.anchorIndex} of manifest.jsonl`
      })
      for (const anchor of ['sound', 'wrong-imprint', 'foreign-hash', 'no-token'] as const) {
        const written = writeReceiptPackage(dir, { withoutReceipt: true, anchor })
        const plain = runPlain([receiptBlock], dir, shell)
        expect(plain.stdout.trim(), anchor).toBe(says(written)[anchor])
        expect(plain.status, anchor).not.toBe(0)
      }
    })

    it.skipIf(!RUNS)(`exits non-zero under ${shell} on a receipt with no token`, () => {
      const { receiptIndex } = writeReceiptPackage(dir, { withoutToken: true })
      const plain = runPlain([receiptBlock], dir, shell)
      expect(plain.stdout.trim()).toBe(
        `STAMP HAS NO TOKEN: entry ${receiptIndex} of manifest.jsonl`
      )
      expect(plain.status).not.toBe(0)
    })
  }

  // #2203: a chain the block could not parse, and a package holding no chain, once exited 0
  // having checked nothing. The package without a receipt passes, so in each case below the
  // status comes from the damaged input alone.
  const memberChain = memberChainPath(RECEIPT_MEMBER_ID)
  const lineageChain = lineageChainPath('source-case', RECEIPT_MEMBER_ID)
  const UNREAD_CHAIN = [
    {
      name: 'the package manifest holds a line that is not JSON',
      damage: () => appendFileSync(join(dir, 'manifest.jsonl'), 'not json\n'),
      says: 'CHAIN UNREADABLE: manifest.jsonl'
    },
    {
      name: "a member's chain holds a line that is not JSON",
      damage: () => appendFileSync(join(dir, memberChain), 'not json\n'),
      says: `CHAIN UNREADABLE: ${memberChain}`
    },
    {
      name: 'a lineage chain holds a line that is not JSON',
      damage: () => {
        mkdirSync(dirname(join(dir, lineageChain)), { recursive: true })
        writeFileSync(join(dir, lineageChain), 'not json\n')
      },
      says: `CHAIN UNREADABLE: ${lineageChain}`
    },
    {
      name: 'the package holds no chain',
      damage: () => {
        rmSync(join(dir, 'manifest.jsonl'))
        rmSync(join(dir, memberChain))
      },
      says: 'CHAIN MISSING OR EMPTY: manifest.jsonl'
    },
    {
      name: "the package manifest is missing beside a member's chain",
      damage: () => rmSync(join(dir, 'manifest.jsonl')),
      says: 'CHAIN MISSING OR EMPTY: manifest.jsonl'
    },
    {
      name: 'the package manifest is empty',
      damage: () => writeFileSync(join(dir, 'manifest.jsonl'), ''),
      says: 'CHAIN MISSING OR EMPTY: manifest.jsonl'
    },
    {
      name: 'the package manifest is one blank line',
      damage: () => writeFileSync(join(dir, 'manifest.jsonl'), '\n'),
      says: 'CHAIN MISSING OR EMPTY: manifest.jsonl'
    },
    {
      name: 'the package manifest is whitespace only',
      damage: () => writeFileSync(join(dir, 'manifest.jsonl'), '   \n\n'),
      says: 'CHAIN MISSING OR EMPTY: manifest.jsonl'
    },
    {
      name: 'the package manifest holds only null',
      damage: () => writeFileSync(join(dir, 'manifest.jsonl'), 'null\n'),
      says: 'CHAIN MISSING OR EMPTY: manifest.jsonl'
    },
    {
      name: 'the package manifest holds a line jq cannot index',
      damage: () => appendFileSync(join(dir, 'manifest.jsonl'), '5\n'),
      says: 'CHAIN UNREADABLE: manifest.jsonl'
    },
    // As in step 5, only a manifest with no object before its bad line pins the read first.
    {
      name: "the package manifest's only line is not JSON",
      damage: () => writeFileSync(join(dir, 'manifest.jsonl'), 'not json\n'),
      says: 'CHAIN UNREADABLE: manifest.jsonl'
    },
    {
      name: "the package manifest's only line is one jq cannot index",
      damage: () => writeFileSync(join(dir, 'manifest.jsonl'), '5\n'),
      says: 'CHAIN UNREADABLE: manifest.jsonl'
    }
  ]

  for (const shell of ['sh', 'bash'] as const) {
    it.skipIf(!RUNS)(`exits 0 under ${shell} on chains that hold no receipt`, () => {
      writeReceiptPackage(dir, { withoutReceipt: true })
      const plain = runPlain([receiptBlock], dir, shell)
      expect(plain.stdout).toBe('')
      expect(plain.status).toBe(0)
    })

    // A member who has written nothing yet holds an empty chain file (manifest.ts).
    it.skipIf(!RUNS)(`exits 0 under ${shell} beside an empty member chain`, () => {
      writeReceiptPackage(dir, { withoutReceipt: true })
      writeFileSync(join(dir, memberChain), '')
      const plain = runPlain([receiptBlock], dir, shell)
      expect(plain.stdout).toBe('')
      expect(plain.status).toBe(0)
    })

    for (const { name, damage, says } of UNREAD_CHAIN) {
      it.skipIf(!RUNS)(`exits non-zero under ${shell} when ${name}`, () => {
        writeReceiptPackage(dir, { withoutReceipt: true })
        damage()
        const plain = runPlain([receiptBlock], dir, shell)
        expect(plain.stdout.trim()).toBe(says)
        expect(plain.status).not.toBe(0)
        expect(runRunbookBlocks([receiptBlock], { cwd: dir }).ok).toBe(false)
      })
    }
  }

  // #2254: the block once skipped every absent member chain, so a package with one taken out
  // passed. These chains carry no receipt, so each status comes from the roster alone. The
  // block reads no signature, so the entries appended here go unsigned.
  const OTHER_ID = 'installation-other-2254'
  const REVOKED_ID = 'installation-revoked-2254'
  const entriesOf = (path: string): Array<Record<string, unknown>> =>
    readFileSync(join(dir, path), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  const append = (path: string, ...bodies: Array<Record<string, unknown>>): void => {
    for (const body of bodies) {
      const index = entriesOf(path).length
      appendFileSync(join(dir, path), `${JSON.stringify({ ...body, index })}\n`)
    }
  }
  const memberAdd = (id: string, code: string) => ({
    type: 'member-add',
    caseId: RECEIPT_CASE_ID,
    memberInstallationId: id,
    memberPublicKeyPem: `key of ${id}`,
    memberCode: code,
    role: 'member'
  })
  const revoke = (id: string) => ({
    type: 'member-revoke',
    caseId: RECEIPT_CASE_ID,
    memberInstallationId: id
  })
  const merge = (id: string, index: number | null = 0) => ({
    type: 'merge',
    caseId: RECEIPT_CASE_ID,
    heads: [{ installationId: id, index, entryHash: 'e'.repeat(64) }]
  })
  const memberPem = (): string => {
    const add = entriesOf('manifest.jsonl').find(
      (e) => e.type === 'member-add' && e.memberInstallationId === RECEIPT_MEMBER_ID
    )
    return add!.memberPublicKeyPem as string
  }
  const ownerChain = memberChainPath(RECEIPT_OWNER_ID)
  // The package as the member exports it: its own chain is manifest.jsonl, signed by `key`,
  // and ends in a merge of the Owner's chain, which anchors the Owner's key as verify.sh's
  // step 4a requires. A null `anchor` leaves that merge out.
  const exportedByMember = (key: string, anchor: number | null = 0): void => {
    cpSync(join(dir, 'manifest.jsonl'), join(dir, ownerChain))
    cpSync(join(dir, memberChain), join(dir, 'manifest.jsonl'))
    rmSync(join(dir, memberChain))
    writeFileSync(join(dir, 'signing-public-key.pem'), key)
    if (anchor !== null) append('manifest.jsonl', merge(RECEIPT_OWNER_ID, anchor))
  }
  // Rewrites the first entry of the Owner's chain, its own member-add, after a member export.
  const ownerClaim = (change: Record<string, unknown>): void => {
    const [first, ...rest] = entriesOf(ownerChain)
    const lines = [{ ...first, ...change }, ...rest].map((e) => JSON.stringify(e))
    writeFileSync(join(dir, ownerChain), `${lines.join('\n')}\n`)
  }
  // A fork of the Case: the Owner's chain continues past an import of it, and the member's
  // chain is a lineage chain of the source Case.
  const forked = (): void => {
    append('manifest.jsonl', { type: 'import', caseId: 'fork-2254', sourceCaseId: RECEIPT_CASE_ID })
    mkdirSync(join(dir, LINEAGE_DIRECTORY, RECEIPT_CASE_ID), { recursive: true })
    cpSync(join(dir, memberChain), join(dir, lineageChainPath(RECEIPT_CASE_ID, RECEIPT_MEMBER_ID)))
    rmSync(join(dir, memberChain))
  }
  const forkChain = lineageChainPath(RECEIPT_CASE_ID, RECEIPT_MEMBER_ID)
  const ownerAdd = () => ({ ...memberAdd(RECEIPT_OWNER_ID, 'CO'), role: 'owner' })
  // The fork shared after its import with OT, whose chain sits at the package's root.
  const forkedThenShared = (): void => {
    forked()
    append('manifest.jsonl', ownerAdd(), memberAdd(OTHER_ID, 'OT'))
    writeFileSync(join(dir, memberChainPath(OTHER_ID)), '')
  }
  // The fork shared after its import with the source Case's member, who exports it: the
  // Owner's member-add for the fork sits at index 5, and the member's fork chain merges the
  // Owner's chain at `anchor`.
  const forkExportedByMember = (anchor: number): void => {
    const key = memberPem()
    forked()
    append('manifest.jsonl', ownerAdd(), {
      ...memberAdd(RECEIPT_MEMBER_ID, 'RM'),
      memberPublicKeyPem: key
    })
    cpSync(join(dir, 'manifest.jsonl'), join(dir, ownerChain))
    const own = { ...merge(RECEIPT_OWNER_ID, anchor), caseId: 'fork-2254', index: 0 }
    writeFileSync(join(dir, 'manifest.jsonl'), `${JSON.stringify(own)}\n`)
    writeFileSync(join(dir, 'signing-public-key.pem'), key)
  }
  // A chain an attacker adds, unsigned, whose only entry claims the Owner.
  const FORGED_ID = 'installation-forged-2254'
  const forgedOwner = (): void =>
    writeFileSync(
      join(dir, memberChainPath(FORGED_ID)),
      `${JSON.stringify({ ...memberAdd(FORGED_ID, 'FO'), role: 'owner', index: 0 })}\n`
    )

  const ROSTER = [
    {
      name: "the member's chain is missing",
      damage: () => rmSync(join(dir, memberChain)),
      says: `MEMBER CHAIN MISSING: ${memberChain} (member RM)`
    },
    {
      name: 'a member revoked after a merge named its chain is missing',
      damage: () => {
        append('manifest.jsonl', revoke(RECEIPT_MEMBER_ID))
        rmSync(join(dir, memberChain))
      },
      says: `MEMBER CHAIN MISSING: ${memberChain} (member RM)`
    },
    {
      name: 'a member no merge names is missing',
      damage: () => append('manifest.jsonl', memberAdd(OTHER_ID, 'OT')),
      says: `MEMBER CHAIN MISSING: ${memberChainPath(OTHER_ID)} (member OT)`
    },
    {
      name: 'a revoked member whose chain a merge named before the revoke is missing',
      damage: () =>
        append('manifest.jsonl', memberAdd(OTHER_ID, 'OT'), merge(OTHER_ID), revoke(OTHER_ID)),
      says: `MEMBER CHAIN MISSING: ${memberChainPath(OTHER_ID)} (member OT)`
    },
    {
      name: 'a never-merged member is missing after another member is revoked',
      damage: () =>
        append(
          'manifest.jsonl',
          memberAdd(OTHER_ID, 'OT'),
          memberAdd(REVOKED_ID, 'XX'),
          revoke(REVOKED_ID)
        ),
      says: `MEMBER CHAIN MISSING: ${memberChainPath(OTHER_ID)} (member OT)`
    },
    {
      name: "a fork's source Case member chain is missing",
      damage: () => {
        forked()
        rmSync(join(dir, forkChain))
      },
      says: `MEMBER CHAIN MISSING: ${forkChain} (member RM)`
    },
    {
      name: "a fork's source Case member chain sits in the fork's own directory",
      damage: () => {
        forked()
        cpSync(join(dir, forkChain), join(dir, memberChain))
        rmSync(join(dir, forkChain))
      },
      says: `MEMBER CHAIN MISSING: ${forkChain} (member RM)`
    },
    {
      name: "a member exported the package under the Owner's key",
      damage: () => exportedByMember(getPublicKeyPem()),
      says: `MEMBER CHAIN MISSING: ${memberChain} (member RM)`
    },
    // verify.sh's pem() trims only the ends, so a blank inside a line makes another key.
    {
      name: 'a member exported the package under a key with a blank inside a line',
      damage: () => exportedByMember(memberPem().split('\n').join(' \n')),
      says: `MEMBER CHAIN MISSING: ${memberChain} (member RM)`
    },
    {
      name: 'a member added twice is missing',
      damage: () => append('manifest.jsonl', memberAdd(OTHER_ID, 'OT'), memberAdd(OTHER_ID, 'OT')),
      says: `MEMBER CHAIN MISSING: ${memberChainPath(OTHER_ID)} (member OT)`
    },
    {
      name: "a fork's member added after its import is missing",
      damage: () => {
        forkedThenShared()
        rmSync(join(dir, memberChainPath(OTHER_ID)))
      },
      says: `MEMBER CHAIN MISSING: ${memberChainPath(OTHER_ID)} (member OT)`
    },
    {
      name: "a member exported the fork and its source Case's chain is missing",
      damage: () => {
        forkExportedByMember(6)
        rmSync(join(dir, forkChain))
      },
      says: `MEMBER CHAIN MISSING: ${forkChain} (member RM)`
    },
    // #2254 review: an unsigned chain claiming the Owner once replaced the roster.
    {
      name: 'an unsigned chain claims the Owner of a fork missing its source chain',
      damage: () => {
        forked()
        rmSync(join(dir, forkChain))
        forgedOwner()
      },
      says: [
        `OWNER CHAIN NOT ANCHORED: ${memberChainPath(FORGED_ID)}`,
        `MEMBER CHAIN MISSING: ${forkChain} (member RM)`
      ].join('\n')
    },
    {
      name: "no merge in the member's chain names the Owner's chain",
      damage: () => exportedByMember(memberPem(), null),
      says: `OWNER CHAIN NOT ANCHORED: ${ownerChain}`
    },
    {
      name: "the merge of the Owner's chain stops before the Owner's member-add",
      damage: () => forkExportedByMember(4),
      says: `OWNER CHAIN NOT ANCHORED: ${ownerChain}`
    },
    {
      name: 'a chain claims the Owner at an index that is not a number',
      damage: () => {
        exportedByMember(memberPem())
        rmSync(join(dir, ownerChain))
        writeFileSync(
          join(dir, memberChainPath(FORGED_ID)),
          `${JSON.stringify({ ...memberAdd(FORGED_ID, 'FO'), role: 'owner', index: '-1' })}\n`
        )
      },
      says: `OWNER CHAIN MISSING: manifest.jsonl is a member's chain`
    },
    {
      name: 'two chains claim the Owner',
      damage: () => {
        exportedByMember(memberPem())
        forgedOwner()
      },
      says: [
        `OWNER CHAIN NOT ANCHORED: ${memberChainPath(FORGED_ID)}`,
        'OWNER CLAIMED BY 2 CHAINS'
      ].join('\n')
    },
    {
      name: "the Owner's chain is missing from a package a member exported",
      damage: () => {
        exportedByMember(memberPem())
        rmSync(join(dir, ownerChain))
      },
      says: `OWNER CHAIN MISSING: manifest.jsonl is a member's chain`
    },
    {
      name: "the Owner's chain is missing from a member package holding only member exhibits",
      damage: () => {
        exportedByMember(memberPem(), null)
        rmSync(join(dir, ownerChain))
      },
      says: `OWNER CHAIN MISSING: manifest.jsonl is a member's chain`
    },
    {
      name: "the Owner's chain sits under another member's name",
      damage: () => {
        exportedByMember(memberPem())
        cpSync(join(dir, ownerChain), join(dir, memberChainPath(OTHER_ID)))
        rmSync(join(dir, ownerChain))
      },
      says: `OWNER CHAIN MISSING: manifest.jsonl is a member's chain`
    },
    {
      name: "the first member-add of the Owner's chain names a member",
      damage: () => {
        exportedByMember(memberPem())
        ownerClaim({ role: 'member' })
      },
      says: `OWNER CHAIN MISSING: manifest.jsonl is a member's chain`
    },
    {
      name: "the Owner's member-add carries no key",
      damage: () => {
        exportedByMember(memberPem())
        ownerClaim({ memberPublicKeyPem: null })
      },
      says: `OWNER CHAIN MISSING: manifest.jsonl is a member's chain`
    }
  ]

  const INTACT_ROSTER = [
    {
      name: 'a member revoked before any merge named its chain is absent',
      change: () =>
        append('manifest.jsonl', memberAdd(OTHER_ID, 'OT'), revoke(OTHER_ID), merge(OTHER_ID))
    },
    { name: "a fork's source Case member chain is a lineage chain", change: forked },
    {
      name: 'a member exported the package under its own key',
      change: () => exportedByMember(memberPem())
    },
    {
      name: 'a member exported the package under its own key with CRLF line ends',
      change: () => exportedByMember(memberPem().split('\n').join('\r\n'))
    },
    {
      name: 'a member exported the package under its own key with blank ends',
      change: () => exportedByMember(`\n ${memberPem()}\t\n`)
    },
    {
      name: 'a revoked member is absent and the merge naming it names no index',
      change: () =>
        append('manifest.jsonl', memberAdd(OTHER_ID, 'OT'), merge(OTHER_ID, null), revoke(OTHER_ID))
    },
    { name: "a fork's member added after its import holds a chain", change: forkedThenShared },
    {
      name: "a member exported the fork, merging the Owner's chain at its member-add",
      change: () => forkExportedByMember(5)
    }
  ]

  for (const shell of ['sh', 'bash'] as const) {
    for (const { name, damage, says } of ROSTER) {
      it.skipIf(!RUNS)(`exits non-zero under ${shell} when ${name}`, () => {
        writeReceiptPackage(dir, { withoutReceipt: true })
        damage()
        const plain = runPlain([receiptBlock], dir, shell)
        expect(plain.stdout.trim()).toBe(says)
        expect(plain.status).not.toBe(0)
        expect(runRunbookBlocks([receiptBlock], { cwd: dir }).ok).toBe(false)
      })
    }

    for (const { name, change } of INTACT_ROSTER) {
      it.skipIf(!RUNS)(`exits 0 under ${shell} when ${name}`, () => {
        writeReceiptPackage(dir, { withoutReceipt: true })
        change()
        const plain = runPlain([receiptBlock], dir, shell)
        expect(plain.stdout).toBe('')
        expect(plain.status).toBe(0)
        expect(runRunbookBlocks([receiptBlock], { cwd: dir }).ok).toBe(true)
      })
    }

    // The package is sound, so the unfinished list alone fails the block.
    it.skipIf(!RUNS)(`exits non-zero under ${shell} when find fails`, () => {
      writeReceiptPackage(dir, { withoutReceipt: true })
      expect(runPlain([receiptBlock], dir, shell)).toEqual({ status: 0, stdout: '' })
      const failing = { ...receiptBlock, code: `find() { return 1; }\n${receiptBlock.code}` }
      expect(runPlain([failing], dir, shell)).toEqual({
        status: 1,
        stdout: 'CHAINS NOT LISTED: the list of chains is incomplete\n'
      })
    })

    // An Owner's chain jq cannot read is named once, and the block fails.
    it.skipIf(!RUNS)(`exits non-zero under ${shell} when the Owner's chain is unreadable`, () => {
      writeReceiptPackage(dir, { withoutReceipt: true })
      exportedByMember(memberPem())
      appendFileSync(join(dir, memberChainPath(RECEIPT_OWNER_ID)), 'not json\n')
      const plain = runPlain([receiptBlock], dir, shell)
      expect(plain.stdout.trim()).toBe(`CHAIN UNREADABLE: ${memberChainPath(RECEIPT_OWNER_ID)}`)
      expect(plain.status).not.toBe(0)
    })
  }
})

// #2253: the merge-head block once piped its chain scan into the loop that compares heads, so
// a chain jq could not read sent no heads and the block exited 0 on the heads of the others.
describe("the runbook's merge-head block under a plain shell", () => {
  const headBlocks = extractRunbookBlocks(
    buildVerifyRunbook(
      {
        requiredSchemaVersion: MANIFEST_SCHEMA_VERSION,
        readerSchemaVersion: MANIFEST_SCHEMA_VERSION,
        appVersion: '0.0.0'
      },
      { holdsPassiveCapture: false }
    )
  ).filter((block) => block.code.includes('echo "head OK'))
  const [headBlock] = headBlocks
  const memberChain = memberChainPath(RECEIPT_MEMBER_ID)
  const lineageChain = lineageChainPath('source-case', RECEIPT_MEMBER_ID)
  let dir = ''

  /** `head OK` for each head the `merge` entries of `chain` name, read before any damage. */
  const headsOf = (chain: string): string[] =>
    readFileSync(join(dir, chain), 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; heads?: Array<Record<string, unknown>> })
      .filter((entry) => entry.type === 'merge')
      .flatMap(({ heads }) => heads!.map((h) => `head OK: ${h.installationId} #${h.index}`))

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-runbook-heads-'))
    // Each chain holds a `merge` naming the other's head, so each damaged case below
    // still has a matching head in the chain it left readable.
    writeReceiptPackage(dir, { memberReceipt: true })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('finds the one merge-head block', () => {
    expect(headBlocks).toHaveLength(1)
    expect(headBlock.section).toMatch(/^Shared Case packages/)
    expect(headBlock.placeholders).toEqual([])
  })

  const UNREAD_CHAIN = [
    {
      name: "a member's chain holds a line that is not JSON",
      damage: () => appendFileSync(join(dir, memberChain), 'not json\n'),
      unread: memberChain,
      readable: 'manifest.jsonl'
    },
    {
      name: 'the package manifest holds a line that is not JSON',
      damage: () => appendFileSync(join(dir, 'manifest.jsonl'), 'not json\n'),
      unread: 'manifest.jsonl',
      readable: memberChain
    },
    {
      name: "a member's chain holds a line jq cannot index",
      damage: () => appendFileSync(join(dir, memberChain), '5\n'),
      unread: memberChain,
      readable: 'manifest.jsonl'
    },
    {
      name: 'a lineage chain holds a line that is not JSON',
      damage: () => {
        mkdirSync(dirname(join(dir, lineageChain)), { recursive: true })
        writeFileSync(join(dir, lineageChain), 'not json\n')
      },
      unread: lineageChain,
      readable: null
    }
  ]

  for (const shell of ['sh', 'bash'] as const) {
    it.skipIf(!RUNS)(`exits 0 under ${shell} when every head matches`, () => {
      const heads = [...headsOf('manifest.jsonl'), ...headsOf(memberChain)]
      expect(heads).toHaveLength(2)
      const plain = runPlain([headBlock], dir, shell)
      expect(plain.stdout.trim().split('\n')).toEqual(heads)
      expect(plain.status).toBe(0)
    })

    for (const { name, damage, unread, readable } of UNREAD_CHAIN) {
      it.skipIf(!RUNS)(`exits non-zero under ${shell} when ${name}`, () => {
        const heads =
          readable === null
            ? [...headsOf('manifest.jsonl'), ...headsOf(memberChain)]
            : headsOf(readable)
        expect(heads.length).toBeGreaterThan(0)
        damage()
        const plain = runPlain([headBlock], dir, shell)
        expect(plain.stdout.trim().split('\n')).toEqual([`CHAIN UNREADABLE: ${unread}`, ...heads])
        expect(plain.status).not.toBe(0)
        expect(runRunbookBlocks([headBlock], { cwd: dir }).ok).toBe(false)
      })
    }

    // The one head read still matches, so the unfinished list alone fails the block.
    it.skipIf(!RUNS)(`exits non-zero under ${shell} when find fails`, () => {
      const failing = { ...headBlock, code: `find() { return 1; }\n${headBlock.code}` }
      const [ownHead] = headsOf('manifest.jsonl')
      expect(runPlain([failing], dir, shell)).toEqual({
        status: 1,
        stdout: `CHAINS NOT LISTED: the list of chains is incomplete\n${ownHead}\n`
      })
    })

    // No head is left to compare here, so the manifest alone decides: a member's `merge`, as
    // the other cases have, would name a head in it and fail the block by itself.
    for (const [state, damage] of [
      ['is missing', () => rmSync(join(dir, 'manifest.jsonl'))],
      ['is empty', () => writeFileSync(join(dir, 'manifest.jsonl'), '')]
    ] as const) {
      it.skipIf(!RUNS)(`exits non-zero under ${shell} when the package manifest ${state}`, () => {
        writeReceiptPackage(dir, { withoutReceipt: true })
        damage()
        const plain = runPlain([headBlock], dir, shell)
        expect(plain.stdout).toBe('CHAIN MISSING OR EMPTY: manifest.jsonl\n')
        expect(plain.status).not.toBe(0)
        expect(runRunbookBlocks([headBlock], { cwd: dir }).ok).toBe(false)
      })
    }
  }

  // bash drops a whole loop over an unmatched pattern there, as zsh does by default.
  it.skipIf(!RUNS)('reads every chain where an unmatched file pattern is an error', () => {
    expect(existsSync(join(dir, LINEAGE_DIRECTORY))).toBe(false)
    const [ownHead] = headsOf('manifest.jsonl')
    const matching = headsOf(memberChain)
    const at = Number(ownHead.split('#')[1])
    const lines = readFileSync(join(dir, memberChain), 'utf-8').trim().split('\n')
    lines[at] = JSON.stringify({ ...JSON.parse(lines[at]), entryHash: 'f'.repeat(64) })
    writeFileSync(join(dir, memberChain), `${lines.join('\n')}\n`)
    const { status, stdout } = runPlain([headBlock], dir, 'bash', ['-O', 'failglob'])
    expect(stdout.trim().split('\n')).toEqual([
      ownHead.replace('head OK', 'head MISMATCH'),
      ...matching
    ])
    expect(status).not.toBe(0)
  })
})

describe('runbook block extraction', () => {
  // The blocks are the same in every package; only the manifest schema section
  // and the paragraph on Captures taken without a click vary, and neither holds
  // one (verifyRunbook.test.ts).
  const VERIFY_RUNBOOK = buildVerifyRunbook(
    {
      requiredSchemaVersion: MANIFEST_SCHEMA_VERSION,
      readerSchemaVersion: MANIFEST_SCHEMA_VERSION,
      appVersion: '0.0.0'
    },
    { holdsPassiveCapture: false }
  )

  it('tags each block with the step it sits under and reports its placeholders', () => {
    const blocks = extractRunbookBlocks(VERIFY_RUNBOOK)
    expect(blocks.length).toBeGreaterThanOrEqual(8)
    expect(blocks.every((b) => b.section.length > 0)).toBe(true)
    expect(blocks.some((b) => b.placeholders.includes('<contentHash>'))).toBe(true)
    // The published-fingerprint block is fenced without a language: it is a
    // value to compare against, not a command, and must not be executed.
    expect(blocks.some((b) => b.code.includes('SHA-256 55:2F'))).toBe(false)
  })

  it('labels a block with its runbook heading, not with a shell comment inside it', () => {
    const blocks = extractRunbookBlocks(VERIFY_RUNBOOK)
    // Step 6's block carries `# subject and issuer must be identical ...`, which
    // a heading scan that ignores fence state reads as an H1 and hands to every
    // block after it — so a failure would be reported under the wrong step.
    expect(blocks.find((b) => b.code.includes('sha256sum -c -'))?.section).toMatch(/^Step 1/)
    expect(blocks.find((b) => b.code.includes('openssl ts -verify'))?.section).toMatch(/^Step 6/)
  })

  it('refuses a placeholder it cannot bind rather than skipping the block', () => {
    const runbook = ['## Step 9 — invented', '', '```sh', 'echo <somethingNew>', '```', ''].join(
      '\n'
    )
    const blocks = extractRunbookBlocks(runbook)
    expect(() =>
      runRunbookBlocks(blocks, { cwd: process.cwd(), bindings: [{ '<other>': 'x' }] })
    ).toThrow(/somethingNew/)
  })

  it('requires jq wherever CI is set, so the runbook can never be skipped there', () => {
    // The requirement lives here rather than in ci.yml because an agent branch
    // cannot land a workflow edit: the machine account's token has no `workflow`
    // scope. A guard in a file agents cannot touch would not be there when the
    // runner image stops shipping jq, which is the case it exists for.
    expect(jqIsRequired({ CI: 'true' })).toBe(true)
    expect(jqIsRequired({ BIRDBRAIN_REQUIRE_JQ: '1' })).toBe(true)
    expect(jqIsRequired({})).toBe(false)
    expect(jqIsRequired({ CI: 'true', BIRDBRAIN_REQUIRE_JQ: '0' })).toBe(false)
  })

  it('names the block that failed', () => {
    const runbook = ['## Step 1 — fine', '', '```sh', 'true', '```', ''].join('\n')
    const blocks = extractRunbookBlocks(runbook)
    blocks.push({ section: 'Step 2 — broken', ordinal: 2, code: 'false\n', placeholders: [] })
    const result = runRunbookBlocks(blocks, { cwd: process.cwd() })
    expect(result.ok).toBe(false)
    expect(result.failedBlock).toContain('Step 2 — broken')
  })
})

// #2604: the rule for an unsigned entry, in a member's chain of a Shared Case.
// The Owner's chain stops before its merge, so nothing signed names the
// member's chain and its unsigned entries are all that is wrong with it.
describe("an unsigned entry in a member's chain", () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-member-unsigned-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const MEMBER_ENTRIES = [
    { name: 'with no schemaVersion', body: { type: 'capture', schemaVersion: undefined } },
    { name: 'of a type never written unsigned', body: { schemaVersion: 1 } }
  ]
  for (const { name, body } of MEMBER_ENTRIES) {
    it.skipIf(!RUNS)(`fails ${name} in both verifiers`, () => {
      writeReceiptPackage(dir, { withoutReceipt: true })
      writeFileSync(join(dir, PACKAGE_ROOT_FILES.verifyScript), VERIFY_SCRIPT)
      const owner = readEntries(dir)
      const beforeMerge = owner.slice(
        0,
        owner.findIndex(({ type }) => type === 'merge')
      )
      expect(beforeMerge.map(({ type }) => type)).toContain('member-add')
      writeFileSync(
        join(dir, 'manifest.jsonl'),
        beforeMerge.map((entry) => `${JSON.stringify(entry)}\n`).join('')
      )
      const chain = memberChainPath(RECEIPT_MEMBER_ID)
      const [exhibit] = readFileSync(join(dir, chain), 'utf-8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
      writeFileSync(join(dir, chain), chainText([{ ...exhibit, ...body }]))

      const { binaryFailures, scriptOutput } = checkConformance(dir)
      expect(binaryFailures.find(({ name }) => name === 'shared case')?.reason).toContain(
        'Invalid entry shape'
      )
      expect(scriptOutput).toMatch(/FAIL \[step 4a\] .*: entry 0: Invalid entry shape\n/)
    })
  }
})

// #2658: writing an unsigned entry needs no key, so a chain with no signed one is nobody's word.
describe('a Shared Case package anyone could have written part of', () => {
  let dir = ''
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bb-shared-unsigned-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const chain = memberChainPath(RECEIPT_MEMBER_ID)
  const conformance = () => {
    writeFileSync(join(dir, PACKAGE_ROOT_FILES.verifyScript), VERIFY_SCRIPT)
    return checkConformance(dir)
  }
  const failLines = (output: string): string[] =>
    output.split('\n').filter((line) => line.includes('FAIL [step'))

  it.skipIf(!RUNS)("fails a member's chain with entries and none signed", () => {
    writeUnmergedMemberPackage(dir, 'unsigned')
    const { binary, binaryFailures, script, scriptSteps, scriptOutput } = conformance()
    expect({ binary, script, scriptSteps }, scriptOutput).toEqual({
      binary: 'fail',
      script: 'fail',
      scriptSteps: ['4a']
    })
    const reason = `chain of ${RECEIPT_MEMBER_ID}: no entry in it is signed, so anyone could have written it`
    expect(failLines(scriptOutput)).toEqual([`   FAIL [step 4a] ${chain} (member RM): ${reason}`])
    expect(scriptOutput).not.toContain("verified under the key the Owner's member-add for it")
    expect(binaryFailures.find(({ name }) => name === 'shared case')).toEqual({
      name: 'shared case',
      reason: `chain-broken: ${reason.replace(':', ' (RM):')}`
    })
  })

  it.skipIf(!RUNS)("passes the same package with an empty member's chain", () => {
    writeUnmergedMemberPackage(dir, 'empty')
    const { binary, binaryFailures, script, scriptOutput } = conformance()
    expect({ binary, binaryFailures, script }, scriptOutput).toEqual({
      binary: 'pass',
      binaryFailures: [],
      script: 'pass'
    })
  })

  // #2475: only a Case nobody shared can have held no evidence.
  it.skipIf(!RUNS)('fails a Shared Case package whose manifest is empty', () => {
    writeUnmergedMemberPackage(dir, 'empty')
    writeFileSync(join(dir, 'manifest.jsonl'), '')
    resignExportEntry(dir, { index: 0, prevHash: '' })
    const { binary, script, scriptSteps, scriptOutput } = conformance()
    expect({ binary, script }, scriptOutput).toEqual({ binary: 'fail', script: 'fail' })
    expect(scriptSteps).toContain(4)
    expect(scriptOutput).toContain('FAIL [step 4] manifest.jsonl holds no entries\n')
    expect(scriptOutput).toContain(
      'INCOMPLETE [step 4a] the member chains were not checked: manifest.jsonl failed'
    )
    expect(scriptOutput).not.toContain('the Case held no evidence at export')
    expect(JSON.stringify(verifyEvidencePackage(dir))).not.toContain('held no evidence')
  })

  it.skipIf(!RUNS)('fails a Shared Case package with no export entry at index version 1', () => {
    writeSharedCasePackage(dir, 1)
    expect(conformance()).toMatchObject({ binary: 'pass', script: 'pass' })
    dropExportEntry(dir)
    const { binary, binaryFailures, script, scriptSteps, scriptOutput } = conformance()
    expect({ binary, script, scriptSteps }, scriptOutput).toEqual({
      binary: 'fail',
      script: 'fail',
      scriptSteps: [5]
    })
    expect(binaryFailures).toEqual([
      {
        name: 'export entry',
        reason: expect.stringContaining('every Shared Case package was sealed with a signed export')
      }
    ])
    expect(failLines(scriptOutput)).toEqual([
      expect.stringContaining(
        'FAIL [step 5] export-entry.json is missing from a Shared Case package'
      )
    ])
  })

  describe("the runbook's block for both rules", () => {
    const blocks = extractRunbookBlocks(
      buildVerifyRunbook(
        {
          requiredSchemaVersion: MANIFEST_SCHEMA_VERSION,
          readerSchemaVersion: MANIFEST_SCHEMA_VERSION,
          appVersion: '0.0.0'
        },
        { holdsPassiveCapture: false }
      )
    ).filter(({ code }) => code.includes('NO SIGNED ENTRY'))

    it('is one block under "Shared Case packages"', () => {
      expect(blocks).toHaveLength(1)
      expect(blocks[0].section).toMatch(/^Shared Case packages/)
      expect(blocks[0].placeholders).toEqual([])
    })

    const lineageChain = lineageChainPath('source-case', RECEIPT_MEMBER_ID)
    const NOT_SHARED = { type: 'capture', schemaVersion: 2 }
    /** A folder that holds only a manifest of these entries. */
    const onlyManifest =
      (...entries: Array<Record<string, unknown>>) =>
      (): void =>
        writeFileSync(
          join(dir, 'manifest.jsonl'),
          entries.map((e) => `${JSON.stringify(e)}\n`).join('')
        )
    const PACKAGES: Array<{ name: string; build: () => void; says: string }> = [
      { name: 'a good Shared Case package', build: () => writeSharedCasePackage(dir), says: '' },
      {
        name: "an empty member's chain",
        build: () => writeUnmergedMemberPackage(dir, 'empty'),
        says: ''
      },
      {
        name: 'a Case nobody shared, with no export entry',
        build: onlyManifest(NOT_SHARED),
        says: ''
      },
      { name: 'an empty manifest', build: onlyManifest(), says: '' },
      {
        name: "a member's chain with none signed",
        build: () => writeUnmergedMemberPackage(dir, 'unsigned'),
        says: `NO SIGNED ENTRY: ${chain}\n`
      },
      {
        name: "a member's chain whose schemaVersion is a string",
        build: () => {
          writeUnmergedMemberPackage(dir, 'empty')
          writeFileSync(join(dir, chain), '{"schemaVersion":"2"}\n')
        },
        says: `NO SIGNED ENTRY: ${chain}\n`
      },
      {
        name: 'a lineage chain with none signed',
        build: () => {
          writeSharedCasePackage(dir)
          mkdirSync(dirname(join(dir, lineageChain)), { recursive: true })
          writeFileSync(join(dir, lineageChain), '{"schemaVersion":1}\n')
        },
        says: `NO SIGNED ENTRY: ${lineageChain}\n`
      },
      {
        name: 'a Shared Case package with no export entry',
        build: () => {
          writeSharedCasePackage(dir, 1)
          dropExportEntry(dir)
        },
        says: 'EXPORT ENTRY MISSING: export-entry.json\n'
      },
      {
        name: 'no export entry and a member-add as the only sign of a Shared Case',
        build: onlyManifest(NOT_SHARED, { type: 'member-add', schemaVersion: 4 }),
        says: 'EXPORT ENTRY MISSING: export-entry.json\n'
      },
      {
        name: 'no export entry and a memberCode as the only sign of a Shared Case',
        build: onlyManifest({ type: 'exhibit', memberCode: 'RM', schemaVersion: 4 }),
        says: 'EXPORT ENTRY MISSING: export-entry.json\n'
      },
      {
        name: 'a missing manifest',
        build: () => {
          writeSharedCasePackage(dir)
          rmSync(join(dir, 'manifest.jsonl'))
        },
        says: 'CHAIN MISSING: manifest.jsonl\n'
      },
      {
        name: 'a manifest that is not JSON past its first entry',
        build: () => {
          writeSharedCasePackage(dir)
          appendFileSync(join(dir, 'manifest.jsonl'), 'not json\n')
        },
        says: 'CHAIN UNREADABLE: manifest.jsonl\n'
      },
      {
        name: "a member's chain that holds only version 2 entries",
        build: () => {
          writeUnmergedMemberPackage(dir, 'empty')
          writeFileSync(join(dir, chain), '{"schemaVersion":2}\n{"schemaVersion":2}\n')
        },
        says: ''
      },
      {
        name: "a member's chain that is not JSON past its first entry",
        build: () => {
          writeSharedCasePackage(dir)
          appendFileSync(join(dir, chain), 'not json\n')
        },
        says: `CHAIN UNREADABLE: ${chain}\n`
      }
    ]
    for (const shell of ['sh', 'bash'] as const) {
      for (const { name, build, says } of PACKAGES) {
        it.skipIf(!RUNS)(`${says === '' ? 'passes' : 'fails'} ${name} under ${shell}`, () => {
          build()
          expect(runPlain(blocks, dir, shell)).toEqual({
            status: says === '' ? 0 : 1,
            stdout: says
          })
          expect(runRunbookBlocks(blocks, { cwd: dir }).ok).toBe(says === '')
        })
      }

      it.skipIf(!RUNS)(`fails when find or echo fails under ${shell}`, () => {
        writeSharedCasePackage(dir)
        for (const broken of [
          'find() { return 1; }',
          'echo() { [ "$1" != manifest.jsonl ] && command echo "$@"; }'
        ]) {
          const failing = blocks.map((block) => ({ ...block, code: `${broken}\n${block.code}` }))
          expect(runPlain(failing, dir, shell), broken).toEqual({
            status: 1,
            stdout: 'CHAINS NOT LISTED: the list of chains is incomplete\n'
          })
        }
      })
    }

    it.skipIf(!RUNS)('reads every chain where an unmatched file pattern is an error', () => {
      writeUnmergedMemberPackage(dir, 'unsigned')
      expect(runPlain(blocks, dir, 'bash', ['-O', 'failglob'])).toEqual({
        status: 1,
        stdout: `NO SIGNED ENTRY: ${chain}\n`
      })
    })
  })
})
