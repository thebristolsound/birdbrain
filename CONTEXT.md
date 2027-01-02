# Birdbrain

Open source web investigation and capture tool. An Electron desktop app and companion Chrome extension that capture web content into per-case archives with a hash-chained audit trail, then let an investigator search, tag, annotate, and export findings.

## Assurance baseline

Birdbrain has adopted a standards-based OSINT assurance baseline in
[`ADR-0004`](docs/adr/0004-adopt-osint-assurance-baseline.md). The maintained source register,
jurisdiction notes, architectural consequences, and decision gate live in
[`docs/agents/osint-investigation-standards.md`](docs/agents/osint-investigation-standards.md).

No universal "OSINT-compliant" product certification exists. Birdbrain must make narrow,
versioned, independently testable claims across investigation methodology, acquisition,
preservation, analysis, provenance, security, privacy, accessibility, and reporting.

For every evidence-affecting change:

- preserve immutable originals and model derivatives and assertions separately;
- record complete provenance, observation context, omissions, errors, and limitations;
- state exactly what verification proves and does not prove;
- retain backward verification for historical Evidence Profile versions;
- validate the affected method against known-answer data for the supported environment; and
- document remaining operator, organizational, and jurisdiction-specific obligations.

An evidence-affecting change includes acquisition, parsing, extraction, storage, hashing,
signing, trusted time, manifests, verification, redaction, export, reporting, and software
distribution when it can alter an evidentiary result or its interpretation.

## Language

### Investigation

**Case**:
A named investigation that owns Exhibits, Selectors, and Notes. The unit of organisation and export. Tags are shared across Cases, not owned by one.
_Avoid_: project, folder, workspace.

**Operator**:
The human investigator. Identified by `installationId` (per-install UUID) and the optional operator name, role, and organisation settings; the id and name are written into Manifest entries.
_Avoid_: user, analyst.

**Persona**:
A signed-in browser identity, the Operator's own or a pseudonym, registered installation-wide and recorded on each Exhibit it was present for. Orthogonal to the Operator, who is always the human and is always recorded beside it. Its sign-ins come from a cookie file, from a browser profile on the same computer (the sites the Operator picks, or every one), or by hand in a launched browser.
_Avoid_: alias, sock account, profile, identity, account.

**Case Archive**:
A portable `.birdbrain` file containing one Case's rows and files, chain-verified on import before any data is written. The Operator can encrypt one with a passphrase, which makes a `.birdbrain.age` file that holds the same archive ([`ADR-0071`](docs/adr/0071-a-case-archive-can-be-encrypted-with-a-passphrase-in-the-age-format.md)).
_Avoid_: backup, dump, case file.

### Acquisition

Clauses marked _Planned_ describe decisions in [`ADR-0034`](docs/adr/0034-the-app-acquires-and-the-extension-is-a-companion.md) and [`ADR-0035`](docs/adr/0035-one-transaction-record-per-capture.md) that no build implements yet. Until they ship, the extension acquires every operator-witnessed Capture itself. Under **Media Retrieval**, _Planned_ marks what [`ADR-0063`](docs/adr/0063-a-media-retrieval-is-an-exhibit-and-may-use-an-external-downloader.md) decides and no build implements yet.

**Capture**:
The primary artifacts taken from one observation of a single web page, stored on disk under its Case directory and indexed in the database: MHTML and, as available, a screenshot today, and for a `background` Capture a Transaction Record, unless recording it failed, and a PDF of the page, printed after everything else, unless the print failed, was over a size limit, or would have shown a page the window navigated to after the save. Legacy Captures may be HTML only. A `background` Capture's Manifest Entry carries an inventory: which artifacts the Capture holds and why any is absent, what the Transaction Record lacks, the Image Source Pinning counts, and the screenshot's size and whether it was scaled down, cut short, or trimmed. A `launched` Capture carries the same inventory, with a Transaction Record when recording began before the page's document request and a PDF unless the print failed; a launched browser pins no image, so its Image Source Pinning counts are zero. A `duplicate` of one carries its source's inventory and copies its Transaction Record and PDF. _Planned:_ Captures acquired by the other Capture Methods carry the inventory and a PDF too.
_Avoid_: page, snapshot, record.

**Transaction Record**:
The WARC holding the HTTP requests and responses of the observed navigation that the browser handed over complete, from its first request to the moment of Capture. `background` Captures carry one today, unless recording failed, and `launched` Captures carry one unless recording failed or did not cover the page from its document request, such as a page that began loading before recording started or the first page of a tab opened by Ctrl-click or middle-click; the inventory records why one is absent. A `launched` record is taken with the browser's HTTP cache disabled, and its inventory says so and counts the exchanges a service worker served. A `launched-passive` Capture always carries one, because passive capture stores no page without one. The Capture's inventory accounts for every exchange the record lacks or holds in part: one served from the cache, failed, cancelled, still in flight, reported finished with no response, over the size budget, or, in a `background` record, without its body when the wait for late bodies ended (at most 30 seconds), and a request whose body the browser did not hand over in full. The record holds what the browser's network stack handed over (decoded bodies, headers as parsed), never bytes read off the wire. The values of four standard credential headers (`Cookie`, `Set-Cookie`, `Authorization`, `Proxy-Authorization`) are replaced with a marker before the record is written, and the inventory names them ([`ADR-0036`](docs/adr/0036-credential-header-values-never-enter-a-transaction-record.md)). A Transaction Record from a launched browser (`launched` or `launched-passive`) holds no request body, and the inventory counts the request bodies the engine withheld ([`ADR-0051`](docs/adr/0051-a-launched-browser-records-no-request-body.md)). A `launched` record also keeps no response body the browser returns as text, the page's own document included, and the inventory counts each one it left out. A secret in any other header, a URL, or a response body stays in the record, and so does one in a request body of a `background` record. Present only when recording was on before the page loaded; never reconstructed afterwards.
_Avoid_: network log, HAR, archive, WARC file (as the general term).

