# Live-store encryption: answers to the four spike questions

**Date:** 2026-12-17

**Status:** A measurement, not a decision. It answers step 1 of "Suggested order" in the [live-store
encryption design](2026-10-11-live-store-encryption-design.md) for issue #2319, on one Linux host
and Electron 45.7.0. "The design" below means that spec, and "the ADR" means
[ADR-0049](../adr/0049-the-live-store-is-encrypted-at-rest.md).

**Audience:** the maintainer deciding whether the ADR changes before implementation starts, and
whoever implements the design.

## Answers

| Question                                                     | Answer                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Does a `<webview>` render MHTML served from a custom scheme? | No. Every custom-scheme variant became a download and rendered nothing. The same bytes served by a `file:` handler on the guest's session rendered fully, with no file on disk at the requested path.                                                    |
| Is `safeStorage` unavailable under `ELECTRON_RUN_AS_NODE`?   | Yes. `require('electron')` either fails or returns a path string with no `safeStorage`. Electron's internal binding loads, but calling it crashes the process. In the same session, the main process encrypted and decrypted through the Secret Service. |
| Does `db.backup()` into a keyed destination work?            | Not from a plaintext source: every form was refused or wrote plaintext. From a keyed source it works, through a keyed URI destination. `VACUUM INTO` and `PRAGMA rekey` both turned a plaintext database into a keyed one.                               |
| What write and read throughput does the sealed format reach? | On a 92.7 MB MHTML under Electron 45.7.0: 115.0 MB/s sealed write with flush, 464.0 MB/s read with authentication, and 89.2 MB/s for the design's per-file conversion step. The sealed file was 22,685 bytes larger than the plaintext.                  |

MB is 10^6 bytes throughout.

## Does ADR-0049 need an amendment

**Its decision and its claim do not.** No result here makes a sentence of the claim false or an
option it chose unworkable.

**One consequence bullet does.** The ADR's Consequences section says: "If the MHTML spike shows
Chromium will not render MHTML from a custom scheme, viewing needs a decrypted temporary file per
view. That changes the claim, and this record is amended before file encryption ships." The spike
meets the condition: Chromium does not render MHTML from a custom scheme. The conclusion does not
follow, because a `file:` handler on the MHTML viewer's partition rendered the archive from memory,
so viewing an MHTML Capture needs no temporary file. Read literally, the bullet now calls for an
amendment. The amendment can record that viewing uses a `file:` handler and that the claim does not
change. The alternative is to keep the custom-scheme plan and accept the temporary file, which
changes the claim. That choice is the maintainer's. The rest of this document does not assume
either.

The other three answers need no change to the ADR:

- The MCP server section assumes the credential store is not reachable under `ELECTRON_RUN_AS_NODE`,
  and Q2 confirms it.
- The ADR requires ciphertext pre-migration snapshots, and Q3 made keyed copies of a keyed database
  with `db.backup()` and with `VACUUM INTO`.
- The ADR states no throughput figure.

