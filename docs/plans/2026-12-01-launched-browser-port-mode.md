# Launched browser port mode

**Status:** active

Google refuses sign-in in a browser Birdbrain launched, because the debugging pipe turns on the
browser's automation flag. This plan builds Port mode, the fallback the transport ruling allows.
The rulings are in the 2026-12-01 amendment of
[ADR-0034](../adr/0034-the-app-acquires-and-the-extension-is-a-companion.md), and the term is
defined in [`CONTEXT.md`](../../CONTEXT.md).

## Done when

- In a Capture Session in Port mode on Windows, Google accepts a passkey sign-in in Chrome, Edge
  and Brave, and pages read `navigator.webdriver` as `false`.
- A Capture Session on the pipe behaves as it does today, and its Captures state `pipe`.
- Every `launched` Capture written by the Port mode build carries `browserConnection` in its
  signed Manifest Entry, and a verifier from the release before it reads that entry.

## Pull request 1: the verifier learns the field

Nothing writes the field in this pull request. It ships in a release before pull request 2 merges.

- `src/shared/constants.ts`: `MANIFEST_SCHEMA_VERSION` goes from 7 to 8.
- `src/shared/schemas.ts`: the `capture` entry gains `browserConnection`, either `pipe` or `port`.
- `src/shared/manifestEntryRules.ts`: a `capture` rule raises the minimum reader to 8 for an entry
  that carries the field.
- Known-answer tests: an entry with each value verifies, an unknown value fails, and a schema-7
  reader refuses the entry with the "requires schemaVersion 8" message.

## Pull request 2: Port mode

Opened with pull request 1, and kept a draft until a release containing pull request 1 is
published.

- **Launch switches:** `launchArgs.ts` takes the connection and passes
  `--remote-debugging-port=<port>` in place of `--remote-debugging-pipe` in Port mode. The tests
  that pin the switch lists cover both lists.
- **Protocol client:** `cdpClient.ts` separates the pipe's message framing from the message
  routing, and gains a WebSocket connection on Electron's built-in `WebSocket`. Both connections
  share the allowed command list and the refused parameters. `SystemInfo.getProcessInfo` joins
  the allowed list.
- **Launcher:** in Port mode, `launcher.ts` picks a free loopback port, starts the browser
  without pipe descriptors, waits for `/json/version`, and connects. It then checks that
  `SystemInfo.getProcessInfo` reports the process Birdbrain started as the browser process. On
  any failure it closes the browser and fails with a coded error.
- **Record and entry:** `captures.ts` writes the connection statement into the Transaction
  Record's `warcinfo` for the connection actually used. The entry carries `browserConnection`
  for both connections, and a copy of a Capture keeps its source's value.
- **Capture Session:** the first launch sets the connection for the whole session. A launch
  that joins a running session uses the session's connection.
- **Launch dialog:** the control drawn as state 17, "Use a loopback port for this Capture
  Session", with the hint "Use when a site refuses to sign you in over the default connection."
  and the warning "Other programs on this computer, under any user account, could take over this
  browser and read its cookies, including any account you sign in to." When the launch joins a
  running session, the control shows the session's mode and cannot be changed.
- **Capture Session panel:** the header badge "Port mode" for the whole session.
- **Documents:** `SECURITY.md` line 47, `website/content/docs/features.mdx` line 358, and the
  stage-2 spec's status lines for decision D1, open question Q2 and the manifest field.
- **Tests:** known-answer tests for the entry field and the `warcinfo` statement, launcher tests
  for a port another process holds and a listener that is not the started browser, and before
  and after screenshots in the pull request.

## Out of scope

- When a throwaway profile is deleted, tracked as #2349.
- Which extensions load in the launched browser.
- The count of bot-challenge refusals, which the 2026-12-01 ruling dropped.
- macOS, where `launched` Captures are not offered until validated there.
