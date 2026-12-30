import { describe, it, expect } from 'vitest'
import { execFileSync } from 'child_process'
import { VERIFY_SCRIPT } from '@main/services/verifyScript'
import { buildVerifyRunbook } from '@main/services/verifyRunbook'
import { VERIFY_RECIPES } from '@main/services/verifyProcedure'
import { MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import { HAS_JQ } from '../../helpers/jq'

// Step 6 of the shipped verify.sh takes its work set from the signed manifest,
// and schema 4 put a second kind of `timestamp` entry there: one whose subject
// is `entry`, binding a `merge` entry's Entry Hash rather than an Exhibit's
// bytes. The binary excludes those from trusted time; the script and the
// runbook prose that shipped beside it have to agree, or the manual path
// presents a sync receipt as a capture's timestamp and contradicts the binary
// on the same package (#1518 review).

const TOKEN_FILTER = VERIFY_RECIPES.signedTokenFilter

// The text these tests read is the same in every package; only the manifest
// schema section and the paragraph on Captures taken without a click vary
// (verifyRunbook.test.ts).
const VERIFY_RUNBOOK = buildVerifyRunbook(
  {
    requiredSchemaVersion: MANIFEST_SCHEMA_VERSION,
    readerSchemaVersion: MANIFEST_SCHEMA_VERSION,
    appVersion: '0.0.0'
  },
  { holdsPassiveCapture: false }
)

const HASH = 'a'.repeat(64)
const stamp = (subject?: string, tsaToken: unknown = `token-${subject ?? 'absent'}`): string =>
  JSON.stringify({
    type: 'timestamp',
    captureContentHash: HASH,
    tsaToken,
    ...(subject === undefined ? {} : { subject })
  })

function selected(lines: string[]): string[] {
  const out = execFileSync('jq', ['-r', `${TOKEN_FILTER} | .tsaToken`], {
    input: lines.join('\n') + '\n',
    encoding: 'utf-8'
  })
  return out.split('\n').filter((line) => line.length > 0)
}

describe('verify.sh signed_token_filter', () => {
  it('is the one definition the script uses everywhere it selects a token', () => {
    expect(VERIFY_SCRIPT).toContain(`signed_token_filter='${TOKEN_FILTER}'\n`)
    // One site reads it: the list of signed tokens every later lookup is made from.
    expect(VERIFY_SCRIPT.split('$signed_token_filter').length - 1).toBe(1)
  })

  it.skipIf(!HAS_JQ)('takes a content stamp and an omitted subject, never an entry stamp', () => {
    expect(selected([stamp(), stamp('content'), stamp('entry')])).toEqual([
      'token-absent',
      'token-content'
    ])
  })

  it.skipIf(!HAS_JQ)('takes no stamp whose subject is a value no schema defines', () => {
    expect(selected([stamp('exhibit')])).toEqual([])
  })

  it.skipIf(!HAS_JQ)('takes no stamp whose tsaToken is not a string', () => {
    expect(selected([stamp('content', 7), stamp('content', null)])).toEqual([])
  })

  it('documents the same filter in the runbook prose', () => {
    expect(VERIFY_RUNBOOK).toContain(`jq -r '${TOKEN_FILTER} | `)
  })
})

// The filter above skips a stamp whose tsaToken is present but not a string,
// and Package Verification rejects that entry's whole chain as malformed, so
// verify.sh has to fail it rather than report no trusted-time claim (#1725).
// The schema rejects JSON null as well, so a null token counts as present.
describe('verify.sh malformed_token_filter', () => {
  const MALFORMED_FILTER = VERIFY_RECIPES.malformedTokenFilter

  const malformed = (lines: string[]): string[] =>
    execFileSync('jq', ['-c', `${MALFORMED_FILTER} | .tsaToken`], {
      input: lines.join('\n') + '\n',
      encoding: 'utf-8'
    })
      .split('\n')
      .filter((line) => line.length > 0)

  it('is defined once in the script, under its own name', () => {
    expect(VERIFY_SCRIPT).toContain(`malformed_token_filter='${MALFORMED_FILTER}'\n`)
    expect(VERIFY_SCRIPT.split(MALFORMED_FILTER).length - 1).toBe(1)
    expect(VERIFY_SCRIPT.split('$malformed_token_filter').length - 1).toBe(1)
  })

  it.skipIf(!HAS_JQ)('takes a content stamp whose tsaToken is any non-string value', () => {
    expect(
      malformed([
        stamp('content', 7),
        stamp('content', null),
        stamp('content', {}),
        stamp(undefined, true)
      ])
    ).toEqual(['7', 'null', '{}', 'true'])
  })

  it.skipIf(!HAS_JQ)('takes an entry stamp whose tsaToken is not a string', () => {
    expect(malformed([stamp('entry', 7)])).toEqual(['7'])
  })

  it.skipIf(!HAS_JQ)('takes no stamp with a string tsaToken or none at all', () => {
    const tokenless = JSON.stringify({ type: 'timestamp', captureContentHash: HASH })
    expect(malformed([stamp('content'), stamp('entry'), tokenless])).toEqual([])
  })

  // Only the timestamp entry schema has a tsaToken key, so the check, which
  // names the entry as a timestamp entry, takes no other type.
  it.skipIf(!HAS_JQ)('takes no entry of another type that carries a tsaToken', () => {
    expect(malformed([JSON.stringify({ type: 'capture', tsaToken: 7 })])).toEqual([])
  })

  it('gives the runbook reader the same command and says the script runs it', () => {
    const prose = VERIFY_RUNBOOK.replace(/\s+/g, ' ')
    expect(VERIFY_RUNBOOK).toContain(`jq -r '${MALFORMED_FILTER} | .index' <chain>`)
    expect(prose).toContain(
      '`verify.sh` fails the package for such an entry in any chain it reads to its end'
    )
    expect(prose).toContain('any index it prints is a failure')
  })
})

// Step 6 reads every timestamp over a chain entry in one pass over the chains
// (#586), and each names an earlier entry of its own chain or nothing.
describe('verify.sh entry_stamps_filter', () => {
  const FILTER = VERIFY_SCRIPT.match(/entry_stamps_filter='([^']+)'/)?.[1] ?? ''
  const MERGE = 'b'.repeat(64)
  const OTHER = 'c'.repeat(64)

  const record = (chain: string, index: number, fields: Record<string, unknown>) => ({
    chain,
    e: { index, type: 'exhibit', entryHash: `${chain}-${index}`, ...fields }
  })
  const entryStamp = (chain: string, index: number, named: string, tsaToken?: unknown) =>
    record(chain, index, {
      type: 'timestamp',
      subject: 'entry',
      captureContentHash: named,
      ...(tsaToken === undefined ? {} : { tsaToken })
    })
  const walk = (records: unknown[]): string[] =>
    execFileSync('jq', ['-rn', FILTER], {
      input: records.map((line) => JSON.stringify(line)).join('\n'),
      encoding: 'utf-8'
    })
      .split('\n')
      .filter((line) => line.length > 0)

  it.skipIf(!HAS_JQ)('gives the earlier entry each stamp names, and whether it is a merge', () => {
    expect(
      walk([
        record('', 0, { entryHash: HASH }),
        record('', 1, { type: 'merge', entryHash: MERGE }),
        entryStamp('', 2, MERGE, 'one'),
        entryStamp('', 3, HASH, 'two'),
        entryStamp('', 4, HASH),
        entryStamp('', 5, HASH, 7),
        entryStamp('', 6, OTHER, 'three'),
        record('', 7, { entryHash: OTHER })
      ])
    ).toEqual([
      `2 1 merge ${MERGE} one `,
      `3 0 entry ${HASH} two `,
      `4 0 entry ${HASH} - `,
      `6 - - ${OTHER} three `
    ])
  })

  // A source Case can hold a chain of the same installation, so a name alone
  // does not tell two chains apart: the second starts at index 0 again.
  it.skipIf(!HAS_JQ)('finds no entry of another chain, one under the same name included', () => {
    expect(
      walk([
        record('x', 0, { entryHash: HASH }),
        record('y', 0, { entryHash: OTHER }),
        entryStamp('y', 1, HASH, 'one'),
        record('y', 0, {}),
        entryStamp('y', 1, OTHER, 'two')
      ])
    ).toEqual([`1 - - ${HASH} one y`, `1 - - ${OTHER} two y`])
  })

  it.skipIf(!HAS_JQ)('keeps its columns when a hash or a token holds white space', () => {
    expect(
      walk([
        record('', 0, { entryHash: HASH }),
        entryStamp('', 1, HASH, 'on\ne'),
        entryStamp('', 2, 'a hash\n9 0 merge', 'two'),
        entryStamp('', 3, HASH, ' ')
      ])
    ).toEqual([`1 0 entry ${HASH} one `, '2 - - - two ', `3 0 entry ${HASH} - `])
  })
})
