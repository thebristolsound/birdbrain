# Database recovery UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: draft for the designer. Both behaviors are ruled yes; open choices are marked below.
Source: [#1739](https://github.com/thebristolsound/birdbrain/issues/1739),
[#1740](https://github.com/thebristolsound/birdbrain/issues/1740), and the rulings and slices 4 and
5 of the [restore plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-10-02-database-restore-path.md). Code was read at `4fb2a2ef1`.

## The problem

Two moments can cost an Operator every Case:

- **Launch with a damaged database.** An empty database file is treated as a first launch. The
  Operator sees an app with no Cases and no message. A file that is not a database ends in a general
  "Birdbrain could not start" box that does not name the database.
- **Restore of the wrong backup.** A restore replaces the database and keeps no copy of what was
  there.

## What exists today

- Startup failures show a native error box with one **OK** button, then the app exits. No window is
  open, and settings, the theme among them, are read after the database opens
  (`src/main/index.ts`).
- Settings has **Backup Database**, **Restore Database** ("Restore from File") and
  **Pre-Migration Snapshots**, a list of up to three automatic copies taken before upgrades
  (`DbUtilities.tsx`). Each snapshot row shows its schema versions, age, size, and file name.
- Both restores ask first. The snapshot confirmation is 134 words, and it says Birdbrain keeps no
  copy of the current database. The
  [copy cut plan](https://github.com/thebristolsound/birdbrain/blob/3732deda582651e2e6f6a7b4ddeb757d9ce83d86/docs/plans/2026-11-16-ui-copy-cut.md) lists it as the longest string in the app.
- A file restore refused for the file itself names the reason and ends "Nothing was changed." A
  restore refused because another program has the database open ends "then try the restore again"
  (`ipcHandlers.ts`).

## Part 1: startup recovery

Fixed:

1. A missing database file is a first launch and starts as it does today.
   **Amended 2026-12-28 for [#429](https://github.com/thebristolsound/birdbrain/issues/429):** this
   holds only while `db-snapshots` holds no snapshot. By the maintainer's ruling of 2026-12-25, a
   missing file with at least one snapshot opens the recovery window, and Birdbrain creates no
   database until the Operator chooses. By the ruling of 2026-12-27, the screen shown after an
   earlier restore failed also offers the snapshots and the empty start when the file is missing and
   at least one snapshot exists. With no snapshot, that screen stays as it was. A snapshot folder
   that cannot be read stops the start with an error, and no database is created.
2. A file that is present and fails the check is never upgraded, replaced, or treated as new without
   the Operator's action.
   **Amended 2026-12-28 for [#2391](https://github.com/thebristolsound/birdbrain/issues/2391):** by
   the maintainer's ruling of 2026-12-27, a file that opens as a database and holds no table is a
   first launch that did not finish, and Birdbrain builds it without asking. This holds only at
   schema version 0, only when the file is exactly one page long, and only while `db-snapshots`
   holds no snapshot and no Case folder is on disk. A file with no table at version 1 or later stays
   refused. So do a longer file, whose other pages can hold records, a file of zero bytes, and any
   file for which Birdbrain cannot tell. A database log that holds bytes is first copied to the
   saved-copies folder, `db-snapshots`, and the file stays refused if the log cannot be copied or
   changes while it is copied.
3. The dialog lists the snapshots and restores the one chosen.
4. Before that restore, Birdbrain copies the damaged file, byte for byte, into the snapshot folder.
   That copy is kept and is never offered for restore.
5. With no snapshot to list, the dialog says so and the app exits, leaving the file as it was.
6. The check reads the file's header and table list. It does not prove that a file which passes is
   undamaged, so no text may say so.
7. Capture files on disk are not touched by this check or by the restore. A restored snapshot can be
   older than some of them, and those are then not listed in the app.

States to draw: database unreadable with several snapshots; with one; with none; snapshot chosen and
awaiting confirmation; restoring; restored and starting; the chosen snapshot refused, with the rest
still offered; the damaged file could not be copied, so nothing was replaced; restore failed.

Open choices. Only the second has a recommendation on record:

- **A file picker as well as the snapshot list.** The plan leaves it open. Draw the dialog with and
  without it.
- **Opening the snapshot folder.** The triage on #1739 recommended offering this and then quitting.
  Ruling 3 of the plan offers the list and does not mention the folder. Say whether it earns a place
  beside the list.
- **Starting with an empty database on purpose.** Nobody has ruled on it. Draw no such button. Say
  whether the no-snapshot state is a dead end without one.
  **Amended 2026-12-28 for [#429](https://github.com/thebristolsound/birdbrain/issues/429):** the
  maintainer ruled on 2026-12-25 and 2026-12-27 that the window offers it while the database file is
  missing and a snapshot exists, on the missing-file screen and on the screen shown after an earlier
  restore failed. It asks for confirmation first. It is never offered while a file is present.

Constraint: a native message box can hold text and buttons and cannot hold a list, so the list needs
a small window of its own. Assume no access to any Case data, name, or count. The saved theme is
read after the database today, but only by call order: settings do not read the database, and the
encryption design moves them ahead of its own window. Following the operating system's light or dark
setting is a proposal, not a constraint.

## Part 2: a copy before each restore

Fixed: every restore first saves a copy of the current database (ruling 2). The restore confirmations
and the published guides stop saying that no copy is kept.

[Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
a restore whose copy cannot be saved does not go ahead. The plan says so for the startup restore and
is silent for the two in Settings.

One choice is open: how the copies share the three snapshot slots. The triage on #1740 recommends
keeping one, the most recent, in a slot of its own, so it never pushes out an upgrade snapshot.

Surfaces to draw:

- **Restore from File confirmation**, before the file picker opens.
- **Restore snapshot confirmation**, short enough to be read. It must still say that records made
  since the snapshot leave the app, that capture files stay on disk, and that the current database
  is copied first.
- **The snapshot list**, now holding two kinds of copy: before an upgrade, and before a restore. The
  card's "Pre-Migration Snapshots" title no longer fits both.
- **Results**: restored, naming the copy that was saved; refused because the copy could not be
  saved; refused because another program has the database open; restore failed with the database
  intact; restore failed with the database unreadable.
- **Empty list**: no copies of either kind.

## Questions for the designer

1. How does a row say which kind of copy it is and when it was taken, for an Operator who does not
   know what a schema version is?
2. How does the Operator undo a restore they just made? It is the reason for the copy.
3. Can the startup list and the Settings list share one row design?
4. What does the Operator read first at startup: that the database cannot be read, or that nothing
   has been changed?

## Out of scope

Encryption of the database, which has its own brief, automatic rollback, repair of a damaged file,
and Case Archive import.

## Deliverable

Frames for each state in dark and light, and exact wording for every dialog. The maintainer rules on
the open choices with the frames in hand.
