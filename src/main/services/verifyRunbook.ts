// The by-hand verification runbook (#122 §10), shipped INSIDE every evidence
// package via buildEvidenceZip. It reproduces the full integrity claim using
// only stock tools (sha256sum, openssl, jq, find) plus a documented canonicalization
// recipe — zero Birdbrain code.
//
// CANONICAL TSA CHECK LIVES HERE: the programmatic verifier (and the standalone
// binary) does timestamp IMPRINT + BYTE-BINDING only. The `openssl ts -verify`
// step below is what proves TSA authenticity, so a binary PASS is NOT a
// timestamp-authenticity claim (binary-PASS != runbook-PASS).

import { GITHUB_RELEASES_URL } from '@shared/constants'
import { TYPES_WITH_AN_UNSIGNED_FORM } from '@shared/manifestEntryRules'
import { EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION } from '@shared/schemas'
import { SHARED_CASE_ENTRY_TYPES, SHARED_CASE_SCHEMA_VERSION } from '@shared/verify'
import { KNOWN_TSA_SERVICES } from '@shared/verify/tsaServices'
import {
  CAPTURE_PACKAGE_DIRECTORY,
  LINEAGE_DIRECTORY,
  PACKAGE_ROOT_FILES,
  TIMESTAMP_PACKAGE_DIRECTORY,
  capturePagePath,
  lineageChainPath,
  memberChainPath,
  pdfPath,
  screenshotPath,
  timestampTokenPath,
  transactionRecordPath
} from '../../packages/evidence-package-layout/index'
import {
  KEY_COMPARISON,
  MEMBER_CHAINS_STEP,
  VERIFY_RECIPES,
  sentenceStart,
  stepRange,
  stepRef,
  verifyStep,
  type VerifyStepNumber
} from '@main/services/verifyProcedure'

// Every member of the package this runbook names, read from the Package
// Layout so the prose, the commands and the files the exporter writes agree.
const ROOT = PACKAGE_ROOT_FILES

// The entry types only a Shared Case writes, as code spans.
const SHARED_CASE_TYPES = [...SHARED_CASE_ENTRY_TYPES].map((type) => `\`${type}\``).join(', ')
const SHARED_CASE_TYPE_TEST = [...SHARED_CASE_ENTRY_TYPES]
  .map((type) => `.type == "${type}"`)
  .join(' or ')

// The types an unsigned entry may have, as the prose names them and as the hand check tests them.
const UNSIGNED_TYPES_PROSE = [...TYPES_WITH_AN_UNSIGNED_FORM]
  .map((type) => `\`${type}\``)
  .join(' or ')
const UNSIGNED_TYPE_TEST = [...TYPES_WITH_AN_UNSIGNED_FORM]
  .map((type) => `.type == "${type}"`)
  .join(' or ')

// One row of the package contents per known service.
const ROOT_FILE_ROWS = KNOWN_TSA_SERVICES.map(
  ({ name, rootFile }) =>
    `| \`${rootFile}\` | A copy of the self-signed root of ${name}, enclosed when a token in the ` +
    `chains names that service. It becomes an anchor only once ${stepRef('6a')} checks its fingerprint |`
).join('\n')

const FINGERPRINT_ROWS = KNOWN_TSA_SERVICES.map(
  ({ name, rootFile, rootSha256 }) => `| ${name} | \`${rootFile}\` | \`${rootSha256}\` |`
).join('\n')

const ROOT_FILE_NAMES = KNOWN_TSA_SERVICES.map(({ rootFile }) => rootFile).join(' ')

function runbookHeading(number: VerifyStepNumber): string {
  return `## Step ${number} — ${verifyStep(number).runbookTitle}`
}

// What one package needs from its verifier (ADR-0023), stated so a recipient
// holding an older verifier learns it from the runbook rather than from a run.
export interface VerifyRunbookVersions {
  // The highest `schemaVersion` among the entries the package encloses.
  requiredSchemaVersion: number
  // MANIFEST_SCHEMA_VERSION of the build that wrote the package.
  readerSchemaVersion: number
  appVersion: string
}

// What one package holds that the runbook explains only where it is present, so a package
// without it renders as before.
export interface VerifyRunbookContents {
  // At least one enclosed Capture's signed entry has method `launched-passive` (#600).
  holdsPassiveCapture: boolean
  // `holdsCompanionCapture` (reportHtml.ts) of the same export (#2380). Absent means none does.
  holdsCompanionCapture?: boolean
}

// Ruling 47's wording and ruling 48's rule (#600), and the Capture Scope the design states
// (docs/specs/2026-10-10-capture-engine-launched-browser-design.md, "Capture Methods
// `launched` and `launched-passive`").
const PASSIVE_CAPTURE_PARAGRAPH = `
**Captures taken without a click.** At least one capture entry this package
encloses has \`method: "launched-passive"\`. A Capture Session running in a
browser Birdbrain launched took such a capture without a click, so it is never
operator-witnessed. Its \`passiveRule\` names the rule that took it:
\`"every-page"\` for every page that loads, or \`"selector-match"\` for pages a
Selector matches. The entry names no Selector. Its Capture Scope is the launched
browser: the entry states that boundary through its method, as one the capture
engine enforced, not as an operator declaration.
`

// What the method means (the Companion design, D13), and where the entry says why it has no
// screenshot.
const COMPANION_CAPTURE_PARAGRAPH = `
**Captures taken through the Companion.** At least one capture entry this
package encloses has \`method: "companion"\`. The Operator took such a capture
in their own browser, through the Birdbrain Companion and after the page had
loaded, so it is operator-witnessed. It holds no Transaction Record and no Bound
TLS Details, its entry records no HTTP status, and the page was not sent through
the Egress. When it has no screenshot, its \`inventory.screenshot.reason\` says
why: \`"failed"\` when Birdbrain tried to take one and stored none, or
\`"turned-off"\` when the setting for screenshots was off.
`