Three passages in the design are wrong on this evidence, and [What the design text gets
wrong](#what-the-design-text-gets-wrong) lists them.

## Method

Every experiment ran on a disposable GitHub Actions runner, in scripts under `/tmp/` outside the
repository. No experiment script, no product change, and no dependency is part of this branch.
`better-sqlite3-multiple-ciphers` was installed with `npm` into a temporary directory under `/tmp/`
only. `gnome-keyring` was installed on the runner with `apt-get` for the Q2 control.

**Host.** Ubuntu 24.04.5 LTS, kernel `7.0.0-1020-azure`, x86-64, 4 processors reported by `lscpu` as
`INTEL(R) XEON(R) PLATINUM 8573C`, with the `aes` flag, 16 GB of memory, and an ext4 file system on
`/dev/sda1`.

**Display.** `xvfb-run -a -s '-screen 0 1280x1024x24'` with the `xvfb` package
`2:21.1.12-1ubuntu1.9`, and no window manager. Electron ran with `--no-sandbox`.

**Versions.**

| Component                           | Version                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------- |
| Electron                            | 45.7.0, the version installed from this repository's lockfile             |
| Chromium in that Electron           | `156.0.8078.129`                                                          |
| Node in that Electron               | 24.23.0                                                                   |
| Node on the runner                  | 24.22.3, with OpenSSL 3.5.9                                               |
| `better-sqlite3-multiple-ciphers`   | 13.2.0; Node and Electron both loaded its N-API prebuilt `linux-x64.node` |
| SQLite in that driver               | 3.54.1, with SQLite3 Multiple Ciphers 2.7.1                               |
| `better-sqlite3` in this repository | 13.2.0 installed, against the `^13.2.0` range in `package.json`           |
| `gnome-keyring`                     | `46.1-2ubuntu0.2`                                                         |

## Q1: MHTML from a custom scheme in a `<webview>`

**What ran.** An Electron harness saved a page with Chromium's own serializer,
`webContents.savePage(path, 'MHTML')`, the call `backgroundRenderer.ts` uses for a recapture. The
page came from a loopback HTTP server and held a stylesheet that paints the page green, a red
200-pixel image, and an iframe whose document is blue. The harness then deleted the source page, so
only the archive could supply those parts.

Each variant opened a window holding one `<webview>` with the attributes `MhtmlViewer.tsx` sets:
`partition="mhtml-sandbox"`, `webpreferences="javascript=no,contextIsolation=yes,sandbox=yes"`. The
harness recorded the guest's title, frame count, and any `will-download` event on the partition's
session. It then took a screenshot of the guest and read three pixels: the image, the iframe, and
the page background. A render counts only when all three show their color.

The custom scheme, `bbcap`, was registered with `protocol.registerSchemesAsPrivileged` before
`ready` and served with `session.fromPartition('mhtml-sandbox').protocol.handle`.

| Variant                                                                                     | Title            | Frames | Image, iframe, background | Download event                 |
| ------------------------------------------------------------------------------------------- | ---------------- | ------ | ------------------------- | ------------------------------ |
| Control: the archive as a `file:///` URL, as the app loads it today                         | `SPIKE-MHTML-OK` | 2      | red, blue, green          | none                           |
| `bbcap:` with `standard`, `secure`, `supportFetchAPI`, `stream`; `multipart/related` buffer | empty            | 1      | no screenshot             | `multipart/related`            |
| The same, with the body streamed in 64 KiB chunks                                           | empty            | 1      | no screenshot             | `multipart/related`            |
| The same, served as `message/rfc822`                                                        | empty            | 1      | no screenshot             | `message/rfc822`               |
| The same, with `Content-Disposition: inline`                                                | empty            | 1      | no screenshot             | `multipart/related`            |
| `bbcap:` registered with no privileges, with and without `inline`                           | empty            | 1      | no screenshot             | `multipart/related`, both runs |
| `bbcap:` adding `bypassCSP` and `corsEnabled`, with and without `inline`                    | empty            | 1      | no screenshot             | `multipart/related`, both runs |
| `protocol.handle('file')` on the partition's session, URL naming a path that does not exist | `SPIKE-MHTML-OK` | 2      | red, blue, green          | none                           |

In every `bbcap:` row the guest never committed a document, and `capturePage()` did not resolve
within 5 seconds.

**The `file:` handler.** In the last row the URL was
`file:///nonexistent-sealed-store/case-1/capture-1.mhtml`, and the handler streamed the archive's
bytes from another path. The handler received exactly one request, for that URL: the stylesheet, the
image, and the iframe came from inside the archive and never reached it. A
`webRequest.onBeforeRequest` listener on the same session saw the same single URL. The handler is
per session: the harness's own window, on the default session, loaded its host page from disk while
the handler was in place.

**A large archive.** The same page with ten 1500-by-1500 images of random pixels saved as a
92,680,860-byte MHTML with 14 parts. The control and the `file:` handler both rendered it with the
three colors correct. One run each: 1,440 ms to `did-stop-loading` from a `file:///` URL and 1,638
ms through the handler. The streamed `bbcap:` variant raised a download for it as well.

**Fixtures.** The MHTML files under `tests/` are synthetic inputs for text extraction. The one
tried, `cnn-pope-synthetic.mhtml`, rendered a blank page with the file name as its title from a
plain `file:///` URL as well as through the handler. It therefore says nothing about either route,
and the answer above rests on the Chromium-saved archive.

## Q2: `safeStorage` under `ELECTRON_RUN_AS_NODE`

**What ran.** A script run with `ELECTRON_RUN_AS_NODE=1` and the Electron binary, the way
`src/mcp/index.ts` says the MCP server runs, tried three ways to reach `safeStorage`. A control ran
the same calls in an Electron main process.

| Route under `ELECTRON_RUN_AS_NODE=1`                                               | Result                                                                                                                                |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `require('electron')` with no `electron` package on the resolution path            | Throws `MODULE_NOT_FOUND`                                                                                                             |
| `require('electron')` resolved through this repository's `node_modules`            | Returns the string path of the Electron binary; `safeStorage` is `undefined`                                                          |
| `process._linkedBinding('electron_browser_safe_storage')`, loaded but never called | Loads, exposing `isEncryptionAvailable`, `encryptString`, and six other functions; the process then exits with status 133 (`SIGTRAP`) |
| The same binding, calling `isEncryptionAvailable()`                                | The process exits with status 139 (`SIGSEGV`) before printing                                                                         |
| The same binding, calling `encryptString('spike')`                                 | The process exits with status 139 (`SIGSEGV`) before printing                                                                         |

`package.json` lists `electron` as a development dependency, so a packaged app is not expected to
ship an `electron` package, and the first row is the case a packaged MCP server would meet.
`signingKey.ts` loads `safeStorage` through a guarded `require('electron')`, so under
`ELECTRON_RUN_AS_NODE` it would see no `safeStorage` at all.

**The control.** The runner had no Secret Service at first, and the main process reported
`isEncryptionAvailable()` as `false` with the `basic_text` and `gnome_libsecret` backends alike. To
show the contrast is about the process and not the host, both checks ran again inside one
`dbus-run-session` with an unlocked `gnome-keyring` login keyring:

- The main process, with `--password-store=gnome-libsecret`, reported `true`, backend
  `gnome_libsecret`, and round-tripped a string through `encryptString` and `decryptString`.
- In the same session, `ELECTRON_RUN_AS_NODE=1` gave the same results as the table: no `safeStorage`
  from `require('electron')`, and status 139 from the binding's `isEncryptionAvailable()`.

**A side observation.** Electron 45.7.0 printed deprecation warnings for
`safeStorage.isEncryptionAvailable` and `safeStorage.encryptString` in the main process, naming
`isAsyncEncryptionAvailable` and `encryptStringAsync` as replacements. The design's credential store
wrap names `safeStorage.encryptString`.

## Q3: `db.backup()` into a keyed destination

**What ran.** A script under both Node 24.22.3 and Electron 45.7.0 with `ELECTRON_RUN_AS_NODE=1`
built a plaintext source in WAL mode. The source held 5,000 rows carrying a marker string, plus an
FTS5 table, like the live store. The script tried each route below, then searched the result's raw
bytes, and its WAL when one remained, for the marker. It reopened each result three ways: keyed with
`PRAGMA cipher = 'sqlcipher'`, `PRAGMA legacy = 4` and a raw key
`PRAGMA key = "x'<64 hex digits>'"`, without a key, and keyed with a wrong key. A keyed database
built through those three `PRAGMA` statements alone was the control: it reopened with the key,
`integrity_check` returned `ok`, and it refused to open without a key or with the wrong key.

The driver's `backup()` opens its destination with `sqlite3_open_v2` and no key
(`src/objects/backup.cpp` in the package). The only way to key it is a URI filename such as
`file:<name>?cipher=sqlcipher&legacy=4&key=x%27<hex>%27`. That needs `SQLITE_USE_URI=1` in the
process environment, because the driver builds with `SQLITE_USE_URI=0` and reads that variable to
turn URI names on. Every run that used it set it when the process started.

| Route                                                                   | `SQLITE_USE_URI=1` | Result                                                                                                                   |
| ----------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Plaintext source, `db.backup('<plain path>')`                           | either             | Plaintext copy: `SQLite format 3` header, marker present, opens without a key                                            |
| Plaintext source, `db.backup('file:b.db?cipher=sqlcipher&…')`, relative | yes                | Refused: `backup is not supported with incompatible source and target databases`                                         |
| The same, with cipher `aes256cbc`                                       | yes                | Refused with the same message                                                                                            |
| The same with an absolute `file:/tmp/…` URI                             | yes                | Refused by the driver before SQLite runs: `Cannot save backup because the directory does not exist`                      |
| Plaintext source, `db.backup()` over a file created and keyed first     | either             | Refused: `SQLITE_NOTADB`                                                                                                 |
| Plaintext source, `ATTACH … KEY` then `sqlcipher_export('enc')`         | either             | Refused: `no such function: sqlcipher_export`                                                                            |
| Plaintext source, `VACUUM INTO 'file:e.db?cipher=sqlcipher&…'`          | yes                | Keyed copy with no marker; it opens with the key and passes `integrity_check`, and refuses a missing key and a wrong one |
| Keyed source, `db.backup('file:f.db?cipher=sqlcipher&…')`, relative     | yes                | Keyed copy, with the same checks passing                                                                                 |
| Keyed source, `db.backup('<plain path>')`                               | either             | Refused: `incompatible source and target databases`                                                                      |
| Keyed source, `VACUUM INTO '<plain absolute path>'`                     | either             | Keyed copy under the source's key: no marker, opens with the key, refuses no key                                         |
| Keyed source, `VACUUM INTO 'file:/tmp/…?cipher=sqlcipher&…'`, absolute  | yes                | Keyed copy                                                                                                               |
| Plaintext WAL database, `PRAGMA rekey = "x'…'"` on its open connection  | either             | `ok`; reopens with the key, `integrity_check` `ok`, no marker in the closed file                                         |

Without `SQLITE_USE_URI=1`, none of the rows that name a `file:` URI produced a keyed file. They
ended in `ENOENT` for the expected file name, in `SQLITE_CANTOPEN`, or in the incompatible-databases
refusal.

**Changing the key at size.** A second `PRAGMA rekey` ran on a plaintext WAL database holding 5,000
rows and an FTS5 table, with `wal_autocheckpoint = 0` so 613,912 bytes of frames were still in the
WAL. `PRAGMA rekey` returned `ok`. Straight after it, the WAL had grown to 1,219,552 bytes and still
held the marker in plaintext. After the connection closed, the database reopened with the key,
returned all 5,000 rows, and passed `integrity_check`, and the marker was in neither the database
nor any WAL left beside it.

**What this means for the snapshot code.** `createPreMigrationSnapshot` in `dbSnapshots.ts` calls
`db.backup(partial)` with an absolute path. On a keyed database that call shape is refused (the
"keyed source, plain path" row), so the existing code would throw `PreMigrationSnapshotError`, which
its doc comment says the caller treats as fatal. It would not write a plaintext snapshot.

## Q4: sealed format throughput

**What ran.** A script implemented the format proposed under "Files under the storage root" in the
design: the header `BBENC`, a version byte, a 32-byte random salt, and a 7-byte nonce prefix,
followed by 64 KiB plaintext segments. Each segment is sealed with AES-256-GCM under
`hkdfSync('sha256', fileKey, salt, 'birdbrain/files/v1/segment', 32)`, with the nonce made of the
prefix, a 4-byte big-endian counter, and a final-segment flag. The writer reads one segment ahead to
know which is last, hashes the plaintext with SHA-256 as it seals, and flushes the file with `fsync`
before closing. The reader authenticates every segment and hashes the plaintext. No additional
authenticated data was used, because the design does not specify any.

**Input.** The 92,680,860-byte Chromium-saved MHTML from Q1, SHA-256
`4173c057325bc94d363ff0d9c8c88a9c3b0ead25516d93365561d3051ef455eb`.

**Correctness first.** Under Node and under Electron the sealed file decrypted to the source's
SHA-256, and the hash taken while sealing matched it. The reader refused all three damaged copies
with a GCM authentication failure: one flipped byte, a file cut inside its final segment, and a file
cut at a segment boundary, which leaves a non-final segment last.

**Size.** 1,415 segments. The sealed file was 92,703,545 bytes, 22,685 bytes more than the
plaintext: the 45-byte header and a 16-byte tag per segment.

**Throughput.** Seven runs per row, one after another on the same source file, with no cache dropped
between them. Each cell is the median, followed by the range of the seven runs.

| Operation                                                             | Electron 45.7.0 (`ELECTRON_RUN_AS_NODE`) | Node 24.22.3                 |
| --------------------------------------------------------------------- | ---------------------------------------- | ---------------------------- |
| Seal and write, hashing, with `fsync`                                 | 115.0 MB/s (113.3 to 132.1)              | 133.2 MB/s (132.1 to 149.7)  |
| Read and authenticate, hashing                                        | 464.0 MB/s (439.6 to 476.2)              | 620.3 MB/s (606.1 to 653.3)  |
| Conversion step 3: seal with `fsync`, decrypt again, compare the hash | 89.2 MB/s (87.7 to 102.2)                | 105.4 MB/s (103.9 to 114.8)  |
| Seal in memory with hashing and no file access                        | 713.2 MB/s (682.9 to 753.5)              | 943.4 MB/s (879.0 to 1014.5) |
| Baseline: plaintext copy, hashing, with `fsync`                       | 138.5 MB/s (136.5 to 140.2)              | 138.5 MB/s (137.3 to 140.0)  |
| Baseline: plaintext read, hashing                                     | 800.3 MB/s (771.9 to 814.1)              | 756.3 MB/s (686.2 to 810.5)  |

An earlier invocation of the same script gave 128.8 MB/s sealed write, 446.8 MB/s read, and 164.9
MB/s plaintext copy under Electron. Treat differences of that size between rows as noise on this
runner.

**For the migration prompt.** The figure the estimate needs is the conversion step: 89.2 MB/s under
Electron on this runner, or about 5.4 GB a minute. Under Electron, sealing in memory ran at 713.2
MB/s, the sealed write with `fsync` at 115.0 MB/s, and the plaintext copy with the same `fsync` at
138.5 MB/s.

## What the design text gets wrong

These are corrections to the design, not proposals. Deciding what replaces them is implementation
work after the spike.

- **"SQLite3 Multiple Ciphers cannot `rekey` a plaintext database in WAL mode, which is why this
  step copies the database instead of changing its key"** (conversion step 2). With SQLite3 Multiple
  Ciphers 2.7.1, `PRAGMA rekey` turned a plaintext WAL database into a keyed one that reopened
  intact. Plaintext frames stayed in the WAL until the connection closed.
- **"`db.backup()` into a keyed `birdbrain.db.encrypt.partial`"** (conversion step 2). From a
  plaintext source this route was refused in every form tried. `VACUUM INTO` a keyed URI produced
  the keyed copy.
- **"A privileged custom scheme, registered with `protocol.handle`, serves decrypted bytes"**
  (Viewing captures). Chromium did not render MHTML from one. The ADR question above covers this.

## Not tested

- Windows and macOS. Q2 ran on Linux only, and so did every other question.
- The `legacy-html-sandbox` and `pdf-export` partitions, and `printToPDF`, through a `file:`
  handler. Only `mhtml-sandbox` ran.
- The app's own attach policy and navigation guards with a `file:` handler in place. Only the
  session's `webRequest` hook was observed.
- MHTML saved from pages on the web, or by the extension's capture path. Electron saved the archive
  from a loopback page.
- The stock `sqlcipher` command-line tool opening any of the keyed files. It was not installed.
- Throughput with a cold page cache, on many small files, or of the database conversion. The
  per-file open, rename, and directory work of the conversion was not timed.
