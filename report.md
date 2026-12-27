# Report: issues 650 and 654

- **Branch:** `fix/650-654-relaunch-window-and-refused-launches`.
- **Head:** `e895885fbe5e7f8d8bc558607565be18ce2d6442`, confirmed with `git ls-remote`. It merges into `origin/main` without conflict.
- **Pull request:** None was opened, as instructed.
- **How to read this:** Text marked "earlier session" describes commits up to `fdcdf63a`. For those I read the code and ran the tests at the new head. I did not see their tests fail before their fixes.

## Commits

| Commit | What it does |
|---|---|
| `ad6a38d8` | A relaunch opens a main window when none is open (650, earlier session). |
| `b9dc50dd` | A refused launch leaves a record (654, earlier session). |
| `592b133b` | A relaunch more than 10 seconds into a quit replaces the stuck copy (ruling, earlier session). |
| `689d41bb` | A deep link that starts or reopens the window reaches its target (earlier session). |
| `78576815` | The wait for an unpainted window is bounded, and refusals are written whole (earlier session). |
| `fdcdf63a` | An AppImage restarts through a shell outside its mount (earlier session). |
| `dfea0ce6` | The restart of a stuck copy never installs an update (change 1). |
| `b154b9c1` | A deep link that arrives during a quit does nothing (change 2). |
| `b422bc8d` | The loading screen always ends (change 3). |
| `e895885f` | Tests pin three values (change 4). |

## Changes of this session

### 1. No update install on the restart exit

**The hazard is confirmed, by reading and by a run.**

- `BaseUpdater.addQuitHandler` installs on the `quit` event when the exit code is 0 and `autoInstallOnAppQuit` is true.
- I ran Electron 45.8.2 with the real `BaseUpdater` and a stand-in for `doInstall`. `app.exit(0)` skips `before-quit` and `will-quit` but does emit `quit`, and the install ran. With the flag off it did not run.
- `AppImageUpdater.doInstall` deletes the file that `APPIMAGE` names. When that name holds a version, it moves the update to a new name.
- `updaterService.dispose()` removes listeners and timers. It does not touch the flag.

**The fix.** The updater service has a new method, `skipInstallOnQuit()`, and `restartStuckCopy` calls it first. The method sets a value that `syncInstallOnQuit` reads, so that function is still the only place that sets the flag. The value is never cleared. A settings change or a click on **Restart to update** in the last 200 ms therefore cannot install either.

**What happens to the update.** The downloaded file stays in the cache of electron-updater. The fresh copy finds it at its next update check, about 30 seconds after start when automatic checks are on, and does not download it again. After that it installs at a normal quit or on the user's click. If the user quits before that check, nothing installs at that quit. With automatic checks off, the user has to check and click **Download**. This paragraph comes from reading `DownloadedUpdateHelper`, not from a run.

**Tests and the failure before the fix:**

- `updater.test.ts`, "leaves a downloaded update uninstalled at the exit that follows" and "stays off through a settings change and a click on Restart to update": `svc.skipInstallOnQuit is not a function`. With the method present but its value ignored, both fail with `expected true to be false`.
- `focusOrCreateWindow.test.ts`, in the test of the `app.exit` wiring: `expected -1 to be greater than -1`, because the call was missing.

### 2. A deep link during a quit

`navigateWhenReady` now returns at once when a quit has begun. It neither sends the link nor holds it. After 10 seconds the fresh copy still gets the link, through its arguments.

- **Test:** `focusOrCreateWindow.test.ts`, "drops a deep link that arrives once a quit has begun".
- **Failure before the fix:** The navigation was called 2 times, not 0.

### 3. The loading screen

The hazard was on both paths. On the settings path it is older than this branch. A change of the cases query ran the cleanup of the effect, and `setRestoring(false)` was then skipped. The effect runs once and has nothing to clean up, so I removed the cancel flag.

One more result follows from this. The restored start route now also opens when the cases change during the restore. Before, it was dropped.

- **Tests:** `useSessionRestore.test.ts` has three cases under "when the cases change during the restore": the settings, the deep link, and the deep link after a failed read of the cases.
- **Failure before the fix:** All three failed with `expected true to be false`, because `restoring` stayed true.

