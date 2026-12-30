# Verifying this evidence package by hand

You can check this package **without running Birdbrain**, using `sha256sum`,
`openssl`, `jq` and `find`. The checks show whether the files match the Manifest,
whether each signed entry verifies under the key that applies to it, and whether
a time-stamping authority (TSA) signed each token step 6 requires, once you have
confirmed that authority's root by step 6a. Step 6 requires the token of each
timestamped exhibit that is active and in scope, and of each receipt stamp on a
`merge` entry. The checks do not show that a page was genuine, and they do not
constrain the Operator, who holds this installation's signing key (see Trust
model). No step here binds `report.html`, `certification.html` or
`notes.md` beyond the unsigned index, except in the package of a Case that
held no evidence (see Trust model).

## One command — `verify.sh`

`verify.sh` is enclosed with this package and is the executable
form of the six steps below. Run it from the unpacked package directory:

```sh
sh verify.sh
```

It prints its verdict, then a line per check, then the verdict in full, and exits
non-zero naming the step that failed — 2 if
a tool it needs is missing, and 3 (`INCOMPLETE`) if a check could not be run at
all, which this package can cause by enclosing no root for a non-default
timestamp authority, or, in a Shared Case package, by carrying a member chain
with an entry from a newer schema than the script reads. A skipped check is never folded into its `PASS`.
It exits 4 (`NO SIGNED ENTRY`) when nothing failed and no entry is signed, which
is not a plain `PASS` either (see Trust model). It is
a convenience, not the authority: what makes this package checkable is that every
step below can be run by hand, which is what the rest of this document is for.

A package that encloses a signed selection reports the exhibits it deliberately
leaves out as a single counted line. Run `sh verify.sh -v` to
list them one by one.
Read step 6a before you take its PASS to show that the authority signed a token.

## Manifest schema version

This package needs a verifier that reads manifest schema 8. That is
the highest `schemaVersion` of any entry it encloses, in `manifest.jsonl`, in
`export-entry.json` and in any member or lineage chain. Birdbrain
1.0.1-beta.27 wrote this package, and that build reads manifest schema up to
8.

The standalone verifier, `birdbrain-verify`, prints `RESULT: VERIFIER TOO OLD`
and exits 3 when it meets an entry from a newer schema than it reads. That
result is not a tamper finding and not a pass: the verifier makes no integrity
claim about the package either way. Builds of the verifier that read schema 2 or
below predate the result. They reject an entry from a newer schema as malformed
and print `RESULT: FAIL`, so on a package that needs schema 3 or above, a FAIL
from such a build does not show tampering.

Re-run with a verifier that reads manifest schema 8 or above.
`birdbrain-verify` is built from the Birdbrain source with
`pnpm build:verifier`, and reads manifest schema up to the
`MANIFEST_SCHEMA_VERSION` in that source's `src/shared/constants.ts`. Birdbrain
releases are published, each with its source, at https://github.com/thebristolsound/birdbrain/releases.

## Trust model (read first)

The signed `manifest.jsonl` is the **root of trust**. Every entry carries an
`entryHash`; entries are hash-linked (`prevHash` == the prior entry's
`entryHash`) and `index`-ordered. Entries with `schemaVersion` 2 or above
additionally carry an RSA `signature` over that hash.

**Not every entry is signed.** Per-entry signing was added after the chain
itself, so a case that predates it can contain `schemaVersion` 1 entries with
no `signature` field. They are legitimate, and they carry no signature of
their own, so step 2 does not apply to them. An entry with no signature whose
`schemaVersion` is any other value, or absent, fails the package. So does one
whose `type` is not `capture` or `deletion`: Birdbrain never wrote
any other type unsigned. List the entries that carry no signature, and those of
them that fail, with:

```sh
if [ -e manifest.jsonl ] && [ ! -s manifest.jsonl ] &&
  jq -e '.type == "export" and .index == 0 and .prevHash == ""' export-entry.json >/dev/null; then
  echo "manifest.jsonl holds no entries, so export-entry.json decides"
else
  jq -rn 'def unsigned: (.signature // "") == "";
  [inputs] as $all
  | [$all[] | select(unsigned)] as $unsigned
  | [$unsigned[] | .index as $n | select(.schemaVersion != 1
      or (.type == "capture" or .type == "deletion" | not)
      or any($all[]; .index < $n and (unsigned | not)))] as $bad
  | ($unsigned[] | "unsigned: index \(.index) \(.type), schemaVersion \(.schemaVersion)"),
    "\(($all | length) - ($unsigned | length)) of \($all | length) entries carry a signature",
    ($bad[] | "UNSIGNED ENTRY FAILS: index \(.index)"),
    (if ($all | length) == 0 then error("the manifest holds no entries")
     elif ($bad | length) > 0 then error("an unsigned entry fails the package")
     else empty end)' manifest.jsonl
fi
```

The command exits non-zero when an unsigned entry fails the package, and when
`manifest.jsonl` holds no entries. The one exception is an empty
`manifest.jsonl` beside an `export-entry.json` that is an `export` entry
with `index` 0 and an empty `prevHash`: the command then prints that the
export entry decides (see **A Case that held no evidence** below).

**A chain in which no entry is signed.** Writing an unsigned entry needs no key.
So when the command above prints `0 of` a number of entries, anyone could have
written the chain, and the pages, URLs and times in it, and a match between
`signing-public-key.pem` and the Operator's key says nothing about it. A Case
recorded before Birdbrain signed entries looks the same, and no check here tells
the two apart. When nothing else fails, the result is neither a failure nor a
plain PASS: `verify.sh` prints `NO SIGNED ENTRY`, `birdbrain-verify`
prints `RESULT: NO SIGNED ENTRY`, and both exit 4. The result does not apply
when `export-entry.json` is present and verifies as described below: its
signature covers the `entryHash` of the last entry, and so the whole chain.

A chain may go v1 → v2 as the tool was upgraded. It must never go **back**: a
`schemaVersion` 1 entry appearing after a signed one fails the package, because
rewriting a signed entry as an unsigned one needs no private key. Birdbrain's
verifier rejects that; a hand check should too.

`evidence.json` is an **unsigned convenience index**. Do not trust it on its
own. Step 5 checks the exhibit files against hashes in the chain, not in this
index, and no step here can re-derive the index's rows for `report.html`,
`certification.html` or `notes.md`. Only in the package of a Case that held no
evidence does a step check those rows against a signed hash (see below).

The signing key belongs to the installation that wrote this package, and
`signing-public-key.pem` is its public half. A signature shows that whoever held
the private key signed the entry. The Operator holds that key and can write a new
chain that passes every step here.

signing-public-key.pem is enclosed in this package, and anyone who rewrites the package can enclose a key of their own. Compare its SHA-256 with the SHA-256 of the same file obtained from the Operator outside this package. The Key fingerprint shown in the app is computed differently and will not match it.

A Timestamp Token is the one check that does not rest on the Operator, once you
have confirmed the authority's root by step 6a: step 6 then shows the
authority saw an exhibit's Content Hash no later than the time in the token. It
dates that hash only, not the Manifest Entry or the chain around it. A receipt
stamp, in a Shared Case, dates the Entry Hash of a `merge` entry instead.

