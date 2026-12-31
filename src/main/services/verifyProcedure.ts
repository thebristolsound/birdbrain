// The verification procedure as one ordered list of steps. verify.sh, VERIFY.md
// and the report's verification section all number the same six steps and cite
// each other's numbers; they read every number, title and citation from here,
// so renumbering a step or inserting one is one edit. The citation guard in
// tests/main/services/verifyProcedure.test.ts fails on a step number spelled by
// hand in any of the three.
//
// It holds no step bodies: the script's steps share shell state (step 4's head
// hash feeds step 5), so per-step strings here would hide that coupling.

import { PACKAGE_ROOT_FILES } from '../../packages/evidence-package-layout/index'

export type VerifyStepNumber = 1 | 2 | 3 | 4 | 5 | 6
export type VerifySubStep = '4a' | '6a' | '6b' | '6c' | '6d'

export interface VerifyStep {
  number: VerifyStepNumber
  /** `begin N '<scriptTitle>'` in verify.sh; never contains `'`. */
  scriptTitle: string
  /** `## Step N — <runbookTitle>` in VERIFY.md. */
  runbookTitle: string
}

export const VERIFY_STEPS: readonly VerifyStep[] = [
  {
    number: 1,
    scriptTitle: 'file integrity against the unsigned index',
    runbookTitle: 'File hashes against the unsigned index'
  },
  {
    number: 2,
    scriptTitle: 'entry signatures',
    runbookTitle: 'Entry signature (`schemaVersion` 2 and above)'
  },
  {
    number: 3,
    scriptTitle: 'recomputed entry hashes',
    runbookTitle: 'Recompute `entryHash` (canonicalization recipe)'
  },
  { number: 4, scriptTitle: 'chain linkage', runbookTitle: 'Chain linkage' },
  {
    number: 5,
    scriptTitle: 'content bind to the signed chain',
    runbookTitle: 'Content bind (the exhibit files themselves)'
  },
  {
    number: 6,
    scriptTitle: 'timestamps, the signature of the authority',
    runbookTitle: "Timestamp (the authority's signature)"
  }
]

// The one sub-step verify.sh opens as a step of its own. It runs only for a
// package that carries member chains, so a single-chain package's output keeps
// the six steps above and nothing else.
export const MEMBER_CHAINS_STEP: { id: VerifySubStep; scriptTitle: string } = {
  id: '4a',
  scriptTitle: 'member chains of a Shared Case'
}

/**
 * How a recipient checks the enclosed key against the Operator. verify.sh prints it inside
 * double quotes, so it holds no quote, `$`, backtick or backslash.
 */
export const KEY_COMPARISON =
  `${PACKAGE_ROOT_FILES.signingPublicKey} is enclosed in this package, and anyone who ` +
  'rewrites the package can enclose a key of their own. Compare its SHA-256 with the ' +
  'SHA-256 of the same file obtained from the Operator outside this package. The Key ' +
  'fingerprint shown in the app is computed differently and will not match it.'

export function verifyStep(number: VerifyStepNumber): VerifyStep {
  return VERIFY_STEPS[number - 1]
}

type StepCitation = VerifyStepNumber | VerifySubStep

/** "step 2", "step 6a", "steps 3 and 4", "steps 3, 4 and 6". */
export function stepRef(first: StepCitation, ...rest: StepCitation[]): string {
  if (rest.length === 0) return `step ${first}`
  return `steps ${[first, ...rest.slice(0, -1)].join(', ')} and ${rest[rest.length - 1]}`
}

/** "steps 2 to 4". */
export function stepRange(from: VerifyStepNumber, to: VerifyStepNumber): string {
  if (from >= to) throw new Error(`step range ${from} to ${to} runs backwards`)
  return `steps ${from} to ${to}`
}

/** A citation opening a sentence: "Step 2 applies this rule". */
export function sentenceStart(citation: string): string {
  return citation.charAt(0).toUpperCase() + citation.slice(1)
}

// What packagedFilesFilter prints of a path jq writes in other bytes than Birdbrain does.
const UNHASHED_PATH = `${PACKAGE_ROOT_FILES.evidenceIndex} lists a file whose path holds a control character, U+007F or U+FFFD`