### 4. Three unprotected lines

I broke each line and saw its test fail.

- **`stdio: ['pipe', ...]`:** A source assertion in `focusOrCreateWindow.test.ts` fails with `'ignore'`. The existing `START_AFTER_EXIT` test runs a real shell and shows that it waits for the pipe to close.
- **`LAUNCHER_ANSWER_MS`:** A source assertion pins the value 200, and 0 fails. It does not show that 200 ms is enough. That depends on two Electron processes, which a unit test cannot run.
- **`deps.takeDeepLink ?? (() => null)`:** When the default always wins, `ipcHandlers.test.ts` fails with `expected null to deeply equal`. The test is in the new block "ipcHandlers - deep links."

## Live checks of the built app

I built the app from this head and ran it without packaging on Linux under `Xvfb`, as a non-root user.

- **No window:** A hidden window kept the app alive after the main window was destroyed. A relaunch opened one visible window. A relaunch with `birdbrain://settings` opened one window on Settings. The hidden window stayed hidden.
- **Stuck quit:** The page refused to unload, and `SIGTERM` then started a quit that did not end.
  - A deep-link launch 3 seconds later did nothing. The same copy ran, on the same route.
  - A deep-link launch 11 seconds after the quit ended the old copy with code 0. A fresh copy opened on Settings.
  - `sessions.json` held the old copy as a clean exit, and `refused-launches.json` held both launches.

The second script ended with status 137. After it had printed all its results, its own cleanup killed its process group. That is a fault of the script, not of the app.

## Commands

All tests and checks ran as the non-root user `builder`, in its own clone. The four commits were then applied in the root-owned session clone, because only that account can sign and push. Both trees have the same hash.

| Command | Exit | Result |
|---|---|---|
| `pnpm test tests/main/focusOrCreateWindow.test.ts` | 0 | 32 passed |
| `pnpm test tests/main/services/updater.test.ts` | 0 | 71 passed |
| `pnpm test tests/renderer/hooks/useSessionRestore.test.ts` | 0 | 19 passed |
| `pnpm test tests/main/ipcHandlers.test.ts` | 0 | 219 passed |
| `pnpm test tests/main/ipc/systemHandlers.test.ts` | 0 | 11 passed |
| `pnpm test tests/main/services/sessionLog.test.ts` | 0 | 26 passed |
| `pnpm test tests/main/services/diagnostics.test.ts` | 0 | 11 passed |
| `pnpm test tests/main/services/bugReport.test.ts` | 0 | 16 passed |
| `pnpm test tests/components/DiagnosticsPanel.test.tsx` | 0 | 33 passed |
| `pnpm test tests/components/ReportProblemDialog.test.tsx` | 0 | 10 passed |
| `pnpm test tests/main/webviewBlockedRequests.test.ts` | 0 | 23 passed |
| `pnpm lint` | 0 | 0 errors, 39 warnings |
| `pnpm typecheck` | 0 | clean |
| `pnpm lint:boundaries` | 0 | no violations |
| `.claude/hooks/vale-prose.sh --base origin/main` | 0 | 2 files checked |
| `pnpm exec electron-vite build` | 0 | built |
| `pnpm test` (whole suite) | 1 | 17780 passed, 2 failed, 148 skipped |

The two failures of the whole suite:

- **`launchedBrowser/knownAnswer.test.ts`:** This is one of the two files the method names as failing in this container.
- **`exportMemory.test.ts`:** Memory grew by 51 MB against a limit of 45 MB. The file passed 3 times out of 3 when run alone. I had run a build and the live checks beside the suite, which probably caused it. I did not run the whole suite again.

`staging.test.ts`, which fails as root, passed. I did not run `pnpm preflight`, `pnpm test:coverage`, `pnpm coverage:diff`, `pnpm test:reliability` or the end-to-end suite.

## Acceptance criteria of 650