**Not every signed entry is signed by the enclosed key.** A case imported from a case
archive continues a chain the archive holds, and its `import` entry carries,
as `sourcePublicKeyPem`, the key of the installation whose chain it continues.
The rule is the same for every entry: it verifies under the key the first
`import` entry after it carries, or under `signing-public-key.pem` when no
`import` entry follows it. So the entries before an `import` entry, back to
the previous one, verify under the key it carries, and the `import` entry
itself, signed by the installation that imported the case, verifies under the
next key along. Step 2 applies this rule, and `certification.html` states
the key for each run of entries. A carried key is no more an independent anchor
than the enclosed one: it is part of an `import` entry, hashed and signed like
any other, so it is only as trustworthy as that entry's signature under the
next key, and in the end under `signing-public-key.pem`.

`export-entry.json`, when present, is the **signed export entry for this very
package** — the one entry the bundled `manifest.jsonl` cannot contain, because
the manifest copy is sealed just before the entry is appended to the live case
manifest. Verify it exactly like a manifest line before using anything in it:
its `signature` with the step 2 recipe, its `entryHash` with the step 3
recipe, and its `prevHash` must equal the `entryHash` of the **last line** of
`manifest.jsonl`. Its `type` must be `export`, its `index` must equal the
number of entries in `manifest.jsonl`, and its `exportClass` must not be
`working-copy`. A signed entry of another type passes the other checks when the
chain is cut off just before it. Once verified, its `scope` / `captureIds` fields are the
authoritative statement of what this package encloses: `scope: "selection"`
means the operator deliberately exported a subset, and `captureIds` lists
exactly the captures whose files are enclosed. The manifest still covers the
whole case — the chain is never sliced.

This block checks the `type`, `exportClass`, `index` and `prevHash`:

```sh
failed=0
if [ ! -e manifest.jsonl ]; then
  echo "CHAIN MISSING: manifest.jsonl"; failed=1
elif ! held=$(jq -n '[inputs | objects] | length' manifest.jsonl); then
  echo "CHAIN UNREADABLE: manifest.jsonl"; failed=1
# White space gives the file a size and no entry. Only a file of no size can be an empty chain.
elif [ "$held" = 0 ] && [ -s manifest.jsonl ]; then
  echo "CHAIN EMPTY: manifest.jsonl holds no entry"; failed=1
elif [ ! -s export-entry.json ]; then
  echo "EXPORT ENTRY MISSING OR EMPTY: export-entry.json"; failed=1
elif ! faults=$(jq -rn --slurpfile chain manifest.jsonl '[inputs] as $read | $read[0] as $entry
    | if ($read | length) != 1 or ($entry | type) != "object" then "it is not one JSON object"
      else
        (if $entry.type != "export" then "its type is \($entry.type), not export" else empty end),
        (if $entry.exportClass == "working-copy" then "it records a working copy" else empty end),
        (if $entry.index != ($chain | length)
          then "its index is \($entry.index), and the manifest holds \($chain | length) entries"
          else empty end),
        (if $entry.prevHash != (if ($chain | length) == 0 then "" else $chain[-1].entryHash end)
          then "its prevHash is not the entryHash of the last line of the manifest"
          else empty end)
      end' export-entry.json); then
  echo "EXPORT ENTRY NOT CHECKED: jq failed on export-entry.json or manifest.jsonl"; failed=1
elif [ -n "$faults" ]; then
  echo "EXPORT ENTRY FAILS: $faults"; failed=1
elif [ "$held" != 0 ]; then
  echo "export entry follows the last line of manifest.jsonl"
# The rest is for an empty manifest: no member chain, nothing but plain files under
# lineage/, no exhibit and no file of one in the index, no signed scope, one Case
# named in both files, and the list of files whose Package Hash the entry signed.
elif ! others=$(find . -path './manifest.*.jsonl' -o -path './lineage/*/manifest.*.jsonl' \
    -o -path './lineage/*' ! -type f); then
  echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1
elif [ -n "$others" ]; then
  echo "CHAIN EMPTY: manifest.jsonl, in a Shared Case package"; failed=1
elif ! listed=$(jq -rn '[inputs]
  | if length != 1 or (.[0].captures | type) != "array" then error("no list of captures")
    elif (.[0] | has("exhibits")) and (.[0].exhibits | type) != "array" then
      error("exhibits is not a list")
    else [.[0] | .captures[], (.exhibits // [])[]
      | if .id == null then "" else .id | tostring end
      | if any(explode[]; . > 32) then . else "an exhibit with no id" end]
      | unique | join(", ") end' evidence.json); then
  echo "INDEX UNREADABLE: evidence.json"; failed=1
elif [ -n "$listed" ]; then
  echo "CHAIN EMPTY: manifest.jsonl, but evidence.json lists $listed"; failed=1
elif ! enclosed=$(jq -rn '[inputs]
  | if length != 1 or (.[0].artifacts | type) != "array" then error("no list of files")
    else [.[0].artifacts[].path | if type != "string" then error("a file with no path")
      else select(contains("/")) end] | unique | join(", ") end' evidence.json); then
  echo "INDEX UNREADABLE: evidence.json"; failed=1
elif [ -n "$enclosed" ]; then
  echo "CHAIN EMPTY: manifest.jsonl, but evidence.json lists files in a subfolder: $enclosed"; failed=1
elif ! stated=$(jq -rn --slurpfile index evidence.json --slurpfile entry export-entry.json \
    'def stated: type == "string" and . != "";
    if ($index | length) != 1 or ($entry | length) != 1 then error("not one JSON value")
    else $index[0].case.id as $case | $entry[0].caseId as $signed | $entry[0].timestamp as $time
      | if $entry[0].scope == "selection" then
          "export-entry.json declares a selection of exhibits"
        elif ($entry[0] | has("scope") or has("captureIds")) then
          "export-entry.json holds a scope or captureIds that no export of a whole Case writes"
        elif ($signed | stated | not) then "export-entry.json names no Case"
        elif ($case | stated | not) then "evidence.json names no Case"
        elif $signed != $case then
          "export-entry.json names Case \($signed), but evidence.json names Case \($case)"
        elif ($time | stated | not) then "export-entry.json states no time"
        else "The signed entry names Case \($signed) and the time \($time)" end
    end'); then
  echo "CASE NOT COMPARED: jq failed on export-entry.json or evidence.json"; failed=1
else
  case "$stated" in
    'The signed entry names Case '*)
      if ! files=$(jq -cSrn --slurpfile index evidence.json --slurpfile entry export-entry.json \
          'def plain: all(explode[]; . > 31 and . < 127);
    if ($index | length) != 1 or ($entry | length) != 1 then error("not one JSON value")
    else $entry[0].packageHash as $signed | $index[0].artifacts as $files
      | if $signed == null then "export-entry.json holds no packageHash"
        elif ($signed | type) != "string" or ($signed | length) != 64
          or ($signed | all(explode[]; (. > 47 and . < 58) or (. > 96 and . < 103)) | not) then
          "the packageHash of export-entry.json is not 64 lower-case hexadecimal characters"
        elif ($files | type) != "array" then "evidence.json holds no list of files"
        elif any($files[]; type != "object" or (.path | type) != "string"
          or (.sha256 | type) != "string" or (.sizeBytes | type) != "number") then
          "evidence.json lists a file without its path, sha256 or sizeBytes"
        else [$files[] | {path, sha256, sizeBytes: (.sizeBytes + 0)}]
          | if all(.[]; (.path | plain) and (.sha256 | plain)
              and (.sizeBytes | . >= 0 and . <= 9007199254740991 and . == floor)) then sort_by(.path)
            else "evidence.json lists a file whose path, sha256 or sizeBytes Birdbrain does not write" end
        end
    end'); then
        echo "PACKAGE HASH NOT COMPARED: jq failed on export-entry.json or evidence.json"; failed=1
      elif [ "${files#\[}" = "$files" ]; then
        echo "PACKAGE HASH NOT COMPARED: $files"; failed=1
      # A missing tool leaves this empty, which is no hash to compare.
      elif ! hashed=$(printf '%s' "$files" | sha256sum | cut -d' ' -f1) || [ -z "$hashed" ]; then
        echo "PACKAGE HASH NOT COMPARED: sha256sum printed no hash"; failed=1
      elif [ "$hashed" != "$(jq -r '.packageHash' export-entry.json)" ]; then
        echo "PACKAGE HASH MISMATCH: the list of files in evidence.json is not the one export-entry.json signed"; failed=1
      else
        echo "export entry is the first entry of the chain: the Case held no evidence at export. $stated"
      fi ;;
    'export-entry.json declares a selection of exhibits')
      echo "CHAIN EMPTY: manifest.jsonl, but $stated"; failed=1 ;;
    'export-entry.json holds a scope or captureIds that no export of a whole Case writes')
      echo "EXPORT ENTRY FAILS: $stated"; failed=1 ;;
    *) echo "CASE NOT NAMED: $stated"; failed=1 ;;
  esac
fi
[ "$failed" = 0 ]
```

