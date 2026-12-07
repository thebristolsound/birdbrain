# Tool report fixtures

Each file here is a report that Maigret or Sherlock wrote. The bytes are the tool's own, so
do not edit them or reformat them. `.gitattributes` keeps their line endings.

No value in these files refers to a real person, account, or site. The handle is
`fixture_handle_01`, and every address is under the reserved `.example` domain.

| File | Tool | Report flags | Lines |
| --- | --- | --- | --- |
| `maigret-0.6.7-ndjson.json` | Maigret 0.6.7 | `-J ndjson` | 3 claimed sites |
| `maigret-0.6.7-simple.json` | Maigret 0.6.7 | `-J simple` | 1 object with 3 claimed sites |
| `maigret-0.6.7.csv` | Maigret 0.6.7 | `--csv` | A header and 5 rows |
| `sherlock-0.16.2.csv` | Sherlock 0.16.2 | `--csv` | A header and 3 claimed rows |
| `sherlock-0.16.2-print-all.csv` | Sherlock 0.16.2 | `--csv --print-all` | A header and 5 rows |

The tests in the folder above read these files through the package's entry point.
`fixtures.test.ts` pins the SHA-256 of each file and the records the package reads from it, or
the refusal. The
[OSINT tool adapter design](../../../../../docs/specs/2026-11-28-osint-tool-adapter-design.md)
says which adapter must read each file and which files it must refuse.

## How the files were made

On 2026-11-28 both tools were installed from PyPI and run inside a Linux network namespace
whose only interface was loopback (`unshare -rnm`). Inside it:

- A hosts file mapped five names under `.example` to `127.0.0.1`.
- A local HTTPS server answered 200 for the handle's profile path on `forum.example`,
  `photos.example`, and `code.example`. It answered 404 on `notes.example` and
  `video.example`.
- Each tool read a site list of those five sites in place of its own: `--json <file>` with
  `--ignore-exclusions` for Sherlock, and `--db <file>` with `--no-autoupdate` for Maigret.
- Maigret also ran with `-a`, `--no-recursion`, and `--no-extracting`.

Neither tool could reach a real site. Sherlock's check for a newer release failed inside the
namespace and the run continued.

To make a fixture for a newer version of a tool, repeat those steps and add the new file
beside the old one. Keep the old file while any stored reading names the adapter version
that read it.