| Criterion | State | Proof |
|---|---|---|
| 1. A relaunch with no window opens one and registers it | Met on Linux, not packaged. Not run on Windows. | `focusOrCreateWindow.test.ts`, live check |
| 2. A hidden window does not count | Met | Source assertion on `getAllWindows`, live check |
| 3. An open window is focused, and restored first when minimized | Met in unit tests, not tried live | `focusOrCreateWindow.test.ts` |
| 4. A deep link into a windowless app is delivered once | Met, by another route: the renderer asks for the link, not `did-finish-load` | `focusOrCreateWindow.test.ts`, `useSessionRestore.test.ts`, live check |
| 5. `revealWhenReady` shows a new window | Met, with one exception: after 5 seconds without a paint, a relaunch shows it | `focusOrCreateWindow.test.ts` |
| 6. No window before startup has finished | Met in unit tests | `focusOrCreateWindow.test.ts` |
| 7. As replaced by the ruling | Met on Linux, not packaged | `focusOrCreateWindow.test.ts`, live check |
| 8. `activate` uses the helper | Met in source, not run on macOS | Source assertion |
| 9. Row in the exclusion table | Met | The assessment document |
| 10. Manual check in the pull request body | Open: there is no pull request yet | - |

## Acceptance criteria of 654

| Criterion | State | Proof |
|---|---|---|
| 1. A record is written before `app.quit()` | Met | Source order in `index.ts`, live check |
| 2. No arguments, links or paths in it | Met | `sessionLog.test.ts`, the live record |
| 3. A missing folder, an unwritable one or a corrupt file never throws | Met in unit tests | `sessionLog.test.ts` |
| 4. Own cap of 20 | Met | `sessionLog.test.ts` |
| 5. The running session is untouched | Met | `sessionLog.test.ts` |
| 6. In the snapshot and in `diagnostics.json` | Met | `diagnostics.test.ts`, `bugReport.test.ts` |
| 7. In Settings > Diagnostics > Snapshot | Met in component tests, not looked at on screen | `DiagnosticsPanel.test.tsx` |
| 8. Named in the dialog and the tester guide | Met | `ReportProblemDialog.test.tsx`, the guide |
| 9. The lock is unchanged | Met | The diff |
| 10. Side-by-side check in the pull request body | Open | - |

The record goes to `refused-launches.json`, not to `sessions.json` as the triage comment of 2026-08-20 asked. The pull request body has to name this departure. The refused process would otherwise race the running one and push crash records out of the cap.

## What a user sees, and how a tester brings it up

- **Relaunch with no window.**
  - Before: nothing happened, or a hidden window appeared. After: the main window opens.
  - To bring it up: start a background capture or a PDF export, close the main window while it runs, and launch Birdbrain again. This route comes from reading the code. My live check made the hidden window by script.
- **Relaunch of a copy stuck in its quit.**
  - Before: nothing happened until the user killed the process. After: more than 10 seconds into the quit, a fresh window opens. Within 10 seconds nothing happens, and now a deep link does nothing either.
  - To bring it up: in a build with developer tools, click once in the page and run `window.onbeforeunload = () => false` in the console. Quit with `kill -TERM <pid of the main process>`, wait 11 seconds, and launch again.
- **A downloaded update and a stuck quit.**
  - Before: the restart could install the update and then show no window. After: the same version opens, and the update waits.
  - To bring it up: use a packaged AppImage with a version in its file name, wait until Settings > Updates says the update is downloaded, and follow the steps above. I did not run this.
- **Deep link that opens the window.** Before: the start route opened over the target. After: the target shows. To bring it up: with no window open, run the app with `birdbrain://settings` as its argument.
- **Loading screen.**
  - Before: "Loading workspace..." could stay until a restart of the app. After: it always ends.
  - To bring it up: there is no reliable way by hand. The cases have to change in the short time the restore takes, for example through a capture that arrives at launch.
- **Settings > Diagnostics > Snapshot.**
  - Before: no such section.
  - After, when there are refused launches: a section with the title and text below. Under it, each launch has a line with its time, `Version <version>`, a middle dot, and the install format.

    ```text
    Launches while already open
    Birdbrain was already open, so each of these launches handed over to it and closed.
    ```

  - To bring it up: launch Birdbrain twice and open that tab.
