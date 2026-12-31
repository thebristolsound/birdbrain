import { createHash, generateKeyPairSync } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, expect, it } from 'vitest'
import { fingerprintPem } from '@main/services/sharing/joinHandshake'
import { KEY_COMPARISON, VERIFY_RECIPES } from '@main/services/verifyProcedure'
import { buildVerifyRunbook } from '@main/services/verifyRunbook'
import { VERIFY_SCRIPT } from '@main/services/verifyScript'
import { GITHUB_RELEASES_URL, MANIFEST_SCHEMA_VERSION } from '@shared/constants'
import { KNOWN_TSA_SERVICES } from '@shared/verify/tsaServices'
import { extractRunbookBlocks } from '../../helpers/runbookBlocks'

// ADR-0023: the package names the manifest schema version it needs and where a
// current verifier is, so a recipient holding an old verifier learns it from
// the paperwork rather than from the run (#1172).

const SECTION = '## Manifest schema version'

const ROOT = join(__dirname, '..', '..', '..')

const render = (
  requiredSchemaVersion: number,
  readerSchemaVersion = MANIFEST_SCHEMA_VERSION,
  appVersion = '1.2.3-beta.4',
  holdsPassiveCapture = false,
  holdsCompanionCapture?: boolean
): string =>
  buildVerifyRunbook(
    { requiredSchemaVersion, readerSchemaVersion, appVersion },
    { holdsPassiveCapture, holdsCompanionCapture }
  )

// The runbook wraps prose at any space, so the assertions read it collapsed.
const prose = (text: string): string => text.replace(/\s+/g, ' ')

// The text from the section's heading to the next heading.
const section = (runbook: string): string => {
  const start = runbook.indexOf(`\n${SECTION}\n`)
  expect(start).toBeGreaterThan(-1)
  const end = runbook.indexOf('\n## ', start + SECTION.length + 1)
  return runbook.slice(start, end)
}

