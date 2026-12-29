# Google Drive as an Exhibit origin: pull chosen files into the Staging Pool

**Date:** 2026-12-29

**Status:** Draft. Nothing here is built, and this document approves nothing. The maintainer
decides whether Birdbrain ships a Google Drive origin at all.

**Frame of reference:** `origin/main` at `18052fe73`. This spec cites code by symbol, per
[`docs/README.md`](../README.md).

**Related:** issue #1143, which asks for this spec.
[ADR-0023](../adr/0023-exhibits-are-the-unit-of-evidence.md), which names the `google-drive`
origin, and [ADR-0024](../adr/0024-a-staging-pool-outside-the-chain.md), which defines the
Staging Pool. The
[Exhibit model rulings](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-08-30-exhibit-model-rulings.md),
cited here as X22 and X43.
[ADR-0063](../adr/0063-a-media-retrieval-is-an-exhibit-and-may-use-an-external-downloader.md),
the closest precedent for a network retrieval that adds signed fields.

**Terms:** Exhibit, Staging Pool, Manifest Entry, Content Hash, Persona, Egress, Operator, and
Certification are defined in [`CONTEXT.md`](../../CONTEXT.md). In this spec a _Google-native
file_ is a Google Doc, Sheet, or Slides deck, which has no file bytes until Google exports it. A
_stored file_ is one somebody uploaded to Drive, such as a PDF, which does.

## Problem

An Operator who wants a Google Doc in a Case exports it by hand, then uploads the result. The
Case then holds the bytes, and it holds nothing about where they came from: not the Drive file
id, not the time Google says the document last changed, and not the format the Operator asked
for. A user asked Birdbrain to pull documents from Drive directly.

A pull saves steps and records those statements beside the bytes. It does not make the document
more trustworthy. Everything Google says about a file is still only what Google said.

## Decisions already made

Ruling X22, ADR-0023, and the issue settle these. This spec does not reopen them.

- A pulled file lands in the Staging Pool and anchors nothing until the Operator commits it.
- The origin is `google-drive`.
- The Drive file id, revision id, and `modifiedTime` are recorded as claims from Google.
  Birdbrain attests only the bytes it received and when.
- The maintainer keeps three rulings: the sign-in to Google, the dependency, and the outside
  call on the evidence path. "Questions for the maintainer" asks for each.

## Recommendation in brief

| Item              | Recommendation                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in           | OAuth 2.0 in a browser with the `drive.file` scope and Google's file picker. Tokens stay in memory and are revoked when the pull ends |
| Client id         | The Operator's own Google Cloud project, one for each Persona. Birdbrain ships none                                                   |
| Export format     | Docs and Slides as PDF, Sheets as `.xlsx`. The Operator can choose another format for each file                                       |
| Dependency        | None. Plain HTTPS requests through `egressFetch`                                                                                      |
| A pull that stops | Finished files stay pooled, the unfinished one leaves nothing, and the Operator sees a result for each file                           |
| From an archive   | A pooled file that arrived in a Case Archive commits with Google's claims, no receipt, and the reason                                 |
| Unattended pulls  | No. Interactive only                                                                                                                  |

Three findings differ from what the issue assumed, and each needs the maintainer's attention:

1. Google's terms forbid embedding developer credentials in an open source project (F6).
2. Google gives no head revision id for a Google Doc (F12), so the claim the issue asks for is
   often not available.
3. A Sheet exported as `.xlsx` becomes an `attachment` under X43, and the issue says `document`.

## What the code does today

- **The signed entry has no place for a claim.** `ManifestExhibitEntrySchema` in
  `src/shared/schemas.ts` is `.strict()` and has no source field.
- **The pool has places, and commit drops them.** A `staging_files` row holds `source_url`,
  `source_claims`, and `arrived_at`. `commitStagedFiles` in `src/main/services/staging.ts` copies
  none of the three to the `exhibit` entry or to the `exhibits` row, then deletes the pooled row.
  The entry's `timestamp` is the time of commit. So the entry does not say when Birdbrain
  received the bytes, which is one of the two things X22 says Birdbrain attests.
- **The pool has no place for Birdbrain's own observations.** `staging_files` has no column for the
  request made, the Egress, or a Persona. `source_claims` is not that place: the migration that
  creates it defines it as what the Operator or an outside service said, unverified.
- **A pooled file stays out of a Shared Case and travels in a Case Archive.**
  `UNSYNCED_SUBDIRECTORIES` in `src/main/services/sharing/blobAcceptance.ts` keeps the pool out of
  sync. `collectStagingFilesForCase` exports every column of a pooled row, and
  `importStagingFileRows` restores `arrived_at`, `source_url`, and `source_claims` unchanged on the
  installation that imports the archive.
- **Committing has no dialog.** `onCommit` in
  `src/renderer/components/dashboard/cases/DataExplorer.tsx` commits at once, and so does the
  button in the row.
- **Kind comes from the bytes.** `detectExhibitKind` returns `document` for a PDF, `image` for a
  raster image, and `attachment` for everything else. A kind is permanent once committed.