The block exits non-zero with a line that names each requirement the entry
fails, and when either file is missing. It prints `CHAIN UNREADABLE` for a
`manifest.jsonl` that `jq` fails on, and `CHAIN EMPTY` for one that has a size and
holds no JSON object. It does not check the `signature` or the
`entryHash`: run the recipes of steps 2 and 3 for those. When `export-entry.json`
is missing, the paragraphs on `schemaVersion` below say what its absence means.

**A Case that held no evidence.** Its package holds an empty `manifest.jsonl`,
and its export entry is the first entry of the chain, with `index` 0 and an
empty `prevHash`. The block above then prints that the Case held no evidence at
export, with the `caseId` and the `timestamp` of the signed entry. Compare both
with what you were told about the Case: `evidence.json` is unsigned, and a
genuine package of another Case, or an earlier one of this Case, passes too.

For such a package only, the block also recomputes the Package Hash: the SHA-256
of the `artifacts` list of `evidence.json`, sorted by `path` and written as
canonical JSON. It prints `PACKAGE HASH MISMATCH` when that is not the
`packageHash` the entry signed, and `PACKAGE HASH NOT COMPARED` when the
`packageHash` is missing or malformed, or a row of the list is malformed. A list
that is absent, or a row with no `path`, prints `INDEX UNREADABLE` from an
earlier check. When `sha256sum` is missing or prints nothing, the block prints
`PACKAGE HASH NOT COMPARED` too. With step 1, a match binds every file the index
lists to the signed entry. It does not show that the folder holds no other file.
Apart from a member chain, a lineage chain or a token file, no verifier reports a
file that the index does not list.

For such a package, run step 1, the block above, and the recipes of
steps 2 and 3 with `line=$(cat export-entry.json)`, and stop there. The later
blocks have no entry to read. Five of them print `CHAIN MISSING OR EMPTY` and
exit non-zero on an empty `manifest.jsonl`, which is a failure for every other
package: the two in step 5 on exhibits of other kinds and on derived
files, the one in step 6 that reads token imprints, the one on receipt
stamps and the one on `merge` heads. The block in "Shared Case packages" that
looks for chains with no signed entry prints nothing and exits 0.

An empty `manifest.jsonl` also fails the package when `export-entry.json` is
absent, whatever version the index states, when the block above finds a member
chain, a lineage chain or an empty folder for one, and when `evidence.json`
lists an exhibit, or a file in a subfolder, where Birdbrain puts every file of
an exhibit: entries were then removed from the chain. An export entry that
declares `scope: "selection"` shows the same, because Birdbrain exports no
selection of nothing. An entry that holds a `scope` of any other value, or
`captureIds` with no `scope`, fails too: Birdbrain writes neither for a whole
Case. The package fails as well when the `caseId` of the entry is absent
or is not the `case.id` of `evidence.json`, because nothing
signed then says what this Case held, and when the Package Hash does not match,
because the entry was then signed for another package.

A package with **no** `export-entry.json` is not automatically an old one. The
only thing dating it is `evidence.json`'s `schemaVersion`, which names the era
the package was sealed in:

```sh
jq '.schemaVersion' evidence.json
```

Read it as a number: `2.0` and `2e0` are both version 2. If it prints
`null`, a string, or anything that is not a positive whole number, the index
states no era and Birdbrain's verifier fails it as malformed. So does
`verify.sh`, and so should a hand check: there is no stated era
for the leniency below to rest on, so an absent export entry cannot be excused
as an age. Birdbrain seals every package at version 2 or above with an
export entry. So when the index states 2 or above and the entry is
absent, either the file was removed or the index was changed: fail the package,
and accept no statement of its scope. Birdbrain's verifier and
`verify.sh` both fail such a package; a hand check should too.

Below 2 the version does not settle it. Packages that predate this file
were written at that version, and so were packages sealed with one, so an
absent entry is either an age or a removed file. Entries may also have been
removed from the end of the chain: with no export entry, a chain cut short with
its signatures kept can pass every step here. Verify the package as enclosing
every active capture, with no signed statement of its scope, and do not read
the version as dating it. The unsigned index cannot prove an era in either
direction: a version edited downward from 2 reaches this same lenient
reading and looks exactly like a genuinely old package, so a version below 2
is a claim, not a date. What settles it is knowing which build sealed this one.

**A Shared Case package always has an export entry**, whatever version its index
states, because Birdbrain wrote export entries before it wrote Shared Cases. A
Shared Case package with no `export-entry.json` fails in Birdbrain's verifier
and in `verify.sh`, and a block in Shared Case packages checks for it.

This threshold is fixed at 2. Later index versions raise
`schemaVersion` as the index gains fields, and they stay above it, so a
package sealed at 2 is never re-admitted to the lenient reading by a
newer Birdbrain.

**What the programmatic/binary verifier does vs. this runbook:** the binary
checks timestamp tokens **structurally only** (the token's message imprint binds
the capture's content hash, and the `.tst` bytes match the signed manifest
token). It does **not** verify the TSA's Cryptographic Message Syntax (CMS)
signature. That canonical check is step 6's `openssl ts -verify`. A binary PASS therefore means *integrity +
internal consistency*, **not** timestamp authenticity — this runbook's
`openssl ts -verify` is what proves the TSA actually signed the imprint.

## Package contents

