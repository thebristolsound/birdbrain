# A Case Archive can be encrypted with a passphrase, in the age format

**Status:** Accepted

**Date:** 2026-12-29

Ruled by the maintainer on 2026-12-29 in
[#418](https://github.com/thebristolsound/birdbrain/issues/418). The ruling fixes the format, the
package and the warning about a lost passphrase. The rest is this record's reading of the issue and
of how the code works.

## Context

A Case Archive is a `.birdbrain` file: a zip that holds the whole Case, readable by anyone who gets
the file. An Operator who sends one, or keeps one on a shared disk, has had to encrypt it with some
other tool. #418 asked for encryption with a passphrase, and set three limits. The key that signs a
Case is never used to encrypt one. The encrypted file must decrypt to an ordinary `.birdbrain`
without Birdbrain. What encryption proves, and what it does not, must be stated as
[ADR-0004](0004-adopt-osint-assurance-baseline.md) asks.

## Decision

**A Case Archive can be encrypted with a passphrase in the [age format](https://age-encryption.org/v1),
through the `age-encryption` package at an exact version.**

1. **The whole archive goes inside, unchanged.** Birdbrain builds the archive it would have written,
   encrypts those bytes in memory and writes only the result. The archive's schema version, its
   `packageHash` and the signed `archive-export` entry are the ones an unencrypted export makes.
2. **One file uses the package**, `src/main/services/archiveEncryption.ts`. It reads nothing from
   `signingKey.ts`.
3. **The passphrase is used exactly as typed**, spaces included, and is kept nowhere: not in a log,
   an error, a setting, the database or a Manifest Entry. An empty one is refused in the main
   process. Birdbrain does not judge a weak one.
4. **The file is named `.birdbrain.age`**, so that someone who knows the age tool knows what opens
   it: `age -d -o case.birdbrain case.birdbrain.age`.
5. **The work factor is the package's default, 18**, which is also what the age tool wrote when it
   made the test file.
6. **A lost passphrase cannot be recovered**, and the export dialog must say so.

It landed in three steps, so that no release makes a file it cannot open: the encryption and an
optional passphrase in the main process, then import, then the export dialog and the public pages.

## How the dialog asks for the passphrase

- **The Case Archive choice of the export dialog has a switch**, off at first. The passphrase is
  typed twice, and nothing is exported until the two are the same.
- **A weak passphrase is advised against, not refused.** The dialog asks for four or more random
  words. Only an empty one stops the export.
- **The dialog keeps the passphrase in memory** for another try, until the switch goes off or the
  dialog closes. The request that carries it is dropped within about a second of the export's end or
  of the dialog closing, whichever is later.
- **A failed export that was to be encrypted is remembered as one**, without its passphrase, until
  the failure is dismissed, another export starts or the app closes. If its dialog has closed, the
  next one opens with the switch on and the fields empty, so that trying again asks for the
  passphrase and does not write a readable file.
- **The Members tab exports without a passphrase.** Where sharing is not available on the computer,
  that tab has a button that exports a Case Archive with no dialog, so it has nowhere to ask for one.

## How an encrypted archive is imported

- **It is known by its first line**, `age-encryption.org/v1`, and never by its name. Until someone
  enters the passphrase, Birdbrain says only that the file is encrypted. The text form that
  `age -a` writes starts with another line, and Birdbrain does not recognise it.
- **The passphrase opens the ordinary report.** The archive inside goes through the same checks as
  an unencrypted one, with the same choice to import an archive that fails them.
- **A file that does not decrypt has no such choice.** Birdbrain has no report to judge and no Case
  to import. The dialog says what went wrong. It takes another passphrase only where one could help.
- **The import decrypts the file again.** It reads the file once and decrypts it once, then checks
  and imports those bytes. The decrypted archive is never written to the disk. The import dialog
  keeps the passphrase in memory from the check to the import, and drops it when it closes.

## What encryption shows, and what it does not

- The contents are hidden from someone who has the file and not the passphrase. The file's size and
  name are not hidden, nor is the fact that it is an age file locked by a passphrase. A passphrase
  that can be guessed protects nothing, because anyone with the file can try guesses at their own
  speed.
- A changed or shortened file fails to decrypt, rather than opening to other bytes. Birdbrain's own
  decryption then returns nothing. The age tool prints an error and exits with a failure, but it can
  leave the part before the damage at the output path. The recipient must delete that file.
- It does not show who made the file or when. Anyone who has the passphrase can make another file
  with it.
- It does not show that the evidence inside is true or complete. The checks on the archive inside
  are the same as before, and they still need to run after it is decrypted.
- The Case on the exporting computer is not encrypted by this.
  [ADR-0049](0049-the-live-store-is-encrypted-at-rest.md) covers that.

## Options that lost

- **A format of Birdbrain's own, built on Node's cryptography.** It adds no dependency, but only
  Birdbrain could open the file.
- **An encrypted zip.** Common tools open one, but the older of its two schemes is broken, and many
  tools still write it.
- **Encryption to a recipient's key.** #418 defers it. The age format has it, so a later change can
  add it without a new format.

The ruling gives no reasons. These are this record's own.

## Consequences

- Birdbrain ships six more packages: `age-encryption` and the five it depends on, all under
  `@noble/` and `@scure/`. They are bundled into the main process, because the package is ES
  modules only and the main bundle is CommonJS.
- The package derives the key in JavaScript, in one call that blocks the main process and takes
  about 256 MB. The app does not respond during it. For a Case with nothing in it, the pause was 0.7
  to 0.9 seconds in the built app on a 4-core Linux machine. A large archive takes longer.
- The export awaits the encryption, but `age-encryption` 0.4.0 runs all of it without returning to
  the event loop, so no other request is served meanwhile. The export still checks afterwards that
  the Case exists, and writes nothing if it does not. That guards against a later version, or a move
  off the main process, that lets a delete in. Such a change would also let other work on the Case
  in, and the `archive-export` entry could then follow an entry that the archive does not hold.
- The signed `archive-export` entry does not say that the file was encrypted. Recording that needs a
  change to the manifest schema.
- Some changes to the header, such as to its salt, work factor or wrapped key, cannot be told from a
  wrong passphrase. Birdbrain therefore names both causes when the header does not open: the
  passphrase is wrong, or the file is damaged. A file cut off within the 16 bytes after the header
  is reported that way too. Any other change after the header is reported as damage.
- No passphrase opens a file whose header names a recipient's key, or a work factor above the
  package's limit of 20. Birdbrain says that the file is damaged, or is locked in a way that
  Birdbrain does not support. It also refuses an archive that was encrypted twice, and says so.
- Decrypting needs free memory for the key and for the whole archive. When there is too little,
  Birdbrain says so, and blames neither the passphrase nor the file.