/** The jq recipes verify.sh runs and VERIFY.md prints, spelled once. */
export const VERIFY_RECIPES = {
  indexCheckFilter: String.raw`.artifacts[] | "\(.sha256)  \(.path)"`,
  // Prints the body of the entry on its input as canonicalStringify writes it, with no
  // newline after it. It is what `jq -cS` prints, but for U+007F, which jq escapes and
  // JSON.stringify does not: each string is cut at that character, and its pieces are
  // written by jq and joined with it. One jq does all of it, because a second one that
  // read the text of the first with -R would damage a character of more than one byte that
  // lies across two of the 4 KiB blocks it reads. An unpaired surrogate is lost before the
  // program runs: jq refuses the entry or reads U+FFFD in its place (canonicalJson.ts).
  canonicalEntryBody: String.raw`jq -j 'def canonical:
    if type == "object" then
      "{" + ([keys[] as $k | ($k | canonical) + ":" + (.[$k] | canonical)] | join(",")) + "}"
    elif type == "array" then "[" + (map(canonical) | join(",")) + "]"
    elif type == "string" then
      "\"" + (split("\u007f") | map(tojson | .[1:-1]) | join("\u007f")) + "\""
    else tojson end;
  del(.entryHash, .signature) | canonical'`,
  // A content stamp only: an `entry` stamp binds a chain entry, not an Exhibit's
  // bytes, and a tsaToken that is not a string is no token at all.
  signedTokenFilter:
    'select(.type == "timestamp" and (.subject // "content") == "content" and (.tsaToken | type) == "string")',
  // An `entry` stamp binds a chain entry's Entry Hash: a receipt stamp over a
  // merge (#1515), or a chain anchor over any other entry (#586). Its token has
  // no enclosed file; the signed line is the only copy. One that carries no
  // tsaToken is read too, because it claims a time with nothing behind it.
  entryStampFilter:
    'select(.type == "timestamp" and .subject == "entry" and ((has("tsaToken") | not) or (.tsaToken | type) == "string"))',
  // A stamp of either subject whose tsaToken is present and not a string (#1725).
  // The entry schema rejects it, null included, so has() and not a null test.
  malformedTokenFilter:
    'select(.type == "timestamp" and has("tsaToken") and (.tsaToken | type) != "string")',
  // Run with `jq -rn`: the ids of the Exhibits the unsigned index lists, on one
  // line, which is empty when it lists none (#2475). A row whose id is absent or
  // holds nothing a shell would keep is named in words, so a row always prints.
  // A file that is empty, has no list of captures, or has `exhibits` that is no
  // list is an error, never an index that lists none. Version 1 of the index has
  // no `exhibits`.
  indexedExhibitsFilter: String.raw`[inputs]
  | if length != 1 or (.[0].captures | type) != "array" then error("no list of captures")
    elif (.[0] | has("exhibits")) and (.[0].exhibits | type) != "array" then
      error("exhibits is not a list")
    else [.[0] | .captures[], (.exhibits // [])[]
      | if .id == null then "" else .id | tostring end
      | if any(explode[]; . > 32) then . else "an exhibit with no id" end]
      | unique | join(", ") end`,
  // Run the same way: the enclosed files the unsigned index lists in a subfolder.
  // The export puts every file of an exhibit in one, and none of the documents a
  // Case that held no evidence has. A list that cannot be read is an error.
  indexedSubfolderFilter: String.raw`[inputs]
  | if length != 1 or (.[0].artifacts | type) != "array" then error("no list of files")
    else [.[0].artifacts[].path | if type != "string" then error("a file with no path")
      else select(contains("/")) end] | unique | join(", ") end`,
  // Run with `jq -rn`, the unsigned index slurped as $index and the export entry
  // as $entry. An empty chain has no hash that ties the entry to it, so the Case
  // both files name must do that. Prints the signed Case and time, or what is
  // wrong, which never begins with emptyCaseStated. Both are printed because a
  // genuine package of another Case, or an earlier one of this Case, passes every
  // check, and only the reader can tell. The export refuses
  // a selection of nothing, so an entry that declares one never came from a Case
  // that held no evidence: that prints emptyCaseSelection. An export of a whole
  // Case writes neither `scope` nor `captureIds`, so either key with any other
  // value prints emptyCaseScope.
  emptyCaseFilter: String.raw`def stated: type == "string" and . != "";
    if ($index | length) != 1 or ($entry | length) != 1 then error("not one JSON value")
    else $index[0].case.id as $case | $entry[0].caseId as $signed | $entry[0].timestamp as $time
      | if $entry[0].scope == "selection" then
          "${PACKAGE_ROOT_FILES.exportEntry} declares a selection of exhibits"
        elif ($entry[0] | has("scope") or has("captureIds")) then
          "${PACKAGE_ROOT_FILES.exportEntry} holds a scope or captureIds that no export of a whole Case writes"
        elif ($signed | stated | not) then "${PACKAGE_ROOT_FILES.exportEntry} names no Case"
        elif ($case | stated | not) then "${PACKAGE_ROOT_FILES.evidenceIndex} names no Case"
        elif $signed != $case then
          "${PACKAGE_ROOT_FILES.exportEntry} names Case \($signed), but ${PACKAGE_ROOT_FILES.evidenceIndex} names Case \($case)"
        elif ($time | stated | not) then "${PACKAGE_ROOT_FILES.exportEntry} states no time"
        else "The signed entry names Case \($signed) and the time \($time)" end
    end`,
  emptyCaseStated: 'The signed entry names Case ',
  emptyCaseSelection: `${PACKAGE_ROOT_FILES.exportEntry} declares a selection of exhibits`,
  emptyCaseScope: `${PACKAGE_ROOT_FILES.exportEntry} holds a scope or captureIds that no export of a whole Case writes`,
  // Run with `jq -cSrn` and the same two files (#2657). Prints the list of files the
  // index states as canonicalStringify writes it in packageHash(), or, in words,
  // why it cannot, which never begins with `[`. The SHA-256 of the list is the
  // Package Hash. A row is cut to the three fields the package verifier reads.
  // canonicalJson.ts says when `jq -cS` writes the same bytes. A committed
  // file keeps its own extension, so a path can hold any character. packageHash()
  // sorts paths by UTF-16 unit and jq by code point, so the sort key splits a
  // character above U+FFFF in its two units. Three kinds of character are not
  // hashed: controls, U+007F, which jq escapes, and U+FFFD, which jq puts in place
  // of a lone surrogate. A path that holds one prints packagedFilesUnhashed. Nor is
  // a size that is no whole number, which Birdbrain never writes.
  // `+ 0` prints 1.0e3 as 1000, which jq 1.7 keeps as it is spelled.
  packagedFilesFilter: String.raw`def plain: all(explode[]; . > 31 and . < 127);
    def hashed: all(explode[]; . > 31 and . != 127 and . != 65533);
    def units: [explode[] | if . < 65536 then .
      else . - 65536 | (55296 + (. / 1024 | floor)), (56320 + . % 1024) end];
    if ($index | length) != 1 or ($entry | length) != 1 then error("not one JSON value")
    else $entry[0].packageHash as $signed | $index[0].artifacts as $files
      | if $signed == null then "${PACKAGE_ROOT_FILES.exportEntry} holds no packageHash"
        elif ($signed | type) != "string" or ($signed | length) != 64
          or ($signed | all(explode[]; (. > 47 and . < 58) or (. > 96 and . < 103)) | not) then
          "the packageHash of ${PACKAGE_ROOT_FILES.exportEntry} is not 64 lower-case hexadecimal characters"
        elif ($files | type) != "array" then "${PACKAGE_ROOT_FILES.evidenceIndex} holds no list of files"
        elif any($files[]; type != "object" or (.path | type) != "string"
          or (.sha256 | type) != "string" or (.sizeBytes | type) != "number") then
          "${PACKAGE_ROOT_FILES.evidenceIndex} lists a file without its path, sha256 or sizeBytes"
        else [$files[] | {path, sha256, sizeBytes: (.sizeBytes + 0)}]
          | if any(.[]; (.sha256 | plain | not)
              or (.sizeBytes | . < 0 or . > 9007199254740991 or . != floor)) then
              "${PACKAGE_ROOT_FILES.evidenceIndex} lists a file whose sha256 or sizeBytes Birdbrain does not write"
            elif all(.[]; .path | hashed) then sort_by(.path | units)
            else "${UNHASHED_PATH}" end
        end
    end`,
  packagedFilesUnhashed: UNHASHED_PATH,
  // Prints the message imprint of the token file $1, in lower case, with $2 as
  // scratch, and fails on a file that yields none (#1517). The first OCTET
  // STRING of a token is its TSTInfo, and the first one of that is the imprint.
  // Not `openssl ts -reply -text`: LibreSSL cuts trailing 00 and 20 bytes there.
  // asn1parse prints an OCTET STRING whose bytes are all printable as text, not
  // hex. That form is refused, or 64 bytes of ASCII hex would read as a digest.
  // parse_der reads one DER value. asn1parse fails on bytes after its end, which
  // the package verifier and `openssl ts -verify` ignore, so a failed read is
  // tried once more over the length the value's own header states. A value cut
  // short has no such header line, or one that states no length, and fails.
  tokenImprint: [
    'parse_der() { # output file, asn1parse arguments',
    '  parsed_to=$1; shift',
    '  openssl asn1parse -inform DER "$@" >"$parsed_to" 2>/dev/null && return',
    '  read -r extent <"$parsed_to" || return 1',
    '  extent=${extent#*hl=}; extent=${extent%% cons:*}',
    '  extent="${extent%% *}+${extent##*[ =]}"',
    '  case "$extent" in *[!0-9+]* | +* | *+) return 1 ;; esac',
    '  openssl asn1parse -inform DER "$@" -length "$(($extent))" >"$parsed_to" 2>/dev/null',
    '}',
    'token_imprint() { # token file, scratch file',
    '  parse_der "$2" -in "$1" || return 1',
    '  octets=$(grep -m1 "OCTET STRING" "$2") || return 1',
    '  offset=${octets%%:*}',
    '  parse_der "$2" -in "$1" -strparse "${offset##* }" || return 1',
    '  octets=$(grep -m1 "OCTET STRING" "$2") || return 1',
    '  octets=${octets#*:*:}',
    '  case "${octets%%:*}" in *"[HEX DUMP]") ;; *) return 1 ;; esac',
    '  printf "%s\\n" "${octets#*:}" | tr A-F a-f',
    '}'
  ].join('\n')
}