| File | Role |
|---|---|
| `manifest.jsonl` | The Manifest: hash-linked entries, each signed except those older than per-entry signing (root of trust) |
| `signing-public-key.pem` | RSA public key for the per-entry signatures, except those of entries before an `import` entry, which verify under the key the first `import` after them carries (see step 2) |
| `verify.sh` | The steps below as a runnable script (see above) |
| `tsa-root.pem` | A copy of the authority's self-signed root. It becomes the anchor for step 6 only once step 6a checks its fingerprint against a source outside this package (absent when no root is bundled for the configured authority) |
| `tsa-intermediates.pem` | Responder + intermediate certs lifted from the tokens (chain-building only, never trusted on their own) |
| `pages/{captureId}.mhtml` | Captured content (hashed as `contentHash`) |
| `screenshots/{sha256}.png` | Captured screenshot (hashed as `screenshotHash`) |
| `transaction-records/{sha256}.warc.gz` | Transaction Record: the HTTP exchanges the browser handed over, as WARC records, with four credential header values replaced (see step 5); the entry's `inventory` accounts for any exchange it lacks or holds in part (hashed as `transactionRecordHash`, enclosed only for an entry that carries one) |
| `pdfs/{sha256}.pdf` | The page as a PDF (hashed as `pdfHash`, enclosed only for an entry that carries one) |
| `attachments/`, `images/`, `documents/` | Committed exhibits of other kinds, one file per exhibit named `{exhibitId}` plus its stored extension (hashed as the `exhibit` entry's `contentHash`) |
| `{exhibit directory}/{exhibitId}_{suffix}` | Derived files, enclosed beside the exhibit they were computed from — a capture's thumbnail sits in `pages/` (hashed as the `derivation` entry's `outputHash`) |
| `timestamps/*.tst` | RFC 3161 tokens, when present (see step 6c on their encoding) |
| `evidence.json` | Unsigned index (reconcile, do not trust) |
| `export-entry.json` | Signed export entry for this package — scope of the enclosed captures (absent only from packages whose `evidence.json` states a `schemaVersion` below 2; see Trust model) |
| `report.html`, `certification.html`, `notes.md` (when present), `VERIFY.md` | Documents with no signed entry of their own. Step 1 checks only those the unsigned index lists, and only against that index. Only the Package Hash in `export-entry.json` binds them, which Birdbrain's verifier checks. The steps here recompute it only for the package of a Case that held no evidence (see Trust model) |
| `manifest.{installationId}.jsonl` | Another member's signed chain, present only in a Shared Case package (see Shared Case packages) |
| `lineage/{sourceCaseId}/manifest.{installationId}.jsonl` | A member chain of the Case this one was forked from, present only in a fork's package |

## Step 1 — File hashes against the unsigned index

`sha256sum` each artifact and compare to `evidence.json`. This only proves the
files match the **untrusted** index — the authoritative content bind is step 5.

```sh
jq -r '.artifacts[] | "\(.sha256)  \(.path)"' evidence.json | sha256sum -c -
```

## Step 2 — Entry signature (`schemaVersion` 2 and above)

For a **signed** manifest entry, verify its RSA signature under the key that
signed it: the `sourcePublicKeyPem` of the first `import` entry after it, or
`signing-public-key.pem` when no `import` entry follows it (see Trust
model). The signature is over the **bare `entryHash` hex string** with **no
trailing newline** — a stray newline makes verification fail spuriously.
Skip an entry with no `signature` field only when its `schemaVersion` is 1 and
its `type` is `capture` or `deletion` (see Trust model). At 2 or above a
missing signature fails the package, and so it does at any other value or with
no `schemaVersion` at all. `verify.sh` applies the same rule and names
the entry.

```sh
# Pick an entry (e.g. the first line):
line=$(sed -n '1p' manifest.jsonl)
# The key it verifies under; -j writes the carried key byte for byte.
n=$(echo "$line" | jq -r '.index')
jq -jn --argjson n "$n" \
  'first(inputs | select(.type == "import" and .index > $n) | .sourcePublicKeyPem) // empty' \
  manifest.jsonl > entry-key.pem
[ -s entry-key.pem ] || cp signing-public-key.pem entry-key.pem
sha256sum entry-key.pem   # the fingerprint certification.html states for this entry's key
printf %s "$(echo "$line" | jq -r '.entryHash')" > entryhash.txt   # NO newline
echo "$line" | jq -r '.signature' | base64 -d > sig.bin
openssl dgst -sha256 -verify entry-key.pem -signature sig.bin entryhash.txt
# => "Verified OK"
```

## Step 3 — Recompute `entryHash` (canonicalization recipe)

`sha256sum` + `openssl` alone cannot detect a body-field edit that left
`entryHash`/`signature` intact. Recompute `entryHash` from the entry body:
strip `entryHash` and `signature`, canonicalize, and hash.

```sh
echo "$line" | jq -cS 'del(.entryHash, .signature)' | tr -d '\n' | sha256sum
# compare the hex to: echo "$line" | jq -r '.entryHash'
```

**Where a hand recompute can differ from Birdbrain's.** Manifest keys are fixed
ASCII, so `jq`'s codepoint key sort matches Birdbrain's. What *can*
differ: (a) string **escaping** of non-ASCII / control characters in values
like `url` / `operatorName` / `title`, and (b) **number formatting** of
`index` / `sizeBytes`. Both `jq -c` and Birdbrain emit minimal integer forms
and UTF-8 literals, so they agree in practice; if a hand recompute ever
disagrees, look here first.

## Step 4 — Chain linkage

Confirm each entry's `prevHash` equals the prior entry's `entryHash`, and
`index` increments from 0.

```sh
jq -r '"\(.index) \(.prevHash) \(.entryHash)"' manifest.jsonl
```

## Step 5 — Content bind (the exhibit files themselves)

For each `type: "capture"` entry, confirm the actual captured bytes match the
hash **inside that signed entry** (NOT the value in `evidence.json`): the
page, the screenshot, the Transaction Record and the PDF. Without this you could
verify a pristine signed chain yet never confirm the captured bytes are the ones
it attests.

**Selection-scoped packages:** if a **verified** `export-entry.json` (see
Trust model) carries `scope: "selection"`, only the exhibits listed in its
`captureIds` are enclosed — run this step for those and expect the others
absent. That field carries exhibit ids of every kind: a capture's exhibit id IS
its capture id, so one list scopes the whole package. Only the signed entry can
account for an absent exhibit; never accept that explanation from
`evidence.json` or the report.
Without a verified selection scope, every capture entry with no later
`deletion` entry must be present and must match. An **absent**
`export-entry.json` is not a verified whole-case scope: run the era check in
Trust model before reading it as one.

```sh
# Content:
failed=0
id=$(echo "$line" | jq -r '.captureId')
want=$(echo "$line" | jq -r '.contentHash // empty')
if [ -z "$want" ]; then
  echo "CONTENT MISMATCH: no expected hash"; failed=1
else
  got=$(sha256sum "pages/$id.mhtml" | cut -d' ' -f1)
  [ "$want" = "$got" ] && echo "content OK" || { echo "CONTENT MISMATCH"; failed=1; }
fi

# Screenshot (if the entry has screenshotHash; the file is named by that hash):
shot=$(echo "$line" | jq -r '.screenshotHash // empty')
if [ -n "$shot" ]; then
  got=$(sha256sum "screenshots/$shot.png" | cut -d' ' -f1)
  [ "$shot" = "$got" ] && echo "screenshot OK" || { echo "SCREENSHOT MISMATCH"; failed=1; }
fi

# Transaction Record and PDF, by the screenshot's rule:
record=$(echo "$line" | jq -r '.transactionRecordHash // empty')
if [ -n "$record" ]; then
  got=$(sha256sum "transaction-records/$record.warc.gz" | cut -d' ' -f1)
  [ "$record" = "$got" ] && echo "transaction record OK" || { echo "TRANSACTION RECORD MISMATCH"; failed=1; }
fi
pdf=$(echo "$line" | jq -r '.pdfHash // empty')
if [ -n "$pdf" ]; then
  got=$(sha256sum "pdfs/$pdf.pdf" | cut -d' ' -f1)
  [ "$pdf" = "$got" ] && echo "pdf OK" || { echo "PDF MISMATCH"; failed=1; }
fi

# Non-zero if any file above differs from its signed hash:
[ "$failed" = 0 ]
```

