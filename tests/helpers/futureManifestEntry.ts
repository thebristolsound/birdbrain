import { createHash, createSign, generateKeyPairSync } from 'crypto'
import { signEntryHash } from '@main/services/signingKey'
import { canonicalStringify } from '@shared/verify'
import { MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import { SCHEMA_2_CAPTURE_BODY } from './launchedBrowser'

// Appends to a manifest's JSONL text the entry a Birdbrain newer than this
// build would write (X25): a type this build has never heard of, stamped one
// schema version above the read ceiling, linked to the last line, hashed, and
// signed by the signing key currently initialised. That is every check the
// too-old verdict has to survive, so the chain verifies to the verifier-too-old
// outcome rather than to a broken one.
export function appendFutureEntry(jsonl: string, caseId: string): string {
  const lines = jsonl.split('\n').filter((line) => line.trim().length > 0)
  const last = JSON.parse(lines[lines.length - 1]) as { index: number; entryHash: string }
  const body = {
    type: 'annotation-burn',
    caseId,
    timestamp: '2026-09-27T12:00:00.000Z',
    operatorId: 'inst-newer',
    operatorName: 'Newer Build',
    toolVersion: '9.0.0',
    schemaVersion: MANIFEST_SCHEMA_VERSION + 1,
    index: last.index + 1,
    prevHash: last.entryHash
  }
  const entryHash = createHash('sha256').update(canonicalStringify(body)).digest('hex')
  const line = JSON.stringify({ ...body, entryHash, signature: signEntryHash(entryHash) })
  return [...lines, line].join('\n') + '\n'
}

const NEWER_WRITER = {
  operatorId: 'inst-newer',
  operatorName: 'Newer Build',
  toolVersion: '9.0.0'
}

// A chain with history imported from an installation that ran a newer Birdbrain
// (#1199, shape 1): that installation's readable entry and its unreadable one at
// index 1, both signed by its own key, then the `import` that carries the key,
// signed by the signing key currently initialised. `importFields` replaces
// fields of the import; without its key the chain is shape 2. `unsignedStart`
// makes the readable entry the unsigned schema-1 form v1.0.0-beta.1 wrote.
export function importedNewerChain(
  caseId: string,
  importFields: Record<string, unknown> = {},
  { unsignedStart = false } = {}
): string[] {
  const source = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  })
  const signBySource = (hash: string): string =>
    createSign('sha256').update(hash).sign(source.privateKey, 'base64')
  const steps: Array<[Record<string, unknown>, ((hash: string) => string) | null]> = [
    unsignedStart
      ? [{ ...SCHEMA_2_CAPTURE_BODY, schemaVersion: 1 }, null]
      : [SCHEMA_2_CAPTURE_BODY, signBySource],
    [
      {
        ...SCHEMA_2_CAPTURE_BODY,
        ...NEWER_WRITER,
        captureId: '0196f7a2-aaaa-bbbb-cccc-000000000009',
        schemaVersion: MANIFEST_SCHEMA_VERSION + 1
      },
      signBySource
    ],
    [
      {
        type: 'import',
        caseId,
        sourceCaseId: SCHEMA_2_CAPTURE_BODY.caseId,
        sourceInstallationId: 'inst-newer',
        sourcePublicKeyPem: source.publicKey,
        packageHash: 'a'.repeat(64),
        idMapSha256: 'b'.repeat(64),
        verificationResult: {
          overallValid: true,
          chainValid: true,
          artifactCount: 1,
          artifactFailureCount: 0,
          captureCount: 2,
          captureHashFailureCount: 0
        },
        timestamp: '2026-10-01T00:00:00.000Z',
        operatorId: 'inst-importer',
        operatorName: 'Importing Member',
        toolVersion: '0.9.0',
        schemaVersion: 2,
        ...importFields
      },
      signEntryHash
    ]
  ]
  let prevHash = ''
  return steps.map(([body, sign], index) => {
    const full = { ...body, index, prevHash }
    const entryHash = createHash('sha256').update(canonicalStringify(full)).digest('hex')
    prevHash = entryHash
    return JSON.stringify({ ...full, entryHash, ...(sign && { signature: sign(entryHash) }) })
  })
}

// The same chain closed by an `import` from a newer schema that names its key
// in a field this build does not know (#1199, shape 2).
export const importedChainWithUnknownKey = (
  caseId: string,
  options: { unsignedStart?: boolean } = {}
): string[] =>
  importedNewerChain(
    caseId,
    {
      sourcePublicKeyPem: undefined,
      sourceKey: 'a key in a field from a later schema',
      schemaVersion: MANIFEST_SCHEMA_VERSION + 1
    },
    options
  )

// Both chains with the unsigned first entry: it carries no signature to fail, so
// it verifies under any key, though it is still the source Case's history.
export const importedNewerChainFromUnsigned = (caseId: string): string[] =>
  importedNewerChain(caseId, {}, { unsignedStart: true })
export const importedUnknownKeyChainFromUnsigned = (caseId: string): string[] =>
  importedChainWithUnknownKey(caseId, { unsignedStart: true })
