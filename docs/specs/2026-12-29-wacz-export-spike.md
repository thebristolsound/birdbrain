# WACZ and its signing draft: export, alignment, or neither

**Date:** 2026-12-29

**Status:** A recommendation for the maintainer to accept or reject. It decides nothing and changes
no code. It answers [#799](https://github.com/thebristolsound/birdbrain/issues/799).

**Audience:** the maintainer, and whoever is next asked why Birdbrain does not write WACZ files.

**Frame of reference:** Birdbrain at `18052fe73`. Web sources were read on 2026-12-29.

## Answer

**Adopt selectively: build no WACZ export now, and do not adopt the signing draft.** An
[Evidence Package](../../CONTEXT.md) already encloses each Transaction Record as a WARC file, and
in a trial on invented content a standard tool packed that file into a valid WACZ, and a public
viewer replayed it. An export from Birdbrain would replay `background` Captures only. A `launched`
Capture's record lacks the page's own HTML, and an `extension` Capture has no record. The signing
draft shows less than the Manifest about the history of a Case. Its one useful difference, a
trusted time over the signature and not over the content alone, is already designed in
[#586](https://github.com/thebristolsound/birdbrain/issues/586), and not built. Two small steps are worth taking
instead, under [What to adopt without an export](#what-to-adopt-without-an-export). This
research found one repository that takes in WACZ files and no evidence of a recipient who wants one
from Birdbrain.

## How each statement is marked

| Mark | Meaning |
| --- | --- |
| [spec] | Read in a specification, from the text in its publisher's repository on GitHub |
| [code] | Read in this repository |
| [tried] | Observed in the trial that [The trial](#the-trial) describes |
| [source] | Read on a public page through a tool that returns extracts, not the whole page |
| [inference] | This document's reasoning |

## What the signing draft signs, beside the Manifest

A WACZ holds `datapackage.json`, which lists the SHA-256 of every other file, and
`datapackage-digest.json`, which holds the hash of that list [spec][1]. The signing draft adds one
`signedData` object over that hash [spec][2]. It is version 0.1.0 and calls itself "a working draft
for a proposal". It has two forms: an anonymous signature with a public key, and a signature by the
key of a domain's TLS certificate with an RFC 3161 token.

| Question | WACZ with `signedData` [spec] | Manifest and Evidence Package [code] |
| --- | --- | --- |
| What is covered | One hash, and through it every file listed at packing time | Each Manifest Entry: its body, its position and the hash of the entry before it (`verifyManifestChainText()` in `src/shared/verify/manifestChain.ts`). A `capture` entry names the hashes of the MHTML, screenshot, text, Transaction Record and PDF. The signed export entry covers the package's file list (`packageHash()` in `src/shared/verify/packageHash.ts`) |
| Whose key | Anonymous form: any ECDSA key, and the reader needs the public key from outside the file. Domain form: the key of a TLS certificate, so a certificate authority vouches for the domain name | An RSA key that the installation makes (`src/main/services/signingKey.ts`). The reader needs the SHA-256 of the public key file from outside the package (`KEY_COMPARISON` in `src/main/services/verifyProcedure.ts`). No third party vouches for a name |
| Who dates it | Anonymous form: the creator's own clock. Domain form: an RFC 3161 authority signs the signature, and `created` must be within 10 minutes of it. The token dates the packing, not the visit to a page | The computer's clock for every entry. An RFC 3161 token dates a Capture's Content Hash, which covers the MHTML and not the Transaction Record. In a Shared Case Birdbrain also requests a token for each new `merge` entry (`stampMerge()` in `src/main/services/timestampWorker.ts`), and retries only for the newest one that has none (`pendingReceiptStamp()` in `src/main/services/trustedTime.ts`), so an older `merge` can stay without its own. A token over one `merge` also shows that every entry before it existed by then, through `prevHash`. The timestamping setting can turn all of these requests off. Outside that, no token dates the chain (#586, open) |
| A Capture removed after signing | The list no longer matches the files, so validation fails. The holder of any key can rebuild and sign again under that key | The package check fails. In a full export, the chain names the Capture and its file is missing. A selection export also leaves out Captures that the chain names, and the verifier skips those, so there the check rests on the signed export entry, which lists the Captures selected. In both, an edited file list no longer matches the package hash in that entry (`verifyEvidencePackage()` in `src/shared/verify/evidencePackage.ts`). Without the installation's key, an edited chain fails too. A rewrite under a substitute key passes until someone compares the public key. The holder of the installation's key can rebuild the whole chain ([`SECURITY.md`](../../SECURITY.md)) |
| A Capture removed before packing | Nothing shows it. The format has no record of what is absent | A deletion made in the app leaves a signed `deletion` entry, and a selection export ships the full Manifest ([ADR-0009](../adr/0009-selection-exports-ship-the-full-manifest.md)) |
| Captures reordered | The page list has a hash but no meaning of order, and nothing links one page to the one before it | Each entry names its predecessor, so a changed order breaks the chain unless the key holder signs it again |

**The same guarantee by different means.** Both make a list of file hashes, hash the list and sign
the result, so both show that the files are the ones the key holder packed. Neither shows that a
web server sent the content. The draft says so itself: it "does not make any guarantees from the
perspective of the web server serving the content" [spec][2].

**Only the draft.** The domain form ties the signature to a name that a third party checked, and
its token dates the signature over the whole package.

**Only Birdbrain.** The Manifest records the order of events, deletions, exports, the Capture Method
and what each Capture lacks. WACZ specifies no field for any of these.

**Birdbrain's arrangement does not fit the draft.** Birdbrain signs with a local key and gets its
time from an authority. The anonymous form has no token field, and the draft forbids a property that
its form does not list [spec][2]. An
[open proposal](https://github.com/webrecorder/specs/issues/142) from 2023 asks for that
combination [source]. The domain form needs a server that holds the domain's key, which a
local-first app with one installation per Operator does not have [inference].

## Which Captures could be exported today

A conversion from MHTML is not needed, as
[ADR-0035](../adr/0035-one-transaction-record-per-capture.md) says. A Transaction Record is
already a WARC/1.1 file with one `gzip` member per record (`writeTransactionRecord()` in
`src/packages/transaction-record/lib/write.ts`), and a WACZ must hold at least one WARC [spec][1].
What matters is what each record holds.

| Capture Method | Exportable | What a reader would see |
| --- | --- | --- |
| `background`, with a record | Yes | The page, replayed from the responses the record holds. An exchange that was cached, failed, cancelled or still in flight has no response to replay. A response over the size budget, or one whose body the browser did not return, is present as an empty 200 when the site answered 200 (`stateOf()` in `src/packages/transaction-record/lib/collect.ts`, `WITH_RESPONSE` in `src/packages/transaction-record/lib/write.ts`) [code]. When that response is the page's own document, the reader sees a blank page |
| `launched` and `launched-passive`, with a record | In form only | A blank page. The record keeps no response body that the browser returns as text, the page's own HTML included ([`CONTEXT.md`](../../CONTEXT.md), **Transaction Record**; no session is marked durable in `src/main/services/launchedBrowser/tabRecording.ts`) [code] |
| `duplicate` | As its source | The source's record, which is a copy and not a second visit |
| `extension` | No | Nothing: it has no Transaction Record |
| `companion` | No | Nothing: nothing writes this method yet, and it never carries a record ([ADR-0034](../adr/0034-the-app-acquires-and-the-extension-is-a-companion.md)) |
| Any method, with no record | No | Nothing. This covers Captures older than the records, failed recordings, and `launched` pages not recorded from their document request |

**A Case that mixes them.** A WACZ page list would show the `background` Captures as pages, the
`launched` Captures as blank pages, and no trace of the rest. A `background` Capture whose record
left out the page's own document would be blank too. The format has no field for "this page exists
but is not here", so a reader who opens only the WACZ would take the list as the whole Case
[inference]. WACZ allows other files in directories of its own when `datapackage.json` lists them
[spec][1], so an export could carry the MHTML and the Manifest beside the archive. A WACZ viewer
would not show them [inference].

The Captures a person took by hand are the `extension` and `launched` ones. Those are the ones a WACZ
export would leave out or show blank [inference].

## What the record's rules do to replay

| Rule | Effect | Basis |
| --- | --- | --- |
| Bodies are stored decoded, with the framing headers renamed `x-orig-*` | No harm seen. The page, its style sheet and its image all displayed, although each response had reported `br` encoding. A payload hash covers the decoded body, so it does not match a hash of the bytes on the wire | [code], [tried] |
| Four credential headers hold a marker | The page still displayed. A script that read `document.cookie` got the text `[value replaced by Birdbrain]`, as if the site had set it. A page that acts on its cookie can replay differently from the visit | [code], [tried] |
| A `launched` record withholds request bodies ([ADR-0051](../adr/0051-a-launched-browser-records-no-request-body.md)) | Two `POST` requests to one address that differ only in the body cannot be told apart, so a viewer cannot know which answer belongs to which. With the bodies absent, the index gave both the same key | [code], [tried] |
| The record does not link a request to its response | The same confusion reaches `background` records, which do hold the bodies. The writer sets no `WARC-Concurrent-To`, and the reference indexer pairs two records only by that header. Both requests replayed the second answer, with the bodies present and without them | [code], [tried] |
| A body that was left out is marked `WARC-Truncated` with an empty payload | The index drops the mark. It lists the page as status 200 with the hash of an empty file, and the viewer shows a blank page with the address and date and no notice. The [inventory](../../CONTEXT.md) that explains it is in the Manifest, which a WACZ reader does not have | [code], [tried] |

The last row is the strongest reason against exporting `launched` Captures. A blank page under a
correct address and date reads as "the server sent nothing", and the record says something else.

It can reach a `background` record too. That happens when the page's own document was over 10 MB,
when it did not fit in what was left of the 50 MB for the whole record, or when the browser did not
return its body (`TRANSACTION_RECORD_RESOURCE_BYTES` and `TRANSACTION_RECORD_TOTAL_BYTES` in
`src/shared/constants.ts`) [code]. The trial gave a page document this shape in the `launched`
variant only. An export would have to check each record for it, and not only the Capture Method.

## Who wants this

No source found here names a recipient who asks for a WACZ from a tool like Birdbrain. **Birdbrain
has no evidence of a recipient.** The search was short and in English, so this is an absence of
evidence and not a survey.

| Source | What it says | What it does not say |
| --- | --- | --- |
| [Library of Congress, Recommended Formats Statement 2025-2026](https://www.loc.gov/preservation/resources/rfs/RFS%202025-2026.pdf) [source] | For web archives, WARC with record-at-a-time `gzip` is preferred. WACZ is acceptable | That it takes deposits from investigators. Its [format page](https://www.loc.gov/preservation/digital/formats/fdd/fdd000586.shtml), last updated in 2023, lists no WACZ holdings |
| [Digital Repository of Ireland, 2024](https://dri.ie/?p=38652) [source] | "Basically, what we ingest is a .wacz web archive file" | Anything about casework. It archives at-risk sites of its member organizations, made with a crawler |
| [Eurojust and ICC Office of the Prosecutor guidelines for civil society](https://www.eurojust.europa.eu/sites/default/files/assets/eurojust-icc-csos-guidelines.pdf) [source] | Collect online material in or near its native format: the address, the HTML source and a full-page capture, with a hash of each item | WACZ or WARC. Neither appeared in the extracts of the online section |
| [Bellingcat Auto Archiver](https://auto-archiver.readthedocs.io/en/latest/modules/autogen/enricher/wacz_extractor_enricher.html) [source] | Investigators' tooling can write WACZ, by running a crawler | Who receives the files |
| [Harvard's Scoop](https://lil.law.harvard.edu/blog/2023/04/13/scoop-witnessing-the-web) and [Starling Lab](https://starling.stanford.edu/prototypes/authenticated-web-archives/) [source] | A signed WACZ can be made and shows when a seal is broken | A body that received or asked for one |
| [PageCrawl](https://pagecrawl.io/help/web-archives/article/verifying-a-web-archive) [source] | A vendor of signed WACZ files names regulators, auditors and opposing counsel as readers | That any of them asked for the format |

The Library of Congress entry favors what Birdbrain already ships. A Transaction Record is WARC
with record-at-a-time `gzip`, the preferred form, and a WACZ is the acceptable one.

## Whether prior art helps or hurts

**It helps with the shape of the design.** An outside specification uses the same steps: hash each
file, hash the list, sign it, and get the time from an RFC 3161 authority. It also states the same
limit about the web server. Birdbrain can cite it for both.

**It hurts when it is cited for more than that.** A reviewer who opens the draft finds differences
that each need an answer:

- The draft is 0.1.0, a working draft, and a citation must say so.
- The draft expects ECDSA and Birdbrain uses RSA.
- The domain form names a certified creator and Birdbrain names only an installation's key.
- The draft's token covers the signature. Birdbrain's covers a Capture's content, so a reviewer can
  fairly ask what dates the chain. Outside a Shared Case's `merge` entries, nothing does yet (#586).

**The comparison also runs the other way.** A reader who knows WACZ and asks why Birdbrain has a
format of its own gets a short answer: a WACZ describes one package at one moment, and the Manifest
describes a Case over time, deletions included.

So cite the draft as a related design, name its version, and never write that Birdbrain is
compatible with it, conforms to it or follows it.

## What to adopt without an export

1. **Tell the recipient that the enclosed WARC opens in existing tools.** The trial opened a
   `.warc.gz` in ReplayWeb.page directly and packed another into a WACZ with `py-wacz`. A short
   docs page can say so, with three limits beside it. The viewer shows a blank page for a `launched`
   record, and for any other record whose page document was left out. A replay runs the page's
   scripts again. Neither the viewer nor the WACZ checks anything in the Manifest. This changes no
   evidence format.
2. **Link each response to its request with `WARC-Concurrent-To`.** WARC 1.1 defines the header
   for this [spec][3], and without it the reference indexer cannot pair a `POST` with its answer. This **is a
   change to an evidence format**: new Transaction Records would hold different bytes. Older records
   stay as written, and the verifier hashes the file whole, so earlier packages still verify. In the
   trial the index told the two requests apart once the links were added, but ReplayWeb.page then
   found neither answer, and the cause is not established. The change is therefore worth making for
   the record's own clarity, and nobody should promise replay from it.

**Nothing in the signing draft is worth adopting.** Its anonymous form adds nothing to
what the signed export entry shows. Its domain form needs a server and a public domain name, which
an Operator who has to stay unnamed may not want [inference]. A trusted time over the chain is #586,
whose [design](2026-10-02-chain-head-anchoring-design.md) uses the kind of token and the `openssl`
check that Birdbrain already has.

## What would change this answer

Any one of these reopens the question of an export:

- A named recipient asks for WACZ and cannot use the enclosed WARC.
- `launched` Transaction Records start to hold text bodies, so that an export covers the Captures a
  person took by hand.
- The signing specification leaves draft and admits a local key with an RFC 3161 token.

[ADR-0004](../adr/0004-adopt-osint-assurance-baseline.md) says that Birdbrain "will pursue WARC/WACZ
interoperability". That sentence can stay. The WARC half holds for `background` Captures now, and
the WACZ half has the conditions listed here. This is a deferral with conditions and not a
rejection, so it needs no entry in `.out-of-scope/`, whose README keeps deferrals out.

If the maintainer chooses to build instead, the slices would be:

| Slice | Changes an evidence format |
| --- | --- |
| Write `WARC-Concurrent-To` in new Transaction Records | Yes, the Transaction Record |
| Write a WACZ from one `background` Capture's record, unsigned, as a file outside the Evidence Package, and refuse a record whose page document has an omitted body | No. It is a derived copy, and it must say so |
| Extend it to a Case, with a page that lists every Capture the WACZ leaves out and why, and refuse any record whose page document has an omitted body, `launched` records included | No |
| Enclose the WACZ in an Evidence Package | Yes: the package layout, the file list behind the package hash, and the verifier |

A viewer is not one of the slices. ReplayWeb.page is licensed under AGPL-3.0. An export that a
reader opens elsewhere does not ship it, so its license does not decide the question. A replay view
inside Birdbrain would.

## The trial

Run on 2026-12-29 on one Linux host, in a scratch folder outside the repository. Nothing from it is
committed, and `package.json` is unchanged.

- **Input.** `writeTransactionRecord()` wrote records from invented exchanges with a page at
  `https://invented.example/`, a style sheet, an image and one `POST`. One variant had the bodies of a
  `background` record. Another had the shape of a `launched` record: no request bodies, and the text
  responses marked as left out. A third pair had two `POST` requests to one address, with their bodies
  and without them. **No record came from a real Capture**, so the trial shows how tools read the
  format and not how often real pages replay.
- **Packing.** `py-wacz` 0.6.0 with `cdxj-indexer` 1.5.0. `wacz create` and `wacz validate` exited 0 for
  every variant, the `launched` shape included, so a valid WACZ can hold a page that shows nothing. A
  WACZ with two records failed validation after one was deleted from the ZIP. The same content packed
  again without that record is valid.
- **Replay.** `replaywebpage` 2.6.0 from npm, served from the same host, in headless Chrome for
  Testing 159. The `background` shape displayed its heading in the style sheet's color, its image and
  the answer to its `POST`. The `launched` shape displayed a blank page. The plain `.warc.gz` displayed
  the page, style and image, but its `POST` was not found.

**Not tried:** a WACZ with `signedData`, a record from a real Capture, `js-wacz`, and any viewer
other than ReplayWeb.page.

## Sources

1. Webrecorder,
   [WACZ 1.1.1](https://github.com/webrecorder/specs/blob/main/wacz/1.1.1/index.md), stable version.
   Published at <https://specs.webrecorder.net/wacz/1.1.1/>, which this host could not reach.
2. Webrecorder,
   [WACZ Signing and Verification 0.1.0](https://github.com/webrecorder/specs/blob/main/wacz-auth/0.1.0/index.html),
   working draft.

3. IIPC,
   [The WARC Format 1.1](https://github.com/iipc/warc-specifications/blob/master/specifications/warc-format/warc-1.1/index.md),
   the `WARC-Concurrent-To` field only.

[The capture media research](2026-11-30-capture-media-archiving-research.md) summarizes the WARC and
WACZ specifications further.