Each block in this step prints a line for every file it checks, and exits
non-zero if any of them differs from its signed hash. The content block also
exits non-zero when `$line` holds no `contentHash`, as in a shell where
step 2 did not set it.

An entry with no `screenshotHash`, `transactionRecordHash` or `pdfHash`
anchors no such file, so there is nothing to check for it, and Birdbrain
encloses no Transaction Record or PDF for an entry that lacks its hash. An
entry that carries one anchors the file that hash names: a missing file, or one
whose hash differs, fails the package, as a changed page does.

**What the Transaction Record holds of credentials.** Before Birdbrain writes a
Transaction Record, it replaces the values of four headers, `Cookie`,
`Set-Cookie`, `Authorization` and `Proxy-Authorization`, with a marker. The
headers are present, their values are not. The capture entry's
`inventory.transactionRecord.replacedHeaders` names each header whose value
was replaced, and Birdbrain's verifier quotes that list. A token anywhere else
stays in the record: in a URL, in a response body, in any other header, and in
a request body of a `background` record, the record a `background` Capture
made, which a Duplicate of that Capture carries byte for byte.

**Exhibits of other kinds.** A capture is one kind of exhibit; an attachment,
image or document committed to the case is another, and each has its own signed
`exhibit` entry carrying an exhibit number, the path the tool stores it at and
its `contentHash`. The package encloses those bytes at the part of that path
inside the case directory — drop the leading case-id segment — so
`{caseId}/documents/{exhibitId}.pdf` is enclosed as
`documents/{exhibitId}.pdf`. Deleted and out-of-selection exhibits are
expected absent on exactly the same terms as captures.

```sh
list=$(mktemp)
failed=0
if [ ! -e manifest.jsonl ]; then
  echo "CHAIN MISSING OR EMPTY: manifest.jsonl"; failed=1
elif ! jq -c 'select(.type == "exhibit")' manifest.jsonl >"$list"; then
  echo "CHAIN UNREADABLE: manifest.jsonl"; failed=1
elif ! jq -en 'any(inputs; type == "object")' manifest.jsonl >/dev/null; then
  echo "CHAIN MISSING OR EMPTY: manifest.jsonl"; failed=1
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
```

**Derived files.** A derived file is bytes the tool computed FROM an exhibit —
a thumbnail, extracted text, document metadata — anchored by its own
`derivation` entry naming the parent exhibit, the derivation, the output path
and the output hash. It carries no exhibit number of its own: it is cited by its
parent and its derivation. The package encloses it beside its parent, under the
parent's directory.

Bind it by the entry that names THAT parent and THAT path, never by an entry's
position in the file: an index says where an entry sits, not what it is about.

```sh
list=$(mktemp)
failed=0
if [ ! -e manifest.jsonl ]; then
  echo "CHAIN MISSING OR EMPTY: manifest.jsonl"; failed=1
elif ! jq -c 'select(.type == "derivation")' manifest.jsonl >"$list"; then
  echo "CHAIN UNREADABLE: manifest.jsonl"; failed=1
elif ! jq -en 'any(inputs; type == "object")' manifest.jsonl >/dev/null; then
  echo "CHAIN MISSING OR EMPTY: manifest.jsonl"; failed=1
fi
while IFS= read -r d; do
  parent=$(printf '%s' "$d" | jq -r '.parentExhibitId')
  ppath=$(jq -rn --arg p "$parent" \
    'first(inputs | select(.type == "exhibit" and .exhibitId == $p) | .path) // empty' \
    manifest.jsonl)
  if [ -n "$ppath" ]; then dir=$(dirname "$(printf '%s' "$ppath" | cut -d/ -f2-)"); else dir=pages; fi
  rel="$dir/$(basename "$(printf '%s' "$d" | jq -r '.outputPath')")"
  want=$(printf '%s' "$d" | jq -r '.outputHash')
  got=$(sha256sum "$rel" | cut -d' ' -f1)
  [ "$want" = "$got" ] && echo "derived $rel OK" || { echo "DERIVED FILE MISMATCH: $rel"; failed=1; }
done <"$list"
rm -f "$list"
[ "$failed" = 0 ]
```

Both blocks above also exit non-zero when `manifest.jsonl` is missing or
holds no JSON object, printing `CHAIN MISSING OR EMPTY`, and when `jq` fails
on it, printing `CHAIN UNREADABLE`.

## Step 6 — Timestamp (the authority's signature)

**Birdbrain's verifier does not do this step**: it checks each token's imprint,
not the authority's signature. Verify each RFC 3161 token's CMS signature up to
an independently trusted root.

**6a. Confirm the trust anchor before using it.** `tsa-root.pem` is a
convenience copy shipped inside the package; anyone who can rewrite the package
can swap it. It becomes an anchor only once you have checked its fingerprint
against a source outside the package — the authority's published value, or the
same root already in your operating system's trust store. For Birdbrain's default
authority the root is DigiCert Trusted Root G4, published fingerprint:

```
SHA-256 55:2F:7B:DC:F1:A7:AF:9E:6C:E6:72:01:7F:4F:12:AB:F7:72:40:C7:8E:76:1A:C2:03:D1:D9:D2:0A:C8:99:88
```

```sh
openssl x509 -in tsa-root.pem -noout -subject -issuer -fingerprint -sha256
# subject and issuer must be identical (self-signed); fingerprint must match above
```

If `tsa-root.pem` is absent, Birdbrain was set to a non-default authority at
export and no anchor is bundled: obtain the root of the authority that signed the
token yourself and use it as `-CAfile` below. Never use `tsa-intermediates.pem` as
`-CAfile` — those certificates came out of the tokens being checked, so
trusting them proves nothing.

**6b. Verify each token.** Take the list from the signed manifest, not from
`ls timestamps/`: every token is also carried base64-encoded in its own signed
entry (`jq -r 'select(.type == "timestamp" and (.subject // "content") == "content" and (.tsaToken | type) == "string") | "\(.captureContentHash) \(.tsaToken)"' manifest.jsonl`),
so a `.tst` deleted from the package is visible there and invisible in a
directory listing. Walk the exhibits step 5 still requires present — captures
and committed exhibits of every other kind alike, active, and inside the
selection if one is declared — and look up each one's token by
its `contentHash`. An entry can name a hash that its token does not attest, so
read each token's own message imprint, in manifest order, and use the first
token whose imprint is that hash. This block does that for one `contentHash`,
in each chain the package holds. Another member's exhibit has its tokens in that
member's chain, `manifest.{installationId}.jsonl`, or, when the Case was
forked, in `lineage/{sourceCaseId}/manifest.{installationId}.jsonl`. Save the
block to a file outside the package and run `sh <file>` in the package
directory. Do not paste it at a prompt: zsh rewrites part of it there, and can
then report a sound token as unreadable:

