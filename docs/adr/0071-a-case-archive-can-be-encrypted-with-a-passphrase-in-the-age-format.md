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

It lands in three steps, so that no release makes a file it cannot open: the encryption and an
optional passphrase in the main process, then import, then the export dialog and the public pages.
Only the first step is built. No screen sends a passphrase, and Birdbrain cannot yet import an
encrypted archive.

## What encryption shows, and what it does not

- The contents are hidden from someone who has the file and not the passphrase. The file's size and
  name are not hidden, nor is the fact that it is an age file locked by a passphrase. A passphrase
  that can be guessed protects nothing, because anyone with the file can try guesses at their own
  speed.
- A changed or shortened file fails to decrypt, rather than opening to other bytes.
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
- Encryption waits partway through an export, which an unencrypted export never does. A Case
  deleted in that gap ends the export with nothing written. Other work on the Case can land in it
  too, so the `archive-export` entry can follow an entry that the archive does not hold.
- The signed `archive-export` entry does not say that the file was encrypted. Recording that needs a
  change to the manifest schema.
- A wrong passphrase and a changed header look the same, so Birdbrain cannot tell the reader which
  it was. A change after the header is reported as damage.
