# Live-store encryption UI brief

Date: 2026-11-30
Audience: the designer working in the "Birdbrain UI" design project. Engineering contact: the
maintainer.
Status: draft for the designer. The direction is approved and nothing is built. The design lists six
choices the maintainer has not ruled on, the setup window among them, and four spike questions come
first ([#2319](https://github.com/thebristolsound/birdbrain/issues/2319)). Each part below says
which is which.
Source: the [live-store encryption design](2026-10-11-live-store-encryption-design.md) and
[ADR-0049](../adr/0049-the-live-store-is-encrypted-at-rest.md). Code was read at `4fb2a2ef1`.

## The problem

Birdbrain keeps every Case in plain files: one database and a folder of Captures. A copy of that
data folder, taken from a cloud drive, a network share or an unlocked disk, can be read by anyone.
Birdbrain will encrypt both. The operating system's credential store holds the key and opens the
app without a prompt. A recovery code the Operator keeps always opens it too. On Linux with no
credential store, a passphrase typed at every launch takes the credential store's place.

The screens carry two risks: an Operator who loses both the credential store and the code loses the
live store, and one who thinks encryption covers more than it does takes a risk they did not choose.

## What exists today

- The app opens its database before any window. Nothing asks the Operator anything on the way in,
  except when Birdbrain creates its signing key, on a first run or with a wiped data folder, and the
  credential store cannot protect it. A native box titled "Signing key cannot be protected at rest"
  then offers **Continue unprotected** or **Quit Birdbrain** (`signingKey.ts`).
- Settings, Diagnostics has a "Key protection at rest" section with one value, the signing key's:
  "Protected" or "Unprotected" (`DiagnosticsPanel.tsx`).
- **Restore from File** accepts a plain database file (`DbUtilities.tsx`).
- A member row in a Shared Case can carry one strip below it, today for a member on a newer
  Birdbrain: "Sync with ‹name› is paused." and a **Check for updates** button
  (`NewerVersionStrip.tsx`).
- The relay text in sharing settings says "Case files on this disk are not encrypted by Birdbrain."
  (`memberModel.ts`). It becomes false and needs new words.

## Ruled

1. New installations start encrypted. They have no off switch.
2. Birdbrain shows a recovery code once. The Operator types it back before encryption starts.
   Birdbrain never stores it.
3. On Linux with no credential store, Birdbrain asks for a passphrase at every launch. The recovery
   code still applies. Leaving the data unencrypted is not offered.
4. An existing installation gets a prompt at launch. The Operator can defer it a fixed number of
   times, which the implementation plan sets. After the last, encryption runs at that launch.
5. The conversion can be interrupted and resumed. Turning encryption on is one-way in the app.
6. The setup screen says that losing both the credential store and the recovery code loses the live
   store, and that exports remain the backup Birdbrain recommends.
7. Evidence Packages, Case Archives and every other export leave decrypted.
8. Sync refuses a member whose installation does not report encryption. The Members screen says
   which member is blocked. The report is self-declared, so no text may say that a member's copy is
   encrypted.
9. The restore dialog accepts both a plain and an encrypted database file.
10. A sealed file that fails its check is an integrity failure and is never skipped silently. The
    one exception is a resumed conversion, which reads such a file as plaintext.

Approved in the design, and not in the ADR:

11. Diagnostics gains a "Case data encryption" row: on or off, what opened the key (credential
    store, passphrase, or recovery code), and the conversion's state.
12. When the credential store cannot give the key, as after an operating system reinstall, the app
    asks for the recovery code.
13. A database backup can be restored only with the key or the recovery code.
14. The recovery code is shown as groups of characters.

## Proposed, not ruled

Draw these as proposals. A ruling can move them. Where setup happens, where the recovery file lives
and when files convert are three of the design's six choices. The other three describe no
screen. The remaining rows are design text marked proposed.

| Choice | Proposal |
| --- | --- |
| Where setup happens | A small window before the database opens, for new and existing installations and for the Linux passphrase |
| Closing that window | Birdbrain does not start. The next launch shows a new code |
| Where the recovery file lives | The data folder, the storage folder, and beside each database backup. The code needs one of these files to work |
| Finding it again | Birdbrain uses a copy it finds, and otherwise asks the Operator to pick the file |
| Storage folder unavailable | Birdbrain uses the default folder and says that copy does not survive a reinstall |
| The existing-installation prompt | Recommends exporting each Case first. An Operator can defer, export, and accept later |
| When files convert | All of it, in the setup window, before the app opens. A quit resumes there at the next launch |
| A damaged sealed file found on resume | Reported to the Operator and left as it is |

The time the prompt promises comes from a measurement nobody has run. Draw it with a placeholder.

## Surfaces and states

**Setup window, new installation**

1. What encryption covers and does not cover, in as few words as the claim allows.
2. The recovery code, with whatever lets the Operator keep it.
3. Typing it back: empty, partly typed, wrong, right.
4. Linux with no credential store: choosing a passphrase, confirming it, mismatch.
5. The Operator closes the window before confirming.
6. The storage folder was unavailable, so the default was used.

**Setup window, existing installation**

7. The prompt with deferrals left, the last deferral, and none left.
8. Recommending an export first.
9. Converting the database, then files, with progress and a time estimate.
10. Interrupted and resumed at the next launch.
11. A file that failed its check: what is said, and whether the conversion goes on.
    [Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
    it goes on and lists the file at the end.
12. The conversion could not finish. The design names no disk-space or write failure.
    [Confirmed by the maintainer](https://github.com/thebristolsound/birdbrain/pull/2325#issuecomment-7319760995):
    the reason shows, the app does not open on a partly converted store, and trying again resumes.
13. Finished, and starting.

**Launch**

14. Linux passphrase: at rest, wrong, checking (the key derivation is deliberately slow), and the
    way to use the recovery code instead.
15. The credential store is unreadable: enter the recovery code, wrong code, and picking the
    recovery file.
16. The key was found and does not open this database.
17. Neither the credential store nor the code is available. Say what is left.

**In the app**

18. Diagnostics row: on through each of the three ways, off with the prompt deferred, converting.
19. Member row in a Shared Case: blocked because their installation reports no encryption, and
    blocked because this one does not. Show the sync pill that goes with each. The design leaves the
    second case's wording open.
20. Restore: a plain file, an encrypted file this installation's key opens, and an encrypted file
    that needs the recovery code.
21. Create Backup's result, naming the recovery file saved beside it.

Draw each in dark and light. The design describes no way to show the code again, replace it, change
a passphrase, or turn encryption off. Draw none of them.

## Questions for the designer

1. What does an Operator do with the code: copy, print, save to a file? Each puts it somewhere, and
   no ruling names any of them. Say what each one costs.
2. How does typing back prove the Operator kept the code, and not that they copied it a second ago?
3. How is the code told apart from the Linux passphrase, which the same Operator may also have?
4. On Linux with no credential store an Operator could meet the signing key box and the passphrase
   setup together on a first launch. What order, and what words keep the two apart?
5. A long conversion keeps the app closed. What does an Operator with a deadline see before
   accepting?
6. The [database recovery brief](2026-11-30-database-recovery-ui-brief.md) draws another small
   window before the database opens. Do the two share one window design? When the database cannot be
   read, how does the Operator learn whether it is damaged or the key is missing?
7. The proposal reads settings before this window opens, so it could follow the saved theme. The
   recovery window could too, since settings come after the database today only by call order.
   Should both follow the saved theme, or the operating system's setting?
8. How does the Members strip name a blocked member without reading as an accusation?

## Out of scope

Encrypting Case Archives, the file formats, the standalone `decrypt` command, Persona profiles, the
read-only MCP server's own message that the store is encrypted, and the docs pages.

## Deliverable

Frames for every state, and exact wording for the setup window, the prompt, the passphrase prompt
and the Members strip. Draw the setup window first, since the open rulings depend on seeing it.