```sh
parse_der() { # output file, asn1parse arguments
  parsed_to=$1; shift
  openssl asn1parse -inform DER "$@" >"$parsed_to" 2>/dev/null && return
  read -r extent <"$parsed_to" || return 1
  extent=${extent#*hl=}; extent=${extent%% cons:*}
  extent="${extent%% *}+${extent##*[ =]}"
  case "$extent" in *[!0-9+]* | +* | *+) return 1 ;; esac
  openssl asn1parse -inform DER "$@" -length "$(($extent))" >"$parsed_to" 2>/dev/null
}
token_imprint() { # token file, scratch file
  parse_der "$2" -in "$1" || return 1
  octets=$(grep -m1 "OCTET STRING" "$2") || return 1
  offset=${octets%%:*}
  parse_der "$2" -in "$1" -strparse "${offset##* }" || return 1
  octets=$(grep -m1 "OCTET STRING" "$2") || return 1
  octets=${octets#*:*:}
  case "${octets%%:*}" in *"[HEX DUMP]") ;; *) return 1 ;; esac
  printf "%s\n" "${octets#*:}" | tr A-F a-f
}
hash=<contentHash>
chains=$(mktemp)
list=$(mktemp)
token=$(mktemp)
parsed=$(mktemp)
failed=0
named=0
attested=0
[ -e manifest.jsonl ] || { echo "CHAIN MISSING OR EMPTY: manifest.jsonl"; failed=1; }
# find lists the chains, because some shells stop at a file pattern that matches nothing.
{ echo manifest.jsonl &&
  find . -path './manifest.*.jsonl' -o -path './lineage/*/manifest.*.jsonl'; } >"$chains" ||
  { echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1; }
while IFS= read -r chain; do
  chain=${chain#./}
  [ -e "$chain" ] || continue
  if ! jq -c --arg h "$hash" 'select(.type == "timestamp" and (.subject // "content") == "content" and (.tsaToken | type) == "string")
    | select(.captureContentHash == $h)' "$chain" >"$list"; then
    echo "CHAIN UNREADABLE: $chain"; failed=1; : >"$list"
  elif [ "$chain" = manifest.jsonl ] &&
    ! jq -en 'any(inputs; type == "object")' "$chain" >/dev/null; then
    echo "CHAIN MISSING OR EMPTY: $chain"; failed=1
  fi
  found=''
  while [ -z "$found" ] && IFS= read -r stamp; do
    named=$((named + 1))
    # A token that does not decode or parse is passed over, like one that attests something else.
    # White space and control characters come out of the token, as they do in verify.sh.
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
```

The enclosed file is the one with a SHA-256 the block prints
(`sha256sum timestamps/*.tst`): no enclosed file with those bytes is a
failure, not an absence of work, even when a deleted capture shares that hash.
A package encloses one token for each content hash. When members of a Shared
Case each recorded and stamped the same bytes, the block prints a line for each
of their chains, and it is a failure only when no enclosed file has any of the
printed SHA-256 values.
A content hash with signed tokens of which none has that hash as its imprint is
a failure too, and the block prints `NO TOKEN ATTESTS`. When it prints `no signed
token names`, the package makes no trusted-time claim for that exhibit, which is
not a failure of the package, although the block still exits non-zero.
When it prints `CHAINS NOT LISTED`, `find` did not read the whole package or the
list could not be written, so a chain can be missing from the result: correct
that and run the block again.
When two exhibits share a Content Hash, this step checks only the first signed
token whose imprint is that hash, by hand and in `verify.sh`: a later one
is not verified. In a Shared Case that one is the enclosed token, and another
chain's token over the same hash is not verified.
A token the block passes over, or that no such exhibit leads you to, is expected
absent, as a deleted capture's page and screenshot are in step 5.

The `.tst` files are bare RFC 3161 tokens, each a `TimeStampToken`, not full
`TimeStampResp` structures, so `-token_in` is required — without it OpenSSL
reports an ASN.1 error, not a verdict.

```sh
openssl ts -verify -digest <contentHash> -in timestamps/<token>.tst -token_in \
  -CAfile tsa-root.pem -untrusted tsa-intermediates.pem
# => "Verification: OK"
```

A token whose imprint matches the content hash but whose TSA signature is invalid
(a forged token) PASSES the binary's structural check and is caught **only**
here. That is why this runbook's `openssl ts -verify` — not the binary — is the
check that shows the authority signed the token.

A Shared Case package can also carry **receipt stamps**: `timestamp` entries
with `subject` set to `entry`, which the binary reports as `merge <n> receipt
timestamp`. Each binds the `entryHash` of a `merge` entry, not a content hash,
and states that the authority saw that hash at the time in the token. Because an
Entry Hash covers the entry's `prevHash` and a `merge` names the head it
received from each member, the receipt bounds the time by which the writer of
that chain held every entry before the `merge` and every entry up to each
named head. It is not a trusted time for any Exhibit, it does not say when
anything was captured, and it does not say the writer held those entries no
earlier. The token sits only in the signed line, with no `.tst` file, so decode
it from there and verify it over the `merge` entry's `entryHash`. A receipt binds
a `merge` of the chain it sits in, so look the `merge` up in that same file,
for `manifest.jsonl` and for every member and lineage chain alike:

