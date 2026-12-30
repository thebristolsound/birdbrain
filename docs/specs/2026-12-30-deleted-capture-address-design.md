# Leave a deleted Capture's address out of an Evidence Package: design

**Date:** 2026-12-30

**Status:** Proposed. The maintainer has decided nothing yet. No code exists, and
[ADR-0009](../adr/0009-selection-exports-ship-the-full-manifest.md) stands unchanged. The change it
would need is written out [below](#proposed-amendment-to-adr-0009), as text only.

**Issue:** [#583](https://github.com/thebristolsound/birdbrain/issues/583)

**Audience:** the maintainer, who decides, and whoever then builds it.

**Frame of reference:** Birdbrain at `1d97dc39d`, which reads manifest schema 8. Every
`file:line` below is at that commit. The newest tagged release then was 1.0.1-beta.27.

## Answer

**It can work, but not in its first form, and it has a cost the maintainer should weigh.** An
export can leave out the whole Manifest line of a deleted Capture and still prove the chain. A
trial on a package that the app's own export wrote removed every copy of the address, and a
patched verifier passed the result.

Four findings decide the shape:

1. **An unsigned gap is not safe.** Without the text of a line, nobody can check which line came
   before it. In the trial, two genuine lines were swapped for two from another Case with no key,
   and every line still checked out. The gap needs a new statement, signed by the exporter.
2. **Signing the gap also fixes the message.** Verifiers since 1.0.1-beta.22 then say "verifier too
   old" instead of calling the package broken.
3. **It is only safe for lines that the exporter signed.** An imported Case and a Shared Case hold
   lines signed by another installation. With a gap there, the exporter's key alone could replace
   that installation's earlier lines, and the package would still pass. So the design allows a gap
   only in the exporter's own part of the chain. A deleted Capture that came with an import, or from
   a teammate, keeps its address in the package.
4. **The cost is a weaker proof of history.** A trusted timestamp over the chain, or a teammate's
   signed record of having received it, normally fixes every line before it. Neither can reach back
   past a line whose text is missing. Whoever holds the exporter's key could change older lines, and
   those later proofs would still match.

The recommendation is to build it, off by default, as the Operator's choice at export, with that
cost and that limit stated in the package. The
[open questions](#open-questions-for-the-maintainer) ask for this.

## Problem

Deleting a Capture removes its files and its database row. Its `capture` entry stays in the
Manifest, because lines are never rewritten, and every later Evidence Package holds the whole
Manifest. So the recipient gets the full address of a page that the Operator deleted, even when it
was a sign-in link. The delete dialog says "Deleting is not redacting"
(`src/renderer/routes/cases/$caseId/captures.tsx:83`), and the Export dialog counts the deleted
Captures the Manifest still names (`src/renderer/components/export/DeletedCapturesNotice.tsx`).

The issue proposes to store a scrambled `url` in new entries. That alone leaves the address in
place, because one `capture` entry can repeat it:

| Field in the entry | What it holds | Where |
| --- | --- | --- |
| `url` | The address | `src/shared/schemas.ts:747` |
| `tls.url` | The address again, in the success form and in the error form | `src/shared/schemas.ts:514`, `:522`, filled at `src/main/services/captureLifecycle.ts:685` |
| `tls.chain`, `boundTls` | The names on the site's certificate | `src/shared/schemas.ts:508`, `:687` |
| `finalUrl` | The address after a redirect | `src/shared/schemas.ts:763` |
| `linkHref` | The address of the link that was followed | `src/shared/schemas.ts:814` |
| `headers` | Whatever the site sent, `location` included | `src/shared/schemas.ts:752` |

Leaving out the whole line covers every row at once, and it works for Captures already signed.

**Constraints**

- Lines in a Manifest are never rewritten, and no legacy hash changes.
- A verifier must read a new form in a release before any build writes it
  ([ADR-0023](../adr/0023-exhibits-are-the-unit-of-evidence.md)).
- A missing address with no matching deletion must fail. Absence never reads as a pass.
- No new dependency.

## Terms used here

- **Withheld line:** the Manifest line of a deleted Capture whose text the package leaves out.
  This is not the glossary's **Withheld from analysis**, which is a flag on an Exhibit.
- **Stand-in:** the signed line that the exporter puts in its place.
- **Exporter:** the installation that writes the package, and its signing key.
- **Own part:** the lines of the exporter's own chain, `manifest.jsonl`, from its last `import` line
  on, or all of them when there is no `import`. The exporter signed every signed line in it.
- **Inherited part:** the lines before the last `import`. They came with a Case Archive, usually from
  another installation.
- **Anchor:** a trusted timestamp over an Entry Hash
  ([#586](https://github.com/thebristolsound/birdbrain/issues/586)).

## Trying to break the simple form

The first idea was to replace the line with its position, its hashes and its original signature.
Birdbrain signs only the Entry Hash (`src/main/services/manifest.ts:1050`), and the next line names
that same hash, so both would still check.

It fails because `prevHash` and `index` are part of the text that is hashed
(`src/main/services/manifest.ts:1030`-`1045`). Once the text is gone, the gap's claim about the line
before it is only a claim.

**The attack.** Take a package with an unsigned gap at line 2. Replace lines 0 and 1 with two
genuine lines from another Case of the same installation. Point the gap at the new line 1. No key
is needed. In the trial, every hash, link and signature held. The swapped-in Capture also needs its
page and its row in the unsigned index, which the same attacker has from the other package. The trial
did not go that far.

The Package Hash in the signed export entry would still catch this in `birdbrain-verify`
(`src/shared/verify/evidencePackage.ts:1678`). It would not in `verify.sh`, which recomputes that
hash only for a package with an empty Manifest (`src/main/services/verifyScript.ts:1436`), nor in
the hand checks of `VERIFY.md` (`src/main/services/verifyRunbook.ts:374`).

## Proposed form: a signed stand-in

At export, each withheld line of the own part is replaced by one line at the same place in
`manifest.jsonl`. The Case's own Manifest is not touched. These are the exact fields:

| Field | Value |
| --- | --- |
| `type` | `withheld-deleted-capture` |
| `caseId`, `captureId` | Copied from the `deletion` entry |
| `withheldEntryHash` | The Entry Hash of the line left out |
| `withheldSignature` | The original signature of that line. Omitted only for a version 1 line, which never had to be signed |
| `deletionEntryHash` | The Entry Hash of the `deletion` entry that accounts for it |
| `exhibitNumber` | The Exhibit Number, when the line carried one |
| `timestamp`, `operatorId`, `operatorName`, `toolVersion` | The export, not the Capture |
| `index`, `prevHash` | The position and the link of the line left out |
| `schemaVersion` | The next free number. Plan for 10: `main` reads 8 and unmerged work for the ignore rule record takes 9 |
| `entryHash`, `signature` | The stand-in's own hash and the exporter's signature, made the usual way |

The bytes are the entry as one line of JSON, as for any other line. `entryHash` covers the
canonical body without `entryHash` and `signature`, so the existing hand recipe works on it.

The type name is long on purpose. It is the only text of the line that an older verifier prints
(`src/shared/verify/manifestChain.ts:95`-`100`).

### What the reader checks

For a stand-in at position *k*:

1. `index` is *k*, and `prevHash` matches the line before.
2. Its own hash recomputes, and its signature holds under the package's signing key.
3. `withheldSignature` holds over `withheldEntryHash` under that same key. It may be absent only when
   no line before it is signed. The stand-in's own signature and version never count as a sign that
   the chain was signed.
4. The next line's `prevHash` equals `withheldEntryHash`, not the stand-in's own hash.
5. The same chain holds a later `deletion` with that `deletionEntryHash`, `captureId` and `caseId`.
6. No visible `capture` or `exhibit` line, and no other stand-in, carries that `captureId`.
7. No field is missing, and no unknown field is present.
8. It sits in the own part: in `manifest.jsonl`, with no `import` line after it. One in the inherited
   part, in another member's chain or in a chain under `lineage/` is refused.

Any miss is a FAIL with its own message. A stand-in is accepted only while checking an Evidence
Package. The same line in a Case's own Manifest, a Case Archive or a sync is refused.

### Can it hide some other line?

Rules 5 and 6 allow each deletion to excuse one line. A stand-in that names deleted Capture C but
hides another line leaves C's real line visible, and rule 6 fails it. If C's line is withheld too,
two stand-ins name one deletion, and rule 6 fails that as well.

That holds against anyone without the exporter's key. It does not bind the key's holder:

- They can sign a deletion of a Capture that never existed, and hide any line behind it. The trial
  confirmed that such a package passes.
- A genuine old chain can hold a deletion that no `capture` line matches
  ([ADR-0059](../adr/0059-a-signed-entry-names-an-exhibit-only-by-a-confirmed-id.md)), which gives
  the same room.

So a withheld line proves this much: *one line stood here, it had this hash, the exporter's key
signed it (unless it is an old unsigned line), and the exporter states that it belonged to this
deleted Capture.* What the line said is the exporter's word. The recipient can test it: if the
exporter later hands over the original line, its hash must equal `withheldEntryHash`, and putting it
back restores the original Manifest.

### Why only the exporter's own part

Rule 8 was missing from the first draft of this design. A review broke it, and a second trial
repeated the result.

**The attack.** Installation S signs a Case and sends its archive. The exporter imports it, deletes
an inherited Capture and exports. With a stand-in in S's part, the exporter replaces S's lines before
it with two genuine lines from another Case of S. The stand-in's own signature, made with the
exporter's key, is all that links them. Where S's earlier lines are old unsigned ones, the exporter
can write any text into them, with a false address and a false Operator name. Both chains passed. With
the full line kept, both failed with "Chain link broken".

The exporter never had S's key. Today S's own later lines stop this, with no timestamp involved. A
teammate's chain has the same weakness, because it too is signed with a key the exporter does not
hold. History that carries somebody else's name would then rest on the exporter's word.

**It also breaks genuine packages.** When the source was a Shared Case, the verifier checks the
inherited part a second time, as a Case of its own, cut off at the `import`
(`src/shared/verify/sharedCase.ts:550`). The importer's `deletion` comes after the `import`, so that
second check cannot see it, and rule 5 fails. In the trial this failed a genuine chain. By reading, two
more conflicts follow:

- The stand-in's `caseId` would be the new Case's, which that second check refuses in the source
  Case's history (`src/shared/verify/sharedCase.ts:393`).
- A former teammate's lines sit in a separate file under `lineage/`
  (`src/main/services/caseArchive.ts:1043`), so the line and its deletion are never in one chain.

Rule 8 removes all of this. What it costs is reach: an address that came with an import or from a
teammate still ships. [Question 2](#2-in-which-part-of-the-chain-may-a-line-be-left-out) puts that
choice to the maintainer.

## What the trial showed

A throwaway script, kept outside the repository, made four packages through the app's own capture,
delete, archive import and export code, with a test signing key and a test timestamp authority. The
main one has 10 lines: a private Capture at line 2, its deletion at line 8, and anchors at lines 5
and 9. A second script replaced line 2 and resealed the package. The reader was a patched copy of
the verifier.

**Does the address go?** Yes. Before, `manifest.jsonl` was the only file that held it. After, no
file does. Three files changed: `manifest.jsonl`, its row in `evidence.json`, and the Package Hash,
hash and signature in `export-entry.json`.

| Case tried | Expected | Result |
| --- | --- | --- |
| Withheld line, patched verifier | pass | PASS |
| Same package, steps 2 to 4 by hand with `jq`, `openssl` and `sha256sum` | pass | chain OK, 10 lines |
| Original packages, patched verifier | pass | PASS, all four |
| Imported Case, a line of the exporter's own part withheld | pass | PASS |
| Edit the stand-in without a key | fail | FAIL, hash mismatch |
| Stand-in signed by another key | fail | FAIL, signature |
| Swap the lines before it for another Case's, no key | fail | FAIL, link broken |
| Hide a second line behind the same deletion | fail | FAIL |
| Hide a Capture that was not deleted | fail | FAIL |
| Hide another line and leave the deleted one visible | fail | FAIL |
| **Exporter** withholds an inherited line that another key signed | fail | FAIL, rule 8 |
| **Key holder** invents a deletion to hide a line | cannot be caught | **PASS** |
| **Key holder** rewrites line 0 after the anchors were taken | cannot be caught | **PASS** |
| The same rewrite with the full line kept | fail | FAIL, link broken |

Shared, forked and imported Cases were also tried on made-up signed chains, run through a patched
copy of the member check:

| Case tried | Expected | Result |
| --- | --- | --- |
| A member withholds a line that the Owner's `merge` names as a head | pass | PASS |
| The same line, also named by an `exclude`, with the exclusion check unchanged | pass | **FAIL**, `roster-invalid` |
| The same, with an exclusion check that accepts a stand-in | pass | PASS |
| The Owner withholds a line in a member's chain | fail | FAIL |
| A forked Case, a line of the exporter's own part withheld | pass | PASS |
| A forked Case, an inherited line withheld | fail | FAIL, rule 8. Without rule 8 the genuine package still fails, on rule 5 |
| **Exporter** swaps another key's lines before a stand-in in the inherited part | fail | FAIL, rule 8. PASS without rule 8 |
| **Exporter** forges another installation's old unsigned line before one | fail | FAIL, rule 8. PASS without rule 8 |
| **Key holder** rewrites its line 0 after the Owner merged it, line 1 withheld | cannot be caught | **PASS** |
| The same rewrite with line 1 kept | fail | FAIL, link broken |

The trials did not cover the reports, a Shared Case package written by the app, or `verify.sh`
itself, whose current version fails step 4 on such a package.

## Each verifier

| Verifier | Today | With this design |
| --- | --- | --- |
| The app | Never opens an Evidence Package. `verifyEvidencePackage` is used only by the command-line tool. The app checks its own Manifests, Case Archives and synced chains with `verifyManifestChainText` | No change in what it accepts. It keeps refusing a stand-in in all three |
| `birdbrain-verify` | `src/shared/verify/evidencePackage.ts:497` calls the chain check | Allows stand-ins in `manifest.jsonl` only, and adds one row for each: `line 2 withheld; deleted at line 8`. The row is a skip, never a pass, and the RESULT line states the number |
| `verify.sh` | Steps 2, 3 and 4 check signatures, hashes and links, and `check_chain` (`src/main/services/verifyScript.ts:466`) does so for member chains | The same eight rules. `check_chain` refuses a stand-in in a member or lineage chain. The script ships inside each package, so it always knows the forms that its own export writes |
| `VERIFY.md`, by hand | The commands of steps 2, 3 and 4, and blocks that look lines up by hash or place | Six places change, shown next |

### Checks that look a line up

Beside the chain walk, several checks look for a line by its Entry Hash, its id or its number. Each
must also read a stand-in, or it gives a wrong answer on a genuine package:

| Check | `birdbrain-verify` | `verify.sh` | Must also accept |
| --- | --- | --- | --- |
| The line that a stamp or an anchor names | `src/shared/verify/chainAnchors.ts:152` | `src/main/services/verifyScript.ts:170` | `withheldEntryHash` |
| The head that a teammate's `merge` names | `src/shared/verify/sharedCase.ts:863` | `src/main/services/verifyScript.ts:269` | `withheldEntryHash` |
| The Exhibit that the Owner's `exclude` names | `src/shared/verify/sharedCase.ts:777` | `src/main/services/verifyScript.ts:309` | The stand-in's `captureId`. Without this, a teammate's genuine package fails |
| The Captures that a chain wrote, for its deletions | `src/shared/verify/evidencePackage.ts:658` | `src/main/services/verifyScript.ts:321` | The stand-in's `captureId` |
| Exhibit Numbers and citations | `src/shared/verify/exhibitNumbers.ts`, `src/shared/verify/sharedCase.ts:761` | `src/main/services/verifyScript.ts:283`, `:1661` | The stand-in's `exhibitNumber`, so that a number used twice is still found |
| Time limits and anchor coverage | See [below](#trusted-time-and-anchors) | No limits. It says that an anchor dates "the chain up to that entry" (`src/main/services/verifyScript.ts:1842`, `:2067`) | Nothing more: both must stop at a stand-in |

### By hand, in `VERIFY.md`

Steps 2 and 3 work on the stand-in as they are. Six places need a change. Every command here was run
on a trial package or chain, and each old block gave the wrong answer named here. For an anchor over
the withheld line itself, only the lookup was tried, because the trial has no token for that hash.

**1. The unsigned-entries command in the trust model** (`src/main/services/verifyRunbook.ts:195`)
takes the stand-in for a signed line. In an old Case, it then prints `UNSIGNED ENTRY FAILS` for each
unsigned line after it. The command must judge a stand-in by the signature of the line left out:

```jq
def standin: .type == "withheld-deleted-capture";
def unsigned: ((if standin then .withheldSignature else .signature end) // "") == "";
```

Its test on `schemaVersion` and `type` then skips stand-ins. The test that no unsigned line follows a
signed one still applies to them.

**2. Step 2** repeats for the line left out, with the same key:

```sh
if echo "$line" | jq -e 'has("withheldSignature")' >/dev/null; then
  echo "$line" | jq -j '.withheldEntryHash' > entryhash.txt
  echo "$line" | jq -r '.withheldSignature' | base64 -d > sig.bin
  openssl dgst -sha256 -verify entry-key.pem -signature sig.bin entryhash.txt
else
  echo "NO ORIGINAL SIGNATURE: the unsigned-entries command in the trust model decides"
fi
```

When `withheldSignature` is absent, the line left out carried no signature. That passes only if no
line before it is signed. Otherwise the unsigned-entries command reports a failure.

**3. Step 4** lists `withheldEntryHash` as the hash to follow, and prints each stand-in with every
line that could account for it or contradict it. The last command must print nothing:

```sh
jq -r '"\(.index) \(.prevHash) \(.withheldEntryHash // .entryHash)"' manifest.jsonl
jq -r 'select(.type | IN("withheld-deleted-capture", "deletion", "capture", "exhibit", "import"))
  | "\(.index) \(.type) \(.captureId // .exhibitId // "-") \(.deletionEntryHash // .entryHash)"' manifest.jsonl
find . -name 'manifest.*.jsonl' -exec jq -r 'select(.type == "withheld-deleted-capture")
  | "WITHHELD LINE IN ANOTHER CHAIN: \(input_filename)"' {} +
```

The reader compares the last two columns by eye. Each stand-in needs one later deletion with both
values equal, no `capture`, `exhibit` or second stand-in line with the same id, and no `import` line
after it.

**4. The block on stamps and chain anchors** (`src/main/services/verifyRunbook.ts:890`) looks the
named line up by `.entryHash`. For an anchor over the withheld line itself it prints
`STAMP NAMES NO ENTRY`. It must select on
`(.withheldEntryHash // .entryHash) == $h`. The rule for a reader: a stamp that names a withheld line
is found by its `withheldEntryHash`.

**5. The block on time limits, step 6d** (`src/main/services/verifyRunbook.ts:1114`) accepts any
token before the Capture, so it prints `TIME LIMIT OK` across a withheld line. After it sets `at` and
`stamp`, it must drop a token that comes before the last stand-in before the Capture:

```jq
| (.at as $c | [$all[] | select(.type == "withheld-deleted-capture" and .index < $c) | .index]
    | max // -1) as $gap
| if $stamp < $gap then .stamp = null else . end
```

**6. The block on `merge` heads** (`src/main/services/verifyRunbook.ts:1325`) compares `.entryHash`
and prints `head MISMATCH` when a head names the withheld line. It must read
`.withheldEntryHash // .entryHash`.

The wording changes too. The trust model says that "the chain is never sliced"
(`src/main/services/verifyRunbook.ts:282`), so it must state the number of withheld lines and what
they weaken. The paragraphs that say what a stamp, an anchor or a time limit proves speak of every
earlier entry (lines 250, 844, 851 and 1086 of the same file). Each must stop at a withheld line.

## Trusted time and anchors

**A Capture's own timestamp.** The trusted timestamp of a deleted Capture is a separate `timestamp`
entry over its Content Hash, and it stays. A recipient can still see roughly when the deleted
Capture was taken. Timestamps of other Captures are over their own content and are unaffected.

**Anchors.** `coverageOf` (`src/shared/verify/chainAnchors.ts:109`) spreads an anchor to every
earlier line, and the verifier prints that it "fixes every entry up to it"
(`src/shared/verify/evidencePackage.ts:1291`). Past a withheld line that is false. The anchor fixes
the withheld hash, and nothing in the package proves what that hash points back to.

```mermaid
flowchart LR
  A[Lines 0 and 1] -->|link rests on a signature| B[Line 2, withheld]
  B -->|link proved by hash| C[Lines 3 to 8]
  C -->|anchored by| D[Trusted timestamp, line 9]
```

In the trial, the key's holder changed the Operator name in line 0 after both anchors existed, and
the package passed. With the full line kept, the same change broke the chain.

In the own part, the exporter signed every signed line, so its key can already rebuild a chain that
nobody else has fixed. What is lost is the protection that others add:

- a trusted timestamp over a later line, and
- in a Shared Case, a teammate's `merge`, which names a line of the exporter's chain by hash. In the
  trial, a member rewrote its first line after the Owner had merged it, and the package passed.

The loss reaches the inherited part as a whole. The exporter signed the `import`, so it could write a
new one after a different genuine history from the same installation, or after a shorter one. It
cannot change a line there that the other installation signed, or mix lines from two histories. The
same is possible today when nobody has fixed a later line. All of this holds only because of rule 8.

Three rules follow for the reader and the reports:

- Coverage stops at a withheld line. The line's own hash is covered, and lines before it are not. The
  same holds for a teammate's `merge`.
- An anchor that names a line before the withheld one still covers what comes before that line.
- The limit "signed no earlier than" runs the other way and stops there too
  (`src/shared/verify/entryTimeLimits.ts:48`). A later Capture takes its limit only from tokens after
  the withheld line.

The branch for #586 that adds more anchors is unmerged. It makes this loss larger, because more
packages will have coverage to lose. It changes no rule here.

**Can the loss be avoided?** Not for lines already signed. For later deletions it can: a `deletion`
entry could also record the Entry Hash and the `prevHash` of the line it deletes. An anchor over the
deletion would then fix the older history again. The issue puts changes to `deletion` entries out of
scope, so this is option C of [question 4](#4-what-should-happen-when-a-withheld-line-cuts-off-anchors).

## Everything else in and around the package

| Part | Effect |
| --- | --- |
| Certificate record (`tls`, `boundTls`) | Goes with the line. Nothing else in the package held it in the trial |
| Chain head in `evidence.json` and `certification.html` | Unchanged. The deletion always follows the Capture, so the last line is never a withheld one |
| Export entry | `packageHash` covers the changed `manifest.jsonl` (`src/main/services/export.ts:2076`). `prevHash` and `index` do not change. `verificationResult` counts only exported Captures (`src/main/services/export.ts:2374`), so its numbers do not change. No field is added: this entry stays in the Case, and a new schema number there would make every later package need a newer verifier |
| Required reader | `resolveRequiredReaderSchemaVersion` (`src/main/services/export.ts:462`) must read the lines as shipped, so `VERIFY.md` names schema 10 |
| `report.html` | Says today that "the manifest is never sliced" (`src/main/services/reportHtml.ts:1564`). It must state the number of withheld lines and what they weaken. `VERIFY.md` makes the same claim (`src/main/services/verifyRunbook.ts:282`) and changes with it |
| `certification.html` | States the same number. Its time limits must be computed over the stand-ins, or it would claim more than the verifier finds |
| Citations | `exhibitNumber` stays, so a gap in the numbers is explained, and a number used twice is still found |
| Working Copy | Holds no Manifest. No effect |
| Case Archive | Never withholds. It is the Case itself, its reader checks the full chain (`src/main/services/caseArchive.ts:555`), and a later import must be able to continue it. The address goes out, and the dialog says so |
| Shared Case, sync | Never withholds. Every member keeps the full line |
| Shared Case, package | Only lines of the exporter's own chain, so only Captures that the exporter took. Only a Capture's author can delete it (`src/main/services/captureLifecycle.ts:1515`), so its deletion is in the same chain. The checks on `merge` heads and on `exclude` must read a stand-in, as listed [above](#checks-that-look-a-line-up) |
| Received evidence | Never withheld. A teammate's package keeps the full line of a Capture that somebody else took, also after its author deleted it. Only the author's own package can leave it out |
| Imported Case | The importer can withhold Captures taken after the import. A Capture that came with the archive keeps its full line, also when the importer deletes it, and also when the importer's own key signed it |
| Forked Case | The same rule. The second check of the inherited part then never meets a stand-in, and no chain under `lineage/` holds one |

### Where the same address can still be

Withholding removes one line. The address stays wherever another record holds it:

- **A Duplicate** has its own entry with the same `url` and `tls` (`src/main/services/captureLifecycle.ts:2414`).
  In the trial, a package with a kept Duplicate still held the address in its Manifest, both
  documents, the index and the page.
- **A recapture** of the page has its own entry with its own address.
- **Other Captures** can name it in `linkHref`, in `headers`, on a shared certificate, or in their
  stored pages and Transaction Records.
- **Notes**, and the free text of a deletion's `reason`.
- Earlier packages, Case Archives, backups, and other members' copies.

The export can count some of these. It should look for the exact address in the lines and notes that
stay, and the dialog should give the number. It cannot promise that nothing is left.

What a recipient still learns: that a Capture was deleted, its place, its id, its Content Hash, its
Exhibit Number, about when it was taken, and when it was deleted and by whom.

## What a verifier released earlier says

Verifiers were built from the source of each tag and run on the withheld package.

| Verifier | Unsigned gap | Signed stand-in |
| --- | --- | --- |
| 1.0.1-beta.12, 16, 18, 20 | FAIL | FAIL. They also fail the untouched package, because they predate its schema |
| 1.0.1-beta.22, 24, 25, 26, 27 and `main` | FAIL, "Entry hash mismatch" | **VERIFIER TOO OLD**, exit 3, naming `withheld-deleted-capture` |

A signed stand-in is not called broken, because it is a well-formed signed line from a newer
schema, which is what the "too old" path looks for (`src/shared/verify/manifestChain.ts:119`). The
same finding settles the schema number: this form does need a new one.

**Rule 8 is also what keeps this true for shared and imported Cases.** A stand-in in a part that
another key signed makes these verifiers print "Invalid signature" and FAIL. In the own part they say
"too old". The six verifiers in the second row were run on a package of an imported Case, and the
member checks of 1.0.1-beta.27 and `main` on made-up chains for a member's, an Owner's and a forked
Case's export.

The verifiers in the first row read schema 2 or below. `VERIFY.md` already says that a FAIL from such
a build does not show tampering (`src/main/services/verifyRunbook.ts:163`).

## Guessing the address from the hash

The hash has no random value in it. Someone who knows every other field can test guesses.

**Worked example, run on the trial package.** The address ended in `token=482913`. Everything else
in the entry was given to the script. It tried six-digit numbers in order and found the token after
482,914 tries in 2.2 seconds, on one processor core, at about 215,000 tries a second.

A recipient rarely knows everything else. They do see the id, the Content Hash, the place, the link,
the Operator and the version. They do not see:

| Unknown field | Effect on guessing |
| --- | --- |
| `screenshotHash`, `textHash`, `pdfHash`, `transactionRecordHash` | Each is a hash of a file they do not have. If one is present, guessing is not practical, unless they can recreate that file exactly. The text of a fixed sign-in page might be recreated |
| `timestamp` | To the millisecond. The kept timestamp entry narrows it to about a second: 1,000 values |
| `tls.refetchedAt` | To the millisecond, for `https`: about 1,000 more |
| `sizeBytes` | Perhaps 10,000 values |
| `headers` | Often a date and one-time values |

The worst case is an entry with none of the file hashes and no headers. The table assumes one
billion tries a second on rented hardware. That speed is an assumption and was not measured.

| Entry | Tries for a six-digit token | Time |
| --- | --- | --- |
| `http`, only time and size unknown | 10⁶ × 10³ × 10⁴ = 10¹³ | about 3 hours |
| `https`, also the certificate time | 10¹⁶ | about 4 months |
| Any entry with an unknown file hash | more than 10⁷⁰ | not practical |

A long random token cannot be guessed in any of these. The real risk is confirming a suspicion:
someone who already suspects one address, and can recreate the rest, can check it. The dialog should
not promise more than that the address "is not in this package".

## When it applies, and what the dialog says

**Proposed: the Operator chooses at export, for all deleted Captures of the own part or for none, and
it is off at first.** Off keeps today's package: a complete Manifest that older verifiers can read and
that anchors cover in full. Birdbrain does not remember the choice between exports.

It cannot promise "all deleted Captures", because inherited ones and those of teammates keep their
lines. The dialog and the reports therefore give two numbers: how many entries are left out, and how
many entries of deleted Captures stay.

The choice sits in the notice that already counts deleted Captures. Proposed words:

> The Manifest holds entries for 3 deleted Captures. Their addresses, times and hashes go out with
> this export.
>
> ☐ **Leave out the entries of deleted Captures**
> The package shows that 2 entries were left out and when those Captures were deleted. Their hashes
> stay. Recipients need a verifier that reads schema 10. For the entries that come before one left
> out, the package rests on your signing key alone: later trusted timestamps and your teammates'
> records no longer cover them.
>
> The entry of 1 deleted Capture stays, address included, because it came with an import or from a
> teammate.
>
> 1 other Capture in this Case has one of these addresses. It is not left out.

- Each of the last two paragraphs appears only when its count is above zero. "And your teammates'
  records" appears only in a Shared Case.
- When every deleted Capture is inherited or a teammate's, the choice is off and cannot be turned on,
  and the dialog says why.
- For a Case Archive, there is no choice: "A Case Archive always holds the full Manifest."
- The delete dialog keeps "Deleting is not redacting", and adds: "When you export an Evidence
  Package, you can leave this entry out." For an inherited Capture it says instead that every package
  of this Case will hold the address. It still says that a Case Archive holds it.

**When the export must not withhold.** It ships the full line, and the dialog says so before the
export, in any of these cases:

- The chain does not verify.
- Two `capture` lines share the id.
- No `deletion` in the same chain names it.
- The line is in the inherited part, which covers every inherited Capture of a forked Case.
- The line is in another member's chain.

Before it signs the package, the export runs the reader's rules on the lines it built, and stops on
any failure.

**Not covered:** files added as Exhibits that are not Captures. Their entries hold a file name, not an
address. The same form could serve them later.

## Rejected alternatives

| Alternative | Why not |
| --- | --- |
| A signed stand-in for any line, inherited and teammates' lines included | The exporter's key alone could then replace history that another installation signed. It also fails genuine packages of forked Cases |
| An unsigned gap | Lines before it can be swapped without a key, and every verifier so far calls it broken |
| An unsigned gap, with trust placed in the Package Hash | Only `birdbrain-verify` checks that hash on a normal package. The shell and hand checks would stay open |
| Remove the line and renumber | It breaks every later hash and signature. It also hides that anything stood there |
| Sign the statement once, into the Case's own Manifest | It would stay for good, and every later package would need the newer verifier, withheld or not |
| Prove the link without showing the text | SHA-256 lets a prover hide only the start of a text. The body is hashed in key order, so `tls` and `url` come after `prevHash` and would have to be shown. A zero-knowledge proof would need a new dependency that no reader could check by hand |
| Leave it as it is | A Working Copy holds no Manifest but proves nothing. A new Case loses the record of the old one |

## Fallback: scramble the address in new entries

If the maintainer rejects the weaker history, the fallback is the issue's own idea, widened to every
field in the first table:

- A new `capture` entry holds one hash over a random value and those fields, in place of the fields.
- Each Capture has its own random value of 32 bytes. A shared value would go out with the other
  Captures and let a recipient test guesses.
- The value and the fields sit beside the Manifest in the Case, in Case Archives and in sync, and in
  a package for live Captures only.
- A reader tells the forms apart by `schemaVersion`, never by which fields are present.
- A deletion erases the value and the fields. A missing record **with** a deletion reads "address
  removed, deleted at line *n*". A missing record **without** one is a FAIL.

It keeps the full strength of anchors, because the line itself stays. It also removes the address
from the Operator's own computer. It does nothing for any Capture taken before it ships, it makes
every new Capture need the newest verifier, and it probably needs a database change.

| Fallback slice | Size | Order |
| --- | --- | --- |
| 1. Verifiers read the scrambled form. Nothing writes it | L | After approval |
| 2. Case Archives and Shared Cases carry the value and the fields beside the Manifest | L | After slice 1 |
| 3. New Captures use the form, and a deletion erases the address | L | Only after a release that contains slices 1 and 2 |

### The issue's acceptance criteria

| Criterion | Stand-in (proposed) | Scrambled fields (fallback) |
| --- | --- | --- |
| Entry shape, and how a verifier tells the forms apart | A new `type` in the package only. `capture` entries keep their shape | A new `schemaVersion` of `capture` |
| Scope and place of the random value, and what an attacker learns | None is used. See [Guessing the address](#guessing-the-address-from-the-hash) | One for each Capture, beside the Manifest. Without it, guessing is not practical |
| What a verifier reports when the text is missing | A skip row for each line, and the number in the result. FAIL without a matching deletion | "Address removed", or FAIL without a deletion |
| Chains that already hold plain addresses | Never rewritten. The deleted lines of the exporter's own part can be withheld in new packages | Never rewritten. Their addresses keep shipping |
| No legacy hash changes | Holds: no existing entry type changes | Holds: new fields appear only at the new schema number |

## Build slices and release order

Sizes are estimates. Each needs the maintainer's yes, and the maintainer merges both, because they
change what a verifier accepts and what an export contains.

| Slice | Size | Main files | Order |
| --- | --- | --- | --- |
| 1. Read a stand-in. Nothing writes one | L | `schemas.ts`, `constants.ts`, and in `src/shared/verify/`: `manifestChain.ts`, `chainAnchors.ts`, `entryTimeLimits.ts`, `exhibitNumbers.ts`, `evidencePackage.ts`, `sharedCase.ts`. Also `verifyScript.ts`, the six places in `verifyRunbook.ts`, and the ADR amendment | After approval. Best after the #586 branch, which touches the same rules |
| 2. Write it at export | M | `export.ts`, `reportHtml.ts`, `certification.ts`, `ExportDialog.tsx`, `DeletedCapturesNotice.tsx`, the delete dialog, the docs site pages | Only after a release that contains slice 1 |

So the address keeps shipping until two releases after approval. Packages already handed over do not
change.

**Tests slice 1 must bring:**

- a frozen package with a stand-in and its known result
- one failing case for each of the eight rules
- a stand-in in an inherited part, in a member's chain and in a `lineage/` chain, each refused
- both attacks on another installation's lines, each refused
- a forked Case and an imported Case with a withheld line in the own part, each passing
- a withheld line that a `merge` head, an `exclude` and an anchor each name, each passing
- an old Case with unsigned lines after a stand-in, passing, and a stand-in without
  `withheldSignature` after a signed line, failing
- a time limit that stops at the stand-in, and a number used twice that is still found
- the three limits marked **PASS** above, asserted as limits
- proof that every existing frozen package still gives the same result

The three verifiers must agree on each, and each changed block of `VERIFY.md` must be run.

## Proposed amendment to ADR-0009

This text would be added to the ADR if the maintainer accepts the design. It is not in force.

> **Amendment (date, #583).** An Evidence Package still holds a line for every position of every
> chain. With the Operator's choice at export, the line of a Capture that a later `deletion` in the
> same chain names is replaced by a signed `withheld-deleted-capture` line. It keeps the position,
> the Entry Hash and the original signature, and it names the deletion, which is always shown. The
> Manifest in such a package is therefore no longer byte-identical to the Case's own.
>
> Only a line in the exporter's own chain, after its last `import`, may be replaced. A verifier
> refuses one anywhere else. There, the exporter's key alone could replace lines that another
> installation signed. The address of an inherited Capture, or of a teammate's, therefore still ships.
>
> The cost accepted: the link from a withheld line to the line before it rests on the exporter's
> signature and not on a hash. An anchor or a teammate's `merge` after it does not cover the lines
> before it. That the line belonged to the deleted Capture is also the exporter's word. The report,
> the certification and every verifier state this. Case Archives and sync always carry the full line.

## Open questions for the maintainer

### 1. Should the signed stand-in be built?

**A. Yes, the reader first. (Recommended)**

- Pro: it is the only form that helps with Captures that exist today.
- Pro: no signed entry and no database changes.
- Con: a package that uses it proves less about the lines before the gap. They rest on the exporter's
  key alone, whatever timestamps or teammates' records come later.
- Con: it does not help with a deleted Capture that came with an import or from a teammate.
- Con: it is permanent. Every later verifier has to read it.

**B. No. Build the fallback instead.**

- Pro: anchors keep their full reach, and the address also leaves the Operator's computer.
- Con: it does nothing for Captures already taken, and it is the larger build.

**C. Neither. Keep the warnings.**

- Pro: nothing new to support.
- Con: the only ways out stay a new Case or a Working Copy.

A is recommended because the harm that led to the issue was an address in a package handed to
somebody else, from a Capture that already existed.

### 2. In which part of the chain may a line be left out?

**A. Only in the exporter's own part. (Recommended)**

- Pro: nobody can use it to replace history that another installation signed.
- Pro: every verifier since 1.0.1-beta.22 says "too old" and not "broken", and forked Cases need no
  special rule.
- Con: after an import, the addresses of inherited Captures ship for good, even when the importer
  deletes them. The same goes for a teammate's deleted Capture in any package but the teammate's own.

**B. In any part.**

- Pro: every deleted address can be left out, whoever took the Capture.
- Con: the exporter's key alone could swap another installation's earlier lines for others it signed,
  or write any text into its old unsigned lines. The recipient would have to trust the exporter for
  history that carries somebody else's name.
- Con: older verifiers would call genuine packages broken, and a forked Case would need more rules.

A is recommended because a package must not let one party rewrite what another party signed.

### 3. When should it apply?

**A. The Operator chooses at each export, off at first. (Recommended)**

- Pro: nobody gets a weaker or less readable package without choosing it.
- Con: an Operator who overlooks the choice sends the address.

**B. The Operator chooses, on at first.**

- Pro: the address stays in only by choice.
- Con: after any deletion, recipients with older verifiers get "too old" unless the Operator acts.

**C. Always.**

- Pro: "deleted" means the same thing in every package, with no choice to get wrong.
- Con: every Case with one deletion loses anchor coverage, even for a harmless address.

A is recommended because the notice is already in the dialog, and the cost falls on the recipient.

### 4. What should happen when a withheld line cuts off anchors?

This is about the exporter's own part only. No answer here would prevent the replacement of another
installation's lines that question 2 describes: that attack needs no anchor.

**A. Allow it, and state the loss in the dialog, both documents and the verifier. (Recommended)**

- Pro: the Operator can always remove a sign-in address.
- Con: a recipient must read the statement to know that older lines rest on the exporter's key alone,
  also in a Shared Case where teammates had recorded them.

**B. Refuse to withhold when an anchor would lose coverage.**

- Pro: an anchored history never gets weaker.
- Con: once #586 is built, most Cases will have anchors, and the feature would seldom work. In a Shared
  Case the refusal would also have to cover every line that a teammate's `merge` fixes.

**C. Allow it, and also record two more hashes in each new `deletion` entry.**

- Pro: for deletions made after that, a later anchor covers the older lines again.
- Con: it changes a signed entry, which the issue rules out, and every new deletion would then need a
  newer verifier, withheld or not.

A is recommended as the first step. C can follow later without changing the stand-in.

### 5. Should new `capture` entries also get a random value, against guessing?

**A. No. (Recommended)**

- Pro: no signed entry changes, and older verifiers still read every new Capture.
- Con: in the rare worst case above, a short token could be guessed.

**B. Yes, 32 random bytes in every new `capture` entry.**

- Pro: guessing stops being practical for those Captures.
- Con: every new Capture needs the newest verifier, for a risk that needs almost every other field
  to be known.

A is recommended because most entries hold at least one file hash that a recipient cannot recreate.
