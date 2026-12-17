# Annotation storage: a Note beside each pin, and annotations on image Exhibits

**Date:** 2026-12-17

**Status:** Draft. The maintainer chose the storage option on 2026-12-17. The maintainer has not yet
reviewed this text, or the three rules listed under
[Rules that need approval](#rules-that-need-approval). Nothing here is implemented.

**Frame of reference:** `origin/main` at `8b5629809`. This spec cites code by symbol, per
[`docs/README.md`](../README.md).

**Related:** issue #2539, which this document answers, under the plan in #2526. #2540 builds the pin
notes, #2552 builds annotations on image Exhibits, #2538 keeps deleted pins, and #2550 adds the
export switches. The section on working-layer rows in the
[Shared Cases design](2026-09-19-collaborative-cases-design.md) defines signed rows.

**Terms:** Annotation, Pin, Note, Capture, Exhibit, Mention, Shared Case, Case Archive, and Evidence
Package are defined in [`CONTEXT.md`](../../CONTEXT.md). In this document, a pin's _Note_ is the
`notes` row that has the pin's id, and a pin's _body_ is the `body` column of its own row. An _older
release_ is one built before this design. A _tombstone_ is a row kept and marked deleted, so that
the deletion can sync.

## Problem

The annotation overhaul needs two things that the present tables cannot hold:

- **A pin's text must be a Note.** It must appear in Notes, carry Mentions, and be searchable. Today
  the text is plain text in `annotation_pins.body` (`src/main/services/annotations.ts`).
- **The Operator must be able to annotate an image Exhibit.** `annotations` and `annotation_pins`
  are keyed by `capture_id`, and an uploaded image has no row in `captures`.

Three facts limit the answer:

- **Signed columns are fixed.** `SPECS` in `src/main/services/db/workingRowRepo.ts` lists the
  columns each synced table signs. `verifyWireRow` in `src/main/services/sharing/workingRows.ts`
  refuses a row with any other set, so a new column on a synced table breaks sync with every older
  release.
- **A copy never changes another member's signed row.** That is the ruling of October 21, 2026 on
  #1877.
- **Older releases stay in use.** Members update at different times. v1.0.1-beta.27 already syncs
  annotations.

## Decision

The maintainer chose option B on 2026-12-17, after a decision council argued three options:

- **Each pin gets a Note.** The Note is an ordinary `notes` row with the same id as the pin. The
  pin's `body` stays as a plain text copy.
- **Capture annotations stay where they are.** `annotations` and `annotation_pins` keep their
  columns.
- **Image Exhibit annotations get their own tables.** A new pair of synced tables has the same
  columns, keyed by the Exhibit.

### Options rejected

| Option                                               | Why it was rejected                                                                                                                                                                                                                      |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. The text stays in the pin's row alone             | No signed column can hold a Mention. Tags, search, and the Mention index would each need a second version for pins. When a Capture is deleted from a Shared Case, its author's pins become tombstones (#1877), so the text would go too. |
| C. New tables keyed by Exhibit hold every annotation | A copy cannot move another member's signed rows, so both sets of tables would be read for good. An older release would refuse every new annotation on a Capture.                                                                         |

## Notes for pins

### Which text is shown

One function reads a pin's text, and the editor, Notes, the report, and `notes.md` all call it:

| The `notes` row with the pin's id, by the pin's author | Text shown                                     |
| ------------------------------------------------------ | ---------------------------------------------- |
| Live                                                   | The Note's text. An empty one reads `No note`. |
| A tombstone                                            | None. The pin reads `No note`.                 |
| Absent                                                 | The pin's `body`                               |

When a pin and its Note differ, the Note is therefore what is shown and printed.

The author must match as well as the id. Pin ids are visible to every member, so a member could sign
a Note under the id of someone else's pin. `rowIdCollision` then refuses the real author's Note on
each copy that already holds the other one. Matching the author makes such a pin fall back to its
own signed `body`, and never show text its author did not write.

### Writing a pin's text

- **One write, one version.** Saving a pin's text writes the Note and the pin's `body` in one
  transaction. Both rows are signed at one version, which the `version` option of `signLocalRow`
  already allows. A sync page never splits a version (`offerPage`), so a member receives both rows
  together.
- **Either screen.** The rule lives in the main process, so an edit in Notes updates the pin's
  `body` too.
- **Only the author.** Another member's pin and Note are read-only, as `updateNote` and `upsertPin`
  enforce today.
- **`body` holds plain text.** It is the text `noteDocToText` derives from the Note, so a Mention
  appears in it as its label.

The Note of a pin on a Capture has these values:

| Column                       | Value                                                            |
| ---------------------------- | ---------------------------------------------------------------- |
| `id`                         | The pin's id                                                     |
| `capture_id`                 | The pin's Capture                                                |
| `title`                      | Empty. Notes builds the label from the pin's number and Capture. |
| `anchor_kind`, `anchor_json` | Empty. The shared id leads from the Note to the pin.             |

A new anchor kind is not possible, because `parseNoteAnchor` throws on a kind it does not know and
an older release would refuse the row. The `region` kind needs a width and a height above 0, which a
pin does not have.

### Pins that exist today

After the upgrade, a step gives each of this installation's own live pins a Note that holds its
`body`. The text in `body` is not changed or removed.

- **When it runs.** It runs at every startup, beside `runExhibitBackfill` in `src/main/index.ts`:
  after `initSigningKey`, and before `syncService.start()`. It cannot be a schema migration, because
  migrations run inside `initDatabase`, before the signing key loads.
- **It can be repeated.** It skips a pin when any `notes` row has the pin's id, a tombstone
  included. It commits one Case at a time, and a failure in one Case is logged and does not stop
  startup. Until a pin has its Note, its `body` is shown, so an interrupted run hides no text.
- **It signs only what is known to be this installation's.** If the pin's own row verifies under
  this installation's key, the Note is signed. Otherwise the Note is written without a signature. A
  pin from an imported archive, or from before rows were signed, can be someone else's work, and it
  reads as local. `signOwnUnsignedRows` handles these rows under its present rules when the Case is
  first shared.

### Another member's pins

This copy never writes or signs a Note for another member. Until that member's installation has
updated and written the Note, the pin shows its own signed `body`, read-only, in Notes as well as on
the pin. Notes lists that text from the pin's row, and stores nothing. A member whose access was
revoked sends no more rows, so their pins stay like this.

### Deleting and restoring

| Act                                                    | The pin                                                                | The Note                                 |
| ------------------------------------------------------ | ---------------------------------------------------------------------- | ---------------------------------------- |
| The Operator deletes the pin                           | Becomes a tombstone                                                    | Becomes a tombstone, at the same version |
| The Operator presses Undo, or restores the pin         | Restored, with its number                                              | Restored, with its text                  |
| The Operator deletes the Note in Notes                 | Stays, and reads `No note`. Its `body` is emptied at the same version. | Becomes a tombstone                      |
| The Operator types in that pin again                   | `body` is written                                                      | Restored, with the new text              |
| The pin's Capture is deleted from a Shared Case        | This copy's own becomes a tombstone, as today                          | Stays, with its link, as today           |
| The pin's Capture is deleted from a Case nobody shared | Removed, as today                                                      | Stays, and its link is cleared, as today |

Deleting a Note does not delete its pin. The pin is a mark on evidence, and removing it from a
screen that does not show the image would be hard to notice.

`deleteLocalRow` removes a row outright in a Case nobody shared. For a pin and its Note it must
leave a tombstone in every Case. Undo needs the pin's row (ruling of 2026-12-16, #2538). Without the
Note's tombstone, the startup step would write the Note again.

## Annotations on image Exhibits

### Tables

One schema migration serves the whole plan. It creates three tables, and changes no existing table.
#2552 adds it. #2540 needs none.

| Table                     | Columns, without the four sync columns                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `exhibit_annotations`     | `exhibit_id`, `schema_version`, `shapes_json`, `image_width`, `image_height`, `updated_at`, `updated_by` |
| `exhibit_annotation_pins` | `id`, `exhibit_id`, `number`, `body`, `created_at`, `updated_at`                                         |
| `table_row_cursors`       | `case_id`, `author_installation_id`, `table_name`, `version`. It is local and never syncs.               |

The first two follow `exhibit_tags`, the synced table that already names an Exhibit. The
`references` rule in `SPECS` checks `exhibit_id` against `exhibits`, so a row belongs to the Case
its Exhibit belongs to.

Every Capture also has an `exhibits` row, under the Capture's own id. Both the local write and the
receiver must therefore refuse a row here whose Exhibit has the kind `capture`. Otherwise one
screenshot could have annotations in two places.

The Note of a pin on an image Exhibit has no `capture_id` and no anchor. An image Exhibit's id must
never go in `notes.capture_id`: a receiver does not hold it as a Capture, and `applyRows` then rolls
back every row of that session.

The code that lists tables by name must cover the pair: `removeCaseDependents`,
`danglingReferences`, `maxLocalVersion`, and `ID_PROBE_TABLES`. `maxLocalVersion` matters most. If
it misses the pair, a version can be used twice.

### What happens if these rows travel as today

A sync session asks each member's copy for rows above one number, the _cursor_: the highest version
this copy holds from that author (`maxAuthorVersionInCase`). An older release refuses a row of a
table it does not know. These tests ran on 2026-12-17, between real replicas from
`tests/helpers/syncPeers.ts`. The receiver ran `8b5629809`, which does not know the new tables, and
stands in for an older release. The sender offered rows of `exhibit_annotation_pins` signed with its
own key. Two published releases were not tested against each other.

| Case                                                            | Result                                                                                                                                                        |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The refused row has the same version as a Note that is accepted | The Note lands. The next session asks above that version, and the refused row is never offered again.                                                         |
| A Note with a higher version follows the refused row            | The same loss. The cursor went from 0 to 3, past the refused row at version 2.                                                                                |
| The refused row is the newest                                   | Every session asks for it and refuses it again.                                                                                                               |
| An older member relays the author's rows to an updated member   | The updated member gets no error, and its cursor passes the row. When it later dials the author, it asks above version 2 and never gets the row at version 1. |
| Refused rows fill a whole page                                  | The cursor stops. Three sessions in a row asked above version 1, and one of the author's three Notes arrived.                                                 |

Each refusal also makes the older member's copy report `rejected-entry`, which the sync pill shows
as `Sync failed`. The first case is the ordinary one, because a pin and its Note share a version. So
sending these rows as today would lose nearly every pin on an image Exhibit for a member who updates
later, and updating would not bring them back.

### How these rows travel instead

The new tables never appear in a `rows` answer. A new request asks for one named table:

| Message              | Fields                                                             |
| -------------------- | ------------------------------------------------------------------ |
| `table-rows-request` | `table`, `installationId`, `sinceVersion`                          |
| `table-rows`         | `table`, `installationId`, `sinceVersion`, `known`, `rows`, `more` |

- **Each table has its own cursor.** It is the higher of two numbers: the highest version held in
  that table from that author, and the value in `table_row_cursors`. That value moves past a row
  only when the row's signature and Case verify and a rule of this release refuses it. Accepted rows
  of other tables never move it.
- **A listener that does not know the table says so.** It answers `known: false` with no rows, and
  the cursor for that table stays where it is. Later synced tables can use the same request.
- **These requests come last in a session**, after entries, files, and `rows` have landed. An older
  listener ends the session with `bye` and the reason `protocol-error` when it gets a message it
  does not know. A test on 2026-12-17 showed this: the older listener sent that answer, and the rows
  of the session had already landed without an error. The dialer reads that answer to its first
  `table-rows-request` as a sign that the member has an older release, and records the session as a
  success.
- **An older dialer never sends the request**, so it never receives a row it would refuse.
- **The acceptance rules do not change.** `verifyRemoteRows` and `applyRows` check these rows as
  they check the others, in a transaction of their own. A missing Exhibit then rolls back only these
  rows.

A member who updates asks for the new tables with a cursor of 0, and so receives every row any
updated member holds. Nothing has to be repaired, because an older release never saw the rows and no
older relay can move the new cursors.

Three other ways were considered:

- **Reset the cursors once after an update.** This brings back rows the member itself refused. It
  does not help when an older member relays later, and older copies would still show `Sync failed`.
- **State the supported tables in `hello`.** `HelloSchema` is strict, so an older release refuses a
  `hello` with a field it does not know, and the two copies could not sync at all.
- **Read the member's release from `toolVersion` in its chain.** The last entry can be older than
  the release that member now runs, and a relay serves members the sender never meets.

## What a member on an older release sees and sends

|                           | Result on the older release                                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| A pin on a Capture        | As today. `body` holds the current text, with a Mention as its label.                                                            |
| That pin's Note           | An ordinary Note titled `Untitled note`, in Notes and in the Capture's list of notes. A pin with no text adds one that is empty. |
| A pin on an image Exhibit | Nothing until that member updates.                                                                                               |
| That pin's Note           | An ordinary Note with no linked Capture.                                                                                         |
| A pin that member writes  | A pin row with no Note. Updated members see its `body`.                                                                          |

**Signatures keep verifying.** `rowDigest` covers the table name, the author, the version, the Case,
the tombstone, and the content columns. This design changes none of them for an existing table, so a
row signed by an older release verifies as before. The known-answer test for the signed envelope in
`tests/main/services/sharing/workingRows.test.ts` must pass unchanged.

**Limit: opening an upgraded database in an older release.** Startup does not refuse this. A pin
edited there changes its `body` and not its Note, so after the next update the Note's earlier text
is shown. The edit stays in `body`, which the updated release does not show while the pin has a
Note. The startup step logs how many of this installation's pins differ from their Notes. It does
not choose between the two texts, because copying `body` over the Note would drop its Mentions.

## Export

### One rule for a pin's note

A pin's note leaves the app only when both of these hold, in the legend and in `notes.md` alike:

1. **Pins are included.** Today that means annotations are burned in (`include.annotations`). From
   #2550 it means the `Pins and notes` switch is on.
2. **The selection allows it.** The pin's Capture or image Exhibit is in the selection, and the note
   has no Mention of a Capture of the Case outside it. An export of the whole Case always passes.

`notes.md` also needs the Notes choice (`include.notes`) to be on, as for every Note. An ordinary
Note keeps its present rule.

| Pins | Notes | Legend           | `notes.md`                                                      |
| ---- | ----- | ---------------- | --------------------------------------------------------------- |
| On   | On    | Prints pin notes | Holds pin notes and other Notes                                 |
| On   | Off   | Prints pin notes | Not written                                                     |
| Off  | On    | Not printed      | Holds other Notes only, and states that pin notes were left out |
| Off  | Off   | Not printed      | Not written                                                     |

Without this rule, the upgrade would change what an export discloses. An Operator who exports with
Notes on and annotations off sends no pin text today. Once pin text is in `notes`, the same choices
would send all of it.

Two present rules have to change to fit:

- `noteTravelsWithSelection` in `src/main/services/export.ts` leaves out every Note with no
  `capture_id`. For a pin's Note it must test the pin's Capture or Exhibit instead. Otherwise a note
  on an image Exhibit would be left out even when that image is selected.
- The legend in `src/main/services/reportHtml.ts` prints every pin's `body` with no test. A pin's
  text can now name a Capture outside the selection, so the legend must apply the same test. It
  keeps the pin's number and prints `(note left out: it mentions a Capture outside this selection)`.

A pin whose Capture was deleted cannot be shown, so its Note counts as an ordinary Note. Image
Exhibits are not printed in the report, so a note on one appears in `notes.md` only.

This design adds no file to an Evidence Package, and changes no digest or manifest entry.

### Case Archive

- **A new archive** carries the two new tables beside the rows it carries today.
  `CASE_ARCHIVE_SCHEMA_VERSION` goes from 17 to 18 in #2552. An older release then refuses the
  archive and asks for an update, where it would otherwise drop the image annotations without a
  word.
- **Between #2540 and #2552** the version stays at 17. An archive with pin Notes holds only tables
  that schema 17 already has.
- **A pin and its Note keep one id.** When an id is already taken on the importing installation, the
  import maps it to a new one. All tables share one map (`idMap` in
  `src/main/services/caseArchive.ts`), so both rows get the same new id.
- **An earlier archive still restores.** After the notes are imported, in the same transaction, the
  import writes a Note for each live pin that has no author and no Note. Such a Note is unsigned,
  like the Notes the startup step writes for imported pins. Another member's pin in the archive
  keeps its own text, under the rule in [Another member's pins](#another-members-pins).

## What each issue builds

| Issue | Part of this design                                                                                                   | Tests that must exist                                                                                                                                                                                                                                                                             |
| ----- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #2540 | The Note for each pin, the read rule, the startup step, deletion, the export rule, and the import of earlier archives | A pin and its Note reach another copy at one version. Running the startup step twice writes nothing the second time. A Note under another member's pin id is not shown as that pin's text. An export with pins off holds no pin text. A selection export leaves the same note out of both places. |
| #2552 | The migration, the two tables, the new request, and archive version 18                                                | The five cases above, first as they are today and then with the new request. An updated member receives every row after an older relay. An older listener's `protocol-error` is not reported as a failure. A row that names a Capture is refused. An archive at version 17 restores.              |
| #2538 | The tombstones in a Case nobody shared                                                                                | A deleted pin and its note come back with Undo.                                                                                                                                                                                                                                                   |
| #2550 | The `Pins and notes` switch                                                                                           | The table of four choices above.                                                                                                                                                                                                                                                                  |

`annotations.ts`, `workingRows.ts`, `session.ts`, `export.ts`, `reportHtml.ts`, `caseArchive.ts`,
and everything under `src/main/services/db/` are `blocking` in the
[evidence-affecting paths assessment](2026-07-31-evidence-affecting-paths-assessment.md). Each pull
request therefore needs a known-answer test or a written justification.

#2540 and #2552 also update [`CONTEXT.md`](../../CONTEXT.md), where Pin carries its own body text
and Annotation belongs to a Capture's screenshot.

## Rules that need approval

The maintainer has ruled on the storage option, and #2539 already records that the Note's text wins
and that a startup step writes the Notes. These three rules are new here. Approving this document
approves them.

1. **Image annotations travel by a new sync request.** It adds two messages to the protocol between
   members. The alternative is to send them as today and lose rows for members who update later.
2. **The choice about pins governs pin notes in `notes.md` too.** The alternative is to let the
   Notes choice govern them there, which would send pin text in exports that leave it out today.
3. **Deleting a pin's Note in Notes empties the pin and keeps it.** The alternative is to delete the
   pin as well.