```sh
receipt=$(mktemp)
chains=$(mktemp)
list=$(mktemp)
owners=$(mktemp)
failed=0
[ -e manifest.jsonl ] || { echo "CHAIN MISSING OR EMPTY: manifest.jsonl"; failed=1; }
# find lists the chains, because some shells stop at a file pattern that matches nothing.
{ echo manifest.jsonl &&
  find . -path './manifest.*.jsonl' -o -path './lineage/*/manifest.*.jsonl'; } >"$chains" ||
  { echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1; }
while IFS= read -r chain; do
  chain=${chain#./}
  [ -e "$chain" ] || continue
  # A member who has written nothing holds an empty chain, which passes; the package's own
  # chain must hold an entry.
  if ! jq -c 'select(.type == "timestamp" and .subject == "entry" and (.tsaToken | type) == "string")' "$chain" >"$list"; then
    echo "CHAIN UNREADABLE: $chain"; failed=1
  elif [ "$chain" = manifest.jsonl ] &&
    ! jq -en 'any(inputs; type == "object")' "$chain" >/dev/null; then
    echo "CHAIN MISSING OR EMPTY: $chain"; failed=1
  fi
  # Read from a file, not a pipe: a pipeline's status is its last command's, which drops
  # jq's, and sh and bash run a piped loop in a subshell, which drops the loop's flag.
  while IFS= read -r r; do
    hash=$(printf '%s' "$r" | jq -r '.captureContentHash')
    idx=$(jq -rn --arg h "$hash" \
      'first(inputs | select(.type == "merge" and .entryHash == $h) | .index) // empty' "$chain")
    if [ -z "$idx" ]; then
      echo "RECEIPT NAMES NO MERGE: entry $(printf '%s' "$r" | jq -r '.index') of $chain"
      failed=1
      continue
    fi
    printf '%s' "$r" | jq -r '.tsaToken' | openssl base64 -d -A >"$receipt"
    if openssl ts -verify -digest "$hash" -in "$receipt" -token_in \
      -CAfile tsa-root.pem -untrusted tsa-intermediates.pem >/dev/null 2>&1; then
      echo "receipt OK: merge #$idx of $chain"
    else
      echo "RECEIPT FAIL: merge #$idx of $chain"
      failed=1
    fi
  done <"$list"
done <"$chains"
# The chain that holds the roster: manifest.jsonl, unless its entries since its last import
# hold no member-add. Then it is the member chain whose first such entry names its own member
# the Owner, once a merge in manifest.jsonl names that chain at or past that entry.
segment=$(jq -rs 'map(objects) | (map(select(.type == "import") | .index) | max // 0) as $cut
  | [.[] | select(.index >= $cut)]
  | if any(.[]; .type == "member-add") then "roster"
    elif any(.[]; .type == "member-add" or .type == "member-revoke" or .type == "merge" or .type == "exclude"
      or (.type == "exhibit" and .memberCode != null)) then "member" else "none" end' \
  manifest.jsonl 2>/dev/null)
claims=0
unread=0
if [ "$segment" = member ] || [ "$segment" = none ]; then
  while IFS= read -r chain; do
    chain=${chain#./}
    case "$chain" in manifest.jsonl | lineage/*) continue ;; esac
    [ -e "$chain" ] || continue
    claim=$(jq -rs --arg chain "$chain" 'map(objects)
      | (map(select(.type == "import") | .index) | max // 0) as $cut
      | first(.[] | select(.index >= $cut and .type == "member-add"))
      | select(.role == "owner" and (.memberPublicKeyPem | type) == "string"
        and (.index | type) == "number"
        and "manifest.\(.memberInstallationId).jsonl" == $chain)
      | "\(.index) \(.memberInstallationId)"' "$chain" 2>/dev/null) || { unread=1; continue; }
    [ -n "$claim" ] || continue
    claims=$((claims + 1))
    if [ "$(jq -s --arg id "${claim#* }" --argjson at "${claim%% *}" '[.[] | objects
      | select(.type == "merge") | .heads[]? | objects | select(.installationId == $id)
      | .index | numbers] | (max // -1) >= $at' manifest.jsonl)" = true ]; then
      echo "$chain" >>"$owners"
    else
      echo "OWNER CHAIN NOT ANCHORED: $chain"; failed=1
    fi
  done <"$chains"
  [ "$claims" -le 1 ] || { echo "OWNER CLAIMED BY $claims CHAINS"; failed=1; }
  # A member's chain names no roster, so one it can read must claim the Owner.
  if [ "$segment" = member ] && [ "$claims" = 0 ] && [ "$unread" = 0 ]; then
    echo "OWNER CHAIN MISSING: manifest.jsonl is a member's chain"; failed=1
  fi
fi
[ -s "$owners" ] || echo manifest.jsonl >"$owners"
while IFS= read -r owner; do
  # In a package a member exported, manifest.jsonl is the chain of the member whose key
  # signing-public-key.pem is.
  if [ "$owner" = manifest.jsonl ]; then exporter=; else exporter=$(cat signing-public-key.pem); fi
  # A key compares as verify.sh compares it: CRLF read as LF, blank ends trimmed.
  if jq -rs --arg exporter "$exporter" 'def blank: . == 32 or (. >= 9 and . <= 13) or . == 160
      or . == 5760 or (. >= 8192 and . <= 8202) or . == 8232 or . == 8233 or . == 8239
      or . == 8287 or . == 12288 or . == 65279;
    def key: split("\r\n") | join("\n") | explode as $c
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
      | if $import == null then "\(.memberCode) manifest.\(.memberInstallationId).jsonl"
        else "\(.memberCode) lineage/\($import.sourceCaseId)/manifest.\(.memberInstallationId).jsonl" end]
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
[ "$failed" = 0 ]
```

The block exits non-zero on any `RECEIPT FAIL` or `RECEIPT NAMES NO MERGE`, in any
chain it reads. It also exits non-zero on `CHAIN UNREADABLE`, for a chain `jq`
fails on, and on `CHAIN MISSING OR EMPTY`, when `manifest.jsonl` is missing or
holds no JSON object.

On `CHAINS NOT LISTED` it exits non-zero as well: `find` did not read the whole
package or the list could not be written, so a chain can be missing from the
result.

It also exits non-zero on `MEMBER CHAIN MISSING`, naming a member chain the roster
requires and the package does not hold, whether or not any chain holds a receipt.
The roster is the one in `manifest.jsonl` unless its entries since its last
`import` hold no `member-add`. Then it is the member chain whose own first
`member-add` since its last `import` names that chain's member with role
`owner`, and only once a `merge` in `manifest.jsonl` names that chain at or
past that `member-add`. The block prints `OWNER CHAIN NOT ANCHORED` for a chain
that claims the Owner with no such `merge`, and `OWNER CLAIMED BY` when more
than one chain claims the Owner. When those entries of `manifest.jsonl` hold no
`member-add` but do hold another entry only a Shared Case writes, it is a
member's chain, and the block prints `OWNER CHAIN MISSING` when every member
chain reads and none claims the Owner. Each of these exits non-zero.
The roster requires a chain for every member a `member-add` names except the
Owner, and except a member revoked before any `merge` named its chain, since the
Owner never received that chain. In a fork, the roster in the entries before each
`import` is the source Case's, and its members' chains sit under
`lineage/{sourceCaseId}/`. A member who has written nothing holds an
empty chain file, which counts as present. The member who exported the package
holds `manifest.jsonl`, so the roster needs no other file for that member.

A `timestamp` entry whose `tsaToken` is present but is not a string, `null`
included, is malformed, whatever its `subject`. Both filters above skip it, and
the binary rejects the chain that holds it, so it is a failure, not an entry with
no token. `verify.sh` fails the package for such an entry in any chain
it reads to its end. To run the check by hand,
`jq -r 'select(.type == "timestamp" and has("tsaToken") and (.tsaToken | type) != "string") | .index' <chain>`
prints the index of each such entry. Run it over `manifest.jsonl` and every
member and lineage chain: any index it prints is a failure.

**6c. A parser that enforces the Distinguished Encoding Rules (DER) may refuse
to read the token. That is an encoding deviation by the authority, not
tampering.** DER requires the members of a `SET OF` — which is what the CMS
`certificates` field carrying the responder's chain is — to appear sorted by their encodings
(X.690 §11.6). Birdbrain's default authority, DigiCert, returns tokens whose
`certificates` are not in that order, so a library that enforces the rule
rejects the token outright instead of reporting a verdict — `rfc3161-client`,
for one, raises `Invalid Set Ordering Error`. Birdbrain keeps the certificates
in the order the authority sent them.

Such a refusal is **not** evidence that this package was altered, and it is not a
failed verification. The `certificates` set sits outside the data the TSA's
signature covers, so its order can neither break nor repair that signature, and
the imprint that binds the token to the content hash is untouched by it. Treat
`openssl ts -verify` (step 6b) as the reference check: it accepts the encoding,
and it is the check that shows the authority signed the token. A strict
parser's refusal is a statement about the issuing authority's encoder.

Which authority issued a token is carried by the responder certificate embedded
in the token, not by its `TSTInfo`: DigiCert leaves `TSTInfo`'s optional
`tsa` field unset, so `openssl ts -reply -text` prints `TSA: unspecified`
for it and names nobody. Read the embedded certificates instead — the authority
appears in their subject lines:

```sh
openssl pkcs7 -inform DER -in timestamps/<token>.tst -print_certs -noout
```

Birdbrain measures this deviation over its own sample tokens: the DigiCert
samples carry it and the IdenTrust samples and those of SINPE, run by the
Central Bank of Costa Rica, do not, so an authority of the latter kind is not
expected to produce it. That measurement covers `SET` ordering and length form
only, so a token it finds clean is not thereby guaranteed to satisfy every DER
rule.

## Shared Case packages (manifest schema 4)

