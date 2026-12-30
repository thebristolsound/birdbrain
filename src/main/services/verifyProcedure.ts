// The verification procedure as one ordered list of steps. verify.sh, VERIFY.md
// and the report's verification section all number the same six steps and cite
// each other's numbers; they read every number, title and citation from here,
// so renumbering a step or inserting one is one edit. The citation guard in
// tests/main/services/verifyProcedure.test.ts fails on a step number spelled by
// hand in any of the three.
//
// It holds no step bodies: the script's steps share shell state (step 4's head
// hash feeds step 5), so per-step strings here would hide that coupling.

import { KNOWN_TSA_SERVICES } from '@shared/verify/tsaServices'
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

/** One line of sh per known service: "$@", then its name, word, root file and pinned SHA-256. */
const SERVICE_CALLS = KNOWN_TSA_SERVICES.map(
  ({ name, word, rootFile, rootSha256 }) => `  "$@" '${name}' ${word} ${rootFile} ${rootSha256}`
).join('\n')

/** The recipes verify.sh runs and VERIFY.md prints, spelled once. */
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
  // scratch, and fails on a file that yields none (#1517). It reads the signed
  // content and no other field: `digestAlgorithms` comes before it, no signature
  // covers that field, and it can hold anything (#587). asn1parse prints a line feed
  // in a string raw, so a string can print any row, with any offset. first_rows
  // therefore reads rows by their place, all of them ahead of any string, and
  // `-offset` goes past `digestAlgorithms` by the length its own header states. In
  // the signed content only the parameters of the hash algorithm could be a string.
  // SHA-256 has none or NULL, so any other gives no imprint.
  // Not `openssl ts -reply -text`: LibreSSL cuts trailing 00 and 20 bytes there.
  // asn1parse prints an OCTET STRING whose bytes are all printable as text, not
  // hex. That form is refused, or 64 bytes of ASCII hex would read as a digest.
  // parse_der reads one DER value. asn1parse fails on bytes after its end, which
  // the package verifier and `openssl ts -verify` ignore, so a failed read is
  // tried once more over the length the value's own header states. A value cut
  // short has no such header line, or one that states no length, and fails.
  tokenImprint: `value_size() { # leaves in $size the length of the value in $row, header included
  size=\${row#*hl=}; size=\${size%% cons:*}
  size="\${size%% *}+\${size##*[ =]}"
  case "$size" in *[!0-9+]* | +* | *+) return 1 ;; esac
  size=$(($size))
}
parse_der() { # output file, asn1parse arguments
  parsed_to=$1; shift
  openssl asn1parse -inform DER "$@" >"$parsed_to" 2>/dev/null && return
  IFS= read -r row <"$parsed_to" && value_size || return 1
  openssl asn1parse -inform DER "$@" -length "$size" >"$parsed_to" 2>/dev/null
}
first_rows() { # asn1parse output, how the value in each of its first rows begins: leaves the last in $row
  parsed_from=$1; shift
  while [ "$#" -gt 0 ]; do
    IFS= read -r row || return 1
    case "\${row#*: }" in $1*) shift ;; *) return 1 ;; esac
  done <"$parsed_from"
}
token_imprint() { # token file, scratch file
  parse_der "$2" -in "$1" &&
    first_rows "$2" SEQUENCE 'OBJECT*:pkcs7-signedData' 'cont ? 0 ]' SEQUENCE INTEGER SET &&
    value_size || return 1
  # The signed content follows that set. What stands after the token may end this in an error.
  offset=\${row%%:*}; offset=$((\${offset##* } + size))
  openssl asn1parse -inform DER -in "$1" -offset "$offset" >"$2" 2>/dev/null || :
  first_rows "$2" SEQUENCE 'OBJECT*:id-smime-ct-TSTInfo' 'cont ? 0 ]' 'OCTET STRING' || return 1
  row=\${row%%:*}
  parse_der "$2" -in "$1" -strparse "$((offset + \${row##* }))" || return 1
  set -- "$2" SEQUENCE INTEGER OBJECT SEQUENCE SEQUENCE OBJECT
  first_rows "$@" 'OCTET STRING' || first_rows "$@" NULL 'OCTET STRING' || return 1
  octets=\${row#*:*:}
  case "\${octets%%:*}" in *'[HEX DUMP]') ;; *) return 1 ;; esac
  printf '%s\\n' "\${octets#*:}" | tr A-F a-f
}`,
  // check_token decides one token: 0 is a pass, 1 a failure, and 3 that no root
  // here can settle it (#587). It needs a scratch directory in $tmp and the package
  // as the working directory. It leaves the service and root file in token_service
  // and token_root, the reason in token_why, except when the token does not verify to
  // its root, and what is wrong with an enclosed root in root_problem. own_root, when
  // set, is a root of the reader's own for a token that names no listed service.
  //
  // `cms -verify -noverify` checks the token's own signature and trusts nobody. It
  // comes first, so every later read is of bytes a signature covers. The names only
  // choose which root to try: a pass needs `ts -verify` to a pinned root. A forged
  // name can therefore turn a failure into 3 and never into a pass.
  //
  // The names are printed without attribute types and with every byte outside ASCII
  // escaped. A comma or plus sign with no backslash ends an attribute, so no word is
  // read across two. `asn1parse` is no source for a name: it prints a line feed as one.
  //
  // `-CAfile` trusts every certificate in a file and `openssl x509` reads the first,
  // so take_root compares and uses a copy that holds only the first.
  tokenCheck: `each_service() { # a command: runs it with the name, word, root file and SHA-256 of each service
${SERVICE_CALLS}
}
take_root() { # service, word, root file, SHA-256: leaves a checked copy of the root in $tmp
  root_problem=
  if [ ! -e "$3" ]; then
    root_problem="$3 is missing: Birdbrain encloses it whenever a token names $1"
  elif ! openssl x509 -in "$3" -out "$tmp/$3" 2>/dev/null; then
    root_problem="$3 could not be read as a certificate"
  elif [ "$(grep -c -e '-----BEGIN ' "$3")" != 1 ]; then
    root_problem="$3 holds more than one certificate, so it was not used"
  else
    tk_print=$(openssl x509 -in "$tmp/$3" -noout -fingerprint -sha256)
    [ "\${tk_print#*=}" = "$4" ] ||
      root_problem="$3 is not the root of $1 that Birdbrain encloses: its SHA-256 is \${tk_print#*=}"
  fi
  [ -z "$root_problem" ]
}
name_text() { # a name openssl printed: its letters and digits, with a mark between attributes
  tk_rest=$1; tk_kept=
  while :; do
    case "$tk_rest" in *\\\\*) ;; *) break ;; esac
    tk_kept="$tk_kept\${tk_rest%%\\\\*}"; tk_rest=\${tk_rest#*\\\\}
    case "$tk_rest" in
    [0123456789ABCDEF]*) tk_rest=\${tk_rest#??} ;;
    *) tk_rest=\${tk_rest#?} ;;
    esac
  done
  printf '%s,' "$tk_kept$tk_rest" | LC_ALL=C tr -cd 'A-Za-z0-9,+'
}
claimed_by() { # service, word, root file, SHA-256: notes a service the token names
  case "$tk_claims" in
  *"$2"*) tk_named=$((tk_named + 1)); token_service=$1; token_root=$3; tk_sha=$4 ;;
  esac
}
check_token() { # token file, the hash it must attest
  token_service=; token_root=; token_why=; root_problem=; tk_named=0
  tk_old='this openssl cannot check this token; use OpenSSL 1.1.1 or later'
  : >"$tmp/ts.out"
  case "$(openssl cms -help 2>&1)" in *-verify*) ;; *) token_why=$tk_old; return 3 ;; esac
  if grep -q -e '-----BEGIN ' ${PACKAGE_ROOT_FILES.tsaIntermediates} 2>/dev/null; then
    set -- "$1" "$2" ${PACKAGE_ROOT_FILES.tsaIntermediates}
  else
    set -- "$1" "$2" ''
  fi
  : >"$tmp/signer.pem"
  if ! openssl cms -verify -noverify -binary -inform DER -in "$1" \${3:+-certfile "$3"} \\
    -signer "$tmp/signer.pem" -out "$tmp/tstinfo.der" >"$tmp/ts.out" 2>&1 ||
    [ "$(grep -c -e '-----BEGIN ' "$tmp/signer.pem")" != 1 ]; then
    token_why="the token's own signature does not hold, whichever service it names"
    return 1
  fi
  openssl asn1parse -inform DER -in "$tmp/tstinfo.der" >"$tmp/tstinfo.txt" 2>/dev/null || :
  tk_octets=$(grep -m1 ':d=2 .*OCTET STRING' "$tmp/tstinfo.txt") || :
  tk_octets=\${tk_octets#*:*:}
  case "\${tk_octets%%:*}" in *'[HEX DUMP]') ;; *) tk_octets= ;; esac
  if [ "$(printf '%s' "\${tk_octets#*:}" | tr A-F a-f)" != "$2" ]; then
    token_why="the token attests another hash than $2"
    return 1
  fi
  tk_print=esc_2253,esc_ctrl,esc_msb,utf8,sep_comma_plus,nofname
  tk_subject=$(openssl x509 -in "$tmp/signer.pem" -noout -subject -nameopt "$tk_print") || :
  tk_issuer=$(openssl x509 -in "$tmp/signer.pem" -noout -issuer -nameopt "$tk_print") || :
  tk_claims=$(name_text "\${tk_subject#subject=}" && name_text "\${tk_issuer#issuer=}" &&
    LC_ALL=C tr -cd 'A-Za-z0-9' <"$tmp/tstinfo.der") || :
  tk_claims=$(printf '%s' "$tk_claims" | LC_ALL=C tr A-Z a-z)
  each_service claimed_by
  if [ "$tk_named" -gt 1 ]; then
    token_service=; token_root=
    token_why='the token names more than one service whose root Birdbrain knows'
    return 1
  elif [ "$tk_named" = 1 ]; then
    if ! take_root "$token_service" - "$token_root" "$tk_sha"; then
      token_why="the token names $token_service, and this package holds no $token_root that can be used"
      return 3
    fi
    tk_anchor="$tmp/$token_root"
  elif [ -n "\${own_root:-}" ]; then
    token_service='your own root'; token_root=$own_root; tk_anchor=$own_root
  else
    tk_issuer=$(openssl x509 -in "$tmp/signer.pem" -noout -issuer -nameopt RFC2253) || :
    tk_issuer=\${tk_issuer#issuer=}
    # LibreSSL prints a space before the name.
    tk_issuer=$(printf '%s' "\${tk_issuer# }" | cut -c1-120)
    if [ -n "$tk_issuer" ]; then
      token_why="the token names \\"$tk_issuer\\", and this package encloses no root for that service"
    else
      token_why="the token's issuer states no name"
    fi
    return 3
  fi
  openssl ts -verify -digest "$2" -in "$1" -token_in -CAfile "$tk_anchor" \\
    \${3:+-untrusted "$3"} >"$tmp/ts.out" 2>&1 && return 0
  # LibreSSL before 3.6 reads the older of the two attributes that name a signer, and no
  # newer one. It looks for it last, so a token of another root still fails here.
  case "$(openssl version)" in
  "LibreSSL "[012].* | "LibreSSL 3."[012345].*)
    openssl asn1parse -inform DER -in "$1" >"$tmp/token.txt" 2>/dev/null || :
    if grep -q 'ess signing certificate error' "$tmp/ts.out" &&
      ! grep -q ':id-smime-aa-signingCertificate$' "$tmp/token.txt"; then
      token_why=$tk_old
      return 3
    fi
    ;;
  esac
  return 1
}`
}
