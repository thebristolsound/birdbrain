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

**It can be done safely, but only for a Case that started on the exporting computer and was never
shared.** There, an export can leave out the whole Manifest line of a deleted Capture, put a signed
line in its place, and still pass verification. For an imported Case or a Shared Case, no rule that
this design tried was safe, so the address keeps shipping there.

**What it costs the recipient.** Every line before the gap rests on the exporter's word alone.
Nothing later in the chain, trusted timestamps included, protects those lines any more. In the trial,
the exporter changed the recorded address of a Capture that was *not* deleted, after two trusted
timestamps had fixed the chain, and the package passed. With the deleted line kept, the same change
failed. The exporter could also remove an earlier Capture, or an earlier deletion, and leave no sign
of it. A Capture after the gap loses any "signed no earlier than" limit from before it, until the next
trusted timestamp in the chain.

**How that compares with such a Case today.**

- **Lines before the gap: no worse.** Birdbrain now puts trusted timestamps over the chain only in
  Shared Cases (`src/main/services/timestampWorker.ts:297`), so an exporter can already sign a Case
  like this again from its first line, and the chain passes. But a gap gives up, for those older
  lines, what the unmerged work for
  [#586](https://github.com/thebristolsound/birdbrain/issues/586) would add.
- **Lines after the gap: worse.** Today, a line that follows a trusted timestamp was signed no earlier
  than that time (`src/shared/verify/entryTimeLimits.ts:48`), and the exporter's key does not change
  this (`website/content/docs/threat-model.mdx:60`). With a gap between the two, the exporter could
  have signed the line before that timestamp existed. A Capture with no trusted timestamp of its own
  can then have no trusted time bound at all.

**What it costs to build.** One large and one medium change, two releases before any address stops
shipping, and a line type that every later verifier must read.

**Recommendation:** build it with that narrow rule, as the Operator's choice at export, off at first.
If the addresses that matter to you are mostly in imported or Shared Cases, do not build it. Take the
[fallback](#fallback-scramble-the-address-in-new-entries) or close the issue. This design has no
figures on how many Cases qualify. The [questions](#open-questions-for-the-maintainer) are at the
end.

## Problem

Deleting a Capture removes its files and its database row. Its `capture` line stays in the Manifest,
and every later Evidence Package holds the whole Manifest. So the recipient gets the full address of a
deleted page, even when it was a sign-in link. The delete dialog already says "Deleting is not
redacting" (`src/renderer/routes/cases/$caseId/captures.tsx:83`).

The issue proposes to store a scrambled `url` in new entries. That alone leaves the address in place,
because one `capture` line can repeat it:

| Field in the entry | What it holds | Where in `src/shared/schemas.ts` |
| --- | --- | --- |
| `url` | The address | `:747` |
| `tls.url` | The address again | `:514`, `:522` |
| `tls.chain`, `boundTls` | The names on the site's certificate | `:508`, `:687` |
| `finalUrl` | The address after a redirect | `:763` |
| `linkHref` | The address of the link that was followed | `:814` |
| `headers` | Whatever the site sent, `location` included | `:752` |

Leaving out the whole line covers every row, and works for Captures that already exist.

**Constraints:** lines in a Manifest are never rewritten, no legacy hash changes, no new dependency, a
reader ships before a writer ([ADR-0023](../adr/0023-exhibits-are-the-unit-of-evidence.md)), and a
missing address with no matching deletion must fail.

**Terms used here**

- **Withheld line:** the line whose text the package leaves out. This is not the glossary's
  **Withheld from analysis**, which is a flag on an Exhibit.
- **Stand-in:** the signed line that the exporter puts in its place.
- **Anchor:** a trusted timestamp over a line's Entry Hash. It fixes that line and every line before.

## Who could cheat, and with what

| Party | Holds | Can do |
| --- | --- | --- |
| Exporter | Their own signing key | Sign any text as a line of their own chain, at any time |
| Another installation: the source of an import, the Owner, a member | Its own key | The same for its own lines. Nobody else can sign them |
| Timestamp authority | Its own key | Fix one hash at one time |
| Anybody else who handles the package | No key | Change files, but not sign |

An exporter can always sign a false history. What limits them is a later line that somebody else has
fixed, because each line's hash covers the hash of the line before it
(`src/main/services/manifest.ts:1030`-`1050`). These lines do the fixing:

| Line | Who signs it | What it fixes |
| --- | --- | --- |
| An anchor | The authority | Every line of that chain up to the one it names |
| `merge` | The member who received the work | Another member's chain, up to the line it names |
| `import` | The importer | The **key** that every line before it must be signed with (`src/shared/verify/manifestChain.ts:408`) |
| `member-add` | The Owner | The **key** of another member's whole chain (`src/shared/verify/sharedCase.ts:296`) |
| `merge`, in a member's package | That member | The Owner's **key** too: only this line ties it to the package (`src/shared/verify/sharedCase.ts:988`) |

**What a stand-in does to this.** The hash of the line before is part of the text that is gone. So the
link over the gap is only what the stand-in's signer says it is. Nothing after the gap fixes
anything before it any more. For the same reason, a trusted timestamp before the gap no longer shows
that a line after it was signed later.

**What follows.** Before a gap, an exporter can write whatever their own key can sign. That includes
`import`, `member-add` and `merge`, the lines that say which key belongs to somebody else. The
exporter can name a key they made themselves, and sign a whole history in the other party's name with
it. Only a recipient who knows the real key from elsewhere would notice.

### The rule, and the rules that failed

Each rule was put into a patched copy of the verifier and attacked with signed chains made for the
purpose. In every attack, the exporter used only keys they hold or make, and the original lines after
the gap kept their exact bytes.

| Where a stand-in is allowed | Attack that passed | Holds? |
| --- | --- | --- |
| Anywhere | Swap another installation's earlier lines, or forge its old unsigned ones | No |
| After the last `import`, in the exporter's own chain | Name a made-up key in the `import`, and forge the whole inherited part. In a Shared Case, do the same to a member through `member-add` | No |
| The same, with no `import` or `member-add` before it | A **member** names a made-up Owner key through their own `merge`, and forges the Owner's whole chain | No |
| The same, with no `merge` before it either | Move those lines **behind** the gap. The Owner replaces the start of the chain and writes the member list again at the end, with a made-up key | No |
| Only in a package that names no other installation at all | None found that shows a line as signed by anybody else | **Yes** |

With the deleted line kept, each of those attacks failed with "Chain link broken".

The last rule holds for a simple reason: one key, the exporter's, then checks every signature in the
Manifest. No line can pass as signed by anybody else. It is also the only rule that does not depend on
where a line stands.

**What the exporter can still do under it.** All of these passed, and no rule can stop them:

- Change what their own older lines say: an address, an Operator name, a time.
- Remove earlier Captures and earlier deletions, with other lines in their place, and leave no sign of
  it.
- Hide any one line, by signing a deletion of a Capture that never existed.
- Remove the `import` or the member list, and show an imported or shared history as their own. The
  lines are then signed with the exporter's key, and not with a made-up key for the other party.

The saved files stay out of reach. A Capture's own trusted timestamp is over its Content Hash, and
still shows that this file existed by then. What it no longer supports is the address that the
line gives for that file.

## Proposed form: a signed stand-in

At export, one line at the same place in `manifest.jsonl` replaces each withheld line. The Case's own
Manifest is not touched. The exact fields:

| Field | Value |
| --- | --- |
| `type` | `withheld-deleted-capture`. An older verifier prints only this name (`src/shared/verify/manifestChain.ts:95`), so it is long on purpose |
| `caseId`, `captureId` | Copied from the `deletion` line |
| `withheldEntryHash` | The Entry Hash of the line left out |
| `withheldSignature` | The original signature of that line. Omitted only for an old line that never had one |
| `deletionEntryHash` | The Entry Hash of the `deletion` line that accounts for it |
| `exhibitNumber` | The Exhibit Number, when the line carried one |
| `timestamp`, `operatorId`, `operatorName`, `toolVersion` | The export, not the Capture |
| `index`, `prevHash` | The position and the link of the line left out |
| `schemaVersion` | The next free number when slice 1 is built. `main` reads 8 (`src/shared/constants.ts:133`). This design writes 10 as a placeholder |
| `entryHash`, `signature` | The stand-in's own hash and the exporter's signature, made the usual way |

The stand-in must be signed. With an unsigned gap, somebody with no key can swap the lines before it
for genuine lines from another Case of the same installation. In the trial, every hash, link and
signature still held. `birdbrain-verify` would catch that through the Package Hash
(`src/shared/verify/evidencePackage.ts:1678`), but `verify.sh` and the hand checks would not
(`src/main/services/verifyScript.ts:1436`, `src/main/services/verifyRunbook.ts:374`).

### What the reader checks

For a stand-in at position *k*:

1. `index` is *k*, and `prevHash` matches the line before.
2. Its own hash recomputes, and its signature holds under the package's signing key.
3. `withheldSignature` holds over `withheldEntryHash` under that key. It may be absent only when no
   line before it is signed.
4. The next line's `prevHash` equals `withheldEntryHash`, not the stand-in's own hash.
5. A later `deletion` line has that `deletionEntryHash`, `captureId` and `caseId`.
6. No visible `capture` or `exhibit` line, and no other stand-in, carries that `captureId`.
7. No field is missing, and no unknown field is present.
8. The package names no other installation. `manifest.jsonl` has no `import`, `member-add`,
   `member-revoke`, `merge` or `exclude` line **anywhere**, and no `exhibit` line with a `memberCode`.
   The package holds no `manifest.<id>.jsonl` and no `lineage/` chain. Apart from `import`, this is the test that
   already decides whether a package is shared (`src/shared/verify/evidencePackage.ts:588`).

Any miss is a FAIL with its own message. The same line in a Case's own Manifest, a Case Archive or a
sync is refused.

Rules 5 and 6 let each deletion excuse one line. What a withheld line proves is this: *a line
stood here with this hash, the exporter's key signed it (unless it is an old unsigned line), and the
exporter states that it belonged to this deleted Capture.* If the exporter later hands over the
original, its hash must equal `withheldEntryHash`.

## What the trial showed

A throwaway script, kept outside the repository, made packages through the app's own capture, delete,
archive import and export code, with a test signing key and a test timestamp authority. The main one
has 10 lines: a private Capture at line 2, its deletion at line 8, and anchors at lines 5 and 9. A
second script put a stand-in at line 2 and sealed the package again.

Before, `manifest.jsonl` was the only file that held the address. After, no file does.

| Full package, patched `birdbrain-verify` | Expected | Result |
| --- | --- | --- |
| Withheld line | pass | PASS |
| Four original packages, imported one included | pass | PASS |
| Old Case with unsigned lines, one withheld | pass | PASS |
| Imported Case, genuine, a line of the importer's own withheld | fail | FAIL, rule 8 |
| The same, with the source's key replaced and its lines forged | fail | FAIL, rule 8 |
| Edit the stand-in without a key, or sign it with another key | fail | FAIL |
| Swap the lines before it for another Case's, no key | fail | FAIL, link broken |
| Hide a second line behind the same deletion | fail | FAIL |
| Hide a Capture that was not deleted | fail | FAIL |
| Hide another line and leave the deleted one visible | fail | FAIL |
| **Limit:** exporter changes the address of a kept Capture at line 0 | cannot be caught | **PASS** |
| The same change with the deleted line kept | fail | FAIL, link broken |
| **Limit:** exporter replaces an earlier Capture and its timestamp with made-up lines | cannot be caught | **PASS** |
| **Limit:** exporter invents a deletion to hide a line | cannot be caught | **PASS** |

| Made-up signed chains, patched chain and member checks | Expected | Result |
| --- | --- | --- |
| Shared Case, genuine, the Owner or a member withholds a line | fail | FAIL, rule 8 |
| Owner replaces a member's key and forges the member's chain | fail | FAIL, rule 8 |
| The same, with the member list moved behind the gap | fail | FAIL, rule 8 |
| Member replaces the Owner's key and forges the Owner's chain | fail | FAIL, rule 8 |
| The same, with the `merge` moved behind the gap | fail | FAIL, rule 8 |
| **Limit:** the `import` or the member list is removed, and the rest shown as one person's Case | cannot be caught | **PASS** |

Steps 2 to 4 of the hand check, run with `jq`, `openssl` and `sha256sum`, also passed on the main
package. The trials did not cover the reports or `verify.sh`, whose current version fails step 4 on
such a package.

## Each verifier

| Verifier | With this design |
| --- | --- |
| The app | No change. It never opens an Evidence Package, and it refuses a stand-in in its own Manifests, Case Archives and synced chains |
| `birdbrain-verify` | Accepts a stand-in in `manifest.jsonl` under the eight rules (`src/shared/verify/evidencePackage.ts:497`). It adds one row for each, `line 2 withheld; deleted at line 8`. The row is a skip, never a pass, and the RESULT line gives the number |
| `verify.sh` | The same eight rules. The script ships inside each package, so it always knows the forms that its own export writes |
| `VERIFY.md`, by hand | Five places change, shown next |

Three checks beside the chain walk must also read a stand-in:

| Check | `birdbrain-verify` | `verify.sh` | Change |
| --- | --- | --- | --- |
| The line that an anchor names | `src/shared/verify/chainAnchors.ts:152` | `src/main/services/verifyScript.ts:170` | Look it up by `withheldEntryHash` too |
| A number used twice | `src/shared/verify/exhibitNumbers.ts` | `src/main/services/verifyScript.ts:1661` | Read the stand-in's `exhibitNumber` |
| How far a trusted time reaches | `src/shared/verify/chainAnchors.ts:109`, `src/shared/verify/entryTimeLimits.ts:48` | `src/main/services/verifyScript.ts:1842`, `:2067` | Stop at a stand-in, in both directions |

### By hand, in `VERIFY.md`

Every command here was run on a trial package.

**1. The unsigned-entries command** (`src/main/services/verifyRunbook.ts:195`) must judge a stand-in by
the signature of the line left out. In an old Case, it otherwise fails each unsigned line after it:

```jq
def standin: .type == "withheld-deleted-capture";
def unsigned: ((if standin then .withheldSignature else .signature end) // "") == "";
```

Its test on `schemaVersion` and `type` then skips stand-ins.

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

**3. Step 4** follows `withheldEntryHash`, and prints each stand-in with every line that could account
for it or contradict it. The reader needs one later deletion with the last two columns equal, and no
other line with the same id. When the package holds a stand-in, the last two commands must print
nothing (rule 8):

```sh
jq -r '"\(.index) \(.prevHash) \(.withheldEntryHash // .entryHash)"' manifest.jsonl
jq -r 'select(.type | IN("withheld-deleted-capture", "deletion", "capture", "exhibit"))
  | "\(.index) \(.type) \(.captureId // .exhibitId) \(.deletionEntryHash // .entryHash)"' manifest.jsonl
find . -name 'manifest.*.jsonl' -exec echo 'ANOTHER CHAIN:' {} \;
jq -r 'select((.type | IN("import", "member-add", "member-revoke", "merge", "exclude"))
    or (.type == "exhibit" and has("memberCode")))
  | "ANOTHER INSTALLATION: line \(.index) \(.type)"' manifest.jsonl
```

**4. The block on stamps and chain anchors** (`src/main/services/verifyRunbook.ts:890`) must select on
`(.withheldEntryHash // .entryHash) == $h`. Otherwise it prints `STAMP NAMES NO ENTRY` for an anchor over
the withheld line. Only the lookup was tried, because the trial has no token for that hash.

**5. The block on time limits, step 6d** (`src/main/services/verifyRunbook.ts:1114`) otherwise prints
`TIME LIMIT OK` across a gap. After it sets `at` and `stamp`, it must drop a token from before the gap:

```jq
| (.at as $c | [$all[] | select(.type == "withheld-deleted-capture" and .index < $c) | .index]
    | max // -1) as $gap
| if $stamp < $gap then .stamp = null else . end
```

The text changes too. It says that "the chain is never sliced" (line 282 of the same file), and that a
stamp or a time limit covers every earlier line (lines 250, 844, 851 and 1086). Each must stop at a
withheld line. It also says that the export entry's signature "covers the `entryHash` of the last
entry, and so the whole chain" (lines 224-225). Across a gap, that needs the stand-in's signature too.

### What a verifier released earlier says

Verifiers built from the source of each tag in the table were run on the main trial package with its
line withheld.

| Verifier | Result |
| --- | --- |
| 1.0.1-beta.22, 24, 25, 26, 27 and `main` | **VERIFIER TOO OLD**, exit 3, naming `withheld-deleted-capture` |
| 1.0.1-beta.12, 16, 18, 20 | FAIL. They also fail the untouched package, because they predate its schema |

The first row is as clear as it can be made. It depends on the signature and the new schema number: an
unsigned gap makes the same builds say "Entry hash mismatch". For the second row, `VERIFY.md` already
says that a FAIL from such a build does not show tampering (`src/main/services/verifyRunbook.ts:163`).

This design records no result for 1.0.1-beta.23, which reads schema 5. Its check for a newer schema is
the same as in 1.0.1-beta.22 and 24 (`src/shared/verify/manifestChain.ts` at each tag), so the first
row should hold for it too.

## Everything else in and around the package

| Part | Effect |
| --- | --- |
| Trusted timestamp of the deleted Capture | Its own line stays, so the recipient still sees roughly when the Capture was taken |
| Certificate record (`tls`, `boundTls`) and headers | Go with the line |
| Chain head in `evidence.json` and `certification.html` | Unchanged. The deletion always comes later, so the last line is never a withheld one |
| Export entry | `packageHash` covers the changed `manifest.jsonl` (`src/main/services/export.ts:2076`). The counts cover only exported Captures (`:2374`) and do not change. No field is added |
| Required reader | `resolveRequiredReaderSchemaVersion` (`src/main/services/export.ts:462`) must read the lines as shipped, so `VERIFY.md` names schema 10 |
| `report.html`, `certification.html` | Give the number of withheld lines and what they weaken. The report says today that "the manifest is never sliced" (`src/main/services/reportHtml.ts:1564`). Time limits must be computed over the stand-ins |
| Case Archive and sync | Never withhold. The archive's reader checks the full chain (`src/main/services/caseArchive.ts:555`), and a later import must continue it |
| Imported and forked Cases | Never withhold, also for Captures taken after the import, and also when the archive came from the same computer |
| Shared Cases and received evidence | Never withhold, for the Owner or a member, also for Captures taken before the Case was shared |
| Working Copy | Holds no Manifest. No effect |

**Where the same address can still be:** a Duplicate or a recapture has its own line with the same
address (`src/main/services/captureLifecycle.ts:2414`). In the trial, a package with a kept Duplicate
still held it in five places. Other Captures can name it in `linkHref`, headers or stored pages. Notes
and a deletion's `reason` can hold it, and so can earlier packages, archives and backups. The export
should look for the exact address in the lines and notes that stay, and the dialog should give the
number.

## Guessing the address from the hash

The hash has no random value in it, so somebody who knows every other field can test guesses.

**Worked example, on the trial package.** The address ended in `token=482913`, and the script was given
the rest of the line. It found the token after 482,914 tries, in about a second on one processor
core.

A recipient rarely knows the rest. If the line has a `screenshotHash`, `textHash`, `pdfHash` or
`transactionRecordHash`, guessing is not practical unless they can recreate that file exactly. The
worst case is a line with none of those and no headers. The table assumes one billion tries a second,
which was not measured:

| Line | Tries for a six-digit token | Time |
| --- | --- | --- |
| `http`: time (10³) and size (10⁴) unknown | 10¹³ | about 3 hours |
| `https`: also the certificate time (10³) | 10¹⁶ | about 4 months |
| Any line with an unknown file hash | more than 10⁷⁰ | not practical |

A long random token cannot be guessed. The real risk is confirming a suspicion: somebody who already
suspects one address, and can recreate the rest, can check it. The dialog should promise no more than
that the address "is not in this package".

## When it applies, and what the dialog says

**Proposed: the Operator chooses at export, for all deleted Captures or for none, and it is off at
first.** Birdbrain does not remember the choice. It sits in the notice that already counts deleted
Captures (`src/renderer/components/export/DeletedCapturesNotice.tsx`). Proposed words:

> The Manifest holds entries for 3 deleted Captures. Their addresses, times and hashes go out with
> this export.
>
> ☐ **Leave out the entries of deleted Captures**
> The package shows that 3 entries were left out and when those Captures were deleted. Recipients need
> a verifier that reads schema 10. For the 41 entries that come before one left out, they have only
> your word: a trusted timestamp no longer shows that those entries are unchanged and complete. An
> entry that comes after one left out can lose its time limit: a trusted timestamp from before the gap
> no longer shows that the entry was signed later than that timestamp.
>
> 1 other Capture in this Case has one of these addresses. It is not left out.

The notice ends today with "Nothing in Birdbrain removes these entries: the Manifest only grows.
Cancel if this export should not go out." (`:115`-`116` of the same file). Where the choice is offered,
that text must go, because the export can then leave the entries out.

In an imported or Shared Case, the choice is off and cannot be turned on:

> Entries cannot be left out of this Case, because it was imported or shared. Leaving one out would
> weaken the proof of whose records it holds.

For a Case Archive, the dialog says that an archive always holds the full Manifest. The delete dialog
keeps "Deleting is not redacting", and says whether a later package of this Case can leave the entry
out.

The export also ships the full line, and says so first, when the chain does not verify, when two
`capture` lines share the id, or when no `deletion` names it. Before it signs, it runs the reader's
rules on the lines it built, and stops on any failure.

**Not covered:** Exhibits that are not Captures. Their lines hold a file name, not an address.

## Rejected alternatives

| Alternative | Why not |
| --- | --- |
| A stand-in in an imported or Shared Case, by any rule on where it stands | [Each one was broken](#the-rule-and-the-rules-that-failed) |
| Allow a stand-in in any Case, but only when no anchor and no teammate's `merge` has fixed a later line | For the lines before the gap it would cost no proof, because the exporter could sign them again anyway. The lines after it would still lose their time limit. And once the #586 work lands, each changed Case is anchored every five minutes while timestamping is on, so the choice would seldom be there |
| An unsigned gap | Lines before it can be swapped without a key, and older verifiers call the package broken |
| Remove the line and renumber | It breaks every later hash and signature, and hides that anything stood there |
| Sign the statement once, into the Case's own Manifest | Every later package would need the newer verifier, withheld or not |
| Prove the link without showing the text | SHA-256 lets a prover hide only the start of a text, and `tls` and `url` come after `prevHash`. Anything stronger needs a new dependency that no reader could check by hand |

## Fallback: scramble the address in new entries

The issue's own idea, widened to every field in the first table:

- A new `capture` entry holds one hash over a random value and those fields, in place of the fields.
  Each Capture has its own 32 random bytes, because a shared value would let a recipient test guesses.
- The value and the fields sit beside the Manifest in the Case, in Case Archives and in sync, and in a
  package for live Captures only. A reader tells the forms apart by `schemaVersion`.
- A deletion erases the value and the fields. A missing record **with** a deletion reads "address
  removed, deleted at line *n*". A missing record **without** one is a FAIL.

It weakens nothing, because the line itself stays. It works in imported and Shared Cases, and it takes
the address off the Operator's own computer. It does nothing for any Capture taken before it ships,
every new Capture needs the newest verifier, and it probably needs a database change.

| Slice | Size | Order |
| --- | --- | --- |
| 1. Verifiers read the scrambled form. Nothing writes it | L | After approval |
| 2. Case Archives and Shared Cases carry the value and the fields | L | After slice 1 |
| 3. New Captures use the form, and a deletion erases the address | L | After a release with slices 1 and 2 |

### The issue's acceptance criteria

| Criterion | Stand-in (proposed) | Scrambled fields (fallback) |
| --- | --- | --- |
| Entry shape, and how a verifier tells the forms apart | A new `type`, in the package only | A new `schemaVersion` of `capture` |
| Scope and place of the random value, and what an attacker learns | None is used. See [Guessing the address](#guessing-the-address-from-the-hash) | One for each Capture, beside the Manifest. Without it, guessing is not practical |
| What a verifier reports when the text is missing | A skip row for each line, and the number in the result. FAIL without a matching deletion | "Address removed", or FAIL without a deletion |
| Chains that already hold plain addresses | Never rewritten. New packages can leave deleted lines out, under rule 8 | Never rewritten. Their addresses keep shipping |
| No legacy hash changes | Holds: no existing entry type changes | Holds: new fields appear only at the new schema number |

## Build slices and release order

Sizes are estimates. The maintainer merges both, because they change what a verifier accepts and what
an export contains.

| Slice | Size | Main files | Order |
| --- | --- | --- | --- |
| 1. Read a stand-in. Nothing writes one | L | `schemas.ts`, `constants.ts`, and in `src/shared/verify/`: `manifestChain.ts`, `chainAnchors.ts`, `entryTimeLimits.ts`, `exhibitNumbers.ts`, `evidencePackage.ts`. Also `verifyScript.ts`, `verifyRunbook.ts` and the ADR amendment | After approval. Best after #586, which touches the same rules |
| 2. Write it at export | M | `export.ts`, `reportHtml.ts`, `certification.ts`, `ExportDialog.tsx`, `DeletedCapturesNotice.tsx`, the delete dialog, the docs site pages | After a release that contains slice 1 |

**Tests slice 1 must bring,** with the three verifiers agreeing on each:

- a frozen package with a stand-in and its known result, and the same result as before for every
  existing frozen package
- one failing case for each of the eight rules, and one for each line type and file that rule 8 names,
  both before and after the gap
- the forgeries through `import`, `member-add` and `merge`, each refused, and each again with those
  lines moved behind the gap
- each case marked **Limit** above, asserted as a limit
- an old Case with unsigned lines, an anchor that names a withheld line, a time limit that stops at the
  gap, and a number used twice

## Proposed amendment to ADR-0009

This text would be added to the ADR if the maintainer accepts the design. It is not in force.

> **Amendment (date, #583).** An Evidence Package still holds a line for every position of every
> chain. With the Operator's choice at export, the line of a Capture that a later `deletion` names is
> replaced by a signed `withheld-deleted-capture` line. It keeps the position, the Entry Hash and the
> original signature, and it names the deletion, which is always shown. The Manifest in such a package
> is therefore no longer byte-identical to the Case's own.
>
> This is allowed only when the package names no other installation: no import, no member, no other
> chain. Otherwise the exporter could replace the line that says which key is another person's, and
> sign a false history in that person's name. In an imported or Shared Case, the address still ships.
>
> The cost accepted: the lines before a withheld one rest on the exporter's word. No later anchor
> covers them, so an earlier Capture or deletion could be changed or missing without a sign. The lines
> after a withheld one lose any "signed no earlier than" limit from a trusted timestamp before it,
> until the next trusted timestamp in the chain. Without the gap, that limit holds even against the
> exporter. That the line belonged to the deleted Capture is also the exporter's word. The report, the
> certification and every verifier state this. Case Archives and sync always carry the full line.

## Open questions for the maintainer

### 1. Should the signed stand-in be built?

**A. Yes, the reader first. (Recommended)**

- Pro: it is the only form that helps with Captures that exist today.
- Pro: no existing signed entry and no database changes.
- Con: it does nothing for imported or Shared Cases.
- Con: in a package that uses it, the exporter could change what any line before the gap says, the
  address of a kept Capture included, or remove an earlier Capture or deletion, and no later timestamp
  would show it.
- Con: a Capture after the gap can lose its "signed no earlier than" limit. Today that limit holds
  even against the exporter, so here the package proves less than one from the same Case does now.
- Con: it is permanent. Every later verifier has to read it.

**B. No. Build the fallback instead.**

- Pro: it weakens no proof, and it also works in imported and Shared Cases.
- Con: it does nothing for Captures already taken, and it is the larger build.

**C. Neither. Close the issue and keep the warnings.**

- Pro: nothing new to support, and no package gets weaker.
- Con: the only ways out stay a new Case, or a Working Copy that proves nothing.

A is recommended because the harm behind the issue was an address in a package already handed over,
from a Capture that already existed. B is the better answer if imported and Shared Cases matter more.

### 2. In which Cases may a line be left out?

**A. Only in a Case with no other installation in it. (Recommended)**

- Pro: no forged line can pass as signed by another person.
- Pro: it is the simplest rule to check, by hand too.
- Con: one import or one invited member switches it off for good, also for Captures from before.

**B. Also in the exporter's own part of imported and Shared Cases.**

- Pro: more deleted addresses can be left out.
- Con: the exporter could replace another person's key and forge everything that person is shown to
  have signed, even when a timestamp or a teammate had already fixed it.

A is recommended because a package must not let one person speak for another.

### 3. When should it apply?

**A. The Operator chooses at each export, off at first. (Recommended)**

- Pro: nobody gets a weaker or less readable package without choosing it.
- Con: an Operator who overlooks the choice sends the address.

**B. The Operator chooses, on at first.**

- Pro: the address stays in only by choice.
- Con: after any deletion, recipients with older verifiers get "too old" unless the Operator acts.

**C. Always.**

- Pro: there is no choice to get wrong.
- Con: every such Case with one deletion loses proof, even for a harmless address.

A is recommended because the notice is already in the dialog, and the cost falls on the recipient.

### 4. What about the timestamps that a gap cuts off?

**A. Accept the loss, and state it in the dialog, both documents and the verifier. (Recommended)**

- Pro: the Operator can always remove a sign-in address from a Case that qualifies.
- Con: a recipient must read the statement to know that the older lines are less certain, and that a
  Capture after the gap can have no time limit.

**B. Accept it, and also record the hash of the line before in each new `deletion` entry.**

- Pro: for later deletions, an anchor after the deletion fixes the older lines again, unless the
  statement was already false when it was signed.
- Con: it does not give the time limit back to a line between the gap and the deletion.
- Con: it changes a signed entry, which the issue rules out, and every new deletion would then need a
  newer verifier. This was not tried.

A is recommended as the first step. B can follow later without changing the stand-in.

### 5. Should new `capture` entries also get a random value, against guessing?

**A. No. (Recommended)**

- Pro: no signed entry changes, and older verifiers still read every new Capture.
- Con: in the rare worst case above, a short token could be guessed.

**B. Yes, 32 random bytes in every new `capture` entry.**

- Pro: guessing stops being practical for those Captures.
- Con: every new Capture needs the newest verifier, for a risk that needs almost every other field to
  be known.

A is recommended because it takes a rare set of known fields to guess even a short token.