A package of a Shared Case holds one chain per member, and verifying it needs a
verifier that reads manifest schema 4. An older one reports "verifier too
old", which is not a verdict about the package. `manifest.jsonl` is the chain of
the member who exported the package, signed by `signing-public-key.pem`. Every other
member's chain sits beside it as `manifest.{installationId}.jsonl`. A package
of a Case nobody shared has none of these files, and the blocks below print
nothing for it. The one exception is the package of a Case that held no evidence
(see Trust model): the block on `merge` heads prints `CHAIN MISSING OR EMPTY` for
its empty `manifest.jsonl`.

`verify.sh` runs this section as step 4a, *member chains of a Shared Case*,
between step 4 and step 5, and prints it only for a package that carries a member
chain, a lineage chain, an entry of a type only a Shared Case writes (`member-add`, `member-revoke`, `merge`, `exclude`),
or an `exhibit` entry with a `memberCode`. For each member chain it prints
the member's code and installation id, how many entries verified, and the key
they verified under, named as "the key the Owner's member-add for it carries"
with the SHA-256 of that key's PEM text, as step 2 prints for the enclosed
key. It checks every `merge` head and every citation, and that every
`exclude` names an Exhibit its author's chain holds.
A member chain holding an entry from a newer schema than the script reads is
reported as `INCOMPLETE`, never as a pass: the entries before that entry are
checked and nothing after it is read. Step 5 then binds each other
member's Exhibits to the chain their author signed, as it binds this package's
own.

The Owner's chain is the one whose `member-add` entries name the members; the
first names the Owner itself with role `owner`. Each `member-add` carries that
member's `memberPublicKeyPem`: run steps 2 to 4 over each member's chain with
that key in place of `signing-public-key.pem`. When `manifest.jsonl` is not the
Owner's chain, first find the `merge` in it that names the Owner's chain: the
head it names must sit at or past the Owner's own `member-add`, which binds the
Owner's key to the exporting member's signature.

```sh
# The roster of each Case: every member-add, whichever chain holds it, led by
# the Case id it names. A fork's history holds its source Case's roster.
cat manifest*.jsonl | jq -r 'select(.type == "member-add") | "\(.caseId) \(.memberCode) \(.role) \(.memberInstallationId)"'
```

A fork continues the source Owner's chain: the entries before its `import`
entry are the source Case's, and they verify under the key that `import`
carries, as step 2 resolves it. The source Case's other member chains sit under
`lineage/{sourceCaseId}/`, and they verify as above with the roster
read from the entries before the `import`.

**Another member's chain that holds entries must hold a signed one**, and so must
a lineage chain and the chain of a revoked member. Writing an unsigned entry
needs no key, so without a signed entry anyone could have written the chain. Such
a chain fails the package, and nothing in it is accepted. Birdbrain signed
entries before it wrote Shared Cases, so it never wrote one. An entry counts as
signed when its `schemaVersion` is 2 or above in a chain that passed
steps 2 to 4: a `signature` field on a `schemaVersion` 1 entry shows nothing,
because no step checks it. An empty chain passes, because its member has written
nothing. The Owner's chain can begin with unsigned entries, because the signed
`member-add` entries follow them.

This block names each such chain, and an `export-entry.json` that is absent from
a Shared Case package:

```sh
chains=$(mktemp)
failed=0
shared=0
# find lists the chains, because some shells stop at a file pattern that matches nothing.
{ echo manifest.jsonl &&
  find . -path './manifest.*.jsonl' -o -path './lineage/*/manifest.*.jsonl'; } >"$chains" ||
  { echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1; }
while IFS= read -r chain; do
  chain=${chain#./}
  if [ ! -e "$chain" ]; then
    echo "CHAIN MISSING: $chain"; failed=1
  elif [ "$chain" = manifest.jsonl ]; then
    # An entry only a Shared Case writes.
    if ! signal=$(jq -n '[inputs] | any(.[] | objects; .type == "member-add" or .type == "member-revoke" or .type == "merge" or .type == "exclude"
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
if [ "$shared" = 1 ] && [ ! -e export-entry.json ]; then
  echo "EXPORT ENTRY MISSING: export-entry.json"; failed=1
fi
rm -f "$chains"
[ "$failed" = 0 ]
```

The block also exits non-zero on `CHAIN MISSING`, for a `manifest.jsonl` that is
absent, on `CHAIN UNREADABLE`, for a chain `jq` fails on, and on `CHAINS NOT
LISTED`, when `find` did not read the whole package or the list could not be
written.

Every `merge` names the head of another member's chain it received, and each
head must be an entry in that member's chain, in the Case the `merge` belongs
to, with the same `entryHash`. A `merge` in a lineage chain belongs to that
chain's Case, and one in a fork's history to the source Case its next `import`
names. In a source Case, a member's chain is its lineage chain, and the source
Owner's is the history of the chain whose `import` names that Case. One
installation can hold a chain in both Cases, so the Case decides which file to
read:

```sh
chains=$(mktemp)
heads=$(mktemp)
failed=0
[ -e manifest.jsonl ] || { echo "CHAIN MISSING OR EMPTY: manifest.jsonl"; failed=1; }
# find lists the chains, because some shells stop at a file pattern that matches nothing.
{ echo manifest.jsonl &&
  find . -path './manifest.*.jsonl' -o -path './lineage/*/manifest.*.jsonl'; } >"$chains" ||
  { echo "CHAINS NOT LISTED: the list of chains is incomplete"; failed=1; }
while IFS= read -r f; do
  f=${f#./}
  [ -e "$f" ] || continue
  case "$f" in
    lineage/*) chain_case=$(basename "$(dirname "$f")") ;;
    *) chain_case= ;;
  esac
  # "-" stands for this Case.
  if ! jq -rs --arg chain_case "$chain_case" '. as $chain | .[] | select(.type == "merge") | . as $merge
    | (if $chain_case != "" then $chain_case
       else (first($chain[] | select(.type == "import" and .index > $merge.index)) | .sourceCaseId) // "-"
       end) as $merge_case
    | .heads[] | "\($merge_case) \(.installationId) \(.index) \(.entryHash)"' "$f" >>"$heads"; then
    echo "CHAIN UNREADABLE: $f"; failed=1
  elif [ "$f" = manifest.jsonl ] &&
    ! jq -en 'any(inputs; type == "object")' "$f" >/dev/null; then
    echo "CHAIN MISSING OR EMPTY: $f"; failed=1
  fi
done <"$chains"
# Read from a file, not a pipe: a pipeline's status is its last command's, which drops
# jq's, and sh and bash run a piped loop in a subshell, which drops the loop's flag.
while read -r merge_case id index hash; do
  if [ "$merge_case" = "-" ]; then
    chain="manifest.$id.jsonl"
    [ -e "$chain" ] || chain=manifest.jsonl
  else
    chain="lineage/$merge_case/manifest.$id.jsonl"
    if [ ! -e "$chain" ]; then
      chain=manifest.jsonl
      while IFS= read -r c; do
        c=${c#./}
        case "$c" in lineage/*) continue ;; esac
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
```

The block exits non-zero on any `head MISMATCH`, and on `CHAIN UNREADABLE`, for a
chain `jq` fails on, even when every head it could read matches. It also exits
non-zero on `CHAIN MISSING OR EMPTY`, when `manifest.jsonl` is missing or holds
no JSON object, and on `CHAINS NOT LISTED`, when `find` did not read the whole
package or the list could not be written, so a chain can be missing from the
result.

An `exclude` in the Owner's chain records that the Owner excluded an Exhibit.
The Exhibit stays in the package, its entry stays in its author's chain, and
steps 1 and 5 still apply to it: an exclusion is listed, never applied by
leaving the Exhibit out.