export function buildVerifyRunbook(
  { requiredSchemaVersion, readerSchemaVersion, appVersion }: VerifyRunbookVersions,
  { holdsPassiveCapture, holdsCompanionCapture }: VerifyRunbookContents
): string {
  return `# Verifying this evidence package by hand

You can check this package **without running Birdbrain**, using \`sha256sum\`,
\`openssl\`, \`jq\` and \`find\`. The checks show whether the files match the Manifest,
whether each signed entry verifies under the key that applies to it, and whether
a time-stamping authority (TSA) signed each token ${stepRef(6)} requires, once you have
confirmed that authority's root by ${stepRef('6a')}. ${sentenceStart(stepRef(6))} requires the token of each
timestamped exhibit that is active and in scope, and of each timestamp over an
entry of a chain. The checks do not show that a page was genuine, and they do not
constrain the Operator, who holds this installation's signing key (see Trust
model). \`${ROOT.report}\`, \`${ROOT.certification}\` and \`${ROOT.notes}\` have no
signed entry of their own. Only the Package Hash that \`${ROOT.exportEntry}\` signed
binds them, and a block under Trust model compares it.

## One command — \`${ROOT.verifyScript}\`

\`${ROOT.verifyScript}\` is enclosed with this package and is the executable
form of the six steps below. Run it from the unpacked package directory:

\`\`\`sh
sh ${ROOT.verifyScript}
\`\`\`

It prints its verdict, then a line per check, then the verdict in full, and exits
non-zero naming the step that failed — 2 if it could not start, for example
because a tool it needs or \`${ROOT.manifest}\` is missing, and 3 (\`INCOMPLETE\`) if a
check could not be run at all, which this package can cause by holding a token
that ${stepRef(6)} requires and that names no service whose root is enclosed (a forged
timestamp gives this same result, so do not rely on its time), by listing a file whose path the script cannot hash as
Birdbrain does, though another check can fail on such a path (see **The Package
Hash** below), or, in a Shared Case package, by carrying a member chain with an
entry from a newer schema than the script reads.
A skipped check is never folded into its \`PASS\`.
Exit 2 is not a pass: a package with no \`${ROOT.manifest}\` fails verification.
It exits 4 (\`NO SIGNED ENTRY\`) when nothing failed and no entry is signed, which
is not a plain \`PASS\` either (see Trust model). It is
a convenience, not the authority: what makes this package checkable is that every
step below can be run by hand, which is what the rest of this document is for.

A package that encloses a signed selection reports the exhibits it deliberately
leaves out as a single counted line. Run \`sh ${ROOT.verifyScript} -v\` to
list them one by one.
Read ${stepRef('6a')} before you take its PASS to show that the authority signed a token.

## Manifest schema version

This package needs a verifier that reads manifest schema ${requiredSchemaVersion}. That is
the highest \`schemaVersion\` of any entry it encloses, in \`${ROOT.manifest}\`, in
\`${ROOT.exportEntry}\` and in any member or lineage chain. Birdbrain
${appVersion} wrote this package, and that build reads manifest schema up to
${readerSchemaVersion}.

The standalone verifier, \`birdbrain-verify\`, prints \`RESULT: VERIFIER TOO OLD\`
and exits 3 when it meets an entry from a newer schema than it reads. That
result is not a tamper finding and not a pass: the verifier makes no integrity
claim about the package either way. Builds of the verifier that read schema 2 or
below predate the result. They reject an entry from a newer schema as malformed
and print \`RESULT: FAIL\`, so on a package that needs schema 3 or above, a FAIL
from such a build does not show tampering.

Re-run with a verifier that reads manifest schema ${requiredSchemaVersion} or above.
\`birdbrain-verify\` is built from the Birdbrain source with
\`pnpm build:verifier\`, and reads manifest schema up to the
\`MANIFEST_SCHEMA_VERSION\` in that source's \`src/shared/constants.ts\`. Birdbrain
releases are published, each with its source, at ${GITHUB_RELEASES_URL}.

## Trust model (read first)

The signed \`${ROOT.manifest}\` is the **root of trust**. Every entry carries an
\`entryHash\`; entries are hash-linked (\`prevHash\` == the prior entry's
\`entryHash\`) and \`index\`-ordered. Entries with \`schemaVersion\` 2 or above
additionally carry an RSA \`signature\` over that hash.

**Not every entry is signed.** Per-entry signing was added after the chain
itself, so a case that predates it can contain \`schemaVersion\` 1 entries with
no \`signature\` field. They are legitimate, and they carry no signature of
their own, so ${stepRef(2)} does not apply to them. An entry with no signature whose
\`schemaVersion\` is any other value, or absent, fails the package. So does one
whose \`type\` is not ${UNSIGNED_TYPES_PROSE}: Birdbrain never wrote
any other type unsigned. List the entries that carry no signature, and those of
them that fail, with:

\`\`\`sh
if [ -e ${ROOT.manifest} ] && [ ! -s ${ROOT.manifest} ] &&
  jq -e '.type == "export" and .index == 0 and .prevHash == ""' ${ROOT.exportEntry} >/dev/null; then
  echo "${ROOT.manifest} holds no entries, so ${ROOT.exportEntry} decides"
else
  jq -rn 'def unsigned: (.signature // "") == "";
  [inputs] as $all
  | [$all[] | select(unsigned)] as $unsigned
  | [$unsigned[] | .index as $n | select(.schemaVersion != 1
      or (${UNSIGNED_TYPE_TEST} | not)
      or any($all[]; .index < $n and (unsigned | not)))] as $bad
  | ($unsigned[] | "unsigned: index \\(.index) \\(.type), schemaVersion \\(.schemaVersion)"),
    "\\(($all | length) - ($unsigned | length)) of \\($all | length) entries carry a signature",
    ($bad[] | "UNSIGNED ENTRY FAILS: index \\(.index)"),
    (if ($all | length) == 0 then error("the manifest holds no entries")
     elif ($bad | length) > 0 then error("an unsigned entry fails the package")
     else empty end)' ${ROOT.manifest}
fi
\`\`\`

The command exits non-zero when an unsigned entry fails the package, and when
\`${ROOT.manifest}\` holds no entries. The one exception is an empty
\`${ROOT.manifest}\` beside an \`${ROOT.exportEntry}\` that is an \`export\` entry
with \`index\` 0 and an empty \`prevHash\`: the command then prints that the
export entry decides (see **A Case that held no evidence** below).

**A chain in which no entry is signed.** Writing an unsigned entry needs no key.
So when the command above prints \`0 of\` a number of entries, anyone could have
written the chain, and the pages, URLs and times in it, and a match between
\`${ROOT.signingPublicKey}\` and the Operator's key says nothing about it. A Case
recorded before Birdbrain signed entries looks the same, and no check here tells
the two apart. When nothing else fails, the result is neither a failure nor a
plain PASS: \`${ROOT.verifyScript}\` prints \`NO SIGNED ENTRY\`, \`birdbrain-verify\`
prints \`RESULT: NO SIGNED ENTRY\`, and both exit 4. The result does not apply
when \`${ROOT.exportEntry}\` is present and verifies as described below: its
signature covers the \`entryHash\` of the last entry, and so the whole chain.

A chain may go v1 → v2 as the tool was upgraded. It must never go **back**: a
\`schemaVersion\` 1 entry appearing after a signed one fails the package, because
rewriting a signed entry as an unsigned one needs no private key. Birdbrain's
verifier rejects that; a hand check should too.

\`${ROOT.evidenceIndex}\` is an **unsigned convenience index**. Do not trust it on its
own. ${sentenceStart(stepRef(5))} checks the exhibit files against hashes in the chain, not in this
index. The index's rows for \`${ROOT.report}\`, \`${ROOT.certification}\` and
\`${ROOT.notes}\` match no signed entry of their own. Only the Package Hash that
\`${ROOT.exportEntry}\` signed covers them (see **The Package Hash** below).

The signing key belongs to the installation that wrote this package, and
\`${ROOT.signingPublicKey}\` is its public half. A signature shows that whoever held
the private key signed the entry. The Operator holds that key and can write a new
chain that passes every step here.

${KEY_COMPARISON}

A Timestamp Token is the one check that does not rest on the Operator, once you
have confirmed the authority's root by ${stepRef('6a')}: ${stepRef(6)} then shows the
authority saw an exhibit's Content Hash no later than the time in the token. It
dates that hash only, not the Manifest Entry or the chain around it. A
\`timestamp\` entry whose \`subject\` is \`entry\` dates an Entry Hash instead, and
with it the chain up to that entry: a receipt stamp dates a \`merge\` entry, in a
Shared Case, and a chain anchor dates any other entry. A token of either kind also
sets a limit the other way: an entry that follows it in the same chain was signed
no earlier than the time in the token (see ${stepRef('6d')}).

**Not every signed entry is signed by the enclosed key.** A case imported from a case
archive continues a chain the archive holds, and its \`import\` entry carries,
as \`sourcePublicKeyPem\`, the key of the installation whose chain it continues.
The rule is the same for every entry: it verifies under the key the first
\`import\` entry after it carries, or under \`${ROOT.signingPublicKey}\` when no
\`import\` entry follows it. So the entries before an \`import\` entry, back to
the previous one, verify under the key it carries, and the \`import\` entry
itself, signed by the installation that imported the case, verifies under the
next key along. ${sentenceStart(stepRef(2))} applies this rule, and \`${ROOT.certification}\` states
the key for each run of entries. A carried key is no more an independent anchor
than the enclosed one: it is part of an \`import\` entry, hashed and signed like
any other, so it is only as trustworthy as that entry's signature under the
next key, and in the end under \`${ROOT.signingPublicKey}\`.

\`${ROOT.exportEntry}\`, when present, is the **signed export entry for this very
package** — the one entry the bundled \`${ROOT.manifest}\` cannot contain, because
the manifest copy is sealed just before the entry is appended to the live case
manifest. Verify it exactly like a manifest line before using anything in it:
its \`signature\` with the ${stepRef(2)} recipe, its \`entryHash\` with the ${stepRef(3)}
recipe, and its \`prevHash\` must equal the \`entryHash\` of the **last line** of
\`${ROOT.manifest}\`. Its \`type\` must be \`export\`, its \`index\` must equal the
number of entries in \`${ROOT.manifest}\`, and its \`exportClass\` must not be
\`working-copy\`. A signed entry of another type passes the other checks when the
chain is cut off just before it. Once verified, its \`scope\` / \`captureIds\` fields are the
authoritative statement of what this package encloses: \`scope: "selection"\`
means the operator deliberately exported a subset, and \`captureIds\` lists
exactly the captures whose files are enclosed. The manifest still covers the
whole case — the chain is never sliced.

This block checks the \`type\`, \`exportClass\`, \`index\` and \`prevHash\`, and
compares the Package Hash:

\`\`\`sh
failed=0
# Whether the files the index lists are the ones whose Package Hash the entry signed.
package_hash_matches() {
  if ! files=$(jq -cSrn --slurpfile index ${ROOT.evidenceIndex} --slurpfile entry ${ROOT.exportEntry} \\
      '${VERIFY_RECIPES.packagedFilesFilter}'); then
    echo "PACKAGE HASH NOT COMPARED: jq failed on ${ROOT.exportEntry} or ${ROOT.evidenceIndex}"; return 1
  fi
  case "$files" in
    '['*) ;;
    *) echo "PACKAGE HASH NOT COMPARED: $files"; return 1 ;;
  esac
  # A missing tool leaves this empty, which is no hash to compare.
  if ! hashed=$(printf '%s' "$files" | sha256sum | cut -d' ' -f1) || [ -z "$hashed" ]; then
    echo "PACKAGE HASH NOT COMPARED: sha256sum printed no hash"; return 1
  fi
  if [ "$hashed" != "$(jq -r '.packageHash' ${ROOT.exportEntry})" ]; then
    echo "PACKAGE HASH MISMATCH: the list of files in ${ROOT.evidenceIndex} is not the one ${ROOT.exportEntry} signed"; return 1
  fi
}
if [ ! -e ${ROOT.manifest} ]; then
  echo "CHAIN MISSING: ${ROOT.manifest}"; failed=1
elif ! held=$(jq -n '[inputs | objects] | length' ${ROOT.manifest}); then
  echo "CHAIN UNREADABLE: ${ROOT.manifest}"; failed=1
# White space gives the file a size and no entry. Only a file of no size can be an empty chain.
elif [ "$held" = 0 ] && [ -s ${ROOT.manifest} ]; then
  echo "CHAIN EMPTY: ${ROOT.manifest} holds no entry"; failed=1
elif [ ! -s ${ROOT.exportEntry} ]; then
  echo "EXPORT ENTRY MISSING OR EMPTY: ${ROOT.exportEntry}"; failed=1
elif ! faults=$(jq -rn --slurpfile chain ${ROOT.manifest} '[inputs] as $read | $read[0] as $entry
    | if ($read | length) != 1 or ($entry | type) != "object" then "it is not one JSON object"
      else
        (if $entry.type != "export" then "its type is \\($entry.type), not export" else empty end),
        (if $entry.exportClass == "working-copy" then "it records a working copy" else empty end),
        (if $entry.index != ($chain | length)
          then "its index is \\($entry.index), and the manifest holds \\($chain | length) entries"
          else empty end),
        (if $entry.prevHash != (if ($chain | length) == 0 then "" else $chain[-1].entryHash end)
          then "its prevHash is not the entryHash of the last line of the manifest"
          else empty end)
      end' ${ROOT.exportEntry}); then
  echo "EXPORT ENTRY NOT CHECKED: jq failed on ${ROOT.exportEntry} or ${ROOT.manifest}"; failed=1
elif [ -n "$faults" ]; then
  echo "EXPORT ENTRY FAILS: $faults"; failed=1
elif [ "$held" != 0 ]; then
  echo "export entry follows the last line of ${ROOT.manifest}"
  if package_hash_matches; then
    echo "${ROOT.exportEntry} signed the list of files in ${ROOT.evidenceIndex}"
  else
    failed=1
  fi
# The rest is for an empty manifest: no member chain, nothing but plain files under
# ${LINEAGE_DIRECTORY}/, no exhibit and no file of one in the index, no signed scope, one Case
# named in both files, and the Package Hash.
elif ! others=$(find . -path './${memberChainPath('*')}' -o -path './${lineageChainPath('*', '*')}' \\
    -o -path './${LINEAGE_DIRECTORY}/*' ! -type f); then
  echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1
elif [ -n "$others" ]; then
  echo "CHAIN EMPTY: ${ROOT.manifest}, in a Shared Case package"; failed=1
elif ! listed=$(jq -rn '${VERIFY_RECIPES.indexedExhibitsFilter}' ${ROOT.evidenceIndex}); then
  echo "INDEX UNREADABLE: ${ROOT.evidenceIndex}"; failed=1
elif [ -n "$listed" ]; then
  echo "CHAIN EMPTY: ${ROOT.manifest}, but ${ROOT.evidenceIndex} lists $listed"; failed=1
elif ! enclosed=$(jq -rn '${VERIFY_RECIPES.indexedSubfolderFilter}' ${ROOT.evidenceIndex}); then
  echo "INDEX UNREADABLE: ${ROOT.evidenceIndex}"; failed=1
elif [ -n "$enclosed" ]; then
  echo "CHAIN EMPTY: ${ROOT.manifest}, but ${ROOT.evidenceIndex} lists files in a subfolder: $enclosed"; failed=1
elif ! stated=$(jq -rn --slurpfile index ${ROOT.evidenceIndex} --slurpfile entry ${ROOT.exportEntry} \\
    '${VERIFY_RECIPES.emptyCaseFilter}'); then
  echo "CASE NOT COMPARED: jq failed on ${ROOT.exportEntry} or ${ROOT.evidenceIndex}"; failed=1
else
  case "$stated" in
    '${VERIFY_RECIPES.emptyCaseStated}'*)
      if package_hash_matches; then
        echo "export entry is the first entry of the chain: the Case held no evidence at export. $stated"
      else
        failed=1
      fi ;;
    '${VERIFY_RECIPES.emptyCaseSelection}')
      echo "CHAIN EMPTY: ${ROOT.manifest}, but $stated"; failed=1 ;;
    '${VERIFY_RECIPES.emptyCaseScope}')
      echo "EXPORT ENTRY FAILS: $stated"; failed=1 ;;
    *) echo "CASE NOT NAMED: $stated"; failed=1 ;;
  esac
fi
[ "$failed" = 0 ]
\`\`\`

The block exits non-zero with a line that names each requirement the entry
fails, and when either file is missing. It prints \`CHAIN UNREADABLE\` for a
\`${ROOT.manifest}\` that \`jq\` fails on, and \`CHAIN EMPTY\` for one that has a size and
holds no JSON object. It does not check the \`signature\` or the
\`entryHash\`: run the recipes of ${stepRef(2, 3)} for those. When \`${ROOT.exportEntry}\`
is missing, the paragraphs on \`schemaVersion\` below say what its absence means.

**The Package Hash.** The block above also recomputes the Package Hash: the
SHA-256 of the \`artifacts\` list of \`${ROOT.evidenceIndex}\`, sorted by \`path\`
and written as canonical JSON. The export entry holds the signed value as its
\`packageHash\`. With ${stepRef(1)}, a match binds every file the index lists to the
signed entry, and nothing else binds \`${ROOT.report}\`,
\`${ROOT.certification}\` or \`${ROOT.notes}\`. It does not show that the folder
holds no other file. Apart from a member chain, a lineage chain or a token file,
no verifier reports a file that the index does not list.

The block prints \`PACKAGE HASH MISMATCH\` when the two differ: the list changed
after the export, or the entry was signed for another package. It prints
\`PACKAGE HASH NOT COMPARED\` when the \`packageHash\` is missing or malformed,
when the list is absent or a row of it is malformed, and when \`jq\` fails or
\`sha256sum\` is missing or prints nothing. Beside an empty \`${ROOT.manifest}\`, a list
that is absent or a row with no \`path\` prints \`INDEX UNREADABLE\` from an
earlier check instead. None of these is a pass.

A committed file keeps its own extension, so a path can hold any character.
\`jq\` writes U+007F in other bytes than Birdbrain does, and puts U+FFFD in place of
the second half of a character that stands alone, so the block does not hash a
list with either in a path: it prints \`PACKAGE HASH NOT COMPARED\` with that
reason. That alone does not show tampering. \`${ROOT.verifyScript}\` reports this one check as \`INCOMPLETE\`, and
\`birdbrain-verify\` compares the hash whatever a path holds. In the package of a
Case that held no evidence, Birdbrain writes no such path, and
\`${ROOT.verifyScript}\` fails it.

A line feed or a carriage return in the extension of a committed file can also
fail ${stepRef(1, 5)} of a package that nobody changed, because \`sha256sum\` reads
or prints such a path in another form. \`${ROOT.verifyScript}\` then ends in
\`FAIL\`. For such a package, a \`FAIL\` at those steps does not by itself show
tampering. \`birdbrain-verify\` reads both characters, so use its result.

**A Case that held no evidence.** Its package holds an empty \`${ROOT.manifest}\`,
and its export entry is the first entry of the chain, with \`index\` 0 and an
empty \`prevHash\`. The block above then prints that the Case held no evidence at
export, with the \`caseId\` and the \`timestamp\` of the signed entry. Compare both
with what you were told about the Case: \`${ROOT.evidenceIndex}\` is unsigned, and a
genuine package of another Case, or an earlier one of this Case, passes too.

For such a package, run ${stepRef(1)}, the block above, and the recipes of
${stepRef(2, 3)} with \`line=$(cat ${ROOT.exportEntry})\`, and stop there. The later
blocks have no entry to read. Five of them print \`CHAIN MISSING OR EMPTY\` and
exit non-zero on an empty \`${ROOT.manifest}\`, which is a failure for every other
package: the two in ${stepRef(5)} on exhibits of other kinds and on derived
files, the one in ${stepRef(6)} that reads token imprints, the one on receipt
stamps and chain anchors, and the one on \`merge\` heads. The block in "Shared
Case packages" that looks for chains with no signed entry prints nothing and
exits 0.

An empty \`${ROOT.manifest}\` also fails the package when \`${ROOT.exportEntry}\` is
absent, whatever version the index states, when the block above finds a member
chain, a lineage chain or an empty folder for one, and when \`${ROOT.evidenceIndex}\`
lists an exhibit, or a file in a subfolder, where Birdbrain puts every file of
an exhibit: entries were then removed from the chain. An export entry that
declares \`scope: "selection"\` shows the same, because Birdbrain exports no
selection of nothing. An entry that holds a \`scope\` of any other value, or
\`captureIds\` with no \`scope\`, fails too: Birdbrain writes neither for a whole
Case. The package fails as well when the \`caseId\` of the entry is absent
or is not the \`case.id\` of \`${ROOT.evidenceIndex}\`, because nothing
signed then says what this Case held, and when the Package Hash does not match,
because the entry was then signed for another package.

A package with **no** \`${ROOT.exportEntry}\` is not automatically an old one. The
only thing dating it is \`${ROOT.evidenceIndex}\`'s \`schemaVersion\`, which names the era
the package was sealed in:

\`\`\`sh
jq '.schemaVersion' ${ROOT.evidenceIndex}
\`\`\`

Read it as a number: \`2.0\` and \`2e0\` are both version 2. If it prints
\`null\`, a string, or anything that is not a positive whole number, the index
states no era and Birdbrain's verifier fails it as malformed. So does
\`${ROOT.verifyScript}\`, and so should a hand check: there is no stated era
for the leniency below to rest on, so an absent export entry cannot be excused
as an age. Birdbrain seals every package at version ${EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION} or above with an
export entry. So when the index states ${EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION} or above and the entry is
absent, either the file was removed or the index was changed: fail the package,
and accept no statement of its scope. Birdbrain's verifier and
\`${ROOT.verifyScript}\` both fail such a package; a hand check should too.

Below ${EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION} the version does not settle it. Packages that predate this file
were written at that version, and so were packages sealed with one, so an
absent entry is either an age or a removed file. Entries may also have been
removed from the end of the chain: with no export entry, a chain cut short with
its signatures kept can pass every step here. Verify the package as enclosing
every active capture, with no signed statement of its scope, and do not read
the version as dating it. The unsigned index cannot prove an era in either
direction: a version edited downward from ${EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION} reaches this same lenient
reading and looks exactly like a genuinely old package, so a version below ${EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION}
is a claim, not a date. What settles it is knowing which build sealed this one.

**A Shared Case package always has an export entry**, whatever version its index
states, because Birdbrain wrote export entries before it wrote Shared Cases. A
Shared Case package with no \`${ROOT.exportEntry}\` fails in Birdbrain's verifier
and in \`${ROOT.verifyScript}\`, and a block in Shared Case packages checks for it.

This threshold is fixed at ${EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION}. Later index versions raise
\`schemaVersion\` as the index gains fields, and they stay above it, so a
package sealed at ${EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION} is never re-admitted to the lenient reading by a
newer Birdbrain.

**What the programmatic/binary verifier does vs. this runbook:** the binary
checks timestamp tokens **structurally only** (the token's message imprint binds
the capture's content hash, and the \`.tst\` bytes match the signed manifest
token). It does **not** verify the TSA's Cryptographic Message Syntax (CMS)
signature. That canonical check is ${stepRef(6)}'s \`openssl ts -verify\`. A binary PASS therefore means *integrity +
internal consistency*, **not** timestamp authenticity — this runbook's
\`openssl ts -verify\` is what proves the TSA actually signed the imprint.

## Package contents

| File | Role |
|---|---|
| \`${ROOT.manifest}\` | The Manifest: hash-linked entries, each signed except those older than per-entry signing (root of trust) |
| \`${ROOT.signingPublicKey}\` | RSA public key for the per-entry signatures, except those of entries before an \`import\` entry, which verify under the key the first \`import\` after them carries (see ${stepRef(2)}) |
| \`${ROOT.verifyScript}\` | The steps below as a runnable script (see above) |
${ROOT_FILE_ROWS}
| \`${ROOT.tsaIntermediates}\` | Responder + intermediate certs lifted from the tokens (chain-building only, never trusted on their own) |
| \`${capturePagePath('{captureId}')}\` | Captured content (hashed as \`contentHash\`) |
| \`${screenshotPath('{sha256}')}\` | Captured screenshot (hashed as \`screenshotHash\`) |
| \`${transactionRecordPath('{sha256}')}\` | Transaction Record: the HTTP exchanges the browser handed over, as WARC records, with four credential header values replaced (see ${stepRef(5)}); the entry's \`inventory\` accounts for any exchange it lacks or holds in part (hashed as \`transactionRecordHash\`, enclosed only for an entry that carries one) |
| \`${pdfPath('{sha256}')}\` | The page as a PDF (hashed as \`pdfHash\`, enclosed only for an entry that carries one) |
| \`attachments/\`, \`images/\`, \`documents/\` | Committed exhibits of other kinds, one file per exhibit named \`{exhibitId}\` plus its stored extension (hashed as the \`exhibit\` entry's \`contentHash\`) |
| \`{exhibit directory}/{exhibitId}_{suffix}\` | Derived files, enclosed beside the exhibit they were computed from — a capture's thumbnail sits in \`${CAPTURE_PACKAGE_DIRECTORY}/\` (hashed as the \`derivation\` entry's \`outputHash\`) |
| \`${TIMESTAMP_PACKAGE_DIRECTORY}/*.tst\` | RFC 3161 tokens, when present (see ${stepRef('6c')} on their encoding) |
| \`${ROOT.evidenceIndex}\` | Unsigned index (reconcile, do not trust) |
| \`${ROOT.exportEntry}\` | Signed export entry for this package — scope of the enclosed captures (absent only from packages whose \`${ROOT.evidenceIndex}\` states a \`schemaVersion\` below ${EXPORT_ENTRY_REQUIRED_SCHEMA_VERSION}; see Trust model) |
| \`${ROOT.report}\`, \`${ROOT.certification}\`, \`${ROOT.notes}\` (when present), \`${ROOT.verifyRunbook}\` | Documents with no signed entry of their own. ${sentenceStart(stepRef(1))} checks only those the unsigned index lists, and only against that index. Only the Package Hash in \`${ROOT.exportEntry}\` binds them (see Trust model) |
| \`${memberChainPath('{installationId}')}\` | Another member's signed chain, present only in a Shared Case package (see Shared Case packages) |
| \`${lineageChainPath('{sourceCaseId}', '{installationId}')}\` | A member chain of the Case this one was forked from, present only in a fork's package |

${runbookHeading(1)}

\`sha256sum\` each artifact and compare to \`${ROOT.evidenceIndex}\`. This only proves the
files match the **untrusted** index — the authoritative content bind is ${stepRef(5)}.

\`\`\`sh
jq -r '${VERIFY_RECIPES.indexCheckFilter}' ${ROOT.evidenceIndex} | sha256sum -c -
\`\`\`

${runbookHeading(2)}

For a **signed** manifest entry, verify its RSA signature under the key that
signed it: the \`sourcePublicKeyPem\` of the first \`import\` entry after it, or
\`${ROOT.signingPublicKey}\` when no \`import\` entry follows it (see Trust
model). The signature is over the **bare \`entryHash\` hex string** with **no
trailing newline** — a stray newline makes verification fail spuriously.
Skip an entry with no \`signature\` field only when its \`schemaVersion\` is 1 and
its \`type\` is ${UNSIGNED_TYPES_PROSE} (see Trust model). At 2 or above a
missing signature fails the package, and so it does at any other value or with
no \`schemaVersion\` at all. \`${ROOT.verifyScript}\` applies the same rule and names
the entry.

\`\`\`sh
# Pick an entry (e.g. the first line):
line=$(sed -n '1p' ${ROOT.manifest})
# The key it verifies under; -j writes the carried key byte for byte.
n=$(echo "$line" | jq -r '.index')
jq -jn --argjson n "$n" \\
  'first(inputs | select(.type == "import" and .index > $n) | .sourcePublicKeyPem) // empty' \\
  ${ROOT.manifest} > entry-key.pem
[ -s entry-key.pem ] || cp ${ROOT.signingPublicKey} entry-key.pem
sha256sum entry-key.pem   # the fingerprint ${ROOT.certification} states for this entry's key
printf %s "$(echo "$line" | jq -r '.entryHash')" > entryhash.txt   # NO newline
echo "$line" | jq -r '.signature' | base64 -d > sig.bin
openssl dgst -sha256 -verify entry-key.pem -signature sig.bin entryhash.txt
# => "Verified OK"
\`\`\`

${runbookHeading(3)}

\`sha256sum\` + \`openssl\` alone cannot detect a body-field edit that left
\`entryHash\`/\`signature\` intact. Recompute \`entryHash\` from the entry body:
strip \`entryHash\` and \`signature\`, canonicalize, and hash.

\`\`\`sh
echo "$line" | ${VERIFY_RECIPES.canonicalEntryBody} | sha256sum
# compare the hex to: echo "$line" | jq -r '.entryHash'
\`\`\`

The program prints the entry body as Birdbrain hashed it, but for the case that
the next paragraph names: keys sorted, no white space, and U+007F, the delete
character, as it is. \`jq\` alone prints that character as \`\\u007f\`, so \`jq -cS\`
gives another hash for a sound entry that holds one. A web server can send one in
a response header, and the signed entry keeps it.

**An entry that \`jq\` cannot recompute.** A string value can hold half of a
surrogate pair, which the entry shows as an escape from \`\\ud800\` to \`\\udfff\`
with no partner. Birdbrain hashes the escape. \`jq\` puts U+FFFD in place of a
second half, from \`\\udc00\` up, so this step gives another hash. It refuses an entry
that holds a first half, so other steps that read the entry can fail too.
\`${ROOT.verifyScript}\` ends in \`FAIL\` in both cases, also when nobody changed the
package. For such an entry, a \`FAIL\` does not by itself show tampering.
\`birdbrain-verify\` hashes the escape, so use its result.

**Where a hand recompute can differ from Birdbrain's.** Manifest keys are fixed
ASCII, so \`jq\`'s codepoint key sort matches Birdbrain's. With another tool or
another command, two things can differ: (a) string **escaping** of non-ASCII and
control characters in values like \`url\`, \`headers\` and \`operatorName\`, and (b)
**number formatting** of \`index\` and \`sizeBytes\`. The program above writes minimal
integer forms and UTF-8 literals, as Birdbrain does, but for half of a surrogate
pair. If a hand recompute disagrees, look here first.

${runbookHeading(4)}

Confirm each entry's \`prevHash\` equals the prior entry's \`entryHash\`, and
\`index\` increments from 0.

\`\`\`sh
jq -r '"\\(.index) \\(.prevHash) \\(.entryHash)"' ${ROOT.manifest}
\`\`\`

${runbookHeading(5)}

For each \`type: "capture"\` entry, confirm the actual captured bytes match the
hash **inside that signed entry** (NOT the value in \`${ROOT.evidenceIndex}\`): the
page, the screenshot, the Transaction Record and the PDF. Without this you could
verify a pristine signed chain yet never confirm the captured bytes are the ones
it attests.

**Selection-scoped packages:** if a **verified** \`${ROOT.exportEntry}\` (see
Trust model) carries \`scope: "selection"\`, only the exhibits listed in its
\`captureIds\` are enclosed — run this step for those and expect the others
absent. That field carries exhibit ids of every kind: a capture's exhibit id IS
its capture id, so one list scopes the whole package. Only the signed entry can
account for an absent exhibit; never accept that explanation from
\`${ROOT.evidenceIndex}\` or the report.
Without a verified selection scope, every capture entry with no later
\`deletion\` entry must be present and must match. An **absent**
\`${ROOT.exportEntry}\` is not a verified whole-case scope: run the era check in
Trust model before reading it as one.

\`\`\`sh
# Content:
failed=0
id=$(echo "$line" | jq -r '.captureId')
want=$(echo "$line" | jq -r '.contentHash // empty')
if [ -z "$want" ]; then
  echo "CONTENT MISMATCH: no expected hash"; failed=1
else
  got=$(sha256sum "${capturePagePath('$id')}" | cut -d' ' -f1)
  [ "$want" = "$got" ] && echo "content OK" || { echo "CONTENT MISMATCH"; failed=1; }
fi

# Screenshot (if the entry has screenshotHash; the file is named by that hash):
shot=$(echo "$line" | jq -r '.screenshotHash // empty')
if [ -n "$shot" ]; then
  got=$(sha256sum "${screenshotPath('$shot')}" | cut -d' ' -f1)
  [ "$shot" = "$got" ] && echo "screenshot OK" || { echo "SCREENSHOT MISMATCH"; failed=1; }
fi

# Transaction Record and PDF, by the screenshot's rule:
record=$(echo "$line" | jq -r '.transactionRecordHash // empty')
if [ -n "$record" ]; then
  got=$(sha256sum "${transactionRecordPath('$record')}" | cut -d' ' -f1)
  [ "$record" = "$got" ] && echo "transaction record OK" || { echo "TRANSACTION RECORD MISMATCH"; failed=1; }
fi
pdf=$(echo "$line" | jq -r '.pdfHash // empty')
if [ -n "$pdf" ]; then
  got=$(sha256sum "${pdfPath('$pdf')}" | cut -d' ' -f1)
  [ "$pdf" = "$got" ] && echo "pdf OK" || { echo "PDF MISMATCH"; failed=1; }
fi

# Non-zero if any file above differs from its signed hash:
[ "$failed" = 0 ]
\`\`\`

Each block in this step prints a line for every file it checks, and exits
non-zero if any of them differs from its signed hash. The content block also
exits non-zero when \`$line\` holds no \`contentHash\`, as in a shell where
${stepRef(2)} did not set it.

An entry with no \`screenshotHash\`, \`transactionRecordHash\` or \`pdfHash\`
anchors no such file, so there is nothing to check for it, and Birdbrain
encloses no Transaction Record or PDF for an entry that lacks its hash. An
entry that carries one anchors the file that hash names: a missing file, or one
whose hash differs, fails the package, as a changed page does.

**What the Transaction Record holds of credentials.** Before Birdbrain writes a
Transaction Record, it replaces the values of four headers, \`Cookie\`,
\`Set-Cookie\`, \`Authorization\` and \`Proxy-Authorization\`, with a marker. The
headers are present, their values are not. The capture entry's
\`inventory.transactionRecord.replacedHeaders\` names each header whose value
was replaced, and Birdbrain's verifier quotes that list. A token anywhere else
stays in the record: in a URL, in a response body, in any other header, and in
a request body of a \`background\` record, the record a \`background\` Capture
made, which a Duplicate of that Capture carries byte for byte.
${holdsPassiveCapture ? PASSIVE_CAPTURE_PARAGRAPH : ''}${
    holdsCompanionCapture ? COMPANION_CAPTURE_PARAGRAPH : ''
  }
**Exhibits of other kinds.** A capture is one kind of exhibit; an attachment,
image or document committed to the case is another, and each has its own signed
\`exhibit\` entry carrying an exhibit number, the path the tool stores it at and
its \`contentHash\`. The package encloses those bytes at the part of that path
inside the case directory — drop the leading case-id segment — so
\`{caseId}/documents/{exhibitId}.pdf\` is enclosed as
\`documents/{exhibitId}.pdf\`. Deleted and out-of-selection exhibits are
expected absent on exactly the same terms as captures.

\`\`\`sh
list=$(mktemp)
failed=0
if [ ! -e ${ROOT.manifest} ]; then
  echo "CHAIN MISSING OR EMPTY: ${ROOT.manifest}"; failed=1
elif ! jq -c 'select(.type == "exhibit")' ${ROOT.manifest} >"$list"; then
  echo "CHAIN UNREADABLE: ${ROOT.manifest}"; failed=1
elif ! jq -en 'any(inputs; type == "object")' ${ROOT.manifest} >/dev/null; then
  echo "CHAIN MISSING OR EMPTY: ${ROOT.manifest}"; failed=1
fi
# Read from a file, not a pipe: a pipeline's status is its last command's, which drops
# jq's, and sh and bash run a piped loop in a subshell, which drops the loop's flag.
while IFS= read -r ex; do
  rel=$(printf '%s' "$ex" | jq -r '.path' | cut -d/ -f2-)
  num=$(printf '%s' "$ex" | jq -r '.exhibitNumber')
  want=$(printf '%s' "$ex" | jq -r '.contentHash')
  got=$(sha256sum "$rel" | cut -d' ' -f1)
  [ "$want" = "$got" ] && echo "exhibit $num OK" || { echo "EXHIBIT $num MISMATCH"; failed=1; }
done <"$list"
rm -f "$list"
[ "$failed" = 0 ]
\`\`\`

**Derived files.** A derived file is bytes the tool computed FROM an exhibit —
a thumbnail, extracted text, document metadata — anchored by its own
\`derivation\` entry naming the parent exhibit, the derivation, the output path
and the output hash. It carries no exhibit number of its own: it is cited by its
parent and its derivation. The package encloses it beside its parent, under the
parent's directory.

Bind it by the entry that names THAT parent and THAT path, never by an entry's
position in the file: an index says where an entry sits, not what it is about.

\`\`\`sh
list=$(mktemp)
failed=0
if [ ! -e ${ROOT.manifest} ]; then
  echo "CHAIN MISSING OR EMPTY: ${ROOT.manifest}"; failed=1
elif ! jq -c 'select(.type == "derivation")' ${ROOT.manifest} >"$list"; then
  echo "CHAIN UNREADABLE: ${ROOT.manifest}"; failed=1
elif ! jq -en 'any(inputs; type == "object")' ${ROOT.manifest} >/dev/null; then
  echo "CHAIN MISSING OR EMPTY: ${ROOT.manifest}"; failed=1
fi
while IFS= read -r d; do
  parent=$(printf '%s' "$d" | jq -r '.parentExhibitId')
  ppath=$(jq -rn --arg p "$parent" \\
    'first(inputs | select(.type == "exhibit" and .exhibitId == $p) | .path) // empty' \\
    ${ROOT.manifest})
  if [ -n "$ppath" ]; then dir=$(dirname "$(printf '%s' "$ppath" | cut -d/ -f2-)"); else dir=${CAPTURE_PACKAGE_DIRECTORY}; fi
  rel="$dir/$(basename "$(printf '%s' "$d" | jq -r '.outputPath')")"
  want=$(printf '%s' "$d" | jq -r '.outputHash')
  got=$(sha256sum "$rel" | cut -d' ' -f1)
  [ "$want" = "$got" ] && echo "derived $rel OK" || { echo "DERIVED FILE MISMATCH: $rel"; failed=1; }
done <"$list"
rm -f "$list"
[ "$failed" = 0 ]
\`\`\`

Both blocks above also exit non-zero when \`${ROOT.manifest}\` is missing or
holds no JSON object, printing \`CHAIN MISSING OR EMPTY\`, and when \`jq\` fails
on it, printing \`CHAIN UNREADABLE\`.

${runbookHeading(6)}

**Birdbrain's verifier does not do this step**: it checks each token's imprint,
not the authority's signature. Verify each RFC 3161 token's CMS signature up to
an independently trusted root.

**6a. Confirm each root before using it.** A package holds a root for each
service that Birdbrain knows and a token in its chains names. Each file is a
convenience copy; anyone who can rewrite the package can swap it. It becomes an
anchor only once you have checked its fingerprint against a source outside the
package: the service's published value, or the same root already in your operating
system's trust store.

| Service | File | SHA-256 fingerprint of the root |
|---|---|---|
${FINGERPRINT_ROWS}

This table came with the package too, so compare its values as well. The block
prints the fingerprint of the first certificate in each file. Every tool that reads
the file as \`-CAfile\` trusts all the certificates in it, so a file that holds more
than one is a failure, and so is another fingerprint:

\`\`\`sh
tmp=$(mktemp -d)
failed=0
for root in ${ROOT_FILE_NAMES}; do
  [ -e "$root" ] || continue
  count=$(grep -c -e '-----BEGIN ' "$root") || :
  if [ "$count" != 1 ]; then
    echo "ROOT FAIL: $root holds $count certificates, not one"; failed=1
  elif openssl x509 -in "$root" -out "$tmp/$root"; then
    echo "$root"
    openssl x509 -in "$tmp/$root" -noout -subject -issuer -fingerprint -sha256
  else
    echo "ROOT FAIL: $root could not be read as a certificate"; failed=1
  fi
done
rm -rf "$tmp"
[ "$failed" = 0 ]
# subject and issuer must be identical (self-signed); fingerprint must match above
\`\`\`

Birdbrain's tools can check timestamps of the services in this table. A service
listed here did not necessarily sign a token in this package. When a file is
absent, no token in the chains names that service, or the file is missing from this
copy; ${stepRef(1)} fails if \`${ROOT.evidenceIndex}\` still lists it. Never use
\`${ROOT.tsaIntermediates}\` as \`-CAfile\` — those certificates came
out of the tokens being checked, so trusting them proves nothing.

**6b. Verify each token.** Take the list from the signed manifest, not from
\`ls ${TIMESTAMP_PACKAGE_DIRECTORY}/\`: every token is also carried base64-encoded in its own signed
entry (\`jq -r '${VERIFY_RECIPES.signedTokenFilter} | "\\(.captureContentHash) \\(.tsaToken)"' ${ROOT.manifest}\`),
so a \`.tst\` deleted from the package is visible there and invisible in a
directory listing. Walk the exhibits ${stepRef(5)} still requires present — captures
and committed exhibits of every other kind alike, active, and inside the
selection if one is declared — and look up each one's token by
its \`contentHash\`. An entry can name a hash that its token does not attest, so
read each token's own message imprint, in manifest order, and use the first
token whose imprint is that hash. This block does that for one \`contentHash\`,
in each chain the package holds. Another member's exhibit has its tokens in that
member's chain, \`${memberChainPath('{installationId}')}\`, or, when the Case was
forked, in \`${lineageChainPath('{sourceCaseId}', '{installationId}')}\`. Save the
block to a file outside the package and run \`sh <file>\` in the package
directory. Do not paste it at a prompt: zsh rewrites part of it there, and can
then report a sound token as unreadable:

\`\`\`sh
${VERIFY_RECIPES.tokenImprint}
hash=<contentHash>
chains=$(mktemp)
list=$(mktemp)
token=$(mktemp)
parsed=$(mktemp)
failed=0
named=0
attested=0
[ -e ${ROOT.manifest} ] || { echo "CHAIN MISSING OR EMPTY: ${ROOT.manifest}"; failed=1; }
# find lists the chains, because some shells stop at a file pattern that matches nothing.
{ echo ${ROOT.manifest} &&
  find . -path './${memberChainPath('*')}' -o -path './${lineageChainPath('*', '*')}'; } >"$chains" ||
  { echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1; }
while IFS= read -r chain; do
  chain=\${chain#./}
  [ -e "$chain" ] || continue
  if ! jq -c --arg h "$hash" '${VERIFY_RECIPES.signedTokenFilter}
    | select(.captureContentHash == $h)' "$chain" >"$list"; then
    echo "CHAIN UNREADABLE: $chain"; failed=1; : >"$list"
  elif [ "$chain" = ${ROOT.manifest} ] &&
    ! jq -en 'any(inputs; type == "object")' "$chain" >/dev/null; then
    echo "CHAIN MISSING OR EMPTY: $chain"; failed=1
  fi
  found=''
  while [ -z "$found" ] && IFS= read -r stamp; do
    named=$((named + 1))
    # A token that does not decode or parse is passed over, like one that attests something else.
    # White space and control characters come out of the token, as they do in ${ROOT.verifyScript}.
    printf '%s' "$stamp" | jq -r '[.tsaToken | explode[] | select(. > 32)] | implode' |
      openssl base64 -d -A >"$token" 2>/dev/null || : >"$token"
    if imprint=$(token_imprint "$token" "$parsed") && [ "$imprint" = "$hash" ]; then
      found=$(printf '%s' "$stamp" | jq -r '.index')
      attested=1
      echo "$chain entry $found attests $hash; its token has SHA-256 $(sha256sum "$token" | cut -d' ' -f1)"
    fi
  done <"$list"
done <"$chains"
if [ "$failed" = 0 ] && [ "$attested" = 0 ]; then
  failed=1
  if [ "$named" = 0 ]; then
    echo "no signed token names $hash"
  else
    echo "NO TOKEN ATTESTS $hash: $named signed token(s) name it"
  fi
fi
rm -f "$chains" "$list" "$token" "$parsed"
[ "$failed" = 0 ]
\`\`\`

The enclosed file is the one with a SHA-256 the block prints
(\`sha256sum ${timestampTokenPath('*')}\`): no enclosed file with those bytes is a
failure, not an absence of work, even when a deleted capture shares that hash.
A package encloses one token for each content hash. When members of a Shared
Case each recorded and stamped the same bytes, the block prints a line for each
of their chains, and it is a failure only when no enclosed file has any of the
printed SHA-256 values.
A content hash with signed tokens of which none has that hash as its imprint is
a failure too, and the block prints \`NO TOKEN ATTESTS\`. When it prints \`no signed
token names\`, the package makes no trusted-time claim for that exhibit, which is
not a failure of the package, although the block still exits non-zero.
When it prints \`CHAINS NOT LISTED\`, \`find\` did not read the whole package or the
list could not be written, so a chain can be missing from the result: correct
that and run the block again.
When two exhibits share a Content Hash, this step checks only the first signed
token whose imprint is that hash, by hand and in \`${ROOT.verifyScript}\`: a later one
is not verified. In a Shared Case that one is the enclosed token, and another
chain's token over the same hash is not verified.
A token the block passes over, or that no such exhibit leads you to, is expected
absent, as a deleted capture's page and screenshot are in ${stepRef(5)}.

The \`.tst\` files are bare RFC 3161 tokens, each a \`TimeStampToken\`, not full
\`TimeStampResp\` structures, so \`-token_in\` is required — without it OpenSSL
reports an ASN.1 error, not a verdict.

The block below checks one such file. It reads which service the token names, takes
the enclosed root of that service, compares it with the fingerprint ${stepRef('6a')}
prints, and runs \`openssl ts -verify\`. It needs OpenSSL 1.1.1 or later, or LibreSSL
3.6 or later. macOS can ship an older LibreSSL, under which the block can print \`NOT
FULLY CHECKED\` for a sound token. Save it to a file outside the package and run
\`sh <file>\` in the package directory, as above:

\`\`\`sh
${VERIFY_RECIPES.tokenCheck}
# For a token that names no service of ${stepRef('6a')}: the path of a root file you keep outside
# the package.
own_root=
tmp=$(mktemp -d)
status=0
check_token ${timestampTokenPath('<token>')} <contentHash> || status=$?
case "$status" in
0) echo "TOKEN OK: $token_service, $token_root" ;;
3) echo "NOT FULLY CHECKED: $token_why" ;;
*) echo "TOKEN FAIL: \${token_why:-the token does not verify to $token_root}" ;;
esac
[ -z "$root_problem" ] || { echo "ROOT FAIL: $root_problem"; status=1; }
rm -rf "$tmp"
(exit "$status")
\`\`\`

A token whose imprint matches the content hash but whose TSA signature is invalid
(a forged token) PASSES the binary's structural check and is caught **only**
here. That is why this runbook's \`openssl ts -verify\` — not the binary — is the
check that shows the authority signed the token.

A token whose signer is named by a key identifier, and not by issuer and serial
number, is one that \`openssl ts\` cannot check against any root. The block still
reads its names. It prints \`NOT FULLY CHECKED\` when they name no service of
${stepRef('6a')}, and \`TOKEN FAIL\` when they name one.

**Three results.** A token that verifies to the enclosed root of the service it
names passes. A token that names a service whose root is enclosed, and does not
verify to it, fails, and so does a token whose own signature does not hold. A token
that names any other service is not fully checked. That is no pass and no sign of
tampering. The name is the token's own statement: a forged token can name a service
this package has no root for, and so get this result instead of a failure. To settle
it, obtain that service's root, set \`own_root\` to it and run the block again. A root
shows only that this service signed. Use it only if you have a reason outside this
package to trust the service, and never take the root or its address from the
package. The block exits 1 on a failure and 3 when the token is not fully checked.

A token that names a service of ${stepRef('6a')} whose file is missing or is not that root
is not fully checked either. The file is a failure of its own, because Birdbrain
encloses it with such a token, and the block prints \`ROOT FAIL\` for it.

A Shared Case package can also carry **receipt stamps**: \`timestamp\` entries
with \`subject\` set to \`entry\` that name a \`merge\` entry, which the binary
reports as \`merge <n> receipt timestamp\`, and any later one over the same \`merge\`
as \`merge <n> receipt timestamp, entry <index>\`. Each binds the \`entryHash\` of that
\`merge\` entry, not a content hash, and states that the authority saw that hash
at the time in the token. Because an Entry Hash covers the entry's \`prevHash\`
and a \`merge\` names the head it received from each member, the receipt bounds
the time by which the writer of that chain held every entry before the
\`merge\` and every entry up to each named head. It is not a trusted time for any
Exhibit, it does not say when anything was captured, and it does not say the
writer held those entries no earlier.

A package can also carry **chain anchors**: the same kind of entry over an entry
that is not a \`merge\`, which the binary reports as \`chain anchor <n>\`. Because
an Entry Hash covers the entry's \`prevHash\`, a chain anchor whose token verifies
to a root you checked shows that the entry it names, and every entry before it in
that chain, existed by the time in the token. It is not a trusted time for any
Exhibit, and it does not show by when the entries after the one it names existed.
An entry that follows the chain anchor itself was signed no earlier than that time
(see ${stepRef('6d')}).

Several tokens can stamp one entry. The binary then says in each row which of them
states the earliest time, and it adds a note where their times lie far apart or
where a token states an earlier time than one already in the chain. A note is no
failure, because a late request and a wrong clock can both cause it.
\`${ROOT.verifyScript}\` checks each token and compares no times.

The token of either sits only in the signed line, with no \`.tst\` file, so decode
it from there and verify it over the named entry's \`entryHash\`. Each names an
earlier entry of the chain it sits in, so look that entry up in the same file,
for \`${ROOT.manifest}\` and for every member and lineage chain alike:

\`\`\`sh
${VERIFY_RECIPES.tokenCheck}
# For a token that names no service of ${stepRef('6a')}: the path of a root file you keep outside
# the package.
own_root=
tmp=$(mktemp -d)
receipt=$(mktemp)
chains=$(mktemp)
list=$(mktemp)
owners=$(mktemp)
failed=0
unchecked=0
[ -e ${ROOT.manifest} ] || { echo "CHAIN MISSING OR EMPTY: ${ROOT.manifest}"; failed=1; }
# find lists the chains, because some shells stop at a file pattern that matches nothing.
{ echo ${ROOT.manifest} &&
  find . -path './${memberChainPath('*')}' -o -path './${lineageChainPath('*', '*')}'; } >"$chains" ||
  { echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1; }
while IFS= read -r chain; do
  chain=\${chain#./}
  [ -e "$chain" ] || continue
  # A member who has written nothing holds an empty chain, which passes; the package's own
  # chain must hold an entry.
  if ! jq -c '${VERIFY_RECIPES.entryStampFilter}' "$chain" >"$list"; then
    echo "CHAIN UNREADABLE: $chain"; failed=1
  elif [ "$chain" = ${ROOT.manifest} ] &&
    ! jq -en 'any(inputs; type == "object")' "$chain" >/dev/null; then
    echo "CHAIN MISSING OR EMPTY: $chain"; failed=1
  fi
  # Read from a file, not a pipe: a pipeline's status is its last command's, which drops
  # jq's, and sh and bash run a piped loop in a subshell, which drops the loop's flag.
  while IFS= read -r r; do
    hash=$(printf '%s' "$r" | jq -r '.captureContentHash')
    at=$(printf '%s' "$r" | jq -r '.index')
    named=$(jq -rn --arg h "$hash" --argjson at "$at" 'first(inputs
      | select(.entryHash == $h and .index < $at)
      | if .type == "merge" then "merge #\\(.index)" else "entry #\\(.index)" end) // empty' "$chain")
    if [ -z "$named" ]; then
      echo "STAMP NAMES NO ENTRY: entry $at of $chain"
      failed=1
      continue
    fi
    if [ "$(printf '%s' "$r" | jq 'has("tsaToken")')" != true ]; then
      echo "STAMP HAS NO TOKEN: entry $at of $chain"
      failed=1
      continue
    fi
    case "$named" in
    merge*) kind=receipt failure='RECEIPT FAIL' ;;
    *) kind='chain anchor' failure='CHAIN ANCHOR FAIL' ;;
    esac
    printf '%s' "$r" | jq -r '.tsaToken' | openssl base64 -d -A >"$receipt" || : >"$receipt"
    result=0
    check_token "$receipt" "$hash" || result=$?
    case "$result" in
    0) echo "$kind OK: $named of $chain, $token_service, $token_root" ;;
    3) echo "NOT FULLY CHECKED: $named of $chain, entry $at: $token_why"; unchecked=1 ;;
    *) echo "$failure: $named of $chain\${token_why:+, $token_why}"; failed=1 ;;
    esac
    [ -z "$root_problem" ] || { echo "ROOT FAIL: $root_problem"; failed=1; }
  done <"$list"
done <"$chains"
# The chain that holds the roster: ${ROOT.manifest}, unless its entries since its last import
# hold no member-add. Then it is the member chain whose first such entry names its own member
# the Owner, once a merge in ${ROOT.manifest} names that chain at or past that entry.
segment=$(jq -rs 'map(objects) | (map(select(.type == "import") | .index) | max // 0) as $cut
  | [.[] | select(.index >= $cut)]
  | if any(.[]; .type == "member-add") then "roster"
    elif any(.[]; ${SHARED_CASE_TYPE_TEST}
      or (.type == "exhibit" and .memberCode != null)) then "member" else "none" end' \\
  ${ROOT.manifest} 2>/dev/null)
claims=0
unread=0
if [ "$segment" = member ] || [ "$segment" = none ]; then
  while IFS= read -r chain; do
    chain=\${chain#./}
    case "$chain" in ${ROOT.manifest} | ${LINEAGE_DIRECTORY}/*) continue ;; esac
    [ -e "$chain" ] || continue
    claim=$(jq -rs --arg chain "$chain" 'map(objects)
      | (map(select(.type == "import") | .index) | max // 0) as $cut
      | first(.[] | select(.index >= $cut and .type == "member-add"))
      | select(.role == "owner" and (.memberPublicKeyPem | type) == "string"
        and (.index | type) == "number"
        and "${memberChainPath('\\(.memberInstallationId)')}" == $chain)
      | "\\(.index) \\(.memberInstallationId)"' "$chain" 2>/dev/null) || { unread=1; continue; }
    [ -n "$claim" ] || continue
    claims=$((claims + 1))
    if [ "$(jq -s --arg id "\${claim#* }" --argjson at "\${claim%% *}" '[.[] | objects
      | select(.type == "merge") | .heads[]? | objects | select(.installationId == $id)
      | .index | numbers] | (max // -1) >= $at' ${ROOT.manifest})" = true ]; then
      echo "$chain" >>"$owners"
    else
      echo "OWNER CHAIN NOT ANCHORED: $chain"; failed=1
    fi
  done <"$chains"
  [ "$claims" -le 1 ] || { echo "OWNER CLAIMED BY $claims CHAINS"; failed=1; }
  # A member's chain names no roster, so one it can read must claim the Owner.
  if [ "$segment" = member ] && [ "$claims" = 0 ] && [ "$unread" = 0 ]; then
    echo "OWNER CHAIN MISSING: ${ROOT.manifest} is a member's chain"; failed=1
  fi
fi
[ -s "$owners" ] || echo ${ROOT.manifest} >"$owners"
while IFS= read -r owner; do
  # In a package a member exported, ${ROOT.manifest} is the chain of the member whose key
  # ${ROOT.signingPublicKey} is.
  if [ "$owner" = ${ROOT.manifest} ]; then exporter=; else exporter=$(cat ${ROOT.signingPublicKey}); fi
  # A key compares as ${ROOT.verifyScript} compares it: CRLF read as LF, blank ends trimmed.
  if jq -rs --arg exporter "$exporter" 'def blank: . == 32 or (. >= 9 and . <= 13) or . == 160
      or . == 5760 or (. >= 8192 and . <= 8202) or . == 8232 or . == 8233 or . == 8239
      or . == 8287 or . == 12288 or . == 65279;
    def key: split("\\r\\n") | join("\\n") | explode as $c
      | [range(0; $c | length) | select($c[.] | blank | not)] as $k
      | if ($k | length) == 0 then "" else $c[$k[0]:$k[-1] + 1] | implode end;
    map(objects) as $chain
    | ([$chain[] | select(.type == "import")] | sort_by(.index)) as $imports
    | [range(0; ($imports | length) + 1) as $k
      | (if $k == 0 then 0 else $imports[$k - 1].index end) as $from
      | $imports[$k] as $import
      | [$chain[] | select(.index >= $from and ($import == null or .index < $import.index))] as $case
      | $case[] | select(.type == "member-add" and .role != "owner") | . as $add
      | ([$case[] | select(.type == "member-revoke" and .index > $add.index
          and .memberInstallationId == $add.memberInstallationId)] | first) as $revoke
      | select($revoke == null or any($case[] | select(.type == "merge" and .index < $revoke.index)
          | .heads[]? | objects; .installationId == $add.memberInstallationId and .index != null))
      | select($import != null or $exporter == "" or ($exporter | key) !=
          (if (.memberPublicKeyPem | type) == "string" then .memberPublicKeyPem | key else null end))
      | if $import == null then "\\(.memberCode) ${memberChainPath('\\(.memberInstallationId)')}"
        else "\\(.memberCode) ${lineageChainPath('\\($import.sourceCaseId)', '\\(.memberInstallationId)')}" end]
    | unique | .[]' "$owner" >"$list" 2>/dev/null; then
    while read -r code path; do
      [ -e "$path" ] || { echo "MEMBER CHAIN MISSING: $path (member $code)"; failed=1; }
    done <"$list"
  else
    # jq fails here only on a chain the loop above reported.
    failed=1
  fi
done <"$owners"
rm -f "$receipt" "$chains" "$list" "$owners"
rm -rf "$tmp"
if [ "$failed" = 1 ]; then status=1; elif [ "$unchecked" = 1 ]; then status=3; else status=0; fi
(exit "$status")
\`\`\`

The block exits 1 on any \`RECEIPT FAIL\`, \`CHAIN ANCHOR FAIL\`, \`ROOT FAIL\`,
\`STAMP NAMES NO ENTRY\` or \`STAMP HAS NO TOKEN\`, in any chain it reads. It exits 3
when nothing failed and it printed \`NOT FULLY CHECKED\`. It also
exits 1 on \`CHAIN UNREADABLE\`, for a chain \`jq\` fails on, and on
\`CHAIN MISSING OR EMPTY\`, when \`${ROOT.manifest}\` is missing or holds no JSON
object.

The three results above hold here as well. For a token that names no service of
${stepRef('6a')} the block prints \`NOT FULLY CHECKED\`, even when nobody altered the
package, and a forged token can give that same result. To settle it, set \`own_root\`
as above and run the block again. That one root is tried for every such token, so with
tokens of two services run the block once for each: a token of the other service
then prints a failure that says nothing against it. To read all the certificates in
such a token, take it from its chain with
\`jq -r 'select(.type == "timestamp" and .subject == "entry" and .index == <entryIndex>) | .tsaToken' <chain>\`,
decode it with \`openssl base64 -d -A\` into a file outside the package, and use that
file as the token in ${stepRef('6c')}. A chain can hold several tokens over one entry, from
one service or from several. The block checks each, and it does not compare the times
they state.

On \`CHAINS NOT LISTED\` it exits non-zero as well: \`find\` did not read the whole
package or the list could not be written, so a chain can be missing from the
result.

It also exits non-zero on \`MEMBER CHAIN MISSING\`, naming a member chain the roster
requires and the package does not hold, whether or not any chain holds a stamp.
The roster is the one in \`${ROOT.manifest}\` unless its entries since its last
\`import\` hold no \`member-add\`. Then it is the member chain whose own first
\`member-add\` since its last \`import\` names that chain's member with role
\`owner\`, and only once a \`merge\` in \`${ROOT.manifest}\` names that chain at or
past that \`member-add\`. The block prints \`OWNER CHAIN NOT ANCHORED\` for a chain
that claims the Owner with no such \`merge\`, and \`OWNER CLAIMED BY\` when more
than one chain claims the Owner. When those entries of \`${ROOT.manifest}\` hold no
\`member-add\` but do hold another entry only a Shared Case writes, it is a
member's chain, and the block prints \`OWNER CHAIN MISSING\` when every member
chain reads and none claims the Owner. Each of these exits non-zero.
The roster requires a chain for every member a \`member-add\` names except the
Owner, and except a member revoked before any \`merge\` named its chain, since the
Owner never received that chain. In a fork, the roster in the entries before each
\`import\` is the source Case's, and its members' chains sit under
\`${LINEAGE_DIRECTORY}/{sourceCaseId}/\`. A member who has written nothing holds an
empty chain file, which counts as present. The member who exported the package
holds \`${ROOT.manifest}\`, so the roster needs no other file for that member.

A \`timestamp\` entry whose \`tsaToken\` is present but is not a string, \`null\`
included, is malformed, whatever its \`subject\`. Both filters above skip it, and
the binary rejects the chain that holds it, so it is a failure, not an entry with
no token. \`${ROOT.verifyScript}\` fails the package for such an entry in any chain
it reads to its end. To run the check by hand,
\`jq -r '${VERIFY_RECIPES.malformedTokenFilter} | .index' <chain>\`
prints the index of each such entry. Run it over \`${ROOT.manifest}\` and every
member and lineage chain: any index it prints is a failure.

**6c. A parser that enforces the Distinguished Encoding Rules (DER) may refuse
to read a token that nobody altered.** DER requires the members of a \`SET OF\` — which is what the CMS
\`certificates\` field carrying the responder's chain is — to appear sorted by their encodings
(X.690 §11.6). Birdbrain's default authority, DigiCert, returns tokens whose
\`certificates\` are not in that order, so a library that enforces the rule
rejects the token outright instead of reporting a verdict — \`rfc3161-client\`,
for one, raises \`Invalid Set Ordering Error\`. Birdbrain keeps the certificates
in the order the authority sent them.

The refusal alone does not show whether the file was changed. Compare the file with
the token in its signed entry, whose SHA-256 the block in ${stepRef('6b')} prints, and run
\`openssl ts -verify\` from ${stepRef('6b')}. The \`certificates\` set sits outside the data the
TSA's signature covers, so its order can neither break nor repair that signature,
and the imprint that binds the token to the content hash is untouched by it. Treat
\`openssl ts -verify\` as the reference check: it accepts the encoding, and it is the
check that shows the authority signed the token. A file whose bytes differ from the
signed token fails, whatever a parser says of it.

Which authority issued a token is carried by the responder certificate embedded
in the token, not by its \`TSTInfo\`: DigiCert leaves \`TSTInfo\`'s optional
\`tsa\` field unset, so \`openssl ts -reply -text\` prints \`TSA: unspecified\`
for it and names nobody. Read the embedded certificates instead — the authority
appears in their subject lines:

\`\`\`sh
openssl pkcs7 -inform DER -in ${timestampTokenPath('<token>')} -print_certs -noout
\`\`\`

Birdbrain measures this deviation over its own sample tokens: the DigiCert
samples carry it and the IdenTrust samples and those of SINPE, run by the
Central Bank of Costa Rica, do not, so an authority of the latter kind is not
expected to produce it. That measurement covers \`SET\` ordering and length form
only, so a token it finds clean is not thereby guaranteed to satisfy every DER
rule.

**6d. Check a time limit on a capture with no token of its own.** For such a
capture, \`${ROOT.report}\`, \`${ROOT.certification}\` and \`birdbrain-verify\` can state
that its Manifest Entry was signed no earlier than a time, and name the Manifest
Entry whose token states that time. An \`entryHash\` covers the \`prevHash\` of its
entry, and so every entry before it, tokens included. The limit holds once three
things are true: the chain passes ${stepRange(2, 4)} (another member's chain with that
member's key, as "Shared Case packages" below states), the token verifies to a
root you checked in ${stepRef('6a')}, and the entry that holds the token comes before
the capture's own in the same chain. This block checks the last two. Give it the
capture's \`captureId\`, which \`${ROOT.report}\` prints as the Capture identifier, and the
number of the entry whose token states the time, without the \`#\`. Several services
can stamp one Manifest Entry. The document then names the earliest of their times
or, when these differ by more than five minutes, all of them, each with its entry.
Run the block once for each:

\`\`\`sh
${VERIFY_RECIPES.tokenCheck}
# For a token that names no service of ${stepRef('6a')}: the path of a root file you keep outside
# the package.
own_root=
capture=<captureId>
stamp=<entryIndex>
tmp=$(mktemp -d)
chains=$(mktemp)
token=$(mktemp)
failed=0
unchecked=0
held=0
# find lists the chains, because some shells stop at a file pattern that matches nothing.
{ echo ${ROOT.manifest} &&
  find . -path './${memberChainPath('*')}' -o -path './${lineageChainPath('*', '*')}'; } >"$chains" ||
  { echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1; }
while IFS= read -r chain; do
  chain=\${chain#./}
  if [ ! -e "$chain" ]; then
    echo "CHAIN MISSING: $chain"; failed=1; continue
  fi
  # The capture's first entry in this chain, and the named entry when it comes before that one.
  if ! found=$(jq -cn --arg id "$capture" --argjson stamp "$stamp" '[inputs | objects] as $all
      | ([$all[] | select(.type == "capture" and .captureId == $id) | .index] | min) as $at
      | select($at != null)
      | {at: $at, stamp: ([$all[] | select(.type == "timestamp" and .index == $stamp
          and .index < $at and (.tsaToken | type) == "string")] | first)}' "$chain"); then
    echo "CHAIN UNREADABLE: $chain"; failed=1; continue
  fi
  [ -n "$found" ] || continue
  held=1
  at=$(printf '%s' "$found" | jq -r '.at')
  hash=$(printf '%s' "$found" | jq -r '.stamp.captureContentHash // empty')
  if [ -z "$hash" ]; then
    echo "NO TOKEN BEFORE THE CAPTURE: entry $stamp of $chain holds no token, or does not come before entry $at"
    failed=1; continue
  fi
  printf '%s' "$found" | jq -r '.stamp.tsaToken' | openssl base64 -d -A >"$token" || : >"$token"
  result=0
  check_token "$token" "$hash" || result=$?
  if [ "$result" = 0 ]; then
    echo "TIME LIMIT OK: entry $at of $chain, for the capture, follows the token in entry $stamp"
    openssl ts -reply -in "$token" -token_in -text 2>/dev/null | grep 'Time stamp:' ||
      { echo "TIME NOT READ: entry $stamp of $chain"; failed=1; }
  elif [ "$result" = 3 ]; then
    echo "TIME LIMIT NOT FULLY CHECKED: entry $stamp of $chain: $token_why"; unchecked=1
  else
    echo "TIME LIMIT FAIL: the token in entry $stamp of $chain does not verify\${token_why:+: $token_why}"
    failed=1
  fi
  [ -z "$root_problem" ] || { echo "ROOT FAIL: $root_problem"; failed=1; }
done <"$chains"
if [ "$held" = 0 ]; then
  echo "NO CHAIN HOLDS CAPTURE: $capture"; failed=1
fi
rm -f "$chains" "$token"
rm -rf "$tmp"
if [ "$failed" = 1 ]; then status=1; elif [ "$unchecked" = 1 ]; then status=3; else status=0; fi
(exit "$status")
\`\`\`

On \`TIME LIMIT OK\` the block also prints the time in the token: compare it with
the time the document states. It exits 3 when nothing failed and it printed \`TIME
LIMIT NOT FULLY CHECKED\`, and 1 on every other line it prints in capitals.

The three results of ${stepRef('6b')} hold here as well. A token that names no service of
${stepRef('6a')} is not fully checked, the block prints no time for it, and a forged token
can give that same result, so do not rely on the limit. To settle it, set \`own_root\`
as in ${stepRef('6b')} and run the block again. To read all the certificates in such a
token, take it from its chain with
\`jq -r 'select(.type == "timestamp" and .index == <entryIndex>) | .tsaToken' <chain>\`,
decode it with \`openssl base64 -d -A\` into a file outside the package, and use that
file as the token in ${stepRef('6c')}.

A limit dates the entry, not the capture. It does not show when the page loaded,
and it does not show how long after that time the entry was signed. The token can
belong to an exhibit that was deleted, or that this package leaves out: its signed
line still holds it. \`${ROOT.verifyScript}\` states no limits, and it does not check
the token of such an exhibit, so this block is the only check of it.

## Shared Case packages (manifest schema ${SHARED_CASE_SCHEMA_VERSION})

A package of a Shared Case holds one chain per member, and verifying it needs a
verifier that reads manifest schema ${SHARED_CASE_SCHEMA_VERSION}. An older one reports "verifier too
old", which is not a verdict about the package. \`${ROOT.manifest}\` is the chain of
the member who exported the package, signed by \`${ROOT.signingPublicKey}\`. Every other
member's chain sits beside it as \`${memberChainPath('{installationId}')}\`. A package
of a Case nobody shared has none of these files, and the blocks below print
nothing for it. The one exception is the package of a Case that held no evidence
(see Trust model): the block on \`merge\` heads prints \`CHAIN MISSING OR EMPTY\` for
its empty \`${ROOT.manifest}\`.

\`${ROOT.verifyScript}\` runs this section as ${stepRef(MEMBER_CHAINS_STEP.id)}, *${MEMBER_CHAINS_STEP.scriptTitle}*,
between ${stepRef(4)} and ${stepRef(5)}, and prints it only for a package that carries a member
chain, a lineage chain, an entry of a type only a Shared Case writes (${SHARED_CASE_TYPES}),
or an \`exhibit\` entry with a \`memberCode\`. For each member chain it prints
the member's code and installation id, how many entries verified, and the key
they verified under, named as "the key the Owner's member-add for it carries"
with the SHA-256 of that key's PEM text, as ${stepRef(2)} prints for the enclosed
key. It checks every \`merge\` head and every citation, and that every
\`exclude\` names an Exhibit its author's chain holds.
A member chain holding an entry from a newer schema than the script reads is
reported as \`INCOMPLETE\`, never as a pass: the entries before that entry are
checked and nothing after it is read. ${sentenceStart(stepRef(5))} then binds each other
member's Exhibits to the chain their author signed, as it binds this package's
own.

The Owner's chain is the one whose \`member-add\` entries name the members; the
first names the Owner itself with role \`owner\`. Each \`member-add\` carries that
member's \`memberPublicKeyPem\`: run ${stepRange(2, 4)} over each member's chain with
that key in place of \`${ROOT.signingPublicKey}\`. When \`${ROOT.manifest}\` is not the
Owner's chain, first find the \`merge\` in it that names the Owner's chain: the
head it names must sit at or past the Owner's own \`member-add\`, which binds the
Owner's key to the exporting member's signature.

\`\`\`sh
# The roster of each Case: every member-add, whichever chain holds it, led by
# the Case id it names. A fork's history holds its source Case's roster.
cat manifest*.jsonl | jq -r 'select(.type == "member-add") | "\\(.caseId) \\(.memberCode) \\(.role) \\(.memberInstallationId)"'
\`\`\`

A fork continues the source Owner's chain: the entries before its \`import\`
entry are the source Case's, and they verify under the key that \`import\`
carries, as ${stepRef(2)} resolves it. The source Case's other member chains sit under
\`${LINEAGE_DIRECTORY}/{sourceCaseId}/\`, and they verify as above with the roster
read from the entries before the \`import\`.

**Another member's chain that holds entries must hold a signed one**, and so must
a lineage chain and the chain of a revoked member. Writing an unsigned entry
needs no key, so without a signed entry anyone could have written the chain. Such
a chain fails the package, and nothing in it is accepted. Birdbrain signed
entries before it wrote Shared Cases, so it never wrote one. An entry counts as
signed when its \`schemaVersion\` is 2 or above in a chain that passed
${stepRange(2, 4)}: a \`signature\` field on a \`schemaVersion\` 1 entry shows nothing,
because no step checks it. An empty chain passes, because its member has written
nothing. The Owner's chain can begin with unsigned entries, because the signed
\`member-add\` entries follow them.

This block names each such chain, and an \`${ROOT.exportEntry}\` that is absent from
a Shared Case package:

\`\`\`sh
chains=$(mktemp)
failed=0
shared=0
# find lists the chains, because some shells stop at a file pattern that matches nothing.
{ echo ${ROOT.manifest} &&
  find . -path './${memberChainPath('*')}' -o -path './${lineageChainPath('*', '*')}'; } >"$chains" ||
  { echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1; }
while IFS= read -r chain; do
  chain=\${chain#./}
  if [ ! -e "$chain" ]; then
    echo "CHAIN MISSING: $chain"; failed=1
  elif [ "$chain" = ${ROOT.manifest} ]; then
    # An entry only a Shared Case writes.
    if ! signal=$(jq -n '[inputs] | any(.[] | objects; ${SHARED_CASE_TYPE_TEST}
        or (.type == "exhibit" and .memberCode != null))' "$chain"); then
      echo "CHAIN UNREADABLE: $chain"; failed=1
    elif [ "$signal" = true ]; then
      shared=1
    fi
  else
    shared=1
    if ! signed=$(jq -n '[inputs] | length == 0 or any(.[] | objects;
        (.schemaVersion | type) == "number" and .schemaVersion >= 2)' "$chain"); then
      echo "CHAIN UNREADABLE: $chain"; failed=1
    elif [ "$signed" != true ]; then
      echo "NO SIGNED ENTRY: $chain"; failed=1
    fi
  fi
done <"$chains"
if [ "$shared" = 1 ] && [ ! -e ${ROOT.exportEntry} ]; then
  echo "EXPORT ENTRY MISSING: ${ROOT.exportEntry}"; failed=1
fi
rm -f "$chains"
[ "$failed" = 0 ]
\`\`\`

The block also exits non-zero on \`CHAIN MISSING\`, for a \`${ROOT.manifest}\` that is
absent, on \`CHAIN UNREADABLE\`, for a chain \`jq\` fails on, and on \`CHAINS NOT
LISTED\`, when \`find\` did not read the whole package or the list could not be
written.

Every \`merge\` names the head of another member's chain it received, and each
head must be an entry in that member's chain, in the Case the \`merge\` belongs
to, with the same \`entryHash\`. A \`merge\` in a lineage chain belongs to that
chain's Case, and one in a fork's history to the source Case its next \`import\`
names. In a source Case, a member's chain is its lineage chain, and the source
Owner's is the history of the chain whose \`import\` names that Case. One
installation can hold a chain in both Cases, so the Case decides which file to
read:

\`\`\`sh
chains=$(mktemp)
heads=$(mktemp)
failed=0
[ -e ${ROOT.manifest} ] || { echo "CHAIN MISSING OR EMPTY: ${ROOT.manifest}"; failed=1; }
# find lists the chains, because some shells stop at a file pattern that matches nothing.
{ echo ${ROOT.manifest} &&
  find . -path './${memberChainPath('*')}' -o -path './${lineageChainPath('*', '*')}'; } >"$chains" ||
  { echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1; }
while IFS= read -r f; do
  f=\${f#./}
  [ -e "$f" ] || continue
  case "$f" in
    ${LINEAGE_DIRECTORY}/*) chain_case=$(basename "$(dirname "$f")") ;;
    *) chain_case= ;;
  esac
  # "-" stands for this Case.
  if ! jq -rs --arg chain_case "$chain_case" '. as $chain | .[] | select(.type == "merge") | . as $merge
    | (if $chain_case != "" then $chain_case
       else (first($chain[] | select(.type == "import" and .index > $merge.index)) | .sourceCaseId) // "-"
       end) as $merge_case
    | .heads[] | "\\($merge_case) \\(.installationId) \\(.index) \\(.entryHash)"' "$f" >>"$heads"; then
    echo "CHAIN UNREADABLE: $f"; failed=1
  elif [ "$f" = ${ROOT.manifest} ] &&
    ! jq -en 'any(inputs; type == "object")' "$f" >/dev/null; then
    echo "CHAIN MISSING OR EMPTY: $f"; failed=1
  fi
done <"$chains"
# Read from a file, not a pipe: a pipeline's status is its last command's, which drops
# jq's, and sh and bash run a piped loop in a subshell, which drops the loop's flag.
while read -r merge_case id index hash; do
  if [ "$merge_case" = "-" ]; then
    chain="manifest.$id.jsonl"
    [ -e "$chain" ] || chain=${ROOT.manifest}
  else
    chain="${LINEAGE_DIRECTORY}/$merge_case/manifest.$id.jsonl"
    if [ ! -e "$chain" ]; then
      chain=${ROOT.manifest}
      while IFS= read -r c; do
        c=\${c#./}
        case "$c" in ${LINEAGE_DIRECTORY}/*) continue ;; esac
        if jq -e --arg merge_case "$merge_case" 'select(.type == "import" and .sourceCaseId == $merge_case)' "$c" > /dev/null; then
          chain=$c
          break
        fi
      done <"$chains"
    fi
  fi
  actual=$(sed -n "$((index + 1))p" "$chain" | jq -r '.entryHash')
  if [ "$actual" = "$hash" ]; then echo "head OK: $id #$index"; else echo "head MISMATCH: $id #$index"; failed=1; fi
done <"$heads"
rm -f "$chains" "$heads"
[ "$failed" = 0 ]
\`\`\`

The block exits non-zero on any \`head MISMATCH\`, and on \`CHAIN UNREADABLE\`, for a
chain \`jq\` fails on, even when every head it could read matches. It also exits
non-zero on \`CHAIN MISSING OR EMPTY\`, when \`${ROOT.manifest}\` is missing or holds
no JSON object, and on \`CHAINS NOT LISTED\`, when \`find\` did not read the whole
package or the list could not be written, so a chain can be missing from the
result.

An \`exclude\` in the Owner's chain records that the Owner excluded an Exhibit.
The Exhibit stays in the package, its entry stays in its author's chain, and
${stepRef(1, 5)} still apply to it: an exclusion is listed, never applied by
leaving the Exhibit out.
`
}