**Capture Server**:
The Hono HTTP server in the main process (port 19845) that the Chrome extension posts captures to. The extension's only way into the Capture Lifecycle. In a browser Birdbrain launched, the extension asks this server for a Capture and the app takes it: the server accepts no capture bytes from there. A Background Job and a clicked Capture in a launched browser reach its admission without the server. Transport only: a route parses the request, hands it to the Capture Lifecycle, and maps the outcome to a status code. It holds no admission policy.
_Avoid_: ingest server, capture API.

**Active Case**:
The one Case the Operator is working in, chosen in the app or from the extension. Required before a Capture Session can start and before the extension may attach a Tag or Note to a page. _Planned:_ a browser Birdbrain launched works in the Active Case of its Capture Session, and the Companion carries the Active Case into the Operator's everyday browser.
_Avoid_: current case, selected case, open case.

**Capture Session**:
The state between the Operator starting and stopping work into the Active Case. While it runs, the Active Case's Selectors are matched against browsed pages. In a browser Birdbrain launched, the session captures every page that loads, or only the pages a Selector matches, when the Operator chose that at launch (ADR-0037), and the everyday browser never captures without a click. _Planned:_ in a browser Birdbrain launched, recording is on during a session, so every Capture taken during it carries a Transaction Record.
_Avoid_: session (unqualified), auto-capture, recording mode.

**Capture Scope**:
The browsing a Capture Session may record and capture in: every tab and window in the default browser context of a browser Birdbrain launched, while the session runs, and never the Operator's everyday browser (ADR-0037). Any other browser context, such as a private window, has a cookie store of its own, so the engine never records or captures in it ([stage 2 design](docs/specs/2026-10-10-capture-engine-launched-browser-design.md#tabs-windows-and-browser-contexts)). The engine enforces the boundary, so the Manifest Entry of a Capture taken inside it states the boundary through its Capture Method, as one the engine enforced, never as the Operator's declaration. That statement is signed with the installation's key: it shows that software enforcing the boundary wrote the entry, and it does not constrain an Operator who holds that key ([`SECURITY.md`](SECURITY.md)).
_Avoid_: designated window, capture window, scope (unqualified).

**Port mode**:
_Planned._ A Capture Session in which Birdbrain drives the launched browser over a debugging port on the computer's loopback address instead of the pipe, chosen by the Operator at the session's first launch for the whole session ([`ADR-0034`](docs/adr/0034-the-app-acquires-and-the-extension-is-a-companion.md), amended 2026-12-01). Pages do not see the browser's automation flag. Any program on the computer can take over the browser and read its cookies, and each Capture's Manifest Entry states the connection.
_Avoid_: debug mode, remote debugging mode, stealth mode.