- **Report a problem, `diagnostics.json`.**
  - Before:

    ```text
    versions, performance figures, database size and schema version, record counts, and whether the signing key is encrypted and timestamping is on
    ```

  - After:

    ```text
    versions, performance figures, database size and schema version, record counts, whether the signing key is encrypted and timestamping is on, and the last 20 launches that found Birdbrain already open (when, and their version, platform and install format)
    ```

  - To bring it up: open the dialog.

I did not change `tester-guide.mdx` in this session. No sentence of it became untrue through these commits. The FUSE limit below is an older exception to what it says about a stuck copy.

## State of the old copy when it exits

`before-quit` has always begun. Its first part runs without waiting, so these steps are done:

- The session is marked as a clean exit and the lock file is removed. The fresh copy shows no crash prompt.
- The launched browser is killed, the logger is closed, and the updater service is disposed. Anything the old copy does after that is not logged.

The rest waits, in this order: stop the capture server, let the sync round end, close the database, close the sharing transport. The copy can be stuck at any of these, or it can be past all of them.

- **All steps done:** A page or a window refused to close. The window is still open over a closed database. My live check used this case.
- **Capture server or sync round not finished:** The database is still open, and `app.exit(0)` cuts the work off. SQLite recovers committed writes from its write-ahead log at the next start. A capture or a sync write in progress can be left incomplete on disk, as when the process is killed. The ruling accepts this risk.
- **The main process does not respond, or hangs in native code after its windows closed:** No JavaScript runs, so the relaunch cannot replace the copy. See the next section.

## Not met, or not demonstrated

1. **650, the cause of the reported hang is unknown.** The process that survived its quit on Ubuntu was not reproduced. If its main process was blocked, a relaunch still does nothing and the user still has to kill it.
2. **650, Windows and macOS.** Nothing was run there.
3. **650, packaged builds.** I ran no `.deb`, AppImage or installer in this session. The AppImage restart is covered by the shell test and source assertions only.
4. **650, AppImage started with `--appimage-extract-and-run`.** By reading, the restart starts the file without that option. Without FUSE 2 no fresh copy would appear.
5. **650, stuck after Restart to update.** The user's click installs at once. If that quit then hangs and the AppImage name held a version, `APPIMAGE` names a file that is gone, and a late relaunch starts nothing. The new method cannot help, because the install has already happened. A file named `Birdbrain.AppImage`, as the tester guide advises, is not affected.
6. **650, the 200 ms wait.** It worked in my one live run. On a slow machine it is not proved.
7. **654, third criterion of the issue.** A `.deb` and an AppImage of different versions side by side was not run.
8. **654, development only.** `BIRDBRAIN_USER_DATA` moves the logs folder but not the lock, so a refused launch can write its record to a different folder from the running copy.
9. **Screenshots.** The pull request owes images before and after of the Snapshot tab and the Report a problem dialog. I took none.

## Files

This session changed these files:

- `src/main/index.ts`
- `src/main/focusOrCreateWindow.ts`
- `src/main/services/updater.ts`
- `src/renderer/hooks/useSessionRestore.ts`
- `tests/main/focusOrCreateWindow.test.ts`
- `tests/main/ipcHandlers.test.ts`
- `tests/main/services/updater.test.ts`
- `tests/renderer/hooks/useSessionRestore.test.ts`

The whole branch changes these files outside the list in the brief:

- **Deep link that the renderer asks for:** `src/main/ipcHandlers.ts`, `src/main/ipc/systemHandlers.ts`, `src/shared/ipc.ts`, `src/renderer/lib/api/system.ts`, `src/renderer/lib/deepLink.ts`, `src/renderer/hooks/useServerStatus.ts`, `src/renderer/hooks/useSessionRestore.ts` and their tests.
- **Update install:** `src/main/services/updater.ts` and its test, named by the prompt of this session.

## Justification for the blocking-tier file

`src/main/index.ts` is the only blocking-tier file on the branch. The change touches how the main window is opened, focused and replaced, the refused-launch branch, and the start of the quit. Every window still comes from `createWindow()`, so it keeps the same `webPreferences`, guest hooks and session hardening. No capture, hash, manifest entry, signature, timestamp, export or verification code changes. The restart can end a copy while work is unfinished, more than 10 seconds into its quit. That leaves the same state on disk as killing the process, which was the only way out before.