describe('buildVerifyRunbook', () => {
  it("states the schema needed, the writing build's reader and the releases page", () => {
    const text = prose(section(render(2, 7, '1.2.3-beta.4')))
    expect(text).toContain('This package needs a verifier that reads manifest schema 2.')
    expect(text).toContain(
      'Birdbrain 1.2.3-beta.4 wrote this package, and that build reads manifest schema up to 7.'
    )
    expect(text).toContain(
      `Birdbrain releases are published, each with its source, at ${GITHUB_RELEASES_URL}.`
    )
  })

  // No release ships a verifier binary (#847), so the remedy names how one is
  // built. The script and the file it names are read from this source tree.
  it('names the build script and the constant that sets the schema a verifier reads', () => {
    const text = prose(section(render(3)))
    expect(text).toContain(
      '`birdbrain-verify` is built from the Birdbrain source with `pnpm build:verifier`'
    )
    expect(text).toContain(
      "reads manifest schema up to the `MANIFEST_SCHEMA_VERSION` in that source's " +
        '`src/shared/constants.ts`.'
    )
    const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')) as {
      scripts: Record<string, string>
    }
    expect(scripts['build:verifier']).toBeDefined()
    expect(readFileSync(join(ROOT, 'src', 'shared', 'constants.ts'), 'utf-8')).toContain(
      `export const MANIFEST_SCHEMA_VERSION = ${MANIFEST_SCHEMA_VERSION}\n`
    )
  })

  it("names the standalone verifier's too-old result as no verdict", () => {
    const text = prose(section(render(3)))
    expect(text).toContain(
      'The standalone verifier, `birdbrain-verify`, prints `RESULT: VERIFIER TOO OLD` and exits 3'
    )
    expect(text).toContain('That result is not a tamper finding and not a pass')
    // The result shipped with the reader of schema 3, so older builds do not print it.
    expect(text).toContain('Builds of the verifier that read schema 2 or below predate the result.')
    // ADR-0023: those builds fail the strict parse and report a broken chain.
    expect(text).toContain(
      'They reject an entry from a newer schema as malformed and print `RESULT: FAIL`, so on a ' +
        'package that needs schema 3 or above, a FAIL from such a build does not show tampering.'
    )
  })

  // A member on a newer build can write a member chain this package encloses,
  // so the version a package needs can exceed what the build that wrote it
  // reads. The remedy names the version the package needs, never the writing
  // build, so it stays true then.
  it('keys the remedy to the schema the package needs, above what the writing build reads', () => {
    const text = prose(section(render(8, 7, '1.2.3-beta.4')))
    expect(text).toContain('This package needs a verifier that reads manifest schema 8.')
    expect(text).toContain('that build reads manifest schema up to 7.')
    expect(text).toContain('Re-run with a verifier that reads manifest schema 8 or above.')
    expect(text).not.toContain('1.2.3-beta.4 or later')
  })

  it('states the versions before the trust model, and only there', () => {
    const runbook = render(2)
    expect(runbook.indexOf(`\n${SECTION}\n`)).toBeLessThan(runbook.indexOf('\n## Trust model'))
    // Every other line is the same for every package, so a test that reads the
    // rest of the runbook can render it with any versions.
    const rest = (text: string): string => text.replace(section(text), '')
    expect(rest(render(2, 7, '1.0.0'))).toBe(rest(render(9, 8, '2.0.0')))
  })

  it('holds no fenced block, so the blocks a reader runs are the same in every package', () => {
    expect(section(render(2))).not.toContain('```')
  })

  // The text of the paragraph directly below the first block that holds `marker`.
  const belowBlock = (runbook: string, marker: string): string => {
    const end = runbook.indexOf('\n```\n', runbook.indexOf(marker))
    expect(end).toBeGreaterThan(-1)
    return prose(runbook.slice(end + 5, runbook.indexOf('\n\n', end + 5))).trim()
  }

  // #2084, #2203: the receipt block's status, which sharedCaseExport.test.ts and
  // verifyRunbookExecution.test.ts run, is stated directly below it.
  it('states below the receipt block that it fails on a bad receipt or an unread chain', () => {
    expect(belowBlock(render(3), 'receipt=$(mktemp)')).toBe(
      'The block exits 1 on any `RECEIPT FAIL`, `CHAIN ANCHOR FAIL`, `ROOT FAIL`, ' +
        '`STAMP NAMES NO ENTRY` or `STAMP HAS NO TOKEN`, in any chain it reads. It exits 3 when ' +
        'nothing failed and it printed `NOT FULLY CHECKED`. It also exits 1 on ' +
        '`CHAIN UNREADABLE`, for a chain `jq` fails on, and on `CHAIN MISSING OR EMPTY`, when ' +
        '`manifest.jsonl` is missing or holds no JSON object.'
    )
  })

  // Some shells stop at a file pattern that matches nothing, and most packages hold no member
  // or lineage chain. In each block the patterns stand in quotes, for `find`.
  it('names no chain by an unquoted file pattern in the receipt and merge-head blocks', () => {
    const blocks = extractRunbookBlocks(render(3)).filter(
      ({ code }) => code.includes('receipt=$(mktemp)') || code.includes('echo "head OK')
    )
    expect(blocks).toHaveLength(2)
    for (const { code } of blocks) {
      expect(code).toContain(
        "find . -path './manifest.*.jsonl' -o -path './lineage/*/manifest.*.jsonl'"
      )
      // A comment, or a `case` pattern, which is matched against text and never against files.
      const unquoted = code
        .split('\n')
        .filter((line) => !/^ *#|\bcase\b|;;$|^[^()]*\)$/.test(line))
        .join('\n')
        .replace(/\$\{[^}]*\}/g, '')
        .replace(/'[^']*'|"[^"]*"/g, '')
      expect(unquoted).not.toContain('*')
    }
  })

  it('says below the receipt and merge-head blocks what CHAINS NOT LISTED means', () => {
    const text = prose(render(3))
    expect(text).toContain(
      'On `CHAINS NOT LISTED` it exits non-zero as well: `find` did not read the whole package ' +
        'or the list could not be written, so a chain can be missing from the result.'
    )
    expect(belowBlock(render(3), 'echo "head OK')).toBe(
      'The block exits non-zero on any `head MISMATCH`, and on `CHAIN UNREADABLE`, for a chain ' +
        '`jq` fails on, even when every head it could read matches. It also exits non-zero on ' +
        '`CHAIN MISSING OR EMPTY`, when `manifest.jsonl` is missing or holds no JSON object, and ' +
        'on `CHAINS NOT LISTED`, when `find` did not read the whole package or the list could ' +
        'not be written, so a chain can be missing from the result.'
    )
  })

  // #2203: verifyRunbookExecution.test.ts runs both blocks on each such manifest.
  it('states below the derived-file block that both exhibit blocks fail on an unread manifest', () => {
    expect(belowBlock(render(3), `select(.type == "derivation")'`)).toBe(
      'Both blocks above also exit non-zero when `manifest.jsonl` is missing or holds no JSON ' +
        'object, printing `CHAIN MISSING OR EMPTY`, and when `jq` fails on it, printing ' +
        '`CHAIN UNREADABLE`.'
    )
  })

  it('keeps the trust model rule that an entry at schema 2 or above is signed', () => {
    expect(prose(render(3))).toContain(
      'Entries with `schemaVersion` 2 or above additionally carry an RSA `signature` ' +
        'over that hash.'
    )
  })
})