- **Size has a ceiling.** The pool refuses a file over `MAX_MHTML_SIZE`, 200 MB.
- **Requests from the main process follow the Egress** through `egressFetch` in
  `src/main/services/egress.ts`.
- **The nearest pattern for a stored secret** is `KeyCipher` in
  `src/main/services/sharing/nodeKey.ts`, which wraps a value with Electron `safeStorage` and
  falls back to plaintext.

## What Google's pages say

Read on 2026-12-29 through a fetch service that answers from stored copies. Where the service
dated a copy, the copy was made between 2026-12-20 and 2026-12-29. It returned short quotes and
paraphrases and not whole pages. Whoever builds this reads each page again first. Nobody signed
in to Google, created a project, or called the Drive API for this spec.

| #   | What the page says                                                                                                                                                                                                                   | Source                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | `drive.file` is non-sensitive and covers files the user opens with the app or shares with it. `drive.readonly` is restricted: "View and download all your Drive files."                                                              | [Choose Drive scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)                                           |
| F2  | Google's picker for desktop apps opens in a new tab of the user's default browser. The redirect returns the chosen file ids and an authorization code. The page permits the `drive.file` scope only                                  | [Desktop picker](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker)                                         |
| F3  | A restricted scope needs verification. An app that can reach restricted data "from or through a third-party server" also needs a security assessment, and is verified again at least every 12 months. Personal use is an exception   | [Restricted scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) |
| F4  | Restricted scope verification is estimated at 6 weeks. Google charges no fee for a security assessment, and an assessor sets its own price. An unverified app that uses a sensitive or restricted scope is capped at 100 new users   | [Verification FAQ](https://support.google.com/cloud/answer/13463817?hl=en)                                                                  |
| F5  | A published app that shows its name on the consent screen needs brand verification: a verified domain, a homepage, and a privacy policy. Manual review takes 2 to 3 business days. The page states no fee                            | [Brand verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/brand-verification)                       |
| F6  | "Developer credentials may not be embedded in open source projects." The terms count client ids among those credentials                                                                                                              | [Google APIs Terms of Service, section 4b](https://developers.google.com/terms)                                                             |
| F7  | "You must never commit client credentials into publicly available code repositories." Authorization must not run in an embedded browser view. An app revokes tokens it no longer needs, then deletes them                            | [OAuth 2.0 policies](https://developers.google.com/identity/protocols/oauth2/policies)                                                      |
| F8  | A desktop app uses PKCE and a loopback listener on a random port. The client secret is optional in the token request. A refresh token is always returned. Revoking removes every scope granted to the project                        | [OAuth 2.0 for desktop apps](https://developers.google.com/identity/protocols/oauth2/native-app)                                            |
| F9  | A project in Testing status allows up to 100 test users, and each authorization expires after seven days                                                                                                                             | [Manage app audience](https://support.google.com/cloud/answer/15549945?hl=en)                                                               |
| F10 | `files.export` returns at most 10 MB                                                                                                                                                                                                 | [`files.export`](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/export)                                          |
| F11 | Docs export as `.docx`, `.odt`, `.rtf`, PDF, text, HTML, EPUB, and Markdown. Sheets export as `.xlsx`, `.ods`, PDF, HTML, CSV, and TSV, where CSV and TSV hold the first sheet only. Slides export as `.pptx`, `.odp`, PDF, and text | [Export formats](https://developers.google.com/drive/api/guides/ref-export-formats?hl=id)                                                   |
| F12 | `headRevisionId` and the checksums exist only for files with stored content, not for Google-native files. `version` is a number that grows with every change on the server                                                           | [`files` resource](https://developers.google.com/workspace/drive/api/reference/rest/v3/files)                                               |
| F13 | Reading a file's revisions needs the owner, organizer, file organizer, or writer role. The list can be incomplete                                                                                                                    | [Manage revisions](https://developers.google.com/workspace/drive/api/guides/manage-revisions)                                               |
| F14 | Revisions of a Google-native file "may be merged together"                                                                                                                                                                           | [Changes and revisions](https://developers.google.com/workspace/drive/api/guides/change-overview)                                           |
| F15 | `files.download` runs as a long operation. It takes a revision id for Docs and Sheets. The page states no size limit                                                                                                                 | [Long-running operations](https://developers.google.com/workspace/drive/api/guides/long-running-operations)                                 |
| F16 | The quota is 325,000 units for each user and 1,000,000 for each project, for each minute. An export or a file download costs 200 units                                                                                               | [Quotas](https://developers.google.com/workspace/drive/api/guides/quotas)                                                                   |
| F17 | Back off and retry on 429, on 5xx, and on a 403 that names a rate limit. A 401 means the token expired or is not valid                                                                                                               | [Resolve errors](https://developers.google.com/workspace/drive/api/guides/handle-errors)                                                    |
| F18 | An organization's Drive log records a read through the API as an "Item content accessed" event, with the app's name and OAuth client id. A reader outside the organization is anonymous unless the file was shared with them by name | [Drive log events](https://knowledge.workspace.google.com/admin/reports/drive-log-events)                                                   |

Unverified, because no page read for this spec answers it:

- Whether F3's security assessment applies to a desktop app that keeps restricted data only on the
  Operator's machine.
- What an assessor charges.
- Whether a client id added to an installer at release time, and kept out of the repository,
  counts as embedded in an open source project under F6.
- What error `files.export` returns for a file over 10 MB.
- Whether Google's token address accepts a code from a desktop app that sends PKCE and no client
  secret. F8 rests on a paraphrase.

## Design

### 1. Sign-in and token storage

#### The scope

| Question                   | `drive.file` with the picker                     | `drive.readonly`                                                    |
| -------------------------- | ------------------------------------------------ | ------------------------------------------------------------------- |
| What a token reaches       | The files the Operator picked for this client id | Every file the account can open                                     |
| Google's class             | Non-sensitive (F1)                               | Restricted (F1)                                                     |
| Review for a published app | Brand verification (F5)                          | Brand verification and restricted scope verification (F3, F4)       |
| Security assessment        | None named for this class                        | Required when a server is involved. Unverified for a local-only app |
| Repeats                    | None named                                       | At least every 12 months (F3)                                       |
| Cost                       | No fee stated. It needs a verified domain        | No fee to Google. The assessor sets a price (F4), amount unverified |
| Choosing files             | Google's own picker, in the browser (F2)         | Birdbrain builds and maintains a Drive browser                      |

**Recommendation: `drive.file` with the picker.** A stolen token reaches a handful of files the
Operator chose and not the whole Drive. It also avoids the restricted scope review.

#### Who holds the client id

Google identifies the calling app by an OAuth client id that belongs to a Google Cloud project.

- **A. The project holds one, in the repository.** F6 and F7 rule this out.
- **B. The project holds one, added to the installer at release time.** The Operator sets up
  nothing. The id is still readable in every installer, and whether F6 allows that is unverified.
  Every Operator shares one quota and one point of failure: if Google suspends the project,
  every installation loses the feature. The app name `Birdbrain` also appears in the Drive log
  of the organization that owns each file (F18).
- **C. The Operator makes one.** The Operator creates a Google Cloud project, enables the Drive
  and Picker APIs, and pastes the client id into Settings. This takes a set of steps in Google's
  console, and some Operators will not finish them. The project holds no credential, and Google's
  personal use exception (F3) describes this case.

**Recommendation: C for the first cut.** It is the only option that needs no reading of F6, and
it keeps the name `Birdbrain` out of a third party's log. B can follow if Google confirms in
writing that it is allowed.

**Client id only, if measurement 8 allows it.** F8 says the client secret is optional in the token
request. That is a paraphrase of one page, and nobody has tried it. If the exchange works without a
secret, Birdbrain asks for the client id only. The id is configuration and not a secret, so it lives
in the settings store. If Google refuses the exchange, the Operator pastes a client secret as well.
The settings store is plaintext, so the secret goes in its own file for each Persona, wrapped with
`safeStorage` and with no plaintext fallback. On a machine with no credential store, Birdbrain then
asks for the secret at each pull.

#### The flow

1. The Operator chooses **Add from Google Drive** in the Data screen's Staging group.
2. Birdbrain starts a listener on `127.0.0.1` at a random port. It makes a PKCE verifier and a
   random `state` value.
3. Birdbrain shows the sign-in address with **Open in default browser** and **Copy address**.
4. The Operator signs in, picks files in Google's picker, and consents.
5. The browser returns to the listener with the file ids and a code. Birdbrain refuses a request
   whose `state` does not match, closes the listener, and exchanges the code for a token.
6. Birdbrain reads each file's metadata, then lists names, types, sizes, the format it will ask
   for, and the resulting kind. The Operator confirms.
7. Birdbrain pulls the files one at a time into the Staging Pool.
8. Birdbrain revokes the token and forgets it.

The listener closes on the first valid answer, on cancel, and after ten minutes.

#### Where the token lives

- **A. In the settings store.** Plaintext on disk. ADR-0049 leaves settings outside live-store
  encryption. Rejected.
- **B. In its own file, wrapped with `safeStorage`** the way `KeyCipher` wraps the node key. This
  allows a pull with no browser step, and puts a lasting key to somebody's Drive on disk. It would
  need a rule for a machine with no credential store, where `nodeKey.ts` writes plaintext.
- **C. In memory, for one pull.**

**Recommendation: C.** Picking files already goes through the browser and returns a fresh code
each time (F2), so a stored token saves almost nothing. It also keeps
[ADR-0030](../adr/0030-persona-is-a-provenance-axis-beside-operator.md)'s rule of no secrets
beyond the browser session. The cost is that a pull interrupted by a crash starts again at the
picker. Google always issues a refresh token (F8). Birdbrain never writes it down and never uses
it, and a pull that outlives its access token stops and says so.

If a later version stores a token, it uses B with no plaintext fallback, and that is a new
decision.

#### Removing access

- At the end of a pull, on cancel, and at quit, Birdbrain sends the token to Google's revocation
  address and drops it from memory.
- If that request fails, Birdbrain says that access was not removed at Google and names the
  Google Account page where the Operator can remove it.
- After a crash Birdbrain has no token left to revoke. The refresh token stays valid at Google,
  and no copy of it remains on the machine. The next time the Operator opens
  **Add from Google Drive**, Birdbrain says the last pull did not finish and names the same
  page. It knows from a marker file that holds no token.
- **Settings** has one action that forgets the client id, and the client secret if one is kept.
- Removing access deletes no pooled file and no Exhibit.

### 2. Export format

A stored file arrives as its own bytes and needs no format. A Google-native file needs one, and
the format decides the kind under X43.

| Type   | Format                | Kind         | What to know                                                      |
| ------ | --------------------- | ------------ | ----------------------------------------------------------------- |
| Docs   | **PDF (default)**     | `document`   | Fixed pages that open without Google or an office program         |
| Docs   | `.docx`, `.odt`       | `attachment` | Editable. What survives of comments and suggestions is unmeasured |
| Docs   | HTML, zipped          | `attachment` | Several files in one                                              |
| Sheets | **`.xlsx` (default)** | `attachment` | Every sheet. Whether every formula survives is unmeasured         |
| Sheets | PDF                   | `document`   | Splits a wide sheet across pages                                  |
| Sheets | `.ods`                | `attachment` | Editable. What survives of formulas is unmeasured                 |
| Slides | **PDF (default)**     | `document`   | One page for each slide. Speaker notes and motion are unmeasured  |
| Slides | `.pptx`, `.odp`       | `attachment` | Editable                                                          |

**Not offered in the first cut:** Docs as RTF, plain text, EPUB, or Markdown, Sheets as HTML, CSV,
or TSV, and Slides as plain text (F11). CSV and TSV hold the first sheet only. The others add nothing
the table lacks for a reader of evidence, and each one offered needs its own measurement.
`detectExhibitKind` gives an RTF or EPUB file `attachment`. It gives a text format `attachment` too,
unless the text happens to begin with the bytes of a format it knows: text that starts with `BM`
reads as a bitmap and becomes an `image`. An Operator who needs one of these exports it from Google
and uploads it.

**Recommendation: the three defaults in bold, with a choice for each file among the formats in the
table.** An Operator who
wants both a PDF and a `.docx` pulls the file twice, and each result is its own pooled file and
its own Exhibit.

The issue says the kind is `document` or `image`. X43 takes the kind from the bytes. This spec
keeps X43, because a kind that depended on Google's label would be a claim stored as a fact.
Google's own type for the file is recorded among the claims, so a reader can see that an
`attachment` came from a Sheet.

**Size.** `files.export` stops at 10 MB (F10). In the first cut a larger file fails with a message
that tells the Operator to export it from Google and upload it. A later slice can use
`files.download` (F15), after a test shows what it accepts. For a stored file, the pool's own
200 MB ceiling applies, and Birdbrain checks the size Google states before it downloads.

**Refused types.** Folders, shortcuts, Forms, Sites, Drawings, Apps Script projects, and
Google's own video files are out of the first cut. Birdbrain refuses each one and says which type it is.

**Google's own restrictions stand.** When Google says the account may not download a file
(`capabilities.canDownload`), Birdbrain refuses it and does not look for another way.

#### What an exported file is

A Google Doc has no file bytes of its own. The PDF is a file Google made on request, at that
moment, in that format. Two consequences follow:

- The Content Hash covers that one export. It is not a fingerprint of the Google Doc.
- **Whether two exports of one unchanged document give the same bytes is unknown.** This spec did
  not measure it. Until somebody does, no text may suggest that a recipient can export the
  document again and compare hashes.

For a stored file Google states a SHA-256 (F12). Birdbrain compares it with the hash of the
received bytes and refuses the file when they differ. When Google states none, Birdbrain records
that and never treats the absence as a match.

### 3. Client library or plain requests

A pull needs five kinds of request: exchange the code, read metadata, export, download, and revoke.

- **A. Google's Node.js library.** `@googleapis/drive` 28.0.0 depends on `googleapis-common`, which
  brings `google-auth-library`, `gaxios`, `node-fetch`, and `https-proxy-agent` (npm registry, read
  2026-12-29). The [npm page](https://www.npmjs.com/package/googleapis) for the parent package says
  it is in maintenance mode. The library sends its own requests and has its own proxy handling, so
  Birdbrain would have to show that no request bypasses the Egress, and show it again at each update.
- **B. Plain requests through `egressFetch`.** Birdbrain writes the retry rule and the error
  mapping. PKCE needs a random value and a SHA-256, which Node's `crypto` provides.

**Recommendation: B.** Five requests do not justify a dependency tree on the evidence path, and
`egressFetch` already fails closed. Birdbrain checks each response against a schema before it uses
a field, as it does at other trust boundaries.

### 4. Rate limits and a pull that stops halfway

**Rate limits.** At 200 units for each export (F16), one user could make 1,625 exports in a minute
before reaching the limit. Birdbrain pulls one file at a time, so an Operator is not expected to
reach it. On the errors F17 says to retry, Birdbrain waits and tries again with a growing delay, at
most five times, then fails that file.

**Each file stands alone.**

1. Read the metadata.
2. Stream the bytes into `{caseId}/staging/`, hashing in the same pass, as `uploadToStaging` does.
3. Read the metadata again. If `modifiedTime` changed, the bytes cannot be tied to either reading.
   Birdbrain deletes them and tries once more, then fails the file and says that it changed during
   the pull.
4. Insert the `staging_files` row. This is the last step, so a row always has its bytes.

| What happened                                        | This file                  | The rest of the pull |
| ---------------------------------------------------- | -------------------------- | -------------------- |
| Pulled                                               | Pooled                     | Continues            |
| Not found, not allowed, too large, or a refused type | Nothing kept, reason shown | Continues            |
| Empty body, short body, or a checksum that differs   | Nothing kept, reason shown | Continues            |
| Token expired or revoked                             | Nothing kept               | Stops                |
| The proxy is down or the Egress cannot be read       | Nothing kept               | Stops                |
| The Operator cancels                                 | Nothing kept               | Stops                |

`uploadToStaging` stops at the first failure. A pull continues past a failure that concerns one
file, because one document the owner has locked says nothing about the next. Files pooled before a
stop stay pooled. The result list names every file the Operator picked, each with an outcome, and a
file Birdbrain never tried says so. A crash during step 2 can leave bytes with no row, the same
exposure an interrupted upload has today.

Pulling a file again adds a second pooled file. The pool is write-once, so nothing is replaced. The
row says when another file in the Case has the same hash.

A failed or cancelled pull writes no Manifest Entry.

**File names are untrusted.** The name comes from whoever named the file in Drive. Birdbrain stores
it as text. The path on disk uses Birdbrain's own id, with an extension from the requested format,
or from the name when it is only letters and digits.

### 5. Interactive or unattended

**Recommendation: interactive only.** An unattended pull needs a stored token, which section 1
rejects. It would also leave a regular pattern in the file owner's log (F18), and fill the pool with
files nobody has judged. Watching a document for changes is a different feature with its own design.

## What the signed entry gains

The `exhibit` entry gains two optional blocks and one optional field, only for origin `google-drive`.
The blocks are separate so that no reader can mistake a claim for an observation. An entry of that
origin carries `googleClaims` and exactly one of `receipt` and `receiptAbsent`. The verifier refuses
any other combination.

**`receipt`: what the installation that signed this entry did and observed.**

| Field                       | Meaning                                                        |
| --------------------------- | -------------------------------------------------------------- |
| `receivedAt`                | When the last byte arrived, by this machine's clock            |
| `method`                    | `export` or `download`                                         |
| `requestedFormat`           | The MIME type Birdbrain asked for. Present for `export` only   |
| `egressKind`, `egressLabel` | The Egress, as a `capture` entry records it. Absent for Direct |

**`receiptAbsent`: why no receipt is there.** Its one value is `arrived-in-archive`. "A pooled file
that arrived in a Case Archive" gives the rule.

**`googleClaims`: what Google stated, unchecked.**

| Field              | Meaning                                                   |
| ------------------ | --------------------------------------------------------- |
| `fileId`           | The Drive file id                                         |
| `mimeType`         | Google's type for the file                                |
| `modifiedTime`     | When Google says the file last changed                    |
| `version`          | Google's change counter, kept as text                     |
| `revisionId`       | The head revision id, when Google supplies one            |
| `revisionIdAbsent` | Present when `revisionId` is not: `not-supplied`          |
| `sha256`           | Google's checksum for a stored file, when it supplies one |

The entry's existing `name` field holds the Drive file name, which is also a claim.

**The revision id is often missing.** The issue asks for it on every Exhibit. Google supplies a head
revision id for a stored file only (F12). For a Google-native file it needs a separate list that
only somebody with edit rights can read (F13), and the list can be incomplete or merged (F14). An
investigator usually has view access. So the first cut records the absence for a Google-native file
and relies on `modifiedTime` and `version`. A later slice can ask `files.download` for a named
revision (F15) where the account may read revisions.

**What is left out.** The Google account's address, the owner's name, the last editor, the sharing
list, and the client id. The first and last could expose the Operator or a Persona in an export. The
others describe third parties, and an Operator who needs them can Capture the page that shows them.

**The file id can be a way in.** When a document is shared with anyone who has the link, a reader can
build that link from the id. Some files also need a resource key, which Birdbrain does not record.

- **Before commit**, the id leaves the machine in any Case Archive, because an archive carries pooled
  rows with their claims, receipt, and Persona label. When the pool holds a Drive file, the archive
  export says so and asks before it writes. The Export dialog starts an archive export, and so does a
  button on the Members tab where Shared Cases are unavailable. That button has no dialog today, so
  the question covers both.
- **After commit**, the id travels in every Evidence Package, Case Archive, and Shared Case that holds
  the Exhibit. The commit dialog says so.

**The commit dialog is new.** The build adds one for a `google-drive` row, and both ways to commit a
row open it. A manual upload still commits without one.

### Between pull and commit

- `staging_files` gains columns for the receipt and for the Persona, separate from `source_claims`,
  which holds `googleClaims`. `receivedAt` is the row's `arrived_at`. Commit reads all of them from
  the row, and never the Egress setting, which can change after the pull.
- **The claims, the receipt, and the Persona are unsigned in the database until commit.** Commit
  re-hashes the bytes and has nothing to check those values against, so somebody who can write to the
  database can change them before the entry signs them.

### A pooled file that arrived in a Case Archive

ADR-0024 lets pooled files travel, so one installation can import a file that another one pulled. The
importer did not receive those bytes from Google, and no signature in the archive covers a pooled row.
A receipt signed by the importer would state as its own observation something it only read in a file.

- **A. Sign the other installation's receipt, with that installation's id in it.** It keeps the time.
  It also puts an unsigned statement from an archive in the block that means "observed".
- **B. Refuse to commit the row.** Moving a Case to a new machine would then strand every pooled Drive
  file, which is the travel ADR-0024 protects.
- **C. Commit with no receipt and say why.**

**Recommendation: C.**

- The import marks every `google-drive` row it writes as arrived in an archive. It sets the mark
  itself and ignores any mark or installation id the archive states, because anyone can edit those. So
  an installation that imports its own archive also loses the receipt for files still in the pool.
- Committing a marked row writes `googleClaims` and `receiptAbsent: arrived-in-archive`. It writes no
  `receipt` and no Persona, because the Persona was declared to another installation.
- The claims in such an entry are what the archive says Google stated. The chain's signed `import`
  entry names the installation the Case came from and the hash of the archive's contents.
- The Data screen shows the time and Egress from the archive under "Stated by the archive, not
  observed by this installation", and the commit dialog says the entry will not hold them.
- An Operator who wants the receipt commits before exporting the archive. The archive export says so
  beside the warning about the file id.

### Schema step and older verifiers

- The blocks need the next free manifest schema version when they merge. The highest today is 8
  (`MANIFEST_SCHEMA_VERSION`). One new rule under `exhibit` in `FIELD_RULES`
  (`src/shared/manifestEntryRules.ts`) covers both blocks and `receiptAbsent`.
- The verifier learns them in a release before any build writes them, as ADR-0023 requires.
- An `exhibit` entry without any of them keeps the version it is stamped with today, so existing
  chains and new manual uploads verify as before.
- **An older verifier that has the "too old" outcome** stops at the entry. The standalone verifier
  exits with code 3, which is neither a pass nor a fail. `verify.sh` reports the chain as
  incomplete. If the blocks take version 9, today's build would print this:

  ```text
  Entry from a newer schema; verifier too old (at index 12; the entry states schema version 9, this verifier supports up to schema version 8)
  ```

- **A verifier from before that outcome existed** reports a broken chain. ADR-0023 accepts that
  nothing can recall those copies.
- `exhibits` rows gain columns for both blocks, `receiptAbsent`, and the Persona. `staging_files` rows
  gain the receipt and Persona columns and the archive mark. That takes a database migration and a
  Case Archive schema version.

**Rejected: no signed fields.** The claims could live only in the database. The entry would then say
`google-drive` with nothing behind it, and the claims could be edited without breaking the chain.

**Rejected: the claims in a separate file.** A Derived File is computed from an Exhibit, and Birdbrain
receives these claims from Google. ADR-0063 rejects the same shape for its retrieval record.

## Network and safety

### The Egress

- Every request Birdbrain sends goes through `egressFetch`. With the proxy down or the setting
  unreadable, nothing is sent and the pull stops.
- **The sign-in does not go through Birdbrain.** Google forbids an embedded view (F7), so the sign-in
  and the picker run in a browser that uses its own network path. An Operator whose Egress is Tor
  could sign in from their own address without noticing.
- While the Egress is not Direct, Birdbrain does not offer **Open in default browser**. It offers
  **Copy address** and says: "Your browser does not use Birdbrain's Egress. Open this address in a
  browser that takes the route you want Google to see."
- Signing in through a browser Birdbrain launches would follow the Egress. Whether Google accepts a
  sign-in in a browser another program controls, and whether F7 allows it, is unmeasured. It is not
  in the first cut.
- The warning that no VPN was seen ([ADR-0032](../adr/0032-route-app-egress-but-do-not-disguise-the-browser.md))
  applies before a sign-in as it does before a first contact with a site.

### What others learn

- **Google learns** the account, the client id and the Cloud project behind it, the address the
  requests come from, which files were picked and pulled, in which format, and when.
- **The organization that owns the file can learn** that an app read it, the app's name, and its
  client id. It sees the account's address when the account is inside the organization or the file
  was shared with it by name (F18). A pull can therefore alert the subject of an investigation. The
  screen says so before the first pull in each Case.

### A Persona's account and the Operator's own

- Before signing in, the Operator says whose account it is: their own, or a named Persona's. The
  `exhibit` entry's existing `personaId` and `personaLabel` record a Persona. ADR-0030 limits those
  fields to three origins, so it needs an amendment to admit this one.
- This is a declaration. Birdbrain cannot see which account the browser used. The wording is the
  one ADR-0030 sets for a declared Persona: "persona declared by operator."
- **One client id for each Persona, made in that Persona's own Google Account.** A client id shared
  between two Personas links them in Google's records and in a file owner's log. One made in the
  Operator's own Google Account links the Persona to the Operator. Birdbrain keeps a client id for each
  Persona and refuses to use one Persona's id for another.
- The default browser is often signed in to the Operator's own account. The sign-in step names the
  chosen Persona and says to check the account shown by Google.

### Shared Cases

- The Staging Pool does not sync, so no member receives a pulled file from the Shared Case until it is
  committed. A Case Archive still carries it, claims included, to whoever gets the archive.
- A commit sends the bytes and the claims to every member, the file id included, with the receipt when
  the entry has one.
- A member on an older build stops at the first entry that carries the blocks
  (`acceptEntrySegment`'s `newer-version` outcome) and receives nothing after it from that chain
  until they update. The commit dialog says so in a Shared Case.
- Tokens, client ids, and client secrets never sync, and no Case Archive holds one.

## Wording

Text on screen and in documents names Google as the speaker for every claim.

**Data screen, Properties, for a pooled or committed file:**

> **Received by Birdbrain:** 2026-12-29 14:03:11 UTC, as a PDF exported by Google at Birdbrain's request
>
> **Stated by Google, not checked by Birdbrain**
>
> File id: `1AbC…`
>
> Last modified: 2026-11-02 09:15:40 UTC
>
> Revision id: Google supplied none for this type of file

For a file that arrived in a Case Archive, the first line reads:

> **Received by Birdbrain:** not by this installation. The file arrived in a Case Archive.

**Certification, added when the export holds an Exhibit with a receipt. The count covers those only:**

> 3 exhibits were received from Google Drive. For each, this tool recorded the bytes it received and
> the time it received them. The file id, file name, version, and modification time are statements
> made by Google and recorded as received. This tool did not check them, and they do not show who
> wrote a document, when it was written, or what it said at an earlier time.

**Added when any Exhibit has no receipt:**

> 1 further exhibit is recorded as coming from Google Drive. It reached the installation that
> committed it in a case archive, and that installation did not receive it from Google. Its file id,
> file name, version, and modification time are as stated in that archive. This tool did not check
> them.

**Added when any Exhibit with a receipt was an export:**

> 2 of these are files Google generated on request from an online document. The hash of each
> identifies the generated file, not the online document.

No text calls a file original or authentic, or states an author or a creation date, on Google's word. A
Timestamp Token on the Exhibit dates the bytes Birdbrain holds. No screen shows it as a date for the
document.

## Public text a build would change

This spec changes none of these. The pull request that ships the pull does.

- `SECURITY.md`, "Network egress": the numbered list needs Google's hosts, and the sentence
  that says Birdbrain has no telemetry, no account, and no other network activity needs a clause: one
  optional feature signs in to an account the Operator already has.
- `SECURITY.md`, "Security architecture": the capture server's bullet names one loopback port. The
  sign-in listener is a second, short-lived one.
- `README.md`, the sentence that says you need no account.
- `website/content/docs/adoption-guide.mdx`: the paragraph on accounts, servers, and telemetry, and the
  table of what leaves the machine.
- `website/content/docs/features.mdx` (the "Network use" section) and
  `website/content/docs/threat-model.mdx`.

## Evidence-path impact

A build of this design is an Evidence-Affecting Change.

- **What the record supports.** With a `receipt`: an installation with a stated signing key recorded
  that it received these bytes at this time after asking Google for this file id, and recorded what
  Google said about the file. With `receiptAbsent`: an installation recorded that it committed these
  bytes from a Case Archive that said they came from this file id, and nothing about their receipt.
- **What it does not support.** That Google's statements are true, who wrote the document, that the
  document said the same before or after, or that nobody changed it between `modifiedTime` and the
  pull, or that nobody changed the row between the pull and the commit. The Operator holds the signing
  key and can write a consistent false entry, as
  [`SECURITY.md`](../../SECURITY.md) says.
- **Missing input fails.** An empty body, a missing `modifiedTime`, a response that does not match its
  schema, or a commit whose claims cannot be parsed refuses the file. So does a commit of an unmarked
  row whose receipt is missing or incomplete: `receiptAbsent` never stands in for a lost receipt.
- **Tests a build owes.** Known-answer tests for an entry with both blocks, with a stated revision id
  and without one. A known-answer test for a Drive row pooled on one installation, carried in a Case
  Archive, and committed on another: the entry holds the claims and `receiptAbsent`, and no receipt
  and no Persona. The same result when the archive states the importing installation's id or leaves out
  the mark. A test that the verifier refuses an entry with both `receipt` and `receiptAbsent`, and
  one with neither. A test that an older chain still verifies. A test that a committed Exhibit's
  claims, receipt, and Persona survive commit, archive export and import, and Shared Case sync. A test
  that an archive export with a pooled Drive file asks first. A test that no request leaves when the
  proxy is down. All of them run against recorded or invented responses, never a real account.

## What to measure before building

1. Two exports of one unchanged Doc, Sheet, and Slides deck, compared byte for byte in each default
   format, a minute apart and a day apart.
2. Whether an account with view access can read `version` and `modifiedTime`, and whether exporting a
   file changes either.
3. What `files.export` returns above 10 MB, and what `files.download` accepts.
4. Which hosts a download redirects to, and that `egressFetch` follows them under a proxy.
5. Whether the loopback redirect works in the browsers an Operator behind Tor or a proxy would use.
6. How long the setup takes an Operator who has never opened Google's console.
7. What a file owner's log shows for a pull.
8. Whether a client of type Desktop app completes the code exchange with PKCE and no client secret,
   through the desktop picker's flow.

## Slice plan

Each slice is its own pull request. Paths are at blocking tier in the
[evidence-affecting paths assessment](2026-07-31-evidence-affecting-paths-assessment.md) unless marked.

| Slice                     | What it does                                                                                                                                                         | Blocking-tier files                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0. Measure                | The eight measurements, with test accounts, written up as a spike. No production code                                                                                | None                                                                                                                                                                                                                                                                                                                                                                      |
| 1. Record the decisions   | An ADR with the maintainer's answers, which amends ADR-0030 for the new origin. `CONTEXT.md` terms                                                                   | None                                                                                                                                                                                                                                                                                                                                                                      |
| 2. Verifier first         | Reads both blocks and `receiptAbsent`. Ships in a release before slice 4. Also changes `src/shared/schemas.ts` and `src/shared/constants.ts` (advisory)              | `src/shared/manifestEntryRules.ts`. `src/shared/verify/**` and `src/main/services/verifyScript.ts` where a check or its output changes                                                                                                                                                                                                                                    |
| 3. Carry the claims       | Migration, commit and its new dialog, archive with its export question and import mark, sync, Data screen, report, and Certification. Nothing writes a Drive row yet | `src/main/services/staging.ts`, `src/main/services/db/**`, `src/main/services/caseArchive.ts`, `src/main/services/sharing/receivedEvidence.ts`, `src/renderer/components/data/**`, `src/renderer/components/dashboard/cases/DataExplorer.tsx`, `src/renderer/components/export/ExportDialog.tsx`, `src/main/services/reportHtml.ts`, `src/main/services/certification.ts` |
| 4. Sign in and pull       | Client id setting, listener, picker, pull, result list, and the public text                                                                                          | `src/main/services/staging.ts`, `src/main/services/egress.ts` if the requests need a change there, `src/renderer/components/data/**`. The new module joins the list                                                                                                                                                                                                       |
| 5. Larger and older files | `files.download` above 10 MB, and a named revision where the account may read one                                                                                    | The slice 4 module                                                                                                                                                                                                                                                                                                                                                        |

Slices 3 and 4 change the screen and ship with screenshots.

## Non-goals

- Writing to Drive, or changing a file, its sharing, or its comments.
- Comments, suggestions, and revision history as evidence of their own.
- Whole folders or shared drives in one action.
- OneDrive, Dropbox, and other services.
- A signed-in Google page as a Capture, which the existing Capture Methods cover.

## Questions for the maintainer

1. **May Birdbrain ask an Operator to sign in to Google?** Recommended: yes, as an optional feature,
   with `drive.file`, the picker, and a token kept in memory for one pull.
2. **Whose client id?** Recommended: the Operator's own. The alternative, one held by the project and
   added at release time, needs Google's written answer on F6 first. Whether the Operator also needs a
   client secret waits for measurement 8.
3. **Is a new dependency acceptable?** Recommended: add none, and send plain requests through
   `egressFetch`.
4. **May the evidence path call an outside service to acquire a file?** Recommended: yes, only when the
   Operator asks, only to Google's hosts, through the Egress, and into the Staging Pool.
5. **Is an exported Sheet an `attachment`?** Recommended: yes. Keep X43 and record Google's type as a
   claim.
6. **May a Google Doc's Exhibit carry no revision id?** Recommended: yes, with the absence recorded.
7. **May a Drive file that arrived in a Case Archive be committed without a receipt?** Recommended:
   yes, with the reason recorded.
8. **Does this ship?** Recommended: approve slice 0 only, then decide. Manual export and upload already
   gets the bytes into a Case. What a pull adds is Google's statements and fewer steps, and the
   setup in question 2 may cost an Operator more steps than it saves.