**Capture Lifecycle**:
Operations that mutate an MHTML Capture beyond its database row: admission of a request from any extension route (operator gate, Active Case resolution, exclusion, the manual dedup window, the screenshot cap, the session count, the activity events) and of a clicked Capture from a browser Birdbrain launched (the same operator gate, case and exclusion check, with the exclusion policy applied to both the committed URL and the address at the cut, and no manual dedup window) and of a Background Job (the Case, which must exist when the job is queued and must not be archived, and the exclusion policy, asked as the job is queued, again as it starts, and on the address its render ended on; the queue applies the operator gate when a job is queued, resumed or retried, and the ingest applies it before anything is signed; no manual dedup window) and, _Planned_, of a `companion` Capture (the extension routes' operator gate, Case and exclusion check before the Companion attaches to the tab, with the manual dedup window for a click, and the same but the window again on the address at the cut), ingestion (parse, hash, store, schedule selector matching), duplication, deletion (manifest entry + DB row + on-disk files, one at a time or as a batch), verification, and case-wide re-extraction. The forensic-bearing path. Legacy HTML Captures (pre-migration v11) appear in deletion and verification but have no manifest entry and no ingest path; new Captures are MHTML-only.
_Avoid_: capture service, capture manager.

**Capture Method**:
How a Capture was produced. Today: by the Chrome extension (`extension`, operator-witnessed), by a silent hidden-window render (`background`), by copying another Capture in the same Case (`duplicate`, which observed nothing), by the Operator's click in a browser Birdbrain launched (`launched`, operator-witnessed, a Transaction Record when recording began before the page's document request; not offered on macOS until it is validated there), or by a running Capture Session in a launched browser without a click (`launched-passive`, never operator-witnessed). _Planned:_ `companion` (through the Companion in the Operator's everyday Chromium browser, operator-witnessed, never a Transaction Record) joins `launched` and `launched-passive` in replacing `extension`, which stays as a legacy value on Captures already written; a launched browser runs only inside a Capture Session, apart from the windowless seeding launch of a Persona cookie import, which opens no window and loads no page ([`ADR-0034`](docs/adr/0034-the-app-acquires-and-the-extension-is-a-companion.md)). Which Persona was present is recorded beside the method, never inside it.
_Avoid_: capture type, capture mode, persona-window.

**Companion**:
_Planned_ for the Operator's everyday browser, and built for a browser Birdbrain launched, where the extension already acquires nothing. The browser extension once acquisition has left it. It carries the Active Case, Tags, Selectors and highlights into the Operator's everyday browser and acquires nothing itself. In a Chromium browser it also opens the pipe for a `companion` Capture; Firefox gives an extension no such pipe, so a Firefox Companion offers no Capture.
_Avoid_: extension (unqualified), plugin, add-on.

**Recapture**:
A fresh background Capture of an existing Capture's URL, stored as a linked sibling that supersedes it. The original is never touched; both stay fully visible.
_Avoid_: refresh, re-fetch, update.

**Background Job**:
One URL the Operator asked Birdbrain to render in the background into a Case, held from the moment it is accepted until it ends: stored as a `background` Capture, skipped, by a rule that refuses it or because its Persona was gone before it started, failed, or cancelled, by the Operator or because its Persona went while it ran. A Recapture, a pasted URL's Capture and a link Capture each come from a Background Job. Its stored record survives a restart. That record is the job's state, never evidence: it stays out of the Manifest, and nothing that verifies a Capture reads it.
_Avoid_: task, queue item, recapture (for a job that supersedes nothing).

**Batch**:
The Background Jobs one Operator action queued, always into one Case. A single Recapture from the Capture menu is a Batch of one, and a retried Background Job stays in the Batch that first queued it.
_Avoid_: run, bulk job.

**Duplicate**:
A byte-for-byte copy of a Capture whose integrity verifies at the moment of copying, stored in the same Case as its own Capture with a Manifest Entry linking back to the source. It observed nothing and is never a second sighting of the page.
_Avoid_: copy, clone, second capture.

**Media Retrieval**:
_Planned._ A request the Operator starts, after a Capture is stored, for one media file that Capture's page referenced, stored as an Exhibit of its own that names the Capture. It is a second retrieval, made at a later moment and often by a different program, and never shows what the page played during the Capture.
_Avoid_: rich capture, media capture, video capture, download (as the term).

**Consent Suppression**:
The record that maintained consent/cookie-notice filter lists were active while a background Recapture rendered. Absent for operator-witnessed Captures and for renders where the filter engine was unavailable.
_Avoid_: cookie blocking, banner removal.

**Image Source Pinning**:
The record that a background Recapture pointed each image it displayed from a set of alternatives (an `img` with `srcset`, not a `picture`'s) at the source it displayed, before the screenshot and the MHTML, narrowing the set of one displayed from a width or a density other than 1x to that candidate so it keeps its density, with how many images that covered and how many of those were still loading, or had failed to load, just before the save ([ADR-0055](docs/adr/0055-a-background-render-pins-image-sources.md)). The counts cover only images that had settled and displayed an image before the pin. An image still loading, one that failed to load, one shown from a `blob:` address, and any image in a frame or a shadow root are left as they are and not counted. A `duplicate` carries its source's. Absent for operator-witnessed Captures and for Captures with no inventory.
_Avoid_: `srcset` rewrite, image fix.

**Egress**:
The network path Birdbrain's outbound traffic takes: Direct from the Operator's own connection, through a Proxy, or through Tor. Set once for the installation; while it is not Direct, nothing Birdbrain sends leaves directly except Shared Case sync, and a Capture that Birdbrain renders records which Egress it used and the Operator's label for it. It hides where the Operator is, not what browser is looking. A VPN on the Operator's machine or network leaves the Egress Direct: Birdbrain still sends directly and the VPN carries the traffic.
_Avoid_: route, VPN mode, anonymous mode.

**Scroll-to-load**:
An optional phase before a Capture's artifacts are taken in which the page is scrolled to trigger lazy-loaded content. A `background` Capture's Manifest Entry records that the phase was requested, whether it ran, how it ended, the last height it read of the document, body or inner panel it scrolled, and whether it lifted a scroll lock. A scroll step that throws, or a lifted scroll lock that cannot be restored, fails the Capture. _Planned:_ the extension's scrolling capture, which records nothing and keeps a static Capture when scrolling fails, gives way to the Companion, whose Captures record the phase the same way ([companion design](docs/specs/2026-10-17-capture-engine-companion-design.md)).
_Avoid_: scrolling capture, scrolling mode, pre-scroll.

**Bound TLS Details**:
The TLS security details the browser reported on the response that produced a Capture's bytes: when the page navigated itself, the last navigation that replaced the page, never one the browser cancelled, such as a download or an empty answer. Recordable only because the engine was attached before the request was sent. `background` Captures and `launched` Captures in a Chromium browser carry them today; a `launched` Capture carries them only when its tab's navigation was recorded from its document request. A property of the Capture itself, unlike the TLS Cert Chain: the browser's summary, holding no certificate bytes. Absent, with the reason in the Manifest Entry, when the Capture has no Transaction Record, for an `http:` page, for a cached response, when the browser reported none, when the window committed a page after network recording stopped and before the save, a reload of the same address included, and when the page the Capture saved is one no recorded request produced, such as the blank page the window loads first, which the page can go back to; absent for Firefox, and for `companion` and `duplicate` Captures.
_Avoid_: capture cert, TLS evidence, cert chain (for this).

**Extracted Text**:
The plain text pulled from a Capture at ingest: a Derived File whose authoritative copy is the
`.txt` file on disk beside the Capture, integrity-bound through the Manifest. `capture_texts`
holds the database copy for query paths, and `captures_fts` is a derived index over it,
maintained by triggers. Nothing writes it directly. Healing a suspect database copy
(`rebuildFts`) re-reads the files on disk.
_Avoid_: text content, FTS content, text sidecar.

**Exhibit**:
One unit of acquired evidence in a Case, anchored in the Manifest: a Capture, an uploaded file, a saved image, an imported document. Every Exhibit has a kind (what it is) and an origin (how it arrived), and an Exhibit Number once committed.
_Avoid_: artifact, evidence file, item, attachment (as the general term).

**Derived File**:
A file Birdbrain computes from an Exhibit (its extracted text, thumbnail, EXIF data, document metadata, the records of a tool report), anchored to that Exhibit through a Derivation. Never evidence on its own.
_Avoid_: sidecar (as the general term), derivative, output.

**Derivation**:
The record of how a Derived File was produced: which Exhibit, which computation, which tool version, when. What lets an investigation graph be rebuilt from the chain.
_Avoid_: transform, processing step, extraction record.

**Exhibit Number**:
The sequential per-Case reference an Exhibit receives when it is committed, never reused, recorded in its Manifest Entry so a citation such as "Exhibit 7" is verifiable.
_Avoid_: exhibit id, reference number, label.

**Staging Pool**:
A Case's write-once holding area for files that have arrived but are not yet evidence. A pooled file is hashed but not anchored; only an explicit commit makes it an Exhibit.
_Avoid_: scratch area, inbox, drafts, uploads folder.

### Provenance and integrity

**Manifest**:
The hash-chained, operator-attributed audit log written to each Case directory. It records every ingestion, duplication, and timestamping of a Capture, every export, Case Archive export, and import of the Case, and each deletion of a Capture from its Case other than those below. Deleting a whole Case, Purge Archived Cases, Clean Orphans, deleting a legacy HTML Capture, deleting a Capture's row or changing its Case in the database settings (Settings -> Database -> Tables), restoring a database that lacks the Capture, and downloading a single Capture write no entry. Existence and chain integrity are part of the forensic value of an export.
_Avoid_: audit log, journal, ledger.

**Manifest Entry**:
One signed line of the Manifest, of type `capture`, `deletion`, `timestamp`, `export`, `archive-export`, `import`, `exhibit`, `derivation`, `renumber`, `member-add`, `member-revoke`, `merge`, `exclude`, or `timestamping`. No build writes a `timestamping` entry yet.
_Avoid_: manifest record, log line.

**Chain Id**:
The id an Exhibit's own Manifest Entry names it by. It differs from the Exhibit's id only when a Case Archive import renamed the Exhibit to avoid an id collision.
_Avoid_: signed name, original id.

**Confirmed Chain Id**:
A Chain Id the id map an `import` entry anchors vouches for. A Chain Id worked out only from an Exhibit's place in the chain and its bytes is inferred: it may be right, but nothing signed confirms it.
_Avoid_: resolved id, guessed id.

**Shared Case**:
A Case held by more than one installation: one Manifest per member, plus `merge` entries naming other members' heads. Verification proves each member's chain under that member's key, that every `merge` names chain states that exist, and that every citation resolves to one Exhibit.
_Avoid_: team case, synced case, collaborative case (as the term).

**Owner**:
The installation that created a Shared Case. The only one that writes `member-add`, `member-revoke`, and `exclude`; the roster is read from its Manifest and nowhere else.
_Avoid_: host, creator, administrator.

**Member**:
An installation in a Shared Case's roster, added by the Owner's `member-add` and removed from sync by its `member-revoke`. A member signs its own chain with its installation key and is cited by its Member Code; one person on two machines is two members. A revoked member keeps the copy it holds.
_Avoid_: peer, user (as the term).

**Invite**:
The single-use string (`bbinvite1` and base32) the Owner creates to admit one installation to a Shared Case. It names the Owner's node and relay, never a direct address, carries a one-time secret, and stops working after 24 hours, or sooner if the Owner cancels it or quits Birdbrain. Using it sends a join request that the Owner approves, assigning a Member Code, or declines.
_Avoid_: invitation code, ticket (the transport ticket is one field inside it).

**Member Code**:
The one-to-three character prefix (`[A-Z0-9]`) the Owner assigns a member at approval, recorded in its `member-add`. In a Shared Case a citation is `<Member Code>-<Exhibit Number>`; a Case with no `member-add` has no prefix.
_Avoid_: member prefix, initials.

**Entry Hash**:
The hash over a canonicalized Manifest Entry together with its predecessor's Entry Hash - the link that makes the Manifest a chain.
_Avoid_: line hash, record hash.

**Content Hash**:
The SHA-256 over a Capture's stored bytes. What chain verification re-computes, and one of the two subjects a Timestamp Token can attest to; the other is the Entry Hash of an earlier entry of the token's own chain.
_Avoid_: file hash, capture hash.

**Trusted Time**:
The axis recording whether a Capture's Content Hash is anchored by an RFC 3161 token: `rfc3161` (stamped), `pending` (eligible, not yet stamped), or `none` (grandfathered legacy Capture). Orthogonal to Integrity Status.
_Avoid_: timestamp status, stamp state.

**Timestamp Token**:
The RFC 3161 token returned by a TSA, binding an asserted time to a submitted imprint. Its subject is a Content Hash or, with `subject: 'entry'`, the Entry Hash of an earlier entry of its chain. Over a `merge` entry it is the receipt a receiving member stamps, which dates the receipt and not any Capture. Over any other entry it is a chain anchor, which shows that the chain up to that entry existed by the token's time. No build writes a chain anchor yet.
_Avoid_: stamp, TSA response.

**TSA**:
The external RFC 3161 Time-Stamping Authority whose endpoint the Operator configures (`tsaUrl`, defaulting to DigiCert).
_Avoid_: time server, timestamp service.

**Integrity Status**:
The axis recording whether a Capture's bytes and chain position survived intact: `verified`, `tampered`, `missing`, `chain-broken`, or `legacy`.
`verified` displays as "Matches the recorded hash" in report.html and in the app. Where the app shows no time for the check, it uses the past tense: "Matched the recorded hash when last checked", or "matched when last checked" after a count. `tampered` displays as "Changed since capture" ("Changed" where space is tight): the tool observes that the bytes changed, not who changed them. The stored and exported value stays `tampered`, because existing packages and older verifiers read it. On the Data screen `tampered`, `missing`, `chain-broken` and a repeated Exhibit Number count together as Integrity exceptions.
_Avoid_: verify status, health; "tampered" or "altered" as the displayed name of this state.

### Corroboration

Corroboration is gathered after a Capture is stored and binds nothing about the captured
transaction. Never phrase these as properties of the Capture itself.

**TLS Cert Chain**:
The certificate chain re-fetched from the origin after a Capture is stored, recording what the origin served at `refetchedAt` - a different moment from the capture ([`ADR-0002`](docs/adr/0002-tls-capture-corroboration-only.md)).
_Avoid_: capture cert, TLS evidence.

**Wayback Snapshot**:
One archive.org record of a captured URL, discovered by a post-capture lookup.
_Avoid_: archive copy, mirror.

**Wayback Ref**:
A Wayback Snapshot the Operator has pinned to a Capture as a persisted corroboration reference.
_Avoid_: archive link, saved snapshot.

### Analysis

**Selector**:
A user-defined text or regular-expression pattern that the Operator wants to find across a Case's Captures. It matches page text only, never a Capture's web address. Records where it came from (the extension, a Capture, a Note, or by hand) once, at creation.
_Avoid_: pattern, rule, keyword, signal.

**Selector Lifecycle**:
Operations that create, update, or delete a Selector and asynchronously reconcile its **persisted matches** against the Case's existing Captures. Owns chunking, capping, and FTS fallback uniformly across all entry points (IPC, Capture Server). On `update`, clears stale `selector_matches` rows and re-runs matching when the pattern or `isRegex` flag changes. On `rescan`, re-matches an unchanged Selector against every Capture in the Case; it adds matches and never clears. Each `rescan`, and no other pass, writes a row in `selector_rescans`: the pattern it ran with when it starts, and its end time, Captures checked and skipped, and matches inserted when it ends. A row with no end time is a pass that is still running or was cut short. The table is local and never travels in a Case Archive. Every pass, the one at ingest included, checks any stored text that is not empty. It checks empty stored text only when the Capture is recorded as having had text to read and has no text hash, so a pattern such as `^$` matches a page whose text is empty. The other Captures with empty stored text are skipped: one with no text, one whose text is unknown because it predates migration 52 or came from another member without a signed text hash, and one whose text file is lost. Emits `selectors:rematched` when async work completes so UI consumers can refetch case-wide counts.
_Avoid_: selector service, selector manager.

**Persisted Match**:
A row in `selector_matches` recording that a Selector's pattern hit a specific Capture's stored text. The source of truth for case-wide counts, dashboard badges, and CSV export. Eventually consistent with the Selector definition (async re-match window). Records when it was found (`matched_at`) and which pass found it (`match_origin`: `capture-time`, `create`, `update` or `rescan`); a later pass that finds it again keeps the first values, except that an edit to the Selector's pattern deletes its matches and finds them again as `update`. Both are null on a row from before migration 46 and on one imported from a Case Archive older than version 16, and the import leaves null any value that is not one Birdbrain writes: a null makes no claim about when or why that match was found.
_Avoid_: selector hit, match record.

**Foreground Match Preview**:
A renderer-local, in-memory run of a Selector's pattern against the open Capture's text, used while the investigator is tuning a pattern. Has no IPC round-trip, writes nothing to the database, and is not part of the Selector Lifecycle. Distinct from **Persisted Match**: previewing answers "does this pattern hit _this_ page right now"; persisted matches answer "how many captures in the case hit this pattern."
_Avoid_: live match, instant match.

**Tag**:
An installation-wide classification label, unique by name. It attaches to Exhibits and Notes in any Case; no Case owns a Tag, and merging two Tags reaches every Case that used either.
_Avoid_: label, category, keyword, signal.

**Note**:
Rich-text commentary owned by a Case, optionally anchored to a Capture, to a region of its screenshot, to a passage of its Extracted Text, or to a Finding in it.
_Avoid_: comment, annotation, memo, analyst notes.

**Favorite**:
An Operator's per-Capture bookmark, used to filter the capture list. Purely organisational; carries no evidentiary meaning.
_Avoid_: pin, star.

**Annotation**:
A mark on a Capture's screenshot or on an image Exhibit, such as a rectangle, arrow, highlight, text
label, freehand stroke, Redaction or Pin. The image is never changed. A Redaction on
an image Exhibit is applied only in a Working Copy, because the report does not print image Exhibits.
_Avoid_: markup, drawing, note.

**Pin**:
A numbered Annotation whose written explanation is a **Note** in the Case: the Note has the Pin's id, author and Case, and appears in Notes beside every other Note. The Pin keeps a plain text copy of that Note for releases that do not read it, and shows that copy only while its author has written no Note for it.
_Avoid_: callout, marker.

**Redaction**:
An Annotation that obscures a region. Burned into the reproduced image in `report.html`, and into the screenshots a Working Copy copies, unless the Operator switches Redactions off for that export - the stored original and the content-addressed copy inside the Evidence Package stay unannotated. A Working Copy leaves out the saved page of a Capture that has one. For an image Exhibit that has one, it holds a PNG copy with the Redactions burned in, and neither the image nor a Derived File of it.
_Avoid_: blackout, mask, censor.

**Mention**:
An inline token in a Note's body referencing a Capture, any other Exhibit of the Case (a committed file), a Selector, a Tag, or another Note - written with the `@`/`#` grammar and stored as a typed node in the Note document.
_Avoid_: link, embed, entity token.

**Backlink**:
The reverse edge derived from a Mention: the set of Notes whose bodies mention a given Capture, other Exhibit, Selector, Tag, or Note. Computed from the references index, never authored directly.
_Avoid_: incoming link, reverse reference.

**Extracted Datum**:
One category/subcategory/value triple pulled automatically from a Capture's text - an address, hash, CVE, or tracking code. Investigation subject matter, not an integrity construct.
_Avoid_: entity, indicator, artifact.

**Finding**:
Something the tool found in a Capture's text rather than something the Operator wrote: a Persisted Match or an Extracted Datum. The unit below the Capture that a Note can anchor to.
_Avoid_: hit, result, entity.

**Subject**:
Anything a Case investigates that a claim can be about - a person, pseudonym, organization, account, site, document, place, or event - with a name and an Operator-extensible kind. Never evidence on its own.
_Avoid_: entity, node, target, person of interest.

**Joint**:
One claim about a Subject, or between two Subjects, together with the Exhibit spans that support it and the spans that conflict with it. Proposed until the Operator accepts or rejects it; an accepted Joint records the Operator's judgement, not a proof.
_Avoid_: link, edge, connection, relationship; "proven" or "verified" for an accepted Joint.

**Source Class**:
The Operator's classification of what kind of source an Exhibit is: original, contemporaneous report, later copy or retelling, commercial or aggregator report, AI-origin, or unclassified. Distinct from an Exhibit's origin, which records only how the file arrived.
_Avoid_: provenance class, source type, origin.

**Withheld from analysis**:
An Operator flag on an Exhibit that keeps every analysis in its Case from reading it, so it never appears as support or as surfaced material. The Operator's own Case search still shows the Exhibit, marked as withheld. Unrelated to a Shared Case `exclude` entry and to the URL exclusion policy.
_Avoid_: excluded, hidden, suppressed (for this flag).

**Own Identifier**:
An address, handle, domain, or other identifier the Operator marks as their own, such as a Persona's account shown in a captured page's header. No analysis follows it, so a Joint never rests on the Operator's own presence in a Capture.
_Avoid_: my account, self selector, persona identifier.

**Case revision**:
The state of a Case an analysis run reads, in three parts: a generation that changes when the database or the Case is replaced (a restore, or a Case Archive import), a counter that every write to a run input advances (Notes, Selectors, Extracted Data, Exhibits, search builds, and the investigation records), and the head of the Case's Manifest. Two revisions are equal only when all three parts are. Edits outside the run inputs, such as Tags, leave it unchanged.
_Avoid_: Case version, revision number, snapshot.

### Export and verification

**Evidence Package**:
The exported bundle: `manifest.jsonl`, the signed `export-entry.json`, `signing-public-key.pem`, `evidence.json`, `report.html`, `certification.html`, `VERIFY.md`, `verify.sh`, and the selected Exhibits with their Derived Files.
_Avoid_: export, bundle, ZIP.

**Working Copy**:
A clearly labelled non-evidentiary export for the Operator's own use: the selected Exhibits, their screenshots, and Notes, without Certification. It leaves out the saved page of a Capture that has a Redaction, and holds only a redacted copy of an image Exhibit that has one, unless the Operator switches Redactions off for that export. Not an Evidence Package; an Evidence Package always includes its Certification and full Manifest.
_Avoid_: draft export, partial package.

**Certification**:
The operator statement in an Evidence Package naming the tool, hash algorithm, process, TSA identity, and per-Capture Trusted Time counts.
_Avoid_: cover sheet, declaration, certificate, attestation.

**Verify Runbook**:
The `VERIFY.md` instructions telling a third party how to check the package with standard tools, independent of Birdbrain. The canonical TSA check (`openssl ts -verify`) lives here. `verify.sh`, enclosed beside it, is the same six steps as a runnable script; the runbook stays the explanation and the authority.
_Avoid_: verification guide, instructions.

**Package Verification**:
The standalone verifier's integrity and internal-consistency check over an Evidence Package, treating the signed Manifest as the sole source of truth. A PASS is not an authenticity claim, and its timestamp checks are structural only - a binary PASS is not a Verify Runbook PASS.
_Avoid_: validation, authentication.

**Package Hash**:
The hash over an Evidence Package's contents, recorded in the `export` Manifest Entry that produced it.
_Avoid_: export hash, bundle hash.

**Package Layout**:
Where each member of an Evidence Package sits and what it is named: the page archive, screenshot and Timestamp Token of a Capture, the file of any other Exhibit, each Derived File, and the fixed root documents. Held once and read by the writer, by Package Verification, and by the Verify Runbook, so no two of them can name the same member differently.
_Avoid_: package structure, zip layout, file tree.

**Package Contents**:
The files one export encloses: for each Exhibit in its scope, the Exhibit's own files, its Derived Files and its Timestamp Token, each either enclosed or left out. Decided once for an export, so the report, the index, the Certification and the package cannot state different contents.
_Avoid_: file list, package manifest, inventory (a Capture's Manifest Entry carries one).

**Evidence Profile**:
The versioned public specification of Birdbrain's evidence protocol - schemas, package layout, canonicalization, verification statuses, and migration rules. Not yet published; required before general forensic-assurance claims ([`ADR-0004`](docs/adr/0004-adopt-osint-assurance-baseline.md)).
_Avoid_: evidence spec, format version.

### Governance

**Evidence-Affecting Change**:
A change to acquisition, parsing, extraction, storage, hashing, signing, trusted time, manifests, verification, redaction, export, reporting, or software distribution that can alter an evidentiary result or the interpretation of one. Carries the per-change obligations listed under the preceding "Assurance baseline" section.
_Avoid_: risky change, core change, forensic change.

## Relationships

- A **Case** owns many **Exhibits**, **Selectors**, and **Notes**; a **Capture** is one kind of **Exhibit**
- A **Tag** is installation-wide and classifies **Exhibits** and **Notes** in any **Case**; no **Case** owns it
- A **Capture Lifecycle** operation on an MHTML **Capture** writes a **Manifest** entry attributed to an **Operator**
- A **Persona** is installation-wide like a **Tag**; an **Exhibit** records at most one, with the label it had at acquisition, and never in place of the **Operator**
- A background **Recapture** or a pasted URL's **Capture** may render through a **Persona**'s browser session and records that it did; a `launched` **Capture** records the **Persona** its browser was launched under, whose browser profile that browser ran on; an extension **Capture** can only declare which **Persona** the operator says was signed in
- The **Capture Server** receives raw captures from the Chrome extension and hands them to the **Capture Lifecycle**
- A **Background Job** enters its **Case** through **Capture Lifecycle** admission, which refuses an archived **Case** and an excluded address; the queue schedules and renders the job and keeps its own refusals (a missing operator name, an address that is not a URL, a link source that no longer holds, an address the local address policy refuses)
- A **Capture Session** runs against exactly one **Active Case**; the extension attaches a **Tag** or **Note** only to the **Active Case**, capturing the page first when it has no **Capture** yet
- Each **Manifest Entry** carries an **Entry Hash** over itself and its predecessor's, which is what makes the **Manifest** a chain
- A **Capture**'s **Content Hash** may be attested by one **Timestamp Token** from a **TSA**, moving its **Trusted Time** from `pending` to `rfc3161`
- **Trusted Time** and **Integrity Status** are orthogonal: a byte-perfect **Capture** is integrity-verified whether or not it carries a trusted timestamp
- A **Recapture** produces a new **Capture** that supersedes an existing one; both remain visible and neither is overwritten
- A **Background Job** ends with at most one **Capture**; a **Recapture** is the **Capture** of a **Background Job** that supersedes an existing **Capture**. Every **Background Job** in a **Batch** targets the **Batch**'s one **Case**
- A **Duplicate** is a new **Capture** that links to its source and shares its **Content Hash**; unlike a **Recapture** it observed nothing
- A link **Capture** observed its destination afresh, so unlike a **Duplicate** it is a new sighting; it names the **Capture** whose stored page held the link (ADR-0040)
- A **TLS Cert Chain** and a **Wayback Ref** attach to a **Capture** as corroboration only, and bind nothing about the captured transaction
- **Bound TLS Details** are part of the **Capture** and describe the captured transaction; they never substitute for the **TLS Cert Chain**, which stays the floor wherever it runs; _planned:_ it is skipped while the **Egress** is not Direct (#1695)
- Creating or updating a **Selector** triggers the **Selector Lifecycle** to (re)compute **Persisted Matches** for the **Case**'s existing **Captures**, asynchronously
- A **Foreground Match Preview** is computed in the renderer against the open **Capture**'s text and never touches **Persisted Matches**
- A **Capture**'s **Extracted Text** is a **Derived File** on disk (authoritative), mirrored to the database for the **Selector Lifecycle** and search
- A **Derived File** is anchored to its parent **Exhibit** through a **Derivation** and is never evidence on its own
- A file in the **Staging Pool** is hashed but not anchored; committing it makes it an **Exhibit** with an **Exhibit Number** and a **Manifest Entry**, and discarding it writes nothing
- A **Note** may anchor to a **Capture**, to a region of its screenshot, to a passage of its **Extracted Text**, or to a **Finding**
- A **Joint** cites spans of **Exhibits** on each side; a **Note** may supply a **Joint**'s claim but never supports it
- Accepting a **Joint** never merges its **Subjects**: three pseudonyms the Operator believes are one person stay three **Subjects** joined by accepted **Joints**, so rejecting one **Joint** visibly disconnects whatever was reached through it
- An Exhibit whose **Source Class** is AI-origin, like a **Note**, may supply a **Joint**'s claim but never supports it
- A **Joint**'s strength is never a label or a score: it is read from the **Source Class**, independence, distinctiveness, and conflicts of its reviewed support
- In a **Shared Case** a proposed **Joint** stays with the member whose analysis proposed it; each accept syncs attributed to its member, and so does a reject once the **Joint** has synced; a reject of a **Joint** that has not synced stays local and syncs only if another member later accepts that **Joint**. Members who disagree leave the **Joint** contested rather than overwritten. **Withheld from analysis** is each member's own flag and syncs: no analysis on an installation that has received the flag reads the withheld Exhibit, and the flag does not bind an installation until it has synced there
- In a **Shared Case**, deleting a **Capture** never changes another member's **Note**, **Annotation**, **Pin** or tag application on it. Those stay as their author signed them, hidden with the **Capture**, until that author changes them, and a **Note** keeps its link, shown as a deleted **Capture**
- Sharing a **Case** for the first time signs the Owner's older **Notes**, **Annotations**, **Pins** and tag applications in it that are provably the Owner's, so a member receives them on the first sync; a later invite signs nothing, and a **Case** that is never shared is not changed. The first share never signs an older tag, because nothing records who wrote it, so an older application of it stays on the Owner's copy too. So does an older row on a legacy html or imported **Capture**, which no member can hold. In a **Case** imported from an archive, this installation's own included, the share cannot tell the Owner's older rows from the exporter's, so it signs only those on a **Capture** or Exhibit created since the import. A **Case** whose chain records an archive export, or holds a line that does not read as an entry, signs no older row, because a teammate who imported the archive may hold those rows under the same ids. Later writes on an older tag keep the earlier behaviour: applying it signs the application, and renaming or deleting it signs the tag
- **Joints** never derive from other **Joints**: a **Subject** reached only through another **Subject** is a path of **Joints**, and a direct **Joint** between the ends needs Exhibit spans of its own
- Material surfaced for a **Joint** arrives unreviewed: it supports or conflicts with the **Joint** only once the Operator adds it, and it never changes whether the **Joint** is accepted
- A **Joint** and every Operator decision on it are Case data like a **Note**: attributed to the **Operator**, recording which layer proposed the **Joint**, and never a **Manifest Entry**
- An account **Subject** is never a **Persona**; the Operator marks a **Persona**'s accounts as **Own Identifiers**, which no analysis follows
- A document **Subject** is bound to one **Exhibit**, or, after the investigation engine's first slice, to one message inside an `mbox` **Exhibit**
- A path between **Subjects** counts only accepted **Joints**
- The **Package Layout** names where every member of an **Evidence Package** sits; the writer, **Package Verification** and the **Verify Runbook** all read it from one place
- The **Package Contents** say which files an export encloses and the **Package Layout** says where each sits; only the writer reads the **Package Contents**, because **Package Verification** and the **Verify Runbook** work out what a package must hold from the **Manifest**
- An **Evidence Package** contains the **Manifest**, a **Certification**, a **Verify Runbook**, and the exported **Exhibits**; **Package Verification** establishes the chain from the **Manifest** and reconciles the unsigned index against it

## Example dialogue

> **Dev:** "When the extension posts a capture, who writes the **Manifest** entry?"
> **Domain expert:** "The **Capture Server** receives the request, but the **Manifest** write is part of the **Capture Lifecycle**'s ingest step - the server is only the transport."
>
> **Dev:** "And when the user creates a **Selector**, who runs it against existing **Captures**?"
> **Domain expert:** "The **Selector Lifecycle**. It owns 'create + match retroactively' as one operation. Whether it was triggered from the IPC handler or the **Capture Server**'s `/api/selectors` endpoint shouldn't matter."
>
> **Dev:** "What if the investigator is editing a regular expression while staring at one Capture and wants instant feedback for that page?"
> **Domain expert:** "That's a **Foreground Match Preview** - the renderer runs the pattern against the open Capture's text in-memory. It's not a Persisted Match and it doesn't go through the Selector Lifecycle. Mixing the two breaks the Selector Lifecycle invariant that case-wide counts reflect what the persisted matcher computed."
>
> **Dev:** "A capture reads `verified` but its badge still says something about time. Is it half-broken?"
> **Domain expert:** "Those are two axes. **Integrity Status** `verified` means the bytes and the chain survived. **Trusted Time** `pending` means it's an eligible capture that hasn't had a **Timestamp Token** issued yet. It's fully integrity-verified either way."
>
> **Dev:** "Then what does the **TLS Cert Chain** prove - that we saw that cert when we captured?"
> **Domain expert:** "Nothing about the captured transaction. We re-fetch it from the origin after storing, so it records whatever was being served at `refetchedAt`. Same for a **Wayback Ref**. If we ever phrase either as 'the certificate for this capture' we've made a claim we can't defend."
>
> **Dev:** "Is running our verifier enough to hand a package to the other side?"
> **Domain expert:** "**Package Verification** is an integrity and internal-consistency result, not an authenticity claim. The **Verify Runbook** is what makes the **Evidence Package** checkable without trusting us - the canonical TSA check is `openssl ts -verify` from `VERIFY.md`. A binary PASS is not a runbook PASS."
>
> **Dev:** "If I duplicate a capture, do I get a second observation of the page?"
> **Domain expert:** "No. A **Duplicate** copies bytes that already verify and links to its source; it observed nothing. A **Recapture** goes back to the URL and observes again. Only the second is a new sighting."

## Flagged ambiguities

- "service" was used loosely for everything in `src/main/services/` - resolved: prefer **Capture Lifecycle** / **Selector Lifecycle** when referring to the orchestrating modules; keep "service" only for thin wrappers around external systems (for example the TSA or the Wayback Machine).

- "timestamp" conflates two incompatible claims: `Capture.timestamp` is the observation time asserted by the capturing machine's clock, while a **Timestamp Token** is a third party's attestation. Say "capture time" for the former and "trusted timestamp" or "stamped at" for the latter. Treating them as interchangeable is the most damaging slip available in this domain. For a page the extension uploads, the capture time is the moment the Birdbrain app had received the whole request, read once from the app's own clock. The app does not store, sign or show the time the extension sends. Captures from builds before #931, and any Duplicate of one, keep the time their extension sent.

- "verify" means four operations that establish four different things: verifying a **Capture** (bytes plus chain position), verifying the **Manifest** chain, **Package Verification** of an export, and the runbook's `openssl ts -verify` of a **Timestamp Token**. Never write "verified" unqualified in user-facing text or a commit message - name which one.

- "archive" is overloaded three ways: a **Case Archive** (`.birdbrain` file), a Case's `archived` boolean (hidden from the dashboard), and archive.org. Keep **Case Archive** for the file, say "archived Case" for the flag, and always say "Wayback" for archive.org.

- "hash" spans integrity and subject matter: **Entry Hash**, **Content Hash**, and **Package Hash** are integrity constructs, while the MD5/SHA-1/SHA-256 values under **Extracted Datum** are findings pulled out of page text. Qualify every use.

- "pin" spans three unrelated actions: a **Pin** is a numbered Annotation explained by its **Note**; a **Wayback Ref** is "pinned" corroboration; and bookmarking a Capture in the list is a **Favorite**, never a pin. Any capture-list action labelled "pin" is a Favorite.

- "Signals" is the user-facing name of the screen that shows Selectors and Tags together. The domain terms are **Selector** and **Tag** everywhere else (lifecycles, Persisted Match, routes, repos, schemas); "signal" is not a domain term, appears in code only in that screen's component names and its coverage strip, and never in schemas, channel names, or domain discussion.

- "source" is used for four unrelated things: `CaptureSource` (`auto`/`manual`/`selector`/`recapture`), a Note's `sourceUrl`, the extraction pipeline's `extractionSource`, and the overview's Sources block. Say "capture trigger" for `CaptureSource` and reserve "source" for the origin a Capture came from.

- "auto-capture" names four unrelated things: the top-bar control that starts and stops a **Capture Session**, a switch until the capture control's menu took it over (#813), the Signals row and the `autoCaptureMode` setting that edit a Case's URL exclusion policy (#744), the Capture Server capturing a page before the extension attaches a **Tag** or **Note** to it, and passive capture, which ADR-0037 returned to a launched browser only (#600). Say "Capture Session" for that control, "exclusion policy" for the row, "capture-then-attach" for the server path, and "passive capture" only for the pages a Capture Session in a launched browser takes without a click (ADR-0037).

- "exclusion" names three unrelated things: the URL exclusion policy that stops the extension capturing a page, a Shared Case `exclude` entry that marks an Exhibit as excluded, which an Evidence Package states but no export acts on, and an Exhibit **Withheld from analysis**. Name which one; never write "excluded" for the third.

- "batch" is two things: a **Batch** of Background Jobs, and a batch delete, which removes several Captures in one Capture Lifecycle operation. The defined term means only the first; say "batch delete" for the second.

- "recapture" is wider in code than in the domain: every **Background Job**'s events and its `CaptureSource` say `recapture`, a pasted URL's and a link Capture's included, though neither supersedes anything. In prose, say **Recapture** only for a Capture that supersedes an existing one, and **Background Job** for the job that renders any background Capture.

- "route" is the Capture Server's HTTP route (a handler that parses a request and hands it to the Capture Lifecycle). The path outbound traffic takes is the **Egress**; never call it a route.

- "session" is four things: a **Capture Session**; one app launch, which the crash-recovery prompt tracks through a lock file; the last Case and screen the app restores on launch ("session restore"); and the browser profile a webview or a **Background Job** renders in, which for a **Persona** is its persona session. Unqualified "session" means Capture Session; qualify the other three.

- "staging" and "derivation" are domain terms (**Staging Pool**, **Derivation**) that code comments also use casually: the scratch directory an archive import unpacks into, the scratch file a database snapshot writes through, and any computed value. In prose, reserve both words for the domain terms and say "scratch" or "computed" for the rest.