// #600: the paragraph on a Capture taken without a click, printed only in a package that holds
// one, so every other package's VERIFY.md stays byte for byte as it was.
describe('buildVerifyRunbook on a package holding a launched-passive Capture', () => {
  const PARAGRAPH =
    '**Captures taken without a click.** At least one capture entry this package encloses has ' +
    '`method: "launched-passive"`. A Capture Session running in a browser Birdbrain launched ' +
    'took such a capture without a click, so it is never operator-witnessed. Its ' +
    '`passiveRule` names the rule that took it: `"every-page"` for every page that loads, or ' +
    '`"selector-match"` for pages a Selector matches. The entry names no Selector. Its Capture ' +
    'Scope is the launched browser: the entry states that boundary through its method, as one ' +
    'the capture engine enforced, not as an operator declaration.'
  const without = render(8, 8, '1.0.0', false)
  const holding = render(8, 8, '1.0.0', true)

  it('explains the method, its rule and its Capture Scope', () => {
    expect(prose(holding)).toContain(PARAGRAPH)
  })

  it('prints nothing about it in a package without one', () => {
    expect(without).not.toContain('launched-passive')
    expect(without).not.toContain('passiveRule')
    expect(without).not.toContain('without a click')
  })

  it('adds the paragraph and nothing else, in Step 5 after the credentials paragraph', () => {
    const start = holding.indexOf('**Captures taken without a click.**')
    const end = holding.indexOf('\n\n', start)
    expect(start).toBeGreaterThan(holding.indexOf('**What the Transaction Record holds of'))
    expect(end).toBeLessThan(holding.indexOf('**Exhibits of other kinds.**'))
    expect(holding.slice(0, start) + holding.slice(end + 2)).toBe(without)
  })

  // #599 criterion 1, as the design's "Capture Methods" section states it.
  it('calls the Capture witnessed only to say it never is', () => {
    expect(prose(holding).match(/[^ ]+ [^ ]*witness[^ ]*/gi)).toEqual(['never operator-witnessed.'])
  })
})

// #2380, the Companion design's D13: as for a launched-passive Capture above.
describe('buildVerifyRunbook on a package holding a companion Capture', () => {
  const PARAGRAPH =
    '**Captures taken through the Companion.** At least one capture entry this package encloses ' +
    'has `method: "companion"`. The Operator took such a capture in their own browser, through ' +
    'the Birdbrain Companion and after the page had loaded, so it is operator-witnessed. It holds ' +
    'no Transaction Record and no Bound TLS Details, its entry records no HTTP status, and the ' +
    'page was not sent through the Egress. When it has no screenshot, its ' +
    '`inventory.screenshot.reason` says why: `"failed"` when Birdbrain tried to take one and ' +
    'stored none, or `"turned-off"` when the setting for screenshots was off.'
  const without = render(8, 8, '1.0.0', false)
  const holding = render(8, 8, '1.0.0', false, true)

  it('adds what the method means and nothing else, in Step 5 after the credentials paragraph', () => {
    const start = holding.indexOf('**Captures taken through the Companion.**')
    const end = holding.indexOf('\n\n', start)
    expect(prose(holding.slice(start, end))).toBe(PARAGRAPH)
    expect(start).toBeGreaterThan(holding.indexOf('**What the Transaction Record holds of'))
    expect(end).toBeLessThan(holding.indexOf('**Exhibits of other kinds.**'))
    expect(holding.slice(0, start) + holding.slice(end + 2)).toBe(without)
  })

  it('prints nothing about it in a package without one', () => {
    expect(without).not.toMatch(/companion/i)
    expect(render(8, 8, '1.0.0', false, false)).toBe(without)
  })

  it('stands after the paragraph on a launched-passive Capture in a package holding both', () => {
    const both = render(8, 8, '1.0.0', true, true)
    const passive = both.indexOf('**Captures taken without a click.**')
    expect(passive).toBeGreaterThan(-1)
    expect(both.indexOf('**Captures taken through the Companion.**')).toBeGreaterThan(passive)
  })
})

// #2599: neither document may say a check proves more than it does.
describe('what the verification documents say a check proves', () => {
  const runbook = prose(render(3))

  it('says in VERIFY.md what the checks show and what they do not', () => {
    expect(runbook).toContain(
      "signed each token step 6 requires, once you have confirmed that authority's root by step 6a."
    )
    expect(runbook).toContain(
      'The checks do not show that a page was genuine, and they do not constrain the Operator, who ' +
        "holds this installation's signing key (see Trust model). `report.html`, " +
        '`certification.html` and `notes.md` have no signed entry of their own. Only the Package ' +
        'Hash that `export-entry.json` signed binds them, and a block under Trust model compares it.'
    )
    expect(runbook).toContain(
      'The Operator holds that key and can write a new chain that passes every step here.'
    )
    expect(runbook).toContain(
      "does not rest on the Operator, once you have confirmed the authority's root by step 6a:"
    )
    expect(runbook).toContain('It dates that hash only, not the Manifest Entry')
    expect(runbook).toContain(
      "The index's rows for `report.html`, `certification.html` and `notes.md` match no signed " +
        'entry of their own. Only the Package Hash that `export-entry.json` signed covers them ' +
        '(see **The Package Hash** below).'
    )
  })

  // #1455: the enclosed script and the written block compare the Package Hash of every package.
  it('says where a step recomputes the Package Hash, and what that leaves open', () => {
    const unlisted =
      'Apart from a member chain, a lineage chain or a token file, no verifier reports a file that ' +
      'the index does not list.'
    expect(runbook).toContain(
      'Only the Package Hash in `export-entry.json` binds them (see Trust model) |'
    )
    expect(runbook).toContain(
      '`PACKAGE HASH NOT COMPARED` when the `packageHash` is missing or malformed, when the list ' +
        'is absent or a row of it is malformed, and when `jq` fails or `sha256sum` is missing or ' +
        'prints nothing. Beside an empty `manifest.jsonl`, a list that is absent or a row with ' +
        'no `path` prints `INDEX UNREADABLE` from an earlier check instead. None of these is a pass.'
    )
    expect(runbook).toContain(
      'That alone does not show tampering. `verify.sh` reports this one check as `INCOMPLETE`, ' +
        'and `birdbrain-verify` compares the hash whatever a path holds.'
    )
    expect(runbook).toContain(
      'A line feed or a carriage return in the extension of a committed file can also fail steps 1 ' +
        'and 5 of a package that nobody changed, because `sha256sum` reads or prints such a path in ' +
        'another form. `verify.sh` then ends in `FAIL`. For such a package, a `FAIL` at those steps ' +
        'does not by itself show tampering. `birdbrain-verify` reads both characters, so use its ' +
        'result.'
    )
    // The step 3 recipe writes U+007F as Birdbrain does, and says why it is not `jq -cS`.
    expect(runbook).not.toContain('fails step 3')
    expect(runbook).toContain(
      '`jq` alone prints that character as `\\u007f`, so `jq -cS` gives another hash for a sound ' +
        'entry that holds one.'
    )
    // And it says which entry the recipe cannot hash.
    expect(runbook).toContain(
      '`jq` puts U+FFFD in place of a second half, from `\\udc00` up, so this step gives another ' +
        'hash. It refuses an entry that holds a first half, so other steps that read the entry can ' +
        'fail too. `verify.sh` ends in `FAIL` in both cases, also when nobody changed the package. ' +
        'For such an entry, a `FAIL` does not by itself show tampering. `birdbrain-verify` hashes ' +
        'the escape, so use its result.'
    )
    expect(runbook).toContain(`It does not show that the folder holds no other file. ${unlisted}`)
    expect(runbook).toContain(
      'a genuine package of another Case, or an earlier one of this Case, passes too.'
    )
    // The sentences before it are about the export entry.
    expect(runbook).toContain(
      'Case. The package fails as well when the `caseId` of the entry is absent or is not'
    )
    const comment = VERIFY_SCRIPT.replace(/\n# /g, ' ')
    expect(comment).toContain(
      `This does not prove that the folder holds no other file. ${unlisted}`
    )
    expect(comment).toContain(
      'In a package that has its export entry, exit 0 also means that the files the index lists ' +
        'are the ones whose Package Hash that entry signed, as the binary verifier checks it.'
    )
  })

  // A refusal by a strict parser says nothing about who changed the file, either way.
  it("does not call a strict parser's refusal of a token proof that nobody altered it", () => {
    expect(runbook).toContain(
      '**6c. A parser that enforces the Distinguished Encoding Rules (DER) may refuse to read a ' +
        'token that nobody altered.** DER requires'
    )
    expect(runbook).toContain(
      'The refusal alone does not show whether the file was changed. Compare the file with the ' +
        'token in its signed entry, whose SHA-256 the block in step 6b prints, and run ' +
        '`openssl ts -verify` from step 6b.'
    )
    expect(runbook).toContain(
      'A file whose bytes differ from the signed token fails, whatever a parser says of it.'
    )
    expect(runbook).not.toContain('not tampering')
    expect(runbook).not.toContain('not a failed verification')
    expect(runbook).not.toMatch(/not\*\* evidence that this package was altered/)
  })

  // #587: what the reader makes of each result, and that a name in a token proves nothing.
  it('says in step 6b what the three results mean and how to settle the third', () => {
    expect(runbook).toContain(
      '**Three results.** A token that verifies to the enclosed root of the service it names ' +
        'passes. A token that names a service whose root is enclosed, and does not verify to it, ' +
        'fails, and so does a token whose own signature does not hold. A token that names any ' +
        'other service is not fully checked. That is no pass and no sign of tampering. The name is ' +
        "the token's own statement: a forged token can name a service this package has no root " +
        "for, and so get this result instead of a failure. To settle it, obtain that service's " +
        'root, set `own_root` to it and run the block again. A root shows only that this service ' +
        'signed. Use it only if you have a reason outside this package to trust the service, and ' +
        'never take the root or its address from the package.'
    )
    expect(runbook).toContain(
      'A token whose signer is named by a key identifier, and not by issuer and serial number, is ' +
        'one that `openssl ts` cannot check against any root.'
    )
  })

  it('lists in step 6a each known service, its file and its fingerprint, and claims no use', () => {
    for (const { name, rootFile, rootSha256 } of KNOWN_TSA_SERVICES) {
      expect(runbook).toContain(`| ${name} | \`${rootFile}\` | \`${rootSha256}\` |`)
    }
    expect(runbook).toContain(
      "Birdbrain's tools can check timestamps of the services in this table. A service listed " +
        'here did not necessarily sign a token in this package. When a file is absent, no token ' +
        'in the chains names that service, or the file is missing from this copy; step 1 fails ' +
        'if `evidence.json` still lists it.'
    )
  })

  // The same three results, for the tokens that have no `.tst` file.
  it('says below the stamp block that the three results hold there, and compares no times', () => {
    expect(runbook).toContain(
      'The three results above hold here as well. For a token that names no service of step 6a ' +
        'the block prints `NOT FULLY CHECKED`, even when nobody altered the package, and a ' +
        'forged token can give that same result.'
    )
    expect(runbook).toContain(
      'A chain can hold several tokens over one entry, from one service or from several. The ' +
        'block checks each, and it does not compare the times they state.'
    )
    expect(runbook).toContain(
      'a chain anchor whose token verifies to a root you checked shows that the entry it names, ' +
        'and every entry before it in that chain, existed by the time in the token.'
    )
  })

  // #798: a chain anchor's token limits the entries after the anchor, as the trust model says.
  it('says what a chain anchor shows of the entries after it, as step 6d does', () => {
    expect(runbook).toContain(
      'it does not show by when the entries after the one it names existed. An entry that ' +
        'follows the chain anchor itself was signed no earlier than that time (see step 6d).'
    )
    expect(runbook).toContain(
      'A token of either kind also sets a limit the other way: an entry that follows it in the ' +
        'same chain was signed no earlier than the time in the token (see step 6d).'
    )
    expect(runbook).not.toContain('says nothing about the entries after')
  })

  it('says below the time-limit block that the three results hold there too', () => {
    expect(runbook).toContain(
      'The three results of step 6b hold here as well. A token that names no service of step 6a ' +
        'is not fully checked, the block prints no time for it, and a forged token can give that ' +
        'same result, so do not rely on the limit.'
    )
  })

  it('says in verify.sh what exit 0 means for a timestamp over a chain entry', () => {
    expect(prose(VERIFY_SCRIPT.replace(/\n# /g, ' '))).toContain(
      'exit 0 says nothing of its time. Exit 0 also means that every timestamp over a chain ' +
        'entry names an earlier entry of its own chain, and that its token verifies over that ' +
        "entry's entryHash to the enclosed root of the service it names. Such a token bounds when " +
        'the chain up to that entry existed, and is no trusted time for a capture.'
    )
  })

  it('says what exit 2 is and when a root is enclosed, and names no cause for its absence', () => {
    expect(runbook).toContain(
      'naming the step that failed — 2 if it could not start, for example because a tool it ' +
        'needs or `manifest.jsonl` is missing, and 3 (`INCOMPLETE`) if a check could not be run ' +
        'at all, which this package can cause by holding a token that step 6 requires and that ' +
        'names no service whose root is enclosed (a forged timestamp gives this same result, so ' +
        'do not rely on its time), by listing a file whose path the script cannot hash as Birdbrain does, though another ' +
        'check can fail on such a path (see **The Package Hash** below), or, in a Shared Case ' +
        'package,'
    )
    expect(runbook).toContain(
      'A skipped check is never folded into its `PASS`. Exit 2 is not a pass: a package with no ' +
        '`manifest.jsonl` fails verification.'
    )
    for (const { name } of KNOWN_TSA_SERVICES) {
      expect(runbook).toContain(
        `A copy of the self-signed root of ${name}, enclosed when a token in the chains names ` +
          'that service. It becomes an anchor only once step 6a checks its fingerprint'
      )
    }
    expect(runbook).not.toContain('non-default')
    expect(VERIFY_SCRIPT).not.toContain('non-default')
  })

  it('says in verify.sh what exit 2, exit 0 and the note on index 0 mean', () => {
    const script = prose(VERIFY_SCRIPT.replace(/\n# /g, ' '))
    expect(script).toContain(
      '2 the script could not run at all (for example a missing tool, an unknown option, ' +
        'or no manifest.jsonl beside it), 3 INCOMPLETE'
    )
    expect(script).toContain(
      'its page is enclosed and matches that signed entry, and so does its RFC 3161 token where ' +
        'the chain holds one, and so do its screenshot, Transaction Record and PDF wherever that ' +
        'entry carries their hashes. Where the chain holds no token for a capture, exit 0 says ' +
        'nothing of its time.'
    )
    expect(script).toContain(
      'index 0 prevHash is not compared here; birdbrain-verify requires it to be empty'
    )
    expect(script).not.toContain('carries the source head there')
  })

  it('claims no cover for an unsigned entry in either document', () => {
    expect(runbook).toContain(
      'They are legitimate, and they carry no signature of their own, so step 2 does not apply ' +
        'to them.'
    )
    expect(VERIFY_SCRIPT).toContain('carry no signature, so step 2 does not cover them"')
    for (const document of [runbook, VERIFY_SCRIPT]) {
      expect(document).not.toMatch(/covered by|what covers them|rely on steps/)
    }
  })

  // An entry at schemaVersion 2 or above owes a signature, so a missing one is no sign of age.
  it('excuses a missing signature only at schemaVersion 1', () => {
    expect(runbook).toContain(
      'Skip an entry with no `signature` field only when its `schemaVersion` is 1 and its ' +
        '`type` is `capture` or `deletion` (see Trust model). At 2 or above a missing signature fails the package, and so it does at any ' +
        'other value or with no `schemaVersion` at all. `verify.sh` applies the same rule and ' +
        'names the entry.'
    )
    expect(runbook).toContain(
      'An entry with no signature whose `schemaVersion` is any other value, or absent, fails ' +
        'the package.'
    )
    expect(runbook).not.toContain('does not check this in')
    for (const document of [runbook, VERIFY_SCRIPT]) {
      expect(document).not.toContain('pre-signing')
    }
  })

  // #2614: what a person checking by hand needs to reach the result verify.sh prints.
  it('states the result of a chain with no signed entry and its exit status', () => {
    expect(runbook).toContain(
      'It exits 4 (`NO SIGNED ENTRY`) when nothing failed and no entry is signed, which is not ' +
        'a plain `PASS` either (see Trust model).'
    )
    expect(runbook).toContain(
      'So does one whose `type` is not `capture` or `deletion`: Birdbrain never wrote any other ' +
        'type unsigned.'
    )
    expect(runbook).toContain(
      'So when the command above prints `0 of` a number of entries, anyone could have written ' +
        'the chain'
    )
    expect(runbook).toContain(
      '`verify.sh` prints `NO SIGNED ENTRY`, `birdbrain-verify` prints `RESULT: NO SIGNED ' +
        'ENTRY`, and both exit 4. The result does not apply when `export-entry.json` is present ' +
        'and verifies as described below: its signature covers the `entryHash` of the last ' +
        'entry, and so the whole chain.'
    )
  })

  // #2657: the requirements verify.sh and the package verifier apply to export-entry.json.
  it('states what an export entry needs beside its signature, entryHash and prevHash', () => {
    expect(runbook).toContain(
      'and its `prevHash` must equal the `entryHash` of the **last line** of `manifest.jsonl`. ' +
        'Its `type` must be `export`, its `index` must equal the number of entries in ' +
        '`manifest.jsonl`, and its `exportClass` must not be `working-copy`.'
    )
    expect(runbook).toContain(
      'When `export-entry.json` is missing, the paragraphs on `schemaVersion` below say what ' +
        'its absence means.'
    )
  })

  it('says that entries may be gone from the end of a chain with no export entry', () => {
    expect(runbook).toContain(
      'Entries may also have been removed from the end of the chain: with no export entry, a ' +
        'chain cut short with its signatures kept can pass every step here.'
    )
  })

  // #2658: the two rules both verifiers apply to a Shared Case package.
  it('states what a Shared Case package needs beside its signatures', () => {
    expect(runbook).toContain(
      '**A Shared Case package always has an export entry**, whatever version its index states, ' +
        'because Birdbrain wrote export entries before it wrote Shared Cases. A Shared Case ' +
        "package with no `export-entry.json` fails in Birdbrain's verifier and in `verify.sh`"
    )
    expect(runbook).toContain(
      "**Another member's chain that holds entries must hold a signed one**, and so must a " +
        'lineage chain and the chain of a revoked member.'
    )
    expect(runbook).toContain('Such a chain fails the package, and nothing in it is accepted.')
    expect(runbook).toContain('An empty chain passes, because its member has written nothing.')
  })

  // #2475: when an empty manifest is the chain of a Case that held no evidence.
  it('states the one case in which a manifest may hold no entries, and what to run on it', () => {
    expect(runbook).toContain(
      'The one exception is an empty `manifest.jsonl` beside an `export-entry.json` that is an ' +
        '`export` entry with `index` 0 and an empty `prevHash`'
    )
    expect(runbook).toContain(
      'The later blocks have no entry to read. Five of them print `CHAIN MISSING OR EMPTY` and ' +
        'exit non-zero on an empty `manifest.jsonl`, which is a failure for every other ' +
        'package: the two in step 5 on exhibits of other kinds and on derived files, the one in ' +
        'step 6 that reads token imprints, the one on receipt stamps and chain anchors, and the ' +
        'one on `merge` heads. The block in "Shared Case packages" that looks for chains with no signed entry ' +
        'prints nothing and exits 0.'
    )
    // verify.sh prints the same advice; verifyRunbookExecution.test.ts pins its line.
    expect(runbook).toContain(
      'Compare both with what you were told about the Case: `evidence.json` is unsigned'
    )
    expect(runbook).toContain(
      'An empty `manifest.jsonl` also fails the package when `export-entry.json` is absent, ' +
        'whatever version the index states'
    )
    expect(runbook).toContain(
      'An export entry that declares `scope: "selection"` shows the same, because Birdbrain ' +
        'exports no selection of nothing.'
    )
  })

  // #2604: the token a second exhibit with the same bytes was stamped with is never read.
  // #1517: the first token whose imprint is the hash, not the first that names it.
  it('says that only the first token whose imprint is a shared Content Hash is checked', () => {
    expect(runbook).toContain(
      'When two exhibits share a Content Hash, this step checks only the first signed token ' +
        'whose imprint is that hash, by hand and in `verify.sh`: a later one is not verified.'
    )
  })

  it('says that a hash whose signed tokens all attest something else is a failure', () => {
    expect(runbook).toContain(
      'A content hash with signed tokens of which none has that hash as its imprint is a failure'
    )
  })

  // LibreSSL cuts trailing 00 and 20 bytes from the text dump of `ts -reply`.
  it("reads a token's imprint without openssl ts -reply", () => {
    expect(VERIFY_RECIPES.tokenImprint).toContain('asn1parse')
    expect(VERIFY_RECIPES.tokenImprint).not.toContain('ts -reply')
  })

  // No package encloses a verifier binary (#847).
  it('names no verifier enclosed in the package', () => {
    for (const document of [runbook, prose(VERIFY_SCRIPT)]) {
      expect(document).not.toMatch(/verifier (# )?enclosed/)
    }
  })

  it('states the key comparison once in each document, in the same words', () => {
    for (const document of [runbook, VERIFY_SCRIPT]) {
      expect(document.split(KEY_COMPARISON)).toHaveLength(2)
    }
    // verify.sh prints it inside double quotes.
    expect(KEY_COMPARISON).not.toMatch(/["'$`\\]/)
  })

  it('is right that the fingerprint the app shows is not the SHA-256 of the key file', () => {
    const { publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    })
    const shown = fingerprintPem(publicKey)
    expect(shown).toMatch(/^[0-9a-f]{64}$/)
    expect(shown).not.toBe(createHash('sha256').update(publicKey).digest('hex'))
  })
})
